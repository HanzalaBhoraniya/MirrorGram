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
import java.io.FileOutputStream
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicBoolean

class MirrorGramService : Service() {

    companion object {
        private const val TAG = "MirrorGramService"
        private const val CHANNEL_ID = "mirrorgram_engine"
        private const val NOTIFICATION_ID = 1042

        private val nodeStarted = AtomicBoolean(false)

        @Volatile
        var serverPort: Int = 0
            private set

        @Volatile
        var startupError: String? = null
            private set
    }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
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

        acquireWakeLock()
        ensureNodeRunning()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureNodeRunning()
        return START_STICKY
    }

    override fun onDestroy() {
        releaseWakeLock()
        super.onDestroy()
    }

    private fun acquireWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "MirrorGram::LocalEngineWakeLock"
            ).apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (err: Exception) {
            Log.w(TAG, "Unable to acquire wake lock: ${err.message}")
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Exception) {
            // ignore
        }
        wakeLock = null
    }

    private fun ensureNodeRunning() {
        if (!nodeStarted.compareAndSet(false, true)) {
            return
        }

        startupError = null
        val port = findFreeLocalPort()
        serverPort = port

        val nodeThread = Thread({
            try {
                val projectDir = File(filesDir, "nodejs-project")
                val dataDir = File(filesDir, "TelegramBackup")
                if (!dataDir.exists()) {
                    dataDir.mkdirs()
                }

                syncAssetsIfNeeded(projectDir)

                val serverScript = File(projectDir, "server.cjs")
                val distDir = File(projectDir, "dist")
                val wasmFile = File(projectDir, "sql-wasm.wasm")

                if (!serverScript.exists()) {
                    throw IllegalStateException("Missing bundled server at ${serverScript.absolutePath}")
                }

                val envVars = arrayOf(
                    "NODE_ENV=production",
                    "HOST=127.0.0.1",
                    "PORT=$port",
                    "MIRRORGRAM_USE_SQLJS=1",
                    "MIRRORGRAM_ANDROID=1",
                    "TELEGRAM_STUDIO_DATA_DIR=${dataDir.absolutePath}",
                    "TELEGRAM_STUDIO_DIST_DIR=${distDir.absolutePath}",
                    "MIRRORGRAM_SQL_WASM_PATH=${wasmFile.absolutePath}",
                    "HOME=${filesDir.absolutePath}",
                    "TMPDIR=${cacheDir.absolutePath}"
                )

                Log.i(TAG, "Starting embedded MirrorGram server on 127.0.0.1:$port")
                val exitCode = NodeBridge.startNodeWithArguments(
                    arrayOf("node", serverScript.absolutePath),
                    envVars
                )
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
        }, "MirrorGram-Node")
        nodeThread.isDaemon = true
        nodeThread.start()
    }

    private fun findFreeLocalPort(): Int {
        return try {
            ServerSocket(0).use { socket ->
                socket.reuseAddress = true
                socket.localPort
            }
        } catch (_: Exception) {
            38123
        }
    }

    private fun syncAssetsIfNeeded(targetDir: File) {
        val assetVersion = try {
            assets.open("nodejs-project/bundle-version.txt").bufferedReader().use { it.readText().trim() }
        } catch (_: Exception) {
            "v1"
        }

        val installedVersionFile = File(targetDir, "bundle-version.txt")
        val installedVersion = if (installedVersionFile.exists()) {
            installedVersionFile.readText().trim()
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
        copyAssetFolder(assets, "nodejs-project", targetDir)
    }

    private fun copyAssetFolder(assetManager: AssetManager, assetPath: String, destDir: File) {
        val entries = assetManager.list(assetPath) ?: return
        if (entries.isEmpty()) {
            destDir.parentFile?.mkdirs()
            assetManager.open(assetPath).use { input ->
                FileOutputStream(destDir).use { output ->
                    input.copyTo(output)
                }
            }
            return
        }

        if (!destDir.exists()) {
            destDir.mkdirs()
        }
        for (entry in entries) {
            val childAssetPath = "$assetPath/$entry"
            val childDest = File(destDir, entry)
            copyAssetFolder(assetManager, childAssetPath, childDest)
        }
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
