/**
 * =============================================================================
 * ADVENTURE ENGINE COMPONENT (SCREEN E)
 * =============================================================================
 *
 * The game runtime that plays Dream-E games.
 *
 * FEATURES:
 * - Fullscreen background images with Ken Burns effect
 * - HUD with stats (HP, MP, etc.) and inventory
 * - Dialog box with typewriter effect
 * - Choice buttons with conditions
 * - System menu (Save/Load/Settings)
 * - Theme support (Fantasy, Cyberpunk, Modern)
 *
 * LAYOUT:
 * ┌─────────────────────────────────────────────────────────────┐
 * │  ┌──────────┐                              ┌──────────┐    │
 * │  │ HP: 85/100│                             │ ┌──┬──┬──┐│    │
 * │  │ MP: 40/50 │          BACKGROUND         │ │  │  │  ││    │
 * │  │ Stamina   │          IMAGE              │ │ Inventory│    │
 * │  └──────────┘                              │ └──┴──┴──┘│    │
 * │                                            └──────────┘    │
 * │                                                            │
 * │  ┌────────────────────────────┐  ┌───────────────────────┐ │
 * │  │                            │  │ ▸ Choice 1            │ │
 * │  │  Story text appears here   │  │ ▸ Choice 2            │ │
 * │  │  with typewriter effect    │  │ ▸ Choice 3 🔒         │ │
 * │  └────────────────────────────┘  └───────────────────────┘ │
 * └─────────────────────────────────────────────────────────────┘
 *
 * =============================================================================
 */

import React, { useEffect, useState, useCallback, useRef } from 'react';
import { useNavigate, useParams, useSearchParams, useLocation } from 'react-router-dom';
import { ArrowLeft, Undo2, Redo2, FastForward, Settings, Volume2, VolumeX, ChevronDown, ChevronUp, GripHorizontal, GripVertical, MoveVertical, Pencil, Brain, FileText, Lightbulb, Eye, BookOpen, Home, Users, Sparkles, Columns, Maximize2, X, GitBranch } from 'lucide-react';
import { Howl } from 'howler';
import { usePlayerStore } from '@stores/usePlayerStore';
import { useProjectStore, suppressHistoryRecording, cancelPendingAutoSave } from '@stores/useProjectStore';
import { useEditorStore } from '@stores/useEditorStore';
import { useImageGenStore } from '@stores/useImageGenStore';
import { authFetch } from '@services/authService';
import {
  streamTTS,
  TTSPlayer,
  createStreamingTTSSession,
  type StreamingTTSSession,
} from '@/services/ttsService';
import * as projectsDB from '@/db/projectsDB';
import type { Project, SceneNode, StoryNode, StoryEdge, ModifierNode, SceneDisplayData, PlayerChoice, Entity, EntityCategory } from '@/types';
import HUD from './HUD';
import DialogBox from './DialogBox';
import ChoiceList from './ChoiceList';
import SystemMenu from './SystemMenu';
import OpenWorldInput from './OpenWorldInput';
import CuriosityPanel from './CuriosityPanel';
import CharacterLensPanel from './CharacterLensPanel';
import StorytellerChatPanel from './StorytellerChatPanel';
import StatusBox from './StatusBox';
import EntityManager from '@components/entities/EntityManager';
import ReferenceApprovalOverlay, { type ReferenceProposalItem } from '@components/media/ReferenceApprovalOverlay';
import { AISettingsModal } from '@components/settings/AISettingsModal';
import { Modal } from '@components/common';
import { generateOpenWorldScene, generateQuickReply, searchAndAssignMusic, type OpenWorldStatus, type OpenWorldResult } from '@/services/openWorldService';
import { onSyncMergeNotice, loadProjectFromServer, mergeLocalAndServerProjects } from '@/services/syncService';
import { findLongestBranchLatestScene } from '@/utils/graphDepth';
import { saveLastRoute } from '@services/nativeBridge';
import { generateId } from '@/utils/idGenerator';
import { getBlobUrl, evictBlobsExcept, revokeStaleEvictions, collectAssetReplacements, cleanStaleBlobUrls, blobUrlToBase64 } from '@/utils/blobCache';
import { clearThumbnailCache } from '@/utils/thumbnailCache';
import { setOwContext, getOwContext, clearOwContextStore } from '@/utils/owContextStore';
import { buildOpenWorldContext } from '@/services/openWorldContext';

/**
 * ADVENTURE ENGINE COMPONENT
 * Main game runtime.
 */
export default function AdventureEngine() {
  const navigate = useNavigate();
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  // Detect if we're under the /cowrite route prefix for correct back-navigation.
  const isCowriteMode = location.pathname.startsWith('/cowrite');

  // Query params for "Start from here" / "Continue from here"
  const startNodeParam = searchParams.get('startNode');
  const modeParam = searchParams.get('mode'); // 'fresh' | 'continue'
  // Open World Mode is the default in game mode unless explicitly turned off with ?openWorld=0
  const openWorldParam = !isCowriteMode && searchParams.get('openWorld') !== '0';

  // Player store — split into targeted selectors to avoid re-rendering
  // the entire game engine when unrelated state changes (e.g., menu toggle
  // shouldn't trigger a full scene re-render with image/audio recalculation).
  // Group 1: Frequently-changing state (triggers re-render on scene change)
  const project = usePlayerStore(s => s.project);
  const session = usePlayerStore(s => s.session);
  const currentScene = usePlayerStore(s => s.currentScene);
  const isMenuOpen = usePlayerStore(s => s.isMenuOpen);
  const isTyping = usePlayerStore(s => s.isTyping);
  const openWorldMode = usePlayerStore(s => s.openWorldMode);
  const preferences = usePlayerStore(s => s.preferences);
  // Group 2: Stable action references (don't change between renders)
  const startGame = usePlayerStore(s => s.startGame);
  const startGameFromNode = usePlayerStore(s => s.startGameFromNode);
  const continueFromNode = usePlayerStore(s => s.continueFromNode);
  const autosave = usePlayerStore(s => s.autosave);
  const makeChoice = usePlayerStore(s => s.makeChoice);
  const setCurrentScene = usePlayerStore(s => s.setCurrentScene);
  const setCurrentNodeId = usePlayerStore(s => s.setCurrentNodeId);
  const updateVariable = usePlayerStore(s => s.updateVariable);
  const toggleMenu = usePlayerStore(s => s.toggleMenu);
  const setTyping = usePlayerStore(s => s.setTyping);
  const setOpenWorldMode = usePlayerStore(s => s.setOpenWorldMode);

  // Local state
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Dialog box UI state
  const [dialogCollapsed, setDialogCollapsed] = useState(false);
  const [dialogOffsetX, setDialogOffsetX] = useState(0);
  const [dialogWidth, setDialogWidth] = useState(1500);
  const [dialogMaxHeight, setDialogMaxHeight] = useState(() => Math.round(window.innerHeight * 0.45));
  const [dialogEditing, setDialogEditing] = useState(false);
  const dialogDragRef = useRef<{ startX: number; startOffset: number } | null>(null);
  const dialogResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const dialogHeightRef = useRef<{ startY: number; startHeight: number } | null>(null);
  // Stores cleanup functions for active drag operations so they can be
  // removed on unmount even if the user is mid-drag when navigating away.
  const activeDragCleanupRef = useRef<Array<() => void>>([]);

  // In-player forward/redo stack so the player can step back & forth along branches
  // and branch from any earlier scene without ever leaving Play Mode!
  const [forwardStack, setForwardStack] = useState<string[]>([]);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  // Cross-device sync / conflict preservation notice banner
  const [syncNotice, setSyncNotice] = useState<{ message: string; hasNewerScenes: boolean } | null>(null);

  // Open World state
  const [owStatuses, setOwStatuses] = useState<OpenWorldStatus[]>([]);
  const [owGenerating, setOwGenerating] = useState(false);
  const [quickGenerating, setQuickGenerating] = useState(false);
  const [owPendingResult, setOwPendingResult] = useState<OpenWorldResult | null>(null);
  const [owStreamText, setOwStreamText] = useState('');
  const owAbortRef = useRef<(() => void) | null>(null);
  // Stores the custom action text typed by the player (for creating a choice output on the node).
  // If the player clicked an existing choice, owExistingChoiceRef stores its ID so we reuse it.
  const owCustomActionRef = useRef<string | null>(null);
  const owExistingChoiceRef = useRef<string | null>(null);
  // User-uploaded images attached to the current OW action (for reference image assignment)
  const owUserImagesRef = useRef<Array<{ base64: string; label: string }> | undefined>(undefined);
  // Pre-created node info: node + edge are created when AI result arrives (before button click).
  // The "Continue to Next Scene" button just transitions to this pre-created node.
  const owPendingNodeRef = useRef<{ nodeId: string; sourceChoiceId: string } | null>(null);
  const [showAiDebug, setShowAiDebug] = useState(false);
  const [aiDebugText, setAiDebugText] = useState('');
  const [showContextViewer, setShowContextViewer] = useState(false);
  const [contextViewerText, setContextViewerText] = useState('');
  const [contextViewerTab, setContextViewerTab] = useState<'user' | 'system'>('user');

  // --- Side panel states (Open World feature panels) ---
  const [showCuriosity, setShowCuriosity] = useState(false);
  const [showCharacterLens, setShowCharacterLens] = useState(false);
  const [showStorytellerChat, setShowStorytellerChat] = useState(false);
  const [showEntityManager, setShowEntityManager] = useState(false);
  const [entityManagerCategory, setEntityManagerCategory] = useState<EntityCategory>('character');
  const [showAISettings, setShowAISettings] = useState(false);
  const [splitScreenMode, setSplitScreenMode] = useState(true);
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);
  const [pendingProposals, setPendingProposals] = useState<ReferenceProposalItem[]>([]);
  const [showApprovalOverlay, setShowApprovalOverlay] = useState(false);
  const [curiosityFacts, setCuriosityFacts] = useState<any[]>([]);
  const [characterMindStates, setCharacterMindStates] = useState<Record<string, any>>({});
  const [storytellerMessages, setStorytellerMessages] = useState<Array<{ role: 'user' | 'assistant'; content: string; timestamp: number; includedInSceneId?: string; appliedActions?: string[] }>>([]);
  const [storytellerIncludeInStory, setStorytellerIncludeInStory] = useState<boolean>(true);
  const [storytellerGenerating, setStorytellerGenerating] = useState(false);
  const [storytellerStreamText, setStorytellerStreamText] = useState('');
  const storytellerMessagesRef = useRef(storytellerMessages);
  storytellerMessagesRef.current = storytellerMessages;
  const storytellerIncludeRef = useRef(storytellerIncludeInStory);
  storytellerIncludeRef.current = storytellerIncludeInStory;
  /** Tracks player overrides to character mind states, injected into next scene context */
  const mindStateOverridesRef = useRef<Record<string, Record<string, string>>>({});
  /** Abort function for an in-progress storyteller chat request */
  const storytellerAbortRef = useRef<(() => void) | null>(null);

  // Track recently visited scene node IDs for blob eviction.
  // We keep blob URLs for the current + last 4 scenes to avoid OOM during play.
  const visitedScenesRef = useRef<string[]>([]);
  const BLOB_RETAIN_COUNT = 5; // Keep blobs for this many recent scenes

  // Background image crossfade state — keep old image visible while new one loads/fades in
  const [prevImage, setPrevImage] = useState<string | undefined>(undefined);
  const [imageOpacity, setImageOpacity] = useState(1);
  const prevImageRef = useRef<string | undefined>(undefined);

  // Audio state - using refs to persist across renders
  const audioStateRef = useRef<{
    currentMusic: Howl | null;
    currentMusicUrl: string | null;
    nextMusic: Howl | null;
    voiceover: Howl | null;
    isFading: boolean;
  }>({
    currentMusic: null,
    currentMusicUrl: null,
    nextMusic: null,
    voiceover: null,
    isFading: false,
  });

  // DIAGNOSTIC: Audio instance registry — tracks all created Howl instances
  const audioRegistryRef = useRef<Set<Howl>>(new Set());
  // DIAGNOSTIC: Window event listener tracker — counts add/remove for leak detection
  const listenerCountRef = useRef<{ added: number; removed: number }>({ added: 0, removed: 0 });

  // Constants for audio transitions
  const FADE_DURATION = 2000; // 2 seconds crossfade
  const MAX_CONCURRENT_HOWLS = 4; // R3 FIX: Reduced from 6 — URL-based reuse makes fewer needed
  const FADE_SAFETY_TIMEOUT = FADE_DURATION + 3000; // R3 FIX: Force-stop if fade hangs

  // R3 FIX: URL-based Howl cache — reuse existing Howl instances for the same audio URL.
  // Prevents redundant PCM decoding (500KB-2MB per duplicate) when the same background
  // music plays across multiple scenes. Max 4 entries, cleaned up on unmount.
  const howlCacheRef = useRef<Map<string, Howl>>(new Map());

  /**
   * Safely check if a URL is valid (not a broken blob URL)
   */
  const isValidAudioUrl = (url: string | undefined): boolean => {
    if (!url) return false;
    // Data URLs are always valid
    if (url.startsWith('data:')) return true;
    // Blob URLs from previous sessions are invalid
    if (url.startsWith('blob:')) {
      console.warn('[Audio] Blob URL detected - may be invalid from previous session');
      return true; // Try anyway, will fail gracefully
    }
    return true;
  };

  /**
   * Create a new Howl instance with proper settings
   */
  const createHowl = (url: string, loop: boolean, volume: number, onEnd?: () => void): Howl | null => {
    if (!isValidAudioUrl(url)) return null;

    try {
      // Convert data URLs to blob URLs to keep binary out of JS heap
      const audioUrl = getBlobUrl(url);

      // R3 FIX: Check URL-based cache first — reuse existing Howl instance
      // if it's still loaded. This avoids redundant PCM decoding.
      const cached = howlCacheRef.current.get(audioUrl);
      if (cached && cached.state() !== 'unloaded') {
        // Reset event handlers for the new use case
        cached.loop(loop);
        cached.volume(volume);
        if (onEnd) cached.on('end', onEnd);
        audioRegistryRef.current.add(cached);
        return cached;
      }

      const howl = new Howl({
        src: [audioUrl],
        loop,
        html5: true,
        format: ['mp3', 'wav', 'ogg', 'webm', 'mpeg'],
        volume,
        onend: onEnd,
        onloaderror: (id, err) => {
          console.error('[Audio] Load error:', err, 'URL:', url.substring(0, 50) + '...');
        },
        onplayerror: (id, err) => {
          console.error('[Audio] Play error:', err);
          // Try to recover by unlocking audio context
          howl.once('unlock', () => {
            howl.play();
          });
        },
      });
      // DIAGNOSTIC: Track all Howl instances
      audioRegistryRef.current.add(howl);

      // R3 FIX: Store in URL-based cache (bounded to MAX_CONCURRENT_HOWLS entries)
      howlCacheRef.current.set(audioUrl, howl);
      if (howlCacheRef.current.size > MAX_CONCURRENT_HOWLS) {
        // Evict the oldest cache entry
        const oldest = howlCacheRef.current.keys().next().value;
        if (oldest) howlCacheRef.current.delete(oldest);
      }

      // Enforce concurrent Howl limit — if too many instances exist
      // (e.g., rapid scene transitions creating new Howls before old
      // ones finish fading), force-unload the oldest ones to prevent
      // decoded PCM audio buffers from accumulating (~500KB-2MB each).
      if (audioRegistryRef.current.size > MAX_CONCURRENT_HOWLS) {
        const excess = audioRegistryRef.current.size - MAX_CONCURRENT_HOWLS;
        const entries = Array.from(audioRegistryRef.current);
        for (let i = 0; i < excess; i++) {
          const old = entries[i];
          // Don't unload the one we just created or the current active music
          if (old === howl || old === audioStateRef.current.currentMusic) continue;
          try { old.stop(); old.unload(); } catch {}
          audioRegistryRef.current.delete(old);
          console.log(`[Audio] Force-unloaded excess Howl instance (registry: ${audioRegistryRef.current.size})`);
        }
      }

      return howl;
    } catch (err) {
      console.error('[Audio] Failed to create Howl:', err);
      return null;
    }
  };

  /**
   * Fade out a Howl instance and optionally unload it
   */
  const fadeOutAndStop = (howl: Howl | null, unload: boolean = true): Promise<void> => {
    return new Promise((resolve) => {
      if (!howl) {
        resolve();
        return;
      }

      try {
        const currentVolume = howl.volume();
        if (currentVolume <= 0) {
          howl.stop();
          if (unload) {
            howl.unload();
            audioRegistryRef.current.delete(howl);
          }
          resolve();
          return;
        }

        howl.fade(currentVolume, 0, FADE_DURATION);
      } catch (err) {
        // If fade fails (e.g., already unloaded), force cleanup
        console.warn('[Audio] Fade error, forcing cleanup:', err);
        try { howl.stop(); } catch {}
        if (unload) {
          try { howl.unload(); } catch {}
          audioRegistryRef.current.delete(howl);
        }
        resolve();
        return;
      }

      // R3 FIX: Use FADE_SAFETY_TIMEOUT instead of FADE_DURATION to give
      // the fade a small buffer, but force-stop if it hangs. This prevents
      // Howl instances from sitting in a limbo state indefinitely if the
      // browser audio context is locked or the fade callback never fires.
      setTimeout(() => {
        try {
          howl.stop();
        } catch {}
        if (unload) {
          try { howl.unload(); } catch {}
          // Remove from audio registry on unload
          audioRegistryRef.current.delete(howl);
        }
        resolve();
      }, FADE_SAFETY_TIMEOUT);
    });
  };

  /**
   * Fade in a Howl instance
   */
  const fadeIn = (howl: Howl, targetVolume: number): void => {
    howl.volume(0);
    howl.play();
    howl.fade(0, targetVolume, FADE_DURATION);
  };

  /**
   * Handle background music changes with crossfade
   */
  const handleMusicChange = async (
    newMusicUrl: string | undefined,
    keepPlaying: boolean,
    targetVolume: number
  ) => {
    const state = audioStateRef.current;

    console.log('[Audio] Music change:', {
      newUrl: newMusicUrl ? newMusicUrl.substring(0, 50) + '...' : 'none',
      keepPlaying,
      currentUrl: state.currentMusicUrl ? state.currentMusicUrl.substring(0, 50) + '...' : 'none',
      isFading: state.isFading,
    });

    // Prevent overlapping transitions by cleanly resetting any stuck/previous fade
    if (state.isFading) {
      console.log('[Audio] Cancelling in-progress fade for new music transition');
      if (state.currentMusic && state.currentMusicUrl !== newMusicUrl) {
        try { state.currentMusic.stop(); state.currentMusic.unload(); } catch {}
        state.currentMusic = null;
        state.currentMusicUrl = null;
      }
      state.isFading = false;
    }

    // Case 1: Same music URL - ensure volume & playback are active (handles quick mute->unmute!)
    if (newMusicUrl && state.currentMusicUrl === newMusicUrl && state.currentMusic) {
      console.log('[Audio] Same music, ensuring active playback at target volume');
      state.currentMusic.volume(targetVolume);
      if (!state.currentMusic.playing()) {
        state.currentMusic.play();
      }
      return;
    }

    // Case 2: Keep playing current music (no new music or keepPlaying is true from PREVIOUS scene)
    // Note: keepPlaying means the PREVIOUS scene wanted its music to continue
    if (!newMusicUrl && keepPlaying && state.currentMusic) {
      console.log('[Audio] Keeping previous music playing');
      return;
    }

    // Case 3: No new music and not keeping - fade out current
    if (!newMusicUrl && !keepPlaying) {
      console.log('[Audio] No new music, fading out current');
      state.isFading = true;
      await fadeOutAndStop(state.currentMusic);
      state.currentMusic = null;
      state.currentMusicUrl = null;
      state.isFading = false;
      return;
    }

    // Case 4: New music - crossfade from current to new
    if (newMusicUrl && isValidAudioUrl(newMusicUrl)) {
      state.isFading = true;

      // Create new music instance
      const newMusic = createHowl(newMusicUrl, true, targetVolume);
      if (!newMusic) {
        console.error('[Audio] Failed to create new music instance');
        state.isFading = false;
        return;
      }

      // If there's current music, crossfade
      if (state.currentMusic) {
        console.log('[Audio] Crossfading to new music');
        // Start new music fading in
        fadeIn(newMusic, targetVolume);
        // Fade out old music
        await fadeOutAndStop(state.currentMusic);
      } else {
        console.log('[Audio] Starting new music (no previous)');
        fadeIn(newMusic, targetVolume);
      }

      state.currentMusic = newMusic;
      state.currentMusicUrl = newMusicUrl;
      state.isFading = false;
    }
  };

  /**
   * Handle voiceover playback
   */
  const handleVoiceover = (
    voiceoverUrl: string | undefined,
    autoplay: boolean,
    targetVolume: number
  ) => {
    const state = audioStateRef.current;

    // Stop any current voiceover
    if (state.voiceover) {
      state.voiceover.stop();
      state.voiceover.unload();
      state.voiceover = null;
    }

    // Start new voiceover if valid — skip completely if user turned TTS OFF in Settings!
    const ttsEnabledSetting = useImageGenStore.getState().tts.enabled;
    const ttsActive = ttsNodeRef.current !== null;
    if (ttsEnabledSetting && voiceoverUrl && autoplay && !ttsActive && isValidAudioUrl(voiceoverUrl)) {
      console.log('[Audio] Starting voiceover');
      const voiceover = createHowl(voiceoverUrl, false, targetVolume);
      if (voiceover) {
        voiceover.play();
        state.voiceover = voiceover;
      }
    }
  };

  /**
   * Main effect for handling scene audio changes
   * Triggers on node change OR when audio URLs change (for replaced audio files)
   */
  // Separate Music & Voiceover effects so toggling Background Music ON/OFF
  // NEVER interrupts or restarts scene voiceover narration!
  useEffect(() => {
    if (!currentScene) return;

    const musicEnabled = preferences.musicEnabled ?? true;
    const musicVolume = musicEnabled ? preferences.musicVolume * preferences.masterVolume : 0;

    console.log('[Audio] Scene music update:', {
      nodeId: currentScene.nodeId,
      musicEnabled,
      hasMusic: !!currentScene.backgroundMusic,
      keepPlaying: currentScene.musicKeepPlaying,
    });

    handleMusicChange(
      musicEnabled ? currentScene.backgroundMusic : undefined,
      musicEnabled ? currentScene.musicKeepPlaying : false,
      musicVolume
    );
  }, [currentScene?.nodeId, currentScene?.backgroundMusic, preferences.musicEnabled]);

  useEffect(() => {
    if (!currentScene) return;
    const voiceVolume = preferences.voiceVolume * preferences.masterVolume;

    handleVoiceover(
      currentScene.voiceover,
      currentScene.voiceoverAutoplay,
      voiceVolume
    );
  }, [currentScene?.nodeId, currentScene?.voiceover]);

  /**
   * Update volume when preferences change (live updates Music, Voiceover, and streaming TTS!)
   */
  useEffect(() => {
    const state = audioStateRef.current;
    const musicEnabled = preferences.musicEnabled ?? true;
    const musicVolume = musicEnabled ? preferences.musicVolume * preferences.masterVolume : 0;
    const voiceVolume = preferences.voiceVolume * preferences.masterVolume;

    if (state.currentMusic && !state.isFading) {
      state.currentMusic.volume(musicVolume);
    }
    if (state.voiceover) {
      state.voiceover.volume(voiceVolume);
    }
    if (ttsPlayerRef.current) {
      ttsPlayerRef.current.setVolume(voiceVolume);
    }
  }, [preferences.musicEnabled, preferences.musicVolume, preferences.voiceVolume, preferences.masterVolume]);

  // Auto-match ambient RPG background music once for existing scenes that have no
  // track yet (e.g. scenes played before the music endpoint fix) when Music is ON.
  const autoMusicCheckedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const musicEnabled = preferences.musicEnabled ?? true;
    if (!musicEnabled || !openWorldMode || !currentScene?.nodeId) return;
    if (currentScene.backgroundMusic || audioStateRef.current.currentMusic) return;
    if (currentScene.backgroundImage?.includes('dreamroom')) return;
    if (autoMusicCheckedRef.current.has(currentScene.nodeId)) return;

    const targetNodeId = currentScene.nodeId;
    const timer = setTimeout(async () => {
      const cur = usePlayerStore.getState().currentScene;
      const prefs = usePlayerStore.getState().preferences;
      if (!(prefs.musicEnabled ?? true)) return;
      if (!cur || cur.nodeId !== targetNodeId || cur.backgroundMusic || audioStateRef.current.currentMusic) return;

      // Also check if the underlying project node has a lazy `asset:` music ref
      const proj = useProjectStore.getState().currentProject;
      const node = proj?.nodes.find((n) => n.id === targetNodeId);
      const existingNodeMusic = (node?.data as any)?.backgroundMusic;
      if (existingNodeMusic) return;

      autoMusicCheckedRef.current.add(targetNodeId);
      const summary = String((node?.data as any)?.summary || cur.storyText || '').replace(/\s+/g, ' ').trim();
      const query = summary.slice(0, 140) || 'atmospheric cinematic ambient background';
      console.log(`[Audio] Auto-matching ambient RPG music for scene ${targetNodeId}: "${query.slice(0, 60)}..."`);
      const res = await searchAndAssignMusic(query);
      if (!res?.dataUrl) return;

      const liveCur = usePlayerStore.getState().currentScene;
      if (liveCur && liveCur.nodeId === targetNodeId && !liveCur.backgroundMusic) {
        usePlayerStore.getState().setCurrentScene({
          ...liveCur,
          backgroundMusic: getBlobUrl(res.dataUrl),
          musicKeepPlaying: true,
        });
      }
      const ps = useProjectStore.getState();
      const liveNode = ps.currentProject?.nodes.find((n) => n.id === targetNodeId);
      if (liveNode && liveNode.type === 'scene' && !(liveNode.data as any)?.backgroundMusic) {
        const unsup = suppressHistoryRecording();
        ps.updateNode(targetNodeId, {
          data: {
            ...(liveNode.data as any),
            backgroundMusic: res.dataUrl,
            musicKeepPlaying: true,
            musicTrackId: res.metadata.row_id,
            musicTrackTitle: res.metadata.title,
          },
        } as any);
        unsup();
        persistCheckpointRef.current?.('auto-music');
      }
    }, 900);

    return () => clearTimeout(timer);
  }, [currentScene?.nodeId, currentScene?.backgroundMusic, openWorldMode, preferences.musicEnabled]);

  // ── CONTINUOUS AUTO-SAVE CHECKPOINT ENGINE ──────────────────────────────────
  // Serializes overlapping saves so text-ready, scene-advance, image-ready, and
  // music-ready checkpoints NEVER race or drop data when Android closes the app.
  const checkpointInFlightRef = useRef(false);
  const checkpointPendingRef = useRef(false);
  const persistCheckpointRef = useRef<((reason: string) => void) | null>(null);

  const persistCheckpoint = useCallback((reason: string) => {
    if (checkpointInFlightRef.current) {
      checkpointPendingRef.current = true;
      return;
    }
    checkpointInFlightRef.current = true;
    (async () => {
      try {
        console.log(`[AdventureEngine] Continuous checkpoint save (${reason})...`);
        await usePlayerStore.getState().autosave();
        const ps = useProjectStore.getState();
        if (ps.currentProject) {
          await ps.saveAndOffloadAssets();
        }
      } catch (err) {
        console.warn(`[AdventureEngine] Checkpoint save (${reason}) failed:`, err);
      } finally {
        checkpointInFlightRef.current = false;
        if (checkpointPendingRef.current) {
          checkpointPendingRef.current = false;
          persistCheckpoint('queued-followup');
        }
      }
    })();
  }, []);
  persistCheckpointRef.current = persistCheckpoint;

  // Flush save ONLY when dirty on background/close, AND auto-pull newer scenes
  // from other devices whenever the user returns to this browser tab or mobile app!
  const lastFocusSyncRef = useRef<number>(0);

  useEffect(() => {
    const syncLatestFromServer = async () => {
      if (!projectId) return;
      const now = Date.now();
      if (now - lastFocusSyncRef.current < 4000) return;
      lastFocusSyncRef.current = now;

      try {
        const serverProj = await loadProjectFromServer(projectId);
        if (!serverProj) return;
        const ps = useProjectStore.getState();
        const localProj = ps.currentProject;
        if (!localProj || localProj.id !== projectId) return;

        const localIds = new Set((localProj.nodes || []).map((n) => n.id));
        const serverOnly = (serverProj.nodes || []).filter((n) => !localIds.has(n.id));
        const serverNewerText = (serverProj.nodes || []).some((sn: any) => {
          const ln: any = localProj.nodes.find((x) => x.id === sn.id);
          return ln && typeof sn.data?.storyText === 'string' && typeof ln.data?.storyText === 'string' && sn.data.storyText.length > ln.data.storyText.length + 5;
        });

        if (serverOnly.length > 0 || serverNewerText) {
          console.log(`[AdventureEngine] Detected ${serverOnly.length} newer scene(s) from another device on tab focus — merging live!`);
          const { merged, localOnlyCount } = mergeLocalAndServerProjects(localProj, serverProj);
          const unsup = suppressHistoryRecording();
          useProjectStore.setState((state: any) => {
            state.currentProject = merged;
            state.isDirty = false;
          });
          usePlayerStore.setState({ project: merged });
          unsup();
          // Refresh current scene display if its text grew (e.g. Quick Mode reply on another device)
          const curId = usePlayerStore.getState().session?.currentNodeId;
          if (curId && serverNewerText) {
            const updatedNode = merged.nodes.find((n) => n.id === curId);
            if (updatedNode && updatedNode.type === 'scene') {
              const liveCur = usePlayerStore.getState().currentScene;
              if (liveCur && liveCur.nodeId === curId) {
                setCurrentScene({ ...liveCur, storyText: (updatedNode.data as any).storyText });
              }
            }
          }
          setSyncNotice({
            message: localOnlyCount > 0
              ? `Synced & merged ${serverOnly.length} scene(s) from another device alongside ${localOnlyCount} local scene(s) — both branches preserved!`
              : `Synced ${serverOnly.length || 'updated'} newer scene(s) from another device!`,
            hasNewerScenes: serverOnly.length > 0,
          });
        }
      } catch (err) {
        console.warn('[AdventureEngine] Focus sync check failed (offline?):', err);
      }
    };

    const unsubMerge = onSyncMergeNotice((notice) => {
      if (notice.projectId !== projectId) return;
      const unsup = suppressHistoryRecording();
      useProjectStore.setState((state: any) => {
        state.currentProject = notice.mergedData;
        state.isDirty = false;
      });
      usePlayerStore.setState({ project: notice.mergedData });
      unsup();
      setSyncNotice({
        message: notice.conflictWarning,
        hasNewerScenes: notice.serverOnlyCount > 0,
      });
    });

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (useProjectStore.getState().isDirty) {
          persistCheckpoint('app-background');
        }
      } else if (document.visibilityState === 'visible') {
        syncLatestFromServer();
      }
    };
    const onFocus = () => { syncLatestFromServer(); };
    const onPageHide = () => {
      if (useProjectStore.getState().isDirty) {
        persistCheckpoint('pagehide');
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onPageHide);
    // Also check once shortly after mount in case we entered from a stale in-memory tab
    const initSyncTimer = setTimeout(syncLatestFromServer, 700);
    return () => {
      clearTimeout(initSyncTimer);
      unsubMerge();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [persistCheckpoint, projectId, setCurrentScene]);

  /**
   * Cleanup all audio on component unmount
   */
  useEffect(() => {
    return () => {
      const state = audioStateRef.current;
      console.log('[Audio] Cleanup on unmount');

      if (state.currentMusic) {
        state.currentMusic.stop();
        state.currentMusic.unload();
        state.currentMusic = null;
      }
      if (state.nextMusic) {
        state.nextMusic.stop();
        state.nextMusic.unload();
        state.nextMusic = null;
      }
      if (state.voiceover) {
        state.voiceover.stop();
        state.voiceover.unload();
        state.voiceover = null;
      }
      state.currentMusicUrl = null;
      state.isFading = false;

      // DIAGNOSTIC: Force-unload any orphaned Howl instances from the registry
      for (const howl of audioRegistryRef.current) {
        try { howl.stop(); howl.unload(); } catch {}
      }
      audioRegistryRef.current.clear();
      // R3 FIX: Clear URL-based Howl cache on unmount
      howlCacheRef.current.clear();

      // Release player-mode blob URLs and thumbnails on unmount.
      // This ensures memory is freed even if the user navigates away
      // without going through endGame() (e.g., browser back button).
      clearThumbnailCache();
      clearOwContextStore();
      console.log('[AdventureEngine] Cleared thumbnail cache and OW context store on unmount');
    };
  }, []);

  // DIAGNOSTIC: Expose audio and listener audit functions on window
  useEffect(() => {
    (window as any).__audioAudit = () => {
      const registry = audioRegistryRef.current;
      const state = audioStateRef.current;
      const result = {
        totalCreated: registry.size,
        currentMusic: state.currentMusic ? 'playing' : 'none',
        voiceover: state.voiceover ? 'playing' : 'none',
        isFading: state.isFading,
        orphanedInstances: registry.size - (state.currentMusic ? 1 : 0) - (state.voiceover ? 1 : 0),
      };
      console.log('[AudioAudit]', result);
      return result;
    };

    (window as any).__listenerAudit = () => {
      const counts = listenerCountRef.current;
      const result = {
        totalAdded: counts.added,
        totalRemoved: counts.removed,
        leaked: counts.added - counts.removed,
      };
      console.log('[ListenerAudit]', result);
      return result;
    };

    return () => {
      delete (window as any).__audioAudit;
      delete (window as any).__listenerAudit;
    };
  }, []);

  // ── R2 FIX: PERIODIC BLOB HARD-REVOCATION ────────────────────
  // During extended play sessions, soft-evicted blob URLs accumulate
  // native memory (the browser keeps the underlying blob data alive
  // until URL.revokeObjectURL() is called). The B4 fix only revokes
  // after an OW scene save — this timer ensures revocation also happens
  // during non-OW play or when OW saves fail silently.
  //
  // Every 30 seconds, we collect blob URLs for current + recent scenes
  // + all entities, then hard-revoke everything else.
  useEffect(() => {
    if (!session) return;

    const id = setInterval(() => {
      const proj = useProjectStore.getState().currentProject;
      if (!proj) return;

      const retainSet = new Set<string>();

      // Retain ALL scene blob URLs in the project — not just recent ones.
      // Hard-revoking blob URLs that are still referenced by project nodes
      // causes permanent image loss: rehydrateForSave() can't convert a
      // revoked blob URL back to base64, so it writes '' to IndexedDB.
      // Soft-eviction (removing from blobStore Map) is enough to reduce
      // JS heap usage; the native blob memory is manageable (~2MB/image).
      for (const node of proj.nodes) {
        if (node.type !== 'scene') continue;
        const data = node.data as Record<string, unknown>;
        for (const f of ['backgroundImage', 'backgroundMusic', 'voiceoverAudio']) {
          const v = data[f];
          if (typeof v === 'string' && v.startsWith('blob:')) retainSet.add(v);
        }
      }

      // Retain ALL entity assets (needed for image generation reference)
      for (const entity of (proj.entities || [])) {
        for (const f of ['referenceImage', 'referenceVoice', 'defaultMusic'] as const) {
          const v = (entity as any)[f];
          if (typeof v === 'string' && v.startsWith('blob:')) retainSet.add(v);
        }
      }

      const revoked = revokeStaleEvictions(retainSet);
      if (revoked > 0) {
        console.log(`[AdventureEngine] Periodic revocation: freed ${revoked} stale blob URLs`);
      }
    }, 30_000);

    return () => clearInterval(id);
    // Only re-create the interval when a session starts/ends (not on every scene change).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!session]);

  // ── TTS State Management ──────────────────────────────────────
  // Tracks TTS generation + playback so we can:
  //   1. Start TTS as soon as OW text is ready (before scene transition)
  //   2. Show accurate speaker icon state (idle/loading/playing)
  //   3. Prevent double playback when voiceover URL lands on the scene
  const ttsPlayerRef = useRef<TTSPlayer | null>(null);
  const ttsHandleRef = useRef<{ cancel: () => void } | null>(null);
  const streamingTtsRef = useRef<StreamingTTSSession | null>(null);
  const ttsNodeRef = useRef<string | null>(null);  // nodeId that TTS is generating for
  const [ttsState, setTtsState] = useState<'idle' | 'loading' | 'playing' | 'disabled'>('idle');
  const [ttsWarning, setTtsWarning] = useState<string | null>(null);
  const ttsWarningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showTtsWarning = useCallback((msg: string) => {
    setTtsWarning(msg);
    if (ttsWarningTimerRef.current) clearTimeout(ttsWarningTimerRef.current);
    ttsWarningTimerRef.current = setTimeout(() => setTtsWarning(null), 10_000);
  }, []);

  // Early TTS + Seamless Streaming Transition refs:
  // Allow TTS to start the instant "sceneText" finishes streaming (while metadata JSON is still completing)
  // and bind its finished audio to the newly created scene node once onComplete creates it.
  const earlyTtsStartedRef = useRef(false);
  const earlyTtsTargetNodeRef = useRef<string | null>(null);
  const earlyTtsPendingAudioRef = useRef<string | null>(null);
  // Set true right before seamlessly advancing into a freshly streamed OW scene so DialogBox
  // displays it immediately (textSpeed=0) instead of re-typing from char 0!
  const owJustStreamedRef = useRef(false);

  /**
   * Start TTS for given text, targeting a specific scene node.
   * Can be called before the scene is even displayed (early-start when sceneText closes!).
   */
  const startTTS = useCallback((text: string, targetNodeId: string, opts?: { preserveNodeAudio?: boolean; force?: boolean }) => {
    const settings = useImageGenStore.getState();
    // Server manages OpenRouter (google/gemini-3.8-flash-lite-tts) & Gemini TTS credentials
    if (!settings.tts.enabled && !opts?.force) return;
    if (!text || text.trim().length < 5) return;

    const preserveNodeAudio = !!opts?.preserveNodeAudio;
    // Don't re-generate if already generating full scene TTS for this node (Quick Replies always interrupt cleanly)
    if (!preserveNodeAudio && ttsNodeRef.current === targetNodeId) return;

    // Cancel previous TTS, incremental streaming TTS & pre-recorded voiceover cleanly
    streamingTtsRef.current?.cancel();
    streamingTtsRef.current = null;
    ttsHandleRef.current?.cancel();
    ttsPlayerRef.current?.stop();
    setTtsWarning(null);
    if (audioStateRef.current.voiceover) {
      try {
        audioStateRef.current.voiceover.stop();
        audioStateRef.current.voiceover.unload();
      } catch {}
      audioStateRef.current.voiceover = null;
    }

    ttsNodeRef.current = preserveNodeAudio ? `${targetNodeId}_quick_${Date.now()}` : targetNodeId;
    setTtsState('loading');

    const voiceVolume = (preferences.voiceVolume ?? 1) * (preferences.masterVolume ?? 1);
    const player = new TTSPlayer(voiceVolume, () => {
      // Only transition to idle once the LAST queued chunk has truly finished playing!
      setTtsState('idle');
      ttsNodeRef.current = null;
      if (player.playErrorCount > 0) {
        showTtsWarning(
          `TTS: ${player.playErrorCount} audio segment(s) had a playback issue (${player.lastPlayError || 'audio interrupted'}).`
        );
      }
    });
    ttsPlayerRef.current = player;
    const projectEntities = useProjectStore.getState().currentProject?.entities || [];

    console.log(`[TTS] Starting resilient chunked multi-voice TTS for ${preserveNodeAudio ? 'quick reply in ' : 'node '}${targetNodeId}`);

    const handle = streamTTS(
      text,
      // onChunkReady — enqueue for sequential playback
      (chunk) => {
        console.log(`[TTS] Chunk ${chunk.index} ready (${chunk.speaker || 'Narrator'} / ${chunk.voice || 'default'})`);
        setTtsState('playing');
        player.enqueue(chunk.dataUrl, `${chunk.speaker || 'Narrator'} #${chunk.index}`);
      },
      // onAllDone — store final concatenated audio on the scene node (unless quick-reply segment)
      (finalDataUrl) => {
        const resolvedNodeId =
          targetNodeId === '__early_ow__'
            ? earlyTtsTargetNodeRef.current
            : targetNodeId;

        console.log(`[TTS] All chunks generated (${preserveNodeAudio ? 'quick reply' : resolvedNodeId || 'early-ow-pending'})`);
        player.markStreamComplete();

        if (preserveNodeAudio) return;

        // If early TTS finished even before metadata JSON completed & created the node, stash it!
        if (!resolvedNodeId) {
          earlyTtsPendingAudioRef.current = finalDataUrl;
          return;
        }

        // Store on the project node (field is `voiceoverAudio` in SceneNode type)
        const projStore = useProjectStore.getState();
        const node = projStore.currentProject?.nodes.find(n => n.id === resolvedNodeId);
        if (node) {
          projStore.updateNode(resolvedNodeId, {
            data: { ...(node.data as any), voiceoverAudio: finalDataUrl, voiceoverAutoplay: true },
          } as any);
          console.log(`[TTS] Voiceover saved on node ${resolvedNodeId} (${Math.round(finalDataUrl.length / 1024)}KB)`);
          persistCheckpointRef.current?.('tts-ready');
        }
        // Update player store scene — set voiceover but DON'T autoplay now (chunks already played).
        const playerScene = usePlayerStore.getState().currentScene;
        if (playerScene && playerScene.nodeId === resolvedNodeId) {
          usePlayerStore.getState().setCurrentScene({
            ...playerScene,
            voiceover: getBlobUrl(finalDataUrl),
            voiceoverAutoplay: false,
          });
        }
      },
      projectEntities,
      (warningMsg) => {
        showTtsWarning(warningMsg);
        player.markStreamComplete();
      }
    );

    // Ensure player.markStreamComplete() always runs even if all chunks failed
    handle.finalAudio.finally(() => {
      player.markStreamComplete();
    });

    ttsHandleRef.current = handle;
  }, [preferences.voiceVolume, preferences.masterVolume, showTtsWarning]);

  /**
   * Create an incremental sentence-level StreamingTTSSession that begins
   * generating & playing speech the instant the FIRST >= 8-word sentence
   * streams from the story writer (while the rest of the scene is still writing!).
   */
  const createLiveStreamingTTS = useCallback(
    (targetNodeId: string, opts?: { preserveNodeAudio?: boolean }): StreamingTTSSession | null => {
      const settings = useImageGenStore.getState();
      if (!settings.tts.enabled) return null;

      const preserveNodeAudio = !!opts?.preserveNodeAudio;
      streamingTtsRef.current?.cancel();
      streamingTtsRef.current = null;
      ttsHandleRef.current?.cancel();
      ttsPlayerRef.current?.stop();
      setTtsWarning(null);
      if (audioStateRef.current.voiceover) {
        try {
          audioStateRef.current.voiceover.stop();
          audioStateRef.current.voiceover.unload();
        } catch {}
        audioStateRef.current.voiceover = null;
      }

      ttsNodeRef.current = preserveNodeAudio ? `${targetNodeId}_quick_${Date.now()}` : targetNodeId;
      const voiceVolume = (preferences.voiceVolume ?? 1) * (preferences.masterVolume ?? 1);
      const projectEntities = useProjectStore.getState().currentProject?.entities || [];

      const session = createStreamingTTSSession({
        entities: projectEntities,
        volume: voiceVolume,
        minWordsFirstChunk: 8,
        onStateChange: (st) => {
          setTtsState(st);
          if (st === 'idle') ttsNodeRef.current = null;
        },
        onAllGenerated: (finalDataUrl) => {
          if (preserveNodeAudio) return;
          const resolvedNodeId =
            targetNodeId === '__early_ow__' ? earlyTtsTargetNodeRef.current : targetNodeId;
          if (!resolvedNodeId) {
            earlyTtsPendingAudioRef.current = finalDataUrl;
            return;
          }
          const projStore = useProjectStore.getState();
          const node = projStore.currentProject?.nodes.find((n) => n.id === resolvedNodeId);
          if (node) {
            projStore.updateNode(resolvedNodeId, {
              data: { ...(node.data as any), voiceoverAudio: finalDataUrl, voiceoverAutoplay: true },
            } as any);
            persistCheckpointRef.current?.('tts-ready');
          }
          const playerScene = usePlayerStore.getState().currentScene;
          if (playerScene && playerScene.nodeId === resolvedNodeId) {
            usePlayerStore.getState().setCurrentScene({
              ...playerScene,
              voiceover: getBlobUrl(finalDataUrl),
              voiceoverAutoplay: false,
            });
          }
        },
        onWarning: (warningMsg) => showTtsWarning(warningMsg),
      });

      streamingTtsRef.current = session;
      return session;
    },
    [preferences.voiceVolume, preferences.masterVolume, showTtsWarning]
  );

  /** Stop any active TTS generation and playback */
  const stopTTS = useCallback(() => {
    streamingTtsRef.current?.cancel();
    streamingTtsRef.current = null;
    ttsHandleRef.current?.cancel();
    ttsPlayerRef.current?.stop();
    ttsHandleRef.current = null;
    ttsPlayerRef.current = null;
    ttsNodeRef.current = null;
    setTtsState('idle');
  }, []);

  /**
   * Toggle TTS / voiceover for the current scene (unified mute/unmute).
   * Stops BOTH streaming TTS and pre-recorded voiceover when muting.
   */
  const handleToggleTTS = useCallback(() => {
    const audioState = audioStateRef.current;
    const voiceoverPlaying = audioState.voiceover && (audioState.voiceover as any).playing?.();

    if (ttsState === 'loading' || ttsState === 'playing' || voiceoverPlaying) {
      // Stop streaming TTS
      stopTTS();
      // Stop pre-recorded voiceover
      if (audioState.voiceover) {
        audioState.voiceover.stop();
        audioState.voiceover.unload();
        audioState.voiceover = null;
      }
    } else {
      // Start TTS for current scene
      if (currentScene) {
        // If scene already has a stored voiceover, play that directly
        if (currentScene.voiceover) {
          if (audioState.voiceover) {
            audioState.voiceover.stop();
            audioState.voiceover.unload();
          }
          const vol = (preferences.voiceVolume ?? 1) * (preferences.masterVolume ?? 1);
          const howl = createHowl(currentScene.voiceover, false, vol);
          if (howl) {
            howl.play();
            audioState.voiceover = howl;
            setTtsState('playing');
            howl.on('end', () => setTtsState('idle'));
          }
        } else {
          startTTS(currentScene.storyText, currentScene.nodeId);
        }
      }
    }
  }, [ttsState, currentScene, stopTTS, startTTS, preferences.voiceVolume, preferences.masterVolume]);

  // Auto-start TTS when entering a NEW scene that doesn't already have voiceover.
  // Skips scenes that already have a voiceover audio file attached.
  useEffect(() => {
    if (!currentScene) return;
    const settings = useImageGenStore.getState();
    if (!settings.tts.enabled || !settings.googleApiKey) return;
    // Skip if already has voiceover (will be handled by audio effect)
    if (currentScene.voiceover) return;
    // Skip if TTS is already running for this node (including early streaming OW TTS)
    if (ttsNodeRef.current === currentScene.nodeId || ttsNodeRef.current === '__early_ow__' || earlyTtsStartedRef.current) return;
    // Skip if OW result is pending — we just stopped TTS in onComplete,
    // don't restart it for the old scene while the user sees "Continue to Next Scene".
    if (owPendingResult) return;

    startTTS(currentScene.storyText, currentScene.nodeId);
  }, [currentScene?.nodeId, startTTS]);

  // Subscribe reactively to TTS enabled setting so turning TTS OFF in Settings
  // IMMEDIATELY stops any active TTS or scene voiceover and skips all future TTS!
  const ttsEnabled = useImageGenStore((s) => s.tts.enabled);

  useEffect(() => {
    if (!ttsEnabled) {
      streamingTtsRef.current?.cancel();
      streamingTtsRef.current = null;
      ttsHandleRef.current?.cancel();
      ttsPlayerRef.current?.stop();
      ttsHandleRef.current = null;
      ttsPlayerRef.current = null;
      ttsNodeRef.current = null;
      setTtsState('idle');
      setTtsWarning(null);
      if (audioStateRef.current.voiceover) {
        try {
          audioStateRef.current.voiceover.stop();
          audioStateRef.current.voiceover.unload();
        } catch {}
        audioStateRef.current.voiceover = null;
      }
    }
  }, [ttsEnabled]);

  // Cleanup TTS on unmount
  useEffect(() => {
    return () => {
      streamingTtsRef.current?.cancel();
      ttsHandleRef.current?.cancel();
      ttsPlayerRef.current?.stop();
      if (ttsWarningTimerRef.current) clearTimeout(ttsWarningTimerRef.current);
    };
  }, []);

  // ── Background image crossfade ─────────────────────────────────
  // When the scene's background image changes, keep the old image visible
  // and crossfade to the new one over 1.5 seconds.
  useEffect(() => {
    const newImage = currentScene?.backgroundImage;
    const oldImage = prevImageRef.current;

    // Same image or initial load — no crossfade needed
    if (newImage === oldImage) return;

    if (oldImage && newImage) {
      // Crossfade: show old image at full opacity, fade new one in
      setPrevImage(oldImage);
      setImageOpacity(0);
      // Small delay to ensure the DOM has rendered the new image at opacity 0
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setImageOpacity(1);
        });
      });
      // Clear the old image after the 2s transition completes (+ 200ms buffer)
      const timer = setTimeout(() => {
        setPrevImage(undefined);
      }, 2200);
      prevImageRef.current = newImage;
      return () => clearTimeout(timer);
    } else if (newImage && !oldImage) {
      // First image or image appearing — fade in
      setImageOpacity(0);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setImageOpacity(1);
        });
      });
      prevImageRef.current = newImage;
    } else if (!newImage && oldImage) {
      // Image removed — keep showing old image (don't go blank)
      setPrevImage(oldImage);
      prevImageRef.current = undefined;
    }
  }, [currentScene?.backgroundImage]);

  // Persist Storyteller chat + "In Story" toggle directly on the active Project
  const persistStorytellerState = useCallback(
    (
      nextMessages: Array<{ role: 'user' | 'assistant'; content: string; timestamp: number; includedInSceneId?: string; appliedActions?: string[] }>,
      nextInclude: boolean,
      reason = 'storyteller-chat'
    ) => {
      const trimmed = nextMessages.slice(-40);
      const unsup = suppressHistoryRecording();
      useProjectStore.setState((state: any) => {
        if (!state.currentProject) return;
        state.currentProject.storytellerChat = trimmed;
        state.currentProject.storytellerIncludeInStory = nextInclude;
        state.isDirty = true;
      });
      unsup();
      persistCheckpointRef.current?.(reason);
    },
    []
  );

  // Hydrate persisted Storyteller chat & toggle whenever a project loads
  const hydratedStProjectRef = useRef<string | null>(null);
  useEffect(() => {
    const liveProj = useProjectStore.getState().currentProject || project;
    if (!liveProj || hydratedStProjectRef.current === liveProj.id) return;
    hydratedStProjectRef.current = liveProj.id;
    if (Array.isArray(liveProj.storytellerChat) && liveProj.storytellerChat.length > 0) {
      setStorytellerMessages(liveProj.storytellerChat);
    } else {
      setStorytellerMessages([]);
    }
    setStorytellerIncludeInStory(liveProj.storytellerIncludeInStory !== false);
  }, [project?.id]);

  // Helper: collect unconsumed Storyteller messages to weave into the next scene/quick reply
  const getPendingStorytellerExchange = useCallback((): Array<{ role: string; content: string }> => {
    if (!storytellerIncludeRef.current) return [];
    const pending = storytellerMessagesRef.current
      .filter((m) => !m.includedInSceneId)
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }));
    return pending;
  }, []);

  // Helper: mark unconsumed Storyteller messages as applied to a generated scene
  const markStorytellerConsumed = useCallback(
    (sceneId: string) => {
      if (!storytellerIncludeRef.current) return;
      const cur = storytellerMessagesRef.current;
      if (!cur.some((m) => !m.includedInSceneId)) return;
      const updated = cur.map((m) => (m.includedInSceneId ? m : { ...m, includedInSceneId: sceneId }));
      setStorytellerMessages(updated);
      persistStorytellerState(updated, storytellerIncludeRef.current, 'storyteller-consumed');
    },
    [persistStorytellerState]
  );

  // Track the last processed node to detect save game loads
  const lastProcessedNodeRef = useRef<string | null>(null);

  /**
   * Helper: log V8 heap usage for memory debugging.
   * Only works in Chrome/Edge (performance.memory API).
   */
  const logHeap = (label: string) => {
    const perf = performance as any;
    if (perf.memory) {
      const usedMB = Math.round(perf.memory.usedJSHeapSize / 1024 / 1024);
      const totalMB = Math.round(perf.memory.totalJSHeapSize / 1024 / 1024);
      const limitMB = Math.round(perf.memory.jsHeapSizeLimit / 1024 / 1024);
      console.log(`[HeapDiag] ${label}: ${usedMB}MB used / ${totalMB}MB total / ${limitMB}MB limit`);
    }
  };

  /**
   * Load project and start game.
   *
   * MEMORY OPTIMIZATION: Previously this loaded the project from IndexedDB
   * TWICE — once via getProject() and again via projStore.loadProject() —
   * creating 2-3 copies of all base64 images in V8 heap simultaneously.
   * With 50+ scenes × 1-3 MB per image = 300+ MB heap spike → OOM.
   *
   * Now: if the project store already has the project loaded (which it does
   * when coming from the editor), we reuse that reference. If not, we load
   * from IndexedDB ONCE and share the same object with both stores.
   */
  useEffect(() => {
    async function loadAndStart() {
      if (!projectId) {
        setError('No project ID provided');
        setIsLoading(false);
        return;
      }

      try {
        setIsLoading(true);
        logHeap('Before project load');

        // ── Step 0: AGGRESSIVE MEMORY CLEANUP before loading ──────────
        // Cancel any pending auto-save — rehydrateForSave() calls
        // structuredClone which can spike memory during transition.
        cancelPendingAutoSave();

        // Clear editor-only caches that aren't needed during play.
        clearThumbnailCache();

        // Clear undo/redo history — not needed during play mode.
        useProjectStore.setState((state: any) => {
          state.history = [];
          state.historyIndex = -1;
        });

        logHeap('After clearing editor caches');

        // ── Step 1: Get the project, avoiding duplicate IndexedDB loads ──
        const projStore = useProjectStore.getState();
        let projectForPlayer: Project;

        if (projStore.currentProject && projStore.currentProject.id === projectId) {
          projectForPlayer = projStore.currentProject;
          console.log('[AdventureEngine] Reusing project from project store');
          logHeap('After reusing project store reference');
        } else {
          const loadedProject = await projectsDB.getProject(projectId);
          if (!loadedProject) {
            setError('Project not found');
            return;
          }
          logHeap('After getProject from IndexedDB');

          // Clean stale blob URLs from previous sessions before processing.
          cleanStaleBlobUrls(loadedProject);

          // Offload base64 assets to blob URLs BEFORE passing to stores.
          const replacements = collectAssetReplacements(loadedProject);
          if (replacements.length > 0) {
            for (const { type, id, field, blobUrl } of replacements) {
              if (type === 'node') {
                const node = loadedProject.nodes.find(n => n.id === id);
                if (node) (node.data as any)[field] = blobUrl;
              } else if (type === 'entity') {
                const entity = (loadedProject.entities || []).find(e => e.id === id);
                if (entity) (entity as any)[field] = blobUrl;
              }
            }
            console.log(`[AdventureEngine] Pre-offloaded ${replacements.length} assets`);
            logHeap('After pre-offloading assets');
          }

          projectForPlayer = loadedProject;
        }

        // ── Step 1b: Strip old constructedContext/constructedSystemPrompt ──
        // These strings grow O(N²) and can be 15-50 MB combined.
        // IMPORTANT: The project store uses Immer which freezes objects in dev
        // mode, so we must strip via an Immer setState (not direct delete).
        {
          let strippedCount = 0;
          let strippedBytes = 0;
          // Check if any nodes have old context strings
          for (const node of projectForPlayer.nodes) {
            if (node.type === 'scene') {
              const data = node.data as Record<string, unknown>;
              if (typeof data.constructedContext === 'string') {
                strippedBytes += (data.constructedContext as string).length;
                strippedCount++;
              }
              if (typeof data.constructedSystemPrompt === 'string') {
                strippedBytes += (data.constructedSystemPrompt as string).length;
              }
            }
          }
          if (strippedCount > 0) {
            // Use Immer-safe mutation through the project store
            const unsuppress = suppressHistoryRecording();
            useProjectStore.setState((state: any) => {
              if (!state.currentProject) return;
              for (const node of state.currentProject.nodes) {
                if (node.type === 'scene') {
                  delete node.data.constructedContext;
                  delete node.data.constructedSystemPrompt;
                }
              }
            });
            unsuppress();
            // Re-read the (now stripped) project
            projectForPlayer = useProjectStore.getState().currentProject || projectForPlayer;
            console.log(`[AdventureEngine] Stripped context from ${strippedCount} nodes (~${Math.round(strippedBytes / 1024)}KB)`);
            logHeap('After stripping old context strings');
          }
        }

        // ── Step 1c: AGGRESSIVE BLOB EVICTION ──
        // The blob store holds ALL scene images as native Blobs. With 50+
        // scenes × 2MB each, that's ~100 MB of native process memory on top
        // of the V8 heap. For play mode, we only need the start scene's
        // assets plus ALL entity reference images (used by the image
        // generation API for visual consistency). Everything else is safely
        // in IndexedDB and will be re-created if we return to the editor.
        {
          const startNodeId = startNodeParam || projectForPlayer.settings.startNodeId || '';
          const startNode = projectForPlayer.nodes.find(n => n.id === startNodeId);
          const retainSet = new Set<string>();

          // Keep the start scene's assets
          if (startNode && startNode.type === 'scene') {
            const data = startNode.data as Record<string, unknown>;
            for (const field of ['backgroundImage', 'backgroundMusic', 'voiceoverAudio']) {
              const val = data[field];
              if (typeof val === 'string' && val.startsWith('blob:')) {
                retainSet.add(val);
              }
            }
          }

          // Keep ALL entity reference images — these are needed throughout
          // the OW session for image generation (visual consistency via
          // Gemini reference images). Entity images are typically smaller
          // than scene backgrounds (~512×512 vs 1280×720).
          for (const entity of (projectForPlayer.entities || [])) {
            for (const field of ['referenceImage', 'referenceVoice', 'defaultMusic'] as const) {
              const val = (entity as any)[field];
              if (typeof val === 'string' && val.startsWith('blob:')) {
                retainSet.add(val);
              }
            }
          }

          const evicted = evictBlobsExcept(retainSet);
          if (evicted > 0) {
            console.log(`[AdventureEngine] Evicted ${evicted} non-essential blobs for play mode. Retained: ${retainSet.size} (incl. entity assets)`);
            logHeap('After aggressive blob eviction');
          }
        }

        // ── Step 2: Set up OW mode and project store ──
        if (openWorldParam) {
          setOpenWorldMode(true);
          if (!projStore.currentProject || projStore.currentProject.id !== projectId) {
            useProjectStore.setState((state: any) => {
              state.currentProject = projectForPlayer;
              state.isLoading = false;
              state.isDirty = false;
            });
            console.log('[AdventureEngine] Set project into project store');
          }
        }

        logHeap('Before startGame');

        // ── Step 3: Start the game ──
        // When explicit startNode/mode params are given, use those directly.
        // When entering Open World mode without explicit params, attempt to
        // resume from the most recent save for this project. This lets
        // players jump straight back into their adventure from the Dashboard.
        // ── Helper: find the LAST, MOST RECENT scene at the end of the LONGEST branch ──
        const findDeepestScene = (proj: typeof projectForPlayer): string | null => {
          const latest = findLongestBranchLatestScene(
            proj.nodes,
            proj.edges,
            proj.settings?.startNodeId
          );
          return latest?.id || null;
        };

        // ── Helper: resolve a valid scene node ID with robust fallback ──
        const resolveStartNode = (proj: typeof projectForPlayer, preferredId?: string): string | null => {
          if (preferredId && proj.nodes.some(n => n.id === preferredId)) return preferredId;
          const deepest = findDeepestScene(proj);
          if (deepest) return deepest;
          const settingsId = proj.settings?.startNodeId;
          if (settingsId && proj.nodes.some(n => n.id === settingsId)) return settingsId;
          const firstScene = proj.nodes.find(n => n.type === 'scene');
          if (firstScene) return firstScene.id;
          return proj.nodes[0]?.id || null;
        };

        if (startNodeParam && modeParam === 'continue') {
          const validId = resolveStartNode(projectForPlayer, startNodeParam);
          if (validId) {
            continueFromNode(projectForPlayer, validId);
            // Strip one-shot `?startNode=` from URL & saved route so closing the app
            // after playing forward NEVER jumps back to this old startNode!
            const cleanRoute = `${isCowriteMode ? '/cowrite' : ''}/play/${projectId}?openWorld=1`;
            try { window.history.replaceState(null, '', cleanRoute); } catch {}
            saveLastRoute(cleanRoute);
          } else {
            setError('No valid scene node found in this project');
            return;
          }
        } else if (startNodeParam && modeParam === 'fresh') {
          const validId = resolveStartNode(projectForPlayer, startNodeParam);
          if (validId) {
            startGameFromNode(projectForPlayer, validId);
            const cleanRoute = `${isCowriteMode ? '/cowrite' : ''}/play/${projectId}?openWorld=1`;
            try { window.history.replaceState(null, '', cleanRoute); } catch {}
            saveLastRoute(cleanRoute);
          } else {
            setError('No valid scene node found in this project');
            return;
          }
        } else if (openWorldParam && !startNodeParam) {
          // OW mode: ALWAYS resume at the LAST, MOST RECENT scene on the longest branch
          // (using saved variables if an autosave exists) so reopening the app NEVER
          // loses scenes or jumps back to Scene 1!
          const deepestId = findDeepestScene(projectForPlayer);
          const validId = resolveStartNode(projectForPlayer, deepestId || undefined);
          if (validId) {
            console.log(`[AdventureEngine] OW auto-resume at longest-branch latest scene: ${validId}`);
            continueFromNode(projectForPlayer, validId);
          } else {
            setError('No valid scene node found in this project');
            return;
          }
        } else {
          startGame(projectForPlayer);
        }

        logHeap('After startGame');
      } catch (err) {
        console.error('[AdventureEngine] Failed to load project:', err);
        setError('Failed to load game');
      } finally {
        setIsLoading(false);
      }
    }

    loadAndStart();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, startNodeParam, modeParam, openWorldParam]);

  /**
   * Process a node (the game loop)
   */
  const processNode = useCallback(
    (proj: Project, nodeId: string) => {
      console.log('[AdventureEngine] Processing node:', nodeId);

      // Find the node
      const node = proj.nodes.find((n) => n.id === nodeId);

      if (!node) {
        // Attempt recovery: find any valid scene node to jump to instead of crashing.
        // This handles corrupted startNodeIds from ZIP imports and old saves.
        console.warn(`[AdventureEngine] Node not found: "${nodeId}" — attempting recovery`);
        const fallbackScene = proj.nodes.find(n => n.type === 'scene');
        if (fallbackScene && fallbackScene.id !== nodeId) {
          console.log(`[AdventureEngine] Recovered: jumping to fallback scene "${fallbackScene.label}" (${fallbackScene.id})`);
          usePlayerStore.getState().setCurrentNodeId(fallbackScene.id);
          return; // The useEffect watching session.currentNodeId will re-trigger processNode
        }
        // No scene nodes at all — show error
        console.error('[AdventureEngine] No scene nodes found in project — cannot recover');
        setError('No scene nodes found in this project. Add a scene in the editor first.');
        return;
      }

      // Handle different node types
      switch (node.type) {
        case 'scene':
          // Scene node - display content and wait for input
          displayScene(proj, node as SceneNode);
          break;

        case 'modifier': {
          // Modifier node - apply variable changes and continue
          const modNode = node as ModifierNode;
          const { mode, targetVariable } = modNode.data;
          const currentSession = usePlayerStore.getState().session;

          if (currentSession && targetVariable) {
            const currentValue = currentSession.variables[targetVariable];
            let newValue: number | string | boolean = currentValue as number;

            console.log('[AdventureEngine] Applying modifier:', {
              mode,
              targetVariable,
              currentValue,
            });

            switch (mode) {
              case 'math': {
                // Math mode: perform arithmetic operations
                const { mathOperation, mathValue, mathValueIsVariable } = modNode.data;
                if (mathOperation !== undefined && mathValue !== undefined) {
                  // Get the operand value (from variable or literal)
                  let operand: number;
                  if (mathValueIsVariable && typeof mathValue === 'string') {
                    operand = (currentSession.variables[mathValue] as number) || 0;
                  } else {
                    operand = typeof mathValue === 'number' ? mathValue : parseFloat(String(mathValue)) || 0;
                  }

                  // Current value must be a number
                  const baseValue = typeof currentValue === 'number' ? currentValue : 0;

                  // Apply the operation
                  switch (mathOperation) {
                    case 'add':
                      newValue = baseValue + operand;
                      break;
                    case 'subtract':
                      newValue = baseValue - operand;
                      break;
                    case 'multiply':
                      newValue = baseValue * operand;
                      break;
                    case 'divide':
                      newValue = operand !== 0 ? baseValue / operand : baseValue;
                      break;
                  }
                  console.log('[AdventureEngine] Math:', { baseValue, mathOperation, operand, newValue });
                }
                break;
              }

              case 'set': {
                // Set mode: assign a value directly
                const { setValue, setValueIsVariable } = modNode.data;
                if (setValue !== undefined) {
                  if (setValueIsVariable && typeof setValue === 'string') {
                    // Get value from another variable
                    newValue = currentSession.variables[setValue] as number | string | boolean;
                  } else {
                    // Use the literal value
                    newValue = setValue;
                  }
                  console.log('[AdventureEngine] Set:', { setValue, newValue });
                }
                break;
              }

              case 'random': {
                // Random mode: generate a random number between min and max
                const { randomMin = 0, randomMax = 100 } = modNode.data;
                newValue = Math.floor(Math.random() * (randomMax - randomMin + 1)) + randomMin;
                console.log('[AdventureEngine] Random:', { randomMin, randomMax, newValue });
                break;
              }
            }

            // Apply the update to the store
            updateVariable(targetVariable, newValue);
            console.log('[AdventureEngine] Variable updated:', { targetVariable, newValue });
          }

          const modifierNext = findNextNode(proj, nodeId, 'default');
          if (modifierNext) {
            processNode(proj, modifierNext);
          }
          break;
        }

        case 'choice':
          // Choice node - evaluate condition and branch
          console.log('[AdventureEngine] Choice node, evaluating...');
          // For now, always take success path (full implementation would evaluate condition)
          const choiceNext = findNextNode(proj, nodeId, 'success');
          if (choiceNext) {
            processNode(proj, choiceNext);
          }
          break;

        default:
          console.warn('[AdventureEngine] Unknown node type:', node.type);
      }
    },
    [setCurrentScene, updateVariable]
  );

  /**
   * Process nodes when session.currentNodeId changes
   * This handles:
   * 1. Initial game start - when startGame sets the first node
   * 2. Save game loads - when loadGame restores a saved position
   *
   * By using an effect, we ensure React has committed the state updates
   * before we try to render the scene (fixes first node not rendering).
   */
  useEffect(() => {
    if (!project || !session) return;

    // Process node if it differs from what we last processed
    if (session.currentNodeId && session.currentNodeId !== lastProcessedNodeRef.current) {
      console.log('[AdventureEngine] Processing node:', session.currentNodeId);
      processNode(project, session.currentNodeId);
      lastProcessedNodeRef.current = session.currentNodeId;
    }
  }, [project, session?.currentNodeId, processNode]);

  /**
   * Interpolate variables in text
   * Replaces {{variableName}} with actual variable values
   *
   * Examples:
   * - "Hello {{playerName}}!" -> "Hello John!"
   * - "You have {{gold}} gold coins." -> "You have 50 gold coins."
   * - "{{customMessage}}" -> (entire content from string variable)
   */
  const interpolateVariables = (text: string): string => {
    if (!text) return text;

    const currentSession = usePlayerStore.getState().session;
    if (!currentSession) return text;

    // Replace all {{variableName}} patterns with actual values
    // Supports variable names with letters, numbers, underscores, and hyphens
    return text.replace(/\{\{([\w-]+)\}\}/g, (match, varName) => {
      const value = currentSession.variables[varName];
      if (value === undefined) {
        console.warn(`[AdventureEngine] Variable not found: ${varName}`);
        return match; // Keep original if variable not found
      }
      // Convert to string representation
      if (typeof value === 'boolean') {
        return value ? 'Yes' : 'No';
      }
      if (Array.isArray(value)) {
        return value.join(', ');
      }
      return String(value);
    });
  };

  /**
   * Display a scene node
   */
  const displayScene = (proj: Project, node: SceneNode) => {
    owJustStreamedRef.current = false;
    // Interpolate variables in story text and speaker name
    const interpolatedStoryText = interpolateVariables(node.data.storyText);
    const interpolatedSpeakerName = node.data.speakerName
      ? interpolateVariables(node.data.speakerName)
      : undefined;

    const rawBg = node.data.backgroundImage;
    const rawMusic = node.data.backgroundMusic;
    const rawVoice = node.data.voiceoverAudio;

    const sceneData: SceneDisplayData = {
      nodeId: node.id,
      backgroundImage: rawBg && !rawBg.startsWith('asset:') ? getBlobUrl(rawBg) : undefined,
      speakerName: interpolatedSpeakerName,
      storyText: interpolatedStoryText,
      choices: (node.data.choices || []).map((choice) => ({
        id: choice.id,
        label: interpolateVariables(
          typeof choice.label === 'string' ? choice.label
          : typeof choice.label === 'object' && choice.label !== null
            ? ((choice.label as any).label || (choice.label as any).text || JSON.stringify(choice.label))
            : String(choice.label ?? '')
        ),
        icon: choice.icon,
        isAvailable: true,
        targetNodeId: findNextNode(proj, node.id, choice.id) || undefined,
      })),
      backgroundMusic: rawMusic && !rawMusic.startsWith('asset:') ? getBlobUrl(rawMusic) : undefined,
      musicKeepPlaying: node.data.musicKeepPlaying,
      voiceover: rawVoice && !rawVoice.startsWith('asset:') ? getBlobUrl(rawVoice) : undefined,
      voiceoverAutoplay: node.data.voiceoverAutoplay,
    };

    setCurrentScene(sceneData);

    // Lazily hydrate any `asset:<id>` media on-demand (supports 10,000+ scene projects smoothly!)
    if (
      rawBg?.startsWith('asset:') ||
      rawMusic?.startsWith('asset:') ||
      rawVoice?.startsWith('asset:')
    ) {
      const targetNodeId = node.id;
      Promise.all([
        rawBg?.startsWith('asset:') ? projectsDB.ensureAssetBlobUrl(rawBg, proj.id) : Promise.resolve(''),
        rawMusic?.startsWith('asset:') ? projectsDB.ensureAssetBlobUrl(rawMusic, proj.id) : Promise.resolve(''),
        rawVoice?.startsWith('asset:') ? projectsDB.ensureAssetBlobUrl(rawVoice, proj.id) : Promise.resolve(''),
      ]).then(([bgUrl, musicUrl, voiceUrl]) => {
        const cur = usePlayerStore.getState().currentScene;
        if (!cur || cur.nodeId !== targetNodeId) return;
        const patch: Partial<SceneDisplayData> = {};
        if (bgUrl) patch.backgroundImage = bgUrl;
        if (musicUrl) patch.backgroundMusic = musicUrl;
        if (voiceUrl) patch.voiceover = voiceUrl;
        if (Object.keys(patch).length > 0) {
          usePlayerStore.getState().setCurrentScene({ ...cur, ...patch });
        }
      }).catch(() => {});
    }

    // Extract curiosity facts and character mind states from the stored
    // AI response (if any). This enables the Curiosity and Character Lens
    // panels to work for previously generated scenes, not just new ones.
    const storedAiResponse = node.data.aiResponse || (node.data as any).aiResponse;
    if (typeof storedAiResponse === 'string' && storedAiResponse.trim()) {
      try {
        // Strip markdown code fences if present — the AI sometimes wraps
        // JSON in ```json ... ``` blocks (especially via HyprLab/Claude).
        let jsonStr = storedAiResponse.trim();
        if (jsonStr.startsWith('```')) {
          jsonStr = jsonStr.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
        }
        const parsed = JSON.parse(jsonStr);
        if (parsed.curiosityFacts && Array.isArray(parsed.curiosityFacts)) {
          setCuriosityFacts(parsed.curiosityFacts);
        }
        if (parsed.characterMindStates && typeof parsed.characterMindStates === 'object') {
          // Normalize mind state keys: the AI may use entity names as keys
          // instead of entity IDs. Map name-based keys to ID-based keys so
          // the CharacterLensPanel (which filters by entity.id) works correctly.
          const rawStates = parsed.characterMindStates as Record<string, any>;
          const normalizedStates: Record<string, any> = {};
          const projectEntities = useProjectStore.getState().currentProject?.entities || [];
          const entityByName = new Map(projectEntities.map(e => [e.name.toLowerCase(), e.id]));
          const entityIdSet = new Set(projectEntities.map(e => e.id));

          for (const [key, value] of Object.entries(rawStates)) {
            if (entityIdSet.has(key)) {
              // Key is already a valid entity ID
              normalizedStates[key] = value;
            } else {
              // Key might be an entity name — try to resolve to an ID
              const resolvedId = entityByName.get(key.toLowerCase());
              if (resolvedId) {
                normalizedStates[resolvedId] = value;
              } else {
                // Keep the original key as fallback (might be a partial match)
                normalizedStates[key] = value;
              }
            }
          }

          console.log('[AE] Extracted characterMindStates from aiResponse:', {
            rawKeys: Object.keys(rawStates),
            normalizedKeys: Object.keys(normalizedStates),
            entityIds: projectEntities.map(e => e.id).slice(0, 10),
            entityNames: projectEntities.map(e => e.name).slice(0, 10),
          });

          setCharacterMindStates(normalizedStates);
        }

        console.log('[AE] Extracted from aiResponse:', {
          hasCuriosity: !!parsed.curiosityFacts,
          curiosityCount: parsed.curiosityFacts?.length,
          hasMindStates: !!parsed.characterMindStates,
          mindStateKeys: Object.keys(parsed.characterMindStates || {}),
        });
      } catch {
        // AI response might not be parseable JSON (legacy scenes) — that's OK
      }
    }

    // Track visited scenes for in-play blob eviction (P2a fix).
    // After each OW scene is saved, evictBlobsExcept() soft-evicts blobs
    // not in the last 3 visited scenes + entity assets. This is done in
    // the post-save block (see saveAndOffloadAssets section), not here.
    if (visitedScenesRef.current[visitedScenesRef.current.length - 1] !== node.id) {
      visitedScenesRef.current.push(node.id);
      // Keep only the last BLOB_RETAIN_COUNT scene IDs
      if (visitedScenesRef.current.length > BLOB_RETAIN_COUNT) {
        visitedScenesRef.current = visitedScenesRef.current.slice(-BLOB_RETAIN_COUNT);
      }
    }
  };

  /**
   * Find the next node based on edge.
   *
   * Matching strategy (in order of priority):
   * 1. Exact match: edge.sourceHandle === choiceId
   * 2. Fallback for generic edges: if the source is a scene with choices,
   *    match generic edges to choices by position index
   * 3. Last resort: any outgoing edge from this source
   */
  const findNextNode = (
    proj: Project,
    sourceId: string,
    handleId: string
  ): string | null => {
    // Always use the freshest project data — the player store's `project`
    // may be stale after OW scene creation. Fall back to the passed proj.
    const freshProj = useProjectStore.getState().currentProject || proj;

    // Priority 1: exact sourceHandle match (properly created edges)
    const exactEdge = freshProj.edges.find(
      (e) => e.source === sourceId && e.sourceHandle === handleId
    );
    if (exactEdge) return exactEdge.target;

    // Priority 2: for scenes with choices, match generic edges by choice index
    const srcNode = freshProj.nodes.find((n) => n.id === sourceId);
    if (srcNode && srcNode.type === 'scene') {
      const choices = ((srcNode.data as any).choices as { id: string }[]) || [];
      const choiceIndex = choices.findIndex((c) => c.id === handleId);
      if (choiceIndex >= 0) {
        // Find generic edges (no sourceHandle or 'default') from this source
        const genericEdges = freshProj.edges.filter(
          (e) =>
            e.source === sourceId &&
            (!e.sourceHandle || e.sourceHandle === 'default')
        );
        if (choiceIndex < genericEdges.length) {
          return genericEdges[choiceIndex].target;
        }
        // If only one generic edge, any choice can use it
        if (genericEdges.length === 1) {
          return genericEdges[0].target;
        }
      }
    }

    // Priority 3: any outgoing edge from this source (last resort)
    const anyEdge = freshProj.edges.find(
      (e) => e.source === sourceId && (!e.sourceHandle || e.sourceHandle === 'default')
    );
    if (anyEdge) return anyEdge.target;

    return null;
  };

  /**
   * Handle choice selection
   */
  const handleChoice = (choiceId: string) => {
    if (!project || !currentScene) return;
    setDialogEditing(false);

    console.log('[AdventureEngine] Choice selected:', choiceId);
    makeChoice(choiceId);

    // Always use the freshest project data (player store's may be stale after OW generation)
    const freshProject = useProjectStore.getState().currentProject || project;

    // In open world mode: if the choice has no connected node, auto-generate
    if (openWorldMode) {
      const nextNodeId = findNextNode(freshProject, currentScene.nodeId, choiceId);
      if (nextNodeId) {
        lastProcessedNodeRef.current = nextNodeId;
        setCurrentNodeId(nextNodeId);
        processNode(freshProject, nextNodeId);
      } else {
        // No connected node — use the choice label as the player's action.
        // Store the existing choice ID so handleAdvanceToOwScene uses it
        // as the sourceHandle instead of creating a duplicate choice.
        const choice = currentScene.choices.find((c) => c.id === choiceId);
        const actionText = choice?.label || 'Continue the story';
        owExistingChoiceRef.current = choiceId;
        console.log('[AdventureEngine] OW: auto-generating from choice:', actionText);
        handleOpenWorldAction(actionText);
      }
      return;
    }

    // Normal mode: find and process next node
    const nextNodeId = findNextNode(freshProject, currentScene.nodeId, choiceId);
    if (nextNodeId) {
      lastProcessedNodeRef.current = nextNodeId;
      setCurrentNodeId(nextNodeId);
      processNode(freshProject, nextNodeId);
    } else {
      console.log('[AdventureEngine] No next node, game may be ending');
    }
  };

  /**
   * Handle text typing complete
   */
  const handleTypingComplete = () => {
    setTyping(false);
  };

  /**
   * Dialog box drag handlers — allow horizontal repositioning
   */
  const handleDialogDragStart = (e: React.MouseEvent) => {
    e.preventDefault();
    dialogDragRef.current = { startX: e.clientX, startOffset: dialogOffsetX };

    const handleMouseMove = (ev: MouseEvent) => {
      if (!dialogDragRef.current) return;
      const delta = ev.clientX - dialogDragRef.current.startX;
      setDialogOffsetX(dialogDragRef.current.startOffset + delta);
    };
    const cleanup = () => {
      dialogDragRef.current = null;
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', cleanup);
      // Remove this cleanup from the active list
      activeDragCleanupRef.current = activeDragCleanupRef.current.filter(fn => fn !== cleanup);
      // DIAGNOSTIC: Track listener removals
      listenerCountRef.current.removed += 2;
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', cleanup);
    // Register cleanup so unmount can remove listeners if mid-drag
    activeDragCleanupRef.current.push(cleanup);
    // DIAGNOSTIC: Track listener additions
    listenerCountRef.current.added += 2;
  };

  /**
   * Dialog box resize handler — drag right edge to change width
   */
  const handleDialogResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    dialogResizeRef.current = { startX: e.clientX, startWidth: dialogWidth };

    const handleMouseMove = (ev: MouseEvent) => {
      if (!dialogResizeRef.current) return;
      const delta = (ev.clientX - dialogResizeRef.current.startX) * 2; // *2 because centered
      const newWidth = Math.max(600, Math.min(2400, dialogResizeRef.current.startWidth + delta));
      setDialogWidth(newWidth);
    };
    const cleanup = () => {
      dialogResizeRef.current = null;
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', cleanup);
      activeDragCleanupRef.current = activeDragCleanupRef.current.filter(fn => fn !== cleanup);
      // DIAGNOSTIC: Track listener removals
      listenerCountRef.current.removed += 2;
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', cleanup);
    activeDragCleanupRef.current.push(cleanup);
    // DIAGNOSTIC: Track listener additions
    listenerCountRef.current.added += 2;
  };

  /**
   * Dialog box height resize — drag up to increase, down to decrease
   */
  const handleDialogHeightStart = (e: React.MouseEvent) => {
    e.preventDefault();
    dialogHeightRef.current = { startY: e.clientY, startHeight: dialogMaxHeight };

    const handleMouseMove = (ev: MouseEvent) => {
      if (!dialogHeightRef.current) return;
      const delta = dialogHeightRef.current.startY - ev.clientY;
      const newHeight = Math.max(150, Math.min(window.innerHeight * 0.85, dialogHeightRef.current.startHeight + delta));
      setDialogMaxHeight(Math.round(newHeight));
    };
    const cleanup = () => {
      dialogHeightRef.current = null;
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', cleanup);
      activeDragCleanupRef.current = activeDragCleanupRef.current.filter(fn => fn !== cleanup);
      // DIAGNOSTIC: Track listener removals
      listenerCountRef.current.removed += 2;
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', cleanup);
    activeDragCleanupRef.current.push(cleanup);
    // DIAGNOSTIC: Track listener additions
    listenerCountRef.current.added += 2;
  };

  // Cleanup any active drag listeners on unmount — prevents listener leaks
  // when the component unmounts while the user is mid-drag.
  useEffect(() => {
    return () => {
      for (const cleanup of activeDragCleanupRef.current) {
        cleanup();
      }
      activeDragCleanupRef.current = [];
    };
  }, []);

  /**
   * Handle inline text edits from the dialog box.
   * Updates both the player store's current scene and the persisted project node
   * so edits survive navigation and feed into the AI context.
   */
  const handleSceneTextEdit = useCallback((newText: string) => {
    if (!currentScene) return;
    // Update player store scene (immediate display)
    setCurrentScene({ ...currentScene, storyText: newText });
    // Persist to project node so it's saved to DB and included in AI context
    const projStore = useProjectStore.getState();
    const node = projStore.currentProject?.nodes.find(n => n.id === currentScene.nodeId);
    if (node) {
      projStore.updateNode(currentScene.nodeId, {
        data: { ...node.data, storyText: newText },
      } as any);
    }
  }, [currentScene, setCurrentScene]);

  /**
   * PERSIST OW SCENE NODE
   * Creates a real scene node + edge in the project store immediately when
   * the AI result arrives. This ensures the node exists BEFORE the "Continue
   * to Next Scene" button appears, so clicking the button just transitions
   * to a node that is already saved.
   *
   * @param result - The AI-generated scene result
   * @param sourceNodeId - The node the player was on when they initiated the action
   * @returns { nodeId, sourceChoiceId } or null on failure
   */
  const persistOwSceneNode = (result: OpenWorldResult, sourceNodeId: string): { nodeId: string; sourceChoiceId: string } | null => {
    console.log('[AdventureEngine] persistOwSceneNode called, sourceNodeId:', sourceNodeId);
    // Suppress undo history during batch node+edge creation to avoid
    // multiple redundant snapshots (each addNode/updateNode/addEdge triggers one).
    const unsuppress = suppressHistoryRecording();
    try {
      const projStore = useProjectStore.getState();
      let proj = projStore.currentProject;
      console.log('[AdventureEngine] persistOwSceneNode: projStore has project?', !!proj, proj ? `(${proj.nodes.length} nodes)` : '');

      // If the project store doesn't have the project (e.g. OW mode toggled
      // inside play mode without the URL param), use the player store's copy
      // and set it directly (by reference) into the project store.
      // IMPORTANT: Do NOT deep clone (JSON.parse/stringify) — that duplicates
      // all multi-MB base64 assets and can trigger OOM.
      if (!proj) {
        const playerProj = usePlayerStore.getState().project;
        console.log('[AdventureEngine] persistOwSceneNode: player store has project?', !!playerProj);
        if (playerProj) {
          console.warn('[AdventureEngine] persistOwSceneNode: project store empty, syncing from player store');
          useProjectStore.setState((state) => {
            state.currentProject = playerProj;
            state.isDirty = true;
          });
          proj = useProjectStore.getState().currentProject;
          console.log('[AdventureEngine] persistOwSceneNode: after sync, proj?', !!proj);
        }
      }

      if (!proj) {
        const msg = 'No project in either store!';
        console.error('[AdventureEngine] persistOwSceneNode:', msg);
        return null;
      }

      const newNodeId = generateId('node');

      // Build SceneChoice objects with stable IDs
      const sceneChoices = (result.choices || []).map((label, i) => ({
        id: `choice_${newNodeId}_${i}`,
        label,
      }));

      // Position the new node to the right of the current one, neatly offsetting sibling
      // branches vertically so branched timelines never overlap in the Scene Graph!
      const currentNode = proj.nodes.find((n) => n.id === sourceNodeId);
      const baseX = currentNode?.position?.x ?? 400;
      const baseY = currentNode?.position?.y ?? 300;
      const existingSiblingCount = proj.edges.filter((e) => e.source === sourceNodeId).length;
      const branchYOffset = existingSiblingCount === 0
        ? 0
        : (existingSiblingCount % 2 === 1 ? 1 : -1) * Math.ceil(existingSiblingCount / 2) * 230;

      // ── Build entity link fields from presentEntityIds and entityLinks ──
      const linkedCharacters: string[] = [];
      const linkedLocations: string[] = [];
      const linkedObjects: string[] = [];
      const linkedConcepts: string[] = [];

      const allEntityLinks = new Set([
        ...(result.presentEntityIds || []),
        ...(result.entityLinks || []),
      ]);

      if (allEntityLinks.size > 0) {
        const entities = proj.entities || [];
        for (const eid of allEntityLinks) {
          const entity = entities.find((e) => e.id === eid);
          if (!entity) continue;
          switch (entity.category) {
            case 'character': linkedCharacters.push(eid); break;
            case 'location': linkedLocations.push(eid); break;
            case 'object': linkedObjects.push(eid); break;
            case 'concept': linkedConcepts.push(eid); break;
          }
        }
      }

      const newNode: StoryNode = {
        id: newNodeId,
        type: 'scene',
        position: { x: baseX + 360, y: baseY + branchYOffset },
        label: result.speakerName !== 'Narrator'
          ? `${result.speakerName}: ${result.sceneText.slice(0, 30)}...`
          : result.sceneText.slice(0, 40) + '...',
        data: {
          storyText: result.sceneText,
          speakerName: result.speakerName || undefined,
          backgroundImage: result.imageDataUrl || undefined,
          backgroundMusic: result.musicDataUrl || undefined,
          summary: result.sceneSummary || undefined,
          choices: sceneChoices,
          musicKeepPlaying: true,
          voiceoverAutoplay: true,
          linkedCharacters,
          linkedLocations,
          linkedObjects,
          linkedConcepts,
          aiResponse: result.rawAiResponse || undefined,
          playerAction: result.playerAction || undefined,
          // NOTE: constructedContext and constructedSystemPrompt are NOT stored
          // on the node anymore. They are kept in the transient owContextStore
          // (capped at 5 entries) to prevent O(N²) memory growth. The debug
          // viewer reads from owContextStore instead.
        },
      };

      // ── Determine connection source choice ─────────────────────────
      const currentNodeData = currentNode?.data as SceneNode['data'] | undefined;
      let sourceChoiceId: string;

      if (owExistingChoiceRef.current) {
        // Case (a): player clicked an existing choice
        sourceChoiceId = owExistingChoiceRef.current;
      } else {
        // Case (b/c): player typed custom text
        // Deep-clone each choice object — the originals are frozen by Immer
        // and cannot be mutated (would throw "Cannot assign to read only property").
        const currentChoices = (currentNodeData?.choices || []).map(c => ({ ...c }));
        const customActionLabel = owCustomActionRef.current || 'Continue...';

        const unconnectedChoice = currentChoices.find((choice) => {
          return !proj.edges.some(
            (e) => e.source === sourceNodeId && e.sourceHandle === choice.id
          );
        });

        if (unconnectedChoice) {
          sourceChoiceId = unconnectedChoice.id;
          unconnectedChoice.label = customActionLabel;
        } else if (currentChoices.length > 0) {
          const lastChoice = currentChoices[currentChoices.length - 1];
          sourceChoiceId = lastChoice.id;
          lastChoice.label = customActionLabel;

          // Remove the old edge from this choice so we can reconnect it
          const oldEdge = proj.edges.find(
            (e) => e.source === sourceNodeId && e.sourceHandle === sourceChoiceId
          );
          if (oldEdge) {
            projStore.deleteEdge(oldEdge.id);
          }
        } else {
          sourceChoiceId = generateId('choice');
          currentChoices.push({ id: sourceChoiceId, label: customActionLabel });
        }

        // Persist the updated choices on the source node
        if (currentNode) {
          projStore.updateNode(sourceNodeId, {
            data: { ...(currentNodeData as any), choices: currentChoices },
          } as any);
        }
      }

      const newEdge: StoryEdge = {
        id: generateId('edge'),
        source: sourceNodeId,
        sourceHandle: sourceChoiceId,
        target: newNodeId,
        targetHandle: 'input',
      };

      // Add the new node and edge to the project store (guard against self-loops)
      projStore.addNode(newNode);
      if (sourceNodeId && sourceNodeId !== newNodeId) {
        projStore.addEdge(newEdge);
      }

      // Store context strings in transient store (NOT on the node) to prevent
      // O(N²) memory growth. Only the most recent 5 entries are kept.
      setOwContext(newNodeId, {
        rawAiResponse: result.rawAiResponse,
        constructedContext: result.constructedContext,
        constructedSystemPrompt: result.constructedSystemPrompt,
      });

      // Clear the action refs & forward stack now that a new branch/scene is created
      owCustomActionRef.current = null;
      owExistingChoiceRef.current = null;
      setForwardStack([]);
      setBranchMenuOpen(false);

      console.log(`[AdventureEngine] OW scene node persisted: ${newNodeId}, edge from ${sourceNodeId} via ${sourceChoiceId}`);
      logHeap('After persistOwSceneNode');
      unsuppress();
      return { nodeId: newNodeId, sourceChoiceId };
    } catch (err: any) {
      console.error('[AdventureEngine] persistOwSceneNode failed:', err?.message || err, err?.stack);
      unsuppress();
      return null;
    }
  };

  /**
   * QUICK MODE — Fast In-Scene Reply (NO new scene node, NO new image!).
   * Streams the NPC/narrator reply live word-by-word directly inside the current
   * scene, fires sentence-level multi-voice Gemini Flash TTS on the first >= 8-word
   * sentence, and persists immediately.
   *
   * When `priorStoryOverride` is provided (from editing/regenerating an earlier
   * Quick Mode message), rewinds the scene cleanly to `priorStoryOverride` before
   * generating so the AI never sees the old misunderstood turn!
   */
  const handleQuickReply = async (userAction: string, priorStoryOverride?: string) => {
    if (!project || !session || !currentScene || owGenerating || quickGenerating) return;
    const latestProject = useProjectStore.getState().currentProject || project;
    const targetNodeId = currentScene.nodeId;
    const originalStorySnapshot = currentScene.storyText;
    const effectivePriorStory =
      priorStoryOverride !== undefined ? priorStoryOverride : currentScene.storyText;
    const singleLinePrompt = userAction.trim().replace(/\s*\r?\n+\s*/g, ' ');
    const baseStoryText = `${effectivePriorStory.trimEnd()}\n\n> **You:** ${singleLinePrompt}\n\n`;
    let quickTtsStarted = false;

    setQuickGenerating(true);

    // When regenerating from an edited Quick Mode turn, pass a project view whose
    // current node text is cleanly rewound so buildOpenWorldContext never feeds
    // the old misunderstood reply back to the model!
    const projectForContext: Project =
      priorStoryOverride !== undefined
        ? {
            ...latestProject,
            nodes: latestProject.nodes.map((n) =>
              n.id === targetNodeId && n.type === 'scene'
                ? { ...n, data: { ...(n.data as any), storyText: effectivePriorStory } }
                : n
            ),
          }
        : latestProject;

    // Show the player's prompt callout immediately while tokens start streaming
    const initialCur = usePlayerStore.getState().currentScene;
    if (initialCur && initialCur.nodeId === targetNodeId) {
      setCurrentScene({
        ...initialCur,
        storyText: `${baseStoryText}...`,
      });
      setTimeout(() => {
        if (readingScrollRef.current) {
          readingScrollRef.current.scrollTo({
            top: readingScrollRef.current.scrollHeight,
            behavior: 'smooth',
          });
        }
      }, 60);
    }

    try {
      const pendingStExchange = getPendingStorytellerExchange();
      const quickLiveTts = createLiveStreamingTTS(targetNodeId, { preserveNodeAudio: true });
      const res = await generateQuickReply(
        projectForContext,
        session,
        effectivePriorStory,
        singleLinePrompt,
        undefined,
        {
          // Stream reply tokens live into the current scene + fire sentence-level TTS on first >= 8 words!
          onTextDelta: (partialReply) => {
            if (quickLiveTts) {
              quickLiveTts.pushText(partialReply);
              if (quickLiveTts.hasStarted()) quickTtsStarted = true;
            }
            const liveCur = usePlayerStore.getState().currentScene;
            if (liveCur && liveCur.nodeId === targetNodeId) {
              setCurrentScene({
                ...liveCur,
                storyText: `${baseStoryText}${partialReply}`,
              });
              if (readingScrollRef.current) {
                readingScrollRef.current.scrollTop = readingScrollRef.current.scrollHeight;
              }
            }
          },
          // Flush any remaining tail sentence the instant replyText closes!
          onReplyTextComplete: (completedReply) => {
            if (completedReply.trim().length > 0) {
              quickTtsStarted = true;
              if (quickLiveTts) {
                quickLiveTts.finish(completedReply);
              } else {
                startTTS(completedReply, targetNodeId, { preserveNodeAudio: true });
              }
            }
          },
        },
        pendingStExchange.length > 0 ? pendingStExchange : undefined
      );

      if (pendingStExchange.length > 0) {
        markStorytellerConsumed(targetNodeId);
      }

      const updatedStoryText = `${baseStoryText}${res.replyText.trim()}`;

      // Finalize live currentScene with exact parsed text & updated choices
      const liveCur = usePlayerStore.getState().currentScene;
      if (liveCur && liveCur.nodeId === targetNodeId) {
        const updatedChoices: PlayerChoice[] =
          res.choices && res.choices.length > 0
            ? res.choices.map((label, idx) => ({
                id: `choice_${targetNodeId}_q_${Date.now()}_${idx}`,
                label,
                isAvailable: true,
                isLocked: false,
              }))
            : liveCur.choices;

        setCurrentScene({
          ...liveCur,
          storyText: updatedStoryText,
          choices: updatedChoices,
        });
      }

      // Persist directly onto the EXISTING scene node (no new node, no new image!)
      const projStore = useProjectStore.getState();
      const existingNode = projStore.currentProject?.nodes.find((n) => n.id === targetNodeId);
      if (existingNode && existingNode.type === 'scene') {
        const unsup = suppressHistoryRecording();
        const nodeData = existingNode.data as Record<string, unknown>;
        const nextChoices =
          res.choices && res.choices.length > 0
            ? res.choices.map((label, idx) => ({
                id: `choice_${targetNodeId}_q_${Date.now()}_${idx}`,
                label,
              }))
            : nodeData.choices;
        projStore.updateNode(targetNodeId, {
          data: {
            ...nodeData,
            storyText: updatedStoryText,
            choices: nextChoices,
          },
        } as any);
        unsup();
      }

      // Continuous auto-save immediately!
      persistCheckpoint(priorStoryOverride !== undefined ? 'quick-reply-regen' : 'quick-reply');

      // Ensure bottom is visible
      setTimeout(() => {
        if (readingScrollRef.current) {
          readingScrollRef.current.scrollTo({
            top: readingScrollRef.current.scrollHeight,
            behavior: 'smooth',
          });
        }
      }, 100);

      // Flush or fallback TTS if early callback didn't finish (idempotent if already finished)
      if (quickLiveTts) {
        quickLiveTts.finish(res.replyText);
      } else if (!quickTtsStarted) {
        startTTS(res.replyText, targetNodeId, { preserveNodeAudio: true });
      }
    } catch (err) {
      streamingTtsRef.current?.cancel();
      console.error('[AdventureEngine] Quick reply failed:', err);
      // Restore original story text cleanly if quick reply failed before producing anything
      const liveCur = usePlayerStore.getState().currentScene;
      if (liveCur && liveCur.nodeId === targetNodeId && liveCur.storyText.endsWith('...')) {
        setCurrentScene({ ...liveCur, storyText: originalStorySnapshot });
      }
    } finally {
      setQuickGenerating(false);
    }
  };

  /**
   * Edit or regenerate a previously submitted Quick Mode prompt inside the
   * current scene (`> **You:** ...`). Rewinds the scene cleanly to right before
   * that turn (discarding the old reply and any subsequent quick turns) and
   * regenerates from the corrected message.
   */
  const handleEditQuickMessage = (turnIndex: number, newMessage: string) => {
    if (!currentScene || owGenerating || quickGenerating) return;
    const cleaned = newMessage.trim();
    if (!cleaned) return;

    const lines = currentScene.storyText.split(/\r?\n/);
    let seen = 0;
    let targetLineIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^>\s*\*\*You:\*\*/i.test(lines[i].trim())) {
        if (seen === turnIndex) {
          targetLineIdx = i;
          break;
        }
        seen++;
      }
    }
    if (targetLineIdx < 0) {
      console.warn('[QuickMode] Could not locate quick turn index', turnIndex);
      return;
    }

    stopTTS();
    const prefixBeforeTurn = lines.slice(0, targetLineIdx).join('\n').trimEnd();
    handleQuickReply(cleaned, prefixBeforeTurn);
  };

  /**
   * Handle open world free-form action.
   * Sends the player's text to the AI, streams sceneText LIVE word-by-word,
   * starts early multi-voice TTS the instant sceneText finishes, and seamlessly
   * auto-advances into the new scene node without extra clicks or re-typing!
   */
  const handleOpenWorldAction = (userAction: string, attachedImages?: Array<{ base64: string; label: string }>) => {
    if (!project || !session) return;

    setOwGenerating(true);
    setOwStatuses([]);
    setOwStreamText('');
    setOwPendingResult(null);
    owPendingNodeRef.current = null;
    earlyTtsStartedRef.current = false;
    earlyTtsTargetNodeRef.current = null;
    earlyTtsPendingAudioRef.current = null;

    // Store user-uploaded images for this action (used in assignUploadedImages handling)
    owUserImagesRef.current = attachedImages;

    // Store the custom action text so persistOwSceneNode can create
    // a dedicated choice output on the current scene node for it.
    owCustomActionRef.current = userAction;

    // Pass the current scene's image so the AI can decide to reuse it
    const currentImage = currentScene?.backgroundImage || undefined;

    // Capture the current node ID NOW so the async callbacks
    // reference the correct node — not whatever scene the player is on later.
    const sourceNodeId = session.currentNodeId;

    const freshProject = useProjectStore.getState().currentProject || project;
    const pendingStExchange = getPendingStorytellerExchange();
    if (pendingStExchange.length > 0) {
      console.log(`[AdventureEngine] Injecting ${pendingStExchange.length} Storyteller chat message(s) into next scene context!`);
    }

    // Prepare live sentence-level streaming TTS so speech starts as soon as the
    // very first >= 8-word sentence streams in from the story writer!
    const liveOwTts = createLiveStreamingTTS('__early_ow__');

    const abort = generateOpenWorldScene(
      freshProject,
      session,
      userAction,
      // onStatus
      (status) => {
        setOwStatuses((prev) => [...prev, status]);
      },
      // onTextDelta — live decoded sceneText prefix streamed word-by-word + sentence-level early TTS!
      (fullPartialSceneText) => {
        setOwStreamText(fullPartialSceneText);
        if (liveOwTts && fullPartialSceneText) {
          liveOwTts.pushText(fullPartialSceneText);
          if (liveOwTts.hasStarted()) {
            earlyTtsStartedRef.current = true;
          }
        }
      },
      // onComplete — full structured JSON is ready.
      // Create the scene node + edge, save immediately, and seamlessly auto-advance!
      (result) => {
        setOwGenerating(false);

        // Stop any TTS/voiceover from the OLD scene (but preserve early TTS we started for THIS new scene!)
        if (!earlyTtsStartedRef.current) {
          stopTTS();
          const audioState = audioStateRef.current;
          if (audioState.voiceover) {
            audioState.voiceover.stop();
            audioState.voiceover.unload();
            audioState.voiceover = null;
          }
        }

        // Create the node and edge NOW
        const nodeInfo = persistOwSceneNode(result, sourceNodeId);
        owPendingNodeRef.current = nodeInfo;

        // Bind early-started TTS to this newly created nodeId!
        if (nodeInfo) {
          earlyTtsTargetNodeRef.current = nodeInfo.nodeId;
          if (earlyTtsPendingAudioRef.current) {
            const earlyAudioUrl = earlyTtsPendingAudioRef.current;
            earlyTtsPendingAudioRef.current = null;
            const ps = useProjectStore.getState();
            const createdNode = ps.currentProject?.nodes.find((n) => n.id === nodeInfo.nodeId);
            if (createdNode) {
              const unsup = suppressHistoryRecording();
              ps.updateNode(nodeInfo.nodeId, {
                data: { ...(createdNode.data as any), voiceoverAudio: earlyAudioUrl, voiceoverAutoplay: true },
              } as any);
              unsup();
            }
          }
        }

        // --- Extract side panel data from OW result (curiosity facts + mind states) ---
        if (result.curiosityFacts) {
          setCuriosityFacts(result.curiosityFacts);
        }
        if (result.characterMindStates) {
          const rawStates = result.characterMindStates as Record<string, any>;
          const normalizedStates: Record<string, any> = {};
          const projectEntities = useProjectStore.getState().currentProject?.entities || [];
          const entityByName = new Map(projectEntities.map(e => [e.name.toLowerCase(), e.id]));
          const entityIdSet = new Set(projectEntities.map(e => e.id));

          for (const [key, value] of Object.entries(rawStates)) {
            if (entityIdSet.has(key)) {
              normalizedStates[key] = value;
            } else {
              const resolvedId = entityByName.get(key.toLowerCase());
              normalizedStates[resolvedId || key] = value;
            }
          }

          setCharacterMindStates(normalizedStates);
        }

        // Apply variable changes immediately (game state changes)
        if (result.variableChanges) {
          for (const [name, value] of Object.entries(result.variableChanges)) {
            updateVariable(name, value);
          }
        }

        if (nodeInfo) {
          console.log(`[AdventureEngine] OW scene ready — node ${nodeInfo.nodeId} created, auto-advancing seamlessly!`);
          if (pendingStExchange.length > 0) {
            markStorytellerConsumed(nodeInfo.nodeId);
          }
          // CONTINUOUS SAVE #1: Persist scene text + graph edge immediately on generation!
          persistCheckpoint('ow-text-ready');
          // Seamless auto-transition (zero dead click, zero re-typing from char 0!)
          owJustStreamedRef.current = true;
          handleAdvanceToOwScene(result, nodeInfo);
        } else {
          console.error('[AdventureEngine] OW scene ready but node creation FAILED');
          setOwPendingResult(result);
        }
      },
      // onError
      (errorMsg) => {
        liveOwTts?.cancel();
        setOwGenerating(false);
        console.error('[OpenWorld] Error:', errorMsg);
      },
      // onImageReady — image arrives in background after scene is already ready.
      (imageDataUrl) => {
        console.log('[AdventureEngine] OW background image ready — persisting immediately');
        const unsuppressImg = suppressHistoryRecording();
        setOwPendingResult((prev) =>
          prev ? { ...prev, imageDataUrl } : null
        );

        const pendingNodeId = owPendingNodeRef.current?.nodeId;
        if (pendingNodeId) {
          const ps = useProjectStore.getState();
          const node = ps.currentProject?.nodes.find((n) => n.id === pendingNodeId);
          if (node && node.type === 'scene') {
            const sd = node.data as SceneNode['data'];
            if (!sd.backgroundImage) {
              ps.updateNode(pendingNodeId, {
                data: { ...sd, backgroundImage: imageDataUrl },
              } as Partial<SceneNode>);
            }
          }
        }

        const cur = usePlayerStore.getState().currentScene;
        if (cur && !cur.backgroundImage) {
          setCurrentScene({ ...cur, backgroundImage: getBlobUrl(imageDataUrl) });
          const ps2 = useProjectStore.getState();
          const node2 = ps2.currentProject?.nodes.find((n) => n.id === cur.nodeId);
          if (node2 && node2.type === 'scene') {
            const sd2 = node2.data as SceneNode['data'];
            if (!sd2.backgroundImage) {
              ps2.updateNode(cur.nodeId, {
                data: { ...sd2, backgroundImage: imageDataUrl },
              } as Partial<SceneNode>);
            }
          }
        }
        unsuppressImg();
        persistCheckpoint('ow-image-ready');
      },
      // onMusicReady — music found from BM25 search, assign to current/pending scene
      (musicDataUrl, musicMeta) => {
        console.log(`[AdventureEngine] OW music ready: "${musicMeta.title}" — persisting immediately`);
        const unsuppressMusic = suppressHistoryRecording();
        setOwPendingResult((prev) =>
          prev ? { ...prev, musicDataUrl, musicMetadata: musicMeta } : null
        );

        const pendingNodeId = owPendingNodeRef.current?.nodeId;
        if (pendingNodeId) {
          const ps = useProjectStore.getState();
          const node = ps.currentProject?.nodes.find((n) => n.id === pendingNodeId);
          if (node && node.type === 'scene') {
            const sd = node.data as Record<string, unknown>;
            if (!sd.backgroundMusic) {
              ps.updateNode(pendingNodeId, {
                data: { ...sd, backgroundMusic: musicDataUrl, musicKeepPlaying: true, musicMetadata: musicMeta },
              } as any);
            }
          }
        }

        const cur = usePlayerStore.getState().currentScene;
        if (cur && !cur.backgroundMusic) {
          setCurrentScene({ ...cur, backgroundMusic: getBlobUrl(musicDataUrl), musicKeepPlaying: true });
          const ps2 = useProjectStore.getState();
          const node2 = ps2.currentProject?.nodes.find((n) => n.id === cur.nodeId);
          if (node2 && node2.type === 'scene') {
            const sd2 = node2.data as Record<string, unknown>;
            if (!sd2.backgroundMusic) {
              ps2.updateNode(cur.nodeId, {
                data: { ...sd2, backgroundMusic: musicDataUrl, musicKeepPlaying: true, musicMetadata: musicMeta },
              } as any);
            }
          }
        }
        unsuppressMusic();
        persistCheckpoint('ow-music-ready');
      },
      currentImage,
      // onEntityImageReady — NEVER overwrite an entity that already has a referenceImage or styleSheetImage!
      (entityId, imageDataUrl) => {
        const existingEnt = useProjectStore.getState().currentProject?.entities?.find((e) => e.id === entityId);
        if (existingEnt && ((existingEnt.referenceImage && existingEnt.referenceImage.trim()) || (existingEnt.styleSheetImage && existingEnt.styleSheetImage.trim()))) {
          console.log(`[AdventureEngine] Preserved existing reference for ${existingEnt.name} (${entityId}) — ignoring auto-gen overwrite`);
          return;
        }
        console.log(`[AdventureEngine] Entity reference image ready: ${entityId}`);
        const unsuppressEntity = suppressHistoryRecording();
        useProjectStore.getState().updateEntity(entityId, { referenceImage: imageDataUrl });
        unsuppressEntity();
        persistCheckpoint('ow-entity-image-ready');
      },
      attachedImages,
      // onSceneTextComplete — flush any final tail sentence into our live sentence-level streaming TTS!
      (completedSceneText) => {
        if (completedSceneText.trim().length > 0) {
          earlyTtsStartedRef.current = true;
          if (liveOwTts) {
            console.log('[OpenWorld] Flushing final tail sentence to live streaming TTS');
            liveOwTts.finish(completedSceneText);
          } else {
            console.log('[OpenWorld] Early multi-voice TTS started right on sceneText completion');
            startTTS(completedSceneText, '__early_ow__');
          }
        }
      },
      pendingStExchange.length > 0 ? pendingStExchange : undefined
    );

    owAbortRef.current = abort;
  };

  // Ref to prevent double-click on "Continue to Next Scene"
  const owAdvancingRef = useRef(false);

  /**
   * Advance to the pre-created open-world scene.
   * Accepts optional direct args (overrideResult, overrideNodeInfo) so onComplete
   * can auto-advance seamlessly without waiting for a React state cycle or extra button click.
   */
  const handleAdvanceToOwScene = (
    overrideResult?: OpenWorldResult,
    overrideNodeInfo?: { nodeId: string; sourceChoiceId: string } | null
  ) => {
    console.log('[AdventureEngine] handleAdvanceToOwScene CALLED');
    const nodeInfo = overrideNodeInfo !== undefined ? overrideNodeInfo : owPendingNodeRef.current;
    const result = overrideResult || owPendingResult;

    if (!result || !session) {
      console.warn('[AdventureEngine] handleAdvanceToOwScene: no result or session', { hasResult: !!result, hasSession: !!session });
      return;
    }

    // If the node wasn't pre-created (persistOwSceneNode failed), try creating it now
    // as a last resort.
    let newNodeId: string;
    let sourceChoiceId: string;

    if (nodeInfo) {
      newNodeId = nodeInfo.nodeId;
      sourceChoiceId = nodeInfo.sourceChoiceId;
      console.log('[AdventureEngine] Using pre-created node:', newNodeId);
    } else {
      console.warn('[AdventureEngine] handleAdvanceToOwScene: node was not pre-created, creating now as fallback');
      const fallbackInfo = persistOwSceneNode(result, session.currentNodeId);
      if (!fallbackInfo) {
        console.error('[AdventureEngine] handleAdvanceToOwScene: fallback node creation also failed!');
        return;
      }
      newNodeId = fallbackInfo.nodeId;
      sourceChoiceId = fallbackInfo.sourceChoiceId;
    }

    // Prevent double-click
    if (owAdvancingRef.current) {
      console.warn('[AdventureEngine] handleAdvanceToOwScene: blocked by owAdvancingRef');
      return;
    }
    owAdvancingRef.current = true;
    setDialogEditing(false);

    try {
      // ── Transition to the pre-created node ─────────────────────────
      // Update lastProcessedNodeRef BEFORE setCurrentNodeId so the
      // processNode useEffect doesn't redundantly re-process this node.
      lastProcessedNodeRef.current = newNodeId;
      makeChoice(sourceChoiceId);
      setCurrentNodeId(newNodeId);

      // Read the latest node data from the project store (may have been
      // updated by onImageReady / onMusicReady since creation).
      const freshProj = useProjectStore.getState().currentProject;
      const nodeData = freshProj?.nodes.find((n) => n.id === newNodeId)?.data as any;
      const sceneChoices = nodeData?.choices || [];

      // Build display data
      const displayChoices: PlayerChoice[] = sceneChoices.map((c: any) => ({
        id: c.id,
        label: c.label,
        isAvailable: true,
        isLocked: false,
      }));

      setCurrentScene({
        nodeId: newNodeId,
        speakerName: result.speakerName,
        storyText: result.sceneText,
        backgroundImage: getBlobUrl(nodeData?.backgroundImage || result.imageDataUrl),
        backgroundMusic: getBlobUrl(nodeData?.backgroundMusic || result.musicDataUrl),
        choices: displayChoices,
        musicKeepPlaying: true,
        voiceoverAutoplay: false,
      });

      // Clear pending state
      setOwPendingResult(null);
      setOwStreamText('');
      setOwStatuses([]);
      owPendingNodeRef.current = null;

      // Immediately update autosave & clean route so killing/closing app returns straight here!
      const cleanRoute = `${isCowriteMode ? '/cowrite' : ''}/play/${projectId}?openWorld=1`;
      saveLastRoute(cleanRoute);
      try {
        if (window.location.search.includes('startNode=')) {
          window.history.replaceState(null, '', cleanRoute);
        }
      } catch {}
      autosave().catch(() => {});

      console.log(`[AdventureEngine] OW scene transition complete: ${newNodeId}`);
      logHeap('After OW scene transition');
    } catch (err: any) {
      console.error('[AdventureEngine] Error in handleAdvanceToOwScene:', err?.message || err, err?.stack);
      owAdvancingRef.current = false;
      return;
    }

    // ── Deferred heavy work ──────────────────────────────────────
    // Everything below runs asynchronously after the UI has updated,
    // so the scene transition feels instant.
    // Suppress history for all these batch updates to avoid memory bloat.
    setTimeout(async () => {
      const unsuppressDeferred = suppressHistoryRecording();
      try {
        const freshStore = useProjectStore.getState();
        const freshProject = freshStore.currentProject;
        if (!freshProject) { unsuppressDeferred(); return; }

        // --- Music metadata on node ---
        if (result.musicMetadata) {
          freshStore.updateNode(newNodeId, {
            data: {
              ...(freshProject.nodes.find(n => n.id === newNodeId)?.data as any),
              musicTrackId: result.musicMetadata.row_id,
              musicTrackTitle: result.musicMetadata.title,
            },
          } as any);
        }

        // --- Entity state updates (stateNote + profilePatch + stateChanges) ---
        if (result.entityUpdates) {
          for (const [entityId, upd] of Object.entries(result.entityUpdates)) {
            if (upd.stateNote) {
              freshStore.updateEntityState(newNodeId, entityId, upd.stateNote);
            }

            const entity = (freshProject.entities || []).find(e => e.id === entityId);
            if (!entity) continue;

            const updatePayload: any = {};

            if (upd.profilePatch && Object.keys(upd.profilePatch).length > 0) {
              updatePayload.profile = { ...(entity.profile || {}), ...upd.profilePatch };
            }

            if (upd.stateChanges && Array.isArray(upd.stateChanges) && upd.stateChanges.length > 0) {
              const currentHistory = entity.stateHistory || [];
              // Build a scene label from the new node's label (or construct one)
              const newNodeObj = freshProject.nodes.find(n => n.id === newNodeId);
              const sceneLabel = newNodeObj?.label || result.sceneText.slice(0, 40) + '...';
              updatePayload.stateHistory = [
                ...currentHistory,
                {
                  sceneId: newNodeId,
                  sceneLabel,
                  sceneSummary: result.sceneSummary || result.sceneText.slice(0, 150),
                  timestamp: Date.now(),
                  playerAction: result.playerAction || undefined,
                  stateChanges: upd.stateChanges,
                }
              ];
            }

            if (Object.keys(updatePayload).length > 0) {
              freshStore.updateEntity(entityId, updatePayload);
            }
          }
          console.log(`[AdventureEngine] Applied ${Object.keys(result.entityUpdates).length} entity updates`);
        }

        // --- Assign user-uploaded images to entities (Feature 4) ---
        // When the AI's response includes assignUploadedImages, map user-uploaded
        // images as entity reference images. The AI tells us which entity ID should
        // receive which uploaded image (by 0-based index).
        if (result.assignUploadedImages && owUserImagesRef.current && owUserImagesRef.current.length > 0) {
          const uploadedImgs = owUserImagesRef.current;
          for (const [entityId, imageIndex] of Object.entries(result.assignUploadedImages)) {
            if (typeof imageIndex === 'number' && imageIndex >= 0 && imageIndex < uploadedImgs.length) {
              const imgBase64 = uploadedImgs[imageIndex].base64;
              console.log(`[AdventureEngine] Assigning uploaded image #${imageIndex} ("${uploadedImgs[imageIndex].label}") to entity ${entityId}`);
              freshStore.updateEntity(entityId, { referenceImage: imgBase64 });
            } else {
              console.warn(`[AdventureEngine] assignUploadedImages: invalid index ${imageIndex} for entity ${entityId} (${uploadedImgs.length} images available)`);
            }
          }
          console.log(`[AdventureEngine] Assigned ${Object.keys(result.assignUploadedImages).length} uploaded images to entities`);
        }
        // Clear user images ref after processing
        owUserImagesRef.current = undefined;

        // --- Create new entities ---
        const newEntityIdMap: Record<string, string> = {}; // temp name → real ID
        if (result.newEntities && result.newEntities.length > 0) {
          for (const ne of result.newEntities) {
            const entityId = generateId('entity');
            const validCategory = ['character', 'location', 'object', 'concept'].includes(ne.category)
              ? ne.category as Entity['category']
              : 'object';
            freshStore.addEntity({
              id: entityId,
              category: validCategory,
              name: ne.name,
              description: ne.description || '',
              summary: ne.summary || '',
              isPlayerCharacter: !!ne.isPlayerCharacter,
              ttsVoice: ne.ttsVoice || undefined,
              profile: ne.profile || {},
            } as Entity);
            newEntityIdMap[ne.name] = entityId;
            // Auto-link to the new scene
            const cat = validCategory;
            const nd = freshStore.currentProject?.nodes.find(n => n.id === newNodeId)?.data as any;
            if (nd) {
              const linkField = cat === 'character' ? 'linkedCharacters'
                : cat === 'location' ? 'linkedLocations'
                : cat === 'object' ? 'linkedObjects'
                : 'linkedConcepts';
              const existing: string[] = nd[linkField] || [];
              if (!existing.includes(entityId)) {
                freshStore.updateNode(newNodeId, {
                  data: { ...nd, [linkField]: [...existing, entityId] },
                } as any);
              }
            }
            console.log(`[AdventureEngine] Created new entity: ${ne.name} (${entityId})`);
          }
        }

        // --- Remove entities ---
        if (result.removeEntities && result.removeEntities.length > 0) {
          for (const eid of result.removeEntities) {
            const exists = (freshStore.currentProject?.entities || []).find(e => e.id === eid);
            if (exists) {
              freshStore.deleteEntity(eid);
              console.log(`[AdventureEngine] Removed entity: ${eid}`);
            }
          }
        }

        // --- Create new variables ---
        if (result.newVariables && result.newVariables.length > 0) {
          for (const nv of result.newVariables) {
            const typeMap: Record<string, string> = { number: 'integer', int: 'integer', float: 'float', bool: 'boolean' };
            const mappedType = typeMap[nv.type] || nv.type;
            const validType = ['string', 'integer', 'float', 'boolean', 'collection'].includes(mappedType)
              ? mappedType as 'string' | 'integer' | 'float' | 'boolean' | 'collection'
              : 'string';
            const defaultVal = nv.defaultValue ?? (validType === 'integer' || validType === 'float' ? 0 : validType === 'boolean' ? false : '');
            freshStore.addVariable({
              id: generateId('var'),
              name: nv.name,
              type: validType,
              defaultValue: defaultVal,
              showInHUD: false,
              description: nv.description || '',
            } as any);
            console.log(`[AdventureEngine] Created new variable: ${nv.name}`);
          }
        }

        // --- Generate entity reference images & queue for interactive Approval Overlay ---
        const imageGenPromises: Promise<void>[] = [];
        const settings = useImageGenStore.getState();

        {
          let sceneImageBase64: string | null = null;
          const sceneBackgroundUrl = usePlayerStore.getState().currentScene?.backgroundImage;
          if (sceneBackgroundUrl && !sceneBackgroundUrl.includes('dreamroom')) {
            try {
              if (sceneBackgroundUrl.startsWith('data:')) {
                sceneImageBase64 = sceneBackgroundUrl;
              } else if (sceneBackgroundUrl.startsWith('blob:')) {
                sceneImageBase64 = await blobUrlToBase64(sceneBackgroundUrl);
              }
            } catch (err) {
              console.warn('[AdventureEngine] Could not get scene image as base64 for entity ref:', err);
            }
          }

          const genEntityImage = async (entityId: string, prompt: string) => {
            try {
              const curProj = useProjectStore.getState().currentProject;
              const ent = curProj?.entities?.find((e) => e.id === entityId);
              if (!ent) return;
              // NEVER auto-generate portraits for abstract concepts or overwrite an existing referenceImage OR styleSheetImage!
              if (ent.category === 'concept') return;
              if ((ent.referenceImage && ent.referenceImage.trim().length > 0) ||
                  (ent.styleSheetImage && ent.styleSheetImage.trim().length > 0)) {
                console.log(`[AdventureEngine] Skipping ref gen for ${ent.name} — already has a referenceImage or styleSheetImage`);
                return;
              }

              // Double-check server before generating! If the entity ALREADY has a referenceImage
              // or styleSheetImage stored on the server, recover its asset: ref instead of regenerating!
              if (curProj?.id) {
                try {
                  const refAssetId = `${curProj.id}_${entityId}_referenceImage`;
                  const headRef = await authFetch(`/api/v2/assets/${encodeURIComponent(refAssetId)}`, { method: 'HEAD' });
                  if (headRef.ok) {
                    console.log(`[AdventureEngine] Restored existing server referenceImage for ${ent.name} — blocked unauthorized regeneration!`);
                    useProjectStore.getState().updateEntity(entityId, { referenceImage: `asset:${refAssetId}` });
                    return;
                  }
                  const sheetAssetId = `${curProj.id}_${entityId}_styleSheetImage`;
                  const headSheet = await authFetch(`/api/v2/assets/${encodeURIComponent(sheetAssetId)}`, { method: 'HEAD' });
                  if (headSheet.ok) {
                    console.log(`[AdventureEngine] Restored existing server styleSheetImage for ${ent.name} — blocked unauthorized regeneration!`);
                    useProjectStore.getState().updateEntity(entityId, {
                      referenceImage: `asset:${sheetAssetId}`,
                      styleSheetImage: `asset:${sheetAssetId}`,
                    });
                    return;
                  }
                } catch {}
              }

              const styleTag = settings.defaultImageStyle?.trim();
              const fullPrompt = styleTag ? `${prompt}. Style: ${styleTag}` : prompt;

              const referenceImages: Array<{ dataUrl: string; label: string }> = [];
              if (sceneImageBase64) {
                referenceImages.push({ dataUrl: sceneImageBase64, label: 'Scene Visual Style Reference' });
              }

              const isChar = ent.category === 'character';
              const res = await authFetch('/api/v2/ai/generate-image', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  prompt: fullPrompt,
                  width: isChar ? 768 : 1024,
                  height: isChar ? 1024 : 768,
                  mode: isChar ? 'portrait' : 'scene',
                  referenceImages,
                  providerOverride: settings.provider || undefined,
                  modelOverride: settings.provider === 'gemini' ? (settings.geminiImageModel || settings.model || undefined) : (settings.model || undefined),
                }),
              });
              if (res.ok) {
                const data = await res.json();
                const imgUrl = data.dataUrl || data.imageUrl;
                if (imgUrl) {
                  useProjectStore.getState().updateEntity(entityId, { referenceImage: imgUrl });
                  // Queue proposal in Reference Approval Overlay so user can approve, tweak (text/ASR), upload own, or generate Style Sheet!
                  setPendingProposals((prev) => {
                    const filtered = prev.filter((p) => p.entityId !== entityId);
                    return [
                      ...filtered,
                      {
                        entityId,
                        entityName: ent.name,
                        category: ent.category,
                        isPlayerCharacter: ent.isPlayerCharacter,
                        description: ent.description || ent.summary || '',
                        prompt,
                        imageDataUrl: imgUrl,
                        styleSheetDataUrl: ent.styleSheetImage,
                        stage: 'portrait',
                      },
                    ];
                  });
                  setShowApprovalOverlay(true);
                  console.log(`[AdventureEngine] Proposed ref image for ${ent.name} (${entityId})`);
                }
              }
            } catch (err) {
              console.warn(`[AdventureEngine] Failed to generate entity image for ${entityId}:`, err);
            }
          };

          // Process AI-requested entity images (from generateEntityImages field)
          if (result.generateEntityImages) {
            for (const [eid, prompt] of Object.entries(result.generateEntityImages)) {
              const realId = newEntityIdMap[eid] || eid;
              imageGenPromises.push(genEntityImage(realId, prompt));
            }
          }

          // Auto-generate for linked entities that lack reference images.
          // Covers characters, locations, objects, and concepts.
          const latestProj = useProjectStore.getState().currentProject;
          if (latestProj) {
            const sceneNode = latestProj.nodes.find(n => n.id === newNodeId);
            const sceneData = sceneNode?.data as any;
            if (sceneData) {
              const allLinked = [
                ...(sceneData.linkedCharacters || []),
                ...(sceneData.linkedLocations || []),
                ...(sceneData.linkedObjects || []),
              ];
              for (const eid of allLinked) {
                // Skip if already handled by generateEntityImages
                if (result.generateEntityImages && (eid in result.generateEntityImages)) continue;
                if (newEntityIdMap && Object.values(newEntityIdMap).includes(eid) &&
                    result.generateEntityImages && Object.keys(result.generateEntityImages).some(k => newEntityIdMap[k] === eid)) continue;

                const entity = (latestProj.entities || []).find(e => e.id === eid);
                if (entity && !entity.referenceImage && !entity.styleSheetImage) {
                  const profile = entity.profile || {};
                  const appearance = [
                    profile.appearance, profile.hair, profile.build, profile.clothing,
                    profile.age, profile.race, profile.species,
                  ].filter(Boolean).join(', ');

                  // Build a category-specific prompt that describes what to generate
                  let portraitPrompt: string;
                  if (entity.category === 'character') {
                    portraitPrompt = `Portrait of ${entity.name}. ${appearance || entity.description}. Detailed character portrait, centered composition, 512x512 pixels. Focus on this specific character — isolate them from the scene.`;
                  } else if (entity.category === 'location') {
                    portraitPrompt = `${entity.name}. ${entity.description}. Establishing shot, detailed environment, wide angle, 512x512 pixels.`;
                  } else if (entity.category === 'object') {
                    portraitPrompt = `${entity.name}. ${entity.description}. Detailed close-up of this object, centered composition, 512x512 pixels.`;
                  } else {
                    portraitPrompt = `Visual representation of "${entity.name}". ${entity.description}. Abstract or symbolic illustration, 512x512 pixels.`;
                  }
                  imageGenPromises.push(genEntityImage(eid, portraitPrompt));
                }
              }
            }
          }

          if (imageGenPromises.length > 0) {
            Promise.all(imageGenPromises).then(() => {
              console.log(`[AdventureEngine] All ${imageGenPromises.length} entity images generated`);
            }).catch(err => {
              console.warn('[AdventureEngine] Some entity image generations failed:', err);
            });
          }
        }

        // --- Start TTS for the new scene (skip if early streaming TTS already started!) ---
        if (result.generateVoiceover !== false && !earlyTtsStartedRef.current) {
          startTTS(result.sceneText, newNodeId);
        }

      } catch (err) {
        console.error('[AdventureEngine] Error in deferred OW work:', err);
      } finally {
        unsuppressDeferred();
        owAdvancingRef.current = false;

        // After all deferred work is done, save the project to IndexedDB
        // and offload base64 assets from V8 heap to native blob storage.
        // This prevents OOM crashes from accumulating multi-MB base64 strings.
        try {
          logHeap('Before saveAndOffloadAssets');
          await useProjectStore.getState().saveAndOffloadAssets();
          logHeap('After saveAndOffloadAssets');

          // ── PERIODIC IN-PLAY BLOB EVICTION ──
          // Now that saveAndOffloadAssets() has persisted all base64 data to
          // IndexedDB, we can safely soft-evict old blobs from native memory.
          // evictBlobsExcept() only removes from our Maps (doesn't revoke URLs),
          // so fetch(blobUrl) in rehydrateForSave() can still recover them.
          // This prevents OOM in 30+ scene OW sessions by keeping only the
          // current scene + last few scenes + all entity assets in blob storage.
          const proj = useProjectStore.getState().currentProject;
          if (proj) {
            const retainSet = new Set<string>();
            // Keep ALL project scene blob URLs — revoking any blob URL that
            // is still referenced by a node causes permanent data loss on
            // next save (rehydrateForSave can't recover revoked URLs).
            for (const node of proj.nodes) {
              if (node.type !== 'scene') continue;
              const d = node.data as Record<string, unknown>;
              for (const f of ['backgroundImage', 'backgroundMusic', 'voiceoverAudio']) {
                const v = d[f];
                if (typeof v === 'string' && v.startsWith('blob:')) retainSet.add(v);
              }
            }
            // Keep ALL entity assets (needed for image generation reference)
            for (const entity of (proj.entities || [])) {
              for (const f of ['referenceImage', 'styleSheetImage', 'referenceVoice', 'defaultMusic'] as const) {
                const v = (entity as any)[f];
                if (typeof v === 'string' && v.startsWith('blob:')) retainSet.add(v);
              }
            }
            // Also keep current player scene assets (may not be in project nodes yet)
            const cs = usePlayerStore.getState().currentScene;
            if (cs?.backgroundImage?.startsWith('blob:')) retainSet.add(cs.backgroundImage);
            if (cs?.backgroundMusic?.startsWith('blob:')) retainSet.add(cs.backgroundMusic);
            if (cs?.voiceover?.startsWith('blob:')) retainSet.add(cs.voiceover);
            const evicted = evictBlobsExcept(retainSet);
            if (evicted > 0) {
              logHeap(`After in-play blob eviction (evicted ${evicted}, retained ${retainSet.size})`);
            }

            // B4 FIX: Hard-revoke blob URLs that were soft-evicted.
            // Now that saveAndOffloadAssets() has confirmed the data is in
            // IndexedDB, we can safely call URL.revokeObjectURL() to free
            // native memory. Without this, soft-evicted blob URLs accumulate
            // indefinitely (~2MB per scene × 50 scenes = 100MB+ leak).
            const revoked = revokeStaleEvictions(retainSet);
            if (revoked > 0) {
              logHeap(`After hard-revoking ${revoked} stale blob URLs`);
            }
          }
        } catch (err) {
          console.warn('[AdventureEngine] Asset offload after OW scene failed:', err);
        }
      }
    }, 0);
  };

  /**
   * Handle a player edit to a character's mind state field.
   * Updates the local state immediately and tracks the override in a ref
   * so it can be injected into the next OW scene's context. This allows
   * the player to "correct" the AI's interpretation of what a character
   * is feeling or thinking, and have that correction influence the story.
   */
  const handleMindStateChange = useCallback((entityId: string, field: string, value: string) => {
    setCharacterMindStates(prev => ({
      ...prev,
      [entityId]: { ...prev[entityId], [field]: value },
    }));
    // Track override for context injection into next OW scene
    if (!mindStateOverridesRef.current[entityId]) mindStateOverridesRef.current[entityId] = {};
    mindStateOverridesRef.current[entityId][field] = value;
  }, []);

  /**
   * Strip any complete or in-progress `<<<ST_ACTIONS>>>` block from Storyteller
   * output so the player only ever sees clean prose during streaming, in chat
   * history, and in TTS read-aloud.
   */
  const stripStorytellerActionsForDisplay = useCallback((raw: string): string => {
    if (!raw) return '';
    // Strip complete blocks first
    let cleaned = raw.replace(/<<<ST_ACTIONS>>>[\s\S]*?<<<\\?\/ST_ACTIONS>>>/g, '');
    // Strip any unclosed action block during live streaming
    const openIdx = cleaned.indexOf('<<<ST_ACTIONS>>>');
    if (openIdx >= 0) {
      cleaned = cleaned.slice(0, openIdx);
    }
    // Strip partial trailing delimiter prefix (e.g. "<<<", "<<<ST_ACT") while streaming
    cleaned = cleaned.replace(/<(?:<(?:<(?:S(?:T(?:_(?:A(?:C(?:T(?:I(?:O(?:N(?:S(?:>(?:>(?:>)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/, '');
    return cleaned.trimEnd();
  }, []);

  /**
   * Parse and execute any agentic edit actions emitted by the Storyteller in a
   * hidden `<<<ST_ACTIONS>>>[...json...]<<<\/ST_ACTIONS>>>` block.
   * Updates both `useProjectStore` and `usePlayerStore` live and returns a list
   * of crisp human-readable badges describing what was applied.
   */
  const executeStorytellerActions = useCallback((rawText: string): { cleanText: string; appliedActions: string[] } => {
    const cleanText = stripStorytellerActionsForDisplay(rawText).trim();
    const match =
      rawText.match(/<<<ST_ACTIONS>>>([\s\S]*?)<<<\\?\/ST_ACTIONS>>>/) ||
      rawText.match(/<<<ST_ACTIONS>>>([\s\S]*)$/);
    if (!match) return { cleanText, appliedActions: [] };

    let jsonBody = match[1].trim();
    const fence = jsonBody.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
    if (fence) jsonBody = fence[1].trim();

    let actions: any[] = [];
    try {
      const parsed = JSON.parse(jsonBody);
      actions = Array.isArray(parsed) ? parsed : [parsed];
    } catch (e) {
      console.warn('[Storyteller] Failed to parse ST_ACTIONS JSON:', e, jsonBody.slice(0, 300));
      return { cleanText, appliedActions: [] };
    }

    const appliedActions: string[] = [];
    const projStore = useProjectStore.getState();
    const playerStore = usePlayerStore.getState();
    const activeNodeId = playerStore.session?.currentNodeId || '';

    const resolveSceneNode = (nodeIdRaw?: string) => {
      const proj = useProjectStore.getState().currentProject;
      if (!proj) return null;
      if (!nodeIdRaw || nodeIdRaw === 'current' || nodeIdRaw === 'active') {
        return proj.nodes.find((n) => n.id === activeNodeId && n.type === 'scene') || null;
      }
      return (
        proj.nodes.find((n) => n.id === nodeIdRaw && n.type === 'scene') ||
        proj.nodes.find((n) => n.type === 'scene' && n.label?.toLowerCase() === String(nodeIdRaw).toLowerCase()) ||
        null
      );
    };

    const resolveEntity = (idOrName?: string) => {
      const proj = useProjectStore.getState().currentProject;
      if (!proj || !idOrName) return null;
      const ents = proj.entities || [];
      return (
        ents.find((e) => e.id === idOrName) ||
        ents.find((e) => e.name.toLowerCase() === String(idOrName).toLowerCase()) ||
        null
      );
    };

    for (const act of actions) {
      if (!act || typeof act !== 'object') continue;
      const kind = String(act.action || '');

      try {
        if (kind === 'replaceInScene') {
          const node = resolveSceneNode(act.nodeId);
          const findStr = typeof act.find === 'string' ? act.find : '';
          const replaceStr = typeof act.replace === 'string' ? act.replace : '';
          if (node && findStr) {
            const data = (node.data || {}) as Record<string, any>;
            const oldText = String(data.storyText || '');
            let newText = oldText;
            if (oldText.includes(findStr)) {
              newText = oldText.replace(findStr, replaceStr);
            } else {
              // Whitespace-tolerant fallback match
              const escaped = findStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
              const re = new RegExp(escaped);
              if (re.test(oldText)) {
                newText = oldText.replace(re, replaceStr);
              }
            }
            if (newText !== oldText) {
              projStore.updateNode(node.id, { data: { ...data, storyText: newText } } as any);
              const curScene = usePlayerStore.getState().currentScene;
              if (curScene && curScene.nodeId === node.id) {
                usePlayerStore.getState().setCurrentScene({ ...curScene, storyText: newText });
              }
              appliedActions.push(
                node.id === activeNodeId ? 'Edited current scene wording' : `Edited scene "${node.label}"`
              );
            }
          }
        } else if (kind === 'updateSceneText') {
          const node = resolveSceneNode(act.nodeId);
          if (node && (typeof act.storyText === 'string' || typeof act.label === 'string' || Array.isArray(act.choices))) {
            const data = (node.data || {}) as Record<string, any>;
            const nextData: Record<string, any> = { ...data };
            if (typeof act.storyText === 'string') nextData.storyText = act.storyText;
            if (Array.isArray(act.choices) && act.choices.length > 0) {
              const existingChoices = Array.isArray(data.choices) ? data.choices : [];
              nextData.choices = act.choices.slice(0, 6).map((c: any, idx: number) => ({
                id: existingChoices[idx]?.id || `choice_st_${Date.now()}_${idx}`,
                label: typeof c === 'string' ? c : String(c?.label || c?.text || ''),
              }));
            }
            const nodePatch: Record<string, any> = { data: nextData };
            if (typeof act.label === 'string' && act.label.trim()) {
              nodePatch.label = act.label.trim();
            }
            projStore.updateNode(node.id, nodePatch as any);
            const curScene = usePlayerStore.getState().currentScene;
            if (curScene && curScene.nodeId === node.id) {
              usePlayerStore.getState().setCurrentScene({
                ...curScene,
                storyText: typeof nextData.storyText === 'string' ? nextData.storyText : curScene.storyText,
                choices: Array.isArray(nextData.choices)
                  ? nextData.choices.map((c: any) => ({ id: c.id, label: c.label, isAvailable: true }))
                  : curScene.choices,
              });
            }
            appliedActions.push(
              node.id === activeNodeId ? 'Updated current scene' : `Updated scene "${nodePatch.label || node.label}"`
            );
          }
        } else if (kind === 'updateEntity') {
          const ent = resolveEntity(act.entityId || act.name);
          if (ent) {
            const updates: Record<string, any> = {};
            if (typeof act.name === 'string' && act.name.trim()) updates.name = act.name.trim();
            if (typeof act.description === 'string') updates.description = act.description;
            if (typeof act.summary === 'string') updates.summary = act.summary;
            if (typeof act.ttsVoice === 'string' && act.ttsVoice.trim()) updates.ttsVoice = act.ttsVoice.trim();
            if (typeof act.isPlayerCharacter === 'boolean') updates.isPlayerCharacter = act.isPlayerCharacter;
            if (act.profilePatch && typeof act.profilePatch === 'object' && !Array.isArray(act.profilePatch)) {
              updates.profile = { ...(ent.profile || {}), ...act.profilePatch };
            }
            if (Array.isArray(act.stateChanges) && act.stateChanges.length > 0) {
              const curNode = resolveSceneNode('current');
              const prevHist = Array.isArray(ent.stateHistory) ? ent.stateHistory : [];
              updates.stateHistory = [
                ...prevHist,
                {
                  sceneId: activeNodeId || 'storyteller_edit',
                  sceneLabel: curNode?.label || 'Storyteller Edit',
                  sceneSummary: 'Direct Storyteller edit',
                  timestamp: Date.now(),
                  stateChanges: act.stateChanges.map((s: any) => String(s)),
                },
              ];
            }
            if (Object.keys(updates).length > 0) {
              projStore.updateEntity(ent.id, updates);
              appliedActions.push(`Updated ${updates.name || ent.name}`);
            }
          }
        } else if (kind === 'createEntity') {
          const name = typeof act.name === 'string' ? act.name.trim() : '';
          if (name) {
            const validCats = ['character', 'location', 'object', 'concept'];
            const category = validCats.includes(act.category) ? act.category : 'character';
            const newEntity: any = {
              id: `entity_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              category,
              name,
              description: typeof act.description === 'string' ? act.description : '',
              summary: typeof act.summary === 'string' ? act.summary : undefined,
              ttsVoice: typeof act.ttsVoice === 'string' ? act.ttsVoice : undefined,
              isPlayerCharacter: Boolean(act.isPlayerCharacter),
              profile: act.profile && typeof act.profile === 'object' ? act.profile : undefined,
              stateHistory: [],
            };
            projStore.addEntity(newEntity);
            appliedActions.push(`Created ${category}: ${name}`);
          }
        } else if (kind === 'deleteEntity') {
          const ent = resolveEntity(act.entityId || act.name);
          if (ent) {
            projStore.deleteEntity(ent.id);
            appliedActions.push(`Removed entity: ${ent.name}`);
          }
        } else if (kind === 'updateVariable') {
          const varName = typeof act.name === 'string' ? act.name.trim() : '';
          if (varName && 'value' in act) {
            usePlayerStore.getState().updateVariable(varName, act.value);
            const proj = useProjectStore.getState().currentProject;
            const globalVar = proj?.globalVariables?.find((v) => v.name === varName);
            if (globalVar) {
              projStore.updateVariable(globalVar.id, { defaultValue: act.value } as any);
            }
            appliedActions.push(`Set ${varName} = ${JSON.stringify(act.value)}`);
          }
        } else if (kind === 'updateProjectTitle') {
          const title = typeof act.title === 'string' ? act.title.trim() : '';
          if (title) {
            projStore.updateProjectInfo({ title });
            appliedActions.push(`Renamed project to "${title}"`);
          }
        }
      } catch (err) {
        console.warn('[Storyteller] Failed executing action:', act, err);
      }
    }

    if (appliedActions.length > 0) {
      const updatedProj = useProjectStore.getState().currentProject;
      if (updatedProj) {
        usePlayerStore.setState({ project: updatedProj });
      }
      persistCheckpointRef.current?.('storyteller-agent-edit');
    }

    return { cleanText, appliedActions };
  }, [stripStorytellerActionsForDisplay]);

  /**
   * Handle sending a message to "The Storyteller" AI chat.
   * Streams the response via SSE from /api/v2/ai/storyteller-chat with the
   * COMPLETE verbatim wording of every scene, all entity profiles/histories,
   * live variables, and agentic live-edit execution when requested.
   */
  const handleStorytellerSend = useCallback(async (text: string, editFromIndex?: number) => {
    const cleaned = text.trim();
    if (!cleaned) return;
    // If editing an earlier message, rewind to right before that message so the
    // old message + old Storyteller reply (and any later turns) are cleanly replaced.
    const isEdit = typeof editFromIndex === 'number' && editFromIndex >= 0 && editFromIndex < storytellerMessagesRef.current.length;
    const baseMessages = isEdit
      ? storytellerMessagesRef.current.slice(0, editFromIndex)
      : storytellerMessagesRef.current;

    const userMsg = { role: 'user' as const, content: cleaned, timestamp: Date.now() };
    const priorHistory = baseMessages
      .slice(-16)
      .map((m) => ({ role: m.role, content: m.content }));
    const withUser = [...baseMessages, userMsg];
    storytellerMessagesRef.current = withUser;
    setStorytellerMessages(withUser);
    persistStorytellerState(
      withUser,
      storytellerIncludeRef.current,
      isEdit ? 'storyteller-edit-resubmit' : 'storyteller-user-msg'
    );
    setStorytellerGenerating(true);
    setStorytellerStreamText('');

    // Build FULL VERBATIM game context for the storyteller (complete scene texts + full profiles!)
    const project = useProjectStore.getState().currentProject;
    const playerSession = usePlayerStore.getState().session;
    if (!project || !playerSession) {
      setStorytellerGenerating(false);
      return;
    }

    let gameContext = '';
    try {
      const { buildStorytellerFullContext } = await import('@/services/gameStateAPI.context');
      gameContext = buildStorytellerFullContext(project, playerSession);
    } catch {
      gameContext = `Project: ${project.info.title}\nScene: ${playerSession.currentNodeId}`;
    }

    const { STORYTELLER_CHAT_SYSTEM_PROMPT } = await import('@/stores/useImageGenStore');
    const systemPrompt = STORYTELLER_CHAT_SYSTEM_PROMPT;

    const controller = new AbortController();
    storytellerAbortRef.current = () => controller.abort();

    const writerCfg = useImageGenStore.getState().writer;
    authFetch('/api/v2/ai/storyteller-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: cleaned,
        systemPrompt,
        gameContext,
        history: priorHistory,
        providerOverride: writerCfg.provider || undefined,
        modelOverride: writerCfg.model || undefined,
        apiKeyOverride: writerCfg.apiKey?.trim() || undefined,
      }),
      signal: controller.signal,
    }).then(async (res) => {
      if (!res.ok) {
        const errText = await res.text().catch(() => 'Unknown error');
        throw new Error(`Storyteller API error (${res.status}): ${errText}`);
      }
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let fullText = '';
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const parsed = JSON.parse(line.slice(6));
            if (parsed.type === 'text') {
              fullText += parsed.text;
              setStorytellerStreamText(stripStorytellerActionsForDisplay(fullText));
            } else if (parsed.type === 'error') {
              throw new Error(parsed.error || 'Storyteller stream error');
            }
          } catch (parseErr) {
            if (parseErr instanceof Error && parseErr.message !== 'Unexpected end of JSON input' && !parseErr.message.startsWith('Unexpected token')) {
              throw parseErr;
            }
          }
        }
      }

      const { cleanText, appliedActions } = executeStorytellerActions(fullText);
      const displayContent =
        cleanText ||
        (appliedActions.length > 0 ? `Done — applied: ${appliedActions.join(', ')}.` : fullText.trim());
      const assistantMsg = {
        role: 'assistant' as const,
        content: displayContent,
        timestamp: Date.now(),
        ...(appliedActions.length > 0 ? { appliedActions } : {}),
      };
      const finalMsgs = [...storytellerMessagesRef.current, assistantMsg];
      storytellerMessagesRef.current = finalMsgs;
      setStorytellerMessages(finalMsgs);
      persistStorytellerState(finalMsgs, storytellerIncludeRef.current, 'storyteller-reply');
      setStorytellerGenerating(false);
      setStorytellerStreamText('');
      // If TTS is turned ON, immediately read ONLY the clean prose aloud (never JSON)!
      if (useImageGenStore.getState().tts.enabled && displayContent.length > 0) {
        startTTS(displayContent, '__storyteller__', { preserveNodeAudio: true });
      }
    }).catch(err => {
      if (err.name === 'AbortError') {
        console.log('[Storyteller] Chat aborted by user');
      } else {
        console.error('[Storyteller] Chat error:', err);
        const errorMsg = {
          role: 'assistant' as const,
          content: `(The Storyteller is unavailable right now. Error: ${err.message || 'Unknown error'}.)`,
          timestamp: Date.now(),
        };
        const withErr = [...storytellerMessagesRef.current, errorMsg];
        storytellerMessagesRef.current = withErr;
        setStorytellerMessages(withErr);
      }
      setStorytellerGenerating(false);
      setStorytellerStreamText('');
    });
  }, [persistStorytellerState, startTTS, stripStorytellerActionsForDisplay, executeStorytellerActions]);

  // ── Graph-Aware Back / Forward & In-Player Branching Helpers ──
  const liveGraphProject = useProjectStore((s) => s.currentProject) || project;

  const getParentSceneId = useCallback((proj: Project | null, nodeId: string | undefined): string | null => {
    if (!proj || !nodeId) return null;
    // Prefer session.history if its last entry is a valid different scene node
    if (session && session.history.length > 0) {
      const lastHist = session.history[session.history.length - 1];
      if (lastHist && lastHist !== nodeId && proj.nodes.some((n) => n.id === lastHist && n.type === 'scene')) {
        return lastHist;
      }
    }
    // Otherwise walk incoming edges in the story graph (works even after cold app restart!)
    const visited = new Set<string>([nodeId]);
    const queue: string[] = [nodeId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const incoming = proj.edges.filter((e) => e.target === cur && e.source !== cur);
      for (const edge of incoming) {
        if (visited.has(edge.source)) continue;
        visited.add(edge.source);
        const srcNode = proj.nodes.find((n) => n.id === edge.source);
        if (srcNode?.type === 'scene') return srcNode.id;
        if (srcNode) queue.push(srcNode.id);
      }
    }
    return null;
  }, [session]);

  const getChildScenes = useCallback((proj: Project | null, nodeId: string | undefined): Array<{ nodeId: string; label: string }> => {
    if (!proj || !nodeId) return [];
    const srcNode = proj.nodes.find((n) => n.id === nodeId);
    const srcChoices = ((srcNode?.data as any)?.choices as Array<{ id: string; label?: string }>) || [];
    const outgoing = proj.edges.filter((e) => e.source === nodeId && e.target !== nodeId);
    const seen = new Set<string>();
    const results: Array<{ nodeId: string; label: string }> = [];

    for (const edge of outgoing) {
      // Walk past any non-scene nodes if needed
      let targetId = edge.target;
      const targetNode = proj.nodes.find((n) => n.id === targetId);
      if (!targetNode || targetNode.type !== 'scene' || seen.has(targetId)) continue;
      seen.add(targetId);
      const choiceObj = srcChoices.find((c) => c.id === edge.sourceHandle);
      const label =
        (choiceObj?.label && String(choiceObj.label).trim()) ||
        (targetNode.data as any)?.playerAction ||
        targetNode.label ||
        'Next scene';
      results.push({ nodeId: targetId, label: String(label).slice(0, 48) });
    }
    return results;
  }, []);

  const navigateToGraphScene = useCallback((targetNodeId: string, opts?: { pushForward?: string; nextForwardStack?: string[]; pushHistory?: string; popHistory?: boolean }) => {
    if (!session || !liveGraphProject) return;

    // Cancel any in-progress generation cleanly
    if (owAbortRef.current) owAbortRef.current();
    setOwGenerating(false);
    setOwPendingResult(null);
    owPendingNodeRef.current = null;
    setOwStreamText('');
    setOwStatuses([]);
    setBranchMenuOpen(false);
    stopTTS();

    // Update forward stack
    if (opts?.nextForwardStack !== undefined) {
      setForwardStack(opts.nextForwardStack);
    } else if (opts?.pushForward) {
      setForwardStack((prev) => [opts.pushForward!, ...prev.filter((id) => id !== opts.pushForward)]);
    }

    // Update player session history + currentNodeId
    const curHist = session.history || [];
    let nextHist = curHist;
    if (opts?.popHistory) {
      nextHist = curHist.length > 0 && curHist[curHist.length - 1] === targetNodeId
        ? curHist.slice(0, -1)
        : curHist;
    } else if (opts?.pushHistory) {
      nextHist = [...curHist, opts.pushHistory];
    }

    lastProcessedNodeRef.current = targetNodeId;
    usePlayerStore.setState((state) => ({
      session: state.session ? { ...state.session, history: nextHist, currentNodeId: targetNodeId } : state.session,
    }));

    processNode(liveGraphProject, targetNodeId);
    autosave().catch(() => {});
    console.log(`[AdventureEngine] In-player navigation → ${targetNodeId}`);
  }, [session, liveGraphProject, processNode, stopTTS, autosave]);

  /**
   * Step BACK to the previous scene along the current branch (works even after cold restart!).
   */
  const handleGoBackScene = useCallback(() => {
    if (!session || !liveGraphProject) return;
    const parentId = getParentSceneId(liveGraphProject, session.currentNodeId);
    if (!parentId) return;
    navigateToGraphScene(parentId, {
      pushForward: session.currentNodeId,
      popHistory: true,
    });
  }, [session, liveGraphProject, getParentSceneId, navigateToGraphScene]);

  /**
   * Step FORWARD (redo) along the branch we stepped back from, or into a chosen/latest child branch!
   */
  const handleGoForwardScene = useCallback((explicitTargetId?: string) => {
    if (!session || !liveGraphProject) return;
    if (explicitTargetId) {
      const nextStack = forwardStack[0] === explicitTargetId ? forwardStack.slice(1) : [];
      navigateToGraphScene(explicitTargetId, {
        nextForwardStack: nextStack,
        pushHistory: session.currentNodeId,
      });
      return;
    }
    if (forwardStack.length > 0) {
      const [nextId, ...rest] = forwardStack;
      if (liveGraphProject.nodes.some((n) => n.id === nextId)) {
        navigateToGraphScene(nextId, {
          nextForwardStack: rest,
          pushHistory: session.currentNodeId,
        });
        return;
      }
    }
    const children = getChildScenes(liveGraphProject, session.currentNodeId);
    if (children.length > 0) {
      // Pick the most recent (last created) child branch by default
      const target = children[children.length - 1];
      navigateToGraphScene(target.nodeId, {
        nextForwardStack: [],
        pushHistory: session.currentNodeId,
      });
    }
  }, [session, liveGraphProject, forwardStack, getChildScenes, navigateToGraphScene]);

  /**
   * Jump straight back to the latest scene at the tip of the longest branch in 1 tap.
   */
  const handleJumpToLatestScene = useCallback(() => {
    if (!session || !liveGraphProject) return;
    const latest = findLongestBranchLatestScene(
      liveGraphProject.nodes,
      liveGraphProject.edges,
      liveGraphProject.settings?.startNodeId
    );
    if (latest && latest.id !== session.currentNodeId) {
      navigateToGraphScene(latest.id, {
        nextForwardStack: [],
        pushHistory: session.currentNodeId,
      });
    }
  }, [session, liveGraphProject, navigateToGraphScene]);

  // Derived graph navigation flags for Play Mode toolbar
  const parentSceneId = getParentSceneId(liveGraphProject, session?.currentNodeId);
  const childScenes = getChildScenes(liveGraphProject, session?.currentNodeId);
  const canGoBack = !!parentSceneId;
  const canGoForward = forwardStack.length > 0 || childScenes.length > 0;
  const latestBranchNode = liveGraphProject
    ? findLongestBranchLatestScene(liveGraphProject.nodes, liveGraphProject.edges, liveGraphProject.settings?.startNodeId)
    : null;
  const isViewingEarlierScene = !!(latestBranchNode && session?.currentNodeId && latestBranchNode.id !== session.currentNodeId);

  // Track desktop vs portrait/mobile viewport so Layout A uses a single unified
  // touch-scrollable reading column on phones (no nested scroll traps!) and
  // side-by-side Split Screen on desktop screens.
  const [isDesktopViewport, setIsDesktopViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const readingScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onResize = () => setIsDesktopViewport(window.innerWidth >= 1024);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Reset scroll cleanly to the top whenever a new scene loads so the player
  // immediately sees the new scene illustration and opening narration.
  useEffect(() => {
    if (readingScrollRef.current) {
      readingScrollRef.current.scrollTop = 0;
    }
  }, [currentScene?.nodeId]);

  // Clean up open world abort on unmount
  useEffect(() => {
    return () => {
      if (owAbortRef.current) owAbortRef.current();
    };
  }, []);

  // Get theme class
  const themeClass = project
    ? `theme-${project.info.theme}`
    : 'theme-modern';

  // Loading state
  if (isLoading) {
    return (
      <div className="h-[100dvh] bg-black flex items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <div className="w-12 h-12 border-4 border-gray-600 border-t-white rounded-full animate-spin" />
          <p className="text-white">Loading adventure...</p>
        </div>
      </div>
    );
  }

  // Error state
  if (error || !project || !currentScene) {
    return (
      <div className="h-[100dvh] bg-black flex items-center justify-center">
        <div className="text-center text-white">
          <h1 className="text-2xl font-bold mb-4">
            {error || 'Unable to start game'}
          </h1>
          <button
            onClick={() => navigate(isCowriteMode ? '/cowrite' : '/game')}
            className="px-6 py-3 bg-white/20 rounded-lg hover:bg-white/30 transition-colors"
          >
            Back to Dashboard
          </button>
        </div>
      </div>
    );
  }

  const isDreamRoomScene = currentScene.backgroundImage?.includes('dreamroom')
    || project.nodes.find((n) => n.id === currentScene.nodeId)?.label === 'The Dream Room';

  const handleExitTo = async (destPath: string) => {
    try {
      if (owAbortRef.current) owAbortRef.current();
      await autosave();
      if (openWorldMode) {
        const projStore = useProjectStore.getState();
        if (projStore.currentProject) {
          await projStore.saveProject();
        }
      }
    } catch (err) {
      console.error('[AdventureEngine] Error during exit save:', err);
    }
    if (session?.currentNodeId) {
      useEditorStore.getState().setFocusNodeId(session.currentNodeId);
    }
    setOpenWorldMode(false);
    navigate(destPath);
  };

  const rawEntities = useProjectStore.getState().currentProject?.entities || project.entities || [];
  // Sort so ALL characters (PC first, then all NPCs) come first, followed by locations & objects
  const liveEntities = [...rawEntities].sort((a, b) => {
    const rank = (e: Entity) =>
      e.isPlayerCharacter ? 0
        : e.category === 'character' ? 1
          : e.category === 'location' ? 2
            : e.category === 'object' ? 3
              : 4;
    return rank(a) - rank(b);
  });
  const activeSceneImageSrc = currentScene.backgroundImage || prevImage || prevImageRef.current;

  return (
    <div className={`h-[100dvh] w-full relative overflow-hidden ${themeClass} bg-gray-950`}>
      {/* Fullscreen Background Image (Cinema mode OR subtle backdrop behind Split mode) */}
      <div className={`absolute inset-0 z-0 ${openWorldMode && splitScreenMode ? 'opacity-20 blur-xl scale-105' : ''}`}>
        {(prevImage || (!currentScene.backgroundImage && prevImageRef.current)) && (
          <img
            src={getBlobUrl(prevImage || prevImageRef.current)}
            alt=""
            className="absolute inset-0 w-full h-full object-cover"
          />
        )}
        {currentScene.backgroundImage ? (
          <img
            src={getBlobUrl(currentScene.backgroundImage)}
            alt="Scene background"
            className="absolute inset-0 w-full h-full object-cover"
            style={{
              opacity: imageOpacity,
              transition: 'opacity 1.5s ease-in-out',
            }}
          />
        ) : !prevImage ? (
          <div className="w-full h-full bg-gradient-to-br from-gray-950 via-slate-900 to-gray-900" />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/30 to-black/50" />
      </div>

      {/* HUD Layer */}
      {(!openWorldMode || !splitScreenMode) && (
        <div className="absolute inset-0 z-10 pointer-events-none">
          <HUD
            variables={session?.variables || {}}
            variableDefinitions={project?.globalVariables || []}
          />
        </div>
      )}

      {/* Top Navigation & Controls Bar */}
      <div className="absolute top-0 left-0 right-0 z-30 px-2.5 sm:px-4 py-2.5 flex justify-between items-center gap-2 bg-gradient-to-b from-black/75 via-black/40 to-transparent">
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
          {/* Home / Start Menu */}
          <button
            onClick={() => handleExitTo('/')}
            className="p-2 rounded-lg bg-black/45 hover:bg-black/70 border border-white/10 text-white/80 hover:text-white transition-colors"
            title="Start Menu (auto-saves)"
          >
            <Home size={18} />
          </button>

          {/* Scene Tree / Branching Graph */}
          <button
            onClick={() => handleExitTo(isCowriteMode ? `/cowrite/edit/${projectId}` : `/edit/${projectId}`)}
            className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-black/45 hover:bg-black/70 border border-white/10 text-white/80 hover:text-white transition-colors text-xs"
            title="View Scene Tree & Jump/Branch to any scene"
          >
            <GitBranch size={15} className="text-sky-300" />
            <span>Scenes</span>
          </button>

          {/* Back / Forward (Undo / Redo) along current story branch — works even after restart! */}
          {openWorldMode && session && !owGenerating && (canGoBack || canGoForward) && (
            <div className="flex items-center gap-1 bg-black/45 border border-white/10 rounded-lg p-0.5">
              <button
                onClick={handleGoBackScene}
                disabled={!canGoBack}
                className="p-1.5 rounded-md text-white/85 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                title="Previous scene (step back along branch)"
              >
                <Undo2 size={16} />
              </button>
              <button
                onClick={() => handleGoForwardScene()}
                disabled={!canGoForward}
                className="p-1.5 rounded-md text-white/85 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                title={forwardStack.length > 0 ? 'Next scene (redo forward)' : 'Next scene on branch'}
              >
                <Redo2 size={16} />
              </button>
              {childScenes.length > 1 && (
                <button
                  onClick={() => setBranchMenuOpen((o) => !o)}
                  className="px-1.5 py-1 rounded-md text-[10px] font-semibold bg-amber-500/25 text-amber-200 hover:bg-amber-500/40 transition-colors"
                  title="Switch between branches from this scene"
                >
                  {childScenes.length}↗
                </button>
              )}
            </div>
          )}
        </div>

        {/* Center/Right Action Pills */}
        <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
          {/* Pending Reference Image Proposals Badge */}
          {pendingProposals.length > 0 && (
            <button
              onClick={() => setShowApprovalOverlay(true)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-purple-600/85 hover:bg-purple-500 text-white text-xs font-semibold border border-purple-300/40 shadow-lg shadow-purple-600/30 animate-pulse"
              title="Review proposed character & location reference images"
            >
              <Sparkles size={14} />
              <span>Portraits ({pendingProposals.length})</span>
            </button>
          )}

          {/* Ask the Storyteller — Always accessible on Mobile APK & Desktop! */}
          {openWorldMode && (
            <button
              onClick={() => setShowStorytellerChat(true)}
              className="relative flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-amber-950/65 hover:bg-amber-900/75 border border-amber-400/35 text-amber-200 hover:text-amber-100 text-xs transition-colors"
              title="Ask the Storyteller (Chat, Voice & TTS)"
            >
              <BookOpen size={16} className="text-amber-300" />
              <span className="hidden sm:inline">Storyteller</span>
              {storytellerMessages.length > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-400/30 text-amber-100 text-[10px] font-mono">
                  {storytellerMessages.length}
                </span>
              )}
            </button>
          )}

          {/* Cast & Entities Drawer */}
          {openWorldMode && (
            <button
              onClick={() => {
                setEntityManagerCategory('character');
                setShowEntityManager(true);
              }}
              className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-black/45 hover:bg-black/70 border border-white/10 text-white/85 hover:text-white text-xs transition-colors"
              title="Characters, Style Sheets, Locations, Objects & Voices"
            >
              <Users size={16} className="text-purple-300" />
              <span className="hidden sm:inline">Cast &amp; World</span>
              {liveEntities.length > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-purple-500/30 text-purple-200 text-[10px] font-mono">
                  {liveEntities.length}
                </span>
              )}
            </button>
          )}

          {/* TTS Voiceover Play/Mute */}
          <button
            onClick={handleToggleTTS}
            className={`p-2 rounded-lg border transition-colors ${
              ttsState === 'playing' || ttsState === 'loading'
                ? 'bg-emerald-600/50 border-emerald-400/50 text-emerald-200'
                : 'bg-black/45 hover:bg-black/70 border-white/10 text-white/75 hover:text-white'
            }`}
            title={ttsState === 'playing' ? 'Stop narration' : 'Narrate scene (Gemini TTS)'}
          >
            {ttsState === 'playing' || ttsState === 'loading' ? <Volume2 size={18} /> : <VolumeX size={18} />}
          </button>

          {/* Split-Screen / Cinema Toggle (Desktop) */}
          {openWorldMode && (
            <button
              onClick={() => setSplitScreenMode((s) => !s)}
              className="hidden lg:flex items-center gap-1 p-2 rounded-lg bg-black/45 hover:bg-black/70 border border-white/10 text-white/75 hover:text-white transition-colors"
              title={splitScreenMode ? 'Switch to Fullscreen Cinema overlay' : 'Switch to Split Story + Right Screen Image'}
            >
              {splitScreenMode ? <Maximize2 size={17} /> : <Columns size={17} />}
            </button>
          )}

          {/* AI & Voice Settings */}
          <button
            onClick={() => setShowAISettings(true)}
            className="p-2 rounded-lg bg-black/45 hover:bg-black/70 border border-white/10 text-white/75 hover:text-white transition-colors"
            title="AI, Image, Voice (TTS) & Mic Settings"
          >
            <Settings size={18} />
          </button>
        </div>
      </div>

      {/* Cross-Device Sync & Conflict Protection Banner */}
      {syncNotice && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50 w-[min(94vw,34rem)] px-3 py-2 rounded-xl bg-amber-950/95 backdrop-blur-md border border-amber-400/50 shadow-2xl flex items-center justify-between gap-2 text-xs text-amber-100">
          <span className="leading-snug">{syncNotice.message}</span>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {syncNotice.hasNewerScenes && (
              <button
                onClick={() => {
                  handleJumpToLatestScene();
                  setSyncNotice(null);
                }}
                className="px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-black font-semibold text-[11px] flex items-center gap-1"
              >
                <FastForward size={12} />
                <span>Latest</span>
              </button>
            )}
            <button
              onClick={() => setSyncNotice(null)}
              className="p-1 text-amber-200/70 hover:text-white"
              aria-label="Dismiss sync notice"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* Branch Switcher Popover (when current scene has multiple outgoing branches) */}
      {branchMenuOpen && childScenes.length > 1 && (
        <div className="fixed top-14 left-2.5 z-50 w-72 max-w-[85vw] rounded-xl bg-gray-950/95 backdrop-blur-md border border-amber-400/35 shadow-2xl p-2 space-y-1">
          <div className="flex items-center justify-between px-2 py-1 border-b border-white/10">
            <span className="text-[11px] font-semibold text-amber-200 uppercase tracking-wider">
              Branches From Here ({childScenes.length})
            </span>
            <button
              onClick={() => setBranchMenuOpen(false)}
              className="text-white/50 hover:text-white text-xs px-1"
            >
              ×
            </button>
          </div>
          {childScenes.map((child, idx) => (
            <button
              key={child.nodeId}
              onClick={() => handleGoForwardScene(child.nodeId)}
              className="w-full text-left px-2.5 py-2 rounded-lg bg-white/5 hover:bg-amber-500/20 text-xs text-white/90 transition-colors flex items-center gap-2"
            >
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 flex-shrink-0">
                B{idx + 1}
              </span>
              <span className="truncate">{child.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* ===================================================================== */}
      {/* LAYOUT A: PORTRAIT-OPTIMIZED MOBILE & SPLIT-SCREEN DESKTOP            */}
      {/*   - Portrait Mobile (<lg): Tall Cinema Image Card + Cast Strip on top */}
      {/*     → Readable Story & Choices in middle → Docked Input/Mic at bottom */}
      {/*   - Desktop (lg+): Left = Story + Choices + Input | Right = Scene Art */}
      {/* ===================================================================== */}
      {openWorldMode && splitScreenMode ? (
        isDesktopViewport ? (
        /* DESKTOP SPLIT-SCREEN: Left = Scrollable Story/Choices + Pinned Input | Right = Pinned Cinema Image + Cast */
        <div className="relative z-20 h-[100dvh] w-full pt-14 flex flex-row overflow-hidden">
          {/* LEFT COLUMN: Story + Choices + Docked Input */}
          <div className="flex-1 min-h-0 flex flex-col px-4 pb-4 pt-4 pr-2 gap-2 overflow-hidden">
            <div
              ref={readingScrollRef}
              className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-1 scrollbar-thin"
            >
              {owGenerating ? (
                <DialogBox
                  speakerName="Narrator"
                  text={owStreamText || 'Thinking & weaving the next scene...'}
                  onComplete={() => {}}
                  textSpeed={0}
                  inlineScroll={false}
                  ttsState={useImageGenStore.getState().tts.enabled ? ttsState : 'disabled'}
                  onToggleTTS={handleToggleTTS}
                />
              ) : (
                <DialogBox
                  speakerName={currentScene.speakerName}
                  text={currentScene.storyText}
                  onComplete={handleTypingComplete}
                  textSpeed={(dialogEditing || quickGenerating || owJustStreamedRef.current) ? 0 : preferences.textSpeed}
                  inlineScroll={false}
                  editable={dialogEditing}
                  onTextChange={handleSceneTextEdit}
                  ttsState={useImageGenStore.getState().tts.enabled ? ttsState : 'disabled'}
                  onToggleTTS={handleToggleTTS}
                  onEditQuickMessage={handleEditQuickMessage}
                  quickBusy={quickGenerating || owGenerating}
                />
              )}

              {owPendingResult && (
                <button
                  onClick={() => handleAdvanceToOwScene()}
                  className="w-full py-3.5 px-4 rounded-xl text-base font-semibold bg-gradient-to-r from-amber-500 to-yellow-400 text-black hover:from-amber-400 hover:to-yellow-300 shadow-lg shadow-amber-500/30 animate-pulse transition-all"
                >
                  Continue to Next Scene →
                </button>
              )}

              {!isTyping && currentScene.choices.length > 0 && !owGenerating && !owPendingResult && !isDreamRoomScene && (
                <div className="pb-4">
                  <ChoiceList
                    choices={currentScene.choices}
                    onSelect={handleChoice}
                  />
                </div>
              )}
            </div>

            {!owGenerating && (
              <div className="flex-shrink-0 space-y-1.5">
                {isViewingEarlierScene && !isDreamRoomScene && (
                  <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-amber-500/15 border border-amber-400/35 text-xs text-amber-100">
                    <span className="truncate">
                      Viewing earlier scene — type/speak to create a new branch here
                    </span>
                    <button
                      onClick={handleJumpToLatestScene}
                      className="flex items-center gap-1 px-2 py-0.5 rounded-lg bg-amber-500/30 hover:bg-amber-500/50 text-amber-100 font-semibold flex-shrink-0"
                    >
                      <FastForward size={12} />
                      <span>Latest</span>
                    </button>
                  </div>
                )}
                <OpenWorldInput
                  onSubmit={(text, attachedImages) => {
                    owExistingChoiceRef.current = null;
                    handleOpenWorldAction(text, attachedImages);
                  }}
                  onQuickSubmit={!isDreamRoomScene ? handleQuickReply : undefined}
                  disabled={owGenerating}
                  quickGenerating={quickGenerating}
                  placeholder={
                    isDreamRoomScene
                      ? 'Describe your story or tap mic...'
                      : isViewingEarlierScene
                        ? 'Type or speak to branch from this scene...'
                        : 'What do you say or do?'
                  }
                />
              </div>
            )}
          </div>

          {/* RIGHT COLUMN: Pinned Cinema Stage + Cast Strip */}
          <div className="w-[48%] xl:w-[50%] flex-shrink-0 p-4 pl-2 flex flex-col gap-2">
            <div
              onClick={() => activeSceneImageSrc && setImageLightboxOpen(true)}
              className="relative w-full flex-1 rounded-2xl overflow-hidden bg-black/70 border border-white/15 shadow-2xl cursor-zoom-in group"
              title="Tap to inspect full-size scene image"
            >
              {activeSceneImageSrc ? (
                <img
                  src={getBlobUrl(activeSceneImageSrc)}
                  alt="Current scene illustration"
                  className="w-full h-full object-cover transition-opacity duration-700"
                  style={{ opacity: imageOpacity }}
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center text-white/40 text-xs gap-2 p-6 text-center">
                  <Sparkles className="w-8 h-8 text-purple-400/50 animate-pulse" />
                  <span>Scene image will appear here</span>
                </div>
              )}

              {owGenerating && (
                <div className="absolute top-3 left-3 px-2.5 py-1 rounded-full bg-black/75 backdrop-blur-sm border border-purple-400/40 text-[11px] text-purple-200 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 animate-spin" />
                  <span>Generating next beat...</span>
                </div>
              )}

              <div className="absolute bottom-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-sm border border-white/10 text-[10px] text-white/85 pointer-events-none">
                Tap to zoom
              </div>
            </div>

            {liveEntities.length > 0 && (
              <div className="flex items-center gap-2 overflow-x-auto touch-pan-x py-0.5 px-0.5 scrollbar-thin">
                {liveEntities.map((ent) => (
                  <button
                    key={ent.id}
                    onClick={() => {
                      setPendingProposals([{
                        entityId: ent.id,
                        entityName: ent.name,
                        category: ent.category,
                        isPlayerCharacter: ent.isPlayerCharacter,
                        description: ent.description || ent.summary || '',
                        prompt: ent.summary || ent.description?.slice(0, 350) || ent.name,
                        imageDataUrl: ent.referenceImage,
                        styleSheetDataUrl: ent.styleSheetImage,
                        stage: 'portrait',
                      }]);
                      setShowApprovalOverlay(true);
                    }}
                    className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-black/55 hover:bg-black/80 active:scale-[0.98] border border-white/10 hover:border-purple-400/50 transition-all flex-shrink-0"
                    title={`${ent.name} — Tap to view/refine portrait or Character Style Sheet`}
                  >
                    {ent.referenceImage && !ent.referenceImage.startsWith('asset:') ? (
                      <img
                        src={getBlobUrl(ent.referenceImage)}
                        alt={ent.name}
                        className="w-7 h-7 rounded-lg object-cover border border-white/20"
                      />
                    ) : (
                      <div className="w-7 h-7 rounded-lg bg-purple-500/20 border border-purple-400/30 flex items-center justify-center text-[10px] text-purple-200 font-bold">
                        {ent.name.slice(0, 2).toUpperCase()}
                      </div>
                    )}
                    <div className="text-left">
                      <p className="text-xs font-medium text-white/90 leading-tight max-w-[110px] truncate">{ent.name}</p>
                      <p className="text-[10px] text-white/50 leading-tight">
                        {ent.isPlayerCharacter ? 'PC' : ent.category}
                        {ent.styleSheetImage ? ' · Sheet ✓' : ''}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        ) : (
        /* PORTRAIT MOBILE: Unified smooth-scroll reading column (Cinema Image + Cast + Full Story + Choices)
           with Top Bar & Bottom Action/Mic Bar pinned cleanly — ZERO nested scroll traps! */
        <div className="relative z-20 h-[100dvh] w-full pt-14 flex flex-col overflow-hidden">
          <div
            ref={readingScrollRef}
            className="flex-1 min-h-0 overflow-y-auto touch-pan-y px-2.5 pt-1 pb-6 space-y-2.5 scrollbar-thin"
            style={{ WebkitOverflowScrolling: 'touch', overscrollBehaviorY: 'contain' }}
          >
            {/* Cinema Scene Image (scrolls smoothly away when reading long narration!) */}
            <div
              onClick={() => activeSceneImageSrc && setImageLightboxOpen(true)}
              className="relative w-full aspect-video max-h-[34dvh] min-h-[185px] rounded-2xl overflow-hidden bg-black/70 border border-white/15 shadow-2xl cursor-zoom-in"
              title="Tap to inspect full-size scene image"
            >
              {activeSceneImageSrc ? (
                <img
                  src={getBlobUrl(activeSceneImageSrc)}
                  alt="Current scene illustration"
                  className="w-full h-full object-cover transition-opacity duration-700"
                  style={{ opacity: imageOpacity }}
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center text-white/40 text-xs gap-2 p-6 text-center">
                  <Sparkles className="w-8 h-8 text-purple-400/50 animate-pulse" />
                  <span>Scene image will appear here</span>
                </div>
              )}

              {owGenerating && (
                <div className="absolute top-2.5 left-2.5 px-2.5 py-1 rounded-full bg-black/75 backdrop-blur-sm border border-purple-400/40 text-[11px] text-purple-200 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 animate-spin" />
                  <span>Generating next beat...</span>
                </div>
              )}

              <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-sm border border-white/10 text-[10px] text-white/85 pointer-events-none">
                Tap to zoom
              </div>
            </div>

            {/* Horizontal Cast Avatar Strip — ALL characters & world entities, freely scrollable! */}
            {liveEntities.length > 0 && (
              <div className="flex items-center gap-1.5 overflow-x-auto touch-pan-x py-0.5 px-0.5 scrollbar-hide" style={{ WebkitOverflowScrolling: 'touch' }}>
                {liveEntities.map((ent) => (
                  <button
                    key={ent.id}
                    onClick={() => {
                      setPendingProposals([{
                        entityId: ent.id,
                        entityName: ent.name,
                        category: ent.category,
                        isPlayerCharacter: ent.isPlayerCharacter,
                        description: ent.description || ent.summary || '',
                        prompt: ent.summary || ent.description?.slice(0, 350) || ent.name,
                        imageDataUrl: ent.referenceImage,
                        styleSheetDataUrl: ent.styleSheetImage,
                        stage: 'portrait',
                      }]);
                      setShowApprovalOverlay(true);
                    }}
                    className="flex items-center gap-1.5 px-2 py-1 rounded-xl bg-black/55 active:scale-[0.98] border border-white/10 transition-all flex-shrink-0"
                  >
                    {ent.referenceImage && !ent.referenceImage.startsWith('asset:') ? (
                      <img
                        src={getBlobUrl(ent.referenceImage)}
                        alt={ent.name}
                        className="w-6 h-6 rounded-lg object-cover border border-white/20"
                      />
                    ) : (
                      <div className="w-6 h-6 rounded-lg bg-purple-500/20 border border-purple-400/30 flex items-center justify-center text-[10px] text-purple-200 font-bold">
                        {ent.name.slice(0, 2).toUpperCase()}
                      </div>
                    )}
                    <div className="text-left">
                      <p className="text-[11px] font-medium text-white/90 leading-tight max-w-[96px] truncate">{ent.name}</p>
                      <p className="text-[9px] text-white/50 leading-tight">
                        {ent.isPlayerCharacter ? 'PC' : ent.category}
                        {ent.styleSheetImage ? ' · Sheet ✓' : ''}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {/* Naturally expanding Story Text — ZERO inner scroll trap! */}
            {owGenerating ? (
              <DialogBox
                speakerName="Narrator"
                text={owStreamText || 'Thinking & weaving the next scene...'}
                onComplete={() => {}}
                textSpeed={0}
                inlineScroll={false}
                ttsState={useImageGenStore.getState().tts.enabled ? ttsState : 'disabled'}
                onToggleTTS={handleToggleTTS}
              />
            ) : (
              <DialogBox
                speakerName={currentScene.speakerName}
                text={currentScene.storyText}
                onComplete={handleTypingComplete}
                textSpeed={(dialogEditing || quickGenerating || owJustStreamedRef.current) ? 0 : preferences.textSpeed}
                inlineScroll={false}
                editable={dialogEditing}
                onTextChange={handleSceneTextEdit}
                ttsState={useImageGenStore.getState().tts.enabled ? ttsState : 'disabled'}
                onToggleTTS={handleToggleTTS}
                onEditQuickMessage={handleEditQuickMessage}
                quickBusy={quickGenerating || owGenerating}
              />
            )}

            {/* Ready to Advance Banner (fallback only if auto-advance skipped) */}
            {owPendingResult && (
              <button
                onClick={() => handleAdvanceToOwScene()}
                className="w-full py-3.5 px-4 rounded-xl text-sm font-semibold bg-gradient-to-r from-amber-500 to-yellow-400 text-black shadow-lg shadow-amber-500/30 animate-pulse transition-all"
              >
                Continue to Next Scene →
              </button>
            )}

            {/* Choices */}
            {!isTyping && currentScene.choices.length > 0 && !owGenerating && !owPendingResult && !isDreamRoomScene && (
              <div className="pb-2">
                <ChoiceList
                  choices={currentScene.choices}
                  onSelect={handleChoice}
                />
              </div>
            )}
          </div>

          {/* Pinned Bottom Open World Input + Mic ASR Bar */}
          {!owGenerating && (
            <div className="flex-shrink-0 px-2.5 pt-1.5 pb-[max(0.6rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-gray-950 via-gray-950/95 to-transparent space-y-1.5">
              {isViewingEarlierScene && !isDreamRoomScene && (
                <div className="flex items-center justify-between gap-2 px-2.5 py-1 rounded-xl bg-amber-500/15 border border-amber-400/35 text-[11px] text-amber-100">
                  <span className="truncate">
                    Earlier scene — send/speak to branch here
                  </span>
                  <button
                    onClick={handleJumpToLatestScene}
                    className="flex items-center gap-1 px-2 py-0.5 rounded-lg bg-amber-500/30 active:bg-amber-500/50 text-amber-100 font-semibold flex-shrink-0"
                  >
                    <FastForward size={11} />
                    <span>Latest</span>
                  </button>
                </div>
              )}
              <OpenWorldInput
                onSubmit={(text, attachedImages) => {
                  owExistingChoiceRef.current = null;
                  handleOpenWorldAction(text, attachedImages);
                }}
                onQuickSubmit={!isDreamRoomScene ? handleQuickReply : undefined}
                disabled={owGenerating}
                quickGenerating={quickGenerating}
                placeholder={
                  isDreamRoomScene
                    ? 'Describe your story or tap mic...'
                    : isViewingEarlierScene
                      ? 'Type or speak to branch from here...'
                      : 'What do you say or do?'
                }
              />
            </div>
          )}
        </div>
        )
      ) : (
      /* ===================================================================== */
      /* LAYOUT B: CLASSIC FULLSCREEN CINEMA OVERLAY                           */
      /* ===================================================================== */
      <div
        className="absolute bottom-0 left-0 right-0 z-20 p-3 sm:p-6"
        style={{ transform: `translateX(${dialogOffsetX}px)` }}
      >
        <div className="mx-auto relative" style={{ maxWidth: `${dialogWidth}px` }}>
          {/* Show/Hide toggle — ALWAYS visible even when dialog is collapsed */}
          {dialogCollapsed && (
            <div className="flex justify-center mb-1">
              <button
                onClick={() => setDialogCollapsed(false)}
                className="flex items-center gap-1 px-3 py-1.5 rounded bg-black/60 hover:bg-black/80 text-white/70 hover:text-white transition-colors border border-white/10"
                title="Show dialog"
              >
                <ChevronUp size={14} />
                <span className="text-xs">Show</span>
              </button>
            </div>
          )}

          {/* Collapsible dialog + choices area */}
          {!dialogCollapsed && (
            <div>
              <div className="flex flex-col lg:flex-row gap-4 lg:gap-6 items-stretch lg:items-end">
                {/* Dialog Box */}
                <div className="flex-1 min-w-0">
                  {/* Toolbar: hidden on narrow phones to prevent clutter */}
                  <div className="hidden sm:flex items-center justify-center gap-2 mb-1">
                    <button
                      onClick={() => setDialogCollapsed(true)}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-black/50 hover:bg-black/70 text-white/70 hover:text-white transition-colors border border-white/10"
                      title="Hide dialog"
                    >
                      <ChevronDown size={12} />
                      <span className="text-[10px]">Hide</span>
                    </button>
                    <div
                      onMouseDown={handleDialogDragStart}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-black/50 hover:bg-black/70 text-white/50 hover:text-white/80 cursor-grab active:cursor-grabbing transition-colors border border-white/10"
                      title="Drag left/right"
                    >
                      <GripHorizontal size={12} />
                      <span className="text-[10px]">Drag</span>
                    </div>
                    <div
                      onMouseDown={handleDialogResizeStart}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-black/50 hover:bg-black/70 text-white/50 hover:text-white/80 cursor-ew-resize transition-colors border border-white/10"
                      title="Resize width"
                    >
                      <GripVertical size={12} />
                      <span className="text-[10px]">Width</span>
                    </div>
                    <div
                      onMouseDown={handleDialogHeightStart}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-black/50 hover:bg-black/70 text-white/50 hover:text-white/80 cursor-ns-resize transition-colors border border-white/10"
                      title="Resize height"
                    >
                      <MoveVertical size={12} />
                      <span className="text-[10px]">Height</span>
                    </div>
                    {openWorldMode && (
                      <button
                        onClick={() => setDialogEditing(e => !e)}
                        className={`flex items-center gap-1 px-2 py-1 rounded transition-colors border ${
                          dialogEditing
                            ? 'bg-amber-600/60 text-white border-amber-400/40'
                            : 'bg-black/50 hover:bg-black/70 text-white/50 hover:text-white/80 border-white/10'
                        }`}
                        title={dialogEditing ? 'Stop editing' : 'Edit scene text'}
                      >
                        <Pencil size={12} />
                        <span className="text-[10px]">{dialogEditing ? 'Editing' : 'Edit'}</span>
                      </button>
                    )}
                    {(dialogOffsetX !== 0 || dialogWidth !== 1500 || dialogMaxHeight !== Math.round(window.innerHeight * 0.45)) && (
                      <button
                        onClick={() => { setDialogOffsetX(0); setDialogWidth(1500); setDialogMaxHeight(Math.round(window.innerHeight * 0.45)); }}
                        className="px-2 py-1 rounded text-[10px] bg-black/50 hover:bg-black/70 text-white/50 hover:text-white/80 transition-colors border border-white/10"
                        title="Reset"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                  {owGenerating ? (
                    /* Live-streamed scene text while the AI generates */
                    <DialogBox
                      speakerName="Narrator"
                      text={owStreamText || 'Thinking & weaving the next scene...'}
                      onComplete={() => {}}
                      textSpeed={0}
                      maxHeight={dialogMaxHeight}
                      ttsState={useImageGenStore.getState().tts.enabled ? ttsState : 'disabled'}
                      onToggleTTS={handleToggleTTS}
                    />
                  ) : owPendingResult ? (
                    /* Scene is ready — fallback if auto-advance skipped */
                    <DialogBox
                      speakerName={currentScene.speakerName}
                      text={currentScene.storyText}
                      onComplete={() => {}}
                      textSpeed={0}
                      maxHeight={dialogMaxHeight}
                      ttsState={useImageGenStore.getState().tts.enabled ? ttsState : 'disabled'}
                      onToggleTTS={handleToggleTTS}
                    />
                  ) : (
                    <DialogBox
                      speakerName={currentScene.speakerName}
                      text={currentScene.storyText}
                      onComplete={handleTypingComplete}
                      textSpeed={(dialogEditing || quickGenerating || owJustStreamedRef.current) ? 0 : preferences.textSpeed}
                      maxHeight={dialogMaxHeight}
                      editable={dialogEditing}
                      onTextChange={handleSceneTextEdit}
                      ttsState={useImageGenStore.getState().tts.enabled ? ttsState : 'disabled'}
                      onToggleTTS={handleToggleTTS}
                      onEditQuickMessage={handleEditQuickMessage}
                      quickBusy={quickGenerating || owGenerating}
                    />
                  )}
                </div>

                {/* Choice List */}
                {!isTyping && currentScene.choices.length > 0 && !owGenerating && !owPendingResult && (
                  <div className="w-80">
                    <ChoiceList
                      choices={currentScene.choices}
                      onSelect={handleChoice}
                    />
                  </div>
                )}

                {/* "Next Scene Ready" button — fallback if auto-advance skipped */}
                {owPendingResult && (
                  <div className="w-80">
                    <button
                      onClick={() => handleAdvanceToOwScene()}
                      className="
                        w-full py-4 rounded-lg text-base font-semibold
                        bg-gradient-to-r from-amber-500/80 to-yellow-400/80
                        text-black hover:from-amber-400 hover:to-yellow-300
                        shadow-lg shadow-amber-500/30 animate-pulse
                        transition-all
                      "
                    >
                      Continue to Next Scene
                    </button>
                  </div>
                )}
              </div>

              {/* Open World Input — below dialog area */}
              {openWorldMode && !owGenerating && (
                <div className="max-w-3xl">
                  <OpenWorldInput
                    onSubmit={(text, attachedImages) => {
                      // Direct text input: ensure we create a NEW choice (don't reuse stale ref)
                      owExistingChoiceRef.current = null;
                      handleOpenWorldAction(text, attachedImages);
                    }}
                    disabled={owGenerating}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      )}

      {/* Open World Status Box */}
      {openWorldMode && (
        <StatusBox statuses={owStatuses} isGenerating={owGenerating} />
      )}

      {/* Subtle TTS Warning / Recovery Explanation Toast (only shown if a segment failed after 3 retries) */}
      {ttsWarning && (
        <div
          className="fixed top-[6.2rem] right-2.5 z-40 max-w-[min(86vw,22rem)] flex items-start gap-2 px-3 py-2 rounded-xl bg-amber-950/90 backdrop-blur-md border border-amber-500/45 shadow-xl text-xs text-amber-100"
          role="status"
        >
          <Volume2 size={14} className="text-amber-300 mt-0.5 flex-shrink-0" />
          <span className="leading-snug flex-1">{ttsWarning}</span>
          <button
            type="button"
            onClick={() => setTtsWarning(null)}
            className="text-amber-200/70 hover:text-white text-sm leading-none px-0.5"
            title="Dismiss notice"
          >
            ×
          </button>
        </div>
      )}

      {/* Open World Debug: bottom-left button group (Desktop only) */}
      {openWorldMode && currentScene && !splitScreenMode && (
        <div className="fixed bottom-6 left-6 z-30 flex gap-2">
          {/* View AI Response (Brain icon) */}
          <button
            className="p-2 rounded-lg bg-black/60 hover:bg-black/80 backdrop-blur-sm border border-white/10 text-white/50 hover:text-white/90 transition-all"
            title="View AI model response for this scene"
            onClick={() => {
              const projStore = useProjectStore.getState();
              const nodeId = session?.currentNodeId;
              const node = nodeId ? projStore.currentProject?.nodes.find(n => n.id === nodeId) : undefined;
              const data = node?.data as Record<string, unknown> | undefined;
              // Check node data first (legacy), then transient store, then pending result
              const transient = nodeId ? getOwContext(nodeId) : undefined;
              const raw = (data?.aiResponse as string) || transient?.rawAiResponse || (owPendingResult?.rawAiResponse) || '';
              if (raw) {
                try {
                  setAiDebugText(JSON.stringify(JSON.parse(raw), null, 2));
                } catch {
                  setAiDebugText(raw);
                }
              } else {
                setAiDebugText('(No AI response stored for this scene)');
              }
              setShowAiDebug(true);
            }}
          >
            <Brain size={18} />
          </button>

          {/* View Constructed Context (FileText icon) */}
          <button
            className="p-2 rounded-lg bg-black/60 hover:bg-black/80 backdrop-blur-sm border border-white/10 text-white/50 hover:text-white/90 transition-all"
            title="View the full context sent to the AI for this scene"
            onClick={() => {
              const projStore = useProjectStore.getState();
              const nodeId = session?.currentNodeId;
              const node = nodeId ? projStore.currentProject?.nodes.find(n => n.id === nodeId) : undefined;
              const data = node?.data as Record<string, unknown> | undefined;
              // Check transient store first (current session), then node data (legacy)
              const transient = nodeId ? getOwContext(nodeId) : undefined;
              const ctx = transient?.constructedContext || (data?.constructedContext as string) || (owPendingResult?.constructedContext) || '';
              const sys = transient?.constructedSystemPrompt || (data?.constructedSystemPrompt as string) || (owPendingResult?.constructedSystemPrompt) || '';
              if (ctx || sys) {
                setContextViewerText(ctx || '(No user message stored)');
                setContextViewerTab('user');
              } else {
                setContextViewerText('(No constructed context stored for this scene — only available for recently generated scenes)');
              }
              setShowContextViewer(true);
            }}
          >
            <FileText size={18} />
          </button>
        </div>
      )}

      {/* AI Debug Modal */}
      <Modal
        isOpen={showAiDebug}
        onClose={() => setShowAiDebug(false)}
        title="AI Model Response"
        size="nearfull"
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs text-editor-muted">
            Complete JSON from the scene-writing model. Read-only view for debugging.
          </p>
          <textarea
            className="w-full font-mono text-xs bg-editor-bg text-editor-text p-3 rounded-lg border border-editor-border resize-y focus:outline-none"
            style={{ minHeight: '60vh' }}
            value={aiDebugText}
            readOnly
          />
          <div className="flex justify-end">
            <button
              className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-white/80 text-sm"
              onClick={() => setShowAiDebug(false)}
            >
              Close
            </button>
          </div>
        </div>
      </Modal>

      {/* Constructed Context Viewer Modal */}
      <Modal
        isOpen={showContextViewer}
        onClose={() => setShowContextViewer(false)}
        title="Constructed Context (what the AI sees)"
        size="nearfull"
      >
        <div className="flex flex-col gap-3">
          {/* Tab bar to switch between user message and system prompt */}
          <div className="flex gap-2 border-b border-editor-border pb-2">
            <button
              className={`px-3 py-1.5 rounded-t text-sm transition-colors ${
                contextViewerTab === 'user'
                  ? 'bg-accent/20 text-accent border-b-2 border-accent'
                  : 'text-editor-muted hover:text-editor-text'
              }`}
              onClick={() => {
                const projStore = useProjectStore.getState();
                const nodeId = session?.currentNodeId;
                const node = nodeId ? projStore.currentProject?.nodes.find(n => n.id === nodeId) : undefined;
                const data = node?.data as Record<string, unknown> | undefined;
                const transient = nodeId ? getOwContext(nodeId) : undefined;
                setContextViewerText(
                  transient?.constructedContext || (data?.constructedContext as string) || (owPendingResult?.constructedContext) || '(No user message stored)'
                );
                setContextViewerTab('user');
              }}
            >
              User Message (Context)
            </button>
            <button
              className={`px-3 py-1.5 rounded-t text-sm transition-colors ${
                contextViewerTab === 'system'
                  ? 'bg-accent/20 text-accent border-b-2 border-accent'
                  : 'text-editor-muted hover:text-editor-text'
              }`}
              onClick={() => {
                const projStore = useProjectStore.getState();
                const nodeId = session?.currentNodeId;
                const node = nodeId ? projStore.currentProject?.nodes.find(n => n.id === nodeId) : undefined;
                const data = node?.data as Record<string, unknown> | undefined;
                const transient = nodeId ? getOwContext(nodeId) : undefined;
                setContextViewerText(
                  transient?.constructedSystemPrompt || (data?.constructedSystemPrompt as string) || (owPendingResult?.constructedSystemPrompt) || '(No system prompt stored)'
                );
                setContextViewerTab('system');
              }}
            >
              System Prompt
            </button>
          </div>
          <div className="flex items-center gap-2">
            <p className="text-xs text-editor-muted flex-1">
              {contextViewerTab === 'user'
                ? 'The full user message assembled from notes, entities, story timeline, variables, and player action.'
                : 'The system prompt that instructs the model how to write scenes.'}
            </p>
            <button
              className="px-3 py-1 rounded text-xs bg-blue-500/20 hover:bg-blue-500/30 text-blue-300 whitespace-nowrap"
              onClick={() => {
                try {
                  const projStore = useProjectStore.getState();
                  const proj = projStore.currentProject;
                  if (!proj || !session) {
                    setContextViewerText('(No project/session — cannot build context)');
                    return;
                  }
                  const ctx = buildOpenWorldContext(proj, session, '[preview — no action yet]');
                  if (contextViewerTab === 'user') {
                    setContextViewerText(ctx.userMessage || '(empty)');
                  } else {
                    setContextViewerText(ctx.systemPrompt || '(empty)');
                  }
                } catch (e: any) {
                  setContextViewerText(`Error building context: ${e.message}`);
                }
              }}
            >
              Rebuild Now
            </button>
          </div>
          <textarea
            className="w-full font-mono text-xs bg-editor-bg text-editor-text p-3 rounded-lg border border-editor-border resize-y focus:outline-none"
            style={{ minHeight: '60vh' }}
            value={contextViewerText}
            readOnly
          />
          <div className="flex justify-end gap-2">
            <button
              className="px-4 py-2 rounded-lg bg-accent/20 hover:bg-accent/30 text-accent text-sm"
              onClick={() => {
                navigator.clipboard.writeText(contextViewerText).then(
                  () => { /* copied */ },
                  () => { /* fallback: select all text in textarea */ }
                );
              }}
            >
              Copy to Clipboard
            </button>
            <button
              className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-white/80 text-sm"
              onClick={() => setShowContextViewer(false)}
            >
              Close
            </button>
          </div>
        </div>
      </Modal>

      {/* Open World Mode Indicator (Cinema mode only — Split mode has dedicated top bar) */}
      {openWorldMode && !splitScreenMode && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-20">
          <span className="px-3 py-1 bg-purple-600/60 backdrop-blur-sm rounded-full text-xs text-white/80 border border-purple-400/30">
            Open World Mode
          </span>
        </div>
      )}

      {/* System Menu */}
      {isMenuOpen && <SystemMenu />}

      {/* Interactive Reference Image Approval Overlay (Portraits + Character Style Sheets) */}
      <ReferenceApprovalOverlay
        isOpen={showApprovalOverlay}
        items={pendingProposals}
        onClose={() => setShowApprovalOverlay(false)}
        onApprovePortrait={(eid, dataUrl) => {
          useProjectStore.getState().updateEntity(eid, { referenceImage: dataUrl });
        }}
        onApproveStyleSheet={(eid, dataUrl) => {
          useProjectStore.getState().updateEntity(eid, { styleSheetImage: dataUrl });
        }}
        onRemoveImage={(eid, st) => {
          useProjectStore.getState().updateEntity(
            eid,
            st === 'stylesheet' ? { styleSheetImage: undefined } : { referenceImage: undefined }
          );
        }}
        onItemFinished={(eid) => {
          setPendingProposals((prev) => prev.filter((p) => p.entityId !== eid));
        }}
      />

      {/* In-Player Entity Manager (Characters, Style Sheets, Locations, Objects & Voices) */}
      {showEntityManager && (
        <div>
          <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-1 bg-editor-surface border border-purple-500/40 rounded-xl p-1 shadow-xl">
            {(['character', 'location', 'object', 'concept'] as EntityCategory[]).map((cat) => (
              <button
                key={cat}
                onClick={() => setEntityManagerCategory(cat)}
                className={`px-3 py-1 rounded-lg text-xs font-medium capitalize transition-colors ${
                  entityManagerCategory === cat
                    ? 'bg-purple-600 text-white'
                    : 'text-editor-muted hover:text-white'
                }`}
              >
                {cat}s
              </button>
            ))}
          </div>
          <EntityManager
            isOpen={showEntityManager}
            onClose={() => setShowEntityManager(false)}
            category={entityManagerCategory}
          />
        </div>
      )}

      {/* AI & Voice Settings Modal */}
      <AISettingsModal isOpen={showAISettings} onClose={() => setShowAISettings(false)} />

      {/* Fullscreen Image Lightbox */}
      {imageLightboxOpen && activeSceneImageSrc && (
        <div
          onClick={() => setImageLightboxOpen(false)}
          className="fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-4 cursor-zoom-out"
        >
          <button
            onClick={() => setImageLightboxOpen(false)}
            className="absolute top-4 right-4 p-2 rounded-full bg-white/10 hover:bg-white/20 text-white"
            title="Close zoom"
          >
            <X size={20} />
          </button>
          <img
            src={getBlobUrl(activeSceneImageSrc)}
            alt="Full scene"
            className="max-w-full max-h-full rounded-xl object-contain shadow-2xl"
          />
        </div>
      )}

      {/* --- Side Panel Overlays (Open World feature panels) --- */}

      {/* Curiosity Panel — Fun facts about the scene/world */}
      {showCuriosity && (
        <CuriosityPanel
          facts={curiosityFacts}
          onClose={() => setShowCuriosity(false)}
        />
      )}

      {/* Character Lens — AI mind states for present characters */}
      {showCharacterLens && (
        <CharacterLensPanel
          mindStates={characterMindStates}
          entities={(useProjectStore.getState().currentProject?.entities || []).map(e => ({
            id: e.id,
            name: e.name,
            category: e.category,
            referenceImage: e.referenceImage,
            summary: e.summary,
          }))}
          onClose={() => setShowCharacterLens(false)}
          onMindStateChange={handleMindStateChange}
        />
      )}

      {/* Storyteller Chat — Ask the Storyteller (Full screen on mobile, drawer on desktop, with Markdown, ASR, TTS & Story Integration!) */}
      {showStorytellerChat && (
        <StorytellerChatPanel
          messages={storytellerMessages}
          onSendMessage={handleStorytellerSend}
          onEditAndResubmit={(msgIndex, newText) => {
            stopTTS();
            handleStorytellerSend(newText, msgIndex);
          }}
          onClose={() => setShowStorytellerChat(false)}
          isGenerating={storytellerGenerating}
          streamingText={storytellerStreamText}
          ttsEnabled={ttsEnabled}
          ttsState={ttsEnabled ? ttsState : 'disabled'}
          onReadAloud={(text) => startTTS(text, '__storyteller__', { preserveNodeAudio: true, force: true })}
          onStopTTS={stopTTS}
          includeInStory={storytellerIncludeInStory}
          onToggleIncludeInStory={() => {
            const next = !storytellerIncludeInStory;
            setStorytellerIncludeInStory(next);
            persistStorytellerState(storytellerMessagesRef.current, next, 'storyteller-toggle');
          }}
          onClearChat={() => {
            stopTTS();
            setStorytellerMessages([]);
            persistStorytellerState([], storytellerIncludeRef.current, 'storyteller-clear');
            authFetch('/api/v2/ai/chat-reset', { method: 'POST' }).catch(() => {});
          }}
        />
      )}
    </div>
  );
}
