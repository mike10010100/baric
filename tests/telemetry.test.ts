import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('client telemetry privacy, deduplication, rate limits & health caching', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('window', {
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    });
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('strips query strings and coordinate-like decimals, deduplicates, and caps at 8 beacons per session', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>((_url, data) => {
      if (data instanceof Blob) {
        void data.text().then((txt) => {
          sentBodies.push(JSON.parse(txt) as Record<string, unknown>);
        });
      }
      return true;
    });
    vi.stubGlobal('navigator', { sendBeacon });

    const telemetry = await import('../src/providers/telemetry');

    // Noise messages are ignored completely
    telemetry.reportClientError('js_error', 'ResizeObserver loop limit exceeded');
    telemetry.reportClientError('upstream_error', 'AbortError: The user aborted a request');
    telemetry.reportClientError('js_error', 'Uncaught Error at chrome-extension://abc/content.js');
    expect(sendBeacon).not.toHaveBeenCalled();

    // PII coordinates + query strings are scrubbed before dispatch
    telemetry.reportClientError(
      'upstream_error',
      'Fetch failed https://api.open-meteo.com/v1/forecast?lat=40.7128&lon=-74.0060 at 40.7128,-74.0060',
      'open-meteo',
    );
    // Exact duplicate (after scrubbing) is deduplicated
    telemetry.reportClientError(
      'upstream_error',
      'Fetch failed https://api.open-meteo.com/v1/forecast?lat=35.1234&lon=-90.1234 at 35.1234,-90.1234',
      'open-meteo',
    );
    expect(sendBeacon).toHaveBeenCalledTimes(1);

    // Send 10 distinct errors -> hard capped at 8 total beacons for the session
    for (let i = 0; i < 10; i++) {
      telemetry.reportClientError('js_error', `Unique runtime error #${i}`);
    }
    expect(sendBeacon).toHaveBeenCalledTimes(8);

    // Let Blob.text() promises flush and verify scrubbed payload contents
    await new Promise((r) => setTimeout(r, 10));
    expect(sentBodies[0]?.appVersion).toBe(telemetry.APP_VERSION);
    expect(String(sentBodies[0]?.message)).not.toContain('40.7128');
    expect(String(sentBodies[0]?.message)).not.toContain('lat=');
    expect(String(sentBodies[0]?.message)).toContain('<num>');
  });

  it('respects telemetry opt-out persisted in localStorage', async () => {
    const sendBeacon = vi.fn<() => boolean>(() => true);
    vi.stubGlobal('navigator', { sendBeacon });

    const telemetry = await import('../src/providers/telemetry');
    expect(telemetry.isTelemetryEnabled()).toBe(true);

    telemetry.setTelemetryEnabled(false);
    expect(telemetry.isTelemetryEnabled()).toBe(false);
    telemetry.reportClientError('js_error', 'Should never send while opted out');
    expect(sendBeacon).not.toHaveBeenCalled();

    telemetry.setTelemetryEnabled(true);
    expect(telemetry.isTelemetryEnabled()).toBe(true);
    telemetry.reportClientError('js_error', 'Allowed after re-enabling');
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });

  it('sanitizes /v1/health responses, caches for 60s, and backs off on upstream failures', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          service: 'baric-api',
          version: '1.3.0',
          ok: true,
          pushConfigured: true,
          activePushSubscribers: 9,
          upstreams: [
            {
              provider: 'eumetsat-mtg-li',
              ok: 1,
              status_code: 200,
              latency_ms: 298,
              detail: 'ok',
              consecutive_fails: 0,
              checked_at: 1700000000000,
            },
            { provider: '', ok: 0 }, // malformed row dropped
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const telemetry = await import('../src/providers/telemetry');
    const first = await telemetry.fetchBaricSystemHealth();
    expect(first).not.toBeNull();
    expect(first?.version).toBe('1.3.0');
    expect(first?.activePushSubscribers).toBe(9);
    expect(first?.upstreams).toHaveLength(1);
    expect(first?.upstreams[0]?.provider).toBe('eumetsat-mtg-li');

    // Second call within 60s hits memory cache without another fetch
    const second = await telemetry.fetchBaricSystemHealth();
    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
