package com.walklog.app

import android.os.Bundle
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity

class PermissionsRationaleActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AlertDialog.Builder(this)
            .setTitle("산책로그 헬스 커넥트 권한 안내")
            .setMessage(
                "산책로그는 삼성 헬스(헬스 커넥트)의 걸음 수, 이동 거리, 걷기 운동 세션 및 운동 경로(GPS)를 읽어 " +
                "사용자의 일별·주간·월간 통계, 달력 달성 표시 및 산책 지도를 표시합니다.\n\n" +
                "모든 건강 및 위치 데이터는 사용자의 기기 내부에만 저장되며 외부 서버로 전송되지 않습니다."
            )
            .setPositiveButton("확인") { _, _ -> finish() }
            .setOnCancelListener { finish() }
            .show()
    }
}
