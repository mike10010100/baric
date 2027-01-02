import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import { formatTempWithUnit, formatWindSpeedKmh, resolveUnitPreferences } from '../utils/units';
import { fetchPointNwsAlerts, findAlertsAtPoint, mergeAlertsForPoint } from './alerts';
import { readCachedGlmFlashes } from './lazyCacheRegistry';
import {
  isOpenMeteoCoolingDown,
  recordOpenMeteoSuccess,
  recordOpenMeteoThrottle,
} from './openMeteoCooldown';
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
  UnitPreferences,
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
const DISMISSED_KEY = 'baric:alert-dismissed';
const SW_WATCHDOG_CACHE = 'baric-watchdog-v1';
const SW_WATCHDOG_CONFIG_URL = '/__baric_watchdog_config.json';

const FORECAST_TTL_MS = 5 * 60 * 1000; // Polite 5-min refresh per watched place
const OFFICIAL_ALERT_TTL_MS = 6 * 60 * 60 * 1000;
const DYNAMIC_ALERT_TTL_MS = 45 * 60 * 1000;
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
      rules.quietHoursEnabled === p.quietHoursEnabled &&
      rules.quietBypassExtreme === p.quietBypassExtreme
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

// Bounded in-memory 5-minute LRU cache for lightweight Open-Meteo 15-min snapshots
const MAX_FORECAST_CACHE = 32;
const MAX_FORECAST_BACKOFF = 64;
const MAX_COOLDOWN_ENTRIES = 100;
const MAX_COOLDOWN_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_LOG_CATEGORIES = new Set<WatchdogAlertCategory>([
  'extreme',
  'severe',
  'lightning',
  'precip',
  'advisory',
]);

const forecastCache = new Map<string, LightweightPlaceWeather>();
const forecastInflight = new Map<
  string,
  { token: object; promise: Promise<LightweightPlaceWeather | null>; signal?: AbortSignal }
>();
const forecastBackoffUntil = new Map<string, number>();

function setForecastCache(key: string, val: LightweightPlaceWeather): void {
  if (forecastCache.has(key)) forecastCache.delete(key);
  forecastCache.set(key, val);
  while (forecastCache.size > MAX_FORECAST_CACHE) {
    const oldest = forecastCache.keys().next().value;
    if (!oldest) break;
    forecastCache.delete(oldest);
  }
}

function setForecastBackoff(key: string, untilMs: number): void {
  if (forecastBackoffUntil.has(key)) forecastBackoffUntil.delete(key);
  forecastBackoffUntil.set(key, untilMs);
  if (forecastBackoffUntil.size > MAX_FORECAST_BACKOFF) {
    const now = Date.now();
    for (const [k, exp] of forecastBackoffUntil.entries()) {
      if (exp <= now) forecastBackoffUntil.delete(k);
    }
    while (forecastBackoffUntil.size > MAX_FORECAST_BACKOFF) {
      const oldest = forecastBackoffUntil.keys().next().value;
      if (!oldest) break;
      forecastBackoffUntil.delete(oldest);
    }
  }
}

function finiteOr(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function coordKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

function clampHour(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(23, Math.floor(n)));
}

export function loadWatchdogRules(): AlertWatchdogRules {
  try {
    const raw = localStorage.getItem(RULES_KEY);
    if (!raw) return { ...DEFAULT_WATCHDOG_RULES };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_WATCHDOG_RULES };
    }
    const p = parsed as Partial<AlertWatchdogRules>;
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

function isValidWatchdogLogEntry(item: unknown): item is WatchdogLogEntry {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.dedupeKey === 'string' &&
    typeof r.category === 'string' &&
    VALID_LOG_CATEGORIES.has(r.category as WatchdogAlertCategory) &&
    typeof r.title === 'string' &&
    typeof r.body === 'string' &&
    typeof r.placeName === 'string' &&
    typeof r.lat === 'number' &&
    Number.isFinite(r.lat) &&
    Math.abs(r.lat) <= 90 &&
    typeof r.lon === 'number' &&
    Number.isFinite(r.lon) &&
    Math.abs(r.lon) <= 180 &&
    typeof r.firedAtMs === 'number' &&
    Number.isFinite(r.firedAtMs)
  );
}

export function loadWatchdogLog(): WatchdogLogEntry[] {
  try {
    const raw = localStorage.getItem(LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidWatchdogLogEntry).slice(0, MAX_LOG_ENTRIES);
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

function loadExpiryMap(storageKey: string, now = Date.now()): Record<string, number> {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const maxExp = now + MAX_COOLDOWN_HORIZON_MS;
    const pruned: Record<string, number> = {};
    let count = 0;
    for (const [k, exp] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof exp === 'number' && Number.isFinite(exp) && exp > now && exp <= maxExp) {
        pruned[k] = exp;
        count++;
        if (count >= MAX_COOLDOWN_ENTRIES) break;
      }
    }
    return pruned;
  } catch {
    return {};
  }
}

function saveExpiryMap(storageKey: string, map: Record<string, number>): void {
  try {
    const entries = Object.entries(map);
    const bounded =
      entries.length > MAX_COOLDOWN_ENTRIES
        ? Object.fromEntries(entries.slice(-MAX_COOLDOWN_ENTRIES))
        : map;
    localStorage.setItem(storageKey, JSON.stringify(bounded));
  } catch {
    // Ignore storage failures
  }
}

function loadCooldowns(): Record<string, number> {
  return loadExpiryMap(COOLDOWNS_KEY);
}

function saveCooldowns(map: Record<string, number>): void {
  saveExpiryMap(COOLDOWNS_KEY, map);
}

export function loadDismissedWatchdogAlerts(now = Date.now()): Record<string, number> {
  return loadExpiryMap(DISMISSED_KEY, now);
}

export function persistDismissedWatchdogAlerts(map: Record<string, number>): void {
  saveExpiryMap(DISMISSED_KEY, map);
}

export function dismissWatchdogAlerts(
  current: Record<string, number>,
  items: ReadonlyArray<{ dedupeKey: string; isOfficial?: boolean }>,
  now = Date.now(),
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [k, exp] of Object.entries(current)) {
    if (typeof exp === 'number' && Number.isFinite(exp) && exp > now) {
      next[k] = exp;
    }
  }
  for (const item of items) {
    if (!item.dedupeKey) continue;
    const isOfficial = item.isOfficial ?? item.dedupeKey.startsWith('official:');
    const ttlMs = isOfficial ? OFFICIAL_ALERT_TTL_MS : DYNAMIC_ALERT_TTL_MS;
    next[item.dedupeKey] = Math.max(next[item.dedupeKey] ?? 0, now + ttlMs);
  }
  const entries = Object.entries(next);
  return entries.length > MAX_COOLDOWN_ENTRIES
    ? Object.fromEntries(entries.slice(-MAX_COOLDOWN_ENTRIES))
    : next;
}

function matchesActiveAlertRule(alert: WatchdogAlertItem, rules: AlertWatchdogRules): boolean {
  if (alert.dedupeKey.startsWith('official:')) {
    return rules.severeWarnings && matchesWarningTier(alert.category, rules.warningTier);
  }
  if (alert.dedupeKey.startsWith('precip:')) return rules.rainOnset;
  if (alert.dedupeKey.startsWith('lightning:')) return rules.lightningProximity;
  if (alert.dedupeKey.startsWith('wind:')) return rules.highWindThresholdKmh !== null;
  if (alert.dedupeKey.startsWith('freeze:')) return rules.freezeAlert;
  return true;
}

/**
 * Synchronously derives the active watched-place statuses for the TopBar bell badge,
 * floating Dark Sky banner, and Alert Center header without waiting for the next async
 * network evaluation pass. Immediately reflects dismissals, cleared history, muted or
 * removed places, and paused/disabled trigger rules while keeping live place cards intact.
 */
export function filterEffectiveWatchedStatuses(
  statuses: WatchedPlaceStatus[],
  watchedPlaces: WatchedPlaceInput[],
  rules: AlertWatchdogRules,
  dismissedMap: Record<string, number>,
  now = Date.now(),
): WatchedPlaceStatus[] {
  if (watchedPlaces.length === 0) return [];
  const activeIds = new Set(watchedPlaces.map((p) => p.id));
  const mutedIds = new Set(rules.mutedPlaceIds);

  const out: WatchedPlaceStatus[] = [];
  for (const st of statuses) {
    if (!activeIds.has(st.id)) continue;
    const isMuted = mutedIds.has(st.id);
    const activeAlerts =
      !rules.enabled || isMuted
        ? []
        : st.activeAlerts.filter((a) => {
            const exp = dismissedMap[a.dedupeKey];
            if (typeof exp === 'number' && exp > now) return false;
            return matchesActiveAlertRule(a, rules);
          });
    if (isMuted === st.isMuted && activeAlerts.length === st.activeAlerts.length) {
      out.push(st);
    } else {
      out.push({ ...st, isMuted, activeAlerts });
    }
  }
  return out;
}

export type NotificationSupportState = 'unsupported' | 'default' | 'granted' | 'denied';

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

export function isInQuietHours(startHour = 22, endHour = 7, now = new Date()): boolean {
  const s = clampHour(startHour, 22);
  const e = clampHour(endHour, 7);
  if (s === e) return false;
  const hr = now.getHours();
  if (s < e) return hr >= s && hr < e;
  return hr >= s || hr < e;
}

export function formatHourLabel(hour24: number): string {
  const safe = Number.isFinite(hour24) ? Math.floor(hour24) : 0;
  const h = ((safe % 24) + 24) % 24;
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
    window.matchMedia?.('(display-mode: fullscreen)').matches ||
    window.matchMedia?.('(display-mode: window-controls-overlay)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;

  if (isIos && !standalone) {
    return { supported: false, isIosNeedsHomescreen: true };
  }

  const supported =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  return { supported, isIosNeedsHomescreen: false };
}

function base64UrlToUint8Array(b64url: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(b64url)) {
    throw new Error('Malformed VAPID public key encoding');
  }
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
  const res = await fetchWithTimeout(`${BARIC_API_BASE}/v1/push/vapid-public-key`, {}, 8_000);
  if (!res.ok) {
    throw new Error(`Push service unavailable (HTTP ${res.status})`);
  }
  const data = await safeParseJson<{ publicKey?: unknown }>(res);
  if (!data || typeof data.publicKey !== 'string' || data.publicKey.length < 40) {
    throw new Error('Invalid VAPID public key from server');
  }
  return data.publicKey;
}

async function ensureActivePushSubscription(
  forceSubscribe: boolean,
): Promise<PushSubscription | null> {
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
  units: UnitPreferences | UnitsSystem,
) {
  const mutedSet = new Set(rules.mutedPlaceIds);
  const workerUnits: UnitsSystem =
    resolveUnitPreferences(units).temp === 'C' ? 'metric' : 'imperial';
  return {
    subscription: sub.toJSON(),
    places: places
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
      .slice(0, 6)
      .map((p) => ({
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
    units: workerUnits,
  };
}

export async function subscribeBackgroundPush(
  places: WatchedPlaceInput[],
  rules: AlertWatchdogRules,
  units: UnitPreferences | UnitsSystem,
): Promise<{ ok: boolean; error?: string }> {
  const cap = getBackgroundPushCapability();
  if (cap.isIosNeedsHomescreen) {
    return {
      ok: false,
      error:
        'Add Baric to your iOS Home Screen first (Share → Add to Home Screen) to enable closed-app push.',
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

    const res = await fetchWithTimeout(
      `${BARIC_API_BASE}/v1/push/subscribe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildRemoteSyncPayload(sub, places, rules, units)),
      },
      10_000,
    );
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
  units: UnitPreferences | UnitsSystem,
): Promise<void> {
  if (!rules.backgroundPush) return;
  if (getNotificationSupportState() !== 'granted') return;
  try {
    const sub = await ensureActivePushSubscription(false);
    if (!sub) return;
    await fetchWithTimeout(
      `${BARIC_API_BASE}/v1/push/subscribe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildRemoteSyncPayload(sub, places, rules, units)),
      },
      8_000,
    );
  } catch {
    // Graceful silent retry on next rule/place change
  }
}

export async function unsubscribeBackgroundPush(): Promise<void> {
  try {
    const sub = await ensureActivePushSubscription(false);
    if (!sub) return;
    await fetchWithTimeout(
      `${BARIC_API_BASE}/v1/push/unsubscribe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      },
      8_000,
    ).catch(() => {});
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
    const res = await fetchWithTimeout(
      `${BARIC_API_BASE}/v1/push/test`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subscription: sub.toJSON(),
          placeName,
          lat,
          lon,
        }),
      },
      10_000,
    );
    const data =
      (await safeParseJson<{ ok?: boolean; detail?: string; error?: string }>(res)) ?? {};
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.detail || data.error || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Push test failed' };
  }
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return Infinity;
  }
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.max(
    0,
    Math.min(
      1,
      Math.sin(dLat / 2) ** 2 +
        Math.cos((lat1 * Math.PI) / 180) *
          Math.cos((lat2 * Math.PI) / 180) *
          Math.sin(dLon / 2) ** 2,
    ),
  );
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function fmtSpeed(kmh: number, units: UnitPreferences | UnitsSystem): string {
  return formatWindSpeedKmh(kmh, units);
}

function fmtTemp(c: number, units: UnitPreferences | UnitsSystem): string {
  return formatTempWithUnit(c, units);
}

function fmtDist(km: number, units: UnitPreferences | UnitsSystem): string {
  const safe = Number.isFinite(km) ? km : 0;
  const prefs = resolveUnitPreferences(units);
  return prefs.distance === 'mi'
    ? `${Math.max(1, Math.round(safe * 0.621371))} mi`
    : `${Math.max(1, Math.round(safe))} km`;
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
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return null;
  }
  const key = coordKey(lat, lon);
  const now = Date.now();
  const cached = forecastCache.get(key);
  if (cached && now - cached.fetchedAtMs < FORECAST_TTL_MS) {
    // Refresh LRU position
    setForecastCache(key, cached);
    return cached;
  }
  const backoffUntil = forecastBackoffUntil.get(key);
  if (
    (backoffUntil !== undefined && now < backoffUntil) ||
    isOpenMeteoCoolingDown('forecast', now)
  ) {
    return cached ?? null;
  }
  const existing = forecastInflight.get(key);
  if (existing && !existing.signal?.aborted) {
    return existing.promise;
  }

  const token = {};
  const task = (async (): Promise<LightweightPlaceWeather | null> => {
    try {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
        `&current=temperature_2m,apparent_temperature,is_day,precipitation,weather_code,wind_gusts_10m` +
        `&hourly=wind_speed_700hPa,wind_direction_700hPa&forecast_hours=6` +
        `&minutely_15=precipitation,rain,snowfall,weather_code&forecast_minutely_15=24&timezone=auto`;
      const res = await fetchWithTimeout(url, { signal }, 9_000);
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          const until = recordOpenMeteoThrottle(
            'forecast',
            res.status,
            res.headers.get('Retry-After'),
          );
          setForecastBackoff(key, until);
          reportClientError('upstream_error', `Open-Meteo HTTP ${res.status}`, 'open-meteo');
        }
        return cached ?? null;
      }
      recordOpenMeteoSuccess('forecast');
      const om = await safeParseJson<Record<string, unknown>>(res);
      const rawCur =
        om && typeof om === 'object' && !Array.isArray(om)
          ? (om.current as Record<string, unknown> | undefined)
          : undefined;
      if (!rawCur || typeof rawCur !== 'object') return cached ?? null;

      const rawM15 =
        om?.minutely_15 && typeof om.minutely_15 === 'object'
          ? (om.minutely_15 as Record<string, unknown>)
          : {};
      const m15Times: string[] = Array.isArray(rawM15.time)
        ? rawM15.time.filter((x): x is string => typeof x === 'string')
        : [];
      const m15Precip: unknown[] = Array.isArray(rawM15.precipitation) ? rawM15.precipitation : [];
      const m15Rain: unknown[] = Array.isArray(rawM15.rain) ? rawM15.rain : [];
      const m15Snow: unknown[] = Array.isArray(rawM15.snowfall) ? rawM15.snowfall : [];
      const m15Code: unknown[] = Array.isArray(rawM15.weather_code) ? rawM15.weather_code : [];

      const minutely15: Minutely15Point[] = m15Times.slice(0, 24).map((time, i) => ({
        time,
        precipMm: finiteOr(m15Precip[i], 0),
        rainMm: finiteOr(m15Rain[i], 0),
        snowCm: finiteOr(m15Snow[i], 0),
        weatherCode: finiteOr(m15Code[i], 0),
      }));

      const rawHourly =
        om?.hourly && typeof om.hourly === 'object' ? (om.hourly as Record<string, unknown>) : {};
      const steerSpd = Array.isArray(rawHourly.wind_speed_700hPa)
        ? rawHourly.wind_speed_700hPa[0]
        : undefined;
      const steerDir = Array.isArray(rawHourly.wind_direction_700hPa)
        ? rawHourly.wind_direction_700hPa[0]
        : undefined;

      const tempC = finiteOr(rawCur.temperature_2m, 0);
      const snapshot: LightweightPlaceWeather = {
        lat,
        lon,
        temperatureC: tempC,
        apparentTempC: finiteOr(rawCur.apparent_temperature, tempC),
        windGustKmh: finiteOr(rawCur.wind_gusts_10m, 0),
        precipMm: finiteOr(rawCur.precipitation, 0),
        weatherCode: finiteOr(rawCur.weather_code, 0),
        isDay: Boolean(rawCur.is_day),
        steeringWindKmh:
          typeof steerSpd === 'number' && Number.isFinite(steerSpd) ? steerSpd : undefined,
        steeringWindFromDeg:
          typeof steerDir === 'number' && Number.isFinite(steerDir) ? steerDir : undefined,
        minutely15,
        fetchedAtMs: Date.now(),
      };
      forecastBackoffUntil.delete(key);
      setForecastCache(key, snapshot);
      return snapshot;
    } catch {
      return cached ?? null;
    } finally {
      if (forecastInflight.get(key)?.token === token) {
        forecastInflight.delete(key);
      }
    }
  })();

  forecastInflight.set(key, { token, promise: task, signal });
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
  if (
    userLocation &&
    Number.isFinite(userLocation.lat) &&
    Number.isFinite(userLocation.lon) &&
    Math.abs(userLocation.lat) <= 90 &&
    Math.abs(userLocation.lon) <= 180
  ) {
    const matchedSaved = savedLocations.find(
      (s) =>
        Math.abs(s.lat - userLocation.lat) < 0.045 && Math.abs(s.lon - userLocation.lon) < 0.045,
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
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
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

function matchesWarningTier(cat: WatchdogAlertCategory, tier: WarningTier): boolean {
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

function computeNearestLightningKm(
  place: WatchedPlaceInput,
  flashes: ReadonlyArray<{ lat: number; lon: number }>,
): number | null {
  if (flashes.length === 0) return null;
  let minDist = Infinity;
  for (const f of flashes) {
    if (Math.abs(f.lat - place.lat) > 0.7 || Math.abs(f.lon - place.lon) > 1.0) continue;
    const d = haversineKm(place.lat, place.lon, f.lat, f.lon);
    if (d < minDist) minDist = d;
  }
  return minDist < 120 ? minDist : null;
}

function computePlacePrecipEta(
  place: WatchedPlaceInput,
  wx: LightweightPlaceWeather | null,
  frames: TimelineFrame[],
  mapZoom: number,
  winterPrecip: boolean,
): PrecipEtaSummary | null {
  if (!wx) return null;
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
  return computePrecipEta(pointWx, frames, mapZoom, winterPrecip);
}

function collectOfficialWatchdogAlerts(
  place: WatchedPlaceInput,
  rules: AlertWatchdogRules,
  officialAlerts: WeatherAlertFeature[],
  nowMs: number,
  out: WatchdogAlertItem[],
): void {
  if (!rules.severeWarnings || officialAlerts.length === 0) return;
  for (const alert of officialAlerts.slice(0, 4)) {
    const cat = classifyOfficialCategory(alert);
    if (!matchesWarningTier(cat, rules.warningTier)) continue;
    out.push({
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

function collectPrecipWatchdogAlert(
  place: WatchedPlaceInput,
  rules: AlertWatchdogRules,
  precipEta: PrecipEtaSummary | null,
  nowMs: number,
  out: WatchdogAlertItem[],
): void {
  if (!rules.rainOnset || !precipEta || precipEta.status === 'dry') return;
  const minBar = rules.precipMinIntensity === 'heavy' ? 0.55 : 0.01;
  const soonIncoming =
    precipEta.status === 'incoming' &&
    precipEta.bars.some((b) => b.offsetMin > 0 && b.offsetMin <= 60 && b.level01 >= minBar);
  const activePrecip =
    precipEta.status === 'active' &&
    (rules.precipMinIntensity === 'any' ||
      precipEta.bars.some((b) => b.offsetMin <= 30 && b.level01 >= minBar));
  if (!soonIncoming && !activePrecip) return;
  out.push({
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

function collectConditionWatchdogAlerts(opts: {
  place: WatchedPlaceInput;
  rules: AlertWatchdogRules;
  wx: LightweightPlaceWeather | null;
  nearestLightningKm: number | null;
  units: UnitPreferences | UnitsSystem;
  nowMs: number;
  out: WatchdogAlertItem[];
}): void {
  const { place, rules, wx, nearestLightningKm, units, nowMs, out } = opts;
  if (
    rules.lightningProximity &&
    nearestLightningKm !== null &&
    nearestLightningKm <= rules.lightningRadiusKm
  ) {
    out.push({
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

  if (rules.highWindThresholdKmh !== null && wx && wx.windGustKmh >= rules.highWindThresholdKmh) {
    out.push({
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

  if (rules.freezeAlert && wx && (wx.temperatureC <= 0 || wx.apparentTempC <= 0)) {
    const airFreezing = wx.temperatureC <= 0;
    out.push({
      id: `freeze:${place.id}`,
      dedupeKey: `freeze:${place.id}`,
      placeId: place.id,
      placeName: place.name,
      lat: place.lat,
      lon: place.lon,
      category: 'advisory',
      title: airFreezing
        ? `Freezing (${fmtTemp(wx.temperatureC, units)}) · ${place.name}`
        : `Feels Freezing (${fmtTemp(wx.apparentTempC, units)}) · ${place.name}`,
      body: airFreezing
        ? `Air temp at or below freezing (feels like ${fmtTemp(wx.apparentTempC, units)}) — watch for slick roads & black ice.`
        : `Wind chill at or below freezing (air ${fmtTemp(wx.temperatureC, units)}, feels like ${fmtTemp(wx.apparentTempC, units)}) — dress for freezing conditions.`,
      timestampMs: nowMs,
    });
  }
}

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
  units: UnitPreferences | UnitsSystem;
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

  const flashes = readCachedGlmFlashes(lightningBucket);
  const nowMs = Date.now();
  const mutedSet = new Set(rules.mutedPlaceIds);

  const [weatherSnapshots, pointNwsSnapshots] = await Promise.all([
    Promise.all(
      places.map((p, idx) =>
        idx < MAX_WATCHED_WEATHER_PLACES
          ? fetchLightweightWeather(p.lat, p.lon, signal)
          : Promise.resolve(forecastCache.get(coordKey(p.lat, p.lon)) ?? null),
      ),
    ),
    Promise.all(
      places.map((p, idx) =>
        rules.severeWarnings && idx < MAX_WATCHED_WEATHER_PLACES
          ? fetchPointNwsAlerts(p.lat, p.lon, signal)
          : Promise.resolve([]),
      ),
    ),
  ]);

  return places.map((place, i): WatchedPlaceStatus => {
    const wx = weatherSnapshots[i];
    const isMuted = mutedSet.has(place.id);
    const officialAlerts = mergeAlertsForPoint(
      findAlertsAtPoint(place.lat, place.lon, alertsList),
      pointNwsSnapshots[i] ?? [],
    );
    const nearestLightningKm = computeNearestLightningKm(place, flashes);
    const precipEta = computePlacePrecipEta(place, wx, frames, mapZoom, winterPrecip);
    const activeAlerts: WatchdogAlertItem[] = [];

    if (rules.enabled && !isMuted) {
      collectOfficialWatchdogAlerts(place, rules, officialAlerts, nowMs, activeAlerts);
      collectPrecipWatchdogAlert(place, rules, precipEta, nowMs, activeAlerts);
      collectConditionWatchdogAlerts({
        place,
        rules,
        wx,
        nearestLightningKm,
        units,
        nowMs,
        out: activeAlerts,
      });
    }

    activeAlerts.sort((a, b) => CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category]);

    return {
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
    };
  });
}

/**
 * Picks the single highest-priority active alert across all unmuted watched places for the
 * floating Dark Sky status banner.
 */
export function pickHeadlineAlert(
  statuses: WatchedPlaceStatus[],
  rules?: AlertWatchdogRules,
): { alert: WatchdogAlertItem; status: WatchedPlaceStatus } | null {
  const quiet =
    Boolean(rules?.quietHoursEnabled) && isInQuietHours(rules?.quietStartHour, rules?.quietEndHour);
  let best: { alert: WatchdogAlertItem; status: WatchedPlaceStatus } | null = null;
  for (const st of statuses) {
    if (st.isMuted) continue;
    for (const alert of st.activeAlerts) {
      if (quiet && !(alert.category === 'extreme' && rules?.quietBypassExtreme)) {
        continue;
      }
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
    n.addEventListener('click', () => {
      window.focus();
      n.close();
    });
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
  const quiet = rules.quietHoursEnabled && isInQuietHours(rules.quietStartHour, rules.quietEndHour);
  const newLogEntries: WatchdogLogEntry[] = [];
  let cooldownChanged = false;

  for (const st of statuses) {
    if (st.isMuted) continue;
    for (const item of st.activeAlerts) {
      const exp = cooldowns[item.dedupeKey] ?? 0;
      if (exp > now) continue;

      // Cooldown: 6 hours for identical official warning IDs, 45 min for dynamic precip/wind/lightning
      const ttlMs = item.officialAlert ? OFFICIAL_ALERT_TTL_MS : DYNAMIC_ALERT_TTL_MS;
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
