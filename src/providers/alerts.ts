import type { WeatherAlertFeature } from '../types/radar';

export function classifyAlertColor(event: string): string {
  const e = event.toLowerCase();
  if (e.includes('tornado warning')) return '#ff1e56';
  if (e.includes('tornado watch')) return '#f43f5e';
  if (e.includes('severe thunderstorm warning')) return '#f59e0b';
  if (e.includes('severe thunderstorm watch')) return '#fbbf24';
  if (e.includes('flash flood warning') || e.includes('flash flood emergency')) return '#10b981';
  if (e.includes('flood')) return '#34d399';
  if (e.includes('blizzard') || e.includes('ice storm')) return '#c084fc';
  if (e.includes('winter storm') || e.includes('winter weather') || e.includes('lake effect snow')) return '#38bdf8';
  if (e.includes('hurricane') || e.includes('tropical storm')) return '#ec4899';
  if (e.includes('red flag') || e.includes('fire')) return '#fb7185';
  if (e.includes('wind') || e.includes('gale')) return '#a3e635';
  if (e.includes('marine') || e.includes('coastal') || e.includes('surf')) return '#22d3ee';
  return '#94a3b8';
}

interface RawNwsAlertFeature {
  id?: string;
  geometry?: GeoJSON.Geometry | null;
  properties?: {
    id?: string;
    event?: string;
    severity?: WeatherAlertFeature['severity'];
    urgency?: string;
    certainty?: string;
    headline?: string;
    description?: string;
    instruction?: string | null;
    areaDesc?: string;
    senderName?: string;
    onset?: string | null;
    expires?: string | null;
  };
}

export interface AlertsBundle {
  alerts: WeatherAlertFeature[];
  geojson: GeoJSON.FeatureCollection;
}

/**
 * Fetches active official NWS alerts with map geometries directly from api.weather.gov.
 */
export async function fetchActiveNwsAlerts(): Promise<AlertsBundle> {
  const res = await fetch(
    'https://api.weather.gov/alerts/active?status=actual&message_type=alert',
    { headers: { Accept: 'application/geo+json' } },
  );
  if (!res.ok) throw new Error(`NWS alerts HTTP ${res.status}`);
  const data = (await res.json()) as { features?: RawNwsAlertFeature[] };
  const alerts: WeatherAlertFeature[] = [];
  const geoFeatures: GeoJSON.Feature[] = [];

  for (const raw of data.features ?? []) {
    if (!raw.geometry || !raw.properties?.event) continue;
    const p = raw.properties;
    const color = classifyAlertColor(p.event ?? '');
    const alert: WeatherAlertFeature = {
      id: p.id ?? raw.id ?? crypto.randomUUID(),
      event: p.event ?? 'Weather Alert',
      severity: p.severity ?? 'Unknown',
      urgency: p.urgency ?? 'Unknown',
      certainty: p.certainty ?? 'Unknown',
      headline: p.headline ?? p.event ?? 'Active Weather Alert',
      description: p.description ?? '',
      instruction: p.instruction ?? null,
      areaDesc: p.areaDesc ?? '',
      senderName: p.senderName ?? 'National Weather Service',
      onset: p.onset ?? null,
      expires: p.expires ?? null,
      categoryColor: color,
      geometry: raw.geometry,
    };
    alerts.push(alert);
    geoFeatures.push({
      type: 'Feature',
      geometry: raw.geometry,
      properties: {
        id: alert.id,
        event: alert.event,
        severity: alert.severity,
        color: alert.categoryColor,
        headline: alert.headline,
      },
    });
  }

  return {
    alerts,
    geojson: {
      type: 'FeatureCollection',
      features: geoFeatures,
    },
  };
}

/**
 * Fetches live SPC Day 1 Categorical Convective Outlook GeoJSON from NOAA MapServer.
 */
export async function fetchSpcDay1Outlook(): Promise<GeoJSON.FeatureCollection> {
  const url =
    'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/SPC_wx_outlks/MapServer/1/query?where=1%3D1&outFields=*&f=geojson';
  const res = await fetch(url);
  if (!res.ok) throw new Error(`SPC Outlook HTTP ${res.status}`);
  const data = (await res.json()) as GeoJSON.FeatureCollection;
  return data;
}

/**
 * Fetches last 24h NWS Local Storm Reports (tornado, hail, wind, snow, flood) from IEM.
 */
export async function fetchLocalStormReports(): Promise<GeoJSON.FeatureCollection> {
  const res = await fetch('https://mesonet.agron.iastate.edu/geojson/lsr.geojson');
  if (!res.ok) throw new Error(`LSR HTTP ${res.status}`);
  const data = (await res.json()) as GeoJSON.FeatureCollection;
  // Normalize colors by report type code
  for (const f of data.features) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    const typ = String(p.typetext ?? p.type ?? '').toUpperCase();
    let color = '#38bdf8';
    let symbol = 'W';
    if (typ.includes('TORNADO') || typ.includes('FUNNEL')) {
      color = '#ff1e56';
      symbol = 'T';
    } else if (typ.includes('HAIL')) {
      color = '#22c55e';
      symbol = 'H';
    } else if (typ.includes('WIND') || typ.includes('TSTM')) {
      color = '#f59e0b';
      symbol = 'W';
    } else if (typ.includes('SNOW') || typ.includes('ICE') || typ.includes('SLEET')) {
      color = '#93c5fd';
      symbol = 'S';
    } else if (typ.includes('FLOOD') || typ.includes('RAIN')) {
      color = '#10b981';
      symbol = 'F';
    }
    f.properties = { ...p, _color: color, _symbol: symbol };
  }
  return data;
}

/**
 * Simple point-in-polygon check so clicking the map highlights all NWS alerts active at that exact coordinate.
 */
export function findAlertsAtPoint(
  lat: number,
  lon: number,
  alerts: WeatherAlertFeature[],
): WeatherAlertFeature[] {
  const matches: WeatherAlertFeature[] = [];
  for (const alert of alerts) {
    if (pointInGeometry(lon, lat, alert.geometry)) {
      matches.push(alert);
    }
  }
  return matches;
}

function pointInGeometry(x: number, y: number, geom: GeoJSON.Geometry): boolean {
  if (geom.type === 'Polygon') {
    return pointInPolygonRings(x, y, geom.coordinates);
  }
  if (geom.type === 'MultiPolygon') {
    return geom.coordinates.some((poly) => pointInPolygonRings(x, y, poly));
  }
  return false;
}

function pointInPolygonRings(x: number, y: number, rings: GeoJSON.Position[][]): boolean {
  if (!rings.length || !pointInRing(x, y, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(x, y, rings[i])) return false;
  }
  return true;
}

function pointInRing(x: number, y: number, ring: GeoJSON.Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
