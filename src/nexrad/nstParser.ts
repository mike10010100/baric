import { fetchWithTimeout } from '../utils/fetchWithTimeout';

const NST_S3_BASE = 'https://unidata-nexrad-level3.s3.amazonaws.com';
const NST_CACHE_TTL_MS = 4 * 60 * 1000;
const MAX_NST_CACHE = 80;
const EARTH_RADIUS_KM = 6371.0088;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export interface NstForecastStop {
  minutes: number;
  coord: [number, number]; // [lon, lat]
}

export interface NstCellTrack {
  stormId: string;
  currentCoord: [number, number]; // [lon, lat]
  /** Historical observed centroid trail ordered oldest -> ... -> current (empty if NEW / 0 past scans). */
  pastTrack: Array<[number, number]>;
  /** Strictly past centroid markers (excluding current position), ordered oldest -> newest. */
  pastPoints: Array<[number, number]>;
  /** Published WSR-88D SCIT forecast stops (+15, +30, +45, +60m); 0..4 stops depending on error threshold. */
  forecastPoints: NstForecastStop[];
  isNew: boolean;
  fcstErrNm: number | null;
  meanErrNm: number | null;
}

export interface ParsedNstProduct {
  radarLat: number;
  radarLon: number;
  cellsByStormId: Map<string, NstCellTrack>;
}

function radarOffsetKmToLonLat(
  radarLat: number,
  radarLon: number,
  xKm: number,
  yKm: number,
): [number, number] {
  const distKm = Math.hypot(xKm, yKm);
  if (!Number.isFinite(distKm) || distKm < 0.001) {
    return [radarLon, radarLat];
  }
  const bearingDeg = (((Math.atan2(xKm, yKm) * RAD2DEG) % 360) + 360) % 360;
  const ang = distKm / EARTH_RADIUS_KM;
  const brng = bearingDeg * DEG2RAD;
  const lat1 = radarLat * DEG2RAD;
  const lon1 = radarLon * DEG2RAD;
  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAng = Math.sin(ang);
  const cosAng = Math.cos(ang);
  const lat2 = Math.asin(
    Math.max(-1, Math.min(1, sinLat1 * cosAng + cosLat1 * sinAng * Math.cos(brng))),
  );
  const lon2 =
    lon1 + Math.atan2(Math.sin(brng) * sinAng * cosLat1, cosAng - sinLat1 * Math.sin(lat2));
  const normLon = ((((lon2 * RAD2DEG + 540) % 360) + 360) % 360) - 180;
  return [normLon, lat2 * RAD2DEG];
}

function findWmoPayloadStart(bytes: Uint8Array): number {
  let crlfCount = 0;
  const scanLimit = Math.min(bytes.length - 3, 128);
  for (let i = 0; i <= scanLimit; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0d && bytes[i + 2] === 0x0a) {
      crlfCount++;
      if (crlfCount === 2) return i + 3;
      i += 2;
    }
  }
  return 0;
}

function readAsciiRun(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function extractNestedScitCoords(
  view: DataView,
  start: number,
  end: number,
): { vectors: Array<[number, number]>; symbols: Array<[number, number]> } {
  const vectors: Array<[number, number]> = [];
  const symbols: Array<[number, number]> = [];
  let pos = start;

  while (pos + 4 <= end) {
    const subCode = view.getUint16(pos, false);
    const subLen = view.getUint16(pos + 2, false);
    const dataStart = pos + 4;
    const dataEnd = Math.min(end, dataStart + subLen);

    if (subCode === 6) {
      for (let k = dataStart; k + 4 <= dataEnd; k += 4) {
        vectors.push([view.getInt16(k, false) / 4, view.getInt16(k + 2, false) / 4]);
      }
    } else if (subCode === 2 && dataStart + 4 <= dataEnd) {
      symbols.push([view.getInt16(dataStart, false) / 4, view.getInt16(dataStart + 2, false) / 4]);
    }
    pos = dataStart + subLen;
  }

  return { vectors, symbols };
}

function applyPastPacket(
  cell: NstCellTrack,
  radarLat: number,
  radarLon: number,
  nested: { vectors: Array<[number, number]>; symbols: Array<[number, number]> },
): void {
  // Linked vector runs [current, past1, past2, ..., oldest]; reverse to oldest -> ... -> current
  if (nested.vectors.length >= 2) {
    const ordered = nested.vectors
      .toReversed()
      .map(([x, y]) => radarOffsetKmToLonLat(radarLat, radarLon, x, y));
    cell.pastTrack = ordered;
    cell.pastPoints = ordered.slice(0, -1);
    return;
  }
  if (nested.symbols.length > 0) {
    const pts = nested.symbols
      .toReversed()
      .map(([x, y]) => radarOffsetKmToLonLat(radarLat, radarLon, x, y));
    cell.pastPoints = pts;
    cell.pastTrack = [...pts, cell.currentCoord];
  }
}

function applyForecastPacket(
  cell: NstCellTrack,
  radarLat: number,
  radarLon: number,
  nested: { vectors: Array<[number, number]>; symbols: Array<[number, number]> },
): void {
  const rawPts = nested.symbols.length > 0 ? nested.symbols : nested.vectors.slice(1);
  const stops: NstForecastStop[] = [];
  const maxStops = Math.min(4, rawPts.length);
  for (let i = 0; i < maxStops; i++) {
    const [x, y] = rawPts[i];
    stops.push({
      minutes: (i + 1) * 15,
      coord: radarOffsetKmToLonLat(radarLat, radarLon, x, y),
    });
  }
  cell.forecastPoints = stops;
}

function ensureCellTrack(
  map: Map<string, NstCellTrack>,
  stormId: string,
  coord: [number, number],
): NstCellTrack {
  const existing = map.get(stormId);
  if (existing) return existing;
  const created: NstCellTrack = {
    stormId,
    currentCoord: coord,
    pastTrack: [],
    pastPoints: [],
    forecastPoints: [],
    isNew: false,
    fcstErrNm: null,
    meanErrNm: null,
  };
  map.set(stormId, created);
  return created;
}

function parseSymbologyLayer(
  view: DataView,
  bytes: Uint8Array,
  start: number,
  end: number,
  radarLat: number,
  radarLon: number,
  cells: Map<string, NstCellTrack>,
): void {
  let pos = start;
  let activeCell: NstCellTrack | null = null;

  while (pos + 4 <= end) {
    const pcode = view.getUint16(pos, false);
    const plen = view.getUint16(pos + 2, false);
    const dataStart = pos + 4;
    const dataEnd = Math.min(end, dataStart + plen);

    if (pcode === 15 && dataStart + 6 <= dataEnd) {
      const xKm = view.getInt16(dataStart, false) / 4;
      const yKm = view.getInt16(dataStart + 2, false) / 4;
      const stormId = readAsciiRun(bytes, dataStart + 4, 2)
        .trim()
        .toUpperCase();
      if (stormId) {
        activeCell = ensureCellTrack(
          cells,
          stormId,
          radarOffsetKmToLonLat(radarLat, radarLon, xKm, yKm),
        );
      }
    } else if (pcode === 23 && activeCell) {
      applyPastPacket(
        activeCell,
        radarLat,
        radarLon,
        extractNestedScitCoords(view, dataStart, dataEnd),
      );
    } else if (pcode === 24 && activeCell) {
      applyForecastPacket(
        activeCell,
        radarLat,
        radarLon,
        extractNestedScitCoords(view, dataStart, dataEnd),
      );
    }

    pos = dataStart + plen;
  }
}

function parseSymbologyBlock(
  view: DataView,
  bytes: Uint8Array,
  blockStart: number,
  radarLat: number,
  radarLon: number,
): Map<string, NstCellTrack> {
  const cells = new Map<string, NstCellTrack>();
  if (blockStart + 10 > bytes.length) return cells;
  if (view.getInt16(blockStart, false) !== -1 || view.getUint16(blockStart + 2, false) !== 1) {
    return cells;
  }
  const numLayers = view.getUint16(blockStart + 8, false);
  let pos = blockStart + 10;

  for (let layer = 0; layer < numLayers && pos + 6 <= bytes.length; layer++) {
    const layerLen = view.getUint32(pos + 2, false);
    const layerStart = pos + 6;
    const layerEnd = Math.min(bytes.length, layerStart + layerLen);
    parseSymbologyLayer(view, bytes, layerStart, layerEnd, radarLat, radarLon, cells);
    pos = layerEnd;
  }

  return cells;
}

const TABULAR_STORM_ROW_RE =
  /^\s*([A-Z0-9]{2})\s+\d+\/\s*\d+\s+(NEW|\d+\/\s*\d+)\s+.+?\s+(\d+\.\d)\/\s*(\d+\.\d)\s*$/;

function decodePrintableAsciiLines(bytes: Uint8Array, start: number): string[] {
  let ascii = '';
  for (let i = start; i < bytes.length; i++) {
    const b = bytes[i];
    ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '\n';
  }
  return ascii.split('\n');
}

function applyTabularStormRow(rawLine: string, cells: Map<string, NstCellTrack>): void {
  const line = rawLine.startsWith('P ') ? rawLine.slice(1) : rawLine;
  const match = TABULAR_STORM_ROW_RE.exec(line);
  if (!match) return;
  const cell = cells.get(match[1].toUpperCase());
  if (!cell) return;
  const isNew = match[2] === 'NEW';
  const fcstErr = Number(match[3]);
  const meanErr = Number(match[4]);
  cell.isNew = isNew;
  if (Number.isFinite(fcstErr) && (!isNew || fcstErr > 0)) {
    cell.fcstErrNm = fcstErr;
  }
  if (Number.isFinite(meanErr) && (!isNew || meanErr > 0)) {
    cell.meanErrNm = meanErr;
  }
}

function parseTabularErrors(
  bytes: Uint8Array,
  tabStart: number,
  cells: Map<string, NstCellTrack>,
): void {
  if (tabStart <= 0 || tabStart >= bytes.length) return;
  for (const rawLine of decodePrintableAsciiLines(bytes, tabStart)) {
    applyTabularStormRow(rawLine, cells);
  }
}

/**
 * Pure-TypeScript decoder for NOAA NEXRAD Level III Product 58 (NST / Storm Tracking Information).
 * Extracts SCIT observed curved past tracks (Packet 23), variable 0–4 forecast stops out to 60 min
 * (Packet 24), NEW-cell flags, and Tabular FCST/MEAN forecast errors (NM).
 */
export function parseNstBuffer(buffer: ArrayBuffer): ParsedNstProduct | null {
  const bytes = new Uint8Array(buffer);
  const msgStart = findWmoPayloadStart(bytes);
  if (msgStart + 120 > bytes.length) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const msgCode = view.getUint16(msgStart, false);
  if (msgCode !== 58) return null;

  const radarLat = view.getInt32(msgStart + 20, false) / 1000;
  const radarLon = view.getInt32(msgStart + 24, false) / 1000;
  if (!Number.isFinite(radarLat) || !Number.isFinite(radarLon) || Math.abs(radarLat) > 90) {
    return null;
  }

  const symOffBytes = view.getUint32(msgStart + 108, false) * 2;
  const tabOffBytes = view.getUint32(msgStart + 116, false) * 2;
  const cellsByStormId =
    symOffBytes > 0
      ? parseSymbologyBlock(view, bytes, msgStart + symOffBytes, radarLat, radarLon)
      : new Map<string, NstCellTrack>();

  if (tabOffBytes > 0) {
    parseTabularErrors(bytes, msgStart + tabOffBytes, cellsByStormId);
  }

  // Flag cells with zero past AND zero forecast stops as NEW if tabular block omitted them
  for (const cell of cellsByStormId.values()) {
    if (cell.pastPoints.length === 0 && cell.forecastPoints.length === 0) {
      cell.isNew = true;
    }
  }

  return { radarLat, radarLon, cellsByStormId };
}

/** Converts an IEM ISO timestamp (`2026-12-27T02:26:39Z`) into Unidata Level III S3 key suffix (`2026_12_27_02_26_39`). */
export function formatNstKeyTimestamp(validIso: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(validIso.trim());
  if (!m) return null;
  return `${m[1]}_${m[2]}_${m[3]}_${m[4]}_${m[5]}_${m[6]}`;
}

interface NstCacheEntry {
  fetchedAtMs: number;
  product: ParsedNstProduct | null;
}

const nstCache = new Map<string, NstCacheEntry>();
const nstInflight = new Map<string, Promise<ParsedNstProduct | null>>();

function pruneNstCache(): void {
  while (nstCache.size > MAX_NST_CACHE) {
    const oldestKey = nstCache.keys().next().value;
    if (oldestKey === undefined) break;
    nstCache.delete(oldestKey);
  }
}

async function fetchLatestKeyForHour(
  site3: string,
  tsMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const d = new Date(tsMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const prefix = `${site3}_NST_${yyyy}_${mm}_${dd}_${hh}`;
  const res = await fetchWithTimeout(
    `${NST_S3_BASE}/?list-type=2&prefix=${encodeURIComponent(prefix)}&max-keys=30`,
    { signal },
    3500,
  ).catch(() => null);
  if (!res?.ok) return null;
  const xml = await res.text();
  const keys: string[] = [];
  const re = /<Key>([^<]+)<\/Key>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    keys.push(m[1]);
  }
  if (keys.length === 0) return null;
  keys.sort();
  return keys[keys.length - 1];
}

async function fetchLatestNstKeyByHourPrefix(
  site3: string,
  validMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const candidateHours = [validMs];
  if (new Date(validMs).getUTCMinutes() < 12) {
    candidateHours.push(validMs - 3600_000);
  }
  const results = await Promise.all(
    candidateHours.map((tsMs) => fetchLatestKeyForHour(site3, tsMs, signal)),
  );
  return results.find((k): k is string => k !== null) ?? null;
}

async function fetchSingleRadarNst(
  site3: string,
  validIso: string,
  signal?: AbortSignal,
): Promise<ParsedNstProduct | null> {
  const keyTs = formatNstKeyTimestamp(validIso);
  if (keyTs) {
    const directRes = await fetchWithTimeout(
      `${NST_S3_BASE}/${site3}_NST_${keyTs}`,
      { signal },
      3500,
    ).catch(() => null);
    if (directRes?.ok) {
      const buf = await directRes.arrayBuffer();
      return parseNstBuffer(buf);
    }
  }

  const parsedMs = Date.parse(validIso);
  const validMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
  const latestKey = await fetchLatestNstKeyByHourPrefix(site3, validMs, signal);
  if (!latestKey) return null;

  const fallbackRes = await fetchWithTimeout(`${NST_S3_BASE}/${latestKey}`, { signal }, 3500).catch(
    () => null,
  );
  if (!fallbackRes?.ok) return null;
  const buf = await fallbackRes.arrayBuffer();
  return parseNstBuffer(buf);
}

/**
 * Fetches and caches live NEXRAD Level III Product 58 (`NST`) tracks directly from Unidata S3
 * (`Access-Control-Allow-Origin: *`) for a list of active 3-letter NEXRAD sites.
 */
export async function fetchNstTracksForSites(
  siteRequests: Array<{ nexrad: string; validIso: string }>,
  signal?: AbortSignal,
): Promise<Map<string, ParsedNstProduct>> {
  const out = new Map<string, ParsedNstProduct>();
  const now = Date.now();

  const tasks = siteRequests.map(async ({ nexrad, validIso }) => {
    const site3 = nexrad.trim().toUpperCase();
    const cacheKey = `${site3}|${validIso}`;
    const cached = nstCache.get(cacheKey);
    if (cached && now - cached.fetchedAtMs < NST_CACHE_TTL_MS) {
      if (cached.product) out.set(site3, cached.product);
      return;
    }

    let job = nstInflight.get(cacheKey);
    if (!job) {
      job = fetchSingleRadarNst(site3, validIso, signal)
        .then((product) => {
          nstCache.set(cacheKey, { fetchedAtMs: Date.now(), product });
          pruneNstCache();
          return product;
        })
        .catch(() => null)
        .finally(() => {
          if (nstInflight.get(cacheKey) === job) nstInflight.delete(cacheKey);
        });
      nstInflight.set(cacheKey, job);
    }

    const product = await job;
    if (product) out.set(site3, product);
  });

  await Promise.allSettled(tasks);
  return out;
}
