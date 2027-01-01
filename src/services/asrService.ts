/**
 * =============================================================================
 * ASR SERVICE — Shared Speech-to-Text + Enhanced Microphone Capture Helper
 * =============================================================================
 *
 * Features:
 *   - Shared `openEnhancedMicStream()` used across Play Mode, Storyteller Chat,
 *     Reference Approval Overlay, and Settings Mic Tester:
 *       * Honors the user's selected microphone (`asr.deviceId`) with automatic
 *         fallback to system default if an external mic was disconnected.
 *       * Applies real-time WebAudio software Gain (`asr.sensitivity`, 0.5x–5.0x)
 *         + gentle DynamicsCompressor limiting so quiet voices come through loud
 *         and clear without clipping.
 *       * Exposes a real-time 0..100 audio level meter (`onLevel` / `getLevel`)
 *         for the live Settings Microphone Tester.
 *   - Calls `/api/v2/ai/transcribe-audio` with per-device provider, model, and
 *     optional custom OpenRouter/Gemini API key.
 *
 * =============================================================================
 */

import { authFetch } from '@services/authService';
import { useImageGenStore } from '@/stores/useImageGenStore';

export interface AudioInputDeviceInfo {
  deviceId: string;
  label: string;
}

export interface EnhancedMicHandle {
  /** Raw hardware MediaStream */
  rawStream: MediaStream;
  /** Gain-boosted, compressed MediaStream to pass into MediaRecorder */
  processedStream: MediaStream;
  /** Dynamically adjust sensitivity gain (0.5 – 5.0) while monitoring */
  setSensitivity: (gain: number) => void;
  /** Instantaneous normalized volume level (0..100) */
  getLevel: () => number;
  /** Stop all tracks, close AudioContext, and stop level polling */
  cleanup: () => void;
}

/**
 * List available audio input (microphone) devices.
 * If browser hides device labels prior to permission grant and `requestPermission`
 * is true, briefly requests microphone access so real device names are shown.
 */
export async function listAudioInputDevices(
  requestPermission = false
): Promise<AudioInputDeviceInfo[]> {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    return [];
  }

  let devices = await navigator.mediaDevices.enumerateDevices();
  let inputs = devices.filter((d) => d.kind === 'audioinput');

  const hasLabels = inputs.some((d) => d.label && d.label.trim().length > 0);
  if (requestPermission && !hasLabels && navigator.mediaDevices.getUserMedia) {
    try {
      const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      tempStream.getTracks().forEach((t) => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
      inputs = devices.filter((d) => d.kind === 'audioinput');
    } catch {
      // Permission denied — return whatever devices we saw
    }
  }

  return inputs.map((d, idx) => ({
    deviceId: d.deviceId,
    label: d.label?.trim() || (d.deviceId === 'default' ? 'System Default Microphone' : `Microphone ${idx + 1}`),
  }));
}

/**
 * Open a microphone MediaStream using the user's selected device & sensitivity
 * gain boost (via WebAudio GainNode + DynamicsCompressorNode + AnalyserNode).
 */
export async function openEnhancedMicStream(opts?: {
  deviceId?: string;
  sensitivity?: number;
  onLevel?: (levelPercent: number) => void;
}): Promise<EnhancedMicHandle> {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Microphone is not supported in this browser.');
  }

  const asrCfg = useImageGenStore.getState().asr;
  const targetDeviceId = opts?.deviceId !== undefined ? opts.deviceId : (asrCfg?.deviceId || '');
  const initialSensitivity = Math.max(
    0.5,
    Math.min(5.0, opts?.sensitivity !== undefined ? opts.sensitivity : (asrCfg?.sensitivity ?? 1.8))
  );

  // When boosting sensitivity (>1.2x), disable aggressive noiseSuppression/AGC so
  // mobile/laptop WebViews don't crush quiet speech before our GainNode boosts it!
  const baseAudioConstraints: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: initialSensitivity <= 1.2,
    autoGainControl: initialSensitivity <= 1.2,
  };

  let rawStream: MediaStream;
  try {
    rawStream = await navigator.mediaDevices.getUserMedia({
      audio: targetDeviceId
        ? { ...baseAudioConstraints, deviceId: { exact: targetDeviceId } }
        : baseAudioConstraints,
    });
  } catch (err: any) {
    // Fallback to system default mic if the previously saved mic was unplugged
    if (targetDeviceId && (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError')) {
      console.warn('[ASR] Saved microphone unavailable, falling back to default mic');
      rawStream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints });
    } else {
      throw err;
    }
  }

  // Build WebAudio Gain -> Limiter/Compressor -> Analyser -> MediaStreamDestination
  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  let audioCtx: AudioContext | null = null;
  let gainNode: GainNode | null = null;
  let analyser: AnalyserNode | null = null;
  let processedStream: MediaStream = rawStream;
  let rafId: number | null = null;
  let levelTimer: ReturnType<typeof setInterval> | null = null;

  try {
    if (AudioCtx) {
      audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      const source = audioCtx.createMediaStreamSource(rawStream);
      gainNode = audioCtx.createGain();
      gainNode.gain.value = initialSensitivity;

      // Gentle speech compressor/limiter so 3x–5x sensitivity never clips harshly
      const compressor = audioCtx.createDynamicsCompressor();
      compressor.threshold.value = -18;
      compressor.knee.value = 18;
      compressor.ratio.value = 6;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.15;

      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.4;

      const dest = audioCtx.createMediaStreamDestination();
      source.connect(gainNode);
      gainNode.connect(compressor);
      compressor.connect(analyser);
      analyser.connect(dest);
      processedStream = dest.stream;
    }
  } catch (e) {
    console.warn('[ASR] WebAudio gain chain unavailable, using raw mic stream:', e);
    processedStream = rawStream;
  }

  const timeData = analyser ? new Uint8Array(analyser.fftSize) : null;

  const getLevel = (): number => {
    if (!analyser || !timeData) return 0;
    analyser.getByteTimeDomainData(timeData);
    let sumSq = 0;
    for (let i = 0; i < timeData.length; i++) {
      const v = (timeData[i] - 128) / 128;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / timeData.length);
    // Scale RMS nicely into 0..100 visual meter range
    return Math.min(100, Math.round(rms * 320));
  };

  if (opts?.onLevel && analyser) {
    levelTimer = setInterval(() => {
      opts.onLevel?.(getLevel());
    }, 55);
  }

  const cleanup = () => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (levelTimer !== null) clearInterval(levelTimer);
    rawStream.getTracks().forEach((t) => t.stop());
    if (processedStream !== rawStream) {
      processedStream.getTracks().forEach((t) => t.stop());
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  };

  return {
    rawStream,
    processedStream,
    setSensitivity: (gain: number) => {
      const clamped = Math.max(0.5, Math.min(5.0, gain));
      if (gainNode && audioCtx) {
        gainNode.gain.setTargetAtTime(clamped, audioCtx.currentTime, 0.03);
      }
    },
    getLevel,
    cleanup,
  };
}

export function blobToRawBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = String(reader.result || '');
      const idx = dataUrl.indexOf(',');
      resolve(idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export async function transcribeAudioBlob(
  blob: Blob,
  mimeType = 'audio/webm'
): Promise<{
  transcript: string;
  noSpeech?: boolean;
  error?: string;
  provider?: string;
  model?: string;
  durationMs?: number;
}> {
  const started = Date.now();
  try {
    if (blob.size < 100) {
      return { transcript: '', noSpeech: true, durationMs: Date.now() - started };
    }
    const base64 = await blobToRawBase64(blob);
    const asrCfg = useImageGenStore.getState().asr;
    const res = await authFetch('/api/v2/ai/transcribe-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audioData: base64,
        mimeType: mimeType.split(';')[0] || 'audio/webm',
        providerOverride: asrCfg?.provider || 'openrouter',
        modelOverride: asrCfg?.model || 'google/gemini-3.5-transcribe',
        apiKeyOverride: asrCfg?.apiKey?.trim() || undefined,
      }),
    });

    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    const durationMs = Date.now() - started;
    if (!res.ok || data.error) {
      return { transcript: '', error: data.error || `ASR error (${res.status})`, durationMs };
    }
    if (data.noSpeech || !data.transcript) {
      return { transcript: '', noSpeech: true, provider: data.provider, model: data.model, durationMs };
    }
    return {
      transcript: String(data.transcript).trim(),
      provider: data.provider,
      model: data.model,
      durationMs,
    };
  } catch (err) {
    return {
      transcript: '',
      error: err instanceof Error ? err.message : 'Transcription request failed',
      durationMs: Date.now() - started,
    };
  }
}

export function pickSupportedAudioMime(): string {
  if (typeof MediaRecorder === 'undefined') return 'audio/webm';
  if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) return 'audio/webm;codecs=opus';
  if (MediaRecorder.isTypeSupported('audio/webm')) return 'audio/webm';
  if (MediaRecorder.isTypeSupported('audio/mp4')) return 'audio/mp4';
  return 'audio/webm';
}
