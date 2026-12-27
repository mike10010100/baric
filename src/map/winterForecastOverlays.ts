import type * as maplibregl from 'maplibre-gl';
import { CONUS_BOUNDS } from '../providers/precipAccum';
import { buildWpcQpfTileUrl } from '../providers/winterForecast';
import type { ForecastAccumMode, ForecastAccumStep, ResolvedTheme } from '../types/radar';
import {
  ACCUM_LABELS_LAYER,
  ACCUM_LABELS_SOURCE,
  ALERTS_FILL,
  FORECAST_NDFD_FILL,
  FORECAST_NDFD_LINE,
  FORECAST_NDFD_SOURCE,
  FORECAST_WPC_QPF_LAYER,
  FORECAST_WPC_QPF_SOURCE,
} from './radarMapConstants';

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

const wpcQpfUrlByMap = new WeakMap<maplibregl.Map, string>();

function findFirstSymbolId(map: maplibregl.Map, fallback?: string): string | undefined {
  const first = map.getStyle()?.layers?.find((l) => l.type === 'symbol');
  return first?.id ?? fallback;
}

function ensureNdfdLayers(
  map: maplibregl.Map,
  theme: ResolvedTheme,
  beforeId: string | undefined,
): void {
  const isDark = theme === 'dark';
  if (!map.getSource(FORECAST_NDFD_SOURCE)) {
    map.addSource(FORECAST_NDFD_SOURCE, { type: 'geojson', data: EMPTY_FC });
  }
  if (!map.getLayer(FORECAST_NDFD_FILL)) {
    map.addLayer(
      {
        id: FORECAST_NDFD_FILL,
        type: 'fill',
        source: FORECAST_NDFD_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'fill-color': ['coalesce', ['get', 'color'], '#60a5fa'],
          'fill-opacity': [
            'case',
            ['<=', ['coalesce', ['get', 'sortOrder'], 1], 1],
            isDark ? 0.36 : 0.3,
            isDark ? 0.62 : 0.55,
          ],
          'fill-antialias': true,
        },
      },
      beforeId,
    );
  }
  if (!map.getLayer(FORECAST_NDFD_LINE)) {
    map.addLayer(
      {
        id: FORECAST_NDFD_LINE,
        type: 'line',
        source: FORECAST_NDFD_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'line-color': isDark ? 'rgba(226, 232, 240, 0.28)' : 'rgba(15, 23, 42, 0.24)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.4, 8, 1.0],
        },
      },
      beforeId,
    );
  }
}

function ensureWpcQpfLayer(
  map: maplibregl.Map,
  tileUrl: string,
  beforeId: string | undefined,
): void {
  const prevUrl = wpcQpfUrlByMap.get(map);
  if (map.getSource(FORECAST_WPC_QPF_SOURCE) && prevUrl === tileUrl) return;

  const existing = map.getSource<maplibregl.RasterTileSource>(FORECAST_WPC_QPF_SOURCE);
  if (existing && typeof existing.setTiles === 'function') {
    existing.setTiles([tileUrl]);
    wpcQpfUrlByMap.set(map, tileUrl);
    return;
  }

  if (map.getLayer(FORECAST_WPC_QPF_LAYER)) map.removeLayer(FORECAST_WPC_QPF_LAYER);
  if (map.getSource(FORECAST_WPC_QPF_SOURCE)) map.removeSource(FORECAST_WPC_QPF_SOURCE);

  map.addSource(FORECAST_WPC_QPF_SOURCE, {
    type: 'raster',
    tiles: [tileUrl],
    tileSize: 256,
    bounds: CONUS_BOUNDS,
    minzoom: 2,
    maxzoom: 11,
  });
  map.addLayer(
    {
      id: FORECAST_WPC_QPF_LAYER,
      type: 'raster',
      source: FORECAST_WPC_QPF_SOURCE,
      layout: { visibility: 'none' },
      paint: { 'raster-opacity': 0.64, 'raster-fade-duration': 180 },
    },
    beforeId,
  );
  wpcQpfUrlByMap.set(map, tileUrl);
}

function ensureForecastLabelsLayer(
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

function setLayerVisibility(map: maplibregl.Map, layerId: string, visible: boolean): void {
  if (map.getLayer(layerId)) {
    map.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none');
  }
}

function syncGeoJsonSource(
  map: maplibregl.Map,
  sourceId: string,
  data: GeoJSON.FeatureCollection | null,
  active: boolean,
): boolean {
  const hasFeatures = Boolean(active && data && data.features.length > 0);
  const src = map.getSource<maplibregl.GeoJSONSource>(sourceId);
  if (src) void src.setData(hasFeatures && data ? data : EMPTY_FC);
  return hasFeatures;
}

export function applyWinterForecastOverlaysToMap(
  map: maplibregl.Map,
  mode: ForecastAccumMode | 'off',
  step: ForecastAccumStep,
  ndfdGeoJson: GeoJSON.FeatureCollection | null,
  labelsGeoJson: GeoJSON.FeatureCollection | null,
  theme: ResolvedTheme,
): void {
  const beforeAlerts = map.getLayer(ALERTS_FILL) ? ALERTS_FILL : undefined;
  const beforeSymbol = findFirstSymbolId(map, beforeAlerts);
  const isNdfd = mode === 'snowFcst' || mode === 'iceFcst';
  const isQpf = mode === 'qpfFcst';

  if (isNdfd) {
    ensureNdfdLayers(map, theme, beforeSymbol);
    ensureForecastLabelsLayer(map, theme, beforeSymbol);
  } else if (isQpf) {
    ensureWpcQpfLayer(map, buildWpcQpfTileUrl(step), beforeSymbol);
    ensureForecastLabelsLayer(map, theme, beforeSymbol);
  }

  const hasNdfd = syncGeoJsonSource(map, FORECAST_NDFD_SOURCE, ndfdGeoJson, isNdfd);
  setLayerVisibility(map, FORECAST_NDFD_FILL, hasNdfd);
  setLayerVisibility(map, FORECAST_NDFD_LINE, hasNdfd);
  setLayerVisibility(map, FORECAST_WPC_QPF_LAYER, isQpf);

  const hasLabels = syncGeoJsonSource(map, ACCUM_LABELS_SOURCE, labelsGeoJson, mode !== 'off');
  setLayerVisibility(map, ACCUM_LABELS_LAYER, hasLabels);
}
