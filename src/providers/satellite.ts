import * as maplibregl from 'maplibre-gl';
import type { ResolvedTheme, SatelliteMode } from '../types/radar';
import { tileToGeoBounds, type GeoBounds } from './registry';

const REALEARTH_BASE = 'https://realearth.ssec.wisc.edu/tiles';
const REALEARTH_TIMES_URL =
  'https://realearth.ssec.wisc.edu/api/times?products=globalir,globalwv,globalvis-tsp,G19-ABI-FD-geo-color,G18-ABI-FD-geo-color';
const TILE_PX = 256;
const MAX_CACHE_ENTRIES = 160;
const TIMES_TTL_MS = 5 * 60 * 1000;

const GOES_EAST_FD_BOUNDS: GeoBounds = { west: -130, south: -62, east: -14, north: 64 };
const GOES_WEST_FD_BOUNDS: GeoBounds = { west: -180, south: -62, east: -76, north: 64 };
const GOES_WEST_DATELINE_BOUNDS: GeoBounds = { west: 152, south: -62, east: 180, north: 64 };

export type ActiveSatelliteMode = Exclude<SatelliteMode, 'off'>;

export interface SatelliteLayerSpec {
  mode: ActiveSatelliteMode;
  label: string;
  shortLabel: string;
  chipLabel: string;
  description: string;
  attribution: string;
  opacity: number;
  maxzoom: number;
}

export const SATELLITE_MODE_ORDER: ActiveSatelliteMode[] = [
  'clouds',
  'ir',
  'geocolor',
  'vis',
  'wv',
];

export const SATELLITE_LAYERS: Record<ActiveSatelliteMode, SatelliteLayerSpec> = {
  clouds: {
    mode: 'clouds',
    label: 'Global Cloud Cover (IR)',
    shortLabel: 'Clouds',
    chipLabel: 'IR',
    description:
      '24/7 clear-sky-transparent global cloud cover (GOES-19/18 · Meteosat · Himawari)',
    attribution: 'UW-Madison SSEC / NOAA GOES',
    opacity: 0.78,
    maxzoom: 7,
  },
  ir: {
    mode: 'ir',
    label: 'Enhanced IR (Cloud Tops)',
    shortLabel: 'Enh IR',
    chipLabel: 'Enh',
    description:
      'Color-enhanced IR cloud-top temperatures (−30°C to −80°C) with transparent clear skies',
    attribution: 'UW-Madison SSEC / NOAA GOES',
    opacity: 0.8,
    maxzoom: 7,
  },
  geocolor: {
    mode: 'geocolor',
    label: 'GOES GeoColor (Day/Night)',
    shortLabel: 'GeoColor',
    chipLabel: 'Geo',
    description:
      'Daytime true-color clouds & nighttime low fog/stratus vs high ice (GOES-19/18 + Global IR)',
    attribution: 'NOAA GOES-19/18 · CIRA / SSEC',
    opacity: 0.82,
    maxzoom: 7,
  },
  vis: {
    mode: 'vis',
    label: 'Visible (Daytime)',
    shortLabel: 'Visible',
    chipLabel: 'Vis',
    description:
      'Sunlit global visible cloud texture (automatically transparent on night hemisphere)',
    attribution: 'UW-Madison SSEC / NOAA GOES',
    opacity: 0.82,
    maxzoom: 7,
  },
  wv: {
    mode: 'wv',
    label: 'Water Vapor (6.2 µm)',
    shortLabel: 'Water Vapor',
    chipLabel: 'WV',
    description:
      'Global upper-tropospheric moisture plumes, jet-stream troughs & dry slots',
    attribution: 'UW-Madison SSEC / NOAA GOES',
    opacity: 0.72,
    maxzoom: 7,
  },
};

// Reusable 1x1 transparent ImageData so empty/night/out-of-domain tiles resolve in <0.1ms
let emptyImageData: ImageData | null = null;
function createEmptyBitmap(): Promise<ImageBitmap> {
  if (!emptyImageData) {
    emptyImageData = new ImageData(1, 1);
  }
  return createImageBitmap(emptyImageData);
}

// Cache raw styled RGBA buffers (256 KB max each; null = empty tile) so MapLibre gets a fresh
// zero-copy ImageBitmap in <1ms with ZERO slow PNG encoding/decoding on the main thread!
const rgbaCache = new Map<string, Uint8ClampedArray | null>();
let protocolRegistered = false;

// Exact synchronous RealEarth product timestamps (`YYYYMMDD/HHMMSS`) so adjacent tiles ALWAYS
// match the exact same satellite scan (prevents RealEarth CDN stale-cache seams!).
const latestProductTimes = new Map<string, string>();
let timesFetchedAtMs = 0;
let timesInflight: Promise<void> | null = null;

async function ensureLatestSatelliteTimes(force = false): Promise<void> {
  if (!force && latestProductTimes.size > 0 && Date.now() - timesFetchedAtMs < TIMES_TTL_MS) {
    return;
  }
  if (timesInflight) return timesInflight;
  timesInflight = (async () => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(REALEARTH_TIMES_URL, { mode: 'cors', signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return;
      const json = (await res.json()) as Record<string, string[]>;
      for (const [prod, list] of Object.entries(json)) {
        if (Array.isArray(list) && list.length > 0) {
          const latest = list[list.length - 1]; // e.g. "20261225.040000"
          if (typeof latest === 'string' && latest.includes('.')) {
            latestProductTimes.set(prod, latest.replace('.', '/'));
          }
        }
      }
      timesFetchedAtMs = Date.now();
    } catch {
      // Graceful fallback to un-timestamped RealEarth endpoint if /api/times is unreachable
    } finally {
      timesInflight = null;
    }
  })();
  return timesInflight;
}

function buildRealEarthTileUrl(product: string, z: number, x: number, y: number): string {
  const stamp = latestProductTimes.get(product);
  return stamp
    ? `${REALEARTH_BASE}/${product}/${stamp}/${z}/${x}/${y}.png`
    : `${REALEARTH_BASE}/${product}/${z}/${x}/${y}.png`;
}

function intersects(a: GeoBounds, b: GeoBounds): boolean {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function evictCacheIfNeeded(): void {
  while (rgbaCache.size > MAX_CACHE_ENTRIES) {
    const oldest = rgbaCache.keys().next().value;
    if (!oldest) break;
    rgbaCache.delete(oldest);
  }
}

// Single reusable offscreen canvas for fast CPU pixel readback (avoids per-tile GC churn)
let readCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
let readCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;

function getReadContext(): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null {
  if (readCtx) return readCtx;
  if (typeof OffscreenCanvas !== 'undefined') {
    readCanvas = new OffscreenCanvas(TILE_PX, TILE_PX);
    readCtx = readCanvas.getContext('2d', { willReadFrequently: true });
  } else {
    const c = document.createElement('canvas');
    c.width = TILE_PX;
    c.height = TILE_PX;
    readCanvas = c;
    readCtx = c.getContext('2d', { willReadFrequently: true });
  }
  return readCtx;
}

async function fetchTilePixels(
  url: string,
  signal?: AbortSignal,
): Promise<Uint8ClampedArray | null> {
  try {
    const res = await fetch(url, { mode: 'cors', signal });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size < 140) return null; // RealEarth empty transparent tile is 102 bytes
    const bmp = await createImageBitmap(blob);
    const ctx = getReadContext();
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.clearRect(0, 0, TILE_PX, TILE_PX);
    ctx.drawImage(bmp, 0, 0, TILE_PX, TILE_PX);
    bmp.close();
    return ctx.getImageData(0, 0, TILE_PX, TILE_PX).data;
  } catch {
    return null;
  }
}

async function rgbaToBitmap(rgba: Uint8ClampedArray): Promise<ImageBitmap> {
  const copy = new Uint8ClampedArray(rgba);
  return createImageBitmap(new ImageData(copy, TILE_PX, TILE_PX));
}

/**
 * Mode 1: Natural 24/7 Cloud Cover from uniform global monochrome IR (`globalir`).
 * Clear warm land/ocean (lum <= 94) keys cleanly to alpha = 0 and cold winter terrain stays
 * feather-light so real clouds sweep naturally across the globe without competing with radar.
 */
function styleNaturalClouds(
  src: Uint8ClampedArray,
  theme: ResolvedTheme,
): { rgba: Uint8ClampedArray; hasOpaque: boolean } {
  const out = new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
  const isDark = theme === 'dark';
  let hasOpaque = false;

  for (let i = 0; i < src.length; i += 4) {
    const sa = src[i + 3];
    if (sa < 12) continue;
    const lum = src[i]; // globalir is pure monochrome (R=G=B)
    if (lum <= 94) continue;

    // Soft curve: keeps thin low clouds/cold ground whisper-subtle while thick storm clouds read crisp
    const rawT = smoothstep(94, 204, lum);
    if (rawT < 0.015) continue;
    const density = Math.pow(rawT, 1.12);
    hasOpaque = true;

    if (isDark) {
      out[i] = Math.round(lerp(178, 246, density));
      out[i + 1] = Math.round(lerp(198, 251, density));
      out[i + 2] = Math.round(lerp(224, 255, density));
      out[i + 3] = Math.round(density * 194 * (sa / 255));
    } else {
      // Cool atmospheric overcast slate-blue clouds cleanly readable over light basemap
      out[i] = Math.round(lerp(116, 60, density));
      out[i + 1] = Math.round(lerp(134, 76, density));
      out[i + 2] = Math.round(lerp(158, 102, density));
      out[i + 3] = Math.round(density * 182 * (sa / 255));
    }
  }
  return { rgba: out, hasOpaque };
}

/**
 * Mode 2: Meteorologist Enhanced IR Cloud-Top Temperatures (`globalir`).
 * Clear skies remain 100% transparent; warm/mid clouds render in translucent silver-white,
 * transitioning through cyan -> cobalt -> emerald -> gold -> orange -> crimson -> magenta
 * on progressively colder convective cloud tops (-30°C down to -80°C).
 */
function styleEnhancedIr(
  src: Uint8ClampedArray,
  theme: ResolvedTheme,
): { rgba: Uint8ClampedArray; hasOpaque: boolean } {
  const out = new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
  const isDark = theme === 'dark';
  let hasOpaque = false;

  for (let i = 0; i < src.length; i += 4) {
    const sa = src[i + 3];
    if (sa < 12) continue;
    const lum = src[i];
    if (lum <= 96) continue;

    const aScale = sa / 255;
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;

    if (lum < 152) {
      // Low & mid-level clouds (+5°C to -28°C): translucent natural cloud deck
      const f = smoothstep(96, 152, lum);
      if (f < 0.015) continue;
      const d = Math.pow(f, 1.05);
      if (isDark) {
        r = lerp(176, 224, d);
        g = lerp(194, 236, d);
        b = lerp(218, 248, d);
        a = lerp(0, 148, d);
      } else {
        r = lerp(124, 92, d);
        g = lerp(140, 110, d);
        b = lerp(164, 134, d);
        a = lerp(0, 148, d);
      }
    } else if (lum < 170) {
      // Cold cirrus / frontal shield (-30°C to -42°C): cyan -> cobalt blue
      const f = (lum - 152) / 18;
      r = lerp(56, 37, f);
      g = lerp(189, 99, f);
      b = lerp(248, 235, f);
      a = lerp(168, 204, f);
    } else if (lum < 186) {
      // Deep cold cloud tops (-42°C to -54°C): emerald -> vivid gold
      const f = (lum - 170) / 16;
      r = lerp(16, 242, f);
      g = lerp(185, 198, f);
      b = lerp(129, 24, f);
      a = lerp(204, 222, f);
    } else if (lum < 202) {
      // Intense convective tops (-54°C to -66°C): vivid orange -> crimson red
      const f = (lum - 186) / 16;
      r = lerp(249, 220, f);
      g = lerp(115, 34, f);
      b = lerp(22, 46, f);
      a = lerp(222, 236, f);
    } else {
      // Extreme overshooting tops (< -66°C): hot magenta -> icy white-pink core
      const f = clamp01((lum - 202) / 26);
      r = lerp(224, 255, f);
      g = lerp(54, 235, f);
      b = lerp(236, 252, f);
      a = lerp(236, 246, f);
    }

    hasOpaque = true;
    out[i] = Math.round(r);
    out[i + 1] = Math.round(g);
    out[i + 2] = Math.round(b);
    out[i + 3] = Math.round(a * aScale);
  }
  return { rgba: out, hasOpaque };
}

/**
 * Mode 3: CIRA GOES-19 / GOES-18 GeoColor (true-color daytime, pale-blue liquid fog vs crisp
 * white high ice at night). Softly keys deep black night ocean so coastlines stay crisp.
 */
function styleGeoColor(
  src: Uint8ClampedArray,
  theme: ResolvedTheme,
): { rgba: Uint8ClampedArray; hasOpaque: boolean } {
  const out = new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
  const isDark = theme === 'dark';
  let hasOpaque = false;

  for (let i = 0; i < src.length; i += 4) {
    const sa = src[i + 3];
    if (sa < 12) continue;
    const r = src[i];
    const g = src[i + 1];
    const b = src[i + 2];
    const maxCh = Math.max(r, g, b);

    if (maxCh < 18) continue;

    const visFactor = smoothstep(18, 78, maxCh);
    const minFloor = isDark ? 0.12 : 0.05;
    const alpha = Math.round(lerp(minFloor, 0.9, visFactor) * sa);
    if (alpha < 6) continue;

    hasOpaque = true;
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = alpha;
  }
  return { rgba: out, hasOpaque };
}

/**
 * Mode 4: Daytime Global Visible (`globalvis-tsp`, night hemisphere natively transparent).
 * Keys dark sunlit ocean/surface softly so bright white cloud structure pops over the basemap.
 */
function styleVisible(
  src: Uint8ClampedArray,
  theme: ResolvedTheme,
): { rgba: Uint8ClampedArray; hasOpaque: boolean } {
  const out = new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
  const isDark = theme === 'dark';
  let hasOpaque = false;

  for (let i = 0; i < src.length; i += 4) {
    const sa = src[i + 3];
    if (sa < 16) continue;
    const lum = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
    if (lum < 34) continue;

    const t = smoothstep(34, 188, lum);
    if (t < 0.02) continue;
    const d = Math.pow(t, 0.9);
    hasOpaque = true;

    if (isDark) {
      out[i] = Math.round(lerp(180, 250, d));
      out[i + 1] = Math.round(lerp(196, 252, d));
      out[i + 2] = Math.round(lerp(218, 255, d));
      out[i + 3] = Math.round(d * 216 * (sa / 255));
    } else {
      out[i] = Math.round(lerp(110, 56, d));
      out[i + 1] = Math.round(lerp(128, 72, d));
      out[i + 2] = Math.round(lerp(150, 96, d));
      out[i + 3] = Math.round(d * 192 * (sa / 255));
    }
  }
  return { rgba: out, hasOpaque };
}

/**
 * Mode 5: Global Upper-Level Water Vapor (`globalwv`, 6.2 µm).
 * Renders dry upper-level troughs/subsidence in warm amber-copper and rich atmospheric
 * moisture plumes & jet-stream cirrus in luminous teal-cyan-white.
 */
function styleWaterVapor(
  src: Uint8ClampedArray,
  theme: ResolvedTheme,
): { rgba: Uint8ClampedArray; hasOpaque: boolean } {
  const out = new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
  const isDark = theme === 'dark';
  let hasOpaque = false;

  for (let i = 0; i < src.length; i += 4) {
    const sa = src[i + 3];
    if (sa < 12) continue;
    const lum = src[i];
    const aScale = sa / 255;

    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;

    if (lum < 114) {
      const f = clamp01((lum - 74) / 40);
      r = lerp(176, 178, f);
      g = lerp(82, 128, f);
      b = lerp(26, 66, f);
      a = lerp(isDark ? 148 : 136, isDark ? 82 : 76, f);
    } else if (lum < 138) {
      const f = (lum - 114) / 24;
      r = lerp(92, 34, f);
      g = lerp(118, 146, f);
      b = lerp(152, 198, f);
      a = lerp(isDark ? 84 : 78, isDark ? 150 : 140, f);
    } else if (lum < 172) {
      const f = (lum - 138) / 34;
      r = lerp(34, 152, f);
      g = lerp(156, 228, f);
      b = lerp(206, 252, f);
      a = lerp(isDark ? 152 : 142, isDark ? 208 : 192, f);
    } else {
      const f = clamp01((lum - 172) / 34);
      r = lerp(152, 248, f);
      g = lerp(228, 252, f);
      b = lerp(252, 255, f);
      a = lerp(isDark ? 208 : 192, isDark ? 230 : 210, f);
    }

    hasOpaque = true;
    out[i] = Math.round(r);
    out[i + 1] = Math.round(g);
    out[i + 2] = Math.round(b);
    out[i + 3] = Math.round(a * aScale);
  }
  return { rgba: out, hasOpaque };
}

/**
 * Builds a MapLibre raster tile URL template for Baric's global cloud & satellite protocol.
 */
export function buildBaricSatTileUrl(
  mode: ActiveSatelliteMode,
  theme: ResolvedTheme,
  bucket: number,
): string {
  return `baric-sat://${mode}/${theme}/${bucket}/{z}/{x}/{y}`;
}

/**
 * Registers the `baric-sat://` custom MapLibre protocol once.
 * Queries UW-Madison SSEC RealEarth's exact latest scan timestamps so adjacent tiles are 100%
 * synchronous & seamless, keys clear skies transparently, and returns zero-PNG ImageBitmaps
 * directly to MapLibre's GPU uploader in <1ms per tile.
 */
export function registerBaricSatProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;

  maplibregl.addProtocol(
    'baric-sat',
    async (params, abortController): Promise<{ data: ImageBitmap }> => {
      const match =
        /^baric-sat:\/\/(clouds|ir|geocolor|vis|wv)\/(dark|light)\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(
          params.url,
        );
      if (!match) return { data: await createEmptyBitmap() };

      const mode = match[1] as ActiveSatelliteMode;
      const theme = match[2] as ResolvedTheme;
      const bucket = match[3];
      const z = Number(match[4]);
      const x = Number(match[5]);
      const y = Number(match[6]);

      const cacheKey = `${mode}/${theme}/${bucket}/${z}/${x}/${y}`;
      if (rgbaCache.has(cacheKey)) {
        const hit = rgbaCache.get(cacheKey);
        return { data: hit ? await rgbaToBitmap(hit) : await createEmptyBitmap() };
      }

      // Synchronize exact RealEarth product timestamps once per TTL so every tile comes from the same scan
      await ensureLatestSatelliteTimes();
      const signal = abortController.signal;
      if (signal.aborted) return { data: await createEmptyBitmap() };

      let styled: { rgba: Uint8ClampedArray; hasOpaque: boolean } | null = null;

      if (mode === 'clouds' || mode === 'ir') {
        const pixels = await fetchTilePixels(
          buildRealEarthTileUrl('globalir', z, x, y),
          signal,
        );
        if (pixels) {
          styled =
            mode === 'clouds'
              ? styleNaturalClouds(pixels, theme)
              : styleEnhancedIr(pixels, theme);
        }
      } else if (mode === 'vis') {
        const pixels = await fetchTilePixels(
          buildRealEarthTileUrl('globalvis-tsp', z, x, y),
          signal,
        );
        if (pixels) {
          styled = styleVisible(pixels, theme);
        }
      } else if (mode === 'wv') {
        const pixels = await fetchTilePixels(
          buildRealEarthTileUrl('globalwv', z, x, y),
          signal,
        );
        if (pixels) {
          styled = styleWaterVapor(pixels, theme);
        }
      } else if (mode === 'geocolor') {
        const bounds = tileToGeoBounds(z, x, y);
        const candidates: string[] = [];
        if (intersects(bounds, GOES_EAST_FD_BOUNDS)) {
          candidates.push(buildRealEarthTileUrl('G19-ABI-FD-geo-color', z, x, y));
        }
        if (
          intersects(bounds, GOES_WEST_FD_BOUNDS) ||
          intersects(bounds, GOES_WEST_DATELINE_BOUNDS)
        ) {
          candidates.push(buildRealEarthTileUrl('G18-ABI-FD-geo-color', z, x, y));
        }

        let goesPixels: Uint8ClampedArray | null = null;
        for (const url of candidates) {
          goesPixels = await fetchTilePixels(url, signal);
          if (goesPixels) break;
        }

        if (goesPixels) {
          styled = styleGeoColor(goesPixels, theme);
        } else {
          // Seamless global coverage outside GOES-19/18 disk (Europe, Asia, Africa, Indian Ocean)
          const globalIr = await fetchTilePixels(
            buildRealEarthTileUrl('globalir', z, x, y),
            signal,
          );
          if (globalIr) {
            styled = styleNaturalClouds(globalIr, theme);
          }
        }
      }

      if (!styled || !styled.hasOpaque) {
        rgbaCache.set(cacheKey, null);
        evictCacheIfNeeded();
        return { data: await createEmptyBitmap() };
      }

      rgbaCache.set(cacheKey, styled.rgba);
      evictCacheIfNeeded();
      return { data: await rgbaToBitmap(styled.rgba) };
    },
  );
}

export function clearBaricSatCache(): void {
  rgbaCache.clear();
  latestProductTimes.clear();
  timesFetchedAtMs = 0;
}
