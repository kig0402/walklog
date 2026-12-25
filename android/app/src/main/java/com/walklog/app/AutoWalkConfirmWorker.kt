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
import kotlin.math.abs

class AutoWalkConfirmWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        if (!AutoWalkManager.isEnabled(applicationContext)) return Result.success()

        val startedMs = AutoWalkManager.getWalkDetectedStartMs(applicationContext)
        val prebufferRunning = WalkTrackingService.isPrebuffering &&
            WalkTrackingService.startTimeMs > 0L &&
            abs(WalkTrackingService.startTimeMs - startedMs) < 5_000L
        val activelyRecording = WalkTrackingService.isRunning && !WalkTrackingService.isPrebuffering

        if (prebufferRunning) {
            // The service has been buffering GPS & steps since minute 0. Promote it in place so the
            // 0~10 min route/steps are kept. The service checks the pending timer and the auto-walk
            // time window itself and clears the pending state on promotion; if this intent cannot be
            // delivered, the service-side 10-min promotion timer still handles it.
            return try {
                val intent = Intent(applicationContext, WalkTrackingService::class.java).apply {
                    action = WalkTrackingService.ACTION_PROMOTE_AUTO
                }
                ContextCompat.startForegroundService(applicationContext, intent)
                Result.success()
            } catch (e: Exception) {
                AutoWalkManager.setLastEvent(
                    applicationContext,
                    "10분 감지 → 사전 기록 승격 실패(${e.javaClass.simpleName})"
                )
                Result.success()
            }
        }

        // Already actively recording (manual walk or promoted auto walk), or nothing pending.
        if (activelyRecording || startedMs <= 0L) {
            AutoWalkManager.clearPendingStart(applicationContext)
            return Result.success()
        }

        // Clear pending timer now that 10 minutes have elapsed
        AutoWalkManager.clearPendingStart(applicationContext)

        if (!KoreanHolidays.isWithinAutoWalkWindow()) return Result.success()

        // Fallback when the minute-0 pre-buffer could not run (battery optimization, OS background
        // start block, or 'allow all the time' location missing): start tracking now, backdated to
        // minute 0 by the service.
        if (AutoWalkManager.hasFineLocation(applicationContext) &&
            AutoWalkManager.hasBackgroundLocation(applicationContext)
        ) {
            try {
                val intent = Intent(applicationContext, WalkTrackingService::class.java).apply {
                    action = WalkTrackingService.ACTION_START_AUTO
                    putExtra(WalkTrackingService.EXTRA_DETECTED_START_MS, startedMs)
                }
                ContextCompat.startForegroundService(applicationContext, intent)
                AutoWalkManager.setLastEvent(applicationContext, "10분 걷기 감지 → 백그라운드 자동 시작 성공")
                return Result.success()
            } catch (e: Exception) {
                val needBattery = !AutoWalkManager.isIgnoringBatteryOptimizations(applicationContext)
                val reason = if (needBattery) {
                    "눌러서 기록 시작 · 설정에서 '배터리 제한 해제'를 허용하면 0~10분 경로도 자동으로 기록됩니다."
                } else {
                    "눌러서 10분 시점부터 GPS 산책 기록을 이어서 시작하세요."
                }
                AutoWalkManager.setLastEvent(
                    applicationContext,
                    if (needBattery) "10분 감지 → 배터리 최적화로 자동시작 차단됨" else "10분 감지 → OS 차단(${e.javaClass.simpleName})"
                )
                showStartPromptNotification(startedMs, reason)
            }
        } else {
            AutoWalkManager.setLastEvent(applicationContext, "10분 감지 → 위치 '항상 허용' 미설정으로 알림 표시")
            showStartPromptNotification(startedMs, "눌러서 GPS 산책 기록을 시작하세요. (위치 '항상 허용' 필요)")
        }
        return Result.success()
    }

    private fun showStartPromptNotification(startedMs: Long, contentText: String) {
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
            putExtra(WalkTrackingService.EXTRA_DETECTED_START_MS, startedMs)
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
            .setContentTitle("10분째 산책 중이시네요!")
            .setContentText(contentText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(contentText))
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        mgr.notify(2002, notif)
    }
}
