import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import type { RadarStation } from '../types/radar';

/**
 * Curated North America fallback catalog of major US WSR-88D NEXRAD + FAA TDWR stations
 * so search, station selection, and map markers render instantaneously before the live
 * api.weather.gov/radar/stations GeoJSON finishes loading (which merges all ~205 US stations).
 */
export const FALLBACK_STATIONS: RadarStation[] = [
  {
    id: 'KLOT',
    name: 'Chicago',
    state: 'IL',
    country: 'US',
    lat: 41.6044,
    lon: -88.0847,
    elevationM: 202,
    stationType: 'WSR-88D',
  },
  {
    id: 'TORD',
    name: 'Chicago O’Hare (TDWR)',
    state: 'IL',
    country: 'US',
    lat: 41.7966,
    lon: -87.8576,
    elevationM: 200,
    stationType: 'TDWR',
  },
  {
    id: 'TMDW',
    name: 'Chicago Midway (TDWR)',
    state: 'IL',
    country: 'US',
    lat: 41.6514,
    lon: -87.7294,
    elevationM: 185,
    stationType: 'TDWR',
  },
  {
    id: 'KOKX',
    name: 'New York City / Upton',
    state: 'NY',
    country: 'US',
    lat: 40.8655,
    lon: -72.8639,
    elevationM: 26,
    stationType: 'WSR-88D',
  },
  {
    id: 'TEWR',
    name: 'Newark / NYC (TDWR)',
    state: 'NJ',
    country: 'US',
    lat: 40.5933,
    lon: -74.2703,
    elevationM: 14,
    stationType: 'TDWR',
  },
  {
    id: 'TJFK',
    name: 'JFK Airport (TDWR)',
    state: 'NY',
    country: 'US',
    lat: 40.5886,
    lon: -73.8803,
    elevationM: 7,
    stationType: 'TDWR',
  },
  {
    id: 'KBOX',
    name: 'Boston / Norton',
    state: 'MA',
    country: 'US',
    lat: 41.9558,
    lon: -71.1369,
    elevationM: 36,
    stationType: 'WSR-88D',
  },
  {
    id: 'TBOS',
    name: 'Boston Logan (TDWR)',
    state: 'MA',
    country: 'US',
    lat: 42.1581,
    lon: -70.9339,
    elevationM: 46,
    stationType: 'TDWR',
  },
  {
    id: 'KLWX',
    name: 'Washington DC / Sterling',
    state: 'VA',
    country: 'US',
    lat: 38.9753,
    lon: -77.4778,
    elevationM: 83,
    stationType: 'WSR-88D',
  },
  {
    id: 'KDIX',
    name: 'Philadelphia / Mt. Holly',
    state: 'NJ',
    country: 'US',
    lat: 39.9469,
    lon: -74.4108,
    elevationM: 45,
    stationType: 'WSR-88D',
  },
  {
    id: 'KFFC',
    name: 'Atlanta / Peachtree City',
    state: 'GA',
    country: 'US',
    lat: 33.3636,
    lon: -84.5658,
    elevationM: 262,
    stationType: 'WSR-88D',
  },
  {
    id: 'TATL',
    name: 'Atlanta Hartsfield (TDWR)',
    state: 'GA',
    country: 'US',
    lat: 33.6461,
    lon: -84.2622,
    elevationM: 277,
    stationType: 'TDWR',
  },
  {
    id: 'KAMX',
    name: 'Miami',
    state: 'FL',
    country: 'US',
    lat: 25.6111,
    lon: -80.4128,
    elevationM: 4,
    stationType: 'WSR-88D',
  },
  {
    id: 'KTBW',
    name: 'Tampa Bay / Ruskin',
    state: 'FL',
    country: 'US',
    lat: 27.7056,
    lon: -82.4017,
    elevationM: 12,
    stationType: 'WSR-88D',
  },
  {
    id: 'KFWS',
    name: 'Dallas / Fort Worth',
    state: 'TX',
    country: 'US',
    lat: 32.5731,
    lon: -97.3031,
    elevationM: 208,
    stationType: 'WSR-88D',
  },
  {
    id: 'TDAL',
    name: 'Dallas Love Field (TDWR)',
    state: 'TX',
    country: 'US',
    lat: 32.9258,
    lon: -96.9683,
    elevationM: 147,
    stationType: 'TDWR',
  },
  {
    id: 'KHGX',
    name: 'Houston / Galveston',
    state: 'TX',
    country: 'US',
    lat: 29.4719,
    lon: -95.0792,
    elevationM: 5,
    stationType: 'WSR-88D',
  },
  {
    id: 'KEWX',
    name: 'Austin / San Antonio',
    state: 'TX',
    country: 'US',
    lat: 29.7039,
    lon: -98.0286,
    elevationM: 193,
    stationType: 'WSR-88D',
  },
  {
    id: 'KTLX',
    name: 'Oklahoma City / Norman',
    state: 'OK',
    country: 'US',
    lat: 35.3331,
    lon: -97.2778,
    elevationM: 370,
    stationType: 'WSR-88D',
  },
  {
    id: 'KICT',
    name: 'Wichita',
    state: 'KS',
    country: 'US',
    lat: 37.6544,
    lon: -97.4428,
    elevationM: 407,
    stationType: 'WSR-88D',
  },
  {
    id: 'KEAX',
    name: 'Kansas City / Pleasant Hill',
    state: 'MO',
    country: 'US',
    lat: 38.8103,
    lon: -94.2644,
    elevationM: 303,
    stationType: 'WSR-88D',
  },
  {
    id: 'KLSX',
    name: 'St. Louis',
    state: 'MO',
    country: 'US',
    lat: 38.6989,
    lon: -90.6828,
    elevationM: 185,
    stationType: 'WSR-88D',
  },
  {
    id: 'KMPX',
    name: 'Minneapolis / Chanhassen',
    state: 'MN',
    country: 'US',
    lat: 44.8489,
    lon: -93.5653,
    elevationM: 288,
    stationType: 'WSR-88D',
  },
  {
    id: 'KDTX',
    name: 'Detroit / Pontiac',
    state: 'MI',
    country: 'US',
    lat: 42.6997,
    lon: -83.4717,
    elevationM: 327,
    stationType: 'WSR-88D',
  },
  {
    id: 'KCLE',
    name: 'Cleveland',
    state: 'OH',
    country: 'US',
    lat: 41.4131,
    lon: -81.8597,
    elevationM: 233,
    stationType: 'WSR-88D',
  },
  {
    id: 'KILN',
    name: 'Cincinnati / Wilmington',
    state: 'OH',
    country: 'US',
    lat: 39.4203,
    lon: -83.8217,
    elevationM: 322,
    stationType: 'WSR-88D',
  },
  {
    id: 'KIND',
    name: 'Indianapolis',
    state: 'IN',
    country: 'US',
    lat: 39.7075,
    lon: -86.2803,
    elevationM: 241,
    stationType: 'WSR-88D',
  },
  {
    id: 'KOHX',
    name: 'Nashville / Old Hickory',
    state: 'TN',
    country: 'US',
    lat: 36.2472,
    lon: -86.5625,
    elevationM: 176,
    stationType: 'WSR-88D',
  },
  {
    id: 'KBMX',
    name: 'Birmingham',
    state: 'AL',
    country: 'US',
    lat: 33.1722,
    lon: -86.7697,
    elevationM: 197,
    stationType: 'WSR-88D',
  },
  {
    id: 'KLIX',
    name: 'New Orleans / Slidell',
    state: 'LA',
    country: 'US',
    lat: 30.3367,
    lon: -89.8256,
    elevationM: 7,
    stationType: 'WSR-88D',
  },
  {
    id: 'KFTG',
    name: 'Denver / Front Range',
    state: 'CO',
    country: 'US',
    lat: 39.7867,
    lon: -104.5458,
    elevationM: 1675,
    stationType: 'WSR-88D',
  },
  {
    id: 'TDEN',
    name: 'Denver Intl (TDWR)',
    state: 'CO',
    country: 'US',
    lat: 39.7272,
    lon: -104.5264,
    elevationM: 1717,
    stationType: 'TDWR',
  },
  {
    id: 'KMTX',
    name: 'Salt Lake City / Promontory',
    state: 'UT',
    country: 'US',
    lat: 41.2628,
    lon: -112.4478,
    elevationM: 1969,
    stationType: 'WSR-88D',
  },
  {
    id: 'KIWA',
    name: 'Phoenix / Mesa',
    state: 'AZ',
    country: 'US',
    lat: 33.2892,
    lon: -111.67,
    elevationM: 412,
    stationType: 'WSR-88D',
  },
  {
    id: 'KESX',
    name: 'Las Vegas / Nelson',
    state: 'NV',
    country: 'US',
    lat: 35.7011,
    lon: -114.8919,
    elevationM: 1483,
    stationType: 'WSR-88D',
  },
  {
    id: 'KVTX',
    name: 'Los Angeles / Sulphur Mtn',
    state: 'CA',
    country: 'US',
    lat: 34.4117,
    lon: -119.1794,
    elevationM: 831,
    stationType: 'WSR-88D',
  },
  {
    id: 'KNKX',
    name: 'San Diego / Miramar',
    state: 'CA',
    country: 'US',
    lat: 32.9189,
    lon: -117.0419,
    elevationM: 291,
    stationType: 'WSR-88D',
  },
  {
    id: 'KMUX',
    name: 'San Francisco / Mt. Umunhum',
    state: 'CA',
    country: 'US',
    lat: 37.1553,
    lon: -121.8983,
    elevationM: 1057,
    stationType: 'WSR-88D',
  },
  {
    id: 'KDAX',
    name: 'Sacramento / Davis',
    state: 'CA',
    country: 'US',
    lat: 38.5011,
    lon: -121.6778,
    elevationM: 9,
    stationType: 'WSR-88D',
  },
  {
    id: 'KRTX',
    name: 'Portland',
    state: 'OR',
    country: 'US',
    lat: 45.715,
    lon: -122.9653,
    elevationM: 479,
    stationType: 'WSR-88D',
  },
  {
    id: 'KATX',
    name: 'Seattle / Langley Hill',
    state: 'WA',
    country: 'US',
    lat: 48.1947,
    lon: -122.4958,
    elevationM: 151,
    stationType: 'WSR-88D',
  },
  {
    id: 'KBUF',
    name: 'Buffalo',
    state: 'NY',
    country: 'US',
    lat: 42.9489,
    lon: -78.7369,
    elevationM: 211,
    stationType: 'WSR-88D',
  },
  {
    id: 'KMKX',
    name: 'Milwaukee / Sullivan',
    state: 'WI',
    country: 'US',
    lat: 42.9678,
    lon: -88.5506,
    elevationM: 292,
    stationType: 'WSR-88D',
  },
  {
    id: 'KRAX',
    name: 'Raleigh / Durham',
    state: 'NC',
    country: 'US',
    lat: 35.6656,
    lon: -78.4897,
    elevationM: 106,
    stationType: 'WSR-88D',
  },
  {
    id: 'KGSP',
    name: 'Greenville / Spartanburg',
    state: 'SC',
    country: 'US',
    lat: 34.8833,
    lon: -82.22,
    elevationM: 287,
    stationType: 'WSR-88D',
  },
  {
    id: 'PAHG',
    name: 'Anchorage / Kenai',
    state: 'AK',
    country: 'US',
    lat: 60.7258,
    lon: -151.3514,
    elevationM: 74,
    stationType: 'WSR-88D',
  },
  {
    id: 'PHMO',
    name: 'Molokai / Honolulu',
    state: 'HI',
    country: 'US',
    lat: 21.1328,
    lon: -157.18,
    elevationM: 416,
    stationType: 'WSR-88D',
  },
  {
    id: 'TJUA',
    name: 'San Juan',
    state: 'PR',
    country: 'US',
    lat: 18.1156,
    lon: -66.0781,
    elevationM: 851,
    stationType: 'WSR-88D',
  },
];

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
