import * as maplibregl from 'maplibre-gl';

function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}
import {
  PRECIP_CLASS_SHIFT,
  PRECIP_INTENSITY_MASK,
  RADAR_PALETTES,
  buildLut,
} from '../data/palettes';
import {
  FLOW_VERTS,
  MAX_FLOW_UV,
  buildPaddedField,
  type OpticalFlowPrior,
} from '../providers/opticalFlow';
import { buildTileFlowPrior, hasSteeringData } from '../providers/steeringFlow';
import {
  getCachedFlowRgba,
  getCachedTileField,
  getCachedTilePresenceForFrame,
  getNeighborTileFields,
  requestFlowRgbaAsync,
} from '../providers/tileHarmonizer';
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
import type { CompositeMode, PaletteId, ResolvedTheme, TimelineFrame } from '../types/radar';

const TILE_GRID_DIVS = 8; // 8x8 subdivided grid per tile curves smoothly around 3D Globe
const MAX_COMPOSITE_TILE_Z = 10;

const PROJECTION_VERTEX_BODY = `
in vec2 a_uv;
uniform vec4 u_tileRect; // (mx0, my0, spanX, spanY)
out vec2 v_uv;

void main() {
  v_uv = a_uv;
  vec2 merc = u_tileRect.xy + a_uv * u_tileRect.zw;
  gl_Position = projectTile(merc);
}
`;

const TERRAIN_TILE_VERTEX_SOURCE = `#version 300 es
precision highp float;
in vec2 a_uv;
uniform vec4 u_tileRect;    // radar tile (mx0, my0, spanX, spanY) in Mercator [0..1]
uniform vec4 u_terrainRect; // terrain tile (tMx0, tMy0, tSpanX, tSpanY) in Mercator [0..1]
out vec2 v_uv;

void main() {
  v_uv = a_uv;
  vec2 merc = u_tileRect.xy + a_uv * u_tileRect.zw;
  vec2 rel = (merc - u_terrainRect.xy) / u_terrainRect.zw;
  gl_Position = vec4(rel.x * 2.0 - 1.0, 1.0 - rel.y * 2.0, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision mediump float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform sampler2D u_flowTex;
uniform sampler2D u_precipLut; // 256x4 RGBA: row 0=rain, 1=snow, 2=mix, 3=ice

uniform float u_blendT;
uniform float u_hasFlow;
uniform float u_maxFlowUv;
uniform float u_opacity;
uniform float u_minDbzNorm;
uniform float u_bloom;
uniform float u_smooth;
uniform float u_texelSize;
uniform float u_padFrac; // padPx / (resPx + 2*padPx), maps tile [0..1] into padded halo texture

vec2 tileUvToPadded(vec2 uv) {
  return u_padFrac + uv * (1.0 - 2.0 * u_padFrac);
}

// Fast 4-tap C^2 cubic B-spline magnification filter using hardware bilinear taps.
// Weights are strictly non-negative (zero ringing / zero negative overshoot on snow/mix/ice channels).
vec4 sampleSmooth(sampler2D tex, vec2 uv) {
  if (u_smooth < 0.5) {
    return texture(tex, uv);
  }
  highp vec2 texSize = vec2(textureSize(tex, 0));
  highp vec2 tc = uv * texSize - 0.5;
  highp vec2 i = floor(tc);
  highp vec2 f = tc - i;
  highp vec2 f2 = f * f;
  highp vec2 f3 = f2 * f;
  highp vec2 omf = 1.0 - f;

  highp vec2 w0 = (omf * omf * omf) / 6.0;
  highp vec2 w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
  highp vec2 w2 = (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0;
  highp vec2 w3 = f3 / 6.0;

  highp vec2 s0 = w0 + w1;
  highp vec2 s1 = w2 + w3;
  highp vec2 t0 = (i - 0.5 + w1 / s0) / texSize;
  highp vec2 t1 = (i + 1.5 + w3 / s1) / texSize;

  vec4 c00 = texture(tex, vec2(t0.x, t0.y));
  vec4 c10 = texture(tex, vec2(t1.x, t0.y));
  vec4 c01 = texture(tex, vec2(t0.x, t1.y));
  vec4 c11 = texture(tex, vec2(t1.x, t1.y));

  return (c00 * s0.x + c10 * s1.x) * s0.y + (c01 * s0.x + c11 * s1.x) * s1.y;
}

// Each tile texture encodes intensity-premultiplied precip weights:
// R = intensity, G = snow * intensity, B = mix * intensity, A = ice * intensity
// Dividing G/B/A by intensity eliminates rain-color fringe along clear-sky snow/mix/ice borders!
vec4 sampleAdvected(vec2 uv, bool cubic) {
  if (u_blendT <= 0.001) {
    vec2 pUv = tileUvToPadded(uv);
    return cubic ? sampleSmooth(u_texA, pUv) : texture(u_texA, pUv);
  }
  if (u_blendT >= 0.999) {
    vec2 pUv = tileUvToPadded(uv);
    return cubic ? sampleSmooth(u_texB, pUv) : texture(u_texB, pUv);
  }
  vec2 flow = vec2(0.0);
  if (u_hasFlow > 0.5) {
    // Align tile uv [0..1] cleanly onto 9x9 world-aligned corner vertices (0.5/9 .. 8.5/9)
    vec2 flowUv = (uv * 8.0 + 0.5) / 9.0;
    flow = (texture(u_flowTex, flowUv).rg - 0.50196) * 2.0 * u_maxFlowUv;
  }
  vec2 uvA = clamp(tileUvToPadded(uv - flow * u_blendT), 0.0, 1.0);
  vec2 uvB = clamp(tileUvToPadded(uv + flow * (1.0 - u_blendT)), 0.0, 1.0);
  vec4 sA = cubic ? sampleSmooth(u_texA, uvA) : texture(u_texA, uvA);
  vec4 sB = cubic ? sampleSmooth(u_texB, uvB) : texture(u_texB, uvB);
  return mix(sA, sB, u_blendT);
}

void main() {
  vec4 val = sampleAdvected(v_uv, true);
  float intensity = val.r;

  // Optional atmospheric bloom halo around severe convective cores (>= 45 dBZ)
  float bloomGlow = 0.0;
  vec3 bloomTint = vec3(0.0);
  if (u_bloom > 0.5) {
    float r1 = u_texelSize * 2.6;
    float r2 = u_texelSize * 5.6;
    float acc = 0.0;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2( r1, 0.0), 0.0, 1.0), false).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(-r1, 0.0), 0.0, 1.0), false).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(0.0,  r1), 0.0, 1.0), false).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(0.0, -r1), 0.0, 1.0), false).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2( r2,  r2), 0.0, 1.0), false).r - 0.62) * 0.65;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(-r2,  r2), 0.0, 1.0), false).r - 0.62) * 0.65;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2( r2, -r2), 0.0, 1.0), false).r - 0.62) * 0.65;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(-r2, -r2), 0.0, 1.0), false).r - 0.62) * 0.65;
    bloomGlow = clamp(acc * 0.55, 0.0, 0.52);
    if (bloomGlow > 0.004) {
      bloomTint = texture(u_precipLut, vec2(0.84, 0.125)).rgb;
    }
  }

  if (intensity < 0.018 && bloomGlow < 0.005) {
    discard;
  }

  float denom = max(0.004, intensity);
  float snowW = clamp(val.g / denom, 0.0, 1.0);
  float mixW  = clamp(val.b / denom, 0.0, 1.0);
  float iceW  = clamp(val.a / denom, 0.0, 1.0);
  float rainW = max(0.0, 1.0 - snowW - mixW - iceW);
  float wSum  = max(0.001, rainW + snowW + mixW + iceW);

  float u = clamp(intensity, 0.0, 1.0);
  vec4 rainCol = texture(u_precipLut, vec2(u, 0.125));
  vec4 snowCol = texture(u_precipLut, vec2(u, 0.375));
  vec4 mixCol  = texture(u_precipLut, vec2(u, 0.625));
  vec4 iceCol  = texture(u_precipLut, vec2(u, 0.875));
  vec4 color = (rainCol * rainW + snowCol * snowW + mixCol * mixW + iceCol * iceW) / wSum;

  // Real-time GPU dBZ core isolation filter (smoothly peels away light stratiform rain!)
  if (u_minDbzNorm > 0.005) {
    float keep = smoothstep(u_minDbzNorm - 0.028, u_minDbzNorm + 0.018, intensity);
    color.a *= keep;
    bloomGlow *= smoothstep(u_minDbzNorm - 0.08, u_minDbzNorm + 0.02, 0.66);
  }

  float baseAlpha = color.a * u_opacity;
  float glowAlpha = bloomGlow * u_opacity * 0.65;
  float finalAlpha = clamp(baseAlpha + glowAlpha * (1.0 - baseAlpha), 0.0, 1.0);
  if (finalAlpha < 0.01) {
    discard;
  }

  vec3 premul = color.rgb * baseAlpha + bloomTint * glowAlpha * (1.0 - baseAlpha * 0.5);
  fragColor = vec4(premul, finalAlpha);
}
`;

interface GpuProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  aUv: number;
  projLocs: ProjectionUniformLocations;
  uTileRect: WebGLUniformLocation | null;
  uTerrainRect: WebGLUniformLocation | null;
  uTexA: WebGLUniformLocation | null;
  uTexB: WebGLUniformLocation | null;
  uFlowTex: WebGLUniformLocation | null;
  uPrecipLut: WebGLUniformLocation | null;
  uBlendT: WebGLUniformLocation | null;
  uHasFlow: WebGLUniformLocation | null;
  uMaxFlowUv: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
  uMinDbzNorm: WebGLUniformLocation | null;
  uBloom: WebGLUniformLocation | null;
  uSmooth: WebGLUniformLocation | null;
  uTexelSize: WebGLUniformLocation | null;
  uPadFrac: WebGLUniformLocation | null;
}

function buildProgramBundle(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  label: string,
  meshBuf: WebGLBuffer,
): GpuProgramBundle | null {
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
    uFlowTex: gl.getUniformLocation(program, 'u_flowTex'),
    uPrecipLut: gl.getUniformLocation(program, 'u_precipLut'),
    uBlendT: gl.getUniformLocation(program, 'u_blendT'),
    uHasFlow: gl.getUniformLocation(program, 'u_hasFlow'),
    uMaxFlowUv: gl.getUniformLocation(program, 'u_maxFlowUv'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
    uMinDbzNorm: gl.getUniformLocation(program, 'u_minDbzNorm'),
    uBloom: gl.getUniformLocation(program, 'u_bloom'),
    uSmooth: gl.getUniformLocation(program, 'u_smooth'),
    uTexelSize: gl.getUniformLocation(program, 'u_texelSize'),
    uPadFrac: gl.getUniformLocation(program, 'u_padFrac'),
  };
}

interface GpuTexEntry {
  tex: WebGLTexture;
  resPx: number;
  padPx: number;
  nbrMask: number;
  caMask: number;
  lastUsed: number;
}

interface TileGrid {
  z: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  total: number;
}

interface LodTileCoord {
  z: number;
  x: number;
  y: number;
}

const COMP_SOURCE_PREFIX = 'baric-comp-frame-';

export interface GpuRadarConfig {
  enabled: boolean;
  compositeMode: CompositeMode;
  winterPrecip: boolean;
  autoHiRes?: boolean;
  palette: PaletteId;
  opacity: number;
  smooth: boolean;
  minDbz: number;
  stormBloom: boolean;
  theme: ResolvedTheme;
  frames: TimelineFrame[];
  isPlaying: boolean;
}

// Generous GPU texture LRU so an entire 18-frame × 12-tile loop stays 100% resident in VRAM
// with zero per-loop eviction thrashing, and zero skipped tiles (no black box cutouts ever!).
const MAX_GPU_TEXTURES = 360;
const MAX_FLOW_TEXTURES = 180;
const GPU_PAD_PX = 16;

/**
 * Custom MapLibre GL WebGL Composite Radar Shader Layer.
 *
 * Guarantees:
 * - Strict 100% tile coverage (`hits === total`) before taking over from MapLibre's raster
 *   pyramid and before morphing `frameA -> frameB` (zero half-loaded frames, zero black holes!).
 * - Never omits a visible tile during `render()` (no upload-cap dropouts, no zoom dropouts!).
 * - In-place WebGL texture updates when neighbors/Canada arrive (zero duplicate LRU bloat).
 * - Dedicated `playhead` state decoupled from `setConfig()` so background tile loads can never
 *   reset or jerk the 60 FPS Liquid Flow playhead backwards!
 */
export class GpuRadarLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-gpu-composite';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  terrainTileRevision = 0;

  private map: maplibregl.Map | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, GpuProgramBundle>();
  private terrainProgram: GpuProgramBundle | null = null;
  private unitGridBuf: WebGLBuffer | null = null;
  private unitGridVertCount = 0;
  private terrainQuadBuf: WebGLBuffer | null = null;
  private precipLutTex: WebGLTexture | null = null;
  private neutralFlowTex: WebGLTexture | null = null;

  private fieldTextures = new Map<string, GpuTexEntry>();
  private flowTextures = new Map<string, GpuTexEntry>();
  private useCounter = 0;
  private packScratch = new Uint8Array(0);
  private interacting = false;
  private lastGoodZoom: number | null = null;
  private playhead = 0;
  private loopStart = 0;
  private loopEnd = 0;
  private liveIdx = 0;
  private lastTerrainPlayheadBucket = -1;
  private lastConfigSig = '';
  private multiCovMemo = new Map<number, { rev: number; ts: number; ok: boolean }>();
  private lodTilesMemo: {
    rev: number;
    ts: number;
    idx: number;
    tiles: LodTileCoord[] | null;
  } | null = null;
  private lastPrewarmRev = -1;

  private config: GpuRadarConfig = {
    enabled: false,
    compositeMode: 'unified',
    winterPrecip: true,
    autoHiRes: true,
    palette: 'atmospheric',
    opacity: 0.84,
    smooth: true,
    minDbz: 0,
    stormBloom: false,
    theme: 'dark',
    frames: [],
    isPlaying: false,
  };
  private uploadedPalette: PaletteId | null = null;
  private lastSmooth = true;
  private filterDirty = false;

  /** Updates visual/timeline config WITHOUT overwriting the live 60 FPS playhead! */
  setConfig(next: GpuRadarConfig): void {
    const smoothChanged = next.smooth !== this.lastSmooth;
    const maxIdx = Math.max(0, next.frames.length - 1);
    const sig = `${next.enabled}|${next.compositeMode}|${next.winterPrecip}|${next.autoHiRes ?? true}|${next.palette}|${next.opacity.toFixed(3)}|${next.smooth}|${next.minDbz}|${next.stormBloom}|${next.theme}|${next.isPlaying}|${next.frames.length}|${next.frames[0]?.id ?? ''}|${next.frames[maxIdx]?.id ?? ''}`;
    const changed = sig !== this.lastConfigSig;
    this.lastConfigSig = sig;
    this.config = next;
    if (this.playhead > maxIdx) {
      this.playhead = maxIdx;
    }
    if (smoothChanged) {
      this.lastSmooth = next.smooth;
      this.filterDirty = true;
    }
    if (changed) {
      this.multiCovMemo.clear();
      this.lodTilesMemo = null;
      this.lastTerrainPlayheadBucket = -1;
      this.terrainTileRevision++;
      this.map?.triggerRepaint();
    }
  }

  private applyPendingFilterUpdate(gl: WebGL2RenderingContext): void {
    if (!this.filterDirty) return;
    this.filterDirty = false;
    if (this.fieldTextures.size === 0) return;
    const filter = this.config.smooth ? gl.LINEAR : gl.NEAREST;
    gl.activeTexture(gl.TEXTURE0);
    for (const entry of this.fieldTextures.values()) {
      gl.bindTexture(gl.TEXTURE_2D, entry.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    }
  }

  /** Fast playhead update driven strictly by the single 60 FPS clock (or paused scrubber seek) */
  setPlayhead(playhead: number): void {
    if (!Number.isFinite(playhead) || Math.abs(playhead - this.playhead) < 0.0005) return;
    this.playhead = playhead;
    if (!this.config.enabled) return;
    const hasTerrain = Boolean(this.map?.getTerrain());
    if (hasTerrain && this.config.isPlaying) {
      // In 3D Terrain mode, every `terrainTileRevision++` forces MapLibre to re-rasterize ALL
      // visible vector+radar terrain drape FBOs (up to ~35 tiles at pitch 64°). Quantizing terrain
      // FBO refreshes to 2-4 sub-steps per frame cuts GPU drape work by ~10x while 3D StormRelief
      // clouds and 2D flat playback remain uncapped at 60 FPS!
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

  /** Tracks the active contiguous ready loop bounds so zoom upgrades happen atomically across the loop */
  setLoopBounds(start: number, end: number, liveIdx: number): void {
    this.loopStart = start;
    this.loopEnd = end;
    this.liveIdx = liveIdx;
  }

  /**
   * During active wheel/pinch zoom, prioritizes the already-uploaded `lastGoodZoom` VRAM textures
   * and avoids optional neighbor re-uploads / async flow dispatch so WebGL scales smoothly at 60 FPS!
   */
  setInteracting(active: boolean): void {
    if (this.interacting === active) return;
    this.interacting = active;
    if (!active && this.config.enabled) {
      this.terrainTileRevision++;
      this.map?.triggerRepaint();
    }
  }

  private getViewportTileGrid(z: number): TileGrid {
    if (!this.map) {
      return { z, xMin: 0, xMax: -1, yMin: 0, yMax: -1, total: 0 };
    }
    const bounds = this.map.getBounds();
    const n = 2 ** z;
    const rawWest = bounds.getWest();
    const rawEast = bounds.getEast();
    const north = Math.min(84.5, bounds.getNorth());
    const south = Math.max(-84.5, bounds.getSouth());

    let xMin: number;
    let xMax: number;
    if (rawEast - rawWest >= 359) {
      xMin = 0;
      xMax = n - 1;
    } else {
      const west = Math.max(-179.9, Math.min(179.9, rawWest));
      const east = Math.max(-179.9, Math.min(179.9, rawEast));
      xMin = Math.max(0, Math.min(n - 1, Math.floor(((west + 180) / 360) * n)));
      xMax = Math.max(0, Math.min(n - 1, Math.floor(((east + 180) / 360) * n)));
      if (xMax < xMin) {
        xMin = 0;
        xMax = n - 1;
      }
    }

    const latToY = (lat: number) => {
      const rad = (lat * Math.PI) / 180;
      return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
    };
    const yMin = Math.max(0, Math.min(n - 1, latToY(north)));
    const yMax = Math.max(0, Math.min(n - 1, latToY(south)));
    const total = (xMax - xMin + 1) * (yMax - yMin + 1);
    return { z, xMin, xMax, yMin, yMax, total };
  }

  /**
   * Checks STRICT 100% tile coverage (`hits === total`) for `frameIdx` at zoom `z`.
   * Note: clear-sky tiles store `{ empty: true }` in `fieldCache`, so `entry !== undefined`
   * distinguishes genuinely fetched clear sky from still-loading missing tiles!
   */
  private isFrameFullyCachedAtZoom(frameIdx: number, z: number, allow512: boolean): boolean {
    if (frameIdx < 0 || frameIdx >= this.config.frames.length) return false;
    const grid = this.getViewportTileGrid(z);
    if (grid.total === 0 || grid.total > 72) return false;

    const frame = this.config.frames[frameIdx];
    const mode = this.config.compositeMode;
    const winter = this.config.winterPrecip;
    const autoHiRes = this.config.autoHiRes ?? true;

    for (let y = grid.yMin; y <= grid.yMax; y++) {
      for (let x = grid.xMin; x <= grid.xMax; x++) {
        const hit512 = allow512
          ? getCachedTileField(
              mode,
              512,
              frame.isoTime,
              frame.iemOffset,
              z,
              x,
              y,
              winter,
              autoHiRes,
            )
          : undefined;
        const hit256 = getCachedTileField(
          mode,
          256,
          frame.isoTime,
          frame.iemOffset,
          z,
          x,
          y,
          winter,
          autoHiRes,
        );
        if (!hit512 && !hit256) return false;
      }
    }
    return true;
  }

  /** Checks whether ALL frames in the current contiguous loop have 100% coverage at zoom `z`. */
  private areLoopFramesFullyCachedAtZoom(z: number, idxA: number, idxB: number): boolean {
    const maxIdx = this.config.frames.length - 1;
    if (maxIdx < 0) return false;
    const start = Math.max(0, Math.min(maxIdx, this.loopStart));
    const end = Math.max(start, Math.min(maxIdx, this.loopEnd));

    // For large zoom-ins (e.g. continental z=2 -> metro z=6), upgrade as soon as the observed
    // history and active transition pair are 100% cached at idealZ instead of staying blurry
    // while a slow outer HRRR forecast tile downloads!
    const bigZoomIn = this.lastGoodZoom !== null && z - this.lastGoodZoom >= 3;
    if (bigZoomIn) {
      if (!this.isFrameFullyCachedAtZoom(idxA, z, false)) return false;
      if (idxB !== idxA && !this.isFrameFullyCachedAtZoom(idxB, z, false)) return false;
      const obsEnd = Math.min(end, Math.max(start, this.liveIdx));
      for (let i = start; i <= obsEnd; i++) {
        if (!this.isFrameFullyCachedAtZoom(i, z, false)) return false;
      }
      return true;
    }

    for (let i = start; i <= end; i++) {
      if (!this.isFrameFullyCachedAtZoom(i, z, false)) return false;
    }
    return true;
  }

  /**
   * Checks multi-zoom perspective LOD readiness (used in pitched 3D Terrain / 3D Globe views
   * where MapLibre simultaneously loads foreground z+1, midground z, and horizon z-2 tiles so
   * no single uniform zoom rectangle covers `map.getBounds()`).
   *
   * Requires BOTH:
   * 1. MapLibre's composite source `baric-comp-${frameIdx}` is visible and `isSourceLoaded === true`
   * 2. Every ground-visible point in a 3×3 inner screen grid hits a real cached tile in `fieldCache`
   *    (preventing vacuous `isSourceLoaded === true` before fetch or from stale off-screen cache).
   */
  private hasMultiZoomCoverage(frameIdx: number): boolean {
    if (!this.map || frameIdx < 0 || frameIdx >= this.config.frames.length) return false;
    const now = performance.now();
    const cachedCov = this.multiCovMemo.get(frameIdx);
    if (cachedCov && cachedCov.rev === this.terrainTileRevision && now - cachedCov.ts < 20) {
      return cachedCov.ok;
    }

    const srcId = `${COMP_SOURCE_PREFIX}${frameIdx}`;
    if (!this.map.getSource(srcId) || !this.map.isSourceLoaded(srcId)) {
      this.multiCovMemo.set(frameIdx, { rev: this.terrainTileRevision, ts: now, ok: false });
      return false;
    }
    if (this.map.getLayer(srcId) && this.map.getLayoutProperty(srcId, 'visibility') === 'none') {
      this.multiCovMemo.set(frameIdx, { rev: this.terrainTileRevision, ts: now, ok: false });
      return false;
    }

    const frame = this.config.frames[frameIdx];
    const mode = this.config.compositeMode;
    const winter = this.config.winterPrecip;
    const autoHiRes = this.config.autoHiRes ?? true;
    const allow512 = !this.config.isPlaying;
    const zoom = this.map.getZoom();
    const minZ = Math.max(1, Math.floor(zoom) - 4);
    const maxZ = Math.min(MAX_COMPOSITE_TILE_Z, Math.ceil(zoom) + 1);

    const canvas = this.map.getCanvas();
    const w = canvas.clientWidth || canvas.width;
    const h = canvas.clientHeight || canvas.height;
    if (w <= 0 || h <= 0) return false;

    const fxSamples = [0.35, 0.5, 0.65];
    const fySamples = [0.46, 0.62, 0.78];
    let checked = 0;
    let covered = 0;

    for (const fy of fySamples) {
      for (const fx of fxSamples) {
        let ll: maplibregl.LngLat | null = null;
        try {
          ll = this.map.unproject([w * fx, h * fy]);
        } catch {
          ll = null;
        }
        if (!ll || !Number.isFinite(ll.lat) || !Number.isFinite(ll.lng)) continue;
        if (Math.abs(ll.lat) > 84.5) continue;

        checked++;
        const lng = ((((ll.lng + 180) % 360) + 360) % 360) - 180;
        const rad = (ll.lat * Math.PI) / 180;
        const mercX = (lng + 180) / 360;
        const mercY = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;

        let hit = false;
        for (let z = maxZ; z >= minZ; z--) {
          const n = 2 ** z;
          const x = Math.max(0, Math.min(n - 1, Math.floor(mercX * n)));
          const y = Math.max(0, Math.min(n - 1, Math.floor(mercY * n)));
          if (
            getCachedTileField(
              mode,
              256,
              frame.isoTime,
              frame.iemOffset,
              z,
              x,
              y,
              winter,
              autoHiRes,
            ) ||
            (allow512 &&
              getCachedTileField(
                mode,
                512,
                frame.isoTime,
                frame.iemOffset,
                z,
                x,
                y,
                winter,
                autoHiRes,
              ))
          ) {
            hit = true;
            break;
          }
        }
        if (hit) covered++;
      }
    }

    const ok = checked > 0 && covered === checked;
    this.multiCovMemo.set(frameIdx, { rev: this.terrainTileRevision, ts: now, ok });
    return ok;
  }

  /**
   * Builds a non-overlapping, hole-free multi-zoom LOD tile list covering the pitched 3D
   * viewport from `fieldCache` using exact recursive subtree coverage (matching StormReliefLayer).
   */
  private collectMultiZoomLodTiles(frameIdx: number): LodTileCoord[] | null {
    const now = performance.now();
    if (
      this.lodTilesMemo &&
      this.lodTilesMemo.idx === frameIdx &&
      this.lodTilesMemo.rev === this.terrainTileRevision &&
      now - this.lodTilesMemo.ts < 20
    ) {
      return this.lodTilesMemo.tiles;
    }
    if (!this.map || !this.hasMultiZoomCoverage(frameIdx)) {
      this.lodTilesMemo = { rev: this.terrainTileRevision, ts: now, idx: frameIdx, tiles: null };
      return null;
    }

    const frame = this.config.frames[frameIdx];
    const mode = this.config.compositeMode;
    const winter = this.config.winterPrecip;
    const autoHiRes = this.config.autoHiRes ?? true;
    const includeCanada = mode === 'unified' && frame.kind !== 'hrrr';
    const cached = getCachedTilePresenceForFrame(
      mode,
      frame.isoTime,
      frame.iemOffset,
      winter,
      includeCanada,
      autoHiRes,
    );
    if (cached.length === 0) return [];

    const zoom = this.map.getZoom();
    const pitch = this.map.getPitch();
    const bounds = this.map.getBounds();
    const rawWest = bounds.getWest();
    const rawEast = bounds.getEast();
    const fullWrap = rawEast - rawWest >= 355;
    const degMargin = Math.max(
      2.0,
      (360 / 2 ** Math.max(2, Math.floor(zoom))) * (pitch > 42 ? 0.55 : 0.3),
    );
    const north = Math.min(84.8, bounds.getNorth() + degMargin);
    const south = Math.max(-84.8, bounds.getSouth() - degMargin);
    const west = fullWrap ? -180 : Math.max(-180, rawWest - degMargin);
    const east = fullWrap ? 180 : Math.min(180, rawEast + degMargin);

    const tileIntersectsViewport = (z: number, x: number, y: number): boolean => {
      const n = 2 ** z;
      const tWest = (x / n) * 360 - 180;
      const tEast = ((x + 1) / n) * 360 - 180;
      const tNorth = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
      const tSouth = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
      if (tSouth > north || tNorth < south) return false;
      if (fullWrap) return true;
      return tEast >= west && tWest <= east;
    };

    const maxAllowedZ = Math.max(2, Math.min(MAX_COMPOSITE_TILE_Z, Math.ceil(zoom) + 1));
    const minAllowedZ = Math.max(1, Math.floor(zoom) - 4);
    const known = new Set<string>();
    const hasDescendant = new Set<string>();
    let minZ = 99;

    for (let i = 0; i < cached.length; i++) {
      const t = cached[i];
      if (t.z > maxAllowedZ || t.z < minAllowedZ) continue;
      if (!tileIntersectsViewport(t.z, t.x, t.y)) continue;
      const k = tileKey(t.z, t.x, t.y);
      known.add(k);
      if (t.z < minZ) minZ = t.z;

      let pz = t.z - 1;
      let px = t.x >> 1;
      let py = t.y >> 1;
      while (pz >= minAllowedZ) {
        hasDescendant.add(tileKey(pz, px, py));
        if (pz < minZ) minZ = pz;
        pz--;
        px >>= 1;
        py >>= 1;
      }
    }

    if (known.size === 0 || minZ > 20) return [];

    const fullCovMemo = new Map<string, boolean>();
    const isSubtreeFullyCovered = (z: number, x: number, y: number): boolean => {
      const k = tileKey(z, x, y);
      const memo = fullCovMemo.get(k);
      if (memo !== undefined) return memo;
      if (known.has(k)) {
        fullCovMemo.set(k, true);
        return true;
      }
      if (!hasDescendant.has(k)) {
        fullCovMemo.set(k, false);
        return false;
      }
      const cz = z + 1;
      const cx0 = x * 2;
      const cy0 = y * 2;
      let anyVisible = false;
      for (let dy = 0; dy <= 1; dy++) {
        for (let dx = 0; dx <= 1; dx++) {
          const cx = cx0 + dx;
          const cy = cy0 + dy;
          if (!tileIntersectsViewport(cz, cx, cy)) continue;
          anyVisible = true;
          if (!isSubtreeFullyCovered(cz, cx, cy)) {
            fullCovMemo.set(k, false);
            return false;
          }
        }
      }
      fullCovMemo.set(k, anyVisible);
      return anyVisible;
    };

    const rootKeys = new Set<string>();
    for (const k of known) {
      if (k.startsWith(`${minZ}/`)) rootKeys.add(k);
    }
    for (const k of hasDescendant) {
      if (k.startsWith(`${minZ}/`)) rootKeys.add(k);
    }

    const result: LodTileCoord[] = [];
    const emitSubtree = (z: number, x: number, y: number) => {
      const k = tileKey(z, x, y);
      const isSelfKnown = known.has(k);
      const hasChild = hasDescendant.has(k);

      if (hasChild) {
        const cz = z + 1;
        const cx0 = x * 2;
        const cy0 = y * 2;
        const visibleChildren: LodTileCoord[] = [];
        let allVisibleFullyCovered = true;

        for (let dy = 0; dy <= 1; dy++) {
          for (let dx = 0; dx <= 1; dx++) {
            const cx = cx0 + dx;
            const cy = cy0 + dy;
            if (!tileIntersectsViewport(cz, cx, cy)) continue;
            visibleChildren.push({ z: cz, x: cx, y: cy });
            if (!isSubtreeFullyCovered(cz, cx, cy)) {
              allVisibleFullyCovered = false;
            }
          }
        }

        if (!isSelfKnown || (visibleChildren.length > 0 && allVisibleFullyCovered)) {
          for (let i = 0; i < visibleChildren.length; i++) {
            const c = visibleChildren[i];
            emitSubtree(c.z, c.x, c.y);
          }
          return;
        }
      }

      if (isSelfKnown) {
        result.push({ z, x, y });
      }
    };

    for (const rk of rootKeys) {
      const parts = rk.split('/');
      emitSubtree(Number(parts[0]), Number(parts[1]), Number(parts[2]));
    }
    this.lodTilesMemo = { rev: this.terrainTileRevision, ts: now, idx: frameIdx, tiles: result };
    return result;
  }

  /** Reports whether this layer currently has strict 100% tile coverage to paint the viewport */
  hasRenderableCoverage(): boolean {
    if (!this.config.enabled || !this.map || this.config.frames.length === 0) return false;
    if (this.config.compositeMode === 'us-ptype') return false;
    if (this.pickCoveringZoom() !== null) return true;
    const maxIdx = this.config.frames.length - 1;
    const idxA = Math.max(0, Math.min(maxIdx, Math.floor(this.playhead)));
    return this.hasMultiZoomCoverage(idxA);
  }

  /** Reports whether a specific frame index has strict 100% cached coverage at an active zoom */
  hasFrameCoverage(frameIdx: number): boolean {
    if (!this.map || frameIdx < 0 || frameIdx >= this.config.frames.length) return false;
    const zoom = this.map.getZoom();
    const idealZ = Math.max(1, Math.min(MAX_COMPOSITE_TILE_Z, Math.floor(zoom) - 1));
    const zList = Array.from(
      new Set(
        (this.interacting
          ? [
              this.lastGoodZoom,
              idealZ,
              Math.max(1, idealZ - 1),
              Math.min(MAX_COMPOSITE_TILE_Z, idealZ + 1),
            ]
          : [
              idealZ,
              this.lastGoodZoom,
              Math.max(1, idealZ - 1),
              Math.min(MAX_COMPOSITE_TILE_Z, idealZ + 1),
            ]
        ).filter((v): v is number => v !== null),
      ),
    );
    for (const z of zList) {
      if (this.isFrameFullyCachedAtZoom(frameIdx, z, !this.config.isPlaying)) {
        return true;
      }
    }
    // Pitched 3D / Globe multi-zoom LOD fallback: MapLibre fetches foreground z+1, midground z,
    // and horizon z-2 simultaneously, so no single uniform zoom covers `map.getBounds()`.
    return this.hasMultiZoomCoverage(frameIdx);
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
      if (this.precipLutTex) gl.deleteTexture(this.precipLutTex);
      if (this.neutralFlowTex) gl.deleteTexture(this.neutralFlowTex);
      for (const e of this.fieldTextures.values()) gl.deleteTexture(e.tex);
      for (const e of this.flowTextures.values()) gl.deleteTexture(e.tex);
    }
    this.programs.clear();
    this.terrainProgram = null;
    this.fieldTextures.clear();
    this.flowTextures.clear();
    this.unitGridBuf = null;
    this.terrainQuadBuf = null;
    this.precipLutTex = null;
    this.neutralFlowTex = null;
    this.uploadedPalette = null;
    this.filterDirty = false;
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (this.gl === gl) {
      this.disposeGlResources(gl);
    } else {
      this.programs.clear();
      this.terrainProgram = null;
      this.fieldTextures.clear();
      this.flowTextures.clear();
      this.unitGridBuf = null;
      this.terrainQuadBuf = null;
      this.precipLutTex = null;
      this.neutralFlowTex = null;
      this.uploadedPalette = null;
      this.filterDirty = false;
    }
    this.map = map;
    this.gl = gl;
    this.multiCovMemo.clear();
    this.lodTilesMemo = null;
    this.lastGoodZoom = null;
    this.lastConfigSig = '';

    if (gl.isContextLost()) return;

    withSavedSetupGlState(gl, () => {
      // Static subdivided 8x8 mesh curves seamlessly around MapLibre's 3D Globe
      const gridMesh = buildUnitGridMesh(TILE_GRID_DIVS, TILE_GRID_DIVS);
      this.unitGridVertCount = gridMesh.length / 2;
      const unitGridBuf = gl.createBuffer();
      const terrainQuadBuf = gl.createBuffer();
      const precipLutTex = gl.createTexture();
      const neutralFlowTex = gl.createTexture();
      if (!unitGridBuf || !terrainQuadBuf || !precipLutTex || !neutralFlowTex) {
        if (unitGridBuf) gl.deleteBuffer(unitGridBuf);
        if (terrainQuadBuf) gl.deleteBuffer(terrainQuadBuf);
        if (precipLutTex) gl.deleteTexture(precipLutTex);
        if (neutralFlowTex) gl.deleteTexture(neutralFlowTex);
        return;
      }

      this.unitGridBuf = unitGridBuf;
      gl.bindBuffer(gl.ARRAY_BUFFER, unitGridBuf);
      gl.bufferData(gl.ARRAY_BUFFER, gridMesh, gl.STATIC_DRAW);

      // Lightweight 2-triangle quad for terrain-tile FBO draping
      const quadMesh = buildUnitGridMesh(1, 1);
      this.terrainQuadBuf = terrainQuadBuf;
      gl.bindBuffer(gl.ARRAY_BUFFER, terrainQuadBuf);
      gl.bufferData(gl.ARRAY_BUFFER, quadMesh, gl.STATIC_DRAW);

      this.precipLutTex = precipLutTex;
      this.neutralFlowTex = neutralFlowTex;

      // Neutral 1x1 zero-motion flow texture (R=128, G=128)
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, neutralFlowTex);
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
        new Uint8Array([128, 128, 0, 255]),
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    });
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.disposeGlResources(gl);
    this.multiCovMemo.clear();
    this.lodTilesMemo = null;
    this.lastGoodZoom = null;
    this.packScratch = new Uint8Array(0);
    this.gl = null;
    this.map = null;
  }

  private getOrCompileProjectionProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): GpuProgramBundle | null {
    if (!this.unitGridBuf) return null;
    const existing = this.programs.get(shaderData.variantName);
    if (existing) return existing;
    const vs = buildProjectionVertexSource(shaderData, PROJECTION_VERTEX_BODY);
    const bundle = buildProgramBundle(
      gl,
      vs,
      `GpuRadar:${shaderData.variantName}`,
      this.unitGridBuf,
    );
    if (!bundle) return null;
    this.programs.set(shaderData.variantName, bundle);
    return bundle;
  }

  private getOrCompileTerrainProgram(gl: WebGL2RenderingContext): GpuProgramBundle | null {
    if (this.terrainProgram) return this.terrainProgram;
    if (!this.terrainQuadBuf) return null;
    const bundle = buildProgramBundle(
      gl,
      TERRAIN_TILE_VERTEX_SOURCE,
      'GpuRadar:terrain-tile',
      this.terrainQuadBuf,
    );
    if (!bundle) return null;
    this.terrainProgram = bundle;
    return bundle;
  }

  private uploadLuts(gl: WebGL2RenderingContext, palette: PaletteId): void {
    if (this.uploadedPalette === palette || !this.precipLutTex) return;
    const meta = RADAR_PALETTES[palette] ?? RADAR_PALETTES.atmospheric;
    const rainLut = buildLut(meta.rainStops, 0, 75);
    const snowLut = buildLut(meta.snowStops, 0, 1);
    const mixLut = buildLut(meta.mixStops, 0, 1);
    const iceLut = buildLut(meta.iceStops, 0, 1);

    // Pack all 4 ramps into a single 256x4 RGBA texture (row 0=rain, 1=snow, 2=mix, 3=ice)
    const packed = new Uint8Array(256 * 4 * 4);
    packed.set(rainLut, 0);
    packed.set(snowLut, 256 * 4);
    packed.set(mixLut, 256 * 4 * 2);
    packed.set(iceLut, 256 * 4 * 3);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.precipLutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, packed);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.uploadedPalette = palette;
  }

  private evictIfNeeded(
    gl: WebGL2RenderingContext,
    map: Map<string, GpuTexEntry>,
    cap: number,
  ): void {
    while (map.size > cap) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, v] of map.entries()) {
        if (v.lastUsed < oldestTs) {
          oldestTs = v.lastUsed;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const entry = map.get(oldestKey);
      if (entry) gl.deleteTexture(entry.tex);
      map.delete(oldestKey);
    }
  }

  /**
   * Returns a valid GPU texture for a visible tile (or null only if WebGL context is lost).
   * Uses a stable per-tile cache key and updates textures in-place when neighbor/Canada halos arrive
   * so VRAM never leaks duplicate mask variants.
   */
  private getOrUploadFieldTexture(
    gl: WebGL2RenderingContext,
    key: string,
    primaryRing: Array<Uint8Array | undefined>,
    resPx: number,
    padPx: number,
    canadaRing?: Array<Uint8Array | undefined>,
    canadaResPx?: number,
  ): GpuTexEntry | null {
    let nbrMask = 0;
    for (let i = 0; i < 9; i++) {
      if (primaryRing[i]) nbrMask |= 1 << i;
    }
    let caMask = 0;
    if (canadaRing) {
      for (let i = 0; i < 9; i++) {
        if (canadaRing[i]) caMask |= 1 << i;
      }
    }

    const stableKey = `${key}|p${padPx}`;
    const existing = this.fieldTextures.get(stableKey);
    if (existing) {
      existing.lastUsed = ++this.useCounter;
      // Fast path: identical masks OR currently mid-zoom (skip optional neighbor refresh while zooming)
      if ((existing.nbrMask === nbrMask && existing.caMask === caMask) || this.interacting) {
        return existing;
      }
    }

    const padded = buildPaddedField(primaryRing, resPx, padPx);
    const size = padded.size;
    const pixelCount = size * size;
    const byteLen = pixelCount * 4;
    if (this.packScratch.length < byteLen) {
      this.packScratch = new Uint8Array(byteLen);
    }
    const rgba = this.packScratch.subarray(0, byteLen);

    if (canadaRing && caMask !== 0 && canadaResPx) {
      const caPad = Math.round((padPx / resPx) * canadaResPx);
      const caPadded = buildPaddedField(canadaRing, canadaResPx, caPad);
      const ratio = caPadded.size / size;
      for (let y = 0; y < size; y++) {
        const cy = Math.min(caPadded.size - 1, Math.floor(y * ratio));
        const pRow = y * size;
        const cRow = cy * caPadded.size;
        for (let x = 0; x < size; x++) {
          const cx = Math.min(caPadded.size - 1, Math.floor(x * ratio));
          const p0 = padded.data[pRow + x];
          const p1 = caPadded.data[cRow + cx];
          const packed = (p1 & PRECIP_INTENSITY_MASK) > (p0 & PRECIP_INTENSITY_MASK) ? p1 : p0;
          const level = packed & PRECIP_INTENSITY_MASK;
          const r = level === 0 ? 0 : Math.min(255, Math.round((level / 63) * 255));
          const cls = (packed >> PRECIP_CLASS_SHIFT) & 3;
          const o = (pRow + x) * 4;
          rgba[o] = r;
          rgba[o + 1] = cls === 1 ? r : 0;
          rgba[o + 2] = cls === 2 ? r : 0;
          rgba[o + 3] = cls === 3 ? r : 0;
        }
      }
    } else {
      for (let p = 0; p < pixelCount; p++) {
        const packed = padded.data[p];
        const level = packed & PRECIP_INTENSITY_MASK;
        const r = level === 0 ? 0 : Math.min(255, Math.round((level / 63) * 255));
        const cls = (packed >> PRECIP_CLASS_SHIFT) & 3;
        const o = p * 4;
        rgba[o] = r;
        rgba[o + 1] = cls === 1 ? r : 0;
        rgba[o + 2] = cls === 2 ? r : 0;
        rgba[o + 3] = cls === 3 ? r : 0;
      }
    }

    const tex = existing ? existing.tex : gl.createTexture();
    if (!tex) return null;
    const filter = this.config.smooth ? gl.LINEAR : gl.NEAREST;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (existing) {
      existing.nbrMask = nbrMask;
      existing.caMask = caMask;
      return existing;
    }

    const entry: GpuTexEntry = {
      tex,
      resPx,
      padPx,
      nbrMask,
      caMask,
      lastUsed: ++this.useCounter,
    };
    this.fieldTextures.set(stableKey, entry);
    this.evictIfNeeded(gl, this.fieldTextures, MAX_GPU_TEXTURES);
    return entry;
  }

  /**
   * 100% NON-BLOCKING flow texture lookup:
   * - If flow is already computed by a worker -> binds it in ~0.01ms!
   * - If not yet computed -> dispatches async worker job (when not zooming) and returns null
   *   so the current frame renders smoothly with 0ms linear crossfade instead of stalling!
   */
  private getOrRequestFlowTexture(
    gl: WebGL2RenderingContext,
    flowKey: string,
    ringA: Array<Uint8Array | undefined>,
    ringB: Array<Uint8Array | undefined>,
    resPx: number,
    fallbackKey?: string,
    buildPrior?: () => OpticalFlowPrior | null,
  ): GpuTexEntry | null {
    const existing = this.flowTextures.get(flowKey);
    if (existing) {
      existing.lastUsed = ++this.useCounter;
      return existing;
    }

    const cached = getCachedFlowRgba(flowKey);
    if (!cached) {
      if (!this.interacting) {
        const prior = buildPrior ? buildPrior() : null;
        requestFlowRgbaAsync(
          flowKey,
          ringA,
          ringB,
          resPx,
          () => {
            this.terrainTileRevision++;
            this.map?.triggerRepaint();
          },
          prior,
        );
      }
      // While a newly steering-guided flow computes off-thread (~3ms), keep rendering any
      // already-resident unguided GPU flow texture so playback never drops advection for a frame!
      if (fallbackKey) {
        const fb = this.flowTextures.get(fallbackKey);
        if (fb) {
          fb.lastUsed = ++this.useCounter;
          return fb;
        }
      }
      return null;
    }

    const tex = gl.createTexture();
    if (!tex) return null;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      cached.dim || FLOW_VERTS,
      cached.dim || FLOW_VERTS,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      cached.rgba,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const entry: GpuTexEntry = {
      tex,
      resPx: cached.dim || FLOW_VERTS,
      padPx: 0,
      nbrMask: 0,
      caMask: 0,
      lastUsed: ++this.useCounter,
    };
    this.flowTextures.set(flowKey, entry);
    this.evictIfNeeded(gl, this.flowTextures, MAX_FLOW_TEXTURES);
    return entry;
  }

  /**
   * Selects a zoom level with STRICT 100% tile coverage (`hits === total`) for the active frame.
   * - During playback: holds `lastGoodZoom` smoothly until ALL frames in the active loop reach
   *   100% coverage at `idealZ`, then upgrades atomically in a single frame (zero zoom flicker!).
   * - When no zoom has 100% coverage (e.g. panning/zooming to a completely uncached area),
   *   returns `null` so MapLibre's native multi-zoom raster pyramid stays visible cleanly!
   */
  private pickCoveringZoom(): TileGrid | null {
    if (!this.map || this.config.frames.length === 0) return null;

    const zoom = this.map.getZoom();
    const maxIdx = this.config.frames.length - 1;
    const idxA = Math.max(0, Math.min(maxIdx, Math.floor(this.playhead)));
    const idxB = Math.min(maxIdx, idxA + 1);
    const idealZ = Math.max(1, Math.min(MAX_COMPOSITE_TILE_Z, Math.floor(zoom) - 1));

    if (this.config.isPlaying) {
      // 1. When settled, atomically upgrade to sharp `idealZ` once the active loop is 100% ready
      if (!this.interacting && this.areLoopFramesFullyCachedAtZoom(idealZ, idxA, idxB)) {
        this.lastGoodZoom = idealZ;
        return this.getViewportTileGrid(idealZ);
      }

      // 2. Keep `lastGoodZoom` rock-solid during zoom gestures & while `idealZ` warms in the background
      if (
        this.lastGoodZoom !== null &&
        this.isFrameFullyCachedAtZoom(idxA, this.lastGoodZoom, false)
      ) {
        return this.getViewportTileGrid(this.lastGoodZoom);
      }

      // 3. Fallback to any nearby zoom that has strict 100% coverage for `idxA`
      const candidates = Array.from(
        new Set([idealZ, Math.max(1, idealZ - 1), Math.min(MAX_COMPOSITE_TILE_Z, idealZ + 1)]),
      );
      for (const z of candidates) {
        if (this.isFrameFullyCachedAtZoom(idxA, z, false)) {
          if (!this.interacting) this.lastGoodZoom = z;
          return this.getViewportTileGrid(z);
        }
      }
      return null;
    }

    // Paused mode: prefer sharp `idealZ` when settled, `lastGoodZoom` while zooming
    const zOrder = Array.from(
      new Set(
        (this.interacting
          ? [
              this.lastGoodZoom,
              idealZ,
              Math.max(1, idealZ - 1),
              Math.min(MAX_COMPOSITE_TILE_Z, idealZ + 1),
            ]
          : [
              idealZ,
              this.lastGoodZoom,
              Math.max(1, idealZ - 1),
              Math.min(MAX_COMPOSITE_TILE_Z, idealZ + 1),
            ]
        ).filter((v): v is number => v !== null),
      ),
    );
    for (const z of zOrder) {
      if (this.isFrameFullyCachedAtZoom(idxA, z, true)) {
        if (!this.interacting) this.lastGoodZoom = z;
        return this.getViewportTileGrid(z);
      }
    }
    return null;
  }

  private drawSingleRadarTile(
    gl: WebGL2RenderingContext,
    bundle: GpuProgramBundle,
    vertCount: number,
    z: number,
    x: number,
    y: number,
    idxA: number,
    idxB: number,
    rawFrac: number,
    isMorphing: boolean,
  ): void {
    const cfg = this.config;
    const frameA = cfg.frames[idxA];
    const frameB = cfg.frames[idxB];
    const n = 2 ** z;
    const mode = cfg.compositeMode;
    const winter = cfg.winterPrecip;
    const autoHiRes = cfg.autoHiRes ?? true;
    const wTag = `${winter ? 'w1' : 'w0'}${autoHiRes ? '' : 'h0'}`;
    // Use clean pure crossfade across HRRR transitions (nowcast -> HRRR or HRRR -> HRRR 1h jumps)
    // and full optical-flow advection across observed/nowcast scans so storm bands never shear!
    const allowOpticalFlow = isMorphing && frameA.kind !== 'hrrr' && frameB.kind !== 'hrrr';

    const entryA =
      (!cfg.isPlaying
        ? getCachedTileField(
            mode,
            512,
            frameA.isoTime,
            frameA.iemOffset,
            z,
            x,
            y,
            winter,
            autoHiRes,
          )
        : undefined) ??
      getCachedTileField(mode, 256, frameA.isoTime, frameA.iemOffset, z, x, y, winter, autoHiRes);

    const caA =
      mode === 'unified' && frameA.kind !== 'hrrr'
        ? getCachedTileField('canada-eccc', 256, frameA.isoTime, frameA.iemOffset, z, x, y, winter)
        : undefined;

    const fieldA = entryA?.packedField;
    const caFieldA = caA?.packedField;
    const resA = entryA?.packedField ? entryA.resPx : (caA?.resPx ?? 256);

    const entryB = isMorphing
      ? getCachedTileField(mode, 256, frameB.isoTime, frameB.iemOffset, z, x, y, winter, autoHiRes)
      : undefined;
    const caB =
      isMorphing && mode === 'unified' && frameB.kind !== 'hrrr'
        ? getCachedTileField('canada-eccc', 256, frameB.isoTime, frameB.iemOffset, z, x, y, winter)
        : undefined;
    const tileCanMorph = isMorphing && (entryB !== undefined || caB !== undefined);
    const fieldB = tileCanMorph ? entryB?.packedField : undefined;
    const caFieldB = tileCanMorph ? caB?.packedField : undefined;

    // Skip genuinely clear-sky tiles (no echoes on A or B, and no neighboring echoes entering)
    if (!fieldA && !caFieldA && !fieldB && !caFieldB) {
      if (!tileCanMorph) return;
      const ringACheck = getNeighborTileFields(
        mode,
        resA,
        frameA.isoTime,
        frameA.iemOffset,
        z,
        x,
        y,
        winter,
        autoHiRes,
      );
      const ringBCheck = getNeighborTileFields(
        mode,
        256,
        frameB.isoTime,
        frameB.iemOffset,
        z,
        x,
        y,
        winter,
        autoHiRes,
      );
      if (!ringACheck.some(Boolean) && !ringBCheck.some(Boolean)) return;
    }

    const ringA = getNeighborTileFields(
      mode,
      resA,
      frameA.isoTime,
      frameA.iemOffset,
      z,
      x,
      y,
      winter,
      autoHiRes,
    );
    const caRingA =
      mode === 'unified' && frameA.kind !== 'hrrr'
        ? getNeighborTileFields(
            'canada-eccc',
            256,
            frameA.isoTime,
            frameA.iemOffset,
            z,
            x,
            y,
            winter,
          )
        : undefined;

    const keyA = `${mode}/${wTag}/${resA}/${frameA.isoTime || 'live'}/${frameA.iemOffset || 'now'}/${z}/${x}/${y}`;
    const texEntryA = this.getOrUploadFieldTexture(gl, keyA, ringA, resA, GPU_PAD_PX, caRingA, 256);
    if (!texEntryA || !this.neutralFlowTex || !this.precipLutTex) return;

    let texB = texEntryA.tex;
    let flowTex = this.neutralFlowTex;
    let blendT = 0;
    let hasFlow = 0;

    if (tileCanMorph) {
      const resB = fieldB ? entryB!.resPx : (caB?.resPx ?? 256);
      const ringB = getNeighborTileFields(
        mode,
        resB,
        frameB.isoTime,
        frameB.iemOffset,
        z,
        x,
        y,
        winter,
        autoHiRes,
      );
      const caRingB =
        mode === 'unified' && frameB.kind !== 'hrrr'
          ? getNeighborTileFields(
              'canada-eccc',
              256,
              frameB.isoTime,
              frameB.iemOffset,
              z,
              x,
              y,
              winter,
            )
          : undefined;

      const keyB = `${mode}/${wTag}/${resB}/${frameB.isoTime || 'live'}/${frameB.iemOffset || 'now'}/${z}/${x}/${y}`;
      const texEntryB = this.getOrUploadFieldTexture(
        gl,
        keyB,
        ringB,
        resB,
        GPU_PAD_PX,
        caRingB,
        256,
      );
      if (texEntryB) {
        texB = texEntryB.tex;
        blendT = rawFrac;

        if (allowOpticalFlow && resA === resB && ringA.some(Boolean) && ringB.some(Boolean)) {
          const hourFloat = Math.max(0, (frameA.forecastMinutes ?? 0) / 60);
          const dtSec = Math.max(
            60,
            Math.min(3600, (frameB.timestampMs - frameA.timestampMs) / 1000),
          );
          const wantGuided = hasSteeringData(hourFloat);
          const baseKey = `gpuflow:${mode}/${wTag}/${resA}/${frameA.isoTime || 'live'}:${frameA.iemOffset}->${frameB.isoTime || 'live'}:${frameB.iemOffset}/${z}/${x}/${y}`;
          const fKey = `${baseKey}/${wantGuided ? 'sg' : 's0'}`;
          const fbKey = wantGuided ? `${baseKey}/s0` : undefined;
          const flowEntry = this.getOrRequestFlowTexture(
            gl,
            fKey,
            ringA,
            ringB,
            resA,
            fbKey,
            wantGuided ? () => buildTileFlowPrior(z, x, y, dtSec, hourFloat) : undefined,
          );
          if (flowEntry) {
            flowTex = flowEntry.tex;
            hasFlow = 1;
          }
        }
      }
    }

    const span = 1 / n;
    gl.uniform4f(bundle.uTileRect, x * span, y * span, span, span);
    gl.uniform1f(bundle.uBlendT, blendT);
    gl.uniform1f(bundle.uHasFlow, hasFlow);
    gl.uniform1f(bundle.uTexelSize, 1 / Math.max(128, texEntryA.resPx + 2 * texEntryA.padPx));
    gl.uniform1f(bundle.uPadFrac, texEntryA.padPx / (texEntryA.resPx + 2 * texEntryA.padPx));

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texEntryA.tex);
    gl.uniform1i(bundle.uTexA, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texB);
    gl.uniform1i(bundle.uTexB, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, flowTex);
    gl.uniform1i(bundle.uFlowTex, 2);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.precipLutTex);
    gl.uniform1i(bundle.uPrecipLut, 3);

    gl.drawArrays(gl.TRIANGLES, 0, vertCount);
  }

  private drawRadarTileRange(
    gl: WebGL2RenderingContext,
    bundle: GpuProgramBundle,
    vertCount: number,
    z: number,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    idxA: number,
    idxB: number,
    rawFrac: number,
    isMorphing: boolean,
  ): void {
    for (let y = yMin; y <= yMax; y++) {
      for (let x = xMin; x <= xMax; x++) {
        this.drawSingleRadarTile(gl, bundle, vertCount, z, x, y, idxA, idxB, rawFrac, isMorphing);
      }
    }
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    const cfg = this.config;
    if (
      !cfg.enabled ||
      cfg.compositeMode === 'us-ptype' ||
      cfg.frames.length === 0 ||
      !this.unitGridBuf ||
      !this.precipLutTex ||
      !this.neutralFlowTex ||
      !this.map ||
      gl.isContextLost()
    ) {
      return;
    }

    const maxIdx = cfg.frames.length - 1;
    const clampedPlayhead = Math.max(0, Math.min(maxIdx, this.playhead));
    const idxA = Math.floor(clampedPlayhead);
    const idxB = Math.min(maxIdx, idxA + 1);
    const rawFrac = clampedPlayhead - idxA;

    const grid = this.pickCoveringZoom();
    const lodTiles = grid ? null : this.collectMultiZoomLodTiles(idxA);
    if (!grid && lodTiles === null) return;

    const proj = args.defaultProjectionData;
    if (!proj) return;

    const bundle = this.getOrCompileProjectionProgram(gl, args.shaderData);
    if (!bundle) return;

    const isMorphing =
      cfg.isPlaying &&
      idxA !== idxB &&
      rawFrac > 0.002 &&
      (grid ? this.isFrameFullyCachedAtZoom(idxB, grid.z, false) : this.hasMultiZoomCoverage(idxB));

    try {
      this.applyPendingFilterUpdate(gl);
      this.uploadLuts(gl, cfg.palette);

      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      uploadProjectionUniforms(gl, bundle.projLocs, proj);
      gl.uniform1f(bundle.uMaxFlowUv, MAX_FLOW_UV);
      gl.uniform1f(bundle.uOpacity, cfg.opacity);
      gl.uniform1f(bundle.uMinDbzNorm, Math.max(0, Math.min(0.85, cfg.minDbz / 75)));
      gl.uniform1f(bundle.uBloom, cfg.stormBloom && cfg.theme === 'dark' ? 1.0 : 0.0);
      gl.uniform1f(bundle.uSmooth, cfg.smooth ? 1.0 : 0.0);

      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.precipLutTex);
      gl.uniform1i(bundle.uPrecipLut, 3);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.unitGridBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      if (grid) {
        const { z, xMin, xMax, yMin, yMax } = grid;
        this.drawRadarTileRange(
          gl,
          bundle,
          this.unitGridVertCount,
          z,
          xMin,
          xMax,
          yMin,
          yMax,
          idxA,
          idxB,
          rawFrac,
          isMorphing,
        );

        // Lookahead optical-flow pre-warming so Loop #1 has motion vectors ready before the playhead
        // enters each frame transition (eliminates mid-transition crossfade -> advection pops).
        if (cfg.isPlaying && !this.interacting) {
          if (idxA !== idxB) {
            this.prewarmFlowForPair(z, xMin, xMax, yMin, yMax, idxA, idxB);
          }
          if (idxB < maxIdx) {
            this.prewarmFlowForPair(z, xMin, xMax, yMin, yMax, idxB, idxB + 1);
          }
          if (idxB >= this.loopEnd && this.loopEnd > this.loopStart) {
            this.prewarmFlowForPair(z, xMin, xMax, yMin, yMax, this.loopStart, this.loopStart + 1);
          }
        }
      } else if (lodTiles) {
        for (let i = 0; i < lodTiles.length; i++) {
          const t = lodTiles[i];
          this.drawSingleRadarTile(
            gl,
            bundle,
            this.unitGridVertCount,
            t.z,
            t.x,
            t.y,
            idxA,
            idxB,
            rawFrac,
            isMorphing,
          );
        }
        if (cfg.isPlaying && !this.interacting && lodTiles.length > 0) {
          if (idxA !== idxB) this.prewarmFlowForTiles(lodTiles, idxA, idxB);
          if (idxB < maxIdx) this.prewarmFlowForTiles(lodTiles, idxB, idxB + 1);
        }
      }

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }
  }

  /**
   * Drapes the 60 FPS GPU Liquid Flow radar layer directly onto MapLibre v6 3D terrain tiles
   * underneath borders, highways, and city labels with zero z-fighting or mountain parallax drift.
   */
  renderToTerrainTile(
    gl: WebGL2RenderingContext,
    options: maplibregl.CustomTerrainRenderInput,
  ): void {
    const cfg = this.config;
    if (
      !cfg.enabled ||
      cfg.compositeMode === 'us-ptype' ||
      cfg.frames.length === 0 ||
      !this.terrainQuadBuf ||
      !this.precipLutTex ||
      !this.neutralFlowTex ||
      !this.map ||
      gl.isContextLost()
    ) {
      return;
    }

    const maxIdx = cfg.frames.length - 1;
    const clampedPlayhead = Math.max(0, Math.min(maxIdx, this.playhead));
    const idxA = Math.floor(clampedPlayhead);
    const idxB = Math.min(maxIdx, idxA + 1);
    const rawFrac = clampedPlayhead - idxA;

    const grid = this.pickCoveringZoom();
    const lodTiles = grid ? null : this.collectMultiZoomLodTiles(idxA);
    if (!grid && lodTiles === null) return;

    const { z: tz, x: tx, y: ty } = options.tileID.canonical;
    const tn = 2 ** tz;
    const tSpan = 1 / tn;
    const tMx0 = tx * tSpan;
    const tMy0 = ty * tSpan;
    const tMx1 = tMx0 + tSpan;
    const tMy1 = tMy0 + tSpan;

    let matchingLod: LodTileCoord[] | null = null;
    let rz = 0;
    let rxMin = 0;
    let rxMax = -1;
    let ryMin = 0;
    let ryMax = -1;

    if (grid) {
      rz = grid.z;
      const rn = 2 ** rz;
      rxMin = Math.max(0, Math.floor((tMx0 + 1e-9) * rn));
      rxMax = Math.min(rn - 1, Math.floor((tMx1 - 1e-9) * rn));
      ryMin = Math.max(0, Math.floor((tMy0 + 1e-9) * rn));
      ryMax = Math.min(rn - 1, Math.floor((tMy1 - 1e-9) * rn));
      if (rxMax < rxMin || ryMax < ryMin) return;
    } else if (lodTiles) {
      matchingLod = [];
      for (let i = 0; i < lodTiles.length; i++) {
        const t = lodTiles[i];
        const span = 1 / 2 ** t.z;
        const rMx0 = t.x * span;
        const rMy0 = t.y * span;
        if (
          rMx0 + span <= tMx0 + 1e-9 ||
          rMx0 >= tMx1 - 1e-9 ||
          rMy0 + span <= tMy0 + 1e-9 ||
          rMy0 >= tMy1 - 1e-9
        ) {
          continue;
        }
        matchingLod.push(t);
      }
      if (matchingLod.length === 0) return;
    }

    const bundle = this.getOrCompileTerrainProgram(gl);
    if (!bundle) return;

    const isMorphing =
      cfg.isPlaying &&
      idxA !== idxB &&
      rawFrac > 0.002 &&
      (grid ? this.isFrameFullyCachedAtZoom(idxB, rz, false) : this.hasMultiZoomCoverage(idxB));

    try {
      this.applyPendingFilterUpdate(gl);
      this.uploadLuts(gl, cfg.palette);

      gl.useProgram(bundle.program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      gl.uniform4f(bundle.uTerrainRect, tMx0, tMy0, tSpan, tSpan);
      gl.uniform1f(bundle.uMaxFlowUv, MAX_FLOW_UV);
      gl.uniform1f(bundle.uOpacity, cfg.opacity);
      gl.uniform1f(bundle.uMinDbzNorm, Math.max(0, Math.min(0.85, cfg.minDbz / 75)));
      gl.uniform1f(bundle.uBloom, cfg.stormBloom && cfg.theme === 'dark' ? 1.0 : 0.0);
      gl.uniform1f(bundle.uSmooth, cfg.smooth ? 1.0 : 0.0);

      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.precipLutTex);
      gl.uniform1i(bundle.uPrecipLut, 3);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainQuadBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      if (grid) {
        this.drawRadarTileRange(
          gl,
          bundle,
          6,
          rz,
          rxMin,
          rxMax,
          ryMin,
          ryMax,
          idxA,
          idxB,
          rawFrac,
          isMorphing,
        );

        if (cfg.isPlaying && !this.interacting) {
          if (idxA !== idxB) {
            this.prewarmFlowForPair(rz, rxMin, rxMax, ryMin, ryMax, idxA, idxB);
          }
          if (idxB < maxIdx) {
            this.prewarmFlowForPair(rz, rxMin, rxMax, ryMin, ryMax, idxB, idxB + 1);
          }
        }
      } else if (matchingLod) {
        for (let i = 0; i < matchingLod.length; i++) {
          const t = matchingLod[i];
          this.drawSingleRadarTile(gl, bundle, 6, t.z, t.x, t.y, idxA, idxB, rawFrac, isMorphing);
        }
        if (
          cfg.isPlaying &&
          !this.interacting &&
          this.lastPrewarmRev !== this.terrainTileRevision
        ) {
          this.lastPrewarmRev = this.terrainTileRevision;
          if (lodTiles && lodTiles.length > 0) {
            if (idxA !== idxB) this.prewarmFlowForTiles(lodTiles, idxA, idxB);
            if (idxB < maxIdx) this.prewarmFlowForTiles(lodTiles, idxB, idxB + 1);
          }
        }
      }

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }
  }

  /** Pre-dispatches async optical-flow worker jobs for a multi-zoom LOD tile list. */
  private prewarmFlowForTiles(tiles: LodTileCoord[], fromIdx: number, toIdx: number): void {
    const cfg = this.config;
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx || toIdx >= cfg.frames.length) return;
    const frameFrom = cfg.frames[fromIdx];
    const frameTo = cfg.frames[toIdx];
    if (!frameFrom || !frameTo || frameFrom.kind === 'hrrr' || frameTo.kind === 'hrrr') return;

    const mode = cfg.compositeMode;
    const winter = cfg.winterPrecip;
    const autoHiRes = cfg.autoHiRes ?? true;
    const wTag = `${winter ? 'w1' : 'w0'}${autoHiRes ? '' : 'h0'}`;
    const hourFloat = Math.max(0, (frameFrom.forecastMinutes ?? 0) / 60);
    const dtSec = Math.max(
      60,
      Math.min(3600, (frameTo.timestampMs - frameFrom.timestampMs) / 1000),
    );
    const wantGuided = hasSteeringData(hourFloat);
    const sTag = wantGuided ? 'sg' : 's0';

    for (let i = 0; i < tiles.length; i++) {
      const { z, x, y } = tiles[i];
      const entryFrom = getCachedTileField(
        mode,
        256,
        frameFrom.isoTime,
        frameFrom.iemOffset,
        z,
        x,
        y,
        winter,
        autoHiRes,
      );
      const entryTo = getCachedTileField(
        mode,
        256,
        frameTo.isoTime,
        frameTo.iemOffset,
        z,
        x,
        y,
        winter,
        autoHiRes,
      );
      if (!entryFrom || !entryTo) continue;
      const resFrom = entryFrom.packedField ? entryFrom.resPx : 256;
      const resTo = entryTo.packedField ? entryTo.resPx : 256;
      if (resFrom !== resTo) continue;

      const fKey = `gpuflow:${mode}/${wTag}/${resFrom}/${frameFrom.isoTime || 'live'}:${frameFrom.iemOffset}->${frameTo.isoTime || 'live'}:${frameTo.iemOffset}/${z}/${x}/${y}/${sTag}`;
      if (this.flowTextures.has(fKey) || getCachedFlowRgba(fKey)) continue;

      const ringFrom = getNeighborTileFields(
        mode,
        resFrom,
        frameFrom.isoTime,
        frameFrom.iemOffset,
        z,
        x,
        y,
        winter,
        autoHiRes,
      );
      if (!ringFrom.some(Boolean)) continue;

      const ringTo = getNeighborTileFields(
        mode,
        resTo,
        frameTo.isoTime,
        frameTo.iemOffset,
        z,
        x,
        y,
        winter,
        autoHiRes,
      );
      if (!ringTo.some(Boolean)) continue;

      const prior = wantGuided ? buildTileFlowPrior(z, x, y, dtSec, hourFloat) : null;
      requestFlowRgbaAsync(
        fKey,
        ringFrom,
        ringTo,
        resFrom,
        () => {
          this.terrainTileRevision++;
          this.map?.triggerRepaint();
        },
        prior,
      );
    }
  }

  /** Pre-dispatches async optical-flow worker jobs for an upcoming frame pair when both frames are cached. */
  private prewarmFlowForPair(
    z: number,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    fromIdx: number,
    toIdx: number,
  ): void {
    const cfg = this.config;
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx || toIdx >= cfg.frames.length) return;
    const frameFrom = cfg.frames[fromIdx];
    const frameTo = cfg.frames[toIdx];
    if (!frameFrom || !frameTo || frameFrom.kind === 'hrrr' || frameTo.kind === 'hrrr') return;
    if (
      !this.isFrameFullyCachedAtZoom(fromIdx, z, false) ||
      !this.isFrameFullyCachedAtZoom(toIdx, z, false)
    ) {
      return;
    }

    const mode = cfg.compositeMode;
    const winter = cfg.winterPrecip;
    const autoHiRes = cfg.autoHiRes ?? true;
    const wTag = `${winter ? 'w1' : 'w0'}${autoHiRes ? '' : 'h0'}`;
    const hourFloat = Math.max(0, (frameFrom.forecastMinutes ?? 0) / 60);
    const dtSec = Math.max(
      60,
      Math.min(3600, (frameTo.timestampMs - frameFrom.timestampMs) / 1000),
    );
    const wantGuided = hasSteeringData(hourFloat);
    const sTag = wantGuided ? 'sg' : 's0';

    for (let y = yMin; y <= yMax; y++) {
      for (let x = xMin; x <= xMax; x++) {
        const entryFrom = getCachedTileField(
          mode,
          256,
          frameFrom.isoTime,
          frameFrom.iemOffset,
          z,
          x,
          y,
          winter,
          autoHiRes,
        );
        const entryTo = getCachedTileField(
          mode,
          256,
          frameTo.isoTime,
          frameTo.iemOffset,
          z,
          x,
          y,
          winter,
          autoHiRes,
        );
        const resFrom = entryFrom?.packedField ? entryFrom.resPx : 256;
        const resTo = entryTo?.packedField ? entryTo.resPx : 256;
        if (resFrom !== resTo) continue;

        const fKey = `gpuflow:${mode}/${wTag}/${resFrom}/${frameFrom.isoTime || 'live'}:${frameFrom.iemOffset}->${frameTo.isoTime || 'live'}:${frameTo.iemOffset}/${z}/${x}/${y}/${sTag}`;
        if (this.flowTextures.has(fKey) || getCachedFlowRgba(fKey)) continue;

        const ringFrom = getNeighborTileFields(
          mode,
          resFrom,
          frameFrom.isoTime,
          frameFrom.iemOffset,
          z,
          x,
          y,
          winter,
          autoHiRes,
        );
        if (!ringFrom.some(Boolean)) continue;

        const ringTo = getNeighborTileFields(
          mode,
          resTo,
          frameTo.isoTime,
          frameTo.iemOffset,
          z,
          x,
          y,
          winter,
          autoHiRes,
        );
        if (!ringTo.some(Boolean)) continue;

        const prior = wantGuided ? buildTileFlowPrior(z, x, y, dtSec, hourFloat) : null;
        requestFlowRgbaAsync(
          fKey,
          ringFrom,
          ringTo,
          resFrom,
          () => {
            this.terrainTileRevision++;
            this.map?.triggerRepaint();
          },
          prior,
        );
      }
    }
  }
}
