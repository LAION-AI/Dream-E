/**
 * =============================================================================
 * OPEN WORLD SERVICE — AI Scene Generation for Open World Mode
 * =============================================================================
 *
 * Handles the full pipeline for open-world scene generation:
 *   1. Build context from game state (via openWorldContext)
 *   2. Stream the AI response (scene text appears in real-time)
 *   3. Parse structured metadata (choices, image prompt, variable changes)
 *   4. Generate scene image (with retry on failure)
 *   5. Create new scene node in the game state
 *
 * Status updates are emitted throughout for the StatusBox UI.
 *
 * =============================================================================
 */

import { buildOpenWorldContext } from './openWorldContext';
import { useImageGenStore } from '@/stores/useImageGenStore';
import { blobUrlToBase64, registerBlob } from '@/utils/blobCache';
import { authFetch } from '@services/authService';
import { resolveApiUrl, isVaultUrl, vaultAssetIdFromUrl, vaultGetDataUrl } from '@services/nativeBridge';
import type { Project, Entity } from '@/types';
import type { GameSession } from '@/types';

// =============================================================================
// TYPES
// =============================================================================

export type OpenWorldStatus =
  | { phase: 'building_context'; detail: string }
  | { phase: 'generating_text'; detail: string }
  | { phase: 'parsing_response'; detail: string }
  | { phase: 'generating_entity_images'; detail: string }
  | { phase: 'generating_image'; detail: string; attempt?: number }
  | { phase: 'searching_music'; detail: string }
  | { phase: 'creating_scene'; detail: string }
  | { phase: 'ready'; detail: string }
  | { phase: 'error'; detail: string };

export interface EntityUpdate {
  stateNote?: string;
  profilePatch?: Record<string, unknown>;
  stateChanges?: string[];
}

export interface NewEntitySpec {
  category: string;
  name: string;
  description: string;
  summary?: string;
  isPlayerCharacter?: boolean;
  ttsVoice?: string;
  profile?: Record<string, unknown>;
}

export interface LabeledReferenceImage {
  dataUrl?: string;
  assetId?: string;
  label: string;
}

export interface OpenWorldResult {
  sceneText: string;
  speakerName?: string;
  choices: string[];
  imageDataUrl?: string;
  imagePrompt?: string;
  usePreviousSceneImage?: boolean;
  variableChanges?: Record<string, unknown>;
  /** The exact text of the player's action that triggered this scene */
  playerAction?: string;
  /** IDs of entities present/relevant in this scene */
  presentEntityIds?: string[];
  /** New entities created by the AI in this scene */
  newEntities?: NewEntitySpec[];
  /** Entity IDs to remove permanently */
  removeEntities?: string[];
  /** Entity IDs to link to the new scene */
  entityLinks?: string[];
  /** New tracking variables to create */
  newVariables?: Array<{ name: string, type: string, defaultValue: any, description?: string }>;
  /** Image generation prompts for entities */
  generateEntityImages?: Record<string, string>;
  /** Should generate voiceover for this scene */
  generateVoiceover?: boolean;
  /** Per-entity state updates (state notes + profile patches) */
  entityUpdates?: Record<string, EntityUpdate>;
  sceneSummary?: string;
  /** Background music data URL from BM25 search */
  musicDataUrl?: string;
  /** Metadata about the assigned music track */
  musicMetadata?: { row_id: number; title: string; duration?: number };
  /** The complete raw JSON response from the AI model, stored for debugging/reference */
  rawAiResponse?: string;
  /** The full constructed context (user message) that was sent to the AI for this scene.
   *  Stored so the user can inspect what the LM saw when it wrote the scene. */
  constructedContext?: string;
  /** The system prompt that was sent to the AI for this scene */
  constructedSystemPrompt?: string;
  /** Array of 2-5 active plot threads / unresolved hooks / opportunities */
  floatingGoals?: string[];
  /** When user uploads images, maps entity IDs to 0-based image indices for assignment */
  assignUploadedImages?: Record<string, number>;
  /** Theory-of-mind for all characters present — keys are entity IDs */
  characterMindStates?: Record<string, { feeling: string; thinkingSituation: string; thinkingOthers: string; theoryOfMind: string }>;
  /** Array of 2-4 real-world educational fun facts related to scene content */
  curiosityFacts?: Array<{ title: string; fact: string; category: string }>;
}

interface OWMetadata {
  speakerName?: string;
  choices?: string[];
  imagePrompt?: string;
  reuseImage?: boolean;
  usePreviousSceneImage?: boolean;
  hiddenAntiClicheReasoning?: unknown;
  variableChanges?: Record<string, unknown>;
  presentEntityIds?: string[];
  newEntities?: NewEntitySpec[];
  removeEntities?: string[];
  entityLinks?: string[];
  newVariables?: Array<{ name: string, type: string, defaultValue: any, description?: string }>;
  generateEntityImages?: Record<string, string>;
  generateVoiceover?: boolean;
  entityUpdates?: Record<string, EntityUpdate>;
  sceneSummary?: string;
  /** Search query for BM25 background music. Only set when mood/location changes. */
  musicQuery?: string;
  /** Narrative tension analysis — reflects on recent tension arc */
  narrativeTensionAnalysis?: string;
  /** Array of 2-5 active plot threads / unresolved hooks / opportunities */
  floatingGoals?: string[];
  /** When user uploads images, maps entity IDs to 0-based image indices for assignment */
  assignUploadedImages?: Record<string, number>;
  /** Theory-of-mind for all characters present — keys are entity IDs */
  characterMindStates?: Record<string, { feeling: string; thinkingSituation: string; thinkingOthers: string; theoryOfMind: string }>;
  /** Array of 2-4 real-world educational fun facts related to scene content */
  curiosityFacts?: Array<{ title: string; fact: string; category: string }>;
}

// =============================================================================
// RESPONSE PARSER
// =============================================================================

/**
 * Coerce arbitrary LLM choice entries (string OR {id, text} / {label} objects) into clean strings.
 * Prevents React "Objects are not valid as a React child" crashes in the Editor & Player!
 */
function normalizeChoiceText(c: unknown): string {
  if (typeof c === 'string') return c.trim();
  if (c && typeof c === 'object') {
    const obj = c as Record<string, unknown>;
    const candidate = obj.text ?? obj.label ?? obj.title ?? obj.action ?? obj.description;
    if (typeof candidate === 'string') return candidate.trim();
  }
  return '';
}

function normalizeChoiceList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw.map(normalizeChoiceText).filter((s) => s.length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Attempt to fix common JSON issues that LLMs produce:
 * - Trailing commas before } or ]
 * - Single-line // comments
 */
function sanitizeJSON(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^\s*\/\/.*$/gm, '');
  s = s.replace(/,\s*([}\]])/g, '$1');
  return s;
}

/**
 * Fallback: extract individual fields via regex when JSON.parse fails.
 */
function extractFieldsFallback(raw: string): OWMetadata & { sceneText?: string } {
  const meta: OWMetadata & { sceneText?: string } = {};

  const extractStr = (field: string) => {
    const m = raw.match(new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 's'));
    return m ? m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n') : undefined;
  };

  meta.sceneText = extractStr('sceneText');
  meta.speakerName = extractStr('speakerName');
  meta.imagePrompt = extractStr('imagePrompt');
  meta.sceneSummary = extractStr('sceneSummary');
  meta.musicQuery = extractStr('musicQuery');

  const reuse = raw.match(/"reuseImage"\s*:\s*(true|false)/);
  if (reuse) meta.reuseImage = reuse[1] === 'true';

  const genVO = raw.match(/"generateVoiceover"\s*:\s*(true|false)/);
  if (genVO) meta.generateVoiceover = genVO[1] === 'true';

  const choicesMatch = raw.match(/"choices"\s*:\s*\[([\s\S]*?)\]/);
  if (choicesMatch) {
    const items = choicesMatch[1].match(/"([^"]+)"/g);
    if (items) meta.choices = items.map(s => s.replace(/^"|"$/g, ''));
  }

  const entityIds = raw.match(/"presentEntityIds"\s*:\s*\[([\s\S]*?)\]/);
  if (entityIds) {
    const ids = entityIds[1].match(/"([^"]+)"/g);
    if (ids) meta.presentEntityIds = ids.map(s => s.replace(/^"|"$/g, ''));
  }

  console.log('[OpenWorld] Fallback field extraction recovered:', Object.keys(meta).filter(k => (meta as any)[k] !== undefined).join(', '));
  return meta;
}

/**
 * Parse the AI response. The response is now structured JSON (enforced by
 * Gemini responseSchema or OpenAI response_format). Falls back to legacy
 * marker-based parsing for compatibility.
 *
 * The JSON contains sceneText directly as a field — no [SCENE_TEXT] markers needed.
 */
function parseOpenWorldResponse(
  fullText: string
): { sceneText: string; metadata: OWMetadata } {
  let trimmed = fullText.trim();

  // Strip markdown code fences if the model wrapped JSON in ```json ... ```
  // (common with Claude via HyprLab which doesn't enforce responseMimeType)
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  }

  // ── Primary path: parse as JSON (structured output) ───────────────
  // The model should return a JSON object with sceneText + metadata fields.
  let parsed: any = null;

  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Try sanitizing first
    try {
      parsed = JSON.parse(sanitizeJSON(trimmed));
      console.log('[OpenWorld] Sanitized JSON parse succeeded');
    } catch {
      console.warn('[OpenWorld] JSON parse failed, trying legacy format...');
    }
  }

  if (parsed && typeof parsed === 'object' && parsed.sceneText) {
    // Successfully parsed structured JSON output.
    // Strip entity ID brackets (e.g. [entity_abc123]) from the display text.
    // The LLM uses these internally to reference entities in imagePrompt, but
    // they should not appear in the narrative text shown to the player.
    const sceneText = (typeof parsed.sceneText === 'string' ? parsed.sceneText : String(parsed.sceneText))
      .replace(/\s*\[entity_[^\]]+\]/g, '');
    const metadata: OWMetadata = {
      speakerName: typeof parsed.speakerName === 'string' ? parsed.speakerName : 'Narrator',
      choices: normalizeChoiceList(parsed.choices),
      imagePrompt: typeof parsed.imagePrompt === 'string' ? parsed.imagePrompt : undefined,
      reuseImage: parsed.reuseImage,
      usePreviousSceneImage: parsed.usePreviousSceneImage,
      hiddenAntiClicheReasoning: parsed.hiddenAntiClicheReasoning,
      variableChanges: parsed.variableChanges,
      presentEntityIds: parsed.presentEntityIds,
      newEntities: parsed.newEntities,
      removeEntities: parsed.removeEntities,
      entityLinks: parsed.entityLinks,
      newVariables: parsed.newVariables,
      generateEntityImages: parsed.generateEntityImages,
      generateVoiceover: parsed.generateVoiceover,
      entityUpdates: parsed.entityUpdates,
      sceneSummary: typeof parsed.sceneSummary === 'string' ? parsed.sceneSummary : undefined,
      musicQuery: parsed.musicQuery,
      narrativeTensionAnalysis: parsed.narrativeTensionAnalysis,
      floatingGoals: parsed.floatingGoals,
      assignUploadedImages: parsed.assignUploadedImages,
      characterMindStates: parsed.characterMindStates,
      curiosityFacts: parsed.curiosityFacts,
    };
    console.log('[OpenWorld] Parsed structured JSON output successfully');
    return { sceneText, metadata };
  }

  // ── Legacy fallback: [SCENE_TEXT] + <<<OW_META>>> markers ─────────
  let sceneText = '';
  const textMatch = trimmed.match(/\[SCENE_TEXT\]([\s\S]*?)\[\/SCENE_TEXT\]/);
  if (textMatch) {
    sceneText = textMatch[1].trim();
  } else {
    const metaIdx = trimmed.indexOf('<<<OW_META>>>');
    sceneText = metaIdx >= 0 ? trimmed.slice(0, metaIdx).trim() : trimmed;
  }

  let metadata: OWMetadata = {};
  const metaMatch = trimmed.match(/<<<OW_META>>>([\s\S]*?)<<<\/OW_META>>>/);
  if (metaMatch) {
    try {
      metadata = JSON.parse(sanitizeJSON(metaMatch[1].trim()));
    } catch {
      metadata = extractFieldsFallback(metaMatch[1]);
    }
  } else if (!parsed) {
    // Last resort: regex extraction from the raw text
    const fb = extractFieldsFallback(trimmed);
    if (fb.sceneText) sceneText = fb.sceneText;
    metadata = fb;
  }

  // Strip entity ID brackets from legacy-parsed text too
  sceneText = sceneText.replace(/\s*\[entity_[^\]]+\]/g, '');

  return { sceneText, metadata };
}

// =============================================================================
// IMAGE GENERATION (with retry)
// =============================================================================

const MAX_IMAGE_RETRIES = 3;

/**
 * Fast client-side canvas JPEG compactor for non-server (local blob/dataUrl) reference images.
 * Shrinks multi-MB PNGs down to ~40-70KB JPEGs right on the phone so uploads never stall or abort!
 */
async function compactDataUrlOnClient(dataUrl: string, maxDim = 768): Promise<string> {
  if (!dataUrl || !dataUrl.startsWith('data:image/') || dataUrl.length < 180_000) return dataUrl;
  if (typeof document === 'undefined' || typeof Image === 'undefined') return dataUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const w = Math.max(1, Math.round((img.width || maxDim) * scale));
        const h = Math.max(1, Math.round((img.height || maxDim) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(dataUrl);
        ctx.drawImage(img, 0, 0, w, h);
        const compressed = canvas.toDataURL('image/jpeg', 0.80);
        resolve(compressed.length < dataUrl.length ? compressed : dataUrl);
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function generateImage(
  prompt: string,
  onStatus: (status: OpenWorldStatus) => void,
  referenceImages: Array<string | LabeledReferenceImage> = [],
  previousSceneImage?: string | null,
  previousSceneAssetId?: string | null
): Promise<string | undefined> {
  const settings = useImageGenStore.getState();

  // Append user's default image style to the prompt (from AI Settings)
  const styleTag = settings.defaultImageStyle?.trim();
  const fullPrompt = styleTag ? `${prompt}. Style: ${styleTag}` : prompt;

  const activeModel = settings.provider === 'gemini'
    ? (settings.geminiImageModel || settings.model || undefined)
    : (settings.model || undefined);
  const shortModelLabel = activeModel
    ? activeModel.replace(/^google\/gemini-/, '').replace(/^google\//, '')
    : (settings.provider || 'auto');

  // Server-managed AI routing handles OpenRouter, Antigravity Subscription, and Gemini keys.
  const genStart = Date.now();
  const hasPrev = !!(previousSceneAssetId || previousSceneImage);

  for (let attempt = 1; attempt <= MAX_IMAGE_RETRIES; attempt++) {
    const attemptStart = Date.now();
    onStatus({
      phase: 'generating_image',
      detail: attempt === 1
        ? `Generating image (${shortModelLabel}, ${referenceImages.length} refs${hasPrev ? ' + prev' : ''})...`
        : `Retry ${attempt}/${MAX_IMAGE_RETRIES} (${shortModelLabel})...`,
      attempt,
    });

    try {
      const res = await authFetch('/api/v2/ai/generate-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: attempt === 1 ? fullPrompt : simplifyPrompt(fullPrompt, attempt),
          width: 1280,
          height: 720,
          mode: 'scene',
          referenceImages,
          previousSceneImage: previousSceneAssetId ? undefined : (previousSceneImage || undefined),
          previousSceneAssetId: previousSceneAssetId || undefined,
          providerOverride: settings.provider || undefined,
          modelOverride: activeModel,
        }),
      });

      const attemptElapsed = ((Date.now() - attemptStart) / 1000).toFixed(1);

      if (!res.ok) {
        const errData = await res.json().catch(() => ({ error: 'Unknown error' }));
        const errMsg = errData.error || `HTTP ${res.status}`;

        // If API key is missing/invalid, don't retry
        if (errMsg.includes('key') || errMsg.includes('auth') || errMsg.includes('401') || errMsg.includes('403')) {
          onStatus({ phase: 'error', detail: `Image API auth error: ${errMsg}` });
          return undefined;
        }

        console.warn(`[OpenWorld] Image gen attempt ${attempt}/${MAX_IMAGE_RETRIES} failed (${attemptElapsed}s):`, errMsg);
        onStatus({
          phase: 'generating_image',
          detail: `Attempt ${attempt} failed (${attemptElapsed}s): ${errMsg.slice(0, 60)}. ${attempt < MAX_IMAGE_RETRIES ? 'Retrying...' : 'Giving up.'}`,
          attempt,
        });

        // Wait before retry (exponential backoff: 1s, 2s, 4s)
        if (attempt < MAX_IMAGE_RETRIES) {
          await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
        }
        continue;
      }

      const data = await res.json();
      if (data.dataUrl) {
        const totalElapsed = ((Date.now() - genStart) / 1000).toFixed(1);
        const usedModel = String(data.model || shortModelLabel).replace(/^google\/gemini-/, '').replace(/^google\//, '');
        console.log(`[OpenWorld] Image generated on attempt ${attempt} in ${totalElapsed}s (${data.provider || settings.provider}/${data.model || activeModel}, ${referenceImages.length} refs)`);
        onStatus({
          phase: 'generating_image',
          detail: `Image ready · ${usedModel} (${totalElapsed}s)`,
          attempt,
        });
        return data.dataUrl;
      }

      console.warn(`[OpenWorld] Image gen attempt ${attempt}: response OK but no dataUrl (${attemptElapsed}s)`);
    } catch (err) {
      const attemptElapsed = ((Date.now() - attemptStart) / 1000).toFixed(1);
      const errMsg = err instanceof Error ? err.message : 'Network error';
      console.warn(`[OpenWorld] Image gen attempt ${attempt}/${MAX_IMAGE_RETRIES} error (${attemptElapsed}s):`, errMsg);
      onStatus({
        phase: 'generating_image',
        detail: `Attempt ${attempt} failed (${attemptElapsed}s): ${errMsg.slice(0, 60)}. ${attempt < MAX_IMAGE_RETRIES ? 'Retrying...' : 'Giving up.'}`,
        attempt,
      });

      // Wait before retry
      if (attempt < MAX_IMAGE_RETRIES) {
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
      }
    }
  }

  const totalElapsed = ((Date.now() - genStart) / 1000).toFixed(1);
  onStatus({ phase: 'error', detail: `Image generation failed after ${MAX_IMAGE_RETRIES} attempts (${totalElapsed}s, continuing without image)` });
  return undefined;
}

/**
 * Simplify the image prompt on retry to avoid content filter issues.
 * Each attempt removes more potentially problematic details.
 */
function simplifyPrompt(original: string, attempt: number): string {
  let simplified = original;
  if (attempt >= 2) {
    // Remove mentions of violence, weapons, blood
    simplified = simplified.replace(/\b(blood|weapon|sword|gun|wound|dead|dying|kill)\b/gi, '');
    simplified = simplified.replace(/\b(violent|gore|graphic|disturbing)\b/gi, '');
  }
  if (attempt >= 3) {
    // Further simplify — keep only setting and mood
    const sentences = simplified.split(/[.!?]+/).filter((s) => s.trim());
    simplified = sentences.slice(0, 2).join('. ') + '. Fantasy illustration, detailed, atmospheric.';
  }
  return simplified.trim();
}

// =============================================================================
// MUSIC SEARCH + ASSIGNMENT
// =============================================================================

const MUSIC_API_BASE = '/api/music';

/**
 * Search the BM25 music database for a track matching the query,
 * download the audio, and return it as a data URL with metadata.
 */
export async function searchAndAssignMusic(
  query: string,
  onStatus?: (status: OpenWorldStatus) => void
): Promise<{ dataUrl: string; metadata: { row_id: number; title: string; duration?: number } } | undefined> {
  const musicFnStart = Date.now();
  onStatus?.({ phase: 'searching_music', detail: `Searching music: "${query}"...` });

  try {
    // Step 1: Search the BM25 server
    const searchRes = await fetch(resolveApiUrl(`${MUSIC_API_BASE}/search`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        search_field: 'situations',
        top_k: 3,
        singing_filter: 'no_singing',
      }),
    });

    if (!searchRes.ok) {
      console.warn('[OpenWorld] Music search HTTP error:', searchRes.status);
      return undefined;
    }

    const searchData = await searchRes.json();
    if (!searchData.results || searchData.results.length === 0) {
      console.log('[OpenWorld] No music results for query:', query);
      return undefined;
    }

    // Pick the top result
    const topResult = searchData.results[0];
    const rowId = topResult.row_id as number;
    let trackTitle = (topResult.title as string) || query;
    let trackDuration = (topResult.duration_seconds ?? topResult.duration) as number | undefined;

    onStatus?.({ phase: 'searching_music', detail: `Found: "${trackTitle}" — downloading...` });

    // Step 2: Resolve audio stream URL.
    // The local RPG Music BM25 server streams directly at `/api/music/audio/:rowId`.
    // Fall back to legacy `/api/music/track/:rowId` metadata endpoint if `/audio/:rowId` 404s.
    let audioRes = await fetch(resolveApiUrl(`${MUSIC_API_BASE}/audio/${rowId}`));
    if (!audioRes.ok) {
      const trackRes = await fetch(resolveApiUrl(`${MUSIC_API_BASE}/track/${rowId}`));
      if (!trackRes.ok) {
        console.warn('[OpenWorld] Track audio fetch failed:', audioRes.status, trackRes.status);
        return undefined;
      }
      const trackMeta = await trackRes.json();
      const audioUrl = trackMeta.audio_url as string;
      if (!audioUrl) {
        console.warn('[OpenWorld] Track has no audio URL');
        return undefined;
      }
      if (trackMeta.title) trackTitle = trackMeta.title;
      if (trackMeta.duration) trackDuration = trackMeta.duration;
      audioRes = await fetch(resolveApiUrl(audioUrl));
      if (!audioRes.ok) {
        console.warn('[OpenWorld] Audio download failed:', audioRes.status);
        return undefined;
      }
    }

    const blob = await audioRes.blob();
    if (!blob || blob.size < 1024) {
      console.warn('[OpenWorld] Downloaded music blob too small:', blob?.size);
      return undefined;
    }
    const audioBlob = blob.type && blob.type.startsWith('audio/')
      ? blob
      : new Blob([blob], { type: 'audio/mpeg' });
    const blobUrl = URL.createObjectURL(audioBlob);
    // Register in blobCache so rehydrateForSave can convert back to base64 for persistence
    registerBlob(blobUrl, audioBlob);

    const musicFnMs = Date.now() - musicFnStart;
    console.log(`[OpenWorld] Music ready in ${musicFnMs}ms: "${trackTitle}" (${Math.round(audioBlob.size / 1024)}KB) — stored as blob URL`);
    onStatus?.({ phase: 'searching_music', detail: `Music ready: "${trackTitle}" (${musicFnMs}ms)` });

    return {
      dataUrl: blobUrl,
      metadata: {
        row_id: rowId,
        title: trackTitle,
        duration: trackDuration,
      },
    };
  } catch (err) {
    console.warn('[OpenWorld] Music search/download error:', err);
    return undefined;
  }
}

// =============================================================================
// STREAMING AI CALL
// =============================================================================

/**
 * Incrementally extract and decode a top-level JSON string field (e.g. "sceneText"
 * or "replyText") from a partial streaming JSON buffer.
 * Handles JSON escape sequences (\n, \", \\, \t, \uXXXX) cleanly without flickering
 * on incomplete trailing escapes.
 */
function extractStreamingJsonString(
  rawJson: string,
  fieldName: string
): { value: string; complete: boolean } | null {
  const keyRe = new RegExp(`"${fieldName}"\\s*:\\s*"`);
  const match = keyRe.exec(rawJson);
  if (!match) return null;

  let i = match.index + match[0].length;
  let out = '';
  let complete = false;

  while (i < rawJson.length) {
    const ch = rawJson[i];
    if (ch === '\\') {
      if (i + 1 >= rawJson.length) break; // wait for next chunk
      const esc = rawJson[i + 1];
      if (esc === 'n') { out += '\n'; i += 2; }
      else if (esc === 'r') { out += '\r'; i += 2; }
      else if (esc === 't') { out += '\t'; i += 2; }
      else if (esc === '"') { out += '"'; i += 2; }
      else if (esc === '\\') { out += '\\'; i += 2; }
      else if (esc === '/') { out += '/'; i += 2; }
      else if (esc === 'b') { out += '\b'; i += 2; }
      else if (esc === 'f') { out += '\f'; i += 2; }
      else if (esc === 'u') {
        if (i + 5 >= rawJson.length) break; // wait for remaining hex digits
        const hex = rawJson.slice(i + 2, i + 6);
        const code = parseInt(hex, 16);
        if (!Number.isNaN(code)) out += String.fromCharCode(code);
        i += 6;
      } else {
        out += esc;
        i += 2;
      }
    } else if (ch === '"') {
      complete = true;
      break;
    } else {
      out += ch;
      i += 1;
    }
  }

  return {
    value: out.replace(/\s*\[entity_[^\]]+\]/g, ''),
    complete,
  };
}

/** Extract a completed top-level JSON boolean field (e.g. "reuseImage") from partial JSON */
function extractStreamingJsonBoolean(rawJson: string, fieldName: string): boolean | null {
  const m = new RegExp(`"${fieldName}"\\s*:\\s*(true|false)\\b`).exec(rawJson);
  if (!m) return null;
  return m[1] === 'true';
}

/** Extract a completed top-level JSON string array field (e.g. "presentEntityIds") from partial JSON */
function extractStreamingJsonStringArray(rawJson: string, fieldName: string): string[] | null {
  const m = new RegExp(`"${fieldName}"\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(rawJson);
  if (!m) return null;
  try {
    const arr = JSON.parse(`[${m[1]}]`);
    return Array.isArray(arr) ? arr.map((x) => String(x)).filter(Boolean) : null;
  } catch {
    return null;
  }
}

export interface EarlyImageCaptionPayload {
  imagePrompt: string;
  presentEntityIds: string[];
  usePreviousSceneImage: boolean;
  reuseImage: boolean;
}

/**
 * Send the context to the open-world endpoint and stream back the response.
 * Now sends separate systemPrompt + userMessage along with writer provider config.
 * Optionally includes entity reference images for Gemini multimodal context.
 * When `extractField` is provided (e.g. "sceneText" or "replyText"), incrementally
 * extracts and streams that decoded JSON string live to `onTextDelta` and fires
 * `onFieldComplete` the instant the closing quote arrives.
 * When `onEarlyImageCaptionReady` is provided, fires the instant `"imagePrompt"`
 * finishes closing in the stream so image generation starts IN PARALLEL while
 * `sceneText` is still being written!
 */
async function streamOpenWorldResponse(
  systemPrompt: string,
  userMessage: string,
  signal: AbortSignal,
  onTextDelta: (text: string) => void,
  entityRefImages: Array<{ entityId: string; entityName: string; base64: string }> = [],
  userUploadedImages: Array<{ base64: string; label: string }> = [],
  extractField?: string,
  onFieldComplete?: (completedText: string) => void,
  storyArchive?: string,
  onEarlyImageCaptionReady?: (payload: EarlyImageCaptionPayload) => void
): Promise<string> {
  // Use the server-side /api/v2/ai/open-world endpoint, forwarding the player's
  // selected Story Writer provider & model so switching models in Settings
  // (e.g. Carbon Medium, Hydrogen, Neon, Helium, OpenRouter) takes effect immediately.
  const writerCfg = useImageGenStore.getState().writer;
  const res = await authFetch('/api/v2/ai/open-world', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemPrompt,
      userMessage,
      entityRefImages,
      userUploadedImages,
      providerOverride: writerCfg.provider || undefined,
      modelOverride: writerCfg.model || undefined,
      apiKeyOverride: writerCfg.apiKey?.trim() || undefined,
      storyArchive: storyArchive || undefined,
    }),
    signal,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `Server error ${res.status}` }));
    throw new Error(err.error || `Server error ${res.status}`);
  }

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let fullText = '';
  let buffer = '';
  let lastExtracted = '';
  let fieldCompleted = false;
  let earlyImageFired = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(line.slice(6));
      } catch {
        continue;
      }
      if (parsed.type === 'meta' && parsed.model) {
        console.log(`[OpenWorld] Server confirmed model: ${parsed.provider || 'default'}/${parsed.model}`);
      } else if (parsed.type === 'reset') {
        // Backend completed an agentic archive search step and is now streaming the final JSON
        fullText = '';
        lastExtracted = '';
        fieldCompleted = false;
        earlyImageFired = false;
      } else if (parsed.type === 'text') {
        fullText += parsed.text;
        // Early image caption detection: the instant "imagePrompt" finishes closing,
        // launch image generation IN PARALLEL while sceneText is still streaming!
        if (onEarlyImageCaptionReady && !earlyImageFired) {
          const imgExtracted = extractStreamingJsonString(fullText, 'imagePrompt');
          if (imgExtracted && imgExtracted.complete && imgExtracted.value.trim().length > 12) {
            earlyImageFired = true;
            const presentEntityIds = extractStreamingJsonStringArray(fullText, 'presentEntityIds') || [];
            const reuseImage = extractStreamingJsonBoolean(fullText, 'reuseImage') === true;
            const usePrev = extractStreamingJsonBoolean(fullText, 'usePreviousSceneImage');
            onEarlyImageCaptionReady({
              imagePrompt: imgExtracted.value.trim(),
              presentEntityIds,
              usePreviousSceneImage: usePrev !== null ? usePrev : true,
              reuseImage,
            });
          }
        }
        if (extractField) {
          const extracted = extractStreamingJsonString(fullText, extractField);
          if (extracted) {
            if (extracted.value !== lastExtracted) {
              lastExtracted = extracted.value;
              onTextDelta(extracted.value);
            }
            if (extracted.complete && !fieldCompleted && extracted.value.trim().length > 0) {
              fieldCompleted = true;
              onFieldComplete?.(extracted.value);
            }
          }
        }
      } else if (parsed.type === 'error') {
        throw new Error(parsed.error);
      } else if (parsed.type === 'done') {
        return fullText;
      }
    }
  }

  return fullText;
}

// =============================================================================
// PUBLIC API
// =============================================================================

/**
 * Generate a new open-world scene based on the player's free-form action.
 *
 * Returns an abort function. Results and status updates are delivered via callbacks.
 */
export function generateOpenWorldScene(
  project: Project,
  session: GameSession,
  userAction: string,
  onStatus: (status: OpenWorldStatus) => void,
  onTextDelta: (text: string) => void,
  onComplete: (result: OpenWorldResult) => void,
  onError: (error: string) => void,
  onImageReady?: (imageDataUrl: string) => void,
  onMusicReady?: (musicDataUrl: string, metadata: { row_id: number; title: string; duration?: number }) => void,
  currentSceneImage?: string,
  onEntityImageReady?: (entityId: string, imageDataUrl: string) => void,
  /** User-uploaded images attached to the player's action (for reference image assignment) */
  userUploadedImages?: Array<{ base64: string; label: string }>,
  /** Fired the moment "sceneText" finishes streaming (while metadata JSON is still completing) — triggers early TTS! */
  onSceneTextComplete?: (sceneText: string) => void,
  /** Optional Storyteller meta-chat messages since last scene to weave into the writer context */
  storytellerChatExchange?: Array<{ role: string; content: string }>
): () => void {
  const controller = new AbortController();

  (async () => {
    const pipelineStart = Date.now();

    try {
      // ── Step 1: Build context ────────────────────────────────────
      const contextStart = Date.now();
      onStatus({ phase: 'building_context', detail: 'Gathering story context...' });

      let context = buildOpenWorldContext(project, session, userAction, undefined, storytellerChatExchange);
      const contextMs = Date.now() - contextStart;
      console.log(
        `[OpenWorld] Context built in ${contextMs}ms: ~${context.estimatedTokens} tokens (${context.userMessage.length} chars), ` +
        `${context.fullProfileEntityIds.length} full profiles, ` +
        `path: ${context.pathStats.full} full + ${context.pathStats.summarized} summarized scenes`
      );
      const tokK = Math.max(1, Math.round(context.estimatedTokens / 1000));
      const maxK = Math.max(1, Math.round(context.maxTokens / 1000));
      const archiveTag = context.compressed
        ? ` · ${context.pathStats.summarized} compressed + archive search`
        : context.storyArchive
          ? ` · full + archive search`
          : ` · ${context.pathStats.full} full scenes`;
      onStatus({
        phase: 'building_context',
        detail: `Context (~${tokK}K/${maxK}K tok, ${context.fullProfileEntityIds.length} profiles${archiveTag})`,
      });

      // ── Step 1.5: SKIPPED — portrait generation moved to post-text phase ──
      // Previously, ALL missing entity portraits were generated here BEFORE text
      // generation, which added 40-80s of latency before the user saw any text.
      // Now portraits are generated AFTER text generation in parallel with the
      // scene background image (Step 4.5 in the post-text pipeline). The writer
      // LLM still sees "[⚠ NO REFERENCE IMAGE]" warnings and includes entities
      // in generateEntityImages accordingly, so no portraits are lost — they're
      // just generated later, in parallel with other work.
      console.log(`[OpenWorld] Step 1.5: SKIPPED pre-scene portrait generation (deferred to post-text phase for faster text delivery)`);

      // ── Step 1b: Collect entity reference images for writing LLM ──
      // When the writer is Gemini, sending entity reference images as inline
      // data gives the LLM visual context about what characters/locations look
      // like, enabling it to write more visually consistent scene descriptions
      // and better imagePrompts. For non-Gemini writers, images are skipped
      // (OpenAI text-only models can't process inline images this way).
      const writerSettings = useImageGenStore.getState().writer;
      let writerRefImages: Array<{ entityId: string; entityName: string; base64: string }> = [];

      if (writerSettings.provider === 'gemini') {
        const entities = project.entities || [];
        // Collect reference images from entities that are likely relevant:
        // - All entities linked to the current scene
        // - Limit to first 5 to avoid bloating the context
        const currentNode = project.nodes.find(n => n.id === session.currentNodeId);
        const nodeData = currentNode?.data as Record<string, unknown> | undefined;
        const linkedIds = new Set<string>([
          ...((nodeData?.linkedCharacters as string[]) || []),
          ...((nodeData?.linkedLocations as string[]) || []),
          ...((nodeData?.linkedObjects as string[]) || []),
          ...((nodeData?.linkedConcepts as string[]) || []),
        ]);

        for (const entity of entities) {
          if (!entity.referenceImage) continue;
          // Prioritize entities linked to current scene, then include others up to limit
          if (!linkedIds.has(entity.id) && writerRefImages.length >= 5) continue;

          let base64 = '';
          if (entity.referenceImage.startsWith('data:')) {
            base64 = entity.referenceImage;
          } else if (entity.referenceImage.startsWith('blob:')) {
            const resolved = await blobUrlToBase64(entity.referenceImage);
            if (resolved) base64 = resolved;
          }

          if (base64) {
            writerRefImages.push({
              entityId: entity.id,
              entityName: entity.name,
              base64,
            });
          }
        }

        if (writerRefImages.length > 0) {
          console.log(`[OpenWorld] Sending ${writerRefImages.length} entity reference images to writing LLM: ${writerRefImages.map(r => r.entityName).join(', ')}`);
        } else {
          console.log('[OpenWorld] No entity reference images available for writing LLM (entities may lack referenceImage)');
        }
      }

      // ── Shared Scene Image Launcher (supports BOTH early mid-stream launch AND post-portrait Step 5) ──
      let earlyImageLaunched = false;
      let earlyImageReadyUrl: string | null = null;
      let sceneCompleted = false;

      const launchSceneImageGeneration = async (
        promptText: string,
        presentIds: string[],
        usePrevSceneFlag: boolean | undefined,
        newlyGeneratedRefs: Map<string, string>,
        isEarlyParallel: boolean
      ) => {
        const MAX_SCENE_REFS = 5;
        const primaryPortraitRefs: Array<{ src: string; label: string }> = [];
        const secondaryStyleRefs: Array<{ src: string; label: string }> = [];
        const seenIds = new Set<string>();

        const addEntityRefs = (eid: string) => {
          if (seenIds.has(eid)) return;
          seenIds.add(eid);
          const entity = project.entities?.find(e => e.id === eid);
          if (!entity || entity.category === 'concept') return;
          const catLabel = entity.category === 'character'
            ? (entity.isPlayerCharacter ? 'Player Character' : 'Character')
            : entity.category === 'location'
              ? 'Location'
              : 'Object';
          const name = entity.name || eid;

          if (newlyGeneratedRefs.has(eid)) {
            primaryPortraitRefs.push({
              src: newlyGeneratedRefs.get(eid)!,
              label: `${catLabel} Portrait Reference: ${name}`,
            });
          } else if (entity.referenceImage) {
            primaryPortraitRefs.push({
              src: entity.referenceImage,
              label: `${catLabel} Portrait Reference: ${name}`,
            });
          }
          if (entity.styleSheetImage) {
            secondaryStyleRefs.push({
              src: entity.styleSheetImage,
              label: `${catLabel} Style Sheet / Full-Body Turnaround: ${name}`,
            });
          }
        };

        for (const eid of presentIds) addEntityRefs(eid);

        const currentNode = project.nodes.find(n => n.id === session.currentNodeId);
        const nodeData = currentNode?.data as Record<string, unknown> | undefined;
        if (primaryPortraitRefs.length < 3 && usePrevSceneFlag !== false) {
          const currentLinkedIds = [
            ...((nodeData?.linkedCharacters as string[]) || []),
            ...((nodeData?.linkedLocations as string[]) || []),
            ...((nodeData?.linkedObjects as string[]) || []),
          ];
          for (const eid of currentLinkedIds) addEntityRefs(eid);
        }

        const rawLabeledRefs = [...primaryPortraitRefs, ...secondaryStyleRefs].slice(0, MAX_SCENE_REFS);

        const resolveToRefPayload = async (
          img: string,
          label: string
        ): Promise<LabeledReferenceImage | null> => {
          if (!img) return null;
          if (img.startsWith('asset:')) return { assetId: img.slice(6), label };
          if (isVaultUrl(img)) {
            const aid = vaultAssetIdFromUrl(img);
            if (aid) return { assetId: aid, label };
            const dataUrl = await vaultGetDataUrl(aid);
            return dataUrl ? { dataUrl: await compactDataUrlOnClient(dataUrl, 768), label } : null;
          }
          if (img.startsWith('data:image/')) {
            return { dataUrl: await compactDataUrlOnClient(img, 768), label };
          }
          if (img.startsWith('blob:')) {
            let base64 = await blobUrlToBase64(img);
            if (!base64) {
              await new Promise(r => setTimeout(r, 100));
              base64 = await blobUrlToBase64(img);
            }
            return base64 ? { dataUrl: await compactDataUrlOnClient(base64, 768), label } : null;
          }
          return null;
        };

        const isDreamRoomStart = currentSceneImage?.includes('dreamroom');
        const shouldSendPrev = usePrevSceneFlag === true && !!currentSceneImage && !isDreamRoomStart;
        const rawNodeBg = typeof nodeData?.backgroundImage === 'string' ? nodeData.backgroundImage : '';
        let prevSceneAssetId: string | null = null;
        if (shouldSendPrev) {
          if (rawNodeBg.startsWith('asset:')) {
            prevSceneAssetId = rawNodeBg.slice(6);
          } else if (currentSceneImage && isVaultUrl(currentSceneImage)) {
            prevSceneAssetId = vaultAssetIdFromUrl(currentSceneImage) || null;
          }
        }

        const [resolvedRefs, prevSceneRef] = await Promise.all([
          Promise.all(rawLabeledRefs.map((item) => resolveToRefPayload(item.src, item.label))),
          shouldSendPrev && !prevSceneAssetId && currentSceneImage
            ? resolveToRefPayload(currentSceneImage, 'Previous Scene')
            : Promise.resolve(null),
        ]);

        const refImages: LabeledReferenceImage[] = resolvedRefs.filter(
          (r): r is LabeledReferenceImage => r !== null
        );
        const prevSceneBase64 = prevSceneRef?.dataUrl || null;
        if (prevSceneRef?.assetId && !prevSceneAssetId) {
          prevSceneAssetId = prevSceneRef.assetId;
        }

        const imgStart = Date.now();
        try {
          const url = await generateImage(promptText, onStatus, refImages, prevSceneBase64, prevSceneAssetId);
          const imgMs = Date.now() - imgStart;
          if (url) {
            const totalMs = Date.now() - pipelineStart;
            if (isEarlyParallel && !sceneCompleted) {
              // Finished BEFORE text even finished streaming — stash so onComplete displays it instantly!
              earlyImageReadyUrl = url;
              onStatus({
                phase: 'generating_image',
                detail: `Image pre-generated early (${(imgMs / 1000).toFixed(1)}s) while text streams!`,
              });
              console.log(`[OpenWorld] Early parallel image finished BEFORE sceneText (${(imgMs / 1000).toFixed(1)}s)!`);
            } else if (onImageReady) {
              onStatus({
                phase: 'ready',
                detail: `Scene complete (image: ${(imgMs / 1000).toFixed(1)}s, total: ${(totalMs / 1000).toFixed(1)}s)`,
              });
              console.log(`[OpenWorld] Scene image ready in ${(imgMs / 1000).toFixed(1)}s (early=${isEarlyParallel})`);
              onImageReady(url);
            }
          } else {
            console.log(`[OpenWorld] Scene image generation returned null after ${(imgMs / 1000).toFixed(1)}s`);
          }
        } catch (err) {
          const imgMs = Date.now() - imgStart;
          console.warn(`[OpenWorld] Scene image gen failed after ${(imgMs / 1000).toFixed(1)}s:`, err);
        }
      };

      // ── Step 2: Stream AI response (with early imagePrompt & live sceneText extraction!) ──
      const writerModel = writerSettings.model || 'unknown';
      const textStart = Date.now();
      onStatus({ phase: 'generating_text', detail: `Writing the next scene (${writerModel})...` });

      // Stream with retry — if the API connection drops ("terminated"),
      // retry once after a short delay instead of showing a fatal error.
      let fullText = '';
      let streamError: Error | null = null;
      for (let streamAttempt = 1; streamAttempt <= 2; streamAttempt++) {
        try {
          if (streamAttempt > 1) onTextDelta('');
          fullText = await streamOpenWorldResponse(
            context.systemPrompt,
            context.userMessage,
            controller.signal,
            onTextDelta,
            writerRefImages,
            userUploadedImages || [],
            'sceneText',
            onSceneTextComplete,
            context.storyArchive,
            // Early streaming image caption handler: launches image gen IMMEDIATELY
            // in parallel while sceneText is still being written!
            (earlyPayload) => {
              if (earlyImageLaunched || earlyPayload.reuseImage) return;
              const isDreamRoom = currentSceneImage?.includes('dreamroom');
              if (isDreamRoom) return; // Dream Room creates new entities first — let Step 4.5 build portraits!
              const missingRef = earlyPayload.presentEntityIds.some((eid) => {
                const ent = project.entities?.find((e) => e.id === eid);
                const hasAnyRef = Boolean(ent?.referenceImage?.trim() || ent?.styleSheetImage?.trim());
                return ent && ent.category !== 'concept' && !hasAnyRef;
              });
              if (missingRef) {
                console.log('[OpenWorld] Early image deferred — an entity in presentEntityIds still needs a portrait first');
                return;
              }
              earlyImageLaunched = true;
              const sinceStart = ((Date.now() - pipelineStart) / 1000).toFixed(1);
              console.log(`[OpenWorld] Early image caption captured at ${sinceStart}s — launching parallel image generation!`);
              onStatus({
                phase: 'generating_image',
                detail: `Caption ready (${sinceStart}s) — generating image in parallel...`,
              });
              launchSceneImageGeneration(
                earlyPayload.imagePrompt,
                earlyPayload.presentEntityIds,
                earlyPayload.usePreviousSceneImage,
                new Map(),
                true
              );
            }
          );
          streamError = null;
          break; // Success
        } catch (err) {
          streamError = err instanceof Error ? err : new Error(String(err));
          if (err instanceof Error && err.name === 'AbortError') throw err; // User cancelled
          if (streamAttempt < 2) {
            const retryMsg = `Connection lost (${streamError.message}). Retrying in 3s...`;
            console.warn(`[OpenWorld] Stream attempt ${streamAttempt} failed:`, streamError.message);
            onStatus({ phase: 'generating_text', detail: retryMsg });
            await new Promise(r => setTimeout(r, 3000));
            onStatus({ phase: 'generating_text', detail: `Retrying scene generation (${writerModel})...` });
          }
        }
      }
      if (streamError) {
        // Both attempts failed — show user-friendly error with retry suggestion
        const msg = `Scene generation failed: ${streamError.message}. Try again or switch models in AI Settings.`;
        onStatus({ phase: 'error', detail: msg });
        onError(msg);
        return;
      }

      const textMs = Date.now() - textStart;
      onStatus({ phase: 'generating_text', detail: `Scene text generated (${(textMs / 1000).toFixed(1)}s, ${Math.round(fullText.length / 1024)}KB)` });
      console.log(`[OpenWorld] Step 2: Text generated in ${(textMs / 1000).toFixed(1)}s (${fullText.length} chars)`);

      // ── Step 3: Parse response ───────────────────────────────────
      const parseStart = Date.now();
      onStatus({ phase: 'parsing_response', detail: 'Processing scene data...' });

      const { sceneText, metadata } = parseOpenWorldResponse(fullText);
      const parseMs = Date.now() - parseStart;

      onStatus({
        phase: 'parsing_response',
        detail: `Parsed (${parseMs}ms) — ${metadata.choices?.length || 0} choices, ${metadata.presentEntityIds?.length || 0} entities`,
      });
      console.log(`[OpenWorld] Step 3: Parsed in ${parseMs}ms — ${metadata.choices?.length || 0} choices, ${metadata.presentEntityIds?.length || 0} entities`);

      if (!sceneText) {
        throw new Error('AI did not generate scene text');
      }

      // ── Step 4: Handle image reuse vs generation ─────────────────
      // Only reuse if AI EXPLICITLY set reuseImage=true AND there IS a current image.
      // If reuseImage is undefined/missing (e.g., JSON parse failed), default to generating.
      const shouldReuseImage = metadata.reuseImage === true && !!currentSceneImage;

      if (shouldReuseImage) {
        console.log('[OpenWorld] Reusing current scene image (AI set reuseImage=true)');
      }

      // Build the image prompt — use AI's prompt, or construct a fallback from scene text.
      // This ensures we ALWAYS attempt image generation unless explicitly reusing.
      let imagePrompt = metadata.imagePrompt;
      if (!imagePrompt && !shouldReuseImage) {
        // Construct a fallback image prompt from the scene text + entity descriptions
        const entityNames = (metadata.presentEntityIds || [])
          .map(eid => {
            const e = project.entities?.find(ent => ent.id === eid);
            return e ? `${e.name} (${e.category})` : null;
          })
          .filter(Boolean)
          .join(', ');

        imagePrompt = `Scene illustration: ${sceneText.slice(0, 300)}. ` +
          (entityNames ? `Characters/elements present: ${entityNames}. ` : '') +
          'Detailed fantasy illustration, atmospheric lighting, cinematic composition.';
        console.log('[OpenWorld] Using fallback image prompt (AI did not provide imagePrompt)');
      }

      // ── Validate and enforce exactly 3 clean string choices ──────
      let choices = (metadata.choices || []).map(normalizeChoiceText).filter((s) => s.length > 0);
      if (choices.length < 3) {
        console.warn(`[OpenWorld] Only ${choices.length} choices returned, padding to 3`);
        const fallbackChoices = ['Look around carefully', 'Continue forward', 'Consider your options'];
        while (choices.length < 3) {
          choices.push(fallbackChoices[choices.length] || `Option ${choices.length + 1}`);
        }
      }
      if (choices.length > 3) {
        console.warn(`[OpenWorld] ${choices.length} choices returned, capping to 3`);
        choices = choices.slice(0, 3);
      }

      // ── Assert presentEntityIds ─────────────────────────────────
      if (!metadata.presentEntityIds || metadata.presentEntityIds.length === 0) {
        console.warn('[OpenWorld] No presentEntityIds returned by model — entity linking may be incomplete');
      } else {
        console.log(`[OpenWorld] Present entities: ${metadata.presentEntityIds.join(', ')}`);
      }

      // Deliver text result IMMEDIATELY — if early parallel image already finished, attach it right away!
      const textReadyMs = Date.now() - pipelineStart;
      sceneCompleted = true;
      const immediateImageUrl = shouldReuseImage
        ? currentSceneImage
        : (earlyImageReadyUrl || undefined);
      onStatus({
        phase: 'ready',
        detail: shouldReuseImage
          ? `Scene ready (reusing image, ${(textReadyMs / 1000).toFixed(1)}s)`
          : earlyImageReadyUrl
            ? `Scene + image ready together (${(textReadyMs / 1000).toFixed(1)}s)!`
            : earlyImageLaunched
              ? `Scene text ready (${(textReadyMs / 1000).toFixed(1)}s) — finishing parallel image...`
              : `Scene text ready (${(textReadyMs / 1000).toFixed(1)}s) — generating image...`,
      });

      onComplete({
        sceneText,
        speakerName: metadata.speakerName || 'Narrator',
        choices,
        imageDataUrl: immediateImageUrl,
        imagePrompt,
        usePreviousSceneImage: metadata.usePreviousSceneImage,
        variableChanges: metadata.variableChanges,
        presentEntityIds: metadata.presentEntityIds,
        newEntities: metadata.newEntities,
        removeEntities: metadata.removeEntities,
        entityLinks: metadata.entityLinks,
        newVariables: metadata.newVariables,
        generateEntityImages: metadata.generateEntityImages,
        generateVoiceover: metadata.generateVoiceover,
        entityUpdates: metadata.entityUpdates,
        sceneSummary: metadata.sceneSummary,
        rawAiResponse: fullText,
        playerAction: userAction,
        constructedContext: context.userMessage,
        constructedSystemPrompt: context.systemPrompt,
        floatingGoals: metadata.floatingGoals,
        assignUploadedImages: metadata.assignUploadedImages,
        characterMindStates: metadata.characterMindStates,
        curiosityFacts: metadata.curiosityFacts,
      });

      // ── Step 4.2: Kick off music search IMMEDIATELY in parallel ────
      // Runs concurrently with Step 4.5 (entity portraits) & Step 5 (scene image)
      // instead of waiting for portraits & ref-image resolution!
      if (metadata.musicQuery) {
        const musicStart = Date.now();
        searchAndAssignMusic(metadata.musicQuery, onStatus).then((result) => {
          const musicMs = Date.now() - musicStart;
          if (result && onMusicReady) {
            onStatus({ phase: 'searching_music', detail: `Music found: "${result.metadata.title}" (${musicMs}ms)` });
            console.log(`[OpenWorld] Music found in ${musicMs}ms: "${result.metadata.title}"`);
            onMusicReady(result.dataUrl, result.metadata);
          } else {
            console.log(`[OpenWorld] No music match (${musicMs}ms)`);
          }
        }).catch((err) => {
          const musicMs = Date.now() - musicStart;
          console.warn(`[OpenWorld] Background music search failed after ${musicMs}ms:`, err);
        });
      }

      // ── Step 4.5: Generate missing entity reference images ──────
      // Before generating the scene image, check if any entities in this scene
      // lack reference images. If so, generate 512x512 portraits first and
      // report progress in the StatusBox. This ensures visual consistency
      // because the scene image generator receives these portraits as reference.
      //
      // Newly generated entity images are stored in newlyGeneratedRefImages
      // so Step 5 can include them when building the scene image's reference set.
      const newlyGeneratedRefImages = new Map<string, string>(); // entityId → base64

      if (!shouldReuseImage && onEntityImageReady) {
        const imgSettings = useImageGenStore.getState();
        // Server handles Antigravity / OpenRouter / Gemini keys directly
        if (true) {
          // Collect all entity IDs that should be in this scene
          const allSceneEntityIds = new Set<string>([
            ...(metadata.presentEntityIds || []),
            ...(metadata.entityLinks || []),
          ]);

          // Find entities that lack reference images
          const entitiesMissingImages: Array<{ id: string; entity: Entity; prompt: string }> = [];

          for (const eid of allSceneEntityIds) {
            const entity = project.entities?.find(e => e.id === eid);
            if (!entity) continue;
            // Never auto-generate portraits for abstract concepts, and NEVER overwrite an existing
            // referenceImage OR styleSheetImage!
            if (entity.category === 'concept') continue;
            if ((entity.referenceImage && entity.referenceImage.trim().length > 0) ||
                (entity.styleSheetImage && entity.styleSheetImage.trim().length > 0)) {
              continue;
            }

            // Double-check the server asset store before generating! If a reference or style sheet
            // already exists on the server (e.g. local IndexedDB had a stale empty field), RECOVER
            // that existing asset reference instead of regenerating without user permission!
            try {
              const refAssetId = `${project.id}_${eid}_referenceImage`;
              const headRef = await authFetch(`/api/v2/assets/${encodeURIComponent(refAssetId)}`, { method: 'HEAD' });
              if (headRef.ok) {
                console.log(`[OpenWorld] Step 4.5: Recovered existing server referenceImage for ${entity.name} — skipping regeneration!`);
                onEntityImageReady(eid, `asset:${refAssetId}`);
                newlyGeneratedRefImages.set(eid, `asset:${refAssetId}`);
                continue;
              }
              const sheetAssetId = `${project.id}_${eid}_styleSheetImage`;
              const headSheet = await authFetch(`/api/v2/assets/${encodeURIComponent(sheetAssetId)}`, { method: 'HEAD' });
              if (headSheet.ok) {
                console.log(`[OpenWorld] Step 4.5: Recovered existing server styleSheetImage for ${entity.name} — skipping regeneration!`);
                onEntityImageReady(eid, `asset:${sheetAssetId}`);
                newlyGeneratedRefImages.set(eid, `asset:${sheetAssetId}`);
                continue;
              }
            } catch {
              // Offline or transient network error — proceed cautiously
            }

            // Use the AI's prompt from generateEntityImages if provided,
            // otherwise build one from the entity's profile
            let prompt = metadata.generateEntityImages?.[eid];
            if (!prompt) {
              const profile = entity.profile || {};
              const appearance = [
                profile.appearance, profile.hair, profile.build, profile.clothing,
                profile.age, profile.race, profile.species,
              ].filter(Boolean).join(', ');

              if (entity.category === 'character') {
                prompt = `Portrait of ${entity.name}. ${appearance || entity.description}. Detailed character portrait, centered composition, 512x512 pixels. Focus on this specific character.`;
              } else if (entity.category === 'location') {
                prompt = `${entity.name}. ${entity.description}. Establishing shot, detailed environment, wide angle, 512x512 pixels.`;
              } else if (entity.category === 'object') {
                prompt = `${entity.name}. ${entity.description}. Detailed close-up of this object, centered composition, 512x512 pixels.`;
              } else {
                prompt = `Visual representation of "${entity.name}". ${entity.description}. Abstract or symbolic illustration, 512x512 pixels.`;
              }
            }

            entitiesMissingImages.push({ id: eid, entity, prompt });
          }

          if (entitiesMissingImages.length > 0) {
            const step45Start = Date.now();
            console.log(`[OpenWorld] Step 4.5: ${entitiesMissingImages.length} entities missing reference images: ${entitiesMissingImages.map(e => e.entity.name).join(', ')}`);

            // Get the current scene image as a style reference for Gemini
            let styleRefBase64: string | null = null;
            if (currentSceneImage && imgSettings.provider === 'gemini') {
              if (currentSceneImage.startsWith('data:')) {
                styleRefBase64 = currentSceneImage;
              } else if (currentSceneImage.startsWith('blob:')) {
                styleRefBase64 = await blobUrlToBase64(currentSceneImage);
              }
            }

            // Generate ALL entity portraits in parallel (previously sequential).
            // Same optimization as Step 1.5 — reduces wall time from N*15s to ~15s.
            onStatus({
              phase: 'generating_entity_images',
              detail: `Generating ${entitiesMissingImages.length} portrait(s) in parallel...`,
            });

            const portraitPromises45 = entitiesMissingImages.map(async ({ id, entity, prompt }) => {
              if (controller.signal.aborted) return null;

              const startTime = Date.now();

              try {
                const styleTag = imgSettings.defaultImageStyle?.trim();
                const fullPrompt = styleTag ? `${prompt}. Style: ${styleTag}` : prompt;

                const refImgsForPortrait: string[] = [];
                if (styleRefBase64) refImgsForPortrait.push(styleRefBase64);

                const res = await authFetch('/api/v2/ai/generate-image', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    prompt: fullPrompt,
                    width: 768,
                    height: 1024,
                    mode: entity.category === 'character' ? 'portrait' : 'scene',
                    referenceImages: refImgsForPortrait,
                    providerOverride: imgSettings.provider || undefined,
                    modelOverride: imgSettings.provider === 'gemini' ? (imgSettings.geminiImageModel || imgSettings.model || undefined) : (imgSettings.model || undefined),
                  }),
                });

                const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

                if (res.ok) {
                  const data = await res.json();
                  const imageDataUrl = data.dataUrl || data.imageUrl;
                  if (imageDataUrl) {
                    onStatus({
                      phase: 'generating_entity_images',
                      detail: `Portrait ready: ${entity.name} (${elapsed}s)`,
                    });
                    console.log(`[OpenWorld] Step 4.5: Generated reference image for ${entity.name} [${id}] in ${elapsed}s`);
                    return { id, imageDataUrl, entity };
                  }
                }

                const errText = await res.text().catch(() => 'unknown');
                console.error(`[OpenWorld] Step 4.5: Failed to generate ref image for ${entity.name} (HTTP ${res.status}, ${elapsed}s):`, errText);
                onStatus({
                  phase: 'generating_entity_images',
                  detail: `Failed: ${entity.name} (${elapsed}s): ${errText.slice(0, 80)}`,
                });
                return null;
              } catch (err) {
                const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                const errMsg = err instanceof Error ? err.message : String(err);
                console.error(`[OpenWorld] Step 4.5: Error generating ref image for ${entity.name} (${elapsed}s):`, errMsg);
                onStatus({
                  phase: 'generating_entity_images',
                  detail: `Error: ${entity.name} (${elapsed}s): ${errMsg.slice(0, 60)}`,
                });
                return null;
              }
            });

            const results45 = await Promise.allSettled(portraitPromises45);

            // Process successful results — update entities and track for Step 5
            let successCount45 = 0;
            for (const result of results45) {
              if (result.status === 'fulfilled' && result.value) {
                const { id, imageDataUrl } = result.value;
                onEntityImageReady(id, imageDataUrl);
                newlyGeneratedRefImages.set(id, imageDataUrl);
                successCount45++;
              }
            }

            const step45Ms = Date.now() - step45Start;
            onStatus({
              phase: 'generating_entity_images',
              detail: `Portraits: ${successCount45}/${entitiesMissingImages.length} generated (${(step45Ms / 1000).toFixed(1)}s)`,
            });
            console.log(`[OpenWorld] Step 4.5: ${successCount45}/${entitiesMissingImages.length} portraits in ${(step45Ms / 1000).toFixed(1)}s (parallel)`);
          }
        }
      }

      // ── Step 5: Generate right-screen scene image (skipped if already launched early in parallel!) ──
      if (!shouldReuseImage && imagePrompt && !earlyImageLaunched) {
        launchSceneImageGeneration(
          imagePrompt,
          metadata.presentEntityIds || [],
          metadata.usePreviousSceneImage,
          newlyGeneratedRefImages,
          false
        );
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      const rawMsg = err instanceof Error ? err.message : 'Unknown error';
      // Make error messages more user-friendly
      let msg = rawMsg;
      if (rawMsg.includes('terminated') || rawMsg.includes('ECONNRESET') || rawMsg.includes('network')) {
        msg = `Connection to AI was lost (${rawMsg}). This is usually temporary — try again.`;
      } else if (rawMsg.includes('fetch failed')) {
        msg = `Could not reach the AI server. Check your internet connection and API settings.`;
      } else if (rawMsg.includes('401') || rawMsg.includes('403')) {
        msg = `API authentication failed. Check your API key in AI Settings.`;
      } else if (rawMsg.includes('429')) {
        msg = `Rate limit reached. Wait a moment and try again.`;
      }
      console.error('[OpenWorld] Pipeline error:', rawMsg);
      onStatus({ phase: 'error', detail: msg });
      onError(msg);
    }
  })();

  return () => controller.abort();
}

// =============================================================================
// QUICK MODE — FAST IN-SCENE REPLY (NO NEW NODE, NO NEW IMAGE)
// =============================================================================

export interface QuickReplyResult {
  replyText: string;
  choices?: string[];
}

const QUICK_REPLY_SYSTEM_PROMPT = `You are the narrator & NPC roleplayer inside an active scene of an interactive story game (Quick In-Scene Reply Mode).

## GOAL
The player just said, asked, or did something QUICK inside the CURRENT scene (without changing location or advancing to a new scene).
Respond briskly and naturally right here inside this same scene, focusing almost entirely on **direct spoken dialogue**:
- Jump straight into spoken dialogue — include at most **1 ultra-short narrator sentence** ONLY if a pivotal gesture, pause, or visible reaction genuinely changes subtext. NEVER waste words re-describing already-established looks, fingernails, clothing, or room furniture!
- Have the addressed NPC(s) reply naturally in screenplay dialogue format:

CHARACTER NAME
(brief emotion / delivery note — optional)
"Spoken dialogue line(s)..."

## STRICT RULES
1. **DIALOGUE-FIRST & STAY IN THIS EXACT SCENE**: 80%+ direct spoken dialogue! Do NOT change locations, do NOT skip time, do NOT re-describe static appearance or surroundings. Keep it tight: 2–6 sentences total (~35–130 words).
2. **PLAYER AGENCY**: NEVER write actions, speech, or decisions for the player character.
3. **PER-NPC PERSPECTIVE + ANTI-CLICHÉ THINKING (HIDDEN FROM PLAYER)**:
   Before writing "replyText", think inside "hiddenAntiClicheReasoning" for every reacting NPC:
   - "npcPerspective": How they perceive the player's remark right now, what they truly think, feel, suspect, or want.
   - "obviousCliche": The first, predictable stock/cliché reaction (mode collapse).
   - "smartAlternative": A second, less predictable yet 100% plausible, emotionally intelligent, grounded, interesting reaction.
   Play out ONLY "smartAlternative" in "replyText"!
4. **EXACT SCREENPLAY SPEAKER HEADINGS**: Always put the speaking character's name in ALL-CAPS on its own line (e.g. NADIA KOVALEV) followed by an optional (parenthetical) and "quoted dialogue" so multi-voice Gemini TTS switches seamlessly from the Narrator voice to that character's voice!
5. **MATCH LANGUAGE**: Respond in the same language the player used.

## OUTPUT JSON (STRICT)
Return ONLY a valid JSON object:
{
  "hiddenAntiClicheReasoning": [
    { "subject": "NPC Name", "npcPerspective": "...", "obviousCliche": "...", "smartAlternative": "..." }
  ],
  "replyText": "Short narrator beat (1-2 sentences, optional)\\n\\nCHARACTER NAME\\n(delivery)\\n\\"Dialogue...\\"",
  "choices": ["Optional updated choice 1", "Optional updated choice 2", "Optional updated choice 3"]
}`;

/**
 * Generate a fast in-scene reply (no new node, no new image, no music change).
 * Designed for quick back-and-forth dialogue or small in-scene interactions.
 */
export async function generateQuickReply(
  project: Project,
  session: GameSession,
  currentStoryText: string,
  userMessage: string,
  signal?: AbortSignal,
  callbacks?: {
    onTextDelta?: (partialReply: string) => void;
    onReplyTextComplete?: (replyText: string) => void;
  },
  storytellerChatExchange?: Array<{ role: string; content: string }>
): Promise<QuickReplyResult> {
  // Build FULL continuity context (complete story history, all character profiles,
  // state histories, variables, notes, compression + agentic archive search!) so
  // Quick Mode ("next part of a scene") NEVER loses continuity with earlier scenes!
  const fullContext = buildOpenWorldContext(
    project,
    session,
    userMessage,
    undefined,
    storytellerChatExchange
  );

  // Strip the full-scene [INSTRUCTION] tail and append the Quick In-Scene Reply tail
  // alongside the latest live currentStoryText (which may already include earlier Quick Mode turns).
  const instrIdx = fullContext.userMessage.lastIndexOf('\n\n[INSTRUCTION]\n');
  const baseHistoryAndProfiles =
    instrIdx >= 0 ? fullContext.userMessage.slice(0, instrIdx) : fullContext.userMessage;

  const promptBody = [
    baseHistoryAndProfiles,
    `[LATEST LIVE TEXT OF CURRENT SCENE (including any in-scene quick exchanges so far)]:\n${currentStoryText}`,
    `[PLAYER QUICK IN-SCENE ACTION / QUESTION (stay in this exact scene — do NOT change location or skip time)]:\n${userMessage}`,
    `Respond ONLY with the JSON object containing hiddenAntiClicheReasoning, replyText, and choices (in that exact key order so replyText streams live). Respect ALL established continuity from the complete story history and entity profiles above.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const controller = new AbortController();
  const effectiveSignal = signal || controller.signal;
  const raw = await streamOpenWorldResponse(
    QUICK_REPLY_SYSTEM_PROMPT,
    promptBody,
    effectiveSignal,
    callbacks?.onTextDelta || (() => {}),
    [],
    [],
    'replyText',
    callbacks?.onReplyTextComplete,
    fullContext.storyArchive
  );

  let jsonStr = raw.trim();
  const fence = jsonStr.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fence) jsonStr = fence[1].trim();
  const firstBrace = jsonStr.indexOf('{');
  const lastBrace = jsonStr.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    jsonStr = jsonStr.slice(firstBrace, lastBrace + 1);
  }

  try {
    const parsed = JSON.parse(jsonStr);
    const replyText = String(parsed.replyText || parsed.sceneText || '').trim();
    const choices = Array.isArray(parsed.choices)
      ? parsed.choices.map((c: any) => (typeof c === 'string' ? c : String(c?.label || c?.text || ''))).filter(Boolean).slice(0, 3)
      : undefined;
    if (replyText) {
      return { replyText, choices: choices && choices.length > 0 ? choices : undefined };
    }
  } catch {
    // Fallback if model returned plain prose
  }

  const fallback = raw.replace(/```[\s\S]*?```/g, '').trim();
  if (!fallback) {
    throw new Error('Quick reply returned empty text.');
  }
  return { replyText: fallback };
}
