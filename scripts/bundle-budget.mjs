import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * Automated Cold-Load Bundle Budget & Lazy-Boundary Regression Gate.
 *
 * Enforces hard ceilings on Baric's cold-load JS/CSS entry bundles and guarantees
 * that heavy on-demand meteorological providers and WebGL2 layers never leak back
 * into `dist/assets/index-*.js` or `<link rel="modulepreload">` in `dist/index.html`.
 */

const DIST_DIR = resolve(process.cwd(), 'dist');
const ASSETS_DIR = resolve(DIST_DIR, 'assets');

const BUDGETS = {
  entryJsRawKb: 455,
  entryJsGzipKb: 142,
  entryCssRawKb: 165,
  entryCssGzipKb: 31,
};

const LAZY_ONLY_PRELOAD_PREFIXES = [
  'satellite-',
  'GpuSatelliteLayer-',
  'marine-',
  'temperature-',
  'lightning-',
  'echoTops-',
  'stormTracks-',
  'nstParser-',
  'airQuality-',
  'precipAccum-',
  'winterForecast-',
  'winterForecastOverlays-',
  'snotel-',
  'snotelOverlays-',
  'tropicalCyclones-',
  'LocationDrawer-',
  'ProDock-',
  'SettingsPopover-',
  'MobileLayersSheet-',
  'AlertCenterPanel-',
  'StormReliefLayer-',
  'StormColumns3DLayer-',
  'WindParticleLayer-',
  'WaveHeightLayer-',
  'TemperatureLayer-',
  'AirQualityLayer-',
  'PrecipAccumLayer-',
  'VolumetricRadarLayer-',
  'PolarRadarLayer-',
  'TripPlannerPanel-',
  'StormClipPanel-',
];

const FORBIDDEN_IN_ENTRY_JS = [
  { label: 'providers/marine.ts', needle: 'marine-api.open-meteo.com' },
  { label: 'providers/satellite.ts', needle: 'G19-ABI-CONUS-geo-color' },
  { label: 'providers/lightning.ts', needle: 'view.eumetsat.int' },
  { label: 'nexrad/nstParser.ts', needle: 'unidata-nexrad-level3' },
  { label: 'providers/stormTracks.ts', needle: 'nexrad_attr.geojson' },
  { label: 'providers/airQuality.ts', needle: 'air-quality-api.open-meteo.com' },
  { label: 'providers/precipAccum.ts', needle: 'mrms_p24h' },
  { label: 'providers/winterForecast.ts', needle: 'NDFD_SnowFall_v1' },
  { label: 'providers/snotel.ts', needle: 'awdbRestApi' },
  { label: 'providers/tropicalCyclones.ts', needle: 'NHC_tropical_weather' },
];

function kb(bytes) {
  return bytes / 1024;
}

function fmtKb(bytes) {
  return `${kb(bytes).toFixed(2)} kB`;
}

const files = readdirSync(ASSETS_DIR);
const entryJsName = files.find((f) => /^index-[A-Za-z0-9_-]+\.js$/.test(f));
const entryCssName = files.find((f) => /^index-[A-Za-z0-9_-]+\.css$/.test(f));

if (!entryJsName || !entryCssName) {
  console.error('FAIL — Missing dist/assets/index-*.js or index-*.css. Run `npm run build` first.');
  process.exit(1);
}

const entryJsPath = resolve(ASSETS_DIR, entryJsName);
const entryCssPath = resolve(ASSETS_DIR, entryCssName);
const entryJsBuf = readFileSync(entryJsPath);
const entryCssBuf = readFileSync(entryCssPath);
const entryJsGzip = gzipSync(entryJsBuf, { level: 9 }).byteLength;
const entryCssGzip = gzipSync(entryCssBuf, { level: 9 }).byteLength;

console.log('Baric Cold-Load Bundle Budget Audit:');
console.log(
  `  Entry JS  (${entryJsName}): ${fmtKb(entryJsBuf.byteLength)} raw (limit ${BUDGETS.entryJsRawKb} kB) | ${fmtKb(entryJsGzip)} gzip (limit ${BUDGETS.entryJsGzipKb} kB)`,
);
console.log(
  `  Entry CSS (${entryCssName}): ${fmtKb(entryCssBuf.byteLength)} raw (limit ${BUDGETS.entryCssRawKb} kB) | ${fmtKb(entryCssGzip)} gzip (limit ${BUDGETS.entryCssGzipKb} kB)`,
);

const failures = [];

if (kb(entryJsBuf.byteLength) > BUDGETS.entryJsRawKb) {
  failures.push(
    `Entry JS raw size (${fmtKb(entryJsBuf.byteLength)}) exceeds budget (${BUDGETS.entryJsRawKb} kB)`,
  );
}
if (kb(entryJsGzip) > BUDGETS.entryJsGzipKb) {
  failures.push(
    `Entry JS gzip size (${fmtKb(entryJsGzip)}) exceeds budget (${BUDGETS.entryJsGzipKb} kB)`,
  );
}
if (kb(entryCssBuf.byteLength) > BUDGETS.entryCssRawKb) {
  failures.push(
    `Entry CSS raw size (${fmtKb(entryCssBuf.byteLength)}) exceeds budget (${BUDGETS.entryCssRawKb} kB)`,
  );
}
if (kb(entryCssGzip) > BUDGETS.entryCssGzipKb) {
  failures.push(
    `Entry CSS gzip size (${fmtKb(entryCssGzip)}) exceeds budget (${BUDGETS.entryCssGzipKb} kB)`,
  );
}

const entryJsText = entryJsBuf.toString('utf8');
for (const { label, needle } of FORBIDDEN_IN_ENTRY_JS) {
  if (entryJsText.includes(needle)) {
    failures.push(`Lazy-only module leaked into ${entryJsName}: ${label} (matched "${needle}")`);
  }
}

const indexHtml = readFileSync(resolve(DIST_DIR, 'index.html'), 'utf8');
const preloads = [...indexHtml.matchAll(/(?:href|src)="\.\/assets\/([^"]+)"/g)].map((m) => m[1]);
for (const asset of preloads) {
  if (LAZY_ONLY_PRELOAD_PREFIXES.some((prefix) => asset.startsWith(prefix))) {
    failures.push(`dist/index.html eagerly preloads lazy-only chunk: ${asset}`);
  }
}

const workerBundlePath = resolve(process.cwd(), 'worker', 'dist', 'worker.mjs');
try {
  const workerSize = statSync(workerBundlePath).size;
  console.log(`  Worker JS (worker/dist/worker.mjs): ${fmtKb(workerSize)} raw (limit 120 kB)`);
  if (kb(workerSize) > 120) {
    failures.push(`Worker bundle (${fmtKb(workerSize)}) exceeds 120 kB budget`);
  }
} catch {
  // Worker bundle checked when present via build:worker
}

if (failures.length > 0) {
  console.error('\nFAIL — Bundle budget regression detected:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log('\nPASS — Cold-load bundle sizes and lazy-chunk boundaries within budget.');
