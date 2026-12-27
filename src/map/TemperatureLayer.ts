import type * as maplibregl from 'maplibre-gl';
import { DEWPOINT_MAX_C, DEWPOINT_MIN_C, TEMP_MAX_C, TEMP_MIN_C } from '../providers/overlayMeta';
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
import type { ResolvedTheme, TempOverlayField, TemperatureGrid } from '../types/radar';

const GRID_MESH_DIVS = 28;
const EARTH_MAX_LAT = 85.05112878;
const TEMP_SPAN_C = TEMP_MAX_C - TEMP_MIN_C;
const DEWPOINT_SPAN_C = DEWPOINT_MAX_C - DEWPOINT_MIN_C;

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

uniform sampler2D u_tempTex;
uniform vec4 u_gridBounds;
uniform vec2 u_gridDims;
uniform float u_isDark;
uniform float u_opacity;
uniform float u_isDewpoint;

const float PI = 3.141592653589793;
const float T_MIN = ${TEMP_MIN_C.toFixed(1)};
const float T_SPAN = ${TEMP_SPAN_C.toFixed(1)};
const float DP_MIN = ${DEWPOINT_MIN_C.toFixed(1)};
const float DP_SPAN = ${DEWPOINT_SPAN_C.toFixed(1)};

vec3 dewpointColorRamp(float dpC) {
  float t = clamp((dpC - DP_MIN) / DP_SPAN, 0.0, 1.0);
  // Matches DEWPOINT_GRADIENT_CSS:
  // -10C slate -> 0C sand -> 8C crisp sky -> 14C comfortable teal
  // -> 18C noticeable green -> 21C muggy gold -> 25C oppressive orange -> 30C+ sweltering magenta
  vec3 c0 = vec3(0.392, 0.455, 0.545); // #64748b (-10C)
  vec3 c1 = vec3(0.659, 0.635, 0.620); // #a8a29e (  0C)
  vec3 c2 = vec3(0.220, 0.741, 0.973); // #38bdf8 (  8C)
  vec3 c3 = vec3(0.078, 0.722, 0.651); // #14b8a6 ( 14C)
  vec3 c4 = vec3(0.133, 0.773, 0.369); // #22c55e ( 18C)
  vec3 c5 = vec3(0.918, 0.702, 0.031); // #eab308 ( 21C)
  vec3 c6 = vec3(0.976, 0.451, 0.086); // #f97316 ( 25C)
  vec3 c7 = vec3(0.851, 0.275, 0.937); // #d946ef ( 30C+)

  if (t < 0.25) return mix(c0, c1, t / 0.25);
  if (t < 0.45) return mix(c1, c2, (t - 0.25) / 0.20);
  if (t < 0.60) return mix(c2, c3, (t - 0.45) / 0.15);
  if (t < 0.70) return mix(c3, c4, (t - 0.60) / 0.10);
  if (t < 0.78) return mix(c4, c5, (t - 0.70) / 0.08);
  if (t < 0.88) return mix(c5, c6, (t - 0.78) / 0.10);
  return mix(c6, c7, (t - 0.88) / 0.12);
}

vec3 tempColorRamp(float tempC) {
  float t = clamp((tempC - T_MIN) / T_SPAN, 0.0, 1.0);
  // Perceptually balanced meteorological thermal ramp matching TEMP_GRADIENT_CSS:
  // -35C violet -> -20C indigo -> -10C blue -> 0C freezing cyan -> 10C emerald
  // -> 18C lime -> 24C gold -> 30C orange -> 37C crimson -> 45C+ magenta
  vec3 c0 = vec3(0.298, 0.114, 0.584); // #4c1d95 (-35C)
  vec3 c1 = vec3(0.263, 0.220, 0.792); // #4338ca (-20C)
  vec3 c2 = vec3(0.145, 0.388, 0.922); // #2563eb (-10C)
  vec3 c3 = vec3(0.024, 0.714, 0.831); // #06b6d4 (  0C / 32F freezing)
  vec3 c4 = vec3(0.063, 0.725, 0.506); // #10b981 ( 10C / 50F)
  vec3 c5 = vec3(0.518, 0.800, 0.086); // #84cc16 ( 18C / 64F)
  vec3 c6 = vec3(0.980, 0.800, 0.082); // #facc15 ( 24C / 75F)
  vec3 c7 = vec3(0.976, 0.451, 0.086); // #f97316 ( 30C / 86F)
  vec3 c8 = vec3(0.937, 0.267, 0.267); // #ef4444 ( 37C / 99F)
  vec3 c9 = vec3(0.851, 0.275, 0.937); // #d946ef ( 45C+)

  if (t < 0.1875) return mix(c0, c1, t / 0.1875);
  if (t < 0.3125) return mix(c1, c2, (t - 0.1875) / 0.125);
  if (t < 0.4375) return mix(c2, c3, (t - 0.3125) / 0.125);
  if (t < 0.5625) return mix(c3, c4, (t - 0.4375) / 0.125);
  if (t < 0.6625) return mix(c4, c5, (t - 0.5625) / 0.100);
  if (t < 0.7375) return mix(c5, c6, (t - 0.6625) / 0.075);
  if (t < 0.8125) return mix(c6, c7, (t - 0.7375) / 0.075);
  if (t < 0.9000) return mix(c7, c8, (t - 0.8125) / 0.0875);
  return mix(c8, c9, (t - 0.9000) / 0.100);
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

  if (fx < 0.0 || fx > 1.0 || fy < 0.0 || fy > 1.0) {
    discard;
  }

  vec2 uv = (vec2(fx, fy) * (u_gridDims - 1.0) + 0.5) / u_gridDims;
  vec4 raw = texture(u_tempTex, uv);
  if (raw.a <= 0.1) {
    discard;
  }

  // Reconstruct 16-bit precision value packed across R (high) + G (low) channels
  float normT = clamp(
    (raw.r * 255.0 * 256.0 + raw.g * 255.0) / (65535.0 * max(raw.a, 0.001)),
    0.0,
    1.0
  );
  float valC = u_isDewpoint > 0.5 ? (DP_MIN + normT * DP_SPAN) : (T_MIN + normT * T_SPAN);
  vec3 col = u_isDewpoint > 0.5 ? dewpointColorRamp(valC) : tempColorRamp(valC);

  // Subtle translucent wash so roads, terrain, radar, and city labels stay crystal clear
  float baseAlpha = u_isDark > 0.5 ? 0.44 : 0.36;

  // Highlight 0C / 32F freezing isotherm in Temp mode, or 18.3C / 65F muggy line in Dew Point mode
  float keyRef = u_isDewpoint > 0.5 ? 18.33 : 0.0;
  float keyDist = abs(valC - keyRef);
  float keyLine = 1.0 - smoothstep(0.12, 0.42, keyDist);
  vec3 keyTint = u_isDewpoint > 0.5 ? vec3(0.95, 0.99, 0.85) : vec3(0.88, 0.98, 1.0);
  col = mix(col, keyTint, keyLine * 0.42);
  baseAlpha = max(baseAlpha, keyLine * 0.58);

  // Whisper-thin 5°C contour lines so local gradients and drylines read immediately
  float isoPhase = fract((valC + 40.0) / 5.0);
  float isoLine = smoothstep(0.955, 0.99, isoPhase) + smoothstep(0.045, 0.01, isoPhase);
  col = mix(col, u_isDark > 0.5 ? vec3(1.0) : vec3(0.08, 0.12, 0.18), isoLine * 0.09);

  float edgeFeather = 1.0;
  if (lonSpan < 350.0) {
    edgeFeather *= smoothstep(0.0, 0.03, fx) * smoothstep(1.0, 0.97, fx);
  }
  edgeFeather *= smoothstep(0.0, 0.03, fy) * smoothstep(1.0, 0.97, fy);

  float alpha = baseAlpha * edgeFeather * u_opacity;
  if (alpha <= 0.005) {
    discard;
  }

  fragColor = vec4(col * alpha, alpha);
}
`;

interface TempProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  aUv: number;
  projLocs: ProjectionUniformLocations;
  uMercRect: WebGLUniformLocation | null;
  uTerrainRect: WebGLUniformLocation | null;
  uTempTex: WebGLUniformLocation | null;
  uGridBounds: WebGLUniformLocation | null;
  uGridDims: WebGLUniformLocation | null;
  uIsDark: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
  uIsDewpoint: WebGLUniformLocation | null;
}

function buildTempProgramBundle(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  label: string,
  meshBuf: WebGLBuffer,
): TempProgramBundle | null {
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
    uTempTex: gl.getUniformLocation(program, 'u_tempTex'),
    uGridBounds: gl.getUniformLocation(program, 'u_gridBounds'),
    uGridDims: gl.getUniformLocation(program, 'u_gridDims'),
    uIsDark: gl.getUniformLocation(program, 'u_isDark'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
    uIsDewpoint: gl.getUniformLocation(program, 'u_isDewpoint'),
  };
}

function findTerrainTileMercX(
  mx0Base: number,
  spanX: number,
  tMx0: number,
  tMx1: number,
): number | null {
  for (const shift of [-1, 0, 1]) {
    const cx0 = mx0Base + shift;
    if (cx0 + spanX >= tMx0 && cx0 <= tMx1) return cx0;
  }
  return null;
}

function bindVertexAttr(
  gl: WebGL2RenderingContext,
  bundle: TempProgramBundle,
  buf: WebGLBuffer,
): void {
  if (bundle.vao) {
    gl.bindVertexArray(bundle.vao);
  } else if (bundle.aUv >= 0) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(bundle.aUv);
    gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
  }
}

export interface TemperatureLayerConfig {
  enabled: boolean;
  field?: TempOverlayField;
  theme: ResolvedTheme;
  grid: TemperatureGrid | null;
  hourFloat: number;
  opacity?: number;
}

/**
 * Custom WebGL2 Surface 2 m Temperature Gradient Layer.
 *
 * - Renders smooth 16-bit-packed GPU temperature fields with subtle 5°C gradient contours
 *   and a crisp 32°F / 0°C freezing line highlight.
 * - Supports 2D Mercator, spherical 3D Globe, and 3D Terrain draping (`renderToTerrainTile`).
 */
export class TemperatureLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-temp-gpu';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  terrainTileRevision = 0;

  private map: maplibregl.Map | null = null;
  private programs = new Map<string, TempProgramBundle>();
  private terrainProgram: TempProgramBundle | null = null;
  private unitGridBuf: WebGLBuffer | null = null;
  private unitGridVertCount = 0;
  private terrainQuadBuf: WebGLBuffer | null = null;
  private tempTex: WebGLTexture | null = null;
  private uploadedSig = '';

  private config: TemperatureLayerConfig = {
    enabled: false,
    field: 'temp',
    theme: 'dark',
    grid: null,
    hourFloat: 0,
    opacity: 1,
  };

  setConfig(next: TemperatureLayerConfig): void {
    const prev = this.config;
    const changed =
      prev.enabled !== next.enabled ||
      (prev.field ?? 'temp') !== (next.field ?? 'temp') ||
      prev.theme !== next.theme ||
      prev.grid !== next.grid ||
      Math.abs(prev.hourFloat - next.hourFloat) > 0.02 ||
      (prev.opacity ?? 1) !== (next.opacity ?? 1);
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

      this.tempTex = gl.createTexture();
      if (this.tempTex) {
        gl.bindTexture(gl.TEXTURE_2D, this.tempTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
    });
  }

  private deleteProgramBundle(gl: WebGL2RenderingContext, bundle: TempProgramBundle): void {
    if (bundle.vao) gl.deleteVertexArray(bundle.vao);
    gl.deleteProgram(bundle.program);
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const bundle of this.programs.values()) this.deleteProgramBundle(gl, bundle);
      if (this.terrainProgram) this.deleteProgramBundle(gl, this.terrainProgram);
      if (this.unitGridBuf) gl.deleteBuffer(this.unitGridBuf);
      if (this.terrainQuadBuf) gl.deleteBuffer(this.terrainQuadBuf);
      if (this.tempTex) gl.deleteTexture(this.tempTex);
    }
    this.programs.clear();
    this.terrainProgram = null;
    this.unitGridBuf = null;
    this.terrainQuadBuf = null;
    this.tempTex = null;
    this.uploadedSig = '';
    this.map = null;
  }

  private getOrCompileProjectionProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): TempProgramBundle | null {
    if (!this.unitGridBuf) return null;
    const key = `${shaderData.variantName}|${shaderData.define}`;
    const existing = this.programs.get(key);
    if (existing) return existing;
    const vs = buildProjectionVertexSource(shaderData, PROJECTION_VERTEX_BODY);
    const bundle = buildTempProgramBundle(gl, vs, `TemperatureLayer:${key}`, this.unitGridBuf);
    if (bundle) this.programs.set(key, bundle);
    return bundle;
  }

  private getOrCompileTerrainProgram(gl: WebGL2RenderingContext): TempProgramBundle | null {
    if (!this.terrainQuadBuf) return null;
    if (this.terrainProgram) return this.terrainProgram;
    const bundle = buildTempProgramBundle(
      gl,
      TERRAIN_TILE_VERTEX_SOURCE,
      'TemperatureLayer:terrain',
      this.terrainQuadBuf,
    );
    if (bundle) this.terrainProgram = bundle;
    return bundle;
  }

  private ensureTempTexture(gl: WebGL2RenderingContext): boolean {
    const grid = this.config.grid;
    if (!grid || !grid.hasData || !this.tempTex) return false;

    const field: TempOverlayField = this.config.field ?? 'temp';
    const srcArr = field === 'dewpoint' ? grid.dewpointC : grid.tempC;
    if (!srcArr) return false;

    const minC = field === 'dewpoint' ? DEWPOINT_MIN_C : TEMP_MIN_C;
    const spanC = field === 'dewpoint' ? DEWPOINT_SPAN_C : TEMP_SPAN_C;

    const hourQ = Math.round(
      Math.max(0, Math.min(Math.max(0, grid.hours - 1), this.config.hourFloat)) * 4,
    );
    const sig = `${field}|${grid.fetchedAtMs}|${grid.west},${grid.south},${grid.east},${grid.north}|${grid.cols}x${grid.rows}|${hourQ}`;
    if (sig === this.uploadedSig) return true;

    const hourFloat = hourQ / 4;
    const h0 = Math.floor(hourFloat);
    const h1 = Math.min(grid.hours - 1, h0 + 1);
    const hf = hourFloat - h0;
    const count = grid.rows * grid.cols;
    const rgba = new Uint8Array(count * 4);

    for (let i = 0; i < count; i++) {
      const a = srcArr[h0 * count + i];
      const b = srcArr[h1 * count + i];
      const aOk = Number.isFinite(a);
      const bOk = Number.isFinite(b);
      if (!aOk && !bOk) continue;

      const valC = aOk && bOk ? a + (b - a) * hf : aOk ? a : b;
      const norm = Math.max(0, Math.min(1, (valC - minC) / spanC));
      const u16 = Math.round(norm * 65535);
      const o = i * 4;
      rgba[o] = (u16 >> 8) & 0xff;
      rgba[o + 1] = u16 & 0xff;
      rgba[o + 2] = 0;
      rgba[o + 3] = 255;
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tempTex);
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
    bundle: TempProgramBundle,
    grid: TemperatureGrid,
  ): void {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tempTex);
    if (bundle.uTempTex) gl.uniform1i(bundle.uTempTex, 0);
    if (bundle.uGridBounds) {
      gl.uniform4f(bundle.uGridBounds, grid.west, grid.south, grid.east, grid.north);
    }
    if (bundle.uGridDims) {
      gl.uniform2f(bundle.uGridDims, grid.cols, grid.rows);
    }
    if (bundle.uIsDark) {
      gl.uniform1f(bundle.uIsDark, this.config.theme === 'dark' ? 1.0 : 0.0);
    }
    if (bundle.uOpacity) {
      gl.uniform1f(bundle.uOpacity, this.config.opacity ?? 1.0);
    }
    if (bundle.uIsDewpoint) {
      gl.uniform1f(bundle.uIsDewpoint, this.config.field === 'dewpoint' ? 1.0 : 0.0);
    }
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    const grid = this.config.grid;
    if (
      !this.config.enabled ||
      !grid ||
      !grid.hasData ||
      !this.unitGridBuf ||
      !this.tempTex ||
      gl.isContextLost()
    ) {
      return;
    }
    const proj = args.defaultProjectionData;
    if (!proj) return;

    const bundle = this.getOrCompileProjectionProgram(gl, args.shaderData);
    if (!bundle) return;

    try {
      if (!this.ensureTempTexture(gl)) return;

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
      const my1 = latToMercatorY(grid.south);
      const spanY = Math.max(1e-5, my1 - my0);

      const isGlobe = args.shaderData.define.includes('GLOBE');
      const shifts = isGlobe ? [0] : [-1, 0, 1];
      for (const shift of shifts) {
        if (bundle.uMercRect) {
          gl.uniform4f(bundle.uMercRect, mx0 + shift, my0, spanX, spanY);
        }
        gl.drawArrays(gl.TRIANGLES, 0, this.unitGridVertCount);
      }

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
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
      !this.config.enabled ||
      !grid ||
      !grid.hasData ||
      !this.terrainQuadBuf ||
      !this.tempTex ||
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
      if (!this.ensureTempTexture(gl)) return;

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
