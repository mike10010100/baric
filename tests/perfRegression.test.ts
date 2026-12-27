import { describe, expect, it } from 'vitest';
import { PRECIP_CLASS_SHIFT, PRECIP_RAIN } from '../src/data/palettes';
import { analyzeAirColumn24h, wetBulbFromTempRh } from '../src/providers/airColumnPhysics';
import { mergeUpstreamTaskPixels } from '../src/providers/fieldMerger';
import { generateIsobarsFromGrid } from '../src/providers/isobars';
import {
  PAD_RATIO,
  advectPaddedNowcastField,
  buildPaddedField,
  estimatePaddedOpticalFlow,
} from '../src/providers/opticalFlow';
import type { UpstreamTileTask } from '../src/providers/registry';
import type { HourlyAirColumn, HourlyForecastPoint } from '../src/types/radar';
import { IMPERIAL_UNIT_PREFS } from '../src/utils/units';

/** V8 bytecode coverage instrumentation adds ~3-4x overhead; keep uninstrumented `npm run test` strict (1x). */
const BUDGET_SCALE = process.env.BARIC_COVERAGE === '1' ? 4 : 1;

/**
 * Deterministic performance & numerical regression guards for Baric's CPU-hot client engines.
 * Budgets are deliberately generous for shared CI runners while still catching accidental
 * O(N^2) regressions or runaway allocations immediately.
 */
describe('hot-path numerical engine performance & regression guards', () => {
  it('generateIsobarsFromGrid contours a synoptic H/L dipole field rapidly with H & L centers', () => {
    const cols = 10;
    const rows = 10;
    const hours = 2;
    const pressureHpa = new Float32Array(hours * rows * cols);

    for (let h = 0; h < hours; h++) {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const dxLow = c - 3;
          const dyLow = r - 4;
          const dxHigh = c - 7;
          const dyHigh = r - 6;
          const low = -18 * Math.exp(-(dxLow * dxLow + dyLow * dyLow) / 4.5);
          const high = 16 * Math.exp(-(dxHigh * dxHigh + dyHigh * dyHigh) / 4.5);
          pressureHpa[h * rows * cols + r * cols + c] = 1013 + low + high;
        }
      }
    }

    const t0 = performance.now();
    const bundle = generateIsobarsFromGrid({
      west: -110,
      south: 25,
      east: -70,
      north: 50,
      cols,
      rows,
      hours,
      pressureHpa,
      hourFloat: 0.5,
    });
    const elapsedMs = performance.now() - t0;

    expect(bundle.contours.features.length).toBeGreaterThan(4);
    expect(bundle.centers.features.length).toBeGreaterThanOrEqual(2);
    expect(elapsedMs).toBeLessThan(500 * BUDGET_SCALE);
  });

  it('estimatePaddedOpticalFlow + advectPaddedNowcastField track a 256x256 translating storm within budget', () => {
    const resPx = 256;
    const padPx = Math.round(resPx * PAD_RATIO);
    const prev = new Uint8Array(resPx * resPx);
    const curr = new Uint8Array(resPx * resPx);

    const paintStorm = (buf: Uint8Array, cx: number, cy: number) => {
      for (let y = cy - 26; y <= cy + 26; y++) {
        for (let x = cx - 26; x <= cx + 26; x++) {
          const d = Math.hypot(x - cx, y - cy);
          if (d <= 26) {
            const intensity = Math.max(10, Math.round(52 * (1 - d / 32)));
            buf[y * resPx + x] = (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | intensity;
          }
        }
      }
    };

    paintStorm(prev, 118, 128);
    paintStorm(curr, 128, 128); // +10 px eastward motion

    const prevPad = buildPaddedField(
      [
        undefined,
        undefined,
        undefined,
        undefined,
        prev,
        undefined,
        undefined,
        undefined,
        undefined,
      ],
      resPx,
      padPx,
    );
    const currPad = buildPaddedField(
      [
        undefined,
        undefined,
        undefined,
        undefined,
        curr,
        undefined,
        undefined,
        undefined,
        undefined,
      ],
      resPx,
      padPx,
    );

    const t0 = performance.now();
    const flow = estimatePaddedOpticalFlow(prevPad, currPad);
    const advected = advectPaddedNowcastField(currPad, flow, 1.0, 0.96);
    const elapsedMs = performance.now() - t0;

    expect(advected.length).toBe(resPx * resPx);
    let nonZero = 0;
    for (let i = 0; i < advected.length; i++) {
      if (advected[i] !== 0) nonZero++;
    }
    expect(nonZero).toBeGreaterThan(800);
    expect(elapsedMs).toBeLessThan(1500 * BUDGET_SCALE);
  });

  it('mergeUpstreamTaskPixels fuses 256x256 multi-agency RGBA buffers within budget', () => {
    const resPx = 256;
    const rgbaA = new Uint8ClampedArray(resPx * resPx * 4);
    const rgbaB = new Uint8ClampedArray(resPx * resPx * 4);

    for (let i = 0; i < resPx * resPx; i++) {
      const o = i * 4;
      if (i % 2 === 0) {
        rgbaA[o] = 255;
        rgbaA[o + 1] = 200;
        rgbaA[o + 2] = 0;
        rgbaA[o + 3] = 255;
      } else {
        rgbaB[o] = 0;
        rgbaB[o + 1] = 220;
        rgbaB[o + 2] = 0;
        rgbaB[o + 3] = 255;
      }
    }

    const tasks: UpstreamTileTask[] = [
      { id: 'noaa', agency: 'NOAA', url: 'https://example.com/a.png', decoder: 'opengeo-bref' },
      { id: 'rv', agency: 'RainViewer', url: 'https://example.com/b.png', decoder: 'rainviewer' },
    ];

    const t0 = performance.now();
    const merged = mergeUpstreamTaskPixels(
      tasks,
      [
        { pixels: rgbaA, ok: true },
        { pixels: rgbaB, ok: true },
      ],
      resPx,
    );
    const elapsedMs = performance.now() - t0;

    expect(merged.packedField).not.toBeNull();
    expect(merged.packedField?.length).toBe(resPx * resPx);
    expect(merged.cacheable).toBe(true);
    expect(elapsedMs).toBeLessThan(500 * BUDGET_SCALE);
  });

  it('analyzeAirColumn24h solves 24-hour sounding thermodynamics within budget', () => {
    const columns: HourlyAirColumn[] = [];
    const hourly: HourlyForecastPoint[] = [];

    for (let h = 0; h < 24; h++) {
      const time = `2026-12-27T${String(h).padStart(2, '0')}:00`;
      const sfcTemp = 22 + Math.sin((h / 24) * Math.PI * 2) * 4;
      columns.push({
        time,
        freezingLevelM: 3400,
        capeJkg: h >= 14 && h <= 18 ? 1850 : 250,
        wetBulbC: wetBulbFromTempRh(sfcTemp, 78),
        levels: [
          {
            pressureHpa: 1012,
            label: 'SFC',
            altAglM: 10,
            tempC: sfcTemp,
            dewpointC: sfcTemp - 3,
            rhPct: 78,
            windSpeedKmh: 24,
            windDirDeg: 170,
          },
          {
            pressureHpa: 925,
            label: '925',
            altAglM: 760,
            tempC: sfcTemp - 5,
            dewpointC: sfcTemp - 7,
            rhPct: 82,
            windSpeedKmh: 48,
            windDirDeg: 200,
          },
          {
            pressureHpa: 850,
            label: '850',
            altAglM: 1460,
            tempC: sfcTemp - 10,
            dewpointC: sfcTemp - 12,
            rhPct: 80,
            windSpeedKmh: 62,
            windDirDeg: 225,
          },
          {
            pressureHpa: 700,
            label: '700',
            altAglM: 3000,
            tempC: sfcTemp - 22,
            dewpointC: sfcTemp - 28,
            rhPct: 60,
            windSpeedKmh: 82,
            windDirDeg: 250,
          },
          {
            pressureHpa: 500,
            label: '500',
            altAglM: 5600,
            tempC: sfcTemp - 38,
            dewpointC: sfcTemp - 46,
            rhPct: 45,
            windSpeedKmh: 112,
            windDirDeg: 265,
          },
        ],
      });
      hourly.push({
        time,
        tempC: sfcTemp,
        dewpointC: sfcTemp - 3,
        precipProb: h >= 15 && h <= 17 ? 75 : 10,
        precipMm: h >= 15 && h <= 17 ? 5.2 : 0,
        weatherCode: h >= 15 && h <= 17 ? 95 : 2,
        windSpeedKmh: 24,
      });
    }

    const t0 = performance.now();
    const analysis = analyzeAirColumn24h(columns, hourly, 35.4, IMPERIAL_UNIT_PREFS);
    const elapsedMs = performance.now() - t0;

    expect(analysis).not.toBeNull();
    expect(analysis?.hourlyMetrics).toHaveLength(24);
    expect(analysis?.hourlyMetrics[15]?.capeJkg).toBeGreaterThanOrEqual(1800);
    expect(elapsedMs).toBeLessThan(300 * BUDGET_SCALE);
  });
});
