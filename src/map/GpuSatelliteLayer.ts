import * as maplibregl from 'maplibre-gl';
import {
  SATELLITE_LAYERS,
  buildSatCacheKey,
  buildSatelliteSlotKey,
  bumpSatelliteFetchGeneration,
  ensureSatelliteCatalog,
  getCachedSatTile,
  onSatelliteCatalogUpdate,
  requestSatTileAsync,
  type ActiveSatelliteMode,
} from '../providers/satellite';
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
import {
  SAT_MAX_ADVECT_UV,
  SAT_WIND_MAX_MS,
  computeSatelliteAdvectFactor,
  packSatelliteWindTexture,
} from '../providers/satelliteWind';
import type { ResolvedTheme, SatelliteMode, TimelineFrame, WindGrid } from '../types/radar';

const TILE_PX = 256;
const TILE_GRID_DIVS = 8; // 8x8 subdivided mesh curves seamlessly around MapLibre's 3D Globe
const MAX_GPU_TEXTURES = 220;

const PROJECTION_VERTEX_BODY = `
in vec2 a_uv;
uniform vec4 u_tileRect; // (mx0, my0, spanX, spanY)
out vec2 v_uv;
out vec2 v_merc;

void main() {
  v_uv = a_uv;
  vec2 merc = u_tileRect.xy + a_uv * u_tileRect.zw;
  v_merc = merc;
  gl_Position = projectTile(merc);
}
`;

const TERRAIN_TILE_VERTEX_SOURCE = `#version 300 es
precision highp float;
in vec2 a_uv;
uniform vec4 u_tileRect;    // satellite tile (mx0, my0, spanX, spanY) in Mercator [0..1]
uniform vec4 u_terrainRect; // terrain tile (tMx0, tMy0, tSpanX, tSpanY) in Mercator [0..1]
out vec2 v_uv;
out vec2 v_merc;

void main() {
  v_uv = a_uv;
  vec2 merc = u_tileRect.xy + a_uv * u_tileRect.zw;
  v_merc = merc;
  vec2 rel = (merc - u_terrainRect.xy) / u_terrainRect.zw;
  gl_Position = vec4(rel.x * 2.0 - 1.0, 1.0 - rel.y * 2.0, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_merc;
out vec4 fragColor;

uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform sampler2D u_windTex;   // tiny 6x6 RGBA 500/700 hPa cloud-steering wind texture (144 bytes!)
uniform vec4 u_uvRectA;        // (u0, v0, du, dv) supports crisp parent-tile fallback with zero holes!
uniform vec4 u_uvRectB;
uniform vec4 u_windBounds;     // (west, south, east, north) in degrees
uniform vec2 u_windDims;       // (cols, rows) e.g. (6.0, 6.0)
uniform float u_hasWind;       // 1.0 when valid steering wind texture is bound
uniform float u_advectFactor;  // (dtSec * 2^z) / EARTH_CIRCUMFERENCE_M
uniform float u_blendT;
uniform float u_opacity;

const float PI = 3.141592653589793;
const float WIND_MAX_MS = ${SAT_WIND_MAX_MS.toFixed(1)};
const float MAX_ADVECT_UV = ${SAT_MAX_ADVECT_UV.toFixed(4)};

vec2 sampleCloudFlowUv() {
  if (u_hasWind < 0.5 || u_advectFactor <= 0.0) {
    return vec2(0.0);
  }
  float mx = fract(v_merc.x);
  float my = clamp(v_merc.y, 0.001, 0.999);
  float lon = mx * 360.0 - 180.0;
  if (lon < u_windBounds.x - 180.0) lon += 360.0;
  else if (lon > u_windBounds.z + 180.0) lon -= 360.0;

  float latRad = atan(sinh(PI * (1.0 - 2.0 * my)));
  float lat = degrees(latRad);

  float lonSpan = max(0.001, u_windBounds.z - u_windBounds.x);
  float latSpan = max(0.001, u_windBounds.w - u_windBounds.y);
  float fx = (lon - u_windBounds.x) / lonSpan;
  float fy = (lat - u_windBounds.y) / latSpan;

  // Smoothly feather advection to 0 at the outer boundary of the 6x6 wind grid
  float edgeMask =
    smoothstep(0.0, 0.04, fx) * smoothstep(1.0, 0.96, fx) *
    smoothstep(0.0, 0.04, fy) * smoothstep(1.0, 0.96, fy);
  if (edgeMask <= 0.001) {
    return vec2(0.0);
  }

  vec2 windUv = (vec2(clamp(fx, 0.0, 1.0), clamp(fy, 0.0, 1.0)) * (u_windDims - 1.0) + 0.5) / u_windDims;
  vec4 wSample = texture(u_windTex, windUv);
  float valid = wSample.a * edgeMask;
  if (valid <= 0.001) {
    return vec2(0.0);
  }

  // Exact inverse of encodeWindByte: byte 128 -> 0.0 m/s
  vec2 windMs = ((wSample.rg * 255.0 - 128.0) / 127.0) * WIND_MAX_MS * valid;
  float cosLat = max(0.15, cos(latRad));
  // Web Mercator / texture Y grows southward while meteorological v grows northward
  vec2 flowUv = vec2(windMs.x, -windMs.y) * (u_advectFactor / cosLat);
  float mag = length(flowUv);
  if (mag > MAX_ADVECT_UV) {
    flowUv *= (MAX_ADVECT_UV / mag);
  }
  return flowUv;
}

void main() {
  if (u_blendT <= 0.002) {
    vec2 uvA = u_uvRectA.xy + v_uv * u_uvRectA.zw;
    vec4 rawA = texture(u_texA, uvA);
    vec4 pOut = vec4(rawA.rgb * rawA.a, rawA.a) * u_opacity;
    if (pOut.a < 0.008) {
      discard;
    }
    fragColor = pOut;
    return;
  }

  vec2 flowUv = sampleCloudFlowUv();
  // Clamp inside [0.002..0.998] BEFORE mapping through u_uvRectA/B so cropped ancestor tiles never bleed
  vec2 advUvA = clamp(v_uv - flowUv * u_blendT, vec2(0.002), vec2(0.998));
  vec2 advUvB = clamp(v_uv + flowUv * (1.0 - u_blendT), vec2(0.002), vec2(0.998));

  vec4 rawA = texture(u_texA, u_uvRectA.xy + advUvA * u_uvRectA.zw);
  vec4 rawB = texture(u_texB, u_uvRectB.xy + advUvB * u_uvRectB.zw);
  // Premultiply before blending so clear-sky (a=0) never creates dark gray halos around clouds
  vec4 pA = vec4(rawA.rgb * rawA.a, rawA.a);
  vec4 pB = vec4(rawB.rgb * rawB.a, rawB.a);
  vec4 pOut = mix(pA, pB, u_blendT) * u_opacity;

  if (pOut.a < 0.008) {
    discard;
  }
  fragColor = pOut;
}
`;

interface SatProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  aUv: number;
  projLocs: ProjectionUniformLocations;
  uTileRect: WebGLUniformLocation | null;
  uTerrainRect: WebGLUniformLocation | null;
  uTexA: WebGLUniformLocation | null;
  uTexB: WebGLUniformLocation | null;
  uWindTex: WebGLUniformLocation | null;
  uUvRectA: WebGLUniformLocation | null;
  uUvRectB: WebGLUniformLocation | null;
  uWindBounds: WebGLUniformLocation | null;
  uWindDims: WebGLUniformLocation | null;
  uHasWind: WebGLUniformLocation | null;
  uAdvectFactor: WebGLUniformLocation | null;
  uBlendT: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
}

function buildSatProgramBundle(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  label: string,
  meshBuf: WebGLBuffer,
): SatProgramBundle | null {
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
    uTileRect: gl.getUniformLocation(program, 'u_tileRect'),
    uTerrainRect: gl.getUniformLocation(program, 'u_terrainRect'),
    uTexA: gl.getUniformLocation(program, 'u_texA'),
    uTexB: gl.getUniformLocation(program, 'u_texB'),
    uWindTex: gl.getUniformLocation(program, 'u_windTex'),
    uUvRectA: gl.getUniformLocation(program, 'u_uvRectA'),
    uUvRectB: gl.getUniformLocation(program, 'u_uvRectB'),
    uWindBounds: gl.getUniformLocation(program, 'u_windBounds'),
    uWindDims: gl.getUniformLocation(program, 'u_windDims'),
    uHasWind: gl.getUniformLocation(program, 'u_hasWind'),
    uAdvectFactor: gl.getUniformLocation(program, 'u_advectFactor'),
    uBlendT: gl.getUniformLocation(program, 'u_blendT'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
  };
}

interface SatTexEntry {
  tex: WebGLTexture;
  lastUsed: number;
}

interface ResolvedSatTexture {
  tex: WebGLTexture;
  u0: number;
  v0: number;
  du: number;
  dv: number;
}

interface SatFrameRef {
  slotKey: string;
  targetMs: number;
  isLive: boolean;
  isFuture: boolean;
}

export interface GpuSatelliteConfig {
  mode: SatelliteMode;
  theme: ResolvedTheme;
  frames: TimelineFrame[];
  isPlaying: boolean;
  refreshBucket: number;
  /** User multiplier (0.2..1.0) on top of the band's calibrated opacity. */
  opacityScale?: number;
}

/**
 * Custom MapLibre GL WebGL2 Timeline-Synced Animated Satellite Layer.
 *
 * - Renders GOES-19/18 (5m CONUS / 10m Full Disk), Himawari-9 (10m True Color / IR),
 *   Meteosat-11, Global IR/WV/Vis, and Pro Meteorologist RGBs strictly beneath radar & labels.
 * - Crossfades smoothly at 60 FPS in premultiplied alpha synced to the radar timeline playhead.
 * - Supports Mercator, 3D Globe (curved 8x8 tile mesh), and 3D Terrain draping (`renderToTerrainTile`).
 * - Falls back seamlessly to cached sibling timestamps or ancestor tiles while streaming (zero flicker).
 */
export class GpuSatelliteLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-gpu-satellite';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  terrainTileRevision = 0;

  private map: maplibregl.Map | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, SatProgramBundle>();
  private terrainProgram: SatProgramBundle | null = null;
  private unitGridBuf: WebGLBuffer | null = null;
  private unitGridVertCount = 0;
  private terrainQuadBuf: WebGLBuffer | null = null;
  private emptyTex: WebGLTexture | null = null;
  private windTex: WebGLTexture | null = null;
  private windGrid: WindGrid | null = null;
  private windHourFloat = 0;
  private uploadedWindSig = '';
  private hasUploadedWind = false;
  private uploadedWindBounds: [number, number, number, number] = [-180, -85, 180, 85];
  private uploadedWindDims: [number, number] = [6, 6];
  private textures = new Map<string, SatTexEntry>();
  private frameCounter = 0;
  private unsubCatalog: (() => void) | null = null;

  private config: GpuSatelliteConfig = {
    mode: 'off',
    theme: 'dark',
    frames: [],
    isPlaying: false,
    refreshBucket: 0,
  };
  private playhead = 0;
  private lastTerrainPlayheadBucket = -1;
  private interacting = false;
  private dirtyWhileInteracting = false;
  private lastViewportSig = '';
  private lastConfigSig = '';
  private uniqueObsMemo: { sig: string; list: SatFrameRef[] } | null = null;

  private markTileArrived(): void {
    if (this.interacting) {
      this.dirtyWhileInteracting = true;
      return;
    }
    this.terrainTileRevision++;
    this.map?.triggerRepaint();
  }

  setConfig(next: GpuSatelliteConfig): void {
    const maxIdx = Math.max(0, next.frames.length - 1);
    const opacityScale = next.opacityScale ?? 1;
    const sig = `${next.mode}|${next.theme}|${next.isPlaying}|${next.refreshBucket}|${opacityScale.toFixed(3)}|${next.frames.length}|${next.frames[0]?.id ?? ''}|${next.frames[maxIdx]?.id ?? ''}`;
    if (sig === this.lastConfigSig) return;
    this.lastConfigSig = sig;

    const modeChanged =
      next.mode !== this.config.mode ||
      next.theme !== this.config.theme ||
      next.refreshBucket !== this.config.refreshBucket;
    const opacityChanged = opacityScale !== (this.config.opacityScale ?? 1);
    this.config = next;

    if (next.mode !== 'off') {
      void ensureSatelliteCatalog(modeChanged && next.refreshBucket !== 0);
    }
    if (modeChanged || opacityChanged) {
      if (modeChanged) bumpSatelliteFetchGeneration();
      this.terrainTileRevision++;
    }
    this.map?.triggerRepaint();
  }

  setPlayhead(playhead: number): void {
    if (!Number.isFinite(playhead) || Math.abs(playhead - this.playhead) < 0.0005) return;
    this.playhead = playhead;
    if (this.config.mode !== 'off') {
      const hasTerrain = Boolean(this.map?.getTerrain());
      if (hasTerrain && this.config.isPlaying) {
        const pitch = this.map?.getPitch() ?? 0;
        const stepsPerFrame = pitch >= 50 ? 2 : pitch >= 30 ? 4 : 6;
        const bucket = Math.round(playhead * stepsPerFrame);
        if (bucket !== this.lastTerrainPlayheadBucket) {
          this.lastTerrainPlayheadBucket = bucket;
          this.terrainTileRevision++;
        }
      } else {
        this.lastTerrainPlayheadBucket = -1;
        this.terrainTileRevision++;
      }
      this.map?.triggerRepaint();
    }
  }

  setInteracting(interacting: boolean): void {
    if (this.interacting === interacting) return;
    this.interacting = interacting;
    if (!interacting && this.config.mode !== 'off') {
      if (this.dirtyWhileInteracting) {
        this.dirtyWhileInteracting = false;
        this.terrainTileRevision++;
      }
      this.map?.triggerRepaint();
    }
  }

  /** Updates the shared 6×6 upper-mid steering wind grid used for 60 FPS GPU cloud advection. */
  setWindGrid(grid: WindGrid | null, hourFloat = 0): void {
    this.windGrid = grid;
    this.windHourFloat = hourFloat;
    if (!grid) {
      this.uploadedWindSig = '';
      this.hasUploadedWind = false;
    }
    if (this.config.mode !== 'off' && this.config.isPlaying) {
      this.terrainTileRevision++;
      this.map?.triggerRepaint();
    }
  }

  private ensureWindTexture(gl: WebGL2RenderingContext): void {
    const grid = this.windGrid;
    if (!grid) {
      this.hasUploadedWind = false;
      return;
    }
    const hourQ = Math.round(Math.max(0, this.windHourFloat) * 4);
    const sig = `${grid.fetchedAtMs}|${grid.west},${grid.south},${grid.east},${grid.north}|${grid.cols}x${grid.rows}|${hourQ}`;
    if (sig === this.uploadedWindSig && this.windTex) return;

    const packed = packSatelliteWindTexture(grid, hourQ / 4);
    this.uploadedWindSig = sig;
    this.hasUploadedWind = packed.hasData;
    this.uploadedWindBounds = [packed.west, packed.south, packed.east, packed.north];
    this.uploadedWindDims = [packed.cols, packed.rows];
    if (!packed.hasData) return;

    if (!this.windTex) {
      const tex = gl.createTexture();
      if (!tex) {
        this.hasUploadedWind = false;
        this.uploadedWindSig = '';
        return;
      }
      this.windTex = tex;
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.windTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      packed.cols,
      packed.rows,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      packed.rgba,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private disposeGlResources(gl: WebGL2RenderingContext): void {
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
      if (this.emptyTex) gl.deleteTexture(this.emptyTex);
      if (this.windTex) gl.deleteTexture(this.windTex);
      for (const entry of this.textures.values()) gl.deleteTexture(entry.tex);
    }
    this.programs.clear();
    this.terrainProgram = null;
    this.textures.clear();
    this.unitGridBuf = null;
    this.terrainQuadBuf = null;
    this.emptyTex = null;
    this.windTex = null;
    this.uploadedWindSig = '';
    this.hasUploadedWind = false;
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (this.gl === gl) {
      this.disposeGlResources(gl);
    } else {
      this.programs.clear();
      this.terrainProgram = null;
      this.textures.clear();
      this.unitGridBuf = null;
      this.terrainQuadBuf = null;
      this.emptyTex = null;
      this.windTex = null;
      this.uploadedWindSig = '';
      this.hasUploadedWind = false;
    }
    this.map = map;
    this.gl = gl;
    this.lastViewportSig = '';
    this.lastConfigSig = '';
    this.dirtyWhileInteracting = false;

    if (!gl.isContextLost()) {
      withSavedSetupGlState(gl, () => {
        const gridMesh = buildUnitGridMesh(TILE_GRID_DIVS, TILE_GRID_DIVS);
        this.unitGridVertCount = gridMesh.length / 2;
        const unitGridBuf = gl.createBuffer();
        const terrainQuadBuf = gl.createBuffer();
        const emptyTex = gl.createTexture();
        if (!unitGridBuf || !terrainQuadBuf || !emptyTex) {
          if (unitGridBuf) gl.deleteBuffer(unitGridBuf);
          if (terrainQuadBuf) gl.deleteBuffer(terrainQuadBuf);
          if (emptyTex) gl.deleteTexture(emptyTex);
          return;
        }
        this.unitGridBuf = unitGridBuf;
        gl.bindBuffer(gl.ARRAY_BUFFER, unitGridBuf);
        gl.bufferData(gl.ARRAY_BUFFER, gridMesh, gl.STATIC_DRAW);

        const quadMesh = buildUnitGridMesh(1, 1);
        this.terrainQuadBuf = terrainQuadBuf;
        gl.bindBuffer(gl.ARRAY_BUFFER, terrainQuadBuf);
        gl.bufferData(gl.ARRAY_BUFFER, quadMesh, gl.STATIC_DRAW);

        this.emptyTex = emptyTex;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, emptyTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          1,
          1,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          new Uint8Array([0, 0, 0, 0]),
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      });
    }

    this.unsubCatalog?.();
    this.unsubCatalog = onSatelliteCatalogUpdate(() => {
      if (this.config.mode !== 'off') {
        this.terrainTileRevision++;
        this.map?.triggerRepaint();
      }
    });
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.unsubCatalog?.();
    this.unsubCatalog = null;
    this.disposeGlResources(gl);
    this.lastViewportSig = '';
    this.gl = null;
    this.map = null;
  }

  private getOrCompileProjectionProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): SatProgramBundle | null {
    if (!this.unitGridBuf) return null;
    const existing = this.programs.get(shaderData.variantName);
    if (existing) return existing;
    const vs = buildProjectionVertexSource(shaderData, PROJECTION_VERTEX_BODY);
    const bundle = buildSatProgramBundle(
      gl,
      vs,
      `GpuSatellite:${shaderData.variantName}`,
      this.unitGridBuf,
    );
    if (!bundle) return null;
    this.programs.set(shaderData.variantName, bundle);
    return bundle;
  }

  private getOrCompileTerrainProgram(gl: WebGL2RenderingContext): SatProgramBundle | null {
    if (this.terrainProgram) return this.terrainProgram;
    if (!this.terrainQuadBuf) return null;
    const bundle = buildSatProgramBundle(
      gl,
      TERRAIN_TILE_VERTEX_SOURCE,
      'GpuSatellite:terrain-tile',
      this.terrainQuadBuf,
    );
    if (!bundle) return null;
    this.terrainProgram = bundle;
    return bundle;
  }

  private evictTexturesIfNeeded(gl: WebGL2RenderingContext): void {
    while (this.textures.size > MAX_GPU_TEXTURES) {
      let oldestKey: string | null = null;
      let oldestUse = Infinity;
      for (const [k, v] of this.textures.entries()) {
        if (v.lastUsed < oldestUse) {
          oldestUse = v.lastUsed;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const entry = this.textures.get(oldestKey);
      if (entry) gl.deleteTexture(entry.tex);
      this.textures.delete(oldestKey);
    }
  }

  private uploadTexture(
    gl: WebGL2RenderingContext,
    cacheKey: string,
    rgba: Uint8ClampedArray,
  ): WebGLTexture | null {
    const existing = this.textures.get(cacheKey);
    if (existing) {
      existing.lastUsed = this.frameCounter;
      return existing.tex;
    }
    if (gl.isContextLost()) return null;
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, TILE_PX, TILE_PX, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.textures.set(cacheKey, { tex, lastUsed: this.frameCounter });
    this.evictTexturesIfNeeded(gl);
    return tex;
  }

  /**
   * Maps a radar timeline frame index to its satellite observation slot.
   * Future forecast frames (`nowcast` / `hrrr`) gracefully anchor to the latest observed scan.
   */
  private resolveSatFrame(frameIdx: number): SatFrameRef {
    const { frames, refreshBucket } = this.config;
    if (frames.length === 0) {
      const now = Date.now();
      return {
        slotKey: buildSatelliteSlotKey(now, true, refreshBucket),
        targetMs: now,
        isLive: true,
        isFuture: false,
      };
    }

    const clamped = Math.max(0, Math.min(frames.length - 1, frameIdx));
    const frame = frames[clamped];
    if (frame.kind !== 'observed') {
      // Anchor to latest observed frame in the timeline
      let liveFrame = frame;
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i].kind === 'observed') {
          liveFrame = frames[i];
          break;
        }
      }
      return {
        slotKey: buildSatelliteSlotKey(liveFrame.timestampMs, true, refreshBucket),
        targetMs: liveFrame.timestampMs,
        isLive: true,
        isFuture: true,
      };
    }

    return {
      slotKey: buildSatelliteSlotKey(frame.timestampMs, frame.isLive, refreshBucket),
      targetMs: frame.timestampMs,
      isLive: frame.isLive,
      isFuture: false,
    };
  }

  /**
   * Resolves a ready GPU texture for `(mode, theme, slotKey, z, x, y)` with zero-flicker fallback:
   * 1. Exact tile at `(slotKey, z, x, y)`
   * 2. Same `(z, x, y)` at any sibling observed slot already in RAM (e.g. latest live scan while history streams)
   * 3. Cached ancestor tile `(z-1..z-3)` with cropped UV sub-rect (zero holes while zooming!)
   */
  private resolveTextureWithFallback(
    gl: WebGL2RenderingContext,
    mode: ActiveSatelliteMode,
    theme: ResolvedTheme,
    frameRef: SatFrameRef,
    z: number,
    x: number,
    y: number,
    priority: 0 | 1 | 2,
    fallbackSlots: string[],
  ): ResolvedSatTexture | null {
    const exact = getCachedSatTile(mode, theme, frameRef.slotKey, z, x, y);
    if (exact !== undefined) {
      if (!exact) return null; // Verified empty transparent sky
      const key = buildSatCacheKey(mode, theme, frameRef.slotKey, z, x, y);
      const tex = this.uploadTexture(gl, key, exact);
      if (!tex) return null;
      return {
        tex,
        u0: 0,
        v0: 0,
        du: 1,
        dv: 1,
      };
    }

    // Queue non-blocking fetch for the missing tile
    requestSatTileAsync(
      mode,
      theme,
      frameRef.slotKey,
      frameRef.targetMs,
      frameRef.isLive,
      z,
      x,
      y,
      priority,
      () => this.markTileArrived(),
    );

    // Fallback 1: Sibling timestamp already cached at the same (z, x, y)
    for (const altSlot of fallbackSlots) {
      if (altSlot === frameRef.slotKey) continue;
      const alt = getCachedSatTile(mode, theme, altSlot, z, x, y);
      if (alt) {
        const key = buildSatCacheKey(mode, theme, altSlot, z, x, y);
        const tex = this.uploadTexture(gl, key, alt);
        if (!tex) return null;
        return {
          tex,
          u0: 0,
          v0: 0,
          du: 1,
          dv: 1,
        };
      }
    }

    // Fallback 2: Coarser ancestor tile (z-1 .. z-3) cropped precisely to this tile's sub-quadrant
    for (let dz = 1; dz <= 3 && z - dz >= 1; dz++) {
      const pz = z - dz;
      const scale = 1 << dz;
      const px = x >> dz;
      const py = y >> dz;
      const trySlots = [frameRef.slotKey, ...fallbackSlots];
      for (const sKey of trySlots) {
        const parentRgba = getCachedSatTile(mode, theme, sKey, pz, px, py);
        if (parentRgba) {
          const pKey = buildSatCacheKey(mode, theme, sKey, pz, px, py);
          const tex = this.uploadTexture(gl, pKey, parentRgba);
          if (!tex) return null;
          const u0 = (x - (px << dz)) / scale;
          const v0 = (y - (py << dz)) / scale;
          const span = 1 / scale;
          return {
            tex,
            u0,
            v0,
            du: span,
            dv: span,
          };
        }
      }
    }

    return null;
  }

  private computeViewportTileGrid(): {
    z: number;
    xMin: number;
    xMax: number;
    yMin: number;
    yMax: number;
  } | null {
    const map = this.map;
    if (!map) return null;

    const zoom = map.getZoom();
    const spec = this.config.mode !== 'off' ? SATELLITE_LAYERS[this.config.mode] : null;
    const maxZ = spec ? Math.min(spec.maxzoom, this.config.isPlaying ? 6 : 7) : 6;
    // Choose a sharp yet polite zoom level (steps down cleanly if high pitch expands footprint)
    const z = Math.max(2, Math.min(maxZ, Math.floor(zoom)));
    const n = 2 ** z;

    const b = map.getBounds();
    const pitch = map.getPitch();
    const lonPad = pitch >= 20 ? 12 : 4;
    const latPad = pitch >= 20 ? 10 : 3;

    const west = b.getWest() - lonPad;
    const east = b.getEast() + lonPad;
    const south = Math.max(-85, b.getSouth() - latPad);
    const north = Math.min(85, b.getNorth() + latPad);

    const lonToTileX = (lon: number) => Math.floor(((lon + 180) / 360) * n);
    const latToTileY = (lat: number) => {
      const rad = (lat * Math.PI) / 180;
      return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
    };

    let xMin = lonToTileX(west);
    let xMax = lonToTileX(east);
    // Clamp span to a single world wrap so wide globe views never draw duplicate overlapping tiles
    if (xMax - xMin + 1 > n) {
      xMin = 0;
      xMax = n - 1;
    }
    const yMin = Math.max(0, Math.min(n - 1, latToTileY(north)));
    const yMax = Math.max(0, Math.min(n - 1, latToTileY(south)));

    // Keep tile count polite if extreme 3D pitch pulls a huge horizon footprint
    const count = (xMax - xMin + 1) * (yMax - yMin + 1);
    if (count > 24 && z > 2) {
      const cz = z - 1;
      const cn = 2 ** cz;
      const cxMin = Math.floor(xMin / 2);
      const cxMax = Math.min(cxMin + cn - 1, Math.floor(xMax / 2));
      const cyMin = Math.max(0, Math.floor(yMin / 2));
      const cyMax = Math.min(cn - 1, Math.floor(yMax / 2));
      return { z: cz, xMin: cxMin, xMax: cxMax, yMin: cyMin, yMax: cyMax };
    }

    return { z, xMin, xMax, yMin, yMax };
  }

  private getUniqueObservedFrames(): SatFrameRef[] {
    const { frames, refreshBucket } = this.config;
    const lastIdx = Math.max(0, frames.length - 1);
    const sig = `${refreshBucket}|${frames.length}|${frames[0]?.id ?? ''}|${frames[lastIdx]?.id ?? ''}`;
    if (this.uniqueObsMemo && this.uniqueObsMemo.sig === sig) {
      return this.uniqueObsMemo.list;
    }
    const out: SatFrameRef[] = [];
    const seen = new Set<string>();
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].kind !== 'observed') continue;
      const ref = this.resolveSatFrame(i);
      if (!seen.has(ref.slotKey)) {
        seen.add(ref.slotKey);
        out.push(ref);
      }
    }
    this.uniqueObsMemo = { sig, list: out };
    return out;
  }

  private drawTileRange(
    gl: WebGL2RenderingContext,
    bundle: SatProgramBundle,
    vertCount: number,
    z: number,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    allowPrewarm = true,
  ): void {
    const cfg = this.config;
    if (cfg.mode === 'off' || !this.emptyTex) return;
    const mode = cfg.mode;
    const spec = SATELLITE_LAYERS[mode];

    const maxIdx = Math.max(0, cfg.frames.length - 1);
    const clampedPlayhead = Math.max(0, Math.min(maxIdx, this.playhead));
    const idxA = Math.floor(clampedPlayhead);
    const idxB = Math.min(maxIdx, idxA + 1);
    const rawFrac = clampedPlayhead - idxA;

    const frameA = this.resolveSatFrame(idxA);
    const frameB = this.resolveSatFrame(idxB);
    const isBlending = cfg.isPlaying && frameA.slotKey !== frameB.slotKey && rawFrac > 0.002;

    // Slightly soften satellite opacity when scrubbing into future forecast frames
    // so users clearly distinguish live observed clouds from HRRR forecast precipitation
    const baseOpacity = frameA.isFuture ? spec.opacity * 0.65 : spec.opacity;
    const scale =
      typeof cfg.opacityScale === 'number' && Number.isFinite(cfg.opacityScale)
        ? Math.max(0.15, Math.min(1.0, cfg.opacityScale))
        : 1.0;
    const opacity = baseOpacity * scale;
    gl.uniform1f(bundle.uOpacity, opacity);

    // Bind tiny 144-byte 6×6 upper-mid wind texture for 60 FPS wind-advected cloud morphing
    this.ensureWindTexture(gl);
    const dtSec = isBlending
      ? Math.max(60, Math.min(1800, (frameB.targetMs - frameA.targetMs) / 1000))
      : 0;
    const canAdvect = isBlending && this.hasUploadedWind && this.windTex !== null && dtSec > 0;
    gl.uniform1f(bundle.uHasWind, canAdvect ? 1.0 : 0.0);
    gl.uniform1f(bundle.uAdvectFactor, canAdvect ? computeSatelliteAdvectFactor(z, dtSec) : 0.0);
    gl.uniform4f(
      bundle.uWindBounds,
      this.uploadedWindBounds[0],
      this.uploadedWindBounds[1],
      this.uploadedWindBounds[2],
      this.uploadedWindBounds[3],
    );
    gl.uniform2f(bundle.uWindDims, this.uploadedWindDims[0], this.uploadedWindDims[1]);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, canAdvect ? this.windTex : this.emptyTex);
    gl.uniform1i(bundle.uWindTex, 2);

    const uniqueObs = this.getUniqueObservedFrames();
    const fallbackSlots = uniqueObs.map((f) => f.slotKey);

    const n = 2 ** z;
    const span = 1 / n;

    for (let y = yMin; y <= yMax; y++) {
      for (let xRaw = xMin; xRaw <= xMax; xRaw++) {
        const xWrapped = ((xRaw % n) + n) % n;
        const resolvedA = this.resolveTextureWithFallback(
          gl,
          mode,
          cfg.theme,
          frameA,
          z,
          xWrapped,
          y,
          0,
          fallbackSlots,
        );
        const resolvedB = isBlending
          ? this.resolveTextureWithFallback(
              gl,
              mode,
              cfg.theme,
              frameB,
              z,
              xWrapped,
              y,
              1,
              fallbackSlots,
            )
          : null;

        if (!resolvedA && !resolvedB) continue;

        const drawA = resolvedA ?? {
          tex: this.emptyTex,
          u0: 0,
          v0: 0,
          du: 1,
          dv: 1,
        };
        const drawB = resolvedB ?? drawA;
        const blendT =
          isBlending && (resolvedA || resolvedB) && drawA.tex !== drawB.tex ? rawFrac : 0;

        gl.uniform4f(bundle.uTileRect, xRaw * span, y * span, span, span);
        gl.uniform4f(bundle.uUvRectA, drawA.u0, drawA.v0, drawA.du, drawA.dv);
        gl.uniform4f(bundle.uUvRectB, drawB.u0, drawB.v0, drawB.du, drawB.dv);
        gl.uniform1f(bundle.uBlendT, blendT);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, drawA.tex);
        gl.uniform1i(bundle.uTexA, 0);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, drawB.tex);
        gl.uniform1i(bundle.uTexB, 1);

        gl.drawArrays(gl.TRIANGLES, 0, vertCount);
      }
    }

    // Polite background pre-warming of remaining unique observed loop frames once active frame is cached
    if (allowPrewarm && !this.interacting && uniqueObs.length > 1) {
      let activeCached = true;
      for (let y = yMin; y <= yMax && activeCached; y++) {
        for (let xRaw = xMin; xRaw <= xMax; xRaw++) {
          const xW = ((xRaw % n) + n) % n;
          if (getCachedSatTile(mode, cfg.theme, frameA.slotKey, z, xW, y) === undefined) {
            activeCached = false;
            break;
          }
        }
      }
      if (activeCached) {
        const prewarmZ = Math.min(z, 6);
        const shift = z - prewarmZ;
        const pn = 2 ** prewarmZ;
        const pyMin = yMin >> shift;
        const pyMax = yMax >> shift;
        const pxMin = Math.floor(xMin / (1 << shift));
        const pxMax = Math.floor(xMax / (1 << shift));
        for (const obs of uniqueObs) {
          if (obs.slotKey === frameA.slotKey) continue;
          for (let py = pyMin; py <= pyMax; py++) {
            for (let pxRaw = pxMin; pxRaw <= pxMax; pxRaw++) {
              const pxW = ((pxRaw % pn) + pn) % pn;
              if (getCachedSatTile(mode, cfg.theme, obs.slotKey, prewarmZ, pxW, py) === undefined) {
                requestSatTileAsync(
                  mode,
                  cfg.theme,
                  obs.slotKey,
                  obs.targetMs,
                  obs.isLive,
                  prewarmZ,
                  pxW,
                  py,
                  2,
                  () => this.markTileArrived(),
                );
              }
            }
          }
        }
      }
    }
  }

  private syncViewportGeneration(grid: {
    z: number;
    xMin: number;
    xMax: number;
    yMin: number;
    yMax: number;
  }): void {
    const vpSig = `${this.config.mode}/${this.config.theme}/${grid.z}/${grid.xMin}:${grid.xMax}/${grid.yMin}:${grid.yMax}`;
    if (vpSig !== this.lastViewportSig) {
      this.lastViewportSig = vpSig;
      bumpSatelliteFetchGeneration();
    }
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    if (
      this.config.mode === 'off' ||
      !this.unitGridBuf ||
      !this.emptyTex ||
      !this.map ||
      gl.isContextLost()
    ) {
      return;
    }
    const proj = args.defaultProjectionData;
    if (!proj) return;

    const grid = this.computeViewportTileGrid();
    if (!grid) return;

    this.syncViewportGeneration(grid);
    this.frameCounter++;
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

      uploadProjectionUniforms(gl, bundle.projLocs, proj);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.unitGridBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      this.drawTileRange(
        gl,
        bundle,
        this.unitGridVertCount,
        grid.z,
        grid.xMin,
        grid.xMax,
        grid.yMin,
        grid.yMax,
      );

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }
  }

  /**
   * Drapes the animated GPU satellite layer seamlessly onto MapLibre v6 3D terrain tiles
   * directly beneath radar, roads, and city labels.
   */
  renderToTerrainTile(
    gl: WebGL2RenderingContext,
    options: maplibregl.CustomTerrainRenderInput,
  ): void {
    if (
      this.config.mode === 'off' ||
      !this.terrainQuadBuf ||
      !this.emptyTex ||
      !this.map ||
      gl.isContextLost()
    ) {
      return;
    }
    const grid = this.computeViewportTileGrid();
    if (!grid) return;

    this.syncViewportGeneration(grid);

    const { z: tz, x: tx, y: ty } = options.tileID.canonical;
    const tn = 2 ** tz;
    const tSpan = 1 / tn;
    const tMx0 = tx * tSpan;
    const tMy0 = ty * tSpan;
    const tMx1 = tMx0 + tSpan;
    const tMy1 = tMy0 + tSpan;

    const sz = grid.z;
    const sn = 2 ** sz;
    const sxMin = Math.max(0, Math.floor((tMx0 + 1e-9) * sn));
    const sxMax = Math.min(sn - 1, Math.floor((tMx1 - 1e-9) * sn));
    const syMin = Math.max(0, Math.floor((tMy0 + 1e-9) * sn));
    const syMax = Math.min(sn - 1, Math.floor((tMy1 - 1e-9) * sn));
    if (sxMax < sxMin || syMax < syMin) return;

    this.frameCounter++;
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
      gl.uniform4f(bundle.uTerrainRect, tMx0, tMy0, tSpan, tSpan);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainQuadBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      this.drawTileRange(gl, bundle, 6, sz, sxMin, sxMax, syMin, syMax, false);

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }
  }
}
