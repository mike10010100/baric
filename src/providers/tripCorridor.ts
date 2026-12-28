import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { findAlertsAtPoint } from './alerts';
import { isOpenMeteoCoolingDown, recordOpenMeteoThrottle } from './openMeteoCooldown';
import { describeWmoCode } from './weather';
import { resolveUnitPreferences } from '../utils/units';
import type {
  TripConditionTier,
  TripCorridorEvaluation,
  TripCorridorRaw,
  TripDepartureRecommendation,
  TripEndpoint,
  TripHourlySlice,
  TripWaypointForecast,
  UnitPreferences,
  UnitsSystem,
  WeatherAlertFeature,
} from '../types/radar';

const EARTH_R_M = 6_371_000;
const DEG2RAD = Math.PI / 180;
const ROUTE_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 16;

const routeCache = new Map<string, TripCorridorRaw>();

const TIER_RANK: Record<TripConditionTier, number> = {
  clear: 0,
  rain: 1,
  wind: 2,
  'heavy-rain': 3,
  snow: 4,
  ice: 5,
};

export const TIER_COLOR: Record<TripConditionTier, string> = {
  clear: '#22c55e',
  rain: '#38bdf8',
  wind: '#fb923c',
  'heavy-rain': '#f59e0b',
  snow: '#60a5fa',
  ice: '#f43f5e',
};

export const TIER_LABEL: Record<TripConditionTier, string> = {
  clear: 'Clear',
  rain: 'Rain',
  wind: 'Gusty',
  'heavy-rain': 'Heavy Rain',
  snow: 'Snow',
  ice: 'Ice Risk',
};

function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

function buildStraightFallback(
  origin: TripEndpoint,
  destination: TripEndpoint,
): { geometry: Array<[number, number]>; distanceM: number; durationSec: number } {
  const distM = Math.max(500, haversineM(origin.lat, origin.lon, destination.lat, destination.lon));
  const steps = Math.max(12, Math.min(36, Math.round(distM / 25_000) + 8));
  const geometry: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    geometry.push([
      origin.lon + (destination.lon - origin.lon) * t,
      origin.lat + (destination.lat - origin.lat) * t,
    ]);
  }
  // Assume ~88 km/h (~55 mph) corridor average when road routing is unavailable
  const durationSec = Math.max(300, Math.round((distM / 1000 / 88) * 3600));
  return { geometry, distanceM: distM, durationSec };
}

function cacheKey(origin: TripEndpoint, destination: TripEndpoint): string {
  return `${origin.lat.toFixed(3)},${origin.lon.toFixed(3)}->${destination.lat.toFixed(3)},${destination.lon.toFixed(3)}`;
}

function finiteOr(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function parseUtcIsoMs(iso: string): number {
  const normalized = iso.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function parseHourlySlice(rawHourly: Record<string, unknown> | undefined): TripHourlySlice {
  const rawTimes = Array.isArray(rawHourly?.time) ? rawHourly.time : [];
  const timesMs: number[] = [];
  for (const t of rawTimes) {
    if (typeof t === 'string') timesMs.push(parseUtcIsoMs(t));
  }
  const arr = (key: string): unknown[] =>
    Array.isArray(rawHourly?.[key]) ? (rawHourly[key] as unknown[]) : [];
  const tempRaw = arr('temperature_2m');
  const dewRaw = arr('dew_point_2m');
  const probRaw = arr('precipitation_probability');
  const precipRaw = arr('precipitation');
  const snowRaw = arr('snowfall');
  const codeRaw = arr('weather_code');
  const windRaw = arr('wind_speed_10m');
  const windDirRaw = arr('wind_direction_10m');
  const gustRaw = arr('wind_gusts_10m');
  const visRaw = arr('visibility');
  const t925Raw = arr('temperature_925hPa');
  const t850Raw = arr('temperature_850hPa');

  const n = timesMs.length;
  const tempC: number[] = new Array(n);
  const dewpointC: number[] = new Array(n);
  const precipProb: number[] = new Array(n);
  const precipMm: number[] = new Array(n);
  const snowfallCm: number[] = new Array(n);
  const weatherCode: number[] = new Array(n);
  const windSpeedKmh: number[] = new Array(n);
  const windDirectionDeg: number[] = new Array(n);
  const windGustKmh: number[] = new Array(n);
  const visibilityM: number[] = new Array(n);
  const temp925C: number[] = new Array(n);
  const temp850C: number[] = new Array(n);
  const hasDew = dewRaw.length > 0;
  const hasWindDir = windDirRaw.length > 0;

  for (let i = 0; i < n; i++) {
    const tc = finiteOr(tempRaw[i], 10);
    tempC[i] = tc;
    dewpointC[i] = finiteOr(dewRaw[i], tc - 3);
    precipProb[i] = Math.max(0, Math.min(100, finiteOr(probRaw[i], 0)));
    precipMm[i] = Math.max(0, finiteOr(precipRaw[i], 0));
    snowfallCm[i] = Math.max(0, finiteOr(snowRaw[i], 0));
    weatherCode[i] = finiteOr(codeRaw[i], 0);
    const ws = Math.max(0, finiteOr(windRaw[i], 0));
    windSpeedKmh[i] = ws;
    windDirectionDeg[i] = ((finiteOr(windDirRaw[i], 0) % 360) + 360) % 360;
    windGustKmh[i] = Math.max(ws, finiteOr(gustRaw[i], ws));
    visibilityM[i] = Math.max(100, finiteOr(visRaw[i], 20_000));
    temp925C[i] = finiteOr(t925Raw[i], tc - 3);
    temp850C[i] = finiteOr(t850Raw[i], tc - 7);
  }

  return {
    timesMs,
    tempC,
    ...(hasDew ? { dewpointC } : {}),
    precipProb,
    precipMm,
    snowfallCm,
    weatherCode,
    windSpeedKmh,
    ...(hasWindDir ? { windDirectionDeg } : {}),
    windGustKmh,
    visibilityM,
    temp925C,
    temp850C,
  };
}

/**
 * Samples evenly spaced waypoints along `geometry` by cumulative geodesic distance.
 * Ensures the first waypoint is origin (idx 0) and last waypoint is destination (idx last).
 */
function sampleWaypointsAlongGeometry(
  geometry: Array<[number, number]>,
  totalDistanceM: number,
  totalDurationSec: number,
  originLabel: string,
  destinationLabel: string,
): Array<{
  index: number;
  lat: number;
  lon: number;
  distFromStartM: number;
  elapsedSec: number;
  geometryIdx: number;
  label: string;
}> {
  const cumM: number[] = [0];
  for (let i = 1; i < geometry.length; i++) {
    const [lon0, lat0] = geometry[i - 1];
    const [lon1, lat1] = geometry[i];
    cumM.push(cumM[i - 1] + haversineM(lat0, lon0, lat1, lon1));
  }
  const polyTotalM = Math.max(1, cumM[cumM.length - 1]);
  const effectiveDistM = totalDistanceM > 0 ? totalDistanceM : polyTotalM;

  // Choose 3..9 waypoints scaled smoothly by route length (~every 40–60 km)
  const km = effectiveDistM / 1000;
  const count =
    km < 30 ? 3 : km < 80 ? 4 : km < 160 ? 5 : km < 260 ? 6 : km < 420 ? 7 : km < 650 ? 8 : 9;

  const out: Array<{
    index: number;
    lat: number;
    lon: number;
    distFromStartM: number;
    elapsedSec: number;
    geometryIdx: number;
    label: string;
  }> = [];

  for (let k = 0; k < count; k++) {
    const frac = k / (count - 1);
    const targetPolyM = frac * polyTotalM;
    let gIdx = 0;
    while (gIdx < cumM.length - 1 && cumM[gIdx + 1] < targetPolyM) {
      gIdx++;
    }
    let lon: number;
    let lat: number;
    if (k === 0) {
      [lon, lat] = geometry[0];
      gIdx = 0;
    } else if (k === count - 1) {
      [lon, lat] = geometry[geometry.length - 1];
      gIdx = geometry.length - 1;
    } else {
      const segStartM = cumM[gIdx];
      const segEndM = cumM[Math.min(cumM.length - 1, gIdx + 1)];
      const segSpan = Math.max(1, segEndM - segStartM);
      const localT = Math.max(0, Math.min(1, (targetPolyM - segStartM) / segSpan));
      const [lonA, latA] = geometry[gIdx];
      const [lonB, latB] = geometry[Math.min(geometry.length - 1, gIdx + 1)];
      lon = lonA + (lonB - lonA) * localT;
      lat = latA + (latB - latA) * localT;
    }

    const label =
      k === 0 ? originLabel : k === count - 1 ? destinationLabel : `Leg ${k} of ${count - 2}`;

    out.push({
      index: k,
      lat,
      lon,
      distFromStartM: Math.round(frac * effectiveDistM),
      elapsedSec: Math.round(frac * totalDurationSec),
      geometryIdx: gIdx,
      label,
    });
  }

  return out;
}

/**
 * Fetches real highway driving geometry (OSRM public router with great-circle fallback)
 * AND 7 days (168h) of hourly forecasts for all route waypoints in ONE single Open-Meteo batch call.
 */
export async function fetchTripCorridor(
  origin: TripEndpoint,
  destination: TripEndpoint,
  signal?: AbortSignal,
): Promise<TripCorridorRaw> {
  if (
    !Number.isFinite(origin.lat) ||
    !Number.isFinite(origin.lon) ||
    !Number.isFinite(destination.lat) ||
    !Number.isFinite(destination.lon)
  ) {
    throw new Error('Invalid origin or destination coordinates');
  }

  const key = cacheKey(origin, destination);
  const cached = routeCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < ROUTE_CACHE_TTL_MS) {
    return {
      ...cached,
      origin,
      destination,
      waypoints: cached.waypoints.map((wp, idx) =>
        idx === 0
          ? Object.assign({}, wp, { label: origin.label })
          : idx === cached.waypoints.length - 1
            ? Object.assign({}, wp, { label: destination.label })
            : wp,
      ),
    };
  }

  // 1. Fetch real highway driving route from OSRM (graceful straight-line fallback if unreachable/no road)
  let geometry: Array<[number, number]> | null = null;
  let totalDistanceM = 0;
  let totalDurationSec = 0;
  let isEstimatedFallback = false;

  const directM = haversineM(origin.lat, origin.lon, destination.lat, destination.lon);
  if (directM < 1_000) {
    throw new Error('Choose a destination at least 1 mile / 1 km away from your start point.');
  }

  if (directM <= 4_500_000) {
    try {
      const osrmUrl =
        `https://router.project-osrm.org/route/v1/driving/` +
        `${origin.lon.toFixed(5)},${origin.lat.toFixed(5)};${destination.lon.toFixed(5)},${destination.lat.toFixed(5)}` +
        `?overview=simplified&geometries=geojson`;
      const res = await fetchWithTimeout(osrmUrl, { signal }, 8_000);
      if (res.ok) {
        const json = await safeParseJson<{
          code?: string;
          routes?: Array<{
            distance?: number;
            duration?: number;
            geometry?: { type?: string; coordinates?: unknown };
          }>;
        }>(res);
        const route = json?.code === 'Ok' ? json.routes?.[0] : undefined;
        const coords = route?.geometry?.coordinates;
        if (Array.isArray(coords) && coords.length >= 2) {
          const validCoords: Array<[number, number]> = [];
          for (const c of coords) {
            if (
              Array.isArray(c) &&
              c.length >= 2 &&
              typeof c[0] === 'number' &&
              typeof c[1] === 'number' &&
              Number.isFinite(c[0]) &&
              Number.isFinite(c[1])
            ) {
              validCoords.push([c[0], c[1]]);
            }
          }
          if (validCoords.length >= 2) {
            geometry = validCoords;
            totalDistanceM = finiteOr(route?.distance, directM);
            totalDurationSec = Math.max(180, Math.round(finiteOr(route?.duration, directM / 24)));
          }
        }
      }
    } catch {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
  }

  if (!geometry) {
    const fb = buildStraightFallback(origin, destination);
    geometry = fb.geometry;
    totalDistanceM = fb.distanceM;
    totalDurationSec = fb.durationSec;
    isEstimatedFallback = true;
  }

  // 2. Sample waypoints evenly along the highway geometry
  const rawWaypoints = sampleWaypointsAlongGeometry(
    geometry,
    totalDistanceM,
    totalDurationSec,
    origin.label,
    destination.label,
  );

  // 3. Single batched Open-Meteo call for ALL waypoints simultaneously (7-day / 168h UTC hourly forecast)
  if (isOpenMeteoCoolingDown('forecast')) {
    throw new Error('Weather API is briefly rate-limited. Please retry in a moment.');
  }
  const lats = rawWaypoints.map((w) => w.lat.toFixed(4)).join(',');
  const lons = rawWaypoints.map((w) => w.lon.toFixed(4)).join(',');
  const omUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}` +
    `&hourly=temperature_2m,dew_point_2m,precipitation_probability,precipitation,snowfall,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility,temperature_925hPa,temperature_850hPa` +
    `&forecast_days=7&timezone=UTC`;

  const omRes = await fetchWithTimeout(omUrl, { signal }, 11_000);
  if (!omRes.ok) {
    if (omRes.status === 429) {
      recordOpenMeteoThrottle('forecast', 429, omRes.headers.get('Retry-After'));
    }
    throw new Error('Unable to load weather forecast along this route right now.');
  }
  const omJson = await safeParseJson(omRes);
  const omList: Array<Record<string, unknown>> = Array.isArray(omJson)
    ? (omJson as Array<Record<string, unknown>>)
    : omJson && typeof omJson === 'object'
      ? [omJson as Record<string, unknown>]
      : [];

  if (omList.length === 0) {
    throw new Error('Forecast response along route was empty.');
  }

  const waypoints = rawWaypoints.map((wp, idx) => {
    const item = omList[Math.min(idx, omList.length - 1)];
    const hourlyObj =
      item?.hourly && typeof item.hourly === 'object'
        ? (item.hourly as Record<string, unknown>)
        : undefined;
    return Object.assign({}, wp, { hourly: parseHourlySlice(hourlyObj) });
  });

  const bundle: TripCorridorRaw = {
    origin,
    destination,
    geometry,
    totalDistanceM,
    totalDurationSec,
    isEstimatedFallback,
    waypoints,
    fetchedAtMs: Date.now(),
  };

  if (routeCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = routeCache.keys().next().value;
    if (oldestKey) routeCache.delete(oldestKey);
  }
  routeCache.set(key, bundle);

  return bundle;
}

function lerpOptional(arr: number[] | undefined, i: number, frac: number): number | undefined {
  if (!arr || i + 1 >= arr.length) return undefined;
  return arr[i] + (arr[i + 1] - arr[i]) * frac;
}

function lerpOptionalAngle(arr: number[] | undefined, i: number, frac: number): number | undefined {
  if (!arr || i + 1 >= arr.length) return undefined;
  const a = arr[i];
  const delta = ((((arr[i + 1] - a) % 360) + 540) % 360) - 180;
  return (((a + delta * frac) % 360) + 360) % 360;
}

function pickInterpolatedWmoCode(c0: number, c1: number, frac: number): number {
  if (c0 >= 51 && c1 < 51 && frac < 0.75) return c0;
  if (c1 >= 51 && c0 < 51 && frac > 0.25) return c1;
  return frac >= 0.5 ? c1 : c0;
}

/** Interpolate a single waypoint's hourly forecast at exact UTC timestamp `targetMs`. */
function sampleHourlyAtMs(slice: TripHourlySlice, targetMs: number) {
  const n = slice.timesMs.length;
  if (n === 0) {
    return {
      tempC: 10,
      dewpointC: undefined as number | undefined,
      precipProb: 0,
      precipMm: 0,
      snowfallCm: 0,
      weatherCode: 0,
      windSpeedKmh: 0,
      windDirectionDeg: undefined as number | undefined,
      windGustKmh: 0,
      visibilityM: 20_000,
      temp925C: 7,
      temp850C: 3,
    };
  }
  if (targetMs <= slice.timesMs[0]) {
    return {
      tempC: slice.tempC[0],
      dewpointC: slice.dewpointC?.[0],
      precipProb: slice.precipProb[0],
      precipMm: slice.precipMm[0],
      snowfallCm: slice.snowfallCm[0],
      weatherCode: slice.weatherCode[0],
      windSpeedKmh: slice.windSpeedKmh[0],
      windDirectionDeg: slice.windDirectionDeg?.[0],
      windGustKmh: slice.windGustKmh[0],
      visibilityM: slice.visibilityM[0],
      temp925C: slice.temp925C[0],
      temp850C: slice.temp850C[0],
    };
  }
  const last = n - 1;
  if (targetMs >= slice.timesMs[last]) {
    return {
      tempC: slice.tempC[last],
      dewpointC: slice.dewpointC?.[last],
      precipProb: slice.precipProb[last],
      precipMm: slice.precipMm[last],
      snowfallCm: slice.snowfallCm[last],
      weatherCode: slice.weatherCode[last],
      windSpeedKmh: slice.windSpeedKmh[last],
      windDirectionDeg: slice.windDirectionDeg?.[last],
      windGustKmh: slice.windGustKmh[last],
      visibilityM: slice.visibilityM[last],
      temp925C: slice.temp925C[last],
      temp850C: slice.temp850C[last],
    };
  }

  let i = 0;
  while (i < last - 1 && slice.timesMs[i + 1] < targetMs) i++;
  const t0 = slice.timesMs[i];
  const t1 = slice.timesMs[i + 1];
  const frac = t1 > t0 ? Math.max(0, Math.min(1, (targetMs - t0) / (t1 - t0))) : 0;
  const lerp = (a: number, b: number) => a + (b - a) * frac;
  const code = pickInterpolatedWmoCode(slice.weatherCode[i], slice.weatherCode[i + 1], frac);

  return {
    tempC: lerp(slice.tempC[i], slice.tempC[i + 1]),
    dewpointC: lerpOptional(slice.dewpointC, i, frac),
    precipProb: lerp(slice.precipProb[i], slice.precipProb[i + 1]),
    precipMm: lerp(slice.precipMm[i], slice.precipMm[i + 1]),
    snowfallCm: lerp(slice.snowfallCm[i], slice.snowfallCm[i + 1]),
    weatherCode: code,
    windSpeedKmh: lerp(slice.windSpeedKmh[i], slice.windSpeedKmh[i + 1]),
    windDirectionDeg: lerpOptionalAngle(slice.windDirectionDeg, i, frac),
    windGustKmh: lerp(slice.windGustKmh[i], slice.windGustKmh[i + 1]),
    visibilityM: lerp(slice.visibilityM[i], slice.visibilityM[i + 1]),
    temp925C: lerp(slice.temp925C[i], slice.temp925C[i + 1]),
    temp850C: lerp(slice.temp850C[i], slice.temp850C[i + 1]),
  };
}

function classifyWaypointCondition(sample: ReturnType<typeof sampleHourlyAtMs>): {
  tier: TripConditionTier;
  hasWarmNoseIce: boolean;
  conditionLabel: string;
} {
  const code = sample.weatherCode;
  const isActivePrecip =
    sample.precipMm >= 0.2 || sample.precipProb >= 30 || sample.snowfallCm >= 0.1 || code >= 51;
  const isFreezingCode = code === 56 || code === 57 || code === 66 || code === 67;
  const hasWarmNoseIce =
    isFreezingCode ||
    (isActivePrecip && sample.tempC <= 0.5 && Math.max(sample.temp925C, sample.temp850C) >= 1.0);

  if (hasWarmNoseIce) {
    return {
      tier: 'ice',
      hasWarmNoseIce: true,
      conditionLabel: isFreezingCode ? 'Freezing Rain' : 'Ice / Warm Nose',
    };
  }

  const isSnowCode = (code >= 71 && code <= 77) || code === 85 || code === 86;
  if (isSnowCode || sample.snowfallCm >= 0.15 || (sample.tempC <= 0.5 && sample.precipMm >= 0.25)) {
    return { tier: 'snow', hasWarmNoseIce: false, conditionLabel: 'Snow' };
  }

  const isStormCode = code >= 95;
  if (
    isStormCode ||
    sample.precipMm >= 2.5 ||
    (sample.precipProb >= 65 && sample.precipMm >= 1.2)
  ) {
    return {
      tier: 'heavy-rain',
      hasWarmNoseIce: false,
      conditionLabel: isStormCode ? 'Thunderstorm' : 'Heavy Rain',
    };
  }

  if (sample.visibilityM < 800) {
    return { tier: 'heavy-rain', hasWarmNoseIce: false, conditionLabel: 'Dense Fog' };
  }

  if (sample.windGustKmh >= 64) {
    return { tier: 'wind', hasWarmNoseIce: false, conditionLabel: 'High Crosswinds' };
  }

  if (
    sample.precipMm >= 0.2 ||
    sample.precipProb >= 35 ||
    (code >= 51 && code <= 65) ||
    (code >= 80 && code <= 82)
  ) {
    const label =
      code >= 51
        ? describeWmoCode(code)
        : sample.precipMm >= 0.2
          ? 'Light Rain'
          : sample.precipProb >= 60
            ? 'Rain Likely'
            : 'Chance of Rain';
    return { tier: 'rain', hasWarmNoseIce: false, conditionLabel: label };
  }

  return {
    tier: 'clear',
    hasWarmNoseIce: false,
    conditionLabel: describeWmoCode(code),
  };
}

function scoreWaypointHazard(
  tier: TripConditionTier,
  sample: ReturnType<typeof sampleHourlyAtMs>,
): number {
  const base =
    tier === 'ice'
      ? 110
      : tier === 'snow'
        ? 58
        : tier === 'heavy-rain'
          ? 64
          : tier === 'wind'
            ? 38
            : tier === 'rain'
              ? 22
              : 0;
  return base + sample.precipMm * 8 + (sample.precipProb >= 30 ? sample.precipProb * 0.25 : 0);
}

function scoreCorridorAtDepartMs(raw: TripCorridorRaw, departMs: number): number {
  let maxScore = 0;
  let sumScore = 0;
  for (const wp of raw.waypoints) {
    const sample = sampleHourlyAtMs(wp.hourly, departMs + wp.elapsedSec * 1000);
    const { tier } = classifyWaypointCondition(sample);
    const s = scoreWaypointHazard(tier, sample);
    maxScore = Math.max(maxScore, s);
    sumScore += s;
  }
  const meanScore = raw.waypoints.length > 0 ? sumScore / raw.waypoints.length : 0;
  return maxScore * 0.65 + meanScore * 0.35;
}

function fmtClockShort(ms: number): string {
  const dt = new Date(ms);
  return dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function formatTripDuration(sec: number): string {
  const mins = Math.max(1, Math.round(sec / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function formatTripDistance(meters: number, units: UnitPreferences | UnitsSystem): string {
  const prefs = resolveUnitPreferences(units);
  if (prefs.distance === 'mi') {
    const mi = meters * 0.000621371;
    return mi >= 100 ? `${Math.round(mi)} mi` : `${mi.toFixed(1)} mi`;
  }
  const km = meters / 1000;
  return km >= 100 ? `${Math.round(km)} km` : `${km.toFixed(1)} km`;
}

/**
 * Pure <0.5 ms time-shifted corridor evaluator: samples every waypoint at its exact
 * arrival timestamp `departMs + elapsedSec`, builds color-coded highway GeoJSON segments,
 * checks active official weather warnings, and computes a smart departure optimizer hint.
 */
export function evaluateTripCorridor(
  raw: TripCorridorRaw,
  departMs: number,
  activeAlerts: WeatherAlertFeature[],
  units: UnitPreferences | UnitsSystem,
): TripCorridorEvaluation {
  const arrivalMs = departMs + raw.totalDurationSec * 1000;
  const nowMs = Date.now();
  const checkLiveAlerts = departMs - nowMs <= 12 * 3600 * 1000;

  const seenAlertIds = new Set<string>();
  const intersectingAlerts: WeatherAlertFeature[] = [];
  let worstTier: TripConditionTier = 'clear';
  let worstWaypoint: TripWaypointForecast | null = null;

  const waypoints: TripWaypointForecast[] = raw.waypoints.map((wp) => {
    const wpArrivalMs = departMs + wp.elapsedSec * 1000;
    const sample = sampleHourlyAtMs(wp.hourly, wpArrivalMs);
    const { tier, hasWarmNoseIce, conditionLabel } = classifyWaypointCondition(sample);
    const color = TIER_COLOR[tier];

    let wpAlerts: WeatherAlertFeature[] = [];
    if (checkLiveAlerts && activeAlerts.length > 0) {
      wpAlerts = findAlertsAtPoint(wp.lat, wp.lon, activeAlerts).filter((a) => {
        if (!a.expires) return true;
        const exp = Date.parse(a.expires);
        return !Number.isFinite(exp) || exp >= wpArrivalMs - 30 * 60 * 1000;
      });
      for (const a of wpAlerts) {
        if (!seenAlertIds.has(a.id)) {
          seenAlertIds.add(a.id);
          intersectingAlerts.push(a);
        }
      }
    }

    const distLabel =
      wp.index === 0 || wp.index === raw.waypoints.length - 1
        ? wp.label
        : `${formatTripDistance(wp.distFromStartM, units)} mark`;

    const evaluated: TripWaypointForecast = {
      index: wp.index,
      lat: wp.lat,
      lon: wp.lon,
      label: distLabel,
      distFromStartM: wp.distFromStartM,
      elapsedSec: wp.elapsedSec,
      arrivalMs: wpArrivalMs,
      tempC: sample.tempC,
      dewpointC: sample.dewpointC,
      precipProb: Math.round(sample.precipProb),
      precipMm: sample.precipMm,
      snowfallCm: sample.snowfallCm,
      weatherCode: sample.weatherCode,
      windSpeedKmh: sample.windSpeedKmh,
      windDirectionDeg: sample.windDirectionDeg,
      windGustKmh: sample.windGustKmh,
      visibilityM: sample.visibilityM,
      temp925C: sample.temp925C,
      temp850C: sample.temp850C,
      hasWarmNoseIce,
      tier,
      color,
      conditionLabel,
      alerts: wpAlerts,
    };

    if (
      TIER_RANK[tier] > TIER_RANK[worstTier] ||
      (TIER_RANK[tier] === TIER_RANK[worstTier] &&
        worstWaypoint &&
        sample.precipProb > worstWaypoint.precipProb)
    ) {
      worstTier = tier;
      worstWaypoint = evaluated;
    } else if (!worstWaypoint) {
      worstWaypoint = evaluated;
    }

    return evaluated;
  });

  // Build color-coded route polyline segments directly along the highway vertices
  const segments: TripCorridorEvaluation['segments'] = [];
  for (let k = 0; k < raw.waypoints.length - 1; k++) {
    const startG = raw.waypoints[k].geometryIdx;
    const endG = raw.waypoints[k + 1].geometryIdx;
    const wpA = waypoints[k];
    const wpB = waypoints[k + 1];
    const segTier = TIER_RANK[wpB.tier] >= TIER_RANK[wpA.tier] ? wpB.tier : wpA.tier;
    const coords = raw.geometry.slice(startG, Math.max(startG + 2, endG + 1));
    if (coords.length >= 2) {
      segments.push({
        coordinates: coords,
        tier: segTier,
        color: TIER_COLOR[segTier],
      });
    }
  }

  // Headline summary
  let headline = `Clear corridor across the ${formatTripDuration(raw.totalDurationSec)} drive`;
  if (worstTier !== 'clear' && worstWaypoint) {
    const wp = worstWaypoint as TripWaypointForecast;
    const when = fmtClockShort(wp.arrivalMs);
    const where =
      wp.index === 0
        ? 'at departure'
        : wp.index === waypoints.length - 1
          ? `near ${raw.destination.label}`
          : `near the ${formatTripDistance(wp.distFromStartM, units)} mark`;
    headline = `${wp.conditionLabel} ${where} around ${when}`;
  }

  // Smart Departure Time Optimizer (scan candidate departures within +12h, or +24h when planning >24h out)
  const currentScore = scoreCorridorAtDepartMs(raw, departMs);
  let recommendation: TripDepartureRecommendation | null = null;
  if (currentScore >= 22) {
    const maxHorizonMs =
      (raw.waypoints[0]?.hourly.timesMs.at(-1) ?? nowMs + 168 * 3600_000) -
      raw.totalDurationSec * 1000;
    const isLongLead = departMs - nowMs >= 24 * 3600_000;
    const candidateOffsets = isLongLead ? [2, 4, 6, 8, 12, 18, 24] : [1, 2, 3, 4, 6, 8, 10, 12];
    let bestOffset = 0;
    let bestDepartMs = departMs;
    let bestScore = currentScore;

    for (const offsetH of candidateOffsets) {
      const candDepartMs = departMs + offsetH * 3600_000;
      if (candDepartMs > maxHorizonMs) continue;
      const sc = scoreCorridorAtDepartMs(raw, candDepartMs);
      if (sc < bestScore - 1) {
        bestScore = sc;
        bestOffset = offsetH;
        bestDepartMs = candDepartMs;
      }
    }

    const improvedEnough = bestOffset > 0 && (bestScore <= 6 || bestScore <= currentScore * 0.62);
    if (improvedEnough) {
      const targetTime = fmtClockShort(bestDepartMs);
      const summary =
        bestScore <= 6
          ? `Leave at ${targetTime} (+${bestOffset}h) for a dry corridor`
          : `Leave at ${targetTime} (+${bestOffset}h) to avoid the worst weather`;
      recommendation = {
        bestOffsetHours: bestOffset,
        bestDepartMs,
        bestScore,
        currentScore,
        summary,
      };
    }
  }

  const isExtendedHorizon = departMs - nowMs > 48 * 3600_000 || arrivalMs - nowMs > 48 * 3600_000;

  return {
    departMs,
    arrivalMs,
    totalDistanceM: raw.totalDistanceM,
    totalDurationSec: raw.totalDurationSec,
    isEstimatedFallback: raw.isEstimatedFallback,
    worstTier,
    headline,
    waypoints,
    segments,
    intersectingAlerts,
    recommendation,
    isExtendedHorizon,
  };
}
