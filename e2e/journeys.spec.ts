import { expect, test, type Locator, type Page } from '@playwright/test';

// Honor prefers-reduced-motion and use a crisp 1290×720 desktop viewport (> 1280px breakpoint)
// so headless SwiftShader WebGL2 stays fast and deterministic when all specs run in parallel.
test.use({ reducedMotion: 'reduce', viewport: { width: 1290, height: 720 } });

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const MINIMAL_MAP_STYLE = {
  version: 8,
  name: 'E2E Minimal Style',
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#0b1220' } }],
};

interface GeocodePlace {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  admin1: string;
  country: string;
  country_code: string;
}

const MOCK_GEOCODE_PLACES: GeocodePlace[] = [
  {
    id: 5419384,
    name: 'Denver',
    latitude: 39.7392,
    longitude: -104.9903,
    admin1: 'Colorado',
    country: 'United States',
    country_code: 'US',
  },
  {
    id: 5574991,
    name: 'Boulder',
    latitude: 40.015,
    longitude: -105.2705,
    admin1: 'Colorado',
    country: 'United States',
    country_code: 'US',
  },
  {
    id: 5403676,
    name: 'Truckee',
    latitude: 39.328,
    longitude: -120.183,
    admin1: 'California',
    country: 'United States',
    country_code: 'US',
  },
];

function fillNum(n: number, v: number): number[] {
  return Array.from({ length: n }, () => v);
}

function buildHourlyIsoList(hours: number, utcSuffix = false): string[] {
  const now = new Date();
  now.setMinutes(0, 0, 0);
  return Array.from({ length: hours }, (_, i) => {
    const iso = new Date(now.getTime() + i * 3_600_000).toISOString().slice(0, 16);
    return utcSuffix ? `${iso}Z` : iso;
  });
}

function buildDailyDateList(days: number): string[] {
  const now = new Date();
  now.setMinutes(0, 0, 0);
  return Array.from({ length: days }, (_, i) =>
    new Date(now.getTime() + i * 86_400_000).toISOString().slice(0, 10),
  );
}

function makeOpenMeteoPointPayload(lat: number, lon: number) {
  const now = new Date();
  now.setMinutes(0, 0, 0);
  const hourlyTimes = buildHourlyIsoList(26);
  const m15Times = Array.from({ length: 24 }, (_, i) =>
    new Date(now.getTime() + i * 900_000).toISOString().slice(0, 16),
  );
  const dailyDates = buildDailyDateList(10);

  return {
    latitude: lat,
    longitude: lon,
    elevation: 1609,
    utc_offset_seconds: -25200,
    current: {
      temperature_2m: 2.5,
      relative_humidity_2m: 82,
      dew_point_2m: -0.3,
      apparent_temperature: -1.1,
      is_day: 1,
      precipitation: 0,
      pressure_msl: 1018.4,
      weather_code: 3,
      wind_speed_10m: 14,
      wind_direction_10m: 240,
      wind_gusts_10m: 26,
    },
    minutely_15: {
      time: m15Times,
      precipitation: fillNum(24, 0),
      rain: fillNum(24, 0),
      snowfall: fillNum(24, 0),
      weather_code: fillNum(24, 3),
    },
    hourly: {
      time: hourlyTimes,
      temperature_2m: fillNum(26, 2.5),
      apparent_temperature: fillNum(26, -1.1),
      relative_humidity_2m: fillNum(26, 80),
      dew_point_2m: fillNum(26, -0.3),
      precipitation_probability: fillNum(26, 20),
      precipitation: fillNum(26, 0),
      snowfall: fillNum(26, 0),
      weather_code: fillNum(26, 3),
      pressure_msl: fillNum(26, 1018),
      wind_speed_10m: fillNum(26, 14),
      wind_direction_10m: fillNum(26, 240),
      wind_gusts_10m: fillNum(26, 26),
      temperature_925hPa: fillNum(26, -1),
      relative_humidity_925hPa: fillNum(26, 75),
      wind_speed_925hPa: fillNum(26, 22),
      wind_direction_925hPa: fillNum(26, 245),
      temperature_850hPa: fillNum(26, -4),
      relative_humidity_850hPa: fillNum(26, 70),
      wind_speed_850hPa: fillNum(26, 35),
      wind_direction_850hPa: fillNum(26, 250),
      temperature_700hPa: fillNum(26, -12),
      relative_humidity_700hPa: fillNum(26, 60),
      wind_speed_700hPa: fillNum(26, 48),
      wind_direction_700hPa: fillNum(26, 255),
      temperature_500hPa: fillNum(26, -26),
      relative_humidity_500hPa: fillNum(26, 50),
      wind_speed_500hPa: fillNum(26, 72),
      wind_direction_500hPa: fillNum(26, 260),
      freezing_level_height: fillNum(26, 1800),
      cape: fillNum(26, 50),
    },
    daily: {
      time: dailyDates,
      weather_code: fillNum(10, 3),
      temperature_2m_max: fillNum(10, 6),
      temperature_2m_min: fillNum(10, -4),
      precipitation_sum: fillNum(10, 0),
      snowfall_sum: fillNum(10, 0),
      precipitation_probability_max: fillNum(10, 20),
      wind_speed_10m_max: fillNum(10, 20),
    },
  };
}

function makeBatchedForecastItem(hours: number) {
  const times = buildHourlyIsoList(hours, true);
  return {
    current: {
      wind_speed_10m: 8.5,
      wind_direction_10m: 255,
      pressure_msl: 1016.2,
    },
    hourly: {
      time: times,
      temperature_2m: fillNum(hours, 12.5),
      dew_point_2m: fillNum(hours, 6.4),
      precipitation_probability: fillNum(hours, 15),
      precipitation: fillNum(hours, 0),
      rain: fillNum(hours, 0),
      snowfall: fillNum(hours, 0),
      weather_code: fillNum(hours, 2),
      wind_speed_10m: fillNum(hours, 14),
      wind_direction_10m: fillNum(hours, 255),
      wind_gusts_10m: fillNum(hours, 24),
      wind_speed_850hPa: fillNum(hours, 22),
      wind_direction_850hPa: fillNum(hours, 260),
      wind_speed_700hPa: fillNum(hours, 30),
      wind_direction_700hPa: fillNum(hours, 265),
      wind_speed_500hPa: fillNum(hours, 44),
      wind_direction_500hPa: fillNum(hours, 270),
      wind_speed_250hPa: fillNum(hours, 62),
      wind_direction_250hPa: fillNum(hours, 275),
      pressure_msl: fillNum(hours, 1016.2),
      visibility: fillNum(hours, 18000),
      temperature_925hPa: fillNum(hours, 7.5),
      temperature_850hPa: fillNum(hours, 3.0),
    },
  };
}

function makeAiEnsemblePayload() {
  const dates = buildDailyDateList(10);
  const daily: Record<string, unknown> = { time: dates };
  const suffixes = [
    'ecmwf_ifs025_ensemble',
    'ecmwf_aifs025_ensemble',
    'google_weathernext2_ensemble',
    'ncep_gefs_seamless',
  ];
  const memberTags = ['', '_member01', '_member02'];

  for (let sIdx = 0; sIdx < suffixes.length; sIdx++) {
    const suffix = suffixes[sIdx];
    for (let mIdx = 0; mIdx < memberTags.length; mIdx++) {
      const tag = memberTags[mIdx];
      const offset = (sIdx - 1.5) * 0.6 + (mIdx - 1) * 0.8;
      daily[`temperature_2m_max${tag}_${suffix}`] = dates.map((_, d) =>
        Number((6 + (d % 3) + offset).toFixed(1)),
      );
      daily[`temperature_2m_min${tag}_${suffix}`] = dates.map((_, d) =>
        Number((-4 + (d % 2) + offset).toFixed(1)),
      );
      daily[`precipitation_sum${tag}_${suffix}`] = fillNum(10, mIdx === 2 ? 1.2 : 0.0);
      daily[`snowfall_sum${tag}_${suffix}`] = fillNum(10, 0.0);
      daily[`wind_speed_10m_max${tag}_${suffix}`] = fillNum(10, 22 + sIdx * 2);
    }
  }
  return { daily };
}

function makePointAirQualityPayload() {
  return {
    current: {
      time: new Date().toISOString().slice(0, 16),
      us_aqi: 38,
      us_aqi_pm2_5: 38,
      us_aqi_ozone: 31,
      us_aqi_pm10: 22,
      european_aqi: 25,
      pm2_5: 9.1,
      ozone: 62.0,
      pm10: 18.0,
      uv_index: 4.2,
      dust: 5,
    },
    hourly: {
      uv_index: fillNum(24, 5.4),
      us_aqi: fillNum(24, 42),
    },
  };
}

function makeAirQualityGridItem() {
  return {
    hourly: {
      us_aqi: fillNum(7, 42),
      pm2_5: fillNum(7, 9.5),
      uv_index: fillNum(7, 4.5),
    },
  };
}

function makeWinterStormWarningGeoJson() {
  return {
    type: 'FeatureCollection',
    features: [
      {
        id: 'urn:oid:e2e-wsw-tahoe',
        type: 'Feature',
        geometry: null,
        properties: {
          id: 'urn:oid:e2e-wsw-tahoe',
          event: 'Winter Storm Warning',
          severity: 'Severe',
          urgency: 'Expected',
          certainty: 'Likely',
          headline: 'Winter Storm Warning in effect for Greater Lake Tahoe Area',
          description: 'Heavy snow expected above 6000 feet.',
          instruction: 'Delay travel if possible.',
          areaDesc: 'Greater Lake Tahoe Area',
          senderName: 'NWS Reno NV',
          parameters: { VTEC: ['/O.CON.KREV.WS.W.0005.000000T0000Z-261228T1200Z/'] },
        },
      },
    ],
  };
}

function makeOsrmRoutePayload() {
  return {
    code: 'Ok',
    routes: [
      {
        distance: 46_200,
        duration: 2_340,
        geometry: {
          type: 'LineString',
          coordinates: [
            [-104.9903, 39.7392],
            [-105.061, 39.812],
            [-105.134, 39.889],
            [-105.205, 39.954],
            [-105.2705, 40.015],
          ],
        },
      },
    ],
  };
}

interface RuntimeErrorGuard {
  assertZeroErrors: () => Promise<void>;
}

async function installRuntimeErrorGuard(page: Page): Promise<RuntimeErrorGuard> {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const win = window as Window & { baricE2eUnhandledRejections?: string[] };
    win.baricE2eUnhandledRejections = [];
    window.addEventListener('unhandledrejection', (ev) => {
      const reason = ev.reason instanceof Error ? ev.reason.message : String(ev.reason);
      win.baricE2eUnhandledRejections?.push(reason);
    });
  });

  return {
    assertZeroErrors: async () => {
      const rejections = await page.evaluate(() => {
        const win = window as Window & { baricE2eUnhandledRejections?: string[] };
        return win.baricE2eUnhandledRejections ?? [];
      });
      expect(pageErrors, 'Expected 0 pageerror events').toEqual([]);
      expect(rejections, 'Expected 0 unhandledrejection events').toEqual([]);
    },
  };
}

async function installJourneyMocks(
  page: Page,
  opts: { onAssetRequest?: (filename: string) => void } = {},
) {
  if (opts.onAssetRequest) {
    const onAsset = opts.onAssetRequest;
    page.on('request', (req) => {
      try {
        const parsed = new URL(req.url());
        if (parsed.origin === 'http://127.0.0.1:4179' && parsed.pathname.startsWith('/assets/')) {
          const filename = parsed.pathname.slice('/assets/'.length);
          if (filename) onAsset(filename);
        }
      } catch {
        // Ignore non-HTTP request URLs
      }
    });
  }

  // Intercept HTTP/HTTPS traffic only so data:/blob: worker & canvas URLs bypass CDP IPC overhead
  await page.route(/^https?:\/\//, async (route) => {
    const parsed = new URL(route.request().url());
    if (parsed.origin === 'http://127.0.0.1:4179') {
      await route.continue();
      return;
    }

    const { hostname, pathname, searchParams } = parsed;

    if (hostname === 'baric-api.mike10010100.com') {
      if (pathname.startsWith('/v1/telemetry')) {
        await route.fulfill({ status: 202, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (pathname.startsWith('/v1/health')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            service: 'baric-api',
            version: '1.4.0',
            ok: true,
            pushConfigured: true,
            activePushSubscribers: 9,
            upstreams: [],
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }

    if (
      (hostname === 'tiles.openfreemap.org' || hostname.endsWith('.openfreemap.org')) &&
      pathname.startsWith('/styles/')
    ) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MINIMAL_MAP_STYLE),
      });
      return;
    }

    if (hostname === 'geocoding-api.open-meteo.com' && pathname === '/v1/search') {
      const q = (searchParams.get('name') ?? '').trim().toLowerCase();
      const matched = MOCK_GEOCODE_PLACES.filter(
        (p) => p.name.toLowerCase().includes(q) || p.admin1.toLowerCase().includes(q),
      );
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: matched }),
      });
      return;
    }

    if (hostname === 'api.open-meteo.com' && pathname === '/v1/forecast') {
      const lats = (searchParams.get('latitude') ?? '').split(',').filter(Boolean);
      const firstLon = (searchParams.get('longitude') ?? '').split(',').find(Boolean);
      if (lats.length > 1) {
        const requestedHours = Number(searchParams.get('forecast_hours') ?? '');
        const requestedDays = Number(searchParams.get('forecast_days') ?? '');
        const hours =
          Number.isFinite(requestedHours) && requestedHours > 7
            ? requestedHours
            : Number.isFinite(requestedDays) && requestedDays > 0
              ? requestedDays * 24
              : 7;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(lats.map(() => makeBatchedForecastItem(hours))),
        });
        return;
      }
      const lat = Number(lats[0] ?? '39.328');
      const lon = Number(firstLon ?? '-120.183');
      if (!searchParams.has('current') && searchParams.get('forecast_days') === '7') {
        const times168 = buildHourlyIsoList(168, false);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            latitude: lat,
            longitude: lon,
            hourly: {
              time: times168,
              temperature_2m: fillNum(168, 1.5),
              apparent_temperature: fillNum(168, -2.5),
              dew_point_2m: fillNum(168, -1.0),
              relative_humidity_2m: fillNum(168, 84),
              precipitation_probability: fillNum(168, 45),
              precipitation: fillNum(168, 0.8),
              snowfall: fillNum(168, 0.4),
              weather_code: fillNum(168, 71),
              wind_speed_10m: fillNum(168, 18),
              wind_direction_10m: fillNum(168, 280),
              wind_gusts_10m: fillNum(168, 32),
              pressure_msl: fillNum(168, 1014.2),
            },
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeOpenMeteoPointPayload(lat, lon)),
      });
      return;
    }

    if (hostname === 'wcc.sc.egov.usda.gov' && pathname.includes('/awdbRestApi/services/v1/')) {
      if (pathname.endsWith('/stations')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            {
              stationTriplet: '539:CA:SNTL',
              stationId: '539',
              stateCode: 'CA',
              name: 'Independence Lake',
              countyName: 'Sierra',
              elevation: 8440,
              latitude: 39.427,
              longitude: -120.312,
            },
          ]),
        });
        return;
      }
      const isHourly = searchParams.get('duration') === 'HOURLY';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            stationTriplet: '539:CA:SNTL',
            data: [
              {
                stationElement: {
                  elementCode: 'SNWD',
                  durationName: isHourly ? 'HOURLY' : 'DAILY',
                },
                values: isHourly
                  ? [{ date: '2026-12-27 18:00', value: 48 }]
                  : [
                      { date: '2026-12-24', value: 40 },
                      { date: '2026-12-25', value: 44 },
                      { date: '2026-12-26', value: 47 },
                    ],
              },
              {
                stationElement: {
                  elementCode: 'WTEQ',
                  durationName: isHourly ? 'HOURLY' : 'DAILY',
                },
                timingCentralTendencies: isHourly
                  ? undefined
                  : { medianPeak: { month: 4, day: 1, value: 41.2 } },
                values: isHourly
                  ? [{ date: '2026-12-27 18:00', value: 14.4 }]
                  : [
                      { date: '2026-12-24', value: 12.1, median: 13.0 },
                      { date: '2026-12-25', value: 13.2, median: 13.4 },
                      { date: '2026-12-26', value: 14.2, median: 13.6 },
                    ],
              },
              {
                stationElement: {
                  elementCode: 'TOBS',
                  durationName: isHourly ? 'HOURLY' : 'DAILY',
                },
                values: [{ date: isHourly ? '2026-12-27 18:00' : '2026-12-26', value: 24.5 }],
              },
            ],
          },
        ]),
      });
      return;
    }

    if (hostname === 'ensemble-api.open-meteo.com' && pathname === '/v1/ensemble') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeAiEnsemblePayload()),
      });
      return;
    }

    if (hostname === 'air-quality-api.open-meteo.com' && pathname === '/v1/air-quality') {
      const lats = (searchParams.get('latitude') ?? '').split(',').filter(Boolean);
      if (lats.length > 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(lats.map(() => makeAirQualityGridItem())),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makePointAirQualityPayload()),
      });
      return;
    }

    if (hostname === 'marine-api.open-meteo.com') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }

    if (hostname === 'router.project-osrm.org' && pathname.startsWith('/route/v1/driving/')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeOsrmRoutePayload()),
      });
      return;
    }

    if (hostname === 'api.weather.gov') {
      if (pathname.startsWith('/alerts/active') && searchParams.has('point')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify(makeWinterStormWarningGeoJson()),
        });
        return;
      }
      if (pathname.startsWith('/alerts/active') || pathname.startsWith('/radar/stations')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
        });
        return;
      }
      if (pathname.startsWith('/points/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify({
            properties: {
              relativeLocation: { properties: { city: 'Truckee', state: 'CA' } },
            },
          }),
        });
        return;
      }
    }

    if (hostname === 'mesonet.agron.iastate.edu') {
      if (pathname === '/geojson/nexrad_attr.geojson') {
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [-104.95, 39.75] },
                properties: {
                  nexrad: 'FTG',
                  storm_id: 'A1',
                  max_dbz: 54,
                  drct: 250,
                  sknt: 30,
                  top: 36,
                  vil: 30,
                  poh: 30,
                  posh: 10,
                  max_size: 0.75,
                  tvs: 'NONE',
                  meso: 'NONE',
                  valid: new Date().toISOString(),
                },
              },
            ],
          }),
        });
        return;
      }
      if (pathname === '/data/gis/images/4326/hrrr/refd_0060.json') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ model_init_utc: new Date().toISOString() }),
        });
        return;
      }
      if (pathname.startsWith('/cache/tile.py/')) {
        await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
        return;
      }
    }

    if (hostname === 'services9.arcgis.com') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
      });
      return;
    }

    if (hostname === 'mapservices.weather.noaa.gov') {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
      return;
    }

    if (hostname === 'unidata-nexrad-level2.s3.amazonaws.com') {
      await route.fulfill({
        status: 200,
        contentType: 'application/xml',
        body: '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult></ListBucketResult>',
      });
      return;
    }

    if (hostname === 'realearth.ssec.wisc.edu') {
      if (pathname === '/api/times') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        return;
      }
      await route.fulfill({ status: 204, body: '' });
      return;
    }

    if (
      hostname === 'opengeo.ncep.noaa.gov' ||
      hostname === 'geo.weather.gc.ca' ||
      hostname === 'maps.dwd.de' ||
      hostname === 'geoservices.knmi.nl' ||
      hostname === 'openwms.fmi.fi' ||
      hostname === 'tilecache.rainviewer.com'
    ) {
      const reqType = (
        searchParams.get('request') ??
        searchParams.get('REQUEST') ??
        ''
      ).toLowerCase();
      if (reqType === 'getcapabilities') {
        await route.fulfill({
          status: 200,
          contentType: 'application/xml',
          body: '<?xml version="1.0" encoding="UTF-8"?><WMS_Capabilities></WMS_Capabilities>',
        });
        return;
      }
      await route.fulfill({ status: 204, body: '' });
      return;
    }

    if (/\.(?:png|jpe?g|webp)$/i.test(pathname) || pathname.startsWith('/tiles/')) {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
    });
  });
}

async function waitForMapReady(page: Page) {
  await expect(page.locator('canvas.maplibregl-canvas').first()).toBeVisible();
  await expect(page.getByRole('combobox', { name: /search city, zip code/i })).toBeVisible();
}

async function expectWithinViewport(
  locator: Locator,
  viewport: { width: number; height: number },
  label: string,
) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} should have a bounding box`).not.toBeNull();
  expect(box!.x, `${label} left edge`).toBeGreaterThanOrEqual(-1);
  expect(box!.y, `${label} top edge`).toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width, `${label} right edge`).toBeLessThanOrEqual(viewport.width + 1);
  expect(box!.y + box!.height, `${label} bottom edge`).toBeLessThanOrEqual(viewport.height + 1);
}

// Group into 3 balanced suites (mode: 'default') starting each suite with lighter journeys so
// smoke.spec.ts finishes first and at most 3 SwiftShader WebGL2 suites run concurrently thereafter.
test.describe('Mobile, Search & Settings journeys', () => {
  test.describe.configure({ mode: 'default' });

  test.describe('Journey 7: Mobile viewport (390×844) responsive layout integrity', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test('renders pinned alert location with 0 horizontal overflow, bounded chrome, and clean Alert Center / Drawer dismissal', async ({
      page,
    }) => {
      const errors = await installRuntimeErrorGuard(page);
      await installJourneyMocks(page);

      await page.goto('/#map=7.20/39.328/-120.183&pin=39.328,-120.183', {
        waitUntil: 'domcontentloaded',
      });
      await expect(page.locator('canvas.maplibregl-canvas').first()).toBeVisible();
      const openSearchBtn = page.getByRole('button', { name: 'Open location search' });
      await expect(openSearchBtn).toBeVisible();

      const drawer = page.getByRole('complementary', { name: 'Local weather details' });
      await expect(drawer).toBeVisible();
      await expect(drawer.getByRole('button', { name: /Winter Storm Warning/i })).toBeVisible();
      const snotelCard = drawer.getByLabel('USDA SNOTEL snowpack telemetry for Independence Lake');
      await expect(snotelCard).toBeVisible();
      await expect(snotelCard).toContainText('106% median');

      const viewport = { width: 390, height: 844 };

      // Assert zero horizontal document overflow
      const overflowWhileOpen = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflowWhileOpen.scrollWidth).toBeLessThanOrEqual(overflowWhileOpen.innerWidth + 1);

      // Assert TopBar, TimelineDock, and LocationDrawer remain inside mobile viewport bounds
      await expectWithinViewport(
        page.getByRole('banner', { name: 'Primary controls' }),
        viewport,
        'TopBar',
      );
      await expectWithinViewport(
        page.getByRole('region', { name: 'Radar playback timeline' }),
        viewport,
        'TimelineDock',
      );
      await expectWithinViewport(drawer, viewport, 'LocationDrawer');

      // Open official alert bulletin from pinned warning banner and close cleanly
      await drawer.getByRole('button', { name: /Winter Storm Warning/i }).click();
      const bulletinDialog = page.getByRole('dialog', { name: 'Winter Storm Warning' });
      await expect(bulletinDialog).toBeVisible();
      await bulletinDialog.getByRole('button', { name: 'Close weather bulletin' }).click();
      await expect(bulletinDialog).toBeHidden();

      // Open Alert Center modal on mobile, verify bounds & safety notice, and close cleanly
      await page.getByRole('button', { name: 'Open My Weather Alerts and rules' }).click();
      const alertCenter = page.getByRole('dialog', { name: 'My Weather Alerts' });
      await expect(alertCenter).toBeVisible();
      await expect(alertCenter.locator('.alert-safety-note')).toContainText(
        'Keep phone Wireless Emergency Alerts (WEA)',
      );
      await expectWithinViewport(alertCenter, viewport, 'AlertCenterPanel');
      await alertCenter.getByRole('button', { name: 'Close My Weather Alerts' }).click();
      await expect(alertCenter).toBeHidden();

      // Close Location Drawer via mobile close button and exercise new mobile-first chrome
      await drawer.getByRole('button', { name: 'Close weather details' }).click();
      await expect(drawer).toBeHidden();

      // Zoom +/- buttons are hidden on mobile viewports (pinch-to-zoom is primary)
      await expect(page.getByRole('group', { name: 'Map zoom controls' })).toBeHidden();

      // Bottom-right Locate button stays one tap away in thumb reach
      await expectWithinViewport(
        page.getByRole('button', { name: 'Locate me on map' }),
        viewport,
        'Mobile Locate button',
      );

      // Expand split top-left Search corner pill and collapse cleanly
      await openSearchBtn.click();
      const mobileSearchInput = page.getByRole('combobox', {
        name: 'Search city, ZIP code, or radar station',
      });
      await expectWithinViewport(mobileSearchInput, viewport, 'Expanded mobile search');
      await page.getByRole('button', { name: 'Close search' }).click();
      await expect(mobileSearchInput).toBeHidden();
      await expect(openSearchBtn).toBeVisible();

      // Open Mobile Layers bottom sheet from thumb rail, toggle Wind, and confirm badge count
      await page.getByRole('button', { name: 'Open map layers' }).click();
      const layersSheet = page.getByRole('dialog', { name: 'Map Layers' });
      await expectWithinViewport(layersSheet, viewport, 'MobileLayersSheet');
      const mobileWindBtn = layersSheet.getByRole('button', { name: 'Wind streamlines overlay' });
      await expect(mobileWindBtn).toHaveAttribute('aria-pressed', 'false');
      await mobileWindBtn.click();
      await expect(mobileWindBtn).toHaveAttribute('aria-pressed', 'true');
      await layersSheet.getByRole('button', { name: 'Close map layers' }).click();
      await expect(layersSheet).toBeHidden();
      await expect(page.getByRole('button', { name: 'Open map layers, 1 active' })).toBeVisible();

      // Expand Tools speed-dial (Clip, Trip, Measure) and collapse cleanly
      await page.getByRole('button', { name: 'Open map tools: Clip, Trip, and Measure' }).click();
      const mobileMeasureBtn = page.getByRole('button', {
        name: 'Measure distance and storm ETA (M)',
      });
      await expectWithinViewport(mobileMeasureBtn, viewport, 'Mobile Measure tool');
      await page.getByRole('button', { name: 'Close map tools' }).click();
      await expect(mobileMeasureBtn).toBeHidden();

      const overflowAfterClose = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflowAfterClose.scrollWidth).toBeLessThanOrEqual(overflowAfterClose.innerWidth + 1);

      await errors.assertZeroErrors();
    });
  });

  test('Journey 1: Search city, inspect Location Drawer metrics, switch 10-Day Ensemble & Air Column tabs, and dismiss via Escape', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    await installJourneyMocks(page);

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);

    const searchInput = page.getByRole('combobox', {
      name: 'Search city, ZIP code, or radar station',
    });
    await searchInput.click();
    await searchInput.fill('Denver');

    const resultsListbox = page.getByRole('listbox', { name: 'Search results' });
    await expect(resultsListbox).toBeVisible();
    await resultsListbox
      .getByRole('option', { name: /Denver/i })
      .first()
      .click();

    const drawer = page.getByRole('complementary', { name: 'Local weather details' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('heading', { name: /Denver/i })).toBeVisible();
    // 2.5°C -> 37° in default Imperial units
    await expect(drawer.locator('.hero-temp')).toHaveText('37°');
    await expect(drawer.getByText('Overcast')).toBeVisible();
    await expect(drawer.getByText('Dew Point')).toBeVisible();
    const aqCard = drawer.getByLabel('Air quality and UV index');
    await expect(aqCard.getByText('US AQI')).toBeVisible();
    await expect(aqCard.locator('.aq-val-row strong').first()).toHaveText('38');

    // Tap an hourly bar in Next 24 Hours -> inline Hour Detail Card + Sounding jump
    const hourly24Region = drawer.getByRole('region', {
      name: '24-hour temperature and precipitation forecast',
    });
    const firstHourBtn = hourly24Region.getByRole('button').first();
    await firstHourBtn.click();
    await expect(firstHourBtn).toHaveAttribute('aria-pressed', 'true');
    const hourDetailCard = drawer.locator('.hour-detail-card');
    await expect(hourDetailCard).toBeVisible();
    await expect(hourDetailCard.getByText('Dew Pt / RH')).toBeVisible();
    await hourDetailCard.getByRole('button', { name: 'Sounding' }).click();
    await expect(drawer.getByText('Thermal Profile')).toBeVisible();
    await expect(drawer.getByText('Hodograph')).toBeVisible();

    // Switch to 10-Day · Models tab and exercise ensemble model filters + day accordion + 7-day hourly drill-down
    const tenDayTab = drawer.getByRole('tab', { name: /10-Day/i });
    await tenDayTab.click();
    await expect(tenDayTab).toHaveAttribute('aria-selected', 'true');
    await expect(drawer.getByText(/Skill-Weighted · 12 Runs/i)).toBeVisible();
    await expect(drawer.getByText('4 Global Models')).toBeVisible();

    const modelFilterGroup = drawer.getByRole('radiogroup', {
      name: 'Forecast ensemble model filter',
    });
    const euroIfsRadio = modelFilterGroup.getByRole('radio', { name: /Euro IFS/i });
    await euroIfsRadio.click();
    await expect(euroIfsRadio).toHaveAttribute('aria-checked', 'true');
    await expect(drawer.getByText(/Euro IFS \(3 runs\)/i)).toBeVisible();

    // Expand Day 2 (tomorrow) to exercise lazy 7-day hourly drill-down + hour detail card
    const dayTwoRow = drawer.locator('.five-day-row-btn').nth(1);
    await dayTwoRow.click();
    await expect(dayTwoRow).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer.getByText('High (p10–p90)')).toBeVisible();
    const dayHourlyBlock = drawer.locator('.day-hourly-block');
    await expect(dayHourlyBlock).toBeVisible();
    const dayHourBtn = dayHourlyBlock.getByRole('button').first();
    await dayHourBtn.click();
    await expect(dayHourBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(dayHourlyBlock.locator('.hour-detail-card')).toBeVisible();
    await expect(
      dayHourlyBlock.locator('.hour-detail-card').getByText('Snow', { exact: true }),
    ).toBeVisible();

    // Switch back to Now · 24h tab and dismiss drawer with Escape
    const hourlyTab = drawer.getByRole('tab', { name: /Now/i });
    await hourlyTab.click();
    await expect(hourlyTab).toHaveAttribute('aria-selected', 'true');

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    await errors.assertZeroErrors();
  });

  test('Journey 6: Settings (Metric units + Light theme) and #pin deep-link persist cleanly across reload', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    await installJourneyMocks(page);

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);

    // Open Settings popover and switch to Light theme + Metric units
    await page.getByRole('button', { name: 'Appearance and radar settings' }).click();
    const settingsDialog = page.getByRole('dialog', { name: 'Display & Feeds' });
    await expect(settingsDialog).toBeVisible();

    const themeGroup = settingsDialog.getByRole('radiogroup', { name: 'Color theme' });
    const lightRadio = themeGroup.getByRole('radio', { name: 'Light', exact: true });
    await lightRadio.click();
    await expect(lightRadio).toHaveAttribute('aria-checked', 'true');

    const unitGroup = settingsDialog.getByRole('radiogroup', { name: 'Measurement unit preset' });
    const metricRadio = unitGroup.getByRole('radio', { name: 'Metric', exact: true });
    await metricRadio.click();
    await expect(metricRadio).toHaveAttribute('aria-checked', 'true');
    await expect(settingsDialog.getByText('°C · km/h · hPa')).toBeVisible();

    await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'light');
    await settingsDialog.getByRole('button', { name: 'Close settings' }).click();
    await expect(settingsDialog).toBeHidden();

    await errors.assertZeroErrors();

    // Apply #pin deep-link and reload to confirm both localStorage preferences and URL pin rehydrate
    await page.evaluate(() => {
      window.location.hash = '#map=7.20/39.328/-120.183&pin=39.328,-120.183';
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);

    await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'light');

    const drawer = page.getByRole('complementary', { name: 'Local weather details' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('heading', { name: 'Truckee, CA' })).toBeVisible();
    // 2.5°C -> 3°, 14 km/h, 1018.4 hPa in persisted Metric units
    await expect(drawer.locator('.hero-temp')).toHaveText('3°');
    await expect(drawer.getByText(/14 km\/h/)).toBeVisible();
    await expect(drawer.getByText('1018.4 hPa')).toBeVisible();

    // Confirm Settings popover reflects persisted Light + Metric after reload without clearing #pin
    await page.getByRole('button', { name: 'Appearance and radar settings' }).click();
    await expect(settingsDialog).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(
      settingsDialog
        .getByRole('radiogroup', { name: 'Color theme' })
        .getByRole('radio', { name: 'Light', exact: true }),
    ).toHaveAttribute('aria-checked', 'true');
    await expect(
      settingsDialog
        .getByRole('radiogroup', { name: 'Measurement unit preset' })
        .getByRole('radio', { name: 'Metric', exact: true }),
    ).toHaveAttribute('aria-checked', 'true');

    // Closing Settings preserves #pin in URL hash and restores the inspected LocationDrawer cleanly
    await settingsDialog.getByRole('button', { name: 'Close settings' }).click();
    await expect(settingsDialog).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('heading', { name: 'Truckee, CA' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.location.hash))
      .toMatch(/pin=39\.3280?,-120\.1830?/);

    await errors.assertZeroErrors();
  });
});

test.describe('Timeline & Weather Layers journeys', () => {
  test.describe.configure({ mode: 'default' });

  test('Journey 3: TimelineDock playback, stepping, speed cycle, +6h forecast toggle, and Space shortcut', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    await installJourneyMocks(page);

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);

    const timeline = page.getByRole('region', { name: 'Radar playback timeline' });
    await expect(timeline).toBeVisible();

    const scrubber = timeline.getByRole('slider', { name: 'Radar time scrubber' });
    await expect(scrubber).toHaveValue('9');
    const initialMax = Number(await scrubber.getAttribute('max'));
    expect(initialMax).toBe(9);

    // Step backward & forward with buttons
    await timeline.getByRole('button', { name: 'Previous radar frame' }).click();
    await expect(scrubber).toHaveValue('8');
    await timeline.getByRole('button', { name: 'Next radar frame' }).click();
    await expect(scrubber).toHaveValue('9');

    // Cycle playback speed: 1× -> 2×
    const speedBtn = timeline.getByRole('button', { name: /Playback speed/i });
    await expect(speedBtn).toHaveText('1×');
    await speedBtn.click();
    await expect(speedBtn).toHaveText('2×');

    // Toggle +6h Future Radar forecast frames
    const futureBtn = timeline.getByRole('button', { name: '+6h' });
    await expect(futureBtn).toHaveAttribute('aria-pressed', 'false');
    await futureBtn.click();
    await expect(futureBtn).toHaveAttribute('aria-pressed', 'true');
    const expandedMax = Number(await scrubber.getAttribute('max'));
    expect(expandedMax).toBeGreaterThan(initialMax);

    // Play & pause via button
    await timeline.getByRole('button', { name: 'Play radar loop' }).click();
    await expect(timeline.getByRole('button', { name: 'Pause radar loop' })).toBeVisible();
    await timeline.getByRole('button', { name: 'Pause radar loop' }).click();
    await expect(timeline.getByRole('button', { name: 'Play radar loop' })).toBeVisible();

    // Blur button so global Space keyboard shortcut toggles playback cleanly
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Space');
    await expect(timeline.getByRole('button', { name: 'Pause radar loop' })).toBeVisible();
    await page.keyboard.press('Space');
    await expect(timeline.getByRole('button', { name: 'Play radar loop' })).toBeVisible();

    // Keyboard stepping with '[' and ']'
    const beforeStep = Number(await scrubber.inputValue());
    await page.keyboard.press('[');
    await expect(scrubber).toHaveValue(String(beforeStep <= 0 ? expandedMax : beforeStep - 1));
    await page.keyboard.press(']');
    await expect(scrubber).toHaveValue(String(beforeStep));

    await errors.assertZeroErrors();
  });

  test('Journey 2: Weather layer toggles update ARIA state and load lazy GPU layer chunks on demand', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    const requestedAssets: string[] = [];

    await installJourneyMocks(page, {
      onAssetRequest: (file) => requestedAssets.push(file),
    });

    const styleLoaded = page.waitForResponse((res) => {
      try {
        const p = new URL(res.url());
        return p.hostname === 'tiles.openfreemap.org' && p.pathname.startsWith('/styles/');
      } catch {
        return false;
      }
    });

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await styleLoaded;
    await waitForMapReady(page);
    await page.waitForTimeout(250);

    // Confirm off-by-default GPU layer & SNOTEL chunks were not pre-loaded
    const lazyLayerPrefixes = [
      'GpuSatelliteLayer-',
      'WindParticleLayer-',
      'TemperatureLayer-',
      'AirQualityLayer-',
      'snotel-',
      'snotelOverlays-',
    ];
    expect(
      requestedAssets.filter((f) => lazyLayerPrefixes.some((prefix) => f.startsWith(prefix))),
    ).toEqual([]);

    const layerControls = page.getByRole('region', { name: 'Map layers and controls' });

    // Toggle Clouds / Satellite -> GpuSatelliteLayer chunk loads on demand
    const cloudsBtn = layerControls.getByRole('button', { name: /Cloud.*Satellite/i });
    await expect(cloudsBtn).toHaveAttribute('aria-pressed', 'false');
    await cloudsBtn.click();
    await expect(cloudsBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(
      layerControls.getByRole('button', { name: /Cycle satellite band/i }),
    ).toBeVisible();
    await expect
      .poll(() => requestedAssets.some((f) => f.startsWith('GpuSatelliteLayer-')))
      .toBe(true);

    // Toggle Wind -> WindParticleLayer chunk loads on demand
    const windBtn = layerControls.getByRole('button', { name: /wind streamlines/i });
    await expect(windBtn).toHaveAttribute('aria-pressed', 'false');
    await windBtn.click();
    await expect(windBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(layerControls.getByRole('button', { name: /Cycle wind altitude/i })).toBeVisible();
    await expect
      .poll(() => requestedAssets.some((f) => f.startsWith('WindParticleLayer-')))
      .toBe(true);

    // Toggle Temp & switch to Dew Point -> TemperatureLayer chunk loads on demand
    const tempBtn = layerControls.getByRole('button', { name: /Surface Temperature/i });
    await expect(tempBtn).toHaveAttribute('aria-pressed', 'false');
    await tempBtn.click();
    await expect(tempBtn).toHaveAttribute('aria-pressed', 'true');
    const dewPtBtn = page.getByRole('button', { name: 'Dew Pt', exact: true });
    await expect(dewPtBtn).toBeVisible();
    await dewPtBtn.click();
    await expect(dewPtBtn).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(() => requestedAssets.some((f) => f.startsWith('TemperatureLayer-')))
      .toBe(true);

    // Toggle 3D mode
    const btn3d = layerControls.getByRole('button', { name: '3D', exact: true });
    await expect(btn3d).toHaveAttribute('aria-pressed', 'false');
    await btn3d.click();
    await expect(btn3d).toHaveAttribute('aria-pressed', 'true');

    // Toggle Air Quality via 'q' shortcut -> AirQualityLayer chunk loads on demand
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('q');
    await expect(page.getByText('AQI · Smoke')).toBeVisible();
    await expect
      .poll(() => requestedAssets.some((f) => f.startsWith('AirQualityLayer-')))
      .toBe(true);

    await errors.assertZeroErrors();
  });
});

test.describe('Trip Corridor, Nerd Dock & Measure journeys', () => {
  test.describe.configure({ mode: 'default' });

  test('Journey 5: Trip Corridor planner accepts A/B cities, computes route mileposts, adjusts departure, and closes cleanly', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    await installJourneyMocks(page);

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);

    await page.getByRole('button', { name: 'Plan time-shifted Trip Corridor weather' }).click();

    const tripPanel = page.getByRole('complementary', { name: 'Trip weather corridor planner' });
    await expect(tripPanel).toBeVisible();

    // Pick Start city (Denver) from autocomplete
    const originInput = tripPanel.getByRole('textbox', { name: 'Trip start location' });
    await originInput.click();
    await originInput.fill('Denver');
    const suggestList = tripPanel.getByRole('listbox', { name: 'Location suggestions' });
    await expect(suggestList).toBeVisible();
    await suggestList
      .getByRole('option', { name: /Denver/i })
      .first()
      .click();

    // Pick Destination city (Boulder) from autocomplete
    const destInput = tripPanel.getByRole('textbox', { name: 'Trip destination' });
    await destInput.click();
    await destInput.fill('Boulder');
    await expect(suggestList).toBeVisible();
    await suggestList
      .getByRole('option', { name: /Boulder/i })
      .first()
      .click();

    // Verify OSRM corridor + mileposts render
    const mileposts = tripPanel.getByRole('list', { name: 'Route weather mileposts' });
    await expect(mileposts).toBeVisible();
    await expect(mileposts.getByRole('listitem').first()).toContainText('Denver');
    await expect(mileposts.getByRole('listitem').last()).toContainText('Boulder');
    await expect(tripPanel.getByText(/Driving route via OSRM/i)).toBeVisible();

    // Adjust departure time preset (including 7-day synoptic horizon + forecast map sync) and swap endpoints
    const plus2hBtn = tripPanel.getByRole('button', { name: '+2h', exact: true });
    await plus2hBtn.click();
    await expect(plus2hBtn).toHaveAttribute('aria-pressed', 'true');

    // Tap first milepost to expand inline arrival-time details
    const firstMilepostBtn = mileposts.getByRole('listitem').first().locator('.trip-wp-main-btn');
    await firstMilepostBtn.click();
    await expect(firstMilepostBtn).toHaveAttribute('aria-expanded', 'true');
    const inlineDetail = mileposts.locator('.trip-wp-detail-card');
    await expect(inlineDetail).toBeVisible();
    await expect(inlineDetail.getByText('Visibility')).toBeVisible();

    const plus72hBtn = tripPanel.getByRole('button', { name: '+72h', exact: true });
    await plus72hBtn.click();
    await expect(plus72hBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(tripPanel.getByText(/Days 3–6 synoptic rough plan/i)).toBeVisible();

    // Minimize Trip panel to view radar map with route kept live, then reopen cleanly
    await tripPanel
      .getByRole('button', { name: 'Minimize Trip planner to view radar map' })
      .click();
    await expect(tripPanel).toBeHidden();
    const collapsedBar = page.getByRole('region', { name: 'Minimized Trip Corridor' });
    await expect(collapsedBar).toBeVisible();
    await expect(collapsedBar).toContainText('Denver → Boulder');
    await collapsedBar.getByRole('button', { name: 'Reopen Trip Corridor details' }).click();
    await expect(tripPanel).toBeVisible();

    // Open full forecast for a +72h waypoint -> lands on 10-Day tab with Trip arrival day expanded + <- Trip return button
    await mileposts
      .getByRole('button', { name: /Inspect full 10-day weather and sounding at Boulder/i })
      .click();
    const locDrawer = page.getByRole('complementary', { name: 'Local weather details' });
    await expect(locDrawer).toBeVisible();
    await expect(locDrawer.getByRole('tab', { name: /10-Day/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(locDrawer.locator('.five-day-row-btn[aria-expanded="true"]')).toHaveCount(1);
    await locDrawer.getByRole('button', { name: 'Return to Trip Corridor planner' }).click();
    await expect(locDrawer).toBeHidden();
    await expect(tripPanel).toBeVisible();

    // Toggle 72h Snow forecast overlay and sync 6h slice to departure slider
    const fcstMapGroup = tripPanel.getByRole('group', { name: '72-hour forecast map overlays' });
    const snowMapBtn = fcstMapGroup.getByRole('button', { name: 'Snow', exact: true });
    await snowMapBtn.click();
    await expect(snowMapBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Snow Fcst · 72h')).toBeVisible();

    const stepAtDepartBtn = fcstMapGroup.getByRole('button', { name: '6h @ Depart', exact: true });
    await stepAtDepartBtn.click();
    await expect(stepAtDepartBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Snow Fcst · +66–72h')).toBeVisible();
    await snowMapBtn.click();
    await expect(snowMapBtn).toHaveAttribute('aria-pressed', 'false');

    await tripPanel.getByRole('button', { name: 'Swap start and destination' }).click();
    await expect(originInput).toHaveValue(/Boulder/i);
    await expect(destInput).toHaveValue(/Denver/i);

    // Close Trip Corridor panel via Escape
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Escape');
    await expect(tripPanel).toBeHidden();

    await errors.assertZeroErrors();
  });

  test('Journey 4: Nerd dock station browser, overlay toggles, and Measure ETA ruler workflow', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    await installJourneyMocks(page);

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);

    const nerdBtn = page.getByRole('button', { name: 'Nerd', exact: true });
    await nerdBtn.click();
    await expect(nerdBtn).toHaveAttribute('aria-pressed', 'true');

    const proDock = page.getByRole('complementary', { name: 'Nerd meteorology controls' });
    await expect(proDock).toBeVisible();

    // Search single-site radar station directory and select KFTG (Denver)
    const stationSearch = proDock.getByRole('searchbox', {
      name: /Search all \d+ US NEXRAD and TDWR radar domes/i,
    });
    await stationSearch.fill('KFTG');
    const stationList = proDock.getByRole('list', { name: 'US single-site radar stations' });
    await expect(stationList).toBeVisible();
    await stationList.getByRole('button', { name: /KFTG/i }).click();

    // Single-site controls appear with Switch & Exit actions
    await expect(proDock.getByRole('button', { name: 'Switch', exact: true })).toBeVisible();
    await proDock.getByRole('button', { name: /Exit$/i }).click();
    await expect(proDock.getByText(/US Domes/i)).toBeVisible();

    // Exercise overlay toggles inside Nerd dock (SPC Day 1 + USDA SNOTEL)
    const spcBtn = proDock.getByRole('button', { name: /SPC Day 1/i });
    await expect(spcBtn).toHaveAttribute('aria-pressed', 'false');
    await spcBtn.click();
    await expect(spcBtn).toHaveAttribute('aria-pressed', 'true');

    const snotelBtn = proDock.getByRole('button', { name: /SNOTEL/i });
    await expect(snotelBtn).toHaveAttribute('aria-pressed', 'false');
    await snotelBtn.click();
    await expect(snotelBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('SNOTEL · % Med')).toBeVisible();
    await snotelBtn.click();
    await expect(snotelBtn).toHaveAttribute('aria-pressed', 'false');

    // Open Measure ETA tool via map utility button and draw two points on the map canvas
    await page.getByRole('button', { name: 'Measure distance and storm ETA (M)' }).click();
    const measureBar = page.getByRole('region', { name: 'Distance and storm ETA ruler' });
    await expect(measureBar).toBeVisible();
    await expect(measureBar.getByText('Select origin point A on the map')).toBeVisible();

    const canvas = page.locator('canvas.maplibregl-canvas').first();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width * 0.62, box!.y + box!.height * 0.45);
    await expect(
      measureBar.getByText('Select destination B for distance & storm ETA'),
    ).toBeVisible();
    await page.mouse.click(box!.x + box!.width * 0.72, box!.y + box!.height * 0.55);
    await expect(measureBar.locator('.measure-dist')).toBeVisible();

    await measureBar.getByRole('button', { name: 'Reset measurement' }).click();
    await expect(measureBar.getByText('Select origin point A on the map')).toBeVisible();

    // Dismiss Measure tool via Escape, then exit Nerd mode
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Escape');
    await expect(measureBar).toBeHidden();

    await proDock.getByRole('button', { name: 'Exit Nerd Mode' }).click();
    await expect(proDock).toBeHidden();
    await expect(nerdBtn).toHaveAttribute('aria-pressed', 'false');

    await errors.assertZeroErrors();
  });

  test('Journey 7: Clearing My Weather Alerts immediately clears the TopBar notification badge and persists across reload', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    await installJourneyMocks(page);

    await page.goto('/#map=7.20/39.328/-120.183&pin=39.328,-120.183', {
      waitUntil: 'domcontentloaded',
    });
    await waitForMapReady(page);

    // Open My Weather Alerts and watch the pinned Winter Storm Warning spot (Truckee, CA)
    const bellIdle = page.getByRole('button', { name: 'Open My Weather Alerts and rules' });
    await bellIdle.click();
    const alertCenter = page.getByRole('dialog', { name: 'My Weather Alerts' });
    await expect(alertCenter).toBeVisible();
    await alertCenter.getByRole('button', { name: /Watch Truckee, CA/i }).click();

    // Watchdog evaluates within ~1.2s and lights up the main-pane bell badge with 1 active alert
    const bellActive = page.getByRole('button', {
      name: 'Open My Weather Alerts, 1 active',
    });
    await expect(bellActive).toBeVisible();
    await expect(bellActive.locator('.my-alerts-dot')).toHaveText('1');
    await expect(alertCenter.getByText('Recent History (1)')).toBeVisible();

    // Click Clear in Recent History -> main-pane bell badge clears IMMEDIATELY without reload
    await alertCenter.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(alertCenter.getByText('Recent History (1)')).toBeHidden();
    await alertCenter.getByRole('button', { name: 'Close My Weather Alerts' }).click();
    await expect(alertCenter).toBeHidden();

    await expect(bellIdle).toBeVisible();
    await expect(bellIdle.locator('.my-alerts-dot')).toHaveCount(0);

    // Reloading confirms dismissal persisted (watchdog re-runs without re-lighting the cleared alert)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);
    await page.waitForTimeout(2_000);
    await expect(bellIdle).toBeVisible();
    await expect(bellIdle.locator('.my-alerts-dot')).toHaveCount(0);

    await errors.assertZeroErrors();
  });

  test('Journey 8: Map + / − zoom buttons, keyboard zoom shortcuts, and trackpad ctrl+wheel pinch', async ({
    page,
  }) => {
    const errors = await installRuntimeErrorGuard(page);
    await installJourneyMocks(page);

    await page.goto('/#map=6.00/42.360/-71.059', { waitUntil: 'domcontentloaded' });
    await waitForMapReady(page);

    const readHashZoom = () =>
      page.evaluate(() => {
        const m = window.location.hash.match(/map=([0-9.]+)\//);
        return m ? Number(m[1]) : Number.NaN;
      });

    const zoomGroup = page.getByRole('group', { name: 'Map zoom controls' });
    await expect(zoomGroup).toBeVisible();
    const zoomInBtn = zoomGroup.getByRole('button', { name: 'Zoom in' });
    const zoomOutBtn = zoomGroup.getByRole('button', { name: 'Zoom out' });
    await expect(zoomInBtn).toBeVisible();
    await expect(zoomOutBtn).toBeVisible();

    // Two rapid clicks on "+" accumulate cleanly to ~z=8
    await zoomInBtn.click();
    await zoomInBtn.click();
    await expect.poll(readHashZoom, { timeout: 5_000 }).toBeGreaterThanOrEqual(7.6);

    // One click on "−" steps back down by ~1 zoom level
    await zoomOutBtn.click();
    await expect.poll(readHashZoom, { timeout: 5_000 }).toBeLessThanOrEqual(7.3);

    // Keyboard shortcuts "+" and "-" work when focus is not inside map canvas or inputs
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const beforeKbd = await readHashZoom();
    await page.keyboard.press('=');
    await expect.poll(readHashZoom, { timeout: 5_000 }).toBeGreaterThan(beforeKbd + 0.6);

    const afterPlus = await readHashZoom();
    await page.keyboard.press('-');
    await expect.poll(readHashZoom, { timeout: 5_000 }).toBeLessThan(afterPlus - 0.6);

    // Trackpad ctrlKey pinch-out (12 events @ deltaY=+6, 40ms cadence — previously misclassified as
    // slow mouse wheel and stuck at ~-0.11 zoom delta!) must now zoom out smoothly by >= 0.7 levels
    const beforePinch = await readHashZoom();
    await page.evaluate(async () => {
      const canvas = document.querySelector('canvas.maplibregl-canvas');
      if (!canvas) throw new Error('Map canvas missing');
      const r = canvas.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      for (let i = 0; i < 12; i++) {
        canvas.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            clientX: cx,
            clientY: cy,
            deltaY: 6,
            deltaMode: 0,
            ctrlKey: true,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    });
    await expect.poll(readHashZoom, { timeout: 5_000 }).toBeLessThan(beforePinch - 0.7);

    await errors.assertZeroErrors();
  });
});
