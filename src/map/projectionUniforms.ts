import type * as maplibregl from 'maplibre-gl';

export interface ProjectionUniformLocations {
  matrix: WebGLUniformLocation | null;
  fallbackMatrix: WebGLUniformLocation | null;
  tileMercatorCoords: WebGLUniformLocation | null;
  clippingPlane: WebGLUniformLocation | null;
  tileOrigin: WebGLUniformLocation | null;
  tileOriginPosition: WebGLUniformLocation | null;
  transition: WebGLUniformLocation | null;
}

const mainMatrixScratch = new Float32Array(16);
const fallbackMatrixScratch = new Float32Array(16);

function toFloat32Mat4(src: ArrayLike<number>, dst: Float32Array): Float32Array {
  if (src instanceof Float32Array && src.length === 16) return src;
  for (let i = 0; i < 16; i++) {
    dst[i] = src[i] ?? 0;
  }
  return dst;
}

/**
 * Builds a WebGL2 (#version 300 es) vertex shader injecting MapLibre GL JS v6's
 * projection prelude (`projectTile`, `projectTileFor3D`, `GLOBE` define, and
 * `u_projection_*` uniforms) so custom layers seamlessly curve onto 3D Globe
 * and Mercator projections.
 */
export function buildProjectionVertexSource(
  shaderData: maplibregl.CustomRenderMethodInput['shaderData'],
  bodyGlsl: string,
): string {
  return `#version 300 es
precision highp float;
${shaderData.vertexShaderPrelude}
${shaderData.define}
${bodyGlsl}
`;
}

export function compileShaderStrict(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
  label: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error(`[${label}] Unable to create WebGL2 shader`);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown shader error';
    gl.deleteShader(shader);
    throw new Error(`[${label}] Shader compile error: ${log}`);
  }
  return shader;
}

export function linkProgramStrict(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
  label: string,
): WebGLProgram {
  const vs = compileShaderStrict(gl, gl.VERTEX_SHADER, vertexSource, `${label}:vs`);
  const fs = compileShaderStrict(gl, gl.FRAGMENT_SHADER, fragmentSource, `${label}:fs`);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error(`[${label}] Unable to create WebGL2 program`);
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? 'unknown link error';
    gl.deleteProgram(program);
    throw new Error(`[${label}] Program link error: ${log}`);
  }
  return program;
}

export function getProjectionUniformLocations(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
): ProjectionUniformLocations {
  return {
    matrix: gl.getUniformLocation(program, 'u_projection_matrix'),
    fallbackMatrix: gl.getUniformLocation(program, 'u_projection_fallback_matrix'),
    tileMercatorCoords: gl.getUniformLocation(program, 'u_projection_tile_mercator_coords'),
    clippingPlane: gl.getUniformLocation(program, 'u_projection_clipping_plane'),
    tileOrigin: gl.getUniformLocation(program, 'u_projection_tile_origin'),
    tileOriginPosition: gl.getUniformLocation(program, 'u_projection_tile_origin_position'),
    transition: gl.getUniformLocation(program, 'u_projection_transition'),
  };
}

/**
 * Uploads MapLibre v6 `defaultProjectionData` uniforms to the active custom shader.
 * Safe for both Mercator (where unused globe uniforms are null) and 3D Globe projections.
 */
export function uploadProjectionUniforms(
  gl: WebGL2RenderingContext,
  locs: ProjectionUniformLocations,
  proj: maplibregl.CustomLayerProjectionData,
): void {
  if (locs.matrix) {
    gl.uniformMatrix4fv(
      locs.matrix,
      false,
      toFloat32Mat4(proj.mainMatrix, mainMatrixScratch),
    );
  }
  if (locs.fallbackMatrix && proj.fallbackMatrix) {
    gl.uniformMatrix4fv(
      locs.fallbackMatrix,
      false,
      toFloat32Mat4(proj.fallbackMatrix, fallbackMatrixScratch),
    );
  }
  if (locs.tileMercatorCoords && proj.tileMercatorCoords) {
    gl.uniform4fv(locs.tileMercatorCoords, proj.tileMercatorCoords);
  }
  if (locs.clippingPlane && proj.clippingPlane) {
    gl.uniform4fv(locs.clippingPlane, proj.clippingPlane);
  }
  if (locs.tileOrigin && proj.tileOrigin) {
    gl.uniform4fv(locs.tileOrigin, proj.tileOrigin);
  }
  if (locs.tileOriginPosition && proj.tileOriginPosition) {
    gl.uniform2fv(locs.tileOriginPosition, proj.tileOriginPosition);
  }
  if (locs.transition !== null && proj.projectionTransition !== undefined) {
    gl.uniform1f(locs.transition, proj.projectionTransition);
  }
}

/**
 * Generates a subdivided unit triangle mesh covering [0..1] x [0..1] (2 floats per vertex)
 * so flat tile/dome meshes curve cleanly across MapLibre's spherical 3D Globe projection.
 */
export function buildUnitGridMesh(cols: number, rows: number): Float32Array {
  const verts = new Float32Array(cols * rows * 6 * 2);
  let ptr = 0;
  for (let r = 0; r < rows; r++) {
    const v0 = r / rows;
    const v1 = (r + 1) / rows;
    for (let c = 0; c < cols; c++) {
      const u0 = c / cols;
      const u1 = (c + 1) / cols;

      verts[ptr++] = u0;
      verts[ptr++] = v0;
      verts[ptr++] = u1;
      verts[ptr++] = v0;
      verts[ptr++] = u0;
      verts[ptr++] = v1;

      verts[ptr++] = u0;
      verts[ptr++] = v1;
      verts[ptr++] = u1;
      verts[ptr++] = v0;
      verts[ptr++] = u1;
      verts[ptr++] = v1;
    }
  }
  return verts;
}
