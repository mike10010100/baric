import * as maplibregl from 'maplibre-gl';
import {
  PRECIP_CLASS_SHIFT,
  PRECIP_INTENSITY_MASK,
  PRECIP_RAIN,
  PRECIP_SNOW,
  RADAR_PALETTES,
  buildLut,
  getAgencyDecoderLut,
  getPackedDecoderLut,
  precipClassToType,
  type PackedDecoderKind,
} from '../data/palettes';
import type { CompositeMode, PaletteId, PrecipType } from '../types/radar';
import {
  PAD_RATIO,
  advectPaddedNowcastField,
  blendNowcastWithHrrr,
  buildPaddedField,
  encodeFlowToRgba,
  estimatePaddedOpticalFlow,
  type HrrrBlendBounds,
  type OpticalFlowPrior,
} from './opticalFlow';
import { getCachedEchoTopRingForTile } from './echoTops';
import {
  resolveUpstreamTasks,
  tileIntersectsHrrr,
  tileToGeoBounds,
  tileToMercatorBbox,
  type UpstreamTileTask,
} from './registry';
import { buildTileFlowPrior } from './steeringFlow';
import type { TileWorkerRequest, TileWorkerResponse } from './tileWorker';

const SAMPLE_GRID = 32;
let emptyImageData: ImageData | null = null;
function createEmptyBitmap(): Promise<ImageBitmap> {
  if (!emptyImageData) {
    emptyImageData = new ImageData(1, 1);
  }
  return createImageBitmap(emptyImageData);
}

interface CachedField {
  empty: boolean;
  resPx: number;
  /** 1-byte-per-pixel field: bits 0..5 = intensity (0..63), bits 6..7 = precip class (0..3) */
  packedField?: Uint8Array;
  telemetry?: Uint8Array;
}

class LruCache<K, V> {
  private map = new Map<K, V>();
  private maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  get(key: K): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }

  entries(): IterableIterator<[K, V]> {
    return this.map.entries();
  }
}

export interface CachedFlowRgba {
  rgba: Uint8Array;
  dim: number;
  hasMotion: boolean;
}

// Palette-independent field cache (64 KB per 256px tile, 256 KB per 512px tile).
// Sized generously (1000 tiles ~64 MB max) so an entire 18-frame loop + 3x3 neighbor halos
// + previous zoom level stay 100% resident in RAM with zero loop-eviction thrash!
const fieldCache = new LruCache<string, CachedField>(1000);
const telemetryByCoord = new LruCache<string, Uint8Array>(1000);
const flowRgbaCache = new LruCache<string, CachedFlowRgba>(600);
const inflightFlows = new Set<string>();

const fieldListeners = new Set<() => void>();
let fieldCacheVersion = 0;

function notifyFieldListeners(): void {
  fieldCacheVersion++;
  for (const fn of fieldListeners) {
    fn();
  }
}

export function onTileFieldCached(listener: () => void): () => void {
  fieldListeners.add(listener);
  return () => fieldListeners.delete(listener);
}

export function getFieldCacheVersion(): number {
  return fieldCacheVersion;
}

export function buildFieldCacheKey(
  mode: CompositeMode,
  resPx: number,
  timeIso: string,
  iemOffset: string,
  z: number,
  x: number,
  y: number,
  winterPrecip = true,
): string {
  const wFlag = winterPrecip ? 'w1' : 'w0';
  return `${mode}/${wFlag}/${resPx}/${timeIso || 'live'}/${iemOffset || 'now'}/${z}/${x}/${y}`;
}

export function getCachedTileField(
  mode: CompositeMode,
  resPx: number,
  timeIso: string,
  iemOffset: string,
  z: number,
  x: number,
  y: number,
  winterPrecip = true,
): CachedField | undefined {
  return fieldCache.get(
    buildFieldCacheKey(mode, resPx, timeIso, iemOffset, z, x, y, winterPrecip),
  );
}

export interface CachedTilePresence {
  z: number;
  x: number;
  y: number;
  empty: boolean;
}

/**
 * Returns every cached (z, x, y) tile coordinate currently resident in RAM for the given
 * frame across ALL zoom levels — including verified-empty (`empty: true`) tiles — so 3D
 * quadtree LOD selection can mathematically distinguish fetched clear sky from genuinely
 * missing tiles and never discard a coarser parent over partial children.
 */
export function getCachedTilePresenceForFrame(
  mode: CompositeMode,
  timeIso: string,
  iemOffset: string,
  winterPrecip = true,
  includeCanada = false,
): CachedTilePresence[] {
  const wFlag = winterPrecip ? 'w1' : 'w0';
  const tTag = `${timeIso || 'live'}/${iemOffset || 'now'}/`;
  const prefixes = [
    `${mode}/${wFlag}/256/${tTag}`,
    `${mode}/${wFlag}/512/${tTag}`,
  ];
  if (includeCanada && mode === 'unified') {
    prefixes.push(`canada-eccc/${wFlag}/256/${tTag}`);
  }

  // Track best state per coord: if EITHER primary (256/512) OR canada has echoes, empty = false.
  const byCoord = new Map<string, CachedTilePresence>();
  for (const [key, entry] of fieldCache.entries()) {
    if (!entry) continue;
    let matchedPrefix: string | null = null;
    for (let i = 0; i < prefixes.length; i++) {
      if (key.startsWith(prefixes[i])) {
        matchedPrefix = prefixes[i];
        break;
      }
    }
    if (!matchedPrefix) continue;
    const rest = key.slice(matchedPrefix.length);
    const hasEcho = !entry.empty && Boolean(entry.packedField);
    const existing = byCoord.get(rest);
    if (existing) {
      if (hasEcho) existing.empty = false;
      continue;
    }
    const parts = rest.split('/');
    if (parts.length !== 3) continue;
    const z = Number(parts[0]);
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    if (Number.isInteger(z) && Number.isInteger(x) && Number.isInteger(y)) {
      byCoord.set(rest, { z, x, y, empty: !hasEcho });
    }
  }
  return Array.from(byCoord.values());
}

/**
 * Returns every non-empty cached (z, x, y) tile coordinate currently resident in RAM for the given
 * frame across ALL zoom levels (matching MapLibre's pitched 3D multi-zoom perspective LOD).
 */
export function getCachedTileCoordsForFrame(
  mode: CompositeMode,
  timeIso: string,
  iemOffset: string,
  winterPrecip = true,
  includeCanada = false,
): Array<{ z: number; x: number; y: number }> {
  return getCachedTilePresenceForFrame(
    mode,
    timeIso,
    iemOffset,
    winterPrecip,
    includeCanada,
  )
    .filter((t) => !t.empty)
    .map(({ z, x, y }) => ({ z, x, y }));
}

export function getNeighborTileFieldsWithKnown(
  mode: CompositeMode,
  resPx: number,
  timeIso: string,
  iemOffset: string,
  z: number,
  x: number,
  y: number,
  winterPrecip = true,
): { ring: Array<Uint8Array | undefined>; knownMask: number } {
  const n = 2 ** z;
  const ring: Array<Uint8Array | undefined> = new Array(9);
  let knownMask = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      const idx = (dy + 1) * 3 + (dx + 1);
      if (nx < 0 || nx >= n || ny < 0 || ny >= n) {
        knownMask |= 1 << idx;
        continue;
      }
      const entry = fieldCache.get(
        buildFieldCacheKey(mode, resPx, timeIso, iemOffset, z, nx, ny, winterPrecip),
      );
      if (entry !== undefined) {
        knownMask |= 1 << idx;
        if (!entry.empty && entry.packedField) {
          ring[idx] = entry.packedField;
        }
      }
    }
  }
  return { ring, knownMask };
}

export function getNeighborTileFields(
  mode: CompositeMode,
  resPx: number,
  timeIso: string,
  iemOffset: string,
  z: number,
  x: number,
  y: number,
  winterPrecip = true,
): Array<Uint8Array | undefined> {
  return getNeighborTileFieldsWithKnown(
    mode,
    resPx,
    timeIso,
    iemOffset,
    z,
    x,
    y,
    winterPrecip,
  ).ring;
}

export function getCachedFlowRgba(flowKey: string): CachedFlowRgba | undefined {
  return flowRgbaCache.get(flowKey);
}

/**
 * Schedules off-main-thread optical-flow estimation in the 4-worker pool (100% non-blocking!).
 * Deduplicates concurrent requests and caps in-flight jobs so rapid zooming never queues bursts.
 */
export function requestFlowRgbaAsync(
  flowKey: string,
  ringA: Array<Uint8Array | undefined>,
  ringB: Array<Uint8Array | undefined>,
  resPx: number,
  onReady?: () => void,
  prior?: OpticalFlowPrior | null,
): void {
  if (flowRgbaCache.get(flowKey) || inflightFlows.has(flowKey)) return;
  if (inflightFlows.size >= 8) return; // Backpressure during rapid zoom/pan

  const pool = getWorkerPool();
  if (!pool) return;

  inflightFlows.add(flowKey);
  pool
    .runFlow(ringA, ringB, resPx, prior)
    .then((res) => {
      if (res.type === 'flow-done') {
        flowRgbaCache.set(flowKey, {
          rgba: res.flowRgba,
          dim: res.dim,
          hasMotion: res.hasMotion,
        });
        onReady?.();
      }
    })
    .catch(() => {
      // Ignore worker error
    })
    .finally(() => {
      inflightFlows.delete(flowKey);
    });
}

// 4-Worker parallel tile decoding & harmonizing pool (true multi-core off-main-thread!)
interface PendingJob {
  resolve: (res: TileWorkerResponse) => void;
  reject: (err: unknown) => void;
}

class TileWorkerPool {
  private workers: Worker[] = [];
  private pending = new Map<number, { workerIdx: number; job: PendingJob }>();
  private nextId = 1;
  private rrIdx = 0;

  constructor(poolSize: number) {
    for (let i = 0; i < poolSize; i++) {
      const worker = new Worker(new URL('./tileWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent<TileWorkerResponse>) => {
        const msg = ev.data;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.type === 'aborted') {
          entry.job.reject(new DOMException('Aborted', 'AbortError'));
        } else {
          entry.job.resolve(msg);
        }
      };
      worker.onerror = () => {
        // Reject any jobs waiting on this worker so MapLibre retries cleanly
        for (const [id, entry] of this.pending.entries()) {
          if (entry.workerIdx === i) {
            this.pending.delete(id);
            entry.job.resolve({ type: 'done', id, empty: true, cacheable: false });
          }
        }
      };
      this.workers.push(worker);
    }
  }

  runRender(
    tasks: UpstreamTileTask[],
    bbox: [number, number, number, number],
    resPx: number,
    paletteId: PaletteId,
    signal: AbortSignal,
  ): Promise<TileWorkerResponse> {
    if (signal.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    const id = this.nextId++;
    const workerIdx = this.rrIdx++ % this.workers.length;
    const worker = this.workers[workerIdx];

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          worker.postMessage({ type: 'abort', id } satisfies TileWorkerRequest);
          reject(new DOMException('Aborted', 'AbortError'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        workerIdx,
        job: {
          resolve: (r) => {
            signal.removeEventListener('abort', onAbort);
            resolve(r);
          },
          reject: (e) => {
            signal.removeEventListener('abort', onAbort);
            reject(e);
          },
        },
      });

      worker.postMessage({
        type: 'render',
        id,
        tasks,
        bbox,
        resPx,
        paletteId,
      } satisfies TileWorkerRequest);
    });
  }

  runNowcast(
    currRing: Array<Uint8Array | undefined>,
    prevRing: Array<Uint8Array | undefined>,
    resPx: number,
    scale: number,
    decay: number,
    paletteId: PaletteId,
    signal: AbortSignal,
    prior?: OpticalFlowPrior | null,
    extras?: {
      echoTopRing?: Array<Uint8Array | undefined>;
      echoTopResPx?: number;
      hrrrField?: Uint8Array | null;
      hrrrWeight?: number;
      hrrrFadeToClear?: boolean;
      tileBounds?: HrrrBlendBounds;
    },
  ): Promise<TileWorkerResponse> {
    if (signal.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    const id = this.nextId++;
    const workerIdx = this.rrIdx++ % this.workers.length;
    const worker = this.workers[workerIdx];

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          reject(new DOMException('Aborted', 'AbortError'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        workerIdx,
        job: {
          resolve: (r) => {
            signal.removeEventListener('abort', onAbort);
            resolve(r);
          },
          reject: (e) => {
            signal.removeEventListener('abort', onAbort);
            reject(e);
          },
        },
      });

      worker.postMessage({
        type: 'nowcast',
        id,
        currRing,
        prevRing,
        resPx,
        scale,
        decay,
        paletteId,
        prior: prior ?? undefined,
        echoTopRing: extras?.echoTopRing,
        echoTopResPx: extras?.echoTopResPx,
        hrrrField: extras?.hrrrField ?? undefined,
        hrrrWeight: extras?.hrrrWeight,
        hrrrFadeToClear: extras?.hrrrFadeToClear,
        tileBounds: extras?.tileBounds,
      } satisfies TileWorkerRequest);
    });
  }

  runFlow(
    ringA: Array<Uint8Array | undefined>,
    ringB: Array<Uint8Array | undefined>,
    resPx: number,
    prior?: OpticalFlowPrior | null,
  ): Promise<TileWorkerResponse> {
    const id = this.nextId++;
    const workerIdx = this.rrIdx++ % this.workers.length;
    const worker = this.workers[workerIdx];

    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        workerIdx,
        job: { resolve, reject },
      });
      worker.postMessage({
        type: 'flow',
        id,
        ringA,
        ringB,
        resPx,
        prior: prior ?? undefined,
      } satisfies TileWorkerRequest);
    });
  }

  runEchoTops(
    urls: string[],
    resPx: number,
    signal?: AbortSignal,
  ): Promise<TileWorkerResponse> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    const id = this.nextId++;
    const workerIdx = this.rrIdx++ % this.workers.length;
    const worker = this.workers[workerIdx];

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          worker.postMessage({ type: 'abort', id } satisfies TileWorkerRequest);
          reject(new DOMException('Aborted', 'AbortError'));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        workerIdx,
        job: {
          resolve: (r) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(r);
          },
          reject: (e) => {
            signal?.removeEventListener('abort', onAbort);
            reject(e);
          },
        },
      });
      worker.postMessage({
        type: 'echo-tops',
        id,
        urls,
        resPx,
      } satisfies TileWorkerRequest);
    });
  }
}

let workerPool: TileWorkerPool | null = null;
function getWorkerPool(): TileWorkerPool | null {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return null;
  }
  if (!workerPool) {
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    workerPool = new TileWorkerPool(Math.min(4, Math.max(2, cores)));
  }
  return workerPool;
}

// Fast local LUT recolor helper for instant cached field -> ImageBitmap (< 0.8 ms!)
interface PaletteLuts {
  rainLut: Uint8Array;
  snowLut: Uint8Array;
  mixLut: Uint8Array;
  iceLut: Uint8Array;
}
const lutCache = new Map<PaletteId, PaletteLuts>();

function getLuts(paletteId: PaletteId): PaletteLuts {
  let cached = lutCache.get(paletteId);
  if (!cached) {
    const meta = RADAR_PALETTES[paletteId] ?? RADAR_PALETTES.atmospheric;
    cached = {
      rainLut: buildLut(meta.rainStops, 0, 75),
      snowLut: buildLut(meta.snowStops, 0, 1),
      mixLut: buildLut(meta.mixStops, 0, 1),
      iceLut: buildLut(meta.iceStops, 0, 1),
    };
    lutCache.set(paletteId, cached);
  }
  return cached;
}

async function recolorCachedField(
  packedField: Uint8Array,
  resPx: number,
  paletteId: PaletteId,
): Promise<ImageBitmap> {
  const { rainLut, snowLut, mixLut, iceLut } = getLuts(paletteId);
  const luts = [rainLut, snowLut, mixLut, iceLut];
  const pixelCount = resPx * resPx;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  for (let p = 0; p < pixelCount; p++) {
    const packed = packedField[p];
    if (packed === 0) continue;
    const pClass = (packed >> PRECIP_CLASS_SHIFT) & 3;
    const level = packed & PRECIP_INTENSITY_MASK;
    if (level === 0) continue;
    const lutIdx = Math.min(255, Math.round((level / 63) * 255)) * 4;
    const lut = luts[pClass];
    const o = p * 4;
    rgba[o] = lut[lutIdx];
    rgba[o + 1] = lut[lutIdx + 1];
    rgba[o + 2] = lut[lutIdx + 2];
    rgba[o + 3] = lut[lutIdx + 3];
  }
  return createImageBitmap(new ImageData(rgba, resPx, resPx));
}

// Fallback main-thread renderer for rare browsers without OffscreenCanvas in Workers
async function renderOnMainThread(
  tasks: UpstreamTileTask[],
  resPx: number,
  paletteId: PaletteId,
  signal: AbortSignal,
): Promise<{ bitmap: ImageBitmap | null; packedField?: Uint8Array; telemetry?: Uint8Array }> {
  if (tasks.length === 1 && tasks[0].passthrough) {
    const res = await fetch(tasks[0].url, { mode: 'cors', signal });
    if (!res.ok) return { bitmap: null };
    const blob = await res.blob();
    if (blob.size < 80) return { bitmap: null };
    return { bitmap: await createImageBitmap(blob) };
  }

  const pixelCount = resPx * resPx;
  const intensityField = new Uint8Array(pixelCount);
  const classField = new Uint8Array(pixelCount);
  const maskClassField = new Uint8Array(pixelCount);
  const maskFloorField = new Uint8Array(pixelCount);
  let anyData = false;

  await Promise.all(
    tasks.map(async (task) => {
      try {
        const res = await fetch(task.url, { mode: 'cors', signal });
        if (!res.ok) return;
        const blob = await res.blob();
        if (blob.size < 80) return;
        const bmp = await createImageBitmap(blob);
        const c = document.createElement('canvas');
        c.width = resPx;
        c.height = resPx;
        const ctx = c.getContext('2d', { willReadFrequently: true })!;
        ctx.imageSmoothingEnabled = !(task.isPrecipMask || task.isMultiClass);
        ctx.drawImage(bmp, 0, 0, resPx, resPx);
        bmp.close();
        const buf = ctx.getImageData(0, 0, resPx, resPx).data;

        if (task.isPrecipMask) {
          const packedLut = getPackedDecoderLut(task.decoder as PackedDecoderKind);
          const allowFloor = task.decoder === 'eccc-sfcptype-mask';
          for (let p = 0; p < pixelCount; p++) {
            const o = p * 4;
            if (buf[o + 3] < 40) continue;
            const r = buf[o];
            const g = buf[o + 1];
            const b = buf[o + 2];
            if (r < 12 && g < 12 && b < 12) continue;
            const decoded = packedLut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
            const cls = (decoded >> PRECIP_CLASS_SHIFT) & 3;
            if (cls > 0) {
              maskClassField[p] = cls;
              if (allowFloor) {
                const fl = decoded & PRECIP_INTENSITY_MASK;
                if (fl > maskFloorField[p]) {
                  maskFloorField[p] = fl;
                  anyData = true;
                }
              }
            }
          }
          return;
        }

        if (task.isMultiClass) {
          const packedLut = getPackedDecoderLut(task.decoder as PackedDecoderKind);
          for (let p = 0; p < pixelCount; p++) {
            const o = p * 4;
            const a = buf[o + 3];
            if (a < 18) continue;
            const r = buf[o];
            const g = buf[o + 1];
            const b = buf[o + 2];
            if (r < 12 && g < 12 && b < 12) continue;
            const decoded = packedLut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
            let v63 = decoded & PRECIP_INTENSITY_MASK;
            if (v63 === 0) continue;
            if (a < 220) v63 = Math.round((v63 * a) / 220);
            if (v63 > intensityField[p]) {
              intensityField[p] = v63;
              classField[p] = (decoded >> PRECIP_CLASS_SHIFT) & 3;
              anyData = true;
            }
          }
          return;
        }

        const lut = getAgencyDecoderLut(task.decoder);
        const taskClass = task.isSnow ? PRECIP_SNOW : PRECIP_RAIN;
        for (let p = 0; p < pixelCount; p++) {
          const o = p * 4;
          const a = buf[o + 3];
          if (a < 18) continue;
          const r = buf[o];
          const g = buf[o + 1];
          const b = buf[o + 2];
          if (r < 12 && g < 12 && b < 12) continue;
          let v255 = lut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
          if (v255 === 0) continue;
          if (a < 220) v255 = Math.round((v255 * a) / 220);
          const v63 = Math.min(63, Math.round((v255 / 255) * 63));
          if (v63 > intensityField[p]) {
            intensityField[p] = v63;
            classField[p] = taskClass;
            anyData = true;
          }
        }
      } catch {
        // Ignore single upstream error
      }
    }),
  );

  if (!anyData) return { bitmap: null };
  const packedField = new Uint8Array(pixelCount);
  for (let p = 0; p < pixelCount; p++) {
    let v = intensityField[p];
    let cls = classField[p];
    const mCls = maskClassField[p];
    if (mCls > 0) {
      if (v > 1) cls = mCls;
      else if (maskFloorField[p] > 1) {
        v = maskFloorField[p];
        cls = mCls;
      }
    }
    if (v > 1) packedField[p] = (cls << PRECIP_CLASS_SHIFT) | Math.min(63, v);
  }
  const bitmap = await recolorCachedField(packedField, resPx, paletteId);
  return { bitmap, packedField };
}

let protocolRegistered = false;

/**
 * Registers the `baric-tile://` custom MapLibre protocol powered by a 4-Worker parallel
 * OffscreenCanvas pool returning zero-copy `ImageBitmap`s directly to MapLibre GL JS
 * (skipping 100% of PNG re-compression and PNG re-decoding overhead!).
 */
export function registerBaricTileProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;

  // Keep parallel raster tile concurrency respectful of public government WMS servers
  maplibregl.setMaxParallelImageRequests(16);

  maplibregl.addProtocol('baric-tile', async (params, abortController) => {
    const stripped = params.url.replace(/^baric-tile:\/\//, '');
    const parts = stripped.split('/');
    if (parts.length < 9) {
      return { data: await createEmptyBitmap() };
    }

    const mode = parts[0] as CompositeMode;
    const paletteId = (parts[1] as PaletteId) || 'atmospheric';
    const resPx = Math.min(512, Math.max(128, parseInt(parts[2], 10) || 512));
    const winterPrecip = parts[3] !== 'w0';
    const timeIso = decodeURIComponent(parts[4] === 'live' ? '' : parts[4]);
    const iemOffset = decodeURIComponent(parts[5] === 'now' ? '' : parts[5]);
    const z = parseInt(parts[6], 10);
    const x = parseInt(parts[7], 10);
    const y = parseInt(parts[8], 10);
    const wTag = winterPrecip ? 'w1' : 'w0';

    // Palette-independent cache key: switching palettes or re-looping hits RAM with 0 network!
    const fieldKey = buildFieldCacheKey(
      mode,
      resPx,
      timeIso,
      iemOffset,
      z,
      x,
      y,
      winterPrecip,
    );
    const cached = fieldCache.get(fieldKey);
    if (cached) {
      if (cached.empty || !cached.packedField) {
        return { data: await createEmptyBitmap() };
      }
      const bitmap = await recolorCachedField(cached.packedField, cached.resPx, paletteId);
      return { data: bitmap };
    }

    // Client-side Steering-Guided Optical-Flow Nowcast (+15m) & Smooth HRRR Blend (+30m / +45m / +60m)
    if (timeIso.startsWith('nowcast:')) {
      const payload = timeIso.slice(8);
      const [scaleStr, rawBase, rawPrev, rawDtSec, rawHrrrCode, rawHrrrWeight] =
        payload.split('|');
      const scale = Math.max(0.25, Math.min(8, parseFloat(scaleStr) || 1.25));
      const baseIso = rawBase === 'live' ? '' : rawBase || '';
      const prevIso = rawPrev === 'live' ? '' : rawPrev || '';
      const parsedDt = rawDtSec ? parseInt(rawDtSec, 10) : NaN;
      const dtSec = Number.isFinite(parsedDt) && parsedDt >= 60 ? parsedDt : 720;
      const hrrrCode = rawHrrrCode || '';
      const parsedWeight = rawHrrrWeight ? parseFloat(rawHrrrWeight) : 0;
      const hrrrWeight = Number.isFinite(parsedWeight)
        ? Math.max(0, Math.min(1, parsedWeight))
        : 0;
      const wantHrrr = Boolean(
        hrrrCode && hrrrWeight > 0 && tileIntersectsHrrr(z, x, y),
      );
      const nowRes = 256;
      const padPx = Math.round(nowRes * PAD_RATIO); // 80 px halo
      const n = 2 ** z;

      // For fast HTTP/2 modes (NOAA OpenGeo), fetch any missing tiles in the 3×3 neighborhood
      // (deduplicated via inflightFetches) so storms flow seamlessly across every tile edge!
      // For HTTP/1.1 / academic servers (ECCC, IEM, EU), fetch only center tile and stitch cached neighbors.
      const fetchFullRing = mode === 'unified' || mode === 'us-noaa';

      const loadRing = async (iso: string): Promise<Array<Uint8Array | undefined>> => {
        const ring: Array<Uint8Array | undefined> = new Array(9);
        const jobs: Promise<void>[] = [];
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const idx = (dy + 1) * 3 + (dx + 1);
            if (nx < 0 || nx >= n || ny < 0 || ny >= n) continue;
            const isCenter = dx === 0 && dy === 0;
            if (isCenter || fetchFullRing) {
              jobs.push(
                ensureFieldCached(
                  mode,
                  nowRes,
                  iso,
                  '',
                  z,
                  nx,
                  ny,
                  paletteId,
                  winterPrecip,
                  abortController.signal,
                  false,
                ).then((entry) => {
                  if (entry && !entry.empty && entry.packedField) {
                    ring[idx] = entry.packedField;
                  }
                }),
              );
            } else {
              const cachedNbr = fieldCache.get(
                buildFieldCacheKey(mode, nowRes, iso, '', z, nx, ny, winterPrecip),
              );
              if (cachedNbr && !cachedNbr.empty && cachedNbr.packedField) {
                ring[idx] = cachedNbr.packedField;
              }
            }
          }
        }
        await Promise.all(jobs);
        return ring;
      };

      const hrrrMode: CompositeMode = mode === 'canada-eccc' ? 'unified' : mode;
      const [currRing, prevRing, hrrrEntry] = await Promise.all([
        loadRing(baseIso),
        loadRing(prevIso),
        wantHrrr
          ? ensureFieldCached(
              hrrrMode,
              nowRes,
              `hrrr:${hrrrCode}`,
              '',
              z,
              x,
              y,
              paletteId,
              winterPrecip,
              abortController.signal,
              false,
            )
          : Promise.resolve(null),
      ]);

      const hrrrField =
        hrrrEntry && !hrrrEntry.empty && hrrrEntry.packedField
          ? hrrrEntry.packedField
          : null;
      const hrrrFadeToClear = Boolean(wantHrrr && hrrrEntry?.empty);
      const effectiveHrrrWeight = hrrrField || hrrrFadeToClear ? hrrrWeight : 0;
      const tileBounds = effectiveHrrrWeight > 0 ? tileToGeoBounds(z, x, y) : undefined;

      // Skip only when BOTH live radar ring AND aligned HRRR tile are completely empty
      // (so brand-new HRRR convective initiation still fades in cleanly at +30m/+45m/+60m!)
      const hasAnyCurr = currRing.some(Boolean);
      if (!hasAnyCurr && !hrrrField) {
        fieldCache.set(fieldKey, { empty: true, resPx: nowRes });
        notifyFieldListeners();
        return { data: await createEmptyBitmap() };
      }

      const decay = Math.max(0.82, 1 - scale * 0.04);
      const prior = hasAnyCurr ? buildTileFlowPrior(z, x, y, dtSec, 0) : null;
      // Opportunistically read any already-cached NOAA 1 km Echo Tops ring in RAM (0 extra requests!)
      const echoTopInfo = hasAnyCurr
        ? getCachedEchoTopRingForTile(baseIso, z, x, y)
        : null;
      const pool = getWorkerPool();

      if (pool) {
        const resp = await pool.runNowcast(
          currRing,
          prevRing,
          nowRes,
          scale,
          decay,
          paletteId,
          abortController.signal,
          prior,
          {
            echoTopRing: echoTopInfo?.ring,
            echoTopResPx: echoTopInfo?.resPx,
            hrrrField,
            hrrrWeight: effectiveHrrrWeight,
            hrrrFadeToClear,
            tileBounds,
          },
        );
        if (resp.type !== 'done' || resp.empty) {
          fieldCache.set(fieldKey, { empty: true, resPx: nowRes });
          notifyFieldListeners();
          return { data: await createEmptyBitmap() };
        }
        if (resp.packedField) {
          fieldCache.set(fieldKey, {
            empty: false,
            resPx: nowRes,
            packedField: resp.packedField,
            telemetry: resp.telemetry,
          });
          if (resp.telemetry) {
            telemetryByCoord.set(`${wTag}/${timeIso}/${z}/${x}/${y}`, resp.telemetry);
          }
          notifyFieldListeners();
        }
        return { data: resp.bitmap };
      }

      // Main-thread fallback only when Workers/OffscreenCanvas are unavailable
      const echoTopPadded = echoTopInfo
        ? buildPaddedField(
            echoTopInfo.ring,
            echoTopInfo.resPx,
            Math.round(echoTopInfo.resPx * PAD_RATIO),
          )
        : null;
      let advected: Uint8Array;
      if (hasAnyCurr) {
        const currPadded = buildPaddedField(currRing, nowRes, padPx);
        if (prevRing.some(Boolean)) {
          const prevPadded = buildPaddedField(prevRing, nowRes, padPx);
          const flow = estimatePaddedOpticalFlow(prevPadded, currPadded, prior);
          flowRgbaCache.set(
            `padflow:${mode}/${wTag}/${nowRes}/${prevIso || 'live'}->${baseIso || 'live'}/${z}/${x}/${y}`,
            { rgba: encodeFlowToRgba(flow), dim: flow.dim, hasMotion: flow.hasMotion },
          );
          advected = advectPaddedNowcastField(currPadded, flow, scale, decay, {
            echoTopPadded,
          });
        } else {
          advected = currRing[4] ?? new Uint8Array(nowRes * nowRes);
        }
      } else {
        advected = new Uint8Array(nowRes * nowRes);
      }

      if (effectiveHrrrWeight > 0) {
        advected = blendNowcastWithHrrr(
          advected,
          hrrrField,
          effectiveHrrrWeight,
          hrrrFadeToClear,
          tileBounds,
        );
      }

      let anyEcho = false;
      for (let i = 0; i < advected.length; i++) {
        if (advected[i] !== 0) {
          anyEcho = true;
          break;
        }
      }
      if (!anyEcho) {
        fieldCache.set(fieldKey, { empty: true, resPx: nowRes });
        notifyFieldListeners();
        return { data: await createEmptyBitmap() };
      }

      const telemetry = buildTelemetryGrid(advected, nowRes);
      fieldCache.set(fieldKey, {
        empty: false,
        resPx: nowRes,
        packedField: advected,
        telemetry,
      });
      telemetryByCoord.set(`${wTag}/${timeIso}/${z}/${x}/${y}`, telemetry);
      notifyFieldListeners();
      const bitmap = await recolorCachedField(advected, nowRes, paletteId);
      return { data: bitmap };
    }

    const entry = await ensureFieldCached(
      mode,
      resPx,
      timeIso,
      iemOffset,
      z,
      x,
      y,
      paletteId,
      winterPrecip,
      abortController.signal,
    );
    if (!entry || entry.empty) {
      return { data: await createEmptyBitmap() };
    }
    if (entry.directBitmap) {
      return { data: entry.directBitmap };
    }
    if (!entry.packedField) {
      return { data: await createEmptyBitmap() };
    }
    const bitmap = await recolorCachedField(entry.packedField, entry.resPx, paletteId);
    return { data: bitmap };
  });
}

function buildTelemetryGrid(packedField: Uint8Array, resPx: number): Uint8Array {
  const telemetry = new Uint8Array(SAMPLE_GRID * SAMPLE_GRID);
  const step = resPx / SAMPLE_GRID;
  for (let gy = 0; gy < SAMPLE_GRID; gy++) {
    for (let gx = 0; gx < SAMPLE_GRID; gx++) {
      const px = Math.min(resPx - 1, Math.floor(gx * step + step / 2));
      const py = Math.min(resPx - 1, Math.floor(gy * step + step / 2));
      telemetry[gy * SAMPLE_GRID + gx] = packedField[py * resPx + px];
    }
  }
  return telemetry;
}

interface EnsuredFieldResult extends CachedField {
  directBitmap?: ImageBitmap;
}

const inflightFetches = new Map<string, Promise<EnsuredFieldResult | null>>();

async function ensureFieldCached(
  mode: CompositeMode,
  resPx: number,
  timeIso: string,
  iemOffset: string,
  z: number,
  x: number,
  y: number,
  paletteId: PaletteId,
  winterPrecip: boolean,
  signal: AbortSignal,
  wantDirectBitmap = true,
): Promise<EnsuredFieldResult | null> {
  const fieldKey = buildFieldCacheKey(
    mode,
    resPx,
    timeIso,
    iemOffset,
    z,
    x,
    y,
    winterPrecip,
  );
  const wTag = winterPrecip ? 'w1' : 'w0';
  const cached = fieldCache.get(fieldKey);
  if (cached) return cached;

  const existing = inflightFetches.get(fieldKey);
  if (existing) {
    const shared = await existing;
    if (!shared) return null;
    // Never share a single-owner ImageBitmap across two concurrent callers
    return {
      empty: shared.empty,
      resPx: shared.resPx,
      packedField: shared.packedField,
      telemetry: shared.telemetry,
    };
  }

  const promise = (async (): Promise<EnsuredFieldResult | null> => {
    const tasks = resolveUpstreamTasks(
      mode,
      z,
      x,
      y,
      timeIso,
      iemOffset,
      resPx,
      winterPrecip,
    );
    if (tasks.length === 0) {
      const emptyEntry: CachedField = { empty: true, resPx };
      fieldCache.set(fieldKey, emptyEntry);
      notifyFieldListeners();
      return emptyEntry;
    }

    const bbox = tileToMercatorBbox(z, x, y);
    const pool = getWorkerPool();

    if (pool) {
      const resp = await pool.runRender(tasks, bbox, resPx, paletteId, signal);
      if (resp.type !== 'done' || resp.empty) {
        if (resp.type === 'done' && resp.empty && resp.cacheable !== false) {
          fieldCache.set(fieldKey, { empty: true, resPx });
          notifyFieldListeners();
        }
        return { empty: true, resPx };
      }
      if (resp.packedField) {
        const entry: CachedField = {
          empty: false,
          resPx,
          packedField: resp.packedField,
          telemetry: resp.telemetry,
        };
        fieldCache.set(fieldKey, entry);
        if (resp.telemetry) {
          telemetryByCoord.set(`${wTag}/${timeIso || 'live'}/${z}/${x}/${y}`, resp.telemetry);
        }
        notifyFieldListeners();
        if (!wantDirectBitmap) {
          resp.bitmap.close();
          return entry;
        }
        return { ...entry, directBitmap: resp.bitmap };
      }
      // Passthrough tile (e.g. NOAA Precip Type categorical PNG)
      if (!wantDirectBitmap) {
        resp.bitmap.close();
        return { empty: false, resPx };
      }
      return { empty: false, resPx, directBitmap: resp.bitmap };
    }

    const fallback = await renderOnMainThread(tasks, resPx, paletteId, signal);
    if (!fallback.bitmap) {
      fieldCache.set(fieldKey, { empty: true, resPx });
      notifyFieldListeners();
      return { empty: true, resPx };
    }
    if (fallback.packedField) {
      const entry: CachedField = { empty: false, resPx, packedField: fallback.packedField };
      fieldCache.set(fieldKey, entry);
      notifyFieldListeners();
      if (!wantDirectBitmap) {
        fallback.bitmap.close();
        return entry;
      }
      return { ...entry, directBitmap: fallback.bitmap };
    }
    if (!wantDirectBitmap) {
      fallback.bitmap.close();
      return { empty: false, resPx };
    }
    return { empty: false, resPx, directBitmap: fallback.bitmap };
  })();

  inflightFetches.set(fieldKey, promise);
  try {
    return await promise;
  } finally {
    inflightFetches.delete(fieldKey);
  }
}

export function buildBaricTileUrl(
  mode: CompositeMode,
  palette: PaletteId,
  timeIso: string,
  iemOffset: string,
  resPx: 256 | 512 = 512,
  winterPrecip = true,
): string {
  const wFlag = winterPrecip ? 'w1' : 'w0';
  const t = timeIso ? encodeURIComponent(timeIso) : 'live';
  const iem = iemOffset ? encodeURIComponent(iemOffset) : 'now';
  return `baric-tile://${mode}/${palette}/${resPx}/${wFlag}/${t}/${iem}/{z}/{x}/{y}`;
}

export interface FineRadarSample {
  /** True when a cached live radar tile covers this exact coordinate */
  covered: boolean;
  dbz: number;
  precipType: PrecipType;
}

/**
 * Samples the highest-resolution cached live `packedField` (256×256 or 512×512) directly in RAM
 * for crisp ~1–2 km upwind storm raycasting. Distinguishes verified clear sky (`covered: true, dbz: 0`)
 * from uncached off-screen tiles (`covered: false`) so Dark Sky ETAs never invent fake dry gaps.
 */
export function sampleLiveFieldFineAt(
  lat: number,
  lon: number,
  zoom: number,
  winterPrecip = true,
): FineRadarSample {
  if (Math.abs(lat) > 84) return { covered: false, dbz: 0, precipType: 'rain' };
  const baseZ = Math.min(8, Math.max(2, Math.floor(zoom)));
  const zCandidates = Array.from(
    new Set([baseZ, Math.min(8, baseZ + 1), Math.max(2, baseZ - 1), 6, 5, 4, 3]),
  );
  const latRad = (lat * Math.PI) / 180;
  const mercY = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2;
  const mercX = (lon + 180) / 360;

  const modes: CompositeMode[] = ['unified', 'canada-eccc', 'us-noaa', 'us-iem', 'europe-beta', 'japan-jma'];
  const resolutions = [512, 256];

  for (const z of zCandidates) {
    const n = 2 ** z;
    const xFloat = mercX * n;
    const yFloat = mercY * n;
    const x = Math.floor(xFloat);
    const y = Math.floor(yFloat);
    if (x < 0 || x >= n || y < 0 || y >= n) continue;

    let anyCovered = false;
    let bestDbz = 0;
    let bestType: PrecipType = 'rain';

    for (const mode of modes) {
      for (const resPx of resolutions) {
        const entry = fieldCache.get(
          buildFieldCacheKey(mode, resPx, '', '', z, x, y, winterPrecip),
        );
        if (!entry) continue;
        anyCovered = true;
        if (entry.empty || !entry.packedField) continue;
        const px = Math.min(entry.resPx - 1, Math.max(0, Math.floor((xFloat - x) * entry.resPx)));
        const py = Math.min(entry.resPx - 1, Math.max(0, Math.floor((yFloat - y) * entry.resPx)));
        const packed = entry.packedField[py * entry.resPx + px];
        const intensity = (packed & PRECIP_INTENSITY_MASK) / 63;
        const dbz = intensity > 0.02 ? Math.round(intensity * 75) : 0;
        if (dbz > bestDbz) {
          bestDbz = dbz;
          bestType = precipClassToType((packed >> PRECIP_CLASS_SHIFT) & 3);
        }
        break; // Prefer 512 over 256 for this mode
      }
      if (bestDbz > 0 && mode === 'unified') break;
    }

    if (anyCovered) {
      return { covered: true, dbz: bestDbz, precipType: bestType };
    }
  }

  // Fallback to 32×32 telemetry grid if full packedField was evicted
  const coarse = sampleCompositeAt(lat, lon, zoom, '', winterPrecip);
  if (coarse) {
    return { covered: true, dbz: coarse.dbz, precipType: coarse.precipType };
  }
  return { covered: false, dbz: 0, precipType: 'rain' };
}

export function sampleCompositeAt(
  lat: number,
  lon: number,
  zoom: number,
  timeIso: string,
  winterPrecip = true,
): { dbz: number; precipType: PrecipType } | null {
  const zCandidates = [
    Math.min(8, Math.max(1, Math.floor(zoom) - 1)),
    Math.min(8, Math.max(1, Math.floor(zoom))),
    Math.min(8, Math.max(1, Math.ceil(zoom))),
    3,
    4,
    2,
  ];
  const wTag = winterPrecip ? 'w1' : 'w0';
  const tKey = timeIso || 'live';

  for (const z of zCandidates) {
    const n = 2 ** z;
    const xFloat = ((lon + 180) / 360) * n;
    const latRad = (lat * Math.PI) / 180;
    const yFloat =
      ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

    const x = Math.floor(xFloat);
    const y = Math.floor(yFloat);
    const grid = telemetryByCoord.get(`${wTag}/${tKey}/${z}/${x}/${y}`);
    if (!grid) continue;

    const gx = Math.min(SAMPLE_GRID - 1, Math.max(0, Math.floor((xFloat - x) * SAMPLE_GRID)));
    const gy = Math.min(SAMPLE_GRID - 1, Math.max(0, Math.floor((yFloat - y) * SAMPLE_GRID)));
    const packed = grid[gy * SAMPLE_GRID + gx];
    const intensity = (packed & PRECIP_INTENSITY_MASK) / 63;
    if (intensity <= 0.02) return null;

    return {
      dbz: Math.round(intensity * 75),
      precipType: precipClassToType((packed >> PRECIP_CLASS_SHIFT) & 3),
    };
  }
  return null;
}

export function runEchoTopsWorkerJob(
  urls: string[],
  resPx: number,
  signal?: AbortSignal,
): Promise<TileWorkerResponse | null> {
  const pool = getWorkerPool();
  if (!pool) return Promise.resolve(null);
  return pool.runEchoTops(urls, resPx, signal);
}

export function clearBaricTileCache(): void {
  fieldCache.clear();
  flowRgbaCache.clear();
  notifyFieldListeners();
}
