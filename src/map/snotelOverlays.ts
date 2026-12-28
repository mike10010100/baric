import type * as maplibregl from 'maplibre-gl';
import type { ResolvedTheme } from '../types/radar';
import { PIN_RING, SNOTEL_DOT, SNOTEL_LABEL, SNOTEL_SOURCE } from './radarMapConstants';

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

function ensureSnotelLayers(map: maplibregl.Map, theme: ResolvedTheme): void {
  const isDark = theme === 'dark';
  const beforeId = map.getLayer(PIN_RING) ? PIN_RING : undefined;

  if (!map.getSource(SNOTEL_SOURCE)) {
    map.addSource(SNOTEL_SOURCE, { type: 'geojson', data: EMPTY_FC });
  }

  if (!map.getLayer(SNOTEL_DOT)) {
    map.addLayer(
      {
        id: SNOTEL_DOT,
        type: 'circle',
        source: SNOTEL_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 5, 7, 7, 10, 8.5],
          'circle-color': ['coalesce', ['get', 'color'], '#38bdf8'],
          'circle-stroke-width': 2,
          'circle-stroke-color': isDark ? '#060d1a' : '#ffffff',
          'circle-opacity': 0.94,
        },
      },
      beforeId,
    );
  }

  if (!map.getLayer(SNOTEL_LABEL)) {
    map.addLayer(
      {
        id: SNOTEL_LABEL,
        type: 'symbol',
        source: SNOTEL_SOURCE,
        layout: {
          visibility: 'none',
          'text-field': ['get', 'label'],
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 4, 9.5, 7, 10.5, 10, 11.5],
          'text-offset': [0, 1.35],
          'text-anchor': 'top',
          'text-line-height': 1.05,
          'text-allow-overlap': false,
          'text-padding': 4,
        },
        paint: {
          'text-color': isDark ? '#f8fafc' : '#0f172a',
          'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(248, 250, 252, 0.96)',
          'text-halo-width': 2.1,
        },
      },
      beforeId,
    );
  }
}

function syncSnotelLayerStyles(
  map: maplibregl.Map,
  vis: 'visible' | 'none',
  isDark: boolean,
): void {
  if (map.getLayer(SNOTEL_DOT)) {
    map.setLayoutProperty(SNOTEL_DOT, 'visibility', vis);
    map.setPaintProperty(SNOTEL_DOT, 'circle-stroke-color', isDark ? '#060d1a' : '#ffffff');
  }
  if (map.getLayer(SNOTEL_LABEL)) {
    map.setLayoutProperty(SNOTEL_LABEL, 'visibility', vis);
    map.setPaintProperty(SNOTEL_LABEL, 'text-color', isDark ? '#f8fafc' : '#0f172a');
    map.setPaintProperty(
      SNOTEL_LABEL,
      'text-halo-color',
      isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(248, 250, 252, 0.96)',
    );
  }
}

export function applySnotelToMap(
  map: maplibregl.Map,
  geojson: GeoJSON.FeatureCollection | null,
  enabled: boolean,
  theme: ResolvedTheme,
): void {
  if (enabled) ensureSnotelLayers(map, theme);
  const src = map.getSource<maplibregl.GeoJSONSource>(SNOTEL_SOURCE);
  if (src) {
    void src.setData(enabled && geojson ? geojson : EMPTY_FC);
  }
  const hasFeatures = Boolean(geojson && geojson.features.length > 0);
  syncSnotelLayerStyles(map, enabled && hasFeatures ? 'visible' : 'none', theme === 'dark');
}
