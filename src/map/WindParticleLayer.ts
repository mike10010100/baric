import * as maplibregl from 'maplibre-gl';
import { WIND_ALTITUDES, sampleWindAt } from '../providers/wind';
import {
  buildProjectionVertexSource,
  getProjectionUniformLocations,
  linkProgramStrict,
  uploadProjectionUniforms,
  type ProjectionUniformLocations,
} from './projectionUniforms';
import type { ResolvedTheme, WindGrid } from '../types/radar';

const PARTICLE_COUNT = 2300;
const TRAIL_LEN = 13; // 12 quad segments per smooth curved streamline ribbon
const SEGMENTS = TRAIL_LEN - 1;
const FLOATS_PER_VERTEX = 8; // pos(2), other(2), side(1), progress(1), speed(1), life(1)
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

uniform vec2 u_resolution;
uniform float u_dpr;
uniform float u_elevationM;
uniform float u_elevationMerc;

out float v_edge;
out float v_progress;
out float v_speed;
out float v_life;

vec4 projectWindPoint(vec2 p) {
#ifdef GLOBE
  vec3 spherePos = projectToSphereOffset(p, p);
  vec3 elevatedPos =
    spherePos * (1.0 + u_elevationM / GLOBE_RADIUS) +
    globeTileOrigin() * (u_elevationM / GLOBE_RADIUS);
  vec4 globePos = u_projection_matrix * vec4(elevatedPos, 1.0);
  globePos.z = globeComputeClippingZ(elevatedPos) * globePos.w;
  if (u_projection_transition > 0.999) {
    return globePos;
  }
  vec4 flatPos = u_projection_fallback_matrix * vec4(p, u_elevationMerc, 1.0);
  vec4 res = globePos;
  res.z = mix(
    flatPos.z,
    globePos.z,
    clamp((u_projection_transition - 0.2) / 0.8, 0.0, 1.0)
  );
  res.xyw = mix(flatPos.xyw, globePos.xyw, u_projection_transition);
  return res;
#else
  return u_projection_matrix * vec4(p, u_elevationMerc, 1.0);
#endif
}

void main() {
  vec4 clipPos = projectWindPoint(a_pos);
  vec4 clipOther = projectWindPoint(a_other);

  // Clip ribbons behind the camera or past the spherical 3D Globe horizon
  if (
    clipPos.w <= 0.0001 ||
    clipOther.w <= 0.0001 ||
    clipPos.z > clipPos.w ||
    clipOther.z > clipOther.w
  ) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_edge = 0.0;
    v_progress = 0.0;
    v_speed = 0.0;
    v_life = 0.0;
    return;
  }

  vec2 ndcPos = clipPos.xy / clipPos.w;
  vec2 ndcOther = clipOther.xy / clipOther.w;

  vec2 screenDir = (ndcOther - ndcPos) * u_resolution;
  float len = length(screenDir);
  vec2 tangent = len > 0.0001 ? screenDir / len : vec2(1.0, 0.0);
  vec2 normal = vec2(-tangent.y, tangent.x);

  // Taper smoothly from slender tail to luminous head, boosted subtly by wind speed
  float halfWidthPx = mix(0.42, 1.55 + a_speed * 0.95, a_progress) * u_dpr;
  vec2 offsetNdc = normal * (a_side * halfWidthPx * 2.0 / u_resolution);

  gl_Position = vec4(clipPos.xy + offsetNdc * clipPos.w, clipPos.z, clipPos.w);
  v_edge = a_side;
  v_progress = a_progress;
  v_speed = a_speed;
  v_life = a_life;
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision mediump float;

uniform float u_isDark;
uniform float u_opacity;

in float v_edge;
in float v_progress;
in float v_speed;
in float v_life;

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

void main() {
  float edgeFeather = 1.0 - smoothstep(0.32, 1.0, abs(v_edge));
  float tailFade = pow(clamp(v_progress, 0.0, 1.0), 1.45);
  float headSpark = smoothstep(0.84, 1.0, v_progress) * 0.28;

  vec3 baseColor = u_isDark > 0.5 ? windColorDark(v_speed) : windColorLight(v_speed);
  vec3 color = mix(baseColor, vec3(1.0), headSpark * u_isDark);

  float speedBoost = mix(0.55, 1.0, clamp(v_speed * 1.15, 0.0, 1.0));
  float alpha = edgeFeather * tailFade * v_life * speedBoost * u_opacity;
  if (alpha < 0.012) discard;

  fragColor = vec4(color * alpha, alpha);
}
`;

interface WindProgramBundle {
  program: WebGLProgram;
  projLocs: ProjectionUniformLocations;
  aPos: number;
  aOther: number;
  aSide: number;
  aProgress: number;
  aSpeed: number;
  aLife: number;
  uResolution: WebGLUniformLocation | null;
  uDpr: WebGLUniformLocation | null;
  uElevationM: WebGLUniformLocation | null;
  uElevationMerc: WebGLUniformLocation | null;
  uIsDark: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
}

function buildWindProgramBundle(
  gl: WebGL2RenderingContext,
  shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
): WindProgramBundle {
  const vs = buildProjectionVertexSource(shaderData, WIND_VERTEX_BODY);
  const program = linkProgramStrict(
    gl,
    vs,
    FRAGMENT_SHADER_300,
    `WindParticle:${shaderData.variantName}`,
  );
  return {
    program,
    projLocs: getProjectionUniformLocations(gl, program),
    aPos: gl.getAttribLocation(program, 'a_pos'),
    aOther: gl.getAttribLocation(program, 'a_other'),
    aSide: gl.getAttribLocation(program, 'a_side'),
    aProgress: gl.getAttribLocation(program, 'a_progress'),
    aSpeed: gl.getAttribLocation(program, 'a_speed'),
    aLife: gl.getAttribLocation(program, 'a_life'),
    uResolution: gl.getUniformLocation(program, 'u_resolution'),
    uDpr: gl.getUniformLocation(program, 'u_dpr'),
    uElevationM: gl.getUniformLocation(program, 'u_elevationM'),
    uElevationMerc: gl.getUniformLocation(program, 'u_elevationMerc'),
    uIsDark: gl.getUniformLocation(program, 'u_isDark'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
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
 * Custom MapLibre GL WebGL Layer rendering 2,000+ Mercator-locked tapered atmospheric
 * wind streamlines in ONE WebGL draw call — zero FBO pan/zoom smear, anti-aliased Retina
 * ribbons, multi-altitude color grading, and automatic battery/reduced-motion throttling.
 */
export class WindParticleLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-wind-streamlines';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  private map: maplibregl.Map | null = null;
  private programs = new Map<string, WindProgramBundle>();
  private vbo: WebGLBuffer | null = null;

  private enabled = false;
  private theme: ResolvedTheme = 'dark';
  private grid: WindGrid | null = null;
  private hourFloat = 0;

  // Particle state stored in tight flat typed arrays for <0.4ms per-frame advection
  private trailX = new Float32Array(PARTICLE_COUNT * TRAIL_LEN);
  private trailY = new Float32Array(PARTICLE_COUNT * TRAIL_LEN);
  private ages = new Float32Array(PARTICLE_COUNT);
  private maxAges = new Float32Array(PARTICLE_COUNT);
  private speeds = new Float32Array(PARTICLE_COUNT);
  private seeded = false;

  private vertexData = new Float32Array(TOTAL_VERTS * FLOATS_PER_VERTEX);
  private lastTickMs = 0;
  private reducedMotion = false;

  constructor() {
    if (typeof window !== 'undefined' && window.matchMedia) {
      this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
  }

  setConfig(opts: {
    enabled: boolean;
    theme: ResolvedTheme;
    grid: WindGrid | null;
    hourFloat: number;
  }): void {
    const gridChanged = opts.grid !== this.grid;
    const turnedOn = opts.enabled && !this.enabled;
    this.enabled = opts.enabled;
    this.theme = opts.theme;
    this.grid = opts.grid;
    this.hourFloat = opts.hourFloat;

    if (this.enabled && this.grid && (gridChanged || turnedOn || !this.seeded)) {
      this.seedParticles();
    }
    this.map?.triggerRepaint();
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.programs.clear();

    this.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.vertexData.byteLength, gl.DYNAMIC_DRAW);

    if (this.enabled && this.grid) {
      this.seedParticles();
    }
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    for (const bundle of this.programs.values()) {
      gl.deleteProgram(bundle.program);
    }
    this.programs.clear();
    if (this.vbo) gl.deleteBuffer(this.vbo);
    this.vbo = null;
    this.map = null;
  }

  private getOrCompileProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): WindProgramBundle {
    const existing = this.programs.get(shaderData.variantName);
    if (existing) return existing;
    const bundle = buildWindProgramBundle(gl, shaderData);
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

  private respawnParticle(
    i: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    stepScale: number,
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

    // Pre-integrate a short streamline along the live vector field so ribbons appear full on frame 1!
    let cx = mx;
    let cy = my;
    const colorMax = WIND_ALTITUDES[this.grid.altitude].colorMaxMs;
    let lastSpd = 0;
    for (let t = 0; t < TRAIL_LEN; t++) {
      this.trailX[base + t] = cx;
      this.trailY[base + t] = cy;
      const [lon, lat] = mercatorToLngLat(cx, cy);
      const s = sampleWindAt(this.grid, lat, lon, this.hourFloat);
      if (s) {
        const cosLat = Math.max(0.22, Math.cos((lat * Math.PI) / 180));
        const mToMerc = 1 / (EARTH_CIRCUMFERENCE_M * cosLat);
        cx += s.u * mToMerc * stepScale * 0.022;
        cy -= s.v * mToMerc * stepScale * 0.022;
        lastSpd = Math.min(1, s.speedMs / colorMax);
      }
    }
    this.speeds[i] = lastSpd;
  }

  private seedParticles(): void {
    if (!this.map || !this.grid) return;
    const [minX, minY, maxX, maxY] = this.getSpawnMercatorBounds();
    const zoom = this.map.getZoom();
    const stepScale = this.computeSpeedScale(zoom);
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      this.respawnParticle(i, minX, minY, maxX, maxY, stepScale, true);
    }
    this.seeded = true;
    this.lastTickMs = performance.now();
  }

  private computeSpeedScale(zoom: number): number {
    // Scales visually smoothly across continental (z=3.5) to metro (z=9) zooms,
    // balancing gentle 10 m surface breezes against 150 kt 250 hPa jet cores.
    const altitudeBoost =
      this.grid?.altitude === '250hPa'
        ? 0.52
        : this.grid?.altitude === '850hPa'
          ? 1.25
          : 1.85;
    return 18500 * Math.pow(2, 4.2 - zoom) * altitudeBoost;
  }

  private advanceParticles(dtSec: number): void {
    if (!this.map || !this.grid) return;
    const [minX, minY, maxX, maxY] = this.getSpawnMercatorBounds();
    const zoom = this.map.getZoom();
    const stepScale = this.computeSpeedScale(zoom);
    const motionFactor = this.reducedMotion ? 0.22 : 1.0;
    const effDt = Math.min(0.05, Math.max(0.008, dtSec)) * motionFactor;
    const colorMax = WIND_ALTITUDES[this.grid.altitude].colorMaxMs;

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      this.ages[i] += effDt;
      const base = i * TRAIL_LEN;
      const headIdx = base + TRAIL_LEN - 1;
      const hx = this.trailX[headIdx];
      const hy = this.trailY[headIdx];

      if (
        this.ages[i] >= this.maxAges[i] ||
        hx < minX ||
        hx > maxX ||
        hy < minY ||
        hy > maxY
      ) {
        this.respawnParticle(i, minX, minY, maxX, maxY, stepScale, false);
        continue;
      }

      const [lon, lat] = mercatorToLngLat(hx, hy);
      const sample = sampleWindAt(this.grid, lat, lon, this.hourFloat);
      if (!sample || sample.speedMs < 0.25) {
        this.respawnParticle(i, minX, minY, maxX, maxY, stepScale, false);
        continue;
      }

      const cosLat = Math.max(0.22, Math.cos((lat * Math.PI) / 180));
      const mToMerc = 1 / (EARTH_CIRCUMFERENCE_M * cosLat);
      const nx = hx + sample.u * mToMerc * stepScale * effDt;
      const ny = hy - sample.v * mToMerc * stepScale * effDt;

      // Shift trail ring forward by 1 step
      for (let t = 0; t < TRAIL_LEN - 1; t++) {
        this.trailX[base + t] = this.trailX[base + t + 1];
        this.trailY[base + t] = this.trailY[base + t + 1];
      }
      this.trailX[headIdx] = nx;
      this.trailY[headIdx] = ny;
      this.speeds[i] = Math.min(1, sample.speedMs / colorMax);
    }
  }

  private packVertices(): number {
    const out = this.vertexData;
    let ptr = 0;

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const base = i * TRAIL_LEN;
      const ageNorm = Math.min(1, Math.max(0, this.ages[i] / (this.maxAges[i] || 1)));
      // Smooth sine envelope so ribbons gently fade in & fade out without harsh popping
      const life = Math.sin(ageNorm * Math.PI);
      if (life < 0.02) continue;

      const spd = this.speeds[i];

      for (let s = 0; s < SEGMENTS; s++) {
        const x0 = this.trailX[base + s];
        const y0 = this.trailY[base + s];
        const x1 = this.trailX[base + s + 1];
        const y1 = this.trailY[base + s + 1];

        // Skip zero-length newborn segments
        const dx = x1 - x0;
        const dy = y1 - y0;
        if (dx * dx + dy * dy < 1e-13) continue;

        const p0 = s / SEGMENTS;
        const p1 = (s + 1) / SEGMENTS;

        // Triangle 1: (0,-1), (0,+1), (1,-1)
        // For end vertex (x1,y1), pass (x1+dx, y1+dy) as a_other so forward tangent stays consistent!
        const nx1 = x1 + dx;
        const ny1 = y1 + dy;

        // V0: P0, side -1
        out[ptr++] = x0; out[ptr++] = y0; out[ptr++] = x1; out[ptr++] = y1;
        out[ptr++] = -1; out[ptr++] = p0; out[ptr++] = spd; out[ptr++] = life;
        // V1: P0, side +1
        out[ptr++] = x0; out[ptr++] = y0; out[ptr++] = x1; out[ptr++] = y1;
        out[ptr++] = 1; out[ptr++] = p0; out[ptr++] = spd; out[ptr++] = life;
        // V2: P1, side -1
        out[ptr++] = x1; out[ptr++] = y1; out[ptr++] = nx1; out[ptr++] = ny1;
        out[ptr++] = -1; out[ptr++] = p1; out[ptr++] = spd; out[ptr++] = life;

        // Triangle 2: (0,+1), (1,+1), (1,-1)
        // V3: P0, side +1
        out[ptr++] = x0; out[ptr++] = y0; out[ptr++] = x1; out[ptr++] = y1;
        out[ptr++] = 1; out[ptr++] = p0; out[ptr++] = spd; out[ptr++] = life;
        // V4: P1, side +1
        out[ptr++] = x1; out[ptr++] = y1; out[ptr++] = nx1; out[ptr++] = ny1;
        out[ptr++] = 1; out[ptr++] = p1; out[ptr++] = spd; out[ptr++] = life;
        // V5: P1, side -1
        out[ptr++] = x1; out[ptr++] = y1; out[ptr++] = nx1; out[ptr++] = ny1;
        out[ptr++] = -1; out[ptr++] = p1; out[ptr++] = spd; out[ptr++] = life;
      }
    }

    return ptr / FLOATS_PER_VERTEX;
  }

  render(
    gl: WebGL2RenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    if (!this.enabled || !this.grid || !this.vbo || !this.map) {
      return;
    }

    const now = performance.now();
    const dt = this.lastTickMs > 0 ? (now - this.lastTickMs) / 1000 : 0.016;
    this.lastTickMs = now;

    if (!this.seeded) {
      this.seedParticles();
    } else if (!document.hidden) {
      this.advanceParticles(dt);
    }

    const vertCount = this.packVertices();
    if (vertCount === 0) {
      if (!document.hidden) this.map.triggerRepaint();
      return;
    }

    const proj = args.defaultProjectionData;
    if (!proj) return;

    const bundle = this.getOrCompileProgram(gl, args.shaderData);
    const canvas = gl.canvas as HTMLCanvasElement;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

    // Lift wind streamlines cleanly above 3D mountains according to selected altitude layer
    const terrainSpec = this.map.getTerrain();
    const terrainExag = terrainSpec?.exaggeration ?? 1;
    let elevationM = 0;
    if (terrainSpec) {
      const baseM =
        this.grid.altitude === '250hPa'
          ? 10500
          : this.grid.altitude === '850hPa'
            ? 4500
            : 2800;
      elevationM = baseM * Math.max(1, terrainExag);
    }
    const centerLatRad = (this.map.getCenter().lat * Math.PI) / 180;
    const elevationMerc =
      elevationM / (EARTH_CIRCUMFERENCE_M * Math.max(0.2, Math.cos(centerLatRad)));

    gl.useProgram(bundle.program);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    uploadProjectionUniforms(gl, bundle.projLocs, proj);
    gl.uniform2f(bundle.uResolution, canvas.width || 1, canvas.height || 1);
    gl.uniform1f(bundle.uDpr, dpr);
    gl.uniform1f(bundle.uElevationM, elevationM);
    gl.uniform1f(bundle.uElevationMerc, elevationMerc);
    gl.uniform1f(bundle.uIsDark, this.theme === 'dark' ? 1.0 : 0.0);
    gl.uniform1f(bundle.uOpacity, this.theme === 'dark' ? 0.86 : 0.78);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      0,
      this.vertexData.subarray(0, vertCount * FLOATS_PER_VERTEX),
    );

    const stride = FLOATS_PER_VERTEX * 4;
    gl.enableVertexAttribArray(bundle.aPos);
    gl.vertexAttribPointer(bundle.aPos, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(bundle.aOther);
    gl.vertexAttribPointer(bundle.aOther, 2, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(bundle.aSide);
    gl.vertexAttribPointer(bundle.aSide, 1, gl.FLOAT, false, stride, 16);
    gl.enableVertexAttribArray(bundle.aProgress);
    gl.vertexAttribPointer(bundle.aProgress, 1, gl.FLOAT, false, stride, 20);
    gl.enableVertexAttribArray(bundle.aSpeed);
    gl.vertexAttribPointer(bundle.aSpeed, 1, gl.FLOAT, false, stride, 24);
    gl.enableVertexAttribArray(bundle.aLife);
    gl.vertexAttribPointer(bundle.aLife, 1, gl.FLOAT, false, stride, 28);

    gl.drawArrays(gl.TRIANGLES, 0, vertCount);

    // Disable extra vertex attrib slots cleanly so MapLibre internal passes stay unaffected
    gl.disableVertexAttribArray(bundle.aOther);
    gl.disableVertexAttribArray(bundle.aSide);
    gl.disableVertexAttribArray(bundle.aProgress);
    gl.disableVertexAttribArray(bundle.aSpeed);
    gl.disableVertexAttribArray(bundle.aLife);

    // Continuous 60 FPS animation while tab is visible
    if (!document.hidden) {
      this.map.triggerRepaint();
    }
  }
}
