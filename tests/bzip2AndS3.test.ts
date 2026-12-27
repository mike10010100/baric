import { afterEach, describe, expect, it, vi } from 'vitest';
import { decompressBzip2 } from '../src/nexrad/bzip2';
import { listRecentLevel2Scans } from '../src/nexrad/s3Client';

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function decodeBase64(b64: string): Uint8Array {
  const buf = Buffer.from(b64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Canonical bzip2 1.0.8 fixtures generated offline via `/home/linuxbrew/.linuxbrew/bin/bzip2`
 * and verified against libbzip2, embedded as base64 so CI has zero external binary dependencies.
 */
const BZ2_FIXTURES = {
  // b"" compressed with bzip2 -9 (14 bytes, 0 blocks, EOS only)
  empty: 'QlpoORdyRThQkAAAAAA=',
  // b"Z" compressed with bzip2 -1 (nInUse=1, alphaSize=3: RUNA/RUNB/EOB only)
  singleByte: 'QlpoMTFBWSZTWebqPZoAAAACAAAQIAAhGEaC7kinChIc3UezQA==',
  // b"NOAA NEXRAD Level II Archive2 - WSR-88D KTLX/KLOT BZip2 stream!" compressed with bzip2 -9
  ascii:
    'QlpoOTFBWSZTWR3wuvEAABCfgGACkEA2LZzQKmZdACAAVGGAAAQwART1HqemiDT0j1PUABSXi4JIfKUbfqE4tBAImmSjotYUNtcnxihu+ffwiO9sExn3a9iJwXckU4UJAd8LrxA=',
  // RLE1 boundary lengths (3,4,5,258,259,260), 16,384 'G's (outBuf growth), XY*4096 (MTF RUNA/RUNB), trailing ZZZZ
  rle: 'QlpoOTFBWSZTWR+Zll8AAANOAOAAAAQ/gABwAAggAEhJU/SZTepAFKoAaNPb33OZDF1arf3iIm2oqtqKgAMYAC9zVVVWQAM2uMedAfi7kinChID8zLL4',
  // All 256 byte values (0x00..0xFF)*4 + reversed*2 compressed with bzip2 -5 (nInUse=256, alphaSize=258)
  all256:
    'QlpoNTFBWSZTWSH9YgUAAAD/////////////////////////////////////////////0ANeAAAAJMABMAATAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABJgAJgACYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJMABMAATAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABJgAJgACYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABVVUT3/6qqgAJgCYAAACYAACaYAAAACGmmAAAAACYAAAAAAAAACZMmmTAAAAAPUwuFwcJhmAwCYBhqMORh6MQRiKMSRiaMURiqMWRi6MYR/BGMoxpGNoxxGOox5GPoyBGQo/ijIkZGjJEZKjJkZOjKEZSjKkZWjLEZajLkZejMEZijMkZmjNEZqjNkZujOEZyjOkfyRnaM8RnqM+Rn6NARoKNCRoaNERoqNGRo6NIRpKNKRpaNMRpqP5o05H9EaejUEaijUkamjVEaqjVkaujWEayjWka2jXEa6jXka+jYEbCjYkbGjZEbKjZkbOjaEbSjakbWjbEbaj+qP7I/ujbkf4Rt6P8o3BG4o3JG5o3RG6o3ZG7o3hG8o3pG9o3xG+o35G/o4BHAo4JHBo4RHCo4ZHDo4hHEo4pHFo4xHGo45HHo5BHIo5JH+kcmjlEcqjlkcujmEcyjmkc2jnEc6jnkc+joEdCjokdGjpEdKjpkdOjqEdSjqkdWjrEdajrkdejsEdijskdmjtEdqjtkdujuEdyjukd2jvEd6jvkd+jwEeCjwkeGjxEeKjxkeOjyEeSjykeWjzEeajzkeej/aPQR6KP+I9JHpo/6j1Ef+R6qPWR/9Hro9hHso9pHto9xHuo95Hvo+BHwo+JHxo+RHyo+ZHzo+hH0o+pH1o+xH2o+5H3o/BH4o/JH5o/RH6o/ZGCjBRgYTBwMM/cXckU4UJAh/WIF',
  // 2,048 pseudo-random binary radar-like bytes compressed with bzip2 -9 (nGroups=5, nSelectors=38)
  radarBinary:
    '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',
  // 220,000-byte non-RLE1 payload compressed with bzip2 -1 -> 3 distinct BZip2 blocks
  multiBlock220k:
    'QlpoMTFBWSZTWaOF5zgAGTEOAH/wH+5d0MACHahABjAAAAADKUR6b/1VKMRgmmAYwAAAAAUpVGmjeqaBoaMJp8pmJmJmJmJmJmJmJmJmJk1a/j5y2ZtEuclkltkxY1AMrZJLbI4kKjE1rZrWta1ucKCoyNa1rWtaaLYAFsAGclkltkWzAAtgAWwAJZjAAAAAAAAAAAAAAAAAAHX1LZIToQqOFBUdqCo6UFR30FRxoKjbQVHAFI/QUjmRbgUjiRfhF1IVHlQVGwhUbyFRlCKOVBUdSFR3ApHMhUZUFRvBSNEKjuoKjbQvWgqOoKR9EKj+BSOVBUeAKR2IVHagqN1BUf5igrJMprJmw7O6AHcgHAD/4D/cu6GABDjCADGAAAAAGkoD3+qlGgAADGAAAAAClKhNTz9VRoGmJmp5TEzOHHl5c/p06+idcTMTMTMTMTOtBUcE4YmYmYmbnHd3d3eZCo6e1BUZG5vLd3d3o/ZCowbm7u7jGLyosAXlRYAvUqpKqpFgC8qLAF5UWALypZmAAAAAAAAAAAAAAAAAB+klITtQVH6IVHghUfJCo4kKj1IVHf/UFR6VUkfFVJHYi2qkj3Iv6Rd6Co6kKjlQVHnQVGUIo+SFR3oKjgCkdqCoyoKj7ApG0FRwIVHMi/BCo71UketBUfmqkj4IVHkCkeKCo8EKjqQqP+YoKyTKazHrQBJABCsBwA/+A/3LuhYAJ2gDGAAAAAK9qoNH6oAAABNVTRTRo0BpkPTTUxLLGADGM0g51XVIMq00+kkkpJACCUEkgAACMaKXVXY222238oQVV2SD5SDdINUgzSDokHZIOaqH6qhrS4qUdaWVT8pbJB5JBmkHJIMokP5INkgxVQ1SDKSDlVQ80gwkHCl7JBsqh0SDTvVQ1SDhVQ3SDdIOKQZ/4u5IpwoSDPHF+UA=',
  // 1,600-byte non-RLE1 stream ("0123456789ABCDEF" * 100) compressed with bzip2 -1
  randBase1600:
    'QlpoMTFBWSZTWUN4Uk8AADGMAH/gPwAgAHBTAATQKVQAAfEWBFiRZEWZFoRakWxFuRcEXJF0RdkXhF6RfEX4u5IpwoSCG8KSeA==',
} as const;

class BitWriter {
  private readonly out: number[] = [];
  private buf = 0;
  private bits = 0;

  writeAscii(str: string): this {
    for (let i = 0; i < str.length; i++) {
      this.writeBits(str.charCodeAt(i), 8);
    }
    return this;
  }

  writeBits(val: number, count: number): this {
    for (let i = count - 1; i >= 0; i--) {
      this.buf = (this.buf << 1) | ((val >>> i) & 1);
      this.bits++;
      if (this.bits === 8) {
        this.out.push(this.buf & 0xff);
        this.buf = 0;
        this.bits = 0;
      }
    }
    return this;
  }

  toUint8Array(): Uint8Array {
    const result = this.out.slice();
    if (this.bits > 0) {
      result.push((this.buf << (8 - this.bits)) & 0xff);
    }
    return new Uint8Array(result);
  }
}

function buildExpectedRlePayload(): Uint8Array {
  const str =
    'A'.repeat(3) +
    'B'.repeat(4) +
    'C'.repeat(5) +
    'D'.repeat(258) +
    'E'.repeat(259) +
    'F'.repeat(260) +
    'G'.repeat(16384) +
    'XY'.repeat(4096) +
    'Z'.repeat(4);
  return new TextEncoder().encode(str);
}

function buildExpectedAll256Payload(): Uint8Array {
  const out = new Uint8Array(256 * 6);
  let off = 0;
  for (let rep = 0; rep < 4; rep++) {
    for (let b = 0; b < 256; b++) out[off++] = b;
  }
  for (let rep = 0; rep < 2; rep++) {
    for (let b = 255; b >= 0; b--) out[off++] = b;
  }
  return out;
}

function buildExpectedRadarBinary(): Uint8Array {
  let state = 0x12345678 >>> 0;
  const out = new Uint8Array(2048);
  for (let i = 0; i < 2048; i++) {
    if ((i & 63) < 8) {
      const hdr = [0x41, 0x52, 0x32, 0x56, 0x00, 0x1f, 0x42, (i >> 6) & 0xff];
      out[i] = hdr[i & 7];
    } else {
      state = (state ^ ((state << 13) >>> 0)) >>> 0;
      state = (state ^ (state >>> 17)) >>> 0;
      state = (state ^ ((state << 5) >>> 0)) >>> 0;
      out[i] = state & 0xff;
    }
  }
  return out;
}

function buildExpectedMultiBlock220k(): Uint8Array {
  const enc = new TextEncoder();
  const bodyPattern = 'KTLX_VCP215_MSG31_REF_VEL_ZDR_CC_SW_PHI_'.repeat(25);
  const out = new Uint8Array(220_000);
  for (let chunkIdx = 0; chunkIdx < 220; chunkIdx++) {
    const tag = `BLK${String(chunkIdx).padStart(3, '0')}:`;
    const chunkBytes = enc.encode(tag + bodyPattern.slice(0, 1000 - tag.length));
    out.set(chunkBytes, chunkIdx * 1000);
  }
  return out;
}

function flipPayloadBit(stream: Uint8Array, bitIndexAfterHeader: number): Uint8Array {
  const copy = stream.slice();
  const byteIdx = 4 + (bitIndexAfterHeader >> 3);
  const bitInByte = 7 - (bitIndexAfterHeader & 7);
  copy[byteIdx] ^= 1 << bitInByte;
  return copy;
}

function startBlockHeader(
  blockSizeDigit = '1',
  origPtr = 0,
  inUse16 = 0x8000,
  inUseSub = 0x8000,
): BitWriter {
  const w = new BitWriter();
  w.writeAscii(`BZh${blockSizeDigit}`);
  w.writeBits(0x314159, 24);
  w.writeBits(0x265359, 24);
  w.writeBits(0, 16);
  w.writeBits(0, 16);
  w.writeBits(0, 1); // randomized = 0
  w.writeBits(origPtr, 24);
  w.writeBits(inUse16, 16);
  if (inUse16 !== 0) {
    w.writeBits(inUseSub, 16);
  }
  return w;
}

describe('NEXRAD pure-JS BZip2 decompressor (bzip2.ts)', () => {
  it('decompresses an empty bzip2 stream to zero bytes', () => {
    const out = decompressBzip2(decodeBase64(BZ2_FIXTURES.empty));
    expect(out).toBeInstanceOf(Uint8Array);
    expect(out.byteLength).toBe(0);
  });

  it('decompresses a single-byte stream (minimal nInUse=1, alphaSize=3)', () => {
    const out = decompressBzip2(decodeBase64(BZ2_FIXTURES.singleByte));
    expect(new TextDecoder().decode(out)).toBe('Z');
  });

  it('decompresses small ASCII text accurately', () => {
    const out = decompressBzip2(decodeBase64(BZ2_FIXTURES.ascii));
    expect(new TextDecoder().decode(out)).toBe(
      'NOAA NEXRAD Level II Archive2 - WSR-88D KTLX/KLOT BZip2 stream!',
    );
  });

  it('decompresses highly repetitive RLE1 boundaries, dynamic outBuf growth, and MTF RUNA/RUNB runs', () => {
    const expected = buildExpectedRlePayload();
    const out = decompressBzip2(decodeBase64(BZ2_FIXTURES.rle));
    expect(out.byteLength).toBe(expected.byteLength);
    expect(out).toEqual(expected);
  });

  it('decompresses a block containing all 256 byte values (nInUse=256, block size -5)', () => {
    const expected = buildExpectedAll256Payload();
    const out = decompressBzip2(decodeBase64(BZ2_FIXTURES.all256));
    expect(out.byteLength).toBe(1536);
    expect(out).toEqual(expected);
  });

  it('decompresses pseudo-random binary radar-like bytes across 5 Huffman groups & 38 selectors', () => {
    const expected = buildExpectedRadarBinary();
    const out = decompressBzip2(decodeBase64(BZ2_FIXTURES.radarBinary));
    expect(out.byteLength).toBe(2048);
    expect(out).toEqual(expected);
  });

  it('decompresses a 220 KB multi-block payload (3 BZip2 blocks at -1 block size) accurately', () => {
    const expected = buildExpectedMultiBlock220k();
    const out = decompressBzip2(decodeBase64(BZ2_FIXTURES.multiBlock220k));
    expect(out.byteLength).toBe(220_000);
    expect(new TextDecoder().decode(out.subarray(0, 7))).toBe('BLK000:');
    expect(new TextDecoder().decode(out.subarray(100_000, 100_007))).toBe('BLK100:');
    expect(new TextDecoder().decode(out.subarray(219_000, 219_007))).toBe('BLK219:');
    expect(out).toEqual(expected);
  });

  it('applies BZip2 RNUMS de-randomization when a block has the randomized flag set', () => {
    const baseBz2 = decodeBase64(BZ2_FIXTURES.randBase1600);
    const expected = new TextEncoder().encode('0123456789ABCDEF'.repeat(100));
    expect(decompressBzip2(baseBz2)).toEqual(expected);

    // Payload bit 80 is the 1-bit randomized flag right after 48-bit block magic + 32-bit CRC
    const randomizedBz2 = flipPayloadBit(baseBz2, 80);
    const out = decompressBzip2(randomizedBz2);
    expect(out.byteLength).toBe(1600);

    // RNUMS = [619, 720, 127, 481, ...] -> flips at 617, 1337, and 1464 (< 1600)
    expected[617] ^= 1;
    expected[1337] ^= 1;
    expected[1464] ^= 1;
    expect(out).toEqual(expected);
  });

  it('enforces maxOutputBytes safety limit on both single-block and multi-block streams', () => {
    const asciiBz2 = decodeBase64(BZ2_FIXTURES.ascii);
    expect(decompressBzip2(asciiBz2, 63).byteLength).toBe(63);
    expect(() => decompressBzip2(asciiBz2, 62)).toThrow(/safety limit/i);

    // Non-positive maxOutputBytes clamps to 1 byte
    expect(decompressBzip2(decodeBase64(BZ2_FIXTURES.singleByte), 0).byteLength).toBe(1);
    expect(() => decompressBzip2(asciiBz2, 0)).toThrow(/safety limit/i);

    // Multi-block stream exceeding limit on a subsequent block (both mid-block and exact-boundary outCap < 1)
    const multiBz2 = decodeBase64(BZ2_FIXTURES.multiBlock220k);
    expect(() => decompressBzip2(multiBz2, 120_000)).toThrow(/safety limit/i);
    expect(decompressBzip2(multiBz2, 220_000).byteLength).toBe(220_000);

    // Two-block crafted stream where block 1 outputs exactly 1 byte and block 2 sees safeMaxOutput - totalOutBytes === 0
    const twoBlock1ByteEach = new BitWriter().writeAscii('BZh1');
    for (let blk = 0; blk < 2; blk++) {
      twoBlock1ByteEach
        .writeBits(0x314159, 24)
        .writeBits(0x265359, 24)
        .writeBits(0, 16)
        .writeBits(0, 16)
        .writeBits(0, 1) // randomized = 0
        .writeBits(0, 24) // origPtr = 0
        .writeBits(0x8000, 16)
        .writeBits(0x8000, 16) // 1 symbol: 0x00
        .writeBits(2, 3) // nGroups = 2
        .writeBits(1, 15) // nSelectors = 1
        .writeBits(0, 1); // selector[0] = 0
      for (let t = 0; t < 2; t++) {
        twoBlock1ByteEach.writeBits(2, 5).writeBits(0, 1).writeBits(0, 1).writeBits(0, 1);
      }
      twoBlock1ByteEach.writeBits(0b00, 2).writeBits(0b10, 2); // RUNA (1 byte) + EOB
    }
    twoBlock1ByteEach
      .writeBits(0x177245, 24)
      .writeBits(0x385090, 24)
      .writeBits(0, 16)
      .writeBits(0, 16);
    const twoBlockBytes = twoBlock1ByteEach.toUint8Array();
    expect(decompressBzip2(twoBlockBytes, 2)).toEqual(new Uint8Array([0, 0]));
    expect(() => decompressBzip2(twoBlockBytes, 1)).toThrow(/safety limit/i);
  });

  it('rejects missing/invalid magic headers and unsupported block size digits', () => {
    expect(() => decompressBzip2(new Uint8Array(0))).toThrow(/missing BZh header/i);
    expect(() => decompressBzip2(new TextEncoder().encode('BZh912345'))).toThrow(
      /missing BZh header/i,
    );
    expect(() => decompressBzip2(new TextEncoder().encode('BZg91234567890'))).toThrow(
      /missing BZh header/i,
    );
    expect(() =>
      decompressBzip2(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0])),
    ).toThrow(/missing BZh header/i);

    expect(() => decompressBzip2(new TextEncoder().encode('BZh01234567890'))).toThrow(
      /Invalid bzip2 block size digit/i,
    );
    expect(() => decompressBzip2(new TextEncoder().encode('BZh:1234567890'))).toThrow(
      /Invalid bzip2 block size digit/i,
    );
    expect(() => decompressBzip2(new TextEncoder().encode('BZhA1234567890'))).toThrow(
      /Invalid bzip2 block size digit/i,
    );
  });

  it('rejects truncated streams at header, Huffman table, payload, and EOS boundaries', () => {
    const asciiBz2 = decodeBase64(BZ2_FIXTURES.ascii);
    for (const cut of [10, 16, 30, 55, asciiBz2.length - 1]) {
      expect(() => decompressBzip2(asciiBz2.subarray(0, cut))).toThrow(
        /Unexpected EOF|Invalid bzip2|Corrupt bzip2/i,
      );
    }

    const emptyBz2 = decodeBase64(BZ2_FIXTURES.empty);
    // Truncate right before final EOS CRC finishes (12 bytes instead of 14)
    expect(() => decompressBzip2(emptyBz2.subarray(0, 12))).toThrow(/Unexpected EOF/i);
  });

  it('rejects invalid block header magic', () => {
    const badMagic = new BitWriter()
      .writeAscii('BZh1')
      .writeBits(0x112233, 24)
      .writeBits(0x445566, 24)
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(badMagic)).toThrow(/Invalid bzip2 block magic/i);
  });

  it('rejects corrupt symbol count, Huffman group count, and selector count', () => {
    // nInUse = 0 (inUse16 = 0x0000)
    const zeroSymbols = startBlockHeader('1', 0, 0x0000, 0).writeBits(0, 24).toUint8Array();
    expect(() => decompressBzip2(zeroSymbols)).toThrow(/Invalid bzip2 symbol count/i);

    // nGroups = 1 (< 2)
    const tooFewGroups = startBlockHeader('1')
      .writeBits(1, 3)
      .writeBits(1, 15)
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(tooFewGroups)).toThrow(/Invalid bzip2 Huffman group count/i);

    // nGroups = 7 (> 6)
    const tooManyGroups = startBlockHeader('1')
      .writeBits(7, 3)
      .writeBits(1, 15)
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(tooManyGroups)).toThrow(/Invalid bzip2 Huffman group count/i);

    // nSelectors = 0
    const zeroSelectors = startBlockHeader('1')
      .writeBits(2, 3)
      .writeBits(0, 15)
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(zeroSelectors)).toThrow(/Invalid bzip2 selector count/i);
  });

  it('rejects corrupted selector MTF indices and invalid Huffman code length tables', () => {
    // Selector MTF unary run hits nGroups (=2): bits "11" exceed valid indices {0, 1}
    const badSelectorMtf = startBlockHeader('1')
      .writeBits(2, 3)
      .writeBits(1, 15)
      .writeBits(0b110, 3)
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(badSelectorMtf)).toThrow(/Invalid bzip2 selector MTF index/i);

    // Initial Huffman length = 0 (must be 1..20)
    const badInitLenZero = startBlockHeader('1')
      .writeBits(2, 3)
      .writeBits(1, 15)
      .writeBits(0, 1) // selector 0
      .writeBits(0, 5) // invalid initial length = 0
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(badInitLenZero)).toThrow(/Invalid bzip2 initial Huffman length/i);

    // Initial Huffman length = 25 (> 20)
    const badInitLenHigh = startBlockHeader('1')
      .writeBits(2, 3)
      .writeBits(1, 15)
      .writeBits(0, 1)
      .writeBits(25, 5)
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(badInitLenHigh)).toThrow(/Invalid bzip2 initial Huffman length/i);

    // Delta pushes initial length 1 down to 0 (delta bits: 1 = adjust, 1 = -1)
    const badDelta = startBlockHeader('1')
      .writeBits(2, 3)
      .writeBits(1, 15)
      .writeBits(0, 1)
      .writeBits(1, 5) // curr = 1
      .writeBits(0b11, 2) // curr += -1 -> 0 (invalid)
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(badDelta)).toThrow(/Invalid bzip2 Huffman length delta/i);
  });

  it('rejects invalid Huffman codewords, exhausted selectors, RLE2 overflow, and corrupt origPtr', () => {
    // Helper: 1 in-use symbol (alphaSize=3: RUNA=0, RUNB=1, EOB=2), nGroups=2, nSelectors=1
    // Both tables assign lengths [2, 2, 2] -> canonical codes: 00=RUNA, 01=RUNB, 10=EOB, 11=INVALID
    const withSimpleTables = (origPtr: number): BitWriter => {
      const w = startBlockHeader('1', origPtr)
        .writeBits(2, 3) // nGroups = 2
        .writeBits(1, 15) // nSelectors = 1
        .writeBits(0, 1); // selector[0] = 0
      for (let t = 0; t < 2; t++) {
        w.writeBits(2, 5); // initial len = 2
        w.writeBits(0, 1); // sym 0: len 2
        w.writeBits(0, 1); // sym 1: len 2
        w.writeBits(0, 1); // sym 2: len 2
      }
      return w;
    };

    // Codeword 0b11 exceeds max valid canonical code (0b10) for 3 symbols of length 2
    const invalidCodeword = withSimpleTables(0).writeBits(0b11, 2).writeBits(0, 16).toUint8Array();
    expect(() => decompressBzip2(invalidCodeword)).toThrow(/Invalid bzip2 Huffman codeword/i);

    // Corrupt origPtr >= nblock (1 RUNA produces nblock=1, origPtr=5 is out of bounds)
    const badOrigPtr = withSimpleTables(5)
      .writeBits(0b00, 2) // RUNA (nblock = 1)
      .writeBits(0b10, 2) // EOB
      .writeBits(0, 16)
      .toUint8Array();
    expect(() => decompressBzip2(badOrigPtr)).toThrow(/Corrupt bzip2 origPtr/i);

    // RLE2 run exceeds block capacity (18 consecutive RUNB symbols => 2*(2^18 - 1) = 524,286 > 100,000)
    const rle2Overflow = withSimpleTables(0);
    for (let i = 0; i < 18; i++) rle2Overflow.writeBits(0b01, 2);
    rle2Overflow.writeBits(0b10, 2).writeBits(0, 16);
    expect(() => decompressBzip2(rle2Overflow.toUint8Array())).toThrow(
      /RLE2 run exceeds block capacity/i,
    );

    // Exhaust selector count (nSelectors=1 covers 50 symbols; 51 RUNA/MTF symbols without EOB overflows)
    // Use 2 in-use symbols (alphaSize=4: RUNA=0, RUNB=1, MTF1=2, EOB=3), lengths [2,2,2,2] => 10 = MTF1
    const exhaustedSelectors = startBlockHeader('1', 0, 0x8000, 0xc000)
      .writeBits(2, 3)
      .writeBits(1, 15)
      .writeBits(0, 1);
    for (let t = 0; t < 2; t++) {
      exhaustedSelectors.writeBits(2, 5);
      for (let s = 0; s < 4; s++) exhaustedSelectors.writeBits(0, 1);
    }
    for (let i = 0; i < 51; i++) exhaustedSelectors.writeBits(0b10, 2); // 51 MTF1 symbols, no EOB
    exhaustedSelectors.writeBits(0, 16);
    expect(() => decompressBzip2(exhaustedSelectors.toUint8Array())).toThrow(
      /Exceeded bzip2 selector count/i,
    );
  });
});

function buildS3ListXml(
  entries: Array<{ key?: string; size?: string | number; lastModified?: string }>,
): string {
  const contents = entries
    .map((e) => {
      const k = e.key !== undefined ? `<Key>${e.key}</Key>` : '';
      const s = e.size !== undefined ? `<Size>${e.size}</Size>` : '';
      const m =
        e.lastModified !== undefined ? `<LastModified>${e.lastModified}</LastModified>` : '';
      return `<Contents>${k}${s}${m}</Contents>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${contents}</ListBucketResult>`;
}

function xmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/xml' },
  });
}

describe('NEXRAD Level II S3 XML listing client (s3Client.ts)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('parses S3 XML listings, filters _MDM/.tar/stubs/traversal keys, sorts chronologically, and slices to limit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T15:30:00Z'));

    const xml = buildS3ListXml([
      // Out of chronological order
      {
        key: '2026/06/15/KLOT/KLOT20260615_141500_V06',
        size: 5_400_000,
        lastModified: '2026-06-15T14:20:00.000Z',
      },
      // Metadata file must be filtered out
      {
        key: '2026/06/15/KLOT/KLOT20260615_141000_V06_MDM',
        size: 120_000,
        lastModified: '2026-06-15T14:11:00.000Z',
      },
      // .tar bundle must be filtered out
      {
        key: '2026/06/15/KLOT/KLOT20260615_140000.tar',
        size: 9_000_000,
        lastModified: '2026-06-15T14:01:00.000Z',
      },
      // Tiny corrupt stub (< 50,000 bytes) must be filtered out
      {
        key: '2026/06/15/KLOT/KLOT20260615_140800_V06',
        size: 49_999,
        lastModified: '2026-06-15T14:09:00.000Z',
      },
      // Path traversal and root-relative keys must be filtered out
      {
        key: '../2026/06/15/KLOT/KLOT20260615_142000_V06',
        size: 4_000_000,
        lastModified: '2026-06-15T14:21:00.000Z',
      },
      {
        key: '/2026/06/15/KLOT/KLOT20260615_142500_V06',
        size: 4_000_000,
        lastModified: '2026-06-15T14:26:00.000Z',
      },
      // Exact 50,000-byte boundary is valid
      {
        key: '  2026/06/15/KLOT/KLOT20260615_000509_V06  ',
        size: 50_000,
        lastModified: '2026-06-15T00:10:00.000Z',
      },
      {
        key: '2026/06/15/KLOT/KLOT20260615_140201_V06',
        size: 6_100_000,
        lastModified: '2026-06-15T14:07:00.000Z',
      },
      {
        key: '2026/06/15/KLOT/KLOT20260615_143045_V06',
        size: 6_250_000,
        lastModified: '2026-06-15T14:35:00.000Z',
      },
    ]);

    const fetchMock = vi.fn<FetchFn>().mockResolvedValueOnce(xmlResponse(xml));
    vi.stubGlobal('fetch', fetchMock);

    // Lowercase + whitespace stationId normalized to KLOT; limit=3 keeps 3 newest (no rollover fetch)
    const scans = await listRecentLevel2Scans(' klot ', 3);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqUrl = getRequestUrl(fetchMock.mock.calls[0][0]);
    expect(reqUrl).toBe(
      'https://unidata-nexrad-level2.s3.amazonaws.com/?list-type=2&prefix=2026%2F06%2F15%2FKLOT%2F',
    );
    expect(fetchMock.mock.calls[0][1]?.mode).toBe('cors');

    expect(scans).toHaveLength(3);
    expect(scans.map((s) => s.key)).toEqual([
      '2026/06/15/KLOT/KLOT20260615_140201_V06',
      '2026/06/15/KLOT/KLOT20260615_141500_V06',
      '2026/06/15/KLOT/KLOT20260615_143045_V06',
    ]);
    expect(scans[0].timestampMs).toBe(Date.parse('2026-06-15T14:02:01Z'));
    expect(scans[0].lastModifiedMs).toBe(Date.parse('2026-06-15T14:07:00.000Z'));
    expect(scans[0].label).toBe('14:02Z');
    expect(scans[0].size).toBe(6_100_000);
    expect(scans[0].url).toBe(
      'https://unidata-nexrad-level2.s3.amazonaws.com/2026/06/15/KLOT/KLOT20260615_140201_V06',
    );

    // Verify limit=4 includes the 50,000-byte boundary scan with zero-padded label 00:05Z
    fetchMock.mockResolvedValueOnce(xmlResponse(xml));
    const allFour = await listRecentLevel2Scans('KLOT', 4);
    expect(allFour).toHaveLength(4);
    expect(allFour[0].key).toBe('2026/06/15/KLOT/KLOT20260615_000509_V06');
    expect(allFour[0].label).toBe('00:05Z');
    expect(allFour[0].size).toBe(50_000);
  });

  it('decodes XML entities in a single pass without double-unescaping (&amp;lt; -> &lt;, NOT <)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));

    const xml = buildS3ListXml([
      {
        // Regression test for CodeQL js/double-escaping:
        // Double-encoded entities must decode strictly once
        key: '2026/06/15/KTLX/KTLX20260615_110000_&amp;lt;&amp;gt;&amp;amp;&amp;quot;&amp;apos;_V06',
        size: 100_000,
        lastModified: '2026-06-15T11:05:00.000Z',
      },
      {
        // Single-encoded standard entities + unknown entity (&nbsp; stays untouched)
        key: '2026/06/15/KTLX/KTLX20260615_111000_&lt;a&gt;&quot;&apos;&amp;&nbsp;_V06',
        size: 100_000,
        lastModified: '2026-06-15T11:15:00.000Z',
      },
    ]);

    const fetchMock = vi.fn<FetchFn>().mockResolvedValueOnce(xmlResponse(xml));
    vi.stubGlobal('fetch', fetchMock);

    const scans = await listRecentLevel2Scans('KTLX', 2);
    expect(scans).toHaveLength(2);

    // Single-pass decoding: &amp;lt; -> &lt; (NOT <)
    expect(scans[0].key).toBe('2026/06/15/KTLX/KTLX20260615_110000_&lt;&gt;&amp;&quot;&apos;_V06');
    expect(scans[0].key).not.toContain('<');
    expect(scans[0].key).not.toContain('>');

    // Standard single-encoded XML entities decode once; unknown &nbsp; preserved
    expect(scans[1].key).toBe('2026/06/15/KTLX/KTLX20260615_111000_<a>"\'&&nbsp;_V06');
  });

  it('falls back to LastModified or Date.now() when scan key timestamp is absent or invalid', async () => {
    vi.useFakeTimers();
    const fixedNow = Date.parse('2026-06-15T12:34:00Z');
    vi.setSystemTime(fixedNow);

    const xml = buildS3ListXml([
      {
        key: '2026/06/15/KTLX/KTLX_NO_STAMP_V06',
        size: 80_000,
        lastModified: '2026-06-15T09:05:00.000Z',
      },
      {
        key: '2026/06/15/KTLX/KTLX20269999_999999_V06',
        size: 80_000,
        lastModified: '2026-06-15T10:15:00.000Z',
      },
      {
        key: '2026/06/15/KTLX/KTLX_BAD_MOD_V06',
        size: 80_000,
        lastModified: 'not-a-date',
      },
    ]);

    const fetchMock = vi.fn<FetchFn>().mockResolvedValueOnce(xmlResponse(xml));
    vi.stubGlobal('fetch', fetchMock);

    const scans = await listRecentLevel2Scans('KTLX', 3);
    expect(scans).toHaveLength(3);
    expect(scans[0].timestampMs).toBe(Date.parse('2026-06-15T09:05:00.000Z'));
    expect(scans[0].label).toBe('09:05Z');
    expect(scans[1].timestampMs).toBe(Date.parse('2026-06-15T10:15:00.000Z'));
    expect(scans[1].label).toBe('10:15Z');
    expect(scans[2].timestampMs).toBe(fixedNow);
    expect(scans[2].lastModifiedMs).toBe(fixedNow);
    expect(scans[2].label).toBe('12:34Z');
  });

  it('rolls over across UTC midnight (including year boundary) to yesterday prefix, deduplicates, and sorts', async () => {
    vi.useFakeTimers();
    // 2026-01-01 00:08 UTC -> yesterday is 2025/12/31!
    vi.setSystemTime(new Date('2026-01-01T00:08:00Z'));

    const todayXml = buildS3ListXml([
      {
        key: '2026/01/01/KTLX/KTLX20260101_000200_V06',
        size: 5_000_000,
        lastModified: '2026-01-01T00:04:00.000Z',
      },
      {
        key: '2026/01/01/KTLX/KTLX20260101_000700_V06',
        size: 5_100_000,
        lastModified: '2026-01-01T00:08:00.000Z',
      },
    ]);
    const yesterdayXml = buildS3ListXml([
      {
        key: '2025/12/31/KTLX/KTLX20251231_234000_V06',
        size: 4_800_000,
        lastModified: '2025-12-31T23:45:00.000Z',
      },
      {
        key: '2025/12/31/KTLX/KTLX20251231_235000_V06',
        size: 4_900_000,
        lastModified: '2025-12-31T23:55:00.000Z',
      },
      {
        key: '2025/12/31/KTLX/KTLX20251231_235600_V06',
        size: 4_950_000,
        lastModified: '2025-12-31T23:59:00.000Z',
      },
      // Duplicate key with stale size should be overridden by today's entry
      {
        key: '2026/01/01/KTLX/KTLX20260101_000200_V06',
        size: 111_111,
        lastModified: '2026-01-01T00:02:30.000Z',
      },
    ]);

    const fetchMock = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(xmlResponse(todayXml))
      .mockResolvedValueOnce(xmlResponse(yesterdayXml));
    vi.stubGlobal('fetch', fetchMock);

    const scans = await listRecentLevel2Scans('KTLX', 4);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRequestUrl(fetchMock.mock.calls[0][0])).toContain('prefix=2026%2F01%2F01%2FKTLX%2F');
    expect(getRequestUrl(fetchMock.mock.calls[1][0])).toContain('prefix=2025%2F12%2F31%2FKTLX%2F');

    expect(scans).toHaveLength(4);
    expect(scans.map((s) => s.label)).toEqual(['23:50Z', '23:56Z', '00:02Z', '00:07Z']);
    // Today's entry won deduplication
    expect(scans[2].size).toBe(5_000_000);
  });

  it('gracefully returns today scans if yesterday rollover fetch fails with HTTP or network error', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T00:05:00Z'));

    const todayXml = buildS3ListXml([
      {
        key: '2026/03/01/KDMX/KDMX20260301_000300_V06',
        size: 4_200_000,
        lastModified: '2026-03-01T00:04:00.000Z',
      },
    ]);

    const fetchMock = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(xmlResponse(todayXml))
      .mockResolvedValueOnce(xmlResponse('Internal Server Error', 500));
    vi.stubGlobal('fetch', fetchMock);

    const scans = await listRecentLevel2Scans('KDMX', 4);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRequestUrl(fetchMock.mock.calls[1][0])).toContain('prefix=2026%2F02%2F28%2FKDMX%2F');
    expect(scans).toHaveLength(1);
    expect(scans[0].key).toBe('2026/03/01/KDMX/KDMX20260301_000300_V06');
  });

  it('throws on HTTP failure for the primary prefix', async () => {
    const fetchMock = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(xmlResponse('<Error>ServiceUnavailable</Error>', 503));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listRecentLevel2Scans('KTLX', 4)).rejects.toThrow('S3 list HTTP 503');
  });

  it('handles malformed, empty, or non-XML responses without crashing', async () => {
    const malformedPayloads = [
      '',
      '<html><body>502 Bad Gateway</body></html>',
      '<ListBucketResult><Contents><Key>2026/06/15/KTLX/TRUNCATED',
      '<ListBucketResult><Contents><Size>900000</Size></Contents><Contents><Key></Key></Contents></ListBucketResult>',
    ];

    const fetchMock = vi.fn<FetchFn>();
    for (const body of malformedPayloads) {
      fetchMock.mockResolvedValueOnce(xmlResponse(body));
      fetchMock.mockResolvedValueOnce(xmlResponse(body)); // rollover attempt
    }
    vi.stubGlobal('fetch', fetchMock);

    const results = await Promise.all(
      malformedPayloads.map(() => listRecentLevel2Scans('KTLX', 3)),
    );
    expect(results).toEqual([[], [], [], []]);
  });

  it('rejects invalid station IDs and respects limit edge cases without calling fetch', async () => {
    const fetchMock = vi.fn<FetchFn>();
    vi.stubGlobal('fetch', fetchMock);

    expect(await listRecentLevel2Scans('', 6)).toEqual([]);
    expect(await listRecentLevel2Scans('AB', 6)).toEqual([]);
    expect(await listRecentLevel2Scans('ABCDEF', 6)).toEqual([]);
    expect(await listRecentLevel2Scans('KL/T', 6)).toEqual([]);
    expect(await listRecentLevel2Scans('KL-T', 6)).toEqual([]);
    expect(await listRecentLevel2Scans('KLOT', 0)).toEqual([]);
    expect(await listRecentLevel2Scans('KLOT', -5)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    // Non-finite limit defaults to 6; fractional limit floors cleanly
    const entries = Array.from({ length: 8 }, (_, idx) => ({
      key: `2026/06/15/KLOT/KLOT20260615_1${idx}0000_V06`,
      size: 200_000,
      lastModified: '2026-06-15T19:00:00.000Z',
    }));
    fetchMock.mockResolvedValueOnce(xmlResponse(buildS3ListXml(entries)));
    expect(await listRecentLevel2Scans('KLOT', Number.NaN)).toHaveLength(6);

    fetchMock.mockResolvedValueOnce(xmlResponse(buildS3ListXml(entries)));
    expect(await listRecentLevel2Scans('KLOT', 2.9)).toHaveLength(2);
  });

  it('propagates AbortSignal cancellation before and between fetches, and aborts on 15s timeout', async () => {
    // 1. Pre-aborted signal propagates to fetch
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Cancelled', 'AbortError'));
    const abortFetch = vi.fn<FetchFn>().mockImplementation((_url, init) => {
      if (init?.signal?.aborted) {
        return Promise.reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'));
      }
      return Promise.resolve(xmlResponse(buildS3ListXml([])));
    });
    vi.stubGlobal('fetch', abortFetch);

    await expect(listRecentLevel2Scans('KTLX', 4, preAborted.signal)).rejects.toThrow(/Cancelled/);

    // 2. Aborted during today's fetch skips yesterday rollover and throws
    const midAbort = new AbortController();
    const midFetch = vi.fn<FetchFn>().mockImplementationOnce(() => {
      midAbort.abort(new DOMException('Midway stop', 'AbortError'));
      return Promise.resolve(xmlResponse(buildS3ListXml([])));
    });
    vi.stubGlobal('fetch', midFetch);

    await expect(listRecentLevel2Scans('KTLX', 4, midAbort.signal)).rejects.toThrow(/Midway stop/);
    expect(midFetch).toHaveBeenCalledTimes(1);

    // 3. Aborted DURING yesterday's rollover fetch rethrows abort error instead of swallowing it
    const rolloverAbort = new AbortController();
    const rolloverFetch = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(xmlResponse(buildS3ListXml([])))
      .mockImplementationOnce(() => {
        const reason = new DOMException('Rollover cancelled', 'AbortError');
        rolloverAbort.abort(reason);
        return Promise.reject(reason);
      });
    vi.stubGlobal('fetch', rolloverFetch);

    await expect(listRecentLevel2Scans('KTLX', 4, rolloverAbort.signal)).rejects.toThrow(
      /Rollover cancelled/,
    );
    expect(rolloverFetch).toHaveBeenCalledTimes(2);

    // 4. 15s internal timeout triggers abort with TimeoutError
    vi.useFakeTimers();
    const slowFetch = vi.fn<FetchFn>().mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'));
          });
        }),
    );
    vi.stubGlobal('fetch', slowFetch);

    const capturedError = listRecentLevel2Scans('KTLX', 4).then(
      () => null,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(15_001);
    const timeoutErr = await capturedError;
    expect(timeoutErr).toBeInstanceOf(DOMException);
    expect((timeoutErr as DOMException).message).toMatch(/S3 list timeout/);
  });
});
