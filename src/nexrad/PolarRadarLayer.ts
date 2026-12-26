import * as maplibregl from 'maplibre-gl';
import { buildLut, getMomentColorSpec } from '../data/palettes';
import {
  buildProjectionVertexSource,
  buildUnitGridMesh,
  getProjectionUniformLocations,
  resetCustomLayerGlState,
  safeLinkProgram,
  uploadProjectionUniforms,
  withSavedSetupGlState,
  type ProjectionUniformLocations,
} from '../map/projectionUniforms';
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
const MAX_CACHED_TEXTURES = 12; // ~15 MB max VRAM with 1-byte R8 polar textures
const DOME_GRID_DIVS = 24; // 24x24 subdivided dome mesh curves cleanly around 3D Globe

const PROJECTION_VERTEX_BODY = `
in vec2 a_uv;
uniform vec4 u_domeRect; // (nw.x, nw.y, spanX, spanY)
out vec2 v_mercator;

void main() {
  vec2 merc = u_domeRect.xy + a_uv * u_domeRect.zw;
  v_mercator = merc;
  gl_Position = projectTile(merc);
}
`;

const TERRAIN_TILE_VERTEX_SOURCE = `#version 300 es
precision highp float;
in vec2 a_uv;
uniform vec4 u_terrainRect; // (tMx0, tMy0, tSpanX, tSpanY)
out vec2 v_mercator;

void main() {
  v_mercator = u_terrainRect.xy + a_uv * u_terrainRect.zw;
  gl_Position = vec4(a_uv.x * 2.0 - 1.0, 1.0 - a_uv.y * 2.0, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision highp float;

in vec2 v_mercator;
out vec4 fragColor;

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
  float sampleVal = texture(tex, vec2(u, v)).r;
  if (sampleVal < 0.002) {
    return vec4(0.0);
  }
  float lutX = clamp((sampleVal - (1.0 / 255.0)) / (254.0 / 255.0), 0.0, 1.0);
  if (u_srv.x > 0.0001) {
    lutX = clamp(lutX - u_srv.x * cos(azRad - u_srv.y), 0.0, 1.0);
  }
  vec4 color = texture(u_lutTex, vec2(lutX, 0.5));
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
  fragColor = outCol;
}
`;

interface PolarProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  aUv: number;
  projLocs: ProjectionUniformLocations;
  uDomeRect: WebGLUniformLocation | null;
  uTerrainRect: WebGLUniformLocation | null;
  uSiteRad: WebGLUniformLocation | null;
  uGateA: WebGLUniformLocation | null;
  uGateB: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
  uMix: WebGLUniformLocation | null;
  uSrv: WebGLUniformLocation | null;
  uDataTexA: WebGLUniformLocation | null;
  uDataTexB: WebGLUniformLocation | null;
  uLutTex: WebGLUniformLocation | null;
}

function buildPolarProgramBundle(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  label: string,
  meshBuf: WebGLBuffer,
): PolarProgramBundle | null {
  const program = safeLinkProgram(gl, vertexSource, FRAGMENT_SHADER_300, label);
  if (!program) return null;
  const aUv = gl.getAttribLocation(program, 'a_uv');
  const vao = gl.createVertexArray();
  if (vao) {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf);
    if (aUv >= 0) {
      gl.enableVertexAttribArray(aUv);
      gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }
  return {
    program,
    vao,
    aUv,
    projLocs: getProjectionUniformLocations(gl, program),
    uDomeRect: gl.getUniformLocation(program, 'u_domeRect'),
    uTerrainRect: gl.getUniformLocation(program, 'u_terrainRect'),
    uSiteRad: gl.getUniformLocation(program, 'u_siteRad'),
    uGateA: gl.getUniformLocation(program, 'u_gateA'),
    uGateB: gl.getUniformLocation(program, 'u_gateB'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
    uMix: gl.getUniformLocation(program, 'u_mix'),
    uSrv: gl.getUniformLocation(program, 'u_srv'),
    uDataTexA: gl.getUniformLocation(program, 'u_dataTexA'),
    uDataTexB: gl.getUniformLocation(program, 'u_dataTexB'),
    uLutTex: gl.getUniformLocation(program, 'u_lutTex'),
  };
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
 * Custom MapLibre GL WebGL2 Layer that renders raw NEXRAD Level II polar sweeps
 * directly in spherical polar coordinates on the GPU — with a bounded LRU ring
 * buffer of 1-byte R8 polar textures for zero-stutter 60 FPS animated loops,
 * instant moment/tilt switching, and mobile-safe VRAM footprint (~15 MB max).
 */
export class PolarRadarLayer implements maplibregl.CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  terrainTileRevision = 0;

  constructor(id = 'baric-polar-l2') {
    this.id = id;
  }

  private gl: WebGL2RenderingContext | null = null;
  private map: maplibregl.Map | null = null;
  private programs = new Map<string, PolarProgramBundle>();
  private terrainProgram: PolarProgramBundle | null = null;
  private domeGridBuf: WebGLBuffer | null = null;
  private domeGridVertCount = 0;
  private terrainQuadBuf: WebGLBuffer | null = null;
  private lutTex: WebGLTexture | null = null;
  private texCache = new Map<string, PolarTexEntry>();
  private cachedStationId: string | null = null;
  private cachedLutKey = '';
  private cachedDomeRect: [number, number, number, number] = [0, 0, 0, 0];
  private cachedRectKey = '';

  private currentInput: PolarLoopFrameInput | null = null;
  private visible = false;

  setLoopFrame(input: PolarLoopFrameInput | null): void {
    if (!input) {
      this.currentInput = null;
      this.visible = false;
      this.clearTextureCache();
      this.cachedStationId = null;
      this.terrainTileRevision++;
      this.map?.triggerRepaint();
      return;
    }

    if (this.cachedStationId && this.cachedStationId !== input.stationId) {
      this.clearTextureCache();
    }
    this.cachedStationId = input.stationId;
    this.currentInput = input;
    this.visible = true;
    this.terrainTileRevision++;
    this.map?.triggerRepaint();
  }

  /**
   * Immediately frees all cached GPU polar textures (called when exiting a dome or switching stations).
   */
  clearTextureCache(): void {
    if (this.gl && !this.gl.isContextLost()) {
      for (const entry of this.texCache.values()) {
        this.gl.deleteTexture(entry.tex);
      }
    }
    this.texCache.clear();
    this.cachedRectKey = '';
  }

  private disposeGlResources(gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const entry of this.texCache.values()) {
        gl.deleteTexture(entry.tex);
      }
      for (const bundle of this.programs.values()) {
        if (bundle.vao) gl.deleteVertexArray(bundle.vao);
        gl.deleteProgram(bundle.program);
      }
      if (this.terrainProgram) {
        if (this.terrainProgram.vao) gl.deleteVertexArray(this.terrainProgram.vao);
        gl.deleteProgram(this.terrainProgram.program);
      }
      if (this.domeGridBuf) gl.deleteBuffer(this.domeGridBuf);
      if (this.terrainQuadBuf) gl.deleteBuffer(this.terrainQuadBuf);
      if (this.lutTex) gl.deleteTexture(this.lutTex);
    }
    this.texCache.clear();
    this.programs.clear();
    this.terrainProgram = null;
    this.domeGridBuf = null;
    this.terrainQuadBuf = null;
    this.lutTex = null;
    this.cachedLutKey = '';
    this.cachedRectKey = '';
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (this.gl === gl) {
      this.disposeGlResources(gl);
    } else {
      this.texCache.clear();
      this.programs.clear();
      this.terrainProgram = null;
      this.domeGridBuf = null;
      this.terrainQuadBuf = null;
      this.lutTex = null;
      this.cachedLutKey = '';
      this.cachedRectKey = '';
    }
    this.map = map;
    this.gl = gl;

    if (gl.isContextLost()) return;

    withSavedSetupGlState(gl, () => {
      const domeMesh = buildUnitGridMesh(DOME_GRID_DIVS, DOME_GRID_DIVS);
      this.domeGridVertCount = domeMesh.length / 2;
      const domeGridBuf = gl.createBuffer();
      const terrainQuadBuf = gl.createBuffer();
      const lutTex = gl.createTexture();
      if (!domeGridBuf || !terrainQuadBuf || !lutTex) {
        if (domeGridBuf) gl.deleteBuffer(domeGridBuf);
        if (terrainQuadBuf) gl.deleteBuffer(terrainQuadBuf);
        if (lutTex) gl.deleteTexture(lutTex);
        return;
      }

      this.domeGridBuf = domeGridBuf;
      gl.bindBuffer(gl.ARRAY_BUFFER, domeGridBuf);
      gl.bufferData(gl.ARRAY_BUFFER, domeMesh, gl.STATIC_DRAW);

      const quadMesh = buildUnitGridMesh(1, 1);
      this.terrainQuadBuf = terrainQuadBuf;
      gl.bindBuffer(gl.ARRAY_BUFFER, terrainQuadBuf);
      gl.bufferData(gl.ARRAY_BUFFER, quadMesh, gl.STATIC_DRAW);

      this.lutTex = lutTex;
    });
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.disposeGlResources(gl);
    this.gl = null;
    this.map = null;
  }

  private getOrCompileProjectionProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): PolarProgramBundle | null {
    if (!this.domeGridBuf) return null;
    const existing = this.programs.get(shaderData.variantName);
    if (existing) return existing;
    const vs = buildProjectionVertexSource(shaderData, PROJECTION_VERTEX_BODY);
    const bundle = buildPolarProgramBundle(
      gl,
      vs,
      `PolarRadar:${shaderData.variantName}`,
      this.domeGridBuf,
    );
    if (!bundle) return null;
    this.programs.set(shaderData.variantName, bundle);
    return bundle;
  }

  private getOrCompileTerrainProgram(gl: WebGL2RenderingContext): PolarProgramBundle | null {
    if (this.terrainProgram) return this.terrainProgram;
    if (!this.terrainQuadBuf) return null;
    const bundle = buildPolarProgramBundle(
      gl,
      TERRAIN_TILE_VERTEX_SOURCE,
      'PolarRadar:terrain-tile',
      this.terrainQuadBuf,
    );
    if (!bundle) return null;
    this.terrainProgram = bundle;
    return bundle;
  }

  private applyTextureFilter(
    gl: WebGL2RenderingContext,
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

  private computeDomeRect(input: PolarLoopFrameInput): [number, number, number, number] {
    if (!Number.isFinite(input.stationLat) || !Number.isFinite(input.stationLon)) {
      return [0, 0, 0, 0];
    }
    const rangeA =
      input.sweepA.slice.firstGateM +
      input.sweepA.slice.gateCount * input.sweepA.slice.gateSizeM;
    const rangeB = input.sweepB
      ? input.sweepB.slice.firstGateM +
        input.sweepB.slice.gateCount * input.sweepB.slice.gateSizeM
      : rangeA;
    const maxRangeM = Math.max(0, Number.isFinite(rangeA) ? rangeA : 0, Number.isFinite(rangeB) ? rangeB : 0);
    if (maxRangeM <= 0) return [0, 0, 0, 0];
    const rectKey = `${input.stationLat.toFixed(4)}|${input.stationLon.toFixed(4)}|${Math.round(maxRangeM)}`;
    if (rectKey === this.cachedRectKey) return this.cachedDomeRect;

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

    this.cachedDomeRect = [nw.x, nw.y, se.x - nw.x, se.y - nw.y];
    this.cachedRectKey = rectKey;
    return this.cachedDomeRect;
  }

  private getOrUploadSweepTexture(
    gl: WebGL2RenderingContext,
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

    if (gl.isContextLost()) return null;

    const { tilt, slice } = sweep;
    const az = tilt.azimuths;
    const rCount = Math.min(tilt.radialCount, az.length);
    if (slice.gateCount <= 0 || slice.gateSizeM <= 0 || rCount <= 0) {
      return null;
    }

    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number | null;
    if (!maxTexSize || maxTexSize <= 0) return null;
    const width = Math.min(slice.gateCount, maxTexSize);
    if (width <= 0) return null;

    const tex = gl.createTexture();
    if (!tex) return null;

    const span = spec.maxVal - spec.minVal || 1;
    const invScale = Number.isFinite(slice.scale) && slice.scale !== 0 ? 1 / slice.scale : 1;
    const height = AZIMUTH_BINS;

    // Compact 1-byte R8 polar texture (4x less VRAM & faster upload than RGBA)
    const packed = new Uint8Array(width * height);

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
        const safeWidth = Math.min(width, Math.max(0, raw.length - srcRow));
        const dstRow = bin * width;
        for (let g = 0; g < safeWidth; g++) {
          packed[dstRow + g] = codeToEncoded[raw[srcRow + g]];
        }
      }
    } else {
      for (let bin = 0; bin < height; bin++) {
        const srcRow = binToRadial[bin] * slice.gateCount;
        const safeWidth = Math.min(width, Math.max(0, raw.length - srcRow));
        const dstRow = bin * width;
        for (let g = 0; g < safeWidth; g++) {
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
      gl.R8,
      width,
      height,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      packed,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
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
    gl: WebGL2RenderingContext,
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
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.cachedLutKey = lutKey;
  }

  private bindPolarUniformsAndTextures(
    gl: WebGL2RenderingContext,
    bundle: PolarProgramBundle,
    input: PolarLoopFrameInput,
  ): boolean {
    this.ensureLutTexture(gl, input.moment, input.palette);

    const entryA = this.getOrUploadSweepTexture(
      gl,
      input.sweepA,
      input.moment,
      input.palette,
      input.smooth,
    );
    if (!entryA) return false;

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

    gl.uniform2f(
      bundle.uSiteRad,
      input.stationLat * DEG2RAD,
      input.stationLon * DEG2RAD,
    );
    gl.uniform3f(bundle.uGateA, sliceA.firstGateM, sliceA.gateSizeM, entryA.width);
    gl.uniform3f(
      bundle.uGateB,
      sliceB.firstGateM,
      sliceB.gateSizeM,
      entryB ? entryB.width : entryA.width,
    );
    gl.uniform1f(bundle.uOpacity, input.opacity);
    gl.uniform1f(bundle.uMix, effectiveMix);
    if (input.moment === 'SRV' && input.stormMotion && input.stormMotion.speedKt > 0) {
      const spec = getMomentColorSpec('SRV', input.palette);
      const span = spec.maxVal - spec.minVal || 110;
      const speedNorm = (input.stormMotion.speedKt * KT_TO_MS) / span;
      const motionToRad = ((input.stormMotion.fromDeg + 180) % 360) * DEG2RAD;
      gl.uniform2f(bundle.uSrv, speedNorm, motionToRad);
    } else {
      gl.uniform2f(bundle.uSrv, 0.0, 0.0);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, entryA.tex);
    gl.uniform1i(bundle.uDataTexA, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, (entryB ?? entryA).tex);
    gl.uniform1i(bundle.uDataTexB, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.uniform1i(bundle.uLutTex, 2);

    return true;
  }

  render(
    gl: WebGL2RenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    if (
      !this.visible ||
      !this.currentInput ||
      !this.domeGridBuf ||
      !this.lutTex ||
      gl.isContextLost()
    ) {
      return;
    }

    const proj = args.defaultProjectionData;
    if (!proj) return;

    const input = this.currentInput;
    const domeRect = this.computeDomeRect(input);
    if (domeRect[2] <= 0 || domeRect[3] <= 0) return;

    const bundle = this.getOrCompileProjectionProgram(gl, args.shaderData);
    if (!bundle) return;

    try {
      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      if (!this.bindPolarUniformsAndTextures(gl, bundle, input)) return;

      uploadProjectionUniforms(gl, bundle.projLocs, proj);
      gl.uniform4f(bundle.uDomeRect, domeRect[0], domeRect[1], domeRect[2], domeRect[3]);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.domeGridBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      gl.drawArrays(gl.TRIANGLES, 0, this.domeGridVertCount);

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }
  }

  /**
   * Drapes raw 250 m NEXRAD Level II polar sweeps (REF, VEL, SRV, CC, ZDR) pixel-perfectly
   * over 3D terrain ridges underneath city labels & borders when 3D Terrain is enabled.
   */
  renderToTerrainTile(
    gl: WebGL2RenderingContext,
    options: maplibregl.CustomTerrainRenderInput,
  ): void {
    if (
      !this.visible ||
      !this.currentInput ||
      !this.terrainQuadBuf ||
      !this.lutTex ||
      gl.isContextLost()
    ) {
      return;
    }

    const input = this.currentInput;
    const domeRect = this.computeDomeRect(input);
    if (domeRect[2] <= 0 || domeRect[3] <= 0) return;

    const { z: tz, x: tx, y: ty } = options.tileID.canonical;
    const tSpan = 1 / 2 ** tz;
    const tMx0 = tx * tSpan;
    const tMy0 = ty * tSpan;
    const tMx1 = tMx0 + tSpan;
    const tMy1 = tMy0 + tSpan;

    // Fast AABB reject for terrain tiles outside the radar dome coverage box
    if (
      tMx1 < domeRect[0] ||
      tMx0 > domeRect[0] + domeRect[2] ||
      tMy1 < domeRect[1] ||
      tMy0 > domeRect[1] + domeRect[3]
    ) {
      return;
    }

    const bundle = this.getOrCompileTerrainProgram(gl);
    if (!bundle) return;

    try {
      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      if (!this.bindPolarUniformsAndTextures(gl, bundle, input)) return;

      gl.uniform4f(bundle.uTerrainRect, tMx0, tMy0, tSpan, tSpan);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainQuadBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      gl.drawArrays(gl.TRIANGLES, 0, 6);

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }
  }
}

function angularDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}
