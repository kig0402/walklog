package com.walklog.app

import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalDateTime

object KoreanHolidays {
    // Fixed solar public holidays in South Korea (MM-dd)
    private val fixedSolar = setOf(
        "01-01", // 신정
        "03-01", // 삼일절
        "05-05", // 어린이날
        "06-06", // 현충일
        "08-15", // 광복절
        "10-03", // 개천절
        "10-09", // 한글날
        "12-25"  // 성탄절
    )

    // Lunar & substitute public holidays (2025-2029)
    private val variableHolidays = setOf(
        // 2025
        "2025-01-28", "2025-01-29", "2025-01-30", // 설날
        "2025-03-03", // 삼일절 대체
        "2025-05-06", // 어린이날/부처님오신날 대체
        "2025-10-05", "2025-10-06", "2025-10-07", "2025-10-08", // 추석 + 대체
        // 2026
        "2026-02-16", "2026-02-17", "2026-02-18", // 설날
        "2026-03-02", // 삼일절 대체
        "2026-05-24", "2026-05-25", // 부처님오신날 + 대체
        "2026-06-03", // 지방선거일
        "2026-08-17", // 광복절 대체
        "2026-09-24", "2026-09-25", "2026-09-26", // 추석
        "2026-10-05", // 개천절 대체
        // 2027
        "2027-02-06", "2027-02-07", "2027-02-08", "2027-02-09", // 설날 + 대체
        "2027-05-13", // 부처님오신날
        "2027-08-16", // 광복절 대체
        "2027-09-14", "2027-09-15", "2027-09-16", // 추석
        "2027-10-04", // 개천절 대체
        "2027-10-11", // 한글날 대체
        "2027-12-27", // 성탄절 대체
        // 2028
        "2028-01-26", "2028-01-27", "2028-01-28", // 설날
        "2028-05-02", // 부처님오신날
        "2028-10-02", "2028-10-03", "2028-10-04", "2028-10-05", // 추석 + 대체
        // 2029
        "2029-02-12", "2029-02-13", "2029-02-14", // 설날
        "2029-05-07", // 어린이날 대체
        "2029-05-20", "2029-05-21", // 부처님오신날 + 대체
        "2029-09-21", "2029-09-22", "2029-09-23", "2029-09-24" // 추석 + 대체
    )

    fun isWeekendOrHoliday(date: LocalDate): Boolean {
        if (date.dayOfWeek == DayOfWeek.SATURDAY || date.dayOfWeek == DayOfWeek.SUNDAY) {
            return true
        }
        val mmdd = String.format("%02d-%02d", date.monthValue, date.dayOfMonth)
        if (fixedSolar.contains(mmdd)) return true
        return variableHolidays.contains(date.toString())
    }

    /**
     * Weekdays (Mon-Fri, non-holiday): 18:00 ~ 23:00
     * Weekends & Korean Public Holidays: 06:00 ~ 23:00
     */
    fun isWithinAutoWalkWindow(now: LocalDateTime = LocalDateTime.now()): Boolean {
        val hour = now.hour
        return if (isWeekendOrHoliday(now.toLocalDate())) {
            hour in 6 until 23
        } else {
            hour in 18 until 23
        }
    }

    fun getTodayWindowLabel(now: LocalDateTime = LocalDateTime.now()): String {
        return if (isWeekendOrHoliday(now.toLocalDate())) {
            "주말·공휴일 (06:00~23:00)"
        } else {
            "평일 (18:00~23:00)"
        }
    }
}
