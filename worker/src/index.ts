import {
  isImportablePushPublicKey,
  isPrivateOrForbiddenHost,
  isValidPushEndpoint,
  isValidPushKeys,
  sendWebPush,
  type PushSubscriptionKeys,
  type VapidConfig,
} from './webpush';

export { isPrivateOrForbiddenHost, isValidPushEndpoint, isValidPushKeys };

// Minimal D1-compatible interface so the exact same code runs on Cloudflare Workers D1
// AND locally on Node.js 22+ `node:sqlite` behind a Cloudflare Tunnel!
export interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ success: boolean }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedLike;
}

export interface BaricWorkerEnv {
  DB: D1DatabaseLike;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_JWK: string;
  VAPID_SUBJECT?: string;
  ALERT_WEBHOOK_URL?: string;
  OPS_TOKEN?: string;
  MAX_PUSH_PER_TICK?: string;
  MAX_WEATHER_CELLS_PER_TICK?: string;
}

export interface WorkerCtxLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface WatchedPlacePayload {
  id: string;
  name: string;
  lat: number;
  lon: number;
  muted?: boolean;
}

interface PushRulesPayload {
  enabled: boolean;
  rainOnset: boolean;
  precipMinIntensity: 'any' | 'heavy';
  severeWarnings: boolean;
  warningTier: 'all' | 'warnings' | 'extreme';
  highWindThresholdKmh: number | null;
  freezeAlert: boolean;
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  quietBypassExtreme: boolean;
}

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

const ALLOWED_ORIGINS = new Set([
  'https://baric.app',
  'https://www.baric.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
]);

const WORKER_VERSION = '1.0.0';
const MAX_SUBSCRIBE_BODY_BYTES = 16_384;
const MAX_UNSUBSCRIBE_BODY_BYTES = 2_048;
const MAX_TEST_BODY_BYTES = 4_096;
const MAX_TELEMETRY_BODY_BYTES = 2_048;
const CLIENT_ERROR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ALLOWED_TELEMETRY_KINDS = new Set([
  'js_error',
  'unhandled_rejection',
  'upstream_error',
  'webgl_error',
  'push_error',
  'unknown',
]);

function stripControlChars(input: string): string {
  return input.replace(/[\x00-\x1f\x7f]+/g, ' ');
}

function isOriginAllowed(origin: string | null): boolean {
  return Boolean(origin && ALLOWED_ORIGINS.has(origin));
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin');
  const headers: Record<string, string> = {
    Vary: 'Origin',
  };
  if (isOriginAllowed(origin)) {
    headers['Access-Control-Allow-Origin'] = origin!;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

function jsonRes(
  request: Request,
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...corsHeaders(request),
      ...extraHeaders,
    },
  });
}

type BoundedJsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: 'too_large' | 'invalid' };

async function readBoundedJson<T extends Record<string, unknown>>(
  request: Request,
  maxBytes: number,
): Promise<BoundedJsonResult<T>> {
  const clHeader = request.headers.get('Content-Length');
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0) return { ok: false, reason: 'invalid' };
    if (cl > maxBytes) return { ok: false, reason: 'too_large' };
  }
  if (!request.body) return { ok: false, reason: 'invalid' };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, reason: 'invalid' };
  }

  if (total === 0) return { ok: false, reason: 'invalid' };

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(merged));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, data: parsed as T };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function verifyBearerSecret(provided: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const viewA = new Uint8Array(a);
  const viewB = new Uint8Array(b);
  if (viewA.length !== viewB.length) return false;
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) diff |= viewA[i] ^ viewB[i];
  return diff === 0;
}

export function sanitizePlaces(raw: unknown): WatchedPlacePayload[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchedPlacePayload[] = [];
  const seenIds = new Set<string>();
  const scanLimit = Math.min(raw.length, 32);
  for (let i = 0; i < scanLimit; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.lat !== 'number' || typeof r.lon !== 'number') continue;
    const lat = r.lat;
    const lon = r.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (Math.abs(lat) > 85 || Math.abs(lon) > 180) continue;
    const rawName = typeof r.name === 'string' ? r.name : 'Saved Place';
    const name = stripControlChars(rawName).trim().slice(0, 64) || 'Saved Place';
    const fallbackId = `${lat.toFixed(3)},${lon.toFixed(3)}`;
    const rawId = typeof r.id === 'string' ? r.id : fallbackId;
    const id = stripControlChars(rawId).trim().slice(0, 64) || fallbackId;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({
      id,
      name,
      lat: Math.round(lat * 1000) / 1000,
      lon: Math.round(lon * 1000) / 1000,
      muted: Boolean(r.muted),
    });
    if (out.length >= 6) break;
  }
  return out;
}

export function sanitizeRules(raw: unknown): PushRulesPayload {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const tier =
    r.warningTier === 'all' || r.warningTier === 'warnings' || r.warningTier === 'extreme'
      ? r.warningTier
      : 'warnings';
  const precipMin = r.precipMinIntensity === 'heavy' ? 'heavy' : 'any';
  const wind =
    r.highWindThresholdKmh === 48 ||
    r.highWindThresholdKmh === 64 ||
    r.highWindThresholdKmh === 80
      ? r.highWindThresholdKmh
      : null;
  const qStart =
    typeof r.quietStartHour === 'number' && Number.isFinite(r.quietStartHour)
      ? Math.max(0, Math.min(23, Math.floor(r.quietStartHour)))
      : 22;
  const qEnd =
    typeof r.quietEndHour === 'number' && Number.isFinite(r.quietEndHour)
      ? Math.max(0, Math.min(23, Math.floor(r.quietEndHour)))
      : 7;

  return {
    enabled: r.enabled !== false,
    rainOnset: r.rainOnset !== false,
    precipMinIntensity: precipMin,
    severeWarnings: r.severeWarnings !== false,
    warningTier: tier,
    highWindThresholdKmh: wind,
    freezeAlert: Boolean(r.freezeAlert),
    quietHoursEnabled: Boolean(r.quietHoursEnabled),
    quietStartHour: qStart,
    quietEndHour: qEnd,
    quietBypassExtreme: r.quietBypassExtreme !== false,
  };
}

export function sanitizeTelemetryPayload(raw: unknown): {
  kind: string;
  provider: string | null;
  message: string;
  appVersion: string;
} {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawKind = typeof body.kind === 'string' ? body.kind.trim().slice(0, 48) : 'unknown';
  const kind = ALLOWED_TELEMETRY_KINDS.has(rawKind) ? rawKind : 'unknown';
  const rawProvider =
    typeof body.provider === 'string'
      ? stripControlChars(body.provider)
          .replace(/[^a-zA-Z0-9._/-]/g, '')
          .slice(0, 48)
      : '';
  const provider = rawProvider || null;
  // Strip control chars, query strings, and coordinate-like decimals for strict zero-PII hygiene
  const rawMessage = typeof body.message === 'string' ? body.message : '';
  const message = stripControlChars(rawMessage)
    .replace(/\?[^\s]*/g, '')
    .replace(/-?\d{1,3}\.\d{3,}/g, '<num>')
    .trim()
    .slice(0, 240);
  const rawVersion =
    typeof body.appVersion === 'string'
      ? stripControlChars(body.appVersion)
          .replace(/[^a-zA-Z0-9._+-]/g, '')
          .slice(0, 32)
      : '';
  const appVersion = rawVersion || 'unknown';
  return { kind, provider, message, appVersion };
}

export function isValidWebhookUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl.length > 1024 || /[\s\x00-\x1f\x7f]/.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port !== '' && u.port !== '443') return false;
    return !isPrivateOrForbiddenHost(u.hostname);
  } catch {
    return false;
  }
}

function isQuietLocalHour(rules: PushRulesPayload, tzOffsetMin: number): boolean {
  if (!rules.quietHoursEnabled) return false;
  // JS Date.getTimezoneOffset() returns UTC - local in minutes (e.g. EST = +300)
  const localMs = Date.now() - tzOffsetMin * 60_000;
  const hr = new Date(localMs).getUTCHours();
  const { quietStartHour: start, quietEndHour: end } = rules;
  if (start === end) return false;
  if (start < end) return hr >= start && hr < end;
  return hr >= start || hr < end;
}

function pointInRing(x: number, y: number, ring: number[][]): boolean {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i];
    const pj = ring[j];
    if (!Array.isArray(pi) || !Array.isArray(pj)) continue;
    const xi = pi[0];
    const yi = pi[1];
    const xj = pj[0];
    const yj = pj[1];
    if (
      typeof xi !== 'number' ||
      typeof yi !== 'number' ||
      typeof xj !== 'number' ||
      typeof yj !== 'number'
    ) {
      continue;
    }
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

interface GeoGeom {
  type: string;
  coordinates: unknown;
}

function pointInGeometry(lon: number, lat: number, geom: GeoGeom | null | undefined): boolean {
  if (!geom) return false;
  if (geom.type === 'Polygon') {
    const rings = geom.coordinates as number[][][];
    if (!Array.isArray(rings) || !rings.length || !pointInRing(lon, lat, rings[0])) return false;
    for (let i = 1; i < rings.length; i++) {
      if (pointInRing(lon, lat, rings[i])) return false;
    }
    return true;
  }
  if (geom.type === 'MultiPolygon') {
    const polys = geom.coordinates as number[][][][];
    if (!Array.isArray(polys)) return false;
    return polys.some((rings) => {
      if (!Array.isArray(rings) || !rings.length || !pointInRing(lon, lat, rings[0])) return false;
      for (let i = 1; i < rings.length; i++) {
        if (pointInRing(lon, lat, rings[i])) return false;
      }
      return true;
    });
  }
  return false;
}

function geometryBbox(geom: GeoGeom): [number, number, number, number] | null {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const scan = (coords: unknown, depth: number) => {
    if (depth > 6 || !Array.isArray(coords) || coords.length === 0) return;
    if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      const lon = coords[0] as number;
      const lat = coords[1] as number;
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      return;
    }
    for (const c of coords) scan(c, depth + 1);
  };
  scan(geom.coordinates, 0);
  if (!Number.isFinite(minLon)) return null;
  return [minLat, maxLat, minLon, maxLon];
}

function getVapidConfig(env: BaricWorkerEnv): VapidConfig | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return null;
  return {
    publicKeyB64Url: env.VAPID_PUBLIC_KEY,
    privateJwkJson: env.VAPID_PRIVATE_JWK,
    subject: env.VAPID_SUBJECT || 'mailto:alerts@baric.app',
  };
}

// =========================================================================
// Synthetic Upstream Health Probes (Cloudflare Workers Observability + D1)
// =========================================================================

const UPSTREAM_PROBES: Array<{
  id: string;
  url: string;
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
}> = [
  {
    id: 'noaa-opengeo',
    url: 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?service=WMS&version=1.3.0&request=GetCapabilities',
    method: 'HEAD',
  },
  {
    id: 'iem-nexrad',
    url: 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/4/4/6.png',
    method: 'HEAD',
  },
  {
    id: 'realearth-ssec',
    url: 'https://realearth.ssec.wisc.edu/api/times?products=globalir,G19-ABI-CONUS-geo-color',
    method: 'GET',
  },
  {
    id: 'nws-alerts',
    url: 'https://api.weather.gov/alerts/active/count',
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'BaricWeatherOps/1.0 (https://baric.app, alerts@baric.app)',
    },
  },
  {
    id: 'open-meteo',
    url: 'https://api.open-meteo.com/v1/forecast?latitude=40.71&longitude=-74.01&current=temperature_2m',
    method: 'GET',
  },
  {
    id: 'eox-sentinel2',
    url: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/GoogleMapsCompatible/4/4/6.jpg',
    method: 'HEAD',
  },
  {
    id: 'usgs-imagery',
    url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/10/385/301',
    method: 'HEAD',
  },
  {
    id: 'nasa-gibs',
    url: 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/GoogleMapsCompatible_Level8/4/4/6.png',
    method: 'HEAD',
  },
];

async function runUpstreamHealthProbes(env: BaricWorkerEnv): Promise<
  Array<{ provider: string; ok: boolean; status: number; latencyMs: number; detail: string }>
> {
  const now = Date.now();
  const prevRows = await env.DB.prepare(
    'SELECT provider, consecutive_fails FROM upstream_health',
  ).all<{ provider: string; consecutive_fails: number }>();
  const prevFails = new Map<string, number>();
  for (const r of prevRows.results ?? []) {
    prevFails.set(r.provider, r.consecutive_fails);
  }

  const results = await Promise.all(
    UPSTREAM_PROBES.map(async (p) => {
      const t0 = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7500);
      try {
        const res = await fetch(p.url, {
          method: p.method ?? 'HEAD',
          headers: {
            'User-Agent': 'BaricWeatherOps/1.0 (https://baric.app, alerts@baric.app)',
            ...(p.headers ?? {}),
          },
          signal: ctrl.signal,
        });
        // Consume/cancel body promptly to avoid leaking connections
        await res.body?.cancel().catch(() => {});
        const ok = res.status >= 200 && res.status < 400;
        return {
          provider: p.id,
          ok,
          status: res.status,
          latencyMs: Date.now() - t0,
          detail: ok ? 'ok' : `HTTP ${res.status}`,
        };
      } catch (err) {
        return {
          provider: p.id,
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          detail: err instanceof Error ? err.message.slice(0, 120) : 'fetch_error',
        };
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  const degraded: Array<{ provider: string; status: number; detail: string; consecutiveFails: number }> = [];

  for (const r of results) {
    const nextFails = r.ok ? 0 : (prevFails.get(r.provider) ?? 0) + 1;
    try {
      await env.DB.prepare(
        `INSERT INTO upstream_health (provider, ok, status_code, latency_ms, detail, consecutive_fails, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           ok = excluded.ok,
           status_code = excluded.status_code,
           latency_ms = excluded.latency_ms,
           detail = excluded.detail,
           consecutive_fails = excluded.consecutive_fails,
           checked_at = excluded.checked_at`,
      )
        .bind(r.provider, r.ok ? 1 : 0, r.status, r.latencyMs, r.detail, nextFails, now)
        .run();
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'upstream_health_db_write_error',
          provider: r.provider,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }

    if (!r.ok) {
      degraded.push({
        provider: r.provider,
        status: r.status,
        detail: r.detail,
        consecutiveFails: nextFails,
      });
    }
  }

  if (degraded.length > 0) {
    // Emits structured ERROR log into Cloudflare Workers Observability Logs & Real-Time Issues!
    console.error(
      JSON.stringify({
        event: 'upstream_health_degraded',
        degradedCount: degraded.length,
        degraded,
        checkedAt: now,
      }),
    );

    // Optional external webhook alert on sustained failures (consecutiveFails >= 2)
    const sustained = degraded.filter((d) => d.consecutiveFails >= 2);
    if (env.ALERT_WEBHOOK_URL && isValidWebhookUrl(env.ALERT_WEBHOOK_URL) && sustained.length > 0) {
      const summary = sustained
        .map((s) => `${s.provider} (${s.detail}, fails=${s.consecutiveFails})`)
        .join(', ');
      const whCtrl = new AbortController();
      const whTimer = setTimeout(() => whCtrl.abort(), 5000);
      try {
        const whRes = await fetch(env.ALERT_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: `[Baric Ops] Upstream outage detected: ${summary}`,
            text: `[Baric Ops] Upstream outage detected: ${summary}`,
            event: 'upstream_health_degraded',
            sustained,
          }),
          redirect: 'manual',
          signal: whCtrl.signal,
        });
        await whRes.body?.cancel().catch(() => {});
      } catch {
        // Never allow webhook alert outage to break health probes
      } finally {
        clearTimeout(whTimer);
      }
    }
  } else {
    console.log(
      JSON.stringify({
        event: 'upstream_health_ok',
        checked: results.length,
        maxLatencyMs: results.length > 0 ? Math.max(...results.map((r) => r.latencyMs)) : 0,
      }),
    );
  }

  return results;
}

// =========================================================================
// Spatially-Grouped 5-Minute Closed-App Web Push Cron Evaluator
// =========================================================================

interface NwsRawAlert {
  id: string;
  event: string;
  severity: string;
  headline: string;
  bbox: [number, number, number, number];
  geometry: GeoGeom;
}

async function fetchActiveNwsPolygons(): Promise<NwsRawAlert[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(
      'https://api.weather.gov/alerts/active?status=actual&message_type=alert',
      {
        headers: {
          Accept: 'application/geo+json',
          'User-Agent': 'BaricWeatherOps/1.0 (https://baric.app, alerts@baric.app)',
        },
        signal: ctrl.signal,
      },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return [];
    }
    const json = (await res.json()) as {
      features?: Array<{
        id?: string;
        geometry?: GeoGeom | null;
        properties?: { id?: string; event?: string; severity?: string; headline?: string };
      }>;
    };
    const out: NwsRawAlert[] = [];
    for (const f of json.features ?? []) {
      if (!f.geometry || !f.properties?.event) continue;
      const bbox = geometryBbox(f.geometry);
      if (!bbox) continue;
      out.push({
        id: f.properties.id ?? f.id ?? '',
        event: f.properties.event,
        severity: f.properties.severity ?? 'Unknown',
        headline: f.properties.headline ?? f.properties.event,
        bbox,
        geometry: f.geometry,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function classifyWarningLevel(event: string, severity: string): 'extreme' | 'warning' | 'advisory' {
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

function matchesWarningTier(
  level: 'extreme' | 'warning' | 'advisory',
  tier: PushRulesPayload['warningTier'],
): boolean {
  if (tier === 'extreme') return level === 'extreme';
  if (tier === 'warnings') return level === 'extreme' || level === 'warning';
  return true;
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
        rain?: number[];
        snowfall?: number[];
        weather_code?: number[];
      };
    };
    if (!d.current) return null;
    const pArr = d.minutely_15?.precipitation ?? [];
    const sArr = d.minutely_15?.snowfall ?? [];
    const cArr = d.minutely_15?.weather_code ?? [];
    const nowWet = (d.current.precipitation ?? 0) >= 0.08 || (pArr[0] ?? 0) >= 0.08;

    let nextOnsetMin: number | null = null;
    let nextPrecipMm = 0;
    let nextPrecipWord = 'Rain';
    if (!nowWet) {
      for (let i = 1; i <= 2; i++) {
        const mm = Math.max(pArr[i] ?? 0, (sArr[i] ?? 0) * 0.8);
        if (mm >= 0.08) {
          nextOnsetMin = i * 15;
          nextPrecipMm = mm;
          const code = cArr[i] ?? 0;
          if (code === 56 || code === 57 || code === 66 || code === 67) {
            nextPrecipWord = 'Freezing rain';
          } else if ((sArr[i] ?? 0) > 0.02 || (code >= 71 && code <= 77) || code === 85 || code === 86) {
            nextPrecipWord = 'Snow';
          } else {
            nextPrecipWord = 'Rain';
          }
          break;
        }
      }
    }

    return {
      tempC: d.current.temperature_2m ?? 10,
      apparentC: d.current.apparent_temperature ?? d.current.temperature_2m ?? 10,
      gustKmh: d.current.wind_gusts_10m ?? 0,
      precipNowMm: d.current.precipitation ?? 0,
      nextOnsetMin,
      nextPrecipMm,
      nextPrecipWord,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function runPushCronTick(env: BaricWorkerEnv): Promise<void> {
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
  if (subs.length === 0) {
    return;
  }

  const rawMaxPush = Number(env.MAX_PUSH_PER_TICK ?? '28');
  const maxPush = Number.isFinite(rawMaxPush)
    ? Math.max(5, Math.min(5000, Math.floor(rawMaxPush)))
    : 28;
  const rawMaxWeatherCells = Number(env.MAX_WEATHER_CELLS_PER_TICK ?? '8');
  const maxWeatherCells = Number.isFinite(rawMaxWeatherCells)
    ? Math.max(2, Math.min(250, Math.floor(rawMaxWeatherCells)))
    : 8;

  // Parse active subscribers and collect unique 0.1° (~10 km) weather grid cells
  const parsedSubs: Array<{
    row: SubscriptionRow;
    places: WatchedPlacePayload[];
    rules: PushRulesPayload;
    quiet: boolean;
  }> = [];

  let anyNeedNws = false;
  const gridCells = new Map<string, { lat: number; lon: number }>();

  for (const row of subs) {
    try {
      if (!isValidPushEndpoint(row.endpoint) || !isValidPushKeys(row.p256dh, row.auth)) {
        continue;
      }
      const rules = sanitizeRules(JSON.parse(row.rules_json));
      if (!rules.enabled) continue;
      const places = sanitizePlaces(JSON.parse(row.places_json)).filter((p) => !p.muted);
      if (places.length === 0) continue;

      const quiet = isQuietLocalHour(rules, row.tz_offset_min);
      parsedSubs.push({ row, places, rules, quiet });

      if (rules.severeWarnings && row.max_lat >= 17 && row.min_lat <= 72 && row.min_lon <= -64) {
        anyNeedNws = true;
      }

      if (!quiet && (rules.rainOnset || rules.highWindThresholdKmh !== null || rules.freezeAlert)) {
        for (const p of places) {
          const gLat = Math.round(p.lat * 10) / 10;
          const gLon = Math.round(p.lon * 10) / 10;
          const key = `${gLat.toFixed(1)},${gLon.toFixed(1)}`;
          if (!gridCells.has(key) && gridCells.size < maxWeatherCells) {
            gridCells.set(key, { lat: gLat, lon: gLon });
          }
        }
      }
    } catch {
      // Skip malformed row
    }
  }

  // 1 global NWS fetch + spatially deduplicated 10 km Open-Meteo grid checks
  const [nwsAlerts, gridSnapshots] = await Promise.all([
    anyNeedNws ? fetchActiveNwsPolygons() : Promise.resolve([]),
    Promise.all(
      Array.from(gridCells.entries()).map(async ([key, pt]) => [
        key,
        await fetchGridForecast(pt.lat, pt.lon),
      ] as const),
    ),
  ]);

  const gridMap = new Map<string, GridForecastSnapshot>();
  for (const [key, snap] of gridSnapshots) {
    if (snap) gridMap.set(key, snap);
  }

  // Queue candidate pushes prioritized Extreme -> Warning -> Precip -> Advisory
  interface PendingPush {
    priority: number;
    sub: SubscriptionRow;
    dedupeKey: string;
    ttlDedupMs: number;
    urgency: 'high' | 'normal';
    payload: Record<string, unknown>;
  }
  const candidates: PendingPush[] = [];

  for (const { row, places, rules, quiet } of parsedSubs) {
    const units = row.units === 'metric' ? 'metric' : 'imperial';

    // A. NWS Official Severe Alerts (1 global fetch -> fast bbox + PIP match!)
    if (rules.severeWarnings && nwsAlerts.length > 0) {
      for (const a of nwsAlerts) {
        const [aMinLat, aMaxLat, aMinLon, aMaxLon] = a.bbox;
        if (
          row.max_lat < aMinLat ||
          row.min_lat > aMaxLat ||
          row.max_lon < aMinLon ||
          row.min_lon > aMaxLon
        ) {
          continue;
        }
        const level = classifyWarningLevel(a.event, a.severity);
        if (!matchesWarningTier(level, rules.warningTier)) continue;
        if (quiet && !(level === 'extreme' && rules.quietBypassExtreme)) continue;

        for (const place of places) {
          if (
            place.lat < aMinLat ||
            place.lat > aMaxLat ||
            place.lon < aMinLon ||
            place.lon > aMaxLon
          ) {
            continue;
          }
          if (!pointInGeometry(place.lon, place.lat, a.geometry)) continue;
          candidates.push({
            priority: level === 'extreme' ? 0 : level === 'warning' ? 1 : 3,
            sub: row,
            dedupeKey: `nws:${a.id}:${place.id}`,
            ttlDedupMs: 6 * 60 * 60 * 1000,
            urgency: level === 'extreme' || level === 'warning' ? 'high' : 'normal',
            payload: {
              title: `${a.event} · ${place.name}`,
              body: a.headline,
              tag: `nws:${a.id}`,
              lat: place.lat,
              lon: place.lon,
              url: `./#map=8.50/${place.lat.toFixed(3)}/${place.lon.toFixed(3)}`,
            },
          });
        }
      }
    }

    // B. Hyperlocal Grid Checks (Rain Onset, High Wind Gusts, Freeze)
    if (!quiet) {
      for (const place of places) {
        const key = `${(Math.round(place.lat * 10) / 10).toFixed(1)},${(Math.round(place.lon * 10) / 10).toFixed(1)}`;
        const snap = gridMap.get(key);
        if (!snap) continue;

        if (rules.rainOnset && snap.nextOnsetMin !== null) {
          const isHeavy = snap.nextPrecipMm >= 0.75;
          if (rules.precipMinIntensity === 'any' || isHeavy) {
            candidates.push({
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
                url: `./#map=8.50/${place.lat.toFixed(3)}/${place.lon.toFixed(3)}`,
              },
            });
          }
        }

        if (rules.highWindThresholdKmh !== null && snap.gustKmh >= rules.highWindThresholdKmh) {
          const spd =
            units === 'imperial'
              ? `${Math.round(snap.gustKmh * 0.621371)} mph`
              : `${Math.round(snap.gustKmh)} km/h`;
          candidates.push({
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
              url: `./#map=8.50/${place.lat.toFixed(3)}/${place.lon.toFixed(3)}`,
            },
          });
        }

        if (rules.freezeAlert && (snap.tempC <= 0 || snap.apparentC <= 0)) {
          const tStr =
            units === 'imperial'
              ? `${Math.round((snap.tempC * 9) / 5 + 32)}°F`
              : `${Math.round(snap.tempC)}°C`;
          candidates.push({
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
              url: `./#map=8.50/${place.lat.toFixed(3)}/${place.lon.toFixed(3)}`,
            },
          });
        }
      }
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);

  let sentCount = 0;
  let prunedCount = 0;
  let failedCount = 0;
  const prunedSubIds = new Set<string>();

  for (const item of candidates) {
    if (sentCount >= maxPush) break;
    if (prunedSubIds.has(item.sub.sub_id)) continue;

    try {
      const already = await env.DB.prepare(
        'SELECT 1 AS hit FROM sent_notifications WHERE sub_id = ? AND dedupe_key = ? AND expires_at > ?',
      )
        .bind(item.sub.sub_id, item.dedupeKey, now)
        .first<{ hit: number }>();
      if (already) continue;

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
        sentCount++;
        await env.DB.prepare(
          `INSERT INTO sent_notifications (sub_id, dedupe_key, expires_at)
           VALUES (?, ?, ?)
           ON CONFLICT(sub_id, dedupe_key) DO UPDATE SET expires_at = excluded.expires_at`,
        )
          .bind(item.sub.sub_id, item.dedupeKey, now + item.ttlDedupMs)
          .run();
        if (item.sub.fail_count > 0) {
          await env.DB.prepare('UPDATE push_subscriptions SET fail_count = 0 WHERE sub_id = ?')
            .bind(item.sub.sub_id)
            .run();
        }
      } else if (res.gone) {
        prunedCount++;
        prunedSubIds.add(item.sub.sub_id);
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE sub_id = ?')
          .bind(item.sub.sub_id)
          .run();
        await env.DB.prepare('DELETE FROM sent_notifications WHERE sub_id = ?')
          .bind(item.sub.sub_id)
          .run();
      } else {
        failedCount++;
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
      }
    } catch (err) {
      failedCount++;
      console.error(
        JSON.stringify({
          event: 'webpush_candidate_error',
          subId: item.sub.sub_id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  console.log(
    JSON.stringify({
      event: 'cron_push_tick',
      subscribers: parsedSubs.length,
      nwsAlerts: nwsAlerts.length,
      gridCellsChecked: gridMap.size,
      candidates: candidates.length,
      sent: sentCount,
      pruned: prunedCount,
      failed: failedCount,
    }),
  );
}

// =========================================================================
// Worker Fetch + Scheduled Handlers
// =========================================================================

export default {
  async fetch(request: Request, env: BaricWorkerEnv, _ctx: WorkerCtxLike): Promise<Response> {
    if (request.method === 'OPTIONS') {
      const origin = request.headers.get('Origin');
      if (origin && !isOriginAllowed(origin)) {
        return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
      }
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // 1. Operational Health & Autonomous Status Endpoint
      if (request.method === 'GET' && (path === '/v1/health' || path === '/')) {
        let [upstreams, errors, subCount] = await Promise.all([
          env.DB.prepare(
            'SELECT provider, ok, status_code, latency_ms, detail, consecutive_fails, checked_at FROM upstream_health ORDER BY provider ASC',
          ).all(),
          env.DB.prepare(
            'SELECT fingerprint, kind, provider, message, app_version, count, last_seen FROM client_error_agg WHERE last_seen > ? ORDER BY last_seen DESC LIMIT 15',
          )
            .bind(Date.now() - 24 * 60 * 60 * 1000)
            .all(),
          env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE fail_count < 6').first<{
            n: number;
          }>(),
        ]);

        // Bootstrap initial upstream probes once on fresh DB so health is populated immediately
        if ((upstreams.results ?? []).length === 0) {
          try {
            await runUpstreamHealthProbes(env);
            upstreams = await env.DB.prepare(
              'SELECT provider, ok, status_code, latency_ms, detail, consecutive_fails, checked_at FROM upstream_health ORDER BY provider ASC',
            ).all();
          } catch (err) {
            console.error(
              JSON.stringify({
                event: 'health_bootstrap_probe_error',
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        }

        const upstreamRows = (upstreams.results ?? []) as Array<{ ok: number; provider: string }>;
        const allOk = upstreamRows.length > 0 && upstreamRows.every((u) => u.ok === 1);
        return jsonRes(
          request,
          {
            service: 'baric-api',
            version: WORKER_VERSION,
            ok: upstreamRows.length === 0 ? true : allOk,
            pushConfigured: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK),
            activePushSubscribers: subCount?.n ?? 0,
            upstreams: upstreams.results ?? [],
            recentClientErrors24h: errors.results ?? [],
          },
          200,
          { 'Cache-Control': 'public, max-age=30' },
        );
      }

      // 2. Public VAPID Application Server Key for Browser PushManager.subscribe()
      if (request.method === 'GET' && path === '/v1/push/vapid-public-key') {
        if (!env.VAPID_PUBLIC_KEY) {
          return jsonRes(request, { error: 'Web Push not configured' }, 503);
        }
        return jsonRes(
          request,
          { publicKey: env.VAPID_PUBLIC_KEY },
          200,
          { 'Cache-Control': 'public, max-age=3600' },
        );
      }

      // 3. Upsert Anonymous Closed-App Push Subscription + Watched Places + Configurable Rules
      if (request.method === 'POST' && path === '/v1/push/subscribe') {
        const parsed = await readBoundedJson<{
          subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
          places?: unknown;
          rules?: unknown;
          tzOffsetMin?: number;
          units?: string;
        }>(request, MAX_SUBSCRIBE_BODY_BYTES);
        if (!parsed.ok) {
          return jsonRes(
            request,
            { error: parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON payload' },
            parsed.reason === 'too_large' ? 413 : 400,
          );
        }
        const body = parsed.data;

        const endpoint = typeof body.subscription?.endpoint === 'string' ? body.subscription.endpoint : '';
        const p256dh = typeof body.subscription?.keys?.p256dh === 'string' ? body.subscription.keys.p256dh : '';
        const auth = typeof body.subscription?.keys?.auth === 'string' ? body.subscription.keys.auth : '';

        if (
          !isValidPushEndpoint(endpoint) ||
          !isValidPushKeys(p256dh, auth) ||
          !(await isImportablePushPublicKey(p256dh))
        ) {
          return jsonRes(request, { error: 'Invalid Web Push subscription payload' }, 400);
        }

        const places = sanitizePlaces(body.places);
        const rules = sanitizeRules(body.rules);
        const tzOffsetMin =
          typeof body.tzOffsetMin === 'number' && Number.isFinite(body.tzOffsetMin)
            ? Math.max(-840, Math.min(840, Math.round(body.tzOffsetMin)))
            : 0;
        const units = body.units === 'metric' ? 'metric' : 'imperial';

        let minLat = 90;
        let maxLat = -90;
        let minLon = 180;
        let maxLon = -180;
        for (const p of places) {
          if (p.lat < minLat) minLat = p.lat;
          if (p.lat > maxLat) maxLat = p.lat;
          if (p.lon < minLon) minLon = p.lon;
          if (p.lon > maxLon) maxLon = p.lon;
        }
        if (places.length === 0) {
          minLat = 0;
          maxLat = 0;
          minLon = 0;
          maxLon = 0;
        }

        const subId = (await sha256Hex(endpoint)).slice(0, 32);
        const now = Date.now();

        await env.DB.prepare(
          `INSERT INTO push_subscriptions (
             sub_id, endpoint, p256dh, auth, tz_offset_min, units,
             places_json, rules_json, min_lat, max_lat, min_lon, max_lon,
             fail_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
           ON CONFLICT(sub_id) DO UPDATE SET
             endpoint = excluded.endpoint,
             p256dh = excluded.p256dh,
             auth = excluded.auth,
             tz_offset_min = excluded.tz_offset_min,
             units = excluded.units,
             places_json = excluded.places_json,
             rules_json = excluded.rules_json,
             min_lat = excluded.min_lat,
             max_lat = excluded.max_lat,
             min_lon = excluded.min_lon,
             max_lon = excluded.max_lon,
             fail_count = 0,
             updated_at = excluded.updated_at`,
        )
          .bind(
            subId,
            endpoint,
            p256dh,
            auth,
            tzOffsetMin,
            units,
            JSON.stringify(places),
            JSON.stringify(rules),
            minLat,
            maxLat,
            minLon,
            maxLon,
            now,
            now,
          )
          .run();

        console.log(
          JSON.stringify({
            event: 'push_subscribed',
            subId,
            placesCount: places.length,
            warningTier: rules.warningTier,
            rainOnset: rules.rainOnset,
          }),
        );
        return jsonRes(request, { ok: true, subId, watchedPlaces: places.length });
      }

      // 4. Unsubscribe Closed-App Push
      if (request.method === 'POST' && path === '/v1/push/unsubscribe') {
        const parsed = await readBoundedJson<{ endpoint?: string }>(
          request,
          MAX_UNSUBSCRIBE_BODY_BYTES,
        );
        if (!parsed.ok) {
          return jsonRes(
            request,
            { error: parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON payload' },
            parsed.reason === 'too_large' ? 413 : 400,
          );
        }
        const endpoint = typeof parsed.data.endpoint === 'string' ? parsed.data.endpoint : '';
        if (!isValidPushEndpoint(endpoint)) {
          return jsonRes(request, { error: 'Invalid endpoint' }, 400);
        }
        const subId = (await sha256Hex(endpoint)).slice(0, 32);
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE sub_id = ?').bind(subId).run();
        await env.DB.prepare('DELETE FROM sent_notifications WHERE sub_id = ?').bind(subId).run();
        return jsonRes(request, { ok: true });
      }

      // 5. Real End-to-End Encrypted Test Push (through APNs / FCM / Autopush / WNS)
      if (request.method === 'POST' && path === '/v1/push/test') {
        const vapid = getVapidConfig(env);
        if (!vapid) {
          return jsonRes(request, { error: 'Web Push not configured' }, 503);
        }
        const parsed = await readBoundedJson<{
          subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
          placeName?: string;
          lat?: number;
          lon?: number;
        }>(request, MAX_TEST_BODY_BYTES);
        if (!parsed.ok) {
          return jsonRes(
            request,
            { error: parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON payload' },
            parsed.reason === 'too_large' ? 413 : 400,
          );
        }
        const body = parsed.data;

        const endpoint = typeof body.subscription?.endpoint === 'string' ? body.subscription.endpoint : '';
        const p256dh = typeof body.subscription?.keys?.p256dh === 'string' ? body.subscription.keys.p256dh : '';
        const auth = typeof body.subscription?.keys?.auth === 'string' ? body.subscription.keys.auth : '';
        if (
          !isValidPushEndpoint(endpoint) ||
          !isValidPushKeys(p256dh, auth) ||
          !(await isImportablePushPublicKey(p256dh))
        ) {
          return jsonRes(request, { error: 'Invalid subscription' }, 400);
        }

        const rawPlace = typeof body.placeName === 'string' ? body.placeName : 'Baric';
        const placeName = stripControlChars(rawPlace).trim().slice(0, 64) || 'Baric';
        const lat =
          typeof body.lat === 'number' && Number.isFinite(body.lat) && Math.abs(body.lat) <= 85
            ? Math.round(body.lat * 1000) / 1000
            : 40.713;
        const lon =
          typeof body.lon === 'number' && Number.isFinite(body.lon) && Math.abs(body.lon) <= 180
            ? Math.round(body.lon * 1000) / 1000
            : -74.006;

        const sendRes = await sendWebPush(
          { endpoint, p256dh, auth },
          {
            title: `Baric Background Push Active · ${placeName}`,
            body: 'End-to-end encrypted push verified — alerts will arrive even when Baric is closed.',
            tag: 'baric-push-test',
            lat,
            lon,
            url: `./#map=8.50/${lat.toFixed(3)}/${lon.toFixed(3)}`,
          },
          vapid,
          { urgency: 'high', ttlSec: 300 },
        );

        console.log(
          JSON.stringify({
            event: 'push_test_sent',
            ok: sendRes.ok,
            status: sendRes.status,
            gone: sendRes.gone,
            detail: sendRes.ok ? undefined : sendRes.detail,
          }),
        );
        const safeDetail = sendRes.ok
          ? undefined
          : sendRes.gone
            ? 'Push subscription expired — please re-enable background push'
            : sendRes.status > 0
              ? `Push service rejected request (HTTP ${sendRes.status})`
              : 'Push delivery failed';
        return jsonRes(
          request,
          { ok: sendRes.ok, status: sendRes.status, gone: sendRes.gone, detail: safeDetail },
          sendRes.ok ? 200 : 502,
        );
      }

      // 6. Anonymous Client Error & Upstream Failure Telemetry -> Cloudflare Workers Observability + D1
      if (request.method === 'POST' && path === '/v1/telemetry') {
        const parsed = await readBoundedJson<Record<string, unknown>>(
          request,
          MAX_TELEMETRY_BODY_BYTES,
        );
        if (!parsed.ok) {
          return jsonRes(
            request,
            { error: parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON payload' },
            parsed.reason === 'too_large' ? 413 : 400,
          );
        }

        const { kind, provider, message, appVersion } = sanitizeTelemetryPayload(parsed.data);
        if (!message) {
          return jsonRes(request, { ok: true, ignored: true }, 202);
        }

        const fingerprint = (await sha256Hex(`${kind}|${provider ?? ''}|${message.slice(0, 120)}`)).slice(0, 24);
        const now = Date.now();

        await env.DB.prepare(
          `INSERT INTO client_error_agg (fingerprint, kind, provider, message, app_version, count, first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(fingerprint) DO UPDATE SET
             count = client_error_agg.count + 1,
             app_version = excluded.app_version,
             last_seen = excluded.last_seen`,
        )
          .bind(fingerprint, kind, provider, message, appVersion, now, now)
          .run();

        // Structured error log flows directly into Cloudflare Workers Observability Logs & Issues!
        console.error(
          JSON.stringify({
            event: 'baric_client_error',
            fingerprint,
            kind,
            provider,
            message,
            appVersion,
          }),
        );

        return jsonRes(request, { ok: true, fingerprint }, 202);
      }

      // 7. On-Demand Health Probe Trigger (authenticated via OPS_TOKEN secret if configured)
      if (request.method === 'POST' && path === '/v1/ops/probe') {
        if (!env.OPS_TOKEN) {
          return jsonRes(request, { error: 'Not enabled' }, 403);
        }
        const authHdr = request.headers.get('Authorization') ?? '';
        const provided = authHdr.startsWith('Bearer ') ? authHdr.slice(7) : '';
        const valid = await verifyBearerSecret(provided, env.OPS_TOKEN);
        if (!valid) {
          return jsonRes(request, { error: 'Unauthorized' }, 401);
        }
        const probes = await runUpstreamHealthProbes(env);
        return jsonRes(request, { ok: probes.every((p) => p.ok), probes });
      }

      return jsonRes(request, { error: 'Not found' }, 404);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          event: 'worker_unhandled_error',
          path,
          method: request.method,
          error: msg,
        }),
      );
      return jsonRes(request, { error: 'Internal server error' }, 500);
    }
  },

  async scheduled(
    controller: { scheduledTime: number; cron: string },
    env: BaricWorkerEnv,
    ctx: WorkerCtxLike,
  ): Promise<void> {
    const task = (async () => {
      const now = controller.scheduledTime || Date.now();
      const minute = new Date(now).getUTCMinutes();

      // Isolate push evaluation, health probes, and log retention so a partial failure
      // in one scheduled job never skips the others.
      try {
        await runPushCronTick(env);
      } catch (err) {
        console.error(
          JSON.stringify({
            event: 'cron_push_tick_error',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }

      try {
        // Run synthetic upstream health probes every 15 minutes (or on first boot when table is empty)
        const hasProbe = await env.DB.prepare('SELECT 1 AS ok FROM upstream_health LIMIT 1').first();
        if (!hasProbe || minute % 15 < 5) {
          await runUpstreamHealthProbes(env);
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            event: 'cron_health_probe_error',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }

      try {
        // Prune stale aggregated telemetry rows older than 30 days once per hour
        if (minute < 5) {
          await env.DB.prepare('DELETE FROM client_error_agg WHERE last_seen < ?')
            .bind(Date.now() - CLIENT_ERROR_RETENTION_MS)
            .run();
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            event: 'cron_telemetry_prune_error',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    })();
    ctx.waitUntil(task);
  },
};
