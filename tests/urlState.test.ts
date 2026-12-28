import { describe, expect, it } from 'vitest';
import { parseUrlHash, serializeUrlHash, type ShareableAppState } from '../src/utils/urlState';

function makeDefaultState(overrides: Partial<ShareableAppState> = {}): ShareableAppState {
  return {
    camera: { center: [-73.17, 40.26], zoom: 6.5, bearing: 0, pitch: 0 },
    basemap: 'vector',
    view3D: false,
    terrainExaggeration: 1.35,
    buildings3D: true,
    stormRelief3D: true,
    estimatedRelief3D: false,
    proMode: false,
    windEnabled: false,
    windAltitude: '10m',
    isobarsEnabled: false,
    wavesEnabled: false,
    tempEnabled: false,
    futureEnabled: false,
    overlays: {
      satellite: 'off',
      nwsAlerts: true,
      spcOutlook: false,
      stormReports: false,
      stormTracks: false,
      lightning: false,
      radarDomes: true,
      rangeRings: true,
    },
    compositeMode: 'unified',
    winterPrecip: true,
    palette: 'atmospheric',
    minDbz: 0,
    stormBloom: false,
    liquidFlow: true,
    selectedStationId: null,
    selectedStationType: null,
    selectedMoment: 'REF',
    selectedElevationDeg: 0.5,
    splitView: false,
    secondaryMoment: 'VEL',
    volumetric3D: false,
    volCutoffDbz: 20,
    volExaggeration: 2.2,
    volDensity: 1.0,
    tdwrProduct: 'bref1',
    selectedPin: null,
    ...overrides,
  };
}

describe('URL hash state parsing and serialization', () => {
  it('omits defaults cleanly and roundtrips non-default Nerd + Waves + 3D state', () => {
    const state = makeDefaultState({
      camera: { center: [-97.278, 35.333], zoom: 7.2, bearing: -25, pitch: 52 },
      view3D: true,
      proMode: true,
      wavesEnabled: true,
      tempEnabled: true,
      isobarsEnabled: true,
      windEnabled: true,
      windAltitude: 'stacked',
      selectedStationId: 'KTLX',
      selectedStationType: 'WSR-88D',
      selectedMoment: 'SRV',
      splitView: true,
      secondaryMoment: 'REF',
      volumetric3D: true,
      selectedPin: { lat: 35.333, lon: -97.278 },
    });

    const hash = serializeUrlHash(state);
    expect(hash).toContain('nerd=1');
    expect(hash).not.toContain('pro=1');
    expect(hash).toContain('waves=1');
    expect(hash).toContain('temp=1');
    expect(hash).toContain('dome=KTLX');

    const parsed = parseUrlHash(hash);
    expect(parsed.hasAnyParam).toBe(true);
    expect(parsed.proMode).toBe(true);
    expect(parsed.wavesEnabled).toBe(true);
    expect(parsed.tempEnabled).toBe(true);
    expect(parsed.isobarsEnabled).toBe(true);
    expect(parsed.windEnabled).toBe(true);
    expect(parsed.windAltitude).toBe('stacked');
    expect(parsed.view3D).toBe(true);
    expect(parsed.domeId).toBe('KTLX');
    expect(parsed.moment).toBe('SRV');
    expect(parsed.splitView).toBe(true);
    expect(parsed.secondaryMoment).toBe('REF');
    expect(parsed.volumetric3D).toBe(true);
    expect(parsed.pin).toEqual({ lat: 35.333, lon: -97.278 });
  });

  it('preserves backwards compatibility with legacy &pro=1 links', () => {
    const parsed = parseUrlHash('#map=6.00/41.88/-87.63&pro=1&iso=1');
    expect(parsed.proMode).toBe(true);
    expect(parsed.isobarsEnabled).toBe(true);
    expect(parsed.map?.center).toEqual([-87.63, 41.88]);
  });

  it('roundtrips Dew Point map overlay via &temp=dew and SNOTEL via &snotel=1', () => {
    const state = makeDefaultState({
      tempEnabled: true,
      tempField: 'dewpoint',
      snotelEnabled: true,
    });
    const hash = serializeUrlHash(state);
    expect(hash).toContain('temp=dew');
    expect(hash).toContain('snotel=1');

    const parsed = parseUrlHash(hash);
    expect(parsed.tempEnabled).toBe(true);
    expect(parsed.tempField).toBe('dewpoint');
    expect(parsed.snotelEnabled).toBe(true);

    const aliasParsed = parseUrlHash('#map=6.00/29.95/-90.07&temp=dewpoint');
    expect(aliasParsed.tempEnabled).toBe(true);
    expect(aliasParsed.tempField).toBe('dewpoint');
  });

  it('clamps out-of-range coordinates, zoom, pitch, and ignores malformed params', () => {
    const parsed = parseUrlHash('#map=99/120/-999&p=180&dbz=999&base=notreal&wind=stacked');
    expect(parsed.map?.zoom).toBe(14);
    expect(parsed.map?.center).toEqual([-180, 85]);
    expect(parsed.map?.pitch).toBe(75);
    expect(parsed.view3D).toBe(true);
    expect(parsed.minDbz).toBe(50);
    expect(parsed.basemap).toBeUndefined();
    expect(parsed.windAltitude).toBe('stacked');
  });

  it('returns empty state safely on empty or oversized hashes', () => {
    expect(parseUrlHash('').hasAnyParam).toBe(false);
    expect(parseUrlHash('#').hasAnyParam).toBe(false);
    expect(parseUrlHash('#' + 'a=1&'.repeat(2000)).hasAnyParam).toBe(false);
  });
});
