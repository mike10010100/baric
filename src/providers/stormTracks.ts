import type { NstCellTrack, ParsedNstProduct } from '../nexrad/nstParser';
import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { destinationPoint } from '../utils/geoMeasure';
import type { StormCellAttribute, StormSeverityTier, StormTracksBundle } from '../types/radar';

function finiteNum(val: unknown, fallback = 0): number {
  const n =
    typeof val === 'number' ? val : typeof val === 'string' && val.trim() ? Number(val) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

const IEM_NEXRAD_ATTR_URL = 'https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson';
const MAX_NST_RADARS = 24;
const KT_TO_KMH = 1.852;

interface RawNexradAttrFeature {
  geometry?: {
    type?: string;
    coordinates?: [number, number];
  } | null;
  properties?: {
    nexrad?: string;
    storm_id?: string;
    azimuth?: number;
    range?: number;
    tvs?: string;
    meso?: string | number;
    posh?: number;
    poh?: number;
    max_size?: number;
    vil?: number;
    max_dbz?: number;
    max_dbz_height?: number;
    top?: number;
    drct?: number;
    sknt?: number;
    valid?: string;
  };
}

/** Converts 3-letter IEM NEXRAD code (e.g. "OKX", "ADW", "JUA", "HKM") to standard 4-letter ICAO station ID. */
function toIcaoStationId(nexrad3: string): string {
  const code = nexrad3.trim().toUpperCase();
  if (code.length >= 4) return code;
  if (code.startsWith('A') && ['ABC', 'ACG', 'AEC', 'AHG', 'AIH', 'AKC', 'APD'].includes(code)) {
    return `P${code}`;
  }
  if (['HKM', 'HMO', 'HWA', 'HKI'].includes(code)) return `P${code}`;
  if (code === 'GUA') return 'PGUA';
  if (code === 'JUA') return 'TJUA';
  return `K${code}`;
}

function severityRank(tier: StormSeverityTier): number {
  switch (tier) {
    case 'tvs':
      return 5;
    case 'meso':
      return 4;
    case 'hail':
      return 3;
    case 'strong':
      return 2;
    case 'cell':
    default:
      return 1;
  }
}

function classifyStormCell(
  tvs: 'TVS' | 'ETVS' | 'NONE',
  meso: number | null,
  posh: number,
  poh: number,
  maxHailIn: number,
  maxDbz: number,
  vil: number,
  stormId: string,
): { tier: StormSeverityTier; color: string; badgeLabel: string } {
  if (tvs === 'TVS' || tvs === 'ETVS') {
    return { tier: 'tvs', color: '#ff1e56', badgeLabel: tvs };
  }
  // Per NWS/NSSL NEXRAD MDA standard: 3D strength rank >= 5 is a true Mesocyclone;
  // ranks 1-4 represent 3D correlated shear and should not flood the map with meso alerts.
  if (meso !== null && meso >= 5) {
    return { tier: 'meso', color: '#e879f9', badgeLabel: `M${meso}` };
  }
  if (maxHailIn >= 0.5 || posh >= 30 || poh >= 50) {
    const label =
      maxHailIn >= 0.25
        ? `${maxHailIn.toFixed(maxHailIn >= 1 ? 1 : 2).replace(/\.00$/, '')}"`
        : `${poh}%`;
    return { tier: 'hail', color: '#22c55e', badgeLabel: label };
  }
  if (maxDbz >= 48 || vil >= 18) {
    return { tier: 'strong', color: '#fbbf24', badgeLabel: stormId };
  }
  return { tier: 'cell', color: '#38bdf8', badgeLabel: stormId };
}

/**
 * Builds a widening forecast uncertainty cone polygon out to `horizonMin` (15..60 min) for moving storms.
 * When live WSR-88D SCIT error (`errNm`) is present, cone width adapts to observed cell tracking error.
 */
function buildMotionConePolygon(
  lat: number,
  lon: number,
  bearingToDeg: number,
  speedKt: number,
  horizonMin: number,
  errNm?: number | null,
): GeoJSON.Position[][] | null {
  if (speedKt < 8 || speedKt > 130 || horizonMin < 15) return null;
  const speedKmh = speedKt * KT_TO_KMH;
  const steps: number[] = [0];
  for (let m = 15; m <= horizonMin; m += 15) steps.push(m);
  const leftEdge: GeoJSON.Position[] = [];
  const rightEdge: GeoJSON.Position[] = [];
  const hasScitErr = typeof errNm === 'number' && Number.isFinite(errNm) && errNm > 0;

  for (const mins of steps) {
    const distKm = speedKmh * (mins / 60);
    let halfWidthKm = mins === 0 ? 2.2 : Math.max(4.5, distKm * 0.24);
    if (mins > 0 && hasScitErr) {
      const scitSpreadKm = errNm * KT_TO_KMH * (mins / 15) * 1.35;
      halfWidthKm = Math.max(3.5, Math.min(distKm * 0.36, Math.max(distKm * 0.16, scitSpreadKm)));
    }
    const center =
      mins === 0
        ? ([lon, lat] as [number, number])
        : destinationPoint(lat, lon, bearingToDeg, distKm);
    const leftPt = destinationPoint(
      center[1],
      center[0],
      (bearingToDeg - 90 + 360) % 360,
      halfWidthKm,
    );
    const rightPt = destinationPoint(center[1], center[0], (bearingToDeg + 90) % 360, halfWidthKm);
    leftEdge.push(leftPt);
    rightEdge.push(rightPt);
  }

  const tip = destinationPoint(lat, lon, bearingToDeg, speedKmh * (horizonMin / 60) + 3.2);
  const ring: GeoJSON.Position[] = [...leftEdge, tip, ...rightEdge.toReversed(), leftEdge[0]];
  return [ring];
}

function selectNstRadarRequests(
  cells: StormCellAttribute[],
  focusCenter?: [number, number],
): Array<{ nexrad: string; validIso: string }> {
  const bySite = new Map<
    string,
    { nexrad: string; validIso: string; maxRank: number; count: number; minDistSq: number }
  >();
  for (const c of cells) {
    const rank = severityRank(c.severityTier);
    const distSq = focusCenter ? (c.lon - focusCenter[0]) ** 2 + (c.lat - focusCenter[1]) ** 2 : 0;
    const prev = bySite.get(c.nexrad);
    if (!prev) {
      bySite.set(c.nexrad, {
        nexrad: c.nexrad,
        validIso: c.validIso,
        maxRank: rank,
        count: 1,
        minDistSq: distSq,
      });
    } else {
      prev.maxRank = Math.max(prev.maxRank, rank);
      prev.count++;
      prev.minDistSq = Math.min(prev.minDistSq, distSq);
      if (c.validIso > prev.validIso) prev.validIso = c.validIso;
    }
  }
  return Array.from(bySite.values())
    .toSorted((a, b) => {
      if (focusCenter && a.minDistSq !== b.minDistSq) {
        const aNear = a.minDistSq < 144; // ~12 deg around viewport center
        const bNear = b.minDistSq < 144;
        if (aNear !== bNear) return aNear ? -1 : 1;
      }
      if (b.maxRank !== a.maxRank) return b.maxRank - a.maxRank;
      if (focusCenter && a.minDistSq !== b.minDistSq) return a.minDistSq - b.minDistSq;
      return b.count - a.count;
    })
    .slice(0, MAX_NST_RADARS)
    .map(({ nexrad, validIso }) => ({ nexrad, validIso }));
}

function appendConeFeature(
  cell: StormCellAttribute,
  rank: number,
  horizonMin: number,
  errNm: number | null | undefined,
  baseProps: Record<string, unknown>,
  coneFeatures: GeoJSON.Feature[],
): void {
  if (rank < 2) return;
  const cone = buildMotionConePolygon(
    cell.lat,
    cell.lon,
    cell.motionToDeg,
    cell.speedKt,
    horizonMin,
    errNm,
  );
  if (!cone) return;
  coneFeatures.push({
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: cone },
    properties: baseProps,
  });
}

function appendNstTrackGeometry(
  cell: StormCellAttribute,
  rank: number,
  nstTrack: NstCellTrack,
  baseProps: Record<string, unknown>,
  trackFeatures: GeoJSON.Feature[],
  waypointFeatures: GeoJSON.Feature[],
  coneFeatures: GeoJSON.Feature[],
): void {
  cell.trackSource = 'nst';
  cell.isNewCell = nstTrack.isNew;
  cell.pastPointsCount = nstTrack.pastPoints.length;
  cell.fcstErrNm = nstTrack.fcstErrNm;
  cell.meanErrNm = nstTrack.meanErrNm;

  if (nstTrack.pastTrack.length >= 2) {
    const anchoredPast = [...nstTrack.pastTrack.slice(0, -1), [cell.lon, cell.lat]];
    trackFeatures.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: anchoredPast },
      properties: { ...baseProps, kind: 'past' },
    });
    for (const pt of nstTrack.pastPoints) {
      waypointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: pt },
        properties: { ...baseProps, kind: 'past', label: '' },
      });
    }
  }

  const stops = nstTrack.forecastPoints;
  cell.forecastHorizonMin = stops.length > 0 ? stops[stops.length - 1].minutes : 0;
  if (stops.length === 0) return;

  trackFeatures.push({
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: [[cell.lon, cell.lat], ...stops.map((s) => s.coord)],
    },
    properties: { ...baseProps, kind: 'forecast' },
  });
  for (const s of stops) {
    waypointFeatures.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: s.coord },
      properties: { ...baseProps, kind: 'forecast', label: `+${s.minutes}m` },
    });
  }
  appendConeFeature(
    cell,
    rank,
    cell.forecastHorizonMin,
    nstTrack.meanErrNm ?? nstTrack.fcstErrNm,
    baseProps,
    coneFeatures,
  );
}

function appendVectorFallbackGeometry(
  cell: StormCellAttribute,
  rank: number,
  baseProps: Record<string, unknown>,
  trackFeatures: GeoJSON.Feature[],
  waypointFeatures: GeoJSON.Feature[],
  coneFeatures: GeoJSON.Feature[],
): void {
  cell.trackSource = 'vector';
  cell.pastPointsCount = 0;
  if (cell.speedKt < 5 || cell.speedKt > 130) {
    cell.forecastHorizonMin = 0;
    return;
  }

  const speedKmh = cell.speedKt * KT_TO_KMH;
  const stops: Array<{ pt: [number, number]; label: string }> = [15, 30, 45, 60].map((m) => ({
    pt: destinationPoint(cell.lat, cell.lon, cell.motionToDeg, speedKmh * (m / 60)),
    label: `+${m}m`,
  }));
  cell.forecastHorizonMin = 60;

  trackFeatures.push({
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: [[cell.lon, cell.lat], ...stops.map((s) => s.pt)],
    },
    properties: { ...baseProps, kind: 'forecast' },
  });
  for (const s of stops) {
    waypointFeatures.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: s.pt },
      properties: { ...baseProps, kind: 'forecast', label: s.label },
    });
  }
  appendConeFeature(cell, rank, 60, null, baseProps, coneFeatures);
}

function appendCellTrackGeometry(params: {
  cell: StormCellAttribute;
  rank: number;
  nstTrack: NstCellTrack | undefined;
  trackFeatures: GeoJSON.Feature[];
  waypointFeatures: GeoJSON.Feature[];
  coneFeatures: GeoJSON.Feature[];
}): void {
  const { cell, rank, nstTrack, trackFeatures, waypointFeatures, coneFeatures } = params;
  const baseProps = { id: cell.id, severityTier: cell.severityTier, rank, color: cell.color };
  if (nstTrack) {
    appendNstTrackGeometry(
      cell,
      rank,
      nstTrack,
      baseProps,
      trackFeatures,
      waypointFeatures,
      coneFeatures,
    );
    return;
  }
  appendVectorFallbackGeometry(
    cell,
    rank,
    baseProps,
    trackFeatures,
    waypointFeatures,
    coneFeatures,
  );
}

export function createEmptyStormTracksBundle(): StormTracksBundle {
  return {
    cells: [],
    cellsById: {},
    cellsGeoJson: { type: 'FeatureCollection', features: [] },
    tracksGeoJson: { type: 'FeatureCollection', features: [] },
    conesGeoJson: { type: 'FeatureCollection', features: [] },
    waypointsGeoJson: { type: 'FeatureCollection', features: [] },
    tvsCount: 0,
    mesoCount: 0,
    hailCount: 0,
    fetchedAtMs: Date.now(),
  };
}

/**
 * Fetches live NEXRAD Storm Attributes (TVS, Mesocyclone, Hail Size/POH/POSH, VIL, Echo Tops)
 * from Iowa Environmental Mesonet and fuses live WSR-88D Level III Product 58 (NST / SCIT)
 * curved observed past trails + variable 15–60 min forecast positions & forecast error directly
 * from NSF Unidata's public AWS S3 bucket (`Access-Control-Allow-Origin: *`).
 */
export async function fetchNexradStormTracks(
  signal?: AbortSignal,
  focusCenter?: [number, number],
): Promise<StormTracksBundle> {
  const res = await fetchWithTimeout(
    IEM_NEXRAD_ATTR_URL,
    {
      headers: { Accept: 'application/geo+json, application/json' },
      signal,
    },
    10_000,
  );
  if (!res.ok) {
    throw new Error(`IEM NEXRAD storm attributes HTTP ${res.status}`);
  }
  const raw = await safeParseJson<{ features?: RawNexradAttrFeature[] }>(res);
  const rawFeatures = Array.isArray(raw?.features) ? raw.features : [];
  if (rawFeatures.length === 0) {
    return createEmptyStormTracksBundle();
  }

  // Parse and deduplicate overlapping adjacent-radar detections into a ~0.16° (~16 km) spatial grid,
  // preserving the highest-severity (TVS > Meso > Hail > Max dBZ > VIL) detection per storm core.
  const spatialBest = new Map<string, StormCellAttribute>();
  const usedIds = new Set<string>();

  for (const f of rawFeatures) {
    if (!f || typeof f !== 'object') continue;
    const coords = f.geometry?.coordinates;
    const p = f.properties;
    if (!Array.isArray(coords) || coords.length < 2 || !p) continue;
    const lon = coords[0];
    const lat = coords[1];
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    ) {
      continue;
    }

    const nexrad = (p.nexrad ?? '').trim().toUpperCase();
    const stormId = (p.storm_id ?? '').trim().toUpperCase() || '??';
    if (!nexrad) continue;

    const rawTvs = (p.tvs ?? 'NONE').trim().toUpperCase();
    const tvs: 'TVS' | 'ETVS' | 'NONE' =
      rawTvs === 'TVS' ? 'TVS' : rawTvs === 'ETVS' ? 'ETVS' : 'NONE';

    const mesoNum =
      (typeof p.meso === 'number' || typeof p.meso === 'string') &&
      String(p.meso).trim().toUpperCase() !== 'NONE' &&
      String(p.meso).trim() !== ''
        ? Number(p.meso)
        : NaN;
    const meso = Number.isFinite(mesoNum) && mesoNum > 0 ? Math.round(mesoNum) : null;

    const posh = Math.max(0, Math.min(100, finiteNum(p.posh, 0)));
    const poh = Math.max(0, Math.min(100, finiteNum(p.poh, 0)));
    const maxHailIn = Math.max(0, finiteNum(p.max_size, 0));
    const vil = Math.max(0, Math.round(finiteNum(p.vil, 0)));
    const maxDbz = Math.max(0, Math.round(finiteNum(p.max_dbz, 0)));
    const maxDbzHeightKft = Math.max(0, finiteNum(p.max_dbz_height, 0));
    const topKft = Math.max(0, finiteNum(p.top, 0));
    const motionFromDeg = ((finiteNum(p.drct, 0) % 360) + 360) % 360;
    const speedKt = Math.max(0, Math.min(150, Math.round(finiteNum(p.sknt, 0))));
    const motionToDeg = (motionFromDeg + 180) % 360;

    // Skip very weak sub-42 dBZ benign showers unless they carry TVS, true Meso (>=5), or Hail probability
    if (
      tvs === 'NONE' &&
      (meso === null || meso < 5) &&
      maxHailIn < 0.25 &&
      poh < 30 &&
      maxDbz < 42
    ) {
      continue;
    }

    const { tier, color, badgeLabel } = classifyStormCell(
      tvs,
      meso,
      posh,
      poh,
      maxHailIn,
      maxDbz,
      vil,
      stormId,
    );

    let id = `${nexrad}-${stormId}`;
    if (usedIds.has(id)) {
      const baseWithCoord = `${id}-${Math.round(lat * 100)}_${Math.round(lon * 100)}`;
      id = baseWithCoord;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${baseWithCoord}-${suffix++}`;
      }
    }
    usedIds.add(id);

    const cell: StormCellAttribute = {
      id,
      nexrad,
      stationId: toIcaoStationId(nexrad),
      stormId,
      lat,
      lon,
      azimuthDeg: Math.round(finiteNum(p.azimuth, 0)),
      rangeNm: Math.round(finiteNum(p.range, 0)),
      tvs,
      meso,
      posh,
      poh,
      maxHailIn,
      vil,
      maxDbz,
      maxDbzHeightKft,
      topKft,
      motionFromDeg,
      motionToDeg,
      speedKt,
      validIso: p.valid ?? '',
      severityTier: tier,
      color,
      badgeLabel,
    };

    const gridKey = `${Math.round(lat / 0.16)}:${Math.round(lon / 0.16)}`;
    const prev = spatialBest.get(gridKey);
    if (!prev || compareCellPriority(cell, prev) > 0) {
      spatialBest.set(gridKey, cell);
    }
  }

  // Sort ascending by severity so higher-priority cells (TVS/Meso/Hail) draw cleanly on top
  const cells = Array.from(spatialBest.values()).toSorted(compareCellPriority);

  // Lazily stream live WSR-88D Level III Product 58 (NST) tracks for active radars
  const siteRequests = selectNstRadarRequests(cells, focusCenter);
  let nstBySite: Map<string, ParsedNstProduct> = new Map();
  if (siteRequests.length > 0) {
    nstBySite = await import('../nexrad/nstParser')
      .then(({ fetchNstTracksForSites }) => fetchNstTracksForSites(siteRequests, signal))
      .catch(() => new Map<string, ParsedNstProduct>());
  }

  const cellsById: Record<string, StormCellAttribute> = {};
  const cellFeatures: GeoJSON.Feature[] = [];
  const trackFeatures: GeoJSON.Feature[] = [];
  const coneFeatures: GeoJSON.Feature[] = [];
  const waypointFeatures: GeoJSON.Feature[] = [];

  let tvsCount = 0;
  let mesoCount = 0;
  let hailCount = 0;

  for (const cell of cells) {
    cellsById[cell.id] = cell;
    if (cell.severityTier === 'tvs') tvsCount++;
    else if (cell.severityTier === 'meso') mesoCount++;
    else if (cell.severityTier === 'hail') hailCount++;

    const rank = severityRank(cell.severityTier);

    cellFeatures.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [cell.lon, cell.lat] },
      properties: {
        id: cell.id,
        stormId: cell.stormId,
        stationId: cell.stationId,
        severityTier: cell.severityTier,
        rank,
        color: cell.color,
        badgeLabel: cell.badgeLabel,
        maxDbz: cell.maxDbz,
        speedKt: cell.speedKt,
      },
    });

    appendCellTrackGeometry({
      cell,
      rank,
      nstTrack: nstBySite.get(cell.nexrad)?.cellsByStormId.get(cell.stormId),
      trackFeatures,
      waypointFeatures,
      coneFeatures,
    });
  }

  return {
    cells,
    cellsById,
    cellsGeoJson: { type: 'FeatureCollection', features: cellFeatures },
    tracksGeoJson: { type: 'FeatureCollection', features: trackFeatures },
    conesGeoJson: { type: 'FeatureCollection', features: coneFeatures },
    waypointsGeoJson: { type: 'FeatureCollection', features: waypointFeatures },
    tvsCount,
    mesoCount,
    hailCount,
    fetchedAtMs: Date.now(),
  };
}

function compareCellPriority(a: StormCellAttribute, b: StormCellAttribute): number {
  const rDiff = severityRank(a.severityTier) - severityRank(b.severityTier);
  if (rDiff !== 0) return rDiff;
  if (a.meso !== b.meso) return (a.meso ?? 0) - (b.meso ?? 0);
  if (a.maxHailIn !== b.maxHailIn) return a.maxHailIn - b.maxHailIn;
  if (a.maxDbz !== b.maxDbz) return a.maxDbz - b.maxDbz;
  return a.vil - b.vil;
}
