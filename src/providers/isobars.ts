/**
 * Client-side Marching-Squares Baric Isobar & H/L Pressure Center Engine.
 *
 * Takes the coarse 6×6 Open-Meteo `pressure_msl` grid (zero extra API calls!),
 * upsamples via clamped Catmull-Rom bicubic interpolation onto a silky 41×41 mesh,
 * extracts smooth 4 hPa (or 2 hPa zoomed-in) isobar contours with saddle disambiguation,
 * stitches continuous polylines, and identifies prominent High (H) & Low (L) pressure centers.
 */

export interface IsobarFieldInput {
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
  hours: number;
  pressureHpa: Float32Array;
  hourFloat: number;
}

export interface IsobarGeoJsonBundle {
  contours: GeoJSON.FeatureCollection;
  centers: GeoJSON.FeatureCollection;
  stepHpa: number;
  minHpa: number;
  maxHpa: number;
}

const SUB_COLS = 41;
const SUB_ROWS = 41;
const HPA_TO_INHG = 0.029529983;

/**
 * Clamped Catmull-Rom 1D cubic interpolation — C¹ smooth while strictly preventing
 * artificial Gibbs/Runge overshoot beyond adjacent grid knots (so fake H/L ripples never form).
 */
function catmullClamped(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  const raw =
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
  const lo = Math.min(p1, p2) - Math.abs(p2 - p1) * 0.14;
  const hi = Math.max(p1, p2) + Math.abs(p2 - p1) * 0.14;
  return Math.max(lo, Math.min(hi, raw));
}

function sampleBicubic(
  src: Float32Array,
  cols: number,
  rows: number,
  fx: number,
  fy: number,
): number {
  const c1 = Math.max(0, Math.min(cols - 2, Math.floor(fx)));
  const r1 = Math.max(0, Math.min(rows - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - c1));
  const ty = Math.max(0, Math.min(1, fy - r1));

  const c0 = Math.max(0, c1 - 1);
  const c2 = Math.min(cols - 1, c1 + 1);
  const c3 = Math.min(cols - 1, c1 + 2);

  const rowVals = [0, 0, 0, 0];
  for (let k = -1; k <= 2; k++) {
    const r = Math.max(0, Math.min(rows - 1, r1 + k));
    const base = r * cols;
    rowVals[k + 1] = catmullClamped(
      src[base + c0],
      src[base + c1],
      src[base + c2],
      src[base + c3],
      tx,
    );
  }
  return catmullClamped(rowVals[0], rowVals[1], rowVals[2], rowVals[3], ty);
}

type Pt = [number, number];
type Segment = [Pt, Pt];

function edgeKey(pt: Pt): string {
  return `${Math.round(pt[0] * 1e4)},${Math.round(pt[1] * 1e4)}`;
}

/**
 * Stitches unordered marching-squares line segments into maximal continuous polylines / rings.
 */
function stitchSegments(segments: Segment[]): Pt[][] {
  if (segments.length === 0) return [];
  const adj = new Map<string, number[]>();
  const addAdj = (k: string, idx: number) => {
    const arr = adj.get(k);
    if (arr) arr.push(idx);
    else adj.set(k, [idx]);
  };

  for (let i = 0; i < segments.length; i++) {
    addAdj(edgeKey(segments[i][0]), i);
    addAdj(edgeKey(segments[i][1]), i);
  }

  const used = new Uint8Array(segments.length);
  const chains: Pt[][] = [];

  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const chain: Pt[] = [segments[i][0], segments[i][1]];

    // Extend forward from chain end
    while (true) {
      const tail = chain[chain.length - 1];
      const tailKey = edgeKey(tail);
      const candidates = adj.get(tailKey);
      let extended = false;
      if (candidates) {
        for (let k = 0; k < candidates.length; k++) {
          const idx = candidates[k];
          if (used[idx]) continue;
          used[idx] = 1;
          const [a, b] = segments[idx];
          if (edgeKey(a) === tailKey) chain.push(b);
          else chain.push(a);
          extended = true;
          break;
        }
      }
      if (!extended) break;
    }

    // Extend backward from chain start
    while (true) {
      const head = chain[0];
      const headKey = edgeKey(head);
      const candidates = adj.get(headKey);
      let extended = false;
      if (candidates) {
        for (let k = 0; k < candidates.length; k++) {
          const idx = candidates[k];
          if (used[idx]) continue;
          used[idx] = 1;
          const [a, b] = segments[idx];
          if (edgeKey(b) === headKey) chain.unshift(a);
          else chain.unshift(b);
          extended = true;
          break;
        }
      }
      if (!extended) break;
    }

    if (chain.length >= 3) {
      chains.push(chain);
    }
  }

  return chains;
}

/**
 * Single lightweight Laplacian corner polish keeping open endpoints anchored and closed rings seamless.
 */
function smoothPolyline(pts: Pt[]): Pt[] {
  const n = pts.length;
  if (n < 4) return pts;
  const closed = edgeKey(pts[0]) === edgeKey(pts[n - 1]);
  const out: Pt[] = new Array(n);

  if (closed) {
    const ringLen = n - 1;
    for (let i = 0; i < ringLen; i++) {
      const prev = pts[(i - 1 + ringLen) % ringLen];
      const cur = pts[i];
      const next = pts[(i + 1) % ringLen];
      out[i] = [
        cur[0] * 0.5 + (prev[0] + next[0]) * 0.25,
        cur[1] * 0.5 + (prev[1] + next[1]) * 0.25,
      ];
    }
    out[ringLen] = out[0];
    return out;
  }

  out[0] = pts[0];
  out[n - 1] = pts[n - 1];
  for (let i = 1; i < n - 1; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    out[i] = [cur[0] * 0.5 + (prev[0] + next[0]) * 0.25, cur[1] * 0.5 + (prev[1] + next[1]) * 0.25];
  }
  return out;
}

function interpEdge(
  x0: number,
  y0: number,
  v0: number,
  x1: number,
  y1: number,
  v1: number,
  level: number,
): Pt {
  const denom = v1 - v0;
  const t = Math.abs(denom) < 1e-6 ? 0.5 : Math.max(0.001, Math.min(0.999, (level - v0) / denom));
  return [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
}

function traceContourLevel(
  mesh: Float32Array,
  cols: number,
  rows: number,
  west: number,
  south: number,
  lonStep: number,
  latStep: number,
  level: number,
): Pt[][] {
  const segments: Segment[] = [];

  for (let r = 0; r < rows - 1; r++) {
    const y0 = south + r * latStep;
    const y1 = y0 + latStep;
    const row0 = r * cols;
    const row1 = row0 + cols;

    for (let c = 0; c < cols - 1; c++) {
      const v0 = mesh[row0 + c]; // bottom-left (x0, y0)
      const v1 = mesh[row0 + c + 1]; // bottom-right (x1, y0)
      const v2 = mesh[row1 + c + 1]; // top-right (x1, y1)
      const v3 = mesh[row1 + c]; // top-left (x0, y1)

      let mask = 0;
      if (v0 >= level) mask |= 1;
      if (v1 >= level) mask |= 2;
      if (v2 >= level) mask |= 4;
      if (v3 >= level) mask |= 8;
      if (mask === 0 || mask === 15) continue;

      const x0 = west + c * lonStep;
      const x1 = x0 + lonStep;

      // Edges: bottom (0: v0-v1), right (1: v1-v2), top (2: v3-v2), left (3: v0-v3)
      const eBottom = () => interpEdge(x0, y0, v0, x1, y0, v1, level);
      const eRight = () => interpEdge(x1, y0, v1, x1, y1, v2, level);
      const eTop = () => interpEdge(x0, y1, v3, x1, y1, v2, level);
      const eLeft = () => interpEdge(x0, y0, v0, x0, y1, v3, level);

      switch (mask) {
        case 1:
        case 14:
          segments.push([eLeft(), eBottom()]);
          break;
        case 2:
        case 13:
          segments.push([eBottom(), eRight()]);
          break;
        case 3:
        case 12:
          segments.push([eLeft(), eRight()]);
          break;
        case 4:
        case 11:
          segments.push([eTop(), eRight()]);
          break;
        case 5: {
          // Saddle: disambiguate using cell center average
          const avg = (v0 + v1 + v2 + v3) * 0.25;
          if (avg >= level) {
            segments.push([eLeft(), eTop()]);
            segments.push([eBottom(), eRight()]);
          } else {
            segments.push([eLeft(), eBottom()]);
            segments.push([eTop(), eRight()]);
          }
          break;
        }
        case 6:
        case 9:
          segments.push([eBottom(), eTop()]);
          break;
        case 7:
        case 8:
          segments.push([eLeft(), eTop()]);
          break;
        case 10: {
          const avg = (v0 + v1 + v2 + v3) * 0.25;
          if (avg >= level) {
            segments.push([eLeft(), eBottom()]);
            segments.push([eTop(), eRight()]);
          } else {
            segments.push([eLeft(), eTop()]);
            segments.push([eBottom(), eRight()]);
          }
          break;
        }
      }
    }
  }

  return stitchSegments(segments).map(smoothPolyline);
}

interface PressureCenterCandidate {
  kind: 'H' | 'L';
  lon: number;
  lat: number;
  hpa: number;
  prominence: number;
}

function scanExtremumRow(
  mesh: Float32Array,
  rowOff: number,
  c: number,
  dr: number,
  localRadius: number,
  val: number,
  flags: { isMax: boolean; isMin: boolean },
): void {
  for (let dc = -localRadius; dc <= localRadius; dc++) {
    if (dr === 0 && dc === 0) continue;
    const nv = mesh[rowOff + c + dc];
    if (nv > val) flags.isMax = false;
    if (nv < val) flags.isMin = false;
    // Break ties deterministically so flat plateaus don't spawn clusters
    if (nv === val && (dr < 0 || (dr === 0 && dc < 0))) {
      flags.isMax = false;
      flags.isMin = false;
    }
  }
}

function classifyLocalExtremum(
  mesh: Float32Array,
  cols: number,
  r: number,
  c: number,
  localRadius: number,
): 'max' | 'min' | null {
  const val = mesh[r * cols + c];
  const flags = { isMax: true, isMin: true };

  for (let dr = -localRadius; dr <= localRadius && (flags.isMax || flags.isMin); dr++) {
    scanExtremumRow(mesh, (r + dr) * cols, c, dr, localRadius, val, flags);
  }

  if (flags.isMax) return 'max';
  if (flags.isMin) return 'min';
  return null;
}

function measureBorderRingExtrema(
  mesh: Float32Array,
  cols: number,
  rows: number,
  r: number,
  c: number,
  radius: number,
  centerVal: number,
): { ringMin: number; ringMax: number } {
  let ringMin = centerVal;
  let ringMax = centerVal;
  const r0 = Math.max(0, r - radius);
  const r1 = Math.min(rows - 1, r + radius);
  const c0 = Math.max(0, c - radius);
  const c1 = Math.min(cols - 1, c + radius);

  for (let rr = r0; rr <= r1; rr++) {
    const isVertEdge = rr === r0 || rr === r1;
    const rowOff = rr * cols;
    for (let cc = c0; cc <= c1; cc++) {
      if (!isVertEdge && cc !== c0 && cc !== c1) continue;
      const rv = mesh[rowOff + cc];
      if (rv < ringMin) ringMin = rv;
      if (rv > ringMax) ringMax = rv;
    }
  }
  return { ringMin, ringMax };
}

function filterSeparatedCenters(
  candidates: PressureCenterCandidate[],
  kind: 'H' | 'L',
  minSepLon: number,
  minSepLat: number,
): PressureCenterCandidate[] {
  const list = candidates
    .filter((c) => c.kind === kind)
    .toSorted((a, b) => (kind === 'H' ? b.hpa - a.hpa : a.hpa - b.hpa));
  const kept: PressureCenterCandidate[] = [];
  for (const item of list) {
    const tooClose = kept.some(
      (k) => Math.abs(k.lon - item.lon) < minSepLon && Math.abs(k.lat - item.lat) < minSepLat,
    );
    if (!tooClose) kept.push(item);
    if (kept.length >= 4) break;
  }
  return kept;
}

function evaluateCenterCandidate(
  mesh: Float32Array,
  cols: number,
  rows: number,
  r: number,
  c: number,
  west: number,
  south: number,
  lonStep: number,
  latStep: number,
): PressureCenterCandidate | null {
  const extremum = classifyLocalExtremum(mesh, cols, r, c, 2);
  if (!extremum) return null;

  const val = mesh[r * cols + c];
  const { ringMin, ringMax } = measureBorderRingExtrema(mesh, cols, rows, r, c, 5, val);
  const isStrongHigh = extremum === 'max' && val >= 1014.5 && val - ringMin >= 1.6;
  const isStrongLow = extremum === 'min' && val <= 1011.5 && ringMax - val >= 1.6;
  if (!isStrongHigh && !isStrongLow) return null;

  return {
    kind: isStrongHigh ? 'H' : 'L',
    lon: west + c * lonStep,
    lat: south + r * latStep,
    hpa: val,
    prominence: isStrongHigh ? val - ringMin : ringMax - val,
  };
}

function detectPressureCenters(
  mesh: Float32Array,
  cols: number,
  rows: number,
  west: number,
  south: number,
  lonStep: number,
  latStep: number,
  spanLon: number,
  spanLat: number,
): PressureCenterCandidate[] {
  const candidates: PressureCenterCandidate[] = [];
  const margin = 3;

  for (let r = margin; r < rows - margin; r++) {
    for (let c = margin; c < cols - margin; c++) {
      const candidate = evaluateCenterCandidate(
        mesh,
        cols,
        rows,
        r,
        c,
        west,
        south,
        lonStep,
        latStep,
      );
      if (candidate) candidates.push(candidate);
    }
  }

  const minSepLon = Math.max(2.2, spanLon * 0.18);
  const minSepLat = Math.max(1.8, spanLat * 0.18);
  return [
    ...filterSeparatedCenters(candidates, 'L', minSepLon, minSepLat),
    ...filterSeparatedCenters(candidates, 'H', minSepLon, minSepLat),
  ];
}

export function createEmptyIsobarBundle(): IsobarGeoJsonBundle {
  return {
    contours: { type: 'FeatureCollection', features: [] },
    centers: { type: 'FeatureCollection', features: [] },
    stepHpa: 4,
    minHpa: 1013,
    maxHpa: 1013,
  };
}

const MIN_VALID_MSL_HPA = 850;
const MAX_VALID_MSL_HPA = 1100;
const MAX_CONTOUR_LEVELS = 80;

function isValidMslHpa(v: number): boolean {
  return Number.isFinite(v) && v >= MIN_VALID_MSL_HPA && v <= MAX_VALID_MSL_HPA;
}

export function generateIsobarsFromGrid(input: IsobarFieldInput): IsobarGeoJsonBundle {
  const empty = createEmptyIsobarBundle();
  if (!input || !input.pressureHpa) return empty;
  const { west, south, east, north, cols, rows, hours, pressureHpa, hourFloat } = input;

  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < 2 ||
    rows < 2 ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    !Number.isFinite(west) ||
    !Number.isFinite(east) ||
    !Number.isFinite(south) ||
    !Number.isFinite(north) ||
    east <= west ||
    north <= south
  ) {
    return empty;
  }

  const cellCount = cols * rows;
  const effectiveHours = Math.min(hours, Math.floor(pressureHpa.length / cellCount));
  if (effectiveHours < 1) return empty;

  const safeHourFloat = Number.isFinite(hourFloat) ? hourFloat : 0;
  const clampedH = Math.max(0, Math.min(effectiveHours - 1, safeHourFloat));
  const h0 = Math.floor(clampedH);
  const h1 = Math.min(effectiveHours - 1, h0 + 1);
  const th = clampedH - h0;

  // Build temporal slice and fill any isolated missing/out-of-range values with grid mean
  const slice = new Float32Array(cellCount);
  let validSum = 0;
  let validCount = 0;
  for (let i = 0; i < cellCount; i++) {
    const a = pressureHpa[h0 * cellCount + i];
    const b = pressureHpa[h1 * cellCount + i];
    const aOk = isValidMslHpa(a);
    const bOk = isValidMslHpa(b);
    const val = aOk && bOk ? a + (b - a) * th : aOk ? a : bOk ? b : Number.NaN;
    slice[i] = val;
    if (Number.isFinite(val)) {
      validSum += val;
      validCount++;
    }
  }
  if (validCount < cellCount * 0.5 || validCount === 0) return empty;
  const meanVal = validSum / validCount;
  for (let i = 0; i < cellCount; i++) {
    if (!Number.isFinite(slice[i])) slice[i] = meanVal;
  }

  // Bicubic upsample onto 41×41 smooth synoptic mesh
  const mesh = new Float32Array(SUB_COLS * SUB_ROWS);
  let minHpa = Infinity;
  let maxHpa = -Infinity;
  for (let r = 0; r < SUB_ROWS; r++) {
    const fy = (r / (SUB_ROWS - 1)) * (rows - 1);
    const rowOff = r * SUB_COLS;
    for (let c = 0; c < SUB_COLS; c++) {
      const fx = (c / (SUB_COLS - 1)) * (cols - 1);
      const val = sampleBicubic(slice, cols, rows, fx, fy);
      mesh[rowOff + c] = val;
      if (val < minHpa) minHpa = val;
      if (val > maxHpa) maxHpa = val;
    }
  }

  // Light 1-pass interior Gaussian smooth to polish any micro-kinks across cell boundaries
  const smooth = new Float32Array(mesh);
  for (let r = 1; r < SUB_ROWS - 1; r++) {
    const row = r * SUB_COLS;
    for (let c = 1; c < SUB_COLS - 1; c++) {
      smooth[row + c] =
        (mesh[row - SUB_COLS + c - 1] +
          2 * mesh[row - SUB_COLS + c] +
          mesh[row - SUB_COLS + c + 1] +
          2 * mesh[row + c - 1] +
          4 * mesh[row + c] +
          2 * mesh[row + c + 1] +
          mesh[row + SUB_COLS + c - 1] +
          2 * mesh[row + SUB_COLS + c] +
          mesh[row + SUB_COLS + c + 1]) /
        16;
    }
  }

  if (!Number.isFinite(minHpa) || !Number.isFinite(maxHpa)) return empty;
  const spanHpa = maxHpa - minHpa;
  const stepHpa = spanHpa < 10 ? 2 : 4;
  const startLevel = Math.ceil(minHpa / stepHpa) * stepHpa;
  const endLevel = Math.floor(maxHpa / stepHpa) * stepHpa;

  const spanLon = east - west;
  const spanLat = north - south;
  const lonStep = spanLon / (SUB_COLS - 1);
  const latStep = spanLat / (SUB_ROWS - 1);

  const contourFeatures: GeoJSON.Feature[] = [];
  let levelCount = 0;
  for (
    let level = startLevel;
    level <= endLevel && levelCount < MAX_CONTOUR_LEVELS;
    level += stepHpa, levelCount++
  ) {
    const polylines = traceContourLevel(
      smooth,
      SUB_COLS,
      SUB_ROWS,
      west,
      south,
      lonStep,
      latStep,
      level,
    );
    const isMajor = level % 8 === 0 || level === 1012;
    const regime = level <= 1004 ? 'low' : level >= 1020 ? 'high' : 'neutral';
    const labelMetric = `${Math.round(level)}`;
    const labelImperial = (level * HPA_TO_INHG).toFixed(2);

    for (const coords of polylines) {
      contourFeatures.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: coords,
        },
        properties: {
          hpa: level,
          isMajor: isMajor ? 1 : 0,
          regime,
          labelMetric,
          labelImperial,
        },
      });
    }
  }

  const detectedCenters = detectPressureCenters(
    smooth,
    SUB_COLS,
    SUB_ROWS,
    west,
    south,
    lonStep,
    latStep,
    spanLon,
    spanLat,
  );

  const centerFeatures: GeoJSON.Feature[] = detectedCenters.map((c) => {
    const rounded = Math.round(c.hpa);
    return {
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [c.lon, c.lat],
      },
      properties: {
        kind: c.kind,
        hpa: rounded,
        valueMetric: `${rounded} hPa`,
        valueImperial: `${(c.hpa * HPA_TO_INHG).toFixed(2)} inHg`,
      },
    };
  });

  return {
    contours: { type: 'FeatureCollection', features: contourFeatures },
    centers: { type: 'FeatureCollection', features: centerFeatures },
    stepHpa,
    minHpa,
    maxHpa,
  };
}
