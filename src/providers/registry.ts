import type { AgencyDecoderKind } from '../data/palettes';
import type { CompositeMode, TimelineFrame } from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';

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
  /** True when a single upstream PNG encodes BOTH continuous intensity AND 4-class precip type (e.g. HRRR REFP) */
  isMultiClass?: boolean;
  /** True for lower-resolution global satellite fallback layers (only paints pixels where ground radar is empty) */
  isFallback?: boolean;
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
    name: 'GOES-19 / GOES-18 GLM Lightning Density',
    agency: 'NOAA GOES GLM · UW-Madison SSEC',
    region: 'CONUS · Pacific · Americas',
    bounds: { west: -178.0, south: 6.0, east: -28.0, north: 65.0 },
    resolution: '5-min Flash Extent Density',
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
    id: 'jma-japan',
    name: 'Japan High-Res Precipitation Nowcast',
    agency: 'Japan Meteorological Agency (JMA)',
    region: 'Japan · East Asia',
    bounds: { west: 118.0, south: 20.0, east: 150.0, north: 48.0 },
    resolution: '250 m · 5 min',
    status: 'live',
  },
  {
    id: 'cmorph2-global',
    name: 'Global Satellite-Merged Precip (CMORPH2)',
    agency: 'NOAA CPC · UW-Madison SSEC RealEarth',
    region: 'Global 60°S–60°N Fallback',
    bounds: { west: -180.0, south: -60.0, east: 180.0, north: 60.0 },
    resolution: '8 km · 1 hr Global',
    status: 'live',
  },
];

const ORIGIN_SHIFT = 20037508.342789244;

export function tileToMercatorBbox(z: number, x: number, y: number): [number, number, number, number] {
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

interface JmaTimeEntry {
  basetime: string;
  validtime: string;
  ms: number;
}

let jmaTimesCache: JmaTimeEntry[] = [];
let jmaManifestFetchedAtMs = 0;
let jmaManifestFailedUntilMs = 0;
let jmaManifestInflight: Promise<void> | null = null;

function formatJmaStamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

function parseJmaStamp(stamp: string): number {
  if (stamp.length !== 14) return NaN;
  const iso =
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T` +
    `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`;
  return Date.parse(iso);
}

/**
 * Fetches live Japan Meteorological Agency (JMA) 5-minute High-Resolution Precipitation Nowcast
 * manifest (`Access-Control-Allow-Origin: *`, 37 historical 5-min timestamps spanning 3 hours).
 */
export function fetchJmaTargetTimes(force = false): Promise<void> {
  const now = Date.now();
  if (!force && jmaTimesCache.length > 0 && now - jmaManifestFetchedAtMs < 180_000) {
    return Promise.resolve();
  }
  if (!force && now < jmaManifestFailedUntilMs) {
    return Promise.resolve();
  }
  if (jmaManifestInflight) return jmaManifestInflight;
  jmaManifestInflight = (async () => {
    try {
      const res = await fetchWithTimeout(
        'https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N1.json',
        { mode: 'cors' },
        5_000,
      );
      if (!res.ok) {
        jmaManifestFailedUntilMs = Date.now() + 30_000;
        return;
      }
      const list = await safeParseJson<Array<{ basetime?: string; validtime?: string }>>(res);
      if (!Array.isArray(list)) {
        jmaManifestFailedUntilMs = Date.now() + 30_000;
        return;
      }
      const parsed: JmaTimeEntry[] = [];
      for (const item of list) {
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
      if (parsed.length > 0) {
        parsed.sort((a, b) => b.ms - a.ms);
        jmaTimesCache = parsed;
        jmaManifestFetchedAtMs = Date.now();
        jmaManifestFailedUntilMs = 0;
      } else {
        jmaManifestFailedUntilMs = Date.now() + 30_000;
      }
    } catch {
      // Graceful fallback to deterministic 5-min UTC snapping with polite backoff
      jmaManifestFailedUntilMs = Date.now() + 30_000;
    } finally {
      jmaManifestInflight = null;
    }
  })();
  return jmaManifestInflight;
}

function resolveJmaStamp(timeIso: string): { basetime: string; validtime: string } {
  const targetMs = timeIso ? Date.parse(timeIso.split('/')[0]) : NaN;
  if (jmaTimesCache.length > 0) {
    if (!Number.isFinite(targetMs)) {
      return { basetime: jmaTimesCache[0].basetime, validtime: jmaTimesCache[0].validtime };
    }
    let best = jmaTimesCache[0];
    let bestDiff = Math.abs(best.ms - targetMs);
    for (let i = 1; i < jmaTimesCache.length; i++) {
      const diff = Math.abs(jmaTimesCache[i].ms - targetMs);
      if (diff < bestDiff) {
        best = jmaTimesCache[i];
        bestDiff = diff;
      }
    }
    return { basetime: best.basetime, validtime: best.validtime };
  }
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
  knmi: { west: 0.0, south: 49.0, east: 10.5, north: 55.8 },
  fmi: { west: 17.0, south: 58.0, east: 34.0, north: 71.0 },
  jma: { west: 118.0, south: 20.0, east: 150.0, north: 48.0 },
  globalCmorph: { west: -180.0, south: -60.0, east: 180.0, north: 60.0 },
};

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

export function resolveUpstreamTasks(
  mode: CompositeMode,
  z: number,
  x: number,
  y: number,
  timeIso: string,
  iemOffset: string,
  resPx = 512,
  winterPrecip = true,
): UpstreamTileTask[] {
  const geo = tileToGeoBounds(z, x, y);
  const bbox = tileToMercatorBbox(z, x, y);
  const tasks: UpstreamTileTask[] = [];
  const timeParams: Record<string, string> = timeIso ? { TIME: timeIso } : {};

  // NOAA HRRR 3km physics-model simulated reflectivity forecast (via IEM CORS-open TMS)
  // When Winter Precip Type is enabled, use IEM's REFP layer (Rain / Snow / Sleet / Freezing Rain)
  // in the exact same single TMS tile request (zero extra upstream load!).
  if (timeIso.startsWith('hrrr:')) {
    const fCode = timeIso.slice(5); // e.g. 'F0180'
    if (intersects(geo, HRRR_BOUNDS)) {
      if (winterPrecip) {
        tasks.push({
          id: `hrrr-refp-${fCode}`,
          agency: 'NOAA HRRR',
          url: `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/hrrr::REFP-${fCode}-0/${z}/${x}/${y}.png`,
          decoder: 'hrrr-refp',
          isMultiClass: true,
        });
      } else {
        tasks.push({
          id: `hrrr-${fCode}`,
          agency: 'NOAA HRRR',
          url: `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/hrrr::REFD-${fCode}-0/${z}/${x}/${y}.png`,
          decoder: 'opengeo-bref',
        });
      }
    }
    return tasks;
  }

  if (mode === 'unified' || mode === 'us-noaa') {
    // Use exact timestamp for CONUS (matched directly to GetCapabilities) and a +/-2.5 min
    // ISO interval window for Alaska/Hawaii/PR & precip-type masks whose scan seconds differ slightly.
    const regionalTimeParams: Record<string, string> = timeIso
      ? { TIME: buildIsoWindow(timeIso, 150 * 1000) }
      : {};
    const fuseWinterMask = mode === 'unified' && winterPrecip;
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

    if (mode === 'unified') {
      // Europe: DWD Germany + KNMI Netherlands/Benelux + FMI Finland
      if (intersects(geo, BOUNDS.dwd)) {
        tasks.push({
          id: 'dwd-wn',
          agency: 'DWD',
          url: buildWmsUrl(
            'https://maps.dwd.de/geoserver/dwd/wms',
            'dwd:WN-Produkt',
            bbox,
            {},
            resPx,
          ),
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

      // Japan / East Asia: JMA 250 m High-Resolution Precipitation Nowcast (5-min observed loop)
      if (z >= 3 && intersects(geo, BOUNDS.jma)) {
        void fetchJmaTargetTimes();
        const { basetime, validtime } = resolveJmaStamp(timeIso);
        tasks.push({
          id: `jma-hrpns-${validtime}`,
          agency: 'JMA',
          url: `https://www.jma.go.jp/bosai/jmatile/data/nowc/${basetime}/none/${validtime}/surf/hrpns/${z}/${x}/${y}.png`,
          decoder: 'jma-hrpns',
        });
      }

      // Global Satellite-Merged Precipitation Fallback (NOAA CMORPH2 via UW-Madison SSEC RealEarth)
      // Only fetches on tiles with NO high-resolution ground radar coverage (South America, Africa,
      // Australia, South/East Asia, Western/Southern Europe) — excluding Canada's companion ECCC
      // radar domain too — and stays consistent across every observed timeline frame so the LIVE
      // frame never pops in 1-hour satellite accumulation over North America, Europe, or Japan!
      if (
        z <= 7 &&
        intersects(geo, BOUNDS.globalCmorph) &&
        tasks.length === 0 &&
        !intersects(geo, BOUNDS.canadaOnly)
      ) {
        tasks.push({
          id: 'cmorph2-global',
          agency: 'NOAA CMORPH2',
          url: `https://realearth.ssec.wisc.edu/tiles/c2accum1hr/${z}/${x}/${y}.png`,
          decoder: 'cmorph2-global',
          isFallback: true,
        });
      }
    }
    return tasks;
  }

  // Non-blocking Canada companion layer (clipped cleanly to Canada's side of the border)
  if (mode === 'canada-eccc') {
    if (intersects(geo, BOUNDS.canadaOnly)) {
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
      if (winterPrecip) {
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
    }
    return tasks;
  }

  if (mode === 'na-eccc') {
    if (intersects(geo, BOUNDS.ecccNA)) {
      const rainParams: Record<string, string> = { STYLES: 'Radar-Rain_14colors' };
      if (timeIso) {
        rainParams.TIME = snapIsoToStepMinutes(timeIso, 6);
      }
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
    return tasks;
  }

  if (mode === 'us-ptype') {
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
        url: buildWmsUrl(
          'https://maps.dwd.de/geoserver/dwd/wms',
          'dwd:WN-Produkt',
          bbox,
          {},
          resPx,
        ),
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
    if (z <= 7 && intersects(geo, BOUNDS.globalCmorph) && tasks.length === 0) {
      tasks.push({
        id: 'cmorph2-global',
        agency: 'NOAA CMORPH2',
        url: `https://realearth.ssec.wisc.edu/tiles/c2accum1hr/${z}/${x}/${y}.png`,
        decoder: 'cmorph2-global',
        isFallback: true,
      });
    }
    return tasks;
  }

  if (mode === 'japan-jma') {
    if (z >= 3 && intersects(geo, BOUNDS.jma)) {
      void fetchJmaTargetTimes();
      const { basetime, validtime } = resolveJmaStamp(timeIso);
      tasks.push({
        id: `jma-hrpns-${validtime}`,
        agency: 'JMA',
        url: `https://www.jma.go.jp/bosai/jmatile/data/nowc/${basetime}/none/${validtime}/surf/hrpns/${z}/${x}/${y}.png`,
        decoder: 'jma-hrpns',
      });
    }
    return tasks;
  }

  return tasks;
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
  const safeCount = Number.isFinite(frameCount) ? Math.max(1, Math.min(30, Math.floor(frameCount))) : 10;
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
  const safeCount = Number.isFinite(frameCount) ? Math.max(2, Math.min(30, Math.floor(frameCount))) : 10;
  try {
    const res = await fetchWithTimeout(
      'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?service=WMS&version=1.3.0&request=GetCapabilities',
      {},
      5_000,
    );
    if (res.ok) {
      const xml = await res.text();
      const match = xml.match(
        /<Dimension[^>]*name\s*=\s*["']time["'][^>]*>([^<]+)<\/Dimension>/i,
      );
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
            const iemOffset = isLive
              ? ''
              : `-m${String(Math.min(50, minsAgo)).padStart(2, '0')}m`;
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
    hrrrMeta?.modelInitIso ??
    new Date(initMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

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
