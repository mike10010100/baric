import { describe, expect, it } from 'vitest';
import { decodeAgencyPixel } from '../src/data/palettes';
import { describeRadarCoverageAt, resolveUpstreamTasks } from '../src/providers/registry';

function latLonToTile(z: number, lat: number, lon: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { x, y };
}

describe('global multi-agency radar routing and zoom continuity', () => {
  it('never requests blank odd zoom levels from JMA (snaps z=5,7,9,11 to even 4,6,8,10 with sourceCrop)', () => {
    for (const z of [4, 5, 6, 7, 8, 9, 10, 11]) {
      const { x, y } = latLonToTile(z, 35.68, 139.76); // Tokyo
      const tasks = resolveUpstreamTasks('unified', z, x, y, '', '', 512, true);
      const jma = tasks.find((t) => t.agency === 'JMA');
      expect(jma).toBeDefined();

      const match = jma!.url.match(/\/hrpns\/(\d+)\/\d+\/\d+\.png$/);
      expect(match).not.toBeNull();
      const fetchedZ = Number(match![1]);
      expect(fetchedZ % 2).toBe(0);
      expect(fetchedZ).toBeGreaterThanOrEqual(4);
      expect(fetchedZ).toBeLessThanOrEqual(10);

      expect(Boolean(jma!.sourceCrop)).toBe(z % 2 === 1 || z > 10);
    }
  });

  it('maintains global NOAA ERR coverage across ALL zooms z=0..8 over oceans, Atlantic storm bands, South America, India, and China', () => {
    const spots: Array<[string, number, number]> = [
      ['Sao Paulo', -23.55, -46.63],
      ['Mumbai', 19.07, 72.87],
      ['Atlantic', 35.0, -45.0],
      ['Offshore Atlantic', 38.0, -66.0],
      ['Bermuda', 32.3, -64.78],
      ['Central Gulf', 25.0, -90.0],
      ['Pacific', 25.0, -140.0],
      ['Shanghai', 31.2, 121.5],
    ];
    for (const [_name, lat, lon] of spots) {
      for (let z = 0; z <= 8; z++) {
        const { x, y } = latLonToTile(z, lat, lon);
        const tasks = resolveUpstreamTasks('unified', z, x, y, '', '', 512, true);
        const agencies = tasks.filter((t) => !t.isPrecipMask).map((t) => t.agency);
        // Every zoom must include at least one valid global/regional precipitation layer (never vanish!)
        expect(agencies.length).toBeGreaterThan(0);
        expect(agencies.includes('NOAA ERR') || agencies.includes('JMA')).toBe(true);
      }
    }
  });

  it('makes zero RainViewer or NOAA ERR requests when zoomed inside US CONUS (z=5..8)', () => {
    for (const z of [5, 6, 7, 8]) {
      const { x, y } = latLonToTile(z, 39.0, -96.0); // Central Kansas (interior CONUS)
      const tasks = resolveUpstreamTasks('unified', z, x, y, '', '', 512, true);
      const agencies = tasks.map((t) => t.agency);
      expect(agencies).toContain('NOAA');
      expect(agencies).not.toContain('RainViewer');
      expect(agencies).not.toContain('NOAA ERR');
    }
  });

  it('describes active precipitation source accurately worldwide', () => {
    expect(describeRadarCoverageAt(40.71, -74.0, 'unified').agency).toBe('NOAA MRMS');
    expect(describeRadarCoverageAt(53.5, -113.5, 'unified').agency).toBe('ECCC GeoMet');
    expect(describeRadarCoverageAt(38.0, -66.0, 'unified').agency).toBe('NOAA ERR');
    expect(describeRadarCoverageAt(32.3, -64.78, 'unified').agency).toBe('RainViewer + NOAA ERR');
    expect(describeRadarCoverageAt(52.5, 13.4, 'unified').agency).toBe('DWD Germany');
    expect(describeRadarCoverageAt(52.1, 5.1, 'unified').agency).toBe('KNMI Benelux');
    expect(describeRadarCoverageAt(61.5, 24.0, 'unified').agency).toBe('FMI Finland');
    expect(describeRadarCoverageAt(35.68, 139.76, 'unified').agency).toBe('JMA Japan');
    expect(describeRadarCoverageAt(51.5, -0.1, 'unified').agency).toBe('RainViewer');
    expect(describeRadarCoverageAt(-23.55, -46.63, 'unified').agency).toBe('RainViewer + NOAA ERR');
    expect(describeRadarCoverageAt(40.0, -40.0, 'unified').agency).toBe('NOAA ERR');
    expect(describeRadarCoverageAt(-75.0, 0.0, 'unified').tier).toBe('none');
  });

  it('calibrates NOAA ERR and CMORPH2 decoders to Marshall-Palmer Z-R matching ECCC rain', () => {
    // Trace floor stays suppressed
    expect(decodeAgencyPixel(0, 255, 255, 255, 'noaa-err')).toBeCloseTo(0, 2);
    expect(decodeAgencyPixel(101, 222, 251, 255, 'cmorph2-global')).toBeCloseTo(0, 2);

    // NOAA ERR matches ECCC mm/hr calibration (1, 10, 50 mm/hr)
    const err1 = decodeAgencyPixel(0, 204, 255, 255, 'noaa-err');
    const err10 = decodeAgencyPixel(0, 128, 0, 255, 'noaa-err');
    const err50 = decodeAgencyPixel(255, 0, 0, 255, 'noaa-err');
    expect(err1).toBeCloseTo(0.24, 1);
    expect(err10).toBeCloseTo(0.52, 1);
    expect(err50).toBeCloseTo(0.81, 1);

    // CMORPH2 preserves monotonic order across fixed 1-2 / 2-4 green stops and avoids +20 dBZ inflation
    const c1_2 = decodeAgencyPixel(83, 181, 53, 255, 'cmorph2-global');
    const c2_4 = decodeAgencyPixel(117, 249, 87, 255, 'cmorph2-global');
    const c10_15 = decodeAgencyPixel(147, 50, 21, 255, 'cmorph2-global');
    const c40plus = decodeAgencyPixel(67, 22, 154, 255, 'cmorph2-global');
    expect(c1_2).toBeLessThan(c2_4);
    expect(c2_4).toBeLessThan(c10_15);
    expect(c10_15).toBeLessThan(c40plus);
    expect(c10_15).toBeCloseTo(0.56, 1);
    expect(c40plus).toBeCloseTo(0.82, 1);
  });
});
