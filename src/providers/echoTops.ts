import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import {
  KFT_TO_KM,
  decodeEchoTopByteToKft,
  decodeNoaaEchoTopKft,
  encodeEchoTopKftByte,
  smoothEchoTopField,
} from './echoTopsDecoder';
import { registerEchoTopRingReader, registerLazyCacheClearer } from './lazyCacheRegistry';
import { tileToGeoBounds, tileToMercatorBbox, type GeoBounds } from './registry';
import { runEchoTopsWorkerJob } from './tileHarmonizer';

export const ECHO_TOP_TILE_RES = 128;

export interface CachedEchoTopTile {
  empty: boolean;
  resPx: number;
  /** Compact 128x128 8-bit heightfield: 0 = no 18 dBZ echo top, 1..255 = 0..70 kft MSL */
  heightField?: Uint8Array;
}

interface EchoTopDomain {
  id: string;
  baseUrl: string;
  layer: string;
  bounds: GeoBounds;
}

const NOAA_ECHO_TOP_DOMAINS: EchoTopDomain[] = [
  {
    id: 'conus',
    baseUrl: 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_neet_v18/ows',
    layer: 'conus_neet_v18',
    bounds: { west: -130.0, south: 20.0, east: -60.0, north: 55.0 },
  },
  {
    id: 'alaska',
    baseUrl: 'https://opengeo.ncep.noaa.gov/geoserver/alaska/alaska_neet_v18/ows',
    layer: 'alaska_neet_v18',
    bounds: { west: -178.0, south: 51.0, east: -128.0, north: 72.0 },
  },
  {
    id: 'hawaii',
    baseUrl: 'https://opengeo.ncep.noaa.gov/geoserver/hawaii/hawaii_neet_v18/ows',
    layer: 'hawaii_neet_v18',
    bounds: { west: -162.5, south: 17.5, east: -153.5, north: 24.0 },
  },
  {
    id: 'carib',
    baseUrl: 'https://opengeo.ncep.noaa.gov/geoserver/carib/carib_neet_v18/ows',
    layer: 'carib_neet_v18',
    bounds: { west: -70.5, south: 15.0, east: -62.5, north: 21.5 },
  },
];

function intersects(a: GeoBounds, b: GeoBounds): boolean {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}

export function isPointInNoaaEchoTops(lat: number, lon: number): boolean {
  for (const d of NOAA_ECHO_TOP_DOMAINS) {
    const b = d.bounds;
    if (lon >= b.west && lon <= b.east && lat >= b.south && lat <= b.north) {
      return true;
    }
  }
  return false;
}

export function tileIntersectsNoaaEchoTops(z: number, x: number, y: number): boolean {
  const geo = tileToGeoBounds(z, x, y);
  for (const d of NOAA_ECHO_TOP_DOMAINS) {
    if (intersects(geo, d.bounds)) return true;
  }
  return false;
}

/**
 * Normalizes a TimelineFrame's `isoTime` into the canonical Echo Tops timestamp key.
 * - Observed scans -> exact ISO or ISO window
 * - Optical-flow nowcast -> inherits the live/base observed Echo Tops scan
 * - HRRR future model -> returns null (no measured radar echo tops exist in the future!)
 */
export function resolveEchoTopsTimeKey(timeIso: string): string | null {
  if (!timeIso) return 'live';
  if (timeIso.startsWith('hrrr:')) return null;
  if (timeIso.startsWith('nowcast:')) {
    const parts = timeIso.slice(8).split('|');
    const rawBase = parts[1] ?? '';
    return !rawBase || rawBase === 'live' ? 'live' : rawBase;
  }
  return timeIso;
}

function buildIsoWindow(iso: string, halfWindowMs: number): string {
  if (iso.includes('/')) return iso;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const start = new Date(ms - halfWindowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const end = new Date(ms + halfWindowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `${start}/${end}`;
}

export function buildEchoTopsUrls(
  z: number,
  x: number,
  y: number,
  timeKey: string,
  resPx = ECHO_TOP_TILE_RES,
): string[] {
  const geo = tileToGeoBounds(z, x, y);
  const bbox = tileToMercatorBbox(z, x, y);
  const bboxStr = bbox.map((v) => v.toFixed(2)).join(',');
  const timeParam = timeKey !== 'live' ? buildIsoWindow(timeKey, 150 * 1000) : '';

  const urls: string[] = [];
  for (const d of NOAA_ECHO_TOP_DOMAINS) {
    if (!intersects(geo, d.bounds)) continue;
    const params = new URLSearchParams({
      SERVICE: 'WMS',
      VERSION: '1.3.0',
      REQUEST: 'GetMap',
      LAYERS: d.layer,
      STYLES: '',
      FORMAT: 'image/png',
      TRANSPARENT: 'true',
      WIDTH: String(resPx),
      HEIGHT: String(resPx),
      CRS: 'EPSG:3857',
      BBOX: bboxStr,
    });
    if (timeParam) {
      params.set('TIME', timeParam);
    }
    urls.push(`${d.baseUrl}?${params.toString()}`);
  }
  return urls;
}

// Bounded LRU cache (960 tiles * 16 KB = ~15 MB RAM ceiling so a full 10-14 frame loop stays hot)
const MAX_ECHO_TOP_TILES = 960;
const echoTopCache = new Map<string, CachedEchoTopTile>();
const inflightEchoTops = new Set<string>();
const echoTopListeners = new Set<() => void>();
const MAX_CONCURRENT_ECHO_TOP_FETCHES = 12;
const MAX_QUEUED_ECHO_TOP_FETCHES = 256;

interface QueuedEchoTopJob {
  key: string;
  timeKey: string;
  z: number;
  x: number;
  y: number;
  priority: 'high' | 'low';
}

const MAX_RETRY_ENTRIES = 512;
const queuedEchoTops = new Map<string, QueuedEchoTopJob>();
const failedRetryUntil = new Map<string, { untilMs: number; attempts: number }>();
let cacheGeneration = 0;

function recordEchoTopFailure(key: string): void {
  const prev = failedRetryUntil.get(key);
  const attempts = (prev?.attempts ?? 0) + 1;
  const delayMs = Math.min(15_000, 3_000 * 2 ** Math.min(3, attempts - 1));
  if (failedRetryUntil.has(key)) failedRetryUntil.delete(key);
  failedRetryUntil.set(key, { untilMs: Date.now() + delayMs, attempts });
  if (failedRetryUntil.size > MAX_RETRY_ENTRIES) {
    const now = Date.now();
    for (const [k, entry] of failedRetryUntil.entries()) {
      if (entry.untilMs <= now) failedRetryUntil.delete(k);
    }
    while (failedRetryUntil.size > MAX_RETRY_ENTRIES) {
      const oldest = failedRetryUntil.keys().next().value;
      if (!oldest) break;
      failedRetryUntil.delete(oldest);
    }
  }
}

function lruGet(key: string): CachedEchoTopTile | undefined {
  const v = echoTopCache.get(key);
  if (v !== undefined) {
    echoTopCache.delete(key);
    echoTopCache.set(key, v);
  }
  return v;
}

function lruSet(key: string, val: CachedEchoTopTile): void {
  if (echoTopCache.has(key)) echoTopCache.delete(key);
  echoTopCache.set(key, val);
  while (echoTopCache.size > MAX_ECHO_TOP_TILES) {
    const oldest = echoTopCache.keys().next().value;
    if (oldest === undefined) break;
    echoTopCache.delete(oldest);
  }
}

function notifyEchoTopListeners(): void {
  for (const fn of echoTopListeners) {
    try {
      fn();
    } catch {
      // Isolate subscriber exceptions
    }
  }
}

export function onEchoTopsCached(listener: () => void): () => void {
  echoTopListeners.add(listener);
  return () => echoTopListeners.delete(listener);
}

export function buildEchoTopCacheKey(timeKey: string, z: number, x: number, y: number): string {
  return `neet/${timeKey}/${z}/${x}/${y}`;
}

export function getCachedEchoTopTile(
  timeIso: string,
  z: number,
  x: number,
  y: number,
): CachedEchoTopTile | undefined {
  const timeKey = resolveEchoTopsTimeKey(timeIso);
  if (!timeKey) return undefined;
  return lruGet(buildEchoTopCacheKey(timeKey, z, x, y));
}

/**
 * Returns the 3x3 neighbor ring of decoded Echo Top heightfields PLUS a 9-bit `knownMask`
 * distinguishing verified clear-sky neighbors (`known = 1, field = undefined`) from still-loading
 * or LOD-mismatched uncached neighbors (`known = 0`) so GPU texture padding never drops to 0 cliffs!
 */
export function getNeighborEchoTopFieldsWithKnown(
  timeIso: string,
  z: number,
  x: number,
  y: number,
): { ring: Array<Uint8Array | undefined>; knownMask: number } {
  const ring: Array<Uint8Array | undefined> = new Array(9);
  let knownMask = 0;
  const timeKey = resolveEchoTopsTimeKey(timeIso);
  if (!timeKey) return { ring, knownMask };
  const n = 2 ** z;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      const idx = (dy + 1) * 3 + (dx + 1);
      if (nx < 0 || nx >= n || ny < 0 || ny >= n) {
        knownMask |= 1 << idx;
        continue;
      }
      const entry = lruGet(buildEchoTopCacheKey(timeKey, z, nx, ny));
      if (entry !== undefined) {
        knownMask |= 1 << idx;
        if (!entry.empty && entry.heightField) {
          ring[idx] = entry.heightField;
        }
      }
    }
  }
  return { ring, knownMask };
}

/**
 * Returns the 3x3 neighbor ring of decoded Echo Top heightfields for seamless padded
 * GPU height textures (zero tile-boundary cracks across continental 3D storm decks).
 */
export function getNeighborEchoTopFields(
  timeIso: string,
  z: number,
  x: number,
  y: number,
): Array<Uint8Array | undefined> {
  return getNeighborEchoTopFieldsWithKnown(timeIso, z, x, y).ring;
}

/**
 * Pure cache-only lookup returning a 3×3 neighbor ring of already-cached NOAA Echo Tops
 * heightfields aligned to radar tile `(z, x, y)`. Handles `z > 7` by cropping the matching
 * sub-quadrant from cached `z = 7` parent tiles. NEVER initiates network requests!
 */
export function getCachedEchoTopRingForTile(
  timeIso: string,
  z: number,
  x: number,
  y: number,
): { ring: Array<Uint8Array | undefined>; resPx: number } | null {
  const timeKey = resolveEchoTopsTimeKey(timeIso);
  if (!timeKey) return null;

  if (z <= 7) {
    const ring = getNeighborEchoTopFields(timeIso, z, x, y);
    return ring.some(Boolean) ? { ring, resPx: ECHO_TOP_TILE_RES } : null;
  }

  // Extract sub-tiles from cached z=7 parent Echo Tops tiles (e.g. z=8 -> 64×64 sub-tiles)
  const shift = z - 7;
  const subSize = ECHO_TOP_TILE_RES >> shift;
  if (subSize < 16) return null;
  const mask = (1 << shift) - 1;
  const n = 2 ** z;
  const ring: Array<Uint8Array | undefined> = new Array(9);
  let anyFound = false;

  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      const idx = (dy + 1) * 3 + (dx + 1);
      if (nx < 0 || nx >= n || ny < 0 || ny >= n) continue;
      const entry = lruGet(buildEchoTopCacheKey(timeKey, 7, nx >> shift, ny >> shift));
      if (!entry || entry.empty || !entry.heightField) continue;
      const src = entry.heightField;
      const srcRes = entry.resPx;
      const crop = new Uint8Array(subSize * subSize);
      const ox = (nx & mask) * subSize;
      const oy = (ny & mask) * subSize;
      for (let row = 0; row < subSize; row++) {
        const sOff = (oy + row) * srcRes + ox;
        crop.set(src.subarray(sOff, sOff + subSize), row * subSize);
      }
      ring[idx] = crop;
      anyFound = true;
    }
  }

  return anyFound ? { ring, resPx: subSize } : null;
}

async function decodeEchoTopsOnMainThread(
  urls: string[],
  size: number,
): Promise<{ empty: boolean; cacheable: boolean; heightField?: Uint8Array }> {
  const pixelCount = size * size;
  const rawHeights = new Uint8Array(pixelCount);
  let anyData = false;
  let anyFailed = false;

  await Promise.all(
    urls.map(async (url) => {
      try {
        const res = await fetchWithTimeout(url, { mode: 'cors' }, 10_000);
        if (!res.ok) {
          anyFailed = true;
          return;
        }
        const blob = await res.blob();
        if (blob.size < 80) return;
        const bmp = await createImageBitmap(blob);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) {
            anyFailed = true;
            return;
          }
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(bmp, 0, 0, size, size);
          const px = ctx.getImageData(0, 0, size, size).data;
          for (let p = 0; p < pixelCount; p++) {
            const o = p * 4;
            const kft = decodeNoaaEchoTopKft(px[o], px[o + 1], px[o + 2], px[o + 3]);
            if (kft <= 0) continue;
            const b = encodeEchoTopKftByte(kft);
            if (b > rawHeights[p]) {
              rawHeights[p] = b;
              anyData = true;
            }
          }
        } finally {
          bmp.close();
        }
      } catch {
        anyFailed = true;
      }
    }),
  );

  if (!anyData) {
    return { empty: true, cacheable: !anyFailed };
  }
  return {
    empty: false,
    cacheable: true,
    heightField: smoothEchoTopField(rawHeights, size),
  };
}

function startEchoTopFetch(job: QueuedEchoTopJob): void {
  const { key, timeKey, z, x, y } = job;
  if (echoTopCache.has(key) || inflightEchoTops.has(key)) {
    drainEchoTopQueue();
    return;
  }

  const urls = buildEchoTopsUrls(z, x, y, timeKey, ECHO_TOP_TILE_RES);
  if (urls.length === 0) {
    lruSet(key, { empty: true, resPx: ECHO_TOP_TILE_RES });
    drainEchoTopQueue();
    return;
  }

  const jobGen = cacheGeneration;
  inflightEchoTops.add(key);

  const handleResult = (res: { empty: boolean; cacheable: boolean; heightField?: Uint8Array }) => {
    if (jobGen !== cacheGeneration) return;
    if (!res.empty && res.heightField) {
      failedRetryUntil.delete(key);
      lruSet(key, {
        empty: false,
        resPx: ECHO_TOP_TILE_RES,
        heightField: res.heightField,
      });
      notifyEchoTopListeners();
    } else if (res.cacheable) {
      failedRetryUntil.delete(key);
      lruSet(key, { empty: true, resPx: ECHO_TOP_TILE_RES });
      notifyEchoTopListeners();
    } else {
      // Transient error: progressive backoff so we never hammer NOAA, but keep tile eligible for retry
      recordEchoTopFailure(key);
    }
  };

  runEchoTopsWorkerJob(urls, ECHO_TOP_TILE_RES)
    .then((workerResp) => {
      if (jobGen !== cacheGeneration) return undefined;
      if (workerResp && workerResp.type === 'echo-tops-done') {
        handleResult({
          empty: workerResp.empty,
          cacheable: workerResp.cacheable,
          heightField: workerResp.heightField,
        });
      } else if (workerResp === null) {
        return decodeEchoTopsOnMainThread(urls, ECHO_TOP_TILE_RES).then(handleResult);
      } else {
        // Unexpected/error worker response -> polite backoff
        recordEchoTopFailure(key);
      }
      return undefined;
    })
    .catch(() => {
      if (jobGen === cacheGeneration) {
        recordEchoTopFailure(key);
      }
    })
    .finally(() => {
      if (jobGen === cacheGeneration) {
        inflightEchoTops.delete(key);
      }
      drainEchoTopQueue();
    });
}

function drainEchoTopQueue(): void {
  while (inflightEchoTops.size < MAX_CONCURRENT_ECHO_TOP_FETCHES && queuedEchoTops.size > 0) {
    // Always prioritize visible on-screen ('high') tiles ahead of neighbor/lookahead ('low') tiles
    let nextJob: QueuedEchoTopJob | undefined;
    for (const job of queuedEchoTops.values()) {
      if (job.priority === 'high') {
        nextJob = job;
        break;
      }
      if (!nextJob) nextJob = job;
    }
    if (!nextJob) break;
    queuedEchoTops.delete(nextJob.key);
    if (echoTopCache.has(nextJob.key) || inflightEchoTops.has(nextJob.key)) {
      continue;
    }
    startEchoTopFetch(nextJob);
  }
}

/**
 * Lazily fetches & decodes a NOAA `neet_v18` Echo Tops tile completely off the main thread
 * using Baric's shared 4-worker pool. Uses a 2-tier priority queue so visible on-screen
 * tiles are never dropped or starved by neighbor padding or lookahead prefetch.
 * NEVER called when 2D flat mode is active.
 */
export function requestEchoTopTileAsync(
  timeIso: string,
  z: number,
  x: number,
  y: number,
  priority: 'high' | 'low' = 'high',
): void {
  if (!Number.isFinite(z) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const timeKey = resolveEchoTopsTimeKey(timeIso);
  if (!timeKey) return;
  const intZ = Math.floor(z);
  const clampedZ = Math.max(1, Math.min(7, intZ));
  const scaleDiff = intZ - clampedZ;
  const tx = scaleDiff > 0 ? Math.floor(x) >> scaleDiff : Math.floor(x);
  const ty = scaleDiff > 0 ? Math.floor(y) >> scaleDiff : Math.floor(y);
  const n = 2 ** clampedZ;
  if (tx < 0 || tx >= n || ty < 0 || ty >= n) return;

  const key = buildEchoTopCacheKey(timeKey, clampedZ, tx, ty);
  if (echoTopCache.has(key) || inflightEchoTops.has(key)) return;

  const retryEntry = failedRetryUntil.get(key);
  if (retryEntry !== undefined && Date.now() < retryEntry.untilMs) return;

  const existingQueued = queuedEchoTops.get(key);
  if (existingQueued) {
    if (priority === 'high' && existingQueued.priority === 'low') {
      existingQueued.priority = 'high';
    }
    return;
  }

  const job: QueuedEchoTopJob = { key, timeKey, z: clampedZ, x: tx, y: ty, priority };

  if (inflightEchoTops.size < MAX_CONCURRENT_ECHO_TOP_FETCHES) {
    startEchoTopFetch(job);
    return;
  }

  // Enqueue instead of silently dropping; if queue is full, evict oldest 'low' job to make room for 'high'
  if (queuedEchoTops.size >= MAX_QUEUED_ECHO_TOP_FETCHES) {
    if (priority === 'low') return;
    let evictKey: string | undefined;
    for (const [qk, qv] of queuedEchoTops.entries()) {
      if (qv.priority === 'low') {
        evictKey = qk;
        break;
      }
    }
    if (!evictKey) {
      evictKey = queuedEchoTops.keys().next().value;
    }
    if (evictKey) queuedEchoTops.delete(evictKey);
  }
  queuedEchoTops.set(key, job);
}

/**
 * Samples live measured NOAA Echo Top altitude at `(lat, lon)` from cached 128x128 heightfields
 * (with bilinear interpolation across neighboring pixels for smooth cursor readouts).
 */
export function sampleEchoTopAt(
  lat: number,
  lon: number,
  zoom: number,
  timeIso: string,
): { kft: number; km: number } | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(zoom)) return null;
  const timeKey = resolveEchoTopsTimeKey(timeIso);
  if (!timeKey || !isPointInNoaaEchoTops(lat, lon)) return null;

  const idealZ = Math.min(7, Math.max(2, Math.floor(zoom) - 1));
  const zCandidates = Array.from(
    new Set([idealZ, Math.min(7, idealZ + 1), Math.max(2, idealZ - 1), 5, 4, 3]),
  );

  const latRad = (lat * Math.PI) / 180;
  const mercYUnit = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2;
  const mercXUnit = (lon + 180) / 360;

  for (const z of zCandidates) {
    const n = 2 ** z;
    const xFloat = mercXUnit * n;
    const yFloat = mercYUnit * n;
    const x = Math.floor(xFloat);
    const y = Math.floor(yFloat);
    if (x < 0 || x >= n || y < 0 || y >= n) continue;

    const entry = lruGet(buildEchoTopCacheKey(timeKey, z, x, y));
    if (!entry) continue;
    if (
      entry.empty ||
      !entry.heightField ||
      entry.resPx <= 0 ||
      entry.heightField.length < entry.resPx * entry.resPx
    ) {
      return null;
    }

    const res = entry.resPx;
    const fx = Math.max(0, Math.min(res - 1.001, (xFloat - x) * res - 0.5));
    const fy = Math.max(0, Math.min(res - 1.001, (yFloat - y) * res - 0.5));
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;

    const h = entry.heightField;
    const v00 = h[iy * res + ix];
    const v10 = h[iy * res + Math.min(res - 1, ix + 1)];
    const v01 = h[Math.min(res - 1, iy + 1) * res + ix];
    const v11 = h[Math.min(res - 1, iy + 1) * res + Math.min(res - 1, ix + 1)];

    // If center nearest pixel is zero, avoid bleeding distant echo tops into clear air
    const nearX = Math.min(res - 1, Math.max(0, Math.floor((xFloat - x) * res)));
    const nearY = Math.min(res - 1, Math.max(0, Math.floor((yFloat - y) * res)));
    const centerByte = h[nearY * res + nearX];
    if (centerByte === 0) return null;

    // Average only active corners to keep sharp edges crisp without under-reporting tops
    let sum = 0;
    let wSum = 0;
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;
    if (v00 > 0) {
      sum += v00 * w00;
      wSum += w00;
    }
    if (v10 > 0) {
      sum += v10 * w10;
      wSum += w10;
    }
    if (v01 > 0) {
      sum += v01 * w01;
      wSum += w01;
    }
    if (v11 > 0) {
      sum += v11 * w11;
      wSum += w11;
    }

    const interpByte = wSum > 0 ? sum / wSum : centerByte;
    const kft = decodeEchoTopByteToKft(interpByte);
    if (kft < 1.5) return null;
    return {
      kft: Math.round(kft * 10) / 10,
      km: Math.round(kft * KFT_TO_KM * 10) / 10,
    };
  }
  return null;
}

/**
 * Clearly labeled empirical reflectivity -> storm-top estimate used ONLY when:
 * - User explicitly enables "Estimated 3D Relief" outside NOAA US coverage, OR
 * - Viewing HRRR future simulated radar frames in 3D mode (no real radar echo tops exist yet).
 */
export function estimateEchoTopKftFromDbz(dbz: number): number {
  if (!Number.isFinite(dbz) || dbz < 8) return 0;
  // Conservative stratiform-to-convective curve: 15 dBZ -> ~10 kft, 35 dBZ -> ~23 kft, 55 dBZ -> ~40 kft, 65+ dBZ -> ~50 kft
  const norm = Math.max(0, Math.min(1, (dbz - 8) / 62));
  return Math.round((6 + Math.pow(norm, 1.18) * 44) * 10) / 10;
}

export function clearEchoTopsCache(): void {
  cacheGeneration++;
  echoTopCache.clear();
  inflightEchoTops.clear();
  queuedEchoTops.clear();
  failedRetryUntil.clear();
  notifyEchoTopListeners();
}

registerLazyCacheClearer(clearEchoTopsCache);
registerEchoTopRingReader(getCachedEchoTopRingForTile);
