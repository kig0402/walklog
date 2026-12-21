package com.walklog.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.google.android.gms.location.ActivityTransition
import com.google.android.gms.location.ActivityTransitionResult
import com.google.android.gms.location.DetectedActivity

class AutoWalkTransitionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_ACTIVITY_TRANSITION = "com.walklog.app.ACTION_ACTIVITY_TRANSITION"
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_ACTIVITY_TRANSITION) return
        if (!ActivityTransitionResult.hasResult(intent)) return
        val result = ActivityTransitionResult.extractResult(intent) ?: return

        for (event in result.transitionEvents) {
            val type = event.activityType
            val trans = event.transitionType
            if ((type == DetectedActivity.WALKING || type == DetectedActivity.RUNNING) &&
                trans == ActivityTransition.ACTIVITY_TRANSITION_ENTER
            ) {
                AutoWalkManager.onWalkEntered(context)
            } else if ((type == DetectedActivity.WALKING || type == DetectedActivity.RUNNING) &&
                trans == ActivityTransition.ACTIVITY_TRANSITION_EXIT
            ) {
                AutoWalkManager.onWalkExitedOrStill(context)
            } else if (type == DetectedActivity.STILL &&
                trans == ActivityTransition.ACTIVITY_TRANSITION_ENTER
            ) {
                AutoWalkManager.onWalkExitedOrStill(context)
            }
        }
    }
}
