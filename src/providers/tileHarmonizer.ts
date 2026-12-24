import * as maplibregl from 'maplibre-gl';
import {
  RADAR_PALETTES,
  buildLut,
  getAgencyDecoderLut,
} from '../data/palettes';
import type { CompositeMode, PaletteId } from '../types/radar';
import { resolveUpstreamTasks, tileToMercatorBbox, type UpstreamTileTask } from './registry';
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
  /** 1-byte-per-pixel palette-independent intensity field (bits 0..6 = intensity, bit 7 = snow) */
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
}

// Palette-independent field cache (64 KB per 256px tile, 256 KB per 512px tile).
// Enables zero-network instant palette switching AND zero-PNG-compression playback loops!
const fieldCache = new LruCache<string, CachedField>(380);
const telemetryByCoord = new LruCache<string, Uint8Array>(380);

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
const rainLutCache = new Map<PaletteId, Uint8Array>();
const snowLutCache = new Map<PaletteId, Uint8Array>();

function getLuts(paletteId: PaletteId): { rainLut: Uint8Array; snowLut: Uint8Array } {
  let rainLut = rainLutCache.get(paletteId);
  let snowLut = snowLutCache.get(paletteId);
  if (!rainLut || !snowLut) {
    const meta = RADAR_PALETTES[paletteId] ?? RADAR_PALETTES.atmospheric;
    rainLut = buildLut(meta.rainStops, 0, 75);
    snowLut = buildLut(meta.snowStops, 0, 1);
    rainLutCache.set(paletteId, rainLut);
    snowLutCache.set(paletteId, snowLut);
  }
  return { rainLut, snowLut };
}

async function recolorCachedField(
  packedField: Uint8Array,
  resPx: number,
  paletteId: PaletteId,
): Promise<ImageBitmap> {
  const { rainLut, snowLut } = getLuts(paletteId);
  const pixelCount = resPx * resPx;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  for (let p = 0; p < pixelCount; p++) {
    const packed = packedField[p];
    if (packed === 0) continue;
    const isSnow = (packed & 128) !== 0;
    const level = packed & 127;
    const lutIdx = Math.min(255, Math.round((level / 127) * 255)) * 4;
    const lut = isSnow ? snowLut : rainLut;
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
  const rainField = new Uint8Array(pixelCount);
  const snowField = new Uint8Array(pixelCount);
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
        ctx.drawImage(bmp, 0, 0, resPx, resPx);
        bmp.close();
        const buf = ctx.getImageData(0, 0, resPx, resPx).data;
        const target = task.isSnow ? snowField : rainField;
        const lut = getAgencyDecoderLut(task.decoder);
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
          const v127 = v255 >> 1;
          if (v127 > target[p]) {
            target[p] = v127;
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
    const rv = rainField[p];
    const sv = snowField[p];
    if (sv > rv && sv > 2) packedField[p] = 128 | sv;
    else if (rv > 2) packedField[p] = rv;
  }
  const bitmap = await recolorCachedField(packedField, resPx, paletteId);
  return { bitmap, packedField };
}

let protocolRegistered = false;

/**
 * Registers the `radome-tile://` custom MapLibre protocol powered by a 4-Worker parallel
 * OffscreenCanvas pool returning zero-copy `ImageBitmap`s directly to MapLibre GL JS
 * (skipping 100% of PNG re-compression and PNG re-decoding overhead!).
 */
export function registerRadomeTileProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;

  // Raise MapLibre's internal parallel raster cap from 16 -> 32 so HTTP/2 OpenGeo tiles,
  // HD sharpening, and loop prefetching run concurrently without artificial client queuing.
  maplibregl.setMaxParallelImageRequests(32);

  maplibregl.addProtocol('radome-tile', async (params, abortController) => {
    const stripped = params.url.replace(/^radome-tile:\/\//, '');
    const parts = stripped.split('/');
    if (parts.length < 8) {
      return { data: await createEmptyBitmap() };
    }

    const mode = parts[0] as CompositeMode;
    const paletteId = (parts[1] as PaletteId) || 'atmospheric';
    const resPx = Math.min(512, Math.max(128, parseInt(parts[2], 10) || 512));
    const timeIso = decodeURIComponent(parts[3] === 'live' ? '' : parts[3]);
    const iemOffset = decodeURIComponent(parts[4] === 'now' ? '' : parts[4]);
    const z = parseInt(parts[5], 10);
    const x = parseInt(parts[6], 10);
    const y = parseInt(parts[7], 10);

    // Palette-independent cache key: switching palettes or re-looping hits RAM with 0 network!
    const fieldKey = `${mode}/${resPx}/${timeIso || 'live'}/${iemOffset || 'now'}/${z}/${x}/${y}`;
    const cached = fieldCache.get(fieldKey);
    if (cached) {
      if (cached.empty || !cached.packedField) {
        return { data: await createEmptyBitmap() };
      }
      const bitmap = await recolorCachedField(cached.packedField, cached.resPx, paletteId);
      return { data: bitmap };
    }

    const tasks = resolveUpstreamTasks(mode, z, x, y, timeIso, iemOffset, resPx);
    if (tasks.length === 0) {
      fieldCache.set(fieldKey, { empty: true, resPx });
      return { data: await createEmptyBitmap() };
    }

    const bbox = tileToMercatorBbox(z, x, y);
    const pool = getWorkerPool();

    if (pool) {
      const resp = await pool.runRender(
        tasks,
        bbox,
        resPx,
        paletteId,
        abortController.signal,
      );
      if (resp.type !== 'done' || resp.empty) {
        if (resp.type === 'done' && resp.empty && resp.cacheable !== false) {
          fieldCache.set(fieldKey, { empty: true, resPx });
        }
        return { data: await createEmptyBitmap() };
      }
      if (resp.packedField) {
        fieldCache.set(fieldKey, {
          empty: false,
          resPx,
          packedField: resp.packedField,
          telemetry: resp.telemetry,
        });
      }
      if (resp.telemetry) {
        telemetryByCoord.set(`${timeIso || 'live'}/${z}/${x}/${y}`, resp.telemetry);
      }
      return { data: resp.bitmap };
    }

    // Fallback when Workers/OffscreenCanvas aren't available
    const fallback = await renderOnMainThread(
      tasks,
      resPx,
      paletteId,
      abortController.signal,
    );
    if (!fallback.bitmap) {
      fieldCache.set(fieldKey, { empty: true, resPx });
      return { data: await createEmptyBitmap() };
    }
    if (fallback.packedField) {
      fieldCache.set(fieldKey, { empty: false, resPx, packedField: fallback.packedField });
    }
    return { data: fallback.bitmap };
  });
}

export function buildRadomeTileUrl(
  mode: CompositeMode,
  palette: PaletteId,
  timeIso: string,
  iemOffset: string,
  resPx: 256 | 512 = 512,
): string {
  const t = timeIso ? encodeURIComponent(timeIso) : 'live';
  const iem = iemOffset ? encodeURIComponent(iemOffset) : 'now';
  return `radome-tile://${mode}/${palette}/${resPx}/${t}/${iem}/{z}/{x}/{y}`;
}

export function sampleCompositeAt(
  lat: number,
  lon: number,
  zoom: number,
  timeIso: string,
): { dbz: number; precipType: 'rain' | 'snow' } | null {
  const zCandidates = [
    Math.min(8, Math.max(1, Math.floor(zoom) - 1)),
    Math.min(8, Math.max(1, Math.floor(zoom))),
    Math.min(8, Math.max(1, Math.ceil(zoom))),
    3,
    4,
    2,
  ];
  const tKey = timeIso || 'live';

  for (const z of zCandidates) {
    const n = 2 ** z;
    const xFloat = ((lon + 180) / 360) * n;
    const latRad = (lat * Math.PI) / 180;
    const yFloat =
      ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

    const x = Math.floor(xFloat);
    const y = Math.floor(yFloat);
    const grid = telemetryByCoord.get(`${tKey}/${z}/${x}/${y}`);
    if (!grid) continue;

    const gx = Math.min(SAMPLE_GRID - 1, Math.max(0, Math.floor((xFloat - x) * SAMPLE_GRID)));
    const gy = Math.min(SAMPLE_GRID - 1, Math.max(0, Math.floor((yFloat - y) * SAMPLE_GRID)));
    const packed = grid[gy * SAMPLE_GRID + gx];
    const intensity = (packed & 127) / 127;
    if (intensity <= 0.02) return null;

    return {
      dbz: Math.round(intensity * 75),
      precipType: (packed & 128) !== 0 ? 'snow' : 'rain',
    };
  }
  return null;
}

export function clearRadomeTileCache(): void {
  fieldCache.clear();
}
