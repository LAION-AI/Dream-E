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
 * Resolve which Gemini TTS voice should speak a given speaker name.
 */
function resolveVoiceForSpeaker(
  speaker: string,
  narratorVoice: string,
  entities: Entity[] = []
): string {
  const clean = speaker.replace(/^\*\*|\*\*$/g, '').trim();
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

  return pickVoiceForCharacter(matched, clean, narratorVoice || DEFAULT_NARRATOR_VOICE, entities);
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

function isSpeakerHeadingLine(line: string): string | null {
  const unbolded = line.replace(/^\*\*|\*\*$/g, '').trim();
  if (
    unbolded.length >= 2 &&
    unbolded.length <= 42 &&
    /^[A-ZÄÖÜ][A-ZÄÖÜ0-9 .'-]+$/.test(unbolded) &&
    /[A-ZÄÖÜ]{2}/.test(unbolded)
  ) {
    return unbolded;
  }
  return null;
}

/**
 * Parse screenplay-style scene text into ordered (speaker, text) segments.
 * Handles:
 *   CHARACTER NAME
 *   (optional delivery note)
 *   "Spoken dialogue line..."
 *
 * Also handles inline `CHARACTER NAME: "Dialogue"` and standard narration.
 */
function parseRoleBlocks(rawText: string): Array<{ speaker: string; text: string }> {
  const lines = rawText.split(/\r?\n/);
  const blocks: Array<{ speaker: string; text: string }> = [];

  let i = 0;
  let narrationBuf: string[] = [];

  const flushNarration = () => {
    const joined = cleanTextForSpeech(narrationBuf.join(' '));
    if (joined) blocks.push({ speaker: 'Narrator', text: joined });
    narrationBuf = [];
  };

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i++;
      continue;
    }

    // Skip Quick-Mode echoed player prompt lines (`> **You:** ...`)
    if (line.startsWith('>')) {
      i++;
      continue;
    }

    // Pattern 1: ALL-CAPS speaker heading on its own line (with or without **bold**)
    const heading = isSpeakerHeadingLine(line);
    if (heading && i + 1 < lines.length) {
      let nextIdx = i + 1;
      // Skip optional parenthetical delivery note e.g. "(quietly, amused)"
      if (nextIdx < lines.length && /^\([^)]{1,140}\)$/.test(lines[nextIdx].trim())) {
        nextIdx++;
      }
      const dialogueLines: string[] = [];
      while (nextIdx < lines.length) {
        const dl = lines[nextIdx].trim();
        if (!dl || dl.startsWith('>')) break;
        if (isSpeakerHeadingLine(dl)) break;
        dialogueLines.push(dl);
        nextIdx++;
        if (dl.endsWith('"') || dl.endsWith('“') || dl.endsWith('”') || dl.endsWith('«')) break;
      }

      if (dialogueLines.length > 0) {
        flushNarration();
        const spoken = cleanTextForSpeech(
          dialogueLines.join(' ').replace(/^["„“«]+|["„“»]+$/g, '')
        );
        if (spoken) {
          blocks.push({ speaker: heading, text: spoken });
        }
        i = nextIdx;
        continue;
      }
    }

    // Pattern 2: `Name: "Dialogue"` or `**Name:** "Dialogue"`
    const colonMatch = line.match(
      /^(?:\*\*)?([A-ZÄÖÜ][A-Za-zÄÖÜäöüß .'-]{1,32})(?:\*\*)?:\s*(?:\([^)]{1,80}\)\s*)?["„“«]?(.+?)["“”»]?$/
    );
    if (colonMatch && (line.includes('"') || line.includes('“') || line.includes('„') || line.startsWith('**'))) {
      const spk = colonMatch[1].trim();
      const spoken = cleanTextForSpeech(colonMatch[2].replace(/^["„“«]+|["„“»]+$/g, ''));
      if (spk.toLowerCase() !== 'you' && spoken) {
        flushNarration();
        blocks.push({ speaker: spk, text: spoken });
        i++;
        continue;
      }
    }

    narrationBuf.push(line);
    i++;
  }
  flushNarration();
  return blocks;
}

function parseRoleSegments(
  rawText: string,
  narratorVoice: string,
  entities: Entity[] = []
): TTSSegment[] {
  const blocks = parseRoleBlocks(rawText);

  // Split each block into sentence-based chunks with an ultra-fast first chunk (~8+ words / 55c) for low TTFA
  const thresholds = [60, 180, 320];
  const segments: TTSSegment[] = [];
  let globalChunkIdx = 0;

  for (const block of blocks) {
    const voice = resolveVoiceForSpeaker(block.speaker, narratorVoice, entities);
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
 * Returns `{ readyText, cursor }` where `cursor` is the character index into
 * `partialFullText` up to which text is safely committed.
 */
function findSafeStreamingSplitIndex(
  partialFullText: string,
  fromCursor: number,
  minWordsForFirst: number,
  alreadyDispatchedCount: number
): number {
  const slice = partialFullText.slice(fromCursor);
  if (!slice.trim()) return fromCursor;

  // Never split inside an unclosed speaker heading + parenthetical without dialogue yet!
  // Check paragraph / double-newline boundaries first (always complete screenplay beats!)
  let bestSplit = -1;

  // Scan candidate split boundaries in order:
  // 1) Double newline (`\n\n`) — complete dialogue block or narrator paragraph
  // 2) Sentence-ending punctuation (`.`, `!`, `?`, `…`) optionally followed by closing quote `"`/`”` AND followed by whitespace/newline
  const boundaryRe = /(\n\s*\n)|([.!?…]["”»'’)]*(?=\s))/g;
  let match: RegExpExecArray | null;

  while ((match = boundaryRe.exec(slice)) !== null) {
    const candidateEnd = match.index + match[0].length;
    const candidateText = slice.slice(0, candidateEnd);

    // Don't cut right after an ALL-CAPS speaker heading or parenthetical `(quietly)` before its dialogue arrives!
    const trimmedLines = candidateText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const lastLine = trimmedLines[trimmedLines.length - 1] || '';
    if (isSpeakerHeadingLine(lastLine) || /^\([^)]+\)$/.test(lastLine)) {
      continue;
    }

    // Check if an unclosed opening quote sits inside the candidate (keep dialogue quote intact unless `\n\n` ended it)
    const quoteCount = (candidateText.match(/"/g) || []).length;
    if (quoteCount % 2 === 1 && !match[1]) {
      // Still inside a multi-sentence spoken quote: allow splitting on sentence boundary ONLY if >= 8 words
      // so long speeches start playing early without waiting for the closing quote!
      const wordsInCandidate = countWords(cleanTextForSpeech(candidateText.replace(/^[A-ZÄÖÜ0-9 .'-]+\n(?:\([^)]*\)\n)?/, '')));
      if (wordsInCandidate < minWordsForFirst) continue;
    }

    // Strip speaker heading & parentheticals when counting actual spoken words!
    const blocks = parseRoleBlocks(candidateText);
    const spokenWords = blocks.reduce((sum, b) => sum + countWords(b.text), 0);

    // First chunk requires >= 8 words (or a full completed dialogue/paragraph block >= 5 words)
    const minRequired = alreadyDispatchedCount === 0
      ? (match[1] ? Math.min(minWordsForFirst, 6) : minWordsForFirst)
      : 10;

    if (spokenWords >= minRequired) {
      bestSplit = fromCursor + candidateEnd;
      // For the very first chunk, fire IMMEDIATELY on the first boundary that hits >= 8 words!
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
  const narratorVoice = settings.tts.voice || DEFAULT_NARRATOR_VOICE;
  const maxAttempts = 3;
  const backoffs = [650, 1600, 2800];
  let lastError = 'Unknown TTS error';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    // On final retry attempt, sanitize tricky symbols and fall back to narrator voice if needed
    const useText = attempt === maxAttempts ? sanitizeTextForRetry(segment.text) || segment.text : segment.text;
    const useVoice = attempt === maxAttempts ? narratorVoice : segment.voice;
    try {
      return await generateChunkTTSOnce(
        useText,
        useVoice,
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
  let activeSpeaker = 'Narrator'; // Carry active speaker across split sentences of a long dialogue block!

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

  const enqueueTextChunk = (rawChunk: string) => {
    if (cancelled || !rawChunk.trim()) return;

    // Detect if chunk starts with a speaker heading, or continues an ongoing speaker's multi-sentence quote
    const blocks = parseRoleBlocks(rawChunk);
    const segmentsToAdd: TTSSegment[] = [];

    for (const block of blocks) {
      let spk = block.speaker;
      // If a continuation slice inside a spoken quote had no heading, carry over activeSpeaker!
      if (spk === 'Narrator' && activeSpeaker !== 'Narrator' && !/^[A-ZÄÖÜ]{2}/.test(rawChunk.trim())) {
        const startsOrEndsQuote = rawChunk.trim().endsWith('"') || rawChunk.trim().endsWith('”');
        if (startsOrEndsQuote || !rawChunk.includes('\n\n')) {
          spk = activeSpeaker;
        }
      }
      activeSpeaker = spk;
      const voice = resolveVoiceForSpeaker(spk, narratorVoice, entities);
      const clean = cleanTextForSpeech(block.text);
      if (clean.length > 0) {
        segmentsToAdd.push({ text: clean, speaker: spk, voice });
      }
    }

    // Reset active speaker if this chunk ended a quoted dialogue block or paragraph
    if (rawChunk.trim().endsWith('"') || rawChunk.trim().endsWith('”') || /\n\s*\n\s*$/.test(rawChunk)) {
      activeSpeaker = 'Narrator';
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
          scheduledSegments.length
        );
        if (nextCursor <= textCursor) break;
        const piece = partialFullText.slice(textCursor, nextCursor);
        textCursor = nextCursor;
        enqueueTextChunk(piece);
      }
    },

    finish(finalFullText: string) {
      if (cancelled || finished) return;
      finished = true;

      // Flush any remaining tail text (even short final lines < 8 words!)
      if (finalFullText && textCursor < finalFullText.length) {
        const tail = finalFullText.slice(textCursor);
        textCursor = finalFullText.length;
        // Split long tail cleanly into multi-voice chunks if pushText hadn't been called before
        if (scheduledSegments.length === 0) {
          const segs = parseRoleSegments(tail, narratorVoice, entities);
          if (segs.length > 0) opts.onStateChange?.('loading');
          for (const seg of segs) {
            const idx = scheduledSegments.length;
            scheduledSegments.push(seg);
            results.push(null);
            queueToFetch.push(idx);
          }
          pumpWorkers();
        } else {
          enqueueTextChunk(tail);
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
