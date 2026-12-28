import { expect, test, type Page } from '@playwright/test';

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

function makeOpenMeteoPointPayload() {
  const now = new Date();
  now.setMinutes(0, 0, 0);
  const hourlyTimes = Array.from({ length: 26 }, (_, i) =>
    new Date(now.getTime() + i * 3_600_000).toISOString().slice(0, 16),
  );
  const m15Times = Array.from({ length: 24 }, (_, i) =>
    new Date(now.getTime() + i * 900_000).toISOString().slice(0, 16),
  );
  const dailyDates = Array.from({ length: 10 }, (_, i) =>
    new Date(now.getTime() + i * 86_400_000).toISOString().slice(0, 10),
  );
  const fill = (n: number, v: number) => Array.from({ length: n }, () => v);

  return {
    latitude: 39.328,
    longitude: -120.183,
    utc_offset_seconds: -28800,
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
      precipitation: fill(24, 0),
      rain: fill(24, 0),
      snowfall: fill(24, 0),
      weather_code: fill(24, 3),
    },
    hourly: {
      time: hourlyTimes,
      temperature_2m: fill(26, 2.5),
      relative_humidity_2m: fill(26, 80),
      dew_point_2m: fill(26, -0.3),
      precipitation_probability: fill(26, 20),
      precipitation: fill(26, 0),
      snowfall: fill(26, 0),
      weather_code: fill(26, 3),
      pressure_msl: fill(26, 1018),
      wind_speed_10m: fill(26, 14),
      wind_direction_10m: fill(26, 240),
      temperature_925hPa: fill(26, -1),
      relative_humidity_925hPa: fill(26, 75),
      wind_speed_925hPa: fill(26, 22),
      wind_direction_925hPa: fill(26, 245),
      temperature_850hPa: fill(26, -4),
      relative_humidity_850hPa: fill(26, 70),
      wind_speed_850hPa: fill(26, 35),
      wind_direction_850hPa: fill(26, 250),
      temperature_700hPa: fill(26, -12),
      relative_humidity_700hPa: fill(26, 60),
      wind_speed_700hPa: fill(26, 48),
      wind_direction_700hPa: fill(26, 255),
      temperature_500hPa: fill(26, -26),
      relative_humidity_500hPa: fill(26, 50),
      wind_speed_500hPa: fill(26, 72),
      wind_direction_500hPa: fill(26, 260),
      freezing_level_height: fill(26, 1800),
      cape: fill(26, 50),
    },
    daily: {
      time: dailyDates,
      weather_code: fill(10, 3),
      temperature_2m_max: fill(10, 5),
      temperature_2m_min: fill(10, -4),
      precipitation_sum: fill(10, 0),
      snowfall_sum: fill(10, 0),
      precipitation_probability_max: fill(10, 20),
      wind_speed_10m_max: fill(10, 20),
    },
  };
}

function makeTempGridItem() {
  const hrs = 7;
  return {
    hourly: {
      temperature_2m: Array.from({ length: hrs }, () => 14.5),
      dew_point_2m: Array.from({ length: hrs }, () => 9.8),
    },
  };
}

async function installDeterministicMocks(
  page: Page,
  opts: { onTelemetry?: (url: string) => void } = {},
) {
  await page.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    if (
      reqUrl.startsWith('http://127.0.0.1:4179') ||
      reqUrl.startsWith('data:') ||
      reqUrl.startsWith('blob:')
    ) {
      await route.continue();
      return;
    }

    const parsed = new URL(reqUrl);
    const { hostname, pathname, searchParams } = parsed;

    if (hostname === 'baric-api.mike10010100.com' && pathname.startsWith('/v1/telemetry')) {
      opts.onTelemetry?.(reqUrl);
      await route.fulfill({ status: 202, contentType: 'application/json', body: '{"ok":true}' });
      return;
    }
    if (hostname === 'baric-api.mike10010100.com' && pathname.startsWith('/v1/health')) {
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
    if (
      hostname === 'api.weather.gov' &&
      pathname.startsWith('/alerts/active') &&
      searchParams.has('point')
    ) {
      await route.fulfill({
        status: 200,
        contentType: 'application/geo+json',
        body: JSON.stringify({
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
        }),
      });
      return;
    }
    if (hostname === 'api.weather.gov' && pathname.startsWith('/alerts/active')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/geo+json',
        body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
      });
      return;
    }
    if (hostname === 'api.weather.gov' && pathname.startsWith('/radar/stations')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/geo+json',
        body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
      });
      return;
    }
    if (hostname === 'api.weather.gov' && pathname.startsWith('/points/')) {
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
    if (hostname === 'mesonet.agron.iastate.edu' && pathname === '/geojson/nexrad_attr.geojson') {
      await route.fulfill({
        status: 200,
        contentType: 'application/geo+json',
        body: JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [-120.1, 39.3] },
              properties: {
                nexrad: 'RGX',
                storm_id: 'A1',
                max_dbz: 52,
                drct: 250,
                sknt: 32,
                top: 34,
                vil: 28,
                poh: 20,
                posh: 0,
                max_size: 0,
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
    if (hostname === 'api.open-meteo.com' && pathname === '/v1/forecast') {
      const lats = (searchParams.get('latitude') ?? '').split(',');
      if (lats.length > 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(lats.map(() => makeTempGridItem())),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeOpenMeteoPointPayload()),
      });
      return;
    }
    if (hostname === 'air-quality-api.open-meteo.com' || hostname === 'marine-api.open-meteo.com') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (/\.(?:png|jpe?g|webp)$/i.test(pathname) || pathname.includes('tile')) {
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

test('cold load renders cleanly with 0 page errors and 0 off-by-default lazy chunks fetched', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const requestedAssets: string[] = [];

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('request', (req) => {
    const u = req.url();
    if (u.includes('/assets/')) requestedAssets.push(u.split('/').pop() ?? u);
  });

  await installDeterministicMocks(page);
  await page.goto('/');

  await expect(page.getByPlaceholder(/city, zip/i)).toBeVisible();
  await expect(page.getByRole('button', { name: /nerd/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /play|pause/i }).first()).toBeVisible();

  await page.waitForTimeout(1200);

  expect(pageErrors).toEqual([]);
  const forbiddenLazy = [
    /^GpuSatelliteLayer-/,
    /^satellite-/,
    /^lightning-/,
    /^temperature-/,
    /^marine-/,
    /^echoTops-/,
  ];
  const leaked = requestedAssets.filter((a) => forbiddenLazy.some((re) => re.test(a)));
  expect(leaked).toEqual([]);
});

test('deep-link Dew Point, Storm Tracks, zone-only NWS alert banner, Alert Center safety notice, and Nerd dock work end-to-end', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installDeterministicMocks(page);
  await page.goto('/#map=7.20/39.328/-120.183&temp=dew&tracks=1&pin=39.328,-120.183');

  // Dew Point overlay pill & toggle + Storm Tracks pill
  await expect(page.getByRole('button', { name: /dew pt/i }).first()).toBeVisible();
  await expect(page.getByText(/Storm Tracks/i)).toBeVisible();

  // Location Drawer displays Dew Point card and zone-only (geometry: null) Winter Storm Warning
  await expect(page.getByText(/DEW POINT/i)).toBeVisible();
  await expect(page.getByRole('button', { name: /Winter Storm Warning/i })).toBeVisible();

  // Open Alert Center and verify Life-Safety Notice is rendered clearly
  await page.getByRole('button', { name: 'Open My Weather Alerts and rules' }).click();
  await expect(page.locator('.alert-safety-note')).toContainText(
    'Keep phone Wireless Emergency Alerts (WEA)',
  );

  // Close Alert Center and toggle Nerd mode
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Nerd', exact: true }).click();
  await expect(page.getByText(/NEXRAD|Single-Site|Radar Domes/i).first()).toBeVisible();

  expect(pageErrors).toEqual([]);
});

test('WebGL2-disabled privacy fallback mounts cleanly with 0 errors and 0 telemetry beacons', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const telemetryHits: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
      ...args: unknown[]
    ) {
      if (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl') {
        return null;
      }
      return orig.call(this, type as '2d', ...(args as [CanvasRenderingContext2DSettings?]));
    } as typeof HTMLCanvasElement.prototype.getContext;
  });

  await installDeterministicMocks(page, {
    onTelemetry: (u) => telemetryHits.push(u),
  });
  await page.goto('/');

  const stage = page.getByRole('application', { name: /WebGL-free privacy mode/i });
  await expect(stage).toBeVisible();

  // Exercise pointer drag + click on FallbackRadarMap to guard setPointerCapture / releasePointerCapture
  const box = await stage.boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 40, cy + 25, { steps: 4 });
  await page.mouse.up();

  // Exercise unified + / − buttons and non-passive ctrl+wheel pinch in 2D Safe Mode
  const zoomGroup = page.getByRole('group', { name: 'Map zoom controls' });
  await expect(zoomGroup).toBeVisible();
  await zoomGroup.getByRole('button', { name: 'Zoom in' }).click();
  await zoomGroup.getByRole('button', { name: 'Zoom out' }).click();
  await stage.evaluate((el) => {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(
      new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
        deltaY: 16,
        deltaMode: 0,
        ctrlKey: true,
      }),
    );
  });
  await page.waitForTimeout(400);

  expect(pageErrors).toEqual([]);
  expect(telemetryHits).toEqual([]);
});
