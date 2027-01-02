import type { AgencyDecoderKind } from '../data/palettes';
import { findBestLocalSuperResStation } from '../data/stations';
import type { CompositeMode, TimelineFrame } from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import {
  boundsIntersectsCoverageMask,
  pointInCanadaClip,
  pointInCoverageMask,
  rectFullyInsideCoverageMask,
  type CoverageMaskId,
} from './coverageMasks';

export interface GeoBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface UpstreamTileTask {
  id: string;
  agency: string;
  url: string;
  decoder: AgencyDecoderKind;
  isSnow?: boolean;
  /** True when the upstream PNG encodes precipitation type classification to fuse onto base reflectivity */
  isPrecipMask?: boolean;
  /** True when a single upstream PNG encodes BOTH continuous intensity AND precip class (e.g. HRRR REFP, RainViewer) */
  isMultiClass?: boolean;
  /** True for lower-resolution fallback layers (only paints pixels where higher-priority radar is empty) */
  isFallback?: boolean;
  /** True for local US super-resolution single-site radar (150 m TDWR / 250 m WSR-88D) fused with MRMS QC */
  isSuperRes?: boolean;
  /** Explicit multi-tier merge priority: 0 = primary agency, 1 = regional community radar fill, 2 = global satellite fallback */
  fillTier?: 0 | 1 | 2;
  /** Optional normalized [0..1] crop rect when overzooming a capped-maxzoom parent tile (e.g., RainViewer, JMA, or NOAA ERR) */
  sourceCrop?: { sx: number; sy: number; sw: number; sh: number };
  /** Soft-feathered ground-radar polygons masked out of fallback/regional tiles so inland radar stays crisp with smooth offshore handoff */
  excludeMasks?: CoverageMaskId[];
  passthrough?: boolean;
  clipToCanada?: boolean;
}

export interface RadarProviderInfo {
  id: string;
  name: string;
  agency: string;
  region: string;
  bounds: GeoBounds;
  resolution: string;
  status: 'live' | 'beta';
}

export const RADAR_PROVIDERS: RadarProviderInfo[] = [
  {
    id: 'noaa-opengeo-conus',
    name: 'US MRMS QC Reflectivity, Precip Type & 3D Echo Tops (2-min)',
    agency: 'NOAA / NWS OpenGeo',
    region: 'CONUS · AK · HI · PR',
    bounds: { west: -179.0, south: 15.0, east: -62.0, north: 72.0 },
    resolution: '1 km · 2 min (HTTP/2)',
    status: 'live',
  },
  {
    id: 'eccc-na-1km',
    name: 'Canada 1 km Radar & Dual-Pol Precip Type',
    agency: 'ECCC MSC GeoMet',
    region: 'Canada (Non-blocking Companion)',
    bounds: { west: -142.0, south: 41.6, east: -50.0, north: 67.2 },
    resolution: '1 km · 6 min',
    status: 'live',
  },
  {
    id: 'noaa-nexrad-l2',
    name: 'Single-Site NEXRAD Level II (WSR-88D)',
    agency: 'NOAA Open Data (AWS S3)',
    region: '155+ US Radar Domes',
    bounds: { west: -179.0, south: 15.0, east: -62.0, north: 72.0 },
    resolution: '250 m Super-Res Polar',
    status: 'live',
  },
  {
    id: 'faa-tdwr',
    name: 'Airport Terminal Doppler (TDWR)',
    agency: 'FAA / NOAA OpenGeo',
    region: '45 Major US Metros',
    bounds: { west: -130.0, south: 17.0, east: -64.0, north: 50.0 },
    resolution: 'High-Res C-Band',
    status: 'live',
  },
  {
    id: 'iem-nexrad',
    name: 'US NEXRAD N0Q Mosaic & Storm Tracks',
    agency: 'Iowa Environmental Mesonet',
    region: 'CONUS · Storm Cells, Hail & TVS',
    bounds: { west: -130.0, south: 21.0, east: -64.0, north: 52.0 },
    resolution: '1 km · 1–5 min',
    status: 'live',
  },
  {
    id: 'goes-glm-lightning',
    name: 'GOES-19/18 GLM + EUMETSAT MTG-LI Lightning',
    agency: 'NOAA GOES GLM · EUMETSAT MTG-LI',
    region: 'Americas · Atlantic · Europe · Africa · Middle East',
    bounds: { west: -178.0, south: -70.0, east: 70.0, north: 70.0 },
    resolution: '5-min Satellite Flash Density',
    status: 'live',
  },
  {
    id: 'global-sat-clouds',
    name: 'Global IR, Enhanced IR, GeoColor, Visible & Water Vapor',
    agency: 'UW-Madison SSEC RealEarth · NOAA GOES-19/18',
    region: 'Global 24/7 + GOES Americas',
    bounds: { west: -180.0, south: -75.0, east: 180.0, north: 75.0 },
    resolution: '5–15 min Global Composite',
    status: 'live',
  },
  {
    id: 'dwd-germany',
    name: 'Germany / Central Europe Radar (WN)',
    agency: 'Deutscher Wetterdienst (DWD)',
    region: 'Central Europe',
    bounds: { west: 3.5, south: 46.0, east: 17.5, north: 56.2 },
    resolution: '1 km · 5 min',
    status: 'live',
  },
  {
    id: 'knmi-netherlands',
    name: 'Netherlands / Benelux Radar (ADAGUC)',
    agency: 'KNMI Royal Netherlands Met. Institute',
    region: 'Benelux · North Sea',
    bounds: { west: 0.0, south: 49.0, east: 10.5, north: 55.8 },
    resolution: '1 km · 5 min',
    status: 'live',
  },
  {
    id: 'fmi-finland',
    name: 'Finland / Nordic Radar',
    agency: 'Finnish Meteorological Institute (FMI)',
    region: 'Northern Europe',
    bounds: { west: 17.0, south: 58.0, east: 34.0, north: 71.0 },
    resolution: '1 km · 5 min',
    status: 'live',
  },
  {
    id: 'rainviewer-global',
    name: 'Pan-European & Global Ground Radar Composite',
    agency: 'RainViewer Community Network',
    region: 'UK · France · Spain · Italy · Nordics · AU · Global',
    bounds: { west: -180.0, south: -60.0, east: 180.0, north: 75.0 },
    resolution: '1–2 km · 10 min (Rain & Snow)',
    status: 'live',
  },
  {
    id: 'jma-japan',
    name: 'Japan High-Res Precipitation Nowcast',
    agency: 'Japan Meteorological Agency (JMA)',
    region: 'Japan · East Asia',
    bounds: { west: 118.0, south: 20.0, east: 150.0, north: 48.0 },
    resolution: '250 m · 5 min',
    status: 'live',
  },
  {
    id: 'noaa-err-global',
    name: 'Global Animated Satellite Rain Rate (NOAA ERR)',
    agency: 'NOAA OSPO · UW-Madison SSEC RealEarth',
    region: 'Global 60°S–60°N Fallback',
    bounds: { west: -180.0, south: -60.0, east: 180.0, north: 60.0 },
    resolution: '4–8 km · 10 min Global',
    status: 'live',
  },
];

const ORIGIN_SHIFT = 20037508.342789244;

export function tileToMercatorBbox(
  z: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const safeZ = Number.isFinite(z) ? Math.max(0, Math.min(22, Math.floor(z))) : 0;
  const n = 2 ** safeZ;
  const tileSpan = (2 * ORIGIN_SHIFT) / n;
  const minX = -ORIGIN_SHIFT + x * tileSpan;
  const maxX = minX + tileSpan;
  const maxY = ORIGIN_SHIFT - y * tileSpan;
  const minY = maxY - tileSpan;
  return [minX, minY, maxX, maxY];
}

export function tileToGeoBounds(z: number, x: number, y: number): GeoBounds {
  const safeZ = Number.isFinite(z) ? Math.max(0, Math.min(22, Math.floor(z))) : 0;
  const n = 2 ** safeZ;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
  return { west, south, east, north };
}

function intersects(a: GeoBounds, b: GeoBounds): boolean {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}

function contains(outer: GeoBounds, inner: GeoBounds): boolean {
  return (
    inner.west >= outer.west &&
    inner.east <= outer.east &&
    inner.south >= outer.south &&
    inner.north <= outer.north
  );
}

function computeOverzoomTile(
  z: number,
  x: number,
  y: number,
  maxZ: number,
): {
  tz: number;
  tx: number;
  ty: number;
  sourceCrop?: { sx: number; sy: number; sw: number; sh: number };
} {
  if (z <= maxZ) return { tz: z, tx: x, ty: y };
  const dz = z - maxZ;
  const scale = 1 << dz;
  const tx = x >> dz;
  const ty = y >> dz;
  return {
    tz: maxZ,
    tx,
    ty,
    sourceCrop: {
      sx: (x - (tx << dz)) / scale,
      sy: (y - (ty << dz)) / scale,
      sw: 1 / scale,
      sh: 1 / scale,
    },
  };
}

function notifyManifestListeners(listeners: ReadonlySet<() => void>): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Isolate listener errors
    }
  }
}

async function fetchAndParseManifest<T>(
  url: string,
  parse: (json: unknown) => T | null,
): Promise<T | null> {
  try {
    const res = await fetchWithTimeout(url, { mode: 'cors' }, 5_000);
    if (!res.ok) return null;
    return parse(await safeParseJson(res));
  } catch {
    return null;
  }
}

function createManifestLoader<T>(url: string, parse: (json: unknown) => T | null) {
  let data: T | null = null;
  let fetchedAtMs = 0;
  let failedUntilMs = 0;
  let inflight: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  const load = (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && data !== null && now - fetchedAtMs < 180_000) return Promise.resolve();
    if (!force && now < failedUntilMs) return Promise.resolve();
    if (inflight) return inflight;
    inflight = fetchAndParseManifest(url, parse)
      .then((parsed) => {
        if (parsed === null) {
          failedUntilMs = Date.now() + 30_000;
          return;
        }
        data = parsed;
        fetchedAtMs = Date.now();
        failedUntilMs = 0;
        notifyManifestListeners(listeners);
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  return {
    getData: () => data,
    hasData: () => data !== null,
    canFetchNow: () => {
      const now = Date.now();
      return !(data !== null && now - fetchedAtMs < 180_000) && now >= failedUntilMs;
    },
    onReady: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    fetch: load,
  };
}

interface RainViewerFrameEntry {
  timeMs: number;
  path: string;
}

interface RainViewerManifest {
  host: string;
  past: RainViewerFrameEntry[];
}

function sanitizeRainViewerHost(raw: unknown): string {
  if (typeof raw !== 'string') return 'https://tilecache.rainviewer.com';
  try {
    const parsed = new URL(raw.trim());
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'rainviewer.com' || parsed.hostname.endsWith('.rainviewer.com'))
    ) {
      return parsed.origin;
    }
  } catch {
    // Fall back to canonical host on malformed URL
  }
  return 'https://tilecache.rainviewer.com';
}

function parseRainViewerManifest(json: unknown): RainViewerManifest | null {
  if (!json || typeof json !== 'object') return null;
  const payload = json as {
    host?: unknown;
    radar?: { past?: Array<{ time?: unknown; path?: unknown }> };
  };
  const rawPast = Array.isArray(payload.radar?.past) ? payload.radar.past : [];
  const past: RainViewerFrameEntry[] = [];
  for (const item of rawPast) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.time !== 'number' ||
      !Number.isFinite(item.time) ||
      typeof item.path !== 'string' ||
      !item.path.startsWith('/')
    ) {
      continue;
    }
    past.push({ timeMs: item.time * 1000, path: item.path });
  }
  if (past.length === 0) return null;
  past.sort((a, b) => a.timeMs - b.timeMs);
  return { host: sanitizeRainViewerHost(payload.host), past };
}

const rvManifestLoader = createManifestLoader(
  'https://api.rainviewer.com/public/weather-maps.json',
  parseRainViewerManifest,
);

export function hasRainViewerManifest(): boolean {
  return rvManifestLoader.hasData();
}

export function onRainViewerManifestReady(listener: () => void): () => void {
  return rvManifestLoader.onReady(listener);
}

/**
 * Lazily fetches RainViewer's free public ground-radar manifest (`weather-maps.json`, CORS: *, ~1.5 KB).
 * Only called when the user pans into Europe or other regions outside direct US/CA/Japan government feeds.
 */
export function fetchRainViewerFrames(force = false): Promise<void> {
  return rvManifestLoader.fetch(force);
}

function findNearestByMs<T extends { ms: number }>(
  list: readonly T[],
  timeIso: string,
  pickLatestWhenInvalid: boolean,
): T | null {
  if (list.length === 0) return null;
  const targetMs = timeIso ? Date.parse(timeIso.split('/')[0]) : NaN;
  const fallback = pickLatestWhenInvalid ? list[list.length - 1] : list[0];
  if (!Number.isFinite(targetMs)) return fallback;
  let best = fallback;
  let bestDiff = Math.abs(best.ms - targetMs);
  for (let i = 0; i < list.length; i++) {
    const diff = Math.abs(list[i].ms - targetMs);
    if (diff < bestDiff) {
      best = list[i];
      bestDiff = diff;
    }
  }
  return best;
}

function resolveRainViewerFrame(
  timeIso: string,
): { host: string; path: string; timeMs: number } | null {
  const manifest = rvManifestLoader.getData();
  if (!manifest || manifest.past.length === 0) return null;
  const entries = manifest.past.map((e) => ({ ms: e.timeMs, path: e.path }));
  const best = findNearestByMs(entries, timeIso, true);
  return best ? { host: manifest.host, path: best.path, timeMs: best.ms } : null;
}

interface NoaaErrTimeEntry {
  stamp: string;
  ms: number;
}

function parseRealEarthTimeStamp(raw: unknown): NoaaErrTimeEntry | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{4})(\d{2})(\d{2})\.(\d{2})(\d{2})(\d{2})$/.exec(raw);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (!Number.isFinite(ms)) return null;
  return { stamp: `${m[1]}${m[2]}${m[3]}/${m[4]}${m[5]}${m[6]}`, ms };
}

function parseNoaaErrTimes(json: unknown): NoaaErrTimeEntry[] | null {
  if (!json || typeof json !== 'object') return null;
  const rawList = (json as Record<string, unknown>)['NOAA-ERR'];
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  const parsed: NoaaErrTimeEntry[] = [];
  for (const raw of rawList.slice(-24)) {
    const entry = parseRealEarthTimeStamp(raw);
    if (entry) parsed.push(entry);
  }
  if (parsed.length === 0) return null;
  parsed.sort((a, b) => a.ms - b.ms);
  return parsed;
}

const noaaErrLoader = createManifestLoader(
  'https://realearth.ssec.wisc.edu/api/times?products=NOAA-ERR',
  parseNoaaErrTimes,
);

export function hasNoaaErrTimes(): boolean {
  return noaaErrLoader.hasData();
}

export function onNoaaErrTimesReady(listener: () => void): () => void {
  return noaaErrLoader.onReady(listener);
}

/**
 * Lazily fetches NOAA OSPO Enterprise Rain Rate (`NOAA-ERR`) 10-minute timestamp catalog
 * from UW-Madison SSEC RealEarth so offshore/global precipitation animates with the timeline.
 */
export function fetchNoaaErrTimes(force = false): Promise<void> {
  return noaaErrLoader.fetch(force);
}

function resolveNoaaErrStamp(timeIso: string): string | null {
  const list = noaaErrLoader.getData();
  if (!list || list.length === 0) return null;
  const best = findNearestByMs(list, timeIso, true);
  return best ? best.stamp : null;
}

interface JmaTimeEntry {
  basetime: string;
  validtime: string;
  ms: number;
}

function padTwo(n: number): string {
  return String(n).padStart(2, '0');
}

function formatJmaStamp(ms: number): string {
  const d = new Date(ms);
  return (
    `${d.getUTCFullYear()}${padTwo(d.getUTCMonth() + 1)}${padTwo(d.getUTCDate())}` +
    `${padTwo(d.getUTCHours())}${padTwo(d.getUTCMinutes())}${padTwo(d.getUTCSeconds())}`
  );
}

function parseJmaStamp(stamp: string): number {
  if (stamp.length !== 14) return NaN;
  const iso =
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T` +
    `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`;
  return Date.parse(iso);
}

function parseJmaTimes(json: unknown): JmaTimeEntry[] | null {
  if (!Array.isArray(json)) return null;
  const parsed: JmaTimeEntry[] = [];
  for (const item of json as Array<{ basetime?: string; validtime?: string }>) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.basetime !== 'string' ||
      typeof item.validtime !== 'string'
    ) {
      continue;
    }
    const ms = parseJmaStamp(item.validtime);
    if (!Number.isFinite(ms)) continue;
    parsed.push({ basetime: item.basetime, validtime: item.validtime, ms });
  }
  if (parsed.length === 0) return null;
  parsed.sort((a, b) => b.ms - a.ms);
  return parsed;
}

const jmaManifestLoader = createManifestLoader(
  'https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N1.json',
  parseJmaTimes,
);

/**
 * Fetches live Japan Meteorological Agency (JMA) 5-minute High-Resolution Precipitation Nowcast
 * manifest (`Access-Control-Allow-Origin: *`, 37 historical 5-min timestamps spanning 3 hours).
 */
export function fetchJmaTargetTimes(force = false): Promise<void> {
  return jmaManifestLoader.fetch(force);
}

function resolveJmaStamp(timeIso: string): { basetime: string; validtime: string } {
  const list = jmaManifestLoader.getData();
  if (list && list.length > 0) {
    const best = findNearestByMs(list, timeIso, false);
    if (best) return { basetime: best.basetime, validtime: best.validtime };
  }
  const targetMs = timeIso ? Date.parse(timeIso.split('/')[0]) : NaN;
  // Deterministic 5-min fallback before manifest resolves (5-min safety lag behind UTC clock)
  const stepMs = 5 * 60 * 1000;
  const fallbackMs = Number.isFinite(targetMs)
    ? Math.floor(targetMs / stepMs) * stepMs
    : Math.floor((Date.now() - 5 * 60 * 1000) / stepMs) * stepMs;
  const stamp = formatJmaStamp(fallbackMs);
  return { basetime: stamp, validtime: stamp };
}

function buildWmsUrl(
  base: string,
  layer: string,
  bbox: [number, number, number, number],
  extraParams: Record<string, string> = {},
  tileSize = 512,
): string {
  const params = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.3.0',
    REQUEST: 'GetMap',
    LAYERS: layer,
    STYLES: '',
    FORMAT: 'image/png',
    TRANSPARENT: 'true',
    WIDTH: String(tileSize),
    HEIGHT: String(tileSize),
    CRS: 'EPSG:3857',
    BBOX: bbox.map((v) => v.toFixed(2)).join(','),
    ...extraParams,
  });
  return `${base}?${params.toString()}`;
}

const BOUNDS = {
  ecccNA: { west: -170.32, south: 16.93, east: -50.0, north: 67.19 },
  canadaOnly: { west: -142.0, south: 41.6, east: -50.0, north: 67.19 },
  usConus: { west: -129.0, south: 21.5, east: -64.5, north: 51.5 },
  alaska: { west: -178.0, south: 51.0, east: -128.0, north: 72.0 },
  hawaii: { west: -162.5, south: 17.5, east: -153.5, north: 24.0 },
  carib: { west: -70.5, south: 15.0, east: -62.5, north: 21.5 },
  dwd: { west: 3.5, south: 46.0, east: 17.5, north: 56.2 },
  dwdCore: { west: 6.5, south: 47.6, east: 14.2, north: 54.4 },
  knmi: { west: 0.0, south: 49.0, east: 10.5, north: 55.8 },
  fmi: { west: 17.0, south: 58.0, east: 34.0, north: 71.0 },
  fmiCore: { west: 21.0, south: 60.2, east: 29.5, north: 68.0 },
  jma: { west: 118.0, south: 20.0, east: 150.0, north: 48.0 },
  globalCmorph: { west: -180.0, south: -60.0, east: 180.0, north: 60.0 },
};

const RAINVIEWER_COVERAGE_DOMAINS: GeoBounds[] = [
  // Mainland Europe, UK, Ireland, Iberia, Nordics, Balkans, Turkey, Western Russia
  { west: -11.5, south: 34.0, east: 50.0, north: 72.0 },
  // Iceland (separated from mid-Atlantic ocean so US East Coast views make 0 RainViewer calls)
  { west: -25.0, south: 62.5, east: -12.0, north: 67.5 },
  // Australia & New Zealand
  { west: 110.0, south: -48.0, east: 179.5, north: -8.0 },
  // East, South, Southeast Asia & Middle East (excluding JMA handled directly)
  { west: 32.0, south: -10.0, east: 148.0, north: 56.0 },
  // Latin America & Mexico (excluding US/CA/PR handled directly)
  { west: -118.0, south: -56.0, east: -34.0, north: 33.0 },
  // Africa
  { west: -18.0, south: -36.0, east: 52.0, north: 38.0 },
];

function tileCanHaveRainViewer(geo: GeoBounds): boolean {
  for (let i = 0; i < RAINVIEWER_COVERAGE_DOMAINS.length; i++) {
    if (intersects(geo, RAINVIEWER_COVERAGE_DOMAINS[i])) return true;
  }
  return false;
}

const DIRECT_NATIONAL_MASKS: readonly CoverageMaskId[] = [
  'na-ground',
  'alaska-ground',
  'hawaii-ground',
  'carib-ground',
];

const CRISP_GROUND_RADAR_MASKS: readonly CoverageMaskId[] = [
  ...DIRECT_NATIONAL_MASKS,
  'europe-ground',
  'australia-ground',
  'korea-ground',
];

function isFullyInsideAnyMask(geo: GeoBounds, masks: readonly CoverageMaskId[]): boolean {
  for (let i = 0; i < masks.length; i++) {
    if (rectFullyInsideCoverageMask(geo, masks[i])) return true;
  }
  return false;
}

function collectIntersectingMasks(
  geo: GeoBounds,
  masks: readonly CoverageMaskId[],
): CoverageMaskId[] {
  const out: CoverageMaskId[] = [];
  for (let i = 0; i < masks.length; i++) {
    if (boundsIntersectsCoverageMask(geo, masks[i])) out.push(masks[i]);
  }
  return out;
}

function isFullyInsideDirectNationalDomain(geo: GeoBounds, z: number): boolean {
  if (isFullyInsideAnyMask(geo, DIRECT_NATIONAL_MASKS)) return true;
  return z >= 4 && rectFullyInsideCoverageMask(geo, 'jma-ground');
}

function isFullyInsideCrispGroundDomain(geo: GeoBounds, z: number): boolean {
  if (isFullyInsideAnyMask(geo, CRISP_GROUND_RADAR_MASKS)) return true;
  return z >= 4 && rectFullyInsideCoverageMask(geo, 'jma-ground');
}

function isInsideDirectEuroCore(geo: GeoBounds): boolean {
  return contains(BOUNDS.dwdCore, geo) || contains(BOUNDS.fmiCore, geo);
}

/**
 * Builds a JMA High-Resolution Precipitation Nowcast task with even-zoom snapping.
 * JMA's public tile server only publishes even zooms (4, 6, 8, 10) and returns 334-byte
 * blank transparent PNGs on odd zooms (3, 5, 7, 9); snapping to the nearest even parent
 * zoom + sourceCrop eliminates zoom-vanishing over Japan and East Asia!
 */
function buildJmaTask(z: number, x: number, y: number, timeIso: string): UpstreamTileTask {
  void fetchJmaTargetTimes();
  const { basetime, validtime } = resolveJmaStamp(timeIso);
  const evenZ = Math.min(10, Math.max(4, z - (z % 2)));
  const oz = computeOverzoomTile(z, x, y, evenZ);
  return {
    id: `jma-hrpns-${validtime}`,
    agency: 'JMA',
    url: `https://www.jma.go.jp/bosai/jmatile/data/nowc/${basetime}/none/${validtime}/surf/hrpns/${oz.tz}/${oz.tx}/${oz.ty}.png`,
    decoder: 'jma-hrpns',
    sourceCrop: oz.sourceCrop,
  };
}

function isGlobalFallbackMode(mode: CompositeMode, z: number, maxZ: number, timeIso: string) {
  return (
    (mode === 'unified' || mode === 'europe-beta') &&
    z >= 0 &&
    z <= maxZ &&
    !timeIso.startsWith('hrrr:') &&
    !timeIso.startsWith('nowcast:')
  );
}

/**
 * Returns true when this tile will interleave RainViewer pan-European / global ground radar
 * and the cached RainViewer manifest is missing or stale (zero RainViewer requests when zoomed inside US/CA/JP!).
 */
export function needsRainViewerManifest(
  mode: CompositeMode,
  z: number,
  x: number,
  y: number,
  timeIso: string,
): boolean {
  if (!isGlobalFallbackMode(mode, z, 13, timeIso) || !rvManifestLoader.canFetchNow()) return false;
  const geo = tileToGeoBounds(z, x, y);
  if (isFullyInsideDirectNationalDomain(geo, z) || isInsideDirectEuroCore(geo)) return false;
  return tileCanHaveRainViewer(geo);
}

/**
 * Returns true when this tile will include animated `NOAA-ERR` satellite rain-rate fallback
 * and the timestamp catalog is missing or stale (zero requests inside crisp ground-radar interiors!).
 */
export function needsNoaaErrTimes(
  mode: CompositeMode,
  z: number,
  x: number,
  y: number,
  timeIso: string,
): boolean {
  if (!isGlobalFallbackMode(mode, z, 12, timeIso) || !noaaErrLoader.canFetchNow()) return false;
  const geo = tileToGeoBounds(z, x, y);
  if (!intersects(geo, BOUNDS.globalCmorph)) return false;
  return !isFullyInsideCrispGroundDomain(geo, z);
}

function appendRainViewerTask(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  z: number,
  x: number,
  y: number,
  timeIso: string,
  resPx: number,
  winterPrecip: boolean,
): boolean {
  if (z < 0 || z > 13 || isFullyInsideDirectNationalDomain(geo, z) || isInsideDirectEuroCore(geo)) {
    return false;
  }
  if (!tileCanHaveRainViewer(geo)) return false;
  const rvFrame = resolveRainViewerFrame(timeIso);
  if (!rvFrame) return false;

  const oz = computeOverzoomTile(z, x, y, 7);
  const rvSize = z > 7 || resPx >= 512 ? 512 : 256;
  const snowFlag = winterPrecip ? 1 : 0;
  const hasPrimary = tasks.length > 0;
  const excludedMasks = collectIntersectingMasks(geo, DIRECT_NATIONAL_MASKS);
  if (z >= 4 && boundsIntersectsCoverageMask(geo, 'jma-ground')) excludedMasks.push('jma-ground');

  tasks.push({
    id: `rainviewer-${rvFrame.timeMs}`,
    agency: 'RainViewer',
    url: `${rvFrame.host}${rvFrame.path}/${rvSize}/${oz.tz}/${oz.tx}/${oz.ty}/2/0_${snowFlag}.png`,
    decoder: 'rainviewer',
    isMultiClass: true,
    fillTier: hasPrimary ? 1 : 0,
    isFallback: hasPrimary,
    sourceCrop: oz.sourceCrop,
    excludeMasks: excludedMasks.length > 0 ? excludedMasks : undefined,
  });
  return true;
}

function appendRainViewerAndGlobalTasks(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  z: number,
  x: number,
  y: number,
  timeIso: string,
  resPx: number,
  winterPrecip: boolean,
): void {
  const addedRv = appendRainViewerTask(tasks, geo, z, x, y, timeIso, resPx, winterPrecip);

  // Tier 2: Global 10-minute animated satellite rain rate fallback (NOAA OSPO ERR via UW SSEC RealEarth).
  // Skipped only when a tile lies 100% inside a crisp ground-radar coverage polygon; coastal and
  // coarse tiles apply soft-feathered polygon exclusion masks so inland cities stay crisp while
  // offshore storms transition smoothly across the radar horizon with zero rectangular walls.
  if (z > 12 || !intersects(geo, BOUNDS.globalCmorph)) return;
  const fullyInCrispGround = isFullyInsideCrispGroundDomain(geo, z);
  const hasGroundRadar =
    tasks.length > 0 || addedRv || rectFullyInsideCoverageMask(geo, 'na-ground');
  if (fullyInCrispGround && hasGroundRadar) return;

  const excludedMasks = collectIntersectingMasks(geo, DIRECT_NATIONAL_MASKS);
  if (z >= 4 && boundsIntersectsCoverageMask(geo, 'jma-ground')) excludedMasks.push('jma-ground');
  if (addedRv) {
    for (const m of ['europe-ground', 'australia-ground', 'korea-ground'] as const) {
      if (boundsIntersectsCoverageMask(geo, m)) excludedMasks.push(m);
    }
  }

  const oz = computeOverzoomTile(z, x, y, 7);
  const stamp = resolveNoaaErrStamp(timeIso);
  const errUrl = stamp
    ? `https://realearth.ssec.wisc.edu/tiles/NOAA-ERR/${stamp}/${oz.tz}/${oz.tx}/${oz.ty}.png`
    : `https://realearth.ssec.wisc.edu/tiles/NOAA-ERR/${oz.tz}/${oz.tx}/${oz.ty}.png`;
  tasks.push({
    id: stamp ? `noaa-err-${stamp}` : 'noaa-err-global',
    agency: 'NOAA ERR',
    url: errUrl,
    decoder: 'noaa-err',
    fillTier: 2,
    isFallback: true,
    sourceCrop: oz.sourceCrop,
    excludeMasks: excludedMasks.length > 0 ? excludedMasks : undefined,
  });
}

export interface RadarCoverageSummary {
  agency: string;
  resolution: string;
  tier: 'ground' | 'regional' | 'satellite' | 'none';
}

function pointInBounds(lat: number, lon: number, b: GeoBounds): boolean {
  return lon >= b.west && lon <= b.east && lat >= b.south && lat <= b.north;
}

function isInUsNoaaCoverage(lat: number, lon: number): boolean {
  return (
    (pointInCoverageMask(lat, lon, 'na-ground') && !pointInCanadaClip(lat, lon)) ||
    pointInCoverageMask(lat, lon, 'alaska-ground') ||
    pointInCoverageMask(lat, lon, 'hawaii-ground') ||
    pointInCoverageMask(lat, lon, 'carib-ground')
  );
}

function isInCanadaCoverage(lat: number, lon: number): boolean {
  return pointInCoverageMask(lat, lon, 'na-ground') && pointInCanadaClip(lat, lon);
}

function isInUsNoaaBounds(lat: number, lon: number): boolean {
  return (
    pointInBounds(lat, lon, BOUNDS.usConus) ||
    pointInBounds(lat, lon, BOUNDS.alaska) ||
    pointInBounds(lat, lon, BOUNDS.hawaii) ||
    pointInBounds(lat, lon, BOUNDS.carib)
  );
}

const SINGLE_MODE_COVERAGE: Partial<
  Record<
    CompositeMode,
    {
      match: (lat: number, lon: number) => boolean;
      inside: RadarCoverageSummary;
      outsideAgency: string;
    }
  >
> = {
  'us-iem': {
    match: (lat, lon) => pointInBounds(lat, lon, BOUNDS.usConus),
    inside: { agency: 'IEM NEXRAD N0Q', resolution: '1 km US radar', tier: 'ground' },
    outsideAgency: 'Outside US NEXRAD',
  },
  'canada-eccc': {
    match: (lat, lon) => pointInBounds(lat, lon, BOUNDS.canadaOnly),
    inside: { agency: 'ECCC GeoMet', resolution: '1 km ground radar', tier: 'ground' },
    outsideAgency: 'Outside ECCC coverage',
  },
  'na-eccc': {
    match: (lat, lon) => pointInBounds(lat, lon, BOUNDS.ecccNA),
    inside: { agency: 'ECCC GeoMet', resolution: '1 km ground radar', tier: 'ground' },
    outsideAgency: 'Outside ECCC coverage',
  },
  'japan-jma': {
    match: (lat, lon) => pointInBounds(lat, lon, BOUNDS.jma),
    inside: { agency: 'JMA Japan', resolution: '250 m nowcast radar', tier: 'ground' },
    outsideAgency: 'Outside JMA coverage',
  },
  'us-noaa': {
    match: isInUsNoaaBounds,
    inside: { agency: 'NOAA MRMS', resolution: '1 km US ground radar', tier: 'ground' },
    outsideAgency: 'Outside NOAA coverage',
  },
  'us-ptype': {
    match: isInUsNoaaBounds,
    inside: { agency: 'NOAA MRMS', resolution: '1 km US ground radar', tier: 'ground' },
    outsideAgency: 'Outside NOAA coverage',
  },
};

const REGIONAL_COVERAGE_RULES: Array<{
  unifiedOnly?: boolean;
  match: (lat: number, lon: number) => boolean;
  summary: RadarCoverageSummary;
}> = [
  {
    unifiedOnly: true,
    match: isInUsNoaaCoverage,
    summary: { agency: 'NOAA MRMS', resolution: '1 km ground radar', tier: 'ground' },
  },
  {
    unifiedOnly: true,
    match: isInCanadaCoverage,
    summary: { agency: 'ECCC GeoMet', resolution: '1 km ground radar', tier: 'ground' },
  },
  {
    match: (lat, lon) => pointInBounds(lat, lon, BOUNDS.knmi),
    summary: { agency: 'KNMI Benelux', resolution: '1 km ground radar', tier: 'ground' },
  },
  {
    match: (lat, lon) => pointInBounds(lat, lon, BOUNDS.dwd),
    summary: { agency: 'DWD Germany', resolution: '1 km ground radar', tier: 'ground' },
  },
  {
    match: (lat, lon) => pointInBounds(lat, lon, BOUNDS.fmi),
    summary: { agency: 'FMI Finland', resolution: '1 km ground radar', tier: 'ground' },
  },
  {
    unifiedOnly: true,
    match: (lat, lon) => pointInCoverageMask(lat, lon, 'jma-ground'),
    summary: { agency: 'JMA Japan', resolution: '250 m nowcast radar', tier: 'ground' },
  },
  {
    match: (lat, lon) =>
      pointInCoverageMask(lat, lon, 'europe-ground') ||
      pointInCoverageMask(lat, lon, 'australia-ground') ||
      pointInCoverageMask(lat, lon, 'korea-ground'),
    summary: { agency: 'RainViewer', resolution: '1–2 km ground radar', tier: 'regional' },
  },
];

/**
 * Identifies the primary precipitation data source and resolution covering `(lat, lon)`
 * in the active composite mode so users always know where their radar/satellite pixels come from.
 */
export function describeRadarCoverageAt(
  lat: number,
  lon: number,
  mode: CompositeMode = 'unified',
): RadarCoverageSummary {
  const singleRule = SINGLE_MODE_COVERAGE[mode];
  if (singleRule) {
    return singleRule.match(lat, lon)
      ? singleRule.inside
      : { agency: singleRule.outsideAgency, resolution: 'Switch to Global mode', tier: 'none' };
  }

  for (const rule of REGIONAL_COVERAGE_RULES) {
    if (rule.unifiedOnly && mode !== 'unified') continue;
    if (rule.match(lat, lon)) return rule.summary;
  }

  if (pointInBounds(lat, lon, BOUNDS.globalCmorph)) {
    const hasRv = RAINVIEWER_COVERAGE_DOMAINS.some((b) => pointInBounds(lat, lon, b));
    return hasRv
      ? { agency: 'RainViewer + NOAA ERR', resolution: 'Radar + 10 min sat', tier: 'satellite' }
      : { agency: 'NOAA ERR', resolution: '10 min global sat', tier: 'satellite' };
  }
  return { agency: 'No radar coverage', resolution: 'Polar gap (> 60° lat)', tier: 'none' };
}

/**
 * Resolves which public agency upstream tile(s) cover a given Web Mercator tile (z, x, y).
 *
 * Notice the progressive speed architecture in `unified` mode:
 * - Primary layer (`unified`) routes US CONUS, Alaska, Hawaii, Caribbean -> ultra-fast HTTP/2
 *   NOAA OpenGeo (~200-450ms, 60 historical 2-min frames!), plus Europe DWD + FMI.
 * - Companion layer (`canada-eccc`) runs non-blockingly in parallel for Canada clipped to the
 *   northern side of the US-Canada border so ECCC GeoMet's slower WMS never stalls US paint or loops.
 */
// Exact measured IEM HRRR 4326 GeoTIFF bounds (`refd_0060.wld`: -126.0..50.0, 3050x1340 @ 0.02°)
export const HRRR_BOUNDS: GeoBounds = { west: -126.0, south: 23.2, east: -65.0, north: 50.0 };

export function tileIntersectsHrrr(z: number, x: number, y: number): boolean {
  return intersects(tileToGeoBounds(z, x, y), HRRR_BOUNDS);
}

/** True when a tile lies strictly inside the unfeathered CONUS HRRR interior. */
export function tileFullyInsideHrrrCore(z: number, x: number, y: number): boolean {
  const geo = tileToGeoBounds(z, x, y);
  return (
    geo.west >= HRRR_BOUNDS.west + 1.85 &&
    geo.east <= HRRR_BOUNDS.east - 1.85 &&
    geo.south >= HRRR_BOUNDS.south + 1.85 &&
    geo.north <= HRRR_BOUNDS.north - 1.85
  );
}

function resolveHrrrTasks(
  geo: GeoBounds,
  z: number,
  x: number,
  y: number,
  timeIso: string,
  winterPrecip: boolean,
): UpstreamTileTask[] {
  const fCode = timeIso.slice(5);
  if (!intersects(geo, HRRR_BOUNDS)) return [];
  if (winterPrecip) {
    return [
      {
        id: `hrrr-refp-${fCode}`,
        agency: 'NOAA HRRR',
        url: `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/hrrr::REFP-${fCode}-0/${z}/${x}/${y}.png`,
        decoder: 'hrrr-refp',
        isMultiClass: true,
      },
    ];
  }
  return [
    {
      id: `hrrr-${fCode}`,
      agency: 'NOAA HRRR',
      url: `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/hrrr::REFD-${fCode}-0/${z}/${x}/${y}.png`,
      decoder: 'opengeo-bref',
    },
  ];
}

function appendNoaaRadarTasks(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  bbox: [number, number, number, number],
  timeParams: Record<string, string>,
  regionalTimeParams: Record<string, string>,
  resPx: number,
  fuseWinterMask: boolean,
): void {
  const maskResPx = Math.min(resPx, 256);
  if (intersects(geo, BOUNDS.usConus)) {
    tasks.push({
      id: 'noaa-conus',
      agency: 'NOAA',
      url: buildWmsUrl(
        'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows',
        'conus_bref_qcd',
        bbox,
        timeParams,
        resPx,
      ),
      decoder: 'opengeo-bref',
    });
    if (fuseWinterMask) {
      tasks.push({
        id: 'noaa-conus-ptype-mask',
        agency: 'NOAA',
        url: buildWmsUrl(
          'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_pcpn_typ/ows',
          'conus_pcpn_typ',
          bbox,
          regionalTimeParams,
          maskResPx,
        ),
        decoder: 'noaa-ptype-mask',
        isPrecipMask: true,
      });
    }
  }
  if (intersects(geo, BOUNDS.alaska)) {
    tasks.push({
      id: 'noaa-ak',
      agency: 'NOAA',
      url: buildWmsUrl(
        'https://opengeo.ncep.noaa.gov/geoserver/alaska/alaska_bref_qcd/ows',
        'alaska_bref_qcd',
        bbox,
        regionalTimeParams,
        resPx,
      ),
      decoder: 'opengeo-bref',
    });
    if (fuseWinterMask) {
      tasks.push({
        id: 'noaa-ak-ptype-mask',
        agency: 'NOAA',
        url: buildWmsUrl(
          'https://opengeo.ncep.noaa.gov/geoserver/alaska/alaska_pcpn_typ/ows',
          'alaska_pcpn_typ',
          bbox,
          regionalTimeParams,
          maskResPx,
        ),
        decoder: 'noaa-ptype-mask',
        isPrecipMask: true,
      });
    }
  }
  if (intersects(geo, BOUNDS.hawaii)) {
    tasks.push({
      id: 'noaa-hi',
      agency: 'NOAA',
      url: buildWmsUrl(
        'https://opengeo.ncep.noaa.gov/geoserver/hawaii/hawaii_bref_qcd/ows',
        'hawaii_bref_qcd',
        bbox,
        regionalTimeParams,
        resPx,
      ),
      decoder: 'opengeo-bref',
    });
  }
  if (intersects(geo, BOUNDS.carib)) {
    tasks.push({
      id: 'noaa-pr',
      agency: 'NOAA',
      url: buildWmsUrl(
        'https://opengeo.ncep.noaa.gov/geoserver/carib/carib_bref_qcd/ows',
        'carib_bref_qcd',
        bbox,
        regionalTimeParams,
        resPx,
      ),
      decoder: 'opengeo-bref',
    });
  }
}

function appendLocalSuperResTask(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  bbox: [number, number, number, number],
  regionalTimeParams: Record<string, string>,
  z: number,
  resPx: number,
  autoHiRes: boolean,
): void {
  if (!autoHiRes || (z < 9 && !(z === 8 && resPx >= 512))) return;
  const inUsBounds =
    intersects(geo, BOUNDS.usConus) ||
    intersects(geo, BOUNDS.alaska) ||
    intersects(geo, BOUNDS.hawaii) ||
    intersects(geo, BOUNDS.carib);
  if (!inUsBounds) return;

  const midLat = (geo.south + geo.north) / 2;
  const midLon = (geo.west + geo.east) / 2;
  const match = findBestLocalSuperResStation(midLat, midLon);
  if (!match) return;

  const code = match.station.id.toLowerCase();
  const layer = match.kind === 'tdwr' ? `${code}_bref1` : `${code}_sr_bref`;
  tasks.push({
    id: `noaa-superres-${code}`,
    agency: 'NOAA',
    url: buildWmsUrl(
      `https://opengeo.ncep.noaa.gov/geoserver/${code}/${layer}/ows`,
      layer,
      bbox,
      regionalTimeParams,
      resPx,
    ),
    decoder: 'opengeo-bref',
    isSuperRes: true,
    fillTier: 0,
  });
}

function appendEuropeanRadarTasks(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  bbox: [number, number, number, number],
  resPx: number,
): void {
  if (intersects(geo, BOUNDS.dwd)) {
    tasks.push({
      id: 'dwd-wn',
      agency: 'DWD',
      url: buildWmsUrl('https://maps.dwd.de/geoserver/dwd/wms', 'dwd:WN-Produkt', bbox, {}, resPx),
      decoder: 'europe',
    });
  }
  if (intersects(geo, BOUNDS.knmi)) {
    tasks.push({
      id: 'knmi-radar',
      agency: 'KNMI',
      url: buildWmsUrl(
        'https://geoservices.knmi.nl/wms',
        'RAD_NL25_PCP_CM',
        bbox,
        { DATASET: 'RADAR', STYLES: 'precip-rainbow' },
        Math.min(resPx, 384),
      ),
      decoder: 'europe',
    });
  }
  if (intersects(geo, BOUNDS.fmi)) {
    tasks.push({
      id: 'fmi-radar',
      agency: 'FMI',
      url: buildWmsUrl(
        'https://openwms.fmi.fi/geoserver/Radar/wms',
        'Radar:suomi_rr_eureffin',
        bbox,
        {},
        resPx,
      ),
      decoder: 'europe',
    });
  }
}

function appendCanadaCompanionTasks(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  bbox: [number, number, number, number],
  timeIso: string,
  resPx: number,
  winterPrecip: boolean,
): void {
  if (!intersects(geo, BOUNDS.canadaOnly)) return;
  const snappedTime = timeIso ? snapIsoToStepMinutes(timeIso, 6) : '';
  const rainParams: Record<string, string> = { STYLES: 'Radar-Rain_14colors' };
  if (snappedTime) rainParams.TIME = snappedTime;
  tasks.push({
    id: 'eccc-canada',
    agency: 'ECCC',
    url: buildWmsUrl(
      'https://geo.weather.gc.ca/geomet',
      'RADAR_1KM_RRAI',
      bbox,
      rainParams,
      Math.min(resPx, 384),
    ),
    decoder: 'eccc-rain',
    clipToCanada: true,
  });
  if (!winterPrecip) return;
  const ptypeParams: Record<string, string> = { STYLES: 'SfcPrecipType_Dis' };
  if (snappedTime) ptypeParams.TIME = snappedTime;
  tasks.push({
    id: 'eccc-canada-sfcptype',
    agency: 'ECCC',
    url: buildWmsUrl(
      'https://geo.weather.gc.ca/geomet',
      'Radar_1km_SfcPrecipType',
      bbox,
      ptypeParams,
      Math.min(resPx, 384),
    ),
    decoder: 'eccc-sfcptype-mask',
    isPrecipMask: true,
    clipToCanada: true,
  });
}

function appendUsPtypeTasks(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  bbox: [number, number, number, number],
  timeIso: string,
  resPx: number,
): void {
  const ptypeTimeParams: Record<string, string> = timeIso
    ? { TIME: buildIsoWindow(timeIso, 150 * 1000) }
    : {};
  if (intersects(geo, BOUNDS.usConus)) {
    tasks.push({
      id: 'noaa-ptype',
      agency: 'NOAA',
      url: buildWmsUrl(
        'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_pcpn_typ/ows',
        'conus_pcpn_typ',
        bbox,
        ptypeTimeParams,
        resPx,
      ),
      decoder: 'opengeo-bref',
      passthrough: true,
    });
  }
  if (intersects(geo, BOUNDS.alaska)) {
    tasks.push({
      id: 'noaa-ak-ptype',
      agency: 'NOAA',
      url: buildWmsUrl(
        'https://opengeo.ncep.noaa.gov/geoserver/alaska/alaska_pcpn_typ/ows',
        'alaska_pcpn_typ',
        bbox,
        ptypeTimeParams,
        resPx,
      ),
      decoder: 'opengeo-bref',
      passthrough: true,
    });
  }
}

function appendNaEcccTasks(
  tasks: UpstreamTileTask[],
  geo: GeoBounds,
  bbox: [number, number, number, number],
  timeIso: string,
  resPx: number,
): void {
  if (!intersects(geo, BOUNDS.ecccNA)) return;
  const rainParams: Record<string, string> = { STYLES: 'Radar-Rain_14colors' };
  if (timeIso) rainParams.TIME = snapIsoToStepMinutes(timeIso, 6);
  tasks.push({
    id: 'eccc-rain',
    agency: 'ECCC',
    url: buildWmsUrl(
      'https://geo.weather.gc.ca/geomet',
      'RADAR_1KM_RRAI',
      bbox,
      rainParams,
      Math.min(resPx, 384),
    ),
    decoder: 'eccc-rain',
  });
}

function appendUnifiedOrUsNoaaTasks(
  tasks: UpstreamTileTask[],
  mode: 'unified' | 'us-noaa',
  geo: GeoBounds,
  bbox: [number, number, number, number],
  z: number,
  x: number,
  y: number,
  timeIso: string,
  resPx: number,
  winterPrecip: boolean,
  autoHiRes: boolean,
): void {
  const timeParams: Record<string, string> = timeIso ? { TIME: timeIso } : {};
  const regionalTimeParams: Record<string, string> = timeIso
    ? { TIME: buildIsoWindow(timeIso, 150 * 1000) }
    : {};
  appendNoaaRadarTasks(
    tasks,
    geo,
    bbox,
    timeParams,
    regionalTimeParams,
    resPx,
    mode === 'unified' && winterPrecip,
  );
  appendLocalSuperResTask(tasks, geo, bbox, regionalTimeParams, z, resPx, autoHiRes);
  if (mode !== 'unified') return;
  appendEuropeanRadarTasks(tasks, geo, bbox, resPx);
  if (z >= 4 && intersects(geo, BOUNDS.jma)) {
    tasks.push(buildJmaTask(z, x, y, timeIso));
  }
  appendRainViewerAndGlobalTasks(tasks, geo, z, x, y, timeIso, resPx, winterPrecip);
}

export function resolveUpstreamTasks(
  mode: CompositeMode,
  z: number,
  x: number,
  y: number,
  timeIso: string,
  iemOffset: string,
  resPx = 512,
  winterPrecip = true,
  autoHiRes = true,
): UpstreamTileTask[] {
  const geo = tileToGeoBounds(z, x, y);
  if (timeIso.startsWith('hrrr:')) {
    return resolveHrrrTasks(geo, z, x, y, timeIso, winterPrecip);
  }

  const bbox = tileToMercatorBbox(z, x, y);
  const tasks: UpstreamTileTask[] = [];

  switch (mode) {
    case 'unified':
    case 'us-noaa':
      appendUnifiedOrUsNoaaTasks(
        tasks,
        mode,
        geo,
        bbox,
        z,
        x,
        y,
        timeIso,
        resPx,
        winterPrecip,
        autoHiRes,
      );
      return tasks;
    case 'canada-eccc':
      appendCanadaCompanionTasks(tasks, geo, bbox, timeIso, resPx, winterPrecip);
      return tasks;
    case 'na-eccc':
      appendNaEcccTasks(tasks, geo, bbox, timeIso, resPx);
      return tasks;
    case 'us-ptype':
      appendUsPtypeTasks(tasks, geo, bbox, timeIso, resPx);
      return tasks;
    case 'us-iem':
      if (intersects(geo, BOUNDS.usConus)) {
        const layer = `nexrad-n0q-900913${iemOffset}`;
        tasks.push({
          id: 'iem-n0q',
          agency: 'IEM',
          url: `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/${layer}/${z}/${x}/${y}.png`,
          decoder: 'nws-bref',
        });
      }
      return tasks;
    case 'europe-beta':
      appendEuropeanRadarTasks(tasks, geo, bbox, resPx);
      appendRainViewerAndGlobalTasks(tasks, geo, z, x, y, timeIso, resPx, winterPrecip);
      return tasks;
    case 'japan-jma':
      if (z >= 4 && intersects(geo, BOUNDS.jma)) {
        tasks.push(buildJmaTask(z, x, y, timeIso));
      }
      return tasks;
    default:
      return tasks;
  }
}

function buildIsoWindow(iso: string, halfWindowMs: number): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const start = new Date(ms - halfWindowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const end = new Date(ms + halfWindowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `${start}/${end}`;
}

function snapIsoToStepMinutes(iso: string, stepMins: number): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const stepMs = stepMins * 60 * 1000;
  const snapped = Math.floor(ms / stepMs) * stepMs;
  return new Date(snapped).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Synchronously builds optimistic 6-minute North America timeline frames so the live
 * radar layer starts fetching at t=0ms with zero blocking waterfall.
 */
export function buildInitialTimeline(frameCount = 10): TimelineFrame[] {
  const stepMs = 6 * 60 * 1000;
  const now = Date.now() - 4 * 60 * 1000;
  const latestMs = Math.floor(now / stepMs) * stepMs;
  return buildFramesFromLatest(latestMs, stepMs, frameCount);
}

function buildFramesFromLatest(
  latestMs: number,
  stepMs: number,
  frameCount: number,
): TimelineFrame[] {
  const safeCount = Number.isFinite(frameCount)
    ? Math.max(1, Math.min(30, Math.floor(frameCount)))
    : 10;
  const frames: TimelineFrame[] = [];
  for (let i = safeCount - 1; i >= 0; i--) {
    const ts = latestMs - i * stepMs;
    const isLive = i === 0;
    const iso = new Date(ts).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const minsAgo = i * 5;
    const iemOffset = isLive ? '' : `-m${String(Math.min(50, minsAgo)).padStart(2, '0')}m`;
    frames.push({
      id: isLive ? 'live' : iso,
      timestampMs: ts,
      isoTime: isLive ? '' : buildIsoWindow(iso, 150 * 1000),
      iemOffset,
      label: formatFrameTime(ts),
      isLive,
      kind: 'observed',
      forecastMinutes: 0,
    });
  }
  return frames;
}

/**
 * Queries NOAA OpenGeo GetCapabilities (~145ms over HTTP/2!) and picks exact real
 * 2-minute scan timestamps spaced ~6 minutes apart so every historical frame matches
 * an actual radar volume with 100% hit rate.
 */
export async function fetchRadarTimeline(frameCount = 10): Promise<TimelineFrame[]> {
  const safeCount = Number.isFinite(frameCount)
    ? Math.max(2, Math.min(30, Math.floor(frameCount)))
    : 10;
  try {
    const res = await fetchWithTimeout(
      'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?service=WMS&version=1.3.0&request=GetCapabilities',
      {},
      5_000,
    );
    if (res.ok) {
      const xml = await res.text();
      const match = xml.match(/<Dimension[^>]*name\s*=\s*["']time["'][^>]*>([^<]+)<\/Dimension>/i);
      if (match?.[1]) {
        const list = match[1]
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && Number.isFinite(Date.parse(s)));

        if (list.length >= 2) {
          // Pick exact timestamps every 3 scans (~6 min steps) ending at the latest scan
          const step = Math.max(1, Math.min(3, Math.floor((list.length - 1) / (safeCount - 1))));
          const frames: TimelineFrame[] = [];
          for (let i = safeCount - 1; i >= 0; i--) {
            const idx = Math.max(0, list.length - 1 - i * step);
            const exactIso = list[idx];
            const ts = Date.parse(exactIso);
            const isLive = i === 0;
            const minsAgo = i * 5;
            const iemOffset = isLive ? '' : `-m${String(Math.min(50, minsAgo)).padStart(2, '0')}m`;
            frames.push({
              id: isLive ? 'live' : exactIso,
              timestampMs: ts,
              isoTime: isLive ? '' : exactIso,
              iemOffset,
              label: formatFrameTime(ts),
              isLive,
              kind: 'observed',
              forecastMinutes: 0,
            });
          }
          return frames;
        }
      }
    }
  } catch {
    // Graceful fallback below
  }

  return buildInitialTimeline(safeCount);
}

export interface HrrrRunMeta {
  modelInitMs: number;
  modelInitIso: string;
}

/**
 * Fetches latest NOAA HRRR model initialization timestamp from IEM metadata JSON (~150ms, CORS: *).
 * Ensures every +1h..+6h future radar frame aligns with the exact future UTC wall clock rather than
 * blindly using F0060 when the latest HRRR run initialized 90 minutes ago.
 */
export async function fetchHrrrMetadata(): Promise<HrrrRunMeta | null> {
  try {
    const res = await fetchWithTimeout(
      'https://mesonet.agron.iastate.edu/data/gis/images/4326/hrrr/refd_0060.json',
      {},
      4_000,
    );
    if (!res.ok) return null;
    const json = await safeParseJson<{ model_init_utc?: unknown }>(res);
    if (json && typeof json.model_init_utc === 'string') {
      const ms = Date.parse(json.model_init_utc);
      if (Number.isFinite(ms)) {
        return { modelInitMs: ms, modelInitIso: json.model_init_utc };
      }
    }
  } catch {
    // Graceful fallback handled by buildForecastFrames
  }
  return null;
}

/**
 * Builds seamless Future Radar prediction frames extending past NOW:
 * 1. +15m: 100% Steering-Guided Optical-Flow Nowcast
 * 2. +30m (80/20), +45m (50/50), +1h (20/80): Smooth Lagrangian Optical-Flow -> NOAA HRRR blend
 *    (outside CONUS where HRRR has no coverage, stays 100% guided optical flow cleanly!)
 * 3. +2h, +3h, +4h, +6h: Real NOAA HRRR 3 km physics-model simulated reflectivity
 */
export function buildForecastFrames(
  observedFrames: TimelineFrame[],
  hrrrMeta: HrrrRunMeta | null,
): TimelineFrame[] {
  if (observedFrames.length === 0) return [];

  const live = observedFrames[observedFrames.length - 1];
  // Use a scan ~12 min prior to live for stable optical-flow velocity estimation
  const prev = observedFrames[Math.max(0, observedFrames.length - 3)];
  const rawDtMin = (live.timestampMs - prev.timestampMs) / 60000;
  const dtMin = Number.isFinite(rawDtMin) ? Math.max(6, rawDtMin) : 12;
  const baseIso = live.isoTime; // '' for live
  const prevIso = prev.isoTime;

  const fallbackInitMs =
    Math.floor((Date.now() - 75 * 60 * 1000) / (60 * 60 * 1000)) * (60 * 60 * 1000);
  const initMs = hrrrMeta?.modelInitMs ?? fallbackInitMs;
  const initIso =
    hrrrMeta?.modelInitIso ?? new Date(initMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

  const resolveHrrrStep = (targetMs: number) => {
    const rawStep = Math.round((targetMs - initMs) / 60000);
    const snappedStep = Math.max(15, Math.min(1080, Math.round(rawStep / 15) * 15));
    return {
      snappedStep,
      fCode: `F${String(snappedStep).padStart(4, '0')}`,
      validMs: initMs + snappedStep * 60 * 1000,
    };
  };

  const forecast: TimelineFrame[] = [];

  // Tier 1: Steering-Guided Optical Flow (+15m) smoothly blending into NOAA HRRR (+30m, +45m, +60m)
  const dtSec = Math.round(dtMin * 60);
  const tier1Schedule: Array<{ leadMin: number; hrrrWeight: number }> = [
    { leadMin: 15, hrrrWeight: 0 },
    { leadMin: 30, hrrrWeight: 0.2 },
    { leadMin: 45, hrrrWeight: 0.5 },
    { leadMin: 60, hrrrWeight: 0.8 },
  ];

  for (const { leadMin, hrrrWeight } of tier1Schedule) {
    const scale = Number((leadMin / dtMin).toFixed(2));
    const ts = live.timestampMs + leadMin * 60 * 1000;
    const hrrrStep = hrrrWeight > 0 ? resolveHrrrStep(ts) : null;
    const encodedTime = hrrrStep
      ? `nowcast:${scale}|${baseIso || 'live'}|${prevIso || 'live'}|${dtSec}|${hrrrStep.fCode}|${hrrrWeight}`
      : `nowcast:${scale}|${baseIso || 'live'}|${prevIso || 'live'}|${dtSec}`;

    forecast.push({
      id: `nowcast-${leadMin}`,
      timestampMs: ts,
      isoTime: encodedTime,
      iemOffset: '',
      label: formatFrameTime(ts),
      isLive: false,
      kind: 'nowcast',
      forecastMinutes: leadMin,
      nowcastBaseIso: baseIso,
      nowcastPrevIso: prevIso,
      nowcastScale: scale,
      hrrrForecastMin: hrrrStep?.snappedStep,
      hrrrModelInitIso: hrrrStep ? initIso : undefined,
      hrrrBlendWeight: hrrrWeight > 0 ? hrrrWeight : undefined,
    });
  }

  // Tier 2: Pure NOAA HRRR 3km Model Forecast (+2h, +3h, +4h, +6h)
  for (const leadMin of [120, 180, 240, 360]) {
    const targetMs = live.timestampMs + leadMin * 60 * 1000;
    const { snappedStep, fCode, validMs } = resolveHrrrStep(targetMs);
    const actualLeadMin = Math.max(90, Math.round((validMs - live.timestampMs) / 60000));

    forecast.push({
      id: `hrrr-${fCode}`,
      timestampMs: validMs,
      isoTime: `hrrr:${fCode}`,
      iemOffset: '',
      label: formatFrameTime(validMs),
      isLive: false,
      kind: 'hrrr',
      forecastMinutes: actualLeadMin,
      hrrrForecastMin: snappedStep,
      hrrrModelInitIso: initIso,
    });
  }

  return forecast;
}

export function formatFrameTime(ts: number): string {
  if (!Number.isFinite(ts)) return '--:--';
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ts));
}

export function formatUtcTime(ts: number): string {
  if (!Number.isFinite(ts)) return '--:--Z';
  const d = new Date(ts);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}Z`;
}
