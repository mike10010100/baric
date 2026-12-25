/* Baric PWA App-Shell, Encrypted Web Push & Weather Watchdog Service Worker
 * - Strictly caches ONLY same-origin static app shell & content-hashed Vite bundles.
 * - NEVER intercepts cross-origin radar, satellite, wind, alert, or basemap API calls
 *   so live meteorological data is never delayed or served stale.
 * - Receives end-to-end encrypted RFC 8291 Web Push notifications from baric-api when closed,
 *   handles notification taps (focusing/opening Baric right on the alerted coordinates),
 *   and supports optional Chromium/Android PWA Periodic Background Sync.
 */

const CACHE_NAME = 'baric-shell-v4';
const WATCHDOG_CACHE = 'baric-watchdog-v1';
const WATCHDOG_CONFIG_URL = '/__baric_watchdog_config.json';
const WATCHDOG_SEEN_URL = '/__baric_watchdog_seen.json';

const CORE_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './favicon.svg',
  './apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-maskable-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_SHELL_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('baric-shell-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Never intercept cross-origin public meteorological / map tile / API traffic
  if (url.origin !== self.location.origin) return;

  // HTML navigations: network-first with HTTP ETag revalidation (`cache: 'no-cache'`) so
  // installed PWAs pick up fresh deploys immediately instead of waiting out CDN max-age,
  // falling back cleanly to the cached app shell when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches
            .match('./index.html')
            .then((cached) => cached || caches.match('./') || Response.error()),
        ),
    );
    return;
  }

  // Vite content-hashed assets & icons: cache-first for instant standalone PWA launch
  const isImmutableAsset =
    url.pathname.includes('/assets/') ||
    url.pathname.includes('/icons/') ||
    url.pathname.endsWith('/favicon.svg') ||
    url.pathname.endsWith('/apple-touch-icon.png');

  if (isImmutableAsset) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(request, copy)).catch(() => {});
          }
          return res;
        });
      }),
    );
    return;
  }

  // Manifest and other same-origin metadata: stale-while-revalidate
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    }),
  );
});

// End-to-End Encrypted Web Push Receiver (iOS 16.4+ Home Screen PWA, Android, Desktop)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'Baric Weather Alert',
    body: 'New weather update for your watched location.',
    tag: 'baric-push',
    lat: null,
    lon: null,
    url: './',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' ? parsed.body : payload.body,
          tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : payload.tag,
          lat: typeof parsed.lat === 'number' ? parsed.lat : null,
          lon: typeof parsed.lon === 'number' ? parsed.lon : null,
          url: typeof parsed.url === 'string' && parsed.url ? parsed.url : './',
        };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text.slice(0, 240);
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      renotify: false,
      data: {
        lat: payload.lat,
        lon: payload.lon,
        url: payload.url,
      },
    }),
  );
});

// Focus or open Baric directly at the alerted coordinates when the user taps a weather notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl =
    typeof data.url === 'string' && data.url.length > 0 ? data.url : './';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ('focus' in client) {
            client.focus();
            if (typeof data.lat === 'number' && typeof data.lon === 'number') {
              client.postMessage({
                type: 'BARIC_FOCUS_ALERT',
                lat: data.lat,
                lon: data.lon,
              });
            }
            return;
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      }),
  );
});

function isSwQuietHour(rules) {
  if (!rules || !rules.quietHoursEnabled) return false;
  const hr = new Date().getHours();
  const start = typeof rules.quietStartHour === 'number' ? rules.quietStartHour : 22;
  const end = typeof rules.quietEndHour === 'number' ? rules.quietEndHour : 7;
  if (start === end) return false;
  if (start < end) return hr >= start && hr < end;
  return hr >= start || hr < end;
}

// Optional Periodic Background Sync (installed Chromium / Android PWAs):
// Checks active US NWS warnings for watched places when Background Push is not enabled.
self.addEventListener('periodicsync', (event) => {
  if (event.tag !== 'baric-weather-check') return;
  event.waitUntil(runBackgroundWatchdogCheck());
});

async function runBackgroundWatchdogCheck() {
  try {
    const cache = await caches.open(WATCHDOG_CACHE);
    const cfgRes = await cache.match(WATCHDOG_CONFIG_URL);
    if (!cfgRes) return;
    const cfg = await cfgRes.json();
    if (
      !cfg?.rules?.enabled ||
      !cfg?.rules?.browserNotifications ||
      !cfg?.rules?.severeWarnings ||
      cfg?.rules?.backgroundPush
    ) {
      return;
    }
    const places = Array.isArray(cfg.places)
      ? cfg.places.filter((p) => !p.muted).slice(0, 4)
      : [];
    if (places.length === 0) return;

    let seen = {};
    const seenRes = await cache.match(WATCHDOG_SEEN_URL);
    if (seenRes) {
      try {
        seen = await seenRes.json();
      } catch {
        seen = {};
      }
    }

    const now = Date.now();
    for (const k of Object.keys(seen)) {
      if (seen[k] < now) delete seen[k];
    }

    const tier = cfg.rules.warningTier || 'warnings';
    const quiet = isSwQuietHour(cfg.rules);
    const bypassExtreme = cfg.rules.quietBypassExtreme !== false;

    let seenChanged = false;
    for (const p of places) {
      // NWS point alerts cover US & territories (roughly lat 17..72, lon -180..-64)
      if (p.lat < 17 || p.lat > 72 || p.lon < -180 || p.lon > -64) continue;
      const res = await fetch(
        `https://api.weather.gov/alerts/active?point=${p.lat.toFixed(3)},${p.lon.toFixed(3)}`,
        { headers: { Accept: 'application/geo+json' } },
      );
      if (!res.ok) continue;
      const data = await res.json();
      for (const f of data.features || []) {
        const props = f.properties || {};
        const id = props.id || f.id;
        if (!id || seen[id]) continue;
        const severity = String(props.severity || '');
        const ev = String(props.event || 'Weather Alert');
        const evLower = ev.toLowerCase();
        const isExtreme =
          severity === 'Extreme' ||
          evLower.includes('tornado warning') ||
          evLower.includes('flash flood emergency') ||
          evLower.includes('hurricane warning') ||
          evLower.includes('tsunami warning');
        const isWarning =
          isExtreme ||
          severity === 'Severe' ||
          evLower.includes('warning') ||
          evLower.includes('blizzard') ||
          evLower.includes('ice storm');

        if (tier === 'extreme' && !isExtreme) continue;
        if (tier === 'warnings' && !isWarning) continue;
        if (quiet && !(isExtreme && bypassExtreme)) continue;

        seen[id] = now + 6 * 60 * 60 * 1000;
        seenChanged = true;
        await self.registration.showNotification(`${ev} · ${p.name}`, {
          body: props.headline || `${ev} active near ${p.name}`,
          tag: `official:${id}`,
          icon: './icons/icon-192.png',
          badge: './icons/icon-192.png',
          data: {
            lat: p.lat,
            lon: p.lon,
            url: `./#map=8.50/${p.lat.toFixed(3)}/${p.lon.toFixed(3)}`,
          },
        });
      }
    }

    if (seenChanged) {
      await cache.put(
        WATCHDOG_SEEN_URL,
        new Response(JSON.stringify(seen), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
  } catch {
    // Graceful no-op on offline or upstream error
  }
}
