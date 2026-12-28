/**
 * =============================================================================
 * STATUS BOX — Open World Mode Agent Status Display
 * =============================================================================
 *
 * Transparent, minimizable status box in the bottom-right of the player.
 * Shows what the AI agent is currently doing during open-world generation.
 *
 * Minimized: small icon/indicator (expands on click)
 * Expanded: covers ~10% of screen, shows status log with phase indicators
 *
 * =============================================================================
 */

import React, { useState, useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, Loader2, CheckCircle2, AlertCircle, Sparkles } from 'lucide-react';
import type { OpenWorldStatus } from '@/services/openWorldService';

interface StatusBoxProps {
  statuses: OpenWorldStatus[];
  isGenerating: boolean;
}

/** Phase icons and colors */
function phaseDisplay(phase: OpenWorldStatus['phase']): { icon: React.ReactElement; color: string } {
  switch (phase) {
    case 'building_context':
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-blue-400' };
    case 'generating_text':
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-purple-400' };
    case 'parsing_response':
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-cyan-400' };
    case 'generating_entity_images':
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-teal-400' };
    case 'generating_image':
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-amber-400' };
    case 'searching_music':
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-pink-400' };
    case 'creating_scene':
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-green-400' };
    case 'ready':
      return { icon: <CheckCircle2 size={12} />, color: 'text-green-400' };
    case 'error':
      return { icon: <AlertCircle size={12} />, color: 'text-red-400' };
    default:
      return { icon: <Loader2 size={12} className="animate-spin" />, color: 'text-white/50' };
  }
}

export default function StatusBox({ statuses, isGenerating }: StatusBoxProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Re-show pill when a new generation starts (keep compact on mobile!)
  useEffect(() => {
    if (isGenerating && statuses.length > 0) {
      setDismissed(false);
    }
  }, [isGenerating, statuses.length]);

  const lastStatus = statuses[statuses.length - 1];
  const isReady = lastStatus?.phase === 'ready';
  const hasError = lastStatus?.phase === 'error';

  // Auto-collapse 3.5s after scene finishes so the screen stays uncluttered
  useEffect(() => {
    if (!isGenerating && isReady && isExpanded) {
      const t = setTimeout(() => setIsExpanded(false), 3500);
      return () => clearTimeout(t);
    }
  }, [isGenerating, isReady, isExpanded]);

  // Auto-scroll to bottom
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [statuses]);

  if ((statuses.length === 0 && !isGenerating) || dismissed) return null;

  // ── Minimized view — docked top-right right below the top nav bar (NEVER overlaps bottom mic/send bar!) ──
  if (!isExpanded) {
    return (
      <div className="fixed top-[3.35rem] right-2.5 z-40 flex items-center gap-1 max-w-[68vw] sm:max-w-xs">
        <button
          onClick={() => setIsExpanded(true)}
          className={`
            flex items-center gap-1.5 px-2.5 py-1.5 rounded-full
            bg-black/75 backdrop-blur-md border shadow-lg
            ${isReady ? 'border-emerald-500/50' : hasError ? 'border-red-500/50' : 'border-purple-400/35'}
            text-[11px] sm:text-xs text-white/90 hover:bg-black/85 transition-all
          `}
          title="Tap to expand agent status log"
        >
          {isGenerating ? (
            <Loader2 size={13} className="animate-spin text-purple-400 flex-shrink-0" />
          ) : isReady ? (
            <Sparkles size={13} className="text-emerald-400 flex-shrink-0" />
          ) : hasError ? (
            <AlertCircle size={13} className="text-red-400 flex-shrink-0" />
          ) : (
            <CheckCircle2 size={13} className="text-white/50 flex-shrink-0" />
          )}
          <span className="max-w-[140px] sm:max-w-[200px] truncate">
            {lastStatus?.detail || 'Working...'}
          </span>
          <ChevronDown size={12} className="text-white/45 flex-shrink-0" />
        </button>
        {!isGenerating && (
          <button
            onClick={() => setDismissed(true)}
            className="w-6 h-6 rounded-full bg-black/70 hover:bg-black/90 border border-white/15 text-white/60 hover:text-white text-xs flex items-center justify-center"
            title="Dismiss status pill"
            aria-label="Dismiss status"
          >
            ×
          </button>
        )}
      </div>
    );
  }

  // ── Expanded view — drops cleanly downward from top-right (never touches bottom input/mic bar!) ──
  return (
    <div className="fixed top-[3.35rem] right-2.5 z-40 w-[min(86vw,20rem)] max-h-[30vh] flex flex-col rounded-xl bg-black/85 backdrop-blur-md border border-white/15 shadow-2xl">
      {/* Header */}
      <button
        onClick={() => setIsExpanded(false)}
        className="flex items-center justify-between px-3 py-2 border-b border-white/10 hover:bg-white/5 transition-colors"
      >
        <span className="text-[11px] font-semibold text-white/75 uppercase tracking-wider flex items-center gap-1.5">
          {isGenerating && <Loader2 size={12} className="animate-spin text-purple-400" />}
          {isGenerating ? 'Agent Working...' : isReady ? 'Scene Ready' : hasError ? 'Status Warning' : 'Agent Status'}
        </span>
        <ChevronUp size={13} className="text-white/50" />
      </button>

      {/* Status log */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2 space-y-1.5">
        {statuses.map((status, i) => {
          const { icon, color } = phaseDisplay(status.phase);
          return (
            <div key={i} className={`flex items-start gap-2 text-[11px] leading-snug ${color}`}>
              <span className="mt-0.5 flex-shrink-0">{icon}</span>
              <span className="text-white/80">{status.detail}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
