import {
  COVERAGE_MASK_DEFS,
  getCoverageMaskPaddedBounds,
  pointInFlatRing,
  type CoverageMaskId,
} from './coverageMasks';

const ORIGIN_SHIFT = 20037508.342789244;
const FEATHER_GRID = 64;

interface CompiledMercatorMask {
  featherKm: number;
  mercRing: Float64Array;
  paddedMercBox: [number, number, number, number];
}

const compiledMercCache = new Map<CoverageMaskId, CompiledMercatorMask>();

function lonToMercX(lon: number): number {
  return (lon * ORIGIN_SHIFT) / 180;
}

function latToMercY(lat: number): number {
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return (Math.log(Math.tan(Math.PI / 4 + rad / 2)) * ORIGIN_SHIFT) / Math.PI;
}

function compileMercatorMask(id: CoverageMaskId): CompiledMercatorMask {
  const cached = compiledMercCache.get(id);
  if (cached) return cached;

  const { ring, featherKm } = COVERAGE_MASK_DEFS[id];
  const mercRing = new Float64Array(ring.length);
  for (let i = 0; i < ring.length; i += 2) {
    mercRing[i] = lonToMercX(ring[i]);
    mercRing[i + 1] = latToMercY(ring[i + 1]);
  }

  const padded = getCoverageMaskPaddedBounds(id);
  const compiled: CompiledMercatorMask = {
    featherKm,
    mercRing,
    paddedMercBox: [
      lonToMercX(padded.west),
      latToMercY(padded.south),
      lonToMercX(padded.east),
      latToMercY(padded.north),
    ],
  };
  compiledMercCache.set(id, compiled);
  return compiled;
}

function distToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return wx * wx + wy * wy;
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) {
    const dx = px - bx;
    const dy = py - by;
    return dx * dx + dy * dy;
  }
  const t = c1 / c2;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

function distToMercRingSq(mx: number, my: number, mercRing: Float64Array): number {
  const count = mercRing.length >> 1;
  let minSq = Infinity;
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count;
    const dSq = distToSegmentSq(
      mx,
      my,
      mercRing[i * 2],
      mercRing[i * 2 + 1],
      mercRing[next * 2],
      mercRing[next * 2 + 1],
    );
    if (dSq < minSq) minSq = dSq;
  }
  return minSq;
}

function evalMaskWeightAt(
  mx: number,
  my: number,
  cosLat: number,
  activeMasks: readonly CompiledMercatorMask[],
): number {
  let w = 1;
  for (let i = 0; i < activeMasks.length; i++) {
    const m = activeMasks[i];
    const [bMinX, bMinY, bMaxX, bMaxY] = m.paddedMercBox;
    if (mx < bMinX || mx > bMaxX || my < bMinY || my > bMaxY) continue;
    if (pointInFlatRing(mx, my, m.mercRing)) return 0;
    const dKm = (Math.sqrt(distToMercRingSq(mx, my, m.mercRing)) * cosLat) / 1000;
    if (dKm < m.featherKm) {
      const t = dKm / m.featherKm;
      w *= t * t * (3 - 2 * t);
    }
  }
  return w;
}

function buildWeightGrid(
  bbox: [number, number, number, number],
  activeMasks: readonly CompiledMercatorMask[],
): { weights: Float32Array; minW: number; maxW: number } {
  const [minX, minY, maxX, maxY] = bbox;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const stride = FEATHER_GRID + 1;
  const weights = new Float32Array(stride * stride);
  let minW = 1;
  let maxW = 0;

  for (let gy = 0; gy <= FEATHER_GRID; gy++) {
    const my = maxY - (gy / FEATHER_GRID) * spanY;
    const latRad = 2 * Math.atan(Math.exp((my / ORIGIN_SHIFT) * Math.PI)) - Math.PI / 2;
    const cosLat = Math.max(0.08, Math.cos(latRad));
    const row = gy * stride;
    for (let gx = 0; gx <= FEATHER_GRID; gx++) {
      const mx = minX + (gx / FEATHER_GRID) * spanX;
      const w = evalMaskWeightAt(mx, my, cosLat, activeMasks);
      weights[row + gx] = w;
      if (w < minW) minW = w;
      if (w > maxW) maxW = w;
    }
  }
  return { weights, minW, maxW };
}

function applyWeightGridToPixels(
  pixels: Uint8ClampedArray,
  resPx: number,
  weights: Float32Array,
): void {
  const stride = FEATHER_GRID + 1;
  for (let py = 0; py < resPx; py++) {
    const v = ((py + 0.5) / resPx) * FEATHER_GRID;
    const r0 = Math.min(FEATHER_GRID - 1, Math.floor(v));
    const fy = v - r0;
    const row0 = r0 * stride;
    const row1 = row0 + stride;
    const pxRow = py * resPx;

    for (let px = 0; px < resPx; px++) {
      const u = ((px + 0.5) / resPx) * FEATHER_GRID;
      const c0 = Math.min(FEATHER_GRID - 1, Math.floor(u));
      const fx = u - c0;
      const wTop = weights[row0 + c0] + (weights[row0 + c0 + 1] - weights[row0 + c0]) * fx;
      const wBot = weights[row1 + c0] + (weights[row1 + c0 + 1] - weights[row1 + c0]) * fx;
      const w = wTop + (wBot - wTop) * fy;
      if (w >= 0.999) continue;
      const alphaIdx = (pxRow + px) * 4 + 3;
      pixels[alphaIdx] = w <= 0.001 ? 0 : Math.round(pixels[alphaIdx] * w);
    }
  }
}

/**
 * Applies smoothstep-feathered ground-radar exclusion polygons directly onto an RGBA
 * pixel buffer in Web Mercator space. Evaluates a corner-aligned 65x65 weight grid so
 * adjacent tiles share identical weights along every seam.
 */
export function applyCoverageExclusionMasks(
  pixels: Uint8ClampedArray,
  resPx: number,
  bbox: [number, number, number, number],
  maskIds: readonly CoverageMaskId[],
): void {
  if (
    !Number.isInteger(resPx) ||
    resPx <= 0 ||
    pixels.length < resPx * resPx * 4 ||
    maskIds.length === 0
  ) {
    return;
  }

  const [minX, minY, maxX, maxY] = bbox;
  const activeMasks: CompiledMercatorMask[] = [];
  for (let i = 0; i < maskIds.length; i++) {
    const m = compileMercatorMask(maskIds[i]);
    const [bMinX, bMinY, bMaxX, bMaxY] = m.paddedMercBox;
    if (minX < bMaxX && maxX > bMinX && minY < bMaxY && maxY > bMinY) {
      activeMasks.push(m);
    }
  }
  if (activeMasks.length === 0) return;

  const { weights, minW, maxW } = buildWeightGrid(bbox, activeMasks);
  if (minW >= 0.999) return;
  if (maxW <= 0.001) {
    const count = resPx * resPx;
    for (let p = 0; p < count; p++) {
      pixels[p * 4 + 3] = 0;
    }
    return;
  }
  applyWeightGridToPixels(pixels, resPx, weights);
}
