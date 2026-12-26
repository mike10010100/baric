import type * as maplibregl from 'maplibre-gl';
import type { BasemapStyle, ResolvedTheme } from '../types/radar';

export const TERRAIN_DEM_SOURCE_ID = 'baric-terrain-dem';
export const TERRAIN_HILLSHADE_SOURCE_ID = 'baric-hillshade-dem';
export const TERRAIN_HILLSHADE_LAYER_ID = 'baric-terrain-hillshade';
export const BUILDINGS_3D_LAYER_ID = 'baric-buildings-3d';

/**
 * Free, open, CORS-enabled global Terrarium RGB DEM tiles served via Cloudflare CDN
 * (live-verified HTTP/2 200 + `access-control-allow-origin: *`).
 */
export const MAPTERHORN_DEM_TILES = ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'];

export interface World3DOptions {
  enabled: boolean;
  theme: ResolvedTheme;
  basemap?: BasemapStyle;
  exaggeration: number;
  buildings3D: boolean;
  anchorLayerId?: string;
}

/**
 * Atmospheric sky, horizon, and distance fog specification graded cleanly for Baric's
 * Dark and Light themes so the 3D Globe limb and pitched mountain horizons look cinematic
 * without washing out radar contrast.
 */
export function buildSkySpecification(theme: ResolvedTheme): maplibregl.SkySpecification {
  if (theme === 'dark') {
    return {
      'sky-color': '#030816',
      'horizon-color': '#152b4f',
      'fog-color': '#0b182e',
      'sky-horizon-blend': 0.38,
      'horizon-fog-blend': 0.3,
      'fog-ground-blend': 0.16,
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 0.85, 7, 0],
    };
  }
  return {
    'sky-color': '#78b8f2',
    'horizon-color': '#dceaf7',
    'fog-color': '#e9f2fb',
    'sky-horizon-blend': 0.4,
    'horizon-fog-blend': 0.28,
    'fog-ground-blend': 0.14,
    'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 0.78, 7, 0],
  };
}

/**
 * Finds the best insertion anchor for subtle terrain hillshade — above base land/water
 * and strictly underneath satellite clouds, radar, coastline highlights, highways, and labels.
 */
function findHillshadeAnchor(map: maplibregl.Map, radarAnchor?: string): string | undefined {
  if (map.getLayer('baric-gpu-satellite')) return 'baric-gpu-satellite';
  const layers = map.getStyle()?.layers ?? [];
  for (const l of layers) {
    if (
      l.id.startsWith('baric-comp-frame-') ||
      l.id.startsWith('baric-ca-frame-') ||
      l.id === 'baric-comp-hires' ||
      l.id === 'baric-gpu-composite' ||
      l.id === 'baric-polar-l2' ||
      l.id === 'baric-polar-l2-split' ||
      l.id === 'baric-coastline'
    ) {
      return l.id;
    }
  }
  return radarAnchor;
}

/**
 * Finds the first symbol/label layer so translucent 3D buildings rise above ground/radar
 * while staying cleanly beneath city typography and road shields.
 */
function findFirstSymbolLayer(map: maplibregl.Map): string | undefined {
  const layers = map.getStyle()?.layers ?? [];
  for (const layer of layers) {
    if (layer.type === 'symbol') return layer.id;
  }
  return undefined;
}

/**
 * Finds the OpenFreeMap vector source carrying the `building` layer so 3D city skylines
 * reuse already-loaded vector tiles with zero extra network fetches.
 */
function findBuildingVectorSource(map: maplibregl.Map): string | null {
  const layers = map.getStyle()?.layers ?? [];
  for (const layer of layers) {
    if (
      layer.id.toLowerCase() === 'building' &&
      'source' in layer &&
      typeof layer.source === 'string'
    ) {
      return layer.source;
    }
  }
  const sources = map.getStyle()?.sources ?? {};
  if ('openmaptiles' in sources) return 'openmaptiles';
  return null;
}

/**
 * Idempotently synchronizes MapLibre GL JS v6's 3D Globe projection, Mapterhorn DEM
 * 3D terrain + subtle hillshade, atmospheric sky/fog, and translucent 3D city buildings.
 * Lazily adds DEM source ONLY when 3D is turned on so 2D mode incurs zero extra network cost.
 */
export function apply3DWorldState(map: maplibregl.Map, opts: World3DOptions): void {
  if (!map.getStyle()) return;
  const { enabled, theme, basemap = 'vector', exaggeration, buildings3D, anchorLayerId } = opts;
  const safeExag = Number.isFinite(exaggeration) ? Math.max(0.5, Math.min(3.0, exaggeration)) : 1.0;
  const isSatelliteBasemap = basemap !== 'vector';
  const isDark = isSatelliteBasemap ? true : theme === 'dark';
  const skyTheme: ResolvedTheme = isSatelliteBasemap ? 'dark' : theme;
  const hillExag = isSatelliteBasemap ? (basemap === 'night' ? 0.2 : 0.24) : isDark ? 0.34 : 0.28;

  // 1. Always use MapLibre v6 Globe projection (smoothly curves into a 3D Earth when zoomed out,
  //    and transitions seamlessly to local flat perspective at metro zoom levels).
  try {
    map.setProjection({ type: 'globe' });
  } catch (err) {
    console.warn('[Baric 3D] Globe projection warning:', err);
  }

  // 2. Always apply subtle atmospheric space limb for the Globe (and full horizon fog when pitched in 3D)
  try {
    map.setSky(buildSkySpecification(skyTheme));
  } catch {
    // Graceful degradation on environments without sky support
  }

  // 3. Mapterhorn Terrarium 3D Terrain DEM (lazily initialized on first 3D activation)
  if (enabled) {
    if (!map.getSource(TERRAIN_DEM_SOURCE_ID)) {
      map.addSource(TERRAIN_DEM_SOURCE_ID, {
        type: 'raster-dem',
        tiles: MAPTERHORN_DEM_TILES,
        tileSize: 512,
        encoding: 'terrarium',
        maxzoom: 12,
        attribution: '© Mapterhorn',
      });
    }
    // Separate DEM source ID for hillshade (recommended by MapLibre for highest quality;
    // browser HTTP cache serves the exact same Mapterhorn WebP tiles with zero extra bytes).
    if (!map.getSource(TERRAIN_HILLSHADE_SOURCE_ID)) {
      map.addSource(TERRAIN_HILLSHADE_SOURCE_ID, {
        type: 'raster-dem',
        tiles: MAPTERHORN_DEM_TILES,
        tileSize: 512,
        encoding: 'terrarium',
        maxzoom: 12,
        attribution: '© Mapterhorn',
      });
    }

    // Subtle terrain relief hillshade underneath radar so mountain ridges stay legible
    if (!map.getLayer(TERRAIN_HILLSHADE_LAYER_ID)) {
      const beforeId = findHillshadeAnchor(map, anchorLayerId);
      map.addLayer(
        {
          id: TERRAIN_HILLSHADE_LAYER_ID,
          type: 'hillshade',
          source: TERRAIN_HILLSHADE_SOURCE_ID,
          layout: { visibility: 'visible' },
          paint: {
            'hillshade-exaggeration': hillExag,
            'hillshade-shadow-color': isDark ? '#030814' : '#5f7694',
            'hillshade-highlight-color': isDark ? '#4a6890' : '#ffffff',
            'hillshade-accent-color': isDark ? '#263a57' : '#8aa2bf',
            'hillshade-illumination-direction': 315,
          },
        },
        beforeId,
      );
    } else {
      map.setLayoutProperty(TERRAIN_HILLSHADE_LAYER_ID, 'visibility', 'visible');
      map.setPaintProperty(
        TERRAIN_HILLSHADE_LAYER_ID,
        'hillshade-exaggeration',
        hillExag,
      );
      map.setPaintProperty(
        TERRAIN_HILLSHADE_LAYER_ID,
        'hillshade-shadow-color',
        isDark ? '#030814' : '#5f7694',
      );
      map.setPaintProperty(
        TERRAIN_HILLSHADE_LAYER_ID,
        'hillshade-highlight-color',
        isDark ? '#4a6890' : '#ffffff',
      );
      map.setPaintProperty(
        TERRAIN_HILLSHADE_LAYER_ID,
        'hillshade-accent-color',
        isDark ? '#263a57' : '#8aa2bf',
      );
    }

    try {
      map.setTerrain({
        source: TERRAIN_DEM_SOURCE_ID,
        exaggeration: safeExag,
      });
    } catch (err) {
      console.warn('[Baric 3D] Terrain activation warning:', err);
    }
  } else {
    try {
      if (map.getTerrain()) {
        map.setTerrain(null);
      }
    } catch {
      // Ignore if style is mid-swap
    }
    if (map.getLayer(TERRAIN_HILLSHADE_LAYER_ID)) {
      map.setLayoutProperty(TERRAIN_HILLSHADE_LAYER_ID, 'visibility', 'none');
    }
  }

  // 4. Translucent 3D City Skylines (reuses OpenFreeMap vector `building` source-layer, zero extra requests)
  const showBuildings = enabled && buildings3D;
  if (showBuildings) {
    const vecSource = findBuildingVectorSource(map);
    if (vecSource) {
      const fillColor = isDark ? '#24344d' : '#c6d5e6';
      if (!map.getLayer(BUILDINGS_3D_LAYER_ID)) {
        const beforeSymbol = findFirstSymbolLayer(map);
        map.addLayer(
          {
            id: BUILDINGS_3D_LAYER_ID,
            type: 'fill-extrusion',
            source: vecSource,
            'source-layer': 'building',
            minzoom: 12.5,
            filter: ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            layout: { visibility: 'visible' },
            paint: {
              'fill-extrusion-color': fillColor,
              'fill-extrusion-height': [
                'interpolate',
                ['linear'],
                ['zoom'],
                12.5,
                0,
                13.2,
                ['coalesce', ['get', 'render_height'], ['get', 'height'], 14],
              ],
              'fill-extrusion-base': [
                'coalesce',
                ['get', 'render_min_height'],
                ['get', 'min_height'],
                0,
              ],
              'fill-extrusion-opacity': isDark ? 0.56 : 0.62,
              'fill-extrusion-vertical-gradient': true,
            },
          },
          beforeSymbol,
        );
      } else {
        map.setLayoutProperty(BUILDINGS_3D_LAYER_ID, 'visibility', 'visible');
        map.setPaintProperty(BUILDINGS_3D_LAYER_ID, 'fill-extrusion-color', fillColor);
        map.setPaintProperty(
          BUILDINGS_3D_LAYER_ID,
          'fill-extrusion-opacity',
          isDark ? 0.56 : 0.62,
        );
      }
    }
  } else if (map.getLayer(BUILDINGS_3D_LAYER_ID)) {
    map.setLayoutProperty(BUILDINGS_3D_LAYER_ID, 'visibility', 'none');
  }
}
