/**
 * =============================================================================
 * ASR SERVICE — Shared Speech-to-Text Client Helper
 * =============================================================================
 *
 * Calls the authenticated server-side `/api/v2/ai/transcribe-audio` endpoint
 * (powered by OpenRouter `google/gemini-3.1-flash-lite` or direct Gemini API).
 * Used in both Dream Room / Open World input AND the Reference Approval Overlay.
 *
 * =============================================================================
 */

import { authFetch } from '@services/authService';
import { useImageGenStore } from '@/stores/useImageGenStore';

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
): Promise<{ transcript: string; noSpeech?: boolean; error?: string; provider?: string; model?: string }> {
  try {
    if (blob.size < 100) {
      return { transcript: '', noSpeech: true };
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
        modelOverride: asrCfg?.model || 'x-ai/grok-stt-2.0',
        apiKeyOverride: asrCfg?.apiKey?.trim() || undefined,
      }),
    });

    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok || data.error) {
      return { transcript: '', error: data.error || `ASR error (${res.status})` };
    }
    if (data.noSpeech || !data.transcript) {
      return { transcript: '', noSpeech: true, provider: data.provider, model: data.model };
    }
    return {
      transcript: String(data.transcript).trim(),
      provider: data.provider,
      model: data.model,
    };
  } catch (err) {
    return {
      transcript: '',
      error: err instanceof Error ? err.message : 'Transcription request failed',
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
