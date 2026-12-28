import type {
  AirMonitorObservation,
  AirPollutant,
  AirPollutantReading,
  AirQualityGrid,
  AirQualityMode,
  PointAirQuality,
} from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { haversineKm } from '../utils/geoMeasure';

export interface AirQualityViewport {
  west: number;
  south: number;
  east: number;
  north: number;
}

const AQ_API_BASE = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const NOAA_NDGD_SMOKE_URL =
  'https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/NDGD_SmokeForecast_v1/FeatureServer/0/query?where=1%3D1&outFields=smoke_classdesc,referencedate,todate&f=geojson&outSR=4326';
const AIRNOW_QUERY_URL =
  'https://services.arcgis.com/cJ9YHowT8TU7DUyn/arcgis/rest/services/Air_Now_Monitor_Data_Public/FeatureServer/0/query';
const AIRNOW_OUT_FIELDS =
  'AQSID,SiteName,Latitude,Longitude,ValidTime,OZONEPM_AQI,PM25_AQI,OZONE_AQI,PM10_AQI,PM25,OZONE,PM10';

const GRID_CACHE_TTL_MS = 25 * 60 * 1000;
const POINT_CACHE_TTL_MS = 12 * 60 * 1000;
const SMOKE_CACHE_TTL_MS = 20 * 60 * 1000;
const AIRNOW_CACHE_TTL_MS = 10 * 60 * 1000;
const AIRNOW_MAX_AGE_MS = 4 * 60 * 60 * 1000;
const MONITOR_MAX_DISTANCE_KM = 40;
const OZONE_UGM3_PER_PPB = 1.96;
const MAX_GRID_CACHE = 12;
const FORECAST_HOURS = 7;

export const POLLUTANT_LABELS: Record<AirPollutant, string> = {
  pm25: 'PM2.5',
  ozone: 'Ozone',
  pm10: 'PM10',
};

const POLLUTANT_ORDER: readonly AirPollutant[] = ['pm25', 'ozone', 'pm10'];

export function formatPollutantAmount(pollutant: AirPollutant, amount: number | null): string {
  if (amount === null || !Number.isFinite(amount) || amount < 0) return '—';
  const unit = pollutant === 'ozone' ? 'ppb' : 'µg/m³';
  if (amount < 1) return `Under 1 ${unit}`;
  return pollutant === 'pm25' ? `${amount.toFixed(1)} ${unit}` : `${Math.round(amount)} ${unit}`;
}

export const AQI_MAX_SCALE = 300;
export const UV_MAX_SCALE = 12;

export const AQI_GRADIENT_CSS =
  'linear-gradient(to right, #22c55e 0%, #84cc16 17%, #eab308 33%, #f97316 50%, #ef4444 67%, #a855f7 85%, #be123c 100%)';

export const UV_GRADIENT_CSS =
  'linear-gradient(to right, #22c55e 0%, #84cc16 20%, #eab308 42%, #f97316 62%, #ef4444 80%, #a855f7 100%)';

export interface AirQualityCategory {
  label: string;
  shortLabel: string;
  color: string;
}

export function classifyUsAqi(aqi: number): AirQualityCategory {
  if (aqi <= 50) return { label: 'Good', shortLabel: 'Good', color: '#22c55e' };
  if (aqi <= 100) return { label: 'Moderate', shortLabel: 'Mod', color: '#eab308' };
  if (aqi <= 150) {
    return { label: 'Sensitive Groups', shortLabel: 'USG', color: '#f97316' };
  }
  if (aqi <= 200) return { label: 'Unhealthy', shortLabel: 'Unhealthy', color: '#ef4444' };
  if (aqi <= 300) return { label: 'Very Unhealthy', shortLabel: 'V. Unhlth', color: '#a855f7' };
  return { label: 'Hazardous', shortLabel: 'Hazard', color: '#be123c' };
}

export function classifyUvIndex(uv: number): AirQualityCategory {
  if (uv < 3) return { label: 'Low', shortLabel: 'Low', color: '#22c55e' };
  if (uv < 6) return { label: 'Moderate', shortLabel: 'Mod', color: '#eab308' };
  if (uv < 8) return { label: 'High', shortLabel: 'High', color: '#f97316' };
  if (uv < 11) return { label: 'Very High', shortLabel: 'V. High', color: '#ef4444' };
  return { label: 'Extreme', shortLabel: 'Extreme', color: '#a855f7' };
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function wrapLon180(lon: number): number {
  let w = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (w === -180 && lon > 0) w = 180;
  return w;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const gridCache = new Map<string, AirQualityGrid>();
const inflightGrids = new Map<string, { promise: Promise<AirQualityGrid>; signal?: AbortSignal }>();
const pointCache = new Map<string, { data: PointAirQuality; fetchedAtMs: number }>();

let smokeCache: { geojson: GeoJSON.FeatureCollection; fetchedAtMs: number } | null = null;
let smokeInFlight: Promise<GeoJSON.FeatureCollection | null> | null = null;
let airNowCache: { monitors: AirMonitorObservation[]; fetchedAtMs: number } | null = null;
let airNowInFlight: Promise<AirMonitorObservation[]> | null = null;

function resolveQuantStep(spanLon: number): number {
  if (spanLon <= 6) return 0.25;
  if (spanLon <= 25) return 0.5;
  if (spanLon <= 60) return 1.0;
  return 2.0;
}

function normalizeAqViewport(vp: AirQualityViewport) {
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

  const cols = 11;
  const rows = 7;
  return { west: qWest, south: qSouth, east: qEast, north: qNorth, cols, rows };
}

export function airQualityGridCoversViewport(
  grid: AirQualityGrid | null,
  vp: AirQualityViewport,
  nowMs: number = Date.now(),
): boolean {
  if (!grid || !grid.hasData) return false;
  if (nowMs - grid.fetchedAtMs > GRID_CACHE_TTL_MS) return false;

  const vpSouth = clamp(vp.south, -72, 72);
  const vpNorth = clamp(vp.north, -72, 72);
  if (vpSouth < grid.south - 0.15 || vpNorth > grid.north + 0.15) return false;

  const vpSpanLon = Math.max(0.4, vp.east - vp.west);
  const gridSpanLon = Math.max(0.4, grid.east - grid.west);
  const cellLon = gridSpanLon / Math.max(1, grid.cols - 1);
  if (gridSpanLon > vpSpanLon * 2.2 && cellLon > 0.12) return false;
  if (gridSpanLon >= 355) return true;

  const gridMid = (grid.west + grid.east) * 0.5;
  const vpMid = (vp.west + vp.east) * 0.5;
  const shift = Math.round((gridMid - vpMid) / 360) * 360;
  return vp.west + shift >= grid.west - 0.15 && vp.east + shift <= grid.east + 0.15;
}

interface RawAqPointItem {
  hourly?: {
    us_aqi?: Array<number | null>;
    pm2_5?: Array<number | null>;
    uv_index?: Array<number | null>;
  };
}

function writeAqPointHours(
  item: RawAqPointItem | undefined,
  idx: number,
  count: number,
  hours: number,
  usAqi: Float32Array,
  pm25: Float32Array,
  uvIndex: Float32Array,
): boolean {
  const h = item?.hourly;
  if (!h) return false;
  let found = false;
  for (let hr = 0; hr < hours; hr++) {
    const slot = hr * count + idx;
    const aqi = numOrNull(h.us_aqi?.[hr]);
    const pm = numOrNull(h.pm2_5?.[hr]);
    const uv = numOrNull(h.uv_index?.[hr]);
    if (aqi !== null) {
      usAqi[slot] = Math.max(0, aqi);
      found = true;
    }
    if (pm !== null) pm25[slot] = Math.max(0, pm);
    if (uv !== null) {
      uvIndex[slot] = Math.max(0, uv);
      found = true;
    }
  }
  return found;
}

export function parseAirQualityGridResponse(
  raw: RawAqPointItem | RawAqPointItem[] | null,
  box: { west: number; south: number; east: number; north: number; cols: number; rows: number },
  nowMs: number = Date.now(),
): AirQualityGrid {
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const count = box.cols * box.rows;
  const usAqi = new Float32Array(FORECAST_HOURS * count).fill(Number.NaN);
  const pm25 = new Float32Array(FORECAST_HOURS * count).fill(Number.NaN);
  const uvIndex = new Float32Array(FORECAST_HOURS * count).fill(Number.NaN);
  let hasData = false;

  for (let i = 0; i < count; i++) {
    if (writeAqPointHours(items[i], i, count, FORECAST_HOURS, usAqi, pm25, uvIndex)) {
      hasData = true;
    }
  }

  return {
    west: box.west,
    south: box.south,
    east: box.east,
    north: box.north,
    cols: box.cols,
    rows: box.rows,
    hours: FORECAST_HOURS,
    usAqi,
    pm25,
    uvIndex,
    hasData,
    fetchedAtMs: nowMs,
  };
}

export async function fetchAirQualityGrid(
  vp: AirQualityViewport,
  signal?: AbortSignal,
): Promise<AirQualityGrid> {
  const box = normalizeAqViewport(vp);
  const key = `${box.west.toFixed(2)},${box.south.toFixed(2)},${box.east.toFixed(2)},${box.north.toFixed(2)}`;

  const cached = gridCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < GRID_CACHE_TTL_MS) {
    return cached;
  }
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
    hourly: 'us_aqi,pm2_5,uv_index',
    forecast_days: '1',
    timezone: 'GMT',
  });

  const job = (async () => {
    const res = await fetchWithTimeout(`${AQ_API_BASE}?${params.toString()}`, { signal }, 12_000);
    if (!res.ok) throw new Error(`Air Quality HTTP ${res.status}`);
    const raw = await safeParseJson<RawAqPointItem | RawAqPointItem[]>(res);
    const grid = parseAirQualityGridResponse(raw, box);
    if (grid.hasData) {
      gridCache.set(key, grid);
      if (gridCache.size > MAX_GRID_CACHE) {
        const oldest = gridCache.keys().next().value;
        if (oldest !== undefined) gridCache.delete(oldest);
      }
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
  grid: AirQualityGrid,
  lat: number,
  lon: number,
  hourFloat: number,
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

  const h = Math.max(0, Math.min(grid.hours - 1, Math.round(hourFloat)));
  const base = h * grid.rows * grid.cols;
  const vals = [
    { v: arr[base + r0 * grid.cols + c0], w: (1 - tx) * (1 - ty) },
    { v: arr[base + r0 * grid.cols + c1], w: tx * (1 - ty) },
    { v: arr[base + r1 * grid.cols + c0], w: (1 - tx) * ty },
    { v: arr[base + r1 * grid.cols + c1], w: tx * ty },
  ];

  let sum = 0;
  let wSum = 0;
  for (const item of vals) {
    if (Number.isFinite(item.v)) {
      sum += item.v * item.w;
      wSum += item.w;
    }
  }
  return wSum > 0.05 ? sum / wSum : null;
}

export function sampleAirQualityAt(
  grid: AirQualityGrid | null,
  lat: number,
  lon: number,
  hourFloat: number,
): { usAqi: number | null; pm25: number | null; uvIndex: number | null } | null {
  if (!grid || !grid.hasData) return null;
  const usAqi = sampleFieldBilinear(grid.usAqi, grid, lat, lon, hourFloat);
  const pm25 = sampleFieldBilinear(grid.pm25, grid, lat, lon, hourFloat);
  const uvIndex = sampleFieldBilinear(grid.uvIndex, grid, lat, lon, hourFloat);
  if (usAqi === null && uvIndex === null) return null;
  return { usAqi, pm25, uvIndex };
}

function buildAqLabelFeature(
  grid: AirQualityGrid,
  mode: Exclude<AirQualityMode, 'off'>,
  hourIdx: number,
  r: number,
  c: number,
): GeoJSON.Feature | null {
  const count = grid.rows * grid.cols;
  const idx = hourIdx * count + r * grid.cols + c;
  const val = mode === 'aqi' ? grid.usAqi[idx] : grid.uvIndex[idx];
  if (!Number.isFinite(val)) return null;
  if (mode === 'uv' && val < 0.5) return null;

  const lat = grid.south + (r / Math.max(1, grid.rows - 1)) * (grid.north - grid.south);
  const lon = wrapLon180(grid.west + (c / Math.max(1, grid.cols - 1)) * (grid.east - grid.west));
  const cat = mode === 'aqi' ? classifyUsAqi(val) : classifyUvIndex(val);
  const label = mode === 'aqi' ? `AQI ${Math.round(val)}` : `UV ${val.toFixed(1)}`;
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { label, color: cat.color },
  };
}

export function buildAirQualityLabelsGeoJson(
  grid: AirQualityGrid | null,
  mode: Exclude<AirQualityMode, 'off'>,
  hourFloat: number,
): GeoJSON.FeatureCollection {
  if (!grid || !grid.hasData) return { type: 'FeatureCollection', features: [] };
  const h = Math.max(0, Math.min(grid.hours - 1, Math.round(hourFloat)));
  const features: GeoJSON.Feature[] = [];

  for (let r = 0; r < grid.rows; r += 2) {
    for (let c = 0; c < grid.cols; c += 2) {
      const feat = buildAqLabelFeature(grid, mode, h, r, c);
      if (feat) features.push(feat);
    }
  }

  return { type: 'FeatureCollection', features };
}

function classifySmokePlume(desc: string): { tier: number; color: string; opacity: number } | null {
  const s = desc.trim();
  if (!s || s.startsWith('0 - 3')) return null;
  if (s.startsWith('3 - 25') || s.startsWith('3-25')) {
    return { tier: 1, color: '#f59e0b', opacity: 0.22 };
  }
  if (s.startsWith('25 - 63') || s.startsWith('25-63')) {
    return { tier: 2, color: '#f97316', opacity: 0.32 };
  }
  if (s.startsWith('63 - 158') || s.startsWith('63-158')) {
    return { tier: 3, color: '#ef4444', opacity: 0.4 };
  }
  return { tier: 4, color: '#9333ea', opacity: 0.46 };
}

function findEarliestSmokeToDate(features: GeoJSON.Feature[]): number | null {
  let target: number | null = null;
  for (const f of features) {
    const td = numOrNull(f.properties?.todate);
    if (td !== null && (target === null || td < target)) target = td;
  }
  return target;
}

function toSmokePlumeFeature(
  f: GeoJSON.Feature,
  targetToDate: number | null,
): GeoJSON.Feature | null {
  const geomType = f.geometry?.type;
  if (geomType !== 'Polygon' && geomType !== 'MultiPolygon') return null;
  const props = f.properties ?? {};
  const td = numOrNull(props.todate);
  if (targetToDate !== null && td !== null && td !== targetToDate) return null;
  const desc = typeof props.smoke_classdesc === 'string' ? props.smoke_classdesc : '';
  const style = classifySmokePlume(desc);
  if (!style) return null;
  return {
    type: 'Feature',
    geometry: f.geometry,
    properties: { tier: style.tier, color: style.color, opacity: style.opacity, desc },
  };
}

export function parseSmokePlumesGeoJson(
  raw: GeoJSON.FeatureCollection | null,
): GeoJSON.FeatureCollection {
  if (!raw || !Array.isArray(raw.features)) {
    return { type: 'FeatureCollection', features: [] };
  }
  const targetToDate = findEarliestSmokeToDate(raw.features);
  const features: GeoJSON.Feature[] = [];
  for (const f of raw.features) {
    const feat = toSmokePlumeFeature(f, targetToDate);
    if (feat) features.push(feat);
  }
  return { type: 'FeatureCollection', features };
}

export async function fetchNoaaSmokePlumes(
  signal?: AbortSignal,
): Promise<GeoJSON.FeatureCollection | null> {
  if (smokeCache && Date.now() - smokeCache.fetchedAtMs < SMOKE_CACHE_TTL_MS) {
    return smokeCache.geojson;
  }
  if (smokeInFlight) return smokeInFlight;

  const job = (async () => {
    try {
      const res = await fetchWithTimeout(NOAA_NDGD_SMOKE_URL, { signal }, 10_000);
      if (!res.ok) return smokeCache?.geojson ?? null;
      const raw = await safeParseJson<GeoJSON.FeatureCollection>(res);
      const geojson = parseSmokePlumesGeoJson(raw);
      smokeCache = { geojson, fetchedAtMs: Date.now() };
      return geojson;
    } catch {
      return smokeCache?.geojson ?? null;
    }
  })();

  smokeInFlight = job;
  try {
    return await job;
  } finally {
    if (smokeInFlight === job) smokeInFlight = null;
  }
}

interface RawAirNowFeature {
  attributes?: Record<string, unknown>;
}

interface RawAirNowResponse {
  features?: RawAirNowFeature[];
}

function cleanAirNowAqi(v: unknown): number | null {
  const n = numOrNull(v);
  return n !== null && n >= 0 ? Math.round(n) : null;
}

function cleanAirNowConcentration(v: unknown): number | null {
  const n = numOrNull(v);
  return n !== null && n > -15 ? Math.max(0, n) : null;
}

function parseAirNowRow(
  attrs: Record<string, unknown> | undefined,
  nowMs: number,
): AirMonitorObservation | null {
  if (!attrs) return null;
  const id = typeof attrs.AQSID === 'string' ? attrs.AQSID.trim() : '';
  const lat = numOrNull(attrs.Latitude);
  const lon = numOrNull(attrs.Longitude);
  const timeMs = numOrNull(attrs.ValidTime);
  const aqi = cleanAirNowAqi(attrs.OZONEPM_AQI);
  if (!id || lat === null || lon === null || timeMs === null || aqi === null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  if (nowMs - timeMs > AIRNOW_MAX_AGE_MS || timeMs > nowMs + 60 * 60 * 1000) return null;

  const rawSite = typeof attrs.SiteName === 'string' ? attrs.SiteName.trim() : '';
  return {
    id,
    siteName: rawSite || id,
    lat,
    lon,
    timeMs,
    aqi,
    pollutantAqi: {
      pm25: cleanAirNowAqi(attrs.PM25_AQI),
      ozone: cleanAirNowAqi(attrs.OZONE_AQI),
      pm10: cleanAirNowAqi(attrs.PM10_AQI),
    },
    concentrations: {
      pm25: cleanAirNowConcentration(attrs.PM25),
      ozone: cleanAirNowConcentration(attrs.OZONE),
      pm10: cleanAirNowConcentration(attrs.PM10),
    },
  };
}

export function parseAirNowMonitors(
  raw: RawAirNowResponse | null,
  nowMs: number = Date.now(),
): AirMonitorObservation[] {
  if (!raw || !Array.isArray(raw.features)) return [];
  const newestById = new Map<string, AirMonitorObservation>();
  for (const feat of raw.features) {
    const obs = parseAirNowRow(feat.attributes, nowMs);
    if (!obs) continue;
    const prev = newestById.get(obs.id);
    if (!prev || obs.timeMs > prev.timeMs) newestById.set(obs.id, obs);
  }
  return Array.from(newestById.values());
}

function buildAirNowQueryUrl(bbox?: {
  west: number;
  south: number;
  east: number;
  north: number;
}): string {
  const params = new URLSearchParams({
    where: "OZONEPM_AQI IS NOT NULL AND ValidTime >= CURRENT_TIMESTAMP - INTERVAL '3' HOUR",
    outFields: AIRNOW_OUT_FIELDS,
    returnGeometry: 'false',
    orderByFields: 'ValidTime DESC',
    f: 'json',
  });
  if (bbox) {
    params.set(
      'geometry',
      `${bbox.west.toFixed(3)},${bbox.south.toFixed(3)},${bbox.east.toFixed(3)},${bbox.north.toFixed(3)}`,
    );
    params.set('geometryType', 'esriGeometryEnvelope');
    params.set('inSR', '4326');
    params.set('spatialRel', 'esriSpatialRelIntersects');
  }
  return `${AIRNOW_QUERY_URL}?${params.toString()}`;
}

export async function fetchAirNowMonitors(signal?: AbortSignal): Promise<AirMonitorObservation[]> {
  if (airNowCache && Date.now() - airNowCache.fetchedAtMs < AIRNOW_CACHE_TTL_MS) {
    return airNowCache.monitors;
  }
  if (airNowInFlight) return airNowInFlight;

  const job = (async () => {
    try {
      const res = await fetchWithTimeout(buildAirNowQueryUrl(), { signal }, 10_000);
      if (!res.ok) return airNowCache?.monitors ?? [];
      const raw = await safeParseJson<RawAirNowResponse>(res);
      const monitors = parseAirNowMonitors(raw);
      if (monitors.length > 0) {
        airNowCache = { monitors, fetchedAtMs: Date.now() };
      }
      return monitors.length > 0 ? monitors : (airNowCache?.monitors ?? []);
    } catch {
      return airNowCache?.monitors ?? [];
    }
  })();

  airNowInFlight = job;
  try {
    return await job;
  } finally {
    if (airNowInFlight === job) airNowInFlight = null;
  }
}

export function buildAirNowMonitorsGeoJson(
  monitors: AirMonitorObservation[],
): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: monitors.map((m) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [m.lon, m.lat] },
      properties: {
        id: m.id,
        siteName: m.siteName,
        aqi: m.aqi,
        label: String(m.aqi),
        color: classifyUsAqi(m.aqi).color,
      },
    })),
  };
}

function isInAirNowCoverage(lat: number, lon: number): boolean {
  return lat >= 14 && lat <= 72 && lon >= -180 && lon <= -52;
}

async function fetchLocalAirNowMonitors(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<AirMonitorObservation[]> {
  if (!isInAirNowCoverage(lat, lon)) return [];
  if (airNowCache && Date.now() - airNowCache.fetchedAtMs < AIRNOW_CACHE_TTL_MS) {
    return airNowCache.monitors.filter(
      (m) => haversineKm({ lat, lon }, { lat: m.lat, lon: m.lon }) <= MONITOR_MAX_DISTANCE_KM,
    );
  }
  const latPad = 0.45;
  const lonPad = 0.45 / Math.max(0.25, Math.cos((lat * Math.PI) / 180));
  const url = buildAirNowQueryUrl({
    west: lon - lonPad,
    south: lat - latPad,
    east: lon + lonPad,
    north: lat + latPad,
  });
  try {
    const res = await fetchWithTimeout(url, { signal }, 6_000);
    if (!res.ok) return [];
    const raw = await safeParseJson<RawAirNowResponse>(res);
    return parseAirNowMonitors(raw);
  } catch {
    return [];
  }
}

interface ModeledPollutantsInput {
  aqi: Record<AirPollutant, number | null>;
  concentrations: Record<AirPollutant, number | null>;
}

function findNearestMeasuredReading(
  lat: number,
  lon: number,
  monitors: AirMonitorObservation[],
  pollutant: AirPollutant,
): AirPollutantReading | null {
  let best: { obs: AirMonitorObservation; dist: number; aqi: number } | null = null;
  for (const obs of monitors) {
    const aqi = obs.pollutantAqi[pollutant];
    if (aqi === null) continue;
    const dist = haversineKm({ lat, lon }, { lat: obs.lat, lon: obs.lon });
    if (dist > MONITOR_MAX_DISTANCE_KM) continue;
    if (!best || dist < best.dist) best = { obs, dist, aqi };
  }
  if (!best) return null;
  return {
    pollutant,
    aqi: best.aqi,
    concentration: best.obs.concentrations[pollutant],
    monitor: { siteName: best.obs.siteName, distanceKm: best.dist, timeMs: best.obs.timeMs },
  };
}

function findNearestOverallMonitor(
  lat: number,
  lon: number,
  monitors: AirMonitorObservation[],
): { obs: AirMonitorObservation; dist: number } | null {
  let best: { obs: AirMonitorObservation; dist: number } | null = null;
  for (const obs of monitors) {
    const dist = haversineKm({ lat, lon }, { lat: obs.lat, lon: obs.lon });
    if (dist <= MONITOR_MAX_DISTANCE_KM && (!best || dist < best.dist)) {
      best = { obs, dist };
    }
  }
  return best;
}

export function summarizePointPollutants(
  lat: number,
  lon: number,
  monitors: AirMonitorObservation[],
  modeled: ModeledPollutantsInput,
  modelPeak24hAqi: number | null,
): {
  usAqi: number | null;
  source: 'measured' | 'modeled';
  dominantPollutant?: AirPollutant;
  readings: AirPollutantReading[];
  modelPeak24hAqi: number | null;
} {
  const readings: AirPollutantReading[] = [];
  for (const pollutant of POLLUTANT_ORDER) {
    const measured = findNearestMeasuredReading(lat, lon, monitors, pollutant);
    if (measured) {
      readings.push(measured);
      continue;
    }
    const modAqi = modeled.aqi[pollutant];
    if (modAqi !== null) {
      readings.push({
        pollutant,
        aqi: Math.round(modAqi),
        concentration: modeled.concentrations[pollutant],
        monitor: null,
      });
    }
  }
  readings.sort((a, b) => b.aqi - a.aqi);

  const anyMeasured = readings.some((r) => r.monitor !== null);
  const top = readings[0];
  if (top) {
    return {
      usAqi: top.aqi,
      source: top.monitor ? 'measured' : 'modeled',
      dominantPollutant: top.pollutant,
      readings,
      modelPeak24hAqi: anyMeasured ? null : modelPeak24hAqi,
    };
  }

  const nearestAny = findNearestOverallMonitor(lat, lon, monitors);
  if (nearestAny) {
    return {
      usAqi: nearestAny.obs.aqi,
      source: 'measured',
      readings: [],
      modelPeak24hAqi: null,
    };
  }

  return { usAqi: null, source: 'modeled', readings: [], modelPeak24hAqi };
}

interface RawPointAqResponse {
  current?: {
    time?: string;
    us_aqi?: number | null;
    us_aqi_pm2_5?: number | null;
    us_aqi_ozone?: number | null;
    us_aqi_pm10?: number | null;
    european_aqi?: number | null;
    pm2_5?: number | null;
    ozone?: number | null;
    pm10?: number | null;
    uv_index?: number | null;
    dust?: number | null;
  };
  hourly?: {
    uv_index?: Array<number | null>;
    us_aqi?: Array<number | null>;
  };
}

function maxFinite(values: Array<number | null> | undefined): number | null {
  let maxVal: number | null = null;
  for (const v of values ?? []) {
    const n = numOrNull(v);
    if (n !== null && (maxVal === null || n > maxVal)) maxVal = n;
  }
  return maxVal;
}

async function fetchOpenMeteoPointAq(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<RawPointAqResponse | null> {
  const params = new URLSearchParams({
    latitude: lat.toFixed(3),
    longitude: lon.toFixed(3),
    current:
      'us_aqi,us_aqi_pm2_5,us_aqi_ozone,us_aqi_pm10,european_aqi,pm2_5,ozone,pm10,uv_index,dust',
    hourly: 'uv_index,us_aqi',
    forecast_days: '1',
    timezone: 'auto',
  });
  try {
    const res = await fetchWithTimeout(`${AQ_API_BASE}?${params.toString()}`, { signal }, 8_000);
    return res.ok ? await safeParseJson<RawPointAqResponse>(res) : null;
  } catch {
    return null;
  }
}

function extractModeledPollutants(cur: RawPointAqResponse['current']): ModeledPollutantsInput {
  const ozoneUgm3 = numOrNull(cur?.ozone);
  return {
    aqi: {
      pm25: numOrNull(cur?.us_aqi_pm2_5),
      ozone: numOrNull(cur?.us_aqi_ozone),
      pm10: numOrNull(cur?.us_aqi_pm10),
    },
    concentrations: {
      pm25: numOrNull(cur?.pm2_5),
      ozone: ozoneUgm3 !== null ? ozoneUgm3 / OZONE_UGM3_PER_PPB : null,
      pm10: numOrNull(cur?.pm10),
    },
  };
}

export async function fetchPointAirQuality(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<PointAirQuality | null> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = pointCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < POINT_CACHE_TTL_MS) {
    return cached.data;
  }

  const [raw, monitors] = await Promise.all([
    fetchOpenMeteoPointAq(lat, lon, signal),
    fetchLocalAirNowMonitors(lat, lon, signal),
  ]);
  const cur = raw?.current;
  if (!cur && monitors.length === 0) return null;

  const uvMaxToday = maxFinite(raw?.hourly?.uv_index);
  const rawPeak24h = maxFinite(raw?.hourly?.us_aqi);
  const peak24hRounded = rawPeak24h !== null ? Math.round(rawPeak24h) : null;
  const summary = summarizePointPollutants(
    lat,
    lon,
    monitors,
    extractModeledPollutants(cur),
    peak24hRounded,
  );
  const pm25Reading = summary.readings.find((r) => r.pollutant === 'pm25');
  const pm10Reading = summary.readings.find((r) => r.pollutant === 'pm10');
  const fallbackAqi = numOrNull(cur?.us_aqi);

  const data: PointAirQuality = {
    usAqi: summary.usAqi ?? fallbackAqi,
    europeanAqi: numOrNull(cur?.european_aqi),
    pm25: pm25Reading?.concentration ?? numOrNull(cur?.pm2_5),
    pm10: pm10Reading?.concentration ?? numOrNull(cur?.pm10),
    uvIndex: numOrNull(cur?.uv_index),
    uvMaxToday,
    dust: numOrNull(cur?.dust),
    timeIso: typeof cur?.time === 'string' ? cur.time : new Date().toISOString(),
    source: summary.source,
    dominantPollutant: summary.dominantPollutant,
    readings: summary.readings,
    modelPeak24hAqi: summary.modelPeak24hAqi,
  };
  pointCache.set(key, { data, fetchedAtMs: Date.now() });
  return data;
}
