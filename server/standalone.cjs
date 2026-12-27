/**
 * =============================================================================
 * DREAM-E STANDALONE PRODUCTION SERVER
 * =============================================================================
 *
 * Serves the built Vite frontend (`dist/`), mounts the Express `/api/v2` API
 * (auth, projects, assets, Antigravity + OpenRouter + Gemini AI routes),
 * and proxies `/api/music/*` to the local RPG Music BM25 server (port 8930).
 *
 * Usage:
 *   node --env-file=.env server/standalone.cjs
 *
 * =============================================================================
 */

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const { createServerApp } = require('./index.cjs');

const PORT = parseInt(process.env.PORT || '8895', 10);
const HOST = process.env.HOST || '0.0.0.0';
const MUSIC_SERVER_URL = (process.env.MUSIC_SERVER_URL || 'http://127.0.0.1:8930').replace(/\/+$/, '');
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const app = express();

// Trust reverse proxy headers (Cloudflare Tunnel / Nginx / Caddy)
app.set('trust proxy', 1);

// CORS middleware — enables the native Android APK (https://appassets.androidplatform.net)
// and remote clients to connect directly to Public IP:Port without requiring a tunnel.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// Mount core Dream-E API at /api/v2
const apiApp = createServerApp();
app.use('/api/v2', apiApp);

// Proxy /api/music/* → local RPG Music BM25 server
app.use('/api/music', express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const targetPath = `/api${req.url}`;
    const targetUrl = `${MUSIC_SERVER_URL}${targetPath}`;
    const fetchOpts = {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
    };
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body && Object.keys(req.body).length > 0) {
      fetchOpts.body = JSON.stringify(req.body);
    }
    const upstream = await fetch(targetUrl, fetchOpts);
    res.status(upstream.status);
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    res.status(503).json({ error: `Music server unavailable: ${err.message}` });
  }
});

// Quiet fallbacks for legacy dev-only backup endpoints
app.get('/api/list-backups', (_req, res) => res.json([]));
app.post('/api/backup-project', (_req, res) => res.json({ ok: true }));

// Serve static assets from dist/ (and public/ fallback for dreamroom.jpg etc.)
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR, { maxAge: '1h' }));
}
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, { maxAge: '1h' }));
}

// SPA fallback — serve index.html for all client-side routes
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: `Unknown API route: ${req.path}` });
  }
  const indexHtml = path.join(DIST_DIR, 'index.html');
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  res.status(503).send('Dream-E frontend build not found. Run `npm run build` first.');
});

app.listen(PORT, HOST, () => {
  console.log(`[DREAM-E] Standalone server listening on http://${HOST}:${PORT}`);
  console.log(`[DREAM-E] Serving frontend from ${DIST_DIR}`);
  console.log(`[DREAM-E] Music proxy → ${MUSIC_SERVER_URL}`);
});
