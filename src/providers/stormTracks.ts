import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import type {
  StormCellAttribute,
  StormSeverityTier,
  StormTracksBundle,
} from '../types/radar';

function finiteNum(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : typeof val === 'string' && val.trim() ? Number(val) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

const IEM_NEXRAD_ATTR_URL = 'https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson';

const EARTH_RADIUS_KM = 6371.0088;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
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

/**
 * Great-circle destination point starting at (lat, lon) traveling `distKm` on `bearingDeg`.
 */
export function destinationPoint(
  lat: number,
  lon: number,
  bearingDeg: number,
  distKm: number,
): [number, number] {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(bearingDeg) ||
    !Number.isFinite(distKm)
  ) {
    return [Number.isFinite(lon) ? lon : 0, Number.isFinite(lat) ? lat : 0];
  }
  const ang = distKm / EARTH_RADIUS_KM;
  const brng = bearingDeg * DEG2RAD;
  const lat1 = lat * DEG2RAD;
  const lon1 = lon * DEG2RAD;
  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAng = Math.sin(ang);
  const cosAng = Math.cos(ang);

  const lat2 = Math.asin(
    Math.max(-1, Math.min(1, sinLat1 * cosAng + cosLat1 * sinAng * Math.cos(brng))),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(brng) * sinAng * cosLat1,
      cosAng - sinLat1 * Math.sin(lat2),
    );
  const normLon = ((((lon2 * RAD2DEG) + 540) % 360) + 360) % 360 - 180;
  return [normLon, lat2 * RAD2DEG];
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
      maxHailIn >= 0.25 ? `${maxHailIn.toFixed(maxHailIn >= 1 ? 1 : 2).replace(/\.00$/, '')}"` : `${poh}%`;
    return { tier: 'hail', color: '#22c55e', badgeLabel: label };
  }
  if (maxDbz >= 48 || vil >= 18) {
    return { tier: 'strong', color: '#fbbf24', badgeLabel: stormId };
  }
  return { tier: 'cell', color: '#38bdf8', badgeLabel: stormId };
}

/**
 * Builds a smooth widening forecast uncertainty cone polygon (now -> +45 min) for moving severe/strong storms.
 */
function buildMotionConePolygon(
  lat: number,
  lon: number,
  bearingToDeg: number,
  speedKt: number,
): GeoJSON.Position[][] | null {
  if (speedKt < 8 || speedKt > 130) return null;
  const speedKmh = speedKt * KT_TO_KMH;
  const steps = [0, 15, 30, 45];
  const leftEdge: GeoJSON.Position[] = [];
  const rightEdge: GeoJSON.Position[] = [];

  for (const mins of steps) {
    const distKm = speedKmh * (mins / 60);
    // Half-width grows from 2.2 km at origin to max(6 km, 24% of travel distance) at +45m (~±13.5° cone)
    const halfWidthKm = mins === 0 ? 2.2 : Math.max(4.5, distKm * 0.24);
    const center = mins === 0 ? ([lon, lat] as [number, number]) : destinationPoint(lat, lon, bearingToDeg, distKm);
    const leftPt = destinationPoint(center[1], center[0], (bearingToDeg - 90 + 360) % 360, halfWidthKm);
    const rightPt = destinationPoint(center[1], center[0], (bearingToDeg + 90) % 360, halfWidthKm);
    leftEdge.push(leftPt);
    rightEdge.push(rightPt);
  }

  // Soft curved nose tip beyond +45m center
  const tip45 = destinationPoint(lat, lon, bearingToDeg, speedKmh * (45 / 60) + 3.2);
  const ring: GeoJSON.Position[] = [
    ...leftEdge,
    tip45,
    ...rightEdge.reverse(),
    leftEdge[0],
  ];
  return [ring];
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
 * Fetches live NEXRAD Storm Attributes (TVS, Mesocyclone, Hail Size/POH/POSH, VIL, Echo Tops,
 * and Storm Motion) directly from Iowa Environmental Mesonet (`Access-Control-Allow-Origin: *`).
 *
 * Deduplicates overlapping detections from neighboring WSR-88D domes and synthesizes
 * +15m / +30m / +45m projected motion tracks & forecast uncertainty cones.
 */
export async function fetchNexradStormTracks(
  signal?: AbortSignal,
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
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      continue;
    }

    const nexrad = String(p.nexrad ?? '').trim().toUpperCase();
    const stormId = String(p.storm_id ?? '').trim().toUpperCase() || '??';
    if (!nexrad) continue;

    const rawTvs = String(p.tvs ?? 'NONE').trim().toUpperCase();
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
      validIso: String(p.valid ?? ''),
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
  const cells = Array.from(spatialBest.values()).sort(compareCellPriority);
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

    // Projected +15m / +30m / +45m storm motion track
    if (cell.speedKt >= 5 && cell.speedKt <= 130) {
      const speedKmh = cell.speedKt * KT_TO_KMH;
      const pt15 = destinationPoint(cell.lat, cell.lon, cell.motionToDeg, speedKmh * 0.25);
      const pt30 = destinationPoint(cell.lat, cell.lon, cell.motionToDeg, speedKmh * 0.5);
      const pt45 = destinationPoint(cell.lat, cell.lon, cell.motionToDeg, speedKmh * 0.75);

      trackFeatures.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: [[cell.lon, cell.lat], pt15, pt30, pt45],
        },
        properties: {
          id: cell.id,
          severityTier: cell.severityTier,
          rank,
          color: cell.color,
        },
      });

      const stops: Array<{ pt: [number, number]; label: string }> = [
        { pt: pt15, label: '+15m' },
        { pt: pt30, label: '+30m' },
        { pt: pt45, label: '+45m' },
      ];
      for (const st of stops) {
        waypointFeatures.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: st.pt },
          properties: {
            id: cell.id,
            label: st.label,
            severityTier: cell.severityTier,
            rank,
            color: cell.color,
          },
        });
      }

      // Render forecast uncertainty motion cones for severe/strong moving storms
      if (rank >= 2) {
        const coneCoords = buildMotionConePolygon(
          cell.lat,
          cell.lon,
          cell.motionToDeg,
          cell.speedKt,
        );
        if (coneCoords) {
          coneFeatures.push({
            type: 'Feature',
            geometry: { type: 'Polygon', coordinates: coneCoords },
            properties: {
              id: cell.id,
              severityTier: cell.severityTier,
              rank,
              color: cell.color,
            },
          });
        }
      }
    }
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
