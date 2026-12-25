import { formatWindCompass } from '../providers/wind';
import type { MeasurePoint, UnitsSystem } from '../types/radar';

const EARTH_RADIUS_KM = 6371.0088;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function haversineKm(a: MeasurePoint, b: MeasurePoint): number {
  const dLat = (b.lat - a.lat) * DEG2RAD;
  const dLon = (b.lon - a.lon) * DEG2RAD;
  const lat1 = a.lat * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Computes initial great-circle bearing from point A to point B in degrees [0, 360).
 */
export function bearingDeg(a: MeasurePoint, b: MeasurePoint): number {
  const lat1 = a.lat * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const dLon = (b.lon - a.lon) * DEG2RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * RAD2DEG) + 360) % 360;
}

/**
 * Generates smooth great-circle intermediate coordinates [lon, lat] for crisp geodesic rendering.
 */
export function buildGeodesicLine(a: MeasurePoint, b: MeasurePoint, steps = 28): [number, number][] {
  const lat1 = a.lat * DEG2RAD;
  const lon1 = a.lon * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const lon2 = b.lon * DEG2RAD;

  const d =
    2 *
    Math.asin(
      Math.min(
        1,
        Math.sqrt(
          Math.sin((lat2 - lat1) / 2) ** 2 +
            Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2,
        ),
      ),
    );
  if (d < 1e-6) {
    return [
      [a.lon, a.lat],
      [b.lon, b.lat],
    ];
  }

  const coords: [number, number][] = [];
  const sinD = Math.sin(d);
  for (let i = 0; i <= steps; i++) {
    const f = i / steps;
    const A = Math.sin((1 - f) * d) / sinD;
    const B = Math.sin(f * d) / sinD;
    const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
    const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
    const z = A * Math.sin(lat1) + B * Math.sin(lat2);
    const lat = Math.atan2(z, Math.hypot(x, y)) * RAD2DEG;
    const lon = Math.atan2(y, x) * RAD2DEG;
    coords.push([lon, lat]);
  }
  return coords;
}

export function formatMeasureDistance(km: number, units: UnitsSystem): string {
  if (units === 'imperial') {
    const mi = km * 0.621371;
    return mi >= 100 ? `${Math.round(mi)} mi` : `${mi.toFixed(1)} mi`;
  }
  return km >= 100 ? `${Math.round(km)} km` : `${km.toFixed(1)} km`;
}

export function formatMeasureBearing(deg: number): string {
  const padded = String(Math.round(deg) % 360).padStart(3, '0');
  return `${padded}° ${formatWindCompass(deg)}`;
}

export function formatStormEta(km: number, speedKmh: number): string {
  if (speedKmh <= 1 || km < 0.3) return 'Now';
  const totalMin = Math.max(1, Math.round((km / speedKmh) * 60));
  if (totalMin < 60) return `~${totalMin}m`;
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs >= 24) return `>${hrs}h`;
  return mins === 0 ? `~${hrs}h` : `~${hrs}h ${mins}m`;
}

/**
 * Compares a drawn A→B measurement bearing against storm travel direction (`toDeg`).
 * Returns minimal angular separation in [0, 180] and flags `isMovingAway` when the
 * storm motion vector opposes the A→B line by more than 110°.
 */
export function classifyMeasureSteeringAlignment(
  lineBearingDeg: number,
  stormToDeg: number,
): { angleDiffDeg: number; isMovingAway: boolean } {
  const diff = Math.abs((((stormToDeg - lineBearingDeg) % 360) + 540) % 360 - 180);
  return {
    angleDiffDeg: Math.round(diff),
    isMovingAway: diff > 110,
  };
}
