import type {
  Level2MomentSlice,
  Level2Tilt,
  StormMotionVector,
} from '../types/radar';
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
  const phi1 = siteLat * DEG2RAD;
  const phi2 = targetLat * DEG2RAD;
  const dPhi = (targetLat - siteLat) * DEG2RAD;
  const dLambda = (targetLon - siteLon) * DEG2RAD;

  const sinDPhi = Math.sin(dPhi * 0.5);
  const sinDLambda = Math.sin(dLambda * 0.5);
  const a =
    sinDPhi * sinDPhi + Math.cos(phi1) * Math.cos(phi2) * sinDLambda * sinDLambda;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  const rangeM = EARTH_RADIUS_M * c;

  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const azimuthDeg = ((Math.atan2(y, x) * RAD2DEG) % 360 + 360) % 360;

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
  const theta = elevationDeg * DEG2RAD;
  const re = EFFECTIVE_EARTH_RADIUS_M;
  const h =
    Math.sqrt(
      slantRangeM * slantRangeM +
        re * re +
        2 * slantRangeM * re * Math.sin(theta),
    ) -
    re +
    siteElevationM;
  return Math.max(siteElevationM, h);
}

/**
 * Binary-searches the nearest radial azimuth and samples the exact polar gate value at (targetLat, targetLon).
 */
export function samplePolarTilt(
  siteLat: number,
  siteLon: number,
  siteElevationM: number,
  tilt: Level2Tilt,
  slice: Level2MomentSlice,
  targetLat: number,
  targetLon: number,
): PolarSample | null {
  const { rangeM, azimuthDeg } = geoToPolar(siteLat, siteLon, targetLat, targetLon);
  const maxRangeM = slice.firstGateM + slice.gateCount * slice.gateSizeM;
  if (rangeM > maxRangeM) return null;

  const beamHeightM = computeBeamHeightM(rangeM, tilt.elevationDeg, siteElevationM);
  const beamHeightFt = beamHeightM * 3.28084;

  const gateIdx = Math.floor((rangeM - slice.firstGateM) / slice.gateSizeM);
  if (gateIdx < 0 || gateIdx >= slice.gateCount) {
    return {
      rangeKm: rangeM / 1000,
      azimuthDeg,
      beamHeightM,
      beamHeightFt,
      value: null,
    };
  }

  // Binary search sorted azimuths
  const az = tilt.azimuths;
  const n = az.length;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (az[mid] < azimuthDeg) lo = mid + 1;
    else hi = mid;
  }

  // Compare lo vs prev radial with circular wraparound
  const prev = (lo - 1 + n) % n;
  const diffLo = angularDiffDeg(az[lo], azimuthDeg);
  const diffPrev = angularDiffDeg(az[prev], azimuthDeg);
  const bestRadial = diffPrev < diffLo ? prev : lo;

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
  const features: GeoJSON.Feature[] = [];
  const latRad = siteLat * DEG2RAD;
  const lonRad = siteLon * DEG2RAD;

  for (const rKm of radiiKm) {
    const d = (rKm * 1000) / EARTH_RADIUS_M;
    const coords: [number, number][] = [];
    const steps = 96;
    for (let i = 0; i <= steps; i++) {
      const brng = (i / steps) * 2 * Math.PI;
      const lat2 = Math.asin(
        Math.sin(latRad) * Math.cos(d) +
          Math.cos(latRad) * Math.sin(d) * Math.cos(brng),
      );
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
