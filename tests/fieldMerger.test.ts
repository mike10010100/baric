import { describe, expect, it } from 'vitest';
import {
  PRECIP_CLASS_SHIFT,
  PRECIP_INTENSITY_MASK,
  PRECIP_RAIN,
  PRECIP_SNOW,
} from '../src/data/palettes';
import {
  TELEMETRY_SAMPLE_GRID,
  buildTelemetrySampleGrid,
  mergeUpstreamTaskPixels,
  packIntensityAndClass,
} from '../src/providers/fieldMerger';
import type { UpstreamTileTask } from '../src/providers/registry';

function solidRgbaBuffer(
  resPx: number,
  r: number,
  g: number,
  b: number,
  a: number,
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(resPx * resPx * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

function makeTask(overrides: Partial<UpstreamTileTask>): UpstreamTileTask {
  return {
    id: 'task',
    agency: 'NOAA',
    url: 'https://example.com/tile.png',
    decoder: 'opengeo-bref',
    ...overrides,
  };
}

describe('fieldMerger pure multi-tier pixel fusion', () => {
  it('prioritizes Tier 0 primary radar over Tier 1 community fill and Tier 2 fallback', () => {
    const resPx = 32;
    const pixelCount = resPx * resPx;

    // Tier 0: left half has rain (#ff0000 high dBZ in opengeo-bref), right half is transparent
    const tier0Buf = new Uint8ClampedArray(pixelCount * 4);
    for (let y = 0; y < resPx; y++) {
      for (let x = 0; x < 16; x++) {
        const o = (y * resPx + x) * 4;
        tier0Buf[o] = 255;
        tier0Buf[o + 1] = 0;
        tier0Buf[o + 2] = 0;
        tier0Buf[o + 3] = 255;
      }
    }

    // Tier 1 (RainViewer snow stop #2868ff): covers whole tile, should ONLY fill right half
    const tier1Buf = solidRgbaBuffer(resPx, 0x28, 0x68, 0xff, 255);
    // Tier 2 (CMORPH2): covers whole tile, should NOT overwrite Tier 0 or Tier 1
    const tier2Buf = solidRgbaBuffer(resPx, 255, 255, 0, 255);

    const tasks: UpstreamTileTask[] = [
      makeTask({ id: 'primary', decoder: 'opengeo-bref', fillTier: 0 }),
      makeTask({ id: 'fill', decoder: 'rainviewer', isMultiClass: true, fillTier: 1 }),
      makeTask({ id: 'fallback', decoder: 'cmorph2-global', fillTier: 2, isFallback: true }),
    ];

    const merged = mergeUpstreamTaskPixels(
      tasks,
      [
        { pixels: tier0Buf, ok: true },
        { pixels: tier1Buf, ok: true },
        { pixels: tier2Buf, ok: true },
      ],
      resPx,
    );

    expect(merged.cacheable).toBe(true);
    expect(merged.packedField).not.toBeNull();
    expect(merged.telemetry).toHaveLength(TELEMETRY_SAMPLE_GRID * TELEMETRY_SAMPLE_GRID);

    const field = merged.packedField!;
    // Left half stays Tier 0 RAIN
    expect((field[0] >> PRECIP_CLASS_SHIFT) & 3).toBe(PRECIP_RAIN);
    expect(field[0] & PRECIP_INTENSITY_MASK).toBeGreaterThan(20);

    // Right half filled by Tier 1 SNOW
    const rightIdx = 24;
    expect((field[rightIdx] >> PRECIP_CLASS_SHIFT) & 3).toBe(PRECIP_SNOW);
    expect(field[rightIdx] & PRECIP_INTENSITY_MASK).toBeGreaterThan(20);
  });

  it('applies categorical precip masks onto base intensity and uses ECCC floor on empty pixels', () => {
    const resPx = 32;
    const baseBuf = new Uint8ClampedArray(resPx * resPx * 4);
    // Paint pixel 0 with opengeo-bref rain; leave pixel 1 empty
    baseBuf[0] = 0;
    baseBuf[1] = 235;
    baseBuf[2] = 235;
    baseBuf[3] = 255;

    // ECCC sfcptype snow moderate stop (71, 165, 241) covers both pixels 0 and 1
    const maskBuf = new Uint8ClampedArray(resPx * resPx * 4);
    for (let p = 0; p < 2; p++) {
      const o = p * 4;
      maskBuf[o] = 71;
      maskBuf[o + 1] = 165;
      maskBuf[o + 2] = 241;
      maskBuf[o + 3] = 255;
    }

    const tasks: UpstreamTileTask[] = [
      makeTask({ id: 'base', decoder: 'opengeo-bref', fillTier: 0 }),
      makeTask({ id: 'mask', decoder: 'eccc-sfcptype-mask', isPrecipMask: true, fillTier: 0 }),
    ];

    const merged = mergeUpstreamTaskPixels(
      tasks,
      [
        { pixels: baseBuf, ok: true },
        { pixels: maskBuf, ok: true },
      ],
      resPx,
    );

    expect(merged.packedField).not.toBeNull();
    const field = merged.packedField!;
    expect((field[0] >> PRECIP_CLASS_SHIFT) & 3).toBe(PRECIP_SNOW);
    expect((field[1] >> PRECIP_CLASS_SHIFT) & 3).toBe(PRECIP_SNOW);
    expect(field[1] & PRECIP_INTENSITY_MASK).toBe(22);
  });

  it('marks transient failures as uncacheable while treating verified empty responses as cacheable', () => {
    const resPx = 32;
    const tasks = [makeTask({ id: 'primary', fillTier: 0 })];

    const failed = mergeUpstreamTaskPixels(tasks, [{ pixels: null, ok: false }], resPx);
    expect(failed.packedField).toBeNull();
    expect(failed.cacheable).toBe(false);

    const emptyOk = mergeUpstreamTaskPixels(tasks, [{ pixels: null, ok: true }], resPx);
    expect(emptyOk.packedField).toBeNull();
    expect(emptyOk.cacheable).toBe(true);
  });

  it('packIntensityAndClass and buildTelemetrySampleGrid handle edge inputs cleanly', () => {
    expect(
      packIntensityAndClass(
        new Uint8Array([1, 0]),
        new Uint8Array([0, 0]),
        new Uint8Array([0, 0]),
        new Uint8Array([0, 0]),
        2,
      ),
    ).toBeNull();

    const packed = new Uint8Array(64 * 64);
    packed[1 * 64 + 1] = (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 30;
    const telemetry = buildTelemetrySampleGrid(packed, 64);
    expect(telemetry[0]).toBe((PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 30);
    expect(buildTelemetrySampleGrid(packed, 0)).toHaveLength(
      TELEMETRY_SAMPLE_GRID * TELEMETRY_SAMPLE_GRID,
    );
  });

  it('fuses single-site super-res with MRMS-gated clutter scrubbing, halo carving, and beam-blockage rescue', () => {
    const resPx = 32;
    const pixelCount = resPx * resPx;
    const mrmsBuf = new Uint8ClampedArray(pixelCount * 4);
    const srBuf = new Uint8ClampedArray(pixelCount * 4);

    const setPx = (
      buf: Uint8ClampedArray,
      x: number,
      y: number,
      r: number,
      g: number,
      b: number,
    ) => {
      const o = (y * resPx + x) * 4;
      buf[o] = r;
      buf[o + 1] = g;
      buf[o + 2] = b;
      buf[o + 3] = 255;
    };

    // Pixel (4, 4): MRMS moderate rain (v63 ~ 22) upgraded by super-res heavy core (v63 ~ 51)
    setPx(mrmsBuf, 4, 4, 45, 214, 85);
    setPx(srBuf, 4, 4, 245, 18, 12);

    // Pixel (4, 5): soft MRMS halo (v63 ~ 9 <= 12) where super-res is clear -> carved to 0
    setPx(mrmsBuf, 4, 5, 80, 133, 183);

    // Pixel (12, 12): MRMS storm >15 dBZ (v63 ~ 22 > 12) where super-res is beam-blocked (clear) -> MRMS preserved!
    setPx(mrmsBuf, 12, 12, 45, 214, 85);

    // Pixel (28, 28): far outside MRMS gate — weak clear-air clutter (v63 ~ 9 < 18) -> scrubbed to 0!
    setPx(srBuf, 28, 28, 80, 133, 183);

    // Pixel (28, 4): far outside MRMS gate — newborn convective core (v63 ~ 51 >= 18) -> passed through!
    setPx(srBuf, 28, 4, 245, 18, 12);

    const tasks: UpstreamTileTask[] = [
      makeTask({ id: 'noaa-opengeo-conus', decoder: 'opengeo-bref', fillTier: 0 }),
      makeTask({
        id: 'noaa-superres-tlas',
        decoder: 'opengeo-bref',
        fillTier: 0,
        isSuperRes: true,
      }),
    ];

    const merged = mergeUpstreamTaskPixels(
      tasks,
      [
        { pixels: mrmsBuf, ok: true },
        { pixels: srBuf, ok: true },
      ],
      resPx,
    );

    expect(merged.cacheable).toBe(true);
    expect(merged.packedField).not.toBeNull();
    const field = merged.packedField!;

    // (4, 4) upgraded to super-res heavy core (~51)
    expect(field[4 * resPx + 4] & PRECIP_INTENSITY_MASK).toBeGreaterThan(45);
    // (4, 5) soft MRMS halo carved to 0
    expect(field[5 * resPx + 4]).toBe(0);
    // (12, 12) beam-blocked MRMS storm preserved (~22)
    expect(field[12 * resPx + 12] & PRECIP_INTENSITY_MASK).toBeGreaterThan(18);
    // (28, 28) clear-air ground clutter scrubbed
    expect(field[28 * resPx + 28]).toBe(0);
    // (28, 4) newborn convective core passes through
    expect(field[4 * resPx + 28] & PRECIP_INTENSITY_MASK).toBeGreaterThan(45);

    // Fallback: if super-res fails, MRMS still renders cleanly
    const srFailed = mergeUpstreamTaskPixels(
      tasks,
      [
        { pixels: mrmsBuf, ok: true },
        { pixels: null, ok: false },
      ],
      resPx,
    );
    expect(srFailed.packedField).not.toBeNull();
    expect(srFailed.packedField![4 * resPx + 4] & PRECIP_INTENSITY_MASK).toBeGreaterThan(18);

    // Fallback: if MRMS fails, super-res still renders standalone without crashing
    const mrmsFailed = mergeUpstreamTaskPixels(
      tasks,
      [
        { pixels: null, ok: false },
        { pixels: srBuf, ok: true },
      ],
      resPx,
    );
    expect(mrmsFailed.packedField).not.toBeNull();
    expect(mrmsFailed.packedField![4 * resPx + 4] & PRECIP_INTENSITY_MASK).toBeGreaterThan(45);

    // If MRMS fails AND super-res is empty, mark uncacheable so MRMS retries
    const mrmsFailedEmptySr = mergeUpstreamTaskPixels(
      tasks,
      [
        { pixels: null, ok: false },
        { pixels: null, ok: true },
      ],
      resPx,
    );
    expect(mrmsFailedEmptySr.packedField).toBeNull();
    expect(mrmsFailedEmptySr.cacheable).toBe(false);
  });
});
