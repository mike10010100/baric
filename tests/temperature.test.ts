import { describe, expect, it } from 'vitest';
import {
  buildTempLabelsGeoJson,
  describeDewpointComfort,
  sampleTemperatureAt,
  tempGridCoversViewport,
} from '../src/providers/temperature';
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
});
