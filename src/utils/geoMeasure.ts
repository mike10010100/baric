import { formatWindCompass } from '../providers/wind';
import type { MeasurePoint, UnitsSystem } from '../types/radar';

const EARTH_RADIUS_KM = 6371.0088;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function isFinitePoint(p: MeasurePoint | null | undefined): p is MeasurePoint {
  return Boolean(p && Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

export function haversineKm(a: MeasurePoint, b: MeasurePoint): number {
  if (!isFinitePoint(a) || !isFinitePoint(b)) return 0;
  const dLat = (b.lat - a.lat) * DEG2RAD;
  const dLon = (b.lon - a.lon) * DEG2RAD;
  const lat1 = a.lat * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = Math.max(
    0,
    Math.min(1, sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon),
  );
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/**
 * Computes initial great-circle bearing from point A to point B in degrees [0, 360).
 */
export function bearingDeg(a: MeasurePoint, b: MeasurePoint): number {
  if (!isFinitePoint(a) || !isFinitePoint(b)) return 0;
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
  if (!isFinitePoint(a) || !isFinitePoint(b)) return [];
  const safeSteps = Number.isFinite(steps) ? Math.max(1, Math.min(256, Math.round(steps))) : 28;
  const lat1 = a.lat * DEG2RAD;
  const lon1 = a.lon * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const lon2 = b.lon * DEG2RAD;

  const h = Math.max(
    0,
    Math.min(
      1,
      Math.sin((lat2 - lat1) / 2) ** 2 +
        Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2,
    ),
  );
  const d = 2 * Math.asin(Math.sqrt(h));
  if (d < 1e-6) {
    return [
      [a.lon, a.lat],
      [b.lon, b.lat],
    ];
  }

  const coords: [number, number][] = [];
  const sinD = Math.sin(d);
  // Antipodal fallback (sin(pi) ~= 0): slerp through a deterministic orthogonal unit vector
  if (Math.abs(sinD) < 1e-6) {
    const x1 = Math.cos(lat1) * Math.cos(lon1);
    const y1 = Math.cos(lat1) * Math.sin(lon1);
    const z1 = Math.sin(lat1);
    // Pick reference vector least parallel to p1 and cross to get unit orthogonal axis
    const rx = Math.abs(z1) < 0.9 ? 0 : 1;
    const ry = 0;
    const rz = Math.abs(z1) < 0.9 ? 1 : 0;
    const ox = y1 * rz - z1 * ry;
    const oy = z1 * rx - x1 * rz;
    const oz = x1 * ry - y1 * rx;
    const oLen = Math.hypot(ox, oy, oz) || 1;
    const ux = ox / oLen;
    const uy = oy / oLen;
    const uz = oz / oLen;
    for (let i = 0; i <= safeSteps; i++) {
      const ang = (i / safeSteps) * Math.PI;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const x = c * x1 + s * ux;
      const y = c * y1 + s * uy;
      const z = c * z1 + s * uz;
      coords.push([Math.atan2(y, x) * RAD2DEG, Math.atan2(z, Math.hypot(x, y)) * RAD2DEG]);
    }
    return coords;
  }

  for (let i = 0; i <= safeSteps; i++) {
    const f = i / safeSteps;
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
  const safeKm = Number.isFinite(km) && km > 0 ? km : 0;
  if (units === 'imperial') {
    const mi = safeKm * 0.621371;
    return mi >= 100 ? `${Math.round(mi)} mi` : `${mi.toFixed(1)} mi`;
  }
  return safeKm >= 100 ? `${Math.round(safeKm)} km` : `${safeKm.toFixed(1)} km`;
}

export function formatMeasureBearing(deg: number): string {
  const norm = Number.isFinite(deg) ? ((deg % 360) + 360) % 360 : 0;
  const padded = String(Math.round(norm) % 360).padStart(3, '0');
  return `${padded}° ${formatWindCompass(norm)}`;
}

export function formatStormEta(km: number, speedKmh: number): string {
  if (!Number.isFinite(km) || !Number.isFinite(speedKmh) || speedKmh <= 1 || km < 0.3) {
    return 'Now';
  }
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
  if (!Number.isFinite(lineBearingDeg) || !Number.isFinite(stormToDeg)) {
    return { angleDiffDeg: 0, isMovingAway: false };
  }
  const diff = Math.abs((((stormToDeg - lineBearingDeg) % 360) + 540) % 360 - 180);
  return {
    angleDiffDeg: Math.round(diff),
    isMovingAway: diff > 110,
  };
}
