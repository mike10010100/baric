import * as maplibregl from 'maplibre-gl';
import { RADAR_PALETTES, buildLut } from '../data/palettes';
import {
  FLOW_VERTS,
  MAX_FLOW_UV,
  buildPaddedField,
} from '../providers/opticalFlow';
import {
  getCachedFlowRgba,
  getCachedTileField,
  getNeighborTileFields,
  requestFlowRgbaAsync,
} from '../providers/tileHarmonizer';
import type {
  CompositeMode,
  PaletteId,
  ResolvedTheme,
  TimelineFrame,
} from '../types/radar';

const VERTEX_SHADER = `
attribute vec2 a_mercator;
attribute vec2 a_uv;

uniform mat4 u_matrix;
varying vec2 v_uv;

void main() {
  v_uv = a_uv;
  gl_Position = u_matrix * vec4(a_mercator, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision mediump float;

varying vec2 v_uv;

uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform sampler2D u_flowTex;
uniform sampler2D u_rainLut;
uniform sampler2D u_snowLut;

uniform float u_blendT;
uniform float u_hasFlow;
uniform float u_maxFlowUv;
uniform float u_opacity;
uniform float u_minDbzNorm;
uniform float u_bloom;
uniform float u_texelSize;
uniform float u_padFrac; // padPx / (resPx + 2*padPx), maps tile [0..1] into padded halo texture

vec2 tileUvToPadded(vec2 uv) {
  return u_padFrac + uv * (1.0 - 2.0 * u_padFrac);
}

vec2 sampleAdvected(vec2 uv) {
  if (u_blendT <= 0.001) {
    return texture2D(u_texA, tileUvToPadded(uv)).rg;
  }
  if (u_blendT >= 0.999) {
    return texture2D(u_texB, tileUvToPadded(uv)).rg;
  }
  vec2 flow = vec2(0.0);
  if (u_hasFlow > 0.5) {
    // Align tile uv [0..1] cleanly onto 9x9 world-aligned corner vertices (0.5/9 .. 8.5/9)
    vec2 flowUv = (uv * 8.0 + 0.5) / 9.0;
    flow = (texture2D(u_flowTex, flowUv).rg - 0.50196) * 2.0 * u_maxFlowUv;
  }
  vec2 uvA = clamp(tileUvToPadded(uv - flow * u_blendT), 0.0, 1.0);
  vec2 uvB = clamp(tileUvToPadded(uv + flow * (1.0 - u_blendT)), 0.0, 1.0);
  vec2 sA = texture2D(u_texA, uvA).rg;
  vec2 sB = texture2D(u_texB, uvB).rg;
  return mix(sA, sB, u_blendT);
}

void main() {
  vec2 val = sampleAdvected(v_uv);
  float intensity = val.r;
  float snowWeight = val.g;

  // Optional atmospheric bloom halo around severe convective cores (>= 45 dBZ)
  float bloomGlow = 0.0;
  vec3 bloomTint = vec3(0.0);
  if (u_bloom > 0.5) {
    float r1 = u_texelSize * 2.6;
    float r2 = u_texelSize * 5.6;
    float acc = 0.0;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2( r1, 0.0), 0.0, 1.0)).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(-r1, 0.0), 0.0, 1.0)).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(0.0,  r1), 0.0, 1.0)).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(0.0, -r1), 0.0, 1.0)).r - 0.58);
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2( r2,  r2), 0.0, 1.0)).r - 0.62) * 0.65;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(-r2,  r2), 0.0, 1.0)).r - 0.62) * 0.65;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2( r2, -r2), 0.0, 1.0)).r - 0.62) * 0.65;
    acc += max(0.0, sampleAdvected(clamp(v_uv + vec2(-r2, -r2), 0.0, 1.0)).r - 0.62) * 0.65;
    bloomGlow = clamp(acc * 0.55, 0.0, 0.52);
    if (bloomGlow > 0.004) {
      bloomTint = texture2D(u_rainLut, vec2(0.84, 0.5)).rgb;
    }
  }

  if (intensity < 0.018 && bloomGlow < 0.005) {
    discard;
  }

  vec4 rainCol = texture2D(u_rainLut, vec2(clamp(intensity, 0.0, 1.0), 0.5));
  vec4 snowCol = texture2D(u_snowLut, vec2(clamp(intensity, 0.0, 1.0), 0.5));
  vec4 color = mix(rainCol, snowCol, clamp(snowWeight, 0.0, 1.0));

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
  gl_FragColor = vec4(premul, finalAlpha);
}
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('Unable to create GPU radar shader');
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`GPU radar shader error: ${log}`);
  }
  return sh;
}

interface GpuTexEntry {
  tex: WebGLTexture;
  resPx: number;
  padPx: number;
  lastUsed: number;
}

export interface GpuRadarConfig {
  enabled: boolean;
  compositeMode: CompositeMode;
  palette: PaletteId;
  opacity: number;
  smooth: boolean;
  minDbz: number;
  stormBloom: boolean;
  theme: ResolvedTheme;
  frames: TimelineFrame[];
  /** Continuous floating-point frame index (e.g. 4.35 during 60 FPS Liquid Flow) */
  playhead: number;
  isPlaying: boolean;
}

const MAX_GPU_TEXTURES = 84;
const MAX_FLOW_TEXTURES = 48;
const MAX_UPLOADS_PER_FRAME = 4;

/**
 * Custom MapLibre GL WebGL Composite Radar Shader Layer.
 *
 * Reads palette-independent 1-byte intensity fields directly from RAM (`fieldCache`)
 * and executes:
 * - 60 FPS bidirectional Optical-Flow "Liquid Loop" morphing between adjacent timestamps
 * - Real-time GPU dBZ Core Isolation thresholding (0..50 dBZ)
 * - Optional atmospheric severe-core bloom (>= 45 dBZ) in Dark mode
 * - Zero-network 0 ms GPU palette LUT swaps
 * - Seamless borderless US + Canada compositing inside the shader
 */
export class GpuRadarLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'radome-gpu-composite';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  private map: maplibregl.Map | null = null;
  private gl: WebGLRenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private quadBuf: WebGLBuffer | null = null;
  private rainLutTex: WebGLTexture | null = null;
  private snowLutTex: WebGLTexture | null = null;
  private neutralFlowTex: WebGLTexture | null = null;

  private aMercator = -1;
  private aUv = -1;
  private uMatrix: WebGLUniformLocation | null = null;
  private uTexA: WebGLUniformLocation | null = null;
  private uTexB: WebGLUniformLocation | null = null;
  private uFlowTex: WebGLUniformLocation | null = null;
  private uRainLut: WebGLUniformLocation | null = null;
  private uSnowLut: WebGLUniformLocation | null = null;
  private uBlendT: WebGLUniformLocation | null = null;
  private uHasFlow: WebGLUniformLocation | null = null;
  private uMaxFlowUv: WebGLUniformLocation | null = null;
  private uOpacity: WebGLUniformLocation | null = null;
  private uMinDbzNorm: WebGLUniformLocation | null = null;
  private uBloom: WebGLUniformLocation | null = null;
  private uTexelSize: WebGLUniformLocation | null = null;
  private uPadFrac: WebGLUniformLocation | null = null;

  private fieldTextures = new Map<string, GpuTexEntry>();
  private flowTextures = new Map<string, GpuTexEntry>();
  private useCounter = 0;
  private quadVerts = new Float32Array(24);
  private packScratch = new Uint8Array(560 * 560 * 4);
  private interacting = false;
  private lastGoodZoom: number | null = null;

  private config: GpuRadarConfig = {
    enabled: false,
    compositeMode: 'unified',
    palette: 'atmospheric',
    opacity: 0.84,
    smooth: true,
    minDbz: 0,
    stormBloom: false,
    theme: 'dark',
    frames: [],
    playhead: 0,
    isPlaying: false,
  };
  private uploadedPalette: PaletteId | null = null;
  private lastSmooth = true;

  setConfig(next: GpuRadarConfig): void {
    const smoothChanged = next.smooth !== this.lastSmooth;
    this.config = next;
    if (smoothChanged && this.gl) {
      this.lastSmooth = next.smooth;
      const filter = next.smooth ? this.gl.LINEAR : this.gl.NEAREST;
      for (const entry of this.fieldTextures.values()) {
        this.gl.bindTexture(this.gl.TEXTURE_2D, entry.tex);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, filter);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, filter);
      }
    }
    this.map?.triggerRepaint();
  }

  /** Fast playhead update used by 60 FPS requestAnimationFrame without React re-renders */
  setPlayhead(playhead: number): void {
    this.config = { ...this.config, playhead };
    this.map?.triggerRepaint();
  }

  /**
   * Locks GPU zoom level and pauses new texture/flow uploads during active pinch/wheel zoom
   * so MapLibre scales existing GPU textures at locked 60 FPS with zero stutter!
   */
  setInteracting(active: boolean): void {
    this.interacting = active;
    if (!active) {
      this.map?.triggerRepaint();
    }
  }

  /** Reports whether this layer currently has cached fields to paint the active viewport */
  hasRenderableCoverage(): boolean {
    if (!this.config.enabled || !this.map || this.config.frames.length === 0) return false;
    if (this.config.compositeMode === 'us-ptype') return false;
    const { z } = this.pickCoveringZoom();
    return z !== null;
  }

  /** Reports whether a specific frame index already has cached coverage at current or fallback zoom */
  hasFrameCoverage(frameIdx: number): boolean {
    if (!this.map || frameIdx < 0 || frameIdx >= this.config.frames.length) return false;
    const frame = this.config.frames[frameIdx];
    const mode = this.config.compositeMode;
    const zoom = this.map.getZoom();
    const bounds = this.map.getBounds();
    const idealZ = Math.max(1, Math.min(8, Math.floor(zoom) - 1));
    const zList = Array.from(
      new Set(
        [idealZ, this.lastGoodZoom, Math.max(1, idealZ - 1), Math.min(8, idealZ + 1)].filter(
          (v): v is number => v !== null,
        ),
      ),
    );
    const west = Math.max(-179.9, bounds.getWest());
    const east = Math.min(179.9, bounds.getEast());
    const north = Math.min(84.5, bounds.getNorth());
    const south = Math.max(-84.5, bounds.getSouth());

    for (const z of zList) {
      const n = 2 ** z;
      const xMin = Math.max(0, Math.min(n - 1, Math.floor(((west + 180) / 360) * n)));
      const xMax = Math.max(0, Math.min(n - 1, Math.floor(((east + 180) / 360) * n)));
      const latToY = (lat: number) => {
        const rad = (lat * Math.PI) / 180;
        return Math.floor(
          ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n,
        );
      };
      const yMin = Math.max(0, Math.min(n - 1, latToY(north)));
      const yMax = Math.max(0, Math.min(n - 1, latToY(south)));
      let hits = 0;
      let total = 0;
      for (let y = yMin; y <= yMax; y++) {
        for (let x = xMin; x <= xMax; x++) {
          total++;
          if (
            getCachedTileField(mode, 256, frame.isoTime, frame.iemOffset, z, x, y) ||
            getCachedTileField(mode, 512, frame.isoTime, frame.iemOffset, z, x, y)
          ) {
            hits++;
          }
        }
      }
      if (total > 0 && hits >= Math.ceil(total * 0.6)) return true;
    }
    return false;
  }

  onAdd(map: maplibregl.Map, gl: WebGLRenderingContext): void {
    this.map = map;
    this.gl = gl;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const prog = gl.createProgram();
    if (!prog) throw new Error('Unable to create GpuRadarLayer program');
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`GpuRadarLayer link error: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    this.program = prog;
    this.aMercator = gl.getAttribLocation(prog, 'a_mercator');
    this.aUv = gl.getAttribLocation(prog, 'a_uv');
    this.uMatrix = gl.getUniformLocation(prog, 'u_matrix');
    this.uTexA = gl.getUniformLocation(prog, 'u_texA');
    this.uTexB = gl.getUniformLocation(prog, 'u_texB');
    this.uFlowTex = gl.getUniformLocation(prog, 'u_flowTex');
    this.uRainLut = gl.getUniformLocation(prog, 'u_rainLut');
    this.uSnowLut = gl.getUniformLocation(prog, 'u_snowLut');
    this.uBlendT = gl.getUniformLocation(prog, 'u_blendT');
    this.uHasFlow = gl.getUniformLocation(prog, 'u_hasFlow');
    this.uMaxFlowUv = gl.getUniformLocation(prog, 'u_maxFlowUv');
    this.uOpacity = gl.getUniformLocation(prog, 'u_opacity');
    this.uMinDbzNorm = gl.getUniformLocation(prog, 'u_minDbzNorm');
    this.uBloom = gl.getUniformLocation(prog, 'u_bloom');
    this.uTexelSize = gl.getUniformLocation(prog, 'u_texelSize');
    this.uPadFrac = gl.getUniformLocation(prog, 'u_padFrac');

    this.quadBuf = gl.createBuffer();
    this.rainLutTex = gl.createTexture();
    this.snowLutTex = gl.createTexture();
    this.neutralFlowTex = gl.createTexture();

    // Neutral 1x1 zero-motion flow texture (R=128, G=128)
    gl.bindTexture(gl.TEXTURE_2D, this.neutralFlowTex);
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

    this.uploadedPalette = null;
  }

  onRemove(_map: maplibregl.Map, gl: WebGLRenderingContext): void {
    if (this.program) gl.deleteProgram(this.program);
    if (this.quadBuf) gl.deleteBuffer(this.quadBuf);
    if (this.rainLutTex) gl.deleteTexture(this.rainLutTex);
    if (this.snowLutTex) gl.deleteTexture(this.snowLutTex);
    if (this.neutralFlowTex) gl.deleteTexture(this.neutralFlowTex);
    for (const e of this.fieldTextures.values()) gl.deleteTexture(e.tex);
    for (const e of this.flowTextures.values()) gl.deleteTexture(e.tex);
    this.fieldTextures.clear();
    this.flowTextures.clear();
    this.program = null;
    this.gl = null;
    this.map = null;
  }

  private uploadLuts(gl: WebGLRenderingContext, palette: PaletteId): void {
    if (this.uploadedPalette === palette) return;
    const meta = RADAR_PALETTES[palette] ?? RADAR_PALETTES.atmospheric;
    const rainLut = buildLut(meta.rainStops, 0, 75);
    const snowLut = buildLut(meta.snowStops, 0, 1);

    const upload = (tex: WebGLTexture | null, data: Uint8Array) => {
      if (!tex) return;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    };
    upload(this.rainLutTex, rainLut);
    upload(this.snowLutTex, snowLut);
    this.uploadedPalette = palette;
  }

  private evictIfNeeded(gl: WebGLRenderingContext, map: Map<string, GpuTexEntry>, cap: number): void {
    if (map.size <= cap) return;
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, v] of map.entries()) {
      if (v.lastUsed < oldestTs) {
        oldestTs = v.lastUsed;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      const entry = map.get(oldestKey);
      if (entry) gl.deleteTexture(entry.tex);
      map.delete(oldestKey);
    }
  }

  private getOrUploadFieldTexture(
    gl: WebGLRenderingContext,
    key: string,
    primaryRing: Array<Uint8Array | undefined>,
    resPx: number,
    padPx: number,
    uploadBudget: { remaining: number; deferred: boolean },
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
    const exactKey = `${key}|p${padPx}|n${nbrMask}|c${caMask}`;
    const existing = this.fieldTextures.get(exactKey);
    if (existing) {
      existing.lastUsed = ++this.useCounter;
      return existing;
    }

    // While actively zooming or when per-frame upload budget is spent, reuse any prior
    // texture for this same tile (even with an older neighbor mask) so zoom never stalls!
    const basePrefix = `${key}|p${padPx}|`;
    let fallback: GpuTexEntry | null = null;
    if (this.interacting || uploadBudget.remaining <= 0) {
      for (const [k, v] of this.fieldTextures.entries()) {
        if (k.startsWith(basePrefix)) {
          fallback = v;
          break;
        }
      }
      if (fallback) {
        fallback.lastUsed = ++this.useCounter;
        if (!this.interacting) uploadBudget.deferred = true;
        return fallback;
      }
      if (this.interacting) return null;
      if (uploadBudget.remaining <= 0) {
        uploadBudget.deferred = true;
        return null;
      }
    }

    uploadBudget.remaining--;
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
          const packed = (p1 & 127) > (p0 & 127) ? p1 : p0;
          const o = (pRow + x) * 4;
          rgba[o] = (packed & 127) << 1;
          rgba[o + 1] = (packed & 128) !== 0 ? 255 : 0;
          rgba[o + 2] = 0;
          rgba[o + 3] = 255;
        }
      }
    } else {
      for (let p = 0; p < pixelCount; p++) {
        const packed = padded.data[p];
        const o = p * 4;
        rgba[o] = (packed & 127) << 1;
        rgba[o + 1] = (packed & 128) !== 0 ? 255 : 0;
        rgba[o + 2] = 0;
        rgba[o + 3] = 255;
      }
    }

    const tex = gl.createTexture()!;
    const filter = this.config.smooth ? gl.LINEAR : gl.NEAREST;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const entry: GpuTexEntry = { tex, resPx, padPx, lastUsed: ++this.useCounter };
    this.fieldTextures.set(exactKey, entry);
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
    gl: WebGLRenderingContext,
    flowKey: string,
    ringA: Array<Uint8Array | undefined>,
    ringB: Array<Uint8Array | undefined>,
    resPx: number,
  ): GpuTexEntry | null {
    const existing = this.flowTextures.get(flowKey);
    if (existing) {
      existing.lastUsed = ++this.useCounter;
      return existing;
    }

    const cached = getCachedFlowRgba(flowKey);
    if (!cached) {
      if (!this.interacting) {
        requestFlowRgbaAsync(flowKey, ringA, ringB, resPx, () => {
          this.map?.triggerRepaint();
        });
      }
      return null;
    }

    const tex = gl.createTexture()!;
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
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const entry: GpuTexEntry = {
      tex,
      resPx: cached.dim || FLOW_VERTS,
      padPx: 0,
      lastUsed: ++this.useCounter,
    };
    this.flowTextures.set(flowKey, entry);
    this.evictIfNeeded(gl, this.flowTextures, MAX_FLOW_TEXTURES);
    return entry;
  }

  private pickCoveringZoom(): {
    z: number | null;
    xMin: number;
    xMax: number;
    yMin: number;
    yMax: number;
  } {
    if (!this.map || this.config.frames.length === 0) {
      return { z: null, xMin: 0, xMax: 0, yMin: 0, yMax: 0 };
    }

    const zoom = this.map.getZoom();
    const bounds = this.map.getBounds();
    const idxA = Math.max(0, Math.min(this.config.frames.length - 1, Math.floor(this.config.playhead)));
    const frameA = this.config.frames[idxA];
    const mode = this.config.compositeMode;

    // MapLibre with tileSize: 1024 requests tile zoom = floor(zoom) - 1 (capped at maxzoom 8)
    const idealZ = Math.max(1, Math.min(8, Math.floor(zoom) - 1));
    // During active pinch/wheel zoom, prioritize the already-uploaded zoom level so
    // hardware scaling stays locked at 60 FPS; after zoom settles, fall back smoothly to
    // lastGoodZoom until the new zoom's tiles finish loading (zero 1/18 stall or flicker!).
    const rawOrder: Array<number | null> = this.interacting
      ? [this.lastGoodZoom, idealZ, Math.max(1, idealZ - 1), Math.min(8, idealZ + 1)]
      : [idealZ, this.lastGoodZoom, Math.max(1, idealZ - 1), Math.min(8, idealZ + 1)];
    const zOrder = Array.from(new Set(rawOrder.filter((v): v is number => v !== null)));

    for (const z of zOrder) {
      const n = 2 ** z;
      const west = Math.max(-179.9, bounds.getWest());
      const east = Math.min(179.9, bounds.getEast());
      const north = Math.min(84.5, bounds.getNorth());
      const south = Math.max(-84.5, bounds.getSouth());

      const xMin = Math.max(0, Math.min(n - 1, Math.floor(((west + 180) / 360) * n)));
      const xMax = Math.max(0, Math.min(n - 1, Math.floor(((east + 180) / 360) * n)));
      const latToY = (lat: number) => {
        const rad = (lat * Math.PI) / 180;
        return Math.floor(
          ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n,
        );
      };
      const yMin = Math.max(0, Math.min(n - 1, latToY(north)));
      const yMax = Math.max(0, Math.min(n - 1, latToY(south)));

      let hits = 0;
      let total = 0;
      for (let y = yMin; y <= yMax; y++) {
        for (let x = xMin; x <= xMax; x++) {
          total++;
          const f512 = !this.config.isPlaying
            ? getCachedTileField(mode, 512, frameA.isoTime, frameA.iemOffset, z, x, y)
            : undefined;
          const f256 = getCachedTileField(mode, 256, frameA.isoTime, frameA.iemOffset, z, x, y);
          if (f512 || f256) hits++;
        }
      }
      if (total > 0 && hits >= Math.ceil(total * 0.6)) {
        if (!this.interacting) {
          this.lastGoodZoom = z;
        }
        return { z, xMin, xMax, yMin, yMax };
      }
    }

    return { z: null, xMin: 0, xMax: 0, yMin: 0, yMax: 0 };
  }

  render(
    gl: WebGLRenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    const cfg = this.config;
    if (
      !cfg.enabled ||
      cfg.compositeMode === 'us-ptype' ||
      cfg.frames.length === 0 ||
      !this.program ||
      !this.quadBuf ||
      !this.map
    ) {
      return;
    }

    const { z, xMin, xMax, yMin, yMax } = this.pickCoveringZoom();
    if (z === null) return;

    const matrix =
      args.defaultProjectionData?.mainMatrix ?? args.modelViewProjectionMatrix;
    if (!matrix) return;

    this.uploadLuts(gl, cfg.palette);

    const maxIdx = cfg.frames.length - 1;
    const clampedPlayhead = Math.max(0, Math.min(maxIdx, cfg.playhead));
    const idxA = Math.floor(clampedPlayhead);
    const idxB = Math.min(maxIdx, idxA + 1);
    const rawFrac = clampedPlayhead - idxA;
    const frameA = cfg.frames[idxA];
    const frameB = cfg.frames[idxB];
    const isMorphing = cfg.isPlaying && idxA !== idxB && rawFrac > 0.002;

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.uniformMatrix4fv(this.uMatrix, false, matrix as Float32List);
    gl.uniform1f(this.uMaxFlowUv, MAX_FLOW_UV);
    gl.uniform1f(this.uOpacity, cfg.opacity);
    gl.uniform1f(this.uMinDbzNorm, Math.max(0, Math.min(0.85, cfg.minDbz / 75)));
    gl.uniform1f(this.uBloom, cfg.stormBloom && cfg.theme === 'dark' ? 1.0 : 0.0);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.rainLutTex);
    gl.uniform1i(this.uRainLut, 3);

    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.snowLutTex);
    gl.uniform1i(this.uSnowLut, 4);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.enableVertexAttribArray(this.aMercator);
    gl.enableVertexAttribArray(this.aUv);

    const n = 2 ** z;
    const mode = cfg.compositeMode;
    // Use clean pure crossfade across HRRR transitions (nowcast -> HRRR or HRRR -> HRRR 1h jumps)
    // and full optical-flow advection across observed/nowcast scans so storm bands never shear!
    const allowOpticalFlow =
      isMorphing && frameA.kind !== 'hrrr' && frameB.kind !== 'hrrr';
    const uploadBudget = { remaining: MAX_UPLOADS_PER_FRAME, deferred: false };

    for (let y = yMin; y <= yMax; y++) {
      for (let x = xMin; x <= xMax; x++) {
        const entryA =
          (!isMorphing
            ? getCachedTileField(mode, 512, frameA.isoTime, frameA.iemOffset, z, x, y)
            : undefined) ??
          getCachedTileField(mode, 256, frameA.isoTime, frameA.iemOffset, z, x, y);

        const caA =
          mode === 'unified' && frameA.kind !== 'hrrr'
            ? getCachedTileField('canada-eccc', 256, frameA.isoTime, frameA.iemOffset, z, x, y)
            : undefined;

        const fieldA = entryA?.packedField;
        const caFieldA = caA?.packedField;
        if (!fieldA && !caFieldA && !isMorphing) continue;

        const resA = fieldA ? entryA!.resPx : caA?.resPx ?? 256;
        const gpuPadPx = isMorphing ? 16 : 8;
        const ringA = getNeighborTileFields(
          mode,
          resA,
          frameA.isoTime,
          frameA.iemOffset,
          z,
          x,
          y,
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
              )
            : undefined;

        const keyA = `${mode}/${resA}/${frameA.isoTime || 'live'}/${frameA.iemOffset || 'now'}/${z}/${x}/${y}`;
        const texEntryA = this.getOrUploadFieldTexture(
          gl,
          keyA,
          ringA,
          resA,
          gpuPadPx,
          uploadBudget,
          caRingA,
          256,
        );
        if (!texEntryA) continue;

        let texB = texEntryA.tex;
        let flowTex = this.neutralFlowTex!;
        let blendT = 0;
        let hasFlow = 0;

        if (isMorphing) {
          const entryB = getCachedTileField(mode, 256, frameB.isoTime, frameB.iemOffset, z, x, y);
          const caB =
            mode === 'unified' && frameB.kind !== 'hrrr'
              ? getCachedTileField('canada-eccc', 256, frameB.isoTime, frameB.iemOffset, z, x, y)
              : undefined;
          const fieldB = entryB?.packedField;
          const caFieldB = caB?.packedField;

          if (fieldB || caFieldB) {
            const resB = fieldB ? entryB!.resPx : caB?.resPx ?? 256;
            const ringB = getNeighborTileFields(
              mode,
              resB,
              frameB.isoTime,
              frameB.iemOffset,
              z,
              x,
              y,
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
                  )
                : undefined;

            const keyB = `${mode}/${resB}/${frameB.isoTime || 'live'}/${frameB.iemOffset || 'now'}/${z}/${x}/${y}`;
            const texEntryB = this.getOrUploadFieldTexture(
              gl,
              keyB,
              ringB,
              resB,
              gpuPadPx,
              uploadBudget,
              caRingB,
              256,
            );
            if (texEntryB) {
              texB = texEntryB.tex;
              blendT = rawFrac;

              if (allowOpticalFlow && resA === resB && ringA.some(Boolean) && ringB.some(Boolean)) {
                const fKey = `gpuflow:${mode}/${resA}/${frameA.isoTime || 'live'}:${frameA.iemOffset}->${frameB.isoTime || 'live'}:${frameB.iemOffset}/${z}/${x}/${y}`;
                const flowEntry = this.getOrRequestFlowTexture(gl, fKey, ringA, ringB, resA);
                if (flowEntry) {
                  flowTex = flowEntry.tex;
                  hasFlow = 1;
                }
              }
            }
          }
        }

        if (!fieldA && !caFieldA && blendT === 0) continue;

        const mx0 = x / n;
        const mx1 = (x + 1) / n;
        const my0 = y / n;
        const my1 = (y + 1) / n;

        const q = this.quadVerts;
        q[0] = mx0; q[1] = my0; q[2] = 0; q[3] = 0;
        q[4] = mx1; q[5] = my0; q[6] = 1; q[7] = 0;
        q[8] = mx0; q[9] = my1; q[10] = 0; q[11] = 1;
        q[12] = mx0; q[13] = my1; q[14] = 0; q[15] = 1;
        q[16] = mx1; q[17] = my0; q[18] = 1; q[19] = 0;
        q[20] = mx1; q[21] = my1; q[22] = 1; q[23] = 1;
        gl.bufferData(gl.ARRAY_BUFFER, q, gl.STREAM_DRAW);
        gl.vertexAttribPointer(this.aMercator, 2, gl.FLOAT, false, 16, 0);
        gl.vertexAttribPointer(this.aUv, 2, gl.FLOAT, false, 16, 8);

        gl.uniform1f(this.uBlendT, blendT);
        gl.uniform1f(this.uHasFlow, hasFlow);
        gl.uniform1f(this.uTexelSize, 1 / Math.max(128, texEntryA.resPx + 2 * texEntryA.padPx));
        gl.uniform1f(this.uPadFrac, texEntryA.padPx / (texEntryA.resPx + 2 * texEntryA.padPx));

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texEntryA.tex);
        gl.uniform1i(this.uTexA, 0);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, texB);
        gl.uniform1i(this.uTexB, 1);

        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, flowTex);
        gl.uniform1i(this.uFlowTex, 2);

        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
    }

    gl.disableVertexAttribArray(this.aUv);
    if (uploadBudget.deferred) {
      this.map.triggerRepaint();
    }
  }
}
