/**
 * Browser-direct S3 XML listing client for NOAA / Unidata NEXRAD Level II Open Data
 * (`s3://unidata-nexrad-level2`, Access-Control-Allow-Origin: *).
 * Automatically handles UTC midnight rollover by checking yesterday's prefix when needed.
 */

export interface Level2ScanRef {
  key: string;
  url: string;
  size: number;
  lastModifiedMs: number;
  timestampMs: number;
  label: string;
}

const BUCKET_URL = 'https://unidata-nexrad-level2.s3.amazonaws.com';

function utcDatePrefix(date: Date, stationId: string): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd}/${stationId.toUpperCase()}/`;
}

function parseScanTimestampFromKey(key: string, fallbackMs: number): number {
  // Format: 2026/12/24/KLOT/KLOT20261224_140201_V06
  const m = key.match(/(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/);
  if (!m) return fallbackMs;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? fallbackMs : parsed;
}

function parseS3ListXml(xml: string): Level2ScanRef[] {
  const results: Level2ScanRef[] = [];
  const itemRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;

  while ((match = itemRe.exec(xml)) !== null) {
    const body = match[1];
    const key = body.match(/<Key>([^<]+)<\/Key>/)?.[1];
    if (!key || key.endsWith('_MDM') || key.endsWith('.tar')) continue;

    const sizeStr = body.match(/<Size>(\d+)<\/Size>/)?.[1] ?? '0';
    const modStr = body.match(/<LastModified>([^<]+)<\/LastModified>/)?.[1] ?? '';
    const size = parseInt(sizeStr, 10);
    // Filter tiny corrupt stubs
    if (size < 50000) continue;

    const lastModifiedMs = Date.parse(modStr) || Date.now();
    const timestampMs = parseScanTimestampFromKey(key, lastModifiedMs);
    const d = new Date(timestampMs);
    const label = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}Z`;

    results.push({
      key,
      url: `${BUCKET_URL}/${key}`,
      size,
      lastModifiedMs,
      timestampMs,
      label,
    });
  }

  return results;
}

async function listPrefix(prefix: string, signal?: AbortSignal): Promise<Level2ScanRef[]> {
  const url = `${BUCKET_URL}/?list-type=2&prefix=${encodeURIComponent(prefix)}`;
  const res = await fetch(url, { mode: 'cors', signal });
  if (!res.ok) throw new Error(`S3 list HTTP ${res.status}`);
  const xml = await res.text();
  return parseS3ListXml(xml);
}

/**
 * Lists the most recent `limit` complete NEXRAD Level II volume scans for a WSR-88D station.
 */
export async function listRecentLevel2Scans(
  stationId: string,
  limit = 6,
  signal?: AbortSignal,
): Promise<Level2ScanRef[]> {
  const now = new Date();
  const todayPrefix = utcDatePrefix(now, stationId);
  let scans = await listPrefix(todayPrefix, signal);

  if (scans.length < limit) {
    const yesterday = new Date(now.getTime() - 86400 * 1000);
    const yPrefix = utcDatePrefix(yesterday, stationId);
    const prevScans = await listPrefix(yPrefix, signal).catch(() => []);
    scans = [...prevScans, ...scans];
  }

  scans.sort((a, b) => a.timestampMs - b.timestampMs);
  return scans.slice(-limit);
}
