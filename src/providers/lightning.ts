import * as maplibregl from 'maplibre-gl';
import type { ResolvedTheme } from '../types/radar';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import { registerGlmFlashReader, registerLazyCacheClearer } from './lazyCacheRegistry';
import { buildBaricGlmTileUrl } from './overlayMeta';
import { tileToGeoBounds, type GeoBounds } from './registry';

export { buildBaricGlmTileUrl };

const REALEARTH_BASE = 'https://realearth.ssec.wisc.edu/tiles';
const GOES_EAST_PRODUCT = 'GOESEastGLMFEDRadC';
const GOES_WEST_PRODUCT = 'GOESWestGLMFEDRadC';
const EUMETSAT_MTG_LI_WMS = 'https://view.eumetsat.int/geoserver/wms';
const WEB_MERCATOR_HALF_M = 20037508.342789244;

const GOES_EAST_BOUNDS: GeoBounds = { west: -126, south: 6, east: -28, north: 58 };
const GOES_WEST_BOUNDS: GeoBounds = { west: -178, south: 6, east: -100, north: 65 };
const MTG_LI_BOUNDS: GeoBounds = { west: -70, south: -70, east: 70, north: 70 };

export type LightningSourceKind = 'glm' | 'mtg-li';

export interface LightningTileRequest {
  kind: LightningSourceKind;
  url: string;
}

const TILE_PX = 256;
const MAX_CACHE_ENTRIES = 96;

export interface GlmFlashPoint {
  lat: number;
  lon: number;
  intensity: number;
}

const glmFlashesByTile = new Map<string, GlmFlashPoint[]>();
const glmFlashListeners = new Set<() => void>();

function notifyGlmFlashListeners(): void {
  for (const fn of glmFlashListeners) {
    try {
      fn();
    } catch {
      // Isolate subscriber exceptions
    }
  }
}

export function onGlmFlashesUpdated(listener: () => void): () => void {
  glmFlashListeners.add(listener);
  return () => glmFlashListeners.delete(listener);
}

function findCellFlashPeak(
  field: Float32Array,
  z: number,
  x: number,
  y: number,
  cx: number,
  cy: number,
  cellPx: number,
): GlmFlashPoint | null {
  let bestVal = 0.14;
  let bestPx = -1;
  let bestPy = -1;
  const y0 = cy * cellPx;
  const x0 = cx * cellPx;

  for (let py = y0; py < y0 + cellPx; py += 2) {
    const row = py * TILE_PX;
    for (let px = x0; px < x0 + cellPx; px += 2) {
      const v = field[row + px];
      if (v > bestVal) {
        bestVal = v;
        bestPx = px;
        bestPy = py;
      }
    }
  }
  if (bestPx < 0) return null;

  const n = 2 ** z;
  const mx = (x + (bestPx + 0.5) / TILE_PX) / n;
  const my = (y + (bestPy + 0.5) / TILE_PX) / n;
  return {
    lat: (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI,
    lon: mx * 360 - 180,
    intensity: bestVal,
  };
}

function extractTileFlashPeaks(
  field: Float32Array,
  z: number,
  x: number,
  y: number,
): GlmFlashPoint[] {
  const cells = 8;
  const cellPx = TILE_PX / cells;
  const peaks: GlmFlashPoint[] = [];

  for (let cy = 0; cy < cells; cy++) {
    for (let cx = 0; cx < cells; cx++) {
      const peak = findCellFlashPeak(field, z, x, y, cx, cy, cellPx);
      if (peak) peaks.push(peak);
    }
  }
  peaks.sort((a, b) => b.intensity - a.intensity);
  return peaks.slice(0, 14);
}

/**
 * Returns spatially deduplicated elevated GOES GLM lightning flash clusters extracted from
 * already-fetched `baric-glm://` tiles (zero extra network requests!).
 */
export function getCachedGlmFlashes(bucket: number): GlmFlashPoint[] {
  const prefix = `${bucket}/`;
  const grid = new Map<string, GlmFlashPoint>();
  for (const [k, pts] of glmFlashesByTile.entries()) {
    if (!k.startsWith(prefix)) continue;
    for (const pt of pts) {
      const gk = `${Math.round(pt.lat * 6)}:${Math.round(pt.lon * 6)}`;
      const prev = grid.get(gk);
      if (!prev || pt.intensity > prev.intensity) {
        grid.set(gk, pt);
      }
    }
  }
  const list = Array.from(grid.values());
  list.sort((a, b) => b.intensity - a.intensity);
  return list.slice(0, 160);
}

// Pre-computed 1x1 fully transparent RGBA(0,0,0,0) PNG so empty/out-of-domain tiles resolve in 0ms
const EMPTY_PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  ),
  (c) => c.charCodeAt(0),
).buffer;

const tileCache = new Map<string, ArrayBuffer>();
let protocolRegistered = false;
let cacheGeneration = 0;

function intersects(a: GeoBounds, b: GeoBounds): boolean {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}

function cacheSetTile(key: string, data: ArrayBuffer): void {
  if (tileCache.has(key)) tileCache.delete(key);
  tileCache.set(key, data);
  while (tileCache.size > MAX_CACHE_ENTRIES) {
    const oldest = tileCache.keys().next().value;
    if (!oldest) break;
    tileCache.delete(oldest);
  }
}

/**
 * Decodes UW-Madison SSEC RealEarth's jet colormap (dark blue -> blue -> cyan -> green -> yellow -> red)
 * for GOES GLM Flash Extent Density into a continuous normalized intensity `t in [0.06, 1.0]`.
 */
function decodeRealEarthJetIntensity(r: number, g: number, b: number, a: number): number {
  if (a < 20) return 0;
  // Dark blue -> pure blue (1-2 flashes / 5 min)
  if (r < 40 && g < 36 && b > 55) {
    return 0.08 + (b / 255) * 0.14;
  }
  // Blue -> cyan
  if (r < 52 && b >= g && b > 110) {
    return 0.22 + (g / 255) * 0.22;
  }
  // Cyan -> green
  if (r < 72 && g > 110) {
    return 0.44 + (1 - b / 255) * 0.18;
  }
  // Green -> yellow
  if (b < 88 && g >= r) {
    return 0.62 + (r / 255) * 0.18;
  }
  // Yellow -> orange -> red (extreme lightning core)
  if (b < 88 && r > g) {
    return 0.8 + (1 - g / 255) * 0.2;
  }
  return 0.92;
}

/**
 * Decodes EUMETSAT MTG-I1 Lightning Imager (`mtg_fd:li_afa`, 5-min Accumulated Flash Area)
 * ColorBrewer YlOrRd ramp (pale yellow -> orange -> red -> dark crimson) into `[0..1]`.
 */
export function decodeEumetsatMtgLiIntensity(r: number, g: number, b: number, a: number): number {
  if (a < 24) return 0;
  const alphaWeight = Math.min(1, a / 220);
  if (g < 24 && r < 225) {
    const deep = Math.min(1, Math.max(0, (225 - r) / 110));
    return (0.86 + deep * 0.14) * alphaWeight;
  }
  const greenDrop = Math.min(1, Math.max(0, (252 - g) / 235));
  const blueDrop = Math.min(1, Math.max(0, (195 - b) / 195));
  const base = 0.12 + (greenDrop * 0.78 + blueDrop * 0.22) * 0.74;
  return Math.min(1, base) * alphaWeight;
}

/**
 * Returns the latest published 5-min EUMETSAT MTG-LI UTC ISO timestamp (~15 min lag)
 * to avoid 502s on un-ingested slots and bypass stale parameterless CDN caches.
 */
export function resolveMtgLiTimeIso(nowMs: number = Date.now()): string {
  const stepMs = 5 * 60 * 1000;
  const targetMs = Math.floor((nowMs - 15 * 60 * 1000) / stepMs) * stepMs;
  return new Date(targetMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function buildEumetsatMtgLiTileUrl(
  z: number,
  x: number,
  y: number,
  timeIso: string,
): string {
  const span = (WEB_MERCATOR_HALF_M * 2) / 2 ** z;
  const west = -WEB_MERCATOR_HALF_M + x * span;
  const east = west + span;
  const north = WEB_MERCATOR_HALF_M - y * span;
  const south = north - span;
  const bbox = `${west.toFixed(2)},${south.toFixed(2)},${east.toFixed(2)},${north.toFixed(2)}`;
  return `${EUMETSAT_MTG_LI_WMS}?service=WMS&version=1.3.0&request=GetMap&layers=mtg_fd:li_afa&styles=mtg_li_afa&crs=EPSG:3857&bbox=${bbox}&width=${TILE_PX}&height=${TILE_PX}&format=image/png&transparent=true&time=${encodeURIComponent(timeIso)}`;
}

export function resolveLightningTileRequests(
  z: number,
  x: number,
  y: number,
  nowMs: number = Date.now(),
): LightningTileRequest[] {
  const bounds = tileToGeoBounds(z, x, y);
  const reqs: LightningTileRequest[] = [];
  if (intersects(bounds, GOES_EAST_BOUNDS)) {
    reqs.push({ kind: 'glm', url: `${REALEARTH_BASE}/${GOES_EAST_PRODUCT}/${z}/${x}/${y}.png` });
  }
  if (intersects(bounds, GOES_WEST_BOUNDS)) {
    reqs.push({ kind: 'glm', url: `${REALEARTH_BASE}/${GOES_WEST_PRODUCT}/${z}/${x}/${y}.png` });
  }
  if (intersects(bounds, MTG_LI_BOUNDS)) {
    reqs.push({
      kind: 'mtg-li',
      url: buildEumetsatMtgLiTileUrl(z, x, y, resolveMtgLiTimeIso(nowMs)),
    });
  }
  return reqs;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Maps normalized GLM flash density [0..1] to luminous electric gold-to-white colors
 * engineered to stand out cleanly above both rain (blue/purple) and snow (icy cyan-white).
 */
function mapGlmColor(t: number, theme: ResolvedTheme): [number, number, number, number] {
  if (theme === 'dark') {
    // Translucent warm gold aura -> vivid electric yellow -> incandescent white-gold core
    if (t < 0.26) {
      const f = t / 0.26;
      return [
        250,
        Math.round(lerp(194, 218, f)),
        Math.round(lerp(20, 52, f)),
        Math.round(lerp(72, 148, f)),
      ];
    }
    if (t < 0.62) {
      const f = (t - 0.26) / 0.36;
      return [
        254,
        Math.round(lerp(218, 244, f)),
        Math.round(lerp(52, 148, f)),
        Math.round(lerp(148, 232, f)),
      ];
    }
    const f = Math.min(1, (t - 0.62) / 0.38);
    return [
      255,
      Math.round(lerp(244, 255, f)),
      Math.round(lerp(148, 250, f)),
      Math.round(lerp(232, 255, f)),
    ];
  }

  // Light mode: crisp translucent electric orange-gold -> vivid amber-yellow -> bright gold core
  if (t < 0.26) {
    const f = t / 0.26;
    return [
      Math.round(lerp(234, 245, f)),
      Math.round(lerp(122, 158, f)),
      Math.round(lerp(12, 18, f)),
      Math.round(lerp(78, 156, f)),
    ];
  }
  if (t < 0.62) {
    const f = (t - 0.26) / 0.36;
    return [
      Math.round(lerp(245, 253, f)),
      Math.round(lerp(158, 206, f)),
      Math.round(lerp(18, 36, f)),
      Math.round(lerp(156, 230, f)),
    ];
  }
  const f = Math.min(1, (t - 0.62) / 0.38);
  return [
    255,
    Math.round(lerp(206, 246, f)),
    Math.round(lerp(36, 150, f)),
    Math.round(lerp(230, 255, f)),
  ];
}

function getGlmScratchContext():
  OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(TILE_PX, TILE_PX).getContext('2d');
  }
  const canvas = document.createElement('canvas');
  canvas.width = TILE_PX;
  canvas.height = TILE_PX;
  return canvas.getContext('2d');
}

async function fetchTilePixels(
  url: string,
  signal?: AbortSignal,
): Promise<{ pixels: Uint8ClampedArray | null; ok: boolean }> {
  try {
    const res = await fetchWithTimeout(url, { mode: 'cors', signal }, 10_000);
    if (!res.ok) {
      return { pixels: null, ok: res.status === 404 };
    }
    const blob = await res.blob();
    if (blob.size < 120) return { pixels: null, ok: true }; // RealEarth empty tile is 102 bytes
    const bmp = await createImageBitmap(blob);
    try {
      const ctx = getGlmScratchContext();
      if (!ctx) {
        return { pixels: null, ok: false };
      }
      ctx.drawImage(bmp, 0, 0, TILE_PX, TILE_PX);
      return { pixels: ctx.getImageData(0, 0, TILE_PX, TILE_PX).data, ok: true };
    } finally {
      bmp.close();
    }
  } catch {
    return { pixels: null, ok: false };
  }
}

async function encodeRgbaToPng(rgba: Uint8ClampedArray): Promise<ArrayBuffer> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(TILE_PX, TILE_PX);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = new ImageData(new Uint8ClampedArray(rgba), TILE_PX, TILE_PX);
      ctx.putImageData(img, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      return blob.arrayBuffer();
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = TILE_PX;
  canvas.height = TILE_PX;
  const ctx = canvas.getContext('2d');
  if (!ctx) return EMPTY_PNG_BYTES.slice(0);
  const img = new ImageData(new Uint8ClampedArray(rgba), TILE_PX, TILE_PX);
  ctx.putImageData(img, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/png'),
  );
  return blob ? blob.arrayBuffer() : EMPTY_PNG_BYTES.slice(0);
}

/**
 * Builds a MapLibre raster tile URL template for Baric's fused GOES-19 + GOES-18 GLM Lightning layer.
 */
function parseBaricGlmUrl(
  url: string,
): { theme: ResolvedTheme; bucket: string; z: number; x: number; y: number } | null {
  const match = /^baric-glm:\/\/(dark|light)\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
  if (!match) return null;
  const z = Number(match[3]);
  const x = Number(match[4]);
  const y = Number(match[5]);
  const maxCoord = 2 ** z;
  if (z > 14 || x >= maxCoord || y >= maxCoord) return null;
  return { theme: match[1] as ResolvedTheme, bucket: match[2], z, x, y };
}

function buildGlmDensityField(
  valid: Array<{ kind: LightningSourceKind; pixels: Uint8ClampedArray }>,
): {
  field: Float32Array;
  anyFlash: boolean;
} {
  const field = new Float32Array(TILE_PX * TILE_PX);
  let anyFlash = false;
  for (const { kind, pixels } of valid) {
    const decode = kind === 'mtg-li' ? decodeEumetsatMtgLiIntensity : decodeRealEarthJetIntensity;
    for (let p = 0; p < TILE_PX * TILE_PX; p++) {
      const o = p * 4;
      const t = decode(pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]);
      if (t > field[p]) {
        field[p] = t;
        anyFlash = true;
      }
    }
  }
  return { field, anyFlash };
}

function maxNeighborFlash(field: Float32Array, px: number, py: number, idx: number): number {
  let nbr = 0;
  if (px > 0 && field[idx - 1] > nbr) nbr = field[idx - 1];
  if (px < TILE_PX - 1 && field[idx + 1] > nbr) nbr = field[idx + 1];
  if (py > 0 && field[idx - TILE_PX] > nbr) nbr = field[idx - TILE_PX];
  if (py < TILE_PX - 1 && field[idx + TILE_PX] > nbr) nbr = field[idx + TILE_PX];
  return nbr;
}

function renderGlmRgbaWithHalo(field: Float32Array, theme: ResolvedTheme): Uint8ClampedArray {
  const out = new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
  const isDark = theme === 'dark';

  for (let py = 0; py < TILE_PX; py++) {
    const row = py * TILE_PX;
    for (let px = 0; px < TILE_PX; px++) {
      const idx = row + px;
      const core = field[idx];
      if (core > 0) {
        const [r, g, b, a] = mapGlmColor(core, theme);
        const o = idx * 4;
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
        out[o + 3] = a;
        continue;
      }
      const nbr = maxNeighborFlash(field, px, py, idx);
      if (nbr <= 0.05) continue;
      const o = idx * 4;
      out[o] = isDark ? 251 : 217;
      out[o + 1] = isDark ? 191 : 119;
      out[o + 2] = isDark ? 36 : 6;
      out[o + 3] = Math.round(isDark ? Math.min(105, 36 + nbr * 72) : Math.min(98, 34 + nbr * 68));
    }
  }
  return out;
}

function recordGlmFlashPeaks(
  field: Float32Array,
  bucket: string,
  z: number,
  x: number,
  y: number,
): void {
  const peaks = extractTileFlashPeaks(field, z, x, y);
  if (peaks.length === 0) return;
  const flashKey = `${bucket}/${z}/${x}/${y}`;
  if (glmFlashesByTile.has(flashKey)) glmFlashesByTile.delete(flashKey);
  glmFlashesByTile.set(flashKey, peaks);
  while (glmFlashesByTile.size > MAX_CACHE_ENTRIES) {
    const oldest = glmFlashesByTile.keys().next().value;
    if (!oldest) break;
    glmFlashesByTile.delete(oldest);
  }
  notifyGlmFlashListeners();
}

async function handleBaricGlmRequest(
  url: string,
  signal: AbortSignal,
): Promise<{ data: ArrayBuffer }> {
  const parsed = parseBaricGlmUrl(url);
  if (!parsed) return { data: EMPTY_PNG_BYTES.slice(0) };
  const { theme, bucket, z, x, y } = parsed;

  const cacheKey = `${theme}/${bucket}/${z}/${x}/${y}`;
  const hit = tileCache.get(cacheKey);
  if (hit) {
    tileCache.delete(cacheKey);
    tileCache.set(cacheKey, hit);
    return { data: hit.slice(0) };
  }

  const reqs = resolveLightningTileRequests(z, x, y);
  if (reqs.length === 0) return { data: EMPTY_PNG_BYTES.slice(0) };
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

  const reqGen = cacheGeneration;
  const results = await Promise.all(
    reqs.map(async (r) => {
      const fetched = await fetchTilePixels(r.url, signal);
      return { kind: r.kind, pixels: fetched.pixels, ok: fetched.ok };
    }),
  );
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

  const allOk = results.every((r) => r.ok);
  const valid = results.filter(
    (r): r is { kind: LightningSourceKind; pixels: Uint8ClampedArray; ok: boolean } =>
      r.pixels !== null,
  );
  if (valid.length === 0) {
    if (allOk && reqGen === cacheGeneration) cacheSetTile(cacheKey, EMPTY_PNG_BYTES.slice(0));
    return { data: EMPTY_PNG_BYTES.slice(0) };
  }

  const { field, anyFlash } = buildGlmDensityField(valid);
  if (!anyFlash) {
    if (allOk && reqGen === cacheGeneration) cacheSetTile(cacheKey, EMPTY_PNG_BYTES.slice(0));
    return { data: EMPTY_PNG_BYTES.slice(0) };
  }

  if (reqGen === cacheGeneration) {
    recordGlmFlashPeaks(field, bucket, z, x, y);
  }

  const png = await encodeRgbaToPng(renderGlmRgbaWithHalo(field, theme));
  if (reqGen === cacheGeneration) {
    cacheSetTile(cacheKey, png);
  }
  return { data: png.slice(0) };
}

/**
 * Registers the `baric-glm://` custom MapLibre protocol once.
 * Fuses GOES-East (GOES-19), GOES-West (GOES-18) GLM Flash Extent Density tiles from
 * UW-Madison SSEC RealEarth and EUMETSAT MTG-I1 Lightning Imager (`mtg_fd:li_afa`) tiles
 * across Europe, Africa, the Middle East & Atlantic (`Access-Control-Allow-Origin: *`)
 * into luminous electric gold-white flashes with theme-adaptive contrast.
 */
export function registerBaricGlmProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;

  maplibregl.addProtocol('baric-glm', (params, abortController): Promise<{ data: ArrayBuffer }> =>
    handleBaricGlmRequest(params.url, abortController.signal),
  );
}

export function clearBaricGlmCache(): void {
  cacheGeneration++;
  tileCache.clear();
  glmFlashesByTile.clear();
  notifyGlmFlashListeners();
}

registerLazyCacheClearer(clearBaricGlmCache);
registerGlmFlashReader(getCachedGlmFlashes);
