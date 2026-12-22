/* =========================================================
   WalkLog GPS Filter & Route Smoothing Utility (gpsFilter.js)
   - Live GPS collection filtering (accuracy / speed / min distance)
   - Retroactive spike removal + 2D Kalman Filter + RDP simplification
   - Filtered/smoothed distance calculation while preserving raw data
   ========================================================= */

(function (global) {
  'use strict';

  /**
   * Tunable GPS filtering & route post-processing constants.
   * Adjust these values to fine-tune sensitivity for walking tracks.
   */
  const GPS_FILTER_CONFIG = Object.freeze({
    // 1. Live GPS collection thresholds
    MAX_ACCURACY_METERS: 20,      // Ignore points with accuracy >= 20m
    MAX_SPEED_MPS: 4.0,           // Ignore spikes >= 4.0 m/s (~14.4 km/h)
    MIN_DISTANCE_METERS: 4.0,     // Ignore stationary drift < 4m
    MIN_TIME_DELTA_SEC: 0.5,      // Minimum time delta (s) to prevent div-by-zero

    // 2. Post-processing (despike, Kalman smoothing, RDP simplification)
    SPIKE_JUMP_METERS: 24.0,      // Single-point bounce threshold for saved raw routes
    SPIKE_BYPASS_RATIO: 2.1,      // (d(prev,cur)+d(cur,next)) / d(prev,next) >= ratio -> spike
    EXCURSION_MAX_WINDOW: 5,      // Multi-point bounce window (2~5 consecutive drifted points)
    EXCURSION_MIN_PATH_M: 22.0,   // Minimum detour path length to consider as off-road bounce
    EXCURSION_MAX_DIRECT_M: 20.0, // Maximum start-to-end distance for bounce collapse
    EXCURSION_RATIO: 2.5,         // pathLen / directDist >= ratio -> collapse bounce
    KALMAN_Q_METERS_PER_SEC: 1.3, // Process noise (slightly smoother for urban walking)
    KALMAN_MEASUREMENT_ACC_M: 9.0,// Assumed measurement noise (m) for saved routes
    MOVING_AVG_WINDOW: 3,         // Light moving average window size (odd >= 3)
    RDP_EPSILON_METERS: 3.5       // Ramer-Douglas-Peucker tolerance (3~4m for clean urban roads)
  });

  const EARTH_RADIUS_M = 6371000;

  function toRad(deg) {
    return (deg * Math.PI) / 180;
  }

  /**
   * Haversine distance in meters between two WGS84 coordinates.
   */
  function haversineMeters(lat1, lon1, lat2, lon2) {
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * Normalize a point (either [lat, lng] or { lat, lng, ts?, accuracy? }) to [lat, lng].
   */
  function toLatLngPair(pt) {
    if (Array.isArray(pt) && pt.length >= 2) {
      if (pt[0] == null || pt[1] == null || pt[0] === '' || pt[1] === '') return null;
      const lat = Number(pt[0]);
      const lng = Number(pt[1]);
      if (Number.isFinite(lat) && Number.isFinite(lng) && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)) {
        return [lat, lng];
      }
      return null;
    }
    if (pt && typeof pt === 'object') {
      if (pt.lat == null || pt.lng == null || pt.lat === '' || pt.lng === '') return null;
      const lat = Number(pt.lat);
      const lng = Number(pt.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng) && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)) {
        return [lat, lng];
      }
    }
    return null;
  }

  function normalizeCoords(rawRoute) {
    if (!Array.isArray(rawRoute)) return [];
    const out = [];
    for (let i = 0; i < rawRoute.length; i++) {
      const pair = toLatLngPair(rawRoute[i]);
      if (pair) out.push(pair);
    }
    return out;
  }

  /**
   * Validate an incoming live GPS point against accuracy, min distance, and max speed.
   * @param {{ lat: number, lng: number, ts?: number } | null} prevPoint
   * @param {{ lat: number, lng: number, ts?: number, accuracy?: number }} nextPoint
   * @returns {{ valid: boolean, reason?: string, distM: number, speedMps: number }}
   */
  function isValidLivePoint(prevPoint, nextPoint) {
    if (!nextPoint || !Number.isFinite(nextPoint.lat) || !Number.isFinite(nextPoint.lng)) {
      return { valid: false, reason: 'invalid_coords', distM: 0, speedMps: 0 };
    }

    // 1. Accuracy filter (>= 20m rejected)
    if (
      typeof nextPoint.accuracy === 'number' &&
      Number.isFinite(nextPoint.accuracy) &&
      nextPoint.accuracy > 0 &&
      nextPoint.accuracy >= GPS_FILTER_CONFIG.MAX_ACCURACY_METERS
    ) {
      return { valid: false, reason: 'low_accuracy', distM: 0, speedMps: 0 };
    }

    if (!prevPoint) {
      return { valid: true, distM: 0, speedMps: 0 };
    }

    const distM = haversineMeters(prevPoint.lat, prevPoint.lng, nextPoint.lat, nextPoint.lng);

    // 2. Minimum distance filter (< 4m rejected to stop stationary drift)
    if (distM < GPS_FILTER_CONFIG.MIN_DISTANCE_METERS) {
      return { valid: false, reason: 'min_distance', distM, speedMps: 0 };
    }

    // 3. Abnormal speed (spike/teleport) filter (>= 4.0 m/s rejected)
    const prevTs = Number(prevPoint.ts || 0);
    const nextTs = Number(nextPoint.ts || Date.now());
    const dtSec = Math.max(GPS_FILTER_CONFIG.MIN_TIME_DELTA_SEC, (nextTs - prevTs) / 1000);
    const speedMps = distM / dtSec;
    if (speedMps >= GPS_FILTER_CONFIG.MAX_SPEED_MPS) {
      return { valid: false, reason: 'speed_spike', distM, speedMps };
    }

    return { valid: true, distM, speedMps };
  }

  /**
   * Sequentially filter an array of timestamped live GPS points.
   */
  function filterLiveTrack(rawPoints) {
    if (!Array.isArray(rawPoints) || rawPoints.length === 0) return [];
    const filtered = [];
    for (let i = 0; i < rawPoints.length; i++) {
      const p = rawPoints[i];
      if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
      const prev = filtered.length > 0 ? filtered[filtered.length - 1] : null;
      const res = isValidLivePoint(prev, p);
      if (res.valid) {
        filtered.push({
          lat: p.lat,
          lng: p.lng,
          ts: Number(p.ts || Date.now()),
          accuracy: p.accuracy
        });
      }
    }
    return filtered;
  }

  /**
   * Remove single-point and short multi-point (2~5 pts) GPS bounce excursions
   * caused by crosswalk stops or apartment/building reflections.
   */
  function despikeSavedRoute(coords) {
    if (coords.length < 3) return coords.slice();

    // Pass 1: Collapse short multi-point out-and-back excursions (e.g. crosswalk wait / apartment bounce)
    const maxWin = GPS_FILTER_CONFIG.EXCURSION_MAX_WINDOW;
    const pass1 = [];
    let i = 0;
    while (i < coords.length) {
      pass1.push(coords[i]);
      let jumpedTo = -1;
      const maxJ = Math.min(coords.length - 1, i + maxWin);
      for (let j = maxJ; j >= i + 2; j--) {
        let pathLen = 0;
        for (let k = i; k < j; k++) {
          pathLen += haversineMeters(coords[k][0], coords[k][1], coords[k + 1][0], coords[k + 1][1]);
        }
        const direct = haversineMeters(coords[i][0], coords[i][1], coords[j][0], coords[j][1]);
        if (
          pathLen >= GPS_FILTER_CONFIG.EXCURSION_MIN_PATH_M &&
          direct <= GPS_FILTER_CONFIG.EXCURSION_MAX_DIRECT_M &&
          pathLen / Math.max(1, direct) >= GPS_FILTER_CONFIG.EXCURSION_RATIO
        ) {
          jumpedTo = j;
          break;
        }
      }
      if (jumpedTo !== -1) {
        i = jumpedTo;
      } else {
        i++;
      }
    }

    // Pass 2: Single-point spike removal
    if (pass1.length < 3) return pass1;
    const out = [pass1[0]];
    for (let idx = 1; idx < pass1.length - 1; idx++) {
      const prev = out[out.length - 1];
      const cur = pass1[idx];
      const next = pass1[idx + 1];
      const d1 = haversineMeters(prev[0], prev[1], cur[0], cur[1]);
      const d2 = haversineMeters(cur[0], cur[1], next[0], next[1]);
      const dDirect = haversineMeters(prev[0], prev[1], next[0], next[1]);

      const isBounce =
        (d1 >= GPS_FILTER_CONFIG.SPIKE_JUMP_METERS || d2 >= GPS_FILTER_CONFIG.SPIKE_JUMP_METERS) &&
        (dDirect < 1 || (d1 + d2) / dDirect >= GPS_FILTER_CONFIG.SPIKE_BYPASS_RATIO);

      if (!isBounce) {
        out.push(cur);
      }
    }
    out.push(pass1[pass1.length - 1]);
    return out;
  }

  /**
   * 2D Kalman Filter for smoothing GPS zig-zag noise while keeping start & end anchors exact.
   */
  function kalmanSmoothRoute(coords) {
    if (coords.length < 3) return coords.slice();

    const q = GPS_FILTER_CONFIG.KALMAN_Q_METERS_PER_SEC;
    const rAcc = GPS_FILTER_CONFIG.KALMAN_MEASUREMENT_ACC_M;
    const rVar = rAcc * rAcc;

    let lat = coords[0][0];
    let lng = coords[0][1];
    let variance = rVar;

    const smoothed = [coords[0]];
    for (let i = 1; i < coords.length - 1; i++) {
      const curLat = coords[i][0];
      const curLng = coords[i][1];
      const stepM = haversineMeters(lat, lng, curLat, curLng);
      // Estimate elapsed seconds from walking speed (~1.3 m/s), clamped to [1, 12]s
      const estDt = Math.min(12, Math.max(1, stepM / 1.3));
      variance += estDt * q * q;

      const k = variance / (variance + rVar);
      lat += k * (curLat - lat);
      lng += k * (curLng - lng);
      variance = (1 - k) * variance;

      smoothed.push([lat, lng]);
    }
    smoothed.push(coords[coords.length - 1]);
    return smoothed;
  }

  /**
   * Centered Moving Average filter (default window size 3), preserving start & end points.
   */
  function movingAverageRoute(coords, windowSize = GPS_FILTER_CONFIG.MOVING_AVG_WINDOW) {
    if (coords.length < 3 || windowSize < 3) return coords.slice();
    const half = Math.floor(windowSize / 2);
    const out = [coords[0]];
    for (let i = 1; i < coords.length - 1; i++) {
      const start = Math.max(0, i - half);
      const end = Math.min(coords.length - 1, i + half);
      let sumLat = 0;
      let sumLng = 0;
      let count = 0;
      for (let j = start; j <= end; j++) {
        sumLat += coords[j][0];
        sumLng += coords[j][1];
        count++;
      }
      out.push([sumLat / count, sumLng / count]);
    }
    out.push(coords[coords.length - 1]);
    return out;
  }

  /**
   * Perpendicular distance in meters from point P to segment AB using local equirectangular projection.
   */
  function perpendicularDistanceMeters(p, a, b) {
    const refLatRad = toRad((a[0] + b[0]) * 0.5);
    const mPerDegLat = 111132.92;
    const mPerDegLng = 111412.84 * Math.cos(refLatRad);

    const ax = 0;
    const ay = 0;
    const bx = (b[1] - a[1]) * mPerDegLng;
    const by = (b[0] - a[0]) * mPerDegLat;
    const px = (p[1] - a[1]) * mPerDegLng;
    const py = (p[0] - a[0]) * mPerDegLat;

    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-9) {
      return Math.hypot(px - ax, py - ay);
    }
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    return Math.hypot(px - projX, py - projY);
  }

  /**
   * Ramer-Douglas-Peucker (RDP) polyline simplification in meters (iterative stack to avoid recursion limits).
   */
  function rdpSimplifyRoute(coords, epsilonMeters = GPS_FILTER_CONFIG.RDP_EPSILON_METERS) {
    if (coords.length < 3 || epsilonMeters <= 0) return coords.slice();

    const keep = new Uint8Array(coords.length);
    keep[0] = 1;
    keep[coords.length - 1] = 1;

    const stack = [[0, coords.length - 1]];
    while (stack.length > 0) {
      const [startIdx, endIdx] = stack.pop();
      let maxDist = -1;
      let maxIdx = -1;
      const a = coords[startIdx];
      const b = coords[endIdx];

      for (let i = startIdx + 1; i < endIdx; i++) {
        const d = perpendicularDistanceMeters(coords[i], a, b);
        if (d > maxDist) {
          maxDist = d;
          maxIdx = i;
        }
      }

      if (maxDist > epsilonMeters && maxIdx !== -1) {
        keep[maxIdx] = 1;
        stack.push([startIdx, maxIdx], [maxIdx, endIdx]);
      }
    }

    const result = [];
    for (let i = 0; i < coords.length; i++) {
      if (keep[i]) result.push(coords[i]);
    }
    return result;
  }

  /**
   * Full non-destructive post-processing pipeline for map display & distance calculation:
   * Raw coordinates -> Despike -> 2D Kalman Smooth -> RDP Simplify (2.5m).
   * Original rawRoute is never mutated.
   */
  function processRouteForDisplay(rawRoute) {
    const coords = normalizeCoords(rawRoute);
    if (coords.length < 3) return coords;
    const despiked = despikeSavedRoute(coords);
    const kalman = kalmanSmoothRoute(despiked);
    const averaged = movingAverageRoute(kalman, GPS_FILTER_CONFIG.MOVING_AVG_WINDOW);
    const simplified = rdpSimplifyRoute(averaged, GPS_FILTER_CONFIG.RDP_EPSILON_METERS);
    return simplified.length >= 2 ? simplified : averaged;
  }

  /**
   * Calculate total path distance in meters over a coordinate array.
   */
  function calculateRouteDistanceMeters(route) {
    const coords = normalizeCoords(route);
    if (coords.length < 2) return 0;
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
      total += haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    }
    return total;
  }

  global.WalkLogGpsFilter = Object.freeze({
    CONFIG: GPS_FILTER_CONFIG,
    normalizeCoords,
    haversineMeters,
    isValidLivePoint,
    filterLiveTrack,
    despikeSavedRoute,
    kalmanSmoothRoute,
    movingAverageRoute,
    rdpSimplifyRoute,
    processRouteForDisplay,
    calculateRouteDistanceMeters
  });
})(window);
