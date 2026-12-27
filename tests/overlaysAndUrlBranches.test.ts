import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AirMonitorObservation, UnitPreferences } from '../src/types/radar';
import {
  IMPERIAL_UNIT_PREFS,
  METRIC_UNIT_PREFS,
  detectUnitPreset,
  formatPressureHpa,
  formatTempDeg,
  formatTempWithUnit,
  formatWindSpeedKmh,
  formatWindSpeedKt,
  loadUnitPreferences,
  saveUnitPreferences,
  summarizeUnitPreferences,
  windUnitLabel,
} from '../src/utils/units';
import {
  copyTextToClipboard,
  parseUrlHash,
  serializeUrlHash,
  type ShareableAppState,
} from '../src/utils/urlState';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function getRequestUrl(input: string | URL | Request): URL {
  if (typeof input === 'string') return new URL(input);
  if (input instanceof URL) return input;
  return new URL(input.url);
}

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn<(key: string) => string | null>((k) => store.get(k) ?? null),
    setItem: vi.fn<(key: string, value: string) => void>((k, v) => {
      store.set(k, v);
    }),
    removeItem: vi.fn<(key: string) => void>((k) => {
      store.delete(k);
    }),
    store,
  };
}

function makeAqGridPayload(aqiVal: number) {
  return Array.from({ length: 77 }, () => ({
    hourly: { us_aqi: [aqiVal], pm2_5: [12], uv_index: [3] },
  }));
}

function makeHourlyAccum(hours: number, precipVal: number, snowVal: number, withZulu = false) {
  const start = Date.UTC(2026, 11, 24, 0, 0, 0);
  const time: string[] = [];
  const precipitation: Array<number | null> = [];
  const snow_depth: Array<number | null> = [];
  for (let i = 0; i < hours; i++) {
    const iso = new Date(start + i * 3_600_000).toISOString();
    time.push(withZulu ? iso : iso.slice(0, 16));
    precipitation.push(precipVal);
    snow_depth.push(snowVal);
  }
  return { hourly: { time, precipitation, snow_depth } };
}

function makeDefaultShareableState(overrides: Partial<ShareableAppState> = {}): ShareableAppState {
  return {
    camera: { center: [-73.17, 40.26], zoom: 6.5, bearing: 0, pitch: 0 },
    basemap: 'vector',
    view3D: false,
    terrainExaggeration: 1.35,
    buildings3D: true,
    stormRelief3D: true,
    estimatedRelief3D: false,
    proMode: false,
    windEnabled: false,
    windAltitude: '10m',
    isobarsEnabled: false,
    frontsEnabled: false,
    metarsEnabled: false,
    airQualityMode: 'off',
    precipAccumMode: 'off',
    tropicalEnabled: false,
    wavesEnabled: false,
    tempEnabled: false,
    tempField: 'temp',
    futureEnabled: false,
    overlays: {
      satellite: 'off',
      nwsAlerts: true,
      spcOutlook: false,
      stormReports: false,
      stormTracks: false,
      lightning: false,
      radarDomes: true,
      rangeRings: true,
    },
    compositeMode: 'unified',
    winterPrecip: true,
    palette: 'atmospheric',
    minDbz: 0,
    stormBloom: false,
    liquidFlow: true,
    selectedStationId: null,
    selectedStationType: null,
    selectedMoment: 'REF',
    selectedElevationDeg: 0.5,
    splitView: false,
    secondaryMoment: 'VEL',
    volumetric3D: false,
    volCutoffDbz: 15,
    volExaggeration: 2.2,
    volDensity: 1.1,
    tdwrProduct: 'bref1',
    selectedPin: null,
    ...overrides,
  };
}

describe('airQuality provider uncovered branches', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('covers pollutant formatting edge cases, exact AQI/UV boundaries, grid parsing, coverage & bilinear sampling', async () => {
    const aq = await import('../src/providers/airQuality');

    expect(aq.formatPollutantAmount('pm25', Number.NaN)).toBe('—');
    expect(aq.formatPollutantAmount('pm10', -1)).toBe('—');
    expect(aq.formatPollutantAmount('ozone', Number.POSITIVE_INFINITY)).toBe('—');
    expect(aq.formatPollutantAmount('pm10', 0.5)).toBe('Under 1 µg/m³');
    expect(aq.formatPollutantAmount('pm10', 22.6)).toBe('23 µg/m³');

    expect(aq.classifyUsAqi(0).shortLabel).toBe('Good');
    expect(aq.classifyUsAqi(50).shortLabel).toBe('Good');
    expect(aq.classifyUsAqi(51).shortLabel).toBe('Mod');
    expect(aq.classifyUsAqi(100).shortLabel).toBe('Mod');
    expect(aq.classifyUsAqi(101).shortLabel).toBe('USG');
    expect(aq.classifyUsAqi(150).shortLabel).toBe('USG');
    expect(aq.classifyUsAqi(151).shortLabel).toBe('Unhealthy');
    expect(aq.classifyUsAqi(200).shortLabel).toBe('Unhealthy');
    expect(aq.classifyUsAqi(201).shortLabel).toBe('V. Unhlth');
    expect(aq.classifyUsAqi(300).shortLabel).toBe('V. Unhlth');
    expect(aq.classifyUsAqi(301).shortLabel).toBe('Hazard');
    expect(aq.classifyUsAqi(500).shortLabel).toBe('Hazard');

    expect(aq.classifyUvIndex(0).shortLabel).toBe('Low');
    expect(aq.classifyUvIndex(3).shortLabel).toBe('Mod');
    expect(aq.classifyUvIndex(6).shortLabel).toBe('High');
    expect(aq.classifyUvIndex(8).shortLabel).toBe('V. High');
    expect(aq.classifyUvIndex(11).shortLabel).toBe('Extreme');

    const now = Date.now();
    const emptyGrid = aq.parseAirQualityGridResponse(
      null,
      { west: -10, south: 10, east: 10, north: 20, cols: 2, rows: 2 },
      now,
    );
    expect(emptyGrid.hasData).toBe(false);
    expect(
      aq.airQualityGridCoversViewport(null, { west: -5, south: 12, east: 5, north: 18 }, now),
    ).toBe(false);
    expect(
      aq.airQualityGridCoversViewport(emptyGrid, { west: -5, south: 12, east: 5, north: 18 }, now),
    ).toBe(false);
    expect(aq.sampleAirQualityAt(null, 15, 0, 0)).toBeNull();
    expect(aq.sampleAirQualityAt(emptyGrid, 15, 0, 0)).toBeNull();
    expect(aq.buildAirQualityLabelsGeoJson(null, 'aqi', 0).features).toEqual([]);
    expect(aq.buildAirQualityLabelsGeoJson(emptyGrid, 'uv', 0).features).toEqual([]);

    // Single object (non-array) with negative clamped values and UV-only points
    const singleGrid = aq.parseAirQualityGridResponse(
      { hourly: { us_aqi: [-5, 40], pm2_5: [-2, 10], uv_index: [-1, 5.5] } },
      { west: 170, south: 30, east: 180, north: 40, cols: 2, rows: 2 },
      now,
    );
    expect(singleGrid.hasData).toBe(true);
    expect(singleGrid.usAqi[0]).toBe(0);
    expect(singleGrid.pm25[0]).toBe(0);
    expect(singleGrid.uvIndex[0]).toBe(0);

    // Expired grid
    expect(
      aq.airQualityGridCoversViewport(
        singleGrid,
        { west: 172, south: 32, east: 178, north: 38 },
        now + 30 * 60_000,
      ),
    ).toBe(false);
    // Out-of-bounds south/north
    expect(
      aq.airQualityGridCoversViewport(
        singleGrid,
        { west: 172, south: 20, east: 178, north: 38 },
        now,
      ),
    ).toBe(false);
    expect(
      aq.airQualityGridCoversViewport(
        singleGrid,
        { west: 172, south: 32, east: 178, north: 50 },
        now,
      ),
    ).toBe(false);
    // Coarse grid rejected when zoomed way in
    expect(
      aq.airQualityGridCoversViewport(
        singleGrid,
        { west: 174, south: 34, east: 175, north: 35 },
        now,
      ),
    ).toBe(false);
    // Antimeridian shift coverage
    expect(
      aq.airQualityGridCoversViewport(
        singleGrid,
        { west: -188, south: 32, east: -182, north: 38 },
        now,
      ),
    ).toBe(true);

    // Global grid always covers longitude
    const globalGrid = aq.parseAirQualityGridResponse(
      [
        { hourly: { uv_index: [0.2, 6.4] } },
        {},
        { hourly: { us_aqi: [null, null], uv_index: [null, null] } },
        { hourly: { uv_index: [3.2, 8.1] } },
      ],
      { west: -180, south: -50, east: 180, north: 50, cols: 2, rows: 2 },
      now,
    );
    expect(globalGrid.hasData).toBe(true);
    expect(
      aq.airQualityGridCoversViewport(
        globalGrid,
        { west: -170, south: -40, east: 170, north: 40 },
        now,
      ),
    ).toBe(true);

    // Out-of-bounds sampling and partial-NaN weight cutoff
    expect(aq.sampleAirQualityAt(singleGrid, 25, 175, 0)).toBeNull();
    expect(aq.sampleAirQualityAt(singleGrid, 35, 160, 0)).toBeNull();
    // Near (39.9, 179.9) where the only finite corner is (30, 170) -> wSum <= 0.05 -> null
    expect(aq.sampleAirQualityAt(singleGrid, 39.9, 179.9, 0)).toBeNull();
    // Antimeridian wrapped sample near finite corner (30, 170) at hour clamped to 1
    const wrapped = aq.sampleAirQualityAt(singleGrid, 31, -189, 1);
    expect(wrapped?.usAqi).toBeCloseTo(40, 1);
    expect(wrapped?.uvIndex).toBeCloseTo(5.5, 1);
    // Hour clamping negative and > max
    expect(aq.sampleAirQualityAt(singleGrid, 31, 171, -5)?.usAqi).toBeCloseTo(0, 1);
    expect(aq.sampleAirQualityAt(singleGrid, 31, 171, 99)).toBeNull();

    // UV labels skip val < 0.5 and NaN; AQI labels skip NaN (globalGrid has all-NaN usAqi); lon=180 hits wrapLon180
    const uvLabels0 = aq.buildAirQualityLabelsGeoJson(globalGrid, 'uv', 0);
    expect(uvLabels0.features).toHaveLength(0);
    expect(aq.buildAirQualityLabelsGeoJson(globalGrid, 'aqi', 0).features).toHaveLength(0);
    const uvLabels1 = aq.buildAirQualityLabelsGeoJson(globalGrid, 'uv', 1);
    expect(uvLabels1.features).toHaveLength(1);
    expect(uvLabels1.features[0]?.properties?.label).toBe('UV 6.4');

    const grid3x3 = aq.parseAirQualityGridResponse(
      Array.from({ length: 9 }, () => ({ hourly: { us_aqi: [45], uv_index: [4.2] } })),
      { west: 170, south: 30, east: 180, north: 40, cols: 3, rows: 3 },
      now,
    );
    const aqiLabels = aq.buildAirQualityLabelsGeoJson(grid3x3, 'aqi', 0);
    const coords = aqiLabels.features.map((f) => (f.geometry as GeoJSON.Point).coordinates[0]);
    expect(coords).toContain(180);
  });

  it('fetches, caches, dedupes, evicts LRU, and handles errors for Open-Meteo AQ grids', async () => {
    const aq = await import('../src/providers/airQuality');

    let resolveDeferred!: (res: Response) => void;
    const deferredPromise = new Promise<Response>((resolve) => {
      resolveDeferred = resolve;
    });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce((input) => {
        const parsed = getRequestUrl(input);
        expect(parsed.hostname).toBe('air-quality-api.open-meteo.com');
        expect(parsed.searchParams.get('hourly')).toBe('us_aqi,pm2_5,uv_index');
        return deferredPromise;
      })
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('not-json', { status: 200 }));

    vi.stubGlobal('fetch', fetchMock);

    // Concurrent in-flight deduplication
    const vpSmall = { west: -120, south: 34, east: -117, north: 36 };
    const p1 = aq.fetchAirQualityGrid(vpSmall);
    const p2 = aq.fetchAirQualityGrid(vpSmall);
    resolveDeferred(jsonResponse(makeAqGridPayload(55)));
    const [g1, g2] = await Promise.all([p1, p2]);
    expect(g1).toBe(g2);
    expect(g1.hasData).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Cache hit within TTL
    const gCached = await aq.fetchAirQualityGrid(vpSmall);
    expect(gCached).toBe(g1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // HTTP 429 throws and cleans up inflightGrids
    const vpErr = { west: -90, south: 30, east: -75, north: 40 };
    await expect(aq.fetchAirQualityGrid(vpErr)).rejects.toThrow('Air Quality HTTP 429');

    // Malformed JSON -> hasData false -> not cached
    const gMalformed = await aq.fetchAirQualityGrid(vpErr);
    expect(gMalformed.hasData).toBe(false);

    // Exercise all resolveQuantStep buckets, global/NaN viewport, TTL expiry, and MAX_GRID_CACHE eviction (>12)
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(makeAqGridPayload(65))));
    // span <= 25 (0.5), <= 60 (1.0), > 60 (2.0), global/NaN
    await aq.fetchAirQualityGrid({ west: -100, south: 25, east: -80, north: 40 });
    await aq.fetchAirQualityGrid({ west: -110, south: 20, east: -70, north: 50 });
    await aq.fetchAirQualityGrid({ west: -130, south: 10, east: -50, north: 60 });
    const globalRes = await aq.fetchAirQualityGrid({
      west: -180,
      south: Number.NaN,
      east: 180,
      north: Number.NaN,
    });
    expect(globalRes.west).toBe(-180);
    expect(globalRes.east).toBe(180);

    // Push past MAX_GRID_CACHE = 12 to trigger oldest key eviction
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        aq.fetchAirQualityGrid({
          west: -120 + i * 5,
          south: 30 + i * 2,
          east: -118 + i * 5,
          north: 32 + i * 2,
        }),
      ),
    );

    // Advance past 25m TTL -> cache expires and re-fetches
    const callsBeforeExpiry = fetchMock.mock.calls.length;
    vi.advanceTimersByTime(26 * 60_000);
    const refreshed = await aq.fetchAirQualityGrid(vpSmall);
    expect(refreshed).not.toBe(g1);
    expect(fetchMock.mock.calls.length).toBe(callsBeforeExpiry + 1);
  });

  it('covers smoke plume tiers, caching, in-flight dedupe, and stale fallback on failure', async () => {
    const aq = await import('../src/providers/airQuality');

    expect(aq.parseSmokePlumesGeoJson(null).features).toEqual([]);
    const polyGeom: GeoJSON.Polygon = {
      type: 'Polygon',
      coordinates: [
        [
          [-120, 35],
          [-119, 35],
          [-119, 36],
          [-120, 35],
        ],
      ],
    };
    const multiPolyGeom: GeoJSON.MultiPolygon = {
      type: 'MultiPolygon',
      coordinates: [polyGeom.coordinates],
    };
    const parsedPlumes = aq.parseSmokePlumesGeoJson({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [-120, 35] }, properties: {} },
        { type: 'Feature', geometry: polyGeom, properties: null },
        {
          type: 'Feature',
          geometry: polyGeom,
          properties: { smoke_classdesc: '63 - 158', todate: 5000 },
        },
        {
          type: 'Feature',
          geometry: multiPolyGeom,
          properties: { smoke_classdesc: '3-25', todate: 2000 },
        },
        {
          type: 'Feature',
          geometry: polyGeom,
          properties: { smoke_classdesc: '63-158', todate: 2000 },
        },
        {
          type: 'Feature',
          geometry: polyGeom,
          properties: { smoke_classdesc: '158+', todate: 2000 },
        },
      ],
    });
    expect(parsedPlumes.features.map((f) => f.properties?.tier)).toEqual([1, 3, 4]);

    // No todate at all -> keeps valid smoke polygons
    const noDatePlumes = aq.parseSmokePlumesGeoJson({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: polyGeom, properties: { smoke_classdesc: '3 - 25' } },
        { type: 'Feature', geometry: polyGeom, properties: { smoke_classdesc: '25-63' } },
      ],
    });
    expect(noDatePlumes.features.map((f) => f.properties?.tier)).toEqual([1, 2]);

    const smokeFc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: polyGeom,
          properties: { smoke_classdesc: '25 - 63', todate: 1 },
        },
      ],
    };
    let resolveSmoke!: (res: Response) => void;
    const smokeDeferred = new Promise<Response>((resolve) => {
      resolveSmoke = resolve;
    });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('fail', { status: 500 }))
      .mockRejectedValueOnce(new Error('network down'))
      .mockImplementationOnce((input) => {
        expect(getRequestUrl(input).hostname).toBe('services9.arcgis.com');
        return smokeDeferred;
      })
      .mockResolvedValueOnce(new Response('fail', { status: 503 }))
      .mockRejectedValueOnce(new Error('offline'));

    vi.stubGlobal('fetch', fetchMock);

    // Cold failures return null
    expect(await aq.fetchNoaaSmokePlumes()).toBeNull();
    expect(await aq.fetchNoaaSmokePlumes()).toBeNull();

    // Concurrent in-flight dedupe & success
    const s1 = aq.fetchNoaaSmokePlumes();
    const s2 = aq.fetchNoaaSmokePlumes();
    resolveSmoke(jsonResponse(smokeFc));
    const [r1, r2] = await Promise.all([s1, s2]);
    expect(r1).toBe(r2);
    expect(r1?.features).toHaveLength(1);

    // Cache hit within 20m TTL
    expect(await aq.fetchNoaaSmokePlumes()).toBe(r1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // After TTL expiry, HTTP error and thrown error return stale cache
    vi.advanceTimersByTime(21 * 60_000);
    expect(await aq.fetchNoaaSmokePlumes()).toBe(r1);
    expect(await aq.fetchNoaaSmokePlumes()).toBe(r1);
  });

  it('covers AirNow parsing/fetching, overall monitor fallback, and fetchPointAirQuality flows', async () => {
    const aq = await import('../src/providers/airQuality');
    const now = Date.now();

    expect(aq.parseAirNowMonitors(null, now)).toEqual([]);
    const parsedMonitors = aq.parseAirNowMonitors(
      {
        features: [
          {},
          {
            attributes: {
              AQSID: 12345,
              Latitude: 34,
              Longitude: -118,
              ValidTime: now,
              OZONEPM_AQI: 10,
            },
          },
          {
            attributes: {
              AQSID: '   ',
              Latitude: 34,
              Longitude: -118,
              ValidTime: now,
              OZONEPM_AQI: 10,
            },
          },
          {
            attributes: {
              AQSID: 'BAD_LAT',
              Latitude: 95,
              Longitude: -118,
              ValidTime: now,
              OZONEPM_AQI: 10,
            },
          },
          {
            attributes: {
              AQSID: 'BAD_LON',
              Latitude: 34,
              Longitude: -200,
              ValidTime: now,
              OZONEPM_AQI: 10,
            },
          },
          {
            attributes: {
              AQSID: 'FUTURE',
              Latitude: 34,
              Longitude: -118,
              ValidTime: now + 2 * 3_600_000,
              OZONEPM_AQI: 10,
            },
          },
          {
            attributes: {
              AQSID: 'NEG_AQI',
              Latitude: 34,
              Longitude: -118,
              ValidTime: now,
              OZONEPM_AQI: -5,
            },
          },
          {
            attributes: {
              AQSID: 'SITE1',
              SiteName: null,
              Latitude: 34.05,
              Longitude: -118.25,
              ValidTime: now - 10 * 60_000,
              OZONEPM_AQI: 48,
              PM25: -15,
              OZONE: -14,
            },
          },
          {
            attributes: {
              AQSID: 'SITE1',
              SiteName: 'Older Duplicate',
              Latitude: 34.05,
              Longitude: -118.25,
              ValidTime: now - 50 * 60_000,
              OZONEPM_AQI: 99,
            },
          },
        ],
      },
      now,
    );
    expect(parsedMonitors).toHaveLength(1);
    expect(parsedMonitors[0]?.siteName).toBe('SITE1');
    expect(parsedMonitors[0]?.aqi).toBe(48);
    expect(parsedMonitors[0]?.concentrations.pm25).toBeNull();
    expect(parsedMonitors[0]?.concentrations.ozone).toBe(0);

    // summarizePointPollutants: closer monitor wins + overall monitor fallback + complete empty fallback
    const multiMonitors: AirMonitorObservation[] = [
      {
        id: 'FAR_PM',
        siteName: 'Far PM',
        lat: 34.2,
        lon: -118.25,
        timeMs: now,
        aqi: 70,
        pollutantAqi: { pm25: 70, ozone: null, pm10: null },
        concentrations: { pm25: 20, ozone: null, pm10: null },
      },
      {
        id: 'CLOSE_PM',
        siteName: 'Close PM',
        lat: 34.06,
        lon: -118.25,
        timeMs: now,
        aqi: 60,
        pollutantAqi: { pm25: 60, ozone: null, pm10: null },
        concentrations: { pm25: 16, ozone: null, pm10: null },
      },
    ];
    const measuredPick = aq.summarizePointPollutants(
      34.05,
      -118.25,
      multiMonitors,
      {
        aqi: { pm25: null, ozone: null, pm10: null },
        concentrations: { pm25: null, ozone: null, pm10: null },
      },
      null,
    );
    expect(measuredPick.readings[0]?.monitor?.siteName).toBe('Close PM');

    const overallOnlyMonitors: AirMonitorObservation[] = [
      {
        id: 'OV_FAR',
        siteName: 'Overall Far',
        lat: 34.2,
        lon: -118.25,
        timeMs: now,
        aqi: 82,
        pollutantAqi: { pm25: null, ozone: null, pm10: null },
        concentrations: { pm25: null, ozone: null, pm10: null },
      },
      {
        id: 'OV_NEAR',
        siteName: 'Overall Near',
        lat: 34.055,
        lon: -118.25,
        timeMs: now,
        aqi: 64,
        pollutantAqi: { pm25: null, ozone: null, pm10: null },
        concentrations: { pm25: null, ozone: null, pm10: null },
      },
    ];
    const overallFallback = aq.summarizePointPollutants(
      34.05,
      -118.25,
      overallOnlyMonitors,
      {
        aqi: { pm25: null, ozone: null, pm10: null },
        concentrations: { pm25: null, ozone: null, pm10: null },
      },
      77,
    );
    expect(overallFallback.source).toBe('measured');
    expect(overallFallback.usAqi).toBe(64);
    expect(overallFallback.readings).toEqual([]);

    const totallyEmpty = aq.summarizePointPollutants(
      48.85,
      2.35,
      overallOnlyMonitors,
      {
        aqi: { pm25: null, ozone: null, pm10: null },
        concentrations: { pm25: null, ozone: null, pm10: null },
      },
      52,
    );
    expect(totallyEmpty).toEqual({
      usAqi: null,
      source: 'modeled',
      readings: [],
      modelPeak24hAqi: 52,
    });

    // fetchPointAirQuality: cold AirNow bbox query + Open-Meteo point fetch + point cache hit
    const airNowFeature = {
      attributes: {
        AQSID: 'LA01',
        SiteName: 'LA Monitor',
        Latitude: 34.05,
        Longitude: -118.25,
        ValidTime: now - 10 * 60_000,
        OZONEPM_AQI: 72,
        PM25_AQI: 72,
        PM25: 22.4,
      },
    };
    const arcgisUrls: URL[] = [];
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = getRequestUrl(input);
      if (url.hostname === 'services.arcgis.com') {
        arcgisUrls.push(url);
        return Promise.resolve(jsonResponse({ features: [airNowFeature] }));
      }
      if (url.hostname === 'air-quality-api.open-meteo.com') {
        return Promise.resolve(
          jsonResponse({
            current: {
              time: '2026-12-27T12:00',
              us_aqi: 45,
              us_aqi_pm2_5: 40,
              us_aqi_ozone: 55,
              us_aqi_pm10: null,
              european_aqi: 30,
              pm2_5: 9.5,
              ozone: 98,
              pm10: 14,
              uv_index: 5.2,
              dust: 4.1,
            },
            hourly: {
              uv_index: [1.0, 6.8, null, 4.2],
              us_aqi: [30, 74.6, 55],
            },
          }),
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const laPoint = await aq.fetchPointAirQuality(34.05, -118.25);
    expect(arcgisUrls).toHaveLength(1);
    expect(arcgisUrls[0]?.searchParams.get('geometry')).toBeTruthy();
    expect(arcgisUrls[0]?.searchParams.get('geometryType')).toBe('esriGeometryEnvelope');
    expect(arcgisUrls[0]?.searchParams.get('inSR')).toBe('4326');
    expect(arcgisUrls[0]?.searchParams.get('spatialRel')).toBe('esriSpatialRelIntersects');
    expect(laPoint?.source).toBe('measured');
    expect(laPoint?.usAqi).toBe(72);
    expect(laPoint?.uvMaxToday).toBe(6.8);
    expect(laPoint?.readings.find((r) => r.pollutant === 'ozone')?.concentration).toBeCloseTo(
      98 / 1.96,
      2,
    );

    // Point cache hit
    const callsAfterLa = fetchMock.mock.calls.length;
    const laPointCached = await aq.fetchPointAirQuality(34.05, -118.25);
    expect(laPointCached).toBe(laPoint);
    expect(fetchMock.mock.calls.length).toBe(callsAfterLa);

    // Outside AirNow coverage (Paris) with only fallback us_aqi (no per-pollutant AQIs)
    fetchMock.mockImplementationOnce((input) => {
      expect(getRequestUrl(input).hostname).toBe('air-quality-api.open-meteo.com');
      return Promise.resolve(
        jsonResponse({
          current: { us_aqi: 39, pm2_5: 8.1, pm10: 12.2 },
        }),
      );
    });
    const paris = await aq.fetchPointAirQuality(48.85, 2.35);
    expect(paris?.usAqi).toBe(39);
    expect(paris?.pm25).toBe(8.1);
    expect(paris?.pm10).toBe(12.2);
    expect(paris?.source).toBe('modeled');

    // Both Open-Meteo non-OK and local AirNow non-OK -> returns null
    fetchMock.mockImplementation(() => Promise.resolve(new Response('err', { status: 500 })));
    expect(await aq.fetchPointAirQuality(40.71, -74.0)).toBeNull();

    // Local AirNow throws & Open-Meteo throws -> returns null
    fetchMock.mockImplementation(() => Promise.reject(new Error('net down')));
    expect(await aq.fetchPointAirQuality(41.88, -87.63)).toBeNull();

    // Open-Meteo throws, but AirNow succeeds -> returns measured PointAirQuality with generated ISO
    fetchMock.mockImplementation((input) => {
      const url = getRequestUrl(input);
      if (url.hostname === 'services.arcgis.com') {
        return Promise.resolve(jsonResponse({ features: [airNowFeature] }));
      }
      return Promise.reject(new Error('om fail'));
    });
    const airNowOnly = await aq.fetchPointAirQuality(34.08, -118.26);
    expect(airNowOnly?.source).toBe('measured');
    expect(airNowOnly?.usAqi).toBe(72);
    expect(airNowOnly?.timeIso).toContain('2026-12-27');

    // fetchAirNowMonitors: cold failures, empty response, success + dedupe + cache + warm local lookup + stale fallbacks
    vi.resetModules();
    const aq2 = await import('../src/providers/airQuality');
    let resolveAn!: (res: Response) => void;
    const anDeferred = new Promise<Response>((resolve) => {
      resolveAn = resolve;
    });
    const anFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('err', { status: 500 }))
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValueOnce(jsonResponse({ features: [] }))
      .mockImplementationOnce(() => anDeferred)
      .mockResolvedValueOnce(new Response('err', { status: 502 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(jsonResponse({ features: [] }));
    vi.stubGlobal('fetch', anFetch);

    expect(await aq2.fetchAirNowMonitors()).toEqual([]);
    expect(await aq2.fetchAirNowMonitors()).toEqual([]);
    expect(await aq2.fetchAirNowMonitors()).toEqual([]);

    const m1 = aq2.fetchAirNowMonitors();
    const m2 = aq2.fetchAirNowMonitors();
    resolveAn(jsonResponse({ features: [airNowFeature] }));
    const [res1, res2] = await Promise.all([m1, m2]);
    expect(res1).toBe(res2);
    expect(res1).toHaveLength(1);
    // Warm cache hit
    expect(await aq2.fetchAirNowMonitors()).toBe(res1);

    // Warm AirNow cache used directly by fetchPointAirQuality without fetching ArcGIS
    anFetch.mockImplementationOnce((input) => {
      expect(getRequestUrl(input).hostname).toBe('air-quality-api.open-meteo.com');
      return Promise.resolve(jsonResponse({ current: { time: '2026-12-27T12:00' } }));
    });
    const warmPoint = await aq2.fetchPointAirQuality(34.05, -118.25);
    expect(warmPoint?.source).toBe('measured');
    expect(warmPoint?.usAqi).toBe(72);

    // Advance past 10m TTL -> failures & empty payload fall back to stale cache
    vi.advanceTimersByTime(11 * 60_000);
    expect(await aq2.fetchAirNowMonitors()).toBe(res1);
    expect(await aq2.fetchAirNowMonitors()).toBe(res1);
    expect(await aq2.fetchAirNowMonitors()).toBe(res1);
  });
});

describe('precipAccum provider uncovered branches', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('covers hourly extraction edge cases, coverage checks, formatting thresholds, sampling & labels', async () => {
    const pa = await import('../src/providers/precipAccum');
    const now = Date.now();

    expect(pa.extractPointAccumFromHourly(null, now)).toEqual({
      rain24Mm: 0,
      rain72Mm: 0,
      snowDepthM: 0,
    });
    expect(pa.extractPointAccumFromHourly({}, now)).toEqual({
      rain24Mm: 0,
      rain72Mm: 0,
      snowDepthM: 0,
    });

    // Timestamps with 'Z', invalid date string, negative/null precip, fallback snow depth & all-null snow
    const tricky = pa.extractPointAccumFromHourly(
      {
        hourly: {
          time: [
            'not-a-date',
            '2026-12-26T20:00:00Z',
            '2026-12-26T21:00:00Z',
            '2026-12-26T22:00:00Z',
            '2026-12-26T23:00:00Z',
          ],
          precipitation: [5, -2, null, 3.5, Number.NaN],
          snow_depth: [0.4, 0.25, -0.1, null, Number.NaN],
        },
      },
      now,
    );
    expect(tricky.rain24Mm).toBeCloseTo(8.5, 2);
    expect(tricky.snowDepthM).toBeCloseTo(0.25, 2);

    const noSnow = pa.extractPointAccumFromHourly(
      {
        hourly: {
          time: ['2026-12-28T05:00:00Z'], // future -> falls back to last index
          precipitation: [1.5],
          snow_depth: [null],
        },
      },
      now,
    );
    expect(noSnow.rain24Mm).toBeCloseTo(1.5, 2);
    expect(noSnow.snowDepthM).toBe(0);

    // Single object (non-array) with zero data
    const singleEmpty = pa.parsePrecipAccumGridResponse(
      makeHourlyAccum(24, 0, 0, true),
      { west: -10, south: 30, east: 10, north: 40, cols: 2, rows: 2 },
      now,
    );
    expect(singleEmpty.hasRainData).toBe(false);
    expect(singleEmpty.hasSnowData).toBe(false);

    // Viewport coverage branches
    expect(
      pa.precipAccumGridCoversViewport(null, { west: -5, south: 32, east: 5, north: 38 }, now),
    ).toBe(false);
    expect(
      pa.precipAccumGridCoversViewport(
        singleEmpty,
        { west: -5, south: 32, east: 5, north: 38 },
        now + 25 * 60_000,
      ),
    ).toBe(false);
    expect(
      pa.precipAccumGridCoversViewport(
        singleEmpty,
        { west: -1, south: 32, east: 1, north: 38 },
        now,
      ),
    ).toBe(false);
    expect(
      pa.precipAccumGridCoversViewport(
        singleEmpty,
        { west: -5, south: 20, east: 5, north: 38 },
        now,
      ),
    ).toBe(false);
    expect(
      pa.precipAccumGridCoversViewport(
        singleEmpty,
        { west: -5, south: 32, east: 5, north: 50 },
        now,
      ),
    ).toBe(false);

    const globalGrid = pa.parsePrecipAccumGridResponse(
      Array.from({ length: 9 }, () => makeHourlyAccum(75, 0.2, 0.05, true)),
      { west: -180, south: -50, east: 180, north: 50, cols: 3, rows: 3 },
      now,
    );
    expect(
      pa.precipAccumGridCoversViewport(
        globalGrid,
        { west: -170, south: -40, east: 170, north: 40 },
        now,
      ),
    ).toBe(true);

    // Antimeridian coverage & sampling
    const pacificGrid = pa.parsePrecipAccumGridResponse(
      Array.from({ length: 9 }, () => makeHourlyAccum(75, 0.2, 0.05, true)),
      { west: 170, south: 20, east: 180, north: 30, cols: 3, rows: 3 },
      now,
    );
    expect(
      pa.precipAccumGridCoversViewport(
        pacificGrid,
        { west: -188, south: 22, east: -182, north: 28 },
        now,
      ),
    ).toBe(true);
    expect(pa.samplePrecipAccumAt(null, 25, 175)).toBeNull();
    expect(pa.samplePrecipAccumAt(pacificGrid, 10, 175)).toBeNull();
    expect(pa.samplePrecipAccumAt(pacificGrid, 25, 150)).toBeNull();
    expect(pa.samplePrecipAccumAt(pacificGrid, 25, -185)?.rain72Mm).toBeGreaterThan(10);

    // All rain & snow formatting thresholds
    expect(pa.formatAccumRain(0.5, IMPERIAL_UNIT_PREFS)).toBe('<0.1"');
    expect(pa.formatAccumRain(25.4, IMPERIAL_UNIT_PREFS)).toBe('1.00"');
    expect(pa.formatAccumRain(300, IMPERIAL_UNIT_PREFS)).toBe('11.8"');
    expect(pa.formatAccumRain(4.26, METRIC_UNIT_PREFS)).toBe('4.3 mm');
    expect(pa.formatAccumRain(18.4, METRIC_UNIT_PREFS)).toBe('18 mm');

    expect(pa.formatAccumSnow(0.005, IMPERIAL_UNIT_PREFS)).toBe('<1"');
    expect(pa.formatAccumSnow(0.1, IMPERIAL_UNIT_PREFS)).toBe('3.9"');
    expect(pa.formatAccumSnow(0.3048, IMPERIAL_UNIT_PREFS)).toBe('12"');
    expect(pa.formatAccumSnow(0.045, METRIC_UNIT_PREFS)).toBe('4.5 cm');
    expect(pa.formatAccumSnow(0.25, METRIC_UNIT_PREFS)).toBe('25 cm');

    // Labels: null grid, qpe72 mode, below-threshold omission, lon=180 wrapLon180 branch
    expect(pa.buildPrecipAccumLabelsGeoJson(null, 'qpe24', IMPERIAL_UNIT_PREFS).features).toEqual(
      [],
    );
    const qpe72Labels = pa.buildPrecipAccumLabelsGeoJson(pacificGrid, 'qpe72', METRIC_UNIT_PREFS);
    expect(qpe72Labels.features.length).toBeGreaterThan(0);
    expect(qpe72Labels.features.map((f) => (f.geometry as GeoJSON.Point).coordinates[0])).toContain(
      180,
    );
    expect(
      pa.buildPrecipAccumLabelsGeoJson(singleEmpty, 'snow', METRIC_UNIT_PREFS).features,
    ).toEqual([]);
  });

  it('fetches, caches, dedupes, evicts LRU, and handles point & grid errors', async () => {
    const pa = await import('../src/providers/precipAccum');
    const items = Array.from({ length: 77 }, () => makeHourlyAccum(75, 0.5, 0.2));

    let resolveGrid!: (res: Response) => void;
    const deferredGrid = new Promise<Response>((resolve) => {
      resolveGrid = resolve;
    });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce((input) => {
        const url = getRequestUrl(input);
        expect(url.hostname).toBe('api.open-meteo.com');
        expect(url.searchParams.get('hourly')).toBe('precipitation,snow_depth');
        expect(url.searchParams.get('past_days')).toBe('3');
        return deferredGrid;
      })
      .mockResolvedValueOnce(new Response('upstream error', { status: 503 }))
      .mockResolvedValueOnce(new Response('not-json', { status: 200 }));

    vi.stubGlobal('fetch', fetchMock);

    // Concurrent in-flight dedupe
    const vp1 = { west: -105, south: 38, east: -101, north: 41 };
    const p1 = pa.fetchPrecipAccumGrid(vp1);
    const p2 = pa.fetchPrecipAccumGrid(vp1);
    resolveGrid(jsonResponse(items));
    const [g1, g2] = await Promise.all([p1, p2]);
    expect(g1).toBe(g2);
    expect(g1.hasRainData).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Cache hit within TTL
    expect(await pa.fetchPrecipAccumGrid(vp1)).toBe(g1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // HTTP error throws and cleans up inflight
    const vp2 = { west: -95, south: 30, east: -80, north: 40 };
    await expect(pa.fetchPrecipAccumGrid(vp2)).rejects.toThrow('PrecipAccum HTTP 503');

    // Malformed JSON hits raw ?? [] fallback
    const emptyParsed = await pa.fetchPrecipAccumGrid(vp2);
    expect(emptyParsed.hasRainData).toBe(false);

    // All quant buckets, global/NaN viewport, and LRU eviction past 12 entries
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(items)));
    await pa.fetchPrecipAccumGrid({ west: -110, south: 20, east: -70, north: 50 });
    await pa.fetchPrecipAccumGrid({ west: -130, south: 10, east: -50, north: 60 });
    const globalGrid = await pa.fetchPrecipAccumGrid({
      west: -180,
      south: Number.NaN,
      east: 180,
      north: Number.NaN,
    });
    expect(globalGrid.west).toBe(-180);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        pa.fetchPrecipAccumGrid({
          west: -120 + i * 5,
          south: 25 + i * 2,
          east: -118 + i * 5,
          north: 27 + i * 2,
        }),
      ),
    );

    // fetchPointPrecipAccum: success, cache hit, expiry re-fetch, non-OK, throw, malformed JSON
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(makeHourlyAccum(75, 1.0, 0.3)))
      .mockResolvedValueOnce(jsonResponse(makeHourlyAccum(75, 2.0, 0.4)))
      .mockResolvedValueOnce(new Response('err', { status: 500 }))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(new Response('bad-json', { status: 200 }));

    const pt1 = await pa.fetchPointPrecipAccum(40.0, -105.0);
    expect(pt1?.rain24Mm).toBeCloseTo(24, 1);
    expect(pt1?.snowDepthM).toBeCloseTo(0.3, 2);

    // Cache hit
    expect(await pa.fetchPointPrecipAccum(40.0, -105.0)).toBe(pt1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Expire 15m TTL -> re-fetches
    vi.advanceTimersByTime(16 * 60_000);
    const pt2 = await pa.fetchPointPrecipAccum(40.0, -105.0);
    expect(pt2?.rain24Mm).toBeCloseTo(48, 1);

    // Non-OK, network error, malformed JSON
    expect(await pa.fetchPointPrecipAccum(35.0, -90.0)).toBeNull();
    expect(await pa.fetchPointPrecipAccum(36.0, -91.0)).toBeNull();
    const malformedPt = await pa.fetchPointPrecipAccum(37.0, -92.0);
    expect(malformedPt?.rain24Mm).toBe(0);
  });
});

describe('tropicalCyclones provider uncovered branches', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-15T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('covers classifiers, basin inference, NHC/GDACS parser edge cases & watch/warning colors', async () => {
    const tc = await import('../src/providers/tropicalCyclones');

    expect(tc.classifyTropicalWindKt(null).category).toBe('TD');
    expect(tc.classifyTropicalWindKt(Number.NaN).category).toBe('TD');
    expect(tc.classifyTropicalWindKt(33).category).toBe('TD');
    expect(tc.classifyTropicalWindKt(34).category).toBe('TS');
    expect(tc.classifyTropicalWindKt(64).category).toBe('C1');
    expect(tc.classifyTropicalWindKt(83).category).toBe('C2');
    expect(tc.classifyTropicalWindKt(96).category).toBe('C3');
    expect(tc.classifyTropicalWindKt(113).category).toBe('C4');
    expect(tc.classifyTropicalWindKt(137).category).toBe('C5');

    expect(tc.inferCycloneBasin(18, -155)).toBe('Central Pacific');
    expect(tc.inferCycloneBasin(18, 180)).toBe('Central Pacific');
    expect(tc.inferCycloneBasin(15, 75)).toBe('North Indian');
    expect(tc.inferCycloneBasin(-16, 155)).toBe('South Pacific');

    const emptyFc: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
    expect(
      tc.parseNhcStormSlot(
        'Atlantic',
        'AT1',
        {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: {
                type: 'LineString',
                coordinates: [
                  [0, 0],
                  [1, 1],
                ],
              },
              properties: {},
            },
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [Number.NaN, 20] },
              properties: {},
            },
          ],
        },
        emptyFc,
        emptyFc,
        emptyFc,
      ).storm,
    ).toBeNull();

    // >8 points sliced, string numbers, low mslp -> null, dvlbl / Forecast fallbacks, all watch/warning codes
    const pts: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: Array.from({ length: 10 }, (_, idx) => ({
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: [-75 + idx, 20 + idx * 0.5] },
        properties:
          idx === 0
            ? { maxwind: '70', gust: 'bad', mslp: '500', dvlbl: '12H', advisnum: '  ', advdate: '' }
            : idx === 1
              ? null
              : { maxwind: ' ', datelbl: '' },
      })),
    };
    const watches: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-80, 25],
              [-79, 26],
            ],
          },
          properties: { tcww: 'HURRICANE WARNING' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-80, 25],
              [-79, 26],
            ],
          },
          properties: { tcww: 'HWA' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-80, 25],
              [-79, 26],
            ],
          },
          properties: { tcww: 'TROPICAL STORM WARNING' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-80, 25],
              [-79, 26],
            ],
          },
          properties: { tcww: 'TWA' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-80, 25],
              [-79, 26],
            ],
          },
          properties: null,
        },
      ],
    };
    const slot = tc.parseNhcStormSlot('Atlantic', 'AT1', pts, emptyFc, emptyFc, watches);
    expect(slot.storm?.name).toBe('AT1');
    expect(slot.storm?.basin).toBe('Atlantic');
    expect(slot.storm?.maxWindKt).toBe(70);
    expect(slot.storm?.gustKt).toBeNull();
    expect(slot.storm?.pressureHpa).toBeNull();
    expect(slot.storm?.forecastPoints).toHaveLength(8);
    expect(slot.storm?.forecastPoints[0]?.label).toBe('12H');
    expect(slot.storm?.forecastPoints[1]?.label).toBe('Forecast');
    expect(slot.watches.map((w) => w.properties?.color)).toEqual([
      '#ef4444',
      '#ec4899',
      '#2563eb',
      '#facc15',
      '#facc15',
    ]);

    // NHC outlooks: MultiPolygon, Medium via risk2day, Low fallback, Point skipped
    const polyCoords = [
      [
        [-60, 12],
        [-50, 12],
        [-50, 18],
        [-60, 12],
      ],
    ];
    const outlooks = tc.parseNhcOutlooks({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [-55, 15] }, properties: {} },
        {
          type: 'Feature',
          geometry: { type: 'MultiPolygon', coordinates: [polyCoords] },
          properties: { risk2day: 'Medium' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: polyCoords },
          properties: null,
        },
      ],
    });
    expect(outlooks).toHaveLength(2);
    expect(outlooks[0]?.properties?.color).toBe('#f97316');
    expect(outlooks[0]?.properties?.basin).toBe('Tropical');
    expect(outlooks[0]?.properties?.label).toBe('Tropical Outlook');
    expect(outlooks[1]?.properties?.color).toBe('#eab308');

    const nullPropsSlot = tc.parseNhcStormSlot(
      'Atlantic',
      'AT2',
      {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-70, 22] },
            properties: null,
          },
        ],
      },
      emptyFc,
      emptyFc,
      emptyFc,
    );
    expect(nullPropsSlot.storm?.name).toBe('AT2');

    // GDACS event list & geometry edge cases
    expect(tc.parseGdacsEventList(null)).toEqual([]);
    const gdacsStorms = tc.parseGdacsEventList({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [120, 15] },
          properties: null,
        },
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
          properties: { iscurrent: true },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [125, 18] },
          properties: {
            iscurrent: true,
            eventname: 'Tropical Cyclone FREDDY',
            fromdate: '2026-09-14',
            severitydata: { severitytext: 'Disturbance' },
            url: { report: 'https://www.gdacs.org/custom' },
          },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [140, 12] },
          properties: {
            iscurrent: true,
            name: 'YAGI',
          },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [145, 14] },
          properties: { iscurrent: true },
        },
      ],
    });
    expect(gdacsStorms).toHaveLength(3);
    expect(gdacsStorms[0]?.name).toBe('FREDDY');
    expect(gdacsStorms[0]?.reportUrl).toBe('https://www.gdacs.org/custom');
    expect(gdacsStorms[0]?.advisoryTime).toBe('2026-09-14');
    expect(gdacsStorms[0]?.summary).toBe('Disturbance');
    expect(gdacsStorms[1]?.name).toBe('YAGI');
    expect(gdacsStorms[1]?.reportUrl).toBeNull();
    expect(gdacsStorms[2]?.name).toBe('Cyclone');

    expect(tc.parseGdacsCycloneGeometry(gdacsStorms[0], null)).toEqual({
      cones: [],
      tracks: [],
      windRadii: [],
    });
    const geom = tc.parseGdacsCycloneGeometry(gdacsStorms[0], {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: null as unknown as GeoJSON.Geometry, properties: {} },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [125, 18] }, properties: {} },
        {
          type: 'Feature',
          geometry: {
            type: 'MultiLineString',
            coordinates: [
              [
                [125, 18],
                [126, 19],
              ],
            ],
          },
          properties: {},
        },
        {
          type: 'Feature',
          geometry: { type: 'MultiPolygon', coordinates: [polyCoords] },
          properties: { Class: 'Poly_Cones' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: polyCoords },
          properties: { Class: 'Poly_Orange' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: polyCoords },
          properties: { Class: 'Poly_Green' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: polyCoords },
          properties: { Class: 'Poly_Unknown' },
        },
      ],
    });
    expect(geom.tracks).toHaveLength(1);
    expect(geom.cones).toHaveLength(1);
    expect(geom.windRadii).toHaveLength(2);
    expect(geom.windRadii.map((f) => f.properties?.color)).toEqual(['#f97316', '#22c55e']);
  });

  it('fetches NHC + GDACS bundle with dedupe, partial-basin failures, caching, expiry, and abort', async () => {
    const tc = await import('../src/providers/tropicalCyclones');
    const polyCoords = [
      [
        [-83, 24],
        [-81, 24],
        [-81, 26],
        [-83, 24],
      ],
    ];

    let resolveOutlook!: (res: Response) => void;
    const outlookDeferred = new Promise<Response>((resolve) => {
      resolveOutlook = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = getRequestUrl(input);
      if (url.hostname === 'mapservices.weather.noaa.gov') {
        if (url.pathname.includes('/MapServer/3/')) return outlookDeferred;
        if (url.pathname.includes('/MapServer/6/')) {
          return Promise.resolve(
            jsonResponse({
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-82.4, 24.8] },
                  properties: { stormname: 'Milton', maxwind: 130, mslp: 930, datelbl: 'Now' },
                },
              ],
            }),
          );
        }
        if (url.pathname.includes('/MapServer/7/')) {
          return Promise.resolve(
            jsonResponse({
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  geometry: {
                    type: 'LineString',
                    coordinates: [
                      [-82.4, 24.8],
                      [-81, 27],
                    ],
                  },
                  properties: {},
                },
              ],
            }),
          );
        }
        if (url.pathname.includes('/MapServer/8/')) {
          return Promise.resolve(
            jsonResponse({
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  geometry: { type: 'Polygon', coordinates: polyCoords },
                  properties: {},
                },
              ],
            }),
          );
        }
        if (url.pathname.includes('/MapServer/9/')) {
          return Promise.resolve(
            jsonResponse({
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  geometry: {
                    type: 'LineString',
                    coordinates: [
                      [-82, 26],
                      [-81, 27],
                    ],
                  },
                  properties: { tcww: 'HWR' },
                },
              ],
            }),
          );
        }
        if (url.pathname.includes('/MapServer/136/')) {
          return Promise.resolve(new Response('server error', { status: 500 }));
        }
        if (url.pathname.includes('/MapServer/266/')) {
          return Promise.reject(new Error('network reset'));
        }
        if (url.pathname.includes('/MapServer/32/')) {
          // Malformed non-FeatureCollection payload -> EMPTY_FC -> stops slot recursion
          return Promise.resolve(jsonResponse({ error: 'no features' }));
        }
        return Promise.resolve(jsonResponse({ type: 'FeatureCollection', features: [] }));
      }
      if (url.hostname === 'www.gdacs.org') {
        if (url.pathname.includes('geteventlist')) {
          return Promise.resolve(
            jsonResponse({
              type: 'FeatureCollection',
              features: [
                // Duplicate by name with NHC Milton
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-82.5, 24.9] },
                  properties: { eventid: 101, eventname: 'MILTON-26', iscurrent: true },
                },
                // Duplicate by proximity (< 5 deg) with different name
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-81.0, 25.0] },
                  properties: { eventid: 102, eventname: 'AL09', iscurrent: true },
                },
                // Distinct cyclone with wind & full geometry
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [130, 20] },
                  properties: {
                    eventid: 201,
                    eventname: 'YAGI',
                    iscurrent: true,
                    severitydata: { severity: 140 },
                  },
                },
                // Distinct cyclone with null wind & failing geometry (HTTP 404)
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [70, -16] },
                  properties: { eventid: 202, eventname: 'BIJO', iscurrent: true },
                },
                // Distinct cyclone whose geometry throws
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [160, -18] },
                  properties: { eventid: 203, eventname: 'KORA', iscurrent: true },
                },
              ],
            }),
          );
        }
        if (url.searchParams.get('eventid') === '201') {
          return Promise.resolve(
            jsonResponse({
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  geometry: {
                    type: 'LineString',
                    coordinates: [
                      [130, 20],
                      [128, 22],
                    ],
                  },
                  properties: {},
                },
                {
                  type: 'Feature',
                  geometry: { type: 'Polygon', coordinates: polyCoords },
                  properties: { Class: 'Poly_Cones' },
                },
                {
                  type: 'Feature',
                  geometry: { type: 'Polygon', coordinates: polyCoords },
                  properties: { Class: 'Poly_Red' },
                },
              ],
            }),
          );
        }
        if (url.searchParams.get('eventid') === '202') {
          return Promise.resolve(new Response('not found', { status: 404 }));
        }
        return Promise.reject(new Error('geom fail'));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Concurrent in-flight dedupe
    const b1p = tc.fetchTropicalCyclonesBundle();
    const b2p = tc.fetchTropicalCyclonesBundle();
    resolveOutlook(
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Polygon', coordinates: polyCoords },
            properties: { basin: 'Atlantic', prob7day: '70%', risk7day: 'High' },
          },
        ],
      }),
    );
    const [b1, b2] = await Promise.all([b1p, b2p]);
    expect(b1).toBe(b2);
    expect(b1.storms.map((s) => s.name)).toEqual(['Milton', 'YAGI', 'BIJO', 'KORA']);
    expect(b1.eyesGeoJson.features).toHaveLength(4);
    expect(b1.eyesGeoJson.features[0]?.properties?.label).toBe('Milton · Cat 4 · 130 kt');
    expect(b1.eyesGeoJson.features[2]?.properties?.label).toBe('BIJO · TD');
    expect(b1.conesGeoJson.features).toHaveLength(2);
    expect(b1.tracksGeoJson.features).toHaveLength(2);
    expect(b1.windRadiiGeoJson.features).toHaveLength(1);
    expect(b1.watchesGeoJson.features).toHaveLength(1);
    expect(b1.outlooksGeoJson.features).toHaveLength(1);

    // Cache hit within 10m TTL
    const callsAfterFirst = fetchMock.mock.calls.length;
    expect(await tc.fetchTropicalCyclonesBundle()).toBe(b1);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);

    // Expire TTL -> GDACS non-OK handled cleanly
    vi.advanceTimersByTime(11 * 60_000);
    fetchMock.mockImplementation((input) => {
      const url = getRequestUrl(input);
      if (url.hostname === 'www.gdacs.org') {
        return Promise.resolve(new Response('bad gateway', { status: 502 }));
      }
      return Promise.resolve(jsonResponse({ type: 'FeatureCollection', features: [] }));
    });
    const bEmpty = await tc.fetchTropicalCyclonesBundle();
    expect(bEmpty.storms).toEqual([]);

    // Expire TTL -> GDACS throws + pre-aborted signal skips NHC basin slots
    vi.advanceTimersByTime(11 * 60_000);
    fetchMock.mockRejectedValue(new Error('offline'));
    const ctrl = new AbortController();
    ctrl.abort();
    const bAborted = await tc.fetchTropicalCyclonesBundle(ctrl.signal);
    expect(bAborted.storms).toEqual([]);
  });
});

describe('frontsAndMetars provider uncovered branches', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('covers flight category colors, front/center/METAR normalization & viewport coverage edge cases', async () => {
    const fm = await import('../src/providers/frontsAndMetars');

    expect(fm.classifyFrontKind(null)).toBeNull();
    expect(fm.classifyFrontKind(123)).toBeNull();

    expect(fm.normalizeFlightCategory(null)).toBe('UNKNOWN');
    expect(fm.normalizeFlightCategory(' vfr ')).toBe('VFR');
    expect(fm.normalizeFlightCategory('mvfr')).toBe('MVFR');
    expect(fm.normalizeFlightCategory('IFR')).toBe('IFR');
    expect(fm.normalizeFlightCategory('lifr')).toBe('LIFR');
    expect(fm.normalizeFlightCategory('BOGUS')).toBe('UNKNOWN');

    expect(fm.flightCategoryColor('VFR')).toBe('#22c55e');
    expect(fm.flightCategoryColor('MVFR')).toBe('#38bdf8');
    expect(fm.flightCategoryColor('IFR')).toBe('#ef4444');
    expect(fm.flightCategoryColor('LIFR')).toBe('#e879f9');
    expect(fm.flightCategoryColor('UNKNOWN')).toBe('#94a3b8');

    // WPC fronts & centers edge cases
    const emptyBundle = fm.parseWpcFrontsResponses(null, null, 1_000);
    expect(emptyBundle.frontsGeoJson.features).toEqual([]);
    expect(emptyBundle.centersGeoJson.features).toEqual([]);
    expect(emptyBundle.validLabel).toBeNull();

    const parsedFronts = fm.parseWpcFrontsResponses(
      {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', geometry: null as unknown as GeoJSON.Geometry, properties: {} },
          {
            type: 'Feature',
            geometry: {
              type: 'MultiLineString',
              coordinates: [
                [
                  [-100, 40],
                  [-95, 39],
                ],
              ],
            },
            properties: { popupconte: 'Warm Front' },
          },
          {
            type: 'Feature',
            geometry: {
              type: 'LineString',
              coordinates: [
                [-95, 39],
                [-90, 38],
              ],
            },
            properties: { feat: 'Dryline', popupconte: 123 },
          },
          {
            type: 'Feature',
            geometry: {
              type: 'LineString',
              coordinates: [
                [-90, 38],
                [-85, 37],
              ],
            },
            properties: null,
          },
        ],
      },
      {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: {
              type: 'LineString',
              coordinates: [
                [0, 0],
                [1, 1],
              ],
            },
            properties: { feat: 'High' },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-102, 39] },
            properties: null,
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-100, 40] },
            properties: { feat: '   ', popupconte: 'Unknown' },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-98, 41] },
            properties: { popupconte: 'Low Pressure' },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-96, 42] },
            properties: { feat: 'High', popupconte: null },
          },
        ],
      },
      2_000,
    );
    expect(parsedFronts.frontsGeoJson.features).toHaveLength(2);
    expect(parsedFronts.frontsGeoJson.features[0]?.properties?.frontKind).toBe('warm');
    expect(parsedFronts.frontsGeoJson.features[1]?.properties?.label).toBe('dryline');
    expect(parsedFronts.validLabel).toBeNull();
    expect(parsedFronts.centersGeoJson.features).toHaveLength(2);
    expect(parsedFronts.centersGeoJson.features[0]?.properties?.kind).toBe('L');
    expect(parsedFronts.centersGeoJson.features[1]?.properties?.popup).toBe('H');

    // AWC METAR parsing edge cases
    expect(fm.parseAwcMetarsCollection(null)).toEqual([]);
    expect(
      fm.parseAwcMetarFeature({
        type: 'Feature',
        geometry: null as unknown as GeoJSON.Geometry,
        properties: { station_id: 'KJFK' },
      }),
    ).toBeNull();
    expect(
      fm.parseAwcMetarFeature({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        properties: { station_id: 'KJFK' },
      }),
    ).toBeNull();
    expect(
      fm.parseAwcMetarFeature({
        type: 'Feature',
        geometry: { type: 'MultiPoint', coordinates: [] },
        properties: { station_id: 'KJFK' },
      }),
    ).toBeNull();
    expect(
      fm.parseAwcMetarFeature({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [Number.NaN, 40] },
        properties: { station_id: 'KJFK' },
      }),
    ).toBeNull();
    expect(
      fm.parseAwcMetarFeature({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-73.78, 40.64] },
        properties: null,
      }),
    ).toBeNull();

    const parsedMetars = fm.parseAwcMetarsCollection({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-73.78, 40.64] },
          properties: {
            station_id: 'KJFK',
            observation_time: '2026-12-27T11:51:00Z',
            winddir: '180',
            wind_speed_kt: '2',
            temp_c: null,
          },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-87.9, 41.97] },
          properties: {
            station_id: 'KORD',
            observation_time: null,
            winddir: 'VRB',
            wind_speed_kt: 12,
            temp_c: '5.5',
            priority: '3',
          },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-122.3, 37.6] },
          properties: {
            station_id: 'KSFO',
            winddir: 420,
            wind_speed_kt: 10,
          },
        },
      ],
    });
    expect(parsedMetars).toHaveLength(3);
    expect(parsedMetars[0]?.timeIso).toBe('2026-12-27T11:51:00Z');
    expect(parsedMetars[0]?.rawText).toBe('KJFK');
    expect(parsedMetars[0]?.windDirDeg).toBe(180);
    expect(parsedMetars[0]?.priority).toBe(6);
    expect(parsedMetars[1]?.windDirDeg).toBeNull();
    expect(parsedMetars[1]?.tempC).toBe(5.5);
    expect(parsedMetars[2]?.windDirDeg).toBeNull();

    const geo = fm.buildMetarsGeoJson(parsedMetars, METRIC_UNIT_PREFS);
    expect(geo.features[0]?.properties?.label).toBe('KJFK');
    expect(geo.features[0]?.properties?.hasWind).toBe(0);
    expect(geo.features[0]?.properties?.windToDeg).toBe(0);
    expect(geo.features[1]?.properties?.hasWind).toBe(0);

    // metarCacheCoversViewport null, expired, and high-zoom non-invalidation
    const box = { west: -80, south: 35, east: -70, north: 45 };
    expect(fm.metarCacheCoversViewport(null, box, 6, 100_000)).toBe(false);
    expect(
      fm.metarCacheCoversViewport(
        { bounds: box, zoom: 6, observations: [], fetchedAtMs: 100_000 },
        { west: -78, south: 37, east: -72, north: 43 },
        6,
        100_000 + 5 * 60_000,
      ),
    ).toBe(false);
    expect(
      fm.metarCacheCoversViewport(
        { bounds: box, zoom: 8.5, observations: [], fetchedAtMs: 100_000 },
        { west: -76, south: 39, east: -74, north: 41 },
        11,
        105_000,
      ),
    ).toBe(true);
  });

  it('fetches WPC fronts & AWC METARs with caching, zoom tiers, dedupe, stale fallback, and findNearestMetar', async () => {
    const fm = await import('../src/providers/frontsAndMetars');

    expect(fm.getCachedWpcFronts()).toBeNull();
    expect(fm.getCachedMetars()).toEqual([]);
    expect(fm.findNearestMetar(40.64, -73.78)).toBeNull();

    // WPC fronts: cold double failure -> null
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('err', { status: 500 }))
      .mockRejectedValueOnce(new Error('net'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await fm.fetchWpcFrontsBundle()).toBeNull();

    // WPC fronts: partial success (fronts valid, centers non-FeatureCollection JSON) + concurrent dedupe
    let resolveFronts!: (res: Response) => void;
    const frontsDeferred = new Promise<Response>((resolve) => {
      resolveFronts = resolve;
    });
    fetchMock
      .mockImplementationOnce((input) => {
        expect(getRequestUrl(input).hostname).toBe('mapservices.weather.noaa.gov');
        return frontsDeferred;
      })
      .mockResolvedValueOnce(jsonResponse({ notFeatures: true }));

    const f1p = fm.fetchWpcFrontsBundle();
    const f2p = fm.fetchWpcFrontsBundle();
    resolveFronts(
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: {
              type: 'LineString',
              coordinates: [
                [-95, 40],
                [-90, 38],
              ],
            },
            properties: { feat: 'Cold Front', popupconte: 'Cold Front Valid: Sun Dec 27' },
          },
          {
            type: 'Feature',
            geometry: {
              type: 'LineString',
              coordinates: [
                [-89, 38],
                [-85, 36],
              ],
            },
            properties: { feat: 'Warm Front', popupconte: 'Warm Front Valid: Sun Dec 27' },
          },
        ],
      }),
    );
    const [f1, f2] = await Promise.all([f1p, f2p]);
    expect(f1).toBe(f2);
    expect(f1?.frontsGeoJson.features).toHaveLength(2);
    expect(f1?.centersGeoJson.features).toEqual([]);
    expect(fm.getCachedWpcFronts()).toBe(f1);

    // Cache hit within 15m TTL
    const callsAfterFronts = fetchMock.mock.calls.length;
    expect(await fm.fetchWpcFrontsBundle()).toBe(f1);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFronts);

    // Expire 15m TTL -> getCachedWpcFronts returns null, double failure returns stale frontsCache
    vi.advanceTimersByTime(16 * 60_000);
    expect(fm.getCachedWpcFronts()).toBeNull();
    fetchMock
      .mockResolvedValueOnce(new Response('err', { status: 503 }))
      .mockResolvedValueOnce(new Response('err', { status: 503 }));
    expect(await fm.fetchWpcFrontsBundle()).toBe(f1);

    // Viewport METARs: cold failure -> [], then all 4 zoom tiers + dedupe + cache + stale fallback + findNearestMetar
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response('err', { status: 500 }));
    const boundsA = { west: -80, south: 38, east: -70, north: 43 };
    expect(await fm.fetchViewportMetars(boundsA, 3.5)).toEqual([]);

    let resolveMetars!: (res: Response) => void;
    const metarDeferred = new Promise<Response>((resolve) => {
      resolveMetars = resolve;
    });
    const metarUrls: URL[] = [];
    fetchMock.mockImplementationOnce((input) => {
      metarUrls.push(getRequestUrl(input));
      return metarDeferred;
    });

    const m1p = fm.fetchViewportMetars(boundsA, 3.5);
    const m2p = fm.fetchViewportMetars(boundsA, 3.5);
    resolveMetars(
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-73.78, 40.64] },
            properties: { station_id: 'KJFK', temp_c: 10, flight_category: 'VFR', priority: 1 },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-73.87, 40.78] },
            properties: { station_id: 'KLGA', temp_c: 11, flight_category: 'MVFR', priority: 1 },
          },
        ],
      }),
    );
    const [m1, m2] = await Promise.all([m1p, m2p]);
    expect(m1).toBe(m2);
    expect(m1).toHaveLength(2);
    expect(metarUrls[0]?.hostname).toBe('mapservices.weather.noaa.gov');
    expect(metarUrls[0]?.searchParams.get('where')).toBe('priority <= 2');
    expect(metarUrls[0]?.searchParams.get('resultRecordCount')).toBe('90');

    // Cache hit within bounds & TTL
    const callsAfterMetar1 = fetchMock.mock.calls.length;
    expect(await fm.fetchViewportMetars({ west: -78, south: 39, east: -72, north: 42 }, 4.0)).toBe(
      m1,
    );
    expect(fetchMock.mock.calls.length).toBe(callsAfterMetar1);

    // findNearestMetar picks closer station (KLGA over KJFK), respects maxDistanceKm, handles polar lat
    const nearest = fm.findNearestMetar(40.77, -73.86, 35);
    expect(nearest?.metar.id).toBe('KLGA');
    expect(nearest?.distanceKm).toBeLessThan(5);
    expect(fm.findNearestMetar(34.0, -118.0, 35)).toBeNull();
    expect(fm.findNearestMetar(85.0, -73.86, 10)).toBeNull();

    // Remaining zoom tiers (5.0 -> priority <= 4 / 170; 7.0 -> 1=1 / 240; 9.0 -> 1=1 / 320)
    fetchMock.mockImplementation((input) => {
      metarUrls.push(getRequestUrl(input));
      return Promise.resolve(jsonResponse({ type: 'FeatureCollection', features: [] }));
    });
    await fm.fetchViewportMetars(boundsA, 5.2);
    await fm.fetchViewportMetars(boundsA, 7.0);
    await fm.fetchViewportMetars(boundsA, 9.0);
    expect(metarUrls[1]?.searchParams.get('where')).toBe('priority <= 4');
    expect(metarUrls[1]?.searchParams.get('resultRecordCount')).toBe('170');
    expect(metarUrls[2]?.searchParams.get('where')).toBe('1=1');
    expect(metarUrls[2]?.searchParams.get('resultRecordCount')).toBe('240');
    expect(metarUrls[3]?.searchParams.get('where')).toBe('1=1');
    expect(metarUrls[3]?.searchParams.get('resultRecordCount')).toBe('320');

    // Failed refresh returns stale cached observations
    vi.advanceTimersByTime(5 * 60_000);
    fetchMock.mockResolvedValueOnce(new Response('err', { status: 503 }));
    expect(await fm.fetchViewportMetars(boundsA, 9.0)).toEqual([]);
  });
});

describe('urlState uncovered branches', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses all layer flags, aliases, clamping, negative-zero bearing, and invalid inputs', () => {
    expect(parseUrlHash(null as unknown as string).hasAnyParam).toBe(false);

    // Hash without leading '#', malformed map, pitch without map, bearing without map
    const pitchOnly = parseUrlHash('map=5/40&p=45&b=45');
    expect(pitchOnly.map).toEqual({ center: [-96.5, 42.5], zoom: 3.7, pitch: 45, bearing: 45 });
    expect(pitchOnly.view3D).toBe(true);

    const bearingNoMap = parseUrlHash('#b=270&p=&map=abc/40/-90');
    expect(bearingNoMap.map).toBeUndefined();
    expect(bearingNoMap.hasAnyParam).toBe(true);

    // Pitch < 5 does not force view3D; explicit 3d=0 overrides pitch/stacked auto-3D; b=360 -> +0
    const explicit2d = parseUrlHash('#map=6/40/-90&3d=0&p=50&b=360&wind=stacked');
    expect(explicit2d.view3D).toBe(false);
    expect(Object.is(explicit2d.map?.bearing, 0)).toBe(true);

    const lowPitch = parseUrlHash('#map=6/40/-90&p=3&b=-270');
    expect(lowPitch.view3D).toBeUndefined();
    expect(lowPitch.map?.bearing).toBe(90);

    // Full suite of flags & aliases
    const full = parseUrlHash(
      '#base=SATellite&exag=0.1&bldg=0&relief=0&est3d=1&nerd=maybe&fronts=1&metars=true&aqi=smoke&accum=72h&tropical=1&f=1&alerts=0&sat=geocolor&spc=1&lsr=1&tracks=1&ltg=1&domes=0&rings=0&mode=us-noaa&winter=0&pal=radarscope&dbz=17&bloom=1&flow=0&dome=kokx&m=vel&t=1.54&split=0&m2=rho&vol=0&vdbz=22.4&vexag=3.14&vdens=1.356&tm=BVEL&pin=99,-999',
    );
    expect(full.basemap).toBe('satellite');
    expect(full.terrainExaggeration).toBe(0.5);
    expect(full.buildings3D).toBe(false);
    expect(full.stormRelief3D).toBe(false);
    expect(full.estimatedRelief3D).toBe(true);
    expect(full.frontsEnabled).toBe(true);
    expect(full.metarsEnabled).toBe(true);
    expect(full.airQualityMode).toBe('aqi');
    expect(full.precipAccumMode).toBe('qpe72');
    expect(full.tropicalEnabled).toBe(true);
    expect(full.futureEnabled).toBe(true);
    expect(full.nwsAlerts).toBe(false);
    expect(full.satellite).toBe('geocolor');
    expect(full.spcOutlook).toBe(true);
    expect(full.stormReports).toBe(true);
    expect(full.proMode).toBe(true);
    expect(full.stormTracks).toBe(true);
    expect(full.lightning).toBe(true);
    expect(full.radarDomes).toBe(false);
    expect(full.rangeRings).toBe(false);
    expect(full.compositeMode).toBe('us-noaa');
    expect(full.winterPrecip).toBe(false);
    expect(full.palette).toBe('radarscope');
    expect(full.minDbz).toBe(15);
    expect(full.stormBloom).toBe(true);
    expect(full.liquidFlow).toBe(false);
    expect(full.domeId).toBe('KOKX');
    expect(full.moment).toBe('VEL');
    expect(full.tiltDeg).toBe(1.5);
    expect(full.splitView).toBe(false);
    expect(full.secondaryMoment).toBe('RHO');
    expect(full.volumetric3D).toBe(false);
    expect(full.volCutoffDbz).toBe(22);
    expect(full.volExaggeration).toBe(3.1);
    expect(full.volDensity).toBe(1.36);
    expect(full.tdwrProduct).toBe('bvel');
    expect(full.pin).toEqual({ lat: 85, lon: -180 });

    // Wind, temp, AQI, accum, spc=0, lsr=0, invalid dome/tilt/pin branches
    const variants1 = parseUrlHash(
      '#wind=0&temp=off&aqi=uv&accum=snow&spc=0&lsr=0&dome=TOO_LONG_ID&t=0.05&pin=40.5',
    );
    expect(variants1.windEnabled).toBe(false);
    expect(variants1.tempEnabled).toBe(false);
    expect(variants1.airQualityMode).toBe('uv');
    expect(variants1.precipAccumMode).toBe('snow');
    expect(variants1.spcOutlook).toBe(false);
    expect(variants1.stormReports).toBe(false);
    expect(variants1.proMode).toBeUndefined();
    expect(variants1.domeId).toBeUndefined();
    expect(variants1.tiltDeg).toBeUndefined();
    expect(variants1.pin).toBeUndefined();

    const variants2 = parseUrlHash(
      '#wind=1&temp=dp&aqi=0&accum=off&t=30&pin=abc,-74&tm=bogus&m=bogus&pal=bogus&mode=bogus&sat=bogus',
    );
    expect(variants2.windEnabled).toBe(true);
    expect(variants2.windAltitude).toBe('10m');
    expect(variants2.tempEnabled).toBe(true);
    expect(variants2.tempField).toBe('dewpoint');
    expect(variants2.airQualityMode).toBe('off');
    expect(variants2.precipAccumMode).toBe('off');
    expect(variants2.tiltDeg).toBeUndefined();
    expect(variants2.pin).toBeUndefined();

    const variants3 = parseUrlHash('#wind=bogus&temp=bogus&aqi=bogus&accum=24h');
    expect(variants3.windEnabled).toBeUndefined();
    expect(variants3.tempEnabled).toBeUndefined();
    expect(variants3.airQualityMode).toBeUndefined();
    expect(variants3.precipAccumMode).toBe('qpe24');

    // Stacked wind without explicit 3d/pitch auto-enables 3D view
    const stackedAuto3d = parseUrlHash('#wind=stacked');
    expect(stackedAuto3d.windEnabled).toBe(true);
    expect(stackedAuto3d.windAltitude).toBe('stacked');
    expect(stackedAuto3d.view3D).toBe(true);
  });

  it('serializes all non-default flags, precision, TDWR, volumetric params, and NaN fallbacks', () => {
    const defaultHash = serializeUrlHash(
      makeDefaultShareableState({
        camera: { center: [-73.17, 40.26], zoom: 6.5 },
        selectedStationId: 'KBOX',
        selectedStationType: 'WSR-88D',
        volumetric3D: false,
      }),
    );
    expect(defaultHash).toBe('#map=6.50/40.260/-73.170&dome=KBOX');

    // Non-finite camera fields & NaN pin fall back safely; zoom >= 8 uses 4 decimals
    const nanHash = serializeUrlHash(
      makeDefaultShareableState({
        camera: {
          center: [Number.NaN, Number.POSITIVE_INFINITY],
          zoom: Number.NaN,
          pitch: Number.NaN,
          bearing: Number.NaN,
        },
        selectedPin: { lat: Number.NaN, lon: -74 },
      }),
    );
    expect(nanHash).toBe('#map=3.70/42.500/-96.500');

    const fullHash = serializeUrlHash(
      makeDefaultShareableState({
        camera: { center: [-97.2784, 35.3331], zoom: 9.5, pitch: 48, bearing: -18 },
        basemap: 'earth',
        view3D: true,
        terrainExaggeration: 2.0,
        buildings3D: false,
        stormRelief3D: false,
        estimatedRelief3D: true,
        proMode: true,
        frontsEnabled: true,
        metarsEnabled: true,
        airQualityMode: 'uv',
        precipAccumMode: 'snow',
        tropicalEnabled: true,
        futureEnabled: true,
        overlays: {
          satellite: 'ir',
          nwsAlerts: false,
          spcOutlook: true,
          stormReports: true,
          stormTracks: true,
          lightning: true,
          radarDomes: false,
          rangeRings: false,
        },
        compositeMode: 'us-noaa',
        winterPrecip: false,
        palette: 'colorblind',
        minDbz: 20,
        stormBloom: true,
        liquidFlow: false,
        selectedStationId: 'KTLX',
        selectedStationType: 'WSR-88D',
        selectedMoment: 'ZDR',
        selectedElevationDeg: 2.4,
        splitView: true,
        secondaryMoment: 'VEL',
        volumetric3D: true,
        volCutoffDbz: 25,
        volExaggeration: 3.1,
        volDensity: 1.4,
      }),
    );
    expect(fullHash).toContain('map=9.50/35.3331/-97.2784');
    expect(fullHash).toContain('base=earth');
    expect(fullHash).toContain('exag=2.00');
    expect(fullHash).toContain('bldg=0');
    expect(fullHash).toContain('relief=0');
    expect(fullHash).toContain('est3d=1');
    expect(fullHash).toContain('fronts=1');
    expect(fullHash).toContain('metars=1');
    expect(fullHash).toContain('aqi=uv');
    expect(fullHash).toContain('accum=snow');
    expect(fullHash).toContain('tropical=1');
    expect(fullHash).toContain('f=1');
    expect(fullHash).toContain('alerts=0');
    expect(fullHash).toContain('sat=ir');
    expect(fullHash).toContain('spc=1');
    expect(fullHash).toContain('lsr=1');
    expect(fullHash).toContain('tracks=1');
    expect(fullHash).toContain('ltg=1');
    expect(fullHash).toContain('domes=0');
    expect(fullHash).toContain('rings=0');
    expect(fullHash).toContain('mode=us-noaa');
    expect(fullHash).toContain('winter=0');
    expect(fullHash).toContain('pal=colorblind');
    expect(fullHash).toContain('dbz=20');
    expect(fullHash).toContain('bloom=1');
    expect(fullHash).toContain('flow=0');
    expect(fullHash).toContain('t=2.4');
    expect(fullHash).not.toContain('m2=');
    expect(fullHash).toContain('vdbz=25');
    expect(fullHash).toContain('vexag=3.1');
    expect(fullHash).toContain('vdens=1.40');

    // AQI='aqi', accum='qpe24' & 'qpe72', TDWR default & bvel, volumetric with defaults omitted
    const tdwrBvel = serializeUrlHash(
      makeDefaultShareableState({
        airQualityMode: 'aqi',
        precipAccumMode: 'qpe24',
        selectedStationId: 'TJFK',
        selectedStationType: 'TDWR',
        tdwrProduct: 'bvel',
      }),
    );
    expect(tdwrBvel).toContain('aqi=1');
    expect(tdwrBvel).toContain('accum=24h');
    expect(tdwrBvel).toContain('dome=TJFK');
    expect(tdwrBvel).toContain('tm=bvel');

    const tdwrDefault = serializeUrlHash(
      makeDefaultShareableState({
        precipAccumMode: 'qpe72',
        selectedStationId: 'TJFK',
        selectedStationType: 'TDWR',
        tdwrProduct: 'bref1',
      }),
    );
    expect(tdwrDefault).toContain('accum=72h');
    expect(tdwrDefault).not.toContain('tm=');

    const volDefaults = serializeUrlHash(
      makeDefaultShareableState({
        selectedStationId: 'KOKX',
        selectedStationType: 'WSR-88D',
        volumetric3D: true,
        volCutoffDbz: 15,
        volExaggeration: 2.2,
        volDensity: 1.1,
      }),
    );
    expect(volDefaults).toContain('vol=1');
    expect(volDefaults).not.toContain('vdbz=');
    expect(volDefaults).not.toContain('vexag=');
    expect(volDefaults).not.toContain('vdens=');
  });

  it('copies via Async Clipboard API and falls back to legacy execCommand safely', async () => {
    expect(await copyTextToClipboard('')).toBe(false);

    // Async Clipboard API succeeds
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(await copyTextToClipboard('https://baric.app/#map=5/40/-90')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('https://baric.app/#map=5/40/-90');

    // Async Clipboard API fails & no document -> returns false
    writeText.mockRejectedValueOnce(new Error('denied'));
    expect(await copyTextToClipboard('fallback')).toBe(false);

    // Legacy execCommand copy succeeds and restores previous focus
    vi.stubGlobal('navigator', {});
    const focus = vi.fn<(opts?: FocusOptions) => void>();
    const select = vi.fn<() => void>();
    const remove = vi.fn<() => void>();
    const setAttribute = vi.fn<(k: string, v: string) => void>();
    const append = vi.fn<(node: unknown) => void>();
    const execCommand = vi.fn<(cmd: string) => boolean>(() => true);
    vi.stubGlobal('document', {
      activeElement: { focus },
      createElement: vi.fn<() => Record<string, unknown>>(() => ({
        value: '',
        style: { cssText: '' },
        setAttribute,
        select,
        remove,
      })),
      body: { append },
      execCommand,
    });

    expect(await copyTextToClipboard('legacy-ok')).toBe(true);
    expect(append).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });

    // Legacy execCommand throws -> returns false while still cleaning up
    execCommand.mockImplementationOnce(() => {
      throw new Error('execCommand blocked');
    });
    expect(await copyTextToClipboard('legacy-throw')).toBe(false);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenCalledTimes(2);
  });
});

describe('telemetry provider uncovered branches', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('handles storage errors, SSR/no-window guards, ignored messages, and fetch fallback', async () => {
    // Exercise BARIC_BUILD_ID string branch (trimmed & blank fallback)
    vi.stubGlobal('BARIC_BUILD_ID', ' 2.4.1-beta ');
    const telemetryWithBuild = await import('../src/providers/telemetry');
    expect(telemetryWithBuild.APP_VERSION).toBe('2.4.1-beta');

    vi.resetModules();
    vi.stubGlobal('BARIC_BUILD_ID', '   ');
    const telemetryBlankBuild = await import('../src/providers/telemetry');
    expect(telemetryBlankBuild.APP_VERSION).toBe('1.0.0');

    // No window -> reportClientError & initErrorTelemetry are safe no-ops
    vi.resetModules();
    vi.stubGlobal('BARIC_BUILD_ID', undefined);
    vi.stubGlobal('window', undefined);
    const telemetryNoWin = await import('../src/providers/telemetry');
    const noopCleanup = telemetryNoWin.initErrorTelemetry();
    noopCleanup();
    telemetryNoWin.reportClientError('js_error', 'Ignored when SSR');

    // Restricted localStorage throws on get/set/remove
    vi.resetModules();
    const throwingStorage = {
      getItem: vi.fn<() => string | null>(() => {
        throw new Error('storage blocked');
      }),
      setItem: vi.fn<() => void>(() => {
        throw new Error('storage blocked');
      }),
      removeItem: vi.fn<() => void>(() => {
        throw new Error('storage blocked');
      }),
    };
    const fetchMock = vi.fn<typeof fetch>(() => Promise.reject(new Error('network')));
    const sendBeacon = vi.fn<() => boolean>(() => false);
    vi.stubGlobal('window', {
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    });
    vi.stubGlobal('localStorage', throwingStorage);
    vi.stubGlobal('navigator', { sendBeacon });
    vi.stubGlobal('fetch', fetchMock);

    const telemetry = await import('../src/providers/telemetry');
    expect(telemetry.isTelemetryEnabled()).toBe(true);
    expect(() => telemetry.setTelemetryEnabled(false)).not.toThrow();
    expect(() => telemetry.setTelemetryEnabled(true)).not.toThrow();

    // All ignored message filters
    telemetry.reportClientError('js_error', '');
    telemetry.reportClientError('js_error', null as unknown as string);
    telemetry.reportClientError('js_error', 'Load failed');
    telemetry.reportClientError('js_error', 'Script error.');
    telemetry.reportClientError('js_error', 'moz-extension://xyz/script.js');
    telemetry.reportClientError('webgl_error', 'GPUInitializationError');
    telemetry.reportClientError('webgl_error', 'WebGL2 is required');
    telemetry.reportClientError('webgl_error', 'Failed to initialize WebGL context');
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // sendBeacon returns false -> falls back to fetch POST (and rejecting fetch is swallowed)
    telemetry.reportClientError('js_error', 'Beacon returned false error');
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getRequestUrl(fetchMock.mock.calls[0][0]).hostname).toBe('baric-api.mike10010100.com');

    // sendBeacon throws synchronously -> caught cleanly
    sendBeacon.mockImplementationOnce(() => {
      throw new Error('beacon exploded');
    });
    expect(() => telemetry.reportClientError('js_error', 'Beacon throws error')).not.toThrow();
  });

  it('wires window error and unhandledrejection listeners and cleans them up', async () => {
    const listeners = new Map<string, (ev: unknown) => void>();
    const addEventListener = vi.fn<(type: string, fn: (ev: unknown) => void) => void>(
      (type, fn) => {
        listeners.set(type, fn);
      },
    );
    const removeEventListener = vi.fn<(type: string, fn: (ev: unknown) => void) => void>((type) => {
      listeners.delete(type);
    });
    const sentPayloads: string[] = [];
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      sentPayloads.push(typeof init?.body === 'string' ? init.body : '');
      return Promise.resolve(new Response('ok', { status: 204 }));
    });
    vi.stubGlobal('window', { addEventListener, removeEventListener });
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('navigator', {}); // no sendBeacon -> uses fetch directly
    vi.stubGlobal('fetch', fetchMock);

    const telemetry = await import('../src/providers/telemetry');
    const cleanup = telemetry.initErrorTelemetry();
    expect(addEventListener).toHaveBeenCalledTimes(2);

    const onError = listeners.get('error');
    const onRejection = listeners.get('unhandledrejection');
    expect(onError).toBeTypeOf('function');
    expect(onRejection).toBeTypeOf('function');

    onError?.({ filename: 'https://baric.app/assets/app.js', message: 'Boom', lineno: 42 });
    onError?.({ filename: 'https://baric.app/assets/b.js', message: 'NoLine' });
    onError?.({ filename: '', message: '', error: new Error('Inner failure') });
    onError?.({ filename: '', message: '', error: 'non-error' });

    onRejection?.({ reason: new TypeError('Bad arg') });
    onRejection?.({ reason: 'Plain string rejection' });
    onRejection?.({ reason: { code: 500 } });

    const parsed = sentPayloads.map((p) => JSON.parse(p) as { kind: string; message: string });
    expect(parsed.map((p) => p.message)).toEqual([
      'Boom (app.js:42)',
      'NoLine (b.js:0)',
      'Inner failure',
      'Uncaught error',
      'TypeError: Bad arg',
      'Plain string rejection',
      'Unhandled promise rejection',
    ]);

    cleanup();
    expect(removeEventListener).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(0);
  });

  it('handles /v1/health sanitization defaults, backoff windows, abort non-backoff, and stale fallback', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const telemetry = await import('../src/providers/telemetry');

    // HTTP 503 sets 15s backoff window
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    expect(await telemetry.fetchBaricSystemHealth()).toBeNull();
    // Second call during backoff does not call fetch
    expect(await telemetry.fetchBaricSystemHealth()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past 15s backoff -> non-object/array JSON sets backoff again
    vi.advanceTimersByTime(16_000);
    fetchMock.mockResolvedValueOnce(jsonResponse(['not-an-object']));
    expect(await telemetry.fetchBaricSystemHealth()).toBeNull();
    expect(await telemetry.fetchBaricSystemHealth()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Advance past backoff -> aborted signal rejects WITHOUT setting backoff
    vi.advanceTimersByTime(16_000);
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await telemetry.fetchBaricSystemHealth(ctrl.signal)).toBeNull();

    // Immediate next call is NOT backed off -> fetches valid payload with defaults & messy rows
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        activePushSubscribers: Number.NaN,
        upstreams: [
          null,
          ['array'],
          {
            provider: 'nws-alerts',
            ok: 0,
            status_code: 'bad',
            latency_ms: Number.NaN,
            detail: 42,
            consecutive_fails: null,
            checked_at: Number.POSITIVE_INFINITY,
          },
        ],
      }),
    );
    const health = await telemetry.fetchBaricSystemHealth();
    expect(health?.service).toBe('baric-api');
    expect(health?.version).toBe(telemetry.APP_VERSION);
    expect(health?.activePushSubscribers).toBe(0);
    expect(health?.upstreams).toEqual([
      {
        provider: 'nws-alerts',
        ok: 0,
        status_code: 0,
        latency_ms: 0,
        detail: '',
        consecutive_fails: 0,
        checked_at: 0,
      },
    ]);

    // Advance past 60s cache TTL -> network throw sets backoff and returns stale healthCache
    vi.advanceTimersByTime(61_000);
    fetchMock.mockRejectedValueOnce(new Error('dns failure'));
    expect(await telemetry.fetchBaricSystemHealth()).toBe(health);
    // Backoff returns stale cache without fetching
    const callsAfterFail = fetchMock.mock.calls.length;
    expect(await telemetry.fetchBaricSystemHealth()).toBe(health);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFail);

    // Advance past backoff -> non-array upstreams defaults to []
    vi.advanceTimersByTime(16_000);
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: false, upstreams: 'none' }));
    const fresh = await telemetry.fetchBaricSystemHealth();
    expect(fresh?.ok).toBe(false);
    expect(fresh?.upstreams).toEqual([]);
  });
});

describe('units utility uncovered branches', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads and saves unit preferences with validation, presets, and storage error resilience', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(loadUnitPreferences()).toEqual(IMPERIAL_UNIT_PREFS);

    saveUnitPreferences(METRIC_UNIT_PREFS);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(loadUnitPreferences()).toEqual(METRIC_UNIT_PREFS);

    const custom: UnitPreferences = { temp: 'C', wind: 'kt', pressure: 'inHg', distance: 'km' };
    saveUnitPreferences(custom);
    expect(loadUnitPreferences()).toEqual(custom);
    expect(detectUnitPreset(custom)).toBe('custom');

    // Saving imperial clears stored key
    saveUnitPreferences(IMPERIAL_UNIT_PREFS);
    expect(storage.removeItem).toHaveBeenCalledTimes(1);
    expect(loadUnitPreferences()).toEqual(IMPERIAL_UNIT_PREFS);

    // Invalid per-field values fall back to imperial defaults
    storage.store.set(
      'baric:unit-prefs-v1',
      JSON.stringify({ temp: 'K', wind: 'furlongs', pressure: 'atm', distance: 'nm' }),
    );
    expect(loadUnitPreferences()).toEqual(IMPERIAL_UNIT_PREFS);

    // Null / primitive / malformed JSON payloads fall back safely
    storage.store.set('baric:unit-prefs-v1', 'null');
    expect(loadUnitPreferences()).toEqual(IMPERIAL_UNIT_PREFS);
    storage.store.set('baric:unit-prefs-v1', '42');
    expect(loadUnitPreferences()).toEqual(IMPERIAL_UNIT_PREFS);
    storage.store.set('baric:unit-prefs-v1', '{not-json');
    expect(loadUnitPreferences()).toEqual(IMPERIAL_UNIT_PREFS);

    // Throwing localStorage handled cleanly
    vi.stubGlobal('localStorage', {
      getItem: vi.fn<() => string | null>(() => {
        throw new Error('blocked');
      }),
      setItem: vi.fn<() => void>(() => {
        throw new Error('blocked');
      }),
      removeItem: vi.fn<() => void>(() => {
        throw new Error('blocked');
      }),
    });
    expect(loadUnitPreferences()).toEqual(IMPERIAL_UNIT_PREFS);
    expect(() => saveUnitPreferences(METRIC_UNIT_PREFS)).not.toThrow();
    expect(() => saveUnitPreferences(IMPERIAL_UNIT_PREFS)).not.toThrow();
  });

  it('covers all wind labels, preference summaries, and formatter edge values', () => {
    expect(windUnitLabel('mph')).toBe('mph');
    expect(windUnitLabel('kt')).toBe('kt');
    expect(windUnitLabel('kmh')).toBe('km/h');
    expect(windUnitLabel('ms')).toBe('m/s');

    expect(summarizeUnitPreferences(IMPERIAL_UNIT_PREFS)).toBe('°F · mph · inHg');
    expect(summarizeUnitPreferences(METRIC_UNIT_PREFS)).toBe('°C · km/h · hPa');

    expect(formatTempDeg(-40, 'imperial')).toBe('-40°');
    expect(formatTempWithUnit(-40, 'metric')).toBe('-40°C');
    expect(formatTempDeg(Number.NEGATIVE_INFINITY, 'metric')).toBe('—');
    expect(formatTempWithUnit(Number.NaN, 'imperial')).toBe('—');

    expect(formatWindSpeedKmh(Number.NaN, 'imperial')).toBe('0 mph');
    expect(formatWindSpeedKmh(Number.POSITIVE_INFINITY, 'metric')).toBe('0 km/h');
    expect(formatWindSpeedKmh(0, { ...METRIC_UNIT_PREFS, wind: 'ms' })).toBe('0.0 m/s');
    expect(formatWindSpeedKt(Number.NaN, 'imperial')).toBe('0 mph');
    expect(formatWindSpeedKt(100, 'metric')).toBe('185 km/h');

    expect(formatPressureHpa(870, 'imperial')).toBe('25.69 inHg');
    expect(formatPressureHpa(1085.7, 'metric')).toBe('1085.7 hPa');
    expect(formatPressureHpa(Number.NEGATIVE_INFINITY, 'imperial')).toBe('--');
  });
});
