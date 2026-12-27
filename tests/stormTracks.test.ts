import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchNexradStormTracks } from '../src/providers/stormTracks';

function pushU16(out: number[], v: number): void {
  out.push((v >>> 8) & 0xff, v & 0xff);
}

function pushI16(out: number[], v: number): void {
  const u = v < 0 ? 0x10000 + v : v;
  pushU16(out, u & 0xffff);
}

function pushU32(out: number[], v: number): void {
  out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

function pushAscii(out: number[], text: string): void {
  for (let i = 0; i < text.length; i++) {
    out.push(text.charCodeAt(i) & 0xff);
  }
}

function buildPacket(code: number, payload: number[]): number[] {
  const pkt: number[] = [];
  pushU16(pkt, code);
  pushU16(pkt, payload.length);
  pkt.push(...payload);
  return pkt;
}

function buildLinkedVectorSubpacket(ptsKm: Array<[number, number]>): number[] {
  const payload: number[] = [];
  for (const [x, y] of ptsKm) {
    pushI16(payload, Math.round(x * 4));
    pushI16(payload, Math.round(y * 4));
  }
  return buildPacket(6, payload);
}

function buildSymbolSubpacket(xKm: number, yKm: number, ch: string): number[] {
  const payload: number[] = [];
  pushI16(payload, Math.round(xKm * 4));
  pushI16(payload, Math.round(yKm * 4));
  pushAscii(payload, ch.padEnd(2, ' ').slice(0, 2));
  return buildPacket(2, payload);
}

function buildFusionTestNstBuffer(): ArrayBuffer {
  const bytes: number[] = [];
  pushAscii(bytes, 'SDUS34 KLZK 270226\r\r\nNSTLZK\r\r\n');
  const msgStart = bytes.length;
  for (let i = 0; i < 120; i++) bytes.push(0);

  const layerPkts: number[] = [];
  // Cell A1: 2 past positions + 4 forecast stops (+15..+60m)
  const a1Id: number[] = [];
  pushI16(a1Id, Math.round(10 * 4));
  pushI16(a1Id, Math.round(40 * 4));
  pushAscii(a1Id, 'A1');
  layerPkts.push(...buildPacket(15, a1Id));
  layerPkts.push(
    ...buildPacket(23, [
      ...buildSymbolSubpacket(6, 36, '!'),
      ...buildSymbolSubpacket(2, 31, '!'),
      ...buildLinkedVectorSubpacket([
        [10, 40],
        [6, 36],
        [2, 31],
      ]),
    ]),
  );
  layerPkts.push(
    ...buildPacket(24, [
      ...buildSymbolSubpacket(16, 46, '#'),
      ...buildSymbolSubpacket(22, 52, '#'),
      ...buildSymbolSubpacket(28, 58, '#'),
      ...buildSymbolSubpacket(34, 64, '#'),
      ...buildLinkedVectorSubpacket([
        [10, 40],
        [16, 46],
        [22, 52],
        [28, 58],
        [34, 64],
      ]),
    ]),
  );

  // Cell B2: NEW cell (no past, no forecast)
  const b2Id: number[] = [];
  pushI16(b2Id, Math.round(-20 * 4));
  pushI16(b2Id, Math.round(-30 * 4));
  pushAscii(b2Id, 'B2');
  layerPkts.push(...buildPacket(15, b2Id));

  const symBlockStart = bytes.length;
  pushI16(bytes, -1);
  pushU16(bytes, 1);
  const symLenPos = bytes.length;
  pushU32(bytes, 0);
  pushU16(bytes, 1);
  pushI16(bytes, -1);
  pushU32(bytes, layerPkts.length);
  bytes.push(...layerPkts);

  const symLen = bytes.length - symBlockStart;
  const view = new DataView(new Uint8Array(bytes).buffer);
  view.setUint32(symLenPos, symLen, false);
  for (let i = 0; i < 4; i++) bytes[symLenPos + i] = view.getUint8(symLenPos + i);

  const tabBlockStart = bytes.length;
  const tabLines = [
    'P  A1      15/ 22   225/ 35      19/ 29    24/ 37    29/ 45    34/ 53    1.2/ 1.8',
    'P  B2     210/ 18     NEW       NO DATA   NO DATA   NO DATA   NO DATA    0.0/ 0.0',
  ].join('\n');
  pushAscii(bytes, tabLines);

  const out = new Uint8Array(bytes);
  const dv = new DataView(out.buffer);
  dv.setInt16(msgStart + 0, 58, false);
  dv.setInt32(msgStart + 20, 34_836, false); // KLZK lat * 1000
  dv.setInt32(msgStart + 24, -92_262, false); // KLZK lon * 1000
  dv.setUint32(msgStart + 108, (symBlockStart - msgStart) / 2, false);
  dv.setUint32(msgStart + 116, (tabBlockStart - msgStart) / 2, false);
  return out.buffer;
}

describe('stormTracks IEM + Level III NST fusion & fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fuses live NST curved past trails, 60m SCIT stops, NEW-cell suppression, and severity dedupe', async () => {
    const nstBuf = buildFusionTestNstBuffer();
    const iemPayload = {
      type: 'FeatureCollection',
      features: [
        // Severe TVS cell A1 (KLZK) — should fuse 2 past points + 4 SCIT forecast stops (+15..+60m)
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-92.15, 35.19] },
          properties: {
            nexrad: 'LZK',
            storm_id: 'A1',
            tvs: 'TVS',
            meso: 7,
            posh: 80,
            poh: 90,
            max_size: 1.75,
            vil: 55,
            max_dbz: 68,
            max_dbz_height: 15,
            top: 48,
            drct: 225,
            sknt: 35,
            valid: '2026-12-27T02:26:00Z',
          },
        },
        // Overlapping weaker detection within ~0.16° grid cell -> deduplicated in favor of TVS
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-92.16, 35.18] },
          properties: {
            nexrad: 'LZK',
            storm_id: 'Z9',
            tvs: 'NONE',
            meso: 'NONE',
            max_dbz: 50,
            vil: 20,
            drct: 220,
            sknt: 30,
            valid: '2026-12-27T02:26:00Z',
          },
        },
        // Newly detected cell B2 (NST says NEW -> 0 forecast waypoints)
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-92.48, 34.56] },
          properties: {
            nexrad: 'LZK',
            storm_id: 'B2',
            tvs: 'NONE',
            meso: 'NONE',
            max_dbz: 54,
            vil: 26,
            drct: 210,
            sknt: 28,
            valid: '2026-12-27T02:26:00Z',
          },
        },
        // Benign sub-42 dBZ shower -> filtered out completely
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-91.0, 34.0] },
          properties: {
            nexrad: 'LZK',
            storm_id: 'W1',
            tvs: 'NONE',
            meso: 'NONE',
            max_dbz: 35,
            vil: 5,
            drct: 200,
            sknt: 15,
            valid: '2026-12-27T02:26:00Z',
          },
        },
      ],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('nexrad_attr.geojson')) {
          return new Response(JSON.stringify(iemPayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('unidata-nexrad-level3.s3.amazonaws.com/LZK_NST_2026_12_27_02_26')) {
          return new Response(nstBuf.slice(0), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const bundle = await fetchNexradStormTracks(undefined, [-92.2, 34.9]);
    expect(bundle.cells).toHaveLength(2);
    expect(bundle.tvsCount).toBe(1);
    expect(bundle.mesoCount).toBe(0);

    const a1 = bundle.cells.find((c) => c.stormId === 'A1');
    expect(a1?.trackSource).toBe('nst');
    expect(a1?.isNewCell).toBe(false);
    expect(a1?.pastPointsCount).toBe(2);
    expect(a1?.forecastHorizonMin).toBe(60);
    expect(a1?.fcstErrNm).toBeCloseTo(1.2, 2);
    expect(a1?.meanErrNm).toBeCloseTo(1.8, 2);

    const b2 = bundle.cells.find((c) => c.stormId === 'B2');
    expect(b2?.trackSource).toBe('nst');
    expect(b2?.isNewCell).toBe(true);
    expect(b2?.forecastHorizonMin).toBe(0);

    // Past + forecast lines and waypoints exist for A1, none for NEW cell B2
    const pastTracks = bundle.tracksGeoJson.features.filter((f) => f.properties?.kind === 'past');
    const fcstTracks = bundle.tracksGeoJson.features.filter(
      (f) => f.properties?.kind === 'forecast',
    );
    expect(pastTracks).toHaveLength(1);
    expect(fcstTracks).toHaveLength(1);

    const a1Waypoints = bundle.waypointsGeoJson.features.filter((f) => f.properties?.id === a1?.id);
    expect(a1Waypoints.filter((f) => f.properties?.kind === 'past')).toHaveLength(2);
    expect(a1Waypoints.filter((f) => f.properties?.kind === 'forecast')).toHaveLength(4);
    expect(a1Waypoints.some((f) => f.properties?.label === '+60m')).toBe(true);

    const b2Waypoints = bundle.waypointsGeoJson.features.filter((f) => f.properties?.id === b2?.id);
    expect(b2Waypoints).toHaveLength(0);
  });

  it('falls back cleanly to pure vector +15..+60m projections when NST S3 returns 404', async () => {
    const iemPayload = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-97.5, 35.4] },
          properties: {
            nexrad: 'TLX',
            storm_id: 'C3',
            tvs: 'NONE',
            meso: 5,
            max_dbz: 62,
            vil: 40,
            drct: 240,
            sknt: 40,
            valid: '2026-12-27T02:20:00Z',
          },
        },
      ],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('nexrad_attr.geojson')) {
          return new Response(JSON.stringify(iemPayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('missing', { status: 404 });
      }),
    );

    const bundle = await fetchNexradStormTracks();
    expect(bundle.cells).toHaveLength(1);
    const c3 = bundle.cells[0];
    expect(c3.trackSource).toBe('vector');
    expect(c3.forecastHorizonMin).toBe(60);

    const fcstDots = bundle.waypointsGeoJson.features.filter(
      (f) => f.properties?.kind === 'forecast',
    );
    expect(fcstDots.map((f) => f.properties?.label)).toEqual(['+15m', '+30m', '+45m', '+60m']);
    expect(bundle.conesGeoJson.features).toHaveLength(1);
  });
});
