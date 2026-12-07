package com.mirrorgram.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.AssetManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

class MirrorGramService : Service() {

    companion object {
        private const val TAG = "MirrorGramService"
        private const val CHANNEL_ID = "mirrorgram_engine"
        private const val NOTIFICATION_ID = 1042
        private const val NODE_THREAD_STACK_BYTES = 8L * 1024L * 1024L
        private const val WAKELOCK_TIMEOUT_MS = 30L * 60L * 1000L

        private val nodeStarted = AtomicBoolean(false)
        private val nodeExited = AtomicBoolean(false)

        @Volatile
        var serverPort: Int = 0
            private set

        @Volatile
        var apiToken: String = generateSecureToken()
            private set

        @Volatile
        var startupError: String? = null
            private set

        private fun generateSecureToken(): String {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            val sb = StringBuilder(64)
            for (b in bytes) {
                sb.append(String.format("%02x", b))
            }
            return sb.toString()
        }

        @JvmStatic
        fun clearStartupError() {
            startupError = null
        }

        @JvmStatic
        fun hasNodeExited(): Boolean = nodeExited.get()

        @JvmStatic
        fun readPortIfAvailable(context: Context): Int {
            if (serverPort > 0) return serverPort
            val portFile = File(context.applicationContext.filesDir, "mirrorgram-port.txt")
            if (portFile.exists()) {
                try {
                    val parsed = portFile.readText().trim().toIntOrNull()
                    if (parsed != null && parsed > 0) {
                        serverPort = parsed
                        return parsed
                    }
                } catch (_: Exception) {
                    // ignore partial read
                }
            }
            return 0
        }

        @JvmStatic
        fun ensureNodeRunning(context: Context) {
            val appContext = context.applicationContext
            if (!nodeStarted.compareAndSet(false, true)) {
                return
            }

            startupError = null
            serverPort = 0
            val portFile = File(appContext.filesDir, "mirrorgram-port.txt")
            if (portFile.exists()) {
                portFile.delete()
            }

            val runnable = Runnable {
                try {
                    val projectDir = File(appContext.filesDir, "nodejs-project")
                    val dataDir = File(appContext.filesDir, "TelegramBackup")
                    if (!dataDir.exists()) {
                        dataDir.mkdirs()
                    }

                    syncAssetsIfNeeded(appContext.assets, projectDir)

                    val serverScript = File(projectDir, "server.cjs")
                    val distDir = File(projectDir, "dist")
                    val wasmFile = File(projectDir, "sql-wasm.wasm")

                    if (!serverScript.exists()) {
                        throw IllegalStateException("Missing bundled server at ${serverScript.absolutePath}")
                    }

                    val envVars = arrayOf(
                        "NODE_ENV=production",
                        "HOST=127.0.0.1",
                        "PORT=0",
                        "MIRRORGRAM_PORT=0",
                        "MIRRORGRAM_PORT_FILE=${portFile.absolutePath}",
                        "MIRRORGRAM_API_TOKEN=$apiToken",
                        "MIRRORGRAM_USE_SQLJS=1",
                        "MIRRORGRAM_ANDROID=1",
                        "TELEGRAM_STUDIO_DATA_DIR=${dataDir.absolutePath}",
                        "TELEGRAM_STUDIO_DIST_DIR=${distDir.absolutePath}",
                        "MIRRORGRAM_SQL_WASM_PATH=${wasmFile.absolutePath}",
                        "HOME=${appContext.filesDir.absolutePath}",
                        "PWD=${projectDir.absolutePath}",
                        "TMPDIR=${appContext.cacheDir.absolutePath}"
                    )

                    Log.i(TAG, "Starting embedded MirrorGram server on 127.0.0.1 (dynamic port)")
                    val exitCode = NodeBridge.startNodeWithArguments(
                        arrayOf("node", serverScript.absolutePath),
                        envVars
                    )
                    nodeExited.set(true)
                    Log.w(TAG, "Embedded Node.js exited with code $exitCode")
                    if (exitCode != 0) {
                        startupError = "Local engine exited unexpectedly (code $exitCode)."
                    }
                } catch (err: Throwable) {
                    Log.e(TAG, "Failed to start embedded MirrorGram server", err)
                    startupError = err.message ?: "Failed to start local MirrorGram engine."
                } finally {
                    nodeStarted.set(false)
                }
            }

            val nodeThread = Thread(null, runnable, "MirrorGram-Node", NODE_THREAD_STACK_BYTES)
            nodeThread.isDaemon = true
            nodeThread.start()
        }

        private fun syncAssetsIfNeeded(assetManager: AssetManager, targetDir: File) {
            val assetVersion = try {
                assetManager.open("nodejs-project/bundle-version.txt").bufferedReader().use { it.readText().trim() }
            } catch (_: Exception) {
                "v1"
            }

            val installedVersionFile = File(targetDir, "bundle-version.txt")
            val installedVersion = if (installedVersionFile.exists()) {
                try {
                    installedVersionFile.readText().trim()
                } catch (_: Exception) {
                    ""
                }
            } else {
                ""
            }

            val serverScript = File(targetDir, "server.cjs")
            if (installedVersion == assetVersion && serverScript.exists()) {
                return
            }

            Log.i(TAG, "Extracting MirrorGram bundle ($assetVersion)...")
            if (targetDir.exists()) {
                targetDir.deleteRecursively()
            }
            targetDir.mkdirs()
            copyAssetFolder(assetManager, "nodejs-project", targetDir)
            // Write bundle-version.txt last as an atomic completion marker
            installedVersionFile.writeText(assetVersion)
        }

        private fun copyAssetFolder(assetManager: AssetManager, assetPath: String, destDir: File) {
            if (assetPath == "nodejs-project/bundle-version.txt") {
                return
            }
            val entries = assetManager.list(assetPath) ?: return
            if (entries.isEmpty()) {
                try {
                    destDir.parentFile?.mkdirs()
                    assetManager.open(assetPath).use { input ->
                        FileOutputStream(destDir).use { output ->
                            input.copyTo(output)
                        }
                    }
                } catch (_: FileNotFoundException) {
                    // Empty asset directory
                    destDir.mkdirs()
                }
                return
            }

            if (!destDir.exists()) {
                destDir.mkdirs()
            }
            for (entry in entries) {
                if (assetPath == "nodejs-project" && entry == "bundle-version.txt") {
                    continue
                }
                val childAssetPath = "$assetPath/$entry"
                val childDest = File(destDir, entry)
                copyAssetFolder(assetManager, childAssetPath, childDest)
            }
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        promoteToForegroundSafely()
        acquireWakeLock()
        ensureNodeRunning(applicationContext)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        promoteToForegroundSafely()
        ensureNodeRunning(applicationContext)
        return START_STICKY
    }

    override fun onDestroy() {
        releaseWakeLock()
        super.onDestroy()
    }

    private fun promoteToForegroundSafely() {
        try {
            createNotificationChannel()
            val notification = buildNotification()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (err: Throwable) {
            Log.w(TAG, "Foreground service promotion skipped: ${err.message}")
        }
    }

    private fun acquireWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "MirrorGram::LocalEngineWakeLock"
            ).apply {
                setReferenceCounted(false)
                acquire(WAKELOCK_TIMEOUT_MS)
            }
        } catch (err: Throwable) {
            Log.w(TAG, "Unable to acquire wake lock: ${err.message}")
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Throwable) {
            // ignore
        }
        wakeLock = null
    }

    private fun createNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.service_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(getString(R.string.service_notification_title))
            .setContentText(getString(R.string.service_notification_text))
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }
}
