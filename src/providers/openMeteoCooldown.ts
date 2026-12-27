/**
 * Shared client-side rate-limit cooldown for Open-Meteo endpoints so a single HTTP 429
 * prevents simultaneous bursts across Watchdog, Location Drawer, Wind, Temp, and Accum layers.
 */

export type OpenMeteoBucket = 'forecast' | 'marine' | 'air-quality';

interface CooldownState {
  untilMs: number;
  strikes: number;
}

const buckets = new Map<OpenMeteoBucket, CooldownState>();

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(180_000, Math.max(10_000, Math.round(sec * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(180_000, Math.max(10_000, delta));
  }
  return null;
}

export function isOpenMeteoCoolingDown(
  bucket: OpenMeteoBucket = 'forecast',
  nowMs = Date.now(),
): boolean {
  const st = buckets.get(bucket);
  return Boolean(st && nowMs < st.untilMs);
}

export function recordOpenMeteoThrottle(
  bucket: OpenMeteoBucket,
  status: number,
  retryAfterHeader?: string | null,
  nowMs = Date.now(),
): number {
  const prev = buckets.get(bucket) ?? { untilMs: 0, strikes: 0 };
  const nextStrikes = Math.min(prev.strikes + 1, 4);
  const parsedRetry = parseRetryAfterMs(retryAfterHeader ?? null);
  const backoffMs =
    status === 429
      ? (parsedRetry ?? Math.min(120_000, 30_000 * 2 ** (nextStrikes - 1)))
      : Math.min(45_000, 12_000 * nextStrikes);
  const untilMs = Math.max(prev.untilMs, nowMs + backoffMs);
  buckets.set(bucket, { untilMs, strikes: nextStrikes });
  return untilMs;
}

export function recordOpenMeteoSuccess(bucket: OpenMeteoBucket): void {
  const st = buckets.get(bucket);
  if (st) {
    st.strikes = 0;
    st.untilMs = 0;
  }
}

export function clearOpenMeteoCooldowns(): void {
  buckets.clear();
}
