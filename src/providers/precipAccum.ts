import type {
  PointPrecipAccum,
  PrecipAccumGrid,
  PrecipAccumMode,
  UnitPreferences,
} from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';

export interface PrecipAccumViewport {
  west: number;
  south: number;
  east: number;
  north: number;
}

const FORECAST_API_BASE = 'https://api.open-meteo.com/v1/forecast';
const GRID_CACHE_TTL_MS = 20 * 60 * 1000;
const POINT_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_GRID_CACHE = 12;

export const QPE24_MAX_MM = 152.4; // 6 inches
export const QPE72_MAX_MM = 254.0; // 10 inches
export const SNOW_DEPTH_MAX_M = 2.032; // 80 inches

export const QPE_CONUS_24H_WMS =
  'https://mesonet.agron.iastate.edu/cgi-bin/wms/us/mrms_nn.cgi?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=mrms_p24h&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE';

export const QPE_CONUS_72H_WMS =
  'https://mesonet.agron.iastate.edu/cgi-bin/wms/us/mrms_nn.cgi?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=mrms_p72h&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE';

export const NOHRSC_CONUS_SNOW_IMAGE_URL =
  'https://mapservices.weather.noaa.gov/raster/rest/services/snow/NOHRSC_Snow_Analysis/MapServer/export?bbox=-14081915.59,2753408.11,-7347086.39,6533321.57&bboxSR=3857&imageSR=3857&size=1400,786&format=png32&transparent=true&layers=show:3&f=image';

export const NOHRSC_CONUS_COORDS: [
  [number, number],
  [number, number],
  [number, number],
  [number, number],
] = [
  [-126.5, 50.5],
  [-66.0, 50.5],
  [-66.0, 24.0],
  [-126.5, 24.0],
];

export const CONUS_BOUNDS: [number, number, number, number] = [-130, 20, -60, 55];

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function wrapLon180(lon: number): number {
  let w = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (w === -180 && lon > 0) w = 180;
  return w;
}

function numOrZero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function resolveQuantStep(spanLon: number): number {
  if (spanLon <= 6) return 0.25;
  if (spanLon <= 25) return 0.5;
  if (spanLon <= 60) return 1.0;
  return 2.0;
}

function normalizeAccumViewport(vp: PrecipAccumViewport) {
  const rawSpan = vp.east - vp.west;
  let west = -180;
  let east = 180;
  if (Number.isFinite(rawSpan) && rawSpan > 0 && rawSpan < 310) {
    const span = clamp(rawSpan, 1.0, 330);
    const center = (vp.west + vp.east) * 0.5;
    const pad = Math.min(6, Math.max(0.2, span * 0.12));
    west = center - span * 0.5 - pad;
    east = center + span * 0.5 + pad;
    if (east - west >= 350) {
      west = -180;
      east = 180;
    }
  }

  const rawSouth = clamp(Number.isFinite(vp.south) ? vp.south : -55, -72, 72);
  const rawNorth = clamp(Number.isFinite(vp.north) ? vp.north : 65, -72, 72);
  const spanLat = clamp(Math.max(0.8, rawNorth - rawSouth), 0.8, 140);
  const centerLat = (rawSouth + rawNorth) * 0.5;
  const padLat = Math.min(5, Math.max(0.15, spanLat * 0.12));
  const south = clamp(centerLat - spanLat * 0.5 - padLat, -72, 70);
  const north = clamp(centerLat + spanLat * 0.5 + padLat, Math.min(72, south + 0.8), 72);

  const quant = resolveQuantStep(east - west);
  const qWest = Math.floor(west / quant) * quant;
  const qEast = Math.ceil(east / quant) * quant;
  const qSouth = clamp(Math.floor(south / quant) * quant, -72, 70);
  const qNorth = clamp(Math.ceil(north / quant) * quant, qSouth + 0.8, 72);

  return { west: qWest, south: qSouth, east: qEast, north: qNorth, cols: 11, rows: 7 };
}

export function precipAccumGridCoversViewport(
  grid: PrecipAccumGrid | null,
  vp: PrecipAccumViewport,
  nowMs = Date.now(),
): boolean {
  if (!grid || nowMs - grid.fetchedAtMs > GRID_CACHE_TTL_MS) return false;
  const gridSpan = grid.east - grid.west;
  const vpSpan = Math.max(0.5, vp.east - vp.west);
  if (gridSpan > vpSpan * 3.4 && vpSpan < 80) return false;
  if (vp.south < grid.south - 0.15 || vp.north > grid.north + 0.15) return false;
  if (gridSpan >= 355) return true;
  const mid = 0.5 * (grid.west + grid.east);
  const vpMid = 0.5 * (vp.west + vp.east);
  const shift = Math.round((mid - vpMid) / 360) * 360;
  return vp.west + shift >= grid.west - 0.15 && vp.east + shift <= grid.east + 0.15;
}

interface RawAccumPoint {
  hourly?: {
    time?: string[];
    precipitation?: Array<number | null>;
    snow_depth?: Array<number | null>;
  };
}

function findNowHourIndex(times: string[], nowMs: number): number {
  let idx = times.length - 1;
  for (let i = 0; i < times.length; i++) {
    const t = Date.parse(times[i].endsWith('Z') ? times[i] : `${times[i]}Z`);
    if (Number.isFinite(t) && t <= nowMs) {
      idx = i;
    }
  }
  return Math.max(0, idx);
}

function sumTrailingHours(arr: Array<number | null>, endIdx: number, count: number): number {
  const start = Math.max(0, endIdx - count + 1);
  let total = 0;
  for (let i = start; i <= endIdx && i < arr.length; i++) {
    total += numOrZero(arr[i]);
  }
  return total;
}

function latestObservedSnowM(arr: Array<number | null>, endIdx: number): number {
  for (let i = Math.min(endIdx, arr.length - 1); i >= Math.max(0, endIdx - 6); i--) {
    const v = arr[i];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return 0;
}

export function extractPointAccumFromHourly(
  item: RawAccumPoint | null | undefined,
  nowMs = Date.now(),
): { rain24Mm: number; rain72Mm: number; snowDepthM: number } {
  const times = item?.hourly?.time ?? [];
  const precip = item?.hourly?.precipitation ?? [];
  const snow = item?.hourly?.snow_depth ?? [];
  if (times.length === 0) return { rain24Mm: 0, rain72Mm: 0, snowDepthM: 0 };
  const endIdx = findNowHourIndex(times, nowMs);
  return {
    rain24Mm: sumTrailingHours(precip, endIdx, 24),
    rain72Mm: sumTrailingHours(precip, endIdx, 72),
    snowDepthM: latestObservedSnowM(snow, endIdx),
  };
}

export function parsePrecipAccumGridResponse(
  raw: RawAccumPoint | RawAccumPoint[],
  box: { west: number; south: number; east: number; north: number; cols: number; rows: number },
  nowMs = Date.now(),
): PrecipAccumGrid {
  const items = Array.isArray(raw) ? raw : [raw];
  const total = box.rows * box.cols;
  const rain24Mm = new Float32Array(total);
  const rain72Mm = new Float32Array(total);
  const snowDepthM = new Float32Array(total);
  let hasRainData = false;
  let hasSnowData = false;

  for (let i = 0; i < total; i++) {
    const parsed = extractPointAccumFromHourly(items[i], nowMs);
    rain24Mm[i] = parsed.rain24Mm;
    rain72Mm[i] = parsed.rain72Mm;
    snowDepthM[i] = parsed.snowDepthM;
    if (parsed.rain72Mm > 0.05) hasRainData = true;
    if (parsed.snowDepthM > 0.005) hasSnowData = true;
  }

  return {
    west: box.west,
    south: box.south,
    east: box.east,
    north: box.north,
    cols: box.cols,
    rows: box.rows,
    rain24Mm,
    rain72Mm,
    snowDepthM,
    hasRainData,
    hasSnowData,
    fetchedAtMs: nowMs,
  };
}

const gridCache = new Map<string, PrecipAccumGrid>();
const inflightGrids = new Map<
  string,
  { promise: Promise<PrecipAccumGrid>; signal?: AbortSignal }
>();
const pointCache = new Map<string, PointPrecipAccum>();

export async function fetchPrecipAccumGrid(
  vp: PrecipAccumViewport,
  signal?: AbortSignal,
): Promise<PrecipAccumGrid> {
  const box = normalizeAccumViewport(vp);
  const key = `${box.west.toFixed(2)},${box.south.toFixed(2)},${box.east.toFixed(2)},${box.north.toFixed(2)}`;
  const cached = gridCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < GRID_CACHE_TTL_MS) return cached;

  const existing = inflightGrids.get(key);
  if (existing && !existing.signal?.aborted) return existing.promise;

  const lats: string[] = [];
  const lons: string[] = [];
  for (let r = 0; r < box.rows; r++) {
    const lat = box.south + (r / Math.max(1, box.rows - 1)) * (box.north - box.south);
    for (let c = 0; c < box.cols; c++) {
      const lon = wrapLon180(box.west + (c / Math.max(1, box.cols - 1)) * (box.east - box.west));
      lats.push(lat.toFixed(2));
      lons.push(lon.toFixed(2));
    }
  }

  const params = new URLSearchParams({
    latitude: lats.join(','),
    longitude: lons.join(','),
    hourly: 'precipitation,snow_depth',
    past_days: '3',
    forecast_days: '1',
    timezone: 'GMT',
  });

  const job = (async () => {
    const res = await fetchWithTimeout(
      `${FORECAST_API_BASE}?${params.toString()}`,
      { signal },
      14_000,
    );
    if (!res.ok) throw new Error(`PrecipAccum HTTP ${res.status}`);
    const raw = await safeParseJson<RawAccumPoint | RawAccumPoint[]>(res);
    const grid = parsePrecipAccumGridResponse(raw ?? [], box);
    gridCache.set(key, grid);
    if (gridCache.size > MAX_GRID_CACHE) {
      const oldest = gridCache.keys().next().value;
      if (oldest !== undefined) gridCache.delete(oldest);
    }
    return grid;
  })();

  inflightGrids.set(key, { promise: job, signal });
  try {
    return await job;
  } finally {
    if (inflightGrids.get(key)?.promise === job) inflightGrids.delete(key);
  }
}

function sampleFieldBilinear(
  arr: Float32Array,
  grid: PrecipAccumGrid,
  lat: number,
  lon: number,
): number | null {
  const lonSpan = Math.max(1e-4, grid.east - grid.west);
  const latSpan = Math.max(1e-4, grid.north - grid.south);
  const gridMid = 0.5 * (grid.west + grid.east);
  const adjLon = lon + Math.round((gridMid - lon) / 360) * 360;
  const fx = (adjLon - grid.west) / lonSpan;
  const fy = (lat - grid.south) / latSpan;
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;

  const cx = fx * (grid.cols - 1);
  const cy = fy * (grid.rows - 1);
  const c0 = Math.min(grid.cols - 1, Math.floor(cx));
  const c1 = Math.min(grid.cols - 1, c0 + 1);
  const r0 = Math.min(grid.rows - 1, Math.floor(cy));
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const tx = cx - c0;
  const ty = cy - r0;

  const v00 = arr[r0 * grid.cols + c0];
  const v10 = arr[r0 * grid.cols + c1];
  const v01 = arr[r1 * grid.cols + c0];
  const v11 = arr[r1 * grid.cols + c1];
  return v00 * (1 - tx) * (1 - ty) + v10 * tx * (1 - ty) + v01 * (1 - tx) * ty + v11 * tx * ty;
}

export function samplePrecipAccumAt(
  grid: PrecipAccumGrid | null,
  lat: number,
  lon: number,
): { rain24Mm: number; rain72Mm: number; snowDepthM: number } | null {
  if (!grid) return null;
  const rain24Mm = sampleFieldBilinear(grid.rain24Mm, grid, lat, lon);
  const rain72Mm = sampleFieldBilinear(grid.rain72Mm, grid, lat, lon);
  const snowDepthM = sampleFieldBilinear(grid.snowDepthM, grid, lat, lon);
  if (rain24Mm === null || rain72Mm === null || snowDepthM === null) return null;
  return { rain24Mm, rain72Mm, snowDepthM };
}

export function formatAccumRain(mm: number, units: UnitPreferences): string {
  if (units.distance === 'mi') {
    const inches = mm / 25.4;
    if (inches < 0.05) return '<0.1"';
    return `${inches.toFixed(inches >= 10 ? 1 : 2)}"`;
  }
  return `${mm < 10 ? mm.toFixed(1) : Math.round(mm)} mm`;
}

export function formatAccumSnow(meters: number, units: UnitPreferences): string {
  if (units.distance === 'mi') {
    const inches = meters * 39.3701;
    if (inches < 0.5) return '<1"';
    return `${inches >= 10 ? Math.round(inches) : inches.toFixed(1)}"`;
  }
  const cm = meters * 100;
  return `${cm >= 10 ? Math.round(cm) : cm.toFixed(1)} cm`;
}

function buildAccumLabelFeature(
  grid: PrecipAccumGrid,
  mode: Exclude<PrecipAccumMode, 'off'>,
  units: UnitPreferences,
  r: number,
  c: number,
): GeoJSON.Feature | null {
  const idx = r * grid.cols + c;
  let label: string | null = null;
  if (mode === 'snow') {
    const m = grid.snowDepthM[idx];
    if (m >= 0.025) label = formatAccumSnow(m, units);
  } else {
    const mm = mode === 'qpe24' ? grid.rain24Mm[idx] : grid.rain72Mm[idx];
    if (mm >= 2.5) label = formatAccumRain(mm, units);
  }
  if (!label) return null;
  const lat = grid.south + (r / Math.max(1, grid.rows - 1)) * (grid.north - grid.south);
  const lon = wrapLon180(grid.west + (c / Math.max(1, grid.cols - 1)) * (grid.east - grid.west));
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { label },
  };
}

export function buildPrecipAccumLabelsGeoJson(
  grid: PrecipAccumGrid | null,
  mode: Exclude<PrecipAccumMode, 'off'>,
  units: UnitPreferences,
): GeoJSON.FeatureCollection {
  if (!grid) return { type: 'FeatureCollection', features: [] };
  const features: GeoJSON.Feature[] = [];
  for (let r = 0; r < grid.rows; r += 2) {
    for (let c = 0; c < grid.cols; c += 2) {
      const feat = buildAccumLabelFeature(grid, mode, units, r, c);
      if (feat) features.push(feat);
    }
  }
  return { type: 'FeatureCollection', features };
}

export async function fetchPointPrecipAccum(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<PointPrecipAccum | null> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = pointCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < POINT_CACHE_TTL_MS) return cached;

  const params = new URLSearchParams({
    latitude: lat.toFixed(3),
    longitude: lon.toFixed(3),
    hourly: 'precipitation,snow_depth',
    past_days: '3',
    forecast_days: '1',
    timezone: 'GMT',
  });

  try {
    const res = await fetchWithTimeout(
      `${FORECAST_API_BASE}?${params.toString()}`,
      { signal },
      9_000,
    );
    if (!res.ok) return null;
    const raw = await safeParseJson<RawAccumPoint>(res);
    const parsed = extractPointAccumFromHourly(raw);
    const data: PointPrecipAccum = { ...parsed, fetchedAtMs: Date.now() };
    pointCache.set(key, data);
    return data;
  } catch {
    return null;
  }
}
