import { describe, expect, it } from 'vitest';
import {
  airQualityGridCoversViewport,
  buildAirNowMonitorsGeoJson,
  buildAirQualityLabelsGeoJson,
  classifyUsAqi,
  classifyUvIndex,
  formatPollutantAmount,
  parseAirNowMonitors,
  parseAirQualityGridResponse,
  parseSmokePlumesGeoJson,
  sampleAirQualityAt,
  summarizePointPollutants,
} from '../src/providers/airQuality';

describe('Air Quality & UV classifiers', () => {
  it('classifies US EPA AQI thresholds accurately', () => {
    expect(classifyUsAqi(24).label).toBe('Good');
    expect(classifyUsAqi(72).label).toBe('Moderate');
    expect(classifyUsAqi(125).label).toBe('Sensitive Groups');
    expect(classifyUsAqi(175).label).toBe('Unhealthy');
    expect(classifyUsAqi(240).label).toBe('Very Unhealthy');
    expect(classifyUsAqi(360).label).toBe('Hazardous');
  });

  it('classifies WMO UV index categories accurately', () => {
    expect(classifyUvIndex(1.5).label).toBe('Low');
    expect(classifyUvIndex(4.5).label).toBe('Moderate');
    expect(classifyUvIndex(6.8).label).toBe('High');
    expect(classifyUvIndex(9.2).label).toBe('Very High');
    expect(classifyUvIndex(11.4).label).toBe('Extreme');
  });
});

describe('Air Quality grid parsing, sampling & smoke plumes', () => {
  it('parses gridded Open-Meteo AQ payloads and bilinearly samples AQI & UV', () => {
    const items = [
      { hourly: { us_aqi: [20], pm2_5: [4.2], uv_index: [2.0] } },
      { hourly: { us_aqi: [60], pm2_5: [14.0], uv_index: [6.0] } },
      { hourly: { us_aqi: [40], pm2_5: [8.0], uv_index: [4.0] } },
      { hourly: { us_aqi: [80], pm2_5: [22.0], uv_index: [8.0] } },
    ];
    const grid = parseAirQualityGridResponse(
      items,
      { west: -120, south: 32, east: -116, north: 36, cols: 2, rows: 2 },
      1_700_000_000_000,
    );
    expect(grid.hasData).toBe(true);
    const mid = sampleAirQualityAt(grid, 34, -118, 0);
    expect(mid?.usAqi).toBeCloseTo(50, 1);
    expect(mid?.uvIndex).toBeCloseTo(5.0, 1);

    const aqiLabels = buildAirQualityLabelsGeoJson(grid, 'aqi', 0);
    expect(aqiLabels.features.length).toBeGreaterThan(0);
    expect(aqiLabels.features[0].properties?.label).toBe('AQI 20');

    expect(
      airQualityGridCoversViewport(
        grid,
        { west: -119.5, south: 32.5, east: -116.5, north: 35.5 },
        1_700_000_050_000,
      ),
    ).toBe(true);
  });

  it('filters NOAA NDGD smoke plumes to active timestamp and drops 0 - 3 noise', () => {
    const raw: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-120, 35],
                [-119, 35],
                [-119, 36],
                [-120, 36],
                [-120, 35],
              ],
            ],
          },
          properties: { smoke_classdesc: '0 - 3', todate: 1000 },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-120, 35],
                [-119, 35],
                [-119, 36],
                [-120, 36],
                [-120, 35],
              ],
            ],
          },
          properties: { smoke_classdesc: '25 - 63', todate: 1000 },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-120, 35],
                [-119, 35],
                [-119, 36],
                [-120, 36],
                [-120, 35],
              ],
            ],
          },
          properties: { smoke_classdesc: '63 - 158', todate: 2000 },
        },
      ],
    };

    const parsed = parseSmokePlumesGeoJson(raw);
    expect(parsed.features).toHaveLength(1);
    expect(parsed.features[0].properties?.tier).toBe(2);
    expect(parsed.features[0].properties?.color).toBe('#f97316');
  });
});

describe('EPA AirNow ground monitors & per-pollutant blending', () => {
  it('dedupes AirNow rows to the newest ValidTime, drops stale rows, and clamps sensor noise', () => {
    const now = 1_750_000_000_000;
    const monitors = parseAirNowMonitors(
      {
        features: [
          {
            attributes: {
              AQSID: '060371103',
              SiteName: 'Los Angeles - N. Main St',
              Latitude: 34.0665,
              Longitude: -118.2269,
              ValidTime: now - 90 * 60_000,
              OZONEPM_AQI: 42,
              PM25_AQI: 42,
              PM25: 10.1,
            },
          },
          {
            attributes: {
              AQSID: '060371103',
              SiteName: 'Los Angeles - N. Main St',
              Latitude: 34.0665,
              Longitude: -118.2269,
              ValidTime: now - 30 * 60_000,
              OZONEPM_AQI: 55,
              PM25_AQI: 55,
              OZONE_AQI: 38,
              PM25: -0.4,
              OZONE: 41.2,
              PM10: -30,
            },
          },
          {
            attributes: {
              AQSID: 'STALE001',
              SiteName: 'Old Site',
              Latitude: 34.0,
              Longitude: -118.2,
              ValidTime: now - 6 * 3600_000,
              OZONEPM_AQI: 80,
            },
          },
        ],
      },
      now,
    );

    expect(monitors).toHaveLength(1);
    expect(monitors[0].aqi).toBe(55);
    expect(monitors[0].concentrations.pm25).toBe(0);
    expect(monitors[0].concentrations.ozone).toBeCloseTo(41.2, 1);
    expect(monitors[0].concentrations.pm10).toBeNull();

    const geo = buildAirNowMonitorsGeoJson(monitors);
    expect(geo.features).toHaveLength(1);
    expect(geo.features[0].properties?.label).toBe('55');
    expect(geo.features[0].properties?.color).toBe('#eab308');
  });

  it('formats near-zero and standard pollutant concentrations cleanly', () => {
    expect(formatPollutantAmount('pm25', 0)).toBe('Under 1 µg/m³');
    expect(formatPollutantAmount('pm25', 0.4)).toBe('Under 1 µg/m³');
    expect(formatPollutantAmount('pm25', 12.34)).toBe('12.3 µg/m³');
    expect(formatPollutantAmount('ozone', 0.2)).toBe('Under 1 ppb');
    expect(formatPollutantAmount('ozone', 42.6)).toBe('43 ppb');
    expect(formatPollutantAmount('pm10', null)).toBe('—');
  });

  it('prefers nearest measured monitor within 40 km per pollutant and falls back to model', () => {
    const now = 1_750_000_000_000;
    const monitors = parseAirNowMonitors(
      {
        features: [
          {
            attributes: {
              AQSID: 'NEAR_PM',
              SiteName: 'Downtown PM',
              Latitude: 34.05,
              Longitude: -118.24,
              ValidTime: now - 15 * 60_000,
              OZONEPM_AQI: 68,
              PM25_AQI: 68,
              PM25: 19.4,
            },
          },
          {
            attributes: {
              AQSID: 'FAR_O3',
              SiteName: 'Far Away Ozone',
              Latitude: 34.8,
              Longitude: -118.24,
              ValidTime: now - 15 * 60_000,
              OZONEPM_AQI: 92,
              OZONE_AQI: 92,
              OZONE: 68,
            },
          },
        ],
      },
      now,
    );

    const summary = summarizePointPollutants(
      34.05,
      -118.24,
      monitors,
      {
        aqi: { pm25: 44, ozone: 51, pm10: 25 },
        concentrations: { pm25: 10.2, ozone: 39, pm10: 27 },
      },
      75,
    );

    expect(summary.source).toBe('measured');
    expect(summary.usAqi).toBe(68);
    expect(summary.dominantPollutant).toBe('pm25');
    expect(summary.modelPeak24hAqi).toBeNull();
    expect(summary.readings.map((r) => r.pollutant)).toEqual(['pm25', 'ozone', 'pm10']);
    expect(summary.readings[0].monitor?.siteName).toBe('Downtown PM');
    expect(summary.readings[1].monitor).toBeNull();

    const farSummary = summarizePointPollutants(
      48.85,
      2.35,
      monitors,
      {
        aqi: { pm25: 32, ozone: 48, pm10: null },
        concentrations: { pm25: 7.5, ozone: 36, pm10: null },
      },
      61,
    );
    expect(farSummary.source).toBe('modeled');
    expect(farSummary.usAqi).toBe(48);
    expect(farSummary.dominantPollutant).toBe('ozone');
    expect(farSummary.modelPeak24hAqi).toBe(61);
  });
});
