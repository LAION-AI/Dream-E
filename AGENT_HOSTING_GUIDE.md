# Dream-E — Self-Hosting & AI Agent Deployment Guide

This guide enables any AI coding agent (Antigravity, Gemini CLI, OpenAI Codex, Claude Code, etc.) or human operator to deploy a complete, private, production-ready **Dream-E** instance on any Linux server — reachable directly via **Public IP + Port** (no tunnel required) or behind TLS/tunnel — and connect the official **Dream-E Android APK** (`apk/Dream-E.apk`) to it.

> **Security note:** This repository intentionally contains **zero** API keys, user accounts, passwords, or saved stories. All runtime secrets live in `.env` (gitignored) and all user saves/media live in `server-data/` (gitignored).

---

## 1. Architecture Overview

Dream-E runs as a single self-contained Node.js 22+ server (`server/standalone.cjs`) that serves:

1. **Web Frontend (`dist/`)** — Responsive React + Vite single-page app with Direct Dream Room start, Reference Approval Overlay (portrait + 4-view character style sheets), unlimited lazy asset loading, and node-graph inspector.
2. **Backend API (`/api/v2/*`)** — JWT + refresh-token authentication, per-user encrypted-at-rest project storage (`server-data/projects/`), content-addressed media storage (`server-data/assets/`), CORS for both browser and native Android WebView (`https://appassets.androidplatform.net`).
3. **AI Orchestration (`/api/v2/ai/*`)** — Plug-and-play providers:
   - **Storyteller LLM & Scene Director** (hidden anti-cliché dramaturgical reasoning):
     - **Antigravity / Gemini Subscription CLI** (`agy` headless agent, e.g. `Gemini Helium (Medium)` / `Gemini Hydrogen (Medium)`)
     - **OpenRouter API** (any model, e.g. `google/gemini-2.5-pro`, `anthropic/claude-sonnet-4`, etc.)
     - **Google Gemini API** (direct `GEMINI_API_KEY`)
     - **Local OpenAI-compatible server** (vLLM, Ollama, llama.cpp, LM Studio via custom `baseUrl`)
   - **Image Generation (Photorealistic 35mm + Character Style Sheets)**:
     - **Antigravity Nano Banana 3** (via subscription `image-generator` subagent)
     - **OpenRouter / Google Gemini Image API** (e.g. `google/gemini-2.5-flash-image-preview` / `imagen-3`)
     - **Local Diffusion / ComfyUI / OpenAI-compatible image endpoint**
   - **Voiceover TTS (24 kHz MP3, chunked sentence-by-sentence)**:
     - OpenRouter / Gemini TTS (`google/gemini-3.8-flash-lite-tts` or compatible audio model), transcoded via `ffmpeg` (`libmp3lame`, 24 kHz mono, 96 kbps) into compact MP3 assets.
   - **Voice Input ASR (Speech-to-Text Dictation)**:
     - OpenRouter / Gemini multimodal audio transcription (`google/gemini-3.1-flash-lite` or Whisper-compatible endpoint).
4. **Optional Background Music Search (`/api/music/*`)** — Proxies to a local BM25 RPG music index server (`MUSIC_SERVER_URL`, default `http://127.0.0.1:8930`).
5. **Android APK (`apk/Dream-E.apk`, source in `android-app/`)** — Portrait-optimized native wrapper with:
   - Configurable server URL (`http://<PUBLIC_IP>:<PORT>` or `https://...`)
   - Once-only persistent login + offline-first session restore
   - Private compressed/opaque `.dme` Vault inside Android app-private storage (`filesDir/vault/` + `.nomedia` — invisible to Android Photo Gallery and file explorers)
   - Stateful cold-launch resume to the exact scene/screen you left off on

---

## 2. Server Prerequisites

Install on Ubuntu / Debian (or any Linux distro):

- **Node.js 22+** (`node -v` >= 22.0.0) and `npm`
- **FFmpeg** with `libmp3lame` enabled (`ffmpeg -encoders | grep libmp3lame`) for 24 kHz MP3 TTS encoding
- **git**
- **Optional (for Antigravity subscription hosting):** `agy` CLI signed in on the host
- **Optional (for rebuilding the Android APK):** OpenJDK 17 + Android SDK Platform 34 & Build-Tools 34.0.0

```bash
# Verify prerequisites
node -v
npm -v
ffmpeg -version | head -n 1
```

---

## 3. Quick Start (For Any AI Agent or Operator)

### Step 1: Clone & Install Dependencies

```bash
git clone https://github.com/LAION-AI/Dream-E.git dream-e
cd dream-e
npm install
```

### Step 2: Create `.env` (Never Commit This File!)

Generate random 64-character hex secrets for `JWT_SECRET` and `REFRESH_SECRET`:

```bash
cat > .env <<EOF
# Bind to all interfaces so the Android APK can connect via http://<PUBLIC_IP>:8895
HOST=0.0.0.0
PORT=8895
DATA_DIR=./server-data

# Generate strong random secrets (change these!)
JWT_SECRET=$(openssl rand -hex 32)
REFRESH_SECRET=$(openssl rand -hex 32)

# --- Storyteller & Image Provider Mode ---
# Option A: Antigravity subscription CLI (`agy` installed & authenticated on host)
AGY_HOSTED=true
AGY_STORY_MODEL=Gemini Helium (Medium)
AGY_IMAGE_MODE=subagent

# Option B: Direct API providers (OpenRouter / Google Gemini / Local OpenAI-compatible)
# OPENROUTER_API_KEY=YOUR_OPENROUTER_API_KEY
# GEMINI_API_KEY=YOUR_GEMINI_API_KEY
# LOCAL_OPENAI_BASE_URL=http://127.0.0.1:11434/v1
# LOCAL_OPENAI_API_KEY=local

# --- TTS & ASR Defaults (24 kHz MP3 via FFmpeg) ---
TTS_MODEL=google/gemini-3.8-flash-lite-tts
ASR_MODEL=google/gemini-3.1-flash-lite

# --- Optional: Local RPG Music BM25 Service ---
MUSIC_SERVER_URL=http://127.0.0.1:8930
EOF
```

### Step 3: Build the Frontend

```bash
npm run build
```

### Step 4: Bootstrap a Private User Account

Create the initial login user (stored hashed with bcrypt in `server-data/users.json`):

```bash
node --env-file=.env -e "
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const dataDir = path.resolve(process.env.DATA_DIR || './server-data');
fs.mkdirSync(dataDir, { recursive: true });
const usersFile = path.join(dataDir, 'users.json');

const email = process.env.INIT_EMAIL || 'player@dream-e.local';
const password = process.env.INIT_PASSWORD || ('DreamE-' + crypto.randomBytes(6).toString('hex') + '!');
const users = fs.existsSync(usersFile) ? JSON.parse(fs.readFileSync(usersFile, 'utf8')) : [];

if (!users.some(u => u.email.toLowerCase() === email.toLowerCase())) {
  users.push({
    id: 'user_' + crypto.randomUUID(),
    email,
    displayName: 'Player',
    passwordHash: bcrypt.hashSync(password, 10),
    role: 'admin',
    createdAt: Date.now()
  });
  fs.writeFileSync(usersFile, JSON.stringify(users, null, 2));
  console.log('Created Dream-E account:', email, '/', password);
} else {
  console.log('Account already exists:', email);
}
"
```

### Step 5: Open Firewall Port & Start the Server

Open TCP port `8895` if `ufw` or a cloud firewall is active:

```bash
# Only if ufw is enabled:
sudo ufw allow 8895/tcp
```

Start the server (foreground test or `systemd` daemon):

```bash
node --env-file=.env server/standalone.cjs
```

Verify direct Public IP + Port connectivity:

```bash
PUBLIC_IP=$(curl -s https://api.ipify.org)
curl -s "http://${PUBLIC_IP}:8895/api/v2/health"
# Expected: {"status":"ok","timestamp":"...","userCount":1}
```

#### Production `systemd` Service Example (`/etc/systemd/system/dream-e.service`)

```ini
[Unit]
Description=Dream-E Interactive Story Server
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/dream-e
ExecStart=/usr/bin/node --env-file=/opt/dream-e/.env /opt/dream-e/server/standalone.cjs
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now dream-e
```

#### Optional HTTPS Reverse Proxy (Caddy)

If you have a domain pointing to your server IP, Caddy provides automatic Let's Encrypt TLS in 3 lines:

```caddyfile
dreame.example.com {
    reverse_proxy 127.0.0.1:8895
}
```

Or if your server is behind NAT without a public IP, you can expose port `8895` via Cloudflare Tunnel (`cloudflared tunnel --url http://127.0.0.1:8895`) or Tailscale Funnel.

---

## 4. Connecting the Android APK (`apk/Dream-E.apk`)

1. Download `apk/Dream-E.apk` from this repository onto your Android device (Android 8.0 / API 26 or newer) and install it.
2. Open **Dream-E**.
3. In the **Server Address** field on the Sign In screen, enter your server's direct address:
   - Direct Public IP + Port: `http://<YOUR_PUBLIC_IP>:8895` (or shorthand `<YOUR_PUBLIC_IP>:8895`)
   - Or HTTPS domain / tunnel: `https://dreame.example.com`
4. Tap **Test Connection** — wait for the green `Connected (XXms)` confirmation.
5. Sign in once with your email and password.
6. **What happens automatically from then on:**
   - **Once-Only Login:** Your session persists across app closes, reboots, and offline launches.
   - **Private App-Only Vault:** Every scene image, character portrait, 4-view style sheet, and 24 kHz MP3 voiceover is stored in app-private internal storage (`/data/data/ai.laion.dreame/files/vault/*.dme` with `.nomedia`), compressed and XOR-masked. Zero files ever appear in the Android Photo Gallery or standard file explorers.
   - **Exact-Screen Resume:** Closing or killing the app and reopening it drops you directly back into your active scene without re-logging in.
   - **Settings & Vault Management:** Open **AI Settings** inside the app to view/change the Server URL, inspect Vault cache size, or clear cached media.

---

## 5. Rebuilding the Android APK From Source (`android-app/`)

If you modify the React frontend (`src/`) or Android shell (`android-app/`), rebuild the APK with:

```bash
export JAVA_HOME=/path/to/jdk-17
export ANDROID_HOME=/path/to/android-sdk

# 1. Build web frontend and copy dist/ into android-app/app/src/main/assets/www/
./android-app/sync-www.sh

# 2. (Optional, first time) Generate your own signing keystore (kept local, gitignored)
keytool -genkeypair -v \
  -keystore android-app/app/dreame-release.keystore \
  -alias dreame \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -storepass YOUR_STORE_PASS -keypass YOUR_KEY_PASS \
  -dname "CN=Dream-E, O=SelfHosted"

# 3. Compile & sign release APK
cd android-app
DREAME_KEYSTORE_PASS=YOUR_STORE_PASS DREAME_KEY_PASS=YOUR_KEY_PASS \
  gradle assembleRelease --no-daemon

cp app/build/outputs/apk/release/app-release.apk ../apk/Dream-E.apk
```

---

## 6. Instructions for AI Agents Maintaining Dream-E

When acting as the host/storyteller/maintainer agent for a user's Dream-E deployment, follow these invariants:

1. **Hidden Anti-Cliché Dramaturgical Reasoning:**
   - Before outputting any scene continuation or dialogue, silently identify the predictable/cliché AI continuation, then reject it in favor of a psychologically nuanced, emotionally intelligent, dramaturgically grounded, non-cliché alternative. Never expose the internal reasoning block to the player.
2. **Photorealistic Visual Consistency & Style Sheets:**
   - Every character/entity receives a clean portrait + 4-view reference style sheet (front, 3/4, profile, full-body proportions) shown in the Reference Approval Overlay so the user can approve, upload their own, or request iterative edits.
   - Scene renders MUST attach the active character/location reference sheets (and optionally the immediately preceding scene frame for continuity) and enforce photorealistic 35mm cinematic lighting with polarized, non-generic character aesthetics.
3. **Unlimited Lazy Asset Loading:**
   - Never cap server asset recoveries per project; always load media lazily on demand via `ensureAssetBlobUrl` (which routes through the private Android `.dme` Vault when running in the APK) and keep `Cache-Control: private, no-store` on `/api/v2/assets/:id`.
4. **24 kHz MP3 Chunked TTS:**
   - Keep voice synthesis at 24 kHz mono MP3 (`libmp3lame`, ~96 kbps) split cleanly by sentence/speaker so playback starts rapidly and stays tiny in both server storage and the mobile Vault.
5. **Privacy Hygiene:**
   - Never commit `.env`, `server-data/`, `*.keystore`, API keys, tokens, passwords, or user story states to git. Always verify `git status` and `git diff --cached` before pushing.
