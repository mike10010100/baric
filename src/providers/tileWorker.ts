import {
  PRECIP_CLASS_SHIFT,
  PRECIP_INTENSITY_MASK,
  RADAR_PALETTES,
  buildLut,
} from '../data/palettes';
import type { PaletteId } from '../types/radar';
import { decodeNoaaEchoTopKft, encodeEchoTopKftByte, smoothEchoTopField } from './echoTopsDecoder';
import { buildTelemetrySampleGrid, mergeUpstreamTaskPixels } from './fieldMerger';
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
import type { GeoBounds, UpstreamTileTask } from './registry';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';

const WORKER_FETCH_TIMEOUT_MS = 12_000;

function asOwnedUint8(arr: Uint8Array): Uint8Array {
  if (arr.byteOffset === 0 && arr.byteLength === arr.buffer.byteLength) {
    return arr;
  }
  return new Uint8Array(arr);
}

function collectTransferables(...items: Array<Transferable | undefined>): Transferable[] {
  const seen = new Set<Transferable>();
  const out: Transferable[] = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

const ORIGIN_SHIFT = 20037508.342789244;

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

const CANADA_CLIP_MERCATOR: Array<[number, number]> = CANADA_CLIP_POLYGON.map(([lon, lat]) => {
  const x = (lon * ORIGIN_SHIFT) / 180;
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  const y = (Math.log(Math.tan(Math.PI / 4 + rad / 2)) * ORIGIN_SHIFT) / Math.PI;
  return [x, y];
});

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

function lonToMercX(lon: number): number {
  return (lon * ORIGIN_SHIFT) / 180;
}

function latToMercY(lat: number): number {
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return (Math.log(Math.tan(Math.PI / 4 + rad / 2)) * ORIGIN_SHIFT) / Math.PI;
}

function clearExcludedBounds(
  ctx: OffscreenCanvasRenderingContext2D,
  excludeBounds: GeoBounds[],
  bbox: [number, number, number, number],
  size: number,
): void {
  const [minX, minY, maxX, maxY] = bbox;
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  for (let i = 0; i < excludeBounds.length; i++) {
    const b = excludeBounds[i];
    const x0 = Math.max(0, Math.floor(((lonToMercX(b.west) - minX) / spanX) * size));
    const x1 = Math.min(size, Math.ceil(((lonToMercX(b.east) - minX) / spanX) * size));
    const y0 = Math.max(0, Math.floor(((maxY - latToMercY(b.north)) / spanY) * size));
    const y1 = Math.min(size, Math.ceil(((maxY - latToMercY(b.south)) / spanY) * size));
    if (x1 > x0 && y1 > y0) {
      ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
    }
  }
}

function applyCanadaClip(
  ctx: OffscreenCanvasRenderingContext2D,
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

export type TileWorkerRequest =
  | {
      type: 'render';
      id: number;
      tasks: UpstreamTileTask[];
      bbox: [number, number, number, number];
      resPx: number;
      paletteId: PaletteId;
    }
  | {
      type: 'recolor';
      id: number;
      packedField: Uint8Array;
      resPx: number;
      paletteId: PaletteId;
    }
  | {
      type: 'nowcast';
      id: number;
      currRing: Array<Uint8Array | undefined>;
      prevRing: Array<Uint8Array | undefined>;
      resPx: number;
      scale: number;
      decay: number;
      paletteId: PaletteId;
      prior?: OpticalFlowPrior | null;
      echoTopRing?: Array<Uint8Array | undefined>;
      echoTopResPx?: number;
      hrrrField?: Uint8Array | null;
      hrrrWeight?: number;
      hrrrFadeToClear?: boolean;
      tileBounds?: HrrrBlendBounds;
    }
  | {
      type: 'flow';
      id: number;
      ringA: Array<Uint8Array | undefined>;
      ringB: Array<Uint8Array | undefined>;
      resPx: number;
      prior?: OpticalFlowPrior | null;
    }
  | {
      type: 'echo-tops';
      id: number;
      urls: string[];
      resPx: number;
    }
  | {
      type: 'abort';
      id: number;
    };

export type TileWorkerResponse =
  | {
      type: 'done';
      id: number;
      empty: true;
      cacheable?: boolean;
    }
  | {
      type: 'done';
      id: number;
      empty: false;
      bitmap: ImageBitmap;
      packedField?: Uint8Array;
      telemetry?: Uint8Array;
    }
  | {
      type: 'flow-done';
      id: number;
      flowRgba: Uint8Array;
      dim: number;
      hasMotion: boolean;
    }
  | {
      type: 'echo-tops-done';
      id: number;
      empty: boolean;
      cacheable: boolean;
      heightField?: Uint8Array;
    }
  | {
      type: 'aborted';
      id: number;
    }
  | {
      type: 'error';
      id: number;
      message?: string;
    };

const inflightControllers = new Map<number, AbortController>();

function postError(id: number, err: unknown): void {
  const message = err instanceof Error ? err.message : 'Tile worker failure';
  (self as unknown as Worker).postMessage({
    type: 'error',
    id,
    message,
  } satisfies TileWorkerResponse);
}

function renderPackedFieldToBitmap(
  packedField: Uint8Array,
  resPx: number,
  paletteId: PaletteId,
): ImageBitmap {
  if (!Number.isInteger(resPx) || resPx <= 0 || packedField.length < resPx * resPx) {
    throw new Error('Invalid packedField dimensions');
  }
  const { rainLut, snowLut, mixLut, iceLut } = getLuts(paletteId);
  const luts = [rainLut, snowLut, mixLut, iceLut];
  const canvas = new OffscreenCanvas(resPx, resPx);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('OffscreenCanvas 2D context unavailable');
  }
  const out = ctx.createImageData(resPx, resPx);
  const outData = out.data;
  const pixelCount = resPx * resPx;

  for (let p = 0; p < pixelCount; p++) {
    const packed = packedField[p];
    if (packed === 0) continue;
    const pClass = (packed >> PRECIP_CLASS_SHIFT) & 3;
    const level = packed & PRECIP_INTENSITY_MASK;
    if (level === 0) continue;
    const lutIdx = Math.min(255, Math.round((level / 63) * 255)) * 4;
    const lut = luts[pClass];
    const o = p * 4;
    outData[o] = lut[lutIdx];
    outData[o + 1] = lut[lutIdx + 1];
    outData[o + 2] = lut[lutIdx + 2];
    outData[o + 3] = lut[lutIdx + 3];
  }

  ctx.putImageData(out, 0, 0);
  return canvas.transferToImageBitmap();
}

function sanitizeTileUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

async function fetchTaskPixels(
  task: UpstreamTileTask,
  resPx: number,
  bbox: [number, number, number, number],
  signal: AbortSignal,
): Promise<{ pixels: Uint8ClampedArray | null; ok: boolean }> {
  try {
    const safeUrl = sanitizeTileUrl(task.url);
    if (!safeUrl) return { pixels: null, ok: false };
    const res = await fetchWithTimeout(safeUrl, { mode: 'cors', signal }, WORKER_FETCH_TIMEOUT_MS);
    if (!res.ok) return { pixels: null, ok: false };
    const blob = await res.blob();
    if (signal.aborted) return { pixels: null, ok: false };
    if (blob.size < 80) return { pixels: null, ok: true };
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = new OffscreenCanvas(resPx, resPx);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return { pixels: null, ok: false };
      // Preserve crisp discrete colors for categorical precip-type masks & multi-class ramps
      ctx.imageSmoothingEnabled = !(task.isPrecipMask || task.isMultiClass);
      const crop = task.sourceCrop;
      const drawBitmap = () => {
        if (crop) {
          ctx.drawImage(
            bitmap,
            crop.sx * bitmap.width,
            crop.sy * bitmap.height,
            crop.sw * bitmap.width,
            crop.sh * bitmap.height,
            0,
            0,
            resPx,
            resPx,
          );
        } else {
          ctx.drawImage(bitmap, 0, 0, resPx, resPx);
        }
      };
      if (task.clipToCanada) {
        ctx.save();
        applyCanadaClip(ctx, bbox, resPx);
        drawBitmap();
        ctx.restore();
      } else {
        drawBitmap();
      }
      if (task.excludeBounds && task.excludeBounds.length > 0) {
        clearExcludedBounds(ctx, task.excludeBounds, bbox, resPx);
      }
      return { pixels: ctx.getImageData(0, 0, resPx, resPx).data, ok: true };
    } finally {
      bitmap.close();
    }
  } catch {
    return { pixels: null, ok: false };
  }
}

function postResponse(res: TileWorkerResponse, transferables?: Transferable[]): void {
  if (transferables && transferables.length > 0) {
    (self as unknown as Worker).postMessage(res, transferables);
  } else {
    (self as unknown as Worker).postMessage(res);
  }
}

function postEmpty(id: number, cacheable: boolean): void {
  postResponse({ type: 'done', id, empty: true, cacheable });
}

function postAborted(id: number): void {
  postResponse({ type: 'aborted', id });
}

function handleAbort(id: number): void {
  const ctrl = inflightControllers.get(id);
  if (ctrl) {
    ctrl.abort();
    inflightControllers.delete(id);
  }
}

function handleRecolor(msg: Extract<TileWorkerRequest, { type: 'recolor' }>): void {
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = renderPackedFieldToBitmap(msg.packedField, msg.resPx, msg.paletteId);
    postResponse({ type: 'done', id: msg.id, empty: false, bitmap }, [bitmap]);
    bitmap = null;
  } catch (err) {
    bitmap?.close();
    postError(msg.id, err);
  }
}

function handleFlow(msg: Extract<TileWorkerRequest, { type: 'flow' }>): void {
  try {
    if (!Number.isInteger(msg.resPx) || msg.resPx <= 0) {
      postError(msg.id, new Error('Invalid flow tile resolution'));
      return;
    }
    const padPx = Math.round(msg.resPx * PAD_RATIO);
    const padA = buildPaddedField(msg.ringA, msg.resPx, padPx);
    const padB = buildPaddedField(msg.ringB, msg.resPx, padPx);
    const flow = estimatePaddedOpticalFlow(padA, padB, msg.prior);
    const flowRgba = asOwnedUint8(encodeFlowToRgba(flow));
    postResponse(
      {
        type: 'flow-done',
        id: msg.id,
        flowRgba,
        dim: flow.dim,
        hasMotion: flow.hasMotion,
      },
      collectTransferables(flowRgba.buffer),
    );
  } catch (err) {
    postError(msg.id, err);
  }
}

async function fetchEchoTopIntoField(
  url: string,
  size: number,
  rawHeights: Uint8Array,
  signal: AbortSignal,
): Promise<{ ok: boolean; anyData: boolean }> {
  try {
    const safeUrl = sanitizeTileUrl(url);
    if (!safeUrl) return { ok: false, anyData: false };
    const resp = await fetchWithTimeout(safeUrl, { mode: 'cors', signal }, WORKER_FETCH_TIMEOUT_MS);
    if (!resp.ok) return { ok: false, anyData: false };
    const blob = await resp.blob();
    if (signal.aborted) return { ok: true, anyData: false };
    if (blob.size < 80) return { ok: true, anyData: false };

    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return { ok: false, anyData: false };
      // Nearest-neighbor only: never blend across discrete multi-band Echo Tops colors!
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(bitmap, 0, 0, size, size);
      const px = ctx.getImageData(0, 0, size, size).data;
      const pixelCount = size * size;
      let anyData = false;
      for (let p = 0; p < pixelCount; p++) {
        const o = p * 4;
        const kft = decodeNoaaEchoTopKft(px[o], px[o + 1], px[o + 2], px[o + 3]);
        if (kft <= 0) continue;
        const byteVal = encodeEchoTopKftByte(kft);
        if (byteVal > rawHeights[p]) {
          rawHeights[p] = byteVal;
          anyData = true;
        }
      }
      return { ok: true, anyData };
    } finally {
      bitmap.close();
    }
  } catch {
    return { ok: false, anyData: false };
  }
}

async function handleEchoTops(
  msg: Extract<TileWorkerRequest, { type: 'echo-tops' }>,
): Promise<void> {
  const controller = new AbortController();
  inflightControllers.set(msg.id, controller);
  try {
    const size = msg.resPx;
    if (!Number.isInteger(size) || size <= 0) {
      postResponse({ type: 'echo-tops-done', id: msg.id, empty: true, cacheable: true });
      return;
    }
    const rawHeights = new Uint8Array(size * size);
    const outcomes = await Promise.all(
      msg.urls.map((url) => fetchEchoTopIntoField(url, size, rawHeights, controller.signal)),
    );

    if (controller.signal.aborted) {
      postAborted(msg.id);
      return;
    }

    const anyData = outcomes.some((o) => o.anyData);
    const anyOk = outcomes.some((o) => o.ok);
    const anyFailed = outcomes.some((o) => !o.ok);

    if (!anyData) {
      postResponse({
        type: 'echo-tops-done',
        id: msg.id,
        empty: true,
        cacheable: !(anyFailed && !anyOk),
      });
      return;
    }

    const smoothed = asOwnedUint8(smoothEchoTopField(rawHeights, size));
    postResponse(
      {
        type: 'echo-tops-done',
        id: msg.id,
        empty: false,
        cacheable: true,
        heightField: smoothed,
      },
      collectTransferables(smoothed.buffer),
    );
  } catch {
    if (controller.signal.aborted) {
      postAborted(msg.id);
    } else {
      postResponse({ type: 'echo-tops-done', id: msg.id, empty: true, cacheable: false });
    }
  } finally {
    inflightControllers.delete(msg.id);
  }
}

function computeNowcastAdvectedField(
  msg: Extract<TileWorkerRequest, { type: 'nowcast' }>,
): Uint8Array {
  const padPx = Math.round(msg.resPx * PAD_RATIO);
  const echoTopPadded =
    msg.echoTopRing && msg.echoTopResPx
      ? buildPaddedField(
          msg.echoTopRing,
          msg.echoTopResPx,
          Math.round(msg.echoTopResPx * PAD_RATIO),
        )
      : null;

  let advected: Uint8Array;
  if (msg.currRing.some(Boolean)) {
    const currPadded = buildPaddedField(msg.currRing, msg.resPx, padPx);
    if (msg.prevRing.some(Boolean)) {
      const prevPadded = buildPaddedField(msg.prevRing, msg.resPx, padPx);
      const flow = estimatePaddedOpticalFlow(prevPadded, currPadded, msg.prior);
      advected = advectPaddedNowcastField(currPadded, flow, msg.scale, msg.decay, {
        echoTopPadded,
      });
    } else {
      advected = msg.currRing[4]
        ? new Uint8Array(msg.currRing[4])
        : new Uint8Array(msg.resPx * msg.resPx);
    }
  } else {
    advected = new Uint8Array(msg.resPx * msg.resPx);
  }

  if (msg.hrrrWeight && msg.hrrrWeight > 0) {
    advected = blendNowcastWithHrrr(
      advected,
      msg.hrrrField ?? null,
      msg.hrrrWeight,
      Boolean(msg.hrrrFadeToClear),
      msg.tileBounds,
    );
  }
  return advected;
}

function handleNowcast(msg: Extract<TileWorkerRequest, { type: 'nowcast' }>): void {
  let bitmap: ImageBitmap | null = null;
  try {
    if (!Number.isInteger(msg.resPx) || msg.resPx <= 0) {
      postEmpty(msg.id, true);
      return;
    }
    let advected = computeNowcastAdvectedField(msg);
    let anyEcho = false;
    for (let i = 0; i < advected.length; i++) {
      if (advected[i] !== 0) {
        anyEcho = true;
        break;
      }
    }
    if (!anyEcho) {
      postEmpty(msg.id, true);
      return;
    }

    advected = asOwnedUint8(advected);
    bitmap = renderPackedFieldToBitmap(advected, msg.resPx, msg.paletteId);
    const telemetry = asOwnedUint8(buildTelemetrySampleGrid(advected, msg.resPx));

    postResponse(
      {
        type: 'done',
        id: msg.id,
        empty: false,
        bitmap,
        packedField: advected,
        telemetry,
      },
      collectTransferables(bitmap, advected.buffer, telemetry.buffer),
    );
    bitmap = null;
  } catch (err) {
    bitmap?.close();
    postError(msg.id, err);
  }
}

async function handlePassthroughRender(
  id: number,
  task: UpstreamTileTask,
  controller: AbortController,
): Promise<void> {
  let bitmap: ImageBitmap | null = null;
  try {
    const safeUrl = sanitizeTileUrl(task.url);
    if (!safeUrl) {
      postEmpty(id, false);
      return;
    }
    const resp = await fetchWithTimeout(
      safeUrl,
      { mode: 'cors', signal: controller.signal },
      WORKER_FETCH_TIMEOUT_MS,
    );
    if (!resp.ok) {
      postEmpty(id, false);
      return;
    }
    const blob = await resp.blob();
    if (controller.signal.aborted) {
      postAborted(id);
      return;
    }
    if (blob.size < 80) {
      postEmpty(id, true);
      return;
    }
    bitmap = await createImageBitmap(blob);
    if (controller.signal.aborted) {
      bitmap.close();
      bitmap = null;
      postAborted(id);
      return;
    }
    postResponse({ type: 'done', id, empty: false, bitmap }, [bitmap]);
    bitmap = null;
  } catch {
    bitmap?.close();
    if (controller.signal.aborted) postAborted(id);
    else postEmpty(id, false);
  }
}

async function handleRenderTasks(
  msg: Extract<TileWorkerRequest, { type: 'render' }>,
): Promise<void> {
  const controller = new AbortController();
  inflightControllers.set(msg.id, controller);
  let bitmap: ImageBitmap | null = null;

  try {
    const { tasks, bbox, resPx, paletteId } = msg;
    if (!Number.isInteger(resPx) || resPx <= 0) {
      postEmpty(msg.id, true);
      return;
    }

    if (tasks.length === 1 && tasks[0].passthrough) {
      await handlePassthroughRender(msg.id, tasks[0], controller);
      return;
    }

    const results = await Promise.all(
      tasks.map((t) => fetchTaskPixels(t, resPx, bbox, controller.signal)),
    );
    if (controller.signal.aborted) {
      postAborted(msg.id);
      return;
    }

    const merged = mergeUpstreamTaskPixels(tasks, results, resPx);
    if (!merged.packedField || !merged.telemetry) {
      postEmpty(msg.id, merged.cacheable);
      return;
    }

    const packedField = asOwnedUint8(merged.packedField);
    const telemetry = asOwnedUint8(merged.telemetry);
    bitmap = renderPackedFieldToBitmap(packedField, resPx, paletteId);

    postResponse(
      {
        type: 'done',
        id: msg.id,
        empty: false,
        bitmap,
        packedField,
        telemetry,
      },
      collectTransferables(bitmap, packedField.buffer, telemetry.buffer),
    );
    bitmap = null;
  } catch {
    bitmap?.close();
    if (controller.signal.aborted) postAborted(msg.id);
    else postEmpty(msg.id, false);
  } finally {
    inflightControllers.delete(msg.id);
  }
}

self.addEventListener('message', (ev: MessageEvent<TileWorkerRequest>) => {
  if (ev.origin && ev.origin !== self.location.origin) return;
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'abort') {
    handleAbort(msg.id);
  } else if (msg.type === 'recolor') {
    handleRecolor(msg);
  } else if (msg.type === 'flow') {
    handleFlow(msg);
  } else if (msg.type === 'echo-tops') {
    void handleEchoTops(msg);
  } else if (msg.type === 'nowcast') {
    handleNowcast(msg);
  } else if (msg.type === 'render') {
    void handleRenderTasks(msg);
  }
});
