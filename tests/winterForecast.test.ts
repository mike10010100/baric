import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOpenMeteoCooldowns,
  recordOpenMeteoThrottle,
} from '../src/providers/openMeteoCooldown';
import {
  FORECAST_6H_STEPS,
  buildWinterForecastLabelsGeoJson,
  buildWpcQpfTileUrl,
  clearWinterForecastCaches,
  extractForecastSliceAsAccumGrid,
  fetchNdfdPolygons,
  fetchNdfdTimeWindows,
  fetchWinterForecastGrid,
  formatForecastAmount,
  formatForecastStepLabel,
  formatNdfdBandLabel,
  normalizeForecastStep,
  parseWinterForecastGridResponse,
  resolveForecastSliceIndex,
  resolveNdfdBandSpec,
  sampleWinterForecastAt,
  viewportIntersectsConus,
  winterForecastGridCoversViewport,
} from '../src/providers/winterForecast';
import { IMPERIAL_UNIT_PREFS, METRIC_UNIT_PREFS } from '../src/utils/units';
import { parseUrlHash, serializeUrlHash } from '../src/utils/urlState';

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function makeHourlyForecastPoint(opts: {
  startIso?: string;
  hours?: number;
  snowPerHr?: number;
  precipPerHr?: number;
  rainPerHr?: number;
  tempC?: number;
  weatherCode?: number;
}) {
  const startMs = Date.parse(opts.startIso ?? '2026-12-27T18:00:00Z');
  const hours = opts.hours ?? 76;
  const time: string[] = [];
  const precipitation: number[] = [];
  const snowfall: number[] = [];
  const rain: number[] = [];
  const temperature_2m: number[] = [];
  const weather_code: number[] = [];

  for (let i = 0; i < hours; i++) {
    time.push(new Date(startMs + i * 3600_000).toISOString().slice(0, 16));
    precipitation.push(opts.precipPerHr ?? 0);
    snowfall.push(opts.snowPerHr ?? 0);
    rain.push(opts.rainPerHr ?? 0);
    temperature_2m.push(opts.tempC ?? -2);
    weather_code.push(opts.weatherCode ?? 0);
  }
  return {
    hourly: { time, precipitation, snowfall, rain, temperature_2m, weather_code },
  };
}

describe('winterForecast provider — NOAA NDFD Snow/Ice, WPC QPF & Global 72h/6h Grid', () => {
  beforeEach(() => {
    clearWinterForecastCaches();
    clearOpenMeteoCooldowns();
  });

  afterEach(() => {
    clearWinterForecastCaches();
    clearOpenMeteoCooldowns();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('normalizes 6h forecast steps, WPC QPF layer IDs, CONUS intersection, and NDFD bands', () => {
    expect(FORECAST_6H_STEPS).toHaveLength(12);
    expect(normalizeForecastStep('total')).toBe('total');
    expect(normalizeForecastStep(Number.NaN)).toBe('total');
    expect(normalizeForecastStep(-10)).toBe(0);
    expect(normalizeForecastStep(11)).toBe(6);
    expect(normalizeForecastStep(75)).toBe(66);

    expect(resolveForecastSliceIndex('total')).toBe(-1);
    expect(resolveForecastSliceIndex(0)).toBe(0);
    expect(resolveForecastSliceIndex(66)).toBe(11);

    // WPC QPF MapServer export URLs: layer 9 = 72h Total, layers 13..24 = 00-06h .. 66-72h
    expect(buildWpcQpfTileUrl('total')).toContain('layers=show:9&f=image');
    expect(buildWpcQpfTileUrl(0)).toContain('layers=show:13&f=image');
    expect(buildWpcQpfTileUrl(18)).toContain('layers=show:16&f=image');
    expect(buildWpcQpfTileUrl(66)).toContain('layers=show:24&f=image');

    // CONUS viewport checks including antimeridian wrap & non-finite guard
    expect(viewportIntersectsConus({ west: -78, south: 42, east: -73, north: 45 })).toBe(true);
    expect(viewportIntersectsConus({ west: 282, south: 42, east: 287, north: 45 })).toBe(true);
    expect(viewportIntersectsConus({ west: -180, south: 10, east: 180, north: 60 })).toBe(true);
    expect(viewportIntersectsConus({ west: 5, south: 45, east: 15, north: 52 })).toBe(false);
    expect(viewportIntersectsConus({ west: -80, south: 55, east: -70, north: 65 })).toBe(false);
    expect(viewportIntersectsConus({ west: Number.NaN, south: 40, east: -70, north: 45 })).toBe(
      false,
    );

    // Band specs & imperial/metric formatting
    expect(resolveNdfdBandSpec('snow', 36).labelImp).toBe('24–36"');
    expect(resolveNdfdBandSpec('snow', 120).labelImp).toBe('>36"');
    expect(resolveNdfdBandSpec('snow', 0).labelImp).toBe('0–1"');
    expect(formatNdfdBandLabel('snow', 18, IMPERIAL_UNIT_PREFS)).toBe('12–18"');
    expect(formatNdfdBandLabel('snow', 18, METRIC_UNIT_PREFS)).toBe('30–46 cm');

    expect(resolveNdfdBandSpec('ice', 3).labelImp).toBe('0.25–0.50"');
    expect(resolveNdfdBandSpec('ice', 99).labelImp).toBe('>2.0"');
    expect(resolveNdfdBandSpec('ice', 0).labelImp).toBe('≤0.10"');
    expect(formatNdfdBandLabel('ice', 3, IMPERIAL_UNIT_PREFS)).toBe('0.25–0.50"');
    expect(formatNdfdBandLabel('ice', 3, METRIC_UNIT_PREFS)).toBe('6–13 mm');

    // Step labels (with and without NDFD windows)
    expect(formatForecastStepLabel('total')).toBe('72h Total');
    const winLabel = formatForecastStepLabel(
      6,
      [
        { startMs: 1798394400000, endMs: 1798416000000, label: 'Sun 6P–12A' },
        { startMs: 1798416000000, endMs: 1798437600000, label: 'Mon 12A–6A' },
      ],
      1798394400000,
    );
    expect(winLabel).toBe('+6–12h · Mon 12A–6A');
    expect(formatForecastStepLabel(12, [], 1798394400000)).toMatch(/^\+12–18h · /);
  });

  it('fetches, caches, deduplicates, and sorts NDFD 6h windows and handles HTTP/network errors', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const parsed = new URL(requestUrl(input));
      expect(parsed.hostname).toBe('services9.arcgis.com');
      return new Response(
        JSON.stringify({
          features: [
            { attributes: { fromdate: 1798416000000, todate: 1798437600000 } },
            { attributes: { fromdate: 1798394400000, todate: 1798416000000 } },
            { attributes: { fromdate: 1798394400000, todate: 1798416000000 } }, // duplicate
            { attributes: { fromdate: 'bad', todate: 1798437600000 } },
          ],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const [a, b] = await Promise.all([fetchNdfdTimeWindows('snow'), fetchNdfdTimeWindows('snow')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(2);
    expect(a[0].startMs).toBeLessThan(a[1].startMs);
    expect(b).toEqual(a);

    // Warm cache hit
    const cached = await fetchNdfdTimeWindows('snow');
    expect(cached).toEqual(a);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // HTTP failure on ice returns []
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(new Response('err', { status: 503 })),
    );
    expect(await fetchNdfdTimeWindows('ice')).toEqual([]);

    // Network throw falls back to cached windows if expired or [] when cold
    clearWinterForecastCaches();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('network down')));
    expect(await fetchNdfdTimeWindows('ice')).toEqual([]);
  });

  it('fetches NDFD Snow/Ice polygons for 72h Total (with pagination) and 6h time slices, skipping non-CONUS', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      requestedUrls.push(url);
      const parsed = new URL(url);

      if (parsed.searchParams.get('returnDistinctValues') === 'true') {
        return new Response(
          JSON.stringify({
            features: [
              { attributes: { fromdate: 1798394400000, todate: 1798416000000 } },
              { attributes: { fromdate: 1798416000000, todate: 1798437600000 } },
            ],
          }),
          { status: 200 },
        );
      }

      const offset = parsed.searchParams.get('resultOffset');
      if (parsed.pathname.includes('NDFD_SnowFall_v1/FeatureServer/2') && !offset) {
        return new Response(
          JSON.stringify({
            type: 'FeatureCollection',
            properties: { exceededTransferLimit: true },
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'Polygon',
                  coordinates: [
                    [
                      [-76, 43],
                      [-75, 43],
                      [-75, 44],
                      [-76, 44],
                      [-76, 43],
                    ],
                  ],
                },
                properties: { grid_code: 36, label: '24 - 36' },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname.includes('NDFD_SnowFall_v1/FeatureServer/2') && offset === '1000') {
        return new Response(
          JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'Polygon',
                  coordinates: [
                    [
                      [-77, 43],
                      [-76, 43],
                      [-76, 44],
                      [-77, 44],
                      [-77, 43],
                    ],
                  ],
                },
                properties: { grid_code: 6, label: '3 - 6' },
              },
              { type: 'Feature', geometry: null, properties: { grid_code: 2 } },
            ],
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname.includes('NDFD_Ice_v1/FeatureServer/0')) {
        return new Response(
          JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'Polygon',
                  coordinates: [
                    [
                      [-76, 43],
                      [-75.5, 43],
                      [-75.5, 43.5],
                      [-76, 43.5],
                      [-76, 43],
                    ],
                  ],
                },
                properties: { gridcode: 3, label: '1/4 - 1/2' },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Non-CONUS returns empty immediately with 0 fetches
    const europe = await fetchNdfdPolygons(
      'snow',
      { west: 5, south: 45, east: 15, north: 52 },
      'total',
    );
    expect(europe.geoJson.features).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();

    // Tug Hill 72h Total paginates both pages, drops null geometry, and sorts ascending by sortOrder
    const tugHillVp = { west: -77.5, south: 42.8, east: -74.5, north: 44.6 };
    const [snowA, snowB] = await Promise.all([
      fetchNdfdPolygons('snow', tugHillVp, 'total'),
      fetchNdfdPolygons('snow', tugHillVp, 'total'),
    ]);
    expect(snowA.windowLabel).toBe('72h Total');
    expect(snowA.geoJson.features).toHaveLength(2);
    expect(snowA.geoJson.features[0].properties?.code).toBe(6);
    expect(snowA.geoJson.features[1].properties?.code).toBe(36);
    expect(snowA.geoJson.features[1].properties?.labelImp).toBe('24–36"');
    expect(snowB).toBe(snowA);

    // 6-hour Ice slice queries FeatureServer/0 with time= parameter
    const ice6h = await fetchNdfdPolygons('ice', tugHillVp, 6);
    expect(ice6h.geoJson.features).toHaveLength(1);
    expect(ice6h.geoJson.features[0].properties?.labelImp).toBe('0.25–0.50"');
    expect(
      requestedUrls.some((u) => {
        const p = new URL(u);
        return p.pathname.includes('NDFD_Ice_v1/FeatureServer/0') && p.searchParams.has('time');
      }),
    ).toBe(true);

    // 6-hour slice fallback when windows endpoint fails
    clearWinterForecastCaches();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const parsed = new URL(requestUrl(input));
        if (parsed.searchParams.get('returnDistinctValues') === 'true') {
          return new Response('err', { status: 500 });
        }
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: [] }), {
          status: 200,
        });
      }),
    );
    const fallback6h = await fetchNdfdPolygons('snow', tugHillVp, 12);
    expect(fallback6h.windowLabel).toMatch(/^\+12–18h · /);
    expect(fallback6h.geoJson.features).toEqual([]);
  });

  it('parses global 72h + 12x6h Open-Meteo grid, extracts slices, samples, formats, and honors 429 cooldown', async () => {
    const nowMs = Date.parse('2026-12-27T18:00:00Z');
    const box = { west: -80, south: 40, east: -70, north: 48, cols: 3, rows: 3 };
    // Cell 0..8: mix of heavy snow, freezing rain (WMO 66 + sub-freezing rain), and rain
    const items = Array.from({ length: 9 }, (_, idx) => {
      if (idx === 4) {
        return makeHourlyForecastPoint({
          startIso: '2026-12-27T18:00:00Z',
          snowPerHr: 1.0, // 72 cm total, 6 cm per 6h
          precipPerHr: 2.0,
          rainPerHr: 0.5,
          tempC: -0.2, // <= 0.5°C -> freezing rain ice accumulation
          weatherCode: 66,
        });
      }
      return makeHourlyForecastPoint({
        startIso: '2026-12-27T18:00:00Z',
        snowPerHr: 0.2,
        precipPerHr: 0.4,
        rainPerHr: 0.2,
        tempC: 0.2,
        weatherCode: 61,
      });
    });

    const grid = parseWinterForecastGridResponse(items, box, nowMs);
    expect(grid.hasSnowData).toBe(true);
    expect(grid.hasIceData).toBe(true);
    expect(grid.hasPrecipData).toBe(true);
    expect(grid.snow72Cm[4]).toBeCloseTo(72, 1);
    expect(grid.snow6hCm[4]).toBeCloseTo(6, 1);
    expect(grid.ice72Mm[4]).toBeCloseTo(144, 1);
    expect(grid.precip72Mm[4]).toBeCloseTo(144, 1);

    // Viewport coverage checks (including antimeridian & stale TTL)
    expect(
      winterForecastGridCoversViewport(grid, { west: -78, south: 42, east: -72, north: 46 }, nowMs),
    ).toBe(true);
    expect(
      winterForecastGridCoversViewport(
        grid,
        { west: -78, south: 42, east: -72, north: 46 },
        nowMs + 25 * 60_000,
      ),
    ).toBe(false);
    expect(
      winterForecastGridCoversViewport(null, { west: -78, south: 42, east: -72, north: 46 }),
    ).toBe(false);

    // Extract 72h total and 6h slice into PrecipAccumGrid layout
    const sliceTotal = extractForecastSliceAsAccumGrid(grid, 'total');
    expect(sliceTotal.snowDepthM[4]).toBeCloseTo(0.72, 2);
    expect(sliceTotal.rain72Mm[4]).toBeCloseTo(144, 1);
    expect(sliceTotal.rain24Mm[4]).toBeCloseTo(144, 1);

    const slice6h = extractForecastSliceAsAccumGrid(grid, 6);
    expect(slice6h.snowDepthM[4]).toBeCloseTo(0.06, 2);
    expect(slice6h.rain72Mm[4]).toBeCloseTo(12, 1);

    // Hover sampling & formatting (Imperial & Metric)
    expect(sampleWinterForecastAt(grid, 'snowFcst', 'total', 44, -75, IMPERIAL_UNIT_PREFS)).toBe(
      'Snow Fcst 28" (72h)',
    );
    expect(sampleWinterForecastAt(grid, 'snowFcst', 6, 44, -75, METRIC_UNIT_PREFS)).toBe(
      'Snow Fcst 6.0 cm (+6–12h)',
    );
    expect(sampleWinterForecastAt(grid, 'iceFcst', 0, 44, -75, IMPERIAL_UNIT_PREFS)).toContain(
      'Ice Fcst 0.47" (+0–6h)',
    );
    expect(sampleWinterForecastAt(grid, 'qpfFcst', 'total', 44, -75, METRIC_UNIT_PREFS)).toBe(
      'Precip Fcst 144 mm (72h)',
    );
    expect(
      sampleWinterForecastAt(grid, 'snowFcst', 'total', 10, -75, IMPERIAL_UNIT_PREFS),
    ).toBeNull();
    expect(
      sampleWinterForecastAt(null, 'snowFcst', 'total', 44, -75, IMPERIAL_UNIT_PREFS),
    ).toBeNull();

    // Format edge cases
    expect(formatForecastAmount('snowFcst', 0.1, IMPERIAL_UNIT_PREFS)).toBe('<0.1"');
    expect(formatForecastAmount('snowFcst', 5.08, IMPERIAL_UNIT_PREFS)).toBe('2.0"');
    expect(formatForecastAmount('snowFcst', 30, METRIC_UNIT_PREFS)).toBe('30 cm');
    expect(formatForecastAmount('iceFcst', 0.2, IMPERIAL_UNIT_PREFS)).toBe('Trace');
    expect(formatForecastAmount('iceFcst', 0.2, METRIC_UNIT_PREFS)).toBe('Trace');
    expect(formatForecastAmount('iceFcst', 6.35, METRIC_UNIT_PREFS)).toBe('6.3 mm');
    expect(formatForecastAmount('qpfFcst', 0.5, IMPERIAL_UNIT_PREFS)).toBe('<0.05"');
    expect(formatForecastAmount('qpfFcst', 280, IMPERIAL_UNIT_PREFS)).toBe('11.0"');
    expect(formatForecastAmount('qpfFcst', 4.5, METRIC_UNIT_PREFS)).toBe('4.5 mm');

    // Labels GeoJSON
    const labels = buildWinterForecastLabelsGeoJson(grid, 'snowFcst', 'total', IMPERIAL_UNIT_PREFS);
    expect(labels.features.length).toBeGreaterThan(0);
    expect(
      buildWinterForecastLabelsGeoJson(null, 'snowFcst', 'total', IMPERIAL_UNIT_PREFS).features,
    ).toEqual([]);

    // Network fetch + caching + 429 cooldown
    const gridFetchMock = vi.fn<typeof fetch>(async (input) => {
      const parsed = new URL(requestUrl(input));
      expect(parsed.hostname).toBe('api.open-meteo.com');
      expect(parsed.searchParams.get('forecast_days')).toBe('4');
      return new Response(JSON.stringify(items), { status: 200 });
    });
    vi.stubGlobal('fetch', gridFetchMock);
    const vp = { west: -78, south: 42, east: -72, north: 46 };
    const [g1, g2] = await Promise.all([fetchWinterForecastGrid(vp), fetchWinterForecastGrid(vp)]);
    expect(gridFetchMock).toHaveBeenCalledTimes(1);
    expect(g1).toBe(g2);

    // 429 records cooldown & throws; subsequent call during cooldown returns empty grid without hitting fetch
    clearWinterForecastCaches();
    const fetch429 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response('rate limited', { status: 429, headers: { 'Retry-After': '30' } }),
      );
    vi.stubGlobal('fetch', fetch429);
    await expect(fetchWinterForecastGrid(vp)).rejects.toThrow(/429/);

    const fetchAfterCooldown = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchAfterCooldown);
    recordOpenMeteoThrottle('forecast', 429, '30');
    const emptyWhileCooling = await fetchWinterForecastGrid(vp);
    expect(emptyWhileCooling.hasSnowData).toBe(false);
    expect(fetchAfterCooldown).not.toHaveBeenCalled();
  });

  it('round-trips snow-fcst, ice-fcst, qpf-fcst and fstep in URL hash state', () => {
    const parsedSnow = parseUrlHash('#map=7.00/43.750/-75.650&accum=snow-fcst&fstep=18');
    expect(parsedSnow.precipAccumMode).toBe('snowFcst');
    expect(parsedSnow.forecastAccumStep).toBe(18);

    const parsedIce = parseUrlHash('#accum=ice-fcst&fstep=total');
    expect(parsedIce.precipAccumMode).toBe('iceFcst');
    expect(parsedIce.forecastAccumStep).toBe('total');

    const parsedQpf = parseUrlHash('#accum=qpf&fstep=11');
    expect(parsedQpf.precipAccumMode).toBe('qpfFcst');
    expect(parsedQpf.forecastAccumStep).toBe(6);

    const serialized = serializeUrlHash({
      camera: { center: [-75.65, 43.75], zoom: 7 },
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
      precipAccumMode: 'snowFcst',
      forecastAccumStep: 24,
      wavesEnabled: false,
      tempEnabled: false,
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
      volCutoffDbz: 25,
      volExaggeration: 3,
      volDensity: 1,
      tdwrProduct: 'TZL',
      selectedPin: null,
    });
    expect(serialized).toContain('accum=snow-fcst');
    expect(serialized).toContain('fstep=24');
  });
});
