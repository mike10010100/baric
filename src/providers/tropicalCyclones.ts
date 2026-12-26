import type {
  TropicalCategory,
  TropicalCyclone,
  TropicalCyclonesBundle,
  TropicalForecastPoint,
} from '../types/radar';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';

const NHC_MAPSERVER =
  'https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/NHC_tropical_weather/MapServer';
const GDACS_TC_SEARCH_URL =
  'https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=TC&alertlevel=Green;Orange;Red';
const GDACS_GEOMETRY_BASE =
  'https://www.gdacs.org/gdacsapi/api/polygons/getgeometry?eventtype=TC&eventid=';

const CACHE_TTL_MS = 10 * 60 * 1000;

const NHC_BASIN_BASES: Array<{ basin: string; baseIds: number[] }> = [
  { basin: 'Atlantic', baseIds: [6, 32, 58, 84, 110] },
  { basin: 'East Pacific', baseIds: [136, 162, 188, 214, 240] },
  { basin: 'Central Pacific', baseIds: [266, 292, 318, 344, 370] },
];

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

export interface TropicalCategoryInfo {
  category: TropicalCategory;
  shortLabel: string;
  label: string;
  color: string;
  isHurricane: boolean;
}

export function classifyTropicalWindKt(kt: number | null): TropicalCategoryInfo {
  if (kt === null || !Number.isFinite(kt) || kt < 34) {
    return {
      category: 'TD',
      shortLabel: 'TD',
      label: 'Tropical Depression',
      color: '#38bdf8',
      isHurricane: false,
    };
  }
  if (kt < 64) {
    return {
      category: 'TS',
      shortLabel: 'TS',
      label: 'Tropical Storm',
      color: '#22c55e',
      isHurricane: false,
    };
  }
  if (kt < 83) {
    return {
      category: 'C1',
      shortLabel: 'Cat 1',
      label: 'Category 1 Hurricane',
      color: '#eab308',
      isHurricane: true,
    };
  }
  if (kt < 96) {
    return {
      category: 'C2',
      shortLabel: 'Cat 2',
      label: 'Category 2 Hurricane',
      color: '#f97316',
      isHurricane: true,
    };
  }
  if (kt < 113) {
    return {
      category: 'C3',
      shortLabel: 'Cat 3',
      label: 'Category 3 Major Hurricane',
      color: '#ef4444',
      isHurricane: true,
    };
  }
  if (kt < 137) {
    return {
      category: 'C4',
      shortLabel: 'Cat 4',
      label: 'Category 4 Major Hurricane',
      color: '#ec4899',
      isHurricane: true,
    };
  }
  return {
    category: 'C5',
    shortLabel: 'Cat 5',
    label: 'Category 5 Major Hurricane',
    color: '#a855f7',
    isHurricane: true,
  };
}

export function inferCycloneBasin(lat: number, lon: number): string {
  if (lat < 0) {
    if (lon > 135 || lon < -70) return 'South Pacific';
    return 'South Indian';
  }
  if (lon >= -100 && lon <= 0) return 'Atlantic';
  if (lon < -100 && lon >= -140) return 'East Pacific';
  if (lon < -140 || lon >= 180) return 'Central Pacific';
  if (lon >= 100 && lon < 180) return 'Western Pacific';
  return 'North Indian';
}

function strOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length > 0 ? s : null;
}

function numOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

async function queryNhcGeoJson(
  layerId: number,
  outFields: string,
  signal?: AbortSignal,
): Promise<GeoJSON.FeatureCollection> {
  const url = `${NHC_MAPSERVER}/${layerId}/query?where=1%3D1&outFields=${encodeURIComponent(outFields)}&f=geojson&outSR=4326`;
  try {
    const res = await fetchWithTimeout(url, { signal }, 9_000);
    if (!res.ok) return EMPTY_FC;
    const json = await safeParseJson<GeoJSON.FeatureCollection>(res);
    return json && Array.isArray(json.features) ? json : EMPTY_FC;
  } catch {
    return EMPTY_FC;
  }
}

function extractPointCoords(geom: GeoJSON.Geometry | null | undefined): [number, number] | null {
  if (!geom || geom.type !== 'Point') return null;
  const [lon, lat] = geom.coordinates;
  return Number.isFinite(lon) && Number.isFinite(lat) ? [lon, lat] : null;
}

export function parseNhcStormSlot(
  basin: string,
  slotKey: string,
  ptsFc: GeoJSON.FeatureCollection,
  trackFc: GeoJSON.FeatureCollection,
  coneFc: GeoJSON.FeatureCollection,
  watchFc: GeoJSON.FeatureCollection,
): {
  storm: TropicalCyclone | null;
  cones: GeoJSON.Feature[];
  tracks: GeoJSON.Feature[];
  watches: GeoJSON.Feature[];
} {
  const validPts = ptsFc.features.filter((f) => extractPointCoords(f.geometry) !== null);
  if (validPts.length === 0) return { storm: null, cones: [], tracks: [], watches: [] };

  const currentFeat = validPts[0];
  const coords = extractPointCoords(currentFeat.geometry)!;
  const props = currentFeat.properties ?? {};
  const name = strOrNull(props.stormname) ?? slotKey;
  const maxWindKt = numOrNull(props.maxwind);
  const gustKt = numOrNull(props.gust);
  const pressureHpa = numOrNull(props.mslp);
  const cat = classifyTropicalWindKt(maxWindKt);
  const stormId = `nhc-${slotKey.toLowerCase()}`;

  const forecastPoints: TropicalForecastPoint[] = validPts.slice(0, 8).map((f) => {
    const c = extractPointCoords(f.geometry)!;
    const p = f.properties ?? {};
    const w = numOrNull(p.maxwind);
    return {
      label: strOrNull(p.datelbl) ?? strOrNull(p.dvlbl) ?? 'Forecast',
      lon: c[0],
      lat: c[1],
      maxWindKt: w,
      category: classifyTropicalWindKt(w).category,
    };
  });

  const storm: TropicalCyclone = {
    id: stormId,
    name,
    basin: strOrNull(props.basin) ?? basin,
    source: 'nhc',
    category: cat.category,
    categoryLabel: strOrNull(props.stormtype) ?? cat.label,
    color: cat.color,
    lon: coords[0],
    lat: coords[1],
    maxWindKt,
    gustKt,
    pressureHpa: pressureHpa !== null && pressureHpa > 800 ? pressureHpa : null,
    advisoryNum: strOrNull(props.advisnum),
    advisoryTime: strOrNull(props.advdate),
    summary: `${cat.label} tracked by NOAA National Hurricane Center (${basin}).`,
    reportUrl: 'https://www.nhc.noaa.gov/',
    forecastPoints,
  };

  const cones = coneFc.features.map((f) => ({
    ...f,
    properties: { ...f.properties, stormId, color: cat.color, name },
  }));
  const tracks = trackFc.features.map((f) => ({
    ...f,
    properties: { ...f.properties, stormId, color: cat.color, name },
  }));
  const watches = watchFc.features.map((f) => {
    const tcww = (strOrNull(f.properties?.tcww) ?? '').toUpperCase();
    return {
      ...f,
      properties: { ...f.properties, stormId, tcww, color: resolveWatchWarningColor(tcww) },
    };
  });

  return { storm, cones, tracks, watches };
}

function resolveWatchWarningColor(tcww: string): string {
  if (tcww === 'HWR' || tcww.includes('HURRICANE WARNING')) return '#ef4444';
  if (tcww === 'HWA' || tcww.includes('HURRICANE WATCH')) return '#ec4899';
  if (tcww === 'TWR' || tcww.includes('TROPICAL STORM WARNING')) return '#2563eb';
  return '#facc15';
}

function toNhcOutlookFeature(f: GeoJSON.Feature): GeoJSON.Feature | null {
  const geomType = f.geometry?.type;
  if (geomType !== 'Polygon' && geomType !== 'MultiPolygon') return null;
  const p = f.properties ?? {};
  const risk = (strOrNull(p.risk7day) ?? strOrNull(p.risk2day) ?? 'Low').toLowerCase();
  const color = risk.includes('high') ? '#ef4444' : risk.includes('med') ? '#f97316' : '#eab308';
  const prob7 = strOrNull(p.prob7day) ?? '';
  return {
    type: 'Feature',
    geometry: f.geometry,
    properties: {
      basin: strOrNull(p.basin) ?? 'Tropical',
      prob7day: prob7,
      color,
      label: prob7 ? `7-Day ${prob7}` : 'Tropical Outlook',
    },
  };
}

export function parseNhcOutlooks(fc: GeoJSON.FeatureCollection): GeoJSON.Feature[] {
  const out: GeoJSON.Feature[] = [];
  for (const f of fc.features) {
    const feat = toNhcOutlookFeature(f);
    if (feat) out.push(feat);
  }
  return out;
}

async function fetchNhcBasinSlots(
  basin: string,
  baseIds: number[],
  signal?: AbortSignal,
  slotIdx = 0,
): Promise<Array<ReturnType<typeof parseNhcStormSlot>>> {
  if (slotIdx >= baseIds.length || signal?.aborted) return [];
  const baseId = baseIds[slotIdx];
  const ptsFc = await queryNhcGeoJson(
    baseId,
    'stormname,stormtype,basin,maxwind,gust,mslp,ssnum,datelbl,dvlbl,advisnum,advdate',
    signal,
  );
  if (ptsFc.features.length === 0) return [];

  const [trackFc, coneFc, watchFc, nextSlots] = await Promise.all([
    queryNhcGeoJson(baseId + 1, 'stormname,stormtype,basin', signal),
    queryNhcGeoJson(baseId + 2, 'stormname,stormtype,basin', signal),
    queryNhcGeoJson(baseId + 3, 'stormname,tcww', signal),
    fetchNhcBasinSlots(basin, baseIds, signal, slotIdx + 1),
  ]);
  const parsed = parseNhcStormSlot(
    basin,
    `${basin}-${slotIdx + 1}`,
    ptsFc,
    trackFc,
    coneFc,
    watchFc,
  );
  return [parsed, ...nextSlots];
}

function classifyGdacsWindPoly(className: string): { color: string; opacity: number } | null {
  if (className === 'Poly_Red') return { color: '#ef4444', opacity: 0.28 };
  if (className === 'Poly_Orange') return { color: '#f97316', opacity: 0.2 };
  if (className === 'Poly_Green') return { color: '#22c55e', opacity: 0.14 };
  return null;
}

function parseGdacsEventSummary(feat: GeoJSON.Feature): TropicalCyclone | null {
  const coords = extractPointCoords(feat.geometry);
  if (!coords) return null;
  const p = feat.properties ?? {};
  const isCurrent = p.iscurrent === true || p.iscurrent === 'true';
  if (!isCurrent) return null;

  const eventId = numOrNull(p.eventid);
  const rawName = strOrNull(p.eventname) ?? strOrNull(p.name) ?? 'Cyclone';
  const cleanName = rawName.replace(/^Tropical Cyclone\s+/i, '');
  const sev = (p.severitydata ?? {}) as Record<string, unknown>;
  const kmh = numOrNull(sev.severity);
  const maxWindKt = kmh !== null ? Math.round(kmh * 0.539957) : null;
  const cat = classifyTropicalWindKt(maxWindKt);
  const urls = (p.url ?? {}) as Record<string, unknown>;

  return {
    id: `gdacs-${eventId ?? cleanName.toLowerCase()}`,
    name: cleanName,
    basin: inferCycloneBasin(coords[1], coords[0]),
    source: 'gdacs',
    category: cat.category,
    categoryLabel: cat.label,
    color: cat.color,
    lon: coords[0],
    lat: coords[1],
    maxWindKt,
    gustKt: null,
    pressureHpa: null,
    advisoryNum: null,
    advisoryTime: strOrNull(p.todate) ?? strOrNull(p.fromdate),
    summary: strOrNull(p.htmldescription) ?? strOrNull(sev.severitytext),
    reportUrl:
      strOrNull(urls.report) ??
      (eventId ? `https://www.gdacs.org/report.aspx?eventtype=TC&eventid=${eventId}` : null),
    forecastPoints: [],
  };
}

function collectGdacsGeometryFeature(
  storm: TropicalCyclone,
  f: GeoJSON.Feature,
  out: { cones: GeoJSON.Feature[]; tracks: GeoJSON.Feature[]; windRadii: GeoJSON.Feature[] },
): void {
  const geomType = f.geometry?.type;
  if (!geomType) return;
  const cls = strOrNull(f.properties?.Class) ?? '';
  const isPoly = geomType === 'Polygon' || geomType === 'MultiPolygon';
  if (geomType === 'LineString' || geomType === 'MultiLineString') {
    out.tracks.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: { stormId: storm.id, color: storm.color, name: storm.name },
    });
    return;
  }
  if (!isPoly) return;
  if (cls === 'Poly_Cones') {
    out.cones.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: { stormId: storm.id, color: storm.color, name: storm.name },
    });
    return;
  }
  const style = classifyGdacsWindPoly(cls);
  if (style) {
    out.windRadii.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: { stormId: storm.id, color: style.color, opacity: style.opacity },
    });
  }
}

export function parseGdacsCycloneGeometry(
  storm: TropicalCyclone,
  geomFc: GeoJSON.FeatureCollection | null,
): {
  cones: GeoJSON.Feature[];
  tracks: GeoJSON.Feature[];
  windRadii: GeoJSON.Feature[];
} {
  const out = {
    cones: [] as GeoJSON.Feature[],
    tracks: [] as GeoJSON.Feature[],
    windRadii: [] as GeoJSON.Feature[],
  };
  if (!geomFc || !Array.isArray(geomFc.features)) return out;
  for (const f of geomFc.features) {
    collectGdacsGeometryFeature(storm, f, out);
  }
  return out;
}

function isDuplicateStorm(candidate: TropicalCyclone, existing: TropicalCyclone[]): boolean {
  const candNorm = candidate.name.toUpperCase().replace(/[^A-Z]/g, '');
  return existing.some((s) => {
    const sNorm = s.name.toUpperCase().replace(/[^A-Z]/g, '');
    if (
      candNorm.length >= 3 &&
      sNorm.length >= 3 &&
      (candNorm.includes(sNorm) || sNorm.includes(candNorm))
    ) {
      return true;
    }
    return Math.hypot(s.lat - candidate.lat, s.lon - candidate.lon) < 5;
  });
}

function buildEyeFeature(s: TropicalCyclone): GeoJSON.Feature {
  const info = classifyTropicalWindKt(s.maxWindKt);
  const windStr = s.maxWindKt !== null ? ` · ${s.maxWindKt} kt` : '';
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    properties: {
      id: s.id,
      name: s.name,
      category: s.category,
      icon: `baric-tc-${s.category}`,
      color: s.color,
      label: `${s.name} · ${info.shortLabel}${windStr}`,
    },
  };
}

export function parseGdacsEventList(fc: GeoJSON.FeatureCollection | null): TropicalCyclone[] {
  if (!fc || !Array.isArray(fc.features)) return [];
  const out: TropicalCyclone[] = [];
  for (const f of fc.features) {
    const parsed = parseGdacsEventSummary(f);
    if (parsed) out.push(parsed);
  }
  return out;
}

async function fetchGdacsActiveCyclones(
  nhcStorms: TropicalCyclone[],
  signal?: AbortSignal,
): Promise<{
  storms: TropicalCyclone[];
  cones: GeoJSON.Feature[];
  tracks: GeoJSON.Feature[];
  windRadii: GeoJSON.Feature[];
}> {
  try {
    const res = await fetchWithTimeout(GDACS_TC_SEARCH_URL, { signal }, 10_000);
    if (!res.ok) return { storms: [], cones: [], tracks: [], windRadii: [] };
    const listFc = await safeParseJson<GeoJSON.FeatureCollection>(res);
    const active = parseGdacsEventList(listFc).filter((s) => !isDuplicateStorm(s, nhcStorms));
    const geoms = await Promise.all(
      active.map(async (s) => {
        const idNum = s.id.replace('gdacs-', '');
        try {
          const r = await fetchWithTimeout(
            `${GDACS_GEOMETRY_BASE}${encodeURIComponent(idNum)}`,
            { signal },
            9_000,
          );
          const fc = r.ok ? await safeParseJson<GeoJSON.FeatureCollection>(r) : null;
          return parseGdacsCycloneGeometry(s, fc);
        } catch {
          return { cones: [], tracks: [], windRadii: [] };
        }
      }),
    );
    return {
      storms: active,
      cones: geoms.flatMap((g) => g.cones),
      tracks: geoms.flatMap((g) => g.tracks),
      windRadii: geoms.flatMap((g) => g.windRadii),
    };
  } catch {
    return { storms: [], cones: [], tracks: [], windRadii: [] };
  }
}

let cachedBundle: TropicalCyclonesBundle | null = null;
let inflightBundle: Promise<TropicalCyclonesBundle> | null = null;

export async function fetchTropicalCyclonesBundle(
  signal?: AbortSignal,
): Promise<TropicalCyclonesBundle> {
  if (cachedBundle && Date.now() - cachedBundle.fetchedAtMs < CACHE_TTL_MS) {
    return cachedBundle;
  }
  if (inflightBundle) return inflightBundle;

  const job = (async (): Promise<TropicalCyclonesBundle> => {
    const [outlooksFc, ...basinResults] = await Promise.all([
      queryNhcGeoJson(3, 'basin,prob2day,prob7day,risk2day,risk7day', signal),
      ...NHC_BASIN_BASES.map((b) => fetchNhcBasinSlots(b.basin, b.baseIds, signal)),
    ]);

    const nhcSlots = basinResults.flat();
    const nhcStorms = nhcSlots.map((s) => s.storm).filter((s): s is TropicalCyclone => s !== null);
    const gdacs = await fetchGdacsActiveCyclones(nhcStorms, signal);

    const storms = [...nhcStorms, ...gdacs.storms];
    const bundle: TropicalCyclonesBundle = {
      storms,
      eyesGeoJson: { type: 'FeatureCollection', features: storms.map(buildEyeFeature) },
      conesGeoJson: {
        type: 'FeatureCollection',
        features: [...nhcSlots.flatMap((s) => s.cones), ...gdacs.cones],
      },
      tracksGeoJson: {
        type: 'FeatureCollection',
        features: [...nhcSlots.flatMap((s) => s.tracks), ...gdacs.tracks],
      },
      windRadiiGeoJson: { type: 'FeatureCollection', features: gdacs.windRadii },
      watchesGeoJson: {
        type: 'FeatureCollection',
        features: nhcSlots.flatMap((s) => s.watches),
      },
      outlooksGeoJson: {
        type: 'FeatureCollection',
        features: parseNhcOutlooks(outlooksFc),
      },
      fetchedAtMs: Date.now(),
    };
    cachedBundle = bundle;
    return bundle;
  })();

  inflightBundle = job;
  try {
    return await job;
  } finally {
    if (inflightBundle === job) inflightBundle = null;
  }
}
