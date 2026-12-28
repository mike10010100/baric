# Baric Ops & Closed-App Push Worker (`baric-api`)

Zero-dependency TypeScript backend powering:
1. **Closed-App Web Push (RFC 8291 `aes128gcm` + RFC 8292 VAPID `ES256`)** via Web Crypto (`src/webpush.ts`) for iOS 16.4+ Home Screen PWAs, Android PWAs, and Desktop browsers.
2. **Autonomous Failure Detection & Cloudflare Workers Observability** (opt-outable zero-PII client error beacons + 15-minute synthetic health checks across 19 upstreams: NOAA OpenGeo, IEM, Unidata NEXRAD Level III S3, RealEarth, EUMETSAT MTG-I1 Lightning, NWS, Open-Meteo, Open-Meteo Marine, Open-Meteo Air Quality, EPA AirNow, NOAA WPC Fronts, NOAA NDFD Snow/Ice, NOAA WPC QPF, AWC METARs, NOAA NHC Tropical, EOX, USGS, and NASA GIBS).
3. **Edge-Cached Live NOAA NDBC Buoy & Great Lakes C-MAN Feed (`GET /v1/buoys`)** parsing `latest_obs.txt` with a strict `512 KB` stream cap and 5-minute Cloudflare Edge Cache (`caches.default`) for browser CORS access with zero hammering of NOAA.
4. **Instant Local Cloudflare Tunnel Failover** (`local-server.mjs`) running the exact same compiled Worker bundle on Node.js 22+ `node:sqlite` if traffic ever outgrows Cloudflare's Free Plan.

---

## Architecture

- **Production Edge:** Cloudflare Worker `baric-api` on `https://baric-api.mike10010100.com` (`cloudflare.config.ts`, `nodejs_compat`)
- **Database:** Cloudflare D1 `baric-ops` (`schema.sql`), with five tables:
  - `push_subscriptions` — anonymous subscriptions (`sub_id` = truncated SHA-256 of endpoint), bounding box (`min_lat/max_lat/min_lon/max_lon`), watched places JSON (max 6), alert rules JSON, timezone offset, and failure counter.
  - `sent_notifications` — per-subscription alert deduplication keys with expiration timestamps.
  - `nws_point_zones` — 7-day cache of official NWS `county`, `forecastZone`, and `fireWeatherZone` URIs per ~5.5 km watched cell so zone-only alerts (`geometry: null`, e.g. Winter Storm, Blizzard, Hurricane, Tornado Watch, High Wind) match cleanly in one global NWS fetch.
  - `upstream_health` — latest synthetic probe status, latency, and consecutive failure counts per upstream provider.
  - `client_error_agg` — fingerprint-deduplicated zero-PII client error counts and timestamps (pruned hourly after 30 days).
- **Schedule (`*/5 * * * *`):**
  - Runs 5-minute spatially-grouped alert checks (1 global US NWS `alert,update` fetch covering both polygons and county/zone-only warnings with VTEC escalation detection, optional Canada ECCC active warning/watch fetch, plus deduplicated `0.1°` / ~10 km Open-Meteo 15-minute grid checks for rain/snow onset, gusts, and freeze).
  - Runs 15-minute synthetic upstream health probes across 19 feeds (`noaa-opengeo`, `iem-nexrad`, `unidata-level3-nst`, `realearth-ssec`, `eumetsat-mtg-li`, `nws-alerts`, `open-meteo`, `open-meteo-marine`, `open-meteo-aq`, `epa-airnow`, `noaa-wpc-fronts`, `noaa-ndfd-snow`, `noaa-ndfd-ice`, `noaa-wpc-qpf`, `awc-metars`, `noaa-nhc-tropical`, `eox-sentinel2`, `usgs-imagery`, `nasa-gibs`).
  - Prunes `client_error_agg` entries older than 30 days hourly. Each scheduled job runs in its own isolated `try/catch` block so partial failures never stall sibling jobs.
- **Observability:** Workers Logs (100% structured JSON), Traces (20% sampling), and Real-Time Issues enabled in `cloudflare.config.ts`.

---

## HTTP API Endpoints

| Method & Path | Body Cap | Purpose |
| --- | --- | --- |
| `GET /` · `GET /v1/health` | — | Operational health snapshot (`ok`, `pushConfigured`, `activePushSubscribers`, `upstreams`, `recentClientErrors24h`; cached 30 s, bootstraps initial probes on an empty DB). |
| `GET /v1/buoys` | — | Edge-cached (5 min) JSON snapshot of ~700+ live NOAA NDBC ocean & Great Lakes buoy / C-MAN observations (`fetchedAtMs`, `count`, `buoys`, parsed with `512 KB` stream cap). |
| `GET /v1/push/vapid-public-key` | — | Returns `{ publicKey }` for browser `PushManager.subscribe()` (cached 1 h; `503` if VAPID keys are unset). |
| `POST /v1/push/subscribe` | `16 KB` | Upserts an anonymous Web Push subscription, up to 6 watched places, alert rules, timezone offset, and units (`imperial` / `metric`). |
| `POST /v1/push/unsubscribe` | `2 KB` | Deletes a subscription and its `sent_notifications` dedupe rows by endpoint hash. |
| `POST /v1/push/test` | `4 KB` | Sends a real end-to-end encrypted test notification through APNs / FCM / Autopush / WNS to verify closed-app delivery. |
| `POST /v1/telemetry` | `2 KB` | Accepts anonymized zero-PII client/upstream error beacons (`202`), validates `kind`, strips control chars/query strings/coordinates, aggregates in `client_error_agg`, and logs to Workers Observability. |
| `POST /v1/ops/probe` | — | Triggers on-demand upstream health probes when `OPS_TOKEN` is set (`Authorization: Bearer <OPS_TOKEN>`; `403` when disabled, `401` on invalid token). |

---

## Typecheck & Build

From the repository root (uses **Rolldown** via `package.json`, no external bundler needed):

```bash
npm run typecheck:worker
npm run build:worker
```

`npm run build:worker` bundles `worker/src/index.ts` to `worker/dist/worker.mjs`.

---

## Environment Variables & Secrets

Store sensitive values (`VAPID_PRIVATE_JWK`, `ALERT_WEBHOOK_URL`, `OPS_TOKEN`) exclusively as Cloudflare Worker secrets (or runtime env vars for local failover) and never commit them to source control.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `VAPID_PUBLIC_KEY` | For push | — | Base64url uncompressed P-256 VAPID application server public key |
| `VAPID_PRIVATE_JWK` | For push | — | Secret JSON Web Key for ECDSA P-256 VAPID JWT signing |
| `VAPID_SUBJECT` | Optional | `mailto:alerts@baric.app` | VAPID `sub` contact URI |
| `ALERT_WEBHOOK_URL` | Optional | — | Secret HTTPS webhook URL (Discord, Slack, or ntfy) notified when any upstream fails ≥ 2 consecutive 15-minute health checks |
| `OPS_TOKEN` | Optional | — | Secret Bearer token enabling `POST /v1/ops/probe` |
| `MAX_PUSH_PER_TICK` | Optional | `24` (Worker) / `5000` (local) | Maximum Web Push sends per 5-minute cron tick |
| `MAX_WEATHER_CELLS_PER_TICK` | Optional | `8` (Worker) / `200` (local) | Maximum unique `0.1°` Open-Meteo grid cells fetched per 5-minute cron tick |
| `PORT` | Local only | `8787` | Local HTTP bind port on `127.0.0.1` (`local-server.mjs`) |
| `BARIC_DB_PATH` | Local only | `worker/baric-ops.sqlite` | SQLite database file path for `local-server.mjs` |

---

## Security & Privacy Notes

- **SSRF Protection & Push Endpoint Allowlist:** Web Push endpoints must be `https:` on port `443`, `≤ 1,024` characters, with no embedded credentials, a non-empty path, non-private/non-IP/non-local hostnames, and strictly on recognized browser push hosts (`fcm.googleapis.com`, `android.googleapis.com`, `push.apple.com` / `*.push.apple.com`, `push.services.mozilla.com` / `*.push.services.mozilla.com`, `notify.windows.com` / `*.notify.windows.com`, and `*.push.samsungosp.com`). Outbound sends cap plaintext at `3,800` bytes and enforce `redirect: 'manual'`. `ALERT_WEBHOOK_URL` is also validated against private/local hosts (`https:` on port `443`, no embedded credentials) with `redirect: 'manual'` and a 5 s timeout.
- **Cryptographic Key Verification:** Subscriber `p256dh` (65-byte uncompressed NIST P-256 point with `0x04` prefix) and `auth` (16-byte secret) keys are base64url-validated and verified via Web Crypto ECDH curve-point import before saving or dispatching test pushes.
- **CORS & Security Headers:** Strict origin allowlist (`https://baric.app`, `https://www.baric.app`, plus local `localhost` / `127.0.0.1` ports `5173` and `4173`); disallowed origins are omitted and rejected with `403` on `OPTIONS` preflight. All JSON responses include `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` by default (overridden only on public `/v1/health`, `/v1/buoys`, and `/v1/push/vapid-public-key`).
- **Payload Caps & Sanitization:** Per-endpoint stream-bounded JSON parsing returns `413` on overflow and `400` on invalid/non-object JSON (`local-server.mjs` adds a `32 KB` outer cap plus HTTP timeouts). All SQL is parameterized; coordinates (`lat ∈ [-85, 85]`, `lon ∈ [-180, 180]`), watched places (max 6), quiet hours, timezone offsets (`[-840, 840]`), and telemetry `kind` values (`js_error`, `unhandled_rejection`, `upstream_error`, `webgl_error`, `push_error`, `unknown`) are strictly validated and clamped.
- **Auth & Error Hygiene:** `OPS_TOKEN` uses constant-time SHA-256 comparison. Client responses on `/v1/push/test` and unhandled `500` errors return sanitized messages without leaking upstream bodies or internal stack traces.
- **Anonymous & Self-Pruning:** Zero user accounts, cookies, or tracking IDs. Subscriptions are keyed by a truncated SHA-256 hash of the endpoint URL and automatically pruned on `404`/`410` Gone responses or after 6 consecutive delivery failures.

---

## Switching to Local Cloudflare Tunnel Failover (Zero User Disruption)

Because the frontend always talks to `https://baric-api.mike10010100.com`:

1. Export your Cloudflare D1 SQLite backup (`push_subscriptions`) and keep the exact same `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_JWK`.
2. Build the ESM worker bundle and start the local Node.js 22+ server (automatically applies `worker/schema.sql` in WAL mode, runs the 5-minute cron loop with overlap protection, and handles `SIGINT`/`SIGTERM` cleanly):
   ```bash
   npm run build:worker
   VAPID_PUBLIC_KEY="..." VAPID_PRIVATE_JWK='...' node worker/local-server.mjs
   ```
3. Point `baric-api.mike10010100.com` in your Cloudflare Tunnel configuration to `http://127.0.0.1:8787`. All existing user Web Push subscriptions keep working with zero re-subscription.
