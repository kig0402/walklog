package com.walklog.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.google.android.gms.location.ActivityRecognition
import com.google.android.gms.location.ActivityTransition
import com.google.android.gms.location.ActivityTransitionRequest
import com.google.android.gms.location.DetectedActivity
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

object AutoWalkManager {
    private const val PREFS = "walklog_autowalk_prefs"
    private const val KEY_ENABLED = "auto_walk_enabled"
    private const val KEY_WALK_START_MS = "walk_detected_start_ms"
    private const val KEY_PENDING_WALKS = "pending_auto_walks_json"
    private const val KEY_LAST_EVENT = "auto_walk_last_event"
    private const val CONFIRM_WORK_NAME = "walklog_autowalk_confirm_10min"
    // Stale 5-minute confirm work from older app versions; canceled whenever pending state is cleared.
    private val LEGACY_CONFIRM_WORK_NAMES = listOf("walklog_autowalk_confirm_5min")
    const val AUTO_START_DELAY_MINUTES = 10L
    const val AUTO_START_DELAY_MS = AUTO_START_DELAY_MINUTES * 60L * 1000L
    const val STALE_PENDING_GRACE_MS = 2L * 60L * 1000L
    // Auto (10-min detected) walk idle policy. Manual walks use a separate 10 s auto-pause and
    // never auto-stop — see WalkIdlePolicy.
    const val AUTO_PAUSE_IDLE_MS = WalkIdlePolicy.AUTO_PAUSE_IDLE_MS
    const val AUTO_STOP_AFTER_PAUSE_MS = WalkIdlePolicy.AUTO_STOP_AFTER_PAUSE_MS
    const val AUTO_STOP_IDLE_MS = AUTO_PAUSE_IDLE_MS
    const val MANUAL_AUTO_PAUSE_IDLE_MS = WalkIdlePolicy.MANUAL_AUTO_PAUSE_IDLE_MS // 10 s idle -> auto-pause (manual walk)

    fun isEnabled(context: Context): Boolean {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getBoolean(KEY_ENABLED, false)
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ENABLED, enabled)
            .apply()
        if (enabled) {
            registerTransitions(context)
        } else {
            if (WalkTrackingService.isPrebuffering) discardPrebuffer(context)
            cancelPendingConfirmation(context)
            unregisterTransitions(context)
        }
    }

    fun hasActivityPermission(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACTIVITY_RECOGNITION) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    fun hasFineLocation(context: Context): Boolean {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
    }

    fun hasBackgroundLocation(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            hasFineLocation(context)
        }
    }

    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager ?: return true
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    fun setLastEvent(context: Context, message: String) {
        val now = java.time.LocalTime.now().format(java.time.format.DateTimeFormatter.ofPattern("HH:mm"))
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_LAST_EVENT, "$now $message")
            .apply()
    }

    fun getLastEvent(context: Context): String {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(KEY_LAST_EVENT, "") ?: ""
    }

    private fun transitionPendingIntent(context: Context): PendingIntent {
        val intent = Intent(context, AutoWalkTransitionReceiver::class.java).apply {
            action = AutoWalkTransitionReceiver.ACTION_ACTIVITY_TRANSITION
        }
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        return PendingIntent.getBroadcast(context, 3001, intent, flags)
    }

    @SuppressLint("MissingPermission")
    fun registerTransitions(context: Context) {
        if (!hasActivityPermission(context)) return
        val transitions = listOf(
            ActivityTransition.Builder()
                .setActivityType(DetectedActivity.WALKING)
                .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_ENTER)
                .build(),
            ActivityTransition.Builder()
                .setActivityType(DetectedActivity.WALKING)
                .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_EXIT)
                .build(),
            ActivityTransition.Builder()
                .setActivityType(DetectedActivity.RUNNING)
                .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_ENTER)
                .build(),
            ActivityTransition.Builder()
                .setActivityType(DetectedActivity.RUNNING)
                .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_EXIT)
                .build(),
            ActivityTransition.Builder()
                .setActivityType(DetectedActivity.STILL)
                .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_ENTER)
                .build()
        )
        val request = ActivityTransitionRequest(transitions)
        try {
            ActivityRecognition.getClient(context)
                .requestActivityTransitionUpdates(request, transitionPendingIntent(context))
        } catch (_: Exception) {
        }
    }

    @SuppressLint("MissingPermission")
    fun unregisterTransitions(context: Context) {
        try {
            ActivityRecognition.getClient(context)
                .removeActivityTransitionUpdates(transitionPendingIntent(context))
        } catch (_: Exception) {
        }
    }

    fun onWalkEntered(context: Context) {
        if (!isEnabled(context)) return
        if (WalkTrackingService.isRunning) return
        if (!KoreanHolidays.isWithinAutoWalkWindow()) return

        val now = System.currentTimeMillis()
        val sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val existing = sp.getLong(KEY_WALK_START_MS, 0L)
        if (existing > 0L) {
            // Already counting down 10 minutes. Reset only if the pending state is stale
            // (e.g. the confirm worker was lost) so auto-walk never stays stuck.
            if (now - existing < AUTO_START_DELAY_MS + STALE_PENDING_GRACE_MS) return
            clearPendingStart(context)
        }

        sp.edit().putLong(KEY_WALK_START_MS, now).apply()

        // Galaxy Watch style: immediately start buffering GPS route & steps from minute 0 so the
        // first 10 minutes are not lost when the walk is confirmed at minute 10.
        // If the OS blocks a background foreground-service start (battery optimization), the
        // confirm worker still falls back to a prompt notification at minute 10.
        if (hasFineLocation(context) && hasBackgroundLocation(context)) {
            try {
                val intent = Intent(context, WalkTrackingService::class.java).apply {
                    action = WalkTrackingService.ACTION_START_PREBUFFER
                    putExtra(WalkTrackingService.EXTRA_DETECTED_START_MS, now)
                }
                ContextCompat.startForegroundService(context, intent)
                setLastEvent(context, "걷기 감지 → 0~10분 경로 미리 기록 중 (10분 지속 시 자동 기록)")
            } catch (e: Exception) {
                setLastEvent(
                    context,
                    "걷기 감지 → 사전 기록 시작 차단됨(${e.javaClass.simpleName}) · 10분 뒤 알림으로 안내"
                )
            }
        } else {
            setLastEvent(context, "걷기 감지 → 위치 '항상 허용' 미설정 · 10분 뒤 알림으로 안내")
        }

        val req = OneTimeWorkRequestBuilder<AutoWalkConfirmWorker>()
            .setInitialDelay(AUTO_START_DELAY_MINUTES, TimeUnit.MINUTES)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            CONFIRM_WORK_NAME,
            ExistingWorkPolicy.REPLACE,
            req
        )
    }

    fun onWalkExitedOrStill(context: Context) {
        val hadPending = getWalkDetectedStartMs(context) > 0L
        // Discard only an unconfirmed pre-buffer; an already-promoted active recording is
        // handled by the service's own auto-pause / auto-stop logic.
        if (WalkTrackingService.isPrebuffering) {
            discardPrebuffer(context)
        }
        cancelPendingConfirmation(context)
        if (hadPending || WalkTrackingService.isPrebuffering) {
            setLastEvent(context, "걷기 감지 해제 → 10분 미충족, 사전 기록 삭제")
        }
    }

    fun discardPrebuffer(context: Context) {
        try {
            val intent = Intent(context, WalkTrackingService::class.java).apply {
                action = WalkTrackingService.ACTION_DISCARD_PREBUFFER
            }
            context.startService(intent)
        } catch (_: Exception) {
            // Even if this intent cannot be delivered, the service's promotion timer checks the
            // cleared pending-start timestamp and discards the pre-buffer by itself.
        }
    }

    fun getWalkDetectedStartMs(context: Context): Long {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getLong(KEY_WALK_START_MS, 0L)
    }

    /** Clears only the pending-start timestamp (safe to call from inside AutoWalkConfirmWorker). */
    fun clearPendingStart(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putLong(KEY_WALK_START_MS, 0L)
            .apply()
    }

    fun cancelPendingConfirmation(context: Context) {
        clearPendingStart(context)
        try {
            val wm = WorkManager.getInstance(context)
            wm.cancelUniqueWork(CONFIRM_WORK_NAME)
            for (legacy in LEGACY_CONFIRM_WORK_NAMES) {
                wm.cancelUniqueWork(legacy)
            }
        } catch (_: Exception) {
        }
    }

    // ---------------- Pending Auto-Saved Walks Queue ----------------
    fun enqueuePendingWalk(context: Context, sessionObj: JSONObject) {
        val sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val arr = try {
            JSONArray(sp.getString(KEY_PENDING_WALKS, "[]") ?: "[]")
        } catch (_: Exception) {
            JSONArray()
        }
        arr.put(sessionObj)
        sp.edit().putString(KEY_PENDING_WALKS, arr.toString()).apply()
    }

    fun hasPendingWalks(context: Context): Boolean {
        val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(KEY_PENDING_WALKS, "[]") ?: "[]"
        return try { JSONArray(raw).length() > 0 } catch (_: Exception) { false }
    }

    fun consumePendingWalksJson(context: Context): String {
        val sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val raw = sp.getString(KEY_PENDING_WALKS, "[]") ?: "[]"
        sp.edit().putString(KEY_PENDING_WALKS, "[]").apply()
        return raw
    }
}
