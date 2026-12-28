package com.walklog.app

/**
 * Pure idle/resume policy for [WalkTrackingService] (no Android dependencies so it can be
 * verified on a plain JVM).
 *
 * Galaxy Watch style split:
 *  - Auto-detected walk (10-min confirmation, isAutoSession = true):
 *      2 min idle -> auto-pause, +2 min idle while auto-paused -> auto-stop & save.
 *  - Manual walk (user pressed start, isAutoSession = false):
 *      10 s idle -> auto-pause, never auto-stops (only the stop button ends it),
 *      and resumes as soon as movement is detected again.
 *  - Unconfirmed pre-buffer (0~10 min): 2 min without sustained movement -> discard, never save.
 */
object WalkIdlePolicy {
    const val AUTO_PAUSE_IDLE_MS = 2L * 60L * 1000L       // auto walk: 2 min idle -> auto-pause
    const val AUTO_STOP_AFTER_PAUSE_MS = 2L * 60L * 1000L // auto walk: +2 min idle while auto-paused -> auto-stop
    const val MANUAL_AUTO_PAUSE_IDLE_MS = 10L * 1000L     // manual walk: 10 s idle -> auto-pause

    const val AUTO_IDLE_CHECK_INTERVAL_MS = 10_000L
    // Manual sessions check every 2 s so the 10 s auto-pause lands at ~10-12 s.
    const val MANUAL_IDLE_CHECK_INTERVAL_MS = 2_000L

    // Auto walk movement detection (unchanged from before)
    const val AUTO_STEP_WINDOW_MS = 30_000L
    const val AUTO_STEP_MIN_COUNT = 12
    const val AUTO_GPS_MIN_DISPLACEMENT_M = 20.0
    const val AUTO_GPS_MAX_ACCURACY_M = 18f

    // Manual walk movement detection: movement must be recognized well inside the 10 s window.
    // Steps: 4 steps counted across the rolling window (5 samples) ~= 2-3 s of walking.
    // GPS: 8 m from the stationary anchor ~= 6-7 s at normal walking speed (well inside 10 s).
    const val MANUAL_STEP_WINDOW_MS = 12_000L
    const val MANUAL_STEP_MIN_COUNT = 4
    const val MANUAL_GPS_MIN_DISPLACEMENT_M = 8.0
    const val MANUAL_GPS_MAX_ACCURACY_M = 12f

    enum class IdleTickAction { NONE, DISCARD_PREBUFFER, AUTO_PAUSE, AUTO_STOP }

    fun pauseIdleMs(isAutoSession: Boolean): Long =
        if (isAutoSession) AUTO_PAUSE_IDLE_MS else MANUAL_AUTO_PAUSE_IDLE_MS

    fun idleCheckIntervalMs(isAutoSession: Boolean): Long =
        if (isAutoSession) AUTO_IDLE_CHECK_INTERVAL_MS else MANUAL_IDLE_CHECK_INTERVAL_MS

    fun stepWindowMs(isAutoSession: Boolean): Long =
        if (isAutoSession) AUTO_STEP_WINDOW_MS else MANUAL_STEP_WINDOW_MS

    fun stepMinCount(isAutoSession: Boolean): Int =
        if (isAutoSession) AUTO_STEP_MIN_COUNT else MANUAL_STEP_MIN_COUNT

    fun gpsMinDisplacementM(isAutoSession: Boolean): Double =
        if (isAutoSession) AUTO_GPS_MIN_DISPLACEMENT_M else MANUAL_GPS_MIN_DISPLACEMENT_M

    fun gpsMaxAccuracyM(isAutoSession: Boolean): Float =
        if (isAutoSession) AUTO_GPS_MAX_ACCURACY_M else MANUAL_GPS_MAX_ACCURACY_M

    /** Manual pause (user pressed pause) ignores sensor input; auto-pause keeps listening to resume. */
    fun ignoresSensorInput(isPaused: Boolean, isAutoPaused: Boolean): Boolean = isPaused && !isAutoPaused

    /** Sustained walking: enough steps inside the rolling window to count as movement. */
    fun isSustainedWalk(windowSteps: Int, isAutoSession: Boolean): Boolean =
        windowSteps >= stepMinCount(isAutoSession)

    /** Sustained GPS displacement: far enough from the stationary anchor with good accuracy. */
    fun isSustainedGpsMove(displacementM: Double, accuracyM: Float, isAutoSession: Boolean): Boolean =
        accuracyM <= gpsMaxAccuracyM(isAutoSession) && displacementM >= gpsMinDisplacementM(isAutoSession)

    /**
     * Decision for one idle-check tick.
     *
     * @param idleMs time since last detected movement (ms)
     * @param pausedIdleMs time since the walk entered auto-pause (ms)
     */
    fun nextIdleAction(
        isPrebuffering: Boolean,
        isPaused: Boolean,
        isAutoPaused: Boolean,
        isAutoSession: Boolean,
        idleMs: Long,
        pausedIdleMs: Long
    ): IdleTickAction {
        if (isPrebuffering) {
            return if (idleMs >= AUTO_PAUSE_IDLE_MS) IdleTickAction.DISCARD_PREBUFFER else IdleTickAction.NONE
        }
        if (!isPaused) {
            return if (idleMs >= pauseIdleMs(isAutoSession)) IdleTickAction.AUTO_PAUSE else IdleTickAction.NONE
        }
        // Manual pause (isAutoPaused == false) never auto-stops, and manual sessions never auto-stop.
        if (isAutoPaused && isAutoSession && pausedIdleMs >= AUTO_STOP_AFTER_PAUSE_MS) {
            return IdleTickAction.AUTO_STOP
        }
        return IdleTickAction.NONE
    }
}
