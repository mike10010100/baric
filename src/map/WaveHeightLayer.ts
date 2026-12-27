import * as maplibregl from 'maplibre-gl';
import { WAVE_COLOR_MAX_M } from '../providers/overlayMeta';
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
import type { MarineGrid, ResolvedTheme } from '../types/radar';

const GRID_MESH_DIVS = 28; // Smoothly wraps across MapLibre's spherical 3D Globe
const EARTH_MAX_LAT = 85.05112878;

function latToMercatorY(latDeg: number): number {
  const clamped = Math.max(-EARTH_MAX_LAT, Math.min(EARTH_MAX_LAT, latDeg));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) * 0.5;
}

const PROJECTION_VERTEX_BODY = `
in vec2 a_uv;
uniform vec4 u_mercRect; // (mx0, my0, spanX, spanY)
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
uniform vec4 u_mercRect;    // wave grid (mx0, my0, spanX, spanY)
uniform vec4 u_terrainRect; // terrain tile (tMx0, tMy0, tSpanX, tSpanY)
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

uniform sampler2D u_waveTex;
uniform vec4 u_gridBounds; // (west, south, east, north) in degrees (east may exceed 180)
uniform vec2 u_gridDims;   // (cols, rows)
uniform float u_isDark;
uniform float u_opacity;

const float PI = 3.141592653589793;
const float WAVE_MAX_M = ${WAVE_COLOR_MAX_M.toFixed(2)};

vec3 waveColorRamp(float hMeters) {
  float t = clamp(hMeters / WAVE_MAX_M, 0.0, 1.0);
  // Nautical WaveWatch-calibrated ramp matching WAVE_GRADIENT_CSS:
  // 0.0m deep slate-teal -> 0.75m cyan -> 1.5m emerald -> 2.5m lime-gold -> 3.5m amber -> 5.0m coral-red -> 7.0m magenta
  vec3 c0 = vec3(0.071, 0.337, 0.502); // #125680 (0.0 m)
  vec3 c1 = vec3(0.055, 0.647, 0.914); // #0ea5e9 (0.75 m)
  vec3 c2 = vec3(0.063, 0.725, 0.506); // #10b981 (1.5 m)
  vec3 c3 = vec3(0.745, 0.878, 0.204); // #bee034 (2.5 m)
  vec3 c4 = vec3(0.961, 0.620, 0.043); // #f59e0b (3.5 m)
  vec3 c5 = vec3(0.957, 0.247, 0.369); // #f43f5e (5.0 m)
  vec3 c6 = vec3(0.753, 0.149, 0.827); // #c026d3 (7.0 m+)

  if (t < 0.107) return mix(c0, c1, t / 0.107);
  if (t < 0.214) return mix(c1, c2, (t - 0.107) / 0.107);
  if (t < 0.357) return mix(c2, c3, (t - 0.214) / 0.143);
  if (t < 0.500) return mix(c3, c4, (t - 0.357) / 0.143);
  if (t < 0.714) return mix(c4, c5, (t - 0.500) / 0.214);
  return mix(c5, c6, (t - 0.714) / 0.286);
}

void main() {
  // Exact inverse Web Mercator -> (lon, lat) guarantees 0.00° shoreline alignment at all zooms!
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

  // Sample texel centers cleanly so cell (0,0) maps strictly to (west, south)
  vec2 uv = (vec2(fx, fy) * (u_gridDims - 1.0) + 0.5) / u_gridDims;
  vec4 raw = texture(u_waveTex, uv);

  // Feathered coastal land mask: keeps coastal shorelines tight with zero inland bleed!
  float waterAlpha = smoothstep(0.30, 0.62, raw.a);
  if (waterAlpha <= 0.005) {
    discard;
  }

  // Un-premultiply wave height so coastal water never falsely fades down toward calm 0 ft blue!
  float normH = clamp(raw.r / max(0.001, raw.a), 0.0, 1.0);
  float hMeters = normH * WAVE_MAX_M;

  vec3 col = waveColorRamp(hMeters);

  // Subtle translucent marine grading: calm water stays understated; rough seas read boldly
  float baseAlpha = u_isDark > 0.5
    ? mix(0.46, 0.76, smoothstep(0.0, 0.55, normH))
    : mix(0.42, 0.72, smoothstep(0.0, 0.55, normH));

  // Soft viewport edge feather only when not covering full 360° globe
  float edgeFeather = 1.0;
  if (lonSpan < 350.0) {
    edgeFeather *= smoothstep(0.0, 0.025, fx) * smoothstep(1.0, 0.975, fx);
  }
  edgeFeather *= smoothstep(0.0, 0.025, fy) * smoothstep(1.0, 0.975, fy);

  float alpha = waterAlpha * baseAlpha * edgeFeather * u_opacity;
  if (alpha <= 0.005) {
    discard;
  }

  // Subtle nautical elevation contour whisper every 1.0 m so swell gradients pop crisply
  float contourPhase = fract(hMeters);
  float contourLine = smoothstep(0.95, 0.99, contourPhase) + smoothstep(0.05, 0.01, contourPhase);
  col = mix(col, vec3(1.0), contourLine * 0.08 * smoothstep(0.08, 0.25, normH));

  fragColor = vec4(col * alpha, alpha);
}
`;

interface WaveProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  aUv: number;
  projLocs: ProjectionUniformLocations;
  uMercRect: WebGLUniformLocation | null;
  uTerrainRect: WebGLUniformLocation | null;
  uWaveTex: WebGLUniformLocation | null;
  uGridBounds: WebGLUniformLocation | null;
  uGridDims: WebGLUniformLocation | null;
  uIsDark: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
}

function buildWaveProgramBundle(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  label: string,
  meshBuf: WebGLBuffer,
): WaveProgramBundle | null {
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
    uWaveTex: gl.getUniformLocation(program, 'u_waveTex'),
    uGridBounds: gl.getUniformLocation(program, 'u_gridBounds'),
    uGridDims: gl.getUniformLocation(program, 'u_gridDims'),
    uIsDark: gl.getUniformLocation(program, 'u_isDark'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
  };
}

export interface WaveLayerConfig {
  enabled: boolean;
  theme: ResolvedTheme;
  grid: MarineGrid | null;
  hourFloat: number;
  opacity?: number;
}

/**
 * Custom WebGL2 Marine Significant Wave Height Layer.
 *
 * - Renders smooth nautical wave-height fields across global oceans & all 5 Great Lakes.
 * - Uses premultiplied wave heights (`height * validMask`) and un-premultiplies in GLSL so
 *   coastal waves keep true height right up to the shoreline with zero land bleed!
 * - Supports 2D Mercator, spherical 3D Globe, and 3D Terrain draping (`renderToTerrainTile`).
 */
export class WaveHeightLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-waves-gpu';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  terrainTileRevision = 0;

  private map: maplibregl.Map | null = null;
  private programs = new Map<string, WaveProgramBundle>();
  private terrainProgram: WaveProgramBundle | null = null;
  private unitGridBuf: WebGLBuffer | null = null;
  private unitGridVertCount = 0;
  private terrainQuadBuf: WebGLBuffer | null = null;
  private waveTex: WebGLTexture | null = null;
  private uploadedSig = '';

  private config: WaveLayerConfig = {
    enabled: false,
    theme: 'dark',
    grid: null,
    hourFloat: 0,
    opacity: 1,
  };

  setConfig(next: WaveLayerConfig): void {
    const prev = this.config;
    const changed =
      prev.enabled !== next.enabled ||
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

      this.waveTex = gl.createTexture();
      if (this.waveTex) {
        gl.bindTexture(gl.TEXTURE_2D, this.waveTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
    });
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const bundle of this.programs.values()) {
        if (bundle.vao) gl.deleteVertexArray(bundle.vao);
        gl.deleteProgram(bundle.program);
      }
      if (this.terrainProgram) {
        if (this.terrainProgram.vao) gl.deleteVertexArray(this.terrainProgram.vao);
        gl.deleteProgram(this.terrainProgram.program);
      }
      if (this.unitGridBuf) gl.deleteBuffer(this.unitGridBuf);
      if (this.terrainQuadBuf) gl.deleteBuffer(this.terrainQuadBuf);
      if (this.waveTex) gl.deleteTexture(this.waveTex);
    }
    this.programs.clear();
    this.terrainProgram = null;
    this.unitGridBuf = null;
    this.terrainQuadBuf = null;
    this.waveTex = null;
    this.uploadedSig = '';
    this.map = null;
  }

  private getOrCompileProjectionProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): WaveProgramBundle | null {
    if (!this.unitGridBuf) return null;
    const key = `${shaderData.variantName}|${shaderData.define}`;
    const existing = this.programs.get(key);
    if (existing) return existing;
    const vs = buildProjectionVertexSource(shaderData, PROJECTION_VERTEX_BODY);
    const bundle = buildWaveProgramBundle(gl, vs, `WaveHeightLayer:${key}`, this.unitGridBuf);
    if (bundle) this.programs.set(key, bundle);
    return bundle;
  }

  private getOrCompileTerrainProgram(gl: WebGL2RenderingContext): WaveProgramBundle | null {
    if (!this.terrainQuadBuf) return null;
    if (this.terrainProgram) return this.terrainProgram;
    const bundle = buildWaveProgramBundle(
      gl,
      TERRAIN_TILE_VERTEX_SOURCE,
      'WaveHeightLayer:terrain',
      this.terrainQuadBuf,
    );
    if (bundle) this.terrainProgram = bundle;
    return bundle;
  }

  private ensureWaveTexture(gl: WebGL2RenderingContext): boolean {
    const grid = this.config.grid;
    if (!grid || !grid.hasWaterData || !this.waveTex) return false;

    const hourQ = Math.round(
      Math.max(0, Math.min(Math.max(0, grid.hours - 1), this.config.hourFloat)) * 4,
    );
    const sig = `${grid.fetchedAtMs}|${grid.west},${grid.south},${grid.east},${grid.north}|${grid.cols}x${grid.rows}|${hourQ}`;
    if (sig === this.uploadedSig) return true;

    const hourFloat = hourQ / 4;
    const h0 = Math.floor(hourFloat);
    const h1 = Math.min(grid.hours - 1, h0 + 1);
    const hf = hourFloat - h0;
    const count = grid.rows * grid.cols;
    const rgba = new Uint8Array(count * 4);

    for (let i = 0; i < count; i++) {
      const a = grid.waveHeightM[h0 * count + i];
      const b = grid.waveHeightM[h1 * count + i];
      const aOk = Number.isFinite(a);
      const bOk = Number.isFinite(b);
      if (!aOk && !bOk) continue; // rgba stays [0,0,0,0] on land

      const wh = aOk && bOk ? a + (b - a) * hf : aOk ? a : b;
      const normH = Math.max(0, Math.min(1, wh / WAVE_COLOR_MAX_M));

      const swA = grid.swellHeightM[h0 * count + i];
      const swB = grid.swellHeightM[h1 * count + i];
      const sw =
        Number.isFinite(swA) && Number.isFinite(swB)
          ? swA + (swB - swA) * hf
          : Number.isFinite(swA)
            ? swA
            : 0;
      const normSw = Math.max(0, Math.min(1, sw / WAVE_COLOR_MAX_M));

      const o = i * 4;
      rgba[o] = Math.round(normH * 255);
      rgba[o + 1] = Math.round(normSw * 255);
      rgba[o + 2] = 0;
      rgba[o + 3] = 255;
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.waveTex);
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
    bundle: WaveProgramBundle,
    grid: MarineGrid,
  ): void {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.waveTex);
    if (bundle.uWaveTex) gl.uniform1i(bundle.uWaveTex, 0);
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
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    const grid = this.config.grid;
    if (
      !this.config.enabled ||
      !grid ||
      !grid.hasWaterData ||
      !this.unitGridBuf ||
      !this.waveTex ||
      gl.isContextLost()
    ) {
      return;
    }
    const proj = args.defaultProjectionData;
    if (!proj) return;

    const bundle = this.getOrCompileProjectionProgram(gl, args.shaderData);
    if (!bundle) return;

    try {
      if (!this.ensureWaveTexture(gl)) return;

      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      uploadProjectionUniforms(gl, bundle.projLocs, proj);
      this.bindSharedUniforms(gl, bundle, grid);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.unitGridBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      const mx0 = (grid.west + 180) / 360;
      const spanX = Math.max(1e-5, (grid.east - grid.west) / 360);
      const my0 = latToMercatorY(grid.north);
      const my1 = latToMercatorY(grid.south);
      const spanY = Math.max(1e-5, my1 - my0);

      // Draw across primary world + Antimeridian wrap copies when viewing across ±180°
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
      !grid.hasWaterData ||
      !this.terrainQuadBuf ||
      !this.waveTex ||
      gl.isContextLost()
    ) {
      return;
    }

    const { z: tz, x: tx, y: ty } = options.tileID.canonical;
    const tn = 2 ** tz;
    const tSpan = 1 / tn;
    const tMx0 = tx * tSpan;
    const tMy0 = ty * tSpan;
    const tMx1 = tMx0 + tSpan;
    const tMy1 = tMy0 + tSpan;

    const my0 = latToMercatorY(grid.north);
    const my1 = latToMercatorY(grid.south);
    if (my1 < tMy0 || my0 > tMy1) return;

    const mx0Base = (grid.west + 180) / 360;
    const spanX = Math.max(1e-5, (grid.east - grid.west) / 360);

    // Pick world copy intersecting this terrain tile
    let matchedMx0: number | null = null;
    for (const shift of [-1, 0, 1]) {
      const cx0 = mx0Base + shift;
      const cx1 = cx0 + spanX;
      if (cx1 >= tMx0 && cx0 <= tMx1) {
        matchedMx0 = cx0;
        break;
      }
    }
    if (matchedMx0 === null) return;

    const bundle = this.getOrCompileTerrainProgram(gl);
    if (!bundle) return;

    try {
      if (!this.ensureWaveTexture(gl)) return;

      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      if (bundle.uTerrainRect) {
        gl.uniform4f(bundle.uTerrainRect, tMx0, tMy0, tSpan, tSpan);
      }
      if (bundle.uMercRect) {
        gl.uniform4f(bundle.uMercRect, matchedMx0, my0, spanX, Math.max(1e-5, my1 - my0));
      }
      this.bindSharedUniforms(gl, bundle, grid);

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
