import { sampleWind10mAt, sampleWind500At, sampleWind700At } from './wind';
import type { StormMotionVector, StormTracksBundle, WindGrid } from '../types/radar';

export type SteeringSource = 'storm-cells' | 'steering-700' | 'steering-layer';

export interface SteeringVector {
  /** Eastward motion component in m/s (direction storms move TOWARD) */
  uMs: number;
  /** Northward motion component in m/s (direction storms move TOWARD) */
  vMs: number;
  /** Storm ground speed in km/h */
  speedKmh: number;
  /** Storm ground speed in knots */
  speedKt: number;
  /** Meteorological FROM direction in degrees [0, 360) — upwind bearing */
  fromDeg: number;
  /** Travel TO direction in degrees [0, 360) — downwind bearing */
  toDeg: number;
  source: SteeringSource;
  sourceLabel: string;
}

export interface PointSteeringFallback {
  speedKmh?: number;
  fromDeg?: number;
}

const KT_TO_MS = 0.514444;
const MS_TO_KMH = 3.6;
const MS_TO_KT = 1.943844;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_CIRCUMFERENCE_M = 40075016.68557849;
const FLOW_GRID_STEPS = 8;
const FLOW_RING_DIM = FLOW_GRID_STEPS + 3; // 11×11 ring (-1..9) matching opticalFlow.ts

export interface TileFlowPrior {
  /** Number of ring vertices per axis (11 -> tile fractions -1/8 .. +9/8) */
  dim: number;
  /** Physical displacement from prev -> curr in normalized tile UV space (NaN where uncovered) */
  du: Float32Array;
  dv: Float32Array;
}

let sharedStormTracks: StormTracksBundle | null = null;
let sharedWindGrid: WindGrid | null = null;
let steeringRevision = 0;
const steeringListeners = new Set<() => void>();

function notifySteeringListeners(): void {
  for (const fn of steeringListeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function onSteeringUpdated(listener: () => void): () => void {
  steeringListeners.add(listener);
  return () => {
    steeringListeners.delete(listener);
  };
}

export function setSharedStormTracks(bundle: StormTracksBundle | null): void {
  if (bundle === sharedStormTracks) return;
  sharedStormTracks = bundle;
  steeringRevision++;
  notifySteeringListeners();
}

export function setSharedWindGrid(grid: WindGrid | null): void {
  if (grid === sharedWindGrid) return;
  sharedWindGrid = grid;
  steeringRevision++;
  notifySteeringListeners();
}

export function getSharedWindGrid(): WindGrid | null {
  return sharedWindGrid;
}

export function getSteeringRevision(): number {
  return steeringRevision;
}

/** O(1) zero-allocation check for whether steering data is resident in RAM for `hourFloat`. */
export function hasSteeringData(hourFloat = 0): boolean {
  if (sharedWindGrid !== null) return true;
  const safeHour = Number.isFinite(hourFloat) ? hourFloat : 0;
  return (
    sharedStormTracks !== null &&
    sharedStormTracks.cells.length > 0 &&
    safeHour <= 1.0
  );
}

function fastDistKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return Infinity;
  }
  const cosLat = Math.cos(((lat1 + lat2) * 0.5) * DEG2RAD);
  const dLatKm = (lat2 - lat1) * 111.132;
  const dLonKm = (lon2 - lon1) * 111.32 * cosLat;
  return Math.hypot(dLatKm, dLonKm);
}

export function vectorFromSpeedAndFromDeg(
  speedMs: number,
  fromDeg: number,
): { uMs: number; vMs: number } {
  if (!Number.isFinite(speedMs) || !Number.isFinite(fromDeg)) {
    return { uMs: 0, vMs: 0 };
  }
  const rad = fromDeg * DEG2RAD;
  return {
    uMs: -speedMs * Math.sin(rad),
    vMs: -speedMs * Math.cos(rad),
  };
}

export function buildSteeringVector(
  uMs: number,
  vMs: number,
  source: SteeringSource,
  sourceLabel: string,
): SteeringVector {
  if (!Number.isFinite(uMs) || !Number.isFinite(vMs)) {
    return {
      uMs: 0,
      vMs: 0,
      speedKmh: 0,
      speedKt: 0,
      fromDeg: 0,
      toDeg: 180,
      source,
      sourceLabel,
    };
  }
  const speedMs = Math.hypot(uMs, vMs);
  const rawFrom = ((Math.atan2(-uMs, -vMs) * RAD2DEG) % 360 + 360) % 360;
  const fromDeg = rawFrom === 0 ? 0 : rawFrom;
  const toDeg = (fromDeg + 180) % 360;
  return {
    uMs,
    vMs,
    speedKmh: speedMs * MS_TO_KMH,
    speedKt: speedMs * MS_TO_KT,
    fromDeg,
    toDeg,
    source,
    sourceLabel,
  };
}

/**
 * Samples the best physically valid storm-steering motion vector at `(lat, lon)` in <0.01 ms.
 *
 * Hierarchy (NEVER uses 10 m surface friction wind!):
 * 1. Inverse-distance-weighted live NEXRAD 3D storm cell motion vectors within `maxCellRadiusKm`
 * 2. Cached mid-level 700/500 hPa mean steering flow (60% 700 hPa + 40% 500 hPa) from WindGrid
 * 3. Point-fetched 700 hPa wind fallback piggybacked onto `fetchPointWeather` / `alertWatchdog`
 */
export function sampleSteeringVectorAt(
  lat: number,
  lon: number,
  opts: {
    hourFloat?: number;
    fallbackPointWind?: PointSteeringFallback | null;
    maxCellRadiusKm?: number;
  } = {},
): SteeringVector | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90) return null;
  const hourFloat =
    typeof opts.hourFloat === 'number' && Number.isFinite(opts.hourFloat) ? opts.hourFloat : 0;
  const maxRadiusKm =
    typeof opts.maxCellRadiusKm === 'number' &&
    Number.isFinite(opts.maxCellRadiusKm) &&
    opts.maxCellRadiusKm > 0
      ? opts.maxCellRadiusKm
      : 160;

  // 1. Live NEXRAD Storm Cells (actual tracked storm motion, only for live/near-term hourFloat <= 1)
  if (sharedStormTracks && sharedStormTracks.cells.length > 0 && hourFloat <= 1.0) {
    const nearby: Array<{ distKm: number; uMs: number; vMs: number }> = [];
    const latMargin = maxRadiusKm / 110;
    const lonMargin = maxRadiusKm / (110 * Math.max(0.25, Math.cos(lat * DEG2RAD)));

    for (const c of sharedStormTracks.cells) {
      if (
        !Number.isFinite(c.speedKt) ||
        c.speedKt < 5 ||
        !Number.isFinite(c.motionFromDeg) ||
        !Number.isFinite(c.lat) ||
        !Number.isFinite(c.lon)
      ) {
        continue;
      }
      if (Math.abs(c.lat - lat) > latMargin || Math.abs(c.lon - lon) > lonMargin) continue;
      const d = fastDistKm(lat, lon, c.lat, c.lon);
      if (d > maxRadiusKm) continue;
      const vec = vectorFromSpeedAndFromDeg(c.speedKt * KT_TO_MS, c.motionFromDeg);
      nearby.push({ distKm: d, uMs: vec.uMs, vMs: vec.vMs });
    }

    if (nearby.length > 0) {
      nearby.sort((a, b) => a.distKm - b.distKm);
      const take = nearby.slice(0, 6);
      let sumU = 0;
      let sumV = 0;
      let sumW = 0;
      for (const item of take) {
        const w = 1 / (item.distKm + 20);
        sumU += item.uMs * w;
        sumV += item.vMs * w;
        sumW += w;
      }
      if (sumW > 0) {
        return buildSteeringVector(sumU / sumW, sumV / sumW, 'storm-cells', 'Storm Cells');
      }
    }
  }

  // 2. Cached WindGrid mid-level 700/500 hPa steering layer
  if (sharedWindGrid) {
    const w700 = sampleWind700At(sharedWindGrid, lat, lon, hourFloat);
    const w500 = sampleWind500At(sharedWindGrid, lat, lon, hourFloat);
    if (w700 && w500) {
      // Classic 700–500 hPa storm-steering blend (60% 700 hPa, 40% 500 hPa)
      return buildSteeringVector(
        w700.u * 0.6 + w500.u * 0.4,
        w700.v * 0.6 + w500.v * 0.4,
        'steering-layer',
        '700–500 hPa',
      );
    }
    if (w700) {
      return buildSteeringVector(w700.u, w700.v, 'steering-700', '700 hPa');
    }
    if (w500) {
      return buildSteeringVector(w500.u * 0.82, w500.v * 0.82, 'steering-layer', '500 hPa');
    }
  }

  // 3. Point-fetched 700 hPa wind piggybacked on Open-Meteo point forecast
  const fb = opts.fallbackPointWind;
  if (
    fb &&
    typeof fb.speedKmh === 'number' &&
    Number.isFinite(fb.speedKmh) &&
    fb.speedKmh >= 1 &&
    typeof fb.fromDeg === 'number' &&
    Number.isFinite(fb.fromDeg)
  ) {
    const vec = vectorFromSpeedAndFromDeg(fb.speedKmh / MS_TO_KMH, fb.fromDeg);
    return buildSteeringVector(vec.uMs, vec.vMs, 'steering-700', '700 hPa');
  }

  return null;
}

/**
 * Bunkers et al. (2000) Right-Moving Supercell Storm Motion estimator from surface (10 m)
 * and mid-level (500 hPa, ~5.5–6 km) winds:
 *   V_RM = V_mean + 7.5 m/s * right_perp(V_shear)
 * Automatically flips deviation sign in the Southern Hemisphere (`lat < 0`).
 */
export function computeBunkersRightMover(
  sfc: { u: number; v: number },
  mid500: { u: number; v: number },
  lat = 40,
): { uMs: number; vMs: number; fromDeg: number; speedKt: number; shearKt: number } {
  if (
    !sfc ||
    !mid500 ||
    !Number.isFinite(sfc.u) ||
    !Number.isFinite(sfc.v) ||
    !Number.isFinite(mid500.u) ||
    !Number.isFinite(mid500.v)
  ) {
    return { uMs: 0, vMs: 0, fromDeg: 0, speedKt: 4, shearKt: 0 };
  }
  const safeLat = Number.isFinite(lat) ? lat : 40;
  const meanU = 0.5 * (sfc.u + mid500.u);
  const meanV = 0.5 * (sfc.v + mid500.v);
  const shearU = mid500.u - sfc.u;
  const shearV = mid500.v - sfc.v;
  const shearMag = Math.hypot(shearU, shearV);

  let rmU = meanU;
  let rmV = meanV;
  if (shearMag >= 2.5) {
    // 90° clockwise (right of shear vector) in NH: (shearV, -shearU); CCW in SH
    const hemi = safeLat >= 0 ? 1 : -1;
    const devMs = 7.5;
    rmU = meanU + hemi * (shearV / shearMag) * devMs;
    rmV = meanV + hemi * (-shearU / shearMag) * devMs;
  }

  const speedMs = Math.hypot(rmU, rmV);
  const fromDeg = ((Math.atan2(-rmU, -rmV) * RAD2DEG) % 360 + 360) % 360;
  return {
    uMs: rmU,
    vMs: rmV,
    fromDeg: Math.round(fromDeg) % 360,
    speedKt: Math.max(4, Math.min(90, Math.round(speedMs * MS_TO_KT))),
    shearKt: Math.round(shearMag * MS_TO_KT),
  };
}

/**
 * Computes the best auto-seeded Pro WSR-88D Storm-Relative Velocity (SRV) storm motion vector
 * at a radar dome `(lat, lon)` using a strict meteorological hierarchy:
 * 1. Nearby live IEM NEXRAD tracked storm cells (matching station or within ~220 km)
 * 2. Bunkers et al. (2000) Right-Moving Supercell motion from 10 m & 500 hPa winds
 * 3. Mid-level 700 hPa / 700–500 hPa mean steering flow fallback
 * Never falls back to 10 m surface friction wind alone.
 */
export function computeSrvStormMotionAt(
  lat: number,
  lon: number,
  opts: { stationId?: string; hourFloat?: number; maxCellRadiusKm?: number } = {},
): StormMotionVector | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90) return null;
  const hourFloat =
    typeof opts.hourFloat === 'number' && Number.isFinite(opts.hourFloat) ? opts.hourFloat : 0;
  const maxRadiusKm =
    typeof opts.maxCellRadiusKm === 'number' &&
    Number.isFinite(opts.maxCellRadiusKm) &&
    opts.maxCellRadiusKm > 0
      ? opts.maxCellRadiusKm
      : 220;

  // 1. Live NEXRAD storm cells around the radar dome
  if (sharedStormTracks && sharedStormTracks.cells.length > 0 && hourFloat <= 1.0) {
    const nearby: Array<{ distKm: number; uMs: number; vMs: number }> = [];
    for (const c of sharedStormTracks.cells) {
      if (
        !Number.isFinite(c.speedKt) ||
        c.speedKt < 5 ||
        !Number.isFinite(c.motionFromDeg) ||
        !Number.isFinite(c.lat) ||
        !Number.isFinite(c.lon)
      ) {
        continue;
      }
      const distKm = fastDistKm(lat, lon, c.lat, c.lon);
      const matchesDome = Boolean(opts.stationId && c.stationId === opts.stationId);
      if (!matchesDome && distKm > maxRadiusKm) continue;
      const vec = vectorFromSpeedAndFromDeg(c.speedKt * KT_TO_MS, c.motionFromDeg);
      // Slightly prefer cells directly tracked by the selected radar dome
      nearby.push({ distKm: matchesDome ? distKm * 0.6 : distKm, uMs: vec.uMs, vMs: vec.vMs });
    }
    if (nearby.length > 0) {
      nearby.sort((a, b) => a.distKm - b.distKm);
      const take = nearby.slice(0, 8);
      let sumU = 0;
      let sumV = 0;
      let sumW = 0;
      for (const item of take) {
        const w = 1 / (item.distKm + 25);
        sumU += item.uMs * w;
        sumV += item.vMs * w;
        sumW += w;
      }
      if (sumW > 0) {
        const vec = buildSteeringVector(sumU / sumW, sumV / sumW, 'storm-cells', 'Storm Cells');
        return {
          fromDeg: (Math.round(vec.fromDeg / 5) * 5) % 360,
          speedKt: Math.max(4, Math.min(80, Math.round(vec.speedKt))),
          source: 'storm-cell',
        };
      }
    }
  }

  // 2. Bunkers Right-Mover from surface (10 m) + mid-level (500 hPa) shear
  if (sharedWindGrid) {
    const sfc = sampleWind10mAt(sharedWindGrid, lat, lon, hourFloat);
    const mid500 = sampleWind500At(sharedWindGrid, lat, lon, hourFloat);
    if (sfc && mid500) {
      const rm = computeBunkersRightMover(sfc, mid500, lat);
      return {
        fromDeg: (Math.round(rm.fromDeg / 5) * 5) % 360,
        speedKt: Math.max(4, Math.min(80, rm.speedKt)),
        source: 'bunkers-rm',
        shearKt: rm.shearKt,
      };
    }

    // 3. Mid-level 700 hPa mean steering fallback when 500 hPa or 10 m isn't available
    const w700 = sampleWind700At(sharedWindGrid, lat, lon, hourFloat);
    if (w700) {
      const vec = buildSteeringVector(w700.u, w700.v, 'steering-700', '700 hPa');
      return {
        fromDeg: (Math.round(vec.fromDeg / 5) * 5) % 360,
        speedKt: Math.max(4, Math.min(80, Math.round(vec.speedKt))),
        source: 'steering-700',
      };
    }
  }

  return null;
}

/**
 * Evaluates a world-aligned 11×11 ring (`-1/8 .. +9/8`) physical optical-flow prior in
 * normalized tile UV space for Web Mercator tile `(z, x, y)` over frame interval `dtSec`.
 *
 * Uses exact integer-rational Mercator vertex coordinates `(x * 8 + gx) / (8 * 2^z)` so adjacent
 * tiles share BIT-FOR-BIT IDENTICAL prior values across every shared boundary vertex AND its
 * 3×3 smoothing ring. Uncovered vertices are encoded as `NaN` so `estimatePaddedOpticalFlow`
 * falls back locally without breaking seam invariance.
 */
export function buildTileFlowPrior(
  z: number,
  x: number,
  y: number,
  dtSec: number,
  hourFloat = 0,
): TileFlowPrior | null {
  if (
    !Number.isInteger(z) ||
    z < 0 ||
    z > 22 ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(dtSec) ||
    dtSec <= 0
  ) {
    return null;
  }
  const safeHour = Number.isFinite(hourFloat) ? hourFloat : 0;
  const hasCells =
    sharedStormTracks !== null && sharedStormTracks.cells.length > 0 && safeHour <= 1.0;
  if (!sharedWindGrid && !hasCells) return null;

  const n = 2 ** z;
  const worldSubTotal = FLOW_GRID_STEPS * n;
  const total = FLOW_RING_DIM * FLOW_RING_DIM;
  const du = new Float32Array(total);
  const dv = new Float32Array(total);
  du.fill(Number.NaN);
  dv.fill(Number.NaN);

  let validCount = 0;

  for (let ry = 0; ry < FLOW_RING_DIM; ry++) {
    const gy = ry - 1; // -1..9
    const wy = y * FLOW_GRID_STEPS + gy;
    const my = Math.max(1e-6, Math.min(1 - 1e-6, wy / worldSubTotal));
    const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * my)));
    const lat = latRad * RAD2DEG;
    const metersPerTile = (EARTH_CIRCUMFERENCE_M * Math.max(0.15, Math.cos(latRad))) / n;
    const invMetersPerTile = dtSec / metersPerTile;
    const rowOff = ry * FLOW_RING_DIM;

    for (let rx = 0; rx < FLOW_RING_DIM; rx++) {
      const gx = rx - 1; // -1..9
      const wx = ((x * FLOW_GRID_STEPS + gx) % worldSubTotal + worldSubTotal) % worldSubTotal;
      const lon = (wx / worldSubTotal) * 360 - 180;
      const vec = sampleSteeringVectorAt(lat, lon, { hourFloat: safeHour });
      if (!vec) continue;
      du[rowOff + rx] = vec.uMs * invMetersPerTile;
      // Image / Web Mercator Y grows southward, while meteorological vMs grows northward
      dv[rowOff + rx] = -vec.vMs * invMetersPerTile;
      validCount++;
    }
  }

  return validCount > 0 ? { dim: FLOW_RING_DIM, du, dv } : null;
}
