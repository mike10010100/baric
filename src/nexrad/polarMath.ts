import type { Level2MomentSlice, Level2Tilt, StormMotionVector } from '../types/radar';
import { readSliceGate } from './level2Parser';

const EARTH_RADIUS_M = 6371000;
const EFFECTIVE_EARTH_RADIUS_M = (4 / 3) * EARTH_RADIUS_M; // Standard 4/3 atmospheric refraction model
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const KT_TO_MS = 0.514444;

/**
 * Computes Storm-Relative Velocity (m/s) from raw Doppler radial velocity `velMs` at beam
 * azimuth `azimuthDeg` by subtracting the storm translation component along the radar beam:
 *   SRV = V_r - S * cos(azimuth - motionTo)
 * where `motionTo = (fromDeg + 180) % 360`.
 */
export function applyStormRelativeVelocity(
  velMs: number,
  azimuthDeg: number,
  stormMotion: StormMotionVector,
): number {
  if (
    !Number.isFinite(velMs) ||
    !Number.isFinite(azimuthDeg) ||
    !Number.isFinite(stormMotion.speedKt) ||
    !Number.isFinite(stormMotion.fromDeg)
  ) {
    return velMs;
  }
  const speedMs = stormMotion.speedKt * KT_TO_MS;
  const motionToRad = ((stormMotion.fromDeg + 180) % 360) * DEG2RAD;
  const azRad = azimuthDeg * DEG2RAD;
  return velMs - speedMs * Math.cos(azRad - motionToRad);
}

export interface PolarSample {
  rangeKm: number;
  azimuthDeg: number;
  beamHeightM: number;
  beamHeightFt: number;
  value: number | null;
}

/**
 * Computes great-circle distance (m) and forward azimuth (deg [0, 360)) from radar dome to target point.
 */
export function geoToPolar(
  siteLat: number,
  siteLon: number,
  targetLat: number,
  targetLon: number,
): { rangeM: number; azimuthDeg: number } {
  if (
    !Number.isFinite(siteLat) ||
    !Number.isFinite(siteLon) ||
    !Number.isFinite(targetLat) ||
    !Number.isFinite(targetLon)
  ) {
    return { rangeM: 0, azimuthDeg: 0 };
  }
  const phi1 = siteLat * DEG2RAD;
  const phi2 = targetLat * DEG2RAD;
  const dPhi = (targetLat - siteLat) * DEG2RAD;
  const dLambda = (targetLon - siteLon) * DEG2RAD;

  const sinDPhi = Math.sin(dPhi * 0.5);
  const sinDLambda = Math.sin(dLambda * 0.5);
  const a = Math.max(
    0,
    Math.min(1, sinDPhi * sinDPhi + Math.cos(phi1) * Math.cos(phi2) * sinDLambda * sinDLambda),
  );
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const rangeM = EARTH_RADIUS_M * c;

  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const azimuthDeg = (((Math.atan2(y, x) * RAD2DEG) % 360) + 360) % 360;

  return { rangeM, azimuthDeg };
}

/**
 * Standard 4/3 Earth-radius radar beam height calculation (meters above sea level / site).
 */
export function computeBeamHeightM(
  slantRangeM: number,
  elevationDeg: number,
  siteElevationM: number,
): number {
  const safeElevM = Number.isFinite(siteElevationM) ? siteElevationM : 0;
  if (!Number.isFinite(slantRangeM) || !Number.isFinite(elevationDeg) || slantRangeM <= 0) {
    return safeElevM;
  }
  const theta = elevationDeg * DEG2RAD;
  const re = EFFECTIVE_EARTH_RADIUS_M;
  const radicand = Math.max(
    0,
    slantRangeM * slantRangeM + re * re + 2 * slantRangeM * re * Math.sin(theta),
  );
  const h = Math.sqrt(radicand) - re + safeElevM;
  return Math.max(safeElevM, h);
}

/**
 * Binary-searches the nearest radial azimuth and samples the exact polar gate value at (targetLat, targetLon).
 */
/**
 * Finds the index of the radial in a sorted circular azimuth array (`[0, 360)`)
 * nearest to `azimuthDeg`, properly wrapping across 0°/360° in both directions.
 */
export function findNearestRadialIndex(az: Float32Array, azimuthDeg: number): number {
  const n = az.length;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (az[mid] < azimuthDeg) lo = mid + 1;
    else hi = mid;
  }

  // Compare lo against BOTH circular neighbors so azimuthDeg > az[n - 1] wraps to az[0]
  const prev = (lo - 1 + n) % n;
  const next = (lo + 1) % n;
  let bestRadial = lo;
  let bestDiff = angularDiffDeg(az[lo], azimuthDeg);
  const diffPrev = angularDiffDeg(az[prev], azimuthDeg);
  if (diffPrev < bestDiff) {
    bestRadial = prev;
    bestDiff = diffPrev;
  }
  const diffNext = angularDiffDeg(az[next], azimuthDeg);
  if (diffNext < bestDiff) {
    bestRadial = next;
  }
  return bestRadial;
}

export function samplePolarTilt(
  siteLat: number,
  siteLon: number,
  siteElevationM: number,
  tilt: Level2Tilt,
  slice: Level2MomentSlice,
  targetLat: number,
  targetLon: number,
): PolarSample | null {
  if (
    !Number.isFinite(siteLat) ||
    !Number.isFinite(siteLon) ||
    !Number.isFinite(targetLat) ||
    !Number.isFinite(targetLon) ||
    slice.gateSizeM <= 0 ||
    slice.gateCount <= 0
  ) {
    return null;
  }
  const { rangeM, azimuthDeg } = geoToPolar(siteLat, siteLon, targetLat, targetLon);
  const maxRangeM = slice.firstGateM + slice.gateCount * slice.gateSizeM;
  if (rangeM > maxRangeM) return null;

  const beamHeightM = computeBeamHeightM(rangeM, tilt.elevationDeg, siteElevationM);
  const beamHeightFt = beamHeightM * 3.28084;

  const gateIdx = Math.floor((rangeM - slice.firstGateM) / slice.gateSizeM);
  const az = tilt.azimuths;
  const n = az.length;
  if (gateIdx < 0 || gateIdx >= slice.gateCount || n === 0) {
    return {
      rangeKm: rangeM / 1000,
      azimuthDeg,
      beamHeightM,
      beamHeightFt,
      value: null,
    };
  }
  const bestRadial = findNearestRadialIndex(az, azimuthDeg);

  const rawVal = readSliceGate(slice, bestRadial * slice.gateCount + gateIdx);
  const value = Number.isNaN(rawVal) ? null : rawVal;

  return {
    rangeKm: rangeM / 1000,
    azimuthDeg,
    beamHeightM,
    beamHeightFt,
    value,
  };
}

function angularDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Generates a GeoJSON FeatureCollection of concentric range rings (50, 100, 150, 230 km)
 * around a selected radar dome for Pro mode situational awareness.
 */
export function buildRangeRingsGeoJson(
  siteLat: number,
  siteLon: number,
  radiiKm: number[] = [50, 100, 150, 230],
): GeoJSON.FeatureCollection {
  if (!Number.isFinite(siteLat) || !Number.isFinite(siteLon)) {
    return { type: 'FeatureCollection', features: [] };
  }
  const features: GeoJSON.Feature[] = [];
  const latRad = siteLat * DEG2RAD;
  const lonRad = siteLon * DEG2RAD;

  for (const rKm of radiiKm) {
    if (!Number.isFinite(rKm) || rKm <= 0) continue;
    const d = (rKm * 1000) / EARTH_RADIUS_M;
    const coords: [number, number][] = [];
    const steps = 96;
    for (let i = 0; i <= steps; i++) {
      const brng = (i / steps) * 2 * Math.PI;
      const sinLat2 = Math.max(
        -1,
        Math.min(
          1,
          Math.sin(latRad) * Math.cos(d) + Math.cos(latRad) * Math.sin(d) * Math.cos(brng),
        ),
      );
      const lat2 = Math.asin(sinLat2);
      const lon2 =
        lonRad +
        Math.atan2(
          Math.sin(brng) * Math.sin(d) * Math.cos(latRad),
          Math.cos(d) - Math.sin(latRad) * Math.sin(lat2),
        );
      coords.push([lon2 * RAD2DEG, lat2 * RAD2DEG]);
    }
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: { radiusKm: rKm, label: `${rKm} km` },
    });
  }

  return { type: 'FeatureCollection', features };
}
