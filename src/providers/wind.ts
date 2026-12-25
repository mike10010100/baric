import type { WindAltitude, WindGrid } from '../types/radar';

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
    shortLabel: '3D',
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
  // Check if any cached grid already covers this viewport & altitude cleanly
  for (const cached of windGridCache.values()) {
    if (windGridCoversViewport(cached, viewport, altitude)) {
      return cached;
    }
  }

  const rawSpanLon = Math.min(155, Math.max(4, viewport.east - viewport.west));
  const rawSpanLat = Math.min(110, Math.max(3, viewport.north - viewport.south));
  const centerLon = Math.max(-175, Math.min(175, (viewport.west + viewport.east) / 2));
  const centerLat = Math.max(-72, Math.min(72, (viewport.south + viewport.north) / 2));

  const padLon = rawSpanLon * 0.35;
  const padLat = rawSpanLat * 0.35;

  // Snap to coarse degree boundaries (2° local, 4° continental) for clean cache reuse
  const snapStep = rawSpanLon > 24 ? 4 : 2;
  const west = Math.max(-178, snapFloor(centerLon - rawSpanLon / 2 - padLon, snapStep));
  const east = Math.min(178, snapCeil(centerLon + rawSpanLon / 2 + padLon, snapStep));
  const south = Math.max(-76, snapFloor(centerLat - rawSpanLat / 2 - padLat, snapStep));
  const north = Math.min(76, snapCeil(centerLat + rawSpanLat / 2 + padLat, snapStep));

  const cacheKey = `${altitude}|${west}|${south}|${east}|${north}`;
  const exactHit = windGridCache.get(cacheKey);
  if (exactHit && Date.now() - exactHit.fetchedAtMs <= GRID_TTL_MS) {
    return exactHit;
  }

  const lats: string[] = [];
  const lons: string[] = [];
  for (let r = 0; r < GRID_ROWS; r++) {
    const lat = south + (r / (GRID_ROWS - 1)) * (north - south);
    for (let c = 0; c < GRID_COLS; c++) {
      const lon = west + (c / (GRID_COLS - 1)) * (east - west);
      lats.push(lat.toFixed(1));
      lons.push(lon.toFixed(1));
    }
  }

  const isStacked = altitude === 'stacked';
  const primaryAltKey = isStacked ? '10m' : altitude;
  const speedKey = `wind_speed_${primaryAltKey}`;
  const dirKey = `wind_direction_${primaryAltKey}`;
  // Piggyback 10 m (for Bunkers 0–6 km shear) + 700/500 hPa steering winds onto the exact same call (0 extra requests!)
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
  const hourlyFields = Array.from(hourlyFieldSet).join(',');

  const params = new URLSearchParams({
    latitude: lats.join(','),
    longitude: lons.join(','),
    hourly: hourlyFields,
    wind_speed_unit: 'ms',
    forecast_hours: String(FORECAST_HOURS),
  });
  if (primaryAltKey === '10m') {
    params.set('current', 'wind_speed_10m,wind_direction_10m,pressure_msl');
  } else {
    params.set('current', 'pressure_msl');
  }

  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params.toString()}`, {
    signal,
  });
  if (!res.ok) {
    throw new Error(`Open-Meteo wind grid HTTP ${res.status}`);
  }

  const raw = (await res.json()) as OpenMeteoWindPoint | OpenMeteoWindPoint[];
  const points = Array.isArray(raw) ? raw : [raw];
  const cellCount = GRID_ROWS * GRID_COLS;
  const u = new Float32Array(FORECAST_HOURS * cellCount);
  const v = new Float32Array(FORECAST_HOURS * cellCount);
  const separate10m = primaryAltKey !== '10m';
  const u10 = separate10m ? new Float32Array(FORECAST_HOURS * cellCount) : u;
  const v10 = separate10m ? new Float32Array(FORECAST_HOURS * cellCount) : v;
  if (separate10m) {
    u10.fill(Number.NaN);
    v10.fill(Number.NaN);
  }
  const u700 = new Float32Array(FORECAST_HOURS * cellCount);
  const v700 = new Float32Array(FORECAST_HOURS * cellCount);
  const u500 = new Float32Array(FORECAST_HOURS * cellCount);
  const v500 = new Float32Array(FORECAST_HOURS * cellCount);
  u700.fill(Number.NaN);
  v700.fill(Number.NaN);
  u500.fill(Number.NaN);
  v500.fill(Number.NaN);
  const uUpper = isStacked ? new Float32Array(FORECAST_HOURS * cellCount) : undefined;
  const vUpper = isStacked ? new Float32Array(FORECAST_HOURS * cellCount) : undefined;
  const pressureHpa = new Float32Array(FORECAST_HOURS * cellCount);
  pressureHpa.fill(Number.NaN);
  let maxSpeedMs = 4;
  let maxSpeedUpperMs = 12;

  for (let idx = 0; idx < Math.min(points.length, cellCount); idx++) {
    const pt = points[idx];
    const hSpeeds = pt.hourly?.[speedKey] ?? [];
    const hDirs = pt.hourly?.[dirKey] ?? [];
    const h10Spd = separate10m ? (pt.hourly?.wind_speed_10m ?? []) : [];
    const h10Dir = separate10m ? (pt.hourly?.wind_direction_10m ?? []) : [];
    const h700Spd = pt.hourly?.wind_speed_700hPa ?? [];
    const h700Dir = pt.hourly?.wind_direction_700hPa ?? [];
    const h500Spd = pt.hourly?.wind_speed_500hPa ?? [];
    const h500Dir = pt.hourly?.wind_direction_500hPa ?? [];
    const hUpperSpeeds = isStacked ? (pt.hourly?.wind_speed_250hPa ?? []) : [];
    const hUpperDirs = isStacked ? (pt.hourly?.wind_direction_250hPa ?? []) : [];
    const hPress = pt.hourly?.pressure_msl ?? [];

    for (let h = 0; h < FORECAST_HOURS; h++) {
      const offset = h * cellCount + idx;
      let pVal = hPress[h];
      if (h === 0 && typeof pt.current?.pressure_msl === 'number' && !Number.isNaN(pt.current.pressure_msl)) {
        pVal = pt.current.pressure_msl;
      }
      if (typeof pVal === 'number' && Number.isFinite(pVal) && pVal > 850 && pVal < 1090) {
        pressureHpa[offset] = pVal;
      }

      let spd = hSpeeds[h];
      let dir = hDirs[h];
      if (h === 0 && primaryAltKey === '10m' && pt.current?.wind_speed_10m != null) {
        spd = pt.current.wind_speed_10m;
        dir = pt.current.wind_direction_10m ?? dir;
      }
      if (typeof spd === 'number' && typeof dir === 'number' && !Number.isNaN(spd)) {
        if (spd > maxSpeedMs) maxSpeedMs = spd;
        // Meteorological direction is where wind blows FROM (0° = North -> blows southward -v)
        const rad = (dir * Math.PI) / 180;
        u[offset] = -spd * Math.sin(rad);
        v[offset] = -spd * Math.cos(rad);
      }

      if (separate10m) {
        const s10 = h10Spd[h];
        const d10 = h10Dir[h];
        if (typeof s10 === 'number' && typeof d10 === 'number' && Number.isFinite(s10) && Number.isFinite(d10)) {
          const r10 = (d10 * Math.PI) / 180;
          u10[offset] = -s10 * Math.sin(r10);
          v10[offset] = -s10 * Math.cos(r10);
        }
      }

      const s7 = h700Spd[h];
      const d7 = h700Dir[h];
      if (typeof s7 === 'number' && typeof d7 === 'number' && Number.isFinite(s7) && Number.isFinite(d7)) {
        const r7 = (d7 * Math.PI) / 180;
        u700[offset] = -s7 * Math.sin(r7);
        v700[offset] = -s7 * Math.cos(r7);
      }

      const s5 = h500Spd[h];
      const d5 = h500Dir[h];
      if (typeof s5 === 'number' && typeof d5 === 'number' && Number.isFinite(s5) && Number.isFinite(d5)) {
        const r5 = (d5 * Math.PI) / 180;
        u500[offset] = -s5 * Math.sin(r5);
        v500[offset] = -s5 * Math.cos(r5);
      }

      if (isStacked && uUpper && vUpper) {
        const uSpd = hUpperSpeeds[h];
        const uDir = hUpperDirs[h];
        if (typeof uSpd === 'number' && typeof uDir === 'number' && !Number.isNaN(uSpd)) {
          if (uSpd > maxSpeedUpperMs) maxSpeedUpperMs = uSpd;
          const uRad = (uDir * Math.PI) / 180;
          uUpper[offset] = -uSpd * Math.sin(uRad);
          vUpper[offset] = -uSpd * Math.cos(uRad);
        }
      }
    }
  }

  const grid: WindGrid = {
    west,
    south,
    east,
    north,
    cols: GRID_COLS,
    rows: GRID_ROWS,
    hours: FORECAST_HOURS,
    u,
    v,
    u10,
    v10,
    u700,
    v700,
    u500,
    v500,
    uUpper,
    vUpper,
    maxSpeedUpperMs: isStacked ? maxSpeedUpperMs : undefined,
    pressureHpa,
    maxSpeedMs,
    altitude,
    fetchedAtMs: Date.now(),
  };

  windGridCache.set(cacheKey, grid);
  if (windGridCache.size > MAX_CACHED_GRIDS) {
    const oldest = windGridCache.keys().next().value;
    if (oldest) windGridCache.delete(oldest);
  }
  return grid;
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
  if (lat < grid.south || lat > grid.north || lon < grid.west || lon > grid.east) {
    return null;
  }

  const fx = ((lon - grid.west) / (grid.east - grid.west || 1)) * (grid.cols - 1);
  const fy = ((lat - grid.south) / (grid.north - grid.south || 1)) * (grid.rows - 1);

  const c0 = Math.max(0, Math.min(grid.cols - 2, Math.floor(fx)));
  const r0 = Math.max(0, Math.min(grid.rows - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - c0));
  const ty = Math.max(0, Math.min(1, fy - r0));

  const clampedH = Math.max(0, Math.min(grid.hours - 1, hourFloat));
  const h0 = Math.floor(clampedH);
  const h1 = Math.min(grid.hours - 1, h0 + 1);
  const th = clampedH - h0;

  const cellCount = grid.rows * grid.cols;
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
  if (!Number.isFinite(uA) || !Number.isFinite(vA) || !Number.isFinite(uB) || !Number.isFinite(vB)) {
    return null;
  }
  const u = uA + (uB - uA) * th;
  const v = vA + (vB - vA) * th;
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
  return Math.round(Math.hypot(upper.u - lower.u, upper.v - lower.v) * 1.94384);
}

const COMPASS_16 = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
];

export function formatWindCompass(deg: number): string {
  const idx = Math.round(((deg % 360) + 360) % 360 / 22.5) % 16;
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
  if (lat < grid.south || lat > grid.north || lon < grid.west || lon > grid.east) {
    return null;
  }

  const fx = ((lon - grid.west) / (grid.east - grid.west || 1)) * (grid.cols - 1);
  const fy = ((lat - grid.south) / (grid.north - grid.south || 1)) * (grid.rows - 1);

  const c0 = Math.max(0, Math.min(grid.cols - 2, Math.floor(fx)));
  const r0 = Math.max(0, Math.min(grid.rows - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - c0));
  const ty = Math.max(0, Math.min(1, fy - r0));

  const clampedH = Math.max(0, Math.min(grid.hours - 1, hourFloat));
  const h0 = Math.floor(clampedH);
  const h1 = Math.min(grid.hours - 1, h0 + 1);
  const th = clampedH - h0;

  const cellCount = grid.rows * grid.cols;
  const sampleSlice = (h: number): number | null => {
    const base = h * cellCount;
    const i00 = base + r0 * grid.cols + c0;
    const p00 = grid.pressureHpa[i00];
    const p10 = grid.pressureHpa[i00 + 1];
    const p01 = grid.pressureHpa[i00 + grid.cols];
    const p11 = grid.pressureHpa[i00 + grid.cols + 1];
    if (!Number.isFinite(p00) || !Number.isFinite(p10) || !Number.isFinite(p01) || !Number.isFinite(p11)) {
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

export function formatPressure(hpa: number, units: 'imperial' | 'metric'): string {
  if (units === 'imperial') {
    return `${(hpa * 0.029529983).toFixed(2)} inHg`;
  }
  return `${hpa.toFixed(1)} hPa`;
}
