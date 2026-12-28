import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRegisteredLazyCaches } from '../src/providers/lazyCacheRegistry';
import {
  clearOpenMeteoCooldowns,
  isOpenMeteoCoolingDown,
} from '../src/providers/openMeteoCooldown';
import {
  evaluateTripCorridor,
  fetchTripCorridor,
  formatTripDistance,
  formatTripDuration,
  TIER_COLOR,
  TIER_LABEL,
} from '../src/providers/tripCorridor';
import {
  compassFromDeg,
  describeWmoCode,
  fetchExtendedHourlyForecast,
  fetchPointWeather,
  getCachedExtendedHourly,
  groupHourlyByDate,
  searchLocations,
} from '../src/providers/weather';
import type {
  RadarStation,
  TripCorridorRaw,
  TripEndpoint,
  TripHourlySlice,
  WeatherAlertFeature,
} from '../src/types/radar';

// ── Shared Fixtures ──

const SAMPLE_STATIONS: RadarStation[] = [
  {
    id: 'KTLX',
    name: 'Oklahoma City',
    state: 'OK',
    country: 'US',
    lat: 35.3331,
    lon: -97.2778,
    elevationM: 370,
    stationType: 'WSR-88D',
  },
  {
    id: 'TORD',
    name: 'Chicago O-Hare',
    state: 'IL',
    country: 'US',
    lat: 41.7966,
    lon: -87.8576,
    elevationM: 204,
    stationType: 'TDWR',
  },
  {
    id: 'KDEN',
    name: 'Denver',
    state: 'CO',
    country: 'US',
    lat: 39.7866,
    lon: -104.5458,
    elevationM: 1679,
    stationType: 'WSR-88D',
  },
];

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function makeOpenMeteoPointPayload(
  opts: {
    tempC?: number;
    humidity?: number | null;
    dewpoint?: number | null;
    apparent?: number | null;
    pressure?: number | null;
    hourlyPress?: number[];
    windSpeed?: number;
    windGust?: number | null;
    weatherCode?: number;
    isDay?: number;
    elevation?: number;
    includeAloft?: boolean;
  } = {},
) {
  const hourlyCount = 26;
  const hourlyTimes = Array.from({ length: hourlyCount }, (_, i) =>
    new Date(Date.UTC(2026, 4, 10, 12 + i, 0)).toISOString().slice(0, 16),
  );
  const m15Times = Array.from({ length: 24 }, (_, i) =>
    new Date(Date.UTC(2026, 4, 10, 12, i * 15)).toISOString().slice(0, 16),
  );
  const dailyTimes = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 4, 10 + i));
    return d.toISOString().slice(0, 10);
  });

  const hourlyPress = opts.hourlyPress ?? new Array<number>(hourlyCount).fill(1014.0);
  const aloft =
    opts.includeAloft !== false
      ? {
          temperature_925hPa: new Array<number>(hourlyCount).fill(16),
          relative_humidity_925hPa: new Array<number>(hourlyCount).fill(65),
          wind_speed_925hPa: new Array<number>(hourlyCount).fill(32),
          wind_direction_925hPa: new Array<number>(hourlyCount).fill(190),
          temperature_850hPa: new Array<number>(hourlyCount).fill(12),
          relative_humidity_850hPa: new Array<number>(hourlyCount).fill(55),
          wind_speed_850hPa: new Array<number>(hourlyCount).fill(45),
          wind_direction_850hPa: new Array<number>(hourlyCount).fill(215),
          temperature_700hPa: new Array<number>(hourlyCount).fill(2),
          relative_humidity_700hPa: new Array<number>(hourlyCount).fill(40),
          wind_speed_700hPa: new Array<number>(hourlyCount).fill(62),
          wind_direction_700hPa: new Array<number>(hourlyCount).fill(245),
          temperature_500hPa: new Array<number>(hourlyCount).fill(-15),
          relative_humidity_500hPa: new Array<number>(hourlyCount).fill(30),
          wind_speed_500hPa: new Array<number>(hourlyCount).fill(95),
          wind_direction_500hPa: new Array<number>(hourlyCount).fill(260),
          freezing_level_height: new Array<number>(hourlyCount).fill(3400),
          cape: new Array<number>(hourlyCount).fill(1400),
        }
      : {};

  return {
    elevation: opts.elevation ?? 360,
    current: {
      temperature_2m: opts.tempC ?? 24.5,
      relative_humidity_2m: opts.humidity === undefined ? 60 : opts.humidity,
      dew_point_2m: opts.dewpoint === undefined ? 16.2 : opts.dewpoint,
      apparent_temperature: opts.apparent === undefined ? 26.0 : opts.apparent,
      is_day: opts.isDay ?? 1,
      precipitation: 0.4,
      pressure_msl: opts.pressure === undefined ? 1012.5 : opts.pressure,
      weather_code: opts.weatherCode ?? 61,
      wind_speed_10m: opts.windSpeed ?? 18,
      wind_direction_10m: 210,
      wind_gusts_10m: opts.windGust === undefined ? 34 : opts.windGust,
    },
    minutely_15: {
      time: m15Times,
      precipitation: new Array<number>(24).fill(0.1),
      rain: new Array<number>(24).fill(0.1),
      snowfall: new Array<number>(24).fill(0),
      weather_code: new Array<number>(24).fill(61),
    },
    hourly: {
      time: hourlyTimes,
      temperature_2m: new Array<number>(hourlyCount).fill(23),
      relative_humidity_2m: new Array<number>(hourlyCount).fill(62),
      dew_point_2m:
        opts.dewpoint === null
          ? new Array<null>(hourlyCount).fill(null)
          : new Array<number>(hourlyCount).fill(15.5),
      precipitation_probability: new Array<number>(hourlyCount).fill(40),
      precipitation: new Array<number>(hourlyCount).fill(0.3),
      snowfall: new Array<number>(hourlyCount).fill(0),
      weather_code: new Array<number>(hourlyCount).fill(61),
      pressure_msl: hourlyPress,
      wind_speed_10m: new Array<number>(hourlyCount).fill(18),
      wind_direction_10m: new Array<number>(hourlyCount).fill(210),
      ...aloft,
    },
    daily: {
      time: dailyTimes,
      weather_code: new Array<number>(12).fill(61),
      temperature_2m_max: new Array<number>(12).fill(28),
      temperature_2m_min: new Array<number>(12).fill(15),
      precipitation_sum: new Array<number>(12).fill(5.2),
      snowfall_sum: new Array<number>(12).fill(0),
      precipitation_probability_max: new Array<number>(12).fill(70),
      wind_speed_10m_max: new Array<number>(12).fill(38),
    },
  };
}

function makeHourlySlice(
  startMs: number,
  hours: number,
  perHour: (hourIdx: number) => Partial<{
    tempC: number;
    precipProb: number;
    precipMm: number;
    snowfallCm: number;
    weatherCode: number;
    windSpeedKmh: number;
    windGustKmh: number;
    visibilityM: number;
    temp925C: number;
    temp850C: number;
  }> = () => ({}),
): TripHourlySlice {
  const timesMs: number[] = [];
  const tempC: number[] = [];
  const precipProb: number[] = [];
  const precipMm: number[] = [];
  const snowfallCm: number[] = [];
  const weatherCode: number[] = [];
  const windSpeedKmh: number[] = [];
  const windGustKmh: number[] = [];
  const visibilityM: number[] = [];
  const temp925C: number[] = [];
  const temp850C: number[] = [];

  for (let i = 0; i < hours; i++) {
    const o = perHour(i);
    const tc = o.tempC ?? 18;
    const ws = o.windSpeedKmh ?? 12;
    timesMs.push(startMs + i * 3600_000);
    tempC.push(tc);
    precipProb.push(o.precipProb ?? 0);
    precipMm.push(o.precipMm ?? 0);
    snowfallCm.push(o.snowfallCm ?? 0);
    weatherCode.push(o.weatherCode ?? 0);
    windSpeedKmh.push(ws);
    windGustKmh.push(o.windGustKmh ?? ws);
    visibilityM.push(o.visibilityM ?? 20_000);
    temp925C.push(o.temp925C ?? tc - 3);
    temp850C.push(o.temp850C ?? tc - 7);
  }

  return {
    timesMs,
    tempC,
    precipProb,
    precipMm,
    snowfallCm,
    weatherCode,
    windSpeedKmh,
    windGustKmh,
    visibilityM,
    temp925C,
    temp850C,
  };
}

function makeRawCorridor(
  waypointSlices: TripHourlySlice[],
  opts: {
    durationSec?: number;
    distanceM?: number;
    origin?: TripEndpoint;
    destination?: TripEndpoint;
  } = {},
): TripCorridorRaw {
  const origin = opts.origin ?? { label: 'Norman, OK', lat: 35.22, lon: -97.44 };
  const destination = opts.destination ?? { label: 'Tulsa, OK', lat: 36.15, lon: -95.99 };
  const n = waypointSlices.length;
  const totalDistanceM = opts.distanceM ?? 180_000;
  const totalDurationSec = opts.durationSec ?? 7200; // 2 hours
  const geometry: Array<[number, number]> = [];
  const waypoints = waypointSlices.map((hourly, idx) => {
    const frac = n > 1 ? idx / (n - 1) : 0;
    const lat = origin.lat + (destination.lat - origin.lat) * frac;
    const lon = origin.lon + (destination.lon - origin.lon) * frac;
    geometry.push([lon, lat]);
    return {
      index: idx,
      lat,
      lon,
      distFromStartM: Math.round(frac * totalDistanceM),
      elapsedSec: Math.round(frac * totalDurationSec),
      geometryIdx: idx,
      label:
        idx === 0 ? origin.label : idx === n - 1 ? destination.label : `Leg ${idx} of ${n - 2}`,
      hourly,
    };
  });

  return {
    origin,
    destination,
    geometry,
    totalDistanceM,
    totalDurationSec,
    isEstimatedFallback: false,
    waypoints,
    fetchedAtMs: Date.now(),
  };
}

function makeOpenMeteoRouteHourly(hours = 24, tempC = 15) {
  const times = Array.from({ length: hours }, (_, i) =>
    new Date(Date.UTC(2026, 4, 10, 12 + i, 0)).toISOString().slice(0, 16),
  );
  return {
    hourly: {
      time: times,
      temperature_2m: new Array<number>(hours).fill(tempC),
      dew_point_2m: new Array<number>(hours).fill(tempC - 4),
      precipitation_probability: new Array<number>(hours).fill(15),
      precipitation: new Array<number>(hours).fill(0),
      snowfall: new Array<number>(hours).fill(0),
      weather_code: new Array<number>(hours).fill(1),
      wind_speed_10m: new Array<number>(hours).fill(20),
      wind_direction_10m: new Array<number>(hours).fill(285),
      wind_gusts_10m: new Array<number>(hours).fill(28),
      visibility: new Array<number>(hours).fill(16_000),
      temperature_925hPa: new Array<number>(hours).fill(tempC - 3),
      temperature_850hPa: new Array<number>(hours).fill(tempC - 7),
    },
  };
}

describe('weather provider — WMO codes, compass headings & location search', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('describes every WMO weather code range and unknown fallback cleanly', () => {
    expect(describeWmoCode(0)).toBe('Clear Sky');
    expect(describeWmoCode(1)).toBe('Mainly Clear');
    expect(describeWmoCode(2)).toBe('Partly Cloudy');
    expect(describeWmoCode(3)).toBe('Overcast');
    expect(describeWmoCode(45)).toBe('Fog');
    expect(describeWmoCode(48)).toBe('Fog');
    expect(describeWmoCode(51)).toBe('Drizzle');
    expect(describeWmoCode(55)).toBe('Drizzle');
    expect(describeWmoCode(56)).toBe('Freezing Drizzle');
    expect(describeWmoCode(57)).toBe('Freezing Drizzle');
    expect(describeWmoCode(61)).toBe('Rain');
    expect(describeWmoCode(65)).toBe('Rain');
    expect(describeWmoCode(66)).toBe('Freezing Rain');
    expect(describeWmoCode(67)).toBe('Freezing Rain');
    expect(describeWmoCode(71)).toBe('Snow');
    expect(describeWmoCode(77)).toBe('Snow');
    expect(describeWmoCode(80)).toBe('Rain Showers');
    expect(describeWmoCode(82)).toBe('Rain Showers');
    expect(describeWmoCode(85)).toBe('Snow Showers');
    expect(describeWmoCode(86)).toBe('Snow Showers');
    expect(describeWmoCode(95)).toBe('Thunderstorm');
    expect(describeWmoCode(96)).toBe('Severe Thunderstorm w/ Hail');
    expect(describeWmoCode(99)).toBe('Severe Thunderstorm w/ Hail');
    expect(describeWmoCode(4)).toBe('Active Weather');
    expect(describeWmoCode(-1)).toBe('Active Weather');
  });

  it('converts meteorological degrees to 16-point compass labels with wrapping & NaN safety', () => {
    expect(compassFromDeg(0)).toBe('N');
    expect(compassFromDeg(22.5)).toBe('NNE');
    expect(compassFromDeg(45)).toBe('NE');
    expect(compassFromDeg(90)).toBe('E');
    expect(compassFromDeg(135)).toBe('SE');
    expect(compassFromDeg(180)).toBe('S');
    expect(compassFromDeg(225)).toBe('SW');
    expect(compassFromDeg(270)).toBe('W');
    expect(compassFromDeg(315)).toBe('NW');
    expect(compassFromDeg(359)).toBe('N');
    expect(compassFromDeg(-90)).toBe('W');
    expect(compassFromDeg(450)).toBe('E');
    expect(compassFromDeg(Number.NaN)).toBe('N');
    expect(compassFromDeg(Number.POSITIVE_INFINITY)).toBe('N');
  });

  it('searches radar stations and geocoded places, ordering 4-letter radar IDs first and surviving network errors', async () => {
    const fetchSpy = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                id: 1,
                name: 'Denver',
                latitude: 39.739,
                longitude: -104.99,
                admin1: 'Colorado',
                country: 'US',
              },
              { id: 2, name: ' ', latitude: 0, longitude: 0 }, // blank name -> filtered
              { id: 3, name: 'Broken', latitude: Number.NaN, longitude: 10 }, // invalid lat -> filtered
            ],
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal('fetch', fetchSpy);

    // Blank query -> 0 fetches
    expect(await searchLocations('   ', SAMPLE_STATIONS)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // City name -> places before stations
    const byCity = await searchLocations('Denver', SAMPLE_STATIONS);
    expect(byCity[0].kind).toBe('place');
    expect(byCity[0].subtitle).toBe('Colorado, US');
    expect(byCity[1].kind).toBe('station');
    expect(byCity[1].id).toBe('station:KDEN');

    // 4-letter radar station code -> station match first
    const byId = await searchLocations('KDEN', SAMPLE_STATIONS);
    expect(byId[0].kind).toBe('station');
    expect(byId[0].id).toBe('station:KDEN');

    // Geocoding failure degrades cleanly to local station matches
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Promise.reject(new Error('offline'))),
    );
    const offline = await searchLocations('Oklahoma City OK', SAMPLE_STATIONS);
    expect(offline).toHaveLength(1);
    expect(offline[0].id).toBe('station:KTLX');
  });
});

describe('weather provider — fetchPointWeather normalization, caching & rate-limit cooldown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
    clearOpenMeteoCooldowns();
  });

  afterEach(() => {
    clearOpenMeteoCooldowns();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects invalid coordinates without making network calls', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(fetchPointWeather(95, -97, SAMPLE_STATIONS)).rejects.toThrow(
      'Invalid coordinates for weather lookup',
    );
    await expect(fetchPointWeather(35, 190, SAMPLE_STATIONS)).rejects.toThrow(
      'Invalid coordinates for weather lookup',
    );
    await expect(fetchPointWeather(Number.NaN, -97, SAMPLE_STATIONS)).rejects.toThrow(
      'Invalid coordinates for weather lookup',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('normalizes US point weather with NWS forecast, marine sea state, air column, pressure trend & nearest station', async () => {
    const hourlyPress = new Array<number>(26).fill(1012.5);
    hourlyPress[3] = 1010.2; // -2.3 hPa over 3h -> 'falling'

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          return new Response(
            JSON.stringify(makeOpenMeteoPointPayload({ pressure: 1012.5, hourlyPress })),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.weather.gov/points/')) {
          return new Response(
            JSON.stringify({
              properties: {
                relativeLocation: { properties: { city: 'Norman', state: 'OK' } },
                forecast: 'https://api.weather.gov/gridpoints/OUN/98,85/forecast',
              },
            }),
            { status: 200 },
          );
        }
        if (url === 'https://api.weather.gov/gridpoints/OUN/98,85/forecast') {
          return new Response(
            JSON.stringify({
              properties: {
                periods: [
                  {
                    name: 'This Afternoon',
                    startTime: '2026-05-10T12:00:00-05:00',
                    isDaytime: true,
                    temperature: 77,
                    temperatureUnit: 'F',
                    shortForecast: 'Showers Likely',
                    detailedForecast: 'Showers and thunderstorms likely after 2pm.',
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('https://marine-api.open-meteo.com/v1/marine')) {
          return new Response(
            JSON.stringify({
              current: { wave_height: 1.4, wave_direction: 180, wave_period: 7 },
              hourly: { time: ['2026-05-10T12:00'], wave_height: [1.8] },
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const wx = await fetchPointWeather(35.222, -97.439, SAMPLE_STATIONS);
    expect(wx.placeName).toBe('Norman, OK');
    expect(wx.admin).toBe('OK');
    expect(wx.temperatureC).toBe(24.5);
    expect(wx.apparentTempC).toBe(26.0);
    expect(wx.dewpointC).toBe(16.2);
    expect(wx.humidityPct).toBe(60);
    expect(wx.windSpeedKmh).toBe(18);
    expect(wx.windGustKmh).toBe(34);
    expect(wx.steeringWindKmh).toBe(62);
    expect(wx.steeringWindFromDeg).toBe(245);
    expect(wx.pressureHpa).toBe(1012.5);
    expect(wx.pressureTrend).toBe('falling');
    expect(wx.isDay).toBe(true);
    expect(wx.minutely15).toHaveLength(24);
    expect(wx.hourly).toHaveLength(24);
    expect(wx.daily).toHaveLength(10);
    expect(wx.airColumn?.length).toBeGreaterThan(0);
    expect(wx.nwsSummary?.periodName).toBe('This Afternoon');
    expect(wx.nwsPeriods).toHaveLength(1);
    expect(wx.marine?.waveHeightM).toBe(1.4);
    expect(wx.marine?.peak24hWaveM).toBe(1.8);
    expect(wx.nearestStation?.station.id).toBe('KTLX');
  });

  it('computes fallback dew point/feels-like/pressure trends, skips NWS outside US, and guards non-NWS forecast URLs', async () => {
    const requestedUrls: string[] = [];
    const risingPress = new Array<number>(26).fill(1010.0);
    risingPress[3] = 1011.5; // +1.5 hPa -> 'rising'

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        requestedUrls.push(url);
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          return new Response(
            JSON.stringify(
              makeOpenMeteoPointPayload({
                tempC: 20,
                humidity: 80,
                dewpoint: null,
                apparent: null,
                windSpeed: 22,
                windGust: null,
                pressure: null, // falls back to hourly[0] = 1010
                hourlyPress: risingPress,
                isDay: 0,
                includeAloft: false,
              }),
            ),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.weather.gov/points/')) {
          return new Response(
            JSON.stringify({
              properties: {
                relativeLocation: { properties: { city: 'Miami', state: 'FL' } },
                // Untrusted host must be ignored
                forecast: 'https://evil.example.com/forecast',
              },
            }),
            { status: 200 },
          );
        }
        return new Response('no data', { status: 404 });
      }),
    );

    // International Southern Hemisphere coordinate skips api.weather.gov completely
    const sydney = await fetchPointWeather(-33.868, 151.209, SAMPLE_STATIONS);
    expect(requestedUrls.some((u) => new URL(u).hostname === 'api.weather.gov')).toBe(false);
    expect(sydney.placeName).toBe('33.87°S, 151.21°E');
    expect(sydney.apparentTempC).toBe(20);
    expect(sydney.windGustKmh).toBe(22);
    expect(sydney.isDay).toBe(false);
    expect(sydney.pressureHpa).toBe(1010);
    expect(sydney.pressureTrend).toBe('rising');
    // Magnus-Tetens dew point for 20°C @ 80% RH ≈ 16.4°C
    expect(sydney.dewpointC).toBeGreaterThan(15.5);
    expect(sydney.dewpointC).toBeLessThan(17.2);
    expect(sydney.airColumn).toBeUndefined();

    // US point with untrusted forecast URL must NOT fetch evil.example.com
    const miami = await fetchPointWeather(25.761, -80.191, SAMPLE_STATIONS);
    expect(miami.placeName).toBe('Miami, FL');
    expect(miami.nwsSummary).toBeUndefined();
    expect(requestedUrls.some((u) => new URL(u).hostname === 'evil.example.com')).toBe(false);
  });

  it('caches point weather for 2 minutes, deduplicates concurrent calls, honors labelOverride, and enforces 429 cooldown', async () => {
    let omCalls = 0;
    let mode: 'ok' | '429' | '500' | 'empty' = 'ok';

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          omCalls++;
          if (mode === '429') {
            return new Response('too many requests', {
              status: 429,
              headers: { 'Retry-After': '45' },
            });
          }
          if (mode === '500') {
            return new Response('server error', { status: 500 });
          }
          if (mode === 'empty') {
            return new Response(JSON.stringify({}), { status: 200 });
          }
          return new Response(JSON.stringify(makeOpenMeteoPointPayload({ tempC: 10 + omCalls })), {
            status: 200,
          });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    // Concurrent calls to same 3-decimal cell deduplicate to 1 upstream fetch
    const [p1, p2] = await Promise.all([
      fetchPointWeather(48.856, 2.352, SAMPLE_STATIONS, 'Paris A'),
      fetchPointWeather(48.856, 2.352, SAMPLE_STATIONS, 'Paris B'),
    ]);
    expect(omCalls).toBe(1);
    expect(p1.placeName).toBe('Paris A');
    expect(p2.placeName).toBe('Paris B');
    expect(p1.temperatureC).toBe(11);

    // Cache hit within 2 min with new labelOverride does not refetch or mutate cached entry
    vi.advanceTimersByTime(90_000);
    const hit = await fetchPointWeather(48.856, 2.352, SAMPLE_STATIONS, 'Eiffel Tower');
    expect(omCalls).toBe(1);
    expect(hit.placeName).toBe('Eiffel Tower');

    // Expire 2-min TTL -> refetches
    vi.advanceTimersByTime(60_000);
    const refreshed = await fetchPointWeather(48.856, 2.352, SAMPLE_STATIONS);
    expect(omCalls).toBe(2);
    expect(refreshed.temperatureC).toBe(12);

    // Trigger 429 on fresh coordinate -> sets global Open-Meteo cooldown
    mode = '429';
    await expect(fetchPointWeather(51.507, -0.127, SAMPLE_STATIONS)).rejects.toThrow(
      'Unable to load weather conditions for this location',
    );
    expect(omCalls).toBe(3);
    expect(isOpenMeteoCoolingDown('forecast')).toBe(true);

    // Subsequent immediate call during cooldown throws rate-limit message with 0 fetches
    await expect(fetchPointWeather(52.52, 13.405, SAMPLE_STATIONS)).rejects.toThrow(
      'Weather service temporarily rate-limited',
    );
    expect(omCalls).toBe(3);

    // After 45s Retry-After elapses, empty payload fails cleanly
    vi.advanceTimersByTime(46_000);
    mode = 'empty';
    await expect(fetchPointWeather(52.52, 13.405, SAMPLE_STATIONS)).rejects.toThrow(
      'Unable to load weather conditions for this location',
    );
    expect(omCalls).toBe(4);

    // Network rejection fails cleanly and LRU eviction caps pointWeatherCache at 24 entries
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Promise.reject(new Error('network error'))),
    );
    await expect(fetchPointWeather(53.0, 14.0, SAMPLE_STATIONS)).rejects.toThrow(
      'Unable to load weather conditions for this location',
    );

    mode = 'ok';
    let lruCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          lruCalls++;
          return new Response(JSON.stringify(makeOpenMeteoPointPayload({ tempC: 15 })), {
            status: 200,
          });
        }
        return new Response('not found', { status: 404 });
      }),
    );
    await Promise.all(
      Array.from({ length: 26 }, (_, i) => fetchPointWeather(-10 - i * 0.5, 20.0, SAMPLE_STATIONS)),
    );
    expect(lruCalls).toBe(26);
    // First evicted coordinate (-10, 20) triggers a fresh fetch
    await fetchPointWeather(-10.0, 20.0, SAMPLE_STATIONS);
    expect(lruCalls).toBe(27);
  });
});

describe('tripCorridor — route fetching, sampling, fallback, hazard classification & optimizer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('formats durations, distances in imperial/metric, and exposes tier colors/labels', () => {
    expect(Object.keys(TIER_COLOR)).toHaveLength(6);
    expect(Object.keys(TIER_LABEL)).toHaveLength(6);
    expect(TIER_LABEL.ice).toBe('Ice Risk');

    expect(formatTripDuration(0)).toBe('1m');
    expect(formatTripDuration(300)).toBe('5m');
    expect(formatTripDuration(3600)).toBe('1h');
    expect(formatTripDuration(5400)).toBe('1h 30m');

    expect(formatTripDistance(50_000, 'imperial')).toBe('31.1 mi');
    expect(formatTripDistance(250_000, 'imperial')).toBe('155 mi');
    expect(formatTripDistance(50_000, 'metric')).toBe('50.0 km');
    expect(formatTripDistance(250_000, 'metric')).toBe('250 km');
  });

  it('rejects invalid coordinates and degenerate < 1 km routes', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchSpy);

    const norman: TripEndpoint = { label: 'Norman', lat: 35.222, lon: -97.439 };
    await expect(
      fetchTripCorridor({ label: 'Bad', lat: Number.NaN, lon: -97 }, norman),
    ).rejects.toThrow('Invalid origin or destination coordinates');
    await expect(fetchTripCorridor(norman, { ...norman, lat: 35.223 })).rejects.toThrow(
      'at least 1 mile / 1 km away',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches OSRM geometry + batched Open-Meteo forecasts, caches for 15 min, and scales waypoint density by distance', async () => {
    let osrmCalls = 0;
    let omCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://router.project-osrm.org/route/v1/driving/')) {
          osrmCalls++;
          return new Response(
            JSON.stringify({
              code: 'Ok',
              routes: [
                {
                  distance: 182_000,
                  duration: 6_600,
                  geometry: {
                    type: 'LineString',
                    coordinates: [
                      [-97.44, 35.22],
                      [-96.9, 35.55],
                      ['bad', 'coord'], // malformed entry filtered cleanly
                      [-96.4, 35.88],
                      [-95.99, 36.15],
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          omCalls++;
          // Verify batched lat/lon list has 6 waypoints for 182 km route (160 <= km < 260 -> 6)
          const parsed = new URL(url);
          const count = (parsed.searchParams.get('latitude') ?? '').split(',').length;
          return new Response(
            JSON.stringify(
              Array.from({ length: count }, (_, i) => makeOpenMeteoRouteHourly(24, 15 + i)),
            ),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const origin: TripEndpoint = { label: 'Norman, OK', lat: 35.22, lon: -97.44 };
    const dest: TripEndpoint = { label: 'Tulsa, OK', lat: 36.15, lon: -95.99 };
    const raw = await fetchTripCorridor(origin, dest);

    expect(osrmCalls).toBe(1);
    expect(omCalls).toBe(1);
    expect(raw.isEstimatedFallback).toBe(false);
    expect(raw.geometry).toHaveLength(4);
    expect(raw.totalDistanceM).toBe(182_000);
    expect(raw.totalDurationSec).toBe(6_600);
    expect(raw.waypoints).toHaveLength(6);
    expect(raw.waypoints[0].label).toBe('Norman, OK');
    expect(raw.waypoints[0].distFromStartM).toBe(0);
    expect(raw.waypoints[0].elapsedSec).toBe(0);
    expect(raw.waypoints[1].label).toBe('Leg 1 of 4');
    expect(raw.waypoints[5].label).toBe('Tulsa, OK');
    expect(raw.waypoints[5].distFromStartM).toBe(182_000);
    expect(raw.waypoints[5].elapsedSec).toBe(6_600);
    expect(raw.waypoints[0].hourly.timesMs).toHaveLength(24);
    expect(raw.waypoints[5].hourly.tempC[0]).toBe(20);

    // Cache hit within 15 min reuses bundle and updates endpoint labels
    vi.advanceTimersByTime(10 * 60 * 1000);
    const cached = await fetchTripCorridor(
      { ...origin, label: 'Home' },
      { ...dest, label: 'Downtown Tulsa' },
    );
    expect(osrmCalls).toBe(1);
    expect(omCalls).toBe(1);
    expect(cached.waypoints[0].label).toBe('Home');
    expect(cached.waypoints[5].label).toBe('Downtown Tulsa');

    // Expire 15-min cache -> refetches
    vi.advanceTimersByTime(6 * 60 * 1000);
    await fetchTripCorridor(origin, dest);
    expect(osrmCalls).toBe(2);
    expect(omCalls).toBe(2);
  });

  it('falls back to straight-line route on OSRM error or >4500 km distance, supports single-object forecast, and propagates errors', async () => {
    let osrmCalls = 0;
    let omMode: 'single-object' | '500' | 'empty' = 'single-object';

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://router.project-osrm.org/')) {
          osrmCalls++;
          return new Response('OSRM down', { status: 503 });
        }
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          if (omMode === '500') return new Response('err', { status: 500 });
          if (omMode === 'empty') return new Response('null', { status: 200 });
          return new Response(JSON.stringify(makeOpenMeteoRouteHourly(12, 12)), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    // Short 20 km trip with OSRM 503 -> straight-line fallback with 3 waypoints
    const shortTrip = await fetchTripCorridor(
      { label: 'A', lat: 32.776, lon: -96.797 },
      { label: 'B', lat: 32.95, lon: -96.797 },
    );
    expect(osrmCalls).toBe(1);
    expect(shortTrip.isEstimatedFallback).toBe(true);
    expect(shortTrip.waypoints).toHaveLength(3);
    expect(shortTrip.waypoints[0].hourly.tempC[0]).toBe(12);

    // Transoceanic NYC -> London (> 4,500 km) skips OSRM altogether -> 9 waypoints
    const oceanic = await fetchTripCorridor(
      { label: 'NYC', lat: 40.712, lon: -74.006 },
      { label: 'London', lat: 51.507, lon: -0.127 },
    );
    expect(osrmCalls).toBe(1);
    expect(oceanic.isEstimatedFallback).toBe(true);
    expect(oceanic.waypoints).toHaveLength(9);

    // Open-Meteo 500 & empty JSON errors
    omMode = '500';
    await expect(
      fetchTripCorridor(
        { label: 'X', lat: 30.0, lon: -97.0 },
        { label: 'Y', lat: 30.5, lon: -97.0 },
      ),
    ).rejects.toThrow('Unable to load weather forecast along this route right now.');

    omMode = 'empty';
    await expect(
      fetchTripCorridor(
        { label: 'X', lat: 30.0, lon: -97.0 },
        { label: 'Y', lat: 30.5, lon: -97.0 },
      ),
    ).rejects.toThrow('Forecast response along route was empty.');

    // Aborting during OSRM fetch throws AbortError cleanly
    const ctrl = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        ctrl.abort();
        throw new Error('aborted');
      }),
    );
    await expect(
      fetchTripCorridor(
        { label: 'AbortA', lat: 28.0, lon: -81.0 },
        { label: 'AbortB', lat: 28.6, lon: -81.0 },
        ctrl.signal,
      ),
    ).rejects.toThrow('Aborted');
  });

  it('classifies all corridor hazard tiers (clear, rain, wind, dense fog, heavy-rain/storm, snow, warm-nose ice, freezing rain) & builds segments', () => {
    const startMs = Date.UTC(2026, 4, 10, 12, 0, 0);

    // 1. Clear corridor
    const clearRaw = makeRawCorridor([
      makeHourlySlice(startMs, 6),
      makeHourlySlice(startMs, 6),
      makeHourlySlice(startMs, 6),
    ]);
    const clearEval = evaluateTripCorridor(clearRaw, startMs, [], 'imperial');
    expect(clearEval.worstTier).toBe('clear');
    expect(clearEval.headline).toContain('Clear corridor across the 2h drive');
    expect(clearEval.recommendation).toBeNull();
    expect(clearEval.segments).toHaveLength(2);
    expect(clearEval.segments.every((s) => s.tier === 'clear')).toBe(true);

    // 2. Rain, High Crosswinds, Dense Fog, Thunderstorm, Snow, Warm-Nose Ice, Freezing Rain
    const mixedRaw = makeRawCorridor(
      [
        // wp 0: clear -> rain chance (precipProb=45 -> 'Chance of Rain')
        makeHourlySlice(startMs, 8, () => ({ precipProb: 45, weatherCode: 2 })),
        // wp 1: high crosswinds (gust=72 -> 'High Crosswinds')
        makeHourlySlice(startMs, 8, () => ({ windGustKmh: 72, windSpeedKmh: 45 })),
        // wp 2: dense fog (visibility=500m -> tier 'heavy-rain', label 'Dense Fog')
        makeHourlySlice(startMs, 8, () => ({ visibilityM: 500, weatherCode: 45 })),
        // wp 3: thunderstorm (code 95 -> tier 'heavy-rain', label 'Thunderstorm')
        makeHourlySlice(startMs, 8, () => ({ weatherCode: 95, precipMm: 3.0, precipProb: 80 })),
        // wp 4: snow (code 73 -> tier 'snow', label 'Snow')
        makeHourlySlice(startMs, 8, () => ({
          tempC: -2,
          temp925C: -5,
          temp850C: -8,
          weatherCode: 73,
          snowfallCm: 1.5,
        })),
        // wp 5: warm-nose ice aloft (tempC=0, temp850C=+2.5, precipMm=0.8 -> 'Ice / Warm Nose')
        makeHourlySlice(startMs, 8, () => ({
          tempC: 0.0,
          temp925C: 0.5,
          temp850C: 2.5,
          precipMm: 0.8,
          weatherCode: 61,
        })),
        // wp 6: freezing rain WMO 66 -> 'Freezing Rain'
        makeHourlySlice(startMs, 8, () => ({
          tempC: -1.0,
          weatherCode: 66,
          precipMm: 1.0,
          precipProb: 90,
        })),
      ],
      { durationSec: 6 * 3600 },
    );

    const mixedEval = evaluateTripCorridor(mixedRaw, startMs, [], 'imperial');
    expect(mixedEval.waypoints.map((w) => [w.tier, w.conditionLabel])).toEqual([
      ['rain', 'Chance of Rain'],
      ['wind', 'High Crosswinds'],
      ['heavy-rain', 'Dense Fog'],
      ['heavy-rain', 'Thunderstorm'],
      ['snow', 'Snow'],
      ['ice', 'Ice / Warm Nose'],
      ['ice', 'Freezing Rain'],
    ]);
    expect(mixedEval.waypoints[5].hasWarmNoseIce).toBe(true);
    expect(mixedEval.waypoints[6].hasWarmNoseIce).toBe(true);
    // Tie between wp 5 (prob 0) and wp 6 (prob 90) both 'ice' -> wp 6 (destination) wins!
    expect(mixedEval.worstTier).toBe('ice');
    expect(mixedEval.headline).toContain('Freezing Rain near Tulsa, OK');
    // Segment 0 connects rain (1) -> wind (2) => segment tier is wind
    expect(mixedEval.segments[0].tier).toBe('wind');
    expect(mixedEval.segments[0].color).toBe(TIER_COLOR.wind);

    // Mid-hour interpolation and empty hourly slice resilience
    const interpRaw = makeRawCorridor(
      [
        // Empty hourly slice -> safe clear defaults
        makeHourlySlice(startMs, 0),
        // Hour 0: 10°C clear, Hour 1: 20°C rain (code 61, 2 mm) -> at +30m expects 15°C, 1 mm, code 61
        makeHourlySlice(startMs, 2, (h) =>
          h === 0
            ? { tempC: 10, precipMm: 0, weatherCode: 0 }
            : { tempC: 20, precipMm: 2, weatherCode: 61 },
        ),
      ],
      { durationSec: 1800 }, // 30 min
    );
    const interpEval = evaluateTripCorridor(interpRaw, startMs, [], 'metric');
    expect(interpEval.waypoints[0].tier).toBe('clear');
    expect(interpEval.waypoints[1].tempC).toBeCloseTo(15, 5);
    expect(interpEval.waypoints[1].precipMm).toBeCloseTo(1, 5);
    expect(interpEval.waypoints[1].weatherCode).toBe(61);
  });

  it('intersects live alerts along waypoints within 12h departure window and recommends optimal departure delay', () => {
    const startMs = Date.UTC(2026, 4, 10, 12, 0, 0);
    // Heavy rain for hours 0..2, completely dry from hour 3 onward -> optimizer should recommend +3h!
    const clearingSlice = makeHourlySlice(startMs, 20, (h) =>
      h < 3 ? { precipMm: 4.5, precipProb: 90, weatherCode: 95 } : { precipMm: 0, precipProb: 5 },
    );
    const raw = makeRawCorridor([clearingSlice, clearingSlice, clearingSlice], {
      durationSec: 2 * 3600,
    });

    const activeAlert: WeatherAlertFeature = {
      id: 'svr-corridor-1',
      event: 'Severe Thunderstorm Warning',
      severity: 'Severe',
      urgency: 'Immediate',
      certainty: 'Observed',
      headline: 'Severe Thunderstorm Warning along I-44',
      description: 'Damaging gusts',
      instruction: null,
      areaDesc: 'Central OK',
      senderName: 'NWS Norman',
      onset: new Date(startMs).toISOString(),
      expires: new Date(startMs + 3 * 3600_000).toISOString(),
      categoryColor: '#f59e0b',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-98.0, 35.0],
            [-95.5, 35.0],
            [-95.5, 36.5],
            [-98.0, 36.5],
            [-98.0, 35.0],
          ],
        ],
      },
    };
    const expiredBeforeArrival: WeatherAlertFeature = {
      ...activeAlert,
      id: 'expired-early',
      expires: new Date(startMs - 45 * 60_000).toISOString(),
    };

    const evaluated = evaluateTripCorridor(
      raw,
      startMs,
      [activeAlert, expiredBeforeArrival],
      'imperial',
    );
    // Deduplicated across all 3 waypoints; expired alert filtered out
    expect(evaluated.intersectingAlerts.map((a) => a.id)).toEqual(['svr-corridor-1']);
    expect(evaluated.worstTier).toBe('heavy-rain');
    expect(evaluated.headline).toContain('Thunderstorm at departure');

    // Departure optimizer finds dry corridor at +3h
    expect(evaluated.recommendation).not.toBeNull();
    expect(evaluated.recommendation?.bestOffsetHours).toBe(3);
    expect(evaluated.recommendation?.bestScore).toBeLessThanOrEqual(6);
    expect(evaluated.recommendation?.summary).toContain('(+3h) for a dry corridor');

    // Departing > 12h in the future skips live alert intersection
    const futureEval = evaluateTripCorridor(
      raw,
      startMs + 13 * 3600_000,
      [activeAlert],
      'imperial',
    );
    expect(futureEval.intersectingAlerts).toEqual([]);

    // Partial improvement (heavy storm -> light rain, score > 6 but <= 0.62 * currentScore)
    const partialSlice = makeHourlySlice(startMs, 20, (h) =>
      h < 2
        ? { precipMm: 6.0, precipProb: 95, weatherCode: 95 }
        : { precipMm: 0.3, precipProb: 45, weatherCode: 61 },
    );
    const partialEval = evaluateTripCorridor(
      makeRawCorridor([partialSlice, partialSlice], { durationSec: 3600 }),
      startMs,
      [],
      'imperial',
    );
    expect(partialEval.recommendation).not.toBeNull();
    expect(partialEval.recommendation?.summary).toContain('to avoid the worst weather');

    // Extended 7-day horizon (departing +60h out) flags isExtendedHorizon and scans up to +24h offsets
    const longSlice = makeHourlySlice(startMs, 168, (h) =>
      h >= 58 && h < 76
        ? { precipMm: 5.5, snowfallCm: 4.0, precipProb: 90, weatherCode: 75, tempC: -4 }
        : { precipMm: 0, snowfallCm: 0, precipProb: 10, weatherCode: 1, tempC: -2 },
    );
    const extendedEval = evaluateTripCorridor(
      makeRawCorridor([longSlice, longSlice], { durationSec: 3600 }),
      startMs + 60 * 3600_000,
      [],
      'imperial',
    );
    expect(extendedEval.isExtendedHorizon).toBe(true);
    expect(extendedEval.recommendation?.bestOffsetHours).toBe(18);
    expect(extendedEval.waypoints[0].temp850C).toBeCloseTo(-11, 1);
    expect(extendedEval.waypoints[0].temp925C).toBeCloseTo(-7, 1);

    // Dew point & circular wind direction interpolation when present
    const richSlice = makeHourlySlice(startMs, 6, () => ({ tempC: 2 }));
    richSlice.dewpointC = [0, -2, -2, -2, -2, -2];
    richSlice.windDirectionDeg = [350, 10, 10, 10, 10, 10];
    const richEval = evaluateTripCorridor(
      makeRawCorridor([richSlice, richSlice], { durationSec: 3600 }),
      startMs + 1800_000,
      [],
      'imperial',
    );
    expect(richEval.waypoints[0].dewpointC).toBeCloseTo(-1, 1);
    expect(richEval.waypoints[0].windDirectionDeg).toBeCloseTo(0, 0);
  });

  it('fetches, caches, groups, and throttles 7-day extended surface hourly forecasts cleanly', async () => {
    clearRegisteredLazyCaches();
    clearOpenMeteoCooldowns();

    expect(getCachedExtendedHourly(Number.NaN, -75)).toBeNull();
    expect(await fetchExtendedHourlyForecast(99, -75)).toBeNull();

    const times = Array.from({ length: 48 }, (_, h) => {
      const dt = new Date(Date.UTC(2026, 11, 28, h, 0, 0));
      return dt.toISOString().slice(0, 16);
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          hourly: {
            time: times,
            temperature_2m: times.map((_, i) => -2 + (i % 6)),
            apparent_temperature: times.map((_, i) => -6 + (i % 6)),
            dew_point_2m: times.map(() => -4),
            relative_humidity_2m: times.map(() => 84),
            precipitation_probability: times.map((_, i) => (i === 12 ? 90 : 20)),
            precipitation: times.map((_, i) => (i === 12 ? 3.2 : 0)),
            snowfall: times.map((_, i) => (i === 12 ? 2.5 : 0)),
            weather_code: times.map((_, i) => (i === 12 ? 73 : 3)),
            wind_speed_10m: times.map(() => 22),
            wind_direction_10m: times.map(() => 310),
            wind_gusts_10m: times.map(() => 38),
            pressure_msl: times.map(() => 1009.4),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    // Concurrent calls deduplicate to a single upstream fetch
    const [a, b] = await Promise.all([
      fetchExtendedHourlyForecast(43.82, -75.65),
      fetchExtendedHourlyForecast(43.82, -75.65),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(48);
    expect(b).toEqual(a);
    expect(a?.[12]).toMatchObject({
      tempC: -2,
      apparentTempC: -6,
      humidityPct: 84,
      precipProb: 90,
      precipMm: 3.2,
      snowfallCm: 2.5,
      weatherCode: 73,
      windSpeedKmh: 22,
      windDirectionDeg: 310,
      windGustKmh: 38,
      pressureHpa: 1009.4,
    });

    // Cached hit returns immediately without refetching
    expect(getCachedExtendedHourly(43.82, -75.65)).toHaveLength(48);
    expect(await fetchExtendedHourlyForecast(43.82, -75.65)).toHaveLength(48);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Grouping splits cleanly by YYYY-MM-DD
    const grouped = groupHourlyByDate(a ?? []);
    expect(grouped.get('2026-12-28')).toHaveLength(24);
    expect(grouped.get('2026-12-29')).toHaveLength(24);

    // Cache clearer wipes cache; 429 records Open-Meteo cooldown
    clearRegisteredLazyCaches();
    expect(getCachedExtendedHourly(43.82, -75.65)).toBeNull();
    fetchMock.mockResolvedValueOnce(
      new Response('Too many requests', { status: 429, headers: { 'Retry-After': '30' } }),
    );
    expect(await fetchExtendedHourlyForecast(43.82, -75.65)).toBeNull();
    expect(isOpenMeteoCoolingDown('forecast')).toBe(true);
    // Subsequent call during cooldown skips network
    expect(await fetchExtendedHourlyForecast(43.82, -75.65)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    clearOpenMeteoCooldowns();
  });
});
