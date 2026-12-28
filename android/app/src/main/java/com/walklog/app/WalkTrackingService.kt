package com.walklog.app

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

class WalkTrackingService : Service(), LocationListener, SensorEventListener {

    companion object {
        const val CHANNEL_ID = "walk_tracking_channel"
        const val NOTIF_ID = 2001
        const val REMINDER_CHANNEL_ID = "walklog_idle_reminder"
        const val REMINDER_NOTIFICATION_ID = 2004
        private const val REMINDER_OPEN_REQUEST_CODE = 2004
        private const val REMINDER_STOP_REQUEST_CODE = 2005
        const val ACTION_START = "com.walklog.app.ACTION_START_WALK"
        const val ACTION_START_AUTO = "com.walklog.app.ACTION_START_AUTO_WALK"
        const val ACTION_START_PREBUFFER = "com.walklog.app.ACTION_START_PREBUFFER"
        const val ACTION_PROMOTE_AUTO = "com.walklog.app.ACTION_PROMOTE_AUTO"
        const val ACTION_DISCARD_PREBUFFER = "com.walklog.app.ACTION_DISCARD_PREBUFFER"
        const val ACTION_STOP = "com.walklog.app.ACTION_STOP_WALK"
        const val ACTION_PAUSE = "com.walklog.app.ACTION_PAUSE_WALK"
        const val ACTION_RESUME = "com.walklog.app.ACTION_RESUME_WALK"
        const val EXTRA_DETECTED_START_MS = "com.walklog.app.EXTRA_DETECTED_START_MS"

        // Tunable GPS collection filter constants (aligned with web gpsFilter.js)
        const val MAX_ACCURACY_METERS = 20f     // Reject low-confidence points (>= 20m)
        const val MAX_SPEED_MPS = 4.0           // Reject spikes/teleports (>= 4.0 m/s, ~14.4 km/h)
        const val MIN_DISTANCE_METERS = 4.0     // Reject stationary drift (< 4m)
        const val MIN_TIME_DELTA_SEC = 0.5      // Floor for time delta (s)

        // Galaxy Watch-style idle detection constants live in WalkIdlePolicy (pure, unit-testable):
        // auto walks -> 2 min pause + 2 min stop, manual walks -> 10 s pause, instant resume, never auto-stop.
        // Manual walks also get one 15-min no-movement reminder notification.

        @Volatile var isRunning: Boolean = false
        // True while the 0~10 min auto-walk pre-buffer is unconfirmed (not an active recording yet).
        @Volatile var isPrebuffering: Boolean = false
        @Volatile var isPaused: Boolean = false
        @Volatile var isAutoPaused: Boolean = false
        @Volatile var isAutoStarted: Boolean = false
        @Volatile var startTimeMs: Long = 0L
        @Volatile var lastMovementMs: Long = 0L
        @Volatile var autoPausedAtMs: Long = 0L
        @Volatile var pausedTotalMs: Long = 0L
        @Volatile var distanceMeters: Double = 0.0
        @Volatile var steps: Int = 0
        @Volatile var lastAccuracy: Float = 0f

        private val lock = Any()
        private val points = mutableListOf<DoubleArray>() // [lat, lng, ts]

        var onPointCallback: ((Double, Double, Float) -> Unit)? = null
        var onStepCallback: ((Int) -> Unit)? = null
        var onAutoSavedCallback: (() -> Unit)? = null
        // paused, autoPaused, isAutoSession (true = auto-detected walk, false = manual start)
        var onPauseStateCallback: ((Boolean, Boolean, Boolean) -> Unit)? = null
        var onAutoRecordingStartedCallback: (() -> Unit)? = null

        fun getSnapshotJson(): String {
            synchronized(lock) {
                val pts = JSONArray()
                for (p in points) {
                    val item = JSONObject()
                    item.put("lat", p[0])
                    item.put("lng", p[1])
                    item.put("ts", p[2].toLong())
                    pts.put(item)
                }
                return JSONObject().apply {
                    put("active", isRunning && !isPrebuffering)
                    put("prebuffering", isRunning && isPrebuffering)
                    put("recording", isRunning && !isPrebuffering)
                    put("paused", isPaused)
                    put("autoPaused", isAutoPaused)
                    put("autoStarted", isAutoStarted)
                    put("autoSession", isAutoStarted)
                    put("startTime", startTimeMs)
                    put("distanceM", distanceMeters)
                    put("steps", steps)
                    put("accuracy", lastAccuracy.toDouble())
                    put("points", pts)
                }.toString()
            }
        }
    }

    private var locationManager: LocationManager? = null
    private var sensorManager: SensorManager? = null
    private var initialStepCount: Float? = null
    private var lastNotifUpdateMs: Long = 0L
    // Manual walk: 15-min no-movement reminder already sent for the current idle period.
    @Volatile private var manualIdleReminderSent: Boolean = false
    private val recentStepSamples = ArrayDeque<Pair<Long, Int>>()
    private var idleAnchorLat: Double = Double.NaN
    private var idleAnchorLng: Double = Double.NaN
    private val idleHandler = Handler(Looper.getMainLooper())
    private val promoteHandler = Handler(Looper.getMainLooper())
    private val promoteRunnable = Runnable { promotePrebuffer() }
    private val idleCheckRunnable = object : Runnable {
        override fun run() {
            if (!isRunning) return
            val now = System.currentTimeMillis()
            val autoSession = isAutoStarted
            when (WalkIdlePolicy.nextIdleAction(
                isPrebuffering = isPrebuffering,
                isPaused = isPaused,
                isAutoPaused = isAutoPaused,
                isAutoSession = autoSession,
                idleMs = now - lastMovementMs,
                pausedIdleMs = now - autoPausedAtMs
            )) {
                WalkIdlePolicy.IdleTickAction.DISCARD_PREBUFFER -> {
                    // Unconfirmed pre-buffer: sustained movement stopped for 2 min -> discard without saving.
                    discardPrebufferAndStop()
                    return
                }
                WalkIdlePolicy.IdleTickAction.AUTO_PAUSE -> {
                    // Auto walk: 2 min idle. Manual walk: 10 s idle (Galaxy Watch style).
                    isPaused = true
                    isAutoPaused = true
                    autoPausedAtMs = now
                    updateNotification(force = true)
                    onPauseStateCallback?.invoke(true, true, autoSession)
                }
                WalkIdlePolicy.IdleTickAction.AUTO_STOP -> {
                    // Auto walk only: additional 2 min idle while auto-paused -> auto-stop & save.
                    // Manual walks never auto-stop; only the user's stop button ends them.
                    autoFinishAndSave()
                    return
                }
                WalkIdlePolicy.IdleTickAction.NONE -> {}
            }
            // Manual session: 15 min without movement while auto-paused -> one-time reminder.
            // Never auto-stops; the user ends the walk themselves.
            if (WalkIdlePolicy.shouldSendManualIdleReminder(
                    isAutoSession = autoSession,
                    isPrebuffering = isPrebuffering,
                    isPaused = isPaused,
                    isAutoPaused = isAutoPaused,
                    reminderSent = manualIdleReminderSent,
                    idleMs = now - lastMovementMs,
                    pausedIdleMs = now - autoPausedAtMs
                )) {
                manualIdleReminderSent = true
                showManualIdleReminderNotification()
            }
            // Manual sessions are checked every 2 s so the 10 s auto-pause is not delayed by the 10 s tick.
            val intervalMs = if (isPrebuffering) {
                WalkIdlePolicy.AUTO_IDLE_CHECK_INTERVAL_MS
            } else {
                WalkIdlePolicy.idleCheckIntervalMs(autoSession)
            }
            idleHandler.postDelayed(this, intervalMs)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        locationManager = getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as? SensorManager
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                if (isPrebuffering) {
                    discardPrebufferAndStop()
                } else {
                    stopTracking()
                    stopSelf()
                }
                return START_NOT_STICKY
            }
            ACTION_PAUSE -> {
                if (isPrebuffering) return START_STICKY
                isPaused = true
                isAutoPaused = false
                // User-pressed pause is intentional: drop any pending/visible idle reminder state.
                resetManualIdleReminder()
                updateNotification(force = true)
                return START_STICKY
            }
            ACTION_RESUME -> {
                if (isPrebuffering) return START_STICKY
                isPaused = false
                isAutoPaused = false
                lastMovementMs = System.currentTimeMillis()
                resetManualIdleReminder()
                updateNotification(force = true)
                return START_STICKY
            }
            ACTION_START_PREBUFFER -> {
                val detectedStartMs = intent.getLongExtra(EXTRA_DETECTED_START_MS, 0L)
                if (!isRunning) {
                    startPrebuffer(detectedStartMs)
                }
                return START_STICKY
            }
            ACTION_PROMOTE_AUTO -> {
                if (isPrebuffering) {
                    promotePrebuffer()
                } else if (!isRunning) {
                    // Stale promotion request after the pre-buffer was already discarded: stop cleanly.
                    stopTracking()
                    stopSelf()
                }
                return START_STICKY
            }
            ACTION_DISCARD_PREBUFFER -> {
                if (isPrebuffering) {
                    discardPrebufferAndStop()
                } else if (!isRunning) {
                    stopSelf()
                }
                return START_STICKY
            }
            ACTION_START_AUTO -> {
                val detectedStartMs = intent.getLongExtra(EXTRA_DETECTED_START_MS, 0L)
                if (isPrebuffering) {
                    // Pre-buffer already holds 0~10 min data: promote it in place, never clear it.
                    promotePrebuffer()
                } else if (!isRunning) {
                    startTracking(auto = true, detectedStartMs = detectedStartMs)
                }
                return START_STICKY
            }
            null -> {
                // System sticky restart after the process was killed. If a 0~10 min pre-buffer was
                // still pending, resume it instead of turning it into a manual recording.
                val pendingStartMs = AutoWalkManager.getWalkDetectedStartMs(this)
                if (pendingStartMs > 0L && AutoWalkManager.isEnabled(this) &&
                    System.currentTimeMillis() - pendingStartMs < AutoWalkManager.AUTO_START_DELAY_MS
                ) {
                    startPrebuffer(pendingStartMs)
                } else {
                    startTracking(auto = false, detectedStartMs = 0L)
                }
                return START_STICKY
            }
            else -> {
                if (isPrebuffering) {
                    // Manual walk started over an unconfirmed pre-buffer: drop the auto-walk countdown.
                    AutoWalkManager.cancelPendingConfirmation(this)
                }
                startTracking(auto = false, detectedStartMs = 0L)
                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        stopTracking()
        super.onDestroy()
    }

    @SuppressLint("MissingPermission")
    private fun startTracking(auto: Boolean = false, detectedStartMs: Long = 0L) {
        synchronized(lock) {
            points.clear()
        }
        val now = System.currentTimeMillis()
        isRunning = true
        isPrebuffering = false
        isPaused = false
        isAutoPaused = false
        isAutoStarted = auto
        // Galaxy Watch style: when auto-walk confirms after 10 min, backdate startTimeMs to when walking began
        val validBackdate = auto && detectedStartMs > 0L && (now - detectedStartMs) in 1_000L..(15L * 60L * 1000L)
        startTimeMs = if (validBackdate) detectedStartMs else now
        lastMovementMs = now
        autoPausedAtMs = 0L
        pausedTotalMs = 0L
        distanceMeters = 0.0
        steps = 0
        initialStepCount = null
        lastAccuracy = 0f
        recentStepSamples.clear()
        idleAnchorLat = Double.NaN
        idleAnchorLng = Double.NaN
        resetManualIdleReminder()

        // Auto walks: 2-min auto-pause -> +2-min auto-stop. Manual walks: 10 s auto-pause, never auto-stop.
        idleHandler.removeCallbacks(idleCheckRunnable)
        idleHandler.postDelayed(idleCheckRunnable, WalkIdlePolicy.idleCheckIntervalMs(auto))
        promoteHandler.removeCallbacks(promoteRunnable)

        postForegroundNotification(buildNotification())
        startLocationAndStepUpdates()
        if (auto) onAutoRecordingStartedCallback?.invoke()
    }

    /**
     * Galaxy Watch style pre-buffer: buffer GPS route & steps from minute 0 with a quiet notification,
     * while the walk is still unconfirmed. No session is saved unless promoted at minute 10.
     */
    @SuppressLint("MissingPermission")
    private fun startPrebuffer(detectedStartMs: Long) {
        val now = System.currentTimeMillis()
        synchronized(lock) {
            points.clear()
        }
        isRunning = true
        isPrebuffering = true
        isPaused = false
        isAutoPaused = false
        isAutoStarted = true
        // Session starts at minute 0 (walk detected) so the promoted walk keeps the 0~10 min route & steps.
        val validBackdate = detectedStartMs > 0L && (now - detectedStartMs) in 0L..(15L * 60L * 1000L)
        startTimeMs = if (validBackdate) detectedStartMs else now
        lastMovementMs = now
        autoPausedAtMs = 0L
        pausedTotalMs = 0L
        distanceMeters = 0.0
        steps = 0
        initialStepCount = null
        lastAccuracy = 0f
        recentStepSamples.clear()
        idleAnchorLat = Double.NaN
        idleAnchorLng = Double.NaN
        resetManualIdleReminder()

        // While unconfirmed, a sustained stop (2 min) discards the pre-buffer (see idleCheckRunnable).
        idleHandler.removeCallbacks(idleCheckRunnable)
        idleHandler.postDelayed(idleCheckRunnable, WalkIdlePolicy.AUTO_IDLE_CHECK_INTERVAL_MS)

        // Service-side promotion timer at minute 10. WorkManager (AutoWalkConfirmWorker) stays as
        // backup + fallback for when the pre-buffer could not start in the background.
        promoteHandler.removeCallbacks(promoteRunnable)
        val promoteDelay = ((startTimeMs + AutoWalkManager.AUTO_START_DELAY_MS) - now).coerceAtLeast(1_000L)
        promoteHandler.postDelayed(promoteRunnable, promoteDelay)

        postForegroundNotification(buildNotification())
        startLocationAndStepUpdates()
    }

    private fun postForegroundNotification(notif: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                this,
                NOTIF_ID,
                notif,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            )
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    @SuppressLint("MissingPermission")
    private fun startLocationAndStepUpdates() {
        try {
            locationManager?.let { lm ->
                // Prefer pure GPS_PROVIDER to avoid Wi-Fi/cell tower jumps around apartments & shops;
                // only fall back to NETWORK_PROVIDER if GPS is disabled.
                if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                    lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 2500L, MIN_DISTANCE_METERS.toFloat(), this)
                } else if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                    lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 4500L, 5f, this)
                }
            }
        } catch (_: Exception) {
        }

        try {
            val stepSensor = sensorManager?.getDefaultSensor(Sensor.TYPE_STEP_COUNTER)
            if (stepSensor != null) {
                sensorManager?.registerListener(this, stepSensor, SensorManager.SENSOR_DELAY_UI)
            }
        } catch (_: Exception) {
        }
    }

    /**
     * Minute 10 confirmation: turn the pre-buffer into an active auto-walk recording WITHOUT clearing
     * routePoints, distanceMeters, steps or startTimeMs, and upgrade the notification.
     */
    private fun promotePrebuffer() {
        if (!isRunning || !isPrebuffering) return
        val pendingStartMs = AutoWalkManager.getWalkDetectedStartMs(this)
        if (pendingStartMs <= 0L || !AutoWalkManager.isEnabled(this) || !KoreanHolidays.isWithinAutoWalkWindow()) {
            // Pending walk was canceled, auto-walk disabled, or the time window closed: discard, never save.
            discardPrebufferAndStop()
            return
        }
        promoteHandler.removeCallbacks(promoteRunnable)
        isPrebuffering = false
        isAutoStarted = true
        resetManualIdleReminder()
        AutoWalkManager.cancelPendingConfirmation(this)
        // Upgrade the quiet "산책 감지 확인 중" notification to the normal active tracking notification.
        postForegroundNotification(buildNotification())
        AutoWalkManager.setLastEvent(this, "10분 걷기 확인 → 자동 산책 기록 시작 (0~10분 경로 포함)")
        onAutoRecordingStartedCallback?.invoke()
    }

    private fun discardPrebufferAndStop() {
        promoteHandler.removeCallbacks(promoteRunnable)
        if (isPrebuffering) {
            AutoWalkManager.cancelPendingConfirmation(this)
            AutoWalkManager.setLastEvent(this, "걷기 감지 해제 → 10분 미충족, 사전 기록 삭제")
        }
        // Discard buffered GPS/steps without saving any walk session.
        synchronized(lock) {
            points.clear()
        }
        distanceMeters = 0.0
        steps = 0
        startTimeMs = 0L
        stopTracking()
        stopSelf()
    }

    private fun stopTracking() {
        isRunning = false
        isPrebuffering = false
        isPaused = false
        isAutoPaused = false
        isAutoStarted = false
        autoPausedAtMs = 0L
        pausedTotalMs = 0L
        resetManualIdleReminder()
        idleHandler.removeCallbacks(idleCheckRunnable)
        promoteHandler.removeCallbacks(promoteRunnable)
        try { locationManager?.removeUpdates(this) } catch (_: Exception) {}
        try { sensorManager?.unregisterListener(this) } catch (_: Exception) {}
        try { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) } catch (_: Exception) {}
    }

    private fun resumeFromAutoPause(now: Long) {
        if (!isAutoPaused) return
        if (lastMovementMs > 0L && now > lastMovementMs) {
            pausedTotalMs += (now - lastMovementMs)
        }
        isAutoPaused = false
        isPaused = false
        autoPausedAtMs = 0L
        lastMovementMs = now
        // Movement resumed: clear the reminder so a later 15-min idle can remind once again.
        resetManualIdleReminder()
        updateNotification(force = true)
        onPauseStateCallback?.invoke(false, false, isAutoStarted)
    }

    private fun resetManualIdleReminder() {
        manualIdleReminderSent = false
        cancelManualIdleReminderNotification()
    }

    private fun cancelManualIdleReminderNotification() {
        try {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            mgr.cancel(REMINDER_NOTIFICATION_ID)
        } catch (_: Exception) {
        }
    }

    /**
     * One-time heads-up reminder for a manual walk auto-paused for 15 min with no movement.
     * Tapping the notification opens the app; the "산책 종료" action sends ACTION_STOP.
     * This never saves or auto-stops the session by itself.
     */
    private fun showManualIdleReminderNotification() {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val openPi = PendingIntent.getActivity(
            this,
            REMINDER_OPEN_REQUEST_CODE,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = Intent(this, WalkTrackingService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPi = PendingIntent.getService(
            this,
            REMINDER_STOP_REQUEST_CODE,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val message = "15분간 움직임이 없어요. 산책을 마쳤다면 종료 버튼을 눌러 주세요."
        val notif = NotificationCompat.Builder(this, REMINDER_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("산책 기록이 아직 켜져 있어요")
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .addAction(0, "산책 종료", stopPi)
            .build()
        try {
            mgr.notify(REMINDER_NOTIFICATION_ID, notif)
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS not granted: tracking keeps running, nothing else to do.
        }
    }

    private fun autoFinishAndSave() {
        val endMs = lastMovementMs.coerceAtLeast(startTimeMs + 60_000L)
        val activeMs = (endMs - startTimeMs - pausedTotalMs).coerceAtLeast(60_000L)
        val durMin = ((activeMs / 60_000L).toInt()).coerceAtLeast(1)
        val wasAutoStarted = isAutoStarted

        val trimmedPoints = mutableListOf<DoubleArray>()
        synchronized(lock) {
            for (p in points) {
                if (p[2].toLong() <= endMs + 5_000L) {
                    trimmedPoints.add(p)
                }
            }
        }
        var trimmedDistM = 0.0
        for (i in 1 until trimmedPoints.size) {
            trimmedDistM += haversineMeters(
                trimmedPoints[i - 1][0],
                trimmedPoints[i - 1][1],
                trimmedPoints[i][0],
                trimmedPoints[i][1]
            )
        }
        val finalDistM = if (trimmedPoints.size >= 2) trimmedDistM else distanceMeters
        val distKm = Math.round((finalDistM / 1000.0) * 100.0) / 100.0
        val finalSteps = if (steps > 0) steps else (finalDistM / 0.72).toInt()

        val routeArr = JSONArray()
        for (p in trimmedPoints) {
            val pt = JSONArray()
            pt.put(p[0])
            pt.put(p[1])
            routeArr.put(pt)
        }

        val savedStartMs = startTimeMs
        val shouldSave = finalDistM >= 100.0 || finalSteps >= 150 || routeArr.length() >= 3

        // Stop service state BEFORE notifying WebView so live UI cleanly closes
        stopTracking()

        if (shouldSave) {
            val zone = ZoneId.systemDefault()
            val sLdt = LocalDateTime.ofInstant(Instant.ofEpochMilli(savedStartMs), zone)
            val eLdt = LocalDateTime.ofInstant(Instant.ofEpochMilli(endMs), zone)
            val isoFmt = DateTimeFormatter.ISO_LOCAL_DATE_TIME
            val dateKey = sLdt.toLocalDate().toString()
            val hour = sLdt.hour
            val title = if (wasAutoStarted) {
                when {
                    hour >= 18 || hour < 5 -> "저녁 자동 산책"
                    hour < 12 -> "아침 자동 산책"
                    else -> "오후 자동 산책"
                }
            } else {
                when {
                    hour >= 18 || hour < 5 -> "저녁 산책"
                    hour < 12 -> "아침 산책"
                    else -> "오후 산책"
                }
            }

            val sessionObj = JSONObject().apply {
                put("id", "auto-gps-$savedStartMs")
                put("date", dateKey)
                put("startTime", sLdt.format(isoFmt))
                put("endTime", eLdt.format(isoFmt))
                put("title", title)
                put("steps", finalSteps)
                put("distanceKm", distKm)
                put("durationMin", durMin)
                put("source", "gps")
                put("route", routeArr)
            }
            AutoWalkManager.enqueuePendingWalk(applicationContext, sessionObj)

            val existing = WalkWidgetStore.loadToday(applicationContext)
            WalkWidgetStore.saveToday(
                applicationContext,
                dateKey,
                existing.steps + finalSteps,
                existing.distanceKm + distKm,
                existing.durationMin + durMin
            )
            WalkWidgetProvider.updateAll(applicationContext)
            showAutoSavedNotification(title, distKm, durMin, finalSteps)
            onAutoSavedCallback?.invoke()
        }

        stopSelf()
    }

    private fun showAutoSavedNotification(title: String, distKm: Double, durMin: Int, finalSteps: Int) {
        val doneChannel = "walk_autosaved_channel"
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(doneChannel, "산책 자동 저장 알림", NotificationManager.IMPORTANCE_DEFAULT)
            mgr.createNotificationChannel(ch)
        }
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pi = PendingIntent.getActivity(this, 2003, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notif = NotificationCompat.Builder(this, doneChannel)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("$title 자동 저장 완료")
            .setContentText(String.format("%.2f km · %d분 · %,d걸음 (정지 감지·휴식시간 제외)", distKm, durMin, finalSteps))
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        mgr.notify(2003, notif)
    }

    override fun onLocationChanged(location: Location) {
        if (!isRunning) return
        // Prompt promotion even if the Handler timer was delayed while the device was dozing.
        if (isPrebuffering && System.currentTimeMillis() >= startTimeMs + AutoWalkManager.AUTO_START_DELAY_MS) {
            promotePrebuffer()
            if (!isRunning) return
        }
        // Respect manual pause; during auto-pause keep watching for sustained GPS movement to auto-resume
        if (WalkIdlePolicy.ignoresSensorInput(isPaused, isAutoPaused)) return
        if (!location.hasAccuracy() || location.accuracy <= 0f || location.accuracy >= MAX_ACCURACY_METERS) return

        lastAccuracy = location.accuracy
        val lat = location.latitude
        val lng = location.longitude
        val now = System.currentTimeMillis()
        val autoSession = isAutoStarted

        // Check sustained GPS displacement from the stationary anchor with good accuracy
        // (auto: >= 20 m; manual: >= 8 m so movement is recognized inside the 10 s idle window)
        var sustainedGpsMove = false
        if (idleAnchorLat.isNaN() || idleAnchorLng.isNaN()) {
            idleAnchorLat = lat
            idleAnchorLng = lng
        } else if (location.accuracy <= WalkIdlePolicy.gpsMaxAccuracyM(autoSession)) {
            val disp = haversineMeters(idleAnchorLat, idleAnchorLng, lat, lng)
            if (disp >= WalkIdlePolicy.gpsMinDisplacementM(autoSession)) {
                sustainedGpsMove = true
                idleAnchorLat = lat
                idleAnchorLng = lng
            }
        }

        if (isAutoPaused) {
            if (!sustainedGpsMove) return
            resumeFromAutoPause(now)
        } else if (sustainedGpsMove) {
            lastMovementMs = now
        }

        var added = false
        synchronized(lock) {
            val prev = points.lastOrNull()
            if (prev == null) {
                points.add(doubleArrayOf(lat, lng, now.toDouble()))
                added = true
            } else {
                val d = haversineMeters(prev[0], prev[1], lat, lng)
                val dtSec = ((now - prev[2].toLong()) / 1000.0).coerceAtLeast(MIN_TIME_DELTA_SEC)
                val speedMps = d / dtSec
                if (d >= MIN_DISTANCE_METERS && speedMps < MAX_SPEED_MPS) {
                    distanceMeters += d
                    points.add(doubleArrayOf(lat, lng, now.toDouble()))
                    added = true
                }
            }
        }

        if (added) {
            onPointCallback?.invoke(lat, lng, location.accuracy)
            updateNotification(force = false)
        }
    }

    override fun onSensorChanged(event: SensorEvent?) {
        if (!isRunning || event == null) return
        // Respect manual pause; during auto-pause keep watching steps to auto-resume on sustained walking
        if (WalkIdlePolicy.ignoresSensorInput(isPaused, isAutoPaused)) return
        if (event.sensor.type == Sensor.TYPE_STEP_COUNTER) {
            val total = event.values.firstOrNull() ?: return
            if (initialStepCount == null) initialStepCount = total
            val delta = (total - (initialStepCount ?: total)).toInt().coerceAtLeast(0)
            if (delta > steps) {
                val now = System.currentTimeMillis()
                val autoSession = isAutoStarted
                recentStepSamples.addLast(Pair(now, delta))
                val windowMs = WalkIdlePolicy.stepWindowMs(autoSession)
                while (recentStepSamples.isNotEmpty() && now - recentStepSamples.first().first > windowMs) {
                    recentStepSamples.removeFirst()
                }
                val windowSteps = if (recentStepSamples.size >= 2) {
                    delta - recentStepSamples.first().second
                } else {
                    0
                }
                // Auto: >= 12 steps / 30 s. Manual: >= 4 steps / 12 s so walking resumes almost instantly.
                val sustainedWalk = WalkIdlePolicy.isSustainedWalk(windowSteps, autoSession)
                if (isAutoPaused) {
                    if (!sustainedWalk) return
                    resumeFromAutoPause(now)
                } else if (sustainedWalk) {
                    lastMovementMs = now
                }
                steps = delta
                onStepCallback?.invoke(steps)
                updateNotification(force = false)
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

    private fun haversineMeters(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
        val r = 6371000.0
        val dLat = Math.toRadians(lat2 - lat1)
        val dLon = Math.toRadians(lon2 - lon1)
        val a = sin(dLat / 2) * sin(dLat / 2) +
            cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) *
            sin(dLon / 2) * sin(dLon / 2)
        return 2 * r * atan2(sqrt(a), sqrt(1 - a))
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "실시간 산책 GPS 기록",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "화면이 꺼져도 산책 경로와 걸음수를 기록합니다."
                setShowBadge(false)
            }
            mgr.createNotificationChannel(ch)
            val reminder = NotificationChannel(
                REMINDER_CHANNEL_ID,
                "산책 종료 리마인더",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "수동 산책 중 15분간 움직임이 없으면 한 번 알려줍니다."
                setShowBadge(true)
            }
            mgr.createNotificationChannel(reminder)
        }
    }

    private fun buildNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val titleText: String
        val statusText: String
        if (isPrebuffering) {
            // Quiet pre-buffer notification: route & steps are being buffered from minute 0.
            val elapsedMin = ((System.currentTimeMillis() - startTimeMs) / 60_000L)
                .coerceIn(0L, AutoWalkManager.AUTO_START_DELAY_MINUTES)
            titleText = "산책로그 · 산책 감지 확인 중"
            statusText = "산책 감지 확인 중… (${elapsedMin}분/${AutoWalkManager.AUTO_START_DELAY_MINUTES}분 · 10분 지속 시 자동 기록)"
        } else {
            val km = String.format("%.2f km", distanceMeters / 1000.0)
            titleText = if (isAutoStarted) "산책로그 · 자동 산책 기록 중" else "산책로그 · 실시간 산책 기록 중"
            statusText = when {
                isAutoPaused -> if (isAutoStarted) {
                    "자동 일시정지 (다시 걸으면 재개 · 2분 뒤 자동 종료)"
                } else {
                    "자동 일시정지 (다시 걸으면 재개 · 종료 버튼으로 종료)"
                }
                isPaused -> "일시정지됨 · $km · ${steps}걸음"
                else -> "$km · ${steps}걸음 · 화면 꺼도 기록 중"
            }
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle(titleText)
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(isPrebuffering)
            .setContentIntent(pi)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    private fun updateNotification(force: Boolean) {
        val now = System.currentTimeMillis()
        // Pre-buffer only shows elapsed minutes, so refresh less often than active tracking.
        val minIntervalMs = if (isPrebuffering) 30_000L else 4_000L
        if (!force && now - lastNotifUpdateMs < minIntervalMs) return
        lastNotifUpdateMs = now
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        mgr.notify(NOTIF_ID, buildNotification())
    }
}
