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

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Volume2, VolumeX, Loader2 } from 'lucide-react';

/**
 * Render inline Markdown (**bold**, *italic*, ***bold italic***, _italic_)
 * cleanly into safe React nodes without dangerouslySetInnerHTML.
 * Handles unclosed markers gracefully mid-typewriter!
 */
function renderInlineMarkdown(line: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches ***bold italic***, **bold**, *italic*, or _italic_ (non-greedy, at least 1 non-space char)
  const tokenRegex = /(\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|\*(?!\s)[^*\n]+?(?<!\s)\*|_(?!\s)[^_\n]+?(?<!\s)_)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}_${partIdx++}`;
    if (token.startsWith('***') && token.endsWith('***') && token.length > 6) {
      nodes.push(
        <strong key={key} className="font-bold italic text-white">
          {token.slice(3, -3)}
        </strong>
      );
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push(
        <strong key={key} className="font-bold text-white">
          {token.slice(2, -2)}
        </strong>
      );
    } else if ((token.startsWith('*') && token.endsWith('*')) || (token.startsWith('_') && token.endsWith('_'))) {
      nodes.push(
        <em key={key} className="italic text-white/95">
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

/**
 * Render screenplay-styled story prose with rich bold/italic formatting,
 * distinct character speaker headers, parenthetical delivery notes, and
 * Quick Mode player prompt callouts (`> **You:** ...`).
 */
function renderFormattedStoryText(rawText: string): React.ReactNode {
  const lines = rawText.split(/\r?\n/);

  return lines.map((line, idx) => {
    const trimmed = line.trim();
    const isLast = idx === lines.length - 1;

    // Empty line → paragraph spacing
    if (!trimmed) {
      return <div key={`sp_${idx}`} className="h-3" />;
    }

    // Quick-mode player exchange callout (`> ...`)
    if (trimmed.startsWith('>')) {
      const content = trimmed.replace(/^>\s*/, '');
      return (
        <div
          key={`qt_${idx}`}
          className="my-2 px-3 py-2 rounded-xl bg-amber-500/10 border-l-2 border-amber-400/70 text-amber-100/95 text-sm sm:text-base"
        >
          {renderInlineMarkdown(content, `qt_${idx}`)}
        </div>
      );
    }

    // Screenplay ALL-CAPS speaker heading (with or without **bold**)
    const unbolded = trimmed.replace(/^\*\*|\*\*$/g, '').trim();
    const isSpeakerHeading =
      unbolded.length >= 2 &&
      unbolded.length <= 42 &&
      /^[A-ZÄÖÜ][A-ZÄÖÜ0-9 .'-]+$/.test(unbolded) &&
      /[A-ZÄÖÜ]{2}/.test(unbolded);

    if (isSpeakerHeading) {
      return (
        <div
          key={`spk_${idx}`}
          className="mt-3 mb-0.5 text-xs sm:text-sm font-bold tracking-wider uppercase text-indigo-300"
        >
          {unbolded}
        </div>
      );
    }

    // Screenplay parenthetical delivery note e.g. `(dry, brisk, genuinely fed up)`
    if (/^\([^)]{1,140}\)$/.test(trimmed)) {
      return (
        <div
          key={`dir_${idx}`}
          className="mb-1 text-sm italic text-white/60"
        >
          {renderInlineMarkdown(trimmed, `dir_${idx}`)}
        </div>
      );
    }

    // Standard narrative or dialogue paragraph line
    return (
      <p key={`ln_${idx}`} className={isLast ? '' : 'mb-1'}>
        {renderInlineMarkdown(line, `ln_${idx}`)}
      </p>
    );
  });
}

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
   * Typewriter effect — supports seamless incremental append (Quick Mode!)
   * so appending a quick reply onto the current scene only types the NEW
   * suffix instead of re-typing the entire scene from character 0!
   */
  useEffect(() => {
    const prevText = lastTextRef.current;
    if (prevText !== null && prevText === text) {
      return;
    }

    // Detect if this is an in-scene Quick Mode append (new text starts with previous text)
    const isAppend = prevText !== null && prevText.length > 0 && text.startsWith(prevText);
    const startIdx = isAppend ? prevText.length : 0;
    lastTextRef.current = text;

    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }

    // If instant or no text, show immediately
    if (textSpeed === 0 || !text) {
      setDisplayedText(text);
      setIsComplete(true);
      onCompleteRef.current?.();
      return;
    }

    setDisplayedText(isAppend ? prevText : '');
    setIsComplete(false);

    // Calculate delay between characters
    const delay = 1000 / textSpeed;
    let currentIndex = startIdx;

    // Start typewriter (from startIdx so Quick Replies type smoothly from the new beat!)
    intervalRef.current = setInterval(() => {
      if (currentIndex < text.length) {
        setDisplayedText(text.slice(0, currentIndex + 1));
        currentIndex++;
      } else {
        if (intervalRef.current) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
        setIsComplete(true);
        onCompleteRef.current?.();
      }
    }, delay);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      lastTextRef.current = null;
    };
  }, [text, textSpeed]);

  const formattedContent = useMemo(
    () => renderFormattedStoryText(displayedText),
    [displayedText]
  );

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
            className="text-base sm:text-lg leading-relaxed break-words"
            style={{
              color: 'var(--player-text)',
              fontFamily: 'var(--player-font-body, inherit)',
            }}
          >
            {formattedContent}
            {/* Typewriter cursor */}
            {!isComplete && (
              <span className="inline-block w-0.5 h-5 ml-1 bg-current animate-pulse align-middle" />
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
