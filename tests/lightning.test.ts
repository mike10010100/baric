import { describe, expect, it } from 'vitest';
import {
  buildEumetsatMtgLiTileUrl,
  decodeEumetsatMtgLiIntensity,
  resolveLightningTileRequests,
  resolveMtgLiTimeIso,
} from '../src/providers/lightning';

describe('EUMETSAT MTG-LI + GOES GLM fused lightning provider', () => {
  it('decodes EUMETSAT YlOrRd flash ramp monotonically and drops transparent fringes', () => {
    expect(decodeEumetsatMtgLiIntensity(255, 255, 187, 15)).toBe(0);
    const low = decodeEumetsatMtgLiIntensity(254, 249, 189, 255);
    const mid = decodeEumetsatMtgLiIntensity(254, 178, 76, 255);
    const high = decodeEumetsatMtgLiIntensity(240, 59, 32, 255);
    const extreme = decodeEumetsatMtgLiIntensity(128, 0, 38, 255);

    expect(low).toBeGreaterThan(0.1);
    expect(low).toBeLessThan(0.25);
    expect(mid).toBeGreaterThan(low);
    expect(high).toBeGreaterThan(mid);
    expect(extreme).toBeGreaterThan(high);
    expect(extreme).toBeLessThanOrEqual(1);
  });

  it('quantizes MTG-LI timestamp to published 5-minute UTC slots (~15 min lag)', () => {
    const t = Date.UTC(2026, 11, 27, 0, 14, 33);
    expect(resolveMtgLiTimeIso(t)).toBe('2026-12-26T23:55:00Z');
  });

  it('builds valid WMS 1.3.0 EPSG:3857 tile URLs with explicit time parameter', () => {
    const url = buildEumetsatMtgLiTileUrl(2, 2, 2, '2026-12-26T23:55:00Z');
    expect(url).toContain('https://view.eumetsat.int/geoserver/wms?');
    expect(url).toContain('layers=mtg_fd:li_afa');
    expect(url).toContain('crs=EPSG:3857');
    expect(url).toContain('bbox=0.00,-10018754.17,10018754.17,0.00');
    expect(url).toContain('time=2026-12-26T23%3A55%3A00Z');
  });

  it('routes tiles seamlessly across GOES-East, GOES-West, EUMETSAT MTG-LI, and Atlantic overlap', () => {
    const now = Date.UTC(2026, 11, 27, 0, 14, 33);

    // Central Africa (z=4, x=8, y=8 -> lon 0..22.5, lat -21.9..0) -> MTG-LI only
    const africa = resolveLightningTileRequests(4, 8, 8, now);
    expect(africa.map((r) => r.kind)).toEqual(['mtg-li']);

    // Central Europe (z=4, x=8, y=5 -> lon 0..22.5, lat 40.9..55.8) -> MTG-LI only
    const europe = resolveLightningTileRequests(4, 8, 5, now);
    expect(europe.map((r) => r.kind)).toEqual(['mtg-li']);

    // Western Atlantic overlap (z=4, x=5, y=6 -> lon -67.5..-45, lat 21.9..40.9) -> GOES-East + MTG-LI
    const atlantic = resolveLightningTileRequests(4, 5, 6, now);
    expect(atlantic.map((r) => r.kind)).toEqual(['glm', 'mtg-li']);

    // Central US (z=4, x=3, y=6 -> lon -112.5..-90, lat 21.9..40.9) -> GOES-East + GOES-West
    const centralUs = resolveLightningTileRequests(4, 3, 6, now);
    expect(centralUs.map((r) => r.kind)).toEqual(['glm', 'glm']);

    // Japan (z=4, x=14, y=6 -> lon 135..157.5, lat 21.9..40.9) -> outside both satellite FOVs
    const japan = resolveLightningTileRequests(4, 14, 6, now);
    expect(japan).toEqual([]);
  });
});
