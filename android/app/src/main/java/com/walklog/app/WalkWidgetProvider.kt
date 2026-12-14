package com.walklog.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.widget.RemoteViews
import java.text.NumberFormat
import java.util.Locale

class WalkWidgetProvider : AppWidgetProvider() {

    companion object {
        const val ACTION_WIDGET_REFRESH = "com.walklog.app.ACTION_WIDGET_REFRESH"

        fun updateAll(context: Context) {
            val mgr = AppWidgetManager.getInstance(context)
            val ids = mgr.getAppWidgetIds(ComponentName(context, WalkWidgetProvider::class.java))
            if (ids.isNotEmpty()) {
                for (id in ids) {
                    updateOne(context, mgr, id)
                }
            }
        }

        private fun updateOne(context: Context, mgr: AppWidgetManager, widgetId: Int) {
            val summary = WalkWidgetStore.loadToday(context)
            val views = RemoteViews(context.packageName, R.layout.widget_walk_bar)

            val stepsFormatted = NumberFormat.getNumberInstance(Locale.KOREA).format(summary.steps)
            views.setTextViewText(R.id.widgetSteps, "${stepsFormatted}보")

            val distStr = String.format(Locale.US, "%.2f km", summary.distanceKm)
            val meta = buildString {
                append("$distStr · ${summary.durationMin}분")
                if (summary.updatedAt.isNotEmpty()) {
                    append("  (${summary.updatedAt})")
                }
            }
            views.setTextViewText(R.id.widgetMeta, meta)

            val (symbol, colorHex) = when {
                summary.steps >= 10000L -> "○" to "#18A957"
                summary.steps >= 5000L -> "△" to "#F59E0B"
                summary.steps > 2000L -> "·" to "#94A3B8"
                else -> "✕" to "#E5484D"
            }
            views.setTextViewText(R.id.widgetBadge, symbol)
            views.setTextColor(R.id.widgetBadge, Color.parseColor(colorHex))

            // Tap info area -> open WalkLog
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val openPi = PendingIntent.getActivity(
                context,
                1001,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widgetInfoArea, openPi)

            // Tap "▶ 산책" -> open WalkLog & immediately start live walk
            val walkIntent = Intent(context, MainActivity::class.java).apply {
                action = MainActivity.ACTION_AUTO_START_WALK
                putExtra(MainActivity.EXTRA_AUTO_START_WALK, true)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val walkPi = PendingIntent.getActivity(
                context,
                1002,
                walkIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widgetBtnStartWalk, walkPi)

            // Tap "↻" -> trigger immediate background Health Connect sync
            val refreshIntent = Intent(context, WalkWidgetProvider::class.java).apply {
                action = ACTION_WIDGET_REFRESH
            }
            val refreshPi = PendingIntent.getBroadcast(
                context,
                1003,
                refreshIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widgetBtnRefresh, refreshPi)

            mgr.updateAppWidget(widgetId, views)
        }
    }

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        WalkWidgetSyncWorker.schedulePeriodic(context)
        WalkWidgetSyncWorker.enqueueOneTime(context)
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        WalkWidgetSyncWorker.cancelPeriodic(context)
    }

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        super.onUpdate(context, appWidgetManager, appWidgetIds)
        updateAll(context)
        WalkWidgetSyncWorker.schedulePeriodic(context)
        WalkWidgetSyncWorker.enqueueOneTime(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_WIDGET_REFRESH) {
            WalkWidgetSyncWorker.enqueueOneTime(context)
        }
    }
}
