import { describe, expect, it } from 'vitest';
import { formatNstKeyTimestamp, parseNstBuffer } from '../src/nexrad/nstParser';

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

function buildSyntheticNstBuffer(): ArrayBuffer {
  const bytes: number[] = [];
  // WMO header
  pushAscii(bytes, 'SDUS34 KLZK 270226\r\r\nNSTLZK\r\r\n');
  const msgStart = bytes.length;

  // Message Header Block (18 bytes) + Product Description Block (102 bytes) = 120 bytes
  for (let i = 0; i < 120; i++) bytes.push(0);

  // Build Symbology Layer 0 packets:
  // 1) Cell N7: curved 3-point past trail + full 4 forecast stops (+15, +30, +45, +60m)
  // 2) Cell D8: 2-point past trail + single +15m forecast stop (high error suppressed 30/45/60m)
  // 3) Cell P8: NEW cell with zero past & zero forecast stops
  const layerPkts: number[] = [];

  // N7
  const n7IdPayload: number[] = [];
  pushI16(n7IdPayload, Math.round(8.75 * 4));
  pushI16(n7IdPayload, Math.round(83.25 * 4));
  pushAscii(n7IdPayload, 'N7');
  layerPkts.push(...buildPacket(15, n7IdPayload));
  layerPkts.push(
    ...buildPacket(23, [
      ...buildSymbolSubpacket(5.75, 81.0, '!'),
      ...buildSymbolSubpacket(2.0, 77.5, '!'),
      ...buildLinkedVectorSubpacket([
        [8.75, 83.25],
        [5.75, 81.0],
        [2.0, 77.5],
      ]),
    ]),
  );
  layerPkts.push(
    ...buildPacket(24, [
      ...buildSymbolSubpacket(15.5, 89.5, '#'),
      ...buildSymbolSubpacket(22.25, 95.75, '#'),
      ...buildSymbolSubpacket(28.75, 102.0, '#'),
      ...buildSymbolSubpacket(35.5, 108.25, '#'),
      ...buildLinkedVectorSubpacket([
        [8.75, 83.25],
        [15.5, 89.5],
        [22.25, 95.75],
        [28.75, 102.0],
        [35.5, 108.25],
      ]),
    ]),
  );

  // D8 (15-min forecast only)
  const d8IdPayload: number[] = [];
  pushI16(d8IdPayload, Math.round(-8.75 * 4));
  pushI16(d8IdPayload, Math.round(-78.25 * 4));
  pushAscii(d8IdPayload, 'D8');
  layerPkts.push(...buildPacket(15, d8IdPayload));
  layerPkts.push(
    ...buildPacket(23, [
      ...buildSymbolSubpacket(-12.0, -79.75, '!'),
      ...buildLinkedVectorSubpacket([
        [-8.75, -78.25],
        [-12.0, -79.75],
      ]),
    ]),
  );
  layerPkts.push(
    ...buildPacket(24, [
      ...buildSymbolSubpacket(8.5, -78.5, '#'),
      ...buildLinkedVectorSubpacket([
        [-8.75, -78.25],
        [8.5, -78.5],
      ]),
    ]),
  );

  // P8 (NEW cell)
  const p8IdPayload: number[] = [];
  pushI16(p8IdPayload, Math.round(-14.75 * 4));
  pushI16(p8IdPayload, Math.round(-104.25 * 4));
  pushAscii(p8IdPayload, 'P8');
  layerPkts.push(...buildPacket(15, p8IdPayload));

  const symStart = bytes.length;
  const symBlockLen = 10 + 6 + layerPkts.length;
  pushI16(bytes, -1); // block divider
  pushU16(bytes, 1); // symbology block ID
  pushU32(bytes, symBlockLen);
  pushU16(bytes, 1); // 1 layer
  pushI16(bytes, -1); // layer divider
  pushU32(bytes, layerPkts.length);
  bytes.push(...layerPkts);

  // Pad to even halfword boundary before tabular block
  if ((bytes.length - msgStart) % 2 !== 0) bytes.push(0);
  const tabStart = bytes.length;
  const tabLines = [
    'P  N7       6/ 45   227/ 20      10/ 49    13/ 53    16/ 57    18/ 62    0.7/ 1.0',
    'P  D8     186/ 43   271/ 37     174/ 43   NO DATA   NO DATA   NO DATA    2.7/ 2.8',
    'P  P8     188/ 57     NEW       NO DATA   NO DATA   NO DATA   NO DATA    0.0/ 0.0',
  ].join('\n');
  pushAscii(bytes, tabLines);

  // Patch message header & PDB fields
  const arr = new Uint8Array(bytes);
  const view = new DataView(arr.buffer);
  view.setUint16(msgStart, 58, false); // Product 58 (NST)
  view.setInt32(msgStart + 20, Math.round(34.836 * 1000), false);
  view.setInt32(msgStart + 24, Math.round(-92.262 * 1000), false);
  view.setUint32(msgStart + 108, (symStart - msgStart) / 2, false);
  view.setUint32(msgStart + 116, (tabStart - msgStart) / 2, false);
  return arr.buffer;
}

describe('NEXRAD Level III Product 58 (NST) binary & tabular parser', () => {
  it('formats IEM valid ISO timestamps into Unidata S3 NST key suffixes', () => {
    expect(formatNstKeyTimestamp('2026-12-27T02:26:39Z')).toBe('2026_12_27_02_26_39');
    expect(formatNstKeyTimestamp('invalid')).toBeNull();
  });

  it('decodes curved past tracks, variable 0-60m forecast horizons, NEW cells, and SCIT errors', () => {
    const parsed = parseNstBuffer(buildSyntheticNstBuffer());
    expect(parsed).not.toBeNull();
    expect(parsed!.radarLat).toBeCloseTo(34.836, 3);
    expect(parsed!.radarLon).toBeCloseTo(-92.262, 3);

    // N7: curved past trail (2 past points -> 3 track vertices oldest->current) + full 60m forecast
    const n7 = parsed!.cellsByStormId.get('N7');
    expect(n7).toBeDefined();
    expect(n7!.isNew).toBe(false);
    expect(n7!.pastPoints).toHaveLength(2);
    expect(n7!.pastTrack).toHaveLength(3);
    expect(n7!.forecastPoints.map((p) => p.minutes)).toEqual([15, 30, 45, 60]);
    expect(n7!.fcstErrNm).toBeCloseTo(0.7, 2);
    expect(n7!.meanErrNm).toBeCloseTo(1.0, 2);
    // Moving NE -> forecast latitude increases monotonically
    expect(n7!.forecastPoints[3].coord[1]).toBeGreaterThan(n7!.currentCoord[1]);
    expect(n7!.forecastPoints[3].coord[0]).toBeGreaterThan(n7!.currentCoord[0]);

    // D8: error-suppressed to +15m only
    const d8 = parsed!.cellsByStormId.get('D8');
    expect(d8).toBeDefined();
    expect(d8!.isNew).toBe(false);
    expect(d8!.pastPoints).toHaveLength(1);
    expect(d8!.forecastPoints.map((p) => p.minutes)).toEqual([15]);
    expect(d8!.fcstErrNm).toBeCloseTo(2.7, 2);
    expect(d8!.meanErrNm).toBeCloseTo(2.8, 2);

    // P8: NEW cell -> zero past points, zero forecast points
    const p8 = parsed!.cellsByStormId.get('P8');
    expect(p8).toBeDefined();
    expect(p8!.isNew).toBe(true);
    expect(p8!.pastPoints).toHaveLength(0);
    expect(p8!.forecastPoints).toHaveLength(0);
    expect(p8!.fcstErrNm).toBeNull();
  });

  it('returns null safely for non-NST or truncated buffers', () => {
    expect(parseNstBuffer(new ArrayBuffer(16))).toBeNull();
    const wrongCode = new Uint8Array(200);
    new DataView(wrongCode.buffer).setUint16(0, 99, false);
    expect(parseNstBuffer(wrongCode.buffer)).toBeNull();
  });
});
