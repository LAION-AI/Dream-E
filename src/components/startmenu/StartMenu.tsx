/**
 * =============================================================================
 * START MENU COMPONENT — Streamlined Dream Room Launcher
 * =============================================================================
 *
 * Clean, responsive entry screen for Dream-E:
 *   - Primary CTA: "New Game — Enter Dream Room" (1 click straight into Open World)
 *   - Continue Recent Stories (1-click Play or open Node/Backend Editor)
 *   - Secondary access to Node Editor / Projects, Co-Writing Mode, and AI Settings
 *
 * =============================================================================
 */

import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Sparkles,
  Play,
  GitBranch,
  PenTool,
  Settings,
  LogOut,
  Loader2,
  FolderOpen,
  Clock,
  BookOpen,
} from 'lucide-react';
import * as projectsDB from '@/db/projectsDB';
import * as authService from '@services/authService';
import * as syncService from '@services/syncService';
import { useAuthStore } from '@stores/useAuthStore';
import { AISettingsModal } from '@components/settings/AISettingsModal';
import type { ProjectSummary } from '@/types';

export default function StartMenu() {
  const navigate = useNavigate();
  const authUser = useAuthStore((s) => s.user);
  const authLogout = useAuthStore((s) => s.logout);

  const [recentProjects, setRecentProjects] = useState<ProjectSummary[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [creatingDreamRoom, setCreatingDreamRoom] = useState(false);
  const [showAISettings, setShowAISettings] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        setLoadingProjects(true);
        const all = await projectsDB.getAllProjects();
        const games = all
          .filter((p) => (p.mode || 'game') === 'game')
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        if (!cancelled) setRecentProjects(games);

        // Background sync with server
        syncService.syncProjectList('game').then((serverList) => {
          if (cancelled || !serverList.length) return;
          setRecentProjects((prev) => {
            const ids = new Set(prev.map((p) => p.id));
            const merged = [...prev, ...serverList.filter((p) => !ids.has(p.id))];
            return merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          });
        }).catch(() => {});
      } catch (err) {
        console.error('[StartMenu] Failed to load projects:', err);
      } finally {
        if (!cancelled) setLoadingProjects(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, []);

  /**
   * 1-click "New Game — Enter Dream Room":
   * Creates a fresh Dream Room scenario and jumps straight into Open World play!
   */
  async function handleStartDreamRoom() {
    if (creatingDreamRoom) return;
    try {
      setCreatingDreamRoom(true);
      setError(null);
      const stamp = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const title = `Dream Room — ${stamp}`;
      const project = await projectsDB.createProject({
        title,
        addStarterContent: true,
        mode: 'game',
      });
      navigate(`/play/${project.id}?openWorld=1`);
    } catch (err) {
      console.error('[StartMenu] Failed to start Dream Room:', err);
      setError('Could not start a new Dream Room session. Please try again.');
      setCreatingDreamRoom(false);
    }
  }

  async function handleLogout() {
    await authService.logout();
    authLogout();
    navigate('/login');
  }

  return (
    <div className="min-h-screen bg-editor-bg text-editor-text flex flex-col">
      {/* Top utility bar */}
      <header className="w-full max-w-4xl mx-auto px-4 sm:px-6 pt-4 pb-2 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-purple-600 to-indigo-600 flex items-center justify-center shadow-lg shadow-purple-600/25">
            <BookOpen className="w-5 h-5 text-white" />
          </div>
          <div>
            <span className="font-bold text-base tracking-tight">Dream-E</span>
            <span className="hidden sm:inline text-xs text-editor-muted ml-2">Interactive Story Engine</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowAISettings(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-editor-surface border border-editor-border hover:border-purple-500/60 text-xs sm:text-sm text-editor-text transition-colors"
            title="AI, Voice (TTS) & Mic (ASR) Settings"
          >
            <Settings className="w-4 h-4 text-purple-400" />
            <span>AI &amp; Voice</span>
          </button>

          {authUser && (
            <button
              onClick={handleLogout}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-editor-surface border border-editor-border hover:border-red-500/50 text-xs sm:text-sm text-editor-muted hover:text-red-300 transition-colors"
              title={`Sign out (${authUser.email})`}
            >
              <LogOut className="w-4 h-4" />
              <span className="hidden sm:inline">Logout</span>
            </button>
          )}
        </div>
      </header>

      {/* Main centered workspace */}
      <main className="flex-1 flex flex-col items-center justify-center px-4 sm:px-6 py-6 sm:py-10">
        <div className="w-full max-w-3xl space-y-6">
          {/* HERO CARD — Direct to Dream Room */}
          <div className="relative rounded-2xl overflow-hidden border border-purple-500/30 bg-editor-surface shadow-2xl shadow-purple-950/40">
            <div
              className="absolute inset-0 bg-cover bg-center opacity-25 pointer-events-none"
              style={{ backgroundImage: "url('/dreamroom.jpg')" }}
            />
            <div className="absolute inset-0 bg-gradient-to-br from-purple-950/85 via-editor-surface/90 to-indigo-950/90 pointer-events-none" />

            <div className="relative p-6 sm:p-8 flex flex-col sm:flex-row sm:items-center gap-6">
              <div className="flex-1 space-y-2.5">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-purple-500/20 border border-purple-400/30 text-purple-300 text-xs font-medium">
                  <Sparkles className="w-3.5 h-3.5" />
                  Antigravity + Nano Banana 3 + Gemini TTS
                </div>
                <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight">
                  Enter the Dream Room
                </h1>
                <p className="text-sm text-gray-300 leading-relaxed">
                  Start immediately in the Dream Room. Paste a story idea or speak with your mic —
                  characters, reference portraits, character style sheets, and scenes are created automatically.
                </p>
              </div>

              <div className="flex-shrink-0">
                <button
                  onClick={handleStartDreamRoom}
                  disabled={creatingDreamRoom}
                  className="w-full sm:w-auto flex items-center justify-center gap-2.5 px-6 py-4 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 disabled:opacity-60 text-white font-semibold text-base shadow-xl shadow-purple-600/30 transition-all active:scale-[0.99]"
                >
                  {creatingDreamRoom ? (
                    <>
                      <Loader2 className="w-5 h-5 animate-spin" />
                      <span>Opening Dream Room...</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-5 h-5 fill-current" />
                      <span>New Game</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>

          {error && (
            <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300 text-sm">
              {error}
            </div>
          )}

          {/* CONTINUE RECENT STORIES */}
          {!loadingProjects && recentProjects.length > 0 && (
            <section className="rounded-2xl bg-editor-surface border border-editor-border p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-editor-text flex items-center gap-2">
                  <Clock className="w-4 h-4 text-purple-400" />
                  Continue Recent Stories
                </h2>
                <button
                  onClick={() => navigate('/game')}
                  className="text-xs text-purple-400 hover:text-purple-300 transition-colors"
                >
                  View all ({recentProjects.length}) →
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {recentProjects.slice(0, 4).map((proj) => (
                  <div
                    key={proj.id}
                    className="flex items-center justify-between gap-3 p-3 rounded-xl bg-editor-bg/70 border border-editor-border hover:border-purple-500/40 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-editor-text truncate">{proj.title}</p>
                      <p className="text-xs text-editor-muted">
                        {proj.nodeCount || 1} scene{(proj.nodeCount || 1) === 1 ? '' : 's'}
                        {proj.updatedAt ? ` · ${new Date(proj.updatedAt).toLocaleDateString()}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <button
                        onClick={() => navigate(`/play/${proj.id}?openWorld=1`)}
                        className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-purple-600/80 hover:bg-purple-500 text-white text-xs font-medium transition-colors"
                        title="Continue playing in Open World mode"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        <span>Play</span>
                      </button>
                      <button
                        onClick={() => navigate(`/edit/${proj.id}`)}
                        className="p-1.5 rounded-lg bg-editor-surface border border-editor-border hover:border-purple-400/50 text-editor-muted hover:text-white transition-colors"
                        title="Open Backend Node Graph & Entities"
                      >
                        <GitBranch className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* SECONDARY BACKEND / MODE ACCESS */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              onClick={() => navigate('/game')}
              className="flex items-center gap-3.5 p-4 rounded-xl bg-editor-surface border border-editor-border hover:border-purple-500/50 text-left transition-all"
            >
              <div className="w-10 h-10 rounded-lg bg-purple-500/15 flex items-center justify-center flex-shrink-0">
                <FolderOpen className="w-5 h-5 text-purple-400" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-editor-text">Projects &amp; Node Editor</p>
                <p className="text-xs text-editor-muted">Inspect story graph, scenes, entities &amp; backend state</p>
              </div>
            </button>

            <button
              onClick={() => navigate('/cowrite')}
              className="flex items-center gap-3.5 p-4 rounded-xl bg-editor-surface border border-editor-border hover:border-emerald-500/50 text-left transition-all"
            >
              <div className="w-10 h-10 rounded-lg bg-emerald-500/15 flex items-center justify-center flex-shrink-0">
                <PenTool className="w-5 h-5 text-emerald-400" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-editor-text">Co-Writing Mode</p>
                <p className="text-xs text-editor-muted">Visual act &amp; screenplay canvas</p>
              </div>
            </button>
          </div>
        </div>
      </main>

      <AISettingsModal isOpen={showAISettings} onClose={() => setShowAISettings(false)} />
    </div>
  );
}
