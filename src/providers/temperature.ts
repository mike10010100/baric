import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { formatTempDeg } from '../utils/units';
import {
  isOpenMeteoCoolingDown,
  recordOpenMeteoSuccess,
  recordOpenMeteoThrottle,
} from './openMeteoCooldown';
import {
  describeDewpointComfort,
  DEWPOINT_GRADIENT_CSS,
  DEWPOINT_MAX_C,
  DEWPOINT_MIN_C,
  TEMP_GRADIENT_CSS,
  TEMP_MAX_C,
  TEMP_MIN_C,
  type DewpointComfort,
} from './overlayMeta';

export {
  describeDewpointComfort,
  DEWPOINT_GRADIENT_CSS,
  DEWPOINT_MAX_C,
  DEWPOINT_MIN_C,
  TEMP_GRADIENT_CSS,
  TEMP_MAX_C,
  TEMP_MIN_C,
  type DewpointComfort,
};
import type {
  TempOverlayField,
  TemperatureGrid,
  UnitPreferences,
  UnitsSystem,
} from '../types/radar';

export interface TemperatureViewport {
  west: number;
  south: number;
  east: number;
  north: number;
}

const FORECAST_API_BASE = 'https://api.open-meteo.com/v1/forecast';
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 16;
const FORECAST_HOURS = 7; // Live + 6h synced to Baric's Future timeline

const gridCache = new Map<string, TemperatureGrid>();
const inflightGrids = new Map<
  string,
  { promise: Promise<TemperatureGrid>; signal?: AbortSignal }
>();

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

function resolveQuantStep(spanLon: number): number {
  if (spanLon <= 4) return 0.1;
  if (spanLon <= 15) return 0.25;
  if (spanLon <= 45) return 1.0;
  return 2.0;
}

function normalizeLonBounds(westIn: number, eastIn: number): { west: number; east: number } {
  const rawSpan = eastIn - westIn;
  if (!Number.isFinite(rawSpan) || rawSpan <= 0 || rawSpan >= 320) {
    return { west: -180, east: 180 };
  }
  const spanLon = clamp(rawSpan, 0.8, 340);
  const centerLon = (westIn + eastIn) * 0.5;
  const padLon = Math.min(5, Math.max(0.15, spanLon * 0.1));
  const west = centerLon - spanLon * 0.5 - padLon;
  const east = centerLon + spanLon * 0.5 + padLon;
  return east - west >= 350 ? { west: -180, east: 180 } : { west, east };
}

function normalizeViewport(vp: TemperatureViewport): {
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
} {
  const { west, east } = normalizeLonBounds(vp.west, vp.east);
  const rawSouth = clamp(Number.isFinite(vp.south) ? vp.south : -60, -78, 78);
  const rawNorth = clamp(Number.isFinite(vp.north) ? vp.north : 65, -78, 78);
  const spanLat = clamp(Math.max(0.6, rawNorth - rawSouth), 0.6, 152);
  const centerLat = (rawSouth + rawNorth) * 0.5;
  const padLat = Math.min(4, Math.max(0.12, spanLat * 0.1));
  const south = clamp(centerLat - spanLat * 0.5 - padLat, -78, 76);
  const north = clamp(centerLat + spanLat * 0.5 + padLat, Math.min(78, south + 0.6), 78);

  const quant = resolveQuantStep(east - west);
  const qWest = Math.floor(west / quant) * quant;
  const qEast = Math.ceil(east / quant) * quant;
  const qSouth = clamp(Math.floor(south / quant) * quant, -78, 76);
  const qNorth = clamp(Math.ceil(north / quant) * quant, qSouth + 0.6, 78);

  // Geographic aspect-matched density (~156-182 pts <= 200 cap) keeps response ~200ms while
  // resolving sharp coast-to-inland microclimates (e.g. LA marine layer vs. valley heat!)
  const qSpanLon = Math.max(0.5, qEast - qWest);
  const qSpanLat = Math.max(0.5, qNorth - qSouth);
  const midLatRad = ((qSouth + qNorth) * 0.5 * Math.PI) / 180;
  const kmAspect = clamp((qSpanLon * Math.max(0.3, Math.cos(midLatRad))) / qSpanLat, 0.55, 2.1);
  const targetPts = qSpanLon >= 140 ? 156 : 182;
  const cols = clamp(Math.round(Math.sqrt(targetPts * kmAspect)), 10, 18);
  const rows = clamp(Math.round(targetPts / cols), 9, 16);

  return { west: qWest, south: qSouth, east: qEast, north: qNorth, cols, rows };
}

/**
 * Checks whether an existing `TemperatureGrid` covers the viewport freshly and at adequate
 * resolution (automatically triggers a sharper local refetch when zooming into a metro!).
 */
export function tempGridCoversViewport(
  grid: TemperatureGrid | null,
  vp: TemperatureViewport,
): boolean {
  if (!grid || !grid.hasData) return false;
  if (Date.now() - grid.fetchedAtMs > CACHE_TTL_MS) return false;

  const vpSouth = clamp(vp.south, -78, 78);
  const vpNorth = clamp(vp.north, -78, 78);
  if (vpSouth < grid.south - 0.1 || vpNorth > grid.north + 0.1) return false;

  const vpSpanLon = Math.max(0.3, vp.east - vp.west);
  const gridSpanLon = Math.max(0.3, grid.east - grid.west);
  const cellLonDeg = gridSpanLon / Math.max(1, grid.cols - 1);

  // Refetch finer microclimate grid when user zooms in >2.0x tighter and spacing > 0.06° (~6 km)
  if (gridSpanLon > vpSpanLon * 2.0 && cellLonDeg > 0.06) {
    return false;
  }

  if (gridSpanLon >= 355) return true;

  const gridMid = (grid.west + grid.east) * 0.5;
  const vpMid = (vp.west + vp.east) * 0.5;
  const shift = Math.round((gridMid - vpMid) / 360) * 360;
  const sWest = vp.west + shift;
  const sEast = vp.east + shift;
  return sWest >= grid.west - 0.12 && sEast <= grid.east + 0.12;
}

interface RawTempPointItem {
  hourly?: {
    temperature_2m?: Array<number | null>;
    dew_point_2m?: Array<number | null>;
  };
}

function emptyTempGrid(
  west: number,
  south: number,
  east: number,
  north: number,
  cols: number,
  rows: number,
): TemperatureGrid {
  return {
    west,
    south,
    east,
    north,
    cols,
    rows,
    hours: FORECAST_HOURS,
    tempC: new Float32Array(FORECAST_HOURS * rows * cols).fill(Number.NaN),
    dewpointC: new Float32Array(FORECAST_HOURS * rows * cols).fill(Number.NaN),
    minTempC: 0,
    maxTempC: 0,
    hasData: false,
    fetchedAtMs: Date.now(),
  };
}

function fillPointDewpointHours(
  arr: Array<number | null> | undefined,
  dewpointC: Float32Array,
  pointCount: number,
  idx: number,
): void {
  if (!arr) return;
  for (let hr = 0; hr < FORECAST_HOURS; hr++) {
    const val = arr[hr];
    if (typeof val === 'number' && Number.isFinite(val)) {
      dewpointC[hr * pointCount + idx] = val;
    }
  }
}

function fillPointTempHours(
  arr: Array<number | null> | undefined,
  tempC: Float32Array,
  pointCount: number,
  idx: number,
  extrema: { min: number; max: number; hasData: boolean },
): void {
  if (!arr) return;
  for (let hr = 0; hr < FORECAST_HOURS; hr++) {
    const val = arr[hr];
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    tempC[hr * pointCount + idx] = val;
    extrema.hasData = true;
    if (val < extrema.min) extrema.min = val;
    if (val > extrema.max) extrema.max = val;
  }
}

function parseTemperatureItems(
  items: RawTempPointItem[],
  west: number,
  south: number,
  east: number,
  north: number,
  cols: number,
  rows: number,
): TemperatureGrid {
  const pointCount = rows * cols;
  const tempC = new Float32Array(FORECAST_HOURS * pointCount).fill(Number.NaN);
  const dewpointC = new Float32Array(FORECAST_HOURS * pointCount).fill(Number.NaN);
  const extrema = {
    min: Number.POSITIVE_INFINITY,
    max: Number.NEGATIVE_INFINITY,
    hasData: false,
  };

  const limit = Math.min(pointCount, items.length);
  for (let idx = 0; idx < limit; idx++) {
    fillPointTempHours(items[idx]?.hourly?.temperature_2m, tempC, pointCount, idx, extrema);
    fillPointDewpointHours(items[idx]?.hourly?.dew_point_2m, dewpointC, pointCount, idx);
  }

  return {
    west,
    south,
    east,
    north,
    cols,
    rows,
    hours: FORECAST_HOURS,
    tempC,
    dewpointC,
    minTempC: extrema.hasData ? extrema.min : 0,
    maxTempC: extrema.hasData ? extrema.max : 0,
    hasData: extrema.hasData,
    fetchedAtMs: Date.now(),
  };
}

function buildTempQueryUrl(
  west: number,
  south: number,
  east: number,
  north: number,
  cols: number,
  rows: number,
): string {
  const lats: string[] = [];
  const lons: string[] = [];
  for (let r = 0; r < rows; r++) {
    const lat = south + (rows > 1 ? (r / (rows - 1)) * (north - south) : 0);
    const latStr = lat.toFixed(3);
    for (let c = 0; c < cols; c++) {
      const lonRaw = west + (cols > 1 ? (c / (cols - 1)) * (east - west) : 0);
      lats.push(latStr);
      lons.push(wrapLon180(lonRaw).toFixed(3));
    }
  }
  return (
    `${FORECAST_API_BASE}?latitude=${lats.join(',')}&longitude=${lons.join(',')}` +
    `&hourly=temperature_2m,dew_point_2m&forecast_hours=${FORECAST_HOURS}`
  );
}

function storeCachedTempGrid(key: string, grid: TemperatureGrid): void {
  if (gridCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = gridCache.keys().next().value;
    if (oldestKey !== undefined) gridCache.delete(oldestKey);
  }
  gridCache.set(key, grid);
}

/**
 * Fetches a batched Open-Meteo 2 m surface temperature grid (synced to Live + 6h Future).
 * Open-Meteo `best_match` automatically uses 3 km HRRR over the US, 2 km ICON-D2 over Europe,
 * and 5 km JMA over Japan—capturing sharp coast-to-inland microclimates in one ~200 ms call.
 */
export async function fetchTemperatureGrid(
  viewport: TemperatureViewport,
  signal?: AbortSignal,
): Promise<TemperatureGrid> {
  const { west, south, east, north, cols, rows } = normalizeViewport(viewport);
  const key = `${west.toFixed(2)},${south.toFixed(2)},${east.toFixed(2)},${north.toFixed(2)}:${cols}x${rows}`;

  const cached = gridCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs <= CACHE_TTL_MS) {
    return cached;
  }

  for (const existing of gridCache.values()) {
    if (tempGridCoversViewport(existing, viewport)) return existing;
  }

  const inflight = inflightGrids.get(key);
  if (inflight && !inflight.signal?.aborted) return inflight.promise;

  if (Date.now() < rateLimitedUntilMs || isOpenMeteoCoolingDown('forecast')) {
    return cached ?? emptyTempGrid(west, south, east, north, cols, rows);
  }

  const work = (async (): Promise<TemperatureGrid> => {
    const url = buildTempQueryUrl(west, south, east, north, cols, rows);
    const res = await fetchWithTimeout(url, { signal }, 12_000);
    if (res.status === 429 || res.status >= 500) {
      rateLimitStrikeCount = Math.min(rateLimitStrikeCount + 1, 4);
      rateLimitedUntilMs = recordOpenMeteoThrottle(
        'forecast',
        res.status,
        res.headers.get('Retry-After'),
      );
      throw new Error(`Open-Meteo Temperature HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`Open-Meteo Temperature HTTP ${res.status}`);
    }
    rateLimitStrikeCount = 0;
    rateLimitedUntilMs = 0;
    recordOpenMeteoSuccess('forecast');

    const raw = await safeParseJson<RawTempPointItem | RawTempPointItem[]>(res);
    if (!raw) throw new Error('Malformed Open-Meteo Temperature payload');

    const items = Array.isArray(raw) ? raw : [raw];
    const grid = parseTemperatureItems(items, west, south, east, north, cols, rows);
    storeCachedTempGrid(key, grid);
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

function resolveGridFieldArray(
  grid: TemperatureGrid,
  field: TempOverlayField,
): Float32Array | null {
  if (field === 'dewpoint') return grid.dewpointC ?? null;
  return grid.tempC;
}

function sampleHourField(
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
 * Bilinearly samples surface 2 m temperature or dew point (°C) from a cached `TemperatureGrid`.
 */
export function sampleTemperatureAt(
  grid: TemperatureGrid | null,
  lat: number,
  lon: number,
  hourFloat = 0,
  field: TempOverlayField = 'temp',
): number | null {
  if (!grid || !grid.hasData) return null;
  const arr = resolveGridFieldArray(grid, field);
  if (!arr) return null;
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
  let tSum = 0;
  for (const [idx, w] of corners) {
    if (w <= 0) continue;
    const t = sampleHourField(arr, pointCount, h0, h1, hf, idx);
    if (!Number.isFinite(t)) continue;
    wSum += w;
    tSum += t * w;
  }

  return wSum > 0.01 ? tSum / wSum : null;
}

export interface TempCityAnchor {
  lat: number;
  lon: number;
  priority: number;
}

function buildAnchoredTempFeatures(
  grid: TemperatureGrid,
  hourFloat: number,
  units: UnitPreferences | UnitsSystem,
  field: TempOverlayField,
  cityAnchors: readonly TempCityAnchor[],
): GeoJSON.Feature[] {
  const features: GeoJSON.Feature[] = [];
  for (const anchor of cityAnchors) {
    const valC = sampleTemperatureAt(grid, anchor.lat, anchor.lon, hourFloat, field);
    if (valC === null) continue;
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [wrapLon180(anchor.lon), anchor.lat] },
      properties: {
        label: formatTempDeg(valC, units),
        tempC: Math.round(valC * 10) / 10,
        freezing: field === 'temp' && valC <= 0 ? 1 : 0,
        priority: anchor.priority,
        anchored: 1,
      },
    });
  }
  return features;
}

function appendTempRowFeatures(
  features: GeoJSON.Feature[],
  grid: TemperatureGrid,
  arr: Float32Array,
  row: number,
  cStart: number,
  cEnd: number,
  h0: number,
  h1: number,
  hf: number,
  units: UnitPreferences | UnitsSystem,
  field: TempOverlayField,
): void {
  const pointCount = grid.rows * grid.cols;
  const latStep = grid.rows > 1 ? (grid.north - grid.south) / (grid.rows - 1) : 0;
  const lonStep = grid.cols > 1 ? (grid.east - grid.west) / (grid.cols - 1) : 0;
  const lat = grid.south + row * latStep;

  for (let c = cStart; c < cEnd; c++) {
    const valC = sampleHourField(arr, pointCount, h0, h1, hf, row * grid.cols + c);
    if (!Number.isFinite(valC)) continue;
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [wrapLon180(grid.west + c * lonStep), lat] },
      properties: {
        label: formatTempDeg(valC, units),
        tempC: Math.round(valC * 10) / 10,
        freezing: field === 'temp' && valC <= 0 ? 1 : 0,
        priority: 99,
        anchored: 0,
      },
    });
  }
}

/**
 * Builds crisp MapLibre Point GeoJSON temperature or dew point labels (`68°`, `84°`).
 * When rendered basemap city anchors are supplied, samples exact city coordinates so
 * numbers sit cleanly underneath city dots instead of floating over empty fields or ocean.
 */
export function buildTempLabelsGeoJson(
  grid: TemperatureGrid | null,
  hourFloat: number,
  units: UnitPreferences | UnitsSystem,
  field: TempOverlayField = 'temp',
  cityAnchors?: readonly TempCityAnchor[],
): GeoJSON.FeatureCollection {
  if (!grid || !grid.hasData) {
    return { type: 'FeatureCollection', features: [] };
  }
  const arr = resolveGridFieldArray(grid, field);
  if (!arr) return { type: 'FeatureCollection', features: [] };

  if (cityAnchors && cityAnchors.length > 0) {
    const anchored = buildAnchoredTempFeatures(grid, hourFloat, units, field, cityAnchors);
    if (anchored.length > 0) {
      return { type: 'FeatureCollection', features: anchored };
    }
  }

  const clampedHour = clamp(hourFloat, 0, Math.max(0, grid.hours - 1));
  const h0 = Math.floor(clampedHour);
  const h1 = Math.min(grid.hours - 1, h0 + 1);
  const hf = clampedHour - h0;

  const features: GeoJSON.Feature[] = [];
  const rStart = grid.rows > 4 ? 1 : 0;
  const rEnd = grid.rows > 4 ? grid.rows - 1 : grid.rows;
  const cStart = grid.cols > 4 ? 1 : 0;
  const cEnd = grid.cols > 4 ? grid.cols - 1 : grid.cols;

  for (let r = rStart; r < rEnd; r++) {
    appendTempRowFeatures(features, grid, arr, r, cStart, cEnd, h0, h1, hf, units, field);
  }

  return { type: 'FeatureCollection', features };
}
