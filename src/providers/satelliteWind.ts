import type { WindGrid } from '../types/radar';

/** ±80 m/s (±155 kt) encoding range for 8-bit GPU wind advection texture */
export const SAT_WIND_MAX_MS = 80.0;
/** Max tile-UV displacement capped safely to prevent tile-edge stretching without neighbor halos */
export const SAT_MAX_ADVECT_UV = 0.055;
export const EARTH_CIRCUMFERENCE_M = 40075016.68557849;

export interface PackedSatelliteWindTex {
  cols: number;
  rows: number;
  west: number;
  south: number;
  east: number;
  north: number;
  /** Compact `cols × rows × 4` RGBA texture (144 bytes for 6×6 grid) */
  rgba: Uint8Array;
  hasData: boolean;
}

function sampleLevelAtCell(
  uArr: Float32Array | undefined,
  vArr: Float32Array | undefined,
  cellCount: number,
  idx: number,
  h0: number,
  h1: number,
  th: number,
): [number, number] | null {
  if (!uArr || !vArr) return null;
  const o0 = h0 * cellCount + idx;
  const o1 = h1 * cellCount + idx;
  if (o0 < 0 || o1 < 0 || o0 >= uArr.length || o1 >= uArr.length || o0 >= vArr.length || o1 >= vArr.length) {
    return null;
  }
  const u0 = uArr[o0];
  const v0 = vArr[o0];
  const u1 = uArr[o1];
  const v1 = vArr[o1];
  if (
    !Number.isFinite(u0) ||
    !Number.isFinite(v0) ||
    !Number.isFinite(u1) ||
    !Number.isFinite(v1)
  ) {
    return null;
  }
  return [u0 + (u1 - u0) * th, v0 + (v1 - v0) * th];
}

function encodeWindByte(valMs: number): number {
  if (!Number.isFinite(valMs)) return 128;
  return Math.max(0, Math.min(255, Math.round(128 + (valMs / SAT_WIND_MAX_MS) * 127)));
}

/**
 * Packs a `WindGrid`'s mid-upper cloud-steering flow into a tiny `cols × rows` RGBA texture
 * (144 bytes for the standard 6×6 Open-Meteo grid) for 60 FPS GPU cloud advection:
 *   Priority: 500 hPa (~18,000 ft) -> 700 hPa (~10,000 ft) -> 250 hPa × 0.65 fallback.
 *   R = u mapped [-80, +80] m/s -> [1..255] (128 = 0)
 *   G = v mapped [-80, +80] m/s -> [1..255] (128 = 0)
 *   A = 255 if valid steering wind, 0 if missing/NaN
 */
export function packSatelliteWindTexture(
  grid: WindGrid,
  hourFloat = 0,
): PackedSatelliteWindTex {
  const cols = Number.isInteger(grid?.cols) && grid.cols > 0 ? grid.cols : 0;
  const rows = Number.isInteger(grid?.rows) && grid.rows > 0 ? grid.rows : 0;
  const hours = Number.isInteger(grid?.hours) && grid.hours > 0 ? grid.hours : 0;
  const west = Number.isFinite(grid?.west) ? grid.west : -180;
  const south = Number.isFinite(grid?.south) ? grid.south : -90;
  const east = Number.isFinite(grid?.east) ? grid.east : 180;
  const north = Number.isFinite(grid?.north) ? grid.north : 90;

  if (cols === 0 || rows === 0 || hours === 0) {
    return { cols, rows, west, south, east, north, rgba: new Uint8Array(0), hasData: false };
  }

  const cellCount = rows * cols;
  const rgba = new Uint8Array(cellCount * 4);

  const safeHour = Number.isFinite(hourFloat) ? hourFloat : 0;
  const clampedH = Math.max(0, Math.min(hours - 1, safeHour));
  const h0 = Math.floor(clampedH);
  const h1 = Math.min(hours - 1, h0 + 1);
  const th = clampedH - h0;

  let hasData = false;
  for (let i = 0; i < cellCount; i++) {
    let vec = sampleLevelAtCell(grid.u500, grid.v500, cellCount, i, h0, h1, th);
    if (!vec) {
      vec = sampleLevelAtCell(grid.u700, grid.v700, cellCount, i, h0, h1, th);
    }
    if (!vec) {
      const upper = sampleLevelAtCell(grid.uUpper, grid.vUpper, cellCount, i, h0, h1, th);
      if (upper) {
        vec = [upper[0] * 0.65, upper[1] * 0.65];
      }
    }

    const o = i * 4;
    if (!vec) {
      rgba[o] = 128;
      rgba[o + 1] = 128;
      rgba[o + 2] = 0;
      rgba[o + 3] = 0;
      continue;
    }

    rgba[o] = encodeWindByte(vec[0]);
    rgba[o + 1] = encodeWindByte(vec[1]);
    rgba[o + 2] = 0;
    rgba[o + 3] = 255;
    hasData = true;
  }

  return { cols, rows, west, south, east, north, rgba, hasData };
}

/** Exact CPU mirror of the GLSL shader decode formula for deterministic verification tests. */
export function decodeSatelliteWindRgba(
  rByte: number,
  gByte: number,
  aByte: number,
): { uMs: number; vMs: number; weight: number } {
  if (!Number.isFinite(rByte) || !Number.isFinite(gByte) || !Number.isFinite(aByte)) {
    return { uMs: 0, vMs: 0, weight: 0 };
  }
  const weight = Math.max(0, Math.min(1, aByte / 255));
  const uMs = ((rByte - 128) / 127) * SAT_WIND_MAX_MS * weight;
  const vMs = ((gByte - 128) / 127) * SAT_WIND_MAX_MS * weight;
  return { uMs, vMs, weight };
}

/** Scale factor multiplying `(uMs, -vMs) / cos(lat)` into normalized tile-UV displacement over `dtSec`. */
export function computeSatelliteAdvectFactor(z: number, dtSec: number): number {
  if (!Number.isFinite(z) || !Number.isFinite(dtSec)) return 0;
  const clampedZ = Math.max(0, Math.min(22, z));
  return (dtSec * (2 ** clampedZ)) / EARTH_CIRCUMFERENCE_M;
}
