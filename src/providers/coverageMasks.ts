import type { GeoBounds } from './registry';

export type CoverageMaskId =
  | 'na-ground'
  | 'alaska-ground'
  | 'hawaii-ground'
  | 'carib-ground'
  | 'jma-ground'
  | 'europe-ground'
  | 'australia-ground'
  | 'korea-ground';

/**
 * Flat `[lon, lat, ...]` Canada boundary clip polygon shared between ECCC GeoMet
 * tile clipping and coverage-source attribution so radar clipping and labels never drift.
 */
export const CANADA_CLIP_FLAT: readonly number[] = [
  -141.0, 70.0, -141.0, 60.0, -130.0, 54.6, -123.3, 48.35, -122.75, 49.0, -95.15, 49.0, -89.5, 48.0,
  -84.8, 46.5, -82.4, 43.0, -83.05, 41.9, -79.05, 42.85, -76.2, 44.2, -74.7, 45.0, -71.5, 45.0,
  -69.2, 47.4, -67.8, 47.1, -67.0, 44.9, -65.0, 43.0, -50.0, 43.0, -50.0, 70.0,
];

interface RawMaskDef {
  ring: readonly number[];
  featherKm: number;
}

export const COVERAGE_MASK_DEFS: Record<CoverageMaskId, RawMaskDef> = {
  'na-ground': {
    featherKm: 140,
    ring: [
      -50.5, 49.5, -50.8, 45.8, -57.5, 44.0, -61.5, 43.0, -65.5, 42.6, -68.0, 41.6, -70.2, 39.2,
      -72.4, 37.8, -73.8, 34.8, -75.8, 32.3, -78.2, 30.2, -77.8, 27.6, -77.8, 25.2, -81.2, 22.6,
      -84.5, 24.8, -86.2, 28.0, -89.8, 28.0, -94.6, 27.3, -95.6, 24.6, -98.8, 24.5, -102.0, 27.4,
      -106.5, 29.8, -114.2, 30.3, -118.4, 30.8, -121.6, 33.2, -124.6, 36.8, -127.0, 40.5, -127.4,
      47.0, -128.8, 50.5, -133.5, 54.5, -125.0, 58.8, -111.0, 59.2, -95.0, 56.2, -80.0, 53.5, -64.5,
      53.0, -53.5, 52.0,
    ],
  },
  'alaska-ground': {
    featherKm: 120,
    ring: [
      -168.5, 56.0, -158.0, 54.5, -146.0, 57.5, -133.0, 54.5, -130.0, 57.5, -139.0, 62.0, -141.0,
      67.5, -158.0, 67.5, -168.5, 64.5,
    ],
  },
  'hawaii-ground': {
    featherKm: 80,
    ring: [-161.5, 22.8, -158.0, 23.2, -153.8, 20.8, -153.8, 18.2, -157.5, 17.8, -161.5, 20.5],
  },
  'carib-ground': {
    featherKm: 80,
    ring: [-68.5, 19.4, -66.0, 20.5, -63.6, 19.4, -63.6, 16.8, -66.0, 15.8, -68.5, 16.8],
  },
  'jma-ground': {
    featherKm: 120,
    ring: [
      140.0, 46.8, 148.0, 44.5, 145.2, 37.0, 143.0, 31.2, 134.5, 29.5, 129.0, 24.5, 122.0, 22.8,
      122.0, 27.0, 127.0, 33.5, 130.0, 38.5, 136.5, 44.5,
    ],
  },
  'europe-ground': {
    featherKm: 120,
    ring: [
      -11.0, 36.0, -11.5, 44.0, -11.5, 55.5, -5.0, 61.5, 6.0, 66.0, 18.0, 71.2, 33.5, 70.5, 36.0,
      60.0, 35.0, 45.0, 29.0, 36.0, 15.0, 35.5, -5.5, 35.2,
    ],
  },
  'australia-ground': {
    featherKm: 120,
    ring: [
      112.5, -22.0, 122.0, -14.0, 136.0, -11.0, 146.0, -11.5, 155.5, -24.0, 155.0, -37.5, 149.5,
      -44.0, 142.0, -43.5, 132.0, -36.0, 113.5, -36.5,
    ],
  },
  'korea-ground': {
    featherKm: 80,
    ring: [124.8, 33.0, 130.4, 33.0, 130.4, 38.7, 124.8, 38.7],
  },
};

interface CachedMaskBounds {
  lonLatBox: GeoBounds;
  paddedLonLatBox: GeoBounds;
}

const boundsCache = new Map<CoverageMaskId, CachedMaskBounds>();

function computeMaskBounds(id: CoverageMaskId): CachedMaskBounds {
  const cached = boundsCache.get(id);
  if (cached) return cached;

  const { ring, featherKm } = COVERAGE_MASK_DEFS[id];
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const lon = ring[i];
    const lat = ring[i + 1];
    if (lon < west) west = lon;
    if (lon > east) east = lon;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  }

  const lonLatBox: GeoBounds = { west, south, east, north };
  const maxAbsLat = Math.max(Math.abs(north), Math.abs(south));
  const featherLatDeg = featherKm / 111;
  const featherLonDeg = featherKm / (111 * Math.max(0.2, Math.cos((maxAbsLat * Math.PI) / 180)));
  const paddedLonLatBox: GeoBounds = {
    west: west - featherLonDeg,
    east: east + featherLonDeg,
    south: Math.max(-85, south - featherLatDeg),
    north: Math.min(85, north + featherLatDeg),
  };

  const entry: CachedMaskBounds = { lonLatBox, paddedLonLatBox };
  boundsCache.set(id, entry);
  return entry;
}

export function pointInFlatRing(px: number, py: number, ring: ArrayLike<number>): boolean {
  let inside = false;
  const count = ring.length >> 1;
  let j = count - 1;
  for (let i = 0; i < count; i++) {
    const xi = ring[i * 2];
    const yi = ring[i * 2 + 1];
    const xj = ring[j * 2];
    const yj = ring[j * 2 + 1];
    const crosses = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
    j = i;
  }
  return inside;
}

function orient2d(px: number, py: number, qx: number, qy: number, rx: number, ry: number): number {
  return (qx - px) * (ry - py) - (qy - py) * (rx - px);
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

function rectEdgeIntersectsRing(geo: GeoBounds, ring: readonly number[]): boolean {
  const { west: w, south: s, east: e, north: n } = geo;
  const count = ring.length >> 1;
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count;
    const ax = ring[i * 2];
    const ay = ring[i * 2 + 1];
    const bx = ring[next * 2];
    const by = ring[next * 2 + 1];
    if (
      segmentsIntersect(ax, ay, bx, by, w, s, e, s) ||
      segmentsIntersect(ax, ay, bx, by, e, s, e, n) ||
      segmentsIntersect(ax, ay, bx, by, e, n, w, n) ||
      segmentsIntersect(ax, ay, bx, by, w, n, w, s)
    ) {
      return true;
    }
  }
  return false;
}

export function getCoverageMaskPaddedBounds(id: CoverageMaskId): GeoBounds {
  return computeMaskBounds(id).paddedLonLatBox;
}

export function pointInCanadaClip(lat: number, lon: number): boolean {
  return pointInFlatRing(lon, lat, CANADA_CLIP_FLAT);
}

export function pointInCoverageMask(lat: number, lon: number, id: CoverageMaskId): boolean {
  const b = computeMaskBounds(id).lonLatBox;
  if (lon < b.west || lon > b.east || lat < b.south || lat > b.north) return false;
  return pointInFlatRing(lon, lat, COVERAGE_MASK_DEFS[id].ring);
}

export function rectFullyInsideCoverageMask(geo: GeoBounds, id: CoverageMaskId): boolean {
  const b = computeMaskBounds(id).lonLatBox;
  if (geo.west < b.west || geo.east > b.east || geo.south < b.south || geo.north > b.north) {
    return false;
  }
  const { ring } = COVERAGE_MASK_DEFS[id];
  if (
    !pointInFlatRing(geo.west, geo.south, ring) ||
    !pointInFlatRing(geo.east, geo.south, ring) ||
    !pointInFlatRing(geo.east, geo.north, ring) ||
    !pointInFlatRing(geo.west, geo.north, ring)
  ) {
    return false;
  }
  return !rectEdgeIntersectsRing(geo, ring);
}

export function boundsIntersectsCoverageMask(geo: GeoBounds, id: CoverageMaskId): boolean {
  const b = computeMaskBounds(id).paddedLonLatBox;
  return geo.west < b.east && geo.east > b.west && geo.south < b.north && geo.north > b.south;
}
