/**
 * Fast client-side multi-block Optical Flow estimator & advection engine.
 *
 * Powers two features with 0 extra API calls:
 * 1. Global +15m / +30m / +45m Optical-Flow Nowcast extrapolation directly from live radar scans.
 * 2. 60 FPS GPU "Liquid Loop" motion-vector morphing between adjacent radar timestamps.
 */

export const FLOW_DIM = 8;
/** Maximum UV displacement represented in the 8-bit GPU flow texture (~14% of tile width) */
export const MAX_FLOW_UV = 0.14;

export interface OpticalFlowField {
  dim: number;
  /** Displacement from prev -> curr in normalized tile UV space [-MAX_FLOW_UV, +MAX_FLOW_UV] */
  du: Float32Array;
  dv: Float32Array;
  hasMotion: boolean;
}

const WORK_DIM = 64;

function downsampleIntensity(packed: Uint8Array, resPx: number): Uint8Array {
  const out = new Uint8Array(WORK_DIM * WORK_DIM);
  const step = resPx / WORK_DIM;
  for (let y = 0; y < WORK_DIM; y++) {
    const sy0 = Math.floor(y * step);
    const sy1 = Math.min(resPx, Math.max(sy0 + 1, Math.floor((y + 1) * step)));
    for (let x = 0; x < WORK_DIM; x++) {
      const sx0 = Math.floor(x * step);
      const sx1 = Math.min(resPx, Math.max(sx0 + 1, Math.floor((x + 1) * step)));
      let sum = 0;
      let cnt = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const row = sy * resPx;
        for (let sx = sx0; sx < sx1; sx++) {
          sum += packed[row + sx] & 127;
          cnt++;
        }
      }
      out[y * WORK_DIM + x] = cnt > 0 ? Math.round(sum / cnt) : 0;
    }
  }
  return out;
}

/**
 * Estimates a smooth 8×8 2D optical flow vector field from `prevField` to `currField`
 * in ~1.5–2.5 ms using coarse global translation + refined per-block SAD + box smoothing.
 */
export function estimateOpticalFlow(
  prevField: Uint8Array,
  currField: Uint8Array,
  resPx: number,
): OpticalFlowField {
  const du = new Float32Array(FLOW_DIM * FLOW_DIM);
  const dv = new Float32Array(FLOW_DIM * FLOW_DIM);

  const a = downsampleIntensity(prevField, resPx);
  const b = downsampleIntensity(currField, resPx);

  // Quick energy check — skip empty/near-empty tiles
  let activeCount = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] > 8) activeCount++;
  }
  if (activeCount < 8) {
    return { dim: FLOW_DIM, du, dv, hasMotion: false };
  }

  // 1. Global dominant storm motion over [-6..+6] pixels in 64x64 space (~±24px at 256px)
  const MAX_GLOBAL = 6;
  let bestGdx = 0;
  let bestGdy = 0;
  let bestGlobalScore = Infinity;

  for (let dy = -MAX_GLOBAL; dy <= MAX_GLOBAL; dy++) {
    for (let dx = -MAX_GLOBAL; dx <= MAX_GLOBAL; dx++) {
      let sad = 0;
      let samples = 0;
      // Stride 2 for ultra-fast global lock
      for (let y = MAX_GLOBAL; y < WORK_DIM - MAX_GLOBAL; y += 2) {
        const rowA = y * WORK_DIM;
        const rowB = (y + dy) * WORK_DIM;
        for (let x = MAX_GLOBAL; x < WORK_DIM - MAX_GLOBAL; x += 2) {
          const va = a[rowA + x];
          const vb = b[rowB + x + dx];
          if (va < 5 && vb < 5) continue;
          sad += Math.abs(va - vb);
          samples++;
        }
      }
      if (samples < 6) continue;
      // Tiny zero-motion preference avoids jitter on static clutter
      const penalty = (dx * dx + dy * dy) * 0.22;
      const score = sad / samples + penalty;
      if (score < bestGlobalScore) {
        bestGlobalScore = score;
        bestGdx = dx;
        bestGdy = dy;
      }
    }
  }

  // 2. Local 8x8 block refinement around global motion vector (captures frontal shear & rotation!)
  const cellSize = WORK_DIM / FLOW_DIM; // 8px
  const LOCAL_R = 2;
  const rawDx = new Float32Array(FLOW_DIM * FLOW_DIM);
  const rawDy = new Float32Array(FLOW_DIM * FLOW_DIM);

  for (let cy = 0; cy < FLOW_DIM; cy++) {
    const y0 = cy * cellSize;
    for (let cx = 0; cx < FLOW_DIM; cx++) {
      const x0 = cx * cellSize;
      const cIdx = cy * FLOW_DIM + cx;

      // Measure local cell signal energy
      let cellEnergy = 0;
      for (let ly = 0; ly < cellSize; ly++) {
        const rOff = (y0 + ly) * WORK_DIM + x0;
        for (let lx = 0; lx < cellSize; lx++) {
          if (a[rOff + lx] > 8 || b[rOff + lx] > 8) cellEnergy++;
        }
      }

      if (cellEnergy < 5) {
        rawDx[cIdx] = bestGdx;
        rawDy[cIdx] = bestGdy;
        continue;
      }

      let bestLdx = bestGdx;
      let bestLdy = bestGdy;
      let bestLocal = Infinity;

      for (let oy = -LOCAL_R; oy <= LOCAL_R; oy++) {
        const dy = bestGdy + oy;
        for (let ox = -LOCAL_R; ox <= LOCAL_R; ox++) {
          const dx = bestGdx + ox;
          let sad = 0;
          let cnt = 0;
          for (let ly = 0; ly < cellSize; ly++) {
            const ay = y0 + ly;
            const by = ay + dy;
            if (by < 0 || by >= WORK_DIM) continue;
            const rowA = ay * WORK_DIM;
            const rowB = by * WORK_DIM;
            for (let lx = 0; lx < cellSize; lx++) {
              const ax = x0 + lx;
              const bx = ax + dx;
              if (bx < 0 || bx >= WORK_DIM) continue;
              sad += Math.abs(a[rowA + ax] - b[rowB + bx]);
              cnt++;
            }
          }
          if (cnt < 12) continue;
          const reg = (ox * ox + oy * oy) * 0.65;
          const score = sad / cnt + reg;
          if (score < bestLocal) {
            bestLocal = score;
            bestLdx = dx;
            bestLdy = dy;
          }
        }
      }

      rawDx[cIdx] = bestLdx;
      rawDy[cIdx] = bestLdy;
    }
  }

  // 3. Two passes of 3x3 spatial smoothing for coherent fluid advection without block seams
  let srcX = rawDx;
  let srcY = rawDy;
  let dstX = new Float32Array(FLOW_DIM * FLOW_DIM);
  let dstY = new Float32Array(FLOW_DIM * FLOW_DIM);

  for (let pass = 0; pass < 2; pass++) {
    for (let cy = 0; cy < FLOW_DIM; cy++) {
      for (let cx = 0; cx < FLOW_DIM; cx++) {
        let sx = 0;
        let sy = 0;
        let w = 0;
        for (let oy = -1; oy <= 1; oy++) {
          const ny = Math.max(0, Math.min(FLOW_DIM - 1, cy + oy));
          for (let ox = -1; ox <= 1; ox++) {
            const nx = Math.max(0, Math.min(FLOW_DIM - 1, cx + ox));
            const k = ox === 0 && oy === 0 ? 4 : ox === 0 || oy === 0 ? 2 : 1;
            const idx = ny * FLOW_DIM + nx;
            sx += srcX[idx] * k;
            sy += srcY[idx] * k;
            w += k;
          }
        }
        const outIdx = cy * FLOW_DIM + cx;
        dstX[outIdx] = sx / w;
        dstY[outIdx] = sy / w;
      }
    }
    const tmpX = srcX; srcX = dstX; dstX = tmpX;
    const tmpY = srcY; srcY = dstY; dstY = tmpY;
  }

  let maxMag = 0;
  for (let i = 0; i < FLOW_DIM * FLOW_DIM; i++) {
    const uVal = Math.max(-MAX_FLOW_UV, Math.min(MAX_FLOW_UV, srcX[i] / WORK_DIM));
    const vVal = Math.max(-MAX_FLOW_UV, Math.min(MAX_FLOW_UV, srcY[i] / WORK_DIM));
    du[i] = uVal;
    dv[i] = vVal;
    const mag = Math.hypot(uVal, vVal);
    if (mag > maxMag) maxMag = mag;
  }

  return {
    dim: FLOW_DIM,
    du,
    dv,
    hasMotion: maxMag > 0.002,
  };
}

/**
 * Backward-advects `currField` forward in time along `flow * scale` with bilinear sampling
 * and mild lead-time confidence tapering to generate an instant client-side radar nowcast.
 */
export function advectNowcastField(
  currField: Uint8Array,
  resPx: number,
  flow: OpticalFlowField,
  scale: number,
  confidenceDecay = 0.94,
): Uint8Array {
  const out = new Uint8Array(resPx * resPx);
  const dim = flow.dim;
  const maxCoord = resPx - 1;

  for (let y = 0; y < resPx; y++) {
    const fv = (y / maxCoord) * (dim - 1);
    const r0 = Math.min(dim - 2, Math.floor(fv));
    const ty = fv - r0;
    const rowOut = y * resPx;

    for (let x = 0; x < resPx; x++) {
      const fu = (x / maxCoord) * (dim - 1);
      const c0 = Math.min(dim - 2, Math.floor(fu));
      const tx = fu - c0;

      const i00 = r0 * dim + c0;
      const i10 = i00 + 1;
      const i01 = i00 + dim;
      const i11 = i01 + 1;

      const du0 = flow.du[i00] + (flow.du[i10] - flow.du[i00]) * tx;
      const du1 = flow.du[i01] + (flow.du[i11] - flow.du[i01]) * tx;
      const dv0 = flow.dv[i00] + (flow.dv[i10] - flow.dv[i00]) * tx;
      const dv1 = flow.dv[i01] + (flow.dv[i11] - flow.dv[i01]) * tx;

      const shiftX = (du0 + (du1 - du0) * ty) * resPx * scale;
      const shiftY = (dv0 + (dv1 - dv0) * ty) * resPx * scale;

      const sx = x - shiftX;
      const sy = y - shiftY;
      if (sx < 0 || sx >= maxCoord || sy < 0 || sy >= maxCoord) continue;

      const ix = Math.floor(sx);
      const iy = Math.floor(sy);
      const fx = sx - ix;
      const fy = sy - iy;

      const p00 = currField[iy * resPx + ix];
      const p10 = currField[iy * resPx + ix + 1];
      const p01 = currField[(iy + 1) * resPx + ix];
      const p11 = currField[(iy + 1) * resPx + ix + 1];

      const v00 = p00 & 127;
      const v10 = p10 & 127;
      const v01 = p01 & 127;
      const v11 = p11 & 127;

      const vTop = v00 + (v10 - v00) * fx;
      const vBot = v01 + (v11 - v01) * fx;
      const val = Math.round((vTop + (vBot - vTop) * fy) * confidenceDecay);
      if (val <= 2) continue;

      // Preserve snow bit if nearest dominant source pixel is snow
      const snowVotes =
        ((p00 & 128) ? 1 : 0) +
        ((p10 & 128) ? 1 : 0) +
        ((p01 & 128) ? 1 : 0) +
        ((p11 & 128) ? 1 : 0);
      out[rowOut + x] = (snowVotes >= 2 ? 128 : 0) | Math.min(127, val);
    }
  }

  return out;
}

/**
 * Encodes an 8×8 OpticalFlowField into an 8×8 RGBA Uint8Array texture for GPU advection shaders.
 * R = du mapped [-MAX_FLOW_UV, +MAX_FLOW_UV] -> [0, 255] (128 = 0)
 * G = dv mapped [-MAX_FLOW_UV, +MAX_FLOW_UV] -> [0, 255] (128 = 0)
 */
export function encodeFlowToRgba(flow: OpticalFlowField): Uint8Array {
  const n = flow.dim * flow.dim;
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const r = Math.max(0, Math.min(255, Math.round(128 + (flow.du[i] / MAX_FLOW_UV) * 127)));
    const g = Math.max(0, Math.min(255, Math.round(128 + (flow.dv[i] / MAX_FLOW_UV) * 127)));
    const o = i * 4;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = 0;
    rgba[o + 3] = 255;
  }
  return rgba;
}
