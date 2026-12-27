import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ECHO_TOP_MAX_KFT,
  ECHO_TOP_MAX_M,
  KFT_TO_KM,
  KFT_TO_M,
  decodeEchoTopByteToKft,
  decodeNoaaEchoTopKft,
  encodeEchoTopKftByte,
  smoothEchoTopField,
} from '../src/providers/echoTopsDecoder';
import {
  ECHO_TOP_TILE_RES,
  buildEchoTopCacheKey,
  buildEchoTopsUrls,
  clearEchoTopsCache,
  estimateEchoTopKftFromDbz,
  getCachedEchoTopRingForTile,
  getCachedEchoTopTile,
  getNeighborEchoTopFields,
  getNeighborEchoTopFieldsWithKnown,
  isPointInNoaaEchoTops,
  onEchoTopsCached,
  requestEchoTopTileAsync,
  resolveEchoTopsTimeKey,
  sampleEchoTopAt,
  tileIntersectsNoaaEchoTops,
} from '../src/providers/echoTops';
import {
  clearRegisteredLazyCaches,
  readCachedEchoTopRingForTile,
} from '../src/providers/lazyCacheRegistry';
import {
  EARTH_CIRCUMFERENCE_M,
  SAT_MAX_ADVECT_UV,
  SAT_WIND_MAX_MS,
  computeSatelliteAdvectFactor,
  decodeSatelliteWindRgba,
  packSatelliteWindTexture,
} from '../src/providers/satelliteWind';
import {
  buildSteeringVector,
  buildTileFlowPrior,
  computeBunkersRightMover,
  computeSrvStormMotionAt,
  getSharedWindGrid,
  getSteeringRevision,
  hasSteeringData,
  onSteeringUpdated,
  sampleSteeringVectorAt,
  setSharedStormTracks,
  setSharedWindGrid,
  vectorFromSpeedAndFromDeg,
} from '../src/providers/steeringFlow';
import type { StormCellAttribute, StormTracksBundle, WindGrid } from '../src/types/radar';

type BaricSatProtocolHandler = (
  params: { url: string },
  abortController: AbortController,
) => Promise<{ data: ImageBitmap }>;

const maplibreMock = vi.hoisted(() => {
  const handlers = new Map<string, BaricSatProtocolHandler>();
  const addProtocol = vi.fn<(name: string, handler: BaricSatProtocolHandler) => void>(
    (name, handler) => {
      handlers.set(name, handler);
    },
  );
  return { handlers, addProtocol };
});

vi.mock('maplibre-gl', () => ({
  addProtocol: maplibreMock.addProtocol,
}));

import {
  SATELLITE_LAYERS,
  SATELLITE_MODE_ORDER,
  SATELLITE_PRO_MODES,
  buildBaricSatTileUrl,
  buildSatCacheKey,
  buildSatelliteSlotKey,
  bumpSatelliteFetchGeneration,
  clearBaricSatCache,
  ensureSatelliteCatalog,
  getCachedSatTile,
  getLatestSatelliteScanMs,
  isSatelliteCatalogReady,
  onSatelliteCatalogUpdate,
  registerBaricSatProtocol,
  requestSatTileAsync,
} from '../src/providers/satellite';

interface FakeBitmap {
  width: number;
  height: number;
  close: () => void;
  pixels: Uint8ClampedArray;
}

class FakeImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, height?: number) {
    if (typeof dataOrWidth === 'number') {
      this.width = dataOrWidth;
      this.height = widthOrHeight;
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    } else {
      this.data = dataOrWidth;
      this.width = widthOrHeight;
      this.height = height ?? Math.floor(dataOrWidth.length / (widthOrHeight * 4));
    }
  }
}

function createFake2dContext(width: number, height: number) {
  let backing = new Uint8ClampedArray(width * height * 4);
  let curW = width;
  let curH = height;

  const ensureSize = (w: number, h: number) => {
    if (w !== curW || h !== curH) {
      curW = w;
      curH = h;
      backing = new Uint8ClampedArray(w * h * 4);
    }
  };

  return {
    imageSmoothingEnabled: true,
    resize: ensureSize,
    clearRect() {
      backing.fill(0);
    },
    drawImage(bmp: FakeBitmap, _dx: number, _dy: number, dw: number, dh: number) {
      ensureSize(dw, dh);
      backing.fill(0);
      if (bmp.pixels.length === backing.length) {
        backing.set(bmp.pixels);
      } else {
        backing.set(bmp.pixels.subarray(0, Math.min(bmp.pixels.length, backing.length)));
      }
    },
    getImageData(_sx: number, _sy: number, sw: number, sh: number) {
      ensureSize(sw, sh);
      return {
        width: sw,
        height: sh,
        data: new Uint8ClampedArray(backing),
      };
    },
  };
}

function installPixelCanvasMocks(): void {
  vi.stubGlobal('ImageData', FakeImageData);

  vi.stubGlobal(
    'createImageBitmap',
    vi.fn<(source: Blob | FakeImageData) => Promise<FakeBitmap>>(async (source) => {
      if (source instanceof FakeImageData) {
        return {
          width: source.width,
          height: source.height,
          close: vi.fn<() => void>(),
          pixels: new Uint8ClampedArray(source.data),
        };
      }
      const ab = await source.arrayBuffer();
      const pixels = new Uint8ClampedArray(ab);
      const side = Math.max(1, Math.round(Math.sqrt(pixels.length / 4)));
      return {
        width: side,
        height: side,
        close: vi.fn<() => void>(),
        pixels,
      };
    }),
  );

  class FakeOffscreenCanvas {
    width: number;
    height: number;
    private ctx: ReturnType<typeof createFake2dContext>;

    constructor(w: number, h: number) {
      this.width = w;
      this.height = h;
      this.ctx = createFake2dContext(w, h);
    }

    getContext() {
      this.ctx.resize(this.width, this.height);
      return this.ctx;
    }
  }

  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);

  vi.stubGlobal('document', {
    createElement: vi.fn<(tag: string) => unknown>(() => {
      let w = 128;
      let h = 128;
      const ctx = createFake2dContext(w, h);
      return {
        get width() {
          return w;
        },
        set width(val: number) {
          w = val;
          ctx.resize(w, h);
        },
        get height() {
          return h;
        },
        set height(val: number) {
          h = val;
          ctx.resize(w, h);
        },
        getContext: () => ctx,
      };
    }),
  });
}

function makeTileBlob(size: number, paint: (buf: Uint8ClampedArray, size: number) => void): Blob {
  const buf = new Uint8ClampedArray(size * size * 4);
  paint(buf, size);
  return new Blob([buf], { type: 'image/png' });
}

function makeSolidTileBlob(size: number, r: number, g: number, b: number, a = 255): Blob {
  return makeTileBlob(size, (buf) => {
    for (let i = 0; i < buf.length; i += 4) {
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = a;
    }
  });
}

function makeHalfCoveredTileBlob(size: number, r: number, g: number, b: number, a = 255): Blob {
  return makeTileBlob(size, (buf, s) => {
    const half = Math.floor(s / 2);
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < half; x++) {
        const o = (y * s + x) * 4;
        buf[o] = r;
        buf[o + 1] = g;
        buf[o + 2] = b;
        buf[o + 3] = a;
      }
    }
  });
}

function latLonToTile(z: number, lat: number, lon: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { x, y };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function flushAsync(rounds = 8): Promise<void> {
  if (rounds <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  }).then(() => flushAsync(rounds - 1));
}

function drainGates(gates: Array<() => void>): Promise<void> {
  if (gates.length === 0) return Promise.resolve();
  const release = gates.shift()!;
  release();
  return flushAsync().then(() => drainGates(gates));
}

function requestSatAndAwait(
  mode: keyof typeof SATELLITE_LAYERS,
  theme: 'dark' | 'light',
  slotKey: string,
  targetMs: number,
  isLive: boolean,
  z: number,
  x: number,
  y: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    requestSatTileAsync(mode, theme, slotKey, targetMs, isLive, z, x, y, 0, resolve);
  });
}

async function fetchStyledSatTile(
  mode: keyof typeof SATELLITE_LAYERS,
  theme: 'dark' | 'light',
  tile: { x: number; y: number },
): Promise<Uint8ClampedArray> {
  const slotKey = `style:${mode}:${theme}`;
  await requestSatAndAwait(mode, theme, slotKey, 0, true, 6, tile.x, tile.y);
  return getCachedSatTile(mode, theme, slotKey, 6, tile.x, tile.y)!;
}

function sampleSatPixelAtRow(rgba: Uint8ClampedArray, y: number): [number, number, number, number] {
  const o = (y * 256 + 128) * 4;
  return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
}

function useFakeClock(): void {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

function makeWindGrid(overrides: Partial<WindGrid> = {}): WindGrid {
  const cols = overrides.cols ?? 2;
  const rows = overrides.rows ?? 2;
  const hours = overrides.hours ?? 2;
  const len = cols * rows * hours;
  return {
    west: -110,
    south: 25,
    east: -80,
    north: 50,
    cols,
    rows,
    hours,
    u: new Float32Array(len),
    v: new Float32Array(len),
    pressureHpa: new Float32Array(len).fill(1013),
    maxSpeedMs: 15,
    altitude: '10m',
    fetchedAtMs: Date.now(),
    ...overrides,
  };
}

function makeStormCell(overrides: Partial<StormCellAttribute> = {}): StormCellAttribute {
  return {
    id: 'KTLX-A1',
    nexrad: 'TLX',
    stationId: 'KTLX',
    stormId: 'A1',
    lat: 35.3,
    lon: -97.3,
    azimuthDeg: 240,
    rangeNm: 15,
    tvs: 'NONE',
    meso: null,
    posh: 30,
    poh: 50,
    maxHailIn: 0.75,
    vil: 35,
    maxDbz: 58,
    maxDbzHeightKft: 18,
    topKft: 44,
    motionFromDeg: 240,
    motionToDeg: 60,
    speedKt: 30,
    validIso: '2026-12-27T05:00:00Z',
    severityTier: 'strong',
    color: '#f59e0b',
    badgeLabel: '58 dBZ',
    ...overrides,
  };
}

function makeStormBundle(cells: StormCellAttribute[]): StormTracksBundle {
  const emptyFc: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  const cellsById: Record<string, StormCellAttribute> = {};
  for (const c of cells) cellsById[c.id] = c;
  return {
    cells,
    cellsById,
    cellsGeoJson: emptyFc,
    tracksGeoJson: emptyFc,
    conesGeoJson: emptyFc,
    waypointsGeoJson: emptyFc,
    tvsCount: 0,
    mesoCount: 0,
    hailCount: 0,
    fetchedAtMs: Date.now(),
  };
}

function resetProviderState(): void {
  clearBaricSatCache();
  clearEchoTopsCache();
  setSharedStormTracks(null);
  setSharedWindGrid(null);
}

// ---------------------------------------------------------------------------
// 1. echoTopsDecoder.ts
// ---------------------------------------------------------------------------
describe('echoTopsDecoder: NOAA MRMS palette decoding, quantization, and despiking', () => {
  it('exports physically consistent altitude conversion constants', () => {
    expect(ECHO_TOP_MAX_KFT).toBe(70);
    expect(KFT_TO_M).toBe(304.8);
    expect(KFT_TO_KM).toBe(0.3048);
    expect(ECHO_TOP_MAX_M).toBeCloseTo(21336, 4);
  });

  it('decodes all seven NOAA neet_v18 RGBA palette tiers monotonically and rejects transparent/unmatched pixels', () => {
    // Transparent, near-black, unrecognized, and non-finite inputs decode to 0
    expect(decodeNoaaEchoTopKft(255, 0, 0, 27)).toBe(0);
    expect(decodeNoaaEchoTopKft(0, 0, 0, 255)).toBe(0);
    expect(decodeNoaaEchoTopKft(11, 11, 11, 255)).toBe(0);
    expect(decodeNoaaEchoTopKft(120, 80, 40, 255)).toBe(0);
    expect(decodeNoaaEchoTopKft(80, 0, 80, 255)).toBe(0);
    expect(decodeNoaaEchoTopKft(255, 100, 0, 255)).toBe(0);
    expect(decodeNoaaEchoTopKft(Number.NaN, 200, 200, 255)).toBe(0);

    // 0..20 kft: Gray -> Teal -> Cyan (values below 1.5 kft noise floor return 0)
    expect(decodeNoaaEchoTopKft(128, 128, 128, 255)).toBe(0);
    expect(decodeNoaaEchoTopKft(128, 135, 135, 255)).toBe(0);
    const lowTeal = decodeNoaaEchoTopKft(120, 136, 136, 255);
    expect(lowTeal).toBeGreaterThanOrEqual(1.5);
    const midTeal = decodeNoaaEchoTopKft(64, 192, 192, 255);
    expect(midTeal).toBeCloseTo(((192 - 126) / 129) * 20, 4);
    expect(decodeNoaaEchoTopKft(0, 255, 255, 255)).toBeCloseTo(20, 4);

    // 20..30 kft: Dark -> Bright Blue (with lower-end clamp below 126)
    expect(decodeNoaaEchoTopKft(0, 0, 115, 255)).toBe(20);
    const darkBlue = decodeNoaaEchoTopKft(0, 0, 128, 255);
    expect(darkBlue).toBeGreaterThan(20);
    expect(darkBlue).toBeLessThan(21);
    expect(decodeNoaaEchoTopKft(0, 0, 255, 255)).toBeCloseTo(30, 4);

    // 30..40 kft: Dark -> Bright Green
    expect(decodeNoaaEchoTopKft(0, 120, 0, 255)).toBe(30);
    expect(decodeNoaaEchoTopKft(0, 190, 0, 255)).toBeCloseTo(30 + ((190 - 126) / 129) * 10, 4);
    expect(decodeNoaaEchoTopKft(0, 255, 0, 255)).toBeCloseTo(40, 4);
    // Green vs olive boundary: wide G-R separation stays green; near-equal R & G matches olive
    expect(decodeNoaaEchoTopKft(80, 150, 0, 255)).toBeLessThan(40);
    expect(decodeNoaaEchoTopKft(130, 150, 0, 255)).toBeGreaterThanOrEqual(40);

    // 40..50 kft: Olive -> Yellow
    expect(decodeNoaaEchoTopKft(115, 115, 0, 255)).toBe(40);
    expect(decodeNoaaEchoTopKft(255, 255, 0, 255)).toBeCloseTo(50, 4);

    // 50..60 kft: Dark -> Bright Red
    expect(decodeNoaaEchoTopKft(105, 0, 0, 255)).toBe(50);
    expect(decodeNoaaEchoTopKft(182, 0, 0, 255)).toBeCloseTo(50 + ((182 - 110) / 145) * 10, 4);
    expect(decodeNoaaEchoTopKft(255, 0, 0, 255)).toBeCloseTo(60, 4);

    // 60..65 kft: Bright Gray -> White
    expect(decodeNoaaEchoTopKft(185, 185, 185, 255)).toBe(60);
    expect(decodeNoaaEchoTopKft(222, 222, 222, 255)).toBeCloseTo(60 + ((222 - 190) / 65) * 5, 4);
    expect(decodeNoaaEchoTopKft(255, 255, 255, 255)).toBeCloseTo(65, 4);

    // 65..70 kft: Purple -> Magenta overshooting tops
    expect(decodeNoaaEchoTopKft(120, 0, 140, 255)).toBe(65);
    expect(decodeNoaaEchoTopKft(155, 0, 180, 255)).toBeCloseTo(65 + ((180 - 155) / 65) * 5, 4);
    expect(decodeNoaaEchoTopKft(220, 0, 255, 255)).toBeCloseTo(70, 4);

    // Full ramp monotonicity check across canonical NOAA stops
    const stops: Array<[number, number, number]> = [
      [64, 192, 192],
      [0, 255, 255],
      [0, 0, 180],
      [0, 0, 255],
      [0, 180, 0],
      [0, 255, 0],
      [190, 190, 0],
      [255, 255, 0],
      [180, 0, 0],
      [255, 0, 0],
      [220, 220, 220],
      [255, 255, 255],
      [175, 0, 185],
      [220, 0, 255],
    ];
    const decoded = stops.map(([r, g, b]) => decodeNoaaEchoTopKft(r, g, b, 255));
    for (let i = 1; i < decoded.length; i++) {
      expect(decoded[i]).toBeGreaterThan(decoded[i - 1]);
    }
  });

  it('encodes and decodes 8-bit heightfield bytes accurately with boundary clamping', () => {
    expect(encodeEchoTopKftByte(0)).toBe(0);
    expect(encodeEchoTopKftByte(0.5)).toBe(0);
    expect(encodeEchoTopKftByte(-10)).toBe(0);
    expect(encodeEchoTopKftByte(Number.NaN)).toBe(0);
    expect(encodeEchoTopKftByte(Number.POSITIVE_INFINITY)).toBe(0);
    expect(encodeEchoTopKftByte(0.51)).toBeGreaterThanOrEqual(1);
    expect(encodeEchoTopKftByte(70)).toBe(255);
    expect(encodeEchoTopKftByte(95)).toBe(255);

    expect(decodeEchoTopByteToKft(0)).toBe(0);
    expect(decodeEchoTopByteToKft(-5)).toBe(0);
    expect(decodeEchoTopByteToKft(Number.NaN)).toBe(0);
    expect(decodeEchoTopByteToKft(Number.POSITIVE_INFINITY)).toBe(0);
    expect(decodeEchoTopByteToKft(255)).toBeCloseTo(70, 5);
    expect(decodeEchoTopByteToKft(300)).toBeCloseTo(70, 5);

    for (const kft of [2, 10, 22.5, 38, 52.3, 68.5, 70]) {
      const byteVal = encodeEchoTopKftByte(kft);
      const restored = decodeEchoTopByteToKft(byteVal);
      expect(Math.abs(restored - kft)).toBeLessThanOrEqual(0.28);
    }
  });

  it('despikes isolated clutter while preserving multi-pixel overshooting tops and crisp clear-sky edges', () => {
    // Guard invalid sizes & undersized input buffers
    expect(smoothEchoTopField(new Uint8Array(16), 0)).toHaveLength(0);
    expect(smoothEchoTopField(new Uint8Array(16), -4)).toHaveLength(0);
    expect(smoothEchoTopField(new Uint8Array(16), 2.5)).toHaveLength(0);
    expect(smoothEchoTopField(new Uint8Array(4), 4)).toEqual(new Uint8Array(16));

    // Clear sky remains identically zero
    expect(smoothEchoTopField(new Uint8Array(49), 7)).toEqual(new Uint8Array(49));

    // Solo single-pixel behaviors (activeCnt === 0)
    const soloGrid = new Uint8Array(9 * 9);
    soloGrid[1 * 9 + 1] = 200; // > SOLO_KILL (55) -> killed to 0
    soloGrid[1 * 9 + 7] = 48; // <= 55 but > 36 -> capped at 36
    soloGrid[7 * 9 + 1] = 20; // <= 36 -> preserved at 20
    const soloOut = smoothEchoTopField(soloGrid, 9);
    expect(soloOut[1 * 9 + 1]).toBe(0);
    expect(soloOut[1 * 9 + 7]).toBe(36);
    expect(soloOut[7 * 9 + 1]).toBe(20);
    // Clear sky neighbor stays strictly 0
    expect(soloOut[1 * 9 + 2]).toBe(0);

    // 2-pixel pair spike (activeCnt === 1): spike 180 (> 50 + 36) is clamped to 50 + 18 = 68 before smoothing
    const pairGrid = new Uint8Array(7 * 7);
    pairGrid[3 * 7 + 3] = 50;
    pairGrid[3 * 7 + 4] = 180;
    const pairOut = smoothEchoTopField(pairGrid, 7);
    expect(pairOut[3 * 7 + 4]).toBeLessThanOrEqual(68);
    expect(pairOut[3 * 7 + 4]).toBeGreaterThan(0);

    // 2-pixel high clutter (220) embedded in 12 kft (44) snow deck is suppressed (max2 = 44)
    const clutterGrid = new Uint8Array(7 * 7).fill(44);
    clutterGrid[3 * 7 + 3] = 220;
    clutterGrid[3 * 7 + 4] = 220;
    const clutterOut = smoothEchoTopField(clutterGrid, 7);
    expect(clutterOut[3 * 7 + 3]).toBeLessThanOrEqual(62);
    expect(clutterOut[3 * 7 + 4]).toBeLessThanOrEqual(62);

    // Real 3x3 thunderstorm overshooting top (220) inside 44 snow deck is preserved
    const stormGrid = new Uint8Array(9 * 9).fill(44);
    for (let y = 3; y <= 5; y++) {
      for (let x = 3; x <= 5; x++) {
        stormGrid[y * 9 + x] = 220;
      }
    }
    const stormOut = smoothEchoTopField(stormGrid, 9);
    // Pass 0 preserves all 9 storm pixels at 220; two 3x3 Gaussian passes keep center at 179 (~49 kft)
    expect(stormOut[4 * 9 + 4]).toBeGreaterThan(175);
    expect(stormOut[4 * 9 + 4]).toBeGreaterThan(clutterOut[3 * 7 + 3] * 2);

    // Uniform active block surrounded by clear sky does NOT droop at edges (0s excluded from weights)
    const blockGrid = new Uint8Array(7 * 7);
    for (let y = 2; y <= 4; y++) {
      for (let x = 2; x <= 4; x++) {
        blockGrid[y * 7 + x] = 120;
      }
    }
    const blockOut = smoothEchoTopField(blockGrid, 7);
    expect(blockOut[2 * 7 + 2]).toBe(120);
    expect(blockOut[3 * 7 + 3]).toBe(120);
    expect(blockOut[1 * 7 + 2]).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. echoTops.ts
// ---------------------------------------------------------------------------
describe('echoTops: NOAA domain routing, WMS URL building, async decoding, rings, and sampling', () => {
  beforeEach(() => {
    resetProviderState();
    installPixelCanvasMocks();
  });

  afterEach(() => {
    resetProviderState();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('validates point and tile coverage across CONUS, Alaska, Hawaii, and Caribbean domains', () => {
    // Inside all 4 NOAA domains (including exact edges)
    expect(isPointInNoaaEchoTops(35.2, -97.4)).toBe(true); // Norman, OK (CONUS)
    expect(isPointInNoaaEchoTops(20.0, -130.0)).toBe(true); // CONUS SW boundary
    expect(isPointInNoaaEchoTops(61.2, -149.9)).toBe(true); // Anchorage (Alaska)
    expect(isPointInNoaaEchoTops(21.3, -157.8)).toBe(true); // Honolulu (Hawaii)
    expect(isPointInNoaaEchoTops(18.4, -66.1)).toBe(true); // San Juan (Carib)

    // Outside all domains
    expect(isPointInNoaaEchoTops(51.5, -0.1)).toBe(false); // London
    expect(isPointInNoaaEchoTops(35.7, 139.7)).toBe(false); // Tokyo
    expect(isPointInNoaaEchoTops(-23.5, -46.6)).toBe(false); // Sao Paulo
    expect(isPointInNoaaEchoTops(Number.NaN, -97.4)).toBe(false);

    const okTile = latLonToTile(5, 35.2, -97.4);
    const akTile = latLonToTile(5, 61.2, -149.9);
    const hiTile = latLonToTile(6, 21.3, -157.8);
    const prTile = latLonToTile(6, 18.4, -66.1);
    const ukTile = latLonToTile(5, 51.5, -0.1);
    const jpTile = latLonToTile(5, 35.7, 139.7);

    expect(tileIntersectsNoaaEchoTops(5, okTile.x, okTile.y)).toBe(true);
    expect(tileIntersectsNoaaEchoTops(5, akTile.x, akTile.y)).toBe(true);
    expect(tileIntersectsNoaaEchoTops(6, hiTile.x, hiTile.y)).toBe(true);
    expect(tileIntersectsNoaaEchoTops(6, prTile.x, prTile.y)).toBe(true);
    expect(tileIntersectsNoaaEchoTops(5, ukTile.x, ukTile.y)).toBe(false);
    expect(tileIntersectsNoaaEchoTops(5, jpTile.x, jpTile.y)).toBe(false);
  });

  it('normalizes timeline time keys and builds accurate WMS 1.3.0 GetMap URLs across domains', () => {
    expect(resolveEchoTopsTimeKey('')).toBe('live');
    expect(resolveEchoTopsTimeKey('hrrr:2026-12-27T08:00:00Z')).toBeNull();
    expect(resolveEchoTopsTimeKey('nowcast:15|2026-12-27T05:00:00Z')).toBe('2026-12-27T05:00:00Z');
    expect(resolveEchoTopsTimeKey('nowcast:15|live')).toBe('live');
    expect(resolveEchoTopsTimeKey('nowcast:15|')).toBe('live');
    expect(resolveEchoTopsTimeKey('nowcast:15')).toBe('live');
    expect(resolveEchoTopsTimeKey('2026-12-27T05:00:00Z')).toBe('2026-12-27T05:00:00Z');

    expect(buildEchoTopCacheKey('live', 5, 7, 12)).toBe('neet/live/5/7/12');

    // Interior CONUS tile: live has no TIME param, observed ISO wraps in +/-150s interval
    const ks = latLonToTile(5, 39.0, -96.0);
    const liveUrls = buildEchoTopsUrls(5, ks.x, ks.y, 'live');
    expect(liveUrls).toHaveLength(1);
    const liveParsed = new URL(liveUrls[0]);
    expect(liveParsed.origin + liveParsed.pathname).toBe(
      'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_neet_v18/ows',
    );
    expect(liveParsed.searchParams.get('SERVICE')).toBe('WMS');
    expect(liveParsed.searchParams.get('VERSION')).toBe('1.3.0');
    expect(liveParsed.searchParams.get('REQUEST')).toBe('GetMap');
    expect(liveParsed.searchParams.get('LAYERS')).toBe('conus_neet_v18');
    expect(liveParsed.searchParams.get('CRS')).toBe('EPSG:3857');
    expect(liveParsed.searchParams.get('WIDTH')).toBe(String(ECHO_TOP_TILE_RES));
    expect(liveParsed.searchParams.get('HEIGHT')).toBe(String(ECHO_TOP_TILE_RES));
    expect(liveParsed.searchParams.get('TIME')).toBeNull();
    expect(liveParsed.searchParams.get('BBOX')?.split(',')).toHaveLength(4);

    const obsUrls = buildEchoTopsUrls(5, ks.x, ks.y, '2026-12-27T05:00:00Z', 256);
    const obsParsed = new URL(obsUrls[0]);
    expect(obsParsed.searchParams.get('TIME')).toBe('2026-12-27T04:57:30Z/2026-12-27T05:02:30Z');
    expect(obsParsed.searchParams.get('WIDTH')).toBe('256');
    expect(obsParsed.searchParams.get('HEIGHT')).toBe('256');

    // Pre-windowed ISO and non-date strings pass through verbatim
    const preWin = buildEchoTopsUrls(5, ks.x, ks.y, '2026-12-27T04:50:00Z/2026-12-27T05:00:00Z');
    expect(new URL(preWin[0]).searchParams.get('TIME')).toBe(
      '2026-12-27T04:50:00Z/2026-12-27T05:00:00Z',
    );
    const rawStr = buildEchoTopsUrls(5, ks.x, ks.y, 'custom-stamp');
    expect(new URL(rawStr[0]).searchParams.get('TIME')).toBe('custom-stamp');

    // Overlapping CONUS + Alaska boundary tile produces both domain URLs
    const overlapAk = latLonToTile(5, 53.0, -129.0);
    const akOverlapUrls = buildEchoTopsUrls(5, overlapAk.x, overlapAk.y, 'live');
    expect(akOverlapUrls.map((u) => new URL(u).searchParams.get('LAYERS'))).toEqual([
      'conus_neet_v18',
      'alaska_neet_v18',
    ]);

    // Coarse NW world tile (z=1, x=0, y=0) intersects all 4 NOAA domains
    const all4Urls = buildEchoTopsUrls(1, 0, 0, 'live');
    expect(all4Urls.map((u) => new URL(u).searchParams.get('LAYERS'))).toEqual([
      'conus_neet_v18',
      'alaska_neet_v18',
      'hawaii_neet_v18',
      'carib_neet_v18',
    ]);

    // Outside NOAA returns []
    const london = latLonToTile(5, 51.5, -0.1);
    expect(buildEchoTopsUrls(5, london.x, london.y, 'live')).toEqual([]);
  });

  it('fetches, merges max echo tops across overlapping domains, caches empty/small tiles, and isolates subscribers', async () => {
    // Tile intersecting BOTH CONUS and Caribbean
    const overlap = latLonToTile(5, 20.5, -66.5);
    const conusBlob = makeSolidTileBlob(ECHO_TOP_TILE_RES, 0, 255, 0, 255); // 40 kft green
    const caribBlob = makeTileBlob(ECHO_TOP_TILE_RES, (buf, s) => {
      // Paint right half with 60 kft bright red (255, 0, 0)
      for (let y = 0; y < s; y++) {
        for (let x = s / 2; x < s; x++) {
          const o = (y * s + x) * 4;
          buf[o] = 255;
          buf[o + 3] = 255;
        }
      }
    });

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      if (url.includes('conus_neet_v18')) return new Response(conusBlob, { status: 200 });
      if (url.includes('carib_neet_v18')) return new Response(caribBlob, { status: 200 });
      if (url.includes('hawaii_neet_v18')) {
        return new Response(new Blob([new Uint8Array(20)]), { status: 200 }); // < 80 byte tiny tile
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const brokenListener = vi.fn<() => void>(() => {
      throw new Error('subscriber boom');
    });
    const okListener = vi.fn<() => void>();
    const unsubBroken = onEchoTopsCached(brokenListener);
    const unsubOk = onEchoTopsCached(okListener);

    requestEchoTopTileAsync('', 5, overlap.x, overlap.y);
    await flushAsync();

    const cached = getCachedEchoTopTile('', 5, overlap.x, overlap.y);
    expect(cached).toBeDefined();
    expect(cached!.empty).toBe(false);
    expect(cached!.heightField).toHaveLength(ECHO_TOP_TILE_RES * ECHO_TOP_TILE_RES);
    // Left side keeps 40 kft (~146 byte), right side takes max = 60 kft (~219 byte)
    const leftVal = cached!.heightField![64 * ECHO_TOP_TILE_RES + 16];
    const rightVal = cached!.heightField![64 * ECHO_TOP_TILE_RES + 112];
    expect(decodeEchoTopByteToKft(leftVal)).toBeCloseTo(40, 0);
    expect(decodeEchoTopByteToKft(rightVal)).toBeCloseTo(60, 0);
    expect(brokenListener).toHaveBeenCalledTimes(1);
    expect(okListener).toHaveBeenCalledTimes(1);

    // Tiny blob (<80 bytes) caches as verified empty
    const hi = latLonToTile(6, 21.3, -157.8);
    requestEchoTopTileAsync('', 6, hi.x, hi.y);
    await flushAsync();
    expect(getCachedEchoTopTile('', 6, hi.x, hi.y)).toEqual({
      empty: true,
      resPx: ECHO_TOP_TILE_RES,
    });

    // Outside-NOAA tile caches as empty synchronously with zero fetch calls
    const beforeCalls = fetchMock.mock.calls.length;
    const london = latLonToTile(5, 51.5, -0.1);
    requestEchoTopTileAsync('', 5, london.x, london.y);
    expect(fetchMock.mock.calls.length).toBe(beforeCalls);
    expect(getCachedEchoTopTile('', 5, london.x, london.y)).toEqual({
      empty: true,
      resPx: ECHO_TOP_TILE_RES,
    });

    // HRRR, NaN, and out-of-range tile coordinates do nothing
    requestEchoTopTileAsync('hrrr:2026-12-27T08:00:00Z', 5, overlap.x, overlap.y);
    requestEchoTopTileAsync('', Number.NaN, 0, 0);
    requestEchoTopTileAsync('', 5, -1, 0);
    requestEchoTopTileAsync('', 5, 32, 0);
    expect(fetchMock.mock.calls.length).toBe(beforeCalls);

    // z > 7 clamps to z = 7 and bit-shifts (x, y) to parent coordinate
    const hiZ9 = latLonToTile(9, 21.3, -157.8);
    requestEchoTopTileAsync('2026-12-27T05:00:00Z', 9, hiZ9.x, hiZ9.y);
    await flushAsync();
    expect(getCachedEchoTopTile('2026-12-27T05:00:00Z', 7, hiZ9.x >> 2, hiZ9.y >> 2)).toBeDefined();

    // Registered lazy cache clearer empties cache and notifies listeners
    unsubBroken();
    clearRegisteredLazyCaches();
    expect(getCachedEchoTopTile('', 5, overlap.x, overlap.y)).toBeUndefined();
    expect(okListener.mock.calls.length).toBeGreaterThanOrEqual(3);
    unsubOk();
  });

  it('applies progressive backoff on transient failures, prioritizes high-tier queue jobs, and drops stale in-flight results on clear', async () => {
    useFakeClock();
    const ks = latLonToTile(5, 39.0, -96.0);
    const stormBlob = makeSolidTileBlob(ECHO_TOP_TILE_RES, 255, 255, 0, 255); // 50 kft yellow
    let attempts = 0;

    const fetchMock = vi.fn<typeof fetch>(async () => {
      attempts++;
      if (attempts <= 2) {
        return new Response('upstream error', { status: 500 });
      }
      return new Response(stormBlob, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Attempt 1 fails -> NOT cached, 3s backoff
    requestEchoTopTileAsync('', 5, ks.x, ks.y);
    await flushAsync();
    expect(attempts).toBe(1);
    expect(getCachedEchoTopTile('', 5, ks.x, ks.y)).toBeUndefined();

    // Retry during 3s window is suppressed
    await vi.advanceTimersByTimeAsync(2_000);
    requestEchoTopTileAsync('', 5, ks.x, ks.y);
    await flushAsync();
    expect(attempts).toBe(1);

    // After 3s backoff expires -> attempt 2 fails -> 6s backoff
    await vi.advanceTimersByTimeAsync(1_500);
    requestEchoTopTileAsync('', 5, ks.x, ks.y);
    await flushAsync();
    expect(attempts).toBe(2);

    // Suppressed at +4s (< 6s)
    await vi.advanceTimersByTimeAsync(4_000);
    requestEchoTopTileAsync('', 5, ks.x, ks.y);
    await flushAsync();
    expect(attempts).toBe(2);

    // Succeeds after +6s window
    await vi.advanceTimersByTimeAsync(2_500);
    requestEchoTopTileAsync('', 5, ks.x, ks.y);
    await flushAsync();
    expect(attempts).toBe(3);
    expect(getCachedEchoTopTile('', 5, ks.x, ks.y)?.empty).toBe(false);

    // Test 2-tier priority queue (MAX_CONCURRENT_ECHO_TOP_FETCHES = 12) + promotion + clear invalidation
    vi.useRealTimers();
    clearEchoTopsCache();

    const resolvers: Array<() => void> = [];
    const fetchOrder: string[] = [];
    const queuedFetch = vi.fn<typeof fetch>(
      (input) =>
        new Promise<Response>((resolve) => {
          fetchOrder.push(requestUrl(input));
          resolvers.push(() => resolve(new Response(stormBlob, { status: 200 })));
        }),
    );
    vi.stubGlobal('fetch', queuedFetch);

    // Fill all 12 concurrent slots with z=7 CONUS tiles
    const base = latLonToTile(7, 39.0, -96.0);
    for (let i = 0; i < 12; i++) {
      requestEchoTopTileAsync('', 7, base.x + (i % 4), base.y + Math.floor(i / 4), 'high');
    }
    await flushAsync();
    expect(fetchOrder).toHaveLength(12);

    // Enqueue two 'low' tiles, then promote the second one to 'high'
    const lowTileA = { x: base.x + 4, y: base.y };
    const promotedTileB = { x: base.x + 5, y: base.y };
    requestEchoTopTileAsync('', 7, lowTileA.x, lowTileA.y, 'low');
    requestEchoTopTileAsync('', 7, promotedTileB.x, promotedTileB.y, 'low');
    requestEchoTopTileAsync('', 7, promotedTileB.x, promotedTileB.y, 'high');
    expect(fetchOrder).toHaveLength(12);

    // Free 1 slot -> promotedTileB MUST start ahead of lowTileA
    resolvers[0]();
    await flushAsync();
    expect(fetchOrder).toHaveLength(13);
    expect(fetchOrder[12]).toBe(buildEchoTopsUrls(7, promotedTileB.x, promotedTileB.y, 'live')[0]);

    // Clear cache while remaining 12 fetches are in flight -> completing them must NOT repopulate cache
    clearEchoTopsCache();
    for (let i = 1; i < resolvers.length; i++) {
      resolvers[i]();
    }
    await flushAsync();
    expect(getCachedEchoTopTile('', 7, base.x, base.y)).toBeUndefined();
    expect(getCachedEchoTopTile('', 7, promotedTileB.x, promotedTileB.y)).toBeUndefined();
  }, 15_000);

  it('builds 3x3 neighbor rings with knownMask, crops z>7 sub-quadrants, and bilinearly samples heights', async () => {
    const center = latLonToTile(7, 35.2, -97.4);
    const east = { x: center.x + 1, y: center.y };
    const west = { x: center.x - 1, y: center.y };

    // Paint distinct quadrants in z=7 center tile so z=8/z=10 crop offsets are verifiable:
    // Top-left quadrant (0..63, 0..63): 30 kft blue; Bottom-right quadrant (64..127, 64..127): 60 kft red
    const quadrantBlob = makeTileBlob(ECHO_TOP_TILE_RES, (buf, s) => {
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          const o = (y * s + x) * 4;
          if (x < 64 && y < 64) {
            buf[o + 2] = 255; // 30 kft blue
            buf[o + 3] = 255;
          } else if (x >= 64 && y >= 64) {
            buf[o] = 255; // 60 kft red
            buf[o + 3] = 255;
          }
        }
      }
    });
    const emptyBlob = new Blob([new Uint8Array(10)], { type: 'image/png' });

    const centerUrl = buildEchoTopsUrls(7, center.x, center.y, 'live')[0];
    const eastUrl = buildEchoTopsUrls(7, east.x, east.y, 'live')[0];

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url === centerUrl) return new Response(quadrantBlob, { status: 200 });
        if (url === eastUrl) return new Response(emptyBlob, { status: 200 });
        return new Response('', { status: 404 });
      }),
    );

    requestEchoTopTileAsync('', 7, center.x, center.y);
    requestEchoTopTileAsync('', 7, east.x, east.y);
    await flushAsync();

    // 3x3 ring around center: idx 4 (center) populated, idx 5 (east) verified clear sky, idx 3 (west) unknown
    const { ring, knownMask } = getNeighborEchoTopFieldsWithKnown('', 7, center.x, center.y);
    expect(ring[4]).toBeDefined();
    expect(ring[5]).toBeUndefined();
    expect(ring[3]).toBeUndefined();
    expect(Boolean(knownMask & (1 << 4))).toBe(true); // center known
    expect(Boolean(knownMask & (1 << 5))).toBe(true); // east verified empty -> known!
    expect(Boolean(knownMask & (1 << 3))).toBe(false); // west uncached -> unknown!
    expect(getNeighborEchoTopFields('', 7, center.x, center.y)[4]).toBe(ring[4]);

    // Map-edge out-of-world neighbors at x=0, y=0 are marked known
    const edgeInfo = getNeighborEchoTopFieldsWithKnown('', 2, 0, 0);
    expect(Boolean(edgeInfo.knownMask & (1 << 0))).toBe(true); // (-1, -1)
    expect(Boolean(edgeInfo.knownMask & (1 << 1))).toBe(true); // (0, -1)
    expect(Boolean(edgeInfo.knownMask & (1 << 3))).toBe(true); // (-1, 0)
    expect(Boolean(edgeInfo.knownMask & (1 << 4))).toBe(false); // (0, 0) uncached

    // HRRR returns empty ring & null cached ring
    expect(
      getNeighborEchoTopFieldsWithKnown('hrrr:2026-12-27T08:00:00Z', 7, center.x, center.y)
        .knownMask,
    ).toBe(0);
    expect(
      getCachedEchoTopRingForTile('hrrr:2026-12-27T08:00:00Z', 7, center.x, center.y),
    ).toBeNull();

    // z <= 7 ring via both direct export and lazyCacheRegistry bridge
    const z7Ring = getCachedEchoTopRingForTile('', 7, center.x, center.y);
    expect(z7Ring?.resPx).toBe(ECHO_TOP_TILE_RES);
    expect(readCachedEchoTopRingForTile('', 7, center.x, center.y)?.resPx).toBe(ECHO_TOP_TILE_RES);

    // z = 8 crops 64x64 quadrants cleanly from z = 7 parent
    const nwChild = getCachedEchoTopRingForTile('', 8, center.x * 2, center.y * 2);
    const seChild = getCachedEchoTopRingForTile('', 8, center.x * 2 + 1, center.y * 2 + 1);
    expect(nwChild?.resPx).toBe(64);
    expect(seChild?.resPx).toBe(64);
    expect(decodeEchoTopByteToKft(nwChild!.ring[4]![16 * 64 + 16])).toBeCloseTo(30, 0);
    expect(decodeEchoTopByteToKft(seChild!.ring[4]![48 * 64 + 48])).toBeCloseTo(60, 0);

    // z = 10 crops 16x16; z = 11 drops below 16px floor -> null
    const z10 = getCachedEchoTopRingForTile('', 10, center.x * 8, center.y * 8);
    expect(z10?.resPx).toBe(16);
    expect(getCachedEchoTopRingForTile('', 11, center.x * 16, center.y * 16)).toBeNull();

    // sampleEchoTopAt inside NW quadrant (30 kft), SE quadrant (60 kft), and clear NE quadrant (null)
    // Compute exact lat/lon inside each quadrant of the z=7 center tile
    const n7 = 2 ** 7;
    const tileFracToLatLon = (tx: number, ty: number) => {
      const lon = (tx / n7) * 360 - 180;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n7))) * 180) / Math.PI;
      return { lat, lon };
    };
    const nwPt = tileFracToLatLon(center.x + 0.25, center.y + 0.25);
    const sePt = tileFracToLatLon(center.x + 0.75, center.y + 0.75);
    const nePt = tileFracToLatLon(center.x + 0.75, center.y + 0.25);
    const eastTilePt = tileFracToLatLon(east.x + 0.5, east.y + 0.5);

    const nwSample = sampleEchoTopAt(nwPt.lat, nwPt.lon, 8, '');
    expect(nwSample).not.toBeNull();
    expect(nwSample!.kft).toBeCloseTo(30, 0);
    expect(nwSample!.km).toBeCloseTo(30 * KFT_TO_KM, 0);

    const seSample = sampleEchoTopAt(sePt.lat, sePt.lon, 8, '');
    expect(seSample).not.toBeNull();
    expect(seSample!.kft).toBeCloseTo(60, 0);
    expect(seSample!.km).toBeCloseTo(60 * KFT_TO_KM, 0);

    // Clear-air NE quadrant inside same tile returns null (no bleed from adjacent quadrants!)
    expect(sampleEchoTopAt(nePt.lat, nePt.lon, 8, '')).toBeNull();
    // Verified empty east tile returns null
    expect(sampleEchoTopAt(eastTilePt.lat, eastTilePt.lon, 8, '')).toBeNull();
    // Out-of-NOAA, HRRR, and non-finite inputs return null
    expect(sampleEchoTopAt(51.5, -0.1, 8, '')).toBeNull();
    expect(sampleEchoTopAt(nwPt.lat, nwPt.lon, 8, 'hrrr:2026-12-27T08:00:00Z')).toBeNull();
    expect(sampleEchoTopAt(Number.NaN, nwPt.lon, 8, '')).toBeNull();
    // Uncached west tile returns null
    const westPt = tileFracToLatLon(west.x + 0.5, west.y + 0.5);
    expect(sampleEchoTopAt(westPt.lat, westPt.lon, 8, '')).toBeNull();
  });

  it('computes empirical reflectivity-to-echo-top fallback curve monotonically with clamping', () => {
    expect(estimateEchoTopKftFromDbz(Number.NaN)).toBe(0);
    expect(estimateEchoTopKftFromDbz(Number.POSITIVE_INFINITY)).toBe(0);
    expect(estimateEchoTopKftFromDbz(7.9)).toBe(0);
    expect(estimateEchoTopKftFromDbz(8)).toBe(6);
    expect(estimateEchoTopKftFromDbz(70)).toBe(50);
    expect(estimateEchoTopKftFromDbz(85)).toBe(50);

    const d15 = estimateEchoTopKftFromDbz(15);
    const d35 = estimateEchoTopKftFromDbz(35);
    const d55 = estimateEchoTopKftFromDbz(55);
    expect(d15).toBeGreaterThan(6);
    expect(d35).toBeGreaterThan(d15);
    expect(d55).toBeGreaterThan(d35);
    expect(d55).toBeLessThan(50);
  });
});

// ---------------------------------------------------------------------------
// 3. satelliteWind.ts
// ---------------------------------------------------------------------------
describe('satelliteWind: GPU steering texture packing, shader decode mirror, and advection scaling', () => {
  it('computes tile-UV advection factor with zoom clamping and non-finite guards', () => {
    expect(SAT_WIND_MAX_MS).toBe(80);
    expect(SAT_MAX_ADVECT_UV).toBe(0.055);

    expect(computeSatelliteAdvectFactor(Number.NaN, 600)).toBe(0);
    expect(computeSatelliteAdvectFactor(5, Number.POSITIVE_INFINITY)).toBe(0);
    expect(computeSatelliteAdvectFactor(5, 0)).toBe(0);

    const fZ4 = computeSatelliteAdvectFactor(4, 600);
    const fZ5 = computeSatelliteAdvectFactor(5, 600);
    expect(fZ4).toBeCloseTo((600 * 16) / EARTH_CIRCUMFERENCE_M, 12);
    expect(fZ5).toBeCloseTo(fZ4 * 2, 12);

    // Zoom clamps to [0, 22] and negative dtSec reverses advection direction
    expect(computeSatelliteAdvectFactor(-3, 600)).toBeCloseTo(
      computeSatelliteAdvectFactor(0, 600),
      12,
    );
    expect(computeSatelliteAdvectFactor(30, 600)).toBeCloseTo(
      computeSatelliteAdvectFactor(22, 600),
      12,
    );
    expect(computeSatelliteAdvectFactor(5, -600)).toBeCloseTo(-fZ5, 12);
  });

  it('packs 500 -> 700 -> 250x0.65 priority hierarchy with temporal interpolation and clamps extremes', () => {
    // 2x2 grid (4 cells), 2 hours:
    // cell 0: 500 hPa present -> hour0 (20, -10), hour1 (40, 10) => at h=0.5 -> (30, 0)
    // cell 1: 500 hPa NaN -> falls back to 700 hPa -> (-40, 20)
    // cell 2: 500 & 700 missing/NaN -> falls back to 250 hPa * 0.65 -> (60, -40)*0.65 = (39, -26)
    // cell 3: all levels NaN -> missing pixel [128, 128, 0, 0]
    const grid = makeWindGrid({
      cols: 2,
      rows: 2,
      hours: 2,
      u500: new Float32Array([
        20,
        Number.NaN,
        Number.NaN,
        Number.NaN,
        40,
        Number.NaN,
        Number.NaN,
        Number.NaN,
      ]),
      v500: new Float32Array([
        -10,
        Number.NaN,
        Number.NaN,
        Number.NaN,
        10,
        Number.NaN,
        Number.NaN,
        Number.NaN,
      ]),
      u700: new Float32Array([99, -40, Number.NaN, Number.NaN, 99, -40, Number.NaN, Number.NaN]),
      v700: new Float32Array([99, 20, Number.NaN, Number.NaN, 99, 20, Number.NaN, Number.NaN]),
      uUpper: new Float32Array([0, 0, 60, Number.NaN, 0, 0, 60, Number.NaN]),
      vUpper: new Float32Array([0, 0, -40, Number.NaN, 0, 0, -40, Number.NaN]),
    });

    const packed = packSatelliteWindTexture(grid, 0.5);
    expect(packed.hasData).toBe(true);
    expect(packed.cols).toBe(2);
    expect(packed.rows).toBe(2);
    expect(packed.rgba).toHaveLength(16);

    const dec0 = decodeSatelliteWindRgba(packed.rgba[0], packed.rgba[1], packed.rgba[3]);
    expect(dec0.weight).toBe(1);
    expect(dec0.uMs).toBeCloseTo(30, 0);
    expect(Math.abs(dec0.vMs)).toBeLessThan(0.5);

    const dec1 = decodeSatelliteWindRgba(packed.rgba[4], packed.rgba[5], packed.rgba[7]);
    expect(dec1.uMs).toBeCloseTo(-40, 0);
    expect(dec1.vMs).toBeCloseTo(20, 0);

    const dec2 = decodeSatelliteWindRgba(packed.rgba[8], packed.rgba[9], packed.rgba[11]);
    expect(dec2.uMs).toBeCloseTo(39, 0);
    expect(dec2.vMs).toBeCloseTo(-26, 0);

    // Cell 3 missing -> exact neutral RGBA with alpha 0
    expect(Array.from(packed.rgba.subarray(12, 16))).toEqual([128, 128, 0, 0]);
    expect(decodeSatelliteWindRgba(packed.rgba[12], packed.rgba[13], packed.rgba[15])).toEqual({
      uMs: 0,
      vMs: 0,
      weight: 0,
    });

    // Hour clamping: negative/NaN -> hour 0; > hours-1 -> last hour
    const hNeg = packSatelliteWindTexture(grid, -5);
    const hNan = packSatelliteWindTexture(grid, Number.NaN);
    const hMax = packSatelliteWindTexture(grid, 99);
    expect(decodeSatelliteWindRgba(hNeg.rgba[0], hNeg.rgba[1], hNeg.rgba[3]).uMs).toBeCloseTo(
      20,
      0,
    );
    expect(hNan.rgba[0]).toBe(hNeg.rgba[0]);
    expect(decodeSatelliteWindRgba(hMax.rgba[0], hMax.rgba[1], hMax.rgba[3]).uMs).toBeCloseTo(
      40,
      0,
    );

    // Extreme wind speed clamping (> +80 m/s -> 255, < -80 m/s -> 0)
    const extremeGrid = makeWindGrid({
      cols: 1,
      rows: 1,
      hours: 1,
      u500: new Float32Array([150]),
      v500: new Float32Array([-150]),
    });
    const ext = packSatelliteWindTexture(extremeGrid, 0);
    expect(ext.rgba[0]).toBe(255);
    expect(ext.rgba[1]).toBe(0);
    expect(ext.rgba[2]).toBe(0);
    expect(ext.rgba[3]).toBe(255);
  });

  it('handles invalid dimensions, all-missing grids, and partial/non-finite shader decode inputs', () => {
    const emptyDims = packSatelliteWindTexture(
      makeWindGrid({
        cols: 0,
        rows: 2,
        hours: 1,
        west: Number.NaN,
        south: Number.NaN,
        east: Number.NaN,
        north: Number.NaN,
      }),
    );
    expect(emptyDims.hasData).toBe(false);
    expect(emptyDims.rgba).toHaveLength(0);
    expect([emptyDims.west, emptyDims.south, emptyDims.east, emptyDims.north]).toEqual([
      -180, -90, 180, 90,
    ]);

    // Undersized level arrays fall back cleanly instead of throwing out-of-bounds
    const shortArrGrid = makeWindGrid({
      cols: 2,
      rows: 2,
      hours: 2,
      u500: new Float32Array([10]), // too short for cellCount * hours
      v500: new Float32Array([5]),
      u700: new Float32Array(8).fill(20),
      v700: new Float32Array(8).fill(-10),
    });
    const shortPacked = packSatelliteWindTexture(shortArrGrid, 1);
    expect(shortPacked.hasData).toBe(true);
    expect(
      decodeSatelliteWindRgba(shortPacked.rgba[0], shortPacked.rgba[1], shortPacked.rgba[3]).uMs,
    ).toBeCloseTo(20, 0);

    const allMissing = packSatelliteWindTexture(makeWindGrid({ cols: 2, rows: 1, hours: 1 }));
    expect(allMissing.hasData).toBe(false);
    expect(Array.from(allMissing.rgba)).toEqual([128, 128, 0, 0, 128, 128, 0, 0]);

    // decodeSatelliteWindRgba partial alpha & bounds
    expect(decodeSatelliteWindRgba(Number.NaN, 128, 255)).toEqual({ uMs: 0, vMs: 0, weight: 0 });
    expect(decodeSatelliteWindRgba(255, 128, 127.5).uMs).toBeCloseTo(40, 3);
    expect(decodeSatelliteWindRgba(255, 128, 400).weight).toBe(1);
    expect(decodeSatelliteWindRgba(255, 128, -50).weight).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. steeringFlow.ts
// ---------------------------------------------------------------------------
describe('steeringFlow: multi-level steering, Bunkers supercell motion, SRV, and seam-invariant tile priors', () => {
  beforeEach(() => {
    resetProviderState();
  });

  afterEach(() => {
    resetProviderState();
    vi.restoreAllMocks();
  });

  it('manages shared state revisions, isolates throwing listeners, and gates hasSteeringData by hourFloat', () => {
    const startRev = getSteeringRevision();
    const badCb = vi.fn<() => void>(() => {
      throw new Error('listener failure');
    });
    const goodCb = vi.fn<() => void>();
    const unsubBad = onSteeringUpdated(badCb);
    const unsubGood = onSteeringUpdated(goodCb);

    expect(hasSteeringData(0)).toBe(false);
    expect(getSharedWindGrid()).toBeNull();

    const bundle = makeStormBundle([makeStormCell()]);
    setSharedStormTracks(bundle);
    expect(getSteeringRevision()).toBe(startRev + 1);
    expect(badCb).toHaveBeenCalledTimes(1);
    expect(goodCb).toHaveBeenCalledTimes(1);

    // Referentially identical setter is a no-op
    setSharedStormTracks(bundle);
    expect(getSteeringRevision()).toBe(startRev + 1);

    // Storm tracks only provide steering for live/near-term hourFloat <= 1.0
    expect(hasSteeringData(0)).toBe(true);
    expect(hasSteeringData(1.0)).toBe(true);
    expect(hasSteeringData(Number.NaN)).toBe(true);
    expect(hasSteeringData(1.1)).toBe(false);

    // Empty cells bundle does not satisfy hasSteeringData
    setSharedStormTracks(makeStormBundle([]));
    expect(hasSteeringData(0)).toBe(false);

    // Wind grid satisfies hasSteeringData at all forecast hours
    const grid = makeWindGrid();
    setSharedWindGrid(grid);
    expect(getSharedWindGrid()).toBe(grid);
    expect(hasSteeringData(5.5)).toBe(true);

    setSharedWindGrid(grid); // referential no-op
    const revBeforeUnsub = getSteeringRevision();
    unsubBad();
    unsubGood();
    setSharedWindGrid(null);
    expect(getSteeringRevision()).toBe(revBeforeUnsub + 1);
    expect(goodCb).toHaveBeenCalledTimes(3);
  });

  it('converts meteorological FROM angles to Cartesian (u, v) and builds steering vectors accurately', () => {
    // North (0°): blows South -> (0, -10)
    const fromN = vectorFromSpeedAndFromDeg(10, 0);
    expect(fromN.uMs).toBeCloseTo(0, 6);
    expect(fromN.vMs).toBeCloseTo(-10, 6);
    // East (90°): blows West -> (-10, 0)
    const fromE = vectorFromSpeedAndFromDeg(10, 90);
    expect(fromE.uMs).toBeCloseTo(-10, 6);
    expect(fromE.vMs).toBeCloseTo(0, 6);
    // South (180°): blows North -> (0, +10)
    const fromS = vectorFromSpeedAndFromDeg(10, 180);
    expect(fromS.uMs).toBeCloseTo(0, 6);
    expect(fromS.vMs).toBeCloseTo(10, 6);
    // West (270°): blows East -> (+10, 0)
    const fromW = vectorFromSpeedAndFromDeg(10, 270);
    expect(fromW.uMs).toBeCloseTo(10, 6);
    expect(fromW.vMs).toBeCloseTo(0, 6);
    // Non-finite returns zero
    expect(vectorFromSpeedAndFromDeg(Number.NaN, 180)).toEqual({ uMs: 0, vMs: 0 });

    const eastMover = buildSteeringVector(10, 0, 'steering-layer', '700–500 hPa');
    expect(eastMover.fromDeg).toBeCloseTo(270, 4);
    expect(eastMover.toDeg).toBeCloseTo(90, 4);
    expect(eastMover.speedKmh).toBeCloseTo(36, 4);
    expect(eastMover.speedKt).toBeCloseTo(19.43844, 4);

    // Pure southward vector (0, -10) normalizes +0 (not -0)
    const southMover = buildSteeringVector(0, -10, 'steering-700', '700 hPa');
    expect(Object.is(southMover.fromDeg, 0)).toBe(true);
    expect(southMover.toDeg).toBe(180);

    // Non-finite inputs return calm default
    expect(buildSteeringVector(Number.NaN, 5, 'storm-cells', 'Storm Cells')).toEqual({
      uMs: 0,
      vMs: 0,
      speedKmh: 0,
      speedKt: 0,
      fromDeg: 0,
      toDeg: 180,
      source: 'storm-cells',
      sourceLabel: 'Storm Cells',
    });
  });

  it('samples steering vectors using strict hierarchy: NEXRAD cells (IDW top-6) -> 700/500 hPa -> point fallback (never 10m)', () => {
    expect(sampleSteeringVectorAt(Number.NaN, -97)).toBeNull();
    expect(sampleSteeringVectorAt(95, -97)).toBeNull();
    expect(sampleSteeringVectorAt(35, -97)).toBeNull();

    // Tier 1: IDW of nearby NEXRAD storm cells (closer cell dominates; slow <5kt & far cells ignored; max 6 nearest)
    const nearEastCell = makeStormCell({
      id: 'near',
      lat: 35.0,
      lon: -97.0,
      speedKt: 40,
      motionFromDeg: 270, // moving East (+u)
    });
    const furtherNorthCell = makeStormCell({
      id: 'far',
      lat: 35.9, // ~100 km north
      lon: -97.0,
      speedKt: 40,
      motionFromDeg: 180, // moving North (+v)
    });
    const slowCell = makeStormCell({
      id: 'slow',
      lat: 35.0,
      lon: -97.0,
      speedKt: 3, // filtered (< 5 kt)
      motionFromDeg: 90,
    });
    const outOfRangeCell = makeStormCell({
      id: 'oob',
      lat: 38.0, // > 300 km away
      lon: -97.0,
      speedKt: 80,
      motionFromDeg: 90,
    });

    const cellVec = sampleSteeringVectorAt(35.0, -97.0, {
      stormTracks: makeStormBundle([nearEastCell, furtherNorthCell, slowCell, outOfRangeCell]),
    });
    expect(cellVec).not.toBeNull();
    expect(cellVec!.source).toBe('storm-cells');
    expect(cellVec!.uMs).toBeGreaterThan(cellVec!.vMs); // Closer East-moving cell dominates

    // Cap at 6 nearest cells: 6 East cells near + 1 huge West cell slightly further -> West cell excluded
    const sixNear = Array.from({ length: 6 }, (_, i) =>
      makeStormCell({
        id: `e${i}`,
        lat: 35.0 + i * 0.05,
        lon: -97.0,
        speedKt: 30,
        motionFromDeg: 270,
      }),
    );
    const seventhReverse = makeStormCell({
      id: 'rev7',
      lat: 35.6,
      lon: -97.0,
      speedKt: 200,
      motionFromDeg: 90,
    });
    const top6Vec = sampleSteeringVectorAt(35.0, -97.0, {
      stormTracks: makeStormBundle([...sixNear, seventhReverse]),
    });
    expect(top6Vec!.uMs).toBeGreaterThan(14); // 7th cell completely excluded

    // Tier 2a: 60% 700 hPa + 40% 500 hPa blend when both available (and skipped cells at hourFloat > 1)
    setSharedStormTracks(makeStormBundle([nearEastCell]));
    const fullGrid = makeWindGrid({
      u: new Float32Array(8).fill(-50), // 10 m surface wind MUST be ignored
      v: new Float32Array(8).fill(-50),
      u700: new Float32Array(8).fill(10),
      v700: new Float32Array(8).fill(0),
      u500: new Float32Array(8).fill(20),
      v500: new Float32Array(8).fill(10),
    });
    setSharedWindGrid(fullGrid);

    const blended = sampleSteeringVectorAt(35.0, -97.0, { hourFloat: 1.5 });
    expect(blended).not.toBeNull();
    expect(blended!.source).toBe('steering-layer');
    expect(blended!.sourceLabel).toBe('700–500 hPa');
    expect(blended!.uMs).toBeCloseTo(10 * 0.6 + 20 * 0.4, 4); // 14
    expect(blended!.vMs).toBeCloseTo(4, 4); // 0.6 * 0 + 0.4 * 10

    // Tier 2b: 700 hPa only when 500 hPa unavailable
    setSharedStormTracks(null);
    setSharedWindGrid(
      makeWindGrid({
        u700: new Float32Array(8).fill(12),
        v700: new Float32Array(8).fill(-5),
      }),
    );
    const only700 = sampleSteeringVectorAt(35.0, -97.0);
    expect(only700!.source).toBe('steering-700');
    expect(only700!.sourceLabel).toBe('700 hPa');
    expect(only700!.uMs).toBeCloseTo(12, 4);
    expect(only700!.vMs).toBeCloseTo(-5, 4);

    // Tier 2c: 500 hPa * 0.82 when 700 hPa unavailable
    setSharedWindGrid(
      makeWindGrid({
        u500: new Float32Array(8).fill(20),
        v500: new Float32Array(8).fill(10),
      }),
    );
    const only500 = sampleSteeringVectorAt(35.0, -97.0);
    expect(only500!.source).toBe('steering-layer');
    expect(only500!.sourceLabel).toBe('500 hPa');
    expect(only500!.uMs).toBeCloseTo(16.4, 4);
    expect(only500!.vMs).toBeCloseTo(8.2, 4);

    // Surface-only 10m grid NEVER used as steering fallback
    setSharedWindGrid(
      makeWindGrid({ u: new Float32Array(8).fill(25), v: new Float32Array(8).fill(0) }),
    );
    expect(sampleSteeringVectorAt(35.0, -97.0)).toBeNull();

    // Tier 3: fallbackPointWind >= 1 km/h succeeds; calm < 1 km/h returns null
    const fb = sampleSteeringVectorAt(35.0, -97.0, {
      fallbackPointWind: { speedKmh: 36, fromDeg: 270 },
    });
    expect(fb!.source).toBe('steering-700');
    expect(fb!.uMs).toBeCloseTo(10, 4);
    expect(
      sampleSteeringVectorAt(35.0, -97.0, { fallbackPointWind: { speedKmh: 0.5, fromDeg: 270 } }),
    ).toBeNull();
  });

  it('computes Bunkers Right-Mover supercell vectors for NH, SH, weak shear, and SRV hierarchy', () => {
    // Non-finite guard
    expect(computeBunkersRightMover({ u: Number.NaN, v: 0 }, { u: 10, v: 0 })).toEqual({
      uMs: 0,
      vMs: 0,
      fromDeg: 0,
      speedKt: 4,
      shearKt: 0,
    });

    // Classic shear: sfc=(0, 10) [S wind], mid500=(20, 10) => mean=(10, 10), shear=(20, 0) [eastward]
    // NH right-of-shear is South: (0, -7.5) => V_RM = (10, 2.5)
    const nh = computeBunkersRightMover({ u: 0, v: 10 }, { u: 20, v: 10 }, 35);
    expect(nh.uMs).toBeCloseTo(10, 4);
    expect(nh.vMs).toBeCloseTo(2.5, 4);
    expect(nh.shearKt).toBe(Math.round(20 * 1.943844));

    // SH flips perpendicular deviation CCW (left of shear -> North: +7.5) => V_RM = (10, 17.5)
    const sh = computeBunkersRightMover({ u: 0, v: 10 }, { u: 20, v: 10 }, -35);
    expect(sh.uMs).toBeCloseTo(10, 4);
    expect(sh.vMs).toBeCloseTo(17.5, 4);

    // Weak shear (< 2.5 m/s) applies zero 7.5 m/s deviation -> pure mean wind
    const weak = computeBunkersRightMover({ u: 10, v: 0 }, { u: 11, v: 0 }, 40);
    expect(weak.uMs).toBeCloseTo(10.5, 4);
    expect(weak.vMs).toBeCloseTo(0, 4);

    // Speed clamps to [4, 90] kt
    expect(computeBunkersRightMover({ u: 0.5, v: 0 }, { u: 0.5, v: 0 }, 40).speedKt).toBe(4);
    expect(computeBunkersRightMover({ u: 60, v: 0 }, { u: 80, v: 0 }, 40).speedKt).toBe(90);

    // computeSrvStormMotionAt Tier 1: matching stationId gets priority even past maxCellRadiusKm, slow cells skipped
    const slowIgnored = makeStormCell({
      id: 'slow-srv',
      stationId: 'KTLX',
      lat: 35.3,
      lon: -97.3,
      speedKt: 2,
      motionFromDeg: 90,
    });
    const matchingFar = makeStormCell({
      id: 'match',
      stationId: 'KTLX',
      lat: 37.5, // ~245 km away (> 220 km default radius)
      lon: -97.3,
      speedKt: 42,
      motionFromDeg: 242,
    });
    setSharedStormTracks(makeStormBundle([slowIgnored, matchingFar]));
    const srvCell = computeSrvStormMotionAt(35.3, -97.3, { stationId: 'KTLX' });
    expect(srvCell).toEqual({
      fromDeg: 240, // quantized to nearest 5°
      speedKt: 42,
      source: 'storm-cell',
    });
    // Without matching stationId, >220 km cell is ignored -> null when no wind grid
    expect(computeSrvStormMotionAt(35.3, -97.3)).toBeNull();
    expect(computeSrvStormMotionAt(95, -97.3)).toBeNull();

    // Tier 2: Bunkers RM from 10m + 500 hPa
    setSharedStormTracks(null);
    setSharedWindGrid(
      makeWindGrid({
        u: new Float32Array(8).fill(0),
        v: new Float32Array(8).fill(10),
        u500: new Float32Array(8).fill(20),
        v500: new Float32Array(8).fill(10),
      }),
    );
    const srvBunkers = computeSrvStormMotionAt(35.3, -97.3);
    expect(srvBunkers?.source).toBe('bunkers-rm');
    expect(srvBunkers?.fromDeg).toBe(255); // atan2(-10, -2.5) = 256° -> 255°
    expect(srvBunkers?.shearKt).toBe(Math.round(20 * 1.943844));

    // Tier 3: 700 hPa fallback when 500 hPa is missing
    setSharedWindGrid(
      makeWindGrid({
        u: new Float32Array(8).fill(5),
        v: new Float32Array(8).fill(5),
        u700: new Float32Array(8).fill(15),
        v700: new Float32Array(8).fill(0),
      }),
    );
    const srv700 = computeSrvStormMotionAt(35.3, -97.3);
    expect(srv700).toEqual({
      fromDeg: 270,
      speedKt: Math.round(15 * 1.943844),
      source: 'steering-700',
    });

    // Never falls back to 10m alone
    setSharedWindGrid(
      makeWindGrid({ u: new Float32Array(8).fill(15), v: new Float32Array(8).fill(0) }),
    );
    expect(computeSrvStormMotionAt(35.3, -97.3)).toBeNull();
  });

  it('builds bit-for-bit seam-invariant 11x11 tile flow priors with Web Mercator Y flip and NaN borders', () => {
    // Invalid params & empty state return null
    expect(buildTileFlowPrior(5, 7, 12, 300)).toBeNull();
    expect(buildTileFlowPrior(-1, 0, 0, 300)).toBeNull();
    expect(buildTileFlowPrior(23, 0, 0, 300)).toBeNull();
    expect(buildTileFlowPrior(4.5, 0, 0, 300)).toBeNull();
    expect(buildTileFlowPrior(5, 7, 12, 0)).toBeNull();
    expect(buildTileFlowPrior(5, 7, 12, -60)).toBeNull();

    // Global 2x2 steering grid with spatially varying wind so seam match isn't trivial
    const grid = makeWindGrid({
      west: -180,
      south: -80,
      east: 180,
      north: 80,
      cols: 2,
      rows: 2,
      hours: 1,
      u700: new Float32Array([10, 30, 15, 35]),
      v700: new Float32Array([5, 10, 20, 25]),
    });
    setSharedWindGrid(grid);

    const base = latLonToTile(5, 35.0, -95.0);
    const left = buildTileFlowPrior(5, base.x, base.y, 300);
    const right = buildTileFlowPrior(5, base.x + 1, base.y, 300);
    const below = buildTileFlowPrior(5, base.x, base.y + 1, 300);

    expect(left).not.toBeNull();
    expect(right).not.toBeNull();
    expect(below).not.toBeNull();
    expect(left!.dim).toBe(11);
    expect(left!.du).toHaveLength(121);

    // Eastward wind (u > 0) -> du > 0; Northward wind (v > 0) -> dv < 0 (Mercator Y grows south)
    expect(left!.du[5 * 11 + 5]).toBeGreaterThan(0);
    expect(left!.dv[5 * 11 + 5]).toBeLessThan(0);

    // Bit-for-bit identical overlap ring across horizontal seam (rx 8,9,10 of left === rx 0,1,2 of right)
    for (let ry = 0; ry < 11; ry++) {
      for (let k = 0; k < 3; k++) {
        expect(Object.is(left!.du[ry * 11 + (8 + k)], right!.du[ry * 11 + k])).toBe(true);
        expect(Object.is(left!.dv[ry * 11 + (8 + k)], right!.dv[ry * 11 + k])).toBe(true);
      }
    }

    // Bit-for-bit identical overlap ring across vertical seam (ry 8,9,10 of top === ry 0,1,2 of bottom)
    for (let rx = 0; rx < 11; rx++) {
      for (let k = 0; k < 3; k++) {
        expect(Object.is(left!.du[(8 + k) * 11 + rx], below!.du[k * 11 + rx])).toBe(true);
        expect(Object.is(left!.dv[(8 + k) * 11 + rx], below!.dv[k * 11 + rx])).toBe(true);
      }
    }

    // Antimeridian wrap: x = 2^5 - 1 = 31 wraps rx=9,10 cleanly to x = 0 rx=1,2
    const datelineWest = buildTileFlowPrior(5, 31, base.y, 300);
    const datelineEast = buildTileFlowPrior(5, 0, base.y, 300);
    expect(Object.is(datelineWest!.du[5 * 11 + 9], datelineEast!.du[5 * 11 + 1])).toBe(true);

    // Partial regional grid marks uncovered vertices NaN and returns null on completely uncovered tile
    setSharedWindGrid(
      makeWindGrid({
        west: -100,
        south: 30,
        east: -90,
        north: 40,
        hours: 1,
        u700: new Float32Array([15, 15, 15, 15]),
        v700: new Float32Array([0, 0, 0, 0]),
      }),
    );
    const edgeTile = latLonToTile(4, 35.0, -95.0);
    const partial = buildTileFlowPrior(4, edgeTile.x, edgeTile.y, 300);
    expect(partial).not.toBeNull();
    expect(Array.from(partial!.du).some((v) => Number.isNaN(v))).toBe(true);
    expect(Array.from(partial!.du).some((v) => Number.isFinite(v))).toBe(true);

    const europe = latLonToTile(5, 48.0, 10.0);
    expect(buildTileFlowPrior(5, europe.x, europe.y, 300)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5. satellite.ts
// ---------------------------------------------------------------------------
describe('satellite: registry, RealEarth catalog, multi-constellation routing, styling, caching, and baric-sat protocol', () => {
  beforeEach(() => {
    resetProviderState();
    installPixelCanvasMocks();
  });

  afterEach(() => {
    resetProviderState();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('exports complete satellite product registry, mode orders, and deterministic slot/cache/protocol keys', () => {
    expect(SATELLITE_MODE_ORDER).toEqual(['clouds', 'ir', 'geocolor', 'vis', 'wv']);
    expect(SATELLITE_PRO_MODES).toEqual(['night-fog', 'convection', 'fire', 'airmass']);

    const allModes = [...SATELLITE_MODE_ORDER, ...SATELLITE_PRO_MODES];
    expect(Object.keys(SATELLITE_LAYERS).toSorted()).toEqual(allModes.toSorted());
    for (const mode of SATELLITE_MODE_ORDER) {
      expect(SATELLITE_LAYERS[mode].proOnly).toBeUndefined();
      expect(SATELLITE_LAYERS[mode].opacity).toBeGreaterThan(0);
      expect(SATELLITE_LAYERS[mode].maxzoom).toBe(7);
    }
    for (const mode of SATELLITE_PRO_MODES) {
      expect(SATELLITE_LAYERS[mode].proOnly).toBe(true);
    }

    // Slot key deduplication: live uses refresh bucket, historical snaps to 10-minute boundaries
    expect(buildSatelliteSlotKey(Date.UTC(2026, 11, 27, 5, 3, 0), true, 42)).toBe('live:42');
    const slotA = buildSatelliteSlotKey(Date.UTC(2026, 11, 27, 5, 8, 0), false, 0);
    const slotB = buildSatelliteSlotKey(Date.UTC(2026, 11, 27, 5, 12, 0), false, 0);
    const slotC = buildSatelliteSlotKey(Date.UTC(2026, 11, 27, 5, 20, 0), false, 0);
    expect(slotA).toBe(slotB);
    expect(slotC).not.toBe(slotA);

    expect(buildSatCacheKey('geocolor', 'dark', 'live:7', 5, 8, 12)).toBe(
      'geocolor/dark/live:7/5/8/12',
    );
    expect(buildBaricSatTileUrl('fire', 'light', 99)).toBe('baric-sat://fire/light/99/{z}/{x}/{y}');
  });

  it('fetches, parses, caches, and deduplicates the RealEarth timestamp catalog with 30s failure backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 27, 6, 0, 0));

    expect(isSatelliteCatalogReady()).toBe(false);
    expect(getLatestSatelliteScanMs()).toBeNull();

    let mode: 'http-500' | 'bad-json' | 'empty-obj' | 'array' | 'global-only' | 'full' = 'http-500';
    const fetchMock = vi.fn<typeof fetch>(async () => {
      if (mode === 'http-500') return new Response('err', { status: 500 });
      if (mode === 'bad-json') return new Response('{not json', { status: 200 });
      if (mode === 'empty-obj') return new Response(JSON.stringify({}), { status: 200 });
      if (mode === 'array')
        return new Response(JSON.stringify(['20261227.050000']), { status: 200 });
      if (mode === 'global-only') {
        return new Response(
          JSON.stringify({
            globalir: ['20261227.050000', 'bad-stamp', 12345, '20261227.053000'],
          }),
          { status: 200 },
        );
      }
      // Build 55 timestamps (unsorted) to verify tail-48 slicing and ascending sort
      const stamps = Array.from({ length: 55 }, (_, i) => {
        const hh = String(Math.floor(i / 6)).padStart(2, '0');
        const mm = String((i % 6) * 10).padStart(2, '0');
        return `20261227.${hh}${mm}00`;
      });
      return new Response(
        JSON.stringify({
          'G19-ABI-CONUS-geo-color': [stamps[54], ...stamps.slice(0, 54)],
          globalir: ['20261227.051000', '20261227.052000'],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const badListener = vi.fn<() => void>(() => {
      throw new Error('catalog listener fail');
    });
    const goodListener = vi.fn<() => void>();
    const unsubBad = onSatelliteCatalogUpdate(badListener);
    const unsubGood = onSatelliteCatalogUpdate(goodListener);

    // 1. HTTP 500 triggers 30s backoff
    await ensureSatelliteCatalog();
    expect(isSatelliteCatalogReady()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Within 30s backoff -> skipped
    await vi.advanceTimersByTimeAsync(15_000);
    await ensureSatelliteCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Bad JSON, empty payload, and array payload all trigger backoff cleanly
    mode = 'bad-json';
    await ensureSatelliteCatalog(true);
    expect(isSatelliteCatalogReady()).toBe(false);
    mode = 'empty-obj';
    await ensureSatelliteCatalog(true);
    expect(isSatelliteCatalogReady()).toBe(false);
    mode = 'array';
    await ensureSatelliteCatalog(true);
    expect(isSatelliteCatalogReady()).toBe(false);

    // After 30s backoff expires -> globalir-only populates catalog and falls back getLatestSatelliteScanMs
    mode = 'global-only';
    await vi.advanceTimersByTimeAsync(31_000);
    await ensureSatelliteCatalog();
    expect(isSatelliteCatalogReady()).toBe(true);
    expect(getLatestSatelliteScanMs()).toBe(Date.UTC(2026, 11, 27, 5, 30, 0));
    expect(badListener).toHaveBeenCalledTimes(1);
    expect(goodListener).toHaveBeenCalledTimes(1);

    // Within 5-minute TTL -> cached, zero extra fetches
    const callsAfterGlobal = fetchMock.mock.calls.length;
    await ensureSatelliteCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterGlobal);

    // Concurrent forced refresh deduplicates into a single fetch and prefers G19 CONUS geo-color latest
    mode = 'full';
    await Promise.all([ensureSatelliteCatalog(true), ensureSatelliteCatalog(true)]);
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterGlobal + 1);
    expect(getLatestSatelliteScanMs()).toBe(Date.UTC(2026, 11, 27, 8, 50, 0));

    unsubBad();
    unsubGood();
  });

  it('routes GOES-East, GOES-West, GOES-FD, Himawari, Dateline, Meteosat, and Indian Ocean tiles with exact stamp resolution', async () => {
    const catalogPayload = {
      'G19-ABI-CONUS-BAND13': ['20261227.050000', '20261227.051000', '20261227.052000'],
      'G19-ABI-CONUS-BAND08': ['20261227.052000'],
      'G19-ABI-CONUS-BAND02': ['20261227.052000'],
      'G19-ABI-CONUS-geo-color': ['20261227.052000'],
      'G18-ABI-CONUS-BAND13': ['20261227.052000'],
      'G19-ABI-FD-BAND13': ['20261227.052000'],
      'HIMAWARI-true-color': ['20261227.052000'],
      'HIMAWARI-B13': ['20261227.052000'],
      'Met11-SEVIRI-FD-BAND01': ['20261227.052000'],
      globalir: ['20261227.052000'],
      globalwv: ['20261227.052000'],
      'globalvis-tsp': ['20261227.052000'],
    };

    const fullCloudBlob = makeSolidTileBlob(256, 190, 190, 190, 255);
    const partialCloudBlob = makeHalfCoveredTileBlob(256, 190, 190, 190, 255);
    const brightDayBlob = makeSolidTileBlob(256, 200, 210, 220, 255);
    const darkNightBlob = makeSolidTileBlob(256, 10, 10, 10, 255);
    const fetchedUrls: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      fetchedUrls.push(url);
      if (url.includes('/api/times')) {
        return new Response(JSON.stringify(catalogPayload), { status: 200 });
      }
      // Make GOES-West FD 404 at Dateline so Himawari fallback is exercised
      if (url.includes('G18-ABI-FD-geo-color')) {
        return new Response('', { status: 404 });
      }
      // Make GOES-East CONUS geocolor half-covered & GOES-East FD 404 over eastCoast so globalir limb fill is exercised
      if (url.includes('G19-ABI-CONUS-geo-color')) {
        return new Response(partialCloudBlob, { status: 200 });
      }
      if (url.includes('G19-ABI-FD-geo-color')) {
        return new Response('', { status: 404 });
      }
      // Himawari true-color is nighttime (dark) so B13 IR cloud deck shines through
      if (url.includes('HIMAWARI-true-color')) {
        return new Response(darkNightBlob, { status: 200 });
      }
      if (url.includes('Met11-SEVIRI-FD-BAND01')) {
        return new Response(brightDayBlob, { status: 200 });
      }
      return new Response(fullCloudBlob, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. GOES-East CONUS (East Coast z=6): historical nearest-stamp binary search picks 05:10:00, stops early on >=96% opaque
    const eastCoast = latLonToTile(6, 40.0, -70.0);
    await requestSatAndAwait(
      'clouds',
      'dark',
      't:hist1',
      Date.UTC(2026, 11, 27, 5, 11, 0),
      false,
      6,
      eastCoast.x,
      eastCoast.y,
    );
    const eastTileUrls = fetchedUrls.filter((u) => !u.includes('/api/times'));
    expect(eastTileUrls).toEqual([
      `https://realearth.ssec.wisc.edu/tiles/G19-ABI-CONUS-BAND13/20261227/051000/6/${eastCoast.x}/${eastCoast.y}.png`,
    ]);

    // Timestamp before earliest clamps to 050000; live always picks latest 052000
    fetchedUrls.length = 0;
    await requestSatAndAwait(
      'clouds',
      'dark',
      't:early',
      Date.UTC(2026, 11, 27, 4, 0, 0),
      false,
      6,
      eastCoast.x,
      eastCoast.y,
    );
    expect(fetchedUrls[0]).toContain('G19-ABI-CONUS-BAND13/20261227/050000/');

    // 2. Partial GOES-East CONUS geocolor composites globalir limb fill underneath
    fetchedUrls.length = 0;
    await requestSatAndAwait(
      'geocolor',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      eastCoast.x,
      eastCoast.y,
    );
    expect(fetchedUrls.some((u) => u.includes('G19-ABI-CONUS-geo-color/20261227/052000/'))).toBe(
      true,
    );
    expect(fetchedUrls.some((u) => u.includes('globalir/20261227/052000/'))).toBe(true);
    const geoTile = getCachedSatTile('geocolor', 'dark', 'live:1', 6, eastCoast.x, eastCoast.y);
    expect(geoTile).toBeInstanceOf(Uint8ClampedArray);
    // Right half (x=200) was filled by globalir limb!
    expect(geoTile![(128 * 256 + 200) * 4 + 3]).toBeGreaterThan(0);

    // 3. GOES-West CONUS (Hawaii z=6): uses G18, NOT G19
    fetchedUrls.length = 0;
    const hawaii = latLonToTile(6, 20.5, -156.0);
    await requestSatAndAwait(
      'clouds',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      hawaii.x,
      hawaii.y,
    );
    expect(fetchedUrls).toEqual([
      `https://realearth.ssec.wisc.edu/tiles/G18-ABI-CONUS-BAND13/20261227/052000/6/${hawaii.x}/${hawaii.y}.png`,
    ]);

    // 4. GOES-East Full Disk only (Brazil z=6): skips CONUS, uses G19-ABI-FD-BAND13
    fetchedUrls.length = 0;
    const brazil = latLonToTile(6, -15.0, -50.0);
    await requestSatAndAwait(
      'clouds',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      brazil.x,
      brazil.y,
    );
    expect(fetchedUrls).toEqual([
      `https://realearth.ssec.wisc.edu/tiles/G19-ABI-FD-BAND13/20261227/052000/6/${brazil.x}/${brazil.y}.png`,
    ]);

    // 5. Himawari-9 (Tokyo z=6): geocolor fetches HIMAWARI-true-color + HIMAWARI-B13 in parallel
    fetchedUrls.length = 0;
    const tokyo = latLonToTile(6, 35.7, 139.7);
    await requestSatAndAwait(
      'geocolor',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      tokyo.x,
      tokyo.y,
    );
    expect(fetchedUrls.some((u) => u.includes('HIMAWARI-true-color/20261227/052000/'))).toBe(true);
    expect(fetchedUrls.some((u) => u.includes('HIMAWARI-B13/20261227/052000/'))).toBe(true);
    // Dark night true-color lets normalized B13 IR cloud deck shine through
    const tokyoTile = getCachedSatTile('geocolor', 'dark', 'live:1', 6, tokyo.x, tokyo.y);
    expect(tokyoTile![(128 * 256 + 128) * 4 + 3]).toBeGreaterThan(100);

    // 6. Dateline (Fiji lon=175 z=6): GOES-West FD 404 falls back seamlessly to Himawari
    fetchedUrls.length = 0;
    const fiji = latLonToTile(6, -18.0, 177.0);
    await requestSatAndAwait(
      'geocolor',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      fiji.x,
      fiji.y,
    );
    expect(fetchedUrls.some((u) => u.includes('G18-ABI-FD-geo-color'))).toBe(true);
    expect(fetchedUrls.some((u) => u.includes('HIMAWARI-B13'))).toBe(true);

    // 7. Meteosat-11 (Central Europe z=6): geocolor fetches Met11 visible + globalir and composites them
    fetchedUrls.length = 0;
    const europe = latLonToTile(6, 48.0, 10.0);
    await requestSatAndAwait(
      'geocolor',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      europe.x,
      europe.y,
    );
    expect(fetchedUrls.some((u) => u.includes('Met11-SEVIRI-FD-BAND01/20261227/052000/'))).toBe(
      true,
    );
    expect(fetchedUrls.some((u) => u.includes('globalir/20261227/052000/'))).toBe(true);

    // Visible mode also routes through regional sensors (Met11 Europe, Himawari B03 Tokyo, GOES-East B02)
    fetchedUrls.length = 0;
    await requestSatAndAwait(
      'vis',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      tokyo.x,
      tokyo.y,
    );
    expect(fetchedUrls).toEqual([
      `https://realearth.ssec.wisc.edu/tiles/HIMAWARI-B03/6/${tokyo.x}/${tokyo.y}.png`,
    ]);

    // 8. Indian Ocean gap (Mumbai lon=72 z=6): outside GOES, Himawari, and Meteosat
    // -> wv uses globalwv, airmass falls back to globalir, fire returns verified null with 0 tile fetches!
    fetchedUrls.length = 0;
    const mumbai = latLonToTile(6, 20.0, 72.0);
    await requestSatAndAwait(
      'wv',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      mumbai.x,
      mumbai.y,
    );
    expect(fetchedUrls).toEqual([
      `https://realearth.ssec.wisc.edu/tiles/globalwv/20261227/052000/6/${mumbai.x}/${mumbai.y}.png`,
    ]);

    fetchedUrls.length = 0;
    await requestSatAndAwait(
      'fire',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      mumbai.x,
      mumbai.y,
    );
    expect(fetchedUrls).toHaveLength(0);
    expect(getCachedSatTile('fire', 'dark', 'live:1', 6, mumbai.x, mumbai.y)).toBeNull();

    fetchedUrls.length = 0;
    await requestSatAndAwait(
      'airmass',
      'dark',
      'live:1',
      Date.UTC(2026, 11, 27, 5, 20, 0),
      true,
      6,
      mumbai.x,
      mumbai.y,
    );
    expect(fetchedUrls).toEqual([
      `https://realearth.ssec.wisc.edu/tiles/globalir/20261227/052000/6/${mumbai.x}/${mumbai.y}.png`,
    ]);
  });

  it('styles all 9 satellite modes accurately across dark and light themes including IR/WV normalization', async () => {
    // Use Mumbai (global direct, no normalization) for multi-band ramp checks and East Coast for Pro RGB + GOES normalization
    const mumbai = latLonToTile(6, 20.0, 72.0);
    const eastCoast = latLonToTile(6, 40.0, -70.0);

    // Multi-stripe test tile: 8 horizontal bands of 32px each with distinct RGB values
    const irStripesBlob = makeTileBlob(256, (buf, s) => {
      const lums = [50, 120, 160, 178, 194, 215, 240, 255];
      for (let y = 0; y < s; y++) {
        const lum = lums[Math.floor(y / 32)];
        for (let x = 0; x < s; x++) {
          const o = (y * s + x) * 4;
          buf[o] = lum;
          buf[o + 1] = lum;
          buf[o + 2] = lum;
          buf[o + 3] = 255;
        }
      }
    });

    const wvStripesBlob = makeTileBlob(256, (buf, s) => {
      const lums = [80, 125, 155, 195, 200, 200, 200, 200];
      for (let y = 0; y < s; y++) {
        const lum = lums[Math.floor(y / 32)];
        for (let x = 0; x < s; x++) {
          const o = (y * s + x) * 4;
          buf[o] = lum;
          buf[o + 1] = lum;
          buf[o + 2] = lum;
          buf[o + 3] = 255;
        }
      }
    });

    const rgbTestBlob = makeTileBlob(256, (buf, s) => {
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          const o = (y * s + x) * 4;
          if (y < 64) {
            // Very dark background (keyed out across RGB modes)
            buf[o] = 8;
            buf[o + 1] = 8;
            buf[o + 2] = 8;
            buf[o + 3] = 255;
          } else if (y < 128) {
            // High red thermal hotspot / convection signal (200, 60, 20)
            buf[o] = 200;
            buf[o + 1] = 60;
            buf[o + 2] = 20;
            buf[o + 3] = 255;
          } else {
            // Aqua-teal fog / bright cloud (40, 200, 210)
            buf[o] = 40;
            buf[o + 1] = 200;
            buf[o + 2] = 210;
            buf[o + 3] = 255;
          }
        }
      }
    });

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.includes('/api/times')) {
          return new Response(JSON.stringify({ globalir: ['20261227.050000'] }), { status: 200 });
        }
        if (url.includes('globalwv') || url.includes('BAND08')) {
          return new Response(wvStripesBlob, { status: 200 });
        }
        if (
          url.includes('night-microphysics') ||
          url.includes('convection') ||
          url.includes('fire-temperature-awips') ||
          url.includes('airmass')
        ) {
          return new Response(rgbTestBlob, { status: 200 });
        }
        return new Response(irStripesBlob, { status: 200 });
      }),
    );

    // 1. Natural clouds (dark = bright white/blue, light = dark slate; lum <= 94 transparent)
    const cloudsDark = await fetchStyledSatTile('clouds', 'dark', mumbai);
    const cloudsLight = await fetchStyledSatTile('clouds', 'light', mumbai);
    expect(sampleSatPixelAtRow(cloudsDark, 16)[3]).toBe(0); // lum 50 cleared
    expect(sampleSatPixelAtRow(cloudsDark, 240)[0]).toBeGreaterThan(220); // bright on dark map
    expect(sampleSatPixelAtRow(cloudsLight, 240)[0]).toBeLessThan(80); // dark slate on light map

    // 2. Enhanced IR: verifies all 5 color bands (gray/slate -> cyan/blue -> green/yellow -> orange/red -> magenta/white)
    const enhIr = await fetchStyledSatTile('ir', 'dark', mumbai);
    const enhIrLight = await fetchStyledSatTile('ir', 'light', mumbai);
    expect(sampleSatPixelAtRow(enhIr, 16)[3]).toBe(0); // lum 50 cleared
    expect(sampleSatPixelAtRow(enhIr, 48)[3]).toBeGreaterThan(0); // lum 120 cloud deck
    expect(sampleSatPixelAtRow(enhIrLight, 48)[0]).toBeLessThan(sampleSatPixelAtRow(enhIr, 48)[0]);
    const cyanBand = sampleSatPixelAtRow(enhIr, 80); // lum 160 -> blue > red
    expect(cyanBand[2]).toBeGreaterThan(cyanBand[0]);
    const greenYellowBand = sampleSatPixelAtRow(enhIr, 112); // lum 178 -> high green
    expect(greenYellowBand[1]).toBeGreaterThan(170);
    const redOrangeBand = sampleSatPixelAtRow(enhIr, 144); // lum 194 -> high red, low blue
    expect(redOrangeBand[0]).toBeGreaterThan(210);
    expect(redOrangeBand[2]).toBeLessThan(60);
    const overshootingBand = sampleSatPixelAtRow(enhIr, 176); // lum 215 -> magenta/white (high R & B)
    expect(overshootingBand[0]).toBeGreaterThan(220);
    expect(overshootingBand[2]).toBeGreaterThan(230);

    // 3. Water vapor: 4 distinct moisture tiers (dry amber -> slate -> cyan -> icy white) + GOES WV normalization
    const wvDark = await fetchStyledSatTile('wv', 'dark', mumbai);
    const wvLight = await fetchStyledSatTile('wv', 'light', mumbai);
    const wvGoes = await fetchStyledSatTile('wv', 'dark', eastCoast);
    const dryAmber = sampleSatPixelAtRow(wvDark, 16); // lum 80 -> R > G > B
    expect(dryAmber[0]).toBeGreaterThan(160);
    expect(dryAmber[2]).toBeLessThan(60);
    const midSlate = sampleSatPixelAtRow(wvDark, 48); // lum 125 -> B > R
    expect(midSlate[2]).toBeGreaterThan(midSlate[0]);
    const moistCyan = sampleSatPixelAtRow(wvDark, 80); // lum 155 -> high G & B
    expect(moistCyan[2]).toBeGreaterThan(210);
    const icePlume = sampleSatPixelAtRow(wvDark, 112); // lum 195 -> bright white-cyan
    expect(icePlume[0]).toBeGreaterThan(200);
    expect(sampleSatPixelAtRow(wvLight, 112)[3]).toBeLessThan(icePlume[3]); // light theme slightly subtler alpha
    expect(sampleSatPixelAtRow(wvGoes, 112)[3]).toBeGreaterThan(180);

    // 4. Visible: dark night keyed transparent, sunlit clouds styled for dark vs light theme
    const visDark = await fetchStyledSatTile('vis', 'dark', mumbai);
    const visLight = await fetchStyledSatTile('vis', 'light', mumbai);
    expect(sampleSatPixelAtRow(visDark, 240)[0]).toBeGreaterThan(240);
    expect(sampleSatPixelAtRow(visLight, 240)[0]).toBeLessThan(70);

    // 5. Pro RGB modes (night-fog, convection, fire, airmass) over GOES-East CONUS
    const fog = await fetchStyledSatTile('night-fog', 'dark', eastCoast);
    expect(sampleSatPixelAtRow(fog, 16)[3]).toBe(0); // maxCh=8 < 12 keyed transparent
    expect(sampleSatPixelAtRow(fog, 160)[1]).toBe(200); // aqua-teal RGB preserved
    expect(sampleSatPixelAtRow(fog, 160)[3]).toBeGreaterThan(180);

    const conv = await fetchStyledSatTile('convection', 'light', eastCoast);
    expect(sampleSatPixelAtRow(conv, 16)[3]).toBe(0); // maxCh=8 < 20 keyed transparent
    expect(sampleSatPixelAtRow(conv, 96)[0]).toBe(200); // convective hotspot preserved
    expect(sampleSatPixelAtRow(conv, 96)[3]).toBeGreaterThan(150);

    const fire = await fetchStyledSatTile('fire', 'dark', eastCoast);
    expect(sampleSatPixelAtRow(fire, 16)[3]).toBe(0); // cool background keyed out
    expect(sampleSatPixelAtRow(fire, 96)[0]).toBe(Math.min(255, Math.round(200 * 1.12))); // 1.12x thermal red boost!
    expect(sampleSatPixelAtRow(fire, 96)[3]).toBeGreaterThan(230);
    expect(sampleSatPixelAtRow(fire, 160)[3]).toBeGreaterThan(100); // smoke/cloud channel visible

    const air = await fetchStyledSatTile('airmass', 'light', eastCoast);
    expect(sampleSatPixelAtRow(air, 16)[3]).toBe(0); // maxCh=8 < 14 keyed out
    expect(sampleSatPixelAtRow(air, 160)[2]).toBe(210);
    expect(sampleSatPixelAtRow(air, 160)[3]).toBeGreaterThan(120);
  });

  it('deduplicates raw tile URLs, enforces priority/generation pruning, handles 5s failure backoff, and clears cleanly', async () => {
    useFakeClock();
    const mumbai = latLonToTile(6, 20.0, 72.0);
    const cloudBlob = makeSolidTileBlob(256, 200, 200, 200, 255);
    const emptySmallBlob = new Blob([new Uint8Array(40)], { type: 'image/png' });
    let tileFetchCount = 0;
    let shouldFail = false;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.includes('/api/times')) {
          return new Response(JSON.stringify({ globalir: ['20261227.050000'] }), { status: 200 });
        }
        tileFetchCount++;
        if (shouldFail) return new Response('err', { status: 500 });
        if (url.includes(`/${mumbai.x}/${mumbai.y + 1}.png`)) {
          return new Response(emptySmallBlob, { status: 200 });
        }
        return new Response(cloudBlob, { status: 200 });
      }),
    );

    // Two distinct slot keys resolving to the same RealEarth URL trigger ONLY ONE upstream PNG fetch
    const cb1 = vi.fn<() => void>();
    const cb2 = vi.fn<() => void>();
    requestSatTileAsync(
      'clouds',
      'dark',
      't:slotA',
      Date.UTC(2026, 11, 27, 5, 0, 0),
      false,
      6,
      mumbai.x,
      mumbai.y,
      0,
      cb1,
    );
    await flushAsync();
    requestSatTileAsync(
      'clouds',
      'dark',
      't:slotB',
      Date.UTC(2026, 11, 27, 5, 2, 0),
      false,
      6,
      mumbai.x,
      mumbai.y,
      0,
      cb2,
    );
    await flushAsync();
    expect(tileFetchCount).toBe(1);
    expect(cb1).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(getCachedSatTile('clouds', 'dark', 't:slotA', 6, mumbai.x, mumbai.y)).toBeInstanceOf(
      Uint8ClampedArray,
    );
    expect(getCachedSatTile('clouds', 'dark', 't:slotB', 6, mumbai.x, mumbai.y)).toBeInstanceOf(
      Uint8ClampedArray,
    );

    // < 140 byte tile caches as verified empty (null)
    const emptyCb = vi.fn<() => void>();
    requestSatTileAsync(
      'clouds',
      'dark',
      't:small',
      0,
      true,
      6,
      mumbai.x,
      mumbai.y + 1,
      0,
      emptyCb,
    );
    await flushAsync();
    expect(emptyCb).toHaveBeenCalledTimes(1);
    expect(getCachedSatTile('clouds', 'dark', 't:small', 6, mumbai.x, mumbai.y + 1)).toBeNull();

    // Transient 500 failure triggers 5s retry backoff and does NOT cache null
    shouldFail = true;
    const failCb = vi.fn<() => void>();
    const countBeforeFail = tileFetchCount;
    requestSatTileAsync('clouds', 'dark', 't:fail', 0, true, 6, mumbai.x, mumbai.y + 2, 0, failCb);
    await flushAsync();
    expect(tileFetchCount).toBe(countBeforeFail + 1);
    expect(failCb).not.toHaveBeenCalled();
    expect(getCachedSatTile('clouds', 'dark', 't:fail', 6, mumbai.x, mumbai.y + 2)).toBeUndefined();

    // Retry within 5s window is suppressed
    await vi.advanceTimersByTimeAsync(3_000);
    requestSatTileAsync('clouds', 'dark', 't:fail', 0, true, 6, mumbai.x, mumbai.y + 2, 0, failCb);
    await flushAsync();
    expect(tileFetchCount).toBe(countBeforeFail + 1);

    // After 5s window expires, retry succeeds
    shouldFail = false;
    await vi.advanceTimersByTimeAsync(2_500);
    requestSatTileAsync('clouds', 'dark', 't:fail', 0, true, 6, mumbai.x, mumbai.y + 2, 0, failCb);
    await flushAsync();
    expect(failCb).toHaveBeenCalledTimes(1);
    expect(getCachedSatTile('clouds', 'dark', 't:fail', 6, mumbai.x, mumbai.y + 2)).toBeInstanceOf(
      Uint8ClampedArray,
    );

    // Concurrency cap (6) + generation pruning of stale priority > 0 jobs while preserving priority === 0
    vi.useRealTimers();
    clearBaricSatCache();

    // Seed catalog first so tile jobs go straight into controlled promises
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ globalir: ['20261227.050000'] }), { status: 200 }),
      ),
    );
    await ensureSatelliteCatalog(true);

    const gates: Array<() => void> = [];
    const startedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        (input) =>
          new Promise<Response>((resolve) => {
            startedUrls.push(requestUrl(input));
            gates.push(() => resolve(new Response(cloudBlob, { status: 200 })));
          }),
      ),
    );

    // Fill all 6 active fetch slots (vary y inside Indian Ocean column x = mumbai.x)
    for (let i = 0; i < 6; i++) {
      requestSatTileAsync(
        'clouds',
        'dark',
        'live:q',
        0,
        true,
        6,
        mumbai.x,
        mumbai.y + i,
        0,
        vi.fn<() => void>(),
      );
    }
    await flushAsync();
    expect(startedUrls).toHaveLength(6);

    // Queue one active-frame (prio 0) and one lookahead (prio 2), then bump generation
    const prio0Cb = vi.fn<() => void>();
    const stalePrio2Cb = vi.fn<() => void>();
    const dupPrio0Cb = vi.fn<() => void>();
    requestSatTileAsync('clouds', 'dark', 'live:q', 0, true, 6, mumbai.x, mumbai.y + 6, 0, prio0Cb);
    // Deduplicate identical pending key with second callback
    requestSatTileAsync(
      'clouds',
      'dark',
      'live:q',
      0,
      true,
      6,
      mumbai.x,
      mumbai.y + 6,
      0,
      dupPrio0Cb,
    );
    requestSatTileAsync(
      'clouds',
      'dark',
      'live:q',
      0,
      true,
      6,
      mumbai.x,
      mumbai.y + 7,
      2,
      stalePrio2Cb,
    );

    const nextGen = bumpSatelliteFetchGeneration();
    expect(nextGen).toBeGreaterThan(0);

    // Release all in-flight fetches -> prio 0 job completes and fires BOTH callbacks; stale prio 2 was pruned!
    await drainGates(gates);
    expect(prio0Cb).toHaveBeenCalledTimes(1);
    expect(dupPrio0Cb).toHaveBeenCalledTimes(1);
    expect(stalePrio2Cb).not.toHaveBeenCalled();
    expect(startedUrls.some((u) => u.includes(`/${mumbai.x}/${mumbai.y + 7}.png`))).toBe(false);

    // Queue cap eviction (MAX_QUEUE_SIZE = 72): priority-0 evicts priority-2 when full
    clearBaricSatCache();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ globalir: ['20261227.050000'] }), { status: 200 }),
      ),
    );
    await ensureSatelliteCatalog(true);

    const activeGates: Array<() => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        () =>
          new Promise<Response>((resolve) => {
            activeGates.push(() => resolve(new Response(cloudBlob, { status: 200 })));
          }),
      ),
    );
    // Fill 6 active slots + 72 queued priority-2 jobs; raw URL dedupes cleanly to 1 gated fetch
    for (let i = 0; i < 6; i++) {
      requestSatTileAsync(
        'clouds',
        'dark',
        `cap:act:${i}`,
        0,
        true,
        6,
        mumbai.x,
        mumbai.y,
        0,
        vi.fn<() => void>(),
      );
    }
    const evictedCb = vi.fn<() => void>();
    for (let i = 0; i < 72; i++) {
      requestSatTileAsync(
        'clouds',
        'dark',
        `cap:q:${i}`,
        0,
        true,
        6,
        mumbai.x,
        mumbai.y,
        2,
        i === 0 ? evictedCb : vi.fn<() => void>(),
      );
    }
    // 73rd prio-2 job is dropped because no lower-priority job exists
    const droppedLowCb = vi.fn<() => void>();
    requestSatTileAsync(
      'clouds',
      'dark',
      'cap:dropLow',
      0,
      true,
      6,
      mumbai.x,
      mumbai.y,
      2,
      droppedLowCb,
    );
    // Priority-0 job evicts the oldest priority-2 job (cap:q:0) and takes its slot
    const urgentCb = vi.fn<() => void>();
    requestSatTileAsync(
      'clouds',
      'dark',
      'cap:urgent',
      0,
      true,
      6,
      mumbai.x,
      mumbai.y,
      0,
      urgentCb,
    );
    await flushAsync();
    await drainGates(activeGates);
    await flushAsync(16);
    expect(urgentCb).toHaveBeenCalledTimes(1);
    expect(evictedCb).not.toHaveBeenCalled();
    expect(droppedLowCb).not.toHaveBeenCalled();
  }, 15_000);

  it('registers baric-sat:// protocol idempotently and handles valid, cached, empty, invalid, and aborted requests', async () => {
    registerBaricSatProtocol();
    registerBaricSatProtocol(); // Idempotent second call
    expect(maplibreMock.addProtocol).toHaveBeenCalledTimes(1);
    expect(maplibreMock.handlers.has('baric-sat')).toBe(true);

    const handler = maplibreMock.handlers.get('baric-sat')!;
    const mumbai = latLonToTile(6, 20.0, 72.0);
    const cloudBlob = makeSolidTileBlob(256, 200, 200, 200, 255);

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      if (url.includes('/api/times')) {
        return new Response(JSON.stringify({ globalir: ['20261227.050000'] }), { status: 200 });
      }
      if (url.includes(`/${mumbai.x + 1}/`)) {
        return new Response('', { status: 404 });
      }
      return new Response(cloudBlob, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Invalid URLs return 1x1 empty bitmap without touching fetch
    const badUrls = [
      'https://example.com/tile.png',
      'baric-sat://unknown/dark/1/5/0/0',
      'baric-sat://clouds/sepia/1/5/0/0',
      'baric-sat://clouds/dark/1/15/0/0', // z > 14
      'baric-sat://clouds/dark/1/2/4/0', // x >= 2^2
      'baric-sat://clouds/dark/1/2/0/4', // y >= 2^2
    ];
    const badResults = await Promise.all(
      badUrls.map((url) => handler({ url }, new AbortController())),
    );
    for (const res of badResults) {
      expect(res.data.width).toBe(1);
      expect(res.data.height).toBe(1);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Valid URL fetches, caches, and returns 256x256 ImageBitmap
    const validUrl = `baric-sat://clouds/dark/7/6/${mumbai.x}/${mumbai.y}`;
    const first = await handler({ url: validUrl }, new AbortController());
    expect(first.data.width).toBe(256);
    expect(first.data.height).toBe(256);
    const callsAfterFirst = fetchMock.mock.calls.length;

    // Second request for same URL hits RAM cache with 0 network calls
    const second = await handler({ url: validUrl }, new AbortController());
    expect(second.data.width).toBe(256);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);

    // 404 verified-empty tile returns 1x1 empty bitmap and caches null for subsequent hits
    const emptyUrl = `baric-sat://clouds/dark/7/6/${mumbai.x + 1}/${mumbai.y}`;
    const emptyFirst = await handler({ url: emptyUrl }, new AbortController());
    expect(emptyFirst.data.width).toBe(1);
    const callsAfterEmpty = fetchMock.mock.calls.length;
    const emptySecond = await handler({ url: emptyUrl }, new AbortController());
    expect(emptySecond.data.width).toBe(1);
    expect(fetchMock.mock.calls.length).toBe(callsAfterEmpty);

    // Pre-aborted AbortController rejects with AbortError
    const aborted = new AbortController();
    aborted.abort();
    const uncachedUrl = `baric-sat://clouds/dark/7/6/${mumbai.x + 2}/${mumbai.y}`;
    await expect(handler({ url: uncachedUrl }, aborted)).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Prototype-chain mode names (e.g., "constructor") are rejected cleanly via Object.hasOwn
    const protoRes = await handler(
      { url: `baric-sat://constructor/dark/7/6/${mumbai.x}/${mumbai.y}` },
      new AbortController(),
    );
    expect(protoRes.data.width).toBe(1);

    // Regression: smoothEchoTopField preserves valid 2-pixel edge pairs (activeCnt === 1, within SPIKE_TOL)
    const pairGrid = new Uint8Array(25);
    pairGrid[2 * 5 + 2] = 85;
    pairGrid[2 * 5 + 3] = 80;
    const smoothedPair = smoothEchoTopField(pairGrid, 5);
    expect(smoothedPair[2 * 5 + 2]).toBeGreaterThan(70);
  });
});
