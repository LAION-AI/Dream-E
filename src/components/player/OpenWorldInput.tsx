/**
 * =============================================================================
 * OPEN WORLD INPUT — Free-form player action input
 * =============================================================================
 *
 * Text box displayed below the dialog/choice area in Open World mode.
 * The player types what they want to do, and the AI generates a continuation.
 *
 * Features:
 *   - Text input with Send button
 *   - Mic button for voice input (ASR via Gemini multimodal)
 *   - Notes button to edit project notes in-game
 *
 * =============================================================================
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Send, Loader2, Mic, MicOff, StickyNote, ImagePlus, X, Zap } from 'lucide-react';
import { useImageGenStore } from '@/stores/useImageGenStore';
import { useProjectStore } from '@/stores/useProjectStore';
import { Modal } from '@components/common';
import {
  transcribeAudioBlob,
  pickSupportedAudioMime,
  openEnhancedMicStream,
  type EnhancedMicHandle,
} from '@/services/asrService';

// =============================================================================
// TYPES
// =============================================================================

interface OpenWorldInputProps {
  onSubmit: (action: string, attachedImages?: Array<{ base64: string; label: string }>) => void;
  onQuickSubmit?: (action: string) => void;
  disabled: boolean;
  quickGenerating?: boolean;
  placeholder?: string;
}

/** Recording states for the mic button */
type RecordingState = 'idle' | 'recording' | 'transcribing';

// =============================================================================
// COMPONENT
// =============================================================================

export default function OpenWorldInput({
  onSubmit,
  onQuickSubmit,
  disabled,
  quickGenerating = false,
  placeholder,
}: OpenWorldInputProps) {
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // ── Image upload state ──
  const [attachedImages, setAttachedImages] = useState<Array<{ base64: string; label: string }>>([]);
  const imageInputRef = useRef<HTMLInputElement>(null);

  // ── Mic / ASR state ──
  const [recordingState, setRecordingState] = useState<RecordingState>('idle');
  const [asrError, setAsrError] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const micHandleRef = useRef<EnhancedMicHandle | null>(null);

  // ── Notes modal state ──
  const [showNotes, setShowNotes] = useState(false);
  const notes = useProjectStore((s) => s.currentProject?.notes || '');
  const updateNotes = useProjectStore((s) => s.updateNotes);

  // Auto-focus only on desktop (prevents mobile soft keyboard from popping up uninvited)
  useEffect(() => {
    if (!disabled && !quickGenerating && inputRef.current && window.innerWidth >= 1024) {
      inputRef.current.focus();
    }
  }, [disabled, quickGenerating]);

  const busy = disabled || quickGenerating;

  const handleSubmit = () => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    onSubmit(trimmed, attachedImages.length > 0 ? attachedImages : undefined);
    setText('');
    setAttachedImages([]);
  };

  const handleQuickSubmit = () => {
    const trimmed = text.trim();
    if (!trimmed || busy || !onQuickSubmit) return;
    onQuickSubmit(trimmed);
    setText('');
    setAttachedImages([]);
  };

  /**
   * Handle image file upload — converts each selected image to base64 data URL
   * and adds it to the attachedImages state for inclusion in the AI request.
   */
  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;

    Array.from(files).forEach((file) => {
      if (!file.type.startsWith('image/')) return;
      const reader = new FileReader();
      reader.onloadend = () => {
        const base64 = reader.result as string;
        setAttachedImages(prev => [...prev, {
          base64,
          label: file.name.replace(/\.[^.]+$/, '') // filename without extension
        }]);
      };
      reader.readAsDataURL(file);
    });

    // Reset input so same file can be re-selected
    if (imageInputRef.current) imageInputRef.current.value = '';
  };

  /**
   * Remove an attached image by index.
   */
  const removeImage = (index: number) => {
    setAttachedImages(prev => prev.filter((_, i) => i !== index));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  // ── Voice Input (ASR) ─────────────────────────────────────────

  /**
   * Start recording audio from the microphone.
   * Uses MediaRecorder API with webm/opus codec.
   * Respects the selected device ID from ASR settings.
   */
  const startRecording = useCallback(async () => {
    try {
      setAsrError(null);
      const mic = await openEnhancedMicStream();
      micHandleRef.current = mic;

      const mimeType = pickSupportedAudioMime();
      const recorder = mimeType
        ? new MediaRecorder(mic.processedStream, { mimeType })
        : new MediaRecorder(mic.processedStream);
      mediaRecorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      recorder.onstop = () => {
        micHandleRef.current?.cleanup();
        micHandleRef.current = null;
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || mimeType });
        if (blob.size < 100) {
          console.warn('[ASR] Recording too short or empty, skipping transcription');
          setRecordingState('idle');
          return;
        }
        transcribeAudio(blob, recorder.mimeType || mimeType);
      };

      recorder.start(400);
      setRecordingState('recording');
    } catch (err) {
      micHandleRef.current?.cleanup();
      micHandleRef.current = null;
      console.error('[ASR] Failed to start recording:', err);
      setAsrError('Microphone unavailable or permission denied.');
      setRecordingState('idle');
    }
  }, []);

  /**
   * Stop recording and trigger transcription.
   */
  const stopRecording = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    } else if (micHandleRef.current) {
      micHandleRef.current.cleanup();
      micHandleRef.current = null;
    }
    setRecordingState('transcribing');
  }, []);

  /**
   * Send recorded audio to the authenticated server endpoint (`/api/v2/ai/transcribe-audio`).
   */
  const transcribeAudio = async (blob: Blob, mimeType: string) => {
    try {
      console.log(`[ASR] Transcribing ${(blob.size / 1024).toFixed(1)}KB audio (${mimeType})...`);
      const result = await transcribeAudioBlob(blob, mimeType);
      if (result.error) {
        console.error('[ASR] Transcription error:', result.error);
        setAsrError(result.error);
      } else if (result.noSpeech) {
        console.log('[ASR] No speech detected');
      } else if (result.transcript) {
        console.log(`[ASR] Transcribed: "${result.transcript.slice(0, 80)}..."`);
        setAsrError(null);
        setText((prev) => {
          const separator = prev.trim() ? ' ' : '';
          return prev + separator + result.transcript;
        });
      }
    } catch (err) {
      console.error('[ASR] Transcription request failed:', err);
      setAsrError('Transcription request failed.');
    } finally {
      setRecordingState('idle');
    }
  };

  /**
   * Toggle recording on/off.
   */
  const handleMicClick = () => {
    if (disabled) return;
    if (recordingState === 'recording') {
      stopRecording();
    } else if (recordingState === 'idle') {
      startRecording();
    }
    // If 'transcribing', do nothing (wait for result)
  };

  // Cleanup recording on unmount
  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      if (micHandleRef.current) {
        micHandleRef.current.cleanup();
        micHandleRef.current = null;
      }
    };
  }, []);

  // ── Render ─────────────────────────────────────────────────────

  return (
    <div className="relative">
      {/* Hidden file input for image upload */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleImageUpload}
      />

      <div className="bg-black/40 backdrop-blur-sm rounded-lg border border-white/10 p-2">
        {/* Image preview row — shown above the input area when images are attached */}
        {attachedImages.length > 0 && (
          <div className="flex gap-2 px-2 pt-1 pb-2 flex-wrap">
            {attachedImages.map((img, i) => (
              <div key={i} className="relative group">
                <img
                  src={img.base64}
                  alt={img.label}
                  className="w-12 h-12 rounded-md object-cover border border-white/20"
                />
                <button
                  onClick={() => removeImage(i)}
                  className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                >
                  <X size={10} className="text-white" />
                </button>
                <span className="absolute bottom-0 left-0 right-0 text-[8px] text-white bg-black/60 text-center truncate rounded-b-md">
                  {img.label}
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={disabled}
            placeholder={placeholder || 'What do you want to do? (Shift+Enter for new line)'}
            className={`flex-1 bg-transparent text-white/90 text-sm placeholder-white/35 resize-none outline-none min-h-[38px] max-h-[120px] py-2 px-2 leading-snug ${text.length > 0 ? 'overflow-y-auto' : 'overflow-y-hidden'}`}
            rows={1}
            style={{
              height: '38px',
              minHeight: '38px',
            }}
            onInput={(e) => {
              const target = e.target as HTMLTextAreaElement;
              target.style.height = 'auto';
              target.style.height = Math.min(target.scrollHeight, 120) + 'px';
            }}
          />

          {/* Action buttons container */}
          <div className="flex items-center gap-1 flex-shrink-0">
            {/* Image upload button */}
            <button
              onClick={() => imageInputRef.current?.click()}
              disabled={disabled}
              className={`
                p-2 rounded-lg transition-all
                ${disabled
                  ? 'text-white/20 cursor-not-allowed'
                  : attachedImages.length > 0
                    ? 'text-green-400 hover:text-green-300 hover:bg-white/5'
                    : 'text-white/40 hover:text-white/70 hover:bg-white/5'
                }
              `}
              title="Attach reference images"
            >
              <ImagePlus size={18} />
            </button>

            {/* Notes button */}
            <button
              onClick={() => setShowNotes(true)}
              disabled={disabled}
              className={`
                p-2 rounded-lg transition-all
                ${disabled
                  ? 'text-white/20 cursor-not-allowed'
                  : 'text-white/40 hover:text-white/70 hover:bg-white/5'
                }
              `}
              title="Project Notes"
            >
              <StickyNote size={18} />
            </button>

          {/* Mic button */}
          <button
            onClick={handleMicClick}
            disabled={disabled || recordingState === 'transcribing'}
            className={`
              p-2 rounded-lg transition-all
              ${recordingState === 'recording'
                ? 'text-red-400 bg-red-500/20 animate-pulse shadow-lg shadow-red-500/20'
                : recordingState === 'transcribing'
                  ? 'text-amber-400 cursor-wait'
                  : disabled
                    ? 'text-white/20 cursor-not-allowed'
                    : 'text-white/40 hover:text-white/70 hover:bg-white/5'
              }
            `}
            title={
              recordingState === 'recording'
                ? 'Stop recording'
                : recordingState === 'transcribing'
                  ? 'Transcribing...'
                  : 'Voice input'
            }
          >
            {recordingState === 'transcribing' ? (
              <Loader2 size={18} className="animate-spin" />
            ) : recordingState === 'recording' ? (
              <MicOff size={18} />
            ) : (
              <Mic size={18} />
            )}
          </button>

          {/* Quick Mode button (in-scene fast reply — no new scene or image!) */}
          {onQuickSubmit && (
            <button
              onClick={handleQuickSubmit}
              disabled={busy || !text.trim()}
              className={`
                p-2 rounded-lg transition-all
                ${quickGenerating
                  ? 'text-amber-300 bg-amber-500/25 animate-pulse cursor-wait'
                  : busy
                    ? 'text-white/20 cursor-not-allowed'
                    : text.trim()
                      ? 'text-amber-100 bg-amber-500/85 hover:bg-amber-400/90 shadow-lg shadow-amber-500/25'
                      : 'text-amber-300/60 hover:text-amber-200 hover:bg-amber-500/10'
                }
              `}
              title="Quick Reply (stay in this scene — fast NPC/narrator response + voice, no new image)"
            >
              {quickGenerating ? (
                <Loader2 size={18} className="animate-spin" />
              ) : (
                <Zap size={18} />
              )}
            </button>
          )}

          {/* Send button (full new scene + new image) */}
          <button
            onClick={handleSubmit}
            disabled={busy || !text.trim()}
            className={`
              p-2 rounded-lg transition-all
              ${busy
                ? 'text-white/20 cursor-not-allowed'
                : text.trim()
                  ? 'text-white bg-purple-600/80 hover:bg-purple-500/80 shadow-lg shadow-purple-500/20'
                  : 'text-white/30 hover:text-white/50'
              }
            `}
            title="New Scene (Enter — full continuation + new scene image)"
          >
            {disabled ? (
              <Loader2 size={18} className="animate-spin" />
            ) : (
              <Send size={18} />
            )}
          </button>
        </div>
        </div>
      </div>

      {/* Recording indicator bar */}
      {recordingState === 'recording' && (
        <div className="absolute -top-1 left-0 right-0 h-0.5 bg-gradient-to-r from-red-500 via-red-400 to-red-500 rounded-full animate-pulse" />
      )}

      {asrError && (
        <p className="text-[11px] text-red-400 mt-1 text-center">{asrError}</p>
      )}
      <p className="text-[10px] text-white/35 mt-1 text-center">
        {quickGenerating
          ? '⚡ Generating quick in-scene reply...'
          : onQuickSubmit
            ? '⚡ Quick reply (same scene) · ➤ New scene & image · 🎤 Voice'
            : 'Open World Mode — type, paste a scenario, or tap the mic to speak'}
      </p>

      {/* ── Notes Modal ── */}
      <Modal isOpen={showNotes} onClose={() => setShowNotes(false)} title="Project Notes" size="lg">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p style={{ fontSize: '0.82em', color: '#8b8fa4' }}>
            Notes are included in the AI context for every scene generation.
            Add world-building details, character backstories, or gameplay instructions.
          </p>
          <textarea
            value={notes}
            onChange={(e) => updateNotes(e.target.value)}
            placeholder="Add notes, instructions, world-building details..."
            style={{
              width: '100%',
              minHeight: 300,
              padding: '12px 14px',
              borderRadius: 8,
              border: '1px solid #2d3148',
              background: '#0f1117',
              color: '#e2e4ea',
              fontSize: '0.92em',
              fontFamily: "'Cascadia Code', 'Fira Code', monospace",
              lineHeight: '1.6',
              outline: 'none',
              resize: 'vertical',
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              onClick={() => setShowNotes(false)}
              style={{
                padding: '8px 20px',
                borderRadius: 8,
                border: 'none',
                background: '#6c8aff',
                color: '#fff',
                fontWeight: 600,
                fontSize: '0.9em',
                cursor: 'pointer',
              }}
            >
              Done
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
