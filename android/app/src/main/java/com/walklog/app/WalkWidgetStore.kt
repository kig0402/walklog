package com.walklog.app

import android.content.Context
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class WidgetSummary(
    val date: String,
    val steps: Long,
    val distanceKm: Double,
    val durationMin: Int,
    val updatedAt: String
)

object WalkWidgetStore {
    private const val PREFS = "walklog_widget_prefs"
    private const val KEY_DATE = "date"
    private const val KEY_STEPS = "steps"
    private const val KEY_DIST = "distance_km"
    private const val KEY_DUR = "duration_min"
    private const val KEY_UPDATED = "updated_at"

    fun saveToday(context: Context, date: String, steps: Long, distanceKm: Double, durationMin: Int) {
        val today = LocalDate.now(ZoneId.systemDefault()).toString()
        if (date != today) return
        val nowHm = LocalTime.now(ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("HH:mm"))
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_DATE, date)
            .putLong(KEY_STEPS, steps.coerceAtLeast(0L))
            .putFloat(KEY_DIST, distanceKm.coerceAtLeast(0.0).toFloat())
            .putInt(KEY_DUR, durationMin.coerceAtLeast(0))
            .putString(KEY_UPDATED, nowHm)
            .apply()
    }

    fun loadToday(context: Context): WidgetSummary {
        val today = LocalDate.now(ZoneId.systemDefault()).toString()
        val sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val savedDate = sp.getString(KEY_DATE, "") ?: ""
        if (savedDate != today) {
            return WidgetSummary(today, 0L, 0.0, 0, "")
        }
        return WidgetSummary(
            date = savedDate,
            steps = sp.getLong(KEY_STEPS, 0L),
            distanceKm = sp.getFloat(KEY_DIST, 0f).toDouble(),
            durationMin = sp.getInt(KEY_DUR, 0),
            updatedAt = sp.getString(KEY_UPDATED, "") ?: ""
        )
    }
}
