/**
 * Pure analytical RGB -> Echo Top height (kft) decoder for NOAA OpenGeo MRMS
 * Enhanced Echo Tops (`conus_neet_v18`, `alaska_neet_v18`, `hawaii_neet_v18`, `carib_neet_v18`).
 *
 * Verified directly against live NOAA GeoServer `radar_echo_tops` GetLegendGraphic & GetMap tiles:
 *  - 0..20 kft:  Gray -> Cyan   (128,128,128) -> (0,255,255)
 *  - 20..30 kft: Dark -> Bright Blue   (0,0,128) -> (0,0,255)
 *  - 30..40 kft: Dark -> Bright Green  (0,128,0) -> (0,255,0)
 *  - 40..50 kft: Olive -> Yellow       (128,128,0) -> (255,255,0)
 *  - 50..60 kft: Dark -> Bright Red    (128,0,0) -> (255,0,0)
 *  - 60..65 kft: Gray -> White         (192,192,192) -> (255,255,255)
 *  - 65..70 kft: Purple -> Magenta     (155,0,180) -> (220,0,255)
 *
 * Stored in an 8-bit heightfield where 0 = no 18 dBZ echo top, 1..255 maps linearly to 0..70 kft.
 */
export const ECHO_TOP_MAX_KFT = 70;
export const ECHO_TOP_MAX_M = ECHO_TOP_MAX_KFT * 304.8; // 21,336 m
export const KFT_TO_M = 304.8;
export const KFT_TO_KM = 0.3048;

function clamp01(v: number): number {
  return !Number.isFinite(v) || v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Decodes a single opaque NOAA `neet_v18` RGB pixel into measured 18 dBZ Echo Top altitude in kft.
 * Returns 0 for transparent/black/unrecognized pixels.
 */
export function decodeNoaaEchoTopKft(r: number, g: number, b: number, a: number): number {
  if (a < 28) return 0;
  if (r < 12 && g < 12 && b < 12) return 0;

  // 65..70 kft: Purple / Magenta (high R & B, low G)
  if (r >= 115 && b >= 115 && g <= 65) {
    const t = clamp01((b - 155) / 65);
    return 65 + t * 5;
  }

  // 60..65 kft: Bright Gray -> White
  if (r >= 182 && g >= 182 && b >= 182 && Math.abs(r - g) < 24 && Math.abs(g - b) < 24) {
    const lum = (r + g + b) / 3;
    const t = clamp01((lum - 190) / 65);
    return 60 + t * 5;
  }

  // 50..60 kft: Red (high R, low G & B)
  if (r >= 100 && g <= 55 && b <= 55) {
    const t = clamp01((r - 110) / 145);
    return 50 + t * 10;
  }

  // 40..50 kft: Olive -> Yellow (high R & G, low B)
  if (r >= 110 && g >= 110 && b <= 75 && Math.abs(r - g) < 40) {
    const avg = (r + g) * 0.5;
    const t = clamp01((avg - 126) / 129);
    return 40 + t * 10;
  }

  // 30..40 kft: Dark -> Bright Green (high G, lower R & B)
  if (g >= 110 && r <= 155 && b <= 75 && g > r + 20) {
    const t = clamp01((g - 126) / 129);
    return 30 + t * 10;
  }

  // 20..30 kft: Dark -> Bright Blue (high B, low R & G)
  if (b >= 110 && r <= 60 && g <= 60) {
    const t = clamp01((b - 126) / 129);
    return 20 + t * 10;
  }

  // 0..20 kft: Gray -> Teal -> Bright Cyan (G & B track together >= 120)
  if (g >= 120 && b >= 120 && r <= 165) {
    const gb = (g + b) * 0.5;
    const t = clamp01((gb - 126) / 129);
    const kft = t * 20;
    return kft >= 1.5 ? kft : 0;
  }

  return 0;
}

export function encodeEchoTopKftByte(kft: number): number {
  if (!Number.isFinite(kft) || kft <= 0.5) return 0;
  return Math.max(1, Math.min(255, Math.round((kft / ECHO_TOP_MAX_KFT) * 255)));
}

export function decodeEchoTopByteToKft(byteVal: number): number {
  if (!Number.isFinite(byteVal) || byteVal <= 0) return 0;
  return (Math.min(255, byteVal) / 255) * ECHO_TOP_MAX_KFT;
}

// Pass 0 constants: 3x3 outlier despiker (10 kft jump tolerance above 2nd-highest neighbor)
const SPIKE_TOL = 36; // ~10 kft in 0..255 (0..70 kft) byte space
const CREST_STEP = 18; // ~5 kft gentle local crest cap above neighborhood
const SOLO_KILL = 55; // ~15 kft isolated single-pixel clutter cutoff

function despikeEchoTopPixel(
  raw: Uint8Array,
  size: number,
  x: number,
  y: number,
  center: number,
): number {
  const yMin = y > 0 ? y - 1 : 0;
  const yMax = y < size - 1 ? y + 1 : size - 1;
  const xMin = x > 0 ? x - 1 : 0;
  const xMax = x < size - 1 ? x + 1 : size - 1;
  let max1 = 0;
  let max2 = 0;
  let activeCnt = 0;

  for (let ny = yMin; ny <= yMax; ny++) {
    const nRow = ny * size;
    for (let nx = xMin; nx <= xMax; nx++) {
      if (nx === x && ny === y) continue;
      const v = raw[nRow + nx];
      if (v > 0) {
        activeCnt++;
        if (v >= max1) {
          max2 = max1;
          max1 = v;
        } else if (v > max2) {
          max2 = v;
        }
      }
    }
  }

  if (activeCnt === 0) {
    return center > SOLO_KILL ? 0 : Math.min(center, 36);
  }
  if (activeCnt === 1) {
    return center > max1 + SPIKE_TOL ? Math.min(center, max1 + CREST_STEP) : center;
  }
  if (center > max2 + SPIKE_TOL) {
    return Math.min(center, max2 + CREST_STEP);
  }
  return center;
}

/**
 * Removes isolated 1-2 pixel NOAA MRMS radar clutter spikes (e.g. solitary 50-70 kft artifacts
 * embedded inside 10-14 kft winter snow) while 100% preserving real multi-pixel thunderstorm
 * overshooting tops, then applies two gentle 3x3 Gaussian smoothing passes in physical height
 * space so 3D storm domes look smoothly sculpted without jagged pyramid spikes.
 */
export function smoothEchoTopField(raw: Uint8Array, size: number): Uint8Array {
  if (!Number.isInteger(size) || size <= 0) return new Uint8Array(0);
  const pixelCount = size * size;
  if (raw.length < pixelCount) return new Uint8Array(pixelCount);
  const despiked = new Uint8Array(pixelCount);

  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      const center = raw[rowOff + x];
      if (center === 0) continue;
      despiked[rowOff + x] = despikeEchoTopPixel(raw, size, x, y, center);
    }
  }

  // Pass 1 & 2: Two gentle 3x3 active-cell Gaussian smoothing passes
  const pass1 = new Uint8Array(pixelCount);
  const out = new Uint8Array(pixelCount);

  const gaussianPass = (src: Uint8Array, dst: Uint8Array) => {
    for (let y = 0; y < size; y++) {
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < size - 1 ? y + 1 : size - 1;
      const rowOff = y * size;
      for (let x = 0; x < size; x++) {
        const center = src[rowOff + x];
        if (center === 0) continue;
        const x0 = x > 0 ? x - 1 : 0;
        const x1 = x < size - 1 ? x + 1 : size - 1;

        let sum = center * 4;
        let wSum = 4;
        const nUp = src[y0 * size + x];
        const nDn = src[y1 * size + x];
        const nLt = src[rowOff + x0];
        const nRt = src[rowOff + x1];
        if (nUp > 0) {
          sum += nUp * 2;
          wSum += 2;
        }
        if (nDn > 0) {
          sum += nDn * 2;
          wSum += 2;
        }
        if (nLt > 0) {
          sum += nLt * 2;
          wSum += 2;
        }
        if (nRt > 0) {
          sum += nRt * 2;
          wSum += 2;
        }

        const c00 = src[y0 * size + x0];
        const c10 = src[y0 * size + x1];
        const c01 = src[y1 * size + x0];
        const c11 = src[y1 * size + x1];
        if (c00 > 0) {
          sum += c00;
          wSum += 1;
        }
        if (c10 > 0) {
          sum += c10;
          wSum += 1;
        }
        if (c01 > 0) {
          sum += c01;
          wSum += 1;
        }
        if (c11 > 0) {
          sum += c11;
          wSum += 1;
        }

        dst[rowOff + x] = Math.round(sum / wSum);
      }
    }
  };

  gaussianPass(despiked, pass1);
  gaussianPass(pass1, out);
  return out;
}
