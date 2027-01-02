import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import {
  bindSecondarySyncBus,
  createDualPaneSyncBus,
  forwardSecondaryMoveToPrimaryBus,
  type DualPaneCamera,
} from '../src/utils/dualPaneSync';
import { fetchWithTimeout, isAbortError, safeParseJson } from '../src/utils/fetchWithTimeout';
import { handleRadioGroupKeyDown, hasOpenBlockingOverlay } from '../src/utils/a11y';
import {
  findMatchingSavedLocation,
  loadSavedLocations,
  persistSavedLocations,
  removeSavedLocationFromList,
  toggleSavedLocationInList,
} from '../src/utils/savedLocations';
import { IMPERIAL_UNIT_PREFS, METRIC_UNIT_PREFS } from '../src/utils/units';
import type { MarineGrid, SavedLocation, TemperatureGrid, WindGrid } from '../src/types/radar';

type GlmProtocolHandler = (
  params: { url: string },
  abortController: AbortController,
) => Promise<{ data: ArrayBuffer }>;

const glmProtocols = new Map<string, GlmProtocolHandler>();
const glmAddProtocolMock = vi.fn<(name: string, fn: GlmProtocolHandler) => void>((name, fn) => {
  glmProtocols.set(name, fn);
});

vi.mock('maplibre-gl', () => ({
  addProtocol: glmAddProtocolMock,
}));

function latLonToTile(z: number, lat: number, lon: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { x, y };
}

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    store,
    getItem: vi.fn<(k: string) => string | null>((k) => store.get(k) ?? null),
    setItem: vi.fn<(k: string, v: string) => void>((k, v) => {
      store.set(k, v);
    }),
    removeItem: vi.fn<(k: string) => void>((k) => {
      store.delete(k);
    }),
  };
}

class FakeImageData {
  data: Uint8ClampedArray;
  width: number;
  height: number;

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

function getGlmHandler(): GlmProtocolHandler {
  const fn = glmProtocols.get('baric-glm');
  if (!fn) throw new Error('baric-glm protocol not registered');
  return fn;
}

function makeRadioButton(label: string) {
  return {
    label,
    focus: vi.fn<() => void>(),
    click: vi.fn<() => void>(),
  };
}

function makeMarinePayload(count: number, waveH = 2.4) {
  return Array.from({ length: count }, (_, i) => ({
    hourly: {
      wave_height: i === 0 ? [waveH, waveH + 1, null, waveH, waveH, waveH, waveH] : [null, null],
      wave_direction: [350, 10, 90, 90, 90, 90, 90],
      wave_period: [11, 13, 10, 10, 10, 10, 10],
      swell_wave_height: [1.5, 2.0, 1.0, 1.0, 1.0, 1.0, 1.0],
    },
  }));
}

function makeWindPoints(count: number) {
  return Array.from({ length: count }, () => ({
    current: { wind_speed_10m: 8, wind_direction_10m: 180, pressure_msl: 1015 },
    hourly: {
      wind_speed_10m: [9, 10, 11, 12, 13, 14, 15],
      wind_direction_10m: [180, 190, 200, 210, 220, 230, 240],
      wind_speed_850hPa: [18, 19, 20, 21, 22, 23, 24],
      wind_direction_850hPa: [240, 245, 250, 255, 260, 265, 270],
      wind_speed_700hPa: [22, 22, 22, 22, 22, 22, 22],
      wind_direction_700hPa: [260, 260, 260, 260, 260, 260, 260],
      wind_speed_500hPa: [30, 30, 30, 30, 30, 30, 30],
      wind_direction_500hPa: [270, 270, 270, 270, 270, 270, 270],
      wind_speed_250hPa: [55, 56, 57, 58, 59, 60, 61],
      wind_direction_250hPa: [280, 280, 280, 280, 280, 280, 280],
      pressure_msl: [1015, 1014, 1013, 1012, 1011, 1010, 1009],
    },
  }));
}

function makeTempPayload(count: number, baseTemp = 12) {
  return Array.from({ length: count }, (_, idx) => ({
    hourly: {
      temperature_2m: [baseTemp + (idx % 5), baseTemp + 2, null, 10, 11, 12, 13],
      dew_point_2m: [baseTemp - 4, baseTemp - 3, null, 5, 6, 7, 8],
    },
  }));
}

describe('fetchWithTimeout, isAbortError & safeParseJson', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('detects AbortError across DOMException and plain error-like objects only', () => {
    expect(isAbortError(new DOMException('Cancelled', 'AbortError'))).toBe(true);
    expect(isAbortError({ name: 'AbortError' })).toBe(true);
    expect(isAbortError(new DOMException('Timed out', 'TimeoutError'))).toBe(false);
    expect(isAbortError(new Error('network'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });

  it('resolves responses, supports disabled timeouts, and cleans up timers & abort listeners', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const extCtrl = new AbortController();
    const removeSpy = vi.spyOn(extCtrl.signal, 'removeEventListener');
    const res = await fetchWithTimeout('https://example.com/a', { signal: extCtrl.signal }, 5_000);
    expect(res.ok).toBe(true);
    expect(removeSpy).toHaveBeenCalledTimes(1);

    // Non-positive or NaN timeout disables timer cleanly
    const resNoTimeout = await fetchWithTimeout('https://example.com/b', {}, 0);
    expect(resNoTimeout.ok).toBe(true);
    const resNanTimeout = await fetchWithTimeout('https://example.com/c', {}, Number.NaN);
    expect(resNanTimeout.ok).toBe(true);
    // Localhost HTTP permitted for dev/preview
    const resLocal = await fetchWithTimeout('http://127.0.0.1:4179/health', {}, 2_000);
    expect(resLocal.ok).toBe(true);

    // Disallowed schemes, non-local plaintext HTTP, and embedded credentials are rejected before calling fetch
    const callsBefore = fetchMock.mock.calls.length;
    await expect(fetchWithTimeout('javascript:alert(1)')).rejects.toThrow(
      /Disallowed fetch protocol/i,
    );
    await expect(fetchWithTimeout('http://example.com/insecure')).rejects.toThrow(
      /Disallowed fetch protocol/i,
    );
    await expect(fetchWithTimeout('https://user:pass@example.com/secret')).rejects.toThrow(
      /Credentials in fetch URL/i,
    );
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('rejects with TimeoutError when timeout expires (including converting fetch AbortError)', async () => {
    vi.useFakeTimers();

    // Case 1: fetch rejects with signal.reason (TimeoutError)
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const p1 = fetchWithTimeout('https://example.com/slow', {}, 1_200).then(
      () => null,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(1_250);
    expect(await p1).toMatchObject({ name: 'TimeoutError' });

    // Case 2: fetch ignores signal.reason and throws generic Error('AbortError') -> still converted to TimeoutError!
    fetchMock.mockImplementationOnce((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The user aborted a request');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const p2 = fetchWithTimeout('https://example.com/slow2', {}, 800).then(
      () => null,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(850);
    expect(await p2).toMatchObject({
      name: 'TimeoutError',
      message: 'Request timed out after 800ms',
    });
  });

  it('handles pre-aborted and mid-flight external AbortSignals with custom and undefined reasons', async () => {
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason);
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Pre-aborted with custom reason -> does not call fetch
    const customReason = new Error('custom-cancel');
    const preCtrl = new AbortController();
    preCtrl.abort(customReason);
    await expect(
      fetchWithTimeout('https://example.com/pre', { signal: preCtrl.signal }, 5_000),
    ).rejects.toBe(customReason);
    expect(fetchMock).not.toHaveBeenCalled();

    // Pre-aborted with undefined reason -> falls back to AbortError DOMException
    const fakePreSignal = {
      aborted: true,
      reason: undefined,
    } as unknown as AbortSignal;
    await expect(
      fetchWithTimeout('https://example.com/pre2', { signal: fakePreSignal }, 5_000),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // Mid-flight abort with custom reason
    const midCtrl = new AbortController();
    const midPromise = fetchWithTimeout(
      'https://example.com/mid',
      { signal: midCtrl.signal },
      5_000,
    );
    midCtrl.abort(customReason);
    await expect(midPromise).rejects.toBe(customReason);

    // Mid-flight abort where signal.reason is undefined -> falls back to AbortError
    let triggerFakeAbort!: () => void;
    const fakeMidSignal = {
      aborted: false,
      reason: undefined,
      addEventListener: (_type: string, fn: () => void) => {
        triggerFakeAbort = fn;
      },
      removeEventListener: vi.fn<() => void>(),
    } as unknown as AbortSignal;
    const midPromise2 = fetchWithTimeout(
      'https://example.com/mid2',
      { signal: fakeMidSignal },
      5_000,
    );
    triggerFakeAbort();
    await expect(midPromise2).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('parses valid JSON and returns null on malformed or empty payloads via safeParseJson', async () => {
    const valid = new Response(JSON.stringify({ a: 1, b: 'ok' }), { status: 200 });
    expect(await safeParseJson<{ a: number; b: string }>(valid)).toEqual({ a: 1, b: 'ok' });

    const invalid = new Response('{not-json', { status: 200 });
    expect(await safeParseJson(invalid)).toBeNull();

    const empty = new Response('', { status: 200 });
    expect(await safeParseJson(empty)).toBeNull();
  });
});

describe('savedLocations utilities', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('loads, sanitizes, deduplicates, and caps persisted locations at 8 while tolerating corrupt storage', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(loadSavedLocations()).toEqual([]);

    storage.store.set('baric:saved-locations', 'not-valid-json');
    expect(loadSavedLocations()).toEqual([]);

    storage.store.set('baric:saved-locations', JSON.stringify({ not: 'an-array' }));
    expect(loadSavedLocations()).toEqual([]);

    const longId = 'a'.repeat(80);
    const longName = 'N'.repeat(100);
    const mixed = [
      null,
      [],
      { id: 'bad-lat', name: 'Bad', lat: 90, lon: 0 },
      { id: 'bad-lon', name: 'Bad', lat: 10, lon: 181 },
      { id: '   ', name: 'Blank id', lat: 10, lon: 10 },
      { id: 'blank-name', name: '   ', lat: 10, lon: 10 },
      { id: 'nan-lat', name: 'NaN', lat: Number.NaN, lon: 0 },
      { id: `  ${longId}  `, name: `  ${longName}  `, lat: 40.7, lon: -74.0, savedAtMs: -5 },
      // Duplicate after trim/slice -> dropped
      { id: longId.slice(0, 64), name: 'Dup', lat: 41.0, lon: -75.0, savedAtMs: 1234 },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `loc-${idx}`,
        name: `City ${idx}`,
        lat: 20 + idx,
        lon: -90 + idx,
        savedAtMs: 1_700_000_000_000 + idx,
      })),
    ];
    storage.store.set('baric:saved-locations', JSON.stringify(mixed));

    const loaded = loadSavedLocations();
    expect(loaded).toHaveLength(8);
    expect(loaded[0]?.id).toHaveLength(64);
    expect(loaded[0]?.name).toHaveLength(80);
    expect(loaded[0]?.savedAtMs).toBeGreaterThan(0);
    expect(loaded[1]?.id).toBe('loc-0');
    expect(loaded[7]?.id).toBe('loc-6');

    // Throwing localStorage returns [] safely and persist swallows quota exceptions
    storage.getItem.mockImplementationOnce(() => {
      throw new Error('SecurityError');
    });
    expect(loadSavedLocations()).toEqual([]);

    storage.setItem.mockImplementationOnce(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => persistSavedLocations(loaded)).not.toThrow();
  });

  it('finds nearby matches, toggles locations in/out with validation & cap, and removes by id', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    const existing: SavedLocation[] = [
      { id: '40.713,-74.006', name: 'New York', lat: 40.7128, lon: -74.006, savedAtMs: 1000 },
    ];
    expect(findMatchingSavedLocation(existing, 40.73, -74.02)?.id).toBe('40.713,-74.006');
    expect(findMatchingSavedLocation(existing, 40.8, -74.006)).toBeUndefined();
    expect(findMatchingSavedLocation(existing, Number.NaN, -74.006)).toBeUndefined();

    // Invalid coordinates are ignored
    expect(toggleSavedLocationInList(existing, { name: 'Bad', lat: 86, lon: 0 })).toEqual({
      next: existing,
      saved: false,
    });
    expect(toggleSavedLocationInList(existing, { name: 'Bad', lat: 10, lon: -181 })).toEqual({
      next: existing,
      saved: false,
    });

    // Adding with blank name falls back to formatted coordinates
    const added = toggleSavedLocationInList(existing, { name: '   ', lat: 35.681, lon: 139.767 });
    expect(added.saved).toBe(true);
    expect(added.next).toHaveLength(2);
    expect(added.next[0]?.name).toBe('35.68, 139.77');
    expect(storage.setItem).toHaveBeenCalled();

    // Toggling near an existing entry removes it
    const toggledOff = toggleSavedLocationInList(added.next, {
      name: 'NYC',
      lat: 40.72,
      lon: -74.01,
    });
    expect(toggledOff.saved).toBe(false);
    expect(toggledOff.next).toHaveLength(1);
    expect(toggledOff.next[0]?.id).toBe('35.681,139.767');

    // Removing by id persists remaining list
    const empty = removeSavedLocationFromList(toggledOff.next, '35.681,139.767');
    expect(empty).toEqual([]);
  });
});

describe('dualPaneSync bus', () => {
  it('binds/unbinds secondary handlers, prevents primary lock feedback, and always releases lock', () => {
    const bus = createDualPaneSyncBus();
    expect(bus.lock).toBeNull();
    expect(bus.syncFromPrimary).toBeNull();

    const primaryMirror = vi.fn<(pt: { lat: number; lon: number } | null) => void>();
    bus.setPrimaryMirrorCoord = primaryMirror;

    const syncFromPrimary = vi.fn<(cam: DualPaneCamera) => void>();
    const syncPolarPlayhead = vi.fn<(p: number) => void>();
    const setSecondaryMirrorCoord = vi.fn<(pt: { lat: number; lon: number } | null) => void>();

    const unbind = bindSecondarySyncBus(bus, {
      syncFromPrimary,
      syncPolarPlayhead,
      setSecondaryMirrorCoord,
    });
    expect(bus.syncFromPrimary).toBe(syncFromPrimary);
    expect(bus.syncPolarPlayhead).toBe(syncPolarPlayhead);
    expect(bus.setSecondaryMirrorCoord).toBe(setSecondaryMirrorCoord);

    const cam: DualPaneCamera = { center: [-97, 35], zoom: 7, bearing: 10, pitch: 25 };

    // Forwarding works when unlocked and sets lock === 'secondary' during callback
    let lockDuringCall: DualPaneSyncBusLock = null;
    type DualPaneSyncBusLock = typeof bus.lock;
    const syncFromSecondary = vi.fn<(c: DualPaneCamera) => void>(() => {
      lockDuringCall = bus.lock;
    });
    bus.syncFromSecondary = syncFromSecondary;

    forwardSecondaryMoveToPrimaryBus(bus, cam);
    expect(syncFromSecondary).toHaveBeenCalledWith(cam);
    expect(lockDuringCall).toBe('secondary');
    expect(bus.lock).toBeNull();

    // Blocked when primary holds lock
    bus.lock = 'primary';
    syncFromSecondary.mockClear();
    forwardSecondaryMoveToPrimaryBus(bus, cam);
    expect(syncFromSecondary).not.toHaveBeenCalled();
    expect(bus.lock).toBe('primary');

    // Releases lock in finally even if syncFromSecondary throws
    bus.lock = null;
    bus.syncFromSecondary = () => {
      throw new Error('map disposed');
    };
    expect(() => forwardSecondaryMoveToPrimaryBus(bus, cam)).toThrow('map disposed');
    expect(bus.lock).toBeNull();

    // Safe when syncFromSecondary is null
    bus.syncFromSecondary = null;
    expect(() => forwardSecondaryMoveToPrimaryBus(bus, cam)).not.toThrow();

    // Unbind clears secondary handlers and resets primary mirror coord
    unbind();
    expect(bus.syncFromPrimary).toBeNull();
    expect(bus.syncPolarPlayhead).toBeNull();
    expect(bus.setSecondaryMirrorCoord).toBeNull();
    expect(primaryMirror).toHaveBeenCalledWith(null);
  });
});

describe('a11y helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('navigates WAI-ARIA radiogroups with arrow/Home/End keys and ignores non-navigation keys', () => {
    const radios = [makeRadioButton('r0'), makeRadioButton('r1'), makeRadioButton('r2')];
    const fakeDoc = { activeElement: radios[0] as unknown };
    vi.stubGlobal('document', fakeDoc);

    const makeEvent = (key: string, groupRadios = radios) => {
      const preventDefault = vi.fn<() => void>();
      const stopPropagation = vi.fn<() => void>();
      return {
        event: {
          key,
          preventDefault,
          stopPropagation,
          currentTarget: {
            querySelectorAll: vi.fn<() => unknown[]>(() => groupRadios),
          },
        } as unknown as React.KeyboardEvent<HTMLElement>,
        preventDefault,
        stopPropagation,
      };
    };

    // Unrelated key does nothing
    const enter = makeEvent('Enter');
    handleRadioGroupKeyDown(enter.event);
    expect(enter.preventDefault).not.toHaveBeenCalled();

    // Empty radiogroup does nothing
    const empty = makeEvent('ArrowRight', []);
    handleRadioGroupKeyDown(empty.event);
    expect(empty.preventDefault).not.toHaveBeenCalled();

    // ArrowRight from 0 -> 1
    const r = makeEvent('ArrowRight');
    handleRadioGroupKeyDown(r.event);
    expect(r.preventDefault).toHaveBeenCalledTimes(1);
    expect(r.stopPropagation).toHaveBeenCalledTimes(1);
    expect(radios[1].focus).toHaveBeenCalledTimes(1);
    expect(radios[1].click).toHaveBeenCalledTimes(1);

    // ArrowDown from 2 wraps -> 0
    fakeDoc.activeElement = radios[2];
    handleRadioGroupKeyDown(makeEvent('ArrowDown').event);
    expect(radios[0].focus).toHaveBeenCalledTimes(1);

    // ArrowLeft from 0 wraps -> 2
    fakeDoc.activeElement = radios[0];
    handleRadioGroupKeyDown(makeEvent('ArrowLeft').event);
    expect(radios[2].focus).toHaveBeenCalledTimes(1);

    // ArrowUp from 2 -> 1
    fakeDoc.activeElement = radios[2];
    handleRadioGroupKeyDown(makeEvent('ArrowUp').event);
    expect(radios[1].focus).toHaveBeenCalledTimes(2);

    // Home -> 0, End -> 2
    fakeDoc.activeElement = radios[1];
    handleRadioGroupKeyDown(makeEvent('Home').event);
    expect(radios[0].focus).toHaveBeenCalledTimes(2);

    handleRadioGroupKeyDown(makeEvent('End').event);
    expect(radios[2].focus).toHaveBeenCalledTimes(2);

    // Unfocused activeElement (currentIdx === -1): ArrowRight -> 0, ArrowLeft -> last
    fakeDoc.activeElement = null;
    handleRadioGroupKeyDown(makeEvent('ArrowRight').event);
    expect(radios[0].focus).toHaveBeenCalledTimes(3);
    handleRadioGroupKeyDown(makeEvent('ArrowLeft').event);
    expect(radios[2].focus).toHaveBeenCalledTimes(3);
  });

  it('detects open modal dialogs, menus, and popovers (including legacy :popover-open fallback)', () => {
    // Node default: document is undefined -> false
    expect(hasOpenBlockingOverlay()).toBe(false);

    let dialogOpen = false;
    let menuOpen = false;
    let popoverEl: {
      matches: (sel: string) => boolean;
      classList: { contains: (cls: string) => boolean };
    } | null = null;

    vi.stubGlobal('document', {
      querySelector: (sel: string) => {
        if (sel === 'dialog[open]') return dialogOpen ? {} : null;
        if (sel === '[role="menu"]') return menuOpen ? {} : null;
        return null;
      },
      getElementById: (id: string) => (id === 'baric-settings-popover' ? popoverEl : null),
    });

    expect(hasOpenBlockingOverlay()).toBe(false);

    dialogOpen = true;
    expect(hasOpenBlockingOverlay()).toBe(true);
    dialogOpen = false;

    menuOpen = true;
    expect(hasOpenBlockingOverlay()).toBe(true);
    menuOpen = false;

    popoverEl = {
      matches: () => true,
      classList: { contains: () => false },
    };
    expect(hasOpenBlockingOverlay()).toBe(true);

    // Older browser throws SyntaxError on matches(':popover-open') -> falls back to classList
    popoverEl = {
      matches: () => {
        throw new SyntaxError('Unsupported pseudo-class');
      },
      classList: { contains: (cls) => cls === ':popover-open' },
    };
    expect(hasOpenBlockingOverlay()).toBe(true);

    popoverEl = {
      matches: () => {
        throw new SyntaxError('Unsupported pseudo-class');
      },
      classList: { contains: () => false },
    };
    expect(hasOpenBlockingOverlay()).toBe(false);
  });
});

describe('radar registry fetchers, host sanitization, and regional task routing', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each<{ label: string; host: unknown; expectedOrigin: string }>([
    {
      label: 'accepts canonical tilecache.rainviewer.com with trailing slash',
      host: 'https://tilecache.rainviewer.com/',
      expectedOrigin: 'https://tilecache.rainviewer.com',
    },
    {
      label: 'accepts apex https://rainviewer.com',
      host: 'https://rainviewer.com',
      expectedOrigin: 'https://rainviewer.com',
    },
    {
      label: 'strips path/query/whitespace on valid subdomain',
      host: '  https://cdn.rainviewer.com/extra/path?q=1  ',
      expectedOrigin: 'https://cdn.rainviewer.com',
    },
    {
      label: 'rejects query-spoofed host https://evil.com/?rainviewer.com',
      host: 'https://evil.com/?rainviewer.com',
      expectedOrigin: 'https://tilecache.rainviewer.com',
    },
    {
      label: 'rejects suffix-spoofed host https://evilrainviewer.com',
      host: 'https://evilrainviewer.com',
      expectedOrigin: 'https://tilecache.rainviewer.com',
    },
    {
      label: 'rejects downgraded http://tilecache.rainviewer.com',
      host: 'http://tilecache.rainviewer.com',
      expectedOrigin: 'https://tilecache.rainviewer.com',
    },
    {
      label: 'rejects javascript: URI scheme',
      host: 'javascript:alert(1)',
      expectedOrigin: 'https://tilecache.rainviewer.com',
    },
    {
      label: 'rejects malformed URL string',
      host: 'not a url',
      expectedOrigin: 'https://tilecache.rainviewer.com',
    },
    {
      label: 'rejects non-string host value',
      host: 42,
      expectedOrigin: 'https://tilecache.rainviewer.com',
    },
  ])('sanitizeRainViewerHost $label', async ({ host, expectedOrigin }) => {
    const mod = await import('../src/providers/registry');
    const london = latLonToTile(6, 51.5, -0.1);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            host,
            radar: { past: [{ time: 1_700_000_000, path: '/v2/radar/1700000000' }] },
          }),
          { status: 200 },
        ),
      ),
    );

    await mod.fetchRainViewerFrames(true);
    const tasks = mod.resolveUpstreamTasks('unified', 6, london.x, london.y, '', '', 256, true);
    const rv = tasks.find((t) => t.agency === 'RainViewer');
    expect(rv).toBeDefined();
    expect(new URL(rv!.url).origin).toBe(expectedOrigin);
  });

  it('parses RainViewer manifests, caches for 180s, cools down 30s on failure, deduplicates, and notifies listeners', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T06:00:00Z'));
    const mod = await import('../src/providers/registry');

    const london = latLonToTile(6, 51.5, -0.1);
    const kansas = latLonToTile(6, 39.0, -96.0);
    expect(mod.hasRainViewerManifest()).toBe(false);
    expect(mod.needsRainViewerManifest('unified', 6, london.x, london.y, '')).toBe(true);
    expect(mod.needsRainViewerManifest('unified', 6, kansas.x, kansas.y, '')).toBe(false);
    expect(mod.needsRainViewerManifest('us-noaa', 6, london.x, london.y, '')).toBe(false);
    expect(mod.needsRainViewerManifest('unified', 14, london.x, london.y, '')).toBe(false);
    expect(mod.needsRainViewerManifest('unified', 6, london.x, london.y, 'hrrr:F0060')).toBe(false);
    expect(
      mod.needsRainViewerManifest('unified', 6, london.x, london.y, 'nowcast:1.5|live|live|720'),
    ).toBe(false);

    const listenerOk = vi.fn<() => void>();
    const listenerBad = vi.fn<() => void>(() => {
      throw new Error('listener boom');
    });
    const unsub = mod.onRainViewerManifestReady(listenerOk);
    mod.onRainViewerManifestReady(listenerBad);

    // 1. HTTP 500 activates 30s cooldown
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    await mod.fetchRainViewerFrames();
    expect(mod.hasRainViewerManifest()).toBe(false);
    expect(mod.needsRainViewerManifest('unified', 6, london.x, london.y, '')).toBe(false);

    // Call within 30s cooldown is suppressed
    await mod.fetchRainViewerFrames();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past 30s cooldown -> empty/invalid past triggers another cooldown
    vi.advanceTimersByTime(31_000);
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          host: 'https://tilecache.rainviewer.com',
          radar: { past: [{ time: 'bad', path: 'no-slash' }, null] },
        }),
        { status: 200 },
      ),
    );
    await mod.fetchRainViewerFrames();
    expect(mod.hasRainViewerManifest()).toBe(false);

    // Advance past cooldown -> valid manifest with unsorted & malformed items + concurrent dedup
    vi.advanceTimersByTime(31_000);
    let resolveFetch!: (r: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const p1 = mod.fetchRainViewerFrames();
    const p2 = mod.fetchRainViewerFrames();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    resolveFetch(
      new Response(
        JSON.stringify({
          host: 'https://tilecache.rainviewer.com',
          radar: {
            past: [
              { time: 1_766_815_200, path: '/v2/radar/late' },
              { time: Number.NaN, path: '/v2/radar/nan' },
              { time: 1_766_814_000, path: '/v2/radar/early' },
              { time: 1_766_814_600, path: 'relative/path' },
            ],
          },
        }),
        { status: 200 },
      ),
    );
    await Promise.all([p1, p2]);

    expect(mod.hasRainViewerManifest()).toBe(true);
    expect(listenerOk).toHaveBeenCalledTimes(1);
    expect(listenerBad).toHaveBeenCalledTimes(1);
    expect(mod.needsRainViewerManifest('unified', 6, london.x, london.y, '')).toBe(false);

    // Closest-frame matching selects early frame for early ISO timestamp and latest for empty/unparseable
    const earlyIso = new Date(1_766_814_060 * 1000).toISOString();
    const earlyTasks = mod.resolveUpstreamTasks(
      'unified',
      8,
      latLonToTile(8, 51.5, -0.1).x,
      latLonToTile(8, 51.5, -0.1).y,
      earlyIso,
      '',
      256,
      false,
    );
    const rvEarly = earlyTasks.find((t) => t.agency === 'RainViewer');
    expect(rvEarly?.url).toContain('/v2/radar/early/512/7/'); // z=8 overzooms maxZ=7 with 512px
    expect(rvEarly?.url).toContain('/2/0_0.png'); // winterPrecip=false -> snowFlag=0
    expect(rvEarly?.sourceCrop).toBeDefined();

    // Cached within 180s -> zero fetches
    await mod.fetchRainViewerFrames();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // After 180s -> refetches, and unsubscribed listener is not called
    unsub();
    vi.advanceTimersByTime(181_000);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await mod.fetchRainViewerFrames();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(listenerOk).toHaveBeenCalledTimes(1);
  });

  it('fetches NOAA ERR timestamp catalogs with caching, cooldown, deduplication, and nearest-frame URLs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T04:45:00Z'));
    const mod = await import('../src/providers/registry');

    const atlantic = latLonToTile(4, 35.0, -60.0);
    const kansas = latLonToTile(6, 39.0, -96.0);
    expect(mod.hasNoaaErrTimes()).toBe(false);
    expect(mod.needsNoaaErrTimes('unified', 4, atlantic.x, atlantic.y, '')).toBe(true);
    expect(mod.needsNoaaErrTimes('unified', 6, kansas.x, kansas.y, '')).toBe(false);
    expect(mod.needsNoaaErrTimes('us-noaa', 4, atlantic.x, atlantic.y, '')).toBe(false);
    expect(mod.needsNoaaErrTimes('unified', 13, atlantic.x, atlantic.y, '')).toBe(false);
    expect(mod.needsNoaaErrTimes('unified', 4, atlantic.x, atlantic.y, 'hrrr:F0060')).toBe(false);

    const readyOk = vi.fn<() => void>();
    const unsub = mod.onNoaaErrTimesReady(readyOk);

    // 1. HTTP 500 triggers 30s backoff
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    await mod.fetchNoaaErrTimes();
    expect(mod.hasNoaaErrTimes()).toBe(false);
    expect(mod.needsNoaaErrTimes('unified', 4, atlantic.x, atlantic.y, '')).toBe(false);

    // 2. Empty/invalid payload keeps catalog empty after backoff expires
    vi.advanceTimersByTime(31_000);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ 'NOAA-ERR': ['bad-stamp', 42] }), { status: 200 }),
    );
    await mod.fetchNoaaErrTimes();
    expect(mod.hasNoaaErrTimes()).toBe(false);

    // 3. Valid catalog with concurrent deduplication & unsorted timestamps
    vi.advanceTimersByTime(31_000);
    let resolveCatalog!: (r: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveCatalog = resolve;
        }),
    );
    const p1 = mod.fetchNoaaErrTimes();
    const p2 = mod.fetchNoaaErrTimes();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    resolveCatalog(
      new Response(
        JSON.stringify({
          'NOAA-ERR': ['20261229.044000', '20261229.041000', '20261229.043000', 'bad'],
        }),
        { status: 200 },
      ),
    );
    await Promise.all([p1, p2]);
    expect(mod.hasNoaaErrTimes()).toBe(true);
    expect(readyOk).toHaveBeenCalledTimes(1);
    expect(mod.needsNoaaErrTimes('unified', 4, atlantic.x, atlantic.y, '')).toBe(false);

    // Live frame picks latest stamp (04:40), historical frame snaps to nearest (04:10)
    const liveTask = mod
      .resolveUpstreamTasks('unified', 4, atlantic.x, atlantic.y, '', '', 256, true)
      .find((t) => t.agency === 'NOAA ERR');
    expect(liveTask?.url).toContain('/tiles/NOAA-ERR/20261229/044000/4/');
    expect(liveTask?.excludeMasks).toContain('na-ground');

    const histTask = mod
      .resolveUpstreamTasks(
        'unified',
        4,
        atlantic.x,
        atlantic.y,
        '2026-12-29T04:12:00Z',
        '',
        256,
        true,
      )
      .find((t) => t.agency === 'NOAA ERR');
    expect(histTask?.url).toContain('/tiles/NOAA-ERR/20261229/041000/4/');

    // Cached within 180s -> zero fetches
    await mod.fetchNoaaErrTimes();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    unsub();
  });

  it('fetches JMA target times with caching/cooldown and routes tasks across US, CA, EU, JP, AU, HRRR & global modes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T06:12:00Z'));
    const mod = await import('../src/providers/registry');

    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. JMA failure -> 30s cooldown
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      // 2. JMA non-array JSON -> 30s cooldown
      .mockResolvedValueOnce(new Response(JSON.stringify({ bad: true }), { status: 200 }))
      // 3. JMA valid manifest
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            { basetime: '20261227060000', validtime: '20261227060000' },
            { basetime: '20261227061000', validtime: '20261227061000' },
            { basetime: 'bad', validtime: 'short' },
          ]),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    // Before manifest loads, JMA snaps deterministically to 5-min UTC fallback (and fires fetch #1 -> 503)
    const tokyo6 = latLonToTile(6, 35.68, 139.76);
    const jmaFallback = mod.resolveUpstreamTasks(
      'japan-jma',
      6,
      tokyo6.x,
      tokyo6.y,
      '',
      '',
      512,
      true,
    );
    expect(jmaFallback[0]?.url).toContain('/20261227060500/none/20261227060500/');
    expect(mod.resolveUpstreamTasks('japan-jma', 3, 7, 3, '', '', 512, true)).toEqual([]);

    // Settle fetch #1 (503 -> 30s cooldown), then advance past cooldown for fetch #2 (non-array -> 30s), then #3 (valid)
    await mod.fetchJmaTargetTimes();
    vi.advanceTimersByTime(31_000);
    await mod.fetchJmaTargetTimes();
    vi.advanceTimersByTime(31_000);
    await mod.fetchJmaTargetTimes();
    // Cached within 180s -> no extra fetch
    await mod.fetchJmaTargetTimes();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Closest JMA frame selection
    const jmaSnapped = mod.resolveUpstreamTasks(
      'japan-jma',
      6,
      tokyo6.x,
      tokyo6.y,
      '2026-12-27T06:01:00Z',
      '',
      512,
      true,
    );
    expect(jmaSnapped[0]?.url).toContain('/20261227060000/none/20261227060000/');

    // US modes: CONUS, Alaska, Hawaii, Puerto Rico, us-noaa, us-ptype, us-iem, HRRR
    const kansas = latLonToTile(5, 39.0, -96.0);
    const ak = latLonToTile(5, 62.0, -150.0);
    const hi = latLonToTile(6, 21.3, -157.8);
    const pr = latLonToTile(7, 18.4, -66.1);

    const unifiedConusWinter = mod.resolveUpstreamTasks(
      'unified',
      5,
      kansas.x,
      kansas.y,
      '2026-12-27T06:00:00Z',
      '',
      512,
      true,
    );
    expect(unifiedConusWinter.map((t) => t.id)).toEqual(['noaa-conus', 'noaa-conus-ptype-mask']);
    expect(unifiedConusWinter[1]?.url).toContain('WIDTH=256');

    const usNoaaOnly = mod.resolveUpstreamTasks('us-noaa', 5, ak.x, ak.y, '', '', 512, true);
    expect(usNoaaOnly.map((t) => t.id)).toEqual(['noaa-ak']);

    expect(
      mod.resolveUpstreamTasks('us-noaa', 6, hi.x, hi.y, '', '', 512, false).map((t) => t.id),
    ).toEqual(['noaa-hi']);
    expect(
      mod.resolveUpstreamTasks('us-noaa', 7, pr.x, pr.y, '', '', 512, false).map((t) => t.id),
    ).toEqual(['noaa-pr']);

    const usPtype = mod.resolveUpstreamTasks(
      'us-ptype',
      5,
      kansas.x,
      kansas.y,
      '2026-12-27T06:00:00Z',
      '',
      512,
      true,
    );
    expect(usPtype[0]?.passthrough).toBe(true);
    expect(usPtype[0]?.url).toContain('TIME=');
    expect(mod.resolveUpstreamTasks('us-ptype', 5, ak.x, ak.y, '', '', 512, true)[0]?.id).toBe(
      'noaa-ak-ptype',
    );

    const iem = mod.resolveUpstreamTasks('us-iem', 5, kansas.x, kansas.y, '', '-m10m', 512, true);
    expect(iem[0]?.url).toContain('nexrad-n0q-900913-m10m');

    // Canada companion & na-eccc
    const edmonton = latLonToTile(5, 53.5, -113.5);
    const caTasks = mod.resolveUpstreamTasks(
      'canada-eccc',
      5,
      edmonton.x,
      edmonton.y,
      '2026-12-27T06:11:00Z',
      '',
      512,
      true,
    );
    expect(caTasks.map((t) => t.id)).toEqual(['eccc-canada', 'eccc-canada-sfcptype']);
    expect(caTasks[0]?.clipToCanada).toBe(true);
    expect(caTasks[0]?.url).toContain('TIME=2026-12-27T06%3A06%3A00Z'); // 6-min snapped
    expect(
      mod.resolveUpstreamTasks('canada-eccc', 5, edmonton.x, edmonton.y, '', '', 512, false),
    ).toHaveLength(1);
    expect(
      mod.resolveUpstreamTasks('na-eccc', 5, kansas.x, kansas.y, '2026-12-27T06:11:00Z', '', 512),
    ).toHaveLength(1);

    // Europe-beta (DWD + KNMI + FMI) & Australia (RainViewer without CMORPH2 when interior)
    const benelux = latLonToTile(6, 52.1, 5.1);
    const helsinki = latLonToTile(6, 61.5, 24.0);
    expect(
      mod
        .resolveUpstreamTasks('europe-beta', 6, benelux.x, benelux.y, '', '', 512)
        .map((t) => t.agency),
    ).toEqual(expect.arrayContaining(['DWD', 'KNMI']));
    expect(
      mod
        .resolveUpstreamTasks('europe-beta', 6, helsinki.x, helsinki.y, '', '', 512)
        .map((t) => t.agency),
    ).toContain('FMI');

    // Load RainViewer manifest and check Australia interior skips CMORPH2
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          host: 'https://tilecache.rainviewer.com',
          radar: { past: [{ time: 1_766_815_200, path: '/v2/radar/au' }] },
        }),
        { status: 200 },
      ),
    );
    await mod.fetchRainViewerFrames(true);
    const sydney = latLonToTile(6, -33.86, 151.21);
    const auTasks = mod.resolveUpstreamTasks('unified', 6, sydney.x, sydney.y, '', '', 256, true);
    expect(auTasks.map((t) => t.agency)).toEqual(['RainViewer']);

    // HRRR tasks inside & outside CONUS, plus tileIntersectsHrrr / tileFullyInsideHrrrCore
    expect(mod.tileIntersectsHrrr(5, kansas.x, kansas.y)).toBe(true);
    expect(
      mod.tileFullyInsideHrrrCore(
        6,
        latLonToTile(6, 39.0, -96.0).x,
        latLonToTile(6, 39.0, -96.0).y,
      ),
    ).toBe(true);
    expect(mod.tileIntersectsHrrr(6, sydney.x, sydney.y)).toBe(false);
    expect(
      mod.resolveUpstreamTasks('unified', 5, kansas.x, kansas.y, 'hrrr:F0060', '', 512, true)[0]
        ?.id,
    ).toBe('hrrr-refp-F0060');
    expect(
      mod.resolveUpstreamTasks('unified', 5, kansas.x, kansas.y, 'hrrr:F0060', '', 512, false)[0]
        ?.id,
    ).toBe('hrrr-F0060');
    expect(
      mod.resolveUpstreamTasks('unified', 6, sydney.x, sydney.y, 'hrrr:F0060', '', 512, true),
    ).toEqual([]);

    // Single-mode coverage summaries (inside & outside) + europe-beta skipping unifiedOnly
    expect(mod.describeRadarCoverageAt(39.0, -96.0, 'us-iem').tier).toBe('ground');
    expect(mod.describeRadarCoverageAt(51.5, -0.1, 'us-iem').tier).toBe('none');
    expect(mod.describeRadarCoverageAt(53.5, -113.5, 'canada-eccc').tier).toBe('ground');
    expect(mod.describeRadarCoverageAt(39.0, -96.0, 'na-eccc').tier).toBe('ground');
    expect(mod.describeRadarCoverageAt(35.68, 139.76, 'japan-jma').tier).toBe('ground');
    expect(mod.describeRadarCoverageAt(39.0, -96.0, 'us-noaa').tier).toBe('ground');
    expect(mod.describeRadarCoverageAt(39.0, -96.0, 'us-ptype').tier).toBe('ground');
    expect(mod.describeRadarCoverageAt(39.0, -96.0, 'europe-beta').agency).toBe('NOAA ERR');
  });

  it('builds timelines, parses NOAA WMS GetCapabilities & HRRR metadata, and constructs forecast frames', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T06:00:00Z'));
    const mod = await import('../src/providers/registry');

    // Bbox / GeoBounds clamping for non-finite z
    const bbox0 = mod.tileToMercatorBbox(Number.NaN, 0, 0);
    expect(bbox0[0]).toBeCloseTo(-20037508.34, 1);
    expect(mod.tileToGeoBounds(Number.NaN, 0, 0).west).toBe(-180);

    // GetCapabilities XML parsing
    const scans = Array.from({ length: 20 }, (_, i) =>
      new Date(Date.UTC(2026, 11, 27, 5, i * 2, 0)).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    );
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(`<WMS><Dimension name="time">${scans.join(',')}</Dimension></WMS>`, {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response('<WMS></WMS>', { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ model_init_utc: '2026-12-27T05:00:00Z' }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const observed = await mod.fetchRadarTimeline(5);
    expect(observed).toHaveLength(5);
    expect(observed[observed.length - 1]?.isLive).toBe(true);
    expect(observed[0]?.isoTime).toBe(scans[scans.length - 1 - 4 * 3]);

    // Missing Dimension falls back to buildInitialTimeline
    const fallbackTimeline = await mod.fetchRadarTimeline(4);
    expect(fallbackTimeline).toHaveLength(4);
    expect(fallbackTimeline[3]?.isLive).toBe(true);

    // HRRR metadata fetch (valid + HTTP error -> null)
    const meta = await mod.fetchHrrrMetadata();
    expect(meta).toEqual({
      modelInitMs: Date.parse('2026-12-27T05:00:00Z'),
      modelInitIso: '2026-12-27T05:00:00Z',
    });
    expect(await mod.fetchHrrrMetadata()).toBeNull();

    // Forecast frames: empty -> [], populated -> 4 nowcast + 4 HRRR frames
    expect(mod.buildForecastFrames([], meta)).toEqual([]);
    const forecastWithMeta = mod.buildForecastFrames(observed, meta);
    expect(forecastWithMeta).toHaveLength(8);
    expect(forecastWithMeta[0]?.kind).toBe('nowcast');
    expect(forecastWithMeta[0]?.isoTime).toMatch(/^nowcast:/);
    expect(forecastWithMeta[1]?.hrrrBlendWeight).toBe(0.2);
    expect(forecastWithMeta[4]?.kind).toBe('hrrr');
    expect(forecastWithMeta[4]?.isoTime).toMatch(/^hrrr:F\d{4}$/);

    // Works with null HRRR metadata fallback too
    expect(mod.buildForecastFrames(observed, null)).toHaveLength(8);

    // Time formatters
    expect(mod.formatFrameTime(Number.NaN)).toBe('--:--');
    expect(mod.formatFrameTime(Date.UTC(2026, 11, 27, 6, 5))).not.toBe('--:--');
    expect(mod.formatUtcTime(Number.NaN)).toBe('--:--Z');
    expect(mod.formatUtcTime(Date.UTC(2026, 11, 27, 6, 5))).toBe('06:05Z');
  });
});

describe('marine provider fetch, cache, backoff, arrows & buoys', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetches & caches marine grids, deduplicates in-flight, handles 429/500 backoff, and samples temporally', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T06:00:00Z'));
    const mod = await import('../src/providers/marine');

    let resolveGrid!: (r: Response) => void;
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveGrid = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const vp = { west: -76, south: 38, east: -70, north: 42 };
    const p1 = mod.fetchMarineGrid(vp);
    const p2 = mod.fetchMarineGrid(vp);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveGrid(new Response(JSON.stringify(makeMarinePayload(300, 2.4)), { status: 200 }));
    const [g1, g2] = await Promise.all([p1, p2]);
    expect(g1).toBe(g2);
    expect(g1.hasWaterData).toBe(true);
    expect(g1.maxWaveM).toBeCloseTo(3.4, 3);

    // Covering cache hit for slightly inset viewport -> zero fetch
    const inset = await mod.fetchMarineGrid({ west: -75, south: 39, east: -71, north: 41 });
    expect(inset).toBe(g1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // HTTP 429 triggers exponential backoff -> next fetch during cooldown returns empty grid without fetching!
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const europeVp = { west: -10, south: 45, east: 10, north: 58 };
    await expect(mod.fetchMarineGrid(europeVp)).rejects.toThrow('Open-Meteo Marine HTTP 429');

    const cooled = await mod.fetchMarineGrid(europeVp);
    expect(cooled.hasWaterData).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After 20s cooldown expires, HTTP 400 throws without triggering backoff; malformed JSON throws
    vi.advanceTimersByTime(21_000);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 400 }));
    await expect(mod.fetchMarineGrid(europeVp)).rejects.toThrow('Open-Meteo Marine HTTP 400');

    fetchMock.mockResolvedValueOnce(new Response('bad-json', { status: 200 }));
    await expect(mod.fetchMarineGrid(europeVp)).rejects.toThrow(
      'Malformed Open-Meteo Marine payload',
    );

    // Global viewport (span >= 320) succeeds and resets backoff strikes
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(makeMarinePayload(1, 1.2)), { status: 200 }),
    );
    const globalGrid = await mod.fetchMarineGrid({ west: -180, south: -60, east: 180, north: 65 });
    expect(globalGrid.west).toBe(-180);
    expect(globalGrid.east).toBe(180);
    expect(
      mod.marineGridCoversViewport(globalGrid, { west: -10, south: 10, east: 20, north: 30 }),
    ).toBe(
      false, // zoomed in > 2.2x with coarse cells -> triggers sharper fetch
    );
    expect(
      mod.marineGridCoversViewport(globalGrid, { west: -170, south: -50, east: 170, north: 50 }),
    ).toBe(true);
    expect(mod.marineGridCoversViewport(null, vp)).toBe(false);

    // Modulo 360° wraparound coverage check & expired TTL
    const pacificGrid: MarineGrid = {
      west: -180,
      south: 10,
      east: -140,
      north: 30,
      cols: 10,
      rows: 10,
      hours: 2,
      waveHeightM: new Float32Array(200).fill(1.5),
      waveDirDeg: new Float32Array(200).fill(270),
      wavePeriodS: new Float32Array(200).fill(10),
      swellHeightM: new Float32Array(200).fill(1.0),
      maxWaveM: 1.5,
      hasWaterData: true,
      fetchedAtMs: Date.now(),
    };
    expect(
      mod.marineGridCoversViewport(pacificGrid, { west: 185, south: 12, east: 215, north: 28 }),
    ).toBe(true);
    expect(mod.sampleMarineAt(pacificGrid, 20, 200, 0.5)?.waveHeightM).toBeCloseTo(1.5, 4);

    // Swell arrows GeoJSON: converts FROM 270° -> TO 90° and skips waves < 0.12m
    const arrows = mod.buildSwellArrowsGeoJson(pacificGrid, 0.5);
    expect(arrows.features).toHaveLength(100);
    expect(arrows.features[0]?.properties?.bearing).toBe(90);
    expect(mod.buildSwellArrowsGeoJson(null).features).toEqual([]);

    expect(mod.describeSeaState(0.8)).toEqual({ label: 'Slight', tier: 'slight' });
    expect(mod.describeSeaState(3.2)).toEqual({ label: 'Rough', tier: 'rough' });
  });

  it('fetches point marine summaries (coastal, inland null, cache & cooldown) and live NDBC buoys', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T06:00:00Z'));
    const mod = await import('../src/providers/marine');

    // Invalid coords return null without fetching
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    expect(await mod.fetchPointMarine(90, 0)).toBeNull();
    expect(await mod.fetchPointMarine(Number.NaN, -70)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Valid coastal point computes 24h peak and caches for 15 min
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          current: {
            wave_height: 1.4,
            wave_direction: 195,
            wave_period: 9.5,
            swell_wave_height: 1.1,
            swell_wave_direction: 200,
            swell_wave_period: 12,
            wind_wave_height: 0.6,
            sea_surface_temperature: 14.2,
          },
          hourly: {
            time: ['2026-12-27T06:00', '2026-12-27T09:00', '2026-12-27T12:00'],
            wave_height: [1.4, 2.8, 2.1],
          },
        }),
        { status: 200 },
      ),
    );
    const point = await mod.fetchPointMarine(40.25, -73.16);
    expect(point).toMatchObject({
      waveHeightM: 1.4,
      peak24hWaveM: 2.8,
      peak24hTime: '2026-12-27T09:00',
      seaSurfaceTempC: 14.2,
    });
    expect(await mod.fetchPointMarine(40.25, -73.16)).toBe(point);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Inland null response is also cached cleanly
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ current: { wave_height: null } }), { status: 200 }),
    );
    expect(await mod.fetchPointMarine(39.0, -96.0)).toBeNull();
    expect(await mod.fetchPointMarine(39.0, -96.0)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Non-OK HTTP and network errors return null
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 502 }));
    expect(await mod.fetchPointMarine(35.0, -75.0)).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error('network'));
    expect(await mod.fetchPointMarine(34.0, -75.0)).toBeNull();

    // Live NDBC buoys fetch, filtering, caching, stale fallback & GeoJSON label precedence
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          buoys: [
            { id: '44025', lat: 40.25, lon: -73.16, wvht: 3.4, wtmp: 10.5, wspd: 9 },
            { id: 'TEMP1', lat: 47.0, lon: -90.7, wvht: null, wtmp: 4.5, wspd: 6 },
            { id: 'WIND1', lat: 46.5, lon: -84.5, wvht: null, wtmp: null, wspd: 10 },
            { id: 'EMPTY', lat: 45.0, lon: -83.0, wvht: null, wtmp: null, wspd: null },
            { id: '', lat: 40, lon: -70 }, // dropped
            { id: 'BAD', lat: 95, lon: -70 }, // dropped
          ],
        }),
        { status: 200 },
      ),
    );
    const [b1, b2] = await Promise.all([mod.fetchLiveBuoys(), mod.fetchLiveBuoys()]);
    expect(b1).toBe(b2);
    expect(b1).toHaveLength(4);
    expect(mod.getCachedLiveBuoys()).toHaveLength(4);

    // After 5m TTL, HTTP error returns stale cached buoys
    vi.advanceTimersByTime(6 * 60 * 1000);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await mod.fetchLiveBuoys()).toHaveLength(4);

    const buoyFc = mod.buildBuoysGeoJson(b1, METRIC_UNIT_PREFS);
    expect(buoyFc.features).toHaveLength(3); // EMPTY skipped
    expect(buoyFc.features[0]?.properties).toMatchObject({ id: '44025', hasWave: 1, isRough: 1 });
    expect(buoyFc.features[1]?.properties?.label).toBe('5°'); // waterTemp fallback
    expect(buoyFc.features[2]?.properties?.hasWave).toBe(0); // wind fallback

    expect(mod.findNearestBuoy(Number.NaN, -73, b1)).toBeNull();
    expect(mod.findNearestBuoy(40.26, -73.17, b1, 50)?.buoy.id).toBe('44025');
  });
});

describe('lightning GLM + MTG-LI custom protocol, peak extraction & caching', () => {
  beforeEach(() => {
    vi.resetModules();
    glmProtocols.clear();
    glmAddProtocolMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fuses GOES GLM & MTG-LI tiles, extracts flash peaks, caches tiles, renders dark/light halos, and handles canvas fallback & clear', async () => {
    const mod = await import('../src/providers/lightning');
    expect(mod.buildBaricGlmTileUrl('dark', 12345)).toBe('baric-glm://dark/12345/{z}/{x}/{y}');

    mod.registerBaricGlmProtocol();
    mod.registerBaricGlmProtocol(); // idempotent
    expect(glmAddProtocolMock).toHaveBeenCalledTimes(1);
    const handler = getGlmHandler();

    // Invalid URL & out-of-FOV tile (Japan) return EMPTY_PNG_BYTES with zero fetches
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const invalidRes = await handler({ url: 'baric-glm://bad/url' }, new AbortController());
    expect(invalidRes.data.byteLength).toBeGreaterThan(0);
    const oobRes = await handler({ url: 'baric-glm://dark/100/15/0/0' }, new AbortController());
    expect(oobRes.data.byteLength).toBeGreaterThan(0);
    const japanRes = await handler({ url: 'baric-glm://dark/100/4/14/6' }, new AbortController());
    expect(japanRes.data.byteLength).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();

    // Pre-aborted signal throws AbortError
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(handler({ url: 'baric-glm://dark/100/4/5/6' }, preAborted)).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Build synthetic 256x256 source pixels covering ALL 6 RealEarth jet color bands
    const sourcePixels = new Uint8ClampedArray(256 * 256 * 4);
    const setPx = (x: number, y: number, r: number, g: number, b: number, a: number) => {
      const o = (y * 256 + x) * 4;
      sourcePixels[o] = r;
      sourcePixels[o + 1] = g;
      sourcePixels[o + 2] = b;
      sourcePixels[o + 3] = a;
    };
    setPx(10, 10, 10, 10, 180, 255); // dark blue -> blue
    setPx(40, 10, 20, 160, 220, 255); // blue -> cyan
    setPx(80, 10, 30, 200, 100, 255); // cyan -> green
    setPx(120, 10, 180, 220, 20, 255); // green -> yellow
    setPx(160, 10, 245, 50, 10, 255); // yellow -> orange -> red (extreme peak)
    setPx(200, 10, 250, 250, 250, 255); // fallback 0.92
    setPx(220, 10, 255, 0, 0, 10); // a < 20 -> ignored

    let lastEncodedRgba: Uint8ClampedArray | null = null;
    class FakeGlmOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          drawImage: vi.fn<() => void>(),
          getImageData: () => ({ data: sourcePixels }),
          putImageData: (img: FakeImageData) => {
            lastEncodedRgba = img.data;
          },
        };
      }
      convertToBlob() {
        return Promise.resolve(new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])]));
      }
    }

    vi.stubGlobal('ImageData', FakeImageData);
    vi.stubGlobal('OffscreenCanvas', FakeGlmOffscreenCanvas);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn<() => Promise<ImageBitmap>>(() =>
        Promise.resolve({ close: vi.fn<() => void>() } as unknown as ImageBitmap),
      ),
    );

    const flashListener = vi.fn<() => void>();
    const badFlashListener = vi.fn<() => void>(() => {
      throw new Error('subscriber failure');
    });
    const unsubFlash = mod.onGlmFlashesUpdated(flashListener);
    mod.onGlmFlashesUpdated(badFlashListener);

    // Atlantic overlap tile (z=4, x=5, y=6) fetches BOTH GOES-East & EUMETSAT MTG-LI!
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(new Uint8Array(200), { status: 200 })),
    );
    const darkTile = await handler({ url: 'baric-glm://dark/500/4/5/6' }, new AbortController());
    expect(darkTile.data.byteLength).toBe(8);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(flashListener).toHaveBeenCalledTimes(1);
    expect(badFlashListener).toHaveBeenCalledTimes(1);

    // Verify flash peaks extracted & sorted descending by intensity
    const peaks = mod.getCachedGlmFlashes(500);
    expect(peaks.length).toBeGreaterThanOrEqual(4);
    expect(peaks[0].intensity).toBeGreaterThanOrEqual(peaks[1].intensity);
    // Neighbor halo pixel adjacent to extreme flash (161, 10) received warm dark-mode halo alpha
    expect(lastEncodedRgba).not.toBeNull();
    expect(lastEncodedRgba![(10 * 256 + 161) * 4 + 3]).toBeGreaterThan(0);

    // Second request hits tileCache with zero fetches and returns independent ArrayBuffer copy
    const cachedTile = await handler({ url: 'baric-glm://dark/500/4/5/6' }, new AbortController());
    expect(cachedTile.data).not.toBe(darkTile.data);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Light theme + HTMLCanvasElement fallback when OffscreenCanvas is undefined
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: vi.fn<() => void>(),
          getImageData: () => ({ data: sourcePixels }),
          putImageData: (img: FakeImageData) => {
            lastEncodedRgba = img.data;
          },
        }),
        toBlob: (cb: (b: Blob | null) => void) => {
          cb(new Blob([new Uint8Array([1, 2, 3, 4, 5])]));
        },
      }),
    });
    const lightTile = await handler({ url: 'baric-glm://light/500/4/5/6' }, new AbortController());
    expect(lightTile.data.byteLength).toBe(5);
    expect(lastEncodedRgba![(10 * 256 + 161) * 4]).toBe(217); // light-mode halo R=217

    // HTTP 404 -> cached empty tile; HTTP 500 -> uncached empty tile; <120B blob -> cached empty tile
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await handler({ url: 'baric-glm://dark/501/4/8/8' }, new AbortController()); // Africa = MTG-LI only
    const callsAfter404 = fetchMock.mock.calls.length;
    await handler({ url: 'baric-glm://dark/501/4/8/8' }, new AbortController());
    expect(fetchMock.mock.calls.length).toBe(callsAfter404); // 404 was cached!

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await handler({ url: 'baric-glm://dark/502/4/8/8' }, new AbortController());
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(60), { status: 200 })); // <120B tiny blob
    await handler({ url: 'baric-glm://dark/502/4/8/8' }, new AbortController());
    expect(fetchMock.mock.calls.length).toBe(callsAfter404 + 2); // 500 was NOT cached

    // clearBaricGlmCache clears tiles & flashes and notifies remaining listeners
    unsubFlash();
    mod.clearBaricGlmCache();
    expect(mod.getCachedGlmFlashes(500)).toEqual([]);
    expect(flashListener).toHaveBeenCalledTimes(2); // dark + light, NOT after unsub
  });
});

describe('wind provider fetch, stacked shear, caching & Open-Meteo cooldown', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetches 10m, 850hPa & stacked wind grids, caches/deduplicates, and enforces Retry-After cooldowns', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T06:00:00Z'));
    const mod = await import('../src/providers/wind');
    const cooldown = await import('../src/providers/openMeteoCooldown');
    cooldown.clearOpenMeteoCooldowns();

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(makeWindPoints(36)), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(makeWindPoints(36)), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(makeWindPoints(36)), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const vp = { west: -102, south: 32, east: -92, north: 40 };
    // 10m grid with in-flight deduplication
    const [g10a, g10b] = await Promise.all([
      mod.fetchWindGrid(vp, '10m'),
      mod.fetchWindGrid(vp, '10m'),
    ]);
    expect(g10a).toBe(g10b);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(g10a.u10).toBe(g10a.u); // shared array for 10m
    expect(mod.sampleWindAt(g10a, 36, -97, 0)?.speedMs).toBeCloseTo(8, 3); // uses current.wind_speed_10m at h=0

    // Covering cache hit reuses cached grid (within 3x span ratio)
    const covered = await mod.fetchWindGrid({ west: -101, south: 33, east: -93, north: 39 }, '10m');
    expect(covered).toBe(g10a);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 850hPa populates separate u10/v10 alongside primary u/v
    const g850 = await mod.fetchWindGrid(vp, '850hPa');
    expect(g850.u10).not.toBe(g850.u);
    expect(mod.sampleWindAt(g850, 36, -97, 0)?.speedMs).toBeCloseTo(18, 3);
    expect(mod.sampleWind10mAt(g850, 36, -97, 0)?.speedMs).toBeCloseTo(9, 3);

    // Stacked fetches 250hPa upper jet stream into uUpper/vUpper
    const gStacked = await mod.fetchWindGrid(vp, 'stacked');
    expect(gStacked.maxSpeedUpperMs).toBeGreaterThanOrEqual(55);
    expect(mod.sampleUpperWindAt(gStacked, 36, -97, 0)?.speedMs).toBeCloseTo(55, 3);

    // HTTP 429 with numeric Retry-After activates cooldown
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '45' } }),
    );
    const euVp = { west: 0, south: 45, east: 16, north: 56 };
    await expect(mod.fetchWindGrid(euVp, '10m')).rejects.toThrow('Open-Meteo wind grid HTTP 429');
    expect(cooldown.isOpenMeteoCoolingDown('forecast')).toBe(true);

    // During cooldown, uncached viewport throws backoff error without calling fetch
    await expect(mod.fetchWindGrid(euVp, '10m')).rejects.toThrow(
      'Open-Meteo wind grid temporarily backing off',
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Expired exactHit is still returned gracefully during cooldown instead of failing!
    vi.advanceTimersByTime(35 * 60 * 1000); // expire g10a (30m TTL)
    cooldown.recordOpenMeteoThrottle('forecast', 503);
    const staleFallback = await mod.fetchWindGrid(vp, '10m');
    expect(staleFallback).toBe(g10a);

    // Malformed payload throws after cooldown clears
    cooldown.clearOpenMeteoCooldowns();
    vi.advanceTimersByTime(60_000);
    fetchMock.mockResolvedValueOnce(new Response('null', { status: 200 }));
    await expect(mod.fetchWindGrid(euVp, '250hPa')).rejects.toThrow(
      'Malformed Open-Meteo wind grid payload',
    );

    // Sampling & helper edge cases
    const tinyGrid: WindGrid = {
      ...g850,
      u10: undefined,
      v10: undefined,
      pressureHpa: new Float32Array([1012, 1012, 1012, 1012, Number.NaN, 1012, 1012, 1012]),
      cols: 2,
      rows: 2,
      hours: 2,
      u: new Float32Array(4), // undersized for hour 1
      v: new Float32Array(4),
    };
    expect(mod.sampleWind10mAt(tinyGrid, 36, -97, 0)).toBeNull();
    expect(mod.sampleWindAt(tinyGrid, 36, -97, 0.5)).toBeNull(); // undersized uArr
    expect(mod.samplePressureAt(tinyGrid, 36, -97, 0.5)).toBeCloseTo(1012, 3); // falls back to h0 when h1 NaN
    expect(
      mod.computeVectorShearKt(
        { u: Number.NaN, v: 0, speedMs: 0, speedKmh: 0, directionFromDeg: 0 },
        { u: 10, v: 0, speedMs: 10, speedKmh: 36, directionFromDeg: 270 },
      ),
    ).toBe(0);
    expect(mod.formatWindCompass(Number.NaN)).toBe('N');
    expect(mod.formatWindCompass(-45)).toBe('NW');
    expect(mod.formatPressure(1013.25, METRIC_UNIT_PREFS)).toContain('1013');
  });
});

describe('temperature provider fetch, caching, cooldown & label edge cases', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetches & caches temperature/dewpoint grids across quantization tiers, deduplicates, and integrates Open-Meteo cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T06:00:00Z'));
    const mod = await import('../src/providers/temperature');
    const cooldown = await import('../src/providers/openMeteoCooldown');
    cooldown.clearOpenMeteoCooldowns();

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeTempPayload(220, -2)), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    // Narrow metro viewport (span <= 4 -> quant 0.1) + in-flight dedup
    const metroVp = { west: -119, south: 33.5, east: -117, north: 34.8 };
    const [t1, t2] = await Promise.all([
      mod.fetchTemperatureGrid(metroVp),
      mod.fetchTemperatureGrid(metroVp),
    ]);
    expect(t1).toBe(t2);
    expect(t1.hasData).toBe(true);
    expect(t1.minTempC).toBe(-2);
    expect(t1.maxTempC).toBe(13);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Covering cache hit (within 2x zoom ratio) -> zero extra fetch
    const inset = await mod.fetchTemperatureGrid({
      west: -118.8,
      south: 33.6,
      east: -117.2,
      north: 34.7,
    });
    expect(inset).toBe(t1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // HTTP 429 with HTTP-date Retry-After triggers shared cooldown; next call returns empty grid without fetching
    const retryDate = new Date(Date.now() + 30_000).toUTCString();
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': retryDate } }),
    );
    const wideVp = { west: -120, south: 25, east: -80, north: 50 }; // quant 1.0
    await expect(mod.fetchTemperatureGrid(wideVp)).rejects.toThrow(
      'Open-Meteo Temperature HTTP 429',
    );
    const duringCooldown = await mod.fetchTemperatureGrid(wideVp);
    expect(duringCooldown.hasData).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After cooldown clears, HTTP 400 throws without throttling and malformed JSON throws
    vi.advanceTimersByTime(45_000);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 400 }));
    await expect(mod.fetchTemperatureGrid(wideVp)).rejects.toThrow(
      'Open-Meteo Temperature HTTP 400',
    );
    expect(cooldown.isOpenMeteoCoolingDown('forecast')).toBe(false);

    fetchMock.mockResolvedValueOnce(new Response('not-json', { status: 200 }));
    await expect(mod.fetchTemperatureGrid(wideVp)).rejects.toThrow(
      'Malformed Open-Meteo Temperature payload',
    );

    // Global viewport with all-null temperatures sets hasData: false, min/max = 0
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ hourly: { temperature_2m: [null, null] } }), { status: 200 }),
    );
    const emptyGlobal = await mod.fetchTemperatureGrid({
      west: 100,
      south: -60,
      east: 50, // rawSpan <= 0 -> normalizes to [-180, 180]
      north: 60,
    });
    expect(emptyGlobal.west).toBe(-180);
    expect(emptyGlobal.east).toBe(180);
    expect(emptyGlobal.hasData).toBe(false);
    expect(emptyGlobal.minTempC).toBe(0);

    // Sampling & GeoJSON edge cases: border trimming (>4x4), freezing flag, missing dewpoint, antimeridian wrap
    const bigGrid: TemperatureGrid = {
      west: -180,
      south: 30,
      east: -140,
      north: 50,
      cols: 6,
      rows: 6,
      hours: 2,
      tempC: new Float32Array(72).fill(-3), // freezing <= 0
      dewpointC: new Float32Array(72).fill(-5),
      minTempC: -3,
      maxTempC: -3,
      hasData: true,
      fetchedAtMs: Date.now(),
    };
    // 6x6 grid trims outer 1-cell rim -> 4x4 = 16 features
    const tempLabels = mod.buildTempLabelsGeoJson(bigGrid, 0, IMPERIAL_UNIT_PREFS, 'temp');
    expect(tempLabels.features).toHaveLength(16);
    expect(tempLabels.features[0]?.properties?.freezing).toBe(1);

    // Dewpoint never sets freezing=1 even when <= 0°C
    const dpLabels = mod.buildTempLabelsGeoJson(bigGrid, 0, METRIC_UNIT_PREFS, 'dewpoint');
    expect(dpLabels.features).toHaveLength(16);
    expect(dpLabels.features[0]?.properties?.freezing).toBe(0);

    // Antimeridian wraparound sampling (lon = +200 -> adjLon = -160)
    expect(mod.sampleTemperatureAt(bigGrid, 40, 200, 0, 'temp')).toBeCloseTo(-3, 4);
    expect(
      mod.tempGridCoversViewport(bigGrid, { west: 185, south: 32, east: 215, north: 48 }),
    ).toBe(true);

    // Wide >180° antimeridian-crossing grid (west=-190, east=20): lon=+175 wraps to -185 inside grid
    const wideGrid: TemperatureGrid = {
      ...bigGrid,
      west: -190,
      east: 20,
    };
    expect(mod.sampleTemperatureAt(wideGrid, 40, 175, 0, 'temp')).toBeCloseTo(-3, 4);

    // Missing dewpointC returns null / empty FeatureCollection
    const noDpGrid: TemperatureGrid = { ...bigGrid, dewpointC: undefined };
    expect(mod.sampleTemperatureAt(noDpGrid, 40, -160, 0, 'dewpoint')).toBeNull();
    expect(mod.buildTempLabelsGeoJson(noDpGrid, 0, METRIC_UNIT_PREFS, 'dewpoint').features).toEqual(
      [],
    );
    expect(mod.buildTempLabelsGeoJson(null, 0, METRIC_UNIT_PREFS).features).toEqual([]);
  });
});
