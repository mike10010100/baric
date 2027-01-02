/* Baric PWA App-Shell, Encrypted Web Push & Weather Watchdog Service Worker
 * - Strictly caches ONLY same-origin static app shell & content-hashed Vite bundles.
 * - NEVER intercepts cross-origin radar, satellite, wind, alert, or basemap API calls
 *   so live meteorological data is never delayed or served stale.
 * - Receives end-to-end encrypted RFC 8291 Web Push notifications from baric-api when closed,
 *   handles notification taps (focusing/opening Baric right on the alerted coordinates),
 *   and supports optional Chromium/Android PWA Periodic Background Sync.
 */

const CACHE_NAME = 'baric-shell-v6';
const WATCHDOG_CACHE = 'baric-watchdog-v1';
const WATCHDOG_CONFIG_URL = '/__baric_watchdog_config.json';
const WATCHDOG_SEEN_URL = '/__baric_watchdog_seen.json';

function isCacheableStaticResponse(res) {
  return Boolean(res && res.status === 200 && res.type === 'basic');
}

function isNeverCachePath(pathname) {
  return (
    pathname.endsWith('/sw.js') ||
    pathname.includes('/__baric_watchdog_') ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/v1/')
  );
}

function isAllowedSwrStaticAsset(pathname) {
  return (
    pathname.endsWith('/manifest.webmanifest') ||
    pathname.endsWith('/robots.txt') ||
    pathname.includes('/screenshots/') ||
    /\.(?:png|svg|webp|jpe?g|ico|woff2|css|js|json)$/.test(pathname)
  );
}

function sanitizeSameOriginUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return './';
  try {
    const resolved = new URL(rawUrl, self.location.href);
    if (resolved.origin !== self.location.origin) return './';
    return resolved.href;
  } catch {
    return './';
  }
}

function isValidCoord(lat, lon) {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 85 &&
    Math.abs(lon) <= 180
  );
}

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

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  // Never intercept cross-origin public meteorological / map tile / API traffic
  if (url.origin !== self.location.origin) return;
  // Never cache Service Worker script, internal watchdog state, or API routes
  if (isNeverCachePath(url.pathname)) return;

  // HTML navigations: network-first with HTTP ETag revalidation (`cache: 'no-cache'`) so
  // installed PWAs pick up fresh deploys immediately instead of waiting out CDN max-age,
  // falling back cleanly to the cached app shell when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((res) => {
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (isCacheableStaticResponse(res) && ct.includes('text/html')) {
            const copy = res.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy)).catch(() => {}),
            );
          }
          return res;
        })
        .catch(() =>
          caches
            .match('./index.html')
            .then((cached) => cached || caches.match('./'))
            .then((cached) => cached || Response.error()),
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
        return fetch(request)
          .then((res) => {
            if (isCacheableStaticResponse(res)) {
              const copy = res.clone();
              event.waitUntil(
                caches.open(CACHE_NAME).then((c) => c.put(request, copy)).catch(() => {}),
              );
            }
            return res;
          })
          .catch(() => Response.error());
      }),
    );
    return;
  }

  // Only apply stale-while-revalidate to explicit static app metadata/assets
  if (!isAllowedSwrStaticAsset(url.pathname)) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((res) => {
          if (isCacheableStaticResponse(res)) {
            const copy = res.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((c) => c.put(request, copy)).catch(() => {}),
            );
          }
          return res;
        })
        .catch(() => cached || Response.error());
      if (cached) {
        event.waitUntil(networkFetch);
        return cached;
      }
      return networkFetch;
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
        const hasCoords = isValidCoord(parsed.lat, parsed.lon);
        payload = {
          title:
            typeof parsed.title === 'string' && parsed.title.trim()
              ? parsed.title.trim().slice(0, 120)
              : payload.title,
          body:
            typeof parsed.body === 'string'
              ? parsed.body.trim().slice(0, 240)
              : payload.body,
          tag:
            typeof parsed.tag === 'string' && parsed.tag.trim()
              ? parsed.tag.trim().slice(0, 64)
              : payload.tag,
          lat: hasCoords ? parsed.lat : null,
          lon: hasCoords ? parsed.lon : null,
          url: sanitizeSameOriginUrl(parsed.url),
        };
      }
    } catch {
      try {
        const text = event.data.text();
        if (text) payload.body = text.trim().slice(0, 240);
      } catch {
        // Keep default fallback payload if body cannot be decoded
      }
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
  const targetUrl = sanitizeSameOriginUrl(data.url);
  const hasCoords = isValidCoord(data.lat, data.lon);

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of clientList) {
        if (!client.url || !client.url.startsWith(self.location.origin)) continue;
        if ('focus' in client) {
          try {
            await client.focus();
            if (hasCoords) {
              client.postMessage({
                type: 'BARIC_FOCUS_ALERT',
                lat: data.lat,
                lon: data.lon,
              });
            }
            return;
          } catch {
            // Fall through to try another window or openWindow
          }
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl).catch(() => undefined);
      }
    })(),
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
        const parsedSeen = await seenRes.json();
        if (parsedSeen && typeof parsedSeen === 'object' && !Array.isArray(parsedSeen)) {
          seen = parsedSeen;
        }
      } catch {
        seen = {};
      }
    }

    const now = Date.now();
    for (const k of Object.keys(seen)) {
      if (typeof seen[k] !== 'number' || seen[k] < now) delete seen[k];
    }

    const tier = cfg.rules.warningTier || 'warnings';
    const quiet = isSwQuietHour(cfg.rules);
    const bypassExtreme = cfg.rules.quietBypassExtreme !== false;

    let seenChanged = false;
    for (const p of places) {
      if (!p || !isValidCoord(p.lat, p.lon)) continue;
      // NWS point alerts cover US & territories (roughly lat 17..72, lon -180..-64)
      if (p.lat < 17 || p.lat > 72 || p.lon < -180 || p.lon > -64) continue;
      const placeName = typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 64) : 'Watched Place';
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7000);
      try {
        const res = await fetch(
          `https://api.weather.gov/alerts/active?status=actual&message_type=alert,update&point=${p.lat.toFixed(3)},${p.lon.toFixed(3)}`,
          { headers: { Accept: 'application/geo+json' }, signal: ctrl.signal },
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          continue;
        }
        const data = await res.json();
        for (const f of data.features || []) {
          const props = f?.properties || {};
          const vtecList = Array.isArray(props.parameters?.VTEC) ? props.parameters.VTEC : [];
          if (
            vtecList.length > 0 &&
            vtecList.some((v) => /\.(?:EXP|CAN)\./.test(String(v))) &&
            !vtecList.some((v) => /\.(?:NEW|CON|EXT|EXA|EXB|UPG|COR)\./.test(String(v)))
          ) {
            continue;
          }
          const id = props.id || f?.id;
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
          await self.registration.showNotification(`${ev} · ${placeName}`, {
            body: props.headline || `${ev} active near ${placeName}`,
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
      } catch {
        // Isolate per-place fetch failure so remaining watched places are still evaluated
      } finally {
        clearTimeout(timer);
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
