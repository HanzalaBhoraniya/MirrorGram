package com.mirrorgram.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder

class MainActivity : AppCompatActivity() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private lateinit var webView: WebView
    private lateinit var splashContainer: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var progressBar: ProgressBar
    private lateinit var retryButton: Button

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var lastBackPressMs: Long = 0L
    private var notificationPrompted: Boolean = false

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return@registerForActivityResult

        if (result.resultCode == Activity.RESULT_OK) {
            val data = result.data
            val uris = mutableListOf<Uri>()
            val clipData = data?.clipData
            if (clipData != null && clipData.itemCount > 0) {
                for (i in 0 until clipData.itemCount) {
                    clipData.getItemAt(i).uri?.let { uris.add(it) }
                }
            } else {
                data?.data?.let { uris.add(it) }
            }
            callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
        } else {
            callback.onReceiveValue(null)
        }
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        // Proceed regardless of user choice; local engine runs in-process
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Match Telegram Dark Mode system bars
        try {
            window.statusBarColor = Color.parseColor("#17212B")
            window.navigationBarColor = Color.parseColor("#17212B")
            WindowCompat.getInsetsController(window, window.decorView).apply {
                isAppearanceLightStatusBars = false
                isAppearanceLightNavigationBars = false
            }
        } catch (_: Throwable) {
            // Ignore system bar styling errors on custom OEM ROMs
        }

        buildLayout()
        configureWebView()
        setupBackHandler()
        startBackendAndLoad()
    }

    override fun onDestroy() {
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        scope.cancel()
        super.onDestroy()
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (notificationPrompted) return
        notificationPrompted = true
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted = ContextCompat.checkSelfPermission(
                    this,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) {
                    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
        } catch (_: Throwable) {
            // Ignore permission prompt errors
        }
    }

    private fun buildLayout() {
        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0E1621"))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0E1621"))
            visibility = View.INVISIBLE
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        splashContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0E1621"))
            setPadding(dp(32), dp(32), dp(32), dp(32))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        val titleView = TextView(this).apply {
            text = getString(R.string.app_name)
            setTextColor(Color.parseColor("#F5F5F5"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 24f)
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
        }

        statusText = TextView(this).apply {
            text = "Starting local MirrorGram engine..."
            setTextColor(Color.parseColor("#7F91A4"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, dp(22))
        }

        progressBar = ProgressBar(this).apply {
            indeterminateTintList = ColorStateList.valueOf(Color.parseColor("#3390EC"))
        }

        retryButton = Button(this).apply {
            text = "Retry Startup"
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#3390EC"))
            visibility = View.GONE
            setPadding(dp(20), dp(10), dp(20), dp(10))
            setOnClickListener {
                MirrorGramService.clearStartupError()
                if (MirrorGramService.hasNodeExited()) {
                    // nodejs-mobile can only be initialized once per OS process; restart process cleanly
                    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
                    if (launchIntent != null) {
                        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                        startActivity(launchIntent)
                    }
                    finishAffinity()
                    Runtime.getRuntime().exit(0)
                    return@setOnClickListener
                }
                visibility = View.GONE
                progressBar.visibility = View.VISIBLE
                statusText.text = "Retrying local MirrorGram engine..."
                startBackendAndLoad()
            }
        }

        splashContainer.addView(titleView)
        splashContainer.addView(statusText)
        splashContainer.addView(progressBar)
        splashContainer.addView(retryButton)

        root.addView(webView)
        root.addView(splashContainer)
        setContentView(root)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = false
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: ""
                val host = uri.host?.lowercase() ?: ""
                if ((scheme == "http" || scheme == "https") && (host == "127.0.0.1" || host == "localhost")) {
                    return false
                }
                if (scheme == "http" || scheme == "https" || scheme == "upi" || scheme == "tg") {
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                        true
                    } catch (_: Exception) {
                        true
                    }
                }
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (webView.visibility != View.VISIBLE) {
                    webView.visibility = View.VISIBLE
                    splashContainer.visibility = View.GONE
                    requestNotificationPermissionIfNeeded()
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback

                val acceptTypes = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    if (!acceptTypes.isNullOrEmpty() && acceptTypes.all { it.contains("/") }) {
                        putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                    }
                }
                return try {
                    fileChooserLauncher.launch(Intent.createChooser(intent, "Select file"))
                    true
                } catch (err: Exception) {
                    filePathCallback = null
                    Toast.makeText(
                        this@MainActivity,
                        "Unable to open file picker: ${err.message}",
                        Toast.LENGTH_LONG
                    ).show()
                    false
                }
            }
        }

        webView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            downloadLocalFileToDownloads(url, contentDisposition, mimeType)
        }
    }

    private fun setupBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                    return
                }
                val now = System.currentTimeMillis()
                if (now - lastBackPressMs < 2000L) {
                    moveTaskToBack(true)
                } else {
                    lastBackPressMs = now
                    Toast.makeText(
                        this@MainActivity,
                        "Press back again to minimize MirrorGram",
                        Toast.LENGTH_SHORT
                    ).show()
                }
            }
        })
    }

    private fun startBackendAndLoad() {
        try {
            MirrorGramService.ensureNodeRunning(applicationContext)
        } catch (err: Throwable) {
            Log.e("MirrorGramActivity", "Direct engine start failed", err)
        }

        val serviceIntent = Intent(this, MirrorGramService::class.java)
        try {
            ContextCompat.startForegroundService(this, serviceIntent)
        } catch (err: Throwable) {
            Log.w("MirrorGramActivity", "Foreground service launch fallback: ${err.message}")
            try {
                startService(serviceIntent)
            } catch (_: Throwable) {
                // In-process engine is already running via ensureNodeRunning
            }
        }

        scope.launch {
            val readyPort = waitForLocalServer()
            if (readyPort != null) {
                statusText.text = "Loading workspace..."
                val encodedToken = URLEncoder.encode(MirrorGramService.apiToken, "UTF-8")
                webView.loadUrl("http://127.0.0.1:$readyPort/auth/login?token=$encodedToken")
            } else {
                progressBar.visibility = View.GONE
                retryButton.visibility = View.VISIBLE
                statusText.text = MirrorGramService.startupError
                    ?: "Local MirrorGram server took too long to start."
            }
        }
    }

    private suspend fun waitForLocalServer(): Int? = withContext(Dispatchers.IO) {
        val deadline = System.currentTimeMillis() + 45_000L
        while (System.currentTimeMillis() < deadline) {
            val err = MirrorGramService.startupError
            if (err != null) return@withContext null

            val port = MirrorGramService.readPortIfAvailable(applicationContext)
            if (port > 0) {
                try {
                    val conn = (URL("http://127.0.0.1:$port/api/snapshot").openConnection() as HttpURLConnection).apply {
                        connectTimeout = 1000
                        readTimeout = 1500
                        requestMethod = "GET"
                        setRequestProperty("Authorization", "Bearer ${MirrorGramService.apiToken}")
                    }
                    val code = conn.responseCode
                    conn.disconnect()
                    if (code in 200..399) {
                        return@withContext port
                    }
                } catch (_: Exception) {
                    // Server still warming up
                }
            }
            delay(250)
        }
        null
    }

    private fun parseDataUriBytes(dataUrl: String): Pair<ByteArray, String>? {
        if (!dataUrl.startsWith("data:")) return null
        val commaIdx = dataUrl.indexOf(',')
        if (commaIdx == -1) return null
        val header = dataUrl.substring(5, commaIdx)
        val payload = dataUrl.substring(commaIdx + 1)
        val isBase64 = header.contains(";base64", ignoreCase = true)
        val mime = header.substringBefore(';').ifBlank { "image/svg+xml" }
        val bytes = if (isBase64) {
            Base64.decode(payload, Base64.DEFAULT)
        } else {
            URLDecoder.decode(payload, "UTF-8").toByteArray(Charsets.UTF_8)
        }
        return Pair(bytes, mime)
    }

    private fun writeStreamToDownloads(input: InputStream, fileName: String, mimeType: String): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(
                    MediaStore.Downloads.RELATIVE_PATH,
                    "${Environment.DIRECTORY_DOWNLOADS}/MirrorGram"
                )
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("Failed to create Downloads entry")
            resolver.openOutputStream(uri)?.use { out ->
                input.copyTo(out)
            }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
            return "Downloads/MirrorGram/$fileName"
        }

        return try {
            @Suppress("DEPRECATION")
            val publicDir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                "MirrorGram"
            )
            publicDir.mkdirs()
            val outFile = File(publicDir, fileName)
            FileOutputStream(outFile).use { out ->
                input.copyTo(out)
            }
            outFile.absolutePath
        } catch (_: Exception) {
            val appDownloads = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir, "MirrorGram")
            appDownloads.mkdirs()
            val fallbackFile = File(appDownloads, fileName)
            FileOutputStream(fallbackFile).use { out ->
                input.copyTo(out)
            }
            fallbackFile.absolutePath
        }
    }

    private fun downloadLocalFileToDownloads(
        url: String,
        contentDisposition: String?,
        mimeType: String?
    ) {
        val dataParsed = parseDataUriBytes(url)
        val defaultMime = dataParsed?.second ?: mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        val guessedName = if (dataParsed != null && defaultMime.contains("svg")) {
            "latens0x-upi-qr.svg"
        } else {
            URLUtil.guessFileName(url, contentDisposition, defaultMime)
                .ifBlank { "mirrorgram_export_${System.currentTimeMillis()}" }
        }

        Toast.makeText(this, "Downloading $guessedName...", Toast.LENGTH_SHORT).show()

        scope.launch {
            val savedPath = withContext(Dispatchers.IO) {
                try {
                    if (dataParsed != null) {
                        ByteArrayInputStream(dataParsed.first).use { input ->
                            writeStreamToDownloads(input, guessedName, defaultMime)
                        }
                    } else {
                        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                            connectTimeout = 5000
                            readTimeout = 60_000
                            requestMethod = "GET"
                            setRequestProperty("Authorization", "Bearer ${MirrorGramService.apiToken}")
                        }
                        conn.inputStream.use { input ->
                            writeStreamToDownloads(input, guessedName, defaultMime)
                        }
                    }
                } catch (_: Exception) {
                    null
                }
            }

            if (savedPath != null) {
                Toast.makeText(
                    this@MainActivity,
                    "Saved to $savedPath",
                    Toast.LENGTH_LONG
                ).show()
            } else {
                Toast.makeText(
                    this@MainActivity,
                    "Could not save $guessedName to Downloads.",
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }
}
