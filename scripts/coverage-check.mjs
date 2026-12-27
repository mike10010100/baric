import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Tiered V8 Test Coverage Reporter & Regression Ratchet.
 *
 * Reads `coverage/coverage-summary.json` produced by `npm run test:coverage` and enforces
 * separate floors for:
 *   1. Overall repository line coverage (includes browser-only WebGL2 shaders & React JSX)
 *   2. Core pure-logic line coverage (Cloudflare Worker, weather/radar providers, NEXRAD
 *      binary/math engines, and shared utils — excluding GPU layers, Web Worker entrypoints,
 *      and browser MediaRecorder utilities)
 *   3. Worker backend (`worker/src/**`) and provider engine (`src/providers/**`) floors
 *
 * When `GITHUB_STEP_SUMMARY` is set, appends a formatted Markdown breakdown table for PRs.
 *
 * Usage:
 *   node scripts/coverage-check.mjs           # Print breakdown + write GitHub summary
 *   node scripts/coverage-check.mjs --check   # Also enforce ratchet floors in CI
 */

const CHECK_MODE = process.argv.includes('--check');

const FLOORS = {
  overallLinesPct: 40.0,
  coreLogicLinesPct: 86.0,
  providersLinesPct: 86.0,
  workerLinesPct: 75.0,
};

const summaryPath = resolve(process.cwd(), 'coverage', 'coverage-summary.json');
const raw = JSON.parse(readFileSync(summaryPath, 'utf8'));
const total = raw.total;

function normalizeRelPath(absPath) {
  const normalized = absPath.replaceAll('\\', '/');
  const root = process.cwd().replaceAll('\\', '/').replace(/\/$/, '') + '/';
  return normalized.startsWith(root) ? normalized.slice(root.length) : normalized;
}

function isCoreLogicFile(rel) {
  if (rel.startsWith('worker/src/')) return true;
  if (rel.startsWith('src/providers/') && !rel.endsWith('Worker.ts')) return true;
  if (rel.startsWith('src/utils/') && rel !== 'src/utils/stormClipExporter.ts') return true;
  if (rel.startsWith('src/nexrad/') && !rel.endsWith('Layer.ts') && !rel.endsWith('Worker.ts')) {
    return true;
  }
  return false;
}

function aggregate(predicate) {
  let covered = 0;
  let count = 0;
  let files = 0;
  for (const [file, metrics] of Object.entries(raw)) {
    if (file === 'total') continue;
    const rel = normalizeRelPath(file);
    if (!predicate(rel)) continue;
    covered += metrics.lines.covered;
    count += metrics.lines.total;
    files += 1;
  }
  const pct = count > 0 ? (covered / count) * 100 : 100;
  return { covered, total: count, files, pct };
}

const coreLogic = aggregate(isCoreLogicFile);
const providers = aggregate(
  (rel) => rel.startsWith('src/providers/') && !rel.endsWith('Worker.ts'),
);
const nexradPure = aggregate(
  (rel) => rel.startsWith('src/nexrad/') && !rel.endsWith('Layer.ts') && !rel.endsWith('Worker.ts'),
);
const worker = aggregate((rel) => rel.startsWith('worker/src/'));
const utilsPure = aggregate(
  (rel) => rel.startsWith('src/utils/') && rel !== 'src/utils/stormClipExporter.ts',
);

console.log('Baric V8 Coverage Audit:');
console.log(
  `  Overall Repo      : ${total.lines.pct.toFixed(2)}% lines (${total.lines.covered}/${total.lines.total}) | ${total.statements.pct.toFixed(2)}% stmts | ${total.branches.pct.toFixed(2)}% branches | ${total.functions.pct.toFixed(2)}% funcs  [floor >= ${FLOORS.overallLinesPct}%]`,
);
console.log(
  `  Core Pure Logic   : ${coreLogic.pct.toFixed(2)}% lines (${coreLogic.covered}/${coreLogic.total} across ${coreLogic.files} files)  [floor >= ${FLOORS.coreLogicLinesPct}%]`,
);
console.log(
  `    ├─ src/providers: ${providers.pct.toFixed(2)}% lines (${providers.covered}/${providers.total})  [floor >= ${FLOORS.providersLinesPct}%]`,
);
console.log(
  `    ├─ src/nexrad   : ${nexradPure.pct.toFixed(2)}% lines (${nexradPure.covered}/${nexradPure.total})`,
);
console.log(
  `    ├─ worker/src   : ${worker.pct.toFixed(2)}% lines (${worker.covered}/${worker.total})  [floor >= ${FLOORS.workerLinesPct}%]`,
);
console.log(
  `    └─ src/utils    : ${utilsPure.pct.toFixed(2)}% lines (${utilsPure.covered}/${utilsPure.total})`,
);

if (process.env.GITHUB_STEP_SUMMARY) {
  const md = [
    '### Test Coverage Summary',
    '| Scope | Covered | Total | Lines % | Floor |',
    '| --- | ---: | ---: | ---: | ---: |',
    `| **Core Pure Logic** (\`${coreLogic.files}\` files) | ${coreLogic.covered} | ${coreLogic.total} | **${coreLogic.pct.toFixed(2)}%** | >= ${FLOORS.coreLogicLinesPct}% |`,
    `| ` +
      '`src/providers/` (pure)' +
      ` | ${providers.covered} | ${providers.total} | ${providers.pct.toFixed(2)}% | >= ${FLOORS.providersLinesPct}% |`,
    `| ` +
      '`src/nexrad/` (pure)' +
      ` | ${nexradPure.covered} | ${nexradPure.total} | ${nexradPure.pct.toFixed(2)}% | — |`,
    `| ` +
      '`worker/src/`' +
      ` | ${worker.covered} | ${worker.total} | ${worker.pct.toFixed(2)}% | >= ${FLOORS.workerLinesPct}% |`,
    `| ` +
      '`src/utils/` (pure)' +
      ` | ${utilsPure.covered} | ${utilsPure.total} | ${utilsPure.pct.toFixed(2)}% | — |`,
    `| **Overall Repo** (incl. WebGL2 & JSX) | ${total.lines.covered} | ${total.lines.total} | **${total.lines.pct.toFixed(2)}%** | >= ${FLOORS.overallLinesPct}% |`,
    '',
    `Overall metrics — Statements: **${total.statements.pct}%** · Branches: **${total.branches.pct}%** · Functions: **${total.functions.pct}%** · Lines: **${total.lines.pct}%**`,
    '',
  ].join('\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}

if (CHECK_MODE) {
  const failures = [];
  if (total.lines.pct < FLOORS.overallLinesPct) {
    failures.push(
      `Overall line coverage (${total.lines.pct.toFixed(2)}%) fell below floor (${FLOORS.overallLinesPct}%)`,
    );
  }
  if (coreLogic.pct < FLOORS.coreLogicLinesPct) {
    failures.push(
      `Core pure-logic line coverage (${coreLogic.pct.toFixed(2)}%) fell below floor (${FLOORS.coreLogicLinesPct}%)`,
    );
  }
  if (providers.pct < FLOORS.providersLinesPct) {
    failures.push(
      `src/providers/ line coverage (${providers.pct.toFixed(2)}%) fell below floor (${FLOORS.providersLinesPct}%)`,
    );
  }
  if (worker.pct < FLOORS.workerLinesPct) {
    failures.push(
      `worker/src/ line coverage (${worker.pct.toFixed(2)}%) fell below floor (${FLOORS.workerLinesPct}%)`,
    );
  }
  if (failures.length > 0) {
    console.error('\nFAIL — Test coverage regressed below ratchet floor:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('\nPASS — Overall and core pure-logic coverage meet all ratchet floors.');
}
