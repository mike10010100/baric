/**
 * Privacy-first, opt-outable anonymous error & upstream outage reporting pipeline
 * backed by Baric's Cloudflare Worker (`baric-api.mike10010100.com`) and
 * Cloudflare Workers Observability (Logs, Traces & Real-Time Issues).
 *
 * Zero PII: never sends user coordinates, saved place names, cookies, or identifiers.
 * Non-blocking: uses navigator.sendBeacon with strict session rate limits (max 8/session)
 * and degrades silently whenever offline or opted out.
 */

export const BARIC_API_BASE = 'https://baric-api.mike10010100.com';

const OPTOUT_KEY = 'baric:telemetry-optout';
const APP_VERSION = '1.0.0';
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
    lower.includes('moz-extension://')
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
  const message = rawMessage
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

/**
 * Installs global uncaught error & unhandled rejection listeners (returns cleanup callback).
 */
export function initErrorTelemetry(): () => void {
  if (typeof window === 'undefined') return () => {};

  const onError = (ev: ErrorEvent) => {
    const src = ev.filename ? ev.filename.split('/').pop() : '';
    const msg = ev.message || (ev.error instanceof Error ? ev.error.message : 'Uncaught error');
    const detail = src ? `${msg} (${src}:${ev.lineno ?? 0})` : msg;
    reportClientError('js_error', detail);
  };

  const onRejection = (ev: PromiseRejectionEvent) => {
    const reason = ev.reason;
    const msg =
      reason instanceof Error
        ? `${reason.name}: ${reason.message}`
        : typeof reason === 'string'
          ? reason
          : 'Unhandled promise rejection';
    reportClientError('unhandled_rejection', msg);
  };

  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

/**
 * Fetches live 15-minute synthetic upstream health probes from baric-api (60s memory cache).
 */
export async function fetchBaricSystemHealth(
  signal?: AbortSignal,
): Promise<BaricSystemHealth | null> {
  if (healthCache && Date.now() - healthCache.fetchedAtMs < 60_000) {
    return healthCache;
  }
  try {
    const res = await fetch(`${BARIC_API_BASE}/v1/health`, { signal });
    if (!res.ok) return healthCache;
    const data = (await res.json()) as Omit<BaricSystemHealth, 'fetchedAtMs'>;
    healthCache = {
      ...data,
      upstreams: Array.isArray(data.upstreams) ? data.upstreams : [],
      fetchedAtMs: Date.now(),
    };
    return healthCache;
  } catch {
    return healthCache;
  }
}
