import type { BaricWorkerEnv } from './index';
import { geometryBbox, pointInGeometry, type GeoGeom } from './geo';
import {
  isQuietLocalHour,
  sanitizePlaces,
  sanitizeRules,
  type PushRulesPayload,
  type WatchedPlacePayload,
} from './sanitize';
import {
  isValidPushEndpoint,
  isValidPushKeys,
  sendWebPush,
  type PushSubscriptionKeys,
  type VapidConfig,
} from './webpush';

interface SubscriptionRow {
  sub_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  tz_offset_min: number;
  units: string;
  places_json: string;
  rules_json: string;
  min_lat: number;
  max_lat: number;
  min_lon: number;
  max_lon: number;
  fail_count: number;
}

interface NwsRawAlert {
  id: string;
  event: string;
  severity: string;
  headline: string;
  messageType: string;
  vtecEventKey: string | null;
  isEscalated: boolean;
  bbox: [number, number, number, number] | null;
  geometry: GeoGeom | null;
  affectedZoneSet: Set<string>;
}

interface EcccRawAlert {
  id: string;
  event: string;
  severity: string;
  headline: string;
  bbox: [number, number, number, number];
  geometry: GeoGeom;
}

interface GridForecastSnapshot {
  tempC: number;
  apparentC: number;
  gustKmh: number;
  precipNowMm: number;
  nextOnsetMin: number | null; // 15 or 30 min ahead if dry right now
  nextPrecipMm: number;
  nextPrecipWord: string;
}

interface ParsedSubscriber {
  row: SubscriptionRow;
  places: WatchedPlacePayload[];
  rules: PushRulesPayload;
  quiet: boolean;
}

interface PendingPush {
  priority: number;
  sub: SubscriptionRow;
  dedupeKey: string;
  ttlDedupMs: number;
  urgency: 'high' | 'normal';
  payload: Record<string, unknown>;
}

const NWS_USER_AGENT = 'BaricWeatherOps/1.0 (https://baric.app, alerts@baric.app)';
const NWS_ZONES_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_UNCACHED_NWS_ZONE_LOOKUPS = 8;

const ACTIVE_VTEC_ACTION_RE = /\.(?:NEW|CON|EXT|EXA|EXB|UPG|COR)\./;
const EXPIRING_VTEC_ACTION_RE = /\.(?:EXP|CAN)\./;
const VTEC_EVENT_KEY_RE =
  /\.(?:NEW|CON|EXT|EXA|EXB|UPG|COR)\.([A-Z0-9]{4}\.[A-Z0-9]{2}\.[A-Z]\.\d{4})\./;

export function getVapidConfig(env: BaricWorkerEnv): VapidConfig | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return null;
  return {
    publicKeyB64Url: env.VAPID_PUBLIC_KEY,
    privateJwkJson: env.VAPID_PRIVATE_JWK,
    subject: env.VAPID_SUBJECT || 'mailto:alerts@baric.app',
  };
}

export function isUsNwsCoord(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat >= 17 && lat <= 72 && lon >= -180 && lon <= -64) return true;
  if (lat >= 50 && lat <= 56 && lon >= 170 && lon <= 180) return true;
  if (lat >= 12 && lat <= 22 && lon >= 143 && lon <= 147) return true;
  if (lat >= -16 && lat <= -10 && lon >= -172 && lon <= -168) return true;
  return false;
}

export function isCanadaCoord(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= 41.6 &&
    lat <= 84 &&
    lon >= -141 &&
    lon <= -52
  );
}

export function nwsZoneCellKey(lat: number, lon: number): string {
  const cLat = Math.round(lat * 20) / 20;
  const cLon = Math.round(lon * 20) / 20;
  return `${cLat.toFixed(2)},${cLon.toFixed(2)}`;
}

export function isExpirationOnlyVtec(vtecList: unknown): boolean {
  if (!Array.isArray(vtecList) || vtecList.length === 0) return false;
  let hasExpiring = false;
  for (const raw of vtecList) {
    if (typeof raw !== 'string') continue;
    if (ACTIVE_VTEC_ACTION_RE.test(raw)) return false;
    if (EXPIRING_VTEC_ACTION_RE.test(raw)) hasExpiring = true;
  }
  return hasExpiring;
}

export function extractVtecEventKey(vtecList: unknown): string | null {
  if (!Array.isArray(vtecList)) return null;
  for (const raw of vtecList) {
    if (typeof raw !== 'string') continue;
    const m = VTEC_EVENT_KEY_RE.exec(raw);
    if (m?.[1]) return m[1];
  }
  return null;
}

function listHasUpper(arr: unknown, targets: readonly string[]): boolean {
  if (!Array.isArray(arr)) return false;
  for (const v of arr) {
    if (typeof v !== 'string') continue;
    const upper = v.toUpperCase();
    if (targets.some((t) => upper.includes(t))) return true;
  }
  return false;
}

export function isNwsEscalation(props: {
  severity?: string;
  headline?: string;
  description?: string;
  parameters?: {
    tornadoDetection?: unknown;
    tornadoDamageThreat?: unknown;
    thunderstormDamageThreat?: unknown;
    flashFloodDamageThreat?: unknown;
  };
}): boolean {
  if (props.severity === 'Extreme') return true;
  const text = `${props.headline ?? ''} ${props.description ?? ''}`.toLowerCase();
  if (
    text.includes('tornado emergency') ||
    text.includes('flash flood emergency') ||
    text.includes('particularly dangerous situation')
  ) {
    return true;
  }
  const p = props.parameters;
  if (!p) return false;
  return (
    listHasUpper(p.tornadoDetection, ['OBSERVED']) ||
    listHasUpper(p.tornadoDamageThreat, ['CONSIDERABLE', 'CATASTROPHIC']) ||
    listHasUpper(p.thunderstormDamageThreat, ['DESTRUCTIVE']) ||
    listHasUpper(p.flashFloodDamageThreat, ['CATASTROPHIC'])
  );
}

export function classifyWarningLevel(
  event: string,
  severity: string,
): 'extreme' | 'warning' | 'advisory' {
  const ev = event.toLowerCase();
  if (
    severity === 'Extreme' ||
    ev.includes('tornado warning') ||
    ev.includes('flash flood emergency') ||
    ev.includes('hurricane warning') ||
    ev.includes('tsunami warning')
  ) {
    return 'extreme';
  }
  if (
    severity === 'Severe' ||
    ev.includes('warning') ||
    ev.includes('blizzard') ||
    ev.includes('ice storm')
  ) {
    return 'warning';
  }
  return 'advisory';
}

export function matchesWarningTier(
  level: 'extreme' | 'warning' | 'advisory',
  tier: PushRulesPayload['warningTier'],
): boolean {
  if (tier === 'extreme') return level === 'extreme';
  if (tier === 'warnings') return level === 'extreme' || level === 'warning';
  return true;
}

interface RawNwsFeatureJson {
  id?: string;
  geometry?: GeoGeom | null;
  properties?: {
    id?: string;
    event?: string;
    severity?: string;
    headline?: string;
    description?: string;
    messageType?: string;
    affectedZones?: unknown;
    parameters?: {
      VTEC?: unknown;
      tornadoDetection?: unknown;
      tornadoDamageThreat?: unknown;
      thunderstormDamageThreat?: unknown;
      flashFloodDamageThreat?: unknown;
    };
  };
}

function parseNwsZoneSet(rawZones: unknown): Set<string> {
  const set = new Set<string>();
  if (!Array.isArray(rawZones)) return set;
  for (const z of rawZones) {
    if (typeof z === 'string' && z.trim()) {
      set.add(z.trim().toLowerCase());
    }
  }
  return set;
}

function parseSingleNwsFeature(f: RawNwsFeatureJson): NwsRawAlert | null {
  const props = f.properties;
  if (!props?.event) return null;
  if (isExpirationOnlyVtec(props.parameters?.VTEC)) return null;
  const geom = f.geometry ?? null;
  const bbox = geom ? geometryBbox(geom) : null;
  const affectedZoneSet = parseNwsZoneSet(props.affectedZones);
  if (!bbox && affectedZoneSet.size === 0) return null;
  return {
    id: props.id ?? f.id ?? '',
    event: props.event,
    severity: props.severity ?? 'Unknown',
    headline: props.headline ?? props.event,
    messageType: props.messageType ?? 'Alert',
    vtecEventKey: extractVtecEventKey(props.parameters?.VTEC),
    isEscalated: isNwsEscalation(props),
    bbox,
    geometry: bbox ? geom : null,
    affectedZoneSet,
  };
}

async function fetchActiveNwsAlerts(): Promise<NwsRawAlert[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7500);
  try {
    const res = await fetch(
      'https://api.weather.gov/alerts/active?status=actual&message_type=alert,update',
      {
        headers: {
          Accept: 'application/geo+json',
          'User-Agent': NWS_USER_AGENT,
        },
        signal: ctrl.signal,
      },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return [];
    }
    const json = (await res.json()) as { features?: RawNwsFeatureJson[] };
    const out: NwsRawAlert[] = [];
    for (const f of json.features ?? []) {
      const parsed = parseSingleNwsFeature(f);
      if (parsed) out.push(parsed);
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

interface RawEcccFeatureJson {
  id?: string;
  geometry?: GeoGeom | null;
  properties?: {
    alert_type?: string;
    alert_name_en?: string;
    alert_short_name_en?: string;
    feature_name_en?: string;
    province?: string;
    status_en?: string;
    risk_colour_en?: string | null;
    expiration_datetime?: string | null;
  };
}

function isEcccFeatureExpired(expIso: string | null | undefined, nowMs: number): boolean {
  if (!expIso) return false;
  const expMs = Date.parse(expIso);
  return Number.isFinite(expMs) && expMs < nowMs;
}

function classifyEcccSeverity(event: string, alertType: string, risk: string): string {
  const lower = event.toLowerCase();
  if (risk === 'red' || lower.includes('tornado') || lower.includes('hurricane')) {
    return 'Extreme';
  }
  if (alertType === 'warning' || risk === 'orange') {
    return 'Severe';
  }
  return 'Moderate';
}

function parseSingleEcccFeature(f: RawEcccFeatureJson, nowMs: number): EcccRawAlert | null {
  const p = f.properties;
  if (!p || !f.geometry || (p.status_en ?? '').toLowerCase() === 'ended') return null;
  if (isEcccFeatureExpired(p.expiration_datetime, nowMs)) return null;
  const bbox = geometryBbox(f.geometry);
  if (!bbox) return null;

  const event = (p.alert_name_en || p.alert_short_name_en || 'Weather Alert').trim();
  const area = p.feature_name_en
    ? `${p.feature_name_en}${p.province ? `, ${p.province}` : ''}`
    : (p.province ?? 'Canada');
  const severity = classifyEcccSeverity(
    event,
    (p.alert_type ?? '').toLowerCase(),
    (p.risk_colour_en ?? '').toLowerCase(),
  );

  return {
    id: f.id ?? `${event}-${area}`,
    event,
    severity,
    headline: `${event} in effect for ${area}`,
    bbox,
    geometry: f.geometry,
  };
}

async function fetchSingleEcccFeed(url: string): Promise<RawEcccFeatureJson[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/geo+json, application/json', 'User-Agent': NWS_USER_AGENT },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return [];
    }
    const json = (await res.json()) as { features?: RawEcccFeatureJson[] };
    return Array.isArray(json.features) ? json.features : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchActiveEcccAlerts(nowMs: number): Promise<EcccRawAlert[]> {
  const [warnRaw, watchRaw] = await Promise.all([
    fetchSingleEcccFeed(
      'https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=250&alert_type=warning',
    ),
    fetchSingleEcccFeed(
      'https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=60&alert_type=watch',
    ),
  ]);
  const out: EcccRawAlert[] = [];
  const seen = new Set<string>();
  for (const f of [...warnRaw, ...watchRaw]) {
    const parsed = parseSingleEcccFeature(f, nowMs);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

async function fetchNwsZonesForPoint(lat: number, lon: number): Promise<string[] | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`https://api.weather.gov/points/${lat.toFixed(3)},${lon.toFixed(3)}`, {
      headers: { Accept: 'application/geo+json', 'User-Agent': NWS_USER_AGENT },
      signal: ctrl.signal,
    });
    if (res.status === 404) {
      // Definitively outside NWS US zone coverage (e.g. southern Canada); cache empty list
      await res.body?.cancel().catch(() => {});
      return [];
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const json = (await res.json()) as {
      properties?: { county?: unknown; forecastZone?: unknown; fireWeatherZone?: unknown };
    };
    const p = json.properties;
    if (!p) return null;
    const zones: string[] = [];
    for (const raw of [p.county, p.forecastZone, p.fireWeatherZone]) {
      if (typeof raw === 'string' && raw.trim()) {
        zones.push(raw.trim().toLowerCase());
      }
    }
    return zones;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadCachedNwsZones(
  env: BaricWorkerEnv,
  cellKey: string,
  nowMs: number,
): Promise<string[] | null> {
  try {
    const row = await env.DB.prepare(
      'SELECT zones_json, updated_at FROM nws_point_zones WHERE cell_key = ?',
    )
      .bind(cellKey)
      .first<{ zones_json: string; updated_at: number }>();
    if (!row || nowMs - row.updated_at > NWS_ZONES_TTL_MS) return null;
    const parsed = JSON.parse(row.zones_json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((z): z is string => typeof z === 'string') : null;
  } catch {
    return null;
  }
}

async function persistNwsZones(
  env: BaricWorkerEnv,
  cellKey: string,
  zones: string[],
  nowMs: number,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO nws_point_zones (cell_key, zones_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cell_key) DO UPDATE SET
         zones_json = excluded.zones_json,
         updated_at = excluded.updated_at`,
    )
      .bind(cellKey, JSON.stringify(zones), nowMs)
      .run();
  } catch {
    // Non-fatal if table migration hasn't run yet
  }
}

async function resolveNwsZonesForPlaces(
  env: BaricWorkerEnv,
  usCells: Map<string, { lat: number; lon: number }>,
  nowMs: number,
): Promise<Map<string, string[]>> {
  const zoneMap = new Map<string, string[]>();
  if (usCells.size === 0) return zoneMap;

  const entries = Array.from(usCells.entries());
  const cachedResults = await Promise.all(
    entries.map(async ([key]) => [key, await loadCachedNwsZones(env, key, nowMs)] as const),
  );

  const missing: Array<[string, { lat: number; lon: number }]> = [];
  for (let i = 0; i < entries.length; i++) {
    const [key, pt] = entries[i];
    const hit = cachedResults[i][1];
    if (hit) {
      zoneMap.set(key, hit);
    } else if (missing.length < MAX_UNCACHED_NWS_ZONE_LOOKUPS) {
      missing.push([key, pt]);
    }
  }

  if (missing.length > 0) {
    const fetched = await Promise.all(
      missing.map(async ([key, pt]) => {
        const zones = await fetchNwsZonesForPoint(pt.lat, pt.lon);
        if (zones) {
          await persistNwsZones(env, key, zones, nowMs);
        }
        return [key, zones] as const;
      }),
    );
    for (const [key, zones] of fetched) {
      if (zones) zoneMap.set(key, zones);
    }
  }

  return zoneMap;
}

function classifyPrecipWord(code: number, snowfallMm: number): string {
  if (code === 56 || code === 57 || code === 66 || code === 67) {
    return 'Freezing rain';
  }
  if (snowfallMm > 0.02 || (code >= 71 && code <= 77) || code === 85 || code === 86) {
    return 'Snow';
  }
  return 'Rain';
}

function findNextPrecipOnset(
  nowWet: boolean,
  pArr: number[],
  sArr: number[],
  cArr: number[],
): { nextOnsetMin: number | null; nextPrecipMm: number; nextPrecipWord: string } {
  if (nowWet) {
    return { nextOnsetMin: null, nextPrecipMm: 0, nextPrecipWord: 'Rain' };
  }
  for (let i = 1; i <= 2; i++) {
    const mm = Math.max(pArr[i] ?? 0, (sArr[i] ?? 0) * 0.8);
    if (mm >= 0.08) {
      return {
        nextOnsetMin: i * 15,
        nextPrecipMm: mm,
        nextPrecipWord: classifyPrecipWord(cArr[i] ?? 0, sArr[i] ?? 0),
      };
    }
  }
  return { nextOnsetMin: null, nextPrecipMm: 0, nextPrecipWord: 'Rain' };
}

async function fetchGridForecast(lat: number, lon: number): Promise<GridForecastSnapshot | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}` +
      `&current=temperature_2m,apparent_temperature,precipitation,wind_gusts_10m` +
      `&minutely_15=precipitation,rain,snowfall,weather_code&forecast_minutely_15=4&timezone=UTC`;
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const d = (await res.json()) as {
      current?: {
        temperature_2m?: number;
        apparent_temperature?: number;
        precipitation?: number;
        wind_gusts_10m?: number;
      };
      minutely_15?: {
        precipitation?: number[];
        snowfall?: number[];
        weather_code?: number[];
      };
    };
    if (!d.current) return null;
    const pArr = d.minutely_15?.precipitation ?? [];
    const sArr = d.minutely_15?.snowfall ?? [];
    const cArr = d.minutely_15?.weather_code ?? [];
    const nowWet = (d.current.precipitation ?? 0) >= 0.08 || (pArr[0] ?? 0) >= 0.08;
    const onset = findNextPrecipOnset(nowWet, pArr, sArr, cArr);

    return {
      tempC: d.current.temperature_2m ?? 10,
      apparentC: d.current.apparent_temperature ?? d.current.temperature_2m ?? 10,
      gustKmh: d.current.wind_gusts_10m ?? 0,
      precipNowMm: d.current.precipitation ?? 0,
      ...onset,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function clampEnvInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw ?? String(fallback));
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}

function collectSubscriberGridCells(
  places: WatchedPlacePayload[],
  gridCells: Map<string, { lat: number; lon: number }>,
  maxWeatherCells: number,
): void {
  for (const p of places) {
    const gLat = Math.round(p.lat * 10) / 10;
    const gLon = Math.round(p.lon * 10) / 10;
    const key = `${gLat.toFixed(1)},${gLon.toFixed(1)}`;
    if (!gridCells.has(key) && gridCells.size < maxWeatherCells) {
      gridCells.set(key, { lat: gLat, lon: gLon });
    }
  }
}

function parseSingleSubscriber(row: SubscriptionRow): ParsedSubscriber | null {
  try {
    if (!isValidPushEndpoint(row.endpoint) || !isValidPushKeys(row.p256dh, row.auth)) {
      return null;
    }
    const rules = sanitizeRules(JSON.parse(row.rules_json));
    if (!rules.enabled) return null;
    const places = sanitizePlaces(JSON.parse(row.places_json)).filter((p) => !p.muted);
    if (places.length === 0) return null;
    return {
      row,
      places,
      rules,
      quiet: isQuietLocalHour(rules, row.tz_offset_min),
    };
  } catch {
    return null;
  }
}

function collectRegionalCells(
  places: WatchedPlacePayload[],
  usZoneCells: Map<string, { lat: number; lon: number }>,
): { hasUs: boolean; hasCanada: boolean } {
  let hasUs = false;
  let hasCanada = false;
  for (const p of places) {
    if (isUsNwsCoord(p.lat, p.lon)) {
      hasUs = true;
      const zKey = nwsZoneCellKey(p.lat, p.lon);
      if (!usZoneCells.has(zKey)) {
        usZoneCells.set(zKey, { lat: p.lat, lon: p.lon });
      }
    }
    if (isCanadaCoord(p.lat, p.lon)) {
      hasCanada = true;
    }
  }
  return { hasUs, hasCanada };
}

function parseActiveSubscribers(
  subs: SubscriptionRow[],
  maxWeatherCells: number,
): {
  parsedSubs: ParsedSubscriber[];
  anyNeedNws: boolean;
  anyNeedCanada: boolean;
  usZoneCells: Map<string, { lat: number; lon: number }>;
  gridCells: Map<string, { lat: number; lon: number }>;
} {
  const parsedSubs: ParsedSubscriber[] = [];
  let anyNeedNws = false;
  let anyNeedCanada = false;
  const usZoneCells = new Map<string, { lat: number; lon: number }>();
  const gridCells = new Map<string, { lat: number; lon: number }>();

  for (const row of subs) {
    const parsed = parseSingleSubscriber(row);
    if (!parsed) continue;
    parsedSubs.push(parsed);

    const { places, rules, quiet } = parsed;
    if (rules.severeWarnings) {
      const reg = collectRegionalCells(places, usZoneCells);
      if (reg.hasUs) anyNeedNws = true;
      if (reg.hasCanada) anyNeedCanada = true;
    }
    if (!quiet && (rules.rainOnset || rules.highWindThresholdKmh !== null || rules.freezeAlert)) {
      collectSubscriberGridCells(places, gridCells, maxWeatherCells);
    }
  }

  return { parsedSubs, anyNeedNws, anyNeedCanada, usZoneCells, gridCells };
}

function bboxOverlaps(
  minLat: number,
  maxLat: number,
  minLon: number,
  maxLon: number,
  bbox: [number, number, number, number],
): boolean {
  return !(maxLat < bbox[0] || minLat > bbox[1] || maxLon < bbox[2] || minLon > bbox[3]);
}

function placeMatchesNwsAlert(
  place: WatchedPlacePayload,
  a: NwsRawAlert,
  zoneMap: Map<string, string[]>,
): boolean {
  if (a.geometry && a.bbox) {
    return (
      bboxOverlaps(place.lat, place.lat, place.lon, place.lon, a.bbox) &&
      pointInGeometry(place.lon, place.lat, a.geometry)
    );
  }
  if (a.affectedZoneSet.size === 0) return false;
  const placeZones = zoneMap.get(nwsZoneCellKey(place.lat, place.lon));
  if (!placeZones || placeZones.length === 0) return false;
  return placeZones.some((z) => a.affectedZoneSet.has(z));
}

function buildNwsDedupeKey(a: NwsRawAlert, placeId: string): string {
  const baseKey = a.vtecEventKey ? `vtec:${a.vtecEventKey}` : a.id;
  if (a.messageType === 'Update' && a.isEscalated) {
    return `nws:${baseKey}:escalated:${placeId}`;
  }
  return `nws:${baseKey}:${placeId}`;
}

function resolveAlertEligibility(
  sub: ParsedSubscriber,
  event: string,
  severity: string,
): 'extreme' | 'warning' | 'advisory' | null {
  const level = classifyWarningLevel(event, severity);
  if (!matchesWarningTier(level, sub.rules.warningTier)) return null;
  if (sub.quiet && !(level === 'extreme' && sub.rules.quietBypassExtreme)) return null;
  return level;
}

function buildOfficialAlertPush(opts: {
  row: SubscriptionRow;
  place: WatchedPlacePayload;
  level: 'extreme' | 'warning' | 'advisory';
  dedupeKey: string;
  tag: string;
  event: string;
  headline: string;
}): PendingPush {
  const { row, place, level, dedupeKey, tag, event, headline } = opts;
  return {
    priority: level === 'extreme' ? 0 : level === 'warning' ? 1 : 3,
    sub: row,
    dedupeKey,
    ttlDedupMs: 6 * 60 * 60 * 1000,
    urgency: level === 'extreme' || level === 'warning' ? 'high' : 'normal',
    payload: {
      title: `${event} · ${place.name}`,
      body: headline,
      tag,
      lat: place.lat,
      lon: place.lon,
      url: `./#map=8.50/${place.lat.toFixed(3)}/${place.lon.toFixed(3)}`,
    },
  };
}

function collectNwsCandidatesForAlert(
  sub: ParsedSubscriber,
  a: NwsRawAlert,
  zoneMap: Map<string, string[]>,
  candidates: PendingPush[],
): void {
  const { row, places } = sub;
  if (a.bbox && !bboxOverlaps(row.min_lat, row.max_lat, row.min_lon, row.max_lon, a.bbox)) return;
  const level = resolveAlertEligibility(sub, a.event, a.severity);
  if (!level) return;

  for (const place of places) {
    if (!placeMatchesNwsAlert(place, a, zoneMap)) continue;
    candidates.push(
      buildOfficialAlertPush({
        row,
        place,
        level,
        dedupeKey: buildNwsDedupeKey(a, place.id),
        tag: `nws:${a.vtecEventKey ?? a.id}`,
        event: a.event,
        headline: a.headline,
      }),
    );
  }
}

function collectEcccCandidatesForAlert(
  sub: ParsedSubscriber,
  a: EcccRawAlert,
  candidates: PendingPush[],
): void {
  const { row, places } = sub;
  if (!bboxOverlaps(row.min_lat, row.max_lat, row.min_lon, row.max_lon, a.bbox)) return;
  const level = resolveAlertEligibility(sub, a.event, a.severity);
  if (!level) return;

  for (const place of places) {
    if (!bboxOverlaps(place.lat, place.lat, place.lon, place.lon, a.bbox)) continue;
    if (!pointInGeometry(place.lon, place.lat, a.geometry)) continue;
    candidates.push(
      buildOfficialAlertPush({
        row,
        place,
        level,
        dedupeKey: `eccc:${a.id}:${place.id}`,
        tag: `eccc:${a.id}`,
        event: a.event,
        headline: a.headline,
      }),
    );
  }
}

function collectEcccCandidatesForSub(
  sub: ParsedSubscriber,
  ecccAlerts: EcccRawAlert[],
  candidates: PendingPush[],
): void {
  if (!sub.rules.severeWarnings || ecccAlerts.length === 0) return;
  for (const a of ecccAlerts) {
    collectEcccCandidatesForAlert(sub, a, candidates);
  }
}

function collectNwsCandidatesForSub(
  sub: ParsedSubscriber,
  nwsAlerts: NwsRawAlert[],
  zoneMap: Map<string, string[]>,
  candidates: PendingPush[],
): void {
  if (!sub.rules.severeWarnings || nwsAlerts.length === 0) return;
  for (const a of nwsAlerts) {
    collectNwsCandidatesForAlert(sub, a, zoneMap, candidates);
  }
}

function buildPrecipCandidate(
  row: SubscriptionRow,
  place: WatchedPlacePayload,
  rules: PushRulesPayload,
  snap: GridForecastSnapshot,
  mapUrl: string,
): PendingPush | null {
  if (!rules.rainOnset || snap.nextOnsetMin === null) return null;
  const isHeavy = snap.nextPrecipMm >= 0.75;
  if (rules.precipMinIntensity !== 'any' && !isHeavy) return null;
  return {
    priority: 2,
    sub: row,
    dedupeKey: `precip:${place.id}:${snap.nextPrecipWord}`,
    ttlDedupMs: 60 * 60 * 1000,
    urgency: 'normal',
    payload: {
      title: `${isHeavy ? 'Heavy ' : ''}${snap.nextPrecipWord} starting in ~${snap.nextOnsetMin} min · ${place.name}`,
      body: `Detected approaching ${place.name} on Baric's 15-minute hyperlocal forecast.`,
      tag: `precip:${place.id}`,
      lat: place.lat,
      lon: place.lon,
      url: mapUrl,
    },
  };
}

function buildWindCandidate(
  row: SubscriptionRow,
  place: WatchedPlacePayload,
  rules: PushRulesPayload,
  units: 'metric' | 'imperial',
  snap: GridForecastSnapshot,
  mapUrl: string,
): PendingPush | null {
  if (rules.highWindThresholdKmh === null || snap.gustKmh < rules.highWindThresholdKmh) {
    return null;
  }
  const spd =
    units === 'imperial'
      ? `${Math.round(snap.gustKmh * 0.621371)} mph`
      : `${Math.round(snap.gustKmh)} km/h`;
  return {
    priority: 3,
    sub: row,
    dedupeKey: `wind:${place.id}:${rules.highWindThresholdKmh}`,
    ttlDedupMs: 2 * 60 * 60 * 1000,
    urgency: 'normal',
    payload: {
      title: `Wind Gusts ${spd} · ${place.name}`,
      body: `Gusts crossed your alert threshold near ${place.name}.`,
      tag: `wind:${place.id}`,
      lat: place.lat,
      lon: place.lon,
      url: mapUrl,
    },
  };
}

function buildFreezeCandidate(
  row: SubscriptionRow,
  place: WatchedPlacePayload,
  rules: PushRulesPayload,
  units: 'metric' | 'imperial',
  snap: GridForecastSnapshot,
  mapUrl: string,
): PendingPush | null {
  if (!rules.freezeAlert || (snap.tempC > 0 && snap.apparentC > 0)) return null;
  const tStr =
    units === 'imperial'
      ? `${Math.round((snap.tempC * 9) / 5 + 32)}°F`
      : `${Math.round(snap.tempC)}°C`;
  return {
    priority: 4,
    sub: row,
    dedupeKey: `freeze:${place.id}`,
    ttlDedupMs: 4 * 60 * 60 * 1000,
    urgency: 'normal',
    payload: {
      title: `Freezing (${tStr}) · ${place.name}`,
      body: `Temperatures near freezing at ${place.name} — watch for slick spots.`,
      tag: `freeze:${place.id}`,
      lat: place.lat,
      lon: place.lon,
      url: mapUrl,
    },
  };
}

function collectGridCandidatesForPlace(
  row: SubscriptionRow,
  place: WatchedPlacePayload,
  rules: PushRulesPayload,
  units: 'metric' | 'imperial',
  snap: GridForecastSnapshot,
  candidates: PendingPush[],
): void {
  const mapUrl = `./#map=8.50/${place.lat.toFixed(3)}/${place.lon.toFixed(3)}`;
  const precip = buildPrecipCandidate(row, place, rules, snap, mapUrl);
  if (precip) candidates.push(precip);
  const wind = buildWindCandidate(row, place, rules, units, snap, mapUrl);
  if (wind) candidates.push(wind);
  const freeze = buildFreezeCandidate(row, place, rules, units, snap, mapUrl);
  if (freeze) candidates.push(freeze);
}

function buildPushCandidates(
  parsedSubs: ParsedSubscriber[],
  nwsAlerts: NwsRawAlert[],
  ecccAlerts: EcccRawAlert[],
  zoneMap: Map<string, string[]>,
  gridMap: Map<string, GridForecastSnapshot>,
): PendingPush[] {
  const candidates: PendingPush[] = [];
  for (const sub of parsedSubs) {
    collectNwsCandidatesForSub(sub, nwsAlerts, zoneMap, candidates);
    collectEcccCandidatesForSub(sub, ecccAlerts, candidates);
    if (sub.quiet) continue;
    const units = sub.row.units === 'metric' ? 'metric' : 'imperial';
    for (const place of sub.places) {
      const key = `${(Math.round(place.lat * 10) / 10).toFixed(1)},${(Math.round(place.lon * 10) / 10).toFixed(1)}`;
      const snap = gridMap.get(key);
      if (snap) {
        collectGridCandidatesForPlace(sub.row, place, sub.rules, units, snap, candidates);
      }
    }
  }
  return candidates.toSorted((a, b) => a.priority - b.priority);
}

interface DeliveryStats {
  sent: number;
  pruned: number;
  failed: number;
}

async function deliverOneCandidate(
  env: BaricWorkerEnv,
  vapid: VapidConfig,
  item: PendingPush,
  now: number,
  prunedSubIds: Set<string>,
  stats: DeliveryStats,
): Promise<void> {
  try {
    const already = await env.DB.prepare(
      'SELECT 1 AS hit FROM sent_notifications WHERE sub_id = ? AND dedupe_key = ? AND expires_at > ?',
    )
      .bind(item.sub.sub_id, item.dedupeKey, now)
      .first<{ hit: number }>();
    if (already) return;

    const subKeys: PushSubscriptionKeys = {
      endpoint: item.sub.endpoint,
      p256dh: item.sub.p256dh,
      auth: item.sub.auth,
    };

    const res = await sendWebPush(subKeys, item.payload, vapid, {
      urgency: item.urgency,
      ttlSec: item.urgency === 'high' ? 3600 : 1200,
    });

    if (res.ok) {
      stats.sent++;
      const ops: Array<Promise<unknown>> = [
        env.DB.prepare(
          `INSERT INTO sent_notifications (sub_id, dedupe_key, expires_at)
           VALUES (?, ?, ?)
           ON CONFLICT(sub_id, dedupe_key) DO UPDATE SET expires_at = excluded.expires_at`,
        )
          .bind(item.sub.sub_id, item.dedupeKey, now + item.ttlDedupMs)
          .run(),
      ];
      if (item.sub.fail_count > 0) {
        ops.push(
          env.DB.prepare('UPDATE push_subscriptions SET fail_count = 0 WHERE sub_id = ?')
            .bind(item.sub.sub_id)
            .run(),
        );
      }
      await Promise.all(ops);
      return;
    }

    if (res.gone) {
      stats.pruned++;
      prunedSubIds.add(item.sub.sub_id);
      await Promise.all([
        env.DB.prepare('DELETE FROM push_subscriptions WHERE sub_id = ?')
          .bind(item.sub.sub_id)
          .run(),
        env.DB.prepare('DELETE FROM sent_notifications WHERE sub_id = ?')
          .bind(item.sub.sub_id)
          .run(),
      ]);
      return;
    }

    stats.failed++;
    await env.DB.prepare(
      'UPDATE push_subscriptions SET fail_count = fail_count + 1 WHERE sub_id = ?',
    )
      .bind(item.sub.sub_id)
      .run();
    console.error(
      JSON.stringify({
        event: 'webpush_send_failed',
        subId: item.sub.sub_id,
        status: res.status,
        detail: res.detail,
      }),
    );
  } catch (err) {
    stats.failed++;
    console.error(
      JSON.stringify({
        event: 'webpush_candidate_error',
        subId: item.sub.sub_id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

async function deliverCandidates(
  env: BaricWorkerEnv,
  vapid: VapidConfig,
  candidates: PendingPush[],
  maxPush: number,
  now: number,
): Promise<DeliveryStats> {
  const prunedSubIds = new Set<string>();
  const stats: DeliveryStats = { sent: 0, pruned: 0, failed: 0 };

  const step = (startIdx: number): Promise<void> => {
    if (stats.sent >= maxPush) return Promise.resolve();
    let idx = startIdx;
    while (idx < candidates.length && prunedSubIds.has(candidates[idx].sub.sub_id)) {
      idx++;
    }
    if (idx >= candidates.length) return Promise.resolve();
    return deliverOneCandidate(env, vapid, candidates[idx], now, prunedSubIds, stats).then(() =>
      step(idx + 1),
    );
  };

  await step(0);
  return stats;
}

export async function runPushCronTick(env: BaricWorkerEnv): Promise<void> {
  const vapid = getVapidConfig(env);
  if (!vapid) {
    console.log(JSON.stringify({ event: 'cron_push_skip', reason: 'missing_vapid_secrets' }));
    return;
  }

  const now = Date.now();
  await env.DB.prepare('DELETE FROM sent_notifications WHERE expires_at < ?').bind(now).run();

  const subsRes = await env.DB.prepare(
    `SELECT sub_id, endpoint, p256dh, auth, tz_offset_min, units, places_json, rules_json,
            min_lat, max_lat, min_lon, max_lon, fail_count
     FROM push_subscriptions
     WHERE fail_count < 6
     ORDER BY updated_at DESC
     LIMIT 500`,
  ).all<SubscriptionRow>();

  const subs = subsRes.results ?? [];
  if (subs.length === 0) return;

  const maxPush = clampEnvInt(env.MAX_PUSH_PER_TICK, 24, 5, 5000);
  const maxWeatherCells = clampEnvInt(env.MAX_WEATHER_CELLS_PER_TICK, 8, 2, 250);
  const { parsedSubs, anyNeedNws, anyNeedCanada, usZoneCells, gridCells } = parseActiveSubscribers(
    subs,
    maxWeatherCells,
  );

  // 1 global US NWS fetch (alerts + active updates, polygons + zones), optional Canada ECCC fetch,
  // cached NWS zone resolution for US watched cells, and spatially deduplicated Open-Meteo checks
  const [nwsAlerts, ecccAlerts, zoneMap, gridSnapshots] = await Promise.all([
    anyNeedNws ? fetchActiveNwsAlerts() : Promise.resolve([]),
    anyNeedCanada ? fetchActiveEcccAlerts(now) : Promise.resolve([]),
    anyNeedNws
      ? resolveNwsZonesForPlaces(env, usZoneCells, now)
      : Promise.resolve(new Map<string, string[]>()),
    Promise.all(
      Array.from(gridCells.entries()).map(
        async ([key, pt]) => [key, await fetchGridForecast(pt.lat, pt.lon)] as const,
      ),
    ),
  ]);

  const gridMap = new Map<string, GridForecastSnapshot>();
  for (const [key, snap] of gridSnapshots) {
    if (snap) gridMap.set(key, snap);
  }

  const candidates = buildPushCandidates(parsedSubs, nwsAlerts, ecccAlerts, zoneMap, gridMap);
  const stats = await deliverCandidates(env, vapid, candidates, maxPush, now);

  console.log(
    JSON.stringify({
      event: 'cron_push_tick',
      subscribers: parsedSubs.length,
      nwsAlerts: nwsAlerts.length,
      ecccAlerts: ecccAlerts.length,
      usZoneCells: zoneMap.size,
      gridCellsChecked: gridMap.size,
      candidates: candidates.length,
      sent: stats.sent,
      pruned: stats.pruned,
      failed: stats.failed,
    }),
  );
}
