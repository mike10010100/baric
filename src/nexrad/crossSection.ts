import type {
  CrossSectionBaseline,
  Level2MomentSlice,
  Level2Tilt,
  Level2Volume,
  MeasurePoint,
  RadarStation,
  SingleSiteProduct,
  StormMotionVector,
} from '../types/radar';
import { readSliceGate, resolveRawMoment } from './level2Parser';
import { applyStormRelativeVelocity, computeBeamHeightM, geoToPolar } from './polarMath';

const EARTH_RADIUS_M = 6371000;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const HALF_BEAM_TAN = Math.tan(0.52 * DEG2RAD); // ~1.0° WSR-88D half-power beamwidth

export interface CrossSectionSweep {
  elevationDeg: number;
  tilt: Level2Tilt;
  slice: Level2MomentSlice;
}

export interface CrossSectionResult {
  cols: number;
  rows: number;
  maxAltitudeKm: number;
  lengthKm: number;
  bearingDeg: number;
  moment: SingleSiteProduct;
  tiltCount: number;
  minElevDeg: number;
  maxElevDeg: number;
  /** Row-major [row * cols + col], row 0 = 0 km MSL, row (rows-1) = maxAltitudeKm; NaN = empty sky */
  values: Float32Array;
  /** Per-column lowest beam center height in km (Earth-curvature floor) */
  lowestBeamKm: Float32Array;
  /** Per-column geographic coordinate along A -> B */
  coords: MeasurePoint[];
  /** Per-sweep beam height curves [sweepIdx][col] in km for subtle beam overlay guides */
  beamCurves: Array<{ elevationDeg: number; heightsKm: Float32Array }>;
  /** Highest altitude (km) where reflectivity >= 18 dBZ (computed when REF is present in volume) */
  echoTopKm: number | null;
  /** Peak absolute / max moment value along the slice and its altitude */
  peakValue: number | null;
  peakAltKm: number | null;
  peakDistKm: number | null;
}

function angularDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function sampleRawGateAtPolar(
  tilt: Level2Tilt,
  slice: Level2MomentSlice,
  rangeM: number,
  azimuthDeg: number,
): number {
  if (slice.gateSizeM <= 0 || slice.gateCount <= 0) return Number.NaN;
  const gateIdx = Math.floor((rangeM - slice.firstGateM) / slice.gateSizeM);
  if (gateIdx < 0 || gateIdx >= slice.gateCount) return Number.NaN;

  const az = tilt.azimuths;
  const n = az.length;
  if (n === 0) return Number.NaN;

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (az[mid] < azimuthDeg) lo = mid + 1;
    else hi = mid;
  }
  const prev = (lo - 1 + n) % n;
  const bestRadial =
    angularDiffDeg(az[prev], azimuthDeg) < angularDiffDeg(az[lo], azimuthDeg) ? prev : lo;

  return readSliceGate(slice, bestRadial * slice.gateCount + gateIdx);
}

/**
 * Collects all unique elevation sweeps in a Level2Volume for the requested moment,
 * deduplicated by elevation angle (preferring high-Nyquist Doppler cuts for VEL/SRV/SW
 * and long-range surveillance cuts for REF/RHO/ZDR/PHI) and sorted ascending.
 */
export function collectSweepsForCrossSection(
  volume: Level2Volume,
  moment: SingleSiteProduct,
): CrossSectionSweep[] {
  const rawMoment = resolveRawMoment(moment);
  const groups: Level2Tilt[][] = [];

  for (const tilt of volume.tilts) {
    if (!tilt.moments[rawMoment]) continue;
    const grp = groups.find((g) => Math.abs(g[0].elevationDeg - tilt.elevationDeg) < 0.18);
    if (grp) grp.push(tilt);
    else groups.push([tilt]);
  }

  const out: CrossSectionSweep[] = [];
  for (const grp of groups) {
    const winner =
      rawMoment === 'VEL' || rawMoment === 'SW'
        ? grp.toSorted((a, b) => (b.nyquistMs ?? 0) - (a.nyquistMs ?? 0))[0]
        : grp.toSorted(
            (a, b) =>
              (b.moments[rawMoment]?.gateCount ?? 0) - (a.moments[rawMoment]?.gateCount ?? 0),
          )[0];
    const slice = winner.moments[rawMoment];
    if (slice) {
      out.push({ elevationDeg: winner.elevationDeg, tilt: winner, slice });
    }
  }

  out.sort((a, b) => a.elevationDeg - b.elevationDeg);
  return out;
}

function destinationPoint(
  latDeg: number,
  lonDeg: number,
  bearingDeg: number,
  distanceM: number,
): MeasurePoint {
  const phi1 = latDeg * DEG2RAD;
  const lam1 = lonDeg * DEG2RAD;
  const brng = bearingDeg * DEG2RAD;
  const d = distanceM / EARTH_RADIUS_M;

  const sinPhi1 = Math.sin(phi1);
  const cosPhi1 = Math.cos(phi1);
  const sinD = Math.sin(d);
  const cosD = Math.cos(d);

  const sinPhi2 = Math.max(-1, Math.min(1, sinPhi1 * cosD + cosPhi1 * sinD * Math.cos(brng)));
  const phi2 = Math.asin(sinPhi2);
  const lam2 = lam1 + Math.atan2(Math.sin(brng) * sinD * cosPhi1, cosD - sinPhi1 * Math.sin(phi2));
  return {
    lat: phi2 * RAD2DEG,
    lon: ((lam2 * RAD2DEG + 540) % 360) - 180,
  };
}

interface PeakTracker {
  value: number | null;
  score: number;
  altKm: number | null;
  distKm: number | null;
}

function hasValidCrossSectionCoords(
  station: RadarStation,
  baseline: CrossSectionBaseline,
): boolean {
  return (
    Number.isFinite(station.lat) &&
    Number.isFinite(station.lon) &&
    Number.isFinite(baseline.start.lat) &&
    Number.isFinite(baseline.start.lon) &&
    Number.isFinite(baseline.end.lat) &&
    Number.isFinite(baseline.end.lon)
  );
}

function applyMomentFilter(
  raw: number,
  moment: SingleSiteProduct,
  azimuthDeg: number,
  stormMotion: StormMotionVector,
): number {
  if (Number.isNaN(raw)) return raw;
  if (moment === 'REF' && raw < 3) return Number.NaN;
  if (moment === 'SRV') return applyStormRelativeVelocity(raw, azimuthDeg, stormMotion);
  return raw;
}

function updatePeakTracker(
  peak: PeakTracker,
  v: number,
  moment: SingleSiteProduct,
  hKm: number,
  distKm: number,
): void {
  if (Number.isNaN(v)) return;
  const score = moment === 'VEL' || moment === 'SRV' ? Math.abs(v) : v;
  if (score <= peak.score) return;
  peak.score = score;
  peak.value = v;
  peak.altKm = hKm;
  peak.distKm = distKm;
}

function sampleColumnSweeps(
  sweeps: ReturnType<typeof collectSweepsForCrossSection>,
  stationElevationM: number,
  moment: SingleSiteProduct,
  stormMotion: StormMotionVector,
  rangeM: number,
  azimuthDeg: number,
  x: number,
  distKm: number,
  colHeights: Float32Array,
  colVals: Float32Array,
  beamCurves: Array<{ elevationDeg: number; heightsKm: Float32Array }>,
  peak: PeakTracker,
): void {
  for (let k = 0; k < sweeps.length; k++) {
    const sw = sweeps[k];
    const hKm = computeBeamHeightM(rangeM, sw.elevationDeg, stationElevationM) / 1000;
    colHeights[k] = hKm;
    beamCurves[k].heightsKm[x] = hKm;

    const raw = sampleRawGateAtPolar(sw.tilt, sw.slice, rangeM, azimuthDeg);
    const v = applyMomentFilter(raw, moment, azimuthDeg, stormMotion);
    colVals[k] = v;
    updatePeakTracker(peak, v, moment, hKm, distKm);
  }
}

function findColumnEchoTopKm(
  refSweeps: ReturnType<typeof collectSweepsForCrossSection>,
  stationElevationM: number,
  rangeM: number,
  azimuthDeg: number,
): number | null {
  for (let k = refSweeps.length - 1; k >= 0; k--) {
    const rsw = refSweeps[k];
    const rv = sampleRawGateAtPolar(rsw.tilt, rsw.slice, rangeM, azimuthDeg);
    if (!Number.isNaN(rv) && rv >= 18) {
      return computeBeamHeightM(rangeM, rsw.elevationDeg, stationElevationM) / 1000;
    }
  }
  return null;
}

function blendBracketingBeams(
  altKm: number,
  h0: number,
  h1: number,
  v0: number,
  v1: number,
  halfBeamKm: number,
): number {
  const v0Valid = !Number.isNaN(v0);
  const v1Valid = !Number.isNaN(v1);
  if (!v0Valid && !v1Valid) return Number.NaN;

  const gapKm = Math.max(0.001, h1 - h0);
  if (v0Valid && v1Valid) {
    const w = Math.max(0, Math.min(1, (altKm - h0) / gapKm));
    return v0 + (v1 - v0) * w;
  }

  // Preserve sharp storm tops / overhang vaults instead of smearing across empty sky
  const edgeSnapKm = Math.min(gapKm * 0.48, halfBeamKm * 1.45);
  if (v0Valid && altKm - h0 <= edgeSnapKm) return v0;
  if (v1Valid && h1 - altKm <= edgeSnapKm) return v1;
  return Number.NaN;
}

function interpolateAltSample(
  altKm: number,
  colHeights: Float32Array,
  colVals: Float32Array,
  sCount: number,
  halfBeamKm: number,
): number {
  const lastIdx = sCount - 1;
  if (altKm < colHeights[0]) {
    return colHeights[0] - altKm <= halfBeamKm ? colVals[0] : Number.NaN;
  }
  if (altKm > colHeights[lastIdx]) {
    return altKm - colHeights[lastIdx] <= halfBeamKm ? colVals[lastIdx] : Number.NaN;
  }

  let k = 0;
  while (k + 1 < sCount && colHeights[k + 1] < altKm) k++;
  const kNext = Math.min(lastIdx, k + 1);
  return blendBracketingBeams(
    altKm,
    colHeights[k],
    colHeights[kNext],
    colVals[k],
    colVals[kNext],
    halfBeamKm,
  );
}

function fillVerticalColumn(
  values: Float32Array,
  x: number,
  safeCols: number,
  safeRows: number,
  safeMaxAltKm: number,
  colHeights: Float32Array,
  colVals: Float32Array,
  sCount: number,
  halfBeamKm: number,
): void {
  for (let y = 0; y < safeRows; y++) {
    const altKm = ((y + 0.5) / safeRows) * safeMaxAltKm;
    const sample = interpolateAltSample(altKm, colHeights, colVals, sCount, halfBeamKm);
    if (!Number.isNaN(sample)) values[y * safeCols + x] = sample;
  }
}

/**
 * Slices vertically through all decoded elevation tilts in a NEXRAD Level II volume along
 * baseline A -> B using the standard 4/3 Earth-radius beam refraction model.
 */
export function computeCrossSection(
  station: RadarStation,
  volume: Level2Volume,
  moment: SingleSiteProduct,
  baseline: CrossSectionBaseline,
  stormMotion: StormMotionVector,
  cols = 220,
  rows = 108,
  maxAltitudeKm = 18,
): CrossSectionResult | null {
  const safeCols = Number.isFinite(cols) ? Math.max(1, Math.floor(cols)) : 220;
  const safeRows = Number.isFinite(rows) ? Math.max(1, Math.floor(rows)) : 108;
  const safeMaxAltKm = Number.isFinite(maxAltitudeKm) && maxAltitudeKm > 0 ? maxAltitudeKm : 18;
  if (!hasValidCrossSectionCoords(station, baseline)) return null;

  const sweeps = collectSweepsForCrossSection(volume, moment);
  if (sweeps.length === 0) return null;

  const refSweeps = moment === 'REF' ? sweeps : collectSweepsForCrossSection(volume, 'REF');
  const { rangeM: lengthM, azimuthDeg: bearingDeg } = geoToPolar(
    baseline.start.lat,
    baseline.start.lon,
    baseline.end.lat,
    baseline.end.lon,
  );
  const lengthKm = Math.max(0.5, lengthM / 1000);

  const values = new Float32Array(safeCols * safeRows);
  values.fill(Number.NaN);
  const lowestBeamKm = new Float32Array(safeCols);
  const coords: MeasurePoint[] = new Array(safeCols);
  const beamCurves = sweeps.map((s) => ({
    elevationDeg: s.elevationDeg,
    heightsKm: new Float32Array(safeCols),
  }));

  const sCount = sweeps.length;
  const colHeights = new Float32Array(sCount);
  const colVals = new Float32Array(sCount);

  let echoTopKm: number | null = null;
  const peak: PeakTracker = { value: null, score: -Infinity, altKm: null, distKm: null };

  for (let x = 0; x < safeCols; x++) {
    const frac = safeCols > 1 ? x / (safeCols - 1) : 0;
    const pt = destinationPoint(baseline.start.lat, baseline.start.lon, bearingDeg, lengthM * frac);
    coords[x] = pt;

    const { rangeM, azimuthDeg } = geoToPolar(station.lat, station.lon, pt.lat, pt.lon);
    const halfBeamKm = Math.max(0.28, (rangeM / 1000) * HALF_BEAM_TAN);

    sampleColumnSweeps(
      sweeps,
      station.elevationM,
      moment,
      stormMotion,
      rangeM,
      azimuthDeg,
      x,
      frac * lengthKm,
      colHeights,
      colVals,
      beamCurves,
      peak,
    );
    lowestBeamKm[x] = colHeights[0];

    const colTopKm = findColumnEchoTopKm(refSweeps, station.elevationM, rangeM, azimuthDeg);
    if (colTopKm !== null && (echoTopKm === null || colTopKm > echoTopKm)) {
      echoTopKm = colTopKm;
    }

    fillVerticalColumn(
      values,
      x,
      safeCols,
      safeRows,
      safeMaxAltKm,
      colHeights,
      colVals,
      sCount,
      halfBeamKm,
    );
  }

  const peakValue = peak.value;
  const peakAltKm = peak.altKm;
  const peakDistKm = peak.distKm;

  return {
    cols: safeCols,
    rows: safeRows,
    maxAltitudeKm: safeMaxAltKm,
    lengthKm,
    bearingDeg,
    moment,
    tiltCount: sweeps.length,
    minElevDeg: sweeps[0].elevationDeg,
    maxElevDeg: sweeps[sweeps.length - 1].elevationDeg,
    values,
    lowestBeamKm,
    coords,
    beamCurves,
    echoTopKm,
    peakValue,
    peakAltKm,
    peakDistKm,
  };
}

/**
 * Scans the lowest reflectivity tilt in a loaded volume to locate the strongest storm core
 * (15..190 km from the dome, avoiding close-in ground clutter) and returns a 90 km baseline
 * centered cleanly through the core for instant one-click 3D vertical slicing.
 */
export function findStrongestStormBaseline(
  station: RadarStation,
  volume: Level2Volume,
): CrossSectionBaseline | null {
  if (!Number.isFinite(station.lat) || !Number.isFinite(station.lon)) return null;
  const refSweeps = collectSweepsForCrossSection(volume, 'REF');
  const baseSweep = refSweeps[0];
  if (!baseSweep) return null;

  const { tilt, slice } = baseSweep;
  if (
    slice.gateSizeM <= 0 ||
    slice.gateCount <= 0 ||
    tilt.radialCount <= 0 ||
    tilt.azimuths.length === 0
  ) {
    return null;
  }
  const minGate = Math.max(0, Math.floor((15_000 - slice.firstGateM) / slice.gateSizeM));
  const maxGate = Math.min(
    slice.gateCount - 1,
    Math.floor((190_000 - slice.firstGateM) / slice.gateSizeM),
  );
  if (maxGate <= minGate) return null;

  let bestDbz = 18;
  let bestRadial = -1;
  let bestGate = -1;
  const radialLimit = Math.min(tilt.radialCount, tilt.azimuths.length);

  // Stride by 2 radials & 3 gates for instant (<1 ms) core detection
  for (let r = 0; r < radialLimit; r += 2) {
    const rowOff = r * slice.gateCount;
    for (let g = minGate; g <= maxGate; g += 3) {
      const val = readSliceGate(slice, rowOff + g);
      if (!Number.isNaN(val) && val > bestDbz) {
        bestDbz = val;
        bestRadial = r;
        bestGate = g;
      }
    }
  }

  // Fallback to a 90 km radial slice northeast of the dome if the volume is clear-air
  const centerAz = bestRadial >= 0 ? tilt.azimuths[bestRadial] : 60;
  const centerRangeM = bestGate >= 0 ? slice.firstGateM + bestGate * slice.gateSizeM : 65_000;

  const centerPt = destinationPoint(station.lat, station.lon, centerAz, centerRangeM);
  // Orient slice along the radar radial through the core (classic meteorological RHI geometry!)
  const halfSpanM = 45_000;
  const start = destinationPoint(centerPt.lat, centerPt.lon, (centerAz + 180) % 360, halfSpanM);
  const end = destinationPoint(centerPt.lat, centerPt.lon, centerAz, halfSpanM);
  return { start, end };
}
