import { findAlertsAtPoint } from './alerts';
import { getCachedGlmFlashes } from './lightning';
import { computePrecipEta, type PrecipEtaSummary } from './precipEta';
import type {
  AlertWatchdogRules,
  Minutely15Point,
  PointWeather,
  SavedLocation,
  TimelineFrame,
  UnitsSystem,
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
  rainOnset: true,
  severeWarnings: true,
  lightningProximity: true,
  lightningRadiusKm: 24,
  highWindThresholdKmh: 64, // ~40 mph
  freezeAlert: false,
  quietHoursEnabled: false,
};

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
  minutely15: Minutely15Point[];
  fetchedAtMs: number;
}

// In-memory 5-minute cache for lightweight Open-Meteo 15-min snapshots
const forecastCache = new Map<string, LightweightPlaceWeather>();
const forecastInflight = new Map<string, Promise<LightweightPlaceWeather | null>>();

function coordKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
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
    return {
      enabled: typeof p.enabled === 'boolean' ? p.enabled : DEFAULT_WATCHDOG_RULES.enabled,
      browserNotifications:
        typeof p.browserNotifications === 'boolean'
          ? p.browserNotifications
          : DEFAULT_WATCHDOG_RULES.browserNotifications,
      rainOnset: typeof p.rainOnset === 'boolean' ? p.rainOnset : DEFAULT_WATCHDOG_RULES.rainOnset,
      severeWarnings:
        typeof p.severeWarnings === 'boolean'
          ? p.severeWarnings
          : DEFAULT_WATCHDOG_RULES.severeWarnings,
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

export function isInQuietHours(now = new Date()): boolean {
  const hr = now.getHours();
  return hr >= 22 || hr < 7;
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
        `&minutely_15=precipitation,rain,snowfall,weather_code&forecast_minutely_15=24&timezone=auto`;
      const res = await fetch(url, { signal });
      if (!res.ok) return cached ?? null;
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

      const snapshot: LightweightPlaceWeather = {
        lat,
        lon,
        temperatureC: om.current.temperature_2m ?? 0,
        apparentTempC: om.current.apparent_temperature ?? om.current.temperature_2m ?? 0,
        windGustKmh: om.current.wind_gusts_10m ?? 0,
        precipMm: om.current.precipitation ?? 0,
        weatherCode: om.current.weather_code ?? 0,
        isDay: Boolean(om.current.is_day),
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
        minutely15: wx.minutely15,
        hourly: [],
      };
      precipEta = computePrecipEta(pointWx, frames, mapZoom, winterPrecip);
    }

    const activeAlerts: WatchdogAlertItem[] = [];

    if (rules.enabled) {
      // 1. Official NWS / ECCC / MET Norway Warnings
      if (rules.severeWarnings && officialAlerts.length > 0) {
        for (const alert of officialAlerts.slice(0, 3)) {
          const cat = classifyOfficialCategory(alert);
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

      // 3. Dark Sky Precipitation Starting Soon / Ending Soon
      if (rules.rainOnset && precipEta && precipEta.status !== 'dry') {
        const soonIncoming =
          precipEta.status === 'incoming' &&
          precipEta.bars.some((b) => b.offsetMin > 0 && b.offsetMin <= 60 && b.level01 > 0);
        const activePrecip = precipEta.status === 'active';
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
 * Picks the single highest-priority active alert across all watched places for the
 * floating Dark Sky status banner.
 */
export function pickHeadlineAlert(
  statuses: WatchedPlaceStatus[],
): { alert: WatchdogAlertItem; status: WatchedPlaceStatus } | null {
  let best: { alert: WatchdogAlertItem; status: WatchedPlaceStatus } | null = null;
  for (const st of statuses) {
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
  const quiet = rules.quietHoursEnabled && isInQuietHours();
  const newLogEntries: WatchdogLogEntry[] = [];
  let cooldownChanged = false;

  for (const st of statuses) {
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
        (!quiet || item.category === 'extreme');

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
    'Test alert confirmed — you will be notified of rain onset, lightning proximity & severe warnings.',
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
 * so severe NWS alerts can check even when the PWA tab is backgrounded.
 */
export async function syncWatchdogToServiceWorker(
  places: WatchedPlaceInput[],
  rules: AlertWatchdogRules,
): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const cache = await caches.open(SW_WATCHDOG_CACHE);
    const payload = {
      updatedAtMs: Date.now(),
      rules: {
        enabled: rules.enabled,
        browserNotifications: rules.browserNotifications,
        severeWarnings: rules.severeWarnings,
        quietHoursEnabled: rules.quietHoursEnabled,
      },
      places: places.slice(0, 6).map((p) => ({
        id: p.id,
        name: p.name,
        lat: Number(p.lat.toFixed(3)),
        lon: Number(p.lon.toFixed(3)),
      })),
    };
    await cache.put(
      SW_WATCHDOG_CONFIG_URL,
      new Response(JSON.stringify(payload), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    // Opportunistically register PWA Periodic Background Sync when permitted (Android/Desktop Chrome PWA)
    if (
      rules.enabled &&
      rules.browserNotifications &&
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
