import type { MutableRefObject } from 'react';
import type { DualPaneSyncBus } from '../utils/dualPaneSync';
import type { Level2ScanRef } from '../nexrad/s3Client';
import type { SteeringVector } from '../providers/steeringFlow';
import type {
  AirQualityMode,
  BasemapStyle,
  BuoyObservation,
  CompositeMode,
  CrossSectionBaseline,
  CursorTelemetry,
  ForecastAccumStep,
  Level2Volume,
  MeasurePoint,
  MetarObservation,
  OverlayState,
  PaletteId,
  PrecipAccumMode,
  RadarQualityState,
  RadarStation,
  ResolvedTheme,
  SingleSiteProduct,
  SnotelObservation,
  StormCellAttribute,
  StormMotionVector,
  StormTracksBundle,
  TdwrProduct,
  TempOverlayField,
  TimelineFrame,
  TripCorridorEvaluation,
  TripEndpoint,
  TripWaypointForecast,
  TropicalCyclone,
  TropicalCyclonesBundle,
  UnitPreferences,
  WeatherAlertFeature,
  WindAltitude,
} from '../types/radar';
import type { MapCaptureHandle } from '../utils/stormClipExporter';

export interface CameraCommand {
  center: [number, number];
  zoom: number;
  nonce: number;
  /** Offset center into visible upper window when mobile bottom sheet opens. */
  bottomSheetPadding?: boolean;
}

export interface ZoomCommand {
  delta: number;
  nonce: number;
}

export interface RadarMapProps {
  theme: ResolvedTheme;
  basemap: BasemapStyle;
  initialCenter: [number, number];
  initialZoom: number;
  initialBearing?: number;
  initialPitch?: number;
  view3D: boolean;
  terrainExaggeration: number;
  buildings3D: boolean;
  stormRelief3D: boolean;
  estimatedRelief3D: boolean;
  compositeMode: CompositeMode;
  winterPrecip: boolean;
  autoHiRes?: boolean;
  palette: PaletteId;
  radarOpacity: number;
  cloudOpacity?: number;
  smoothRadar: boolean;
  frames: TimelineFrame[];
  activeFrameIndex: number;
  liveFrameIndex: number;
  isPlaying: boolean;
  speed: number;
  loopPrimed: boolean;
  canadaLoopPrimed: boolean;
  futureEnabled: boolean;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  isobarsEnabled: boolean;
  frontsEnabled?: boolean;
  metarsEnabled?: boolean;
  snotelEnabled?: boolean;
  airQualityMode?: AirQualityMode;
  precipAccumMode?: PrecipAccumMode;
  forecastAccumStep?: ForecastAccumStep;
  tropicalEnabled?: boolean;
  tropicalBundle?: TropicalCyclonesBundle | null;
  wavesEnabled: boolean;
  tempEnabled: boolean;
  tempField?: TempOverlayField;
  units: UnitPreferences;
  liquidFlow: boolean;
  minDbz: number;
  stormBloom: boolean;
  proMode: boolean;
  overlays: OverlayState;
  stations: RadarStation[];
  selectedStation: RadarStation | null;
  level2Volume: Level2Volume | null;
  level2Scans: Level2ScanRef[];
  level2Volumes: Record<string, Level2Volume>;
  level2ActiveIndex: number;
  onLevel2FrameChange: (index: number) => void;
  selectedMoment: SingleSiteProduct;
  selectedElevationDeg: number;
  stormMotion: StormMotionVector;
  splitView: boolean;
  secondaryMoment: SingleSiteProduct;
  volumetric3D: boolean;
  volCutoffDbz: number;
  volExaggeration: number;
  volDensity: number;
  dualPaneSyncBus: DualPaneSyncBus;
  rhiMode: boolean;
  rhiPoints: MeasurePoint[];
  rhiPreview: MeasurePoint | null;
  rhiBaseline: CrossSectionBaseline | null;
  rhiHoverCoord: MeasurePoint | null;
  onRhiClick?: (pt: MeasurePoint) => void;
  onRhiPreview?: (pt: MeasurePoint | null) => void;
  tdwrProduct: TdwrProduct;
  alertsGeoJson: GeoJSON.FeatureCollection | null;
  alertsList: WeatherAlertFeature[];
  spcGeoJson: GeoJSON.FeatureCollection | null;
  lsrGeoJson: GeoJSON.FeatureCollection | null;
  stormTracksBundle: StormTracksBundle | null;
  selectedStormCellId: string | null;
  lightningBucket: number;
  satelliteBucket: number;
  selectedPin: { lat: number; lon: number } | null;
  userLocation: { lat: number; lon: number } | null;
  measureMode: boolean;
  onToggleMeasureMode?: () => void;
  measurePoints: MeasurePoint[];
  measurePreview: MeasurePoint | null;
  onMeasureClick?: (pt: MeasurePoint) => void;
  onMeasurePreview?: (pt: MeasurePoint | null) => void;
  onMeasureSteeringChange?: (steering: SteeringVector | null) => void;
  tripOpen?: boolean;
  tripPickingSlot?: 'origin' | 'destination' | null;
  tripOrigin?: TripEndpoint | null;
  tripDestination?: TripEndpoint | null;
  tripEvaluation?: TripCorridorEvaluation | null;
  tripActiveWaypointIdx?: number | null;
  onToggleTripOpen?: () => void;
  onTripMapPick?: (lat: number, lon: number) => void;
  onSelectTripWaypoint?: (wp: TripWaypointForecast) => void;
  clipOpen?: boolean;
  clipRecording?: boolean;
  onToggleClipOpen?: () => void;
  onLocateMe?: () => void;
  hasUserLocation?: boolean;
  locating?: boolean;
  activeLayersCount?: number;
  mapCaptureRef?: MutableRefObject<MapCaptureHandle | null>;
  cameraCommand: CameraCommand | null;
  zoomCommand?: ZoomCommand | null;
  onMapClick: (lat: number, lon: number) => void;
  onSelectBuoy?: (buoy: BuoyObservation) => void;
  onSelectMetar?: (metar: MetarObservation) => void;
  onSelectSnotel?: (obs: SnotelObservation) => void;
  onSelectTropicalCyclone?: (storm: TropicalCyclone) => void;
  onSelectStation: (station: RadarStation) => void;
  onSelectAlert: (alert: WeatherAlertFeature) => void;
  onSelectStormCell: (cell: StormCellAttribute | null) => void;
  onTelemetryChange: (telemetry: CursorTelemetry | null) => void;
  onFrameReadinessChange: (readyIndices: number[]) => void;
  onPlaybackFrameChange: (index: number) => void;
  onQualityChange: (quality: RadarQualityState) => void;
  onBasemapLoadingChange?: (loading: boolean) => void;
  onCameraChange?: (view: {
    center: [number, number];
    zoom: number;
    bearing: number;
    pitch: number;
    userInitiated: boolean;
  }) => void;
}

export interface LoopRange {
  start: number;
  end: number;
  count: number;
}

export interface CompositeRefs {
  frameUrlsRef: { current: string[] };
  caUrlsRef: { current: string[] };
  hiresUrlRef: { current: string };
  hiresLoadedRef: { current: boolean };
  lastOpacityRef: { current: Map<string, number> };
}

export const COMP_PREFIX = 'baric-comp-frame-';
export const CA_PREFIX = 'baric-ca-frame-';
export const HIRES_ACTIVE = 'baric-comp-hires';
export const GLM_SOURCE = 'baric-glm-lightning-src';
export const GLM_LAYER = 'baric-glm-lightning-layer';
export const STORM_CONES_SOURCE = 'baric-storm-cones-src';
export const STORM_CONES_FILL = 'baric-storm-cones-fill';
export const STORM_CONES_LINE = 'baric-storm-cones-line';
export const STORM_TRACKS_SOURCE = 'baric-storm-tracks-src';
export const STORM_PAST_LINE = 'baric-storm-past-line';
export const STORM_TRACKS_CASING = 'baric-storm-tracks-casing';
export const STORM_TRACKS_LINE = 'baric-storm-tracks-line';
export const STORM_WAYPOINTS_SOURCE = 'baric-storm-waypoints-src';
export const STORM_WAYPOINTS_DOT = 'baric-storm-waypoints-dot';
export const STORM_WAYPOINTS_LABEL = 'baric-storm-waypoints-label';
export const STORM_CELLS_SOURCE = 'baric-storm-cells-src';
export const STORM_CELLS_HALO = 'baric-storm-cells-halo';
export const STORM_CELLS_DOT = 'baric-storm-cells-dot';
export const STORM_CELLS_LABEL = 'baric-storm-cells-label';
export const ISOBARS_SOURCE = 'baric-isobars-src';
export const ISOBARS_LINE = 'baric-isobars-line';
export const ISOBARS_LABEL = 'baric-isobars-label';
export const CENTERS_SOURCE = 'baric-centers-src';
export const CENTERS_BADGE = 'baric-centers-badge';
export const FRONTS_SOURCE = 'baric-fronts-src';
export const FRONTS_LINE = 'baric-fronts-line';
export const FRONTS_DASHED = 'baric-fronts-dashed';
export const FRONTS_SYMBOLS = 'baric-fronts-symbols';
export const FRONTS_CENTERS_SOURCE = 'baric-fronts-centers-src';
export const FRONTS_CENTERS_BADGE = 'baric-fronts-centers-badge';
export const METARS_SOURCE = 'baric-metars-src';
export const METARS_WIND = 'baric-metars-wind';
export const METARS_DOT = 'baric-metars-dot';
export const METARS_LABEL = 'baric-metars-label';
export const SNOTEL_SOURCE = 'baric-snotel-src';
export const SNOTEL_DOT = 'baric-snotel-dot';
export const SNOTEL_LABEL = 'baric-snotel-label';
export const SWELL_ARROWS_SOURCE = 'baric-swell-arrows-src';
export const SWELL_ARROWS_LAYER = 'baric-swell-arrows-layer';
export const SWELL_ARROW_IMG_DARK = 'baric-swell-arrow-dark';
export const SWELL_ARROW_IMG_LIGHT = 'baric-swell-arrow-light';
export const BUOYS_SOURCE = 'baric-buoys-src';
export const BUOYS_DOT = 'baric-buoys-dot';
export const BUOYS_LABEL = 'baric-buoys-label';
export const TEMP_LABELS_SOURCE = 'baric-temp-labels-src';
export const TEMP_LABELS_LAYER = 'baric-temp-labels-layer';
export const SMOKE_SOURCE = 'baric-smoke-src';
export const SMOKE_FILL = 'baric-smoke-fill';
export const SMOKE_LINE = 'baric-smoke-line';
export const AQI_LABELS_SOURCE = 'baric-aqi-labels-src';
export const AQI_LABELS_LAYER = 'baric-aqi-labels-layer';
export const AIRNOW_MONITORS_SOURCE = 'baric-airnow-monitors-src';
export const AIRNOW_MONITORS_DOT = 'baric-airnow-monitors-dot';
export const AIRNOW_MONITORS_LABEL = 'baric-airnow-monitors-label';
export const ACCUM_US_24H_SOURCE = 'baric-accum-us-24h-src';
export const ACCUM_US_24H_LAYER = 'baric-accum-us-24h-layer';
export const ACCUM_US_72H_SOURCE = 'baric-accum-us-72h-src';
export const ACCUM_US_72H_LAYER = 'baric-accum-us-72h-layer';
export const ACCUM_US_SNOW_SOURCE = 'baric-accum-us-snow-src';
export const ACCUM_US_SNOW_LAYER = 'baric-accum-us-snow-layer';
export const FORECAST_NDFD_SOURCE = 'baric-fcst-ndfd-src';
export const FORECAST_NDFD_FILL = 'baric-fcst-ndfd-fill';
export const FORECAST_NDFD_LINE = 'baric-fcst-ndfd-line';
export const FORECAST_WPC_QPF_SOURCE = 'baric-fcst-wpc-qpf-src';
export const FORECAST_WPC_QPF_LAYER = 'baric-fcst-wpc-qpf-layer';
export const ACCUM_LABELS_SOURCE = 'baric-accum-labels-src';
export const ACCUM_LABELS_LAYER = 'baric-accum-labels-layer';
export const TROPICAL_OUTLOOK_SOURCE = 'baric-tropical-outlook-src';
export const TROPICAL_OUTLOOK_FILL = 'baric-tropical-outlook-fill';
export const TROPICAL_OUTLOOK_LINE = 'baric-tropical-outlook-line';
export const TROPICAL_WIND_SOURCE = 'baric-tropical-wind-src';
export const TROPICAL_WIND_FILL = 'baric-tropical-wind-fill';
export const TROPICAL_CONES_SOURCE = 'baric-tropical-cones-src';
export const TROPICAL_CONES_FILL = 'baric-tropical-cones-fill';
export const TROPICAL_CONES_LINE = 'baric-tropical-cones-line';
export const TROPICAL_WATCHES_SOURCE = 'baric-tropical-watches-src';
export const TROPICAL_WATCHES_LINE = 'baric-tropical-watches-line';
export const TROPICAL_TRACKS_SOURCE = 'baric-tropical-tracks-src';
export const TROPICAL_TRACKS_CASING = 'baric-tropical-tracks-casing';
export const TROPICAL_TRACKS_LINE = 'baric-tropical-tracks-line';
export const TROPICAL_EYES_SOURCE = 'baric-tropical-eyes-src';
export const TROPICAL_EYES_SYMBOL = 'baric-tropical-eyes-symbol';
export const TROPICAL_EYES_LABEL = 'baric-tropical-eyes-label';
export const TDWR_SOURCE = 'baric-tdwr-src';
export const TDWR_LAYER = 'baric-tdwr-layer';
export const SPC_SOURCE = 'baric-spc-src';
export const SPC_FILL = 'baric-spc-fill';
export const SPC_LINE = 'baric-spc-line';
export const ALERTS_SOURCE = 'baric-alerts-src';
export const ALERTS_FILL = 'baric-alerts-fill';
export const ALERTS_LINE = 'baric-alerts-line';
export const RINGS_SOURCE = 'baric-rings-src';
export const RINGS_LINE = 'baric-rings-line';
export const LSR_SOURCE = 'baric-lsr-src';
export const LSR_LAYER = 'baric-lsr-layer';
export const STATIONS_SOURCE = 'baric-stations-src';
export const STATIONS_GLOW = 'baric-stations-glow';
export const STATIONS_DOT = 'baric-stations-dot';
export const STATIONS_LABEL = 'baric-stations-label';
export const USER_LOC_SOURCE = 'baric-user-loc-src';
export const USER_LOC_PULSE = 'baric-user-loc-pulse';
export const USER_LOC_DOT = 'baric-user-loc-dot';
export const PIN_SOURCE = 'baric-pin-src';
export const PIN_RING = 'baric-pin-ring';
export const PIN_DOT = 'baric-pin-dot';
export const MEASURE_LINE_SOURCE = 'baric-measure-line-src';
export const MEASURE_LINE_CASING = 'baric-measure-line-casing';
export const MEASURE_LINE_LAYER = 'baric-measure-line';
export const MEASURE_PTS_SOURCE = 'baric-measure-pts-src';
export const MEASURE_PTS_LAYER = 'baric-measure-pts';
export const MEASURE_PTS_LABEL = 'baric-measure-pts-label';
export const TRIP_LINE_SOURCE = 'baric-trip-line-src';
export const TRIP_LINE_CASING = 'baric-trip-line-casing';
export const TRIP_LINE_LAYER = 'baric-trip-line';
export const TRIP_PTS_SOURCE = 'baric-trip-pts-src';
export const TRIP_PTS_LAYER = 'baric-trip-pts';
export const TRIP_PTS_LABEL = 'baric-trip-pts-label';
export const RHI_LINE_SOURCE = 'baric-rhi-line-src';
export const RHI_LINE_CASING = 'baric-rhi-line-casing';
export const RHI_LINE_LAYER = 'baric-rhi-line';
export const RHI_PTS_SOURCE = 'baric-rhi-pts-src';
export const RHI_PTS_LAYER = 'baric-rhi-pts';
export const RHI_PTS_LABEL = 'baric-rhi-pts-label';
export const RHI_HOVER_SOURCE = 'baric-rhi-hover-src';
export const RHI_HOVER_LAYER = 'baric-rhi-hover';

function findReadyAnchor(ready: Set<number>, totalFrames: number, liveIdx: number): number {
  const clampedLive = Math.max(0, Math.min(totalFrames - 1, liveIdx));
  if (ready.has(clampedLive)) return clampedLive;

  for (let i = clampedLive - 1; i >= 0; i--) {
    if (ready.has(i)) return i;
  }
  for (let i = totalFrames - 1; i >= 0; i--) {
    if (ready.has(i)) return i;
  }
  return -1;
}

export function computeContiguousLoopRange(
  ready: Set<number>,
  totalFrames: number,
  liveIdx: number,
): LoopRange {
  if (totalFrames <= 0 || ready.size === 0) {
    return { start: 0, end: 0, count: 0 };
  }
  const anchor = findReadyAnchor(ready, totalFrames, liveIdx);
  if (anchor === -1) return { start: 0, end: 0, count: 0 };

  let start = anchor;
  while (start > 0 && ready.has(start - 1)) start--;
  let end = anchor;
  while (end < totalFrames - 1 && ready.has(end + 1)) end++;
  return { start, end, count: end - start + 1 };
}

export function buildStationsGeoJson(
  stations: RadarStation[],
  selectedId: string | null,
): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: stations.map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: {
        id: s.id,
        name: s.name,
        stationType: s.stationType,
        selected: s.id === selectedId ? 1 : 0,
      },
    })),
  };
}
