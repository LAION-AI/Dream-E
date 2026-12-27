package ai.laion.dreame

import android.content.Context
import android.webkit.JavascriptInterface

/**
 * JavaScript bridge exposed to the bundled Dream-E WebView as `window.DreamENative`.
 * Persists server address, auth session, and exact last route synchronously in
 * Android app-private SharedPreferences so closing/killing the app never logs
 * the user out and always resumes the exact same screen.
 */
class DreamENativeBridge(
    context: Context,
    private val vault: DreamEVault
) {
    companion object {
        private const val PREFS_NAME = "dreame_native_state_v1"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_AUTH_JSON = "auth_json"
        private const val KEY_LAST_ROUTE = "last_route"
    }

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @JavascriptInterface
    fun isNative(): Boolean = true

    @JavascriptInterface
    fun getServerUrl(): String = prefs.getString(KEY_SERVER_URL, "") ?: ""

    @JavascriptInterface
    fun setServerUrl(url: String) {
        prefs.edit().putString(KEY_SERVER_URL, url.trim()).commit()
    }

    @JavascriptInterface
    fun saveAuth(json: String) {
        prefs.edit().putString(KEY_AUTH_JSON, json).commit()
    }

    @JavascriptInterface
    fun loadAuth(): String = prefs.getString(KEY_AUTH_JSON, "") ?: ""

    @JavascriptInterface
    fun clearAuth() {
        prefs.edit().remove(KEY_AUTH_JSON).commit()
    }

    @JavascriptInterface
    fun saveLastRoute(route: String) {
        if (route.isBlank()) {
            prefs.edit().remove(KEY_LAST_ROUTE).commit()
        } else {
            prefs.edit().putString(KEY_LAST_ROUTE, route).commit()
        }
    }

    @JavascriptInterface
    fun getLastRoute(): String = prefs.getString(KEY_LAST_ROUTE, "") ?: ""

    @JavascriptInterface
    fun vaultHas(assetId: String): Boolean = vault.has(assetId)

    @JavascriptInterface
    fun vaultPut(assetId: String, base64Data: String, mimeType: String): Boolean =
        vault.putBase64(assetId, base64Data, mimeType)

    @JavascriptInterface
    fun vaultGetBase64(assetId: String): String = vault.getDataUrl(assetId)

    @JavascriptInterface
    fun vaultDelete(assetId: String): Boolean = vault.delete(assetId)

    @JavascriptInterface
    fun vaultStats(): String {
        val s = vault.stats()
        return """{"count":${s.count},"totalBytes":${s.totalBytes}}"""
    }

    @JavascriptInterface
    fun vaultClear(): Boolean = vault.clear()
}
