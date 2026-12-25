# Baric Ops & Closed-App Push Worker (`baric-api`)

Zero-dependency TypeScript backend powering:
1. **Closed-App Web Push (RFC 8291 `aes128gcm` + RFC 8292 VAPID `ES256`)** for iOS 16.4+ Homescreen PWAs, Android PWAs, and Desktop browsers.
2. **Autonomous Failure Detection & Cloudflare Workers Observability** (structured JSON client error beacons + 15-minute synthetic health checks across NOAA, IEM, RealEarth, NWS, Open-Meteo, EOX, USGS, and NASA GIBS).
3. **Instant Local Cloudflare Tunnel Failover** (`local-server.mjs`) running the exact same code on Node.js 22+ `node:sqlite` if traffic ever outgrows Cloudflare's Free Plan (100k req/day).

## Architecture
- **Production Edge**: Cloudflare Worker `baric-api` on `https://baric-api.mike10010100.com`
- **Database**: Cloudflare D1 `baric-ops` (`schema.sql`)
- **Schedule**: `*/5 * * * *` (5-min spatially-grouped alert checks + 15-min upstream health probes)
- **Observability**: Workers Logs (100% structured JSON), Traces (20% sampling), and Real-Time Issues enabled on the Cloudflare Free Plan (`500 MB/day`, 7-day retention).

## Switching to Local Cloudflare Tunnel (Zero User Disruption)
Because the frontend always talks to `https://baric-api.mike10010100.com`:
1. Export your D1 SQLite backup (`push_subscriptions`) and keep the exact same `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_JWK`.
2. Build and start the local Node 22+ server:
   ```bash
   npx esbuild worker/src/index.ts --bundle --format=esm --platform=neutral --outfile=worker/dist/worker.mjs
   VAPID_PUBLIC_KEY="..." VAPID_PRIVATE_JWK='...' node worker/local-server.mjs
   ```
3. Point `baric-api.mike10010100.com` in your existing Cloudflare Tunnel config to `http://127.0.0.1:8787`. All existing user Web Push subscriptions keep working with zero re-subscription!

## Optional Autonomous Webhook Alerts
Add an `ALERT_WEBHOOK_URL` secret (Discord, Slack, or ntfy webhook) to `baric-api` to get pinged automatically whenever any upstream weather provider fails 2 consecutive 15-minute health checks.
