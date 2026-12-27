import type * as maplibregl from 'maplibre-gl';
import { QPE24_MAX_MM, QPE72_MAX_MM, SNOW_DEPTH_MAX_M } from '../providers/precipAccum';
import type {
  ForecastAccumStep,
  PrecipAccumGrid,
  PrecipAccumMode,
  ResolvedTheme,
} from '../types/radar';
import {
  buildProjectionVertexSource,
  buildUnitGridMesh,
  getProjectionUniformLocations,
  resetCustomLayerGlState,
  safeLinkProgram,
  uploadProjectionUniforms,
  withSavedSetupGlState,
  type ProjectionUniformLocations,
} from './projectionUniforms';

const GRID_MESH_DIVS = 24;
const EARTH_MAX_LAT = 85.05112878;

function latToMercatorY(latDeg: number): number {
  const clamped = Math.max(-EARTH_MAX_LAT, Math.min(EARTH_MAX_LAT, latDeg));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) * 0.5;
}

const PROJECTION_VERTEX_BODY = `
in vec2 a_uv;
uniform vec4 u_mercRect;
out vec2 v_merc;

void main() {
  vec2 merc = u_mercRect.xy + a_uv * u_mercRect.zw;
  v_merc = merc;
  gl_Position = projectTile(merc);
}
`;

const TERRAIN_TILE_VERTEX_SOURCE = `#version 300 es
precision highp float;
in vec2 a_uv;
uniform vec4 u_mercRect;
uniform vec4 u_terrainRect;
out vec2 v_merc;

void main() {
  vec2 merc = u_mercRect.xy + a_uv * u_mercRect.zw;
  v_merc = merc;
  vec2 rel = (merc - u_terrainRect.xy) / u_terrainRect.zw;
  gl_Position = vec4(rel.x * 2.0 - 1.0, 1.0 - rel.y * 2.0, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision highp float;

in vec2 v_merc;
out vec4 fragColor;

uniform sampler2D u_accumTex;
uniform vec4 u_gridBounds;
uniform vec2 u_gridDims;
uniform float u_isDark;
uniform float u_rampKind;

const float PI = 3.141592653589793;

vec3 rainRamp(float t) {
  vec3 c0 = vec3(0.063, 0.725, 0.506); // #10b981 light rain
  vec3 c1 = vec3(0.024, 0.714, 0.831); // #06b6d4 moderate
  vec3 c2 = vec3(0.145, 0.388, 0.922); // #2563eb heavy
  vec3 c3 = vec3(0.486, 0.227, 0.929); // #7c3aed soaking
  vec3 c4 = vec3(0.859, 0.153, 0.467); // #db2777 extreme flood
  vec3 c5 = vec3(0.976, 0.451, 0.086); // #f97316 historic
  if (t < 0.12) return mix(c0, c1, t / 0.12);
  if (t < 0.28) return mix(c1, c2, (t - 0.12) / 0.16);
  if (t < 0.50) return mix(c2, c3, (t - 0.28) / 0.22);
  if (t < 0.75) return mix(c3, c4, (t - 0.50) / 0.25);
  return mix(c4, c5, (t - 0.75) / 0.25);
}

vec3 snowRamp(float t) {
  vec3 c0 = vec3(0.729, 0.902, 0.992); // #bae6fd dusting / 1-2"
  vec3 c1 = vec3(0.220, 0.741, 0.973); // #38bdf8 4-8"
  vec3 c2 = vec3(0.231, 0.510, 0.965); // #3b82f6 12-20"
  vec3 c3 = vec3(0.388, 0.400, 0.945); // #6366f1 24-40"
  vec3 c4 = vec3(0.659, 0.333, 0.969); // #a855f7 48-65"
  vec3 c5 = vec3(0.925, 0.282, 0.600); // #ec4899 72"+ alpine
  if (t < 0.08) return mix(c0, c1, t / 0.08);
  if (t < 0.20) return mix(c1, c2, (t - 0.08) / 0.12);
  if (t < 0.40) return mix(c2, c3, (t - 0.20) / 0.20);
  if (t < 0.68) return mix(c3, c4, (t - 0.40) / 0.28);
  return mix(c4, c5, (t - 0.68) / 0.32);
}

vec3 iceRamp(float t) {
  vec3 c0 = vec3(0.647, 0.953, 0.988); // #a5f3fc trace glaze
  vec3 c1 = vec3(0.220, 0.741, 0.973); // #38bdf8 0.10-0.25"
  vec3 c2 = vec3(0.910, 0.475, 0.976); // #e879f9 0.25-0.50" damaging glaze
  vec3 c3 = vec3(0.851, 0.275, 0.937); // #d946ef 0.50-0.75"
  vec3 c4 = vec3(0.616, 0.090, 0.302); // #9d174d >= 1.0" crippling ice
  if (t < 0.15) return mix(c0, c1, t / 0.15);
  if (t < 0.38) return mix(c1, c2, (t - 0.15) / 0.23);
  if (t < 0.70) return mix(c2, c3, (t - 0.38) / 0.32);
  return mix(c3, c4, (t - 0.70) / 0.30);
}

void main() {
  float lon = v_merc.x * 360.0 - 180.0;
  float gridMid = 0.5 * (u_gridBounds.x + u_gridBounds.z);
  lon += round((gridMid - lon) / 360.0) * 360.0;

  float my = clamp(v_merc.y, 0.001, 0.999);
  float lat = degrees(atan(sinh(PI * (1.0 - 2.0 * my))));

  float lonSpan = max(0.001, u_gridBounds.z - u_gridBounds.x);
  float latSpan = max(0.001, u_gridBounds.w - u_gridBounds.y);
  float fx = (lon - u_gridBounds.x) / lonSpan;
  float fy = (lat - u_gridBounds.y) / latSpan;
  if (fx < 0.0 || fx > 1.0 || fy < 0.0 || fy > 1.0) discard;

  vec2 uv = (vec2(fx, fy) * (u_gridDims - 1.0) + 0.5) / u_gridDims;
  vec4 raw = texture(u_accumTex, uv);
  if (raw.a <= 0.1) discard;

  float norm = clamp(
    (raw.r * 255.0 * 256.0 + raw.g * 255.0) / (65535.0 * max(raw.a, 0.001)),
    0.0,
    1.0
  );

  float fade = u_rampKind > 0.5
    ? smoothstep(0.004, 0.025, norm)
    : smoothstep(0.003, 0.022, norm);
  if (fade <= 0.01) discard;

  vec3 col = u_rampKind > 1.5
    ? iceRamp(norm)
    : (u_rampKind > 0.5 ? snowRamp(norm) : rainRamp(norm));
  float maxAlpha = mix(0.46, 0.56, u_isDark);
  float alpha = fade * mix(maxAlpha * 0.62, maxAlpha, sqrt(norm));
  fragColor = vec4(col * alpha, alpha);
}
`;

interface AccumProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  aUv: number;
  projLocs: ProjectionUniformLocations;
  uMercRect: WebGLUniformLocation | null;
  uTerrainRect: WebGLUniformLocation | null;
  uAccumTex: WebGLUniformLocation | null;
  uGridBounds: WebGLUniformLocation | null;
  uGridDims: WebGLUniformLocation | null;
  uIsDark: WebGLUniformLocation | null;
  uRampKind: WebGLUniformLocation | null;
}

function buildAccumProgramBundle(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  label: string,
  meshBuf: WebGLBuffer,
): AccumProgramBundle | null {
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
    uMercRect: gl.getUniformLocation(program, 'u_mercRect'),
    uTerrainRect: gl.getUniformLocation(program, 'u_terrainRect'),
    uAccumTex: gl.getUniformLocation(program, 'u_accumTex'),
    uGridBounds: gl.getUniformLocation(program, 'u_gridBounds'),
    uGridDims: gl.getUniformLocation(program, 'u_gridDims'),
    uIsDark: gl.getUniformLocation(program, 'u_isDark'),
    uRampKind: gl.getUniformLocation(program, 'u_rampKind'),
  };
}

function findTerrainTileMercX(
  mx0: number,
  spanX: number,
  tMx0: number,
  tMx1: number,
): number | null {
  for (const shift of [-1, 0, 1]) {
    const cx0 = mx0 + shift;
    if (cx0 + spanX >= tMx0 && cx0 <= tMx1) return cx0;
  }
  return null;
}

function bindVertexAttr(gl: WebGL2RenderingContext, bundle: AccumProgramBundle, buf: WebGLBuffer) {
  if (bundle.vao) {
    gl.bindVertexArray(bundle.vao);
  } else if (bundle.aUv >= 0) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(bundle.aUv);
    gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
  }
}

export interface PrecipAccumLayerConfig {
  mode: PrecipAccumMode;
  step?: ForecastAccumStep;
  theme: ResolvedTheme;
  grid: PrecipAccumGrid | null;
}

export class PrecipAccumLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-accum-gpu';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  terrainTileRevision = 0;

  private map: maplibregl.Map | null = null;
  private programs = new Map<string, AccumProgramBundle>();
  private terrainProgram: AccumProgramBundle | null = null;
  private unitGridBuf: WebGLBuffer | null = null;
  private unitGridVertCount = 0;
  private terrainQuadBuf: WebGLBuffer | null = null;
  private accumTex: WebGLTexture | null = null;
  private uploadedSig = '';

  private config: PrecipAccumLayerConfig = {
    mode: 'off',
    theme: 'dark',
    grid: null,
  };

  setConfig(next: PrecipAccumLayerConfig): void {
    const prev = this.config;
    const changed =
      prev.mode !== next.mode ||
      prev.step !== next.step ||
      prev.theme !== next.theme ||
      prev.grid !== next.grid;
    this.config = next;
    if (changed) {
      this.terrainTileRevision++;
      this.map?.triggerRepaint();
    }
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.uploadedSig = '';
    withSavedSetupGlState(gl, () => {
      const gridVerts = buildUnitGridMesh(GRID_MESH_DIVS, GRID_MESH_DIVS);
      this.unitGridVertCount = gridVerts.length / 2;
      this.unitGridBuf = gl.createBuffer();
      if (this.unitGridBuf) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.unitGridBuf);
        gl.bufferData(gl.ARRAY_BUFFER, gridVerts, gl.STATIC_DRAW);
      }

      const quadVerts = new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]);
      this.terrainQuadBuf = gl.createBuffer();
      if (this.terrainQuadBuf) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainQuadBuf);
        gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);
      }

      this.accumTex = gl.createTexture();
      if (this.accumTex) {
        gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
    });
  }

  private deleteProgramBundle(gl: WebGL2RenderingContext, bundle: AccumProgramBundle): void {
    if (bundle.vao) gl.deleteVertexArray(bundle.vao);
    gl.deleteProgram(bundle.program);
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const b of this.programs.values()) this.deleteProgramBundle(gl, b);
      if (this.terrainProgram) this.deleteProgramBundle(gl, this.terrainProgram);
      if (this.unitGridBuf) gl.deleteBuffer(this.unitGridBuf);
      if (this.terrainQuadBuf) gl.deleteBuffer(this.terrainQuadBuf);
      if (this.accumTex) gl.deleteTexture(this.accumTex);
    }
    this.programs.clear();
    this.terrainProgram = null;
    this.unitGridBuf = null;
    this.terrainQuadBuf = null;
    this.accumTex = null;
    this.uploadedSig = '';
    this.map = null;
  }

  private getOrCompileProjectionProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): AccumProgramBundle | null {
    if (!this.unitGridBuf) return null;
    const key = `${shaderData.variantName}|${shaderData.define}`;
    const existing = this.programs.get(key);
    if (existing) return existing;
    const vs = buildProjectionVertexSource(shaderData, PROJECTION_VERTEX_BODY);
    const bundle = buildAccumProgramBundle(gl, vs, `PrecipAccumLayer:${key}`, this.unitGridBuf);
    if (bundle) this.programs.set(key, bundle);
    return bundle;
  }

  private getOrCompileTerrainProgram(gl: WebGL2RenderingContext): AccumProgramBundle | null {
    if (!this.terrainQuadBuf) return null;
    if (this.terrainProgram) return this.terrainProgram;
    const bundle = buildAccumProgramBundle(
      gl,
      TERRAIN_TILE_VERTEX_SOURCE,
      'PrecipAccumLayer:terrain',
      this.terrainQuadBuf,
    );
    if (bundle) this.terrainProgram = bundle;
    return bundle;
  }

  private resolveFieldAndMax(
    grid: PrecipAccumGrid,
    mode: Exclude<PrecipAccumMode, 'off'>,
    step: ForecastAccumStep,
  ): { field: Float32Array; maxVal: number } {
    const is6h = typeof step === 'number';
    switch (mode) {
      case 'snow':
        return { field: grid.snowDepthM, maxVal: SNOW_DEPTH_MAX_M };
      case 'snowFcst':
        return { field: grid.snowDepthM, maxVal: is6h ? 0.3048 : 0.9144 };
      case 'iceFcst':
        return { field: grid.rain72Mm, maxVal: is6h ? 12.7 : 25.4 };
      case 'qpfFcst':
        return { field: grid.rain24Mm, maxVal: is6h ? 50.8 : 152.4 };
      case 'qpe24':
        return { field: grid.rain24Mm, maxVal: QPE24_MAX_MM };
      default:
        return { field: grid.rain72Mm, maxVal: QPE72_MAX_MM };
    }
  }

  private ensureAccumTexture(gl: WebGL2RenderingContext): boolean {
    const grid = this.config.grid;
    const mode = this.config.mode;
    const step = this.config.step ?? 'total';
    if (!grid || !this.accumTex || mode === 'off') return false;

    const sig = `${grid.fetchedAtMs}|${mode}|${step}`;
    if (sig === this.uploadedSig) return true;

    const { field, maxVal } = this.resolveFieldAndMax(grid, mode, step);
    const count = grid.rows * grid.cols;
    const rgba = new Uint8Array(count * 4);

    for (let i = 0; i < count; i++) {
      const val = field[i];
      const norm = Number.isFinite(val) ? Math.max(0, Math.min(1, val / maxVal)) : 0;
      const u16 = Math.round(norm * 65535);
      const o = i * 4;
      rgba[o] = (u16 >> 8) & 0xff;
      rgba[o + 1] = u16 & 0xff;
      rgba[o + 3] = 255;
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      grid.cols,
      grid.rows,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      rgba,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    this.uploadedSig = sig;
    return true;
  }

  private bindSharedUniforms(
    gl: WebGL2RenderingContext,
    bundle: AccumProgramBundle,
    grid: PrecipAccumGrid,
  ): void {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
    if (bundle.uAccumTex) gl.uniform1i(bundle.uAccumTex, 0);
    if (bundle.uGridBounds) {
      gl.uniform4f(bundle.uGridBounds, grid.west, grid.south, grid.east, grid.north);
    }
    if (bundle.uGridDims) gl.uniform2f(bundle.uGridDims, grid.cols, grid.rows);
    if (bundle.uIsDark) gl.uniform1f(bundle.uIsDark, this.config.theme === 'dark' ? 1.0 : 0.0);
    const rampKind =
      this.config.mode === 'iceFcst'
        ? 2.0
        : this.config.mode === 'snow' || this.config.mode === 'snowFcst'
          ? 1.0
          : 0.0;
    if (bundle.uRampKind) gl.uniform1f(bundle.uRampKind, rampKind);
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    const grid = this.config.grid;
    if (
      this.config.mode === 'off' ||
      !grid ||
      !this.unitGridBuf ||
      !this.accumTex ||
      gl.isContextLost()
    ) {
      return;
    }
    const proj = args.defaultProjectionData;
    if (!proj) return;
    const bundle = this.getOrCompileProjectionProgram(gl, args.shaderData);
    if (!bundle) return;

    try {
      if (!this.ensureAccumTexture(gl)) return;
      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      uploadProjectionUniforms(gl, bundle.projLocs, proj);
      this.bindSharedUniforms(gl, bundle, grid);
      bindVertexAttr(gl, bundle, this.unitGridBuf);

      const mx0 = (grid.west + 180) / 360;
      const spanX = Math.max(1e-5, (grid.east - grid.west) / 360);
      const my0 = latToMercatorY(grid.north);
      const spanY = Math.max(1e-5, latToMercatorY(grid.south) - my0);
      const shifts = args.shaderData.define.includes('GLOBE') ? [0] : [-1, 0, 1];
      for (const shift of shifts) {
        if (bundle.uMercRect) gl.uniform4f(bundle.uMercRect, mx0 + shift, my0, spanX, spanY);
        gl.drawArrays(gl.TRIANGLES, 0, this.unitGridVertCount);
      }
      if (!bundle.vao && bundle.aUv >= 0) gl.disableVertexAttribArray(bundle.aUv);
    } finally {
      resetCustomLayerGlState(gl);
    }
  }

  renderToTerrainTile(
    gl: WebGL2RenderingContext,
    options: maplibregl.CustomTerrainRenderInput,
  ): void {
    const grid = this.config.grid;
    if (
      this.config.mode === 'off' ||
      !grid ||
      !this.terrainQuadBuf ||
      !this.accumTex ||
      gl.isContextLost()
    ) {
      return;
    }
    const { z: tz, x: tx, y: ty } = options.tileID.canonical;
    const tSpan = 1 / 2 ** tz;
    const tMx0 = tx * tSpan;
    const tMy0 = ty * tSpan;
    const my0 = latToMercatorY(grid.north);
    const my1 = latToMercatorY(grid.south);
    if (my1 < tMy0 || my0 > tMy0 + tSpan) return;

    const spanX = Math.max(1e-5, (grid.east - grid.west) / 360);
    const matchedMx0 = findTerrainTileMercX((grid.west + 180) / 360, spanX, tMx0, tMx0 + tSpan);
    if (matchedMx0 === null) return;

    const bundle = this.getOrCompileTerrainProgram(gl);
    if (!bundle) return;

    try {
      if (!this.ensureAccumTexture(gl)) return;
      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      if (bundle.uTerrainRect) gl.uniform4f(bundle.uTerrainRect, tMx0, tMy0, tSpan, tSpan);
      if (bundle.uMercRect) {
        gl.uniform4f(bundle.uMercRect, matchedMx0, my0, spanX, Math.max(1e-5, my1 - my0));
      }
      this.bindSharedUniforms(gl, bundle, grid);
      bindVertexAttr(gl, bundle, this.terrainQuadBuf);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      if (!bundle.vao && bundle.aUv >= 0) gl.disableVertexAttribArray(bundle.aUv);
    } finally {
      resetCustomLayerGlState(gl);
    }
  }
}
