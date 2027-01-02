import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import type { RadarStation } from '../types/radar';

/**
 * Curated North America fallback catalog of major US WSR-88D NEXRAD + FAA TDWR stations
 * so search, station selection, and map markers render instantaneously before the live
 * api.weather.gov/radar/stations GeoJSON finishes loading (which merges all ~205 US stations).
 */
type StationTuple = [
  id: string,
  name: string,
  state: string,
  lat: number,
  lon: number,
  elevationM: number,
  isTdwr?: 1,
];

const FALLBACK_STATION_TUPLES: readonly StationTuple[] = [
  ['KLOT', 'Chicago', 'IL', 41.6044, -88.0847, 202],
  ['TORD', 'Chicago O’Hare (TDWR)', 'IL', 41.7966, -87.8576, 200, 1],
  ['TMDW', 'Chicago Midway (TDWR)', 'IL', 41.6514, -87.7294, 185, 1],
  ['KOKX', 'New York City / Upton', 'NY', 40.8655, -72.8639, 26],
  ['TEWR', 'Newark / NYC (TDWR)', 'NJ', 40.5933, -74.2703, 14, 1],
  ['TJFK', 'JFK Airport (TDWR)', 'NY', 40.5886, -73.8803, 7, 1],
  ['KBOX', 'Boston / Norton', 'MA', 41.9558, -71.1369, 36],
  ['TBOS', 'Boston Logan (TDWR)', 'MA', 42.1581, -70.9339, 46, 1],
  ['KLWX', 'Washington DC / Sterling', 'VA', 38.9753, -77.4778, 83],
  ['KDIX', 'Philadelphia / Mt. Holly', 'NJ', 39.9469, -74.4108, 45],
  ['KFFC', 'Atlanta / Peachtree City', 'GA', 33.3636, -84.5658, 262],
  ['TATL', 'Atlanta Hartsfield (TDWR)', 'GA', 33.6461, -84.2622, 277, 1],
  ['KAMX', 'Miami', 'FL', 25.6111, -80.4128, 4],
  ['KTBW', 'Tampa Bay / Ruskin', 'FL', 27.7056, -82.4017, 12],
  ['KFWS', 'Dallas / Fort Worth', 'TX', 32.5731, -97.3031, 208],
  ['TDAL', 'Dallas Love Field (TDWR)', 'TX', 32.9258, -96.9683, 147, 1],
  ['KHGX', 'Houston / Galveston', 'TX', 29.4719, -95.0792, 5],
  ['KEWX', 'Austin / San Antonio', 'TX', 29.7039, -98.0286, 193],
  ['KTLX', 'Oklahoma City / Norman', 'OK', 35.3331, -97.2778, 370],
  ['KICT', 'Wichita', 'KS', 37.6544, -97.4428, 407],
  ['KEAX', 'Kansas City / Pleasant Hill', 'MO', 38.8103, -94.2644, 303],
  ['KLSX', 'St. Louis', 'MO', 38.6989, -90.6828, 185],
  ['KMPX', 'Minneapolis / Chanhassen', 'MN', 44.8489, -93.5653, 288],
  ['KDTX', 'Detroit / Pontiac', 'MI', 42.6997, -83.4717, 327],
  ['KCLE', 'Cleveland', 'OH', 41.4131, -81.8597, 233],
  ['KILN', 'Cincinnati / Wilmington', 'OH', 39.4203, -83.8217, 322],
  ['KIND', 'Indianapolis', 'IN', 39.7075, -86.2803, 241],
  ['KOHX', 'Nashville / Old Hickory', 'TN', 36.2472, -86.5625, 176],
  ['KBMX', 'Birmingham', 'AL', 33.1722, -86.7697, 197],
  ['KLIX', 'New Orleans / Slidell', 'LA', 30.3367, -89.8256, 7],
  ['KFTG', 'Denver / Front Range', 'CO', 39.7867, -104.5458, 1675],
  ['TDEN', 'Denver Intl (TDWR)', 'CO', 39.7272, -104.5264, 1717, 1],
  ['KMTX', 'Salt Lake City / Promontory', 'UT', 41.2628, -112.4478, 1969],
  ['KIWA', 'Phoenix / Mesa', 'AZ', 33.2892, -111.67, 412],
  ['KESX', 'Las Vegas / Nelson', 'NV', 35.7011, -114.8919, 1483],
  ['TLAS', 'Las Vegas (TDWR)', 'NV', 36.144, -115.007, 627, 1],
  ['KVTX', 'Los Angeles / Sulphur Mtn', 'CA', 34.4117, -119.1794, 831],
  ['KNKX', 'San Diego / Miramar', 'CA', 32.9189, -117.0419, 291],
  ['KMUX', 'San Francisco / Mt. Umunhum', 'CA', 37.1553, -121.8983, 1057],
  ['KDAX', 'Sacramento / Davis', 'CA', 38.5011, -121.6778, 9],
  ['KRTX', 'Portland', 'OR', 45.715, -122.9653, 479],
  ['KATX', 'Seattle / Langley Hill', 'WA', 48.1947, -122.4958, 151],
  ['KBUF', 'Buffalo', 'NY', 42.9489, -78.7369, 211],
  ['KMKX', 'Milwaukee / Sullivan', 'WI', 42.9678, -88.5506, 292],
  ['KRAX', 'Raleigh / Durham', 'NC', 35.6656, -78.4897, 106],
  ['KGSP', 'Greenville / Spartanburg', 'SC', 34.8833, -82.22, 287],
  ['PAHG', 'Anchorage / Kenai', 'AK', 60.7258, -151.3514, 74],
  ['PHMO', 'Molokai / Honolulu', 'HI', 21.1328, -157.18, 416],
  ['TJUA', 'San Juan', 'PR', 18.1156, -66.0781, 851],
];

export const FALLBACK_STATIONS: RadarStation[] = FALLBACK_STATION_TUPLES.map(
  ([id, name, state, lat, lon, elevationM, isTdwr]) => ({
    id,
    name,
    state,
    country: 'US',
    lat,
    lon,
    elevationM,
    stationType: isTdwr ? 'TDWR' : 'WSR-88D',
  }),
);

const CACHE_KEY = 'baric:nws-stations-v3';
const FALLBACK_STATE_BY_ID = new Map(FALLBACK_STATIONS.map((s) => [s.id, s.state]));

interface NwsStationFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    id?: string;
    name?: string;
    stationType?: string;
    elevation?: { value?: number | null };
    rda?: { properties?: { status?: string } };
  };
}

let stationsPromise: Promise<RadarStation[]> | null = null;
let stationsLoadedFromRemote = false;
let stationsRetryAfterMs = 0;
let activeRadarStations: RadarStation[] = FALLBACK_STATIONS;

function isValidRadarStation(item: unknown): item is RadarStation {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const s = item as Record<string, unknown>;
  return (
    typeof s.id === 'string' &&
    s.id.length > 0 &&
    typeof s.name === 'string' &&
    typeof s.state === 'string' &&
    (s.country === 'US' || s.country === 'CA') &&
    typeof s.lat === 'number' &&
    Number.isFinite(s.lat) &&
    Math.abs(s.lat) <= 90 &&
    typeof s.lon === 'number' &&
    Number.isFinite(s.lon) &&
    Math.abs(s.lon) <= 180 &&
    typeof s.elevationM === 'number' &&
    Number.isFinite(s.elevationM) &&
    (s.stationType === 'WSR-88D' || s.stationType === 'TDWR')
  );
}

function readCachedStations(): RadarStation[] | null {
  try {
    const cached = sessionStorage.getItem(CACHE_KEY);
    if (!cached) return null;
    const parsed = JSON.parse(cached) as unknown;
    if (!Array.isArray(parsed)) return null;
    const valid = parsed.filter(isValidRadarStation);
    return valid.length > 80 ? valid : null;
  } catch {
    return null;
  }
}

function classifyNwsStationType(id: string, rawType: string): 'TDWR' | 'WSR-88D' | null {
  if (id.length !== 4 || rawType.includes('PROFILER')) return null;
  if (rawType.includes('TDWR') || (id.startsWith('T') && id !== 'TJUA')) return 'TDWR';
  if (
    rawType.includes('WSR') ||
    id.startsWith('K') ||
    id.startsWith('P') ||
    id.startsWith('R') ||
    id === 'TJUA'
  ) {
    return 'WSR-88D';
  }
  return null;
}

function parseNwsStationFeature(f: NwsStationFeature, seen: Set<string>): RadarStation | null {
  if (!f || typeof f !== 'object') return null;
  const props = f.properties;
  const coords = f.geometry?.coordinates;
  if (!props?.id || !Array.isArray(coords) || coords.length < 2) return null;
  const [lon, lat] = coords;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return null;
  }
  const id = props.id.trim().toUpperCase();
  if (!id || seen.has(id)) return null;
  const stationType = classifyNwsStationType(id, (props.stationType ?? '').toUpperCase());
  if (!stationType) return null;

  seen.add(id);
  const rawName = typeof props.name === 'string' ? props.name : id;
  const parts = rawName.split(',');
  const elevRaw = props.elevation?.value;
  return {
    id,
    name: parts[0]?.trim() || id,
    state: parts[1]?.trim().slice(0, 2) || FALLBACK_STATE_BY_ID.get(id) || '',
    country: 'US',
    lon,
    lat,
    elevationM: typeof elevRaw === 'number' && Number.isFinite(elevRaw) ? Math.round(elevRaw) : 0,
    stationType,
    rdaStatus:
      typeof props.rda?.properties?.status === 'string' ? props.rda.properties.status : undefined,
  };
}

function persistCachedStations(stations: RadarStation[]): void {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(stations));
  } catch {
    // Ignore quota errors
  }
}

export async function loadRadarStations(): Promise<RadarStation[]> {
  if (stationsPromise) {
    if (stationsLoadedFromRemote || Date.now() < stationsRetryAfterMs) {
      return stationsPromise;
    }
    stationsPromise = null;
  }

  const task = (async (): Promise<RadarStation[]> => {
    const cached = readCachedStations();
    if (cached) {
      stationsLoadedFromRemote = true;
      activeRadarStations = cached;
      return cached;
    }

    try {
      const res = await fetchWithTimeout(
        'https://api.weather.gov/radar/stations',
        { headers: { Accept: 'application/geo+json' } },
        9_000,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await safeParseJson<{ features?: NwsStationFeature[] }>(res);
      const features = Array.isArray(json?.features) ? json.features : [];
      const seen = new Set<string>();
      const stations: RadarStation[] = [];
      for (const f of features) {
        const parsed = parseNwsStationFeature(f, seen);
        if (parsed) stations.push(parsed);
      }

      if (stations.length > 80) {
        stations.sort((a, b) => a.id.localeCompare(b.id));
        stationsLoadedFromRemote = true;
        activeRadarStations = stations;
        persistCachedStations(stations);
        return stations;
      }
    } catch {
      // Fall back cleanly with polite retry cooldown
    }
    stationsRetryAfterMs = Date.now() + 60_000;
    return FALLBACK_STATIONS;
  })();

  stationsPromise = task;
  return task;
}

export interface LocalSuperResMatch {
  station: RadarStation;
  distanceKm: number;
  kind: 'tdwr' | 'wsr88d';
  resolutionLabel: '150m' | '250m';
}

const TDWR_SUPER_RES_MAX_KM = 75;
const WSR_SUPER_RES_MAX_KM = 190;

/**
 * Selects the highest-resolution local US single-site radar covering `(lat, lon)`:
 * prefers 150 m FAA TDWR within 75 km, otherwise 250 m WSR-88D Super-Res within 190 km.
 */
export function findBestLocalSuperResStation(
  lat: number,
  lon: number,
  stations: RadarStation[] = activeRadarStations,
): LocalSuperResMatch | null {
  if (!stations.length || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  let bestTdwr: RadarStation | null = null;
  let bestTdwrKm = TDWR_SUPER_RES_MAX_KM;
  let bestWsr: RadarStation | null = null;
  let bestWsrKm = WSR_SUPER_RES_MAX_KM;

  for (const s of stations) {
    const d = haversineKm(lat, lon, s.lat, s.lon);
    if (s.stationType === 'TDWR') {
      if (d <= bestTdwrKm) {
        bestTdwrKm = d;
        bestTdwr = s;
      }
    } else if (d <= bestWsrKm) {
      bestWsrKm = d;
      bestWsr = s;
    }
  }

  if (bestTdwr) {
    return { station: bestTdwr, distanceKm: bestTdwrKm, kind: 'tdwr', resolutionLabel: '150m' };
  }
  if (bestWsr) {
    return { station: bestWsr, distanceKm: bestWsrKm, kind: 'wsr88d', resolutionLabel: '250m' };
  }
  return null;
}

export function findNearestStation(
  lat: number,
  lon: number,
  stations: RadarStation[],
  preferWsr88d = false,
): { station: RadarStation; distanceKm: number } | null {
  if (!stations.length || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  let best: RadarStation | null = null;
  let bestDist = Infinity;

  const list = preferWsr88d ? stations.filter((s) => s.stationType === 'WSR-88D') : stations;

  for (const s of list) {
    const d = haversineKm(lat, lon, s.lat, s.lon);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return best ? { station: best, distanceKm: bestDist } : null;
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return Infinity;
  }
  const R = 6371;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.max(
    0,
    Math.min(
      1,
      Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2,
    ),
  );
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
