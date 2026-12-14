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
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

class WalkTrackingService : Service(), LocationListener, SensorEventListener {

    companion object {
        const val CHANNEL_ID = "walk_tracking_channel"
        const val NOTIF_ID = 2001
        const val ACTION_START = "com.walklog.app.ACTION_START_WALK"
        const val ACTION_STOP = "com.walklog.app.ACTION_STOP_WALK"
        const val ACTION_PAUSE = "com.walklog.app.ACTION_PAUSE_WALK"
        const val ACTION_RESUME = "com.walklog.app.ACTION_RESUME_WALK"

        // Tunable GPS collection filter constants (aligned with web gpsFilter.js)
        const val MAX_ACCURACY_METERS = 20f     // Reject low-confidence points (>= 20m)
        const val MAX_SPEED_MPS = 4.0           // Reject spikes/teleports (>= 4.0 m/s, ~14.4 km/h)
        const val MIN_DISTANCE_METERS = 4.0     // Reject stationary drift (< 4m)
        const val MIN_TIME_DELTA_SEC = 0.5      // Floor for time delta (s)

        @Volatile var isRunning: Boolean = false
        @Volatile var isPaused: Boolean = false
        @Volatile var startTimeMs: Long = 0L
        @Volatile var distanceMeters: Double = 0.0
        @Volatile var steps: Int = 0
        @Volatile var lastAccuracy: Float = 0f

        private val lock = Any()
        private val points = mutableListOf<DoubleArray>() // [lat, lng, ts]

        var onPointCallback: ((Double, Double, Float) -> Unit)? = null
        var onStepCallback: ((Int) -> Unit)? = null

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
                    put("active", isRunning)
                    put("paused", isPaused)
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
                stopTracking()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_PAUSE -> {
                isPaused = true
                updateNotification(force = true)
                return START_STICKY
            }
            ACTION_RESUME -> {
                isPaused = false
                updateNotification(force = true)
                return START_STICKY
            }
            else -> {
                startTracking()
                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        stopTracking()
        super.onDestroy()
    }

    @SuppressLint("MissingPermission")
    private fun startTracking() {
        synchronized(lock) {
            points.clear()
        }
        isRunning = true
        isPaused = false
        startTimeMs = System.currentTimeMillis()
        distanceMeters = 0.0
        steps = 0
        initialStepCount = null
        lastAccuracy = 0f

        val notif = buildNotification()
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

    private fun stopTracking() {
        isRunning = false
        isPaused = false
        try { locationManager?.removeUpdates(this) } catch (_: Exception) {}
        try { sensorManager?.unregisterListener(this) } catch (_: Exception) {}
        try { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) } catch (_: Exception) {}
    }

    override fun onLocationChanged(location: Location) {
        if (!isRunning || isPaused) return
        if (!location.hasAccuracy() || location.accuracy <= 0f || location.accuracy >= MAX_ACCURACY_METERS) return

        lastAccuracy = location.accuracy
        val lat = location.latitude
        val lng = location.longitude
        val now = System.currentTimeMillis()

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
        if (!isRunning || isPaused || event == null) return
        if (event.sensor.type == Sensor.TYPE_STEP_COUNTER) {
            val total = event.values.firstOrNull() ?: return
            if (initialStepCount == null) initialStepCount = total
            val delta = (total - (initialStepCount ?: total)).toInt().coerceAtLeast(0)
            if (delta > steps) {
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

        val km = String.format("%.2f km", distanceMeters / 1000.0)
        val statusText = if (isPaused) "일시정지됨 · $km · ${steps}걸음" else "$km · ${steps}걸음 · 화면 꺼도 기록 중"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("산책로그 · 실시간 산책 기록 중")
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(pi)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    private fun updateNotification(force: Boolean) {
        val now = System.currentTimeMillis()
        if (!force && now - lastNotifUpdateMs < 4000L) return
        lastNotifUpdateMs = now
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        mgr.notify(NOTIF_ID, buildNotification())
    }
}
