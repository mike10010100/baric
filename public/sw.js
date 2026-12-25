/* Baric PWA App-Shell & Weather Watchdog Service Worker
 * - Strictly caches ONLY same-origin static app shell & content-hashed Vite bundles.
 * - NEVER intercepts cross-origin radar, satellite, wind, alert, or basemap API calls
 *   so live meteorological data is never delayed or served stale.
 * - Handles weather alert notification clicks (focusing/opening Baric right on the alerted spot)
 *   and optional Chromium/Android PWA Periodic Background Sync for severe NWS warnings.
 */

const CACHE_NAME = 'baric-shell-v3';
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
  // Never intercept cross-origin public meteorological / map tile traffic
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

// Optional Periodic Background Sync (installed Chromium / Android PWAs):
// Checks active US NWS warnings for watched places and fires native OS alerts for newly issued severe warnings.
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
    if (!cfg?.rules?.enabled || !cfg?.rules?.browserNotifications || !cfg?.rules?.severeWarnings) {
      return;
    }
    const places = Array.isArray(cfg.places) ? cfg.places.slice(0, 4) : [];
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
        const isExtreme =
          severity === 'Extreme' ||
          ev.toLowerCase().includes('tornado warning') ||
          ev.toLowerCase().includes('flash flood');
        if (severity !== 'Extreme' && severity !== 'Severe' && !ev.toLowerCase().includes('warning')) {
          continue;
        }
        // Respect quiet hours unless Extreme emergency
        const hr = new Date().getHours();
        if (cfg.rules.quietHoursEnabled && (hr >= 22 || hr < 7) && !isExtreme) {
          continue;
        }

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
