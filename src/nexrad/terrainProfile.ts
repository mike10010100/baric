import type { MeasurePoint } from '../types/radar';

export interface TerrainProfileResult {
  /** Elevation in km MSL for each cross-section column [0..cols-1] */
  elevationsKm: Float32Array;
  /** Peak ground elevation along the A -> B baseline (km MSL) */
  maxTerrainKm: number;
  /** Number of columns where mountain terrain exceeds or touches the lowest 0.5° beam */
  blockedCols: number;
}

const DEM_ZOOM = 9; // ~150 m ground resolution; a 90 km RHI line hits only 1–2 tiles!
const TILE_SIZE = 512;
const MAX_CACHED_DEM_TILES = 24;
const DEM_FETCH_TIMEOUT_MS = 12_000;

interface DecodedDemTile {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const demTileCache = new Map<string, DecodedDemTile>();
const inflightTiles = new Map<string, Promise<DecodedDemTile | null>>();
let demOffscreenCanvas: OffscreenCanvas | null = null;
let demOffscreenCtx: OffscreenCanvasRenderingContext2D | null = null;

function decodeBitmapToImageData(bmp: ImageBitmap): ImageData | null {
  if (bmp.width <= 0 || bmp.height <= 0) return null;
  if (typeof OffscreenCanvas !== 'undefined') {
    if (!demOffscreenCanvas || demOffscreenCanvas.width !== bmp.width || demOffscreenCanvas.height !== bmp.height) {
      demOffscreenCanvas = new OffscreenCanvas(bmp.width, bmp.height);
      demOffscreenCtx = demOffscreenCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!demOffscreenCtx) return null;
    demOffscreenCtx.clearRect(0, 0, bmp.width, bmp.height);
    demOffscreenCtx.drawImage(bmp, 0, 0);
    return demOffscreenCtx.getImageData(0, 0, bmp.width, bmp.height);
  }
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, bmp.width, bmp.height);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function lngLatToTilePixel(
  lon: number,
  lat: number,
  z: number,
): { tx: number; ty: number; px: number; py: number } {
  const n = 2 ** z;
  const clampedLat = Math.max(-85, Math.min(85, lat));
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (clampedLat * Math.PI) / 180;
  const yFloat =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  const tx = ((Math.floor(xFloat) % n) + n) % n;
  const ty = Math.max(0, Math.min(n - 1, Math.floor(yFloat)));
  const px = Math.max(0, Math.min(TILE_SIZE - 1, Math.floor((xFloat - Math.floor(xFloat)) * TILE_SIZE)));
  const py = Math.max(0, Math.min(TILE_SIZE - 1, Math.floor((yFloat - Math.floor(yFloat)) * TILE_SIZE)));
  return { tx, ty, px, py };
}

async function fetchDemTile(
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<DecodedDemTile | null> {
  const key = `${z}/${x}/${y}`;
  const cached = demTileCache.get(key);
  if (cached) {
    demTileCache.delete(key);
    demTileCache.set(key, cached);
    return cached;
  }

  let promise = inflightTiles.get(key);
  if (!promise) {
    promise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DOMException('DEM tile timeout', 'TimeoutError')),
        DEM_FETCH_TIMEOUT_MS,
      );
      let bmp: ImageBitmap | null = null;
      try {
        const res = await fetch(
          `https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`,
          { mode: 'cors', signal: controller.signal },
        );
        if (!res.ok) return null;
        const blob = await res.blob();
        bmp = await createImageBitmap(blob);
        const img = decodeBitmapToImageData(bmp);
        if (!img || img.width <= 0 || img.height <= 0) return null;

        const tile: DecodedDemTile = {
          width: img.width,
          height: img.height,
          data: img.data,
        };
        demTileCache.set(key, tile);
        while (demTileCache.size > MAX_CACHED_DEM_TILES) {
          const oldest = demTileCache.keys().next().value;
          if (!oldest || oldest === key) break;
          demTileCache.delete(oldest);
        }
        return tile;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        bmp?.close();
        inflightTiles.delete(key);
      }
    })();
    inflightTiles.set(key, promise);
  }

  const tile = await promise;
  if (signal?.aborted) return null;
  return tile;
}

/**
 * Samples real Terrarium RGB elevation (meters MSL) along every column of an RHI vertical
 * cross-section using Mapterhorn's free CORS-enabled DEM tiles, showing mountain ridges
 * and actual radar beam blockage directly beneath the 0.5° beam.
 */
export async function fetchTerrainProfileAlongCoords(
  coords: MeasurePoint[],
  lowestBeamKm?: Float32Array,
  signal?: AbortSignal,
): Promise<TerrainProfileResult | null> {
  if (coords.length === 0) return null;

  const sampleRefs = coords.map((pt) =>
    Number.isFinite(pt.lon) && Number.isFinite(pt.lat)
      ? lngLatToTilePixel(pt.lon, pt.lat, DEM_ZOOM)
      : null,
  );
  const uniqueTileKeys = new Map<string, { x: number; y: number }>();
  for (const ref of sampleRefs) {
    if (!ref) continue;
    const k = `${DEM_ZOOM}/${ref.tx}/${ref.ty}`;
    if (!uniqueTileKeys.has(k)) {
      uniqueTileKeys.set(k, { x: ref.tx, y: ref.ty });
    }
  }
  if (uniqueTileKeys.size === 0) return null;

  // Fetch all touched Mapterhorn DEM tiles in parallel (typically 1–2 tiles!)
  const tileEntries = await Promise.all(
    Array.from(uniqueTileKeys.entries()).map(async ([k, { x, y }]) => {
      const tile = await fetchDemTile(DEM_ZOOM, x, y, signal);
      return [k, tile] as const;
    }),
  );
  if (signal?.aborted) return null;

  const tiles = new Map<string, DecodedDemTile>();
  for (const [k, tile] of tileEntries) {
    if (tile) tiles.set(k, tile);
  }
  if (tiles.size === 0) return null;

  const elevationsKm = new Float32Array(coords.length);
  let maxTerrainKm = 0;
  let blockedCols = 0;

  for (let i = 0; i < coords.length; i++) {
    const ref = sampleRefs[i];
    if (!ref) continue;
    const tile = tiles.get(`${DEM_ZOOM}/${ref.tx}/${ref.ty}`);
    if (!tile || tile.width <= 0 || tile.height <= 0) continue;

    const px = Math.max(0, Math.min(tile.width - 1, Math.round((ref.px / TILE_SIZE) * tile.width)));
    const py = Math.max(0, Math.min(tile.height - 1, Math.round((ref.py / TILE_SIZE) * tile.height)));
    const off = (py * tile.width + px) * 4;
    const r = tile.data[off];
    const g = tile.data[off + 1];
    const b = tile.data[off + 2];

    // Mapzen / Mapterhorn Terrarium RGB elevation formula (meters MSL)
    const elevM = r * 256 + g + b / 256 - 32768;
    const elevKm = Math.max(0, elevM / 1000);
    elevationsKm[i] = elevKm;

    if (elevKm > maxTerrainKm) maxTerrainKm = elevKm;
    if (
      lowestBeamKm &&
      i < lowestBeamKm.length &&
      Number.isFinite(lowestBeamKm[i]) &&
      elevKm >= lowestBeamKm[i] - 0.05
    ) {
      blockedCols++;
    }
  }

  return { elevationsKm, maxTerrainKm, blockedCols };
}
