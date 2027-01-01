/**
 * =============================================================================
 * REFERENCE IMAGE APPROVAL OVERLAY — Portrait & Character Style Sheet Review
 * =============================================================================
 *
 * Interactive modal overlay shown when new entity reference portraits are
 * proposed (Player Character, NPCs, Locations, Objects), or opened manually.
 *
 * Capabilities:
 *   - Approve proposed portrait (and for characters, immediately generate a
 *     multi-angle Character Reference Style Sheet / Model Sheet turnaround!)
 *   - Request iterative changes via text input OR ASR microphone dictation
 *   - Upload a custom reference image from disk (and still generate a Style
 *     Sheet from the uploaded portrait!)
 *   - Remove an existing reference image
 *   - Step smoothly through a queue of pending entities (1 of N)
 *
 * =============================================================================
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Check,
  Sparkles,
  Upload,
  Trash2,
  Mic,
  MicOff,
  Loader2,
  X,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Layers,
  User,
  MapPin,
  Package,
  Lightbulb,
  Volume2,
} from 'lucide-react';
import { authFetch } from '@services/authService';
import {
  transcribeAudioBlob,
  pickSupportedAudioMime,
  openEnhancedMicStream,
  type EnhancedMicHandle,
} from '@/services/asrService';
import { useImageGenStore } from '@/stores/useImageGenStore';
import { useProjectStore } from '@stores/useProjectStore';
import { GEMINI_VOICE_CATALOG, DEFAULT_NARRATOR_VOICE, pickVoiceForCharacter } from '@/utils/geminiVoices';
import { previewGeminiVoice } from '@/services/ttsService';
import { getBlobUrl, blobUrlToBase64 } from '@/utils/blobCache';
import { ensureAssetBlobUrl } from '@/db/projectsDB';
import type { EntityCategory } from '@/types';

export interface ReferenceProposalItem {
  entityId: string;
  entityName: string;
  category: EntityCategory;
  isPlayerCharacter?: boolean;
  description: string;
  prompt: string;
  imageDataUrl?: string;
  styleSheetDataUrl?: string;
  stage?: 'portrait' | 'stylesheet';
}

interface ReferenceApprovalOverlayProps {
  isOpen: boolean;
  items: ReferenceProposalItem[];
  onClose: () => void;
  onApprovePortrait: (entityId: string, imageDataUrl: string) => void;
  onApproveStyleSheet: (entityId: string, styleSheetDataUrl: string) => void;
  onRemoveImage: (entityId: string, stage: 'portrait' | 'stylesheet') => void;
  onItemFinished: (entityId: string) => void;
}

export default function ReferenceApprovalOverlay({
  isOpen,
  items,
  onClose,
  onApprovePortrait,
  onApproveStyleSheet,
  onRemoveImage,
  onItemFinished,
}: ReferenceApprovalOverlayProps) {
  const [index, setIndex] = useState(0);
  const [stage, setStage] = useState<'portrait' | 'stylesheet'>('portrait');
  const [currentImage, setCurrentImage] = useState<string | undefined>(undefined);
  const [approvedPortrait, setApprovedPortrait] = useState<string | undefined>(undefined);
  const [feedback, setFeedback] = useState('');
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // ASR recording state
  const [recState, setRecState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const safeIndex = Math.min(index, Math.max(0, items.length - 1));
  const item = items[safeIndex];

  // Sync local state when switching items (and lazily hydrate `asset:<id>` refs on demand!)
  useEffect(() => {
    if (!item) return;
    let cancelled = false;
    const initStage = item.stage || 'portrait';
    setStage(initStage);
    setFeedback('');
    setErrorMsg(null);
    setBusyMessage(null);

    const rawPortrait = item.imageDataUrl;
    const rawTarget = initStage === 'stylesheet' ? item.styleSheetDataUrl : item.imageDataUrl;

    if (rawPortrait?.startsWith('asset:')) {
      ensureAssetBlobUrl(rawPortrait).then((u) => { if (!cancelled) setApprovedPortrait(u || undefined); });
    } else {
      setApprovedPortrait(rawPortrait);
    }

    if (rawTarget?.startsWith('asset:')) {
      setCurrentImage(undefined);
      ensureAssetBlobUrl(rawTarget).then((u) => { if (!cancelled) setCurrentImage(u || undefined); });
    } else {
      setCurrentImage(rawTarget);
    }
    return () => { cancelled = true; };
  }, [item?.entityId, item?.imageDataUrl, item?.styleSheetDataUrl, item?.stage]);

  // Cleanup mic on unmount/close
  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const resolveDataUrl = async (url?: string): Promise<string | undefined> => {
    if (!url) return undefined;
    if (url.startsWith('data:image/')) return url;
    if (url.startsWith('asset:')) {
      const bUrl = await ensureAssetBlobUrl(url);
      if (bUrl) return (await blobUrlToBase64(bUrl)) || undefined;
      return undefined;
    }
    if (url.startsWith('blob:')) return (await blobUrlToBase64(url)) || undefined;
    return undefined;
  };

  /**
   * Generate or regenerate portrait / style sheet using Nano Banana 3 (or configured provider).
   */
  const runGeneration = useCallback(async (
    targetStage: 'portrait' | 'stylesheet',
    changeRequest?: string,
    anchorPortrait?: string
  ) => {
    if (!item) return;
    setBusyMessage(
      targetStage === 'stylesheet'
        ? `Generating 4-view Character Style Sheet for ${item.entityName}...`
        : changeRequest
          ? `Applying changes for ${item.entityName}...`
          : `Generating reference image for ${item.entityName}...`
    );
    setErrorMsg(null);

    try {
      const styleTag = useImageGenStore.getState().defaultImageStyle?.trim();
      const basePrompt = item.prompt || `${item.entityName}: ${item.description.slice(0, 400)}`;
      const editedPrompt = changeRequest?.trim()
        ? `${basePrompt}. IMPORTANT USER REVISION: ${changeRequest.trim()}`
        : basePrompt;
      const finalPrompt = styleTag ? `${editedPrompt}. Style: ${styleTag}` : editedPrompt;

      const referenceImages: Array<{ dataUrl: string; label: string }> = [];
      if (targetStage === 'stylesheet') {
        const portraitData = await resolveDataUrl(anchorPortrait || approvedPortrait || currentImage);
        if (portraitData) {
          referenceImages.push({
            dataUrl: portraitData,
            label: `Approved Character Portrait Reference: ${item.entityName}`,
          });
        }
      } else if (changeRequest?.trim() && currentImage) {
        const curData = await resolveDataUrl(currentImage);
        if (curData) {
          referenceImages.push({
            dataUrl: curData,
            label: `Previous Draft to Revise: ${item.entityName}`,
          });
        }
      }

      const mode = targetStage === 'stylesheet'
        ? 'stylesheet'
        : item.category === 'character'
          ? 'portrait'
          : 'scene';

      const imgStore = useImageGenStore.getState();
      const res = await authFetch('/api/v2/ai/generate-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: finalPrompt,
          width: targetStage === 'stylesheet' ? 1280 : item.category === 'character' ? 768 : 1024,
          height: targetStage === 'stylesheet' ? 720 : item.category === 'character' ? 1024 : 768,
          mode,
          referenceImages,
          providerOverride: imgStore.provider || undefined,
          modelOverride: imgStore.provider === 'gemini' ? (imgStore.geminiImageModel || imgStore.model || undefined) : (imgStore.model || undefined),
        }),
      });

      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok || !data.dataUrl) {
        throw new Error(data.error || 'Image generation failed');
      }

      setCurrentImage(data.dataUrl);
      if (targetStage === 'portrait') {
        setApprovedPortrait(data.dataUrl);
      }
      setFeedback('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Generation failed');
    } finally {
      setBusyMessage(null);
    }
  }, [item, approvedPortrait, currentImage]);

  /**
   * Handle Approve button.
   */
  const handleApprove = async (generateSheetNext = false) => {
    if (!item || !currentImage) return;

    if (stage === 'portrait') {
      onApprovePortrait(item.entityId, currentImage);
      setApprovedPortrait(currentImage);

      if (generateSheetNext && item.category === 'character') {
        setStage('stylesheet');
        await runGeneration('stylesheet', undefined, currentImage);
        return;
      }

      onItemFinished(item.entityId);
      if (items.length <= 1) onClose();
    } else {
      onApproveStyleSheet(item.entityId, currentImage);
      onItemFinished(item.entityId);
      if (items.length <= 1) onClose();
    }
  };

  /**
   * Handle custom image upload from device.
   */
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !item) return;
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = String(reader.result || '');
      if (dataUrl.startsWith('data:image/')) {
        setCurrentImage(dataUrl);
        if (stage === 'portrait') {
          setApprovedPortrait(dataUrl);
          onApprovePortrait(item.entityId, dataUrl);
        } else {
          onApproveStyleSheet(item.entityId, dataUrl);
        }
        setErrorMsg(null);
      }
    };
    reader.readAsDataURL(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  /**
   * Handle Remove current image.
   */
  const handleRemove = () => {
    if (!item) return;
    setCurrentImage(undefined);
    if (stage === 'portrait') setApprovedPortrait(undefined);
    onRemoveImage(item.entityId, stage);
  };

  /**
   * Voice dictation (ASR) for change requests.
   */
  const handleToggleMic = async () => {
    if (busyMessage || recState === 'transcribing') return;
    if (recState === 'recording') {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      setRecState('transcribing');
      return;
    }

    try {
      const mic: EnhancedMicHandle = await openEnhancedMicStream();
      streamRef.current = mic.rawStream;
      const mimeType = pickSupportedAudioMime();
      const recorder = mimeType
        ? new MediaRecorder(mic.processedStream, { mimeType })
        : new MediaRecorder(mic.processedStream);
      mediaRecorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        mic.cleanup();
        streamRef.current = null;
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || mimeType });
        const result = await transcribeAudioBlob(blob, recorder.mimeType || mimeType);
        if (result.error) {
          setErrorMsg(result.error);
        } else if (result.transcript) {
          setFeedback((prev) => (prev.trim() ? `${prev.trim()} ${result.transcript}` : result.transcript));
        }
        setRecState('idle');
      };
      recorder.start(400);
      setRecState('recording');
    } catch (err) {
      setErrorMsg('Microphone permission denied or unavailable.');
      setRecState('idle');
    }
  };

  if (!isOpen || !item) return null;

  const CategoryIcon = item.category === 'character'
    ? User
    : item.category === 'location'
      ? MapPin
      : item.category === 'object'
        ? Package
        : Lightbulb;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleFileUpload}
      />

      <div className="w-full max-w-2xl rounded-2xl bg-editor-surface border border-purple-500/30 shadow-2xl overflow-hidden flex flex-col max-h-[94vh]">
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-editor-border flex items-center justify-between gap-2 bg-editor-bg/60">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-purple-600/20 border border-purple-500/30 flex items-center justify-center flex-shrink-0">
              {stage === 'stylesheet'
                ? <Layers className="w-4 h-4 text-purple-300" />
                : <CategoryIcon className="w-4 h-4 text-purple-300" />}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm sm:text-base font-bold text-white truncate">
                  {item.entityName}
                </h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-purple-500/20 text-purple-300 border border-purple-400/20">
                  {stage === 'stylesheet'
                    ? 'Character Style Sheet'
                    : item.isPlayerCharacter
                      ? 'Player Character'
                      : item.category}
                </span>
              </div>
              <p className="text-[11px] text-editor-muted">
                {stage === 'stylesheet'
                  ? 'Multi-angle turnaround sheet (front, 3/4, side, back) for consistent body & outfit rendering'
                  : 'Approve this reference image, upload your own, or describe/dictate changes'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            {items.length > 1 && (
              <div className="flex items-center gap-1 bg-editor-bg rounded-lg px-1.5 py-1 border border-editor-border text-xs text-editor-muted">
                <button
                  onClick={() => setIndex((i) => (i - 1 + items.length) % items.length)}
                  className="p-0.5 hover:text-white"
                  title="Previous entity"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="px-1 font-mono">{safeIndex + 1}/{items.length}</span>
                <button
                  onClick={() => setIndex((i) => (i + 1) % items.length)}
                  className="p-0.5 hover:text-white"
                  title="Next entity"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-editor-muted hover:text-white hover:bg-white/10 transition-colors"
              title="Close (review later)"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Image Preview Area */}
        <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-4">
          <div className="relative rounded-xl bg-black/50 border border-white/10 overflow-hidden flex items-center justify-center min-h-[240px] sm:min-h-[320px]">
            {busyMessage ? (
              <div className="flex flex-col items-center gap-3 p-8 text-center">
                <Loader2 className="w-9 h-9 text-purple-400 animate-spin" />
                <p className="text-sm text-gray-200 font-medium">{busyMessage}</p>
                <p className="text-xs text-gray-400">Nano Banana 3 is rendering high-detail reference art...</p>
              </div>
            ) : currentImage ? (
              <img
                src={getBlobUrl(currentImage)}
                alt={`${item.entityName} reference`}
                className="w-full max-h-[42vh] object-contain"
              />
            ) : (
              <div className="flex flex-col items-center gap-3 p-8 text-center">
                <Sparkles className="w-8 h-8 text-purple-400/60" />
                <p className="text-sm text-gray-300">No image yet for {item.entityName}.</p>
                <div className="flex gap-2">
                  <button
                    onClick={() => runGeneration(stage)}
                    className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-medium flex items-center gap-1.5"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Generate Proposal
                  </button>
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs font-medium flex items-center gap-1.5"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Upload Own
                  </button>
                </div>
              </div>
            )}
          </div>

          {errorMsg && (
            <div className="p-2.5 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300 text-xs">
              {errorMsg}
            </div>
          )}

          {/* Per-Character Voice Setting (accessible right from Play Mode cast strip!) */}
          {item.category === 'character' && (() => {
            const proj = useProjectStore.getState().currentProject;
            const entity = proj?.entities?.find((e) => e.id === item.entityId);
            if (!entity) return null;
            const narrVoice = useImageGenStore.getState().tts.voice || DEFAULT_NARRATOR_VOICE;
            const autoVoice = pickVoiceForCharacter(
              { ...entity, ttsVoice: undefined },
              entity.name,
              narrVoice,
              proj?.entities || []
            );
            const currentVoice = entity.ttsVoice || '';
            const activeVoice = currentVoice || autoVoice;
            return (
              <div className="p-3 rounded-xl bg-emerald-950/25 border border-emerald-500/30 flex flex-col sm:flex-row sm:items-center gap-2">
                <div className="flex items-center gap-2 text-xs font-medium text-emerald-200 flex-shrink-0">
                  <Volume2 size={14} className="text-emerald-300" />
                  <span>Character Voice:</span>
                </div>
                <div className="flex items-center gap-2 flex-1 min-w-0">
                  <select
                    value={currentVoice}
                    onChange={(e) => {
                      const val = e.target.value || undefined;
                      useProjectStore.getState().updateEntity(item.entityId, { ttsVoice: val });
                      useProjectStore.getState().saveProject().catch(() => {});
                    }}
                    className="flex-1 min-w-0 bg-editor-bg border border-editor-border rounded-lg px-2.5 py-1.5 text-xs text-white"
                  >
                    <option value="">Auto (Age/Gender → {autoVoice})</option>
                    <optgroup label="Female Voices">
                      {GEMINI_VOICE_CATALOG.filter((v) => v.gender === 'female').map((v) => (
                        <option key={v.name} value={v.name}>{v.label}</option>
                      ))}
                    </optgroup>
                    <optgroup label="Male Voices">
                      {GEMINI_VOICE_CATALOG.filter((v) => v.gender === 'male').map((v) => (
                        <option key={v.name} value={v.name}>{v.label}</option>
                      ))}
                    </optgroup>
                  </select>
                  <button
                    type="button"
                    onClick={() => previewGeminiVoice(activeVoice, `Hi, I'm ${entity.name}.`).catch(() => {})}
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600/75 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1 flex-shrink-0"
                    title={`Test ${activeVoice} voice`}
                  >
                    <Volume2 size={13} />
                    <span>Test</span>
                  </button>
                </div>
              </div>
            );
          })()}

          {/* Request Changes / Dictate Bar */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-editor-muted">
              Want changes? Type or dictate instructions to refine this {stage === 'stylesheet' ? 'style sheet' : 'image'}:
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && feedback.trim() && !busyMessage) {
                    runGeneration(stage, feedback);
                  }
                }}
                disabled={!!busyMessage}
                placeholder='e.g. "shorter dark hair, athletic build, moody rain lighting..."'
                className="flex-1 bg-editor-bg border border-editor-border rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-purple-500"
              />
              <button
                onClick={handleToggleMic}
                disabled={!!busyMessage || recState === 'transcribing'}
                className={`p-2.5 rounded-lg border transition-colors ${
                  recState === 'recording'
                    ? 'bg-red-500/20 border-red-400 text-red-300 animate-pulse'
                    : recState === 'transcribing'
                      ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                      : 'bg-editor-bg border-editor-border text-gray-300 hover:border-purple-400 hover:text-white'
                }`}
                title={recState === 'recording' ? 'Stop dictating' : 'Dictate changes via microphone (ASR)'}
              >
                {recState === 'transcribing' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : recState === 'recording' ? (
                  <MicOff className="w-4 h-4" />
                ) : (
                  <Mic className="w-4 h-4" />
                )}
              </button>
              <button
                onClick={() => runGeneration(stage, feedback)}
                disabled={!!busyMessage}
                className="px-3.5 py-2.5 rounded-lg bg-indigo-600/80 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs sm:text-sm font-medium flex items-center gap-1.5 flex-shrink-0"
                title="Regenerate with your changes"
              >
                <RefreshCw className="w-4 h-4" />
                <span className="hidden sm:inline">{feedback.trim() ? 'Apply' : 'Retry'}</span>
              </button>
            </div>
          </div>

          {/* Utility row: Upload own / Remove */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={!!busyMessage}
                className="px-3 py-1.5 rounded-lg bg-editor-bg border border-editor-border hover:border-purple-400/60 text-xs text-gray-200 flex items-center gap-1.5 transition-colors"
              >
                <Upload className="w-3.5 h-3.5 text-purple-400" />
                Upload Own Image
              </button>
              {currentImage && (
                <button
                  onClick={handleRemove}
                  disabled={!!busyMessage}
                  className="px-3 py-1.5 rounded-lg bg-editor-bg border border-editor-border hover:border-red-500/60 text-xs text-gray-400 hover:text-red-300 flex items-center gap-1.5 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Remove
                </button>
              )}
            </div>

            {item.category === 'character' && stage === 'stylesheet' && (
              <button
                onClick={() => {
                  setStage('portrait');
                  setCurrentImage(approvedPortrait);
                }}
                className="text-xs text-purple-300 hover:text-purple-200 underline"
              >
                ← Back to Portrait
              </button>
            )}
          </div>
        </div>

        {/* Footer Approve Actions */}
        <div className="px-4 sm:px-5 py-3.5 border-t border-editor-border bg-editor-bg/70 flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2">
          <button
            onClick={() => {
              onItemFinished(item.entityId);
              if (items.length <= 1) onClose();
            }}
            disabled={!!busyMessage}
            className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-xs sm:text-sm font-medium transition-colors"
          >
            Skip for now
          </button>

          {stage === 'portrait' && item.category === 'character' ? (
            <>
              <button
                onClick={() => handleApprove(false)}
                disabled={!!busyMessage || !currentImage}
                className="px-4 py-2 rounded-lg bg-emerald-600/30 hover:bg-emerald-600/50 border border-emerald-500/40 disabled:opacity-40 text-emerald-200 text-xs sm:text-sm font-medium flex items-center justify-center gap-1.5 transition-colors"
              >
                <Check className="w-4 h-4" />
                Approve Portrait Only
              </button>
              <button
                onClick={() => handleApprove(true)}
                disabled={!!busyMessage || !currentImage}
                className="px-4 py-2 rounded-lg bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 disabled:opacity-40 text-white text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 shadow-lg shadow-purple-600/25 transition-all"
              >
                <Layers className="w-4 h-4" />
                Approve &amp; Generate Style Sheet
              </button>
            </>
          ) : (
            <button
              onClick={() => handleApprove(false)}
              disabled={!!busyMessage || !currentImage}
              className="px-5 py-2 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-40 text-white text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 shadow-lg shadow-emerald-600/25 transition-all"
            >
              <Check className="w-4 h-4" />
              {stage === 'stylesheet' ? 'Approve Style Sheet' : 'Approve Reference'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
