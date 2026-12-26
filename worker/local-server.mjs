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
const parsedPort = Number(process.env.PORT ?? '8787');
const PORT =
  Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 8787;
const DB_PATH = process.env.BARIC_DB_PATH ?? path.join(__dirname, 'baric-ops.sqlite');
// Slightly above Worker's 16 KB body limit so Worker can still return CORS-aware 413 responses
// while protecting the Node failover server from large-body memory exhaustion.
const MAX_LOCAL_BODY_BYTES = 32_768;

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

function sendJsonError(res, status, message) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ error: message }));
}

function buildSanitizedHeaders(rawHeaders) {
  const headers = new Headers();
  for (const [key, val] of Object.entries(rawHeaders)) {
    if (val === undefined) continue;
    try {
      if (Array.isArray(val)) {
        for (const item of val) headers.append(key, item);
      } else {
        headers.set(key, val);
      }
    } catch {
      // Ignore malformed inbound headers
    }
  }
  return headers;
}

const server = http.createServer(async (req, res) => {
  try {
    const rawPath = typeof req.url === 'string' && req.url.startsWith('/') ? req.url : '/';
    let url;
    try {
      url = new URL(rawPath, `http://127.0.0.1:${PORT}`).toString();
    } catch {
      sendJsonError(res, 400, 'Invalid request URL');
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    let body;

    if (hasBody) {
      const clHeader = req.headers['content-length'];
      if (clHeader !== undefined) {
        const cl = Number(clHeader);
        if (!Number.isFinite(cl) || cl < 0) {
          sendJsonError(res, 400, 'Invalid Content-Length');
          return;
        }
        if (cl > MAX_LOCAL_BODY_BYTES) {
          res.setHeader('Connection', 'close');
          sendJsonError(res, 413, 'Payload too large');
          req.resume();
          return;
        }
      }

      const chunks = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_LOCAL_BODY_BYTES) {
          res.setHeader('Connection', 'close');
          sendJsonError(res, 413, 'Payload too large');
          req.resume();
          return;
        }
        chunks.push(buf);
      }
      if (chunks.length > 0) {
        body = Buffer.concat(chunks);
      }
    }

    const request = new Request(url, {
      method,
      headers: buildSanitizedHeaders(req.headers),
      body,
    });

    const pending = [];
    const reqCtx = {
      waitUntil(promise) {
        pending.push(
          Promise.resolve(promise).catch((err) => {
            console.error(
              JSON.stringify({
                event: 'local_waitUntil_error',
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }),
        );
      },
    };

    const response = await worker.fetch(request, env, reqCtx);
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
    if (pending.length > 0) {
      void Promise.allSettled(pending);
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'local_http_error',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    sendJsonError(res, 500, 'Internal server error');
  }
});

server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;

server.on('error', (err) => {
  console.error(
    JSON.stringify({
      event: 'local_server_error',
      error: err instanceof Error ? err.message : String(err),
    }),
  );
});

let cronRunning = false;
async function runScheduledTick() {
  if (cronRunning) return;
  cronRunning = true;
  const pending = [];
  const cronCtx = {
    waitUntil(promise) {
      pending.push(
        Promise.resolve(promise).catch((err) => {
          console.error(
            JSON.stringify({
              event: 'local_cron_task_error',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }),
      );
    },
  };
  try {
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *' }, env, cronCtx);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'local_cron_error',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  } finally {
    cronRunning = false;
  }
}

let cronTimer = null;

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
  void runScheduledTick();
  cronTimer = setInterval(() => {
    void runScheduledTick();
  }, 5 * 60 * 1000);
});

function shutdown(signal) {
  console.log(JSON.stringify({ event: 'baric_local_server_shutdown', signal }));
  if (cronTimer) {
    clearInterval(cronTimer);
    cronTimer = null;
  }
  server.close(() => {
    try {
      sqlite.close();
    } catch {
      // Ignore close errors on exit
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
