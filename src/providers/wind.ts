import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { formatPressureHpa } from '../utils/units';
import {
  isOpenMeteoCoolingDown,
  recordOpenMeteoSuccess,
  recordOpenMeteoThrottle,
} from './openMeteoCooldown';
import type { UnitPreferences, UnitsSystem, WindAltitude, WindGrid } from '../types/radar';

export interface WindAltitudeMeta {
  id: WindAltitude;
  shortLabel: string;
  label: string;
  approxHeight: string;
  /** Reference wind speed (m/s) mapping to 1.0 on the streamline color ramp */
  colorMaxMs: number;
  /** Physical altitude in meters MSL for 3D streamline elevation */
  altitudeM: number;
}

export const WIND_ALTITUDES: Record<WindAltitude, WindAltitudeMeta> = {
  '10m': {
    id: '10m',
    shortLabel: 'SFC',
    label: 'Surface (10 m)',
    approxHeight: '33 ft',
    colorMaxMs: 26,
    altitudeM: 120,
  },
  '850hPa': {
    id: '850hPa',
    shortLabel: '850',
    label: 'Low-Level Jet',
    approxHeight: '~5,000 ft · 850 hPa',
    colorMaxMs: 36,
    altitudeM: 1525,
  },
  '250hPa': {
    id: '250hPa',
    shortLabel: 'JET',
    label: 'Jet Stream',
    approxHeight: '~34,000 ft · 250 hPa',
    colorMaxMs: 72,
    altitudeM: 10363,
  },
  stacked: {
    id: 'stacked',
    shortLabel: 'Shear',
    label: 'Stacked 3D Shear',
    approxHeight: 'SFC 10 m + Jet 250 hPa',
    colorMaxMs: 26,
    altitudeM: 120,
  },
};

export interface GeoViewport {
  west: number;
  south: number;
  east: number;
  north: number;
}

const GRID_COLS = 6;
const GRID_ROWS = 6;
const FORECAST_HOURS = 7; // hour 0 (live) .. +6h
const GRID_TTL_MS = 30 * 60 * 1000; // 30-minute client cache
const MAX_CACHED_GRIDS = 12;

const windGridCache = new Map<string, WindGrid>();
const windGridInflight = new Map<
  string,
  { token: object; promise: Promise<WindGrid>; signal?: AbortSignal }
>();
let windBackoffUntilMs = 0;

function promoteWindCache(key: string, grid: WindGrid): void {
  windGridCache.delete(key);
  windGridCache.set(key, grid);
}

function pruneWindCache(): void {
  const now = Date.now();
  for (const [k, g] of windGridCache.entries()) {
    if (now - g.fetchedAtMs > GRID_TTL_MS * 2) {
      windGridCache.delete(k);
    }
  }
  while (windGridCache.size > MAX_CACHED_GRIDS) {
    const oldest = windGridCache.keys().next().value;
    if (!oldest) break;
    windGridCache.delete(oldest);
  }
}

function snapFloor(val: number, step: number): number {
  return Math.floor(val / step) * step;
}

function snapCeil(val: number, step: number): number {
  return Math.ceil(val / step) * step;
}

/**
 * Checks whether an existing cached WindGrid comfortably covers the viewport
 * at a comparable spatial scale so panning slightly does not trigger unnecessary fetches.
 */
export function windGridCoversViewport(
  grid: WindGrid | null,
  viewport: GeoViewport,
  altitude: WindAltitude,
): boolean {
  if (!grid || grid.altitude !== altitude) return false;
  if (Date.now() - grid.fetchedAtMs > GRID_TTL_MS) return false;

  const vpSpanLon = Math.max(1, viewport.east - viewport.west);
  const vpSpanLat = Math.max(1, viewport.north - viewport.south);
  const gridSpanLon = grid.east - grid.west;
  const gridSpanLat = grid.north - grid.south;

  // Refetch if user zoomed in significantly (>3x finer) so wind resolution sharpens to local scale
  if (gridSpanLon > vpSpanLon * 3.0 && vpSpanLon > 1.5) return false;
  if (gridSpanLat > vpSpanLat * 3.0 && vpSpanLat > 1.0) return false;

  return (
    viewport.west >= grid.west &&
    viewport.east <= grid.east &&
    viewport.south >= grid.south &&
    viewport.north <= grid.north
  );
}

interface OpenMeteoWindPoint {
  current?: {
    wind_speed_10m?: number;
    wind_direction_10m?: number;
    pressure_msl?: number;
  };
  hourly?: Record<string, number[]>;
}

interface SnappedBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

function computeSnappedGridBounds(safeVp: GeoViewport): SnappedBounds {
  const rawSpanLon = Math.min(155, Math.max(4, safeVp.east - safeVp.west));
  const rawSpanLat = Math.min(110, Math.max(3, safeVp.north - safeVp.south));
  const centerLon = Math.max(-175, Math.min(175, (safeVp.west + safeVp.east) / 2));
  const centerLat = Math.max(-72, Math.min(72, (safeVp.south + safeVp.north) / 2));

  const padLon = rawSpanLon * 0.35;
  const padLat = rawSpanLat * 0.35;
  const snapStep = rawSpanLon > 24 ? 4 : 2;

  let west = Math.max(-178, snapFloor(centerLon - rawSpanLon / 2 - padLon, snapStep));
  let east = Math.min(178, snapCeil(centerLon + rawSpanLon / 2 + padLon, snapStep));
  let south = Math.max(-76, snapFloor(centerLat - rawSpanLat / 2 - padLat, snapStep));
  let north = Math.min(76, snapCeil(centerLat + rawSpanLat / 2 + padLat, snapStep));

  if (east <= west) {
    west = Math.max(-178, west - snapStep);
    east = Math.min(178, west + snapStep * 2);
  }
  if (north <= south) {
    south = Math.max(-76, south - snapStep);
    north = Math.min(76, south + snapStep * 2);
  }

  return { west, south, east, north };
}

function findCoveringWindGrid(safeVp: GeoViewport, altitude: WindAltitude): WindGrid | null {
  for (const [key, cached] of windGridCache.entries()) {
    if (windGridCoversViewport(cached, safeVp, altitude)) {
      promoteWindCache(key, cached);
      return cached;
    }
  }
  return null;
}

function buildWindQueryParams(
  bounds: SnappedBounds,
  primaryAltKey: string,
  isStacked: boolean,
): URLSearchParams {
  const lats: string[] = [];
  const lons: string[] = [];
  for (let r = 0; r < GRID_ROWS; r++) {
    const lat = bounds.south + (r / (GRID_ROWS - 1)) * (bounds.north - bounds.south);
    for (let c = 0; c < GRID_COLS; c++) {
      const lon = bounds.west + (c / (GRID_COLS - 1)) * (bounds.east - bounds.west);
      lats.push(lat.toFixed(1));
      lons.push(lon.toFixed(1));
    }
  }

  const speedKey = `wind_speed_${primaryAltKey}`;
  const dirKey = `wind_direction_${primaryAltKey}`;
  // Piggyback 10 m (for Bunkers 0–6 km shear) + 700/500 hPa steering winds onto the exact same call
  const hourlyFieldSet = new Set<string>([
    speedKey,
    dirKey,
    'wind_speed_10m',
    'wind_direction_10m',
    'wind_speed_700hPa',
    'wind_direction_700hPa',
    'wind_speed_500hPa',
    'wind_direction_500hPa',
    'pressure_msl',
  ]);
  if (isStacked) {
    hourlyFieldSet.add('wind_speed_250hPa');
    hourlyFieldSet.add('wind_direction_250hPa');
  }

  const params = new URLSearchParams({
    latitude: lats.join(','),
    longitude: lons.join(','),
    hourly: Array.from(hourlyFieldSet).join(','),
    wind_speed_unit: 'ms',
    forecast_hours: String(FORECAST_HOURS),
  });
  params.set(
    'current',
    primaryAltKey === '10m' ? 'wind_speed_10m,wind_direction_10m,pressure_msl' : 'pressure_msl',
  );
  return params;
}

function writeWindVectorAtOffset(
  uArr: Float32Array,
  vArr: Float32Array,
  offset: number,
  spd: unknown,
  dir: unknown,
): number | null {
  if (
    typeof spd !== 'number' ||
    typeof dir !== 'number' ||
    !Number.isFinite(spd) ||
    !Number.isFinite(dir) ||
    spd < 0 ||
    spd >= 200
  ) {
    return null;
  }
  const rad = (dir * Math.PI) / 180;
  uArr[offset] = -spd * Math.sin(rad);
  vArr[offset] = -spd * Math.cos(rad);
  return spd;
}

interface WindGridArrays {
  u: Float32Array;
  v: Float32Array;
  u10: Float32Array;
  v10: Float32Array;
  u700: Float32Array;
  v700: Float32Array;
  u500: Float32Array;
  v500: Float32Array;
  uUpper?: Float32Array;
  vUpper?: Float32Array;
  pressureHpa: Float32Array;
}

function allocateWindGridArrays(separate10m: boolean, isStacked: boolean): WindGridArrays {
  const len = FORECAST_HOURS * GRID_ROWS * GRID_COLS;
  const u = new Float32Array(len);
  const v = new Float32Array(len);
  const u10 = separate10m ? new Float32Array(len).fill(Number.NaN) : u;
  const v10 = separate10m ? new Float32Array(len).fill(Number.NaN) : v;
  const u700 = new Float32Array(len).fill(Number.NaN);
  const v700 = new Float32Array(len).fill(Number.NaN);
  const u500 = new Float32Array(len).fill(Number.NaN);
  const v500 = new Float32Array(len).fill(Number.NaN);
  const pressureHpa = new Float32Array(len).fill(Number.NaN);
  const uUpper = isStacked ? new Float32Array(len) : undefined;
  const vUpper = isStacked ? new Float32Array(len) : undefined;
  return { u, v, u10, v10, u700, v700, u500, v500, uUpper, vUpper, pressureHpa };
}

function readHourlySeries(hObj: Record<string, number[]>, key: string): number[] {
  const series = hObj[key];
  return Array.isArray(series) ? series : [];
}

function writePointHourSample(
  pt: OpenMeteoWindPoint,
  h: number,
  offset: number,
  primaryAltKey: string,
  separate10m: boolean,
  isStacked: boolean,
  series: {
    hSpeeds: number[];
    hDirs: number[];
    h10Spd: number[];
    h10Dir: number[];
    h700Spd: number[];
    h700Dir: number[];
    h500Spd: number[];
    h500Dir: number[];
    hUpperSpd: number[];
    hUpperDir: number[];
    hPress: number[];
  },
  arrays: WindGridArrays,
  maxTracker: { maxSpeedMs: number; maxSpeedUpperMs: number },
): void {
  const pVal =
    h === 0 &&
    typeof pt.current?.pressure_msl === 'number' &&
    Number.isFinite(pt.current.pressure_msl)
      ? pt.current.pressure_msl
      : series.hPress[h];
  if (typeof pVal === 'number' && Number.isFinite(pVal) && pVal > 850 && pVal < 1090) {
    arrays.pressureHpa[offset] = pVal;
  }

  const useCurrent10m = h === 0 && primaryAltKey === '10m' && pt.current?.wind_speed_10m != null;
  const spd = useCurrent10m ? pt.current?.wind_speed_10m : series.hSpeeds[h];
  const dir = useCurrent10m ? (pt.current?.wind_direction_10m ?? series.hDirs[h]) : series.hDirs[h];
  const writtenSpd = writeWindVectorAtOffset(arrays.u, arrays.v, offset, spd, dir);
  if (writtenSpd !== null && writtenSpd > maxTracker.maxSpeedMs) {
    maxTracker.maxSpeedMs = writtenSpd;
  }

  if (separate10m) {
    writeWindVectorAtOffset(arrays.u10, arrays.v10, offset, series.h10Spd[h], series.h10Dir[h]);
  }
  writeWindVectorAtOffset(arrays.u700, arrays.v700, offset, series.h700Spd[h], series.h700Dir[h]);
  writeWindVectorAtOffset(arrays.u500, arrays.v500, offset, series.h500Spd[h], series.h500Dir[h]);

  if (isStacked && arrays.uUpper && arrays.vUpper) {
    const upperSpd = writeWindVectorAtOffset(
      arrays.uUpper,
      arrays.vUpper,
      offset,
      series.hUpperSpd[h],
      series.hUpperDir[h],
    );
    if (upperSpd !== null && upperSpd > maxTracker.maxSpeedUpperMs) {
      maxTracker.maxSpeedUpperMs = upperSpd;
    }
  }
}

function extractWindArraysFromPoints(
  points: OpenMeteoWindPoint[],
  primaryAltKey: string,
  isStacked: boolean,
): { arrays: WindGridArrays; maxSpeedMs: number; maxSpeedUpperMs: number } {
  const cellCount = GRID_ROWS * GRID_COLS;
  const separate10m = primaryAltKey !== '10m';
  const speedKey = `wind_speed_${primaryAltKey}`;
  const dirKey = `wind_direction_${primaryAltKey}`;
  const arrays = allocateWindGridArrays(separate10m, isStacked);
  const maxTracker = { maxSpeedMs: 4, maxSpeedUpperMs: 12 };

  for (let idx = 0; idx < Math.min(points.length, cellCount); idx++) {
    const pt = points[idx];
    if (!pt || typeof pt !== 'object') continue;
    const hObj = pt.hourly && typeof pt.hourly === 'object' ? pt.hourly : {};
    const series = {
      hSpeeds: readHourlySeries(hObj, speedKey),
      hDirs: readHourlySeries(hObj, dirKey),
      h10Spd: separate10m ? readHourlySeries(hObj, 'wind_speed_10m') : [],
      h10Dir: separate10m ? readHourlySeries(hObj, 'wind_direction_10m') : [],
      h700Spd: readHourlySeries(hObj, 'wind_speed_700hPa'),
      h700Dir: readHourlySeries(hObj, 'wind_direction_700hPa'),
      h500Spd: readHourlySeries(hObj, 'wind_speed_500hPa'),
      h500Dir: readHourlySeries(hObj, 'wind_direction_500hPa'),
      hUpperSpd: isStacked ? readHourlySeries(hObj, 'wind_speed_250hPa') : [],
      hUpperDir: isStacked ? readHourlySeries(hObj, 'wind_direction_250hPa') : [],
      hPress: readHourlySeries(hObj, 'pressure_msl'),
    };

    for (let h = 0; h < FORECAST_HOURS; h++) {
      writePointHourSample(
        pt,
        h,
        h * cellCount + idx,
        primaryAltKey,
        separate10m,
        isStacked,
        series,
        arrays,
        maxTracker,
      );
    }
  }

  return { arrays, ...maxTracker };
}

/**
 * Fetches a single-request 6×6 (36-point) multi-hour global wind vector grid from Open-Meteo
 * (CORS: *, zero API keys, CC BY 4.0) snapped to coarse 2° bounds and cached for 30 min so
 * slight pans, altitude toggles, and concurrent users maximize cache hits and stay gentle on Open-Meteo.
 */
export async function fetchWindGrid(
  viewport: GeoViewport,
  altitude: WindAltitude,
  signal?: AbortSignal,
): Promise<WindGrid> {
  const safeVp: GeoViewport = {
    west: Number.isFinite(viewport?.west) ? viewport.west : -130,
    south: Number.isFinite(viewport?.south) ? viewport.south : 22,
    east: Number.isFinite(viewport?.east) ? viewport.east : -64,
    north: Number.isFinite(viewport?.north) ? viewport.north : 52,
  };

  const coveringHit = findCoveringWindGrid(safeVp, altitude);
  if (coveringHit) return coveringHit;

  const bounds = computeSnappedGridBounds(safeVp);
  const cacheKey = `${altitude}|${bounds.west}|${bounds.south}|${bounds.east}|${bounds.north}`;
  const exactHit = windGridCache.get(cacheKey);
  if (exactHit && Date.now() - exactHit.fetchedAtMs <= GRID_TTL_MS) {
    promoteWindCache(cacheKey, exactHit);
    return exactHit;
  }

  if (Date.now() < windBackoffUntilMs || isOpenMeteoCoolingDown('forecast')) {
    if (exactHit) return exactHit;
    throw new Error('Open-Meteo wind grid temporarily backing off');
  }

  const existing = windGridInflight.get(cacheKey);
  if (existing && !existing.signal?.aborted) {
    return existing.promise;
  }

  const isStacked = altitude === 'stacked';
  const primaryAltKey = isStacked ? '10m' : altitude;
  const params = buildWindQueryParams(bounds, primaryAltKey, isStacked);

  const token = {};
  const task = (async (): Promise<WindGrid> => {
    try {
      const res = await fetchWithTimeout(
        `https://api.open-meteo.com/v1/forecast?${params.toString()}`,
        { signal },
        12_000,
      );
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          windBackoffUntilMs = recordOpenMeteoThrottle(
            'forecast',
            res.status,
            res.headers.get('Retry-After'),
          );
        }
        throw new Error(`Open-Meteo wind grid HTTP ${res.status}`);
      }
      recordOpenMeteoSuccess('forecast');

      const raw = await safeParseJson<OpenMeteoWindPoint | OpenMeteoWindPoint[]>(res);
      if (!raw || typeof raw !== 'object') {
        throw new Error('Malformed Open-Meteo wind grid payload');
      }
      const points = Array.isArray(raw) ? raw : [raw];
      const { arrays, maxSpeedMs, maxSpeedUpperMs } = extractWindArraysFromPoints(
        points,
        primaryAltKey,
        isStacked,
      );

      const grid: WindGrid = {
        ...bounds,
        cols: GRID_COLS,
        rows: GRID_ROWS,
        hours: FORECAST_HOURS,
        u: arrays.u,
        v: arrays.v,
        u10: arrays.u10,
        v10: arrays.v10,
        u700: arrays.u700,
        v700: arrays.v700,
        u500: arrays.u500,
        v500: arrays.v500,
        uUpper: arrays.uUpper,
        vUpper: arrays.vUpper,
        maxSpeedUpperMs: isStacked ? maxSpeedUpperMs : undefined,
        pressureHpa: arrays.pressureHpa,
        maxSpeedMs,
        altitude,
        fetchedAtMs: Date.now(),
      };

      promoteWindCache(cacheKey, grid);
      pruneWindCache();
      windBackoffUntilMs = 0;
      return grid;
    } finally {
      if (windGridInflight.get(cacheKey)?.token === token) {
        windGridInflight.delete(cacheKey);
      }
    }
  })();

  windGridInflight.set(cacheKey, { token, promise: task, signal });
  return task;
}

export interface WindSample {
  u: number;
  v: number;
  speedMs: number;
  speedKmh: number;
  /** Meteorological wind direction FROM in degrees [0, 360) */
  directionFromDeg: number;
}

function sampleWindArraysAt(
  grid: WindGrid,
  uArr: Float32Array,
  vArr: Float32Array,
  lat: number,
  lon: number,
  hourFloat = 0,
): WindSample | null {
  if (
    !grid ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    grid.cols < 2 ||
    grid.rows < 2 ||
    grid.hours < 1 ||
    lat < grid.south ||
    lat > grid.north ||
    lon < grid.west ||
    lon > grid.east
  ) {
    return null;
  }

  const fx = ((lon - grid.west) / (grid.east - grid.west || 1)) * (grid.cols - 1);
  const fy = ((lat - grid.south) / (grid.north - grid.south || 1)) * (grid.rows - 1);

  const c0 = Math.max(0, Math.min(grid.cols - 2, Math.floor(fx)));
  const r0 = Math.max(0, Math.min(grid.rows - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - c0));
  const ty = Math.max(0, Math.min(1, fy - r0));

  const safeHour = Number.isFinite(hourFloat) ? hourFloat : 0;
  const clampedH = Math.max(0, Math.min(grid.hours - 1, safeHour));
  const h0 = Math.floor(clampedH);
  const h1 = Math.min(grid.hours - 1, h0 + 1);
  const th = clampedH - h0;

  const cellCount = grid.rows * grid.cols;
  if (uArr.length < (h1 + 1) * cellCount || vArr.length < (h1 + 1) * cellCount) {
    return null;
  }
  const sampleSlice = (h: number): [number, number] => {
    const base = h * cellCount;
    const i00 = base + r0 * grid.cols + c0;
    const i10 = i00 + 1;
    const i01 = i00 + grid.cols;
    const i11 = i01 + 1;

    const u0 = uArr[i00] + (uArr[i10] - uArr[i00]) * tx;
    const u1 = uArr[i01] + (uArr[i11] - uArr[i01]) * tx;
    const v0 = vArr[i00] + (vArr[i10] - vArr[i00]) * tx;
    const v1 = vArr[i01] + (vArr[i11] - vArr[i01]) * tx;

    return [u0 + (u1 - u0) * ty, v0 + (v1 - v0) * ty];
  };

  const [uA, vA] = sampleSlice(h0);
  const [uB, vB] = h1 === h0 ? [uA, vA] : sampleSlice(h1);
  if (
    !Number.isFinite(uA) ||
    !Number.isFinite(vA) ||
    !Number.isFinite(uB) ||
    !Number.isFinite(vB)
  ) {
    return null;
  }
  const u = uA + (uB - uA) * th;
  const v = vA + (vB - vA) * th;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  const speedMs = Math.hypot(u, v);

  // Convert vector (u, v) blowing TOWARD back into meteorological FROM angle
  const fromDeg = ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
  return {
    u,
    v,
    speedMs,
    speedKmh: speedMs * 3.6,
    directionFromDeg: fromDeg,
  };
}

/**
 * Fast bilinear spatial + linear temporal interpolation of a WindGrid at any (lat, lon).
 */
export function sampleWindAt(
  grid: WindGrid,
  lat: number,
  lon: number,
  hourFloat = 0,
): WindSample | null {
  return sampleWindArraysAt(grid, grid.u, grid.v, lat, lon, hourFloat);
}

/**
 * Samples the surface 10 m wind vector from a cached WindGrid (regardless of which display
 * altitude the wind particle layer is currently rendering), used for Bunkers 0–6 km shear.
 */
export function sampleWind10mAt(
  grid: WindGrid,
  lat: number,
  lon: number,
  hourFloat = 0,
): WindSample | null {
  if (grid.u10 && grid.v10) {
    return sampleWindArraysAt(grid, grid.u10, grid.v10, lat, lon, hourFloat);
  }
  if (grid.altitude === '10m' || grid.altitude === 'stacked') {
    return sampleWindArraysAt(grid, grid.u, grid.v, lat, lon, hourFloat);
  }
  return null;
}

/**
 * Samples the mid-level 700 hPa (~10,000 ft) storm-steering wind from a cached WindGrid.
 */
export function sampleWind700At(
  grid: WindGrid,
  lat: number,
  lon: number,
  hourFloat = 0,
): WindSample | null {
  if (!grid.u700 || !grid.v700) return null;
  return sampleWindArraysAt(grid, grid.u700, grid.v700, lat, lon, hourFloat);
}

/**
 * Samples the mid-upper 500 hPa (~18,000 ft) steering & shear wind from a cached WindGrid.
 */
export function sampleWind500At(
  grid: WindGrid,
  lat: number,
  lon: number,
  hourFloat = 0,
): WindSample | null {
  if (!grid.u500 || !grid.v500) return null;
  return sampleWindArraysAt(grid, grid.u500, grid.v500, lat, lon, hourFloat);
}

/**
 * Samples the upper-level (250 hPa Jet Stream) wind vector when `altitude === 'stacked'`.
 */
export function sampleUpperWindAt(
  grid: WindGrid,
  lat: number,
  lon: number,
  hourFloat = 0,
): WindSample | null {
  if (!grid.uUpper || !grid.vUpper) return null;
  return sampleWindArraysAt(grid, grid.uUpper, grid.vUpper, lat, lon, hourFloat);
}

/**
 * Computes true vector vertical wind shear magnitude (knots) between surface and upper-level flow.
 */
export function computeVectorShearKt(lower: WindSample, upper: WindSample): number {
  if (
    !lower ||
    !upper ||
    !Number.isFinite(lower.u) ||
    !Number.isFinite(lower.v) ||
    !Number.isFinite(upper.u) ||
    !Number.isFinite(upper.v)
  ) {
    return 0;
  }
  return Math.round(Math.hypot(upper.u - lower.u, upper.v - lower.v) * 1.94384);
}

const COMPASS_16 = [
  'N',
  'NNE',
  'NE',
  'ENE',
  'E',
  'ESE',
  'SE',
  'SSE',
  'S',
  'SSW',
  'SW',
  'WSW',
  'W',
  'WNW',
  'NW',
  'NNW',
];

export function formatWindCompass(deg: number): string {
  if (!Number.isFinite(deg)) return 'N';
  const idx = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS_16[idx];
}

/**
 * Fast bilinear spatial + linear temporal interpolation of mean sea-level pressure (hPa).
 */
export function samplePressureAt(
  grid: WindGrid,
  lat: number,
  lon: number,
  hourFloat = 0,
): number | null {
  if (
    !grid ||
    !grid.pressureHpa ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    grid.cols < 2 ||
    grid.rows < 2 ||
    grid.hours < 1 ||
    lat < grid.south ||
    lat > grid.north ||
    lon < grid.west ||
    lon > grid.east
  ) {
    return null;
  }

  const fx = ((lon - grid.west) / (grid.east - grid.west || 1)) * (grid.cols - 1);
  const fy = ((lat - grid.south) / (grid.north - grid.south || 1)) * (grid.rows - 1);

  const c0 = Math.max(0, Math.min(grid.cols - 2, Math.floor(fx)));
  const r0 = Math.max(0, Math.min(grid.rows - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - c0));
  const ty = Math.max(0, Math.min(1, fy - r0));

  const safeHour = Number.isFinite(hourFloat) ? hourFloat : 0;
  const clampedH = Math.max(0, Math.min(grid.hours - 1, safeHour));
  const h0 = Math.floor(clampedH);
  const h1 = Math.min(grid.hours - 1, h0 + 1);
  const th = clampedH - h0;

  const cellCount = grid.rows * grid.cols;
  if (grid.pressureHpa.length < (h1 + 1) * cellCount) return null;
  const sampleSlice = (h: number): number | null => {
    const base = h * cellCount;
    const i00 = base + r0 * grid.cols + c0;
    const p00 = grid.pressureHpa[i00];
    const p10 = grid.pressureHpa[i00 + 1];
    const p01 = grid.pressureHpa[i00 + grid.cols];
    const p11 = grid.pressureHpa[i00 + grid.cols + 1];
    if (
      !Number.isFinite(p00) ||
      !Number.isFinite(p10) ||
      !Number.isFinite(p01) ||
      !Number.isFinite(p11)
    ) {
      return null;
    }
    const p0 = p00 + (p10 - p00) * tx;
    const p1 = p01 + (p11 - p01) * tx;
    return p0 + (p1 - p0) * ty;
  };

  const pA = sampleSlice(h0);
  if (pA === null) return null;
  if (h1 === h0) return pA;
  const pB = sampleSlice(h1);
  if (pB === null) return pA;
  return pA + (pB - pA) * th;
}

export function formatPressure(hpa: number, units: UnitPreferences | UnitsSystem): string {
  return formatPressureHpa(hpa, units);
}
