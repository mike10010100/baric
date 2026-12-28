import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildTempLabelsGeoJson,
  describeDewpointComfort,
  fetchTemperatureGrid,
  sampleTemperatureAt,
  tempGridCoversViewport,
} from '../src/providers/temperature';
import { resolveTempLegendTicks } from '../src/providers/overlayMeta';
import { IMPERIAL_UNIT_PREFS, METRIC_UNIT_PREFS } from '../src/utils/units';
import type { TemperatureGrid } from '../src/types/radar';

function makeTempGrid(): TemperatureGrid {
  // 2x2 grid over LA coast (-119, 33) -> inland (-117, 35) across 2 hours
  // Hour 0: SW 16°C (61°F), SE 26°C (79°F), NW 14°C (57°F), NE 24°C (75°F)
  // Hour 1: +2°C warmer everywhere
  return {
    west: -119,
    south: 33,
    east: -117,
    north: 35,
    cols: 2,
    rows: 2,
    hours: 2,
    tempC: new Float32Array([16, 26, 14, 24, 18, 28, 16, 26]),
    dewpointC: new Float32Array([12, 20, 10, 18, 14, 22, 12, 20]),
    minTempC: 14,
    maxTempC: 28,
    hasData: true,
    fetchedAtMs: Date.now(),
  };
}

describe('surface temperature gradient grid and sampling', () => {
  it('bilinearly interpolates coast-to-inland gradients in space and time', () => {
    const grid = makeTempGrid();
    // Exact center at hour 0: average of [16, 26, 14, 24] = 20°C
    expect(sampleTemperatureAt(grid, 34.0, -118.0, 0)).toBeCloseTo(20.0, 4);
    // Exact center at hour 0.5: 21°C
    expect(sampleTemperatureAt(grid, 34.0, -118.0, 0.5)).toBeCloseTo(21.0, 4);
    // Coastal west edge at lat 33: 16°C vs inland east edge: 26°C
    expect(sampleTemperatureAt(grid, 33.0, -119.0, 0)).toBeCloseTo(16.0, 4);
    expect(sampleTemperatureAt(grid, 33.0, -117.0, 0)).toBeCloseTo(26.0, 4);
    // Outside bounds returns null
    expect(sampleTemperatureAt(grid, 40.0, -118.0, 0)).toBeNull();
  });

  it('refetches sharper local grid when zooming >2x into a coarse continental grid', () => {
    const coarse: TemperatureGrid = {
      west: -130,
      south: 25,
      east: -100,
      north: 50,
      cols: 12,
      rows: 10,
      hours: 1,
      tempC: new Float32Array(120).fill(20),
      minTempC: 20,
      maxTempC: 20,
      hasData: true,
      fetchedAtMs: Date.now(),
    };
    // Full regional view covered cleanly
    expect(tempGridCoversViewport(coarse, { west: -128, south: 27, east: -102, north: 48 })).toBe(
      true,
    );
    // Zoomed tightly into LA basin (2° span vs 30° grid span) -> triggers sharper local refetch!
    expect(
      tempGridCoversViewport(coarse, { west: -119, south: 33.4, east: -117, north: 34.8 }),
    ).toBe(false);
  });

  it('formats temperature point labels cleanly in both °F and °C', () => {
    const grid = makeTempGrid();
    const fcF = buildTempLabelsGeoJson(grid, 0, IMPERIAL_UNIT_PREFS);
    const fcC = buildTempLabelsGeoJson(grid, 0, METRIC_UNIT_PREFS);
    expect(fcF.features).toHaveLength(4);
    expect(fcF.features[0].properties?.label).toBe('61°');
    expect(fcC.features[0].properties?.label).toBe('16°');
  });

  it('samples and formats 2 m dew point gradients and human comfort tiers', () => {
    const grid = makeTempGrid();
    // Exact center at hour 0: average of [12, 20, 10, 18] = 15°C
    expect(sampleTemperatureAt(grid, 34.0, -118.0, 0, 'dewpoint')).toBeCloseTo(15.0, 4);
    // Exact center at hour 0.5: 16°C
    expect(sampleTemperatureAt(grid, 34.0, -118.0, 0.5, 'dewpoint')).toBeCloseTo(16.0, 4);

    const dpF = buildTempLabelsGeoJson(grid, 0, IMPERIAL_UNIT_PREFS, 'dewpoint');
    const dpC = buildTempLabelsGeoJson(grid, 0, METRIC_UNIT_PREFS, 'dewpoint');
    expect(dpF.features).toHaveLength(4);
    expect(dpF.features[0].properties?.label).toBe('54°');
    expect(dpC.features[0].properties?.label).toBe('12°');

    expect(describeDewpointComfort(5).label).toBe('Dry');
    expect(describeDewpointComfort(13).label).toBe('Comfortable');
    expect(describeDewpointComfort(17).label).toBe('Noticeable');
    expect(describeDewpointComfort(20).label).toBe('Muggy');
    expect(describeDewpointComfort(22.5).label).toBe('Oppressive');
    expect(describeDewpointComfort(26).label).toBe('Sweltering');
  });

  it('anchors map temperature labels to city coordinates when city anchors are provided', () => {
    const grid = makeTempGrid();
    const fc = buildTempLabelsGeoJson(grid, 0, IMPERIAL_UNIT_PREFS, 'temp', [
      { lat: 34.0, lon: -118.0, priority: 12 }, // exact center = 20°C = 68°F
      { lat: 33.0, lon: -119.0, priority: 24 }, // SW corner = 16°C = 61°F
      { lat: 48.0, lon: -122.0, priority: 10 }, // outside grid -> skipped
    ]);
    expect(fc.features).toHaveLength(2);
    expect(fc.features[0].geometry).toEqual({ type: 'Point', coordinates: [-118, 34] });
    expect(fc.features[0].properties).toMatchObject({
      label: '68°',
      priority: 12,
      anchored: 1,
      freezing: 0,
    });
    expect(fc.features[1].properties).toMatchObject({
      label: '61°',
      priority: 24,
      anchored: 1,
    });
  });

  it('positions temperature and dew point legend ticks at exact colormap percentages', () => {
    const tempF = resolveTempLegendTicks('temp', IMPERIAL_UNIT_PREFS);
    expect(tempF.map((t) => t.label)).toEqual(['-30°', '5°', '32°', '75°', '110°F']);
    expect(tempF.find((t) => t.label === '32°')?.pct).toBeCloseTo(43.8, 1);
    expect(tempF.find((t) => t.label === '75°')?.pct).toBeCloseTo(73.6, 1);

    const tempC = resolveTempLegendTicks('temp', METRIC_UNIT_PREFS);
    expect(tempC.find((t) => t.label === '0°')?.pct).toBeCloseTo(43.8, 1);

    const dpF = resolveTempLegendTicks('dewpoint', IMPERIAL_UNIT_PREFS);
    expect(dpF.map((t) => t.pct)).toEqual([0, 25, 50, 75, 100]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('recovers cleanly when an inflight grid request is aborted before a replacement starts', async () => {
    let calls = 0;
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      (_url, init) => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify(
              Array.from({ length: 182 }, () => ({
                hourly: {
                  temperature_2m: [10, 11, 12, 13, 14, 15, 16],
                  dew_point_2m: [4, 4, 4, 4, 4, 4, 4],
                },
              })),
            ),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const vp = { west: -75.5, south: 40.0, east: -73.0, north: 41.5 };
    const ctrl1 = new AbortController();
    const p1 = fetchTemperatureGrid(vp, ctrl1.signal).catch(() => null);
    ctrl1.abort();
    const ctrl2 = new AbortController();
    const grid = await fetchTemperatureGrid(vp, ctrl2.signal);
    await p1;

    expect(calls).toBe(2);
    expect(grid.hasData).toBe(true);
    expect(sampleTemperatureAt(grid, 40.7, -74.0, 0)).toBeCloseTo(10, 2);
  });
});
