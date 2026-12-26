import type { CachedTilePresence } from '../providers/tileHarmonizer';

export interface LodTileCoord {
  z: number;
  x: number;
  y: number;
  /**
   * Source radar tile in RAM supplying pixels for `(z, x, y)`.
   * Usually equals `(z, x, y)`; equals a coarser cached ancestor `(srcZ < z)` when a coarse
   * far-horizon tile splits around finer native-zoom siblings so foreground tiles are NEVER
   * demoted mid-pitch and far-horizon quadrants never leave rectangular holes.
   */
  srcZ: number;
  srcX: number;
  srcY: number;
}

export interface ViewportLodInput {
  cached: CachedTilePresence[];
  zoom: number;
  pitch: number;
  bounds: {
    west: number;
    south: number;
    east: number;
    north: number;
  };
  center: {
    lat: number;
    lng: number;
  };
  maxTiles?: number;
}

/**
 * Smooth, continuous pitch/zoom-adaptive viewport margin in degrees (zero step jump at 42°!)
 * so high-pitch 3D Globe corners never clip while pitch sweeps stay completely glitch-free.
 */
export function computeSmoothPitchMarginDeg(zoom: number, pitch: number): number {
  const safeZoom = Number.isFinite(zoom) ? zoom : 4;
  const safePitch = Number.isFinite(pitch) ? pitch : 0;
  const pitchT = Math.max(0, Math.min(1, (safePitch - 15) / 50));
  const pitchFactor = 0.32 + pitchT * 0.28; // smoothly 0.32 -> 0.60 across 15°..65°
  return Math.max(2.2, (360 / 2 ** Math.max(2, Math.floor(safeZoom))) * pitchFactor);
}

/**
 * Computes a camera-zoom-locked physical smoothing radius in Mercator [0..1] units so
 * adjacent multi-zoom LOD tiles (e.g. z=4 next to z=5 or z=6) and zoom transitions apply
 * the exact same physical blur width & analytical normal scale (eliminating 2× shape/height
 * pops across LOD boundaries).
 */
export function computeWorldSmoothMerc(zoom: number): number {
  const safeZoom = Number.isFinite(zoom) ? Math.max(0, Math.min(22, zoom)) : 4;
  return (1 / 2 ** safeZoom) * 0.0155;
}

/**
 * Builds a non-overlapping, hole-free, mathematically pitch-invariant multi-zoom LOD tile
 * partition covering the pitched 3D frustum straight from cached tiles in RAM.
 *
 * Key stability invariants:
 * 1. `baseZ = floor(zoom) - 1` matches MapLibre's `tileSize: 1024` native center tile zoom,
 *    and `maxAllowedZ = min(8, floor(zoom) + 1)` prevents stale `z+2` tiles left in RAM from
 *    earlier zoom-ins from ever hijacking a zoomed-out camera.
 * 2. Smooth continuous `degMargin` eliminates step discontinuities while pitching.
 * 3. Quadtree split decisions depend ONLY on cached tile presence, `baseZ`, and `maxAllowedZ` —
 *    NEVER on `pitch` or `bounds`! Viewport bounds only visibility-cull off-screen branches:
 *    - Below native `baseZ` (`z < baseZ`): always splits toward cached finer descendants, with
 *      uncached sibling quadrants sampling their cached ancestor via `srcZ/srcX/srcY`
 *      (`u_fieldSubRect`) so arriving far-horizon coarse tiles NEVER demote center tiles!
 *    - At or above native `baseZ` (`z >= baseZ`): only splits a covered tile into `z+1` when
 *      ALL 4 child subtrees are strictly covered in RAM — so tilting 0° -> 75° after heavy
 *      panning/zooming produces ZERO LOD ping-pong!
 */
export function selectStableLodTiles(input: ViewportLodInput): LodTileCoord[] {
  const { cached, zoom, pitch, bounds, center, maxTiles = 96 } = input;
  if (
    cached.length === 0 ||
    maxTiles <= 0 ||
    !Number.isFinite(zoom) ||
    !Number.isFinite(pitch) ||
    !Number.isFinite(bounds.west) ||
    !Number.isFinite(bounds.east) ||
    !Number.isFinite(bounds.south) ||
    !Number.isFinite(bounds.north) ||
    !Number.isFinite(center.lat) ||
    !Number.isFinite(center.lng)
  ) {
    return [];
  }

  const fullWrap = bounds.east - bounds.west >= 355;
  const degMargin = computeSmoothPitchMarginDeg(zoom, pitch);
  const north = Math.min(84.8, bounds.north + degMargin);
  const south = Math.max(-84.8, bounds.south - degMargin);
  const rawWest = bounds.west - degMargin;
  const rawEast = bounds.east + degMargin;
  const wrapShift = rawWest < -180 ? 360 : rawEast > 180 ? -360 : 0;
  const west = fullWrap ? -180 : Math.max(-180, rawWest);
  const east = fullWrap ? 180 : Math.min(180, rawEast);

  const tileIntersectsViewport = (z: number, x: number, y: number): boolean => {
    const n = 2 ** z;
    const tWest = (x / n) * 360 - 180;
    const tEast = ((x + 1) / n) * 360 - 180;
    const tNorth = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
    const tSouth = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
    if (tSouth > north || tNorth < south) return false;
    if (fullWrap) return true;
    if (tEast >= west && tWest <= east) return true;
    if (wrapShift !== 0) {
      const w2 = rawWest + wrapShift;
      const e2 = rawEast + wrapShift;
      return tEast >= w2 && tWest <= e2;
    }
    return false;
  };

  // Match MapLibre's tileSize: 1024 native center zoom & foreground ceiling
  const baseZ = Math.max(1, Math.min(8, Math.floor(zoom) - 1));
  const maxAllowedZ = Math.max(2, Math.min(8, Math.floor(zoom) + 1));
  const minAllowedZ = Math.max(1, Math.floor(zoom) - 4);

  const tileKey = (z: number, x: number, y: number) => `${z}/${x}/${y}`;
  const cachedByKey = new Map<string, CachedTilePresence>();
  const hasDescAll = new Set<string>();
  const visibleCached: CachedTilePresence[] = [];
  let minZ = 99;
  let anyNonEmptyVisible = false;

  for (let i = 0; i < cached.length; i++) {
    const t = cached[i];
    if (!Number.isInteger(t.z) || t.z > maxAllowedZ || t.z < minAllowedZ) continue;
    const maxCoord = 1 << t.z;
    if (
      !Number.isInteger(t.x) ||
      !Number.isInteger(t.y) ||
      t.x < 0 ||
      t.y < 0 ||
      t.x >= maxCoord ||
      t.y >= maxCoord
    ) {
      continue;
    }
    const k = tileKey(t.z, t.x, t.y);
    const prev = cachedByKey.get(k);
    // Prefer non-empty entry if both 256/512 or US/CA presence entries collide
    if (!prev || (prev.empty && !t.empty)) {
      cachedByKey.set(k, t);
    }
    if (t.z < minZ) minZ = t.z;

    let pz = t.z - 1;
    let px = t.x >> 1;
    let py = t.y >> 1;
    while (pz >= minAllowedZ) {
      hasDescAll.add(tileKey(pz, px, py));
      pz--;
      px >>= 1;
      py >>= 1;
    }

    if (tileIntersectsViewport(t.z, t.x, t.y)) {
      visibleCached.push(t);
      if (!t.empty) anyNonEmptyVisible = true;
    }
  }

  if (!anyNonEmptyVisible || minZ > 20) return [];

  // Pitch/bounds-independent strict coverage: every one of the 4 children must be covered in RAM
  const strictCovMemo = new Map<string, boolean>();
  const isStrictSubtreeCovered = (z: number, x: number, y: number): boolean => {
    const k = tileKey(z, x, y);
    const memo = strictCovMemo.get(k);
    if (memo !== undefined) return memo;
    if (cachedByKey.has(k)) {
      strictCovMemo.set(k, true);
      return true;
    }
    if (z >= maxAllowedZ || !hasDescAll.has(k)) {
      strictCovMemo.set(k, false);
      return false;
    }
    const cz = z + 1;
    const cx0 = x * 2;
    const cy0 = y * 2;
    for (let dy = 0; dy <= 1; dy++) {
      for (let dx = 0; dx <= 1; dx++) {
        if (!isStrictSubtreeCovered(cz, cx0 + dx, cy0 + dy)) {
          strictCovMemo.set(k, false);
          return false;
        }
      }
    }
    strictCovMemo.set(k, true);
    return true;
  };

  // Every visible tile's ancestor at `minZ` forms the exact set of disjoint roots to traverse
  const rootKeys = new Set<string>();
  for (let i = 0; i < visibleCached.length; i++) {
    const t = visibleCached[i];
    const shift = t.z - minZ;
    rootKeys.add(tileKey(minZ, t.x >> shift, t.y >> shift));
  }

  const result: LodTileCoord[] = [];
  const emitSubtree = (
    z: number,
    x: number,
    y: number,
    anc: CachedTilePresence | null,
  ) => {
    if (!tileIntersectsViewport(z, x, y)) return;

    const k = tileKey(z, x, y);
    const selfEntry = cachedByKey.get(k) ?? null;
    const curAnc = selfEntry ?? anc;
    const hasChild = z < maxAllowedZ && hasDescAll.has(k);

    if (hasChild) {
      let shouldSplit = false;
      if (!curAnc || z < baseZ) {
        shouldSplit = true;
      } else {
        const cz = z + 1;
        const cx0 = x * 2;
        const cy0 = y * 2;
        shouldSplit =
          isStrictSubtreeCovered(cz, cx0, cy0) &&
          isStrictSubtreeCovered(cz, cx0 + 1, cy0) &&
          isStrictSubtreeCovered(cz, cx0, cy0 + 1) &&
          isStrictSubtreeCovered(cz, cx0 + 1, cy0 + 1);
      }

      if (shouldSplit) {
        const cz = z + 1;
        const cx0 = x * 2;
        const cy0 = y * 2;
        emitSubtree(cz, cx0, cy0, curAnc);
        emitSubtree(cz, cx0 + 1, cy0, curAnc);
        emitSubtree(cz, cx0, cy0 + 1, curAnc);
        emitSubtree(cz, cx0 + 1, cy0 + 1, curAnc);
        return;
      }
    }

    if (curAnc && !curAnc.empty) {
      result.push({
        z,
        x,
        y,
        srcZ: curAnc.z,
        srcX: curAnc.x,
        srcY: curAnc.y,
      });
    }
  };

  for (const rk of rootKeys) {
    const [z, x, y] = rk.split('/').map(Number);
    emitSubtree(z, x, y, null);
  }

  const wrappedLng = ((((center.lng + 180) % 360) + 360) % 360) - 180;
  const cMercX = (wrappedLng + 180) / 360;
  const sinLat = Math.sin((Math.max(-85, Math.min(85, center.lat)) * Math.PI) / 180);
  const cMercY = 0.5 - (0.25 * Math.log((1 + sinLat) / (1 - sinLat))) / Math.PI;
  result.sort((a, b) => {
    const sa = 1 / 2 ** a.z;
    const sb = 1 / 2 ** b.z;
    let dxa = Math.abs((a.x + 0.5) * sa - cMercX);
    if (dxa > 0.5) dxa = 1 - dxa;
    let dxb = Math.abs((b.x + 0.5) * sb - cMercX);
    if (dxb > 0.5) dxb = 1 - dxb;
    const da = Math.hypot(dxa, (a.y + 0.5) * sa - cMercY);
    const db = Math.hypot(dxb, (b.y + 0.5) * sb - cMercY);
    return da - db;
  });
  if (result.length > maxTiles) {
    result.length = maxTiles;
  }

  return result;
}
