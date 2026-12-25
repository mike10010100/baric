import { sampleWind500At, sampleWind700At } from './wind';
import type { StormTracksBundle, WindGrid } from '../types/radar';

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

function fastDistKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const cosLat = Math.cos(((lat1 + lat2) * 0.5) * DEG2RAD);
  const dLatKm = (lat2 - lat1) * 111.132;
  const dLonKm = (lon2 - lon1) * 111.32 * cosLat;
  return Math.hypot(dLatKm, dLonKm);
}

export function vectorFromSpeedAndFromDeg(
  speedMs: number,
  fromDeg: number,
): { uMs: number; vMs: number } {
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
  const speedMs = Math.hypot(uMs, vMs);
  const fromDeg = ((Math.atan2(-uMs, -vMs) * RAD2DEG) + 360) % 360;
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
  const hourFloat = opts.hourFloat ?? 0;
  const maxRadiusKm = opts.maxCellRadiusKm ?? 160;

  // 1. Live NEXRAD Storm Cells (actual tracked storm motion, only for live/near-term hourFloat <= 1)
  if (sharedStormTracks && sharedStormTracks.cells.length > 0 && hourFloat <= 1.0) {
    const nearby: Array<{ distKm: number; uMs: number; vMs: number }> = [];
    const latMargin = maxRadiusKm / 110;
    const lonMargin = maxRadiusKm / (110 * Math.max(0.25, Math.cos(lat * DEG2RAD)));

    for (const c of sharedStormTracks.cells) {
      if (c.speedKt < 5 || !Number.isFinite(c.motionFromDeg)) continue;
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
  const meanU = 0.5 * (sfc.u + mid500.u);
  const meanV = 0.5 * (sfc.v + mid500.v);
  const shearU = mid500.u - sfc.u;
  const shearV = mid500.v - sfc.v;
  const shearMag = Math.hypot(shearU, shearV);

  let rmU = meanU;
  let rmV = meanV;
  if (shearMag >= 2.5) {
    // 90° clockwise (right of shear vector) in NH: (shearV, -shearU); CCW in SH
    const hemi = lat >= 0 ? 1 : -1;
    const devMs = 7.5;
    rmU = meanU + hemi * (shearV / shearMag) * devMs;
    rmV = meanV + hemi * (-shearU / shearMag) * devMs;
  }

  const speedMs = Math.hypot(rmU, rmV);
  const fromDeg = ((Math.atan2(-rmU, -rmV) * RAD2DEG) + 360) % 360;
  return {
    uMs: rmU,
    vMs: rmV,
    fromDeg: Math.round(fromDeg) % 360,
    speedKt: Math.max(4, Math.min(90, Math.round(speedMs * MS_TO_KT))),
    shearKt: Math.round(shearMag * MS_TO_KT),
  };
}
