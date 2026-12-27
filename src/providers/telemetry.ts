/**
 * Privacy-first, opt-outable anonymous error & upstream outage reporting pipeline
 * backed by Baric's Cloudflare Worker (`baric-api.mike10010100.com`) and
 * Cloudflare Workers Observability (Logs, Traces & Real-Time Issues).
 *
 * Zero PII: never sends user coordinates, saved place names, cookies, or identifiers.
 * Non-blocking: uses navigator.sendBeacon with strict session rate limits (max 8/session)
 * and degrades silently whenever offline or opted out.
 */

import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';

export const BARIC_API_BASE = 'https://baric-api.mike10010100.com';

const OPTOUT_KEY = 'baric:telemetry-optout';
export const APP_VERSION =
  typeof BARIC_BUILD_ID === 'string' && BARIC_BUILD_ID.trim() ? BARIC_BUILD_ID.trim() : '1.0.0';
const MAX_BEACONS_PER_SESSION = 8;

const sentFingerprints = new Set<string>();
let beaconsSent = 0;

export interface UpstreamHealthRow {
  provider: string;
  ok: number;
  status_code: number;
  latency_ms: number;
  detail: string;
  consecutive_fails: number;
  checked_at: number;
}

export interface BaricSystemHealth {
  service: string;
  version: string;
  ok: boolean;
  pushConfigured: boolean;
  activePushSubscribers: number;
  upstreams: UpstreamHealthRow[];
  fetchedAtMs: number;
}

let healthCache: BaricSystemHealth | null = null;
let healthFailedUntilMs = 0;

export function isTelemetryEnabled(): boolean {
  try {
    return localStorage.getItem(OPTOUT_KEY) !== '1';
  } catch {
    return true;
  }
}

export function setTelemetryEnabled(enabled: boolean): void {
  try {
    if (enabled) {
      localStorage.removeItem(OPTOUT_KEY);
    } else {
      localStorage.setItem(OPTOUT_KEY, '1');
    }
  } catch {
    // Ignore restricted storage contexts
  }
}

function shouldIgnoreMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    !msg ||
    lower.includes('resizeobserver loop') ||
    lower.includes('aborterror') ||
    lower.includes('the user aborted a request') ||
    lower.includes('load failed') ||
    lower.includes('script error.') ||
    lower.includes('chrome-extension://') ||
    lower.includes('moz-extension://') ||
    lower.includes('gpuinitializationerror') ||
    lower.includes('webgl2 is required') ||
    lower.includes('failed to initialize webgl')
  );
}

/**
 * Fires a lightweight, deduplicated, zero-PII error beacon to Cloudflare Workers Observability.
 */
export function reportClientError(
  kind: 'js_error' | 'unhandled_rejection' | 'upstream_error' | 'webgl_error' | 'push_error',
  rawMessage: string,
  provider?: string,
): void {
  if (typeof window === 'undefined') return;
  if (!isTelemetryEnabled()) return;
  if (beaconsSent >= MAX_BEACONS_PER_SESSION) return;

  // Strip query strings & coordinate-like decimals for strict zero-PII hygiene
  const message = (rawMessage ?? '')
    .replace(/\?[^\s]*/g, '')
    .replace(/-?\d{1,3}\.\d{3,}/g, '<num>')
    .trim()
    .slice(0, 220);

  if (shouldIgnoreMessage(message)) return;

  const dedupeKey = `${kind}|${provider ?? ''}|${message.slice(0, 100)}`;
  if (sentFingerprints.has(dedupeKey)) return;
  sentFingerprints.add(dedupeKey);
  beaconsSent++;

  const payload = JSON.stringify({
    kind,
    provider: provider ?? undefined,
    message,
    appVersion: APP_VERSION,
  });

  const url = `${BARIC_API_BASE}/v1/telemetry`;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      // text/plain avoids CORS preflight while Worker parses bounded JSON cleanly
      const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' });
      if (navigator.sendBeacon(url, blob)) return;
    }
    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: payload,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Telemetry must never disrupt the app
  }
}

function handleWindowError(ev: ErrorEvent): void {
  const src = ev.filename ? ev.filename.split('/').pop() : '';
  const msg = ev.message || (ev.error instanceof Error ? ev.error.message : 'Uncaught error');
  const detail = src ? `${msg} (${src}:${ev.lineno ?? 0})` : msg;
  reportClientError('js_error', detail);
}

function handleUnhandledRejection(ev: PromiseRejectionEvent): void {
  const reason = ev.reason;
  const msg =
    reason instanceof Error
      ? `${reason.name}: ${reason.message}`
      : typeof reason === 'string'
        ? reason
        : 'Unhandled promise rejection';
  reportClientError('unhandled_rejection', msg);
}

/**
 * Installs global uncaught error & unhandled rejection listeners (returns cleanup callback).
 */
export function initErrorTelemetry(): () => void {
  if (typeof window === 'undefined') return () => {};

  window.addEventListener('error', handleWindowError);
  window.addEventListener('unhandledrejection', handleUnhandledRejection);
  return () => {
    window.removeEventListener('error', handleWindowError);
    window.removeEventListener('unhandledrejection', handleUnhandledRejection);
  };
}

function sanitizeUpstreamRow(row: unknown): UpstreamHealthRow | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  if (typeof r.provider !== 'string' || !r.provider.trim()) return null;
  return {
    provider: r.provider.slice(0, 64),
    ok: r.ok ? 1 : 0,
    status_code:
      typeof r.status_code === 'number' && Number.isFinite(r.status_code) ? r.status_code : 0,
    latency_ms:
      typeof r.latency_ms === 'number' && Number.isFinite(r.latency_ms) ? r.latency_ms : 0,
    detail: typeof r.detail === 'string' ? r.detail.slice(0, 200) : '',
    consecutive_fails:
      typeof r.consecutive_fails === 'number' && Number.isFinite(r.consecutive_fails)
        ? r.consecutive_fails
        : 0,
    checked_at:
      typeof r.checked_at === 'number' && Number.isFinite(r.checked_at) ? r.checked_at : 0,
  };
}

/**
 * Fetches live 15-minute synthetic upstream health probes from baric-api (60s memory cache).
 */
export async function fetchBaricSystemHealth(
  signal?: AbortSignal,
): Promise<BaricSystemHealth | null> {
  const now = Date.now();
  if (healthCache && now - healthCache.fetchedAtMs < 60_000) {
    return healthCache;
  }
  if (now < healthFailedUntilMs) {
    return healthCache;
  }
  try {
    const res = await fetchWithTimeout(`${BARIC_API_BASE}/v1/health`, { signal }, 6_000);
    if (!res.ok) {
      healthFailedUntilMs = Date.now() + 15_000;
      return healthCache;
    }
    const raw = await safeParseJson<Record<string, unknown>>(res);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      healthFailedUntilMs = Date.now() + 15_000;
      return healthCache;
    }
    const upstreams = Array.isArray(raw.upstreams)
      ? raw.upstreams
          .map(sanitizeUpstreamRow)
          .filter((row): row is UpstreamHealthRow => row !== null)
      : [];
    healthCache = {
      service: typeof raw.service === 'string' ? raw.service : 'baric-api',
      version: typeof raw.version === 'string' ? raw.version : APP_VERSION,
      ok: Boolean(raw.ok),
      pushConfigured: Boolean(raw.pushConfigured),
      activePushSubscribers:
        typeof raw.activePushSubscribers === 'number' && Number.isFinite(raw.activePushSubscribers)
          ? raw.activePushSubscribers
          : 0,
      upstreams,
      fetchedAtMs: Date.now(),
    };
    healthFailedUntilMs = 0;
    return healthCache;
  } catch {
    if (!signal?.aborted) {
      healthFailedUntilMs = Date.now() + 15_000;
    }
    return healthCache;
  }
}
