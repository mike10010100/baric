import { reportClientError } from './telemetry';
import type { WeatherAlertFeature } from '../types/radar';

export function classifyAlertColor(event: string): string {
  const e = event.toLowerCase();
  if (e.includes('tornado warning')) return '#ff1e56';
  if (e.includes('tornado')) return '#f43f5e';
  if (e.includes('severe thunderstorm warning')) return '#f59e0b';
  if (e.includes('severe thunderstorm') || e.includes('thunderstorm') || e.includes('lightning')) return '#fbbf24';
  if (e.includes('flash flood') || e.includes('flood') || e.includes('rainfall')) return '#10b981';
  if (e.includes('blizzard') || e.includes('ice storm') || e.includes('freezing rain') || e.includes('freezing drizzle')) return '#c084fc';
  if (
    e.includes('winter storm') ||
    e.includes('winter weather') ||
    e.includes('snow') ||
    e.includes('cold') ||
    e.includes('arctic') ||
    e.includes('ice') ||
    e.includes('avalanche')
  ) {
    return '#38bdf8';
  }
  if (e.includes('hurricane') || e.includes('tropical') || e.includes('typhoon') || e.includes('polar low')) return '#ec4899';
  if (e.includes('red flag') || e.includes('fire') || e.includes('heat')) return '#fb7185';
  if (e.includes('wind') || e.includes('gale') || e.includes('squall') || e.includes('storm')) return '#a3e635';
  if (e.includes('marine') || e.includes('coastal') || e.includes('surf') || e.includes('surge')) return '#22d3ee';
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
  if (!res.ok) {
    if (res.status >= 500 || res.status === 429) {
      reportClientError('upstream_error', `NWS alerts HTTP ${res.status}`, 'nws-alerts');
    }
    throw new Error(`NWS alerts HTTP ${res.status}`);
  }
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

function titleCase(s: string): string {
  return s
    .trim()
    .split(/\s+/)
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 7500): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

interface RawEcccAlertFeature {
  id?: string;
  geometry?: GeoJSON.Geometry | null;
  properties?: {
    alert_type?: string;
    alert_name_en?: string;
    alert_short_name_en?: string;
    alert_text_en?: string;
    feature_name_en?: string;
    province?: string;
    status_en?: string;
    risk_colour_en?: string | null;
    publication_datetime?: string | null;
    expiration_datetime?: string | null;
    validity_datetime?: string | null;
  };
}

/**
 * Fetches live official Canada weather warnings & watches directly from ECCC OGC API
 * (`api.weather.gc.ca`, `Access-Control-Allow-Origin: *`).
 */
export async function fetchActiveEcccAlerts(): Promise<WeatherAlertFeature[]> {
  const urls = [
    'https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=250&alert_type=warning',
    'https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=60&alert_type=watch',
  ];
  const responses = await Promise.allSettled(
    urls.map((u) => fetchWithTimeout(u, { headers: { Accept: 'application/geo+json, application/json' } })),
  );

  const alerts: WeatherAlertFeature[] = [];
  const seen = new Set<string>();
  const nowMs = Date.now();

  for (const r of responses) {
    if (r.status !== 'fulfilled' || !r.value.ok) continue;
    const data = (await r.value.json()) as { features?: RawEcccAlertFeature[] };
    for (const raw of data.features ?? []) {
      const p = raw.properties;
      if (!raw.geometry || !p) continue;
      if (String(p.status_en ?? '').toLowerCase() === 'ended') continue;
      if (p.expiration_datetime) {
        const expMs = Date.parse(p.expiration_datetime);
        if (Number.isFinite(expMs) && expMs < nowMs) continue;
      }

      const rawName = p.alert_name_en || p.alert_short_name_en || 'Weather Alert';
      const event = titleCase(rawName);
      const area = p.feature_name_en
        ? `${p.feature_name_en}${p.province ? `, ${p.province}` : ''}`
        : p.province ?? 'Canada';
      const id = `eccc-${raw.id ?? `${event}-${area}`}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const lower = event.toLowerCase();
      const alertType = String(p.alert_type ?? '').toLowerCase();
      const risk = String(p.risk_colour_en ?? '').toLowerCase();
      const severity: WeatherAlertFeature['severity'] =
        risk === 'red' || lower.includes('tornado') || lower.includes('hurricane')
          ? 'Extreme'
          : alertType === 'warning' || risk === 'orange'
            ? 'Severe'
            : alertType === 'watch' || risk === 'yellow'
              ? 'Moderate'
              : 'Minor';

      alerts.push({
        id,
        event,
        severity,
        urgency: alertType === 'warning' ? 'Immediate' : 'Expected',
        certainty: alertType === 'warning' ? 'Observed' : 'Likely',
        headline: `${event} in effect for ${area}`,
        description: p.alert_text_en ?? `${event} issued by Environment and Climate Change Canada.`,
        instruction: null,
        areaDesc: area,
        senderName: 'Environment and Climate Change Canada',
        onset: p.validity_datetime ?? p.publication_datetime ?? null,
        expires: p.expiration_datetime ?? null,
        categoryColor: classifyAlertColor(event),
        geometry: raw.geometry,
      });
    }
  }
  return alerts;
}

interface RawMetNorwayFeature {
  geometry?: GeoJSON.Geometry | null;
  properties?: {
    id?: string;
    event?: string;
    eventAwarenessName?: string;
    title?: string;
    area?: string;
    description?: string;
    instruction?: string;
    consequences?: string;
    severity?: string;
    certainty?: string;
    awareness_level?: string;
    eventEndingTime?: string;
  };
}

/**
 * Fetches live official Norway & Nordic Marine CAP alerts from MET Norway MetAlerts
 * (`api.met.no`, `Access-Control-Allow-Origin: *`, English CAP feed).
 */
export async function fetchActiveMetNorwayAlerts(): Promise<WeatherAlertFeature[]> {
  const res = await fetchWithTimeout(
    'https://api.met.no/weatherapi/metalerts/2.0/current.json?lang=en',
    { headers: { Accept: 'application/json' } },
  );
  if (!res.ok) return [];
  const data = (await res.json()) as { features?: RawMetNorwayFeature[] };
  const alerts: WeatherAlertFeature[] = [];

  for (const raw of data.features ?? []) {
    const p = raw.properties;
    if (!raw.geometry || !p) continue;
    const event = titleCase(p.eventAwarenessName || p.event || 'Weather Warning');
    const sevRaw = String(p.severity ?? '').toLowerCase();
    const levelRaw = String(p.awareness_level ?? '').toLowerCase();
    const severity: WeatherAlertFeature['severity'] =
      sevRaw === 'extreme' || levelRaw.includes('red')
        ? 'Extreme'
        : sevRaw === 'severe' || levelRaw.includes('orange')
          ? 'Severe'
          : sevRaw === 'moderate' || levelRaw.includes('yellow')
            ? 'Moderate'
            : 'Minor';

    const descParts = [p.description, p.consequences].filter(Boolean);
    alerts.push({
      id: `metno-${p.id ?? crypto.randomUUID()}`,
      event,
      severity,
      urgency: severity === 'Extreme' || severity === 'Severe' ? 'Immediate' : 'Expected',
      certainty: p.certainty ?? 'Likely',
      headline: p.title ?? `${event}${p.area ? ` — ${p.area}` : ''}`,
      description: descParts.join('\n\n') || event,
      instruction: p.instruction ?? null,
      areaDesc: p.area ?? 'Norway / Nordic Region',
      senderName: 'MET Norway (MetAlerts)',
      onset: null,
      expires: p.eventEndingTime ?? null,
      categoryColor: classifyAlertColor(event),
      geometry: raw.geometry,
    });
  }
  return alerts;
}

/**
 * Fetches live severe-weather warning polygons in parallel across US NWS, Canada ECCC,
 * and MET Norway MetAlerts. Every agency degrades gracefully on timeout without blocking others.
 */
export async function fetchAllActiveAlerts(): Promise<AlertsBundle> {
  const [nwsRes, ecccRes, metNoRes] = await Promise.allSettled([
    fetchActiveNwsAlerts(),
    fetchActiveEcccAlerts(),
    fetchActiveMetNorwayAlerts(),
  ]);

  const alerts: WeatherAlertFeature[] = [];
  if (nwsRes.status === 'fulfilled') alerts.push(...nwsRes.value.alerts);
  if (ecccRes.status === 'fulfilled') alerts.push(...ecccRes.value);
  if (metNoRes.status === 'fulfilled') alerts.push(...metNoRes.value);

  const geoFeatures: GeoJSON.Feature[] = alerts.map((alert) => ({
    type: 'Feature',
    geometry: alert.geometry,
    properties: {
      id: alert.id,
      event: alert.event,
      severity: alert.severity,
      color: alert.categoryColor,
      headline: alert.headline,
    },
  }));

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
