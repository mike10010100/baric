import type {
  ForecastAccumMode,
  ForecastAccumStep,
  NdfdTimeWindow,
  PrecipAccumGrid,
  UnitPreferences,
  WinterForecastGrid,
} from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { registerLazyCacheClearer } from './lazyCacheRegistry';
import { isOpenMeteoCoolingDown, recordOpenMeteoThrottle } from './openMeteoCooldown';

/**
 * 72-Hour & 6-Hour Incremental Winter Forecast Maps (Snowfall, Ice Accumulation, QPF).
 *
 * - **US CONUS**: Browser-direct official NOAA 2.5 km NDFD Snowfall (`NDFD_SnowFall_v1`),
 *   NOAA 2.5 km NDFD Ice Accumulation (`NDFD_Ice_v1`), and NOAA WPC QPF raster tiles
 *   (`mapservices.weather.noaa.gov/vector/rest/services/precip/wpc_qpf/MapServer`).
 * - **Global (and border continuity)**: Seamless 11×7 Open-Meteo 72h hourly forecast grid
 *   aggregated into 72h totals and 12 × 6-hour slices (`snow`, `ice`, `precip`).
 *
 * Lazily imported on demand so zero bytes enter Baric's cold-load entry bundle.
 */

export interface ForecastViewport {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface NdfdPolygonBundle {
  kind: 'snow' | 'ice';
  step: ForecastAccumStep;
  geoJson: GeoJSON.FeatureCollection;
  windowLabel: string;
  fetchedAtMs: number;
}

export const NDFD_SNOW_FEATURE_BASE =
  'https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/NDFD_SnowFall_v1/FeatureServer';
export const NDFD_ICE_FEATURE_BASE =
  'https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/NDFD_Ice_v1/FeatureServer';
export const WPC_QPF_MAPSERVER_BASE =
  'https://mapservices.weather.noaa.gov/vector/rest/services/precip/wpc_qpf/MapServer';

export const FORECAST_SNOW_72H_MAX_CM = 91.44; // 36 inches
export const FORECAST_SNOW_6H_MAX_CM = 30.48; // 12 inches
export const FORECAST_ICE_72H_MAX_MM = 25.4; // 1.0 inch
export const FORECAST_ICE_6H_MAX_MM = 12.7; // 0.5 inch
export const FORECAST_QPF_72H_MAX_MM = 152.4; // 6 inches
export const FORECAST_QPF_6H_MAX_MM = 50.8; // 2 inches

export const FORECAST_6H_STEPS: readonly number[] = [0, 6, 12, 18, 24, 30, 36, 42, 48, 54, 60, 66];

const FORECAST_API_BASE = 'https://api.open-meteo.com/v1/forecast';
const GRID_CACHE_TTL_MS = 20 * 60 * 1000;
const NDFD_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_GRID_CACHE = 10;
const MAX_NDFD_CACHE = 16;
const SLICE_COUNT = 12;

interface NdfdBandSpec {
  color: string;
  labelImp: string;
  labelMetric: string;
  sortOrder: number;
}

const SNOW_BANDS: Record<number, NdfdBandSpec> = {
  1: { color: '#cbd5e1', labelImp: '0–1"', labelMetric: '0–2.5 cm', sortOrder: 1 },
  2: { color: '#93c5fd', labelImp: '1–2"', labelMetric: '2.5–5 cm', sortOrder: 2 },
  3: { color: '#60a5fa', labelImp: '2–3"', labelMetric: '5–8 cm', sortOrder: 3 },
  6: { color: '#3b82f6', labelImp: '3–6"', labelMetric: '8–15 cm', sortOrder: 4 },
  12: { color: '#818cf8', labelImp: '6–12"', labelMetric: '15–30 cm', sortOrder: 5 },
  18: { color: '#a855f7', labelImp: '12–18"', labelMetric: '30–46 cm', sortOrder: 6 },
  24: { color: '#c026d3', labelImp: '18–24"', labelMetric: '46–61 cm', sortOrder: 7 },
  36: { color: '#db2777', labelImp: '24–36"', labelMetric: '61–91 cm', sortOrder: 8 },
  999: { color: '#831843', labelImp: '>36"', labelMetric: '>91 cm', sortOrder: 9 },
};

const ICE_BANDS: Record<number, NdfdBandSpec> = {
  1: { color: '#a5f3fc', labelImp: '≤0.10"', labelMetric: '≤2.5 mm', sortOrder: 1 },
  2: { color: '#38bdf8', labelImp: '0.10–0.25"', labelMetric: '2.5–6 mm', sortOrder: 2 },
  3: { color: '#e879f9', labelImp: '0.25–0.50"', labelMetric: '6–13 mm', sortOrder: 3 },
  4: { color: '#d946ef', labelImp: '0.50–0.75"', labelMetric: '13–19 mm', sortOrder: 4 },
  5: { color: '#c026d3', labelImp: '0.75–1.0"', labelMetric: '19–25 mm', sortOrder: 5 },
  6: { color: '#9d174d', labelImp: '1.0–1.25"', labelMetric: '25–32 mm', sortOrder: 6 },
  7: { color: '#831843', labelImp: '1.25–2.0"', labelMetric: '32–51 mm', sortOrder: 7 },
  8: { color: '#701a75', labelImp: '>2.0"', labelMetric: '>51 mm', sortOrder: 8 },
};

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function wrapLon180(lon: number): number {
  let w = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (w === -180 && lon > 0) w = 180;
  return w;
}

function nonNegNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

export function normalizeForecastStep(step: ForecastAccumStep): ForecastAccumStep {
  if (step === 'total') return 'total';
  if (!Number.isFinite(step)) return 'total';
  const snapped = Math.floor(clamp(step, 0, 66) / 6) * 6;
  return snapped;
}

export function resolveForecastSliceIndex(step: ForecastAccumStep): number {
  if (step === 'total') return -1;
  return clamp(Math.floor(clamp(step, 0, 66) / 6), 0, SLICE_COUNT - 1);
}

export function viewportIntersectsConus(vp: ForecastViewport): boolean {
  if (
    !Number.isFinite(vp.west) ||
    !Number.isFinite(vp.east) ||
    !Number.isFinite(vp.south) ||
    !Number.isFinite(vp.north)
  ) {
    return false;
  }
  if (vp.south > 52 || vp.north < 22) return false;
  if (vp.east - vp.west >= 350) return true;
  const mid = 0.5 * (vp.west + vp.east);
  const shift = Math.round((-96 - mid) / 360) * 360;
  const w = vp.west + shift;
  const e = vp.east + shift;
  return w <= -64 && e >= -128;
}

export function resolveNdfdBandSpec(kind: 'snow' | 'ice', code: number): NdfdBandSpec {
  if (kind === 'snow') {
    if (Object.hasOwn(SNOW_BANDS, code)) return SNOW_BANDS[code];
    if (code >= 36) return SNOW_BANDS[999];
    return SNOW_BANDS[1];
  }
  if (Object.hasOwn(ICE_BANDS, code)) return ICE_BANDS[code];
  if (code >= 8) return ICE_BANDS[8];
  return ICE_BANDS[1];
}

export function formatNdfdBandLabel(
  kind: 'snow' | 'ice',
  code: number,
  units: UnitPreferences,
): string {
  const spec = resolveNdfdBandSpec(kind, code);
  return units.distance === 'mi' ? spec.labelImp : spec.labelMetric;
}

/**
 * Builds the official NOAA WPC QPF MapServer export tile URL template (`{bbox-epsg-3857}`)
 * for either the 72-hour cumulative total (layer 9) or any 6-hour interval `00–06h` .. `66–72h` (layers 13–24).
 */
export function buildWpcQpfTileUrl(step: ForecastAccumStep): string {
  const norm = normalizeForecastStep(step);
  const layerId = norm === 'total' ? 9 : 13 + clamp(Math.floor(norm / 6), 0, 11);
  return (
    `${WPC_QPF_MAPSERVER_BASE}/export` +
    `?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=256,256` +
    `&format=png32&transparent=true&layers=show:${layerId}&f=image`
  );
}

function fmtShortWindow(startMs: number, endMs: number): string {
  const s = new Date(startMs);
  const e = new Date(endMs);
  const day = s.toLocaleDateString(undefined, { weekday: 'short' });
  const h0 = s.toLocaleTimeString(undefined, { hour: 'numeric' }).replace(':00', '');
  const h1 = e.toLocaleTimeString(undefined, { hour: 'numeric' }).replace(':00', '');
  return `${day} ${h0}–${h1}`;
}

export function formatForecastStepLabel(
  step: ForecastAccumStep,
  windows?: readonly NdfdTimeWindow[],
  nowMs = Date.now(),
): string {
  const norm = normalizeForecastStep(step);
  if (norm === 'total') return '72h Total';
  const idx = clamp(Math.floor(norm / 6), 0, SLICE_COUNT - 1);
  const win = windows && windows.length > 0 ? windows[Math.min(idx, windows.length - 1)] : null;
  if (win) return `+${norm}–${norm + 6}h · ${win.label}`;
  const startMs = nowMs + norm * 3600_000;
  return `+${norm}–${norm + 6}h · ${fmtShortWindow(startMs, startMs + 6 * 3600_000)}`;
}

// ---------------------------------------------------------------------------
// US CONUS NOAA NDFD 2.5 km Snowfall & Ice Accumulation Vector Polygon Fetcher
// ---------------------------------------------------------------------------

interface CachedWindows {
  windows: NdfdTimeWindow[];
  fetchedAtMs: number;
}

const ndfdWindowsCache = new Map<'snow' | 'ice', CachedWindows>();
const ndfdWindowsInflight = new Map<'snow' | 'ice', Promise<NdfdTimeWindow[]>>();
const ndfdPolygonCache = new Map<string, NdfdPolygonBundle>();
const ndfdPolygonInflight = new Map<string, Promise<NdfdPolygonBundle>>();

export async function fetchNdfdTimeWindows(
  kind: 'snow' | 'ice',
  signal?: AbortSignal,
): Promise<NdfdTimeWindow[]> {
  const cached = ndfdWindowsCache.get(kind);
  if (cached && Date.now() - cached.fetchedAtMs < NDFD_CACHE_TTL_MS) return cached.windows;
  const existing = ndfdWindowsInflight.get(kind);
  if (existing) return existing;

  const base = kind === 'snow' ? NDFD_SNOW_FEATURE_BASE : NDFD_ICE_FEATURE_BASE;
  const url =
    `${base}/0/query?where=1%3D1&outFields=fromdate,todate` +
    `&returnDistinctValues=true&returnGeometry=false&f=json`;

  const job = (async () => {
    try {
      const res = await fetchWithTimeout(url, { signal }, 10_000);
      if (!res.ok) return cached?.windows ?? [];
      const json = await safeParseJson<{
        features?: Array<{ attributes?: { fromdate?: unknown; todate?: unknown } }>;
      }>(res);
      const seen = new Map<number, NdfdTimeWindow>();
      for (const f of json?.features ?? []) {
        const a = f.attributes?.fromdate;
        const b = f.attributes?.todate;
        if (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && b > a) {
          seen.set(a, { startMs: a, endMs: b, label: fmtShortWindow(a, b) });
        }
      }
      const windows = [...seen.values()].toSorted((x, y) => x.startMs - y.startMs);
      ndfdWindowsCache.set(kind, { windows, fetchedAtMs: Date.now() });
      return windows;
    } catch {
      return cached?.windows ?? [];
    } finally {
      ndfdWindowsInflight.delete(kind);
    }
  })();

  ndfdWindowsInflight.set(kind, job);
  return job;
}

function quantizeConusViewport(vp: ForecastViewport): {
  west: number;
  south: number;
  east: number;
  north: number;
  offsetDeg: number;
} {
  const span = Math.max(0.5, vp.east - vp.west);
  const padX = Math.min(4, Math.max(0.4, span * 0.18));
  const padY = Math.min(3, Math.max(0.3, Math.max(0.5, vp.north - vp.south) * 0.18));
  const quant = span <= 6 ? 0.5 : span <= 18 ? 1.0 : 2.0;
  const west = clamp(Math.floor((vp.west - padX) / quant) * quant, -128, -64);
  const east = clamp(Math.ceil((vp.east + padX) / quant) * quant, west + 0.5, -64);
  const south = clamp(Math.floor((vp.south - padY) / quant) * quant, 22, 52);
  const north = clamp(Math.ceil((vp.north + padY) / quant) * quant, south + 0.5, 52);
  const offsetDeg = span <= 6 ? 0.005 : span <= 16 ? 0.012 : 0.04;
  return { west, south, east, north, offsetDeg };
}

function normalizeNdfdFeatures(
  kind: 'snow' | 'ice',
  rawFeatures: GeoJSON.Feature[],
): GeoJSON.Feature[] {
  const codeField = kind === 'snow' ? 'grid_code' : 'gridcode';
  const out: GeoJSON.Feature[] = [];
  for (const f of rawFeatures) {
    if (!f || !f.geometry) continue;
    const props = (f.properties ?? {}) as Record<string, unknown>;
    const rawCode = Number(props[codeField] ?? props.grid_code ?? props.gridcode ?? 1);
    const code = Number.isFinite(rawCode) && rawCode > 0 ? rawCode : 1;
    const spec = resolveNdfdBandSpec(kind, code);
    out.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: {
        kind,
        code,
        color: spec.color,
        labelImp: spec.labelImp,
        labelMetric: spec.labelMetric,
        sortOrder: spec.sortOrder,
      },
    });
  }
  // Draw lower snow/ice bands underneath higher convective/lake-effect cores
  return out.toSorted(
    (a, b) =>
      ((a.properties as { sortOrder?: number }).sortOrder ?? 0) -
      ((b.properties as { sortOrder?: number }).sortOrder ?? 0),
  );
}

async function queryNdfdPage(
  url: string,
  signal?: AbortSignal,
): Promise<{ features: GeoJSON.Feature[]; exceeded: boolean }> {
  const res = await fetchWithTimeout(url, { signal }, 12_000);
  if (!res.ok) return { features: [], exceeded: false };
  const json = await safeParseJson<
    GeoJSON.FeatureCollection & { properties?: { exceededTransferLimit?: boolean } }
  >(res);
  const features = Array.isArray(json?.features) ? json.features : [];
  const exceeded = Boolean(json?.properties?.exceededTransferLimit);
  return { features, exceeded };
}

async function resolveNdfdLayerAndTime(
  kind: 'snow' | 'ice',
  normStep: ForecastAccumStep,
  signal?: AbortSignal,
): Promise<{ layerId: number; timeParam: string; windowLabel: string }> {
  if (normStep === 'total') {
    return { layerId: 2, timeParam: '', windowLabel: '72h Total' };
  }
  const windows = await fetchNdfdTimeWindows(kind, signal);
  const idx = clamp(Math.floor(normStep / 6), 0, Math.max(0, windows.length - 1));
  const win = windows[idx];
  if (win) {
    return {
      layerId: 0,
      timeParam: `&time=${win.startMs + 60_000},${win.endMs - 60_000}`,
      windowLabel: `+${normStep}–${normStep + 6}h · ${win.label}`,
    };
  }
  const s = Date.now() + normStep * 3600_000;
  return {
    layerId: 0,
    timeParam: `&time=${s},${s + 6 * 3600_000}`,
    windowLabel: formatForecastStepLabel(normStep),
  };
}

export async function fetchNdfdPolygons(
  kind: 'snow' | 'ice',
  vp: ForecastViewport,
  step: ForecastAccumStep,
  signal?: AbortSignal,
): Promise<NdfdPolygonBundle> {
  const normStep = normalizeForecastStep(step);
  if (!viewportIntersectsConus(vp)) {
    return {
      kind,
      step: normStep,
      geoJson: { type: 'FeatureCollection', features: [] },
      windowLabel: formatForecastStepLabel(normStep),
      fetchedAtMs: Date.now(),
    };
  }

  const q = quantizeConusViewport(vp);
  const cacheKey = `${kind}|${normStep}|${q.west},${q.south},${q.east},${q.north}|${q.offsetDeg}`;
  const cached = ndfdPolygonCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAtMs < NDFD_CACHE_TTL_MS) return cached;
  const existing = ndfdPolygonInflight.get(cacheKey);
  if (existing) return existing;

  const job = (async (): Promise<NdfdPolygonBundle> => {
    try {
      const base = kind === 'snow' ? NDFD_SNOW_FEATURE_BASE : NDFD_ICE_FEATURE_BASE;
      const codeField = kind === 'snow' ? 'grid_code' : 'gridcode';
      const { layerId, timeParam, windowLabel } = await resolveNdfdLayerAndTime(
        kind,
        normStep,
        signal,
      );

      const baseQuery =
        `${base}/${layerId}/query?where=1%3D1` +
        `&geometry=${q.west},${q.south},${q.east},${q.north}` +
        `&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects` +
        `&outFields=${codeField},label&orderByFields=Shape__Area%20DESC` +
        `&maxAllowableOffset=${q.offsetDeg}&geometryPrecision=3${timeParam}&f=geojson`;

      const page1 = await queryNdfdPage(baseQuery, signal);
      let combined = page1.features;
      if (page1.exceeded && !signal?.aborted) {
        const page2 = await queryNdfdPage(`${baseQuery}&resultOffset=1000`, signal);
        combined = combined.concat(page2.features);
      }

      const bundle: NdfdPolygonBundle = {
        kind,
        step: normStep,
        geoJson: {
          type: 'FeatureCollection',
          features: normalizeNdfdFeatures(kind, combined),
        },
        windowLabel,
        fetchedAtMs: Date.now(),
      };
      ndfdPolygonCache.set(cacheKey, bundle);
      if (ndfdPolygonCache.size > MAX_NDFD_CACHE) {
        const oldest = ndfdPolygonCache.keys().next().value;
        if (oldest !== undefined) ndfdPolygonCache.delete(oldest);
      }
      return bundle;
    } finally {
      ndfdPolygonInflight.delete(cacheKey);
    }
  })();

  ndfdPolygonInflight.set(cacheKey, job);
  return job;
}

// ---------------------------------------------------------------------------
// Global Seamless Open-Meteo 72h & 12 × 6h Forecast Grid (Snow / Ice / QPF)
// ---------------------------------------------------------------------------

interface RawForecastPoint {
  hourly?: {
    time?: string[];
    precipitation?: Array<number | null>;
    snowfall?: Array<number | null>;
    rain?: Array<number | null>;
    temperature_2m?: Array<number | null>;
    weather_code?: Array<number | null>;
  };
}

function isFreezingPrecipCode(code: unknown): boolean {
  return code === 56 || code === 57 || code === 66 || code === 67;
}

function resolveQuantStep(spanLon: number): number {
  if (spanLon <= 6) return 0.25;
  if (spanLon <= 25) return 0.5;
  if (spanLon <= 60) return 1.0;
  return 2.0;
}

function normalizeForecastViewport(vp: ForecastViewport) {
  const rawSpan = vp.east - vp.west;
  let west = -180;
  let east = 180;
  if (Number.isFinite(rawSpan) && rawSpan > 0 && rawSpan < 310) {
    const span = clamp(rawSpan, 1.0, 310);
    const center = (vp.west + vp.east) * 0.5;
    const pad = Math.min(6, Math.max(0.2, span * 0.12));
    west = center - span * 0.5 - pad;
    east = center + span * 0.5 + pad;
  }
  const rawSouth = clamp(Number.isFinite(vp.south) ? vp.south : -55, -72, 72);
  const rawNorth = clamp(Number.isFinite(vp.north) ? vp.north : 65, -72, 72);
  const spanLat = clamp(Math.max(0.8, rawNorth - rawSouth), 0.8, 140);
  const centerLat = (rawSouth + rawNorth) * 0.5;
  const padLat = Math.min(5, Math.max(0.15, spanLat * 0.12));
  const south = clamp(centerLat - spanLat * 0.5 - padLat, -72, 70);
  const north = clamp(centerLat + spanLat * 0.5 + padLat, Math.min(72, south + 0.8), 72);

  const quant = resolveQuantStep(east - west);
  return {
    west: Math.floor(west / quant) * quant,
    south: clamp(Math.floor(south / quant) * quant, -72, 70),
    east: Math.ceil(east / quant) * quant,
    north: clamp(Math.ceil(north / quant) * quant, south + 0.8, 72),
    cols: 11,
    rows: 7,
  };
}

export function winterForecastGridCoversViewport(
  grid: WinterForecastGrid | null,
  vp: ForecastViewport,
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

function findStartHourIndex(times: string[], nowMs: number): number {
  for (let i = 0; i < times.length; i++) {
    const t = Date.parse(times[i].endsWith('Z') ? times[i] : `${times[i]}Z`);
    if (Number.isFinite(t) && t >= nowMs - 3600_000) return i;
  }
  return 0;
}

function computeHourlyIceMm(
  precipMm: number,
  rainMm: number,
  tempC: number | null | undefined,
  code: number | null | undefined,
): number {
  if (isFreezingPrecipCode(code) && precipMm > 0) return precipMm;
  if (rainMm > 0 && typeof tempC === 'number' && Number.isFinite(tempC) && tempC <= 0.5) {
    return rainMm;
  }
  return 0;
}

function accumulateForecastCell(
  item: RawForecastPoint | undefined,
  cell: number,
  cellCount: number,
  nowMs: number,
  out: {
    snow72Cm: Float32Array;
    ice72Mm: Float32Array;
    precip72Mm: Float32Array;
    snow6hCm: Float32Array;
    ice6hMm: Float32Array;
    precip6hMm: Float32Array;
  },
): { totSnow: number; totIce: number; totPrecip: number } {
  const h = item?.hourly;
  const times = h?.time ?? [];
  if (times.length === 0) return { totSnow: 0, totIce: 0, totPrecip: 0 };

  const startIdx = findStartHourIndex(times, nowMs);
  const precip = h?.precipitation ?? [];
  const snow = h?.snowfall ?? [];
  const rain = h?.rain ?? [];
  const temp = h?.temperature_2m ?? [];
  const code = h?.weather_code ?? [];

  let totSnow = 0;
  let totIce = 0;
  let totPrecip = 0;

  for (let hr = 0; hr < 72 && startIdx + hr < times.length; hr++) {
    const idx = startIdx + hr;
    const p = nonNegNum(precip[idx]);
    const s = nonNegNum(snow[idx]);
    const fzIce = computeHourlyIceMm(p, nonNegNum(rain[idx]), temp[idx], code[idx]);
    totSnow += s;
    totIce += fzIce;
    totPrecip += p;

    const off = Math.floor(hr / 6) * cellCount + cell;
    out.snow6hCm[off] += s;
    out.ice6hMm[off] += fzIce;
    out.precip6hMm[off] += p;
  }

  out.snow72Cm[cell] = totSnow;
  out.ice72Mm[cell] = totIce;
  out.precip72Mm[cell] = totPrecip;
  return { totSnow, totIce, totPrecip };
}

function resolveGridBaseTimeMs(first: RawForecastPoint | undefined, nowMs: number): number {
  const firstTimes = first?.hourly?.time ?? [];
  const baseIdx0 = findStartHourIndex(firstTimes, nowMs);
  const ts = firstTimes[baseIdx0];
  if (!ts) return nowMs;
  const parsed = Date.parse(ts.endsWith('Z') ? ts : `${ts}Z`);
  return Number.isFinite(parsed) ? parsed : nowMs;
}

export function parseWinterForecastGridResponse(
  raw: RawForecastPoint | RawForecastPoint[],
  box: { west: number; south: number; east: number; north: number; cols: number; rows: number },
  nowMs = Date.now(),
): WinterForecastGrid {
  const items = Array.isArray(raw) ? raw : [raw];
  const cellCount = box.rows * box.cols;
  const buffers = {
    snow72Cm: new Float32Array(cellCount),
    ice72Mm: new Float32Array(cellCount),
    precip72Mm: new Float32Array(cellCount),
    snow6hCm: new Float32Array(SLICE_COUNT * cellCount),
    ice6hMm: new Float32Array(SLICE_COUNT * cellCount),
    precip6hMm: new Float32Array(SLICE_COUNT * cellCount),
  };

  let hasSnowData = false;
  let hasIceData = false;
  let hasPrecipData = false;

  for (let cell = 0; cell < cellCount; cell++) {
    const totals = accumulateForecastCell(items[cell], cell, cellCount, nowMs, buffers);
    if (totals.totSnow >= 0.1) hasSnowData = true;
    if (totals.totIce >= 0.1) hasIceData = true;
    if (totals.totPrecip >= 0.2) hasPrecipData = true;
  }

  return {
    west: box.west,
    south: box.south,
    east: box.east,
    north: box.north,
    cols: box.cols,
    rows: box.rows,
    baseTimeMs: resolveGridBaseTimeMs(items[0], nowMs),
    ...buffers,
    hasSnowData,
    hasIceData,
    hasPrecipData,
    fetchedAtMs: nowMs,
  };
}

const forecastGridCache = new Map<string, WinterForecastGrid>();
const forecastGridInflight = new Map<string, Promise<WinterForecastGrid>>();

export async function fetchWinterForecastGrid(
  vp: ForecastViewport,
  signal?: AbortSignal,
): Promise<WinterForecastGrid> {
  const box = normalizeForecastViewport(vp);
  const key = `${box.west.toFixed(2)},${box.south.toFixed(2)},${box.east.toFixed(2)},${box.north.toFixed(2)}`;
  const cached = forecastGridCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < GRID_CACHE_TTL_MS) return cached;
  const existing = forecastGridInflight.get(key);
  if (existing) return existing;

  if (isOpenMeteoCoolingDown('forecast')) {
    if (cached) return cached;
    return parseWinterForecastGridResponse([], box);
  }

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
    hourly: 'precipitation,snowfall,rain,temperature_2m,weather_code',
    forecast_days: '4',
    timezone: 'GMT',
  });

  const job = (async () => {
    const res = await fetchWithTimeout(
      `${FORECAST_API_BASE}?${params.toString()}`,
      { signal },
      14_000,
    );
    if (!res.ok) {
      if (res.status === 429) {
        recordOpenMeteoThrottle('forecast', 429, res.headers.get('Retry-After'));
      }
      throw new Error(`WinterForecast HTTP ${res.status}`);
    }
    const raw = await safeParseJson<RawForecastPoint | RawForecastPoint[]>(res);
    const grid = parseWinterForecastGridResponse(raw ?? [], box);
    forecastGridCache.set(key, grid);
    if (forecastGridCache.size > MAX_GRID_CACHE) {
      const oldest = forecastGridCache.keys().next().value;
      if (oldest !== undefined) forecastGridCache.delete(oldest);
    }
    return grid;
  })();

  forecastGridInflight.set(key, job);
  try {
    return await job;
  } finally {
    forecastGridInflight.delete(key);
  }
}

/**
 * Extracts a single 72h-total or 6h-step forecast slice into a `PrecipAccumGrid` layout
 * so the existing WebGL2 `PrecipAccumLayer` can smoothly render global forecast fields:
 * - `rain24Mm`: QPF forecast (mm), scaled against `FORECAST_QPF_*_MAX_MM`
 * - `rain72Mm`: Ice forecast (mm), scaled against `FORECAST_ICE_*_MAX_MM`
 * - `snowDepthM`: Snow forecast (cm converted to m), scaled against `FORECAST_SNOW_*_MAX_CM`
 */
export function extractForecastSliceAsAccumGrid(
  grid: WinterForecastGrid,
  step: ForecastAccumStep,
): PrecipAccumGrid {
  const cellCount = grid.rows * grid.cols;
  const sliceIdx = resolveForecastSliceIndex(step);
  const rain24Mm = new Float32Array(cellCount);
  const rain72Mm = new Float32Array(cellCount);
  const snowDepthM = new Float32Array(cellCount);

  if (sliceIdx < 0) {
    rain24Mm.set(grid.precip72Mm);
    rain72Mm.set(grid.ice72Mm);
    for (let i = 0; i < cellCount; i++) {
      snowDepthM[i] = grid.snow72Cm[i] / 100;
    }
  } else {
    const off = sliceIdx * cellCount;
    for (let i = 0; i < cellCount; i++) {
      rain24Mm[i] = grid.precip6hMm[off + i];
      rain72Mm[i] = grid.ice6hMm[off + i];
      snowDepthM[i] = grid.snow6hCm[off + i] / 100;
    }
  }

  return {
    west: grid.west,
    south: grid.south,
    east: grid.east,
    north: grid.north,
    cols: grid.cols,
    rows: grid.rows,
    rain24Mm,
    rain72Mm,
    snowDepthM,
    hasRainData: grid.hasPrecipData || grid.hasIceData,
    hasSnowData: grid.hasSnowData,
    fetchedAtMs: grid.fetchedAtMs,
  };
}

function getFieldSlice(
  grid: WinterForecastGrid,
  mode: ForecastAccumMode,
  step: ForecastAccumStep,
): { arr: Float32Array; offset: number } {
  const cellCount = grid.rows * grid.cols;
  const sliceIdx = resolveForecastSliceIndex(step);
  if (mode === 'snowFcst') {
    return sliceIdx < 0
      ? { arr: grid.snow72Cm, offset: 0 }
      : { arr: grid.snow6hCm, offset: sliceIdx * cellCount };
  }
  if (mode === 'iceFcst') {
    return sliceIdx < 0
      ? { arr: grid.ice72Mm, offset: 0 }
      : { arr: grid.ice6hMm, offset: sliceIdx * cellCount };
  }
  return sliceIdx < 0
    ? { arr: grid.precip72Mm, offset: 0 }
    : { arr: grid.precip6hMm, offset: sliceIdx * cellCount };
}

function formatForecastSnowAmount(cm: number, imp: boolean): string {
  if (!imp) return cm >= 10 ? `${Math.round(cm)} cm` : `${cm.toFixed(1)} cm`;
  const inches = cm / 2.54;
  if (inches < 0.1) return '<0.1"';
  return inches >= 10 ? `${Math.round(inches)}"` : `${inches.toFixed(1)}"`;
}

function formatForecastIceAmount(mm: number, imp: boolean): string {
  if (!imp) return mm < 0.5 ? 'Trace' : `${mm.toFixed(1)} mm`;
  const inches = mm / 25.4;
  return inches < 0.02 ? 'Trace' : `${inches.toFixed(2)}"`;
}

function formatForecastQpfAmount(mm: number, imp: boolean): string {
  if (!imp) return mm >= 10 ? `${Math.round(mm)} mm` : `${mm.toFixed(1)} mm`;
  const inches = mm / 25.4;
  if (inches < 0.05) return '<0.05"';
  return inches >= 10 ? `${inches.toFixed(1)}"` : `${inches.toFixed(2)}"`;
}

export function formatForecastAmount(
  mode: ForecastAccumMode,
  value: number,
  units: UnitPreferences,
): string {
  const imp = units.distance === 'mi';
  if (mode === 'snowFcst') return formatForecastSnowAmount(value, imp);
  if (mode === 'iceFcst') return formatForecastIceAmount(value, imp);
  return formatForecastQpfAmount(value, imp);
}

export function sampleWinterForecastAt(
  grid: WinterForecastGrid | null,
  mode: ForecastAccumMode,
  step: ForecastAccumStep,
  lat: number,
  lon: number,
  units: UnitPreferences,
): string | null {
  if (!grid || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < grid.south || lat > grid.north) return null;
  const mid = 0.5 * (grid.west + grid.east);
  const adjLon = lon + Math.round((mid - lon) / 360) * 360;
  if (adjLon < grid.west || adjLon > grid.east) return null;

  const fx = ((adjLon - grid.west) / Math.max(1e-6, grid.east - grid.west)) * (grid.cols - 1);
  const fy = ((lat - grid.south) / Math.max(1e-6, grid.north - grid.south)) * (grid.rows - 1);
  const c0 = clamp(Math.floor(fx), 0, grid.cols - 1);
  const c1 = Math.min(grid.cols - 1, c0 + 1);
  const r0 = clamp(Math.floor(fy), 0, grid.rows - 1);
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const tx = fx - c0;
  const ty = fy - r0;

  const { arr, offset } = getFieldSlice(grid, mode, step);
  const v00 = arr[offset + r0 * grid.cols + c0];
  const v10 = arr[offset + r0 * grid.cols + c1];
  const v01 = arr[offset + r1 * grid.cols + c0];
  const v11 = arr[offset + r1 * grid.cols + c1];
  const val = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;

  const minThreshold = mode === 'snowFcst' ? 0.25 : mode === 'iceFcst' ? 0.25 : 0.5;
  if (!Number.isFinite(val) || val < minThreshold) return null;

  const normStep = normalizeForecastStep(step);
  const tag = normStep === 'total' ? '72h' : `+${normStep}–${normStep + 6}h`;
  const prefix =
    mode === 'snowFcst' ? 'Snow Fcst' : mode === 'iceFcst' ? 'Ice Fcst' : 'Precip Fcst';
  return `${prefix} ${formatForecastAmount(mode, val, units)} (${tag})`;
}

export function buildWinterForecastLabelsGeoJson(
  grid: WinterForecastGrid | null,
  mode: ForecastAccumMode,
  step: ForecastAccumStep,
  units: UnitPreferences,
): GeoJSON.FeatureCollection {
  if (!grid) return { type: 'FeatureCollection', features: [] };
  const { arr, offset } = getFieldSlice(grid, mode, step);
  const minThreshold = mode === 'snowFcst' ? 2.0 : mode === 'iceFcst' ? 1.0 : 4.0;
  const features: GeoJSON.Feature[] = [];
  const startR = grid.rows >= 5 ? 1 : 0;
  const endR = grid.rows >= 5 ? grid.rows - 1 : grid.rows;
  const startC = grid.cols >= 5 ? 1 : 0;
  const endC = grid.cols >= 5 ? grid.cols - 1 : grid.cols;

  for (let r = startR; r < endR; r++) {
    const lat = grid.south + (r / Math.max(1, grid.rows - 1)) * (grid.north - grid.south);
    for (let c = startC; c < endC; c++) {
      const val = arr[offset + r * grid.cols + c];
      if (!Number.isFinite(val) || val < minThreshold) continue;
      const lon = wrapLon180(
        grid.west + (c / Math.max(1, grid.cols - 1)) * (grid.east - grid.west),
      );
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lon, lat] },
        properties: { label: formatForecastAmount(mode, val, units) },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

export function clearWinterForecastCaches(): void {
  ndfdWindowsCache.clear();
  ndfdWindowsInflight.clear();
  ndfdPolygonCache.clear();
  ndfdPolygonInflight.clear();
  forecastGridCache.clear();
  forecastGridInflight.clear();
}

registerLazyCacheClearer(clearWinterForecastCaches);
