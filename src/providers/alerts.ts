import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { reportClientError } from './telemetry';
import type { WeatherAlertFeature } from '../types/radar';

const VALID_SEVERITIES = new Set<WeatherAlertFeature['severity']>([
  'Extreme',
  'Severe',
  'Moderate',
  'Minor',
  'Unknown',
]);

let fallbackIdCounter = 0;
function safeRandomId(prefix: string): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    // Non-secure context fallback
  }
  fallbackIdCounter = (fallbackIdCounter + 1) % 1_000_000;
  return `${prefix}-${Date.now().toString(36)}-${fallbackIdCounter.toString(36)}`;
}

function isValidGeoJsonGeometry(geom: unknown): geom is GeoJSON.Geometry {
  if (!geom || typeof geom !== 'object' || Array.isArray(geom)) return false;
  const g = geom as { type?: unknown; coordinates?: unknown; geometries?: unknown };
  if (typeof g.type !== 'string') return false;
  if (g.type === 'GeometryCollection') {
    return Array.isArray(g.geometries);
  }
  return Array.isArray(g.coordinates);
}

export function classifyAlertColor(event: string): string {
  const e = event.toLowerCase();
  if (e.includes('tornado warning')) return '#ff1e56';
  if (e.includes('tornado')) return '#f43f5e';
  if (e.includes('severe thunderstorm warning')) return '#f59e0b';
  if (e.includes('severe thunderstorm') || e.includes('thunderstorm') || e.includes('lightning'))
    return '#fbbf24';
  if (e.includes('flash flood') || e.includes('flood') || e.includes('rainfall')) return '#10b981';
  if (
    e.includes('blizzard') ||
    e.includes('ice storm') ||
    e.includes('freezing rain') ||
    e.includes('freezing drizzle')
  )
    return '#c084fc';
  if (
    e.includes('winter storm') ||
    e.includes('winter weather') ||
    e.includes('snow') ||
    e.includes('cold') ||
    e.includes('arctic') ||
    e.includes('ice') ||
    e.includes('avalanche')
  ) {
    return '#38bdf8';
  }
  if (
    e.includes('hurricane') ||
    e.includes('tropical') ||
    e.includes('typhoon') ||
    e.includes('polar low')
  )
    return '#ec4899';
  if (e.includes('red flag') || e.includes('fire') || e.includes('heat')) return '#fb7185';
  if (e.includes('wind') || e.includes('gale') || e.includes('squall') || e.includes('storm'))
    return '#a3e635';
  if (e.includes('marine') || e.includes('coastal') || e.includes('surf') || e.includes('surge'))
    return '#22d3ee';
  return '#94a3b8';
}

interface RawNwsAlertFeature {
  id?: string;
  geometry?: GeoJSON.Geometry | null;
  properties?: {
    id?: string;
    event?: string;
    severity?: WeatherAlertFeature['severity'];
    urgency?: string;
    certainty?: string;
    headline?: string;
    description?: string;
    instruction?: string | null;
    areaDesc?: string;
    senderName?: string;
    onset?: string | null;
    expires?: string | null;
    parameters?: {
      VTEC?: string[];
    };
  };
}

const ACTIVE_VTEC_ACTION_RE = /\.(?:NEW|CON|EXT|EXA|EXB|UPG|COR)\./;
const EXPIRING_VTEC_ACTION_RE = /\.(?:EXP|CAN)\./;

/**
 * Returns true when an NWS alert's VTEC list contains ONLY expiration/cancellation codes
 * (`EXP`/`CAN`) and no active action (`NEW`/`CON`/`EXT`/`UPG`), avoiding ghost alerts.
 */
export function isNwsExpirationOnly(vtecList: unknown): boolean {
  if (!Array.isArray(vtecList) || vtecList.length === 0) return false;
  let hasExpiring = false;
  for (const raw of vtecList) {
    if (typeof raw !== 'string') continue;
    if (ACTIVE_VTEC_ACTION_RE.test(raw)) return false;
    if (EXPIRING_VTEC_ACTION_RE.test(raw)) hasExpiring = true;
  }
  return hasExpiring;
}

/**
 * Checks whether a coordinate falls inside US states or territories served by api.weather.gov
 * (CONUS, Alaska incl. western Aleutians, Hawaii, PR/USVI, Guam/Marianas, American Samoa).
 */
export function isUsNwsTerritory(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat >= 17 && lat <= 72 && lon >= -180 && lon <= -64) return true;
  if (lat >= 50 && lat <= 56 && lon >= 170 && lon <= 180) return true; // Western Aleutians
  if (lat >= 12 && lat <= 22 && lon >= 143 && lon <= 147) return true; // Guam & Marianas
  if (lat >= -16 && lat <= -10 && lon >= -172 && lon <= -168) return true; // American Samoa
  return false;
}

function normalizeNwsSeverity(raw: unknown): WeatherAlertFeature['severity'] {
  return typeof raw === 'string' && VALID_SEVERITIES.has(raw as WeatherAlertFeature['severity'])
    ? (raw as WeatherAlertFeature['severity'])
    : 'Unknown';
}

function parseNwsAlertFeature(
  raw: RawNwsAlertFeature,
  fallbackGeom?: GeoJSON.Geometry,
): WeatherAlertFeature | null {
  if (!raw || typeof raw !== 'object' || !raw.properties?.event) return null;
  if (isNwsExpirationOnly(raw.properties.parameters?.VTEC)) return null;
  const geom = isValidGeoJsonGeometry(raw.geometry) ? raw.geometry : fallbackGeom;
  if (!geom) return null;
  const p = raw.properties;
  const event = String(p.event);
  return {
    id: p.id ?? raw.id ?? safeRandomId('nws'),
    event,
    severity: normalizeNwsSeverity(p.severity),
    urgency: p.urgency ?? 'Unknown',
    certainty: p.certainty ?? 'Unknown',
    headline: p.headline ?? event,
    description: p.description ?? '',
    instruction: p.instruction ?? null,
    areaDesc: p.areaDesc ?? '',
    senderName: p.senderName ?? 'National Weather Service',
    onset: p.onset ?? null,
    expires: p.expires ?? null,
    categoryColor: classifyAlertColor(event),
    geometry: geom,
  };
}

export interface AlertsBundle {
  alerts: WeatherAlertFeature[];
  geojson: GeoJSON.FeatureCollection;
}

/**
 * Fetches active official NWS alerts (both initial Alerts and active Updates such as
 * Tornado Emergency upgrades or extended warnings) with map geometries from api.weather.gov.
 */
export async function fetchActiveNwsAlerts(signal?: AbortSignal): Promise<AlertsBundle> {
  const res = await fetchWithTimeout(
    'https://api.weather.gov/alerts/active?status=actual&message_type=alert,update',
    { headers: { Accept: 'application/geo+json' }, signal },
    10_000,
  );
  if (!res.ok) {
    if (res.status >= 500 || res.status === 429) {
      reportClientError('upstream_error', `NWS alerts HTTP ${res.status}`, 'nws-alerts');
    }
    throw new Error(`NWS alerts HTTP ${res.status}`);
  }
  const data = await safeParseJson<{ features?: RawNwsAlertFeature[] }>(res);
  const rawFeatures = Array.isArray(data?.features) ? data.features : [];
  const alerts: WeatherAlertFeature[] = [];
  const geoFeatures: GeoJSON.Feature[] = [];

  for (const raw of rawFeatures) {
    const alert = parseNwsAlertFeature(raw);
    if (!alert) continue;
    alerts.push(alert);
    geoFeatures.push({
      type: 'Feature',
      geometry: alert.geometry,
      properties: {
        id: alert.id,
        event: alert.event,
        severity: alert.severity,
        color: alert.categoryColor,
        headline: alert.headline,
      },
    });
  }

  return {
    alerts,
    geojson: {
      type: 'FeatureCollection',
      features: geoFeatures,
    },
  };
}

const POINT_ALERTS_TTL_MS = 3 * 60 * 1000;
const MAX_POINT_ALERTS_CACHE = 32;
const pointNwsCache = new Map<string, { alerts: WeatherAlertFeature[]; fetchedAtMs: number }>();
const pointNwsInflight = new Map<
  string,
  { token: object; promise: Promise<WeatherAlertFeature[]> }
>();

function storePointNwsCache(key: string, alerts: WeatherAlertFeature[]): void {
  if (pointNwsCache.has(key)) pointNwsCache.delete(key);
  pointNwsCache.set(key, { alerts, fetchedAtMs: Date.now() });
  while (pointNwsCache.size > MAX_POINT_ALERTS_CACHE) {
    const oldest = pointNwsCache.keys().next().value;
    if (!oldest) break;
    pointNwsCache.delete(oldest);
  }
}

function parsePointNwsPayload(
  data: { features?: RawNwsAlertFeature[] } | null,
  lon: number,
  lat: number,
): WeatherAlertFeature[] {
  const rawFeatures = Array.isArray(data?.features) ? data.features : [];
  const fallbackPoint: GeoJSON.Point = { type: 'Point', coordinates: [lon, lat] };
  const alerts: WeatherAlertFeature[] = [];
  for (const raw of rawFeatures) {
    const parsed = parseNwsAlertFeature(raw, fallbackPoint);
    if (parsed) alerts.push(parsed);
  }
  return alerts;
}

/**
 * Fetches active NWS alerts for a specific US coordinate using NWS server-side county/zone
 * resolution (`?point=lat,lon`), capturing zone-only warnings (Winter Storm, Blizzard,
 * Hurricane, High Wind, Tornado Watch, Red Flag) whose GeoJSON `geometry` is `null`.
 */
export async function fetchPointNwsAlerts(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<WeatherAlertFeature[]> {
  if (!isUsNwsTerritory(lat, lon)) return [];
  if (signal?.aborted) return [];
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = pointNwsCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < POINT_ALERTS_TTL_MS) {
    return cached.alerts;
  }
  const existing = pointNwsInflight.get(key);
  if (existing) return existing.promise;

  const token = {};
  const task = (async (): Promise<WeatherAlertFeature[]> => {
    try {
      const url = `https://api.weather.gov/alerts/active?status=actual&message_type=alert,update&point=${lat.toFixed(3)},${lon.toFixed(3)}`;
      // Do not pass individual caller AbortSignal into the shared in-flight request so
      // one component unmount cannot abort a concurrent caller's deduplicated lookup.
      const res = await fetchWithTimeout(
        url,
        { headers: { Accept: 'application/geo+json' } },
        8_000,
      );
      if (!res.ok) return cached?.alerts ?? [];
      const data = await safeParseJson<{ features?: RawNwsAlertFeature[] }>(res);
      const alerts = parsePointNwsPayload(data, lon, lat);
      storePointNwsCache(key, alerts);
      return alerts;
    } catch {
      return cached?.alerts ?? [];
    } finally {
      if (pointNwsInflight.get(key)?.token === token) {
        pointNwsInflight.delete(key);
      }
    }
  })();

  pointNwsInflight.set(key, { token, promise: task });
  return task;
}

export function clearPointNwsAlertsCache(): void {
  pointNwsCache.clear();
  pointNwsInflight.clear();
}

/**
 * Merges polygon-matched map alerts with point-resolved NWS zone alerts, deduplicating by ID.
 */
export function mergeAlertsForPoint(
  polygonAlerts: WeatherAlertFeature[],
  pointAlerts: WeatherAlertFeature[],
): WeatherAlertFeature[] {
  if (pointAlerts.length === 0) return polygonAlerts;
  if (polygonAlerts.length === 0) return pointAlerts;
  const seen = new Set<string>();
  const merged: WeatherAlertFeature[] = [];
  for (const a of polygonAlerts) {
    seen.add(a.id);
    merged.push(a);
  }
  for (const a of pointAlerts) {
    if (!seen.has(a.id)) {
      seen.add(a.id);
      merged.push(a);
    }
  }
  return merged;
}

function titleCase(s: string): string {
  return s
    .trim()
    .split(/\s+/)
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

interface RawEcccAlertFeature {
  id?: string;
  geometry?: GeoJSON.Geometry | null;
  properties?: {
    alert_type?: string;
    alert_name_en?: string;
    alert_short_name_en?: string;
    alert_text_en?: string;
    feature_name_en?: string;
    province?: string;
    status_en?: string;
    risk_colour_en?: string | null;
    publication_datetime?: string | null;
    expiration_datetime?: string | null;
    validity_datetime?: string | null;
  };
}

function classifyEcccSeverity(
  event: string,
  alertType: string,
  risk: string,
): WeatherAlertFeature['severity'] {
  const lower = event.toLowerCase();
  if (risk === 'red' || lower.includes('tornado') || lower.includes('hurricane')) return 'Extreme';
  if (alertType === 'warning' || risk === 'orange') return 'Severe';
  if (alertType === 'watch' || risk === 'yellow') return 'Moderate';
  return 'Minor';
}

function isEcccExpired(expIso: string | null | undefined, nowMs: number): boolean {
  if (!expIso) return false;
  const expMs = Date.parse(expIso);
  return Number.isFinite(expMs) && expMs < nowMs;
}

function parseSingleEcccAlert(
  raw: RawEcccAlertFeature,
  seen: Set<string>,
  nowMs: number,
): WeatherAlertFeature | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw.properties;
  if (!isValidGeoJsonGeometry(raw.geometry) || !p) return null;
  if (
    (p.status_en ?? '').toLowerCase() === 'ended' ||
    isEcccExpired(p.expiration_datetime, nowMs)
  ) {
    return null;
  }

  const event = titleCase(p.alert_name_en || p.alert_short_name_en || 'Weather Alert');
  const area = p.feature_name_en
    ? `${p.feature_name_en}${p.province ? `, ${p.province}` : ''}`
    : (p.province ?? 'Canada');
  const id = `eccc-${raw.id ?? `${event}-${area}`}`;
  if (seen.has(id)) return null;
  seen.add(id);

  const alertType = (p.alert_type ?? '').toLowerCase();
  return {
    id,
    event,
    severity: classifyEcccSeverity(event, alertType, (p.risk_colour_en ?? '').toLowerCase()),
    urgency: alertType === 'warning' ? 'Immediate' : 'Expected',
    certainty: alertType === 'warning' ? 'Observed' : 'Likely',
    headline: `${event} in effect for ${area}`,
    description: p.alert_text_en ?? `${event} issued by Environment and Climate Change Canada.`,
    instruction: null,
    areaDesc: area,
    senderName: 'Environment and Climate Change Canada',
    onset: p.validity_datetime ?? p.publication_datetime ?? null,
    expires: p.expiration_datetime ?? null,
    categoryColor: classifyAlertColor(event),
    geometry: raw.geometry,
  };
}

/**
 * Fetches live official Canada weather warnings & watches directly from ECCC OGC API
 * (`api.weather.gc.ca`, `Access-Control-Allow-Origin: *`).
 */
export async function fetchActiveEcccAlerts(signal?: AbortSignal): Promise<WeatherAlertFeature[]> {
  const urls = [
    'https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=250&alert_type=warning',
    'https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=60&alert_type=watch',
  ];
  const responses = await Promise.allSettled(
    urls.map((u) =>
      fetchWithTimeout(
        u,
        { headers: { Accept: 'application/geo+json, application/json' }, signal },
        9_000,
      ),
    ),
  );

  const okResponses = responses
    .filter((r): r is PromiseFulfilledResult<Response> => r.status === 'fulfilled' && r.value.ok)
    .map((r) => r.value);
  const payloads = await Promise.all(
    okResponses.map((res) => safeParseJson<{ features?: RawEcccAlertFeature[] }>(res)),
  );

  const alerts: WeatherAlertFeature[] = [];
  const seen = new Set<string>();
  const nowMs = Date.now();
  for (const data of payloads) {
    const rawFeatures = Array.isArray(data?.features) ? data.features : [];
    for (const raw of rawFeatures) {
      const parsed = parseSingleEcccAlert(raw, seen, nowMs);
      if (parsed) alerts.push(parsed);
    }
  }
  return alerts;
}

interface RawMetNorwayFeature {
  geometry?: GeoJSON.Geometry | null;
  properties?: {
    id?: string;
    event?: string;
    eventAwarenessName?: string;
    title?: string;
    area?: string;
    description?: string;
    instruction?: string;
    consequences?: string;
    severity?: string;
    certainty?: string;
    awareness_level?: string;
    eventEndingTime?: string;
  };
}

/**
 * Fetches live official Norway & Nordic Marine CAP alerts from MET Norway MetAlerts
 * (`api.met.no`, `Access-Control-Allow-Origin: *`, English CAP feed).
 */
export async function fetchActiveMetNorwayAlerts(
  signal?: AbortSignal,
): Promise<WeatherAlertFeature[]> {
  const res = await fetchWithTimeout(
    'https://api.met.no/weatherapi/metalerts/2.0/current.json?lang=en',
    { headers: { Accept: 'application/json' }, signal },
    9_000,
  );
  if (!res.ok) return [];
  const data = await safeParseJson<{ features?: RawMetNorwayFeature[] }>(res);
  const rawFeatures = Array.isArray(data?.features) ? data.features : [];
  const alerts: WeatherAlertFeature[] = [];

  for (const raw of rawFeatures) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw.properties;
    if (!isValidGeoJsonGeometry(raw.geometry) || !p) continue;
    const event = titleCase(p.eventAwarenessName || p.event || 'Weather Warning');
    const sevRaw = (p.severity ?? '').toLowerCase();
    const levelRaw = (p.awareness_level ?? '').toLowerCase();
    const severity: WeatherAlertFeature['severity'] =
      sevRaw === 'extreme' || levelRaw.includes('red')
        ? 'Extreme'
        : sevRaw === 'severe' || levelRaw.includes('orange')
          ? 'Severe'
          : sevRaw === 'moderate' || levelRaw.includes('yellow')
            ? 'Moderate'
            : 'Minor';

    const descParts = [p.description, p.consequences].filter(Boolean);
    alerts.push({
      id: p.id ? `metno-${p.id}` : safeRandomId('metno'),
      event,
      severity,
      urgency: severity === 'Extreme' || severity === 'Severe' ? 'Immediate' : 'Expected',
      certainty: p.certainty ?? 'Likely',
      headline: p.title ?? `${event}${p.area ? ` — ${p.area}` : ''}`,
      description: descParts.join('\n\n') || event,
      instruction: p.instruction ?? null,
      areaDesc: p.area ?? 'Norway / Nordic Region',
      senderName: 'MET Norway (MetAlerts)',
      onset: null,
      expires: p.eventEndingTime ?? null,
      categoryColor: classifyAlertColor(event),
      geometry: raw.geometry,
    });
  }
  return alerts;
}

interface RawSmhiLocalizedText {
  en?: string;
  sv?: string;
}

interface RawSmhiWarningArea {
  id?: number;
  approximateStart?: string | null;
  approximateEnd?: string | null;
  areaName?: RawSmhiLocalizedText;
  warningLevel?: { code?: string; en?: string; sv?: string };
  eventDescription?: RawSmhiLocalizedText;
  descriptions?: Array<{
    title?: RawSmhiLocalizedText;
    text?: RawSmhiLocalizedText;
  }>;
  area?: {
    geometry?: GeoJSON.Geometry | null;
  };
}

interface RawSmhiWarning {
  id?: number;
  event?: {
    en?: string;
    sv?: string;
    code?: string;
  };
  warningAreas?: RawSmhiWarningArea[];
}

function pickLocalized(t?: RawSmhiLocalizedText | null): string {
  if (!t || typeof t !== 'object') return '';
  return (t.en || t.sv || '').trim();
}

function extractSmhiDescriptions(
  descriptions: NonNullable<RawSmhiWarning['warningAreas']>[number]['descriptions'],
): { descParts: string[]; instruction: string | null } {
  const descParts: string[] = [];
  let instruction: string | null = null;
  if (!Array.isArray(descriptions)) return { descParts, instruction };
  for (const d of descriptions) {
    const title = pickLocalized(d?.title);
    const text = pickLocalized(d?.text);
    if (!text) continue;
    if (/what should i think about|att tänka på/i.test(title)) {
      instruction = instruction ? `${instruction}\n\n${text}` : text;
    } else {
      descParts.push(title ? `${title}: ${text}` : text);
    }
  }
  return { descParts, instruction };
}

function mapSmhiLevelToSeverity(code: string): WeatherAlertFeature['severity'] | null {
  if (code === 'RED') return 'Extreme';
  if (code === 'ORANGE') return 'Severe';
  if (code === 'YELLOW') return 'Moderate';
  return null;
}

function isSmhiAreaExpired(endIso: string | null | undefined, nowMs: number): boolean {
  if (!endIso) return false;
  const endMs = Date.parse(endIso);
  return Number.isFinite(endMs) && endMs < nowMs;
}

function parseSmhiWarningArea(
  w: RawSmhiWarning,
  area: NonNullable<RawSmhiWarning['warningAreas']>[number],
  baseEvent: string,
  nowMs: number,
): WeatherAlertFeature | null {
  if (!area || typeof area !== 'object') return null;
  const geom = area.area?.geometry;
  if (!isValidGeoJsonGeometry(geom)) return null;

  const severity = mapSmhiLevelToSeverity((area.warningLevel?.code ?? '').toUpperCase());
  if (!severity || isSmhiAreaExpired(area.approximateEnd, nowMs)) return null;

  const event = titleCase(baseEvent);
  const areaName = pickLocalized(area.areaName) || 'Sweden';
  const eventDesc = pickLocalized(area.eventDescription);
  const { descParts, instruction } = extractSmhiDescriptions(area.descriptions);
  const isUrgent = severity === 'Extreme' || severity === 'Severe';

  return {
    id: w.id != null && area.id != null ? `smhi-${w.id}-${area.id}` : safeRandomId('smhi'),
    event,
    severity,
    urgency: isUrgent ? 'Immediate' : 'Expected',
    certainty: 'Likely',
    headline: eventDesc ? `${eventDesc} — ${areaName}` : `${event} — ${areaName}`,
    description: descParts.join('\n\n') || eventDesc || event,
    instruction,
    areaDesc: areaName,
    senderName: 'SMHI (Sweden)',
    onset: area.approximateStart ?? null,
    expires: area.approximateEnd ?? null,
    categoryColor: classifyAlertColor(event),
    geometry: geom,
  };
}

/**
 * Fetches live official Swedish meteorological & marine warning polygons from SMHI
 * (`opendata-download-warnings.smhi.se`, `Access-Control-Allow-Origin: *`).
 * Skips open-ended hydrological `MESSAGE` drought notices so the map reflects active weather hazards.
 */
export async function fetchActiveSmhiAlerts(signal?: AbortSignal): Promise<WeatherAlertFeature[]> {
  const res = await fetchWithTimeout(
    'https://opendata-download-warnings.smhi.se/ibww/api/version/1/warning.json',
    { headers: { Accept: 'application/json' }, signal },
    9_000,
  );
  if (!res.ok) return [];
  const data = await safeParseJson<RawSmhiWarning[]>(res);
  if (!Array.isArray(data)) return [];

  const alerts: WeatherAlertFeature[] = [];
  const nowMs = Date.now();

  for (const w of data) {
    if (!w || typeof w !== 'object' || !Array.isArray(w.warningAreas)) continue;
    const baseEvent = pickLocalized(w.event) || 'Weather Warning';
    for (const area of w.warningAreas) {
      const parsed = parseSmhiWarningArea(w, area, baseEvent, nowMs);
      if (parsed) alerts.push(parsed);
    }
  }
  return alerts;
}

/**
 * Fetches live severe-weather warning polygons in parallel across US NWS, Canada ECCC,
 * MET Norway MetAlerts, and SMHI Sweden. Every agency degrades gracefully on timeout.
 */
export async function fetchAllActiveAlerts(signal?: AbortSignal): Promise<AlertsBundle> {
  const [nwsRes, ecccRes, metNoRes, smhiRes] = await Promise.allSettled([
    fetchActiveNwsAlerts(signal),
    fetchActiveEcccAlerts(signal),
    fetchActiveMetNorwayAlerts(signal),
    fetchActiveSmhiAlerts(signal),
  ]);

  const alerts: WeatherAlertFeature[] = [];
  if (nwsRes.status === 'fulfilled') alerts.push(...nwsRes.value.alerts);
  if (ecccRes.status === 'fulfilled') alerts.push(...ecccRes.value);
  if (metNoRes.status === 'fulfilled') alerts.push(...metNoRes.value);
  if (smhiRes.status === 'fulfilled') alerts.push(...smhiRes.value);

  const geoFeatures: GeoJSON.Feature[] = alerts.map((alert) => ({
    type: 'Feature',
    geometry: alert.geometry,
    properties: {
      id: alert.id,
      event: alert.event,
      severity: alert.severity,
      color: alert.categoryColor,
      headline: alert.headline,
    },
  }));

  return {
    alerts,
    geojson: {
      type: 'FeatureCollection',
      features: geoFeatures,
    },
  };
}

/**
 * Fetches live SPC Day 1 Categorical Convective Outlook GeoJSON from NOAA MapServer.
 */
export async function fetchSpcDay1Outlook(
  signal?: AbortSignal,
): Promise<GeoJSON.FeatureCollection> {
  const url =
    'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/SPC_wx_outlks/MapServer/1/query?where=1%3D1&outFields=*&f=geojson';
  const res = await fetchWithTimeout(url, { signal }, 10_000);
  if (!res.ok) throw new Error(`SPC Outlook HTTP ${res.status}`);
  const data = await safeParseJson<GeoJSON.FeatureCollection>(res);
  if (!data || data.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
    throw new Error('Malformed SPC Outlook GeoJSON');
  }
  return {
    type: 'FeatureCollection',
    features: data.features.filter(
      (f): f is GeoJSON.Feature =>
        typeof f === 'object' && f !== null && isValidGeoJsonGeometry(f.geometry),
    ),
  };
}

/**
 * Fetches last 24h NWS Local Storm Reports (tornado, hail, wind, snow, flood) from IEM.
 */
export async function fetchLocalStormReports(
  signal?: AbortSignal,
): Promise<GeoJSON.FeatureCollection> {
  const res = await fetchWithTimeout(
    'https://mesonet.agron.iastate.edu/geojson/lsr.geojson',
    { signal },
    10_000,
  );
  if (!res.ok) throw new Error(`LSR HTTP ${res.status}`);
  const data = await safeParseJson<GeoJSON.FeatureCollection>(res);
  if (!data || !Array.isArray(data.features)) {
    throw new Error('Malformed LSR GeoJSON');
  }
  const normalizedFeatures: GeoJSON.Feature[] = [];
  // Normalize colors by report type code
  for (const f of data.features) {
    if (!f || typeof f !== 'object' || !isValidGeoJsonGeometry(f.geometry)) continue;
    const p = (f.properties ?? {}) as Record<string, unknown>;
    const rawTyp = p.typetext ?? p.type;
    const typ = (
      typeof rawTyp === 'string' || typeof rawTyp === 'number' ? String(rawTyp) : ''
    ).toUpperCase();
    let color = '#38bdf8';
    let symbol = 'W';
    if (typ.includes('TORNADO') || typ.includes('FUNNEL')) {
      color = '#ff1e56';
      symbol = 'T';
    } else if (typ.includes('HAIL')) {
      color = '#22c55e';
      symbol = 'H';
    } else if (typ.includes('WIND') || typ.includes('TSTM')) {
      color = '#f59e0b';
      symbol = 'W';
    } else if (typ.includes('SNOW') || typ.includes('ICE') || typ.includes('SLEET')) {
      color = '#93c5fd';
      symbol = 'S';
    } else if (typ.includes('FLOOD') || typ.includes('RAIN')) {
      color = '#10b981';
      symbol = 'F';
    }
    normalizedFeatures.push({
      ...f,
      properties: { ...p, _color: color, _symbol: symbol },
    });
  }
  return {
    type: 'FeatureCollection',
    features: normalizedFeatures,
  };
}

/**
 * Simple point-in-polygon check so clicking the map highlights all NWS alerts active at that exact coordinate.
 */
export function findAlertsAtPoint(
  lat: number,
  lon: number,
  alerts: WeatherAlertFeature[],
): WeatherAlertFeature[] {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Array.isArray(alerts)) {
    return [];
  }
  const matches: WeatherAlertFeature[] = [];
  for (const alert of alerts) {
    if (alert?.geometry && pointInGeometry(lon, lat, alert.geometry)) {
      matches.push(alert);
    }
  }
  return matches;
}

function pointInGeometry(x: number, y: number, geom: GeoJSON.Geometry): boolean {
  if (!geom || typeof geom !== 'object') return false;
  if (geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
    return pointInPolygonRings(x, y, geom.coordinates);
  }
  if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
    return geom.coordinates.some((poly) => Array.isArray(poly) && pointInPolygonRings(x, y, poly));
  }
  if (geom.type === 'GeometryCollection' && Array.isArray(geom.geometries)) {
    return geom.geometries.some((g) => pointInGeometry(x, y, g));
  }
  return false;
}

function pointInPolygonRings(x: number, y: number, rings: GeoJSON.Position[][]): boolean {
  if (!rings.length || !pointInRing(x, y, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(x, y, rings[i])) return false;
  }
  return true;
}

function pointInRing(x: number, y: number, ring: GeoJSON.Position[]): boolean {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i];
    const pj = ring[j];
    if (!Array.isArray(pi) || !Array.isArray(pj) || pi.length < 2 || pj.length < 2) continue;
    const xi = pi[0];
    const yi = pi[1];
    const xj = pj[0];
    const yj = pj[1];
    if (
      !Number.isFinite(xi) ||
      !Number.isFinite(yi) ||
      !Number.isFinite(xj) ||
      !Number.isFinite(yj)
    ) {
      continue;
    }
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
