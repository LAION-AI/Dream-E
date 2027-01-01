/**
 * =============================================================================
 * STORYTELLER CHAT PANEL — "Ask the Storyteller"
 * =============================================================================
 *
 * Full-screen on mobile APK, sleek slide-in drawer on desktop.
 * Features:
 *   - Rich Markdown rendering (bold, italic, headings, lists, blockquotes, code)
 *   - Built-in ASR microphone voice input (same OpenRouter Gemini Flash Lite ASR)
 *   - Automatic Gemini Flash TTS read-aloud when TTS is enabled (plus per-message
 *     replay/stop speaker button)
 *
 * =============================================================================
 */

import React, { useEffect, useState, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, X, Send, Mic, MicOff, Loader2, Volume2, VolumeX, Sparkles, Trash2, Pencil, RotateCcw, Check } from 'lucide-react';
import {
  transcribeAudioBlob,
  pickSupportedAudioMime,
  openEnhancedMicStream,
  type EnhancedMicHandle,
} from '@/services/asrService';

// --- Types ---

export interface StorytellerMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  includedInSceneId?: string;
  appliedActions?: string[];
}

interface StorytellerChatPanelProps {
  messages: StorytellerMessage[];
  onSendMessage: (text: string) => void;
  onEditAndResubmit?: (messageIndex: number, newText: string) => void;
  onClose: () => void;
  isGenerating: boolean;
  streamingText: string;
  ttsEnabled?: boolean;
  ttsState?: 'idle' | 'loading' | 'playing' | 'disabled';
  onReadAloud?: (text: string) => void;
  onStopTTS?: () => void;
  includeInStory?: boolean;
  onToggleIncludeInStory?: () => void;
  onClearChat?: () => void;
}

// --- Rich Markdown Renderer (safe React nodes, handles streaming mid-token cleanly) ---

function renderInlineMarkdown(line: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex =
    /(\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|`[^`\n]+?`|\*(?!\s)[^*\n]+?(?<!\s)\*|_(?!\s)[^_\n]+?(?<!\s)_)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}_${idx++}`;
    if (token.startsWith('***') && token.endsWith('***') && token.length > 6) {
      nodes.push(
        <strong key={key} className="font-bold italic text-amber-50">
          {token.slice(3, -3)}
        </strong>
      );
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push(
        <strong key={key} className="font-bold text-amber-50">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      nodes.push(
        <code key={key} className="px-1.5 py-0.5 rounded bg-black/40 text-amber-200 font-mono text-xs">
          {token.slice(1, -1)}
        </code>
      );
    } else if (
      (token.startsWith('*') && token.endsWith('*')) ||
      (token.startsWith('_') && token.endsWith('_'))
    ) {
      nodes.push(
        <em key={key} className="italic text-amber-100/95">
          {token.slice(1, -1)}
        </em>
      );
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

function renderStorytellerMarkdown(rawText: string): React.ReactNode {
  const lines = rawText.split(/\r?\n/);
  const elements: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      elements.push(<div key={`sp_${i}`} className="h-2" />);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      elements.push(<hr key={`hr_${i}`} className="my-2 border-amber-500/20" />);
      i++;
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      elements.push(
        <div
          key={`h_${i}`}
          className={`font-bold text-amber-200 mt-2.5 mb-1 ${
            level <= 2 ? 'text-base' : 'text-sm uppercase tracking-wide'
          }`}
        >
          {renderInlineMarkdown(headingMatch[2], `h_${i}`)}
        </div>
      );
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteText = trimmed.replace(/^>\s*/, '');
      elements.push(
        <div
          key={`bq_${i}`}
          className="my-1.5 pl-3 py-1 border-l-2 border-amber-400/60 bg-amber-500/10 rounded-r-lg text-amber-100/90 italic"
        >
          {renderInlineMarkdown(quoteText, `bq_${i}`)}
        </div>
      );
      i++;
      continue;
    }

    // Unordered list block
    if (/^[-*•]\s+/.test(trimmed)) {
      const listItems: React.ReactNode[] = [];
      const startIdx = i;
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^[-*•]\s+/, '');
        listItems.push(
          <li key={`ul_${i}`} className="leading-relaxed">
            {renderInlineMarkdown(itemText, `ul_${i}`)}
          </li>
        );
        i++;
      }
      elements.push(
        <ul key={`ulg_${startIdx}`} className="list-disc pl-5 my-1.5 space-y-1">
          {listItems}
        </ul>
      );
      continue;
    }

    // Ordered list block
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const listItems: React.ReactNode[] = [];
      const startIdx = i;
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^\d+[.)]\s+/, '');
        listItems.push(
          <li key={`ol_${i}`} className="leading-relaxed">
            {renderInlineMarkdown(itemText, `ol_${i}`)}
          </li>
        );
        i++;
      }
      elements.push(
        <ol key={`olg_${startIdx}`} className="list-decimal pl-5 my-1.5 space-y-1">
          {listItems}
        </ol>
      );
      continue;
    }

    // Standard paragraph line
    elements.push(
      <p key={`p_${i}`} className="mb-1.5 last:mb-0 leading-relaxed">
        {renderInlineMarkdown(lines[i], `p_${i}`)}
      </p>
    );
    i++;
  }

  return elements;
}

function formatTime(ts: number): string {
  const now = Date.now();
  const diffSec = Math.floor((now - ts) / 1000);
  if (diffSec < 60) return 'just now';
  const date = new Date(ts);
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

// --- Component ---

export default function StorytellerChatPanel({
  messages,
  onSendMessage,
  onEditAndResubmit,
  onClose,
  isGenerating,
  streamingText,
  ttsEnabled = true,
  ttsState = 'idle',
  onReadAloud,
  onStopTTS,
  includeInStory = true,
  onToggleIncludeInStory,
  onClearChat,
}: StorytellerChatPanelProps) {
  const [visible, setVisible] = useState(false);
  const [inputText, setInputText] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState('');

  // Built-in ASR microphone state
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [asrError, setAsrError] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const micHandleRef = useRef<EnhancedMicHandle | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => setVisible(true));
    });
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingIndex !== null) {
          setEditingIndex(null);
          setEditDraft('');
        } else {
          handleClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  // Cancel any active inline edit if generation starts
  useEffect(() => {
    if (isGenerating && editingIndex !== null) {
      setEditingIndex(null);
      setEditDraft('');
    }
  }, [isGenerating, editingIndex]);

  // Clean up mic recorder on unmount
  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try { mediaRecorderRef.current.stop(); } catch {}
      }
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, streamingText]);

  const handleClose = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try { mediaRecorderRef.current.stop(); } catch {}
    }
    onStopTTS?.();
    onClose();
  }, [onClose, onStopTTS]);

  const handleSend = useCallback(() => {
    const text = inputText.trim();
    if (!text || isGenerating || isTranscribing) return;
    onStopTTS?.();
    onSendMessage(text);
    setInputText('');
    setAsrError(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }, [inputText, isGenerating, isTranscribing, onSendMessage, onStopTTS]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend]
  );

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInputText(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 140) + 'px';
  };

  /** Toggle voice recording (ASR) directly inside Ask the Storyteller */
  const handleToggleMic = useCallback(async () => {
    setAsrError(null);
    if (isRecording) {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      setIsRecording(false);
      return;
    }

    // Stop any playing narration so the mic doesn't record speaker echo!
    onStopTTS?.();

    try {
      const mic = await openEnhancedMicStream();
      micHandleRef.current = mic;
      const mimeType = pickSupportedAudioMime();
      const recorder = mimeType
        ? new MediaRecorder(mic.processedStream, { mimeType })
        : new MediaRecorder(mic.processedStream);
      audioChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        micHandleRef.current?.cleanup();
        micHandleRef.current = null;
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || mimeType || 'audio/webm' });
        if (blob.size < 400) return;

        setIsTranscribing(true);
        try {
          const res = await transcribeAudioBlob(blob, recorder.mimeType || mimeType || 'audio/webm');
          if (res.error) {
            setAsrError(res.error);
            return;
          }
          const clean = (res.transcript || '').trim();
          if (clean) {
            setInputText((prev) => (prev.trim() ? `${prev.trim()} ${clean}` : clean));
            setTimeout(() => {
              if (textareaRef.current) {
                textareaRef.current.style.height = 'auto';
                textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 140) + 'px';
                textareaRef.current.focus();
              }
            }, 40);
          } else {
            setAsrError('No speech detected — try speaking closer to the mic.');
          }
        } catch (err) {
          setAsrError(err instanceof Error ? err.message : 'Transcription failed');
        } finally {
          setIsTranscribing(false);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
    } catch (err) {
      setAsrError(err instanceof Error ? err.message : 'Microphone permission denied.');
    }
  }, [isRecording, onStopTTS]);

  const ttsPlayingOrLoading = ttsState === 'playing' || ttsState === 'loading';

  const content = (
    <div
      className="fixed inset-0 z-[9999] flex justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/70 backdrop-blur-xs transition-opacity duration-300"
        style={{ opacity: visible ? 1 : 0 }}
      />

      {/* Fullscreen on mobile APK, sleek right-side drawer on tablet/desktop */}
      <div
        className="relative h-[100dvh] w-full sm:w-[440px] lg:w-[42vw] sm:max-w-[650px] flex flex-col transition-transform duration-300 ease-out"
        style={{
          transform: visible ? 'translateX(0)' : 'translateX(100%)',
          background: 'linear-gradient(180deg, rgba(28, 19, 12, 0.99) 0%, rgba(18, 12, 8, 0.99) 100%)',
          borderLeft: '1px solid rgba(217, 119, 6, 0.28)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-4 py-3.5 flex-shrink-0"
          style={{
            borderBottom: '1px solid rgba(217, 119, 6, 0.18)',
            background: 'rgba(30, 20, 12, 0.96)',
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-amber-500/20 border border-amber-400/35 flex items-center justify-center flex-shrink-0">
              <BookOpen size={18} className="text-amber-300" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-amber-100 leading-tight truncate">
                Ask the Storyteller
              </h2>
              <p className="text-[11px] text-amber-200/55 truncate">
                Voice &amp; chat companion · {ttsEnabled ? 'Auto-read ON' : 'TTS OFF'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            {onToggleIncludeInStory && (
              <button
                type="button"
                onClick={onToggleIncludeInStory}
                className={`flex items-center gap-1 px-2.5 py-1.5 rounded-full text-[11px] font-semibold border transition-colors ${
                  includeInStory
                    ? 'bg-amber-500/25 border-amber-400/50 text-amber-100'
                    : 'bg-white/5 border-white/15 text-white/55 hover:text-white/80'
                }`}
                title={
                  includeInStory
                    ? 'Storyteller-Gespräche fließen automatisch in die nächste Szene ein'
                    : 'Rein Out-of-Character — fließt NICHT in die Story ein'
                }
              >
                <Sparkles size={12} className={includeInStory ? 'text-amber-300' : 'text-white/40'} />
                <span>In Story: {includeInStory ? 'AN' : 'AUS'}</span>
              </button>
            )}
            {messages.length > 0 && onClearChat && !isGenerating && (
              <button
                type="button"
                onClick={onClearChat}
                className="p-1.5 rounded-lg hover:bg-white/10 text-white/45 hover:text-red-300 transition-colors"
                title="Clear Storyteller chat history"
              >
                <Trash2 size={15} />
              </button>
            )}
            {ttsPlayingOrLoading && (
              <button
                onClick={() => onStopTTS?.()}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600/40 hover:bg-emerald-600/60 border border-emerald-400/40 text-emerald-100 text-xs font-medium"
                title="Stop Storyteller voice"
              >
                {ttsState === 'loading' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Volume2 size={14} />
                )}
                <span>Stop</span>
              </button>
            )}
            <button
              onClick={handleClose}
              className="p-2 rounded-lg hover:bg-white/10 text-white/70 hover:text-white transition-colors"
              title="Close"
            >
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Message list — smooth touch scrolling */}
        <div
          className="flex-1 min-h-0 overflow-y-auto touch-pan-y px-4 py-4 space-y-4"
          style={{ WebkitOverflowScrolling: 'touch' }}
        >
          {messages.length === 0 && !streamingText && (
            <div className="text-center mt-10 px-4 space-y-3">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/15 border border-amber-400/25 flex items-center justify-center">
                <BookOpen size={28} className="text-amber-300/80" />
              </div>
              <p className="text-amber-100/80 text-sm font-medium">
                Talk directly to the Storyteller
              </p>
              <p className="text-white/45 text-xs leading-relaxed max-w-xs mx-auto">
                Ask about exact scenes, characters, motives, continuity — or ask me to directly edit a scene, profile, or detail. Type or tap the mic!
                {ttsEnabled ? ' Replies are read aloud automatically.' : ''}
              </p>
            </div>
          )}

          {messages.map((msg, i) => (
            <MessageBubble
              key={i}
              index={i}
              message={msg}
              ttsState={ttsState}
              includeInStory={includeInStory}
              isGenerating={isGenerating}
              isEditing={editingIndex === i}
              editDraft={editingIndex === i ? editDraft : ''}
              onStartEdit={
                onEditAndResubmit && msg.role === 'user' && !isGenerating
                  ? () => {
                      setEditingIndex(i);
                      setEditDraft(msg.content);
                    }
                  : undefined
              }
              onChangeEditDraft={setEditDraft}
              onCancelEdit={() => {
                setEditingIndex(null);
                setEditDraft('');
              }}
              onCommitEdit={
                onEditAndResubmit
                  ? (newText) => {
                      const cleaned = newText.trim();
                      if (!cleaned || isGenerating) return;
                      onStopTTS?.();
                      setEditingIndex(null);
                      setEditDraft('');
                      onEditAndResubmit(i, cleaned);
                    }
                  : undefined
              }
              onRegenerate={
                onEditAndResubmit && msg.role === 'user' && !isGenerating
                  ? () => {
                      onStopTTS?.();
                      setEditingIndex(null);
                      setEditDraft('');
                      onEditAndResubmit(i, msg.content);
                    }
                  : undefined
              }
              onReadAloud={onReadAloud}
              onStopTTS={onStopTTS}
            />
          ))}

          {/* Live streaming Storyteller reply with rich Markdown! */}
          {isGenerating && (
            <div className="flex gap-2.5 items-start">
              <div className="w-7 h-7 rounded-full bg-amber-500/20 border border-amber-400/30 flex items-center justify-center flex-shrink-0 mt-1">
                <BookOpen size={13} className="text-amber-300" />
              </div>
              <div
                className="max-w-[86%] rounded-2xl px-4 py-3 text-sm text-amber-50/90"
                style={{
                  background: 'rgba(42, 29, 16, 0.88)',
                  border: '1px solid rgba(217, 119, 6, 0.2)',
                  fontFamily: 'Georgia, "Times New Roman", serif',
                }}
              >
                {streamingText ? (
                  <div>{renderStorytellerMarkdown(streamingText)}</div>
                ) : (
                  <span className="text-amber-200/60 italic">Thinking...</span>
                )}
                <span className="inline-block w-1 h-4 bg-amber-400/80 ml-1 align-middle animate-pulse" />
              </div>
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Input + ASR Microphone bar */}
        <div
          className="flex-shrink-0 px-3.5 pt-2.5 pb-[max(0.85rem,env(safe-area-inset-bottom))]"
          style={{
            borderTop: '1px solid rgba(217, 119, 6, 0.18)',
            background: 'rgba(22, 15, 9, 0.98)',
          }}
        >
          {asrError && (
            <div className="mb-2 px-3 py-1.5 rounded-lg bg-red-500/15 border border-red-400/35 text-red-200 text-xs flex items-center justify-between gap-2">
              <span className="truncate">{asrError}</span>
              <button onClick={() => setAsrError(null)} className="text-red-200/70 hover:text-white">×</button>
            </div>
          )}

          {isRecording && (
            <div className="mb-2 px-3 py-1.5 rounded-lg bg-red-500/20 border border-red-400/45 text-red-100 text-xs flex items-center gap-2 animate-pulse">
              <span className="w-2 h-2 rounded-full bg-red-400" />
              <span>Recording voice... tap mic again to transcribe</span>
            </div>
          )}

          {isTranscribing && (
            <div className="mb-2 px-3 py-1.5 rounded-lg bg-amber-500/15 border border-amber-400/35 text-amber-100 text-xs flex items-center gap-2">
              <Loader2 size={13} className="animate-spin text-amber-300" />
              <span>Transcribing your voice...</span>
            </div>
          )}

          <div className="flex gap-2 items-end">
            <textarea
              ref={textareaRef}
              className="flex-1 text-sm text-white/95 bg-black/40 border border-white/15 rounded-xl px-3.5 py-2.5 resize-none focus:outline-none focus:border-amber-400/50 placeholder-white/35"
              style={{ minHeight: '44px', maxHeight: '140px' }}
              placeholder={isRecording ? 'Listening...' : 'Ask the Storyteller or tap mic...'}
              value={inputText}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              disabled={isGenerating || isTranscribing}
              rows={1}
            />

            {/* ASR Voice Record Button */}
            <button
              type="button"
              onClick={handleToggleMic}
              disabled={isGenerating || isTranscribing}
              className={`p-2.5 rounded-xl border transition-all flex-shrink-0 ${
                isRecording
                  ? 'bg-red-600/80 border-red-400 text-white shadow-lg shadow-red-600/35 animate-pulse'
                  : 'bg-white/10 hover:bg-white/15 border-white/15 text-amber-200 disabled:opacity-35'
              }`}
              title={isRecording ? 'Stop recording & transcribe' : 'Record voice question (ASR)'}
            >
              {isTranscribing ? (
                <Loader2 size={18} className="animate-spin" />
              ) : isRecording ? (
                <MicOff size={18} />
              ) : (
                <Mic size={18} />
              )}
            </button>

            {/* Send Button */}
            <button
              type="button"
              onClick={handleSend}
              disabled={!inputText.trim() || isGenerating || isTranscribing}
              className="p-2.5 rounded-xl transition-all flex-shrink-0 bg-amber-600/80 hover:bg-amber-500 text-white border border-amber-400/50 disabled:opacity-30"
              title="Send message"
            >
              <Send size={18} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}

// --- Message bubble sub-component ---

function MessageBubble({
  index,
  message,
  ttsState,
  includeInStory,
  isGenerating,
  isEditing,
  editDraft,
  onStartEdit,
  onChangeEditDraft,
  onCancelEdit,
  onCommitEdit,
  onRegenerate,
  onReadAloud,
  onStopTTS,
}: {
  index: number;
  message: StorytellerMessage;
  ttsState: 'idle' | 'loading' | 'playing' | 'disabled';
  includeInStory: boolean;
  isGenerating: boolean;
  isEditing: boolean;
  editDraft: string;
  onStartEdit?: () => void;
  onChangeEditDraft?: (val: string) => void;
  onCancelEdit?: () => void;
  onCommitEdit?: (newText: string) => void;
  onRegenerate?: () => void;
  onReadAloud?: (text: string) => void;
  onStopTTS?: () => void;
}) {
  const isUser = message.role === 'user';
  const isSpeaking = ttsState === 'playing' || ttsState === 'loading';

  return (
    <div className={`flex gap-2.5 items-start ${isUser ? 'flex-row-reverse' : ''}`} data-msg-index={index}>
      {!isUser && (
        <div className="w-7 h-7 rounded-full bg-amber-500/20 border border-amber-400/30 flex items-center justify-center flex-shrink-0 mt-1">
          <BookOpen size={13} className="text-amber-300" />
        </div>
      )}

      <div className={`${isEditing ? 'w-[92%]' : 'max-w-[86%]'} ${isUser ? 'text-right' : ''}`}>
        {isUser && isEditing ? (
          <div
            className="rounded-2xl p-3 text-left space-y-2"
            style={{
              background: 'rgba(110, 62, 20, 0.72)',
              border: '1px solid rgba(251, 191, 36, 0.55)',
            }}
          >
            <div className="flex items-center justify-between text-[11px] font-semibold text-amber-200">
              <span>Edit message &amp; resubmit</span>
              <span className="text-amber-200/60 font-normal">Replaces reply below</span>
            </div>
            <textarea
              value={editDraft}
              onChange={(e) => onChangeEditDraft?.(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (editDraft.trim()) onCommitEdit?.(editDraft);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelEdit?.();
                }
              }}
              rows={3}
              autoFocus
              className="w-full rounded-xl bg-black/45 border border-amber-400/40 px-3 py-2 text-sm text-white placeholder-white/40 focus:outline-none focus:border-amber-300 resize-y"
              placeholder="Edit your message..."
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onCancelEdit}
                className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-white/80"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!editDraft.trim() || isGenerating}
                onClick={() => editDraft.trim() && onCommitEdit?.(editDraft)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-xs font-semibold text-white shadow"
              >
                <Check size={13} />
                <span>Save &amp; Resubmit</span>
              </button>
            </div>
          </div>
        ) : (
          <div
            className="rounded-2xl px-4 py-3 inline-block text-left text-sm"
            style={
              isUser
                ? {
                    background: 'rgba(146, 82, 28, 0.52)',
                    border: '1px solid rgba(217, 140, 66, 0.3)',
                    color: 'rgba(255, 248, 235, 0.96)',
                  }
                : {
                    background: 'rgba(42, 29, 16, 0.9)',
                    border: '1px solid rgba(217, 119, 6, 0.2)',
                    color: 'rgba(255, 248, 235, 0.92)',
                    fontFamily: 'Georgia, "Times New Roman", serif',
                  }
            }
          >
            {isUser ? (
              <p className="whitespace-pre-wrap leading-relaxed">{message.content}</p>
            ) : (
              <div>{renderStorytellerMarkdown(message.content)}</div>
            )}
          </div>
        )}

        {!isUser && message.appliedActions && message.appliedActions.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-1.5">
            {message.appliedActions.map((act, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[11px] font-medium"
              >
                <span>✓</span>
                <span>{act}</span>
              </span>
            ))}
          </div>
        )}

        <div className={`flex flex-wrap items-center gap-1.5 mt-1 ${isUser ? 'justify-end' : 'justify-start'}`}>
          <span className="text-[10px] text-white/35">{formatTime(message.timestamp)}</span>
          {isUser && !isEditing && !isGenerating && onStartEdit && (
            <button
              type="button"
              onClick={onStartEdit}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white/5 hover:bg-amber-500/25 border border-amber-400/20 text-[10px] text-amber-200/80 hover:text-white transition-colors"
              title="Edit message & resubmit"
            >
              <Pencil size={11} />
              <span>Edit</span>
            </button>
          )}
          {isUser && !isEditing && !isGenerating && onRegenerate && (
            <button
              type="button"
              onClick={onRegenerate}
              className="inline-flex items-center gap-1 p-1 rounded-md bg-white/5 hover:bg-amber-500/25 border border-amber-400/20 text-amber-200/75 hover:text-white transition-colors"
              title="Resubmit & regenerate reply"
            >
              <RotateCcw size={11} />
            </button>
          )}
          {!isUser && message.includedInSceneId && (
            <span className="text-[10px] text-emerald-300/75">✓ In Szene übernommen</span>
          )}
          {!isUser && !message.includedInSceneId && includeInStory && (
            <span className="text-[10px] text-amber-300/75">→ Fließt in nächste Szene ein</span>
          )}
          {!isUser && onReadAloud && (
            <button
              type="button"
              onClick={() => (isSpeaking ? onStopTTS?.() : onReadAloud(message.content))}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/5 hover:bg-amber-500/20 text-[10px] text-amber-200/80 hover:text-amber-100 transition-colors"
              title={isSpeaking ? 'Stop reading' : 'Read aloud (TTS)'}
            >
              {isSpeaking ? <VolumeX size={11} /> : <Volume2 size={11} />}
              <span>{isSpeaking ? 'Stop' : 'Listen'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
