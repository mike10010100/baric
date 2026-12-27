import { describe, expect, it } from 'vitest';
import {
  buildPrecipAccumLabelsGeoJson,
  extractPointAccumFromHourly,
  formatAccumRain,
  formatAccumSnow,
  parsePrecipAccumGridResponse,
  precipAccumGridCoversViewport,
  samplePrecipAccumAt,
} from '../src/providers/precipAccum';
import type { UnitPreferences } from '../src/types/radar';

const IMPERIAL: UnitPreferences = {
  temp: 'F',
  wind: 'mph',
  distance: 'mi',
  pressure: 'inHg',
};

const METRIC: UnitPreferences = {
  temp: 'C',
  wind: 'kmh',
  distance: 'km',
  pressure: 'hPa',
};

function makeHourlySeries(hours: number, precipVal: number, snowVal: number) {
  const start = Date.UTC(2026, 11, 24, 0, 0, 0);
  const time: string[] = [];
  const precipitation: number[] = [];
  const snow_depth: number[] = [];
  for (let i = 0; i < hours; i++) {
    time.push(new Date(start + i * 3600_000).toISOString().slice(0, 16));
    precipitation.push(precipVal);
    snow_depth.push(snowVal);
  }
  return { hourly: { time, precipitation, snow_depth } };
}

describe('precipAccum provider', () => {
  it('sums trailing 24h and 72h precipitation up to nowMs and reads latest snow depth', () => {
    const raw = makeHourlySeries(80, 1.0, 0.35);
    const nowMs = Date.UTC(2026, 11, 27, 0, 0, 0); // hour index 72
    const res = extractPointAccumFromHourly(raw, nowMs);
    expect(res.rain24Mm).toBeCloseTo(24.0, 3);
    expect(res.rain72Mm).toBeCloseTo(72.0, 3);
    expect(res.snowDepthM).toBeCloseTo(0.35, 3);
  });

  it('parses gridded responses, checks viewport coverage, and bilinearly samples', () => {
    const nowMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    const items = [
      makeHourlySeries(75, 0.5, 0.1),
      makeHourlySeries(75, 1.5, 0.5),
      makeHourlySeries(75, 0.5, 0.1),
      makeHourlySeries(75, 1.5, 0.5),
    ];
    const grid = parsePrecipAccumGridResponse(
      items,
      { west: -110, south: 35, east: -100, north: 45, cols: 2, rows: 2 },
      nowMs,
    );
    expect(grid.hasRainData).toBe(true);
    expect(grid.hasSnowData).toBe(true);
    expect(
      precipAccumGridCoversViewport(grid, { west: -108, south: 37, east: -102, north: 43 }, nowMs),
    ).toBe(true);
    expect(
      precipAccumGridCoversViewport(grid, { west: -95, south: 37, east: -85, north: 43 }, nowMs),
    ).toBe(false);

    const mid = samplePrecipAccumAt(grid, 40, -105);
    expect(mid?.rain24Mm).toBeCloseTo(24.0, 2);
    expect(mid?.snowDepthM).toBeCloseTo(0.3, 2);
  });

  it('formats rain and snow cleanly in imperial and metric units and builds sparse labels', () => {
    expect(formatAccumRain(25.4, IMPERIAL)).toBe('1.00"');
    expect(formatAccumRain(15.2, METRIC)).toBe('15 mm');
    expect(formatAccumSnow(0.3048, IMPERIAL)).toBe('12"');
    expect(formatAccumSnow(0.3, METRIC)).toBe('30 cm');

    const nowMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    const items = [makeHourlySeries(75, 0.5, 0.25), makeHourlySeries(75, 0, 0)];
    const grid = parsePrecipAccumGridResponse(
      items,
      { west: -110, south: 35, east: -100, north: 45, cols: 2, rows: 1 },
      nowMs,
    );
    const rainLabels = buildPrecipAccumLabelsGeoJson(grid, 'qpe24', IMPERIAL);
    expect(rainLabels.features).toHaveLength(1);
    expect(rainLabels.features[0]?.properties?.label).toBe('0.47"');

    const snowLabels = buildPrecipAccumLabelsGeoJson(grid, 'snow', METRIC);
    expect(snowLabels.features).toHaveLength(1);
    expect(snowLabels.features[0]?.properties?.label).toBe('25 cm');
  });
});
