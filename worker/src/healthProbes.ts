import type { BaricWorkerEnv } from './index';
import { isValidWebhookUrl } from './sanitize';

interface ProbeTarget {
  id: string;
  url: string;
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface UpstreamProbeResult {
  provider: string;
  ok: boolean;
  status: number;
  latencyMs: number;
  detail: string;
}

interface DegradedProbe {
  provider: string;
  status: number;
  detail: string;
  consecutiveFails: number;
}

export const UPSTREAM_PROBES: readonly ProbeTarget[] = [
  {
    id: 'noaa-opengeo',
    url: 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?service=WMS&version=1.3.0&request=GetCapabilities',
    method: 'HEAD',
  },
  {
    id: 'iem-nexrad',
    url: 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/4/4/6.png',
    method: 'HEAD',
  },
  {
    id: 'unidata-level3-nst',
    url: 'https://unidata-nexrad-level3.s3.amazonaws.com/?list-type=2&prefix=TLX_NST_&max-keys=1',
    method: 'GET',
  },
  {
    id: 'realearth-ssec',
    url: 'https://realearth.ssec.wisc.edu/api/times?products=globalir,G19-ABI-CONUS-geo-color',
    method: 'GET',
  },
  {
    id: 'eumetsat-mtg-li',
    url: 'https://view.eumetsat.int/geoserver/mtg_fd/li_afa/ows?service=WMS&version=1.3.0&request=GetCapabilities',
    method: 'HEAD',
  },
  {
    id: 'nws-alerts',
    url: 'https://api.weather.gov/alerts/active/count',
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'BaricWeatherOps/1.0 (https://baric.app, alerts@baric.app)',
    },
  },
  {
    id: 'open-meteo',
    url: 'https://api.open-meteo.com/v1/forecast?latitude=40.71&longitude=-74.01&current=temperature_2m',
    method: 'GET',
  },
  {
    id: 'open-meteo-marine',
    url: 'https://marine-api.open-meteo.com/v1/marine?latitude=40.25&longitude=-73.16&current=wave_height,sea_surface_temperature',
    method: 'GET',
  },
  {
    id: 'open-meteo-aq',
    url: 'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=34.05&longitude=-118.24&current=us_aqi,uv_index',
    method: 'GET',
  },
  {
    id: 'epa-airnow',
    url: 'https://services.arcgis.com/cJ9YHowT8TU7DUyn/arcgis/rest/services/Air_Now_Monitor_Data_Public/FeatureServer/0?f=json',
    method: 'GET',
    timeoutMs: 12_000,
  },
  {
    id: 'noaa-wpc-fronts',
    url: 'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/natl_fcst_wx_chart/MapServer/0/query?where=1%3D1&returnCountOnly=true&f=json',
    method: 'GET',
  },
  {
    id: 'noaa-ndfd-snow',
    url: 'https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/NDFD_SnowFall_v1/FeatureServer/2?f=json',
    method: 'GET',
  },
  {
    id: 'noaa-ndfd-ice',
    url: 'https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/NDFD_Ice_v1/FeatureServer/2?f=json',
    method: 'GET',
  },
  {
    id: 'noaa-wpc-qpf',
    url: 'https://mapservices.weather.noaa.gov/vector/rest/services/precip/wpc_qpf/MapServer?f=json',
    method: 'HEAD',
  },
  {
    id: 'awc-metars',
    url: 'https://aviationweather.gov/api/data/metar?ids=KJFK&format=json',
    method: 'GET',
  },
  {
    id: 'noaa-nhc-tropical',
    url: 'https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/NHC_tropical_weather/MapServer?f=json',
    method: 'HEAD',
  },
  {
    id: 'eox-sentinel2',
    url: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/GoogleMapsCompatible/4/4/6.jpg',
    method: 'HEAD',
  },
  {
    id: 'usgs-imagery',
    url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/10/385/301',
    method: 'HEAD',
  },
  {
    id: 'nasa-gibs',
    url: 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/GoogleMapsCompatible_Level8/4/4/6.png',
    method: 'HEAD',
  },
];

async function probeSingleUpstream(probe: ProbeTarget): Promise<UpstreamProbeResult> {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), probe.timeoutMs ?? 10_000);
  try {
    const res = await fetch(probe.url, {
      method: probe.method ?? 'HEAD',
      headers: {
        'User-Agent': 'BaricWeatherOps/1.0 (https://baric.app, alerts@baric.app)',
        ...probe.headers,
      },
      signal: ctrl.signal,
    });
    // Consume/cancel body promptly to avoid leaking connections
    await res.body?.cancel().catch(() => {});
    const ok = res.status >= 200 && res.status < 400;
    return {
      provider: probe.id,
      ok,
      status: res.status,
      latencyMs: Date.now() - t0,
      detail: ok ? 'ok' : `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      provider: probe.id,
      ok: false,
      status: 0,
      latencyMs: Date.now() - t0,
      detail: err instanceof Error ? err.message.slice(0, 120) : 'fetch_error',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function persistProbeResult(
  env: BaricWorkerEnv,
  r: UpstreamProbeResult,
  nextFails: number,
  now: number,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO upstream_health (provider, ok, status_code, latency_ms, detail, consecutive_fails, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         ok = excluded.ok,
         status_code = excluded.status_code,
         latency_ms = excluded.latency_ms,
         detail = excluded.detail,
         consecutive_fails = excluded.consecutive_fails,
         checked_at = excluded.checked_at`,
    )
      .bind(r.provider, r.ok ? 1 : 0, r.status, r.latencyMs, r.detail, nextFails, now)
      .run();
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'upstream_health_db_write_error',
        provider: r.provider,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

async function notifySustainedOutage(
  webhookUrl: string | undefined,
  degraded: DegradedProbe[],
): Promise<void> {
  const sustained = degraded.filter((d) => d.consecutiveFails >= 2);
  if (!webhookUrl || !isValidWebhookUrl(webhookUrl) || sustained.length === 0) return;

  const summary = sustained
    .map((s) => `${s.provider} (${s.detail}, fails=${s.consecutiveFails})`)
    .join(', ');
  const whCtrl = new AbortController();
  const whTimer = setTimeout(() => whCtrl.abort(), 5000);
  try {
    const whRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `[Baric Ops] Upstream outage detected: ${summary}`,
        text: `[Baric Ops] Upstream outage detected: ${summary}`,
        event: 'upstream_health_degraded',
        sustained,
      }),
      redirect: 'manual',
      signal: whCtrl.signal,
    });
    await whRes.body?.cancel().catch(() => {});
  } catch {
    // Never allow webhook alert outage to break health probes
  } finally {
    clearTimeout(whTimer);
  }
}

export async function runUpstreamHealthProbes(env: BaricWorkerEnv): Promise<UpstreamProbeResult[]> {
  const now = Date.now();
  const prevRows = await env.DB.prepare(
    'SELECT provider, consecutive_fails FROM upstream_health',
  ).all<{ provider: string; consecutive_fails: number }>();
  const prevFails = new Map<string, number>();
  for (const r of prevRows.results ?? []) {
    prevFails.set(r.provider, r.consecutive_fails);
  }

  const results = await Promise.all(UPSTREAM_PROBES.map(probeSingleUpstream));
  const degraded: DegradedProbe[] = [];

  await Promise.all(
    results.map(async (r) => {
      const nextFails = r.ok ? 0 : (prevFails.get(r.provider) ?? 0) + 1;
      await persistProbeResult(env, r, nextFails, now);
      if (!r.ok) {
        degraded.push({
          provider: r.provider,
          status: r.status,
          detail: r.detail,
          consecutiveFails: nextFails,
        });
      }
    }),
  );

  if (degraded.length > 0) {
    // Emits structured ERROR log into Cloudflare Workers Observability Logs & Real-Time Issues!
    console.error(
      JSON.stringify({
        event: 'upstream_health_degraded',
        degradedCount: degraded.length,
        degraded,
        checkedAt: now,
      }),
    );
    await notifySustainedOutage(env.ALERT_WEBHOOK_URL, degraded);
  } else {
    console.log(
      JSON.stringify({
        event: 'upstream_health_ok',
        checked: results.length,
        maxLatencyMs: results.length > 0 ? Math.max(...results.map((r) => r.latencyMs)) : 0,
      }),
    );
  }

  return results;
}
