import * as maplibregl from 'maplibre-gl';
import type { ResolvedTheme } from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { registerLazyCacheClearer } from './lazyCacheRegistry';
import {
  SATELLITE_LAYERS,
  SATELLITE_MODE_ORDER,
  SATELLITE_PRO_MODES,
  type ActiveSatelliteMode,
  type SatelliteLayerSpec,
} from './overlayMeta';
import { tileToGeoBounds, type GeoBounds } from './registry';

export {
  SATELLITE_LAYERS,
  SATELLITE_MODE_ORDER,
  SATELLITE_PRO_MODES,
  type ActiveSatelliteMode,
  type SatelliteLayerSpec,
};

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

function ingestCatalogPayload(json: Record<string, unknown>): number {
  let populated = 0;
  for (const [prod, list] of Object.entries(json)) {
    if (!Array.isArray(list) || list.length === 0) continue;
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
  return populated;
}

function notifyCatalogListeners(): void {
  for (const cb of catalogListeners) {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  }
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
      const populated = ingestCatalogPayload(json);
      if (populated > 0) {
        catalogFetchedAtMs = Date.now();
        catalogFailedUntilMs = 0;
        notifyCatalogListeners();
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
function resolveProductStamp(product: string, targetMs: number, isLive: boolean): string | null {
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
  return Math.abs(candA.ms - targetMs) <= Math.abs(candB.ms - targetMs) ? candA.stamp : candB.stamp;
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

async function decodeBlobToTilePixels(blob: Blob): Promise<Uint8ClampedArray | null> {
  const bmp = await createImageBitmap(blob);
  try {
    const ctx = getReadContext();
    if (!ctx) return null;
    ctx.clearRect(0, 0, TILE_PX, TILE_PX);
    ctx.drawImage(bmp, 0, 0, TILE_PX, TILE_PX);
    return ctx.getImageData(0, 0, TILE_PX, TILE_PX).data;
  } finally {
    bmp.close();
  }
}

function measureSampledOpaqueCount(pixels: Uint8ClampedArray): number {
  let opaqueCount = 0;
  for (let py = 8; py < TILE_PX; py += 16) {
    for (let px = 8; px < TILE_PX; px += 16) {
      if (pixels[(py * TILE_PX + px) * 4 + 3] >= 16) {
        opaqueCount++;
      }
    }
  }
  return opaqueCount;
}

async function fetchTilePixels(url: string, signal?: AbortSignal): Promise<RawTileFetchOutcome> {
  if (rawTileCache.has(url)) {
    const hit = rawTileCache.get(url) ?? null;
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
        return { result: null, ok: true };
      }
      const pixels = await decodeBlobToTilePixels(blob);
      if (!pixels) return { result: null, ok: false };

      const opaqueCount = measureSampledOpaqueCount(pixels);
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
function compositeOver(base: Uint8ClampedArray, overlay: Uint8ClampedArray): Uint8ClampedArray {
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

function sampleEnhancedIrColor(
  lum: number,
  isDark: boolean,
): [number, number, number, number] | null {
  if (lum < 152) {
    const f = smoothstep(96, 152, lum);
    if (f < 0.015) return null;
    const d = Math.pow(f, 1.05);
    return isDark
      ? [lerp(176, 224, d), lerp(194, 236, d), lerp(218, 248, d), lerp(0, 148, d)]
      : [lerp(124, 92, d), lerp(140, 110, d), lerp(164, 134, d), lerp(0, 148, d)];
  }
  if (lum < 170) {
    const f = (lum - 152) / 18;
    return [lerp(56, 37, f), lerp(189, 99, f), lerp(248, 235, f), lerp(168, 204, f)];
  }
  if (lum < 186) {
    const f = (lum - 170) / 16;
    return [lerp(16, 242, f), lerp(185, 198, f), lerp(129, 24, f), lerp(204, 222, f)];
  }
  if (lum < 202) {
    const f = (lum - 186) / 16;
    return [lerp(249, 220, f), lerp(115, 34, f), lerp(22, 46, f), lerp(222, 236, f)];
  }
  const f = clamp01((lum - 202) / 26);
  return [lerp(224, 255, f), lerp(54, 235, f), lerp(236, 252, f), lerp(236, 246, f)];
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
    const rgba = sampleEnhancedIrColor(lum, isDark);
    if (!rgba) continue;

    hasOpaque = true;
    out[i] = Math.round(rgba[0]);
    out[i + 1] = Math.round(rgba[1]);
    out[i + 2] = Math.round(rgba[2]);
    out[i + 3] = Math.round(rgba[3] * (sa / 255));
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

function sampleWaterVaporColor(lum: number, isDark: boolean): [number, number, number, number] {
  if (lum < 114) {
    const f = clamp01((lum - 74) / 40);
    return [
      lerp(176, 178, f),
      lerp(82, 128, f),
      lerp(26, 66, f),
      lerp(isDark ? 148 : 136, isDark ? 82 : 76, f),
    ];
  }
  if (lum < 138) {
    const f = (lum - 114) / 24;
    return [
      lerp(92, 34, f),
      lerp(118, 146, f),
      lerp(152, 198, f),
      lerp(isDark ? 84 : 78, isDark ? 150 : 140, f),
    ];
  }
  if (lum < 172) {
    const f = (lum - 138) / 34;
    return [
      lerp(34, 152, f),
      lerp(156, 228, f),
      lerp(206, 252, f),
      lerp(isDark ? 152 : 142, isDark ? 208 : 192, f),
    ];
  }
  const f = clamp01((lum - 172) / 34);
  return [
    lerp(152, 248, f),
    lerp(228, 252, f),
    lerp(252, 255, f),
    lerp(isDark ? 208 : 192, isDark ? 230 : 210, f),
  ];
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
    const [r, g, b, a] = sampleWaterVaporColor(src[i], isDark);
    hasOpaque = true;
    out[i] = Math.round(r);
    out[i + 1] = Math.round(g);
    out[i + 2] = Math.round(b);
    out[i + 3] = Math.round(a * (sa / 255));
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
    const alpha = Math.round(
      lerp(isDark ? 0.36 : 0.3, 0.86, Math.max(fogBoost, cloudLift * 0.72)) * sa,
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

    const alpha = Math.round(Math.max(fireHeat * 0.98, smokeCloud * (isDark ? 0.52 : 0.44)) * sa);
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

interface SatelliteCoverageFlags {
  preferHimawari: boolean;
  inGoesEastConus: boolean;
  inGoesWestConus: boolean;
  inGoesEastFd: boolean;
  inGoesWestFd: boolean;
  inHimawari: boolean;
  inMeteosat: boolean;
}

interface SatCompositeResult {
  rgba: Uint8ClampedArray | null;
  hasOpaque: boolean;
  cacheable: boolean;
}

interface SatFetchContext {
  targetMs: number;
  isLive: boolean;
  z: number;
  x: number;
  y: number;
  signal?: AbortSignal;
  anyTransientFailure: boolean;
}

function getSatelliteCoverageFlags(z: number, x: number, y: number): SatelliteCoverageFlags {
  const bounds = tileToGeoBounds(z, x, y);
  const centerLon = (bounds.west + bounds.east) * 0.5;
  const preferHimawari = centerLon >= 80 && centerLon <= 172;
  return {
    preferHimawari,
    inGoesEastConus: intersects(bounds, GOES_EAST_CONUS_BOUNDS),
    inGoesWestConus: intersects(bounds, GOES_WEST_CONUS_BOUNDS),
    inGoesEastFd: intersects(bounds, GOES_EAST_FD_BOUNDS),
    inGoesWestFd:
      !preferHimawari &&
      (intersects(bounds, GOES_WEST_FD_BOUNDS) || intersects(bounds, GOES_WEST_DATELINE_BOUNDS)),
    inHimawari:
      intersects(bounds, HIMAWARI_FD_BOUNDS) || intersects(bounds, HIMAWARI_DATELINE_BOUNDS),
    inMeteosat: intersects(bounds, METEOSAT_FD_BOUNDS),
  };
}

function isMostlyCovered(buf: Uint8ClampedArray): boolean {
  let op = 0;
  for (let py = 8; py < TILE_PX; py += 16) {
    for (let pxIdx = 8; pxIdx < TILE_PX; pxIdx += 16) {
      if (buf[(py * TILE_PX + pxIdx) * 4 + 3] >= 16) op++;
    }
  }
  return op >= 244;
}

async function fetchRawSatProduct(
  ctx: SatFetchContext,
  product: string,
): Promise<RawTileResult | null> {
  const url = buildRealEarthTileUrl(product, ctx.targetMs, ctx.isLive, ctx.z, ctx.x, ctx.y);
  const out = await fetchTilePixels(url, ctx.signal);
  if (!out.ok) ctx.anyTransientFailure = true;
  return out.result;
}

function wrapSatResult(
  ctx: SatFetchContext,
  res: { rgba: Uint8ClampedArray; hasOpaque: boolean },
): SatCompositeResult {
  return {
    rgba: res.hasOpaque ? res.rgba : null,
    hasOpaque: res.hasOpaque,
    cacheable: res.hasOpaque || !ctx.anyTransientFailure,
  };
}

function emptySatResult(ctx: SatFetchContext): SatCompositeResult {
  return {
    rgba: null,
    hasOpaque: false,
    cacheable: !ctx.anyTransientFailure && !ctx.signal?.aborted,
  };
}

async function fetchPrioritizedProducts(
  ctx: SatFetchContext,
  products: Array<{ id: string; normalize?: 'ir' | 'wv' }>,
): Promise<Uint8ClampedArray | null> {
  let acc: Uint8ClampedArray | null = null;
  for (const prod of products) {
    if (ctx.signal?.aborted) return null;
    const res = await fetchRawSatProduct(ctx, prod.id);
    if (!res) continue;
    let px = res.pixels;
    if (prod.normalize === 'ir') px = normalizeGeoIrToGlobal(px);
    else if (prod.normalize === 'wv') px = normalizeGeoWvToGlobal(px);

    if (!acc) {
      acc = px;
      if (res.opaqueRatio >= 0.96) return acc;
    } else {
      acc = compositeOver(px, acc);
      if (isMostlyCovered(acc)) return acc;
    }
  }
  return acc;
}

function buildIrOrWvProductList(
  cov: SatelliteCoverageFlags,
  bandType: 'ir' | 'wv',
): Array<{ id: string; normalize?: 'ir' | 'wv' }> {
  const band = bandType === 'ir' ? 'BAND13' : 'BAND08';
  const himaId = bandType === 'ir' ? 'HIMAWARI-B13' : 'HIMAWARI-B08';
  const globalId = bandType === 'ir' ? 'globalir' : 'globalwv';
  const prods: Array<{ id: string; normalize?: 'ir' | 'wv' }> = [];
  if (cov.inGoesEastConus) prods.push({ id: `G19-ABI-CONUS-${band}`, normalize: bandType });
  if (cov.inGoesWestConus) prods.push({ id: `G18-ABI-CONUS-${band}`, normalize: bandType });
  if (cov.inGoesEastFd) prods.push({ id: `G19-ABI-FD-${band}`, normalize: bandType });
  if (cov.inGoesWestFd) prods.push({ id: `G18-ABI-FD-${band}`, normalize: bandType });
  if (cov.inHimawari) prods.push({ id: himaId, normalize: bandType });
  prods.push({ id: globalId });
  return prods;
}

async function fetchSingleBandSatTile(
  mode: 'clouds' | 'ir' | 'wv' | 'vis',
  theme: ResolvedTheme,
  cov: SatelliteCoverageFlags,
  ctx: SatFetchContext,
): Promise<SatCompositeResult> {
  if (mode === 'vis') {
    const prods: Array<{ id: string }> = [];
    if (cov.inGoesEastConus) prods.push({ id: 'G19-ABI-CONUS-BAND02' });
    if (cov.inGoesWestConus) prods.push({ id: 'G18-ABI-CONUS-BAND02' });
    if (cov.inHimawari) prods.push({ id: 'HIMAWARI-B03' });
    if (cov.inMeteosat) prods.push({ id: 'Met11-SEVIRI-FD-BAND01' });
    prods.push({ id: 'globalvis-tsp' });

    const pixels = await fetchPrioritizedProducts(ctx, prods);
    return pixels ? wrapSatResult(ctx, styleVisible(pixels, theme)) : emptySatResult(ctx);
  }

  const prods = buildIrOrWvProductList(cov, mode === 'wv' ? 'wv' : 'ir');
  const pixels = await fetchPrioritizedProducts(ctx, prods);
  if (!pixels) return emptySatResult(ctx);
  if (mode === 'wv') return wrapSatResult(ctx, styleWaterVapor(pixels, theme));
  return wrapSatResult(
    ctx,
    mode === 'clouds' ? styleNaturalClouds(pixels, theme) : styleEnhancedIr(pixels, theme),
  );
}

async function compositeWithGlobalIrLimb(
  ctx: SatFetchContext,
  theme: ResolvedTheme,
  styled: { rgba: Uint8ClampedArray; hasOpaque: boolean },
): Promise<SatCompositeResult> {
  const globalIr = await fetchRawSatProduct(ctx, 'globalir');
  if (!globalIr) return wrapSatResult(ctx, styled);
  const fallback = styleNaturalClouds(globalIr.pixels, theme);
  return wrapSatResult(ctx, {
    rgba: compositeOver(fallback.rgba, styled.rgba),
    hasOpaque: fallback.hasOpaque || styled.hasOpaque,
  });
}

async function fetchHimawariGeoColorTile(
  ctx: SatFetchContext,
  theme: ResolvedTheme,
  fillLimbWithGlobalIr: boolean,
): Promise<SatCompositeResult | null> {
  const [tcRes, irRes] = await Promise.all([
    fetchRawSatProduct(ctx, 'HIMAWARI-true-color'),
    fetchRawSatProduct(ctx, 'HIMAWARI-B13'),
  ]);
  if (!tcRes && !irRes) return null;
  const himaStyled = styleHimawariGeoColor(
    tcRes?.pixels ?? null,
    irRes ? normalizeGeoIrToGlobal(irRes.pixels) : null,
    theme,
  );
  const rawRef = irRes?.pixels ?? tcRes?.pixels;
  if (!fillLimbWithGlobalIr || !rawRef || isMostlyCovered(rawRef)) {
    return wrapSatResult(ctx, himaStyled);
  }
  return compositeWithGlobalIrLimb(ctx, theme, himaStyled);
}

async function fetchGoesGeoColorTile(
  ctx: SatFetchContext,
  cov: SatelliteCoverageFlags,
  theme: ResolvedTheme,
): Promise<SatCompositeResult | null> {
  const goesProds: Array<{ id: string }> = [];
  if (cov.inGoesEastConus) goesProds.push({ id: 'G19-ABI-CONUS-geo-color' });
  if (cov.inGoesWestConus) goesProds.push({ id: 'G18-ABI-CONUS-geo-color' });
  if (cov.inGoesEastFd) goesProds.push({ id: 'G19-ABI-FD-geo-color' });
  if (cov.inGoesWestFd) goesProds.push({ id: 'G18-ABI-FD-geo-color' });

  const goesPx = await fetchPrioritizedProducts(ctx, goesProds);
  if (!goesPx) return null;
  const styledGoes = styleGeoColor(goesPx, theme);
  if (isMostlyCovered(goesPx)) return wrapSatResult(ctx, styledGoes);
  return compositeWithGlobalIrLimb(ctx, theme, styledGoes);
}

async function fetchGeoColorMode(
  theme: ResolvedTheme,
  cov: SatelliteCoverageFlags,
  ctx: SatFetchContext,
): Promise<SatCompositeResult> {
  if (cov.preferHimawari && cov.inHimawari) {
    const res = await fetchHimawariGeoColorTile(ctx, theme, true);
    if (res) return res;
  }

  if (cov.inGoesEastFd || cov.inGoesWestFd) {
    const res = await fetchGoesGeoColorTile(ctx, cov, theme);
    if (res) return res;
  }

  if (cov.inHimawari) {
    const res = await fetchHimawariGeoColorTile(ctx, theme, false);
    if (res) return res;
  }

  if (cov.inMeteosat) {
    const [visRes, irRes] = await Promise.all([
      fetchRawSatProduct(ctx, 'Met11-SEVIRI-FD-BAND01'),
      fetchRawSatProduct(ctx, 'globalir'),
    ]);
    if (visRes && irRes) {
      const irStyled = styleNaturalClouds(irRes.pixels, theme);
      const visStyled = styleVisible(visRes.pixels, theme);
      return wrapSatResult(
        ctx,
        visStyled.hasOpaque
          ? { rgba: compositeOver(irStyled.rgba, visStyled.rgba), hasOpaque: true }
          : irStyled,
      );
    }
    if (irRes) return wrapSatResult(ctx, styleNaturalClouds(irRes.pixels, theme));
  }

  const globalIr = await fetchRawSatProduct(ctx, 'globalir');
  return globalIr
    ? wrapSatResult(ctx, styleNaturalClouds(globalIr.pixels, theme))
    : emptySatResult(ctx);
}

const RGB_SUFFIX_MAP: Record<
  'night-fog' | 'convection' | 'fire' | 'airmass',
  { goes: string; hima: string }
> = {
  'night-fog': { goes: 'night-microphysics', hima: 'HIMAWARI-night-microphysics' },
  convection: { goes: 'convection', hima: 'HIMAWARI-convection' },
  fire: { goes: 'fire-temperature-awips', hima: 'HIMAWARI-fire-temperature-awips' },
  airmass: { goes: 'airmass', hima: 'HIMAWARI-airmass' },
};

async function fetchRgbMode(
  mode: 'night-fog' | 'convection' | 'fire' | 'airmass',
  theme: ResolvedTheme,
  cov: SatelliteCoverageFlags,
  ctx: SatFetchContext,
): Promise<SatCompositeResult> {
  const spec = RGB_SUFFIX_MAP[mode];
  const prods: Array<{ id: string }> = [];
  if (cov.inGoesEastConus) prods.push({ id: `G19-ABI-CONUS-${spec.goes}` });
  if (cov.inGoesWestConus) prods.push({ id: `G18-ABI-CONUS-${spec.goes}` });
  if (cov.inGoesEastFd) prods.push({ id: `G19-ABI-FD-${spec.goes}` });
  if (cov.inGoesWestFd) prods.push({ id: `G18-ABI-FD-${spec.goes}` });
  if (cov.inHimawari) prods.push({ id: spec.hima });

  const rgbPx = await fetchPrioritizedProducts(ctx, prods);
  if (rgbPx) {
    if (mode === 'night-fog') return wrapSatResult(ctx, styleNightMicrophysics(rgbPx, theme));
    if (mode === 'convection') return wrapSatResult(ctx, styleDayConvection(rgbPx, theme));
    if (mode === 'fire') return wrapSatResult(ctx, styleFireTemperature(rgbPx, theme));
    return wrapSatResult(ctx, styleAirMass(rgbPx, theme));
  }

  if (mode !== 'fire') {
    const globalIr = await fetchRawSatProduct(ctx, 'globalir');
    return globalIr
      ? wrapSatResult(ctx, styleNaturalClouds(globalIr.pixels, theme))
      : emptySatResult(ctx);
  }
  return emptySatResult(ctx);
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
): Promise<SatCompositeResult> {
  const ctx: SatFetchContext = {
    targetMs,
    isLive,
    z,
    x,
    y,
    signal,
    anyTransientFailure: false,
  };
  const cov = getSatelliteCoverageFlags(z, x, y);

  if (mode === 'clouds' || mode === 'ir' || mode === 'wv' || mode === 'vis') {
    return fetchSingleBandSatTile(mode, theme, cov, ctx);
  }
  if (mode === 'geocolor') {
    return fetchGeoColorMode(theme, cov, ctx);
  }
  return fetchRgbMode(mode, theme, cov, ctx);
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

function pickNextSatJob(): SatQueueJob {
  let bestIdx = 0;
  for (let i = 1; i < queuedJobs.length; i++) {
    const a = queuedJobs[i];
    const b = queuedJobs[bestIdx];
    if (a.priority < b.priority || (a.priority === b.priority && a.generation > b.generation)) {
      bestIdx = i;
    }
  }
  return queuedJobs.splice(bestIdx, 1)[0];
}

async function runSatQueueJob(job: SatQueueJob, jobClearGen: number): Promise<void> {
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
}

function drainQueue(): void {
  while (activeFetchCount < MAX_CONCURRENT_FETCHES && queuedJobs.length > 0) {
    const job = pickNextSatJob();
    const jobClearGen = clearGeneration;
    activeFetchCount++;
    void runSatQueueJob(job, jobClearGen);
  }
}

function evictLowestPriorityQueuedJob(priority: number): boolean {
  let dropIdx = -1;
  for (let i = 0; i < queuedJobs.length; i++) {
    const cur = queuedJobs[i];
    const isLower =
      cur.priority > priority || (cur.priority === priority && cur.generation < queueGeneration);
    if (isLower && (dropIdx === -1 || cur.priority > queuedJobs[dropIdx].priority)) {
      dropIdx = i;
    }
  }
  if (dropIdx === -1) return false;
  const [dropped] = queuedJobs.splice(dropIdx, 1);
  pendingJobs.delete(dropped.key);
  return true;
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

  if (queuedJobs.length >= MAX_QUEUE_SIZE && !evictLowestPriorityQueuedJob(priority)) {
    return;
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

function parseBaricSatUrl(url: string): {
  mode: ActiveSatelliteMode;
  theme: ResolvedTheme;
  bucket: number;
  z: number;
  x: number;
  y: number;
} | null {
  const match = /^baric-sat:\/\/([a-z-]+)\/(dark|light)\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
  if (!match) return null;
  const mode = match[1] as ActiveSatelliteMode;
  if (!Object.hasOwn(SATELLITE_LAYERS, mode)) return null;
  const z = Number(match[4]);
  const x = Number(match[5]);
  const y = Number(match[6]);
  const maxCoord = 2 ** z;
  if (z > 14 || x >= maxCoord || y >= maxCoord) return null;
  return {
    mode,
    theme: match[2] as ResolvedTheme,
    bucket: Number(match[3]),
    z,
    x,
    y,
  };
}

async function handleBaricSatRequest(
  url: string,
  signal: AbortSignal,
): Promise<{ data: ImageBitmap }> {
  const parsed = parseBaricSatUrl(url);
  if (!parsed) return { data: await createEmptyBitmap() };
  const { mode, theme, bucket, z, x, y } = parsed;

  const slotKey = buildSatelliteSlotKey(Date.now(), true, bucket);
  const cached = getCachedSatTile(mode, theme, slotKey, z, x, y);
  if (cached !== undefined) {
    if (!cached) return { data: await createEmptyBitmap() };
    return {
      data: await createImageBitmap(new ImageData(new Uint8ClampedArray(cached), TILE_PX, TILE_PX)),
    };
  }

  const reqClearGen = clearGeneration;
  await ensureSatelliteCatalog();
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const styled = await fetchCompositeSatelliteTile(mode, theme, Date.now(), true, z, x, y, signal);
  if (signal.aborted) {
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
}

export function registerBaricSatProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;

  maplibregl.addProtocol('baric-sat', (params, abortController): Promise<{ data: ImageBitmap }> =>
    handleBaricSatRequest(params.url, abortController.signal),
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

registerLazyCacheClearer(clearBaricSatCache);
