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

export function getVapidConfig(env: BaricWorkerEnv): VapidConfig | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return null;
  return {
    publicKeyB64Url: env.VAPID_PUBLIC_KEY,
    privateJwkJson: env.VAPID_PRIVATE_JWK,
    subject: env.VAPID_SUBJECT || 'mailto:alerts@baric.app',
  };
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

function parseActiveSubscribers(
  subs: SubscriptionRow[],
  maxWeatherCells: number,
): {
  parsedSubs: ParsedSubscriber[];
  anyNeedNws: boolean;
  gridCells: Map<string, { lat: number; lon: number }>;
} {
  const parsedSubs: ParsedSubscriber[] = [];
  let anyNeedNws = false;
  const gridCells = new Map<string, { lat: number; lon: number }>();

  for (const row of subs) {
    const parsed = parseSingleSubscriber(row);
    if (!parsed) continue;
    parsedSubs.push(parsed);

    const { places, rules, quiet } = parsed;
    if (rules.severeWarnings && row.max_lat >= 17 && row.min_lat <= 72 && row.min_lon <= -64) {
      anyNeedNws = true;
    }
    if (!quiet && (rules.rainOnset || rules.highWindThresholdKmh !== null || rules.freezeAlert)) {
      collectSubscriberGridCells(places, gridCells, maxWeatherCells);
    }
  }

  return { parsedSubs, anyNeedNws, gridCells };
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

function collectNwsCandidatesForAlert(
  sub: ParsedSubscriber,
  a: NwsRawAlert,
  candidates: PendingPush[],
): void {
  const { row, places, rules, quiet } = sub;
  if (!bboxOverlaps(row.min_lat, row.max_lat, row.min_lon, row.max_lon, a.bbox)) return;

  const level = classifyWarningLevel(a.event, a.severity);
  if (!matchesWarningTier(level, rules.warningTier)) return;
  if (quiet && !(level === 'extreme' && rules.quietBypassExtreme)) return;

  for (const place of places) {
    if (!bboxOverlaps(place.lat, place.lat, place.lon, place.lon, a.bbox)) continue;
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

function collectNwsCandidatesForSub(
  sub: ParsedSubscriber,
  nwsAlerts: NwsRawAlert[],
  candidates: PendingPush[],
): void {
  if (!sub.rules.severeWarnings || nwsAlerts.length === 0) return;
  for (const a of nwsAlerts) {
    collectNwsCandidatesForAlert(sub, a, candidates);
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
  gridMap: Map<string, GridForecastSnapshot>,
): PendingPush[] {
  const candidates: PendingPush[] = [];
  for (const sub of parsedSubs) {
    collectNwsCandidatesForSub(sub, nwsAlerts, candidates);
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
  const { parsedSubs, anyNeedNws, gridCells } = parseActiveSubscribers(subs, maxWeatherCells);

  // 1 global NWS fetch + spatially deduplicated 10 km Open-Meteo grid checks
  const [nwsAlerts, gridSnapshots] = await Promise.all([
    anyNeedNws ? fetchActiveNwsPolygons() : Promise.resolve([]),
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

  const candidates = buildPushCandidates(parsedSubs, nwsAlerts, gridMap);
  const stats = await deliverCandidates(env, vapid, candidates, maxPush, now);

  console.log(
    JSON.stringify({
      event: 'cron_push_tick',
      subscribers: parsedSubs.length,
      nwsAlerts: nwsAlerts.length,
      gridCellsChecked: gridMap.size,
      candidates: candidates.length,
      sent: stats.sent,
      pruned: stats.pruned,
      failed: stats.failed,
    }),
  );
}
