package com.walklog.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.contracts.ExerciseRouteRequestContract
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.ActiveCaloriesBurnedRecord
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.ExerciseRouteResult
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.metadata.DataOrigin
import androidx.health.connect.client.request.AggregateGroupByDurationRequest
import androidx.health.connect.client.request.AggregateGroupByPeriodRequest
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.Period
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class MainActivity : AppCompatActivity() {

    companion object {
        const val ACTION_AUTO_START_WALK = "com.walklog.app.ACTION_AUTO_START_WALK"
        const val EXTRA_AUTO_START_WALK = "extra_auto_start_walk"
    }

    private lateinit var rootLayout: FrameLayout
    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val appUrl = "https://kig0402.github.io/walklog/"
    private var pendingAutoStartWalk: Boolean = false
    private var pageFinishedLoaded: Boolean = false

    private var healthConnectClient: HealthConnectClient? = null
    @Volatile private var hcAvailable: Boolean = false
    @Volatile private var hcHasPermissions: Boolean = false
    @Volatile private var hcGrantedSet: Set<String> = emptySet()
    private var pendingRouteSessionId: String? = null
    private var pendingStartTracking: Boolean = false
    private var pendingBackupContent: String? = null
    private var pendingBackupFilename: String = "walklog-backup.json"

    private val requiredHealthPermissions = setOf(
        HealthPermission.getReadPermission(StepsRecord::class),
        HealthPermission.getReadPermission(DistanceRecord::class),
        HealthPermission.getReadPermission(ExerciseSessionRecord::class),
        HealthPermission.getReadPermission(ActiveCaloriesBurnedRecord::class),
        "android.permission.health.READ_EXERCISE_ROUTES",
        "android.permission.health.READ_HEALTH_DATA_IN_BACKGROUND"
    )

    private val healthPermissionLauncher = registerForActivityResult(
        PermissionController.createRequestPermissionResultContract()
    ) { granted ->
        hcGrantedSet = granted
        val ok = granted.contains(HealthPermission.getReadPermission(StepsRecord::class))
        hcHasPermissions = ok
        evalJs("window.onHealthPermissionsResult && window.onHealthPermissionsResult($ok);")
    }

    private val exerciseRouteLauncher = registerForActivityResult(
        ExerciseRouteRequestContract()
    ) { route ->
        val sid = pendingRouteSessionId
        pendingRouteSessionId = null
        val obj = JSONObject()
        obj.put("sessionId", sid ?: "")
        val arr = JSONArray()
        if (route != null) {
            for (loc in route.route) {
                val pt = JSONArray()
                pt.put(loc.latitude)
                pt.put(loc.longitude)
                arr.put(pt)
            }
        }
        obj.put("route", arr)
        val escaped = JSONObject.quote(obj.toString())
        evalJs("window.onExerciseRouteResult && window.onExerciseRouteResult($escaped);")
    }

    private val autoWalkPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { _ ->
        if (AutoWalkManager.isEnabled(this)) {
            AutoWalkManager.registerTransitions(this)
        }
        evalJs("window.onAutoWalkStatusChanged && window.onAutoWalkStatusChanged();")
    }

    private val runtimePermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val locGranted = results[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            results[Manifest.permission.ACCESS_COARSE_LOCATION] == true
        if (locGranted && pendingStartTracking) {
            pendingStartTracking = false
            launchForegroundWalkService()
        } else {
            pendingStartTracking = false
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return@registerForActivityResult
        var results: Array<Uri>? = null
        if (result.resultCode == Activity.RESULT_OK && result.data != null) {
            val data = result.data!!
            val clip = data.clipData
            if (clip != null && clip.itemCount > 0) {
                results = Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
            } else if (data.data != null) {
                results = arrayOf(data.data!!)
            }
        }
        callback.onReceiveValue(results)
    }

    private val createBackupDocLauncher = registerForActivityResult(
        ActivityResultContracts.CreateDocument("application/json")
    ) { uri ->
        val content = pendingBackupContent
        val filename = pendingBackupFilename
        pendingBackupContent = null
        if (uri == null || content == null) {
            evalJs("window.onBackupExportResult && window.onBackupExportResult(false, ${JSONObject.quote("저장이 취소되었습니다.")});")
            return@registerForActivityResult
        }
        lifecycleScope.launch(Dispatchers.IO) {
            try {
                contentResolver.openOutputStream(uri)?.use { out ->
                    out.write(content.toByteArray(Charsets.UTF_8))
                    out.flush()
                }
                evalJs("window.onBackupExportResult && window.onBackupExportResult(true, ${JSONObject.quote(filename)});")
            } catch (e: Exception) {
                val msg = e.message ?: "파일 저장 실패"
                evalJs("window.onBackupExportResult && window.onBackupExportResult(false, ${JSONObject.quote(msg)});")
            }
        }
    }

    /* ---------- 매월 1일 자동 백업 (v1.1.11 / versionCode 30): Download/WalkLog/ 고정 파일명 덮어쓰기 ----------
       · 웹이 saveBackupOverwrite(folder, fileName, jsonContent) 를 1회 호출
       · Android 10+ (API 29+): MediaStore.Downloads 에서 같은 RELATIVE_PATH·DISPLAY_NAME 기존 사본을 삭제한 뒤
         IS_PENDING 으로 새로 생성해 항상 최신 1벌만 남긴다 ("(1)", "(2)" 사본 없음)
       · Android 9 이하: 공용 Downloads/WalkLog 직접 덮어쓰기(권한 없으면 앱 전용 폴더 폴백) */
    private fun sanitizeBackupFolder(folder: String, fallback: String): String {
        val cleaned = folder.trim().replace(Regex("[^A-Za-z0-9_-]"), "")
        return cleaned.ifBlank { fallback }
    }

    private fun sanitizeBackupFileName(fileName: String, fallback: String): String {
        val cleaned = fileName.trim().replace(Regex("[\\\\/:*?\"<>|]"), "_")
        return cleaned.ifBlank { fallback }
    }

    private fun saveBackupOverwriteToDownloads(folder: String, fileName: String, content: String): Boolean {
        val bytes = content.toByteArray(Charsets.UTF_8)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val relPath = Environment.DIRECTORY_DOWNLOADS + "/" + folder + "/"
                // 1) 같은 이름의 기존 항목 제거 → 덮어쓰기 (사본이 쌓이지 않음)
                try {
                    val sel = MediaStore.Downloads.RELATIVE_PATH + " = ? AND " + MediaStore.Downloads.DISPLAY_NAME + " = ?"
                    contentResolver.delete(MediaStore.Downloads.EXTERNAL_CONTENT_URI, sel, arrayOf(relPath, fileName))
                } catch (_: Exception) {}
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                    put(MediaStore.Downloads.MIME_TYPE, "application/json")
                    put(MediaStore.Downloads.RELATIVE_PATH, relPath)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return false
                val ok = try {
                    contentResolver.openOutputStream(uri)?.use { out ->
                        out.write(bytes)
                        out.flush()
                        true
                    } ?: false
                } catch (_: Exception) { false }
                if (ok) {
                    val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                    try { contentResolver.update(uri, done, null, null) } catch (_: Exception) {}
                } else {
                    try { contentResolver.delete(uri, null, null) } catch (_: Exception) {}
                }
                ok
            } else {
                val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
                @Suppress("DEPRECATION")
                val baseDir = if (granted) Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    else (getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir)
                val dir = File(baseDir, folder)
                if (!dir.exists()) dir.mkdirs()
                val dest = File(dir, fileName)
                dest.outputStream().use { out -> out.write(bytes) }
                true
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun saveBackupToDownloads(filename: String, content: String) {
        val safeName = filename.ifBlank { "walklog-backup.json" }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            lifecycleScope.launch(Dispatchers.IO) {
                try {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, "application/json")
                        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("다운로드 파일 생성 실패")
                    contentResolver.openOutputStream(uri)?.use { out ->
                        out.write(content.toByteArray(Charsets.UTF_8))
                        out.flush()
                    } ?: throw IllegalStateException("파일 쓰기 스트림 열기 실패")
                    val done = ContentValues().apply {
                        put(MediaStore.Downloads.IS_PENDING, 0)
                    }
                    contentResolver.update(uri, done, null, null)
                    evalJs("window.onBackupExportResult && window.onBackupExportResult(true, ${JSONObject.quote(safeName)});")
                } catch (_: Exception) {
                    withContext(Dispatchers.Main) {
                        pendingBackupFilename = safeName
                        pendingBackupContent = content
                        createBackupDocLauncher.launch(safeName)
                    }
                }
            }
        } else {
            runOnUiThread {
                pendingBackupFilename = safeName
                pendingBackupContent = content
                createBackupDocLauncher.launch(safeName)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        val initialDark = isSystemDarkMode()
        setSystemBarColors(dark = initialDark)

        initHealthConnect()
        attachWalkServiceCallbacks()

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(if (initialDark) Color.parseColor("#0F141C") else Color.WHITE)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(if (initialDark) Color.parseColor("#0F141C") else Color.WHITE)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = true
            settings.setGeolocationEnabled(true)
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)

            addJavascriptInterface(WalkLogBridge(), "WalkLogNative")

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    if (uri.host == "kig0402.github.io") return false
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    return true
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    pageFinishedLoaded = true
                    if (pendingAutoStartWalk) {
                        pendingAutoStartWalk = false
                        evalJs("window.onNativeAutoStartWalk && window.onNativeAutoStartWalk();")
                    }
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onGeolocationPermissionsShowPrompt(
                    origin: String?,
                    callback: GeolocationPermissions.Callback?
                ) {
                    callback?.invoke(origin, true, false)
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = filePathCallback
                    return try {
                        val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = "*/*"
                        }
                        fileChooserLauncher.launch(intent)
                        true
                    } catch (e: Exception) {
                        this@MainActivity.filePathCallback = null
                        false
                    }
                }
            }
        }

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { v, insets ->
            val sys = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            )
            v.setPadding(sys.left, sys.top, sys.right, sys.bottom)
            WindowInsetsCompat.CONSUMED
        }

        rootLayout.addView(webView)
        setContentView(rootLayout)
        setSystemBarColors(dark = initialDark)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else finish()
            }
        })

        if (intent?.getBooleanExtra(EXTRA_AUTO_START_WALK, false) == true ||
            intent?.action == ACTION_AUTO_START_WALK
        ) {
            startAutoWalkFromForegroundIntent(intent)
        }
        webView.loadUrl(appUrl)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.getBooleanExtra(EXTRA_AUTO_START_WALK, false) ||
            intent.action == ACTION_AUTO_START_WALK
        ) {
            startAutoWalkFromForegroundIntent(intent)
        }
    }

    private fun startAutoWalkFromForegroundIntent(intent: Intent?) {
        val detectedStartMs = intent?.getLongExtra(WalkTrackingService.EXTRA_DETECTED_START_MS, 0L) ?: 0L
        if (!WalkTrackingService.isRunning && AutoWalkManager.hasFineLocation(this)) {
            try {
                val svc = Intent(this, WalkTrackingService::class.java).apply {
                    action = WalkTrackingService.ACTION_START_AUTO
                    putExtra(WalkTrackingService.EXTRA_DETECTED_START_MS, detectedStartMs)
                }
                ContextCompat.startForegroundService(this, svc)
                AutoWalkManager.setLastEvent(this, "알림 탭 → 10분 시점부터 자동 산책 시작")
            } catch (_: Exception) {
                pendingAutoStartWalk = true
            }
        }
        if (pageFinishedLoaded) {
            pushTrackingSnapshotToWeb()
        } else {
            pendingAutoStartWalk = false
        }
    }

    override fun onResume() {
        super.onResume()
        refreshHealthConnectStatus()
        attachWalkServiceCallbacks()
        if (AutoWalkManager.isEnabled(this) && AutoWalkManager.hasActivityPermission(this)) {
            AutoWalkManager.registerTransitions(this)
        }
        if (WalkTrackingService.isRunning) {
            pushTrackingSnapshotToWeb()
        }
        if (AutoWalkManager.hasPendingWalks(this)) {
            evalJs("window.onNativePendingAutoWalks && window.onNativePendingAutoWalks();")
        }
        evalJs("window.onAutoWalkStatusChanged && window.onAutoWalkStatusChanged();")
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val isDark = (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        evalJs("window.onSystemThemeChanged && window.onSystemThemeChanged($isDark);")
    }

    private fun isSystemDarkMode(): Boolean {
        return (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    }

    override fun onDestroy() {
        WalkTrackingService.onPointCallback = null
        WalkTrackingService.onStepCallback = null
        WalkTrackingService.onAutoSavedCallback = null
        WalkTrackingService.onPauseStateCallback = null
        WalkTrackingService.onAutoRecordingStartedCallback = null
        super.onDestroy()
    }

    private fun attachWalkServiceCallbacks() {
        WalkTrackingService.onPointCallback = { lat, lng, acc ->
            evalJs("window.onNativeLocationUpdate && window.onNativeLocationUpdate($lat, $lng, $acc);")
        }
        WalkTrackingService.onStepCallback = { stepCount ->
            evalJs("window.onNativeStepDelta && window.onNativeStepDelta($stepCount);")
        }
        WalkTrackingService.onAutoSavedCallback = {
            evalJs("window.onNativePendingAutoWalks && window.onNativePendingAutoWalks();")
        }
        WalkTrackingService.onPauseStateCallback = { paused, autoPaused, autoSession ->
            evalJs("window.onNativePauseStateChanged && window.onNativePauseStateChanged($paused, $autoPaused, $autoSession);")
        }
        WalkTrackingService.onAutoRecordingStartedCallback = {
            // Auto walk started (minute-10 promotion from pre-buffer, or fallback start):
            // JS attaches the live walk UI with the 0~10 min route buffers.
            pushTrackingSnapshotToWeb()
            evalJs("window.onAutoWalkStatusChanged && window.onAutoWalkStatusChanged();")
        }
    }

    private fun pushTrackingSnapshotToWeb() {
        val snap = JSONObject.quote(WalkTrackingService.getSnapshotJson())
        evalJs("window.onNativeTrackingSnapshot && window.onNativeTrackingSnapshot($snap);")
    }

    private fun setSystemBarColors(dark: Boolean) {
        val bg = if (dark) Color.parseColor("#0F141C") else Color.WHITE
        @Suppress("DEPRECATION")
        window.statusBarColor = bg
        @Suppress("DEPRECATION")
        window.navigationBarColor = bg
        window.decorView.setBackgroundColor(bg)
        if (::rootLayout.isInitialized) rootLayout.setBackgroundColor(bg)
        if (::webView.isInitialized) webView.setBackgroundColor(bg)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !dark
    }

    private fun initHealthConnect() {
        val status = HealthConnectClient.getSdkStatus(this)
        hcAvailable = status == HealthConnectClient.SDK_AVAILABLE
        if (hcAvailable) {
            healthConnectClient = HealthConnectClient.getOrCreate(this)
            refreshHealthConnectStatus()
        }
    }

    private fun refreshHealthConnectStatus() {
        val client = healthConnectClient ?: return
        lifecycleScope.launch {
            try {
                val granted = client.permissionController.getGrantedPermissions()
                hcGrantedSet = granted
                hcHasPermissions = granted.contains(HealthPermission.getReadPermission(StepsRecord::class))
            } catch (_: Exception) {
                hcGrantedSet = emptySet()
                hcHasPermissions = false
            }
            if (pageFinishedLoaded) {
                evalJs("window.onHealthStatusRefreshed && window.onHealthStatusRefreshed();")
            }
        }
    }

    private fun evalJs(script: String) {
        runOnUiThread {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    // ---------------- Health Connect Sync ----------------
    private fun performHealthSync(daysBack: Int) {
        val client = healthConnectClient
        if (client == null) {
            val err = JSONObject().put("error", "헬스 커넥트를 사용할 수 없습니다.").toString()
            evalJs("window.onHealthDataSynced && window.onHealthDataSynced(${JSONObject.quote(err)});")
            return
        }

        lifecycleScope.launch(Dispatchers.IO) {
            try {
                val zone = ZoneId.systemDefault()
                val today = LocalDate.now(zone)
                val startDate = today.minusDays((daysBack - 1).coerceAtLeast(1).toLong())
                val startLdt = startDate.atStartOfDay()
                // Use tomorrow 00:00 so Period.ofDays(1) aligns cleanly to midnight and never clips Samsung Health interval buckets
                val endLdt = today.plusDays(1).atStartOfDay()

                val dayMap = linkedMapOf<String, MutableMap<String, Any>>()

                // 1. Daily aggregated Steps, Distance, Active Calories
                // Refresh granted permissions right before syncing so hcGrantedSet is never stale
                val grantedNow = try {
                    client.permissionController.getGrantedPermissions().also {
                        hcGrantedSet = it
                        hcHasPermissions = it.contains(HealthPermission.getReadPermission(StepsRecord::class))
                    }
                } catch (_: Exception) {
                    hcGrantedSet
                }
                // Only request ActiveCaloriesBurnedRecord metric if permission is granted to avoid SecurityException
                val hasActiveCalPerm = grantedNow.contains(
                    HealthPermission.getReadPermission(ActiveCaloriesBurnedRecord::class)
                )
                val dailyMetrics = buildSet {
                    add(StepsRecord.COUNT_TOTAL)
                    add(DistanceRecord.DISTANCE_TOTAL)
                    if (hasActiveCalPerm) {
                        add(ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL)
                    }
                }
                // Prefer Samsung Health exclusively to prevent cross-app double counting in Health Connect
                val shealthFilter = setOf(DataOrigin("com.sec.android.app.shealth"))
                val shealthResp = try {
                    client.aggregateGroupByPeriod(
                        AggregateGroupByPeriodRequest(
                            metrics = dailyMetrics,
                            timeRangeFilter = TimeRangeFilter.between(startLdt, endLdt),
                            timeRangeSlicer = Period.ofDays(1),
                            dataOriginFilter = shealthFilter
                        )
                    )
                } catch (_: Exception) {
                    emptyList()
                }

                for (bucket in shealthResp) {
                    val dateKey = bucket.startTime.toLocalDate().toString()
                    val steps = bucket.result[StepsRecord.COUNT_TOTAL] ?: 0L
                    val distMeters = bucket.result[DistanceRecord.DISTANCE_TOTAL]?.inMeters ?: 0.0
                    val kcal = if (hasActiveCalPerm) {
                        bucket.result[ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL]?.inKilocalories ?: 0.0
                    } else {
                        0.0
                    }
                    if (steps > 0L || distMeters > 0.0) {
                        dayMap[dateKey] = mutableMapOf(
                            "date" to dateKey,
                            "steps" to steps,
                            "distanceKm" to (distMeters / 1000.0),
                            "calories" to kcal.toInt(),
                            "durationMin" to 0
                        )
                    }
                }

                // Fallback to unfiltered Health Connect aggregation:
                // - Add dates with no Samsung Health entry
                // - For existing Samsung Health dates, NEVER overwrite steps, only backfill missing distance/calories
                val aggResponse = client.aggregateGroupByPeriod(
                    AggregateGroupByPeriodRequest(
                        metrics = dailyMetrics,
                        timeRangeFilter = TimeRangeFilter.between(startLdt, endLdt),
                        timeRangeSlicer = Period.ofDays(1)
                    )
                )

                for (bucket in aggResponse) {
                    val dateKey = bucket.startTime.toLocalDate().toString()
                    val steps = bucket.result[StepsRecord.COUNT_TOTAL] ?: 0L
                    val distMeters = bucket.result[DistanceRecord.DISTANCE_TOTAL]?.inMeters ?: 0.0
                    val kcal = if (hasActiveCalPerm) {
                        bucket.result[ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL]?.inKilocalories ?: 0.0
                    } else {
                        0.0
                    }
                    val existing = dayMap[dateKey]
                    if (existing != null) {
                        val curDist = (existing["distanceKm"] as? Double) ?: 0.0
                        val curKcal = (existing["calories"] as? Int) ?: 0
                        if (curDist <= 0.0 && distMeters > 0.0) {
                            existing["distanceKm"] = distMeters / 1000.0
                        }
                        if (curKcal <= 0 && kcal.toInt() > 0) {
                            existing["calories"] = kcal.toInt()
                        }
                        continue
                    }
                    if (steps > 0L || distMeters > 0.0) {
                        dayMap[dateKey] = mutableMapOf(
                            "date" to dateKey,
                            "steps" to steps,
                            "distanceKm" to (distMeters / 1000.0),
                            "calories" to kcal.toInt(),
                            "durationMin" to 0
                        )
                    }
                }

                // 2. Exercise sessions (walking / hiking / running) & GPS routes
                val startInstant = startDate.atStartOfDay(zone).toInstant()
                val endInstant = today.plusDays(1).atStartOfDay(zone).toInstant()

                // 1b. Hourly Steps & Distance for the last 30 days (granular records only; skip full-day summaries to avoid flat 24h smearing)
                val hourlyStepsMap = hashMapOf<String, LongArray>()
                val hourlyDistMap = hashMapOf<String, DoubleArray>()
                try {
                    val hourlyStartInstant = today.minusDays(29).atStartOfDay(zone).toInstant()
                    val rawStepRecs = client.readRecords(
                        ReadRecordsRequest(
                            recordType = StepsRecord::class,
                            timeRangeFilter = TimeRangeFilter.between(hourlyStartInstant, endInstant)
                        )
                    )
                    for (sr in rawStepRecs.records) {
                        val spanMin = Duration.between(sr.startTime, sr.endTime).toMinutes()
                        if (spanMin > 180L || sr.count <= 0L) continue
                        val hLdt = LocalDateTime.ofInstant(sr.startTime, zone)
                        val dk = hLdt.toLocalDate().toString()
                        val hr = hLdt.hour.coerceIn(0, 23)
                        val sArr = hourlyStepsMap.getOrPut(dk) { LongArray(24) }
                        sArr[hr] += sr.count
                    }
                    val rawDistRecs = client.readRecords(
                        ReadRecordsRequest(
                            recordType = DistanceRecord::class,
                            timeRangeFilter = TimeRangeFilter.between(hourlyStartInstant, endInstant)
                        )
                    )
                    for (dr in rawDistRecs.records) {
                        val spanMin = Duration.between(dr.startTime, dr.endTime).toMinutes()
                        val km = dr.distance.inMeters / 1000.0
                        if (spanMin > 180L || km <= 0.0) continue
                        val hLdt = LocalDateTime.ofInstant(dr.startTime, zone)
                        val dk = hLdt.toLocalDate().toString()
                        val hr = hLdt.hour.coerceIn(0, 23)
                        val dArr = hourlyDistMap.getOrPut(dk) { DoubleArray(24) }
                        dArr[hr] += km
                    }
                } catch (_: Exception) {
                }

                val sessionsResp = client.readRecords(
                    ReadRecordsRequest(
                        recordType = ExerciseSessionRecord::class,
                        timeRangeFilter = TimeRangeFilter.between(startInstant, endInstant)
                    )
                )

                val sessionsArr = JSONArray()
                val isoFmt = DateTimeFormatter.ISO_LOCAL_DATE_TIME

                for (rec in sessionsResp.records) {
                    val type = rec.exerciseType
                    val isWalkLike = type == ExerciseSessionRecord.EXERCISE_TYPE_WALKING ||
                        type == ExerciseSessionRecord.EXERCISE_TYPE_HIKING ||
                        type == ExerciseSessionRecord.EXERCISE_TYPE_RUNNING ||
                        type == ExerciseSessionRecord.EXERCISE_TYPE_OTHER_WORKOUT
                    if (!isWalkLike) continue

                    val sLdt = LocalDateTime.ofInstant(rec.startTime, zone)
                    val eLdt = LocalDateTime.ofInstant(rec.endTime, zone)
                    val dateKey = sLdt.toLocalDate().toString()
                    val durMin = Duration.between(rec.startTime, rec.endTime).toMinutes().coerceAtLeast(1).toInt()

                    // Add session duration to day total
                    val dEntry = dayMap[dateKey]
                    if (dEntry != null) {
                        val prevDur = (dEntry["durationMin"] as? Int) ?: 0
                        dEntry["durationMin"] = prevDur + durMin
                    }

                    // Aggregate steps & distance for this specific session window
                    var sessSteps = 0L
                    var sessDistKm = 0.0
                    try {
                        val sAgg = client.aggregate(
                            androidx.health.connect.client.request.AggregateRequest(
                                metrics = setOf(StepsRecord.COUNT_TOTAL, DistanceRecord.DISTANCE_TOTAL),
                                timeRangeFilter = TimeRangeFilter.between(rec.startTime, rec.endTime)
                            )
                        )
                        sessSteps = sAgg[StepsRecord.COUNT_TOTAL] ?: 0L
                        sessDistKm = (sAgg[DistanceRecord.DISTANCE_TOTAL]?.inMeters ?: 0.0) / 1000.0

                        // Samsung Health often writes StepsRecord in hourly buckets extending past rec.endTime,
                        // causing strict between(start, end) aggregation to undercount workout steps.
                        val minPlausibleSteps = if (sessDistKm >= 0.2) (sessDistKm * 900.0).toLong() else 0L
                        if (sessSteps < minPlausibleSteps) {
                            val padStart = rec.startTime.minusSeconds(3600)
                            val padEnd = rec.endTime.plusSeconds(3600)
                            val rawSteps = client.readRecords(
                                ReadRecordsRequest(
                                    recordType = StepsRecord::class,
                                    timeRangeFilter = TimeRangeFilter.between(padStart, padEnd)
                                )
                            )
                            var prorated = 0.0
                            val sStartMs = rec.startTime.toEpochMilli()
                            val sEndMs = rec.endTime.toEpochMilli()
                            for (sr in rawSteps.records) {
                                val rStart = sr.startTime.toEpochMilli()
                                val rEnd = sr.endTime.toEpochMilli()
                                val ovStart = maxOf(sStartMs, rStart)
                                val ovEnd = minOf(sEndMs, rEnd)
                                if (ovEnd > ovStart && rEnd > rStart) {
                                    val ratio = (ovEnd - ovStart).toDouble() / (rEnd - rStart).toDouble()
                                    prorated += sr.count * ratio
                                }
                            }
                            val proratedLong = prorated.toLong()
                            if (proratedLong > sessSteps) sessSteps = proratedLong
                            if (sessSteps < minPlausibleSteps) {
                                sessSteps = kotlin.math.round((sessDistKm * 1000.0) / 0.70).toLong()
                            }
                        }
                    } catch (_: Exception) {
                    }

                    val routeArr = JSONArray()
                    var consentRequired = false
                    when (val rr = rec.exerciseRouteResult) {
                        is ExerciseRouteResult.Data -> {
                            for (loc in rr.exerciseRoute.route) {
                                val pt = JSONArray()
                                pt.put(loc.latitude)
                                pt.put(loc.longitude)
                                routeArr.put(pt)
                            }
                        }
                        is ExerciseRouteResult.ConsentRequired -> {
                            consentRequired = true
                        }
                        else -> {}
                    }

                    val title = rec.title?.takeIf { it.isNotBlank() } ?: when (type) {
                        ExerciseSessionRecord.EXERCISE_TYPE_HIKING -> "하이킹 · 산책"
                        ExerciseSessionRecord.EXERCISE_TYPE_RUNNING -> "러닝 · 걷기"
                        else -> "삼성 건강 걷기"
                    }

                    val sObj = JSONObject()
                    sObj.put("id", rec.metadata.id)
                    sObj.put("date", dateKey)
                    sObj.put("startTime", sLdt.format(isoFmt))
                    sObj.put("endTime", eLdt.format(isoFmt))
                    sObj.put("title", title)
                    sObj.put("steps", sessSteps)
                    sObj.put("distanceKm", sessDistKm)
                    sObj.put("durationMin", durMin)
                    sObj.put("route", routeArr)
                    sObj.put("consentRequired", consentRequired)
                    sessionsArr.put(sObj)
                }

                val daysArr = JSONArray()
                for ((dk, v) in dayMap) {
                    val dObj = JSONObject()
                    dObj.put("date", v["date"])
                    dObj.put("steps", v["steps"])
                    dObj.put("distanceKm", v["distanceKm"])
                    dObj.put("calories", v["calories"])
                    dObj.put("durationMin", v["durationMin"])
                    hourlyStepsMap[dk]?.let { hArr ->
                        val jsH = JSONArray()
                        for (c in hArr) jsH.put(c)
                        dObj.put("hourlySteps", jsH)
                    }
                    hourlyDistMap[dk]?.let { hdArr ->
                        val jsHd = JSONArray()
                        for (c in hdArr) jsHd.put(kotlin.math.round(c * 100.0) / 100.0)
                        dObj.put("hourlyDistKm", jsHd)
                    }
                    daysArr.put(dObj)
                }

                // Mirror today's synced Samsung Health stats directly to home screen widget
                val todayKey = today.toString()
                val todayEntry = dayMap[todayKey]
                if (todayEntry != null) {
                    val tSteps = (todayEntry["steps"] as? Long) ?: 0L
                    val tDist = (todayEntry["distanceKm"] as? Double) ?: ((tSteps * 0.72) / 1000.0)
                    val tDur = ((todayEntry["durationMin"] as? Int) ?: 0).let {
                        if (it > 0) it else (tSteps / 105L).toInt()
                    }
                    WalkWidgetStore.saveToday(applicationContext, todayKey, tSteps, tDist, tDur)
                    WalkWidgetProvider.updateAll(applicationContext)
                }

                val payload = JSONObject()
                payload.put("days", daysArr)
                payload.put("sessions", sessionsArr)

                withContext(Dispatchers.Main) {
                    val quoted = JSONObject.quote(payload.toString())
                    evalJs("window.onHealthDataSynced && window.onHealthDataSynced($quoted);")
                }
            } catch (e: Exception) {
                val err = JSONObject().put("error", e.message ?: "알 수 없는 오류").toString()
                withContext(Dispatchers.Main) {
                    evalJs("window.onHealthDataSynced && window.onHealthDataSynced(${JSONObject.quote(err)});")
                }
            }
        }
    }

    // ---------------- Live GPS & Step Tracking (Foreground Service) ----------------
    private fun startLiveTrackingInternal() {
        val needed = mutableListOf<String>()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION)
            needed.add(Manifest.permission.ACCESS_COARSE_LOCATION)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACTIVITY_RECOGNITION) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.ACTIVITY_RECOGNITION)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (needed.isNotEmpty()) {
            pendingStartTracking = true
            runtimePermLauncher.launch(needed.toTypedArray())
        } else {
            launchForegroundWalkService()
        }
    }

    private fun launchForegroundWalkService() {
        attachWalkServiceCallbacks()
        val intent = Intent(this, WalkTrackingService::class.java).apply {
            action = WalkTrackingService.ACTION_START
        }
        ContextCompat.startForegroundService(this, intent)
    }

    private fun sendWalkServiceAction(actionName: String) {
        val intent = Intent(this, WalkTrackingService::class.java).apply {
            action = actionName
        }
        try { startService(intent) } catch (_: Exception) {}
    }

    private fun stopLiveTrackingInternal() {
        pushTrackingSnapshotToWeb()
        val intent = Intent(this, WalkTrackingService::class.java).apply {
            action = WalkTrackingService.ACTION_STOP
        }
        try { startService(intent) } catch (_: Exception) {}
    }

    // ---------------- JS Bridge ----------------
    inner class WalkLogBridge {
        @JavascriptInterface
        fun getHealthConnectStatus(): String {
            val granted = hcGrantedSet
            val perms = JSONObject().apply {
                put("steps", granted.contains(HealthPermission.getReadPermission(StepsRecord::class)))
                put("distance", granted.contains(HealthPermission.getReadPermission(DistanceRecord::class)))
                put("exercise", granted.contains(HealthPermission.getReadPermission(ExerciseSessionRecord::class)))
                put("calories", granted.contains(HealthPermission.getReadPermission(ActiveCaloriesBurnedRecord::class)))
                put("routes", granted.contains("android.permission.health.READ_EXERCISE_ROUTES"))
            }
            return JSONObject().apply {
                put("available", hcAvailable)
                put("hasPermissions", hcHasPermissions)
                put("permissions", perms)
            }.toString()
        }

        @JavascriptInterface
        fun requestHealthPermissions() {
            runOnUiThread {
                if (!hcAvailable) {
                    openHealthConnectSettings()
                    return@runOnUiThread
                }
                healthPermissionLauncher.launch(requiredHealthPermissions)
            }
        }

        @JavascriptInterface
        fun openHealthConnectSettings() {
            runOnUiThread {
                try {
                    startActivity(Intent(HealthConnectClient.ACTION_HEALTH_CONNECT_SETTINGS))
                } catch (_: Exception) {
                    val intent = Intent(android.provider.Settings.ACTION_SETTINGS)
                    startActivity(intent)
                }
            }
        }

        @JavascriptInterface
        fun syncHealthData(daysBack: Int) {
            performHealthSync(daysBack.coerceIn(7, 365))
        }

        @JavascriptInterface
        fun requestExerciseRoute(sessionId: String) {
            runOnUiThread {
                pendingRouteSessionId = sessionId
                try {
                    exerciseRouteLauncher.launch(sessionId)
                } catch (_: Exception) {
                    pendingRouteSessionId = null
                }
            }
        }

        @JavascriptInterface
        fun startLiveTracking() {
            runOnUiThread { startLiveTrackingInternal() }
        }

        @JavascriptInterface
        fun pauseLiveTracking() {
            runOnUiThread { sendWalkServiceAction(WalkTrackingService.ACTION_PAUSE) }
        }

        @JavascriptInterface
        fun resumeLiveTracking() {
            runOnUiThread { sendWalkServiceAction(WalkTrackingService.ACTION_RESUME) }
        }

        @JavascriptInterface
        fun stopLiveTracking() {
            runOnUiThread { stopLiveTrackingInternal() }
        }

        @JavascriptInterface
        fun getTrackingSnapshot(): String {
            return WalkTrackingService.getSnapshotJson()
        }

        @JavascriptInterface
        fun isSystemDark(): Boolean {
            return isSystemDarkMode()
        }

        @JavascriptInterface
        fun setSystemBarTheme(dark: Boolean) {
            runOnUiThread { setSystemBarColors(dark) }
        }

        @JavascriptInterface
        fun exportBackupJson(filename: String, content: String) {
            saveBackupToDownloads(filename, content)
        }

        /**
         * 매월 1일 자동 백업 / [지금 JSON 덮어쓰기 백업] 용 — Download/WalkLog/walklog-latest-backup.json
         * 고정 파일명으로 기존 사본을 지우고 새로 써서 항상 최신 1벌만 유지한다. (v1.1.11+)
         * @return true 저장 성공, false 실패
         */
        @JavascriptInterface
        fun saveBackupOverwrite(folder: String, fileName: String, jsonContent: String): Boolean {
            val safeFolder = sanitizeBackupFolder(folder, "WalkLog")
            val safeName = sanitizeBackupFileName(fileName, "walklog-latest-backup.json")
            return saveBackupOverwriteToDownloads(safeFolder, safeName, jsonContent)
        }

        @JavascriptInterface
        fun updateWidgetSummary(date: String, steps: Long, distKm: Double, durationMin: Int) {
            WalkWidgetStore.saveToday(applicationContext, date, steps, distKm, durationMin)
            WalkWidgetProvider.updateAll(applicationContext)
        }

        @JavascriptInterface
        fun getAutoWalkStatus(): String {
            return JSONObject().apply {
                put("enabled", AutoWalkManager.isEnabled(applicationContext))
                put("prebuffering", WalkTrackingService.isPrebuffering)
                put("recording", WalkTrackingService.isRunning && !WalkTrackingService.isPrebuffering)
                put("hasActivityPerm", AutoWalkManager.hasActivityPermission(applicationContext))
                put("hasFineLocation", AutoWalkManager.hasFineLocation(applicationContext))
                put("hasBgLocation", AutoWalkManager.hasBackgroundLocation(applicationContext))
                put("hasBatteryExemption", AutoWalkManager.isIgnoringBatteryOptimizations(applicationContext))
                put("lastEvent", AutoWalkManager.getLastEvent(applicationContext))
                put("inTimeWindow", KoreanHolidays.isWithinAutoWalkWindow())
                put("windowLabel", KoreanHolidays.getTodayWindowLabel())
            }.toString()
        }

        @JavascriptInterface
        fun setAutoWalkEnabled(enabled: Boolean) {
            runOnUiThread {
                AutoWalkManager.setEnabled(applicationContext, enabled)
                if (enabled) {
                    val needed = mutableListOf<String>()
                    if (!AutoWalkManager.hasActivityPermission(applicationContext) &&
                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                    ) {
                        needed.add(Manifest.permission.ACTIVITY_RECOGNITION)
                    }
                    if (!AutoWalkManager.hasFineLocation(applicationContext)) {
                        needed.add(Manifest.permission.ACCESS_FINE_LOCATION)
                        needed.add(Manifest.permission.ACCESS_COARSE_LOCATION)
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                        ContextCompat.checkSelfPermission(applicationContext, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                    ) {
                        needed.add(Manifest.permission.POST_NOTIFICATIONS)
                    }
                    if (needed.isNotEmpty()) {
                        autoWalkPermLauncher.launch(needed.toTypedArray())
                    }
                }
                evalJs("window.onAutoWalkStatusChanged && window.onAutoWalkStatusChanged();")
            }
        }

        @JavascriptInterface
        fun openAppLocationSettings() {
            runOnUiThread {
                try {
                    val intent = Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                        data = Uri.fromParts("package", packageName, null)
                    }
                    startActivity(intent)
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun requestIgnoreBatteryOptimizations() {
            runOnUiThread {
                try {
                    val intent = Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:$packageName")
                    }
                    startActivity(intent)
                } catch (_: Exception) {
                    try {
                        startActivity(Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    } catch (_: Exception) {
                    }
                }
            }
        }

        @JavascriptInterface
        fun consumePendingAutoWalks(): String {
            return AutoWalkManager.consumePendingWalksJson(applicationContext)
        }

        @JavascriptInterface
        fun hardReload() {
            runOnUiThread {
                webView.clearCache(true)
                webView.loadUrl("$appUrl?t=${System.currentTimeMillis()}")
            }
        }
    }
}
