import {
  RADAR_PALETTES,
  buildLut,
  getAgencyDecoderLut,
} from '../data/palettes';
import type { PaletteId } from '../types/radar';
import {
  PAD_RATIO,
  advectPaddedNowcastField,
  buildPaddedField,
  encodeFlowToRgba,
  estimatePaddedOpticalFlow,
} from './opticalFlow';
import type { UpstreamTileTask } from './registry';

const ORIGIN_SHIFT = 20037508.342789244;
const SAMPLE_GRID = 32;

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

const CANADA_CLIP_MERCATOR: Array<[number, number]> = CANADA_CLIP_POLYGON.map(
  ([lon, lat]) => {
    const x = (lon * ORIGIN_SHIFT) / 180;
    const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
    const y = (Math.log(Math.tan(Math.PI / 4 + rad / 2)) * ORIGIN_SHIFT) / Math.PI;
    return [x, y];
  },
);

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
    }
  | {
      type: 'flow';
      id: number;
      ringA: Array<Uint8Array | undefined>;
      ringB: Array<Uint8Array | undefined>;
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
      type: 'aborted';
      id: number;
    };

const inflightControllers = new Map<number, AbortController>();

function renderPackedFieldToBitmap(
  packedField: Uint8Array,
  resPx: number,
  paletteId: PaletteId,
): ImageBitmap {
  const { rainLut, snowLut } = getLuts(paletteId);
  const canvas = new OffscreenCanvas(resPx, resPx);
  const ctx = canvas.getContext('2d')!;
  const out = ctx.createImageData(resPx, resPx);
  const outData = out.data;
  const pixelCount = resPx * resPx;

  for (let p = 0; p < pixelCount; p++) {
    const packed = packedField[p];
    if (packed === 0) continue;
    const isSnow = (packed & 128) !== 0;
    const level = packed & 127;
    const lutIdx = Math.min(255, Math.round((level / 127) * 255)) * 4;
    const lut = isSnow ? snowLut : rainLut;
    const o = p * 4;
    outData[o] = lut[lutIdx];
    outData[o + 1] = lut[lutIdx + 1];
    outData[o + 2] = lut[lutIdx + 2];
    outData[o + 3] = lut[lutIdx + 3];
  }

  ctx.putImageData(out, 0, 0);
  return canvas.transferToImageBitmap();
}

async function fetchTaskPixels(
  task: UpstreamTileTask,
  resPx: number,
  bbox: [number, number, number, number],
  signal: AbortSignal,
): Promise<{ pixels: Uint8ClampedArray | null; ok: boolean }> {
  try {
    const res = await fetch(task.url, { mode: 'cors', signal });
    if (!res.ok) return { pixels: null, ok: false };
    const blob = await res.blob();
    if (blob.size < 80) return { pixels: null, ok: true };
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(resPx, resPx);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    if (task.clipToCanada) {
      ctx.save();
      applyCanadaClip(ctx, bbox, resPx);
      ctx.drawImage(bitmap, 0, 0, resPx, resPx);
      ctx.restore();
    } else {
      ctx.drawImage(bitmap, 0, 0, resPx, resPx);
    }
    bitmap.close();
    return { pixels: ctx.getImageData(0, 0, resPx, resPx).data, ok: true };
  } catch {
    return { pixels: null, ok: false };
  }
}

self.onmessage = async (ev: MessageEvent<TileWorkerRequest>) => {
  const msg = ev.data;

  if (msg.type === 'abort') {
    const ctrl = inflightControllers.get(msg.id);
    if (ctrl) {
      ctrl.abort();
      inflightControllers.delete(msg.id);
    }
    return;
  }

  if (msg.type === 'recolor') {
    const bitmap = renderPackedFieldToBitmap(msg.packedField, msg.resPx, msg.paletteId);
    const res: TileWorkerResponse = {
      type: 'done',
      id: msg.id,
      empty: false,
      bitmap,
    };
    (self as unknown as Worker).postMessage(res, [bitmap]);
    return;
  }

  if (msg.type === 'flow') {
    const padPx = Math.round(msg.resPx * PAD_RATIO);
    const padA = buildPaddedField(msg.ringA, msg.resPx, padPx);
    const padB = buildPaddedField(msg.ringB, msg.resPx, padPx);
    const flow = estimatePaddedOpticalFlow(padA, padB);
    const flowRgba = encodeFlowToRgba(flow);
    const res: TileWorkerResponse = {
      type: 'flow-done',
      id: msg.id,
      flowRgba,
      dim: flow.dim,
      hasMotion: flow.hasMotion,
    };
    (self as unknown as Worker).postMessage(res, [flowRgba.buffer]);
    return;
  }

  if (msg.type === 'nowcast') {
    const padPx = Math.round(msg.resPx * PAD_RATIO);
    const currPadded = buildPaddedField(msg.currRing, msg.resPx, padPx);
    let advected: Uint8Array;
    if (msg.prevRing.some(Boolean)) {
      const prevPadded = buildPaddedField(msg.prevRing, msg.resPx, padPx);
      const flow = estimatePaddedOpticalFlow(prevPadded, currPadded);
      advected = advectPaddedNowcastField(currPadded, flow, msg.scale, msg.decay);
    } else {
      advected = msg.currRing[4] ? new Uint8Array(msg.currRing[4]) : new Uint8Array(msg.resPx * msg.resPx);
    }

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

    const bitmap = renderPackedFieldToBitmap(advected, msg.resPx, msg.paletteId);
    const telemetry = new Uint8Array(SAMPLE_GRID * SAMPLE_GRID);
    const step = msg.resPx / SAMPLE_GRID;
    for (let gy = 0; gy < SAMPLE_GRID; gy++) {
      for (let gx = 0; gx < SAMPLE_GRID; gx++) {
        const px = Math.min(msg.resPx - 1, Math.floor(gx * step + step / 2));
        const py = Math.min(msg.resPx - 1, Math.floor(gy * step + step / 2));
        telemetry[gy * SAMPLE_GRID + gx] = advected[py * msg.resPx + px];
      }
    }

    const res: TileWorkerResponse = {
      type: 'done',
      id: msg.id,
      empty: false,
      bitmap,
      packedField: advected,
      telemetry,
    };
    (self as unknown as Worker).postMessage(res, [
      bitmap,
      advected.buffer,
      telemetry.buffer,
    ]);
    return;
  }

  // Full fetch + decode + 3D-LUT harmonize + zero-copy ImageBitmap transfer
  const controller = new AbortController();
  inflightControllers.set(msg.id, controller);

  try {
    const { tasks, bbox, resPx, paletteId } = msg;

    // Passthrough mode (e.g., NOAA Precip Type categorical image)
    if (tasks.length === 1 && tasks[0].passthrough) {
      const resp = await fetch(tasks[0].url, { mode: 'cors', signal: controller.signal });
      if (!resp.ok) {
        postEmpty(msg.id, false);
        return;
      }
      const blob = await resp.blob();
      if (blob.size < 80) {
        postEmpty(msg.id, true);
        return;
      }
      const bitmap = await createImageBitmap(blob);
      const out: TileWorkerResponse = { type: 'done', id: msg.id, empty: false, bitmap };
      (self as unknown as Worker).postMessage(out, [bitmap]);
      return;
    }

    const results = await Promise.all(
      tasks.map((t) => fetchTaskPixels(t, resPx, bbox, controller.signal)),
    );

    if (controller.signal.aborted) {
      (self as unknown as Worker).postMessage({ type: 'aborted', id: msg.id } satisfies TileWorkerResponse);
      return;
    }

    const pixelCount = resPx * resPx;
    const rainField = new Uint8Array(pixelCount);
    const snowField = new Uint8Array(pixelCount);
    let anyData = false;
    let anyFailed = false;

    for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
      const entry = results[tIdx];
      if (!entry.ok) anyFailed = true;
      const buf = entry.pixels;
      if (!buf) continue;
      const task = tasks[tIdx];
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
    }

    if (!anyData) {
      postEmpty(msg.id, !anyFailed);
      return;
    }

    // Compact 1-byte-per-pixel palette-independent field (bits 0..6 = intensity, bit 7 = snow)
    const packedField = new Uint8Array(pixelCount);
    for (let p = 0; p < pixelCount; p++) {
      const rv = rainField[p];
      const sv = snowField[p];
      if (sv > rv && sv > 2) {
        packedField[p] = 128 | sv;
      } else if (rv > 2) {
        packedField[p] = rv;
      }
    }

    const bitmap = renderPackedFieldToBitmap(packedField, resPx, paletteId);

    // Compact 32x32 telemetry lookup
    const telemetry = new Uint8Array(SAMPLE_GRID * SAMPLE_GRID);
    const step = resPx / SAMPLE_GRID;
    for (let gy = 0; gy < SAMPLE_GRID; gy++) {
      for (let gx = 0; gx < SAMPLE_GRID; gx++) {
        const px = Math.min(resPx - 1, Math.floor(gx * step + step / 2));
        const py = Math.min(resPx - 1, Math.floor(gy * step + step / 2));
        telemetry[gy * SAMPLE_GRID + gx] = packedField[py * resPx + px];
      }
    }

    const out: TileWorkerResponse = {
      type: 'done',
      id: msg.id,
      empty: false,
      bitmap,
      packedField,
      telemetry,
    };
    (self as unknown as Worker).postMessage(out, [
      bitmap,
      packedField.buffer,
      telemetry.buffer,
    ]);
  } catch {
    if (controller.signal.aborted) {
      (self as unknown as Worker).postMessage({ type: 'aborted', id: msg.id } satisfies TileWorkerResponse);
    } else {
      postEmpty(msg.id, false);
    }
  } finally {
    inflightControllers.delete(msg.id);
  }
};

function postEmpty(id: number, cacheable: boolean): void {
  (self as unknown as Worker).postMessage({
    type: 'done',
    id,
    empty: true,
    cacheable,
  } satisfies TileWorkerResponse);
}
