import {
  PRECIP_CLASS_SHIFT,
  PRECIP_INTENSITY_MASK,
  PRECIP_RAIN,
  PRECIP_SNOW,
  RADAR_PALETTES,
  buildLut,
  getAgencyDecoderLut,
  getPackedDecoderLut,
  type PackedDecoderKind,
} from '../data/palettes';
import type { PaletteId } from '../types/radar';
import {
  decodeNoaaEchoTopKft,
  encodeEchoTopKftByte,
  smoothEchoTopField,
} from './echoTopsDecoder';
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
import type { UpstreamTileTask } from './registry';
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

async function fetchTaskPixels(
  task: UpstreamTileTask,
  resPx: number,
  bbox: [number, number, number, number],
  signal: AbortSignal,
): Promise<{ pixels: Uint8ClampedArray | null; ok: boolean }> {
  try {
    const res = await fetchWithTimeout(
      task.url,
      { mode: 'cors', signal },
      WORKER_FETCH_TIMEOUT_MS,
    );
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
      return { pixels: ctx.getImageData(0, 0, resPx, resPx).data, ok: true };
    } finally {
      bitmap.close();
    }
  } catch {
    return { pixels: null, ok: false };
  }
}

self.onmessage = async (ev: MessageEvent<TileWorkerRequest>) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'abort') {
    const ctrl = inflightControllers.get(msg.id);
    if (ctrl) {
      ctrl.abort();
      inflightControllers.delete(msg.id);
    }
    return;
  }

  if (msg.type === 'recolor') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = renderPackedFieldToBitmap(msg.packedField, msg.resPx, msg.paletteId);
      const res: TileWorkerResponse = {
        type: 'done',
        id: msg.id,
        empty: false,
        bitmap,
      };
      (self as unknown as Worker).postMessage(res, [bitmap]);
      bitmap = null;
    } catch (err) {
      bitmap?.close();
      postError(msg.id, err);
    }
    return;
  }

  if (msg.type === 'flow') {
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
      const res: TileWorkerResponse = {
        type: 'flow-done',
        id: msg.id,
        flowRgba,
        dim: flow.dim,
        hasMotion: flow.hasMotion,
      };
      (self as unknown as Worker).postMessage(res, collectTransferables(flowRgba.buffer));
    } catch (err) {
      postError(msg.id, err);
    }
    return;
  }

  if (msg.type === 'echo-tops') {
    const controller = new AbortController();
    inflightControllers.set(msg.id, controller);
    try {
      const size = msg.resPx;
      if (!Number.isInteger(size) || size <= 0) {
        (self as unknown as Worker).postMessage({
          type: 'echo-tops-done',
          id: msg.id,
          empty: true,
          cacheable: true,
        } satisfies TileWorkerResponse);
        return;
      }
      const pixelCount = size * size;
      const rawHeights = new Uint8Array(pixelCount);
      let anyData = false;
      let anyOk = false;
      let anyFailed = false;

      await Promise.all(
        msg.urls.map(async (url) => {
          try {
            const resp = await fetchWithTimeout(
              url,
              { mode: 'cors', signal: controller.signal },
              WORKER_FETCH_TIMEOUT_MS,
            );
            if (!resp.ok) {
              anyFailed = true;
              return;
            }
            anyOk = true;
            const blob = await resp.blob();
            if (controller.signal.aborted) return;
            if (blob.size < 80) return;
            const bitmap = await createImageBitmap(blob);
            try {
              const canvas = new OffscreenCanvas(size, size);
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              if (!ctx) {
                anyFailed = true;
                return;
              }
              // Nearest-neighbor only: never blend across discrete multi-band Echo Tops colors!
              ctx.imageSmoothingEnabled = false;
              ctx.drawImage(bitmap, 0, 0, size, size);
              const px = ctx.getImageData(0, 0, size, size).data;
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
            } finally {
              bitmap.close();
            }
          } catch {
            anyFailed = true;
          }
        }),
      );

      if (controller.signal.aborted) {
        (self as unknown as Worker).postMessage({
          type: 'aborted',
          id: msg.id,
        } satisfies TileWorkerResponse);
        return;
      }

      if (!anyData) {
        (self as unknown as Worker).postMessage({
          type: 'echo-tops-done',
          id: msg.id,
          empty: true,
          cacheable: !(anyFailed && !anyOk),
        } satisfies TileWorkerResponse);
        return;
      }

      const smoothed = asOwnedUint8(smoothEchoTopField(rawHeights, size));
      const res: TileWorkerResponse = {
        type: 'echo-tops-done',
        id: msg.id,
        empty: false,
        cacheable: true,
        heightField: smoothed,
      };
      (self as unknown as Worker).postMessage(res, collectTransferables(smoothed.buffer));
    } catch {
      if (controller.signal.aborted) {
        (self as unknown as Worker).postMessage({
          type: 'aborted',
          id: msg.id,
        } satisfies TileWorkerResponse);
      } else {
        (self as unknown as Worker).postMessage({
          type: 'echo-tops-done',
          id: msg.id,
          empty: true,
          cacheable: false,
        } satisfies TileWorkerResponse);
      }
    } finally {
      inflightControllers.delete(msg.id);
    }
    return;
  }

  if (msg.type === 'nowcast') {
    let bitmap: ImageBitmap | null = null;
    try {
      if (!Number.isInteger(msg.resPx) || msg.resPx <= 0) {
        postEmpty(msg.id, true);
        return;
      }
      const padPx = Math.round(msg.resPx * PAD_RATIO);
      const hasAnyCurr = msg.currRing.some(Boolean);
      const echoTopPadded =
        msg.echoTopRing && msg.echoTopResPx
          ? buildPaddedField(
              msg.echoTopRing,
              msg.echoTopResPx,
              Math.round(msg.echoTopResPx * PAD_RATIO),
            )
          : null;

      let advected: Uint8Array;
      if (hasAnyCurr) {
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
      (self as unknown as Worker).postMessage(
        res,
        collectTransferables(bitmap, advected.buffer, telemetry.buffer),
      );
      bitmap = null;
    } catch (err) {
      bitmap?.close();
      postError(msg.id, err);
    }
    return;
  }

  // Full fetch + decode + 3D-LUT harmonize + zero-copy ImageBitmap transfer
  const controller = new AbortController();
  inflightControllers.set(msg.id, controller);
  let bitmap: ImageBitmap | null = null;

  try {
    const { tasks, bbox, resPx, paletteId } = msg;
    if (!Number.isInteger(resPx) || resPx <= 0) {
      postEmpty(msg.id, true);
      return;
    }

    // Passthrough mode (e.g., NOAA Precip Type categorical image)
    if (tasks.length === 1 && tasks[0].passthrough) {
      const resp = await fetchWithTimeout(
        tasks[0].url,
        { mode: 'cors', signal: controller.signal },
        WORKER_FETCH_TIMEOUT_MS,
      );
      if (!resp.ok) {
        postEmpty(msg.id, false);
        return;
      }
      const blob = await resp.blob();
      if (controller.signal.aborted) {
        (self as unknown as Worker).postMessage({
          type: 'aborted',
          id: msg.id,
        } satisfies TileWorkerResponse);
        return;
      }
      if (blob.size < 80) {
        postEmpty(msg.id, true);
        return;
      }
      bitmap = await createImageBitmap(blob);
      if (controller.signal.aborted) {
        bitmap.close();
        bitmap = null;
        (self as unknown as Worker).postMessage({
          type: 'aborted',
          id: msg.id,
        } satisfies TileWorkerResponse);
        return;
      }
      const out: TileWorkerResponse = { type: 'done', id: msg.id, empty: false, bitmap };
      (self as unknown as Worker).postMessage(out, [bitmap]);
      bitmap = null;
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
    const intensityField = new Uint8Array(pixelCount);
    const classField = new Uint8Array(pixelCount);
    const maskClassField = new Uint8Array(pixelCount);
    const maskFloorField = new Uint8Array(pixelCount);
    let anyData = false;
    let anyPrimaryOk = false;
    let anyPrimaryFailed = false;

    // Multi-tier priority merge:
    // Tier 0: Direct high-res national ground radars (NOAA, ECCC, DWD, KNMI, FMI, JMA) & precip masks
    // Tier 1: Regional/pan-European community ground radar gap-fill (RainViewer) ONLY on empty pixels
    // Tier 2: Global satellite fallback (CMORPH2) ONLY on remaining empty pixels
    const tierOrder = [0, 1, 2] as const;
    for (const activeTier of tierOrder) {
      const isFillTier = activeTier > 0;
      for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
        const task = tasks[tIdx];
        const taskTier = task.fillTier ?? (task.isFallback ? 2 : 0);
        if (taskTier !== activeTier) continue;
        const entry = results[tIdx];
        if (!task.isPrecipMask && taskTier === 0) {
          if (entry.ok) anyPrimaryOk = true;
          else anyPrimaryFailed = true;
        }
        const buf = entry.pixels;
        if (!buf) continue;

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
                const floorVal = decoded & PRECIP_INTENSITY_MASK;
                if (floorVal > maskFloorField[p]) {
                  maskFloorField[p] = floorVal;
                  anyData = true;
                }
              }
            }
          }
          continue;
        }

        if (task.isMultiClass) {
          const packedLut = getPackedDecoderLut(task.decoder as PackedDecoderKind);
          for (let p = 0; p < pixelCount; p++) {
            if (isFillTier && intensityField[p] > 0) continue;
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
          continue;
        }

        const lut = getAgencyDecoderLut(task.decoder);
        const taskClass = task.isSnow ? PRECIP_SNOW : PRECIP_RAIN;
        for (let p = 0; p < pixelCount; p++) {
          if (isFillTier && intensityField[p] > 0) continue;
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
      }
    }

    const anyFailed = anyPrimaryFailed && !anyPrimaryOk;

    if (!anyData) {
      postEmpty(msg.id, !anyFailed);
      return;
    }

    // Compact 1-byte-per-pixel palette-independent field:
    // bits 0..5 = intensity (0..63), bits 6..7 = precip class (0=Rain, 1=Snow, 2=Mix, 3=Ice)
    const packedField = new Uint8Array(pixelCount);
    let anyPacked = false;
    for (let p = 0; p < pixelCount; p++) {
      let v = intensityField[p];
      let cls = classField[p];
      const mCls = maskClassField[p];
      if (mCls > 0) {
        if (v > 1) {
          cls = mCls;
        } else if (maskFloorField[p] > 1) {
          v = maskFloorField[p];
          cls = mCls;
        }
      }
      if (v > 1) {
        packedField[p] = (cls << PRECIP_CLASS_SHIFT) | Math.min(63, v);
        anyPacked = true;
      }
    }

    if (!anyPacked) {
      postEmpty(msg.id, !anyFailed);
      return;
    }

    bitmap = renderPackedFieldToBitmap(packedField, resPx, paletteId);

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
    (self as unknown as Worker).postMessage(
      out,
      collectTransferables(bitmap, packedField.buffer, telemetry.buffer),
    );
    bitmap = null;
  } catch {
    bitmap?.close();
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
