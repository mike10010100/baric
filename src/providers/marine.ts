import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { formatTempDeg, formatWindSpeedKmh } from '../utils/units';
import { formatWaveHeight, WAVE_COLOR_MAX_M, WAVE_GRADIENT_CSS } from './overlayMeta';
import { BARIC_API_BASE } from './telemetry';

export { formatWaveHeight, WAVE_COLOR_MAX_M, WAVE_GRADIENT_CSS };
import type {
  BuoyObservation,
  MarineGrid,
  PointMarineSummary,
  UnitPreferences,
  UnitsSystem,
} from '../types/radar';

export interface MarineViewport {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface MarineSample {
  waveHeightM: number;
  waveDirDeg: number | null;
  wavePeriodS: number | null;
  swellHeightM: number | null;
}

const MARINE_API_BASE = 'https://marine-api.open-meteo.com/v1/marine';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_CACHE_ENTRIES = 16;
const POINT_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_POINT_CACHE = 48;
const FORECAST_HOURS = 7; // Current hour + 6h synced to Baric's Future timeline

const gridCache = new Map<string, MarineGrid>();
const inflightGrids = new Map<string, { promise: Promise<MarineGrid>; signal?: AbortSignal }>();
const pointCache = new Map<string, { fetchedAtMs: number; data: PointMarineSummary | null }>();

let rateLimitedUntilMs = 0;
let rateLimitStrikeCount = 0;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function wrapLon180(lon: number): number {
  let w = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (w === -180 && lon > 0) w = 180;
  return w;
}

function normalizeViewport(vp: MarineViewport): {
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
} {
  let west = vp.west;
  let east = vp.east;
  const rawSpanLon = east - west;

  let padLon: number;
  if (!Number.isFinite(rawSpanLon) || rawSpanLon <= 0 || rawSpanLon >= 320) {
    west = -180;
    east = 180;
    padLon = 0;
  } else {
    const spanLon = clamp(rawSpanLon, 2.0, 340);
    const centerLon = (west + east) * 0.5;
    padLon = Math.min(5, Math.max(0.35, spanLon * 0.08));
    west = centerLon - spanLon * 0.5 - padLon;
    east = centerLon + spanLon * 0.5 + padLon;
    if (east - west >= 350) {
      west = -180;
      east = 180;
    }
  }

  const rawSouth = clamp(Number.isFinite(vp.south) ? vp.south : -60, -78, 78);
  const rawNorth = clamp(Number.isFinite(vp.north) ? vp.north : 65, -78, 78);
  const spanLat = clamp(Math.max(1.5, rawNorth - rawSouth), 1.5, 152);
  const centerLat = (rawSouth + rawNorth) * 0.5;
  const padLat = Math.min(4, Math.max(0.3, spanLat * 0.08));
  const south = clamp(centerLat - spanLat * 0.5 - padLat, -78, 76);
  const north = clamp(centerLat + spanLat * 0.5 + padLat, Math.min(78, south + 1.5), 78);

  const finalSpanLon = east - west;
  const quant = finalSpanLon <= 15 ? 0.5 : finalSpanLon <= 45 ? 1.0 : 2.0;
  const qWest = Math.floor(west / quant) * quant;
  const qEast = Math.ceil(east / quant) * quant;
  const qSouth = clamp(Math.floor(south / quant) * quant, -78, 76);
  const qNorth = clamp(Math.ceil(north / quant) * quant, qSouth + 1.5, 78);

  // Geographic aspect-matched density (~225 pts <= 240 cap to stay friendly to Open-Meteo rate limits
  // while keeping horizontal & vertical km spacing isotropic across widescreen desktop & vertical phones!)
  const qSpanLon = Math.max(1, qEast - qWest);
  const qSpanLat = Math.max(1, qNorth - qSouth);
  const midLatRad = ((qSouth + qNorth) * 0.5 * Math.PI) / 180;
  const kmAspect = clamp((qSpanLon * Math.max(0.3, Math.cos(midLatRad))) / qSpanLat, 0.5, 2.2);
  const targetPts = qSpanLon >= 140 ? 180 : 225;
  const cols = clamp(Math.round(Math.sqrt(targetPts * kmAspect)), 10, 20);
  const rows = clamp(Math.round(targetPts / cols), 10, 18);

  return {
    west: qWest,
    south: qSouth,
    east: qEast,
    north: qNorth,
    cols,
    rows,
  };
}

/**
 * Checks whether an already-fetched MarineGrid cleanly covers the current viewport
 * without being stale or significantly coarser than the user's current zoom level.
 */
export function marineGridCoversViewport(grid: MarineGrid | null, vp: MarineViewport): boolean {
  if (!grid) return false;
  if (Date.now() - grid.fetchedAtMs > CACHE_TTL_MS) return false;

  const vpSouth = clamp(vp.south, -78, 78);
  const vpNorth = clamp(vp.north, -78, 78);
  if (vpSouth < grid.south - 0.15 || vpNorth > grid.north + 0.15) {
    return false;
  }

  const vpSpanLon = Math.max(0.5, vp.east - vp.west);
  const gridSpanLon = Math.max(0.5, grid.east - grid.west);

  // If the user zoomed in > 2.2x tighter than the cached basin grid (and spacing > 0.12°),
  // fetch a sharper regional marine grid for crisp local lake/harbor detail.
  const cellLonDeg = gridSpanLon / Math.max(1, grid.cols - 1);
  if (gridSpanLon > vpSpanLon * 2.2 && cellLonDeg > 0.12) {
    return false;
  }

  if (gridSpanLon >= 355) return true;

  // Match viewport bounds modulo 360°
  const gridMid = (grid.west + grid.east) * 0.5;
  const vpMid = (vp.west + vp.east) * 0.5;
  const shift = Math.round((gridMid - vpMid) / 360) * 360;
  const sWest = vp.west + shift;
  const sEast = vp.east + shift;
  return sWest >= grid.west - 0.2 && sEast <= grid.east + 0.2;
}

interface RawMarinePointItem {
  hourly?: {
    wave_height?: Array<number | null>;
    wave_direction?: Array<number | null>;
    wave_period?: Array<number | null>;
    swell_wave_height?: Array<number | null>;
  };
}

function emptyMarineGrid(
  west: number,
  south: number,
  east: number,
  north: number,
  cols: number,
  rows: number,
): MarineGrid {
  const len = FORECAST_HOURS * rows * cols;
  const waveHeightM = new Float32Array(len).fill(Number.NaN);
  const waveDirDeg = new Float32Array(len).fill(Number.NaN);
  const wavePeriodS = new Float32Array(len).fill(Number.NaN);
  const swellHeightM = new Float32Array(len).fill(Number.NaN);
  return {
    west,
    south,
    east,
    north,
    cols,
    rows,
    hours: FORECAST_HOURS,
    waveHeightM,
    waveDirDeg,
    wavePeriodS,
    swellHeightM,
    maxWaveM: 0,
    hasWaterData: false,
    fetchedAtMs: Date.now(),
  };
}

/**
 * Fetches a batched Open-Meteo Marine wave height, direction, period & swell grid
 * covering global oceans AND all 5 Great Lakes with automatic land masking (`cell_selection=nearest`).
 */
export async function fetchMarineGrid(
  viewport: MarineViewport,
  signal?: AbortSignal,
): Promise<MarineGrid> {
  const { west, south, east, north, cols, rows } = normalizeViewport(viewport);
  const key = `${west.toFixed(1)},${south.toFixed(1)},${east.toFixed(1)},${north.toFixed(1)}:${cols}x${rows}`;

  const cached = gridCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs <= CACHE_TTL_MS) {
    return cached;
  }

  // Also reuse any cached grid that already covers the viewport at appropriate resolution
  for (const existing of gridCache.values()) {
    if (marineGridCoversViewport(existing, viewport)) {
      return existing;
    }
  }

  const inflight = inflightGrids.get(key);
  if (inflight && !inflight.signal?.aborted) return inflight.promise;

  if (Date.now() < rateLimitedUntilMs) {
    return cached ?? emptyMarineGrid(west, south, east, north, cols, rows);
  }

  const work = (async (): Promise<MarineGrid> => {
    const lats: string[] = [];
    const lons: string[] = [];
    for (let r = 0; r < rows; r++) {
      const lat = south + (rows > 1 ? (r / (rows - 1)) * (north - south) : 0);
      const latStr = lat.toFixed(2);
      for (let c = 0; c < cols; c++) {
        const lonRaw = west + (cols > 1 ? (c / (cols - 1)) * (east - west) : 0);
        lats.push(latStr);
        lons.push(wrapLon180(lonRaw).toFixed(2));
      }
    }

    const url =
      `${MARINE_API_BASE}?latitude=${lats.join(',')}&longitude=${lons.join(',')}` +
      `&hourly=wave_height,wave_direction,wave_period,swell_wave_height` +
      `&forecast_hours=${FORECAST_HOURS}&cell_selection=nearest`;

    const res = await fetchWithTimeout(url, { signal }, 14_000);
    if (res.status === 429 || res.status >= 500) {
      rateLimitStrikeCount = Math.min(rateLimitStrikeCount + 1, 4);
      const backoffMs = 20_000 * 2 ** (rateLimitStrikeCount - 1);
      rateLimitedUntilMs = Date.now() + backoffMs;
      throw new Error(`Open-Meteo Marine HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`Open-Meteo Marine HTTP ${res.status}`);
    }
    rateLimitStrikeCount = 0;
    rateLimitedUntilMs = 0;

    const raw = await safeParseJson<RawMarinePointItem | RawMarinePointItem[]>(res);
    if (!raw) {
      throw new Error('Malformed Open-Meteo Marine payload');
    }
    const items = Array.isArray(raw) ? raw : [raw];
    const pointCount = rows * cols;
    const waveHeightM = new Float32Array(FORECAST_HOURS * pointCount).fill(Number.NaN);
    const waveDirDeg = new Float32Array(FORECAST_HOURS * pointCount).fill(Number.NaN);
    const wavePeriodS = new Float32Array(FORECAST_HOURS * pointCount).fill(Number.NaN);
    const swellHeightM = new Float32Array(FORECAST_HOURS * pointCount).fill(Number.NaN);

    let maxWaveM = 0;
    let hasWaterData = false;

    const limit = Math.min(pointCount, items.length);
    for (let idx = 0; idx < limit; idx++) {
      const h = items[idx]?.hourly;
      if (!h) continue;
      const whArr = h.wave_height;
      const wdArr = h.wave_direction;
      const wpArr = h.wave_period;
      const swArr = h.swell_wave_height;

      for (let hr = 0; hr < FORECAST_HOURS; hr++) {
        const outIdx = hr * pointCount + idx;
        const wh = whArr?.[hr];
        if (typeof wh === 'number' && Number.isFinite(wh) && wh >= 0) {
          waveHeightM[outIdx] = wh;
          hasWaterData = true;
          if (wh > maxWaveM) maxWaveM = wh;

          const wd = wdArr?.[hr];
          if (typeof wd === 'number' && Number.isFinite(wd)) {
            waveDirDeg[outIdx] = ((wd % 360) + 360) % 360;
          }
          const wp = wpArr?.[hr];
          if (typeof wp === 'number' && Number.isFinite(wp) && wp > 0) {
            wavePeriodS[outIdx] = wp;
          }
          const sw = swArr?.[hr];
          if (typeof sw === 'number' && Number.isFinite(sw) && sw >= 0) {
            swellHeightM[outIdx] = sw;
          }
        }
      }
    }

    const grid: MarineGrid = {
      west,
      south,
      east,
      north,
      cols,
      rows,
      hours: FORECAST_HOURS,
      waveHeightM,
      waveDirDeg,
      wavePeriodS,
      swellHeightM,
      maxWaveM,
      hasWaterData,
      fetchedAtMs: Date.now(),
    };

    if (gridCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = gridCache.keys().next().value;
      if (oldestKey !== undefined) gridCache.delete(oldestKey);
    }
    gridCache.set(key, grid);
    return grid;
  })();

  inflightGrids.set(key, { promise: work, signal });
  try {
    return await work;
  } finally {
    if (inflightGrids.get(key)?.promise === work) {
      inflightGrids.delete(key);
    }
  }
}

function sampleHourScalar(
  arr: Float32Array,
  pointCount: number,
  h0: number,
  h1: number,
  hf: number,
  idx: number,
): number {
  const a = arr[h0 * pointCount + idx];
  const b = arr[h1 * pointCount + idx];
  const aOk = Number.isFinite(a);
  const bOk = Number.isFinite(b);
  if (aOk && bOk) return a + (b - a) * hf;
  if (aOk) return a;
  if (bOk) return b;
  return Number.NaN;
}

/**
 * Premultiplied bilinear sampling of a `MarineGrid` at `(lat, lon)` and `hourFloat`.
 * Automatically respects the Open-Meteo land mask: hovering inland returns `null`, while
 * hovering coastal water returns the exact un-diluted wave height and vector-averaged direction!
 */
export function sampleMarineAt(
  grid: MarineGrid | null,
  lat: number,
  lon: number,
  hourFloat = 0,
): MarineSample | null {
  if (!grid || !grid.hasWaterData) return null;
  if (lat < grid.south || lat > grid.north) return null;

  const gridMid = (grid.west + grid.east) * 0.5;
  const adjLon = lon + Math.round((gridMid - lon) / 360) * 360;
  if (adjLon < grid.west || adjLon > grid.east) return null;

  const fx = ((adjLon - grid.west) / Math.max(1e-6, grid.east - grid.west)) * (grid.cols - 1);
  const fy = ((lat - grid.south) / Math.max(1e-6, grid.north - grid.south)) * (grid.rows - 1);

  const c0 = clamp(Math.floor(fx), 0, grid.cols - 1);
  const c1 = Math.min(grid.cols - 1, c0 + 1);
  const r0 = clamp(Math.floor(fy), 0, grid.rows - 1);
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const tx = clamp(fx - c0, 0, 1);
  const ty = clamp(fy - r0, 0, 1);

  const clampedHour = clamp(hourFloat, 0, Math.max(0, grid.hours - 1));
  const h0 = Math.floor(clampedHour);
  const h1 = Math.min(grid.hours - 1, h0 + 1);
  const hf = clampedHour - h0;
  const pointCount = grid.rows * grid.cols;

  const corners: Array<[number, number]> = [
    [r0 * grid.cols + c0, (1 - tx) * (1 - ty)],
    [r0 * grid.cols + c1, tx * (1 - ty)],
    [r1 * grid.cols + c0, (1 - tx) * ty],
    [r1 * grid.cols + c1, tx * ty],
  ];

  let wSum = 0;
  let hSum = 0;
  let dirSin = 0;
  let dirCos = 0;
  let dirW = 0;
  let pSum = 0;
  let pW = 0;
  let swSum = 0;
  let swW = 0;

  for (const [idx, w] of corners) {
    if (w <= 0) continue;
    const wh = sampleHourScalar(grid.waveHeightM, pointCount, h0, h1, hf, idx);
    if (!Number.isFinite(wh)) continue;
    wSum += w;
    hSum += wh * w;

    const wd = sampleHourScalar(grid.waveDirDeg, pointCount, h0, h1, hf, idx);
    if (Number.isFinite(wd)) {
      const rad = (wd * Math.PI) / 180;
      dirSin += Math.sin(rad) * w;
      dirCos += Math.cos(rad) * w;
      dirW += w;
    }

    const wp = sampleHourScalar(grid.wavePeriodS, pointCount, h0, h1, hf, idx);
    if (Number.isFinite(wp) && wp > 0) {
      pSum += wp * w;
      pW += w;
    }

    const sw = sampleHourScalar(grid.swellHeightM, pointCount, h0, h1, hf, idx);
    if (Number.isFinite(sw) && sw >= 0) {
      swSum += sw * w;
      swW += w;
    }
  }

  // Require >= 0.30 water weight so land cells next to coast stay cleanly null
  if (wSum < 0.3) return null;

  const waveDirDeg =
    dirW > 0.01 ? ((Math.atan2(dirSin / dirW, dirCos / dirW) * 180) / Math.PI + 360) % 360 : null;

  return {
    waveHeightM: hSum / wSum,
    waveDirDeg,
    wavePeriodS: pW > 0.01 ? pSum / pW : null,
    swellHeightM: swW > 0.01 ? swSum / swW : null,
  };
}

/**
 * Builds crisp MapLibre Point GeoJSON arrows at valid water grid nodes showing
 * wave propagation direction (`(waveDirDeg + 180) % 360`).
 */
export function buildSwellArrowsGeoJson(
  grid: MarineGrid | null,
  hourFloat = 0,
): GeoJSON.FeatureCollection {
  if (!grid || !grid.hasWaterData) {
    return { type: 'FeatureCollection', features: [] };
  }

  const clampedHour = clamp(hourFloat, 0, Math.max(0, grid.hours - 1));
  const h0 = Math.floor(clampedHour);
  const h1 = Math.min(grid.hours - 1, h0 + 1);
  const hf = clampedHour - h0;
  const pointCount = grid.rows * grid.cols;

  const features: GeoJSON.Feature[] = [];
  for (let r = 0; r < grid.rows; r++) {
    const lat =
      grid.south + (grid.rows > 1 ? (r / (grid.rows - 1)) * (grid.north - grid.south) : 0);
    for (let c = 0; c < grid.cols; c++) {
      const idx = r * grid.cols + c;
      const wh = sampleHourScalar(grid.waveHeightM, pointCount, h0, h1, hf, idx);
      const wd = sampleHourScalar(grid.waveDirDeg, pointCount, h0, h1, hf, idx);
      if (!Number.isFinite(wh) || wh < 0.12 || !Number.isFinite(wd)) continue;

      const lonRaw =
        grid.west + (grid.cols > 1 ? (c / (grid.cols - 1)) * (grid.east - grid.west) : 0);
      const lon = wrapLon180(lonRaw);
      // Meteorological wave_direction is FROM; arrows point TO propagation direction
      const bearing = Math.round((((wd + 180) % 360) + 360) % 360);

      features.push({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [lon, lat],
        },
        properties: {
          bearing,
          heightM: Math.round(wh * 100) / 100,
        },
      });
    }
  }

  return { type: 'FeatureCollection', features };
}

interface RawPointMarineResponse {
  current?: {
    wave_height?: number | null;
    wave_direction?: number | null;
    wave_period?: number | null;
    swell_wave_height?: number | null;
    swell_wave_direction?: number | null;
    swell_wave_period?: number | null;
    wind_wave_height?: number | null;
    sea_surface_temperature?: number | null;
  };
  hourly?: {
    time?: string[];
    wave_height?: Array<number | null>;
  };
}

/**
 * Fetches live point Sea State (Significant Wave Height, Swell, Wind-Wave Chop & 24h Peak)
 * for LocationDrawer clicks. Returns `null` cleanly on inland land so land clicks never show
 * an empty marine card.
 */
export async function fetchPointMarine(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<PointMarineSummary | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
    return null;
  }

  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = pointCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs <= POINT_CACHE_TTL_MS) {
    return cached.data;
  }

  if (Date.now() < rateLimitedUntilMs) {
    return cached?.data ?? null;
  }

  try {
    const url =
      `${MARINE_API_BASE}?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
      `&current=wave_height,wave_direction,wave_period,swell_wave_height,swell_wave_direction,swell_wave_period,wind_wave_height,sea_surface_temperature` +
      `&hourly=wave_height&forecast_hours=24&cell_selection=nearest`;

    const res = await fetchWithTimeout(url, { signal }, 6_500);
    if (!res.ok) return null;
    const json = await safeParseJson<RawPointMarineResponse>(res);
    const cur = json?.current;
    const wh = cur?.wave_height;

    let summary: PointMarineSummary | null = null;
    if (typeof wh === 'number' && Number.isFinite(wh) && wh >= 0) {
      let peak24hWaveM: number | null = wh;
      let peak24hTime: string | undefined;
      const hourly = json?.hourly;
      const hHeights = Array.isArray(hourly?.wave_height) ? hourly.wave_height : [];
      const hTimes = Array.isArray(hourly?.time) ? hourly.time : [];
      for (let i = 0; i < hHeights.length; i++) {
        const v = hHeights[i];
        if (
          typeof v === 'number' &&
          Number.isFinite(v) &&
          (peak24hWaveM === null || v > peak24hWaveM)
        ) {
          peak24hWaveM = v;
          if (typeof hTimes[i] === 'string') peak24hTime = hTimes[i];
        }
      }

      summary = {
        waveHeightM: wh,
        waveDirDeg: numOrNull(cur?.wave_direction),
        wavePeriodS: numOrNull(cur?.wave_period),
        swellHeightM: numOrNull(cur?.swell_wave_height),
        swellDirDeg: numOrNull(cur?.swell_wave_direction),
        swellPeriodS: numOrNull(cur?.swell_wave_period),
        windWaveHeightM: numOrNull(cur?.wind_wave_height),
        seaSurfaceTempC: numOrNull(cur?.sea_surface_temperature),
        peak24hWaveM,
        peak24hTime,
      };
    }

    if (pointCache.size >= MAX_POINT_CACHE) {
      const firstKey = pointCache.keys().next().value;
      if (firstKey !== undefined) pointCache.delete(firstKey);
    }
    pointCache.set(key, { fetchedAtMs: Date.now(), data: summary });
    return summary;
  } catch {
    return null;
  }
}

/** Standard WMO / Douglas Sea Scale descriptive label for significant wave height */
export function describeSeaState(meters: number): {
  label: string;
  tier: 'calm' | 'slight' | 'moderate' | 'rough' | 'high';
} {
  if (meters < 0.5) return { label: 'Calm', tier: 'calm' };
  if (meters < 1.25) return { label: 'Slight', tier: 'slight' };
  if (meters < 2.5) return { label: 'Moderate', tier: 'moderate' };
  if (meters < 4.0) return { label: 'Rough', tier: 'rough' };
  if (meters < 6.0) return { label: 'Very Rough', tier: 'high' };
  return { label: 'High Seas', tier: 'high' };
}

// =========================================================================
// Live NOAA NDBC Buoys & Great Lakes C-MAN Observations (Edge-Cached via baric-api)
// =========================================================================

const BUOYS_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedBuoys: { fetchedAtMs: number; buoys: BuoyObservation[] } | null = null;
let inflightBuoys: Promise<BuoyObservation[]> | null = null;

interface RawBuoyWire {
  id?: unknown;
  lat?: unknown;
  lon?: unknown;
  timeIso?: unknown;
  wdir?: unknown;
  wspd?: unknown;
  gst?: unknown;
  wvht?: unknown;
  dpd?: unknown;
  mwd?: unknown;
  pres?: unknown;
  atmp?: unknown;
  wtmp?: unknown;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function getCachedLiveBuoys(): BuoyObservation[] {
  return cachedBuoys?.buoys ?? [];
}

/**
 * Lazily fetches live measured ocean & Great Lakes buoy / C-MAN observations from
 * `baric-api /v1/buoys` (5-minute edge cache over NOAA NDBC `latest_obs.txt`).
 */
export async function fetchLiveBuoys(signal?: AbortSignal): Promise<BuoyObservation[]> {
  if (cachedBuoys && Date.now() - cachedBuoys.fetchedAtMs <= BUOYS_CACHE_TTL_MS) {
    return cachedBuoys.buoys;
  }
  if (inflightBuoys) return inflightBuoys;

  const task = (async (): Promise<BuoyObservation[]> => {
    try {
      const res = await fetchWithTimeout(`${BARIC_API_BASE}/v1/buoys`, { signal }, 9_000);
      if (!res.ok) return cachedBuoys?.buoys ?? [];
      const json = await safeParseJson<{ buoys?: RawBuoyWire[] }>(res);
      const rawList = Array.isArray(json?.buoys) ? json.buoys : [];
      const buoys: BuoyObservation[] = [];
      for (const b of rawList) {
        if (!b || typeof b !== 'object') continue;
        if (typeof b.id !== 'string' || !b.id) continue;
        const lat = numOrNull(b.lat);
        const lon = numOrNull(b.lon);
        if (lat === null || lon === null || Math.abs(lat) > 85 || Math.abs(lon) > 180) continue;
        buoys.push({
          id: b.id,
          lat,
          lon,
          timeIso: typeof b.timeIso === 'string' ? b.timeIso : '',
          windDirDeg: numOrNull(b.wdir),
          windSpeedMs: numOrNull(b.wspd),
          windGustMs: numOrNull(b.gst),
          waveHeightM: numOrNull(b.wvht),
          dominantPeriodS: numOrNull(b.dpd),
          meanWaveDirDeg: numOrNull(b.mwd),
          pressureHpa: numOrNull(b.pres),
          airTempC: numOrNull(b.atmp),
          waterTempC: numOrNull(b.wtmp),
        });
      }
      cachedBuoys = { fetchedAtMs: Date.now(), buoys };
      return buoys;
    } catch {
      return cachedBuoys?.buoys ?? [];
    }
  })();

  inflightBuoys = task;
  try {
    return await task;
  } finally {
    inflightBuoys = null;
  }
}

export function buildBuoysGeoJson(
  buoys: BuoyObservation[],
  units: UnitPreferences | UnitsSystem,
): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const b of buoys) {
    // Only show buoys reporting at least waves, water temp, or wind
    if (b.waveHeightM === null && b.waterTempC === null && b.windSpeedMs === null) continue;
    let label = b.id;
    if (b.waveHeightM !== null) {
      label = formatWaveHeight(b.waveHeightM, units);
    } else if (b.waterTempC !== null) {
      label = formatTempDeg(b.waterTempC, units);
    } else if (b.windSpeedMs !== null) {
      label = formatWindSpeedKmh(b.windSpeedMs * 3.6, units);
    }
    const isRough = b.waveHeightM !== null && b.waveHeightM >= 3.0;
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [b.lon, b.lat] },
      properties: {
        id: b.id,
        label,
        hasWave: b.waveHeightM !== null ? 1 : 0,
        isRough: isRough ? 1 : 0,
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

export function findNearestBuoy(
  lat: number,
  lon: number,
  buoys: BuoyObservation[],
  maxKm = 65,
): { buoy: BuoyObservation; distanceKm: number } | null {
  if (buoys.length === 0 || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const toRad = Math.PI / 180;
  let best: BuoyObservation | null = null;
  let bestKm = maxKm;
  for (const b of buoys) {
    // Quick bounding-box pre-reject (~0.8° ≈ 90 km)
    if (Math.abs(b.lat - lat) > 1.2) continue;
    const dLat = (b.lat - lat) * toRad;
    const dLon = (b.lon - lon) * toRad;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
    const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
    if (km <= bestKm) {
      bestKm = km;
      best = b;
    }
  }
  return best ? { buoy: best, distanceKm: bestKm } : null;
}
