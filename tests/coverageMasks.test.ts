import { describe, expect, it } from 'vitest';
import { applyCoverageExclusionMasks } from '../src/providers/coverageMaskRaster';
import {
  boundsIntersectsCoverageMask,
  pointInCanadaClip,
  pointInCoverageMask,
  rectFullyInsideCoverageMask,
} from '../src/providers/coverageMasks';
import { tileToGeoBounds, tileToMercatorBbox } from '../src/providers/registry';

function latLonToTile(z: number, lat: number, lon: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { x, y };
}

function makeOpaqueBuffer(resPx: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(resPx * resPx * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = 10;
    buf[i + 1] = 180;
    buf[i + 2] = 240;
    buf[i + 3] = 255;
  }
  return buf;
}

describe('coastal ground-radar coverage polygons and soft feathering', () => {
  it('classifies inland/coastal cities inside ground masks and open-ocean points outside', () => {
    const insideNa: Array<[string, number, number]> = [
      ['NYC', 40.71, -74.0],
      ['Boston', 42.36, -71.06],
      ['Nantucket', 41.28, -70.1],
      ['Cape Hatteras', 35.25, -75.53],
      ['Miami', 25.76, -80.19],
      ['Key West', 24.56, -81.78],
      ['Brownsville', 25.9, -97.5],
      ['San Diego', 32.72, -117.16],
      ['San Francisco', 37.77, -122.42],
      ['Seattle', 47.61, -122.33],
      ['Vancouver', 49.28, -123.12],
      ['Toronto', 43.65, -79.38],
      ['Montreal', 45.5, -73.57],
      ['Halifax', 44.65, -63.57],
      ['St Johns', 47.56, -52.71],
      ['Edmonton', 53.54, -113.49],
    ];
    for (const [_name, lat, lon] of insideNa) {
      expect(pointInCoverageMask(lat, lon, 'na-ground')).toBe(true);
    }

    const outsideNa: Array<[string, number, number]> = [
      ['Bermuda', 32.3, -64.78],
      ['Atlantic storm', 38.0, -66.0],
      ['South of Nova Scotia', 41.5, -62.0],
      ['Central Gulf', 25.0, -90.0],
      ['Offshore Baja/SoCal', 28.0, -122.0],
      ['Mid-Atlantic', 40.0, -40.0],
    ];
    for (const [_name, lat, lon] of outsideNa) {
      expect(pointInCoverageMask(lat, lon, 'na-ground')).toBe(false);
    }

    expect(pointInCanadaClip(53.54, -113.49)).toBe(true);
    expect(pointInCanadaClip(40.71, -74.0)).toBe(false);

    expect(pointInCoverageMask(61.22, -149.9, 'alaska-ground')).toBe(true);
    expect(pointInCoverageMask(50.0, -150.0, 'alaska-ground')).toBe(false);
    expect(pointInCoverageMask(21.31, -157.86, 'hawaii-ground')).toBe(true);
    expect(pointInCoverageMask(15.0, -157.86, 'hawaii-ground')).toBe(false);
    expect(pointInCoverageMask(18.47, -66.11, 'carib-ground')).toBe(true);
    expect(pointInCoverageMask(22.0, -66.11, 'carib-ground')).toBe(false);
    expect(pointInCoverageMask(35.68, 139.76, 'jma-ground')).toBe(true);
    expect(pointInCoverageMask(25.0, 145.0, 'jma-ground')).toBe(false);
    expect(pointInCoverageMask(51.5, -0.1, 'europe-ground')).toBe(true);
    expect(pointInCoverageMask(52.5, 13.4, 'europe-ground')).toBe(true);
    expect(pointInCoverageMask(45.0, -25.0, 'europe-ground')).toBe(false);
    expect(pointInCoverageMask(-33.86, 151.21, 'australia-ground')).toBe(true);
    expect(pointInCoverageMask(-33.86, 165.0, 'australia-ground')).toBe(false);
    expect(pointInCoverageMask(37.57, 126.98, 'korea-ground')).toBe(true);
    expect(pointInCoverageMask(30.0, 126.98, 'korea-ground')).toBe(false);
  });

  it('checks exact rectangle containment (including concave edge crossings) and feather-padded overlap', () => {
    for (const z of [5, 6, 7, 8]) {
      const k = latLonToTile(z, 39.0, -96.0);
      expect(rectFullyInsideCoverageMask(tileToGeoBounds(z, k.x, k.y), 'na-ground')).toBe(true);
    }
    const edmonton = latLonToTile(5, 53.5, -113.5);
    expect(
      rectFullyInsideCoverageMask(tileToGeoBounds(5, edmonton.x, edmonton.y), 'na-ground'),
    ).toBe(true);
    const sydney = latLonToTile(6, -33.86, 151.21);
    expect(
      rectFullyInsideCoverageMask(tileToGeoBounds(6, sydney.x, sydney.y), 'australia-ground'),
    ).toBe(true);
    for (const z of [6, 7, 8]) {
      const lon = latLonToTile(z, 51.5, -0.1);
      expect(rectFullyInsideCoverageMask(tileToGeoBounds(z, lon.x, lon.y), 'europe-ground')).toBe(
        true,
      );
      const tyo = latLonToTile(z, 35.68, 139.76);
      expect(rectFullyInsideCoverageMask(tileToGeoBounds(z, tyo.x, tyo.y), 'jma-ground')).toBe(
        true,
      );
    }

    // Coastal and offshore Atlantic tiles are NOT fully inside na-ground
    expect(rectFullyInsideCoverageMask(tileToGeoBounds(4, 4, 6), 'na-ground')).toBe(false);
    expect(rectFullyInsideCoverageMask(tileToGeoBounds(4, 5, 6), 'na-ground')).toBe(false);
    const bermuda = latLonToTile(5, 32.3, -64.78);
    expect(rectFullyInsideCoverageMask(tileToGeoBounds(5, bermuda.x, bermuda.y), 'na-ground')).toBe(
      false,
    );

    // Concave-notch crossing: all 4 corners lie inside na-ground, yet bottom edge crosses the Gulf notch
    expect(
      rectFullyInsideCoverageMask(
        { west: -96.5, east: -80.5, south: 23.0, north: 35.0 },
        'na-ground',
      ),
    ).toBe(false);

    // Feather-padded bounds intersect tiles just outside the polygon boundary, but not mid-Atlantic
    expect(
      boundsIntersectsCoverageMask(
        { west: -67.0, east: -66.0, south: 40.0, north: 41.0 },
        'na-ground',
      ),
    ).toBe(true);
    expect(
      boundsIntersectsCoverageMask(
        { west: -45.0, east: -35.0, south: 30.0, north: 40.0 },
        'na-ground',
      ),
    ).toBe(false);
  });

  it('feathers coastal tile 4/4/6 smoothly across the radar horizon with zero seam into 4/5/6', () => {
    const resPx = 128;
    const bufWest = makeOpaqueBuffer(resPx);
    const bboxWest = tileToMercatorBbox(4, 4, 6);
    applyCoverageExclusionMasks(bufWest, resPx, bboxWest, ['na-ground']);

    // Inland US (NW corner) is masked to 0; far open Atlantic (SE corner) stays opaque 255
    expect(bufWest[3]).toBe(0);
    expect(bufWest[(resPx * resPx - 1) * 4 + 3]).toBe(255);

    // Along lat ~36°N (row ~34 in tile 4/4/6), alpha rises monotonically from 0 inland to 255 offshore
    const row = 34;
    let sawInterior = false;
    let prevAlpha = 0;
    for (let x = 0; x < resPx; x++) {
      const a = bufWest[(row * resPx + x) * 4 + 3];
      expect(a).toBeGreaterThanOrEqual(prevAlpha);
      if (a > 0 && a < 255) sawInterior = true;
      prevAlpha = a;
    }
    expect(sawInterior).toBe(true);
    expect(prevAlpha).toBe(255);

    // Adjacent east tile 4/5/6 shares the -67.5°W seam continuously with 4/4/6
    // (1 pixel step across z=4 tile boundary at ~35°N is ~16 km out of the 140 km feather band,
    // so alpha changes smoothly with the exact same local slope — zero step discontinuity!)
    const bufEast = makeOpaqueBuffer(resPx);
    applyCoverageExclusionMasks(bufEast, resPx, tileToMercatorBbox(4, 5, 6), ['na-ground']);
    for (let y = 0; y < resPx; y++) {
      const aPrev = bufWest[(y * resPx + (resPx - 2)) * 4 + 3];
      const aLeft = bufWest[(y * resPx + (resPx - 1)) * 4 + 3];
      const aRight = bufEast[y * resPx * 4 + 3];
      const aNext = bufEast[(y * resPx + 1) * 4 + 3];
      expect(Math.abs(aLeft - aRight)).toBeLessThanOrEqual(45);
      // Compare cross-seam step against adjacent interior pixel step (tolerance accounts for 8-bit rounding & smoothstep curvature)
      const seamStep = aRight - aLeft;
      const avgInteriorStep = (aLeft - aPrev + (aNext - aRight)) / 2;
      expect(Math.abs(seamStep - avgInteriorStep)).toBeLessThanOrEqual(12);
    }

    // Atlantic storm band at 35°N..-65°W (inside tile 4/5/6) is 100% visible (alpha 255)!
    const stormAlpha =
      bufEast[(Math.floor(resPx * 0.35) * resPx + Math.floor(resPx * 0.12)) * 4 + 3];
    expect(stormAlpha).toBe(255);
  });

  it('handles all-inside, all-outside, and invalid inputs cleanly', () => {
    const resPx = 32;
    const kansas = latLonToTile(6, 39.0, -96.0);
    const inlandBuf = makeOpaqueBuffer(resPx);
    applyCoverageExclusionMasks(inlandBuf, resPx, tileToMercatorBbox(6, kansas.x, kansas.y), [
      'na-ground',
    ]);
    for (let p = 0; p < resPx * resPx; p++) {
      expect(inlandBuf[p * 4 + 3]).toBe(0);
    }

    const oceanBuf = makeOpaqueBuffer(resPx);
    applyCoverageExclusionMasks(oceanBuf, resPx, tileToMercatorBbox(4, 6, 7), ['na-ground']);
    expect(oceanBuf[3]).toBe(255);

    const invalidBuf = makeOpaqueBuffer(4);
    applyCoverageExclusionMasks(invalidBuf, 0, tileToMercatorBbox(4, 4, 6), ['na-ground']);
    applyCoverageExclusionMasks(invalidBuf, 4, tileToMercatorBbox(4, 4, 6), []);
    expect(invalidBuf[3]).toBe(255);
  });
});
