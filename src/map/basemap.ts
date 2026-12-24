import type { StyleSpecification } from 'maplibre-gl';
import type { ResolvedTheme } from '../types/radar';

const STYLE_URLS: Record<ResolvedTheme, string> = {
  dark: 'https://tiles.openfreemap.org/styles/dark',
  light: 'https://tiles.openfreemap.org/styles/positron',
};

const styleCache = new Map<ResolvedTheme, StyleSpecification>();

/**
 * Fetches OpenFreeMap vector styles and subtly refines water/land/border contrast
 * so meteorological radar layers pop cleanly underneath crisp labels and highways.
 */
export async function loadBasemapStyle(theme: ResolvedTheme): Promise<StyleSpecification> {
  const cached = styleCache.get(theme);
  if (cached) return structuredClone(cached);

  const res = await fetch(STYLE_URLS[theme]);
  if (!res.ok) {
    throw new Error(`OpenFreeMap style HTTP ${res.status}`);
  }
  const style = (await res.json()) as StyleSpecification;

  if (Array.isArray(style.layers)) {
    for (const layer of style.layers) {
      const id = layer.id.toLowerCase();
      if (theme === 'dark') {
        if (layer.type === 'background' && layer.paint) {
          (layer.paint as Record<string, unknown>)['background-color'] = '#080d17';
        } else if (id.includes('water') && layer.type === 'fill' && layer.paint) {
          (layer.paint as Record<string, unknown>)['fill-color'] = '#050911';
        } else if (id.includes('boundary') && layer.type === 'line' && layer.paint) {
          (layer.paint as Record<string, unknown>)['line-color'] = 'rgba(148, 163, 184, 0.34)';
        }
      } else {
        if (layer.type === 'background' && layer.paint) {
          (layer.paint as Record<string, unknown>)['background-color'] = '#f2f5f9';
        } else if (id.includes('water') && layer.type === 'fill' && layer.paint) {
          (layer.paint as Record<string, unknown>)['fill-color'] = '#d6e4f2';
        } else if (id.includes('boundary') && layer.type === 'line' && layer.paint) {
          (layer.paint as Record<string, unknown>)['line-color'] = 'rgba(71, 85, 105, 0.35)';
        }
      }
    }
  }

  styleCache.set(theme, style);
  return structuredClone(style);
}

/**
 * Finds the ideal MapLibre layer ID right beneath major boundaries, highways, and city labels
 * so radar & satellite layers render underneath typography for studio-grade legibility.
 */
export function findRadarAnchorLayer(style: StyleSpecification): string | undefined {
  const layers = style.layers ?? [];
  // Prefer inserting right before administrative boundaries or place/city symbol labels
  for (const layer of layers) {
    const id = layer.id.toLowerCase();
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
