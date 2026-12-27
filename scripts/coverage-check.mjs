import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Tiered V8 Test Coverage Reporter & Line + Branch Regression Ratchet.
 *
 * Reads `coverage/coverage-summary.json` produced by `npm run test:coverage` and enforces
 * separate line & branch floors for:
 *   1. Overall repository coverage (includes browser-only WebGL2 shaders & React JSX)
 *   2. Core pure-logic coverage (Cloudflare Worker, weather/radar providers, NEXRAD
 *      binary/math engines, and shared utils — excluding GPU layers, Web Worker entrypoints,
 *      and browser MediaRecorder utilities)
 *   3. Worker backend (`worker/src/**`) and provider engine (`src/providers/**`) floors
 *
 * When `GITHUB_STEP_SUMMARY` is set, appends a formatted Markdown breakdown table for PRs.
 *
 * Usage:
 *   node scripts/coverage-check.mjs           # Print breakdown + write GitHub summary
 *   node scripts/coverage-check.mjs --check   # Also enforce line + branch ratchet floors in CI
 */

const CHECK_MODE = process.argv.includes('--check');

const FLOORS = {
  overallLinesPct: 43.0,
  overallBranchesPct: 40.0,
  coreLogicLinesPct: 92.0,
  coreLogicBranchesPct: 83.0,
  providersLinesPct: 92.0,
  providersBranchesPct: 81.0,
  workerLinesPct: 95.0,
  workerBranchesPct: 92.0,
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
  let linesCovered = 0;
  let linesTotal = 0;
  let branchesCovered = 0;
  let branchesTotal = 0;
  let files = 0;
  for (const [file, metrics] of Object.entries(raw)) {
    if (file === 'total') continue;
    const rel = normalizeRelPath(file);
    if (!predicate(rel)) continue;
    linesCovered += metrics.lines.covered;
    linesTotal += metrics.lines.total;
    branchesCovered += metrics.branches.covered;
    branchesTotal += metrics.branches.total;
    files += 1;
  }
  const linesPct = linesTotal > 0 ? (linesCovered / linesTotal) * 100 : 100;
  const branchesPct = branchesTotal > 0 ? (branchesCovered / branchesTotal) * 100 : 100;
  return {
    linesCovered,
    linesTotal,
    linesPct,
    branchesCovered,
    branchesTotal,
    branchesPct,
    files,
  };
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

console.log('Baric V8 Coverage Audit (Lines & Branches):');
console.log(
  `  Overall Repo      : ${total.lines.pct.toFixed(2)}% lines (${total.lines.covered}/${total.lines.total}) [>= ${FLOORS.overallLinesPct}%] | ${total.branches.pct.toFixed(2)}% branches (${total.branches.covered}/${total.branches.total}) [>= ${FLOORS.overallBranchesPct}%]`,
);
console.log(
  `  Core Pure Logic   : ${coreLogic.linesPct.toFixed(2)}% lines (${coreLogic.linesCovered}/${coreLogic.linesTotal}) [>= ${FLOORS.coreLogicLinesPct}%] | ${coreLogic.branchesPct.toFixed(2)}% branches (${coreLogic.branchesCovered}/${coreLogic.branchesTotal}) [>= ${FLOORS.coreLogicBranchesPct}%] (${coreLogic.files} files)`,
);
console.log(
  `    ├─ src/providers: ${providers.linesPct.toFixed(2)}% lines [>= ${FLOORS.providersLinesPct}%] | ${providers.branchesPct.toFixed(2)}% branches [>= ${FLOORS.providersBranchesPct}%]`,
);
console.log(
  `    ├─ src/nexrad   : ${nexradPure.linesPct.toFixed(2)}% lines | ${nexradPure.branchesPct.toFixed(2)}% branches`,
);
console.log(
  `    ├─ worker/src   : ${worker.linesPct.toFixed(2)}% lines [>= ${FLOORS.workerLinesPct}%] | ${worker.branchesPct.toFixed(2)}% branches [>= ${FLOORS.workerBranchesPct}%]`,
);
console.log(
  `    └─ src/utils    : ${utilsPure.linesPct.toFixed(2)}% lines | ${utilsPure.branchesPct.toFixed(2)}% branches`,
);

if (process.env.GITHUB_STEP_SUMMARY) {
  const md = [
    '### Test Coverage Summary',
    '| Scope | Lines | Lines % (Floor) | Branches | Branches % (Floor) |',
    '| --- | ---: | ---: | ---: | ---: |',
    `| **Core Pure Logic** (\`${coreLogic.files}\` files) | ${coreLogic.linesCovered}/${coreLogic.linesTotal} | **${coreLogic.linesPct.toFixed(2)}%** (>= ${FLOORS.coreLogicLinesPct}%) | ${coreLogic.branchesCovered}/${coreLogic.branchesTotal} | **${coreLogic.branchesPct.toFixed(2)}%** (>= ${FLOORS.coreLogicBranchesPct}%) |`,
    `| ` +
      '`src/providers/` (pure)' +
      ` | ${providers.linesCovered}/${providers.linesTotal} | ${providers.linesPct.toFixed(2)}% (>= ${FLOORS.providersLinesPct}%) | ${providers.branchesCovered}/${providers.branchesTotal} | ${providers.branchesPct.toFixed(2)}% (>= ${FLOORS.providersBranchesPct}%) |`,
    `| ` +
      '`src/nexrad/` (pure)' +
      ` | ${nexradPure.linesCovered}/${nexradPure.linesTotal} | ${nexradPure.linesPct.toFixed(2)}% | ${nexradPure.branchesCovered}/${nexradPure.branchesTotal} | ${nexradPure.branchesPct.toFixed(2)}% |`,
    `| ` +
      '`worker/src/`' +
      ` | ${worker.linesCovered}/${worker.linesTotal} | ${worker.linesPct.toFixed(2)}% (>= ${FLOORS.workerLinesPct}%) | ${worker.branchesCovered}/${worker.branchesTotal} | ${worker.branchesPct.toFixed(2)}% (>= ${FLOORS.workerBranchesPct}%) |`,
    `| ` +
      '`src/utils/` (pure)' +
      ` | ${utilsPure.linesCovered}/${utilsPure.linesTotal} | ${utilsPure.linesPct.toFixed(2)}% | ${utilsPure.branchesCovered}/${utilsPure.branchesTotal} | ${utilsPure.branchesPct.toFixed(2)}% |`,
    `| **Overall Repo** (incl. WebGL2 & JSX) | ${total.lines.covered}/${total.lines.total} | **${total.lines.pct.toFixed(2)}%** (>= ${FLOORS.overallLinesPct}%) | ${total.branches.covered}/${total.branches.total} | **${total.branches.pct.toFixed(2)}%** (>= ${FLOORS.overallBranchesPct}%) |`,
    '',
    `Overall metrics — Statements: **${total.statements.pct}%** · Branches: **${total.branches.pct}%** · Functions: **${total.functions.pct}%** · Lines: **${total.lines.pct}%**`,
    '',
  ].join('\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}

if (CHECK_MODE) {
  const checks = [
    ['Overall line coverage', total.lines.pct, FLOORS.overallLinesPct],
    ['Overall branch coverage', total.branches.pct, FLOORS.overallBranchesPct],
    ['Core pure-logic line coverage', coreLogic.linesPct, FLOORS.coreLogicLinesPct],
    ['Core pure-logic branch coverage', coreLogic.branchesPct, FLOORS.coreLogicBranchesPct],
    ['src/providers/ line coverage', providers.linesPct, FLOORS.providersLinesPct],
    ['src/providers/ branch coverage', providers.branchesPct, FLOORS.providersBranchesPct],
    ['worker/src/ line coverage', worker.linesPct, FLOORS.workerLinesPct],
    ['worker/src/ branch coverage', worker.branchesPct, FLOORS.workerBranchesPct],
  ];
  const failures = checks
    .filter(([, actual, floor]) => actual < floor)
    .map(
      ([label, actual, floor]) => `${label} (${actual.toFixed(2)}%) fell below floor (${floor}%)`,
    );
  if (failures.length > 0) {
    console.error('\nFAIL — Test coverage regressed below ratchet floor:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(
    '\nPASS — Overall and core pure-logic line + branch coverage meet all ratchet floors.',
  );
}
