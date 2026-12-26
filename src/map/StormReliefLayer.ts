import * as maplibregl from 'maplibre-gl';
import {
  PRECIP_CLASS_SHIFT,
  PRECIP_INTENSITY_MASK,
  RADAR_PALETTES,
  buildLut,
} from '../data/palettes';
import {
  ECHO_TOP_TILE_RES,
  getCachedEchoTopTile,
  getNeighborEchoTopFieldsWithKnown,
  requestEchoTopTileAsync,
  tileIntersectsNoaaEchoTops,
} from '../providers/echoTops';
import { ECHO_TOP_MAX_M } from '../providers/echoTopsDecoder';
import {
  FLOW_VERTS,
  MAX_FLOW_UV,
  buildPaddedField,
  type PaddedField,
} from '../providers/opticalFlow';
import {
  getCachedFlowRgba,
  getCachedTileField,
  getCachedTilePresenceForFrame,
  getNeighborTileFieldsWithKnown,
  requestFlowRgbaAsync,
} from '../providers/tileHarmonizer';
import type {
  CompositeMode,
  PaletteId,
  ResolvedTheme,
  TimelineFrame,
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
import {
  computeWorldSmoothMerc,
  selectStableLodTiles,
  type LodTileCoord,
} from './stormReliefLod';

const GPU_PAD_PX = 16;
const HEIGHT_PAD_PX = 8;
const MAX_FIELD_TEXTURES = 240;
const MAX_HEIGHT_TEXTURES = 320;
const MAX_FLOW_TEXTURES = 140;

/**
 * Stitches a 3x3 padded tile halo where verified clear-sky neighbors stay 0 while
 * uncached neighbors (e.g. across multi-zoom LOD transitions or while deferred neighbors
 * stream in) gracefully clamp-repeat the center tile edge so 3D canopies never plunge to 0 cliffs!
 */
function buildClampedPaddedField(
  ring: Array<Uint8Array | undefined>,
  knownMask: number,
  resPx: number,
  padPx: number,
): PaddedField {
  const padded = buildPaddedField(ring, resPx, padPx);
  const center = ring[4];
  if (!center) return padded;

  const size = padded.size;
  const data = padded.data;
  for (let dy = -1; dy <= 1; dy++) {
    const dstY0 = dy === -1 ? 0 : dy === 0 ? padPx : padPx + resPx;
    const dstH = dy === 0 ? resPx : padPx;
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const idx = (dy + 1) * 3 + (dx + 1);
      // Skip neighbors that either provided real data OR are verified clear-sky
      if (ring[idx] || (knownMask & (1 << idx)) !== 0) continue;
      const dstX0 = dx === -1 ? 0 : dx === 0 ? padPx : padPx + resPx;
      const dstW = dx === 0 ? resPx : padPx;
      for (let row = 0; row < dstH; row++) {
        const srcRow = dy === -1 ? 0 : dy === 1 ? resPx - 1 : row;
        const srcRowOff = srcRow * resPx;
        const dstRowOff = (dstY0 + row) * size + dstX0;
        if (dx === 0) {
          data.set(center.subarray(srcRowOff, srcRowOff + resPx), dstRowOff);
        } else {
          const val = center[srcRowOff + (dx === -1 ? 0 : resPx - 1)];
          data.fill(val, dstRowOff, dstRowOff + dstW);
        }
      }
    }
  }
  return padded;
}

const STORM_RELIEF_VERTEX_BODY = `
in vec2 a_uv;

uniform vec4 u_tileRect;      // (mx0, my0, spanX, spanY) in Mercator [0..1]
uniform vec4 u_fieldSubRect;  // (sx, sy, sw, sh) mapping tile uv into source radar tile uv
uniform vec4 u_heightSubRect; // (sx, sy, sw, sh) mapping tile uv into Echo Top tile uv
uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform sampler2D u_flowTex;
uniform sampler2D u_heightTexA;
uniform sampler2D u_heightTexB;

uniform float u_blendT;
uniform float u_hasFlow;
uniform float u_maxFlowUv;
uniform float u_texelSize;
uniform float u_padFrac;
uniform float u_hPadFrac;
uniform float u_hTexelSize;
uniform float u_smoothMerc;   // camera-zoom-locked smoothing radius in Mercator [0..1]
uniform float u_heightMode;   // 1.0 = measured NOAA neet_v18 + sub-18 dBZ stratiform deck, 2.0 = estimated
uniform float u_heightScaleM; // vertical exaggeration * 70 kft in meters
uniform float u_pitchBlend;   // 0..1 smooth lift as camera tilts into 3D
uniform float u_minDbzNorm;

out vec2 v_uv;
out vec2 v_merc;
out float v_tileSpan;
out float v_heightNorm;
out float v_horizonVis;

vec2 tileUvToPadded(vec2 uv) {
  vec2 sub = u_fieldSubRect.xy + uv * u_fieldSubRect.zw;
  return u_padFrac + sub * (1.0 - 2.0 * u_padFrac);
}

vec2 heightUvToPadded(vec2 uv) {
  vec2 sub = u_heightSubRect.xy + uv * u_heightSubRect.zw;
  return u_hPadFrac + sub * (1.0 - 2.0 * u_hPadFrac);
}

float boxFeather(float x, float lo, float hi, float f) {
  return smoothstep(lo, lo + f, x) * (1.0 - smoothstep(hi - f, hi, x));
}

float noaaDomainCoverage(vec2 merc) {
  float lon = merc.x * 360.0 - 180.0;
  float lat = degrees(atan(sinh(3.14159265359 * (1.0 - 2.0 * merc.y))));
  float conus = boxFeather(lon, -129.5, -60.0, 2.2) * boxFeather(lat, 20.5, 54.5, 2.2);
  float ak    = boxFeather(lon, -177.0, -128.5, 2.0) * boxFeather(lat, 51.5, 71.5, 1.8);
  float hi    = boxFeather(lon, -162.0, -154.0, 1.0) * boxFeather(lat, 18.0, 23.5, 0.8);
  float pr    = boxFeather(lon, -70.2,  -62.8, 1.0) * boxFeather(lat, 15.2, 21.2, 0.8);
  return max(max(conus, ak), max(hi, pr));
}

// Smooth sub-18 dBZ stratiform cloud canopy (0..16 kft) with zero-slope feathered cloud skirts
// so winter snow & stratiform rain form rolling, organic 3D billows where NOAA's 18 dBZ Echo
// Tops threshold drops to transparent, while measured Echo Tops always dominate convective cores!
float stratiformDeckNorm(float smoothI) {
  float t = smoothstep(0.04, 0.42, smoothI);
  float kft = (t * 0.72 + t * t * 0.28) * 16.0;
  return kft / 70.0;
}

float estimatedStormNorm(float smoothI) {
  float t = smoothstep(0.04, 0.78, smoothI);
  float kft = pow(t, 0.92) * 48.0;
  return kft / 70.0;
}

// C1-smooth perceptual lift (finite slope at 0 -> ZERO vertical edge cliffs!):
// lifts shallow 10-20 kft winter/stratiform clouds ~1.35x while preserving 60-70 kft ceiling
float perceptualHeight(float rawNorm) {
  float x = clamp(rawNorm, 0.0, 1.0);
  return x * (1.42 - 0.42 * x);
}

vec2 sampleFlowVec(vec2 uv) {
  if (u_hasFlow <= 0.5 || u_blendT <= 0.001 || u_blendT >= 0.999) {
    return vec2(0.0);
  }
  vec2 sub = u_fieldSubRect.xy + uv * u_fieldSubRect.zw;
  vec2 flowUv = (sub * 8.0 + 0.5) / 9.0;
  vec2 srcFlow = (texture(u_flowTex, flowUv).rg - 0.50196) * 2.0 * u_maxFlowUv;
  return srcFlow / max(u_fieldSubRect.zw, vec2(1e-4));
}

float sampleAdvectedIntensity(vec2 uv, vec2 flow) {
  if (u_blendT <= 0.001) {
    return texture(u_texA, clamp(tileUvToPadded(uv), 0.0, 1.0)).r;
  }
  if (u_blendT >= 0.999) {
    return texture(u_texB, clamp(tileUvToPadded(uv), 0.0, 1.0)).r;
  }
  vec2 uvA = clamp(tileUvToPadded(uv - flow * u_blendT), 0.0, 1.0);
  vec2 uvB = clamp(tileUvToPadded(uv + flow * (1.0 - u_blendT)), 0.0, 1.0);
  return mix(texture(u_texA, uvA).r, texture(u_texB, uvB).r, u_blendT);
}

// 9-tap wide circular filter with world-scale zoom-invariant radius so isolated 1-pixel snow
// flecks never extrude into needles AND adjacent multi-zoom LOD tiles share identical shapes
float sampleAdvectedIntensitySmooth(vec2 uv, vec2 flow) {
  float invSub = 1.0 / max(u_fieldSubRect.z, 1e-4);
  float tileSmooth = u_smoothMerc / max(u_tileRect.z, 1e-5);
  float minS = u_texelSize * 1.4 * invSub;
  float maxS = u_padFrac * 0.82 * invSub;
  float s = clamp(tileSmooth, minS, max(minS, maxS));
  float c  = sampleAdvectedIntensity(uv, flow);
  float n1 = sampleAdvectedIntensity(uv + vec2(s, 0.0), flow);
  float n2 = sampleAdvectedIntensity(uv - vec2(s, 0.0), flow);
  float n3 = sampleAdvectedIntensity(uv + vec2(0.0, s), flow);
  float n4 = sampleAdvectedIntensity(uv - vec2(0.0, s), flow);
  float d1 = sampleAdvectedIntensity(uv + vec2(s, s), flow);
  float d2 = sampleAdvectedIntensity(uv + vec2(-s, s), flow);
  float d3 = sampleAdvectedIntensity(uv + vec2(s, -s), flow);
  float d4 = sampleAdvectedIntensity(uv + vec2(-s, -s), flow);
  return c * 0.24 + (n1 + n2 + n3 + n4) * 0.12 + (d1 + d2 + d3 + d4) * 0.07;
}

float sampleSingleHeightSmooth(sampler2D hTex, vec2 uv) {
  vec2 p = clamp(heightUvToPadded(uv), 0.0, 1.0);
  float c = texture(hTex, p).r;
  float hScale = (u_smoothMerc / max(u_tileRect.z, 1e-5)) * u_heightSubRect.z * (1.0 - 2.0 * u_hPadFrac);
  float minS = u_hTexelSize * 0.9;
  float maxS = u_hPadFrac * 0.85;
  float s = clamp(hScale, minS, max(minS, maxS));
  float n1 = texture(hTex, clamp(p + vec2(s, 0.0), 0.0, 1.0)).r;
  float n2 = texture(hTex, clamp(p - vec2(s, 0.0), 0.0, 1.0)).r;
  float n3 = texture(hTex, clamp(p + vec2(0.0, s), 0.0, 1.0)).r;
  float n4 = texture(hTex, clamp(p - vec2(0.0, s), 0.0, 1.0)).r;
  float d1 = texture(hTex, clamp(p + vec2(s, s), 0.0, 1.0)).r;
  float d2 = texture(hTex, clamp(p + vec2(-s, s), 0.0, 1.0)).r;
  float d3 = texture(hTex, clamp(p + vec2(s, -s), 0.0, 1.0)).r;
  float d4 = texture(hTex, clamp(p + vec2(-s, -s), 0.0, 1.0)).r;
  // Smooth 9-tap circular kernel rounds 3D storm domes cleanly across stitched neighbor borders
  return c * 0.24 + (n1 + n2 + n3 + n4) * 0.12 + (d1 + d2 + d3 + d4) * 0.07;
}

float sampleAdvectedMeasuredHeight(vec2 uv, vec2 flow) {
  if (u_blendT <= 0.001) {
    return sampleSingleHeightSmooth(u_heightTexA, uv);
  }
  if (u_blendT >= 0.999) {
    return sampleSingleHeightSmooth(u_heightTexB, uv);
  }
  float hA = sampleSingleHeightSmooth(u_heightTexA, uv - flow * u_blendT);
  float hB = sampleSingleHeightSmooth(u_heightTexB, uv + flow * (1.0 - u_blendT));
  return mix(hA, hB, u_blendT);
}

vec4 projectStorm3D(vec2 p, float elevM, out float horizonVis) {
  float coshLat = cosh(3.14159265359 * (1.0 - 2.0 * p.y));
  float elevMerc = (elevM / 40075016.686) * coshLat;
#ifdef GLOBE
  vec3 spherePos = projectToSphereOffset(p, p);
  vec3 elevatedPos =
    spherePos * (1.0 + elevM / GLOBE_RADIUS) +
    globeTileOrigin() * (elevM / GLOBE_RADIUS);
  vec4 globePos = u_projection_matrix * vec4(elevatedPos, 1.0);
  // Smooth limb visibility check so storms never bleed past the back hemisphere of the 3D Globe
  float clipDot = dot(elevatedPos, u_projection_clipping_plane.xyz) + u_projection_clipping_plane.w;
  horizonVis = mix(1.0, smoothstep(-0.04, 0.09, clipDot), u_projection_transition);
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
  v_uv = a_uv;
  vec2 merc = u_tileRect.xy + a_uv * u_tileRect.zw;
  v_merc = merc;
  v_tileSpan = u_tileRect.z;

  vec2 flow = sampleFlowVec(a_uv);
  float smoothI = sampleAdvectedIntensitySmooth(a_uv, flow);

  // Respect Pro dBZ core cutoff on the 3D geometry itself so peeled-away haze drops cleanly flat
  float dbzMask = 1.0;
  if (u_minDbzNorm > 0.005) {
    dbzMask = smoothstep(u_minDbzNorm - 0.04, u_minDbzNorm + 0.02, smoothI);
  }

  float hNorm = 0.0;
  if (u_heightMode < 1.5) {
    // True measured NOAA MRMS Enhanced Echo Tops (18 dBZ echo top height, 0..70 kft) fused
    // seamlessly with a smooth sub-18 dBZ stratiform cloud canopy inside feathered NOAA coverage.
    float hMeas = sampleAdvectedMeasuredHeight(a_uv, flow);
    float hStrat = stratiformDeckNorm(smoothI) * noaaDomainCoverage(merc);
    float rawH = max(hMeas, hStrat) * smoothstep(0.02, 0.075, max(smoothI, hMeas));
    hNorm = perceptualHeight(rawH);
  } else {
    // Optional clearly-labeled estimated storm relief outside CONUS coverage (or brief cold-start)
    hNorm = perceptualHeight(estimatedStormNorm(smoothI));
  }

  hNorm *= dbzMask * u_pitchBlend;
  v_heightNorm = hNorm;

  // Gentle base lift above flat sea-level plains to avoid z-fighting without cliff steps
  float baseLiftM = smoothstep(0.03, 0.14, hNorm) * 240.0 * u_pitchBlend;
  float elevM = hNorm * u_heightScaleM + baseLiftM;

  float hVis = 1.0;
  gl_Position = projectStorm3D(merc, elevM, hVis);
  v_horizonVis = hVis;
}
`;

const STORM_RELIEF_FRAGMENT_300 = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_merc;
in float v_tileSpan;
in float v_heightNorm;
in float v_horizonVis;
out vec4 fragColor;

uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform sampler2D u_flowTex;
uniform sampler2D u_precipLut;
uniform sampler2D u_heightTexA;
uniform sampler2D u_heightTexB;

uniform vec4 u_fieldSubRect;
uniform vec4 u_heightSubRect;
uniform float u_blendT;
uniform float u_hasFlow;
uniform float u_maxFlowUv;
uniform float u_opacity;
uniform float u_minDbzNorm;
uniform float u_bloom;
uniform float u_texelSize;
uniform float u_padFrac;
uniform float u_hPadFrac;
uniform float u_smoothMerc;
uniform float u_heightMode;
uniform float u_pitchBlend;
uniform float u_isDark;
uniform float u_depthOnly;
uniform float u_slopeGain;

vec2 tileUvToPadded(vec2 uv) {
  vec2 sub = u_fieldSubRect.xy + uv * u_fieldSubRect.zw;
  return u_padFrac + sub * (1.0 - 2.0 * u_padFrac);
}

vec2 heightUvToPadded(vec2 uv) {
  vec2 sub = u_heightSubRect.xy + uv * u_heightSubRect.zw;
  return u_hPadFrac + sub * (1.0 - 2.0 * u_hPadFrac);
}

float boxFeather(float x, float lo, float hi, float f) {
  return smoothstep(lo, lo + f, x) * (1.0 - smoothstep(hi - f, hi, x));
}

float noaaDomainCoverage(vec2 merc) {
  float lon = merc.x * 360.0 - 180.0;
  float lat = degrees(atan(sinh(3.14159265359 * (1.0 - 2.0 * merc.y))));
  float conus = boxFeather(lon, -129.5, -60.0, 2.2) * boxFeather(lat, 20.5, 54.5, 2.2);
  float ak    = boxFeather(lon, -177.0, -128.5, 2.0) * boxFeather(lat, 51.5, 71.5, 1.8);
  float hi    = boxFeather(lon, -162.0, -154.0, 1.0) * boxFeather(lat, 18.0, 23.5, 0.8);
  float pr    = boxFeather(lon, -70.2,  -62.8, 1.0) * boxFeather(lat, 15.2, 21.2, 0.8);
  return max(max(conus, ak), max(hi, pr));
}

float stratiformDeckNorm(float smoothI) {
  float t = smoothstep(0.04, 0.42, smoothI);
  float kft = (t * 0.72 + t * t * 0.28) * 16.0;
  return kft / 70.0;
}

float estimatedStormNorm(float smoothI) {
  float t = smoothstep(0.04, 0.78, smoothI);
  float kft = pow(t, 0.92) * 48.0;
  return kft / 70.0;
}

float perceptualHeight(float rawNorm) {
  float x = clamp(rawNorm, 0.0, 1.0);
  return x * (1.42 - 0.42 * x);
}

vec2 sampleFlowVec(vec2 uv) {
  if (u_hasFlow <= 0.5 || u_blendT <= 0.001 || u_blendT >= 0.999) {
    return vec2(0.0);
  }
  vec2 sub = u_fieldSubRect.xy + uv * u_fieldSubRect.zw;
  vec2 flowUv = (sub * 8.0 + 0.5) / 9.0;
  vec2 srcFlow = (texture(u_flowTex, flowUv).rg - 0.50196) * 2.0 * u_maxFlowUv;
  return srcFlow / max(u_fieldSubRect.zw, vec2(1e-4));
}

vec4 sampleAdvected(vec2 uv) {
  if (u_blendT <= 0.001) {
    return texture(u_texA, clamp(tileUvToPadded(uv), 0.0, 1.0));
  }
  if (u_blendT >= 0.999) {
    return texture(u_texB, clamp(tileUvToPadded(uv), 0.0, 1.0));
  }
  vec2 flow = sampleFlowVec(uv);
  vec2 uvA = clamp(tileUvToPadded(uv - flow * u_blendT), 0.0, 1.0);
  vec2 uvB = clamp(tileUvToPadded(uv + flow * (1.0 - u_blendT)), 0.0, 1.0);
  return mix(texture(u_texA, uvA), texture(u_texB, uvB), u_blendT);
}

float worldSmoothTileUv() {
  float invSub = 1.0 / max(u_fieldSubRect.z, 1e-4);
  float tileSmooth = u_smoothMerc / max(v_tileSpan, 1e-5);
  float minS = u_texelSize * 1.4 * invSub;
  float maxS = u_padFrac * 0.78 * invSub;
  return clamp(tileSmooth, minS, max(minS, maxS));
}

float sampleHeightScalar(vec2 uv, float noaaMask, float smoothStep) {
  // Smooth 5-tap world-scale intensity average for silky rolling cloud normals across LOD seams
  float s = smoothStep * 0.85;
  float inten =
    sampleAdvected(uv).r * 0.40 +
    (sampleAdvected(uv + vec2(s, 0.0)).r +
      sampleAdvected(uv - vec2(s, 0.0)).r +
      sampleAdvected(uv + vec2(0.0, s)).r +
      sampleAdvected(uv - vec2(0.0, s)).r) * 0.15;
  if (u_heightMode < 1.5) {
    float hMeas = 0.0;
    if (u_blendT <= 0.001) {
      hMeas = texture(u_heightTexA, clamp(heightUvToPadded(uv), 0.0, 1.0)).r;
    } else if (u_blendT >= 0.999) {
      hMeas = texture(u_heightTexB, clamp(heightUvToPadded(uv), 0.0, 1.0)).r;
    } else {
      vec2 flow = sampleFlowVec(uv);
      float hA = texture(u_heightTexA, clamp(heightUvToPadded(uv - flow * u_blendT), 0.0, 1.0)).r;
      float hB = texture(u_heightTexB, clamp(heightUvToPadded(uv + flow * (1.0 - u_blendT)), 0.0, 1.0)).r;
      hMeas = mix(hA, hB, u_blendT);
    }
    return perceptualHeight(max(hMeas, stratiformDeckNorm(inten) * noaaMask));
  }
  return perceptualHeight(estimatedStormNorm(inten));
}

void main() {
  if (v_horizonVis < 0.02) discard;

  vec4 val = sampleAdvected(v_uv);
  float intensity = val.r;

  if (intensity < 0.025) {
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

  if (u_minDbzNorm > 0.005) {
    float keep = smoothstep(u_minDbzNorm - 0.028, u_minDbzNorm + 0.018, intensity);
    color.a *= keep;
  }

  // Analytical 3D storm-canopy normal from world-scale central differences (LOD-invariant!)
  float noaaMask = u_heightMode < 1.5 ? noaaDomainCoverage(v_merc) : 0.0;
  float du = worldSmoothTileUv();
  float hL = sampleHeightScalar(v_uv - vec2(du, 0.0), noaaMask, du);
  float hR = sampleHeightScalar(v_uv + vec2(du, 0.0), noaaMask, du);
  float hU = sampleHeightScalar(v_uv - vec2(0.0, du), noaaMask, du);
  float hD = sampleHeightScalar(v_uv + vec2(0.0, du), noaaMask, du);

  vec3 N = normalize(vec3((hL - hR) * u_slopeGain, (hU - hD) * u_slopeGain, 1.0));
  vec3 sunDir = normalize(vec3(-0.56, -0.44, 0.70));
  float ndl = clamp(dot(N, sunDir), 0.0, 1.0);

  // Sculpted 3D cloud relief with vivid chroma preservation (no milky white washout or muddy gray walls)
  float luma = dot(color.rgb, vec3(0.299, 0.587, 0.114));
  vec3 vividRgb = clamp(mix(vec3(luma), color.rgb, u_isDark > 0.5 ? 1.20 : 1.24), 0.0, 1.0);

  float reliefShade = mix(0.72, 1.24, ndl);
  float wallFactor = clamp(1.0 - N.z, 0.0, 1.0);

  // Upper-troposphere sunlit anvil highlight on tall storm towers without bleaching color
  float anvilLift = smoothstep(0.22, 0.72, v_heightNorm) * u_pitchBlend;

  vec3 shadedRgb = vividRgb * mix(1.0, reliefShade, u_pitchBlend);
  // Subtle chromatic depth on steep leeward cloud skirts without desaturating toward gray
  shadedRgb *= mix(1.0, 0.80, wallFactor * 0.48 * u_pitchBlend);
  // Crisp sunlit top highlight preserving saturated storm hues
  shadedRgb = clamp(
    shadedRgb * (1.0 + anvilLift * (u_isDark > 0.5 ? 0.18 : 0.09)) +
      vec3(0.04, 0.05, 0.07) * anvilLift * (u_isDark > 0.5 ? 1.0 : 0.32),
    0.0,
    1.0
  );

  // Optional severe-core atmospheric glow on dark mode
  if (u_bloom > 0.5 && intensity > 0.56) {
    float coreGlow = smoothstep(0.56, 0.85, intensity);
    shadedRgb = clamp(shadedRgb + vec3(0.16, 0.08, 0.14) * coreGlow, 0.0, 1.0);
  }

  // Feather smoothly to zero outside measured Echo Tops coverage so border tiles have zero seam!
  float coverageMask = u_heightMode < 1.5 ? smoothstep(0.012, 0.065, v_heightNorm) : smoothstep(0.01, 0.05, v_heightNorm);
  // Lift translucent light-to-moderate rain alpha so sculpted 3D storms look solid & vivid, never ghostly
  float solidAlpha = pow(clamp(color.a, 0.0, 1.0), 0.62);
  float heightAlphaBoost = 1.08 + v_heightNorm * 0.26 + wallFactor * 0.22;
  float finalAlpha = clamp(
    solidAlpha * min(1.0, u_opacity * 1.15) * heightAlphaBoost * u_pitchBlend * v_horizonVis * coverageMask,
    0.0,
    0.98
  );

  if (u_depthOnly > 0.5) {
    if (finalAlpha < 0.08) discard;
    fragColor = vec4(0.0);
    return;
  }

  if (finalAlpha < 0.015) discard;
  fragColor = vec4(shadedRgb * finalAlpha, finalAlpha);
}
`;

interface ReliefProgramBundle {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  aUv: number;
  projLocs: ProjectionUniformLocations;
  uTileRect: WebGLUniformLocation | null;
  uFieldSubRect: WebGLUniformLocation | null;
  uHeightSubRect: WebGLUniformLocation | null;
  uTexA: WebGLUniformLocation | null;
  uTexB: WebGLUniformLocation | null;
  uFlowTex: WebGLUniformLocation | null;
  uPrecipLut: WebGLUniformLocation | null;
  uHeightTexA: WebGLUniformLocation | null;
  uHeightTexB: WebGLUniformLocation | null;
  uBlendT: WebGLUniformLocation | null;
  uHasFlow: WebGLUniformLocation | null;
  uMaxFlowUv: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
  uMinDbzNorm: WebGLUniformLocation | null;
  uBloom: WebGLUniformLocation | null;
  uTexelSize: WebGLUniformLocation | null;
  uPadFrac: WebGLUniformLocation | null;
  uHPadFrac: WebGLUniformLocation | null;
  uHTexelSize: WebGLUniformLocation | null;
  uSmoothMerc: WebGLUniformLocation | null;
  uHeightMode: WebGLUniformLocation | null;
  uHeightScaleM: WebGLUniformLocation | null;
  uPitchBlend: WebGLUniformLocation | null;
  uIsDark: WebGLUniformLocation | null;
  uDepthOnly: WebGLUniformLocation | null;
  uSlopeGain: WebGLUniformLocation | null;
}

function buildReliefProgramBundle(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  label: string,
  meshBuf: WebGLBuffer,
): ReliefProgramBundle | null {
  const program = safeLinkProgram(gl, vertexSource, STORM_RELIEF_FRAGMENT_300, label);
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
    uFieldSubRect: gl.getUniformLocation(program, 'u_fieldSubRect'),
    uHeightSubRect: gl.getUniformLocation(program, 'u_heightSubRect'),
    uTexA: gl.getUniformLocation(program, 'u_texA'),
    uTexB: gl.getUniformLocation(program, 'u_texB'),
    uFlowTex: gl.getUniformLocation(program, 'u_flowTex'),
    uPrecipLut: gl.getUniformLocation(program, 'u_precipLut'),
    uHeightTexA: gl.getUniformLocation(program, 'u_heightTexA'),
    uHeightTexB: gl.getUniformLocation(program, 'u_heightTexB'),
    uBlendT: gl.getUniformLocation(program, 'u_blendT'),
    uHasFlow: gl.getUniformLocation(program, 'u_hasFlow'),
    uMaxFlowUv: gl.getUniformLocation(program, 'u_maxFlowUv'),
    uOpacity: gl.getUniformLocation(program, 'u_opacity'),
    uMinDbzNorm: gl.getUniformLocation(program, 'u_minDbzNorm'),
    uBloom: gl.getUniformLocation(program, 'u_bloom'),
    uTexelSize: gl.getUniformLocation(program, 'u_texelSize'),
    uPadFrac: gl.getUniformLocation(program, 'u_padFrac'),
    uHPadFrac: gl.getUniformLocation(program, 'u_hPadFrac'),
    uHTexelSize: gl.getUniformLocation(program, 'u_hTexelSize'),
    uSmoothMerc: gl.getUniformLocation(program, 'u_smoothMerc'),
    uHeightMode: gl.getUniformLocation(program, 'u_heightMode'),
    uHeightScaleM: gl.getUniformLocation(program, 'u_heightScaleM'),
    uPitchBlend: gl.getUniformLocation(program, 'u_pitchBlend'),
    uIsDark: gl.getUniformLocation(program, 'u_isDark'),
    uDepthOnly: gl.getUniformLocation(program, 'u_depthOnly'),
    uSlopeGain: gl.getUniformLocation(program, 'u_slopeGain'),
  };
}

interface TexEntry {
  tex: WebGLTexture;
  resPx: number;
  padPx: number;
  nbrMask: number;
  caMask: number;
  lastUsed: number;
}

interface PreparedReliefTile {
  x: number;
  y: number;
  span: number;
  texA: WebGLTexture;
  texB: WebGLTexture;
  flowTex: WebGLTexture;
  heightTexA: WebGLTexture;
  heightTexB: WebGLTexture;
  blendT: number;
  hasFlow: number;
  texelSize: number;
  padFrac: number;
  hPadFrac: number;
  hTexelSize: number;
  fieldSubX: number;
  fieldSubY: number;
  fieldSubW: number;
  fieldSubH: number;
  heightSubX: number;
  heightSubY: number;
  heightSubW: number;
  heightSubH: number;
  heightMode: number; // 1 = measured NOAA Echo Tops, 2 = estimated outside CONUS
}

export interface StormReliefConfig {
  enabled: boolean;
  estimatedOutsideConus: boolean;
  terrainExaggeration: number;
  compositeMode: CompositeMode;
  winterPrecip: boolean;
  palette: PaletteId;
  opacity: number;
  smooth: boolean;
  minDbz: number;
  stormBloom: boolean;
  theme: ResolvedTheme;
  frames: TimelineFrame[];
  isPlaying: boolean;
  liquidFlow: boolean;
}

function isCompactGpu(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia?.('(max-width: 820px)').matches ?? false;
}

/**
 * WebGL2 3D Sculpted Storm-Height Relief Layer (`renderingMode: '3d'`).
 *
 * Uses live NOAA OpenGeo MRMS Enhanced Echo Tops (`conus_neet_v18`, `alaska_neet_v18`,
 * `hawaii_neet_v18`, `carib_neet_v18`) to displace Baric's 60 FPS optical-flow-advected
 * composite radar into true measured 3D storm topography across the continental US — with
 * 2-pass hardware depth occlusion, analytical NW-sunlit cloud shading, anvil crest lighting,
 * seamless padded neighbor heightfields, and zero network fetches in 2D mode.
 */
export class StormReliefLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'baric-storm-relief-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: maplibregl.Map | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, ReliefProgramBundle>();
  private meshBuf: WebGLBuffer | null = null;
  private meshVertCount = 0;
  private precipLutTex: WebGLTexture | null = null;
  private neutralFlowTex: WebGLTexture | null = null;
  private zeroHeightTex: WebGLTexture | null = null;

  private fieldTextures = new Map<string, TexEntry>();
  private heightTextures = new Map<string, TexEntry>();
  private flowTextures = new Map<string, TexEntry>();
  private useCounter = 0;
  private packScratch = new Uint8Array(0);
  private interacting = false;
  private playhead = 0;
  private lastPrewarmSig = '';

  private config: StormReliefConfig = {
    enabled: false,
    estimatedOutsideConus: false,
    terrainExaggeration: 1.35,
    compositeMode: 'unified',
    winterPrecip: true,
    palette: 'atmospheric',
    opacity: 0.84,
    smooth: true,
    minDbz: 0,
    stormBloom: false,
    theme: 'dark',
    frames: [],
    isPlaying: false,
    liquidFlow: true,
  };
  private uploadedPalette: PaletteId | null = null;
  private lastSmooth = true;
  private filterDirty = false;

  setConfig(next: StormReliefConfig): void {
    const smoothChanged = next.smooth !== this.lastSmooth;
    const maxIdx = Math.max(0, next.frames.length - 1);
    this.config = next;
    if (this.playhead > maxIdx) {
      this.playhead = maxIdx;
    }
    if (smoothChanged) {
      this.lastSmooth = next.smooth;
      this.filterDirty = true;
    }
    this.map?.triggerRepaint();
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

  setPlayhead(playhead: number): void {
    if (!Number.isFinite(playhead)) return;
    this.playhead = playhead;
    if (this.config.enabled) {
      this.map?.triggerRepaint();
    }
  }

  setInteracting(active: boolean): void {
    this.interacting = active;
    if (!active && this.config.enabled) {
      this.map?.triggerRepaint();
    }
  }

  triggerRepaint(): void {
    if (this.config.enabled) {
      this.map?.triggerRepaint();
    }
  }

  private disposeGlResources(gl: WebGL2RenderingContext): void {
    if (!gl.isContextLost()) {
      for (const b of this.programs.values()) {
        if (b.vao) gl.deleteVertexArray(b.vao);
        gl.deleteProgram(b.program);
      }
      if (this.meshBuf) gl.deleteBuffer(this.meshBuf);
      if (this.precipLutTex) gl.deleteTexture(this.precipLutTex);
      if (this.neutralFlowTex) gl.deleteTexture(this.neutralFlowTex);
      if (this.zeroHeightTex) gl.deleteTexture(this.zeroHeightTex);
      for (const e of this.fieldTextures.values()) gl.deleteTexture(e.tex);
      for (const e of this.heightTextures.values()) gl.deleteTexture(e.tex);
      for (const e of this.flowTextures.values()) gl.deleteTexture(e.tex);
    }
    this.programs.clear();
    this.fieldTextures.clear();
    this.heightTextures.clear();
    this.flowTextures.clear();
    this.meshBuf = null;
    this.precipLutTex = null;
    this.neutralFlowTex = null;
    this.zeroHeightTex = null;
    this.uploadedPalette = null;
    this.filterDirty = false;
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    if (this.gl === gl) {
      this.disposeGlResources(gl);
    } else {
      this.programs.clear();
      this.fieldTextures.clear();
      this.heightTextures.clear();
      this.flowTextures.clear();
      this.meshBuf = null;
      this.precipLutTex = null;
      this.neutralFlowTex = null;
      this.zeroHeightTex = null;
      this.uploadedPalette = null;
      this.filterDirty = false;
    }
    this.map = map;
    this.gl = gl;
    this.lastPrewarmSig = '';

    if (gl.isContextLost()) return;

    withSavedSetupGlState(gl, () => {
      const divs = isCompactGpu() ? 64 : 80;
      const mesh = buildUnitGridMesh(divs, divs);
      this.meshVertCount = mesh.length / 2;
      const meshBuf = gl.createBuffer();
      const precipLutTex = gl.createTexture();
      const neutralFlowTex = gl.createTexture();
      const zeroHeightTex = gl.createTexture();
      if (!meshBuf || !precipLutTex || !neutralFlowTex || !zeroHeightTex) {
        if (meshBuf) gl.deleteBuffer(meshBuf);
        if (precipLutTex) gl.deleteTexture(precipLutTex);
        if (neutralFlowTex) gl.deleteTexture(neutralFlowTex);
        if (zeroHeightTex) gl.deleteTexture(zeroHeightTex);
        return;
      }

      this.meshBuf = meshBuf;
      gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf);
      gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);

      this.precipLutTex = precipLutTex;
      this.neutralFlowTex = neutralFlowTex;
      this.zeroHeightTex = zeroHeightTex;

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

      gl.bindTexture(gl.TEXTURE_2D, zeroHeightTex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.R8,
        1,
        1,
        0,
        gl.RED,
        gl.UNSIGNED_BYTE,
        new Uint8Array([0]),
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    });
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.disposeGlResources(gl);
    this.lastPrewarmSig = '';
    this.packScratch = new Uint8Array(0);
    this.gl = null;
    this.map = null;
  }

  private getOrCompileProgram(
    gl: WebGL2RenderingContext,
    shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  ): ReliefProgramBundle | null {
    if (!this.meshBuf) return null;
    const existing = this.programs.get(shaderData.variantName);
    if (existing) return existing;
    const vs = buildProjectionVertexSource(shaderData, STORM_RELIEF_VERTEX_BODY);
    const bundle = buildReliefProgramBundle(
      gl,
      vs,
      `StormRelief3D:${shaderData.variantName}`,
      this.meshBuf,
    );
    if (!bundle) return null;
    this.programs.set(shaderData.variantName, bundle);
    return bundle;
  }

  private uploadLuts(gl: WebGL2RenderingContext, palette: PaletteId): void {
    if (this.uploadedPalette === palette || !this.precipLutTex) return;
    const meta = RADAR_PALETTES[palette] ?? RADAR_PALETTES.atmospheric;
    const rainLut = buildLut(meta.rainStops, 0, 75);
    const snowLut = buildLut(meta.snowStops, 0, 1);
    const mixLut = buildLut(meta.mixStops, 0, 1);
    const iceLut = buildLut(meta.iceStops, 0, 1);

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
    map: Map<string, TexEntry>,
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
   * Delegates to `selectStableLodTiles` for a pitch-invariant, non-overlapping, hole-free
   * multi-zoom LOD partition covering the pitched 3D frustum straight from cached tiles in RAM.
   */
  private collectViewportLodTiles(frameIdx: number): LodTileCoord[] {
    if (!this.map || frameIdx < 0 || frameIdx >= this.config.frames.length) return [];

    const frame = this.config.frames[frameIdx];
    const mode = this.config.compositeMode;
    const winter = this.config.winterPrecip;
    const includeCanada = mode === 'unified' && frame.kind !== 'hrrr';
    const cached = getCachedTilePresenceForFrame(
      mode,
      frame.isoTime,
      frame.iemOffset,
      winter,
      includeCanada,
    );
    if (cached.length === 0) return [];

    const bounds = this.map.getBounds();
    const center = this.map.getCenter();
    return selectStableLodTiles({
      cached,
      zoom: this.map.getZoom(),
      pitch: this.map.getPitch(),
      bounds: {
        west: bounds.getWest(),
        south: bounds.getSouth(),
        east: bounds.getEast(),
        north: bounds.getNorth(),
      },
      center: {
        lat: center.lat,
        lng: center.lng,
      },
      maxTiles: 96,
    });
  }

  private getOrUploadFieldTexture(
    gl: WebGL2RenderingContext,
    key: string,
    primaryRing: Array<Uint8Array | undefined>,
    primaryKnownMask: number,
    resPx: number,
    padPx: number,
    canadaRing?: Array<Uint8Array | undefined>,
    canadaKnownMask = 0x1ff,
    canadaResPx?: number,
  ): TexEntry | null {
    let nbrMask = primaryKnownMask << 9;
    for (let i = 0; i < 9; i++) {
      if (primaryRing[i]) nbrMask |= 1 << i;
    }
    let caMask = canadaRing ? canadaKnownMask << 9 : 0;
    if (canadaRing) {
      for (let i = 0; i < 9; i++) {
        if (canadaRing[i]) caMask |= 1 << i;
      }
    }

    const stableKey = `${key}|p${padPx}`;
    const existing = this.fieldTextures.get(stableKey);
    if (existing) {
      existing.lastUsed = ++this.useCounter;
      if ((existing.nbrMask === nbrMask && existing.caMask === caMask) || this.interacting) {
        return existing;
      }
    }

    const padded = buildClampedPaddedField(primaryRing, primaryKnownMask, resPx, padPx);
    const size = padded.size;
    const pixelCount = size * size;
    const byteLen = pixelCount * 4;
    if (this.packScratch.length < byteLen) {
      this.packScratch = new Uint8Array(byteLen);
    }
    const rgba = this.packScratch.subarray(0, byteLen);

    if (canadaRing && (caMask & 0x1ff) !== 0 && canadaResPx) {
      const caPad = Math.round((padPx / resPx) * canadaResPx);
      const caPadded = buildClampedPaddedField(canadaRing, canadaKnownMask, canadaResPx, caPad);
      const ratio = caPadded.size / size;
      for (let y = 0; y < size; y++) {
        const cy = Math.min(caPadded.size - 1, Math.floor(y * ratio));
        const pRow = y * size;
        const cRow = cy * caPadded.size;
        for (let x = 0; x < size; x++) {
          const cx = Math.min(caPadded.size - 1, Math.floor(x * ratio));
          const p0 = padded.data[pRow + x];
          const p1 = caPadded.data[cRow + cx];
          const packed =
            (p1 & PRECIP_INTENSITY_MASK) > (p0 & PRECIP_INTENSITY_MASK) ? p1 : p0;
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

    const entry: TexEntry = {
      tex,
      resPx,
      padPx,
      nbrMask,
      caMask,
      lastUsed: ++this.useCounter,
    };
    this.fieldTextures.set(stableKey, entry);
    this.evictIfNeeded(gl, this.fieldTextures, MAX_FIELD_TEXTURES);
    return entry;
  }

  private getOrUploadHeightTexture(
    gl: WebGL2RenderingContext,
    key: string,
    heightRing: Array<Uint8Array | undefined>,
    knownMask: number,
  ): TexEntry | null {
    let nbrMask = knownMask << 9;
    for (let i = 0; i < 9; i++) {
      if (heightRing[i]) nbrMask |= 1 << i;
    }

    const existing = this.heightTextures.get(key);
    if (existing) {
      existing.lastUsed = ++this.useCounter;
      if (existing.nbrMask === nbrMask || this.interacting) {
        return existing;
      }
    }

    const padded = buildClampedPaddedField(heightRing, knownMask, ECHO_TOP_TILE_RES, HEIGHT_PAD_PX);
    const size = padded.size;
    const tex = existing ? existing.tex : gl.createTexture();
    if (!tex) return null;
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      size,
      size,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      padded.data,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (existing) {
      existing.nbrMask = nbrMask;
      return existing;
    }

    const entry: TexEntry = {
      tex,
      resPx: ECHO_TOP_TILE_RES,
      padPx: HEIGHT_PAD_PX,
      nbrMask,
      caMask: 0,
      lastUsed: ++this.useCounter,
    };
    this.heightTextures.set(key, entry);
    this.evictIfNeeded(gl, this.heightTextures, MAX_HEIGHT_TEXTURES);
    return entry;
  }

  private getOrRequestFlowTexture(
    gl: WebGL2RenderingContext,
    flowKey: string,
    ringA: Array<Uint8Array | undefined>,
    ringB: Array<Uint8Array | undefined>,
    resPx: number,
  ): TexEntry | null {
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

    const entry: TexEntry = {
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

  render(
    gl: WebGL2RenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    const cfg = this.config;
    if (
      !cfg.enabled ||
      cfg.compositeMode === 'us-ptype' ||
      cfg.frames.length === 0 ||
      !this.meshBuf ||
      !this.precipLutTex ||
      !this.neutralFlowTex ||
      !this.zeroHeightTex ||
      !this.map ||
      gl.isContextLost()
    ) {
      return;
    }

    const pitch = this.map.getPitch();
    // Smoothly lift 3D storm relief as soon as user pitches off flat top-down (zero flat-view clutter)
    const pitchBlend = Math.max(0, Math.min(1, (pitch - 3) / 16));
    if (pitchBlend <= 0.01) return;

    const proj = args.defaultProjectionData;
    if (!proj) return;

    const maxIdx = cfg.frames.length - 1;
    const clampedPlayhead = Math.max(0, Math.min(maxIdx, this.playhead));
    const idxA = Math.floor(clampedPlayhead);
    const idxB = Math.min(maxIdx, idxA + 1);
    const rawFrac = clampedPlayhead - idxA;

    const lodTiles = this.collectViewportLodTiles(idxA);
    if (lodTiles.length === 0) return;

    const bundle = this.getOrCompileProgram(gl, args.shaderData);
    if (!bundle) return;

    const frameA = cfg.frames[idxA];
    const frameB = cfg.frames[idxB];
    const mode = cfg.compositeMode;
    const winter = cfg.winterPrecip;
    const wTag = winter ? 'w1' : 'w0';
    const wantMorph = cfg.isPlaying && cfg.liquidFlow && idxA !== idxB && rawFrac > 0.002;
    const allowOpticalFlow =
      wantMorph && frameA.kind !== 'hrrr' && frameB.kind !== 'hrrr';

    const tilesToDraw: PreparedReliefTile[] = [];
    const deferredNeighborRequests: Array<{ iso: string; z: number; x: number; y: number }> = [];

    try {
      this.applyPendingFilterUpdate(gl);
      this.uploadLuts(gl, cfg.palette);

      for (let ti = 0; ti < lodTiles.length; ti++) {
      const { z, x, y, srcZ, srcX, srcY } = lodTiles[ti];
      const n = 2 ** z;
      const span = 1 / n;
      const fieldShift = z - srcZ;
      const fieldSubSpan = 1 / (1 << fieldShift);
      const fieldSubX = fieldShift > 0 ? (x & ((1 << fieldShift) - 1)) * fieldSubSpan : 0;
      const fieldSubY = fieldShift > 0 ? (y & ((1 << fieldShift) - 1)) * fieldSubSpan : 0;

      const entryA =
        (!cfg.isPlaying
          ? getCachedTileField(mode, 512, frameA.isoTime, frameA.iemOffset, srcZ, srcX, srcY, winter)
          : undefined) ??
        getCachedTileField(mode, 256, frameA.isoTime, frameA.iemOffset, srcZ, srcX, srcY, winter);

      const caA =
        mode === 'unified' && frameA.kind !== 'hrrr'
          ? getCachedTileField(
              'canada-eccc',
              256,
              frameA.isoTime,
              frameA.iemOffset,
              srcZ,
              srcX,
              srcY,
              winter,
            )
          : undefined;

      const fieldA = entryA?.packedField;
      const caFieldA = caA?.packedField;
      const resA = fieldA ? entryA!.resPx : caA?.resPx ?? 256;

      const entryB = wantMorph
        ? getCachedTileField(mode, 256, frameB.isoTime, frameB.iemOffset, srcZ, srcX, srcY, winter)
        : undefined;
      const caB =
        wantMorph && mode === 'unified' && frameB.kind !== 'hrrr'
          ? getCachedTileField(
              'canada-eccc',
              256,
              frameB.isoTime,
              frameB.iemOffset,
              srcZ,
              srcX,
              srcY,
              winter,
            )
          : undefined;
      const fieldB = entryB?.packedField;
      const caFieldB = caB?.packedField;
      const tileMorphing = wantMorph && Boolean(fieldB || caFieldB);

      if (!fieldA && !caFieldA && !fieldB && !caFieldB) continue;

      // Echo Tops tile zoom matches the source radar zoom clamped to <= 7 (128px @ z=7 is ~2.4 km/px).
      // If the exact Echo Tops tile is still loading during a pitch/zoom move, immediately display
      // an already-cached ancestor via u_heightSubRect — and if ancestors are cold inside NOAA
      // coverage, hold the calibrated smooth stratiform deck (heightMode = 1) instead of
      // overshooting to 48 kft estimated relief and collapsing back down 200 ms later!
      const idealHZ = Math.max(1, Math.min(7, srcZ));
      const idealHX = srcX >> (srcZ - idealHZ);
      const idealHY = srcY >> (srcZ - idealHZ);

      const inNoaaDomain =
        frameA.kind !== 'hrrr' && tileIntersectsNoaaEchoTops(idealHZ, idealHX, idealHY);

      let heightMode = 0;
      let heightTexA = this.zeroHeightTex;
      let heightTexB = this.zeroHeightTex;
      let hPadFrac = 0;
      let hTexelSize = 1 / ECHO_TOP_TILE_RES;
      let usedHZ = idealHZ;
      let usedHX = idealHX;
      let usedHY = idealHY;

      if (inNoaaDomain) {
        let usedIsoA = frameA.isoTime;
        let cachedH = getCachedEchoTopTile(frameA.isoTime, idealHZ, idealHX, idealHY);
        if (!cachedH) {
          // High-priority fetch for visible on-screen tile; check ancestors down to z=2 for instant display
          requestEchoTopTileAsync(frameA.isoTime, idealHZ, idealHX, idealHY, 'high');
          for (let pz = idealHZ - 1; pz >= Math.max(2, idealHZ - 4); pz--) {
            const px = srcX >> (srcZ - pz);
            const py = srcY >> (srcZ - pz);
            const parentH = getCachedEchoTopTile(frameA.isoTime, pz, px, py);
            if (parentH && ((!parentH.empty && parentH.heightField) || pz === idealHZ - 1)) {
              cachedH = parentH;
              usedHZ = pz;
              usedHX = px;
              usedHY = py;
              break;
            }
          }
          // While frameA's exact Echo Tops stream in during playback, warm-hold from an immediately
          // adjacent observed frame (±1..2 scans) if already cached so clouds never pop flat!
          if (!cachedH && cfg.isPlaying && cfg.frames.length > 1) {
            const adjOffsets = [-1, 1, -2, 2];
            for (let ai = 0; ai < adjOffsets.length; ai++) {
              const adjIdx = idxA + adjOffsets[ai];
              if (adjIdx < 0 || adjIdx >= cfg.frames.length) continue;
              const adjFrame = cfg.frames[adjIdx];
              if (!adjFrame || adjFrame.kind === 'hrrr') continue;
              const adjH = getCachedEchoTopTile(adjFrame.isoTime, idealHZ, idealHX, idealHY);
              if (adjH && !adjH.empty && adjH.heightField) {
                cachedH = adjH;
                usedIsoA = adjFrame.isoTime;
                break;
              }
            }
          }
        }
        if (!cachedH) {
          // Keep smooth calibrated stratiform canopy inside NOAA coverage while Echo Tops streams
          // so newly revealed horizon tiles rise monotonically instead of overshooting & snapping!
          heightMode = cfg.estimatedOutsideConus ? 2 : 1;
        } else if (cachedH.empty || !cachedH.heightField) {
          // Inside NOAA coverage, empty `neet_v18` commonly means sub-18 dBZ winter snow or
          // stratiform rain (NOT zero clouds!). Keep heightMode=1 with zeroHeightTex so the
          // shader's feathered CONUS stratiform deck lifts sub-18 dBZ clouds seamlessly while
          // still tapering cleanly to 0 outside NOAA coverage (unless estimatedOutsideConus is on).
          heightMode = cfg.estimatedOutsideConus ? 2 : 1;
          heightTexA = this.zeroHeightTex;
          heightTexB = this.zeroHeightTex;
          if (tileMorphing && frameB.kind !== 'hrrr') {
            const cachedHB = getCachedEchoTopTile(frameB.isoTime, usedHZ, usedHX, usedHY);
            if (!cachedHB) {
              requestEchoTopTileAsync(frameB.isoTime, usedHZ, usedHX, usedHY, 'high');
            } else if (!cachedHB.empty && cachedHB.heightField) {
              const { ring: hRingB, knownMask: hKnownB } = getNeighborEchoTopFieldsWithKnown(
                frameB.isoTime,
                usedHZ,
                usedHX,
                usedHY,
              );
              const hKeyB = `h:${frameB.isoTime || 'live'}/${usedHZ}/${usedHX}/${usedHY}`;
              const hEntryB = this.getOrUploadHeightTexture(gl, hKeyB, hRingB, hKnownB);
              if (hEntryB) {
                heightTexB = hEntryB.tex;
                hPadFrac = hEntryB.padPx / (hEntryB.resPx + 2 * hEntryB.padPx);
                hTexelSize = 1 / (hEntryB.resPx + 2 * hEntryB.padPx);
              }
            }
          }
        } else {
          heightMode = 1;
          const { ring: hRingA, knownMask: hKnownA } = getNeighborEchoTopFieldsWithKnown(
            usedIsoA,
            usedHZ,
            usedHX,
            usedHY,
          );
          if (!this.interacting && usedIsoA === frameA.isoTime) {
            const hn = 2 ** usedHZ;
            if (usedHX > 0 && (hKnownA & (1 << 3)) === 0) {
              deferredNeighborRequests.push({ iso: frameA.isoTime, z: usedHZ, x: usedHX - 1, y: usedHY });
            }
            if (usedHX < hn - 1 && (hKnownA & (1 << 5)) === 0) {
              deferredNeighborRequests.push({ iso: frameA.isoTime, z: usedHZ, x: usedHX + 1, y: usedHY });
            }
            if (usedHY > 0 && (hKnownA & (1 << 1)) === 0) {
              deferredNeighborRequests.push({ iso: frameA.isoTime, z: usedHZ, x: usedHX, y: usedHY - 1 });
            }
            if (usedHY < hn - 1 && (hKnownA & (1 << 7)) === 0) {
              deferredNeighborRequests.push({ iso: frameA.isoTime, z: usedHZ, x: usedHX, y: usedHY + 1 });
            }
          }
          const hKeyA = `h:${usedIsoA || 'live'}/${usedHZ}/${usedHX}/${usedHY}`;
          const hEntryA = this.getOrUploadHeightTexture(gl, hKeyA, hRingA, hKnownA);
          if (hEntryA) {
            heightTexA = hEntryA.tex;
            heightTexB = hEntryA.tex;
            hPadFrac = hEntryA.padPx / (hEntryA.resPx + 2 * hEntryA.padPx);
            hTexelSize = 1 / (hEntryA.resPx + 2 * hEntryA.padPx);
          }

          if (tileMorphing && frameB.kind !== 'hrrr') {
            const cachedHB = getCachedEchoTopTile(frameB.isoTime, usedHZ, usedHX, usedHY);
            if (!cachedHB) {
              requestEchoTopTileAsync(frameB.isoTime, usedHZ, usedHX, usedHY, 'high');
            } else if (!cachedHB.empty && cachedHB.heightField) {
              const { ring: hRingB, knownMask: hKnownB } = getNeighborEchoTopFieldsWithKnown(
                frameB.isoTime,
                usedHZ,
                usedHX,
                usedHY,
              );
              const hKeyB = `h:${frameB.isoTime || 'live'}/${usedHZ}/${usedHX}/${usedHY}`;
              const hEntryB = this.getOrUploadHeightTexture(gl, hKeyB, hRingB, hKnownB);
              if (hEntryB) {
                heightTexB = hEntryB.tex;
              }
            } else {
              heightTexB = this.zeroHeightTex;
            }
          }
        }
      } else if (cfg.estimatedOutsideConus) {
        heightMode = 2;
      } else {
        continue;
      }

      const usedShift = z - usedHZ;
      const usedSubSpan = 1 / (1 << usedShift);
      const hSubX = usedShift > 0 ? (x & ((1 << usedShift) - 1)) * usedSubSpan : 0;
      const hSubY = usedShift > 0 ? (y & ((1 << usedShift) - 1)) * usedSubSpan : 0;

      const { ring: ringA, knownMask: knownA } = getNeighborTileFieldsWithKnown(
        mode,
        resA,
        frameA.isoTime,
        frameA.iemOffset,
        srcZ,
        srcX,
        srcY,
        winter,
      );
      const caPairA =
        mode === 'unified' && frameA.kind !== 'hrrr'
          ? getNeighborTileFieldsWithKnown(
              'canada-eccc',
              256,
              frameA.isoTime,
              frameA.iemOffset,
              srcZ,
              srcX,
              srcY,
              winter,
            )
          : undefined;
      const padPxA = resA >= 512 ? 24 : GPU_PAD_PX;
      const keyA = `${mode}/${wTag}/${resA}/${frameA.isoTime || 'live'}/${frameA.iemOffset || 'now'}/${srcZ}/${srcX}/${srcY}`;
      const texEntryA = this.getOrUploadFieldTexture(
        gl,
        keyA,
        ringA,
        knownA,
        resA,
        padPxA,
        caPairA?.ring,
        caPairA?.knownMask,
        256,
      );
      if (!texEntryA) continue;

      let texB = texEntryA.tex;
      let flowTex = this.neutralFlowTex;
      let blendT = 0;
      let hasFlow = 0;

      if (tileMorphing) {
        const resB = fieldB ? entryB!.resPx : caB?.resPx ?? 256;
        const { ring: ringB, knownMask: knownB } = getNeighborTileFieldsWithKnown(
          mode,
          resB,
          frameB.isoTime,
          frameB.iemOffset,
          srcZ,
          srcX,
          srcY,
          winter,
        );
        const caPairB =
          mode === 'unified' && frameB.kind !== 'hrrr'
            ? getNeighborTileFieldsWithKnown(
                'canada-eccc',
                256,
                frameB.isoTime,
                frameB.iemOffset,
                srcZ,
                srcX,
                srcY,
                winter,
              )
            : undefined;
        const padPxB = resB >= 512 ? 24 : GPU_PAD_PX;
        const keyB = `${mode}/${wTag}/${resB}/${frameB.isoTime || 'live'}/${frameB.iemOffset || 'now'}/${srcZ}/${srcX}/${srcY}`;
        const texEntryB = this.getOrUploadFieldTexture(
          gl,
          keyB,
          ringB,
          knownB,
          resB,
          padPxB,
          caPairB?.ring,
          caPairB?.knownMask,
          256,
        );
        if (texEntryB) {
          texB = texEntryB.tex;
          blendT = rawFrac;

          if (
            allowOpticalFlow &&
            resA === resB &&
            ringA.some(Boolean) &&
            ringB.some(Boolean)
          ) {
            const fKey = `gpuflow:${mode}/${wTag}/${resA}/${frameA.isoTime || 'live'}:${frameA.iemOffset}->${frameB.isoTime || 'live'}:${frameB.iemOffset}/${srcZ}/${srcX}/${srcY}`;
            const flowEntry = this.getOrRequestFlowTexture(gl, fKey, ringA, ringB, resA);
            if (flowEntry) {
              flowTex = flowEntry.tex;
              hasFlow = 1;
            }
          }
        }
      }

      tilesToDraw.push({
        x,
        y,
        span,
        texA: texEntryA.tex,
        texB,
        flowTex,
        heightTexA,
        heightTexB,
        blendT,
        hasFlow,
        texelSize: 1 / Math.max(128, texEntryA.resPx + 2 * texEntryA.padPx),
        padFrac: texEntryA.padPx / (texEntryA.resPx + 2 * texEntryA.padPx),
        hPadFrac,
        hTexelSize,
        fieldSubX,
        fieldSubY,
        fieldSubW: fieldSubSpan,
        fieldSubH: fieldSubSpan,
        heightSubX: hSubX,
        heightSubY: hSubY,
        heightSubW: usedSubSpan,
        heightSubH: usedSubSpan,
        heightMode,
      });
    }

    // Loop-wide Echo Tops pre-warming during playback (queued strictly BEFORE neighbor padding
    // so historical loop frames get real measured 3D relief on loop #1 instead of lagging behind!)
    if (cfg.isPlaying && !this.interacting && cfg.frames.length > 1) {
      const first = lodTiles[0];
      const last = lodTiles[lodTiles.length - 1];
      const prewarmSig = `${idxA}|${cfg.frames.length}|${lodTiles.length}|${first.srcZ}/${first.srcX}/${first.srcY}|${last.srcZ}/${last.srcX}/${last.srcY}`;
      if (prewarmSig !== this.lastPrewarmSig) {
        this.lastPrewarmSig = prewarmSig;
        const uniqueHeightTiles: Array<{ z: number; x: number; y: number }> = [];
        const seen = new Set<string>();
        for (let ti = 0; ti < lodTiles.length; ti++) {
          const { srcZ, srcX, srcY } = lodTiles[ti];
          const hZ = Math.max(1, Math.min(7, srcZ));
          const hx = srcX >> (srcZ - hZ);
          const hy = srcY >> (srcZ - hZ);
          const hk = `${hZ}/${hx}/${hy}`;
          if (seen.has(hk)) continue;
          seen.add(hk);
          if (tileIntersectsNoaaEchoTops(hZ, hx, hy)) {
            uniqueHeightTiles.push({ z: hZ, x: hx, y: hy });
          }
        }
        const totalFrames = cfg.frames.length;
        for (let step = 0; step < totalFrames; step++) {
          const fi = (idxB + step) % totalFrames;
          const targetFrame = cfg.frames[fi];
          if (!targetFrame || targetFrame.kind === 'hrrr') continue;
          const prio: 'high' | 'low' = step <= 1 ? 'high' : 'low';
          for (let hi = 0; hi < uniqueHeightTiles.length; hi++) {
            const ht = uniqueHeightTiles[hi];
            requestEchoTopTileAsync(targetFrame.isoTime, ht.z, ht.x, ht.y, prio);
          }
        }
      }
    }

    // Queue low-priority neighbor padding strictly AFTER visible tiles & loop pre-warm
    for (let i = 0; i < deferredNeighborRequests.length; i++) {
      const r = deferredNeighborRequests[i];
      requestEchoTopTileAsync(r.iso, r.z, r.x, r.y, 'low');
    }

      if (tilesToDraw.length === 0) return;

      // Adaptive continental-to-metro vertical exaggeration + smooth oblique pitch compensation
      // (offsets wide-angle FOV depth foreshortening at low viewing angles so storms stay proud & dramatic!)
      const zoom = this.map.getZoom();
      const reliefMult = Math.max(0.65, Math.min(2.0, cfg.terrainExaggeration / 1.35));
      const zoomExag = Math.max(
        1.75,
        Math.min(9.5, 1.75 + Math.pow(Math.max(0, 8.8 - zoom), 1.35) * 0.82),
      );
      const pitchLift = 1.0 + Math.pow(Math.max(0, (pitch - 28) / 44), 1.25) * 0.52;
      const heightScaleM = ECHO_TOP_MAX_M * zoomExag * reliefMult * pitchLift;
      const slopeGain = Math.max(3.4, Math.min(8.2, 3.8 + (8.0 - zoom) * 0.58)) * reliefMult;

      gl.useProgram(bundle.program);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);

      uploadProjectionUniforms(gl, bundle.projLocs, proj);
      gl.uniform1f(bundle.uMaxFlowUv, MAX_FLOW_UV);
      gl.uniform1f(bundle.uSmoothMerc, computeWorldSmoothMerc(zoom));
      gl.uniform1f(bundle.uOpacity, Math.min(0.95, cfg.opacity * 1.04));
      gl.uniform1f(bundle.uMinDbzNorm, Math.max(0, Math.min(0.85, cfg.minDbz / 75)));
      gl.uniform1f(bundle.uBloom, cfg.stormBloom && cfg.theme === 'dark' ? 1.0 : 0.0);
      gl.uniform1f(bundle.uHeightScaleM, heightScaleM);
      gl.uniform1f(bundle.uPitchBlend, pitchBlend);
      gl.uniform1f(bundle.uIsDark, cfg.theme === 'dark' ? 1.0 : 0.0);
      gl.uniform1f(bundle.uSlopeGain, slopeGain);

      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.precipLutTex);
      gl.uniform1i(bundle.uPrecipLut, 3);

      if (bundle.vao) {
        gl.bindVertexArray(bundle.vao);
      } else if (bundle.aUv >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuf);
        gl.enableVertexAttribArray(bundle.aUv);
        gl.vertexAttribPointer(bundle.aUv, 2, gl.FLOAT, false, 0, 0);
      }

      const drawAllTiles = () => {
        for (let i = 0; i < tilesToDraw.length; i++) {
          const t = tilesToDraw[i];
          gl.uniform4f(bundle.uTileRect, t.x * t.span, t.y * t.span, t.span, t.span);
          gl.uniform4f(
            bundle.uFieldSubRect,
            t.fieldSubX,
            t.fieldSubY,
            t.fieldSubW,
            t.fieldSubH,
          );
          gl.uniform4f(
            bundle.uHeightSubRect,
            t.heightSubX,
            t.heightSubY,
            t.heightSubW,
            t.heightSubH,
          );
          gl.uniform1f(bundle.uBlendT, t.blendT);
          gl.uniform1f(bundle.uHasFlow, t.hasFlow);
          gl.uniform1f(bundle.uTexelSize, t.texelSize);
          gl.uniform1f(bundle.uPadFrac, t.padFrac);
          gl.uniform1f(bundle.uHPadFrac, t.hPadFrac);
          gl.uniform1f(bundle.uHTexelSize, t.hTexelSize);
          gl.uniform1f(bundle.uHeightMode, t.heightMode);

          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, t.texA);
          gl.uniform1i(bundle.uTexA, 0);

          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, t.texB);
          gl.uniform1i(bundle.uTexB, 1);

          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, t.flowTex);
          gl.uniform1i(bundle.uFlowTex, 2);

          gl.activeTexture(gl.TEXTURE4);
          gl.bindTexture(gl.TEXTURE_2D, t.heightTexA);
          gl.uniform1i(bundle.uHeightTexA, 4);

          gl.activeTexture(gl.TEXTURE5);
          gl.bindTexture(gl.TEXTURE_2D, t.heightTexB);
          gl.uniform1i(bundle.uHeightTexB, 5);

          gl.drawArrays(gl.TRIANGLES, 0, this.meshVertCount);
        }
      };

      // Pass 1: Hardware depth pre-pass against terrain & foreground storm towers (eliminates translucent backface overdraw!)
      gl.disable(gl.BLEND);
      gl.colorMask(false, false, false, false);
      gl.depthMask(true);
      gl.uniform1f(bundle.uDepthOnly, 1.0);
      drawAllTiles();

      // Pass 2: Shaded front-most 3D storm-canopy pass blended seamlessly over terrain & ground footprint
      gl.colorMask(true, true, true, true);
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform1f(bundle.uDepthOnly, 0.0);
      drawAllTiles();

      if (!bundle.vao && bundle.aUv >= 0) {
        gl.disableVertexAttribArray(bundle.aUv);
      }
    } finally {
      resetCustomLayerGlState(gl);
    }
  }
}
