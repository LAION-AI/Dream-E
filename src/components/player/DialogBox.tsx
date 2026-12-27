/**
 * =============================================================================
 * DIALOG BOX COMPONENT
 * =============================================================================
 *
 * Displays story text with optional typewriter effect.
 *
 * FEATURES:
 * - Speaker name display
 * - Typewriter text animation
 * - Click to skip animation
 * - TTS toggle button (play/stop)
 * - Themed styling
 *
 * =============================================================================
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Volume2, VolumeX, Loader2 } from 'lucide-react';

/**
 * TTS playback state for the speaker icon.
 * - 'idle'      = no TTS active, show normal speaker icon
 * - 'loading'   = TTS chunks being generated, show spinner
 * - 'playing'   = audio is playing, show muted icon (click to stop)
 * - 'disabled'  = TTS not available (no API key, etc.)
 */
export type TTSState = 'idle' | 'loading' | 'playing' | 'disabled';

/**
 * DIALOG BOX PROPS
 */
interface DialogBoxProps {
  speakerName?: string;
  text: string;
  onComplete?: () => void;
  textSpeed?: number; // Characters per second (0 = instant)
  maxHeight?: number; // Max height in px — overflows become scrollable when inlineScroll=true
  inlineScroll?: boolean; // When false, expands naturally inside parent scroll container (fixes mobile touch scrolling!)
  editable?: boolean; // When true, renders a textarea for inline editing
  onTextChange?: (newText: string) => void; // Called on every edit
  ttsState?: TTSState;         // Current TTS playback state
  onToggleTTS?: () => void;    // Called when user clicks the speaker icon
}

/**
 * DIALOG BOX COMPONENT
 */
export default function DialogBox({
  speakerName,
  text,
  onComplete,
  textSpeed = 30,
  maxHeight,
  inlineScroll = true,
  editable = false,
  onTextChange,
  ttsState = 'idle',
  onToggleTTS,
}: DialogBoxProps) {
  // Displayed text state
  const [displayedText, setDisplayedText] = useState('');
  const [isComplete, setIsComplete] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const wasTouchDragRef = useRef(false);

  // Use ref for onComplete to avoid re-triggering the effect when callback changes
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  // Track the last processed text to avoid re-running effect on same text
  const lastTextRef = useRef<string | null>(null);

  /**
   * Typewriter effect
   */
  useEffect(() => {
    // Skip if text hasn't actually changed (prevents flickering)
    // But allow the effect to run on first mount (when lastTextRef is null)
    if (lastTextRef.current !== null && lastTextRef.current === text) {
      return;
    }
    lastTextRef.current = text;

    // Reset when text changes
    setDisplayedText('');
    setIsComplete(false);

    // If instant or no text, show immediately
    if (textSpeed === 0 || !text) {
      setDisplayedText(text);
      setIsComplete(true);
      onCompleteRef.current?.();
      return;
    }

    // Calculate delay between characters
    const delay = 1000 / textSpeed;
    let currentIndex = 0;

    // Clear any previous timer before starting a fresh typewriter run
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }

    // Start typewriter
    intervalRef.current = setInterval(() => {
      if (currentIndex < text.length) {
        setDisplayedText(text.slice(0, currentIndex + 1));
        currentIndex++;
      } else {
        // Complete
        if (intervalRef.current) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
        setIsComplete(true);
        onCompleteRef.current?.();
      }
    }, delay);

    // Cleanup - reset lastTextRef so React StrictMode double-invoke works correctly
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      lastTextRef.current = null;
    };
  }, [text, textSpeed]);

  // Auto-scroll to bottom as text grows during typewriter (only in inlineScroll mode,
  // and only if the user hasn't scrolled up to read earlier lines)
  useEffect(() => {
    if (!inlineScroll || !scrollRef.current) return;
    const el = scrollRef.current;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [displayedText, inlineScroll]);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
    wasTouchDragRef.current = false;
  }, []);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (touchStartYRef.current === null) return;
    const curY = e.touches[0]?.clientY ?? touchStartYRef.current;
    if (Math.abs(curY - touchStartYRef.current) > 10) {
      wasTouchDragRef.current = true;
    }
  }, []);

  /**
   * Skip animation on tap/click (ignoring touch scroll drags)
   */
  const handleClick = useCallback(() => {
    if (wasTouchDragRef.current) {
      wasTouchDragRef.current = false;
      return;
    }
    if (!isComplete) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      setDisplayedText(text);
      setIsComplete(true);
      onComplete?.();
    }
  }, [isComplete, text, onComplete]);

  /** TTS icon and styling based on current state */
  const renderTTSButton = () => {
    if (!onToggleTTS || ttsState === 'disabled') return null;

    let icon: React.ReactNode;
    let title: string;
    let extraClass = '';

    switch (ttsState) {
      case 'loading':
        icon = <Loader2 size={18} className="animate-spin" />;
        title = 'Generating speech... (click to cancel)';
        extraClass = 'text-amber-400/80';
        break;
      case 'playing':
        icon = <VolumeX size={18} />;
        title = 'Stop playback';
        extraClass = 'text-blue-400';
        break;
      case 'idle':
      default:
        icon = <Volume2 size={18} />;
        title = 'Play text-to-speech';
        extraClass = '';
        break;
    }

    return (
      <button
        className={`p-1 rounded hover:bg-white/10 transition-colors ${extraClass}`}
        title={title}
        onClick={(e) => {
          e.stopPropagation();
          onToggleTTS();
        }}
      >
        {icon}
      </button>
    );
  };

  return (
    <div
      className={`player-box p-4 sm:p-6 flex flex-col ${editable ? 'cursor-text' : !isComplete ? 'cursor-pointer' : ''}`}
      onClick={editable ? undefined : handleClick}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      role={editable ? undefined : 'region'}
      aria-label={editable ? 'Editing scene text' : isComplete ? 'Story text' : 'Tap to reveal full text'}
      style={{ maxHeight: inlineScroll && maxHeight ? `${maxHeight}px` : undefined }}
    >
      {/* Speaker name — fixed at top */}
      {speakerName && (
        <div className="mb-2.5 sm:mb-3 flex-shrink-0">
          <span
            className="text-xs sm:text-sm font-bold px-3 py-1 rounded"
            style={{
              backgroundColor: 'var(--player-primary)',
              color: 'var(--player-text)',
            }}
          >
            {speakerName}
          </span>
        </div>
      )}

      {/* Story text — naturally expanding when inlineScroll=false so parent container handles touch scroll cleanly */}
      <div
        ref={scrollRef}
        className={inlineScroll ? 'flex-1 overflow-y-auto min-h-[4em] scrollbar-thin touch-pan-y' : 'min-h-[3em]'}
        style={inlineScroll ? { WebkitOverflowScrolling: 'touch' } : undefined}
      >
        {editable ? (
          <textarea
            className="w-full h-full text-base sm:text-lg leading-relaxed bg-transparent border-none outline-none resize-none scrollbar-thin"
            style={{
              color: 'var(--player-text)',
              fontFamily: 'var(--player-font-body, inherit)',
              minHeight: '8em',
            }}
            value={text}
            onChange={(e) => onTextChange?.(e.target.value)}
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <div
            className="text-base sm:text-lg leading-relaxed whitespace-pre-wrap break-words"
            style={{
              color: 'var(--player-text)',
              fontFamily: 'var(--player-font-body, inherit)',
            }}
          >
            {displayedText}
            {/* Typewriter cursor */}
            {!isComplete && (
              <span className="inline-block w-0.5 h-5 ml-1 bg-current animate-pulse" />
            )}
          </div>
        )}
      </div>

      {/* Prompt / TTS bar at bottom */}
      {speakerName && (
        <div className="flex items-center justify-between mt-3 sm:mt-4 text-xs sm:text-sm flex-shrink-0" style={{ color: 'var(--player-text-muted)' }}>
          <span>{isComplete ? "What's your move?" : 'Tap text to show all'}</span>
          {renderTTSButton()}
        </div>
      )}
    </div>
  );
}
