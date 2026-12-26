import * as maplibregl from 'maplibre-gl';
import type { ResolvedTheme, SatelliteMode } from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { tileToGeoBounds, type GeoBounds } from './registry';

const REALEARTH_BASE = 'https://realearth.ssec.wisc.edu/tiles';
const TILE_PX = 256;
const MAX_CACHE_ENTRIES = 260;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const MAX_CONCURRENT_FETCHES = 6;
const MAX_QUEUE_SIZE = 72;

// Geographic domains for multi-constellation geostationary routing
const GOES_EAST_CONUS_BOUNDS: GeoBounds = { west: -124, south: 17, east: -62, north: 50 };
const GOES_WEST_CONUS_BOUNDS: GeoBounds = { west: -158, south: 17, east: -102, north: 52 };
const GOES_EAST_FD_BOUNDS: GeoBounds = { west: -130, south: -62, east: -18, north: 64 };
const GOES_WEST_FD_BOUNDS: GeoBounds = { west: -180, south: -62, east: -76, north: 64 };
const GOES_WEST_DATELINE_BOUNDS: GeoBounds = { west: 168, south: -62, east: 180, north: 64 };
const HIMAWARI_FD_BOUNDS: GeoBounds = { west: 82, south: -60, east: 180, north: 60 };
const HIMAWARI_DATELINE_BOUNDS: GeoBounds = { west: -180, south: -60, east: -162, north: 60 };
const METEOSAT_FD_BOUNDS: GeoBounds = { west: -48, south: -58, east: 58, north: 62 };

const CATALOG_PRODUCTS = [
  'globalir',
  'globalwv',
  'globalvis-tsp',
  'G19-ABI-CONUS-geo-color',
  'G18-ABI-CONUS-geo-color',
  'G19-ABI-FD-geo-color',
  'G18-ABI-FD-geo-color',
  'G19-ABI-CONUS-BAND13',
  'G18-ABI-CONUS-BAND13',
  'G19-ABI-FD-BAND13',
  'G18-ABI-FD-BAND13',
  'G19-ABI-CONUS-BAND08',
  'G18-ABI-CONUS-BAND08',
  'G19-ABI-FD-BAND08',
  'G18-ABI-FD-BAND08',
  'G19-ABI-CONUS-BAND02',
  'G18-ABI-CONUS-BAND02',
  'G19-ABI-CONUS-night-microphysics',
  'G18-ABI-CONUS-night-microphysics',
  'G19-ABI-FD-night-microphysics',
  'G18-ABI-FD-night-microphysics',
  'G19-ABI-CONUS-convection',
  'G18-ABI-CONUS-convection',
  'G19-ABI-FD-convection',
  'G18-ABI-FD-convection',
  'G19-ABI-CONUS-fire-temperature-awips',
  'G18-ABI-CONUS-fire-temperature-awips',
  'G19-ABI-FD-fire-temperature-awips',
  'G18-ABI-FD-fire-temperature-awips',
  'G19-ABI-CONUS-airmass',
  'G18-ABI-CONUS-airmass',
  'G19-ABI-FD-airmass',
  'G18-ABI-FD-airmass',
  'HIMAWARI-true-color',
  'HIMAWARI-B13',
  'HIMAWARI-B08',
  'HIMAWARI-B03',
  'HIMAWARI-night-microphysics',
  'HIMAWARI-convection',
  'HIMAWARI-fire-temperature-awips',
  'HIMAWARI-airmass',
  'Met11-SEVIRI-FD-BAND01',
  'Met11-SEVIRI-FD-BAND09',
] as const;

const REALEARTH_TIMES_URL = `https://realearth.ssec.wisc.edu/api/times?products=${CATALOG_PRODUCTS.join(',')}`;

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
  proOnly?: boolean;
}

export const SATELLITE_MODE_ORDER: ActiveSatelliteMode[] = [
  'clouds',
  'ir',
  'geocolor',
  'vis',
  'wv',
];

export const SATELLITE_PRO_MODES: ActiveSatelliteMode[] = [
  'night-fog',
  'convection',
  'fire',
  'airmass',
];

export const SATELLITE_LAYERS: Record<ActiveSatelliteMode, SatelliteLayerSpec> = {
  clouds: {
    mode: 'clouds',
    label: 'Global Cloud Cover (IR)',
    shortLabel: 'Clouds',
    chipLabel: 'IR',
    description:
      'Timeline-synced 24/7 clear-sky-transparent clouds (GOES-19/18 5m · Himawari-9 · Global IR)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.8,
    maxzoom: 7,
  },
  ir: {
    mode: 'ir',
    label: 'Enhanced IR (Cloud Tops)',
    shortLabel: 'Enh IR',
    chipLabel: 'Enh',
    description:
      'Animated IR cloud-top temperatures (−30°C to −80°C) synced to timeline (GOES · Himawari · Global)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.82,
    maxzoom: 7,
  },
  geocolor: {
    mode: 'geocolor',
    label: 'Global GeoColor (Day/Night)',
    shortLabel: 'GeoColor',
    chipLabel: 'Geo',
    description:
      'Animated daytime true-color & nighttime clouds (GOES-19/18 5m · Himawari-9 True Color · Meteosat)',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · EUMETSAT · CIRA/SSEC',
    opacity: 0.84,
    maxzoom: 7,
  },
  vis: {
    mode: 'vis',
    label: 'Visible (Daytime)',
    shortLabel: 'Visible',
    chipLabel: 'Vis',
    description:
      'Animated sunlit cloud texture (GOES 5m CONUS · Himawari 10m · Meteosat · transparent at night)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.84,
    maxzoom: 7,
  },
  wv: {
    mode: 'wv',
    label: 'Water Vapor (6.2 µm)',
    shortLabel: 'Water Vapor',
    chipLabel: 'WV',
    description:
      'Animated upper-tropospheric moisture plumes, jet-stream troughs & dry slots (GOES · Himawari · Global)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.74,
    maxzoom: 7,
  },
  'night-fog': {
    mode: 'night-fog',
    label: 'Night Microphysics (Fog)',
    shortLabel: 'Night Fog',
    chipLabel: 'Fog',
    description:
      'Pro RGB separating low stratus & valley fog (aqua-teal) from mid clouds (green) and high ice (red-magenta)',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.82,
    maxzoom: 7,
    proOnly: true,
  },
  convection: {
    mode: 'convection',
    label: 'Day Convection RGB',
    shortLabel: 'Convection',
    chipLabel: 'Conv',
    description:
      'Pro daytime RGB lighting up severe updrafts and small-ice overshooting tops in vivid yellow-orange',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.84,
    maxzoom: 7,
    proOnly: true,
  },
  fire: {
    mode: 'fire',
    label: 'Fire & Hotspots RGB',
    shortLabel: 'Fire/Smoke',
    chipLabel: 'Fire',
    description:
      'Pro shortwave-IR RGB highlighting active wildfire & thermal hotspots in glowing red-yellow through smoke',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.88,
    maxzoom: 7,
    proOnly: true,
  },
  airmass: {
    mode: 'airmass',
    label: 'Air Mass RGB',
    shortLabel: 'Air Mass',
    chipLabel: 'Air',
    description:
      'Pro synoptic RGB revealing jet streaks, stratospheric PV intrusions (orange-red) & polar vs tropical air',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.76,
    maxzoom: 7,
    proOnly: true,
  },
};

export interface SatelliteCatalogEntry {
  stamp: string; // YYYYMMDD/HHMMSS
  ms: number;
}

export interface CachedSatTile {
  rgba: Uint8ClampedArray | null; // null = verified transparent/empty tile
  lastUsed: number;
}

// Parsed timestamp catalog per RealEarth product (sorted ascending by ms)
const productCatalog = new Map<string, SatelliteCatalogEntry[]>();
let catalogFetchedAtMs = 0;
let catalogFailedUntilMs = 0;
let catalogInflight: Promise<void> | null = null;
const catalogListeners = new Set<() => void>();

// LRU cache of styled RGBA tile buffers keyed by `${mode}/${theme}/${slotKey}/${z}/${x}/${y}`
const styledCache = new Map<string, CachedSatTile>();
let useCounter = 0;
let clearGeneration = 0;

const MAX_FAILED_RETRY_ENTRIES = 256;
const failedTileRetryUntil = new Map<string, number>();

function recordSatTileFailure(key: string): void {
  if (failedTileRetryUntil.has(key)) failedTileRetryUntil.delete(key);
  failedTileRetryUntil.set(key, Date.now() + 5_000);
  if (failedTileRetryUntil.size > MAX_FAILED_RETRY_ENTRIES) {
    const now = Date.now();
    for (const [k, exp] of failedTileRetryUntil.entries()) {
      if (exp <= now) failedTileRetryUntil.delete(k);
    }
    while (failedTileRetryUntil.size > MAX_FAILED_RETRY_ENTRIES) {
      const oldest = failedTileRetryUntil.keys().next().value;
      if (!oldest) break;
      failedTileRetryUntil.delete(oldest);
    }
  }
}

// In-flight & priority-queued tile jobs (polite max concurrency against RealEarth)
interface SatQueueJob {
  key: string;
  mode: ActiveSatelliteMode;
  theme: ResolvedTheme;
  targetMs: number;
  isLive: boolean;
  z: number;
  x: number;
  y: number;
  priority: number; // 0 = active visible frame, 1 = adjacent/blend frame, 2 = loop lookahead
  generation: number;
  callbacks: Set<() => void>;
}

const pendingJobs = new Map<string, SatQueueJob>();
const queuedJobs: SatQueueJob[] = [];
let activeFetchCount = 0;
let queueGeneration = 0;

// Reusable 1x1 transparent ImageData for legacy protocol compatibility
let emptyImageData: ImageData | null = null;
function createEmptyBitmap(): Promise<ImageBitmap> {
  if (!emptyImageData) {
    emptyImageData = new ImageData(1, 1);
  }
  return createImageBitmap(emptyImageData);
}

let protocolRegistered = false;

function parseRealEarthStamp(raw: string): SatelliteCatalogEntry | null {
  // Expected format: "YYYYMMDD.HHMMSS"
  const m = /^(\d{4})(\d{2})(\d{2})\.(\d{2})(\d{2})(\d{2})$/.exec(raw);
  if (!m) return null;
  const ms = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  );
  if (!Number.isFinite(ms)) return null;
  return {
    stamp: `${m[1]}${m[2]}${m[3]}/${m[4]}${m[5]}${m[6]}`,
    ms,
  };
}

/**
 * Fetches & caches exact RealEarth scan timestamp lists across GOES-19/18, Himawari-9,
 * Meteosat-11, and Global products so animated satellite tiles align to exact scan boundaries.
 */
export async function ensureSatelliteCatalog(force = false): Promise<void> {
  const now = Date.now();
  if (!force && productCatalog.size > 0 && now - catalogFetchedAtMs < CATALOG_TTL_MS) {
    return;
  }
  if (!force && now < catalogFailedUntilMs) {
    return;
  }
  if (catalogInflight) return catalogInflight;

  catalogInflight = (async () => {
    try {
      const res = await fetchWithTimeout(REALEARTH_TIMES_URL, { mode: 'cors' }, 6_500);
      if (!res.ok) {
        catalogFailedUntilMs = Date.now() + 30_000;
        return;
      }
      const json = await safeParseJson<Record<string, unknown>>(res);
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        catalogFailedUntilMs = Date.now() + 30_000;
        return;
      }
      let populated = 0;
      for (const [prod, list] of Object.entries(json)) {
        if (!Array.isArray(list) || list.length === 0) continue;
        // Keep the latest ~48 entries (~4-8h of 5-10m scans or 48h of hourly) for fast binary search
        const tail = list.slice(-48);
        const parsed: SatelliteCatalogEntry[] = [];
        for (const item of tail) {
          if (typeof item !== 'string') continue;
          const entry = parseRealEarthStamp(item);
          if (entry) parsed.push(entry);
        }
        if (parsed.length > 0) {
          parsed.sort((a, b) => a.ms - b.ms);
          productCatalog.set(prod, parsed);
          populated++;
        }
      }
      if (populated > 0) {
        catalogFetchedAtMs = Date.now();
        catalogFailedUntilMs = 0;
        for (const cb of catalogListeners) {
          try {
            cb();
          } catch {
            // ignore listener errors
          }
        }
      } else {
        catalogFailedUntilMs = Date.now() + 30_000;
      }
    } catch {
      // Graceful fallback to un-timestamped latest RealEarth URL with polite backoff
      catalogFailedUntilMs = Date.now() + 30_000;
    } finally {
      catalogInflight = null;
    }
  })();

  return catalogInflight;
}

export function onSatelliteCatalogUpdate(cb: () => void): () => void {
  catalogListeners.add(cb);
  return () => {
    catalogListeners.delete(cb);
  };
}

export function isSatelliteCatalogReady(): boolean {
  return productCatalog.size > 0;
}

/**
 * Returns the latest available scan timestamp (UTC ms) for GOES-19 CONUS or Global IR.
 */
export function getLatestSatelliteScanMs(): number | null {
  const conus = productCatalog.get('G19-ABI-CONUS-geo-color');
  if (conus && conus.length > 0) return conus[conus.length - 1].ms;
  const global = productCatalog.get('globalir');
  if (global && global.length > 0) return global[global.length - 1].ms;
  return null;
}

/**
 * Resolves the exact RealEarth timestamp (`YYYYMMDD/HHMMSS`) nearest to `targetMs`.
 * When `isLive` is true (or `targetMs` is newer than the latest scan), returns the freshest scan.
 */
function resolveProductStamp(
  product: string,
  targetMs: number,
  isLive: boolean,
): string | null {
  const list = productCatalog.get(product);
  if (!list || list.length === 0) return null;
  if (isLive || targetMs >= list[list.length - 1].ms) {
    return list[list.length - 1].stamp;
  }
  if (targetMs <= list[0].ms) {
    return list[0].stamp;
  }

  // Binary search for closest timestamp
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].ms < targetMs) lo = mid + 1;
    else hi = mid;
  }
  const candA = list[lo];
  const candB = lo > 0 ? list[lo - 1] : candA;
  return Math.abs(candA.ms - targetMs) <= Math.abs(candB.ms - targetMs)
    ? candA.stamp
    : candB.stamp;
}

function buildRealEarthTileUrl(
  product: string,
  targetMs: number,
  isLive: boolean,
  z: number,
  x: number,
  y: number,
): string {
  const stamp = resolveProductStamp(product, targetMs, isLive);
  return stamp
    ? `${REALEARTH_BASE}/${product}/${stamp}/${z}/${x}/${y}.png`
    : `${REALEARTH_BASE}/${product}/${z}/${x}/${y}.png`;
}

/**
 * Canonical deduplicated time-slot key for a timeline frame so adjacent radar frames
 * mapping to the same 10-minute satellite scan share 100% of cached tiles & GPU textures.
 * The LIVE frame gets its own `'live:<bucket>'` slot so it always pulls the freshest 5m CONUS scan!
 */
export function buildSatelliteSlotKey(
  targetMs: number,
  isLive: boolean,
  refreshBucket: number,
): string {
  if (isLive) return `live:${refreshBucket}`;
  // Snap historical frames to 10-minute buckets (matches GOES FD & Himawari 10m cadence
  // while cutting total loop HTTP requests ~40% vs 5m and keeping 60fps crossfades silky!)
  const bucket10m = Math.round(targetMs / (10 * 60 * 1000)) * 10;
  return `t:${bucket10m}`;
}

export function buildSatCacheKey(
  mode: ActiveSatelliteMode,
  theme: ResolvedTheme,
  slotKey: string,
  z: number,
  x: number,
  y: number,
): string {
  return `${mode}/${theme}/${slotKey}/${z}/${x}/${y}`;
}

function intersects(a: GeoBounds, b: GeoBounds): boolean {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}

function clamp01(v: number): number {
  return !Number.isFinite(v) || v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (span === 0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / span);
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function setStyledCache(key: string, rgba: Uint8ClampedArray | null): void {
  if (styledCache.has(key)) styledCache.delete(key);
  styledCache.set(key, { rgba, lastUsed: ++useCounter });
  while (styledCache.size > MAX_CACHE_ENTRIES) {
    const oldest = styledCache.keys().next().value;
    if (!oldest) break;
    styledCache.delete(oldest);
  }
}

// Single reusable offscreen canvas for fast CPU pixel readback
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

interface RawTileResult {
  pixels: Uint8ClampedArray;
  opaqueRatio: number;
}

interface RawTileFetchOutcome {
  result: RawTileResult | null;
  ok: boolean;
}

// Per-URL raw tile deduplication (in-flight + short LRU) so adjacent timeline frames resolving
// to the same Full Disk / Global / Himawari scan NEVER trigger duplicate RealEarth fetches!
const MAX_RAW_TILE_CACHE = 96;
const rawTileCache = new Map<string, RawTileResult | null>();
const rawTileInflight = new Map<
  string,
  { token: object; promise: Promise<RawTileFetchOutcome>; signal?: AbortSignal }
>();

function setRawTileCache(url: string, val: RawTileResult | null): void {
  if (rawTileCache.has(url)) rawTileCache.delete(url);
  rawTileCache.set(url, val);
  while (rawTileCache.size > MAX_RAW_TILE_CACHE) {
    const oldest = rawTileCache.keys().next().value;
    if (!oldest) break;
    rawTileCache.delete(oldest);
  }
}

async function fetchTilePixels(
  url: string,
  signal?: AbortSignal,
): Promise<RawTileFetchOutcome> {
  if (rawTileCache.has(url)) {
    const hit = rawTileCache.get(url) ?? null;
    // Refresh LRU position
    rawTileCache.delete(url);
    rawTileCache.set(url, hit);
    return { result: hit, ok: true };
  }
  const inflight = rawTileInflight.get(url);
  if (inflight && !inflight.signal?.aborted) {
    return inflight.promise;
  }

  const reqGen = clearGeneration;
  const token = {};
  const task = (async (): Promise<RawTileFetchOutcome> => {
    try {
      const res = await fetchWithTimeout(url, { mode: 'cors', signal }, 10_000);
      if (!res.ok) {
        const verifiedEmpty = res.status === 404;
        if (verifiedEmpty && reqGen === clearGeneration) setRawTileCache(url, null);
        return { result: null, ok: verifiedEmpty };
      }
      const blob = await res.blob();
      if (blob.size < 140) {
        if (reqGen === clearGeneration) setRawTileCache(url, null);
        return { result: null, ok: true }; // RealEarth empty transparent tile is 102 bytes
      }
      const bmp = await createImageBitmap(blob);
      let pixels: Uint8ClampedArray;
      try {
        const ctx = getReadContext();
        if (!ctx) {
          return { result: null, ok: false };
        }
        ctx.clearRect(0, 0, TILE_PX, TILE_PX);
        ctx.drawImage(bmp, 0, 0, TILE_PX, TILE_PX);
        pixels = ctx.getImageData(0, 0, TILE_PX, TILE_PX).data;
      } finally {
        bmp.close();
      }

      // Fast sampled coverage check (16x16 grid = 256 samples) to detect partial sector edges
      let opaqueCount = 0;
      for (let py = 8; py < TILE_PX; py += 16) {
        for (let px = 8; px < TILE_PX; px += 16) {
          if (pixels[(py * TILE_PX + px) * 4 + 3] >= 16) {
            opaqueCount++;
          }
        }
      }
      if (opaqueCount === 0) {
        if (reqGen === clearGeneration) setRawTileCache(url, null);
        return { result: null, ok: true };
      }
      const result: RawTileResult = { pixels, opaqueRatio: opaqueCount / 256 };
      if (reqGen === clearGeneration) setRawTileCache(url, result);
      return { result, ok: true };
    } catch {
      return { result: null, ok: false };
    } finally {
      if (rawTileInflight.get(url)?.token === token) {
        rawTileInflight.delete(url);
      }
    }
  })();

  rawTileInflight.set(url, { token, promise: task, signal });
  return task;
}

/**
 * Composites a higher-priority foreground RGBA pixel buffer over a background buffer wherever
 * foreground pixels have alpha >= 16. Eliminates sector-edge cutouts between CONUS, Full Disk,
 * Himawari, Meteosat, and Global composites!
 */
function compositeOver(
  base: Uint8ClampedArray,
  overlay: Uint8ClampedArray,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(base);
  for (let i = 0; i < overlay.length; i += 4) {
    const oa = overlay[i + 3];
    if (oa >= 240) {
      out[i] = overlay[i];
      out[i + 1] = overlay[i + 1];
      out[i + 2] = overlay[i + 2];
      out[i + 3] = oa;
    } else if (oa >= 12) {
      const f = oa / 255;
      const inv = 1 - f;
      out[i] = Math.round(overlay[i] * f + out[i] * inv);
      out[i + 1] = Math.round(overlay[i + 1] * f + out[i + 1] * inv);
      out[i + 2] = Math.round(overlay[i + 2] * f + out[i + 2] * inv);
      out[i + 3] = Math.min(255, Math.round(oa + out[i + 3] * inv));
    }
  }
  return out;
}

/**
 * Normalizes GOES ABI Band 13 / Himawari AHI Band 13 monochrome IR brightness onto
 * RealEarth `globalir`'s calibrated [0..255] brightness scale (`1.20 * lum + 12`).
 */
function normalizeGeoIrToGlobal(src: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3];
    if (a < 12) continue;
    const v = Math.max(0, Math.min(255, Math.round(src[i] * 1.2 + 12)));
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = a;
  }
  return out;
}

/**
 * Normalizes GOES ABI Band 8 / Himawari AHI Band 8 monochrome water vapor onto
 * RealEarth `globalwv`'s calibrated [0..255] brightness scale (`0.95 * lum + 24`).
 */
function normalizeGeoWvToGlobal(src: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3];
    if (a < 12) continue;
    const v = Math.max(0, Math.min(255, Math.round(src[i] * 0.95 + 24)));
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = a;
  }
  return out;
}

/**
 * Mode 1: Natural 24/7 Cloud Cover from normalized IR (`globalir` scale).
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
    const lum = src[i];
    if (lum <= 94) continue;

    const rawT = smoothstep(94, 204, lum);
    if (rawT < 0.015) continue;
    const density = Math.pow(rawT, 1.12);
    hasOpaque = true;

    if (isDark) {
      out[i] = Math.round(lerp(178, 246, density));
      out[i + 1] = Math.round(lerp(198, 251, density));
      out[i + 2] = Math.round(lerp(224, 255, density));
      out[i + 3] = Math.round(density * 196 * (sa / 255));
    } else {
      out[i] = Math.round(lerp(116, 60, density));
      out[i + 1] = Math.round(lerp(134, 76, density));
      out[i + 2] = Math.round(lerp(158, 102, density));
      out[i + 3] = Math.round(density * 184 * (sa / 255));
    }
  }
  return { rgba: out, hasOpaque };
}

/**
 * Mode 2: Meteorologist Enhanced IR Cloud-Top Temperatures (-30°C down to -80°C).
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
      const f = (lum - 152) / 18;
      r = lerp(56, 37, f);
      g = lerp(189, 99, f);
      b = lerp(248, 235, f);
      a = lerp(168, 204, f);
    } else if (lum < 186) {
      const f = (lum - 170) / 16;
      r = lerp(16, 242, f);
      g = lerp(185, 198, f);
      b = lerp(129, 24, f);
      a = lerp(204, 222, f);
    } else if (lum < 202) {
      const f = (lum - 186) / 16;
      r = lerp(249, 220, f);
      g = lerp(115, 34, f);
      b = lerp(22, 46, f);
      a = lerp(222, 236, f);
    } else {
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
 * Mode 3: GeoColor & True Color RGB (keys dark night ocean softly so coastlines stay crisp).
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
    const minFloor = isDark ? 0.1 : 0.05;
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
 * Blends daytime Himawari-9 True Color seamlessly over nighttime Himawari-9 Band 13 IR clouds
 * so East Asia, Japan, Australia, and the Pacific get genuine 24/7 Day/Night GeoColor!
 */
function styleHimawariGeoColor(
  tc: Uint8ClampedArray | null,
  irNorm: Uint8ClampedArray | null,
  theme: ResolvedTheme,
): { rgba: Uint8ClampedArray; hasOpaque: boolean } {
  const irStyled = irNorm ? styleNaturalClouds(irNorm, theme) : null;
  if (!tc) {
    return irStyled ?? { rgba: new Uint8ClampedArray(TILE_PX * TILE_PX * 4), hasOpaque: false };
  }
  const out = irStyled
    ? new Uint8ClampedArray(irStyled.rgba)
    : new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
  let hasOpaque = irStyled?.hasOpaque ?? false;
  const isDark = theme === 'dark';

  for (let i = 0; i < tc.length; i += 4) {
    const sa = tc[i + 3];
    if (sa < 16) continue;
    const r = tc[i];
    const g = tc[i + 1];
    const b = tc[i + 2];
    const maxCh = Math.max(r, g, b);
    // Dark pixels on the night hemisphere stay transparent so the B13 IR night cloud deck shines through!
    if (maxCh < 28) continue;
    const dayWeight = smoothstep(28, 84, maxCh) * (sa / 255);
    if (dayWeight < 0.04) continue;

    const tcAlpha = Math.round(lerp(isDark ? 0.14 : 0.08, 0.9, dayWeight) * 255);
    const inv = 1 - dayWeight;
    out[i] = Math.round(r * dayWeight + out[i] * inv);
    out[i + 1] = Math.round(g * dayWeight + out[i + 1] * inv);
    out[i + 2] = Math.round(b * dayWeight + out[i + 2] * inv);
    out[i + 3] = Math.min(255, Math.round(Math.max(out[i + 3], tcAlpha)));
    hasOpaque = true;
  }
  return { rgba: out, hasOpaque };
}

/**
 * Mode 4: Daytime Visible clouds (automatically keys dark sunlit ocean & night hemisphere transparent).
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
      out[i + 3] = Math.round(d * 218 * (sa / 255));
    } else {
      out[i] = Math.round(lerp(110, 56, d));
      out[i + 1] = Math.round(lerp(128, 72, d));
      out[i + 2] = Math.round(lerp(150, 96, d));
      out[i + 3] = Math.round(d * 194 * (sa / 255));
    }
  }
  return { rgba: out, hasOpaque };
}

/**
 * Mode 5: Upper-Level Water Vapor (6.2 µm, normalized onto globalwv scale).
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
 * Pro Mode 6: Night Microphysics RGB (aqua-teal fog/stratus, green mid clouds, red/magenta cirrus).
 * Preserves authentic meteorologist RGB colors while gently reducing deep dark background opacity.
 */
function styleNightMicrophysics(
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
    if (maxCh < 12) continue;

    // Emphasize aqua-teal fog (G & B high) and bright clouds while keeping dark clear ground translucent
    const fogBoost = smoothstep(24, 140, Math.max(g, b));
    const cloudLift = smoothstep(18, 160, maxCh);
    const alpha = Math.round(lerp(isDark ? 0.36 : 0.3, 0.86, Math.max(fogBoost, cloudLift * 0.72)) * sa);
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
 * Pro Mode 7: Day Convection RGB (severe updrafts & overshooting tops glow vivid yellow-orange).
 */
function styleDayConvection(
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
    if (maxCh < 20) continue;

    // Yellow/orange convective towers have high R + G and lower B
    const convSignal = smoothstep(30, 140, (r + g) * 0.5 - b * 0.45);
    const visFactor = smoothstep(20, 120, maxCh);
    const alpha = Math.round(
      lerp(isDark ? 0.2 : 0.16, 0.92, Math.max(convSignal, visFactor * 0.58)) * sa,
    );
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
 * Pro Mode 8: Fire Temperature RGB (wildfire/thermal hotspots glow vivid red -> orange -> yellow -> white).
 * Keys cool dark slate background softly so roads & terrain stay readable while active fires blaze bright!
 */
function styleFireTemperature(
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

    // Hotspots have elevated red channel (shortwave 3.9 µm thermal emission)
    const fireHeat = smoothstep(45, 165, r);
    const smokeCloud = smoothstep(42, 175, Math.max(g, b));

    if (fireHeat < 0.02 && smokeCloud < 0.04) continue;

    const alpha = Math.round(
      Math.max(
        fireHeat * 0.98,
        smokeCloud * (isDark ? 0.52 : 0.44),
      ) * sa,
    );
    if (alpha < 6) continue;

    hasOpaque = true;
    // Boost thermal hotspot saturation slightly so fires read unmistakably at continental zoom
    out[i] = fireHeat > 0.15 ? Math.min(255, Math.round(r * 1.12)) : r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = alpha;
  }
  return { rgba: out, hasOpaque };
}

/**
 * Pro Mode 9: Air Mass RGB (jet streaks, stratospheric PV intrusions in orange-red, polar/tropical air).
 */
function styleAirMass(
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
    if (maxCh < 14) continue;

    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const alpha = Math.round(lerp(isDark ? 0.5 : 0.44, 0.84, smoothstep(30, 190, lum)) * sa);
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
 * Fetches & composites a multi-constellation pixel buffer for `(mode, z, x, y)` at `targetMs`.
 * Seamless coverage: GOES-19/18 CONUS (5m) -> GOES-19/18 Full Disk (10m) -> Himawari-9 (10m)
 * -> Meteosat-11 (Europe/Africa) -> Global composite fallback.
 */
async function fetchCompositeSatelliteTile(
  mode: ActiveSatelliteMode,
  theme: ResolvedTheme,
  targetMs: number,
  isLive: boolean,
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<{ rgba: Uint8ClampedArray | null; hasOpaque: boolean; cacheable: boolean }> {
  let anyTransientFailure = false;
  const fetchRaw = async (url: string): Promise<RawTileResult | null> => {
    const out = await fetchTilePixels(url, signal);
    if (!out.ok) anyTransientFailure = true;
    return out.result;
  };
  const wrapStyled = (res: { rgba: Uint8ClampedArray; hasOpaque: boolean }) => ({
    rgba: res.hasOpaque ? res.rgba : null,
    hasOpaque: res.hasOpaque,
    cacheable: res.hasOpaque || !anyTransientFailure,
  });
  const emptyResult = () => ({
    rgba: null,
    hasOpaque: false,
    cacheable: !anyTransientFailure && !signal?.aborted,
  });

  const bounds = tileToGeoBounds(z, x, y);
  const centerLon = (bounds.west + bounds.east) * 0.5;
  const preferHimawari = centerLon >= 80 && centerLon <= 172;
  const inGoesEastConus = intersects(bounds, GOES_EAST_CONUS_BOUNDS);
  const inGoesWestConus = intersects(bounds, GOES_WEST_CONUS_BOUNDS);
  const inGoesEastFd = intersects(bounds, GOES_EAST_FD_BOUNDS);
  const inGoesWestFd =
    !preferHimawari &&
    (intersects(bounds, GOES_WEST_FD_BOUNDS) || intersects(bounds, GOES_WEST_DATELINE_BOUNDS));
  const inHimawari =
    intersects(bounds, HIMAWARI_FD_BOUNDS) || intersects(bounds, HIMAWARI_DATELINE_BOUNDS);
  const inMeteosat = intersects(bounds, METEOSAT_FD_BOUNDS);

  // Sampled opacity coverage check so limb-edge tiles automatically composite fallback imagery underneath
  const isMostlyCovered = (buf: Uint8ClampedArray): boolean => {
    let op = 0;
    for (let py = 8; py < TILE_PX; py += 16) {
      for (let pxIdx = 8; pxIdx < TILE_PX; pxIdx += 16) {
        if (buf[(py * TILE_PX + pxIdx) * 4 + 3] >= 16) op++;
      }
    }
    return op >= 244; // >= 95% covered
  };

  // Helper: fetch prioritized candidate layers and composite partial sector edges over full disk / global
  const fetchPrioritized = async (
    products: Array<{ id: string; normalize?: 'ir' | 'wv' }>,
  ): Promise<Uint8ClampedArray | null> => {
    let acc: Uint8ClampedArray | null = null;
    for (const prod of products) {
      if (signal?.aborted) return null;
      const url = buildRealEarthTileUrl(prod.id, targetMs, isLive, z, x, y);
      const res = await fetchRaw(url);
      if (!res) continue;
      let px = res.pixels;
      if (prod.normalize === 'ir') px = normalizeGeoIrToGlobal(px);
      else if (prod.normalize === 'wv') px = normalizeGeoWvToGlobal(px);

      if (!acc) {
        acc = px;
        if (res.opaqueRatio >= 0.96) return acc; // 100% covered — skip fallback fetches!
      } else {
        // Fill only transparent edge pixels of `acc` with the broader fallback layer
        acc = compositeOver(px, acc);
        if (isMostlyCovered(acc)) return acc;
      }
    }
    return acc;
  };

  if (mode === 'clouds' || mode === 'ir') {
    const prods: Array<{ id: string; normalize?: 'ir' }> = [];
    if (inGoesEastConus) prods.push({ id: 'G19-ABI-CONUS-BAND13', normalize: 'ir' });
    if (inGoesWestConus) prods.push({ id: 'G18-ABI-CONUS-BAND13', normalize: 'ir' });
    if (inGoesEastFd) prods.push({ id: 'G19-ABI-FD-BAND13', normalize: 'ir' });
    if (inGoesWestFd) prods.push({ id: 'G18-ABI-FD-BAND13', normalize: 'ir' });
    if (inHimawari) prods.push({ id: 'HIMAWARI-B13', normalize: 'ir' });
    prods.push({ id: 'globalir' });

    const pixels = await fetchPrioritized(prods);
    if (!pixels) return emptyResult();
    return wrapStyled(
      mode === 'clouds' ? styleNaturalClouds(pixels, theme) : styleEnhancedIr(pixels, theme),
    );
  }

  if (mode === 'wv') {
    const prods: Array<{ id: string; normalize?: 'wv' }> = [];
    if (inGoesEastConus) prods.push({ id: 'G19-ABI-CONUS-BAND08', normalize: 'wv' });
    if (inGoesWestConus) prods.push({ id: 'G18-ABI-CONUS-BAND08', normalize: 'wv' });
    if (inGoesEastFd) prods.push({ id: 'G19-ABI-FD-BAND08', normalize: 'wv' });
    if (inGoesWestFd) prods.push({ id: 'G18-ABI-FD-BAND08', normalize: 'wv' });
    if (inHimawari) prods.push({ id: 'HIMAWARI-B08', normalize: 'wv' });
    prods.push({ id: 'globalwv' });

    const pixels = await fetchPrioritized(prods);
    if (!pixels) return emptyResult();
    return wrapStyled(styleWaterVapor(pixels, theme));
  }

  if (mode === 'vis') {
    const prods: Array<{ id: string }> = [];
    if (inGoesEastConus) prods.push({ id: 'G19-ABI-CONUS-BAND02' });
    if (inGoesWestConus) prods.push({ id: 'G18-ABI-CONUS-BAND02' });
    if (inHimawari) prods.push({ id: 'HIMAWARI-B03' });
    if (inMeteosat) prods.push({ id: 'Met11-SEVIRI-FD-BAND01' });
    prods.push({ id: 'globalvis-tsp' });

    const pixels = await fetchPrioritized(prods);
    if (!pixels) return emptyResult();
    return wrapStyled(styleVisible(pixels, theme));
  }

  if (mode === 'geocolor') {
    // East Asia, Japan, Australia & West Pacific: Himawari-9 True Color (day) + Band 13 IR (night)
    if (preferHimawari && inHimawari) {
      const [tcRes, irRes] = await Promise.all([
        fetchRaw(buildRealEarthTileUrl('HIMAWARI-true-color', targetMs, isLive, z, x, y)),
        fetchRaw(buildRealEarthTileUrl('HIMAWARI-B13', targetMs, isLive, z, x, y)),
      ]);
      if (tcRes || irRes) {
        const himaStyled = styleHimawariGeoColor(
          tcRes?.pixels ?? null,
          irRes ? normalizeGeoIrToGlobal(irRes.pixels) : null,
          theme,
        );
        // If Himawari disk limb leaves transparent corners (e.g. far northern Russia), fill seamlessly with Global IR
        const rawRef = irRes?.pixels ?? tcRes?.pixels;
        if (!rawRef || isMostlyCovered(rawRef)) {
          return wrapStyled(himaStyled);
        }
        const globalIr = await fetchRaw(
          buildRealEarthTileUrl('globalir', targetMs, isLive, z, x, y),
        );
        if (globalIr) {
          const fallback = styleNaturalClouds(globalIr.pixels, theme);
          return wrapStyled({
            rgba: compositeOver(fallback.rgba, himaStyled.rgba),
            hasOpaque: fallback.hasOpaque || himaStyled.hasOpaque,
          });
        }
        return wrapStyled(himaStyled);
      }
    }

    // Americas & Atlantic/Pacific: GOES-19 / GOES-18 5m CONUS + 10m Full Disk GeoColor
    if (inGoesEastFd || inGoesWestFd) {
      const goesProds: Array<{ id: string }> = [];
      if (inGoesEastConus) goesProds.push({ id: 'G19-ABI-CONUS-geo-color' });
      if (inGoesWestConus) goesProds.push({ id: 'G18-ABI-CONUS-geo-color' });
      if (inGoesEastFd) goesProds.push({ id: 'G19-ABI-FD-geo-color' });
      if (inGoesWestFd) goesProds.push({ id: 'G18-ABI-FD-geo-color' });

      const goesPx = await fetchPrioritized(goesProds);
      if (goesPx) {
        const styledGoes = styleGeoColor(goesPx, theme);
        if (isMostlyCovered(goesPx)) {
          return wrapStyled(styledGoes);
        }
        // Fill limb edge (e.g. northern Canada > 60°N or mid-Atlantic) seamlessly with Global IR
        const globalIr = await fetchRaw(
          buildRealEarthTileUrl('globalir', targetMs, isLive, z, x, y),
        );
        if (globalIr) {
          const fallback = styleNaturalClouds(globalIr.pixels, theme);
          return wrapStyled({
            rgba: compositeOver(fallback.rgba, styledGoes.rgba),
            hasOpaque: fallback.hasOpaque || styledGoes.hasOpaque,
          });
        }
        return wrapStyled(styledGoes);
      }
    }

    // Dateline / East Pacific fallback to Himawari-9
    if (inHimawari) {
      const [tcRes, irRes] = await Promise.all([
        fetchRaw(buildRealEarthTileUrl('HIMAWARI-true-color', targetMs, isLive, z, x, y)),
        fetchRaw(buildRealEarthTileUrl('HIMAWARI-B13', targetMs, isLive, z, x, y)),
      ]);
      if (tcRes || irRes) {
        return wrapStyled(
          styleHimawariGeoColor(
            tcRes?.pixels ?? null,
            irRes ? normalizeGeoIrToGlobal(irRes.pixels) : null,
            theme,
          ),
        );
      }
    }

    // Europe / Africa: Meteosat-11 Visible (day) blended smoothly over IR (night)
    if (inMeteosat) {
      const [visRes, irRes] = await Promise.all([
        fetchRaw(buildRealEarthTileUrl('Met11-SEVIRI-FD-BAND01', targetMs, isLive, z, x, y)),
        fetchRaw(buildRealEarthTileUrl('globalir', targetMs, isLive, z, x, y)),
      ]);
      if (visRes && irRes) {
        const irStyled = styleNaturalClouds(irRes.pixels, theme);
        const visStyled = styleVisible(visRes.pixels, theme);
        if (visStyled.hasOpaque) {
          return wrapStyled({
            rgba: compositeOver(irStyled.rgba, visStyled.rgba),
            hasOpaque: true,
          });
        }
        return wrapStyled(irStyled);
      }
      if (irRes) return wrapStyled(styleNaturalClouds(irRes.pixels, theme));
    }

    // Global fallback (polar latitudes / Indian Ocean)
    const globalIr = await fetchRaw(
      buildRealEarthTileUrl('globalir', targetMs, isLive, z, x, y),
    );
    return globalIr ? wrapStyled(styleNaturalClouds(globalIr.pixels, theme)) : emptyResult();
  }

  // Pro Meteorologist RGB composites (GOES-19/18 CONUS 5m -> Full Disk 10m -> Himawari-9 10m -> Global IR fallback)
  const suffixMap: Record<'night-fog' | 'convection' | 'fire' | 'airmass', { goes: string; hima: string }> = {
    'night-fog': { goes: 'night-microphysics', hima: 'HIMAWARI-night-microphysics' },
    convection: { goes: 'convection', hima: 'HIMAWARI-convection' },
    fire: { goes: 'fire-temperature-awips', hima: 'HIMAWARI-fire-temperature-awips' },
    airmass: { goes: 'airmass', hima: 'HIMAWARI-airmass' },
  };
  const spec = suffixMap[mode];
  const prods: Array<{ id: string }> = [];
  if (inGoesEastConus) prods.push({ id: `G19-ABI-CONUS-${spec.goes}` });
  if (inGoesWestConus) prods.push({ id: `G18-ABI-CONUS-${spec.goes}` });
  if (inGoesEastFd) prods.push({ id: `G19-ABI-FD-${spec.goes}` });
  if (inGoesWestFd) prods.push({ id: `G18-ABI-FD-${spec.goes}` });
  if (inHimawari) prods.push({ id: spec.hima });

  const rgbPx = await fetchPrioritized(prods);
  if (rgbPx) {
    if (mode === 'night-fog') return wrapStyled(styleNightMicrophysics(rgbPx, theme));
    if (mode === 'convection') return wrapStyled(styleDayConvection(rgbPx, theme));
    if (mode === 'fire') return wrapStyled(styleFireTemperature(rgbPx, theme));
    return wrapStyled(styleAirMass(rgbPx, theme));
  }

  // Graceful subtle cloud fallback outside GOES/Himawari RGB disks (e.g. Europe/Indian Ocean)
  if (mode !== 'fire') {
    const globalIr = await fetchRaw(
      buildRealEarthTileUrl('globalir', targetMs, isLive, z, x, y),
    );
    return globalIr ? wrapStyled(styleNaturalClouds(globalIr.pixels, theme)) : emptyResult();
  }
  return emptyResult();
}

/**
 * Synchronous RAM cache lookup for `GpuSatelliteLayer` (zero await in WebGL render loop!).
 * Returns `undefined` on cache miss, `null` on verified empty/transparent tile, or RGBA buffer.
 */
export function getCachedSatTile(
  mode: ActiveSatelliteMode,
  theme: ResolvedTheme,
  slotKey: string,
  z: number,
  x: number,
  y: number,
): Uint8ClampedArray | null | undefined {
  const key = buildSatCacheKey(mode, theme, slotKey, z, x, y);
  const hit = styledCache.get(key);
  if (!hit) return undefined;
  hit.lastUsed = ++useCounter;
  // Promote to MRU in O(1)
  styledCache.delete(key);
  styledCache.set(key, hit);
  return hit.rgba;
}

/**
 * Bumps viewport generation so queued stale fetches from previous pan/zoom/band states
 * yield immediately to the current viewport.
 */
export function bumpSatelliteFetchGeneration(): number {
  queueGeneration++;
  // Prune low-priority stale entries from queue immediately
  for (let i = queuedJobs.length - 1; i >= 0; i--) {
    const job = queuedJobs[i];
    if (job.generation < queueGeneration && job.priority > 0) {
      pendingJobs.delete(job.key);
      queuedJobs.splice(i, 1);
    }
  }
  return queueGeneration;
}

function drainQueue(): void {
  while (activeFetchCount < MAX_CONCURRENT_FETCHES && queuedJobs.length > 0) {
    // Pick highest-priority (lowest priority number), newest-generation job
    let bestIdx = 0;
    for (let i = 1; i < queuedJobs.length; i++) {
      const a = queuedJobs[i];
      const b = queuedJobs[bestIdx];
      if (
        a.priority < b.priority ||
        (a.priority === b.priority && a.generation > b.generation)
      ) {
        bestIdx = i;
      }
    }
    const [job] = queuedJobs.splice(bestIdx, 1);
    const jobClearGen = clearGeneration;
    activeFetchCount++;

    void (async () => {
      try {
        await ensureSatelliteCatalog();
        const styled = await fetchCompositeSatelliteTile(
          job.mode,
          job.theme,
          job.targetMs,
          job.isLive,
          job.z,
          job.x,
          job.y,
        );
        if (jobClearGen !== clearGeneration) return;
        if (styled.hasOpaque && styled.rgba) {
          failedTileRetryUntil.delete(job.key);
          setStyledCache(job.key, styled.rgba);
        } else if (styled.cacheable) {
          failedTileRetryUntil.delete(job.key);
          setStyledCache(job.key, null);
        } else {
          // Transient error: keep uncached with short polite backoff so it retries cleanly
          recordSatTileFailure(job.key);
          return;
        }
        for (const cb of job.callbacks) {
          try {
            cb();
          } catch {
            // ignore
          }
        }
      } catch {
        if (jobClearGen === clearGeneration) {
          recordSatTileFailure(job.key);
        }
      } finally {
        if (pendingJobs.get(job.key) === job) {
          pendingJobs.delete(job.key);
        }
        activeFetchCount = Math.max(0, activeFetchCount - 1);
        drainQueue();
      }
    })();
  }
}

/**
 * Schedules a non-blocking, priority-queued fetch for a satellite tile.
 * Deduplicates identical in-flight requests and upgrades priority if promoted to active frame.
 */
export function requestSatTileAsync(
  mode: ActiveSatelliteMode,
  theme: ResolvedTheme,
  slotKey: string,
  targetMs: number,
  isLive: boolean,
  z: number,
  x: number,
  y: number,
  priority: 0 | 1 | 2,
  onReady: () => void,
): void {
  const key = buildSatCacheKey(mode, theme, slotKey, z, x, y);
  if (styledCache.has(key)) return;
  const retryAfter = failedTileRetryUntil.get(key);
  if (retryAfter !== undefined && Date.now() < retryAfter) return;

  const existing = pendingJobs.get(key);
  if (existing) {
    existing.priority = Math.min(existing.priority, priority);
    existing.generation = Math.max(existing.generation, queueGeneration);
    existing.callbacks.add(onReady);
    return;
  }

  // Enforce bounded queue size — drop lowest-priority oldest lookahead item if saturated
  if (queuedJobs.length >= MAX_QUEUE_SIZE) {
    let dropIdx = -1;
    for (let i = 0; i < queuedJobs.length; i++) {
      if (
        queuedJobs[i].priority > priority ||
        (queuedJobs[i].priority === priority && queuedJobs[i].generation < queueGeneration)
      ) {
        if (dropIdx === -1 || queuedJobs[i].priority > queuedJobs[dropIdx].priority) {
          dropIdx = i;
        }
      }
    }
    if (dropIdx === -1) return;
    const [dropped] = queuedJobs.splice(dropIdx, 1);
    pendingJobs.delete(dropped.key);
  }

  const job: SatQueueJob = {
    key,
    mode,
    theme,
    targetMs,
    isLive,
    z,
    x,
    y,
    priority,
    generation: queueGeneration,
    callbacks: new Set([onReady]),
  };
  pendingJobs.set(key, job);
  queuedJobs.push(job);
  drainQueue();
}

/**
 * Legacy MapLibre `baric-sat://` custom raster protocol (retained for backwards compatibility).
 */
export function buildBaricSatTileUrl(
  mode: ActiveSatelliteMode,
  theme: ResolvedTheme,
  bucket: number,
): string {
  return `baric-sat://${mode}/${theme}/${bucket}/{z}/{x}/{y}`;
}

export function registerBaricSatProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;

  maplibregl.addProtocol(
    'baric-sat',
    async (params, abortController): Promise<{ data: ImageBitmap }> => {
      const match =
        /^baric-sat:\/\/([a-z-]+)\/(dark|light)\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(
          params.url,
        );
      if (!match) return { data: await createEmptyBitmap() };

      const mode = match[1] as ActiveSatelliteMode;
      if (!(mode in SATELLITE_LAYERS)) return { data: await createEmptyBitmap() };
      const theme = match[2] as ResolvedTheme;
      const bucket = Number(match[3]);
      const z = Number(match[4]);
      const x = Number(match[5]);
      const y = Number(match[6]);
      if (z > 14) return { data: await createEmptyBitmap() };
      const maxCoord = 2 ** z;
      if (x >= maxCoord || y >= maxCoord) return { data: await createEmptyBitmap() };

      const slotKey = buildSatelliteSlotKey(Date.now(), true, bucket);
      const cached = getCachedSatTile(mode, theme, slotKey, z, x, y);
      if (cached !== undefined) {
        if (!cached) return { data: await createEmptyBitmap() };
        return { data: await createImageBitmap(new ImageData(new Uint8ClampedArray(cached), TILE_PX, TILE_PX)) };
      }

      const reqClearGen = clearGeneration;
      await ensureSatelliteCatalog();
      if (abortController.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const styled = await fetchCompositeSatelliteTile(
        mode,
        theme,
        Date.now(),
        true,
        z,
        x,
        y,
        abortController.signal,
      );
      if (abortController.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const key = buildSatCacheKey(mode, theme, slotKey, z, x, y);
      if (reqClearGen === clearGeneration && styled.cacheable) {
        setStyledCache(key, styled.hasOpaque ? styled.rgba : null);
      }
      if (!styled.hasOpaque || !styled.rgba) return { data: await createEmptyBitmap() };
      return {
        data: await createImageBitmap(
          new ImageData(new Uint8ClampedArray(styled.rgba), TILE_PX, TILE_PX),
        ),
      };
    },
  );
}

export function clearBaricSatCache(): void {
  clearGeneration++;
  styledCache.clear();
  rawTileCache.clear();
  rawTileInflight.clear();
  failedTileRetryUntil.clear();
  productCatalog.clear();
  catalogFetchedAtMs = 0;
  catalogFailedUntilMs = 0;
  pendingJobs.clear();
  queuedJobs.length = 0;
  queueGeneration++;
}
