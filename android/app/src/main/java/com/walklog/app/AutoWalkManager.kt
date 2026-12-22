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
    private const val CONFIRM_WORK_NAME = "walklog_autowalk_confirm_5min"
    const val AUTO_START_DELAY_MINUTES = 5L
    const val AUTO_PAUSE_IDLE_MS = 2L * 60L * 1000L       // 2 min idle -> auto-pause
    const val AUTO_STOP_AFTER_PAUSE_MS = 2L * 60L * 1000L // +2 min idle while auto-paused -> auto-stop
    const val AUTO_STOP_IDLE_MS = AUTO_PAUSE_IDLE_MS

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

        val sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val existing = sp.getLong(KEY_WALK_START_MS, 0L)
        if (existing > 0L) return // already counting down 5 minutes

        sp.edit().putLong(KEY_WALK_START_MS, System.currentTimeMillis()).apply()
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
        cancelPendingConfirmation(context)
    }

    fun getWalkDetectedStartMs(context: Context): Long {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getLong(KEY_WALK_START_MS, 0L)
    }

    fun cancelPendingConfirmation(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putLong(KEY_WALK_START_MS, 0L)
            .apply()
        try {
            WorkManager.getInstance(context).cancelUniqueWork(CONFIRM_WORK_NAME)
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
