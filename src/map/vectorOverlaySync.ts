import type * as maplibregl from 'maplibre-gl';
import { buildBaricGlmTileUrl } from '../providers/overlayMeta';
import { buildGeodesicLine } from '../utils/geoMeasure';
import { formatTempDeg } from '../utils/units';
import type {
  CrossSectionBaseline,
  MeasurePoint,
  OverlayState,
  RadarStation,
  ResolvedTheme,
  StormTracksBundle,
  TripCorridorEvaluation,
  TripEndpoint,
  UnitPreferences,
} from '../types/radar';
import {
  ALERTS_FILL,
  ALERTS_LINE,
  ALERTS_SOURCE,
  buildStationsGeoJson,
  GLM_LAYER,
  GLM_SOURCE,
  LSR_LAYER,
  LSR_SOURCE,
  MEASURE_LINE_SOURCE,
  MEASURE_PTS_SOURCE,
  PIN_SOURCE,
  RHI_HOVER_SOURCE,
  RHI_LINE_SOURCE,
  RHI_PTS_SOURCE,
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
  TRIP_LINE_SOURCE,
  TRIP_PTS_SOURCE,
  USER_LOC_SOURCE,
} from './radarMapConstants';

export interface VectorOverlaySyncInput {
  theme: ResolvedTheme;
  proMode: boolean;
  overlays: OverlayState;
  stations: RadarStation[];
  selectedStation: RadarStation | null;
  alertsGeoJson: GeoJSON.FeatureCollection | null;
  spcGeoJson: GeoJSON.FeatureCollection | null;
  lsrGeoJson: GeoJSON.FeatureCollection | null;
  stormTracksBundle: StormTracksBundle | null;
  selectedStormCellId: string | null;
  lightningBucket: number;
  glmProtocolReady?: boolean;
  selectedPin: { lat: number; lon: number } | null;
  userLocation: { lat: number; lon: number } | null;
  measureMode: boolean;
  measurePoints: MeasurePoint[];
  measurePreview: MeasurePoint | null;
  tripOpen?: boolean;
  tripOrigin?: TripEndpoint | null;
  tripDestination?: TripEndpoint | null;
  tripEvaluation?: TripCorridorEvaluation | null;
  tripActiveWaypointIdx?: number | null;
  units: UnitPreferences;
  rhiMode: boolean;
  rhiPoints: MeasurePoint[];
  rhiPreview: MeasurePoint | null;
  rhiBaseline: CrossSectionBaseline | null;
  rhiHoverCoord: MeasurePoint | null;
}

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

const STORM_LAYER_IDS = [
  STORM_CONES_FILL,
  STORM_CONES_LINE,
  STORM_PAST_LINE,
  STORM_TRACKS_CASING,
  STORM_TRACKS_LINE,
  STORM_WAYPOINTS_DOT,
  STORM_WAYPOINTS_LABEL,
  STORM_CELLS_HALO,
  STORM_CELLS_DOT,
  STORM_CELLS_LABEL,
] as const;

function pointFeatureCollection(
  pt: { lat: number; lon: number } | null,
): GeoJSON.FeatureCollection {
  if (!pt) return EMPTY_FC;
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [pt.lon, pt.lat] },
        properties: {},
      },
    ],
  };
}

function syncGlmLightningOverlay(
  map: maplibregl.Map,
  anchor: string | undefined,
  theme: ResolvedTheme,
  enabled: boolean,
  lightningBucket: number,
): void {
  if (!enabled) {
    if (map.getLayer(GLM_LAYER)) map.removeLayer(GLM_LAYER);
    if (map.getSource(GLM_SOURCE)) map.removeSource(GLM_SOURCE);
    return;
  }

  const glmUrl = buildBaricGlmTileUrl(theme, lightningBucket);
  const existingGlm = map.getSource<maplibregl.RasterTileSource>(GLM_SOURCE);
  if (existingGlm?.tiles?.[0] !== glmUrl || !map.getLayer(GLM_LAYER)) {
    if (map.getLayer(GLM_LAYER)) map.removeLayer(GLM_LAYER);
    if (map.getSource(GLM_SOURCE)) map.removeSource(GLM_SOURCE);
    map.addSource(GLM_SOURCE, {
      type: 'raster',
      tiles: [glmUrl],
      tileSize: 256,
      maxzoom: 7,
    });
    map.addLayer(
      {
        id: GLM_LAYER,
        type: 'raster',
        source: GLM_SOURCE,
        paint: {
          'raster-opacity': theme === 'dark' ? 0.96 : 0.92,
          'raster-fade-duration': 150,
          'raster-resampling': 'linear',
        },
      },
      anchor,
    );
  }
}

function syncVectorOverlayGroup(
  map: maplibregl.Map,
  sourceId: string,
  layerIds: readonly string[],
  data: GeoJSON.FeatureCollection | null,
  visible: boolean,
): void {
  const src = map.getSource<maplibregl.GeoJSONSource>(sourceId);
  if (!src || !map.getLayer(layerIds[0])) return;
  if (data) void src.setData(data);
  const vis = visible ? 'visible' : 'none';
  for (const layerId of layerIds) {
    map.setLayoutProperty(layerId, 'visibility', vis);
  }
}

function syncPolygonAndPointOverlays(
  map: maplibregl.Map,
  props: Pick<
    VectorOverlaySyncInput,
    'proMode' | 'overlays' | 'alertsGeoJson' | 'spcGeoJson' | 'lsrGeoJson'
  >,
): void {
  syncVectorOverlayGroup(
    map,
    ALERTS_SOURCE,
    [ALERTS_FILL, ALERTS_LINE],
    props.alertsGeoJson,
    props.overlays.nwsAlerts,
  );
  syncVectorOverlayGroup(
    map,
    SPC_SOURCE,
    [SPC_FILL, SPC_LINE],
    props.spcGeoJson,
    props.proMode && props.overlays.spcOutlook,
  );
  syncVectorOverlayGroup(
    map,
    LSR_SOURCE,
    [LSR_LAYER],
    props.lsrGeoJson,
    props.proMode && props.overlays.stormReports,
  );
}

function syncStormTracksOverlay(
  map: maplibregl.Map,
  stormTracksEnabled: boolean,
  stormTracksBundle: StormTracksBundle | null,
  selectedStormCellId: string | null,
): void {
  const stormVis = stormTracksEnabled && stormTracksBundle ? 'visible' : 'none';
  const conesSrc = map.getSource<maplibregl.GeoJSONSource>(STORM_CONES_SOURCE);
  const tracksSrc = map.getSource<maplibregl.GeoJSONSource>(STORM_TRACKS_SOURCE);
  const wpSrc = map.getSource<maplibregl.GeoJSONSource>(STORM_WAYPOINTS_SOURCE);
  const cellsSrc = map.getSource<maplibregl.GeoJSONSource>(STORM_CELLS_SOURCE);

  if (stormTracksBundle) {
    if (conesSrc) void conesSrc.setData(stormTracksBundle.conesGeoJson);
    if (tracksSrc) void tracksSrc.setData(stormTracksBundle.tracksGeoJson);
    if (wpSrc) void wpSrc.setData(stormTracksBundle.waypointsGeoJson);
    if (cellsSrc) {
      const features: GeoJSON.Feature[] = stormTracksBundle.cellsGeoJson.features.map((f) => ({
        type: 'Feature',
        geometry: f.geometry,
        properties: Object.assign({}, f.properties, {
          selected: f.properties?.id === selectedStormCellId ? 1 : 0,
        }),
      }));
      void cellsSrc.setData({ type: 'FeatureCollection', features });
    }
  }

  for (const lid of STORM_LAYER_IDS) {
    if (map.getLayer(lid)) map.setLayoutProperty(lid, 'visibility', stormVis);
  }
}

function syncStationAndUserMarkers(
  map: maplibregl.Map,
  props: Pick<
    VectorOverlaySyncInput,
    'proMode' | 'overlays' | 'stations' | 'selectedStation' | 'userLocation' | 'selectedPin'
  >,
): void {
  const stSrc = map.getSource<maplibregl.GeoJSONSource>(STATIONS_SOURCE);
  if (stSrc && map.getLayer(STATIONS_DOT)) {
    void stSrc.setData(buildStationsGeoJson(props.stations, props.selectedStation?.id ?? null));
    const vis = props.proMode && props.overlays.radarDomes ? 'visible' : 'none';
    map.setLayoutProperty(STATIONS_GLOW, 'visibility', vis);
    map.setLayoutProperty(STATIONS_DOT, 'visibility', vis);
    map.setLayoutProperty(STATIONS_LABEL, 'visibility', vis);
  }

  const userSrc = map.getSource<maplibregl.GeoJSONSource>(USER_LOC_SOURCE);
  if (userSrc) {
    void userSrc.setData(pointFeatureCollection(props.userLocation));
  }

  const pinSrc = map.getSource<maplibregl.GeoJSONSource>(PIN_SOURCE);
  if (pinSrc) {
    void pinSrc.setData(pointFeatureCollection(props.selectedPin));
  }
}

function syncMeasureOverlay(
  map: maplibregl.Map,
  measureMode: boolean,
  measurePoints: MeasurePoint[],
  measurePreview: MeasurePoint | null,
): void {
  const mLineSrc = map.getSource<maplibregl.GeoJSONSource>(MEASURE_LINE_SOURCE);
  const mPtsSrc = map.getSource<maplibregl.GeoJSONSource>(MEASURE_PTS_SOURCE);
  if (!mLineSrc || !mPtsSrc) return;

  const startPt = measureMode ? measurePoints[0] : undefined;
  const endPt = measureMode ? (measurePoints[1] ?? measurePreview ?? undefined) : undefined;
  const pts: GeoJSON.Feature[] = [];
  if (startPt) {
    pts.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [startPt.lon, startPt.lat] },
      properties: { role: 'start', label: 'A' },
    });
  }
  if (endPt) {
    pts.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [endPt.lon, endPt.lat] },
      properties: { role: 'end', label: 'B' },
    });
  }
  void mPtsSrc.setData({ type: 'FeatureCollection', features: pts });
  void mLineSrc.setData(
    startPt && endPt
      ? {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: {
                type: 'LineString',
                coordinates: buildGeodesicLine(startPt, endPt),
              },
              properties: {},
            },
          ],
        }
      : EMPTY_FC,
  );
}

function buildTripWaypointFeatures(
  evaluation: TripCorridorEvaluation,
  activeWaypointIdx: number | null | undefined,
  units: UnitPreferences,
): GeoJSON.Feature[] {
  const lastWpIdx = evaluation.waypoints.length - 1;
  return evaluation.waypoints.map((wp) => {
    const isEnd = wp.index === 0 || wp.index === lastWpIdx;
    const label =
      wp.index === 0 ? 'A' : wp.index === lastWpIdx ? 'B' : formatTempDeg(wp.tempC, units);
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [wp.lon, wp.lat] },
      properties: {
        wpIndex: wp.index,
        label,
        color: wp.color,
        isEnd: isEnd ? 1 : 0,
        isActive: activeWaypointIdx === wp.index ? 1 : 0,
      },
    };
  });
}

function syncTripOverlay(
  map: maplibregl.Map,
  props: Pick<
    VectorOverlaySyncInput,
    | 'tripOpen'
    | 'tripOrigin'
    | 'tripDestination'
    | 'tripEvaluation'
    | 'tripActiveWaypointIdx'
    | 'units'
  >,
): void {
  const tripLineSrc = map.getSource<maplibregl.GeoJSONSource>(TRIP_LINE_SOURCE);
  const tripPtsSrc = map.getSource<maplibregl.GeoJSONSource>(TRIP_PTS_SOURCE);
  if (!tripLineSrc || !tripPtsSrc) return;

  if (props.tripOpen && props.tripEvaluation) {
    void tripLineSrc.setData({
      type: 'FeatureCollection',
      features: props.tripEvaluation.segments.map((seg) => ({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: seg.coordinates },
        properties: { color: seg.color, tier: seg.tier },
      })),
    });
    void tripPtsSrc.setData({
      type: 'FeatureCollection',
      features: buildTripWaypointFeatures(
        props.tripEvaluation,
        props.tripActiveWaypointIdx,
        props.units,
      ),
    });
    return;
  }

  void tripLineSrc.setData(EMPTY_FC);
  if (props.tripOpen && (props.tripOrigin || props.tripDestination)) {
    const pendingPts: GeoJSON.Feature[] = [];
    if (props.tripOrigin) {
      pendingPts.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [props.tripOrigin.lon, props.tripOrigin.lat] },
        properties: { label: 'A', color: '#22c55e', isEnd: 1, isActive: 0 },
      });
    }
    if (props.tripDestination) {
      pendingPts.push({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [props.tripDestination.lon, props.tripDestination.lat],
        },
        properties: { label: 'B', color: '#38bdf8', isEnd: 1, isActive: 0 },
      });
    }
    void tripPtsSrc.setData({ type: 'FeatureCollection', features: pendingPts });
    return;
  }

  void tripPtsSrc.setData(EMPTY_FC);
}

function buildRhiEndpointFeatures(
  rStart: MeasurePoint | undefined,
  rEnd: MeasurePoint | undefined,
): GeoJSON.Feature[] {
  const pts: GeoJSON.Feature[] = [];
  if (rStart) {
    pts.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [rStart.lon, rStart.lat] },
      properties: { label: 'A' },
    });
  }
  if (rEnd) {
    pts.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [rEnd.lon, rEnd.lat] },
      properties: { label: 'B' },
    });
  }
  return pts;
}

function syncRhiOverlay(
  map: maplibregl.Map,
  props: Pick<
    VectorOverlaySyncInput,
    'rhiMode' | 'rhiPoints' | 'rhiPreview' | 'rhiBaseline' | 'rhiHoverCoord'
  >,
): void {
  const rhiLineSrc = map.getSource<maplibregl.GeoJSONSource>(RHI_LINE_SOURCE);
  const rhiPtsSrc = map.getSource<maplibregl.GeoJSONSource>(RHI_PTS_SOURCE);
  const rhiHoverSrc = map.getSource<maplibregl.GeoJSONSource>(RHI_HOVER_SOURCE);

  if (rhiLineSrc && rhiPtsSrc) {
    const rStart = props.rhiMode ? (props.rhiBaseline?.start ?? props.rhiPoints[0]) : undefined;
    const rEnd = props.rhiMode
      ? (props.rhiBaseline?.end ?? props.rhiPoints[1] ?? props.rhiPreview ?? undefined)
      : undefined;
    void rhiPtsSrc.setData({
      type: 'FeatureCollection',
      features: buildRhiEndpointFeatures(rStart, rEnd),
    });
    void rhiLineSrc.setData(
      rStart && rEnd
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'LineString',
                  coordinates: buildGeodesicLine(rStart, rEnd, 48),
                },
                properties: {},
              },
            ],
          }
        : EMPTY_FC,
    );
  }

  if (rhiHoverSrc) {
    void rhiHoverSrc.setData(pointFeatureCollection(props.rhiMode ? props.rhiHoverCoord : null));
  }
}

export function syncOverlaysAndVectors(
  map: maplibregl.Map,
  anchor: string | undefined,
  props: VectorOverlaySyncInput,
): void {
  syncGlmLightningOverlay(
    map,
    anchor,
    props.theme,
    props.overlays.lightning && (props.glmProtocolReady ?? true),
    props.lightningBucket,
  );
  syncPolygonAndPointOverlays(map, props);
  syncStormTracksOverlay(
    map,
    props.overlays.stormTracks,
    props.stormTracksBundle,
    props.selectedStormCellId,
  );
  syncStationAndUserMarkers(map, props);
  syncMeasureOverlay(map, props.measureMode, props.measurePoints, props.measurePreview);
  syncTripOverlay(map, props);
  syncRhiOverlay(map, props);
}
