import * as maplibregl from 'maplibre-gl';
import {
  RADAR_PALETTES,
  buildLut,
  getAgencyDecoderLut,
} from '../data/palettes';
import type { CompositeMode, PaletteId } from '../types/radar';
import { resolveUpstreamTasks } from './registry';

const TILE_SIZE = 512;
const SAMPLE_GRID = 32; // Downsampled 32x32 telemetry grid per cached tile

// Lazily generated 100% valid 1x1 transparent PNG via browser encoder (zero CRC/decode issues)
let emptyPngPromise: Promise<ArrayBuffer> | null = null;
function getEmptyPngBuffer(): Promise<ArrayBuffer> {
  if (!emptyPngPromise) {
    emptyPngPromise = (async () => {
      if (typeof OffscreenCanvas !== 'undefined') {
        const c = new OffscreenCanvas(1, 1);
        const ctx = c.getContext('2d');
        ctx?.clearRect(0, 0, 1, 1);
        const blob = await c.convertToBlob({ type: 'image/png' });
        return blob.arrayBuffer();
      }
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      return new Promise<ArrayBuffer>((resolve, reject) => {
        c.toBlob((blob) => {
          if (!blob) reject(new Error('Failed generating empty PNG'));
          else blob.arrayBuffer().then(resolve, reject);
        }, 'image/png');
      });
    })();
  }
  return emptyPngPromise;
}

interface CachedTile {
  png: ArrayBuffer;
  /** 32x32 encoded intensity byte: bits 0..6 = intensity 0..127, bit 7 = snow flag */
  telemetry: Uint8Array | null;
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

const tileCache = new LruCache<string, CachedTile>(550);
const telemetryByCoord = new LruCache<string, Uint8Array>(320);

// Precompute LUTs per palette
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

function createWorkCanvas(): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  const canvas = document.createElement('canvas');
  canvas.width = TILE_SIZE;
  canvas.height = TILE_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  return { canvas, ctx };
}

async function encodeCanvasPng(
  canvas: OffscreenCanvas | HTMLCanvasElement,
): Promise<ArrayBuffer> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob((blob) => {
      if (!blob) reject(new Error('Failed to encode tile PNG'));
      else blob.arrayBuffer().then(resolve, reject);
    }, 'image/png');
  });
}

async function fetchImagePixels(
  url: string,
  signal: AbortSignal,
): Promise<Uint8ClampedArray | null> {
  try {
    const res = await fetch(url, { mode: 'cors', signal });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size < 80) return null;
    const bitmap = await createImageBitmap(blob);
    const { ctx } = createWorkCanvas();
    ctx.drawImage(bitmap, 0, 0, TILE_SIZE, TILE_SIZE);
    bitmap.close();
    return ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
  } catch {
    return null;
  }
}

let protocolRegistered = false;

/**
 * Registers the `radome-tile://` custom MapLibre protocol that fetches one or more
 * public weather agency tiles in-browser, normalizes their RGB color tables into
 * physical precipitation intensity + rain/snow flags, composites overlapping feeds,
 * and re-renders every pixel into Radome's unified perceptual palette.
 */
export function registerRadomeTileProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;

  maplibregl.addProtocol('radome-tile', async (params, abortController) => {
    const url = params.url;
    const cached = tileCache.get(url);
    if (cached) {
      return { data: cached.png.slice(0) };
    }

    // Parse: radome-tile://{mode}/{palette}/{timeEnc}/{iemOffsetEnc}/{z}/{x}/{y}
    const stripped = url.replace(/^radome-tile:\/\//, '');
    const parts = stripped.split('/');
    if (parts.length < 7) {
      return { data: (await getEmptyPngBuffer()).slice(0) };
    }

    const mode = parts[0] as CompositeMode;
    const paletteId = (parts[1] as PaletteId) || 'atmospheric';
    const timeIso = decodeURIComponent(parts[2] === 'live' ? '' : parts[2]);
    const iemOffset = decodeURIComponent(parts[3] === 'now' ? '' : parts[3]);
    const z = parseInt(parts[4], 10);
    const x = parseInt(parts[5], 10);
    const y = parseInt(parts[6], 10);

    const tasks = resolveUpstreamTasks(mode, z, x, y, timeIso, iemOffset);
    if (tasks.length === 0) {
      const emptyCopy = (await getEmptyPngBuffer()).slice(0);
      tileCache.set(url, { png: emptyCopy, telemetry: null });
      return { data: emptyCopy.slice(0) };
    }

    // Passthrough mode (e.g., NOAA Precip Type categorical map)
    if (tasks.length === 1 && tasks[0].passthrough) {
      try {
        const res = await fetch(tasks[0].url, {
          mode: 'cors',
          signal: abortController.signal,
        });
        if (!res.ok) return { data: (await getEmptyPngBuffer()).slice(0) };
        const buf = await res.arrayBuffer();
        tileCache.set(url, { png: buf, telemetry: null });
        return { data: buf.slice(0) };
      } catch {
        return { data: (await getEmptyPngBuffer()).slice(0) };
      }
    }

    const pixelBuffers = await Promise.all(
      tasks.map((t) => fetchImagePixels(t.url, abortController.signal)),
    );

    if (abortController.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const pixelCount = TILE_SIZE * TILE_SIZE;
    const rainIntensity = new Float32Array(pixelCount);
    const snowIntensity = new Float32Array(pixelCount);
    let anyData = false;

    for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
      const buf = pixelBuffers[tIdx];
      if (!buf) continue;
      const task = tasks[tIdx];
      const target = task.isSnow ? snowIntensity : rainIntensity;
      const decoderLut = getAgencyDecoderLut(task.decoder);

      for (let p = 0; p < pixelCount; p++) {
        const o = p * 4;
        const a = buf[o + 3];
        if (a < 18) continue;
        const r = buf[o];
        const g = buf[o + 1];
        const b = buf[o + 2];
        if (r < 12 && g < 12 && b < 12) continue;
        let val = decoderLut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)] / 255;
        if (a < 220) val *= a / 220;
        if (val > target[p]) {
          target[p] = val;
          anyData = true;
        }
      }
    }

    if (!anyData) {
      const emptyCopy = (await getEmptyPngBuffer()).slice(0);
      tileCache.set(url, { png: emptyCopy, telemetry: null });
      return { data: emptyCopy.slice(0) };
    }

    const { rainLut, snowLut } = getLuts(paletteId);
    const { canvas, ctx } = createWorkCanvas();
    const out = ctx.createImageData(TILE_SIZE, TILE_SIZE);
    const outData = out.data;

    for (let p = 0; p < pixelCount; p++) {
      const rVal = rainIntensity[p];
      const sVal = snowIntensity[p];
      if (rVal <= 0.015 && sVal <= 0.015) continue;

      const o = p * 4;
      if (sVal > rVal * 0.92 && sVal > 0.02) {
        const lutIdx = Math.min(255, Math.max(0, Math.round(sVal * 255))) * 4;
        outData[o] = snowLut[lutIdx];
        outData[o + 1] = snowLut[lutIdx + 1];
        outData[o + 2] = snowLut[lutIdx + 2];
        outData[o + 3] = snowLut[lutIdx + 3];
      } else {
        const lutIdx = Math.min(255, Math.max(0, Math.round(rVal * 255))) * 4;
        outData[o] = rainLut[lutIdx];
        outData[o + 1] = rainLut[lutIdx + 1];
        outData[o + 2] = rainLut[lutIdx + 2];
        outData[o + 3] = rainLut[lutIdx + 3];
      }
    }

    ctx.putImageData(out, 0, 0);
    const png = await encodeCanvasPng(canvas);

    // Build compact 32x32 telemetry lookup for live cursor hover in composite mode
    const telemetry = new Uint8Array(SAMPLE_GRID * SAMPLE_GRID);
    const step = TILE_SIZE / SAMPLE_GRID;
    for (let gy = 0; gy < SAMPLE_GRID; gy++) {
      for (let gx = 0; gx < SAMPLE_GRID; gx++) {
        const px = Math.min(TILE_SIZE - 1, Math.floor(gx * step + step / 2));
        const py = Math.min(TILE_SIZE - 1, Math.floor(gy * step + step / 2));
        const idx = py * TILE_SIZE + px;
        const rVal = rainIntensity[idx];
        const sVal = snowIntensity[idx];
        if (sVal > rVal * 0.92 && sVal > 0.02) {
          telemetry[gy * SAMPLE_GRID + gx] = 128 | Math.min(127, Math.round(sVal * 127));
        } else if (rVal > 0.015) {
          telemetry[gy * SAMPLE_GRID + gx] = Math.min(127, Math.round(rVal * 127));
        }
      }
    }

    tileCache.set(url, { png, telemetry });
    telemetryByCoord.set(`${timeIso || 'live'}/${z}/${x}/${y}`, telemetry);
    return { data: png.slice(0) };
  });
}

export function buildRadomeTileUrl(
  mode: CompositeMode,
  palette: PaletteId,
  timeIso: string,
  iemOffset: string,
): string {
  const t = timeIso ? encodeURIComponent(timeIso) : 'live';
  const iem = iemOffset ? encodeURIComponent(iemOffset) : 'now';
  return `radome-tile://${mode}/${palette}/${t}/${iem}/{z}/{x}/{y}`;
}

/**
 * Samples the cached composite intensity grid at (lat, lon) for live cursor hover telemetry.
 */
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
  tileCache.clear();
}
