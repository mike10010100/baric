import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRunningStandalone } from '../src/hooks/useThemeAndPreferences';
import {
  clearPointNwsAlertsCache,
  classifyAlertColor,
  fetchActiveEcccAlerts,
  fetchActiveMetNorwayAlerts,
  fetchActiveNwsAlerts,
  fetchActiveSmhiAlerts,
  fetchAllActiveAlerts,
  fetchLocalStormReports,
  fetchPointNwsAlerts,
  fetchSpcDay1Outlook,
  findAlertsAtPoint,
  isNwsExpirationOnly,
  isUsNwsTerritory,
  mergeAlertsForPoint,
} from '../src/providers/alerts';
import {
  ALERT_PRESETS,
  buildWatchedPlaces,
  DEFAULT_WATCHDOG_RULES,
  detectAlertPreset,
  dismissWatchdogAlerts,
  dispatchNewWatchdogAlerts,
  evaluateAllWatchedPlaces,
  filterEffectiveWatchedStatuses,
  formatHourLabel,
  getBackgroundPushCapability,
  getNotificationSupportState,
  isInQuietHours,
  loadDismissedWatchdogAlerts,
  loadWatchdogLog,
  loadWatchdogRules,
  persistDismissedWatchdogAlerts,
  persistWatchdogLog,
  persistWatchdogRules,
  pickHeadlineAlert,
  requestBrowserNotificationPermission,
  sendRealBackgroundPushTest,
  sendTestWatchdogNotification,
  subscribeBackgroundPush,
  syncBackgroundPushIfActive,
  syncWatchdogToServiceWorker,
  unsubscribeBackgroundPush,
  type WatchedPlaceInput,
  type WatchedPlaceStatus,
} from '../src/providers/alertWatchdog';
import { registerGlmFlashReader } from '../src/providers/lazyCacheRegistry';
import {
  clearOpenMeteoCooldowns,
  isOpenMeteoCoolingDown,
  recordOpenMeteoThrottle,
} from '../src/providers/openMeteoCooldown';
import type {
  AlertWatchdogRules,
  SavedLocation,
  WatchdogLogEntry,
  WeatherAlertFeature,
} from '../src/types/radar';

// ── Test Doubles & Fixtures ──

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function createThrowingStorage(): Storage {
  return {
    length: 0,
    clear() {
      throw new Error('Storage denied');
    },
    getItem() {
      throw new Error('Storage denied');
    },
    key() {
      throw new Error('Storage denied');
    },
    removeItem() {
      throw new Error('Storage denied');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
  };
}

function makeBoxPolygon(
  lonMin: number,
  latMin: number,
  lonMax: number,
  latMax: number,
): GeoJSON.Polygon {
  return {
    type: 'Polygon',
    coordinates: [
      [
        [lonMin, latMin],
        [lonMax, latMin],
        [lonMax, latMax],
        [lonMin, latMax],
        [lonMin, latMin],
      ],
    ],
  };
}

function makeAlert(overrides: Partial<WeatherAlertFeature> = {}): WeatherAlertFeature {
  return {
    id: 'nws-alert-1',
    event: 'Severe Thunderstorm Warning',
    severity: 'Severe',
    urgency: 'Immediate',
    certainty: 'Observed',
    headline: 'Severe Thunderstorm Warning issued for Central OK',
    description: '60 mph wind gusts and quarter size hail.',
    instruction: 'Move to an interior room.',
    areaDesc: 'Cleveland County, OK',
    senderName: 'NWS Norman OK',
    onset: '2026-05-10T18:00:00Z',
    expires: '2026-05-10T19:00:00Z',
    categoryColor: '#f59e0b',
    geometry: makeBoxPolygon(-97.7, 35.0, -97.2, 35.5),
    ...overrides,
  };
}

function makeOpenMeteoSnapshot(
  opts: {
    tempC?: number;
    apparentTempC?: number;
    gustKmh?: number;
    precipMm?: number;
    weatherCode?: number;
    minutelyPrecip?: number[];
    minutelySnow?: number[];
    minutelyCodes?: number[];
  } = {},
) {
  const count = 24;
  const times = Array.from({ length: count }, (_, i) => {
    const dt = new Date(Date.UTC(2026, 4, 10, 18, i * 15));
    return dt.toISOString().slice(0, 16);
  });
  const precip = opts.minutelyPrecip ?? new Array<number>(count).fill(0);
  const snow = opts.minutelySnow ?? new Array<number>(count).fill(0);
  const codes = opts.minutelyCodes ?? new Array<number>(count).fill(0);
  return {
    current: {
      temperature_2m: opts.tempC ?? 20,
      apparent_temperature: opts.apparentTempC ?? opts.tempC ?? 20,
      is_day: 1,
      precipitation: opts.precipMm ?? 0,
      weather_code: opts.weatherCode ?? 0,
      wind_gusts_10m: opts.gustKmh ?? 15,
    },
    hourly: {
      wind_speed_700hPa: [42, 40],
      wind_direction_700hPa: [245, 250],
    },
    minutely_15: {
      time: times,
      precipitation: precip,
      rain: precip,
      snowfall: snow,
      weather_code: codes,
    },
  };
}

function makeFakeVapidB64(byteVal: number): string {
  const bytes = new Uint8Array(65).fill(byteVal);
  bytes[0] = 0x04;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeFakePushSub(endpoint: string, keyByte: number) {
  const keyBuf = new Uint8Array(65).fill(keyByte);
  keyBuf[0] = 0x04;
  const unsubscribe = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const sub = {
    endpoint,
    options: { applicationServerKey: keyBuf.buffer },
    toJSON: () => ({
      endpoint,
      keys: { p256dh: 'p256dh-test-key', auth: 'auth-test-key' },
    }),
    unsubscribe,
  };
  return { sub, unsubscribe };
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function makeValidLogEntry(idx: number): WatchdogLogEntry {
  return {
    id: `log-${idx}`,
    dedupeKey: `key-${idx}`,
    category: 'severe',
    title: `Alert ${idx}`,
    body: `Details ${idx}`,
    placeName: 'Norman, OK',
    lat: 35.22,
    lon: -97.44,
    firedAtMs: 1_700_000_000_000 + idx,
  };
}

function localTimeAt(hr: number, min = 0): Date {
  return new Date(2026, 4, 10, hr, min, 0);
}

function makeStatus(overrides: Partial<WatchedPlaceStatus> = {}): WatchedPlaceStatus {
  return {
    id: 'place-1',
    name: 'Norman, OK',
    lat: 35.22,
    lon: -97.44,
    isCurrentLocation: false,
    isMuted: false,
    precipEta: null,
    officialAlerts: [],
    nearestLightningKm: null,
    tempC: 20,
    apparentTempC: 20,
    gustKmh: 20,
    activeAlerts: [],
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

describe('alertWatchdog — persistence, presets, quiet hours & watched places', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    clearPointNwsAlertsCache();
    clearOpenMeteoCooldowns();
    registerGlmFlashReader(() => []);
  });

  afterEach(() => {
    registerGlmFlashReader(() => []);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('detects Essential, Storm Chaser, Severe Only, and Custom presets accurately', () => {
    expect(detectAlertPreset(DEFAULT_WATCHDOG_RULES)).toBe('essential');

    const chaserPreset = ALERT_PRESETS.find((p) => p.id === 'chaser');
    const severePreset = ALERT_PRESETS.find((p) => p.id === 'severe');
    expect(chaserPreset).toBeDefined();
    expect(severePreset).toBeDefined();

    const chaserRules: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      ...chaserPreset!.patch,
    };
    const severeRules: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      ...severePreset!.patch,
    };
    expect(detectAlertPreset(chaserRules)).toBe('chaser');
    expect(detectAlertPreset(severeRules)).toBe('severe');
    expect(detectAlertPreset({ ...DEFAULT_WATCHDOG_RULES, freezeAlert: true })).toBe('custom');
    expect(detectAlertPreset({ ...DEFAULT_WATCHDOG_RULES, enabled: false })).toBe('custom');
  });

  it('loads default rules on missing, malformed, or restricted storage and sanitizes invalid persisted values', () => {
    expect(loadWatchdogRules()).toEqual(DEFAULT_WATCHDOG_RULES);

    localStorage.setItem('baric:alert-rules', '{corrupt-json');
    expect(loadWatchdogRules()).toEqual(DEFAULT_WATCHDOG_RULES);

    localStorage.setItem('baric:alert-rules', JSON.stringify([1, 2, 3]));
    expect(loadWatchdogRules()).toEqual(DEFAULT_WATCHDOG_RULES);

    localStorage.setItem('baric:alert-rules', 'null');
    expect(loadWatchdogRules()).toEqual(DEFAULT_WATCHDOG_RULES);

    // Invalid enum / out-of-range values fall back safely while valid ones survive
    localStorage.setItem(
      'baric:alert-rules',
      JSON.stringify({
        enabled: 'yes',
        browserNotifications: true,
        backgroundPush: true,
        rainOnset: false,
        precipMinIntensity: 'torrential',
        severeWarnings: 'nope',
        warningTier: 'apocalypse',
        lightningProximity: false,
        lightningRadiusKm: 99,
        highWindThresholdKmh: 120,
        freezeAlert: true,
        quietHoursEnabled: false,
        quietStartHour: -5,
        quietEndHour: 29.7,
        quietBypassExtreme: false,
        mutedPlaceIds: ['okc', 123, null, ...Array.from({ length: 25 }, (_, i) => `p-${i}`)],
      }),
    );

    const sanitized = loadWatchdogRules();
    expect(sanitized.enabled).toBe(true);
    expect(sanitized.browserNotifications).toBe(true);
    expect(sanitized.backgroundPush).toBe(true);
    expect(sanitized.rainOnset).toBe(false);
    expect(sanitized.precipMinIntensity).toBe('any');
    expect(sanitized.severeWarnings).toBe(true);
    expect(sanitized.warningTier).toBe('warnings');
    expect(sanitized.lightningProximity).toBe(false);
    expect(sanitized.lightningRadiusKm).toBe(24);
    expect(sanitized.highWindThresholdKmh).toBe(64);
    expect(sanitized.freezeAlert).toBe(true);
    expect(sanitized.quietHoursEnabled).toBe(false);
    expect(sanitized.quietStartHour).toBe(0);
    expect(sanitized.quietEndHour).toBe(23);
    expect(sanitized.quietBypassExtreme).toBe(false);
    expect(sanitized.mutedPlaceIds).toHaveLength(20);
    expect(sanitized.mutedPlaceIds[0]).toBe('okc');

    // Valid round-trip including null wind threshold, 40 km lightning, 'extreme' tier, 'heavy' precip
    const custom: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      lightningRadiusKm: 40,
      highWindThresholdKmh: null,
      warningTier: 'extreme',
      precipMinIntensity: 'heavy',
      quietStartHour: 21,
      quietEndHour: 6,
      mutedPlaceIds: ['home'],
    };
    persistWatchdogRules(custom);
    expect(loadWatchdogRules()).toEqual(custom);

    // Restricted storage does not throw
    vi.stubGlobal('localStorage', createThrowingStorage());
    expect(() => persistWatchdogRules(custom)).not.toThrow();
    expect(loadWatchdogRules()).toEqual(DEFAULT_WATCHDOG_RULES);
  });

  it('validates, truncates to 20 entries, and recovers corrupted alert history logs', () => {
    expect(loadWatchdogLog()).toEqual([]);

    localStorage.setItem('baric:alert-log', 'not-json');
    expect(loadWatchdogLog()).toEqual([]);

    localStorage.setItem('baric:alert-log', JSON.stringify({ not: 'an-array' }));
    expect(loadWatchdogLog()).toEqual([]);

    const mixed = [
      null,
      [],
      { ...makeValidLogEntry(0), id: '' },
      { ...makeValidLogEntry(1), category: 'bogus' },
      { ...makeValidLogEntry(2), lat: 95 },
      { ...makeValidLogEntry(3), lon: -185 },
      { ...makeValidLogEntry(4), firedAtMs: Number.NaN },
      ...Array.from({ length: 24 }, (_, i) => makeValidLogEntry(100 + i)),
    ];
    localStorage.setItem('baric:alert-log', JSON.stringify(mixed));

    const loaded = loadWatchdogLog();
    expect(loaded).toHaveLength(20);
    expect(loaded[0].id).toBe('log-100');
    expect(loaded[19].id).toBe('log-119');

    const many = Array.from({ length: 25 }, (_, i) => makeValidLogEntry(i));
    persistWatchdogLog(many);
    expect(loadWatchdogLog()).toHaveLength(20);

    vi.stubGlobal('localStorage', createThrowingStorage());
    expect(() => persistWatchdogLog(many)).not.toThrow();
    expect(loadWatchdogLog()).toEqual([]);
  });

  it('evaluates overnight, daytime, equal-bound, and clamped quiet hours & formats 24h labels', () => {
    // Overnight 22:00 -> 07:00
    expect(isInQuietHours(22, 7, localTimeAt(22, 0))).toBe(true);
    expect(isInQuietHours(22, 7, localTimeAt(23, 59))).toBe(true);
    expect(isInQuietHours(22, 7, localTimeAt(0, 0))).toBe(true);
    expect(isInQuietHours(22, 7, localTimeAt(6, 59))).toBe(true);
    expect(isInQuietHours(22, 7, localTimeAt(7, 0))).toBe(false);
    expect(isInQuietHours(22, 7, localTimeAt(14, 0))).toBe(false);
    expect(isInQuietHours(22, 7, localTimeAt(21, 59))).toBe(false);

    // Same-day 09:00 -> 17:00
    expect(isInQuietHours(9, 17, localTimeAt(9, 0))).toBe(true);
    expect(isInQuietHours(9, 17, localTimeAt(16, 30))).toBe(true);
    expect(isInQuietHours(9, 17, localTimeAt(17, 0))).toBe(false);
    expect(isInQuietHours(9, 17, localTimeAt(8, 59))).toBe(false);

    // Equal start/end disables quiet window
    expect(isInQuietHours(22, 22, localTimeAt(22, 0))).toBe(false);
    // NaN falls back to defaults (22..7)
    expect(isInQuietHours(Number.NaN, Number.NaN, localTimeAt(23, 0))).toBe(true);

    expect(formatHourLabel(0)).toBe('12 AM');
    expect(formatHourLabel(1)).toBe('1 AM');
    expect(formatHourLabel(12)).toBe('12 PM');
    expect(formatHourLabel(15)).toBe('3 PM');
    expect(formatHourLabel(23)).toBe('11 PM');
    expect(formatHourLabel(-1)).toBe('11 PM');
    expect(formatHourLabel(25)).toBe('1 AM');
    expect(formatHourLabel(14.9)).toBe('2 PM');
    expect(formatHourLabel(Number.NaN)).toBe('12 AM');
  });

  it('reports notification support state and handles permission requests & rejections', async () => {
    expect(getNotificationSupportState()).toBe('unsupported');
    expect(await requestBrowserNotificationPermission()).toBe('unsupported');

    const requestPermission = vi
      .fn<() => Promise<NotificationPermission>>()
      .mockResolvedValueOnce('granted')
      .mockRejectedValueOnce(new Error('blocked'));

    const FakeNotification = {
      permission: 'default' as NotificationPermission,
      requestPermission,
    };
    vi.stubGlobal('Notification', FakeNotification);
    vi.stubGlobal('window', { Notification: FakeNotification });

    expect(getNotificationSupportState()).toBe('default');
    expect(await requestBrowserNotificationPermission()).toBe('granted');

    FakeNotification.permission = 'denied';
    expect(await requestBrowserNotificationPermission()).toBe('denied');
  });

  it('builds deduplicated watched places merging nearby userLocation with pinned saved locations', () => {
    const saved: SavedLocation[] = [
      { id: 'home', name: 'Home (Norman)', lat: 35.222, lon: -97.439, savedAtMs: 1 },
      { id: 'work', name: 'OKC Office', lat: 35.468, lon: -97.516, savedAtMs: 2 },
      { id: 'bad', name: 'Corrupt', lat: Number.NaN, lon: -97.0, savedAtMs: 3 },
    ];

    // Within 0.045 deg of Home -> merges into single current-location entry keeping saved id & name
    const merged = buildWatchedPlaces({ lat: 35.23, lon: -97.44 }, saved);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({
      id: 'home',
      name: 'Home (Norman)',
      lat: 35.23,
      lon: -97.44,
      isCurrentLocation: true,
    });
    expect(merged[1]).toEqual({
      id: 'work',
      name: 'OKC Office',
      lat: 35.468,
      lon: -97.516,
      isCurrentLocation: false,
    });

    // Distant userLocation -> prepends synthetic 'current-location'
    const distant = buildWatchedPlaces({ lat: 36.15, lon: -95.99 }, saved);
    expect(distant).toHaveLength(3);
    expect(distant[0].id).toBe('current-location');
    expect(distant[0].name).toBe('Current Location');
    expect(distant[0].isCurrentLocation).toBe(true);

    // Invalid userLocation -> omitted cleanly
    expect(buildWatchedPlaces({ lat: 95, lon: 0 }, saved)).toHaveLength(2);
    expect(buildWatchedPlaces(null, saved)).toHaveLength(2);
  });
});

describe('alertWatchdog — rule evaluation across all trigger types & weather caching', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T18:00:00Z'));
    vi.stubGlobal('localStorage', createMemoryStorage());
    clearPointNwsAlertsCache();
    clearOpenMeteoCooldowns();
    registerGlmFlashReader(() => []);
  });

  afterEach(() => {
    registerGlmFlashReader(() => []);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns empty statuses immediately when places list is empty', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchSpy);

    const statuses = await evaluateAllWatchedPlaces({
      places: [],
      rules: DEFAULT_WATCHDOG_RULES,
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });

    expect(statuses).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('evaluates official alert tiers, cap of 4, polygon + point zone merge, lightning, wind, freeze, precip onset & priority order', async () => {
    // Use unique coordinates (34.11, -96.11) to avoid cache collisions
    const place: WatchedPlaceInput = {
      id: 'durant',
      name: 'Durant, OK',
      lat: 34.11,
      lon: -96.11,
      isCurrentLocation: true,
    };

    // Place a GLM lightning flash ~11 km north of Durant
    registerGlmFlashReader(() => [
      { lat: 34.21, lon: -96.11, energy: 10, ageSec: 30 },
      // Far flash > 120 km away should be ignored
      { lat: 36.5, lon: -96.11, energy: 10, ageSec: 30 },
    ]);

    const polyBox = makeBoxPolygon(-96.4, 33.9, -95.9, 34.3);
    const alertsList: WeatherAlertFeature[] = [
      makeAlert({
        id: 'adv-1',
        event: 'Heat Advisory',
        severity: 'Moderate',
        headline: 'Heat Advisory until 7 PM',
        geometry: polyBox,
      }),
      makeAlert({
        id: 'svr-1',
        event: 'Severe Thunderstorm Warning',
        severity: 'Severe',
        headline: '65 mph gusts and hail',
        geometry: polyBox,
      }),
      makeAlert({
        id: 'tor-1',
        event: 'Tornado Warning',
        severity: 'Severe', // Even with Severe severity, Tornado Warning classifies as 'extreme'
        headline: 'Tornado Warning for Bryan County',
        geometry: polyBox,
      }),
    ];

    // Incoming rain at +30 min (slot index 2) with heavy intensity (1.2 mm/15m -> level01 ~0.74 >= 0.55)
    const minutelyPrecip = new Array<number>(24).fill(0);
    minutelyPrecip[2] = 1.2;
    minutelyPrecip[3] = 1.0;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          return new Response(
            JSON.stringify(
              makeOpenMeteoSnapshot({
                tempC: -1.5,
                apparentTempC: -6.0,
                gustKmh: 76,
                minutelyPrecip,
              }),
            ),
            { status: 200 },
          );
        }
        if (url.startsWith('https://api.weather.gov/alerts/active')) {
          return new Response(
            JSON.stringify({
              features: [
                // Duplicate of svr-1 should be deduplicated by mergeAlertsForPoint
                {
                  id: 'svr-1',
                  geometry: null,
                  properties: {
                    id: 'svr-1',
                    event: 'Severe Thunderstorm Warning',
                    severity: 'Severe',
                    headline: '65 mph gusts and hail',
                  },
                },
                // Additional zone-only Blizzard Warning (classifies as 'severe')
                {
                  id: 'zone-bliz-1',
                  geometry: null,
                  properties: {
                    id: 'zone-bliz-1',
                    event: 'Blizzard Warning',
                    severity: 'Moderate',
                    headline: 'Blizzard conditions expected',
                  },
                },
                // 5th official alert should be dropped by slice(0, 4)
                {
                  id: 'zone-extra-5',
                  geometry: null,
                  properties: {
                    id: 'zone-extra-5',
                    event: 'Wind Advisory',
                    severity: 'Minor',
                    headline: 'Extra 5th alert',
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const allRules: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      warningTier: 'all',
      freezeAlert: true,
      highWindThresholdKmh: 64,
      lightningRadiusKm: 24,
      precipMinIntensity: 'heavy',
    };

    const [status] = await evaluateAllWatchedPlaces({
      places: [place],
      rules: allRules,
      alertsList,
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 1,
      units: 'imperial',
    });

    // 3 polygon + 2 unique zone alerts = 5 official alerts on status
    expect(status.officialAlerts).toHaveLength(5);
    expect(status.tempC).toBe(-1.5);
    expect(status.apparentTempC).toBe(-6.0);
    expect(status.gustKmh).toBe(76);
    expect(status.nearestLightningKm).toBeGreaterThan(9);
    expect(status.nearestLightningKm).toBeLessThan(13);
    expect(status.precipEta?.status).toBe('incoming');

    // Active alerts: 4 official (extreme tor-1, severe svr-1, severe zone-bliz-1, advisory adv-1; 5th capped)
    // + lightning + precip + wind + freeze = 8 alerts, sorted by CATEGORY_RANK
    const categories = status.activeAlerts.map((a) => a.category);
    expect(categories).toEqual([
      'extreme',
      'severe',
      'severe',
      'lightning',
      'precip',
      'advisory',
      'advisory',
      'advisory',
    ]);
    expect(status.activeAlerts[0].title).toContain('Tornado Warning');
    expect(status.activeAlerts.some((a) => a.id === 'official:durant:zone-extra-5')).toBe(false);
    expect(
      status.activeAlerts.some((a) => a.id === 'lightning:durant' && a.title.includes('mi')),
    ).toBe(true);
    expect(status.activeAlerts.some((a) => a.id === 'wind:durant' && a.title.includes('mph'))).toBe(
      true,
    );
    expect(
      status.activeAlerts.some((a) => a.id === 'freeze:durant' && a.title.includes('29°F')),
    ).toBe(true);

    // Test metric formatting & 'extreme' warningTier filtering + disabled wind/freeze/rain/lightning
    const [extremeOnly] = await evaluateAllWatchedPlaces({
      places: [place],
      rules: {
        ...allRules,
        warningTier: 'extreme',
        rainOnset: false,
        lightningProximity: false,
        highWindThresholdKmh: null,
        freezeAlert: false,
      },
      alertsList,
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 1,
      units: 'metric',
    });
    expect(extremeOnly.activeAlerts).toHaveLength(1);
    expect(extremeOnly.activeAlerts[0].category).toBe('extreme');

    // Test metric formatting for lightning, wind & freeze on same cached weather
    const [metricStatus] = await evaluateAllWatchedPlaces({
      places: [place],
      rules: { ...allRules, severeWarnings: false, rainOnset: false },
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 1,
      units: 'metric',
    });
    expect(metricStatus.activeAlerts.some((a) => a.title.includes('km from Durant'))).toBe(true);
    expect(metricStatus.activeAlerts.some((a) => a.title.includes('76 km/h'))).toBe(true);
    expect(metricStatus.activeAlerts.some((a) => a.title.includes('-1°C'))).toBe(true);
  });

  it('respects precipMinIntensity thresholds (any vs heavy, >60m incoming, active precip) and lightning radius bounds', async () => {
    const placeLight: WatchedPlaceInput = {
      id: 'light-rain',
      name: 'Tulsa, OK',
      lat: 36.22,
      lon: -95.88,
      isCurrentLocation: false,
    };
    const placeLate: WatchedPlaceInput = {
      id: 'late-rain',
      name: 'Wichita, KS',
      lat: 37.68,
      lon: -97.33,
      isCurrentLocation: false,
    };
    const placeActiveLight: WatchedPlaceInput = {
      id: 'active-light',
      name: 'Topeka, KS',
      lat: 39.05,
      lon: -95.68,
      isCurrentLocation: false,
    };

    // Flash ~30 km north of Tulsa (outside 24 km default, inside 40 km chaser radius)
    registerGlmFlashReader(() => [{ lat: 36.49, lon: -95.88, energy: 5, ageSec: 15 }]);

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.includes('latitude=36.220')) {
          // Light incoming rain at +30m (0.2 mm/15m -> level01 ~0.30 < 0.55)
          const p = new Array<number>(24).fill(0);
          p[2] = 0.2;
          return new Response(JSON.stringify(makeOpenMeteoSnapshot({ minutelyPrecip: p })), {
            status: 200,
          });
        }
        if (url.includes('latitude=37.680')) {
          // Heavy incoming rain ONLY at +90m (slot 6, offsetMin = 90 > 60) -> should NOT trigger
          const p = new Array<number>(24).fill(0);
          p[6] = 2.0;
          return new Response(JSON.stringify(makeOpenMeteoSnapshot({ minutelyPrecip: p })), {
            status: 200,
          });
        }
        if (url.includes('latitude=39.050')) {
          // Active light rain right now (slot 0 = 0.2 mm -> level01 ~0.30 < 0.55)
          const p = new Array<number>(24).fill(0);
          p[0] = 0.2;
          return new Response(JSON.stringify(makeOpenMeteoSnapshot({ minutelyPrecip: p })), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ features: [] }), { status: 200 });
      }),
    );

    const anyRules: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      severeWarnings: false,
      precipMinIntensity: 'any',
      lightningRadiusKm: 24,
    };
    const [sLightAny, sLateAny, sActiveAny] = await evaluateAllWatchedPlaces({
      places: [placeLight, placeLate, placeActiveLight],
      rules: anyRules,
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 1,
      units: 'imperial',
    });

    expect(sLightAny.activeAlerts.some((a) => a.category === 'precip')).toBe(true);
    expect(sLightAny.nearestLightningKm).toBeGreaterThan(25);
    expect(sLightAny.activeAlerts.some((a) => a.category === 'lightning')).toBe(false);
    expect(sLateAny.activeAlerts.some((a) => a.category === 'precip')).toBe(false);
    expect(sActiveAny.activeAlerts.some((a) => a.category === 'precip')).toBe(true);

    // Now switch to 'heavy' precip + 40 km lightning radius
    const [sLightHeavy, , sActiveHeavy] = await evaluateAllWatchedPlaces({
      places: [placeLight, placeLate, placeActiveLight],
      rules: { ...anyRules, precipMinIntensity: 'heavy', lightningRadiusKm: 40 },
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 1,
      units: 'imperial',
    });

    expect(sLightHeavy.activeAlerts.some((a) => a.category === 'precip')).toBe(false);
    expect(sLightHeavy.activeAlerts.some((a) => a.category === 'lightning')).toBe(true);
    expect(sActiveHeavy.activeAlerts.some((a) => a.category === 'precip')).toBe(false);
  });

  it('silences muted places, disabled master switch, and caps live fetches to 4 watched places', async () => {
    const places: WatchedPlaceInput[] = Array.from({ length: 5 }, (_, i) => ({
      id: `city-${i}`,
      name: `City ${i}`,
      lat: 31.1 + i * 0.5,
      lon: -98.1 - i * 0.5,
      isCurrentLocation: i === 0,
    }));

    let openMeteoCalls = 0;
    let pointNwsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          openMeteoCalls++;
          return new Response(JSON.stringify(makeOpenMeteoSnapshot({ gustKmh: 75 })), {
            status: 200,
          });
        }
        if (url.startsWith('https://api.weather.gov/alerts/active')) {
          pointNwsCalls++;
          return new Response(JSON.stringify({ features: [] }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );

    const statuses = await evaluateAllWatchedPlaces({
      places,
      rules: {
        ...DEFAULT_WATCHDOG_RULES,
        mutedPlaceIds: ['city-0'],
      },
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });

    // Only first 4 places trigger live Open-Meteo and point NWS lookups
    expect(openMeteoCalls).toBe(4);
    expect(pointNwsCalls).toBe(4);
    expect(statuses[0].isMuted).toBe(true);
    expect(statuses[0].activeAlerts).toEqual([]);
    expect(statuses[0].gustKmh).toBe(75);
    expect(statuses[1].activeAlerts.some((a) => a.id === 'wind:city-1')).toBe(true);
    expect(statuses[4].tempC).toBeNull();

    // Master switch disabled produces zero active alerts across all places
    const disabledStatuses = await evaluateAllWatchedPlaces({
      places: places.slice(0, 2),
      rules: { ...DEFAULT_WATCHDOG_RULES, enabled: false },
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(disabledStatuses.every((s) => s.activeAlerts.length === 0)).toBe(true);
  });

  it('caches lightweight weather for 5 minutes, deduplicates in-flight fetches, and backs off cleanly on 429', async () => {
    const place: WatchedPlaceInput = {
      id: 'amarillo',
      name: 'Amarillo, TX',
      lat: 35.21,
      lon: -101.83,
      isCurrentLocation: false,
    };

    let fetchCount = 0;
    let failMode: 'ok' | '429' | 'bad-json' = 'ok';
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
          fetchCount++;
          if (failMode === '429') {
            return new Response('rate limited', { status: 429, headers: { 'Retry-After': '30' } });
          }
          if (failMode === 'bad-json') {
            return new Response(JSON.stringify({ notCurrent: true }), { status: 200 });
          }
          return new Response(JSON.stringify(makeOpenMeteoSnapshot({ tempC: 22 + fetchCount })), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ features: [] }), { status: 200 });
      }),
    );

    const rules: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      severeWarnings: false,
      rainOnset: false,
      lightningProximity: false,
    };

    // Concurrent calls share a single in-flight fetch
    const [resA, resB] = await Promise.all([
      evaluateAllWatchedPlaces({
        places: [place],
        rules,
        alertsList: [],
        frames: [],
        mapZoom: 7,
        winterPrecip: false,
        lightningBucket: 0,
        units: 'imperial',
      }),
      evaluateAllWatchedPlaces({
        places: [place],
        rules,
        alertsList: [],
        frames: [],
        mapZoom: 7,
        winterPrecip: false,
        lightningBucket: 0,
        units: 'imperial',
      }),
    ]);
    expect(fetchCount).toBe(1);
    expect(resA[0].tempC).toBe(23);
    expect(resB[0].tempC).toBe(23);

    // Within 5 min TTL -> cache hit, 0 extra calls
    vi.advanceTimersByTime(4 * 60 * 1000);
    const [cachedRes] = await evaluateAllWatchedPlaces({
      places: [place],
      rules,
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(fetchCount).toBe(1);
    expect(cachedRes.tempC).toBe(23);

    // Expire TTL and hit 429 -> records cooldown and falls back to stale cached snapshot
    vi.advanceTimersByTime(2 * 60 * 1000);
    failMode = '429';
    const [staleOn429] = await evaluateAllWatchedPlaces({
      places: [place],
      rules,
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(fetchCount).toBe(2);
    expect(isOpenMeteoCoolingDown('forecast')).toBe(true);
    expect(staleOn429.tempC).toBe(23);

    // During cooldown -> skips fetch completely and returns cached snapshot
    const [duringCooldown] = await evaluateAllWatchedPlaces({
      places: [place],
      rules,
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(fetchCount).toBe(2);
    expect(duringCooldown.tempC).toBe(23);

    // After cooldown expires, malformed payload returns stale cached snapshot
    vi.advanceTimersByTime(60_000);
    failMode = 'bad-json';
    const [staleOnBadJson] = await evaluateAllWatchedPlaces({
      places: [place],
      rules,
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(fetchCount).toBe(3);
    expect(staleOnBadJson.tempC).toBe(23);

    // Invalid coordinates return null weather without fetching
    const [invalidCoord] = await evaluateAllWatchedPlaces({
      places: [{ id: 'bad', name: 'Bad', lat: 99, lon: 0, isCurrentLocation: false }],
      rules,
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(invalidCoord.tempC).toBeNull();
    expect(fetchCount).toBe(3);
  });
});

describe('alertWatchdog — headlines, cooldown dispatch, native notifications & Web Push', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // 2026-05-10 23:00 local time (inside default 22..7 quiet hours)
    vi.setSystemTime(new Date(2026, 4, 10, 23, 0, 0));
    vi.stubGlobal('localStorage', createMemoryStorage());
    clearOpenMeteoCooldowns();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('picks highest-priority headline alert, favors current location on ties, and enforces quiet-hours bypass rules', () => {
    const savedSevere = makeStatus({
      id: 'saved',
      name: 'Saved City',
      isCurrentLocation: false,
      activeAlerts: [
        {
          id: 'official:saved:1',
          dedupeKey: 'official:1',
          placeId: 'saved',
          placeName: 'Saved City',
          lat: 35.1,
          lon: -97.1,
          category: 'severe',
          title: 'Severe Thunderstorm Warning · Saved City',
          body: 'Hail expected',
          timestampMs: Date.now(),
        },
      ],
    });
    const currentSevere = makeStatus({
      id: 'current',
      name: 'Current Location',
      isCurrentLocation: true,
      activeAlerts: [
        {
          id: 'official:current:2',
          dedupeKey: 'official:2',
          placeId: 'current',
          placeName: 'Current Location',
          lat: 35.2,
          lon: -97.2,
          category: 'severe',
          title: 'Severe Thunderstorm Warning · Current Location',
          body: 'Winds 60 mph',
          timestampMs: Date.now(),
        },
      ],
    });
    const mutedExtreme = makeStatus({
      id: 'muted',
      name: 'Muted City',
      isMuted: true,
      activeAlerts: [
        {
          id: 'official:muted:3',
          dedupeKey: 'official:3',
          placeId: 'muted',
          placeName: 'Muted City',
          lat: 35.3,
          lon: -97.3,
          category: 'extreme',
          title: 'Tornado Warning · Muted City',
          body: 'Seek shelter',
          timestampMs: Date.now(),
        },
      ],
    });

    // Outside quiet hours (quietHoursEnabled: false): current location wins tie over saved, muted ignored
    const best = pickHeadlineAlert([savedSevere, currentSevere, mutedExtreme], {
      ...DEFAULT_WATCHDOG_RULES,
      quietHoursEnabled: false,
    });
    expect(best?.status.id).toBe('current');

    // Inside quiet hours (23:00 local): non-extreme suppressed -> null
    expect(
      pickHeadlineAlert([savedSevere, currentSevere], {
        ...DEFAULT_WATCHDOG_RULES,
        quietHoursEnabled: true,
        quietBypassExtreme: true,
      }),
    ).toBeNull();

    const extremePlace = makeStatus({
      id: 'moore',
      name: 'Moore, OK',
      activeAlerts: [
        {
          id: 'official:moore:tor',
          dedupeKey: 'official:tor',
          placeId: 'moore',
          placeName: 'Moore, OK',
          lat: 35.34,
          lon: -97.49,
          category: 'extreme',
          title: 'Tornado Warning · Moore, OK',
          body: 'Take shelter now',
          timestampMs: Date.now(),
        },
      ],
    });

    // Extreme bypasses quiet hours when quietBypassExtreme is true
    const bypassed = pickHeadlineAlert([currentSevere, extremePlace], {
      ...DEFAULT_WATCHDOG_RULES,
      quietHoursEnabled: true,
      quietBypassExtreme: true,
    });
    expect(bypassed?.alert.category).toBe('extreme');

    // Extreme is also suppressed when quietBypassExtreme is false
    expect(
      pickHeadlineAlert([extremePlace], {
        ...DEFAULT_WATCHDOG_RULES,
        quietHoursEnabled: true,
        quietBypassExtreme: false,
      }),
    ).toBeNull();
  });

  it('dispatches deduplicated alerts with 45m dynamic vs 6h official cooldowns, quiet-hours push gating & SW/Window Notification fallback', async () => {
    // Seed corrupt + over-horizon + expired cooldowns to verify pruning/recovery
    const now = Date.now();
    localStorage.setItem(
      'baric:alert-cooldowns',
      JSON.stringify({
        expired: now - 10_000,
        wayFuture: now + 30 * 24 * 60 * 60 * 1000, // > 7d horizon -> pruned
        badVal: 'not-a-number',
        validKeep: now + 60_000,
      }),
    );

    const showNotification = vi
      .fn<(title: string, options?: NotificationOptions) => Promise<void>>()
      .mockResolvedValue(undefined);
    const getRegistration = vi
      .fn<() => Promise<{ showNotification: typeof showNotification } | undefined>>()
      .mockResolvedValue({ showNotification });

    const focusSpy = vi.fn<() => void>();
    const closeSpy = vi.fn<() => void>();
    const createdNotifications: Array<{ title: string; options?: NotificationOptions }> = [];
    let lastClickHandler: (() => void) | null = null;

    class FakeNotification {
      static permission: NotificationPermission = 'granted';
      constructor(title: string, options?: NotificationOptions) {
        createdNotifications.push({ title, options });
      }
      addEventListener(type: string, cb: () => void) {
        if (type === 'click') lastClickHandler = cb;
      }
      close() {
        closeSpy();
      }
    }

    vi.stubGlobal('Notification', FakeNotification);
    vi.stubGlobal('window', { Notification: FakeNotification, focus: focusSpy });
    vi.stubGlobal('navigator', {
      serviceWorker: { getRegistration },
    });

    const officialAlert = makeAlert({ id: 'tor-official', event: 'Tornado Warning' });
    const statuses: WatchedPlaceStatus[] = [
      makeStatus({
        id: 'norman',
        activeAlerts: [
          {
            id: 'official:norman:tor-official',
            dedupeKey: 'official:tor-official',
            placeId: 'norman',
            placeName: 'Norman, OK',
            lat: 35.222,
            lon: -97.439,
            category: 'extreme',
            title: 'Tornado Warning · Norman, OK',
            body: 'Take shelter immediately',
            timestampMs: now,
            officialAlert,
          },
          {
            id: 'lightning:norman',
            dedupeKey: 'lightning:norman',
            placeId: 'norman',
            placeName: 'Norman, OK',
            lat: 35.222,
            lon: -97.439,
            category: 'lightning',
            title: 'Lightning 5 mi from Norman, OK',
            body: 'GLM flash detected',
            timestampMs: now,
          },
        ],
      }),
      makeStatus({
        id: 'muted-town',
        isMuted: true,
        activeAlerts: [
          {
            id: 'wind:muted-town',
            dedupeKey: 'wind:muted-town:64',
            placeId: 'muted-town',
            placeName: 'Muted Town',
            lat: 35.0,
            lon: -97.0,
            category: 'advisory',
            title: 'Gusts 45 mph',
            body: 'High wind',
            timestampMs: now,
          },
        ],
      }),
    ];

    const rules: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      browserNotifications: true,
      quietHoursEnabled: true,
      quietBypassExtreme: true,
    };

    // Disabled rules short-circuit
    expect(await dispatchNewWatchdogAlerts(statuses, { ...rules, enabled: false })).toEqual([]);

    // First dispatch at 23:00 (quiet hours): BOTH logged, ONLY extreme Tornado Warning sends OS push!
    const logs1 = await dispatchNewWatchdogAlerts(statuses, rules);
    expect(logs1).toHaveLength(2);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith(
      'Tornado Warning · Norman, OK',
      expect.objectContaining({
        tag: 'official:tor-official',
        data: expect.objectContaining({ url: './#map=8.50/35.222/-97.439' }),
      }),
    );

    // Immediate re-dispatch -> both deduplicated
    expect(await dispatchNewWatchdogAlerts(statuses, rules)).toEqual([]);

    // Advance 46 minutes (now 23:46, still quiet hours -> disable quiet hours to test Window Notification fallback)
    vi.advanceTimersByTime(46 * 60 * 1000);
    getRegistration.mockRejectedValueOnce(new Error('SW unavailable'));

    const logs2 = await dispatchNewWatchdogAlerts(statuses, {
      ...rules,
      quietHoursEnabled: false,
    });
    // Lightning cooldown (45m) expired so it re-fires; Tornado Warning (6h) is still cooled down!
    expect(logs2).toHaveLength(1);
    expect(logs2[0].dedupeKey).toBe('lightning:norman');
    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0].title).toBe('Lightning 5 mi from Norman, OK');

    // Clicking the fallback Notification focuses the window and closes the notification
    expect(lastClickHandler).not.toBeNull();
    lastClickHandler!();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Advance another 5.5 hours (total > 6h) -> official Tornado Warning can re-fire
    vi.advanceTimersByTime(5.5 * 60 * 60 * 1000);
    const logs3 = await dispatchNewWatchdogAlerts(statuses, {
      ...rules,
      quietHoursEnabled: false,
      browserNotifications: false,
    });
    expect(logs3).toHaveLength(2);

    // Test sendTestWatchdogNotification
    const sent = await sendTestWatchdogNotification('Norman, OK', 35.222, -97.439);
    expect(sent).toBe(true);
    expect(showNotification).toHaveBeenLastCalledWith(
      'Baric Alerts Active · Norman, OK',
      expect.objectContaining({ tag: 'baric-test-alert' }),
    );
  });

  it('detects Web Push capability across Node, iOS Safari, iPadOS desktop-mode, iOS standalone, and desktop browsers', () => {
    // Node default (no window)
    expect(getBackgroundPushCapability()).toEqual({
      supported: false,
      isIosNeedsHomescreen: false,
    });

    // iPhone Safari (not standalone) -> needs Add to Home Screen
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
      PushManager: {},
      Notification: {},
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)',
      platform: 'iPhone',
      maxTouchPoints: 5,
      serviceWorker: {},
    });
    expect(getBackgroundPushCapability()).toEqual({
      supported: false,
      isIosNeedsHomescreen: true,
    });

    // iPadOS reporting MacIntel + touch > 1 -> needs Home Screen
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      serviceWorker: {},
    });
    expect(getBackgroundPushCapability()).toEqual({
      supported: false,
      isIosNeedsHomescreen: true,
    });

    // iOS standalone PWA -> supported!
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: true }),
      PushManager: {},
      Notification: {},
    });
    expect(getBackgroundPushCapability()).toEqual({
      supported: true,
      isIosNeedsHomescreen: false,
    });

    // iOS fullscreen display-mode PWA -> supported!
    vi.stubGlobal('window', {
      matchMedia: (q: string) => ({ matches: q === '(display-mode: fullscreen)' }),
      PushManager: {},
      Notification: {},
    });
    expect(getBackgroundPushCapability()).toEqual({
      supported: true,
      isIosNeedsHomescreen: false,
    });

    // Desktop without PushManager -> unsupported
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
      Notification: {},
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      platform: 'Linux x86_64',
      maxTouchPoints: 0,
      serviceWorker: {},
    });
    expect(getBackgroundPushCapability()).toEqual({
      supported: false,
      isIosNeedsHomescreen: false,
    });
  });

  it('recognizes fullscreen, standalone, and window-controls-overlay display modes and configures manifest for fullscreen', () => {
    vi.stubGlobal('navigator', { standalone: false });
    for (const mode of [
      '(display-mode: fullscreen)',
      '(display-mode: standalone)',
      '(display-mode: window-controls-overlay)',
    ]) {
      vi.stubGlobal('window', {
        matchMedia: (q: string) => ({ matches: q === mode }),
      });
      expect(isRunningStandalone()).toBe(true);
    }

    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    expect(isRunningStandalone()).toBe(false);

    vi.stubGlobal('navigator', { standalone: true });
    expect(isRunningStandalone()).toBe(true);

    const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8')) as {
      display: string;
      display_override: string[];
    };
    expect(manifest.display).toBe('fullscreen');
    expect(manifest.display_override).toEqual([
      'window-controls-overlay',
      'fullscreen',
      'standalone',
      'minimal-ui',
    ]);
  });

  it('subscribes, rotates VAPID keys, syncs, tests, and unsubscribes encrypted Web Push cleanly', async () => {
    const places: WatchedPlaceInput[] = Array.from({ length: 7 }, (_, i) => ({
      id: `p-${i}`,
      name: `Place ${i}`,
      lat: 35.12345 + i * 0.1,
      lon: -97.54321,
      isCurrentLocation: i === 0,
    }));

    // Unsupported browser path
    const unsupportedRes = await subscribeBackgroundPush(
      places,
      DEFAULT_WATCHDOG_RULES,
      'imperial',
    );
    expect(unsupportedRes.ok).toBe(false);
    expect(unsupportedRes.error).toContain('does not support Web Push');

    // iOS Safari needs Home Screen path
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('navigator', {
      userAgent: 'iPhone',
      platform: 'iPhone',
      maxTouchPoints: 5,
    });
    const iosRes = await subscribeBackgroundPush(places, DEFAULT_WATCHDOG_RULES, 'imperial');
    expect(iosRes.ok).toBe(false);
    expect(iosRes.error).toContain('Home Screen');

    // Full desktop browser with VAPID rotation
    const oldSubBundle = makeFakePushSub('https://push.example/old', 0x11);
    const newSubBundle = makeFakePushSub('https://push.example/new', 0x22);
    const newVapidB64 = makeFakeVapidB64(0x22);

    let activeSub: ReturnType<typeof makeFakePushSub>['sub'] | null = oldSubBundle.sub;
    const pushManager = {
      getSubscription: vi.fn<() => Promise<typeof activeSub>>(async () => activeSub),
      subscribe: vi.fn<() => Promise<typeof newSubBundle.sub>>(async () => {
        activeSub = newSubBundle.sub;
        return newSubBundle.sub;
      }),
    };
    const FakeNotification = {
      permission: 'granted' as NotificationPermission,
      requestPermission: vi
        .fn<() => Promise<NotificationPermission>>()
        .mockResolvedValue('granted'),
    };
    vi.stubGlobal('Notification', FakeNotification);
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
      PushManager: {},
      Notification: FakeNotification,
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/130',
      platform: 'Linux x86_64',
      maxTouchPoints: 0,
      serviceWorker: { ready: Promise.resolve({ pushManager }) },
    });

    const postedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith('/v1/push/vapid-public-key')) {
          return new Response(JSON.stringify({ publicKey: newVapidB64 }), { status: 200 });
        }
        if (url.endsWith('/v1/push/subscribe')) {
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          postedBodies.push({
            url,
            body: JSON.parse(rawBody) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/v1/push/test')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/v1/push/unsubscribe')) {
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          postedBodies.push({
            url,
            body: JSON.parse(rawBody) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const subRes = await subscribeBackgroundPush(
      places,
      { ...DEFAULT_WATCHDOG_RULES, mutedPlaceIds: ['p-1'] },
      'metric',
    );
    expect(subRes).toEqual({ ok: true });
    // Old key (0x11) differed from server key (0x22) -> unsubscribed & re-subscribed!
    expect(oldSubBundle.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0].body.units).toBe('metric');
    const syncedPlaces = postedBodies[0].body.places as Array<{
      id: string;
      lat: number;
      muted: boolean;
    }>;
    // Capped at 6 places, rounded to 3 decimals, muted flag preserved
    expect(syncedPlaces).toHaveLength(6);
    expect(syncedPlaces[0].lat).toBe(35.123);
    expect(syncedPlaces[1].muted).toBe(true);

    // syncBackgroundPushIfActive posts when backgroundPush is enabled
    await syncBackgroundPushIfActive(
      places,
      { ...DEFAULT_WATCHDOG_RULES, backgroundPush: true },
      'imperial',
    );
    expect(postedBodies).toHaveLength(2);
    expect(postedBodies[1].body.units).toBe('imperial');

    // sendRealBackgroundPushTest reuses matching subscription (no extra subscribe)
    const testRes = await sendRealBackgroundPushTest('Norman, OK', 35.22, -97.44);
    expect(testRes).toEqual({ ok: true });
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);

    // unsubscribeBackgroundPush posts endpoint and calls sub.unsubscribe()
    await unsubscribeBackgroundPush();
    expect(postedBodies[2].url).toContain('/v1/push/unsubscribe');
    expect(postedBodies[2].body).toEqual({ endpoint: 'https://push.example/new' });
    expect(newSubBundle.unsubscribe).toHaveBeenCalledTimes(1);

    // Error paths: malformed VAPID key & failed test push
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.endsWith('/v1/push/vapid-public-key')) {
          return new Response(JSON.stringify({ publicKey: '!!!not-base64url!!!'.repeat(3) }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ detail: 'Push relay rejected' }), { status: 502 });
      }),
    );
    const badVapid = await subscribeBackgroundPush(places, DEFAULT_WATCHDOG_RULES, 'imperial');
    expect(badVapid.ok).toBe(false);
    expect(badVapid.error).toContain('Malformed VAPID');

    const badTest = await sendRealBackgroundPushTest('Norman, OK', 35.22, -97.44);
    expect(badTest.ok).toBe(false);
  });

  it('mirrors watchdog config into Service Worker Cache Storage and registers Periodic Background Sync only when closed-app push is off', async () => {
    const cachePut = vi.fn<(req: string, res: Response) => Promise<void>>().mockResolvedValue();
    const cachesOpen = vi
      .fn<(name: string) => Promise<{ put: typeof cachePut }>>()
      .mockResolvedValue({ put: cachePut });
    const periodicRegister = vi
      .fn<(tag: string, opts: { minInterval: number }) => Promise<void>>()
      .mockResolvedValue();
    const permQuery = vi
      .fn<() => Promise<{ state: PermissionState }>>()
      .mockResolvedValue({ state: 'granted' });

    const FakeNotification = { permission: 'granted' as NotificationPermission };
    vi.stubGlobal('Notification', FakeNotification);
    vi.stubGlobal('caches', { open: cachesOpen });
    vi.stubGlobal('window', { caches: { open: cachesOpen }, Notification: FakeNotification });
    vi.stubGlobal('navigator', {
      serviceWorker: {
        ready: Promise.resolve({ periodicSync: { register: periodicRegister } }),
      },
      permissions: { query: permQuery },
    });

    const places: WatchedPlaceInput[] = [
      { id: 'okc', name: 'OKC', lat: 35.4676, lon: -97.5164, isCurrentLocation: true },
    ];

    // With browserNotifications=true and backgroundPush=false -> writes cache AND registers periodic sync
    await syncWatchdogToServiceWorker(places, {
      ...DEFAULT_WATCHDOG_RULES,
      browserNotifications: true,
      backgroundPush: false,
    });
    expect(cachesOpen).toHaveBeenCalledWith('baric-watchdog-v1');
    expect(cachePut).toHaveBeenCalledTimes(1);
    const cachedResponse = cachePut.mock.calls[0][1];
    const cachedJson = (await cachedResponse.json()) as {
      places: Array<{ id: string; lat: number }>;
    };
    expect(cachedJson.places[0]).toMatchObject({ id: 'okc', lat: 35.468 });
    expect(periodicRegister).toHaveBeenCalledWith('baric-weather-check', {
      minInterval: 15 * 60 * 1000,
    });

    // With backgroundPush=true -> updates cache but skips redundant periodic sync registration
    periodicRegister.mockClear();
    await syncWatchdogToServiceWorker(places, {
      ...DEFAULT_WATCHDOG_RULES,
      browserNotifications: true,
      backgroundPush: true,
    });
    expect(cachePut).toHaveBeenCalledTimes(2);
    expect(periodicRegister).not.toHaveBeenCalled();
  });

  it('persists dismissed watchdog alerts with TTLs and synchronously updates effective watched statuses', () => {
    const now = Date.now();
    // Corrupt / non-object / expired storage safely degrades
    localStorage.setItem('baric:alert-dismissed', '{corrupt');
    expect(loadDismissedWatchdogAlerts(now)).toEqual({});
    localStorage.setItem('baric:alert-dismissed', JSON.stringify(['not-an-object']));
    expect(loadDismissedWatchdogAlerts(now)).toEqual({});

    const officialAlert = makeAlert({ id: 'nws-wsw-1', event: 'Winter Storm Warning' });
    const statuses: WatchedPlaceStatus[] = [
      {
        id: 'truckee',
        name: 'Truckee, CA',
        lat: 39.328,
        lon: -120.183,
        isCurrentLocation: false,
        isMuted: false,
        precipEta: null,
        officialAlerts: [officialAlert],
        nearestLightningKm: 10,
        tempC: -1,
        apparentTempC: -5,
        gustKmh: 72,
        activeAlerts: [
          {
            id: 'official:truckee:nws-wsw-1',
            dedupeKey: 'official:nws-wsw-1',
            placeId: 'truckee',
            placeName: 'Truckee, CA',
            lat: 39.328,
            lon: -120.183,
            category: 'severe',
            title: 'Winter Storm Warning · Truckee, CA',
            body: 'Heavy snow',
            timestampMs: now,
            officialAlert,
          },
          {
            id: 'precip:truckee:incoming:snow',
            dedupeKey: 'precip:truckee:incoming:snow',
            placeId: 'truckee',
            placeName: 'Truckee, CA',
            lat: 39.328,
            lon: -120.183,
            category: 'precip',
            title: 'Snow starting in 10 min · Truckee, CA',
            body: 'Snow expected',
            timestampMs: now,
          },
          {
            id: 'lightning:truckee',
            dedupeKey: 'lightning:truckee',
            placeId: 'truckee',
            placeName: 'Truckee, CA',
            lat: 39.328,
            lon: -120.183,
            category: 'lightning',
            title: 'Lightning 6 mi from Truckee, CA',
            body: 'Nearby flash',
            timestampMs: now,
          },
          {
            id: 'wind:truckee:64',
            dedupeKey: 'wind:truckee:64',
            placeId: 'truckee',
            placeName: 'Truckee, CA',
            lat: 39.328,
            lon: -120.183,
            category: 'advisory',
            title: 'Gusts 45 mph · Truckee, CA',
            body: 'High wind',
            timestampMs: now,
          },
          {
            id: 'freeze:truckee',
            dedupeKey: 'freeze:truckee',
            placeId: 'truckee',
            placeName: 'Truckee, CA',
            lat: 39.328,
            lon: -120.183,
            category: 'advisory',
            title: 'Freezing (30°F) · Truckee, CA',
            body: 'Black ice',
            timestampMs: now,
          },
        ],
        updatedAtMs: now,
      },
    ];
    const places: WatchedPlaceInput[] = [
      { id: 'truckee', name: 'Truckee, CA', lat: 39.328, lon: -120.183, isCurrentLocation: false },
    ];
    const allEnabledRules: AlertWatchdogRules = {
      ...DEFAULT_WATCHDOG_RULES,
      freezeAlert: true,
    };

    // Baseline: all 5 alerts active
    expect(
      filterEffectiveWatchedStatuses(statuses, places, allEnabledRules, {}, now)[0].activeAlerts,
    ).toHaveLength(5);

    // Dismissing official + precip alerts persists 6h vs 45m TTLs and hides them immediately
    const dismissed = dismissWatchdogAlerts(
      { 'expired:key': now - 1000 },
      [
        { dedupeKey: 'official:nws-wsw-1', isOfficial: true },
        { dedupeKey: 'precip:truckee:incoming:snow', isOfficial: false },
        { dedupeKey: '' },
      ],
      now,
    );
    expect(dismissed['expired:key']).toBeUndefined();
    expect(dismissed['official:nws-wsw-1']).toBe(now + 6 * 60 * 60 * 1000);
    expect(dismissed['precip:truckee:incoming:snow']).toBe(now + 45 * 60 * 1000);
    persistDismissedWatchdogAlerts(dismissed);
    expect(loadDismissedWatchdogAlerts(now)).toEqual(dismissed);

    const afterDismiss = filterEffectiveWatchedStatuses(
      statuses,
      places,
      allEnabledRules,
      dismissed,
      now + 1000,
    );
    expect(afterDismiss[0].activeAlerts.map((a) => a.dedupeKey)).toEqual([
      'lightning:truckee',
      'wind:truckee:64',
      'freeze:truckee',
    ]);
    // Live official warning pill on the place card stays visible for safety
    expect(afterDismiss[0].officialAlerts).toHaveLength(1);

    // After 46 min, dynamic precip alert expires back in while 6h official warning stays dismissed
    const after46m = filterEffectiveWatchedStatuses(
      statuses,
      places,
      allEnabledRules,
      dismissed,
      now + 46 * 60 * 1000,
    );
    expect(
      after46m[0].activeAlerts.some((a) => a.dedupeKey === 'precip:truckee:incoming:snow'),
    ).toBe(true);
    expect(after46m[0].activeAlerts.some((a) => a.dedupeKey === 'official:nws-wsw-1')).toBe(false);

    // Toggling individual rules synchronously filters matching alert types
    const filteredByRules = filterEffectiveWatchedStatuses(
      statuses,
      places,
      {
        ...allEnabledRules,
        warningTier: 'extreme',
        rainOnset: false,
        lightningProximity: false,
        highWindThresholdKmh: null,
        freezeAlert: false,
      },
      {},
      now,
    );
    expect(filteredByRules[0].activeAlerts).toEqual([]);

    // Muting a place, pausing triggers, or removing the watched place clears active alerts synchronously
    expect(
      filterEffectiveWatchedStatuses(
        statuses,
        places,
        { ...allEnabledRules, mutedPlaceIds: ['truckee'] },
        {},
        now,
      )[0],
    ).toMatchObject({ isMuted: true, activeAlerts: [] });
    expect(
      filterEffectiveWatchedStatuses(
        statuses,
        places,
        { ...allEnabledRules, enabled: false },
        {},
        now,
      )[0].activeAlerts,
    ).toEqual([]);
    expect(filterEffectiveWatchedStatuses(statuses, [], allEnabledRules, {}, now)).toEqual([]);
  });
});

describe('alerts provider — NWS, ECCC, MET Norway, SMHI, SPC, LSR & geometry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T18:00:00Z'));
    clearPointNwsAlertsCache();
  });

  afterEach(() => {
    clearPointNwsAlertsCache();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('classifies alert colors across all weather hazard categories and fallback', () => {
    expect(classifyAlertColor('Tornado Warning')).toBe('#ff1e56');
    expect(classifyAlertColor('Tornado Watch')).toBe('#f43f5e');
    expect(classifyAlertColor('Severe Thunderstorm Warning')).toBe('#f59e0b');
    expect(classifyAlertColor('Severe Thunderstorm Watch')).toBe('#fbbf24');
    expect(classifyAlertColor('Flash Flood Warning')).toBe('#10b981');
    expect(classifyAlertColor('Ice Storm Warning')).toBe('#c084fc');
    expect(classifyAlertColor('Freezing Rain Advisory')).toBe('#c084fc');
    expect(classifyAlertColor('Winter Storm Watch')).toBe('#38bdf8');
    expect(classifyAlertColor('Hurricane Warning')).toBe('#ec4899');
    expect(classifyAlertColor('Red Flag Warning')).toBe('#fb7185');
    expect(classifyAlertColor('High Wind Warning')).toBe('#a3e635');
    expect(classifyAlertColor('Coastal Flood Statement')).toBe('#10b981');
    expect(classifyAlertColor('High Surf Advisory')).toBe('#22d3ee');
    expect(classifyAlertColor('Dense Fog Advisory')).toBe('#94a3b8');
  });

  it('filters VTEC EXP/CAN expiration-only alerts while retaining NEW/CON/EXT/UPG/COR actions', () => {
    expect(isNwsExpirationOnly(undefined)).toBe(false);
    expect(isNwsExpirationOnly([])).toBe(false);
    expect(isNwsExpirationOnly([123, null])).toBe(false);
    expect(isNwsExpirationOnly(['/O.EXP.KOUN.TO.W.0012.000000T0000Z-260510T1830Z/'])).toBe(true);
    expect(isNwsExpirationOnly(['/O.CAN.KOUN.SV.W.0044.000000T0000Z-260510T1830Z/'])).toBe(true);
    expect(
      isNwsExpirationOnly([
        '/O.EXP.KOUN.TO.W.0012.000000T0000Z-260510T1830Z/',
        '/O.CAN.KOUN.TO.W.0012.000000T0000Z-260510T1830Z/',
      ]),
    ).toBe(true);

    for (const action of ['NEW', 'CON', 'EXT', 'EXA', 'EXB', 'UPG', 'COR']) {
      expect(
        isNwsExpirationOnly([
          '/O.EXP.KOUN.TO.W.0012.000000T0000Z-260510T1830Z/',
          `/O.${action}.KOUN.TO.W.0012.000000T0000Z-260510T1900Z/`,
        ]),
      ).toBe(false);
    }
  });

  it('identifies US NWS territories accurately across CONUS, Alaska, Aleutians, Hawaii, PR, Guam & American Samoa', () => {
    expect(isUsNwsTerritory(35.22, -97.44)).toBe(true); // Oklahoma
    expect(isUsNwsTerritory(61.21, -149.9)).toBe(true); // Anchorage
    expect(isUsNwsTerritory(52.8, 173.1)).toBe(true); // Western Aleutians
    expect(isUsNwsTerritory(21.3, -157.85)).toBe(true); // Honolulu
    expect(isUsNwsTerritory(18.46, -66.1)).toBe(true); // San Juan, PR
    expect(isUsNwsTerritory(13.44, 144.79)).toBe(true); // Guam
    expect(isUsNwsTerritory(-14.27, -170.7)).toBe(true); // American Samoa

    expect(isUsNwsTerritory(48.85, 2.35)).toBe(false); // Paris
    expect(isUsNwsTerritory(35.68, 139.76)).toBe(false); // Tokyo
    expect(isUsNwsTerritory(-33.86, 151.2)).toBe(false); // Sydney
    expect(isUsNwsTerritory(Number.NaN, -97)).toBe(false);
  });

  it('fetches and normalizes active NWS alerts, filtering invalid/EXP entries and throwing on upstream errors', async () => {
    const geom = makeBoxPolygon(-97.6, 35.1, -97.3, 35.4);
    const geomCollection: GeoJSON.GeometryCollection = {
      type: 'GeometryCollection',
      geometries: [geom],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              features: [
                // Valid Tornado Emergency (GeometryCollection + Extreme severity)
                {
                  id: 'nws-tor-emg',
                  geometry: geomCollection,
                  properties: {
                    event: 'Tornado Warning',
                    severity: 'Extreme',
                    urgency: 'Immediate',
                    certainty: 'Observed',
                    headline: 'TORNADO EMERGENCY FOR MOORE',
                    description: 'Large and extremely dangerous tornado observed.',
                    instruction: 'Take shelter now.',
                    areaDesc: 'Cleveland County, OK',
                    senderName: 'NWS Norman OK',
                    onset: '2026-05-10T18:00:00Z',
                    expires: '2026-05-10T18:45:00Z',
                    parameters: { VTEC: ['/O.CON.KOUN.TO.W.0012.000000T0000Z-260510T1845Z/'] },
                  },
                },
                // Invalid severity normalizes to 'Unknown', missing id gets fallback generated ID
                {
                  geometry: geom,
                  properties: {
                    event: 'Special Weather Statement',
                    severity: 'BogusLevel',
                  },
                },
                // Dropped: EXP-only VTEC
                {
                  id: 'dropped-exp',
                  geometry: geom,
                  properties: {
                    event: 'Severe Thunderstorm Warning',
                    severity: 'Severe',
                    parameters: { VTEC: ['/O.EXP.KOUN.SV.W.0001.000000T0000Z-260510T1800Z/'] },
                  },
                },
                // Dropped: null geometry (polygon feed requires geometry)
                {
                  id: 'dropped-null-geom',
                  geometry: null,
                  properties: { event: 'Winter Storm Warning', severity: 'Severe' },
                },
                // Dropped: missing event
                {
                  id: 'dropped-no-event',
                  geometry: geom,
                  properties: { severity: 'Severe' },
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    );

    const bundle = await fetchActiveNwsAlerts();
    expect(bundle.alerts).toHaveLength(2);
    expect(bundle.geojson.features).toHaveLength(2);
    expect(bundle.alerts[0].id).toBe('nws-tor-emg');
    expect(bundle.alerts[0].categoryColor).toBe('#ff1e56');
    expect(bundle.alerts[1].severity).toBe('Unknown');
    expect(bundle.alerts[1].id).toMatch(/^nws-/);
    expect(bundle.alerts[1].senderName).toBe('National Weather Service');

    // HTTP 500 throws
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('upstream error', { status: 500 })),
    );
    await expect(fetchActiveNwsAlerts()).rejects.toThrow('NWS alerts HTTP 500');
  });

  it('caches point NWS alerts for 3 minutes, shares in-flight requests safely, evicts LRU >32, and falls back on errors', async () => {
    let calls = 0;
    let shouldFail = false;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        calls++;
        if (shouldFail) return new Response('down', { status: 503 });
        const url = requestUrl(input);
        return new Response(
          JSON.stringify({
            features: [
              {
                id: `zone-${calls}`,
                geometry: null,
                properties: {
                  id: `zone-${calls}`,
                  event: 'Red Flag Warning',
                  severity: 'Severe',
                  headline: `Red Flag for ${url}`,
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    // Outside US -> [] with 0 fetches
    expect(await fetchPointNwsAlerts(48.85, 2.35)).toEqual([]);
    expect(calls).toBe(0);

    // Pre-aborted signal -> [] with 0 fetches
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await fetchPointNwsAlerts(35.22, -97.44, preAborted.signal)).toEqual([]);
    expect(calls).toBe(0);

    // Concurrent calls share 1 fetch; null geometry gets fallback Point at [lon, lat]
    const [a, b] = await Promise.all([
      fetchPointNwsAlerts(35.221, -97.441),
      fetchPointNwsAlerts(35.222, -97.442),
    ]);
    expect(calls).toBe(1);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0].geometry).toEqual({ type: 'Point', coordinates: [-97.441, 35.221] });

    // Within 3-min TTL -> cache hit
    vi.advanceTimersByTime(2 * 60 * 1000);
    const cached = await fetchPointNwsAlerts(35.221, -97.441);
    expect(calls).toBe(1);
    expect(cached[0].id).toBe('zone-1');

    // Expire TTL and fail upstream -> returns stale cached alerts cleanly
    vi.advanceTimersByTime(2 * 60 * 1000);
    shouldFail = true;
    const stale = await fetchPointNwsAlerts(35.221, -97.441);
    expect(calls).toBe(2);
    expect(stale[0].id).toBe('zone-1');

    // Uncached coordinate on failure -> []
    expect(await fetchPointNwsAlerts(36.0, -98.0)).toEqual([]);

    // Exercise LRU eviction beyond 32 unique cells
    shouldFail = false;
    await Promise.all(
      Array.from({ length: 34 }, (_, i) => fetchPointNwsAlerts(30 + i * 0.2, -95.0)),
    );
    const callsBeforeEvictedLookup = calls;
    // First cell (30.00, -95.00) was evicted -> triggers fresh fetch
    await fetchPointNwsAlerts(30.0, -95.0);
    expect(calls).toBe(callsBeforeEvictedLookup + 1);

    // Network rejection returns stale cache when available or [] when uncached
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Promise.reject(new Error('network down'))),
    );
    expect(await fetchPointNwsAlerts(38.5, -99.5)).toEqual([]);

    // mergeAlertsForPoint deduplication & short-circuiting
    const poly = [makeAlert({ id: 'a' }), makeAlert({ id: 'b' })];
    const pts = [makeAlert({ id: 'b' }), makeAlert({ id: 'c' })];
    expect(mergeAlertsForPoint(poly, [])).toBe(poly);
    expect(mergeAlertsForPoint([], pts)).toBe(pts);
    expect(mergeAlertsForPoint(poly, pts).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  it('parses ECCC Canada, MET Norway, SMHI Sweden, and unified fetchAllActiveAlerts with partial agency failure resilience', async () => {
    const poly = makeBoxPolygon(-79.6, 43.5, -79.2, 43.8);
    const norwayPoly = makeBoxPolygon(10.5, 59.8, 11.0, 60.0);
    const swedenPoly = makeBoxPolygon(17.9, 59.2, 18.2, 59.5);

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.startsWith('https://api.weather.gov/alerts/active')) {
          return new Response('NWS outage', { status: 503 });
        }
        if (url.includes('api.weather.gc.ca') && url.includes('alert_type=warning')) {
          return new Response(
            JSON.stringify({
              features: [
                {
                  id: 'ca-1',
                  geometry: poly,
                  properties: {
                    alert_type: 'warning',
                    alert_name_en: 'tornado warning',
                    alert_text_en: 'Take cover now.',
                    feature_name_en: 'Toronto',
                    province: 'ON',
                    status_en: 'active',
                    risk_colour_en: 'red',
                    validity_datetime: '2026-05-10T17:30:00Z',
                    expiration_datetime: '2026-05-10T19:00:00Z',
                  },
                },
                // Duplicate ID should be deduped
                {
                  id: 'ca-1',
                  geometry: poly,
                  properties: { alert_type: 'warning', alert_name_en: 'tornado warning' },
                },
                // Ended -> skipped
                {
                  id: 'ca-ended',
                  geometry: poly,
                  properties: {
                    alert_type: 'warning',
                    alert_name_en: 'wind warning',
                    status_en: 'ended',
                  },
                },
                // Expired -> skipped
                {
                  id: 'ca-expired',
                  geometry: poly,
                  properties: {
                    alert_type: 'warning',
                    alert_name_en: 'rain warning',
                    expiration_datetime: '2026-05-10T17:00:00Z',
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('api.weather.gc.ca') && url.includes('alert_type=watch')) {
          return new Response('watch timeout', { status: 504 });
        }
        if (url.includes('api.met.no/weatherapi/metalerts')) {
          return new Response(
            JSON.stringify({
              features: [
                {
                  geometry: norwayPoly,
                  properties: {
                    id: '2.49.0.1.578',
                    eventAwarenessName: 'gale warning',
                    area: 'Oslofjorden',
                    description: 'Strong southwest gale.',
                    consequences: 'High waves expected.',
                    instruction: 'Secure loose items.',
                    severity: 'Severe',
                    awareness_level: '3; orange; Severe',
                    eventEndingTime: '2026-05-11T00:00:00Z',
                  },
                },
                {
                  geometry: null,
                  properties: { id: 'no-geom', event: 'Rain' },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('opendata-download-warnings.smhi.se')) {
          return new Response(
            JSON.stringify([
              {
                id: 42,
                event: { en: 'heavy snow', sv: 'Snöfall' },
                warningAreas: [
                  {
                    id: 7,
                    approximateStart: '2026-05-10T17:00:00Z',
                    approximateEnd: '2026-05-10T23:00:00Z',
                    areaName: { en: 'Stockholm County' },
                    warningLevel: { code: 'ORANGE' },
                    eventDescription: { en: 'Heavy snow accumulation' },
                    descriptions: [
                      {
                        title: { en: 'What happens?' },
                        text: { en: '15-20 cm of wet snow.' },
                      },
                      {
                        title: { en: 'What should I think about?' },
                        text: { en: 'Allow extra travel time.' },
                      },
                    ],
                    area: { geometry: swedenPoly },
                  },
                  // Hydrological MESSAGE -> skipped
                  {
                    id: 8,
                    warningLevel: { code: 'MESSAGE' },
                    area: { geometry: swedenPoly },
                  },
                  // Expired area -> skipped
                  {
                    id: 9,
                    approximateEnd: '2026-05-10T16:00:00Z',
                    warningLevel: { code: 'YELLOW' },
                    area: { geometry: swedenPoly },
                  },
                ],
              },
            ]),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const eccc = await fetchActiveEcccAlerts();
    expect(eccc).toHaveLength(1);
    expect(eccc[0]).toMatchObject({
      id: 'eccc-ca-1',
      event: 'Tornado Warning',
      severity: 'Extreme',
      urgency: 'Immediate',
      areaDesc: 'Toronto, ON',
    });

    const metNo = await fetchActiveMetNorwayAlerts();
    expect(metNo).toHaveLength(1);
    expect(metNo[0]).toMatchObject({
      id: 'metno-2.49.0.1.578',
      event: 'Gale Warning',
      severity: 'Severe',
      instruction: 'Secure loose items.',
    });
    expect(metNo[0].description).toContain('Strong southwest gale.');
    expect(metNo[0].description).toContain('High waves expected.');

    const smhi = await fetchActiveSmhiAlerts();
    expect(smhi).toHaveLength(1);
    expect(smhi[0]).toMatchObject({
      id: 'smhi-42-7',
      event: 'Heavy Snow',
      severity: 'Severe',
      areaDesc: 'Stockholm County',
      instruction: 'Allow extra travel time.',
    });
    expect(smhi[0].description).toContain('15-20 cm of wet snow.');

    // fetchAllActiveAlerts combines ECCC + MET Norway + SMHI even while NWS returns 503
    const combined = await fetchAllActiveAlerts();
    expect(combined.alerts).toHaveLength(3);
    expect(combined.geojson.features).toHaveLength(3);
    expect(combined.alerts.map((a) => a.id)).toEqual([
      'eccc-ca-1',
      'metno-2.49.0.1.578',
      'smhi-42-7',
    ]);
  });

  it('fetches SPC Day 1 Outlook and normalizes Local Storm Report symbols/colors', async () => {
    const poly = makeBoxPolygon(-99, 34, -95, 37);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.includes('SPC_wx_outlks')) {
          return new Response(
            JSON.stringify({
              type: 'FeatureCollection',
              features: [
                { type: 'Feature', geometry: poly, properties: { LABEL: 'MDT' } },
                { type: 'Feature', geometry: null, properties: { LABEL: 'BAD' } },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('lsr.geojson')) {
          return new Response(
            JSON.stringify({
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-97.5, 35.2] },
                  properties: { typetext: 'TORNADO' },
                },
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-97.4, 35.2] },
                  properties: { typetext: 'HAIL' },
                },
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-97.3, 35.2] },
                  properties: { typetext: 'TSTM WND GST' },
                },
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-97.2, 35.2] },
                  properties: { typetext: 'HEAVY SNOW' },
                },
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-97.1, 35.2] },
                  properties: { typetext: 'FLASH FLOOD' },
                },
                {
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: [-97.0, 35.2] },
                  properties: { type: 'OTHER' },
                },
                {
                  type: 'Feature',
                  geometry: null,
                  properties: { typetext: 'TORNADO' },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response('err', { status: 500 });
      }),
    );

    const spc = await fetchSpcDay1Outlook();
    expect(spc.features).toHaveLength(1);

    const lsr = await fetchLocalStormReports();
    expect(lsr.features).toHaveLength(6);
    expect(
      lsr.features.map((f) => [
        (f.properties as Record<string, unknown>)['_symbol'],
        (f.properties as Record<string, unknown>)['_color'],
      ]),
    ).toEqual([
      ['T', '#ff1e56'],
      ['H', '#22c55e'],
      ['W', '#f59e0b'],
      ['S', '#93c5fd'],
      ['F', '#10b981'],
      ['W', '#38bdf8'],
    ]);

    // Malformed payloads throw
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ type: 'Wrong' }), { status: 200 }),
      ),
    );
    await expect(fetchSpcDay1Outlook()).rejects.toThrow('Malformed SPC Outlook GeoJSON');
    await expect(fetchLocalStormReports()).rejects.toThrow('Malformed LSR GeoJSON');
  });

  it('matches point-in-polygon with exterior rings, interior holes, MultiPolygon, and GeometryCollection', () => {
    const donutPolygon: GeoJSON.Polygon = {
      type: 'Polygon',
      coordinates: [
        // Outer square [-98..-96, 34..36]
        [
          [-98, 34],
          [-96, 34],
          [-96, 36],
          [-98, 36],
          [-98, 34],
        ],
        // Interior hole [-97.4..-96.6, 34.6..35.4]
        [
          [-97.4, 34.6],
          [-96.6, 34.6],
          [-96.6, 35.4],
          [-97.4, 35.4],
          [-97.4, 34.6],
        ],
      ],
    };
    const multiPoly: GeoJSON.MultiPolygon = {
      type: 'MultiPolygon',
      coordinates: [
        makeBoxPolygon(-100, 35, -99, 36).coordinates,
        makeBoxPolygon(-95, 35, -94, 36).coordinates,
      ],
    };
    const collection: GeoJSON.GeometryCollection = {
      type: 'GeometryCollection',
      geometries: [makeBoxPolygon(-93, 35, -92, 36)],
    };
    const pointAlert = makeAlert({
      id: 'pt',
      geometry: { type: 'Point', coordinates: [-97, 35] },
    });

    const alerts = [
      makeAlert({ id: 'donut', geometry: donutPolygon }),
      makeAlert({ id: 'multi', geometry: multiPoly }),
      makeAlert({ id: 'coll', geometry: collection }),
      pointAlert,
    ];

    // Inside donut outer ring, outside hole -> matches donut
    expect(findAlertsAtPoint(34.2, -97.8, alerts).map((a) => a.id)).toEqual(['donut']);
    // Inside donut hole -> excluded!
    expect(findAlertsAtPoint(35.0, -97.0, alerts)).toEqual([]);
    // Inside second island of MultiPolygon -> matches multi
    expect(findAlertsAtPoint(35.5, -94.5, alerts).map((a) => a.id)).toEqual(['multi']);
    // Inside GeometryCollection -> matches coll
    expect(findAlertsAtPoint(35.5, -92.5, alerts).map((a) => a.id)).toEqual(['coll']);
    // Non-finite inputs return []
    expect(findAlertsAtPoint(Number.NaN, -97.0, alerts)).toEqual([]);
  });

  it('verifies openMeteoCooldown interacts cleanly with watchdog throttle recording', () => {
    const t0 = Date.now();
    recordOpenMeteoThrottle('forecast', 429, '20', t0);
    expect(isOpenMeteoCoolingDown('forecast', t0 + 10_000)).toBe(true);
    expect(isOpenMeteoCoolingDown('forecast', t0 + 25_000)).toBe(false);
  });

  it('detects custom preset when quietBypassExtreme changes and triggers freezeAlert on wind-chill <= 0°C', async () => {
    const essential = ALERT_PRESETS.find((p) => p.id === 'essential');
    expect(essential).toBeDefined();
    expect(
      detectAlertPreset({
        ...DEFAULT_WATCHDOG_RULES,
        ...essential!.patch,
        quietBypassExtreme: false,
      }),
    ).toBe('custom');

    clearOpenMeteoCooldowns();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            current: {
              temperature_2m: 2.5,
              apparent_temperature: -2.0,
              wind_gusts_10m: 35,
            },
            minutely_15: { time: [], precipitation: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const statuses = await evaluateAllWatchedPlaces({
      places: [
        {
          id: 'windchill-city',
          name: 'Chicago',
          lat: 41.88,
          lon: -87.63,
          isCurrentLocation: false,
        },
      ],
      rules: {
        ...DEFAULT_WATCHDOG_RULES,
        enabled: true,
        freezeAlert: true,
        severeWarnings: false,
        rainOnset: false,
        lightningProximity: false,
        highWindThresholdKmh: 0,
      },
      alertsList: [],
      frames: [],
      mapZoom: 7,
      winterPrecip: false,
      lightningBucket: 0,
      units: 'imperial',
    });
    expect(statuses[0]?.activeAlerts.some((a) => a.id === 'freeze:windchill-city')).toBe(true);
    expect(
      statuses[0]?.activeAlerts.find((a) => a.id === 'freeze:windchill-city')?.title,
    ).toContain('Feels Freezing');
  });
});
