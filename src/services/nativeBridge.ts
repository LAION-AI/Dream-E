/**
 * =============================================================================
 * NATIVE ANDROID BRIDGE & PRIVATE VAULT CLIENT
 * =============================================================================
 *
 * Bridges Dream-E's web/React UI with the native Android APK shell (`DreamENative`).
 * Works identically on both Android APK and standard web browsers (with graceful
 * localStorage/IndexedDB fallbacks when `window.DreamENative` is absent).
 *
 * Capabilities inside the Android APK:
 *   - Configurable backend server URL (`http://<PUBLIC_IP>:<PORT>` or `https://...`)
 *   - Persistent once-only login (tokens stored in app-private Android storage)
 *   - Stateful route resume (reopening the app lands on the exact same screen!)
 *   - Private compressed/opaque `.dme` local Vault inside Android app-private
 *     storage (`filesDir/vault/` + `.nomedia`) — invisible to Android Photo
 *     Gallery and casual file explorers, streamed directly via WebView
 *     `shouldInterceptRequest` at `https://appassets.androidplatform.net/__vault__/<id>`.
 *
 * =============================================================================
 */

import type { AuthUser } from '@stores/useAuthStore';

export interface NativeBridgeInterface {
  isNative(): boolean;
  getServerUrl(): string;
  setServerUrl(url: string): void;
  saveAuth(json: string): void;
  loadAuth(): string;
  clearAuth(): void;
  saveLastRoute(route: string): void;
  getLastRoute(): string;
  vaultHas(assetId: string): boolean;
  vaultPut(assetId: string, base64Data: string, mimeType: string): boolean;
  vaultGetBase64(assetId: string): string;
  vaultDelete(assetId: string): boolean;
  vaultStats(): string;
  vaultClear(): boolean;
}

declare global {
  interface Window {
    DreamENative?: NativeBridgeInterface;
  }
}

const SERVER_URL_STORAGE_KEY = 'dreame_server_url_v1';
const AUTH_STORAGE_KEY = 'dreame_native_auth_v1';
const LAST_ROUTE_STORAGE_KEY = 'dreame_last_route_v1';

export const VAULT_URL_PREFIX = 'https://appassets.androidplatform.net/__vault__/';

export interface PersistedAuthPayload {
  user: AuthUser;
  accessToken: string;
  refreshToken?: string;
}

export function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.DreamENative && typeof window.DreamENative.isNative === 'function') {
      return !!window.DreamENative.isNative();
    }
    return window.location.hostname === 'appassets.androidplatform.net';
  } catch {
    return false;
  }
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let url = trimmed;
  if (!/^https?:\/\//i.test(url)) {
    // Allow shorthand like "203.0.113.10:8895" or "myserver.com:8895"
    url = `http://${url}`;
  }
  return url.replace(/\/+$/, '');
}

export function getServerUrl(): string {
  try {
    const nativeUrl = window.DreamENative?.getServerUrl?.();
    if (nativeUrl && nativeUrl.trim()) return normalizeServerUrl(nativeUrl);
  } catch {}
  try {
    const ls = localStorage.getItem(SERVER_URL_STORAGE_KEY);
    if (ls && ls.trim()) return normalizeServerUrl(ls);
  } catch {}
  return '';
}

export function setServerUrl(url: string): string {
  const normalized = normalizeServerUrl(url);
  try {
    if (normalized) localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
    else localStorage.removeItem(SERVER_URL_STORAGE_KEY);
  } catch {}
  try {
    window.DreamENative?.setServerUrl?.(normalized);
  } catch {}
  return normalized;
}

/**
 * Resolve a relative API path (`/api/v2/...` or `/api/music/...`) against the
 * configured remote server URL when running inside the Android APK (or when a
 * custom server URL is set). On a normal hosted web origin with no override,
 * returns the original relative path unchanged.
 */
export function resolveApiUrl(path: string): string {
  if (!path) return path;
  if (/^https?:\/\//i.test(path)) return path;
  const server = getServerUrl();
  if (server && (isNativeApp() || path.startsWith('/api/'))) {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    return `${server}${cleanPath}`;
  }
  return path;
}

export function saveNativeAuth(payload: PersistedAuthPayload): void {
  const json = JSON.stringify(payload);
  try {
    localStorage.setItem(AUTH_STORAGE_KEY, json);
  } catch {}
  try {
    window.DreamENative?.saveAuth?.(json);
  } catch {}
}

export function loadNativeAuth(): PersistedAuthPayload | null {
  let raw = '';
  try {
    raw = window.DreamENative?.loadAuth?.() || '';
  } catch {}
  if (!raw) {
    try {
      raw = localStorage.getItem(AUTH_STORAGE_KEY) || '';
    } catch {}
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.user && parsed.accessToken) return parsed;
  } catch {}
  return null;
}

export function clearNativeAuth(): void {
  try {
    localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {}
  try {
    window.DreamENative?.clearAuth?.();
  } catch {}
}

export function saveLastRoute(route: string): void {
  if (!route || route.startsWith('/login') || route.startsWith('/register')) return;
  try {
    localStorage.setItem(LAST_ROUTE_STORAGE_KEY, route);
  } catch {}
  try {
    window.DreamENative?.saveLastRoute?.(route);
  } catch {}
}

export function getLastRoute(): string | null {
  try {
    const r = window.DreamENative?.getLastRoute?.();
    if (r && r.startsWith('/') && !r.startsWith('/login')) return r;
  } catch {}
  try {
    const r = localStorage.getItem(LAST_ROUTE_STORAGE_KEY);
    if (r && r.startsWith('/') && !r.startsWith('/login')) return r;
  } catch {}
  return null;
}

export function clearLastRoute(): void {
  try {
    localStorage.removeItem(LAST_ROUTE_STORAGE_KEY);
  } catch {}
  try {
    window.DreamENative?.saveLastRoute?.('');
  } catch {}
}

// =============================================================================
// PRIVATE ANDROID VAULT (App-Private Compressed Opaque `.dme` Storage)
// =============================================================================

export function isVaultUrl(url?: string): boolean {
  return !!url && url.startsWith(VAULT_URL_PREFIX);
}

export function vaultAssetIdFromUrl(url: string): string {
  return decodeURIComponent(url.slice(VAULT_URL_PREFIX.length));
}

export function vaultUrl(assetId: string): string {
  return `${VAULT_URL_PREFIX}${encodeURIComponent(assetId)}`;
}

export function vaultHas(assetId: string): boolean {
  if (!isNativeApp()) return false;
  try {
    return !!window.DreamENative?.vaultHas?.(assetId);
  } catch {
    return false;
  }
}

export async function vaultPutBlob(assetId: string, blob: Blob): Promise<boolean> {
  if (!isNativeApp() || !window.DreamENative?.vaultPut) return false;
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(String(reader.result || ''));
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return false;
    const rawB64 = dataUrl.slice(comma + 1);
    const mime = blob.type || 'application/octet-stream';
    return !!window.DreamENative.vaultPut(assetId, rawB64, mime);
  } catch (err) {
    console.warn(`[NativeVault] vaultPutBlob failed for ${assetId}:`, err);
    return false;
  }
}

export function vaultGetDataUrl(assetId: string): string | null {
  if (!isNativeApp() || !window.DreamENative?.vaultGetBase64) return null;
  try {
    const res = window.DreamENative.vaultGetBase64(assetId);
    if (res && res.startsWith('data:')) return res;
  } catch (err) {
    console.warn(`[NativeVault] vaultGetDataUrl failed for ${assetId}:`, err);
  }
  return null;
}

export function vaultStats(): { count: number; totalBytes: number } | null {
  if (!isNativeApp() || !window.DreamENative?.vaultStats) return null;
  try {
    const raw = window.DreamENative.vaultStats();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return {
      count: Number(parsed.count || 0),
      totalBytes: Number(parsed.totalBytes || 0),
    };
  } catch {
    return null;
  }
}

export function vaultClear(): boolean {
  if (!isNativeApp() || !window.DreamENative?.vaultClear) return false;
  try {
    return !!window.DreamENative.vaultClear();
  } catch {
    return false;
  }
}

export async function testServerConnection(
  serverUrl: string
): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const normalized = normalizeServerUrl(serverUrl);
  const target = normalized ? `${normalized}/api/v2/health` : '/api/v2/health';
  const start = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(target, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      return { ok: false, latencyMs, message: `Server responded HTTP ${res.status}` };
    }
    const data = await res.json().catch(() => ({}));
    if (data.status === 'ok') {
      return { ok: true, latencyMs, message: `Connected (${latencyMs}ms)` };
    }
    return { ok: false, latencyMs, message: 'Unexpected health response' };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: err instanceof Error ? err.message : 'Server unreachable',
    };
  }
}
