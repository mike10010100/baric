import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectSweepsForCrossSection,
  computeCrossSection,
  findStrongestStormBaseline,
} from '../src/nexrad/crossSection';
import {
  applyStormRelativeVelocity,
  buildRangeRingsGeoJson,
  computeBeamHeightM,
  findNearestRadialIndex,
  geoToPolar,
  samplePolarTilt,
} from '../src/nexrad/polarMath';
import type {
  Level2MomentSlice,
  Level2Tilt,
  Level2Volume,
  MeasurePoint,
  RadarStation,
  SingleSiteProduct,
  StormMotionVector,
} from '../src/types/radar';

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const EARTH_RADIUS_M = 6371000;
const EFFECTIVE_EARTH_RADIUS_M = (4 / 3) * EARTH_RADIUS_M;

const KTLX: RadarStation = {
  id: 'KTLX',
  name: 'Oklahoma City',
  state: 'OK',
  country: 'US',
  lat: 35.3331,
  lon: -97.2778,
  elevationM: 370,
  stationType: 'WSR-88D',
};

const ZERO_STORM: StormMotionVector = {
  fromDeg: 240,
  speedKt: 0,
  source: 'manual',
};

function moveFromPoint(
  latDeg: number,
  lonDeg: number,
  bearingDeg: number,
  distanceM: number,
): MeasurePoint {
  const deg2rad = Math.PI / 180;
  const rad2deg = 180 / Math.PI;
  const phi1 = latDeg * deg2rad;
  const lam1 = lonDeg * deg2rad;
  const brng = bearingDeg * deg2rad;
  const d = distanceM / EARTH_RADIUS_M;
  const sinPhi2 = Math.sin(phi1) * Math.cos(d) + Math.cos(phi1) * Math.sin(d) * Math.cos(brng);
  const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));
  const lam2 =
    lam1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(d) * Math.cos(phi1),
      Math.cos(d) - Math.sin(phi1) * Math.sin(phi2),
    );
  return {
    lat: phi2 * rad2deg,
    lon: ((lam2 * rad2deg + 540) % 360) - 180,
  };
}

function encodeGate(value: number | null, scale: number, offset: number, maxCode = 255): number {
  if (value === null || Number.isNaN(value)) return 0;
  return Math.max(2, Math.min(maxCode, Math.round(value * scale + offset)));
}

function makeUniformSlice(opts: {
  moment: SingleSiteProduct;
  radialCount: number;
  gateCount: number;
  firstGateM?: number;
  gateSizeM?: number;
  scale?: number;
  offset?: number;
  dataWordSize?: 8 | 16;
  fillValue: number | null | ((radialIdx: number, gateIdx: number) => number | null);
}): Level2MomentSlice {
  const scale = opts.scale ?? 2;
  const offset = opts.offset ?? 66;
  const wordSize = opts.dataWordSize ?? 8;
  const maxCode = wordSize === 16 ? 65535 : 255;
  const raw =
    wordSize === 16
      ? new Uint16Array(opts.radialCount * opts.gateCount)
      : new Uint8Array(opts.radialCount * opts.gateCount);

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let r = 0; r < opts.radialCount; r++) {
    for (let g = 0; g < opts.gateCount; g++) {
      const v = typeof opts.fillValue === 'function' ? opts.fillValue(r, g) : opts.fillValue;
      const code = encodeGate(v, scale, offset, maxCode);
      raw[r * opts.gateCount + g] = code;
      if (code > 1) {
        const phys = (code - offset) / scale;
        if (phys < minVal) minVal = phys;
        if (phys > maxVal) maxVal = phys;
      }
    }
  }

  return {
    moment: opts.moment,
    gateCount: opts.gateCount,
    firstGateM: opts.firstGateM ?? 2000,
    gateSizeM: opts.gateSizeM ?? 1000,
    scale,
    offset,
    dataWordSize: wordSize,
    raw,
    minVal: Number.isFinite(minVal) ? minVal : 0,
    maxVal: Number.isFinite(maxVal) ? maxVal : 0,
  };
}

function makeSyntheticTilt(opts: {
  elevationNumber: number;
  elevationDeg: number;
  radialCount?: number;
  azimuths?: Float32Array;
  nyquistMs?: number | null;
  moments: Partial<Record<SingleSiteProduct, Level2MomentSlice>>;
}): Level2Tilt {
  const radialCount = opts.radialCount ?? opts.azimuths?.length ?? 36;
  const azimuths =
    opts.azimuths ?? Float32Array.from({ length: radialCount }, (_, i) => (i * 360) / radialCount);
  const availableMoments = Object.keys(opts.moments) as SingleSiteProduct[];
  return {
    elevationNumber: opts.elevationNumber,
    elevationDeg: opts.elevationDeg,
    radialCount,
    azimuths,
    nyquistMs: opts.nyquistMs ?? null,
    moments: opts.moments,
    availableMoments,
  };
}

function makeVolume(tilts: Level2Tilt[]): Level2Volume {
  return {
    stationId: KTLX.id,
    scanKey: 'KTLX_SYNTH_01',
    timestampMs: 1_750_000_000_000,
    vcp: 215,
    tilts,
  };
}

describe('NEXRAD polarMath extended geometry, rings, and polar sampling', () => {
  it('matches analytic 4/3 Earth refraction formula across ranges/tilts and handles edge cases', () => {
    const cases: Array<[number, number, number]> = [
      [50_000, 0.5, 370],
      [150_000, 0.5, 370],
      [230_000, 1.45, 200],
      [50_000, 19.5, 0],
    ];
    for (const [r, elevDeg, siteM] of cases) {
      const theta = (elevDeg * Math.PI) / 180;
      const expected =
        Math.sqrt(
          r * r +
            EFFECTIVE_EARTH_RADIUS_M * EFFECTIVE_EARTH_RADIUS_M +
            2 * r * EFFECTIVE_EARTH_RADIUS_M * Math.sin(theta),
        ) -
        EFFECTIVE_EARTH_RADIUS_M +
        siteM;
      expect(computeBeamHeightM(r, elevDeg, siteM)).toBeCloseTo(expected, 6);
    }

    // Monotonicity with range & elevation
    expect(computeBeamHeightM(120_000, 0.5, 300)).toBeGreaterThan(
      computeBeamHeightM(60_000, 0.5, 300),
    );
    expect(computeBeamHeightM(60_000, 2.4, 300)).toBeGreaterThan(
      computeBeamHeightM(60_000, 0.5, 300),
    );

    // Negative elevation tilt clamps to site elevation at short range, then lifts via Earth curvature
    expect(computeBeamHeightM(10_000, -0.5, 370)).toBe(370);
    expect(computeBeamHeightM(200_000, -0.5, 370)).toBeGreaterThan(370);

    // Negative site elevation (below sea level) and non-finite / non-positive guards
    expect(computeBeamHeightM(0, 0.5, -50)).toBe(-50);
    expect(computeBeamHeightM(-500, 0.5, 250)).toBe(250);
    expect(computeBeamHeightM(Number.NaN, 0.5, 250)).toBe(250);
    expect(computeBeamHeightM(50_000, Number.POSITIVE_INFINITY, 250)).toBe(250);
    expect(computeBeamHeightM(50_000, 0.5, Number.NaN)).toBeCloseTo(
      computeBeamHeightM(50_000, 0.5, 0),
      6,
    );
  });

  it('handles great-circle edge cases in geoToPolar (all bearings, identical, antimeridian, antipodal, high-lat, NaN)', () => {
    // Identical point
    expect(geoToPolar(35.33, -97.28, 35.33, -97.28).rangeM).toBe(0);

    // Non-finite inputs
    expect(geoToPolar(Number.NaN, -97, 36, -97)).toEqual({ rangeM: 0, azimuthDeg: 0 });
    expect(geoToPolar(35, -97, 36, Number.POSITIVE_INFINITY)).toEqual({ rangeM: 0, azimuthDeg: 0 });

    // Cardinal bearings S and W
    const dueSouth = geoToPolar(36, -97, 35, -97);
    expect(dueSouth.azimuthDeg).toBeCloseTo(180, 1);
    expect(dueSouth.rangeM).toBeCloseTo((Math.PI / 180) * EARTH_RADIUS_M, -1);

    const dueWest = geoToPolar(0, 1, 0, 0);
    expect(dueWest.azimuthDeg).toBeCloseTo(270, 1);

    // Antimeridian crossing eastbound (+179.5 -> -179.5 is 1° due East, ~111.2 km)
    const crossEast = geoToPolar(0, 179.5, 0, -179.5);
    expect(crossEast.azimuthDeg).toBeCloseTo(90, 2);
    expect(crossEast.rangeM).toBeCloseTo((Math.PI / 180) * EARTH_RADIUS_M, -1);

    // Antimeridian crossing westbound (-179.5 -> +179.5 is 1° due West)
    const crossWest = geoToPolar(0, -179.5, 0, 179.5);
    expect(crossWest.azimuthDeg).toBeCloseTo(270, 2);
    expect(crossWest.rangeM).toBeCloseTo((Math.PI / 180) * EARTH_RADIUS_M, -1);

    // Antipodal points: distance = pi * R_earth without NaN
    const antipode = geoToPolar(0, 0, 0, 180);
    expect(Number.isFinite(antipode.rangeM)).toBe(true);
    expect(antipode.rangeM).toBeCloseTo(Math.PI * EARTH_RADIUS_M, -1);

    // High latitude: 1° lon at 80°N is ~cos(80°) of equatorial degree
    const highLat = geoToPolar(80, 0, 80, 1);
    expect(highLat.rangeM).toBeCloseTo(
      (Math.PI / 180) * EARTH_RADIUS_M * Math.cos((80 * Math.PI) / 180),
      -2,
    );
  });

  it('builds closed concentric range rings whose vertices round-trip cleanly through geoToPolar', () => {
    const fc = buildRangeRingsGeoJson(KTLX.lat, KTLX.lon);
    expect(fc.type).toBe('FeatureCollection');
    expect(fc.features).toHaveLength(4);
    expect(fc.features.map((f) => f.properties?.radiusKm)).toEqual([50, 100, 150, 230]);
    expect(fc.features.map((f) => f.properties?.label)).toEqual([
      '50 km',
      '100 km',
      '150 km',
      '230 km',
    ]);

    for (const feature of fc.features) {
      expect(feature.geometry.type).toBe('LineString');
      const coords = (feature.geometry as GeoJSON.LineString).coordinates;
      const rKm = Number(feature.properties?.radiusKm);
      expect(coords).toHaveLength(97); // 96 steps + closing point
      // Ring closes exactly
      expect(coords[0][0]).toBeCloseTo(coords[96][0], 6);
      expect(coords[0][1]).toBeCloseTo(coords[96][1], 6);

      // Every 12th vertex (every 45° bearing) round-trips back to exact range & azimuth
      for (let i = 0; i < 96; i += 12) {
        const [lon, lat] = coords[i];
        const polar = geoToPolar(KTLX.lat, KTLX.lon, lat, lon);
        expect(polar.rangeM).toBeCloseTo(rKm * 1000, 0);
        const expectedAz = (i / 96) * 360;
        const diff = Math.abs(polar.azimuthDeg - expectedAz);
        expect(Math.min(diff, 360 - diff)).toBeLessThan(0.05);
      }
    }

    // Antimeridian site rings still round-trip cleanly through geoToPolar
    const antimeridianRings = buildRangeRingsGeoJson(18.0, 179.5, [100]);
    expect(antimeridianRings.features).toHaveLength(1);
    const eastVertex = (antimeridianRings.features[0].geometry as GeoJSON.LineString)
      .coordinates[24];
    const eastPolar = geoToPolar(18.0, 179.5, eastVertex[1], eastVertex[0]);
    expect(eastPolar.rangeM).toBeCloseTo(100_000, 0);
    expect(eastPolar.azimuthDeg).toBeCloseTo(90, 0);

    // Invalid site or radii guards
    expect(buildRangeRingsGeoJson(Number.NaN, -97).features).toEqual([]);
    expect(buildRangeRingsGeoJson(35, Number.POSITIVE_INFINITY).features).toEqual([]);
    const filtered = buildRangeRingsGeoJson(35, -97, [
      0,
      -25,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      75,
    ]);
    expect(filtered.features).toHaveLength(1);
    expect(filtered.features[0].properties?.radiusKm).toBe(75);
  });

  it('guards non-finite inputs and azimuth wraparound in applyStormRelativeVelocity', () => {
    const storm: StormMotionVector = { fromDeg: 0, speedKt: 30, source: 'bunkers-rm' };
    // Moving FROM north (0°) -> TO south (180°); beam looking south sees full storm component subtracted
    expect(applyStormRelativeVelocity(20, 180, storm)).toBeCloseTo(20 - 30 * 0.514444, 4);
    expect(applyStormRelativeVelocity(20, 0, storm)).toBeCloseTo(20 + 30 * 0.514444, 4);
    expect(applyStormRelativeVelocity(20, 360, storm)).toBeCloseTo(
      applyStormRelativeVelocity(20, 0, storm),
      6,
    );

    // Non-finite arguments return raw velocity unmodified
    expect(Number.isNaN(applyStormRelativeVelocity(Number.NaN, 90, storm))).toBe(true);
    expect(applyStormRelativeVelocity(12, Number.NaN, storm)).toBe(12);
    expect(
      applyStormRelativeVelocity(12, 90, { ...storm, speedKt: Number.POSITIVE_INFINITY }),
    ).toBe(12);
    expect(applyStormRelativeVelocity(12, 90, { ...storm, fromDeg: Number.NaN })).toBe(12);
  });

  it('samples exact polar gates, handles circular 0° wraparound, sentinels, cone of silence, and OOB in samplePolarTilt', () => {
    // 4 radials at [2°, 90°, 180°, 359.5°] so 0.1° wraps circularly back to index 3 (359.5°)
    const azimuths = new Float32Array([2, 90, 180, 359.5]);
    const slice = makeUniformSlice({
      moment: 'REF',
      radialCount: 4,
      gateCount: 20,
      firstGateM: 2000,
      gateSizeM: 1000,
      scale: 2,
      offset: 66,
      fillValue: (r, g) => (r + 1) * 10 + g,
    });
    // Mark radial 1, gate 5 as below-threshold (0) and gate 6 as range-folded (1)
    slice.raw[1 * 20 + 5] = 0;
    slice.raw[1 * 20 + 6] = 1;

    const tilt = makeSyntheticTilt({
      elevationNumber: 1,
      elevationDeg: 0.5,
      azimuths,
      moments: { REF: slice },
    });

    // Target at 90° azimuth, 7.5 km range -> gateIdx = floor((7500-2000)/1000) = 5 -> sentinel 0 -> value null
    const ptSentinel0 = moveFromPoint(KTLX.lat, KTLX.lon, 90, 7500);
    const s0 = samplePolarTilt(
      KTLX.lat,
      KTLX.lon,
      KTLX.elevationM,
      tilt,
      slice,
      ptSentinel0.lat,
      ptSentinel0.lon,
    );
    expect(s0).not.toBeNull();
    expect(s0?.value).toBeNull();
    expect(s0?.rangeKm).toBeCloseTo(7.5, 2);
    expect(s0?.beamHeightFt).toBeCloseTo((s0?.beamHeightM ?? 0) * 3.28084, 3);

    // Gate 6 -> sentinel 1 (range-folded) -> value null
    const ptSentinel1 = moveFromPoint(KTLX.lat, KTLX.lon, 90, 8500);
    expect(
      samplePolarTilt(
        KTLX.lat,
        KTLX.lon,
        KTLX.elevationM,
        tilt,
        slice,
        ptSentinel1.lat,
        ptSentinel1.lon,
      )?.value,
    ).toBeNull();

    // Gate 7 on radial 1 (90°) -> value = (1+1)*10 + 7 = 27 dBZ
    const ptValid = moveFromPoint(KTLX.lat, KTLX.lon, 90, 9500);
    const sv = samplePolarTilt(
      KTLX.lat,
      KTLX.lon,
      KTLX.elevationM,
      tilt,
      slice,
      ptValid.lat,
      ptValid.lon,
    );
    expect(sv?.value).toBeCloseTo(27, 2);
    expect(sv?.azimuthDeg).toBeCloseTo(90, 0);

    // Circular wraparound across 0°: target at 0.1° is 0.6° from 359.5° (radial 3) vs 1.9° from 2° (radial 0)
    const ptWrap = moveFromPoint(KTLX.lat, KTLX.lon, 0.1, 5500); // gateIdx = 3
    const sw = samplePolarTilt(
      KTLX.lat,
      KTLX.lon,
      KTLX.elevationM,
      tilt,
      slice,
      ptWrap.lat,
      ptWrap.lon,
    );
    expect(sw?.value).toBeCloseTo((3 + 1) * 10 + 3, 2); // 43 dBZ from radial 3

    // Inside cone of silence (< firstGateM = 2000m): returns PolarSample with value null
    const ptNear = moveFromPoint(KTLX.lat, KTLX.lon, 90, 500);
    const sNear = samplePolarTilt(
      KTLX.lat,
      KTLX.lon,
      KTLX.elevationM,
      tilt,
      slice,
      ptNear.lat,
      ptNear.lon,
    );
    expect(sNear).not.toBeNull();
    expect(sNear?.value).toBeNull();
    expect(sNear?.rangeKm).toBeCloseTo(0.5, 2);

    // Beyond max range (> 22,000 m): returns null
    const ptFar = moveFromPoint(KTLX.lat, KTLX.lon, 90, 25_000);
    expect(
      samplePolarTilt(KTLX.lat, KTLX.lon, KTLX.elevationM, tilt, slice, ptFar.lat, ptFar.lon),
    ).toBeNull();

    // Empty azimuths returns PolarSample with null value; invalid coords / geometry return null
    const emptyAzTilt = { ...tilt, azimuths: new Float32Array(0), radialCount: 0 };
    expect(
      samplePolarTilt(
        KTLX.lat,
        KTLX.lon,
        KTLX.elevationM,
        emptyAzTilt,
        slice,
        ptValid.lat,
        ptValid.lon,
      )?.value,
    ).toBeNull();
    expect(
      samplePolarTilt(Number.NaN, KTLX.lon, KTLX.elevationM, tilt, slice, ptValid.lat, ptValid.lon),
    ).toBeNull();
    expect(
      samplePolarTilt(
        KTLX.lat,
        KTLX.lon,
        KTLX.elevationM,
        tilt,
        { ...slice, gateSizeM: 0 },
        ptValid.lat,
        ptValid.lon,
      ),
    ).toBeNull();
    expect(
      samplePolarTilt(
        KTLX.lat,
        KTLX.lon,
        KTLX.elevationM,
        tilt,
        { ...slice, gateCount: 0 },
        ptValid.lat,
        ptValid.lon,
      ),
    ).toBeNull();
  });
});

describe('NEXRAD vertical cross-section engine (crossSection.ts)', () => {
  it('collects, deduplicates split-cuts (Nyquist for VEL/SRV/SW, gateCount for REF/dual-pol), and sorts sweeps', () => {
    const vol = makeVolume([
      makeSyntheticTilt({
        elevationNumber: 5,
        elevationDeg: 3.1,
        nyquistMs: 28,
        moments: {
          REF: makeUniformSlice({ moment: 'REF', radialCount: 36, gateCount: 100, fillValue: 30 }),
          VEL: makeUniformSlice({ moment: 'VEL', radialCount: 36, gateCount: 100, fillValue: 10 }),
        },
      }),
      // Split-cut pair near 0.5°: surveillance cut (more gates, no Nyquist) vs Doppler cut (high Nyquist)
      makeSyntheticTilt({
        elevationNumber: 1,
        elevationDeg: 0.5,
        nyquistMs: null,
        moments: {
          REF: makeUniformSlice({ moment: 'REF', radialCount: 36, gateCount: 200, fillValue: 40 }),
          VEL: makeUniformSlice({ moment: 'VEL', radialCount: 36, gateCount: 180, fillValue: 5 }),
          ZDR: makeUniformSlice({ moment: 'ZDR', radialCount: 36, gateCount: 200, fillValue: 2 }),
        },
      }),
      makeSyntheticTilt({
        elevationNumber: 2,
        elevationDeg: 0.54,
        nyquistMs: 31.5,
        moments: {
          REF: makeUniformSlice({ moment: 'REF', radialCount: 36, gateCount: 120, fillValue: 35 }),
          VEL: makeUniformSlice({ moment: 'VEL', radialCount: 36, gateCount: 120, fillValue: 22 }),
          SW: makeUniformSlice({ moment: 'SW', radialCount: 36, gateCount: 120, fillValue: 4 }),
        },
      }),
    ]);

    const refSweeps = collectSweepsForCrossSection(vol, 'REF');
    expect(refSweeps.map((s) => s.elevationDeg)).toEqual([0.5, 3.1]);
    expect(refSweeps[0].slice.gateCount).toBe(200);

    const srvSweeps = collectSweepsForCrossSection(vol, 'SRV');
    expect(srvSweeps.map((s) => s.elevationDeg)).toEqual([0.54, 3.1]);
    expect(srvSweeps[0].tilt.nyquistMs).toBe(31.5);

    const swSweeps = collectSweepsForCrossSection(vol, 'SW');
    expect(swSweeps).toHaveLength(1);
    expect(swSweeps[0].elevationDeg).toBe(0.54);

    expect(collectSweepsForCrossSection(vol, 'PHI')).toEqual([]);
  });

  it('extracts multi-tilt cross-sections with 4/3 beam heights, vertical interpolation, floor/ceiling bounds, and echo tops', () => {
    // 4 tilts at 0.5°, 2.5°, 5.5°, 10.0° with known reflectivity: 20, 40, 50, 12 dBZ
    const tiltSpecs = [
      { n: 1, deg: 0.5, dbz: 20 },
      { n: 2, deg: 2.5, dbz: 40 },
      { n: 3, deg: 5.5, dbz: 50 },
      { n: 4, deg: 10.0, dbz: 12 }, // < 18 dBZ -> echo top should come from 5.5° tilt!
    ];
    const vol = makeVolume(
      tiltSpecs.map((t) =>
        makeSyntheticTilt({
          elevationNumber: t.n,
          elevationDeg: t.deg,
          moments: {
            REF: makeUniformSlice({
              moment: 'REF',
              radialCount: 36,
              gateCount: 150,
              firstGateM: 2000,
              gateSizeM: 1000,
              fillValue: t.dbz,
            }),
          },
        }),
      ),
    );

    // Baseline due north from 30 km to 100 km from KTLX
    const start = moveFromPoint(KTLX.lat, KTLX.lon, 0, 30_000);
    const end = moveFromPoint(KTLX.lat, KTLX.lon, 0, 100_000);
    const cols = 15;
    const rows = 90;
    const maxAltKm = 18;

    const res = computeCrossSection(
      KTLX,
      vol,
      'REF',
      { start, end },
      ZERO_STORM,
      cols,
      rows,
      maxAltKm,
    );
    expect(res).not.toBeNull();
    const cs = res!;

    expect(cs.cols).toBe(cols);
    expect(cs.rows).toBe(rows);
    expect(cs.maxAltitudeKm).toBe(maxAltKm);
    expect(cs.lengthKm).toBeCloseTo(70, 0);
    expect(cs.bearingDeg).toBeCloseTo(0, 1);
    expect(cs.tiltCount).toBe(4);
    expect(cs.minElevDeg).toBe(0.5);
    expect(cs.maxElevDeg).toBe(10.0);
    expect(cs.values.length).toBe(cols * rows);
    expect(cs.beamCurves).toHaveLength(4);

    // Endpoints match baseline A -> B
    expect(cs.coords[0].lat).toBeCloseTo(start.lat, 5);
    expect(cs.coords[cols - 1].lat).toBeCloseTo(end.lat, 4);

    // Lowest beam curve matches computeBeamHeightM and rises monotonically along the radial baseline
    const hStart0 = computeBeamHeightM(30_000, 0.5, KTLX.elevationM) / 1000;
    const hEnd0 = computeBeamHeightM(100_000, 0.5, KTLX.elevationM) / 1000;
    expect(cs.lowestBeamKm[0]).toBeCloseTo(hStart0, 2);
    expect(cs.lowestBeamKm[cols - 1]).toBeCloseTo(hEnd0, 2);
    expect(cs.lowestBeamKm[cols - 1]).toBeGreaterThan(cs.lowestBeamKm[0]);

    // Check vertical interpolation at the middle column (~65 km range)
    const midCol = 7;
    const h1 = cs.beamCurves[1].heightsKm[midCol]; // 2.5° -> 40 dBZ
    const h2 = cs.beamCurves[2].heightsKm[midCol]; // 5.5° -> 50 dBZ
    const midAlt = (h1 + h2) * 0.5;
    const midRow = Math.floor((midAlt / maxAltKm) * rows);
    const actualAlt = ((midRow + 0.5) / rows) * maxAltKm;
    const expectedInterp = 40 + (50 - 40) * ((actualAlt - h1) / (h2 - h1));
    expect(cs.values[midRow * cols + midCol]).toBeCloseTo(expectedInterp, 2);

    // Earth-curvature floor: at 100 km (col = cols - 1), lowestBeamKm ≈ 1.83 km, halfBeamKm ≈ 0.91 km -> row 0 (0.1 km) is NaN
    expect(Number.isNaN(cs.values[cols - 1])).toBe(true);
    // Above top beam at 30 km (col 0): 10° beam ≈ 5.63 km, halfBeamKm ≈ 0.28 km -> top row (~17.9 km) is NaN
    expect(Number.isNaN(cs.values[(rows - 1) * cols])).toBe(true);

    // Peak reflectivity is 50 dBZ; echoTopKm comes from 5.5° tilt at 100 km (since 10° is only 12 dBZ < 18 dBZ)
    expect(cs.peakValue).toBeCloseTo(50, 2);
    const expectedEchoTop = computeBeamHeightM(100_000, 5.5, KTLX.elevationM) / 1000;
    expect(cs.echoTopKm).toBeCloseTo(expectedEchoTop, 1);
  });

  it('preserves sharp overhang vaults (BWER) instead of smearing across empty sky between beams', () => {
    // Low tilt (0.5°) has empty sky (NaN / <3 dBZ); upper tilt (8.0°) has 55 dBZ overhang
    const vol = makeVolume([
      makeSyntheticTilt({
        elevationNumber: 1,
        elevationDeg: 0.5,
        moments: {
          REF: makeUniformSlice({
            moment: 'REF',
            radialCount: 36,
            gateCount: 100,
            fillValue: 1, // < 3 dBZ -> filtered to NaN!
          }),
        },
      }),
      makeSyntheticTilt({
        elevationNumber: 2,
        elevationDeg: 8.0,
        moments: {
          REF: makeUniformSlice({
            moment: 'REF',
            radialCount: 36,
            gateCount: 100,
            fillValue: 55,
          }),
        },
      }),
    ]);

    const pt = moveFromPoint(KTLX.lat, KTLX.lon, 90, 60_000);
    const res = computeCrossSection(
      KTLX,
      vol,
      'REF',
      { start: pt, end: pt },
      ZERO_STORM,
      1,
      180,
      18,
    );
    expect(res).not.toBeNull();
    const cs = res!;

    const hLow = cs.beamCurves[0].heightsKm[0]; // ~1.11 km
    const hHigh = cs.beamCurves[1].heightsKm[0]; // ~8.93 km
    // Mid-gap (~5.0 km) is far outside edgeSnapKm (~0.79 km) -> MUST remain NaN!
    const midRow = Math.floor((((hLow + hHigh) * 0.5) / 18) * 180);
    expect(Number.isNaN(cs.values[midRow])).toBe(true);

    // Just below upper beam (~0.2 km below hHigh) is inside edgeSnapKm -> snaps cleanly to 55 dBZ
    const nearUpperRow = Math.floor(((hHigh - 0.2) / 18) * 180);
    expect(cs.values[nearUpperRow]).toBeCloseTo(55, 1);

    // Reverse: low tilt valid (48 dBZ), upper tilt empty (NaN) -> sharp storm top snaps above hLow only within edgeSnapKm
    const sharpTopVol = makeVolume([
      makeSyntheticTilt({
        elevationNumber: 1,
        elevationDeg: 0.5,
        moments: {
          REF: makeUniformSlice({ moment: 'REF', radialCount: 36, gateCount: 100, fillValue: 48 }),
        },
      }),
      makeSyntheticTilt({
        elevationNumber: 2,
        elevationDeg: 8.0,
        moments: {
          REF: makeUniformSlice({
            moment: 'REF',
            radialCount: 36,
            gateCount: 100,
            fillValue: null,
          }),
        },
      }),
    ]);
    const topCs = computeCrossSection(
      KTLX,
      sharpTopVol,
      'REF',
      { start: pt, end: pt },
      ZERO_STORM,
      1,
      180,
      18,
    )!;
    const nearLowerRow = Math.floor(((hLow + 0.2) / 18) * 180);
    expect(topCs.values[nearLowerRow]).toBeCloseTo(48, 1);
    expect(Number.isNaN(topCs.values[midRow])).toBe(true);
  });

  it('handles VEL signed abs-peak, SRV storm-motion subtraction, dual-pol ZDR/PHI, and cross-moment echoTopKm', () => {
    const vol = makeVolume([
      makeSyntheticTilt({
        elevationNumber: 1,
        elevationDeg: 0.5,
        nyquistMs: 30,
        moments: {
          REF: makeUniformSlice({ moment: 'REF', radialCount: 36, gateCount: 100, fillValue: 45 }),
          VEL: makeUniformSlice({
            moment: 'VEL',
            radialCount: 36,
            gateCount: 100,
            scale: 2,
            offset: 129,
            fillValue: -35, // Strong inbound
          }),
          ZDR: makeUniformSlice({
            moment: 'ZDR',
            radialCount: 36,
            gateCount: 100,
            scale: 16,
            offset: 128,
            fillValue: -1.5, // Negative ZDR must NOT be filtered by REF < 3 check
          }),
          PHI: makeUniformSlice({
            moment: 'PHI',
            radialCount: 36,
            gateCount: 100,
            scale: 10,
            offset: 2,
            dataWordSize: 16,
            fillValue: 180,
          }),
        },
      }),
      makeSyntheticTilt({
        elevationNumber: 2,
        elevationDeg: 3.0,
        nyquistMs: 30,
        moments: {
          REF: makeUniformSlice({ moment: 'REF', radialCount: 36, gateCount: 100, fillValue: 22 }),
          VEL: makeUniformSlice({
            moment: 'VEL',
            radialCount: 36,
            gateCount: 100,
            scale: 2,
            offset: 129,
            fillValue: 20, // Smaller outbound magnitude than |-35|
          }),
        },
      }),
    ]);

    const start = moveFromPoint(KTLX.lat, KTLX.lon, 90, 40_000);
    const end = moveFromPoint(KTLX.lat, KTLX.lon, 90, 60_000);

    // VEL: peak tracks by |v| -> -35 wins over +20; echoTopKm still computed from REF sweeps!
    const velRes = computeCrossSection(KTLX, vol, 'VEL', { start, end }, ZERO_STORM, 5, 36, 12);
    expect(velRes).not.toBeNull();
    expect(velRes?.peakValue).toBeCloseTo(-35, 1);
    expect(velRes?.echoTopKm).toBeCloseTo(
      computeBeamHeightM(60_000, 3.0, KTLX.elevationM) / 1000,
      1,
    );

    // SRV: storm moving FROM 270° (west) -> TO 90° (east) at 20 kt (~10.289 m/s)
    // Looking due east (90°): SRV = -35 - 10.28888 = -45.28888 m/s
    const stormEast: StormMotionVector = { fromDeg: 270, speedKt: 20, source: 'manual' };
    const srvRes = computeCrossSection(KTLX, vol, 'SRV', { start, end }, stormEast, 5, 36, 12);
    expect(srvRes).not.toBeNull();
    expect(srvRes?.peakValue).toBeCloseTo(-35 - 20 * 0.514444, 1);

    // ZDR preserves negative values; 16-bit PHI decodes cleanly
    const zdrRes = computeCrossSection(KTLX, vol, 'ZDR', { start, end }, ZERO_STORM, 3, 36, 12);
    expect(zdrRes?.peakValue).toBeCloseTo(-1.5, 2);

    const phiRes = computeCrossSection(KTLX, vol, 'PHI', { start, end }, ZERO_STORM, 3, 36, 12);
    expect(phiRes?.peakValue).toBeCloseTo(180, 1);
  });

  it('handles out-of-range baselines, zero-length baselines, invalid inputs, and sanitized defaults', () => {
    const vol = makeVolume([
      makeSyntheticTilt({
        elevationNumber: 1,
        elevationDeg: 0.5,
        moments: {
          REF: makeUniformSlice({
            moment: 'REF',
            radialCount: 36,
            gateCount: 50,
            firstGateM: 2000,
            gateSizeM: 1000, // max range 52 km
            fillValue: 45,
          }),
        },
      }),
    ]);

    const start = moveFromPoint(KTLX.lat, KTLX.lon, 0, 20_000);
    const end = moveFromPoint(KTLX.lat, KTLX.lon, 0, 40_000);

    // Invalid coords or missing moment / empty volume -> null
    expect(
      computeCrossSection({ ...KTLX, lat: Number.NaN }, vol, 'REF', { start, end }, ZERO_STORM),
    ).toBeNull();
    expect(
      computeCrossSection(
        KTLX,
        vol,
        'REF',
        { start: { lat: 35, lon: Number.NaN }, end },
        ZERO_STORM,
      ),
    ).toBeNull();
    expect(computeCrossSection(KTLX, vol, 'VEL', { start, end }, ZERO_STORM)).toBeNull();
    expect(computeCrossSection(KTLX, makeVolume([]), 'REF', { start, end }, ZERO_STORM)).toBeNull();

    // Baseline completely beyond radar max range (100..150 km > 52 km) -> NaN grid, null peak & echoTop
    const farStart = moveFromPoint(KTLX.lat, KTLX.lon, 0, 100_000);
    const farEnd = moveFromPoint(KTLX.lat, KTLX.lon, 0, 150_000);
    const farRes = computeCrossSection(
      KTLX,
      vol,
      'REF',
      { start: farStart, end: farEnd },
      ZERO_STORM,
      5,
      20,
      15,
    );
    expect(farRes).not.toBeNull();
    expect(farRes?.peakValue).toBeNull();
    expect(farRes?.peakAltKm).toBeNull();
    expect(farRes?.peakDistKm).toBeNull();
    expect(farRes?.echoTopKm).toBeNull();
    expect(Array.from(farRes!.values).every((v) => Number.isNaN(v))).toBe(true);

    // Zero-length baseline clamps lengthKm to 0.5; non-finite cols/rows/maxAlt fall back to defaults
    const zeroRes = computeCrossSection(
      KTLX,
      vol,
      'REF',
      { start, end: start },
      ZERO_STORM,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -5,
    );
    expect(zeroRes).not.toBeNull();
    expect(zeroRes?.lengthKm).toBe(0.5);
    expect(zeroRes?.cols).toBe(220);
    expect(zeroRes?.rows).toBe(108);
    expect(zeroRes?.maxAltitudeKm).toBe(18);
  });

  it('locates strongest storm core in 15..190 km while ignoring clutter/far echoes, and falls back when clear-air', () => {
    // 36 radials (every 10°), 250 gates @ 1000 m starting at 2000 m (2..252 km)
    // Clutter at 5 km (gate 3) = 75 dBZ (must be ignored < 15 km)
    // Far echo at 210 km (gate 208) = 72 dBZ (must be ignored > 190 km)
    // Real storm core at radial 12 (120°), gate 79 (81 km, since minGate=13 -> 13 + 3*22 = 79) = 64 dBZ
    const slice = makeUniformSlice({
      moment: 'REF',
      radialCount: 36,
      gateCount: 250,
      firstGateM: 2000,
      gateSizeM: 1000,
      fillValue: (r, g) => {
        if (r === 4 && g === 3) return 75; // 5 km clutter
        if (r === 8 && g === 208) return 72; // 210 km far echo
        if (r === 12 && g === 79) return 64; // 81 km core at 120°
        return 10;
      },
    });
    const vol = makeVolume([
      makeSyntheticTilt({ elevationNumber: 1, elevationDeg: 0.5, moments: { REF: slice } }),
    ]);

    const baseline = findStrongestStormBaseline(KTLX, vol);
    expect(baseline).not.toBeNull();

    // Baseline should span ~90 km centered around 81 km @ 120° (start ~36 km, end ~126 km)
    const span = geoToPolar(
      baseline!.start.lat,
      baseline!.start.lon,
      baseline!.end.lat,
      baseline!.end.lon,
    );
    expect(span.rangeM).toBeCloseTo(90_000, -2);
    const startPolar = geoToPolar(KTLX.lat, KTLX.lon, baseline!.start.lat, baseline!.start.lon);
    const endPolar = geoToPolar(KTLX.lat, KTLX.lon, baseline!.end.lat, baseline!.end.lon);
    expect(startPolar.rangeM).toBeCloseTo(36_000, -3);
    expect(endPolar.rangeM).toBeCloseTo(126_000, -3);
    expect(endPolar.azimuthDeg).toBeCloseTo(120, 0);

    // Clear-air volume (all <= 18 dBZ) falls back to 90 km baseline centered 65 km at 60° NE
    const clearSlice = makeUniformSlice({
      moment: 'REF',
      radialCount: 36,
      gateCount: 250,
      firstGateM: 2000,
      gateSizeM: 1000,
      fillValue: 12,
    });
    const clearVol = makeVolume([
      makeSyntheticTilt({ elevationNumber: 1, elevationDeg: 0.5, moments: { REF: clearSlice } }),
    ]);
    const fallback = findStrongestStormBaseline(KTLX, clearVol);
    expect(fallback).not.toBeNull();
    const fbSpan = geoToPolar(
      fallback!.start.lat,
      fallback!.start.lon,
      fallback!.end.lat,
      fallback!.end.lon,
    );
    expect(fbSpan.rangeM).toBeCloseTo(90_000, -2);
    const fbEnd = geoToPolar(KTLX.lat, KTLX.lon, fallback!.end.lat, fallback!.end.lon);
    expect(fbEnd.azimuthDeg).toBeCloseTo(60, 0);
    expect(fbEnd.rangeM).toBeCloseTo(110_000, -3);

    // Invalid inputs return null (bad station, empty volume, degenerate gateSizeM/azimuths, <15km max range)
    expect(findStrongestStormBaseline({ ...KTLX, lat: Number.NaN }, vol)).toBeNull();
    expect(findStrongestStormBaseline(KTLX, makeVolume([]))).toBeNull();
    expect(
      findStrongestStormBaseline(
        KTLX,
        makeVolume([
          makeSyntheticTilt({
            elevationNumber: 1,
            elevationDeg: 0.5,
            azimuths: new Float32Array(0),
            radialCount: 0,
            moments: { REF: { ...slice, gateSizeM: 0 } },
          }),
        ]),
      ),
    ).toBeNull();
    // Short-range slice (< 15 km max range -> maxGate <= minGate) returns null
    const tinySlice = makeUniformSlice({
      moment: 'REF',
      radialCount: 36,
      gateCount: 10,
      firstGateM: 1000,
      gateSizeM: 500,
      fillValue: 50,
    });
    expect(
      findStrongestStormBaseline(
        KTLX,
        makeVolume([
          makeSyntheticTilt({ elevationNumber: 1, elevationDeg: 0.5, moments: { REF: tinySlice } }),
        ]),
      ),
    ).toBeNull();
  });
});

function encodeTerrariumRgb(elevM: number): [number, number, number] {
  const shifted = elevM + 32768;
  const r = Math.floor(shifted / 256);
  const rem = shifted - r * 256;
  const g = Math.floor(rem);
  const b = Math.round((rem - g) * 256);
  return [r, g, b];
}

function makeSolidTerrariumRgba(width: number, height: number, elevM: number): Uint8ClampedArray {
  const [r, g, b] = encodeTerrariumRgb(elevM);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return data;
}

function parseDemTileUrl(url: string): { z: number; x: number; y: number } {
  const m = url.match(/\/(\d+)\/(\d+)\/(\d+)\.webp$/);
  if (!m) throw new Error(`Unexpected DEM tile URL: ${url}`);
  return { z: Number(m[1]), x: Number(m[2]), y: Number(m[3]) };
}

interface FakeBitmap {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  close: () => void;
}

function installDemBrowserMocks(opts: {
  tileProvider: (
    z: number,
    x: number,
    y: number,
  ) => {
    status?: number;
    width?: number;
    height?: number;
    rgba?: Uint8ClampedArray;
    error?: Error;
    delayMs?: number;
  };
  useOffscreenCanvas?: boolean;
}) {
  const closeSpy = vi.fn<() => void>();
  const bitmapByBlob = new WeakMap<Blob, FakeBitmap>();

  const fetchMock = vi.fn<FetchFn>().mockImplementation(async (input) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const { z, x, y } = parseDemTileUrl(url);
    const spec = opts.tileProvider(z, x, y);
    if (spec.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, spec.delayMs));
    }
    if (spec.error) throw spec.error;
    const status = spec.status ?? 200;
    if (status < 200 || status >= 300) {
      return new Response('missing', { status });
    }
    const width = spec.width ?? 512;
    const height = spec.height ?? 512;
    const rgba = spec.rgba ?? makeSolidTerrariumRgba(width, height, 0);
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    bitmapByBlob.set(blob, { width, height, rgba, close: closeSpy });
    return {
      ok: true,
      status,
      blob: () => Promise.resolve(blob),
    } as unknown as Response;
  });

  const createImageBitmapMock = vi
    .fn<(blob: Blob) => Promise<FakeBitmap>>()
    .mockImplementation((blob) => {
      const bmp = bitmapByBlob.get(blob);
      if (!bmp) return Promise.reject(new Error('Unknown mock DEM blob'));
      return Promise.resolve(bmp);
    });

  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('createImageBitmap', createImageBitmapMock);

  const canvasCleanups: Array<{ width: number; height: number }> = [];
  if (opts.useOffscreenCanvas !== false) {
    class FakeOffscreenCanvas {
      width: number;
      height: number;
      private lastBmp: FakeBitmap | null = null;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          clearRect: () => {},
          drawImage: (bmp: FakeBitmap) => {
            this.lastBmp = bmp;
          },
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            width: w,
            height: h,
            data: this.lastBmp?.rgba ?? new Uint8ClampedArray(w * h * 4),
          }),
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
  } else {
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('document', {
      createElement: () => {
        let lastBmp: FakeBitmap | null = null;
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: (bmp: FakeBitmap) => {
              lastBmp = bmp;
            },
            getImageData: (_x: number, _y: number, w: number, h: number) => ({
              width: w,
              height: h,
              data: lastBmp?.rgba ?? new Uint8ClampedArray(w * h * 4),
            }),
          }),
        };
        canvasCleanups.push(canvas);
        return canvas;
      },
    });
  }

  return { fetchMock, createImageBitmapMock, closeSpy, canvasCleanups };
}

async function loadFreshTerrainProfile() {
  vi.resetModules();
  return import('../src/nexrad/terrainProfile');
}

describe('NEXRAD Terrarium DEM terrain profile sampler (terrainProfile.ts)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('decodes Terrarium RGB pixels, clamps sub-sea-level to 0 km, computes maxTerrainKm & blockedCols, and closes bitmaps', async () => {
    const { fetchTerrainProfileAlongCoords } = await loadFreshTerrainProfile();

    // Pick 4 points in different z=9 tiles so each column maps to a distinct, exact elevation
    const elevByTileX = new Map<number, number>();
    const pts: MeasurePoint[] = [
      { lat: 36.5, lon: -116.8 }, // Death Valley: -120 m -> clamped to 0 km
      { lat: 36.5, lon: -114.0 }, // Foothill: 1250.25 m
      { lat: 36.5, lon: -111.0 }, // Ridge touching beam: 2000.0 m
      { lat: 36.5, lon: -108.0 }, // Mountain peak: 3400.5 m
    ];
    const expectedElevM = [-120, 1250.25, 2000, 3400.5];
    for (let i = 0; i < pts.length; i++) {
      const tx = Math.floor(((pts[i].lon + 180) / 360) * 512);
      elevByTileX.set(tx, expectedElevM[i]);
    }

    const { fetchMock, closeSpy } = installDemBrowserMocks({
      tileProvider: (_z, x) => ({
        rgba: makeSolidTerrariumRgba(512, 512, elevByTileX.get(x) ?? 0),
      }),
    });

    // Beam heights:
    // col 0: beam 0.5 km vs elev 0.0 km -> not blocked
    // col 1: beam 2.0 km vs elev 1.25 km -> not blocked
    // col 2: beam 2.04 km vs elev 2.00 km (within 0.05 km touch tolerance!) -> BLOCKED
    // col 3: beam 2.80 km vs elev 3.40 km -> BLOCKED
    const lowestBeamKm = new Float32Array([0.5, 2.0, 2.04, 2.8]);
    const res = await fetchTerrainProfileAlongCoords(pts, lowestBeamKm);

    expect(res).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(closeSpy).toHaveBeenCalledTimes(4);
    expect(res!.elevationsKm[0]).toBe(0);
    expect(res!.elevationsKm[1]).toBeCloseTo(1.25025, 4);
    expect(res!.elevationsKm[2]).toBeCloseTo(2.0, 4);
    expect(res!.elevationsKm[3]).toBeCloseTo(3.4005, 4);
    expect(res!.maxTerrainKm).toBeCloseTo(3.4005, 4);
    expect(res!.blockedCols).toBe(2);
  });

  it('deduplicates concurrent in-flight tile requests and serves subsequent calls from cache', async () => {
    const { fetchTerrainProfileAlongCoords } = await loadFreshTerrainProfile();
    const { fetchMock } = installDemBrowserMocks({
      tileProvider: () => ({
        rgba: makeSolidTerrariumRgba(512, 512, 1500),
        delayMs: 10,
      }),
    });

    const pts: MeasurePoint[] = [
      { lat: 40.0, lon: -105.2 },
      { lat: 40.01, lon: -105.19 },
    ];

    // Two concurrent calls on the same tile -> only 1 network fetch!
    const [r1, r2] = await Promise.all([
      fetchTerrainProfileAlongCoords(pts),
      fetchTerrainProfileAlongCoords(pts),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1?.maxTerrainKm).toBeCloseTo(1.5, 3);
    expect(r2?.maxTerrainKm).toBeCloseTo(1.5, 3);

    // Subsequent sequential call hits demTileCache -> still 1 network fetch!
    const r3 = await fetchTerrainProfileAlongCoords(pts);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r3?.maxTerrainKm).toBeCloseTo(1.5, 3);
  });

  it('evicts the least-recently-used DEM tile once cache exceeds 24 entries', async () => {
    const { fetchTerrainProfileAlongCoords } = await loadFreshTerrainProfile();
    const { fetchMock } = installDemBrowserMocks({
      tileProvider: (_z, x) => ({
        rgba: makeSolidTerrariumRgba(512, 512, x * 10),
      }),
    });

    // 25 distinct z=9 tiles spaced 1° apart (1° > 360/512 = 0.703° per tile)
    const distinctPoints: MeasurePoint[] = Array.from({ length: 25 }, (_, i) => ({
      lat: 35.0,
      lon: -120 + i * 1.0,
    }));

    // Fill cache sequentially to capacity (24 tiles: indices 0..23) in deterministic insertion order
    await distinctPoints
      .slice(0, 24)
      .reduce<Promise<unknown>>(
        (chain, pt) => chain.then(() => fetchTerrainProfileAlongCoords([pt])),
        Promise.resolve(null),
      );
    expect(fetchMock).toHaveBeenCalledTimes(24);

    // Promote index 0 to MRU (no fetch)
    await fetchTerrainProfileAlongCoords([distinctPoints[0]]);
    expect(fetchMock).toHaveBeenCalledTimes(24);

    // Load 25th tile -> evicts index 1 (now LRU), preserving index 0!
    await fetchTerrainProfileAlongCoords([distinctPoints[24]]);
    expect(fetchMock).toHaveBeenCalledTimes(25);

    // Index 0 is still cached (no new fetch)
    await fetchTerrainProfileAlongCoords([distinctPoints[0]]);
    expect(fetchMock).toHaveBeenCalledTimes(25);

    // Index 1 was evicted (triggers a new fetch)
    await fetchTerrainProfileAlongCoords([distinctPoints[1]]);
    expect(fetchMock).toHaveBeenCalledTimes(26);
  });

  it('returns partial terrain profile when some DEM tiles succeed and others fail', async () => {
    const { fetchTerrainProfileAlongCoords } = await loadFreshTerrainProfile();
    const ptGood: MeasurePoint = { lat: 39.5, lon: -106.0 };
    const ptBad: MeasurePoint = { lat: 39.5, lon: -102.0 };
    const goodTx = Math.floor(((ptGood.lon + 180) / 360) * 512);

    installDemBrowserMocks({
      tileProvider: (_z, x) =>
        x === goodTx ? { rgba: makeSolidTerrariumRgba(512, 512, 2750) } : { status: 404 },
    });

    const lowestBeamKm = new Float32Array([2.5, 0.01]);
    const res = await fetchTerrainProfileAlongCoords([ptGood, ptBad], lowestBeamKm);
    expect(res).not.toBeNull();
    expect(res!.elevationsKm[0]).toBeCloseTo(2.75, 3);
    expect(res!.elevationsKm[1]).toBe(0);
    expect(res!.maxTerrainKm).toBeCloseTo(2.75, 3);
    // Missing tile column is skipped and must NOT falsely count as blocked
    expect(res!.blockedCols).toBe(1);
  });

  it('returns null on total fetch/decode failures without caching the failure', async () => {
    const { fetchTerrainProfileAlongCoords } = await loadFreshTerrainProfile();
    let shouldFail = true;

    const { fetchMock } = installDemBrowserMocks({
      tileProvider: () =>
        shouldFail
          ? { error: new Error('Network down') }
          : { rgba: makeSolidTerrariumRgba(512, 512, 900) },
    });

    const pt: MeasurePoint = { lat: 38.0, lon: -107.0 };
    expect(await fetchTerrainProfileAlongCoords([pt])).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Recovery succeeds because failed tile was NOT cached
    shouldFail = false;
    const recovered = await fetchTerrainProfileAlongCoords([pt]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(recovered?.maxTerrainKm).toBeCloseTo(0.9, 3);

    // 0x0 ImageBitmap returns null cleanly
    const { fetchTerrainProfileAlongCoords: fetchFresh } = await loadFreshTerrainProfile();
    installDemBrowserMocks({
      tileProvider: () => ({ width: 0, height: 0, rgba: new Uint8ClampedArray(0) }),
    });
    expect(await fetchFresh([pt])).toBeNull();
  });

  it('falls back to HTMLCanvasElement when OffscreenCanvas is unavailable, rescales 256px tiles, and releases canvas', async () => {
    const { fetchTerrainProfileAlongCoords } = await loadFreshTerrainProfile();
    const { canvasCleanups } = installDemBrowserMocks({
      useOffscreenCanvas: false,
      tileProvider: () => ({
        width: 256,
        height: 256,
        rgba: makeSolidTerrariumRgba(256, 256, 1840),
      }),
    });

    const res = await fetchTerrainProfileAlongCoords([{ lat: 46.85, lon: -121.76 }]);
    expect(res).not.toBeNull();
    expect(res!.elevationsKm[0]).toBeCloseTo(1.84, 3);
    // Verifies canvas.width = 0; canvas.height = 0 cleanup in finally block
    expect(canvasCleanups).toHaveLength(1);
    expect(canvasCleanups[0].width).toBe(0);
    expect(canvasCleanups[0].height).toBe(0);
  });

  it('handles empty/invalid coordinates, extreme lat/lon wrapping, and AbortSignal cancellation', async () => {
    const { fetchTerrainProfileAlongCoords } = await loadFreshTerrainProfile();
    const { fetchMock } = installDemBrowserMocks({
      tileProvider: () => ({
        rgba: makeSolidTerrariumRgba(512, 512, 620),
        delayMs: 15,
      }),
    });

    // Empty and all-invalid coords return null with zero fetches
    expect(await fetchTerrainProfileAlongCoords([])).toBeNull();
    expect(
      await fetchTerrainProfileAlongCoords([
        { lat: Number.NaN, lon: -100 },
        { lat: 35, lon: Number.POSITIVE_INFINITY },
      ]),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Mixed invalid + wrapped/extreme coords clamp lat to ±85° and wrap lon mod 360 cleanly
    const mixed = await fetchTerrainProfileAlongCoords(
      [
        { lat: Number.NaN, lon: -100 },
        { lat: 95, lon: 185 }, // clamped lat=85, wrapped lon
        { lat: -95, lon: -185 },
      ],
      new Float32Array([0.1, Number.NaN, 0.5]),
    );
    expect(mixed).not.toBeNull();
    expect(mixed!.elevationsKm[0]).toBe(0);
    expect(mixed!.elevationsKm[1]).toBeCloseTo(0.62, 3);
    expect(mixed!.elevationsKm[2]).toBeCloseTo(0.62, 3);
    // Col 1 has NaN lowestBeamKm (not counted), col 2 has 0.62 >= 0.5 - 0.05 (counted)
    expect(mixed!.blockedCols).toBe(1);

    // AbortSignal cancelled before completion returns null
    const controller = new AbortController();
    const pending = fetchTerrainProfileAlongCoords(
      [{ lat: 45, lon: -110 }],
      undefined,
      controller.signal,
    );
    controller.abort();
    expect(await pending).toBeNull();

    // 12s internal DEM timeout aborts slow tile fetch and resolves to null cleanly
    vi.useFakeTimers();
    const { fetchTerrainProfileAlongCoords: fetchTimeout } = await loadFreshTerrainProfile();
    const slowDemFetch = vi.fn<FetchFn>().mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'));
          });
        }),
    );
    vi.stubGlobal('fetch', slowDemFetch);
    const timedOut = fetchTimeout([{ lat: 42, lon: -108 }]);
    await vi.advanceTimersByTimeAsync(12_001);
    expect(await timedOut).toBeNull();
    vi.useRealTimers();
  });

  it('wraps circular azimuth lookup past az[n-1] to az[0] across 0°/360°', () => {
    const az = new Float32Array([0.2, 90, 180, 358.2]);
    // 359.9° is 0.3° from 0.2° (index 0) and 1.7° from 358.2° (index 3)
    expect(findNearestRadialIndex(az, 359.9)).toBe(0);
    // 358.5° is 0.3° from 358.2° (index 3) and 1.7° from 0.2° (index 0)
    expect(findNearestRadialIndex(az, 358.5)).toBe(3);

    const slice = makeUniformSlice({
      moment: 'REF',
      radialCount: 4,
      gateCount: 5,
      fillValue: (r) => (r === 0 ? 55 : 10),
    });
    const tilt: Level2Tilt = {
      elevationDeg: 0.5,
      azimuths: az,
      moments: { REF: slice },
      radialCount: 4,
    };
    const ptNorth = moveFromPoint(KTLX.lat, KTLX.lon, 359.9, 4500);
    const sample = samplePolarTilt(
      KTLX.lat,
      KTLX.lon,
      KTLX.elevationM,
      tilt,
      slice,
      ptNorth.lat,
      ptNorth.lon,
    );
    expect(sample?.value).toBeCloseTo(55, 0);
  });
});
