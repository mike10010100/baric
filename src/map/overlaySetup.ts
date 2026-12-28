import type * as maplibregl from 'maplibre-gl';
import type { PolarRadarLayer } from '../nexrad/PolarRadarLayer';
import type { VolumetricRadarLayer } from '../nexrad/VolumetricRadarLayer';
import type { IsobarGeoJsonBundle } from '../providers/isobars';
import type { TempCityAnchor } from '../providers/temperature';
import type { ResolvedTheme, UnitPreferences } from '../types/radar';
import type { AirQualityLayer } from './AirQualityLayer';
import type { GpuRadarLayer } from './GpuRadarLayer';
import type { GpuSatelliteLayer } from './GpuSatelliteLayer';
import type { PrecipAccumLayer } from './PrecipAccumLayer';
import type { StormColumns3DLayer } from './StormColumns3DLayer';
import type { StormReliefLayer } from './StormReliefLayer';
import type { TemperatureLayer } from './TemperatureLayer';
import type { WaveHeightLayer } from './WaveHeightLayer';
import type { WindParticleLayer } from './WindParticleLayer';
import {
  ALERTS_FILL,
  ALERTS_LINE,
  ALERTS_SOURCE,
  BUOYS_DOT,
  BUOYS_LABEL,
  BUOYS_SOURCE,
  CENTERS_BADGE,
  CENTERS_SOURCE,
  ISOBARS_LABEL,
  ISOBARS_LINE,
  ISOBARS_SOURCE,
  LSR_LAYER,
  LSR_SOURCE,
  MEASURE_LINE_CASING,
  MEASURE_LINE_LAYER,
  MEASURE_LINE_SOURCE,
  MEASURE_PTS_LABEL,
  MEASURE_PTS_LAYER,
  MEASURE_PTS_SOURCE,
  PIN_DOT,
  PIN_RING,
  PIN_SOURCE,
  RHI_HOVER_LAYER,
  RHI_HOVER_SOURCE,
  RHI_LINE_CASING,
  RHI_LINE_LAYER,
  RHI_LINE_SOURCE,
  RHI_PTS_LABEL,
  RHI_PTS_LAYER,
  RHI_PTS_SOURCE,
  RINGS_LINE,
  RINGS_SOURCE,
  SPC_FILL,
  SPC_LINE,
  SPC_SOURCE,
  STATIONS_DOT,
  STATIONS_GLOW,
  STATIONS_LABEL,
  STATIONS_SOURCE,
  STORM_CELLS_DOT,
  STORM_CELLS_HALO,
  STORM_CELLS_LABEL,
  STORM_CELLS_SOURCE,
  STORM_CONES_FILL,
  STORM_CONES_LINE,
  STORM_CONES_SOURCE,
  STORM_PAST_LINE,
  STORM_TRACKS_CASING,
  STORM_TRACKS_LINE,
  STORM_TRACKS_SOURCE,
  STORM_WAYPOINTS_DOT,
  STORM_WAYPOINTS_LABEL,
  STORM_WAYPOINTS_SOURCE,
  SWELL_ARROWS_LAYER,
  SWELL_ARROWS_SOURCE,
  SWELL_ARROW_IMG_DARK,
  SWELL_ARROW_IMG_LIGHT,
  TEMP_LABELS_LAYER,
  TEMP_LABELS_SOURCE,
  TRIP_LINE_CASING,
  TRIP_LINE_LAYER,
  TRIP_LINE_SOURCE,
  TRIP_PTS_LABEL,
  TRIP_PTS_LAYER,
  TRIP_PTS_SOURCE,
  USER_LOC_DOT,
  USER_LOC_PULSE,
  USER_LOC_SOURCE,
} from './radarMapConstants';

export interface OverlayCustomLayers {
  tempLayer: TemperatureLayer | null;
  aqLayer: AirQualityLayer | null;
  accumLayer: PrecipAccumLayer | null;
  waveLayer: WaveHeightLayer | null;
  gpuSatLayer: GpuSatelliteLayer | null;
  gpuLayer: GpuRadarLayer;
  polarLayer: PolarRadarLayer | null;
  stormReliefLayer: StormReliefLayer | null;
  stormColumnsLayer: StormColumns3DLayer | null;
  volumetricLayer: VolumetricRadarLayer | null;
  windLayer: WindParticleLayer | null;
}

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

export function setupOverlayLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  layers: OverlayCustomLayers,
  theme: ResolvedTheme,
  units: UnitPreferences,
): void {
  registerSwellArrowImages(map);
  setupCustomWebGlAndSwellLayers(map, anchor, layers, theme);
  setupTempLabelsLayer(map, anchor, theme);
  setupIsobarAndCenterLayers(map, anchor, theme, units);
  setupAlertAndStormTrackLayers(map, anchor, theme);
  setupStationAndMarkerLayers(map, theme);
  setupMeasurementAndToolLayers(map, theme);
}

function addOptionalCustomLayer(
  map: maplibregl.Map,
  layer: maplibregl.CustomLayerInterface | null,
  beforeId?: string,
): void {
  if (!layer || map.getLayer(layer.id)) return;
  map.addLayer(layer, beforeId);
}

function setupCustomWebGlAndSwellLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  layers: OverlayCustomLayers,
  theme: ResolvedTheme,
): void {
  // 1a. GPU Surface 2 m Temperature & Air Quality / UV Layers (beneath coastlines, waves, clouds, radar & labels)
  const waveBefore = map.getLayer('baric-coastline') ? 'baric-coastline' : anchor;
  addOptionalCustomLayer(map, layers.tempLayer, waveBefore);
  addOptionalCustomLayer(map, layers.aqLayer, waveBefore);
  addOptionalCustomLayer(map, layers.accumLayer, waveBefore);

  // 1b. GPU Marine Significant Wave Height Layer (sits on water beneath coastlines, clouds, radar & labels)
  addOptionalCustomLayer(map, layers.waveLayer, waveBefore);

  // 2. Directional Marine Swell Arrows (above coastlines & wave heatmap, strictly beneath radar & labels)
  if (!map.getSource(SWELL_ARROWS_SOURCE)) {
    map.addSource(SWELL_ARROWS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: SWELL_ARROWS_LAYER,
        type: 'symbol',
        source: SWELL_ARROWS_SOURCE,
        layout: {
          visibility: 'none',
          'icon-image': theme === 'dark' ? SWELL_ARROW_IMG_DARK : SWELL_ARROW_IMG_LIGHT,
          'icon-rotate': ['get', 'bearing'],
          'icon-rotation-alignment': 'map',
          'icon-pitch-alignment': 'map',
          'icon-size': [
            'interpolate',
            ['linear'],
            ['coalesce', ['get', 'heightM'], 1],
            0.2,
            0.68,
            1.5,
            0.86,
            3.5,
            1.02,
            6.0,
            1.16,
          ],
          'icon-allow-overlap': false,
          'icon-ignore-placement': true,
          'icon-padding': 14,
        },
        paint: {
          'icon-opacity': theme === 'dark' ? 0.88 : 0.84,
        },
      },
      anchor,
    );
  }

  // 3-5. Timeline-synced satellite, GPU composite radar, and Polar Level II WebGL layers (beneath anchor)
  addOptionalCustomLayer(map, layers.gpuSatLayer, anchor);
  addOptionalCustomLayer(map, layers.gpuLayer, anchor);
  addOptionalCustomLayer(map, layers.polarLayer, anchor);

  // 6-9. 3D relief, wind ribbons, storm columns, and volumetric storm raymarcher (above ground plane)
  addOptionalCustomLayer(map, layers.stormReliefLayer);
  addOptionalCustomLayer(map, layers.windLayer);
  addOptionalCustomLayer(map, layers.stormColumnsLayer);
  addOptionalCustomLayer(map, layers.volumetricLayer);
}

const PLACE_SYMBOL_BEFORE_IDS = new Set([
  'place_other',
  'place_suburb',
  'place_village',
  'place_town',
  'place_city',
  'place_city_large',
  'label_other',
  'label_village',
  'label_town',
  'label_state',
  'label_city',
  'label_city_capital',
]);

function findTempLabelsBeforeId(
  map: maplibregl.Map,
  fallback: string | undefined,
): string | undefined {
  const layers = map.getStyle()?.layers;
  if (!layers) return fallback;
  const placeSym = layers.find((l) => l.type === 'symbol' && PLACE_SYMBOL_BEFORE_IDS.has(l.id));
  if (placeSym) return placeSym.id;
  const basemapSym = layers.find((l) => l.type === 'symbol' && !l.id.startsWith('baric-'));
  return basemapSym?.id ?? fallback;
}

function setupTempLabelsLayer(
  map: maplibregl.Map,
  anchor: string | undefined,
  theme: ResolvedTheme,
): void {
  if (map.getSource(TEMP_LABELS_SOURCE)) return;
  const isDark = theme === 'dark';
  const beforeSymbol = findTempLabelsBeforeId(map, anchor);
  map.addSource(TEMP_LABELS_SOURCE, { type: 'geojson', data: EMPTY_FC });
  map.addLayer(
    {
      id: TEMP_LABELS_LAYER,
      type: 'symbol',
      source: TEMP_LABELS_SOURCE,
      layout: {
        visibility: 'none',
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Bold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 3, 10.5, 7, 11.5, 10, 12.5],
        'text-anchor': 'top',
        'text-offset': [0, 1.35],
        'text-allow-overlap': false,
        'text-padding': 2,
        'symbol-sort-key': ['coalesce', ['get', 'priority'], 50],
        'symbol-avoid-edges': true,
      },
      paint: {
        'text-color': [
          'case',
          ['==', ['get', 'freezing'], 1],
          isDark ? '#bae6fd' : '#0369a1',
          isDark ? '#fff7ed' : '#0f172a',
        ],
        'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.94)' : 'rgba(255, 255, 255, 0.96)',
        'text-halo-width': 2.2,
      },
    },
    beforeSymbol,
  );
}

function setupIsobarAndCenterLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  theme: ResolvedTheme,
  units: UnitPreferences,
): void {
  const isDark = theme === 'dark';
  setupIsobarLayers(map, anchor, isDark, units);
  setupCenterBadgeLayer(map, isDark, units);
}

function setupIsobarLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  isDark: boolean,
  units: UnitPreferences,
): void {
  if (map.getSource(ISOBARS_SOURCE)) return;
  const haloColor = isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(244, 247, 251, 0.94)';
  map.addSource(ISOBARS_SOURCE, { type: 'geojson', data: EMPTY_FC });
  map.addLayer(
    {
      id: ISOBARS_LINE,
      type: 'line',
      source: ISOBARS_SOURCE,
      layout: {
        visibility: 'none',
        'line-cap': 'round',
        'line-join': 'round',
      },
      paint: {
        'line-color': [
          'match',
          ['get', 'regime'],
          'low',
          isDark ? 'rgba(251, 113, 133, 0.72)' : 'rgba(190, 18, 60, 0.66)',
          'high',
          isDark ? 'rgba(125, 211, 252, 0.72)' : 'rgba(29, 78, 216, 0.64)',
          isDark ? 'rgba(226, 232, 240, 0.56)' : 'rgba(30, 41, 59, 0.54)',
        ],
        'line-width': ['case', ['==', ['get', 'isMajor'], 1], 1.7, 1.05],
      },
    },
    anchor,
  );
  map.addLayer(
    {
      id: ISOBARS_LABEL,
      type: 'symbol',
      source: ISOBARS_SOURCE,
      layout: {
        visibility: 'none',
        'symbol-placement': 'line',
        'symbol-spacing': 300,
        'text-field': ['get', units.pressure === 'inHg' ? 'labelImperial' : 'labelMetric'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 11,
        'text-letter-spacing': 0.04,
        'text-padding': 6,
        'text-max-angle': 30,
      },
      paint: {
        'text-color': [
          'match',
          ['get', 'regime'],
          'low',
          isDark ? '#fda4af' : '#9f1239',
          'high',
          isDark ? '#bae6fd' : '#1e40af',
          isDark ? '#e2e8f0' : '#1e293b',
        ],
        'text-halo-color': haloColor,
        'text-halo-width': 2.2,
      },
    },
    anchor,
  );
}

function setupCenterBadgeLayer(map: maplibregl.Map, isDark: boolean, units: UnitPreferences): void {
  if (map.getSource(CENTERS_SOURCE)) return;
  const haloColor = isDark ? 'rgba(6, 13, 26, 0.94)' : 'rgba(244, 247, 251, 0.96)';
  map.addSource(CENTERS_SOURCE, { type: 'geojson', data: EMPTY_FC });
  map.addLayer({
    id: CENTERS_BADGE,
    type: 'symbol',
    source: CENTERS_SOURCE,
    layout: {
      visibility: 'none',
      'text-field': buildCenterBadgeTextField(units),
      'text-font': ['Noto Sans Bold'],
      'text-size': 12,
      'text-line-height': 1.05,
      'text-allow-overlap': false,
      'text-padding': 8,
      'symbol-avoid-edges': true,
    },
    paint: {
      'text-color': [
        'match',
        ['get', 'kind'],
        'H',
        isDark ? '#38bdf8' : '#1d4ed8',
        isDark ? '#fb7185' : '#dc2626',
      ],
      'text-halo-color': haloColor,
      'text-halo-width': 2.8,
    },
  });
}

function setupAlertAndStormTrackLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  theme: ResolvedTheme,
): void {
  const isDark = theme === 'dark';

  // 12. SPC Convective Outlook (beneath labels)
  if (!map.getSource(SPC_SOURCE)) {
    map.addSource(SPC_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: SPC_FILL,
        type: 'fill',
        source: SPC_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'fill-color': ['coalesce', ['get', 'fill'], '#f59e0b'],
          'fill-opacity': 0.16,
        },
      },
      anchor,
    );
    map.addLayer(
      {
        id: SPC_LINE,
        type: 'line',
        source: SPC_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'line-color': ['coalesce', ['get', 'stroke'], '#fbbf24'],
          'line-width': 2,
          'line-dasharray': [3, 2],
        },
      },
      anchor,
    );
  }

  // 13. NWS Active Warnings & Watches (above labels so severe warnings never hide)
  if (!map.getSource(ALERTS_SOURCE)) {
    map.addSource(ALERTS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: ALERTS_FILL,
      type: 'fill',
      source: ALERTS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'fill-color': ['coalesce', ['get', 'color'], '#f59e0b'],
        'fill-opacity': 0.16,
      },
    });
    map.addLayer({
      id: ALERTS_LINE,
      type: 'line',
      source: ALERTS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'line-color': ['coalesce', ['get', 'color'], '#f59e0b'],
        'line-width': ['match', ['get', 'severity'], 'Extreme', 3, 'Severe', 2.2, 1.4],
        'line-opacity': 0.92,
      },
    });
  }

  // 14a. Radar Range Rings
  if (!map.getSource(RINGS_SOURCE)) {
    map.addSource(RINGS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: RINGS_LINE,
      type: 'line',
      source: RINGS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'line-color': isDark ? 'rgba(125, 211, 252, 0.38)' : 'rgba(2, 132, 199, 0.42)',
        'line-width': 1,
        'line-dasharray': [4, 4],
      },
    });
  }

  // 14b. Local Storm Reports
  if (!map.getSource(LSR_SOURCE)) {
    map.addSource(LSR_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: LSR_LAYER,
      type: 'circle',
      source: LSR_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.5, 8, 6.5],
        'circle-color': ['coalesce', ['get', '_color'], '#38bdf8'],
        'circle-stroke-color': '#09101c',
        'circle-stroke-width': 1.5,
      },
    });
  }

  setupStormConesAndTracks(map, isDark);
  setupStormCellsAndWaypoints(map, isDark);
}

function setupStormConesAndTracks(map: maplibregl.Map, isDark: boolean): void {
  // NEXRAD Storm Motion Uncertainty Cones (WSR-88D SCIT +15m..+60m)
  if (!map.getSource(STORM_CONES_SOURCE)) {
    map.addSource(STORM_CONES_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: STORM_CONES_FILL,
      type: 'fill',
      source: STORM_CONES_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'fill-color': ['coalesce', ['get', 'color'], '#fbbf24'],
        'fill-opacity': [
          'step',
          ['zoom'],
          ['case', ['>=', ['get', 'rank'], 3], 0.12, 0],
          4.8,
          ['case', ['>=', ['get', 'rank'], 3], 0.14, 0.08],
        ],
      },
    });
    map.addLayer({
      id: STORM_CONES_LINE,
      type: 'line',
      source: STORM_CONES_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'line-color': ['coalesce', ['get', 'color'], '#fbbf24'],
        'line-width': 1.1,
        'line-dasharray': [3, 2.5],
        'line-opacity': [
          'step',
          ['zoom'],
          ['case', ['>=', ['get', 'rank'], 3], 0.55, 0],
          4.5,
          ['case', ['>=', ['get', 'rank'], 3], 0.6, 0.36],
        ],
      },
    });
  }

  // NEXRAD Storm Tracks: observed curved past trails (dashed) & SCIT forecast tracks (+15m..+60m)
  if (!map.getSource(STORM_TRACKS_SOURCE)) {
    map.addSource(STORM_TRACKS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: STORM_PAST_LINE,
      type: 'line',
      source: STORM_TRACKS_SOURCE,
      filter: ['==', ['get', 'kind'], 'past'],
      layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['coalesce', ['get', 'color'], '#38bdf8'],
        'line-dasharray': [2.2, 2],
        'line-width': [
          'step',
          ['zoom'],
          ['case', ['>=', ['get', 'rank'], 3], 1.7, ['>=', ['get', 'rank'], 2], 1.25, 0],
          6.0,
          ['case', ['>=', ['get', 'rank'], 3], 1.9, 1.4],
        ],
        'line-opacity': 0.68,
      },
    });
    map.addLayer({
      id: STORM_TRACKS_CASING,
      type: 'line',
      source: STORM_TRACKS_SOURCE,
      filter: ['!=', ['get', 'kind'], 'past'],
      layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? 'rgba(6, 13, 26, 0.85)' : 'rgba(255, 255, 255, 0.92)',
        'line-width': [
          'step',
          ['zoom'],
          ['case', ['>=', ['get', 'rank'], 3], 4.2, ['>=', ['get', 'rank'], 2], 3.2, 0],
          6.0,
          ['case', ['>=', ['get', 'rank'], 3], 4.6, 3.4],
        ],
      },
    });
    map.addLayer({
      id: STORM_TRACKS_LINE,
      type: 'line',
      source: STORM_TRACKS_SOURCE,
      filter: ['!=', ['get', 'kind'], 'past'],
      layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['coalesce', ['get', 'color'], '#38bdf8'],
        'line-width': [
          'step',
          ['zoom'],
          ['case', ['>=', ['get', 'rank'], 3], 2.2, ['>=', ['get', 'rank'], 2], 1.5, 0],
          6.0,
          ['case', ['>=', ['get', 'rank'], 3], 2.4, 1.7],
        ],
        'line-opacity': 0.92,
      },
    });
  }
}

function setupStormWaypointsLayers(map: maplibregl.Map, isDark: boolean): void {
  // Past Centroid Markers & Forecast Track Waypoints (+15m, +30m, +45m, +60m)
  if (map.getSource(STORM_WAYPOINTS_SOURCE)) return;
  map.addSource(STORM_WAYPOINTS_SOURCE, { type: 'geojson', data: EMPTY_FC });
  map.addLayer({
    id: STORM_WAYPOINTS_DOT,
    type: 'circle',
    source: STORM_WAYPOINTS_SOURCE,
    layout: { visibility: 'none' },
    paint: {
      'circle-radius': [
        'step',
        ['zoom'],
        [
          'case',
          ['==', ['get', 'kind'], 'past'],
          ['case', ['>=', ['get', 'rank'], 3], 2.0, 0],
          ['case', ['>=', ['get', 'rank'], 3], 2.6, 0],
        ],
        5.6,
        [
          'case',
          ['==', ['get', 'kind'], 'past'],
          ['case', ['>=', ['get', 'rank'], 3], 2.0, 0],
          ['case', ['>=', ['get', 'rank'], 2], 2.8, 0],
        ],
        6.4,
        ['case', ['==', ['get', 'kind'], 'past'], 2.1, 2.7],
      ],
      'circle-color': [
        'case',
        ['==', ['get', 'kind'], 'past'],
        ['coalesce', ['get', 'color'], '#38bdf8'],
        isDark ? '#f8fafc' : '#0f172a',
      ],
      'circle-opacity': ['case', ['==', ['get', 'kind'], 'past'], 0.72, 1],
      'circle-stroke-color': [
        'case',
        ['==', ['get', 'kind'], 'past'],
        isDark ? 'rgba(6, 13, 26, 0.85)' : 'rgba(255, 255, 255, 0.9)',
        ['coalesce', ['get', 'color'], '#38bdf8'],
      ],
      'circle-stroke-width': ['case', ['==', ['get', 'kind'], 'past'], 1, 1.4],
    },
  });
  map.addLayer({
    id: STORM_WAYPOINTS_LABEL,
    type: 'symbol',
    source: STORM_WAYPOINTS_SOURCE,
    filter: ['!=', ['get', 'kind'], 'past'],
    minzoom: 7.2,
    layout: {
      visibility: 'none',
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 9.5,
      'text-offset': [0, 1.15],
      'text-allow-overlap': false,
    },
    paint: {
      'text-color': isDark ? '#e2e8f0' : '#0f172a',
      'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(255, 255, 255, 0.94)',
      'text-halo-width': 1.5,
    },
  });
}

function setupStormCellsAndWaypoints(map: maplibregl.Map, isDark: boolean): void {
  setupStormWaypointsLayers(map, isDark);

  // NEXRAD Storm Cell Attributes (TVS, Mesocyclone, Hail Size & Cell ID markers)
  if (!map.getSource(STORM_CELLS_SOURCE)) {
    map.addSource(STORM_CELLS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: STORM_CELLS_HALO,
      type: 'circle',
      source: STORM_CELLS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': [
          'step',
          ['zoom'],
          [
            'case',
            ['==', ['get', 'selected'], 1],
            15,
            ['>=', ['get', 'rank'], 5],
            13,
            ['>=', ['get', 'rank'], 4],
            10.5,
            ['>=', ['get', 'rank'], 3],
            9.5,
            0,
          ],
          6.0,
          [
            'case',
            ['==', ['get', 'selected'], 1],
            16,
            ['>=', ['get', 'rank'], 5],
            14,
            ['>=', ['get', 'rank'], 4],
            11.5,
            ['>=', ['get', 'rank'], 3],
            10.5,
            ['>=', ['get', 'rank'], 2],
            8.5,
            0,
          ],
        ],
        'circle-color': ['coalesce', ['get', 'color'], '#38bdf8'],
        'circle-opacity': [
          'case',
          ['==', ['get', 'selected'], 1],
          0.38,
          ['>=', ['get', 'rank'], 5],
          0.34,
          0.22,
        ],
        'circle-stroke-color': ['coalesce', ['get', 'color'], '#38bdf8'],
        'circle-stroke-width': ['case', ['==', ['get', 'selected'], 1], 2, 1],
        'circle-stroke-opacity': ['case', ['==', ['get', 'selected'], 1], 0.95, 0.55],
      },
    });
    map.addLayer({
      id: STORM_CELLS_DOT,
      type: 'circle',
      source: STORM_CELLS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': [
          'step',
          ['zoom'],
          [
            'case',
            ['>=', ['get', 'rank'], 5],
            6.8,
            ['>=', ['get', 'rank'], 4],
            5.6,
            ['>=', ['get', 'rank'], 3],
            5.2,
            ['>=', ['get', 'rank'], 2],
            4.0,
            0,
          ],
          6.2,
          [
            'case',
            ['>=', ['get', 'rank'], 5],
            7.5,
            ['>=', ['get', 'rank'], 4],
            6.2,
            ['>=', ['get', 'rank'], 3],
            5.8,
            ['>=', ['get', 'rank'], 2],
            4.6,
            3.8,
          ],
        ],
        'circle-color': ['coalesce', ['get', 'color'], '#38bdf8'],
        'circle-stroke-color': isDark ? '#060d1a' : '#ffffff',
        'circle-stroke-width': 1.6,
      },
    });
    map.addLayer({
      id: STORM_CELLS_LABEL,
      type: 'symbol',
      source: STORM_CELLS_SOURCE,
      layout: {
        visibility: 'none',
        'text-field': ['get', 'badgeLabel'],
        'text-font': ['Noto Sans Bold'],
        'text-size': [
          'case',
          ['>=', ['get', 'rank'], 5],
          11.5,
          ['>=', ['get', 'rank'], 3],
          10.5,
          9.5,
        ],
        'text-offset': [0, -1.35],
        'text-allow-overlap': false,
        'text-padding': 4,
        'symbol-sort-key': ['-', 10, ['coalesce', ['get', 'rank'], 1]],
      },
      paint: {
        'text-color': [
          'case',
          ['>=', ['get', 'rank'], 3],
          ['coalesce', ['get', 'color'], '#f8fafc'],
          isDark ? '#f1f5f9' : '#0f172a',
        ],
        'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.94)' : 'rgba(255, 255, 255, 0.96)',
        'text-halo-width': 2.2,
        'text-opacity': [
          'step',
          ['zoom'],
          ['case', ['>=', ['get', 'rank'], 3], 1, 0],
          5.2,
          ['case', ['>=', ['get', 'rank'], 2], 1, 0],
          6.8,
          1,
        ],
      },
    });
  }
}

function setupStationAndMarkerLayers(map: maplibregl.Map, theme: ResolvedTheme): void {
  const isDark = theme === 'dark';

  // Live NOAA NDBC Ocean & Great Lakes Buoys / C-MAN Stations (shown only when Waves is active)
  if (!map.getSource(BUOYS_SOURCE)) {
    map.addSource(BUOYS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: BUOYS_DOT,
      type: 'circle',
      source: BUOYS_SOURCE,
      minzoom: 3.2,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 3.2, 2.8, 6, 4.2, 9, 5.6],
        'circle-color': [
          'case',
          ['==', ['get', 'isRough'], 1],
          '#fb7185',
          ['==', ['get', 'hasWave'], 1],
          '#2dd4bf',
          '#38bdf8',
        ],
        'circle-stroke-color': isDark ? '#06101c' : '#ffffff',
        'circle-stroke-width': 1.5,
      },
    });
    map.addLayer({
      id: BUOYS_LABEL,
      type: 'symbol',
      source: BUOYS_SOURCE,
      minzoom: 5.4,
      layout: {
        visibility: 'none',
        'text-field': ['get', 'label'],
        'text-size': 10,
        'text-offset': [0, 1.2],
        'text-anchor': 'top',
        'text-font': ['Noto Sans Regular'],
        'text-allow-overlap': false,
        'text-padding': 6,
      },
      paint: {
        'text-color': isDark ? '#ccfbf1' : '#0f5156',
        'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(255, 255, 255, 0.94)',
        'text-halo-width': 1.4,
      },
    });
  }

  // US NEXRAD + FAA TDWR Radar Domes
  if (!map.getSource(STATIONS_SOURCE)) {
    map.addSource(STATIONS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: STATIONS_GLOW,
      type: 'circle',
      source: STATIONS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': [
          'case',
          ['==', ['get', 'selected'], 1],
          14,
          ['==', ['get', 'stationType'], 'TDWR'],
          7,
          9,
        ],
        'circle-color': [
          'case',
          ['==', ['get', 'selected'], 1],
          '#38bdf8',
          ['==', ['get', 'stationType'], 'TDWR'],
          '#c084fc',
          '#38bdf8',
        ],
        'circle-opacity': ['case', ['==', ['get', 'selected'], 1], 0.32, 0.16],
      },
    });
    map.addLayer({
      id: STATIONS_DOT,
      type: 'circle',
      source: STATIONS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': [
          'case',
          ['==', ['get', 'selected'], 1],
          6,
          ['==', ['get', 'stationType'], 'TDWR'],
          3.4,
          4.2,
        ],
        'circle-color': [
          'case',
          ['==', ['get', 'selected'], 1],
          '#e0f2fe',
          ['==', ['get', 'stationType'], 'TDWR'],
          '#c084fc',
          '#38bdf8',
        ],
        'circle-stroke-color': '#060a12',
        'circle-stroke-width': 1.5,
      },
    });
    map.addLayer({
      id: STATIONS_LABEL,
      type: 'symbol',
      source: STATIONS_SOURCE,
      minzoom: 5.2,
      layout: {
        visibility: 'none',
        'text-field': ['get', 'id'],
        'text-size': 10.5,
        'text-offset': [0, 1.35],
        'text-font': ['Noto Sans Regular'],
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': isDark ? '#e2e8f0' : '#0f172a',
        'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(255, 255, 255, 0.92)',
        'text-halo-width': 1.5,
      },
    });
  }

  // User Live Browser Location Beacon ("You are here")
  if (!map.getSource(USER_LOC_SOURCE)) {
    map.addSource(USER_LOC_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: USER_LOC_PULSE,
      type: 'circle',
      source: USER_LOC_SOURCE,
      paint: {
        'circle-radius': 15,
        'circle-color': '#3b82f6',
        'circle-opacity': 0.24,
        'circle-stroke-color': 'rgba(96, 165, 250, 0.55)',
        'circle-stroke-width': 1.5,
      },
    });
    map.addLayer({
      id: USER_LOC_DOT,
      type: 'circle',
      source: USER_LOC_SOURCE,
      paint: {
        'circle-radius': 5.5,
        'circle-color': '#3b82f6',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2.2,
      },
    });
  }

  // Clicked Location Pin
  if (!map.getSource(PIN_SOURCE)) {
    map.addSource(PIN_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: PIN_RING,
      type: 'circle',
      source: PIN_SOURCE,
      paint: {
        'circle-radius': 11,
        'circle-color': '#38bdf8',
        'circle-opacity': 0.25,
      },
    });
    map.addLayer({
      id: PIN_DOT,
      type: 'circle',
      source: PIN_SOURCE,
      paint: {
        'circle-radius': 5,
        'circle-color': '#f8fafc',
        'circle-stroke-color': '#0284c7',
        'circle-stroke-width': 2.5,
      },
    });
  }
}

function setupMeasurementAndToolLayers(map: maplibregl.Map, theme: ResolvedTheme): void {
  const isDark = theme === 'dark';

  // Distance & Storm ETA Measure Tool geodesic line & pins
  if (!map.getSource(MEASURE_LINE_SOURCE)) {
    map.addSource(MEASURE_LINE_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: MEASURE_LINE_CASING,
      type: 'line',
      source: MEASURE_LINE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? 'rgba(6, 13, 26, 0.85)' : 'rgba(255, 255, 255, 0.9)',
        'line-width': 5,
      },
    });
    map.addLayer({
      id: MEASURE_LINE_LAYER,
      type: 'line',
      source: MEASURE_LINE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#38bdf8' : '#0284c7',
        'line-width': 2.5,
        'line-dasharray': [2.5, 2],
      },
    });
  }

  if (!map.getSource(MEASURE_PTS_SOURCE)) {
    map.addSource(MEASURE_PTS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: MEASURE_PTS_LAYER,
      type: 'circle',
      source: MEASURE_PTS_SOURCE,
      paint: {
        'circle-radius': 8.5,
        'circle-color': isDark ? '#0f172a' : '#ffffff',
        'circle-stroke-color': isDark ? '#38bdf8' : '#0284c7',
        'circle-stroke-width': 2.2,
      },
    });
    map.addLayer({
      id: MEASURE_PTS_LABEL,
      type: 'symbol',
      source: MEASURE_PTS_SOURCE,
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Bold'],
        'text-size': 10,
        'text-allow-overlap': true,
      },
      paint: {
        'text-color': isDark ? '#38bdf8' : '#0369a1',
      },
    });
  }

  setupTripCorridorLayers(map, isDark);
  setupRhiCrossSectionLayers(map, isDark);
}

function setupTripCorridorLayers(map: maplibregl.Map, isDark: boolean): void {
  if (!map.getSource(TRIP_LINE_SOURCE)) {
    map.addSource(TRIP_LINE_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: TRIP_LINE_CASING,
      type: 'line',
      source: TRIP_LINE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? 'rgba(6, 13, 26, 0.9)' : 'rgba(255, 255, 255, 0.94)',
        'line-width': 7.5,
      },
    });
    map.addLayer({
      id: TRIP_LINE_LAYER,
      type: 'line',
      source: TRIP_LINE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['coalesce', ['get', 'color'], '#38bdf8'],
        'line-width': 4.2,
      },
    });
  }

  if (!map.getSource(TRIP_PTS_SOURCE)) {
    map.addSource(TRIP_PTS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: TRIP_PTS_LAYER,
      type: 'circle',
      source: TRIP_PTS_SOURCE,
      paint: {
        'circle-radius': [
          'case',
          ['==', ['get', 'isActive'], 1],
          10,
          ['==', ['get', 'isEnd'], 1],
          9.5,
          6,
        ],
        'circle-color': [
          'case',
          ['==', ['get', 'isEnd'], 1],
          isDark ? '#0b111d' : '#ffffff',
          ['coalesce', ['get', 'color'], '#38bdf8'],
        ],
        'circle-stroke-color': [
          'case',
          ['==', ['get', 'isEnd'], 1],
          ['coalesce', ['get', 'color'], '#38bdf8'],
          isDark ? '#060d1a' : '#ffffff',
        ],
        'circle-stroke-width': ['case', ['==', ['get', 'isActive'], 1], 3, 2.4],
      },
    });
    map.addLayer({
      id: TRIP_PTS_LABEL,
      type: 'symbol',
      source: TRIP_PTS_SOURCE,
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Bold'],
        'text-size': ['case', ['==', ['get', 'isEnd'], 1], 10.5, 9.5],
        'text-offset': [
          'case',
          ['==', ['get', 'isEnd'], 1],
          ['literal', [0, 0]],
          ['literal', [0, -1.45]],
        ],
        'text-allow-overlap': true,
      },
      paint: {
        'text-color': isDark ? '#f1f5f9' : '#0f172a',
        'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(255, 255, 255, 0.95)',
        'text-halo-width': 1.5,
      },
    });
  }
}

function setupRhiCrossSectionLayers(map: maplibregl.Map, isDark: boolean): void {
  if (!map.getSource(RHI_LINE_SOURCE)) {
    map.addSource(RHI_LINE_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: RHI_LINE_CASING,
      type: 'line',
      source: RHI_LINE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? 'rgba(6, 13, 26, 0.9)' : 'rgba(255, 255, 255, 0.92)',
        'line-width': 5.5,
      },
    });
    map.addLayer({
      id: RHI_LINE_LAYER,
      type: 'line',
      source: RHI_LINE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#f59e0b',
        'line-width': 2.6,
        'line-dasharray': [2.5, 2],
      },
    });
  }

  if (!map.getSource(RHI_PTS_SOURCE)) {
    map.addSource(RHI_PTS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: RHI_PTS_LAYER,
      type: 'circle',
      source: RHI_PTS_SOURCE,
      paint: {
        'circle-radius': 7,
        'circle-color': '#f59e0b',
        'circle-stroke-color': '#060d1a',
        'circle-stroke-width': 2,
      },
    });
    map.addLayer({
      id: RHI_PTS_LABEL,
      type: 'symbol',
      source: RHI_PTS_SOURCE,
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Bold'],
        'text-size': 10,
        'text-allow-overlap': true,
      },
      paint: {
        'text-color': '#060d1a',
      },
    });
  }

  if (!map.getSource(RHI_HOVER_SOURCE)) {
    map.addSource(RHI_HOVER_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer({
      id: RHI_HOVER_LAYER,
      type: 'circle',
      source: RHI_HOVER_SOURCE,
      paint: {
        'circle-radius': 5.5,
        'circle-color': '#38bdf8',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2.2,
      },
    });
  }
}

function buildCenterBadgeTextField(units: UnitPreferences): maplibregl.ExpressionSpecification {
  return [
    'format',
    ['get', 'kind'],
    { 'font-scale': 2.2 },
    '\n',
    {},
    ['get', units.pressure === 'inHg' ? 'valueImperial' : 'valueMetric'],
    { 'font-scale': 0.92 },
  ];
}

export function applyIsobarBundleToMap(
  map: maplibregl.Map,
  bundle: IsobarGeoJsonBundle | null,
  visible: boolean,
): void {
  const vis = visible && bundle ? 'visible' : 'none';
  const isoSrc = map.getSource<maplibregl.GeoJSONSource>(ISOBARS_SOURCE);
  const ctrSrc = map.getSource<maplibregl.GeoJSONSource>(CENTERS_SOURCE);

  if (bundle) {
    if (isoSrc) void isoSrc.setData(bundle.contours);
    if (ctrSrc) void ctrSrc.setData(bundle.centers);
  }
  if (map.getLayer(ISOBARS_LINE)) map.setLayoutProperty(ISOBARS_LINE, 'visibility', vis);
  if (map.getLayer(ISOBARS_LABEL)) map.setLayoutProperty(ISOBARS_LABEL, 'visibility', vis);
  if (map.getLayer(CENTERS_BADGE)) map.setLayoutProperty(CENTERS_BADGE, 'visibility', vis);
}

export function syncIsobarLabelUnits(map: maplibregl.Map, units: UnitPreferences): void {
  if (map.getLayer(ISOBARS_LABEL)) {
    map.setLayoutProperty(ISOBARS_LABEL, 'text-field', [
      'get',
      units.pressure === 'inHg' ? 'labelImperial' : 'labelMetric',
    ]);
  }
  if (map.getLayer(CENTERS_BADGE)) {
    map.setLayoutProperty(CENTERS_BADGE, 'text-field', buildCenterBadgeTextField(units));
  }
}

function drawSwellArrowPaths(
  target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
): void {
  target.beginPath();
  target.moveTo(24, 37);
  target.lineTo(24, 11);
  target.moveTo(15, 20);
  target.lineTo(24, 10);
  target.lineTo(33, 20);
  target.stroke();
}

function createSwellArrowImageData(isDark: boolean): ImageData | null {
  const size = 48;
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  if (typeof OffscreenCanvas !== 'undefined') {
    ctx = new OffscreenCanvas(size, size).getContext('2d');
  } else if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    ctx = c.getContext('2d');
  }
  if (!ctx) return null;

  ctx.clearRect(0, 0, size, size);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = isDark ? 'rgba(6, 13, 26, 0.78)' : 'rgba(255, 255, 255, 0.9)';
  ctx.lineWidth = 7.0;
  drawSwellArrowPaths(ctx);

  ctx.strokeStyle = isDark ? 'rgba(240, 249, 255, 0.98)' : 'rgba(15, 23, 42, 0.92)';
  ctx.lineWidth = 3.4;
  drawSwellArrowPaths(ctx);

  return ctx.getImageData(0, 0, size, size);
}

function registerSwellArrowImages(map: maplibregl.Map): void {
  if (!map.hasImage(SWELL_ARROW_IMG_DARK)) {
    const darkImg = createSwellArrowImageData(true);
    if (darkImg) map.addImage(SWELL_ARROW_IMG_DARK, darkImg, { pixelRatio: 2 });
  }
  if (!map.hasImage(SWELL_ARROW_IMG_LIGHT)) {
    const lightImg = createSwellArrowImageData(false);
    if (lightImg) map.addImage(SWELL_ARROW_IMG_LIGHT, lightImg, { pixelRatio: 2 });
  }
}

export function applySwellArrowsToMap(
  map: maplibregl.Map,
  geojson: GeoJSON.FeatureCollection | null,
  visible: boolean,
): void {
  const src = map.getSource<maplibregl.GeoJSONSource>(SWELL_ARROWS_SOURCE);
  const hasData = Boolean(visible && geojson && geojson.features.length > 0);
  if (src) {
    void src.setData(hasData && geojson ? geojson : EMPTY_FC);
  }
  if (map.getLayer(SWELL_ARROWS_LAYER)) {
    map.setLayoutProperty(SWELL_ARROWS_LAYER, 'visibility', hasData ? 'visible' : 'none');
  }
}

export function applyBuoysToMap(
  map: maplibregl.Map,
  geojson: GeoJSON.FeatureCollection | null,
  visible: boolean,
): void {
  const src = map.getSource<maplibregl.GeoJSONSource>(BUOYS_SOURCE);
  const hasData = Boolean(visible && geojson && geojson.features.length > 0);
  if (src) {
    void src.setData(hasData && geojson ? geojson : EMPTY_FC);
  }
  if (map.getLayer(BUOYS_DOT)) {
    map.setLayoutProperty(BUOYS_DOT, 'visibility', hasData ? 'visible' : 'none');
  }
  if (map.getLayer(BUOYS_LABEL)) {
    map.setLayoutProperty(BUOYS_LABEL, 'visibility', hasData ? 'visible' : 'none');
  }
}

const CITY_ANCHOR_LAYER_PRIORITIES = new Map<string, number>([
  ['place_city_large', 10],
  ['label_city_capital', 10],
  ['place_city', 20],
  ['label_city', 20],
  ['place_town', 35],
  ['label_town', 35],
  ['place_village', 55],
  ['label_village', 55],
]);

function resolveCityAnchorPriority(
  layerId: string,
  props: Record<string, unknown> | undefined,
): number {
  const base = CITY_ANCHOR_LAYER_PRIORITIES.get(layerId) ?? 50;
  const rawRank = props?.rank;
  const rankBoost =
    typeof rawRank === 'number' && Number.isFinite(rawRank)
      ? Math.max(0, Math.min(12, Math.round(rawRank)))
      : 6;
  return base + rankBoost;
}

function insertCityAnchorFeature(
  dedup: Map<string, TempCityAnchor>,
  feat: maplibregl.MapGeoJSONFeature,
): void {
  if (feat.geometry.type !== 'Point') return;
  const [lon, lat] = feat.geometry.coordinates;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const priority = resolveCityAnchorPriority(feat.layer.id, feat.properties);
  const prev = dedup.get(key);
  if (!prev || priority < prev.priority) {
    dedup.set(key, { lat, lon, priority });
  }
}

function resolveSourcePlacePriority(
  props: Record<string, unknown> | undefined,
  zoom: number,
): number | null {
  const cls = props?.class;
  if (cls !== 'city' && cls !== 'town' && cls !== 'village') return null;
  if (cls === 'town' && zoom < 5.5) return null;
  if (cls === 'village' && zoom < 9) return null;
  const isCap = typeof props?.capital === 'number' && props.capital <= 4;
  const base = cls === 'city' ? (isCap ? 10 : 20) : cls === 'town' ? 35 : 55;
  const rawRank = props?.rank;
  const rankBoost =
    typeof rawRank === 'number' && Number.isFinite(rawRank)
      ? Math.max(0, Math.min(12, Math.round(rawRank)))
      : 6;
  return base + rankBoost;
}

function collectSourceCityAnchors(map: maplibregl.Map): TempCityAnchor[] {
  if (!map.getSource('openmaptiles')) return [];
  let features: maplibregl.GeoJSONFeature[];
  try {
    features = map.querySourceFeatures('openmaptiles', { sourceLayer: 'place' });
  } catch {
    return [];
  }
  const b = map.getBounds();
  const zoom = map.getZoom();
  const dedup = new Map<string, TempCityAnchor>();
  for (const feat of features) {
    if (feat.geometry.type !== 'Point') continue;
    const [lon, lat] = feat.geometry.coordinates;
    if (lat < b.getSouth() || lat > b.getNorth() || lon < b.getWest() || lon > b.getEast()) {
      continue;
    }
    const priority = resolveSourcePlacePriority(feat.properties, zoom);
    if (priority === null) continue;
    const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    const prev = dedup.get(key);
    if (!prev || priority < prev.priority) dedup.set(key, { lat, lon, priority });
  }
  return Array.from(dedup.values())
    .toSorted((a, b2) => a.priority - b2.priority)
    .slice(0, 200);
}

/**
 * Extracts visible city/town points from the active vector basemap so temperature
 * labels align directly beneath city dots worldwide, falling back to loaded vector
 * place tiles during cold start before initial symbol placement completes.
 */
export function collectRenderedCityAnchors(map: maplibregl.Map): TempCityAnchor[] {
  const activeLayers: string[] = [];
  for (const id of CITY_ANCHOR_LAYER_PRIORITIES.keys()) {
    if (map.getLayer(id)) activeLayers.push(id);
  }
  if (activeLayers.length === 0) return [];

  let features: maplibregl.MapGeoJSONFeature[];
  try {
    features = map.queryRenderedFeatures({ layers: activeLayers });
  } catch {
    features = [];
  }

  const dedup = new Map<string, TempCityAnchor>();
  for (const feat of features) {
    insertCityAnchorFeature(dedup, feat);
  }
  if (dedup.size > 0) {
    return Array.from(dedup.values())
      .toSorted((a, b) => a.priority - b.priority)
      .slice(0, 200);
  }
  return collectSourceCityAnchors(map);
}

export function applyTempLabelsToMap(
  map: maplibregl.Map,
  geojson: GeoJSON.FeatureCollection | null,
  visible: boolean,
): void {
  const src = map.getSource<maplibregl.GeoJSONSource>(TEMP_LABELS_SOURCE);
  const hasData = Boolean(visible && geojson && geojson.features.length > 0);
  if (src) {
    void src.setData(hasData && geojson ? geojson : EMPTY_FC);
  }
  if (map.getLayer(TEMP_LABELS_LAYER)) {
    map.setLayoutProperty(TEMP_LABELS_LAYER, 'visibility', hasData ? 'visible' : 'none');
  }
}
