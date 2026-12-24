import * as maplibregl from 'maplibre-gl';
import {
  RADAR_PALETTES,
  buildLut,
  getAgencyDecoderLut,
} from '../data/palettes';
import type { CompositeMode, PaletteId } from '../types/radar';
import { resolveUpstreamTasks, tileToMercatorBbox } from './registry';

const SAMPLE_GRID = 32; // Downsampled 32x32 telemetry grid per cached tile
const ORIGIN_SHIFT = 20037508.342789244;

/**
 * Simplified Canada clip polygon (lon, lat) along the US-Canada border so the
 * non-blocking ECCC Canada companion layer paints cleanly over Canada without
 * double-darkening US states already rendered by fast HTTP/2 NOAA OpenGeo.
 */
const CANADA_CLIP_POLYGON: Array<[number, number]> = [
  [-141.0, 70.0],
  [-141.0, 60.0],
  [-130.0, 54.6],
  [-123.3, 48.35],
  [-122.75, 49.0],
  [-95.15, 49.0],
  [-89.5, 48.0],
  [-84.8, 46.5],
  [-82.4, 43.0],
  [-83.05, 41.9],
  [-79.05, 42.85],
  [-76.2, 44.2],
  [-74.7, 45.0],
  [-71.5, 45.0],
  [-69.2, 47.4],
  [-67.8, 47.1],
  [-67.0, 44.9],
  [-65.0, 43.0],
  [-50.0, 43.0],
  [-50.0, 70.0],
];

function lonLatToMercator(lon: number, lat: number): [number, number] {
  const x = (lon * ORIGIN_SHIFT) / 180;
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  const y = (Math.log(Math.tan(Math.PI / 4 + rad / 2)) * ORIGIN_SHIFT) / Math.PI;
  return [x, y];
}

const CANADA_CLIP_MERCATOR: Array<[number, number]> = CANADA_CLIP_POLYGON.map(
  ([lon, lat]) => lonLatToMercator(lon, lat),
);

function applyCanadaClip(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  bbox: [number, number, number, number],
  size: number,
): void {
  const [minX, minY, maxX, maxY] = bbox;
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  ctx.beginPath();
  for (let i = 0; i < CANADA_CLIP_MERCATOR.length; i++) {
    const [mx, my] = CANADA_CLIP_MERCATOR[i];
    const px = ((mx - minX) / spanX) * size;
    const py = ((maxY - my) / spanY) * size;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.clip();
}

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

const tileCache = new LruCache<string, CachedTile>(700);
const telemetryByCoord = new LruCache<string, Uint8Array>(360);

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

function createWorkCanvas(size: number): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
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
  size: number,
  clipToCanada: boolean,
  bbox: [number, number, number, number],
  signal: AbortSignal,
): Promise<Uint8ClampedArray | null> {
  try {
    const res = await fetch(url, { mode: 'cors', signal });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size < 80) return null;
    const bitmap = await createImageBitmap(blob);
    const { ctx } = createWorkCanvas(size);
    if (clipToCanada) {
      ctx.save();
      applyCanadaClip(ctx, bbox, size);
      ctx.drawImage(bitmap, 0, 0, size, size);
      ctx.restore();
    } else {
      ctx.drawImage(bitmap, 0, 0, size, size);
    }
    bitmap.close();
    return ctx.getImageData(0, 0, size, size).data;
  } catch {
    return null;
  }
}

let protocolRegistered = false;

/**
 * Registers the `radome-tile://` custom MapLibre protocol supporting progressive resolution
 * (`res=256` fast preview/loop tiles & `res=512` crisp static tiles), Canada border clipping,
 * O(1) 3D-LUT color harmonization, and LRU tile caching.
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

    // Parse: radome-tile://{mode}/{palette}/{res}/{timeEnc}/{iemOffsetEnc}/{z}/{x}/{y}
    const stripped = url.replace(/^radome-tile:\/\//, '');
    const parts = stripped.split('/');
    if (parts.length < 8) {
      return { data: (await getEmptyPngBuffer()).slice(0) };
    }

    const mode = parts[0] as CompositeMode;
    const paletteId = (parts[1] as PaletteId) || 'atmospheric';
    const resPx = Math.min(512, Math.max(128, parseInt(parts[2], 10) || 512));
    const timeIso = decodeURIComponent(parts[3] === 'live' ? '' : parts[3]);
    const iemOffset = decodeURIComponent(parts[4] === 'now' ? '' : parts[4]);
    const z = parseInt(parts[5], 10);
    const x = parseInt(parts[6], 10);
    const y = parseInt(parts[7], 10);

    const tasks = resolveUpstreamTasks(mode, z, x, y, timeIso, iemOffset, resPx);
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

    const bbox = tileToMercatorBbox(z, x, y);
    const pixelBuffers = await Promise.all(
      tasks.map((t) =>
        fetchImagePixels(t.url, resPx, Boolean(t.clipToCanada), bbox, abortController.signal),
      ),
    );

    if (abortController.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const pixelCount = resPx * resPx;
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
    const { canvas, ctx } = createWorkCanvas(resPx);
    const out = ctx.createImageData(resPx, resPx);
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

    const telemetry = new Uint8Array(SAMPLE_GRID * SAMPLE_GRID);
    const step = resPx / SAMPLE_GRID;
    for (let gy = 0; gy < SAMPLE_GRID; gy++) {
      for (let gx = 0; gx < SAMPLE_GRID; gx++) {
        const px = Math.min(resPx - 1, Math.floor(gx * step + step / 2));
        const py = Math.min(resPx - 1, Math.floor(gy * step + step / 2));
        const idx = py * resPx + px;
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
  tileCache.clear();
}
