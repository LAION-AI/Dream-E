/**
 * =============================================================================
 * AI ROUTES — Multi-Provider Server-Managed AI Endpoints
 * =============================================================================
 *
 * Supports:
 *   - Antigravity Subscription (`agy` CLI): Gemini Helium / 4 Hydrogen / Carbon / Neon
 *     for ultra-fast storytelling + Nano Banana 3 (`image-generator`) for scenes,
 *     character portraits, and multi-angle Character Reference Style Sheets.
 *   - OpenRouter: `google/gemini-3.8-flash-lite-tts` for chunked multi-voice TTS,
 *     `google/gemini-3.1-flash-lite` for ASR speech-to-text, plus LLM/Image fallback.
 *   - Google Gemini API (Direct): LLM, Image, TTS, and ASR via Gemini API key.
 *   - OpenAI-compatible / HyprLab / BFL legacy providers.
 *
 * =============================================================================
 */

const express = require('express');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const { getDb, saveDb, ASSETS_DIR } = require('../db.cjs');
const { encrypt, decrypt, getMasterKey } = require('../utils/crypto.cjs');
const { checkQuota } = require('./quotaCheck.cjs');
const { logUsage } = require('./usageLogger.cjs');
const { agyAvailable, agyCatalog, agyChat, agyGenerateImage } = require('./antigravity.cjs');

const execFileAsync = promisify(execFile);
const router = express.Router();

const FFMPEG_BIN = fs.existsSync('/usr/local/bin/ffmpeg') ? '/usr/local/bin/ffmpeg' : 'ffmpeg';

// Per-user ephemeral chat histories
const chatHistories = new Map();
const storytellerHistories = new Map();

// Valid Gemini TTS voices supported by OpenRouter google/gemini-3.8-flash-lite-tts & Gemini API
const GEMINI_TTS_VOICES = new Set([
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede',
  'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba',
  'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar',
  'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi',
  'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
]);

// ---------------------------------------------------------------------------
// Config Helpers
// ---------------------------------------------------------------------------

function getConfig(db, key) {
  const result = db.exec('SELECT value, is_secret FROM admin_config WHERE key = ?', [key]);
  if (result.length === 0 || result[0].values.length === 0) return null;
  const [value, isSecret] = result[0].values[0];
  if (isSecret) {
    try {
      return decrypt(value, getMasterKey());
    } catch (err) {
      console.error(`[AI] Failed to decrypt config "${key}":`, err.message);
      return null;
    }
  }
  return value;
}

function setConfig(db, key, value, isSecret = false) {
  const now = Date.now();
  const stored = isSecret ? encrypt(String(value), getMasterKey()) : String(value);
  db.run(
    `INSERT INTO admin_config (key, value, is_secret, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_secret = excluded.is_secret, updated_at = excluded.updated_at`,
    [key, stored, isSecret ? 1 : 0, now]
  );
}

function getConfigMultiple(db, keys) {
  const out = {};
  for (const k of keys) out[k] = getConfig(db, k);
  return out;
}

/**
 * Resolve effective runtime AI config combining DB admin_config with .env defaults.
 */
function resolveRuntimeConfig(db) {
  const cfg = getConfigMultiple(db, [
    'llm_provider', 'llm_model', 'llm_api_key', 'llm_endpoint',
    'image_provider', 'image_model', 'image_api_key', 'image_endpoint',
    'tts_provider', 'tts_model', 'tts_voice', 'tts_api_key', 'tts_endpoint',
    'asr_provider', 'asr_model', 'asr_api_key', 'asr_endpoint',
    'openrouter_api_key', 'gemini_api_key',
    'default_image_style',
  ]);

  const openrouterKey = cfg.openrouter_api_key || process.env.OPENROUTER_API_KEY || '';
  const geminiKey = cfg.gemini_api_key || process.env.GEMINI_API_KEY || '';
  const hasAgy = agyAvailable();

  const llmProvider = cfg.llm_provider || process.env.DREAME_LLM_PROVIDER || (hasAgy ? 'antigravity' : (openrouterKey ? 'openrouter' : 'gemini'));
  const llmModel = cfg.llm_model || process.env.DREAME_LLM_MODEL || (
    llmProvider === 'antigravity' ? 'gemini-helium-medium'
      : llmProvider === 'openrouter' ? 'google/gemini-2.5-flash'
        : 'gemini-2.5-flash'
  );
  const llmEndpoint = cfg.llm_endpoint || (
    llmProvider === 'openrouter' ? 'https://openrouter.ai/api/v1'
      : llmProvider === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta'
        : 'https://openrouter.ai/api/v1'
  );
  const llmApiKey = cfg.llm_api_key || (
    llmProvider === 'openrouter' ? openrouterKey
      : llmProvider === 'gemini' ? geminiKey
        : openrouterKey || geminiKey
  );

  const imageProvider = cfg.image_provider || process.env.DREAME_IMAGE_PROVIDER || (openrouterKey ? 'openrouter' : (hasAgy ? 'antigravity' : 'gemini'));
  const imageModel = cfg.image_model || process.env.DREAME_IMAGE_MODEL || (
    imageProvider === 'antigravity' ? 'nano-banana-3'
      : imageProvider === 'openrouter' ? 'google/gemini-3.1-flash-lite-image'
        : 'gemini-3.1-flash-image-preview'
  );
  const imageEndpoint = cfg.image_endpoint || (
    imageProvider === 'openrouter' ? 'https://openrouter.ai/api/v1'
      : 'https://api.bfl.ai/v1'
  );
  const imageApiKey = cfg.image_api_key || (
    imageProvider === 'openrouter' ? openrouterKey
      : imageProvider === 'gemini' ? geminiKey
        : openrouterKey || geminiKey
  );

  const ttsProvider = cfg.tts_provider || process.env.DREAME_TTS_PROVIDER || (openrouterKey ? 'openrouter' : 'gemini');
  const ttsModel = cfg.tts_model || process.env.DREAME_TTS_MODEL || (
    ttsProvider === 'openrouter' ? 'google/gemini-3.8-flash-lite-tts' : 'gemini-2.5-flash-preview-tts'
  );
  const ttsVoice = cfg.tts_voice || 'Schedar';
  const ttsApiKey = cfg.tts_api_key || (ttsProvider === 'openrouter' ? openrouterKey : geminiKey);

  const asrProvider = cfg.asr_provider || process.env.DREAME_ASR_PROVIDER || (openrouterKey ? 'openrouter' : 'gemini');
  const asrModel = cfg.asr_model || process.env.DREAME_ASR_MODEL || (
    asrProvider === 'openrouter' ? 'google/gemini-3.5-transcribe' : 'gemini-2.5-flash-lite'
  );
  const asrApiKey = cfg.asr_api_key || (asrProvider === 'openrouter' ? openrouterKey : geminiKey);

  const defaultImageStyle = cfg.default_image_style
    || 'ultra-photorealistic 35mm theatrical cinema still shot on ARRI Alexa with 50mm f/1.4 anamorphic prime lens, strong creamy 35mm movie bokeh effect with softly defocused background, glowing out-of-focus specular bokeh light orbs and subtle optical halation, razor-sharp focus on subjects, Kodak Vision3 film grain, rich motivated cinematic lighting, authentic skin texture and raw candid realism — never cartoon, anime, CGI, or airbrushed plastic';

  return {
    hasAgy,
    openrouterKey,
    geminiKey,
    llmProvider, llmModel, llmEndpoint, llmApiKey,
    imageProvider, imageModel, imageEndpoint, imageApiKey,
    ttsProvider, ttsModel, ttsVoice, ttsApiKey,
    asrProvider, asrModel, asrApiKey,
    defaultImageStyle,
  };
}

function normalizeVoiceName(voice, fallback = 'Zephyr') {
  if (!voice || typeof voice !== 'string') return fallback;
  const trimmed = voice.trim();
  if (GEMINI_TTS_VOICES.has(trimmed)) return trimmed;
  // Case-insensitive match
  for (const v of GEMINI_TTS_VOICES) {
    if (v.toLowerCase() === trimmed.toLowerCase()) return v;
  }
  return fallback;
}

/**
 * Wrap raw 16-bit mono PCM buffer into a browser-playable WAV buffer.
 */
function pcmToWav(pcmBuf, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmBuf.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuf]);
}

/**
 * Encode a WAV buffer to compact 24kHz mono 96kbps CBR MP3 via ffmpeg stdin/stdout pipe.
 * Strips Xing/ID3 headers so multiple chunks can be cleanly byte-concatenated into
 * one seamless 24kHz MP3 file on the client without decoding to PCM/WAV.
 */
function wavToMp324k(wavBuf) {
  return new Promise((resolve, reject) => {
    const ff = spawn(FFMPEG_BIN, [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0',
      '-ar', '24000',
      '-ac', '1',
      '-c:a', 'libmp3lame',
      '-b:a', '96k',
      '-write_xing', '0',
      '-id3v2_version', '0',
      '-f', 'mp3',
      'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      try { ff.kill('SIGKILL'); } catch {}
      reject(new Error('ffmpeg MP3 encoding timed out'));
    }, 15_000);
    ff.stdout.on('data', (d) => out.push(d));
    ff.stderr.on('data', (d) => err.push(d));
    ff.on('error', (e) => { clearTimeout(timer); reject(e); });
    ff.on('close', (code) => {
      clearTimeout(timer);
      const mp3Buf = Buffer.concat(out);
      if (code !== 0 || mp3Buf.length < 128) {
        reject(new Error(`ffmpeg mp3 failed (${code}): ${Buffer.concat(err).toString('utf8').slice(0, 200)}`));
        return;
      }
      resolve(mp3Buf);
    });
    ff.stdin.on('error', () => {});
    ff.stdin.end(wavBuf);
  });
}

/**
 * Convert recorded audio (webm/opus/mp4/ogg/wav) to speech-normalized 16kHz mono WAV
 * via ffmpeg (`highpass=f=75,dynaudnorm`) so quiet microphones come through crisp
 * and loud without clipping across every OpenRouter STT / Gemini model.
 */
async function transcodeToWavBase64(audioBase64, mimeType = 'audio/webm') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreame-asr-'));
  try {
    const ext = mimeType.includes('wav') ? 'wav'
      : mimeType.includes('mp4') || mimeType.includes('m4a') ? 'm4a'
        : mimeType.includes('ogg') ? 'ogg'
          : mimeType.includes('mp3') || mimeType.includes('mpeg') ? 'mp3'
            : 'webm';
    const inFile = path.join(tmpDir, `in.${ext}`);
    const outFile = path.join(tmpDir, 'out.wav');
    fs.writeFileSync(inFile, Buffer.from(audioBase64, 'base64'));
    await execFileAsync(FFMPEG_BIN, [
      '-y', '-i', inFile,
      '-af', 'highpass=f=75,dynaudnorm=f=150:g=15:p=0.92:m=10',
      '-ac', '1', '-ar', '16000', '-f', 'wav', outFile,
    ], { timeout: 25_000 });
    const wavBuf = fs.readFileSync(outFile);
    return { base64: wavBuf.toString('base64'), format: 'wav' };
  } catch (err) {
    // If wav input already, fall back to raw wav if filter ever errors
    if (mimeType.includes('wav')) return { base64: audioBase64, format: 'wav' };
    throw err;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Compact oversized reference images (>220KB) down to max 896px JPEG in-memory
 * via ffmpeg pipe:0 -> pipe:1 so multi-character scene requests upload 10-30x
 * faster and encode in fewer vision tokens without losing facial likeness.
 */
function compactRefDataUrl(dataUrl, maxDim = 896) {
  return new Promise((resolve) => {
    if (!dataUrl || typeof dataUrl !== 'string' || dataUrl.length < 300_000) {
      return resolve(dataUrl);
    }
    const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(dataUrl);
    if (!m) return resolve(dataUrl);
    const inBuf = Buffer.from(m[2], 'base64');
    const ff = spawn(FFMPEG_BIN, [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0',
      '-vf', `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
      '-frames:v', '1',
      '-q:v', '4',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const timer = setTimeout(() => {
      try { ff.kill('SIGKILL'); } catch {}
      resolve(dataUrl);
    }, 6_000);
    ff.stdout.on('data', (d) => out.push(d));
    ff.on('error', () => { clearTimeout(timer); resolve(dataUrl); });
    ff.on('close', (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      if (code === 0 && buf.length > 1024 && buf.length < inBuf.length) {
        resolve(`data:image/jpeg;base64,${buf.toString('base64')}`);
      } else {
        resolve(dataUrl);
      }
    });
    ff.stdin.on('error', () => {});
    ff.stdin.end(inBuf);
  });
}

/**
 * Read a server-stored asset directly off local disk (after verifying user ownership)
 * so mobile clients can pass lightweight `{ assetId, label }` references instead of
 * uploading 10-15 MB of raw base64 images over cellular/Wi-Fi!
 */
function readOwnedAssetAsDataUrl(db, userId, rawAssetId) {
  if (!rawAssetId || typeof rawAssetId !== 'string') return null;
  const assetId = rawAssetId.startsWith('asset:') ? rawAssetId.slice(6) : rawAssetId;
  if (!assetId || assetId.includes('..') || assetId.includes('/') || assetId.includes('\\')) return null;

  const res = db.exec('SELECT id, project_id, mime_type FROM assets WHERE id = ?', [assetId]);
  if (!res.length || !res[0].values.length) return null;
  const [id, projectId, mimeType] = res[0].values[0];

  const projRes = db.exec('SELECT user_id FROM projects WHERE id = ?', [projectId]);
  if (!projRes.length || !projRes[0].values.length || projRes[0].values[0][0] !== userId) return null;

  const filePath = path.join(ASSETS_DIR, projectId, `${id}.bin`);
  if (!fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  const mime = (mimeType && mimeType.startsWith('image/')) ? mimeType : 'image/jpeg';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

// ---------------------------------------------------------------------------
// POST /generate-image — Image Generation (Scenes, Portraits, Style Sheets)
// ---------------------------------------------------------------------------

router.post('/generate-image', async (req, res) => {
  try {
    const userId = req.userId;

    const quota = await checkQuota(userId, 'image');
    if (!quota.allowed) {
      return res.status(429).json({
        error: 'Daily image generation quota exceeded.',
        limit: quota.limit,
        used: quota.used,
        remaining: 0,
        reason: quota.reason,
      });
    }

    const db = await getDb();
    const rt = resolveRuntimeConfig(db);

    const {
      prompt,
      width = 1280,
      height = 720,
      aspectRatio = null,
      referenceImages = [],
      previousSceneImage = null,
      previousSceneAssetId = null,
      mode = 'scene', // 'scene' | 'portrait' | 'stylesheet'
      providerOverride = null,
      modelOverride = null,
    } = req.body || {};

    if (!prompt) {
      return res.status(400).json({ error: 'Prompt is required.' });
    }

    const provider = providerOverride || rt.imageProvider;
    const model = modelOverride || rt.imageModel;
    const apiKey = rt.imageApiKey;
    const endpoint = rt.imageEndpoint;

    // Normalize reference images: accept string[] OR { dataUrl, label }[] OR zero-upload { assetId, label }[]!
    // Cap at 5 refs so multi-character scenes stay blazing fast (~4-6s) and crisp.
    const normalizedRefs = [];
    for (let i = 0; i < (referenceImages || []).length && normalizedRefs.length < 5; i++) {
      const r = referenceImages[i];
      if (typeof r === 'string' && r.startsWith('data:image/')) {
        normalizedRefs.push({ dataUrl: r, label: `Reference #${i + 1}` });
      } else if (typeof r === 'string' && r.startsWith('asset:')) {
        const localUrl = readOwnedAssetAsDataUrl(db, userId, r);
        if (localUrl) normalizedRefs.push({ dataUrl: localUrl, label: `Reference #${i + 1}` });
      } else if (r && typeof r === 'object') {
        if (typeof r.assetId === 'string' && r.assetId.trim()) {
          const localUrl = readOwnedAssetAsDataUrl(db, userId, r.assetId.trim());
          if (localUrl) {
            normalizedRefs.push({ dataUrl: localUrl, label: r.label || `Reference #${i + 1}` });
            continue;
          }
        }
        if (typeof r.dataUrl === 'string' && r.dataUrl.startsWith('data:image/')) {
          normalizedRefs.push({ dataUrl: r.dataUrl, label: r.label || `Reference #${i + 1}` });
        }
      }
    }

    let rawPrevSceneDataUrl = null;
    if (typeof previousSceneAssetId === 'string' && previousSceneAssetId.trim()) {
      rawPrevSceneDataUrl = readOwnedAssetAsDataUrl(db, userId, previousSceneAssetId.trim());
    }
    if (!rawPrevSceneDataUrl && typeof previousSceneImage === 'string' && previousSceneImage.startsWith('data:image/')) {
      rawPrevSceneDataUrl = previousSceneImage;
    }

    // Compact oversized reference images + previous scene image in PARALLEL
    // Keep 896px JPEG q=3 for crisp facial features, eye shape & body-build likeness!
    const [compactedRefs, prevSceneDataUrl] = await Promise.all([
      Promise.all(
        normalizedRefs.map(async (ref) => ({
          label: ref.label,
          dataUrl: await compactRefDataUrl(ref.dataUrl, 896),
        }))
      ),
      rawPrevSceneDataUrl ? compactRefDataUrl(rawPrevSceneDataUrl, 768) : Promise.resolve(null),
    ]);

    const effAspect = aspectRatio || (
      mode === 'stylesheet' ? '16:9'
        : mode === 'portrait' ? '3:4'
          : Math.abs(width - height) < 64 ? '1:1'
            : width > height ? '16:9' : '9:16'
    );

    let dataUrl;
    let effectiveProvider = provider;
    let effectiveModel = model;
    const imgGenStart = Date.now();

    if (provider === 'antigravity') {
      const result = await agyGenerateImage({
        prompt,
        width,
        height,
        aspect: effAspect,
        refs: compactedRefs,
        previousSceneImage: prevSceneDataUrl,
        mode,
        model: model || 'nano-banana-3',
      });
      dataUrl = result.dataUrl;

    } else if (provider === 'openrouter') {
      const key = rt.openrouterKey || apiKey;
      if (!key) {
        return res.status(503).json({ error: 'OpenRouter API key not configured for image generation.' });
      }
      const orModel = model && model.includes('/') ? model : 'google/gemini-3.1-flash-lite-image';
      effectiveModel = orModel;
      const contentParts = [];
      if (compactedRefs.length > 0) {
        contentParts.push({
          type: 'text',
          text: '[STRICT CHARACTER LIKENESS & BODY-BUILD LOCK]: Study every labeled Character Portrait and Style Sheet image below carefully. Every person depicted MUST look unmistakably like the EXACT same real human from their reference photo(s): preserve their exact facial bone structure, jawline, cheekbones, eye shape & color, eyebrows, nose, lips, skin tone, age, hairstyle/hairline, height proportions, shoulder/waist/body build, and posture. NEVER drift toward generic/average faces or alter their body build!',
        });
      }
      for (const ref of compactedRefs) {
        contentParts.push({ type: 'text', text: `[${ref.label}]` });
        contentParts.push({ type: 'image_url', image_url: { url: ref.dataUrl } });
      }
      if (prevSceneDataUrl) {
        contentParts.push({
          type: 'text',
          text: '[Previous Scene Reference — preserve ONLY the location architecture, ambient lighting palette, and room continuity. DO NOT copy the exact same static framing or pose! Compose a FRESH, DYNAMIC NEW 35mm CAMERA ANGLE, SHOT DISTANCE, AND CHARACTER POSES vividly depicting the new beat below.]',
        });
        contentParts.push({ type: 'image_url', image_url: { url: prevSceneDataUrl } });
      }
      const modePrefix = mode === 'stylesheet'
        ? 'Generate an ultra-photorealistic 4-view full-body studio casting turnaround reference sheet (front, three-quarter, side profile, back view) on a clean neutral studio gray background matching the exact face, facial bone structure, hair, body build/physique, proportions, and outfit from the reference portrait: '
        : compactedRefs.length > 0
          ? 'Generate a FRESH, NEW ultra-photorealistic 35mm theatrical cinema still (fresh camera angle & pose!) while STRICTLY LOCKING each character\'s exact face, facial features, hair, body build/physique, and outfit to their labeled reference portrait & style sheet above: '
          : 'Generate an ultra-photorealistic 35mm theatrical cinema still: ';
      contentParts.push({ type: 'text', text: `${modePrefix}${prompt}` });

      try {
        const orRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${key}`,
            'HTTP-Referer': 'https://dream-e.local',
            'X-Title': 'Dream-E',
          },
          body: JSON.stringify({
            model: orModel,
            modalities: ['image', 'text'],
            image_config: { aspect_ratio: effAspect },
            messages: [{ role: 'user', content: contentParts }],
          }),
        });
        if (!orRes.ok) {
          const errText = await orRes.text();
          throw new Error(`OpenRouter image error (${orRes.status}): ${errText.slice(0, 300)}`);
        }
        const orData = await orRes.json();
        const msg = orData.choices?.[0]?.message;
        const imgUrl = msg?.images?.[0]?.image_url?.url
          || (Array.isArray(msg?.content) ? msg.content.find((p) => p.type === 'image_url')?.image_url?.url : null);
        if (!imgUrl) {
          throw new Error('OpenRouter returned no image.');
        }
        dataUrl = imgUrl;
      } catch (orErr) {
        if (agyAvailable()) {
          console.warn(`[AI:image] OpenRouter (${orModel}) failed (${orErr.message}), falling back to Antigravity Nano Banana 3...`);
          const fb = await agyGenerateImage({
            prompt,
            width,
            height,
            aspect: effAspect,
            refs: compactedRefs,
            previousSceneImage: prevSceneDataUrl,
            mode,
            model: 'nano-banana-3',
          });
          dataUrl = fb.dataUrl;
          effectiveProvider = 'antigravity';
          effectiveModel = 'nano-banana-3';
        } else {
          return res.status(502).json({ error: orErr.message });
        }
      }

    } else if (provider === 'gemini') {
      const key = rt.geminiKey || apiKey;
      if (!key) {
        return res.status(503).json({ error: 'Gemini API key not configured for image generation.' });
      }
      const geminiModel = model || 'gemini-3.1-flash-image-preview';
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${key}`;

      const contentParts = [];
      for (const ref of compactedRefs) {
        const m = ref.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (m) {
          contentParts.push({ text: `[${ref.label}]` });
          contentParts.push({ inlineData: { mimeType: m[1], data: m[2] } });
        }
      }
      if (prevSceneDataUrl) {
        const m = prevSceneDataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (m) {
          contentParts.push({ text: '[Previous Scene Image — keep visual continuity]' });
          contentParts.push({ inlineData: { mimeType: m[1], data: m[2] } });
        }
      }

      const modePrefix = mode === 'stylesheet'
        ? 'Generate a 4-view full-body studio casting turnaround reference sheet (front, three-quarter, side profile, back view) on a clean neutral studio gray background, clearly showing exact face, facial bone structure, hairstyle, body build, proportions, and full outfit, matching the reference portrait with strict likeness: '
        : compactedRefs.length > 0
          ? `STRICT CHARACTER LIKENESS & BODY-BUILD LOCK: Every character MUST closely match the EXACT face (bone structure, eyes, nose, mouth, skin tone, age), hairstyle, body build/physique, proportions, and clothing of the labeled reference image(s) above — do NOT drift to generic faces or different builds. Compose a fresh 35mm cinema still: `
          : 'Generate an image: ';
      contentParts.push({ text: `${modePrefix}${prompt}` });

      const imageSize = (width <= 768 && height <= 768 && mode !== 'stylesheet') ? '1K' : '2K';

      const geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: contentParts }],
          generationConfig: {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: effAspect, imageSize },
          },
        }),
      });

      if (!geminiRes.ok) {
        const errText = await geminiRes.text();
        return res.status(502).json({ error: `Gemini API error: ${errText.slice(0, 300)}` });
      }

      const geminiData = await geminiRes.json();
      const parts = geminiData.candidates?.[0]?.content?.parts || [];
      const imagePart = parts.find((p) => p.inlineData?.mimeType?.startsWith('image/'));
      if (!imagePart?.inlineData) {
        return res.status(502).json({ error: 'No image returned from Gemini' });
      }
      dataUrl = `data:${imagePart.inlineData.mimeType};base64,${imagePart.inlineData.data}`;

    } else if (provider === 'openai-compatible' || provider === 'hyprlab') {
      if (!apiKey) return res.status(503).json({ error: 'Image API key not configured.' });
      const apiUrl = `${endpoint.replace(/\/+$/, '')}/images/generations`;
      const imgBody = (model.includes('flux') || model.includes('nano-banana') || model.includes('imagen'))
        ? {
            model,
            prompt,
            aspect_ratio: effAspect,
            resolution: (width >= 1024 || height >= 1024) ? '2 MP' : '1 MP',
            response_format: 'b64_json',
            output_format: 'png',
            ...(compactedRefs.length > 0 ? { input_images: compactedRefs.slice(0, 3).map((r) => r.dataUrl) } : {}),
          }
        : { model, prompt, size: `${width}x${height}`, n: 1, response_format: 'b64_json' };

      const genRes = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify(imgBody),
      });
      if (!genRes.ok) {
        const errText = await genRes.text();
        return res.status(502).json({ error: `Image API error: ${errText.slice(0, 300)}` });
      }
      const genData = await genRes.json();
      const item = genData.data?.[0];
      if (item?.b64_json) {
        dataUrl = `data:image/png;base64,${item.b64_json}`;
      } else if (item?.url) {
        const imgRes = await fetch(item.url);
        const imgBuf = Buffer.from(await imgRes.arrayBuffer());
        const ct = imgRes.headers.get('content-type') || 'image/png';
        dataUrl = `data:${ct};base64,${imgBuf.toString('base64')}`;
      } else {
        return res.status(502).json({ error: 'No image data in response' });
      }
    } else {
      return res.status(400).json({ error: `Unsupported image provider: ${provider}` });
    }

    const imgGenMs = Date.now() - imgGenStart;
    await logUsage(userId, 'image', effectiveProvider, effectiveModel, { imageCount: 1 });
    console.log(`[AI:image] Done in ${imgGenMs}ms. Provider=${effectiveProvider}, Model=${effectiveModel}, Mode=${mode}, Aspect=${effAspect}, Refs=${compactedRefs.length}, PrevScene=${!!prevSceneDataUrl}`);
    res.json({ dataUrl, imageUrl: dataUrl, provider: effectiveProvider, model: effectiveModel, durationMs: imgGenMs });
  } catch (err) {
    console.error('[AI:image] Error:', err);
    res.status(500).json({ error: err.message || 'Image generation failed' });
  }
});

// ---------------------------------------------------------------------------
// POST /generate-tts — Chunked Multi-Voice Text-to-Speech
//   Default: OpenRouter `google/gemini-3.8-flash-lite-tts` (WAV)
//   Fallback: Direct Google Gemini API
// ---------------------------------------------------------------------------

router.post('/generate-tts', async (req, res) => {
  try {
    const userId = req.userId;

    const quota = await checkQuota(userId, 'tts');
    if (!quota.allowed) {
      return res.status(429).json({
        error: 'Daily TTS quota exceeded.',
        limit: quota.limit,
        used: quota.used,
        remaining: 0,
        reason: quota.reason,
      });
    }

    const db = await getDb();
    const rt = resolveRuntimeConfig(db);

    const {
      text,
      voice,
      instruction = 'Read aloud in a very natural, expressive audiobook style:',
      modelOverride = null,
    } = req.body || {};

    if (!text || String(text).trim().length === 0) {
      return res.status(400).json({ error: 'No text provided for TTS' });
    }

    const cleanText = String(text).trim();
    const chosenVoice = normalizeVoiceName(voice, rt.ttsVoice || 'Zephyr');
    const ttsProvider = rt.ttsProvider;
    const ttsModel = modelOverride || rt.ttsModel;

    let finalDataUrl;
    let audioSeconds = 0;

    if (ttsProvider === 'openrouter') {
      const key = rt.openrouterKey || rt.ttsApiKey;
      if (!key) {
        return res.status(503).json({ error: 'OpenRouter API key not configured for TTS.' });
      }

      const orModel = ttsModel.includes('/') ? ttsModel : 'google/gemini-3.8-flash-lite-tts';
      const orRes = await fetch('https://openrouter.ai/api/v1/audio/speech', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${key}`,
          'HTTP-Referer': 'https://dream-e.local',
          'X-Title': 'Dream-E',
        },
        body: JSON.stringify({
          model: orModel,
          input: cleanText,
          voice: chosenVoice,
          response_format: 'wav',
        }),
      });

      if (!orRes.ok) {
        const errText = await orRes.text();
        return res.status(502).json({ error: `OpenRouter TTS error (${orRes.status}): ${errText.slice(0, 300)}` });
      }

      const buf = Buffer.from(await orRes.arrayBuffer());
      if (buf.length < 44) {
        return res.status(502).json({ error: 'OpenRouter TTS returned empty audio' });
      }

      // Check if response already has RIFF/WAVE header, otherwise wrap as 24kHz 16-bit PCM WAV
      const isWav = buf.slice(0, 4).toString('ascii') === 'RIFF';
      const wavBuf = isWav ? buf : pcmToWav(buf, 24000, 1, 16);
      audioSeconds = Math.max(0.5, (wavBuf.length - 44) / (24000 * 2));
      try {
        const mp3Buf = await wavToMp324k(wavBuf);
        finalDataUrl = `data:audio/mpeg;base64,${mp3Buf.toString('base64')}`;
      } catch (mp3Err) {
        console.warn('[AI:tts] MP3 encode fallback to WAV:', mp3Err.message);
        finalDataUrl = `data:audio/wav;base64,${wavBuf.toString('base64')}`;
      }

    } else {
      // Direct Google Gemini TTS
      const key = rt.geminiKey || rt.ttsApiKey;
      if (!key) {
        return res.status(503).json({ error: 'Gemini API key not configured for TTS.' });
      }

      const gemModel = ttsModel.replace(/^google\//, '') || 'gemini-2.5-flash-preview-tts';
      const ttsUrl = `https://generativelanguage.googleapis.com/v1beta/models/${gemModel}:generateContent?key=${key}`;

      const ttsRes = await fetch(ttsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `${instruction}\n${cleanText}` }] }],
          generationConfig: {
            responseModalities: ['audio'],
            temperature: 1,
            speech_config: {
              voice_config: {
                prebuilt_voice_config: { voice_name: chosenVoice },
              },
            },
          },
        }),
      });

      if (!ttsRes.ok) {
        const errText = await ttsRes.text();
        return res.status(502).json({ error: `Gemini TTS error: ${errText.slice(0, 300)}` });
      }

      const ttsData = await ttsRes.json();
      const parts = ttsData.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => p.inlineData?.mimeType?.startsWith('audio/'));
      if (!audioPart?.inlineData) {
        return res.status(502).json({ error: 'No audio returned from Gemini TTS' });
      }

      const rawMime = audioPart.inlineData.mimeType || '';
      const rawB64 = audioPart.inlineData.data;
      if (rawMime.includes('L16') || rawMime.includes('pcm')) {
        const rateMatch = rawMime.match(/rate=(\d+)/);
        const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
        const pcmBuf = Buffer.from(rawB64, 'base64');
        const wavBuf = pcmToWav(pcmBuf, sampleRate, 1, 16);
        audioSeconds = pcmBuf.length / (sampleRate * 2);
        try {
          const mp3Buf = await wavToMp324k(wavBuf);
          finalDataUrl = `data:audio/mpeg;base64,${mp3Buf.toString('base64')}`;
        } catch {
          finalDataUrl = `data:audio/wav;base64,${wavBuf.toString('base64')}`;
        }
      } else {
        finalDataUrl = `data:${rawMime};base64,${rawB64}`;
        audioSeconds = Buffer.from(rawB64, 'base64').length / 16000;
      }
    }

    await logUsage(userId, 'tts', ttsProvider, ttsModel, { audioSeconds });
    console.log(`[AI:tts] Done. Provider=${ttsProvider}, Model=${ttsModel}, Voice=${chosenVoice}, Duration=${audioSeconds.toFixed(1)}s`);
    res.json({ dataUrl: finalDataUrl, provider: ttsProvider, model: ttsModel, voice: chosenVoice });
  } catch (err) {
    console.error('[AI:tts] Error:', err);
    res.status(500).json({ error: err.message || 'TTS generation failed' });
  }
});

// ---------------------------------------------------------------------------
// POST /open-world — Open World Scene Generation (SSE Streaming)
// ---------------------------------------------------------------------------

router.post('/open-world', async (req, res) => {
  try {
    const userId = req.userId;

    const quota = await checkQuota(userId, 'llm');
    if (!quota.allowed) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`data: ${JSON.stringify({ type: 'error', error: quota.reason })}\n\n`);
      res.end();
      return;
    }

    const db = await getDb();
    const rt = resolveRuntimeConfig(db);

    const {
      systemPrompt,
      userMessage,
      entityRefImages,
      userUploadedImages,
      providerOverride,
      modelOverride,
      apiKeyOverride,
      storyArchive,
    } = req.body || {};

    const provider = (providerOverride && String(providerOverride).trim()) || rt.llmProvider;
    const model = (modelOverride && String(modelOverride).trim()) || rt.llmModel;
    const customApiKey = apiKeyOverride && String(apiKeyOverride).trim() ? String(apiKeyOverride).trim() : '';
    console.log(`[AI:open-world] Generating via ${provider}/${model}`);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    if (!userMessage) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: 'userMessage is required.' })}\n\n`);
      res.end();
      return;
    }

    // Inform client of the exact resolved backend provider & model immediately
    res.write(`data: ${JSON.stringify({ type: 'meta', provider, model })}\n\n`);

    let aborted = false;
    const abortController = new AbortController();
    res.on('close', () => {
      aborted = true;
      abortController.abort();
    });

    let fullResponse = '';
    let tokensIn = Math.ceil(((systemPrompt || '').length + userMessage.length) / 4);
    let tokensOut = 0;

    if (provider === 'antigravity') {
      // Keep-alive heartbeat while agy thinks (prevents proxy/tunnel idle timeout)
      const heartbeat = setInterval(() => {
        if (!aborted && !res.writableEnded) res.write(': ping\n\n');
      }, 8000);
      try {
        const messages = [];
        if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
        messages.push({ role: 'user', content: userMessage });

        const result = await agyChat(messages, {
          model: model || 'gemini-helium-medium',
          requireJson: true,
          attachedImages: userUploadedImages || [],
          storyArchive: typeof storyArchive === 'string' && storyArchive.length > 0 ? storyArchive : null,
          signal: abortController.signal,
          onReset: () => {
            if (!aborted && !res.writableEnded) {
              res.write(`data: ${JSON.stringify({ type: 'reset' })}\n\n`);
            }
          },
          onDelta: (delta) => {
            if (!aborted && !res.writableEnded) {
              res.write(`data: ${JSON.stringify({ type: 'text', text: delta })}\n\n`);
            }
          },
        });
        fullResponse = result.content;
        tokensIn = result.usage.tokensIn;
        tokensOut = result.usage.tokensOut;
        if (!result.streamed && !aborted && !res.writableEnded) {
          res.write(`data: ${JSON.stringify({ type: 'text', text: fullResponse })}\n\n`);
        }
      } finally {
        clearInterval(heartbeat);
      }

    } else if (provider === 'gemini' || provider === 'hyprlab') {
      const apiKey = customApiKey || (provider === 'gemini' ? (rt.geminiKey || rt.llmApiKey) : rt.llmApiKey);
      if (!apiKey) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: `No API key configured for ${provider}.` })}\n\n`);
        res.end();
        return;
      }
      const geminiBase = (rt.llmEndpoint || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      const geminiUrl = `${geminiBase}/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;

      const userParts = [];
      if (Array.isArray(entityRefImages)) {
        for (const ref of entityRefImages) {
          if (!ref.base64 || !ref.base64.startsWith('data:')) continue;
          const m = ref.base64.match(/^data:([^;]+);base64,(.+)$/);
          if (m) {
            userParts.push({ inlineData: { mimeType: m[1], data: m[2] } });
            userParts.push({ text: `[Reference image: ${ref.entityName}]` });
          }
        }
      }
      if (Array.isArray(userUploadedImages)) {
        for (const img of userUploadedImages) {
          if (!img.base64 || !img.base64.startsWith('data:')) continue;
          const m = img.base64.match(/^data:([^;]+);base64,(.+)$/);
          if (m) {
            userParts.push({ inlineData: { mimeType: m[1], data: m[2] } });
            if (img.label) userParts.push({ text: `[Uploaded: ${img.label}]` });
          }
        }
      }
      userParts.push({ text: userMessage });

      const geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
          contents: [{ role: 'user', parts: userParts }],
          generationConfig: {
            temperature: 0.85,
            maxOutputTokens: 65536,
            responseMimeType: 'application/json',
          },
        }),
        signal: abortController.signal,
      });

      if (!geminiRes.ok) {
        const errText = await geminiRes.text().catch(() => 'Unknown error');
        res.write(`data: ${JSON.stringify({ type: 'error', error: `LLM error ${geminiRes.status}: ${errText.slice(0, 300)}` })}\n\n`);
        res.end();
        return;
      }

      let buf = '';
      for await (const chunk of geminiRes.body) {
        if (aborted) break;
        buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const jsonStr = line.slice(6).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(jsonStr);
            const text = parsed?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text && !aborted) {
              fullResponse += text;
              res.write(`data: ${JSON.stringify({ type: 'text', text })}\n\n`);
            }
          } catch {}
        }
      }
      tokensOut = Math.ceil(fullResponse.length / 4);

    } else {
      // OpenRouter or OpenAI-compatible SSE
      const isOR = provider === 'openrouter';
      const apiKey = customApiKey || (isOR ? (rt.openrouterKey || rt.llmApiKey) : rt.llmApiKey);
      if (!apiKey) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: `No API key configured for ${provider}.` })}\n\n`);
        res.end();
        return;
      }
      const baseUrl = (isOR ? 'https://openrouter.ai/api/v1' : (rt.llmEndpoint || 'https://api.openai.com/v1')).replace(/\/+$/, '');
      const chatUrl = `${baseUrl}/chat/completions`;

      const messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });

      // Include user-uploaded images as multimodal parts if present
      if (Array.isArray(userUploadedImages) && userUploadedImages.length > 0) {
        const parts = [];
        for (const img of userUploadedImages) {
          if (img.base64 && img.base64.startsWith('data:image/')) {
            parts.push({ type: 'image_url', image_url: { url: img.base64 } });
            if (img.label) parts.push({ type: 'text', text: `[Uploaded: ${img.label}]` });
          }
        }
        parts.push({ type: 'text', text: userMessage });
        messages.push({ role: 'user', content: parts });
      } else {
        messages.push({ role: 'user', content: userMessage });
      }

      const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      };
      if (isOR) {
        headers['HTTP-Referer'] = 'https://dream-e.local';
        headers['X-Title'] = 'Dream-E';
      }

      const oaiRes = await fetch(chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          stream: true,
          temperature: 0.85,
          max_tokens: 32768,
          messages,
          response_format: { type: 'json_object' },
        }),
        signal: abortController.signal,
      });

      if (!oaiRes.ok) {
        const errText = await oaiRes.text().catch(() => 'Unknown error');
        res.write(`data: ${JSON.stringify({ type: 'error', error: `LLM error ${oaiRes.status}: ${errText.slice(0, 300)}` })}\n\n`);
        res.end();
        return;
      }

      let buf = '';
      for await (const chunk of oaiRes.body) {
        if (aborted) break;
        buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const jsonStr = line.slice(6).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(jsonStr);
            const text = parsed.choices?.[0]?.delta?.content;
            if (text && !aborted) {
              fullResponse += text;
              res.write(`data: ${JSON.stringify({ type: 'text', text })}\n\n`);
            }
          } catch {}
        }
      }
      tokensOut = Math.ceil(fullResponse.length / 4);
    }

    if (!aborted) {
      await logUsage(userId, 'llm', provider, model, { tokensIn, tokensOut });
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
        res.end();
      }
    }
  } catch (err) {
    if (!res.writableEnded) {
      const msg = err.message || 'Unknown error';
      if (msg.includes('abort') || msg.includes('AbortError') || err.code === 'ABORTED') {
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ type: 'error', error: msg })}\n\n`);
      res.end();
    }
  }
});

// ---------------------------------------------------------------------------
// POST /chat & POST /storyteller-chat — Conversational LLM Endpoints
// ---------------------------------------------------------------------------

async function handleChatStream(req, res, historyMap) {
  try {
    const userId = req.userId;
    const quota = await checkQuota(userId, 'llm');
    if (!quota.allowed) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ type: 'error', error: quota.reason })}\n\n`);
      res.end();
      return;
    }

    const db = await getDb();
    const rt = resolveRuntimeConfig(db);
    const { message, systemPrompt, gameContext, history, providerOverride, modelOverride, apiKeyOverride } = req.body || {};
    const provider = (providerOverride && String(providerOverride).trim()) || rt.llmProvider;
    const model = (modelOverride && String(modelOverride).trim()) || rt.llmModel;
    const customApiKey = apiKeyOverride && String(apiKeyOverride).trim() ? String(apiKeyOverride).trim() : '';
    console.log(`[AI:chat] Streaming via ${provider}/${model}`);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    if (!message) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: 'Message is required.' })}\n\n`);
      res.end();
      return;
    }

    if (!historyMap.has(userId)) historyMap.set(userId, []);
    const chatHistory = historyMap.get(userId);
    const freshSystemMsg = systemPrompt
      ? (gameContext ? `${systemPrompt}\n\n[CURRENT STORY CONTEXT]\n${gameContext}` : systemPrompt)
      : null;

    // When the client supplies explicit conversation history (e.g. per-project
    // Storyteller chat), rebuild cleanly from that history so switching projects
    // or clearing chat never leaks stale cross-project turns.
    if (Array.isArray(history)) {
      chatHistory.length = 0;
      if (freshSystemMsg) {
        chatHistory.push({ role: 'system', content: freshSystemMsg });
      }
      for (const h of history) {
        if (h?.role && h?.content) chatHistory.push({ role: h.role, content: h.content });
      }
    } else if (freshSystemMsg) {
      if (chatHistory.length === 0) {
        chatHistory.push({ role: 'system', content: freshSystemMsg });
      } else if (chatHistory[0]?.role === 'system') {
        // Keep the Storyteller up-to-date with the latest played scenes!
        chatHistory[0].content = freshSystemMsg;
      }
    }
    chatHistory.push({ role: 'user', content: message });

    let aborted = false;
    const abortController = new AbortController();
    res.on('close', () => { aborted = true; abortController.abort(); });

    let assistantResponse = '';

    if (provider === 'antigravity') {
      let streamedAny = false;
      const result = await agyChat(chatHistory, {
        model: model || 'gemini-helium-medium',
        requireJson: false,
        signal: abortController.signal,
        onDelta: (delta) => {
          streamedAny = true;
          if (!aborted && !res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: 'text', text: delta })}\n\n`);
          }
        },
      });
      assistantResponse = result.content;
      if (!streamedAny && !aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'text', text: assistantResponse })}\n\n`);
      }
    } else if (provider === 'gemini' || provider === 'hyprlab') {
      const apiKey = customApiKey || (provider === 'gemini' ? (rt.geminiKey || rt.llmApiKey) : rt.llmApiKey);
      if (!apiKey) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: 'LLM API key not configured.' })}\n\n`);
        res.end();
        return;
      }
      const geminiBase = (rt.llmEndpoint || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      const geminiUrl = `${geminiBase}/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;
      const contents = chatHistory.filter((m) => m.role !== 'system').map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.content }],
      }));
      const gemRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: chatHistory.find((m) => m.role === 'system')?.content || '' }] },
          contents,
          generationConfig: { temperature: 0.7, maxOutputTokens: 16384 },
        }),
        signal: abortController.signal,
      });
      if (!gemRes.ok) {
        const errText = await gemRes.text().catch(() => 'Unknown error');
        res.write(`data: ${JSON.stringify({ type: 'error', error: `Gemini error ${gemRes.status}: ${errText.slice(0, 200)}` })}\n\n`);
        res.end();
        return;
      }
      let buf = '';
      for await (const chunk of gemRes.body) {
        if (aborted) break;
        buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const jsonStr = line.slice(6).trim();
          if (!jsonStr) continue;
          try {
            const parsed = JSON.parse(jsonStr);
            const text = parsed?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text && !aborted) {
              assistantResponse += text;
              res.write(`data: ${JSON.stringify({ type: 'text', text })}\n\n`);
            }
          } catch {}
        }
      }
    } else {
      const isOR = provider === 'openrouter';
      const apiKey = customApiKey || (isOR ? (rt.openrouterKey || rt.llmApiKey) : rt.llmApiKey);
      if (!apiKey) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: 'LLM API key not configured.' })}\n\n`);
        res.end();
        return;
      }
      const baseUrl = (isOR ? 'https://openrouter.ai/api/v1' : (rt.llmEndpoint || 'https://api.openai.com/v1')).replace(/\/+$/, '');
      const oaiRes = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          ...(isOR ? { 'HTTP-Referer': 'https://dream-e.local', 'X-Title': 'Dream-E' } : {}),
        },
        body: JSON.stringify({ model, stream: true, temperature: 0.7, max_tokens: 8192, messages: chatHistory }),
        signal: abortController.signal,
      });
      if (!oaiRes.ok) {
        const errText = await oaiRes.text().catch(() => 'Unknown error');
        res.write(`data: ${JSON.stringify({ type: 'error', error: `API error ${oaiRes.status}: ${errText.slice(0, 200)}` })}\n\n`);
        res.end();
        return;
      }
      let buf = '';
      for await (const chunk of oaiRes.body) {
        if (aborted) break;
        buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const jsonStr = line.slice(6).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(jsonStr);
            const text = parsed.choices?.[0]?.delta?.content;
            if (text && !aborted) {
              assistantResponse += text;
              res.write(`data: ${JSON.stringify({ type: 'text', text })}\n\n`);
            }
          } catch {}
        }
      }
    }

    if (!aborted) {
      chatHistory.push({ role: 'assistant', content: assistantResponse });
      const tokensIn = Math.ceil(chatHistory.reduce((s, m) => s + String(m.content || '').length, 0) / 4);
      const tokensOut = Math.ceil(assistantResponse.length / 4);
      await logUsage(userId, 'llm', provider, model, { tokensIn, tokensOut });
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
        res.end();
      }
    }
  } catch (err) {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: err.message || 'Chat failed' })}\n\n`);
      res.end();
    }
  }
}

router.post('/chat', (req, res) => handleChatStream(req, res, chatHistories));
router.post('/storyteller-chat', (req, res) => handleChatStream(req, res, storytellerHistories));

router.post('/chat-reset', (req, res) => {
  chatHistories.delete(req.userId);
  storytellerHistories.delete(req.userId);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /transcribe-audio — Speech-to-Text (ASR)
//   Default: OpenRouter `x-ai/grok-stt-2.0` (~500ms, via /audio/transcriptions)
//   Also supports multimodal OpenRouter models (Gemini Flash Lite, GPT Audio)
//   & Direct Google Gemini API, with optional per-request provider/model/key override
// ---------------------------------------------------------------------------

router.post('/transcribe-audio', async (req, res) => {
  try {
    const userId = req.userId;
    const db = await getDb();
    const rt = resolveRuntimeConfig(db);

    const {
      audioData,
      mimeType = 'audio/webm',
      providerOverride,
      modelOverride,
      apiKeyOverride,
    } = req.body || {};
    if (!audioData) {
      return res.status(400).json({ error: 'No audio data provided' });
    }

    const audioBytes = Buffer.from(audioData, 'base64').length;
    if (audioBytes < 100) {
      return res.status(400).json({ error: 'Audio recording too short' });
    }

    const asrProvider = (providerOverride && String(providerOverride).trim()) || rt.asrProvider;
    const asrModel = (modelOverride && String(modelOverride).trim()) || rt.asrModel;
    const customKey = apiKeyOverride && String(apiKeyOverride).trim() ? String(apiKeyOverride).trim() : '';
    let transcript = '';

    console.log(`[AI:asr] Transcribing ${(audioBytes / 1024).toFixed(1)}KB (${mimeType}) via ${asrProvider}/${asrModel}${customKey ? ' (custom key)' : ''}`);

    if (asrProvider === 'openrouter') {
      const key = customKey || rt.openrouterKey || rt.asrApiKey;
      if (!key) {
        return res.status(503).json({ error: 'OpenRouter API key not configured for ASR.' });
      }
      const { base64: wavB64, format } = await transcodeToWavBase64(audioData, mimeType);
      const orModel = asrModel.includes('/') ? asrModel : 'google/gemini-3.5-transcribe';
      const useDedicatedSttEndpoint = /(transcribe|stt|whisper|scribe|nova-3|chirp|parakeet|asr|universal-3|azure-llm-speech)/i.test(orModel);

      if (useDedicatedSttEndpoint) {
        // Dedicated fast STT endpoint on OpenRouter (Gemini 3.5 Transcribe, ElevenLabs Scribe, Voxtral, GPT Transcribe, Grok STT, Whisper, Deepgram, Chirp, Parakeet, etc.)
        const orRes = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${key}`,
            'HTTP-Referer': 'https://dream-e.local',
            'X-Title': 'Dream-E',
          },
          body: JSON.stringify({
            model: orModel,
            input_audio: { data: wavB64, format },
          }),
        });
        if (!orRes.ok) {
          const errText = await orRes.text();
          return res.status(502).json({ error: `OpenRouter STT error (${orRes.status}): ${errText.slice(0, 300)}` });
        }
        const orData = await orRes.json();
        transcript = String(orData.text || orData.transcript || '')
          .replace(/<\|[^|>]+\|>/g, '')
          .trim();
      } else {
        // Multimodal chat-completion audio transcription (Gemini Flash Lite, GPT Audio Mini, etc.)
        const orRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${key}`,
            'HTTP-Referer': 'https://dream-e.local',
            'X-Title': 'Dream-E',
          },
          body: JSON.stringify({
            model: orModel,
            temperature: 0,
            max_tokens: 2048,
            messages: [{
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'Transcribe exactly what is spoken in this audio recording in its original spoken language. Output ONLY the exact transcribed text with no commentary, labels, or quotes. If no speech is audible, output: [no speech detected]',
                },
                {
                  type: 'input_audio',
                  input_audio: { data: wavB64, format },
                },
              ],
            }],
          }),
        });

        if (!orRes.ok) {
          const errText = await orRes.text();
          return res.status(502).json({ error: `OpenRouter ASR error (${orRes.status}): ${errText.slice(0, 300)}` });
        }
        const orData = await orRes.json();
        transcript = String(orData.choices?.[0]?.message?.content || '').trim();
      }

    } else {
      const key = customKey || rt.geminiKey || rt.asrApiKey;
      if (!key) {
        return res.status(503).json({ error: 'Gemini API key not configured for ASR.' });
      }
      const gemModel = asrModel.replace(/^google\//, '') || 'gemini-2.5-flash-lite';
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${gemModel}:generateContent?key=${key}`;

      const geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [
              { inlineData: { mimeType, data: audioData } },
              { text: 'Transcribe exactly what is spoken in this audio recording in its original spoken language. Output ONLY the transcribed text with no commentary, labels, or formatting. If no speech is audible, output: [no speech detected]' },
            ],
          }],
          generationConfig: { temperature: 0, maxOutputTokens: 2048 },
        }),
      });
      if (!geminiRes.ok) {
        const errText = await geminiRes.text();
        return res.status(502).json({ error: `Gemini ASR error (${geminiRes.status}): ${errText.slice(0, 300)}` });
      }
      const geminiData = await geminiRes.json();
      transcript = String(geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    }

    await logUsage(userId, 'llm', asrProvider, asrModel, {
      tokensIn: Math.ceil(audioBytes / 100),
      tokensOut: Math.ceil(transcript.length / 4),
    });

    if (!transcript || transcript === '[no speech detected]') {
      return res.json({ transcript: '', noSpeech: true, provider: asrProvider, model: asrModel });
    }
    res.json({ transcript, provider: asrProvider, model: asrModel });
  } catch (err) {
    console.error('[AI:asr] Error:', err);
    res.status(500).json({ error: err.message || 'Transcription failed' });
  }
});

// ---------------------------------------------------------------------------
// GET /config & POST /config — Read & Update AI Provider Configuration
// ---------------------------------------------------------------------------

router.get('/config', async (req, res) => {
  try {
    const db = await getDb();
    const rt = resolveRuntimeConfig(db);
    const catalog = rt.hasAgy ? await agyCatalog() : { llm: [], image: [] };

    res.json({
      antigravityAvailable: rt.hasAgy,
      antigravityModels: catalog.llm,
      antigravityImageModels: catalog.image,
      llmProvider: rt.llmProvider,
      llmModel: rt.llmModel,
      llmEndpoint: rt.llmEndpoint,
      imageProvider: rt.imageProvider,
      imageModel: rt.imageModel,
      imageEndpoint: rt.imageEndpoint,
      ttsProvider: rt.ttsProvider,
      ttsModel: rt.ttsModel,
      ttsVoice: rt.ttsVoice,
      asrProvider: rt.asrProvider,
      asrModel: rt.asrModel,
      defaultImageStyle: rt.defaultImageStyle,
      hasOpenRouterKey: !!rt.openrouterKey,
      hasGeminiKey: !!rt.geminiKey,
      hasLlmKey: rt.llmProvider === 'antigravity' ? rt.hasAgy : !!rt.llmApiKey,
      hasImageKey: rt.imageProvider === 'antigravity' ? rt.hasAgy : !!rt.imageApiKey,
      hasTtsKey: !!rt.ttsApiKey,
      hasAsrKey: !!rt.asrApiKey,
      voices: Array.from(GEMINI_TTS_VOICES),
    });
  } catch (err) {
    console.error('[AI:config] Error:', err);
    res.status(500).json({ error: 'Failed to read AI configuration.' });
  }
});

router.post('/config', async (req, res) => {
  try {
    const db = await getDb();
    // Check admin status (in self-hosted single-user deployments the owner is admin)
    const adminCheck = db.exec('SELECT is_admin FROM user_limits WHERE user_id = ?', [req.userId]);
    const isAdmin = adminCheck.length > 0 && adminCheck[0].values[0]?.[0] === 1;
    if (!isAdmin) {
      return res.status(403).json({ error: 'Admin permission required to update server AI configuration.' });
    }

    const body = req.body || {};
    const plainFields = {
      llmProvider: 'llm_provider',
      llmModel: 'llm_model',
      llmEndpoint: 'llm_endpoint',
      imageProvider: 'image_provider',
      imageModel: 'image_model',
      imageEndpoint: 'image_endpoint',
      ttsProvider: 'tts_provider',
      ttsModel: 'tts_model',
      ttsVoice: 'tts_voice',
      asrProvider: 'asr_provider',
      asrModel: 'asr_model',
      defaultImageStyle: 'default_image_style',
    };

    for (const [prop, dbKey] of Object.entries(plainFields)) {
      if (typeof body[prop] === 'string' && body[prop].trim() !== '') {
        setConfig(db, dbKey, body[prop].trim(), false);
      }
    }

    const secretFields = {
      openrouterApiKey: 'openrouter_api_key',
      geminiApiKey: 'gemini_api_key',
      llmApiKey: 'llm_api_key',
      imageApiKey: 'image_api_key',
      ttsApiKey: 'tts_api_key',
      asrApiKey: 'asr_api_key',
    };

    for (const [prop, dbKey] of Object.entries(secretFields)) {
      if (typeof body[prop] === 'string' && body[prop].trim() !== '') {
        setConfig(db, dbKey, body[prop].trim(), true);
      }
    }

    saveDb();
    const rt = resolveRuntimeConfig(db);
    res.json({
      success: true,
      llmProvider: rt.llmProvider,
      llmModel: rt.llmModel,
      imageProvider: rt.imageProvider,
      imageModel: rt.imageModel,
      ttsProvider: rt.ttsProvider,
      ttsModel: rt.ttsModel,
      ttsVoice: rt.ttsVoice,
      asrProvider: rt.asrProvider,
      asrModel: rt.asrModel,
      hasOpenRouterKey: !!rt.openrouterKey,
      hasGeminiKey: !!rt.geminiKey,
    });
  } catch (err) {
    console.error('[AI:config:save] Error:', err);
    res.status(500).json({ error: err.message || 'Failed to save AI configuration.' });
  }
});

// ---------------------------------------------------------------------------
// POST /config/test — Test AI Connectivity
// ---------------------------------------------------------------------------

router.post('/config/test', async (req, res) => {
  try {
    const { tab } = req.body || {};
    const db = await getDb();
    const rt = resolveRuntimeConfig(db);

    if (tab === 'llm') {
      if (rt.llmProvider === 'antigravity') {
        const r = await agyChat([{ role: 'user', content: 'Reply with ONLY the word OK.' }], {
          model: rt.llmModel || 'gemini-helium-low',
          timeoutMs: 30_000,
        });
        return res.json({ success: true, message: `Antigravity LLM OK (${rt.llmModel}): ${r.content.slice(0, 40)}` });
      }
      return res.json({
        success: !!rt.llmApiKey,
        message: rt.llmApiKey ? `${rt.llmProvider} (${rt.llmModel}) configured` : 'No LLM API key configured.',
      });
    }
    if (tab === 'image') {
      if (rt.imageProvider === 'antigravity') {
        return res.json({ success: rt.hasAgy, message: rt.hasAgy ? 'Antigravity Nano Banana 3 ready.' : 'agy CLI unavailable.' });
      }
      return res.json({ success: !!rt.imageApiKey, message: rt.imageApiKey ? `${rt.imageProvider} image ready.` : 'No image key configured.' });
    }
    if (tab === 'tts') {
      return res.json({ success: !!rt.ttsApiKey, message: rt.ttsApiKey ? `${rt.ttsProvider} TTS (${rt.ttsModel}) ready.` : 'No TTS key configured.' });
    }
    if (tab === 'asr') {
      return res.json({ success: !!rt.asrApiKey, message: rt.asrApiKey ? `${rt.asrProvider} ASR (${rt.asrModel}) ready.` : 'No ASR key configured.' });
    }
    res.json({ success: false, message: `Unknown tab: ${tab}` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || 'Test failed.' });
  }
});

module.exports = router;
