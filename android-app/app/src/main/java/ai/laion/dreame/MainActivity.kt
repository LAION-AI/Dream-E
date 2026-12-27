package ai.laion.dreame

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

class MainActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "DreamEActivity"
        private const val APP_HOST = "appassets.androidplatform.net"
        private const val APP_ORIGIN = "https://$APP_HOST"
        private const val VAULT_PREFIX = "/__vault__/"
    }

    private lateinit var webView: WebView
    private lateinit var vault: DreamEVault
    private lateinit var bridge: DreamENativeBridge

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingAudioPermissionRequest: PermissionRequest? = null

    private val filePickerLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = fileChooserCallback
            fileChooserCallback = null
            if (cb == null) return@registerForActivityResult

            if (result.resultCode == RESULT_OK && result.data != null) {
                val data = result.data!!
                val uris = mutableListOf<Uri>()
                data.clipData?.let { clip ->
                    for (i in 0 until clip.itemCount) {
                        clip.getItemAt(i).uri?.let { uris.add(it) }
                    }
                }
                if (uris.isEmpty()) {
                    data.data?.let { uris.add(it) }
                }
                cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
            } else {
                cb.onReceiveValue(null)
            }
        }

    private val audioPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val req = pendingAudioPermissionRequest
            pendingAudioPermissionRequest = null
            if (req != null) {
                if (granted) {
                    req.grant(req.resources)
                } else {
                    req.deny()
                }
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Sleek dark system bars matching Dream-E's nocturnal theme (#0D0F14)
        WindowCompat.setDecorFitsSystemWindows(window, true)
        window.statusBarColor = Color.parseColor("#0D0F14")
        window.navigationBarColor = Color.parseColor("#0D0F14")
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        vault = DreamEVault(applicationContext)
        bridge = DreamENativeBridge(applicationContext, vault)

        WebView.setWebContentsDebuggingEnabled(true)

        webView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0D0F14"))
            overScrollMode = WebView.OVER_SCROLL_NEVER
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            // Crucial: allow https://appassets.androidplatform.net to connect to
            // self-hosted http://<PUBLIC_IP>:<PORT> Dream-E servers directly!
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            allowFileAccess = false
            allowContentAccess = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString DreamEAndroid/1.0"
        }

        webView.addJavascriptInterface(bridge, "DreamENative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val uri = request?.url ?: return null
                if (uri.host != APP_HOST) return null

                val path = uri.path ?: "/"

                // 1) Serve private app-only compressed Vault assets (`/__vault__/<assetId>`)
                if (path.startsWith(VAULT_PREFIX)) {
                    val encodedId = path.removePrefix(VAULT_PREFIX)
                    val assetId = try {
                        URLDecoder.decode(encodedId, StandardCharsets.UTF_8.name())
                    } catch (_: Throwable) {
                        encodedId
                    }
                    return serveVaultAsset(assetId, request.requestHeaders)
                }

                // 2) Serve bundled Dream-E SPA files from `assets/www/` with SPA fallback
                return serveBundledAsset(path)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                if (uri.host == APP_HOST) return false
                // Open external documentation/links in Android's browser
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    true
                } catch (_: Throwable) {
                    false
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(cm: ConsoleMessage?): Boolean {
                if (cm != null) {
                    Log.d("DreamEWeb", "[${cm.messageLevel()}] ${cm.message()} (${cm.sourceId()}:${cm.lineNumber()})")
                }
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val needsAudio = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                if (needsAudio) {
                    val granted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.RECORD_AUDIO
                    ) == PackageManager.PERMISSION_GRANTED
                    if (granted) {
                        runOnUiThread { request.grant(request.resources) }
                    } else {
                        pendingAudioPermissionRequest = request
                        audioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                    }
                } else {
                    runOnUiThread { request.grant(request.resources) }
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                return try {
                    val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    filePickerLauncher.launch(intent)
                    true
                } catch (t: Throwable) {
                    Log.w(TAG, "File chooser failed", t)
                    fileChooserCallback = null
                    false
                }
            }
        }

        setContentView(webView)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    // Keep session warm in background instead of destroying Activity state
                    moveTaskToBack(true)
                }
            }
        })

        // Instant stateful cold-launch resume: if user is logged in and has a saved route,
        // open directly onto that exact screen without flashing the home screen!
        val hasAuth = bridge.loadAuth().isNotBlank()
        val lastRoute = bridge.getLastRoute()
        val initialUrl = if (hasAuth && lastRoute.startsWith("/") && !lastRoute.startsWith("/login")) {
            "$APP_ORIGIN$lastRoute"
        } else {
            "$APP_ORIGIN/"
        }
        Log.i(TAG, "Launching Dream-E at $initialUrl (hasAuth=$hasAuth)")
        webView.loadUrl(initialUrl)
    }

    private fun serveVaultAsset(
        assetId: String,
        requestHeaders: Map<String, String>?
    ): WebResourceResponse {
        val entry = vault.read(assetId)
            ?: return WebResourceResponse(
                "text/plain",
                "UTF-8",
                404,
                "Not Found",
                mapOf("Access-Control-Allow-Origin" to "*"),
                ByteArrayInputStream(ByteArray(0))
            )

        val total = entry.bytes.size
        val rangeHeader = requestHeaders?.entries
            ?.firstOrNull { it.key.equals("Range", ignoreCase = true) }
            ?.value

        // Support HTTP Range requests (`206 Partial Content`) so Chromium's <audio>
        // element plays and seeks 24 kHz MP3 TTS narration cleanly from the private Vault!
        if (!rangeHeader.isNullOrBlank() && rangeHeader.startsWith("bytes=")) {
            val spec = rangeHeader.removePrefix("bytes=").substringBefore(',').trim()
            val parts = spec.split('-')
            val start = parts.getOrNull(0)?.toIntOrNull()?.coerceIn(0, (total - 1).coerceAtLeast(0)) ?: 0
            val end = parts.getOrNull(1)?.toIntOrNull()?.coerceIn(start, (total - 1).coerceAtLeast(0))
                ?: (total - 1).coerceAtLeast(0)
            val length = (end - start + 1).coerceAtLeast(0)
            val slice = if (length > 0) entry.bytes.copyOfRange(start, end + 1) else ByteArray(0)

            val headers = mapOf(
                "Content-Type" to entry.mimeType,
                "Accept-Ranges" to "bytes",
                "Content-Range" to "bytes $start-$end/$total",
                "Content-Length" to length.toString(),
                "Cache-Control" to "private, max-age=31536000, immutable",
                "Access-Control-Allow-Origin" to "*"
            )
            return WebResourceResponse(
                entry.mimeType,
                null,
                206,
                "Partial Content",
                headers,
                ByteArrayInputStream(slice)
            )
        }

        val headers = mapOf(
            "Content-Type" to entry.mimeType,
            "Accept-Ranges" to "bytes",
            "Content-Length" to total.toString(),
            "Cache-Control" to "private, max-age=31536000, immutable",
            "Access-Control-Allow-Origin" to "*"
        )
        return WebResourceResponse(
            entry.mimeType,
            null,
            200,
            "OK",
            headers,
            ByteArrayInputStream(entry.bytes)
        )
    }

    private fun serveBundledAsset(rawPath: String): WebResourceResponse {
        val clean = rawPath.removePrefix("/").ifBlank { "index.html" }
        // Try exact static asset inside `assets/www/`
        val assetStream: InputStream? = try {
            assets.open("www/$clean")
        } catch (_: Throwable) {
            null
        }

        if (assetStream != null) {
            val mime = guessMimeType(clean)
            val encoding = if (mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") || mime.contains("svg")) {
                "UTF-8"
            } else {
                null
            }
            return WebResourceResponse(mime, encoding, 200, "OK", mapOf("Cache-Control" to "no-cache"), assetStream)
        }

        // SPA fallback: return `assets/www/index.html` for React Router paths
        // (`/play/...`, `/edit/...`, `/login`, `/dashboard`, etc.)
        return try {
            val indexStream = assets.open("www/index.html")
            WebResourceResponse(
                "text/html",
                "UTF-8",
                200,
                "OK",
                mapOf("Cache-Control" to "no-cache"),
                indexStream
            )
        } catch (t: Throwable) {
            Log.e(TAG, "Missing assets/www/index.html", t)
            WebResourceResponse(
                "text/plain",
                "UTF-8",
                500,
                "Internal Server Error",
                emptyMap(),
                ByteArrayInputStream("Missing bundled web assets".toByteArray(StandardCharsets.UTF_8))
            )
        }
    }

    private fun guessMimeType(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".html") -> "text/html"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".gif") -> "image/gif"
            lower.endsWith(".ico") -> "image/x-icon"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".woff") -> "font/woff"
            lower.endsWith(".ttf") -> "font/ttf"
            lower.endsWith(".mp3") -> "audio/mpeg"
            lower.endsWith(".wav") -> "audio/wav"
            lower.endsWith(".ogg") -> "audio/ogg"
            lower.endsWith(".wasm") -> "application/wasm"
            else -> "application/octet-stream"
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
    }

    override fun onPause() {
        super.onPause()
        webView.onPause()
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }
}
