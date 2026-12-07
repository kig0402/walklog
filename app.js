(() => {
  'use strict';

  const STORAGE_KEY = 'walklog_data_v1';
  const SETTINGS_KEY = 'walklog_settings_v1';
  const STRIDE_METERS = 0.72; // average walking stride in meters

  const defaultSettings = {
    theme: 'auto', // 'light' | 'dark' | 'auto'
    circleSteps: 10000,
    triangleSteps: 5000,
    xSteps: 2000,
    demoLoaded: false
  };

  let settings = loadJSON(SETTINGS_KEY, defaultSettings);
  let store = loadJSON(STORAGE_KEY, {
    days: {},       // { 'YYYY-MM-DD': { steps, distanceKm, durationMin, calories, memo, source } }
    sessions: [],   // [{ id, date, startTime, endTime, title, steps, distanceKm, durationMin, source, route: [[lat,lng],...], consentRequired }]
    lastSync: null
  });

  // UI state
  let currentTab = 'today';
  let statPeriod = 'daily'; // 'daily' | 'weekly' | 'monthly'
  let statOffset = 0;       // 0 = latest window, -1 = previous, etc.
  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth(); // 0..11
  let selectedDate = toDateKey(new Date());

  // Map state
  let map = null;
  let routeLayerGroup = null;
  let livePolyline = null;
  let selectedRouteId = null;

  // Live walk state
  let liveWalk = {
    active: false,
    paused: false,
    startTime: 0,
    elapsedSec: 0,
    timerId: null,
    geoWatchId: null,
    points: [],     // [{ lat, lng, ts }]
    distanceM: 0,
    steps: 0,
    baseNativeSteps: null
  };

  const isNative = () => typeof window.WalkLogNative !== 'undefined';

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

  function saveStore() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  }

  function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  function toDateKey(d) {
    const dt = d instanceof Date ? d : new Date(d);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function parseDateKey(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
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

  function getBadgeInfo(steps, isFuture = false) {
    if (isFuture) return { type: 'none', symbol: '', label: '예정', cls: 'badge-none', txtCls: '' };
    const s = Number(steps || 0);
    if (s >= settings.circleSteps) {
      return { type: 'circle', symbol: '○', label: '1만보 완료 ○', cls: 'badge-circle', txtCls: 'txt-circle', color: 'var(--circle)' };
    }
    if (s >= settings.triangleSteps) {
      return { type: 'triangle', symbol: '△', label: '5천보 이상 △', cls: 'badge-triangle', txtCls: 'txt-triangle', color: 'var(--triangle)' };
    }
    if (s > settings.xSteps) {
      return { type: 'mid', symbol: '·', label: '조금 더 걸어봐요', cls: 'badge-mid', txtCls: 'txt-mid', color: 'var(--mid)' };
    }
    return { type: 'x', symbol: '✕', label: '2천보 이하 ✕', cls: 'badge-x', txtCls: 'txt-x', color: 'var(--x)' };
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
  }

  // ---------------- Theme ----------------
  function applyTheme() {
    let dark = false;
    if (settings.theme === 'dark') dark = true;
    else if (settings.theme === 'light') dark = false;
    else {
      const hour = new Date().getHours();
      dark = hour >= 19 || hour < 6; // Evening walk auto dark mode!
    }
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#0b1120' : '#ffffff');
    if (isNative() && window.WalkLogNative.setSystemBarTheme) {
      try { window.WalkLogNative.setSystemBarTheme(dark); } catch {}
    }
  }

  // ---------------- Demo Data ----------------
  function loadDemoData() {
    const today = new Date();
    const pattern = [11420, 8350, 12800, 1650, 6200, 10450, 3400, 14200, 9100, 10890, 1200, 7450, 11200, 5600, 10150, 4200, 13400, 8800, 1900, 10600, 6900];
    for (let i = 0; i < 30; i++) {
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

  // ---------------- Native Health Connect Bridge ----------------
  function checkNativeStatus() {
    const banner = document.getElementById('hcBanner');
    const title = document.getElementById('hcBannerTitle');
    const desc = document.getElementById('hcBannerDesc');
    const btn = document.getElementById('btnHcAction');

    if (!isNative()) {
      banner.classList.remove('hidden');
      title.textContent = '웹 미리보기 모드';
      desc.textContent = '갤럭시 S25에 APK를 설치하면 삼성 건강(헬스 커넥트)과 자동 연동됩니다.';
      btn.textContent = settings.demoLoaded ? '샘플 지우기' : '샘플 보기';
      btn.onclick = () => {
        if (settings.demoLoaded) {
          clearDemoData();
          showToast('샘플 데이터를 지웠습니다.');
        } else {
          loadDemoData();
          showToast('샘플 데이터를 불러왔습니다.');
        }
        checkNativeStatus();
        renderAll();
      };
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

  // Callbacks invoked by Android Kotlin WebView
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

      // Clear demo data once real health data arrives
      if (settings.demoLoaded && (data.days?.length || data.sessions?.length)) {
        clearDemoData();
      }

      // Merge daily records
      (data.days || []).forEach((d) => {
        const existing = store.days[d.date] || {};
        const hcSteps = Number(d.steps || 0);
        const hcDist = Number(d.distanceKm || 0);
        const steps = Math.max(hcSteps, existing.source === 'manual' ? Number(existing.steps || 0) : 0);
        const distanceKm = hcDist > 0 ? Number(hcDist.toFixed(2)) : (existing.distanceKm || estimateDistanceKm(steps));
        store.days[d.date] = {
          steps,
          distanceKm,
          durationMin: d.durationMin || existing.durationMin || Math.round(steps / 105),
          calories: d.calories || existing.calories || estimateCalories(steps),
          memo: existing.memo || '',
          source: existing.source === 'manual' && existing.steps > hcSteps ? 'manual' : 'health_connect'
        };
      });

      // Merge sessions (keep in-app GPS / GPX sessions, replace health_connect sessions)
      const localSessions = store.sessions.filter((s) => s.source !== 'health_connect');
      const hcSessions = (data.sessions || []).map((s) => ({
        id: s.id,
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
        title: s.title || '걷기 운동',
        steps: s.steps || 0,
        distanceKm: Number((s.distanceKm || 0).toFixed(2)),
        durationMin: s.durationMin || 0,
        source: 'health_connect',
        route: s.route || [],
        consentRequired: !!s.consentRequired
      }));

      store.sessions = [...localSessions, ...hcSessions].sort((a, b) =>
        (b.startTime || b.date).localeCompare(a.startTime || a.date)
      );

      store.lastSync = new Date().toISOString();
      saveStore();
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
    if (!liveWalk.active || liveWalk.paused) return;
    handleNewGpsPoint(lat, lng, accuracy);
  };

  window.onNativeStepDelta = function (steps) {
    if (!liveWalk.active || liveWalk.paused) return;
    liveWalk.steps = Math.max(liveWalk.steps, Number(steps || 0));
    updateLiveUI();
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

  // ---------------- Render: TODAY ----------------
  function renderToday() {
    const todayKey = toDateKey(new Date());
    const rec = store.days[todayKey] || { steps: 0, distanceKm: 0, durationMin: 0, calories: 0 };
    const steps = Number(rec.steps || 0);
    const dist = rec.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(steps);
    const dur = rec.durationMin || Math.round(steps / 105);
    const cal = rec.calories || estimateCalories(steps);

    document.getElementById('todayDateLabel').textContent = formatKoreanDate(todayKey);
    document.getElementById('todayStepsValue').textContent = formatNumber(steps);
    document.getElementById('goalStepsLabel').textContent = formatNumber(settings.circleSteps);
    document.getElementById('todayDistanceValue').textContent = `${dist.toFixed(2)} km`;
    document.getElementById('todayDurationValue').textContent = `${dur}분`;
    document.getElementById('todayCaloriesValue').textContent = `${formatNumber(cal)} kcal`;

    const pct = Math.min(100, Math.round((steps / settings.circleSteps) * 100));
    document.getElementById('todayPercentLabel').textContent = `${pct}% 달성`;

    const badge = getBadgeInfo(steps, false);
    const pill = document.getElementById('todayBadgePill');
    pill.textContent = badge.label;
    pill.className = `badge-pill ${badge.cls}`;

    const circumference = 2 * Math.PI * 84;
    const offset = circumference * (1 - Math.min(1, steps / settings.circleSteps));
    const ring = document.getElementById('ringProgress');
    ring.style.strokeDashoffset = offset.toFixed(2);
    ring.style.stroke = badge.color || 'var(--primary)';

    // Today's sessions
    const todaySessions = store.sessions.filter((s) => s.date === todayKey);
    document.getElementById('todaySessionCount').textContent = `${todaySessions.length}건`;
    const listEl = document.getElementById('todaySessionList');
    if (todaySessions.length === 0) {
      listEl.innerHTML = `<div class="empty-state">오늘 기록된 산책 세션이 없습니다.<br/>상단 동기화(↻) 또는 산책 시작을 눌러보세요.</div>`;
    } else {
      listEl.innerHTML = todaySessions.map((s) => renderSessionRow(s)).join('');
      bindSessionClicks(listEl);
    }

    // Mini 7-day strip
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
        <div class="mini-day ${i === 0 ? 'is-today' : ''}" data-date="${key}">
          <span class="mini-dow">${daysKor[d.getDay()]}</span>
          <span class="mini-mark ${b.txtCls}">${b.symbol}</span>
          <span class="mini-steps">${shortK}</span>
        </div>`;
    }
    stripEl.innerHTML = html;
    stripEl.querySelectorAll('.mini-day').forEach((el) => {
      el.addEventListener('click', () => {
        selectedDate = el.dataset.date;
        const dt = parseDateKey(selectedDate);
        calYear = dt.getFullYear();
        calMonth = dt.getMonth();
        switchTab('calendar');
      });
    });
  }

  function renderSessionRow(s) {
    const timeStr = s.startTime ? s.startTime.slice(11, 16) : '';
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
        ? `<button class="btn-chip btn-route-consent" data-id="${s.id}">경로 불러오기</button>`
        : '<span class="muted-text">경로 없음</span>';

    return `
      <div class="session-item" data-session-id="${s.id}">
        <div class="session-left">
          <div class="session-title">${escapeHtml(s.title)} ${tag}</div>
          <div class="session-meta">${s.date} ${timeStr} · ${(s.distanceKm || 0).toFixed(2)} km · ${s.durationMin || 0}분${s.steps ? ` · ${formatNumber(s.steps)}보` : ''}</div>
        </div>
        <div>${routeAction}</div>
      </div>`;
  }

  function bindSessionClicks(container) {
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
          selectedRouteId = s.id;
          switchTab('map');
        } else if (s && s.consentRequired && isNative()) {
          window.WalkLogNative.requestExerciseRoute(s.id);
        }
      });
    });
  }

  // ---------------- Render: STATS ----------------
  function renderStats() {
    const today = new Date();
    let items = [];
    let title = '';

    if (statPeriod === 'daily') {
      const count = 14;
      const end = new Date(today);
      end.setDate(today.getDate() + statOffset * count);
      const start = new Date(end);
      start.setDate(end.getDate() - (count - 1));
      title = `${formatShortDate(toDateKey(start))} ~ ${formatShortDate(toDateKey(end))}`;
      for (let i = 0; i < count; i++) {
        const d = new Date(start);
        d.setDate(start.getDate() + i);
        const key = toDateKey(d);
        const rec = store.days[key];
        const steps = rec?.steps || 0;
        const dist = rec?.distanceKm || estimateDistanceKm(steps);
        items.push({
          label: `${d.getDate()}일`,
          fullLabel: formatKoreanDate(key),
          steps,
          dist,
          goalDays: steps >= settings.circleSteps ? 1 : 0,
          daysCount: 1
        });
      }
    } else if (statPeriod === 'weekly') {
      const weeks = 8;
      const endSunday = new Date(today);
      endSunday.setDate(today.getDate() + (6 - today.getDay()) + statOffset * 7 * weeks);
      title = `최근 ${weeks}주 주간 통계`;
      for (let w = weeks - 1; w >= 0; w--) {
        const wEnd = new Date(endSunday);
        wEnd.setDate(endSunday.getDate() - w * 7);
        const wStart = new Date(wEnd);
        wStart.setDate(wEnd.getDate() - 6);
        let sumSteps = 0, sumDist = 0, gDays = 0, activeDays = 0;
        for (let d = 0; d < 7; d++) {
          const cur = new Date(wStart);
          cur.setDate(wStart.getDate() + d);
          if (cur > today) continue;
          activeDays++;
          const rec = store.days[toDateKey(cur)];
          const st = rec?.steps || 0;
          sumSteps += st;
          sumDist += rec?.distanceKm || estimateDistanceKm(st);
          if (st >= settings.circleSteps) gDays++;
        }
        items.push({
          label: `${wStart.getMonth() + 1}/${wStart.getDate()}`,
          fullLabel: `${formatShortDate(toDateKey(wStart))} ~ ${formatShortDate(toDateKey(wEnd))} (일평균 ${formatNumber(activeDays ? sumSteps / activeDays : 0)}보)`,
          steps: sumSteps,
          avgSteps: activeDays ? Math.round(sumSteps / activeDays) : 0,
          dist: Number(sumDist.toFixed(2)),
          goalDays: gDays,
          daysCount: activeDays || 1
        });
      }
    } else {
      const months = 6;
      const baseMonth = today.getMonth() + statOffset * months;
      title = `최근 ${months}개월 월간 통계`;
      for (let m = months - 1; m >= 0; m--) {
        const dt = new Date(today.getFullYear(), baseMonth - m, 1);
        const y = dt.getFullYear();
        const mo = dt.getMonth();
        const lastDay = new Date(y, mo + 1, 0).getDate();
        let sumSteps = 0, sumDist = 0, gDays = 0, activeDays = 0;
        for (let day = 1; day <= lastDay; day++) {
          const cur = new Date(y, mo, day);
          if (cur > today) continue;
          activeDays++;
          const rec = store.days[toDateKey(cur)];
          const st = rec?.steps || 0;
          sumSteps += st;
          sumDist += rec?.distanceKm || estimateDistanceKm(st);
          if (st >= settings.circleSteps) gDays++;
        }
        items.push({
          label: `${mo + 1}월`,
          fullLabel: `${y}년 ${mo + 1}월 (일평균 ${formatNumber(activeDays ? sumSteps / activeDays : 0)}보)`,
          steps: sumSteps,
          avgSteps: activeDays ? Math.round(sumSteps / activeDays) : 0,
          dist: Number(sumDist.toFixed(2)),
          goalDays: gDays,
          daysCount: activeDays || 1
        });
      }
    }

    document.getElementById('statPeriodTitle').textContent = title;
    const totalSteps = items.reduce((a, b) => a + b.steps, 0);
    const totalDist = items.reduce((a, b) => a + b.dist, 0);
    const totalDays = items.reduce((a, b) => a + b.daysCount, 0);
    const totalGoalDays = items.reduce((a, b) => a + b.goalDays, 0);

    document.getElementById('statTotalSteps').textContent = formatNumber(totalSteps);
    document.getElementById('statTotalDist').textContent = `${totalDist.toFixed(1)} km`;
    document.getElementById('statAvgSteps').textContent = formatNumber(totalDays ? totalSteps / totalDays : 0);
    document.getElementById('statGoalDays').textContent = `${totalGoalDays}일`;
    document.getElementById('statStreakBadge').textContent = `연속 1만보 ${calcStreak()}일`;
    document.getElementById('chartTitle').textContent =
      statPeriod === 'daily' ? '일별 걸음수' : statPeriod === 'weekly' ? '주간별 일평균 걸음수' : '월간별 일평균 걸음수';

    renderBarChart(
      document.getElementById('stepsChartWrap'),
      items.map((it) => ({
        label: it.label,
        value: statPeriod === 'daily' ? it.steps : it.avgSteps,
        color: getBadgeInfo(statPeriod === 'daily' ? it.steps : it.avgSteps).color,
        tooltip: `${it.fullLabel} · ${formatNumber(it.steps)}보 (${it.dist.toFixed(1)}km)`
      })),
      { goalLine: settings.circleSteps, midLine: settings.triangleSteps, unit: '보' }
    );

    renderBarChart(
      document.getElementById('distChartWrap'),
      items.map((it) => ({
        label: it.label,
        value: it.dist,
        color: 'var(--accent)',
        tooltip: `${it.fullLabel} · ${it.dist.toFixed(2)} km`
      })),
      { unit: 'km', compact: true }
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
        // Today not yet finished; check starting from yesterday
      } else {
        break;
      }
      d.setDate(d.getDate() - 1);
    }
    return streak;
  }

  function renderBarChart(container, series, opts = {}) {
    const w = 360;
    const h = opts.compact ? 145 : 205;
    const padL = 34, padR = 8, padT = 16, padB = 26;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    const maxVal = Math.max(
      opts.goalLine ? opts.goalLine * 1.15 : 1,
      ...series.map((s) => s.value),
      1
    );

    const n = series.length;
    const stepX = plotW / n;
    const barW = Math.max(8, Math.min(28, stepX * 0.62));

    const yFor = (val) => padT + plotH - (val / maxVal) * plotH;

    let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="100%" preserveAspectRatio="none">`;

    // Horizontal grid
    const ticks = [0, 0.5, 1];
    ticks.forEach((t) => {
      const v = maxVal * t;
      const y = yFor(v);
      const lbl = opts.unit === 'km' ? v.toFixed(0) : (v >= 1000 ? `${(v / 1000).toFixed(0)}k` : Math.round(v));
      svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border)" stroke-width="1" />`;
      svg += `<text x="${padL - 5}" y="${y + 4}" text-anchor="end" font-size="9.5" fill="var(--text-muted)">${lbl}</text>`;
    });

    // Goal dashed line (10,000)
    if (opts.goalLine && opts.goalLine <= maxVal) {
      const gy = yFor(opts.goalLine);
      svg += `<line x1="${padL}" y1="${gy}" x2="${w - padR}" y2="${gy}" stroke="var(--circle)" stroke-width="1.2" stroke-dasharray="4 3" />`;
    }
    if (opts.midLine && opts.midLine <= maxVal) {
      const my = yFor(opts.midLine);
      svg += `<line x1="${padL}" y1="${my}" x2="${w - padR}" y2="${my}" stroke="var(--triangle)" stroke-width="1" stroke-dasharray="3 3" opacity="0.7" />`;
    }

    series.forEach((s, idx) => {
      const cx = padL + idx * stepX + stepX / 2;
      const x = cx - barW / 2;
      const barH = Math.max(2, (s.value / maxVal) * plotH);
      const y = padT + plotH - barH;
      svg += `<rect class="chart-bar" data-idx="${idx}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="4" fill="${s.color}" style="cursor:pointer" />`;
      // Show every label if <= 8, or every 2nd label if 14
      if (n <= 8 || idx % 2 === 0 || idx === n - 1) {
        svg += `<text x="${cx.toFixed(1)}" y="${h - 7}" text-anchor="middle" font-size="9.5" fill="var(--text-muted)">${s.label}</text>`;
      }
    });

    svg += `</svg>`;
    container.innerHTML = svg;

    const tooltip = document.getElementById('chartTooltip');
    container.querySelectorAll('.chart-bar').forEach((bar) => {
      bar.addEventListener('click', () => {
        const item = series[Number(bar.dataset.idx)];
        tooltip.textContent = item.tooltip;
        tooltip.classList.remove('hidden');
      });
    });
  }

  // ---------------- Render: CALENDAR ----------------
  function renderCalendar() {
    document.getElementById('calMonthTitle').textContent = `${calYear}년 ${calMonth + 1}월`;
    const firstDow = new Date(calYear, calMonth, 1).getDay();
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const todayKey = toDateKey(new Date());

    let cCircle = 0, cTriangle = 0, cX = 0;
    let html = '';

    for (let i = 0; i < firstDow; i++) {
      html += `<div class="cal-cell empty"></div>`;
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const key = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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
        <button class="cal-cell ${isToday ? 'is-today' : ''} ${isSelected ? 'selected' : ''} ${isFuture ? 'future' : ''}" data-date="${key}">
          <span class="cal-day-num">${day}</span>
          <span class="cal-day-badge ${badge.txtCls}">${badge.symbol}</span>
          <span class="cal-day-steps">${shortSteps}</span>
        </button>`;
    }

    document.getElementById('calCountCircle').textContent = `${cCircle}일`;
    document.getElementById('calCountTriangle').textContent = `${cTriangle}일`;
    document.getElementById('calCountX').textContent = `${cX}일`;

    const grid = document.getElementById('calendarGrid');
    grid.innerHTML = html;
    grid.querySelectorAll('.cal-cell[data-date]').forEach((cell) => {
      cell.addEventListener('click', () => {
        selectedDate = cell.dataset.date;
        renderCalendar();
      });
    });

    renderCalendarDetail(selectedDate);
  }

  function renderCalendarDetail(key) {
    document.getElementById('calDetailDate').textContent = formatKoreanDate(key);
    const rec = store.days[key] || { steps: 0, distanceKm: 0, durationMin: 0, memo: '' };
    const steps = Number(rec.steps || 0);
    const dist = rec.distanceKm ? Number(rec.distanceKm) : estimateDistanceKm(steps);
    const dur = rec.durationMin || Math.round(steps / 105);
    const badge = getBadgeInfo(steps, key > toDateKey(new Date()));
    const daySessions = store.sessions.filter((s) => s.date === key);

    let html = `
      <div class="cal-detail-stats">
        <div class="cal-detail-box"><span>걸음수</span><strong>${formatNumber(steps)}</strong></div>
        <div class="cal-detail-box"><span>거리</span><strong>${dist.toFixed(2)} km</strong></div>
        <div class="cal-detail-box"><span>달성</span><strong class="${badge.txtCls}">${badge.symbol || '-'}</strong></div>
      </div>`;

    if (rec.memo) {
      html += `<div class="muted-text">📝 ${escapeHtml(rec.memo)}</div>`;
    }
    if (daySessions.length > 0) {
      html += daySessions.map((s) => renderSessionRow(s)).join('');
    }
    const body = document.getElementById('calDetailBody');
    body.innerHTML = html;
    bindSessionClicks(body);
  }

  // ---------------- Render: MAP ----------------
  function initMapIfNeeded() {
    if (map || typeof L === 'undefined') return;
    map = L.map('walkMap', { zoomControl: true }).setView([37.5665, 126.9780], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(map);
    routeLayerGroup = L.layerGroup().addTo(map);
  }

  function renderMapTab() {
    initMapIfNeeded();
    if (map) setTimeout(() => map.invalidateSize(), 100);

    const routeSessions = store.sessions.filter((s) => (s.route && s.route.length > 1) || s.consentRequired);
    document.getElementById('routeCountLabel').textContent = `${routeSessions.length}개`;

    const listEl = document.getElementById('routeList');
    if (routeSessions.length === 0) {
      listEl.innerHTML = `<div class="empty-state">표시할 GPS 경로가 없습니다.<br/>삼성 건강에서 GPS 켜고 걷기를 기록하거나, 앱의 <strong>산책 시작</strong> / <strong>GPX 불러오기</strong>를 사용해보세요.</div>`;
    } else {
      listEl.innerHTML = routeSessions.map((s) => renderSessionRow(s)).join('');
      bindSessionClicks(listEl);
    }

    if (selectedRouteId) {
      selectRouteOnMap(selectedRouteId);
    } else {
      const firstWithRoute = store.sessions.find((s) => s.route && s.route.length > 1);
      if (firstWithRoute) selectRouteOnMap(firstWithRoute.id);
    }
  }

  function selectRouteOnMap(sessionId) {
    initMapIfNeeded();
    if (!map || !routeLayerGroup) return;
    const s = store.sessions.find((x) => x.id === sessionId);
    if (!s || !s.route || s.route.length < 2) return;

    selectedRouteId = sessionId;
    routeLayerGroup.clearLayers();

    const latlngs = s.route.map((pt) => [pt[0], pt[1]]);
    const poly = L.polyline(latlngs, { color: '#10b981', weight: 5, opacity: 0.9 }).addTo(routeLayerGroup);

    const startIcon = L.divIcon({
      className: 'custom-pin',
      html: `<div style="background:#10b981;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">출</div>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });
    const endIcon = L.divIcon({
      className: 'custom-pin',
      html: `<div style="background:#ef4444;color:#fff;width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:11px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.3)">도</div>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });

    L.marker(latlngs[0], { icon: startIcon }).addTo(routeLayerGroup);
    L.marker(latlngs[latlngs.length - 1], { icon: endIcon }).addTo(routeLayerGroup);
    map.fitBounds(poly.getBounds(), { padding: [26, 26] });

    document.getElementById('mapSelectedInfo').innerHTML =
      `<strong>${escapeHtml(s.title)}</strong> · ${s.date} · ${(s.distanceKm || 0).toFixed(2)} km · ${s.durationMin || 0}분 (${latlngs.length} GPS 포인트)`;
  }

  // ---------------- Live GPS Walk Tracker ----------------
  function startLiveWalk() {
    liveWalk = {
      active: true,
      paused: false,
      startTime: Date.now(),
      elapsedSec: 0,
      timerId: null,
      geoWatchId: null,
      points: [],
      distanceM: 0,
      steps: 0
    };

    document.getElementById('liveWalkOverlay').classList.remove('hidden');
    document.getElementById('liveFloatingPill').classList.add('hidden');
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
      } catch (e) {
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
        handleNewGpsPoint(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
      },
      (err) => {
        document.getElementById('liveGpsStatus').textContent = '위치 권한을 허용해주세요 (' + err.message + ')';
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
    );
  }

  function handleNewGpsPoint(lat, lng, accuracy) {
    if (accuracy && accuracy > 60) return; // ignore very noisy points
    const prev = liveWalk.points[liveWalk.points.length - 1];
    if (prev) {
      const d = haversineMeters(prev.lat, prev.lng, lat, lng);
      if (d < 3) return; // jitter filter
      liveWalk.distanceM += d;
      if (!isNative()) {
        liveWalk.steps = Math.round(liveWalk.distanceM / STRIDE_METERS);
      }
    }
    liveWalk.points.push({ lat, lng, ts: Date.now() });
    document.getElementById('liveGpsStatus').textContent = `GPS 연결됨 (정확도 ±${Math.round(accuracy || 10)}m)`;
    updateLiveUI();

    if (map && routeLayerGroup) {
      const latlngs = liveWalk.points.map((p) => [p.lat, p.lng]);
      if (!livePolyline) {
        routeLayerGroup.clearLayers();
        livePolyline = L.polyline(latlngs, { color: '#6366f1', weight: 5 }).addTo(routeLayerGroup);
      } else {
        livePolyline.setLatLngs(latlngs);
      }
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
    clearInterval(liveWalk.timerId);
    if (liveWalk.geoWatchId != null) navigator.geolocation.clearWatch(liveWalk.geoWatchId);
    if (isNative() && window.WalkLogNative.stopLiveTracking) {
      try { window.WalkLogNative.stopLiveTracking(); } catch {}
    }

    const durMin = Math.max(1, Math.round(liveWalk.elapsedSec / 60));
    const distKm = Number((liveWalk.distanceM / 1000).toFixed(2));
    const steps = liveWalk.steps || Math.round(liveWalk.distanceM / STRIDE_METERS);
    const todayKey = toDateKey(new Date());

    const sessionId = 'gps-' + Date.now();
    const hour = new Date(liveWalk.startTime).getHours();
    const title = hour >= 18 || hour < 5 ? '저녁 산책' : hour < 12 ? '아침 산책' : '오후 산책';

    store.sessions.unshift({
      id: sessionId,
      date: todayKey,
      startTime: new Date(liveWalk.startTime).toISOString(),
      endTime: new Date().toISOString(),
      title,
      steps,
      distanceKm: distKm,
      durationMin: durMin,
      source: 'gps',
      route: liveWalk.points.map((p) => [p.lat, p.lng])
    });

    const curDay = store.days[todayKey] || { steps: 0, distanceKm: 0, durationMin: 0, calories: 0, memo: '' };
    store.days[todayKey] = {
      ...curDay,
      steps: Math.max(curDay.steps || 0, (curDay.steps || 0) + steps),
      distanceKm: Number(((curDay.distanceKm || 0) + distKm).toFixed(2)),
      durationMin: (curDay.durationMin || 0) + durMin,
      calories: estimateCalories((curDay.steps || 0) + steps),
      source: curDay.source || 'gps'
    };

    liveWalk.active = false;
    livePolyline = null;
    saveStore();

    document.getElementById('liveWalkOverlay').classList.add('hidden');
    document.getElementById('liveFloatingPill').classList.add('hidden');
    showToast(`산책 기록 저장 완료! (${distKm} km, ${formatNumber(steps)}보)`);
    selectedRouteId = sessionId;
    renderAll();
  }

  // ---------------- GPX Import ----------------
  function handleGpxImport(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const xml = new DOMParser().parseFromString(reader.result, 'application/xml');
        const pts = Array.from(xml.querySelectorAll('trkpt')).map((el) => [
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
        const name = xml.querySelector('trk > name')?.textContent || file.name.replace(/\.gpx$/i, '');
        const timeText = xml.querySelector('trkpt > time')?.textContent;
        const dateKey = timeText ? timeText.slice(0, 10) : toDateKey(new Date());
        const id = 'gpx-' + Date.now();
        store.sessions.unshift({
          id,
          date: dateKey,
          startTime: timeText || new Date().toISOString(),
          endTime: timeText || new Date().toISOString(),
          title: name,
          steps: Math.round(distM / STRIDE_METERS),
          distanceKm: Number((distM / 1000).toFixed(2)),
          durationMin: Math.round(distM / 75),
          source: 'gpx',
          route: pts
        });
        saveStore();
        selectedRouteId = id;
        renderMapTab();
        showToast(`GPX 경로(${(distM / 1000).toFixed(2)}km)를 불러왔습니다!`);
      } catch (e) {
        showToast('GPX 파싱 오류');
      }
    };
    reader.readAsText(file);
  }

  // ---------------- Navigation & Modals ----------------
  function switchTab(tabName) {
    currentTab = tabName;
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

  function openManualModal(dateKey) {
    const key = dateKey || toDateKey(new Date());
    const rec = store.days[key] || {};
    document.getElementById('inputDate').value = key;
    document.getElementById('inputSteps').value = rec.steps || '';
    document.getElementById('inputDistance').value = rec.distanceKm || '';
    document.getElementById('inputDuration').value = rec.durationMin || '';
    document.getElementById('inputMemo').value = rec.memo || '';
    document.getElementById('manualModal').classList.remove('hidden');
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

  // ---------------- Event Wiring ----------------
  function bindEvents() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.getElementById('btnSync').addEventListener('click', triggerNativeSync);

    document.getElementById('btnTheme').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      settings.theme = cur === 'dark' ? 'light' : 'dark';
      saveSettings();
      applyTheme();
      showToast(settings.theme === 'dark' ? '저녁 다크 모드 적용' : '라이트 모드 적용');
    });

    document.getElementById('btnSettings').addEventListener('click', () => {
      document.getElementById('setCircle').value = settings.circleSteps;
      document.getElementById('setTriangle').value = settings.triangleSteps;
      document.getElementById('setX').value = settings.xSteps;
      document.getElementById('settingsModal').classList.remove('hidden');
    });

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById(btn.dataset.close).classList.add('hidden');
      });
    });

    document.getElementById('btnGoCalendar').addEventListener('click', () => switchTab('calendar'));
    document.getElementById('btnManualAdd').addEventListener('click', () => openManualModal(toDateKey(new Date())));
    document.getElementById('btnCalEditDay').addEventListener('click', () => openManualModal(selectedDate));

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
      document.getElementById('manualModal').classList.add('hidden');
      renderAll();
      showToast('산책 기록이 저장되었습니다.');
    });

    // Stats controls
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
    document.getElementById('btnStatPrev').addEventListener('click', () => { statOffset--; renderStats(); });
    document.getElementById('btnStatNext').addEventListener('click', () => { if (statOffset < 0) { statOffset++; renderStats(); } });

    // Calendar controls
    document.getElementById('btnCalPrev').addEventListener('click', () => {
      calMonth--;
      if (calMonth < 0) { calMonth = 11; calYear--; }
      renderCalendar();
    });
    document.getElementById('btnCalNext').addEventListener('click', () => {
      calMonth++;
      if (calMonth > 11) { calMonth = 0; calYear++; }
      renderCalendar();
    });

    // Live walk controls
    document.getElementById('btnStartLiveWalk').addEventListener('click', startLiveWalk);
    document.getElementById('btnPauseLive').addEventListener('click', () => {
      liveWalk.paused = !liveWalk.paused;
      document.getElementById('btnPauseLive').textContent = liveWalk.paused ? '계속하기' : '일시정지';
    });
    document.getElementById('btnStopLive').addEventListener('click', stopAndSaveLiveWalk);
    document.getElementById('btnMinimizeLive').addEventListener('click', () => {
      document.getElementById('liveWalkOverlay').classList.add('hidden');
      document.getElementById('liveFloatingPill').classList.remove('hidden');
      switchTab('map');
    });
    document.getElementById('liveFloatingPill').addEventListener('click', () => {
      document.getElementById('liveWalkOverlay').classList.remove('hidden');
      document.getElementById('liveFloatingPill').classList.add('hidden');
    });

    // GPX import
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
    document.getElementById('btnSaveThresholds').addEventListener('click', () => {
      settings.circleSteps = parseInt(document.getElementById('setCircle').value, 10) || 10000;
      settings.triangleSteps = parseInt(document.getElementById('setTriangle').value, 10) || 5000;
      settings.xSteps = parseInt(document.getElementById('setX').value, 10) || 2000;
      saveSettings();
      renderAll();
      showToast('달력 기준 걸음수가 저장되었습니다.');
    });
    document.getElementById('btnExportJson').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ settings, store }, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `walklog-backup-${toDateKey(new Date())}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
    document.getElementById('importJsonInput').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const r = new FileReader();
      r.onload = () => {
        try {
          const parsed = JSON.parse(r.result);
          if (parsed.store) store = parsed.store;
          if (parsed.settings) settings = Object.assign(settings, parsed.settings);
          saveStore();
          saveSettings();
          renderAll();
          showToast('백업 데이터를 복원했습니다.');
        } catch {
          showToast('올바른 백업 파일이 아닙니다.');
        }
      };
      r.readAsText(file);
      e.target.value = '';
    });
    document.getElementById('btnToggleDemo').addEventListener('click', () => {
      if (settings.demoLoaded) {
        clearDemoData();
        showToast('샘플 데이터를 삭제했습니다.');
      } else {
        loadDemoData();
        showToast('샘플 데이터를 추가했습니다.');
      }
      checkNativeStatus();
      renderAll();
    });
    document.getElementById('btnHardRefresh').addEventListener('click', () => {
      if (isNative() && window.WalkLogNative.hardReload) {
        window.WalkLogNative.hardReload();
      } else {
        location.reload(true);
      }
    });
  }

  // ---------------- Boot ----------------
  function init() {
    applyTheme();
    bindEvents();
    // On first visit in web browser with empty data, load demo so it's immediately visual
    if (!isNative() && Object.keys(store.days).length === 0 && !settings.demoLoaded) {
      loadDemoData();
    }
    updateSyncSubtitle();
    renderAll();
    checkNativeStatus();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
