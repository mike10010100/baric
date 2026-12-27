import type * as maplibregl from 'maplibre-gl';
import {
  CONUS_BOUNDS,
  NOHRSC_CONUS_COORDS,
  NOHRSC_CONUS_SNOW_IMAGE_URL,
  QPE_CONUS_24H_WMS,
  QPE_CONUS_72H_WMS,
} from '../providers/precipAccum';
import type { PrecipAccumMode, ResolvedTheme } from '../types/radar';
import {
  ACCUM_LABELS_LAYER,
  ACCUM_LABELS_SOURCE,
  ACCUM_US_24H_LAYER,
  ACCUM_US_24H_SOURCE,
  ACCUM_US_72H_LAYER,
  ACCUM_US_72H_SOURCE,
  ACCUM_US_SNOW_LAYER,
  ACCUM_US_SNOW_SOURCE,
  ALERTS_FILL,
} from './radarMapConstants';

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

type ObservedAccumMode = 'qpe24' | 'qpe72' | 'snow';

function isObservedAccumMode(mode: PrecipAccumMode): mode is ObservedAccumMode {
  return mode === 'qpe24' || mode === 'qpe72' || mode === 'snow';
}

const US_RASTER_SPECS: Record<
  ObservedAccumMode,
  { sourceId: string; layerId: string; url: string; opacity: number; kind: 'raster' | 'image' }
> = {
  qpe24: {
    sourceId: ACCUM_US_24H_SOURCE,
    layerId: ACCUM_US_24H_LAYER,
    url: QPE_CONUS_24H_WMS,
    opacity: 0.62,
    kind: 'raster',
  },
  qpe72: {
    sourceId: ACCUM_US_72H_SOURCE,
    layerId: ACCUM_US_72H_LAYER,
    url: QPE_CONUS_72H_WMS,
    opacity: 0.62,
    kind: 'raster',
  },
  snow: {
    sourceId: ACCUM_US_SNOW_SOURCE,
    layerId: ACCUM_US_SNOW_LAYER,
    url: NOHRSC_CONUS_SNOW_IMAGE_URL,
    opacity: 0.68,
    kind: 'image',
  },
};

function findFirstSymbolId(map: maplibregl.Map, fallback?: string): string | undefined {
  const first = map.getStyle()?.layers?.find((l) => l.type === 'symbol');
  return first?.id ?? fallback;
}

function ensureUsRasterLayer(
  map: maplibregl.Map,
  mode: ObservedAccumMode,
  beforeId: string | undefined,
): void {
  const spec = US_RASTER_SPECS[mode];
  if (map.getSource(spec.sourceId)) return;
  if (spec.kind === 'image') {
    map.addSource(spec.sourceId, {
      type: 'image',
      url: spec.url,
      coordinates: NOHRSC_CONUS_COORDS,
    });
  } else {
    map.addSource(spec.sourceId, {
      type: 'raster',
      tiles: [spec.url],
      tileSize: 256,
      bounds: CONUS_BOUNDS,
      minzoom: 2,
      maxzoom: 11,
    });
  }
  map.addLayer(
    {
      id: spec.layerId,
      type: 'raster',
      source: spec.sourceId,
      layout: { visibility: 'none' },
      paint: { 'raster-opacity': spec.opacity, 'raster-fade-duration': 200 },
    },
    beforeId,
  );
}

function ensureAccumLabelsLayer(
  map: maplibregl.Map,
  theme: ResolvedTheme,
  beforeId: string | undefined,
): void {
  if (map.getSource(ACCUM_LABELS_SOURCE)) return;
  const isDark = theme === 'dark';
  map.addSource(ACCUM_LABELS_SOURCE, { type: 'geojson', data: EMPTY_FC });
  map.addLayer(
    {
      id: ACCUM_LABELS_LAYER,
      type: 'symbol',
      source: ACCUM_LABELS_SOURCE,
      layout: {
        visibility: 'none',
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Bold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 3, 10, 7, 11.5],
        'text-allow-overlap': false,
        'text-padding': 42,
        'symbol-avoid-edges': true,
      },
      paint: {
        'text-color': isDark ? '#e0f2fe' : '#0c4a6e',
        'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(255, 255, 255, 0.96)',
        'text-halo-width': 2.2,
      },
    },
    beforeId,
  );
}

export function applyPrecipAccumOverlaysToMap(
  map: maplibregl.Map,
  mode: PrecipAccumMode,
  labelsGeoJson: GeoJSON.FeatureCollection | null,
  theme: ResolvedTheme,
): void {
  const beforeAlerts = map.getLayer(ALERTS_FILL) ? ALERTS_FILL : undefined;
  const beforeSymbol = findFirstSymbolId(map, beforeAlerts);

  if (isObservedAccumMode(mode)) {
    ensureUsRasterLayer(map, mode, beforeSymbol);
    ensureAccumLabelsLayer(map, theme, beforeSymbol);
  }

  for (const key of ['qpe24', 'qpe72', 'snow'] as const) {
    const id = US_RASTER_SPECS[key].layerId;
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, 'visibility', mode === key ? 'visible' : 'none');
    }
  }

  if (mode === 'off' || isObservedAccumMode(mode)) {
    const hasLabels = Boolean(
      isObservedAccumMode(mode) && labelsGeoJson && labelsGeoJson.features.length > 0,
    );
    const src = map.getSource<maplibregl.GeoJSONSource>(ACCUM_LABELS_SOURCE);
    if (src) void src.setData(hasLabels && labelsGeoJson ? labelsGeoJson : EMPTY_FC);
    if (map.getLayer(ACCUM_LABELS_LAYER)) {
      map.setLayoutProperty(ACCUM_LABELS_LAYER, 'visibility', hasLabels ? 'visible' : 'none');
    }
  }
}
