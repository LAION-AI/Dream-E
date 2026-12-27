/**
 * =============================================================================
 * GRAPH DEPTH UTILITY
 * =============================================================================
 *
 * Computes the shortest "scene distance" from the start node to every other
 * node in the story graph. Only scene nodes count as a step — modifier nodes,
 * choice nodes, and comment nodes are traversed but don't increment the depth.
 *
 * This means a path like Start → Modifier → Scene_1B has depth 1 (not 2),
 * because the modifier is transparent and only the scene counts.
 *
 * Uses 0-1 BFS (deque-based) for correct shortest paths with mixed 0/1 costs.
 *
 * =============================================================================
 */

import type { StoryNode, StoryEdge } from '@/types';

/**
 * Computes the scene-aware depth from startNodeId to every node.
 *
 * Only scene nodes increment the depth counter. Non-scene nodes (modifiers,
 * choice nodes, comments) are traversed at zero cost — they get the same
 * depth as the scene they were reached from.
 *
 * @param nodes - All nodes in the project
 * @param edges - All edges in the project
 * @param startNodeId - The ID of the starting scene
 * @returns A Map from node ID to its scene depth (0 for start, 1 for scenes
 *          reachable through one scene transition, etc.)
 */
export function computeNodeDepths(
  nodes: StoryNode[],
  edges: StoryEdge[],
  startNodeId: string
): Map<string, number> {
  const depths = new Map<string, number>();

  // Look up node type by ID (scene nodes cost 1 to enter, others cost 0)
  const nodeTypes = new Map<string, string>();
  for (const node of nodes) {
    nodeTypes.set(node.id, node.type);
  }

  // Build adjacency list: source → [target1, target2, ...]
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const neighbors = adjacency.get(edge.source) || [];
    neighbors.push(edge.target);
    adjacency.set(edge.source, neighbors);
  }

  // 0-1 BFS using a deque:
  // - Arriving at a scene node costs 1 (push to back)
  // - Arriving at a non-scene node costs 0 (push to front)
  // This guarantees shortest paths with mixed 0/1 edge weights.
  const deque: string[] = [startNodeId];
  depths.set(startNodeId, 0);

  while (deque.length > 0) {
    const current = deque.shift()!;
    const currentDepth = depths.get(current)!;
    const neighbors = adjacency.get(current) || [];

    for (const neighbor of neighbors) {
      const isScene = nodeTypes.get(neighbor) === 'scene';
      const newDepth = currentDepth + (isScene ? 1 : 0);

      if (!depths.has(neighbor) || newDepth < depths.get(neighbor)!) {
        depths.set(neighbor, newDepth);
        if (isScene) {
          deque.push(neighbor);     // Cost 1 → back of deque
        } else {
          deque.unshift(neighbor);  // Cost 0 → front of deque
        }
      }
    }
  }

  // Mark unreachable nodes with Infinity
  for (const node of nodes) {
    if (!depths.has(node.id)) {
      depths.set(node.id, Infinity);
    }
  }

  return depths;
}

/**
 * Computes the shortest path of SCENE nodes from startNodeId to targetNodeId.
 * Uses BFS on the directed edge graph. Non-scene nodes are traversed but
 * not included in the result (only scene-type nodes appear in the returned path).
 *
 * Returns an ordered array of scene node IDs from start to target (inclusive).
 * Returns an empty array if the target is unreachable from the start.
 *
 * This is used by the Open World context builder to reconstruct the full
 * story path even for games that were started mid-graph or loaded from saves.
 */
export function computeShortestScenePath(
  nodes: StoryNode[],
  edges: StoryEdge[],
  startNodeId: string,
  targetNodeId: string
): string[] {
  if (startNodeId === targetNodeId) return [startNodeId];

  const nodeTypes = new Map<string, string>();
  for (const node of nodes) {
    nodeTypes.set(node.id, node.type);
  }

  // Build adjacency list: source → [target1, target2, ...]
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const neighbors = adjacency.get(edge.source) || [];
    neighbors.push(edge.target);
    adjacency.set(edge.source, neighbors);
  }

  // BFS to find shortest path, tracking parent pointers
  const visited = new Set<string>();
  const parent = new Map<string, string>(); // child → parent
  const queue: string[] = [startNodeId];
  visited.add(startNodeId);

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === targetNodeId) break;

    const neighbors = adjacency.get(current) || [];
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        parent.set(neighbor, current);
        queue.push(neighbor);
      }
    }
  }

  // Target not reachable
  if (!visited.has(targetNodeId)) return [];

  // Reconstruct full path (including non-scene nodes)
  const fullPath: string[] = [];
  let cur = targetNodeId;
  while (cur !== undefined) {
    fullPath.unshift(cur);
    cur = parent.get(cur)!;
    if (cur === startNodeId) {
      fullPath.unshift(cur);
      break;
    }
  }

  // Filter to only scene nodes
  return fullPath.filter(id => nodeTypes.get(id) === 'scene');
}

/**
 * Groups nodes into layers by their scene depth from the start node.
 * Each layer contains all nodes at the same depth.
 *
 * @returns An array of layers sorted by depth. Unreachable nodes are last.
 */
export function groupNodesByDepth(
  nodes: StoryNode[],
  edges: StoryEdge[],
  startNodeId: string
): { depth: number; nodeIds: string[] }[] {
  const depths = computeNodeDepths(nodes, edges, startNodeId);

  // Group by depth
  const groups = new Map<number, string[]>();
  for (const [nodeId, depth] of depths) {
    const list = groups.get(depth) || [];
    list.push(nodeId);
    groups.set(depth, list);
  }

  // Sort by depth (finite first, then Infinity)
  const sorted = Array.from(groups.entries())
    .sort(([a], [b]) => a - b)
    .map(([depth, nodeIds]) => ({ depth, nodeIds }));

  return sorted;
}

/**
 * Finds the LAST, MOST RECENT SCENE NODE at the END OF THE LONGEST BRANCH
 * starting from `startNodeId` (ignoring self-loops and cycles cleanly).
 *
 * Rules:
 *   1. Traverses all directed edges from `startNodeId` (skipping self-loops
 *      and cycles on the current path) to compute the LONGEST simple scene
 *      depth reachable for every scene node.
 *   2. Picks the scene node with the MAXIMUM depth (longest branch).
 *   3. Breaks ties by the highest array index in `nodes` (most recently created).
 *   4. Falls back cleanly to the last scene node in `nodes` if `startNodeId`
 *      is missing or if newer scenes exist outside the start component.
 */
export function findLongestBranchLatestScene(
  nodes: StoryNode[],
  edges: StoryEdge[],
  startNodeId?: string
): StoryNode | null {
  const sceneNodes = nodes.filter((n) => n.type === 'scene');
  if (sceneNodes.length === 0) return null;

  const indexMap = new Map<string, number>();
  const nodeById = new Map<string, StoryNode>();
  nodes.forEach((n, idx) => {
    indexMap.set(n.id, idx);
    nodeById.set(n.id, n);
  });

  // Pick a valid start root: explicit startNodeId, or a scene with in-degree 0, or first scene
  let rootId = startNodeId && nodeById.has(startNodeId) ? startNodeId : '';
  if (!rootId) {
    const targets = new Set(edges.filter((e) => e.source !== e.target).map((e) => e.target));
    const rootCandidate = sceneNodes.find((n) => !targets.has(n.id));
    rootId = rootCandidate ? rootCandidate.id : sceneNodes[0].id;
  }

  // Build deduplicated outgoing adjacency list (strip self-loops)
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (!edge.source || !edge.target || edge.source === edge.target) continue;
    let list = adj.get(edge.source);
    if (!list) {
      list = [];
      adj.set(edge.source, list);
    }
    if (!list.includes(edge.target)) list.push(edge.target);
  }

  // Compute longest scene depth per reachable node (bounded DFS with path-cycle guard)
  const maxDepth = new Map<string, number>();
  const onPath = new Set<string>();
  let stepsVisited = 0;
  const MAX_DFS_STEPS = 50_000;

  const dfs = (id: string, depth: number) => {
    if (++stepsVisited > MAX_DFS_STEPS) return;
    const prev = maxDepth.get(id);
    if (prev !== undefined && depth <= prev) return;
    maxDepth.set(id, depth);

    onPath.add(id);
    const neighbors = adj.get(id) || [];
    for (const next of neighbors) {
      if (onPath.has(next)) continue;
      const nextNode = nodeById.get(next);
      if (!nextNode) continue;
      const step = nextNode.type === 'scene' ? 1 : 0;
      dfs(next, depth + step);
    }
    onPath.delete(id);
  };

  dfs(rootId, 0);

  let bestNode: StoryNode | null = null;
  let bestDepth = -1;
  let bestIndex = -1;

  for (const node of sceneNodes) {
    const d = maxDepth.get(node.id);
    if (d === undefined) continue;
    const idx = indexMap.get(node.id) ?? 0;
    if (d > bestDepth || (d === bestDepth && idx > bestIndex)) {
      bestDepth = d;
      bestIndex = idx;
      bestNode = node;
    }
  }

  // If the very last scene node in `nodes` was disconnected from startNodeId, prefer it
  // if bestDepth <= 0 (meaning start had no outgoing edges).
  if (!bestNode || (bestDepth === 0 && sceneNodes.length > 1)) {
    return sceneNodes[sceneNodes.length - 1];
  }

  return bestNode;
}
