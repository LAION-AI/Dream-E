/**
 * =============================================================================
 * PROJECT ROUTES
 * =============================================================================
 *
 * Express router for project CRUD operations, export, and import.
 *
 * All routes require authentication (requireAuth applied at mount level).
 * Project ownership is verified on every per-project operation to prevent
 * unauthorized access (user A can't read/modify user B's projects).
 *
 * Endpoints:
 *   GET    /             — List all projects for the authenticated user
 *   POST   /             — Create a new project
 *   GET    /:id          — Get a single project (full data)
 *   PUT    /:id          — Update a project
 *   DELETE /:id          — Delete a project and all its assets
 *   GET    /:id/export   — Generate a downloadable ZIP file
 *   POST   /import       — Import a project from an uploaded ZIP
 *
 * Project data structure:
 *   The "data" column stores the full serialized project JSON (scenes, entities,
 *   connections, settings, etc.). Assets referenced within the project may use
 *   "asset:{id}" references that the client resolves by fetching from /assets/:id.
 *
 * =============================================================================
 */

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');

const { getDb, saveDb, ASSETS_DIR, EXPORTS_DIR } = require('../db.cjs');

const router = express.Router();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Verifies that a project belongs to the authenticated user.
 * Returns the project row if authorized, or sends 404/403 and returns null.
 *
 * @param {import('sql.js').Database} db - Database instance.
 * @param {string} projectId - The project ID from the URL.
 * @param {string} userId - The authenticated user's ID.
 * @param {import('express').Response} res - Express response (for sending errors).
 * @returns {Array|null} The project row [id, user_id, data, updated_at, created_at] or null.
 */
function verifyProjectOwnership(db, projectId, userId, res) {
  const result = db.exec(
    'SELECT id, user_id, data, updated_at, created_at FROM projects WHERE id = ?',
    [projectId]
  );

  if (result.length === 0 || result[0].values.length === 0) {
    res.status(404).json({ error: 'Project not found.' });
    return null;
  }

  const row = result[0].values[0];
  const projectUserId = row[1];

  if (projectUserId !== userId) {
    // Return 404 instead of 403 to avoid leaking project existence info.
    res.status(404).json({ error: 'Project not found.' });
    return null;
  }

  return row;
}

/**
 * Safely extracts summary fields from a project's JSON data.
 * Used for the project list endpoint where we don't want to send the full blob.
 *
 * @param {string} dataStr - The raw JSON string from the database.
 * @param {string} projectId - The project ID (fallback for title).
 * @returns {{ title: string, nodeCount: number, mode: string, theme: string }}
 */
function extractProjectSummary(dataStr, projectId) {
  try {
    const data = JSON.parse(dataStr);
    const nodeCount = Array.isArray(data?.nodes)
      ? data.nodes.length
      : data?.scenes
        ? Object.keys(data.scenes).length
        : 0;
    const mode = data?.mode || data?.settings?.mode || 'game';
    const theme = typeof data?.info?.theme === 'string'
      ? data.info.theme
      : typeof data?.settings?.theme === 'string'
        ? data.settings.theme
        : 'modern';
    return {
      title: data?.info?.title || data?.settings?.projectName || `Project ${projectId.slice(0, 8)}`,
      nodeCount,
      mode,
      theme,
    };
  } catch {
    return {
      title: `Project ${projectId.slice(0, 8)}`,
      nodeCount: 0,
      mode: 'game',
      theme: 'modern',
    };
  }
}

/**
 * Recursively deletes a directory and all its contents.
 * Used when deleting a project's asset folder.
 *
 * @param {string} dirPath - Absolute path to the directory to remove.
 */
function removeDirectoryRecursive(dirPath) {
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// GET / — List all projects for the authenticated user
// ---------------------------------------------------------------------------

router.get('/', async (req, res) => {
  try {
    const db = await getDb();

    const result = db.exec(
      'SELECT id, data, updated_at, created_at FROM projects WHERE user_id = ? ORDER BY updated_at DESC',
      [req.userId]
    );

    if (result.length === 0 || result[0].values.length === 0) {
      return res.json({ projects: [] });
    }

    // Map each row to a lightweight summary (don't send the full project data).
    const projects = result[0].values.map(row => {
      const [id, data, updatedAt, createdAt] = row;
      const summary = extractProjectSummary(data, id);
      return {
        id,
        title: summary.title,
        nodeCount: summary.nodeCount,
        mode: summary.mode,
        theme: summary.theme,
        updatedAt,
        createdAt,
      };
    });

    res.json({ projects });
  } catch (err) {
    console.error('[PROJECTS] List error:', err);
    res.status(500).json({ error: 'Internal server error while listing projects.' });
  }
});

// ---------------------------------------------------------------------------
// POST / — Create a new project
// ---------------------------------------------------------------------------

router.post('/', async (req, res) => {
  try {
    const { data } = req.body || {};

    if (!data) {
      return res.status(400).json({ error: 'Project data is required.' });
    }

    // Validate that data is valid JSON (or already an object).
    let dataStr;
    if (typeof data === 'string') {
      try {
        JSON.parse(data); // Validate
        dataStr = data;
      } catch {
        return res.status(400).json({ error: 'Project data must be valid JSON.' });
      }
    } else {
      dataStr = JSON.stringify(data);
    }

    const db = await getDb();
    const projectId = uuidv4();
    const now = Date.now();

    db.run(
      'INSERT INTO projects (id, user_id, data, updated_at, created_at) VALUES (?, ?, ?, ?, ?)',
      [projectId, req.userId, dataStr, now, now]
    );
    saveDb();

    console.log(`[PROJECTS] Created project ${projectId} for user ${req.userId}`);

    res.status(201).json({ id: projectId });
  } catch (err) {
    console.error('[PROJECTS] Create error:', err);
    res.status(500).json({ error: 'Internal server error while creating project.' });
  }
});

// ---------------------------------------------------------------------------
// GET /:id — Get a single project (full data)
// ---------------------------------------------------------------------------

/**
 * Strip dead blob URLs from project data before returning to the client.
 *
 * WHY THIS IS NEEDED:
 * Blob URLs (blob:http://...) are session-scoped browser objects that don't
 * survive page reloads, server restarts, or device changes. If they were
 * accidentally stored in the database (from before the blob-URL extraction
 * fix), they become dead pointers that the browser can never resolve.
 * Sending them to the client would cause broken images/audio.
 *
 * This function walks all known asset fields and replaces any blob: URLs
 * with empty strings so the client sees "no asset" rather than a broken
 * reference. The client's asset recovery system can then attempt to
 * recover the asset from IndexedDB or regenerate it.
 *
 * @param {object} data - The parsed project data object (mutated in place)
 * @returns {object} The cleaned data (same reference, mutated)
 */
function cleanBlobUrls(data) {
  if (!data || typeof data !== 'object') return data;

  const assetFields = [
    'backgroundImage', 'backgroundMusic', 'voiceoverAudio',
    'referenceImage', 'styleSheetImage', 'referenceVoice', 'defaultMusic', 'image',
  ];

  let cleaned = 0;

  // Clean scene node assets
  for (const node of data.nodes || []) {
    if (node.data) {
      for (const field of assetFields) {
        if (typeof node.data[field] === 'string' && node.data[field].startsWith('blob:')) {
          node.data[field] = '';
          cleaned++;
        }
      }
    }
  }

  // Clean entity assets
  for (const entity of data.entities || []) {
    for (const field of assetFields) {
      if (typeof entity[field] === 'string' && entity[field].startsWith('blob:')) {
        entity[field] = '';
        cleaned++;
      }
    }
  }

  // Clean cover image
  if (data.info && typeof data.info.coverImage === 'string' && data.info.coverImage.startsWith('blob:')) {
    data.info.coverImage = '';
    cleaned++;
  }

  if (cleaned > 0) {
    console.log(`[PROJECTS] Cleaned ${cleaned} dead blob URL(s) from project data`);
  }

  return data;
}

/**
 * Auto-repair empty asset fields by checking if matching asset records
 * exist in the database. If a scene's backgroundImage is '' but an asset
 * record with the expected deterministic ID exists, restore the reference.
 *
 * This handles the case where cleanBlobUrls stripped dead blob URLs but
 * the binary asset data was already uploaded to the server. Without this
 * repair, images appear lost even though the data is on disk.
 *
 * @param {object} data - The project data object (mutated in place)
 * @param {string} projectId - The project ID (for building asset IDs)
 * @param {import('sql.js').Database} db - The database for asset lookups
 * @returns {object} The repaired data
 */
function repairAssetReferences(data, projectId, db) {
  if (!data || typeof data !== 'object' || !projectId) return data;

  const sceneFields = ['backgroundImage', 'backgroundMusic', 'voiceoverAudio'];
  const entityFields = ['referenceImage', 'styleSheetImage', 'referenceVoice', 'defaultMusic'];
  const cowriteFields = ['image', 'voiceoverAudio', 'backgroundMusic'];
  let repaired = 0;

  // Repair scene nodes
  for (const node of data.nodes || []) {
    if (!node.data || !node.id) continue;
    const fields = node.type === 'scene' ? sceneFields
      : ['storyRoot', 'plot', 'act', 'cowriteScene'].includes(node.type) ? cowriteFields
      : [];
    for (const field of fields) {
      if (node.data[field] && node.data[field] !== '') continue; // already has value
      const assetId = `${projectId}_${node.id}_${field}`;
      const exists = db.exec('SELECT COUNT(*) FROM assets WHERE id = ?', [assetId]);
      if (exists.length > 0 && exists[0].values[0][0] > 0) {
        node.data[field] = `asset:${assetId}`;
        repaired++;
      }
    }
  }

  // Repair entities
  for (const entity of data.entities || []) {
    if (!entity.id) continue;
    for (const field of entityFields) {
      if (entity[field] && entity[field] !== '') continue;
      const assetId = `${projectId}_${entity.id}_${field}`;
      const exists = db.exec('SELECT COUNT(*) FROM assets WHERE id = ?', [assetId]);
      if (exists.length > 0 && exists[0].values[0][0] > 0) {
        entity[field] = `asset:${assetId}`;
        repaired++;
      }
    }
  }

  // Repair cover image
  if (data.info && (!data.info.coverImage || data.info.coverImage === '')) {
    const assetId = `${projectId}_coverImage`;
    const exists = db.exec('SELECT COUNT(*) FROM assets WHERE id = ?', [assetId]);
    if (exists.length > 0 && exists[0].values[0][0] > 0) {
      data.info.coverImage = `asset:${assetId}`;
      repaired++;
    }
  }

  if (repaired > 0) {
    console.log(`[PROJECTS] Auto-repaired ${repaired} asset reference(s) from server asset records`);
    // Save the repaired data back to the database so future loads don't need repair
    db.run('UPDATE projects SET data = ?, updated_at = ? WHERE id = ?',
      [JSON.stringify(data), Date.now(), projectId]);
    const { saveDb } = require('../db.cjs');
    saveDb();
  }

  return data;
}

router.get('/:id', async (req, res) => {
  try {
    const db = await getDb();
    const row = verifyProjectOwnership(db, req.params.id, req.userId, res);
    if (!row) return; // Response already sent by verifyProjectOwnership

    const [id, , data, updatedAt, createdAt] = row;

    // Parse the data JSON so the client receives a proper object.
    let parsedData;
    try {
      parsedData = JSON.parse(data);
    } catch {
      parsedData = data; // Fall back to raw string if parse fails
    }

    // Strip any dead blob URLs before returning to the client.
    // Blob URLs are session-scoped and never valid across sessions.
    if (typeof parsedData === 'object' && parsedData !== null) {
      cleanBlobUrls(parsedData);
      // Auto-repair: if asset fields are empty but matching asset records
      // exist on the server, restore the asset:{id} references. This
      // recovers images that were lost when cleanBlobUrls stripped dead
      // blob URLs but the binary data had already been uploaded.
      repairAssetReferences(parsedData, id, db);
    }

    res.json({
      id,
      data: parsedData,
      updatedAt,
      createdAt,
    });
  } catch (err) {
    console.error('[PROJECTS] Get error:', err);
    res.status(500).json({ error: 'Internal server error while retrieving project.' });
  }
});

const MAX_SNAPSHOTS_PER_PROJECT = 30;
const AUTO_SNAPSHOT_MIN_INTERVAL_MS = 60_000;

/**
 * Save a versioned snapshot of a project into project_snapshots and prune oldest
 * entries beyond MAX_SNAPSHOTS_PER_PROJECT.
 */
function saveProjectSnapshot(db, projectId, userId, dataStr, reason = 'auto', force = false) {
  try {
    const now = Date.now();
    if (!force) {
      const lastRes = db.exec(
        'SELECT created_at, node_count FROM project_snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
        [projectId]
      );
      if (lastRes.length > 0 && lastRes[0].values.length > 0) {
        const [lastAt, lastCount] = lastRes[0].values[0];
        let curCount = 0;
        try { curCount = (JSON.parse(dataStr)?.nodes || []).length; } catch {}
        if (now - lastAt < AUTO_SNAPSHOT_MIN_INTERVAL_MS && curCount === lastCount) {
          return null;
        }
      }
    }

    let nodeCount = 0;
    try { nodeCount = (JSON.parse(dataStr)?.nodes || []).length; } catch {}
    const snapId = `snap_${uuidv4()}`;
    db.run(
      'INSERT INTO project_snapshots (id, project_id, user_id, node_count, reason, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [snapId, projectId, userId, nodeCount, reason, dataStr, now]
    );

    // Prune older snapshots beyond rolling cap
    const oldRes = db.exec(
      'SELECT id FROM project_snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?',
      [projectId, MAX_SNAPSHOTS_PER_PROJECT]
    );
    if (oldRes.length > 0 && oldRes[0].values.length > 0) {
      for (const [oldId] of oldRes[0].values) {
        db.run('DELETE FROM project_snapshots WHERE id = ?', [oldId]);
      }
    }
    return snapId;
  } catch (err) {
    console.warn('[PROJECTS] Snapshot save failed (non-fatal):', err.message);
    return null;
  }
}

/**
 * Non-destructive union merge of two diverged versions of the same project
 * (e.g., stale desktop browser tab vs mobile APK that played ahead, OR two
 * devices that branched off offline!).
 *
 * GUARANTEES:
 * - ZERO scene nodes are dropped from either device.
 * - Parallel branches from the same parent scene BOTH survive side-by-side
 *   with clean vertical offset so they never overlap in the Scene Graph.
 * - Shared scenes keep the richer storyText (e.g. appended Quick Mode replies)
 *   and preserve non-empty backgroundImage / voiceoverAudio / backgroundMusic.
 * - Entities union cleanly by ID, preserving profiles, stateHistory & portraits.
 */
function mergeDivergedProjects(existingObj, incomingObj) {
  const existingNodes = Array.isArray(existingObj?.nodes) ? existingObj.nodes : [];
  const incomingNodes = Array.isArray(incomingObj?.nodes) ? incomingObj.nodes : [];

  const existingById = new Map(existingNodes.map((n) => [n.id, n]));
  const incomingById = new Map(incomingNodes.map((n) => [n.id, n]));

  const serverOnlyNodes = existingNodes.filter((n) => !incomingById.has(n.id));
  const incomingOnlyNodes = incomingNodes.filter((n) => !existingById.has(n.id));

  // Merge node fields safely when a node exists in both versions
  const assetFields = ['backgroundImage', 'backgroundMusic', 'voiceoverAudio', 'image'];
  const mergedNodeMap = new Map();

  for (const sNode of existingNodes) {
    mergedNodeMap.set(sNode.id, sNode);
  }
  for (const iNode of incomingNodes) {
    const sNode = mergedNodeMap.get(iNode.id);
    if (!sNode) {
      mergedNodeMap.set(iNode.id, iNode);
      continue;
    }
    // Merge scene/node data keeping richer text & never wiping non-empty media refs
    const sData = sNode.data || {};
    const iData = iNode.data || {};
    const mergedData = { ...sData, ...iData };
    if (typeof sData.storyText === 'string' && typeof iData.storyText === 'string') {
      if (sData.storyText.length > iData.storyText.length && sData.storyText.startsWith(iData.storyText.slice(0, 60))) {
        mergedData.storyText = sData.storyText;
      }
    }
    for (const f of assetFields) {
      if ((!mergedData[f] || mergedData[f] === '') && sData[f]) {
        mergedData[f] = sData[f];
      }
    }
    // Union choices by ID so branch handles from both devices remain valid
    if (Array.isArray(sData.choices) || Array.isArray(iData.choices)) {
      const cMap = new Map();
      for (const c of (sData.choices || [])) if (c?.id) cMap.set(c.id, c);
      for (const c of (iData.choices || [])) if (c?.id) cMap.set(c.id, c);
      mergedData.choices = Array.from(cMap.values());
    }
    mergedNodeMap.set(iNode.id, { ...sNode, ...iNode, data: mergedData });
  }

  // Offset newly added parallel branch nodes vertically if they share coordinates with server-only nodes
  if (serverOnlyNodes.length > 0 && incomingOnlyNodes.length > 0) {
    for (const iNode of incomingOnlyNodes) {
      const node = mergedNodeMap.get(iNode.id);
      if (!node?.position) continue;
      const collides = serverOnlyNodes.some(
        (s) => s.position && Math.abs((s.position.x || 0) - (node.position.x || 0)) < 120 && Math.abs((s.position.y || 0) - (node.position.y || 0)) < 140
      );
      if (collides) {
        node.position = { x: node.position.x, y: (node.position.y || 0) + 240 };
      }
    }
  }

  // Union edges by (source, target)
  const edgeKey = (e) => `${e.source}__${e.target}`;
  const mergedEdgesMap = new Map();
  for (const e of (existingObj?.edges || [])) mergedEdgesMap.set(edgeKey(e), e);
  for (const e of (incomingObj?.edges || [])) {
    if (!mergedEdgesMap.has(edgeKey(e))) mergedEdgesMap.set(edgeKey(e), e);
  }

  // Union entities by ID, merging profile + stateHistory + preserving media refs
  const entityAssetFields = ['referenceImage', 'styleSheetImage', 'referenceVoice', 'defaultMusic'];
  const mergedEntitiesMap = new Map();
  for (const e of (existingObj?.entities || [])) mergedEntitiesMap.set(e.id, e);
  for (const ie of (incomingObj?.entities || [])) {
    const se = mergedEntitiesMap.get(ie.id);
    if (!se) {
      mergedEntitiesMap.set(ie.id, ie);
      continue;
    }
    const mergedEnt = {
      ...se,
      ...ie,
      profile: { ...(se.profile || {}), ...(ie.profile || {}) },
    };
    for (const f of entityAssetFields) {
      if ((!mergedEnt[f] || mergedEnt[f] === '') && se[f]) {
        mergedEnt[f] = se[f];
      }
    }
    // Union stateHistory by sceneId+timestamp
    if (Array.isArray(se.stateHistory) || Array.isArray(ie.stateHistory)) {
      const hMap = new Map();
      for (const h of (se.stateHistory || [])) hMap.set(`${h.sceneId}_${h.timestamp || ''}`, h);
      for (const h of (ie.stateHistory || [])) hMap.set(`${h.sceneId}_${h.timestamp || ''}`, h);
      mergedEnt.stateHistory = Array.from(hMap.values()).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    }
    mergedEntitiesMap.set(ie.id, mergedEnt);
  }

  // Union globalVariables by name/id
  const varsMap = new Map();
  for (const v of (existingObj?.globalVariables || [])) varsMap.set(v.id || v.name, v);
  for (const v of (incomingObj?.globalVariables || [])) varsMap.set(v.id || v.name, v);

  // Union storytellerChat messages across devices by timestamp+role
  const stChatMap = new Map();
  for (const m of (existingObj?.storytellerChat || [])) stChatMap.set(`${m.timestamp}_${m.role}`, m);
  for (const m of (incomingObj?.storytellerChat || [])) {
    const k = `${m.timestamp}_${m.role}`;
    const prev = stChatMap.get(k);
    stChatMap.set(k, prev?.includedInSceneId && !m.includedInSceneId ? { ...m, includedInSceneId: prev.includedInSceneId } : m);
  }
  const mergedStorytellerChat = Array.from(stChatMap.values())
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .slice(-40);

  const mergedObj = {
    ...existingObj,
    ...incomingObj,
    ...(mergedStorytellerChat.length > 0 ? { storytellerChat: mergedStorytellerChat } : {}),
    info: {
      ...(existingObj?.info || {}),
      ...(incomingObj?.info || {}),
      // Keep non-generic title if server already renamed it
      title:
        incomingObj?.info?.title && !incomingObj.info.title.startsWith('Dream Room')
          ? incomingObj.info.title
          : (existingObj?.info?.title || incomingObj?.info?.title || 'Untitled'),
    },
    nodes: Array.from(mergedNodeMap.values()),
    edges: Array.from(mergedEdgesMap.values()),
    entities: Array.from(mergedEntitiesMap.values()),
    globalVariables: Array.from(varsMap.values()),
  };

  return {
    mergedObj,
    serverOnlyCount: serverOnlyNodes.length,
    incomingOnlyCount: incomingOnlyNodes.length,
  };
}

// ---------------------------------------------------------------------------
// PUT /:id — Non-Destructive Update with Auto-Merge & Rolling Snapshots
// ---------------------------------------------------------------------------

router.put('/:id', async (req, res) => {
  try {
    const { data, allowNodeDeletion = false } = req.body || {};

    if (!data) {
      return res.status(400).json({ error: 'Project data is required.' });
    }

    const db = await getDb();

    let dataObj;
    if (typeof data === 'string') {
      try {
        dataObj = JSON.parse(data);
      } catch {
        return res.status(400).json({ error: 'Project data must be valid JSON.' });
      }
    } else {
      dataObj = data;
    }
    cleanBlobUrls(dataObj);

    const now = Date.now();
    let merged = false;
    let conflictWarning = null;
    let serverOnlyCount = 0;
    let incomingOnlyCount = 0;
    let snapshotId = null;

    const existingResult = db.exec(
      'SELECT user_id, data, updated_at FROM projects WHERE id = ?',
      [req.params.id]
    );

    if (existingResult.length > 0 && existingResult[0].values.length > 0) {
      const [ownerId, existingDataStr] = existingResult[0].values[0];
      if (ownerId !== req.userId) {
        return res.status(403).json({ error: 'Not your project.' });
      }

      let existingObj = null;
      try { existingObj = JSON.parse(existingDataStr); } catch {}

      if (existingObj && !allowNodeDeletion) {
        const incomingIds = new Set((dataObj.nodes || []).map((n) => n.id));
        const missingFromIncoming = (existingObj.nodes || []).filter((n) => !incomingIds.has(n.id));

        if (missingFromIncoming.length > 0) {
          // Stale tab / diverged device tried to overwrite newer server scenes!
          // 1) Save an immediate safety snapshot BEFORE merging
          snapshotId = saveProjectSnapshot(db, req.params.id, req.userId, existingDataStr, 'pre-merge-conflict', true);
          // 2) Non-destructively merge BOTH versions so ZERO scenes are lost!
          const m = mergeDivergedProjects(existingObj, dataObj);
          dataObj = m.mergedObj;
          serverOnlyCount = m.serverOnlyCount;
          incomingOnlyCount = m.incomingOnlyCount;
          merged = true;
          conflictWarning = incomingOnlyCount > 0
            ? `Conflict prevented: kept ${serverOnlyCount} scene(s) from another device AND ${incomingOnlyCount} new scene(s) from this device in parallel! A backup snapshot was saved.`
            : `Overwrite prevented: restored ${serverOnlyCount} newer scene(s) from another device instead of overwriting them!`;
          console.warn(`[PROJECTS] Non-destructive sync merge on ${req.params.id}: serverOnly=${serverOnlyCount}, incomingOnly=${incomingOnlyCount}, snapshot=${snapshotId}`);
        } else {
          // Normal forward progress — save throttled rolling auto-snapshot
          const prevCount = (existingObj.nodes || []).length;
          const nextCount = (dataObj.nodes || []).length;
          saveProjectSnapshot(
            db,
            req.params.id,
            req.userId,
            existingDataStr,
            nextCount > prevCount ? `before-scene-${nextCount}` : 'auto',
            nextCount > prevCount
          );
        }
      } else if (existingObj) {
        // Explicit deletion in editor — still snapshot before deleting so user can undo!
        saveProjectSnapshot(db, req.params.id, req.userId, existingDataStr, 'before-delete', true);
      }

      if (dataObj.info && typeof dataObj.info === 'object') {
        dataObj.info.updatedAt = now;
      }
      repairAssetReferences(dataObj, req.params.id, db);
      const dataStr = JSON.stringify(dataObj);

      db.run(
        'UPDATE projects SET data = ?, updated_at = ? WHERE id = ?',
        [dataStr, now, req.params.id]
      );
      console.log(`[PROJECTS] Updated project ${req.params.id} (nodes=${(dataObj.nodes || []).length}${merged ? ', MERGED' : ''})`);
    } else {
      if (dataObj.info && typeof dataObj.info === 'object') {
        dataObj.info.updatedAt = now;
      }
      const dataStr = JSON.stringify(dataObj);
      db.run(
        'INSERT INTO projects (id, user_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        [req.params.id, req.userId, dataStr, now, now]
      );
      saveProjectSnapshot(db, req.params.id, req.userId, dataStr, 'initial', true);
      console.log(`[PROJECTS] Created project ${req.params.id} (via PUT upsert)`);
    }

    saveDb();
    res.json({
      success: true,
      updatedAt: now,
      merged,
      serverOnlyCount,
      incomingOnlyCount,
      snapshotId,
      conflictWarning,
      ...(merged ? { mergedData: dataObj } : {}),
    });
  } catch (err) {
    console.error('[PROJECTS] Update error:', err);
    res.status(500).json({ error: 'Internal server error while updating project.' });
  }
});

// ---------------------------------------------------------------------------
// GET /:id/snapshots — List automatic backup snapshots for recovery
// ---------------------------------------------------------------------------

router.get('/:id/snapshots', async (req, res) => {
  try {
    const db = await getDb();
    const row = verifyProjectOwnership(db, req.params.id, req.userId, res);
    if (!row) return;

    const snaps = db.exec(
      'SELECT id, node_count, reason, created_at FROM project_snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 30',
      [req.params.id]
    );
    const list = (snaps[0]?.values || []).map(([id, nodeCount, reason, createdAt]) => ({
      id,
      nodeCount,
      reason,
      createdAt,
    }));
    res.json({ snapshots: list });
  } catch (err) {
    console.error('[PROJECTS] List snapshots error:', err);
    res.status(500).json({ error: 'Failed to list snapshots.' });
  }
});

// ---------------------------------------------------------------------------
// POST /:id/snapshots/:snapshotId/restore — Restore a saved backup snapshot
// ---------------------------------------------------------------------------

router.post('/:id/snapshots/:snapshotId/restore', async (req, res) => {
  try {
    const db = await getDb();
    const row = verifyProjectOwnership(db, req.params.id, req.userId, res);
    if (!row) return;
    const [, , currentDataStr] = row;

    const snapRes = db.exec(
      'SELECT data, node_count, created_at FROM project_snapshots WHERE id = ? AND project_id = ?',
      [req.params.snapshotId, req.params.id]
    );
    if (!snapRes.length || !snapRes[0].values.length) {
      return res.status(404).json({ error: 'Snapshot not found.' });
    }
    const [snapDataStr] = snapRes[0].values[0];

    // Save current state as a pre-restore snapshot so restoring is ALWAYS reversible!
    saveProjectSnapshot(db, req.params.id, req.userId, currentDataStr, 'pre-restore', true);

    const restoredObj = JSON.parse(snapDataStr);
    const now = Date.now();
    if (restoredObj.info && typeof restoredObj.info === 'object') {
      restoredObj.info.updatedAt = now;
    }
    repairAssetReferences(restoredObj, req.params.id, db);
    const finalStr = JSON.stringify(restoredObj);

    db.run('UPDATE projects SET data = ?, updated_at = ? WHERE id = ?', [finalStr, now, req.params.id]);
    saveDb();

    console.log(`[PROJECTS] Restored snapshot ${req.params.snapshotId} for project ${req.params.id} (nodes=${(restoredObj.nodes || []).length})`);
    res.json({ success: true, updatedAt: now, data: restoredObj });
  } catch (err) {
    console.error('[PROJECTS] Restore snapshot error:', err);
    res.status(500).json({ error: 'Failed to restore snapshot.' });
  }
});

// ---------------------------------------------------------------------------
// DELETE /:id — Delete a project and all its assets
// ---------------------------------------------------------------------------

router.delete('/:id', async (req, res) => {
  try {
    const db = await getDb();
    const row = verifyProjectOwnership(db, req.params.id, req.userId, res);
    if (!row) return;

    const projectId = req.params.id;

    // Delete all asset records for this project.
    db.run('DELETE FROM assets WHERE project_id = ?', [projectId]);

    // Delete the project record.
    db.run('DELETE FROM projects WHERE id = ?', [projectId]);
    saveDb();

    // Delete asset files from disk.
    const projectAssetsDir = path.join(ASSETS_DIR, projectId);
    removeDirectoryRecursive(projectAssetsDir);

    console.log(`[PROJECTS] Deleted project ${projectId} and all its assets`);

    res.json({ success: true });
  } catch (err) {
    console.error('[PROJECTS] Delete error:', err);
    res.status(500).json({ error: 'Internal server error while deleting project.' });
  }
});

// ---------------------------------------------------------------------------
// GET /:id/export — Generate a downloadable ZIP
// ---------------------------------------------------------------------------

router.get('/:id/export', async (req, res) => {
  try {
    const db = await getDb();
    const row = verifyProjectOwnership(db, req.params.id, req.userId, res);
    if (!row) return;

    const projectId = req.params.id;
    const [, , dataStr] = row;

    // Parse project data to resolve asset references.
    let projectData;
    try {
      projectData = JSON.parse(dataStr);
    } catch {
      return res.status(500).json({ error: 'Project data is corrupted.' });
    }

    // Load JSZip dynamically (it's a dependency of the main project).
    let JSZip;
    try {
      JSZip = require('jszip');
    } catch {
      return res.status(500).json({ error: 'JSZip not available for export.' });
    }

    const zip = new JSZip();

    // Get all assets for this project.
    const assetsResult = db.exec(
      'SELECT id, type, name, mime_type FROM assets WHERE project_id = ?',
      [projectId]
    );

    // Read each asset from disk and add to the ZIP.
    // Also build a map of asset:{id} -> base64 for inline resolution.
    const assetMap = {};
    if (assetsResult.length > 0 && assetsResult[0].values.length > 0) {
      for (const assetRow of assetsResult[0].values) {
        const [assetId, assetType, assetName, mimeType] = assetRow;
        const assetPath = path.join(ASSETS_DIR, projectId, `${assetId}.bin`);

        if (fs.existsSync(assetPath)) {
          const assetBuffer = fs.readFileSync(assetPath);
          const base64 = assetBuffer.toString('base64');
          const dataUrl = `data:${mimeType};base64,${base64}`;

          // Add the raw binary to the ZIP's assets folder.
          zip.file(`assets/${assetId}.bin`, assetBuffer);

          // Map asset references for inline resolution in project.json.
          assetMap[`asset:${assetId}`] = dataUrl;
        }
      }
    }

    // Resolve asset references in the project data.
    // Walk through the JSON string and replace all "asset:{id}" references
    // with their base64 data URLs.
    let resolvedDataStr = JSON.stringify(projectData);
    for (const [ref, dataUrl] of Object.entries(assetMap)) {
      // Use a global replace in case the same asset is referenced multiple times.
      resolvedDataStr = resolvedDataStr.split(ref).join(dataUrl);
    }

    // Add the resolved project.json to the ZIP.
    zip.file('project.json', resolvedDataStr);

    // Generate the ZIP buffer.
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });

    // Write to the exports directory with a unique filename.
    const exportId = uuidv4();
    const exportPath = path.join(EXPORTS_DIR, `${exportId}.zip`);

    if (!fs.existsSync(EXPORTS_DIR)) {
      fs.mkdirSync(EXPORTS_DIR, { recursive: true });
    }
    fs.writeFileSync(exportPath, zipBuffer);

    console.log(`[PROJECTS] Generated export ZIP for project ${projectId}: ${exportPath} (${zipBuffer.length} bytes)`);

    res.json({
      downloadUrl: `/api/v2/exports/${exportId}`,
      size: zipBuffer.length,
    });
  } catch (err) {
    console.error('[PROJECTS] Export error:', err);
    res.status(500).json({ error: 'Internal server error while exporting project.' });
  }
});

// ---------------------------------------------------------------------------
// POST /import — Import a project from uploaded JSON or ZIP
// ---------------------------------------------------------------------------

router.post('/import', async (req, res) => {
  try {
    const contentType = req.headers['content-type'] || '';

    let projectData;
    let assetsToStore = []; // Array of { id, buffer, mimeType, name, type }

    if (contentType.includes('application/json')) {
      // Direct JSON import (no ZIP, no assets to extract).
      projectData = req.body?.data || req.body;

      if (typeof projectData === 'string') {
        try {
          projectData = JSON.parse(projectData);
        } catch {
          return res.status(400).json({ error: 'Invalid JSON in import data.' });
        }
      }
    } else {
      // ZIP import: expect raw binary body.
      // The client should send the ZIP as a raw buffer with appropriate content-type.
      let JSZip;
      try {
        JSZip = require('jszip');
      } catch {
        return res.status(500).json({ error: 'JSZip not available for import.' });
      }

      // Collect the raw body if it hasn't been parsed.
      let rawBody;
      if (Buffer.isBuffer(req.body)) {
        rawBody = req.body;
      } else if (typeof req.body === 'string') {
        rawBody = Buffer.from(req.body, 'binary');
      } else {
        // Try reading from the request stream.
        rawBody = await new Promise((resolve, reject) => {
          const chunks = [];
          req.on('data', chunk => chunks.push(chunk));
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', reject);
        });
      }

      let zip;
      try {
        zip = await JSZip.loadAsync(rawBody);
      } catch {
        return res.status(400).json({ error: 'Invalid ZIP file.' });
      }

      // Extract project.json from the ZIP.
      const projectFile = zip.file('project.json');
      if (!projectFile) {
        return res.status(400).json({ error: 'ZIP does not contain project.json.' });
      }

      const projectJsonStr = await projectFile.async('string');
      try {
        projectData = JSON.parse(projectJsonStr);
      } catch {
        return res.status(400).json({ error: 'project.json contains invalid JSON.' });
      }

      // Extract assets from the ZIP (if any).
      const assetsFolder = zip.folder('assets');
      if (assetsFolder) {
        const assetFiles = [];
        assetsFolder.forEach((relativePath, file) => {
          if (!file.dir) {
            assetFiles.push({ relativePath, file });
          }
        });

        for (const { relativePath, file } of assetFiles) {
          const buffer = await file.async('nodebuffer');
          const assetId = path.basename(relativePath, '.bin');
          assetsToStore.push({
            id: assetId,
            buffer,
            mimeType: 'application/octet-stream', // Will be updated if we can detect it
            name: relativePath,
            type: 'imported',
          });
        }
      }
    }

    // Validate that we got some project data.
    if (!projectData || typeof projectData !== 'object') {
      return res.status(400).json({ error: 'No valid project data found in import.' });
    }

    // Create the project record.
    const db = await getDb();
    const projectId = uuidv4();
    const now = Date.now();
    const dataStr = JSON.stringify(projectData);

    db.run(
      'INSERT INTO projects (id, user_id, data, updated_at, created_at) VALUES (?, ?, ?, ?, ?)',
      [projectId, req.userId, dataStr, now, now]
    );

    // Store extracted assets on disk and in the database.
    if (assetsToStore.length > 0) {
      const projectAssetsDir = path.join(ASSETS_DIR, projectId);
      if (!fs.existsSync(projectAssetsDir)) {
        fs.mkdirSync(projectAssetsDir, { recursive: true });
      }

      for (const asset of assetsToStore) {
        const assetId = asset.id || uuidv4();
        const assetPath = path.join(projectAssetsDir, `${assetId}.bin`);
        fs.writeFileSync(assetPath, asset.buffer);

        db.run(
          'INSERT INTO assets (id, project_id, type, name, mime_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [assetId, projectId, asset.type, asset.name, asset.mimeType, asset.buffer.length, now]
        );
      }
    }

    saveDb();

    console.log(`[PROJECTS] Imported project ${projectId} with ${assetsToStore.length} assets`);

    res.status(201).json({ id: projectId });
  } catch (err) {
    console.error('[PROJECTS] Import error:', err);
    res.status(500).json({ error: 'Internal server error while importing project.' });
  }
});

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = router;
