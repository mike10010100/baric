import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import type { ResolvedTheme } from '../types/radar';

const STYLE_URLS: Record<ResolvedTheme, string> = {
  dark: 'https://tiles.openfreemap.org/styles/dark',
  light: 'https://tiles.openfreemap.org/styles/positron',
};

const styleCache = new Map<ResolvedTheme, StyleSpecification>();
const inflightStyle = new Map<ResolvedTheme, Promise<StyleSpecification>>();

/**
 * Fetches OpenFreeMap vector styles and carefully re-grades land, water, coastlines,
 * borders, highways, and typography so continents, Great Lakes, and shorelines read
 * unmistakably beneath atmospheric radar layers in both dark and light modes.
 */
export async function loadBasemapStyle(theme: ResolvedTheme): Promise<StyleSpecification> {
  const cached = styleCache.get(theme);
  if (cached) return structuredClone(cached);

  let promise = inflightStyle.get(theme);
  if (!promise) {
    promise = fetchAndGradeStyle(theme);
    inflightStyle.set(theme, promise);
  }
  const graded = await promise;
  return structuredClone(graded);
}

async function fetchAndGradeStyle(theme: ResolvedTheme): Promise<StyleSpecification> {
  const res = await fetch(STYLE_URLS[theme]);
  if (!res.ok) {
    inflightStyle.delete(theme);
    throw new Error(`OpenFreeMap style HTTP ${res.status}`);
  }
  const style = (await res.json()) as StyleSpecification;

  if (Array.isArray(style.layers)) {
    let waterInsertIdx = -1;
    let waterSource = 'openmaptiles';
    let waterSourceLayer = 'water';

    for (let i = 0; i < style.layers.length; i++) {
      const layer = style.layers[i];
      const id = layer.id.toLowerCase();
      const paint = (layer.paint ?? {}) as Record<string, unknown>;

      if (theme === 'dark') {
        if (layer.type === 'background') {
          // Elevated cool charcoal-slate land — unmistakably separated from ocean navy
          paint['background-color'] = '#182233';
        } else if (id === 'water' && layer.type === 'fill') {
          paint['fill-color'] = '#060d1a';
          paint['fill-antialias'] = true;
          waterInsertIdx = i + 1;
          if ('source' in layer && typeof layer.source === 'string') {
            waterSource = layer.source;
          }
          if ('source-layer' in layer && typeof layer['source-layer'] === 'string') {
            waterSourceLayer = layer['source-layer'];
          }
        } else if (id.includes('waterway') && layer.type === 'line') {
          paint['line-color'] = '#0a162b';
        } else if (id.includes('landcover_wood') || id.includes('landuse_park')) {
          if (layer.type === 'fill') paint['fill-color'] = '#1c293c';
        } else if (id.includes('landuse_residential')) {
          if (layer.type === 'fill') paint['fill-color'] = '#1f2c40';
        } else if (id.includes('landcover_ice') || id.includes('landcover_glacier')) {
          if (layer.type === 'fill') paint['fill-color'] = '#202d42';
        } else if (id === 'building' && layer.type === 'fill') {
          paint['fill-color'] = '#1e2a3d';
          paint['fill-outline-color'] = '#27364f';
        } else if (id.includes('boundary_country') && layer.type === 'line') {
          paint['line-color'] = 'rgba(196, 218, 245, 0.56)';
        } else if (id.includes('boundary') && layer.type === 'line') {
          paint['line-color'] = 'rgba(148, 178, 216, 0.36)';
        } else if (id.includes('highway_motorway_casing') && layer.type === 'line') {
          paint['line-color'] = 'rgba(110, 142, 184, 0.48)';
        } else if (id.includes('highway_motorway_inner') && layer.type === 'line') {
          paint['line-color'] = 'rgba(148, 180, 218, 0.34)';
        } else if (id.includes('highway_major') && layer.type === 'line') {
          paint['line-color'] = 'rgba(92, 120, 158, 0.36)';
        } else if (id.includes('highway_minor') && layer.type === 'line') {
          paint['line-color'] = 'rgba(72, 95, 128, 0.28)';
        } else if (id.includes('water_name') && layer.type === 'symbol') {
          paint['text-color'] = 'rgba(126, 178, 232, 0.62)';
          paint['text-halo-color'] = 'rgba(6, 13, 26, 0.9)';
          paint['text-halo-width'] = 1.2;
        } else if (
          (id === 'place_city_large' || id === 'place_city') &&
          layer.type === 'symbol'
        ) {
          paint['text-color'] = '#dde8f6';
          paint['text-halo-color'] = 'rgba(7, 13, 25, 0.94)';
          paint['text-halo-width'] = 1.6;
        } else if (
          (id === 'place_state' || id.startsWith('place_country')) &&
          layer.type === 'symbol'
        ) {
          paint['text-color'] = '#9ab1ce';
          paint['text-halo-color'] = 'rgba(7, 13, 25, 0.88)';
          paint['text-halo-width'] = 1.4;
        } else if (id.startsWith('place_') && layer.type === 'symbol') {
          paint['text-color'] = '#b4c6dc';
          paint['text-halo-color'] = 'rgba(7, 13, 25, 0.9)';
          paint['text-halo-width'] = 1.3;
        }
      } else {
        if (layer.type === 'background') {
          paint['background-color'] = '#f4f7fb';
        } else if (id === 'water' && layer.type === 'fill') {
          // Crisp light coastal blue so oceans & lakes pop cleanly against alabaster land
          paint['fill-color'] = '#c3daf2';
          paint['fill-antialias'] = true;
          waterInsertIdx = i + 1;
          if ('source' in layer && typeof layer.source === 'string') {
            waterSource = layer.source;
          }
          if ('source-layer' in layer && typeof layer['source-layer'] === 'string') {
            waterSourceLayer = layer['source-layer'];
          }
        } else if (id.includes('waterway') && layer.type === 'line') {
          paint['line-color'] = '#aecce9';
        } else if (id.includes('boundary_2') && layer.type === 'line') {
          paint['line-color'] = 'rgba(51, 65, 85, 0.45)';
        } else if (id.includes('boundary') && layer.type === 'line') {
          paint['line-color'] = 'rgba(71, 85, 105, 0.34)';
        }
      }

      if (layer.paint) {
        layer.paint = paint;
      }
    }

    // Inject crisp vector coastline stroke right over water polygons so shorelines pop.
    // Restrict to zoom >= 4 so low-zoom globe horizon water polygons never overflow MapLibre's
    // 16-bit 65,535-vertex segment buffer at steep 3D camera pitches.
    if (waterInsertIdx !== -1) {
      const coastlineLayer: LayerSpecification = {
        id: 'baric-coastline',
        type: 'line',
        source: waterSource,
        'source-layer': waterSourceLayer,
        minzoom: 4,
        paint: {
          'line-color':
            theme === 'dark'
              ? 'rgba(130, 178, 232, 0.36)'
              : 'rgba(64, 112, 166, 0.34)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.85, 6, 1.05, 11, 1.4],
        },
      };
      style.layers.splice(waterInsertIdx, 0, coastlineLayer);
    }
  }

  styleCache.set(theme, style);
  return style;
}

/**
 * Finds the ideal MapLibre layer ID right beneath boundaries, highways, and city labels
 * so radar & satellite layers render underneath typography for studio-grade legibility.
 */
export function findRadarAnchorLayer(style: StyleSpecification): string | undefined {
  const layers = style.layers ?? [];
  for (const layer of layers) {
    const id = layer.id.toLowerCase();
    if (id === 'baric-coastline') continue;
    if (
      layer.type === 'symbol' ||
      id.includes('boundary') ||
      id.includes('admin') ||
      id.includes('label') ||
      id.includes('place')
    ) {
      return layer.id;
    }
  }
  return undefined;
}
