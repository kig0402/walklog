(() => {
  'use strict';

  const STORAGE_KEY = 'walklog_data_v1';
  const SETTINGS_KEY = 'walklog_settings_v2';
  const STRIDE_METERS = 0.72;
  // 화면 왼쪽 끝 이 영역에서 시작한 오른쪽 드래그는 '뒤로가기' 제스처로 처리한다
  const BACK_EDGE_ZONE_PX = 32;

  const defaultSettings = {
    theme: 'system', // 'system' | 'light' | 'dark'
    fontScale: 'normal', // 'normal' | 'large' | 'xlarge'
    circleSteps: 10000,
    triangleSteps: 5000,
    xSteps: 2000,
    demoLoaded: false
  };

  let settings = loadJSON(SETTINGS_KEY, defaultSettings);
  let store = loadJSON(STORAGE_KEY, {
    days: {},
    sessions: [],
    lastSync: null
  });

  // UI state
  let currentTab = 'today';
  let todayViewOffset = 0; // 0 = today, -1 = yesterday, -2 = 2 days ago...
  let statPeriod = 'daily';
  let statOffset = 0;
  let statItems = [];
  let statSelectedIdx = -1;
  let statMapProvider = null; // 'kakao' | 'leaflet'
  let statKakaoMap = null;
  let statKakaoLoading = false;
  let statKakaoOverlays = [];
  let statLeafletMap = null;
  let statLeafletGroup = null;
  let statMapIsSkyview = false;
  let statMapPeriod = 'daily';
  let statMapAnchorDate = new Date();
  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth();
  let calViewMode = settings.calViewMode || 'month'; // 'month' | 'agenda'
  let selectedDate = toDateKey(new Date());

  // Map state (Kakao Map primary, Leaflet fallback)
  let mapProvider = null; // 'kakao' | 'leaflet'
  let kakaoMap = null;
  let kakaoSdkLoading = false;
  let kakaoRouteOverlays = [];
  let kakaoUserOverlays = [];
  let kakaoIsSkyview = false;
  let kakaoLivePolyline = null;
  let map = null;
  let routeLayerGroup = null;
  let userLocLayer = null;
  let lastKnownUserLoc = null; // [lat, lng, accuracy]
  let livePolyline = null;
  let selectedRouteId = null;

  // Live walk state
  let liveWalk = {
    active: false,
    paused: false,
    autoSession: false,
    startTime: 0,
    elapsedSec: 0,
    timerId: null,
    geoWatchId: null,
    points: [],
    distanceM: 0,
    steps: 0
  };

  // 실시간 산책 이중 종료(카운터 재등장) 방지 가드:
  // 네이티브 stopLiveTracking()은 ACTION_STOP 처리 직전에 active:true 스냅샷을 비동기로 한 번 더 보내온다.
  // 방금 종료한 세션의 startTime과 종료 요청 시각을 기억해 이 지연 스냅샷을 새 산책으로 오인하지 않는다.
  const STOP_SNAPSHOT_COOLDOWN_MS = 10000;
  const STOP_SNAPSHOT_SAME_START_TOLERANCE_MS = 5000; // JS Date.now()와 네이티브 startTimeMs 사이의 수 ms 오차 허용
  let lastStoppedSessionStartMs = null;
  let lastStopRequestedAtMs = 0;

  const isNative = () => typeof window.WalkLogNative !== 'undefined';
  // 외부 Android WebView(예: 라이프 스탬프 인앱 브라우저)도 시스템 바 인셋을 자체적으로 그리므로
  // env(safe-area-inset-*)를 한 번 더 적용하지 않는다. iOS WKWebView는 Android가 아니므로 제외된다.
  const isAndroidWebView = () => {
    const ua = navigator.userAgent || '';
    if (!/Android/i.test(ua)) return false;
    return /\bwv\b/i.test(ua) || (/Version\/[\d.]+/i.test(ua) && /Chrome\/\d+/i.test(ua));
  };

  // ---------------- Utilities ----------------
  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return structuredClone(fallback);
      return Object.assign(structuredClone(fallback), JSON.parse(raw));
    } catch {
      return structuredClone(fallback);
    }
  }

  function saveStore(skipCloud = false) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    if (!skipCloud && typeof scheduleFirebaseSync === 'function') {
      scheduleFirebaseSync();
    }
  }

  function saveSettings(skipCloud = false) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    if (!skipCloud && typeof scheduleFirebaseSync === 'function') {
      scheduleFirebaseSync();
    }
  }

  function buildBackupPayload() {
    return JSON.stringify({ settings, store }, null, 2);
  }

  /* ---------- 매월 1일 자동 백업 (Download/WalkLog/walklog-latest-backup.json 덮어쓰기) ----------
     · Asia/Seoul 기준 YYYY-MM 이 localStorage 의 walklog_lastAutoBackupMonth 와 다를 때
       앱 실행 · 포그라운드 복귀 · 데이터 로드 완료 시 조용히 1회 자동 백업(월 1회)
     · 실제 산책 기록이 1건 이상 있을 때만 실행 (빈 데이터로 덮어쓰기 방지)
     · 성공 시에만 lastAutoBackupMonth = YYYY-MM 저장 + 은은한 완료 토스트
     · 네이티브 브리지(window.WalkLogNative.saveBackupOverwrite)가 없으면 수동 버튼은 일반 다운로드로 폴백 */
  const AUTO_BACKUP_FOLDER = 'WalkLog';
  const AUTO_BACKUP_FILE = 'walklog-latest-backup.json';
  const AUTO_BACKUP_PATH = `Download/${AUTO_BACKUP_FOLDER}/${AUTO_BACKUP_FILE}`;
  const AUTO_BACKUP_MONTH_KEY = 'walklog_lastAutoBackupMonth';
  const AUTO_BACKUP_ON_KEY = 'walklog_autoBackupMonthly';
  const AUTO_BACKUP_INFO_KEY = 'walklog_lastAutoBackupInfo';
  let autoBackupRunning = false;
  let autoBackupCheckTimer = null;

  function seoulYearMonth(date = new Date()) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).formatToParts(date);
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      if (y && m) return `${y}-${m}`;
    } catch {}
    const k = new Date(date.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  function isAutoBackupEnabled() {
    try { return localStorage.getItem(AUTO_BACKUP_ON_KEY) !== '0'; } catch { return true; }
  }
  function setAutoBackupEnabled(on) {
    try { localStorage.setItem(AUTO_BACKUP_ON_KEY, on ? '1' : '0'); } catch {}
  }
  function getLastAutoBackupMonth() {
    try { return localStorage.getItem(AUTO_BACKUP_MONTH_KEY) || ''; } catch { return ''; }
  }
  function setLastAutoBackupMonth(ym) {
    try { localStorage.setItem(AUTO_BACKUP_MONTH_KEY, ym); } catch {}
  }
  function getLastAutoBackupInfo() {
    try { return JSON.parse(localStorage.getItem(AUTO_BACKUP_INFO_KEY) || 'null'); } catch { return null; }
  }
  function saveLastAutoBackupInfo(obj) {
    try { localStorage.setItem(AUTO_BACKUP_INFO_KEY, JSON.stringify(obj)); } catch {}
  }
  function formatBackupStamp(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      }).format(d);
    } catch { return d.toLocaleString('ko-KR'); }
  }
  function nativeBackupBridge() {
    const nb = window.WalkLogNative;
    if (!nb || typeof nb.saveBackupOverwrite !== 'function') return null;
    return nb;
  }
  // 실제 기록(샘플 제외)이 1건 이상 있는지 — 빈 데이터/샘플만 있는 상태의 덮어쓰기 방지
  function hasRealWalkData() {
    const sessions = Array.isArray(store.sessions) ? store.sessions : [];
    if (sessions.some((s) => s && s.source !== 'demo' && !String(s.id || '').startsWith('demo-'))) return true;
    const days = store.days && typeof store.days === 'object' ? Object.values(store.days) : [];
    return days.some((d) => d && d.source !== 'demo' && (
      Number(d.steps || 0) > 0 || Number(d.distanceKm || 0) > 0 || Number(d.durationMin || 0) > 0 || String(d.memo || '').trim() !== ''
    ));
  }
  function updateAutoBackupSettingsUI() {
    const chk = document.getElementById('chkAutoBackupMonthly');
    if (chk) chk.checked = isAutoBackupEnabled();
    const infoEl = document.getElementById('autoBackupLastInfo');
    if (!infoEl) return;
    const info = getLastAutoBackupInfo();
    const lines = [];
    if (info && info.at) {
      const label = info.trigger === 'manual' ? '최근 수동 백업' : '최근 자동 백업';
      lines.push(`${label}: ${formatBackupStamp(info.at)} · ${info.path || AUTO_BACKUP_PATH}`);
    } else {
      lines.push('최근 자동 백업 기록이 아직 없어요.');
    }
    if (!nativeBackupBridge()) {
      lines.push('이 환경에서는 [지금 JSON 덮어쓰기 백업]을 누르면 일반 다운로드로 저장돼요. (Android APK에서 Download/WalkLog 덮어쓰기 지원)');
    } else if (!isAutoBackupEnabled()) {
      lines.push('매월 1일 자동 백업이 꺼져 있어요.');
    }
    infoEl.textContent = lines.join(' ');
  }
  // 네이티브 Download/WalkLog/ 고정 파일명 덮어쓰기 저장 (브리지 1회 호출)
  function writeNativeBackup(trigger) {
    const nb = nativeBackupBridge();
    if (!nb || autoBackupRunning || !hasRealWalkData()) return false;
    autoBackupRunning = true;
    try {
      const jsonText = buildBackupPayload();
      JSON.parse(jsonText); // 유효한 JSON 인지 확인
      const ok = nb.saveBackupOverwrite(AUTO_BACKUP_FOLDER, AUTO_BACKUP_FILE, jsonText) === true;
      if (ok) {
        saveLastAutoBackupInfo({ at: new Date().toISOString(), path: AUTO_BACKUP_PATH, trigger, month: seoulYearMonth() });
        updateAutoBackupSettingsUI();
      }
      return ok;
    } catch {
      return false;
    } finally {
      autoBackupRunning = false;
    }
  }
  function maybeRunMonthlyAutoBackup() {
    if (!nativeBackupBridge()) return false;
    if (!isAutoBackupEnabled()) return false;
    if (autoBackupRunning) return false;
    if (!hasRealWalkData()) return false;
    const ym = seoulYearMonth();
    if (getLastAutoBackupMonth() === ym) return false;
    const ok = writeNativeBackup('monthly');
    if (ok) {
      setLastAutoBackupMonth(ym);
      showToast(`매월 1일 자동 백업 완료 · ${AUTO_BACKUP_PATH}`);
    }
    return ok;
  }
  function scheduleAutoBackupCheck(delay = 700) {
    if (autoBackupCheckTimer) clearTimeout(autoBackupCheckTimer);
    autoBackupCheckTimer = setTimeout(() => {
      autoBackupCheckTimer = null;
      maybeRunMonthlyAutoBackup();
    }, delay);
  }
  function triggerLatestBackupDownload(jsonText) {
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = AUTO_BACKUP_FILE;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`브라우저 다운로드로 ${AUTO_BACKUP_FILE} 저장을 요청했습니다.`);
  }
  function runManualBackupOverwrite() {
    if (!hasRealWalkData()) {
      showToast('백업할 산책 기록이 없어요. 기록이 생긴 뒤에 백업해 주세요.');
      return false;
    }
    if (!nativeBackupBridge()) {
      triggerLatestBackupDownload(buildBackupPayload());
      return true;
    }
    if (autoBackupRunning) {
      showToast('백업이 이미 진행 중이에요.');
      return false;
    }
    const ok = writeNativeBackup('manual');
    if (ok) showToast(`지금 JSON 덮어쓰기 백업 완료 · ${AUTO_BACKUP_PATH}`);
    else showToast('백업 파일을 저장하지 못했어요. 저장 공간을 확인해 주세요.');
    return ok;
  }

  function toDateKey(d) {
    const dt = d instanceof Date ? d : new Date(d);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function toLocalIsoString(d) {
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return '';
    const hh = String(dt.getHours()).padStart(2, '0');
    const mm = String(dt.getMinutes()).padStart(2, '0');
    const ss = String(dt.getSeconds()).padStart(2, '0');
    return `${toDateKey(dt)}T${hh}:${mm}:${ss}`;
  }

  function formatSessionClock(isoStr) {
    if (!isoStr) return '';
    if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(isoStr)) {
      const dt = new Date(isoStr);
      if (!Number.isNaN(dt.getTime())) {
        return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
      }
    }
    return isoStr.slice(11, 16);
  }

  function normalizeSessionTimestamps() {
    if (!Array.isArray(store.sessions)) return;
    let changed = false;
    store.sessions.forEach((s) => {
      if (s.startTime && /[zZ]$|[+-]\d{2}:\d{2}$/.test(s.startTime)) {
        const dt = new Date(s.startTime);
        if (!Number.isNaN(dt.getTime())) {
          s.startTime = toLocalIsoString(dt);
          s.date = toDateKey(dt);
          changed = true;
        }
      }
      if (s.endTime && /[zZ]$|[+-]\d{2}:\d{2}$/.test(s.endTime)) {
        const dt = new Date(s.endTime);
        if (!Number.isNaN(dt.getTime())) {
          s.endTime = toLocalIsoString(dt);
          changed = true;
        }
      }
    });
    if (changed) saveStore();
  }

  function computeReliableDayDuration(steps, rawDur, isManual = false) {
    const s = Number(steps || 0);
    const dur = Math.round(Number(rawDur || 0));
    if (isManual && dur > 0) return dur;
    const estDur = Math.round(s / 105);
    if (dur <= 0) return estDur;
    // If Health Connect only logged a tiny partial workout (e.g. 9 min) on a high-step day,
    // use step-based walking time so total daily walk duration is realistic.
    if (s >= 1500 && dur < Math.round(estDur * 0.65)) {
      return estDur;
    }
    return dur;
  }

  function normalizeDayDurations() {
    if (!store.days || typeof store.days !== 'object') return;
    let changed = false;
    Object.keys(store.days).forEach((k) => {
      const d = store.days[k];
      if (!d || d.source === 'manual') return;
      const fixed = computeReliableDayDuration(d.steps, d.durationMin, false);
      if (fixed !== Number(d.durationMin || 0)) {
        d.durationMin = fixed;
        changed = true;
      }
    });
    if (changed) saveStore();
  }

  function normalizeGpsSessionDistances() {
    const gps = window.WalkLogGpsFilter;
    if (!gps || !Array.isArray(store.sessions)) return;
    let changed = false;
    const inflatedDeltaByDate = {};

    store.sessions.forEach((s) => {
      if (!s || !Array.isArray(s.route) || s.route.length === 0) return;
      const validRoute = gps.normalizeCoords ? gps.normalizeCoords(s.route) : s.route;
      if (validRoute.length !== s.route.length) {
        s.route = validRoute.length >= 2 ? validRoute : [];
        changed = true;
      }
      if (s.source !== 'gps' || s.route.length < 2) return;
      const smoothed = gps.processRouteForDisplay(s.route);
      if (smoothed.length < 2) return;
      const smoothedDistKm = Number((gps.calculateRouteDistanceMeters(smoothed) / 1000).toFixed(2));
      const oldDistKm = Number(s.distanceKm || 0);
      if (smoothedDistKm > 0 && Math.abs(oldDistKm - smoothedDistKm) >= 0.05) {
        s.distanceKm = smoothedDistKm;
        changed = true;
        if (s.date && oldDistKm > smoothedDistKm) {
          inflatedDeltaByDate[s.date] = (inflatedDeltaByDate[s.date] || 0) + (oldDistKm - smoothedDistKm);
        }
      }
    });

    Object.keys(inflatedDeltaByDate).forEach((dateKey) => {
      const d = store.days[dateKey];
      if (!d || d.source === 'manual') return;
      const delta = inflatedDeltaByDate[dateKey];
      const estFromSteps = estimateDistanceKm(d.steps || 0);
      const daySessDist = store.sessions
        .filter((s) => s && s.date === dateKey)
        .reduce((acc, s) => acc + Number(s.distanceKm || 0), 0);
      const reduced = Math.max(0, Number(((Number(d.distanceKm || 0)) - delta).toFixed(2)));
      const floorDist = Math.max(Number(daySessDist.toFixed(2)), estFromSteps > 0 ? Number((estFromSteps * 0.85).toFixed(2)) : 0);
      const nextDist = Number(Math.max(reduced, floorDist).toFixed(2));
      if (nextDist !== Number(d.distanceKm || 0)) {
        d.distanceKm = nextDist;
        changed = true;
      }
    });

    if (changed) saveStore();
  }

  function deduplicateOverlappingSessions() {
    if (!Array.isArray(store.sessions) || store.sessions.length < 2) return;
    const MARGIN_MS = 15 * 60 * 1000; // ±15 minutes overlap tolerance
    const toMs = (iso) => {
      if (!iso) return NaN;
      const t = new Date(iso).getTime();
      return Number.isFinite(t) ? t : NaN;
    };
    const getWindow = (s) => {
      const st = toMs(s.startTime);
      const en = toMs(s.endTime);
      if (Number.isFinite(st)) {
        const endVal = Number.isFinite(en) && en >= st
          ? en
          : st + Math.max(1, Number(s.durationMin || 15)) * 60000;
        return [st, endVal];
      }
      return [NaN, NaN];
    };

    const removedIds = new Set();
    let changed = false;

    // Phase 1: Deduplicate overlapping GPS/GPX sessions against each other
    // (e.g., auto-gps vs manual gps when both saved the same walk)
    const gpsSessionsAll = store.sessions.filter(
      (s) => s && (s.source === 'gps' || s.source === 'gpx') && !String(s.id || '').startsWith('demo-')
    );
    const GPS_MARGIN_MS = 10 * 60 * 1000; // ±10 minutes
    for (let i = 0; i < gpsSessionsAll.length; i++) {
      const a = gpsSessionsAll[i];
      if (removedIds.has(a.id)) continue;
      const [aStart, aEnd] = getWindow(a);
      if (!Number.isFinite(aStart)) continue;

      for (let j = i + 1; j < gpsSessionsAll.length; j++) {
        const b = gpsSessionsAll[j];
        if (removedIds.has(b.id) || b.date !== a.date) continue;
        const [bStart, bEnd] = getWindow(b);
        if (!Number.isFinite(bStart)) continue;

        const overlaps = aStart <= bEnd + GPS_MARGIN_MS && bStart <= aEnd + GPS_MARGIN_MS;
        const closeStart = Math.abs(aStart - bStart) <= GPS_MARGIN_MS;
        if (!overlaps && !closeStart) continue;

        const aPts = Array.isArray(a.route) ? a.route.length : 0;
        const bPts = Array.isArray(b.route) ? b.route.length : 0;
        const keepA = aPts > bPts || (aPts === bPts && Number(a.durationMin || 0) >= Number(b.durationMin || 0));
        const keeper = keepA ? a : b;
        const dup = keepA ? b : a;

        const keeperRoute = Array.isArray(keeper.route) ? keeper.route : [];
        const dupRoute = Array.isArray(dup.route) ? dup.route : [];
        if (dupRoute.length > keeperRoute.length) keeper.route = dupRoute;
        keeper.steps = Math.max(Number(keeper.steps || 0), Number(dup.steps || 0));
        if (!keeper.distanceKm || keeper.distanceKm <= 0) {
          keeper.distanceKm = Number(dup.distanceKm || 0);
        }
        keeper.durationMin = Math.max(Number(keeper.durationMin || 0), Number(dup.durationMin || 0));

        if (selectedRouteId === dup.id) selectedRouteId = keeper.id;
        removedIds.add(dup.id);
        if (typeof markSessionDeletedForCloud === 'function') {
          markSessionDeletedForCloud(dup.id);
        }
        if (typeof setFbPendingSync === 'function') {
          setFbPendingSync(true);
        }
        changed = true;
        if (!keepA) break; // 'a' was removed; stop comparing 'a'
      }
    }

    // Phase 2: Merge remaining GPS/GPX sessions into overlapping Health Connect sessions
    const hcSessions = store.sessions.filter(
      (s) => s && s.source === 'health_connect' && !String(s.id || '').startsWith('demo-')
    );
    const gpsSessions = store.sessions.filter(
      (s) => s && !removedIds.has(s.id) && (s.source === 'gps' || s.source === 'gpx') && !String(s.id || '').startsWith('demo-')
    );

    if (hcSessions.length > 0 && gpsSessions.length > 0) {
      gpsSessions.forEach((gpsSess) => {
        const [gStart, gEnd] = getWindow(gpsSess);
        const match = hcSessions.find((hc) => {
          if (hc.date !== gpsSess.date) return false;
          const [hStart, hEnd] = getWindow(hc);
          if (Number.isFinite(gStart) && Number.isFinite(hStart)) {
            const overlaps = gStart <= hEnd + MARGIN_MS && hStart <= gEnd + MARGIN_MS;
            const closeStart = Math.abs(gStart - hStart) <= MARGIN_MS;
            return overlaps || closeStart;
          }
          return false;
        });

        if (!match) return;

        // Merge GPS route & details into the Health Connect session so future syncs match by ID cleanly
        const hcRoute = Array.isArray(match.route) ? match.route : [];
        const gpsRoute = Array.isArray(gpsSess.route) ? gpsSess.route : [];
        if (gpsRoute.length > hcRoute.length) {
          match.route = gpsRoute;
          match.consentRequired = false;
        }
        if ((!match.title || match.title === '삼성 건강 걷기' || match.title === '걷기 운동') && gpsSess.title) {
          match.title = gpsSess.title;
        }
        match.steps = Math.max(Number(match.steps || 0), Number(gpsSess.steps || 0));
        if (!match.distanceKm || match.distanceKm <= 0) {
          match.distanceKm = Number(gpsSess.distanceKm || 0);
        }
        match.durationMin = Math.max(Number(match.durationMin || 0), Number(gpsSess.durationMin || 0));

        if (selectedRouteId === gpsSess.id) {
          selectedRouteId = match.id;
        }
        removedIds.add(gpsSess.id);
        if (typeof markSessionDeletedForCloud === 'function') {
          markSessionDeletedForCloud(gpsSess.id);
        }
        if (typeof setFbPendingSync === 'function') {
          setFbPendingSync(true);
        }
        changed = true;
      });
    }

    if (changed) {
      store.sessions = store.sessions.filter((s) => s && !removedIds.has(s.id));
      saveStore();
    }
  }

  function parseDateKey(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function getOffsetDateKey(offsetDays) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return toDateKey(d);
  }

  function formatKoreanDate(key) {
    const dt = parseDateKey(key);
    const days = ['일', '월', '화', '수', '목', '금', '토'];
    return `${dt.getFullYear()}년 ${dt.getMonth() + 1}월 ${dt.getDate()}일 (${days[dt.getDay()]})`;
  }

  function formatShortDate(key) {
    const [, m, d] = key.split('-').map(Number);
    return `${m}/${d}`;
  }

  // ---------------- Deep link (?date=YYYY-MM-DD) ----------------
  const DEEP_LINK_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function isValidDeepLinkDate(key) {
    if (typeof key !== 'string' || !DEEP_LINK_DATE_RE.test(key)) return false;
    const [y, m, d] = key.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  function readDeepLinkDate() {
    let dateStr = null;
    try {
      const params = new URLSearchParams(window.location.search);
      if (!params.has('date')) return null;
      const raw = params.get('date') || '';
      dateStr = raw.trim();
      // 쿼리만 제거해 새로고침 시 같은 날짜로 반복 이동하지 않게 한다 (경로·해시는 유지)
      params.delete('date');
      const qs = params.toString();
      const cleanUrl = window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash;
      window.history.replaceState(window.history.state, '', cleanUrl);
    } catch (_) {
      // replaceState가 막히는 환경(파일 URL 등)에서도 파싱 결과는 그대로 사용한다
    }
    return isValidDeepLinkDate(dateStr) ? dateStr : null;
  }

  function hasDayRecord(dateKey) {
    const rec = store.days[dateKey];
    const hasDay = !!rec && (
      Number(rec.steps || 0) > 0 ||
      Number(rec.distanceKm || 0) > 0 ||
      Number(rec.durationMin || 0) > 0 ||
      Boolean(String(rec.memo || '').trim())
    );
    const hasSession = store.sessions.some((s) => s && s.date === dateKey);
    return hasDay || hasSession;
  }

  // ?date= 로 들어온 날짜를 읽기 전용으로 보여준다 (기존 기록 데이터는 변경·삭제하지 않음)
  function applyDeepLinkDate(dateKey) {
    const dt = parseDateKey(dateKey);
    selectedDate = dateKey;
    calYear = dt.getFullYear();
    calMonth = dt.getMonth();
    const diffDays = Math.round((dt - parseDateKey(toDateKey(new Date()))) / 86400000);
    if (diffDays <= 0) {
      todayViewOffset = diffDays;
      navigateTab('today');
    } else {
      navigateTab('calendar');
    }
    if (!hasDayRecord(dateKey)) {
      showToast(`${dateKey} 산책 기록이 없습니다`);
    }
  }

  function formatNumber(n) {
    return Math.round(n || 0).toLocaleString('ko-KR');
  }

  function estimateDistanceKm(steps) {
    return Number(((steps * STRIDE_METERS) / 1000).toFixed(2));
  }

  function estimateCalories(steps) {
    return Math.round((steps || 0) * 0.04);
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (v) => (v * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // ---------------- Crisp SVG Shapes for Calendar & Badges ----------------
  function getBadgeSvg(type, size = 22) {
    if (type === 'circle') {
      return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-label="완료">
        <circle cx="12" cy="12" r="8.5" fill="rgba(24,169,87,0.16)" stroke="#18a957" stroke-width="3.2"/>
      </svg>`;
    }
    if (type === 'triangle') {
      return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-label="세모">
        <path d="M12 4.2L20.4 19.2H3.6L12 4.2Z" fill="rgba(245,158,11,0.18)" stroke="#f59e0b" stroke-width="3" stroke-linejoin="round"/>
      </svg>`;
    }
    if (type === 'mid') {
      return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-label="보통">
        <circle cx="12" cy="12" r="4.2" fill="#94a3b8"/>
      </svg>`;
    }
    if (type === 'x') {
      return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-label="미달">
        <path d="M6.2 6.2L17.8 17.8M17.8 6.2L6.2 17.8" stroke="#e5484d" stroke-width="3.3" stroke-linecap="round"/>
      </svg>`;
    }
    return '';
  }

  function getBadgeInfo(steps, isFuture = false) {
    if (isFuture) return { type: 'none', label: '예정', cls: 'badge-none', color: '#94a3b8' };
    const s = Number(steps || 0);
    const circleThr = Number(settings.circleSteps || 10000);
    const triThr = Number(settings.triangleSteps || 5000);
    const xThr = Number(settings.xSteps ?? 2000);
    if (s >= circleThr) {
      return { type: 'circle', label: '1만보 완료', cls: 'badge-circle', color: '#18a957' };
    }
    if (s >= triThr) {
      return { type: 'triangle', label: '5천보 이상', cls: 'badge-triangle', color: '#f59e0b' };
    }
    if (s > xThr) {
      return { type: 'mid', label: '2천~5천보', cls: 'badge-mid', color: '#94a3b8' };
    }
    return { type: 'x', label: '2천보 이하', cls: 'badge-x', color: '#e5484d' };
  }

  function initStaticBadgeIcons() {
    const mapIds = [
      ['sumIcoCircle', 'circle', 16],
      ['sumIcoTriangle', 'triangle', 16],
      ['sumIcoX', 'x', 15],
      ['lgCircle', 'circle', 14],
      ['lgTriangle', 'triangle', 14],
      ['lgMid', 'mid', 12],
      ['lgX', 'x', 13]
    ];
    mapIds.forEach(([id, type, sz]) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = getBadgeSvg(type, sz);
    });
  }

  // ---------------- Smooth Finger-Following Swipe Helper ----------------
  function animateSlideTransition(el, dir, updateFn) {
    if (!el) { updateFn(); return; }
    // dir = -1 (going forward/next, slide left) or +1 (going back/prev, slide right)
    const outX = dir < 0 ? '-28%' : '28%';
    const inX = dir < 0 ? '28%' : '-28%';
    el.style.transition = 'transform 130ms cubic-bezier(0.4, 0, 1, 1), opacity 130ms ease';
    el.style.transform = `translate3d(${outX}, 0, 0)`;
    el.style.opacity = '0.15';

    setTimeout(() => {
      updateFn();
      el.style.transition = 'none';
      el.style.transform = `translate3d(${inX}, 0, 0)`;
      el.style.opacity = '0.2';
      void el.offsetWidth;
      requestAnimationFrame(() => {
        el.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease';
        el.style.transform = 'translate3d(0, 0, 0)';
        el.style.opacity = '1';
      });
    }, 125);
  }

  function attachHorizontalSwipe(el, onSwipeLeft, onSwipeRight, opts = {}) {
    if (!el) return;
    const canLeft = opts.canSwipeLeft || (() => true);
    const canRight = opts.canSwipeRight || (() => true);
    let startX = 0, startY = 0, startTs = 0, lastDx = 0;
    let lock = null; // null | 'h' | 'v'
    let animating = false;

    const resetTransform = (animate = true) => {
      el.style.transition = animate
        ? 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease'
        : 'none';
      el.style.transform = 'translate3d(0, 0, 0)';
      el.style.opacity = '1';
    };

    el.addEventListener('touchstart', (e) => {
      if (animating || e.touches.length !== 1) return;
      if (e.touches[0].clientX <= BACK_EDGE_ZONE_PX) return; // 좌측 엣지 뒤로가기 제스처에 양보
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startTs = Date.now();
      lastDx = 0;
      lock = null;
      el.style.transition = 'none';
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
      if (animating || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;

      if (lock === null) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        lock = Math.abs(dx) > Math.abs(dy) * 1.1 ? 'h' : 'v';
      }
      if (lock !== 'h') return;

      const allowed = dx < 0 ? canLeft() : canRight();
      const visualDx = allowed ? dx : dx * 0.25; // smooth rubber-band resistance at boundary
      lastDx = dx;
      const w = el.clientWidth || 360;
      const fade = allowed ? Math.max(0.55, 1 - Math.abs(visualDx) / (w * 1.6)) : 1;
      el.style.transform = `translate3d(${visualDx.toFixed(1)}px, 0, 0)`;
      el.style.opacity = fade.toFixed(3);
    }, { passive: true });

    const finishTouch = () => {
      if (animating || lock !== 'h') {
        lock = null;
        return;
      }
      lock = null;
      const dx = lastDx;
      const dt = Math.max(1, Date.now() - startTs);
      const velocity = Math.abs(dx) / dt;
      const w = el.clientWidth || 360;
      const passed = Math.abs(dx) >= Math.min(64, w * 0.18) || (velocity > 0.42 && Math.abs(dx) >= 24);
      const goingLeft = dx < 0;
      const allowed = goingLeft ? canLeft() : canRight();

      if (!passed || !allowed) {
        resetTransform(true);
        return;
      }

      animating = true;
      const outX = goingLeft ? -w * 0.85 : w * 0.85;
      const inX = goingLeft ? w * 0.45 : -w * 0.45;
      el.style.transition = 'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease';
      el.style.transform = `translate3d(${outX.toFixed(0)}px, 0, 0)`;
      el.style.opacity = '0';

      setTimeout(() => {
        if (goingLeft) onSwipeLeft();
        else onSwipeRight();

        el.style.transition = 'none';
        el.style.transform = `translate3d(${inX.toFixed(0)}px, 0, 0)`;
        el.style.opacity = '0.15';
        void el.offsetWidth;
        requestAnimationFrame(() => {
          el.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 210ms ease';
          el.style.transform = 'translate3d(0, 0, 0)';
          el.style.opacity = '1';
          setTimeout(() => { animating = false; }, 250);
        });
      }, 145);
    };

    el.addEventListener('touchend', finishTouch, { passive: true });
    el.addEventListener('touchcancel', () => { lock = null; resetTransform(true); }, { passive: true });
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  // ---------------- Theme & Font Scale ----------------
  function applyFontScale() {
    const scale = ['normal', 'large', 'xlarge'].includes(settings.fontScale) ? settings.fontScale : 'normal';
    document.documentElement.setAttribute('data-font-scale', scale);
    document.querySelectorAll('.font-scale-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.fontScale === scale);
    });
  }

  function resolveEffectiveTheme() {
    const mode = ['system', 'light', 'dark'].includes(settings.theme) ? settings.theme : 'system';
    if (mode === 'dark') return 'dark';
    if (mode === 'light') return 'light';
    if (isNative() && window.WalkLogNative && typeof window.WalkLogNative.isSystemDark === 'function') {
      try {
        return window.WalkLogNative.isSystemDark() ? 'dark' : 'light';
      } catch {}
    }
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  }

  function applyTheme(explicitSystemDark) {
    const mode = ['system', 'light', 'dark'].includes(settings.theme) ? settings.theme : 'system';
    const dark = (mode === 'system' && typeof explicitSystemDark === 'boolean')
      ? explicitSystemDark
      : (resolveEffectiveTheme() === 'dark');
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#0f141c' : '#ffffff');
    document.querySelectorAll('.theme-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeMode === mode);
    });
    if (isNative() && window.WalkLogNative.setSystemBarTheme) {
      try { window.WalkLogNative.setSystemBarTheme(dark); } catch {}
    }
  }

  window.onSystemThemeChanged = function (isDark) {
    if ((settings.theme || 'system') === 'system') {
      applyTheme(Boolean(isDark));
    }
  };

  // ---------------- Demo Data ----------------
  function loadDemoData() {
    const today = new Date();
    const pattern = [11420, 8350, 12800, 1650, 6200, 10450, 3400, 14200, 9100, 10890, 1200, 7450, 11200, 5600, 10150, 4200, 13400, 8800, 1900, 10600, 6900];
    for (let i = 0; i < 35; i++) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const key = toDateKey(d);
      const steps = pattern[i % pattern.length];
      store.days[key] = {
        steps,
        distanceKm: estimateDistanceKm(steps),
        durationMin: Math.round(steps / 105),
        calories: estimateCalories(steps),
        memo: i === 0 ? '저녁 공원 산책 (샘플 데이터)' : '',
        source: 'demo'
      };
    }
    const todayKey = toDateKey(today);
    const yestKey = toDateKey(new Date(today.getTime() - 86400000));
    store.sessions = [
      {
        id: 'demo-route-1',
        date: todayKey,
        startTime: `${todayKey}T20:10:00`,
        endTime: `${todayKey}T20:58:00`,
        title: '저녁 한강 산책 (샘플)',
        steps: 6420,
        distanceKm: 4.62,
        durationMin: 48,
        source: 'demo',
        route: [
          [37.5283, 126.9329], [37.5295, 126.9362], [37.5308, 126.9398],
          [37.5315, 126.9435], [37.5301, 126.9462], [37.5284, 126.9430],
          [37.5276, 126.9381], [37.5283, 126.9329]
        ]
      },
      {
        id: 'demo-route-2',
        date: yestKey,
        startTime: `${yestKey}T19:45:00`,
        endTime: `${yestKey}T20:30:00`,
        title: '동네 저녁 걷기 (샘플)',
        steps: 5120,
        distanceKm: 3.68,
        durationMin: 45,
        source: 'demo',
        route: [
          [37.5172, 127.0473], [37.5191, 127.0495], [37.5205, 127.0522],
          [37.5192, 127.0548], [37.5174, 127.0520], [37.5172, 127.0473]
        ]
      }
    ];
    settings.demoLoaded = true;
    saveSettings();
    saveStore();
  }

  function clearDemoData() {
    for (const k of Object.keys(store.days)) {
      if (store.days[k]?.source === 'demo') delete store.days[k];
    }
    store.sessions = store.sessions.filter((s) => s.source !== 'demo');
    settings.demoLoaded = false;
    saveSettings();
    saveStore();
  }

  function renderHealthConnectSettingsStatus() {
    const box = document.getElementById('hcStatusBox');
    if (!box) return;
    if (!isNative()) {
      box.className = 'hc-status-box is-web';
      box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>웹 브라우저 모드 (안드로이드 APK에서 연동)</span></div>`;
      return;
    }
    try {
      const status = JSON.parse(window.WalkLogNative.getHealthConnectStatus());
      if (!status.available) {
        box.className = 'hc-status-box is-warn';
        box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>헬스 커넥트 미설치 또는 비활성화</span></div>`;
        return;
      }
      const perms = status.permissions;
      if (perms && typeof perms === 'object') {
        const items = [
          { key: 'steps', label: '걸음수' },
          { key: 'distance', label: '거리' },
          { key: 'exercise', label: '운동' },
          { key: 'calories', label: '활동 칼로리' },
          { key: 'routes', label: '운동 경로' }
        ];
        const denied = items.filter((it) => !perms[it.key]);
        const allOk = denied.length === 0;
        box.className = `hc-status-box ${allOk ? 'is-ok' : 'is-warn'}`;
        const title = allOk
          ? '정상 연결됨 (모든 권한 허용)'
          : (denied.length === items.length ? '연결 필요 (권한 미허용)' : `일부 권한 거절됨 (${denied.map((d) => d.label).join(', ')})`);
        const chipsHtml = items
          .map((it) => {
            const ok = Boolean(perms[it.key]);
            return `<span class="hc-perm-chip ${ok ? 'ok' : 'denied'}">${ok ? '✓' : '✕'} ${it.label}</span>`;
          })
          .join('');
        box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>${title}</span></div><div class="hc-perm-chips">${chipsHtml}</div>`;
        return;
      }
      // Fallback for older APK without granular permissions map
      if (status.hasPermissions) {
        box.className = 'hc-status-box is-ok';
        box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>정상 연결됨 (세부 권한 표시는 최신 APK 설치 후 지원)</span></div>`;
      } else {
        box.className = 'hc-status-box is-warn';
        box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>권한 미허용 · 위 [권한 요청]을 눌러주세요</span></div>`;
      }
    } catch {
      box.className = 'hc-status-box is-warn';
      box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>연결 상태를 확인할 수 없습니다</span></div>`;
    }
  }

  window.onHealthStatusRefreshed = function () {
    renderHealthConnectSettingsStatus();
  };

  // ---------------- Native Health Connect Bridge ----------------
  function checkNativeStatus() {
    renderHealthConnectSettingsStatus();
    const banner = document.getElementById('hcBanner');
    const title = document.getElementById('hcBannerTitle');
    const desc = document.getElementById('hcBannerDesc');
    const btn = document.getElementById('btnHcAction');

    if (!isNative()) {
      // 웹 미리보기 모드 / 샘플 보기 배너는 노출하지 않는다 (실제 삼성 건강 연동 안내는 isNative()에서만 표시)
      banner.classList.add('hidden');
      document.getElementById('syncStatusText').textContent = '웹 브라우저 모드';
      return;
    }

    try {
      const status = JSON.parse(window.WalkLogNative.getHealthConnectStatus());
      if (!status.available) {
        banner.classList.remove('hidden');
        title.textContent = '헬스 커넥트 필요';
        desc.textContent = '설정에서 헬스 커넥트를 활성화해주세요.';
        btn.textContent = '설정 열기';
        btn.onclick = () => window.WalkLogNative.openHealthConnectSettings();
      } else if (!status.hasPermissions) {
        banner.classList.remove('hidden');
        title.textContent = '삼성 건강(헬스 커넥트) 연동 필요';
        desc.textContent = '걸음수·거리·산책 경로 권한을 허용하면 자동 동기화됩니다.';
        btn.textContent = '권한 허용';
        btn.onclick = () => window.WalkLogNative.requestHealthPermissions();
      } else {
        banner.classList.add('hidden');
        triggerNativeSync();
      }
    } catch (e) {
      console.error(e);
    }
  }

  function triggerNativeSync() {
    const btn = document.getElementById('btnSync');
    btn.classList.add('spinning');
    if (isNative()) {
      document.getElementById('syncStatusText').textContent = '삼성 건강 동기화 중...';
      try {
        window.WalkLogNative.syncHealthData(90);
      } catch (e) {
        btn.classList.remove('spinning');
        showToast('동기화 호출 오류: ' + e.message);
      }
    } else {
      setTimeout(() => {
        btn.classList.remove('spinning');
        showToast('웹 모드입니다. APK 앱에서 삼성 건강과 동기화됩니다.');
      }, 450);
    }
  }

  window.onHealthPermissionsResult = function (granted) {
    if (granted) {
      showToast('헬스 커넥트 권한이 허용되었습니다! 동기화를 시작합니다.');
      document.getElementById('hcBanner').classList.add('hidden');
      triggerNativeSync();
    } else {
      showToast('권한이 일부 거부되었습니다. 설정에서 허용해주세요.');
      checkNativeStatus();
    }
  };

  const hcAuthoritativeDates = new Set();

  window.onHealthDataSynced = function (payload) {
    const btn = document.getElementById('btnSync');
    btn.classList.remove('spinning');
    try {
      const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
      if (data.error) {
        showToast('동기화 오류: ' + data.error);
        document.getElementById('syncStatusText').textContent = '동기화 실패';
        return;
      }

      if (settings.demoLoaded && (data.days?.length || data.sessions?.length)) {
        clearDemoData();
      }

      (data.days || []).forEach((d) => {
        const existing = store.days[d.date] || {};
        const hcSteps = Number(d.steps || 0);
        const hcDist = Number(d.distanceKm || 0);
        const existingSteps = Number(existing.steps || 0);
        // Only explicit manual edits override Samsung Health; GPS live-walk sums must not inflate HC daily totals
        const keepManualLocal = existing.source === 'manual' && existingSteps > hcSteps;
        const steps = keepManualLocal ? existingSteps : (hcSteps > 0 ? hcSteps : existingSteps);
        const distanceKm = (keepManualLocal && existing.distanceKm)
          ? Number(existing.distanceKm)
          : (hcDist > 0 ? Number(hcDist.toFixed(2)) : (existing.distanceKm || estimateDistanceKm(steps)));
        const rawDur = keepManualLocal
          ? Math.max(Number(d.durationMin || 0), Number(existing.durationMin || 0))
          : Number(d.durationMin || 0);
        const isManualKeep = keepManualLocal;
        const incomingHourly = Array.isArray(d.hourlySteps) && d.hourlySteps.length === 24 ? d.hourlySteps : null;
        const incomingHourlyDist = Array.isArray(d.hourlyDistKm) && d.hourlyDistKm.length === 24 ? d.hourlyDistKm : null;
        store.days[d.date] = {
          steps,
          distanceKm,
          durationMin: computeReliableDayDuration(steps, rawDur, isManualKeep),
          calories: (Number(d.calories) > 0) ? Math.round(Number(d.calories)) : estimateCalories(steps),
          memo: existing.memo || '',
          source: keepManualLocal ? 'manual' : (hcSteps > 0 ? 'health_connect' : (existing.source || 'health_connect')),
          ...(incomingHourly ? { hourlySteps: incomingHourly } : (existing.hourlySteps ? { hourlySteps: existing.hourlySteps } : {})),
          ...(incomingHourlyDist ? { hourlyDistKm: incomingHourlyDist } : (existing.hourlyDistKm ? { hourlyDistKm: existing.hourlyDistKm } : {}))
        };
        if (hcSteps > 0 && !keepManualLocal) {
          hcAuthoritativeDates.add(d.date);
        }
      });

      // Merge sessions by ID so historical records (>90 days) and previously approved GPS routes are NEVER deleted!
      const sessionById = new Map();
      store.sessions.forEach((s) => {
        if (s && s.id) sessionById.set(s.id, s);
      });

      (data.sessions || []).forEach((s) => {
        const prev = sessionById.get(s.id);
        const incomingRoute = Array.isArray(s.route) && s.route.length > 1 ? s.route : [];
        const keptRoute = incomingRoute.length > 1
          ? incomingRoute
          : (prev && Array.isArray(prev.route) && prev.route.length > 1 ? prev.route : []);

        const prevHasRoute = prev && Array.isArray(prev.route) && prev.route.length > 1;
        let distVal = Number((s.distanceKm || prev?.distanceKm || 0).toFixed(2));
        let stepVal = Number(s.steps || prev?.steps || 0);
        let durVal = Number(s.durationMin || prev?.durationMin || 0);
        // Guard against Health Connect hourly-bucket clipping (e.g. 3.75km showing only 406 steps)
        if (distVal >= 0.2 && stepVal < distVal * 900) {
          stepVal = Math.round((distVal * 1000) / 0.70);
        }
        // If this Health Connect session already absorbed a fuller live GPS walk, never downgrade its stats/title
        if (prevHasRoute) {
          stepVal = Math.max(stepVal, Number(prev.steps || 0));
          distVal = Math.max(distVal, Number(prev.distanceKm || 0));
          durVal = Math.max(durVal, Number(prev.durationMin || 0));
        }
        const prevTitle = prev?.title && prev.title !== '삼성 건강 걷기' && prev.title !== '걷기 운동' ? prev.title : '';

        sessionById.set(s.id, {
          id: s.id,
          date: s.date,
          startTime: s.startTime,
          endTime: s.endTime,
          title: (prevHasRoute && prevTitle) ? prevTitle : (s.title || prev?.title || '걷기 운동'),
          steps: stepVal,
          distanceKm: distVal,
          durationMin: durVal,
          source: 'health_connect',
          route: keptRoute,
          consentRequired: keptRoute.length > 1 ? false : !!s.consentRequired
        });
      });

      store.sessions = Array.from(sessionById.values()).sort((a, b) =>
        (b.startTime || b.date).localeCompare(a.startTime || a.date)
      );
      deduplicateOverlappingSessions();

      // Only use session totals as a fallback when Health Connect daily total is absent (never inflate Samsung Health daily totals!)
      const sessTotalsByDate = {};
      store.sessions.forEach((s) => {
        if (!s || !s.date) return;
        if (!sessTotalsByDate[s.date]) sessTotalsByDate[s.date] = { steps: 0, dist: 0, dur: 0 };
        sessTotalsByDate[s.date].steps += Number(s.steps || 0);
        sessTotalsByDate[s.date].dist += Number(s.distanceKm || 0);
        sessTotalsByDate[s.date].dur += Number(s.durationMin || 0);
      });
      Object.keys(sessTotalsByDate).forEach((dateKey) => {
        const st = sessTotalsByDate[dateKey];
        const cur = store.days[dateKey];
        if (!cur) return;
        let changed = false;
        const bestDur = computeReliableDayDuration(
          cur.steps,
          Math.max(Number(cur.durationMin || 0), st.dur),
          cur.source === 'manual'
        );
        if (bestDur !== Number(cur.durationMin || 0)) {
          cur.durationMin = bestDur;
          changed = true;
        }
        const sessDist = Number(st.dist.toFixed(2));
        if (sessDist > Number(cur.distanceKm || 0)) {
          cur.distanceKm = sessDist;
          changed = true;
        }
        if (changed) {
          store.days[dateKey] = cur;
        }
      });

      store.lastSync = new Date().toISOString();
      saveStore();
      if (fbUser && fbDb && typeof pushDiffToFirebase === 'function') {
        setTimeout(() => pushDiffToFirebase(true), 50);
      }
      updateSyncSubtitle();
      renderAll();
      showToast(`동기화 완료 (${(data.days || []).length}일 기록 반영)`);
    } catch (e) {
      console.error(e);
      showToast('데이터 파싱 오류');
    }
  };

  window.onExerciseRouteResult = function (payload) {
    try {
      const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
      if (data.sessionId && Array.isArray(data.route) && data.route.length > 0) {
        const target = store.sessions.find((s) => s.id === data.sessionId);
        if (target) {
          target.route = data.route;
          target.consentRequired = false;
          saveStore();
          renderAll();
          selectRouteOnMap(target.id);
          showToast('삼성 건강 GPS 산책 경로를 불러왔습니다!');
        }
      } else {
        showToast('경로 공유가 취소되었거나 GPS 데이터가 없습니다.');
      }
    } catch (e) {
      console.error(e);
    }
  };

  window.onNativeLocationUpdate = function (lat, lng, accuracy) {
    updateUserLocationMarker(lat, lng, accuracy, false);
    if (!liveWalk.active || liveWalk.paused) return;
    handleNewGpsPoint(lat, lng, accuracy);
  };

  window.onNativeStepDelta = function (steps) {
    if (!liveWalk.active || liveWalk.paused) return;
    liveWalk.steps = Math.max(liveWalk.steps, Number(steps || 0));
    updateLiveUI();
  };

  window.onNativeAutoStartWalk = function () {
    todayViewOffset = 0;
    navigateTab('today');
    if (!liveWalk.active) {
      startLiveWalk();
    } else {
      openLiveWalkLayer();
    }
  };

  function renderAutoWalkSettingsStatus() {
    const box = document.getElementById('autoWalkStatusBox');
    const toggleBtn = document.getElementById('btnToggleAutoWalk');
    if (!box || !toggleBtn) return;

    if (!isNative() || !window.WalkLogNative.getAutoWalkStatus) {
      box.className = 'hc-status-box is-web';
      box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>안드로이드 APK(v1.1.0+)에서 지원됩니다.</span></div>`;
      toggleBtn.textContent = '자동 감지 켜기';
      return;
    }

    try {
      const st = JSON.parse(window.WalkLogNative.getAutoWalkStatus());
      toggleBtn.textContent = st.enabled ? '자동 감지 끄기' : '자동 감지 켜기';
      toggleBtn.className = st.enabled ? 'btn-soft btn-sm' : 'btn-blue btn-sm';

      const hasBattery = st.hasBatteryExemption !== false;
      const allReady = st.enabled && st.hasActivityPerm && st.hasFineLocation && st.hasBgLocation && hasBattery;
      box.className = `hc-status-box ${allReady ? 'is-ok' : (st.enabled ? 'is-warn' : 'is-web')}`;

      const badge = (ok, label) => `<span class="hc-perm-chip ${ok ? 'ok' : 'missing'}">${ok ? '✓' : '✕'} ${label}</span>`;
      const stateTitle = !st.enabled
        ? '자동 산책 감지 꺼짐'
        : st.prebuffering
          ? '산책 감지 확인 중 (0~10분 경로 미리 기록 중 · 10분 지속 시 자동 기록)'
          : (st.recording
            ? '산책 기록 중'
            : (allReady
              ? `완전 자동 활성화됨 · 오늘 ${st.windowLabel}`
              : (!st.hasBgLocation
                ? '위치 「항상 허용」 설정 필요'
                : (!hasBattery
                  ? '「배터리 제한 해제」 허용 시 완전 자동 시작'
                  : '권한 확인 필요'))));

      const batBtn = document.getElementById('btnBatteryExemption');
      if (batBtn) {
        batBtn.style.display = (st.hasBatteryExemption === false) ? '' : 'none';
      }

      const lastEventHtml = st.lastEvent
        ? `<div class="hc-status-note" style="margin-top:6px;font-size:11px;opacity:0.85;">최근 감지: ${escapeHtml(st.lastEvent)}</div>`
        : '';

      box.innerHTML = `
        <div class="hc-status-head"><span class="hc-status-dot"></span><span>${stateTitle}</span></div>
        <div class="hc-perm-chips">
          ${badge(st.hasActivityPerm, '신체 활동')}
          ${badge(st.hasFineLocation, '정확한 위치')}
          ${badge(st.hasBgLocation, '위치 항상 허용')}
          ${st.hasBatteryExemption !== undefined ? badge(hasBattery, '배터리 제한 없음') : ''}
        </div>${lastEventHtml}`;
    } catch {
      box.className = 'hc-status-box is-web';
      box.innerHTML = `<div class="hc-status-head"><span class="hc-status-dot"></span><span>상태 확인 불가</span></div>`;
    }
  }

  function importPendingAutoWalks() {
    if (!isNative() || !window.WalkLogNative.consumePendingAutoWalks) return;
    try {
      const raw = window.WalkLogNative.consumePendingAutoWalks();
      const list = JSON.parse(raw || '[]');
      if (!Array.isArray(list) || list.length === 0) return;

      // If native background service auto-finished while live UI was attached, close live UI cleanly
      // so the user cannot manually stop and create a second duplicate session.
      if (liveWalk.active) {
        let stillRunning = false;
        try {
          if (window.WalkLogNative.getTrackingSnapshot) {
            const snap = JSON.parse(window.WalkLogNative.getTrackingSnapshot() || '{}');
            stillRunning = !!snap.active;
          }
        } catch {}
        if (!stillRunning) {
          clearInterval(liveWalk.timerId);
          liveWalk.timerId = null;
          if (liveWalk.geoWatchId != null) {
            navigator.geolocation.clearWatch(liveWalk.geoWatchId);
            liveWalk.geoWatchId = null;
          }
          liveWalk.active = false;
          liveWalk.paused = false;
          livePolyline = null;
          hideEl('liveWalkOverlay');
          hideEl('liveFloatingPill');
          closeLiveWalkLayers();
        }
      }

      const gps = window.WalkLogGpsFilter;
      let addedCount = 0;
      list.forEach((s) => {
        if (!s || !s.id) return;
        if (store.sessions.some((x) => x.id === s.id)) return;

        let route = Array.isArray(s.route)
          ? s.route.filter((p) => Array.isArray(p) && p.length >= 2 && p[0] != null && p[1] != null && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])) && !(Math.abs(Number(p[0])) < 0.0001 && Math.abs(Number(p[1])) < 0.0001)).map((p) => [Number(p[0]), Number(p[1])])
          : [];
        let distKm = Number(s.distanceKm || 0);
        if (gps && route.length > 1) {
          const smoothed = gps.processRouteForDisplay(route);
          const m = gps.calculateRouteDistanceMeters(smoothed);
          if (m > 0) distKm = Number((m / 1000).toFixed(2));
        }

        const session = {
          id: s.id,
          date: s.date,
          startTime: s.startTime,
          endTime: s.endTime,
          title: s.title || '자동 산책',
          steps: Number(s.steps || 0),
          distanceKm: distKm,
          durationMin: Number(s.durationMin || 1),
          source: 'gps',
          route
        };
        store.sessions.unshift(session);

        // Daily steps come strictly from Samsung Health; auto-walk only saves the GPS route session.
        addedCount++;
      });

      if (addedCount > 0) {
        store.sessions.sort((a, b) => (b.startTime || b.date).localeCompare(a.startTime || a.date));
        deduplicateOverlappingSessions();
        if (typeof setFbPendingSync === 'function') setFbPendingSync(true);
        saveStore();
        renderAll();
        showToast(`자동 기록된 산책 ${addedCount}건을 불러왔습니다!`);
      }
    } catch (e) {
      console.error(e);
    }
  }

  window.onNativePendingAutoWalks = function () {
    importPendingAutoWalks();
  };

  window.onNativePauseStateChanged = function (paused, autoPaused, autoSession) {
    if (!liveWalk.active) return;
    if (typeof autoSession === 'boolean') liveWalk.autoSession = autoSession;
    liveWalk.paused = !!paused;
    const btnPause = document.getElementById('btnPauseLive');
    if (btnPause) btnPause.textContent = liveWalk.paused ? '계속하기' : '일시정지';
    updateLiveUI();
    if (autoPaused && paused) {
      // Auto walk: 2 min pause + 2 min auto-stop. Manual walk: 10 s pause, resumes on movement, never auto-stops.
      if (liveWalk.autoSession) {
        showToast('2분간 움직임이 없어 자동 일시정지되었습니다. (추가 2분 정지 시 자동 종료)');
      } else {
        showToast('10초간 움직임이 없어 자동 일시정지되었습니다. (다시 걸으면 재개 · 직접 종료)');
      }
    } else if (!paused) {
      showToast('움직임이 감지되어 산책을 자동으로 재개합니다.');
    }
  };

  window.onAutoWalkStatusChanged = function () {
    renderAutoWalkSettingsStatus();
  };

  // 종료 직후 뒤늦게 도착한 '종료 전 스냅샷'인지 판별 (새 자동 산책과 구분)
  function isStaleStoppedTrackingSnapshot(snap) {
    if (!snap || !snap.active) return false;
    const snapStart = Number(snap.startTime) || 0;
    const stoppedStart = Number(lastStoppedSessionStartMs) || 0;
    // 1) 방금 종료한 세션과 사실상 같은 시작 시각이면 잔여 스냅샷 (종료 후에도 네이티브는 같은 startTime을 유지한다)
    if (stoppedStart > 0 && snapStart > 0 && Math.abs(snapStart - stoppedStart) <= STOP_SNAPSHOT_SAME_START_TOLERANCE_MS) {
      return true;
    }
    // 2) 종료 요청 후 10초 쿨다운 안의 스냅샷은 startTime이 직전 세션보다 '명확히 더 큰' 새 세션일 때만 통과시킨다
    if (lastStopRequestedAtMs > 0 && (Date.now() - lastStopRequestedAtMs) < STOP_SNAPSHOT_COOLDOWN_MS) {
      if (snapStart > 0 && stoppedStart > 0 && snapStart > stoppedStart + STOP_SNAPSHOT_SAME_START_TOLERANCE_MS) {
        return false;
      }
      return true;
    }
    return false;
  }

  window.onNativeTrackingSnapshot = function (payload) {
    try {
      const snap = typeof payload === 'string' ? JSON.parse(payload) : payload;
      if (!snap) return;
      // 서비스가 멈춘 스냅샷을 받으면 종료 쿨다운은 정리(같은 세션 startTime 기억은 뒤늦은 중복 스냅샷 방지를 위해 유지)
      if (snap.active === false) lastStopRequestedAtMs = 0;
      // If background Auto-Walk started tracking while app was closed, attach live UI pill automatically!
      if (snap.active && !liveWalk.active) {
        // 방금 종료한 세션의 지연 스냅샷이면 무시 — 카운터(liveFloatingPill) 재등장·중복 세션을 막는다
        if (isStaleStoppedTrackingSnapshot(snap)) return;
        lastStoppedSessionStartMs = null;
        lastStopRequestedAtMs = 0;
        liveWalk.active = true;
        liveWalk.paused = !!snap.paused;
        liveWalk.startTime = snap.startTime || Date.now();
        liveWalk.elapsedSec = Math.max(0, Math.floor((Date.now() - liveWalk.startTime) / 1000));
        if (!liveWalk.timerId) {
          liveWalk.timerId = setInterval(() => {
            if (!liveWalk.paused) {
              liveWalk.elapsedSec++;
              updateLiveUI();
            }
          }, 1000);
        }
        document.getElementById('liveFloatingPill').classList.remove('hidden');
        syncLiveWalkGuard();
      }
      // Pre-buffer (0~10 min before auto-walk confirmation) or a stopped service is not a live walk yet.
      if (!liveWalk.active) return;
      if (typeof snap.autoSession === 'boolean') liveWalk.autoSession = snap.autoSession;
      else if (typeof snap.autoStarted === 'boolean') liveWalk.autoSession = snap.autoStarted;
      const gps = window.WalkLogGpsFilter;
      if (Array.isArray(snap.points) && snap.points.length > 0) {
        const cleaned = gps ? gps.filterLiveTrack(snap.points) : snap.points;
        if (cleaned.length >= liveWalk.points.length) {
          liveWalk.points = cleaned;
        }
      }
      if (gps && liveWalk.points.length > 1) {
        const smoothed = gps.processRouteForDisplay(liveWalk.points);
        liveWalk.distanceM = gps.calculateRouteDistanceMeters(smoothed);
      } else if (typeof snap.distanceM === 'number' && snap.distanceM >= liveWalk.distanceM) {
        liveWalk.distanceM = snap.distanceM;
      }
      if (typeof snap.steps === 'number' && snap.steps >= liveWalk.steps) {
        liveWalk.steps = snap.steps;
      }
      if (snap.startTime && liveWalk.active) {
        liveWalk.elapsedSec = Math.max(liveWalk.elapsedSec, Math.floor((Date.now() - snap.startTime) / 1000));
      }
      if (liveWalk.active) {
        updateLiveUI();
        if (liveWalk.points.length > 1) {
          drawLiveWalkPolyline(liveWalk.points);
        }
      }
    } catch (e) {
      console.error(e);
    }
  };

  function updateSyncSubtitle() {
    const el = document.getElementById('syncStatusText');
    if (!isNative()) {
      el.textContent = settings.demoLoaded ? '웹 미리보기 (샘플)' : '웹 브라우저 모드';
      return;
    }
    if (!store.lastSync) {
      el.textContent = '삼성 건강 연동 대기';
      return;
    }
    const dt = new Date(store.lastSync);
    const hh = String(dt.getHours()).padStart(2, '0');
    const mm = String(dt.getMinutes()).padStart(2, '0');
    el.textContent = `마지막 동기화 ${hh}:${mm}`;
  }

  // ---------------- Render: TODAY (Swipeable Day View) ----------------
  function renderToday() {
    const viewKey = getOffsetDateKey(todayViewOffset);
    const rec = store.days[viewKey] || { steps: 0, distanceKm: 0, durationMin: 0, calories: 0 };
    const steps = Number(rec.steps || 0);
    const dist = rec.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(steps);
    const dur = rec.durationMin || Math.round(steps / 105);
    const cal = rec.calories || estimateCalories(steps);

    // Relative title: 오늘 / 어제 / 그저께 / M월 D일
    let headingTitle = '오늘';
    if (todayViewOffset === -1) headingTitle = '어제';
    else if (todayViewOffset === -2) headingTitle = '그저께';
    else if (todayViewOffset < -2) {
      const dt = parseDateKey(viewKey);
      headingTitle = `${dt.getMonth() + 1}월 ${dt.getDate()}일`;
    }

    document.getElementById('todayHeadingTitle').textContent = headingTitle;
    document.getElementById('todayDateLabel').textContent = formatKoreanDate(viewKey);
    document.getElementById('btnTodayNext').disabled = todayViewOffset >= 0;
    document.getElementById('btnTodayBackToNow').classList.toggle('hidden', todayViewOffset === 0);

    document.getElementById('todayStepsValue').textContent = formatNumber(steps);
    document.getElementById('goalStepsLabel').textContent = formatNumber(settings.circleSteps);
    document.getElementById('todayDistanceValue').textContent = `${dist.toFixed(2)} km`;
    document.getElementById('todayDurationValue').textContent = `${dur}분`;
    document.getElementById('todayCaloriesValue').textContent = `${formatNumber(cal)} kcal`;

    if (todayViewOffset === 0 && isNative() && window.WalkLogNative.updateWidgetSummary) {
      try {
        window.WalkLogNative.updateWidgetSummary(viewKey, Math.round(steps), Number(dist.toFixed(2)), Math.round(dur));
      } catch {}
    }

    const pct = Math.min(100, Math.round((steps / settings.circleSteps) * 100));
    document.getElementById('todayPercentLabel').textContent = `${pct}% 달성`;

    const badge = getBadgeInfo(steps, false);
    const pill = document.getElementById('todayBadgePill');
    pill.innerHTML = `${getBadgeSvg(badge.type, 14)}<span>${badge.label}</span>`;
    pill.className = `badge-pill ${badge.cls}`;

    const gauge = document.getElementById('gaugeProgress');
    if (gauge) {
      const fillPct = Math.min(100, Math.max(0, (steps / (settings.circleSteps || 10000)) * 100));
      gauge.style.width = `${fillPct.toFixed(1)}%`;
      gauge.style.backgroundColor = badge.color || 'var(--blue)';
    }

    // Day's sessions
    document.getElementById('todaySessionHeading').textContent = `${headingTitle}의 산책 · 걷기 기록`;
    const daySessions = store.sessions.filter((s) => s.date === viewKey);
    document.getElementById('todaySessionCount').textContent = `${daySessions.length}건`;
    const listEl = document.getElementById('todaySessionList');
    if (daySessions.length === 0) {
      listEl.innerHTML = `<div class="t3-empty">${headingTitle} 기록된 산책 세션이 없습니다.<br/>상단 동기화(↻) 또는 산책 시작을 눌러보세요.</div>`;
    } else {
      listEl.innerHTML = daySessions.map((s) => renderSessionRow(s)).join('');
      bindSessionClicks(listEl);
    }

    // Mini 7-day strip (tapping jumps Today tab to that day!)
    const stripEl = document.getElementById('miniWeekStrip');
    const daysKor = ['일', '월', '화', '수', '목', '금', '토'];
    const today = new Date();
    let html = '';
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const key = toDateKey(d);
      const dSteps = store.days[key]?.steps || 0;
      const b = getBadgeInfo(dSteps, false);
      const shortK = dSteps >= 1000 ? `${(dSteps / 1000).toFixed(1)}k` : `${dSteps}`;
      html += `
        <div class="mini-day ${key === viewKey ? 'is-selected' : ''}" data-offset="${-i}">
          <span class="mini-dow">${daysKor[d.getDay()]}</span>
          <span class="mini-mark">${getBadgeSvg(b.type, 20)}</span>
          <span class="mini-steps">${shortK}</span>
        </div>`;
    }
    stripEl.innerHTML = html;
    stripEl.querySelectorAll('.mini-day').forEach((el) => {
      el.addEventListener('click', () => {
        todayViewOffset = Number(el.dataset.offset);
        renderToday();
      });
    });
  }

  function renderSessionRow(s) {
    const timeStr = formatSessionClock(s.startTime);
    const hasRoute = Array.isArray(s.route) && s.route.length > 1;
    const tag = s.source === 'health_connect'
      ? '<span class="source-tag">삼성 건강</span>'
      : s.source === 'gps'
        ? '<span class="source-tag gps">실시간 GPS</span>'
        : s.source === 'gpx'
          ? '<span class="source-tag gps">GPX</span>'
          : '<span class="source-tag">샘플</span>';

    const routeAction = hasRoute
      ? '<span class="text-link">지도 ›</span>'
      : s.consentRequired
        ? `<button class="btn-chip-blue btn-route-consent" data-id="${s.id}">경로 불러오기</button>`
        : '<span class="muted-text">경로 없음</span>';

    return `
      <div class="session-item" data-session-id="${s.id}">
        <div class="session-left">
          <div class="session-title">${escapeHtml(s.title)} ${tag}</div>
          <div class="session-meta">${s.date} ${timeStr} · ${(s.distanceKm || 0).toFixed(2)} km · ${s.durationMin || 0}분${s.steps ? ` · ${formatNumber(s.steps)}보` : ''}</div>
        </div>
        <div class="session-right">
          ${routeAction}
          <button class="session-del-btn" data-del-id="${s.id}" title="기록 삭제" aria-label="기록 삭제">✕</button>
        </div>
      </div>`;
  }

  let pendingDeleteSessionId = null;

  function askDeleteSession(sessionId) {
    const s = store.sessions.find((x) => x.id === sessionId);
    if (!s) return;
    pendingDeleteSessionId = sessionId;
    document.getElementById('deleteConfirmText').textContent =
      `"${s.title}" (${s.date}, ${(s.distanceKm || 0).toFixed(2)}km) 기록을 삭제할까요?`;
    showEl('deleteConfirmModal');
    layerOpen('deleteConfirm', () => hideEl('deleteConfirmModal'));
  }

  function executeDeleteSession() {
    if (!pendingDeleteSessionId) return;
    const idx = store.sessions.findIndex((x) => x.id === pendingDeleteSessionId);
    if (idx !== -1) {
      const removed = store.sessions[idx];
      store.sessions.splice(idx, 1);
      // If it was an in-app GPS walk, also subtract its local contribution if day wasn't from Health Connect
      if (removed.source === 'gps' && store.days[removed.date] && store.days[removed.date].source !== 'health_connect') {
        const d = store.days[removed.date];
        d.steps = Math.max(0, (d.steps || 0) - (removed.steps || 0));
        d.distanceKm = Math.max(0, Number(((d.distanceKm || 0) - (removed.distanceKm || 0)).toFixed(2)));
        d.durationMin = Math.max(0, (d.durationMin || 0) - (removed.durationMin || 0));
        d.calories = estimateCalories(d.steps);
      }
      if (selectedRouteId === removed.id) {
        selectedRouteId = null;
        clearMapRouteOverlays();
      }
      if (typeof markSessionDeletedForCloud === 'function') {
        markSessionDeletedForCloud(removed.id);
      }
      saveStore();
      renderAll();
      if (!document.getElementById('dayPopoverBack').classList.contains('hidden')) {
        renderDayPopover(selectedDate);
      }
      showToast('산책 기록을 삭제했습니다.');
    }
    pendingDeleteSessionId = null;
    closeModalById('deleteConfirmModal');
  }

  function bindSessionClicks(container) {
    container.querySelectorAll('.session-del-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        askDeleteSession(btn.dataset.delId);
      });
    });
    container.querySelectorAll('.btn-route-consent').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isNative() && window.WalkLogNative.requestExerciseRoute) {
          window.WalkLogNative.requestExerciseRoute(btn.dataset.id);
        } else {
          showToast('안드로이드 앱에서 경로 권한을 요청할 수 있습니다.');
        }
      });
    });
    container.querySelectorAll('.session-item').forEach((row) => {
      row.addEventListener('click', () => {
        const s = store.sessions.find((x) => x.id === row.dataset.sessionId);
        if (s && s.route && s.route.length > 1) {
          const popoverWasOpen = !document.getElementById('dayPopoverBack').classList.contains('hidden');
          hideEl('dayPopoverBack');
          selectedRouteId = s.id;
          if (popoverWasOpen) layerHandoffToTab('dayPopover', 'map');
          else navigateTab('map');
        } else if (s && s.consentRequired && isNative()) {
          window.WalkLogNative.requestExerciseRoute(s.id);
        }
      });
    });
  }

  // ---------------- Render: STATS (Daily Hourly / Weekly Mon~Sun / Monthly 1~31) ----------------
  let statCurrentAnchorDate = new Date();

  function getHourlyBarColor(steps) {
    if (steps >= 1500) return 'var(--circle)';
    if (steps >= 500) return 'var(--blue)';
    if (steps > 0) return '#38bdf8';
    return 'var(--line)';
  }

  function isSmearedFlatHourly(arr) {
    if (!Array.isArray(arr) || arr.length !== 24) return false;
    let minV = Infinity, maxV = 0, nonZero = 0;
    for (let i = 0; i < 24; i++) {
      const v = Number(arr[i] || 0);
      if (v > 0) nonZero++;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    // Health Connect smears full-day summary records evenly across all 24 hours (e.g. 47 x 24)
    return nonZero >= 22 && maxV > 0 && (maxV - minV) <= Math.max(3, maxV * 0.08);
  }

  function buildHourlyDataForDate(dateKey) {
    const rec = store.days[dateKey];
    const hSteps = new Array(24).fill(0);
    const hDist = new Array(24).fill(0);

    if (
      rec &&
      Array.isArray(rec.hourlySteps) &&
      rec.hourlySteps.length === 24 &&
      !isSmearedFlatHourly(rec.hourlySteps)
    ) {
      let sum = 0;
      for (let h = 0; h < 24; h++) {
        hSteps[h] = Math.max(0, Number(rec.hourlySteps[h] || 0));
        sum += hSteps[h];
        const hd = Array.isArray(rec.hourlyDistKm) && rec.hourlyDistKm.length === 24
          ? Number(rec.hourlyDistKm[h] || 0)
          : estimateDistanceKm(hSteps[h]);
        hDist[h] = Number(hd.toFixed(2));
      }
      if (sum > 0) return { hSteps, hDist, hasExactHourly: true };
    }

    // Fallback: distribute recorded walk sessions on this date into their exact hours
    const daySessions = (store.sessions || []).filter((s) => s && s.date === dateKey);
    let sessAdded = false;
    daySessions.forEach((s) => {
      const st = s.startTime ? new Date(s.startTime) : null;
      const en = s.endTime ? new Date(s.endTime) : null;
      if (!st || Number.isNaN(st.getTime())) return;
      const startH = st.getHours();
      const endH = (en && !Number.isNaN(en.getTime()) && en >= st) ? en.getHours() : startH;
      const span = Math.max(1, endH - startH + 1);
      const perSteps = Math.round(Number(s.steps || 0) / span);
      const perDist = Number(s.distanceKm || 0) / span;
      for (let h = startH; h <= endH && h < 24; h++) {
        hSteps[h] += perSteps;
        hDist[h] = Number((hDist[h] + perDist).toFixed(2));
        if (perSteps > 0 || perDist > 0) sessAdded = true;
      }
    });

    return { hSteps, hDist, hasExactHourly: sessAdded };
  }

  function renderStats() {
    const today = new Date();
    const todayClean = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const todayKey = toDateKey(todayClean);
    let items = [];
    let title = '';
    let labelIndices = null;
    let showGoalLines = true;

    document.getElementById('btnStatNext').disabled = statOffset >= 0;
    const tooltipEl = document.getElementById('chartTooltip');
    tooltipEl.classList.add('hidden');

    if (statPeriod === 'daily') {
      showGoalLines = false;
      const targetDt = new Date(todayClean.getFullYear(), todayClean.getMonth(), todayClean.getDate() + statOffset);
      const key = toDateKey(targetDt);
      statCurrentAnchorDate = targetDt;
      const dowKor = ['일', '월', '화', '수', '목', '금', '토'][targetDt.getDay()];
      const compactDate = targetDt.getFullYear() === todayClean.getFullYear()
        ? `${targetDt.getMonth() + 1}월 ${targetDt.getDate()}일(${dowKor})`
        : `${targetDt.getFullYear()}.${targetDt.getMonth() + 1}.${targetDt.getDate()}(${dowKor})`;
      title = statOffset === 0 ? `오늘 · ${compactDate}` : compactDate;

      const rec = store.days[key];
      const daySteps = Number(rec?.steps || 0);
      const dayDist = rec?.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(daySteps);
      const dayDur = rec?.durationMin ? Number(rec.durationMin) : Math.round(daySteps / 105);
      const { hSteps, hDist, hasExactHourly } = buildHourlyDataForDate(key);

      for (let hr = 0; hr < 24; hr++) {
        items.push({
          label: `${hr}시`,
          fullLabel: `${formatShortDate(key)} ${String(hr).padStart(2, '0')}:00~${String(hr).padStart(2, '0')}:59`,
          startKey: key,
          endKey: key,
          anchorDate: targetDt,
          steps: hSteps[hr],
          dist: hDist[hr],
          color: getHourlyBarColor(hSteps[hr]),
          goalDays: 0,
          daysCount: 1
        });
      }
      labelIndices = new Set([0, 4, 8, 12, 16, 20, 23]);

      document.getElementById('statPeriodTitle').textContent = title;
      document.getElementById('statTotalSteps').textContent = formatNumber(daySteps);
      document.getElementById('statTotalDist').textContent = `${dayDist.toFixed(2)} km`;
      document.getElementById('statKpi3Label').textContent = '총 걸음 시간';
      document.getElementById('statAvgSteps').textContent = `${dayDur}분`;
      document.getElementById('statKpi4Label').textContent = '목표 달성률';
      const pct = Math.min(999, Math.round((daySteps / (settings.circleSteps || 10000)) * 100));
      document.getElementById('statGoalDays').textContent = `${pct}%`;
      document.getElementById('statStreakBadge').textContent = `연속 1만보 ${calcStreak()}일`;
      document.getElementById('chartTitle').textContent = '시간대별 걸음수';
      const legendEl = document.querySelector('#tab-stats .chart-legend-mini');
      if (legendEl) legendEl.classList.add('hidden');

      if (daySteps > 0 && !hasExactHourly) {
        tooltipEl.textContent = '※ 삼성 헬스 시간대별 기록이 있는 시간만 표시됩니다 (최신 APK 동기화 시 반영).';
        tooltipEl.classList.remove('hidden');
      }
    } else if (statPeriod === 'weekly') {
      // Monday ~ Sunday (7 days)
      const curDow = todayClean.getDay();
      const mondayOffset = curDow === 0 ? -6 : 1 - curDow;
      const weekStart = new Date(todayClean.getFullYear(), todayClean.getMonth(), todayClean.getDate() + mondayOffset + statOffset * 7);
      const weekEnd = new Date(weekStart);
      weekEnd.setDate(weekStart.getDate() + 6);
      statCurrentAnchorDate = weekStart;

      const dayNames = ['월', '화', '수', '목', '금', '토', '일'];
      title = `${formatShortDate(toDateKey(weekStart))}(월)~${formatShortDate(toDateKey(weekEnd))}(일)`;

      let totalSteps = 0, totalDist = 0, totalGoalDays = 0, activeDays = 0;
      for (let i = 0; i < 7; i++) {
        const cur = new Date(weekStart);
        cur.setDate(weekStart.getDate() + i);
        const key = toDateKey(cur);
        const isFuture = key > todayKey;
        const rec = store.days[key];
        const st = isFuture ? 0 : Number(rec?.steps || 0);
        const dist = isFuture ? 0 : (rec?.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(st));
        if (!isFuture) {
          activeDays++;
          totalSteps += st;
          totalDist += dist;
          if (st >= settings.circleSteps) totalGoalDays++;
        }
        items.push({
          label: dayNames[i],
          fullLabel: `${formatShortDate(key)} (${dayNames[i]})`,
          startKey: key,
          endKey: key,
          anchorDate: cur,
          steps: st,
          dist: Number(dist.toFixed(2)),
          color: getBadgeInfo(st, isFuture).color
        });
      }
      labelIndices = new Set([0, 1, 2, 3, 4, 5, 6]);

      document.getElementById('statPeriodTitle').textContent = title;
      document.getElementById('statTotalSteps').textContent = formatNumber(totalSteps);
      document.getElementById('statTotalDist').textContent = `${totalDist.toFixed(1)} km`;
      document.getElementById('statKpi3Label').textContent = '일평균 걸음';
      document.getElementById('statAvgSteps').textContent = formatNumber(activeDays ? totalSteps / activeDays : 0);
      document.getElementById('statKpi4Label').textContent = '1만보 달성';
      document.getElementById('statGoalDays').textContent = `${totalGoalDays}일`;
      document.getElementById('statStreakBadge').textContent = `연속 1만보 ${calcStreak()}일`;
      document.getElementById('chartTitle').textContent = '주간 걸음수 (월 ~ 일)';
      const legendEl = document.querySelector('#tab-stats .chart-legend-mini');
      if (legendEl) legendEl.classList.remove('hidden');
    } else if (statPeriod === 'monthly') {
      // Monthly: 1st ~ last day of month (28~31 bars)
      const targetMonthDt = new Date(todayClean.getFullYear(), todayClean.getMonth() + statOffset, 1);
      const y = targetMonthDt.getFullYear();
      const mo = targetMonthDt.getMonth();
      const lastDay = new Date(y, mo + 1, 0).getDate();
      statCurrentAnchorDate = targetMonthDt;
      title = `${y}년 ${mo + 1}월`;

      let totalSteps = 0, totalDist = 0, totalGoalDays = 0, activeDays = 0;
      for (let day = 1; day <= lastDay; day++) {
        const cur = new Date(y, mo, day);
        const key = toDateKey(cur);
        const isFuture = key > todayKey;
        const rec = store.days[key];
        const st = isFuture ? 0 : Number(rec?.steps || 0);
        const dist = isFuture ? 0 : (rec?.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(st));
        if (!isFuture) {
          activeDays++;
          totalSteps += st;
          totalDist += dist;
          if (st >= settings.circleSteps) totalGoalDays++;
        }
        items.push({
          label: `${day}`,
          fullLabel: formatKoreanDate(key),
          startKey: key,
          endKey: key,
          anchorDate: cur,
          steps: st,
          dist: Number(dist.toFixed(2)),
          color: getBadgeInfo(st, isFuture).color
        });
      }
      labelIndices = new Set([0, 4, 9, 14, 19, 24, lastDay - 1]);

      document.getElementById('statPeriodTitle').textContent = title;
      document.getElementById('statTotalSteps').textContent = formatNumber(totalSteps);
      document.getElementById('statTotalDist').textContent = `${totalDist.toFixed(1)} km`;
      document.getElementById('statKpi3Label').textContent = '일평균 걸음';
      document.getElementById('statAvgSteps').textContent = formatNumber(activeDays ? totalSteps / activeDays : 0);
      document.getElementById('statKpi4Label').textContent = '1만보 달성';
      document.getElementById('statGoalDays').textContent = `${totalGoalDays}일`;
      document.getElementById('statStreakBadge').textContent = `연속 1만보 ${calcStreak()}일`;
      document.getElementById('chartTitle').textContent = `월별 걸음수 (1일 ~ ${lastDay}일)`;
      const legendEl = document.querySelector('#tab-stats .chart-legend-mini');
      if (legendEl) legendEl.classList.remove('hidden');
    } else {
      // Yearly: Jan ~ Dec (12 monthly bars)
      showGoalLines = false;
      const y = todayClean.getFullYear() + statOffset;
      const targetYearDt = new Date(y, 0, 1);
      statCurrentAnchorDate = targetYearDt;
      title = `${y}년`;

      let totalSteps = 0, totalDist = 0, totalGoalDays = 0, totalActiveDays = 0;
      for (let mo = 0; mo < 12; mo++) {
        const lastDay = new Date(y, mo + 1, 0).getDate();
        let mSteps = 0, mDist = 0, mGoalDays = 0, mActiveDays = 0;
        for (let day = 1; day <= lastDay; day++) {
          const cur = new Date(y, mo, day);
          const key = toDateKey(cur);
          if (key > todayKey) break;
          mActiveDays++;
          const rec = store.days[key];
          const st = Number(rec?.steps || 0);
          const dist = rec?.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(st);
          mSteps += st;
          mDist += dist;
          if (st >= settings.circleSteps) mGoalDays++;
        }
        const isFutureMonth = mActiveDays === 0;
        const mAvg = mActiveDays ? Math.round(mSteps / mActiveDays) : 0;
        totalSteps += mSteps;
        totalDist += mDist;
        totalGoalDays += mGoalDays;
        totalActiveDays += mActiveDays;

        items.push({
          label: `${mo + 1}월`,
          fullLabel: `${y}년 ${mo + 1}월 (일평균 ${formatNumber(mAvg)}보 · 1만보 ${mGoalDays}일)`,
          startKey: `${y}-${String(mo + 1).padStart(2, '0')}-01`,
          endKey: `${y}-${String(mo + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
          anchorDate: new Date(y, mo, 1),
          steps: mSteps,
          dist: Number(mDist.toFixed(1)),
          color: getBadgeInfo(mAvg, isFutureMonth).color
        });
      }
      labelIndices = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

      document.getElementById('statPeriodTitle').textContent = title;
      document.getElementById('statTotalSteps').textContent = formatNumber(totalSteps);
      document.getElementById('statTotalDist').textContent = `${totalDist.toFixed(1)} km`;
      document.getElementById('statKpi3Label').textContent = '일평균 걸음';
      document.getElementById('statAvgSteps').textContent = formatNumber(totalActiveDays ? totalSteps / totalActiveDays : 0);
      document.getElementById('statKpi4Label').textContent = '1만보 달성';
      document.getElementById('statGoalDays').textContent = `${totalGoalDays}일`;
      document.getElementById('statStreakBadge').textContent = `연속 1만보 ${calcStreak()}일`;
      document.getElementById('chartTitle').textContent = '연간 월별 걸음수 (1월 ~ 12월)';
      const legendEl = document.querySelector('#tab-stats .chart-legend-mini');
      if (legendEl) legendEl.classList.remove('hidden');
    }

    statItems = items;
    statSelectedIdx = items.length - 1;

    renderBarChart(
      document.getElementById('stepsChartWrap'),
      items.map((it) => ({
        label: it.label,
        value: it.steps,
        color: it.color,
        tooltip: `${it.fullLabel} · ${formatNumber(it.steps)}보 (${it.dist.toFixed(2)}km)`
      })),
      {
        goalLine: showGoalLines ? settings.circleSteps : null,
        midLine: showGoalLines ? settings.triangleSteps : null,
        unit: '보',
        labelIndices
      }
    );

    renderBarChart(
      document.getElementById('distChartWrap'),
      items.map((it) => ({
        label: it.label,
        value: it.dist,
        color: 'var(--blue)',
        tooltip: `${it.fullLabel} · ${it.dist.toFixed(2)} km`
      })),
      { unit: 'km', compact: true, labelIndices }
    );
  }

  function calcStreak() {
    let streak = 0;
    const d = new Date();
    for (let i = 0; i < 365; i++) {
      const key = toDateKey(d);
      const st = store.days[key]?.steps || 0;
      if (st >= settings.circleSteps) {
        streak++;
      } else if (i === 0) {
        // today in progress
      } else {
        break;
      }
      d.setDate(d.getDate() - 1);
    }
    return streak;
  }

  function renderBarChart(container, series, opts = {}) {
    const w = Math.max(300, Math.round(container.clientWidth || 340));
    const h = opts.compact ? 156 : 216;
    const maxVal = Math.max(
      opts.goalLine ? opts.goalLine * 1.15 : 1,
      ...series.map((s) => s.value),
      1
    );
    const padL = maxVal >= 10000 ? 30 : 24;
    const padR = 4;
    const padT = 14;
    const padB = 26;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    const n = series.length;
    const stepX = plotW / n;
    const barW = Math.max(5.5, Math.min(28, stepX * (n > 16 ? 0.62 : 0.56)));
    const barRx = barW < 7 ? 2.5 : 4;
    const yFor = (val) => padT + plotH - (val / maxVal) * plotH;

    let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="100%">`;

    [0, 0.5, 1].forEach((t) => {
      const v = maxVal * t;
      const y = yFor(v);
      const lbl = opts.unit === 'km'
        ? (v < 10 && v > 0 ? v.toFixed(1) : v.toFixed(0))
        : (v >= 1000 ? `${(v / 1000).toFixed(v < 5000 ? 1 : 0)}k` : Math.round(v));
      svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--line)" stroke-width="1" />`;
      svg += `<text x="${padL - 4}" y="${y + 4}" text-anchor="end" font-size="11" font-weight="650" fill="var(--muted)">${lbl}</text>`;
    });

    if (opts.goalLine && opts.goalLine <= maxVal) {
      const gy = yFor(opts.goalLine);
      svg += `<line x1="${padL}" y1="${gy}" x2="${w - padR}" y2="${gy}" stroke="var(--circle)" stroke-width="1.3" stroke-dasharray="4 3" />`;
    }
    if (opts.midLine && opts.midLine <= maxVal) {
      const my = yFor(opts.midLine);
      svg += `<line x1="${padL}" y1="${my}" x2="${w - padR}" y2="${my}" stroke="var(--triangle)" stroke-width="1.1" stroke-dasharray="3 3" opacity="0.7" />`;
    }

    series.forEach((s, idx) => {
      const cx = padL + idx * stepX + stepX / 2;
      const x = cx - barW / 2;
      const rawH = (s.value / maxVal) * plotH;
      const barH = s.value > 0 ? Math.max(4, rawH) : 2;
      const y = padT + plotH - barH;
      svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="${barRx}" fill="${s.color}" pointer-events="none" />`;
      // Full-slot transparent tap target so narrow 24h / 31d bars are effortless to tap on mobile
      svg += `<rect class="chart-bar" data-idx="${idx}" x="${(padL + idx * stepX).toFixed(1)}" y="${padT}" width="${stepX.toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:pointer" />`;
      const showLabel = opts.labelIndices
        ? opts.labelIndices.has(idx)
        : (n <= 8 || idx % 2 === 0 || idx === n - 1);
      if (showLabel) {
        svg += `<text x="${cx.toFixed(1)}" y="${h - 7}" text-anchor="middle" font-size="11" font-weight="650" fill="var(--muted)">${s.label}</text>`;
      }
    });

    svg += `</svg>`;
    container.innerHTML = svg;

    const tooltip = document.getElementById('chartTooltip');
    container.querySelectorAll('.chart-bar').forEach((bar) => {
      bar.addEventListener('click', () => {
        const idx = Number(bar.dataset.idx);
        statSelectedIdx = idx;
        const item = series[idx];
        tooltip.textContent = item.tooltip;
        tooltip.classList.remove('hidden');
      });
    });
  }

  // ---------------- Korean Public Holidays (2025~2030) ----------------
  const KR_FIXED_HOLIDAYS = {
    '01-01': '신정', '03-01': '삼일절', '05-05': '어린이날', '06-06': '현충일',
    '08-15': '광복절', '10-03': '개천절', '10-09': '한글날', '12-25': '성탄절'
  };
  const KR_VARIABLE_HOLIDAYS = {
    '2025-01-27': '임시공휴일', '2025-01-28': '설날 연휴', '2025-01-29': '설날', '2025-01-30': '설날 연휴',
    '2025-03-03': '대체공휴일(삼일절)', '2025-05-05': '어린이날·부처님오신날', '2025-05-06': '대체공휴일',
    '2025-06-03': '제21대 대통령선거', '2025-10-05': '추석 연휴', '2025-10-06': '추석', '2025-10-07': '추석 연휴', '2025-10-08': '대체공휴일(추석)',
    '2026-02-16': '설날 연휴', '2026-02-17': '설날', '2026-02-18': '설날 연휴',
    '2026-03-02': '대체공휴일(삼일절)', '2026-05-24': '부처님오신날', '2026-05-25': '대체공휴일(부처님오신날)',
    '2026-06-03': '전국동시지방선거', '2026-08-17': '대체공휴일(광복절)',
    '2026-09-24': '추석 연휴', '2026-09-25': '추석', '2026-09-26': '추석 연휴', '2026-10-05': '대체공휴일(개천절)',
    '2027-02-06': '설날 연휴', '2027-02-07': '설날', '2027-02-08': '설날 연휴', '2027-02-09': '대체공휴일(설날)',
    '2027-05-13': '부처님오신날', '2027-08-16': '대체공휴일(광복절)',
    '2027-09-14': '추석 연휴', '2027-09-15': '추석', '2027-09-16': '추석 연휴',
    '2027-10-04': '대체공휴일(개천절)', '2027-10-11': '대체공휴일(한글날)',
    '2028-01-26': '설날 연휴', '2028-01-27': '설날', '2028-01-28': '설날 연휴',
    '2028-04-12': '제23대 국회의원선거', '2028-05-02': '부처님오신날',
    '2028-10-02': '추석 연휴', '2028-10-03': '개천절·추석', '2028-10-04': '추석 연휴', '2028-10-05': '대체공휴일(추석)',
    '2029-02-12': '설날 연휴', '2029-02-13': '설날', '2029-02-14': '설날 연휴',
    '2029-05-07': '대체공휴일(어린이날)', '2029-05-20': '부처님오신날', '2029-05-21': '대체공휴일(부처님오신날)',
    '2029-09-21': '추석 연휴', '2029-09-22': '추석', '2029-09-23': '추석 연휴', '2029-09-24': '대체공휴일(추석)',
    '2030-02-02': '설날 연휴', '2030-02-03': '설날', '2030-02-04': '설날 연휴', '2030-02-05': '대체공휴일(설날)',
    '2030-05-06': '대체공휴일(어린이날)', '2030-05-09': '부처님오신날',
    '2030-09-11': '추석 연휴', '2030-09-12': '추석', '2030-09-13': '추석 연휴'
  };
  function getKoreanHoliday(dateKey) {
    if (!dateKey || dateKey.length < 10) return '';
    return KR_VARIABLE_HOLIDAYS[dateKey] || KR_FIXED_HOLIDAYS[dateKey.slice(5)] || '';
  }

  function isCalendarAtCurrentOrFutureMonth() {
    const now = new Date();
    return calYear > now.getFullYear() || (calYear === now.getFullYear() && calMonth >= now.getMonth());
  }

  // ---------------- Render: CALENDAR (1-Page Fit + Crisp SVG Shapes + HaruTodo Popover) ----------------
  function renderCalendar() {
    const now = new Date();
    if (calYear > now.getFullYear() || (calYear === now.getFullYear() && calMonth > now.getMonth())) {
      calYear = now.getFullYear();
      calMonth = now.getMonth();
    }
    document.getElementById('calMonthTitle').textContent = `${calYear}년 ${calMonth + 1}월`;
    document.getElementById('btnCalNext').disabled = isCalendarAtCurrentOrFutureMonth();
    const firstDow = new Date(calYear, calMonth, 1).getDay();
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const todayKey = toDateKey(now);

    const totalCells = firstDow + daysInMonth;
    const rows = Math.ceil(totalCells / 7);

    let cCircle = 0, cTriangle = 0, cX = 0;
    let html = '';

    for (let i = 0; i < firstDow; i++) {
      html += `<div class="cal-cell empty"></div>`;
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const key = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const dow = (firstDow + day - 1) % 7;
      const holiday = getKoreanHoliday(key);
      const dayColorCls = (dow === 0 || holiday) ? 'is-holiday' : (dow === 6 ? 'is-sat' : '');
      const isFuture = key > todayKey;
      const isToday = key === todayKey;
      const isSelected = key === selectedDate;
      const steps = store.days[key]?.steps || 0;
      const badge = getBadgeInfo(steps, isFuture);

      if (!isFuture) {
        if (badge.type === 'circle') cCircle++;
        else if (badge.type === 'triangle') cTriangle++;
        else if (badge.type === 'x') cX++;
      }

      const shortSteps = isFuture ? '' : (steps >= 1000 ? `${(steps / 1000).toFixed(1)}k` : (steps > 0 ? steps : '0'));
      html += `
        <button class="cal-cell ${dayColorCls} ${isToday ? 'is-today' : ''} ${isSelected ? 'selected' : ''} ${isFuture ? 'future' : ''}" data-date="${key}"${holiday ? ` title="${escapeHtml(holiday)}"` : ''}>
          <span class="cal-day-num">${day}</span>
          <span class="cal-day-shape">${getBadgeSvg(badge.type, 24)}</span>
          <span class="cal-day-steps">${shortSteps}</span>
        </button>`;
    }

    const trailing = rows * 7 - totalCells;
    for (let i = 0; i < trailing; i++) {
      html += `<div class="cal-cell empty"></div>`;
    }

    document.getElementById('calCountCircle').textContent = `${cCircle}일`;
    document.getElementById('calCountTriangle').textContent = `${cTriangle}일`;
    document.getElementById('calCountX').textContent = `${cX}일`;

    const grid = document.getElementById('calendarGrid');
    grid.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
    grid.innerHTML = html;

    grid.querySelectorAll('.cal-cell[data-date]').forEach((cell) => {
      cell.addEventListener('click', () => {
        selectedDate = cell.dataset.date;
        grid.querySelectorAll('.cal-cell.selected').forEach((c) => c.classList.remove('selected'));
        cell.classList.add('selected');
        openDayPopover(selectedDate);
      });
    });

    // Toggle Month Grid vs Agenda List
    const isAgenda = calViewMode === 'agenda';
    document.getElementById('calendarSwipeArea').classList.toggle('hidden', isAgenda);
    document.getElementById('calendarAgendaArea').classList.toggle('hidden', !isAgenda);
    document.getElementById('calMonthNav').classList.toggle('hidden', isAgenda);
    document.getElementById('btnCalModeMonth').classList.toggle('active', !isAgenda);
    document.getElementById('btnCalModeAgenda').classList.toggle('active', isAgenda);
    if (isAgenda) {
      document.getElementById('calMonthTitle').textContent = '산책목록';
      renderCalendarAgenda(true);
    }
  }

  function renderRouteThumbSvg(route) {
    if (!Array.isArray(route) || route.length < 2) return '';
    const displayRoute = window.WalkLogGpsFilter
      ? window.WalkLogGpsFilter.processRouteForDisplay(route)
      : route;
    if (!displayRoute || displayRoute.length < 2) return '';
    let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (const pt of displayRoute) {
      if (pt[0] < minLat) minLat = pt[0];
      if (pt[0] > maxLat) maxLat = pt[0];
      if (pt[1] < minLng) minLng = pt[1];
      if (pt[1] > maxLng) maxLng = pt[1];
    }
    const pad = 7;
    const size = 46;
    const inner = size - pad * 2;
    const latSpan = Math.max(maxLat - minLat, 0.0005);
    const lngSpan = Math.max(maxLng - minLng, 0.0005);
    const scale = inner / Math.max(latSpan, lngSpan);
    const offsetX = pad + (inner - lngSpan * scale) / 2;
    const offsetY = pad + (inner - latSpan * scale) / 2;

    const coords = displayRoute.map((pt) => {
      const x = offsetX + (pt[1] - minLng) * scale;
      const y = size - (offsetY + (pt[0] - minLat) * scale);
      return [Number(x.toFixed(1)), Number(y.toFixed(1))];
    });
    const polyPts = coords.map((c) => `${c[0]},${c[1]}`).join(' ');
    const start = coords[0];
    const end = coords[coords.length - 1];

    return `<svg viewBox="0 0 ${size} ${size}" width="46" height="46" aria-label="GPS 경로 미리보기">
      <line x1="15" y1="0" x2="15" y2="46" stroke="rgba(45,127,249,0.12)" stroke-width="1"/>
      <line x1="31" y1="0" x2="31" y2="46" stroke="rgba(45,127,249,0.12)" stroke-width="1"/>
      <line x1="0" y1="15" x2="46" y2="15" stroke="rgba(45,127,249,0.12)" stroke-width="1"/>
      <line x1="0" y1="31" x2="46" y2="31" stroke="rgba(45,127,249,0.12)" stroke-width="1"/>
      <polyline points="${polyPts}" fill="none" stroke="#18a957" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${start[0]}" cy="${start[1]}" r="2.7" fill="#18a957" stroke="#ffffff" stroke-width="1"/>
      <circle cx="${end[0]}" cy="${end[1]}" r="2.7" fill="#e5484d" stroke="#ffffff" stroke-width="1"/>
    </svg>`;
  }

  // Infinite-scroll state for all-history Agenda view (sticky month headers + per-month summary)
  let agendaAllDates = [];
  let agendaRenderedCount = 0;
  let agendaActiveMonth = '';
  const AGENDA_BATCH_SIZE = 40;

  function updateAgendaMonthSummary(ymKey) {
    if (!ymKey) return;
    const [y, m] = ymKey.split('-').map(Number);
    if (!y || !m) return;
    const daysInMonth = new Date(y, m, 0).getDate();
    const todayKey = toDateKey(new Date());
    let cCircle = 0, cTriangle = 0, cX = 0;
    for (let day = 1; day <= daysInMonth; day++) {
      const key = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (key > todayKey) break;
      const b = getBadgeInfo(store.days[key]?.steps || 0, false);
      if (b.type === 'circle') cCircle++;
      else if (b.type === 'triangle') cTriangle++;
      else if (b.type === 'x') cX++;
    }
    document.getElementById('calCountCircle').textContent = `${cCircle}일`;
    document.getElementById('calCountTriangle').textContent = `${cTriangle}일`;
    document.getElementById('calCountX').textContent = `${cX}일`;
  }

  function syncAgendaActiveMonth() {
    if (calViewMode !== 'agenda') return;
    const wrap = document.getElementById('calendarAgendaArea');
    if (!wrap) return;
    const sections = wrap.querySelectorAll('.agenda-month-section');
    if (sections.length === 0) return;

    const wrapRect = wrap.getBoundingClientRect();
    let activeYm = sections[0].dataset.ym;
    for (let i = 0; i < sections.length; i++) {
      const rect = sections[i].getBoundingClientRect();
      if (rect.top <= wrapRect.top + 14) {
        activeYm = sections[i].dataset.ym;
      } else {
        break;
      }
    }
    if (activeYm && activeYm !== agendaActiveMonth) {
      agendaActiveMonth = activeYm;
      updateAgendaMonthSummary(activeYm);
    }
  }

  function renderCalendarAgenda(reset = true) {
    const wrap = document.getElementById('calendarAgendaArea');
    const todayKey = toDateKey(new Date());

    if (reset) {
      const dateSet = new Set();
      Object.keys(store.days).forEach((k) => {
        if (k <= todayKey) {
          const d = store.days[k];
          if ((d?.steps || 0) > 0 || d?.memo) dateSet.add(k);
        }
      });
      store.sessions.forEach((s) => {
        if (s?.date && s.date <= todayKey) dateSet.add(s.date);
      });
      agendaAllDates = Array.from(dateSet).sort((a, b) => b.localeCompare(a));
      agendaRenderedCount = 0;
      agendaActiveMonth = '';
      wrap.innerHTML = '';
      wrap.scrollTop = 0;

      if (agendaAllDates.length === 0) {
        const nowYm = todayKey.slice(0, 7);
        agendaActiveMonth = nowYm;
        updateAgendaMonthSummary(nowYm);
        wrap.innerHTML = `<div class="t3-empty">아직 기록된 산책 데이터가 없습니다.<br/>상단 동기화(↻) 또는 실시간 산책 시작을 눌러보세요.</div>`;
        return;
      }

      const firstYm = agendaAllDates[0].slice(0, 7);
      agendaActiveMonth = firstYm;
      updateAgendaMonthSummary(firstYm);
    }

    appendNextAgendaBatch();
  }

  function appendNextAgendaBatch() {
    const wrap = document.getElementById('calendarAgendaArea');
    if (agendaRenderedCount >= agendaAllDates.length) return;

    const oldLoader = wrap.querySelector('.agenda-load-more');
    if (oldLoader) oldLoader.remove();

    const todayKey = toDateKey(new Date());
    const yestKey = getOffsetDateKey(-1);
    const daysKor = ['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'];

    const slice = agendaAllDates.slice(agendaRenderedCount, agendaRenderedCount + AGENDA_BATCH_SIZE);
    agendaRenderedCount += slice.length;

    const getOrCreateMonthDaysContainer = (ymKey, ymLabel) => {
      let sec = wrap.querySelector(`.agenda-month-section[data-ym="${ymKey}"]`);
      if (!sec) {
        sec = document.createElement('div');
        sec.className = 'agenda-month-section';
        sec.dataset.ym = ymKey;
        sec.innerHTML = `
          <div class="agenda-month-header">
            <span class="agenda-month-header-pill">${ymLabel}</span>
          </div>
          <div class="agenda-month-days"></div>`;
        wrap.appendChild(sec);
      }
      return sec.querySelector('.agenda-month-days');
    };

    slice.forEach((key) => {
      const rec = store.days[key];
      const daySessions = store.sessions.filter((s) => s.date === key);
      const steps = Number(rec?.steps || 0);
      const dt = parseDateKey(key);
      const ymKey = key.slice(0, 7);
      const ymLabel = `${dt.getFullYear()}년 ${dt.getMonth() + 1}월`;

      const isToday = key === todayKey;
      const relPrefix = isToday ? '오늘 · ' : (key === yestKey ? '어제 · ' : '');
      const dateNumLabel = `${dt.getMonth() + 1}/${dt.getDate()}`;
      const badge = getBadgeInfo(steps, false);
      const dist = rec?.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(steps);
      const dur = rec?.durationMin || Math.round(steps / 105);

      let cardsHtml = '';
      if (daySessions.length > 0) {
        daySessions.forEach((s) => {
          const hasGps = Array.isArray(s.route) && s.route.length > 1;
          const timeRange = s.startTime
            ? `${formatSessionClock(s.startTime)}${s.endTime ? '~' + formatSessionClock(s.endTime) : ''}`
            : '';
          const thumbHtml = hasGps
            ? `<div class="agenda-thumb">${renderRouteThumbSvg(s.route)}</div>`
            : `<div class="agenda-thumb">${getBadgeSvg(badge.type, 22)}</div>`;
          const sSteps = s.steps ? `${formatNumber(s.steps)}보` : `${formatNumber(steps)}보`;
          const sDist = `${(s.distanceKm || 0).toFixed(2)} km`;
          const sDur = `${s.durationMin || 0}분`;
          const tag = s.source === 'health_connect'
            ? '<span class="source-tag">삼성 건강</span>'
            : s.source === 'gps'
              ? '<span class="source-tag gps">GPS</span>'
              : '';

          cardsHtml += `
            <div class="agenda-card ${hasGps ? 'has-gps' : ''}" data-agenda-session="${s.id}" data-agenda-date="${key}">
              ${thumbHtml}
              <div class="agenda-card-body">
                <div class="agenda-card-top">
                  <span class="agenda-card-title">${escapeHtml(s.title)}</span>
                  ${tag}
                  ${timeRange ? `<span class="agenda-card-time">${timeRange}</span>` : ''}
                </div>
                <div class="agenda-card-line"><strong>${sSteps}</strong> · ${sDist} · ${sDur}</div>
              </div>
              <button class="session-del-btn" data-del-id="${s.id}" title="기록 삭제" aria-label="기록 삭제">✕</button>
            </div>`;
        });
      } else {
        cardsHtml += `
          <div class="agenda-card" data-agenda-date="${key}">
            <div class="agenda-thumb">${getBadgeSvg(badge.type, 22)}</div>
            <div class="agenda-card-body">
              <div class="agenda-card-top">
                <span class="agenda-card-title">${rec?.memo ? escapeHtml(rec.memo) : '일일 걷기 기록'}</span>
              </div>
              <div class="agenda-card-line"><strong>${formatNumber(steps)}보</strong> · ${dist.toFixed(2)} km · ${dur}분</div>
            </div>
          </div>`;
      }

      const dayGroupEl = document.createElement('div');
      dayGroupEl.className = 'agenda-day-group';
      dayGroupEl.innerHTML = `
        <div class="agenda-date-head" data-agenda-date="${key}">
          <div class="agenda-date-left">
            <span class="agenda-date-num ${isToday ? 'is-today' : ''}">${dateNumLabel}</span>
            <span class="agenda-date-sub">${relPrefix}${daysKor[dt.getDay()]}</span>
          </div>
          <div class="agenda-date-right">
            <span>${daySessions.length > 0 ? `${daySessions.length}건` : `${formatNumber(steps)}보`}</span>
            ${getBadgeSvg(badge.type, 16)}
          </div>
        </div>
        <div class="agenda-cards">${cardsHtml}</div>`;
      bindAgendaEvents(dayGroupEl);

      const daysContainer = getOrCreateMonthDaysContainer(ymKey, ymLabel);
      daysContainer.appendChild(dayGroupEl);
    });

    if (agendaRenderedCount < agendaAllDates.length) {
      const loader = document.createElement('div');
      loader.className = 'agenda-load-more';
      loader.textContent = `아래로 스크롤하면 이전 기록을 불러옵니다 (${agendaRenderedCount}/${agendaAllDates.length}일)`;
      wrap.appendChild(loader);
    }
  }

  function bindAgendaEvents(rootEl) {
    rootEl.querySelectorAll('.session-del-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        askDeleteSession(btn.dataset.delId);
      });
    });

    rootEl.querySelectorAll('.agenda-date-head').forEach((el) => {
      el.addEventListener('click', () => {
        selectedDate = el.dataset.agendaDate;
        openDayPopover(selectedDate);
      });
    });

    rootEl.querySelectorAll('.agenda-card').forEach((card) => {
      card.addEventListener('click', () => {
        const sid = card.dataset.agendaSession;
        if (sid) {
          const s = store.sessions.find((x) => x.id === sid);
          if (s && s.route && s.route.length > 1) {
            selectedRouteId = s.id;
            navigateTab('map');
            return;
          } else if (s && s.consentRequired && isNative()) {
            window.WalkLogNative.requestExerciseRoute(s.id);
            return;
          }
        }
        selectedDate = card.dataset.agendaDate;
        openDayPopover(selectedDate);
      });
    });
  }

  function openDayPopover(key) {
    renderDayPopover(key);
    showEl('dayPopoverBack');
    layerOpen('dayPopover', () => hideEl('dayPopoverBack'));
  }

  function renderDayPopover(key) {
    const rec = store.days[key] || { steps: 0, distanceKm: 0, durationMin: 0, memo: '' };
    const steps = Number(rec.steps || 0);
    const dist = rec.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(steps);
    const dur = rec.durationMin || Math.round(steps / 105);
    const isFuture = key > toDateKey(new Date());
    const badge = getBadgeInfo(steps, isFuture);
    const daySessions = store.sessions.filter((s) => s.date === key);

    document.getElementById('dayPopDate').textContent = formatKoreanDate(key);
    document.getElementById('dayPopSubtitle').textContent = isFuture ? '예정된 날짜' : badge.label;
    document.getElementById('dayPopBadgeIco').innerHTML = getBadgeSvg(badge.type, 22) || '📅';

    let html = `
      <div class="cal-detail-stats">
        <div class="cal-detail-box"><span>걸음수</span><strong>${formatNumber(steps)}</strong></div>
        <div class="cal-detail-box"><span>이동 거리</span><strong>${dist.toFixed(2)} km</strong></div>
        <div class="cal-detail-box"><span>산책 시간</span><strong>${dur}분</strong></div>
      </div>`;

    if (rec.memo) {
      html += `<div class="day-pop-memo">📝 ${escapeHtml(rec.memo)}</div>`;
    }
    if (daySessions.length > 0) {
      html += `<div class="session-list">${daySessions.map((s) => renderSessionRow(s)).join('')}</div>`;
    } else if (!isFuture) {
      html += `<div class="muted-text" style="text-align:center;padding:4px 0;">이 날 저장된 GPS 산책 세션이 없습니다.</div>`;
    }

    const body = document.getElementById('dayPopBody');
    body.innerHTML = html;
    bindSessionClicks(body);

    // Disable "이 날 상세 보기" for future dates
    document.getElementById('btnDayPopOpenToday').classList.toggle('hidden', isFuture);
  }

  function closeDayPopover() {
    hideEl('dayPopoverBack');
    layerClose('dayPopover');
  }

  // ---------------- Render: MAP & CURRENT LOCATION (Kakao Map + Leaflet Fallback) ----------------
  function clearMapRouteOverlays() {
    if (kakaoRouteOverlays.length > 0) {
      kakaoRouteOverlays.forEach((ov) => { try { ov.setMap(null); } catch {} });
      kakaoRouteOverlays = [];
    }
    if (kakaoLivePolyline) {
      try { kakaoLivePolyline.setMap(null); } catch {}
      kakaoLivePolyline = null;
    }
    if (routeLayerGroup) routeLayerGroup.clearLayers();
    livePolyline = null;
  }

  function clearMapUserOverlays() {
    if (kakaoUserOverlays.length > 0) {
      kakaoUserOverlays.forEach((ov) => { try { ov.setMap(null); } catch {} });
      kakaoUserOverlays = [];
    }
    if (userLocLayer) userLocLayer.clearLayers();
  }

  function drawLiveWalkPolyline(points) {
    if (!points || points.length < 2) return;
    const displayPts = window.WalkLogGpsFilter
      ? window.WalkLogGpsFilter.processRouteForDisplay(points)
      : points.map((p) => [p.lat, p.lng]);
    if (displayPts.length < 2) return;

    if (mapProvider === 'kakao' && kakaoMap && window.kakao?.maps) {
      const path = displayPts.map((pt) => new window.kakao.maps.LatLng(pt[0], pt[1]));
      if (!kakaoLivePolyline) {
        clearMapRouteOverlays();
        kakaoLivePolyline = new window.kakao.maps.Polyline({
          path,
          strokeWeight: 5,
          strokeColor: '#2d7ff9',
          strokeOpacity: 0.92,
          strokeStyle: 'solid'
        });
        kakaoLivePolyline.setMap(kakaoMap);
        kakaoRouteOverlays.push(kakaoLivePolyline);
      } else {
        kakaoLivePolyline.setPath(path);
      }
      return;
    }
    if (map && routeLayerGroup) {
      if (!livePolyline) {
        routeLayerGroup.clearLayers();
        livePolyline = L.polyline(displayPts, { color: '#2d7ff9', weight: 5 }).addTo(routeLayerGroup);
      } else {
        livePolyline.setLatLngs(displayPts);
      }
    }
  }

  function refreshMapLayout(refitSelected = false) {
    if (mapProvider === 'kakao' && kakaoMap) {
      const prevCenter = kakaoMap.getCenter();
      kakaoMap.relayout();
      if (refitSelected && selectedRouteId) {
        selectRouteOnMap(selectedRouteId);
      } else if (prevCenter) {
        kakaoMap.setCenter(prevCenter);
      }
    } else if (map) {
      map.invalidateSize({ animate: false });
    }
  }

  function initLeafletFallback() {
    if (mapProvider || map || typeof L === 'undefined') return;
    mapProvider = 'leaflet';
    map = L.map('walkMap', { zoomControl: true }).setView([37.5665, 126.9780], 14);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(map);
    routeLayerGroup = L.layerGroup().addTo(map);
    userLocLayer = L.layerGroup().addTo(map);
  }

  function initMapIfNeeded() {
    if (mapProvider) return;
    const container = document.getElementById('walkMap');
    if (!container) return;

    if (window.kakao && window.kakao.maps) {
      if (kakaoSdkLoading) return;
      kakaoSdkLoading = true;
      try {
        window.kakao.maps.load(() => {
          kakaoSdkLoading = false;
          if (mapProvider) return;
          try {
            kakaoMap = new window.kakao.maps.Map(container, {
              center: new window.kakao.maps.LatLng(37.5665, 126.9780),
              level: 4
            });
            const zoomControl = new window.kakao.maps.ZoomControl();
            kakaoMap.addControl(zoomControl, window.kakao.maps.ControlPosition.LEFT);
            mapProvider = 'kakao';

            const btnMapType = document.getElementById('btnToggleMapType');
            if (btnMapType) btnMapType.classList.remove('hidden');

            if (selectedRouteId) {
              selectRouteOnMap(selectedRouteId);
              if (lastKnownUserLoc) {
                updateUserLocationMarker(lastKnownUserLoc[0], lastKnownUserLoc[1], lastKnownUserLoc[2], false);
              }
            } else if (lastKnownUserLoc) {
              updateUserLocationMarker(lastKnownUserLoc[0], lastKnownUserLoc[1], lastKnownUserLoc[2], true);
            } else {
              const latestRoute = store.sessions.find((s) => s.route && s.route.length > 1);
              if (latestRoute) {
                selectRouteOnMap(latestRoute.id);
              } else {
                document.getElementById('mapSelectedInfo').textContent =
                  '저장된 경로를 선택하거나 우측 상단 [내 위치]를 눌러 현재 위치를 확인하세요.';
              }
            }
            setTimeout(() => refreshMapLayout(Boolean(selectedRouteId)), 150);
          } catch (e) {
            console.warn('Kakao Map init failed, falling back to Leaflet:', e);
            initLeafletFallback();
          }
        });
        return;
      } catch (e) {
        kakaoSdkLoading = false;
        console.warn('Kakao Maps SDK load error, falling back to Leaflet:', e);
      }
    }

    initLeafletFallback();
  }

  function updateUserLocationMarker(lat, lng, accuracy, shouldPan) {
    lastKnownUserLoc = [lat, lng, accuracy || 20];

    if (mapProvider === 'kakao' && kakaoMap && window.kakao?.maps) {
      clearMapUserOverlays();
      const center = new window.kakao.maps.LatLng(lat, lng);
      if (accuracy && accuracy < 300) {
        const circle = new window.kakao.maps.Circle({
          center,
          radius: accuracy,
          strokeWeight: 1,
          strokeColor: '#2d7ff9',
          strokeOpacity: 0.45,
          fillColor: '#2d7ff9',
          fillOpacity: 0.14
        });
        circle.setMap(kakaoMap);
        kakaoUserOverlays.push(circle);
      }
      const dotOverlay = new window.kakao.maps.CustomOverlay({
        position: center,
        content: `<div class="my-loc-wrap"><div class="my-loc-pulse"></div><div class="my-loc-dot"></div></div>`,
        xAnchor: 0.5,
        yAnchor: 0.5,
        zIndex: 6
      });
      dotOverlay.setMap(kakaoMap);
      kakaoUserOverlays.push(dotOverlay);

      if (shouldPan) {
        kakaoMap.setLevel(3);
        kakaoMap.panTo(center);
        if (!selectedRouteId) {
          document.getElementById('mapSelectedInfo').innerHTML =
            `📍 <strong>현재 위치 표시됨</strong> (정확도 ±${Math.round(accuracy || 15)}m)`;
        }
      }
      return;
    }

    if (!map || !userLocLayer) return;
    userLocLayer.clearLayers();

    if (accuracy && accuracy < 300) {
      L.circle([lat, lng], {
        radius: accuracy,
        color: '#2d7ff9',
        fillColor: '#2d7ff9',
        fillOpacity: 0.12,
        weight: 1
      }).addTo(userLocLayer);
    }

    const myIcon = L.divIcon({
      className: 'my-loc-icon',
      html: `<div class="my-loc-wrap"><div class="my-loc-pulse"></div><div class="my-loc-dot"></div></div>`,
      iconSize: [22, 22],
      iconAnchor: [11, 11]
    });
    L.marker([lat, lng], { icon: myIcon, zIndexOffset: 900 }).addTo(userLocLayer);

    if (shouldPan) {
      map.setView([lat, lng], 16, { animate: true });
      if (!selectedRouteId) {
        document.getElementById('mapSelectedInfo').innerHTML =
          `📍 <strong>현재 위치 표시됨</strong> (정확도 ±${Math.round(accuracy || 15)}m)`;
      }
    }
  }

  function locateUser(forcePan = false) {
    initMapIfNeeded();
    if (lastKnownUserLoc && forcePan) {
      updateUserLocationMarker(lastKnownUserLoc[0], lastKnownUserLoc[1], lastKnownUserLoc[2], true);
    }

    if (!navigator.geolocation) {
      if (forcePan) showToast('이 기기에서 위치 정보를 지원하지 않습니다.');
      return;
    }

    if (forcePan) {
      document.getElementById('mapSelectedInfo').textContent = '현재 위치를 찾는 중...';
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const shouldPan = forcePan || !selectedRouteId;
        updateUserLocationMarker(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, shouldPan);
      },
      (err) => {
        if (forcePan) {
          showToast('위치 권한을 허용하거나 휴대폰 GPS를 켜주세요.');
          document.getElementById('mapSelectedInfo').textContent =
            '위치 권한이 필요합니다. 휴대폰 설정 → 앱 → 산책로그 → 위치 권한을 허용해주세요.';
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  }

  function renderMapTab() {
    initMapIfNeeded();
    setTimeout(() => refreshMapLayout(Boolean(selectedRouteId)), 120);

    const routeSessions = store.sessions.filter((s) => (s.route && s.route.length > 1) || s.consentRequired);
    document.getElementById('routeCountLabel').textContent = `${routeSessions.length}개`;

    const listEl = document.getElementById('routeList');
    if (routeSessions.length === 0) {
      listEl.innerHTML = `<div class="t3-empty">표시할 GPS 경로가 없습니다.<br/>삼성 건강에서 GPS 켜고 걷기를 기록하거나, <strong>실시간 산책 시작</strong>을 사용해보세요.</div>`;
    } else {
      listEl.innerHTML = routeSessions.map((s) => renderSessionRow(s)).join('');
      bindSessionClicks(listEl);
    }

    if (selectedRouteId) {
      selectRouteOnMap(selectedRouteId);
    } else {
      const latestRoute = store.sessions.find((s) => s.route && s.route.length > 1);
      if (latestRoute) {
        selectRouteOnMap(latestRoute.id);
      } else if (lastKnownUserLoc) {
        updateUserLocationMarker(lastKnownUserLoc[0], lastKnownUserLoc[1], lastKnownUserLoc[2], true);
      } else {
        document.getElementById('mapSelectedInfo').textContent =
          '저장된 경로를 선택하거나 우측 상단 [내 위치]를 눌러 현재 위치를 확인하세요.';
      }
    }
  }

  function selectRouteOnMap(sessionId) {
    const s = store.sessions.find((x) => x.id === sessionId);
    if (!s || !s.route || s.route.length < 2) return;
    selectedRouteId = sessionId;
    initMapIfNeeded();

    // Non-destructive post-processing (despike + Kalman smooth + RDP simplify)
    const gps = window.WalkLogGpsFilter;
    const latlngs = gps
      ? gps.processRouteForDisplay(s.route)
      : s.route.map((pt) => [pt[0], pt[1]]);
    if (latlngs.length < 2) return;

    const displayDistKm = (s.source === 'gps' && gps)
      ? Number((gps.calculateRouteDistanceMeters(latlngs) / 1000).toFixed(2))
      : Number((s.distanceKm || 0).toFixed(2));
    document.getElementById('mapSelectedInfo').innerHTML =
      `<strong>${escapeHtml(s.title)}</strong> · ${s.date} · ${displayDistKm.toFixed(2)} km · ${s.durationMin || 0}분 (${latlngs.length} 보정 포인트)`;

    if (mapProvider === 'kakao' && kakaoMap && window.kakao?.maps) {
      clearMapRouteOverlays();
      const kPath = latlngs.map((pt) => new window.kakao.maps.LatLng(pt[0], pt[1]));
      const poly = new window.kakao.maps.Polyline({
        path: kPath,
        strokeWeight: 5,
        strokeColor: '#18a957',
        strokeOpacity: 0.92,
        strokeStyle: 'solid'
      });
      poly.setMap(kakaoMap);
      kakaoRouteOverlays.push(poly);

      const startOv = new window.kakao.maps.CustomOverlay({
        position: kPath[0],
        content: `<div style="background:#18a957;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">출</div>`,
        xAnchor: 0.5,
        yAnchor: 0.5,
        zIndex: 5
      });
      const endOv = new window.kakao.maps.CustomOverlay({
        position: kPath[kPath.length - 1],
        content: `<div style="background:#e5484d;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">도</div>`,
        xAnchor: 0.5,
        yAnchor: 0.5,
        zIndex: 5
      });
      startOv.setMap(kakaoMap);
      endOv.setMap(kakaoMap);
      kakaoRouteOverlays.push(startOv, endOv);

      const bounds = new window.kakao.maps.LatLngBounds();
      kPath.forEach((ll) => bounds.extend(ll));
      kakaoMap.setBounds(bounds, 36, 36, 36, 36);
      return;
    }

    if (!map || !routeLayerGroup) return;
    routeLayerGroup.clearLayers();

    const poly = L.polyline(latlngs, { color: '#18a957', weight: 5, opacity: 0.92 }).addTo(routeLayerGroup);

    const startIcon = L.divIcon({
      className: 'custom-pin',
      html: `<div style="background:#18a957;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">출</div>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });
    const endIcon = L.divIcon({
      className: 'custom-pin',
      html: `<div style="background:#e5484d;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">도</div>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });

    L.marker(latlngs[0], { icon: startIcon }).addTo(routeLayerGroup);
    L.marker(latlngs[latlngs.length - 1], { icon: endIcon }).addTo(routeLayerGroup);
    map.fitBounds(poly.getBounds(), { padding: [26, 26] });
  }

  function setMapFullscreen(enabled) {
    const card = document.getElementById('mapCard');
    const btn = document.getElementById('btnToggleMapFullscreen');
    if (!card || !btn) return;
    const isFs = !!enabled;
    card.classList.toggle('map-fullscreen', isFs);
    document.body.classList.toggle('map-fs-open', isFs);
    const label = btn.querySelector('.map-fs-label');
    if (label) label.textContent = isFs ? '축소' : '확대';
    btn.setAttribute('aria-label', isFs ? '지도 전체화면 닫기' : '지도 전체화면 확대');
    btn.setAttribute('title', isFs ? '전체화면 닫기' : '전체화면 확대');

    refreshMapLayout(false);
    setTimeout(() => refreshMapLayout(false), 180);
  }

  function openMapFullscreen() {
    const card = document.getElementById('mapCard');
    if (!card || card.classList.contains('map-fullscreen')) return;
    setMapFullscreen(true);
    layerOpen('mapFullscreen', () => setMapFullscreen(false));
  }

  function closeMapFullscreen() {
    const card = document.getElementById('mapCard');
    if (!card || !card.classList.contains('map-fullscreen')) {
      if (layerTokens.mapFullscreen) layerClose('mapFullscreen');
      return;
    }
    setMapFullscreen(false);
    layerClose('mapFullscreen');
  }

  function toggleMapFullscreen() {
    const card = document.getElementById('mapCard');
    if (!card) return;
    if (card.classList.contains('map-fullscreen')) closeMapFullscreen();
    else openMapFullscreen();
  }

  // ---------------- Stats Cumulative Walk Heatmap Popup (Daily / Weekly / Monthly) ----------------
  function clearStatMapOverlays() {
    if (statKakaoOverlays.length > 0) {
      statKakaoOverlays.forEach((ov) => { try { ov.setMap(null); } catch {} });
      statKakaoOverlays = [];
    }
    if (statLeafletGroup) statLeafletGroup.clearLayers();
  }

  function getStatMapRange(period, anchorDate) {
    const d = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate());
    const today = new Date();
    const todayClean = new Date(today.getFullYear(), today.getMonth(), today.getDate());

    if (period === 'daily') {
      const key = toDateKey(d);
      return {
        startKey: key,
        endKey: key,
        title: formatKoreanDate(key),
        badge: '일간',
        canNext: d < todayClean
      };
    }

    if (period === 'weekly') {
      // Monday..Sunday week matching renderStats weekly view
      const dow = d.getDay();
      const monOff = dow === 0 ? -6 : 1 - dow;
      const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + monOff);
      const end = new Date(start);
      end.setDate(start.getDate() + 6);
      const curDow = todayClean.getDay();
      const curMonOff = curDow === 0 ? -6 : 1 - curDow;
      const curWeekStart = new Date(todayClean.getFullYear(), todayClean.getMonth(), todayClean.getDate() + curMonOff);
      return {
        startKey: toDateKey(start),
        endKey: toDateKey(end),
        title: `${formatShortDate(toDateKey(start))}(월) ~ ${formatShortDate(toDateKey(end))}(일)`,
        badge: '주간',
        canNext: start < curWeekStart
      };
    }

    if (period === 'monthly') {
      const y = d.getFullYear();
      const m = d.getMonth();
      const lastDay = new Date(y, m + 1, 0).getDate();
      const startKey = `${y}-${String(m + 1).padStart(2, '0')}-01`;
      const endKey = `${y}-${String(m + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
      const canNext = y < todayClean.getFullYear() || (y === todayClean.getFullYear() && m < todayClean.getMonth());
      return {
        startKey,
        endKey,
        title: `${y}년 ${m + 1}월`,
        badge: '월간',
        canNext
      };
    }

    // yearly
    const y = d.getFullYear();
    return {
      startKey: `${y}-01-01`,
      endKey: `${y}-12-31`,
      title: `${y}년`,
      badge: '연간',
      canNext: y < todayClean.getFullYear()
    };
  }

  function initStatMapIfNeeded(onReady) {
    if (statMapProvider) {
      if (onReady) onReady();
      return;
    }
    const container = document.getElementById('statHeatmapCanvas');
    if (!container) return;

    if (window.kakao && window.kakao.maps) {
      if (statKakaoLoading) return;
      statKakaoLoading = true;
      try {
        window.kakao.maps.load(() => {
          statKakaoLoading = false;
          if (!statMapProvider) {
            try {
              statKakaoMap = new window.kakao.maps.Map(container, {
                center: new window.kakao.maps.LatLng(37.5665, 126.9780),
                level: 4
              });
              const zoomControl = new window.kakao.maps.ZoomControl();
              statKakaoMap.addControl(zoomControl, window.kakao.maps.ControlPosition.LEFT);
              statMapProvider = 'kakao';
              const btnType = document.getElementById('btnStatMapType');
              if (btnType) btnType.classList.remove('hidden');
            } catch (e) {
              console.warn('Stat Kakao Map init failed, falling back to Leaflet:', e);
              initStatLeafletFallback(container);
            }
          }
          if (onReady) onReady();
        });
        return;
      } catch (e) {
        statKakaoLoading = false;
        console.warn('Stat Kakao SDK load error:', e);
      }
    }

    initStatLeafletFallback(container);
    if (onReady) onReady();
  }

  function initStatLeafletFallback(container) {
    if (statMapProvider || typeof L === 'undefined') return;
    statMapProvider = 'leaflet';
    statLeafletMap = L.map(container, { zoomControl: true }).setView([37.5665, 126.9780], 14);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(statLeafletMap);
    statLeafletGroup = L.layerGroup().addTo(statLeafletMap);
  }

  function renderStatHeatmap() {
    const range = getStatMapRange(statMapPeriod, statMapAnchorDate);
    document.getElementById('statMapTitle').textContent = range.title;
    document.getElementById('statMapPeriodBadge').textContent = range.badge;
    document.getElementById('btnStatMapNext').disabled = !range.canNext;

    const matched = (store.sessions || []).filter((s) =>
      s &&
      !String(s.id || '').startsWith('demo-') &&
      s.date >= range.startKey &&
      s.date <= range.endKey &&
      Array.isArray(s.route) &&
      s.route.length >= 2
    );

    const emptyEl = document.getElementById('statMapEmpty');
    const summaryEl = document.getElementById('statMapSummary');

    initStatMapIfNeeded(() => {
      clearStatMapOverlays();
      if (statMapProvider === 'kakao' && statKakaoMap) {
        statKakaoMap.relayout();
      } else if (statLeafletMap) {
        statLeafletMap.invalidateSize({ animate: false });
      }

      if (matched.length === 0) {
        emptyEl.classList.remove('hidden');
        summaryEl.textContent = `${range.title} · GPS 경로 기록 없음`;
        return;
      }
      emptyEl.classList.add('hidden');

      const gps = window.WalkLogGpsFilter;
      const RESAMPLE_STEP_M = 10;   // Subdivide long straight segments every 10m
      const OVERLAP_RADIUS_M = 12;  // Treat walks within ~12m as overlapping on the same path
      const CELL_LAT_SCALE = 7400;  // ~15m per cell
      const CELL_LNG_SCALE = 6000;  // ~15m per cell at Korea latitude

      const resampleCoords = (coords, stepM) => {
        if (coords.length < 2) return coords;
        const out = [coords[0]];
        for (let i = 0; i < coords.length - 1; i++) {
          const a = coords[i];
          const b = coords[i + 1];
          const d = haversineMeters(a[0], a[1], b[0], b[1]);
          if (d > stepM) {
            const parts = Math.ceil(d / stepM);
            for (let k = 1; k < parts; k++) {
              const t = k / parts;
              out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            }
          }
          out.push(b);
        }
        return out;
      };

      // Spatial hash grid storing resampled points from all sessions for exact radius overlap lookup
      const spatialGrid = new Map();
      const processedRoutes = [];
      const resampledRoutes = [];
      let totalDistKm = 0;
      let totalDurMin = 0;

      matched.forEach((sess, sIdx) => {
        const coords = gps
          ? gps.processRouteForDisplay(sess.route)
          : sess.route.map((pt) => [pt[0], pt[1]]);
        if (coords.length < 2) return;
        processedRoutes.push(coords);
        totalDistKm += gps
          ? gps.calculateRouteDistanceMeters(coords) / 1000
          : Number(sess.distanceKm || 0);
        totalDurMin += Number(sess.durationMin || 0);

        const dense = resampleCoords(coords, RESAMPLE_STEP_M);
        resampledRoutes.push(dense);
        for (let i = 0; i < dense.length; i++) {
          const pt = dense[i];
          const gx = Math.floor(pt[0] * CELL_LAT_SCALE);
          const gy = Math.floor(pt[1] * CELL_LNG_SCALE);
          const key = `${gx}_${gy}`;
          let bucket = spatialGrid.get(key);
          if (!bucket) {
            bucket = [];
            spatialGrid.set(key, bucket);
          }
          bucket.push([pt[0], pt[1], sIdx]);
        }
      });

      const countOverlapSessions = (lat, lng) => {
        const gx = Math.floor(lat * CELL_LAT_SCALE);
        const gy = Math.floor(lng * CELL_LNG_SCALE);
        const seen = new Set();
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const bucket = spatialGrid.get(`${gx + dx}_${gy + dy}`);
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) {
              const entry = bucket[b];
              if (seen.has(entry[2])) continue;
              if (haversineMeters(lat, lng, entry[0], entry[1]) <= OVERLAP_RADIUS_M) {
                seen.add(entry[2]);
              }
            }
          }
        }
        return Math.max(1, seen.size);
      };

      if (processedRoutes.length === 0) {
        emptyEl.classList.remove('hidden');
        summaryEl.textContent = `${range.title} · GPS 경로 기록 없음`;
        return;
      }

      // 4-tier thermal density palette (light blue -> cobalt -> orange -> red, matching DriveLog)
      const TIERS = [
        { color: '#38bdf8', weight: 4.5, opacity: 0.82 }, // 1회 (연한 파란색)
        { color: '#2563eb', weight: 5.5, opacity: 0.88 }, // 2~3회 (진한 파란색)
        { color: '#f97316', weight: 6.5, opacity: 0.92 }, // 4~6회 (주황색)
        { color: '#dc2626', weight: 7.5, opacity: 0.96 }  // 7회+ (붉은색)
      ];
      const getTier = (count) => {
        if (count >= 7) return 3;
        if (count >= 4) return 2;
        if (count >= 2) return 1;
        return 0;
      };

      // Group contiguous resampled micro-segments by exact radius-matched density tier
      const tierPolylines = [[], [], [], []];
      let maxOverlap = 1;
      resampledRoutes.forEach((coords) => {
        let curTier = -1;
        let curRun = [];
        for (let i = 0; i < coords.length - 1; i++) {
          const a = coords[i];
          const b = coords[i + 1];
          const freq = countOverlapSessions((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5);
          if (freq > maxOverlap) maxOverlap = freq;
          const tier = getTier(freq);
          if (tier !== curTier) {
            if (curRun.length >= 2) tierPolylines[curTier].push(curRun);
            curTier = tier;
            curRun = [a, b];
          } else {
            curRun.push(b);
          }
        }
        if (curRun.length >= 2 && curTier >= 0) tierPolylines[curTier].push(curRun);
      });

      const isDark = resolveEffectiveTheme() === 'dark';
      const casingColor = isDark ? '#0f141c' : '#ffffff';

      if (statMapProvider === 'kakao' && statKakaoMap && window.kakao?.maps) {
        const km = window.kakao.maps;
        const bounds = new km.LatLngBounds();

        // 1. Contrast casing underneath all routes
        processedRoutes.forEach((coords) => {
          const path = coords.map((p) => {
            const ll = new km.LatLng(p[0], p[1]);
            bounds.extend(ll);
            return ll;
          });
          const casing = new km.Polyline({
            path,
            strokeWeight: 9,
            strokeColor: casingColor,
            strokeOpacity: 0.55,
            strokeStyle: 'solid'
          });
          casing.setMap(statKakaoMap);
          statKakaoOverlays.push(casing);
        });

        // 2. Frequency-colored tiers (cool -> hot drawn on top)
        TIERS.forEach((style, tIdx) => {
          tierPolylines[tIdx].forEach((run) => {
            const path = run.map((p) => new km.LatLng(p[0], p[1]));
            const line = new km.Polyline({
              path,
              strokeWeight: style.weight,
              strokeColor: style.color,
              strokeOpacity: style.opacity,
              strokeStyle: 'solid'
            });
            line.setMap(statKakaoMap);
            statKakaoOverlays.push(line);
          });
        });

        // If a single route, also show start/end pins
        if (processedRoutes.length === 1) {
          const single = processedRoutes[0];
          const startOv = new km.CustomOverlay({
            position: new km.LatLng(single[0][0], single[0][1]),
            content: `<div style="background:#18a957;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">출</div>`,
            xAnchor: 0.5,
            yAnchor: 0.5,
            zIndex: 6
          });
          const endOv = new km.CustomOverlay({
            position: new km.LatLng(single[single.length - 1][0], single[single.length - 1][1]),
            content: `<div style="background:#e5484d;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">도</div>`,
            xAnchor: 0.5,
            yAnchor: 0.5,
            zIndex: 6
          });
          startOv.setMap(statKakaoMap);
          endOv.setMap(statKakaoMap);
          statKakaoOverlays.push(startOv, endOv);
        }

        statKakaoMap.relayout();
        statKakaoMap.setBounds(bounds, 40, 40, 40, 40);
        setTimeout(() => {
          if (statKakaoMap) {
            statKakaoMap.relayout();
            statKakaoMap.setBounds(bounds, 40, 40, 40, 40);
          }
        }, 160);
      } else if (statLeafletMap && statLeafletGroup) {
        const allCoords = [];
        processedRoutes.forEach((coords) => {
          coords.forEach((c) => allCoords.push(c));
          L.polyline(coords, { color: casingColor, weight: 9, opacity: 0.55 }).addTo(statLeafletGroup);
        });
        TIERS.forEach((style, tIdx) => {
          tierPolylines[tIdx].forEach((run) => {
            L.polyline(run, { color: style.color, weight: style.weight, opacity: style.opacity }).addTo(statLeafletGroup);
          });
        });
        if (allCoords.length) {
          statLeafletMap.invalidateSize({ animate: false });
          statLeafletMap.fitBounds(L.latLngBounds(allCoords), { padding: [32, 32] });
        }
      }

      const overlapNote = processedRoutes.length > 1 ? ` · 최대 ${maxOverlap}회 중첩` : '';
      summaryEl.innerHTML =
        `총 <strong>${processedRoutes.length}개 산책 경로</strong> · ${totalDistKm.toFixed(2)} km · ${totalDurMin}분${overlapNote}`;
    });
  }

  function openStatMapOverlay() {
    statMapPeriod = statPeriod;
    statMapAnchorDate = statCurrentAnchorDate ? new Date(statCurrentAnchorDate) : new Date();

    const overlay = document.getElementById('statMapOverlay');
    if (!overlay) return;
    overlay.classList.remove('hidden');
    document.body.classList.add('map-fs-open');
    layerOpen('statMap', hideStatMapOverlayUI);
    renderStatHeatmap();
  }

  function hideStatMapOverlayUI() {
    const overlay = document.getElementById('statMapOverlay');
    if (!overlay) return;
    overlay.classList.add('hidden');
    const mapCard = document.getElementById('mapCard');
    if (!mapCard || !mapCard.classList.contains('map-fullscreen')) {
      document.body.classList.remove('map-fs-open');
    }
  }

  function closeStatMapOverlay() {
    const overlay = document.getElementById('statMapOverlay');
    if (!overlay || overlay.classList.contains('hidden')) return;
    hideStatMapOverlayUI();
    layerClose('statMap');
  }

  function stepStatMap(delta) {
    const d = new Date(statMapAnchorDate);
    if (statMapPeriod === 'daily') {
      d.setDate(d.getDate() + delta);
    } else if (statMapPeriod === 'weekly') {
      d.setDate(d.getDate() + delta * 7);
    } else if (statMapPeriod === 'monthly') {
      d.setMonth(d.getMonth() + delta);
    } else {
      d.setFullYear(d.getFullYear() + delta);
    }
    const today = new Date();
    const todayClean = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    if (delta > 0 && statMapPeriod === 'daily' && d > todayClean) return;
    statMapAnchorDate = d;
    renderStatHeatmap();
  }

  // ---------------- Live GPS Walk Tracker ----------------
  function minimizeLiveWalkOverlay() {
    hideEl('liveWalkOverlay');
    if (liveWalk.active) showEl('liveFloatingPill');
  }

  function openLiveWalkLayer() {
    showEl('liveWalkOverlay');
    hideEl('liveFloatingPill');
    layerOpen('liveWalk', minimizeLiveWalkOverlay);
  }

  function closeLiveWalkLayers() {
    closeLayersBatched(['liveWalk', 'liveGuard']);
  }

  function startLiveWalk() {
    // 새 수동 산책 시작: 직전 종료 세션 가드를 초기화해 정상 재시작을 막지 않는다
    lastStoppedSessionStartMs = null;
    lastStopRequestedAtMs = 0;
    liveWalk = {
      active: true,
      paused: false,
      autoSession: false,
      startTime: Date.now(),
      elapsedSec: 0,
      timerId: null,
      geoWatchId: null,
      points: [],
      distanceM: 0,
      steps: 0
    };

    document.getElementById('liveWalkOverlay').classList.remove('hidden');
    hideEl('liveFloatingPill');
    layerOpen('liveWalk', minimizeLiveWalkOverlay);
    document.getElementById('btnPauseLive').textContent = '일시정지';
    document.getElementById('liveGpsStatus').textContent = 'GPS 위치 수신 중...';
    updateLiveUI();

    liveWalk.timerId = setInterval(() => {
      if (!liveWalk.paused) {
        liveWalk.elapsedSec++;
        updateLiveUI();
      }
    }, 1000);

    if (isNative() && window.WalkLogNative.startLiveTracking) {
      try {
        window.WalkLogNative.startLiveTracking();
      } catch {
        startBrowserGeoWatch();
      }
    } else {
      startBrowserGeoWatch();
    }
  }

  function startBrowserGeoWatch() {
    if (!navigator.geolocation) {
      document.getElementById('liveGpsStatus').textContent = '이 브라우저는 GPS를 지원하지 않습니다.';
      return;
    }
    liveWalk.geoWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (!liveWalk.active || liveWalk.paused) return;
        updateUserLocationMarker(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, false);
        handleNewGpsPoint(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
      },
      (err) => {
        document.getElementById('liveGpsStatus').textContent = '위치 권한을 허용해주세요 (' + err.message + ')';
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
    );
  }

  function handleNewGpsPoint(lat, lng, accuracy) {
    const gps = window.WalkLogGpsFilter;
    const now = Date.now();
    const prev = liveWalk.points[liveWalk.points.length - 1] || null;
    const nextPt = { lat, lng, ts: now, accuracy };

    if (gps) {
      const check = gps.isValidLivePoint(prev, nextPt);
      if (!check.valid) {
        if (check.reason === 'low_accuracy') {
          document.getElementById('liveGpsStatus').textContent =
            `GPS 신호 보정 중 (정확도 ±${Math.round(accuracy || 0)}m · 기준 <${gps.CONFIG.MAX_ACCURACY_METERS}m)`;
        }
        return;
      }
      liveWalk.points.push(nextPt);
      if (liveWalk.points.length > 1) {
        const smoothed = gps.processRouteForDisplay(liveWalk.points);
        liveWalk.distanceM = gps.calculateRouteDistanceMeters(smoothed);
      }
    } else {
      if (accuracy && accuracy >= 20) return;
      if (prev) {
        const d = haversineMeters(prev.lat, prev.lng, lat, lng);
        if (d < 4) return;
        const dtSec = Math.max(0.5, (now - (prev.ts || now)) / 1000);
        if (d / dtSec >= 4.0) return;
        liveWalk.distanceM += d;
      }
      liveWalk.points.push(nextPt);
    }

    if (!isNative()) {
      liveWalk.steps = Math.round(liveWalk.distanceM / STRIDE_METERS);
    }
    document.getElementById('liveGpsStatus').textContent = `GPS 연결됨 (정확도 ±${Math.round(accuracy || 10)}m)`;
    updateLiveUI();

    if (liveWalk.points.length > 1) {
      drawLiveWalkPolyline(liveWalk.points);
    }
    if (mapProvider === 'kakao' && kakaoMap && window.kakao?.maps) {
      kakaoMap.panTo(new window.kakao.maps.LatLng(lat, lng));
    } else if (map) {
      map.panTo([lat, lng]);
    }
  }

  function updateLiveUI() {
    const h = String(Math.floor(liveWalk.elapsedSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((liveWalk.elapsedSec % 3600) / 60)).padStart(2, '0');
    const s = String(liveWalk.elapsedSec % 60).padStart(2, '0');
    document.getElementById('liveTimer').textContent = `${h}:${m}:${s}`;
    document.getElementById('liveDistance').textContent = `${(liveWalk.distanceM / 1000).toFixed(2)} km`;
    document.getElementById('liveSteps').textContent = formatNumber(liveWalk.steps);
    document.getElementById('livePoints').textContent = liveWalk.points.length;
    document.getElementById('livePillText').textContent = `산책 중 ${m}:${s} · ${(liveWalk.distanceM / 1000).toFixed(2)}km`;
  }

  function stopAndSaveLiveWalk() {
    // Pull latest native background GPS/step buffer before stopping
    if (isNative() && window.WalkLogNative.getTrackingSnapshot) {
      try {
        window.onNativeTrackingSnapshot(window.WalkLogNative.getTrackingSnapshot());
      } catch {}
    }
    clearInterval(liveWalk.timerId);
    liveWalk.timerId = null; // 종료 후 새 자동 산책이 다시 붙을 때 타이머가 정상 재가동되도록 정리
    if (liveWalk.geoWatchId != null) navigator.geolocation.clearWatch(liveWalk.geoWatchId);

    // stopLiveTracking() 호출 직전에 종료 세션의 startTime과 요청 시각을 기록해,
    // 네이티브가 ACTION_STOP 직전에 비동기로 다시 보내는 active:true 스냅샷을 잔여 스냅샷으로 걸러낸다.
    lastStoppedSessionStartMs = liveWalk.startTime || null;
    lastStopRequestedAtMs = Date.now();

    if (isNative() && window.WalkLogNative.stopLiveTracking) {
      try { window.WalkLogNative.stopLiveTracking(); } catch {}
    }

    const gps = window.WalkLogGpsFilter;
    const rawRoute = liveWalk.points.map((p) => [p.lat, p.lng]);
    const finalDistM = (gps && rawRoute.length > 1)
      ? gps.calculateRouteDistanceMeters(gps.processRouteForDisplay(rawRoute))
      : liveWalk.distanceM;

    const durMin = Math.max(1, Math.round(liveWalk.elapsedSec / 60));
    const distKm = Number((finalDistM / 1000).toFixed(2));
    const steps = liveWalk.steps || Math.round(finalDistM / STRIDE_METERS);
    const startDt = new Date(liveWalk.startTime || Date.now());
    const endDt = new Date();
    const todayKey = toDateKey(startDt);

    const sessionId = 'gps-' + Date.now();
    const hour = startDt.getHours();
    const title = hour >= 18 || hour < 5 ? '저녁 산책' : hour < 12 ? '아침 산책' : '오후 산책';

    store.sessions.unshift({
      id: sessionId,
      date: todayKey,
      startTime: toLocalIsoString(startDt),
      endTime: toLocalIsoString(endDt),
      title,
      steps,
      distanceKm: distKm,
      durationMin: durMin,
      source: 'gps',
      route: rawRoute
    });

    // Daily steps come strictly from Samsung Health; live walk only records the GPS route session.
    liveWalk.active = false;
    livePolyline = null;
    selectedRouteId = sessionId;
    deduplicateOverlappingSessions();
    saveStore();

    hideEl('liveWalkOverlay');
    hideEl('liveFloatingPill');
    closeLiveWalkLayers();
    showToast(`산책 기록 저장 완료! (${distKm} km, ${formatNumber(steps)}보)`);
    todayViewOffset = 0;
    renderAll();
  }

  // ---------------- GPX Import ----------------
  function parseLocalIsoMs(isoStr) {
    if (!isoStr) return NaN;
    const dt = new Date(isoStr);
    return dt.getTime();
  }

  function findMatchingSessionForGpx(dateKey, startMs, endMs, gpxDistKm) {
    const sameDay = (store.sessions || []).filter(
      (s) => s && s.id && !String(s.id).startsWith('demo-') && s.date === dateKey
    );
    if (sameDay.length === 0) return null;

    const hasValidTime = Number.isFinite(startMs);
    const scoreCandidate = (s) => {
      const hasRoute = Array.isArray(s.route) && s.route.length > 1;
      const sStart = parseLocalIsoMs(s.startTime);
      const sEnd = parseLocalIsoMs(s.endTime) || (Number.isFinite(sStart) ? sStart + (s.durationMin || 20) * 60000 : NaN);

      let timeMatched = false;
      let timeDiffMin = Infinity;
      if (hasValidTime && Number.isFinite(sStart)) {
        const gEnd = Number.isFinite(endMs) && endMs >= startMs ? endMs : startMs + 60000;
        const overlaps = startMs <= sEnd + 10 * 60000 && gEnd >= sStart - 10 * 60000;
        timeDiffMin = Math.abs(startMs - sStart) / 60000;
        if (overlaps || timeDiffMin <= 30) {
          timeMatched = true;
        }
      }

      const distDiff = Math.abs((Number(s.distanceKm) || 0) - gpxDistKm);
      return { s, hasRoute, timeMatched, timeDiffMin, distDiff };
    };

    const scored = sameDay.map(scoreCandidate);

    // 1. Best match: overlapping or within ±30min, preferring sessions without a route yet & health_connect
    const timeMatches = scored.filter((c) => c.timeMatched);
    if (timeMatches.length > 0) {
      timeMatches.sort((a, b) => {
        if (a.hasRoute !== b.hasRoute) return a.hasRoute ? 1 : -1;
        if ((a.s.source === 'health_connect') !== (b.s.source === 'health_connect')) {
          return a.s.source === 'health_connect' ? -1 : 1;
        }
        return a.timeDiffMin - b.timeDiffMin;
      });
      return timeMatches[0].s;
    }

    // 2. Fallback: same-day session without a route (preferring closest distance)
    const routeless = scored.filter((c) => !c.hasRoute);
    if (routeless.length === 1) {
      return routeless[0].s;
    }
    if (routeless.length > 1) {
      routeless.sort((a, b) => a.distDiff - b.distDiff);
      const best = routeless[0];
      if (gpxDistKm <= 0.2 || best.distDiff <= Math.max(1.0, gpxDistKm * 0.5)) {
        return best.s;
      }
    }

    return null;
  }

  function handleGpxImport(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const xml = new DOMParser().parseFromString(reader.result, 'application/xml');
        const trkpts = Array.from(xml.querySelectorAll('trkpt'));
        const pts = trkpts.map((el) => [
          parseFloat(el.getAttribute('lat')),
          parseFloat(el.getAttribute('lon'))
        ]).filter((p) => !isNaN(p[0]) && !isNaN(p[1]));

        if (pts.length < 2) {
          showToast('GPX 파일에 경로 좌표가 부족합니다.');
          return;
        }
        let distM = 0;
        for (let i = 1; i < pts.length; i++) {
          distM += haversineMeters(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
        }
        const gpxDistKm = Number((distM / 1000).toFixed(2));
        const name = xml.querySelector('trk > name')?.textContent?.trim() || file.name.replace(/\.gpx$/i, '');

        // Read first and last valid timestamps from GPX trackpoints (fallback to metadata time)
        let startDt = null;
        let endDt = null;
        for (let i = 0; i < trkpts.length; i++) {
          const t = trkpts[i].querySelector('time')?.textContent?.trim();
          if (t) {
            const d = new Date(t);
            if (!Number.isNaN(d.getTime())) {
              startDt = d;
              break;
            }
          }
        }
        for (let i = trkpts.length - 1; i >= 0; i--) {
          const t = trkpts[i].querySelector('time')?.textContent?.trim();
          if (t) {
            const d = new Date(t);
            if (!Number.isNaN(d.getTime())) {
              endDt = d;
              break;
            }
          }
        }
        if (!startDt) {
          const metaT = xml.querySelector('metadata > time')?.textContent?.trim();
          const d = metaT ? new Date(metaT) : new Date();
          startDt = !Number.isNaN(d.getTime()) ? d : new Date();
        }
        if (!endDt || endDt < startDt) {
          endDt = startDt;
        }

        const dateKey = toDateKey(startDt);
        const startIso = toLocalIsoString(startDt);
        const endIso = toLocalIsoString(endDt);
        const gpxDurMin = endDt > startDt
          ? Math.max(1, Math.round((endDt.getTime() - startDt.getTime()) / 60000))
          : Math.max(1, Math.round(distM / 75));

        const matched = findMatchingSessionForGpx(dateKey, startDt.getTime(), endDt.getTime(), gpxDistKm);
        if (matched) {
          matched.route = pts;
          matched.consentRequired = false;
          if (!matched.distanceKm || matched.distanceKm <= 0) matched.distanceKm = gpxDistKm;
          if (!matched.durationMin || matched.durationMin <= 0) matched.durationMin = gpxDurMin;
          saveStore();
          selectedRouteId = matched.id;
          hideEl('settingsModal');
          renderAll();
          layerHandoffToTab('settings', 'map');
          showToast(`기존 산책 기록(${matched.title})에 GPX 경로를 합쳤습니다!`);
          return;
        }

        const id = 'gpx-' + Date.now();
        store.sessions.unshift({
          id,
          date: dateKey,
          startTime: startIso,
          endTime: endIso,
          title: name,
          steps: Math.round(distM / STRIDE_METERS),
          distanceKm: gpxDistKm,
          durationMin: gpxDurMin,
          source: 'gpx',
          route: pts
        });
        store.sessions.sort((a, b) => (b.startTime || b.date || '').localeCompare(a.startTime || a.date || ''));
        saveStore();
        selectedRouteId = id;
        hideEl('settingsModal');
        renderAll();
        layerHandoffToTab('settings', 'map');
        showToast(`새 GPX 경로(${gpxDistKm.toFixed(2)}km)를 추가했습니다!`);
      } catch {
        showToast('GPX 파싱 오류');
      }
    };
    reader.readAsText(file);
  }

  // ---------------- Navigation & Modals ----------------
  // 뒤로가기(안드로이드 시스템 뒤로가기/좌측 엣지 스와이프 → WebView goBack() → popstate, 및 페이지 내 엣지 스와이프)는
  // 브라우저 히스토리 스택과 1:1로 동기화된 레이어를 최상단부터 하나씩 닫는다.
  // 우선순위: 열린 모달·시트·오버레이 → 하위 화면(전체화면 지도 등) → 이전 탭 → (산책 중이면 종료 보호) → 앱 종료.
  const BACK_STATE_KEY = '__walklogBack';
  let lastPopDuringEdgeGestureAt = 0;
  let edgeGestureActive = false;

  const backNav = (() => {
    const stack = []; // [{ token, onBack }]
    const sid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const FALLBACK_MS = 400;
    let seq = 0;
    let listening = false;
    let normalized = false;
    let pendingTargetLength = null;
    let pendingTimer = null;
    const pendingPops = new Set();
    let popTimer = null;
    const settleCallbacks = [];

    const stateInfo = (state) => (state && state[BACK_STATE_KEY]) || null;

    function writeState(kind, depth) {
      const state = { [BACK_STATE_KEY]: { sid, depth } };
      try {
        if (kind === 'push') window.history.pushState(state, '');
        else window.history.replaceState(state, '');
      } catch {}
    }

    function clearPendingTimer() {
      if (pendingTimer !== null) {
        window.clearTimeout(pendingTimer);
        pendingTimer = null;
      }
    }

    function reconcile(targetDepth) {
      pendingTargetLength = null;
      const bounded = Math.max(0, Math.floor(targetDepth) || 0);
      while (stack.length > bounded) {
        const layer = stack.pop();
        try { layer.onBack(); } catch (err) { console.error(err); }
      }
      if (settleCallbacks.length > 0) {
        const callbacks = settleCallbacks.splice(0);
        callbacks.forEach((cb) => { try { cb(); } catch (err) { console.error(err); } });
      }
      if (pendingPops.size > 0) schedulePopFlush();
      if (typeof onBackNavSettled === 'function') {
        try { onBackNavSettled(); } catch (err) { console.error(err); }
      }
    }

    function goToLength(targetLength) {
      const delta = stack.length - targetLength;
      if (delta <= 0) return;
      pendingTargetLength = targetLength;
      clearPendingTimer();
      pendingTimer = window.setTimeout(() => {
        pendingTimer = null;
        if (pendingTargetLength === targetLength) {
          reconcile(targetLength);
        }
      }, FALLBACK_MS);
      try {
        window.history.go(-delta);
      } catch {
        clearPendingTimer();
        pendingTargetLength = null;
        reconcile(targetLength);
      }
    }

    function schedulePopFlush() {
      if (popTimer !== null) return;
      popTimer = window.setTimeout(() => {
        popTimer = null;
        flushPops();
      }, 0);
    }

    function flushPops() {
      if (pendingTargetLength !== null) {
        schedulePopFlush();
        return;
      }
      if (pendingPops.size === 0) return;
      let minIndex = Infinity;
      pendingPops.forEach((token) => {
        const idx = stack.findIndex((layer) => layer.token === token);
        if (idx >= 0 && idx < minIndex) minIndex = idx;
      });
      pendingPops.clear();
      if (minIndex === Infinity) return;
      if (minIndex >= stack.length) return;
      goToLength(minIndex);
    }

    function onPopState(event) {
      // 시스템 뒤로가기 제스처가 페이지 엣지 제스처 도중에 먼저 처리된 경우를 기록 (중복 실행 방지)
      if (edgeGestureActive) lastPopDuringEdgeGestureAt = Date.now();
      const info = stateInfo(event.state);
      let targetDepth = 0;
      if (info && info.sid === sid && typeof info.depth === 'number') {
        targetDepth = Math.max(0, Math.floor(info.depth));
      }
      clearPendingTimer();
      pendingTargetLength = null;
      if (targetDepth > stack.length) {
        try { window.history.go(stack.length - targetDepth); } catch {}
        return;
      }
      reconcile(targetDepth);
    }

    function start() {
      if (listening) return;
      listening = true;
      window.addEventListener('popstate', onPopState);
      if (!normalized) {
        normalized = true;
        const info = stateInfo(window.history.state);
        if (info && typeof info.depth === 'number' && info.depth > 0) {
          // 레이어가 열린 상태에서 새로고침된 경우: 기본 엔트리로 되돌려 다음 뒤로가기가 깔끔히 이어지게 한다
          try { window.history.go(-info.depth); } catch {}
          return;
        }
      }
      if (!stateInfo(window.history.state)) writeState('replace', 0);
    }

    return {
      start,
      size: () => stack.length,
      tokens: () => stack.map((layer) => layer.token),
      has: (token) => stack.some((layer) => layer.token === token),
      isTop: (token) => stack.length > 0 && stack[stack.length - 1].token === token,
      nextToken: (prefix = 'layer') => `${prefix}:${++seq}`,
      pushLayer(token, onBack) {
        stack.push({ token, onBack });
        writeState('push', stack.length);
      },
      replaceTop(token, onBack) {
        if (stack.length === 0) {
          stack.push({ token, onBack });
          writeState('push', stack.length);
          return;
        }
        stack[stack.length - 1] = { token, onBack };
        writeState('replace', stack.length);
      },
      closeLayer(token) {
        const idx = stack.findIndex((layer) => layer.token === token);
        if (idx < 0) return false;
        goToLength(idx);
        return true;
      },
      requestPop(token) {
        if (!stack.some((layer) => layer.token === token)) return;
        pendingPops.add(token);
        if (popTimer !== null) return;
        schedulePopFlush();
      }
    };
  })();

  // 현재 열려 있는 UI 레이어의 히스토리 토큰 (key → token)
  const layerTokens = {};

  const MODAL_TOKENS = {
    manualModal: 'manual',
    settingsModal: 'settings',
    deleteConfirmModal: 'deleteConfirm',
    backupModal: 'backup',
    fbAccountModal: 'fbAccount'
  };

  function showEl(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
  }

  function hideEl(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  }

  function layerOpen(key, onBack, opts = {}) {
    if (layerTokens[key]) return;
    const token = backNav.nextToken(key);
    const wrapped = () => {
      if (layerTokens[key] === token) delete layerTokens[key];
      onBack();
    };
    layerTokens[key] = token;
    if (opts.replaceTop && backNav.size() > 0) backNav.replaceTop(token, wrapped);
    else backNav.pushLayer(token, wrapped);
  }

  function layerClose(key) {
    const token = layerTokens[key];
    if (!token) return;
    delete layerTokens[key];
    backNav.closeLayer(token);
  }

  // UI에서 레이어를 닫고 같은 히스토리 엔트리를 새 레이어로 교체 (뒤로가기 시 이전 모달이 되살아나지 않음)
  function layerHandoff(oldKey, newKey, onBack) {
    const oldToken = layerTokens[oldKey];
    delete layerTokens[oldKey];
    if (layerTokens[newKey]) return;
    const token = backNav.nextToken(newKey);
    const wrapped = () => {
      if (layerTokens[newKey] === token) delete layerTokens[newKey];
      onBack();
    };
    layerTokens[newKey] = token;
    if (oldToken && backNav.isTop(oldToken)) backNav.replaceTop(token, wrapped);
    else backNav.pushLayer(token, wrapped);
  }

  function closeLayersBatched(keys) {
    keys.forEach((key) => {
      const token = layerTokens[key];
      if (!token) return;
      delete layerTokens[key];
      backNav.requestPop(token);
    });
  }

  function closeModalById(id) {
    hideEl(id);
    const key = MODAL_TOKENS[id];
    if (key) layerClose(key);
  }

  // 탭 이동: 뒤로가기로 이전 탭 복귀
  function navigateTab(tabName) {
    if (tabName === currentTab) {
      switchTab(tabName);
      return;
    }
    const prevTab = currentTab;
    switchTab(tabName);
    backNav.pushLayer(backNav.nextToken('tab'), () => switchTab(prevTab));
  }

  // 열려 있는 레이어를 닫으면서 탭으로 전환: 레이어 히스토리 엔트리를 탭 엔트리로 재사용
  function layerHandoffToTab(oldKey, tabName) {
    const oldToken = layerTokens[oldKey];
    delete layerTokens[oldKey];
    const prevTab = currentTab;
    switchTab(tabName);
    if (oldToken && backNav.has(oldToken)) {
      if (tabName === prevTab) {
        backNav.closeLayer(oldToken);
        return;
      }
      backNav.replaceTop(backNav.nextToken('tab'), () => switchTab(prevTab));
      return;
    }
    if (tabName !== prevTab) {
      backNav.pushLayer(backNav.nextToken('tab'), () => switchTab(prevTab));
    }
  }

  // 산책 기록 중 기본 화면에서 실수로 앱이 종료되지 않도록 1회 안내 가드
  let liveGuardTimer = null;
  let liveGuardCooldownUntil = 0;

  function syncLiveWalkGuard() {
    if (!liveWalk.active) {
      if (layerTokens.liveGuard) closeLayersBatched(['liveGuard']);
      return;
    }
    if (layerTokens.liveGuard) return;
    if (backNav.size() > 0) return;
    if (Date.now() < liveGuardCooldownUntil) return;
    layerOpen('liveGuard', () => {
      if (!liveWalk.active) return;
      liveGuardCooldownUntil = Date.now() + 2000;
      showToast('산책 기록 중이에요. 한 번 더 뒤로가면 앱을 나갑니다.');
      if (liveGuardTimer === null) {
        liveGuardTimer = window.setTimeout(() => {
          liveGuardTimer = null;
          syncLiveWalkGuard();
        }, 2000);
      }
    });
  }

  function onBackNavSettled() {
    syncLiveWalkGuard();
  }

  // ---------------- 좌측 엣지 스와이프 뒤로가기 (페이지 내 제스처) ----------------
  function triggerInPageBack() {
    if (Date.now() - lastPopDuringEdgeGestureAt < 400) return; // 시스템 뒤로가기 제스처와 중복 실행 방지
    if (backNav.size() <= 0) return; // 기본 화면에서는 앱 종료(네이티브 기본 동작)에 맡긴다
    try { window.history.back(); } catch {}
  }

  function attachEdgeBackGesture() {
    const EDGE_ZONE = BACK_EDGE_ZONE_PX;
    const DRAG_TRIGGER = 64;
    const FLICK_TRIGGER = 28;
    const indicator = document.getElementById('edgeBackIndicator');
    let tracking = false;
    let locked = false;
    let startX = 0, startY = 0, startTs = 0, lastDx = 0;

    const resetIndicator = () => {
      if (!indicator) return;
      indicator.classList.remove('visible');
      indicator.style.transform = '';
    };

    const updateIndicator = (dx) => {
      if (!indicator) return;
      indicator.classList.add('visible');
      const progress = Math.min(1, Math.max(0, dx / DRAG_TRIGGER));
      indicator.style.transform = `translate3d(${Math.min(dx * 0.5, 28).toFixed(1)}px, -50%, 0) scale(${(0.85 + progress * 0.15).toFixed(3)})`;
    };

    document.addEventListener('touchstart', (e) => {
      tracking = false;
      locked = false;
      lastDx = 0;
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (t.clientX > EDGE_ZONE) return;
      const target = e.target;
      if (target && target.closest && target.closest('input, textarea, [contenteditable="true"]')) return;
      tracking = true;
      edgeGestureActive = true;
      startX = t.clientX;
      startY = t.clientY;
      startTs = Date.now();
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (!tracking || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!locked) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (dx > 0 && dx >= Math.abs(dy) * 1.2) {
          locked = true;
        } else {
          tracking = false;
          edgeGestureActive = false;
          resetIndicator();
          return;
        }
      }
      lastDx = dx;
      updateIndicator(dx);
    }, { passive: true });

    const finish = (cancelled) => {
      const wasLocked = locked;
      const dx = lastDx;
      const dt = Math.max(1, Date.now() - startTs);
      tracking = false;
      locked = false;
      edgeGestureActive = false;
      lastDx = 0;
      resetIndicator();
      if (cancelled || !wasLocked) return;
      const velocity = dx / dt;
      if (dx >= DRAG_TRIGGER || (dx >= FLICK_TRIGGER && velocity >= 0.35)) {
        triggerInPageBack();
      }
    };

    document.addEventListener('touchend', () => finish(false), { passive: true });
    document.addEventListener('touchcancel', () => finish(true), { passive: true });
  }

  function switchTab(tabName) {
    if (tabName !== 'map') closeMapFullscreen();
    closeStatMapOverlay();
    currentTab = tabName;
    document.body.setAttribute('data-view', tabName);
    document.querySelectorAll('.tab-view').forEach((v) => v.classList.remove('active'));
    document.getElementById(`tab-${tabName}`).classList.add('active');
    document.querySelectorAll('.nav-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    if (tabName === 'stats') renderStats();
    if (tabName === 'calendar') renderCalendar();
    if (tabName === 'map') renderMapTab();
    if (tabName === 'today') renderToday();
  }

  function openManualModal(dateKey, opts = {}) {
    const key = dateKey || getOffsetDateKey(todayViewOffset);
    const rec = store.days[key] || {};
    document.getElementById('inputDate').value = key;
    document.getElementById('inputSteps').value = rec.steps || '';
    document.getElementById('inputDistance').value = rec.distanceKm || '';
    document.getElementById('inputDuration').value = rec.durationMin || '';
    document.getElementById('inputMemo').value = rec.memo || '';
    showEl('manualModal');
    const onBack = () => hideEl('manualModal');
    if (opts.handoffFrom) layerHandoff(opts.handoffFrom, 'manual', onBack);
    else layerOpen('manual', onBack);
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (m) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[m]));
  }

  function renderAll() {
    renderToday();
    if (currentTab === 'stats') renderStats();
    if (currentTab === 'calendar') renderCalendar();
    if (currentTab === 'map') renderMapTab();
  }

  // ---------------- Step Helpers for Swipe & Buttons ----------------
  function stepToday(delta) {
    if (todayViewOffset + delta > 0) return;
    todayViewOffset += delta;
    renderToday();
  }

  function stepStat(delta) {
    if (statOffset + delta > 0) return;
    statOffset += delta;
    document.getElementById('chartTooltip').classList.add('hidden');
    renderStats();
  }

  function stepCalendarMonth(delta) {
    if (delta > 0 && isCalendarAtCurrentOrFutureMonth()) return;
    calMonth += delta;
    if (calMonth < 0) { calMonth = 11; calYear--; }
    if (calMonth > 11) { calMonth = 0; calYear++; }
    renderCalendar();
  }

  // ---------------- Event Wiring ----------------
  function bindEvents() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        if (target === 'today') {
          todayViewOffset = 0;
        } else if (target === 'stats') {
          statOffset = 0;
          document.getElementById('chartTooltip').classList.add('hidden');
        } else if (target === 'calendar') {
          const now = new Date();
          calYear = now.getFullYear();
          calMonth = now.getMonth();
          selectedDate = toDateKey(now);
        } else if (target === 'map' && currentTab === 'map') {
          selectedRouteId = null;
          clearMapRouteOverlays();
        }
        navigateTab(target);
      });
    });

    document.getElementById('btnSync').addEventListener('click', triggerNativeSync);

    document.querySelectorAll('.theme-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        settings.theme = btn.dataset.themeMode || 'system';
        saveSettings();
        applyTheme();
        const names = { system: '시스템 자동', light: '주간 모드', dark: '야간(다크) 모드' };
        showToast(`화면 테마를 "${names[settings.theme] || '시스템 자동'}"(으)로 변경했습니다.`);
      });
    });

    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onMqChange = () => {
        if ((settings.theme || 'system') === 'system') applyTheme();
      };
      if (mq.addEventListener) mq.addEventListener('change', onMqChange);
      else if (mq.addListener) mq.addListener(onMqChange);
    }

    document.getElementById('btnSettings').addEventListener('click', () => {
      document.getElementById('setCircle').value = settings.circleSteps;
      document.getElementById('setTriangle').value = settings.triangleSteps;
      document.getElementById('setX').value = settings.xSteps;
      renderHealthConnectSettingsStatus();
      renderAutoWalkSettingsStatus();
      updateAutoBackupSettingsUI();
      showEl('settingsModal');
      layerOpen('settings', () => hideEl('settingsModal'));
    });

    const btnToggleAutoWalk = document.getElementById('btnToggleAutoWalk');
    if (btnToggleAutoWalk) {
      btnToggleAutoWalk.addEventListener('click', () => {
        if (!isNative() || !window.WalkLogNative.setAutoWalkEnabled) {
          showToast('안드로이드 최신 APK(v1.1.0+)에서 사용할 수 있습니다.');
          return;
        }
        try {
          const st = JSON.parse(window.WalkLogNative.getAutoWalkStatus());
          const next = !st.enabled;
          window.WalkLogNative.setAutoWalkEnabled(next);
          renderAutoWalkSettingsStatus();
          showToast(next ? '자동 산책 감지를 켰습니다.' : '자동 산책 감지를 껐습니다.');
        } catch {}
      });
    }

    const btnOpenLocSet = document.getElementById('btnOpenLocationSettings');
    if (btnOpenLocSet) {
      btnOpenLocSet.addEventListener('click', () => {
        if (isNative() && window.WalkLogNative.openAppLocationSettings) {
          window.WalkLogNative.openAppLocationSettings();
        } else {
          showToast('안드로이드 앱에서 위치 설정을 열 수 있습니다.');
        }
      });
    }

    const btnBatteryExemption = document.getElementById('btnBatteryExemption');
    if (btnBatteryExemption) {
      btnBatteryExemption.addEventListener('click', () => {
        if (isNative() && window.WalkLogNative.requestIgnoreBatteryOptimizations) {
          window.WalkLogNative.requestIgnoreBatteryOptimizations();
        } else {
          showToast('안드로이드 최신 APK(v1.1.4+)에서 설정할 수 있습니다.');
        }
      });
    }

    document.getElementById('btnConfirmDeleteSession').addEventListener('click', executeDeleteSession);

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeModalById(btn.dataset.close);
      });
    });

    // Today navigation & smooth finger-following swipe
    document.getElementById('btnTodayPrev').addEventListener('click', () => {
      animateSlideTransition(document.getElementById('todaySwipeArea'), 1, () => stepToday(-1));
    });
    document.getElementById('btnTodayNext').addEventListener('click', () => {
      if (todayViewOffset >= 0) return;
      animateSlideTransition(document.getElementById('todaySwipeArea'), -1, () => stepToday(1));
    });
    document.getElementById('btnTodayBackToNow').addEventListener('click', () => {
      if (todayViewOffset === 0) return;
      animateSlideTransition(document.getElementById('todaySwipeArea'), -1, () => {
        todayViewOffset = 0;
        renderToday();
      });
    });
    attachHorizontalSwipe(
      document.getElementById('todaySwipeArea'),
      () => stepToday(1),   // swipe left -> next day (toward today)
      () => stepToday(-1),  // swipe right -> previous day (yesterday, etc.)
      { canSwipeLeft: () => todayViewOffset < 0, canSwipeRight: () => true }
    );

    document.getElementById('btnGoCalendar').addEventListener('click', () => navigateTab('calendar'));
    document.getElementById('btnManualAdd').addEventListener('click', () => openManualModal(getOffsetDateKey(todayViewOffset)));

    document.getElementById('manualForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const key = document.getElementById('inputDate').value;
      const steps = parseInt(document.getElementById('inputSteps').value, 10) || 0;
      const distRaw = parseFloat(document.getElementById('inputDistance').value);
      const dist = isNaN(distRaw) ? estimateDistanceKm(steps) : distRaw;
      const dur = parseInt(document.getElementById('inputDuration').value, 10) || Math.round(steps / 105);
      const memo = document.getElementById('inputMemo').value.trim();

      store.days[key] = {
        steps,
        distanceKm: Number(dist.toFixed(2)),
        durationMin: dur,
        calories: estimateCalories(steps),
        memo,
        source: 'manual'
      };
      saveStore();
      closeModalById('manualModal');
      renderAll();
      showToast('산책 기록이 저장되었습니다.');
    });

    // Stats controls & swipe
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        statPeriod = btn.dataset.period;
        statOffset = 0;
        document.getElementById('chartTooltip').classList.add('hidden');
        renderStats();
      });
    });
    document.getElementById('btnStatPrev').addEventListener('click', () => {
      animateSlideTransition(document.getElementById('statsSwipeArea'), 1, () => stepStat(-1));
    });
    document.getElementById('btnStatNext').addEventListener('click', () => {
      if (statOffset >= 0) return;
      animateSlideTransition(document.getElementById('statsSwipeArea'), -1, () => stepStat(1));
    });
    attachHorizontalSwipe(
      document.getElementById('statsSwipeArea'),
      () => stepStat(1),   // swipe left -> newer period
      () => stepStat(-1),  // swipe right -> older period
      { canSwipeLeft: () => statOffset < 0, canSwipeRight: () => true }
    );

    // Calendar controls, mode toggle & swipe
    document.querySelectorAll('.cal-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        calViewMode = btn.dataset.calMode;
        settings.calViewMode = calViewMode;
        saveSettings();
        renderCalendar();
      });
    });
    document.getElementById('btnCalPrev').addEventListener('click', () => {
      animateSlideTransition(document.getElementById('calendarSwipeArea'), 1, () => stepCalendarMonth(-1));
    });
    document.getElementById('btnCalNext').addEventListener('click', () => {
      if (isCalendarAtCurrentOrFutureMonth()) return;
      animateSlideTransition(document.getElementById('calendarSwipeArea'), -1, () => stepCalendarMonth(1));
    });
    attachHorizontalSwipe(
      document.getElementById('calendarSwipeArea'),
      () => stepCalendarMonth(1),   // swipe left -> next month (blocked past current month)
      () => stepCalendarMonth(-1),  // swipe right -> previous month
      { canSwipeLeft: () => !isCalendarAtCurrentOrFutureMonth() }
    );

    // Infinite scroll + sticky month header summary sync for Agenda list
    const agendaWrap = document.getElementById('calendarAgendaArea');
    agendaWrap.addEventListener('scroll', () => {
      syncAgendaActiveMonth();
      if (agendaWrap.scrollTop + agendaWrap.clientHeight >= agendaWrap.scrollHeight - 160) {
        appendNextAgendaBatch();
      }
    }, { passive: true });

    // Day Popover
    document.getElementById('btnCloseDayPop').addEventListener('click', closeDayPopover);
    document.getElementById('dayPopoverBack').addEventListener('click', (e) => {
      if (e.target.id === 'dayPopoverBack') closeDayPopover();
    });
    document.getElementById('btnDayPopEdit').addEventListener('click', () => {
      hideEl('dayPopoverBack');
      openManualModal(selectedDate, { handoffFrom: 'dayPopover' });
    });
    document.getElementById('btnDayPopOpenToday').addEventListener('click', () => {
      const todayMidnight = parseDateKey(toDateKey(new Date()));
      const targetMidnight = parseDateKey(selectedDate);
      const diffDays = Math.round((targetMidnight - todayMidnight) / 86400000);
      hideEl('dayPopoverBack');
      if (diffDays <= 0) {
        todayViewOffset = diffDays;
        layerHandoffToTab('dayPopover', 'today');
      } else {
        layerClose('dayPopover');
      }
    });

    // Map locate me, map type toggle & fullscreen toggle
    document.getElementById('btnLocateMe').addEventListener('click', () => {
      selectedRouteId = null;
      clearMapRouteOverlays();
      locateUser(true);
    });

    const btnMapType = document.getElementById('btnToggleMapType');
    if (btnMapType) {
      btnMapType.addEventListener('click', (e) => {
        e.stopPropagation();
        if (mapProvider !== 'kakao' || !kakaoMap || !window.kakao?.maps) return;
        kakaoIsSkyview = !kakaoIsSkyview;
        kakaoMap.setMapTypeId(
          kakaoIsSkyview ? window.kakao.maps.MapTypeId.HYBRID : window.kakao.maps.MapTypeId.ROADMAP
        );
        btnMapType.classList.toggle('active', kakaoIsSkyview);
        btnMapType.textContent = kakaoIsSkyview ? '지도' : '위성';
      });
    }

    const btnMapFs = document.getElementById('btnToggleMapFullscreen');
    if (btnMapFs) {
      btnMapFs.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMapFullscreen();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeStatMapOverlay();
        closeMapFullscreen();
      }
    });

    // Stats Cumulative Walk Heatmap Popup buttons
    const btnOpenStatMap = document.getElementById('btnOpenStatMap');
    if (btnOpenStatMap) btnOpenStatMap.addEventListener('click', openStatMapOverlay);
    const btnCloseStatMap = document.getElementById('btnCloseStatMap');
    if (btnCloseStatMap) btnCloseStatMap.addEventListener('click', closeStatMapOverlay);
    const btnStatMapPrev = document.getElementById('btnStatMapPrev');
    if (btnStatMapPrev) btnStatMapPrev.addEventListener('click', () => stepStatMap(-1));
    const btnStatMapNext = document.getElementById('btnStatMapNext');
    if (btnStatMapNext) btnStatMapNext.addEventListener('click', () => stepStatMap(1));
    const btnStatMapType = document.getElementById('btnStatMapType');
    if (btnStatMapType) {
      btnStatMapType.addEventListener('click', () => {
        if (statMapProvider !== 'kakao' || !statKakaoMap || !window.kakao?.maps) return;
        statMapIsSkyview = !statMapIsSkyview;
        statKakaoMap.setMapTypeId(
          statMapIsSkyview ? window.kakao.maps.MapTypeId.HYBRID : window.kakao.maps.MapTypeId.ROADMAP
        );
        btnStatMapType.classList.toggle('active', statMapIsSkyview);
        btnStatMapType.textContent = statMapIsSkyview ? '지도' : '위성';
      });
    }

    // Live walk controls
    document.getElementById('btnStartLiveWalk').addEventListener('click', startLiveWalk);
    document.getElementById('btnPauseLive').addEventListener('click', () => {
      liveWalk.paused = !liveWalk.paused;
      document.getElementById('btnPauseLive').textContent = liveWalk.paused ? '계속하기' : '일시정지';
      if (isNative()) {
        try {
          if (liveWalk.paused && window.WalkLogNative.pauseLiveTracking) window.WalkLogNative.pauseLiveTracking();
          if (!liveWalk.paused && window.WalkLogNative.resumeLiveTracking) window.WalkLogNative.resumeLiveTracking();
        } catch {}
      }
    });
    document.getElementById('btnStopLive').addEventListener('click', stopAndSaveLiveWalk);
    document.getElementById('btnMinimizeLive').addEventListener('click', () => {
      hideEl('liveWalkOverlay');
      showEl('liveFloatingPill');
      layerHandoffToTab('liveWalk', 'map');
    });
    document.getElementById('liveFloatingPill').addEventListener('click', () => {
      openLiveWalkLayer();
    });

    // GPX import (now cleanly inside Settings)
    document.getElementById('gpxFileInput').addEventListener('change', (e) => {
      if (e.target.files[0]) handleGpxImport(e.target.files[0]);
      e.target.value = '';
    });

    // Settings buttons
    document.getElementById('btnRequestHcPerm').addEventListener('click', () => {
      if (isNative()) window.WalkLogNative.requestHealthPermissions();
      else showToast('안드로이드 APK에서 헬스 커넥트 권한을 요청할 수 있습니다.');
    });
    document.getElementById('btnOpenHcSettings').addEventListener('click', () => {
      if (isNative()) window.WalkLogNative.openHealthConnectSettings();
      else showToast('안드로이드 APK에서 헬스 커넥트 설정을 열 수 있습니다.');
    });
    document.querySelectorAll('.font-scale-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        settings.fontScale = btn.dataset.fontScale || 'normal';
        saveSettings();
        applyFontScale();
        const names = { normal: '보통', large: '크게', xlarge: '아주 크게' };
        showToast(`글자 크기를 "${names[settings.fontScale] || '보통'}"(으)로 변경했습니다.`);
      });
    });
    document.getElementById('btnSaveThresholds').addEventListener('click', () => {
      settings.circleSteps = parseInt(document.getElementById('setCircle').value, 10) || 10000;
      settings.triangleSteps = parseInt(document.getElementById('setTriangle').value, 10) || 5000;
      settings.xSteps = parseInt(document.getElementById('setX').value, 10) || 2000;
      saveSettings();
      renderAll();
      showToast('달력 기준 걸음수가 저장되었습니다.');
    });
    function legacyCopy(text) {
      try {
        const ta = document.getElementById('backupJsonText');
        if (ta) {
          ta.value = text;
          ta.focus();
          ta.select();
          ta.setSelectionRange(0, text.length);
          if (document.execCommand('copy')) return true;
        }
        const tmp = document.createElement('textarea');
        tmp.value = text;
        tmp.style.position = 'fixed';
        tmp.style.opacity = '0';
        document.body.appendChild(tmp);
        tmp.focus();
        tmp.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(tmp);
        return ok;
      } catch {
        return false;
      }
    }

    function copyTextFallback(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(() => true).catch(() => legacyCopy(text));
      }
      return Promise.resolve(legacyCopy(text));
    }

    function triggerBackupFileDownload(jsonText) {
      const filename = `walklog-backup-${toDateKey(new Date())}.json`;
      const blob = new Blob([jsonText], { type: 'application/json' });
      const file = typeof File !== 'undefined' ? new File([blob], filename, { type: 'application/json' }) : null;
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: '산책로그 백업' }).catch(() => {});
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast('백업 파일 저장을 요청했습니다.');
    }

    function applyImportedBackup(parsed) {
      if (parsed.store) store = parsed.store;
      if (parsed.settings) settings = Object.assign(settings, parsed.settings);
      normalizeSessionTimestamps();
      normalizeDayDurations();
      normalizeGpsSessionDistances();
      deduplicateOverlappingSessions();
      saveStore();
      saveSettings();
      applyTheme();
      renderAll();
      showToast('백업 데이터를 복원했습니다.');
    }

    window.onBackupExportResult = function (ok, msg) {
      if (ok) {
        showToast(`다운로드 폴더에 ${msg} 저장 완료!`);
      } else {
        showToast(msg || '백업 파일 저장에 실패했습니다.');
      }
    };

    document.getElementById('btnExportJson').addEventListener('click', () => {
      const jsonText = buildBackupPayload();
      const dayCount = Object.keys(store.days || {}).length;
      const sessCount = (store.sessions || []).length;
      if (!isNative()) {
        triggerBackupFileDownload(jsonText);
        return;
      }
      if (window.WalkLogNative && window.WalkLogNative.exportBackupJson) {
        try {
          window.WalkLogNative.exportBackupJson(`walklog-backup-${toDateKey(new Date())}.json`, jsonText);
          return;
        } catch {}
      }
      const settingsWasOpen = !document.getElementById('settingsModal').classList.contains('hidden');
      hideEl('settingsModal');
      const sumEl = document.getElementById('backupSummaryText');
      if (sumEl) sumEl.textContent = `총 ${dayCount}일 기록 · ${sessCount}개 산책 경로 (${Math.round(jsonText.length / 1024) || 1}KB)`;
      const ta = document.getElementById('backupJsonText');
      if (ta) ta.value = jsonText;
      showEl('backupModal');
      const backupOnBack = () => hideEl('backupModal');
      if (settingsWasOpen) layerHandoff('settings', 'backup', backupOnBack);
      else layerOpen('backup', backupOnBack);
      copyTextFallback(jsonText).then((copied) => {
        showToast(copied ? '백업 데이터를 클립보드에 복사했습니다!' : '아래 [클립보드 전체 복사] 버튼을 눌러주세요.');
      });
    });

    const chkAutoBackupMonthly = document.getElementById('chkAutoBackupMonthly');
    if (chkAutoBackupMonthly) {
      chkAutoBackupMonthly.addEventListener('change', () => {
        setAutoBackupEnabled(chkAutoBackupMonthly.checked);
        if (chkAutoBackupMonthly.checked) {
          const ran = maybeRunMonthlyAutoBackup();
          if (!ran) {
            if (!nativeBackupBridge()) showToast('매월 1일 자동 백업을 켰어요 · Android APK에서 Download/WalkLog 덮어쓰기로 저장돼요');
            else if (!hasRealWalkData()) showToast('매월 1일 자동 백업을 켰어요 · 산책 기록이 생기면 이번 달 첫 실행 때 백업해요');
            else if (getLastAutoBackupMonth() === seoulYearMonth()) showToast('매월 1일 자동 백업을 켰어요 · 이번 달 자동 백업은 이미 끝났어요');
            else showToast('매월 1일 자동 백업을 켰어요');
          }
        } else {
          showToast('매월 1일 자동 백업을 껐어요');
        }
        updateAutoBackupSettingsUI();
      });
    }
    const btnBackupOverwriteNow = document.getElementById('btnBackupOverwriteNow');
    if (btnBackupOverwriteNow) {
      btnBackupOverwriteNow.addEventListener('click', () => { runManualBackupOverwrite(); });
    }

    const btnCopyBackup = document.getElementById('btnCopyBackup');
    if (btnCopyBackup) {
      btnCopyBackup.addEventListener('click', () => {
        const ta = document.getElementById('backupJsonText');
        const text = (ta && ta.value) || buildBackupPayload();
        copyTextFallback(text).then((copied) => {
          showToast(copied ? '백업 데이터가 클립보드에 복사되었습니다!' : '텍스트를 길게 눌러 전체 선택 후 복사해주세요.');
        });
      });
    }

    const btnShareOrDownloadBackup = document.getElementById('btnShareOrDownloadBackup');
    if (btnShareOrDownloadBackup) {
      btnShareOrDownloadBackup.addEventListener('click', () => {
        const ta = document.getElementById('backupJsonText');
        const text = (ta && ta.value) || buildBackupPayload();
        triggerBackupFileDownload(text);
      });
    }

    const btnRestoreBackupText = document.getElementById('btnRestoreBackupText');
    if (btnRestoreBackupText) {
      btnRestoreBackupText.addEventListener('click', () => {
        const ta = document.getElementById('backupJsonText');
        const raw = ta ? ta.value.trim() : '';
        if (!raw) {
          showToast('복원할 백업 JSON 텍스트를 먼저 붙여넣어 주세요.');
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          applyImportedBackup(parsed);
          closeModalById('backupModal');
        } catch {
          showToast('올바른 백업 JSON 형식이 아닙니다.');
        }
      });
    }

    document.getElementById('importJsonInput').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const r = new FileReader();
      r.onload = () => {
        try {
          const parsed = JSON.parse(r.result);
          applyImportedBackup(parsed);
        } catch {
          showToast('올바른 백업 파일이 아닙니다.');
        }
      };
      r.readAsText(file);
      e.target.value = '';
    });
    document.getElementById('btnHardRefresh').addEventListener('click', () => {
      if (isNative() && window.WalkLogNative.hardReload) {
        window.WalkLogNative.hardReload();
      } else {
        location.reload(true);
      }
    });

    // Firebase Cloud Auto-Sync Modal & Controls
    const openFbModal = () => {
      const settingsWasOpen = !document.getElementById('settingsModal').classList.contains('hidden');
      hideEl('settingsModal');
      const errEl = document.getElementById('fbAuthError');
      if (errEl) errEl.textContent = '';
      updateFirebaseUI();
      showEl('fbAccountModal');
      const fbOnBack = () => hideEl('fbAccountModal');
      if (settingsWasOpen) layerHandoff('settings', 'fbAccount', fbOnBack);
      else layerOpen('fbAccount', fbOnBack);
    };
    const btnFbHeader = document.getElementById('btnFirebaseAccount');
    if (btnFbHeader) btnFbHeader.addEventListener('click', openFbModal);
    const btnOpenFbModal = document.getElementById('btnOpenFbModal');
    if (btnOpenFbModal) btnOpenFbModal.addEventListener('click', openFbModal);

    const fbForm = document.getElementById('fbAuthForm');
    if (fbForm) {
      fbForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!fbAuth) {
          showToast('Firebase 초기화 중입니다. 잠시 후 다시 시도해 주세요.');
          return;
        }
        const email = document.getElementById('fbEmailInput').value.trim();
        const pw = document.getElementById('fbPasswordInput').value;
        const errEl = document.getElementById('fbAuthError');
        errEl.textContent = '로그인 중...';
        try {
          await fbAuth.signInWithEmailAndPassword(email, pw);
          closeModalById('fbAccountModal');
          showToast('Firebase 로그인 완료! 클라우드 자동동기화를 시작합니다.');
        } catch (err) {
          errEl.textContent = firebaseErrorMsg(err);
        }
      });
    }

    const btnFbSignup = document.getElementById('btnFbSignup');
    if (btnFbSignup) {
      btnFbSignup.addEventListener('click', async () => {
        if (!fbAuth) {
          showToast('Firebase 초기화 중입니다. 잠시 후 다시 시도해 주세요.');
          return;
        }
        const email = document.getElementById('fbEmailInput').value.trim();
        const pw = document.getElementById('fbPasswordInput').value;
        const errEl = document.getElementById('fbAuthError');
        if (!email || pw.length < 6) {
          errEl.textContent = '이메일을 입력하고 비밀번호를 6자 이상으로 설정해 주세요.';
          return;
        }
        errEl.textContent = '계정 생성 중...';
        try {
          await fbAuth.createUserWithEmailAndPassword(email, pw);
          closeModalById('fbAccountModal');
          showToast('Firebase 계정을 만들고 자동동기화를 시작했습니다!');
        } catch (err) {
          errEl.textContent = firebaseErrorMsg(err);
        }
      });
    }

    const triggerManualFbSync = async () => {
      if (!fbReady || !fbUser) {
        showToast('먼저 Firebase에 로그인해 주세요.');
        return;
      }
      showToast('Firebase 클라우드와 동기화 중...');
      await refreshFirebaseCloud(true);
      await pushDiffToFirebase(true);
      showToast('Firebase 클라우드 동기화 완료!');
    };
    const btnFbSyncNow = document.getElementById('btnFbSyncNow');
    if (btnFbSyncNow) btnFbSyncNow.addEventListener('click', triggerManualFbSync);
    const btnFbSyncNowSettings = document.getElementById('btnFbSyncNowSettings');
    if (btnFbSyncNowSettings) btnFbSyncNowSettings.addEventListener('click', triggerManualFbSync);

    const btnFbLogout = document.getElementById('btnFbLogout');
    if (btnFbLogout) {
      btnFbLogout.addEventListener('click', async () => {
        if (!fbAuth) return;
        try {
          await fbAuth.signOut();
          closeModalById('fbAccountModal');
          showToast('Firebase 로그아웃했습니다.');
        } catch (err) {
          showToast(firebaseErrorMsg(err));
        }
      });
    }
  }

  // ---------------- Firebase Cloud Auto-Sync (Same project as HaruTodo) ----------------
  const FIREBASE_CONFIG = {
    apiKey: 'AIzaSyC2NldXqWXiAXWoekIJBFnNuxy6LJVm_xo',
    authDomain: 'harutodo-bf5c7.firebaseapp.com',
    projectId: 'harutodo-bf5c7',
    storageBucket: 'harutodo-bf5c7.firebasestorage.app',
    messagingSenderId: '638228683055',
    appId: '1:638228683055:web:67a7b6f007a54d86d7e9da'
  };
  const FB_PENDING_KEY = 'walklog-fb-pending-v1';
  const FB_SYNCED_UID_KEY = 'walklog-fb-synced-uid-v1';
  const FB_DELETED_SESS_KEY = 'walklog-fb-deleted-v1';

  let fbApp = null;
  let fbAuth = null;
  let fbDb = null;
  let fbUser = null;
  let fbReady = false;
  let fbInitialized = false;
  let fbApplyingRemote = false;
  let fbSaving = false;
  let fbSaveQueued = false;
  let fbSyncTimer = null;
  let fbLastRefreshAt = 0;
  let fbUnsubs = [];
  let fbSyncedDays = new Map();
  let fbSyncedSessions = new Map();
  let fbSyncedMetaJson = '';
  let fbLastCloudStatus = '';
  let fbPendingSync = localStorage.getItem(FB_PENDING_KEY) === '1';
  let fbPendingDeleted = new Set(loadJSON(FB_DELETED_SESS_KEY, []));

  function saveFbPendingDeleted() {
    try {
      localStorage.setItem(FB_DELETED_SESS_KEY, JSON.stringify(Array.from(fbPendingDeleted)));
    } catch {}
  }

  function markSessionDeletedForCloud(sessionId) {
    if (!sessionId || String(sessionId).startsWith('demo-')) return;
    fbPendingDeleted.add(sessionId);
    saveFbPendingDeleted();
  }

  function setFbPendingSync(flag) {
    fbPendingSync = Boolean(flag);
    try {
      if (fbPendingSync) localStorage.setItem(FB_PENDING_KEY, '1');
      else localStorage.removeItem(FB_PENDING_KEY);
    } catch {}
  }

  function fbSessionDocId(id) {
    return String(id || '').replace(/[\/.#$\[\]]/g, '_');
  }

  function fbUserRef() {
    if (!fbDb || !fbUser) return null;
    return fbDb.collection('haru_users').doc(fbUser.uid);
  }

  function fbClearUnsubs() {
    fbUnsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
    fbUnsubs = [];
  }

  function firebaseErrorMsg(err) {
    const code = String(err?.code || '');
    if (code.includes('invalid-credential') || code.includes('wrong-password') || code.includes('user-not-found')) {
      return '이메일 또는 비밀번호가 올바르지 않아요.';
    }
    if (code.includes('email-already-in-use')) {
      return '이미 가입된 이메일입니다. [로그인]을 눌러 주세요.';
    }
    if (code.includes('weak-password')) {
      return '비밀번호는 6자 이상으로 설정해 주세요.';
    }
    if (code.includes('invalid-email')) {
      return '올바른 이메일 형식을 입력해 주세요.';
    }
    if (code.includes('network-request-failed')) {
      return 'Firebase 서버에 연결하지 못했어요. 네트워크를 확인해 주세요.';
    }
    return err?.message || 'Firebase 로그인 중 오류가 발생했어요.';
  }

  function updateFirebaseUI(statusNote) {
    if (statusNote) fbLastCloudStatus = statusNote;
    const headerBtn = document.getElementById('btnFirebaseAccount');
    const settingsStatus = document.getElementById('settingsFbStatus');
    const settingsSyncBtn = document.getElementById('btnFbSyncNowSettings');
    const authForm = document.getElementById('fbAuthForm');
    const loggedInView = document.getElementById('fbLoggedInView');
    const emailEl = document.getElementById('fbUserEmailText');
    const detailEl = document.getElementById('fbSyncDetailText');

    const connected = Boolean(fbReady && fbUser);
    if (headerBtn) {
      headerBtn.classList.toggle('connected', connected);
      headerBtn.classList.toggle('syncing', connected && fbSaving);
      headerBtn.title = connected
        ? `Firebase 연결됨 (${fbUser.email || ''})`
        : 'Firebase 클라우드 자동동기화 (로그인 필요)';
    }
    if (settingsStatus) {
      settingsStatus.textContent = connected
        ? `연결됨: ${fbUser.email || ''} · ${fbLastCloudStatus || '실시간 자동동기화 활성'}`
        : '로그인하면 산책 기록과 GPS 경로가 클라우드에 자동 저장·동기화됩니다. (하루투두 계정 그대로 사용 가능)';
    }
    if (settingsSyncBtn) {
      settingsSyncBtn.classList.toggle('hidden', !connected);
    }
    if (authForm && loggedInView) {
      authForm.classList.toggle('hidden', connected);
      loggedInView.classList.toggle('hidden', !connected);
    }
    if (emailEl && connected) {
      emailEl.textContent = fbUser.email || fbUser.uid;
    }
    if (detailEl && connected) {
      detailEl.textContent = fbLastCloudStatus || '실시간 자동동기화 활성';
    }
  }

  function fbBuildMetaObj() {
    return {
      circleSteps: settings.circleSteps,
      triangleSteps: settings.triangleSteps,
      xSteps: settings.xSteps,
      theme: settings.theme,
      fontScale: settings.fontScale || 'normal'
    };
  }

  function fbApplyMetaObj(obj) {
    if (!obj || typeof obj !== 'object') return false;
    let changed = false;
    ['circleSteps', 'triangleSteps', 'xSteps', 'theme', 'fontScale'].forEach((k) => {
      if (obj[k] !== undefined && settings[k] !== obj[k]) {
        settings[k] = obj[k];
        changed = true;
      }
    });
    if (changed) {
      saveSettings(true);
      applyTheme();
      applyFontScale();
    }
    return changed;
  }

  async function fbCommitOps(ops) {
    if (!fbDb || !ops.length) return;
    const CHUNK = 400;
    for (let i = 0; i < ops.length; i += CHUNK) {
      const batch = fbDb.batch();
      const slice = ops.slice(i, i + CHUNK);
      slice.forEach((op) => {
        if (op.type === 'delete') batch.delete(op.ref);
        else if (op.merge) batch.set(op.ref, op.data, { merge: true });
        else batch.set(op.ref, op.data);
      });
      await batch.commit();
    }
  }

  function scheduleFirebaseSync() {
    if (fbApplyingRemote || settings.demoLoaded) return;
    const hasSyncedAccount = Boolean(fbUser || localStorage.getItem(FB_SYNCED_UID_KEY));
    if (hasSyncedAccount) {
      setFbPendingSync(true);
    }
    if (!fbReady || !fbUser) return;
    clearTimeout(fbSyncTimer);
    fbSyncTimer = setTimeout(() => {
      fbSyncTimer = null;
      pushDiffToFirebase(false);
    }, 700);
  }

  async function pushDiffToFirebase(force = false) {
    if (!fbReady || !fbUser || (!fbInitialized && !force)) return false;
    if (settings.demoLoaded) return false;
    if (!navigator.onLine) {
      setFbPendingSync(true);
      updateFirebaseUI('오프라인 (연결 시 자동 업로드)');
      return false;
    }
    if (fbSaving) {
      fbSaveQueued = true;
      return false;
    }
    fbSaving = true;
    updateFirebaseUI('클라우드 저장 중...');
    try {
      const uRef = fbUserRef();
      const daysCol = uRef.collection('walklog_days');
      const sessCol = uRef.collection('walklog_sessions');
      const metaRef = uRef.collection('walklog_meta').doc('state');
      const nowIso = new Date().toISOString();
      const ops = [];

      const nextDayMap = new Map();
      const localDays = store.days || {};
      Object.keys(localDays).forEach((dateKey) => {
        const payload = JSON.stringify(localDays[dateKey]);
        nextDayMap.set(dateKey, payload);
        if (fbSyncedDays.get(dateKey) !== payload) {
          ops.push({ type: 'set', ref: daysCol.doc(dateKey), data: { payload, updatedAt: nowIso } });
        }
      });
      fbSyncedDays.forEach((_, dateKey) => {
        if (!nextDayMap.has(dateKey)) {
          ops.push({ type: 'delete', ref: daysCol.doc(dateKey) });
        }
      });

      const nextSessMap = new Map();
      (store.sessions || []).forEach((s) => {
        if (!s || !s.id || String(s.id).startsWith('demo-')) return;
        const docId = fbSessionDocId(s.id);
        const payload = JSON.stringify(s);
        nextSessMap.set(docId, payload);
        if (fbSyncedSessions.get(docId) !== payload) {
          ops.push({ type: 'set', ref: sessCol.doc(docId), data: { payload, updatedAt: nowIso } });
        }
      });
      fbSyncedSessions.forEach((_, docId) => {
        if (!nextSessMap.has(docId)) {
          ops.push({ type: 'delete', ref: sessCol.doc(docId) });
        }
      });

      const metaJson = JSON.stringify(fbBuildMetaObj());
      if (metaJson !== fbSyncedMetaJson) {
        ops.push({ type: 'set', ref: metaRef, data: { payload: metaJson, updatedAt: nowIso } });
      }

      if (ops.length > 0) {
        await fbCommitOps(ops);
      }

      fbSyncedDays = nextDayMap;
      fbSyncedSessions = nextSessMap;
      fbSyncedMetaJson = metaJson;
      if (fbPendingDeleted.size > 0) {
        fbPendingDeleted.clear();
        saveFbPendingDeleted();
      }
      setFbPendingSync(false);
      try { localStorage.setItem(FB_SYNCED_UID_KEY, fbUser.uid); } catch {}
      const tStr = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
      updateFirebaseUI(`자동동기화 완료 (${tStr})`);
      return true;
    } catch (err) {
      console.error('Firebase push error:', err);
      setFbPendingSync(true);
      updateFirebaseUI('동기화 대기 중 (재시도 예정)');
      return false;
    } finally {
      fbSaving = false;
      updateFirebaseUI();
      if (fbSaveQueued) {
        fbSaveQueued = false;
        setTimeout(() => pushDiffToFirebase(false), 300);
      }
    }
  }

  async function refreshFirebaseCloud(forceRender = false) {
    if (!fbDb || !fbUser) return false;
    const uRef = fbUserRef();
    try {
      updateFirebaseUI('클라우드 불러오는 중...');
      const [dSnap, sSnap, mDoc] = await Promise.all([
        uRef.collection('walklog_days').get({ source: 'server' }).catch(() => uRef.collection('walklog_days').get()),
        uRef.collection('walklog_sessions').get({ source: 'server' }).catch(() => uRef.collection('walklog_sessions').get()),
        uRef.collection('walklog_meta').doc('state').get({ source: 'server' }).catch(() => uRef.collection('walklog_meta').doc('state').get())
      ]);

      const srvDays = {};
      const nextDayMap = new Map();
      dSnap.forEach((doc) => {
        const pl = doc.data()?.payload;
        if (typeof pl === 'string') {
          try {
            const o = JSON.parse(pl);
            if (o && typeof o === 'object') {
              srvDays[doc.id] = o;
              nextDayMap.set(doc.id, pl);
            }
          } catch {}
        }
      });

      const srvSessionsMap = new Map();
      const nextSessMap = new Map();
      sSnap.forEach((doc) => {
        const pl = doc.data()?.payload;
        if (typeof pl === 'string') {
          try {
            const o = JSON.parse(pl);
            if (o && o.id) {
              srvSessionsMap.set(o.id, o);
              nextSessMap.set(doc.id, pl);
            }
          } catch {}
        }
      });

      const hasCloudData = nextDayMap.size > 0 || nextSessMap.size > 0;
      if (hasCloudData && settings.demoLoaded) {
        clearDemoData();
      }

      const isFirstSyncForUid = localStorage.getItem(FB_SYNCED_UID_KEY) !== fbUser.uid;
      const shouldMergeLocal = (isFirstSyncForUid || fbPendingSync) && !settings.demoLoaded;
      let localRoutePreserved = false;

      fbApplyingRemote = true;
      try {
        // Apply server days; merge local on first login, offline pending edits, OR fresh Health Connect syncs
        const mergedDays = { ...srvDays };
        let hcOverrodeCloud = false;
        if (shouldMergeLocal || hcAuthoritativeDates.size > 0) {
          Object.keys(store.days || {}).forEach((k) => {
            const loc = store.days[k];
            const cld = mergedDays[k];
            if (!cld) {
              if (shouldMergeLocal || hcAuthoritativeDates.has(k)) mergedDays[k] = loc;
            } else if (hcAuthoritativeDates.has(k) || (shouldMergeLocal && (fbPendingSync || loc.source === 'health_connect'))) {
              // Fresh local Health Connect sync or pending local edit is authoritative (fixes previously inflated cloud counts)
              if (Number(cld.steps || 0) !== Number(loc.steps || 0)) hcOverrodeCloud = true;
              mergedDays[k] = {
                ...cld,
                ...loc,
                memo: fbPendingSync ? (loc.memo ?? cld.memo ?? '') : (cld.memo || loc.memo || ''),
                ...(Array.isArray(loc.hourlySteps) && loc.hourlySteps.length === 24
                  ? { hourlySteps: loc.hourlySteps }
                  : (Array.isArray(cld.hourlySteps) && cld.hourlySteps.length === 24 ? { hourlySteps: cld.hourlySteps } : {})),
                ...(Array.isArray(loc.hourlyDistKm) && loc.hourlyDistKm.length === 24
                  ? { hourlyDistKm: loc.hourlyDistKm }
                  : (Array.isArray(cld.hourlyDistKm) && cld.hourlyDistKm.length === 24 ? { hourlyDistKm: cld.hourlyDistKm } : {}))
              };
            } else if (shouldMergeLocal) {
              mergedDays[k] = {
                steps: Math.max(Number(cld.steps || 0), Number(loc.steps || 0)),
                distanceKm: Math.max(Number(cld.distanceKm || 0), Number(loc.distanceKm || 0)),
                durationMin: Math.max(Number(cld.durationMin || 0), Number(loc.durationMin || 0)),
                calories: Math.max(Number(cld.calories || 0), Number(loc.calories || 0)),
                memo: fbPendingSync ? (loc.memo ?? cld.memo ?? '') : (cld.memo || loc.memo || ''),
                ...(Array.isArray(loc.hourlySteps) && loc.hourlySteps.length === 24
                  ? { hourlySteps: loc.hourlySteps }
                  : (Array.isArray(cld.hourlySteps) && cld.hourlySteps.length === 24 ? { hourlySteps: cld.hourlySteps } : {})),
                ...(Array.isArray(loc.hourlyDistKm) && loc.hourlyDistKm.length === 24
                  ? { hourlyDistKm: loc.hourlyDistKm }
                  : (Array.isArray(cld.hourlyDistKm) && cld.hourlyDistKm.length === 24 ? { hourlyDistKm: cld.hourlyDistKm } : {}))
              };
            }
          });
        }
        store.days = mergedDays;
        if (hcOverrodeCloud) localRoutePreserved = true;

        // Apply server sessions; always protect existing local GPS routes from being overwritten by empty server routes
        const localById = new Map(
          (store.sessions || []).filter((s) => s && s.id).map((s) => [s.id, s])
        );
        const mergedSessMap = new Map();
        srvSessionsMap.forEach((cld, id) => {
          const loc = localById.get(id);
          const cldRoute = Array.isArray(cld.route) ? cld.route : [];
          const locRoute = loc && Array.isArray(loc.route) ? loc.route : [];
          const bestRoute = locRoute.length > cldRoute.length ? locRoute : cldRoute;
          if (locRoute.length > cldRoute.length) localRoutePreserved = true;
          mergedSessMap.set(id, {
            ...cld,
            route: bestRoute,
            consentRequired: bestRoute.length > 1 ? false : Boolean(cld.consentRequired)
          });
        });
        fbPendingDeleted.forEach((delId) => mergedSessMap.delete(delId));
        if (shouldMergeLocal) {
          (store.sessions || []).forEach((loc) => {
            if (!loc || !loc.id || String(loc.id).startsWith('demo-') || fbPendingDeleted.has(loc.id)) return;
            const cld = mergedSessMap.get(loc.id);
            if (!cld) {
              mergedSessMap.set(loc.id, loc);
            } else {
              const locRoute = Array.isArray(loc.route) ? loc.route : [];
              const cldRoute = Array.isArray(cld.route) ? cld.route : [];
              const bestRoute = locRoute.length > cldRoute.length ? locRoute : cldRoute;
              mergedSessMap.set(loc.id, {
                ...cld,
                ...loc,
                route: bestRoute,
                consentRequired: bestRoute.length > 1 ? false : Boolean(cld.consentRequired && loc.consentRequired)
              });
            }
          });
        }
        store.sessions = Array.from(mergedSessMap.values()).sort((a, b) =>
          (b.startTime || b.date || '').localeCompare(a.startTime || a.date || '')
        );

        normalizeSessionTimestamps();
        normalizeDayDurations();
        normalizeGpsSessionDistances();
        deduplicateOverlappingSessions();

        const mPayload = mDoc.exists ? mDoc.data()?.payload : '';
        if (typeof mPayload === 'string' && mPayload) {
          try {
            if (!fbPendingSync) fbApplyMetaObj(JSON.parse(mPayload));
            fbSyncedMetaJson = mPayload;
          } catch {}
        }

        fbSyncedDays = nextDayMap;
        fbSyncedSessions = nextSessMap;
        saveStore(true);
      } finally {
        fbApplyingRemote = false;
      }

      fbInitialized = true;
      fbLastRefreshAt = Date.now();
      try { localStorage.setItem(FB_SYNCED_UID_KEY, fbUser.uid); } catch {}
      if (forceRender) renderAll();
      scheduleAutoBackupCheck(600); // 클라우드 데이터 로드 완료 후 이번 달 자동 백업 점검

      // Upload only if there are local-only records, pending edits, pending deletes, or preserved local GPS routes
      if (shouldMergeLocal || fbPendingDeleted.size > 0 || localRoutePreserved) {
        await pushDiffToFirebase(true);
      } else {
        const tStr = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
        updateFirebaseUI(`실시간 동기화 연결됨 (${tStr})`);
      }
      return true;
    } catch (err) {
      console.error('Firebase refresh error:', err);
      updateFirebaseUI('클라우드 불러오기 오류');
      return false;
    }
  }

  function subscribeFirebaseRealtime() {
    fbClearUnsubs();
    const uRef = fbUserRef();
    if (!uRef) return;
    const onErr = (err) => console.warn('Firebase realtime error:', err);

    fbUnsubs.push(
      uRef.collection('walklog_days').onSnapshot((snap) => {
        if (!fbInitialized || fbSaving || fbSyncTimer || snap.metadata?.hasPendingWrites) return;
        let changed = false;
        fbApplyingRemote = true;
        try {
          snap.docChanges().forEach((chg) => {
            const dateKey = chg.doc.id;
            if (chg.type === 'removed') {
              if (store.days[dateKey]) {
                delete store.days[dateKey];
                fbSyncedDays.delete(dateKey);
                changed = true;
              }
            } else {
              const pl = chg.doc.data()?.payload;
              if (typeof pl === 'string' && pl !== fbSyncedDays.get(dateKey)) {
                try {
                  store.days[dateKey] = JSON.parse(pl);
                  fbSyncedDays.set(dateKey, pl);
                  changed = true;
                } catch {}
              }
            }
          });
          if (changed) saveStore(true);
        } finally {
          fbApplyingRemote = false;
        }
        if (changed) {
          renderAll();
          const tStr = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
          updateFirebaseUI(`실시간 동기화됨 (${tStr})`);
        }
      }, onErr)
    );

    fbUnsubs.push(
      uRef.collection('walklog_sessions').onSnapshot((snap) => {
        if (!fbInitialized || fbSaving || fbSyncTimer || snap.metadata?.hasPendingWrites) return;
        let changed = false;
        fbApplyingRemote = true;
        try {
          const mapById = new Map((store.sessions || []).map((s) => [s.id, s]));
          snap.docChanges().forEach((chg) => {
            const docId = chg.doc.id;
            if (chg.type === 'removed') {
              const prevStr = fbSyncedSessions.get(docId);
              if (prevStr) {
                try {
                  const prevObj = JSON.parse(prevStr);
                  if (prevObj?.id && mapById.has(prevObj.id)) {
                    mapById.delete(prevObj.id);
                    changed = true;
                  }
                } catch {}
                fbSyncedSessions.delete(docId);
              }
            } else {
              const pl = chg.doc.data()?.payload;
              if (typeof pl === 'string' && pl !== fbSyncedSessions.get(docId)) {
                try {
                  const obj = JSON.parse(pl);
                  if (obj && obj.id) {
                    mapById.set(obj.id, obj);
                    fbSyncedSessions.set(docId, pl);
                    changed = true;
                  }
                } catch {}
              }
            }
          });
          if (changed) {
            store.sessions = Array.from(mapById.values()).sort((a, b) =>
              (b.startTime || b.date || '').localeCompare(a.startTime || a.date || '')
            );
            saveStore(true);
          }
        } finally {
          fbApplyingRemote = false;
        }
        if (changed) {
          renderAll();
          const tStr = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
          updateFirebaseUI(`실시간 동기화됨 (${tStr})`);
        }
      }, onErr)
    );

    fbUnsubs.push(
      uRef.collection('walklog_meta').doc('state').onSnapshot((doc) => {
        if (!fbInitialized || fbSaving || fbSyncTimer || !doc.exists || doc.metadata?.hasPendingWrites) return;
        const pl = doc.data()?.payload;
        if (typeof pl !== 'string' || pl === fbSyncedMetaJson) return;
        fbApplyingRemote = true;
        try {
          const changed = fbApplyMetaObj(JSON.parse(pl));
          fbSyncedMetaJson = pl;
          if (changed) renderAll();
        } catch {} finally {
          fbApplyingRemote = false;
        }
      }, onErr)
    );
  }

  function initFirebase(attempt = 0) {
    if (!window.firebase || !window.firebase.auth || !window.firebase.firestore) {
      if (attempt < 20) setTimeout(() => initFirebase(attempt + 1), 250);
      return;
    }
    try {
      fbApp = firebase.apps.length ? firebase.app() : firebase.initializeApp(FIREBASE_CONFIG);
      fbAuth = firebase.auth();
      fbDb = firebase.firestore();
      fbAuth.onAuthStateChanged(async (user) => {
        fbClearUnsubs();
        if (!user) {
          fbUser = null;
          fbReady = false;
          fbInitialized = false;
          fbSyncedDays = new Map();
          fbSyncedSessions = new Map();
          fbSyncedMetaJson = '';
          updateFirebaseUI('로그인 필요');
          return;
        }
        fbUser = user;
        fbReady = true;
        fbInitialized = false;
        updateFirebaseUI('연결 중...');
        await refreshFirebaseCloud(true);
        subscribeFirebaseRealtime();
      });

      window.addEventListener('online', () => {
        if (fbReady && fbPendingSync) pushDiffToFirebase(false);
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || !fbReady || fbSaving || fbSyncTimer) return;
        if (fbPendingSync && navigator.onLine) {
          pushDiffToFirebase(false);
        } else if (Date.now() - fbLastRefreshAt > 30000) {
          refreshFirebaseCloud(true);
        }
      });
    } catch (e) {
      console.error('Firebase init error:', e);
    }
  }

  // ---------------- Boot ----------------
  function init() {
    if (isNative()) {
      document.documentElement.classList.add('is-native');
    } else if (isAndroidWebView()) {
      document.documentElement.classList.add('is-android-webview');
    }
    applyTheme();
    applyFontScale();
    normalizeSessionTimestamps();
    normalizeDayDurations();
    normalizeGpsSessionDistances();
    deduplicateOverlappingSessions();
    initStaticBadgeIcons();
    bindEvents();
    backNav.start();
    attachEdgeBackGesture();
    if (!isNative() && Object.keys(store.days).length === 0 && !settings.demoLoaded) {
      loadDemoData();
    }
    updateSyncSubtitle();
    renderAll();
    const deepLinkDate = readDeepLinkDate();
    if (deepLinkDate) applyDeepLinkDate(deepLinkDate);
    checkNativeStatus();
    importPendingAutoWalks();
    initFirebase();
    updateAutoBackupSettingsUI();
    scheduleAutoBackupCheck(700); // 앱 실행 시 이번 달 자동 백업 점검
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduleAutoBackupCheck(800); // 포그라운드 복귀
    });
    window.addEventListener('pageshow', (e) => { if (e.persisted) scheduleAutoBackupCheck(800); });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
