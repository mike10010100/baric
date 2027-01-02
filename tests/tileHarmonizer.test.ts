import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRECIP_CLASS_SHIFT,
  PRECIP_ICE,
  PRECIP_MIX,
  PRECIP_RAIN,
  PRECIP_SNOW,
} from '../src/data/palettes';
import type { TileWorkerRequest, TileWorkerResponse } from '../src/providers/tileWorker';
import type { WindGrid } from '../src/types/radar';

type ProtocolHandler = (
  params: { url: string },
  abortController: AbortController,
) => Promise<{ data: ImageBitmap }>;

const registeredProtocols = new Map<string, ProtocolHandler>();
const setMaxParallelImageRequestsMock = vi.fn<(n: number) => void>();
const addProtocolMock = vi.fn<(name: string, fn: ProtocolHandler) => void>((name, fn) => {
  registeredProtocols.set(name, fn);
});

vi.mock('maplibre-gl', () => ({
  addProtocol: addProtocolMock,
  setMaxParallelImageRequests: setMaxParallelImageRequestsMock,
}));

class FakeImageData {
  data: Uint8ClampedArray;
  width: number;
  height: number;

  constructor(
    dataOrWidth: Uint8ClampedArray | number,
    widthOrHeight: number,
    maybeHeight?: number,
  ) {
    if (typeof dataOrWidth === 'number') {
      this.width = dataOrWidth;
      this.height = widthOrHeight;
      this.data = new Uint8ClampedArray(dataOrWidth * widthOrHeight * 4);
    } else {
      this.data = dataOrWidth;
      this.width = widthOrHeight;
      this.height = maybeHeight ?? Math.floor(dataOrWidth.length / (widthOrHeight * 4));
    }
  }
}

interface FakeBitmap extends ImageBitmap {
  readonly source: unknown;
  readonly closed: boolean;
  readonly closeMock: ReturnType<typeof vi.fn<() => void>>;
}

function makeFakeBitmap(source: unknown = 'bitmap', width = 256, height = 256): FakeBitmap {
  let closed = false;
  const closeMock = vi.fn<() => void>(() => {
    closed = true;
  });
  return {
    width,
    height,
    source,
    get closed() {
      return closed;
    },
    closeMock,
    close: closeMock,
  };
}

class FakeOffscreenCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  static onPostMessage: ((worker: FakeWorker, msg: TileWorkerRequest) => void) | null = null;
  static throwOnPostMessage = false;

  readonly posted: TileWorkerRequest[] = [];
  terminated = false;
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(
    public readonly url: URL | string,
    public readonly options?: WorkerOptions,
  ) {
    FakeWorker.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  postMessage(msg: TileWorkerRequest): void {
    if (FakeWorker.throwOnPostMessage) {
      throw new Error('postMessage failed');
    }
    this.posted.push(msg);
    FakeWorker.onPostMessage?.(this, msg);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: unknown): void {
    for (const fn of this.listeners.get('message') ?? []) {
      fn({ data });
    }
  }

  emitError(): void {
    for (const fn of this.listeners.get('error') ?? []) {
      fn(new Event('error'));
    }
  }

  emitMessageError(): void {
    for (const fn of this.listeners.get('messageerror') ?? []) {
      fn(new Event('messageerror'));
    }
  }
}

function latLonToTile(z: number, lat: number, lon: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { x, y };
}

function makePackedField(resPx: number, fillByte: number): Uint8Array {
  const field = new Uint8Array(resPx * resPx);
  field.fill(fillByte);
  return field;
}

function makeTelemetryGrid(fillByte: number): Uint8Array {
  const grid = new Uint8Array(32 * 32);
  grid.fill(fillByte);
  return grid;
}

function getBaricTileHandler(): ProtocolHandler {
  const handler = registeredProtocols.get('baric-tile');
  if (!handler) throw new Error('baric-tile protocol was not registered');
  return handler;
}

function flushMicrotasks(count = 6): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < count; i++) {
    chain = chain.then(() => undefined);
  }
  return chain;
}

function jmaTileUrl(z: number, x: number, y: number, tag: string): string {
  return `baric-tile://japan-jma/atmospheric/256/w1/${tag}/now/${z}/${x}/${y}`;
}

function makeStormBlob(cx: number, cy: number): Uint8Array {
  const f = new Uint8Array(256 * 256);
  for (let py = cy - 18; py <= cy + 18; py++) {
    for (let px = cx - 18; px <= cx + 18; px++) {
      f[py * 256 + px] = (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 38;
    }
  }
  return f;
}

function runSequential<T>(items: T[], step: (item: T) => Promise<unknown>): Promise<unknown> {
  return items.reduce<Promise<unknown>>(
    (chain, item) => chain.then(() => step(item)),
    Promise.resolve(),
  );
}

describe('tileHarmonizer', () => {
  beforeEach(() => {
    vi.resetModules();
    registeredProtocols.clear();
    addProtocolMock.mockClear();
    setMaxParallelImageRequestsMock.mockClear();
    FakeWorker.instances = [];
    FakeWorker.onPostMessage = null;
    FakeWorker.throwOnPostMessage = false;

    vi.stubGlobal('ImageData', FakeImageData);
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn<(src: unknown) => Promise<ImageBitmap>>((src) => {
        const w = src instanceof FakeImageData ? src.width : 256;
        const h = src instanceof FakeImageData ? src.height : 256;
        return Promise.resolve(makeFakeBitmap(src, w, h));
      }),
    );
    vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds deterministic cache keys and URI-encoded baric-tile URLs, and registers the protocol idempotently', async () => {
    const mod = await import('../src/providers/tileHarmonizer');

    expect(mod.buildFieldCacheKey('unified', 512, '', '', 5, 8, 12)).toBe(
      'unified/w1/512/live/now/5/8/12',
    );
    expect(
      mod.buildFieldCacheKey('us-iem', 256, '2026-12-27T00:00:00Z', '-m10m', 6, 15, 22, false),
    ).toBe('us-iem/w0/256/2026-12-27T00:00:00Z/-m10m/6/15/22');
    expect(mod.buildFieldCacheKey('unified', 512, '', '', 9, 92, 198, true, false)).toBe(
      'unified/w1h0/512/live/now/9/92/198',
    );
    expect(mod.buildFieldCacheKey('unified', 512, '', '', 9, 92, 198, false, false)).toBe(
      'unified/w0h0/512/live/now/9/92/198',
    );

    expect(mod.buildBaricTileUrl('unified', 'atmospheric', '', '')).toBe(
      'baric-tile://unified/atmospheric/512/w1/live/now/{z}/{x}/{y}',
    );
    expect(mod.buildBaricTileUrl('unified', 'atmospheric', '', '', 512, true, false)).toBe(
      'baric-tile://unified/atmospheric/512/w1h0/live/now/{z}/{x}/{y}',
    );
    expect(
      mod.buildBaricTileUrl(
        'unified',
        'nws',
        'nowcast:1.5|live|2026-12-27T00:00:00Z|720',
        '-m05m',
        256,
        false,
      ),
    ).toBe(
      'baric-tile://unified/nws/256/w0/nowcast%3A1.5%7Clive%7C2026-12-27T00%3A00%3A00Z%7C720/-m05m/{z}/{x}/{y}',
    );

    mod.registerBaricTileProtocol();
    mod.registerBaricTileProtocol();
    expect(setMaxParallelImageRequestsMock).toHaveBeenCalledTimes(1);
    expect(setMaxParallelImageRequestsMock).toHaveBeenCalledWith(16);
    expect(addProtocolMock).toHaveBeenCalledTimes(1);
    expect(addProtocolMock.mock.calls[0]?.[0]).toBe('baric-tile');
  });

  it('returns empty 1x1 bitmaps for malformed or out-of-range baric-tile URLs and handles invalid URI escapes', async () => {
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    const badUrls = [
      'baric-tile://too/short',
      'baric-tile://unified/atmospheric/256/w1/live/now/15/0/0', // z > 14
      'baric-tile://unified/atmospheric/256/w1/live/now/-1/0/0', // z < 0
      'baric-tile://unified/atmospheric/256/w1/live/now/4/16/0', // x >= 2^z
      'baric-tile://unified/atmospheric/256/w1/live/now/4/0/16', // y >= 2^z
      'baric-tile://unified/atmospheric/256/w1/live/now/abc/0/0', // non-integer z
    ];

    const badResults = await Promise.all(
      badUrls.map((url) => handler({ url }, new AbortController())),
    );
    for (const res of badResults) {
      expect(res.data.width).toBe(1);
      expect(res.data.height).toBe(1);
    }
    expect(FakeWorker.instances).toHaveLength(0);

    // Invalid URI percent sequence in timeIso falls back safely via safeDecodeComponent
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: true,
            cacheable: true,
          } satisfies TileWorkerResponse);
        });
      }
    };
    const { x, y } = latLonToTile(5, 39.0, -96.0);
    const badPctRes = await handler(
      { url: `baric-tile://us-noaa/atmospheric/0/w1/%E0%A4%A/now/5/${x}/${y}` },
      new AbortController(),
    );
    expect(badPctRes.data.width).toBe(1);
    expect(FakeWorker.instances.length).toBeGreaterThanOrEqual(2);
    // resPx=0 in URL defaults to 512 and clamps into [128, 512]
    expect(mod.getCachedTileField('us-noaa', 512, '%E0%A4%A', '', 5, x, y, true)?.empty).toBe(true);
  });

  it('dispatches worker render jobs round-robin, caches fields & telemetry, notifies listeners, and recolors cached fields across palettes', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 }); // clamps to 4 workers
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    const goodListener = vi.fn<() => void>();
    const badListener = vi.fn<() => void>(() => {
      throw new Error('listener failure');
    });
    const unsubGood = mod.onTileFieldCached(goodListener);
    mod.onTileFieldCached(badListener);

    const v0 = mod.getFieldCacheVersion();

    // Build a 128x128 packed field exercising rain, snow, mix, ice, and clear/zero-intensity pixels
    const resPx = 128;
    const packed = new Uint8Array(resPx * resPx);
    packed[0] = (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 34; // ~40 dBZ rain
    packed[1] = (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 25; // snow
    packed[2] = (PRECIP_MIX << PRECIP_CLASS_SHIFT) | 30; // mix
    packed[3] = (PRECIP_ICE << PRECIP_CLASS_SHIFT) | 40; // ice
    packed[4] = PRECIP_SNOW << PRECIP_CLASS_SHIFT; // level === 0 -> skipped
    packed[5] = 0; // clear sky -> skipped
    const telemetry = makeTelemetryGrid((PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 30);

    const renderedBitmaps: FakeBitmap[] = [];
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        const bmp = makeFakeBitmap(`worker-${msg.id}`, msg.resPx, msg.resPx);
        renderedBitmaps.push(bmp);
        queueMicrotask(() => {
          // Non-object message is ignored safely before real response
          w.emitMessage(null);
          w.emitMessage({ invalid: true });
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: bmp,
            packedField: packed,
            telemetry,
          } satisfies TileWorkerResponse);
        });
      }
    };

    const kansas = latLonToTile(5, 39.0, -96.0);
    const urlAtm = `baric-tile://unified/atmospheric/${resPx}/w1/live/now/5/${kansas.x}/${kansas.y}`;
    const first = await handler({ url: urlAtm }, new AbortController());

    expect(FakeWorker.instances).toHaveLength(4);
    expect(first.data).toBe(renderedBitmaps[0]);
    expect(mod.getFieldCacheVersion()).toBe(v0 + 1);
    expect(goodListener).toHaveBeenCalledTimes(1);
    expect(badListener).toHaveBeenCalledTimes(1);

    // Switching palette hits RAM cache with ZERO worker dispatch and runs recolorCachedField
    const workerPostsBefore = FakeWorker.instances.reduce((n, w) => n + w.posted.length, 0);
    const urlNws = `baric-tile://unified/nws/${resPx}/w1/live/now/5/${kansas.x}/${kansas.y}`;
    const recolored = await handler({ url: urlNws }, new AbortController());
    const workerPostsAfter = FakeWorker.instances.reduce((n, w) => n + w.posted.length, 0);

    expect(workerPostsAfter).toBe(workerPostsBefore);
    const recoloredBmp = recolored.data as unknown as FakeBitmap;
    expect(recoloredBmp.source).toBeInstanceOf(FakeImageData);
    const rgba = (recoloredBmp.source as FakeImageData).data;
    // Pixels 0..3 have alpha > 0, pixels 4..5 remain transparent
    expect(rgba[3]).toBeGreaterThan(0);
    expect(rgba[1 * 4 + 3]).toBeGreaterThan(0);
    expect(rgba[2 * 4 + 3]).toBeGreaterThan(0);
    expect(rgba[3 * 4 + 3]).toBeGreaterThan(0);
    expect(rgba[4 * 4 + 3]).toBe(0);
    expect(rgba[5 * 4 + 3]).toBe(0);

    // Round-robin dispatch across 4 workers on distinct tiles
    const t2 = latLonToTile(5, 35.0, -97.0);
    const t3 = latLonToTile(5, 42.0, -88.0);
    const t4 = latLonToTile(5, 33.0, -84.0);
    await Promise.all([
      handler(
        { url: `baric-tile://us-noaa/atmospheric/256/w1/live/now/5/${t2.x}/${t2.y}` },
        new AbortController(),
      ),
      handler(
        { url: `baric-tile://us-noaa/atmospheric/256/w1/live/now/5/${t3.x}/${t3.y}` },
        new AbortController(),
      ),
      handler(
        { url: `baric-tile://us-noaa/atmospheric/256/w1/live/now/5/${t4.x}/${t4.y}` },
        new AbortController(),
      ),
    ]);
    expect(FakeWorker.instances.every((w) => w.posted.length === 1)).toBe(true);

    // Unsubscribing stops notifications
    unsubGood();
    mod.clearBaricTileCache();
    expect(goodListener).toHaveBeenCalledTimes(4); // 1 initial + 3 tiles, NOT clearBaricTileCache
    expect(
      mod.getCachedTileField('unified', resPx, '', '', 5, kansas.x, kansas.y, true),
    ).toBeUndefined();
  });

  it('handles empty cacheable vs non-cacheable worker tiles, passthrough tiles, and stale generation discard on clear', async () => {
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    let callCount = 0;
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type !== 'render') return;
      callCount++;
      if (callCount === 1) {
        // Non-cacheable empty response -> should NOT populate fieldCache
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: true,
            cacheable: false,
          } satisfies TileWorkerResponse);
        });
      } else if (callCount === 2) {
        // Cacheable empty response -> SHOULD populate fieldCache
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: true,
            cacheable: true,
          } satisfies TileWorkerResponse);
        });
      } else if (callCount === 3) {
        // Passthrough response (no packedField)
        const bmp = makeFakeBitmap('passthrough-ptype', 256, 256);
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: bmp,
          } satisfies TileWorkerResponse);
        });
      }
    };

    const kansas = latLonToTile(5, 39.0, -96.0);
    const url = `baric-tile://us-noaa/atmospheric/256/w1/live/now/5/${kansas.x}/${kansas.y}`;

    const r1 = await handler({ url }, new AbortController());
    expect(r1.data.width).toBe(1);
    expect(mod.getCachedTileField('us-noaa', 256, '', '', 5, kansas.x, kansas.y)).toBeUndefined();

    const r2 = await handler({ url }, new AbortController());
    expect(r2.data.width).toBe(1);
    expect(mod.getCachedTileField('us-noaa', 256, '', '', 5, kansas.x, kansas.y)?.empty).toBe(true);

    // 3rd request hits cached empty entry with zero worker calls
    const r3 = await handler({ url }, new AbortController());
    expect(r3.data.width).toBe(1);
    expect(callCount).toBe(2);

    // Passthrough us-ptype tile returns direct bitmap and does NOT write fieldCache
    const ptypeUrl = `baric-tile://us-ptype/atmospheric/256/w1/live/now/5/${kansas.x}/${kansas.y}`;
    const pt = await handler({ url: ptypeUrl }, new AbortController());
    expect((pt.data as unknown as FakeBitmap).source).toBe('passthrough-ptype');
    expect(mod.getCachedTileField('us-ptype', 256, '', '', 5, kansas.x, kansas.y)).toBeUndefined();

    // Clearing cache while a fetch is in flight prevents stale result from entering cache
    let releaseStale!: () => void;
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        releaseStale = () => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: makeFakeBitmap('stale'),
            packedField: makePackedField(256, 20),
            telemetry: makeTelemetryGrid(20),
          } satisfies TileWorkerResponse);
        };
      }
    };
    const stalePromise = handler(
      {
        url: `baric-tile://us-noaa/atmospheric/256/w1/2026-12-27T01:00:00Z/now/5/${kansas.x}/${kansas.y}`,
      },
      new AbortController(),
    );
    await flushMicrotasks();
    mod.clearBaricTileCache();
    releaseStale();
    const staleRes = await stalePromise;
    expect((staleRes.data as unknown as FakeBitmap).source).toBe('stale');
    expect(
      mod.getCachedTileField('us-noaa', 256, '2026-12-27T01:00:00Z', '', 5, kansas.x, kansas.y),
    ).toBeUndefined();
  });

  it('evicts oldest entries past the 1000-tile LRU cap while preserving recently touched tiles', async () => {
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    // Use japan-jma outside Japan (tasks.length === 0) so tiles cache immediately as verified-empty with zero worker overhead
    await handler({ url: jmaTileUrl(10, 0, 0, 'first') }, new AbortController());
    await handler({ url: jmaTileUrl(10, 0, 1, 'second') }, new AbortController());

    const fillUrls = Array.from({ length: 998 }, (_, idx) => {
      const i = idx + 2;
      return jmaTileUrl(10, i % 100, Math.floor(i / 100), 'fill');
    });
    await runSequential(fillUrls, (url) => handler({ url }, new AbortController()));

    // Touch 'first' so it moves to most-recently-used; 'second' is now oldest
    expect(mod.getCachedTileField('japan-jma', 256, 'first', '', 10, 0, 0)).toBeDefined();

    // Insert 3 more tiles -> 'second' and first 2 'fill' tiles evicted, 'first' survives!
    const overflowUrls = [0, 1, 2].map((extra) => jmaTileUrl(10, 500 + extra, 0, 'overflow'));
    await runSequential(overflowUrls, (url) => handler({ url }, new AbortController()));

    expect(mod.getCachedTileField('japan-jma', 256, 'first', '', 10, 0, 0)).toBeDefined();
    expect(mod.getCachedTileField('japan-jma', 256, 'second', '', 10, 0, 1)).toBeUndefined();
    expect(mod.getCachedTileField('japan-jma', 256, 'overflow', '', 10, 502, 0)).toBeDefined();
  });

  it('tracks multi-zoom frame presence, Canada companion merging, and 3x3 neighbor rings with knownMask', async () => {
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    const populated = makePackedField(256, (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 30);
    const canadaPacked = makePackedField(256, (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 28);

    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type !== 'render') return;
      const isCanada = msg.tasks.some((t) => t.agency === 'ECCC');
      const isEmpty512 = msg.resPx === 512;
      queueMicrotask(() => {
        if (isEmpty512) {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: true,
            cacheable: true,
          } satisfies TileWorkerResponse);
        } else {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: makeFakeBitmap('tile'),
            packedField: isCanada ? canadaPacked : populated,
          } satisfies TileWorkerResponse);
        }
      });
    };

    // Seed a tile (z=5) in unified 512 (empty), unified 256 (echo), and a Canada tile (empty in unified 512, echo in canada-eccc 256)
    const us = latLonToTile(5, 39.0, -96.0);
    const ca = latLonToTile(5, 53.5, -113.5); // Edmonton, Canada
    const borderEmpty = latLonToTile(5, 45.0, -100.0);

    await handler(
      { url: `baric-tile://unified/atmospheric/512/w1/live/now/5/${us.x}/${us.y}` },
      new AbortController(),
    );
    await handler(
      { url: `baric-tile://unified/atmospheric/256/w1/live/now/5/${us.x}/${us.y}` },
      new AbortController(),
    );
    await handler(
      {
        url: `baric-tile://unified/atmospheric/512/w1/live/now/5/${borderEmpty.x}/${borderEmpty.y}`,
      },
      new AbortController(),
    );
    await handler(
      { url: `baric-tile://unified/atmospheric/512/w1/live/now/5/${ca.x}/${ca.y}` },
      new AbortController(),
    );
    await handler(
      { url: `baric-tile://canada-eccc/atmospheric/256/w1/live/now/5/${ca.x}/${ca.y}` },
      new AbortController(),
    );

    const presenceNoCa = mod.getCachedTilePresenceForFrame('unified', '', '', true, false);
    const usEntry = presenceNoCa.find((t) => t.x === us.x && t.y === us.y);
    const emptyEntry = presenceNoCa.find((t) => t.x === borderEmpty.x && t.y === borderEmpty.y);
    const caEntryNoCa = presenceNoCa.find((t) => t.x === ca.x && t.y === ca.y);
    // us was empty at 512 then populated at 256 -> merged to empty: false
    expect(usEntry?.empty).toBe(false);
    expect(emptyEntry?.empty).toBe(true);
    expect(caEntryNoCa?.empty).toBe(true);

    // With includeCanada=true on unified, ca upgrades to empty: false!
    const presenceWithCa = mod.getCachedTilePresenceForFrame('unified', '', '', true, true);
    expect(presenceWithCa.find((t) => t.x === ca.x && t.y === ca.y)?.empty).toBe(false);

    const coordsWithCa = mod.getCachedTileCoordsForFrame('unified', '', '', true, true);
    expect(coordsWithCa).toHaveLength(2);

    // Non-unified mode ignores includeCanada
    const nonUnified = mod.getCachedTilePresenceForFrame('us-noaa', '', '', true, true);
    expect(nonUnified).toEqual([]);

    // Neighbor ring at world corner (z=1, x=0, y=0): top row & left col are OOB -> knownMask bits set!
    await handler(
      { url: 'baric-tile://japan-jma/atmospheric/256/w1/live/now/1/0/0' }, // cached empty
      new AbortController(),
    );
    const corner = mod.getNeighborTileFieldsWithKnown('japan-jma', 256, '', '', 1, 0, 0, true);
    // Out-of-bounds indices: 0,1,2 (dy=-1), 3,6 (dx=-1); cached center: 4 -> known bits: 0,1,2,3,4,6
    // In-bounds uncached indices: 5 (1,0), 7 (0,1), 8 (1,1) -> bits 5,7,8 are 0
    const expectedMask = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 6);
    expect(corner.knownMask).toBe(expectedMask);
    expect(corner.ring.every((v) => v === undefined)).toBe(true);

    // Neighbor ring centered on populated tile returns its packedField at index 4
    const centerRing = mod.getNeighborTileFields('unified', 256, '', '', 5, us.x, us.y, true);
    expect(centerRing[4]).toBe(populated);
    expect(centerRing[0]).toBeUndefined();
  });

  it('decodes packed dBZ and precipitation types via sampleCompositeAt and sampleLiveFieldFineAt', async () => {
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    const lat = 39.0;
    const lon = -96.0;
    const z = 5;
    const { x, y } = latLonToTile(z, lat, lon);

    // Helper to seed a tile with specific packed byte
    let nextPacked = new Uint8Array(256 * 256);
    let nextTelemetry = new Uint8Array(32 * 32);
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type !== 'render') return;
      const p = nextPacked;
      const t = nextTelemetry;
      queueMicrotask(() => {
        w.emitMessage({
          type: 'done',
          id: msg.id,
          empty: false,
          bitmap: makeFakeBitmap('sample'),
          packedField: p,
          telemetry: t,
        } satisfies TileWorkerResponse);
      });
    };

    // Uncached coordinate returns covered: false and sampleCompositeAt null
    expect(mod.sampleLiveFieldFineAt(lat, lon, z)).toEqual({
      covered: false,
      dbz: 0,
      precipType: 'rain',
    });
    expect(mod.sampleCompositeAt(lat, lon, z, '')).toBeNull();
    // Invalid coords safely return uncovered / null
    expect(mod.sampleLiveFieldFineAt(Number.NaN, lon, z).covered).toBe(false);
    expect(mod.sampleLiveFieldFineAt(84.5, lon, z).covered).toBe(false);
    expect(mod.sampleCompositeAt(86, lon, z, '')).toBeNull();
    expect(mod.sampleCompositeAt(lat, Number.POSITIVE_INFINITY, z, '')).toBeNull();

    // Seed Rain (class 0, level 42 -> Math.round(42/63 * 75) = 50 dBZ) in unified
    const rainByte = (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 42;
    nextPacked = makePackedField(256, rainByte);
    nextTelemetry = makeTelemetryGrid(rainByte);
    await handler(
      { url: `baric-tile://unified/atmospheric/256/w1/live/now/${z}/${x}/${y}` },
      new AbortController(),
    );

    expect(mod.sampleLiveFieldFineAt(lat, lon, z, true)).toEqual({
      covered: true,
      dbz: 50,
      precipType: 'rain',
    });
    expect(mod.sampleCompositeAt(lat, lon, z, '', true)).toEqual({
      dbz: 50,
      precipType: 'rain',
    });
    // Longitude wraparound (+360°) hits the exact same tile
    expect(mod.sampleCompositeAt(lat, lon + 360, z, '', true)).toEqual({
      dbz: 50,
      precipType: 'rain',
    });
    // Different winterPrecip flag misses
    expect(mod.sampleCompositeAt(lat, lon, z, '', false)).toBeNull();

    // Seed Snow (class 1), Mix (class 2), Ice (class 3) at distinct historical timestamps
    const classes: Array<[number, 'snow' | 'mix' | 'ice', string]> = [
      [PRECIP_SNOW, 'snow', '2026-12-27T01:00:00Z'],
      [PRECIP_MIX, 'mix', '2026-12-27T02:00:00Z'],
      [PRECIP_ICE, 'ice', '2026-12-27T03:00:00Z'],
    ];
    await runSequential(classes, async ([cls, _expectedType, iso]) => {
      const byte = (cls << PRECIP_CLASS_SHIFT) | 21; // 21/63 * 75 = 25 dBZ
      nextPacked = makePackedField(256, byte);
      nextTelemetry = makeTelemetryGrid(byte);
      await handler(
        {
          url: `baric-tile://us-noaa/atmospheric/256/w1/${encodeURIComponent(iso)}/now/${z}/${x}/${y}`,
        },
        new AbortController(),
      );
    });
    for (const [, expectedType, iso] of classes) {
      expect(mod.sampleCompositeAt(lat, lon, z, iso, true)).toEqual({
        dbz: 25,
        precipType: expectedType,
      });
    }

    // Trace intensity (level 1 -> 1/63 = 0.0158 <= 0.02) returns null from sampleCompositeAt
    const traceByte = (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 1;
    nextPacked = makePackedField(256, traceByte);
    nextTelemetry = makeTelemetryGrid(traceByte);
    await handler(
      {
        url: `baric-tile://us-noaa/atmospheric/256/w1/${encodeURIComponent('2026-12-27T04:00:00Z')}/now/${z}/${x}/${y}`,
      },
      new AbortController(),
    );
    expect(mod.sampleCompositeAt(lat, lon, z, '2026-12-27T04:00:00Z', true)).toBeNull();

    // Verified-empty cached tile returns { covered: true, dbz: 0 } (distinguished from uncached!)
    mod.clearBaricTileCache();
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: true,
            cacheable: true,
          } satisfies TileWorkerResponse);
        });
      }
    };
    await handler(
      { url: `baric-tile://unified/atmospheric/256/w1/live/now/${z}/${x}/${y}` },
      new AbortController(),
    );
    expect(mod.sampleLiveFieldFineAt(lat, lon, z, true)).toEqual({
      covered: true,
      dbz: 0,
      precipType: 'rain',
    });

    // Coarse fallback path: seed z=1 telemetry (outside sampleLiveFieldFineAt zCandidates [2..8])
    mod.clearBaricTileCache();
    const z1 = latLonToTile(1, lat, lon);
    const iceByte = (PRECIP_ICE << PRECIP_CLASS_SHIFT) | 34; // ~40 dBZ
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: makeFakeBitmap('z1'),
            packedField: makePackedField(256, iceByte),
            telemetry: makeTelemetryGrid(iceByte),
          } satisfies TileWorkerResponse);
        });
      }
    };
    await handler(
      { url: `baric-tile://us-noaa/atmospheric/256/w1/live/now/1/${z1.x}/${z1.y}` },
      new AbortController(),
    );
    expect(mod.sampleLiveFieldFineAt(lat, lon, 1, true)).toEqual({
      covered: true,
      dbz: Math.round((34 / 63) * 75),
      precipType: 'ice',
    });
  });

  it('deduplicates concurrent requests, isolates single-owner bitmaps, and handles partial & full aborts cleanly', async () => {
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    const kansas = latLonToTile(5, 39.0, -96.0);
    const packed = makePackedField(256, (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 35);
    let pendingReply!: () => void;
    let workerDispatchCount = 0;
    const directBitmap = makeFakeBitmap('initiator-bmp', 256, 256);

    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        workerDispatchCount++;
        pendingReply = () => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: directBitmap,
            packedField: packed,
            telemetry: makeTelemetryGrid(35),
          } satisfies TileWorkerResponse);
        };
      }
    };

    // Case 1: Two concurrent callers (different palettes, same field key) -> 1 worker dispatch, 2 independent bitmaps
    const p1 = handler(
      { url: `baric-tile://unified/atmospheric/256/w1/live/now/5/${kansas.x}/${kansas.y}` },
      new AbortController(),
    );
    const p2 = handler(
      { url: `baric-tile://unified/nws/256/w1/live/now/5/${kansas.x}/${kansas.y}` },
      new AbortController(),
    );
    await flushMicrotasks();
    expect(workerDispatchCount).toBe(1);

    pendingReply();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.data).toBe(directBitmap);
    expect(r2.data).not.toBe(directBitmap); // Never shares single-owner ImageBitmap!
    expect(directBitmap.closed).toBe(false);

    // Case 2: Initiator aborts while second waiter remains -> shared request completes, initiator's directBitmap is closed!
    mod.clearBaricTileCache();
    const bmp2 = makeFakeBitmap('aborted-initiator-bmp', 256, 256);
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        pendingReply = () => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: bmp2,
            packedField: packed,
          } satisfies TileWorkerResponse);
        };
      }
    };
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = handler(
      { url: `baric-tile://unified/atmospheric/256/w1/live/now/5/${kansas.x}/${kansas.y}` },
      ctrlA,
    );
    const pB = handler(
      { url: `baric-tile://unified/nws/256/w1/live/now/5/${kansas.x}/${kansas.y}` },
      ctrlB,
    );
    await flushMicrotasks();

    ctrlA.abort();
    await expect(pA).rejects.toMatchObject({ name: 'AbortError' });
    // Worker must NOT have received an abort message while waiter B is still active
    expect(FakeWorker.instances.some((w) => w.posted.some((m) => m.type === 'abort'))).toBe(false);

    pendingReply();
    const resB = await pB;
    expect(bmp2.closed).toBe(true); // Orphaned directBitmap closed cleanly
    expect(resB.data).not.toBe(bmp2);
    expect(resB.data.width).toBe(256);

    // Case 3: All waiters abort -> worker receives { type: 'abort', id } and orphaned late bitmap is closed!
    mod.clearBaricTileCache();
    let capturedWorker!: FakeWorker;
    let capturedId = 0;
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        capturedWorker = w;
        capturedId = msg.id;
      }
    };
    const ctrlAll = new AbortController();
    const pAll = handler(
      { url: `baric-tile://unified/atmospheric/256/w1/live/now/5/${kansas.x}/${kansas.y}` },
      ctrlAll,
    );
    await flushMicrotasks();
    ctrlAll.abort();
    await expect(pAll).rejects.toMatchObject({ name: 'AbortError' });
    expect(capturedWorker.posted).toContainEqual({ type: 'abort', id: capturedId });

    // Late orphaned worker response closes its ImageBitmap instead of leaking GPU memory
    const orphanBmp = makeFakeBitmap('orphan');
    capturedWorker.emitMessage({
      type: 'done',
      id: capturedId,
      empty: false,
      bitmap: orphanBmp,
    } satisfies TileWorkerResponse);
    expect(orphanBmp.closed).toBe(true);

    // Case 4: Pre-aborted signal rejects immediately without posting to worker
    const preAborted = new AbortController();
    preAborted.abort();
    const postsBefore = FakeWorker.instances.reduce((n, w) => n + w.posted.length, 0);
    await expect(
      handler(
        { url: `baric-tile://unified/atmospheric/256/w1/live/now/5/${kansas.x}/${kansas.y}` },
        preAborted,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(FakeWorker.instances.reduce((n, w) => n + w.posted.length, 0)).toBe(postsBefore);
  });

  it('handles worker aborted/error/postMessage-throw responses and network job timeouts', async () => {
    vi.useFakeTimers();
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();
    const kansas = latLonToTile(5, 39.0, -96.0);
    const url = `baric-tile://us-noaa/atmospheric/256/w1/live/now/5/${kansas.x}/${kansas.y}`;

    // Worker replies 'aborted' -> propagates AbortError
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        queueMicrotask(() => {
          w.emitMessage({ type: 'aborted', id: msg.id } satisfies TileWorkerResponse);
        });
      }
    };
    await expect(handler({ url }, new AbortController())).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Worker replies 'error' -> render catches and returns empty 1x1 bitmap; echo-tops propagates error
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render' || msg.type === 'echo-tops') {
        queueMicrotask(() => {
          w.emitMessage({
            type: 'error',
            id: msg.id,
            message: 'decode boom',
          } satisfies TileWorkerResponse);
        });
      }
    };
    const errRender = await handler({ url }, new AbortController());
    expect(errRender.data.width).toBe(1);
    await expect(mod.runEchoTopsWorkerJob(['https://example.com/e.png'], 256)).rejects.toThrow(
      'decode boom',
    );

    // Synchronous postMessage throw rejects cleanly and cleans up timer
    FakeWorker.throwOnPostMessage = true;
    await expect(mod.runEchoTopsWorkerJob(['https://example.com/e.png'], 256)).rejects.toThrow(
      'postMessage failed',
    );
    FakeWorker.throwOnPostMessage = false;

    // Network job timeout (25,000ms) aborts worker and rejects with TimeoutError
    let timedWorker!: FakeWorker;
    let timedId = 0;
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'echo-tops') {
        timedWorker = w;
        timedId = msg.id;
      }
    };
    const timeoutPromise = mod.runEchoTopsWorkerJob(['https://example.com/slow.png'], 256).then(
      () => null,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(25_001);
    expect(await timeoutPromise).toMatchObject({ name: 'TimeoutError' });
    expect(timedWorker.posted).toContainEqual({ type: 'abort', id: timedId });
  });

  it('recovers from worker error/messageerror crashes via respawns and falls back to main thread when pool is exhausted', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 2 }); // pool size = 2
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    // Test 1: Worker error & messageerror terminate faulted worker and reject pending jobs, then respawn
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'echo-tops') {
        queueMicrotask(() => {
          if (w === FakeWorker.instances[0]) {
            w.emitError();
          } else {
            w.emitMessageError();
          }
        });
      }
    };

    // Crash worker 0 (error) and worker 1 (messageerror)
    await expect(mod.runEchoTopsWorkerJob(['https://example.com/1.png'], 256)).rejects.toThrow(
      'Tile worker crashed',
    );
    expect(FakeWorker.instances[0]?.terminated).toBe(true);

    // Worker 0 was crashed; next job picks worker 1 (round-robin)
    await expect(mod.runEchoTopsWorkerJob(['https://example.com/2.png'], 256)).rejects.toThrow(
      'Tile worker message deserialization failed',
    );
    expect(FakeWorker.instances[1]?.terminated).toBe(true);

    // Next job respawns worker 0 (3rd instance created!) and succeeds!
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'echo-tops') {
        queueMicrotask(() => {
          w.emitMessage({
            type: 'echo-tops-done',
            id: msg.id,
            empty: false,
            cacheable: true,
            heightField: new Uint8Array([120]),
          } satisfies TileWorkerResponse);
        });
      }
    };
    const recovered = await mod.runEchoTopsWorkerJob(['https://example.com/3.png'], 256);
    expect(FakeWorker.instances).toHaveLength(3);
    expect(recovered).toMatchObject({ type: 'echo-tops-done', empty: false });

    // Exhaust all remaining respawns on both slots (4 total crashes per slot -> crashCounts > MAX_WORKER_RESPAWNS=3)
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'echo-tops') {
        queueMicrotask(() => {
          w.emitError();
        });
      }
    };
    const crashErrors: unknown[] = [];
    await runSequential([0, 1, 2, 3, 4, 5], async (i) => {
      const err = await mod.runEchoTopsWorkerJob([`https://example.com/crash-${i}.png`], 256).then(
        () => null,
        (e: unknown) => e,
      );
      crashErrors.push(err);
    });
    expect(crashErrors).toHaveLength(6);
    for (const err of crashErrors) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('Tile worker crashed');
    }

    // Pool is now permanently exhausted: runEchoTopsWorkerJob returns null and tile renders fall back to main thread!
    expect(await mod.runEchoTopsWorkerJob(['https://example.com/none.png'], 256)).toBeNull();

    // Stub fetch & canvas to verify main-thread fallback actually renders a tile
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(new Uint8Array(120), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const clearRect = vi.fn<(x: number, y: number, w: number, h: number) => void>();
    const drawImage = vi.fn<(...args: unknown[]) => void>();
    const makeCanvas = () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        imageSmoothingEnabled: true,
        drawImage,
        clearRect,
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          const data = new Uint8ClampedArray(w * h * 4);
          // Bright red NOAA reflectivity pixel (#ff0000 -> high dBZ in opengeo-bref)
          for (let i = 0; i < w * h; i++) {
            data[i * 4] = 255;
            data[i * 4 + 1] = 0;
            data[i * 4 + 2] = 0;
            data[i * 4 + 3] = 255;
          }
          return { data };
        },
      }),
    });
    vi.stubGlobal('document', { createElement: vi.fn<() => unknown>(makeCanvas) });

    const kansas = latLonToTile(5, 39.0, -96.0);
    const fallbackTile = await handler(
      { url: `baric-tile://us-noaa/atmospheric/128/w1/live/now/5/${kansas.x}/${kansas.y}` },
      new AbortController(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(fallbackTile.data.width).toBe(128);
    expect(mod.getCachedTileField('us-noaa', 128, '', '', 5, kansas.x, kansas.y)?.empty).toBe(
      false,
    );
  });

  it('exercises main-thread fallback sourceCrop, feathered excludeMasks, passthrough, and manifest bootstrapping', async () => {
    // Force main-thread mode by removing OffscreenCanvas
    vi.stubGlobal('OffscreenCanvas', undefined);
    const mod = await import('../src/providers/tileHarmonizer');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    const drawImage = vi.fn<(...args: unknown[]) => void>();
    vi.stubGlobal('document', {
      createElement: vi.fn<() => unknown>(() => ({
        width: 0,
        height: 0,
        getContext: () => ({
          imageSmoothingEnabled: true,
          drawImage,
          getImageData: (_x: number, _y: number, w: number, h: number) => {
            const data = new Uint8ClampedArray(w * h * 4);
            // Fill entire tile with vivid green that decodes to non-zero intensity in NOAA ERR / RainViewer
            for (let i = 0; i < data.length; i += 4) {
              data[i] = 0;
              data[i + 1] = 255;
              data[i + 2] = 0;
              data[i + 3] = 255;
            }
            return { data };
          },
        }),
      })),
    });

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes('weather-maps.json')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              host: 'https://tilecache.rainviewer.com',
              radar: { past: [{ time: 1700000000, path: '/v2/radar/1700000000' }] },
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes('api/times')) {
        return Promise.resolve(
          new Response(JSON.stringify({ 'NOAA-ERR': ['20261229.043000', '20261229.044000'] }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(new Response(new Uint8Array(150), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Overzoomed z=8 tile in UK (triggers RainViewer manifest fetch + sourceCrop!)
    const uk = latLonToTile(8, 51.5, -0.1);
    const ukTile = await handler(
      { url: `baric-tile://unified/atmospheric/128/w1/live/now/8/${uk.x}/${uk.y}` },
      new AbortController(),
    );
    expect(ukTile.data.width).toBe(128);
    // 9-argument drawImage used when sourceCrop is present
    expect(drawImage.mock.calls.some((args) => args.length === 9)).toBe(true);

    // Coarse z=3 tile straddling US + Atlantic bootstraps NOAA-ERR catalog and applies feathered mask:
    // NW corner (inland US) is masked to 0 while SE corner (open Atlantic) stays non-zero!
    const atlanticEdge = latLonToTile(3, 35.0, -70.0);
    await handler(
      {
        url: `baric-tile://unified/atmospheric/128/w1/live/now/3/${atlanticEdge.x}/${atlanticEdge.y}`,
      },
      new AbortController(),
    );
    expect(requestedUrls.some((u) => u.includes('/tiles/NOAA-ERR/20261229/044000/'))).toBe(true);
    const edgeField = mod.getCachedTileField(
      'unified',
      128,
      '',
      '',
      3,
      atlanticEdge.x,
      atlanticEdge.y,
    );
    expect(edgeField?.empty).toBe(false);
    // Clear NOAA task only — since our mock returns vivid green for NOAA too, use europe-beta to isolate NOAA-ERR masking!
    const euAtlantic = await handler(
      {
        url: `baric-tile://europe-beta/atmospheric/128/w1/live/now/3/${atlanticEdge.x}/${atlanticEdge.y}`,
      },
      new AbortController(),
    );
    expect(euAtlantic.data.width).toBe(128);
    const maskedField = mod.getCachedTileField(
      'europe-beta',
      128,
      '',
      '',
      3,
      atlanticEdge.x,
      atlanticEdge.y,
    )?.packedField;
    expect(maskedField).toBeDefined();
    expect(maskedField![0]).toBe(0);
    expect(maskedField![128 * 128 - 1]).toBeGreaterThan(0);

    // Passthrough on main thread: success, <80B empty blob, and HTTP 500
    const kansas = latLonToTile(5, 39.0, -96.0);
    const ptOk = await handler(
      { url: `baric-tile://us-ptype/atmospheric/128/w1/live/now/5/${kansas.x}/${kansas.y}` },
      new AbortController(),
    );
    expect(ptOk.data.width).toBe(256);

    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(20), { status: 200 }));
    const ptTiny = await handler(
      {
        url: `baric-tile://us-ptype/atmospheric/128/w1/2026-12-27T01:00:00Z/now/5/${kansas.x}/${kansas.y}`,
      },
      new AbortController(),
    );
    expect(ptTiny.data.width).toBe(1);

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const ptErr = await handler(
      {
        url: `baric-tile://us-ptype/atmospheric/128/w1/2026-12-27T02:00:00Z/now/5/${kansas.x}/${kansas.y}`,
      },
      new AbortController(),
    );
    expect(ptErr.data.width).toBe(1);
  });

  it('schedules async optical flow with deduplication, max-8 backpressure, and error recovery', async () => {
    const mod = await import('../src/providers/tileHarmonizer');

    const pendingFlows: Array<{ worker: FakeWorker; id: number }> = [];
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'flow') {
        pendingFlows.push({ worker: w, id: msg.id });
      }
    };

    const ringA: Array<Uint8Array | undefined> = new Array(9);
    const ringB: Array<Uint8Array | undefined> = new Array(9);
    const onReady = vi.fn<() => void>();

    // Duplicate requests for same key only dispatch once
    mod.requestFlowRgbaAsync('flow-0', ringA, ringB, 256, onReady);
    mod.requestFlowRgbaAsync('flow-0', ringA, ringB, 256, onReady);
    expect(pendingFlows).toHaveLength(1);

    // Queue up to 8 total in-flight flows; 9th is dropped by backpressure!
    for (let i = 1; i <= 9; i++) {
      mod.requestFlowRgbaAsync(`flow-${i}`, ringA, ringB, 256, onReady);
    }
    expect(pendingFlows).toHaveLength(8);

    // Complete flow-0 successfully
    const rgba = new Uint8Array([128, 128, 0, 255]);
    pendingFlows[0].worker.emitMessage({
      type: 'flow-done',
      id: pendingFlows[0].id,
      flowRgba: rgba,
      dim: 9,
      hasMotion: true,
    } satisfies TileWorkerResponse);
    await flushMicrotasks();

    expect(mod.getCachedFlowRgba('flow-0')).toEqual({ rgba, dim: 9, hasMotion: true });
    expect(onReady).toHaveBeenCalledTimes(1);

    // Requesting an already-cached flowKey is a no-op
    mod.requestFlowRgbaAsync('flow-0', ringA, ringB, 256, onReady);
    expect(pendingFlows).toHaveLength(8);

    // Error on flow-1 cleans up inflightFlows so a subsequent request can proceed
    pendingFlows[1].worker.emitMessage({
      type: 'error',
      id: pendingFlows[1].id,
      message: 'flow error',
    } satisfies TileWorkerResponse);
    await flushMicrotasks();
    expect(mod.getCachedFlowRgba('flow-1')).toBeUndefined();

    // Now in-flight count < 8 -> flow-9 is accepted!
    mod.requestFlowRgbaAsync('flow-9', ringA, ringB, 256, onReady);
    expect(pendingFlows).toHaveLength(9);
  });

  it('executes worker nowcast (with prior, echo-tops & HRRR) and falls back cleanly to main-thread nowcast', async () => {
    const mod = await import('../src/providers/tileHarmonizer');
    const steering = await import('../src/providers/steeringFlow');
    const lazyRegistry = await import('../src/providers/lazyCacheRegistry');
    mod.registerBaricTileProtocol();
    const handler = getBaricTileHandler();

    // Seed shared steering wind grid & cached echo-top ring
    const windGrid: WindGrid = {
      west: -110,
      south: 30,
      east: -85,
      north: 48,
      cols: 2,
      rows: 2,
      hours: 2,
      u: new Float32Array(8).fill(12),
      v: new Float32Array(8).fill(4),
      u700: new Float32Array(8).fill(15),
      v700: new Float32Array(8).fill(5),
      u500: new Float32Array(8).fill(20),
      v500: new Float32Array(8).fill(5),
      pressureHpa: new Float32Array(8).fill(1012),
      maxSpeedMs: 20,
      altitude: '10m',
      fetchedAtMs: Date.now(),
    };
    steering.setSharedWindGrid(windGrid);

    const echoTopRing: Array<Uint8Array | undefined> = new Array(9);
    echoTopRing[4] = new Uint8Array(64 * 64).fill(140);
    lazyRegistry.registerEchoTopRingReader(() => ({ ring: echoTopRing, resPx: 64 }));

    const kansas = latLonToTile(5, 39.0, -96.0);
    const prevField = makeStormBlob(120, 128);
    const currField = makeStormBlob(126, 128);
    const hrrrField = makeStormBlob(132, 128);

    const capturedNowcasts: Array<Extract<TileWorkerRequest, { type: 'nowcast' }>> = [];
    let failWorkerNowcast = false;

    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        const isHrrr = msg.tasks.some((t) => t.agency === 'NOAA HRRR');
        const url0 = msg.tasks[0]?.url ?? '';
        const isPrev = url0.includes('2026-12-27T00%3A00%3A00Z');
        const field = isHrrr ? hrrrField : isPrev ? prevField : currField;
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: false,
            bitmap: makeFakeBitmap('src'),
            packedField: field,
          } satisfies TileWorkerResponse);
        });
      } else if (msg.type === 'nowcast') {
        capturedNowcasts.push(msg);
        queueMicrotask(() => {
          if (failWorkerNowcast) {
            w.emitMessage({
              type: 'error',
              id: msg.id,
              message: 'nowcast worker crash',
            } satisfies TileWorkerResponse);
          } else {
            w.emitMessage({
              type: 'done',
              id: msg.id,
              empty: false,
              bitmap: makeFakeBitmap('worker-nowcast', 256, 256),
              packedField: hrrrField,
              telemetry: makeTelemetryGrid(38),
            } satisfies TileWorkerResponse);
          }
        });
      }
    };

    // 1. Worker nowcast with HRRR blend + steering prior + echoTopRing
    const prevIso = '2026-12-27T00:00:00Z';
    const ncTime1 = `nowcast:1.5|live|${prevIso}|720|F0060|0.4`;
    const ncUrl1 = `baric-tile://us-iem/atmospheric/256/w1/${encodeURIComponent(ncTime1)}/now/5/${kansas.x}/${kansas.y}`;
    const ncRes1 = await handler({ url: ncUrl1 }, new AbortController());

    expect((ncRes1.data as unknown as FakeBitmap).source).toBe('worker-nowcast');
    expect(capturedNowcasts).toHaveLength(1);
    expect(capturedNowcasts[0]?.scale).toBe(1.5);
    expect(capturedNowcasts[0]?.hrrrWeight).toBe(0.4);
    expect(capturedNowcasts[0]?.hrrrField).toBe(hrrrField);
    expect(capturedNowcasts[0]?.prior?.dim).toBe(11);
    expect(capturedNowcasts[0]?.echoTopRing).toBe(echoTopRing);
    expect(mod.getCachedTileField('us-iem', 256, ncTime1, '', 5, kansas.x, kansas.y)?.empty).toBe(
      false,
    );

    // 2. Worker nowcast fails -> seamlessly falls back to runNowcastOnMainThread, computing optical flow + HRRR blend!
    failWorkerNowcast = true;
    const ncTime2 = `nowcast:2.0|live|${prevIso}|720|F0060|0.5`;
    const ncUrl2 = `baric-tile://us-iem/atmospheric/256/w1/${encodeURIComponent(ncTime2)}/now/5/${kansas.x}/${kansas.y}`;
    const ncRes2 = await handler({ url: ncUrl2 }, new AbortController());
    expect(ncRes2.data.width).toBe(256);
    expect(mod.getCachedTileField('us-iem', 256, ncTime2, '', 5, kansas.x, kansas.y)?.empty).toBe(
      false,
    );
    // Main-thread optical flow caches padflow RGBA entry!
    expect(
      mod.getCachedFlowRgba(`padflow:us-iem/w1/256/${prevIso}->live/5/${kansas.x}/${kansas.y}`),
    ).toBeDefined();

    // 3. Empty nowcast when neither currRing nor HRRR has echoes -> caches empty tile
    mod.clearBaricTileCache();
    FakeWorker.onPostMessage = (w, msg) => {
      if (msg.type === 'render') {
        queueMicrotask(() => {
          w.emitMessage({
            type: 'done',
            id: msg.id,
            empty: true,
            cacheable: true,
          } satisfies TileWorkerResponse);
        });
      }
    };
    const ncEmptyTime = `nowcast:1.25|live|${prevIso}|720`;
    const ncEmptyUrl = `baric-tile://us-iem/atmospheric/256/w1/${encodeURIComponent(ncEmptyTime)}/now/5/${kansas.x}/${kansas.y}`;
    const ncEmptyRes = await handler({ url: ncEmptyUrl }, new AbortController());
    expect(ncEmptyRes.data.width).toBe(1);
    expect(
      mod.getCachedTileField('us-iem', 256, ncEmptyTime, '', 5, kansas.x, kansas.y)?.empty,
    ).toBe(true);
  });

  it('immediately falls back to main thread when Worker constructor throws (e.g. strict CSP)', async () => {
    vi.resetModules();
    vi.stubGlobal('Worker', function ThrowingWorker() {
      throw new DOMException('Blocked by CSP', 'SecurityError');
    });
    const mod = await import('../src/providers/tileHarmonizer');
    expect(await mod.runEchoTopsWorkerJob(['https://example.com/csp.png'], 256)).toBeNull();
  });
});
