/**
 * Local Node.js 22+ Drop-In Failover Server for `baric-api` behind a Cloudflare Tunnel!
 *
 * Uses Node's built-in `node:sqlite` + `node:http` with zero external database dependencies,
 * executing the EXACT same Worker handler (`dist/worker.mjs`) and 5-minute Cron scheduler.
 *
 * Usage:
 *   1. Build worker bundle:  npm run build:worker
 *   2. Set env vars:         VAPID_PUBLIC_KEY=... VAPID_PRIVATE_JWK='...' node worker/local-server.mjs
 *   3. Point Cloudflare Tunnel hostname `baric-api.mike10010100.com` -> http://127.0.0.1:8787
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './dist/worker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? '8787');
const DB_PATH = process.env.BARIC_DB_PATH ?? path.join(__dirname, 'baric-ops.sqlite');

// Open local SQLite DB and apply schema.sql idempotently
const sqlite = new DatabaseSync(DB_PATH);
sqlite.exec('PRAGMA journal_mode = WAL;');
sqlite.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

// Lightweight D1-compatible adapter over Node's built-in DatabaseSync
const localD1 = {
  prepare(sql) {
    const stmt = sqlite.prepare(sql);
    let bound = [];
    const api = {
      bind(...values) {
        bound = values;
        return api;
      },
      async all() {
        return { results: stmt.all(...bound) };
      },
      async first() {
        return stmt.get(...bound) ?? null;
      },
      async run() {
        stmt.run(...bound);
        return { success: true };
      },
    };
    return api;
  },
};

const env = {
  DB: localD1,
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY ?? '',
  VAPID_PRIVATE_JWK: process.env.VAPID_PRIVATE_JWK ?? '',
  VAPID_SUBJECT: process.env.VAPID_SUBJECT ?? 'mailto:alerts@baric.app',
  ALERT_WEBHOOK_URL: process.env.ALERT_WEBHOOK_URL ?? '',
  OPS_TOKEN: process.env.OPS_TOKEN ?? '',
  // Local tunnel mode has no 50-subrequest Worker ceiling — crank limits way up!
  MAX_PUSH_PER_TICK: process.env.MAX_PUSH_PER_TICK ?? '5000',
  MAX_WEATHER_CELLS_PER_TICK: process.env.MAX_WEATHER_CELLS_PER_TICK ?? '200',
};

const ctx = {
  waitUntil(promise) {
    Promise.resolve(promise).catch((err) => {
      console.error(JSON.stringify({ event: 'local_waitUntil_error', error: String(err) }));
    });
  },
};

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || `127.0.0.1:${PORT}`;
    const url = `http://${host}${req.url || '/'}`;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body =
      req.method === 'GET' || req.method === 'HEAD' || chunks.length === 0
        ? undefined
        : Buffer.concat(chunks);

    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body,
    });
    const response = await worker.fetch(request, env, ctx);
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
  } catch (err) {
    console.error(JSON.stringify({ event: 'local_http_error', error: String(err) }));
    res.statusCode = 500;
    res.end(JSON.stringify({ error: 'Internal server error' }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    JSON.stringify({
      event: 'baric_local_server_started',
      url: `http://127.0.0.1:${PORT}`,
      dbPath: DB_PATH,
      pushConfigured: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK),
    }),
  );
  // Run initial health probe + cron tick on startup, then every 5 minutes
  void worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *' }, env, ctx);
  setInterval(() => {
    void worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *' }, env, ctx);
  }, 5 * 60 * 1000);
});
