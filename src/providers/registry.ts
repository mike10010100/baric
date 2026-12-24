import type { AgencyDecoderKind } from '../data/palettes';
import type { CompositeMode, TimelineFrame } from '../types/radar';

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
  passthrough?: boolean;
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
    id: 'eccc-na-1km',
    name: 'North America 1 km Rain & Snow',
    agency: 'ECCC MSC GeoMet',
    region: 'Canada + US + N. Mexico',
    bounds: { west: -170.32, south: 16.93, east: -50.0, north: 67.19 },
    resolution: '1 km · 6 min',
    status: 'live',
  },
  {
    id: 'noaa-opengeo-conus',
    name: 'US MRMS QC Reflectivity & Precip Type',
    agency: 'NOAA / NWS OpenGeo',
    region: 'CONUS · AK · HI · PR',
    bounds: { west: -179.0, south: 15.0, east: -62.0, north: 72.0 },
    resolution: '1 km · 2 min',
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
    name: 'US NEXRAD N0Q Mosaic Loop',
    agency: 'Iowa Environmental Mesonet',
    region: 'CONUS',
    bounds: { west: -130.0, south: 21.0, east: -64.0, north: 52.0 },
    resolution: '1 km · 5 min',
    status: 'live',
  },
  {
    id: 'dwd-germany',
    name: 'Germany / Central Europe Radar (WN)',
    agency: 'Deutscher Wetterdienst (DWD)',
    region: 'Central Europe',
    bounds: { west: 3.5, south: 46.0, east: 17.5, north: 56.2 },
    resolution: '1 km · 5 min',
    status: 'beta',
  },
  {
    id: 'fmi-finland',
    name: 'Finland / Nordic Radar',
    agency: 'Finnish Meteorological Institute (FMI)',
    region: 'Northern Europe',
    bounds: { west: 17.0, south: 58.0, east: 34.0, north: 71.0 },
    resolution: '1 km · 5 min',
    status: 'beta',
  },
];

const ORIGIN_SHIFT = 20037508.342789244;

export function tileToMercatorBbox(z: number, x: number, y: number): [number, number, number, number] {
  const n = 2 ** z;
  const tileSpan = (2 * ORIGIN_SHIFT) / n;
  const minX = -ORIGIN_SHIFT + x * tileSpan;
  const maxX = minX + tileSpan;
  const maxY = ORIGIN_SHIFT - y * tileSpan;
  const minY = maxY - tileSpan;
  return [minX, minY, maxX, maxY];
}

export function tileToGeoBounds(z: number, x: number, y: number): GeoBounds {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
  return { west, south, east, north };
}

function intersects(a: GeoBounds, b: GeoBounds): boolean {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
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
  usConus: { west: -129.0, south: 21.5, east: -64.5, north: 51.5 },
  alaska: { west: -178.0, south: 51.0, east: -128.0, north: 72.0 },
  hawaii: { west: -162.5, south: 17.5, east: -153.5, north: 24.0 },
  carib: { west: -70.5, south: 15.0, east: -62.5, north: 21.5 },
  dwd: { west: 3.5, south: 46.0, east: 17.5, north: 56.2 },
  fmi: { west: 17.0, south: 58.0, east: 34.0, north: 71.0 },
};

/**
 * Resolves which public agency upstream tile(s) cover a given Web Mercator tile (z, x, y).
 */
export function resolveUpstreamTasks(
  mode: CompositeMode,
  z: number,
  x: number,
  y: number,
  timeIso: string,
  iemOffset: string,
): UpstreamTileTask[] {
  const geo = tileToGeoBounds(z, x, y);
  const bbox = tileToMercatorBbox(z, x, y);
  const tasks: UpstreamTileTask[] = [];

  if (mode === 'unified' || mode === 'na-eccc') {
    if (intersects(geo, BOUNDS.ecccNA)) {
      const rainParams: Record<string, string> = { STYLES: 'Radar-Rain_14colors' };
      if (timeIso) {
        rainParams.TIME = timeIso;
      }
      tasks.push({
        id: 'eccc-rain',
        agency: 'ECCC',
        url: buildWmsUrl(
          'https://geo.weather.gc.ca/geomet',
          'RADAR_1KM_RRAI',
          bbox,
          rainParams,
          512,
        ),
        decoder: 'eccc-rain',
      });
    }

    if (mode === 'unified') {
      // Supplement Hawaii & Caribbean via NOAA OpenGeo (outside ECCC coverage)
      if (intersects(geo, BOUNDS.hawaii)) {
        tasks.push({
          id: 'noaa-hi',
          agency: 'NOAA',
          url: buildWmsUrl(
            'https://opengeo.ncep.noaa.gov/geoserver/hawaii/hawaii_bref_qcd/ows',
            'hawaii_bref_qcd',
            bbox,
          ),
          decoder: 'nws-bref',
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
          ),
          decoder: 'nws-bref',
        });
      }
      // Global Beta: Europe DWD Germany + FMI Finland
      if (intersects(geo, BOUNDS.dwd)) {
        tasks.push({
          id: 'dwd-wn',
          agency: 'DWD',
          url: buildWmsUrl('https://maps.dwd.de/geoserver/dwd/wms', 'dwd:WN-Produkt', bbox),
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
          ),
          decoder: 'europe',
        });
      }
    }
    return tasks;
  }

  if (mode === 'us-noaa') {
    if (intersects(geo, BOUNDS.usConus)) {
      tasks.push({
        id: 'noaa-conus',
        agency: 'NOAA',
        url: buildWmsUrl(
          'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows',
          'conus_bref_qcd',
          bbox,
        ),
        decoder: 'nws-bref',
      });
    }
    if (intersects(geo, BOUNDS.alaska)) {
      tasks.push({
        id: 'noaa-ak',
        agency: 'NOAA',
        url: buildWmsUrl(
          'https://opengeo.ncep.noaa.gov/geoserver/alaska/alaska_bref_qcd/ows',
          'alaska_bref_qcd',
          bbox,
        ),
        decoder: 'nws-bref',
      });
    }
    if (intersects(geo, BOUNDS.hawaii)) {
      tasks.push({
        id: 'noaa-hi',
        agency: 'NOAA',
        url: buildWmsUrl(
          'https://opengeo.ncep.noaa.gov/geoserver/hawaii/hawaii_bref_qcd/ows',
          'hawaii_bref_qcd',
          bbox,
        ),
        decoder: 'nws-bref',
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
        ),
        decoder: 'nws-bref',
      });
    }
    return tasks;
  }

  if (mode === 'us-ptype') {
    if (intersects(geo, BOUNDS.usConus)) {
      tasks.push({
        id: 'noaa-ptype',
        agency: 'NOAA',
        url: buildWmsUrl(
          'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_pcpn_typ/ows',
          'conus_pcpn_typ',
          bbox,
        ),
        decoder: 'nws-bref',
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
        ),
        decoder: 'nws-bref',
        passthrough: true,
      });
    }
    return tasks;
  }

  if (mode === 'us-iem') {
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
  }

  if (mode === 'europe-beta') {
    if (intersects(geo, BOUNDS.dwd)) {
      tasks.push({
        id: 'dwd-wn',
        agency: 'DWD',
        url: buildWmsUrl('https://maps.dwd.de/geoserver/dwd/wms', 'dwd:WN-Produkt', bbox),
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
        ),
        decoder: 'europe',
      });
    }
    return tasks;
  }

  return tasks;
}

/**
 * Synchronously builds optimistic 6-minute North America timeline frames so the live
 * radar layer starts fetching at t=0ms with zero GetCapabilities blocking waterfall.
 */
export function buildInitialTimeline(frameCount = 11): TimelineFrame[] {
  const stepMs = 6 * 60 * 1000;
  const now = Date.now() - 6 * 60 * 1000;
  const latestMs = Math.floor(now / stepMs) * stepMs;
  return buildFramesFromLatest(latestMs, stepMs, frameCount);
}

function buildFramesFromLatest(
  latestMs: number,
  stepMs: number,
  frameCount: number,
): TimelineFrame[] {
  const frames: TimelineFrame[] = [];
  for (let i = frameCount - 1; i >= 0; i--) {
    const ts = latestMs - i * stepMs;
    const isLive = i === 0;
    // Omit TIME= on the live frame (stored as '' for URL) so ECCC serves its exact latest
    // live scan immediately without waiting on GetCapabilities.
    const iso = new Date(ts).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const minsAgo = i * 5;
    const iemOffset = isLive ? '' : `-m${String(Math.min(50, minsAgo)).padStart(2, '0')}m`;
    frames.push({
      id: isLive ? 'live' : iso,
      timestampMs: ts,
      isoTime: isLive ? '' : iso,
      iemOffset,
      label: formatFrameTime(ts),
      isLive,
    });
  }
  return frames;
}

/**
 * Fetches exact 6-minute North American radar timestamps from ECCC GeoMet GetCapabilities
 * in the background to refine historical frame timestamps and exact live scan timestamp.
 */
export async function fetchRadarTimeline(frameCount = 11): Promise<TimelineFrame[]> {
  let latestMs: number | null = null;
  let stepMs = 6 * 60 * 1000;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      'https://geo.weather.gc.ca/geomet?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities&LAYER=RADAR_1KM_RRAI',
      { signal: controller.signal },
    );
    clearTimeout(timer);
    if (res.ok) {
      const xml = await res.text();
      const match = xml.match(
        /<Dimension[^>]*name="time"[^>]*>([^<]+)<\/Dimension>/i,
      );
      if (match?.[1]) {
        const parts = match[1].trim().split('/');
        if (parts.length >= 2) {
          const endParsed = Date.parse(parts[1]);
          if (!Number.isNaN(endParsed)) {
            latestMs = endParsed;
          }
        }
        if (parts[2]) {
          const mins = parts[2].match(/PT(\d+)M/i);
          if (mins?.[1]) stepMs = parseInt(mins[1], 10) * 60 * 1000;
        }
      }
    }
  } catch {
    // Graceful fallback below
  }

  if (latestMs === null) {
    const now = Date.now() - 6 * 60 * 1000;
    latestMs = Math.floor(now / stepMs) * stepMs;
  }

  return buildFramesFromLatest(latestMs, stepMs, frameCount);
}

export function formatFrameTime(ts: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ts));
}

export function formatUtcTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}Z`;
}
