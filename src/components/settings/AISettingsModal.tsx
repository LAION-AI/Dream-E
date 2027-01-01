/**
 * =============================================================================
 * AI SETTINGS MODAL — Antigravity Subscription + OpenRouter + Gemini Config
 * =============================================================================
 *
 * Allows configuring:
 *   - Story Writer LLM (Antigravity Helium/Hydrogen/Carbon/Neon, OpenRouter, Gemini)
 *   - Image Generator (Antigravity Nano Banana 3, OpenRouter, Gemini)
 *   - Chunked Multi-Voice TTS (OpenRouter google/gemini-3.8-flash-lite-tts, Gemini)
 *   - Speech-to-Text ASR (OpenRouter google/gemini-3.1-flash-lite, Gemini)
 *   - Optional OpenRouter / Gemini API keys (stored encrypted on server)
 *
 * =============================================================================
 */

import React, { useState, useEffect, useRef } from 'react';
import { Modal } from '../common/Modal';
import {
  Image,
  MessageSquare,
  Volume2,
  Mic,
  MicOff,
  CheckCircle,
  XCircle,
  Save,
  Loader2,
  KeyRound,
  Sparkles,
  Smartphone,
  ShieldCheck,
  Music,
  VolumeX,
  RefreshCw,
  Play,
  Square,
} from 'lucide-react';
import { authFetch } from '@services/authService';
import {
  isNativeApp,
  getServerUrl,
  setServerUrl,
  vaultStats,
  vaultClear,
} from '@services/nativeBridge';
import {
  useImageGenStore,
  IMAGE_MODEL_PRESETS,
  ASR_MODEL_PRESETS,
  DEFAULT_IMAGE_STYLE,
  type ImageGenProvider,
  type WriterProvider,
  type ASRProvider,
} from '@/stores/useImageGenStore';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { useProjectStore } from '@stores/useProjectStore';
import {
  listProjectSnapshots,
  restoreProjectSnapshot,
  type ProjectSnapshotSummary,
} from '@/services/syncService';
import { GEMINI_VOICE_CATALOG, DEFAULT_NARRATOR_VOICE } from '@/utils/geminiVoices';
import { previewGeminiVoice } from '@/services/ttsService';
import {
  listAudioInputDevices,
  openEnhancedMicStream,
  transcribeAudioBlob,
  pickSupportedAudioMime,
  type AudioInputDeviceInfo,
  type EnhancedMicHandle,
} from '@/services/asrService';

interface AntigravityModel {
  id: string;
  name: string;
  provider: string;
}

interface ServerConfig {
  antigravityAvailable: boolean;
  antigravityModels: AntigravityModel[];
  llmProvider: string;
  llmModel: string;
  imageProvider: string;
  imageModel: string;
  ttsProvider: string;
  ttsModel: string;
  ttsVoice: string;
  asrProvider: string;
  asrModel: string;
  defaultImageStyle: string;
  hasOpenRouterKey: boolean;
  hasGeminiKey: boolean;
  hasLlmKey: boolean;
  hasImageKey: boolean;
  hasTtsKey: boolean;
  hasAsrKey: boolean;
  voices: string[];
}

interface AISettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function AISettingsModal({ isOpen, onClose }: AISettingsModalProps) {
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Editable fields — initialize writer, image & ASR from local persisted store so
  // changes take effect IMMEDIATELY on mobile APK and browser!
  const storeWriterProvider = useImageGenStore((s) => s.writer.provider);
  const storeWriterModel = useImageGenStore((s) => s.writer.model);
  const storeMaxContextTokens = useImageGenStore((s) => s.writer.maxContextTokens);
  const storeImageProvider = useImageGenStore((s) => s.provider);
  const storeImageModel = useImageGenStore((s) => s.model);
  const storeDefaultImageStyle = useImageGenStore((s) => s.defaultImageStyle);
  const storeAsrProvider = useImageGenStore((s) => s.asr.provider);
  const storeAsrModel = useImageGenStore((s) => s.asr.model);
  const storeAsrApiKey = useImageGenStore((s) => s.asr.apiKey);
  const storeAsrDeviceId = useImageGenStore((s) => s.asr.deviceId);
  const storeAsrSensitivity = useImageGenStore((s) => s.asr.sensitivity);
  const updateImageSettings = useImageGenStore((s) => s.updateSettings);
  const updateWriter = useImageGenStore((s) => s.updateWriter);
  const updateASR = useImageGenStore((s) => s.updateASR);

  const [llmProvider, setLlmProvider] = useState<string>(storeWriterProvider || 'antigravity');
  const [llmModel, setLlmModel] = useState<string>(storeWriterModel || 'gemini-helium-medium');
  const [maxContextTokens, setMaxContextTokens] = useState<number>(storeMaxContextTokens || 500_000);
  const [imageProvider, setImageProvider] = useState<string>(storeImageProvider || 'openrouter');
  const [imageModel, setImageModel] = useState<string>(storeImageModel || 'google/gemini-3.1-flash-lite-image');
  const [ttsProvider, setTtsProvider] = useState('openrouter');
  const [ttsModel, setTtsModel] = useState('google/gemini-3.8-flash-lite-tts');
  const [ttsVoice, setTtsVoice] = useState(DEFAULT_NARRATOR_VOICE);
  const [previewingVoice, setPreviewingVoice] = useState(false);
  const [asrProvider, setAsrProvider] = useState<string>(storeAsrProvider || 'openrouter');
  const [asrModel, setAsrModel] = useState<string>(storeAsrModel || 'google/gemini-3.5-transcribe');
  const [asrApiKeyInput, setAsrApiKeyInput] = useState<string>(storeAsrApiKey || '');
  const [asrDeviceId, setAsrDeviceId] = useState<string>(storeAsrDeviceId || '');
  const [asrSensitivity, setAsrSensitivity] = useState<number>(storeAsrSensitivity ?? 1.8);
  const [micDevices, setMicDevices] = useState<AudioInputDeviceInfo[]>([]);
  const [loadingMics, setLoadingMics] = useState(false);

  // Live Microphone Monitor & ASR Test state
  const [micMonitoring, setMicMonitoring] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [micPeak, setMicPeak] = useState(0);
  const [micTestRecording, setMicTestRecording] = useState(false);
  const [micTestTranscribing, setMicTestTranscribing] = useState(false);
  const [micTestTranscript, setMicTestTranscript] = useState<string | null>(null);
  const [micTestMeta, setMicTestMeta] = useState<string | null>(null);
  const [micTestError, setMicTestError] = useState<string | null>(null);
  const [micTestAudioUrl, setMicTestAudioUrl] = useState<string | null>(null);
  const micMonitorRef = useRef<EnhancedMicHandle | null>(null);
  const micTestRecorderRef = useRef<MediaRecorder | null>(null);
  const micTestChunksRef = useRef<Blob[]>([]);
  const micTestPlaybackRef = useRef<HTMLAudioElement | null>(null);

  const stopMicTester = () => {
    if (micTestRecorderRef.current && micTestRecorderRef.current.state !== 'inactive') {
      try { micTestRecorderRef.current.stop(); } catch {}
    }
    micTestRecorderRef.current = null;
    micMonitorRef.current?.cleanup();
    micMonitorRef.current = null;
    setMicMonitoring(false);
    setMicTestRecording(false);
    setMicLevel(0);
  };

  const refreshMicDevices = async (requestPerm = false) => {
    setLoadingMics(true);
    try {
      const list = await listAudioInputDevices(requestPerm);
      setMicDevices(list);
    } finally {
      setLoadingMics(false);
    }
  };

  // Enumerate microphones when modal opens; clean up live mic tester when closed
  useEffect(() => {
    if (isOpen) {
      refreshMicDevices(false);
    } else {
      stopMicTester();
      if (micTestAudioUrl) {
        URL.revokeObjectURL(micTestAudioUrl);
        setMicTestAudioUrl(null);
      }
    }
    return () => {
      stopMicTester();
    };
  }, [isOpen]);
  const [defaultImageStyle, setDefaultImageStyle] = useState(storeDefaultImageStyle || DEFAULT_IMAGE_STYLE);
  const [openrouterKeyInput, setOpenrouterKeyInput] = useState('');
  const [geminiKeyInput, setGeminiKeyInput] = useState('');
  const [serverAddrInput, setServerAddrInput] = useState(() => getServerUrl());
  const [nativeVaultInfo, setNativeVaultInfo] = useState<{ count: number; totalBytes: number } | null>(null);
  const [snapshots, setSnapshots] = useState<ProjectSnapshotSummary[]>([]);
  const [restoringSnapId, setRestoringSnapId] = useState<string | null>(null);
  const activeProject = useProjectStore((s) => s.currentProject);
  const nativeMode = isNativeApp();
  const playerPrefs = usePlayerStore((s) => s.preferences);
  const updatePlayerPrefs = usePlayerStore((s) => s.updatePreferences);
  const musicEnabled = playerPrefs.musicEnabled ?? true;

  useEffect(() => {
    if (isOpen && nativeMode) {
      setNativeVaultInfo(vaultStats());
      setServerAddrInput(getServerUrl());
    }
  }, [isOpen, nativeMode]);

  // Client-side TTS toggle
  const ttsEnabled = useImageGenStore((s) => s.tts.enabled);
  const updateTTS = useImageGenStore((s) => s.updateTTS);
  const setStoreImageStyle = useImageGenStore((s) => s.setDefaultImageStyle);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    async function fetchData() {
      setLoading(true);
      setError(null);
      setSaveMsg(null);
      try {
        const [configRes, meRes, snapList] = await Promise.all([
          authFetch('/api/v2/ai/config'),
          authFetch('/api/v2/auth/me'),
          activeProject?.id ? listProjectSnapshots(activeProject.id) : Promise.resolve([]),
        ]);
        if (!cancelled) setSnapshots(snapList);
        if (!cancelled && configRes.ok) {
          const data: ServerConfig = await configRes.json();
          setConfig(data);
          // Respect user's locally selected writer / image / ASR settings; fall back to server defaults
          const curStore = useImageGenStore.getState();
          setLlmProvider(curStore.writer.provider || data.llmProvider);
          setLlmModel(curStore.writer.model || data.llmModel);
          setImageProvider(curStore.provider || data.imageProvider);
          setImageModel(curStore.model || data.imageModel);
          setTtsProvider(data.ttsProvider);
          setTtsModel(data.ttsModel);
          setTtsVoice(curStore.tts.voice || data.ttsVoice);
          setAsrProvider(curStore.asr.provider || data.asrProvider || 'openrouter');
          setAsrModel(curStore.asr.model || data.asrModel || 'google/gemini-3.5-transcribe');
          setAsrApiKeyInput(curStore.asr.apiKey || '');
          setAsrDeviceId(curStore.asr.deviceId || '');
          setAsrSensitivity(curStore.asr.sensitivity ?? 1.8);
          setDefaultImageStyle(curStore.defaultImageStyle || data.defaultImageStyle || DEFAULT_IMAGE_STYLE);
        }
        if (!cancelled && meRes.ok) {
          const meData = await meRes.json();
          setIsAdmin(!!meData.user?.is_admin);
        }
      } catch {
        if (!cancelled) setError('Failed to load AI configuration.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    fetchData();
    return () => { cancelled = true; };
  }, [isOpen]);

  async function handleSave() {
    setSaving(true);
    setError(null);
    setSaveMsg(null);
    try {
      // ALWAYS persist locally on device/APK immediately so Story Writer, Image,
      // TTS, and ASR models take effect on the very next turn!
      updateWriter({
        provider: llmProvider as WriterProvider,
        model: llmModel,
        maxContextTokens: Math.max(10_000, Math.min(2_000_000, Number(maxContextTokens) || 500_000)),
      });
      updateImageSettings({
        provider: imageProvider as ImageGenProvider,
        model: imageModel,
      });
      updateTTS({ voice: ttsVoice, model: ttsModel });
      updateASR({
        provider: asrProvider as ASRProvider,
        model: asrModel,
        apiKey: asrApiKeyInput.trim(),
        deviceId: asrDeviceId,
        sensitivity: asrSensitivity,
      });
      setStoreImageStyle(defaultImageStyle);

      if (isAdmin) {
        const payload: Record<string, string> = {
          llmProvider,
          llmModel,
          imageProvider,
          imageModel,
          ttsProvider,
          ttsModel,
          ttsVoice,
          asrProvider,
          asrModel,
          defaultImageStyle,
        };
        if (openrouterKeyInput.trim()) payload.openrouterApiKey = openrouterKeyInput.trim();
        if (geminiKeyInput.trim()) payload.geminiApiKey = geminiKeyInput.trim();

        const res = await authFetch('/api/v2/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        setOpenrouterKeyInput('');
        setGeminiKeyInput('');
        if (config) {
          setConfig({
            ...config,
            ...data,
            hasLlmKey: llmProvider === 'antigravity' ? config.antigravityAvailable : true,
            hasImageKey: imageProvider === 'antigravity' ? config.antigravityAvailable : true,
          });
        }
      }
      setSaveMsg('Saved! New settings take effect immediately.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save configuration.');
    } finally {
      setSaving(false);
    }
  }

  const StatusBadge = ({ active, label }: { active: boolean; label: string }) => (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${
      active
        ? 'bg-emerald-900/50 text-emerald-300 border border-emerald-700/50'
        : 'bg-red-900/30 text-red-400 border border-red-700/50'
    }`}>
      {active ? <CheckCircle size={11} /> : <XCircle size={11} />}
      {label}
    </span>
  );

  const agyModels = config?.antigravityModels?.length
    ? config.antigravityModels
    : [
        { id: 'gemini-helium-low', name: 'Gemini Helium (Low — Ultra Fast)', provider: 'Antigravity' },
        { id: 'gemini-helium-medium', name: 'Gemini Helium (Medium — Fast)', provider: 'Antigravity' },
        { id: 'gemini-helium-high', name: 'Gemini Helium (High)', provider: 'Antigravity' },
        { id: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)', provider: 'Antigravity' },
        { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', provider: 'Antigravity' },
        { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', provider: 'Antigravity' },
        { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', provider: 'Antigravity' },
        { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', provider: 'Antigravity' },
        { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', provider: 'Antigravity' },
        { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', provider: 'Antigravity' },
        { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', provider: 'Antigravity' },
        { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', provider: 'Antigravity' },
        { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', provider: 'Antigravity' },
      ];

  const voices = config?.voices?.length
    ? config.voices
    : ['Zephyr', 'Kore', 'Fenrir', 'Puck', 'Aoede', 'Charon', 'Leda', 'Orus', 'Sulafat', 'Achird'];

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Audio, AI, Image & Voice Settings" size="lg">
      <div className="space-y-5 p-1 max-h-[78vh] overflow-y-auto touch-pan-y" style={{ WebkitOverflowScrolling: 'touch' }}>
        {error && (
          <div className="p-2.5 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300 text-xs">
            {error}
          </div>
        )}
        {saveMsg && (
          <div className="p-2.5 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs">
            {saveMsg}
          </div>
        )}

        {/* Audio, Background Music & Voice TTS Controls — Always Instant (even offline!) */}
        <section className="p-3.5 rounded-xl bg-emerald-950/25 border border-emerald-500/30 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {musicEnabled || ttsEnabled ? (
                <Music size={16} className="text-emerald-300" />
              ) : (
                <VolumeX size={16} className="text-gray-400" />
              )}
              <div>
                <h3 className="text-sm font-semibold text-white">Audio, Music &amp; Voice (TTS)</h3>
                <p className="text-[11px] text-gray-400">
                  Toggle RPG music or narration TTS completely ON / OFF
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => updatePlayerPrefs({ musicEnabled: !musicEnabled })}
                className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors border ${
                  musicEnabled
                    ? 'bg-emerald-600/80 border-emerald-400/50 text-white'
                    : 'bg-white/10 border-white/15 text-gray-300'
                }`}
              >
                {musicEnabled ? 'Music ON' : 'Music OFF'}
              </button>
              <button
                type="button"
                onClick={() => updateTTS({ enabled: !ttsEnabled })}
                className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors border ${
                  ttsEnabled
                    ? 'bg-sky-600/85 border-sky-400/50 text-white'
                    : 'bg-white/10 border-white/15 text-gray-300'
                }`}
                title="Completely enable or skip all TTS narration (scenes, quick mode & Storyteller)"
              >
                {ttsEnabled ? 'TTS ON' : 'TTS OFF'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            <div>
              <div className="flex items-center justify-between text-xs text-gray-300 mb-1">
                <span>Music Volume</span>
                <span className="font-mono text-emerald-300">{Math.round(playerPrefs.musicVolume * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(playerPrefs.musicVolume * 100)}
                disabled={!musicEnabled}
                onChange={(e) => updatePlayerPrefs({ musicVolume: Number(e.target.value) / 100 })}
                className="w-full accent-emerald-400 disabled:opacity-40"
              />
            </div>
            <div>
              <div className="flex items-center justify-between text-xs text-gray-300 mb-1">
                <span>Voice / TTS Volume</span>
                <span className="font-mono text-sky-300">{ttsEnabled ? `${Math.round(playerPrefs.voiceVolume * 100)}%` : 'OFF'}</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(playerPrefs.voiceVolume * 100)}
                disabled={!ttsEnabled}
                onChange={(e) => updatePlayerPrefs({ voiceVolume: Number(e.target.value) / 100 })}
                className="w-full accent-sky-400 disabled:opacity-40"
              />
            </div>
            <div>
              <div className="flex items-center justify-between text-xs text-gray-300 mb-1">
                <span>Master Volume</span>
                <span className="font-mono text-purple-300">{Math.round(playerPrefs.masterVolume * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(playerPrefs.masterVolume * 100)}
                onChange={(e) => updatePlayerPrefs({ masterVolume: Number(e.target.value) / 100 })}
                className="w-full accent-purple-400"
              />
            </div>
          </div>
        </section>

        {/* Fast Image Generation Model & 35mm Cinema Bokeh Style — ALWAYS Interactive (works immediately in APK!) */}
        <section className="p-3.5 rounded-xl bg-blue-950/25 border border-blue-500/35 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Image size={16} className="text-blue-300" />
              <div>
                <h3 className="text-sm font-semibold text-white">Image Generation Model &amp; Style</h3>
                <p className="text-[11px] text-gray-400">
                  Switch Nano Banana model instantly — applies to scenes, portraits &amp; style sheets
                </p>
              </div>
            </div>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-blue-900/50 text-blue-200 border border-blue-600/50">
              {IMAGE_MODEL_PRESETS.find((p) => p.provider === imageProvider && p.model === imageModel)?.badge || imageProvider}
            </span>
          </div>

          {/* 1-Tap Preset Selector */}
          <div>
            <label className="block text-xs text-gray-300 mb-1">Quick Model Picker</label>
            <select
              value={
                IMAGE_MODEL_PRESETS.some((p) => p.provider === imageProvider && p.model === imageModel)
                  ? `${imageProvider}:${imageModel}`
                  : '__custom__'
              }
              onChange={(e) => {
                const val = e.target.value;
                const preset = IMAGE_MODEL_PRESETS.find((p) => p.id === val);
                if (preset) {
                  setImageProvider(preset.provider);
                  setImageModel(preset.model);
                  updateImageSettings({ provider: preset.provider, model: preset.model });
                  setSaveMsg(`Switched image model to ${preset.label} (${preset.badge}).`);
                }
              }}
              className="w-full bg-editor-surface border border-blue-500/40 rounded-lg px-2.5 py-2 text-xs text-white font-medium"
            >
              {IMAGE_MODEL_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} — {p.badge}
                </option>
              ))}
              {!IMAGE_MODEL_PRESETS.some((p) => p.provider === imageProvider && p.model === imageModel) && (
                <option value="__custom__">Custom: {imageProvider} / {imageModel}</option>
              )}
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] text-gray-400 mb-1">Provider</label>
              <select
                value={imageProvider}
                onChange={(e) => {
                  const p = e.target.value as ImageGenProvider;
                  const nextModel =
                    p === 'openrouter' ? 'google/gemini-3.1-flash-lite-image'
                      : p === 'antigravity' ? 'nano-banana-3'
                        : 'gemini-3.1-flash-image-preview';
                  setImageProvider(p);
                  setImageModel(nextModel);
                  updateImageSettings({ provider: p, model: nextModel });
                }}
                className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white"
              >
                <option value="openrouter">OpenRouter (Fastest ~3–5s)</option>
                <option value="antigravity">Antigravity Subscription (Free)</option>
                <option value="gemini">Google Gemini API (Direct)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-gray-400 mb-1">Model ID</label>
              <input
                type="text"
                value={imageModel}
                onChange={(e) => {
                  setImageModel(e.target.value);
                  updateImageSettings({ provider: imageProvider as ImageGenProvider, model: e.target.value });
                }}
                className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                placeholder="google/gemini-3.1-flash-lite-image"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-[11px] text-gray-400">Default Visual Style Prompt (35mm Bokeh)</label>
              <button
                type="button"
                onClick={() => {
                  setDefaultImageStyle(DEFAULT_IMAGE_STYLE);
                  setStoreImageStyle(DEFAULT_IMAGE_STYLE);
                  setSaveMsg('Reset visual style to 35mm Cinema Bokeh default.');
                }}
                className="text-[10px] text-blue-300 hover:text-blue-200 underline"
              >
                Reset to 35mm Bokeh Default
              </button>
            </div>
            <textarea
              rows={2}
              value={defaultImageStyle}
              onChange={(e) => {
                setDefaultImageStyle(e.target.value);
                setStoreImageStyle(e.target.value);
              }}
              className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white leading-relaxed"
              placeholder="35mm theatrical cinema still with creamy bokeh..."
            />
          </div>
        </section>

        {/* Automatic Versioned Backups & Conflict Recovery (for the current story) */}
        {activeProject && snapshots.length > 0 && (
          <section className="p-3.5 rounded-xl bg-amber-950/25 border border-amber-500/35 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-white">Auto-Save Backups &amp; Recovery</h3>
                <p className="text-[11px] text-gray-400">
                  Automatic snapshots for &ldquo;{activeProject.info?.title || 'Current Story'}&rdquo; — restoring saves a backup first
                </p>
              </div>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-amber-500/20 text-amber-200 border border-amber-400/30">
                {snapshots.length} saved
              </span>
            </div>
            <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
              {snapshots.slice(0, 12).map((snap) => (
                <div
                  key={snap.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-black/35 border border-white/10 text-xs"
                >
                  <div className="min-w-0">
                    <span className="text-white/90 font-medium">{snap.nodeCount} scenes</span>
                    <span className="text-white/45 mx-1.5">·</span>
                    <span className="text-amber-200/80 text-[11px]">{snap.reason}</span>
                    <div className="text-[10px] text-white/45">
                      {new Date(snap.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={!!restoringSnapId}
                    onClick={async () => {
                      setRestoringSnapId(snap.id);
                      setError(null);
                      try {
                        const restored = await restoreProjectSnapshot(activeProject.id, snap.id);
                        if (restored) {
                          useProjectStore.setState((state: any) => {
                            state.currentProject = restored;
                            state.isDirty = false;
                          });
                          setSaveMsg(`Restored backup (${snap.nodeCount} scenes). Reloading scene...`);
                          setTimeout(() => window.location.reload(), 650);
                        }
                      } catch (err) {
                        setError(err instanceof Error ? err.message : 'Restore failed');
                      } finally {
                        setRestoringSnapId(null);
                      }
                    }}
                    className="px-2.5 py-1 rounded-md bg-amber-500/25 hover:bg-amber-500/45 text-amber-100 text-[11px] font-semibold flex-shrink-0 disabled:opacity-50"
                  >
                    {restoringSnapId === snap.id ? 'Restoring...' : 'Restore'}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Mobile App Server & Private Offline Vault Info — Always Instant (even offline!) */}
        {nativeMode && (
          <section className="p-3.5 rounded-xl bg-indigo-950/35 border border-indigo-500/35 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Smartphone size={16} className="text-indigo-300" />
                <h3 className="text-sm font-semibold text-white">Android App &amp; Private Offline Vault</h3>
              </div>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-900/50 text-emerald-300 border border-emerald-700/50">
                <ShieldCheck size={11} />
                Hidden from Gallery
              </span>
            </div>
            <p className="text-xs text-gray-300">
              {nativeVaultInfo
                ? `${nativeVaultInfo.count} compressed private media file(s) stored locally (${(nativeVaultInfo.totalBytes / 1048576).toFixed(1)} MB) inside app-private vault.`
                : 'Private app-only storage active.'}
            </p>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={serverAddrInput}
                onChange={(e) => setServerAddrInput(e.target.value)}
                placeholder="http://203.0.113.10:8895"
                className="flex-1 bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
              />
              <button
                type="button"
                onClick={() => {
                  const cleaned = setServerUrl(serverAddrInput);
                  setServerAddrInput(cleaned);
                  setSaveMsg(`Server address updated to ${cleaned || '(default)'}.`);
                }}
                className="px-3 py-1.5 rounded-lg bg-indigo-600/80 hover:bg-indigo-500 text-white text-xs font-medium"
              >
                Update Server
              </button>
              <button
                type="button"
                onClick={() => {
                  vaultClear();
                  setNativeVaultInfo(vaultStats());
                  setSaveMsg('Private offline vault cleared. Assets will re-cache on demand.');
                }}
                className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-gray-300 text-xs"
              >
                Clear Vault
              </button>
            </div>
          </section>
        )}

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="w-6 h-6 text-purple-400 animate-spin" />
          </div>
        ) : (
          <>

            {/* Antigravity Subscription Banner */}
            <div className="p-3 rounded-xl bg-purple-950/30 border border-purple-500/30 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Sparkles className="w-5 h-5 text-purple-400 flex-shrink-0" />
                <div>
                  <p className="text-sm font-semibold text-white">Antigravity Subscription</p>
                  <p className="text-xs text-gray-400">
                    Gemini Helium / 4 Hydrogen / Carbon / Neon + Nano Banana 3 images
                  </p>
                </div>
              </div>
              <StatusBadge
                active={!!config?.antigravityAvailable}
                label={config?.antigravityAvailable ? 'Connected' : 'Unavailable'}
              />
            </div>

            {/* 1. Story Writer LLM */}
            <section className="space-y-2.5 bg-editor-bg/60 border border-editor-border rounded-xl p-3.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <MessageSquare size={16} className="text-purple-400" />
                  <h3 className="text-sm font-semibold text-white">Story Writer (LLM)</h3>
                </div>
                <StatusBadge active={!!config?.hasLlmKey} label={config?.hasLlmKey ? 'Ready' : 'No Key'} />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-gray-400 mb-1">Provider</label>
                  <select
                    value={llmProvider}
                    onChange={(e) => {
                      const p = e.target.value as WriterProvider;
                      const nextModel =
                        p === 'antigravity' ? 'gemini-helium-medium'
                          : p === 'openrouter' ? 'google/gemini-2.5-flash'
                            : 'gemini-2.5-flash';
                      setLlmProvider(p);
                      setLlmModel(nextModel);
                      updateWriter({ provider: p, model: nextModel });
                      setSaveMsg(`Story Writer switched to ${p} / ${nextModel}.`);
                    }}
                    className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-2 text-xs text-white"
                  >
                    <option value="antigravity">Antigravity Subscription (Helium / Hydrogen / Carbon / Neon)</option>
                    <option value="openrouter">OpenRouter</option>
                    <option value="gemini">Google Gemini API (Direct)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-gray-400 mb-1">Model</label>
                  {llmProvider === 'antigravity' ? (
                    <select
                      value={llmModel}
                      onChange={(e) => {
                        const m = e.target.value;
                        setLlmModel(m);
                        updateWriter({ provider: 'antigravity', model: m });
                        setSaveMsg(`Story Writer switched to ${m}.`);
                      }}
                      className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-2 text-xs text-white"
                    >
                      {agyModels.map((m) => (
                        <option key={m.id} value={m.id}>{m.name} ({m.id})</option>
                      ))}
                      {!agyModels.some((m) => m.id === llmModel) && (
                        <option value={llmModel}>{llmModel}</option>
                      )}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={llmModel}
                      onChange={(e) => {
                        const m = e.target.value;
                        setLlmModel(m);
                        updateWriter({ provider: llmProvider as WriterProvider, model: m });
                      }}
                      className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-2 text-xs text-white font-mono"
                    />
                  )}
                </div>
              </div>

              {/* Story Context Token Budget Before Compression + Agentic Archive Search */}
              <div className="pt-2 border-t border-white/10 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <label className="block text-xs font-medium text-gray-200">
                      Max Story Context Before Compression
                    </label>
                    <p className="text-[11px] text-gray-400">
                      Full verbatim game history &amp; profiles up to this limit; beyond it, older scenes auto-compress while staying 100% searchable via Agentic Archive Search.
                    </p>
                  </div>
                  <span className="text-xs font-mono text-purple-300 font-semibold">
                    {maxContextTokens.toLocaleString()} tokens
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { label: '50K', value: 50_000 },
                    { label: '100K', value: 100_000 },
                    { label: '250K', value: 250_000 },
                    { label: '500K (Default)', value: 500_000 },
                    { label: '1M', value: 1_000_000 },
                  ].map((preset) => (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() => {
                        setMaxContextTokens(preset.value);
                        updateWriter({ maxContextTokens: preset.value });
                        setSaveMsg(`Max story context before compression set to ${preset.value.toLocaleString()} tokens.`);
                      }}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
                        maxContextTokens === preset.value
                          ? 'bg-purple-600/80 border-purple-400/60 text-white'
                          : 'bg-editor-surface border-editor-border text-gray-300 hover:bg-white/10'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                  <input
                    type="number"
                    min={10000}
                    max={2000000}
                    step={10000}
                    value={maxContextTokens}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (!Number.isNaN(val)) {
                        setMaxContextTokens(val);
                        if (val >= 10_000 && val <= 2_000_000) {
                          updateWriter({ maxContextTokens: val });
                        }
                      }
                    }}
                    className="w-28 bg-editor-surface border border-editor-border rounded-lg px-2 py-1 text-xs text-white font-mono"
                    title="Custom max context tokens (10,000 – 2,000,000)"
                  />
                </div>
              </div>
            </section>

            {/* 2. Server-Synced Image Status (picker is always accessible above) */}
            <section className="space-y-1.5 bg-editor-bg/60 border border-editor-border rounded-xl p-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Image size={15} className="text-blue-400" />
                  <span className="text-xs font-medium text-gray-200">
                    Active Image Model: <span className="font-mono text-blue-300">{imageModel}</span> ({imageProvider})
                  </span>
                </div>
                <StatusBadge active={!!config?.hasImageKey} label={config?.hasImageKey ? 'Ready' : 'No Key'} />
              </div>
            </section>

            {/* 3. Voice (TTS) */}
            <section className="space-y-2.5 bg-editor-bg/60 border border-editor-border rounded-xl p-3.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Volume2 size={16} className="text-emerald-400" />
                    <h3 className="text-sm font-semibold text-white">Voice (TTS)</h3>
                  </div>
                  <StatusBadge active={!!config?.hasTtsKey} label={config?.hasTtsKey ? 'Ready' : 'No Key'} />
                </div>

                <label className="flex items-center gap-2 text-xs text-gray-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ttsEnabled}
                    onChange={(e) => updateTTS({ enabled: e.target.checked })}
                  />
                  <span>Auto-narrate scenes (chunked multi-voice)</span>
                </label>

                <div>
                  <label className="block text-xs text-gray-400 mb-1">TTS Provider</label>
                  <select
                    value={ttsProvider}
                    disabled={!isAdmin}
                    onChange={(e) => {
                      const p = e.target.value;
                      setTtsProvider(p);
                      setTtsModel(p === 'openrouter' ? 'google/gemini-3.8-flash-lite-tts' : 'gemini-2.5-flash-preview-tts');
                    }}
                    className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white"
                  >
                    <option value="openrouter">OpenRouter (Gemini 3.8 Flash Lite TTS)</option>
                    <option value="gemini">Google Gemini API (Direct)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-gray-400 mb-1">Narrator Voice (character voices switch automatically)</label>
                  <div className="flex items-center gap-2">
                    <select
                      value={ttsVoice}
                      onChange={(e) => {
                        setTtsVoice(e.target.value);
                        updateTTS({ voice: e.target.value });
                      }}
                      className="flex-1 bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white"
                    >
                      <optgroup label="Male Voices (Steady / Deep / Young)">
                        {GEMINI_VOICE_CATALOG.filter((v) => v.gender === 'male').map((v) => (
                          <option key={v.name} value={v.name}>{v.label}</option>
                        ))}
                      </optgroup>
                      <optgroup label="Female Voices (Warm / Crisp / Mature)">
                        {GEMINI_VOICE_CATALOG.filter((v) => v.gender === 'female').map((v) => (
                          <option key={v.name} value={v.name}>{v.label}</option>
                        ))}
                      </optgroup>
                    </select>
                    <button
                      type="button"
                      disabled={previewingVoice}
                      onClick={async () => {
                        setPreviewingVoice(true);
                        try {
                          await previewGeminiVoice(ttsVoice);
                        } catch (err) {
                          setError(err instanceof Error ? err.message : 'Voice preview failed');
                        } finally {
                          setPreviewingVoice(false);
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-600/70 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                      title="Hear narrator voice preview"
                    >
                      {previewingVoice ? <Loader2 size={13} className="animate-spin" /> : <Volume2 size={13} />}
                      <span>Test</span>
                    </button>
                  </div>
                </div>
              </section>

              <section className="space-y-3 bg-amber-950/20 border border-amber-500/35 rounded-xl p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Mic size={16} className="text-amber-300" />
                    <div>
                      <h3 className="text-sm font-semibold text-white">Speech Input (ASR) &amp; Microphone</h3>
                      <p className="text-[11px] text-gray-400">
                        Gemini 3.5 Transcribe, ElevenLabs Scribe, Voxtral, GPT Transcribe, Grok STT &amp; live mic test
                      </p>
                    </div>
                  </div>
                  <StatusBadge
                    active={!!(asrApiKeyInput.trim() || config?.hasAsrKey)}
                    label={asrApiKeyInput.trim() ? 'Custom Key' : config?.hasAsrKey ? 'Ready' : 'No Key'}
                  />
                </div>

                {/* ASR Service Preset */}
                <div>
                  <label className="block text-xs text-gray-300 mb-1">ASR Service / Model</label>
                  <select
                    value={
                      ASR_MODEL_PRESETS.some((p) => p.provider === asrProvider && p.model === asrModel)
                        ? `${asrProvider}:${asrModel}`
                        : '__custom__'
                    }
                    onChange={(e) => {
                      const preset = ASR_MODEL_PRESETS.find((p) => p.id === e.target.value);
                      if (preset) {
                        setAsrProvider(preset.provider);
                        setAsrModel(preset.model);
                        updateASR({ provider: preset.provider, model: preset.model });
                        setSaveMsg(`Switched ASR to ${preset.label} (${preset.badge}).`);
                      }
                    }}
                    className="w-full bg-editor-surface border border-amber-500/45 rounded-lg px-2.5 py-2 text-xs text-white font-medium"
                  >
                    {ASR_MODEL_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label} — {p.badge}
                      </option>
                    ))}
                    {!ASR_MODEL_PRESETS.some((p) => p.provider === asrProvider && p.model === asrModel) && (
                      <option value="__custom__">Custom: {asrProvider} / {asrModel}</option>
                    )}
                  </select>
                </div>

                {/* Provider + Custom Model ID */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-gray-400 mb-1">ASR Provider</label>
                    <select
                      value={asrProvider}
                      onChange={(e) => {
                        const p = e.target.value as ASRProvider;
                        const nextModel = p === 'openrouter' ? 'google/gemini-3.5-transcribe' : 'gemini-2.5-flash-lite';
                        setAsrProvider(p);
                        setAsrModel(nextModel);
                        updateASR({ provider: p, model: nextModel });
                        setSaveMsg(`ASR provider set to ${p} (${nextModel}).`);
                      }}
                      className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white"
                    >
                      <option value="openrouter">OpenRouter (Gemini Transcribe / Scribe / Voxtral / Grok / Whisper)</option>
                      <option value="gemini">Google Gemini API (Direct)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] text-gray-400 mb-1">ASR Model ID</label>
                    <input
                      type="text"
                      value={asrModel}
                      onChange={(e) => {
                        setAsrModel(e.target.value);
                        updateASR({ provider: asrProvider as ASRProvider, model: e.target.value });
                      }}
                      placeholder="google/gemini-3.5-transcribe"
                      className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                    />
                  </div>
                </div>

                {/* Microphone Device Selector + Sensitivity Boost */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-white/10">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs text-gray-300">Microphone Device</label>
                      <button
                        type="button"
                        onClick={() => refreshMicDevices(true)}
                        disabled={loadingMics}
                        className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200"
                        title="Detect & load microphone names"
                      >
                        <RefreshCw size={11} className={loadingMics ? 'animate-spin' : ''} />
                        <span>Refresh Mics</span>
                      </button>
                    </div>
                    <select
                      value={asrDeviceId}
                      onChange={(e) => {
                        const devId = e.target.value;
                        setAsrDeviceId(devId);
                        updateASR({ deviceId: devId });
                        if (micMonitoring) {
                          stopMicTester();
                        }
                        setSaveMsg('Microphone device updated.');
                      }}
                      className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white"
                    >
                      <option value="">System Default Microphone</option>
                      {micDevices.map((d) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-xs text-gray-300 mb-1">
                      <span>Mic Sensitivity / Gain Boost</span>
                      <span className="font-mono text-amber-300 font-semibold">
                        {Math.round(asrSensitivity * 100)}% ({asrSensitivity.toFixed(1)}×)
                      </span>
                    </div>
                    <input
                      type="range"
                      min={50}
                      max={500}
                      step={10}
                      value={Math.round(asrSensitivity * 100)}
                      onChange={(e) => {
                        const nextGain = Number(e.target.value) / 100;
                        setAsrSensitivity(nextGain);
                        updateASR({ sensitivity: nextGain });
                        micMonitorRef.current?.setSensitivity(nextGain);
                      }}
                      className="w-full accent-amber-400"
                    />
                    <div className="flex justify-between text-[10px] text-gray-500 mt-0.5">
                      <span>0.5× (Quiet)</span>
                      <span>1.8× (Default)</span>
                      <span>5.0× (Max Boost)</span>
                    </div>
                  </div>
                </div>

                {/* Live Microphone Level Meter & End-to-End ASR Tester */}
                <div className="p-2.5 rounded-lg bg-black/35 border border-white/10 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-amber-100">
                      Live Microphone &amp; ASR Test
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={async () => {
                          setMicTestError(null);
                          if (micMonitoring && !micTestRecording) {
                            stopMicTester();
                            return;
                          }
                          stopMicTester();
                          try {
                            setMicPeak(0);
                            const handle = await openEnhancedMicStream({
                              deviceId: asrDeviceId,
                              sensitivity: asrSensitivity,
                              onLevel: (lvl) => {
                                setMicLevel(lvl);
                                setMicPeak((prev) => Math.max(prev, lvl));
                              },
                            });
                            micMonitorRef.current = handle;
                            setMicMonitoring(true);
                            refreshMicDevices(false);
                          } catch (err) {
                            setMicTestError(err instanceof Error ? err.message : 'Could not access microphone.');
                          }
                        }}
                        disabled={micTestRecording || micTestTranscribing}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${
                          micMonitoring && !micTestRecording
                            ? 'bg-emerald-600/80 border-emerald-400/50 text-white'
                            : 'bg-white/10 hover:bg-white/15 border-white/15 text-gray-200'
                        }`}
                      >
                        {micMonitoring && !micTestRecording ? <MicOff size={12} /> : <Mic size={12} />}
                        <span>{micMonitoring && !micTestRecording ? 'Stop Monitor' : 'Monitor Mic'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={micTestTranscribing}
                        onClick={async () => {
                          setMicTestError(null);
                          if (micTestRecording) {
                            if (micTestRecorderRef.current && micTestRecorderRef.current.state !== 'inactive') {
                              micTestRecorderRef.current.stop();
                            }
                            setMicTestRecording(false);
                            return;
                          }

                          stopMicTester();
                          setMicTestTranscript(null);
                          setMicTestMeta(null);
                          setMicPeak(0);

                          try {
                            const handle = await openEnhancedMicStream({
                              deviceId: asrDeviceId,
                              sensitivity: asrSensitivity,
                              onLevel: (lvl) => {
                                setMicLevel(lvl);
                                setMicPeak((prev) => Math.max(prev, lvl));
                              },
                            });
                            micMonitorRef.current = handle;
                            setMicMonitoring(true);
                            refreshMicDevices(false);

                            const mimeType = pickSupportedAudioMime();
                            const recorder = mimeType
                              ? new MediaRecorder(handle.processedStream, { mimeType })
                              : new MediaRecorder(handle.processedStream);
                            micTestRecorderRef.current = recorder;
                            micTestChunksRef.current = [];

                            recorder.ondataavailable = (ev) => {
                              if (ev.data && ev.data.size > 0) micTestChunksRef.current.push(ev.data);
                            };

                            recorder.onstop = async () => {
                              const finalMime = recorder.mimeType || mimeType || 'audio/webm';
                              const blob = new Blob(micTestChunksRef.current, { type: finalMime });
                              handle.cleanup();
                              micMonitorRef.current = null;
                              setMicMonitoring(false);
                              setMicLevel(0);

                              if (micTestAudioUrl) URL.revokeObjectURL(micTestAudioUrl);
                              const previewUrl = URL.createObjectURL(blob);
                              setMicTestAudioUrl(previewUrl);

                              if (blob.size < 200) {
                                setMicTestError('Recording was empty — try increasing Mic Sensitivity or switching mic.');
                                return;
                              }

                              setMicTestTranscribing(true);
                              try {
                                const res = await transcribeAudioBlob(blob, finalMime);
                                if (res.error) {
                                  setMicTestError(res.error);
                                } else if (res.noSpeech || !res.transcript) {
                                  setMicTestError(
                                    `No speech detected (${res.model || asrModel}, ${res.durationMs || 0}ms). Try raising Mic Sensitivity or switching microphones.`
                                  );
                                } else {
                                  setMicTestTranscript(res.transcript);
                                  setMicTestMeta(
                                    `${res.model || asrModel} · ${res.durationMs || 0}ms · ${(blob.size / 1024).toFixed(1)}KB`
                                  );
                                }
                              } finally {
                                setMicTestTranscribing(false);
                              }
                            };

                            recorder.start(300);
                            setMicTestRecording(true);
                          } catch (err) {
                            stopMicTester();
                            setMicTestError(err instanceof Error ? err.message : 'Microphone test failed.');
                          }
                        }}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${
                          micTestRecording
                            ? 'bg-red-600/85 border-red-400 text-white animate-pulse'
                            : 'bg-amber-600/80 hover:bg-amber-500 border-amber-400/50 text-white'
                        }`}
                      >
                        {micTestTranscribing ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : micTestRecording ? (
                          <Square size={11} />
                        ) : (
                          <Mic size={12} />
                        )}
                        <span>
                          {micTestTranscribing
                            ? 'Transcribing...'
                            : micTestRecording
                              ? 'Stop & Transcribe'
                              : 'Test Record & Transcribe'}
                        </span>
                      </button>

                      {micTestAudioUrl && !micTestRecording && (
                        <button
                          type="button"
                          onClick={() => {
                            if (micTestPlaybackRef.current) {
                              micTestPlaybackRef.current.pause();
                            }
                            const a = new Audio(micTestAudioUrl);
                            micTestPlaybackRef.current = a;
                            a.play().catch(() => {});
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/10 hover:bg-white/15 border border-white/15 text-[11px] text-gray-200"
                          title="Play back your recorded microphone audio"
                        >
                          <Play size={11} />
                          <span>Hear Mic</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Live Level Meter Bar */}
                  <div className="space-y-1">
                    <div className="h-2.5 w-full rounded-full bg-black/60 border border-white/10 overflow-hidden">
                      <div
                        className={`h-full transition-all duration-75 rounded-full ${
                          micLevel > 85 ? 'bg-red-500' : micLevel > 45 ? 'bg-amber-400' : 'bg-emerald-400'
                        }`}
                        style={{ width: `${Math.max(micMonitoring ? 3 : 0, micLevel)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-gray-400">
                      <span>
                        {micMonitoring
                          ? `Input level: ${micLevel}% (Peak: ${micPeak}%)`
                          : 'Tap "Monitor Mic" or "Test Record & Transcribe" to check your mic level'}
                      </span>
                      {micMonitoring && micPeak < 12 && (
                        <span className="text-amber-300">Low signal — raise sensitivity or switch mic</span>
                      )}
                    </div>
                  </div>

                  {micTestError && (
                    <div className="px-2.5 py-1.5 rounded bg-red-500/15 border border-red-500/35 text-red-200 text-xs">
                      {micTestError}
                    </div>
                  )}

                  {micTestTranscript && (
                    <div className="px-2.5 py-2 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-100 text-xs space-y-1">
                      <div className="font-medium">&ldquo;{micTestTranscript}&rdquo;</div>
                      {micTestMeta && <div className="text-[10px] text-emerald-300/75 font-mono">{micTestMeta}</div>}
                    </div>
                  )}
                </div>

                {/* Optional Custom ASR API Key */}
                <div>
                  <label className="block text-[11px] text-gray-400 mb-1">
                    Custom {asrProvider === 'openrouter' ? 'OpenRouter' : 'Gemini'} Key for ASR{' '}
                    <span className="text-gray-500">(optional — leave blank for server default)</span>
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      type="password"
                      value={asrApiKeyInput}
                      onChange={(e) => {
                        setAsrApiKeyInput(e.target.value);
                        updateASR({ apiKey: e.target.value.trim() });
                      }}
                      placeholder={asrProvider === 'openrouter' ? 'sk-or-v1-... (uses default if blank)' : 'AIza... (uses default if blank)'}
                      className="flex-1 bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                    />
                    {asrApiKeyInput && (
                      <button
                        type="button"
                        onClick={() => {
                          setAsrApiKeyInput('');
                          updateASR({ apiKey: '' });
                          setSaveMsg('Cleared custom ASR key — using server default.');
                        }}
                        className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] text-gray-300"
                        title="Use server default key"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>
              </section>

            {/* 4. Optional API Keys (Admin) */}
            {isAdmin && (
              <section className="space-y-2.5 bg-editor-bg/60 border border-editor-border rounded-xl p-3.5">
                <div className="flex items-center gap-2">
                  <KeyRound size={15} className="text-gray-400" />
                  <h3 className="text-xs font-semibold text-gray-200 uppercase tracking-wide">
                    API Keys (Encrypted on Server — leave blank to keep current)
                  </h3>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">
                      OpenRouter Key {config?.hasOpenRouterKey ? '(Configured ✓)' : '(Not set)'}
                    </label>
                    <input
                      type="password"
                      value={openrouterKeyInput}
                      onChange={(e) => setOpenrouterKeyInput(e.target.value)}
                      placeholder="sk-or-v1-..."
                      className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">
                      Google Gemini Key {config?.hasGeminiKey ? '(Configured ✓)' : '(Optional)'}
                    </label>
                    <input
                      type="password"
                      value={geminiKeyInput}
                      onChange={(e) => setGeminiKeyInput(e.target.value)}
                      placeholder="AIza..."
                      className="w-full bg-editor-surface border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                    />
                  </div>
                </div>
              </section>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-xs sm:text-sm"
              >
                Close
              </button>
              <button
                onClick={handleSave}
                disabled={saving}
                className="px-5 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs sm:text-sm font-semibold flex items-center gap-1.5"
              >
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                Save Settings
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
