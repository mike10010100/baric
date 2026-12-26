import type {
  Level2MomentSlice,
  Level2Tilt,
  Level2Volume,
  SingleSiteProduct,
} from '../types/radar';
import { decompressBzip2 } from './bzip2';

const SUPPORTED_MOMENTS = new Set<SingleSiteProduct>([
  'REF',
  'VEL',
  'RHO',
  'ZDR',
  'SW',
  'PHI',
]);

interface RawRadialMoment {
  moment: SingleSiteProduct;
  gateCount: number;
  firstGateM: number;
  gateSizeM: number;
  scale: number;
  offset: number;
  dataWordSize: 8 | 16;
  raw: Uint8Array | Uint16Array;
}

const MAX_RADIALS_PER_ELEV = 2400;
const MAX_GATES_PER_RADIAL = 8192;

/**
 * Decodes a single compact raw NEXRAD Level II gate to physical units (dBZ, m/s, CC, dB, etc.),
 * returning NaN for below-threshold (0) or range-folded (1) sentinel codes.
 */
export function readSliceGate(slice: Level2MomentSlice, index: number): number {
  if (index < 0 || index >= slice.raw.length) return Number.NaN;
  const code = slice.raw[index];
  if (code <= 1) return Number.NaN;
  const scale = Number.isFinite(slice.scale) && slice.scale !== 0 ? slice.scale : 1;
  return (code - slice.offset) / scale;
}

interface RawRadial {
  azimuthDeg: number;
  elevationNumber: number;
  elevationDeg: number;
  nyquistMs: number | null;
  moments: RawRadialMoment[];
}

function readAscii(view: DataView, offset: number, length: number): string {
  if (offset < 0 || length <= 0 || offset + length > view.byteLength) return '';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

export interface ParseLevel2Options {
  /** Skip elevation sweeps above this angle (deg) to reduce memory on historical loop scans & mobile. */
  maxElevationDeg?: number;
  /** Down-quantize 16-bit moments (e.g. PHI) to 8-bit Uint8Array (matches 256-entry GPU LUT, halves RAM). */
  compact16Bit?: boolean;
}

/**
 * Parses a full NOAA NEXRAD Level II Archive2 (.V06 / AR2V0006..0008) binary volume scan
 * directly in the browser or Web Worker per NOAA ICD 2620010.
 *
 * Extracts Message Type 31 high-resolution radials and moments (REF, VEL, RHO/CC, ZDR, SW, PHI)
 * grouped by elevation sweep, sorted cleanly by azimuth [0..360°), and pruned of unreachable
 * split-cut duplicates for mobile-safe multi-scan loop memory.
 */
export function parseNexradLevel2(
  buffer: ArrayBuffer,
  fallbackStationId: string,
  scanKey: string,
  options?: ParseLevel2Options,
): Level2Volume {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  if (bytes.length < 28) {
    throw new Error('NEXRAD Level II file too small');
  }

  let cursor = 0;
  let stationId = fallbackStationId;
  let timestampMs = Date.now();
  let vcp: number | null = null;

  // Check 24-byte Archive2 volume header ("AR2V0006." / "AR2V0007." / "AR2V0008." / "ARCHIVE2.")
  const magic = readAscii(view, 0, 4);
  if (magic === 'AR2V' || magic === 'ARCH') {
    const mjd = view.getUint32(12, false);
    const msOfDay = view.getUint32(16, false);
    const site = readAscii(view, 20, 4).trim();
    if (site.length === 4) stationId = site;
    if (mjd > 10000 && mjd < 100000 && msOfDay <= 86400 * 1000) {
      timestampMs = (mjd - 1) * 86400 * 1000 + msOfDay;
    }
    cursor = 24;
  }

  const radialsByElev = new Map<number, RawRadial[]>();

  // Walk LDM compressed (or uncompressed) records
  while (cursor + 4 <= bytes.length) {
    const controlWord = view.getInt32(cursor, false);
    cursor += 4;
    const blockSize = Math.abs(controlWord);
    if (blockSize <= 0 || cursor + blockSize > bytes.length) break;

    const rawBlock = bytes.subarray(cursor, cursor + blockSize);
    cursor += blockSize;

    let blockBytes: Uint8Array;
    if (
      rawBlock.length >= 4 &&
      rawBlock[0] === 0x42 &&
      rawBlock[1] === 0x5a &&
      rawBlock[2] === 0x68
    ) {
      try {
        blockBytes = decompressBzip2(rawBlock);
      } catch {
        // Skip any malformed trailing block cleanly
        continue;
      }
    } else {
      blockBytes = rawBlock;
    }

    const foundVcp = parseLdmBlock(
      blockBytes,
      radialsByElev,
      options?.maxElevationDeg,
    );
    if (foundVcp !== null && vcp === null) vcp = foundVcp;
  }

  // Assemble clean sorted tilts
  const tilts: Level2Tilt[] = [];
  const elevNumbers = Array.from(radialsByElev.keys()).sort((a, b) => a - b);

  for (const elevNum of elevNumbers) {
    const radials = radialsByElev.get(elevNum);
    if (!radials || radials.length < 30) continue;

    // Sort radials ascending by azimuth [0..360)
    radials.sort((a, b) => a.azimuthDeg - b.azimuthDeg);

    const radialCount = radials.length;
    const azimuths = new Float32Array(radialCount);
    let elevSum = 0;
    let nyquistMs: number | null = null;

    // Determine dominant gate geometry per moment in this tilt
    const momentMeta = new Map<
      SingleSiteProduct,
      {
        gateCount: number;
        firstGateM: number;
        gateSizeM: number;
        scale: number;
        offset: number;
        dataWordSize: 8 | 16;
      }
    >();

    for (let r = 0; r < radialCount; r++) {
      const rad = radials[r];
      azimuths[r] = rad.azimuthDeg;
      elevSum += rad.elevationDeg;
      if (nyquistMs === null && rad.nyquistMs !== null) {
        nyquistMs = rad.nyquistMs;
      }
      for (const m of rad.moments) {
        const existing = momentMeta.get(m.moment);
        if (!existing || m.gateCount > existing.gateCount) {
          momentMeta.set(m.moment, {
            gateCount: m.gateCount,
            firstGateM: m.firstGateM,
            gateSizeM: m.gateSizeM,
            scale: m.scale,
            offset: m.offset,
            dataWordSize: m.dataWordSize,
          });
        }
      }
    }

    const moments: Partial<Record<SingleSiteProduct, Level2MomentSlice>> = {};
    const availableMoments: SingleSiteProduct[] = [];

    for (const [momentKey, meta] of momentMeta.entries()) {
      const totalGates = radialCount * meta.gateCount;
      const matrix =
        meta.dataWordSize === 16
          ? new Uint16Array(totalGates)
          : new Uint8Array(totalGates);
      const maxCode = meta.dataWordSize === 16 ? 65535 : 255;
      let minRaw = maxCode + 1;
      let maxRaw = -1;

      for (let r = 0; r < radialCount; r++) {
        const m = radials[r].moments.find((item) => item.moment === momentKey);
        if (!m) continue;
        const copyLen = Math.min(m.gateCount, meta.gateCount);
        const rowOffset = r * meta.gateCount;
        const sameEncoding =
          m.scale === meta.scale &&
          m.offset === meta.offset &&
          m.dataWordSize === meta.dataWordSize;

        if (sameEncoding) {
          matrix.set(m.raw.subarray(0, copyLen), rowOffset);
          for (let g = 0; g < copyLen; g++) {
            const code = m.raw[g];
            if (code > 1) {
              if (code < minRaw) minRaw = code;
              if (code > maxRaw) maxRaw = code;
            }
          }
        } else {
          const invSrcScale = m.scale !== 0 ? 1 / m.scale : 1;
          for (let g = 0; g < copyLen; g++) {
            const srcCode = m.raw[g];
            if (srcCode <= 1) continue;
            const val = (srcCode - m.offset) * invSrcScale;
            const remapped = Math.max(
              2,
              Math.min(maxCode, Math.round(val * meta.scale + meta.offset)),
            );
            matrix[rowOffset + g] = remapped;
            if (remapped < minRaw) minRaw = remapped;
            if (remapped > maxRaw) maxRaw = remapped;
          }
        }
      }

      if (minRaw <= maxRaw) {
        const invMetaScale = meta.scale !== 0 ? 1 / meta.scale : 1;
        const vA = (minRaw - meta.offset) * invMetaScale;
        const vB = (maxRaw - meta.offset) * invMetaScale;
        const minVal = Math.min(vA, vB);
        const maxVal = Math.max(vA, vB);

        if (options?.compact16Bit && meta.dataWordSize === 16) {
          // Quantize 16-bit moment into 8-bit [2..255] linearly across [minVal..maxVal]
          // (matches 256-entry GPU color LUT precision while cutting memory by 50%)
          const span = maxVal - minVal || 1;
          const qScale = 253 / span;
          const qOffset = 2 - minVal * qScale;
          const compacted = new Uint8Array(totalGates);
          for (let i = 0; i < totalGates; i++) {
            const code = matrix[i];
            if (code <= 1) continue;
            const val = (code - meta.offset) * invMetaScale;
            compacted[i] = Math.max(
              2,
              Math.min(255, Math.round(val * qScale + qOffset)),
            );
          }
          moments[momentKey] = {
            moment: momentKey,
            gateCount: meta.gateCount,
            firstGateM: meta.firstGateM,
            gateSizeM: meta.gateSizeM,
            scale: qScale,
            offset: qOffset,
            dataWordSize: 8,
            raw: compacted,
            minVal,
            maxVal,
          };
        } else {
          moments[momentKey] = {
            moment: momentKey,
            gateCount: meta.gateCount,
            firstGateM: meta.firstGateM,
            gateSizeM: meta.gateSizeM,
            scale: meta.scale,
            offset: meta.offset,
            dataWordSize: meta.dataWordSize,
            raw: matrix,
            minVal,
            maxVal,
          };
        }
        availableMoments.push(momentKey);
      }
    }

    if (availableMoments.length > 0) {
      // Order moments nicely: REF, VEL, RHO, ZDR, SW, PHI
      const priority: SingleSiteProduct[] = ['REF', 'VEL', 'RHO', 'ZDR', 'SW', 'PHI'];
      availableMoments.sort((a, b) => priority.indexOf(a) - priority.indexOf(b));

      tilts.push({
        elevationNumber: elevNum,
        elevationDeg: Math.round((elevSum / radialCount) * 10) / 10,
        radialCount,
        azimuths,
        nyquistMs,
        moments,
        availableMoments,
      });
    }
  }

  if (tilts.length === 0) {
    throw new Error('No Message Type 31 sweeps decoded in this scan');
  }

  // Prune redundant split-cut moment copies that selectSweepForMoment never selects
  // (e.g. shorter-range REF/ZDR/RHO/PHI duplicated on the Doppler cut at the same elevation).
  const prunedTilts = pruneSplitCutDuplicates(tilts);

  return {
    stationId,
    scanKey,
    timestampMs,
    vcp,
    tilts: prunedTilts,
  };
}

function pruneSplitCutDuplicates(tilts: Level2Tilt[]): Level2Tilt[] {
  const groups: Level2Tilt[][] = [];
  for (const tilt of tilts) {
    const group = groups.find(
      (g) => Math.abs(g[0].elevationDeg - tilt.elevationDeg) < 0.18,
    );
    if (group) group.push(tilt);
    else groups.push([tilt]);
  }

  const allMoments: SingleSiteProduct[] = ['REF', 'VEL', 'RHO', 'ZDR', 'SW', 'PHI'];
  for (const group of groups) {
    if (group.length <= 1) continue;
    for (const moment of allMoments) {
      const candidates = group.filter((t) => Boolean(t.moments[moment]));
      if (candidates.length <= 1) continue;
      const winner =
        moment === 'VEL' || moment === 'SW'
          ? [...candidates].sort((a, b) => (b.nyquistMs ?? 0) - (a.nyquistMs ?? 0))[0]
          : [...candidates].sort(
              (a, b) =>
                (b.moments[moment]?.gateCount ?? 0) -
                (a.moments[moment]?.gateCount ?? 0),
            )[0];
      for (const tilt of candidates) {
        if (tilt !== winner) {
          delete tilt.moments[moment];
          tilt.availableMoments = tilt.availableMoments.filter((m) => m !== moment);
        }
      }
    }
  }

  return tilts.filter((t) => t.availableMoments.length > 0);
}

/**
 * Returns deduplicated elevation angles present in a volume scan (combining WSR-88D split-cuts
 * that scan the same elevation angle twice for Surveillance REF/Dual-Pol vs Doppler VEL/SW).
 */
export function getUniqueElevations(volume: Level2Volume): number[] {
  const seen: number[] = [];
  for (const t of volume.tilts) {
    const rounded = Math.round(t.elevationDeg * 10) / 10;
    if (!seen.some((e) => Math.abs(e - rounded) < 0.18)) {
      seen.push(rounded);
    }
  }
  return seen.sort((a, b) => a - b);
}

/**
 * Maps a user-facing product (including derived Storm-Relative Velocity `SRV`)
 * to the underlying raw NEXRAD Level II binary moment stored in each tilt.
 */
export function resolveRawMoment(moment: SingleSiteProduct): SingleSiteProduct {
  return moment === 'SRV' ? 'VEL' : moment;
}

/**
 * Resolves the best sweep in a volume for a requested elevation angle and radar moment.
 * Handles split-cuts cleanly (e.g., prefers the high-Nyquist Doppler cut for VEL/SRV/SW and the
 * long-range Surveillance cut for REF/RHO/ZDR/PHI at the same elevation angle).
 */
export function selectSweepForMoment(
  volume: Level2Volume,
  targetElevDeg: number,
  moment: SingleSiteProduct,
): Level2Tilt | null {
  const safeTarget = Number.isFinite(targetElevDeg) ? targetElevDeg : 0.5;
  const rawMoment = resolveRawMoment(moment);
  const candidates = volume.tilts.filter((t) => Boolean(t.moments[rawMoment]));
  if (candidates.length === 0) return volume.tilts[0] ?? null;

  // Find candidates near target elevation angle
  const near = candidates.filter((t) => Math.abs(t.elevationDeg - safeTarget) < 0.28);
  const pool = near.length > 0 ? near : candidates;

  if (rawMoment === 'VEL' || rawMoment === 'SW') {
    // Prefer higher Nyquist velocity (Doppler cut), then closest elevation
    return [...pool].sort((a, b) => {
      const eDiff =
        Math.abs(a.elevationDeg - safeTarget) -
        Math.abs(b.elevationDeg - safeTarget);
      if (Math.abs(eDiff) > 0.25) return eDiff;
      return (b.nyquistMs ?? 0) - (a.nyquistMs ?? 0);
    })[0];
  }

  // For REF / RHO / ZDR / PHI: prefer closest elevation, then larger gate count (long-range cut)
  return [...pool].sort((a, b) => {
    const eDiff =
      Math.abs(a.elevationDeg - safeTarget) -
      Math.abs(b.elevationDeg - safeTarget);
    if (Math.abs(eDiff) > 0.25) return eDiff;
    const ga = a.moments[rawMoment]?.gateCount ?? 0;
    const gb = b.moments[rawMoment]?.gateCount ?? 0;
    return gb - ga;
  })[0];
}

function parseLdmBlock(
  blockBytes: Uint8Array,
  radialsByElev: Map<number, RawRadial[]>,
  maxElevationDeg?: number,
): number | null {
  const view = new DataView(
    blockBytes.buffer,
    blockBytes.byteOffset,
    blockBytes.byteLength,
  );
  let pos = 0;
  let foundVcp: number | null = null;

  while (pos + 28 <= blockBytes.length) {
    // 12-byte CTM header + 16-byte Message Header
    const msgSizeHalfwords = view.getUint16(pos + 12, false);
    const msgType = view.getUint8(pos + 15);

    if (msgType === 31) {
      const totalBytes = 12 + msgSizeHalfwords * 2;
      if (totalBytes < 60 || pos + totalBytes > blockBytes.length) {
        break;
      }

      const payloadBase = pos + 28;
      const azimuthDeg = view.getFloat32(payloadBase + 12, false);
      const elevationNumber = view.getUint8(payloadBase + 22);
      const elevationDeg = view.getFloat32(payloadBase + 24, false);
      const blockCount = view.getUint16(payloadBase + 30, false);

      // Skip high-angle tilts early when parsing compact loop/mobile volumes
      if (
        maxElevationDeg !== undefined &&
        Number.isFinite(elevationDeg) &&
        elevationDeg > maxElevationDeg + 0.35
      ) {
        pos += totalBytes;
        continue;
      }

      let nyquistMs: number | null = null;
      const moments: RawRadialMoment[] = [];

      const safeBlockCount = Math.min(blockCount, 12);
      for (let b = 0; b < safeBlockCount; b++) {
        const ptrPos = payloadBase + 32 + b * 4;
        if (ptrPos + 4 > pos + totalBytes) break;
        const relPtr = view.getUint32(ptrPos, false);
        const blockOff = payloadBase + relPtr;
        if (blockOff + 28 > pos + totalBytes) continue;

        const blockType = String.fromCharCode(view.getUint8(blockOff));
        const blockName = readAscii(view, blockOff + 1, 3).trim();

        if (blockType === 'R' && blockName === 'VOL' && blockOff + 42 <= pos + totalBytes) {
          const vcpVal = view.getUint16(blockOff + 40, false);
          if (vcpVal > 0 && vcpVal < 1000) foundVcp = vcpVal;
        } else if (blockType === 'R' && blockName === 'RAD' && blockOff + 18 <= pos + totalBytes) {
          const nyqRaw = view.getInt16(blockOff + 16, false);
          if (nyqRaw > 0 && nyqRaw < 32000) nyquistMs = nyqRaw * 0.01;
        } else if (blockType === 'D' && SUPPORTED_MOMENTS.has(blockName as SingleSiteProduct)) {
          const momentKey = blockName as SingleSiteProduct;
          const gateCount = view.getUint16(blockOff + 8, false);
          const firstGateM = view.getUint16(blockOff + 10, false);
          const gateSizeM = view.getUint16(blockOff + 12, false);
          const dataWordSize = view.getUint8(blockOff + 19);
          const scale = view.getFloat32(blockOff + 20, false);
          const offset = view.getFloat32(blockOff + 24, false);

          if (
            gateCount === 0 ||
            gateCount > MAX_GATES_PER_RADIAL ||
            gateSizeM === 0 ||
            (dataWordSize !== 8 && dataWordSize !== 16) ||
            !Number.isFinite(scale) ||
            scale === 0 ||
            !Number.isFinite(offset)
          ) {
            continue;
          }
          const bytesPerGate = dataWordSize === 16 ? 2 : 1;
          const dataStart = blockOff + 28;
          if (dataStart + gateCount * bytesPerGate > pos + totalBytes) continue;

          let raw: Uint8Array | Uint16Array;
          if (dataWordSize === 8) {
            raw = blockBytes.slice(dataStart, dataStart + gateCount);
          } else {
            const u16 = new Uint16Array(gateCount);
            for (let g = 0; g < gateCount; g++) {
              u16[g] = view.getUint16(dataStart + g * 2, false);
            }
            raw = u16;
          }

          moments.push({
            moment: momentKey,
            gateCount,
            firstGateM,
            gateSizeM,
            scale,
            offset,
            dataWordSize: dataWordSize as 8 | 16,
            raw,
          });
        }
      }

      if (
        moments.length > 0 &&
        Number.isFinite(azimuthDeg) &&
        Number.isFinite(elevationDeg) &&
        elevationDeg >= -5 &&
        elevationDeg <= 90 &&
        elevationNumber > 0
      ) {
        let list = radialsByElev.get(elevationNumber);
        if (!list) {
          list = [];
          radialsByElev.set(elevationNumber, list);
        }
        if (list.length < MAX_RADIALS_PER_ELEV) {
          list.push({
            azimuthDeg: ((azimuthDeg % 360) + 360) % 360,
            elevationNumber,
            elevationDeg,
            nyquistMs,
            moments,
          });
        }
      }

      pos += totalBytes;
    } else if (msgType === 0 && msgSizeHalfwords === 0) {
      // Padding frame in metadata block
      pos += 2432;
    } else {
      // Legacy fixed-size 2432-byte messages (Msg 1, 2, 3, 5, 13, 15, 18)
      pos += 2432;
    }
  }

  return foundVcp;
}
