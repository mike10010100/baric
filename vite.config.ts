import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function resolveBuildId(): string {
  const pkgVersion = process.env.npm_package_version || '1.0.0';
  const envSha = (process.env.GITHUB_SHA ?? '').trim().slice(0, 7);
  if (/^[0-9a-f]{7}$/i.test(envSha)) {
    return `${pkgVersion}+${envSha.toLowerCase()}`;
  }
  try {
    const gitSha = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{7}$/i.test(gitSha)) {
      return `${pkgVersion}+${gitSha.toLowerCase()}`;
    }
  } catch {
    // Non-git source archive fallback
  }
  return pkgVersion;
}

export default defineConfig({
  base: './',
  plugins: [react()],
  define: {
    BARIC_BUILD_ID: JSON.stringify(resolveBuildId()),
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'maplibre',
              test: /node_modules\/maplibre-gl/,
            },
            {
              name: 'react-vendor',
              test: /node_modules\/(react|react-dom|scheduler)/,
            },
          ],
        },
      },
    },
  },
});
