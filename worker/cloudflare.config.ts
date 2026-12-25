/**
 * Cloudflare Worker configuration for `baric-api` (baric-api.mike10010100.com).
 * Secrets (`VAPID_PRIVATE_JWK`, optional `ALERT_WEBHOOK_URL`) are stored exclusively
 * as Cloudflare Worker secrets and NEVER committed to source control.
 */
export default {
  name: 'baric-api',
  main: 'src/index.ts',
  compatibility_date: '2026-12-25',
  compatibility_flags: ['nodejs_compat'],
  observability: {
    enabled: true,
    head_sampling_rate: 1,
    logs: {
      enabled: true,
      invocation_logs: true,
      persist: true,
      head_sampling_rate: 1,
    },
    traces: {
      enabled: true,
      persist: true,
      head_sampling_rate: 0.2,
    },
    issues: {
      enabled: true,
    },
  },
  d1_databases: [
    {
      binding: 'DB',
      database_name: 'baric-ops',
      database_id: 'abad674b-ce3f-4311-93bb-5a003b1dc6a3',
    },
  ],
  triggers: {
    crons: ['*/5 * * * *'],
  },
  routes: [
    {
      pattern: 'baric-api.mike10010100.com',
      custom_domain: true,
    },
  ],
} as const;
