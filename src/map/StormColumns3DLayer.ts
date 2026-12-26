import * as maplibregl from 'maplibre-gl';
import { sampleEchoTopAt } from '../providers/echoTops';
import type { GlmFlashPoint } from '../providers/lightning';
import type { ResolvedTheme, StormCellAttribute } from '../types/radar';
import {
  buildProjectionVertexSource,
  getProjectionUniformLocations,
  resetCustomLayerGlState,
  safeLinkProgram,
  uploadProjectionUniforms,
  withSavedSetupGlState,
  type ProjectionUniformLocations,
} from './projectionUniforms';

const EARTH_CIRCUMFERENCE_M = 40075016.686;
const KFT_TO_M = 304.8;
const CYL_SIDES = 12;
const FLOATS_PER_VERT = 10; // mercX, mercY, elevM, r, g, b, alpha, vNorm, kind(0=pillar,1=cap,2=bolt,3=orb), phase

const COLUMNS_VERTEX_BODY = `
in vec3 a_pos;    // (mercX, mercY, elevM)
in vec4 a_color;  // (r, g, b, alpha)
in vec3 a_meta;   // (vNorm [0..1], kind [0..3], phase)

uniform float u_pitchBlend;

out vec4 v_color;
out vec3 v_meta;
out float v_horizonVis;

vec4 projectColumnPoint(vec2 p, float elevM, out float horizonVis) {
  float coshLat = cosh(3.14159265359 * (1.0 - 2.0 * p.y));
  float elevMerc = (elevM / 40075016.686) * coshLat;
#ifdef GLOBE
  vec3 spherePos = projectToSphereOffset(p, p);
  vec3 elevatedPos =
    spherePos * (1.0 + elevM / GLOBE_RADIUS) +
    globeTileOrigin() * (elevM / GLOBE_RADIUS);
  vec4 globePos = u_projection_matrix * vec4(elevatedPos, 1.0);
  float clipDot = dot(elevatedPos, u_projection_clipping_plane.xyz) + u_projection_clipping_plane.w;
  horizonVis = mix(1.0, smoothstep(-0.02, 0.08, clipDot), u_projection_transition);
  if (u_projection_transition > 0.999) {
    return globePos;
  }
  vec4 flatPos = u_projection_fallback_matrix * vec4(p, elevMerc, 1.0);
  return mix(flatPos, globePos, u_projection_transition);
#else
  horizonVis = 1.0;
  return u_projection_matrix * vec4(p, elevMerc, 1.0);
#endif
}

void main() {
  float hVis = 1.0;
  gl_Position = projectColumnPoint(a_pos.xy, a_pos.z * u_pitchBlend, hVis);
  v_color = a_color;
  v_meta = a_meta;
  v_horizonVis = hVis;
}
`;

const COLUMNS_FRAGMENT_300 = `#version 300 es
precision highp float;

uniform float u_time;
uniform float u_pitchBlend;
uniform float u_isDark;

in vec4 v_color;
in vec3 v_meta;
in float v_horizonVis;

out vec4 fragColor;

void main() {
  if (v_horizonVis < 0.02 || u_pitchBlend < 0.01) discard;

  float vNorm = clamp(v_meta.x, 0.0, 1.0);
  float kind = v_meta.y;
  float phase = v_meta.z;

  vec3 col = v_color.rgb;
  float alpha = v_color.a * u_pitchBlend * v_horizonVis;

  if (kind < 0.5) {
    // 3D Storm Pillar shaft: grounded base -> vivid saturated updraft core -> glowing rim
    float verticalGrad = mix(0.54, 1.0, pow(vNorm, 0.58));
    float midBand = exp(-pow((vNorm - 0.55) / 0.16, 2.0)) * 0.22;
    float crownRim = smoothstep(0.86, 1.0, vNorm) * 0.38;
    float pulse = phase > 0.01 ? (0.88 + 0.12 * sin(u_time * 3.4 + phase)) : 1.0;
    col = mix(col, vec3(1.0), (midBand + crownRim) * (u_isDark > 0.5 ? 0.48 : 0.26));
    alpha *= verticalGrad * pulse;
  } else if (kind < 1.5) {
    // Glowing top anvil crown cap (radial fade: vNorm = 0 center -> 1 outer edge)
    float core = 1.0 - smoothstep(0.0, 1.0, vNorm);
    float ring = exp(-pow((vNorm - 0.78) / 0.16, 2.0));
    float pulse = phase > 0.01 ? (0.88 + 0.12 * sin(u_time * 3.4 + phase)) : 1.0;
    col = mix(col, vec3(1.0), (core * 0.42 + ring * 0.35) * (u_isDark > 0.5 ? 0.68 : 0.42));
    alpha *= (core * 0.68 + ring * 0.90) * pulse;
  } else if (kind < 2.5) {
    // Elevated GLM lightning vertical discharge filament (soft electric gold-white pulse)
    float pulse = 0.55 + 0.45 * sin(u_time * 4.2 + phase);
    float streak = smoothstep(0.0, 0.22, vNorm) * (0.45 + 0.55 * vNorm);
    col = mix(col, vec3(1.0, 0.99, 0.92), 0.55 * vNorm);
    alpha *= streak * pulse;
  } else {
    // Elevated GLM in-cloud anvil lightning orb (vNorm = radial distance 0..1)
    float pulse = 0.62 + 0.38 * sin(u_time * 4.2 + phase);
    float core = exp(-vNorm * vNorm * 6.5);
    float halo = (1.0 - smoothstep(0.0, 1.0, vNorm)) * 0.55;
    col = mix(col, vec3(1.0, 0.99, 0.94), core * 0.88);
    alpha *= (core + halo) * pulse;
  }

  alpha = clamp(alpha, 0.0, 0.95);
  if (alpha < 0.01) discard;
  fragColor = vec4(col * alpha, alpha);
}
`;

interface ColumnsProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  projLocs: ProjectionUniformLocations;
  aPos: number;
  aColor: number;
  aMeta: number;
  uTime: WebGLUniformLocation | null;
  uPitchBlend: WebGLUniformLocation | null;
  uIsDark: WebGLUniformLocation | null;
}

function buildColumnsProgram(
  gl: WebGL2RenderingContext,
  shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  vbo: WebGLBuffer,
): ColumnsProgramBundle | null {
  const vs = buildProjectionVertexSource(shaderData, COLUMNS_VERTEX_BODY);
  const program = safeLinkProgram(
    gl,
    vs,
    COLUMNS_FRAGMENT_300,
    `StormColumns3D:${shaderData.variantName}`,
  );
  if (!program) return null;

  const aPos = gl.getAttribLocation(program, 'a_pos');
  const aColor = gl.getAttribLocation(program, 'a_color');
  const aMeta = gl.getAttribLocation(program, 'a_meta');
  const vao = gl.createVertexArray();
  if (vao) {
    const stride = FLOATS_PER_VERT * 4;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    if (aPos >= 0) {
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, stride, 0);
    }
    if (aColor >= 0) {
      gl.enableVertexAttribArray(aColor);
      gl.vertexAttribPointer(aColor, 4, gl.FLOAT, false, stride, 12);
    }
    if (aMeta >= 0) {
      gl.enableVertexAttribArray(aMeta);
      gl.vertexAttribPointer(aMeta, 3, gl.FLOAT, false, stride, 28);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  return {
    program,
    vao,
    projLocs: getProjectionUniformLocations(gl, program),
    aPos,
    aColor,
    aMeta,
    uTime: gl.getUniformLocation(program, 'u_time'),
    uPitchBlend: gl.getUniformLocation(program, 'u_pitchBlend'),
    uIsDark: gl.getUniformLocation(program, 'u_isDark'),
  };
}

function lngLatToMercator(lon: number, lat: number): [number, number] {
  const x = (lon + 180) / 360;
  const clamped = Math.max(-85, Math.min(85, lat));
  const sin = Math.sin((clamped * Math.PI) / 180);
  const y = 0.5 - (0.25 * Math.log((1 + sin) / (1 - sin))) / Math.PI;
  return [x, y];
}

function hexToRgbNorm(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6) return [0.22, 0.74, 0.97];
  const n = parseInt(clean, 16);
  if (Number.isNaN(n)) return [0.22, 0.74, 0.97];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export interface StormColumns3DConfig {
  view3D: boolean;
  terrainExaggeration: number;
  theme: ResolvedTheme;
  stormTracksEnabled: boolean;
  cells: StormCellAttribute[];
  selectedCellId: string | null;
  lightningEnabled: boolean;
  flashes: GlmFlashPoint[];
  activeTimeIso: string;
}

/**
 * WebGL2 3D Severe Storm Columns & Elevated GLM Lightning Layer (`renderingMode: '3d'`).
 *
 * - Renders vertical translucent Hail / Mesocyclone / TVS / Strong updraft columns rising
 *   from surface storm-track markers up to each cell's measured NEXRAD Storm Top height.
 * - Renders elevated electric-gold GOES GLM lightning discharge glows & anvil halos at real
 *   convective charging altitude (~26 kft MSL, snapped to live NOAA Echo Tops when present).
 * - Zero overhead in 2D flat mode; 100% single-draw-call batched geometry in 3D mode.
 */
export class StormColumns3DLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-storm-columns-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: maplibregl.Map | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, ColumnsProgramBundle>();
  private vbo: WebGLBuffer | null = null;
  private vboCapacityFloats = 0;
  private scratch = new Float32Array(0);
  private reducedMotion = false;
  private startMs = performance.now();

  private config: StormColumns3DConfig = {
    view3D: false,
    terrainExaggeration: 1.35,
    theme: 'dark',
    stormTracksEnabled: false,
    cells: [],
    selectedCellId: null,
    lightningEnabled: false,
    flashes: [],
    activeTimeIso: '',
  };

  constructor() {
    if (typeof window !== 'undefined' && window.matchMedia) {
      this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
  }

  setConfig(next: StormColumns3DConfig): void {
    this.config = next;
    this.map?.triggerRepaint();
  }

  private disposeGlResources(gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const b of this.programs.values()) {
        if (b.vao) gl.deleteVertexArray(b.vao);
        gl.deleteProgram(b.program);
      }
      if (this.vbo) gl.deleteBuffer(this.vbo);
    }
    this.programs.clear();
    this.vbo = null;
    this.vboCapacityFloats = 0;
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (this.gl === gl) {
      this.disposeGlResources(gl);
    } else {
      this.programs.clear();
      this.vbo = null;
      this.vboCapacityFloats = 0;
    }
    this.map = map;
    this.gl = gl;
    if (gl.isContextLost()) return;
    withSavedSetupGlState(gl, () => {
      this.vbo = gl.createBuffer();
      this.vboCapacityFloats = 0;
    });
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.disposeGlResources(gl);
    this.scratch = new Float32Array(0);
    this.gl = null;
    this.map = null;
  }

  private getOrCompileProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): ColumnsProgramBundle | null {
    if (!this.vbo) return null;
    const existing = this.programs.get(shaderData.variantName);
    if (existing) return existing;
    const bundle = buildColumnsProgram(gl, shaderData, this.vbo);
    if (!bundle) return null;
    this.programs.set(shaderData.variantName, bundle);
    return bundle;
  }

  private ensureScratch(neededFloats: number): Float32Array {
    if (this.scratch.length < neededFloats) {
      let cap = this.scratch.length || 65536;
      while (cap < neededFloats) cap *= 2;
      const next = new Float32Array(cap);
      next.set(this.scratch);
      this.scratch = next;
    }
    return this.scratch;
  }

  render(
    gl: WebGL2RenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    const cfg = this.config;
    if (!cfg.view3D || !this.vbo || !this.map || gl.isContextLost()) return;

    const showCells = cfg.stormTracksEnabled && cfg.cells.length > 0;
    const showFlashes = cfg.lightningEnabled && cfg.flashes.length > 0;
    if (!showCells && !showFlashes) return;

    const pitch = this.map.getPitch();
    const pitchBlend = Math.max(0, Math.min(1, (pitch - 4) / 16));
    if (pitchBlend <= 0.01) return;

    const proj = args.defaultProjectionData;
    if (!proj) return;

    const zoom = this.map.getZoom();
    const reliefMult = Math.max(0.65, Math.min(2.0, cfg.terrainExaggeration / 1.35));
    // Exact same vertical scale formula as StormReliefLayer so pillars rise flush with 3D Echo Tops!
    const zoomExag = Math.max(
      1.65,
      Math.min(10.5, 1.65 + Math.pow(Math.max(0, 8.8 - zoom), 1.38) * 0.85),
    );
    const pitchLift = 1.0 + Math.pow(Math.max(0, (pitch - 28) / 44), 1.25) * 0.52;
    const heightMult = zoomExag * reliefMult * pitchLift;

    // Physical base radius scales gently with zoom so pillars stay crisp from coast-to-coast down to metro
    const baseRadiusM = Math.max(1600, Math.min(24000, 18000 * Math.pow(2, 4.6 - zoom)));

    const bounds = this.map.getBounds();
    const west = bounds.getWest() - 4;
    const east = bounds.getEast() + 4;
    const south = bounds.getSouth() - 4;
    const north = bounds.getNorth() + 4;

    let ptr = 0;
    let needsPulse = false;

    const pushVert = (
      mx: number,
      my: number,
      elevM: number,
      r: number,
      g: number,
      b: number,
      a: number,
      vNorm: number,
      kind: number,
      phase: number,
    ) => {
      const buf = this.ensureScratch(ptr + FLOATS_PER_VERT);
      buf[ptr++] = mx;
      buf[ptr++] = my;
      buf[ptr++] = elevM;
      buf[ptr++] = r;
      buf[ptr++] = g;
      buf[ptr++] = b;
      buf[ptr++] = a;
      buf[ptr++] = vNorm;
      buf[ptr++] = kind;
      buf[ptr++] = phase;
    };

    const addCylinder = (
      cx: number,
      cy: number,
      rBotMerc: number,
      rTopMerc: number,
      zBotM: number,
      zTopM: number,
      r: number,
      g: number,
      b: number,
      a: number,
      kind: number,
      phase: number,
      sides: number,
    ) => {
      for (let i = 0; i < sides; i++) {
        const a0 = (i / sides) * Math.PI * 2;
        const a1 = ((i + 1) / sides) * Math.PI * 2;
        const c0 = Math.cos(a0);
        const s0 = Math.sin(a0);
        const c1 = Math.cos(a1);
        const s1 = Math.sin(a1);

        const bx0 = cx + c0 * rBotMerc;
        const by0 = cy + s0 * rBotMerc;
        const bx1 = cx + c1 * rBotMerc;
        const by1 = cy + s1 * rBotMerc;

        const tx0 = cx + c0 * rTopMerc;
        const ty0 = cy + s0 * rTopMerc;
        const tx1 = cx + c1 * rTopMerc;
        const ty1 = cy + s1 * rTopMerc;

        pushVert(bx0, by0, zBotM, r, g, b, a, 0, kind, phase);
        pushVert(bx1, by1, zBotM, r, g, b, a, 0, kind, phase);
        pushVert(tx0, ty0, zTopM, r, g, b, a, 1, kind, phase);

        pushVert(bx1, by1, zBotM, r, g, b, a, 0, kind, phase);
        pushVert(tx1, ty1, zTopM, r, g, b, a, 1, kind, phase);
        pushVert(tx0, ty0, zTopM, r, g, b, a, 1, kind, phase);
      }
    };

    const addCapDisc = (
      cx: number,
      cy: number,
      radMerc: number,
      elevM: number,
      r: number,
      g: number,
      b: number,
      a: number,
      kind: number,
      phase: number,
      sides: number,
    ) => {
      for (let i = 0; i < sides; i++) {
        const a0 = (i / sides) * Math.PI * 2;
        const a1 = ((i + 1) / sides) * Math.PI * 2;
        const x0 = cx + Math.cos(a0) * radMerc;
        const y0 = cy + Math.sin(a0) * radMerc;
        const x1 = cx + Math.cos(a1) * radMerc;
        const y1 = cy + Math.sin(a1) * radMerc;
        pushVert(cx, cy, elevM, r, g, b, a, 0, kind, phase);
        pushVert(x0, y0, elevM, r, g, b, a, 1, kind, phase);
        pushVert(x1, y1, elevM, r, g, b, a, 1, kind, phase);
      }
    };

    // 1. Severe & Strong NEXRAD Storm Pillars (TVS, Mesocyclone, Hail, Strong, Cell)
    if (showCells) {
      for (let i = 0; i < cfg.cells.length; i++) {
        const cell = cfg.cells[i];
        if (
          !Number.isFinite(cell.lat) ||
          !Number.isFinite(cell.lon) ||
          cell.lat < south ||
          cell.lat > north ||
          cell.lon < west ||
          cell.lon > east
        ) {
          continue;
        }
        const isSelected = cell.id === cfg.selectedCellId;
        const tier = cell.severityTier;

        // Clean zoom gating so continental maps highlight Severe/Strong without tiny clutter
        if (!isSelected) {
          if (tier === 'cell' && zoom < 6.4) continue;
          if (tier === 'strong' && zoom < 4.2) continue;
        }

        const [mx, my] = lngLatToMercator(cell.lon, cell.lat);
        const cosLat = Math.max(0.22, Math.cos((cell.lat * Math.PI) / 180));
        const mToMerc = 1 / (EARTH_CIRCUMFERENCE_M * cosLat);

        const tierRadiusScale =
          tier === 'tvs'
            ? 1.48
            : tier === 'meso'
              ? 1.28
              : tier === 'hail'
                ? 1.12
                : tier === 'strong'
                  ? 0.88
                  : 0.72;
        const selBoost = isSelected ? 1.32 : 1.0;
        const rBot = baseRadiusM * tierRadiusScale * selBoost * 0.78 * mToMerc;
        const rTop = baseRadiusM * tierRadiusScale * selBoost * 1.18 * mToMerc;

        // Use real NEXRAD storm top height (kft), falling back gracefully when IEM reports 0
        const rawTopKft =
          cell.topKft >= 10
            ? cell.topKft
            : Math.max(18, cell.maxDbzHeightKft * 1.5, cell.maxDbz >= 52 ? 32 : 22);
        // Add crown margin above the sculpted Echo Top deck so TVS/Meso pillars visibly crest thick clouds
        const crownMarginKft = tier === 'tvs' || tier === 'meso' ? 11 : 5;
        const topM = Math.max(16, rawTopKft + crownMarginKft) * KFT_TO_M * heightMult;

        const [r, g, b] = hexToRgbNorm(cell.color);
        const baseAlpha =
          tier === 'tvs'
            ? 0.84
            : tier === 'meso'
              ? 0.78
              : tier === 'hail'
                ? 0.72
                : tier === 'strong'
                  ? 0.62
                  : 0.48;
        const alpha = Math.min(0.95, baseAlpha * (isSelected ? 1.25 : 1.0));
        const shouldPulse = isSelected || tier === 'tvs' || tier === 'meso';
        if (shouldPulse) needsPulse = true;
        const phase = shouldPulse ? 1.0 + (i % 19) * 0.65 : 0.0;

        // Vertical updraft column rising from surface to storm top
        addCylinder(mx, my, rBot, rTop, 300, topM, r, g, b, alpha, 0, phase, CYL_SIDES);
        // Glowing top anvil crown halo
        addCapDisc(mx, my, rTop * 1.65, topM, r, g, b, Math.min(0.92, alpha * 1.25), 1, phase, CYL_SIDES);
      }
    }

    // 2. Elevated 3D GOES GLM Lightning Flashes (glowing charging-zone bursts + discharge filaments)
    if (showFlashes) {
      needsPulse = true;
      const isDark = cfg.theme === 'dark';
      const [lr, lg, lb] = isDark ? [1.0, 0.84, 0.24] : [0.96, 0.58, 0.06];

      for (let i = 0; i < cfg.flashes.length; i++) {
        const fl = cfg.flashes[i];
        if (
          !Number.isFinite(fl.lat) ||
          !Number.isFinite(fl.lon) ||
          !Number.isFinite(fl.intensity) ||
          fl.lat < south ||
          fl.lat > north ||
          fl.lon < west ||
          fl.lon > east
        ) {
          continue;
        }
        const [mx, my] = lngLatToMercator(fl.lon, fl.lat);
        const cosLat = Math.max(0.22, Math.cos((fl.lat * Math.PI) / 180));
        const mToMerc = 1 / (EARTH_CIRCUMFERENCE_M * cosLat);

        // Anchor flash inside real convective charging zone (~85% of live Echo Top, or ~26 kft default)
        const measuredTop = sampleEchoTopAt(fl.lat, fl.lon, zoom, cfg.activeTimeIso);
        const flashKft = measuredTop ? Math.max(18, measuredTop.kft * 0.88 + 4) : 26;
        const flashElevM = flashKft * KFT_TO_M * heightMult;

        const phase = 0.5 + (i * 1.73) % 6.283;
        const boltRad = baseRadiusM * (0.22 + fl.intensity * 0.22) * mToMerc;
        const orbRad = baseRadiusM * (1.25 + fl.intensity * 1.15) * mToMerc;
        const boltAlpha = (0.34 + fl.intensity * 0.36) * (isDark ? 1.0 : 0.85);
        const orbAlpha = (0.56 + fl.intensity * 0.38) * (isDark ? 1.0 : 0.88);

        // Slender vertical luminous discharge filament from ground toward charging anvil
        addCylinder(mx, my, boltRad * 0.65, boltRad * 1.15, 350, flashElevM, lr, lg, lb, boltAlpha, 2, phase, 6);
        // Radiant elevated in-cloud lightning burst halo at anvil altitude
        addCapDisc(mx, my, orbRad, flashElevM, lr, lg, lb, orbAlpha, 3, phase, 12);
      }
    }

    const vertCount = ptr / FLOATS_PER_VERT;
    if (vertCount === 0) return;

    const bundle = this.getOrCompileProgram(gl, args.shaderData);
    if (!bundle) return;
    const elapsedSec = this.reducedMotion ? 0 : (performance.now() - this.startMs) / 1000;

    try {
      gl.useProgram(bundle.program);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(false);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      uploadProjectionUniforms(gl, bundle.projLocs, proj);
      gl.uniform1f(bundle.uTime, elapsedSec);
      gl.uniform1f(bundle.uPitchBlend, pitchBlend);
      gl.uniform1f(bundle.uIsDark, cfg.theme === 'dark' ? 1.0 : 0.0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      const slice = this.scratch.subarray(0, ptr);
      if (ptr > this.vboCapacityFloats) {
        this.vboCapacityFloats = Math.max(ptr, this.vboCapacityFloats * 2 || 65536);
        gl.bufferData(gl.ARRAY_BUFFER, this.vboCapacityFloats * 4, gl.DYNAMIC_DRAW);
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, slice);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else {
        const stride = FLOATS_PER_VERT * 4;
        if (bundle.aPos >= 0) {
          gl.enableVertexAttribArray(bundle.aPos);
          gl.vertexAttribPointer(bundle.aPos, 3, gl.FLOAT, false, stride, 0);
        }
        if (bundle.aColor >= 0) {
          gl.enableVertexAttribArray(bundle.aColor);
          gl.vertexAttribPointer(bundle.aColor, 4, gl.FLOAT, false, stride, 12);
        }
        if (bundle.aMeta >= 0) {
          gl.enableVertexAttribArray(bundle.aMeta);
          gl.vertexAttribPointer(bundle.aMeta, 3, gl.FLOAT, false, stride, 28);
        }
      }

      gl.drawArrays(gl.TRIANGLES, 0, vertCount);

      if (!bundle.vao) {
        if (bundle.aPos >= 0) gl.disableVertexAttribArray(bundle.aPos);
        if (bundle.aColor >= 0) gl.disableVertexAttribArray(bundle.aColor);
        if (bundle.aMeta >= 0) gl.disableVertexAttribArray(bundle.aMeta);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }

    if (needsPulse && !this.reducedMotion && !document.hidden) {
      this.map.triggerRepaint();
    }
  }
}
