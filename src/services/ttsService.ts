/**
 * =============================================================================
 * TTS SERVICE — Bulletproof Incremental Multi-Voice Streaming Text-to-Speech
 * =============================================================================
 *
 * Features:
 *   1. True sentence-level streaming TTS (`createStreamingTTSSession`):
 *      Starts generating & playing Chunk #0 the INSTANT the first complete
 *      sentence (>= 8 words) streams from the story writer, then streams
 *      remaining sentences/dialogue blocks in order while text is still arriving.
 *   2. Multi-voice screenplay parsing:
 *      - Narration → Narrator voice (default: Schedar)
 *      - Character dialogue (`CHARACTER NAME\n(emotion)\n"Dialogue"`) →
 *        Character's assigned `entity.ttsVoice` (or age/gender-matched Gemini voice).
 *   3. Bulletproof retry & recovery:
 *      - Retries every failed TTS chunk up to 3 times with jittered backoff
 *        (and sanitized fallback text + narrator voice on final retry).
 *      - `TTSPlayer` handles Howler `onplayerror` (mobile WebView audio unlock),
 *        falls back to native HTML5 `<audio>` if Howler fails, and runs a stall
 *        watchdog so playback NEVER freezes prematurely mid-scene.
 *      - Tracks `expectedChunks` vs `generatedChunks` vs `playedChunks` and
 *        surfaces a clear, subtle warning message if any segment still couldn't
 *        be spoken after all retries.
 *
 * =============================================================================
 */

import { Howl } from 'howler';
import { useImageGenStore } from '@/stores/useImageGenStore';
import { registerBlob } from '@/utils/blobCache';
import { authFetch } from '@services/authService';
import {
  DEFAULT_NARRATOR_VOICE,
  pickVoiceForCharacter,
} from '@/utils/geminiVoices';
import type { Entity } from '@/types';

// =============================================================================
// TYPES
// =============================================================================

export interface TTSChunkResult {
  index: number;
  dataUrl: string;
  mimeType: string;
  base64: string;
  speaker?: string;
  voice?: string;
  error?: string;
}

export interface TTSStreamHandle {
  cancel: () => void;
  finalAudio: Promise<string | null>;
}

export interface TTSPlaybackReport {
  totalSegments: number;
  generatedSegments: number;
  failedSegments: number;
  playedSegments: number;
  playErrors: number;
  reasons: string[];
}

export interface StreamingTTSSession {
  /** Feed the latest growing partial scene/reply text as tokens stream in */
  pushText: (partialFullText: string) => void;
  /** Call when text streaming completes to flush any remaining tail (< 8 words / last sentence) */
  finish: (finalFullText: string) => void;
  /** Cancel all in-flight TTS requests and stop playback immediately */
  cancel: () => void;
  /** Update playback volume live */
  setVolume: (vol: number) => void;
  /** Whether at least one chunk has already been dispatched */
  hasStarted: () => boolean;
}

interface TTSSegment {
  text: string;
  speaker: string;
  voice: string;
}

// =============================================================================
// TEXT SANITIZATION & VOICE RESOLUTION
// =============================================================================

/**
 * Strip Markdown emphasis (**bold**, *italic*, _italic_) so Gemini Flash TTS
 * reads natural speech without ever speaking symbols.
 */
function cleanTextForSpeech(text: string): string {
  return text
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[\s("„“—-])\*([^*\n]+)\*(?=[\s.,!?;:)"”'—-]|$)/g, '$1$2')
    .replace(/(^|[\s("„“—-])_([^_\n]+)_(?=[\s.,!?;:)"”'—-]|$)/g, '$1$2')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Extra-safe plain ASCII/Unicode text sanitizer used on final retry if special characters tripped TTS */
function sanitizeTextForRetry(text: string): string {
  return cleanTextForSpeech(text)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D\u201E\u00AB\u00BB]/g, '"')
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/[^\p{L}\p{N}\s.,!?;:'"-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

/**
 * Normalize a speaker name by stripping markdown bold/headings, trailing colons,
 * and inline screenplay parentheticals like `(CONT'D)`, `(V.O.)`, `(quietly)`.
 */
export function normalizeSpeakerName(rawSpeaker: string): string {
  return rawSpeaker
    .replace(/^#+\s*/, '')
    .replace(/^\*+|\*+$/g, '')
    .replace(/\s*\([^)]{1,80}\)\s*/g, ' ')
    .replace(/[:\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolve which Gemini TTS voice should speak a given speaker name.
 * Uses an optional per-session `voiceCache` so the same character ALWAYS keeps
 * the exact same voice across every sentence and paragraph (even if the heading
 * varies between `BRITTANY`, `BRITTANY (CONT'D)`, `Brittany`, or `BRITTANY SMITH`).
 */
export function resolveVoiceForSpeaker(
  speaker: string,
  narratorVoice: string,
  entities: Entity[] = [],
  voiceCache?: Map<string, string>
): string {
  const clean = normalizeSpeakerName(speaker);
  if (!clean || clean.toLowerCase() === 'narrator') {
    return narratorVoice || DEFAULT_NARRATOR_VOICE;
  }

  const lower = clean.toLowerCase();
  const chars = entities.filter((e) => e.category === 'character');
  const matched =
    chars.find((e) => e.name.toLowerCase() === lower) ||
    chars.find(
      (e) =>
        e.name.toLowerCase().startsWith(lower + ' ') ||
        lower.startsWith(e.name.toLowerCase() + ' ') ||
        e.name.toLowerCase().split(/\s+/).includes(lower)
    ) ||
    null;

  // Canonical cache key: prefer matched entity ID, otherwise first-name / normalized lower
  const cacheKey = matched ? `entity:${matched.id}` : `name:${lower}`;
  if (voiceCache?.has(cacheKey)) {
    return voiceCache.get(cacheKey)!;
  }
  // Also check if another name variation with same first word already resolved (e.g. "brittany" vs "brittany miller")
  const firstWord = lower.split(/\s+/)[0];
  if (voiceCache && firstWord && firstWord.length >= 3) {
    for (const [k, v] of voiceCache.entries()) {
      if (k === `name:${firstWord}` || k.startsWith(`name:${firstWord} `)) {
        voiceCache.set(cacheKey, v);
        return v;
      }
    }
  }

  const resolved = pickVoiceForCharacter(
    matched,
    matched?.name || clean,
    narratorVoice || DEFAULT_NARRATOR_VOICE,
    entities
  );
  if (voiceCache) {
    voiceCache.set(cacheKey, resolved);
    if (firstWord && firstWord.length >= 3 && !voiceCache.has(`name:${firstWord}`)) {
      voiceCache.set(`name:${firstWord}`, resolved);
    }
  }
  return resolved;
}

/**
 * Play a short live voice preview sample for any Gemini Flash TTS voice.
 */
export async function previewGeminiVoice(
  voiceName: string,
  sampleText?: string
): Promise<void> {
  const text =
    sampleText?.trim() ||
    `Hello, this is the ${voiceName} voice. Let's see how it sounds in your story.`;
  const res = await authFetch('/api/v2/ai/generate-tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      voice: voiceName,
      speaker: voiceName,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err.error || 'Voice preview failed');
  }
  const data = await res.json();
  if (!data.dataUrl) throw new Error('No audio returned');
  const howl = new Howl({
    src: [data.dataUrl],
    format: ['mp3', 'wav', 'ogg'],
    volume: 1.0,
    onend: () => howl.unload(),
    onloaderror: () => howl.unload(),
  });
  howl.play();
}

// =============================================================================
// MULTI-VOICE PARSING + SENTENCE CHUNKING
// =============================================================================

function splitIntoSentences(text: string): string[] {
  const parts = text.split(/(?<=[.!?…])\s+|(?:\n\s*\n)/);
  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

function isQuoteChar(ch: string): boolean {
  return ch === '"' || ch === '“' || ch === '”' || ch === '„' || ch === '«' || ch === '»';
}

function startsWithOpeningQuote(line: string): boolean {
  const t = line.trim();
  return t.length > 0 && (t.startsWith('"') || t.startsWith('“') || t.startsWith('„') || t.startsWith('«'));
}

function endsWithClosingQuote(line: string): boolean {
  const t = line.trim();
  return t.length > 0 && (t.endsWith('"') || t.endsWith('”') || t.endsWith('“') || t.endsWith('»'));
}

/**
 * Track whether double-quote dialogue is currently unclosed after scanning `line`.
 * Handles straight `"` quotes as well as curly `“...”`, `„...”`, `«...»`.
 */
function updateQuoteOpenState(prevOpen: boolean, line: string): boolean {
  let open = prevOpen;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '„' || ch === '«') {
      open = true;
    } else if (ch === '”' || ch === '»') {
      open = false;
    } else if (ch === '“') {
      // In German `„...“` closes a quote; in English `“...”` opens a quote
      open = !open;
    } else if (ch === '"') {
      open = !open;
    }
  }
  return open;
}

/**
 * Detect screenplay speaker headings on their own line:
 *   - `BRITTANY`
 *   - `**BRITTANY**` / `### BRITTANY`
 *   - `BRITTANY (CONT'D)` / `BRITTANY (quietly)` / `BRITTANY (V.O.)`
 *   - `BRITTANY:`
 *   - Title-case known entity name on its own line (e.g. `Brittany` / `Brittany (softly)` when matching an entity)
 *
 * Strictly rejects quoted dialogue (`"NO! STOP!"`), sentences with `!` or `?` or `,`,
 * and overly long lines.
 */
export function isSpeakerHeadingLine(line: string, entities: Entity[] = []): string | null {
  const raw = line.trim();
  if (!raw || startsWithOpeningQuote(raw) || raw.startsWith('>') || raw.startsWith('(')) {
    return null;
  }

  // Strip optional markdown heading/bold, trailing colon, and trailing inline parenthetical like (CONT'D)/(quietly)
  let stripped = raw
    .replace(/^#+\s*/, '')
    .replace(/^\*+|\*+$/g, '')
    .replace(/:\s*$/, '')
    .replace(/^\*+|\*+$/g, '')
    .replace(/\s*\([^)]{1,80}\)\s*$/, '')
    .replace(/:\s*$/, '')
    .replace(/^\*+|\*+$/g, '')
    .trim();

  if (!stripped || stripped.length < 2 || stripped.length > 42) return null;
  if (/[!?,;"“”„«»]/.test(stripped)) return null;
  const words = stripped.split(/\s+/);
  if (words.length > 4) return null;

  // 1) Classic ALL-CAPS screenplay heading (e.g. BRITTANY, DR. MILLER, AGENT 47)
  if (/^[A-ZÄÖÜ][A-ZÄÖÜ0-9 .'-]+$/.test(stripped) && /[A-ZÄÖÜ]{2}/.test(stripped)) {
    // Avoid mistaking single ALL-CAPS interjections/acronyms unless they match a character or aren't common non-names
    if (/^(OK|OKAY|YES|NO|STOP|WAIT|HEY|WHAT|WHY|WHO|NOW|END|THE END)$/.test(stripped)) {
      const lower = stripped.toLowerCase();
      const matchesEntity = entities.some(
        (e) => e.category === 'character' && e.name.toLowerCase() === lower
      );
      if (!matchesEntity) return null;
    }
    return stripped;
  }

  // 2) Title-case standalone character name matching a known character entity (e.g. `Brittany` or `Brittany (softly)`)
  if (entities.length > 0 && /^[A-ZÄÖÜ][A-Za-zÄÖÜäöüß .'-]+$/.test(stripped)) {
    const lower = stripped.toLowerCase();
    const matched = entities.find(
      (e) =>
        e.category === 'character' &&
        (e.name.toLowerCase() === lower || e.name.toLowerCase().split(/\s+/)[0] === lower)
    );
    if (matched) return matched.name;
  }

  return null;
}

export interface ParsedRoleBlock {
  speaker: string;
  text: string;
  startChar: number;
  endChar: number;
}

/**
 * Robust stateful screenplay parser returning ordered `(speaker, text, startChar, endChar)` blocks.
 *
 * Correctly preserves the active character's voice across:
 *   - Multi-paragraph speeches with blank lines inside open quotes (`"Para 1.\n\nPara 2."`)
 *   - Consecutive quoted paragraphs from the same speaker (`"Para 1."\n\n"Para 2."`)
 *   - Mid-speech parenthetical stage directions (`"Part 1."\n(she sighs)\n"Part 2."`)
 *   - Inline heading notes (`BRITTANY (CONT'D)`, `BRITTANY (quietly)`, `**BRITTANY:**`)
 *   - Inline colon dialogue (`Brittany: "Hello."` / `**Brittany:** "Hello."`)
 */
export function parseRoleBlocksWithSpans(
  rawText: string,
  entities: Entity[] = []
): ParsedRoleBlock[] {
  // Split into lines while tracking exact character offsets in rawText
  const lineEntries: Array<{ raw: string; trimmed: string; start: number; end: number }> = [];
  let pos = 0;
  while (pos <= rawText.length) {
    const nlIdx = rawText.indexOf('\n', pos);
    const end = nlIdx === -1 ? rawText.length : nlIdx;
    const rawLine = rawText.slice(pos, end).replace(/\r$/, '');
    lineEntries.push({ raw: rawLine, trimmed: rawLine.trim(), start: pos, end });
    if (nlIdx === -1) break;
    pos = nlIdx + 1;
  }

  const blocks: ParsedRoleBlock[] = [];
  let i = 0;
  let narrationBuf: string[] = [];
  let narrationStart = -1;
  let narrationEnd = 0;

  const flushNarration = () => {
    const joined = cleanTextForSpeech(narrationBuf.join(' '));
    if (joined) {
      blocks.push({
        speaker: 'Narrator',
        text: joined,
        startChar: narrationStart >= 0 ? narrationStart : 0,
        endChar: narrationEnd,
      });
    }
    narrationBuf = [];
    narrationStart = -1;
  };

  // Track the most recent active dialogue speaker so consecutive quoted paragraphs
  // (e.g. `"Para 1."\n\n"Para 2."` or `"Para 1."\n(sighs)\n"Para 2."`) stay in that character's voice!
  let lastDialogueSpeaker: string | null = null;

  const consumeSpeakerDialogue = (speaker: string, startLineIdx: number): number => {
    let idx = startLineIdx;
    let quoteOpen = false;
    const dialogueParts: string[] = [];
    let dlgStart = -1;
    let dlgEnd = 0;

    while (idx < lineEntries.length) {
      const entry = lineEntries[idx];
      const dl = entry.trimmed;

      // Blank line:
      if (!dl) {
        // Peek ahead past any blank lines to see if this speaker's dialogue continues!
        let peek = idx + 1;
        while (peek < lineEntries.length && !lineEntries[peek].trimmed) peek++;
        if (peek >= lineEntries.length) {
          idx = peek;
          break;
        }
        const nextLine = lineEntries[peek].trimmed;
        if (nextLine.startsWith('>') || isSpeakerHeadingLine(nextLine, entities)) {
          idx = peek;
          break;
        }
        // Continue SAME speaker across blank line if:
        //  (a) the opening quote is still unclosed (multi-paragraph quote `"Para 1.\n\nPara 2."`), OR
        //  (b) the next line is a mid-speech parenthetical `(softly)` followed by a quote, OR
        //  (c) the next line ALSO starts with an opening quote (`"Second paragraph."`)!
        const nextIsParentheticalBeforeQuote =
          /^\([^)]{1,140}\)$/.test(nextLine) &&
          peek + 1 < lineEntries.length &&
          startsWithOpeningQuote(lineEntries[peek + 1].trimmed);

        if (quoteOpen || startsWithOpeningQuote(nextLine) || nextIsParentheticalBeforeQuote) {
          idx = peek;
          continue;
        }
        idx = peek;
        break;
      }

      if (dl.startsWith('>')) break;
      if (!quoteOpen && isSpeakerHeadingLine(dl, entities)) break;

      // Skip standalone parenthetical delivery notes like `(quietly, amused)` without ending speaker turn
      if (!quoteOpen && /^\([^)]{1,140}\)$/.test(dl)) {
        idx++;
        continue;
      }

      // If we ALREADY captured at least one complete quoted line and this next line is
      // unquoted prose (not starting with a quote while quoteOpen is false), it's narration!
      if (dialogueParts.length > 0 && !quoteOpen && !startsWithOpeningQuote(dl)) {
        break;
      }

      if (dlgStart < 0) dlgStart = entry.start;
      dlgEnd = entry.end;
      dialogueParts.push(dl);
      quoteOpen = updateQuoteOpenState(quoteOpen, dl);
      idx++;
    }

    if (dialogueParts.length > 0) {
      flushNarration();
      const spoken = cleanTextForSpeech(
        dialogueParts
          .map((p) => p.replace(/^["„“«]+|["“”»]+$/g, '').trim())
          .filter(Boolean)
          .join(' ')
      );
      if (spoken) {
        blocks.push({
          speaker,
          text: spoken,
          startChar: dlgStart >= 0 ? dlgStart : lineEntries[startLineIdx]?.start ?? 0,
          endChar: dlgEnd,
        });
        lastDialogueSpeaker = speaker;
      }
    }

    return idx;
  };

  while (i < lineEntries.length) {
    const entry = lineEntries[i];
    const line = entry.trimmed;

    if (!line) {
      i++;
      continue;
    }

    // Skip Quick-Mode echoed player prompt lines (`> **You:** ...`) and reset lastDialogueSpeaker
    if (line.startsWith('>')) {
      flushNarration();
      lastDialogueSpeaker = null;
      i++;
      continue;
    }

    // Pattern 1: Speaker heading on its own line (`BRITTANY`, `BRITTANY (CONT'D)`, `**BRITTANY:**`, etc.)
    const heading = isSpeakerHeadingLine(line, entities);
    if (heading && i + 1 < lineEntries.length) {
      const nextIdx = consumeSpeakerDialogue(heading, i + 1);
      if (nextIdx > i + 1) {
        i = nextIdx;
        continue;
      }
    }

    // Pattern 2: Inline `Name: "Dialogue"` or `**Name:** (emotion) "Dialogue"`
    const colonMatch = line.match(
      /^(?:\*\*)?([A-ZÄÖÜ][A-Za-zÄÖÜäöüß .'-]{1,32})(?:\*\*)?:\s*(?:\([^)]{1,80}\)\s*)?["„“«](.+?)["“”»]?$/
    );
    if (colonMatch) {
      const spk = normalizeSpeakerName(colonMatch[1]);
      const spoken = cleanTextForSpeech(colonMatch[2].replace(/^["„“«]+|["“”»]+$/g, ''));
      if (spk && spk.toLowerCase() !== 'you' && spoken) {
        flushNarration();
        blocks.push({
          speaker: spk,
          text: spoken,
          startChar: entry.start,
          endChar: entry.end,
        });
        lastDialogueSpeaker = spk;
        i++;
        continue;
      }
    }

    // Pattern 3: Quoted continuation line right after a character spoke (no narrator prose in between)
    if (lastDialogueSpeaker && startsWithOpeningQuote(line) && narrationBuf.length === 0) {
      const nextIdx = consumeSpeakerDialogue(lastDialogueSpeaker, i);
      if (nextIdx > i) {
        i = nextIdx;
        continue;
      }
    }

    // Standard narration line — resets lastDialogueSpeaker unless it's a pure parenthetical
    if (!/^\([^)]{1,140}\)$/.test(line)) {
      lastDialogueSpeaker = null;
      if (narrationStart < 0) narrationStart = entry.start;
      narrationEnd = entry.end;
      narrationBuf.push(line);
    }
    i++;
  }
  flushNarration();
  return blocks;
}

export function parseRoleBlocks(
  rawText: string,
  entities: Entity[] = []
): Array<{ speaker: string; text: string }> {
  return parseRoleBlocksWithSpans(rawText, entities).map(({ speaker, text }) => ({ speaker, text }));
}

export function parseRoleSegments(
  rawText: string,
  narratorVoice: string,
  entities: Entity[] = []
): TTSSegment[] {
  const blocks = parseRoleBlocks(rawText, entities);
  const voiceCache = new Map<string, string>();

  // Split each block into sentence-based chunks with an ultra-fast first chunk (~8+ words / 60c) for low TTFA
  const thresholds = [60, 180, 320];
  const segments: TTSSegment[] = [];
  let globalChunkIdx = 0;

  for (const block of blocks) {
    const voice = resolveVoiceForSpeaker(block.speaker, narratorVoice, entities, voiceCache);
    const sentences = splitIntoSentences(block.text);
    if (sentences.length === 0) continue;

    let current = '';
    for (const sentence of sentences) {
      current += (current ? ' ' : '') + sentence;
      const threshold = thresholds[Math.min(globalChunkIdx, thresholds.length - 1)];
      if (current.length >= threshold || (globalChunkIdx === 0 && countWords(current) >= 8)) {
        segments.push({ text: current, speaker: block.speaker, voice });
        current = '';
        globalChunkIdx++;
      }
    }

    if (current.trim()) {
      if (
        segments.length > 0 &&
        segments[segments.length - 1].voice === voice &&
        current.length < 45
      ) {
        segments[segments.length - 1].text += ' ' + current;
      } else {
        segments.push({ text: current, speaker: block.speaker, voice });
        globalChunkIdx++;
      }
    }
  }

  return segments.length > 0
    ? segments
    : [{ text: cleanTextForSpeech(rawText), speaker: 'Narrator', voice: narratorVoice }].filter((s) => s.text.length > 0);
}

/**
 * Extract only the SAFE, COMPLETED prefix of a live-streaming screenplay text
 * whose sentences/dialogue blocks will NOT change as more tokens arrive.
 */
function findSafeStreamingSplitIndex(
  partialFullText: string,
  fromCursor: number,
  minWordsForFirst: number,
  alreadyDispatchedCount: number,
  entities: Entity[] = []
): number {
  const slice = partialFullText.slice(fromCursor);
  if (!slice.trim()) return fromCursor;

  let bestSplit = -1;
  const boundaryRe = /(\n\s*\n)|([.!?…]["”»'’)]*(?=\s))/g;
  let match: RegExpExecArray | null;

  while ((match = boundaryRe.exec(slice)) !== null) {
    const candidateEnd = match.index + match[0].length;
    const candidateText = slice.slice(0, candidateEnd);

    // Don't cut right after a speaker heading or parenthetical `(quietly)` before its dialogue arrives!
    const trimmedLines = candidateText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const lastLine = trimmedLines[trimmedLines.length - 1] || '';
    if (isSpeakerHeadingLine(lastLine, entities) || /^\([^)]+\)$/.test(lastLine)) {
      continue;
    }

    // Count spoken words excluding any heading/parenthetical lines
    const spokenLines = trimmedLines.filter(
      (l) => !l.startsWith('>') && !isSpeakerHeadingLine(l, entities) && !/^\([^)]+\)$/.test(l)
    );
    const spokenWords = countWords(cleanTextForSpeech(spokenLines.join(' ')));

    const minRequired = alreadyDispatchedCount === 0
      ? (match[1] ? Math.min(minWordsForFirst, 6) : minWordsForFirst)
      : 10;

    if (spokenWords >= minRequired) {
      bestSplit = fromCursor + candidateEnd;
      if (alreadyDispatchedCount === 0) break;
    }
  }

  return bestSplit > fromCursor ? bestSplit : fromCursor;
}

// =============================================================================
// TTS API CALL WITH 3-ATTEMPT RETRY + SANITIZED FALLBACK
// =============================================================================

async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function generateChunkTTSOnce(
  text: string,
  voice: string,
  speaker: string,
  instruction: string,
  index: number,
  signal: AbortSignal
): Promise<TTSChunkResult> {
  // Per-request timeout guard (28s) so a hung proxy connection can't freeze TTS forever!
  const timeoutCtrl = new AbortController();
  const onParentAbort = () => timeoutCtrl.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  const timeoutTimer = setTimeout(() => timeoutCtrl.abort(), 28_000);

  try {
    const res = await authFetch('/api/v2/ai/generate-tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        voice,
        speaker,
        instruction,
      }),
      signal: timeoutCtrl.signal,
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    const data = await res.json();
    if (!data.dataUrl) throw new Error('Empty audio response');

    const match = data.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    const mimeType = match?.[1] || 'audio/mpeg';
    const base64 = match?.[2] || '';
    if (base64.length < 64) throw new Error('Audio payload too small');

    return {
      index,
      dataUrl: data.dataUrl,
      mimeType,
      base64,
      speaker,
      voice,
    };
  } catch (err) {
    if (signal.aborted) throw err;
    if (timeoutCtrl.signal.aborted) {
      throw new Error('Request timed out (28s)');
    }
    throw err;
  } finally {
    clearTimeout(timeoutTimer);
    signal.removeEventListener('abort', onParentAbort);
  }
}

async function generateChunkTTSWithRetry(
  segment: TTSSegment,
  index: number,
  signal: AbortSignal
): Promise<TTSChunkResult> {
  const settings = useImageGenStore.getState();
  const maxAttempts = 3;
  const backoffs = [650, 1600, 2800];
  let lastError = 'Unknown TTS error';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    // On final retry attempt, sanitize tricky symbols ONLY — NEVER swap the character's voice to Narrator!
    const useText = attempt === maxAttempts ? sanitizeTextForRetry(segment.text) || segment.text : segment.text;
    try {
      return await generateChunkTTSOnce(
        useText,
        segment.voice,
        segment.speaker,
        settings.tts.instruction,
        index,
        signal
      );
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[TTS] Chunk ${index} attempt ${attempt}/${maxAttempts} failed (${lastError})`);
      if (attempt < maxAttempts) {
        const delay = backoffs[attempt - 1] + Math.floor(Math.random() * 250);
        await sleepWithAbort(delay, signal);
      }
    }
  }

  return {
    index,
    dataUrl: '',
    mimeType: '',
    base64: '',
    speaker: segment.speaker,
    voice: segment.voice,
    error: lastError,
  };
}

// =============================================================================
// AUDIO CONCATENATION
// =============================================================================

async function concatenateAudio(chunks: TTSChunkResult[]): Promise<string> {
  if (chunks.length === 1) {
    const binaryStr = atob(chunks[0].base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
    const blob = new Blob([bytes], { type: chunks[0].mimeType || 'audio/mpeg' });
    const blobUrl = URL.createObjectURL(blob);
    registerBlob(blobUrl, blob);
    return blobUrl;
  }

  // Fast path: 24kHz CBR MP3 chunks concatenate cleanly at byte level!
  const allMp3 = chunks.every((c) => c.mimeType.includes('mpeg') || c.mimeType.includes('mp3'));
  if (allMp3) {
    const parts: BlobPart[] = chunks.map((chunk) => {
      const binaryStr = atob(chunk.base64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      return bytes;
    });
    const mp3Blob = new Blob(parts, { type: 'audio/mpeg' });
    const blobUrl = URL.createObjectURL(mp3Blob);
    registerBlob(blobUrl, mp3Blob);
    return blobUrl;
  }

  // Legacy WAV fallback
  try {
    const audioCtx = new AudioContext();
    const buffers: AudioBuffer[] = [];

    for (const chunk of chunks) {
      const binaryStr = atob(chunk.base64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      const audioBuffer = await audioCtx.decodeAudioData(bytes.buffer);
      buffers.push(audioBuffer);
    }

    const sampleRate = buffers[0].sampleRate;
    const numChannels = buffers[0].numberOfChannels;
    const totalLength = buffers.reduce((sum, b) => sum + b.length, 0);

    const merged = audioCtx.createBuffer(numChannels, totalLength, sampleRate);
    for (let ch = 0; ch < numChannels; ch++) {
      const channelData = merged.getChannelData(ch);
      let offset = 0;
      for (const buf of buffers) {
        channelData.set(buf.getChannelData(Math.min(ch, buf.numberOfChannels - 1)), offset);
        offset += buf.length;
      }
    }

    const wavBlob = audioBufferToWav(merged);
    const blobUrl = URL.createObjectURL(wavBlob);
    registerBlob(blobUrl, wavBlob);
    audioCtx.close();

    return blobUrl;
  } catch (err) {
    console.warn('[TTS] Audio concat failed, using first chunk:', err);
    return chunks[0].dataUrl;
  }
}

function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const format = 1;
  const bitDepth = 16;

  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataLength = buffer.length * blockAlign;
  const headerLength = 44;
  const arrayBuffer = new ArrayBuffer(headerLength + dataLength);
  const view = new DataView(arrayBuffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeString(36, 'data');
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < buffer.length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, buffer.getChannelData(ch)[i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

// =============================================================================
// RESILIENT SEQUENTIAL PLAYBACK ENGINE (AUTO-RECOVER + WATCHDOG + VERIFICATION)
// =============================================================================

export class TTSPlayer {
  private queue: Array<{ url: string; label?: string }> = [];
  private currentHowl: Howl | null = null;
  private currentAudioEl: HTMLAudioElement | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private playing = false;
  private volume: number;
  private cancelled = false;
  private streamSealed = false;

  public enqueuedCount = 0;
  public playedCount = 0;
  public playErrorCount = 0;
  public lastPlayError: string | null = null;

  private onDrained?: () => void;

  constructor(volume: number = 1.0, onDrained?: () => void) {
    this.volume = volume;
    this.onDrained = onDrained;
  }

  enqueue(dataUrl: string, label?: string) {
    if (this.cancelled || !dataUrl) return;
    this.enqueuedCount++;
    this.queue.push({ url: dataUrl, label });
    if (!this.playing) this.playNext();
  }

  /** Signal that no more chunks will arrive so onDrained fires once playback truly ends */
  markStreamComplete() {
    this.streamSealed = true;
    if (!this.playing && this.queue.length === 0 && !this.cancelled) {
      this.onDrained?.();
    }
  }

  private clearActiveMedia() {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.currentHowl) {
      try {
        this.currentHowl.off();
        this.currentHowl.stop();
        this.currentHowl.unload();
      } catch {}
      this.currentHowl = null;
    }
    if (this.currentAudioEl) {
      try {
        this.currentAudioEl.onended = null;
        this.currentAudioEl.onerror = null;
        this.currentAudioEl.pause();
        this.currentAudioEl.src = '';
      } catch {}
      this.currentAudioEl = null;
    }
  }

  /** Fallback HTML5 Audio playback if Howler hits a WebAudio decode/play error */
  private playViaNativeAudio(url: string, onDone: (ok: boolean, errMsg?: string) => void) {
    if (this.cancelled) return;
    try {
      const el = new Audio(url);
      el.volume = Math.max(0, Math.min(1, this.volume));
      this.currentAudioEl = el;
      let settled = false;
      const finish = (ok: boolean, errMsg?: string) => {
        if (settled) return;
        settled = true;
        this.clearActiveMedia();
        onDone(ok, errMsg);
      };

      el.onended = () => finish(true);
      el.onerror = () => finish(false, 'HTML5 Audio playback failed');
      this.watchdogTimer = setTimeout(() => {
        console.warn('[TTSPlayer] Native audio watchdog expired — advancing queue');
        finish(true);
      }, 45_000);

      const p = el.play();
      if (p && typeof p.catch === 'function') {
        p.catch((e) => finish(false, e instanceof Error ? e.message : String(e)));
      }
    } catch (e) {
      onDone(false, e instanceof Error ? e.message : String(e));
    }
  }

  private playNext() {
    if (this.cancelled) return;
    if (this.queue.length === 0) {
      this.playing = false;
      if (this.streamSealed) {
        this.onDrained?.();
      }
      return;
    }

    this.playing = true;
    const item = this.queue.shift()!;
    let settled = false;

    const advance = (ok: boolean, errMsg?: string) => {
      if (settled || this.cancelled) return;
      settled = true;
      this.clearActiveMedia();
      if (ok) {
        this.playedCount++;
      } else {
        this.playErrorCount++;
        this.lastPlayError = errMsg || 'Audio playback failed';
        console.warn('[TTSPlayer] Segment playback failed:', this.lastPlayError);
      }
      this.playNext();
    };

    // Fallback path if Howler fails to load or play (common on Android WebView focus shifts)
    const fallbackToNative = (reason: string) => {
      if (settled || this.cancelled) return;
      console.warn(`[TTSPlayer] Howler issue (${reason}) — retrying segment via native HTML5 Audio`);
      this.clearActiveMedia();
      this.playViaNativeAudio(item.url, (ok, errMsg) => advance(ok, errMsg || reason));
    };

    const howl = new Howl({
      src: [item.url],
      format: ['mp3', 'wav', 'ogg'],
      volume: this.volume,
      onload: () => {
        // Set tight watchdog based on real audio duration (+ 5s safety margin, min 12s, max 90s)
        const durMs = Math.max(12_000, Math.min(90_000, Math.ceil((howl.duration() || 20) * 1000) + 5000));
        if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
        this.watchdogTimer = setTimeout(() => {
          console.warn(`[TTSPlayer] Watchdog recovered stalled segment after ${Math.round(durMs / 1000)}s`);
          advance(true);
        }, durMs);
      },
      onend: () => advance(true),
      onloaderror: (_id: number, err: unknown) => {
        fallbackToNative(`load error: ${String(err)}`);
      },
      onplayerror: (_id: number, err: unknown) => {
        fallbackToNative(`play error: ${String(err)}`);
      },
    });

    this.currentHowl = howl;
    // Initial watchdog before onload fires (in case onload never fires)
    this.watchdogTimer = setTimeout(() => {
      fallbackToNative('load timeout (15s)');
    }, 15_000);

    try {
      howl.play();
    } catch (e) {
      fallbackToNative(e instanceof Error ? e.message : String(e));
    }
  }

  stop() {
    this.cancelled = true;
    this.queue = [];
    this.clearActiveMedia();
    this.playing = false;
  }

  setVolume(vol: number) {
    this.volume = vol;
    if (this.currentHowl) this.currentHowl.volume(vol);
    if (this.currentAudioEl) this.currentAudioEl.volume = Math.max(0, Math.min(1, vol));
  }
}

// =============================================================================
// INCREMENTAL SENTENCE-LEVEL STREAMING TTS SESSION (FIRST SENTENCE >= 8 WORDS!)
// =============================================================================

export function createStreamingTTSSession(opts: {
  entities?: Entity[];
  volume?: number;
  minWordsFirstChunk?: number;
  onStateChange?: (state: 'idle' | 'loading' | 'playing') => void;
  onAllGenerated?: (finalDataUrl: string) => void;
  onPlaybackComplete?: (report: TTSPlaybackReport) => void;
  onWarning?: (message: string) => void;
}): StreamingTTSSession {
  const entities = opts.entities || [];
  const minWordsFirst = opts.minWordsFirstChunk ?? 8;
  const narratorVoice = useImageGenStore.getState().tts.voice || DEFAULT_NARRATOR_VOICE;
  const abortController = new AbortController();

  let cancelled = false;
  let finished = false;
  let textCursor = 0;
  // Session-wide speaker→voice lock map so a character NEVER drifts voices mid-scene!
  const sessionVoiceCache = new Map<string, string>();

  const scheduledSegments: TTSSegment[] = [];
  const results: Array<TTSChunkResult | null> = [];
  const pendingPromises: Promise<void>[] = [];
  let nextToDeliver = 0;
  let activeWorkers = 0;
  const MAX_CONCURRENCY = 4;
  const queueToFetch: number[] = [];
  let finalized = false;

  const buildReportAndNotify = () => {
    if (cancelled) return;
    const total = scheduledSegments.length;
    const generated = results.filter((r) => r && r.dataUrl).length;
    const failedList = results.filter((r) => r && !r.dataUrl);
    const reasons = Array.from(
      new Set(
        [
          ...failedList.map((r) => r?.error).filter(Boolean),
          player.lastPlayError,
        ].filter((x): x is string => Boolean(x))
      )
    );

    const report: TTSPlaybackReport = {
      totalSegments: total,
      generatedSegments: generated,
      failedSegments: failedList.length,
      playedSegments: player.playedCount,
      playErrors: player.playErrorCount,
      reasons,
    };

    opts.onStateChange?.('idle');
    opts.onPlaybackComplete?.(report);

    if (total > 0 && (failedList.length > 0 || player.playErrorCount > 0 || player.playedCount < generated)) {
      const reasonStr = reasons.length > 0 ? ` (${reasons[0]})` : '';
      if (generated === 0) {
        opts.onWarning?.(`TTS could not generate audio after 3 retries${reasonStr}.`);
      } else if (failedList.length > 0) {
        opts.onWarning?.(
          `TTS: ${failedList.length} of ${total} line(s) couldn't be generated after 3 retries${reasonStr} — remaining lines played.`
        );
      } else if (player.playErrorCount > 0) {
        opts.onWarning?.(
          `TTS: ${player.playErrorCount} audio segment(s) had a playback hiccup${reasonStr}.`
        );
      }
    }
  };

  const player = new TTSPlayer(opts.volume ?? 1.0, () => {
    if (finalized) buildReportAndNotify();
  });

  const deliverReady = () => {
    while (nextToDeliver < results.length && results[nextToDeliver] !== null) {
      if (cancelled) return;
      const ready = results[nextToDeliver]!;
      if (ready.dataUrl) {
        opts.onStateChange?.('playing');
        player.enqueue(ready.dataUrl, `${ready.speaker || 'Narrator'} #${ready.index}`);
      }
      nextToDeliver++;
    }
  };

  const pumpWorkers = () => {
    while (activeWorkers < MAX_CONCURRENCY && queueToFetch.length > 0 && !cancelled) {
      const idx = queueToFetch.shift()!;
      activeWorkers++;
      const p = (async () => {
        try {
          const res = await generateChunkTTSWithRetry(scheduledSegments[idx], idx, abortController.signal);
          results[idx] = res;
        } catch (err) {
          if (!cancelled) {
            results[idx] = {
              index: idx,
              dataUrl: '',
              mimeType: '',
              base64: '',
              error: err instanceof Error ? err.message : String(err),
            };
          }
        } finally {
          activeWorkers--;
          deliverReady();
          pumpWorkers();
        }
      })();
      pendingPromises.push(p);
    }
  };

  /**
   * Dispatch a slice `[startPos, endPos)` of `fullTextSoFar` by resolving EVERY
   * line's speaker from the FULL-TEXT screenplay parse of `fullTextSoFar` (from
   * char 0!), guaranteeing 100% consistent speaker attribution across multi-paragraph
   * quotes, blank lines, `(CONT'D)`, parentheticals, and mid-sentence splits!
   */
  const enqueueSliceWithFullContext = (fullTextSoFar: string, startPos: number, endPos: number) => {
    if (cancelled || endPos <= startPos) return;
    const rawSlice = fullTextSoFar.slice(startPos, endPos);
    if (!rawSlice.trim()) return;

    // Parse the ENTIRE text from char 0 so every span knows its true speaker!
    const fullBlocks = parseRoleBlocksWithSpans(fullTextSoFar, entities);

    // Find which full-text blocks overlap `[startPos, endPos)` and extract only the
    // exact slice portion belonging to each block!
    const segmentsToAdd: TTSSegment[] = [];
    const overlapping = fullBlocks.filter((b) => b.endChar > startPos && b.startChar < endPos);

    if (overlapping.length > 0) {
      for (const blk of overlapping) {
        const subStart = Math.max(startPos, blk.startChar);
        const subEnd = Math.min(endPos, blk.endChar);
        if (subEnd <= subStart) continue;
        const subRaw = fullTextSoFar.slice(subStart, subEnd);
        // Strip any speaker heading / parenthetical lines inside this sub-slice cleanly
        const cleanedLines = subRaw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(
            (l) =>
              l.length > 0 &&
              !l.startsWith('>') &&
              !isSpeakerHeadingLine(l, entities) &&
              !/^\([^)]{1,140}\)$/.test(l)
          )
          .map((l) => {
            // Strip inline `Name: ` prefix if Pattern 2 matched on this line
            const cm = l.match(
              /^(?:\*\*)?[A-ZÄÖÜ][A-Za-zÄÖÜäöüß .'-]{1,32}(?:\*\*)?:\s*(?:\([^)]{1,80}\)\s*)?["„“«](.+?)["“”»]?$/
            );
            const inner = cm ? cm[1] : l;
            return inner.replace(/^["„“«]+|["“”»]+$/g, '').trim();
          })
          .filter(Boolean);

        const spoken = cleanTextForSpeech(cleanedLines.join(' '));
        if (!spoken) continue;
        const voice = resolveVoiceForSpeaker(blk.speaker, narratorVoice, entities, sessionVoiceCache);
        segmentsToAdd.push({ text: spoken, speaker: blk.speaker, voice });
      }
    } else {
      // Fallback if slice consisted purely of whitespace/headings/parentheticals
      return;
    }

    if (segmentsToAdd.length === 0) return;

    if (scheduledSegments.length === 0) {
      opts.onStateChange?.('loading');
    }

    for (const seg of segmentsToAdd) {
      const idx = scheduledSegments.length;
      scheduledSegments.push(seg);
      results.push(null);
      queueToFetch.push(idx);
      console.log(`[TTS:stream] Early-dispatched chunk #${idx} (${seg.speaker}/${seg.voice}, ${countWords(seg.text)}w)`);
    }
    pumpWorkers();
  };

  return {
    pushText(partialFullText: string) {
      if (cancelled || finished || !partialFullText) return;
      // Repeatedly peel off completed sentences/blocks as tokens stream in
      let guard = 0;
      while (guard++ < 12) {
        const nextCursor = findSafeStreamingSplitIndex(
          partialFullText,
          textCursor,
          minWordsFirst,
          scheduledSegments.length,
          entities
        );
        if (nextCursor <= textCursor) break;
        const startPos = textCursor;
        textCursor = nextCursor;
        enqueueSliceWithFullContext(partialFullText, startPos, nextCursor);
      }
    },

    finish(finalFullText: string) {
      if (cancelled || finished) return;
      finished = true;

      // Flush any remaining tail text (even short final lines < 8 words!)
      if (finalFullText && textCursor < finalFullText.length) {
        const startPos = textCursor;
        textCursor = finalFullText.length;
        if (scheduledSegments.length === 0) {
          const segs = parseRoleSegments(finalFullText, narratorVoice, entities);
          if (segs.length > 0) opts.onStateChange?.('loading');
          for (const seg of segs) {
            const idx = scheduledSegments.length;
            scheduledSegments.push(seg);
            results.push(null);
            queueToFetch.push(idx);
          }
          pumpWorkers();
        } else {
          enqueueSliceWithFullContext(finalFullText, startPos, finalFullText.length);
        }
      }

      (async () => {
        // Wait for all workers (including any pumped later) to complete
        let prevLen = -1;
        while (prevLen !== pendingPromises.length) {
          prevLen = pendingPromises.length;
          await Promise.allSettled([...pendingPromises]);
        }
        if (cancelled) return;

        deliverReady();
        const validResults = results.filter((r): r is TTSChunkResult => r !== null && r.dataUrl !== '');
        if (validResults.length > 0) {
          try {
            const finalUrl = await concatenateAudio(validResults);
            if (!cancelled) opts.onAllGenerated?.(finalUrl);
          } catch (err) {
            console.warn('[TTS:stream] Concat failed:', err);
          }
        }
        finalized = true;
        player.markStreamComplete();
      })();
    },

    cancel() {
      cancelled = true;
      abortController.abort();
      player.stop();
    },

    setVolume(vol: number) {
      player.setVolume(vol);
    },

    hasStarted() {
      return scheduledSegments.length > 0;
    },
  };
}

// =============================================================================
// STANDARD FULL-TEXT STREAMING TTS FUNCTION (WITH 3x RETRY + WARNING CALLBACK)
// =============================================================================

export function streamTTS(
  text: string,
  onChunkReady: (chunk: TTSChunkResult) => void,
  onAllDone: (finalDataUrl: string) => void,
  entities: Entity[] = [],
  onWarning?: (message: string) => void
): TTSStreamHandle {
  const abortController = new AbortController();
  let cancelled = false;

  const finalAudio = (async (): Promise<string | null> => {
    try {
      const narratorVoice = useImageGenStore.getState().tts.voice || DEFAULT_NARRATOR_VOICE;
      const segments = parseRoleSegments(text, narratorVoice, entities);
      console.log(
        `[TTS] Split into ${segments.length} multi-voice chunk(s):`,
        segments.map((s) => `${s.speaker}(${s.voice}): ${s.text.length}c`)
      );

      const results: (TTSChunkResult | null)[] = new Array(segments.length).fill(null);
      let nextToDeliver = 0;

      const deliverReady = () => {
        while (nextToDeliver < results.length && results[nextToDeliver] !== null) {
          if (cancelled) return;
          const ready = results[nextToDeliver]!;
          if (ready.dataUrl) onChunkReady(ready);
          nextToDeliver++;
        }
      };

      const CONCURRENCY = 5;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < segments.length && !cancelled) {
          const idx = cursor++;
          try {
            const result = await generateChunkTTSWithRetry(segments[idx], idx, abortController.signal);
            results[idx] = result;
          } catch (err) {
            if (!cancelled) {
              console.error(`[TTS] Chunk ${idx} failed after retries:`, err);
              results[idx] = {
                index: idx,
                dataUrl: '',
                mimeType: '',
                base64: '',
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }
          deliverReady();
        }
      };

      const workers = Array.from({ length: Math.min(CONCURRENCY, segments.length) }, () => runWorker());
      await Promise.all(workers);

      if (cancelled) return null;

      const validResults = results.filter((r): r is TTSChunkResult => r !== null && r.dataUrl !== '');
      const failedResults = results.filter((r) => r !== null && !r.dataUrl);

      if (failedResults.length > 0 && onWarning) {
        const firstErr = failedResults.find((r) => r?.error)?.error;
        const reasonStr = firstErr ? ` (${firstErr})` : '';
        if (validResults.length === 0) {
          onWarning(`TTS could not generate audio after 3 retries${reasonStr}.`);
        } else {
          onWarning(
            `TTS: ${failedResults.length} of ${segments.length} line(s) couldn't be generated after 3 retries${reasonStr} — remaining lines played.`
          );
        }
      }

      if (validResults.length === 0) return null;

      const finalUrl = await concatenateAudio(validResults);
      if (!cancelled) onAllDone(finalUrl);
      return finalUrl;
    } catch (err) {
      if (!cancelled) {
        console.error('[TTS] Stream failed:', err);
        onWarning?.(`TTS failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  })();

  return {
    cancel: () => {
      cancelled = true;
      abortController.abort();
    },
    finalAudio,
  };
}
