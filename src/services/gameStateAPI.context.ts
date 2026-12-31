/**
 * =============================================================================
 * GAME STATE API — Context / State Snapshot Builder
 * =============================================================================
 *
 * Builds a human-readable snapshot of the current game state that is sent
 * with every message to the AI agent. Includes scene IDs, choice IDs,
 * connection targets, entity info, variables, and edge IDs — everything
 * the agent needs to reference existing items.
 *
 * For co-write mode projects, also includes the story root, plots, acts,
 * character nodes, and relationship edges so the AI can see the full
 * narrative structure.
 *
 * =============================================================================
 */

import { useProjectStore } from '@/stores/useProjectStore';
import { computeShortestScenePath } from '@/utils/graphDepth';
// CHARACTER_DEPTH_GUIDE is now in the system prompt, not the context.
import type {
  Project, StoryNode, Entity, Variable, GameSession,
  StoryRootNodeData, PlotNodeData, ActNodeData,
  CoWriteSceneData, ShotNodeData, RelationshipEdgeData,
} from '@/types';

/**
 * Build a formatted text snapshot of the current project state.
 * Sent with every message so the agent always has up-to-date IDs.
 */
export function getGameContext(): string {
  const project = useProjectStore.getState().currentProject as Project | null;
  if (!project) return '[No project open]';

  const scenes = project.nodes.filter((n: StoryNode) => n.type === 'scene');
  const entities = project.entities || [];
  const variables = project.globalVariables || [];
  const edges = project.edges || [];
  const startNodeId = project.settings?.startNodeId || '';

  // Scene lines: ID, label, start marker, text preview, choices with connections
  const sceneLines = scenes.flatMap((s: StoryNode) => {
    const data = s.data as Record<string, unknown>;
    const text = ((data.storyText as string) || '').slice(0, 120);
    const choices = (data.choices as { id: string; label: string }[]) || [];
    const isStart = s.id === startNodeId;
    const hasImg = data.backgroundImage ? ' [img]' : '';
    const hasMusic = data.backgroundMusic ? ' [music]' : '';
    const hasVo = data.voiceoverAudio ? ' [vo]' : '';
    const media = `${hasImg}${hasMusic}${hasVo}`;

    const lines = [`  [${s.id}] "${s.label}"${isStart ? ' ★START' : ''}${media} — ${text}`];
    for (const c of choices) {
      const edge = edges.find((e) => e.source === s.id && e.sourceHandle === c.id);
      const conn = edge ? ` → ${edge.target} (edge: ${edge.id})` : ' (unconnected)';
      lines.push(`    choice [${c.id}] "${c.label}"${conn}`);
    }
    return lines;
  });

  // Entity lines: ID, category, name, image indicator, profile keys, summary preview
  const entityLines = entities.flatMap((e: Entity) => {
    const img = e.referenceImage ? ' [img]' : '';
    const profile = (e as any).profile as Record<string, unknown> | undefined;
    const profileInfo = profile ? ` [profile: ${Object.keys(profile).join(', ')}]` : '';
    const summary = e.summary ? ` — ${e.summary.slice(0, 60)}` : '';
    return [`  [${e.id}] ${e.category}: ${e.name}${img}${profileInfo}${summary}`];
  });

  // Variable lines: ID, name, type, default value
  const varLines = variables.map((v: Variable) =>
    `  [${v.id}] ${v.name} (${v.type}) = ${JSON.stringify(v.defaultValue)}`
  );

  // Edge lines: ID, source[handle] → target
  const edgeLines = edges.map((e) =>
    `  [${e.id}] ${e.source}${e.sourceHandle ? `[${e.sourceHandle}]` : ''} → ${e.target}`
  );

  const sections = [
    `Project: "${project.info.title}"`,
    `Mode: ${project.mode || 'game'}`,
    `Start Node: ${startNodeId || '(not set)'}`,
    '',
    `Scenes (${scenes.length}):`,
    ...(sceneLines.length > 0 ? sceneLines : ['  (none)']),
    '',
    `Entities (${entities.length}):`,
    ...(entityLines.length > 0 ? entityLines : ['  (none)']),
    '',
    `Variables (${variables.length}):`,
    ...(varLines.length > 0 ? varLines : ['  (none)']),
    '',
    `Edges (${edges.length}):`,
    ...(edgeLines.length > 0 ? edgeLines : ['  (none)']),
  ];

  // ─── CO-WRITE STRUCTURE ──────────────────────────────────────────────
  // When the project is in co-write mode, append the narrative structure
  // (story root, plots, acts, character nodes, relationships) so the AI
  // agent always sees the full co-writing context.
  // The Character Depth Guide is in the system prompt (not here) so it
  // doesn't need to be repeated in the user message.
  if (project.mode === 'cowrite') {
    sections.push('', ...buildCowriteContext(project));
  }

  return sections.join('\n');
}

/**
 * Safely render entityStateChanges for context output.
 * Guards against the field being stored as a string (old/corrupt format)
 * instead of the expected Record<string, string>.
 */
function escLine(esc: unknown): string | null {
  if (!esc) return null;
  if (typeof esc === 'string') {
    // Old string format — surface a warning so the AI knows to fix it
    return `entityStateChanges: (CORRUPT: stored as string, use update command to replace with object format)`;
  }
  if (typeof esc !== 'object' || Array.isArray(esc)) return null;
  const keys = Object.keys(esc as object);
  if (keys.length === 0) return null;
  return `entityStateChanges(${keys.length}): ${keys.join(', ')}`;
}

/**
 * Build the co-write context lines showing story root, plots, acts,
 * character nodes, and relationship edges. Called only when the project
 * is in co-write mode.
 */
function buildCowriteContext(project: Project): string[] {
  const lines: string[] = [];
  const nodes = project.nodes;
  const edges = project.edges || [];
  const entities = project.entities || [];

  // ── Story Root ──
  const rootNode = nodes.find(n => n.type === 'storyRoot');
  lines.push('[CO-WRITING STRUCTURE]');
  if (rootNode) {
    const d = rootNode.data as StoryRootNodeData;
    const hasImg = d.image ? ' [img]' : '';
    lines.push(`Story Root: [${rootNode.id}]${hasImg}`);
    // Always show all fields — mark empty ones explicitly so the AI can see
    // at a glance which fields still need to be filled during the workflow.
    lines.push(`  Title: ${d.title || '(empty)'}`);
    lines.push(`  Genre: ${d.genre || '(empty)'}`);
    lines.push(`  Target Audience: ${d.targetAudience || '(empty)'}`);
    lines.push(`  Punchline: ${d.punchline || '(empty)'}`);
    lines.push(`  Main Character: ${d.mainCharacter?.name ? `${d.mainCharacter.name} (${d.mainCharacter.role || 'Protagonist'})` : '(empty)'}`);
    lines.push(`  Antagonist: ${d.antagonist?.name ? `${d.antagonist.name} (${d.antagonist.role || 'Antagonist'})` : '(empty)'}`);
    if (d.supportingCharacters && d.supportingCharacters.length > 0) {
      const sc = d.supportingCharacters.map(c => `${c.name} (${c.archetype})`).join(', ');
      lines.push(`  Supporting Characters: ${sc}`);
    } else {
      lines.push(`  Supporting Characters: (none)`);
    }
    lines.push(`  Protagonist Goal: ${d.protagonistGoal || '(empty)'}`);
    lines.push(`  Summary: ${d.summary ? `${d.summary.slice(0, 200)}${d.summary.length > 200 ? '...' : ''}` : '(empty)'}`);
    // Show entity state changes so the AI can see and update them
    const rootEscLine = escLine(d.entityStateChanges);
    lines.push(`  ${rootEscLine ?? 'entityStateChanges: (none)'}`);
  } else {
    lines.push('Story Root: (none)');
  }

  // ── Plots ──
  const plotNodes = nodes.filter(n => n.type === 'plot');
  lines.push('');
  lines.push(`Plots (${plotNodes.length}):`);
  if (plotNodes.length > 0) {
    for (const p of plotNodes) {
      const d = p.data as PlotNodeData;
      const desc = d.description ? ` — ${d.description.slice(0, 100)}` : '';
      const hasImg = d.image ? ' [img]' : '';
      lines.push(`  [${p.id}] "${d.name}" (${d.plotType})${hasImg}${desc}`);
      const plotEscLine = escLine(d.entityStateChanges);
      if (plotEscLine) lines.push(`    ${plotEscLine}`);
    }
  } else {
    lines.push('  (none)');
  }

  // ── Acts / Episodes ──
  // Act nodes may represent either traditional acts or TV-style episodes
  // based on the isEpisode flag. The context label adapts accordingly so
  // the AI agent always sees the correct terminology.
  const actNodes = nodes
    .filter(n => n.type === 'act')
    .sort((a, b) => (a.data as ActNodeData).actNumber - (b.data as ActNodeData).actNumber);

  // Determine the label: if ANY act node has isEpisode, we use "Episodes",
  // otherwise "Acts". Mixed projects are unlikely but we handle them by
  // labeling each node individually.
  const hasEpisodes = actNodes.some(a => (a.data as ActNodeData & { isEpisode?: boolean }).isEpisode);
  const hasActs = actNodes.some(a => !(a.data as ActNodeData & { isEpisode?: boolean }).isEpisode);
  const sectionLabel = hasEpisodes && !hasActs ? 'Episodes' : hasActs && !hasEpisodes ? 'Acts' : 'Acts/Episodes';

  lines.push('');
  lines.push(`${sectionLabel} (${actNodes.length}):`);
  if (actNodes.length > 0) {
    for (const a of actNodes) {
      const d = a.data as ActNodeData & { isEpisode?: boolean };
      const desc = d.description ? ` — ${d.description.slice(0, 100)}` : '';
      const nodeLabel = d.isEpisode ? 'Episode' : 'Act';
      const episodeFlag = d.isEpisode ? ' [episode]' : '';
      lines.push(`  [${a.id}] ${nodeLabel} ${d.actNumber}: "${d.name}"${episodeFlag}${desc}`);
      if (d.turningPoint) {
        const tpLabel = d.isEpisode ? 'cliffhanger' : 'turningPoint';
        lines.push(`    ${tpLabel}: ${d.turningPoint.slice(0, 150)}${d.turningPoint.length > 150 ? '...' : ''}`);
      }
      const actEscLine = escLine(d.entityStateChanges);
      if (actEscLine) lines.push(`    ${actEscLine}`);
    }
  } else {
    lines.push('  (none)');
  }

  // ── Co-Write Scenes ──
  const cowriteScenes = nodes.filter(n => n.type === 'cowriteScene');
  if (cowriteScenes.length > 0) {
    lines.push('');
    lines.push(`Co-Write Scenes (${cowriteScenes.length}):`);
    for (const s of cowriteScenes) {
      const d = s.data as CoWriteSceneData;
      const desc = d.description ? ` — ${d.description.slice(0, 100)}` : '';
      const entCount = (d.entities || []).length;
      const entBadge = entCount > 0 ? ` [${entCount} entities]` : '';
      // Find parent act by incoming edge
      const parentEdge = edges.find(e =>
        e.target === s.id &&
        nodes.some(n => n.id === e.source && n.type === 'act')
      );
      const parentInfo = parentEdge ? ` (act: ${parentEdge.source})` : '';
      lines.push(`  [${s.id}] "${d.title || 'Untitled'}"${entBadge}${parentInfo}${desc}`);
      const sceneEscLine = escLine(d.entityStateChanges);
      if (sceneEscLine) lines.push(`    ${sceneEscLine}`);
    }
  }

  // ── Shot Nodes ──
  const shotNodes = nodes.filter(n => n.type === 'shot');
  if (shotNodes.length > 0) {
    lines.push('');
    lines.push(`Shot Nodes (${shotNodes.length}):`);
    for (const s of shotNodes) {
      const d = s.data as ShotNodeData;
      const desc = d.description ? ` — ${d.description.slice(0, 100)}` : '';
      // Find parent by incoming edge (from cowriteScene or act)
      const parentEdge = edges.find(e =>
        e.target === s.id &&
        nodes.some(n => n.id === e.source && (n.type === 'cowriteScene' || n.type === 'act'))
      );
      const parentInfo = parentEdge ? ` (parent: ${parentEdge.source})` : '';
      lines.push(`  [${s.id}] "${d.title || 'Untitled'}"${parentInfo}${desc}`);
      const shotEscLine = escLine(d.entityStateChanges);
      if (shotEscLine) lines.push(`    ${shotEscLine}`);
    }
  }

  // ── Character Nodes ──
  const charNodes = nodes.filter(n => n.type === 'character');
  if (charNodes.length > 0) {
    lines.push('');
    lines.push(`Character Nodes (${charNodes.length}):`);
    for (const cn of charNodes) {
      const d = cn.data as { entityId: string };
      const ent = entities.find(e => e.id === d.entityId);
      const entName = ent ? ent.name : '(unlinked)';
      lines.push(`  [${cn.id}] → entity ${d.entityId} (${entName})`);
    }
  }

  // ── Relationships ──
  const relEdges = edges.filter(e =>
    e.type === 'relationship' || (e.data && (e.data as any).relationshipType !== undefined)
  );
  lines.push('');
  lines.push(`Relationships (${relEdges.length}):`);
  if (relEdges.length > 0) {
    for (const e of relEdges) {
      const d = (e.data as RelationshipEdgeData) || {};
      const type = d.relationshipType ? `"${d.relationshipType}"` : '(untyped)';
      const desc = d.description ? ` — ${d.description.slice(0, 80)}` : '';
      lines.push(`  [${e.id}] ${e.source} → ${e.target}: ${type}${desc}`);
    }
  } else {
    lines.push('  (none)');
  }

  return lines;
}

/**
 * =============================================================================
 * FULL VERBATIM STORYTELLER CONTEXT BUILDER
 * =============================================================================
 *
 * Unlike `getGameContext()` (which truncates scenes to 120 chars for quick
 * editor overview), this builder gives "Ask the Storyteller" the COMPLETE
 * verbatim wording of the entire active branch (plus alternate branches),
 * every entity's full profile/description/stateHistory, live variable values,
 * choices, and exact IDs so the Storyteller can quote exact lines, research
 * continuity across the entire game, and perform direct agentic edits when asked.
 */
export function buildStorytellerFullContext(
  project: Project | null,
  session: GameSession | null
): string {
  if (!project) return '[No project open]';

  const scenes = project.nodes.filter((n: StoryNode) => n.type === 'scene');
  const sceneMap = new Map<string, StoryNode>(scenes.map((s) => [s.id, s]));
  const edges = project.edges || [];
  const entities = project.entities || [];
  const variables = project.globalVariables || [];
  const startNodeId = project.settings?.startNodeId || scenes[0]?.id || '';
  const currentNodeId = session?.currentNodeId || startNodeId;

  // Determine chronological active story branch from start → currentNodeId
  let activePathIds: string[] = [];
  if (startNodeId && currentNodeId) {
    activePathIds = computeShortestScenePath(project.nodes, edges, startNodeId, currentNodeId);
  }
  if (activePathIds.length === 0 && session?.history && session.history.length > 0) {
    activePathIds = [...session.history, currentNodeId].filter(
      (id, idx, arr) => id && sceneMap.has(id) && arr.indexOf(id) === idx
    );
  }
  if (activePathIds.length === 0 && currentNodeId && sceneMap.has(currentNodeId)) {
    activePathIds = [currentNodeId];
  }

  const activeSet = new Set(activePathIds);
  const otherScenes = scenes.filter((s) => !activeSet.has(s.id));

  // Helper to format a scene with FULL verbatim wording
  const formatScene = (node: StoryNode, stepLabel: string, verbatim: boolean): string => {
    const data = (node.data || {}) as Record<string, unknown>;
    const isCurrent = node.id === currentNodeId;
    const isStart = node.id === startNodeId;
    const flags = [
      isStart ? '★START' : '',
      isCurrent ? '★CURRENT ACTIVE SCENE' : '',
    ].filter(Boolean).join(' · ');

    const lines: string[] = [];
    lines.push(`### ${stepLabel} [${node.id}] "${node.label || 'Untitled'}"${flags ? ` (${flags})` : ''}`);

    const playerAction = typeof data.playerAction === 'string' ? data.playerAction.trim() : '';
    if (playerAction) {
      lines.push(`Player Action that led here: "${playerAction}"`);
    }

    const speakerName = typeof data.speakerName === 'string' ? data.speakerName.trim() : '';
    if (speakerName && speakerName !== 'Narrator') {
      lines.push(`Speaker: ${speakerName}`);
    }

    const storyText = typeof data.storyText === 'string' ? data.storyText : '';
    const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
    if (verbatim) {
      lines.push(`VERBATIM SCENE TEXT:\n"""\n${storyText || '(empty)'}\n"""`);
    } else {
      lines.push(`SUMMARY (older scene compressed for context budget): ${summary || storyText.slice(0, 450)}`);
    }

    const choices = (data.choices as Array<{ id: string; label: string }>) || [];
    if (choices.length > 0) {
      const choiceLines = choices.map((c) => {
        const edge = edges.find((e) => e.source === node.id && e.sourceHandle === c.id);
        return `  - [${c.id}] "${c.label}"${edge ? ` → ${edge.target}` : ''}`;
      });
      lines.push(`Choices:\n${choiceLines.join('\n')}`);
    }

    // Include mind states / floating goals on the current or recent scenes
    if (isCurrent) {
      const floatingGoals = data.floatingGoals as string[] | undefined;
      if (Array.isArray(floatingGoals) && floatingGoals.length > 0) {
        lines.push(`Active Floating Plot Hooks: ${floatingGoals.join(' | ')}`);
      }
      const mindStates = data.characterMindStates as Record<string, Record<string, string>> | undefined;
      if (mindStates && typeof mindStates === 'object' && Object.keys(mindStates).length > 0) {
        lines.push(`Character Mind States (current scene): ${JSON.stringify(mindStates)}`);
      }
    }

    return lines.join('\n');
  };

  // Keep total context comfortable (~88k chars) so Antigravity stays in fast
  // single-shot streaming mode while ALWAYS preserving at least the 25 most
  // recent scenes 100% verbatim!
  const MAX_TOTAL_CHARS = 88_000;

  // Build Entities section (full details!)
  const entityBlocks: string[] = [];
  for (const e of entities) {
    const eLines: string[] = [];
    const roleTag = e.isPlayerCharacter ? ' [PLAYER CHARACTER]' : '';
    const voiceTag = e.ttsVoice ? ` [ttsVoice: ${e.ttsVoice}]` : '';
    const imgTag = e.referenceImage ? ' [hasRefImage]' : ' [noRefImage]';
    eLines.push(`- [${e.id}] (${e.category})${roleTag} **${e.name}**${voiceTag}${imgTag}`);
    if (e.summary) eLines.push(`  Summary: ${e.summary}`);
    if (e.description) eLines.push(`  Description: ${e.description}`);
    if (e.profile && Object.keys(e.profile).length > 0) {
      eLines.push(`  Profile: ${JSON.stringify(e.profile)}`);
    }
    if (Array.isArray(e.stateHistory) && e.stateHistory.length > 0) {
      const recentHist = e.stateHistory.slice(-10).map((ev) =>
        `[${ev.sceneLabel || ev.sceneId}]: ${(ev.stateChanges || []).join('; ')}`
      );
      eLines.push(`  State History: ${recentHist.join(' | ')}`);
    }
    entityBlocks.push(eLines.join('\n'));
  }

  // Build Variables section (with live session values!)
  const sessionVars = session?.variables || {};
  const varLines = variables.map((v: Variable) => {
    const liveVal = v.name in sessionVars ? sessionVars[v.name] : v.defaultValue;
    return `  - [${v.id}] ${v.name} (${v.type}): current=${JSON.stringify(liveVal)} (default=${JSON.stringify(v.defaultValue)})${v.description ? ` — ${v.description}` : ''}`;
  });
  for (const [k, v] of Object.entries(sessionVars)) {
    if (!variables.some((gv) => gv.name === k)) {
      varLines.push(`  - [session] ${k} = ${JSON.stringify(v)}`);
    }
  }

  // Build active branch scenes — try 100% verbatim first; only compress very old
  // scenes (>25 scenes back) if total size exceeds MAX_TOTAL_CHARS.
  const activeScenes = activePathIds
    .map((id) => sceneMap.get(id))
    .filter((n): n is StoryNode => !!n);

  const staticOverhead =
    entityBlocks.join('\n').length +
    varLines.join('\n').length +
    (project.notes?.length || 0) +
    2000;

  let activeSceneBlocks = activeScenes.map((node, idx) =>
    formatScene(node, `Scene ${idx + 1}/${activeScenes.length}`, true)
  );

  let totalChars = staticOverhead + activeSceneBlocks.join('\n\n').length;
  if (totalChars > MAX_TOTAL_CHARS && activeScenes.length > 25) {
    const keepVerbatimFrom = activeScenes.length - 25;
    activeSceneBlocks = activeScenes.map((node, idx) =>
      formatScene(node, `Scene ${idx + 1}/${activeScenes.length}`, idx >= keepVerbatimFrom)
    );
    totalChars = staticOverhead + activeSceneBlocks.join('\n\n').length;
  }

  // Build alternate / off-branch scenes if any exist
  const otherSceneBlocks: string[] = [];
  if (otherScenes.length > 0) {
    const remainingBudget = Math.max(0, MAX_TOTAL_CHARS - totalChars);
    let used = 0;
    for (let i = 0; i < otherScenes.length; i++) {
      const node = otherScenes[i];
      const fullBlock = formatScene(node, `Alt-Branch Scene ${i + 1}`, true);
      if (used + fullBlock.length <= remainingBudget) {
        otherSceneBlocks.push(fullBlock);
        used += fullBlock.length;
      } else {
        otherSceneBlocks.push(formatScene(node, `Alt-Branch Scene ${i + 1}`, false));
      }
    }
  }

  const currentSceneNode = sceneMap.get(currentNodeId);
  const sections: string[] = [
    `# FULL LIVE GAME STATE (COMPLETE VERBATIM ACCESS)`,
    `Project Title: "${project.info.title}"`,
    `Project ID: ${project.id}`,
    `Start Node ID: ${startNodeId || '(none)'}`,
    `CURRENT ACTIVE SCENE ID: ${currentNodeId || '(none)'}${currentSceneNode ? ` ("${currentSceneNode.label}")` : ''}`,
    `Total Scenes in Project: ${scenes.length} (${activeScenes.length} on active branch, ${otherScenes.length} on alternate branches)`,
    '',
    `## ACTIVE STORY BRANCH — COMPLETE VERBATIM SCENES (${activeScenes.length})`,
    ...(activeSceneBlocks.length > 0 ? activeSceneBlocks : ['(no scenes yet)']),
  ];

  if (otherSceneBlocks.length > 0) {
    sections.push(
      '',
      `## ALTERNATE / SIDE-BRANCH SCENES (${otherScenes.length})`,
      ...otherSceneBlocks
    );
  }

  sections.push(
    '',
    `## ALL ENTITIES — FULL PROFILES & STATE HISTORIES (${entities.length})`,
    ...(entityBlocks.length > 0 ? entityBlocks : ['(none)']),
    '',
    `## GAME VARIABLES — LIVE VALUES (${varLines.length})`,
    ...(varLines.length > 0 ? varLines : ['(none)'])
  );

  if (project.notes && project.notes.trim()) {
    sections.push('', `## AUTHOR / PROJECT NOTES`, project.notes.trim());
  }

  return sections.join('\n');
}
