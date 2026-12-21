package com.walklog.app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

class AutoWalkConfirmWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        if (!AutoWalkManager.isEnabled(applicationContext)) return Result.success()
        if (WalkTrackingService.isRunning) return Result.success()

        val startedMs = AutoWalkManager.getWalkDetectedStartMs(applicationContext)
        if (startedMs <= 0L) return Result.success()

        // Clear pending timer now that 5 minutes have elapsed
        AutoWalkManager.cancelPendingConfirmation(applicationContext)

        if (!KoreanHolidays.isWithinAutoWalkWindow()) return Result.success()

        if (AutoWalkManager.hasFineLocation(applicationContext) &&
            AutoWalkManager.hasBackgroundLocation(applicationContext)
        ) {
            try {
                val intent = Intent(applicationContext, WalkTrackingService::class.java).apply {
                    action = WalkTrackingService.ACTION_START_AUTO
                    putExtra(WalkTrackingService.EXTRA_DETECTED_START_MS, startedMs)
                }
                ContextCompat.startForegroundService(applicationContext, intent)
                return Result.success()
            } catch (_: Exception) {
                // Fallback to actionable notification if OS blocks background FGS start
                showStartPromptNotification()
            }
        } else {
            showStartPromptNotification()
        }
        return Result.success()
    }

    private fun showStartPromptNotification() {
        val channelId = "walk_autostart_prompt"
        val mgr = applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                channelId,
                "산책 자동 감지 알림",
                NotificationManager.IMPORTANCE_HIGH
            )
            mgr.createNotificationChannel(ch)
        }

        val startIntent = Intent(applicationContext, MainActivity::class.java).apply {
            action = MainActivity.ACTION_AUTO_START_WALK
            putExtra(MainActivity.EXTRA_AUTO_START_WALK, true)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pi = PendingIntent.getActivity(
            applicationContext,
            3002,
            startIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notif = NotificationCompat.Builder(applicationContext, channelId)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("5분째 산책 중이시네요!")
            .setContentText("눌러서 GPS 산책 기록을 시작하세요. (항상 허용 시 완전 자동 시작)")
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        mgr.notify(2002, notif)
    }
}
