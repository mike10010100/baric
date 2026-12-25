import { findAlertsAtPoint } from './alerts';
import { getCachedGlmFlashes } from './lightning';
import { computePrecipEta, type PrecipEtaSummary } from './precipEta';
import { BARIC_API_BASE, reportClientError } from './telemetry';
import type {
  AlertPresetId,
  AlertWatchdogRules,
  Minutely15Point,
  PointWeather,
  PrecipMinIntensity,
  SavedLocation,
  TimelineFrame,
  UnitsSystem,
  WarningTier,
  WatchdogAlertCategory,
  WatchdogAlertItem,
  WatchdogLogEntry,
  WeatherAlertFeature,
} from '../types/radar';

const RULES_KEY = 'baric:alert-rules';
const LOG_KEY = 'baric:alert-log';
const COOLDOWNS_KEY = 'baric:alert-cooldowns';
const SW_WATCHDOG_CACHE = 'baric-watchdog-v1';
const SW_WATCHDOG_CONFIG_URL = '/__baric_watchdog_config.json';

const FORECAST_TTL_MS = 5 * 60 * 1000; // Polite 5-min refresh per watched place
const MAX_WATCHED_WEATHER_PLACES = 4;
const MAX_LOG_ENTRIES = 20;

export const DEFAULT_WATCHDOG_RULES: AlertWatchdogRules = {
  enabled: true,
  browserNotifications: false,
  backgroundPush: false,
  rainOnset: true,
  precipMinIntensity: 'any',
  severeWarnings: true,
  warningTier: 'warnings',
  lightningProximity: true,
  lightningRadiusKm: 24,
  highWindThresholdKmh: 64, // ~40 mph
  freezeAlert: false,
  quietHoursEnabled: true,
  quietStartHour: 22,
  quietEndHour: 7,
  quietBypassExtreme: true,
  mutedPlaceIds: [],
};

export interface AlertPresetConfig {
  id: Exclude<AlertPresetId, 'custom'>;
  label: string;
  description: string;
  patch: Pick<
    AlertWatchdogRules,
    | 'enabled'
    | 'rainOnset'
    | 'precipMinIntensity'
    | 'severeWarnings'
    | 'warningTier'
    | 'lightningProximity'
    | 'lightningRadiusKm'
    | 'highWindThresholdKmh'
    | 'freezeAlert'
    | 'quietHoursEnabled'
    | 'quietBypassExtreme'
  >;
}

export const ALERT_PRESETS: AlertPresetConfig[] = [
  {
    id: 'essential',
    label: 'Essential',
    description: 'Rain/snow onset, official warnings, lightning within 15 mi & quiet nights',
    patch: {
      enabled: true,
      rainOnset: true,
      precipMinIntensity: 'any',
      severeWarnings: true,
      warningTier: 'warnings',
      lightningProximity: true,
      lightningRadiusKm: 24,
      highWindThresholdKmh: 64,
      freezeAlert: false,
      quietHoursEnabled: true,
      quietBypassExtreme: true,
    },
  },
  {
    id: 'chaser',
    label: 'Storm Chaser',
    description: 'All watches, warnings & advisories, 25 mi lightning, 30 mph gusts, freeze, 24/7',
    patch: {
      enabled: true,
      rainOnset: true,
      precipMinIntensity: 'any',
      severeWarnings: true,
      warningTier: 'all',
      lightningProximity: true,
      lightningRadiusKm: 40,
      highWindThresholdKmh: 48,
      freezeAlert: true,
      quietHoursEnabled: false,
      quietBypassExtreme: true,
    },
  },
  {
    id: 'severe',
    label: 'Severe Only',
    description: 'Life-threatening emergencies & 50 mph gusts only — zero noise',
    patch: {
      enabled: true,
      rainOnset: false,
      precipMinIntensity: 'heavy',
      severeWarnings: true,
      warningTier: 'extreme',
      lightningProximity: false,
      lightningRadiusKm: 16,
      highWindThresholdKmh: 80,
      freezeAlert: false,
      quietHoursEnabled: true,
      quietBypassExtreme: true,
    },
  },
];

export function detectAlertPreset(rules: AlertWatchdogRules): AlertPresetId {
  for (const preset of ALERT_PRESETS) {
    const p = preset.patch;
    if (
      rules.enabled === p.enabled &&
      rules.rainOnset === p.rainOnset &&
      rules.precipMinIntensity === p.precipMinIntensity &&
      rules.severeWarnings === p.severeWarnings &&
      rules.warningTier === p.warningTier &&
      rules.lightningProximity === p.lightningProximity &&
      rules.lightningRadiusKm === p.lightningRadiusKm &&
      rules.highWindThresholdKmh === p.highWindThresholdKmh &&
      rules.freezeAlert === p.freezeAlert &&
      rules.quietHoursEnabled === p.quietHoursEnabled
    ) {
      return preset.id;
    }
  }
  return 'custom';
}

export interface WatchedPlaceInput {
  id: string;
  name: string;
  lat: number;
  lon: number;
  isCurrentLocation: boolean;
}

export interface WatchedPlaceStatus {
  id: string;
  name: string;
  lat: number;
  lon: number;
  isCurrentLocation: boolean;
  isMuted: boolean;
  precipEta: PrecipEtaSummary | null;
  officialAlerts: WeatherAlertFeature[];
  nearestLightningKm: number | null;
  tempC: number | null;
  apparentTempC: number | null;
  gustKmh: number | null;
  activeAlerts: WatchdogAlertItem[];
  updatedAtMs: number;
}

interface LightweightPlaceWeather {
  lat: number;
  lon: number;
  temperatureC: number;
  apparentTempC: number;
  windGustKmh: number;
  precipMm: number;
  weatherCode: number;
  isDay: boolean;
  steeringWindKmh?: number;
  steeringWindFromDeg?: number;
  minutely15: Minutely15Point[];
  fetchedAtMs: number;
}

// In-memory 5-minute cache for lightweight Open-Meteo 15-min snapshots
const forecastCache = new Map<string, LightweightPlaceWeather>();
const forecastInflight = new Map<string, Promise<LightweightPlaceWeather | null>>();

function coordKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

function clampHour(val: unknown, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(23, Math.floor(n)));
}

export function loadWatchdogRules(): AlertWatchdogRules {
  try {
    const raw = localStorage.getItem(RULES_KEY);
    if (!raw) return { ...DEFAULT_WATCHDOG_RULES };
    const p = JSON.parse(raw) as Partial<AlertWatchdogRules>;
    const rad =
      p.lightningRadiusKm === 16 || p.lightningRadiusKm === 24 || p.lightningRadiusKm === 40
        ? p.lightningRadiusKm
        : DEFAULT_WATCHDOG_RULES.lightningRadiusKm;
    const wind =
      p.highWindThresholdKmh === null ||
      p.highWindThresholdKmh === 48 ||
      p.highWindThresholdKmh === 64 ||
      p.highWindThresholdKmh === 80
        ? p.highWindThresholdKmh
        : DEFAULT_WATCHDOG_RULES.highWindThresholdKmh;
    const warningTier: WarningTier =
      p.warningTier === 'all' || p.warningTier === 'warnings' || p.warningTier === 'extreme'
        ? p.warningTier
        : DEFAULT_WATCHDOG_RULES.warningTier;
    const precipMinIntensity: PrecipMinIntensity =
      p.precipMinIntensity === 'any' || p.precipMinIntensity === 'heavy'
        ? p.precipMinIntensity
        : DEFAULT_WATCHDOG_RULES.precipMinIntensity;
    const mutedPlaceIds = Array.isArray(p.mutedPlaceIds)
      ? p.mutedPlaceIds.filter((x): x is string => typeof x === 'string').slice(0, 20)
      : [];

    return {
      enabled: typeof p.enabled === 'boolean' ? p.enabled : DEFAULT_WATCHDOG_RULES.enabled,
      browserNotifications:
        typeof p.browserNotifications === 'boolean'
          ? p.browserNotifications
          : DEFAULT_WATCHDOG_RULES.browserNotifications,
      backgroundPush:
        typeof p.backgroundPush === 'boolean'
          ? p.backgroundPush
          : DEFAULT_WATCHDOG_RULES.backgroundPush,
      rainOnset: typeof p.rainOnset === 'boolean' ? p.rainOnset : DEFAULT_WATCHDOG_RULES.rainOnset,
      precipMinIntensity,
      severeWarnings:
        typeof p.severeWarnings === 'boolean'
          ? p.severeWarnings
          : DEFAULT_WATCHDOG_RULES.severeWarnings,
      warningTier,
      lightningProximity:
        typeof p.lightningProximity === 'boolean'
          ? p.lightningProximity
          : DEFAULT_WATCHDOG_RULES.lightningProximity,
      lightningRadiusKm: rad,
      highWindThresholdKmh: wind,
      freezeAlert:
        typeof p.freezeAlert === 'boolean' ? p.freezeAlert : DEFAULT_WATCHDOG_RULES.freezeAlert,
      quietHoursEnabled:
        typeof p.quietHoursEnabled === 'boolean'
          ? p.quietHoursEnabled
          : DEFAULT_WATCHDOG_RULES.quietHoursEnabled,
      quietStartHour: clampHour(p.quietStartHour, DEFAULT_WATCHDOG_RULES.quietStartHour),
      quietEndHour: clampHour(p.quietEndHour, DEFAULT_WATCHDOG_RULES.quietEndHour),
      quietBypassExtreme:
        typeof p.quietBypassExtreme === 'boolean'
          ? p.quietBypassExtreme
          : DEFAULT_WATCHDOG_RULES.quietBypassExtreme,
      mutedPlaceIds,
    };
  } catch {
    return { ...DEFAULT_WATCHDOG_RULES };
  }
}

export function persistWatchdogRules(rules: AlertWatchdogRules): void {
  try {
    localStorage.setItem(RULES_KEY, JSON.stringify(rules));
  } catch {
    // Ignore restricted storage
  }
}

export function loadWatchdogLog(): WatchdogLogEntry[] {
  try {
    const raw = localStorage.getItem(LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_LOG_ENTRIES) as WatchdogLogEntry[];
  } catch {
    return [];
  }
}

export function persistWatchdogLog(entries: WatchdogLogEntry[]): void {
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify(entries.slice(0, MAX_LOG_ENTRIES)));
  } catch {
    // Ignore storage failures
  }
}

function loadCooldowns(): Record<string, number> {
  try {
    const raw = localStorage.getItem(COOLDOWNS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    const now = Date.now();
    const pruned: Record<string, number> = {};
    for (const [k, exp] of Object.entries(parsed)) {
      if (typeof exp === 'number' && exp > now) pruned[k] = exp;
    }
    return pruned;
  } catch {
    return {};
  }
}

function saveCooldowns(map: Record<string, number>): void {
  try {
    localStorage.setItem(COOLDOWNS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage failures
  }
}

export type NotificationSupportState =
  | 'unsupported'
  | 'default'
  | 'granted'
  | 'denied';

export function getNotificationSupportState(): NotificationSupportState {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

export async function requestBrowserNotificationPermission(): Promise<NotificationSupportState> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  try {
    const res = await Notification.requestPermission();
    return res;
  } catch {
    return Notification.permission;
  }
}

export function isInQuietHours(
  startHour = 22,
  endHour = 7,
  now = new Date(),
): boolean {
  if (startHour === endHour) return false;
  const hr = now.getHours();
  if (startHour < endHour) return hr >= startHour && hr < endHour;
  return hr >= startHour || hr < endHour;
}

export function formatHourLabel(hour24: number): string {
  const h = ((Math.floor(hour24) % 24) + 24) % 24;
  if (h === 0) return '12 AM';
  if (h === 12) return '12 PM';
  return h < 12 ? `${h} AM` : `${h - 12} PM`;
}

// =========================================================================
// Closed-App Encrypted Web Push (Cloudflare Worker `baric-api`)
// =========================================================================

export interface BackgroundPushCapability {
  supported: boolean;
  isIosNeedsHomescreen: boolean;
}

export function getBackgroundPushCapability(): BackgroundPushCapability {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { supported: false, isIosNeedsHomescreen: false };
  }
  const ua = navigator.userAgent || '';
  const isIos =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;

  if (isIos && !standalone) {
    return { supported: false, isIosNeedsHomescreen: true };
  }

  const supported =
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;
  return { supported, isIosNeedsHomescreen: false };
}

function base64UrlToUint8Array(b64url: string): Uint8Array<ArrayBuffer> {
  const clean = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (clean.length % 4)) % 4);
  const raw = atob(clean + pad);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function uint8Equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function fetchVapidPublicKey(): Promise<string> {
  const res = await fetch(`${BARIC_API_BASE}/v1/push/vapid-public-key`);
  if (!res.ok) {
    throw new Error(`Push service unavailable (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { publicKey?: string };
  if (!data.publicKey || data.publicKey.length < 40) {
    throw new Error('Invalid VAPID public key from server');
  }
  return data.publicKey;
}

async function ensureActivePushSubscription(forceSubscribe: boolean): Promise<PushSubscription | null> {
  const cap = getBackgroundPushCapability();
  if (!cap.supported) return null;
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!forceSubscribe) return sub;

  const vapidKeyB64 = await fetchVapidPublicKey();
  const appServerKey = base64UrlToUint8Array(vapidKeyB64);

  // If server VAPID key rotated (e.g. failover migration), cleanly re-subscribe
  if (sub && sub.options?.applicationServerKey) {
    const existingKey = new Uint8Array(sub.options.applicationServerKey);
    if (!uint8Equal(existingKey, appServerKey)) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appServerKey,
    });
  }
  return sub;
}

function buildRemoteSyncPayload(
  sub: PushSubscription,
  places: WatchedPlaceInput[],
  rules: AlertWatchdogRules,
  units: UnitsSystem,
) {
  const mutedSet = new Set(rules.mutedPlaceIds);
  return {
    subscription: sub.toJSON(),
    places: places.slice(0, 6).map((p) => ({
      id: p.id,
      name: p.name,
      lat: Number(p.lat.toFixed(3)),
      lon: Number(p.lon.toFixed(3)),
      muted: mutedSet.has(p.id),
    })),
    rules: {
      enabled: rules.enabled,
      rainOnset: rules.rainOnset,
      precipMinIntensity: rules.precipMinIntensity,
      severeWarnings: rules.severeWarnings,
      warningTier: rules.warningTier,
      highWindThresholdKmh: rules.highWindThresholdKmh,
      freezeAlert: rules.freezeAlert,
      quietHoursEnabled: rules.quietHoursEnabled,
      quietStartHour: rules.quietStartHour,
      quietEndHour: rules.quietEndHour,
      quietBypassExtreme: rules.quietBypassExtreme,
    },
    tzOffsetMin: new Date().getTimezoneOffset(),
    units,
  };
}

export async function subscribeBackgroundPush(
  places: WatchedPlaceInput[],
  rules: AlertWatchdogRules,
  units: UnitsSystem,
): Promise<{ ok: boolean; error?: string }> {
  const cap = getBackgroundPushCapability();
  if (cap.isIosNeedsHomescreen) {
    return {
      ok: false,
      error: 'Add Baric to your iOS Home Screen first (Share → Add to Home Screen) to enable closed-app push.',
    };
  }
  if (!cap.supported) {
    return { ok: false, error: 'This browser does not support Web Push.' };
  }

  const perm = await requestBrowserNotificationPermission();
  if (perm !== 'granted') {
    return { ok: false, error: 'Notification permission was not granted.' };
  }

  try {
    const sub = await ensureActivePushSubscription(true);
    if (!sub) {
      return { ok: false, error: 'Could not register browser push subscription.' };
    }

    const res = await fetch(`${BARIC_API_BASE}/v1/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildRemoteSyncPayload(sub, places, rules, units)),
    });
    if (!res.ok) {
      const msg = `Subscribe failed (HTTP ${res.status})`;
      reportClientError('push_error', msg, 'baric-api');
      return { ok: false, error: msg };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to enable background push';
    reportClientError('push_error', msg, 'baric-api');
    return { ok: false, error: msg };
  }
}

export async function syncBackgroundPushIfActive(
  places: WatchedPlaceInput[],
  rules: AlertWatchdogRules,
  units: UnitsSystem,
): Promise<void> {
  if (!rules.backgroundPush) return;
  if (getNotificationSupportState() !== 'granted') return;
  try {
    const sub = await ensureActivePushSubscription(false);
    if (!sub) return;
    await fetch(`${BARIC_API_BASE}/v1/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildRemoteSyncPayload(sub, places, rules, units)),
    });
  } catch {
    // Graceful silent retry on next rule/place change
  }
}

export async function unsubscribeBackgroundPush(): Promise<void> {
  try {
    const sub = await ensureActivePushSubscription(false);
    if (!sub) return;
    await fetch(`${BARIC_API_BASE}/v1/push/unsubscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  } catch {
    // Graceful no-op
  }
}

export async function sendRealBackgroundPushTest(
  placeName: string,
  lat: number,
  lon: number,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const sub = await ensureActivePushSubscription(true);
    if (!sub) return { ok: false, error: 'No active push subscription.' };
    const res = await fetch(`${BARIC_API_BASE}/v1/push/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: sub.toJSON(),
        placeName,
        lat,
        lon,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.detail || data.error || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Push test failed' };
  }
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function fmtSpeed(kmh: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round(kmh * 0.621371)} mph`
    : `${Math.round(kmh)} km/h`;
}

function fmtTemp(c: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round((c * 9) / 5 + 32)}°F`
    : `${Math.round(c)}°C`;
}

function fmtDist(km: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.max(1, Math.round(km * 0.621371))} mi`
    : `${Math.max(1, Math.round(km))} km`;
}

/**
 * Fetches a compact (~2 KB) 15-minute Open-Meteo precipitation + current snapshot
 * for a watched location with a polite 5-minute TTL cache.
 */
async function fetchLightweightWeather(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<LightweightPlaceWeather | null> {
  const key = coordKey(lat, lon);
  const cached = forecastCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < FORECAST_TTL_MS) {
    return cached;
  }
  const existing = forecastInflight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<LightweightPlaceWeather | null> => {
    try {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
        `&current=temperature_2m,apparent_temperature,is_day,precipitation,weather_code,wind_gusts_10m` +
        `&hourly=wind_speed_700hPa,wind_direction_700hPa&forecast_hours=6` +
        `&minutely_15=precipitation,rain,snowfall,weather_code&forecast_minutely_15=24&timezone=auto`;
      const res = await fetch(url, { signal });
      if (!res.ok) {
        if (res.status >= 500 || res.status === 429) {
          reportClientError('upstream_error', `Open-Meteo HTTP ${res.status}`, 'open-meteo');
        }
        return cached ?? null;
      }
      const om = await res.json();
      if (!om?.current) return cached ?? null;

      const m15Times: string[] = om.minutely_15?.time ?? [];
      const m15Precip: number[] = om.minutely_15?.precipitation ?? [];
      const m15Rain: number[] = om.minutely_15?.rain ?? [];
      const m15Snow: number[] = om.minutely_15?.snowfall ?? [];
      const m15Code: number[] = om.minutely_15?.weather_code ?? [];

      const minutely15: Minutely15Point[] = m15Times.slice(0, 24).map((time, i) => ({
        time,
        precipMm: m15Precip[i] ?? 0,
        rainMm: m15Rain[i] ?? 0,
        snowCm: m15Snow[i] ?? 0,
        weatherCode: m15Code[i] ?? 0,
      }));

      const steerSpd = om.hourly?.wind_speed_700hPa?.[0];
      const steerDir = om.hourly?.wind_direction_700hPa?.[0];

      const snapshot: LightweightPlaceWeather = {
        lat,
        lon,
        temperatureC: om.current.temperature_2m ?? 0,
        apparentTempC: om.current.apparent_temperature ?? om.current.temperature_2m ?? 0,
        windGustKmh: om.current.wind_gusts_10m ?? 0,
        precipMm: om.current.precipitation ?? 0,
        weatherCode: om.current.weather_code ?? 0,
        isDay: Boolean(om.current.is_day),
        steeringWindKmh:
          typeof steerSpd === 'number' && Number.isFinite(steerSpd) ? steerSpd : undefined,
        steeringWindFromDeg:
          typeof steerDir === 'number' && Number.isFinite(steerDir) ? steerDir : undefined,
        minutely15,
        fetchedAtMs: Date.now(),
      };
      forecastCache.set(key, snapshot);
      return snapshot;
    } catch {
      return cached ?? null;
    } finally {
      forecastInflight.delete(key);
    }
  })();

  forecastInflight.set(key, task);
  return task;
}

/**
 * Builds the deduplicated list of watched locations: Current Location first (if detected),
 * followed by all Saved Locations (deduping if Current Location is already pinned).
 */
export function buildWatchedPlaces(
  userLocation: { lat: number; lon: number } | null,
  savedLocations: SavedLocation[],
): WatchedPlaceInput[] {
  const out: WatchedPlaceInput[] = [];
  if (userLocation) {
    const matchedSaved = savedLocations.find(
      (s) =>
        Math.abs(s.lat - userLocation.lat) < 0.045 &&
        Math.abs(s.lon - userLocation.lon) < 0.045,
    );
    out.push({
      id: matchedSaved ? matchedSaved.id : 'current-location',
      name: matchedSaved ? matchedSaved.name : 'Current Location',
      lat: userLocation.lat,
      lon: userLocation.lon,
      isCurrentLocation: true,
    });
  }
  for (const s of savedLocations) {
    if (out.some((o) => o.id === s.id)) continue;
    out.push({
      id: s.id,
      name: s.name,
      lat: s.lat,
      lon: s.lon,
      isCurrentLocation: false,
    });
  }
  return out;
}

function classifyOfficialCategory(alert: WeatherAlertFeature): WatchdogAlertCategory {
  const ev = alert.event.toLowerCase();
  if (
    alert.severity === 'Extreme' ||
    ev.includes('tornado warning') ||
    ev.includes('flash flood emergency') ||
    ev.includes('hurricane warning') ||
    ev.includes('tsunami warning')
  ) {
    return 'extreme';
  }
  if (
    alert.severity === 'Severe' ||
    ev.includes('warning') ||
    ev.includes('blizzard') ||
    ev.includes('ice storm')
  ) {
    return 'severe';
  }
  return 'advisory';
}

function matchesWarningTier(
  cat: WatchdogAlertCategory,
  tier: WarningTier,
): boolean {
  if (tier === 'extreme') return cat === 'extreme';
  if (tier === 'warnings') return cat === 'extreme' || cat === 'severe';
  return true;
}

const CATEGORY_RANK: Record<WatchdogAlertCategory, number> = {
  extreme: 0,
  severe: 1,
  lightning: 2,
  precip: 3,
  advisory: 4,
};

/**
 * Evaluates all watched locations against live official alerts, cached radar + 15-min HRRR
 * Dark Sky precipitation onset/ending, GOES GLM lightning proximity, wind gusts, and freezing temps.
 */
export async function evaluateAllWatchedPlaces(opts: {
  places: WatchedPlaceInput[];
  rules: AlertWatchdogRules;
  alertsList: WeatherAlertFeature[];
  frames: TimelineFrame[];
  mapZoom: number;
  winterPrecip: boolean;
  lightningBucket: number;
  units: UnitsSystem;
  signal?: AbortSignal;
}): Promise<WatchedPlaceStatus[]> {
  const {
    places,
    rules,
    alertsList,
    frames,
    mapZoom,
    winterPrecip,
    lightningBucket,
    units,
    signal,
  } = opts;
  if (places.length === 0) return [];

  const flashes = getCachedGlmFlashes(lightningBucket);
  const nowMs = Date.now();
  const mutedSet = new Set(rules.mutedPlaceIds);

  // Fetch compact Open-Meteo 15m snapshots politely for up to the first 4 watched locations
  const weatherSnapshots = await Promise.all(
    places.map((p, idx) =>
      idx < MAX_WATCHED_WEATHER_PLACES
        ? fetchLightweightWeather(p.lat, p.lon, signal)
        : Promise.resolve(forecastCache.get(coordKey(p.lat, p.lon)) ?? null),
    ),
  );

  const results: WatchedPlaceStatus[] = [];

  for (let i = 0; i < places.length; i++) {
    const place = places[i];
    const wx = weatherSnapshots[i];
    const isMuted = mutedSet.has(place.id);
    const officialAlerts = findAlertsAtPoint(place.lat, place.lon, alertsList);

    // Compute nearest live GLM lightning flash
    let nearestLightningKm: number | null = null;
    if (flashes.length > 0) {
      let minDist = Infinity;
      for (const f of flashes) {
        if (Math.abs(f.lat - place.lat) > 0.7 || Math.abs(f.lon - place.lon) > 1.0) continue;
        const d = haversineKm(place.lat, place.lon, f.lat, f.lon);
        if (d < minDist) minDist = d;
      }
      if (minDist < 120) nearestLightningKm = minDist;
    }

    // Synthesize Dark Sky 15-min + radar precipitation countdown
    let precipEta: PrecipEtaSummary | null = null;
    if (wx) {
      const pointWx: PointWeather = {
        lat: place.lat,
        lon: place.lon,
        placeName: place.name,
        temperatureC: wx.temperatureC,
        apparentTempC: wx.apparentTempC,
        humidityPct: 0,
        windSpeedKmh: 0,
        windDirectionDeg: 0,
        windGustKmh: wx.windGustKmh,
        precipMm: wx.precipMm,
        weatherCode: wx.weatherCode,
        isDay: wx.isDay,
        steeringWindKmh: wx.steeringWindKmh,
        steeringWindFromDeg: wx.steeringWindFromDeg,
        minutely15: wx.minutely15,
        hourly: [],
      };
      precipEta = computePrecipEta(pointWx, frames, mapZoom, winterPrecip);
    }

    const activeAlerts: WatchdogAlertItem[] = [];

    if (rules.enabled && !isMuted) {
      // 1. Official NWS / ECCC / MET Norway Warnings (filtered by warningTier)
      if (rules.severeWarnings && officialAlerts.length > 0) {
        for (const alert of officialAlerts.slice(0, 4)) {
          const cat = classifyOfficialCategory(alert);
          if (!matchesWarningTier(cat, rules.warningTier)) continue;
          activeAlerts.push({
            id: `official:${place.id}:${alert.id}`,
            dedupeKey: `official:${alert.id}`,
            placeId: place.id,
            placeName: place.name,
            lat: place.lat,
            lon: place.lon,
            category: cat,
            title: `${alert.event} · ${place.name}`,
            body: alert.headline || `${alert.senderName} alert active for ${place.name}`,
            timestampMs: nowMs,
            officialAlert: alert,
          });
        }
      }

      // 2. Live GOES GLM Lightning Proximity
      if (
        rules.lightningProximity &&
        nearestLightningKm !== null &&
        nearestLightningKm <= rules.lightningRadiusKm
      ) {
        activeAlerts.push({
          id: `lightning:${place.id}`,
          dedupeKey: `lightning:${place.id}`,
          placeId: place.id,
          placeName: place.name,
          lat: place.lat,
          lon: place.lon,
          category: 'lightning',
          title: `Lightning ${fmtDist(nearestLightningKm, units)} from ${place.name}`,
          body: `GOES GLM flash detected within your ${fmtDist(rules.lightningRadiusKm, units)} safety radius.`,
          timestampMs: nowMs,
        });
      }

      // 3. Dark Sky Precipitation Starting Soon / Ending Soon (respecting precipMinIntensity)
      if (rules.rainOnset && precipEta && precipEta.status !== 'dry') {
        const minBar = rules.precipMinIntensity === 'heavy' ? 0.55 : 0.01;
        const soonIncoming =
          precipEta.status === 'incoming' &&
          precipEta.bars.some((b) => b.offsetMin > 0 && b.offsetMin <= 60 && b.level01 >= minBar);
        const activePrecip =
          precipEta.status === 'active' &&
          (rules.precipMinIntensity === 'any' ||
            precipEta.bars.some((b) => b.offsetMin <= 30 && b.level01 >= minBar));
        if (soonIncoming || activePrecip) {
          activeAlerts.push({
            id: `precip:${place.id}:${precipEta.status}:${precipEta.precipType}`,
            dedupeKey: `precip:${place.id}:${precipEta.status}:${precipEta.precipType}`,
            placeId: place.id,
            placeName: place.name,
            lat: place.lat,
            lon: place.lon,
            category: 'precip',
            title: `${precipEta.headline} · ${place.name}`,
            body: precipEta.subline,
            timestampMs: nowMs,
          });
        }
      }

      // 4. High Wind Gust Threshold
      if (
        rules.highWindThresholdKmh !== null &&
        wx &&
        wx.windGustKmh >= rules.highWindThresholdKmh
      ) {
        activeAlerts.push({
          id: `wind:${place.id}`,
          dedupeKey: `wind:${place.id}:${rules.highWindThresholdKmh}`,
          placeId: place.id,
          placeName: place.name,
          lat: place.lat,
          lon: place.lon,
          category: 'advisory',
          title: `Gusts ${fmtSpeed(wx.windGustKmh, units)} · ${place.name}`,
          body: `Wind gusts exceed your ${fmtSpeed(rules.highWindThresholdKmh, units)} threshold.`,
          timestampMs: nowMs,
        });
      }

      // 5. Freezing Temperature Alert
      if (rules.freezeAlert && wx && (wx.temperatureC <= 0 || wx.apparentTempC <= 0)) {
        activeAlerts.push({
          id: `freeze:${place.id}`,
          dedupeKey: `freeze:${place.id}`,
          placeId: place.id,
          placeName: place.name,
          lat: place.lat,
          lon: place.lon,
          category: 'advisory',
          title: `Freezing (${fmtTemp(wx.temperatureC, units)}) · ${place.name}`,
          body: `Feels like ${fmtTemp(wx.apparentTempC, units)} — watch for slick roads & black ice.`,
          timestampMs: nowMs,
        });
      }
    }

    activeAlerts.sort((a, b) => CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category]);

    results.push({
      id: place.id,
      name: place.name,
      lat: place.lat,
      lon: place.lon,
      isCurrentLocation: place.isCurrentLocation,
      isMuted,
      precipEta,
      officialAlerts,
      nearestLightningKm,
      tempC: wx?.temperatureC ?? null,
      apparentTempC: wx?.apparentTempC ?? null,
      gustKmh: wx?.windGustKmh ?? null,
      activeAlerts,
      updatedAtMs: nowMs,
    });
  }

  return results;
}

/**
 * Picks the single highest-priority active alert across all unmuted watched places for the
 * floating Dark Sky status banner.
 */
export function pickHeadlineAlert(
  statuses: WatchedPlaceStatus[],
): { alert: WatchdogAlertItem; status: WatchedPlaceStatus } | null {
  let best: { alert: WatchdogAlertItem; status: WatchedPlaceStatus } | null = null;
  for (const st of statuses) {
    if (st.isMuted) continue;
    for (const alert of st.activeAlerts) {
      if (
        !best ||
        CATEGORY_RANK[alert.category] < CATEGORY_RANK[best.alert.category] ||
        (CATEGORY_RANK[alert.category] === CATEGORY_RANK[best.alert.category] &&
          st.isCurrentLocation &&
          !best.status.isCurrentLocation)
      ) {
        best = { alert, status: st };
      }
    }
  }
  return best;
}

async function showNativeNotification(
  title: string,
  body: string,
  tag: string,
  data?: { lat: number; lon: number; url: string },
): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, {
          body,
          tag,
          icon: './icons/icon-192.png',
          badge: './icons/icon-192.png',
          data,
        });
        return true;
      }
    }
  } catch {
    // Fallback to Window Notification below
  }

  try {
    const n = new Notification(title, {
      body,
      tag,
      icon: './icons/icon-192.png',
    });
    n.onclick = () => {
      window.focus();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * Dispatches deduplicated OS/PWA notifications for newly triggered watchdog alerts
 * and returns any new log entries to prepend to the user's Alert History.
 */
export async function dispatchNewWatchdogAlerts(
  statuses: WatchedPlaceStatus[],
  rules: AlertWatchdogRules,
): Promise<WatchdogLogEntry[]> {
  if (!rules.enabled) return [];

  const cooldowns = loadCooldowns();
  const now = Date.now();
  const quiet =
    rules.quietHoursEnabled && isInQuietHours(rules.quietStartHour, rules.quietEndHour);
  const newLogEntries: WatchdogLogEntry[] = [];
  let cooldownChanged = false;

  for (const st of statuses) {
    if (st.isMuted) continue;
    for (const item of st.activeAlerts) {
      const exp = cooldowns[item.dedupeKey] ?? 0;
      if (exp > now) continue;

      // Cooldown: 6 hours for identical official warning IDs, 45 min for dynamic precip/wind/lightning
      const ttlMs = item.officialAlert ? 6 * 60 * 60 * 1000 : 45 * 60 * 1000;
      cooldowns[item.dedupeKey] = now + ttlMs;
      cooldownChanged = true;

      newLogEntries.push({
        id: `${item.id}:${now}`,
        dedupeKey: item.dedupeKey,
        category: item.category,
        title: item.title,
        body: item.body,
        placeName: item.placeName,
        lat: item.lat,
        lon: item.lon,
        firedAtMs: now,
      });

      const allowOsPush =
        rules.browserNotifications &&
        getNotificationSupportState() === 'granted' &&
        (!quiet || (item.category === 'extreme' && rules.quietBypassExtreme));

      if (allowOsPush) {
        const hashUrl = `./#map=8.50/${item.lat.toFixed(3)}/${item.lon.toFixed(3)}`;
        await showNativeNotification(item.title, item.body, item.dedupeKey, {
          lat: item.lat,
          lon: item.lon,
          url: hashUrl,
        });
      }
    }
  }

  if (cooldownChanged) {
    saveCooldowns(cooldowns);
  }
  return newLogEntries;
}

export async function sendTestWatchdogNotification(
  placeName: string,
  lat: number,
  lon: number,
): Promise<boolean> {
  return showNativeNotification(
    `Baric Alerts Active · ${placeName}`,
    'Local alert confirmed — Baric will notify you of rain onset, lightning & severe warnings while open.',
    'baric-test-alert',
    {
      lat,
      lon,
      url: `./#map=8.50/${lat.toFixed(3)}/${lon.toFixed(3)}`,
    },
  );
}

/**
 * Mirrors compact watched-location & rule metadata into Service Worker Cache Storage
 * and opportunistically registers PWA Periodic Background Sync (Chromium/Android PWAs)
 * as a local fallback when Closed-App Web Push is not enabled.
 */
export async function syncWatchdogToServiceWorker(
  places: WatchedPlaceInput[],
  rules: AlertWatchdogRules,
): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const mutedSet = new Set(rules.mutedPlaceIds);
    const cache = await caches.open(SW_WATCHDOG_CACHE);
    const payload = {
      updatedAtMs: Date.now(),
      rules: {
        enabled: rules.enabled,
        browserNotifications: rules.browserNotifications,
        backgroundPush: rules.backgroundPush,
        severeWarnings: rules.severeWarnings,
        warningTier: rules.warningTier,
        quietHoursEnabled: rules.quietHoursEnabled,
        quietStartHour: rules.quietStartHour,
        quietEndHour: rules.quietEndHour,
        quietBypassExtreme: rules.quietBypassExtreme,
      },
      places: places.slice(0, 6).map((p) => ({
        id: p.id,
        name: p.name,
        lat: Number(p.lat.toFixed(3)),
        lon: Number(p.lon.toFixed(3)),
        muted: mutedSet.has(p.id),
      })),
    };
    await cache.put(
      SW_WATCHDOG_CONFIG_URL,
      new Response(JSON.stringify(payload), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    if (
      rules.enabled &&
      rules.browserNotifications &&
      !rules.backgroundPush &&
      getNotificationSupportState() === 'granted' &&
      'serviceWorker' in navigator
    ) {
      const reg = (await navigator.serviceWorker.ready) as ServiceWorkerRegistration & {
        periodicSync?: {
          register: (tag: string, options: { minInterval: number }) => Promise<void>;
        };
      };
      if (reg.periodicSync && 'permissions' in navigator) {
        try {
          const perm = await navigator.permissions.query({
            name: 'periodic-background-sync' as PermissionName,
          });
          if (perm.state === 'granted') {
            await reg.periodicSync.register('baric-weather-check', {
              minInterval: 15 * 60 * 1000,
            });
          }
        } catch {
          // Periodic Background Sync unavailable on this browser/OS — degrade silently
        }
      }
    }
  } catch {
    // Ignore restricted cache contexts
  }
}
