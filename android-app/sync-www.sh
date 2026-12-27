#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_WWW="$ROOT_DIR/android-app/app/src/main/assets/www"

echo "[Dream-E Android] Building web frontend..."
cd "$ROOT_DIR"
npm run build

echo "[Dream-E Android] Syncing dist/ -> $APP_WWW"
rm -rf "$APP_WWW"
mkdir -p "$APP_WWW"
cp -r "$ROOT_DIR/dist/." "$APP_WWW/"

# Exclude huge optional api-docs.html from mobile APK bundle
rm -f "$APP_WWW/api-docs.html"

echo "[Dream-E Android] Synced $(find "$APP_WWW" -type f | wc -l) files ($(du -sh "$APP_WWW" | cut -f1))."
