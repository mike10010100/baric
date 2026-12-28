import { haversineKm } from '../data/stations';
import type {
  SnotelDailyPoint,
  SnotelObservation,
  SnotelStationMeta,
  UnitPreferences,
} from '../types/radar';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import { registerLazyCacheClearer } from './lazyCacheRegistry';

const AWDB_BASE = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1';
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const OBS_TTL_MS = 30 * 60 * 1000;
const DETAIL_TTL_MS = 15 * 60 * 1000;
const MAX_BATCH_TRIPLETS = 24;

export interface SnotelViewportBBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

interface RawStationItem {
  stationTriplet?: unknown;
  stationId?: unknown;
  stateCode?: unknown;
  name?: unknown;
  countyName?: unknown;
  elevation?: unknown;
  latitude?: unknown;
  longitude?: unknown;
}

interface RawDataValue {
  date?: unknown;
  value?: unknown;
  median?: unknown;
}

interface RawElementSeries {
  stationElement?: {
    elementCode?: unknown;
    durationName?: unknown;
  };
  timingCentralTendencies?: {
    medianPeak?: {
      month?: unknown;
      day?: unknown;
      value?: unknown;
    };
  };
  values?: RawDataValue[];
}

interface RawStationDataItem {
  stationTriplet?: unknown;
  data?: RawElementSeries[];
}

let catalogCache: { stations: SnotelStationMeta[]; fetchedAtMs: number } | null = null;
let catalogInFlight: Promise<SnotelStationMeta[]> | null = null;
const obsCache = new Map<string, { obs: SnotelObservation; fetchedAtMs: number }>();
const detailCache = new Map<string, { obs: SnotelObservation; fetchedAtMs: number }>();

registerLazyCacheClearer(() => {
  catalogCache = null;
  catalogInFlight = null;
  obsCache.clear();
  detailCache.clear();
});

function finiteOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function strOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length > 0 ? s : null;
}

/** Fast bounding check covering the 13 Western US + Alaska SNOTEL states (zero network outside). */
export function isInSnotelCoverage(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  const inWestConus = lat >= 31.2 && lat <= 49.2 && lon >= -125.0 && lon <= -102.0;
  const inAlaska = lat >= 54.0 && lat <= 71.5 && lon >= -169.0 && lon <= -129.0;
  return inWestConus || inAlaska;
}

/** Color scale for SNOTEL mountain stations keyed by % of 1991–2020 SWE median. */
export function snotelPctMedianColor(
  pctMedian: number | null,
  snowDepthIn: number | null = null,
): string {
  if (pctMedian == null || !Number.isFinite(pctMedian)) {
    return snowDepthIn != null && snowDepthIn > 0 ? '#38bdf8' : '#94a3b8';
  }
  if (pctMedian < 50) return '#ef4444';
  if (pctMedian < 80) return '#f97316';
  if (pctMedian < 95) return '#eab308';
  if (pctMedian < 115) return '#22c55e';
  if (pctMedian < 140) return '#38bdf8';
  return '#a855f7';
}

export function formatSnotelElevation(elevationFt: number, units: UnitPreferences): string {
  if (!Number.isFinite(elevationFt)) return '—';
  if (units.distance === 'km') {
    return `${Math.round(elevationFt * 0.3048).toLocaleString()} m`;
  }
  return `${Math.round(elevationFt).toLocaleString()} ft`;
}

export function formatSnotelDepth(inches: number | null, units: UnitPreferences): string {
  if (inches == null || !Number.isFinite(inches)) return '—';
  if (units.distance === 'km') {
    const cm = Math.round(inches * 2.54);
    return `${cm} cm`;
  }
  return `${Math.round(inches)}"`;
}

export function formatSnotelSwe(inches: number | null, units: UnitPreferences): string {
  if (inches == null || !Number.isFinite(inches)) return '—';
  if (units.distance === 'km') {
    return `${Math.round(inches * 25.4)} mm`;
  }
  return `${inches.toFixed(1)}"`;
}

export function formatSnotelDelta(deltaIn: number | null, units: UnitPreferences): string | null {
  if (deltaIn == null || !Number.isFinite(deltaIn)) return null;
  if (units.distance === 'km') {
    const cm = Math.round(deltaIn * 2.54);
    if (cm === 0) return '0 cm';
    return `${cm > 0 ? '+' : ''}${cm} cm`;
  }
  const rounded = Math.round(deltaIn);
  if (rounded === 0) return '0"';
  return `${rounded > 0 ? '+' : ''}${rounded}"`;
}

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatSnotelPeakDate(month: number | null, day: number | null): string | null {
  if (month == null || day == null || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  return `${SHORT_MONTHS[month - 1]} ${Math.round(day)}`;
}

export function parseSnotelStationCatalog(raw: unknown): SnotelStationMeta[] {
  if (!Array.isArray(raw)) return [];
  const out: SnotelStationMeta[] = [];
  for (const item of raw as RawStationItem[]) {
    const triplet = strOrNull(item.stationTriplet);
    const stationId = strOrNull(item.stationId);
    const state = strOrNull(item.stateCode);
    const name = strOrNull(item.name);
    const lat = finiteOrNull(item.latitude);
    const lon = finiteOrNull(item.longitude);
    const elevationFt = finiteOrNull(item.elevation);
    if (!triplet || !stationId || !state || !name || lat === null || lon === null) continue;
    out.push({
      triplet,
      stationId,
      state,
      name,
      county: strOrNull(item.countyName),
      elevationFt: elevationFt ?? 0,
      lat,
      lon,
    });
  }
  return out;
}

function getOrCreateDailyRow(map: Map<string, SnotelDailyPoint>, date: string): SnotelDailyPoint {
  let row = map.get(date);
  if (!row) {
    row = { date, snowDepthIn: null, sweIn: null, sweMedianIn: null, tempF: null };
    map.set(date, row);
  }
  return row;
}

function applyElementRowValue(code: string, row: SnotelDailyPoint, v: RawDataValue): void {
  const val = finiteOrNull(v.value);
  if (code === 'SNWD') {
    row.snowDepthIn = val !== null ? Math.max(0, val) : null;
  } else if (code === 'WTEQ') {
    row.sweIn = val !== null ? Math.max(0, val) : null;
    const med = finiteOrNull(v.median);
    if (med !== null) row.sweMedianIn = Math.max(0, med);
  } else if (code === 'TOBS') {
    row.tempF = val;
  }
}

function ingestElementValues(
  code: string,
  values: RawDataValue[],
  byDate: Map<string, SnotelDailyPoint>,
): void {
  for (const v of values) {
    const date = strOrNull(v.date);
    if (!date) continue;
    applyElementRowValue(code, getOrCreateDailyRow(byDate, date), v);
  }
}

function findLatestValue(
  history: SnotelDailyPoint[],
  pick: (row: SnotelDailyPoint) => number | null,
): { idx: number; val: number } | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const val = pick(history[i]);
    if (val !== null) return { idx: i, val };
  }
  return null;
}

function computeLookbackDelta(
  history: SnotelDailyPoint[],
  latestIdx: number,
  latestVal: number,
  daysBack: number,
  pick: (row: SnotelDailyPoint) => number | null,
): number | null {
  const targetIdx = latestIdx - daysBack;
  if (targetIdx < 0) return null;
  const prev = pick(history[targetIdx]);
  if (prev === null) return null;
  return Math.round((latestVal - prev) * 10) / 10;
}

function extractMedianPeak(series: RawElementSeries): {
  month: number | null;
  day: number | null;
  value: number | null;
} | null {
  const mp = series.timingCentralTendencies?.medianPeak;
  if (!mp) return null;
  return {
    month: finiteOrNull(mp.month),
    day: finiteOrNull(mp.day),
    value: finiteOrNull(mp.value),
  };
}

function computeSwePctMedian(sweIn: number | null, sweMedianIn: number | null): number | null {
  if (sweIn === null || sweMedianIn === null || sweMedianIn < 0.2) return null;
  return Math.round((sweIn / sweMedianIn) * 100);
}

function summarizeDailyHistory(dailyHistory: SnotelDailyPoint[]) {
  const latestDepth = findLatestValue(dailyHistory, (r) => r.snowDepthIn);
  const latestSwe = findLatestValue(dailyHistory, (r) => r.sweIn);
  const latestMed = findLatestValue(dailyHistory, (r) => r.sweMedianIn);
  const latestTemp = findLatestValue(dailyHistory, (r) => r.tempF);
  const sweIn = latestSwe?.val ?? null;
  const sweMedianIn = latestMed?.val ?? null;

  return {
    observedAt: dailyHistory.length > 0 ? dailyHistory[dailyHistory.length - 1].date : null,
    snowDepthIn: latestDepth?.val ?? null,
    snowDepth24hDeltaIn: latestDepth
      ? computeLookbackDelta(
          dailyHistory,
          latestDepth.idx,
          latestDepth.val,
          1,
          (r) => r.snowDepthIn,
        )
      : null,
    snowDepth72hDeltaIn: latestDepth
      ? computeLookbackDelta(
          dailyHistory,
          latestDepth.idx,
          latestDepth.val,
          3,
          (r) => r.snowDepthIn,
        )
      : null,
    sweIn,
    swe24hDeltaIn: latestSwe
      ? computeLookbackDelta(dailyHistory, latestSwe.idx, latestSwe.val, 1, (r) => r.sweIn)
      : null,
    sweMedianIn,
    swePctMedian: computeSwePctMedian(sweIn, sweMedianIn),
    tempF: latestTemp?.val ?? null,
  };
}

export function parseSnotelDailyItem(
  meta: SnotelStationMeta,
  item: RawStationDataItem,
): SnotelObservation {
  const byDate = new Map<string, SnotelDailyPoint>();
  let peak: { month: number | null; day: number | null; value: number | null } | null = null;

  for (const series of item.data ?? []) {
    const code = strOrNull(series.stationElement?.elementCode);
    if (!code) continue;
    if (code === 'WTEQ') {
      peak = extractMedianPeak(series) ?? peak;
    }
    if (Array.isArray(series.values)) {
      ingestElementValues(code, series.values, byDate);
    }
  }

  const dailyHistory = Array.from(byDate.values()).toSorted((a, b) => a.date.localeCompare(b.date));
  const summary = summarizeDailyHistory(dailyHistory);

  return {
    ...meta,
    ...summary,
    medianPeakMonth: peak?.month ?? null,
    medianPeakDay: peak?.day ?? null,
    medianPeakSweIn: peak?.value ?? null,
    dailyHistory,
  };
}

function findLastFiniteHourly(values: RawDataValue[] | undefined): {
  date: string | null;
  value: number;
} | null {
  if (!Array.isArray(values)) return null;
  for (let i = values.length - 1; i >= 0; i--) {
    const val = finiteOrNull(values[i].value);
    if (val !== null) {
      return { date: strOrNull(values[i].date), value: val };
    }
  }
  return null;
}

export function mergeSnotelHourlyItem(
  base: SnotelObservation,
  hourlyItem: RawStationDataItem | undefined,
): SnotelObservation {
  if (!hourlyItem?.data?.length) return base;
  let nextDepth = base.snowDepthIn;
  let nextSwe = base.sweIn;
  let nextTemp = base.tempF;
  let observedAt = base.observedAt;

  for (const series of hourlyItem.data) {
    const code = strOrNull(series.stationElement?.elementCode);
    const last = findLastFiniteHourly(series.values);
    if (!code || !last) continue;
    if (code === 'SNWD') nextDepth = Math.max(0, last.value);
    else if (code === 'WTEQ') nextSwe = Math.max(0, last.value);
    else if (code === 'TOBS') nextTemp = last.value;
    if (last.date) observedAt = last.date;
  }

  const swePctMedian =
    nextSwe !== null && base.sweMedianIn !== null && base.sweMedianIn >= 0.2
      ? Math.round((nextSwe / base.sweMedianIn) * 100)
      : base.swePctMedian;

  return {
    ...base,
    observedAt,
    snowDepthIn: nextDepth,
    sweIn: nextSwe,
    swePctMedian,
    tempF: nextTemp,
  };
}

async function fetchAwdbJson(pathAndQuery: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetchWithTimeout(
    `${AWDB_BASE}${pathAndQuery}`,
    { headers: { Accept: 'application/json' }, signal },
    12_000,
  );
  if (!res.ok) return null;
  return res.json();
}

export async function fetchSnotelStations(signal?: AbortSignal): Promise<SnotelStationMeta[]> {
  if (catalogCache && Date.now() - catalogCache.fetchedAtMs < CATALOG_TTL_MS) {
    return catalogCache.stations;
  }
  if (catalogInFlight) return catalogInFlight;

  const job = (async () => {
    try {
      const json = await fetchAwdbJson(
        '/stations?stationTriplets=*:*:SNTL&activeOnly=true&returnForecastPointMetadata=false&returnReservoirMetadata=false&returnStationElements=false',
        signal,
      );
      const stations = parseSnotelStationCatalog(json);
      if (stations.length > 0) {
        catalogCache = { stations, fetchedAtMs: Date.now() };
      }
      return stations.length > 0 ? stations : (catalogCache?.stations ?? []);
    } catch {
      return catalogCache?.stations ?? [];
    }
  })();

  catalogInFlight = job;
  try {
    return await job;
  } finally {
    if (catalogInFlight === job) catalogInFlight = null;
  }
}

/** Spatially thin viewport stations while favoring high-elevation alpine snowpack sensors. */
export function selectViewportSnotelStations(
  stations: SnotelStationMeta[],
  vp: SnotelViewportBBox,
  zoom: number,
): SnotelStationMeta[] {
  const padLat = Math.max(0.25, (vp.north - vp.south) * 0.08);
  const padLon = Math.max(0.25, (vp.east - vp.west) * 0.08);
  const inView = stations.filter(
    (s) =>
      s.lat >= vp.south - padLat &&
      s.lat <= vp.north + padLat &&
      s.lon >= vp.west - padLon &&
      s.lon <= vp.east + padLon,
  );
  const limit = zoom >= 8 ? 36 : zoom >= 6.5 ? 24 : 18;
  if (inView.length <= limit) return inView;

  // Spatial grid binning keeping highest elevation sensor per cell so every range stays represented
  const cols = zoom >= 8 ? 6 : 5;
  const rows = zoom >= 8 ? 6 : 4;
  const latSpan = Math.max(0.1, vp.north - vp.south);
  const lonSpan = Math.max(0.1, vp.east - vp.west);
  const bestByCell = new Map<string, SnotelStationMeta>();

  for (const s of inView) {
    const r = Math.min(rows - 1, Math.max(0, Math.floor(((s.lat - vp.south) / latSpan) * rows)));
    const c = Math.min(cols - 1, Math.max(0, Math.floor(((s.lon - vp.west) / lonSpan) * cols)));
    const key = `${r}:${c}`;
    const existing = bestByCell.get(key);
    if (!existing || s.elevationFt > existing.elevationFt) {
      bestByCell.set(key, s);
    }
  }

  return Array.from(bestByCell.values())
    .toSorted((a, b) => b.elevationFt - a.elevationFt)
    .slice(0, limit);
}

function partitionCachedStations(chosen: SnotelStationMeta[], nowMs: number) {
  const byTriplet = new Map<string, SnotelStationMeta>();
  const missing: string[] = [];
  const cached: SnotelObservation[] = [];

  for (const st of chosen) {
    byTriplet.set(st.triplet, st);
    const hit = obsCache.get(st.triplet);
    if (hit && nowMs - hit.fetchedAtMs < OBS_TTL_MS) {
      cached.push(hit.obs);
    } else {
      missing.push(st.triplet);
    }
  }
  return { byTriplet, missing, cached };
}

async function fetchAndCacheSnotelBatch(
  batch: string[],
  byTriplet: Map<string, SnotelStationMeta>,
  signal?: AbortSignal,
): Promise<SnotelObservation[]> {
  const out: SnotelObservation[] = [];
  try {
    const tripletsParam = encodeURIComponent(batch.join(','));
    const json = await fetchAwdbJson(
      `/data?stationTriplets=${tripletsParam}&elements=SNWD,WTEQ,TOBS&duration=DAILY&beginDate=-7&endDate=0&centralTendencyType=MEDIAN&returnFlags=false`,
      signal,
    );
    if (!Array.isArray(json)) return out;
    const fetchedAtMs = Date.now();
    for (const item of json as RawStationDataItem[]) {
      const triplet = strOrNull(item.stationTriplet);
      const meta = triplet ? byTriplet.get(triplet) : undefined;
      if (!meta) continue;
      const obs = parseSnotelDailyItem(meta, item);
      obsCache.set(meta.triplet, { obs, fetchedAtMs });
      out.push(obs);
    }
  } catch {
    // Gracefully return empty batch on transient upstream error
  }
  return out;
}

export async function fetchViewportSnotel(
  vp: SnotelViewportBBox,
  zoom: number,
  signal?: AbortSignal,
): Promise<SnotelObservation[]> {
  const allStations = await fetchSnotelStations(signal);
  if (signal?.aborted || allStations.length === 0) return [];

  const chosen = selectViewportSnotelStations(allStations, vp, zoom);
  if (chosen.length === 0) return [];

  const { byTriplet, missing, cached } = partitionCachedStations(chosen, Date.now());
  const batch = missing.slice(0, MAX_BATCH_TRIPLETS);
  if (batch.length === 0) return cached;

  const fresh = await fetchAndCacheSnotelBatch(batch, byTriplet, signal);
  return [...cached, ...fresh];
}

export async function fetchSnotelStationDetail(
  meta: SnotelStationMeta,
  signal?: AbortSignal,
): Promise<SnotelObservation | null> {
  const cached = detailCache.get(meta.triplet);
  if (cached && Date.now() - cached.fetchedAtMs < DETAIL_TTL_MS) {
    return cached.obs;
  }

  const encoded = encodeURIComponent(meta.triplet);
  try {
    const [dailyJson, hourlyJson] = await Promise.all([
      fetchAwdbJson(
        `/data?stationTriplets=${encoded}&elements=SNWD,WTEQ,TOBS&duration=DAILY&beginDate=-7&endDate=0&centralTendencyType=MEDIAN&returnFlags=false`,
        signal,
      ),
      fetchAwdbJson(
        `/data?stationTriplets=${encoded}&elements=SNWD,WTEQ,TOBS&duration=HOURLY&beginDate=-24&endDate=0&returnFlags=false`,
        signal,
      ).catch(() => null),
    ]);
    if (signal?.aborted) return null;
    const dailyItem = Array.isArray(dailyJson) ? (dailyJson[0] as RawStationDataItem) : undefined;
    if (!dailyItem) return null;

    const base = parseSnotelDailyItem(meta, dailyItem);
    const hourlyItem = Array.isArray(hourlyJson)
      ? (hourlyJson[0] as RawStationDataItem)
      : undefined;
    const merged = mergeSnotelHourlyItem(base, hourlyItem);
    const now = Date.now();
    detailCache.set(meta.triplet, { obs: merged, fetchedAtMs: now });
    obsCache.set(meta.triplet, { obs: merged, fetchedAtMs: now });
    return merged;
  } catch {
    return obsCache.get(meta.triplet)?.obs ?? null;
  }
}

export function findNearestSnotelStation(
  lat: number,
  lon: number,
  stations: SnotelStationMeta[],
  maxKm = 45,
): { station: SnotelStationMeta; distanceKm: number } | null {
  let best: SnotelStationMeta | null = null;
  let bestDist = maxKm;
  for (const st of stations) {
    const d = haversineKm(lat, lon, st.lat, st.lon);
    if (d <= bestDist) {
      bestDist = d;
      best = st;
    }
  }
  return best ? { station: best, distanceKm: bestDist } : null;
}

export async function fetchNearestSnotelObservation(
  lat: number,
  lon: number,
  maxKm = 45,
  signal?: AbortSignal,
): Promise<{ obs: SnotelObservation; distanceKm: number } | null> {
  if (!isInSnotelCoverage(lat, lon)) return null;
  const stations = await fetchSnotelStations(signal);
  if (signal?.aborted || stations.length === 0) return null;
  const nearest = findNearestSnotelStation(lat, lon, stations, maxKm);
  if (!nearest) return null;
  const obs = await fetchSnotelStationDetail(nearest.station, signal);
  if (!obs || signal?.aborted) return null;
  return { obs, distanceKm: nearest.distanceKm };
}

export function buildSnotelGeoJson(
  observations: SnotelObservation[],
  units: UnitPreferences,
): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const obs of observations) {
    const depthStr = formatSnotelDepth(obs.snowDepthIn, units);
    const pctStr = obs.swePctMedian != null ? `\n${obs.swePctMedian}%` : '';
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [obs.lon, obs.lat] },
      properties: {
        id: obs.triplet,
        name: obs.name,
        color: snotelPctMedianColor(obs.swePctMedian, obs.snowDepthIn),
        label: `${depthStr}${pctStr}`,
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

export function formatSnotelHoverLabel(obs: SnotelObservation, units: UnitPreferences): string {
  const parts = [`SNOTEL ${obs.name} (${formatSnotelElevation(obs.elevationFt, units)})`];
  if (obs.snowDepthIn != null) {
    parts.push(`Depth ${formatSnotelDepth(obs.snowDepthIn, units)}`);
  }
  if (obs.swePctMedian != null) {
    parts.push(`${obs.swePctMedian}% med`);
  } else if (obs.sweIn != null) {
    parts.push(`SWE ${formatSnotelSwe(obs.sweIn, units)}`);
  }
  return parts.join(' · ');
}
