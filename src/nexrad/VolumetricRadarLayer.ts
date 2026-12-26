import * as maplibregl from 'maplibre-gl';
import { buildLut, getMomentColorSpec } from '../data/palettes';
import {
  resetCustomLayerGlState,
  safeLinkProgram,
  withSavedSetupGlState,
} from '../map/projectionUniforms';
import { collectSweepsForCrossSection } from './crossSection';
import { readSliceGate } from './level2Parser';
import { computeBeamHeightM } from './polarMath';
import type {
  Level2Volume,
  PaletteId,
  SingleSiteProduct,
  StormMotionVector,
} from '../types/radar';

const GLOBE_RADIUS_M = 6371008.8;
const EARTH_CIRCUMFERENCE_M = 40075016.686;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const KT_TO_MS = 0.514444;
const HALF_BEAM_TAN = Math.tan(0.55 * DEG2RAD);

/** Voxel volume dimensions (192x192x48 = 1.69 MB R8 3D texture, hardware trilinear filtered) */
const VOL_NX = 192;
const VOL_NY = 192;
const VOL_NZ = 48;
const VOL_HALF_SPAN_M = 210_000; // +-210 km around the radar dome
const VOL_MAX_ALT_M = 18_500; // 0..18.5 km MSL (~60.7 kft)
const MAX_CACHED_VOLUMES = 8; // <= 13.5 MB VRAM across an entire 8-scan animated 3D storm loop

// 12 triangles (36 verts) of box [-1,1] x [-1,1] x [0,1].
// In our left-handed (East, South, Up) local box basis, culling BACK (`gl.cullFace(gl.BACK)`)
// rasterizes only the far interior faces so rays march cleanly even when flying inside the storm!
const BOX_VERTS = new Float32Array([
  // Top face (z = 1)
  -1, -1, 1,  1, -1, 1,  1,  1, 1,
  -1, -1, 1,  1,  1, 1, -1,  1, 1,
  // Bottom face (z = 0)
  -1, -1, 0,  1,  1, 0,  1, -1, 0,
  -1, -1, 0, -1,  1, 0,  1,  1, 0,
  // East face (x = 1)
   1, -1, 0,  1,  1, 0,  1,  1, 1,
   1, -1, 0,  1,  1, 1,  1, -1, 1,
  // West face (x = -1)
  -1, -1, 0, -1,  1, 1, -1,  1, 0,
  -1, -1, 0, -1, -1, 1, -1,  1, 1,
  // South face (y = 1)
  -1,  1, 0,  1,  1, 1,  1,  1, 0,
  -1,  1, 0, -1,  1, 1,  1,  1, 1,
  // North face (y = -1)
  -1, -1, 0,  1, -1, 0,  1, -1, 1,
  -1, -1, 0,  1, -1, 1, -1, -1, 1,
]);

const VERTEX_SHADER_300 = `#version 300 es
precision highp float;

in vec3 a_boxPos;
uniform mat4 u_boxToClip;

void main() {
  gl_Position = u_boxToClip * vec4(a_boxPos, 1.0);
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision highp float;
precision highp sampler3D;

out vec4 fragColor;

uniform mat4 u_clipToBox;
uniform vec2 u_viewport;
uniform sampler3D u_volTexA;
uniform sampler3D u_volTexB;
uniform sampler2D u_lutTex;
uniform float u_mix;
uniform float u_cutoffNorm;   // [0..1] dBZ / magnitude cutoff to strip haze and expose cores
uniform float u_density;      // [0.4..1.4] cloud optical density
uniform float u_opacity;      // master layer opacity
uniform float u_momentMode;   // 0 = REF (positive scale), 1 = VEL/SRV (diverging around 0.5), 2 = dual-pol
uniform vec2 u_srv;           // (stormSpeedNorm, motionToRad) for live 60 FPS 3D SRV
uniform float u_steps;        // raymarch steps (68 desktop / 48 mobile)

const float PI = 3.14159265358979323846;

// Interleaved gradient noise eliminates volumetric slice banding with zero visible grain
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

vec2 intersectBox(vec3 ro, vec3 rd, vec3 bMin, vec3 bMax) {
  vec3 invDir = 1.0 / (rd + vec3(1e-8));
  vec3 t0 = (bMin - ro) * invDir;
  vec3 t1 = (bMax - ro) * invDir;
  vec3 tSmall = min(t0, t1);
  vec3 tBig = max(t0, t1);
  float tNear = max(max(tSmall.x, tSmall.y), tSmall.z);
  float tFar = min(min(tBig.x, tBig.y), tBig.z);
  return vec2(tNear, tFar);
}

float sampleRawVolume(vec3 uvw) {
  float a = texture(u_volTexA, uvw).r;
  if (u_mix <= 0.001) return a;
  float b = texture(u_volTexB, uvw).r;
  if (u_mix >= 0.999) return b;
  float t = smoothstep(0.14, 0.86, u_mix);
  if (a < 0.003) return b * t;
  if (b < 0.003) return a * (1.0 - t);
  return mix(a, b, t);
}

void main() {
  vec2 ndc = (gl_FragCoord.xy / max(u_viewport, vec2(1.0))) * 2.0 - 1.0;

  vec4 pNear = u_clipToBox * vec4(ndc, -1.0, 1.0);
  vec4 pFar  = u_clipToBox * vec4(ndc,  1.0, 1.0);
  if (abs(pNear.w) < 1e-7 || abs(pFar.w) < 1e-7) discard;

  vec3 ro = pNear.xyz / pNear.w;
  vec3 rayVec = (pFar.xyz / pFar.w) - ro;
  float rayLen = length(rayVec);
  if (rayLen < 1e-6) discard;
  vec3 rd = rayVec / rayLen;

  vec2 hit = intersectBox(ro, rd, vec3(-1.0, -1.0, 0.0), vec3(1.0, 1.0, 1.0));
  float tStart = max(hit.x, 0.0);
  float tEnd = hit.y;
  if (tEnd <= tStart) discard;

  int numSteps = int(u_steps);
  float span = tEnd - tStart;
  float dt = span / float(numSteps);
  float jitter = ign(gl_FragCoord.xy);
  float t = tStart + dt * jitter;

  // Upper-NW directional sun vector in local (East, South, Up) box coordinates
  vec3 sunStep = normalize(vec3(-0.32, -0.34, 0.88)) * vec3(0.026, 0.026, 0.065);

  vec3 accumRgb = vec3(0.0);
  float accumAlpha = 0.0;

  for (int i = 0; i < 76; i++) {
    if (i >= numSteps || accumAlpha > 0.955) break;

    vec3 p = ro + rd * t;
    t += dt;

    // Circular radar dome boundary (eliminates square bounding-box corners)
    float r2 = dot(p.xy, p.xy);
    if (r2 > 0.995 || p.z < 0.0 || p.z > 1.0) continue;

    vec3 uvw = vec3(p.x * 0.5 + 0.5, p.y * 0.5 + 0.5, p.z);
    float rawVal = sampleRawVolume(uvw);
    if (rawVal < 0.004) continue;

    float lutX = clamp((rawVal - (1.0 / 255.0)) / (254.0 / 255.0), 0.0, 1.0);

    // Live GPU Storm-Relative Velocity subtraction in 3D space
    if (u_srv.x > 0.0001) {
      float az = atan(p.x, -p.y);
      if (az < 0.0) az += 2.0 * PI;
      lutX = clamp(lutX - u_srv.x * cos(az - u_srv.y), 0.0, 1.0);
    }

    // Core isolation & optical density transfer function (rich volumetric body, never wispy ghost mist)
    float densityWeight = 1.0;
    if (u_momentMode < 0.5) {
      // REF: smoothly peel away light rain below cutoff slider & keep moderate-to-intense cells substantial
      float keep = smoothstep(u_cutoffNorm - 0.04, u_cutoffNorm + 0.045, lutX);
      if (keep < 0.01) continue;
      densityWeight = keep * mix(0.95, 3.85, pow(lutX, 1.08));
    } else if (u_momentMode < 1.5) {
      // VEL / SRV: reveal strongest inbound/outbound rotation columns away from 0 kt
      float mag = abs(lutX - 0.5) * 2.0;
      float velFloor = max(0.06, u_cutoffNorm * 0.65);
      float keep = smoothstep(velFloor - 0.04, velFloor + 0.08, mag);
      if (keep < 0.01) continue;
      densityWeight = keep * mix(0.85, 2.8, mag);
    } else {
      // Dual-pol (CC / ZDR / SW / PHI)
      float keep = smoothstep(u_cutoffNorm * 0.6 - 0.04, u_cutoffNorm * 0.6 + 0.06, lutX);
      if (keep < 0.01) continue;
      densityWeight = keep * 1.75;
    }

    vec4 lutCol = texture(u_lutTex, vec2(lutX, 0.5));
    if (lutCol.a < 0.02) continue;

    // Vivid chroma preservation + crisp sunlit 3D cloud lighting (keeps lower storm bases legible)
    float luma = dot(lutCol.rgb, vec3(0.299, 0.587, 0.114));
    vec3 vividCol = clamp(mix(vec3(luma), lutCol.rgb, 1.18), 0.0, 1.0);
    float sunSample = sampleRawVolume(clamp(uvw + sunStep, vec3(0.0), vec3(1.0)));
    float occlusion = clamp((sunSample - rawVal * 0.52) * 2.0, 0.0, 1.0);
    float altShade = mix(0.80, 1.28, smoothstep(0.04, 0.58, p.z));
    float light = altShade * mix(1.16, 0.66, occlusion);

    // Edge feather near outer 210 km perimeter so clouds never slice abruptly at the rim
    float rimFade = 1.0 - smoothstep(0.84, 0.995, r2);
    vec3 shadedRgb = clamp(vividCol * light, 0.0, 1.0);

    // Subtle internal emissive boost for severe convective cores (> ~42 dBZ)
    if (u_momentMode < 0.5 && lutX > 0.54) {
      float coreGlow = smoothstep(0.54, 0.84, lutX);
      shadedRgb = clamp(mix(shadedRgb, vividCol * 1.32 + vec3(0.14, 0.08, 0.16), coreGlow * 0.62), 0.0, 1.0);
    }

    // Physical extinction along ray segment length in normalized box units
    float sigma = densityWeight * pow(lutCol.a, 0.72) * u_density * rimFade * 17.5;
    float stepAlpha = 1.0 - exp(-sigma * dt);

    accumRgb += (1.0 - accumAlpha) * shadedRgb * stepAlpha;
    accumAlpha += (1.0 - accumAlpha) * stepAlpha;
  }

  accumAlpha *= u_opacity;
  accumRgb *= u_opacity;
  if (accumAlpha < 0.012) discard;

  fragColor = vec4(accumRgb, accumAlpha);
}
`;

export interface VolumetricLoopInput {
  stationId: string;
  stationLat: number;
  stationLon: number;
  stationElevationM: number;
  moment: SingleSiteProduct;
  stormMotion?: StormMotionVector;
  volumeA: Level2Volume;
  volumeB?: Level2Volume | null;
  mix: number;
  palette: PaletteId;
  opacity: number;
  /** Minimum reflectivity cutoff in dBZ [5..45] (also scales velocity magnitude filter) */
  cutoffDbz: number;
  /** Vertical altitude exaggeration [1.0..4.0] */
  verticalExaggeration: number;
  /** Cloud optical density multiplier [0.4..1.4] */
  density: number;
}

interface CachedVolumeTex {
  tex: WebGLTexture;
}

// Column-major 4x4 matrix multiply (Float64 for full precision at high zoom)
function mat4Mul64(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4];
    const b1 = b[c * 4 + 1];
    const b2 = b[c * 4 + 2];
    const b3 = b[c * 4 + 3];
    out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

// Column-major 4x4 matrix inversion in Float64 (returns null if singular)
function mat4Invert64(m: ArrayLike<number>): Float64Array | null {
  const m00 = m[0], m01 = m[1], m02 = m[2], m03 = m[3];
  const m10 = m[4], m11 = m[5], m12 = m[6], m13 = m[7];
  const m20 = m[8], m21 = m[9], m22 = m[10], m23 = m[11];
  const m30 = m[12], m31 = m[13], m32 = m[14], m33 = m[15];

  const b00 = m00 * m11 - m01 * m10;
  const b01 = m00 * m12 - m02 * m10;
  const b02 = m00 * m13 - m03 * m10;
  const b03 = m01 * m12 - m02 * m11;
  const b04 = m01 * m13 - m03 * m11;
  const b05 = m02 * m13 - m03 * m12;
  const b06 = m20 * m31 - m21 * m30;
  const b07 = m20 * m32 - m22 * m30;
  const b08 = m20 * m33 - m23 * m30;
  const b09 = m21 * m32 - m22 * m31;
  const b10 = m21 * m33 - m23 * m31;
  const b11 = m22 * m33 - m23 * m32;

  const det =
    b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-24) return null;

  const invDet = 1 / det;
  const out = new Float64Array(16);
  out[0] = (m11 * b11 - m12 * b10 + m13 * b09) * invDet;
  out[1] = (m02 * b10 - m01 * b11 - m03 * b09) * invDet;
  out[2] = (m31 * b05 - m32 * b04 + m33 * b03) * invDet;
  out[3] = (m22 * b04 - m21 * b05 - m23 * b03) * invDet;
  out[4] = (m12 * b08 - m10 * b11 - m13 * b07) * invDet;
  out[5] = (m00 * b11 - m02 * b08 + m03 * b07) * invDet;
  out[6] = (m32 * b02 - m30 * b05 - m33 * b01) * invDet;
  out[7] = (m20 * b05 - m22 * b02 + m23 * b01) * invDet;
  out[8] = (m10 * b10 - m11 * b08 + m13 * b06) * invDet;
  out[9] = (m01 * b08 - m00 * b10 - m03 * b06) * invDet;
  out[10] = (m30 * b04 - m31 * b02 + m33 * b00) * invDet;
  out[11] = (m21 * b02 - m20 * b04 - m23 * b00) * invDet;
  out[12] = (m11 * b07 - m10 * b09 - m12 * b06) * invDet;
  out[13] = (m00 * b09 - m01 * b07 + m02 * b06) * invDet;
  out[14] = (m31 * b01 - m30 * b03 - m32 * b00) * invDet;
  out[15] = (m20 * b03 - m21 * b01 + m22 * b00) * invDet;
  return out;
}

function angularDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Packs all decoded elevation sweeps (0.5°–19.5°) of a NEXRAD Level II volume into a compact
 * 192x192x48 R8 3D voxel buffer using the exact 4/3 Earth-radius beam-refraction geometry
 * and sharp overhang/vault preservation (runs in ~10–15 ms on CPU with O(1) azimuth LUTs).
 */
function buildVoxelGrid(
  volume: Level2Volume,
  stationElevationM: number,
  moment: SingleSiteProduct,
  palette: PaletteId,
): Uint8Array | null {
  const texMoment: SingleSiteProduct = moment === 'SRV' ? 'VEL' : moment;
  const sweeps = collectSweepsForCrossSection(volume, texMoment).filter(
    (s) =>
      s.slice.gateCount > 0 &&
      s.slice.gateSizeM > 0 &&
      s.tilt.radialCount > 0 &&
      s.tilt.azimuths.length > 0,
  );
  if (sweeps.length === 0) return null;

  const spec = getMomentColorSpec(texMoment, palette);
  const span = spec.maxVal - spec.minVal || 1;
  const sCount = sweeps.length;

  // Precompute 720-bin (0.5°) azimuth-to-radial tables so the voxel fill has ZERO binary searches!
  const AZ_BINS = 720;
  const binTables: Int32Array[] = new Array(sCount);
  const maxRanges: number[] = new Array(sCount);
  let overallMaxRangeM = 0;

  for (let k = 0; k < sCount; k++) {
    const { tilt, slice } = sweeps[k];
    maxRanges[k] = slice.firstGateM + slice.gateCount * slice.gateSizeM;
    if (maxRanges[k] > overallMaxRangeM) overallMaxRangeM = maxRanges[k];

    const table = new Int32Array(AZ_BINS);
    const az = tilt.azimuths;
    const rCount = Math.min(tilt.radialCount, az.length);
    let rPtr = 0;
    for (let bin = 0; bin < AZ_BINS; bin++) {
      const targetAz = (bin + 0.5) * (360 / AZ_BINS);
      while (rPtr + 1 < rCount && az[rPtr + 1] < targetAz) rPtr++;
      const nextPtr = (rPtr + 1) % rCount;
      table[bin] =
        angularDist(az[nextPtr], targetAz) < angularDist(az[rPtr], targetAz)
          ? nextPtr
          : rPtr;
    }
    binTables[k] = table;
  }

  const voxels = new Uint8Array(VOL_NX * VOL_NY * VOL_NZ);
  const colHeights = new Float32Array(sCount);
  const colVals = new Float32Array(sCount);
  const maxSampleRange = Math.min(VOL_HALF_SPAN_M, overallMaxRangeM);
  const maxSampleRange2 = maxSampleRange * maxSampleRange;
  const strideZ = VOL_NX * VOL_NY;

  for (let iy = 0; iy < VOL_NY; iy++) {
    const southM = (((iy + 0.5) / VOL_NY) * 2 - 1) * VOL_HALF_SPAN_M;
    const rowOff = iy * VOL_NX;

    for (let ix = 0; ix < VOL_NX; ix++) {
      const eastM = (((ix + 0.5) / VOL_NX) * 2 - 1) * VOL_HALF_SPAN_M;
      const r2 = eastM * eastM + southM * southM;
      if (r2 > maxSampleRange2 || r2 < 250_000) continue;

      const rangeM = Math.sqrt(r2);
      const azDeg = ((Math.atan2(eastM, -southM) * RAD2DEG) % 360 + 360) % 360;
      const azBin = Math.min(AZ_BINS - 1, Math.floor(azDeg * 2));
      const halfBeamM = Math.max(320, rangeM * HALF_BEAM_TAN);

      let anyValid = false;
      for (let k = 0; k < sCount; k++) {
        const sw = sweeps[k];
        colHeights[k] = computeBeamHeightM(rangeM, sw.elevationDeg, stationElevationM);
        const slice = sw.slice;
        const gateIdx = Math.floor((rangeM - slice.firstGateM) / slice.gateSizeM);
        if (gateIdx < 0 || gateIdx >= slice.gateCount) {
          colVals[k] = Number.NaN;
          continue;
        }
        const radial = binTables[k][azBin];
        let v = readSliceGate(slice, radial * slice.gateCount + gateIdx);
        if (!Number.isNaN(v) && texMoment === 'REF' && v < 4) {
          v = Number.NaN;
        }
        colVals[k] = v;
        if (!Number.isNaN(v)) anyValid = true;
      }

      if (!anyValid) continue;

      const lastIdx = sCount - 1;
      const colOffset = rowOff + ix;
      let k = 0;

      for (let iz = 0; iz < VOL_NZ; iz++) {
        const altM = ((iz + 0.5) / VOL_NZ) * VOL_MAX_ALT_M;
        let val = Number.NaN;

        if (altM < colHeights[0]) {
          // Extend lowest beam gracefully toward ground when close to the radar dome
          if (colHeights[0] - altM <= Math.max(halfBeamM * 1.5, 850) && !Number.isNaN(colVals[0])) {
            val = colVals[0];
          }
        } else if (altM > colHeights[lastIdx]) {
          if (altM - colHeights[lastIdx] <= halfBeamM * 1.2 && !Number.isNaN(colVals[lastIdx])) {
            val = colVals[lastIdx];
          }
        } else {
          while (k + 1 < sCount && colHeights[k + 1] < altM) k++;
          const kNext = Math.min(lastIdx, k + 1);
          const h0 = colHeights[k];
          const h1 = colHeights[kNext];
          const v0 = colVals[k];
          const v1 = colVals[kNext];
          const v0Ok = !Number.isNaN(v0);
          const v1Ok = !Number.isNaN(v1);

          if (v0Ok && v1Ok) {
            const gap = Math.max(1, h1 - h0);
            const w = Math.max(0, Math.min(1, (altM - h0) / gap));
            val = v0 + (v1 - v0) * w;
          } else if (v0Ok) {
            const gap = Math.max(1, h1 - h0);
            if (altM - h0 <= Math.min(gap * 0.48, halfBeamM * 1.45)) {
              val = v0;
            }
          } else if (v1Ok) {
            const gap = Math.max(1, h1 - h0);
            if (h1 - altM <= Math.min(gap * 0.48, halfBeamM * 1.45)) {
              val = v1;
            }
          }
        }

        if (!Number.isNaN(val)) {
          const norm = Math.max(0, Math.min(1, (val - spec.minVal) / span));
          voxels[iz * strideZ + colOffset] = 1 + Math.round(norm * 254);
        }
      }
    }
  }

  return voxels;
}

/**
 * Custom MapLibre v6 WebGL2 3D Volumetric Weather Radar Layer (`renderingMode: '3d'`).
 *
 * Packs all 15–18 decoded NEXRAD Level II elevation tilts already in browser RAM into a
 * hardware-trilinear WebGL2 `TEXTURE_3D` and raymarches real translucent 3D storm clouds,
 * overhanging vaults, and rotation columns directly over 3D terrain & Globe with zero
 * extra network fetches.
 */
export class VolumetricRadarLayer implements maplibregl.CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  constructor(id = 'baric-volumetric-l2') {
    this.id = id;
  }

  private map: maplibregl.Map | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private boxVao: WebGLVertexArrayObject | null = null;
  private boxBuf: WebGLBuffer | null = null;
  private lutTex: WebGLTexture | null = null;
  private volCache = new Map<string, CachedVolumeTex>();
  private cachedStationId: string | null = null;
  private cachedLutKey = '';

  private aBoxPos = -1;
  private uBoxToClip: WebGLUniformLocation | null = null;
  private uClipToBox: WebGLUniformLocation | null = null;
  private uViewport: WebGLUniformLocation | null = null;
  private uVolTexA: WebGLUniformLocation | null = null;
  private uVolTexB: WebGLUniformLocation | null = null;
  private uLutTex: WebGLUniformLocation | null = null;
  private uMix: WebGLUniformLocation | null = null;
  private uCutoffNorm: WebGLUniformLocation | null = null;
  private uDensity: WebGLUniformLocation | null = null;
  private uOpacity: WebGLUniformLocation | null = null;
  private uMomentMode: WebGLUniformLocation | null = null;
  private uSrv: WebGLUniformLocation | null = null;
  private uSteps: WebGLUniformLocation | null = null;

  private boxToClipF32 = new Float32Array(16);
  private clipToBoxF32 = new Float32Array(16);

  private currentInput: VolumetricLoopInput | null = null;
  private visible = false;

  setVolumeInput(input: VolumetricLoopInput | null): void {
    if (!input) {
      this.currentInput = null;
      this.visible = false;
      this.clearCache();
      this.cachedStationId = null;
      this.map?.triggerRepaint();
      return;
    }

    if (this.cachedStationId && this.cachedStationId !== input.stationId) {
      this.clearCache();
    }
    this.cachedStationId = input.stationId;
    this.currentInput = input;
    this.visible = true;
    this.map?.triggerRepaint();
  }

  clearCache(): void {
    if (this.gl && !this.gl.isContextLost()) {
      for (const entry of this.volCache.values()) {
        this.gl.deleteTexture(entry.tex);
      }
    }
    this.volCache.clear();
  }

  private disposeGlResources(gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const entry of this.volCache.values()) {
        gl.deleteTexture(entry.tex);
      }
      if (this.boxVao) gl.deleteVertexArray(this.boxVao);
      if (this.program) gl.deleteProgram(this.program);
      if (this.boxBuf) gl.deleteBuffer(this.boxBuf);
      if (this.lutTex) gl.deleteTexture(this.lutTex);
    }
    this.volCache.clear();
    this.boxVao = null;
    this.program = null;
    this.boxBuf = null;
    this.lutTex = null;
    this.aBoxPos = -1;
    this.cachedLutKey = '';
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (this.gl === gl) {
      this.disposeGlResources(gl);
    } else {
      this.volCache.clear();
      this.boxVao = null;
      this.program = null;
      this.boxBuf = null;
      this.lutTex = null;
      this.aBoxPos = -1;
      this.cachedLutKey = '';
    }
    this.map = map;
    this.gl = gl;

    if (gl.isContextLost()) return;

    withSavedSetupGlState(gl, () => {
      const program = safeLinkProgram(
        gl,
        VERTEX_SHADER_300,
        FRAGMENT_SHADER_300,
        'VolumetricRadar3D',
      );
      if (!program) return;

      const boxBuf = gl.createBuffer();
      const lutTex = gl.createTexture();
      if (!boxBuf || !lutTex) {
        gl.deleteProgram(program);
        if (boxBuf) gl.deleteBuffer(boxBuf);
        if (lutTex) gl.deleteTexture(lutTex);
        return;
      }

      this.program = program;
      this.aBoxPos = gl.getAttribLocation(program, 'a_boxPos');
      this.uBoxToClip = gl.getUniformLocation(program, 'u_boxToClip');
      this.uClipToBox = gl.getUniformLocation(program, 'u_clipToBox');
      this.uViewport = gl.getUniformLocation(program, 'u_viewport');
      this.uVolTexA = gl.getUniformLocation(program, 'u_volTexA');
      this.uVolTexB = gl.getUniformLocation(program, 'u_volTexB');
      this.uLutTex = gl.getUniformLocation(program, 'u_lutTex');
      this.uMix = gl.getUniformLocation(program, 'u_mix');
      this.uCutoffNorm = gl.getUniformLocation(program, 'u_cutoffNorm');
      this.uDensity = gl.getUniformLocation(program, 'u_density');
      this.uOpacity = gl.getUniformLocation(program, 'u_opacity');
      this.uMomentMode = gl.getUniformLocation(program, 'u_momentMode');
      this.uSrv = gl.getUniformLocation(program, 'u_srv');
      this.uSteps = gl.getUniformLocation(program, 'u_steps');

      this.boxBuf = boxBuf;
      gl.bindBuffer(gl.ARRAY_BUFFER, boxBuf);
      gl.bufferData(gl.ARRAY_BUFFER, BOX_VERTS, gl.STATIC_DRAW);

      const vao = gl.createVertexArray();
      if (vao) {
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, boxBuf);
        if (this.aBoxPos >= 0) {
          gl.enableVertexAttribArray(this.aBoxPos);
          gl.vertexAttribPointer(this.aBoxPos, 3, gl.FLOAT, false, 0, 0);
        }
        gl.bindVertexArray(null);
        this.boxVao = vao;
      }

      this.lutTex = lutTex;
      this.cachedLutKey = '';
      this.volCache.clear();
    });
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.disposeGlResources(gl);
    this.gl = null;
    this.map = null;
  }

  private ensureLutTexture(
    gl: WebGL2RenderingContext,
    moment: SingleSiteProduct,
    palette: PaletteId,
  ): void {
    if (!this.lutTex || gl.isContextLost()) return;
    const key = `${moment}|${palette}`;
    if (key === this.cachedLutKey) return;

    const spec = getMomentColorSpec(moment, palette);
    const lut = buildLut(spec.stops, spec.minVal, spec.maxVal);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.cachedLutKey = key;
  }

  private getOrUploadVolumeTexture(
    gl: WebGL2RenderingContext,
    volume: Level2Volume,
    stationElevationM: number,
    moment: SingleSiteProduct,
    palette: PaletteId,
  ): CachedVolumeTex | null {
    if (gl.isContextLost()) return null;
    const texMoment = moment === 'SRV' ? 'VEL' : moment;
    const spec = getMomentColorSpec(texMoment, palette);
    const key = `${volume.scanKey}|${texMoment}|${spec.minVal}:${spec.maxVal}`;
    const existing = this.volCache.get(key);
    if (existing) {
      this.volCache.delete(key);
      this.volCache.set(key, existing);
      return existing;
    }

    const voxels = buildVoxelGrid(volume, stationElevationM, moment, palette);
    if (!voxels) return null;

    const tex = gl.createTexture();
    if (!tex) return null;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.R8,
      VOL_NX,
      VOL_NY,
      VOL_NZ,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      voxels,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_3D, null);

    const entry: CachedVolumeTex = { tex };
    this.volCache.set(key, entry);

    while (this.volCache.size > MAX_CACHED_VOLUMES) {
      const oldest = this.volCache.keys().next().value;
      if (!oldest || oldest === key) break;
      const evicted = this.volCache.get(oldest);
      this.volCache.delete(oldest);
      if (evicted) gl.deleteTexture(evicted.tex);
    }

    return entry;
  }

  /**
   * Computes exact box-local [-1,1]x[-1,1]x[0,1] -> clip-space 4x4 matrix seamlessly across
   * BOTH Mercator (z >= 6) and curved 3D Globe (z < 6) projections.
   */
  private computeBoxToClipMatrix(
    input: VolumetricLoopInput,
    proj: maplibregl.CustomLayerProjectionData,
  ): Float64Array {
    const siteMerc = maplibregl.MercatorCoordinate.fromLngLat([
      input.stationLon,
      input.stationLat,
    ]);
    const cosLat = Math.max(0.2, Math.cos(input.stationLat * DEG2RAD));
    const metersToMerc = 1 / (EARTH_CIRCUMFERENCE_M * cosLat);
    const renderTopM = VOL_MAX_ALT_M * Math.max(1, Math.min(4, input.verticalExaggeration));

    const halfSpanMerc = VOL_HALF_SPAN_M * metersToMerc;
    const topMerc = renderTopM * metersToMerc;

    // Flat Mercator local -> Mercator [0..1] matrix (column-major)
    const flatLocal = new Float64Array([
      halfSpanMerc, 0, 0, 0,
      0, halfSpanMerc, 0, 0,
      0, 0, topMerc, 0,
      siteMerc.x, siteMerc.y, 0, 1,
    ]);
    const flatMat = mat4Mul64(proj.fallbackMatrix ?? proj.mainMatrix, flatLocal);

    const globeness = proj.projectionTransition ?? 0;
    if (globeness <= 0.001) {
      return flatMat;
    }

    // Globe tangent-frame matrix at (stationLat, stationLon) on MapLibre's unit sphere
    const sx = siteMerc.x * Math.PI * 2 + Math.PI;
    const t = Math.exp(Math.PI - siteMerc.y * Math.PI * 2);
    const denom = t * t + 1;
    const sinSy = (t * t - 1) / denom;
    const cosSy = (2 * t) / denom;
    const px = Math.sin(sx) * cosSy;
    const py = sinSy;
    const pz = Math.cos(sx) * cosSy;

    // Orthonormal (East, South, Up) basis matching MapLibre's globeGetRotationMatrix
    const eLen = Math.hypot(pz, px) || 1;
    const ex = pz / eLen;
    const ey = 0;
    const ez = -px / eLen;
    // South = cross(East, Up)
    const syX = ey * pz - ez * py;
    const syY = ez * px - ex * pz;
    const syZ = ex * py - ey * px;

    // Subtract MapLibre's high-zoom spherical tile origin offset when active
    let ox = 0;
    let oy = 0;
    let oz = 0;
    const to = proj.tileOrigin;
    if (to && to[3] >= 0.5) {
      const toT = to[2];
      const toDen = toT * toT + 1;
      const toCos = (2 * toT) / toDen;
      ox = to[0] * toCos;
      oy = (toT * toT - 1) / toDen;
      oz = to[1] * toCos;
    }

    const sH = VOL_HALF_SPAN_M / GLOBE_RADIUS_M;
    const sV = renderTopM / GLOBE_RADIUS_M;
    const sphereLocal = new Float64Array([
      ex * sH, ey * sH, ez * sH, 0,
      syX * sH, syY * sH, syZ * sH, 0,
      px * sV, py * sV, pz * sV, 0,
      px - ox, py - oy, pz - oz, 1,
    ]);
    const globeMat = mat4Mul64(proj.mainMatrix, sphereLocal);

    if (globeness >= 0.999) return globeMat;
    const blended = new Float64Array(16);
    for (let i = 0; i < 16; i++) {
      blended[i] = flatMat[i] + (globeMat[i] - flatMat[i]) * globeness;
    }
    return blended;
  }

  render(
    gl: WebGL2RenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    if (
      !this.visible ||
      !this.currentInput ||
      !this.program ||
      !this.boxBuf ||
      !this.lutTex ||
      gl.isContextLost()
    ) {
      return;
    }

    const proj = args.defaultProjectionData;
    if (!proj) return;

    const input = this.currentInput;
    if (!Number.isFinite(input.stationLat) || !Number.isFinite(input.stationLon)) {
      return;
    }

    const canvas = gl.canvas as HTMLCanvasElement;
    if (!canvas.width || !canvas.height) return;

    try {
      this.ensureLutTexture(gl, input.moment, input.palette);

      const volA = this.getOrUploadVolumeTexture(
        gl,
        input.volumeA,
        input.stationElevationM,
        input.moment,
        input.palette,
      );
      if (!volA) return;

      const useDual = Boolean(input.volumeB && input.mix > 0.001);
      const volB =
        useDual && input.volumeB
          ? this.getOrUploadVolumeTexture(
              gl,
              input.volumeB,
              input.stationElevationM,
              input.moment,
              input.palette,
            )
          : null;

      const boxToClip = this.computeBoxToClipMatrix(input, proj);
      const clipToBox = mat4Invert64(boxToClip);
      if (!clipToBox) return;

      for (let i = 0; i < 16; i++) {
        this.boxToClipF32[i] = boxToClip[i];
        this.clipToBoxF32[i] = clipToBox[i];
      }

      const fallbackWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
      const isCompact = (canvas.clientWidth || fallbackWidth) < 760;

      // Normalize cutoff dBZ into the active moment's [0..1] LUT space
      const momentMode =
        input.moment === 'REF'
          ? 0.0
          : input.moment === 'VEL' || input.moment === 'SRV'
            ? 1.0
            : 2.0;
      const refSpec = getMomentColorSpec('REF', input.palette);
      const safeCutoff = Number.isFinite(input.cutoffDbz) ? input.cutoffDbz : 15;
      const cutoffNorm = Math.max(
        0,
        Math.min(0.92, (safeCutoff - refSpec.minVal) / (refSpec.maxVal - refSpec.minVal || 75)),
      );
      const safeDensity = Number.isFinite(input.density) ? input.density : 1.0;
      const safeOpacity = Number.isFinite(input.opacity) ? input.opacity : 0.85;
      const safeMix = Number.isFinite(input.mix) ? input.mix : 0;

      gl.useProgram(this.program);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.disable(gl.STENCIL_TEST);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      // In our left-handed (East, South, Up) local box basis, outward-facing triangles wind CW (BACK)
      // and inward-facing far triangles wind CCW (FRONT). Culling BACK renders only the far faces,
      // launching exactly one ray per pixel even when the camera flies directly inside the storm cloud!
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);

      gl.uniformMatrix4fv(this.uBoxToClip, false, this.boxToClipF32);
      gl.uniformMatrix4fv(this.uClipToBox, false, this.clipToBoxF32);
      gl.uniform2f(this.uViewport, canvas.width, canvas.height);
      gl.uniform1f(this.uMix, volB ? Math.max(0, Math.min(1, safeMix)) : 0);
      gl.uniform1f(this.uCutoffNorm, cutoffNorm);
      gl.uniform1f(this.uDensity, Math.max(0.35, Math.min(1.6, safeDensity)));
      gl.uniform1f(this.uOpacity, Math.max(0.15, Math.min(1.0, safeOpacity)));
      gl.uniform1f(this.uMomentMode, momentMode);
      gl.uniform1f(this.uSteps, isCompact ? 48 : 68);

      if (input.moment === 'SRV' && input.stormMotion && input.stormMotion.speedKt > 0) {
        const spec = getMomentColorSpec('SRV', input.palette);
        const span = spec.maxVal - spec.minVal || 110;
        const speedNorm = (input.stormMotion.speedKt * KT_TO_MS) / span;
        const motionToRad = ((input.stormMotion.fromDeg + 180) % 360) * DEG2RAD;
        gl.uniform2f(this.uSrv, speedNorm, motionToRad);
      } else {
        gl.uniform2f(this.uSrv, 0.0, 0.0);
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_3D, volA.tex);
      gl.uniform1i(this.uVolTexA, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_3D, (volB ?? volA).tex);
      gl.uniform1i(this.uVolTexB, 1);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
      gl.uniform1i(this.uLutTex, 2);

      if (this.boxVao) {
        gl.bindVertexArray(this.boxVao);
      } else if (this.aBoxPos >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.boxBuf);
        gl.enableVertexAttribArray(this.aBoxPos);
        gl.vertexAttribPointer(this.aBoxPos, 3, gl.FLOAT, false, 0, 0);
      }

      gl.drawArrays(gl.TRIANGLES, 0, 36);

      if (!this.boxVao && this.aBoxPos >= 0) {
        gl.disableVertexAttribArray(this.aBoxPos);
      }
    } finally {
      if (!gl.isContextLost()) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_3D, null);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_3D, null);
      }
      resetCustomLayerGlState(gl);
    }
  }
}
