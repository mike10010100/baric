import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPointNwsAlertsCache,
  fetchActiveNwsAlerts,
  fetchPointNwsAlerts,
  isNwsExpirationOnly,
  isUsNwsTerritory,
  mergeAlertsForPoint,
} from '../src/providers/alerts';
import { DEFAULT_WATCHDOG_RULES, evaluateAllWatchedPlaces } from '../src/providers/alertWatchdog';
import {
  clearOpenMeteoCooldowns,
  isOpenMeteoCoolingDown,
  recordOpenMeteoSuccess,
  recordOpenMeteoThrottle,
} from '../src/providers/openMeteoCooldown';
import { reportClientError } from '../src/providers/telemetry';
import type { BaricWorkerEnv, D1DatabaseLike, D1PreparedLike } from '../worker/src/index';
import {
  extractVtecEventKey,
  isExpirationOnlyVtec,
  isNwsEscalation,
  nwsZoneCellKey,
  runPushCronTick,
} from '../worker/src/pushCron';
import { base64UrlDecode, base64UrlEncode } from '../worker/src/webpush';

// ── Independent RFC 8291 (aes128gcm) Decryptor & RFC 8292 (VAPID ES256) Verifier ──

function concatU8(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

async function independentHmac(
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

async function independentHkdf(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  len: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const prk = await independentHmac(salt, ikm);
  const one = new Uint8Array(new ArrayBuffer(1));
  one[0] = 1;
  return (await independentHmac(prk, concatU8(info, one))).slice(0, len);
}

/**
 * Independent RFC 8291 receiver decryptor (verifies real browser/OS Web Push decryption).
 */
async function decryptRfc8291Payload(
  wireBody: Uint8Array<ArrayBuffer>,
  uaPrivateKey: CryptoKey,
  uaPublicRaw: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const salt = wireBody.slice(0, 16);
  const view = new DataView(wireBody.buffer, wireBody.byteOffset, wireBody.byteLength);
  const rs = view.getUint32(16, false);
  const idlen = wireBody[20];
  expect(rs).toBe(4096);
  expect(idlen).toBe(65);
  const asPublicRaw = wireBody.slice(21, 21 + idlen);
  const ciphertext = wireBody.slice(21 + idlen);

  const asPublicKey = await crypto.subtle.importKey(
    'raw',
    asPublicRaw,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asPublicKey }, uaPrivateKey, 256),
  );
  const enc = new TextEncoder();
  const keyInfo = concatU8(enc.encode('WebPush: info\0'), uaPublicRaw, asPublicRaw);
  const ikm = await independentHkdf(authSecret, shared, keyInfo, 32);
  const cek = await independentHkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await independentHkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const padded = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, ciphertext),
  );
  // Strip trailing RFC 8188 0x02 delimiter + any zero padding
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(0x02);
  return new TextDecoder().decode(padded.slice(0, end));
}

async function verifyVapidJwt(
  authHeader: string,
  expectedOrigin: string,
  expectedPublicKeyB64: string,
): Promise<Record<string, unknown>> {
  const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(authHeader);
  expect(m).not.toBeNull();
  const jwt = m![1];
  expect(m![2]).toBe(expectedPublicKeyB64);

  const [hdrB64, payB64, sigB64] = jwt.split('.');
  const pubRaw = base64UrlDecode(expectedPublicKeyB64);
  const pubKey = await crypto.subtle.importKey(
    'raw',
    pubRaw,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    pubKey,
    base64UrlDecode(sigB64),
    new TextEncoder().encode(`${hdrB64}.${payB64}`),
  );
  expect(ok).toBe(true);
  const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payB64))) as Record<
    string,
    unknown
  >;
  expect(claims.aud).toBe(expectedOrigin);
  return claims;
}

// ── In-Memory D1 Test Double Supporting Subscriptions, Dedupe, and NWS Zone Cache ──

interface SubRecord {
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
  updated_at: number;
}

class PushCronD1Double implements D1DatabaseLike {
  subs = new Map<string, SubRecord>();
  sent = new Map<string, { sub_id: string; dedupe_key: string; expires_at: number }>();
  zones = new Map<string, { cell_key: string; zones_json: string; updated_at: number }>();

  prepare(query: string): D1PreparedLike {
    const sql = query.replace(/\s+/g, ' ').trim();
    let params: unknown[] = [];

    const stmt: D1PreparedLike = {
      bind: (...values: unknown[]) => {
        params = values;
        return stmt;
      },
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- mirrors D1PreparedLike
      all: async <T = Record<string, unknown>>(): Promise<{ results: T[] }> => {
        if (sql.includes('FROM push_subscriptions')) {
          const rows = Array.from(this.subs.values())
            .filter((r) => r.fail_count < 6)
            .toSorted((a, b) => b.updated_at - a.updated_at);
          return { results: rows as unknown as T[] };
        }
        return { results: [] };
      },
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- mirrors D1PreparedLike
      first: async <T = Record<string, unknown>>(): Promise<T | null> => {
        if (sql.includes('FROM sent_notifications')) {
          const [subId, dedupeKey, now] = params as [string, string, number];
          const hit = this.sent.get(`${subId}::${dedupeKey}`);
          if (hit && hit.expires_at > now) return { hit: 1 } as unknown as T;
          return null;
        }
        if (sql.includes('FROM nws_point_zones')) {
          const [cellKey] = params as [string];
          const row = this.zones.get(cellKey);
          return (
            row ? { zones_json: row.zones_json, updated_at: row.updated_at } : null
          ) as T | null;
        }
        return null;
      },
      run: async (): Promise<unknown> => {
        if (sql.startsWith('DELETE FROM sent_notifications WHERE expires_at <')) {
          const [now] = params as [number];
          for (const [k, v] of this.sent.entries()) {
            if (v.expires_at < now) this.sent.delete(k);
          }
        } else if (sql.startsWith('INSERT INTO sent_notifications')) {
          const [sub_id, dedupe_key, expires_at] = params as [string, string, number];
          this.sent.set(`${sub_id}::${dedupe_key}`, { sub_id, dedupe_key, expires_at });
        } else if (sql.startsWith('INSERT INTO nws_point_zones')) {
          const [cell_key, zones_json, updated_at] = params as [string, string, number];
          this.zones.set(cell_key, { cell_key, zones_json, updated_at });
        } else if (sql.startsWith('DELETE FROM push_subscriptions WHERE sub_id')) {
          this.subs.delete(params[0] as string);
        } else if (sql.startsWith('DELETE FROM sent_notifications WHERE sub_id')) {
          const target = params[0] as string;
          for (const [k, v] of this.sent.entries()) {
            if (v.sub_id === target) this.sent.delete(k);
          }
        } else if (sql.startsWith('UPDATE push_subscriptions SET fail_count = fail_count + 1')) {
          const row = this.subs.get(params[0] as string);
          if (row) row.fail_count += 1;
        } else if (sql.startsWith('UPDATE push_subscriptions SET fail_count = 0')) {
          const row = this.subs.get(params[0] as string);
          if (row) row.fail_count = 0;
        }
        return { success: true };
      },
    };
    return stmt;
  }
}

async function generateTestCryptoFixtures() {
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
  const authSecret = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(authSecret);

  return {
    vapidPublicB64: base64UrlEncode(vapidPubRaw),
    vapidPrivateJwk: vapidPrivJwk,
    uaPrivateKey: uaPair.privateKey,
    uaPublicRaw: uaPubRaw,
    uaP256dhB64: base64UrlEncode(uaPubRaw),
    authSecret,
    authB64: base64UrlEncode(authSecret),
  };
}

function makeSubRow(opts: {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  places: Array<{ id: string; name: string; lat: number; lon: number; muted?: boolean }>;
  rules?: Record<string, unknown>;
  tzOffsetMin?: number;
}): SubRecord {
  const lats = opts.places.map((p) => p.lat);
  const lons = opts.places.map((p) => p.lon);
  return {
    sub_id: opts.id,
    endpoint: opts.endpoint,
    p256dh: opts.p256dh,
    auth: opts.auth,
    tz_offset_min: opts.tzOffsetMin ?? 0,
    units: 'imperial',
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
    fail_count: 0,
    updated_at: Date.now(),
  };
}

describe('Severe weather alerts & RFC 8291 closed-app Web Push E2E', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPointNwsAlertsCache();
    clearOpenMeteoCooldowns();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses VTEC expiration-only vs active/escalated NWS updates accurately', () => {
    expect(isExpirationOnlyVtec(['/O.EXP.KSTO.WS.W.0008.000000T0000Z-261227T0600Z/'])).toBe(true);
    expect(isExpirationOnlyVtec(['/O.CAN.KOUN.TO.W.0012.000000T0000Z-260501T2300Z/'])).toBe(true);
    expect(
      isExpirationOnlyVtec([
        '/O.EXP.KOUN.TO.W.0012.000000T0000Z-260501T2300Z/',
        '/O.CON.KOUN.TO.W.0012.000000T0000Z-260501T2330Z/',
      ]),
    ).toBe(false);
    expect(isNwsExpirationOnly(['/O.EXP.KSTO.WS.W.0008.000000T0000Z-261227T0600Z/'])).toBe(true);
    expect(extractVtecEventKey(['/O.CON.KOUN.TO.W.0012.000000T0000Z-260501T2330Z/'])).toBe(
      'KOUN.TO.W.0012',
    );
    expect(
      isNwsEscalation({
        severity: 'Severe',
        headline: 'Tornado Warning upgraded',
        parameters: { tornadoDetection: ['OBSERVED'] },
      }),
    ).toBe(true);
    expect(
      isNwsEscalation({
        severity: 'Severe',
        headline: 'TORNADO EMERGENCY FOR MOORE',
      }),
    ).toBe(true);
    expect(isNwsEscalation({ severity: 'Severe', headline: 'Severe Thunderstorm Warning' })).toBe(
      false,
    );
  });

  it('delivers verifiable RFC 8291 + VAPID push for polygon Tornado Warnings, quiet-hour bypass, and Tornado Emergency updates while deduping routine CON updates', async () => {
    const fx = await generateTestCryptoFixtures();
    const db = new PushCronD1Double();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/e2e-norman-sub';

    // Current UTC hour = forced inside quiet hours (00..23 wraps via start=curHr, end=(curHr+2)%24)
    const curUtcHr = new Date().getUTCHours();
    db.subs.set(
      'sub-norman',
      makeSubRow({
        id: 'sub-norman',
        endpoint,
        p256dh: fx.uaP256dhB64,
        auth: fx.authB64,
        places: [{ id: 'norman', name: 'Norman, OK', lat: 35.222, lon: -97.439 }],
        rules: {
          quietHoursEnabled: true,
          quietStartHour: curUtcHr,
          quietEndHour: (curUtcHr + 2) % 24,
          quietBypassExtreme: true,
          warningTier: 'all',
        },
        tzOffsetMin: 0,
      }),
    );

    const normanPoly = {
      type: 'Polygon' as const,
      coordinates: [
        [
          [-97.6, 35.1],
          [-97.2, 35.1],
          [-97.2, 35.4],
          [-97.6, 35.4],
          [-97.6, 35.1],
        ],
      ],
    };

    const deliveredPushes: Array<{
      url: string;
      headers: Record<string, string>;
      body: Uint8Array<ArrayBuffer>;
    }> = [];

    let nwsFeatures: unknown[] = [
      // Active Tornado Warning (Extreme -> must bypass quiet hours)
      {
        id: 'urn:oid:tor-new-1',
        geometry: normanPoly,
        properties: {
          id: 'urn:oid:tor-new-1',
          event: 'Tornado Warning',
          severity: 'Severe',
          headline: 'Tornado Warning issued for Cleveland County OK',
          messageType: 'Alert',
          parameters: { VTEC: ['/O.NEW.KOUN.TO.W.0012.260501T2200Z-260501T2245Z/'] },
        },
      },
      // Routine Wind Advisory during quiet hours -> must be suppressed
      {
        id: 'urn:oid:wind-adv-1',
        geometry: normanPoly,
        properties: {
          id: 'urn:oid:wind-adv-1',
          event: 'Wind Advisory',
          severity: 'Moderate',
          headline: 'Wind Advisory in effect',
          messageType: 'Alert',
        },
      },
      // Expiring Winter Storm Warning (EXP only) -> must be ignored
      {
        id: 'urn:oid:exp-only',
        geometry: normanPoly,
        properties: {
          id: 'urn:oid:exp-only',
          event: 'Winter Storm Warning',
          severity: 'Extreme',
          headline: 'Winter Storm Warning will expire shortly',
          messageType: 'Update',
          parameters: { VTEC: ['/O.EXP.KOUN.WS.W.0001.000000T0000Z-260501T2200Z/'] },
        },
      },
    ];

    const nwsActiveUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://api.weather.gov/alerts/active')) {
          nwsActiveUrls.push(url);
          return new Response(JSON.stringify({ features: nwsFeatures }), {
            status: 200,
            headers: { 'Content-Type': 'application/geo+json' },
          });
        }
        if (url.startsWith('https://api.weather.gov/points/')) {
          return new Response(
            JSON.stringify({
              properties: {
                county: 'https://api.weather.gov/zones/county/OKC027',
                forecastZone: 'https://api.weather.gov/zones/forecast/OKZ028',
              },
            }),
            { status: 200 },
          );
        }
        if (url === endpoint) {
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          const rawBody = init?.body as Uint8Array<ArrayBuffer>;
          deliveredPushes.push({ url, headers: hdrs, body: new Uint8Array(rawBody) });
          return new Response('', { status: 201 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const env: BaricWorkerEnv = {
      DB: db,
      VAPID_PUBLIC_KEY: fx.vapidPublicB64,
      VAPID_PRIVATE_JWK: fx.vapidPrivateJwk,
      VAPID_SUBJECT: 'mailto:alerts@baric.app',
    };

    // Tick 1: initial Tornado Warning arrives (quiet-hour bypass), Wind Advisory suppressed, EXP skipped
    await runPushCronTick(env);
    expect(nwsActiveUrls.length).toBeGreaterThan(0);
    expect(nwsActiveUrls.every((u) => u.includes('message_type=alert,update'))).toBe(true);
    expect(deliveredPushes).toHaveLength(1);
    expect(deliveredPushes[0].headers.Urgency).toBe('high');
    expect(deliveredPushes[0].headers['Content-Encoding']).toBe('aes128gcm');

    const claims = await verifyVapidJwt(
      deliveredPushes[0].headers.Authorization,
      'https://fcm.googleapis.com',
      fx.vapidPublicB64,
    );
    expect(claims.sub).toBe('mailto:alerts@baric.app');

    const plain1 = JSON.parse(
      await decryptRfc8291Payload(
        deliveredPushes[0].body,
        fx.uaPrivateKey,
        fx.uaPublicRaw,
        fx.authSecret,
      ),
    ) as { title: string; body: string; lat: number; lon: number };
    expect(plain1.title).toBe('Tornado Warning · Norman, OK');
    expect(plain1.body).toContain('Cleveland County');
    expect(plain1.lat).toBe(35.222);

    // Tick 2: routine CON Update on the SAME VTEC event -> deduplicated (0 new pushes!)
    nwsFeatures = [
      {
        id: 'urn:oid:tor-con-2',
        geometry: normanPoly,
        properties: {
          id: 'urn:oid:tor-con-2',
          event: 'Tornado Warning',
          severity: 'Severe',
          headline: 'Tornado Warning continues for Cleveland County OK',
          messageType: 'Update',
          parameters: { VTEC: ['/O.CON.KOUN.TO.W.0012.000000T0000Z-260501T2245Z/'] },
        },
      },
    ];
    await runPushCronTick(env);
    expect(deliveredPushes).toHaveLength(1);

    // Tick 3: Tornado Emergency / OBSERVED upgrade on the SAME VTEC event -> MUST punch through!
    nwsFeatures = [
      {
        id: 'urn:oid:tor-emg-3',
        geometry: normanPoly,
        properties: {
          id: 'urn:oid:tor-emg-3',
          event: 'Tornado Warning',
          severity: 'Extreme',
          headline: 'TORNADO EMERGENCY FOR NORMAN OK',
          messageType: 'Update',
          parameters: {
            VTEC: ['/O.CON.KOUN.TO.W.0012.000000T0000Z-260501T2245Z/'],
            tornadoDetection: ['OBSERVED'],
            tornadoDamageThreat: ['CATASTROPHIC'],
          },
        },
      },
    ];
    await runPushCronTick(env);
    expect(deliveredPushes).toHaveLength(2);
    const plain2 = JSON.parse(
      await decryptRfc8291Payload(
        deliveredPushes[1].body,
        fx.uaPrivateKey,
        fx.uaPublicRaw,
        fx.authSecret,
      ),
    ) as { title: string; body: string };
    expect(plain2.body).toContain('TORNADO EMERGENCY');
  });

  it('matches zone-only (geometry: null) NWS warnings via cached /points zones AND delivers Canada ECCC warnings', async () => {
    const fx = await generateTestCryptoFixtures();
    const db = new PushCronD1Double();
    const usEndpoint = 'https://web.push.apple.com/Q-tahoe-sub';
    const caEndpoint = 'https://updates.push.services.mozilla.com/wpush/v2/toronto-sub';

    db.subs.set(
      'sub-tahoe',
      makeSubRow({
        id: 'sub-tahoe',
        endpoint: usEndpoint,
        p256dh: fx.uaP256dhB64,
        auth: fx.authB64,
        places: [{ id: 'tahoe', name: 'Truckee, CA', lat: 39.328, lon: -120.183 }],
      }),
    );
    db.subs.set(
      'sub-toronto',
      makeSubRow({
        id: 'sub-toronto',
        endpoint: caEndpoint,
        p256dh: fx.uaP256dhB64,
        auth: fx.authB64,
        places: [{ id: 'yyz', name: 'Toronto, ON', lat: 43.653, lon: -79.383 }],
      }),
    );

    let pointsLookupCount = 0;
    const delivered: Array<{ url: string; payload: { title: string; body: string } }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://api.weather.gov/alerts/active')) {
          return new Response(
            JSON.stringify({
              features: [
                {
                  id: 'urn:oid:wsw-tahoe',
                  geometry: null, // Zone-only warning!
                  properties: {
                    id: 'urn:oid:wsw-tahoe',
                    event: 'Winter Storm Warning',
                    severity: 'Severe',
                    headline: 'Winter Storm Warning in effect for Greater Lake Tahoe Area',
                    messageType: 'Update',
                    affectedZones: ['https://api.weather.gov/zones/forecast/CAZ072'],
                    parameters: { VTEC: ['/O.CON.KREV.WS.W.0005.000000T0000Z-261228T1200Z/'] },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.weather.gov/points/')) {
          pointsLookupCount++;
          if (url.includes('43.653')) {
            return new Response(JSON.stringify({ status: 404 }), { status: 404 });
          }
          return new Response(
            JSON.stringify({
              properties: {
                county: 'https://api.weather.gov/zones/county/CAC057',
                forecastZone: 'https://api.weather.gov/zones/forecast/CAZ072',
              },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.weather.gc.ca/collections/weather-alerts/items')) {
          const isWarn = url.includes('alert_type=warning');
          return new Response(
            JSON.stringify({
              features: isWarn
                ? [
                    {
                      id: 'eccc-blizzard-1',
                      geometry: {
                        type: 'Polygon',
                        coordinates: [
                          [
                            [-79.6, 43.5],
                            [-79.1, 43.5],
                            [-79.1, 43.9],
                            [-79.6, 43.9],
                            [-79.6, 43.5],
                          ],
                        ],
                      },
                      properties: {
                        alert_type: 'warning',
                        alert_name_en: 'Blizzard Warning',
                        feature_name_en: 'City of Toronto',
                        province: 'ON',
                        status_en: 'active',
                        risk_colour_en: 'orange',
                      },
                    },
                  ]
                : [],
            }),
            { status: 200 },
          );
        }
        if (url === usEndpoint || url === caEndpoint) {
          const rawBody = new Uint8Array(init?.body as Uint8Array<ArrayBuffer>);
          const plain = JSON.parse(
            await decryptRfc8291Payload(rawBody, fx.uaPrivateKey, fx.uaPublicRaw, fx.authSecret),
          ) as { title: string; body: string };
          delivered.push({ url, payload: plain });
          return new Response('', { status: 201 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const env: BaricWorkerEnv = {
      DB: db,
      VAPID_PUBLIC_KEY: fx.vapidPublicB64,
      VAPID_PRIVATE_JWK: fx.vapidPrivateJwk,
    };

    await runPushCronTick(env);
    // Truckee resolved zones + Toronto got 404 (cached as [] so it never retries for 7 days)
    expect(pointsLookupCount).toBe(2);
    expect(db.zones.has(nwsZoneCellKey(39.328, -120.183))).toBe(true);
    expect(db.zones.get(nwsZoneCellKey(43.653, -79.383))?.zones_json).toBe('[]');
    expect(delivered).toHaveLength(2);
    expect(delivered.map((d) => d.payload.title).toSorted()).toEqual([
      'Blizzard Warning · Toronto, ON',
      'Winter Storm Warning · Truckee, CA',
    ]);

    // Second tick reuses D1 zone cache for both cells (0 extra /points fetches) and sends 0 duplicates
    await runPushCronTick(env);
    expect(pointsLookupCount).toBe(2);
    expect(delivered).toHaveLength(2);
  });

  it('prunes 410 Gone subscriptions and increments fail_count on 500 push delivery errors', async () => {
    const fx = await generateTestCryptoFixtures();
    const db = new PushCronD1Double();
    const goneUrl = 'https://fcm.googleapis.com/fcm/send/gone-sub';
    const errUrl = 'https://fcm.googleapis.com/fcm/send/err-sub';

    db.subs.set(
      'sub-gone',
      makeSubRow({
        id: 'sub-gone',
        endpoint: goneUrl,
        p256dh: fx.uaP256dhB64,
        auth: fx.authB64,
        places: [{ id: 'okc', name: 'OKC', lat: 35.467, lon: -97.516 }],
      }),
    );
    db.subs.set(
      'sub-err',
      makeSubRow({
        id: 'sub-err',
        endpoint: errUrl,
        p256dh: fx.uaP256dhB64,
        auth: fx.authB64,
        places: [{ id: 'okc', name: 'OKC', lat: 35.467, lon: -97.516 }],
      }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://api.weather.gov/alerts/active')) {
          return new Response(
            JSON.stringify({
              features: [
                {
                  id: 'urn:oid:svr-1',
                  geometry: {
                    type: 'Polygon',
                    coordinates: [
                      [
                        [-97.7, 35.3],
                        [-97.3, 35.3],
                        [-97.3, 35.6],
                        [-97.7, 35.6],
                        [-97.7, 35.3],
                      ],
                    ],
                  },
                  properties: {
                    id: 'urn:oid:svr-1',
                    event: 'Severe Thunderstorm Warning',
                    severity: 'Severe',
                    headline: 'Severe Thunderstorm Warning',
                    messageType: 'Alert',
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.weather.gov/points/')) {
          return new Response(JSON.stringify({ properties: {} }), { status: 200 });
        }
        if (url === goneUrl) return new Response('Gone', { status: 410 });
        if (url === errUrl) return new Response('Internal Server Error', { status: 500 });
        return new Response('not found', { status: 404 });
      }),
    );

    await runPushCronTick({
      DB: db,
      VAPID_PUBLIC_KEY: fx.vapidPublicB64,
      VAPID_PRIVATE_JWK: fx.vapidPrivateJwk,
    });

    expect(db.subs.has('sub-gone')).toBe(false);
    expect(db.subs.get('sub-err')?.fail_count).toBe(1);
  });

  it('frontend fetches alert,update NWS feeds, resolves zone-only point alerts, and merges them into Watchdog', async () => {
    const activeUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('point=')) {
          return new Response(
            JSON.stringify({
              features: [
                {
                  id: 'zone-wsw-1',
                  geometry: null,
                  properties: {
                    id: 'zone-wsw-1',
                    event: 'Winter Storm Warning',
                    severity: 'Severe',
                    headline: 'Winter Storm Warning for Tahoe',
                    parameters: { VTEC: ['/O.CON.KREV.WS.W.0005.000000T0000Z-261228T1200Z/'] },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.weather.gov/alerts/active')) {
          activeUrls.push(url);
          return new Response(
            JSON.stringify({
              features: [
                {
                  id: 'poly-update-1',
                  geometry: {
                    type: 'Polygon',
                    coordinates: [
                      [
                        [-120.4, 39.2],
                        [-120.0, 39.2],
                        [-120.0, 39.5],
                        [-120.4, 39.5],
                        [-120.4, 39.2],
                      ],
                    ],
                  },
                  properties: {
                    id: 'poly-update-1',
                    event: 'Flash Flood Warning',
                    severity: 'Severe',
                    headline: 'Updated Flash Flood Warning',
                    parameters: { VTEC: ['/O.CON.KREV.FF.W.0002.000000T0000Z-261228T0200Z/'] },
                  },
                },
                {
                  id: 'poly-exp-1',
                  geometry: {
                    type: 'Polygon',
                    coordinates: [
                      [
                        [-120.4, 39.2],
                        [-120.0, 39.2],
                        [-120.0, 39.5],
                        [-120.4, 39.5],
                        [-120.4, 39.2],
                      ],
                    ],
                  },
                  properties: {
                    id: 'poly-exp-1',
                    event: 'Flood Warning',
                    severity: 'Severe',
                    headline: 'Flood Warning expiring',
                    parameters: { VTEC: ['/O.EXP.KREV.FL.W.0001.000000T0000Z-261227T0600Z/'] },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );

    const bundle = await fetchActiveNwsAlerts();
    expect(activeUrls).toHaveLength(1);
    expect(activeUrls[0]).toContain('message_type=alert,update');
    expect(bundle.alerts.map((a) => a.id)).toEqual(['poly-update-1']);

    expect(isUsNwsTerritory(13.44, 144.79)).toBe(true); // Guam
    expect(isUsNwsTerritory(48.85, 2.35)).toBe(false); // Paris

    const zoneAlerts = await fetchPointNwsAlerts(39.328, -120.183);
    expect(zoneAlerts).toHaveLength(1);
    expect(zoneAlerts[0].event).toBe('Winter Storm Warning');

    // Regression: aborting caller #1's AbortSignal must not break a concurrent caller #2 on the same point
    clearPointNwsAlertsCache();
    const c1 = new AbortController();
    const p1 = fetchPointNwsAlerts(39.328, -120.183, c1.signal);
    c1.abort();
    const p2 = fetchPointNwsAlerts(39.328, -120.183);
    const [, secondRes] = await Promise.all([p1, p2]);
    expect(secondRes).toHaveLength(1);
    expect(secondRes[0].event).toBe('Winter Storm Warning');

    const merged = mergeAlertsForPoint(bundle.alerts, zoneAlerts);
    expect(merged.map((a) => a.id)).toEqual(['poly-update-1', 'zone-wsw-1']);

    // Watchdog picks up zone-only Winter Storm Warning even when polygon alertsList is empty
    const statuses = await evaluateAllWatchedPlaces({
      places: [
        { id: 'tahoe', name: 'Truckee', lat: 39.328, lon: -120.183, isCurrentLocation: false },
      ],
      rules: { ...DEFAULT_WATCHDOG_RULES, rainOnset: false, lightningProximity: false },
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: true,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(statuses[0].officialAlerts).toHaveLength(1);
    expect(statuses[0].officialAlerts[0].event).toBe('Winter Storm Warning');
    expect(statuses[0].activeAlerts.some((a) => a.title.includes('Winter Storm Warning'))).toBe(
      true,
    );
  });

  it('enforces shared Open-Meteo 429 cooldown and ignores expected WebGL2 fallback telemetry noise', () => {
    const t0 = 1_700_000_000_000;
    expect(isOpenMeteoCoolingDown('forecast', t0)).toBe(false);
    const until = recordOpenMeteoThrottle('forecast', 429, '45', t0);
    expect(until).toBe(t0 + 45_000);
    expect(isOpenMeteoCoolingDown('forecast', t0 + 10_000)).toBe(true);
    expect(isOpenMeteoCoolingDown('forecast', t0 + 46_000)).toBe(false);
    recordOpenMeteoSuccess('forecast');
    expect(isOpenMeteoCoolingDown('forecast', t0)).toBe(false);

    const beaconSpy = vi.fn<() => boolean>(() => true);
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { sendBeacon: beaconSpy });
    reportClientError(
      'js_error',
      'GPUInitializationError: WebGL2 is required to display this map.',
    );
    expect(beaconSpy).not.toHaveBeenCalled();
  });
});
