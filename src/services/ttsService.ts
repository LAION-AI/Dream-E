/**
 * =============================================================================
 * TTS SERVICE — Chunked Multi-Voice Streaming Text-to-Speech
 * =============================================================================
 *
 * Splits Dream-E's screenplay-inspired scene text into ordered sentence chunks
 * with per-speaker voice assignments:
 *   - Narration → Narrator voice (default: Zephyr)
 *   - Character dialogue (`CHARACTER NAME\n(emotion)\n"Dialogue"`) → Character's
 *     assigned `entity.ttsVoice` (or deterministic distinct Gemini voice!)
 *
 * Fires chunks in parallel against `/api/v2/ai/generate-tts` (OpenRouter
 * `google/gemini-3.8-flash-lite-tts` WAV or direct Gemini TTS), plays them
 * back seamlessly in order as soon as Chunk 0 arrives, and concatenates them
 * into a single WAV blob URL for permanent scene storage.
 *
 * =============================================================================
 */

import { Howl } from 'howler';
import { useImageGenStore } from '@/stores/useImageGenStore';
import { registerBlob } from '@/utils/blobCache';
import { authFetch } from '@services/authService';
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
}

export interface TTSStreamHandle {
  cancel: () => void;
  finalAudio: Promise<string | null>;
}

interface TTSSegment {
  text: string;
  speaker: string;
  voice: string;
}

// Distinct Gemini TTS voice pool for automatic character assignment
const CHARACTER_VOICE_POOL = [
  'Kore', 'Fenrir', 'Aoede', 'Charon', 'Leda', 'Orus',
  'Puck', 'Callirrhoe', 'Enceladus', 'Iapetus', 'Umbriel',
  'Algieba', 'Despina', 'Erinome', 'Achird', 'Sulafat',
];

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Resolve which Gemini TTS voice should speak a given speaker name.
 */
function resolveVoiceForSpeaker(
  speaker: string,
  narratorVoice: string,
  entities: Entity[] = []
): string {
  const clean = speaker.trim();
  if (!clean || clean.toLowerCase() === 'narrator') {
    return narratorVoice;
  }

  // Match entity by exact or partial name
  const lower = clean.toLowerCase();
  const matched = entities.find(
    (e) =>
      e.category === 'character' &&
      (e.name.toLowerCase() === lower ||
        e.name.toLowerCase().startsWith(lower + ' ') ||
        lower.startsWith(e.name.toLowerCase() + ' '))
  );
  if (
    matched?.ttsVoice &&
    CHARACTER_VOICE_POOL.some((v) => v.toLowerCase() === matched.ttsVoice!.toLowerCase())
  ) {
    return matched.ttsVoice;
  }

  // Deterministic distinct voice different from narratorVoice
  const pool = CHARACTER_VOICE_POOL.filter((v) => v.toLowerCase() !== narratorVoice.toLowerCase());
  return pool[hashString(lower) % pool.length] || 'Kore';
}

// =============================================================================
// MULTI-VOICE PARSING + SENTENCE CHUNKING
// =============================================================================

function splitIntoSentences(text: string): string[] {
  const parts = text.split(/(?<=[.!?…])\s+|(?:\n\s*\n)/);
  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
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
function parseRoleSegments(
  rawText: string,
  narratorVoice: string,
  entities: Entity[] = []
): TTSSegment[] {
  const lines = rawText.split(/\r?\n/);
  const blocks: Array<{ speaker: string; text: string }> = [];

  let i = 0;
  let narrationBuf: string[] = [];

  const flushNarration = () => {
    const joined = narrationBuf.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) blocks.push({ speaker: 'Narrator', text: joined });
    narrationBuf = [];
  };

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i++;
      continue;
    }

    // Pattern 1: ALL-CAPS speaker heading on its own line (screenplay format)
    // e.g. "NADIA" or "DR. FRANK WEBER" (max 40 chars, letters/spaces/dots/hyphens)
    const isSpeakerHeading =
      line.length >= 2 &&
      line.length <= 42 &&
      /^[A-ZÄÖÜ][A-ZÄÖÜ0-9 .'-]+$/.test(line) &&
      /[A-ZÄÖÜ]{2}/.test(line) &&
      i + 1 < lines.length;

    if (isSpeakerHeading) {
      let nextIdx = i + 1;
      // Skip optional parenthetical delivery note e.g. "(quietly, amused)"
      if (nextIdx < lines.length && /^\([^)]{1,120}\)$/.test(lines[nextIdx].trim())) {
        nextIdx++;
      }
      const dialogueLines: string[] = [];
      while (nextIdx < lines.length) {
        const dl = lines[nextIdx].trim();
        if (!dl) break;
        // Stop if another speaker heading starts
        if (/^[A-ZÄÖÜ][A-ZÄÖÜ0-9 .'-]+$/.test(dl) && /[A-ZÄÖÜ]{2}/.test(dl) && dl.length <= 42) break;
        dialogueLines.push(dl);
        nextIdx++;
        // Usually screenplay dialogue is 1 block until blank line
        if (dl.endsWith('"') || dl.endsWith('“') || dl.endsWith('”') || dl.endsWith('«')) break;
      }

      if (dialogueLines.length > 0) {
        flushNarration();
        const spoken = dialogueLines
          .join(' ')
          .replace(/^["„“«]+|["„“»]+$/g, '')
          .trim();
        if (spoken) {
          blocks.push({ speaker: line, text: spoken });
        }
        i = nextIdx;
        continue;
      }
    }

    // Pattern 2: `Name: "Dialogue"`
    const colonMatch = line.match(/^([A-ZÄÖÜ][A-Za-zÄÖÜäöüß .'-]{1,30}):\s*["„“](.+)["“”]$/);
    if (colonMatch) {
      flushNarration();
      blocks.push({ speaker: colonMatch[1].trim(), text: colonMatch[2].trim() });
      i++;
      continue;
    }

    narrationBuf.push(line);
    i++;
  }
  flushNarration();

  // Split each block into sentence-based chunks with low-latency first chunk
  const thresholds = [110, 220, 380];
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
      if (current.length >= threshold) {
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
    : [{ text: rawText.trim(), speaker: 'Narrator', voice: narratorVoice }];
}

// =============================================================================
// TTS API CALL (Server-Managed OpenRouter / Gemini)
// =============================================================================

async function generateChunkTTS(
  segment: TTSSegment,
  index: number,
  signal: AbortSignal
): Promise<TTSChunkResult> {
  const settings = useImageGenStore.getState();

  const res = await authFetch('/api/v2/ai/generate-tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: segment.text,
      voice: segment.voice,
      speaker: segment.speaker,
      instruction: settings.tts.instruction,
    }),
    signal,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err.error || `TTS chunk ${index} failed`);
  }

  const data = await res.json();
  if (!data.dataUrl) throw new Error(`TTS chunk ${index}: no audio returned`);

  const match = data.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  const mimeType = match?.[1] || 'audio/mpeg';
  const base64 = match?.[2] || '';

  return {
    index,
    dataUrl: data.dataUrl,
    mimeType,
    base64,
    speaker: segment.speaker,
    voice: segment.voice,
  };
}

// =============================================================================
// AUDIO CONCATENATION
// =============================================================================

async function concatenateAudio(chunks: TTSChunkResult[]): Promise<string> {
  if (chunks.length === 1) {
    // Store single chunk cleanly as a native Blob URL (outside V8 heap)
    const binaryStr = atob(chunks[0].base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
    const blob = new Blob([bytes], { type: chunks[0].mimeType || 'audio/mpeg' });
    const blobUrl = URL.createObjectURL(blob);
    registerBlob(blobUrl, blob);
    return blobUrl;
  }

  // Fast path: 24kHz CBR MP3 chunks (no Xing/ID3 headers) concatenate cleanly at byte level!
  // Zero AudioContext RAM spike, full 24kHz quality, ~6-8x smaller than WAV!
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
// MAIN STREAMING TTS FUNCTION
// =============================================================================

export function streamTTS(
  text: string,
  onChunkReady: (chunk: TTSChunkResult) => void,
  onAllDone: (finalDataUrl: string) => void,
  entities: Entity[] = []
): TTSStreamHandle {
  const abortController = new AbortController();
  let cancelled = false;

  const finalAudio = (async (): Promise<string | null> => {
    try {
      const narratorVoice = useImageGenStore.getState().tts.voice || 'Zephyr';
      const segments = parseRoleSegments(text, narratorVoice, entities);
      console.log(
        `[TTS] Split into ${segments.length} multi-voice chunk(s):`,
        segments.map((s) => `${s.speaker}(${s.voice}): ${s.text.length}c`)
      );

      // Fire chunks in parallel with bounded concurrency (4 at a time) for low latency & stability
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

      const CONCURRENCY = 4;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < segments.length && !cancelled) {
          const idx = cursor++;
          try {
            const result = await generateChunkTTS(segments[idx], idx, abortController.signal);
            results[idx] = result;
          } catch (err) {
            if (!cancelled) console.error(`[TTS] Chunk ${idx} failed:`, err);
            results[idx] = { index: idx, dataUrl: '', mimeType: '', base64: '' };
          }
          deliverReady();
        }
      };

      const workers = Array.from({ length: Math.min(CONCURRENCY, segments.length) }, () => runWorker());
      await Promise.all(workers);

      if (cancelled) return null;

      const validResults = results.filter((r): r is TTSChunkResult => r !== null && r.dataUrl !== '');
      if (validResults.length === 0) return null;

      const finalUrl = await concatenateAudio(validResults);
      if (!cancelled) onAllDone(finalUrl);
      return finalUrl;
    } catch (err) {
      if (!cancelled) console.error('[TTS] Stream failed:', err);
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

// =============================================================================
// SEQUENTIAL PLAYBACK HELPER
// =============================================================================

export class TTSPlayer {
  private queue: string[] = [];
  private currentHowl: Howl | null = null;
  private playing = false;
  private volume: number;
  private cancelled = false;

  constructor(volume: number = 1.0) {
    this.volume = volume;
  }

  enqueue(dataUrl: string) {
    if (this.cancelled || !dataUrl) return;
    this.queue.push(dataUrl);
    if (!this.playing) this.playNext();
  }

  private playNext() {
    if (this.cancelled || this.queue.length === 0) {
      this.playing = false;
      return;
    }

    this.playing = true;
    const url = this.queue.shift()!;

    this.currentHowl = new Howl({
      src: [url],
      format: ['wav', 'mp3', 'ogg'],
      volume: this.volume,
      onend: () => {
        if (this.currentHowl) this.currentHowl.unload();
        this.currentHowl = null;
        this.playNext();
      },
      onloaderror: (_id: number, err: unknown) => {
        console.error('[TTSPlayer] Load error:', err);
        if (this.currentHowl) this.currentHowl.unload();
        this.currentHowl = null;
        this.playNext();
      },
    });

    this.currentHowl.play();
  }

  stop() {
    this.cancelled = true;
    this.queue = [];
    if (this.currentHowl) {
      this.currentHowl.stop();
      this.currentHowl.unload();
      this.currentHowl = null;
    }
    this.playing = false;
  }

  setVolume(vol: number) {
    this.volume = vol;
    if (this.currentHowl) this.currentHowl.volume(vol);
  }
}
