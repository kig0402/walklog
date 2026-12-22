package com.walklog.app

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.metadata.DataOrigin
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.time.Duration
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.TimeUnit

class WalkWidgetSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    companion object {
        private const val PERIODIC_WORK_NAME = "walklog_widget_periodic_sync"
        private const val ONETIME_WORK_NAME = "walklog_widget_onetime_sync"

        fun schedulePeriodic(context: Context) {
            val req = PeriodicWorkRequestBuilder<WalkWidgetSyncWorker>(30, TimeUnit.MINUTES).build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                req
            )
        }

        fun cancelPeriodic(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(PERIODIC_WORK_NAME)
        }

        fun enqueueOneTime(context: Context) {
            val req = OneTimeWorkRequestBuilder<WalkWidgetSyncWorker>().build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                ONETIME_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                req
            )
        }
    }

    override suspend fun doWork(): Result {
        return try {
            val status = HealthConnectClient.getSdkStatus(applicationContext)
            if (status != HealthConnectClient.SDK_AVAILABLE) {
                WalkWidgetProvider.updateAll(applicationContext)
                return Result.success()
            }

            val client = HealthConnectClient.getOrCreate(applicationContext)
            val granted = client.permissionController.getGrantedPermissions()
            if (!granted.contains(HealthPermission.getReadPermission(StepsRecord::class))) {
                WalkWidgetProvider.updateAll(applicationContext)
                return Result.success()
            }

            val zone = ZoneId.systemDefault()
            val today = LocalDate.now(zone)
            val startLdt = today.atStartOfDay()
            val endLdt = today.plusDays(1).atStartOfDay()

            val agg = try {
                client.aggregate(
                    AggregateRequest(
                        metrics = setOf(StepsRecord.COUNT_TOTAL, DistanceRecord.DISTANCE_TOTAL),
                        timeRangeFilter = TimeRangeFilter.between(startLdt, endLdt),
                        dataOriginFilter = setOf(DataOrigin("com.sec.android.app.shealth"))
                    )
                )
            } catch (_: Exception) {
                client.aggregate(
                    AggregateRequest(
                        metrics = setOf(StepsRecord.COUNT_TOTAL, DistanceRecord.DISTANCE_TOTAL),
                        timeRangeFilter = TimeRangeFilter.between(startLdt, endLdt)
                    )
                )
            }
            val steps = agg[StepsRecord.COUNT_TOTAL] ?: 0L
            val distMeters = agg[DistanceRecord.DISTANCE_TOTAL]?.inMeters ?: 0.0
            val distKm = if (distMeters > 0.0) distMeters / 1000.0 else (steps * 0.72) / 1000.0

            var durMin = 0
            try {
                val startInstant = startLdt.atZone(zone).toInstant()
                val endInstant = endLdt.atZone(zone).toInstant()
                val sessions = client.readRecords(
                    ReadRecordsRequest(
                        recordType = ExerciseSessionRecord::class,
                        timeRangeFilter = TimeRangeFilter.between(startInstant, endInstant)
                    )
                )
                for (rec in sessions.records) {
                    val t = rec.exerciseType
                    if (t == ExerciseSessionRecord.EXERCISE_TYPE_WALKING ||
                        t == ExerciseSessionRecord.EXERCISE_TYPE_HIKING ||
                        t == ExerciseSessionRecord.EXERCISE_TYPE_RUNNING ||
                        t == ExerciseSessionRecord.EXERCISE_TYPE_OTHER_WORKOUT
                    ) {
                        durMin += Duration.between(rec.startTime, rec.endTime).toMinutes().coerceAtLeast(1).toInt()
                    }
                }
            } catch (_: Exception) {
            }
            if (durMin == 0 && steps > 0L) {
                durMin = (steps / 105L).toInt()
            }

            // Always mirror Samsung Health's exact daily steps to the widget
            WalkWidgetStore.saveToday(applicationContext, today.toString(), steps, distKm, durMin)
            WalkWidgetProvider.updateAll(applicationContext)
            Result.success()
        } catch (_: Exception) {
            // Background Health Connect read can fail if background permission isn't granted yet; keep cached value safely.
            WalkWidgetProvider.updateAll(applicationContext)
            Result.success()
        }
    }
}
