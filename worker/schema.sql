-- Baric Ops & Closed-App Web Push Schema (Cloudflare D1 & Local Node SQLite)

CREATE TABLE IF NOT EXISTS push_subscriptions (
  sub_id TEXT PRIMARY KEY,
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  tz_offset_min INTEGER NOT NULL DEFAULT 0,
  units TEXT NOT NULL DEFAULT 'imperial',
  places_json TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  min_lat REAL NOT NULL,
  max_lat REAL NOT NULL,
  min_lon REAL NOT NULL,
  max_lon REAL NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subs_bbox ON push_subscriptions(min_lat, max_lat, min_lon, max_lon);

CREATE TABLE IF NOT EXISTS sent_notifications (
  sub_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (sub_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_sent_exp ON sent_notifications(expires_at);

CREATE TABLE IF NOT EXISTS upstream_health (
  provider TEXT PRIMARY KEY,
  ok INTEGER NOT NULL,
  status_code INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  detail TEXT,
  consecutive_fails INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS client_error_agg (
  fingerprint TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  provider TEXT,
  message TEXT NOT NULL,
  app_version TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_err_last_seen ON client_error_agg(last_seen);

CREATE TABLE IF NOT EXISTS nws_point_zones (
  cell_key TEXT PRIMARY KEY,
  zones_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
