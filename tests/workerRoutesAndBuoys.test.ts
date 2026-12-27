import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleBuoysRoute, parseNdbcLatestObs } from '../worker/src/buoys';
import { geometryBbox, pointInGeometry } from '../worker/src/geo';
import { runUpstreamHealthProbes, UPSTREAM_PROBES } from '../worker/src/healthProbes';
import { readBoundedJson, readBoundedText, verifyBearerSecret } from '../worker/src/http';
import worker, {
  type BaricWorkerEnv,
  type D1DatabaseLike,
  type D1PreparedLike,
  type WorkerCtxLike,
} from '../worker/src/index';
import {
  classifyWarningLevel,
  extractVtecEventKey,
  getVapidConfig,
  isCanadaCoord,
  isExpirationOnlyVtec,
  isNwsEscalation,
  isUsNwsCoord,
  nwsZoneCellKey,
  runPushCronTick,
} from '../worker/src/pushCron';
import { isQuietLocalHour, sanitizePlaces, sanitizeRules } from '../worker/src/sanitize';
import {
  base64UrlDecode,
  base64UrlEncode,
  encryptWebPushPayload,
  isImportablePushPublicKey,
  isPrivateOrForbiddenHost,
  isValidPushEndpoint,
  isValidPushKeys,
  sendWebPush,
  type VapidConfig,
} from '../worker/src/webpush';

// ── Shared Test Helpers & In-Memory D1 Double ──

interface UpstreamRow {
  provider: string;
  ok: number;
  status_code: number;
  latency_ms: number;
  detail: string;
  consecutive_fails: number;
  checked_at: number;
}

interface ClientErrorRow {
  fingerprint: string;
  kind: string;
  provider: string | null;
  message: string;
  app_version: string;
  count: number;
  first_seen: number;
  last_seen: number;
}

interface PushSubRow {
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
  created_at: number;
  updated_at: number;
}

interface SentRow {
  sub_id: string;
  dedupe_key: string;
  expires_at: number;
}

interface ZoneRow {
  cell_key: string;
  zones_json: string;
  updated_at: number;
}

class FullMemoryD1 implements D1DatabaseLike {
  upstreams = new Map<string, UpstreamRow>();
  errors = new Map<string, ClientErrorRow>();
  subs = new Map<string, PushSubRow>();
  sent = new Map<string, SentRow>();
  zones = new Map<string, ZoneRow>();
  failPredicate: ((sql: string, op: 'all' | 'first' | 'run', params: unknown[]) => unknown) | null =
    null;
  nullSubCount = false;
  undefinedResults = false;

  prepare(query: string): D1PreparedLike {
    const sql = query.replace(/\s+/g, ' ').trim();
    const makeStmt = (params: unknown[]): D1PreparedLike => ({
      bind: (...values: unknown[]) => makeStmt(values),
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- mirrors D1PreparedLike.all<T>()
      all: async <T = Record<string, unknown>>() => {
        const err = this.failPredicate?.(sql, 'all', params);
        if (err !== undefined && err !== null) throw err;
        if (this.undefinedResults) {
          return { results: undefined as unknown as T[] };
        }
        return { results: this.execAll(sql, params) as T[] };
      },
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- mirrors D1PreparedLike.first<T>()
      first: async <T = Record<string, unknown>>() => {
        const err = this.failPredicate?.(sql, 'first', params);
        if (err !== undefined && err !== null) throw err;
        if (this.nullSubCount && sql.includes('FROM push_subscriptions')) {
          return null;
        }
        const rows = this.execFirst(sql, params);
        return (rows ?? null) as T | null;
      },
      run: async () => {
        const err = this.failPredicate?.(sql, 'run', params);
        if (err !== undefined && err !== null) throw err;
        this.execRun(sql, params);
        return { success: true };
      },
    });
    return makeStmt([]);
  }

  private execAll(sql: string, params: unknown[]): unknown[] {
    if (sql.includes('FROM upstream_health') && sql.includes('COUNT(*)')) {
      return [{ n: this.upstreams.size }];
    }
    if (sql.includes('FROM upstream_health')) {
      return [...this.upstreams.values()].toSorted((a, b) => a.provider.localeCompare(b.provider));
    }
    if (sql.includes('FROM client_error_agg WHERE last_seen > ?')) {
      const cutoff = Number(params[0] ?? 0);
      return [...this.errors.values()]
        .filter((e) => e.last_seen > cutoff)
        .toSorted((a, b) => b.last_seen - a.last_seen)
        .slice(0, 15);
    }
    if (sql.includes('COUNT(*) AS n FROM push_subscriptions WHERE fail_count < 6')) {
      return [{ n: [...this.subs.values()].filter((s) => s.fail_count < 6).length }];
    }
    if (sql.includes('FROM push_subscriptions WHERE fail_count < 6')) {
      return [...this.subs.values()]
        .filter((s) => s.fail_count < 6)
        .toSorted((a, b) => b.updated_at - a.updated_at);
    }
    return [];
  }

  private execFirst(sql: string, params: unknown[]): unknown {
    if (sql.includes('FROM sent_notifications')) {
      const [subId, dedupeKey, now] = params as [string, string, number];
      const hit = this.sent.get(`${subId}::${dedupeKey}`);
      return hit && hit.expires_at > now ? { hit: 1 } : null;
    }
    if (sql.includes('FROM nws_point_zones')) {
      const row = this.zones.get(String(params[0]));
      return row ? { zones_json: row.zones_json, updated_at: row.updated_at } : null;
    }
    const rows = this.execAll(sql, params);
    return rows[0] ?? null;
  }

  private execRun(sql: string, params: unknown[]): void {
    if (sql.startsWith('INSERT INTO upstream_health')) {
      const [provider, ok, status_code, latency_ms, detail, consecutive_fails, checked_at] =
        params as [string, number, number, number, string, number, number];
      this.upstreams.set(provider, {
        provider,
        ok,
        status_code,
        latency_ms,
        detail,
        consecutive_fails,
        checked_at,
      });
      return;
    }
    if (sql.startsWith('INSERT INTO client_error_agg')) {
      const [fingerprint, kind, provider, message, app_version, first_seen, last_seen] = params as [
        string,
        string,
        string | null,
        string,
        string,
        number,
        number,
      ];
      const existing = this.errors.get(fingerprint);
      if (existing) {
        existing.count += 1;
        existing.app_version = app_version;
        existing.last_seen = last_seen;
      } else {
        this.errors.set(fingerprint, {
          fingerprint,
          kind,
          provider,
          message,
          app_version,
          count: 1,
          first_seen,
          last_seen,
        });
      }
      return;
    }
    if (sql.startsWith('DELETE FROM client_error_agg WHERE last_seen < ?')) {
      const cutoff = Number(params[0] ?? 0);
      for (const [k, row] of this.errors.entries()) {
        if (row.last_seen < cutoff) this.errors.delete(k);
      }
      return;
    }
    if (sql.startsWith('INSERT INTO push_subscriptions')) {
      const [
        sub_id,
        endpoint,
        p256dh,
        auth,
        tz_offset_min,
        units,
        places_json,
        rules_json,
        min_lat,
        max_lat,
        min_lon,
        max_lon,
        created_at,
        updated_at,
      ] = params as [
        string,
        string,
        string,
        string,
        number,
        string,
        string,
        string,
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      const existing = this.subs.get(sub_id);
      this.subs.set(sub_id, {
        sub_id,
        endpoint,
        p256dh,
        auth,
        tz_offset_min,
        units,
        places_json,
        rules_json,
        min_lat,
        max_lat,
        min_lon,
        max_lon,
        fail_count: 0,
        created_at: existing?.created_at ?? created_at,
        updated_at,
      });
      return;
    }
    if (sql.startsWith('DELETE FROM push_subscriptions WHERE sub_id = ?')) {
      this.subs.delete(String(params[0]));
      return;
    }
    if (sql.startsWith('DELETE FROM sent_notifications WHERE sub_id = ?')) {
      const target = String(params[0]);
      for (const [k, row] of this.sent.entries()) {
        if (row.sub_id === target) this.sent.delete(k);
      }
      return;
    }
    if (sql.startsWith('DELETE FROM sent_notifications WHERE expires_at < ?')) {
      const cutoff = Number(params[0] ?? 0);
      for (const [k, row] of this.sent.entries()) {
        if (row.expires_at < cutoff) this.sent.delete(k);
      }
      return;
    }
    if (sql.startsWith('INSERT INTO sent_notifications')) {
      const [sub_id, dedupe_key, expires_at] = params as [string, string, number];
      this.sent.set(`${sub_id}::${dedupe_key}`, { sub_id, dedupe_key, expires_at });
      return;
    }
    if (sql.startsWith('INSERT INTO nws_point_zones')) {
      const [cell_key, zones_json, updated_at] = params as [string, string, number];
      this.zones.set(cell_key, { cell_key, zones_json, updated_at });
      return;
    }
    if (sql.startsWith('UPDATE push_subscriptions SET fail_count = fail_count + 1')) {
      const row = this.subs.get(String(params[0]));
      if (row) row.fail_count += 1;
      return;
    }
    if (sql.startsWith('UPDATE push_subscriptions SET fail_count = 0')) {
      const row = this.subs.get(String(params[0]));
      if (row) row.fail_count = 0;
    }
  }
}

function parseFetchUrl(input: string | URL | Request): URL {
  if (input instanceof URL) return input;
  if (typeof input === 'string') return new URL(input);
  return new URL(input.url);
}

function makeEnv(db: D1DatabaseLike, extra: Partial<BaricWorkerEnv> = {}): BaricWorkerEnv {
  return {
    DB: db,
    VAPID_PUBLIC_KEY: '',
    VAPID_PRIVATE_JWK: '',
    ...extra,
  };
}

function makeCtx(): { ctx: WorkerCtxLike; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    },
  };
}

async function generateCryptoFixtures(): Promise<{
  vapid: VapidConfig;
  p256dh: string;
  auth: string;
}> {
  const vapidPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const vapidPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', vapidPair.publicKey));
  const vapidPrivJwk = JSON.stringify(await crypto.subtle.exportKey('jwk', vapidPair.privateKey));

  const uaPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaPair.publicKey));
  const authSecret = new Uint8Array(16);
  crypto.getRandomValues(authSecret);

  return {
    vapid: {
      publicKeyB64Url: base64UrlEncode(vapidPubRaw),
      privateJwkJson: vapidPrivJwk,
      subject: 'mailto:alerts@baric.app',
    },
    p256dh: base64UrlEncode(uaPubRaw),
    auth: base64UrlEncode(authSecret),
  };
}

function makeSubRow(opts: {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  places: Array<{ id: string; name: string; lat: number; lon: number; muted?: boolean }>;
  rules?: Record<string, unknown>;
  units?: string;
  tzOffsetMin?: number;
  failCount?: number;
  updatedAt?: number;
}): PushSubRow {
  const lats = opts.places.length > 0 ? opts.places.map((p) => p.lat) : [0];
  const lons = opts.places.length > 0 ? opts.places.map((p) => p.lon) : [0];
  const now = opts.updatedAt ?? Date.now();
  return {
    sub_id: opts.id,
    endpoint: opts.endpoint,
    p256dh: opts.p256dh,
    auth: opts.auth,
    tz_offset_min: opts.tzOffsetMin ?? 0,
    units: opts.units ?? 'imperial',
    places_json: JSON.stringify(opts.places),
    rules_json: JSON.stringify({
      enabled: true,
      rainOnset: false,
      precipMinIntensity: 'any',
      severeWarnings: true,
      warningTier: 'warnings',
      highWindThresholdKmh: null,
      freezeAlert: false,
      quietHoursEnabled: false,
      quietStartHour: 22,
      quietEndHour: 7,
      quietBypassExtreme: true,
      ...opts.rules,
    }),
    min_lat: Math.min(...lats),
    max_lat: Math.max(...lats),
    min_lon: Math.min(...lons),
    max_lon: Math.max(...lons),
    fail_count: opts.failCount ?? 0,
    created_at: now,
    updated_at: now,
  };
}

function seedAllUpstreams(db: FullMemoryD1, degradedProvider?: string): void {
  const now = Date.now();
  for (const probe of UPSTREAM_PROBES) {
    const bad = probe.id === degradedProvider;
    db.upstreams.set(probe.id, {
      provider: probe.id,
      ok: bad ? 0 : 1,
      status_code: bad ? 503 : 200,
      latency_ms: 42,
      detail: bad ? 'HTTP 503' : 'ok',
      consecutive_fails: bad ? 2 : 0,
      checked_at: now,
    });
  }
}

function makeOffCurveP256dh(): string {
  const bytes = new Uint8Array(65);
  bytes[0] = 0x04;
  // (0, 0) is NOT on NIST P-256: y^2 != x^3 - 3x + b (mod p)
  return base64UrlEncode(bytes);
}

function makeChunkedStream(
  chunks: Uint8Array[],
  opts?: { errorAfter?: Error },
): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx]);
        idx++;
        return;
      }
      if (opts?.errorAfter) {
        controller.error(opts.errorAfter);
        return;
      }
      controller.close();
    },
  });
}

// ── 1. Worker HTTP Routes, CORS, Push Test, Telemetry, Ops & Scheduled Cron ──

describe('worker/src/index.ts HTTP routes, CORS & scheduled cron', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('handles OPTIONS preflight for allowed origins, localhost, disallowed origin, and missing origin', async () => {
    const db = new FullMemoryD1();
    const env = makeEnv(db);
    const { ctx } = makeCtx();

    const allowedBaric = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/buoys', {
        method: 'OPTIONS',
        headers: { Origin: 'https://baric.app' },
      }),
      env,
      ctx,
    );
    expect(allowedBaric.status).toBe(204);
    expect(allowedBaric.headers.get('Access-Control-Allow-Origin')).toBe('https://baric.app');
    expect(allowedBaric.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');

    const allowedLocal = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health', {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:5173' },
      }),
      env,
      ctx,
    );
    expect(allowedLocal.status).toBe(204);
    expect(allowedLocal.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');

    const disallowed = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      env,
      ctx,
    );
    expect(disallowed.status).toBe(403);
    expect(disallowed.headers.get('Vary')).toBe('Origin');
    expect(disallowed.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const missingOrigin = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health', { method: 'OPTIONS' }),
      env,
      ctx,
    );
    expect(missingOrigin.status).toBe(204);
    expect(missingOrigin.headers.get('Vary')).toBe('Origin');
    expect(missingOrigin.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('returns 404 for unknown routes, unsupported HTTP methods, and Object prototype paths', async () => {
    const db = new FullMemoryD1();
    const env = makeEnv(db);
    const { ctx } = makeCtx();

    const cases = [
      new Request('https://baric-api.mike10010100.com/v1/unknown', { method: 'GET' }),
      new Request('https://baric-api.mike10010100.com/v1/health', { method: 'POST' }),
      new Request('https://baric-api.mike10010100.com/v1/health', { method: 'DELETE' }),
      new Request('https://baric-api.mike10010100.com/v1/telemetry', { method: 'GET' }),
      new Request('https://baric-api.mike10010100.com/v1/buoys', { method: 'PUT' }),
      new Request('https://baric-api.mike10010100.com/constructor', { method: 'GET' }),
      new Request('https://baric-api.mike10010100.com/toString', { method: 'POST' }),
    ];

    const results = await Promise.all(
      cases.map(async (req) => {
        const res = await worker.fetch(req, env, ctx);
        return { status: res.status, body: await res.json() };
      }),
    );

    for (const r of results) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: 'Not found' });
    }
  });

  it('serves /v1/health and / with bootstrap probes on empty DB, cached read on populated DB, degraded status, and bootstrap resilience', async () => {
    const db = new FullMemoryD1();
    const { ctx } = makeCtx();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // 1. Fresh DB triggers bootstrap probes via `/` alias
    const envWithVapid = makeEnv(db, {
      VAPID_PUBLIC_KEY: 'pub-key',
      VAPID_PRIVATE_JWK: '{"kty":"EC"}',
    });
    const bootRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/', {
        headers: { Origin: 'https://baric.app' },
      }),
      envWithVapid,
      ctx,
    );
    expect(bootRes.status).toBe(200);
    expect(bootRes.headers.get('Cache-Control')).toBe('public, max-age=30');
    const bootJson = (await bootRes.json()) as {
      service: string;
      ok: boolean;
      pushConfigured: boolean;
      activePushSubscribers: number;
      upstreams: unknown[];
    };
    expect(bootJson.service).toBe('baric-api');
    expect(bootJson.ok).toBe(true);
    expect(bootJson.pushConfigured).toBe(true);
    expect(bootJson.activePushSubscribers).toBe(0);
    expect(bootJson.upstreams).toHaveLength(UPSTREAM_PROBES.length);
    expect(fetchMock).toHaveBeenCalledTimes(UPSTREAM_PROBES.length);

    // 2. Populated DB skips bootstrap and reflects degraded upstream + null subCount
    fetchMock.mockClear();
    seedAllUpstreams(db, 'nws-alerts');
    db.nullSubCount = true;
    const degRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health'),
      makeEnv(db),
      ctx,
    );
    expect(degRes.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    const degJson = (await degRes.json()) as {
      ok: boolean;
      pushConfigured: boolean;
      activePushSubscribers: number;
    };
    expect(degJson.ok).toBe(false);
    expect(degJson.pushConfigured).toBe(false);
    expect(degJson.activePushSubscribers).toBe(0);

    // 3. Bootstrap error (both Error and non-Error string) caught cleanly without failing /v1/health
    const brokenDb = new FullMemoryD1();
    let healthSelectCalls = 0;
    brokenDb.failPredicate = (sql, op) => {
      if (op === 'all' && sql.includes('SELECT provider, consecutive_fails FROM upstream_health')) {
        healthSelectCalls++;
        return healthSelectCalls === 1 ? new Error('bootstrap boom') : 'string bootstrap boom';
      }
      return null;
    };

    const errRes1 = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health'),
      makeEnv(brokenDb),
      ctx,
    );
    expect(errRes1.status).toBe(200);
    expect(((await errRes1.json()) as { ok: boolean }).ok).toBe(true);

    const errRes2 = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health'),
      makeEnv(brokenDb),
      ctx,
    );
    expect(errRes2.status).toBe(200);

    // 4. Undefined results fallback (`?? []`)
    const undefDb = new FullMemoryD1();
    undefDb.undefinedResults = true;
    const undefRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health'),
      makeEnv(undefDb),
      ctx,
    );
    expect(undefRes.status).toBe(200);
    const undefJson = (await undefRes.json()) as {
      upstreams: unknown[];
      recentClientErrors24h: unknown[];
    };
    expect(undefJson.upstreams).toEqual([]);
    expect(undefJson.recentClientErrors24h).toEqual([]);
  });

  it('serves /v1/push/vapid-public-key with 503 when unconfigured and 200 with Cache-Control when configured', async () => {
    const db = new FullMemoryD1();
    const { ctx } = makeCtx();

    const unconfigured = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/vapid-public-key'),
      makeEnv(db),
      ctx,
    );
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({ error: 'Web Push not configured' });

    const configured = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/vapid-public-key'),
      makeEnv(db, { VAPID_PUBLIC_KEY: 'BTestVapidKey123' }),
      ctx,
    );
    expect(configured.status).toBe(200);
    expect(configured.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(await configured.json()).toEqual({ publicKey: 'BTestVapidKey123' });
  });

  it('validates /v1/push/subscribe and /v1/push/unsubscribe edge cases, clamping, empty places, and off-curve keys', async () => {
    const db = new FullMemoryD1();
    const env = makeEnv(db);
    const { ctx } = makeCtx();
    const fx = await generateCryptoFixtures();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/sub-edge-01';

    // Invalid JSON -> 400
    const badJson = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/subscribe', {
        method: 'POST',
        body: '{not-valid-json',
      }),
      env,
      ctx,
    );
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: 'Invalid JSON payload' });

    // Oversize subscribe (>16 KB) -> 413
    const hugeSub = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ pad: 'a'.repeat(17_000) }),
      }),
      env,
      ctx,
    );
    expect(hugeSub.status).toBe(413);

    // Missing subscription object -> 400
    const noSub = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ places: [] }),
      }),
      env,
      ctx,
    );
    expect(noSub.status).toBe(400);

    // Off-curve P-256 public key (syntactically 65B starting with 0x04, fails Web Crypto import) -> 400
    const offCurve = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: makeOffCurveP256dh(), auth: fx.auth } },
        }),
      }),
      env,
      ctx,
    );
    expect(offCurve.status).toBe(400);

    // Valid subscribe with empty places, metric units, and non-numeric tzOffsetMin
    const emptyPlacesRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: fx.p256dh, auth: fx.auth } },
          places: [],
          tzOffsetMin: 'not-a-num',
          units: 'metric',
        }),
      }),
      env,
      ctx,
    );
    expect(emptyPlacesRes.status).toBe(200);
    const sub1 = (await emptyPlacesRes.json()) as {
      ok: boolean;
      subId: string;
      watchedPlaces: number;
    };
    expect(sub1.watchedPlaces).toBe(0);
    const stored1 = db.subs.get(sub1.subId);
    expect(stored1?.min_lat).toBe(0);
    expect(stored1?.max_lat).toBe(0);
    expect(stored1?.min_lon).toBe(0);
    expect(stored1?.max_lon).toBe(0);
    expect(stored1?.tz_offset_min).toBe(0);
    expect(stored1?.units).toBe('metric');

    // Re-subscribe updates bbox across 3 places, clamps extreme tzOffsetMin, resets fail_count
    if (stored1) stored1.fail_count = 4;
    const upsertRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: fx.p256dh, auth: fx.auth } },
          places: [
            { id: 'mid', name: 'Denver', lat: 39.739, lon: -104.99 },
            { id: 'ne', name: 'Boston', lat: 42.36, lon: -71.059 },
            { id: 'sw', name: 'San Diego', lat: 32.716, lon: -117.161 },
          ],
          tzOffsetMin: 1500,
          units: 'imperial',
        }),
      }),
      env,
      ctx,
    );
    expect(upsertRes.status).toBe(200);
    const stored2 = db.subs.get(sub1.subId);
    expect(stored2?.tz_offset_min).toBe(840);
    expect(stored2?.fail_count).toBe(0);
    expect(stored2?.min_lat).toBe(32.716);
    expect(stored2?.max_lat).toBe(42.36);
    expect(stored2?.min_lon).toBe(-117.161);
    expect(stored2?.max_lon).toBe(-71.059);

    // Unsubscribe error branches: invalid JSON, oversize, missing/bad endpoint
    const unsubBadJson = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/unsubscribe', {
        method: 'POST',
        body: 'not-json',
      }),
      env,
      ctx,
    );
    expect(unsubBadJson.status).toBe(400);

    const unsubHuge = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/unsubscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint: `https://fcm.googleapis.com/${'a'.repeat(2500)}` }),
      }),
      env,
      ctx,
    );
    expect(unsubHuge.status).toBe(413);

    const unsubNoEndpoint = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/unsubscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 12345 }),
      }),
      env,
      ctx,
    );
    expect(unsubNoEndpoint.status).toBe(400);
    expect(await unsubNoEndpoint.json()).toEqual({ error: 'Invalid endpoint' });
  });

  it('handles /v1/push/test across missing VAPID, invalid inputs, success, 410 gone, 429 HTTP rejection, and network failure', async () => {
    const db = new FullMemoryD1();
    const { ctx } = makeCtx();
    const fx = await generateCryptoFixtures();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/push-test-sub';
    const envWithVapid = makeEnv(db, {
      VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
      VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
    });

    // 1. Missing VAPID -> 503
    const noVapid = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: '{}',
      }),
      makeEnv(db),
      ctx,
    );
    expect(noVapid.status).toBe(503);

    // 2. Invalid JSON -> 400 and oversize (>4KB) -> 413
    const badJson = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: '{broken',
      }),
      envWithVapid,
      ctx,
    );
    expect(badJson.status).toBe(400);

    const huge = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({ pad: 'z'.repeat(4200) }),
      }),
      envWithVapid,
      ctx,
    );
    expect(huge.status).toBe(413);

    // 3. Missing & invalid subscription -> 400
    const missingSub = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
      envWithVapid,
      ctx,
    );
    expect(missingSub.status).toBe(400);

    const badSub = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({ subscription: { endpoint: 'https://evil.example/push' } }),
      }),
      envWithVapid,
      ctx,
    );
    expect(badSub.status).toBe(400);
    expect(await badSub.json()).toEqual({ error: 'Invalid subscription' });

    // 4. Success with sanitized placeName & clamped coords; then blank/non-string placeName + out-of-range coords
    let mode: 'ok' | 'gone' | 'rate' | 'net' = 'ok';
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        if (mode === 'ok') return new Response('', { status: 201 });
        if (mode === 'gone') return new Response('Gone', { status: 410 });
        if (mode === 'rate') return new Response('Too Many Requests', { status: 429 });
        throw new TypeError('connection reset');
      }),
    );

    const okRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: fx.p256dh, auth: fx.auth } },
          placeName: 'Chicago\x00\nIL',
          lat: 41.8781,
          lon: -87.6298,
        }),
      }),
      envWithVapid,
      ctx,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, status: 201, gone: false });

    // Fallback placeName (control-only / non-string) & out-of-range coords
    const fallbackRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: fx.p256dh, auth: fx.auth } },
          placeName: '\x00   ',
          lat: 95,
          lon: -200,
        }),
      }),
      envWithVapid,
      ctx,
    );
    expect(fallbackRes.status).toBe(200);

    // 5. 410 Gone -> 502 with expired message
    mode = 'gone';
    const goneRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: fx.p256dh, auth: fx.auth } },
        }),
      }),
      envWithVapid,
      ctx,
    );
    expect(goneRes.status).toBe(502);
    expect(await goneRes.json()).toEqual({
      ok: false,
      status: 410,
      gone: true,
      detail: 'Push subscription expired — please re-enable background push',
    });

    // 6. 429 rejected -> 502 with HTTP status detail
    mode = 'rate';
    const rateRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: fx.p256dh, auth: fx.auth } },
        }),
      }),
      envWithVapid,
      ctx,
    );
    expect(rateRes.status).toBe(502);
    expect(await rateRes.json()).toEqual({
      ok: false,
      status: 429,
      gone: false,
      detail: 'Push service rejected request (HTTP 429)',
    });

    // 7. Network error (status 0) -> 502 with generic delivery failure detail
    mode = 'net';
    const netRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys: { p256dh: fx.p256dh, auth: fx.auth } },
        }),
      }),
      envWithVapid,
      ctx,
    );
    expect(netRes.status).toBe(502);
    expect(await netRes.json()).toEqual({
      ok: false,
      status: 0,
      gone: false,
      detail: 'Push delivery failed',
    });
  });

  it('handles /v1/telemetry invalid JSON and null provider, /v1/ops/probe auth & degraded probes, and top-level 500 error boundary', async () => {
    const db = new FullMemoryD1();
    const { ctx } = makeCtx();

    // Telemetry invalid JSON -> 400
    const badTel = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/telemetry', {
        method: 'POST',
        body: 'not-json',
      }),
      makeEnv(db),
      ctx,
    );
    expect(badTel.status).toBe(400);

    // Telemetry with missing provider -> provider stored as null
    const okTel = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/telemetry', {
        method: 'POST',
        body: JSON.stringify({ kind: 'js_error', message: 'WebGL context lost' }),
      }),
      makeEnv(db),
      ctx,
    );
    expect(okTel.status).toBe(202);
    const telJson = (await okTel.json()) as { ok: boolean; fingerprint: string };
    expect(db.errors.get(telJson.fingerprint)?.provider).toBeNull();

    // /v1/ops/probe without Authorization or with non-Bearer header -> 401
    const opsEnv = makeEnv(db, { OPS_TOKEN: 'secret-ops' });
    const noAuth = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/ops/probe', { method: 'POST' }),
      opsEnv,
      ctx,
    );
    expect(noAuth.status).toBe(401);

    const basicAuth = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/ops/probe', {
        method: 'POST',
        headers: { Authorization: 'Basic dXNlcjpwYXNz' },
      }),
      opsEnv,
      ctx,
    );
    expect(basicAuth.status).toBe(401);

    // /v1/ops/probe reports ok: false when one upstream fails
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const u = parseFetchUrl(input);
        if (u.hostname === 'api.weather.gov') {
          return new Response('down', { status: 503 });
        }
        return new Response('ok', { status: 200 });
      }),
    );
    const degProbe = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/ops/probe', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret-ops' },
      }),
      opsEnv,
      ctx,
    );
    expect(degProbe.status).toBe(200);
    expect(((await degProbe.json()) as { ok: boolean }).ok).toBe(false);

    // Top-level worker.fetch catch returns 500 for both Error and non-Error throws
    const throwDb = new FullMemoryD1();
    let throwCount = 0;
    throwDb.failPredicate = () => {
      throwCount++;
      return throwCount === 1 ? new Error('D1 fatal') : 'raw string error';
    };

    const res500a = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health'),
      makeEnv(throwDb),
      ctx,
    );
    expect(res500a.status).toBe(500);
    expect(await res500a.json()).toEqual({ error: 'Internal server error' });

    const res500b = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health'),
      makeEnv(throwDb),
      ctx,
    );
    expect(res500b.status).toBe(500);
    expect(await res500b.json()).toEqual({ error: 'Internal server error' });
  });

  it('isolates scheduled job failures and honors minute cadence for health probes and telemetry retention', async () => {
    const db = new FullMemoryD1();
    seedAllUpstreams(db);
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // 1. minute = 7 (7 % 15 = 7 >= 5, minute >= 5) with all 16 probes seeded -> skips probes & prune
    const oldTs = Date.UTC(2026, 11, 27, 4, 7, 0);
    db.errors.set('stale', {
      fingerprint: 'stale',
      kind: 'js_error',
      provider: null,
      message: 'old err',
      app_version: '1.0.0',
      count: 1,
      first_seen: oldTs - 40 * 86_400_000,
      last_seen: oldTs - 40 * 86_400_000,
    });
    const ctx1 = makeCtx();
    await worker.scheduled({ scheduledTime: oldTs, cron: '*/5 * * * *' }, makeEnv(db), ctx1.ctx);
    await Promise.all(ctx1.pending);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.errors.has('stale')).toBe(true);

    // 2. minute = 16 (16 % 15 = 1 < 5) -> runs probes even when all 16 exist, still skips hourly prune
    const ctx2 = makeCtx();
    await worker.scheduled(
      { scheduledTime: Date.UTC(2026, 11, 27, 4, 16, 0), cron: '*/5 * * * *' },
      makeEnv(db),
      ctx2.ctx,
    );
    await Promise.all(ctx2.pending);
    expect(fetchMock).toHaveBeenCalledTimes(UPSTREAM_PROBES.length);
    expect(db.errors.has('stale')).toBe(true);

    // 3. scheduledTime = 0 falls back to Date.now()
    fetchMock.mockClear();
    const ctx3 = makeCtx();
    await worker.scheduled({ scheduledTime: 0, cron: '*/5 * * * *' }, makeEnv(db), ctx3.ctx);
    await Promise.all(ctx3.pending);

    // 4. Job isolation: every scheduled step fails independently (Error + non-Error) without aborting siblings
    const fx = await generateCryptoFixtures();
    const failingDb = new FullMemoryD1();
    let modeErr = true;
    failingDb.failPredicate = (sql) => {
      if (
        sql.includes('sent_notifications') ||
        sql.includes('upstream_health') ||
        sql.includes('client_error_agg')
      ) {
        return modeErr ? new Error('db failure') : 'non-error db failure';
      }
      return null;
    };

    const envWithVapid = makeEnv(failingDb, {
      VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
      VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
    });
    const ctx4 = makeCtx();
    await worker.scheduled(
      { scheduledTime: Date.UTC(2026, 11, 27, 4, 1, 0), cron: '*/5 * * * *' },
      envWithVapid,
      ctx4.ctx,
    );
    await Promise.all(ctx4.pending);

    modeErr = false;
    const ctx5 = makeCtx();
    await worker.scheduled(
      { scheduledTime: Date.UTC(2026, 11, 27, 4, 2, 0), cron: '*/5 * * * *' },
      envWithVapid,
      ctx5.ctx,
    );
    await Promise.all(ctx5.pending);

    // Probe count row returning null triggers probes cleanly
    fetchMock.mockClear();
    const nullProbeDb = new FullMemoryD1();
    const origPrepare = nullProbeDb.prepare.bind(nullProbeDb);
    const wrappedDb: D1DatabaseLike = {
      prepare(query: string) {
        if (query.includes('SELECT COUNT(*) AS n FROM upstream_health')) {
          const stmt: D1PreparedLike = {
            bind: () => stmt,
            all: async () => ({ results: [] }),
            first: async () => null,
            run: async () => ({ success: true }),
          };
          return stmt;
        }
        return origPrepare(query);
      },
    };
    const ctx6 = makeCtx();
    await worker.scheduled(
      { scheduledTime: Date.UTC(2026, 11, 27, 4, 10, 0), cron: '*/5 * * * *' },
      makeEnv(wrappedDb),
      ctx6.ctx,
    );
    await Promise.all(ctx6.pending);
    expect(fetchMock).toHaveBeenCalledTimes(UPSTREAM_PROBES.length);
  });
});

// ── 2. NDBC Buoys Parsing & /v1/buoys Route ──

describe('worker/src/buoys.ts NDBC parsing & /v1/buoys edge caching', () => {
  const SAMPLE_NDBC_TXT = [
    '#STN  LAT      LON    YYYY MM DD hh mm WDIR WSPD   GST WVHT  DPD  APD MWD  PRES  PTDY ATMP WTMP DEWP VIS TIDE',
    '44025 40.251 -73.164 2026 12 27 12 00 240  11.5  14.2  2.35  8.0  7.1 190 1013.4 +0.2  8.4 10.2  5.1  MM   MM',
  ].join('\n');

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses NDBC latest_obs.txt edge cases: CRLF, short rows, bad IDs, out-of-range fields, single-metric rows, and malformed timestamps', () => {
    const raw = [
      '',
      '   ',
      '# comment line',
      'SHORT 40.0 -73.0 2026 12 27', // < 19 cols -> skipped
      'TOO_LONG_STATION_ID 40.0 -73.0 2026 12 27 12 00 180 5 6 1 5 4 180 1010 0 10 10 5 MM MM', // > 12 chars -> skipped
      'BAD_LON 40.0 185.0 2026 12 27 12 00 180 5 6 1 5 4 180 1010 0 10 10 5 MM MM', // lon > 180 -> skipped
      'NAN_LAT abc -73.0 2026 12 27 12 00 180 5 6 1 5 4 180 1010 0 10 10 5 MM MM', // NaN lat -> skipped
      // All 5 primary fields out-of-range/MM (even with valid wdir/gst/dpd/mwd) -> skipped
      'NO_MAIN 40.0 -73.0 2026 12 27 12 00 180 150 20 40 10 8 180 1200 0 90 -9 5 MM MM',
      // Only wvht valid + underscore/hyphen ID + bad minute -> kept with timeIso: ''
      '440_A-1 40.123 -73.456 2026 12 27 12 xx 999 MM 200 1.456 0.2 99 400 800 MM -99 99 MM MM MM',
      // Only wtmp valid, both DPD and APD MM -> dpd null
      'WTMP1 30.0 -80.0 2026 12 27 12 30 MM MM MM MM MM MM MM MM MM MM 23.456 MM MM MM',
      // Only wspd valid
      'WSPD1 31.0 -81.0 2026 12 27 12 30 090 7.25 MM MM MM MM MM MM MM MM MM MM MM MM',
      // Only atmp valid
      'ATMP1 32.0 -82.0 2026 12 27 12 30 MM MM MM MM MM MM MM MM MM 15.5 MM MM MM MM',
      // Only pres valid
      'PRES1 33.0 -83.0 2026 12 27 12 30 MM MM MM MM MM MM MM 1018.25 MM MM MM MM MM MM',
    ].join('\r\n');

    const buoys = parseNdbcLatestObs(raw);
    expect(buoys).toHaveLength(5);
    expect(buoys[0]).toEqual({
      id: '440_A-1',
      lat: 40.12,
      lon: -73.46,
      timeIso: '',
      wdir: null,
      wspd: null,
      gst: null,
      wvht: 1.46,
      dpd: null,
      mwd: null,
      pres: null,
      atmp: null,
      wtmp: null,
    });
    expect(buoys[1]).toMatchObject({
      id: 'WTMP1',
      wtmp: 23.46,
      dpd: null,
      timeIso: '2026-12-27T12:30:00Z',
    });
    expect(buoys[2]).toMatchObject({ id: 'WSPD1', wspd: 7.25, wdir: 90 });
    expect(buoys[3]).toMatchObject({ id: 'ATMP1', atmp: 15.5 });
    expect(buoys[4]).toMatchObject({ id: 'PRES1', pres: 1018.25 });
  });

  it('serves /v1/buoys via worker.fetch with edge cache HIT, MISS+put, empty-buoys no-cache, and cache lookup error fallback', async () => {
    const db = new FullMemoryD1();
    const env = makeEnv(db);

    // 1. No global caches -> MISS
    vi.stubGlobal('caches', undefined);
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(SAMPLE_NDBC_TXT, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { ctx: ctx1 } = makeCtx();
    const missNoCache = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/buoys', {
        headers: { Origin: 'https://baric.app' },
      }),
      env,
      ctx1,
    );
    expect(missNoCache.status).toBe(200);
    expect(missNoCache.headers.get('X-Cache')).toBe('MISS');
    expect(missNoCache.headers.get('Access-Control-Allow-Origin')).toBe('https://baric.app');
    const missJson = (await missNoCache.json()) as { count: number; buoys: Array<{ id: string }> };
    expect(missJson.count).toBe(1);
    expect(missJson.buoys[0].id).toBe('44025');

    // 2. caches object without `default` key -> treated as no edge cache
    vi.stubGlobal('caches', {});
    const noDefaultRes = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      makeCtx().ctx,
    );
    expect(noDefaultRes.status).toBe(200);
    expect(noDefaultRes.headers.get('X-Cache')).toBe('MISS');

    // 3. Edge cache MISS stores response via ctx.waitUntil, then second request is HIT without fetching
    const cacheStore = new Map<string, Response>();
    const putMock = vi.fn<(req: RequestInfo | URL, res: Response) => Promise<void>>(
      async (req, res) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
        cacheStore.set(key, res);
      },
    );
    const matchMock = vi.fn<(req: RequestInfo | URL) => Promise<Response | undefined>>(
      async (req) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
        return cacheStore.get(key)?.clone();
      },
    );
    vi.stubGlobal('caches', { default: { match: matchMock, put: putMock } });

    fetchMock.mockClear();
    const ctxMiss = makeCtx();
    const resMiss = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctxMiss.ctx,
    );
    await Promise.all(ctxMiss.pending);
    expect(resMiss.headers.get('X-Cache')).toBe('MISS');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(putMock).toHaveBeenCalledTimes(1);

    const resHit = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      makeCtx().ctx,
    );
    expect(resHit.status).toBe(200);
    expect(resHit.headers.get('X-Cache')).toBe('HIT');
    expect(fetchMock).toHaveBeenCalledTimes(1); // Not called again!
    const hitJson = (await resHit.json()) as { count: number };
    expect(hitJson.count).toBe(1);

    // 4. Edge cache match error falls back to live fetch, and put error is swallowed cleanly
    const throwingCache = {
      match: vi.fn<() => Promise<Response | undefined>>(async () => {
        throw new Error('cache read failure');
      }),
      put: vi.fn<() => Promise<void>>(async () => {
        throw new Error('cache write failure');
      }),
    };
    vi.stubGlobal('caches', { default: throwingCache });
    const ctxFallback = makeCtx();
    const resFallback = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctxFallback.ctx,
    );
    await Promise.all(ctxFallback.pending);
    expect(resFallback.status).toBe(200);
    expect(resFallback.headers.get('X-Cache')).toBe('MISS');
    expect(throwingCache.put).toHaveBeenCalledTimes(1);

    // 5. Parsed buoys.length === 0 does NOT write empty payload to edge cache
    const emptyPutMock = vi.fn<() => Promise<void>>(async () => {});
    vi.stubGlobal('caches', {
      default: {
        match: vi.fn<() => Promise<Response | undefined>>(async () => undefined),
        put: emptyPutMock,
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('# only header comments\n', { status: 200 })),
    );
    const ctxEmpty = makeCtx();
    const resEmpty = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctxEmpty.ctx,
    );
    await Promise.all(ctxEmpty.pending);
    expect(resEmpty.status).toBe(200);
    expect(((await resEmpty.json()) as { count: number }).count).toBe(0);
    expect(emptyPutMock).not.toHaveBeenCalled();
  });

  it('returns 502 on upstream NDBC HTTP failure, empty body, oversize body, network error, and 8s timeout', async () => {
    vi.stubGlobal('caches', undefined);
    const { ctx } = makeCtx();

    // 1. Upstream HTTP 503
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('service unavailable', { status: 503 })),
    );
    const r503 = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctx,
    );
    expect(r503.status).toBe(502);
    expect(await r503.json()).toEqual({ error: 'Upstream NDBC buoys unavailable' });

    // 2. Empty upstream body
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('', { status: 200 })),
    );
    const rEmpty = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctx,
    );
    expect(rEmpty.status).toBe(502);
    expect(await rEmpty.json()).toEqual({ error: 'Upstream NDBC payload invalid or too large' });

    // 3. Oversize upstream body (> 512 KB)
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('x'.repeat(520_000), { status: 200 })),
    );
    const rHuge = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctx,
    );
    expect(rHuge.status).toBe(502);
    expect(await rHuge.json()).toEqual({ error: 'Upstream NDBC payload invalid or too large' });

    // 4. Network error
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('dns failed');
      }),
    );
    const rNet = await handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctx,
    );
    expect(rNet.status).toBe(502);
    expect(await rNet.json()).toEqual({ error: 'Upstream NDBC buoys timeout' });

    // 5. 8-second AbortController timeout
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Timed out', 'AbortError'));
            });
          }),
      ),
    );
    const pendingTimeout = handleBuoysRoute(
      new Request('https://baric-api.mike10010100.com/v1/buoys'),
      ctx,
    );
    await vi.advanceTimersByTimeAsync(8_100);
    const rTimeout = await pendingTimeout;
    expect(rTimeout.status).toBe(502);
    expect(await rTimeout.json()).toEqual({ error: 'Upstream NDBC buoys timeout' });
  });
});

// ── 3. Push Cron Uncovered Helpers, NWS/ECCC Edge Cases, Grid Forecasts & Delivery ──

describe('worker/src/pushCron.ts comprehensive branch coverage', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('covers regional coordinate checks, VAPID config, VTEC parsing, escalation flags, and warning classification', () => {
    const db = new FullMemoryD1();
    expect(getVapidConfig(makeEnv(db))).toBeNull();
    expect(
      getVapidConfig(makeEnv(db, { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_JWK: '{}' }))?.subject,
    ).toBe('mailto:alerts@baric.app');
    expect(
      getVapidConfig(
        makeEnv(db, {
          VAPID_PUBLIC_KEY: 'pub',
          VAPID_PRIVATE_JWK: '{}',
          VAPID_SUBJECT: 'mailto:ops@baric.app',
        }),
      )?.subject,
    ).toBe('mailto:ops@baric.app');

    // isUsNwsCoord: CONUS, Aleutians, Guam, American Samoa, international, non-finite
    expect(isUsNwsCoord(40.7, -74.0)).toBe(true);
    expect(isUsNwsCoord(52.5, 175.0)).toBe(true); // Western Aleutians
    expect(isUsNwsCoord(13.5, 144.8)).toBe(true); // Guam
    expect(isUsNwsCoord(-14.3, -170.7)).toBe(true); // American Samoa
    expect(isUsNwsCoord(51.5, -0.12)).toBe(false); // London
    expect(isUsNwsCoord(Number.NaN, -74.0)).toBe(false);
    expect(isUsNwsCoord(40.0, Number.POSITIVE_INFINITY)).toBe(false);

    // isCanadaCoord
    expect(isCanadaCoord(43.65, -79.38)).toBe(true);
    expect(isCanadaCoord(49.28, -123.12)).toBe(true);
    expect(isCanadaCoord(25.76, -80.19)).toBe(false);
    expect(isCanadaCoord(51.5, -0.12)).toBe(false);
    expect(isCanadaCoord(Number.NaN, -79.0)).toBe(false);

    // VTEC helpers
    expect(isExpirationOnlyVtec(null)).toBe(false);
    expect(isExpirationOnlyVtec([])).toBe(false);
    expect(isExpirationOnlyVtec([123, 'not-vtec'])).toBe(false);
    expect(extractVtecEventKey(null)).toBeNull();
    expect(
      extractVtecEventKey([42, '/O.EXP.KSTO.WS.W.0001.000000T0000Z-261227T0600Z/']),
    ).toBeNull();

    // isNwsEscalation across every branch
    expect(isNwsEscalation({ severity: 'Extreme' })).toBe(true);
    expect(isNwsEscalation({ description: 'This is a FLASH FLOOD EMERGENCY for downtown' })).toBe(
      true,
    );
    expect(isNwsEscalation({ description: 'Particularly Dangerous Situation tornado watch' })).toBe(
      true,
    );
    expect(isNwsEscalation({ parameters: { tornadoDetection: 'not-array' } })).toBe(false);
    expect(isNwsEscalation({ parameters: { tornadoDetection: [123, 'RADAR INDICATED'] } })).toBe(
      false,
    );
    expect(isNwsEscalation({ parameters: { tornadoDamageThreat: ['CONSIDERABLE'] } })).toBe(true);
    expect(isNwsEscalation({ parameters: { thunderstormDamageThreat: ['DESTRUCTIVE'] } })).toBe(
      true,
    );
    expect(isNwsEscalation({ parameters: { flashFloodDamageThreat: ['CATASTROPHIC'] } })).toBe(
      true,
    );

    // classifyWarningLevel remaining extreme events
    expect(classifyWarningLevel('Hurricane Warning', 'Severe')).toBe('extreme');
    expect(classifyWarningLevel('Tsunami Warning', 'Severe')).toBe('extreme');
  });

  it('returns early on missing VAPID config or empty subscriber table while pruning expired sent_notifications', async () => {
    const db = new FullMemoryD1();
    const fx = await generateCryptoFixtures();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // Missing VAPID -> skips DB completely
    db.sent.set('s1::old', { sub_id: 's1', dedupe_key: 'old', expires_at: Date.now() - 10_000 });
    await runPushCronTick(makeEnv(db));
    expect(db.sent.size).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();

    // Valid VAPID + empty push_subscriptions -> prunes expired sent_notifications, zero fetches
    db.sent.set('s1::fresh', {
      sub_id: 's1',
      dedupe_key: 'fresh',
      expires_at: Date.now() + 60_000,
    });
    await runPushCronTick(
      makeEnv(db, {
        VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
        VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
      }),
    );
    expect(db.sent.has('s1::old')).toBe(false);
    expect(db.sent.has('s1::fresh')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips malformed/disabled/muted subscriber rows and handles NWS/ECCC fetch errors & zone cache edge cases', async () => {
    const fx = await generateCryptoFixtures();
    const db = new FullMemoryD1();
    const now = Date.now();
    const validEndpoint = 'https://fcm.googleapis.com/fcm/send/zone-edge-sub';

    // Bad endpoint, disabled rules, all places muted, corrupted JSON -> all ignored cleanly
    db.subs.set(
      'bad-ep',
      makeSubRow({
        id: 'bad-ep',
        endpoint: 'https://evil.example/push',
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'p1', name: 'NYC', lat: 40.71, lon: -74.0 }],
      }),
    );
    db.subs.set(
      'disabled',
      makeSubRow({
        id: 'disabled',
        endpoint: 'https://fcm.googleapis.com/fcm/send/dis',
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'p1', name: 'NYC', lat: 40.71, lon: -74.0 }],
        rules: { enabled: false },
      }),
    );
    db.subs.set(
      'muted',
      makeSubRow({
        id: 'muted',
        endpoint: 'https://fcm.googleapis.com/fcm/send/mut',
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'p1', name: 'NYC', lat: 40.71, lon: -74.0, muted: true }],
      }),
    );
    const corruptRow = makeSubRow({
      id: 'corrupt',
      endpoint: 'https://fcm.googleapis.com/fcm/send/cor',
      p256dh: fx.p256dh,
      auth: fx.auth,
      places: [{ id: 'p1', name: 'NYC', lat: 40.71, lon: -74.0 }],
    });
    corruptRow.rules_json = '{bad-json';
    db.subs.set('corrupt', corruptRow);

    // Valid subscriber with 10 distinct US cells (tests MAX_UNCACHED_NWS_ZONE_LOOKUPS = 8 cap)
    // plus stale/corrupt/non-array zone cache entries
    const placesSub1 = [
      { id: 'c0', name: 'P0', lat: 35.0, lon: -90.0 },
      { id: 'c1', name: 'P1', lat: 36.0, lon: -91.0 },
      { id: 'c2', name: 'P2', lat: 37.0, lon: -92.0 },
      { id: 'c3', name: 'P3', lat: 38.0, lon: -93.0 },
      { id: 'c4', name: 'P4', lat: 39.0, lon: -94.0 },
      { id: 'c5', name: 'P5', lat: 40.0, lon: -95.0 },
    ];
    const placesSub2 = [
      { id: 'c6', name: 'P6', lat: 41.0, lon: -96.0 },
      { id: 'c7', name: 'P7', lat: 42.0, lon: -97.0 },
      { id: 'c8', name: 'P8', lat: 43.0, lon: -98.0 },
      { id: 'c9', name: 'P9', lat: 44.0, lon: -99.0 },
    ];
    db.subs.set(
      'sub-us-1',
      makeSubRow({
        id: 'sub-us-1',
        endpoint: validEndpoint,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: placesSub1,
      }),
    );
    db.subs.set(
      'sub-us-2',
      makeSubRow({
        id: 'sub-us-2',
        endpoint: 'https://fcm.googleapis.com/fcm/send/zone-edge-sub-2',
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: placesSub2,
      }),
    );

    // Seed expired cache for c0, invalid JSON cache for c1, non-array JSON cache for c2
    db.zones.set(nwsZoneCellKey(35.0, -90.0), {
      cell_key: nwsZoneCellKey(35.0, -90.0),
      zones_json: '["old"]',
      updated_at: now - 10 * 86_400_000,
    });
    db.zones.set(nwsZoneCellKey(36.0, -91.0), {
      cell_key: nwsZoneCellKey(36.0, -91.0),
      zones_json: '{bad-json',
      updated_at: now,
    });
    db.zones.set(nwsZoneCellKey(37.0, -92.0), {
      cell_key: nwsZoneCellKey(37.0, -92.0),
      zones_json: '{"not":"array"}',
      updated_at: now,
    });

    let pointsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const u = parseFetchUrl(input);
        if (u.hostname === 'api.weather.gov' && u.pathname === '/alerts/active') {
          return new Response('upstream error', { status: 503 });
        }
        if (u.hostname === 'api.weather.gov' && u.pathname.startsWith('/points/')) {
          pointsCalls++;
          if (pointsCalls === 1) {
            return new Response(
              JSON.stringify({
                properties: {
                  county: 'https://api.weather.gov/zones/county/ARC001',
                  fireWeatherZone: 'https://api.weather.gov/zones/fire/ARZ001',
                },
              }),
              { status: 200 },
            );
          }
          if (pointsCalls === 2) return new Response('err', { status: 500 });
          if (pointsCalls === 3) return new Response(JSON.stringify({}), { status: 200 });
          if (pointsCalls === 4) throw new TypeError('points network error');
          return new Response(JSON.stringify({ status: 404 }), { status: 404 });
        }
        if (u.hostname === 'api.weather.gc.ca') {
          if (u.searchParams.get('alert_type') === 'warning') {
            return new Response('eccc down', { status: 500 });
          }
          throw new TypeError('eccc net err');
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const env = makeEnv(db, {
      VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
      VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
    });
    await runPushCronTick(env);

    // Capped at MAX_UNCACHED_NWS_ZONE_LOOKUPS (8) out of 10 uncached cells
    expect(pointsCalls).toBe(8);
    // Cell 0 refreshed with county + fireWeatherZone
    expect(db.zones.get(nwsZoneCellKey(35.0, -90.0))?.zones_json).toContain('arz001');

    // Also cover NWS network exception + non-fatal D1 error on nws_point_zones read/write
    db.failPredicate = (sql) =>
      sql.includes('nws_point_zones') ? new Error('no such table: nws_point_zones') : null;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const u = parseFetchUrl(input);
        if (u.hostname === 'api.weather.gov' && u.pathname === '/alerts/active') {
          throw new TypeError('nws offline');
        }
        if (u.hostname === 'api.weather.gov' && u.pathname.startsWith('/points/')) {
          return new Response(
            JSON.stringify({
              properties: { county: 'https://api.weather.gov/zones/county/ARC001' },
            }),
            { status: 200 },
          );
        }
        if (u.hostname === 'api.weather.gc.ca') {
          return new Response(JSON.stringify({ features: 'not-an-array' }), { status: 200 });
        }
        return new Response('ok', { status: 200 });
      }),
    );
    await runPushCronTick(env);
  });

  it('handles ECCC severity/expiry/dedupe/multi-place filtering and NWS advisory/no-VTEC/quiet-no-bypass/bbox-miss paths', async () => {
    const fx = await generateCryptoFixtures();
    const db = new FullMemoryD1();
    const curUtcHr = new Date().getUTCHours();

    const subCaEp = 'https://updates.push.services.mozilla.com/wpush/v2/ca-multi';
    const subUsAdvEp = 'https://fcm.googleapis.com/fcm/send/us-advisory';
    const subQuietStrictEp = 'https://fcm.googleapis.com/fcm/send/us-quiet-strict';
    const subNoWarnEp = 'https://fcm.googleapis.com/fcm/send/no-severe-warn';

    // Canada subscriber with 3 places: one inside polygon, one inside bbox but outside L-shaped polygon, one far away
    db.subs.set(
      'sub-ca',
      makeSubRow({
        id: 'sub-ca',
        endpoint: subCaEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [
          { id: 'mtl', name: 'Montreal', lat: 45.5, lon: -73.6 },
          { id: 'laval', name: 'Laval Outside', lat: 45.95, lon: -73.05 }, // inside bbox, outside L-polygon
          { id: 'yvr', name: 'Vancouver', lat: 49.28, lon: -123.12 },
        ],
        rules: { warningTier: 'all', severeWarnings: true },
      }),
    );

    // US subscriber subscribed to `all` tier (receives Advisory with urgency normal, ttl 1200)
    db.subs.set(
      'sub-us-adv',
      makeSubRow({
        id: 'sub-us-adv',
        endpoint: subUsAdvEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [
          { id: 'den', name: 'Denver', lat: 39.74, lon: -104.99 },
          { id: 'far', name: 'Austin', lat: 30.27, lon: -97.74 },
        ],
        rules: { warningTier: 'all', severeWarnings: true },
      }),
    );

    // US subscriber in quiet hours with quietBypassExtreme: false -> even Tornado Warning suppressed!
    db.subs.set(
      'sub-quiet-strict',
      makeSubRow({
        id: 'sub-quiet-strict',
        endpoint: subQuietStrictEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'den2', name: 'Denver Quiet', lat: 39.74, lon: -104.99 }],
        rules: {
          warningTier: 'all',
          severeWarnings: true,
          quietHoursEnabled: true,
          quietStartHour: curUtcHr,
          quietEndHour: (curUtcHr + 2) % 24,
          quietBypassExtreme: false,
        },
      }),
    );

    // Subscriber with severeWarnings: false -> skips NWS & ECCC candidate collection
    db.subs.set(
      'sub-no-warn',
      makeSubRow({
        id: 'sub-no-warn',
        endpoint: subNoWarnEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'mtl2', name: 'Montreal Off', lat: 45.5, lon: -73.6 }],
        rules: { severeWarnings: false },
      }),
    );

    // Canada subscriber with extreme-only tier -> filters out Moderate ECCC watch & NWS Advisory
    const subCaExtremeEp = 'https://updates.push.services.mozilla.com/wpush/v2/ca-extreme';
    db.subs.set(
      'sub-ca-extreme',
      makeSubRow({
        id: 'sub-ca-extreme',
        endpoint: subCaExtremeEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'mtl3', name: 'Montreal Extreme', lat: 45.5, lon: -73.6 }],
        rules: { warningTier: 'extreme', severeWarnings: true },
      }),
    );

    // Pre-cache zones: Denver has COZ040, Austin has [] (empty -> zone mismatch)
    db.zones.set(nwsZoneCellKey(39.74, -104.99), {
      cell_key: nwsZoneCellKey(39.74, -104.99),
      zones_json: JSON.stringify(['https://api.weather.gov/zones/forecast/coz040']),
      updated_at: Date.now(),
    });
    db.zones.set(nwsZoneCellKey(30.27, -97.74), {
      cell_key: nwsZoneCellKey(30.27, -97.74),
      zones_json: JSON.stringify([]),
      updated_at: Date.now(),
    });
    db.zones.set(nwsZoneCellKey(45.5, -73.6), {
      cell_key: nwsZoneCellKey(45.5, -73.6),
      zones_json: '[]',
      updated_at: Date.now(),
    });
    db.zones.set(nwsZoneCellKey(45.95, -73.05), {
      cell_key: nwsZoneCellKey(45.95, -73.05),
      zones_json: '[]',
      updated_at: Date.now(),
    });
    db.zones.set(nwsZoneCellKey(49.28, -123.12), {
      cell_key: nwsZoneCellKey(49.28, -123.12),
      zones_json: '[]',
      updated_at: Date.now(),
    });

    // L-shaped polygon covering Montreal (45.5, -73.6) whose bbox also includes (45.95, -73.05) in the notch
    const mtlLPoly = {
      type: 'Polygon',
      coordinates: [
        [
          [-74.0, 45.0],
          [-73.0, 45.0],
          [-73.0, 45.7],
          [-73.4, 45.7],
          [-73.4, 46.0],
          [-74.0, 46.0],
          [-74.0, 45.0],
        ],
      ],
    };

    const denPoly = {
      type: 'Polygon',
      coordinates: [
        [
          [-105.2, 39.5],
          [-104.7, 39.5],
          [-104.7, 40.0],
          [-105.2, 40.0],
          [-105.2, 39.5],
        ],
      ],
    };

    const farPoly = {
      type: 'Polygon',
      coordinates: [
        [
          [-66.0, 18.0],
          [-65.0, 18.0],
          [-65.0, 19.0],
          [-66.0, 19.0],
          [-66.0, 18.0],
        ],
      ],
    };

    const deliveredEndpoints: Array<{ url: string; urgency: string; ttl: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const u = parseFetchUrl(input);
        if (u.hostname === 'api.weather.gov' && u.pathname === '/alerts/active') {
          return new Response(
            JSON.stringify({
              features: [
                // Missing event -> ignored
                { id: 'skip-no-event', geometry: denPoly, properties: {} },
                // Neither geometry nor zones -> ignored
                { id: 'skip-empty', geometry: null, properties: { event: 'Wind Advisory' } },
                // Polygon far away -> subscriber bbox miss
                {
                  id: 'far-pr',
                  geometry: farPoly,
                  properties: { event: 'Flood Advisory', severity: 'Minor' },
                },
                // Extreme Tornado Warning in Denver (hits sub-us-adv; suppressed for sub-quiet-strict!)
                {
                  id: 'tor-den',
                  geometry: denPoly,
                  properties: {
                    event: 'Tornado Warning',
                    severity: 'Extreme',
                    // No props.id, no headline, no messageType -> fallbacks exercised
                  },
                },
                // Zone-only Advisory with empty Polygon + non-string/whitespace zones -> hits Denver, misses Austin
                {
                  geometry: { type: 'Polygon', coordinates: [] },
                  properties: {
                    event: 'Wind Advisory',
                    affectedZones: [123, '   ', 'https://api.weather.gov/zones/forecast/COZ040'],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.hostname === 'api.weather.gc.ca') {
          const type = u.searchParams.get('alert_type');
          if (type === 'warning') {
            return new Response(
              JSON.stringify({
                features: [
                  // Ended -> skipped
                  {
                    id: 'eccc-ended',
                    geometry: mtlLPoly,
                    properties: { status_en: 'Ended', alert_name_en: 'Storm Warning' },
                  },
                  // Expired -> skipped
                  {
                    id: 'eccc-expired',
                    geometry: mtlLPoly,
                    properties: {
                      status_en: 'active',
                      expiration_datetime: '2020-01-01T00:00:00Z',
                      alert_name_en: 'Old Warning',
                    },
                  },
                  // Empty polygon -> skipped
                  {
                    id: 'eccc-empty-geom',
                    geometry: { type: 'Polygon', coordinates: [] },
                    properties: { status_en: 'active', alert_name_en: 'Bad Geom' },
                  },
                  // Active red risk warning, no id, no alert_name_en (uses short name), feature_name without province, invalid exp date
                  {
                    geometry: mtlLPoly,
                    properties: {
                      status_en: 'active',
                      alert_type: 'warning',
                      alert_short_name_en: 'Extreme Cold Warning',
                      feature_name_en: 'Greater Montreal',
                      risk_colour_en: 'red',
                      expiration_datetime: 'not-a-valid-date',
                    },
                  },
                  // Active warning in Arctic (bbox miss for Montreal/Vancouver)
                  {
                    id: 'eccc-arctic',
                    geometry: {
                      type: 'Polygon',
                      coordinates: [
                        [
                          [-70.0, 65.0],
                          [-68.0, 65.0],
                          [-68.0, 67.0],
                          [-70.0, 67.0],
                          [-70.0, 65.0],
                        ],
                      ],
                    },
                    properties: {
                      status_en: 'active',
                      alert_type: 'warning',
                      province: 'NU',
                    },
                  },
                ],
              }),
              { status: 200 },
            );
          }
          // Watch feed: includes duplicate ID and a Moderate watch with fallback 'Weather Alert' & 'Canada'
          return new Response(
            JSON.stringify({
              features: [
                {
                  id: 'eccc-watch-1',
                  geometry: mtlLPoly,
                  properties: {
                    status_en: 'active',
                    alert_type: 'watch',
                    risk_colour_en: 'yellow',
                    expiration_datetime: new Date(Date.now() + 3600_000).toISOString(),
                  },
                },
                // Duplicate ID -> deduplicated
                {
                  id: 'eccc-watch-1',
                  geometry: mtlLPoly,
                  properties: {
                    status_en: 'active',
                    alert_type: 'watch',
                    alert_name_en: 'Duplicate Watch',
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (
          u.href === subCaEp ||
          u.href === subCaExtremeEp ||
          u.href === subUsAdvEp ||
          u.href === subQuietStrictEp ||
          u.href === subNoWarnEp
        ) {
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          deliveredEndpoints.push({ url: u.href, urgency: hdrs.Urgency, ttl: hdrs.TTL });
          return new Response('', { status: 201 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    await runPushCronTick(
      makeEnv(db, {
        VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
        VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
      }),
    );

    // sub-ca received 2 alerts (Extreme Cold Warning + Moderate Watch) ONLY for Montreal
    const caPushes = deliveredEndpoints.filter((d) => d.url === subCaEp);
    expect(caPushes).toHaveLength(2);
    expect(caPushes.map((p) => p.urgency).toSorted()).toEqual(['high', 'normal']);

    // sub-ca-extreme received ONLY the 1 Extreme alert (Moderate Watch filtered by warningTier)
    expect(deliveredEndpoints.filter((d) => d.url === subCaExtremeEp)).toHaveLength(1);

    // sub-us-adv received 2 alerts (Tornado Warning high/3600 + Wind Advisory normal/1200)
    const usAdvPushes = deliveredEndpoints.filter((d) => d.url === subUsAdvEp);
    expect(usAdvPushes).toHaveLength(2);
    expect(usAdvPushes.map((p) => p.ttl).toSorted()).toEqual(['1200', '3600']);

    // sub-quiet-strict and sub-no-warn received ZERO pushes
    expect(deliveredEndpoints.filter((d) => d.url === subQuietStrictEp)).toHaveLength(0);
    expect(deliveredEndpoints.filter((d) => d.url === subNoWarnEp)).toHaveLength(0);
  });

  it('evaluates hyperlocal Open-Meteo grid alerts (rain/snow/freezing rain, heavy filter, metric/imperial wind & freeze, quiet suppression, cell caps, international coords)', async () => {
    const fx = await generateCryptoFixtures();
    const db = new FullMemoryD1();
    const curUtcHr = new Date().getUTCHours();

    const londonEp = 'https://fcm.googleapis.com/fcm/send/intl-london';
    const tokyoEp = 'https://fcm.googleapis.com/fcm/send/intl-tokyo';
    const parisEp = 'https://fcm.googleapis.com/fcm/send/intl-paris';
    const quietEp = 'https://fcm.googleapis.com/fcm/send/intl-quiet';

    // 1. London (metric): heavy freezing rain + metric wind + wind-chill freeze (tempC > 0, apparentC <= 0)
    db.subs.set(
      'sub-london',
      makeSubRow({
        id: 'sub-london',
        endpoint: londonEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        units: 'metric',
        failCount: 2, // Should reset to 0 on successful delivery!
        places: [
          { id: 'lon', name: 'London', lat: 51.51, lon: -0.12 },
          // Same 0.1 deg grid cell as London -> spatially deduplicated to 1 Open-Meteo fetch
          { id: 'lon-near', name: 'Westminster', lat: 51.5, lon: -0.13 },
        ],
        rules: {
          severeWarnings: true, // Non-US/non-CA -> must NOT fetch NWS or ECCC!
          rainOnset: true,
          precipMinIntensity: 'heavy',
          highWindThresholdKmh: 64,
          freezeAlert: true,
        },
      }),
    );

    // 2. Tokyo (imperial): snow onset at +30m (via snowfall > 0.02) + imperial wind + imperial freeze
    db.subs.set(
      'sub-tokyo',
      makeSubRow({
        id: 'sub-tokyo',
        endpoint: tokyoEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        units: 'imperial',
        places: [{ id: 'tyo', name: 'Tokyo', lat: 35.68, lon: 139.77 }],
        rules: {
          severeWarnings: false,
          rainOnset: true,
          precipMinIntensity: 'any',
          highWindThresholdKmh: 48,
          freezeAlert: true,
        },
      }),
    );

    // 3. Paris: light rain filtered out by `heavy`, plus Berlin (nowWet), Rome (dry), Madrid (HTTP 429), Lisbon (net error), Oslo (missing current), Zurich (capped!)
    db.subs.set(
      'sub-eu-edge',
      makeSubRow({
        id: 'sub-eu-edge',
        endpoint: parisEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        units: 'metric',
        places: [
          { id: 'par', name: 'Paris', lat: 48.86, lon: 2.35 },
          { id: 'ber', name: 'Berlin', lat: 52.52, lon: 13.4 },
          { id: 'rom', name: 'Rome', lat: 41.9, lon: 12.5 },
          { id: 'mad', name: 'Madrid', lat: 40.42, lon: -3.7 },
          { id: 'lis', name: 'Lisbon', lat: 38.72, lon: -9.14 },
          { id: 'osl', name: 'Oslo', lat: 59.91, lon: 10.75 },
        ],
        rules: {
          severeWarnings: false,
          rainOnset: true,
          precipMinIntensity: 'heavy',
          highWindThresholdKmh: 80,
          freezeAlert: true,
        },
      }),
    );

    // 4. Quiet hours international subscriber -> skipped from Open-Meteo grid checks
    db.subs.set(
      'sub-quiet',
      makeSubRow({
        id: 'sub-quiet',
        endpoint: quietEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'syd', name: 'Sydney', lat: -33.87, lon: 151.21 }],
        rules: {
          severeWarnings: false,
          rainOnset: true,
          quietHoursEnabled: true,
          quietStartHour: curUtcHr,
          quietEndHour: (curUtcHr + 2) % 24,
        },
      }),
    );

    let nwsOrEcccCalls = 0;
    const openMeteoCoords: string[] = [];
    const pushCountByEndpoint = new Map<string, number>();

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const u = parseFetchUrl(input);
        if (u.hostname === 'api.weather.gov' || u.hostname === 'api.weather.gc.ca') {
          nwsOrEcccCalls++;
          return new Response('{}', { status: 200 });
        }
        if (u.hostname === 'api.open-meteo.com') {
          const lat = u.searchParams.get('latitude') ?? '';
          const lon = u.searchParams.get('longitude') ?? '';
          openMeteoCoords.push(`${lat},${lon}`);

          if (lat === '51.50') {
            // London: heavy freezing rain at +15m, gust 72 km/h, temp 2C, apparent -1C
            return new Response(
              JSON.stringify({
                current: {
                  temperature_2m: 2,
                  apparent_temperature: -1,
                  precipitation: 0,
                  wind_gusts_10m: 72,
                },
                minutely_15: {
                  precipitation: [0, 1.2, 0.5, 0],
                  snowfall: [0, 0, 0, 0],
                  weather_code: [3, 66, 66, 3],
                },
              }),
              { status: 200 },
            );
          }
          if (lat === '35.70') {
            // Tokyo: dry at +15m, snow at +30m via snowfall, gust 55 km/h, temp -2C
            return new Response(
              JSON.stringify({
                current: {
                  temperature_2m: -2,
                  apparent_temperature: -5,
                  precipitation: 0,
                  wind_gusts_10m: 55,
                },
                minutely_15: {
                  precipitation: [0, 0, 0, 0],
                  snowfall: [0, 0, 0.5, 0],
                  weather_code: [0, 0, 73, 0],
                },
              }),
              { status: 200 },
            );
          }
          if (lat === '48.90') {
            // Paris: light rain (0.2mm < 0.75mm heavy threshold), warm, calm
            return new Response(
              JSON.stringify({
                current: {
                  temperature_2m: 14,
                  apparent_temperature: 14,
                  precipitation: 0,
                  wind_gusts_10m: 20,
                },
                minutely_15: {
                  precipitation: [0, 0.2, 0, 0],
                  snowfall: [0, 0, 0, 0],
                  weather_code: [0, 61, 0, 0],
                },
              }),
              { status: 200 },
            );
          }
          if (lat === '52.50') {
            // Berlin: already raining now (nowWet = true) + missing optional fields
            return new Response(
              JSON.stringify({
                current: { precipitation: 0.3 },
              }),
              { status: 200 },
            );
          }
          if (lat === '41.90') {
            // Rome: completely dry, no onset
            return new Response(
              JSON.stringify({
                current: { temperature_2m: 18, precipitation: 0, wind_gusts_10m: 10 },
                minutely_15: {
                  precipitation: [0, 0, 0, 0],
                  snowfall: [0, 0, 0, 0],
                  weather_code: [0, 0, 0, 0],
                },
              }),
              { status: 200 },
            );
          }
          if (lat === '40.40') {
            return new Response('rate limited', { status: 429 });
          }
          if (lat === '38.70') {
            throw new TypeError('open-meteo unreachable');
          }
          // Oslo: missing `current`
          return new Response(JSON.stringify({}), { status: 200 });
        }
        if (u.href === londonEp || u.href === tokyoEp || u.href === parisEp || u.href === quietEp) {
          pushCountByEndpoint.set(u.href, (pushCountByEndpoint.get(u.href) ?? 0) + 1);
          return new Response('', { status: 201 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    await runPushCronTick(
      makeEnv(db, {
        VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
        VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
        MAX_PUSH_PER_TICK: 'not-a-number', // Exercises clampEnvInt fallback
        MAX_WEATHER_CELLS_PER_TICK: '8',
      }),
    );

    // Zero NWS/ECCC calls for international-only subscribers
    expect(nwsOrEcccCalls).toBe(0);
    // Sydney (quiet) was NOT fetched; London+Westminster deduplicated to 1 cell -> 8 cells total
    expect(openMeteoCoords).toHaveLength(8);
    expect(openMeteoCoords.some((c) => c.startsWith('-33.90'))).toBe(false);

    // London got 6 pushes (2 places x [freezing rain, wind, freeze]) and fail_count reset from 2 -> 0
    expect(pushCountByEndpoint.get(londonEp)).toBe(6);
    expect(db.subs.get('sub-london')?.fail_count).toBe(0);
    // Tokyo got 3 pushes (snow onset + wind + freeze)
    expect(pushCountByEndpoint.get(tokyoEp)).toBe(3);
    // Paris/Berlin/Rome/Madrid/Lisbon/Oslo generated 0 pushes
    expect(pushCountByEndpoint.get(parisEp) ?? 0).toBe(0);
    expect(pushCountByEndpoint.get(quietEp) ?? 0).toBe(0);
  });

  it('prunes 404/410 subscriptions mid-tick skipping remaining candidates, caps MAX_PUSH_PER_TICK, handles 429 without pruning, and isolates D1 delivery errors', async () => {
    const fx = await generateCryptoFixtures();
    const db = new FullMemoryD1();

    const gone404Ep = 'https://fcm.googleapis.com/fcm/send/gone-404-multi';
    const rate429Ep = 'https://fcm.googleapis.com/fcm/send/transient-429';
    const d1ErrEp = 'https://fcm.googleapis.com/fcm/send/d1-err-sub';
    const cappedEp = 'https://fcm.googleapis.com/fcm/send/cap-sub';

    // Subscriber with 2 alerts that returns 404 on first -> second candidate MUST be skipped via prunedSubIds!
    db.subs.set(
      'sub-404',
      makeSubRow({
        id: 'sub-404',
        endpoint: gone404Ep,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [
          { id: 'p1', name: 'P1', lat: 51.5, lon: -0.1 },
          { id: 'p2', name: 'P2', lat: 51.5, lon: -0.1 },
        ],
        rules: { severeWarnings: false, rainOnset: true, freezeAlert: true },
      }),
    );

    // Subscriber returning 429 -> fail_count incremented, NOT pruned
    db.subs.set(
      'sub-429',
      makeSubRow({
        id: 'sub-429',
        endpoint: rate429Ep,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [{ id: 'p3', name: 'P3', lat: 51.5, lon: -0.1 }],
        rules: { severeWarnings: false, rainOnset: true },
      }),
    );

    // Subscriber whose sent_notifications check throws a D1 Error & another throwing non-Error string -> caught in deliverOneCandidate
    db.subs.set(
      'sub-d1-err',
      makeSubRow({
        id: 'sub-d1-err',
        endpoint: d1ErrEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [
          { id: 'p4', name: 'P4', lat: 51.5, lon: -0.1 },
          { id: 'p5', name: 'P5', lat: 51.5, lon: -0.1 },
        ],
        rules: { severeWarnings: false, rainOnset: true },
      }),
    );

    // Subscriber with 6 candidates while MAX_PUSH_PER_TICK is clamped to min=5
    db.subs.set(
      'sub-cap',
      makeSubRow({
        id: 'sub-cap',
        endpoint: cappedEp,
        p256dh: fx.p256dh,
        auth: fx.auth,
        places: [
          { id: 'c1', name: 'C1', lat: 51.5, lon: -0.1 },
          { id: 'c2', name: 'C2', lat: 51.5, lon: -0.1 },
          { id: 'c3', name: 'C3', lat: 51.5, lon: -0.1 },
        ],
        rules: {
          severeWarnings: false,
          rainOnset: true,
          highWindThresholdKmh: 48,
          freezeAlert: true,
        },
      }),
    );

    let d1ErrCount = 0;
    db.failPredicate = (sql, op, params) => {
      if (op === 'first' && sql.includes('FROM sent_notifications') && params[0] === 'sub-d1-err') {
        d1ErrCount++;
        return d1ErrCount === 1 ? new Error('D1 read timeout') : 'raw d1 string error';
      }
      return null;
    };

    let gone404Attempts = 0;
    let capSentCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const u = parseFetchUrl(input);
        if (u.hostname === 'api.open-meteo.com') {
          return new Response(
            JSON.stringify({
              current: {
                temperature_2m: -1,
                apparent_temperature: -4,
                precipitation: 0,
                wind_gusts_10m: 60,
              },
              minutely_15: {
                precipitation: [0, 0.4, 0, 0],
                snowfall: [0, 0, 0, 0],
                weather_code: [0, 61, 0, 0],
              },
            }),
            { status: 200 },
          );
        }
        if (u.href === gone404Ep) {
          gone404Attempts++;
          return new Response('Not Found', { status: 404 });
        }
        if (u.href === rate429Ep) {
          return new Response('Rate limited', { status: 429 });
        }
        if (u.href === cappedEp) {
          capSentCount++;
          return new Response('', { status: 201 });
        }
        return new Response('', { status: 201 });
      }),
    );

    await runPushCronTick(
      makeEnv(db, {
        VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
        VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
        MAX_PUSH_PER_TICK: '1', // Clamped to min 5 -> stops after 5 successful sends!
      }),
    );

    expect(gone404Attempts).toBe(1); // Skipped all remaining candidates after first 404 prune
    expect(db.subs.has('sub-404')).toBe(false);
    expect(db.subs.has('sub-429')).toBe(true);
    expect(db.subs.get('sub-429')?.fail_count).toBe(1);
    expect(d1ErrCount).toBe(2);
    expect(capSentCount).toBe(5);

    // Also verify undefined `results` from push_subscriptions query returns cleanly
    const undefDb = new FullMemoryD1();
    undefDb.undefinedResults = true;
    await runPushCronTick(
      makeEnv(undefDb, {
        VAPID_PUBLIC_KEY: fx.vapid.publicKeyB64Url,
        VAPID_PRIVATE_JWK: fx.vapid.privateJwkJson,
      }),
    );
  });
});

// ── 4. HTTP Bounded Readers, Constant-Time Auth & WebPush Crypto/Error Paths ──

describe('worker/src/http.ts & worker/src/webpush.ts edge cases', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('enforces Content-Length, streaming byte caps, JSON object checks, and error handling in readBoundedJson & readBoundedText', async () => {
    // Content-Length invalid (non-numeric and negative)
    const badCl = new Request('https://baric.app/test', {
      method: 'POST',
      headers: { 'Content-Length': 'NaN' },
      body: '{}',
    });
    expect(await readBoundedJson(badCl, 100)).toEqual({ ok: false, reason: 'invalid' });

    const negCl = new Request('https://baric.app/test', {
      method: 'POST',
      headers: { 'Content-Length': '-5' },
      body: '{}',
    });
    expect(await readBoundedJson(negCl, 100)).toEqual({ ok: false, reason: 'invalid' });

    // Content-Length > maxBytes short-circuits immediately
    const bigCl = new Request('https://baric.app/test', {
      method: 'POST',
      headers: { 'Content-Length': '500' },
      body: '{}',
    });
    expect(await readBoundedJson(bigCl, 100)).toEqual({ ok: false, reason: 'too_large' });

    // Null body & empty body
    const nullBodyReq = new Request('https://baric.app/test', { method: 'POST' });
    expect(await readBoundedJson(nullBodyReq, 100)).toEqual({ ok: false, reason: 'invalid' });

    const emptyBodyReq = new Request('https://baric.app/test', { method: 'POST', body: '' });
    expect(await readBoundedJson(emptyBodyReq, 100)).toEqual({ ok: false, reason: 'invalid' });

    // Non-object JSON values (array, null, string)
    expect(
      await readBoundedJson(
        new Request('https://baric.app/test', { method: 'POST', body: '[1,2]' }),
        100,
      ),
    ).toEqual({ ok: false, reason: 'invalid' });
    expect(
      await readBoundedJson(
        new Request('https://baric.app/test', { method: 'POST', body: 'null' }),
        100,
      ),
    ).toEqual({ ok: false, reason: 'invalid' });

    // Multi-chunk stream within limit succeeds
    const enc = new TextEncoder();
    const okStream = makeChunkedStream([enc.encode('{"a":'), enc.encode('1}')]);
    const okReq = new Request('https://baric.app/test', {
      method: 'POST',
      body: okStream,
      duplex: 'half',
    } as RequestInit);
    expect(await readBoundedJson(okReq, 100)).toEqual({ ok: true, data: { a: 1 } });

    // Multi-chunk stream exceeding limit without Content-Length returns too_large
    const overStream = makeChunkedStream([
      enc.encode('{"x":"'),
      enc.encode('a'.repeat(80)),
      enc.encode('"}'),
    ]);
    const overReq = new Request('https://baric.app/test', {
      method: 'POST',
      body: overStream,
      duplex: 'half',
    } as RequestInit);
    expect(await readBoundedJson(overReq, 32)).toEqual({ ok: false, reason: 'too_large' });

    // Stream throwing mid-read returns invalid
    const errStream = makeChunkedStream([enc.encode('{"x":')], {
      errorAfter: new Error('stream cut'),
    });
    const errReq = new Request('https://baric.app/test', {
      method: 'POST',
      body: errStream,
      duplex: 'half',
    } as RequestInit);
    expect(await readBoundedJson(errReq, 100)).toEqual({ ok: false, reason: 'invalid' });

    // readBoundedText: null body, oversize stream, valid multi-chunk stream
    expect(await readBoundedText(new Response(null), 100)).toBeNull();
    expect(
      await readBoundedText(new Response(makeChunkedStream([enc.encode('123456')])), 3),
    ).toBeNull();
    expect(
      await readBoundedText(
        new Response(makeChunkedStream([enc.encode('hel'), enc.encode('lo')])),
        16,
      ),
    ).toBe('hello');

    // verifyBearerSecret: empty expected returns false, match returns true, mismatch returns false
    expect(await verifyBearerSecret('anything', '')).toBe(false);
    expect(await verifyBearerSecret('secret-1', 'secret-1')).toBe(true);
    expect(await verifyBearerSecret('secret-1', 'secret-2')).toBe(false);
  });

  it('covers webpush host/endpoint/key/base64url validation and RFC 8291 encryption/sendWebPush error paths', async () => {
    const fx = await generateCryptoFixtures();

    // isPrivateOrForbiddenHost additional edge cases
    expect(isPrivateOrForbiddenHost('')).toBe(true);
    expect(isPrivateOrForbiddenHost('bad host.com')).toBe(true);
    expect(isPrivateOrForbiddenHost('fcm.googleapis.com.')).toBe(true);
    expect(isPrivateOrForbiddenHost('sub.localhost')).toBe(true);
    expect(isPrivateOrForbiddenHost('box.local')).toBe(true);
    expect(isPrivateOrForbiddenHost('box.localdomain')).toBe(true);
    expect(isPrivateOrForbiddenHost('router.home.arpa')).toBe(true);
    expect(isPrivateOrForbiddenHost('nas.lan')).toBe(true);
    expect(isPrivateOrForbiddenHost('intranet')).toBe(true);
    expect(isPrivateOrForbiddenHost('0x7f.0.0.1')).toBe(true);
    expect(isPrivateOrForbiddenHost('-bad.example.com')).toBe(true);

    // isValidPushEndpoint suffix matches, port 443, and malformed inputs
    expect(isValidPushEndpoint('https://fcm.googleapis.com:443/fcm/send/abc')).toBe(true);
    expect(isValidPushEndpoint('https://us.push.apple.com/token123')).toBe(true);
    expect(isValidPushEndpoint('https://wns2.notify.windows.com/w/?token=abc')).toBe(true);
    expect(isValidPushEndpoint('https://us.push.samsungosp.com/token123')).toBe(true);
    expect(isValidPushEndpoint('https://push.samsungosp.com/token123')).toBe(false);
    expect(isValidPushEndpoint('short')).toBe(false);
    expect(isValidPushEndpoint('https://fcm.googleapis.com/a b')).toBe(false);
    expect(isValidPushEndpoint('not-a-valid-url-at-all-12345')).toBe(false);

    // isValidPushKeys & isImportablePushPublicKey & base64UrlDecode
    const wrongPrefixKey = new Uint8Array(65);
    wrongPrefixKey[0] = 0x02;
    expect(isValidPushKeys('!'.repeat(87), fx.auth)).toBe(false);
    expect(isValidPushKeys(fx.p256dh, 'a'.repeat(50))).toBe(false);
    expect(await isImportablePushPublicKey('short')).toBe(false);
    expect(await isImportablePushPublicKey(base64UrlEncode(wrongPrefixKey))).toBe(false);
    expect(await isImportablePushPublicKey(makeOffCurveP256dh())).toBe(false);
    expect(await isImportablePushPublicKey(fx.p256dh)).toBe(true);
    expect(() => base64UrlDecode('')).toThrow('Invalid base64url encoding');
    expect(() => base64UrlDecode('bad!chars')).toThrow('Invalid base64url encoding');
    expect(base64UrlDecode(base64UrlEncode(new Uint8Array([1, 2])))).toEqual(
      new Uint8Array([1, 2]),
    );
    expect(base64UrlDecode(base64UrlEncode(new Uint8Array([1])))).toEqual(new Uint8Array([1]));

    // encryptWebPushPayload length guards
    const pt = new Uint8Array(new ArrayBuffer(2));
    await expect(
      encryptWebPushPayload(pt, base64UrlEncode(new Uint8Array(10)), fx.auth),
    ).rejects.toThrow('Invalid subscriber p256dh key length');
    await expect(
      encryptWebPushPayload(pt, fx.p256dh, base64UrlEncode(new Uint8Array(8))),
    ).rejects.toThrow('Invalid subscriber auth secret length');

    const validSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/webpush-edge',
      p256dh: fx.p256dh,
      auth: fx.auth,
    };

    // sendWebPush: invalid subscription
    expect(
      await sendWebPush(
        { endpoint: 'https://evil.example/x', p256dh: fx.p256dh, auth: fx.auth },
        { a: 1 },
        fx.vapid,
      ),
    ).toEqual({ ok: false, status: 0, gone: false, detail: 'invalid_subscription' });

    // sendWebPush: payload_too_large (> 3800 bytes)
    expect(await sendWebPush(validSub, { msg: 'x'.repeat(3900) }, fx.vapid)).toEqual({
      ok: false,
      status: 0,
      gone: false,
      detail: 'payload_too_large',
    });

    // sendWebPush: encryption_failed (bad VAPID private JWK)
    expect(
      await sendWebPush(validSub, { msg: 'hi' }, { ...fx.vapid, privateJwkJson: '{not-jwk' }),
    ).toEqual({ ok: false, status: 0, gone: false, detail: 'encryption_failed' });

    // sendWebPush: topic header sanitization, TTL clamping, 302 redirect rejection, bounded error body, null error body, stream read error, AbortError, network error
    const capturedHeaders: Record<string, string>[] = [];
    let pushBehavior: 'ok' | 'redirect' | 'bigErr' | 'nullErr' | 'streamErr' | 'abort' | 'net' =
      'ok';
    const enc = new TextEncoder();

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) => {
        capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
        if (pushBehavior === 'ok') return new Response('', { status: 201 });
        if (pushBehavior === 'redirect') {
          return new Response('moved', {
            status: 302,
            headers: { Location: 'https://evil.example' },
          });
        }
        if (pushBehavior === 'bigErr') {
          // > 512 bytes across chunks + control characters
          const s = makeChunkedStream([
            enc.encode(`Err\x00\n${'A'.repeat(300)}`),
            enc.encode('B'.repeat(400)),
          ]);
          return new Response(s, { status: 429 });
        }
        if (pushBehavior === 'nullErr') {
          return new Response(null, { status: 500 });
        }
        if (pushBehavior === 'streamErr') {
          const s = makeChunkedStream([enc.encode('partial')], { errorAfter: new Error('reset') });
          return new Response(s, { status: 502 });
        }
        if (pushBehavior === 'abort') {
          throw new DOMException('Aborted', 'AbortError');
        }
        throw new TypeError('socket hang up');
      }),
    );

    const ok1 = await sendWebPush(validSub, { t: 1 }, fx.vapid, {
      ttlSec: -10,
      topic: 'storm!@#_1',
    });
    expect(ok1.ok).toBe(true);
    expect(capturedHeaders.at(-1)?.TTL).toBe('0');
    expect(capturedHeaders.at(-1)?.Topic).toBe('storm_1');

    const ok2 = await sendWebPush(validSub, { t: 2 }, fx.vapid, {
      ttlSec: 9_999_999,
      topic: '!!!', // stripped to empty -> no Topic header
    });
    expect(ok2.ok).toBe(true);
    expect(capturedHeaders.at(-1)?.TTL).toBe('2419200');
    expect(capturedHeaders.at(-1)?.Topic).toBeUndefined();

    pushBehavior = 'redirect';
    expect(await sendWebPush(validSub, { t: 3 }, fx.vapid)).toEqual({
      ok: false,
      status: 302,
      gone: false,
      detail: 'redirect_rejected',
    });

    pushBehavior = 'bigErr';
    const bigErrRes = await sendWebPush(validSub, { t: 4 }, fx.vapid);
    expect(bigErrRes.ok).toBe(false);
    expect(bigErrRes.status).toBe(429);
    expect(bigErrRes.detail?.length).toBe(160);
    expect(bigErrRes.detail?.startsWith('Err AAAA')).toBe(true);

    pushBehavior = 'nullErr';
    expect(await sendWebPush(validSub, { t: 5 }, fx.vapid)).toEqual({
      ok: false,
      status: 500,
      gone: false,
      detail: '',
    });

    pushBehavior = 'streamErr';
    const streamErrRes = await sendWebPush(validSub, { t: 6 }, fx.vapid);
    expect(streamErrRes).toEqual({
      ok: false,
      status: 502,
      gone: false,
      detail: 'partial',
    });

    pushBehavior = 'abort';
    expect(await sendWebPush(validSub, { t: 7 }, fx.vapid)).toEqual({
      ok: false,
      status: 0,
      gone: false,
      detail: 'timeout',
    });

    pushBehavior = 'net';
    expect(await sendWebPush(validSub, { t: 8 }, fx.vapid)).toEqual({
      ok: false,
      status: 0,
      gone: false,
      detail: 'network_error',
    });
  });
});

// ── 5. Geo, Health Probes & Sanitize Remaining Branch Coverage ──

describe('worker/src/geo.ts, healthProbes.ts & sanitize.ts remaining branches', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('handles malformed coordinates and deep nesting in geo.ts', () => {
    // Non-array / non-numeric vertices inside Polygon ring
    expect(
      pointInGeometry(-75, 40, {
        type: 'Polygon',
        coordinates: [[null, ['bad', 40], [-70, 30], [-75, 35]]],
      }),
    ).toBe(false);

    // Ring with fewer than 3 points
    expect(
      pointInGeometry(-75, 40, {
        type: 'Polygon',
        coordinates: [
          [
            [-80, 35],
            [-70, 35],
          ],
        ],
      }),
    ).toBe(false);

    // MultiPolygon with non-array coordinates
    expect(pointInGeometry(-75, 40, { type: 'MultiPolygon', coordinates: 'invalid' })).toBe(false);

    // geometryBbox with NaN coords and excessive nesting depth (> 6)
    expect(
      geometryBbox({
        type: 'Polygon',
        coordinates: [[[Number.NaN, Number.POSITIVE_INFINITY]]],
      }),
    ).toBeNull();
    expect(
      geometryBbox({
        type: 'Polygon',
        coordinates: [[[[[[[[-75, 40]]]]]]]],
      }),
    ).toBeNull();
  });

  it('handles probe fetch errors (Error & non-Error), D1 write errors, and webhook failure resilience in healthProbes.ts', async () => {
    const db = new FullMemoryD1();
    seedAllUpstreams(db);
    // Pre-seed consecutive_fails = 1 so next failure hits >= 2 and fires webhook
    const nwsRow = db.upstreams.get('nws-alerts');
    if (nwsRow) nwsRow.consecutive_fails = 1;

    let throwRawOnce = true;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const u = parseFetchUrl(input);
        if (u.hostname === 'hooks.slack.com') {
          throw new TypeError('webhook unreachable');
        }
        if (u.hostname === 'api.weather.gov') {
          throw new Error('socket closed');
        }
        if (u.hostname === 'api.open-meteo.com' && throwRawOnce) {
          throwRawOnce = false;
          // oxlint-disable-next-line no-throw-literal -- testing non-Error catch path
          throw 'non-error failure';
        }
        return new Response('ok', { status: 200 });
      }),
    );

    let writeErrIdx = 0;
    db.failPredicate = (sql, op) => {
      if (op === 'run' && sql.startsWith('INSERT INTO upstream_health')) {
        writeErrIdx++;
        return writeErrIdx === 1 ? new Error('db write readonly') : 'raw db write error';
      }
      return null;
    };

    const results = await runUpstreamHealthProbes(
      makeEnv(db, { ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T1/B1/TEST' }),
    );
    expect(results).toHaveLength(UPSTREAM_PROBES.length);
    const nwsRes = results.find((r) => r.provider === 'nws-alerts');
    expect(nwsRes?.ok).toBe(false);
    expect(nwsRes?.detail).toBe('socket closed');
    const omRes = results.find((r) => r.provider === 'open-meteo');
    expect(omRes?.ok).toBe(false);
    expect(omRes?.detail).toBe('fetch_error');
  });

  it('covers sanitizePlaces, sanitizeRules, and isQuietLocalHour daytime & overnight wrap windows', () => {
    expect(sanitizePlaces('not-an-array')).toEqual([]);
    expect(
      sanitizePlaces([
        null,
        { lat: 'bad', lon: 0 },
        { lat: Number.NaN, lon: 0 },
        { lat: 40.5, lon: -74.5, name: '   ', id: '   ' },
        { lat: 41.25, lon: -73.75 },
      ]),
    ).toEqual([
      { id: '40.500,-74.500', name: 'Saved Place', lat: 40.5, lon: -74.5, muted: false },
      { id: '41.250,-73.750', name: 'Saved Place', lat: 41.25, lon: -73.75, muted: false },
    ]);

    expect(sanitizeRules(null).warningTier).toBe('warnings');
    expect(sanitizeRules({ highWindThresholdKmh: 48, quietStartHour: Number.NaN })).toMatchObject({
      highWindThresholdKmh: 48,
      quietStartHour: 22,
    });
    expect(sanitizeRules({ highWindThresholdKmh: 64 }).highWindThresholdKmh).toBe(64);
    expect(sanitizeRules({ highWindThresholdKmh: 80 }).highWindThresholdKmh).toBe(80);

    // isQuietLocalHour with deterministic fake clock
    vi.useFakeTimers();
    const baseRules = sanitizeRules({
      quietHoursEnabled: true,
      quietStartHour: 22,
      quietEndHour: 7,
    });

    // Disabled
    expect(isQuietLocalHour({ ...baseRules, quietHoursEnabled: false }, 0)).toBe(false);
    // start === end
    expect(isQuietLocalHour({ ...baseRules, quietStartHour: 10, quietEndHour: 10 }, 0)).toBe(false);

    // Overnight wrap (22..7): 23:00 UTC -> quiet, 03:00 UTC -> quiet, 14:00 UTC -> not quiet
    vi.setSystemTime(Date.UTC(2026, 11, 27, 23, 0, 0));
    expect(isQuietLocalHour(baseRules, 0)).toBe(true);
    vi.setSystemTime(Date.UTC(2026, 11, 27, 3, 0, 0));
    expect(isQuietLocalHour(baseRules, 0)).toBe(true);
    vi.setSystemTime(Date.UTC(2026, 11, 27, 14, 0, 0));
    expect(isQuietLocalHour(baseRules, 0)).toBe(false);

    // Daytime window (9..17): 12:00 UTC -> quiet, 20:00 UTC -> not quiet
    const dayRules = { ...baseRules, quietStartHour: 9, quietEndHour: 17 };
    vi.setSystemTime(Date.UTC(2026, 11, 27, 12, 0, 0));
    expect(isQuietLocalHour(dayRules, 0)).toBe(true);
    vi.setSystemTime(Date.UTC(2026, 11, 27, 20, 0, 0));
    expect(isQuietLocalHour(dayRules, 0)).toBe(false);
  });
});
