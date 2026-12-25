import { findNearestStation } from '../data/stations';
import type { PointWeather, RadarStation, SearchResult } from '../types/radar';

interface OpenMeteoGeocodeItem {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  admin1?: string;
  country?: string;
  country_code?: string;
}

export async function searchLocations(
  query: string,
  stations: RadarStation[],
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const q = query.trim();
  if (!q) return [];
  const lower = q.toLowerCase();

  // Instant match against radar station IDs and names
  const stationMatches: SearchResult[] = stations
    .filter(
      (s) =>
        s.id.toLowerCase().includes(lower) ||
        s.name.toLowerCase().includes(lower) ||
        `${s.name} ${s.state}`.toLowerCase().includes(lower),
    )
    .slice(0, 4)
    .map((s) => ({
      id: `station:${s.id}`,
      kind: 'station',
      title: `${s.id} — ${s.name}${s.state ? `, ${s.state}` : ''}`,
      subtitle: `${s.stationType} Radar Dome · ${s.elevationM}m`,
      lat: s.lat,
      lon: s.lon,
      station: s,
    }));

  try {
    const res = await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json`,
      { signal },
    );
    if (!res.ok) return stationMatches;
    const data = (await res.json()) as { results?: OpenMeteoGeocodeItem[] };
    const placeMatches: SearchResult[] = (data.results ?? []).map((item) => ({
      id: `place:${item.id}`,
      kind: 'place',
      title: item.name,
      subtitle: [item.admin1, item.country].filter(Boolean).join(', '),
      lat: item.latitude,
      lon: item.longitude,
    }));
    // Put exact 4-letter radar ID matches first; otherwise places first
    if (/^[kptr][a-z]{3}$/i.test(q)) {
      return [...stationMatches, ...placeMatches].slice(0, 8);
    }
    return [...placeMatches, ...stationMatches].slice(0, 8);
  } catch {
    return stationMatches;
  }
}

export function describeWmoCode(code: number): string {
  if (code === 0) return 'Clear Sky';
  if (code === 1) return 'Mainly Clear';
  if (code === 2) return 'Partly Cloudy';
  if (code === 3) return 'Overcast';
  if (code === 45 || code === 48) return 'Fog';
  if (code >= 51 && code <= 55) return 'Drizzle';
  if (code === 56 || code === 57) return 'Freezing Drizzle';
  if (code >= 61 && code <= 65) return 'Rain';
  if (code === 66 || code === 67) return 'Freezing Rain';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code >= 80 && code <= 82) return 'Rain Showers';
  if (code === 85 || code === 86) return 'Snow Showers';
  if (code === 95) return 'Thunderstorm';
  if (code === 96 || code === 99) return 'Severe Thunderstorm w/ Hail';
  return 'Active Weather';
}

export async function fetchPointWeather(
  lat: number,
  lon: number,
  stations: RadarStation[],
  labelOverride?: string,
): Promise<PointWeather> {
  const omUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    `&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,pressure_msl,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
    `&minutely_15=precipitation,rain,snowfall,weather_code&forecast_minutely_15=24` +
    `&hourly=temperature_2m,precipitation_probability,precipitation,pressure_msl,wind_speed_700hPa,wind_direction_700hPa&forecast_hours=18&timezone=auto`;

  const [omRes, nwsPoint] = await Promise.all([
    fetch(omUrl).then((r) => (r.ok ? r.json() : null)),
    fetchNwsPointSummary(lat, lon),
  ]);

  if (!omRes?.current) {
    throw new Error('Unable to load weather conditions for this location');
  }

  const cur = omRes.current;
  const hourlyTimes: string[] = omRes.hourly?.time ?? [];
  const hourlyTemp: number[] = omRes.hourly?.temperature_2m ?? [];
  const hourlyProb: number[] = omRes.hourly?.precipitation_probability ?? [];
  const hourlyPrecip: number[] = omRes.hourly?.precipitation ?? [];
  const hourlyPress: number[] = omRes.hourly?.pressure_msl ?? [];
  const hourly700Spd: number[] = omRes.hourly?.wind_speed_700hPa ?? [];
  const hourly700Dir: number[] = omRes.hourly?.wind_direction_700hPa ?? [];
  const steeringWindKmh =
    typeof hourly700Spd[0] === 'number' && Number.isFinite(hourly700Spd[0])
      ? hourly700Spd[0]
      : undefined;
  const steeringWindFromDeg =
    typeof hourly700Dir[0] === 'number' && Number.isFinite(hourly700Dir[0])
      ? hourly700Dir[0]
      : undefined;

  const m15Times: string[] = omRes.minutely_15?.time ?? [];
  const m15Precip: number[] = omRes.minutely_15?.precipitation ?? [];
  const m15Rain: number[] = omRes.minutely_15?.rain ?? [];
  const m15Snow: number[] = omRes.minutely_15?.snowfall ?? [];
  const m15Code: number[] = omRes.minutely_15?.weather_code ?? [];
  const minutely15 = m15Times.slice(0, 24).map((time, idx) => ({
    time,
    precipMm: m15Precip[idx] ?? 0,
    rainMm: m15Rain[idx] ?? 0,
    snowCm: m15Snow[idx] ?? 0,
    weatherCode: m15Code[idx] ?? 0,
  }));

  const pressureHpa =
    typeof cur.pressure_msl === 'number' && Number.isFinite(cur.pressure_msl)
      ? cur.pressure_msl
      : typeof hourlyPress[0] === 'number' && Number.isFinite(hourlyPress[0])
        ? hourlyPress[0]
        : null;
  let pressureTrend: 'rising' | 'falling' | 'steady' | undefined;
  if (pressureHpa != null && typeof hourlyPress[3] === 'number' && Number.isFinite(hourlyPress[3])) {
    const delta3h = hourlyPress[3] - pressureHpa;
    pressureTrend = delta3h <= -0.8 ? 'falling' : delta3h >= 0.8 ? 'rising' : 'steady';
  }

  const hourly = hourlyTimes.slice(0, 12).map((time, idx) => ({
    time,
    tempC: hourlyTemp[idx] ?? cur.temperature_2m,
    precipProb: hourlyProb[idx] ?? 0,
    precipMm: hourlyPrecip[idx] ?? 0,
  }));

  const nearestStation = findNearestStation(lat, lon, stations, false) ?? undefined;

  return {
    lat,
    lon,
    placeName:
      labelOverride ??
      nwsPoint?.placeName ??
      `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`,
    admin: nwsPoint?.state,
    temperatureC: cur.temperature_2m,
    apparentTempC: cur.apparent_temperature,
    humidityPct: cur.relative_humidity_2m,
    windSpeedKmh: cur.wind_speed_10m,
    windDirectionDeg: cur.wind_direction_10m,
    windGustKmh: cur.wind_gusts_10m ?? cur.wind_speed_10m,
    steeringWindKmh,
    steeringWindFromDeg,
    precipMm: cur.precipitation ?? 0,
    pressureHpa,
    pressureTrend,
    weatherCode: cur.weather_code ?? 0,
    isDay: cur.is_day === 1,
    minutely15,
    hourly,
    nwsSummary: nwsPoint?.forecast,
    nearestStation,
  };
}

interface NwsPointSummaryResult {
  placeName?: string;
  state?: string;
  forecast?: {
    shortForecast: string;
    detailedForecast: string;
    periodName: string;
  };
}

async function fetchNwsPointSummary(
  lat: number,
  lon: number,
): Promise<NwsPointSummaryResult | null> {
  // Only query api.weather.gov inside broad US bounding box
  if (lat < 17 || lat > 72 || lon < -179 || lon > -64) return null;
  try {
    const res = await fetch(
      `https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`,
      { headers: { Accept: 'application/geo+json' } },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      properties?: {
        relativeLocation?: { properties?: { city?: string; state?: string } };
        forecast?: string;
      };
    };
    const city = json.properties?.relativeLocation?.properties?.city;
    const state = json.properties?.relativeLocation?.properties?.state;
    const placeName = city && state ? `${city}, ${state}` : city;
    let forecast: NwsPointSummaryResult['forecast'];

    if (json.properties?.forecast) {
      const fRes = await fetch(json.properties.forecast, {
        headers: { Accept: 'application/geo+json' },
      });
      if (fRes.ok) {
        const fJson = (await fRes.json()) as {
          properties?: {
            periods?: Array<{
              name: string;
              shortForecast: string;
              detailedForecast: string;
            }>;
          };
        };
        const first = fJson.properties?.periods?.[0];
        if (first) {
          forecast = {
            periodName: first.name,
            shortForecast: first.shortForecast,
            detailedForecast: first.detailedForecast,
          };
        }
      }
    }
    return { placeName, state, forecast };
  } catch {
    return null;
  }
}

export function compassFromDeg(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return dirs[Math.round(((deg % 360) / 22.5)) % 16];
}
