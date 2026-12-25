import * as maplibregl from 'maplibre-gl';
import { buildLut, getMomentColorSpec } from '../data/palettes';
import type {
  Level2MomentSlice,
  Level2Tilt,
  PaletteId,
  SingleSiteProduct,
  StormMotionVector,
} from '../types/radar';

const EARTH_RADIUS_M = 6371000;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const KT_TO_MS = 0.514444;
const AZIMUTH_BINS = 720; // 0.5° super-resolution texture rows
const MAX_CACHED_TEXTURES = 12; // ~15 MB max VRAM with 1-byte LUMINANCE polar textures

const VERTEX_SHADER = `
attribute vec2 a_mercator;
uniform mat4 u_matrix;
varying vec2 v_mercator;

void main() {
  v_mercator = a_mercator;
  gl_Position = u_matrix * vec4(a_mercator, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;

varying vec2 v_mercator;

uniform vec2 u_siteRad;       // (latRad, lonRad)
uniform vec3 u_gateA;         // (firstGateM, gateSizeM, gateCount)
uniform vec3 u_gateB;         // (firstGateM, gateSizeM, gateCount)
uniform float u_opacity;
uniform float u_mix;          // 0.0 = crisp scan A, (0..1) = smooth A -> B polar blend
uniform vec2 u_srv;           // (stormSpeedNorm, motionToRad) — non-zero subtracts storm motion for SRV
uniform sampler2D u_dataTexA; // R channel = normalized value [1/255..1.0], 0.0 = nodata
uniform sampler2D u_dataTexB; // Next scan polar texture for 60 FPS loop transitions
uniform sampler2D u_lutTex;   // 256x1 RGBA color lookup table

const float PI = 3.14159265358979323846;
const float EARTH_R = 6371000.0;

vec4 sampleSweep(sampler2D tex, vec3 gateParams, float rangeM, float azRad, float v) {
  float gateFloat = (rangeM - gateParams.x) / gateParams.y;
  if (gateFloat < 0.0 || gateFloat >= gateParams.z) {
    return vec4(0.0);
  }
  float u = (gateFloat + 0.5) / gateParams.z;
  float sampleVal = texture2D(tex, vec2(u, v)).r;
  if (sampleVal < 0.002) {
    return vec4(0.0);
  }
  float lutX = clamp((sampleVal - (1.0 / 255.0)) / (254.0 / 255.0), 0.0, 1.0);
  if (u_srv.x > 0.0001) {
    lutX = clamp(lutX - u_srv.x * cos(azRad - u_srv.y), 0.0, 1.0);
  }
  vec4 color = texture2D(u_lutTex, vec2(lutX, 0.5));
  float a = color.a;
  return vec4(color.rgb * a, a);
}

void main() {
  // Inverse Web Mercator [0..1] -> (lonRad, latRad)
  float lonRad = (v_mercator.x * 2.0 - 1.0) * PI;
  float y = PI * (1.0 - 2.0 * v_mercator.y);
  float latRad = atan(0.5 * (exp(y) - exp(-y)));

  float dLat = latRad - u_siteRad.x;
  float dLon = lonRad - u_siteRad.y;

  // Spherical haversine distance + forward azimuth
  float sinDLat = sin(dLat * 0.5);
  float sinDLon = sin(dLon * 0.5);
  float a = sinDLat * sinDLat + cos(u_siteRad.x) * cos(latRad) * sinDLon * sinDLon;
  float c = 2.0 * atan(sqrt(max(a, 0.0)), sqrt(max(1.0 - a, 0.0)));
  float rangeM = EARTH_R * c;

  float ay = sin(dLon) * cos(latRad);
  float ax = cos(u_siteRad.x) * sin(latRad) - sin(u_siteRad.x) * cos(latRad) * cos(dLon);
  float az = atan(ay, ax); // [-PI, PI]
  if (az < 0.0) az += 2.0 * PI;
  float v = az / (2.0 * PI);

  vec4 outCol;
  if (u_mix <= 0.001) {
    outCol = sampleSweep(u_dataTexA, u_gateA, rangeM, az, v);
  } else if (u_mix >= 0.999) {
    outCol = sampleSweep(u_dataTexB, u_gateB, rangeM, az, v);
  } else {
    vec4 colA = sampleSweep(u_dataTexA, u_gateA, rangeM, az, v);
    vec4 colB = sampleSweep(u_dataTexB, u_gateB, rangeM, az, v);
    // Hold briefly on crisp native 250m scan before gliding smoothly to the next scan
    float t = smoothstep(0.14, 0.86, u_mix);
    outCol = mix(colA, colB, t);
  }

  outCol *= u_opacity;
  if (outCol.a < 0.01) {
    discard;
  }

  // MapLibre expects premultiplied alpha output
  gl_FragColor = outCol;
}
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Polar radar shader compile error: ${log}`);
  }
  return shader;
}

export interface PolarSweepRef {
  scanKey: string;
  tilt: Level2Tilt;
  slice: Level2MomentSlice;
}

export interface PolarLoopFrameInput {
  stationId: string;
  stationLat: number;
  stationLon: number;
  moment: SingleSiteProduct;
  stormMotion?: StormMotionVector;
  sweepA: PolarSweepRef;
  sweepB?: PolarSweepRef | null;
  mix: number;
  palette: PaletteId;
  opacity: number;
  smooth: boolean;
}

interface PolarTexEntry {
  tex: WebGLTexture;
  width: number;
  smooth: boolean;
}

/**
 * Custom MapLibre GL WebGL Layer that renders raw NEXRAD Level II polar sweeps
 * directly in spherical polar coordinates on the GPU — with a bounded LRU ring
 * buffer of 1-byte LUMINANCE textures for zero-stutter 60 FPS animated loops,
 * instant moment/tilt switching, and mobile-safe VRAM footprint (~15 MB max).
 */
export class PolarRadarLayer implements maplibregl.CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  constructor(id = 'baric-polar-l2') {
    this.id = id;
  }

  private gl: WebGLRenderingContext | null = null;
  private map: maplibregl.Map | null = null;
  private program: WebGLProgram | null = null;
  private posBuffer: WebGLBuffer | null = null;
  private lutTex: WebGLTexture | null = null;
  private texCache = new Map<string, PolarTexEntry>();
  private cachedStationId: string | null = null;
  private cachedLutKey = '';
  private cachedQuadKey = '';

  private aMercator = -1;
  private uMatrix: WebGLUniformLocation | null = null;
  private uSiteRad: WebGLUniformLocation | null = null;
  private uGateA: WebGLUniformLocation | null = null;
  private uGateB: WebGLUniformLocation | null = null;
  private uOpacity: WebGLUniformLocation | null = null;
  private uMix: WebGLUniformLocation | null = null;
  private uSrv: WebGLUniformLocation | null = null;
  private uDataTexA: WebGLUniformLocation | null = null;
  private uDataTexB: WebGLUniformLocation | null = null;
  private uLutTex: WebGLUniformLocation | null = null;

  private currentInput: PolarLoopFrameInput | null = null;
  private visible = false;

  setLoopFrame(input: PolarLoopFrameInput | null): void {
    if (!input) {
      this.currentInput = null;
      this.visible = false;
      this.clearTextureCache();
      this.cachedStationId = null;
      this.map?.triggerRepaint();
      return;
    }

    if (this.cachedStationId && this.cachedStationId !== input.stationId) {
      this.clearTextureCache();
    }
    this.cachedStationId = input.stationId;
    this.currentInput = input;
    this.visible = true;
    this.map?.triggerRepaint();
  }

  /**
   * Immediately frees all cached GPU polar textures (called when exiting a dome or switching stations).
   */
  clearTextureCache(): void {
    if (this.gl) {
      for (const entry of this.texCache.values()) {
        this.gl.deleteTexture(entry.tex);
      }
    }
    this.texCache.clear();
    this.cachedQuadKey = '';
  }

  onAdd(map: maplibregl.Map, gl: WebGLRenderingContext): void {
    this.map = map;
    this.gl = gl;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!program) throw new Error('Unable to create PolarRadarLayer program');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`PolarRadarLayer link error: ${gl.getProgramInfoLog(program)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    this.program = program;
    this.aMercator = gl.getAttribLocation(program, 'a_mercator');
    this.uMatrix = gl.getUniformLocation(program, 'u_matrix');
    this.uSiteRad = gl.getUniformLocation(program, 'u_siteRad');
    this.uGateA = gl.getUniformLocation(program, 'u_gateA');
    this.uGateB = gl.getUniformLocation(program, 'u_gateB');
    this.uOpacity = gl.getUniformLocation(program, 'u_opacity');
    this.uMix = gl.getUniformLocation(program, 'u_mix');
    this.uSrv = gl.getUniformLocation(program, 'u_srv');
    this.uDataTexA = gl.getUniformLocation(program, 'u_dataTexA');
    this.uDataTexB = gl.getUniformLocation(program, 'u_dataTexB');
    this.uLutTex = gl.getUniformLocation(program, 'u_lutTex');

    this.posBuffer = gl.createBuffer();
    this.lutTex = gl.createTexture();
    this.texCache.clear();
    this.cachedLutKey = '';
    this.cachedQuadKey = '';
  }

  onRemove(_map: maplibregl.Map, gl: WebGLRenderingContext): void {
    for (const entry of this.texCache.values()) {
      gl.deleteTexture(entry.tex);
    }
    this.texCache.clear();
    if (this.program) gl.deleteProgram(this.program);
    if (this.posBuffer) gl.deleteBuffer(this.posBuffer);
    if (this.lutTex) gl.deleteTexture(this.lutTex);
    this.program = null;
    this.posBuffer = null;
    this.lutTex = null;
    this.gl = null;
    this.map = null;
    this.cachedLutKey = '';
    this.cachedQuadKey = '';
  }

  private applyTextureFilter(
    gl: WebGLRenderingContext,
    tex: WebGLTexture,
    smooth: boolean,
  ): void {
    const filter = smooth ? gl.LINEAR : gl.NEAREST;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  }

  private ensureQuad(gl: WebGLRenderingContext, input: PolarLoopFrameInput): void {
    if (!this.posBuffer) return;
    const rangeA =
      input.sweepA.slice.firstGateM +
      input.sweepA.slice.gateCount * input.sweepA.slice.gateSizeM;
    const rangeB = input.sweepB
      ? input.sweepB.slice.firstGateM +
        input.sweepB.slice.gateCount * input.sweepB.slice.gateSizeM
      : rangeA;
    const maxRangeM = Math.max(rangeA, rangeB);
    const quadKey = `${input.stationLat.toFixed(4)}|${input.stationLon.toFixed(4)}|${Math.round(maxRangeM)}`;
    if (quadKey === this.cachedQuadKey) return;

    const dLat = (maxRangeM / EARTH_RADIUS_M) * RAD2DEG * 1.06;
    const cosLat = Math.max(0.15, Math.cos(input.stationLat * DEG2RAD));
    const dLon = dLat / cosLat;

    const nw = maplibregl.MercatorCoordinate.fromLngLat([
      input.stationLon - dLon,
      Math.min(84, input.stationLat + dLat),
    ]);
    const se = maplibregl.MercatorCoordinate.fromLngLat([
      input.stationLon + dLon,
      Math.max(-84, input.stationLat - dLat),
    ]);

    const verts = new Float32Array([
      nw.x, nw.y,
      se.x, nw.y,
      nw.x, se.y,
      nw.x, se.y,
      se.x, nw.y,
      se.x, se.y,
    ]);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    this.cachedQuadKey = quadKey;
  }

  private getOrUploadSweepTexture(
    gl: WebGLRenderingContext,
    sweep: PolarSweepRef,
    moment: SingleSiteProduct,
    palette: PaletteId,
    smooth: boolean,
  ): PolarTexEntry | null {
    const spec = getMomentColorSpec(moment, palette);
    // SRV reuses the exact cached VEL luminance texture on the GPU (zero re-upload when adjusting storm motion!)
    const texMoment = moment === 'SRV' ? 'VEL' : moment;
    const cacheKey = `${sweep.scanKey}|${sweep.tilt.elevationNumber}|${texMoment}|${spec.minVal}:${spec.maxVal}`;
    const existing = this.texCache.get(cacheKey);
    if (existing) {
      // LRU touch
      this.texCache.delete(cacheKey);
      this.texCache.set(cacheKey, existing);
      if (existing.smooth !== smooth) {
        this.applyTextureFilter(gl, existing.tex, smooth);
        existing.smooth = smooth;
      }
      return existing;
    }

    const tex = gl.createTexture();
    if (!tex) return null;

    const { tilt, slice } = sweep;
    const span = spec.maxVal - spec.minVal || 1;
    const invScale = slice.scale !== 0 ? 1 / slice.scale : 1;
    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    const width = Math.min(slice.gateCount, maxTexSize);
    const height = AZIMUTH_BINS;

    // Compact 1-byte LUMINANCE polar texture (4x less VRAM & faster upload than RGBA)
    const packed = new Uint8Array(width * height);
    const az = tilt.azimuths;
    const rCount = tilt.radialCount;

    // Precompute nearest radial index for each uniform 0.5° azimuth row
    const binToRadial = new Int32Array(height);
    let rPtr = 0;
    for (let bin = 0; bin < height; bin++) {
      const targetAz = (bin + 0.5) * (360 / height);
      while (rPtr + 1 < rCount && az[rPtr + 1] < targetAz) {
        rPtr++;
      }
      const nextPtr = (rPtr + 1) % rCount;
      const d1 = angularDist(az[rPtr], targetAz);
      const d2 = angularDist(az[nextPtr], targetAz);
      binToRadial[bin] = d2 < d1 ? nextPtr : rPtr;
    }

    const raw = slice.raw;
    if (slice.dataWordSize === 8) {
      // Fast 256-entry lookup table turns ~1.3M gate decodes into pure byte lookups (<1.5ms!)
      const codeToEncoded = new Uint8Array(256);
      for (let code = 2; code < 256; code++) {
        const val = (code - slice.offset) * invScale;
        if (moment === 'REF' && val < 3) continue;
        const norm = Math.max(0, Math.min(1, (val - spec.minVal) / span));
        codeToEncoded[code] = 1 + Math.round(norm * 254);
      }

      for (let bin = 0; bin < height; bin++) {
        const srcRow = binToRadial[bin] * slice.gateCount;
        const dstRow = bin * width;
        for (let g = 0; g < width; g++) {
          packed[dstRow + g] = codeToEncoded[raw[srcRow + g]];
        }
      }
    } else {
      for (let bin = 0; bin < height; bin++) {
        const srcRow = binToRadial[bin] * slice.gateCount;
        const dstRow = bin * width;
        for (let g = 0; g < width; g++) {
          const code = raw[srcRow + g];
          if (code <= 1) continue;
          const val = (code - slice.offset) * invScale;
          if (moment === 'REF' && val < 3) continue;
          const norm = Math.max(0, Math.min(1, (val - spec.minVal) / span));
          packed[dstRow + g] = 1 + Math.round(norm * 254);
        }
      }
    }

    // Isolate upload on TEXTURE0 so we never clobber TEXTURE2 (u_lutTex)
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.LUMINANCE,
      width,
      height,
      0,
      gl.LUMINANCE,
      gl.UNSIGNED_BYTE,
      packed,
    );
    this.applyTextureFilter(gl, tex, smooth);

    const entry: PolarTexEntry = { tex, width, smooth };
    this.texCache.set(cacheKey, entry);

    // Bounded LRU eviction to keep mobile VRAM strictly capped
    while (this.texCache.size > MAX_CACHED_TEXTURES) {
      const oldestKey = this.texCache.keys().next().value;
      if (!oldestKey || oldestKey === cacheKey) break;
      const evicted = this.texCache.get(oldestKey);
      this.texCache.delete(oldestKey);
      if (evicted) gl.deleteTexture(evicted.tex);
    }

    return entry;
  }

  private ensureLutTexture(
    gl: WebGLRenderingContext,
    moment: SingleSiteProduct,
    palette: PaletteId,
  ): void {
    if (!this.lutTex) return;
    const lutKey = `${moment}|${palette}`;
    if (lutKey === this.cachedLutKey) return;

    const spec = getMomentColorSpec(moment, palette);
    const lut = buildLut(spec.stops, spec.minVal, spec.maxVal);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      256,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      lut,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.cachedLutKey = lutKey;
  }

  render(
    gl: WebGLRenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    if (!this.visible || !this.currentInput || !this.program || !this.posBuffer) {
      return;
    }

    const input = this.currentInput;
    this.ensureQuad(gl, input);
    this.ensureLutTexture(gl, input.moment, input.palette);

    const entryA = this.getOrUploadSweepTexture(
      gl,
      input.sweepA,
      input.moment,
      input.palette,
      input.smooth,
    );
    if (!entryA) return;

    const useDual = Boolean(input.sweepB && input.mix > 0.001);
    const entryB =
      useDual && input.sweepB
        ? this.getOrUploadSweepTexture(
            gl,
            input.sweepB,
            input.moment,
            input.palette,
            input.smooth,
          )
        : null;

    const effectiveMix = entryB ? Math.max(0, Math.min(1, input.mix)) : 0;
    const sliceA = input.sweepA.slice;
    const sliceB = entryB && input.sweepB ? input.sweepB.slice : sliceA;

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const matrix =
      args.defaultProjectionData?.mainMatrix ?? args.modelViewProjectionMatrix;
    if (!matrix) return;

    gl.uniformMatrix4fv(this.uMatrix, false, matrix as Float32List);
    gl.uniform2f(
      this.uSiteRad,
      input.stationLat * DEG2RAD,
      input.stationLon * DEG2RAD,
    );
    gl.uniform3f(this.uGateA, sliceA.firstGateM, sliceA.gateSizeM, entryA.width);
    gl.uniform3f(
      this.uGateB,
      sliceB.firstGateM,
      sliceB.gateSizeM,
      entryB ? entryB.width : entryA.width,
    );
    gl.uniform1f(this.uOpacity, input.opacity);
    gl.uniform1f(this.uMix, effectiveMix);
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
    gl.bindTexture(gl.TEXTURE_2D, entryA.tex);
    gl.uniform1i(this.uDataTexA, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, (entryB ?? entryA).tex);
    gl.uniform1i(this.uDataTexB, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.uniform1i(this.uLutTex, 2);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.enableVertexAttribArray(this.aMercator);
    gl.vertexAttribPointer(this.aMercator, 2, gl.FLOAT, false, 0, 0);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
}

function angularDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}
