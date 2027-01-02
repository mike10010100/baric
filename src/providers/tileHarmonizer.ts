import * as maplibregl from 'maplibre-gl';
import {
  PRECIP_CLASS_SHIFT,
  PRECIP_INTENSITY_MASK,
  RADAR_PALETTES,
  buildLut,
  precipClassToType,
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
import { readCachedEchoTopRingForTile, type EchoTopRingSlice } from './lazyCacheRegistry';
import {
  fetchNoaaErrTimes,
  fetchRainViewerFrames,
  needsNoaaErrTimes,
  needsRainViewerManifest,
  resolveUpstreamTasks,
  tileIntersectsHrrr,
  tileToGeoBounds,
  tileToMercatorBbox,
  type UpstreamTileTask,
} from './registry';
import { buildTileFlowPrior } from './steeringFlow';
import type { TileWorkerRequest, TileWorkerResponse } from './tileWorker';
import { fetchWithTimeout, isAbortError } from '../utils/fetchWithTimeout';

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
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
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
let cacheGeneration = 0;
let presenceMemoVersion = -1;
const presenceMemo = new Map<string, CachedTilePresence[]>();

function notifyFieldListeners(): void {
  fieldCacheVersion++;
  for (const fn of fieldListeners) {
    try {
      fn();
    } catch {
      // Isolate subscriber exceptions
    }
  }
}

export function onTileFieldCached(listener: () => void): () => void {
  fieldListeners.add(listener);
  return () => fieldListeners.delete(listener);
}

export function getFieldCacheVersion(): number {
  return fieldCacheVersion;
}

function buildFlagsTag(winterPrecip: boolean, autoHiRes = true): string {
  return `${winterPrecip ? 'w1' : 'w0'}${autoHiRes ? '' : 'h0'}`;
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
  autoHiRes = true,
): string {
  const wFlag = buildFlagsTag(winterPrecip, autoHiRes);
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
  autoHiRes = true,
): CachedField | undefined {
  return fieldCache.get(
    buildFieldCacheKey(mode, resPx, timeIso, iemOffset, z, x, y, winterPrecip, autoHiRes),
  );
}

export interface CachedTilePresence {
  z: number;
  x: number;
  y: number;
  empty: boolean;
}

function findMatchingPrefix(key: string, prefixes: string[]): string | null {
  for (let i = 0; i < prefixes.length; i++) {
    if (key.startsWith(prefixes[i])) return prefixes[i];
  }
  return null;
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
  autoHiRes = true,
): CachedTilePresence[] {
  if (presenceMemoVersion !== fieldCacheVersion) {
    presenceMemo.clear();
    presenceMemoVersion = fieldCacheVersion;
  }
  const wFlag = buildFlagsTag(winterPrecip, autoHiRes);
  const caWFlag = winterPrecip ? 'w1' : 'w0';
  const tTag = `${timeIso || 'live'}/${iemOffset || 'now'}/`;
  const memoKey = `${mode}|${wFlag}|${tTag}|${includeCanada ? 1 : 0}`;
  const memoHit = presenceMemo.get(memoKey);
  if (memoHit) return memoHit;

  const prefixes = [`${mode}/${wFlag}/256/${tTag}`, `${mode}/${wFlag}/512/${tTag}`];
  if (includeCanada && mode === 'unified') {
    prefixes.push(`canada-eccc/${caWFlag}/256/${tTag}`);
  }

  // Track best state per coord: if EITHER primary (256/512) OR canada has echoes, empty = false.
  const byCoord = new Map<string, CachedTilePresence>();
  for (const [key, entry] of fieldCache.entries()) {
    if (!entry) continue;
    const matchedPrefix = findMatchingPrefix(key, prefixes);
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
  const result = Array.from(byCoord.values());
  presenceMemo.set(memoKey, result);
  return result;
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
  autoHiRes = true,
): Array<{ z: number; x: number; y: number }> {
  return getCachedTilePresenceForFrame(
    mode,
    timeIso,
    iemOffset,
    winterPrecip,
    includeCanada,
    autoHiRes,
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
  autoHiRes = true,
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
        buildFieldCacheKey(mode, resPx, timeIso, iemOffset, z, nx, ny, winterPrecip, autoHiRes),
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
  autoHiRes = true,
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
    autoHiRes,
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
interface PendingEntry {
  workerIdx: number;
  resolve: (res: TileWorkerResponse) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

const MAX_WORKER_RESPAWNS = 3;
const NETWORK_JOB_TIMEOUT_MS = 25_000;
const CPU_JOB_TIMEOUT_MS = 15_000;

class TileWorkerPool {
  private workers: Array<Worker | null> = [];
  private crashCounts: number[] = [];
  private pending = new Map<number, PendingEntry>();
  private nextId = 1;
  private rrIdx = 0;

  constructor(poolSize: number) {
    for (let i = 0; i < poolSize; i++) {
      this.crashCounts.push(0);
      this.workers.push(this.spawnWorker(i));
    }
  }

  private spawnWorker(idx: number): Worker | null {
    try {
      const worker = new Worker(new URL('./tileWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.addEventListener('message', (ev: MessageEvent<TileWorkerResponse>) => {
        const msg = ev.data;
        if (!msg || typeof msg !== 'object' || typeof msg.id !== 'number') return;
        const entry = this.pending.get(msg.id);
        if (!entry) {
          // Close orphaned ImageBitmap if the job already aborted or timed out
          if (msg.type === 'done' && !msg.empty) {
            msg.bitmap.close();
          }
          return;
        }
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        if (msg.type === 'aborted') {
          entry.reject(new DOMException('Aborted', 'AbortError'));
        } else if (msg.type === 'error') {
          entry.reject(new Error(msg.message || 'Tile worker error'));
        } else {
          entry.resolve(msg);
        }
      });
      const onFault = (reason: string) => {
        this.handleWorkerFault(idx, worker, reason);
      };
      worker.addEventListener('error', () => onFault('Tile worker crashed'));
      worker.addEventListener('messageerror', () =>
        onFault('Tile worker message deserialization failed'),
      );
      return worker;
    } catch {
      // Permanently mark slot exhausted if Worker construction throws (e.g., strict CSP)
      // so hasHealthyWorker() flips false and callers immediately fall back to main thread.
      this.crashCounts[idx] = MAX_WORKER_RESPAWNS + 1;
      return null;
    }
  }

  private handleWorkerFault(workerIdx: number, faultedWorker: Worker, reason: string): void {
    // Reject every job waiting on this worker so callers clean up state and never hang
    for (const [id, entry] of this.pending.entries()) {
      if (entry.workerIdx === workerIdx) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        entry.reject(new Error(reason));
      }
    }
    if (this.workers[workerIdx] === faultedWorker) {
      try {
        faultedWorker.terminate();
      } catch {
        // Ignore terminate error
      }
      this.workers[workerIdx] = null;
      this.crashCounts[workerIdx] = (this.crashCounts[workerIdx] ?? 0) + 1;
    }
  }

  hasHealthyWorker(): boolean {
    for (let i = 0; i < this.workers.length; i++) {
      if (this.workers[i] !== null || (this.crashCounts[i] ?? 0) <= MAX_WORKER_RESPAWNS) {
        return true;
      }
    }
    return false;
  }

  private pickWorker(): { workerIdx: number; worker: Worker } | null {
    const count = this.workers.length;
    for (let attempt = 0; attempt < count; attempt++) {
      const workerIdx = this.rrIdx++ % count;
      let worker = this.workers[workerIdx];
      if (!worker && (this.crashCounts[workerIdx] ?? 0) <= MAX_WORKER_RESPAWNS) {
        worker = this.spawnWorker(workerIdx);
        this.workers[workerIdx] = worker;
      }
      if (worker) return { workerIdx, worker };
    }
    return null;
  }

  private dispatch(
    buildRequest: (id: number) => TileWorkerRequest,
    timeoutMs: number,
    signal?: AbortSignal,
    sendAbortOnCancel = false,
  ): Promise<TileWorkerResponse> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    const picked = this.pickWorker();
    if (!picked) {
      return Promise.reject(new Error('No healthy tile workers available'));
    }
    const { workerIdx, worker } = picked;
    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      const cleanupAbort = signal ? () => signal.removeEventListener('abort', onAbort) : undefined;

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (sendAbortOnCancel) {
          try {
            worker.postMessage({ type: 'abort', id } satisfies TileWorkerRequest);
          } catch {
            // Worker already closed
          }
        }
        reject(new DOMException('Aborted', 'AbortError'));
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        if (sendAbortOnCancel) {
          try {
            worker.postMessage({ type: 'abort', id } satisfies TileWorkerRequest);
          } catch {
            // Worker already closed
          }
        }
        reject(new DOMException(`Worker job timed out after ${timeoutMs}ms`, 'TimeoutError'));
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        workerIdx,
        resolve,
        reject,
        timer,
        cleanupAbort,
      });

      try {
        worker.postMessage(buildRequest(id));
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
        }
        reject(err);
      }
    });
  }

  runRender(
    tasks: UpstreamTileTask[],
    bbox: [number, number, number, number],
    resPx: number,
    paletteId: PaletteId,
    signal: AbortSignal,
  ): Promise<TileWorkerResponse> {
    return this.dispatch(
      (id) => ({
        type: 'render',
        id,
        tasks,
        bbox,
        resPx,
        paletteId,
      }),
      NETWORK_JOB_TIMEOUT_MS,
      signal,
      true,
    );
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
    return this.dispatch(
      (id) => ({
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
      }),
      CPU_JOB_TIMEOUT_MS,
      signal,
      false,
    );
  }

  runFlow(
    ringA: Array<Uint8Array | undefined>,
    ringB: Array<Uint8Array | undefined>,
    resPx: number,
    prior?: OpticalFlowPrior | null,
  ): Promise<TileWorkerResponse> {
    return this.dispatch(
      (id) => ({
        type: 'flow',
        id,
        ringA,
        ringB,
        resPx,
        prior: prior ?? undefined,
      }),
      CPU_JOB_TIMEOUT_MS,
    );
  }

  runEchoTops(urls: string[], resPx: number, signal?: AbortSignal): Promise<TileWorkerResponse> {
    return this.dispatch(
      (id) => ({
        type: 'echo-tops',
        id,
        urls,
        resPx,
      }),
      NETWORK_JOB_TIMEOUT_MS,
      signal,
      true,
    );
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
  return workerPool.hasHealthyWorker() ? workerPool : null;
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
  if (!Number.isInteger(resPx) || resPx <= 0 || packedField.length < resPx * resPx) {
    return createEmptyBitmap();
  }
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

async function fetchMainThreadTaskPixels(
  task: UpstreamTileTask,
  bbox: [number, number, number, number],
  resPx: number,
  signal: AbortSignal,
): Promise<{ pixels: Uint8ClampedArray | null; ok: boolean }> {
  try {
    const res = await fetchWithTimeout(task.url, { mode: 'cors', signal }, 12_000);
    if (!res.ok) return { pixels: null, ok: false };
    const blob = await res.blob();
    if (signal.aborted) return { pixels: null, ok: false };
    if (blob.size < 80) return { pixels: null, ok: true };
    const bmp = await createImageBitmap(blob);
    try {
      const c = document.createElement('canvas');
      c.width = resPx;
      c.height = resPx;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return { pixels: null, ok: false };
      ctx.imageSmoothingEnabled = !(task.isPrecipMask || task.isMultiClass);
      const crop = task.sourceCrop;
      if (crop) {
        ctx.drawImage(
          bmp,
          crop.sx * bmp.width,
          crop.sy * bmp.height,
          crop.sw * bmp.width,
          crop.sh * bmp.height,
          0,
          0,
          resPx,
          resPx,
        );
      } else {
        ctx.drawImage(bmp, 0, 0, resPx, resPx);
      }
      const pixels = ctx.getImageData(0, 0, resPx, resPx).data;
      if (task.excludeMasks && task.excludeMasks.length > 0) {
        const { applyCoverageExclusionMasks } = await import('./coverageMaskRaster');
        applyCoverageExclusionMasks(pixels, resPx, bbox, task.excludeMasks);
      }
      return { pixels, ok: true };
    } finally {
      bmp.close();
    }
  } catch {
    return { pixels: null, ok: false };
  }
}

async function renderPassthroughOnMainThread(
  url: string,
  signal: AbortSignal,
): Promise<{
  bitmap: ImageBitmap | null;
  cacheable: boolean;
  packedField?: Uint8Array;
  telemetry?: Uint8Array;
}> {
  try {
    const res = await fetchWithTimeout(url, { mode: 'cors', signal }, 12_000);
    if (!res.ok) return { bitmap: null, cacheable: false };
    const blob = await res.blob();
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (blob.size < 80) return { bitmap: null, cacheable: true };
    return { bitmap: await createImageBitmap(blob), cacheable: true };
  } catch (err) {
    if (signal.aborted || isAbortError(err)) throw err;
    return { bitmap: null, cacheable: false };
  }
}

// Fallback main-thread renderer for rare browsers without OffscreenCanvas in Workers
async function renderOnMainThread(
  tasks: UpstreamTileTask[],
  bbox: [number, number, number, number],
  resPx: number,
  paletteId: PaletteId,
  signal: AbortSignal,
): Promise<{
  bitmap: ImageBitmap | null;
  cacheable: boolean;
  packedField?: Uint8Array;
  telemetry?: Uint8Array;
}> {
  if (tasks.length === 1 && tasks[0].passthrough) {
    return renderPassthroughOnMainThread(tasks[0].url, signal);
  }

  const taskResults = await Promise.all(
    tasks.map((task) => fetchMainThreadTaskPixels(task, bbox, resPx, signal)),
  );
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const { mergeUpstreamTaskPixels } = await import('./fieldMerger');
  const merged = mergeUpstreamTaskPixels(tasks, taskResults, resPx);
  if (!merged.packedField || !merged.telemetry) {
    return { bitmap: null, cacheable: merged.cacheable };
  }

  const bitmap = await recolorCachedField(merged.packedField, resPx, paletteId);
  return {
    bitmap,
    cacheable: true,
    packedField: merged.packedField,
    telemetry: merged.telemetry,
  };
}

function safeDecodeComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

interface ParsedBaricTileUrl {
  mode: CompositeMode;
  paletteId: PaletteId;
  resPx: number;
  winterPrecip: boolean;
  autoHiRes: boolean;
  timeIso: string;
  iemOffset: string;
  z: number;
  x: number;
  y: number;
}

function parseBaricTileUrl(url: string): ParsedBaricTileUrl | null {
  const stripped = url.replace(/^baric-tile:\/\//, '');
  const parts = stripped.split('/');
  if (parts.length < 9) return null;

  const mode = parts[0] as CompositeMode;
  const paletteId = (parts[1] as PaletteId) || 'atmospheric';
  const resPx = Math.min(512, Math.max(128, parseInt(parts[2], 10) || 512));
  const flagsPart = parts[3] || 'w1';
  const winterPrecip = !flagsPart.startsWith('w0');
  const autoHiRes = !flagsPart.endsWith('h0');
  const timeIso = safeDecodeComponent(parts[4] === 'live' ? '' : parts[4]);
  const iemOffset = safeDecodeComponent(parts[5] === 'now' ? '' : parts[5]);
  const z = parseInt(parts[6], 10);
  const x = parseInt(parts[7], 10);
  const y = parseInt(parts[8], 10);
  if (
    !Number.isInteger(z) ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    z < 0 ||
    z > 14 ||
    x < 0 ||
    x >= 2 ** z ||
    y < 0 ||
    y >= 2 ** z
  ) {
    return null;
  }

  return { mode, paletteId, resPx, winterPrecip, autoHiRes, timeIso, iemOffset, z, x, y };
}

interface ParsedNowcastPayload {
  scale: number;
  baseIso: string;
  prevIso: string;
  dtSec: number;
  hrrrCode: string;
  hrrrWeight: number;
}

function parseNowcastPayload(timeIso: string): ParsedNowcastPayload {
  const payload = timeIso.slice(8);
  const [scaleStr, rawBase, rawPrev, rawDtSec, rawHrrrCode, rawHrrrWeight] = payload.split('|');
  const scale = Math.max(0.25, Math.min(8, parseFloat(scaleStr) || 1.25));
  const baseIso = rawBase === 'live' ? '' : rawBase || '';
  const prevIso = rawPrev === 'live' ? '' : rawPrev || '';
  const parsedDt = rawDtSec ? parseInt(rawDtSec, 10) : NaN;
  const dtSec = Number.isFinite(parsedDt) && parsedDt >= 60 ? parsedDt : 720;
  const hrrrCode = rawHrrrCode || '';
  const parsedWeight = rawHrrrWeight ? parseFloat(rawHrrrWeight) : 0;
  const hrrrWeight = Number.isFinite(parsedWeight) ? Math.max(0, Math.min(1, parsedWeight)) : 0;
  return { scale, baseIso, prevIso, dtSec, hrrrCode, hrrrWeight };
}

async function loadNowcastRing(
  mode: CompositeMode,
  nowRes: number,
  iso: string,
  z: number,
  x: number,
  y: number,
  paletteId: PaletteId,
  winterPrecip: boolean,
  fetchFullRing: boolean,
  signal: AbortSignal,
  autoHiRes = true,
): Promise<Array<Uint8Array | undefined>> {
  const n = 2 ** z;
  const ring: Array<Uint8Array | undefined> = new Array(9);
  const jobs: Promise<void>[] = [];

  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      const idx = (dy + 1) * 3 + (dx + 1);
      if (nx < 0 || nx >= n || ny < 0 || ny >= n) continue;
      if ((dx === 0 && dy === 0) || fetchFullRing) {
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
            signal,
            false,
            autoHiRes,
          )
            .then((entry) => {
              if (entry && !entry.empty && entry.packedField) {
                ring[idx] = entry.packedField;
              }
            })
            .catch((err) => {
              if (signal.aborted || isAbortError(err)) throw err;
            }),
        );
      } else {
        const cachedNbr = fieldCache.get(
          buildFieldCacheKey(mode, nowRes, iso, '', z, nx, ny, winterPrecip, autoHiRes),
        );
        if (cachedNbr && !cachedNbr.empty && cachedNbr.packedField) {
          ring[idx] = cachedNbr.packedField;
        }
      }
    }
  }

  await Promise.all(jobs);
  return ring;
}

function storeNowcastCacheEntry(
  fieldKey: string,
  wTag: string,
  timeIso: string,
  z: number,
  x: number,
  y: number,
  nowRes: number,
  packedField: Uint8Array | null,
  telemetry?: Uint8Array,
): void {
  if (!packedField) {
    fieldCache.set(fieldKey, { empty: true, resPx: nowRes });
    notifyFieldListeners();
    return;
  }
  fieldCache.set(fieldKey, {
    empty: false,
    resPx: nowRes,
    packedField,
    telemetry,
  });
  if (telemetry) {
    telemetryByCoord.set(`${wTag}/${timeIso}/${z}/${x}/${y}`, telemetry);
  }
  notifyFieldListeners();
}

async function runNowcastOnMainThread(
  parsed: ParsedBaricTileUrl,
  nowcast: ParsedNowcastPayload,
  currRing: Array<Uint8Array | undefined>,
  prevRing: Array<Uint8Array | undefined>,
  hasAnyCurr: boolean,
  prior: OpticalFlowPrior | null,
  echoTopInfo: EchoTopRingSlice | null,
  hrrrField: Uint8Array | null,
  effectiveHrrrWeight: number,
  hrrrFadeToClear: boolean,
  tileBounds: HrrrBlendBounds | undefined,
  decay: number,
  fieldKey: string,
  reqGen: number,
): Promise<{ data: ImageBitmap }> {
  const { mode, paletteId, winterPrecip, autoHiRes, timeIso, z, x, y } = parsed;
  const wTag = winterPrecip ? 'w1' : 'w0';
  const flowTag = buildFlagsTag(winterPrecip, autoHiRes);
  const nowRes = 256;
  const padPx = Math.round(nowRes * PAD_RATIO);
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
        `padflow:${mode}/${flowTag}/${nowRes}/${nowcast.prevIso || 'live'}->${nowcast.baseIso || 'live'}/${z}/${x}/${y}`,
        { rgba: encodeFlowToRgba(flow), dim: flow.dim, hasMotion: flow.hasMotion },
      );
      advected = advectPaddedNowcastField(currPadded, flow, nowcast.scale, decay, {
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

  const anyEcho = advected.some((val) => val !== 0);
  if (!anyEcho) {
    if (reqGen === cacheGeneration) {
      storeNowcastCacheEntry(fieldKey, wTag, timeIso, z, x, y, nowRes, null);
    }
    return { data: await createEmptyBitmap() };
  }

  const { buildTelemetrySampleGrid } = await import('./fieldMerger');
  const telemetry = buildTelemetrySampleGrid(advected, nowRes);
  if (reqGen === cacheGeneration) {
    storeNowcastCacheEntry(fieldKey, wTag, timeIso, z, x, y, nowRes, advected, telemetry);
  }
  return { data: await recolorCachedField(advected, nowRes, paletteId) };
}

async function runNowcastInWorker(
  pool: TileWorkerPool,
  parsed: ParsedBaricTileUrl,
  nowcast: ParsedNowcastPayload,
  currRing: Array<Uint8Array | undefined>,
  prevRing: Array<Uint8Array | undefined>,
  prior: OpticalFlowPrior | null,
  echoTopInfo: EchoTopRingSlice | null,
  hrrrField: Uint8Array | null,
  effectiveHrrrWeight: number,
  hrrrFadeToClear: boolean,
  tileBounds: HrrrBlendBounds | undefined,
  decay: number,
  fieldKey: string,
  reqGen: number,
  signal: AbortSignal,
): Promise<{ data: ImageBitmap } | null> {
  const { paletteId, winterPrecip, timeIso, z, x, y } = parsed;
  const wTag = winterPrecip ? 'w1' : 'w0';
  const nowRes = 256;
  let resp: TileWorkerResponse | null = null;
  try {
    resp = await pool.runNowcast(
      currRing,
      prevRing,
      nowRes,
      nowcast.scale,
      decay,
      paletteId,
      signal,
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
  } catch (err) {
    if (signal.aborted || isAbortError(err)) throw err;
    return null;
  }

  if (resp.type !== 'done' || resp.empty) {
    if (
      resp.type === 'done' &&
      resp.empty &&
      resp.cacheable !== false &&
      reqGen === cacheGeneration
    ) {
      storeNowcastCacheEntry(fieldKey, wTag, timeIso, z, x, y, nowRes, null);
    }
    return { data: await createEmptyBitmap() };
  }
  if (resp.packedField && reqGen === cacheGeneration) {
    storeNowcastCacheEntry(
      fieldKey,
      wTag,
      timeIso,
      z,
      x,
      y,
      nowRes,
      resp.packedField,
      resp.telemetry,
    );
  }
  return { data: resp.bitmap };
}

async function handleNowcastProtocolRequest(
  parsed: ParsedBaricTileUrl,
  fieldKey: string,
  reqGen: number,
  signal: AbortSignal,
): Promise<{ data: ImageBitmap }> {
  const { mode, paletteId, winterPrecip, autoHiRes, timeIso, z, x, y } = parsed;
  const wTag = winterPrecip ? 'w1' : 'w0';
  const nowcast = parseNowcastPayload(timeIso);
  const wantHrrr = Boolean(
    nowcast.hrrrCode && nowcast.hrrrWeight > 0 && tileIntersectsHrrr(z, x, y),
  );
  const nowRes = 256;
  const fetchFullRing = mode === 'unified' || mode === 'us-noaa';
  const hrrrMode: CompositeMode = mode === 'canada-eccc' ? 'unified' : mode;

  const [currRing, prevRing, hrrrEntry] = await Promise.all([
    loadNowcastRing(
      mode,
      nowRes,
      nowcast.baseIso,
      z,
      x,
      y,
      paletteId,
      winterPrecip,
      fetchFullRing,
      signal,
      autoHiRes,
    ),
    loadNowcastRing(
      mode,
      nowRes,
      nowcast.prevIso,
      z,
      x,
      y,
      paletteId,
      winterPrecip,
      fetchFullRing,
      signal,
      autoHiRes,
    ),
    wantHrrr
      ? ensureFieldCached(
          hrrrMode,
          nowRes,
          `hrrr:${nowcast.hrrrCode}`,
          '',
          z,
          x,
          y,
          paletteId,
          winterPrecip,
          signal,
          false,
          autoHiRes,
        ).catch((err) => {
          if (signal.aborted || isAbortError(err)) throw err;
          return null;
        })
      : Promise.resolve(null),
  ]);

  const hrrrField =
    hrrrEntry && !hrrrEntry.empty && hrrrEntry.packedField ? hrrrEntry.packedField : null;
  const hrrrFadeToClear = Boolean(wantHrrr && hrrrEntry?.empty);
  const effectiveHrrrWeight = hrrrField || hrrrFadeToClear ? nowcast.hrrrWeight : 0;
  const tileBounds = effectiveHrrrWeight > 0 ? tileToGeoBounds(z, x, y) : undefined;

  const hasAnyCurr = currRing.some(Boolean);
  if (!hasAnyCurr && !hrrrField) {
    if (reqGen === cacheGeneration) {
      storeNowcastCacheEntry(fieldKey, wTag, timeIso, z, x, y, nowRes, null);
    }
    return { data: await createEmptyBitmap() };
  }

  const decay = Math.max(0.82, 1 - nowcast.scale * 0.04);
  const prior = hasAnyCurr ? buildTileFlowPrior(z, x, y, nowcast.dtSec, 0) : null;
  const echoTopInfo = hasAnyCurr ? readCachedEchoTopRingForTile(nowcast.baseIso, z, x, y) : null;
  const pool = getWorkerPool();

  if (pool) {
    const workerOut = await runNowcastInWorker(
      pool,
      parsed,
      nowcast,
      currRing,
      prevRing,
      prior,
      echoTopInfo,
      hrrrField,
      effectiveHrrrWeight,
      hrrrFadeToClear,
      tileBounds,
      decay,
      fieldKey,
      reqGen,
      signal,
    );
    if (workerOut) return workerOut;
  }

  return runNowcastOnMainThread(
    parsed,
    nowcast,
    currRing,
    prevRing,
    hasAnyCurr,
    prior,
    echoTopInfo,
    hrrrField,
    effectiveHrrrWeight,
    hrrrFadeToClear,
    tileBounds,
    decay,
    fieldKey,
    reqGen,
  );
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
    const parsed = parseBaricTileUrl(params.url);
    if (!parsed) {
      return { data: await createEmptyBitmap() };
    }

    const { mode, paletteId, resPx, winterPrecip, autoHiRes, timeIso, iemOffset, z, x, y } = parsed;
    const reqGen = cacheGeneration;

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
      autoHiRes,
    );
    const cached = fieldCache.get(fieldKey);
    if (cached) {
      if (cached.empty || !cached.packedField) {
        return { data: await createEmptyBitmap() };
      }
      const bitmap = await recolorCachedField(cached.packedField, cached.resPx, paletteId);
      return { data: bitmap };
    }

    if (timeIso.startsWith('nowcast:')) {
      return handleNowcastProtocolRequest(parsed, fieldKey, reqGen, abortController.signal);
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
      true,
      autoHiRes,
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

interface EnsuredFieldResult extends CachedField {
  directBitmap?: ImageBitmap;
}

interface InflightFetchEntry {
  promise: Promise<EnsuredFieldResult | null>;
  controller: AbortController;
  waiters: number;
  initiatorAborted: boolean;
}

const inflightFetches = new Map<string, InflightFetchEntry>();

function awaitWithCallerAbort(
  promise: Promise<EnsuredFieldResult | null>,
  entry: InflightFetchEntry,
  signal: AbortSignal,
  isInitiator: boolean,
): Promise<EnsuredFieldResult | null> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<EnsuredFieldResult | null>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (isInitiator) entry.initiatorAborted = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        entry.controller.abort();
      }
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          if (isInitiator) {
            val?.directBitmap?.close();
          }
          return;
        }
        settled = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      },
    );
  });
}

function finalizeRenderedTile(
  bitmap: ImageBitmap | null,
  cacheable: boolean,
  packedField: Uint8Array | undefined,
  telemetry: Uint8Array | undefined,
  fieldKey: string,
  wTag: string,
  timeIso: string,
  z: number,
  x: number,
  y: number,
  resPx: number,
  reqGen: number,
  entryRef: InflightFetchEntry,
  wantDirectBitmap: boolean,
): EnsuredFieldResult {
  if (!bitmap) {
    if (cacheable && reqGen === cacheGeneration) {
      fieldCache.set(fieldKey, { empty: true, resPx });
      notifyFieldListeners();
    }
    return { empty: true, resPx };
  }

  if (packedField) {
    const entry: CachedField = { empty: false, resPx, packedField, telemetry };
    if (reqGen === cacheGeneration) {
      fieldCache.set(fieldKey, entry);
      if (telemetry) {
        telemetryByCoord.set(`${wTag}/${timeIso || 'live'}/${z}/${x}/${y}`, telemetry);
      }
      notifyFieldListeners();
    }
    if (!wantDirectBitmap || entryRef.initiatorAborted) {
      bitmap.close();
      return entry;
    }
    return { ...entry, directBitmap: bitmap };
  }

  if (!wantDirectBitmap || entryRef.initiatorAborted) {
    bitmap.close();
    return { empty: false, resPx };
  }
  return { empty: false, resPx, directBitmap: bitmap };
}

async function resolveWorkerRenderedField(
  pool: TileWorkerPool,
  tasks: UpstreamTileTask[],
  bbox: [number, number, number, number],
  resPx: number,
  paletteId: PaletteId,
  fieldKey: string,
  wTag: string,
  timeIso: string,
  z: number,
  x: number,
  y: number,
  reqGen: number,
  sharedSignal: AbortSignal,
  entryRef: InflightFetchEntry,
  wantDirectBitmap: boolean,
): Promise<EnsuredFieldResult> {
  try {
    const resp = await pool.runRender(tasks, bbox, resPx, paletteId, sharedSignal);
    if (resp.type !== 'done' || resp.empty) {
      const cacheable = resp.type === 'done' && resp.empty && resp.cacheable !== false;
      return finalizeRenderedTile(
        null,
        cacheable,
        undefined,
        undefined,
        fieldKey,
        wTag,
        timeIso,
        z,
        x,
        y,
        resPx,
        reqGen,
        entryRef,
        wantDirectBitmap,
      );
    }
    return finalizeRenderedTile(
      resp.bitmap,
      true,
      resp.packedField,
      resp.telemetry,
      fieldKey,
      wTag,
      timeIso,
      z,
      x,
      y,
      resPx,
      reqGen,
      entryRef,
      wantDirectBitmap,
    );
  } catch (err) {
    if (sharedSignal.aborted || isAbortError(err)) throw err;
    return { empty: true, resPx };
  }
}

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
  autoHiRes = true,
): Promise<EnsuredFieldResult | null> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const fieldKey = buildFieldCacheKey(
    mode,
    resPx,
    timeIso,
    iemOffset,
    z,
    x,
    y,
    winterPrecip,
    autoHiRes,
  );
  const wTag = winterPrecip ? 'w1' : 'w0';
  const cached = fieldCache.get(fieldKey);
  if (cached) return cached;

  const existing = inflightFetches.get(fieldKey);
  if (existing && !existing.controller.signal.aborted) {
    existing.waiters++;
    const shared = await awaitWithCallerAbort(existing.promise, existing, signal, false);
    if (!shared) return null;
    // Never share a single-owner ImageBitmap across two concurrent callers
    return {
      empty: shared.empty,
      resPx: shared.resPx,
      packedField: shared.packedField,
      telemetry: shared.telemetry,
    };
  }

  const reqGen = cacheGeneration;
  const sharedController = new AbortController();
  const sharedSignal = sharedController.signal;

  const entryRef: InflightFetchEntry = {
    promise: null as unknown as Promise<EnsuredFieldResult | null>,
    controller: sharedController,
    waiters: 1,
    initiatorAborted: false,
  };

  const promise = (async (): Promise<EnsuredFieldResult | null> => {
    try {
      const needRv = needsRainViewerManifest(mode, z, x, y, timeIso);
      const needErr = needsNoaaErrTimes(mode, z, x, y, timeIso);
      if (needRv || needErr) {
        await Promise.all([
          needRv ? fetchRainViewerFrames() : Promise.resolve(),
          needErr ? fetchNoaaErrTimes() : Promise.resolve(),
        ]);
        if (sharedSignal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
      }
      const tasks = resolveUpstreamTasks(
        mode,
        z,
        x,
        y,
        timeIso,
        iemOffset,
        resPx,
        winterPrecip,
        autoHiRes,
      );
      if (tasks.length === 0) {
        return finalizeRenderedTile(
          null,
          true,
          undefined,
          undefined,
          fieldKey,
          wTag,
          timeIso,
          z,
          x,
          y,
          resPx,
          reqGen,
          entryRef,
          wantDirectBitmap,
        );
      }

      const bbox = tileToMercatorBbox(z, x, y);
      const pool = getWorkerPool();
      if (pool) {
        return await resolveWorkerRenderedField(
          pool,
          tasks,
          bbox,
          resPx,
          paletteId,
          fieldKey,
          wTag,
          timeIso,
          z,
          x,
          y,
          reqGen,
          sharedSignal,
          entryRef,
          wantDirectBitmap,
        );
      }

      const fallback = await renderOnMainThread(tasks, bbox, resPx, paletteId, sharedSignal);
      return finalizeRenderedTile(
        fallback.bitmap,
        fallback.cacheable,
        fallback.packedField,
        fallback.telemetry,
        fieldKey,
        wTag,
        timeIso,
        z,
        x,
        y,
        resPx,
        reqGen,
        entryRef,
        wantDirectBitmap,
      );
    } finally {
      if (inflightFetches.get(fieldKey) === entryRef) {
        inflightFetches.delete(fieldKey);
      }
    }
  })();

  entryRef.promise = promise;
  inflightFetches.set(fieldKey, entryRef);

  return awaitWithCallerAbort(promise, entryRef, signal, true);
}

export function buildBaricTileUrl(
  mode: CompositeMode,
  palette: PaletteId,
  timeIso: string,
  iemOffset: string,
  resPx: 256 | 512 = 512,
  winterPrecip = true,
  autoHiRes = true,
): string {
  const wFlag = buildFlagsTag(winterPrecip, autoHiRes);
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

const FINE_SAMPLE_MODES: CompositeMode[] = [
  'unified',
  'canada-eccc',
  'us-noaa',
  'us-iem',
  'europe-beta',
  'japan-jma',
];
const FINE_SAMPLE_RESOLUTIONS = [512, 256] as const;

function sampleCachedTileAtZ(
  z: number,
  mercX: number,
  mercY: number,
  winterPrecip: boolean,
): FineRadarSample | null {
  const n = 2 ** z;
  const xFloat = mercX * n;
  const yFloat = mercY * n;
  const x = Math.floor(xFloat);
  const y = Math.floor(yFloat);
  if (x < 0 || x >= n || y < 0 || y >= n) return null;

  let anyCovered = false;
  let bestDbz = 0;
  let bestType: PrecipType = 'rain';

  for (const mode of FINE_SAMPLE_MODES) {
    for (const resPx of FINE_SAMPLE_RESOLUTIONS) {
      const entry =
        fieldCache.get(buildFieldCacheKey(mode, resPx, '', '', z, x, y, winterPrecip, true)) ??
        fieldCache.get(buildFieldCacheKey(mode, resPx, '', '', z, x, y, winterPrecip, false));
      if (!entry) continue;
      anyCovered = true;
      if (
        entry.empty ||
        !entry.packedField ||
        entry.resPx <= 0 ||
        entry.packedField.length < entry.resPx * entry.resPx
      ) {
        continue;
      }
      const px = Math.min(entry.resPx - 1, Math.max(0, Math.floor((xFloat - x) * entry.resPx)));
      const py = Math.min(entry.resPx - 1, Math.max(0, Math.floor((yFloat - y) * entry.resPx)));
      const packed = entry.packedField[py * entry.resPx + px];
      const intensity = (packed & PRECIP_INTENSITY_MASK) / 63;
      const dbz = intensity > 0.02 ? Math.round(intensity * 75) : 0;
      if (dbz > bestDbz) {
        bestDbz = dbz;
        bestType = precipClassToType((packed >> PRECIP_CLASS_SHIFT) & 3);
      }
      break;
    }
    if (bestDbz > 0 && mode === 'unified') break;
  }

  return anyCovered ? { covered: true, dbz: bestDbz, precipType: bestType } : null;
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
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(zoom) ||
    Math.abs(lat) > 84
  ) {
    return { covered: false, dbz: 0, precipType: 'rain' };
  }
  const baseZ = Math.min(10, Math.max(2, Math.floor(zoom)));
  const zCandidates = Array.from(
    new Set([baseZ, Math.min(10, baseZ + 1), Math.max(2, baseZ - 1), 8, 6, 5, 4, 3]),
  );
  const latRad = (lat * Math.PI) / 180;
  const mercY = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2;
  const mercX = ((((lon + 180) % 360) + 360) % 360) / 360;

  for (const z of zCandidates) {
    const sample = sampleCachedTileAtZ(z, mercX, mercY, winterPrecip);
    if (sample) return sample;
  }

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
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(zoom) ||
    Math.abs(lat) > 85
  ) {
    return null;
  }
  const zCandidates = Array.from(
    new Set([
      Math.min(10, Math.max(1, Math.floor(zoom) - 1)),
      Math.min(10, Math.max(1, Math.floor(zoom))),
      Math.min(10, Math.max(1, Math.ceil(zoom))),
      3,
      4,
      2,
    ]),
  );
  const wTag = winterPrecip ? 'w1' : 'w0';
  const tKey = timeIso || 'live';
  const latRad = (lat * Math.PI) / 180;
  const mercY = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2;
  const mercX = ((((lon + 180) % 360) + 360) % 360) / 360;

  for (const z of zCandidates) {
    const n = 2 ** z;
    const xFloat = mercX * n;
    const yFloat = mercY * n;

    const x = Math.floor(xFloat);
    const y = Math.floor(yFloat);
    if (x < 0 || x >= n || y < 0 || y >= n) continue;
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
  cacheGeneration++;
  fieldCache.clear();
  telemetryByCoord.clear();
  flowRgbaCache.clear();
  notifyFieldListeners();
}
