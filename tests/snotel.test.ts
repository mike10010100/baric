import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearRegisteredLazyCaches } from '../src/providers/lazyCacheRegistry';
import {
  buildSnotelGeoJson,
  fetchNearestSnotelObservation,
  fetchSnotelStationDetail,
  fetchSnotelStations,
  fetchViewportSnotel,
  findNearestSnotelStation,
  formatSnotelDelta,
  formatSnotelDepth,
  formatSnotelElevation,
  formatSnotelHoverLabel,
  formatSnotelPeakDate,
  formatSnotelSwe,
  isInSnotelCoverage,
  mergeSnotelHourlyItem,
  parseSnotelDailyItem,
  parseSnotelStationCatalog,
  selectViewportSnotelStations,
  snotelPctMedianColor,
} from '../src/providers/snotel';
import type { SnotelStationMeta } from '../src/types/radar';
import { IMPERIAL_UNIT_PREFS, METRIC_UNIT_PREFS } from '../src/utils/units';

const SAMPLE_STATIONS_RAW = [
  {
    stationTriplet: '669:CO:SNTL',
    stationId: '669',
    stateCode: 'CO',
    name: 'North Lost Trail',
    countyName: 'Gunnison',
    elevation: 9190,
    latitude: 39.07818,
    longitude: -107.14388,
  },
  {
    stationTriplet: '335:CO:SNTL',
    stationId: '335',
    stateCode: 'CO',
    name: 'Berthoud Summit',
    countyName: 'Grand',
    elevation: 11300,
    latitude: 39.80364,
    longitude: -105.77786,
  },
  {
    // Malformed row missing coordinates should be skipped cleanly
    stationTriplet: '999:CO:SNTL',
    stationId: '999',
    stateCode: 'CO',
    name: 'Invalid',
    latitude: null,
    longitude: null,
  },
];

const SAMPLE_DAILY_ITEM = {
  stationTriplet: '669:CO:SNTL',
  data: [
    {
      stationElement: { elementCode: 'SNWD', durationName: 'DAILY' },
      values: [
        { date: '2026-12-23', value: 21 },
        { date: '2026-12-24', value: 23 },
        { date: '2026-12-25', value: 24 },
        { date: '2026-12-26', value: 29 },
      ],
    },
    {
      stationElement: { elementCode: 'WTEQ', durationName: 'DAILY' },
      timingCentralTendencies: {
        medianPeak: { month: 4, day: 4, value: 17.4 },
      },
      values: [
        { date: '2026-12-23', value: 5.0, median: 5.4 },
        { date: '2026-12-24', value: 5.2, median: 5.5 },
        { date: '2026-12-25', value: 5.4, median: 5.7 },
        { date: '2026-12-26', value: 6.1, median: 5.8 },
      ],
    },
    {
      stationElement: { elementCode: 'TOBS', durationName: 'DAILY' },
      values: [
        { date: '2026-12-25', value: 16.5 },
        { date: '2026-12-26', value: 18.7 },
      ],
    },
  ],
};

const SAMPLE_HOURLY_ITEM = {
  stationTriplet: '669:CO:SNTL',
  data: [
    {
      stationElement: { elementCode: 'SNWD', durationName: 'HOURLY' },
      values: [
        { date: '2026-12-27 17:00', value: 30 },
        { date: '2026-12-27 18:00', value: 31 },
      ],
    },
    {
      stationElement: { elementCode: 'WTEQ', durationName: 'HOURLY' },
      values: [{ date: '2026-12-27 18:00', value: 6.4 }],
    },
    {
      stationElement: { elementCode: 'TOBS', durationName: 'HOURLY' },
      values: [{ date: '2026-12-27 18:00', value: 14.2 }],
    },
  ],
};

describe('USDA NRCS SNOTEL snowpack telemetry provider', () => {
  afterEach(() => {
    clearRegisteredLazyCaches();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('classifies Western US & Alaska coverage, colors, and imperial/metric formatting cleanly', () => {
    expect(isInSnotelCoverage(39.8, -105.78)).toBe(true); // Colorado
    expect(isInSnotelCoverage(61.2, -149.8)).toBe(true); // Alaska
    expect(isInSnotelCoverage(43.0, -75.6)).toBe(false); // New York
    expect(isInSnotelCoverage(48.8, 2.35)).toBe(false); // Paris
    expect(isInSnotelCoverage(Number.NaN, -105)).toBe(false);

    expect(snotelPctMedianColor(35)).toBe('#ef4444');
    expect(snotelPctMedianColor(68)).toBe('#f97316');
    expect(snotelPctMedianColor(88)).toBe('#eab308');
    expect(snotelPctMedianColor(102)).toBe('#22c55e');
    expect(snotelPctMedianColor(128)).toBe('#38bdf8');
    expect(snotelPctMedianColor(155)).toBe('#a855f7');
    expect(snotelPctMedianColor(null, 18)).toBe('#38bdf8');
    expect(snotelPctMedianColor(null, 0)).toBe('#94a3b8');

    expect(formatSnotelElevation(11300, IMPERIAL_UNIT_PREFS)).toBe('11,300 ft');
    expect(formatSnotelElevation(11300, METRIC_UNIT_PREFS)).toBe('3,444 m');
    expect(formatSnotelElevation(Number.NaN, IMPERIAL_UNIT_PREFS)).toBe('—');

    expect(formatSnotelDepth(36, IMPERIAL_UNIT_PREFS)).toBe('36"');
    expect(formatSnotelDepth(36, METRIC_UNIT_PREFS)).toBe('91 cm');
    expect(formatSnotelDepth(null, IMPERIAL_UNIT_PREFS)).toBe('—');

    expect(formatSnotelSwe(6.4, IMPERIAL_UNIT_PREFS)).toBe('6.4"');
    expect(formatSnotelSwe(6.4, METRIC_UNIT_PREFS)).toBe('163 mm');
    expect(formatSnotelSwe(null, METRIC_UNIT_PREFS)).toBe('—');

    expect(formatSnotelDelta(5, IMPERIAL_UNIT_PREFS)).toBe('+5"');
    expect(formatSnotelDelta(-2, IMPERIAL_UNIT_PREFS)).toBe('-2"');
    expect(formatSnotelDelta(0, IMPERIAL_UNIT_PREFS)).toBe('0"');
    expect(formatSnotelDelta(4, METRIC_UNIT_PREFS)).toBe('+10 cm');
    expect(formatSnotelDelta(0, METRIC_UNIT_PREFS)).toBe('0 cm');
    expect(formatSnotelDelta(null, IMPERIAL_UNIT_PREFS)).toBeNull();

    expect(formatSnotelPeakDate(4, 4)).toBe('Apr 4');
    expect(formatSnotelPeakDate(13, 1)).toBeNull();
    expect(formatSnotelPeakDate(null, 4)).toBeNull();
  });

  it('parses station catalog, daily history, 24h/72h deltas, % of median, and merges hourly updates', () => {
    const stations = parseSnotelStationCatalog(SAMPLE_STATIONS_RAW);
    expect(stations).toHaveLength(2);
    expect(parseSnotelStationCatalog('bad')).toEqual([]);

    const obs = parseSnotelDailyItem(stations[0], SAMPLE_DAILY_ITEM);
    expect(obs.snowDepthIn).toBe(29);
    expect(obs.snowDepth24hDeltaIn).toBe(5);
    expect(obs.snowDepth72hDeltaIn).toBe(8);
    expect(obs.sweIn).toBe(6.1);
    expect(obs.swe24hDeltaIn).toBe(0.7);
    expect(obs.sweMedianIn).toBe(5.8);
    expect(obs.swePctMedian).toBe(105);
    expect(obs.tempF).toBe(18.7);
    expect(obs.medianPeakMonth).toBe(4);
    expect(obs.medianPeakDay).toBe(4);
    expect(obs.medianPeakSweIn).toBe(17.4);
    expect(obs.dailyHistory).toHaveLength(4);

    const merged = mergeSnotelHourlyItem(obs, SAMPLE_HOURLY_ITEM);
    expect(merged.snowDepthIn).toBe(31);
    expect(merged.sweIn).toBe(6.4);
    expect(merged.swePctMedian).toBe(110);
    expect(merged.tempF).toBe(14.2);
    expect(merged.observedAt).toBe('2026-12-27 18:00');

    expect(mergeSnotelHourlyItem(obs, undefined)).toBe(obs);

    const gj = buildSnotelGeoJson([merged], IMPERIAL_UNIT_PREFS);
    expect(gj.features).toHaveLength(1);
    expect(gj.features[0].properties).toMatchObject({
      id: '669:CO:SNTL',
      name: 'North Lost Trail',
      color: '#22c55e',
      label: '31"\n110%',
    });

    expect(formatSnotelHoverLabel(merged, IMPERIAL_UNIT_PREFS)).toBe(
      'SNOTEL North Lost Trail (9,190 ft) · Depth 31" · 110% med',
    );
    expect(formatSnotelHoverLabel({ ...merged, swePctMedian: null }, METRIC_UNIT_PREFS)).toContain(
      'SWE 163 mm',
    );
  });

  it('spatially thins dense mountain viewports favoring highest elevation stations and finds nearest site', () => {
    const dense: SnotelStationMeta[] = Array.from({ length: 64 }, (_, i) => ({
      triplet: `${100 + i}:CO:SNTL`,
      stationId: String(100 + i),
      state: 'CO',
      name: `Peak ${i}`,
      county: 'Summit',
      elevationFt: 8500 + i * 70,
      lat: 38.1 + (i % 8) * 0.38,
      lon: -107.9 + Math.floor(i / 8) * 0.38,
    }));

    const vp = { west: -108, south: 38, east: -105, north: 41 };
    const lowZoom = selectViewportSnotelStations(dense, vp, 5.5);
    expect(lowZoom.length).toBeLessThanOrEqual(18);
    expect(lowZoom[0].elevationFt).toBeGreaterThanOrEqual(lowZoom[lowZoom.length - 1].elevationFt);

    const highZoom = selectViewportSnotelStations(dense, vp, 8.5);
    expect(highZoom.length).toBeLessThanOrEqual(36);
    expect(highZoom.length).toBeGreaterThan(lowZoom.length);

    const nearest = findNearestSnotelStation(
      39.08,
      -107.14,
      parseSnotelStationCatalog(SAMPLE_STATIONS_RAW),
      25,
    );
    expect(nearest?.station.triplet).toBe('669:CO:SNTL');
    expect(nearest?.distanceKm).toBeLessThan(2);
    expect(
      findNearestSnotelStation(40.7, -74.0, parseSnotelStationCatalog(SAMPLE_STATIONS_RAW), 45),
    ).toBeNull();
  });

  it('fetches, deduplicates, and caches station catalog, viewport batches, and nearest detail cleanly', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/stations')) {
        return new Response(JSON.stringify(SAMPLE_STATIONS_RAW), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (parsed.searchParams.get('duration') === 'HOURLY') {
        return new Response(JSON.stringify([SAMPLE_HOURLY_ITEM]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([SAMPLE_DAILY_ITEM]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Outside SNOTEL coverage skips network completely
    expect(await fetchNearestSnotelObservation(40.71, -74.0)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Concurrent station catalog loads deduplicate to 1 fetch
    const [catA, catB] = await Promise.all([fetchSnotelStations(), fetchSnotelStations()]);
    expect(catA).toHaveLength(2);
    expect(catB).toEqual(catA);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Viewport fetch loads daily batch and caches observations
    const vpObs = await fetchViewportSnotel(
      { west: -108, south: 38.5, east: -106.5, north: 39.5 },
      7,
    );
    expect(vpObs).toHaveLength(1);
    expect(vpObs[0].triplet).toBe('669:CO:SNTL');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Second identical viewport call hits observation cache without another API call
    const vpObsCached = await fetchViewportSnotel(
      { west: -108, south: 38.5, east: -106.5, north: 39.5 },
      7,
    );
    expect(vpObsCached).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Nearest observation enriches with hourly live data and caches detail
    const nearest = await fetchNearestSnotelObservation(39.08, -107.14, 45);
    expect(nearest?.obs.snowDepthIn).toBe(31);
    expect(nearest?.obs.observedAt).toBe('2026-12-27 18:00');
    const callsAfterNearest = fetchMock.mock.calls.length;
    const cachedDetail = await fetchSnotelStationDetail(catA[0]);
    expect(cachedDetail?.snowDepthIn).toBe(31);
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterNearest);

    // Graceful degradation on HTTP error after cache clear
    clearRegisteredLazyCaches();
    fetchMock.mockResolvedValueOnce(new Response('Upstream error', { status: 503 }));
    expect(await fetchSnotelStations()).toEqual([]);
  });
});
