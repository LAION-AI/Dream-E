/**
 * =============================================================================
 * ANTIGRAVITY SUBSCRIPTION PROVIDER (agy CLI) — CommonJS
 * =============================================================================
 *
 * Powers Dream-E's LLM story generation (Gemini Helium, Gemini 4 Hydrogen,
 * Carbon, Neon) and Nano Banana 3 image generation (scenes, entity portraits,
 * and multi-angle Character Reference Style Sheets) directly via the host's
 * logged-in Antigravity CLI subscription.
 *
 * =============================================================================
 */

const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const execFileAsync = promisify(execFile);

const AGY_BIN = process.env.AGY_BIN
  || (fs.existsSync('/root/.local/bin/agy') ? '/root/.local/bin/agy' : 'agy');

const FALLBACK_LLM_MODELS = [
  { id: 'gemini-helium-low', name: 'Gemini Helium (Low — Ultra Fast)', provider: 'Antigravity' },
  { id: 'gemini-helium-medium', name: 'Gemini Helium (Medium — Fast)', provider: 'Antigravity' },
  { id: 'gemini-helium-high', name: 'Gemini Helium (High)', provider: 'Antigravity' },
  { id: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)', provider: 'Antigravity' },
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', provider: 'Antigravity' },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', provider: 'Antigravity' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', provider: 'Antigravity' },
  { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)', provider: 'Antigravity' },
  { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', provider: 'Antigravity' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', provider: 'Antigravity' },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', provider: 'Antigravity' },
  { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', provider: 'Antigravity' },
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', provider: 'Antigravity' },
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', provider: 'Antigravity' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', provider: 'Antigravity' },
];

const IMAGE_MODELS = [
  { id: 'nano-banana-3', name: 'Nano Banana 3 (Antigravity Subscription)', provider: 'Antigravity' },
];

let cachedCatalog = null;
let cachedAt = 0;

function agyEnv() {
  const env = { ...process.env };
  const extra = ['/root/.local/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  const cur = String(env.PATH || '').split(':').filter(Boolean);
  for (const p of extra) {
    if (!cur.includes(p)) cur.unshift(p);
  }
  env.PATH = cur.join(':');
  if (!env.HOME) env.HOME = '/root';
  return env;
}

function agyAvailable() {
  if (process.env.DREAME_DISABLE_ANTIGRAVITY === '1') return false;
  if (path.isAbsolute(AGY_BIN)) return fs.existsSync(AGY_BIN);
  return true;
}

async function agyCatalog({ force = false } = {}) {
  if (!force && cachedCatalog && Date.now() - cachedAt < 600_000) return cachedCatalog;
  let llm = [...FALLBACK_LLM_MODELS];
  if (agyAvailable()) {
    try {
      const { stdout } = await execFileAsync(AGY_BIN, ['models'], {
        timeout: 15_000,
        env: agyEnv(),
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = [];
      for (const rawLine of String(stdout).split(/\r?\n/)) {
        const line = rawLine
          .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
          .replace(/^[^\w]*Fetching available models\.{0,3}\s*/g, '')
          .trim();
        const m = /^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/.exec(line);
        if (m) parsed.push({ id: m[1].trim(), name: m[2].trim(), provider: 'Antigravity' });
      }
      if (parsed.length) llm = parsed;
    } catch (err) {
      console.warn('[antigravity] agy models failed, using fallback:', err.message);
    }
  }
  cachedCatalog = { llm, image: IMAGE_MODELS };
  cachedAt = Date.now();
  return cachedCatalog;
}

function runAgyProcess(args, { cwd, timeoutMs = 240_000, signal = null, onLine = null, stdinText = null } = {}) {
  return new Promise((resolve, reject) => {
    const useStdin = typeof stdinText === 'string';
    const child = spawn(AGY_BIN, args, {
      cwd,
      env: agyEnv(),
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    }
    const out = [];
    const err = [];
    let lineBuf = '';
    let settled = false;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(val);
    };

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000).unref();
    };

    const onAbort = () => {
      killChild();
      finish(reject, Object.assign(new Error('Generation cancelled.'), { code: 'ABORTED', statusCode: 499 }));
    };

    if (signal && signal.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(
        reject,
        Object.assign(
          new Error(`Antigravity timed out after ${Math.round(timeoutMs / 1000)}s. Try a faster model tier like gemini-helium-low.`),
          { code: 'LLM_TIMEOUT', statusCode: 504 }
        )
      );
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      out.push(d);
      if (onLine) {
        lineBuf += d.toString('utf8');
        const parts = lineBuf.split('\n');
        lineBuf = parts.pop() || '';
        for (const line of parts) {
          if (line.trim()) onLine(line);
        }
      }
    });
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (onLine && lineBuf.trim()) {
        onLine(lineBuf);
        lineBuf = '';
      }
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        finish(reject, new Error(`Antigravity CLI exited ${code}: ${(stderr || stdout).slice(0, 400)}`));
        return;
      }
      finish(resolve, { stdout, stderr });
    });
  });
}

function parseAgyJsonOutput(stdout) {
  const lines = String(stdout).trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && ('response' in obj || 'status' in obj)) return obj;
    } catch {}
  }
  return JSON.parse(String(stdout).trim());
}

function buildPromptFromMessages(
  messages,
  { requireJson = false, stagedImagePaths = [], archivePath = null } = {}
) {
  const parts = [];
  for (const m of messages || []) {
    const role = String(m.role || 'user').toUpperCase();
    const text = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n')
        : JSON.stringify(m.content);
    if (!text) continue;
    parts.push(`<<<${role}>>>\n${text}\n<<<END_${role}>>>`);
  }

  if (archivePath) {
    parts.push(
      `<<<STORY_ARCHIVE_SEARCH>>>\n`
      + `The COMPLETE, UNTRUNCATED verbatim archive of ALL scenes and ALL character/entity profiles & state histories is stored at:\n`
      + `  ${archivePath}\n`
      + `Whenever you need to verify ANY past detail, quote, promise, relationship, object, or continuity fact from earlier scenes that were compressed or omitted above, USE \`grep_search\` or \`read_file\` on ${archivePath} BEFORE writing your final response so you make ZERO continuity errors!\n`
      + `<<<END_STORY_ARCHIVE_SEARCH>>>`
    );
  }

  if (stagedImagePaths.length > 0) {
    const list = stagedImagePaths.map((it) => `- ${it.label}: ${it.filePath}`).join('\n');
    parts.push(
      `<<<ATTACHED_IMAGES>>>\nThe user attached image(s) saved at:\n${list}\n`
      + 'You may call read_file on these image paths if needed to understand their visual appearance before replying.\n<<<END_ATTACHED_IMAGES>>>'
    );
  }

  const allowedToolTargets = [
    archivePath ? `grep_search / read_file on ${archivePath}` : '',
    stagedImagePaths.length > 0 ? 'read_file on the explicitly listed attached image(s)' : '',
  ].filter(Boolean);

  parts.push(
    '<<<HOST_EXECUTION_RULE>>>\n'
    + 'You are acting strictly as the storytelling backend model for Dream-E. '
    + (allowedToolTargets.length > 0
      ? `You may ONLY use ${allowedToolTargets.join(' and ')}; do NOT run shell commands or inspect any other files. `
      : 'Do NOT call any tools, do NOT run shell commands, do NOT read or write any files. ')
    + (requireJson
      ? 'Your ENTIRE final reply MUST be ONE valid JSON object (no markdown fences, no commentary before or after the JSON object).'
      : 'Respond directly in your final message, strictly obeying the <<<SYSTEM>>> instructions.')
    + '\n<<<END_HOST_EXECUTION_RULE>>>'
  );
  return parts.join('\n\n');
}

/**
 * Safely fit a prompt inside agy's ~191KB single-message stdin window WITHOUT
 * ever losing <<<SYSTEM>>>, entity summaries, current scene, player action, or
 * writer instructions! Any trimmed middle portion of [STORY TIMELINE] remains
 * 100% verbatim and searchable via grep_search/read_file in story_archive.md.
 */
function fitPromptToAgyStdinWindow(prompt, archivePath, maxBytes = 176_000) {
  if (Buffer.byteLength(prompt, 'utf8') <= maxBytes) return prompt;

  const timelineMarker = '[STORY TIMELINE]';
  const currentSceneMarker = '\n\n[CURRENT SCENE:';
  const tlIdx = prompt.indexOf(timelineMarker);
  const csIdx = prompt.indexOf(currentSceneMarker, tlIdx >= 0 ? tlIdx : 0);

  if (tlIdx >= 0 && csIdx > tlIdx) {
    const head = prompt.slice(0, tlIdx);
    const tail = prompt.slice(csIdx);
    const timelineBody = prompt.slice(tlIdx, csIdx);
    const notice =
      `${timelineMarker}\n[Earlier scenes moved to ${archivePath} to fit direct window — ` +
      `use grep_search or read_file on ${archivePath} whenever you need to verify any earlier scene, quote, or detail!]\n\n` +
      `[MOST RECENT SCENES — COMPLETE VERBATIM]\n`;
    const budgetForRecent = Math.max(
      12_000,
      maxBytes - Buffer.byteLength(head + notice + tail, 'utf8') - 1024
    );
    // Keep the MOST RECENT scenes verbatim from the tail of timelineBody!
    let recentSlice = timelineBody.slice(-budgetForRecent);
    const cleanSceneStart = recentSlice.indexOf('--- Scene ');
    if (cleanSceneStart > 0 && cleanSceneStart < recentSlice.length - 1000) {
      recentSlice = recentSlice.slice(cleanSceneStart);
    }
    const fitted = head + notice + recentSlice + tail;
    if (Buffer.byteLength(fitted, 'utf8') <= maxBytes) return fitted;
  }

  // Fallback for unusually huge non-timeline prompts: preserve head (system) + tail (current scene + action + rules)
  const keepHead = Math.floor(maxBytes * 0.35);
  const keepTail = Math.floor(maxBytes * 0.60);
  return (
    prompt.slice(0, keepHead) +
    `\n\n[...middle context moved to ${archivePath} — use grep_search / read_file on ${archivePath} to look up any detail...]\n\n` +
    prompt.slice(-keepTail)
  );
}

/**
 * Call an Antigravity LLM (Helium / Hydrogen / Carbon / Neon) via `agy`.
 * Uses `--input-format text --output-format stream-json` over stdin (up to ~176KB
 * direct verbatim window with zero argv limits or read_file truncation!) plus
 * optional agentic search over `story_archive.md` when a story is compressed or
 * exceeds the direct window.
 */
async function agyChat(
  messages,
  {
    model = 'gemini-helium-medium',
    requireJson = false,
    attachedImages = [],
    storyArchive = null,
    timeoutMs = 180_000,
    signal = null,
    onDelta = null,
    onReset = null,
  } = {}
) {
  if (!agyAvailable()) {
    throw Object.assign(new Error('Antigravity CLI (agy) is not available on this host.'), { statusCode: 503 });
  }
  const started = Date.now();
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreame-agy-'));
  try {
    const stagedImagePaths = [];
    for (let i = 0; i < (attachedImages || []).length; i++) {
      const item = attachedImages[i];
      const b64 = typeof item === 'string' ? item : item?.base64;
      const label = (typeof item === 'object' && item?.label) ? item.label : `Uploaded Image #${i}`;
      const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(String(b64 || ''));
      if (!m) continue;
      const ext = m[1].includes('jpeg') || m[1].includes('jpg') ? 'jpg' : m[1].includes('webp') ? 'webp' : 'png';
      const filePath = path.join(sandboxDir, `upload_${i}_${randomBytes(3).toString('hex')}.${ext}`);
      fs.writeFileSync(filePath, Buffer.from(m[2], 'base64'));
      stagedImagePaths.push({ label, filePath });
    }

    // Check raw prompt size first; mount story_archive.md whenever the client
    // compressed older scenes OR the raw prompt exceeds agy's ~176KB direct stdin window!
    const rawPromptCheck = buildPromptFromMessages(messages, { requireJson, stagedImagePaths });
    const rawBytes = Buffer.byteLength(rawPromptCheck, 'utf8');
    let archivePath = null;
    if (storyArchive || rawBytes > 176_000) {
      archivePath = path.join(sandboxDir, 'story_archive.md');
      const archiveContent = storyArchive || rawPromptCheck;
      fs.writeFileSync(archivePath, archiveContent, 'utf8');
      console.log(
        `[antigravity:archive] Mounted story_archive.md (${Math.round(Buffer.byteLength(archiveContent, 'utf8') / 1024)}KB) for agentic search (rawPrompt=${Math.round(rawBytes / 1024)}KB)`
      );
    }

    let prompt = buildPromptFromMessages(messages, { requireJson, stagedImagePaths, archivePath });
    if (Buffer.byteLength(prompt, 'utf8') > 176_000 && archivePath) {
      prompt = fitPromptToAgyStdinWindow(prompt, archivePath, 176_000);
    }
    const needsTools = stagedImagePaths.length > 0 || Boolean(archivePath);

    const buildArgs = (useNoServer) => {
      const args = [
        '--model', model,
        '--input-format', 'text',
        '--output-format', 'stream-json',
        '--disable-slash-commands',
      ];
      if (useNoServer) args.push('--no-server');
      if (needsTools) {
        args.push('--dangerously-skip-permissions');
      }
      return args;
    };

    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 800));
      let streamedText = '';
      let finalResultObj = null;
      let firstTokenMs = null;

      const handleStreamLine = (line) => {
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'step_update' && ev.step_update?.step_type === 'tool') {
            // If the agent invoked grep_search / read_file on story_archive.md after
            // emitting any pre-tool text, clear the client buffer before the final answer!
            if (streamedText.length > 0) {
              streamedText = '';
              if (onReset) onReset();
            }
          } else if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response') {
            const delta = ev.step_update.text_delta;
            if (typeof delta === 'string' && delta.length > 0) {
              if (firstTokenMs === null) firstTokenMs = Date.now() - started;
              streamedText += delta;
              if (onDelta) onDelta(delta);
            }
          } else if (ev.event === 'result' && ev.result) {
            finalResultObj = ev.result;
          }
        } catch {}
      };

      try {
        // Attempt 0: warm shared server (faster); Attempt 1 fallback: --no-server
        const args = buildArgs(attempt > 0);
        const { stdout } = await runAgyProcess(args, {
          cwd: sandboxDir,
          timeoutMs,
          signal,
          onLine: handleStreamLine,
          stdinText: prompt,
        });

        const data = finalResultObj || parseAgyJsonOutput(stdout);
        if (data.status && data.status !== 'SUCCESS') {
          throw new Error(`Antigravity error (${data.status}): ${data.error || data.response || 'unknown'}`);
        }
        const content = String(data.response || streamedText || '').trim();
        if (!content) throw new Error(`Antigravity (${model}) returned an empty response.`);

        // If the backend didn't emit deltas (rare edge case), emit final content once
        if (!streamedText && onDelta) onDelta(content);

        const u = data.usage || {};
        const durationMs = Date.now() - started;
        console.log(
          `[antigravity:llm] model=${model} ttft=${firstTokenMs ?? durationMs}ms total=${durationMs}ms in=${u.input_tokens || 0} out=${u.output_tokens || 0} chars=${content.length}`
        );
        return {
          content,
          usage: {
            tokensIn: u.input_tokens || Math.ceil(prompt.length / 4),
            tokensOut: u.output_tokens || Math.ceil(content.length / 4),
          },
          model,
          streamed: streamedText.length > 0,
        };
      } catch (err) {
        lastErr = err;
        if (err.code === 'ABORTED') throw err;
        // If already streamed partial text, don't retry and corrupt client stream
        if (streamedText.length > 0) throw err;
        const msg = String(err.message || '');
        if (attempt === 0 && (msg.includes('server') || msg.includes('503') || msg.includes('UNAVAILABLE') || msg.includes('overloaded'))) {
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('Antigravity LLM call failed.');
  } finally {
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Generate an image using Nano Banana 3 via `agy` + `image-generator` subagent.
 *
 * Supports:
 *   - mode: 'scene' | 'portrait' | 'stylesheet'
 *   - refs: Array of data URLs OR `{ dataUrl: string, label?: string }`
 *   - previousSceneImage: optional data URL for visual scene continuity
 */
async function agyGenerateImage({
  prompt,
  width = 1280,
  height = 720,
  aspect = null,
  refs = [],
  previousSceneImage = null,
  mode = 'scene',
  model = 'nano-banana-3',
  timeoutMs = 180_000,
  signal = null,
} = {}) {
  if (!agyAvailable()) {
    throw Object.assign(new Error('Antigravity CLI (agy) is not available on this host.'), { statusCode: 503 });
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreame-agy-img-'));
  try {
    const stagedRefs = [];

    const stageDataUrl = (dataUrl, label) => {
      const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(String(dataUrl || ''));
      if (!m) return;
      const ext = m[1].includes('jpeg') || m[1].includes('jpg') ? 'jpg' : m[1].includes('webp') ? 'webp' : 'png';
      const filePath = path.join(workDir, `ref_${stagedRefs.length}_${randomBytes(3).toString('hex')}.${ext}`);
      fs.writeFileSync(filePath, Buffer.from(m[2], 'base64'));
      stagedRefs.push({ label, filePath });
    };

    for (let i = 0; i < (refs || []).length; i++) {
      const item = refs[i];
      if (typeof item === 'string') {
        stageDataUrl(item, `Entity Reference #${i + 1}`);
      } else if (item && typeof item === 'object' && item.dataUrl) {
        stageDataUrl(item.dataUrl, item.label || `Entity Reference #${i + 1}`);
      }
    }

    if (previousSceneImage) {
      stageDataUrl(
        previousSceneImage,
        'Previous Scene Image (maintain visual continuity of location, architecture, lighting, atmosphere, and character placement where consistent with the new action)'
      );
    }

    // Determine aspect ratio
    let aspectStr = aspect;
    if (!aspectStr) {
      if (mode === 'stylesheet') aspectStr = '16:9';
      else if (mode === 'portrait') aspectStr = '3:4';
      else if (Math.abs(width - height) < 64) aspectStr = '1:1';
      else aspectStr = width > height ? '16:9' : '9:16';
    }

    const aspectDesc = aspectStr === '16:9'
      ? '16:9 widescreen landscape'
      : aspectStr === '3:4'
        ? '3:4 vertical character portrait'
        : aspectStr === '2:3'
          ? '2:3 vertical portrait'
          : aspectStr === '1:1'
            ? '1:1 square'
            : aspectStr;

    let finalBrief = prompt;
    if (mode === 'stylesheet') {
      finalBrief = [
        'Ultra-photorealistic studio casting reference turnaround sheet photographed on medium-format cinema camera against a clean neutral studio gray backdrop, real human photography (NEVER illustration, CGI, or 3D render).',
        'Layout: 4 crisp full-body photographic views side-by-side — (1) Front view, (2) Three-quarter front view, (3) Side profile view, (4) Back view — clearly showing the exact real-world person\'s face, hairstyle, body build, proportions, posture, and full outfit from every angle under clean, realistic studio lighting with natural skin texture.',
        'STRICTLY match the exact face, age, ethnicity, attractiveness, hair, build, and clothing of the attached portrait reference photograph.',
        `Character specification: ${prompt}`,
      ].join(' ');
    }

    const refInstruction = stagedRefs.length > 0
      ? 'STRICT CHARACTER LIKENESS & BODY-BUILD LOCK — Reference image files on disk (MUST pass all of these to image-generator and strictly lock each character\'s EXACT facial bone structure, eyes, nose, mouth, skin tone, age, hair, body build/physique, height proportions, outfits, object designs, and location continuity — NEVER drift to generic faces or alter body builds):\n'
        + stagedRefs.map((r) => `- ${r.label}: ${r.filePath}`).join('\n')
      : '';

    const agyPrompt = [
      'Use invoke_subagent with TypeName "image-generator" (Role "Dream-E Illustrator") to generate ONE high-quality image.',
      `Aspect ratio: ${aspectDesc}.`,
      refInstruction,
      `Image brief: ${finalBrief}`,
      'After the image-generator subagent finishes and returns the saved file path, reply with ONLY valid JSON and no other text: {"path": "<exact absolute file path>", "error": null}. If generation fails, reply with {"path": null, "error": "<reason>"}.',
    ].filter(Boolean).join('\n\n');

    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 2500));
      try {
        const args = [
          '--model', 'gemini-helium-low',
          '--output-format', 'json',
          '--dangerously-skip-permissions',
          '--disable-slash-commands',
          `-p=${agyPrompt}`,
        ];
        const { stdout } = await runAgyProcess(args, { cwd: workDir, timeoutMs, signal });
        const data = parseAgyJsonOutput(stdout);
        const text = String(data.response || '');
        let imgPath = null;

        const jsonMatch = text.match(/\{[\s\S]*?"path"[\s\S]*?\}/);
        if (jsonMatch) {
          try {
            const parsed = JSON.parse(jsonMatch[0]);
            if (parsed.path && typeof parsed.path === 'string') imgPath = parsed.path;
            else if (parsed.error) lastErr = new Error(String(parsed.error));
          } catch {}
        }
        if (!imgPath) {
          const pathMatch = text.match(/(\/[^\s"'`<>]+\.(?:png|jpe?g|webp))/i);
          if (pathMatch) imgPath = pathMatch[1];
        }

        if (imgPath && fs.existsSync(imgPath)) {
          const buffer = fs.readFileSync(imgPath);
          const ext = path.extname(imgPath).toLowerCase();
          const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
          const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
          console.log(
            `[antigravity:image] mode=${mode} aspect=${aspectStr} refs=${stagedRefs.length} bytes=${buffer.length}`
          );
          return { dataUrl, mime, model };
        }

        if (!lastErr) {
          lastErr = new Error(`Nano Banana 3 did not return a saved image: ${text.slice(0, 220)}`);
        }
      } catch (err) {
        lastErr = err;
        if (err.code === 'ABORTED') throw err;
      }
    }

    throw lastErr || new Error('Antigravity Nano Banana 3 image generation failed.');
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  AGY_BIN,
  agyAvailable,
  agyCatalog,
  agyChat,
  agyGenerateImage,
};
