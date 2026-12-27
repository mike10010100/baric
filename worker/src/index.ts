import { handleBuoysRoute, parseNdbcLatestObs, type NdbcBuoyWire } from './buoys';
import { runUpstreamHealthProbes, UPSTREAM_PROBES } from './healthProbes';
import {
  corsHeaders,
  isOriginAllowed,
  jsonRes,
  readBoundedJson,
  sha256Hex,
  verifyBearerSecret,
} from './http';
import { getVapidConfig, runPushCronTick } from './pushCron';
import {
  isValidWebhookUrl,
  sanitizePlaces,
  sanitizeRules,
  sanitizeTelemetryPayload,
  stripControlChars,
  type WatchedPlacePayload,
} from './sanitize';
import {
  isImportablePushPublicKey,
  isPrivateOrForbiddenHost,
  isValidPushEndpoint,
  isValidPushKeys,
  sendWebPush,
} from './webpush';

export {
  isPrivateOrForbiddenHost,
  isValidPushEndpoint,
  isValidPushKeys,
  isValidWebhookUrl,
  parseNdbcLatestObs,
  sanitizePlaces,
  sanitizeRules,
  sanitizeTelemetryPayload,
  type NdbcBuoyWire,
};

// Minimal D1-compatible interface so the exact same code runs on Cloudflare Workers D1
// AND locally on Node.js 22+ `node:sqlite` behind a Cloudflare Tunnel!
export interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- mirrors Cloudflare D1PreparedStatement.all<T>()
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

const WORKER_VERSION = '1.4.0';
const MAX_SUBSCRIBE_BODY_BYTES = 16_384;
const MAX_UNSUBSCRIBE_BODY_BYTES = 2_048;
const MAX_TEST_BODY_BYTES = 4_096;
const MAX_TELEMETRY_BODY_BYTES = 2_048;
const CLIENT_ERROR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function jsonBodyParseError(request: Request, reason: 'too_large' | 'invalid'): Response {
  return jsonRes(
    request,
    { error: reason === 'too_large' ? 'Payload too large' : 'Invalid JSON payload' },
    reason === 'too_large' ? 413 : 400,
  );
}

function extractSubscriptionFields(sub: {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown };
}): { endpoint: string; p256dh: string; auth: string } {
  return {
    endpoint: typeof sub.endpoint === 'string' ? sub.endpoint : '',
    p256dh: typeof sub.keys?.p256dh === 'string' ? sub.keys.p256dh : '',
    auth: typeof sub.keys?.auth === 'string' ? sub.keys.auth : '',
  };
}

async function hasValidPushSubscription(
  endpoint: string,
  p256dh: string,
  auth: string,
): Promise<boolean> {
  return (
    isValidPushEndpoint(endpoint) &&
    isValidPushKeys(p256dh, auth) &&
    (await isImportablePushPublicKey(p256dh))
  );
}

function computePlacesBbox(places: WatchedPlacePayload[]): {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
} {
  if (places.length === 0) {
    return { minLat: 0, maxLat: 0, minLon: 0, maxLon: 0 };
  }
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
  return { minLat, maxLat, minLon, maxLon };
}

function handleOptions(request: Request): Response {
  const origin = request.headers.get('Origin');
  if (origin && !isOriginAllowed(origin)) {
    return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
  }
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

async function handleHealth(request: Request, env: BaricWorkerEnv): Promise<Response> {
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

function handleVapidPublicKey(request: Request, env: BaricWorkerEnv): Response {
  if (!env.VAPID_PUBLIC_KEY) {
    return jsonRes(request, { error: 'Web Push not configured' }, 503);
  }
  return jsonRes(request, { publicKey: env.VAPID_PUBLIC_KEY }, 200, {
    'Cache-Control': 'public, max-age=3600',
  });
}

async function handlePushSubscribe(request: Request, env: BaricWorkerEnv): Promise<Response> {
  const parsed = await readBoundedJson<{
    subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
    places?: unknown;
    rules?: unknown;
    tzOffsetMin?: number;
    units?: string;
  }>(request, MAX_SUBSCRIBE_BODY_BYTES);
  if (!parsed.ok) return jsonBodyParseError(request, parsed.reason);

  const body = parsed.data;
  const { endpoint, p256dh, auth } = extractSubscriptionFields(body.subscription ?? {});
  if (!(await hasValidPushSubscription(endpoint, p256dh, auth))) {
    return jsonRes(request, { error: 'Invalid Web Push subscription payload' }, 400);
  }

  const places = sanitizePlaces(body.places);
  const rules = sanitizeRules(body.rules);
  const tzOffsetMin =
    typeof body.tzOffsetMin === 'number' && Number.isFinite(body.tzOffsetMin)
      ? Math.max(-840, Math.min(840, Math.round(body.tzOffsetMin)))
      : 0;
  const units = body.units === 'metric' ? 'metric' : 'imperial';
  const { minLat, maxLat, minLon, maxLon } = computePlacesBbox(places);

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

async function handlePushUnsubscribe(request: Request, env: BaricWorkerEnv): Promise<Response> {
  const parsed = await readBoundedJson<{ endpoint?: string }>(request, MAX_UNSUBSCRIBE_BODY_BYTES);
  if (!parsed.ok) return jsonBodyParseError(request, parsed.reason);

  const endpoint = typeof parsed.data.endpoint === 'string' ? parsed.data.endpoint : '';
  if (!isValidPushEndpoint(endpoint)) {
    return jsonRes(request, { error: 'Invalid endpoint' }, 400);
  }
  const subId = (await sha256Hex(endpoint)).slice(0, 32);
  await Promise.all([
    env.DB.prepare('DELETE FROM push_subscriptions WHERE sub_id = ?').bind(subId).run(),
    env.DB.prepare('DELETE FROM sent_notifications WHERE sub_id = ?').bind(subId).run(),
  ]);
  return jsonRes(request, { ok: true });
}

function clampCoord(val: unknown, maxAbs: number, fallback: number): number {
  if (typeof val === 'number' && Number.isFinite(val) && Math.abs(val) <= maxAbs) {
    return Math.round(val * 1000) / 1000;
  }
  return fallback;
}

async function handlePushTest(request: Request, env: BaricWorkerEnv): Promise<Response> {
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
  if (!parsed.ok) return jsonBodyParseError(request, parsed.reason);

  const body = parsed.data;
  const { endpoint, p256dh, auth } = extractSubscriptionFields(body.subscription ?? {});
  if (!(await hasValidPushSubscription(endpoint, p256dh, auth))) {
    return jsonRes(request, { error: 'Invalid subscription' }, 400);
  }

  const rawPlace = typeof body.placeName === 'string' ? body.placeName : 'Baric';
  const placeName = stripControlChars(rawPlace).trim().slice(0, 64) || 'Baric';
  const lat = clampCoord(body.lat, 85, 40.713);
  const lon = clampCoord(body.lon, 180, -74.006);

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

  let safeDetail: string | undefined;
  if (!sendRes.ok) {
    if (sendRes.gone) {
      safeDetail = 'Push subscription expired — please re-enable background push';
    } else if (sendRes.status > 0) {
      safeDetail = `Push service rejected request (HTTP ${sendRes.status})`;
    } else {
      safeDetail = 'Push delivery failed';
    }
  }
  return jsonRes(
    request,
    { ok: sendRes.ok, status: sendRes.status, gone: sendRes.gone, detail: safeDetail },
    sendRes.ok ? 200 : 502,
  );
}

async function handleTelemetry(request: Request, env: BaricWorkerEnv): Promise<Response> {
  const parsed = await readBoundedJson<Record<string, unknown>>(request, MAX_TELEMETRY_BODY_BYTES);
  if (!parsed.ok) return jsonBodyParseError(request, parsed.reason);

  const { kind, provider, message, appVersion } = sanitizeTelemetryPayload(parsed.data);
  if (!message) {
    return jsonRes(request, { ok: true, ignored: true }, 202);
  }

  const fingerprint = (await sha256Hex(`${kind}|${provider ?? ''}|${message.slice(0, 120)}`)).slice(
    0,
    24,
  );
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

async function handleOpsProbe(request: Request, env: BaricWorkerEnv): Promise<Response> {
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

const GET_ROUTES: Record<
  string,
  (req: Request, env: BaricWorkerEnv, ctx: WorkerCtxLike) => Promise<Response> | Response
> = {
  '/v1/health': (req, env) => handleHealth(req, env),
  '/': (req, env) => handleHealth(req, env),
  '/v1/buoys': (req, _env, ctx) => handleBuoysRoute(req, ctx),
  '/v1/push/vapid-public-key': (req, env) => handleVapidPublicKey(req, env),
};

const POST_ROUTES: Record<string, (req: Request, env: BaricWorkerEnv) => Promise<Response>> = {
  '/v1/push/subscribe': handlePushSubscribe,
  '/v1/push/unsubscribe': handlePushUnsubscribe,
  '/v1/push/test': handlePushTest,
  '/v1/telemetry': handleTelemetry,
  '/v1/ops/probe': handleOpsProbe,
};

function dispatchRoute(
  request: Request,
  env: BaricWorkerEnv,
  ctx: WorkerCtxLike,
  path: string,
): Promise<Response> | Response {
  if (request.method === 'GET' && Object.hasOwn(GET_ROUTES, path)) {
    return GET_ROUTES[path](request, env, ctx);
  }
  if (request.method === 'POST' && Object.hasOwn(POST_ROUTES, path)) {
    return POST_ROUTES[path](request, env);
  }
  return jsonRes(request, { error: 'Not found' }, 404);
}

async function runScheduledJobs(now: number, env: BaricWorkerEnv): Promise<void> {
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
    // Run synthetic upstream health probes every 15 minutes (or immediately when new probes are missing)
    const probeRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM upstream_health').first<{
      n: number;
    }>();
    const probeCount = probeRow?.n ?? 0;
    if (probeCount < UPSTREAM_PROBES.length || minute % 15 < 5) {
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
}

export default {
  async fetch(request: Request, env: BaricWorkerEnv, ctx: WorkerCtxLike): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return handleOptions(request);
    }

    const path = new URL(request.url).pathname;
    try {
      return await dispatchRoute(request, env, ctx, path);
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
    const now = controller.scheduledTime || Date.now();
    ctx.waitUntil(runScheduledJobs(now, env));
  },
};
