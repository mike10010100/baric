import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

/**
 * SonarSource-spec Cognitive Complexity analyzer & regression ratchet powered by Biome.
 *
 * Usage:
 *   node scripts/complexity-report.mjs           # Print ranked hotspots
 *   node scripts/complexity-report.mjs --check   # Enforce regression ceiling in CI
 *
 * Ratchet ceilings below reflect the post-hardening ratcheted ceiling (down from
 * 255 max / 221 functions > 15 initially and 94 max / 165 functions > 15 in Phase C).
 */
const MAX_SINGLE_FUNCTION_SCORE = 66;
const MAX_FUNCTIONS_OVER_THRESHOLD = 157;
const CHECK_MODE = process.argv.includes('--check');

const biomeBin = resolve(
  process.cwd(),
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'biome.cmd' : 'biome',
);

let stdout = '';
try {
  stdout = execFileSync(
    biomeBin,
    [
      'lint',
      '--only=complexity/noExcessiveCognitiveComplexity',
      '--reporter=json',
      '--max-diagnostics=500',
      'src',
      'worker/src',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
} catch (err) {
  stdout = typeof err?.stdout === 'string' ? err.stdout : '';
}

const parsed = JSON.parse(stdout || '{"diagnostics":[]}');
const items = (parsed.diagnostics || [])
  .map((d) => {
    const msg = String(d.message ?? '');
    const m = msg.match(/complexity of (\d+)/i);
    const score = m ? Number(m[1]) : 0;
    const file = d.location?.path?.file ?? d.location?.path ?? '?';
    const line = d.location?.start?.line ?? 0;
    return { score, file: String(file), line };
  })
  .filter((x) => x.score > 0)
  .sort((a, b) => b.score - a.score);

const maxScore = items[0]?.score ?? 0;
const totalOver15 = items.length;

console.log(
  `Cognitive Complexity Audit (threshold > 15): ${totalOver15} functions (max score: ${maxScore})`,
);
console.log(
  `Ratchet Ceiling: <= ${MAX_FUNCTIONS_OVER_THRESHOLD} functions over 15, max single score <= ${MAX_SINGLE_FUNCTION_SCORE}`,
);
console.log('');
console.log('Top 15 Cognitive Complexity Hotspots:');
for (const it of items.slice(0, 15)) {
  console.log(`  ${String(it.score).padStart(4)}  ${it.file}:${it.line}`);
}

if (CHECK_MODE) {
  const failures = [];
  if (maxScore > MAX_SINGLE_FUNCTION_SCORE) {
    failures.push(
      `Max function cognitive complexity (${maxScore}) exceeds ratchet ceiling (${MAX_SINGLE_FUNCTION_SCORE})`,
    );
  }
  if (totalOver15 > MAX_FUNCTIONS_OVER_THRESHOLD) {
    failures.push(
      `Functions over cognitive complexity 15 (${totalOver15}) exceeds ratchet ceiling (${MAX_FUNCTIONS_OVER_THRESHOLD})`,
    );
  }
  if (failures.length > 0) {
    console.error('\nFAIL — Cognitive complexity regressed:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('\nPASS — Cognitive complexity within ratchet ceiling.');
}
