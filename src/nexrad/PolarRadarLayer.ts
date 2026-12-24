import * as maplibregl from 'maplibre-gl';
import { buildLut, getMomentColorSpec } from '../data/palettes';
import type {
  Level2MomentSlice,
  Level2Tilt,
  PaletteId,
  SingleSiteProduct,
} from '../types/radar';

const EARTH_RADIUS_M = 6371000;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const AZIMUTH_BINS = 720; // 0.5° super-resolution texture rows

const VERTEX_SHADER = `
attribute vec2 a_mercator;
uniform mat4 u_matrix;
varying vec2 v_mercator;

void main() {
  v_mercator = a_mercator;
  gl_Position = u_matrix * vec4(a_mercator, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;

varying vec2 v_mercator;

uniform vec2 u_siteRad;       // (latRad, lonRad)
uniform float u_firstGateM;
uniform float u_gateSizeM;
uniform float u_gateCount;
uniform float u_opacity;
uniform sampler2D u_dataTex;  // R channel = normalized value [1/255..1.0], 0.0 = nodata
uniform sampler2D u_lutTex;   // 256x1 RGBA color lookup table

const float PI = 3.14159265358979323846;
const float EARTH_R = 6371000.0;

void main() {
  // Inverse Web Mercator [0..1] -> (lonRad, latRad)
  float lonRad = (v_mercator.x * 2.0 - 1.0) * PI;
  float y = PI * (1.0 - 2.0 * v_mercator.y);
  float latRad = atan(0.5 * (exp(y) - exp(-y)));

  float dLat = latRad - u_siteRad.x;
  float dLon = lonRad - u_siteRad.y;

  // Spherical haversine distance + forward azimuth
  float sinDLat = sin(dLat * 0.5);
  float sinDLon = sin(dLon * 0.5);
  float a = sinDLat * sinDLat + cos(u_siteRad.x) * cos(latRad) * sinDLon * sinDLon;
  float c = 2.0 * atan(sqrt(max(a, 0.0)), sqrt(max(1.0 - a, 0.0)));
  float rangeM = EARTH_R * c;

  float gateFloat = (rangeM - u_firstGateM) / u_gateSizeM;
  if (gateFloat < 0.0 || gateFloat >= u_gateCount) {
    discard;
  }

  float ay = sin(dLon) * cos(latRad);
  float ax = cos(u_siteRad.x) * sin(latRad) - sin(u_siteRad.x) * cos(latRad) * cos(dLon);
  float az = atan(ay, ax); // [-PI, PI]
  if (az < 0.0) az += 2.0 * PI;

  float u = (gateFloat + 0.5) / u_gateCount;
  float v = az / (2.0 * PI);

  float sampleVal = texture2D(u_dataTex, vec2(u, v)).r;
  if (sampleVal < 0.002) {
    discard;
  }

  // Map encoded [1/255..1] back to [0..1] LUT coordinate
  float lutX = clamp((sampleVal - (1.0 / 255.0)) / (254.0 / 255.0), 0.0, 1.0);
  vec4 color = texture2D(u_lutTex, vec2(lutX, 0.5));
  float alpha = color.a * u_opacity;
  if (alpha < 0.01) {
    discard;
  }

  // MapLibre expects premultiplied alpha output
  gl_FragColor = vec4(color.rgb * alpha, alpha);
}
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Polar radar shader compile error: ${log}`);
  }
  return shader;
}

export interface PolarSweepInput {
  stationLat: number;
  stationLon: number;
  tilt: Level2Tilt;
  moment: SingleSiteProduct;
  slice: Level2MomentSlice;
  palette: PaletteId;
  opacity: number;
  smooth: boolean;
}

/**
 * Custom MapLibre GL WebGL Layer that renders raw NEXRAD Level II polar sweeps
 * directly in spherical polar coordinates on the GPU — zero raster reprojection blur,
 * instant palette swaps, and 60 FPS pan/zoom.
 */
export class PolarRadarLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'radome-polar-l2';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  private gl: WebGLRenderingContext | null = null;
  private map: maplibregl.Map | null = null;
  private program: WebGLProgram | null = null;
  private posBuffer: WebGLBuffer | null = null;
  private dataTex: WebGLTexture | null = null;
  private lutTex: WebGLTexture | null = null;

  private aMercator = -1;
  private uMatrix: WebGLUniformLocation | null = null;
  private uSiteRad: WebGLUniformLocation | null = null;
  private uFirstGateM: WebGLUniformLocation | null = null;
  private uGateSizeM: WebGLUniformLocation | null = null;
  private uGateCount: WebGLUniformLocation | null = null;
  private uOpacity: WebGLUniformLocation | null = null;
  private uDataTex: WebGLUniformLocation | null = null;
  private uLutTex: WebGLUniformLocation | null = null;

  private currentInput: PolarSweepInput | null = null;
  private needsDataUpload = false;
  private needsLutUpload = false;
  private needsQuadUpload = false;
  private visible = false;

  setSweep(input: PolarSweepInput | null): void {
    if (!input) {
      this.currentInput = null;
      this.visible = false;
      this.map?.triggerRepaint();
      return;
    }

    const prev = this.currentInput;
    const dataChanged =
      !prev ||
      prev.slice !== input.slice ||
      prev.tilt !== input.tilt ||
      prev.moment !== input.moment;
    const lutChanged =
      !prev || prev.palette !== input.palette || prev.moment !== input.moment;
    const geomChanged =
      !prev ||
      prev.stationLat !== input.stationLat ||
      prev.stationLon !== input.stationLon ||
      prev.slice.gateCount !== input.slice.gateCount ||
      prev.slice.gateSizeM !== input.slice.gateSizeM;

    this.currentInput = input;
    this.visible = true;
    if (dataChanged) this.needsDataUpload = true;
    if (lutChanged) this.needsLutUpload = true;
    if (geomChanged) this.needsQuadUpload = true;

    this.map?.triggerRepaint();
  }

  setStyleOptions(palette: PaletteId, opacity: number, smooth: boolean): void {
    if (!this.currentInput) return;
    const lutChanged = this.currentInput.palette !== palette;
    const smoothChanged = this.currentInput.smooth !== smooth;
    this.currentInput = { ...this.currentInput, palette, opacity, smooth };
    if (lutChanged) this.needsLutUpload = true;
    if (smoothChanged && this.gl && this.dataTex) {
      this.applyTextureFilter(this.gl, smooth);
    }
    this.map?.triggerRepaint();
  }

  onAdd(map: maplibregl.Map, gl: WebGLRenderingContext): void {
    this.map = map;
    this.gl = gl;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!program) throw new Error('Unable to create PolarRadarLayer program');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`PolarRadarLayer link error: ${gl.getProgramInfoLog(program)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    this.program = program;
    this.aMercator = gl.getAttribLocation(program, 'a_mercator');
    this.uMatrix = gl.getUniformLocation(program, 'u_matrix');
    this.uSiteRad = gl.getUniformLocation(program, 'u_siteRad');
    this.uFirstGateM = gl.getUniformLocation(program, 'u_firstGateM');
    this.uGateSizeM = gl.getUniformLocation(program, 'u_gateSizeM');
    this.uGateCount = gl.getUniformLocation(program, 'u_gateCount');
    this.uOpacity = gl.getUniformLocation(program, 'u_opacity');
    this.uDataTex = gl.getUniformLocation(program, 'u_dataTex');
    this.uLutTex = gl.getUniformLocation(program, 'u_lutTex');

    this.posBuffer = gl.createBuffer();
    this.dataTex = gl.createTexture();
    this.lutTex = gl.createTexture();

    if (this.currentInput) {
      this.needsDataUpload = true;
      this.needsLutUpload = true;
      this.needsQuadUpload = true;
    }
  }

  onRemove(_map: maplibregl.Map, gl: WebGLRenderingContext): void {
    if (this.program) gl.deleteProgram(this.program);
    if (this.posBuffer) gl.deleteBuffer(this.posBuffer);
    if (this.dataTex) gl.deleteTexture(this.dataTex);
    if (this.lutTex) gl.deleteTexture(this.lutTex);
    this.program = null;
    this.posBuffer = null;
    this.dataTex = null;
    this.lutTex = null;
    this.gl = null;
    this.map = null;
  }

  private applyTextureFilter(gl: WebGLRenderingContext, smooth: boolean): void {
    if (!this.dataTex) return;
    const filter = smooth ? gl.LINEAR : gl.NEAREST;
    gl.bindTexture(gl.TEXTURE_2D, this.dataTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  }

  private uploadQuad(gl: WebGLRenderingContext, input: PolarSweepInput): void {
    if (!this.posBuffer) return;
    const maxRangeM = input.slice.firstGateM + input.slice.gateCount * input.slice.gateSizeM;
    const dLat = (maxRangeM / EARTH_RADIUS_M) * RAD2DEG * 1.06;
    const cosLat = Math.max(0.15, Math.cos(input.stationLat * DEG2RAD));
    const dLon = dLat / cosLat;

    const nw = maplibregl.MercatorCoordinate.fromLngLat([
      input.stationLon - dLon,
      Math.min(84, input.stationLat + dLat),
    ]);
    const se = maplibregl.MercatorCoordinate.fromLngLat([
      input.stationLon + dLon,
      Math.max(-84, input.stationLat - dLat),
    ]);

    const verts = new Float32Array([
      nw.x, nw.y,
      se.x, nw.y,
      nw.x, se.y,
      nw.x, se.y,
      se.x, nw.y,
      se.x, se.y,
    ]);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    this.needsQuadUpload = false;
  }

  private uploadDataTexture(gl: WebGLRenderingContext, input: PolarSweepInput): void {
    if (!this.dataTex) return;
    const { tilt, slice, moment, palette } = input;
    const spec = getMomentColorSpec(moment, palette);
    const span = spec.maxVal - spec.minVal || 1;

    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    const width = Math.min(slice.gateCount, maxTexSize);
    const height = AZIMUTH_BINS;

    // Pack polar sweep into uniform 720-bin azimuth x gateCount RGBA texture (WebGL1 & WebGL2 universal)
    const packed = new Uint8Array(width * height * 4);
    const az = tilt.azimuths;
    const rCount = tilt.radialCount;

    // Precompute nearest radial index for each of the 720 uniform 0.5° bins
    const binToRadial = new Int32Array(height);
    let rPtr = 0;
    for (let bin = 0; bin < height; bin++) {
      const targetAz = (bin + 0.5) * (360 / height);
      while (rPtr + 1 < rCount && az[rPtr + 1] < targetAz) {
        rPtr++;
      }
      const nextPtr = (rPtr + 1) % rCount;
      const d1 = angularDist(az[rPtr], targetAz);
      const d2 = angularDist(az[nextPtr], targetAz);
      binToRadial[bin] = d2 < d1 ? nextPtr : rPtr;
    }

    for (let bin = 0; bin < height; bin++) {
      const rIdx = binToRadial[bin];
      const srcRow = rIdx * slice.gateCount;
      const dstRow = bin * width * 4;
      for (let g = 0; g < width; g++) {
        const val = slice.values[srcRow + g];
        if (Number.isNaN(val)) continue;
        // Skip super low clutter below 3 dBZ for reflectivity
        if (moment === 'REF' && val < 3) continue;
        const norm = Math.max(0, Math.min(1, (val - spec.minVal) / span));
        const encoded = 1 + Math.round(norm * 254);
        const o = dstRow + g * 4;
        packed[o] = encoded;
        packed[o + 3] = 255;
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, this.dataTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      width,
      height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      packed,
    );
    this.applyTextureFilter(gl, input.smooth);
    this.needsDataUpload = false;
  }

  private uploadLutTexture(gl: WebGLRenderingContext, input: PolarSweepInput): void {
    if (!this.lutTex) return;
    const spec = getMomentColorSpec(input.moment, input.palette);
    const lut = buildLut(spec.stops, spec.minVal, spec.maxVal);

    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      256,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      lut,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.needsLutUpload = false;
  }

  render(
    gl: WebGLRenderingContext,
    args: maplibregl.CustomRenderMethodInput,
  ): void {
    if (!this.visible || !this.currentInput || !this.program || !this.posBuffer) {
      return;
    }

    const input = this.currentInput;
    if (this.needsQuadUpload) this.uploadQuad(gl, input);
    if (this.needsDataUpload) this.uploadDataTexture(gl, input);
    if (this.needsLutUpload) this.uploadLutTexture(gl, input);

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const matrix =
      args.defaultProjectionData?.mainMatrix ?? args.modelViewProjectionMatrix;
    if (!matrix) return;

    gl.uniformMatrix4fv(this.uMatrix, false, matrix as Float32List);
    gl.uniform2f(
      this.uSiteRad,
      input.stationLat * DEG2RAD,
      input.stationLon * DEG2RAD,
    );
    gl.uniform1f(this.uFirstGateM, input.slice.firstGateM);
    gl.uniform1f(this.uGateSizeM, input.slice.gateSizeM);
    gl.uniform1f(this.uGateCount, input.slice.gateCount);
    gl.uniform1f(this.uOpacity, input.opacity);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.dataTex);
    gl.uniform1i(this.uDataTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.uniform1i(this.uLutTex, 1);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.enableVertexAttribArray(this.aMercator);
    gl.vertexAttribPointer(this.aMercator, 2, gl.FLOAT, false, 0, 0);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
}

function angularDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}
