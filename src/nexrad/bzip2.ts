/**
 * Pure TypeScript, zero-dependency browser-safe BZip2 decompressor.
 * Specifically optimized for NOAA NEXRAD Archive2 LDM bzip2 blocks in Web Workers.
 * Implements full BZip2 spec: canonical Huffman trees, MTF, RLE2 (RUNA/RUNB),
 * inverse Burrows-Wheeler Transform, RLE1 decoding, and optional block randomization.
 */

const RNUMS = [
  619, 720, 127, 481, 931, 816, 813, 233, 566, 247, 985, 724, 205, 454, 863, 491,
  741, 242, 949, 214, 733, 859, 335, 708, 621, 574, 73, 654, 730, 472, 419, 436,
  278, 496, 867, 210, 399, 680, 480, 51, 878, 465, 811, 169, 869, 675, 611, 697,
  867, 561, 862, 687, 507, 283, 482, 129, 807, 591, 733, 623, 150, 238, 59, 379,
  684, 877, 625, 169, 643, 105, 170, 607, 520, 932, 727, 476, 693, 425, 174, 647,
  73, 122, 335, 530, 442, 853, 695, 249, 445, 515, 909, 545, 703, 919, 874, 474,
  882, 500, 594, 612, 641, 801, 220, 162, 819, 984, 589, 513, 495, 799, 161, 604,
  958, 533, 221, 400, 386, 867, 600, 782, 382, 596, 414, 171, 516, 375, 682, 485,
  911, 276, 98, 553, 163, 354, 666, 933, 424, 341, 533, 870, 227, 730, 475, 186,
  263, 647, 537, 686, 600, 224, 469, 68, 770, 919, 190, 373, 294, 822, 808, 206,
  184, 943, 795, 384, 383, 461, 404, 758, 839, 887, 715, 67, 618, 276, 204, 918,
  873, 777, 604, 560, 951, 160, 578, 722, 79, 804, 96, 409, 713, 940, 652, 934,
  970, 447, 318, 353, 859, 672, 112, 785, 645, 863, 803, 350, 139, 93, 354, 99,
  820, 908, 609, 772, 154, 274, 580, 184, 79, 626, 630, 742, 653, 282, 762, 623,
  680, 81, 927, 626, 789, 125, 411, 521, 938, 300, 821, 78, 343, 175, 128, 250,
  170, 774, 972, 275, 999, 639, 495, 78, 352, 126, 857, 956, 358, 619, 580, 124,
  737, 594, 701, 612, 669, 112, 134, 694, 363, 992, 809, 743, 168, 974, 944, 375,
  748, 52, 600, 747, 642, 182, 862, 81, 344, 805, 988, 739, 511, 655, 814, 334,
  249, 515, 897, 955, 664, 981, 649, 113, 974, 459, 893, 228, 433, 837, 553, 268,
  926, 240, 102, 654, 459, 51, 686, 754, 806, 760, 493, 403, 415, 394, 687, 700,
  946, 670, 656, 610, 738, 392, 760, 799, 887, 653, 978, 321, 576, 617, 626, 502,
  894, 679, 243, 440, 680, 879, 194, 572, 640, 724, 926, 56, 204, 700, 707, 151,
  457, 449, 797, 195, 791, 558, 945, 679, 297, 59, 87, 824, 713, 663, 412, 693,
  342, 606, 134, 108, 571, 364, 631, 212, 174, 643, 304, 329, 343, 97, 430, 751,
  497, 314, 983, 374, 822, 928, 140, 206, 73, 263, 980, 736, 876, 478, 430, 305,
  170, 514, 364, 692, 829, 82, 855, 953, 676, 246, 369, 970, 294, 750, 807, 827,
  150, 790, 288, 923, 804, 378, 215, 828, 592, 281, 565, 555, 710, 82, 896, 831,
  547, 261, 524, 462, 293, 465, 502, 56, 661, 821, 976, 991, 658, 869, 905, 758,
  745, 193, 768, 550, 608, 933, 378, 286, 215, 979, 792, 961, 61, 688, 793, 644,
  986, 403, 106, 366, 905, 644, 372, 567, 466, 434, 645, 210, 389, 550, 919, 135,
  780, 773, 635, 389, 707, 100, 626, 958, 165, 504, 920, 176, 193, 713, 857, 265,
  203, 50, 668, 108, 645, 990, 626, 197, 510, 357, 358, 850, 858, 364, 936, 638,
];

class BitReader {
  private bytes: Uint8Array;
  private bytePos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  readBits(n: number): number {
    if (n <= 0) return 0;
    if (n > 24) throw new Error(`Invalid bzip2 bit read width: ${n}`);
    while (this.bitCount < n) {
      if (this.bytePos >= this.bytes.length) {
        throw new Error('Unexpected EOF in bzip2 stream');
      }
      this.bitBuf = (this.bitBuf << 8) | this.bytes[this.bytePos++];
      this.bitCount += 8;
    }
    this.bitCount -= n;
    return (this.bitBuf >>> this.bitCount) & ((1 << n) - 1);
  }

  readBit(): number {
    if (this.bitCount === 0) {
      if (this.bytePos >= this.bytes.length) {
        throw new Error('Unexpected EOF in bzip2 stream');
      }
      this.bitBuf = this.bytes[this.bytePos++];
      this.bitCount = 8;
    }
    this.bitCount--;
    return (this.bitBuf >>> this.bitCount) & 1;
  }
}

interface HuffmanTable {
  minLen: number;
  maxLen: number;
  limit: Int32Array;
  base: Int32Array;
  perm: Int32Array;
}

function buildHuffmanTable(lengths: Uint8Array, alphaSize: number): HuffmanTable {
  let minLen = 23;
  let maxLen = 0;
  for (let i = 0; i < alphaSize; i++) {
    const len = lengths[i];
    if (len < 1 || len > 20) {
      throw new Error(`Invalid bzip2 Huffman code length: ${len}`);
    }
    if (len > maxLen) maxLen = len;
    if (len < minLen) minLen = len;
  }
  if (minLen > maxLen || minLen < 1 || maxLen > 20) {
    throw new Error('Invalid bzip2 Huffman table bounds');
  }

  const perm = new Int32Array(alphaSize);
  let pp = 0;
  for (let len = minLen; len <= maxLen; len++) {
    for (let sym = 0; sym < alphaSize; sym++) {
      if (lengths[sym] === len) {
        perm[pp++] = sym;
      }
    }
  }

  const base = new Int32Array(25);
  const limit = new Int32Array(25);

  for (let i = 0; i < alphaSize; i++) {
    base[lengths[i] + 1]++;
  }
  for (let i = 1; i < 23; i++) {
    base[i] += base[i - 1];
  }

  let vec = 0;
  for (let i = minLen; i <= maxLen; i++) {
    vec += base[i + 1] - base[i];
    limit[i] = vec - 1;
    vec <<= 1;
  }
  for (let i = minLen + 1; i <= maxLen; i++) {
    base[i] = ((limit[i - 1] + 1) << 1) - base[i];
  }

  return { minLen, maxLen, limit, base, perm };
}

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024; // 64 MB safety cap against corrupt streams
const MAX_BZIP2_SELECTORS = 32767;

export function decompressBzip2(
  input: Uint8Array,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
): Uint8Array {
  if (input.length < 10 || input[0] !== 0x42 || input[1] !== 0x5a || input[2] !== 0x68) {
    throw new Error('Not a valid bzip2 stream (missing BZh header)');
  }
  const blockSize100k = input[3] - 0x30;
  if (blockSize100k < 1 || blockSize100k > 9) {
    throw new Error(`Invalid bzip2 block size digit: ${input[3]}`);
  }
  const safeMaxOutput = Math.max(1, Math.floor(maxOutputBytes));

  const reader = new BitReader(input.subarray(4));
  const maxBlockBytes = blockSize100k * 100000;
  const chunks: Uint8Array[] = [];
  let totalOutBytes = 0;

  // Reusable per-stream buffers
  const tt = new Uint32Array(maxBlockBytes);
  const cftab = new Int32Array(257);

  while (true) {
    // Read 48-bit block/end magic
    const hi = reader.readBits(24);
    const lo = reader.readBits(24);

    // End of stream magic: 0x177245385090
    if (hi === 0x177245 && lo === 0x385090) {
      // Skip 32-bit combined CRC
      reader.readBits(16);
      reader.readBits(16);
      break;
    }

    // Block header magic: 0x314159265359 (pi)
    if (hi !== 0x314159 || lo !== 0x265359) {
      throw new Error(
        `Invalid bzip2 block magic: 0x${hi.toString(16)}${lo.toString(16)}`,
      );
    }

    // Skip 32-bit block CRC
    reader.readBits(16);
    reader.readBits(16);

    const randomized = reader.readBit() === 1;
    const origPtr = reader.readBits(24);

    // Read symbol bitmap (16 groups of 16)
    const inUse16 = reader.readBits(16);
    const seqToUnseq = new Uint8Array(256);
    let nInUse = 0;
    for (let i = 0; i < 16; i++) {
      if ((inUse16 & (1 << (15 - i))) !== 0) {
        const sub = reader.readBits(16);
        for (let j = 0; j < 16; j++) {
          if ((sub & (1 << (15 - j))) !== 0) {
            seqToUnseq[nInUse++] = i * 16 + j;
          }
        }
      }
    }

    if (nInUse < 1 || nInUse > 256) {
      throw new Error(`Invalid bzip2 symbol count: ${nInUse}`);
    }

    const alphaSize = nInUse + 2;
    const eob = nInUse + 1;
    const nGroups = reader.readBits(3);
    if (nGroups < 2 || nGroups > 6) {
      throw new Error(`Invalid bzip2 Huffman group count: ${nGroups}`);
    }
    const nSelectors = reader.readBits(15);
    if (nSelectors < 1 || nSelectors > MAX_BZIP2_SELECTORS) {
      throw new Error(`Invalid bzip2 selector count: ${nSelectors}`);
    }

    // Selector MTF values
    const selectorMtf = new Uint8Array(nSelectors);
    for (let i = 0; i < nSelectors; i++) {
      let j = 0;
      while (reader.readBit() === 1) {
        j++;
        if (j >= nGroups) {
          throw new Error('Invalid bzip2 selector MTF index');
        }
      }
      selectorMtf[i] = j;
    }

    // Undo MTF for selectors
    const pos = new Uint8Array(nGroups);
    for (let v = 0; v < nGroups; v++) pos[v] = v;
    const selector = new Uint8Array(nSelectors);
    for (let i = 0; i < nSelectors; i++) {
      let v = selectorMtf[i];
      const tmp = pos[v];
      while (v > 0) {
        pos[v] = pos[v - 1];
        v--;
      }
      pos[0] = tmp;
      selector[i] = tmp;
    }

    // Read Huffman code lengths for each group
    const tables: HuffmanTable[] = [];
    for (let t = 0; t < nGroups; t++) {
      const len = new Uint8Array(alphaSize);
      let curr = reader.readBits(5);
      if (curr < 1 || curr > 20) {
        throw new Error(`Invalid bzip2 initial Huffman length: ${curr}`);
      }
      for (let i = 0; i < alphaSize; i++) {
        while (reader.readBit() === 1) {
          curr += reader.readBit() === 0 ? 1 : -1;
          if (curr < 1 || curr > 20) {
            throw new Error(`Invalid bzip2 Huffman length delta: ${curr}`);
          }
        }
        len[i] = curr;
      }
      tables.push(buildHuffmanTable(len, alphaSize));
    }

    // Decode MTF + RLE2 symbols into BWT block
    const mtf = new Uint8Array(256);
    for (let i = 0; i < 256; i++) mtf[i] = i;

    const unzftab = new Int32Array(256);
    let groupNo = -1;
    let groupPos = 0;
    let curTable = tables[0];

    const decodeSymbol = (): number => {
      if (groupPos === 0) {
        groupNo++;
        if (groupNo >= nSelectors) {
          throw new Error('Exceeded bzip2 selector count');
        }
        groupPos = 50;
        curTable = tables[selector[groupNo]];
      }
      groupPos--;
      let zn = curTable.minLen;
      let zvec = reader.readBits(zn);
      while (zvec > curTable.limit[zn]) {
        zn++;
        if (zn > curTable.maxLen) {
          throw new Error('Invalid bzip2 Huffman codeword');
        }
        zvec = (zvec << 1) | reader.readBit();
      }
      const permIdx = zvec - curTable.base[zn];
      if (permIdx < 0 || permIdx >= curTable.perm.length) {
        throw new Error('Out-of-range bzip2 Huffman symbol');
      }
      return curTable.perm[permIdx];
    };

    let nblock = 0;
    let nextSym = decodeSymbol();

    while (nextSym !== eob) {
      if (nextSym === 0 || nextSym === 1) {
        // RUNA (0) / RUNB (1) bijective base-2 run length
        let runLen = 0;
        let power = 1;
        while (nextSym === 0 || nextSym === 1) {
          const add = (nextSym + 1) * power;
          if (!Number.isFinite(add) || runLen + add > maxBlockBytes - nblock) {
            throw new Error('BZip2 RLE2 run exceeds block capacity');
          }
          runLen += add;
          power *= 2;
          nextSym = decodeSymbol();
        }
        const uc = seqToUnseq[mtf[0]];
        unzftab[uc] += runLen;
        while (runLen-- > 0) {
          tt[nblock++] = uc;
        }
      } else {
        const idx = nextSym - 1;
        if (idx < 1 || idx >= nInUse || nblock >= maxBlockBytes) {
          throw new Error('BZip2 MTF symbol or block overflow');
        }
        const mtfVal = mtf[idx];
        // Move to front
        for (let k = idx; k > 0; k--) {
          mtf[k] = mtf[k - 1];
        }
        mtf[0] = mtfVal;
        const uc = seqToUnseq[mtfVal];
        unzftab[uc]++;
        tt[nblock++] = uc;
        nextSym = decodeSymbol();
      }
    }

    if (origPtr < 0 || origPtr >= nblock) {
      throw new Error('Corrupt bzip2 origPtr');
    }

    // Build cumulative frequency table & inverse BWT link vector
    cftab[0] = 0;
    for (let i = 1; i <= 256; i++) {
      cftab[i] = cftab[i - 1] + unzftab[i - 1];
    }
    if (cftab[256] !== nblock) {
      throw new Error('Corrupt bzip2 frequency table');
    }

    for (let i = 0; i < nblock; i++) {
      const uc = tt[i] & 0xff;
      tt[cftab[uc]] |= i << 8;
      cftab[uc]++;
    }

    // Walk inverse BWT + undo RLE1 (runs of 4 identical bytes followed by count byte)
    let outCap = Math.min(safeMaxOutput - totalOutBytes, Math.max(nblock + 1024, 4096));
    if (outCap < 1) {
      throw new Error('BZip2 output exceeds safety limit');
    }
    let outBuf = new Uint8Array(outCap);
    let outLen = 0;

    const pushByte = (b: number) => {
      if (totalOutBytes + outLen >= safeMaxOutput) {
        throw new Error('BZip2 output exceeds safety limit');
      }
      if (outLen >= outCap) {
        const nextCap = Math.min(safeMaxOutput - totalOutBytes, outCap * 2);
        const next = new Uint8Array(nextCap);
        next.set(outBuf);
        outBuf = next;
        outCap = nextCap;
      }
      outBuf[outLen++] = b;
    };

    let tPos = tt[origPtr];
    let rNToGo = 0;
    let rTPos = 0;

    const nextBwtByte = (): number => {
      tPos = tt[tPos >>> 8];
      let b = tPos & 0xff;
      if (randomized) {
        if (rNToGo === 0) {
          rNToGo = RNUMS[rTPos];
          rTPos = (rTPos + 1) & 511;
        }
        rNToGo--;
        if (rNToGo === 1) b ^= 1;
      }
      return b;
    };

    let remaining = nblock;
    let prevByte = -1;
    let runCount = 0;

    while (remaining > 0) {
      const b = nextBwtByte();
      remaining--;

      if (runCount === 4) {
        // b is repeat count (0..255) of prevByte
        for (let r = 0; r < b; r++) {
          pushByte(prevByte);
        }
        runCount = 0;
        prevByte = -1;
      } else {
        pushByte(b);
        if (b === prevByte) {
          runCount++;
        } else {
          prevByte = b;
          runCount = 1;
        }
      }
    }

    chunks.push(outBuf.subarray(0, outLen));
    totalOutBytes += outLen;
  }

  if (chunks.length === 1) return chunks[0];
  const result = new Uint8Array(totalOutBytes);
  let offset = 0;
  for (const c of chunks) {
    result.set(c, offset);
    offset += c.length;
  }
  return result;
}
