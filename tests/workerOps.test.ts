import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runUpstreamHealthProbes, UPSTREAM_PROBES } from '../worker/src/healthProbes';
import worker, {
  type BaricWorkerEnv,
  type D1DatabaseLike,
  type D1PreparedLike,
  type WorkerCtxLike,
} from '../worker/src/index';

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

class MemoryD1 implements D1DatabaseLike {
  upstreams = new Map<string, UpstreamRow>();
  errors = new Map<string, ClientErrorRow>();
  subs = new Map<string, PushSubRow>();
  sent = new Map<string, { sub_id: string; dedupe_key: string; expires_at: number }>();

  prepare(query: string): D1PreparedLike {
    const sql = query.replace(/\s+/g, ' ').trim();
    const makeStmt = (params: unknown[]): D1PreparedLike => ({
      bind: (...values: unknown[]) => makeStmt(values),
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- mirrors D1PreparedLike.all<T>()
      all: async <T = Record<string, unknown>>() => ({
        results: this.execAll(sql, params) as T[],
      }),
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- mirrors D1PreparedLike.first<T>()
      first: async <T = Record<string, unknown>>() => {
        const rows = this.execAll(sql, params);
        return (rows[0] ?? null) as T | null;
      },
      run: async () => {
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
    if (sql.includes('FROM upstream_health') && sql.includes('consecutive_fails')) {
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
      const n = [...this.subs.values()].filter((s) => s.fail_count < 6).length;
      return [{ n }];
    }
    if (sql.includes('FROM push_subscriptions WHERE fail_count < 6')) {
      return [...this.subs.values()]
        .filter((s) => s.fail_count < 6)
        .toSorted((a, b) => b.updated_at - a.updated_at);
    }
    return [];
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
      const subId = String(params[0]);
      for (const [k, row] of this.sent.entries()) {
        if (row.sub_id === subId) this.sent.delete(k);
      }
      return;
    }
    if (sql.startsWith('DELETE FROM sent_notifications WHERE expires_at < ?')) {
      const cutoff = Number(params[0] ?? 0);
      for (const [k, row] of this.sent.entries()) {
        if (row.expires_at < cutoff) this.sent.delete(k);
      }
    }
  }
}

function makeEnv(db: MemoryD1, extra: Partial<BaricWorkerEnv> = {}): BaricWorkerEnv {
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

async function generateValidPushKeys(): Promise<{ p256dh: string; auth: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const p256dh = Buffer.from(rawPub).toString('base64url');
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
  return { p256dh, auth };
}

describe('baric-api worker HTTP routes, health probes & scheduled ops', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('monitors all 19 expected upstream feeds including NOAA NDFD snow/ice, WPC QPF, EUMETSAT MTG-LI and Unidata L3 NST', () => {
    const ids = UPSTREAM_PROBES.map((p) => p.id);
    expect(ids).toHaveLength(19);
    expect(new Set(ids).size).toBe(19);
    expect(ids).toContain('eumetsat-mtg-li');
    expect(ids).toContain('unidata-level3-nst');
    expect(ids).toContain('noaa-ndfd-snow');
    expect(ids).toContain('noaa-ndfd-ice');
    expect(ids).toContain('noaa-wpc-qpf');
    const airNow = UPSTREAM_PROBES.find((p) => p.id === 'epa-airnow');
    expect(airNow?.url).toContain('FeatureServer/0?f=json');
    for (const probe of UPSTREAM_PROBES) {
      expect(probe.url.startsWith('https://')).toBe(true);
    }
  });

  it('enforces CORS allowlist on OPTIONS preflight', async () => {
    const db = new MemoryD1();
    const { ctx } = makeCtx();

    const okRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health', {
        method: 'OPTIONS',
        headers: { Origin: 'https://baric.app' },
      }),
      makeEnv(db),
      ctx,
    );
    expect(okRes.status).toBe(204);
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe('https://baric.app');

    const blockedRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/health', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      makeEnv(db),
      ctx,
    );
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('tracks consecutive upstream failures, fires webhook at >= 2 fails, and resets on recovery', async () => {
    const db = new MemoryD1();
    const webhookPayloads: string[] = [];
    let failEumetsat = true;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://hooks.slack.com/')) {
          webhookPayloads.push(typeof init?.body === 'string' ? init.body : '');
          return new Response('ok', { status: 200 });
        }
        if (failEumetsat && url.includes('view.eumetsat.int')) {
          return new Response('down', { status: 503 });
        }
        return new Response('ok', { status: 200 });
      }),
    );

    const env = makeEnv(db, {
      ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T000/B000/TEST',
    });

    // Tick 1: first failure should NOT alert webhook yet
    const r1 = await runUpstreamHealthProbes(env);
    expect(r1).toHaveLength(UPSTREAM_PROBES.length);
    expect(db.upstreams.get('eumetsat-mtg-li')?.consecutive_fails).toBe(1);
    expect(webhookPayloads).toHaveLength(0);

    // Tick 2: second consecutive failure triggers sustained outage webhook
    await runUpstreamHealthProbes(env);
    expect(db.upstreams.get('eumetsat-mtg-li')?.consecutive_fails).toBe(2);
    expect(webhookPayloads).toHaveLength(1);
    expect(webhookPayloads[0]).toContain('eumetsat-mtg-li');

    // Tick 3: recovery resets consecutive_fails back to 0 without firing webhook
    failEumetsat = false;
    await runUpstreamHealthProbes(env);
    expect(db.upstreams.get('eumetsat-mtg-li')?.ok).toBe(1);
    expect(db.upstreams.get('eumetsat-mtg-li')?.consecutive_fails).toBe(0);
    expect(webhookPayloads).toHaveLength(1);
  });

  it('aggregates telemetry errors with build version, enforces 413 cap, and ignores empty messages', async () => {
    const db = new MemoryD1();
    const { ctx } = makeCtx();
    const env = makeEnv(db);

    const postTelemetry = (body: string) =>
      worker.fetch(
        new Request('https://baric-api.mike10010100.com/v1/telemetry', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain', Origin: 'https://baric.app' },
          body,
        }),
        env,
        ctx,
      );

    const res1 = await postTelemetry(
      JSON.stringify({
        kind: 'upstream_error',
        provider: 'open-meteo',
        message: 'HTTP 429 at 40.7128,-74.0060?token=secret',
        appVersion: '1.0.0+35a243c',
      }),
    );
    expect(res1.status).toBe(202);
    const body1 = (await res1.json()) as { ok: boolean; fingerprint: string };
    expect(body1.ok).toBe(true);

    // Same fingerprint increments count and updates build version
    const res2 = await postTelemetry(
      JSON.stringify({
        kind: 'upstream_error',
        provider: 'open-meteo',
        message: 'HTTP 429 at 41.8818,-87.6231?token=other',
        appVersion: '1.0.0+abcdef1',
      }),
    );
    expect(res2.status).toBe(202);
    expect(db.errors.size).toBe(1);
    const agg = db.errors.get(body1.fingerprint);
    expect(agg?.count).toBe(2);
    expect(agg?.app_version).toBe('1.0.0+abcdef1');
    expect(agg?.message).not.toContain('40.7128');
    expect(agg?.message).not.toContain('token=');

    // Empty message is cleanly ignored
    const emptyRes = await postTelemetry(JSON.stringify({ kind: 'js_error', message: '   ' }));
    expect(emptyRes.status).toBe(202);
    expect(await emptyRes.json()).toEqual({ ok: true, ignored: true });

    // Oversized body (> 2 KB) rejected with 413
    const hugeRes = await postTelemetry(JSON.stringify({ message: 'x'.repeat(2500) }));
    expect(hugeRes.status).toBe(413);
  });

  it('supports push subscribe upsert, bounding-box indexing, and full unsubscribe cleanup', async () => {
    const db = new MemoryD1();
    const { ctx } = makeCtx();
    const env = makeEnv(db);
    const keys = await generateValidPushKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/test-sub-token-001';

    const subRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          subscription: { endpoint, keys },
          places: [
            { id: 'nyc', name: 'New York', lat: 40.713, lon: -74.006 },
            { id: 'mia', name: 'Miami', lat: 25.762, lon: -80.192 },
          ],
          rules: { enabled: true, warningTier: 'warnings', rainOnset: true },
          tzOffsetMin: -300,
          units: 'imperial',
        }),
      }),
      env,
      ctx,
    );
    expect(subRes.status).toBe(200);
    const subJson = (await subRes.json()) as { ok: boolean; subId: string; watchedPlaces: number };
    expect(subJson.ok).toBe(true);
    expect(subJson.watchedPlaces).toBe(2);

    const stored = db.subs.get(subJson.subId);
    expect(stored?.min_lat).toBe(25.762);
    expect(stored?.max_lat).toBe(40.713);
    expect(stored?.min_lon).toBe(-80.192);
    expect(stored?.max_lon).toBe(-74.006);

    db.sent.set('k1', {
      sub_id: subJson.subId,
      dedupe_key: 'nws:1',
      expires_at: Date.now() + 9999,
    });

    const unsubRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/push/unsubscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint }),
      }),
      env,
      ctx,
    );
    expect(unsubRes.status).toBe(200);
    expect(db.subs.size).toBe(0);
    expect(db.sent.size).toBe(0);
  });

  it('guards /v1/ops/probe with OPS_TOKEN and triggers probes on valid bearer token', async () => {
    const db = new MemoryD1();
    const { ctx } = makeCtx();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 })),
    );

    const disabledRes = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/ops/probe', { method: 'POST' }),
      makeEnv(db),
      ctx,
    );
    expect(disabledRes.status).toBe(403);

    const envWithToken = makeEnv(db, { OPS_TOKEN: 'super-secret-ops-token' });
    const badAuth = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/ops/probe', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-token' },
      }),
      envWithToken,
      ctx,
    );
    expect(badAuth.status).toBe(401);

    const okAuth = await worker.fetch(
      new Request('https://baric-api.mike10010100.com/v1/ops/probe', {
        method: 'POST',
        headers: { Authorization: 'Bearer super-secret-ops-token' },
      }),
      envWithToken,
      ctx,
    );
    expect(okAuth.status).toBe(200);
    const payload = (await okAuth.json()) as { ok: boolean; probes: unknown[] };
    expect(payload.ok).toBe(true);
    expect(payload.probes).toHaveLength(UPSTREAM_PROBES.length);
  });

  it('populates missing probes and prunes 30-day-old telemetry errors in scheduled cron', async () => {
    const db = new MemoryD1();
    const { ctx, pending } = makeCtx();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 })),
    );

    const now = Date.UTC(2026, 11, 27, 4, 2, 0); // minute = 2 (< 5 -> hourly retention window)
    db.errors.set('stale', {
      fingerprint: 'stale',
      kind: 'js_error',
      provider: null,
      message: 'old',
      app_version: '1.0.0',
      count: 1,
      first_seen: now - 40 * 86_400_000,
      last_seen: now - 35 * 86_400_000,
    });
    db.errors.set('fresh', {
      fingerprint: 'fresh',
      kind: 'js_error',
      provider: null,
      message: 'recent',
      app_version: '1.0.0+35a243c',
      count: 1,
      first_seen: now - 3600_000,
      last_seen: now - 3600_000,
    });

    await worker.scheduled({ scheduledTime: now, cron: '*/5 * * * *' }, makeEnv(db), ctx);
    await Promise.all(pending);

    expect(db.upstreams.size).toBe(UPSTREAM_PROBES.length);
    expect(db.errors.has('stale')).toBe(false);
    expect(db.errors.has('fresh')).toBe(true);
  });
});
