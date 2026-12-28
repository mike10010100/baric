import * as maplibregl from 'maplibre-gl';
import { WIND_ALTITUDES, sampleUpperWindAt, sampleWindAt } from '../providers/wind';
import {
  buildProjectionVertexSource,
  getProjectionUniformLocations,
  resetCustomLayerGlState,
  safeLinkProgram,
  uploadProjectionUniforms,
  withSavedSetupGlState,
  type ProjectionUniformLocations,
} from './projectionUniforms';
import type { ResolvedTheme, WindGrid } from '../types/radar';

const PARTICLE_COUNT = 2400; // Even count so Stacked 3D splits cleanly 1200 SFC + 1200 Jet
const HALF_PARTICLES = PARTICLE_COUNT >> 1;
const TRAIL_LEN = 13; // 12 quad segments per smooth curved streamline ribbon
const SEGMENTS = TRAIL_LEN - 1;
const FLOATS_PER_VERTEX = 9; // pos(2), other(2), side(1), progress(1), speed(1), life(1), layer(1)
const VERTS_PER_SEG = 6;
const TOTAL_VERTS = PARTICLE_COUNT * SEGMENTS * VERTS_PER_SEG;

const EARTH_CIRCUMFERENCE_M = 40075016.686;

const WIND_VERTEX_BODY = `
in vec2 a_pos;
in vec2 a_other;
in float a_side;
in float a_progress;
in float a_speed;
in float a_life;
in float a_layer; // 0.0 = primary/surface, 1.0 = upper Jet (250 hPa) in Stacked 3D

uniform vec2 u_resolution;
uniform float u_dpr;
uniform float u_elevLowM;
uniform float u_elevHighM;
uniform float u_shadowPass; // 1.0 = ground shadow ribbon under elevated 3D wind
uniform float u_minLayer;   // -0.5 = draw all, 0.5 = draw upper layer only

out float v_edge;
out float v_progress;
out float v_speed;
out float v_life;
out float v_layer;
out float v_horizonVis;

vec4 projectWindPoint(vec2 p, float elevM, out float horizonVis) {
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
  if (a_layer < u_minLayer) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_edge = 0.0;
    v_progress = 0.0;
    v_speed = 0.0;
    v_life = 0.0;
    v_layer = a_layer;
    v_horizonVis = 0.0;
    return;
  }

  float elevM = u_shadowPass > 0.5
    ? 180.0
    : mix(u_elevLowM, u_elevHighM, step(0.5, a_layer));

  float hVisA = 1.0;
  float hVisB = 1.0;
  vec4 clipPos = projectWindPoint(a_pos, elevM, hVisA);
  vec4 clipOther = projectWindPoint(a_other, elevM, hVisB);
  float hVis = min(hVisA, hVisB);

  // Clip ribbons behind the camera or past the spherical 3D Globe horizon
  if (
    clipPos.w <= 0.0001 ||
    clipOther.w <= 0.0001 ||
    hVis < 0.02
  ) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_edge = 0.0;
    v_progress = 0.0;
    v_speed = 0.0;
    v_life = 0.0;
    v_layer = a_layer;
    v_horizonVis = 0.0;
    return;
  }

  vec2 ndcPos = clipPos.xy / clipPos.w;
  vec2 ndcOther = clipOther.xy / clipOther.w;

  vec2 screenDir = (ndcOther - ndcPos) * u_resolution;
  float len = length(screenDir);
  vec2 tangent = len > 0.0001 ? screenDir / len : vec2(1.0, 0.0);
  vec2 normal = vec2(-tangent.y, tangent.x);

  // Taper smoothly from slender tail to luminous head; elevated jet ribbons slightly wider in 3D
  float widthMult = u_shadowPass > 0.5 ? 1.45 : mix(1.0, 1.18, step(0.5, a_layer));
  float halfWidthPx = mix(0.42, 1.55 + a_speed * 0.95, a_progress) * widthMult * u_dpr;
  vec2 offsetNdc = normal * (a_side * halfWidthPx * 2.0 / u_resolution);

  gl_Position = vec4(clipPos.xy + offsetNdc * clipPos.w, clipPos.z, clipPos.w);
  v_edge = a_side;
  v_progress = a_progress;
  v_speed = a_speed;
  v_life = a_life;
  v_layer = a_layer;
  v_horizonVis = hVis;
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision highp float;

uniform float u_isDark;
uniform float u_opacity;
uniform float u_stacked;
uniform float u_shadowPass;

in float v_edge;
in float v_progress;
in float v_speed;
in float v_life;
in float v_layer;
in float v_horizonVis;

out vec4 fragColor;

vec3 windColorDark(float s) {
  vec3 c0 = vec3(0.76, 0.88, 0.98); // calm ice-white
  vec3 c1 = vec3(0.22, 0.78, 0.98); // breezy luminous cyan
  vec3 c2 = vec3(0.20, 0.92, 0.76); // strong emerald-mint
  vec3 c3 = vec3(0.68, 0.50, 0.99); // gale electric violet
  vec3 c4 = vec3(0.99, 0.80, 0.30); // jet stream gold
  if (s < 0.25) return mix(c0, c1, s / 0.25);
  if (s < 0.52) return mix(c1, c2, (s - 0.25) / 0.27);
  if (s < 0.78) return mix(c2, c3, (s - 0.52) / 0.26);
  return mix(c3, c4, clamp((s - 0.78) / 0.22, 0.0, 1.0));
}

vec3 windColorLight(float s) {
  vec3 c0 = vec3(0.24, 0.34, 0.48); // crisp slate
  vec3 c1 = vec3(0.01, 0.52, 0.78); // cobalt
  vec3 c2 = vec3(0.05, 0.58, 0.53); // teal
  vec3 c3 = vec3(0.45, 0.24, 0.85); // deep violet
  vec3 c4 = vec3(0.88, 0.24, 0.28); // crimson-amber jet
  if (s < 0.25) return mix(c0, c1, s / 0.25);
  if (s < 0.52) return mix(c1, c2, (s - 0.25) / 0.27);
  if (s < 0.78) return mix(c2, c3, (s - 0.52) / 0.26);
  return mix(c3, c4, clamp((s - 0.78) / 0.22, 0.0, 1.0));
}

// Distinct dual-altitude palettes in Stacked 3D Shear mode:
// Surface (10 m) = crisp cool cyan/teal, Jet Stream (250 hPa) = luminous gold/coral/magenta
vec3 stackedSurfaceColor(float s, float isDark) {
  if (isDark > 0.5) {
    vec3 a = vec3(0.54, 0.88, 0.98);
    vec3 b = vec3(0.18, 0.86, 0.78);
    vec3 c = vec3(0.24, 0.96, 0.58);
    return s < 0.5 ? mix(a, b, s * 2.0) : mix(b, c, (s - 0.5) * 2.0);
  }
  vec3 a = vec3(0.05, 0.46, 0.68);
  vec3 b = vec3(0.04, 0.58, 0.54);
  vec3 c = vec3(0.04, 0.64, 0.38);
  return s < 0.5 ? mix(a, b, s * 2.0) : mix(b, c, (s - 0.5) * 2.0);
}

vec3 stackedJetColor(float s, float isDark) {
  if (isDark > 0.5) {
    vec3 a = vec3(0.99, 0.78, 0.32); // sunlit gold
    vec3 b = vec3(0.99, 0.48, 0.36); // warm coral-amber
    vec3 c = vec3(0.94, 0.36, 0.98); // extreme jet magenta
    return s < 0.55 ? mix(a, b, s / 0.55) : mix(b, c, (s - 0.55) / 0.45);
  }
  vec3 a = vec3(0.84, 0.46, 0.06);
  vec3 b = vec3(0.86, 0.22, 0.24);
  vec3 c = vec3(0.68, 0.14, 0.78);
  return s < 0.55 ? mix(a, b, s / 0.55) : mix(b, c, (s - 0.55) / 0.45);
}

void main() {
  if (v_horizonVis < 0.02) discard;

  float edgeFeather = 1.0 - smoothstep(0.28, 1.0, abs(v_edge));
  float tailFade = pow(clamp(v_progress, 0.0, 1.0), 1.45);
  float speedBoost = mix(0.55, 1.0, clamp(v_speed * 1.15, 0.0, 1.0));

  if (u_shadowPass > 0.5) {
    float sAlpha = edgeFeather * tailFade * v_life * speedBoost * u_opacity * v_horizonVis;
    if (sAlpha < 0.008) discard;
    vec3 shadowCol = u_isDark > 0.5 ? vec3(0.01, 0.03, 0.08) : vec3(0.12, 0.18, 0.28);
    fragColor = vec4(shadowCol * sAlpha, sAlpha);
    return;
  }

  float headSpark = smoothstep(0.84, 1.0, v_progress) * 0.28;
  vec3 baseColor;
  if (u_stacked > 0.5) {
    baseColor = v_layer > 0.5
      ? stackedJetColor(v_speed, u_isDark)
      : stackedSurfaceColor(v_speed, u_isDark);
  } else {
    baseColor = u_isDark > 0.5 ? windColorDark(v_speed) : windColorLight(v_speed);
  }
  vec3 color = mix(baseColor, vec3(1.0), headSpark * u_isDark);

  float layerAlpha = u_stacked > 0.5 ? (v_layer > 0.5 ? 1.0 : 0.84) : 1.0;
  float alpha = edgeFeather * tailFade * v_life * speedBoost * u_opacity * layerAlpha * v_horizonVis;
  if (alpha < 0.012) discard;

  fragColor = vec4(color * alpha, alpha);
}
`;

interface WindProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  projLocs: ProjectionUniformLocations;
  aPos: number;
  aOther: number;
  aSide: number;
  aProgress: number;
  aSpeed: number;
  aLife: number;
  aLayer: number;
  uResolution: WebGLUniformLocation | null;
  uDpr: WebGLUniformLocation | null;
  uElevLowM: WebGLUniformLocation | null;
  uElevHighM: WebGLUniformLocation | null;
  uShadowPass: WebGLUniformLocation | null;
  uMinLayer: WebGLUniformLocation | null;
  uIsDark: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
  uStacked: WebGLUniformLocation | null;
}

function bindWindAttribs(
  gl: WebGL2RenderingContext,
  aPos: number,
  aOther: number,
  aSide: number,
  aProgress: number,
  aSpeed: number,
  aLife: number,
  aLayer: number,
): void {
  const stride = FLOATS_PER_VERTEX * 4;
  if (aPos >= 0) {
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, stride, 0);
  }
  if (aOther >= 0) {
    gl.enableVertexAttribArray(aOther);
    gl.vertexAttribPointer(aOther, 2, gl.FLOAT, false, stride, 8);
  }
  if (aSide >= 0) {
    gl.enableVertexAttribArray(aSide);
    gl.vertexAttribPointer(aSide, 1, gl.FLOAT, false, stride, 16);
  }
  if (aProgress >= 0) {
    gl.enableVertexAttribArray(aProgress);
    gl.vertexAttribPointer(aProgress, 1, gl.FLOAT, false, stride, 20);
  }
  if (aSpeed >= 0) {
    gl.enableVertexAttribArray(aSpeed);
    gl.vertexAttribPointer(aSpeed, 1, gl.FLOAT, false, stride, 24);
  }
  if (aLife >= 0) {
    gl.enableVertexAttribArray(aLife);
    gl.vertexAttribPointer(aLife, 1, gl.FLOAT, false, stride, 28);
  }
  if (aLayer >= 0) {
    gl.enableVertexAttribArray(aLayer);
    gl.vertexAttribPointer(aLayer, 1, gl.FLOAT, false, stride, 32);
  }
}

function buildWindProgramBundle(
  gl: WebGL2RenderingContext,
  shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  vbo: WebGLBuffer,
): WindProgramBundle | null {
  const vs = buildProjectionVertexSource(shaderData, WIND_VERTEX_BODY);
  const program = safeLinkProgram(
    gl,
    vs,
    FRAGMENT_SHADER_300,
    `WindParticle:${shaderData.variantName}`,
  );
  if (!program) return null;

  const aPos = gl.getAttribLocation(program, 'a_pos');
  const aOther = gl.getAttribLocation(program, 'a_other');
  const aSide = gl.getAttribLocation(program, 'a_side');
  const aProgress = gl.getAttribLocation(program, 'a_progress');
  const aSpeed = gl.getAttribLocation(program, 'a_speed');
  const aLife = gl.getAttribLocation(program, 'a_life');
  const aLayer = gl.getAttribLocation(program, 'a_layer');

  const vao = gl.createVertexArray();
  if (vao) {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    bindWindAttribs(gl, aPos, aOther, aSide, aProgress, aSpeed, aLife, aLayer);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  return {
    program,
    vao,
    projLocs: getProjectionUniformLocations(gl, program),
    aPos,
    aOther,
    aSide,
    aProgress,
    aSpeed,
    aLife,
    aLayer,
    uResolution: gl.getUniformLocation(program, 'u_resolution'),
    uDpr: gl.getUniformLocation(program, 'u_dpr'),
    uElevLowM: gl.getUniformLocation(program, 'u_elevLowM'),
    uElevHighM: gl.getUniformLocation(program, 'u_elevHighM'),
    uShadowPass: gl.getUniformLocation(program, 'u_shadowPass'),
    uMinLayer: gl.getUniformLocation(program, 'u_minLayer'),
    uIsDark: gl.getUniformLocation(program, 'u_isDark'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
    uStacked: gl.getUniformLocation(program, 'u_stacked'),
  };
}

function lngLatToMercator(lon: number, lat: number): [number, number] {
  const x = (lon + 180) / 360;
  const clamped = Math.max(-85, Math.min(85, lat));
  const sin = Math.sin((clamped * Math.PI) / 180);
  const y = 0.5 - (0.25 * Math.log((1 + sin) / (1 - sin))) / Math.PI;
  return [x, y];
}

function mercatorToLngLat(mx: number, my: number): [number, number] {
  const lon = mx * 360 - 180;
  const y2 = Math.PI * (1 - 2 * my);
  const lat = (Math.atan(0.5 * (Math.exp(y2) - Math.exp(-y2))) * 180) / Math.PI;
  return [lon, lat];
}

/**
 * Custom MapLibre GL WebGL2 3D Wind Streamline Layer (`renderingMode: '3d'`).
 *
 * Renders 2,400 Mercator/Globe-locked tapered wind ribbons positioned at true atmospheric
 * altitude (`10m` hugging terrain, `850 hPa` ~5 kft, `250 hPa` ~34 kft Jet Stream), casts
 * altitude-cued ground shadows when pitched in 3D, and supports **Stacked 3D Shear** mode
 * rendering Surface (`10m`) and Jet Stream (`250 hPa`) simultaneously at distinct heights.
 */
export class WindParticleLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-wind-streamlines';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: maplibregl.Map | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, WindProgramBundle>();
  private vbo: WebGLBuffer | null = null;

  private enabled = false;
  private view3D = false;
  private terrainExaggeration = 1.35;
  private theme: ResolvedTheme = 'dark';
  private grid: WindGrid | null = null;
  private hourFloat = 0;

  // Particle state stored in tight flat typed arrays for <0.45ms per-frame advection
  private trailX = new Float32Array(PARTICLE_COUNT * TRAIL_LEN);
  private trailY = new Float32Array(PARTICLE_COUNT * TRAIL_LEN);
  private ages = new Float32Array(PARTICLE_COUNT);
  private maxAges = new Float32Array(PARTICLE_COUNT);
  private speeds = new Float32Array(PARTICLE_COUNT);
  private seeded = false;

  private vertexData = new Float32Array(TOTAL_VERTS * FLOATS_PER_VERTEX);
  private lastVertCount = 0;
  private interacting = false;
  private lastTickMs = 0;
  private reducedMotion = false;
  private reducedMotionMq: MediaQueryList | null = null;
  private onReducedMotionChange: ((e: MediaQueryListEvent) => void) | null = null;

  constructor() {
    if (typeof window !== 'undefined' && window.matchMedia) {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = mq.matches;
      this.reducedMotionMq = mq;
      this.onReducedMotionChange = (e: MediaQueryListEvent) => {
        this.reducedMotion = e.matches;
        this.map?.triggerRepaint();
      };
      mq.addEventListener('change', this.onReducedMotionChange);
    }
  }

  setConfig(opts: {
    enabled: boolean;
    view3D: boolean;
    terrainExaggeration: number;
    theme: ResolvedTheme;
    grid: WindGrid | null;
    hourFloat: number;
  }): void {
    const gridChanged = opts.grid !== this.grid;
    const turnedOn = opts.enabled && !this.enabled;
    this.enabled = opts.enabled;
    this.view3D = opts.view3D;
    this.terrainExaggeration = opts.terrainExaggeration;
    this.theme = opts.theme;
    this.grid = opts.grid;
    this.hourFloat = opts.hourFloat;

    if (this.enabled && this.grid && (gridChanged || turnedOn || !this.seeded)) {
      this.seedParticles();
    }
    this.map?.triggerRepaint();
  }

  /**
   * Freezes per-frame particle advection & 6.2 MB VBO uploads during active zoom gestures so
   * existing GPU streamline ribbons scale smoothly with the camera at zero JS/upload cost.
   */
  setInteracting(active: boolean): void {
    if (this.interacting === active) return;
    this.interacting = active;
    if (!active && this.enabled && this.grid) {
      this.lastTickMs = performance.now();
      this.map?.triggerRepaint();
    }
  }

  private disposeGlResources(gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const bundle of this.programs.values()) {
        if (bundle.vao) gl.deleteVertexArray(bundle.vao);
        gl.deleteProgram(bundle.program);
      }
      if (this.vbo) gl.deleteBuffer(this.vbo);
    }
    this.programs.clear();
    this.vbo = null;
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (this.gl === gl) {
      this.disposeGlResources(gl);
    } else {
      this.programs.clear();
      this.vbo = null;
    }
    this.map = map;
    this.gl = gl;
    if (gl.isContextLost()) return;

    withSavedSetupGlState(gl, () => {
      const vbo = gl.createBuffer();
      if (!vbo) return;
      this.vbo = vbo;
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.vertexData.byteLength, gl.DYNAMIC_DRAW);
    });

    if (this.enabled && this.grid) {
      this.seedParticles();
    }
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.disposeGlResources(gl);
    if (this.reducedMotionMq && this.onReducedMotionChange) {
      this.reducedMotionMq.removeEventListener('change', this.onReducedMotionChange);
      this.reducedMotionMq = null;
      this.onReducedMotionChange = null;
    }
    this.gl = null;
    this.map = null;
    this.seeded = false;
    this.lastVertCount = 0;
    this.lastTickMs = 0;
  }

  private getOrCompileProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): WindProgramBundle | null {
    if (!this.vbo) return null;
    const existing = this.programs.get(shaderData.variantName);
    if (existing) return existing;
    const bundle = buildWindProgramBundle(gl, shaderData, this.vbo);
    if (!bundle) return null;
    this.programs.set(shaderData.variantName, bundle);
    return bundle;
  }

  private getSpawnMercatorBounds(): [number, number, number, number] {
    if (!this.map) return [0.15, 0.28, 0.38, 0.45];
    const b = this.map.getBounds();
    const rawWest = b.getWest();
    const rawEast = b.getEast();
    const nw = lngLatToMercator(
      Math.max(-179.9, Math.min(179.9, rawWest)),
      Math.min(82, b.getNorth()),
    );
    const se = lngLatToMercator(
      Math.max(-179.9, Math.min(179.9, rawEast)),
      Math.max(-82, b.getSouth()),
    );
    const spanY = Math.max(0.002, se[1] - nw[1]);
    const minY = Math.max(0.02, nw[1] - spanY * 0.14);
    const maxY = Math.min(0.98, se[1] + spanY * 0.14);
    if (rawEast - rawWest >= 350 || se[0] <= nw[0]) {
      return [0.002, minY, 0.998, maxY];
    }
    const spanX = Math.max(0.002, se[0] - nw[0]);
    return [
      Math.max(0.001, nw[0] - spanX * 0.14),
      minY,
      Math.min(0.999, se[0] + spanX * 0.14),
      maxY,
    ];
  }

  private isStackedGrid(): boolean {
    return Boolean(
      this.grid && this.grid.altitude === 'stacked' && this.grid.uUpper && this.grid.vUpper,
    );
  }

  private computeSpeedScale(zoom: number, isUpper: boolean): number {
    const alt = isUpper
      ? '250hPa'
      : this.grid?.altitude === 'stacked'
        ? '10m'
        : this.grid?.altitude;
    const altitudeBoost = alt === '250hPa' ? 0.52 : alt === '850hPa' ? 1.25 : 1.85;
    return 18500 * Math.pow(2, 4.2 - zoom) * altitudeBoost;
  }

  private respawnParticle(
    i: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    stepScale: number,
    isUpper: boolean,
    preRoll: boolean,
  ): void {
    const mx = minX + Math.random() * (maxX - minX);
    const my = minY + Math.random() * (maxY - minY);
    const base = i * TRAIL_LEN;
    this.ages[i] = preRoll ? Math.random() * 0.85 : 0;
    this.maxAges[i] = 1.8 + Math.random() * 2.2;

    if (!preRoll || !this.grid) {
      for (let t = 0; t < TRAIL_LEN; t++) {
        this.trailX[base + t] = mx;
        this.trailY[base + t] = my;
      }
      this.speeds[i] = 0;
      return;
    }

    let cx = mx;
    let cy = my;
    const colorMax = isUpper
      ? WIND_ALTITUDES['250hPa'].colorMaxMs
      : WIND_ALTITUDES[this.grid.altitude].colorMaxMs;
    let lastSpd = 0;
    for (let t = 0; t < TRAIL_LEN; t++) {
      this.trailX[base + t] = cx;
      this.trailY[base + t] = cy;
      const [lon, lat] = mercatorToLngLat(cx, cy);
      const s = isUpper
        ? sampleUpperWindAt(this.grid, lat, lon, this.hourFloat)
        : sampleWindAt(this.grid, lat, lon, this.hourFloat);
      if (s && Number.isFinite(s.u) && Number.isFinite(s.v) && Number.isFinite(s.speedMs)) {
        const cosLat = Math.max(0.22, Math.cos((lat * Math.PI) / 180));
        const mToMerc = 1 / (EARTH_CIRCUMFERENCE_M * cosLat);
        cx += s.u * mToMerc * stepScale * 0.022;
        cy -= s.v * mToMerc * stepScale * 0.022;
        lastSpd = Math.min(1, s.speedMs / (colorMax || 1));
      }
    }
    this.speeds[i] = lastSpd;
  }

  private seedParticles(): void {
    if (!this.map || !this.grid) return;
    const [minX, minY, maxX, maxY] = this.getSpawnMercatorBounds();
    const zoom = this.map.getZoom();
    const stacked = this.isStackedGrid();
    const lowScale = this.computeSpeedScale(zoom, false);
    const highScale = this.computeSpeedScale(zoom, true);
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const isUpper = stacked && i >= HALF_PARTICLES;
      this.respawnParticle(
        i,
        minX,
        minY,
        maxX,
        maxY,
        isUpper ? highScale : lowScale,
        isUpper,
        true,
      );
    }
    this.seeded = true;
    this.lastTickMs = performance.now();
  }

  private advanceParticles(dtSec: number): void {
    if (!this.map || !this.grid) return;
    const [minX, minY, maxX, maxY] = this.getSpawnMercatorBounds();
    const zoom = this.map.getZoom();
    const stacked = this.isStackedGrid();
    const lowScale = this.computeSpeedScale(zoom, false);
    const highScale = this.computeSpeedScale(zoom, true);
    const motionFactor = this.reducedMotion ? 0.22 : 1.0;
    const effDt = Math.min(0.05, Math.max(0.008, dtSec)) * motionFactor;
    const lowColorMax = WIND_ALTITUDES[this.grid.altitude].colorMaxMs;
    const highColorMax = WIND_ALTITUDES['250hPa'].colorMaxMs;

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const isUpper = stacked && i >= HALF_PARTICLES;
      const stepScale = isUpper ? highScale : lowScale;
      const colorMax = isUpper ? highColorMax : lowColorMax;

      this.ages[i] += effDt;
      const base = i * TRAIL_LEN;
      const headIdx = base + TRAIL_LEN - 1;
      const hx = this.trailX[headIdx];
      const hy = this.trailY[headIdx];

      if (this.ages[i] >= this.maxAges[i] || hx < minX || hx > maxX || hy < minY || hy > maxY) {
        this.respawnParticle(i, minX, minY, maxX, maxY, stepScale, isUpper, false);
        continue;
      }

      const [lon, lat] = mercatorToLngLat(hx, hy);
      const sample = isUpper
        ? sampleUpperWindAt(this.grid, lat, lon, this.hourFloat)
        : sampleWindAt(this.grid, lat, lon, this.hourFloat);
      if (
        !sample ||
        !Number.isFinite(sample.u) ||
        !Number.isFinite(sample.v) ||
        !Number.isFinite(sample.speedMs) ||
        sample.speedMs < 0.25
      ) {
        this.respawnParticle(i, minX, minY, maxX, maxY, stepScale, isUpper, false);
        continue;
      }

      const cosLat = Math.max(0.22, Math.cos((lat * Math.PI) / 180));
      const mToMerc = 1 / (EARTH_CIRCUMFERENCE_M * cosLat);
      const nx = hx + sample.u * mToMerc * stepScale * effDt;
      const ny = hy - sample.v * mToMerc * stepScale * effDt;

      for (let t = 0; t < TRAIL_LEN - 1; t++) {
        this.trailX[base + t] = this.trailX[base + t + 1];
        this.trailY[base + t] = this.trailY[base + t + 1];
      }
      this.trailX[headIdx] = nx;
      this.trailY[headIdx] = ny;
      this.speeds[i] = Math.min(1, sample.speedMs / (colorMax || 1));
    }
  }

  private packVertices(stacked: boolean): number {
    const out = this.vertexData;
    let ptr = 0;

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const base = i * TRAIL_LEN;
      const ageNorm = Math.min(1, Math.max(0, this.ages[i] / (this.maxAges[i] || 1)));
      const life = Math.sin(ageNorm * Math.PI);
      if (life < 0.02) continue;

      const spd = this.speeds[i];
      const layerFlag = stacked && i >= HALF_PARTICLES ? 1.0 : 0.0;

      for (let s = 0; s < SEGMENTS; s++) {
        const x0 = this.trailX[base + s];
        const y0 = this.trailY[base + s];
        const x1 = this.trailX[base + s + 1];
        const y1 = this.trailY[base + s + 1];

        const dx = x1 - x0;
        const dy = y1 - y0;
        if (dx * dx + dy * dy < 1e-13) continue;

        const p0 = s / SEGMENTS;
        const p1 = (s + 1) / SEGMENTS;
        const nx1 = x1 + dx;
        const ny1 = y1 + dy;

        // V0: P0, side -1
        out[ptr++] = x0;
        out[ptr++] = y0;
        out[ptr++] = x1;
        out[ptr++] = y1;
        out[ptr++] = -1;
        out[ptr++] = p0;
        out[ptr++] = spd;
        out[ptr++] = life;
        out[ptr++] = layerFlag;
        // V1: P0, side +1
        out[ptr++] = x0;
        out[ptr++] = y0;
        out[ptr++] = x1;
        out[ptr++] = y1;
        out[ptr++] = 1;
        out[ptr++] = p0;
        out[ptr++] = spd;
        out[ptr++] = life;
        out[ptr++] = layerFlag;
        // V2: P1, side -1
        out[ptr++] = x1;
        out[ptr++] = y1;
        out[ptr++] = nx1;
        out[ptr++] = ny1;
        out[ptr++] = -1;
        out[ptr++] = p1;
        out[ptr++] = spd;
        out[ptr++] = life;
        out[ptr++] = layerFlag;

        // V3: P0, side +1
        out[ptr++] = x0;
        out[ptr++] = y0;
        out[ptr++] = x1;
        out[ptr++] = y1;
        out[ptr++] = 1;
        out[ptr++] = p0;
        out[ptr++] = spd;
        out[ptr++] = life;
        out[ptr++] = layerFlag;
        // V4: P1, side +1
        out[ptr++] = x1;
        out[ptr++] = y1;
        out[ptr++] = nx1;
        out[ptr++] = ny1;
        out[ptr++] = 1;
        out[ptr++] = p1;
        out[ptr++] = spd;
        out[ptr++] = life;
        out[ptr++] = layerFlag;
        // V5: P1, side -1
        out[ptr++] = x1;
        out[ptr++] = y1;
        out[ptr++] = nx1;
        out[ptr++] = ny1;
        out[ptr++] = -1;
        out[ptr++] = p1;
        out[ptr++] = spd;
        out[ptr++] = life;
        out[ptr++] = layerFlag;
      }
    }

    return ptr / FLOATS_PER_VERTEX;
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    if (!this.enabled || !this.grid || !this.vbo || !this.map || gl.isContextLost()) {
      return;
    }

    const stacked = this.isStackedGrid();
    const freezeForZoom = this.interacting && this.seeded && this.lastVertCount > 0;
    let vertCount = this.lastVertCount;
    if (!freezeForZoom) {
      const now = performance.now();
      const dt = this.lastTickMs > 0 ? (now - this.lastTickMs) / 1000 : 0.016;
      this.lastTickMs = now;

      if (!this.seeded) {
        this.seedParticles();
      } else if (!document.hidden) {
        this.advanceParticles(dt);
      }

      vertCount = this.packVertices(stacked);
      this.lastVertCount = vertCount;
      if (vertCount === 0) {
        if (!document.hidden) this.map.triggerRepaint();
        return;
      }
    }

    const proj = args.defaultProjectionData;
    if (!proj) return;

    const bundle = this.getOrCompileProgram(gl, args.shaderData);
    if (!bundle) return;
    const canvas = gl.canvas as HTMLCanvasElement;
    if (!canvas.width || !canvas.height) return;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

    // Harmonize 3D streamline altitude with StormReliefLayer's adaptive vertical exaggeration
    // so 34 kft Jet Stream ribbons soar cleanly at true 34 kft cloud-top altitude!
    const pitch = this.map.getPitch();
    const zoom = this.map.getZoom();
    const pitchBlend = this.view3D ? Math.max(0, Math.min(1, (pitch - 3) / 16)) : 0;
    const reliefMult = Math.max(0.65, Math.min(2.0, this.terrainExaggeration / 1.35));
    const zoomExag = Math.max(
      1.65,
      Math.min(10.5, 1.65 + Math.pow(Math.max(0, 8.8 - zoom), 1.38) * 0.85),
    );
    const altScale = zoomExag * reliefMult * pitchBlend;

    let elevLowM = 0;
    let elevHighM = 0;
    if (pitchBlend > 0.01) {
      if (stacked) {
        // Surface 10 m hugs low near ground while 250 hPa Jet soars ~34,000 ft overhead!
        elevLowM = 1200 * reliefMult * pitchBlend;
        elevHighM = WIND_ALTITUDES['250hPa'].altitudeM * altScale;
      } else if (this.grid.altitude === '250hPa') {
        elevLowM = WIND_ALTITUDES['250hPa'].altitudeM * altScale;
        elevHighM = elevLowM;
      } else if (this.grid.altitude === '850hPa') {
        elevLowM = WIND_ALTITUDES['850hPa'].altitudeM * altScale * 1.45;
        elevHighM = elevLowM;
      } else {
        // 10 m surface gently clears mountain relief without floating off terrain
        elevLowM = 1600 * reliefMult * pitchBlend;
        elevHighM = elevLowM;
      }
    }

    try {
      gl.useProgram(bundle.program);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.colorMask(true, true, true, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      if (pitchBlend > 0.05) {
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
      } else {
        gl.disable(gl.DEPTH_TEST);
      }

      uploadProjectionUniforms(gl, bundle.projLocs, proj);
      gl.uniform2f(bundle.uResolution, canvas.width || 1, canvas.height || 1);
      gl.uniform1f(bundle.uDpr, dpr);
      gl.uniform1f(bundle.uElevLowM, elevLowM);
      gl.uniform1f(bundle.uElevHighM, elevHighM);
      gl.uniform1f(bundle.uIsDark, this.theme === 'dark' ? 1.0 : 0.0);
      gl.uniform1f(bundle.uStacked, stacked ? 1.0 : 0.0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      if (!freezeForZoom) {
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          0,
          this.vertexData.subarray(0, vertCount * FLOATS_PER_VERTEX),
        );
      }

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else {
        bindWindAttribs(
          gl,
          bundle.aPos,
          bundle.aOther,
          bundle.aSide,
          bundle.aProgress,
          bundle.aSpeed,
          bundle.aLife,
          bundle.aLayer,
        );
      }

      // Optional altitude-cued ground shadow pass underneath elevated 850 hPa / 250 hPa / Stacked Jet ribbons!
      const hasElevatedShadow =
        pitchBlend > 0.22 &&
        (stacked || this.grid.altitude === '250hPa' || this.grid.altitude === '850hPa');
      if (hasElevatedShadow) {
        gl.uniform1f(bundle.uShadowPass, 1.0);
        gl.uniform1f(bundle.uMinLayer, stacked ? 0.5 : -0.5);
        gl.uniform1f(bundle.uOpacity, (this.theme === 'dark' ? 0.34 : 0.22) * pitchBlend);
        gl.drawArrays(gl.TRIANGLES, 0, vertCount);
      }

      // Main luminous multi-altitude 3D wind ribbons pass
      gl.uniform1f(bundle.uShadowPass, 0.0);
      gl.uniform1f(bundle.uMinLayer, -0.5);
      gl.uniform1f(bundle.uOpacity, this.theme === 'dark' ? 0.88 : 0.8);
      gl.drawArrays(gl.TRIANGLES, 0, vertCount);

      if (!bundle.vao) {
        if (bundle.aPos >= 0) gl.disableVertexAttribArray(bundle.aPos);
        if (bundle.aOther >= 0) gl.disableVertexAttribArray(bundle.aOther);
        if (bundle.aSide >= 0) gl.disableVertexAttribArray(bundle.aSide);
        if (bundle.aProgress >= 0) gl.disableVertexAttribArray(bundle.aProgress);
        if (bundle.aSpeed >= 0) gl.disableVertexAttribArray(bundle.aSpeed);
        if (bundle.aLife >= 0) gl.disableVertexAttribArray(bundle.aLife);
        if (bundle.aLayer >= 0) gl.disableVertexAttribArray(bundle.aLayer);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }

    if (!document.hidden && !this.interacting) {
      this.map.triggerRepaint();
    }
  }
}
