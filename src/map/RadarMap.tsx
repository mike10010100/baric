import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { Route, Ruler, Video, X } from 'lucide-react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';

maplibregl.setWorkerUrl(maplibreWorkerUrl);
import { PolarRadarLayer, type PolarSweepRef } from '../nexrad/PolarRadarLayer';
import { VolumetricRadarLayer } from '../nexrad/VolumetricRadarLayer';
import { resolveRawMoment, selectSweepForMoment } from '../nexrad/level2Parser';
import {
  applyStormRelativeVelocity,
  buildRangeRingsGeoJson,
  samplePolarTilt,
} from '../nexrad/polarMath';
import type { Level2ScanRef } from '../nexrad/s3Client';
import type { DualPaneSyncBus } from '../components/SplitRadarPane';
import {
  estimateEchoTopKftFromDbz,
  isPointInNoaaEchoTops,
  onEchoTopsCached,
  sampleEchoTopAt,
} from '../providers/echoTops';
import {
  generateIsobarsFromGrid,
  type IsobarGeoJsonBundle,
} from '../providers/isobars';
import type {
  IsobarWorkerRequest,
  IsobarWorkerResponse,
} from '../providers/isobarWorker';
import {
  buildBaricGlmTileUrl,
  getCachedGlmFlashes,
  onGlmFlashesUpdated,
  registerBaricGlmProtocol,
} from '../providers/lightning';
import { registerBaricSatProtocol } from '../providers/satellite';
import {
  buildBaricTileUrl,
  onTileFieldCached,
  registerBaricTileProtocol,
  sampleCompositeAt,
} from '../providers/tileHarmonizer';
import {
  sampleSteeringVectorAt,
  setSharedWindGrid,
  type SteeringVector,
} from '../providers/steeringFlow';
import {
  computeVectorShearKt,
  fetchWindGrid,
  samplePressureAt,
  sampleUpperWindAt,
  sampleWindAt,
  windGridCoversViewport,
} from '../providers/wind';
import { buildGeodesicLine } from '../utils/geoMeasure';
import type { MapCaptureHandle } from '../utils/stormClipExporter';
import type {
  BasemapStyle,
  CompositeMode,
  CrossSectionBaseline,
  CursorTelemetry,
  Level2Volume,
  MeasurePoint,
  OverlayState,
  PaletteId,
  RadarQualityState,
  RadarStation,
  ResolvedTheme,
  SingleSiteProduct,
  StormCellAttribute,
  StormMotionVector,
  StormTracksBundle,
  TdwrProduct,
  TimelineFrame,
  TripCorridorEvaluation,
  TripEndpoint,
  UnitsSystem,
  WeatherAlertFeature,
  WindAltitude,
  WindGrid,
} from '../types/radar';
import { GpuRadarLayer } from './GpuRadarLayer';
import { GpuSatelliteLayer } from './GpuSatelliteLayer';
import { StormColumns3DLayer } from './StormColumns3DLayer';
import { StormReliefLayer } from './StormReliefLayer';
import { WindParticleLayer } from './WindParticleLayer';
import {
  findRadarAnchorLayer,
  loadBasemapStyle,
  registerBaricUsgsProtocol,
} from './basemap';
import { apply3DWorldState } from './terrain3d';
import { detectWebGL2Support } from './webglSupport';

const LazyFallbackRadarMap = lazy(() => import('./FallbackRadarMap'));

export interface CameraCommand {
  center: [number, number];
  zoom: number;
  nonce: number;
  /** Offset center into visible upper window when mobile bottom sheet opens. */
  bottomSheetPadding?: boolean;
}

interface RadarMapProps {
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
  units: UnitsSystem;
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
  clipOpen?: boolean;
  clipRecording?: boolean;
  onToggleClipOpen?: () => void;
  mapCaptureRef?: React.MutableRefObject<MapCaptureHandle | null>;
  cameraCommand: CameraCommand | null;
  onMapClick: (lat: number, lon: number) => void;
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

const COMP_PREFIX = 'baric-comp-frame-';
const CA_PREFIX = 'baric-ca-frame-';
const HIRES_ACTIVE = 'baric-comp-hires';
const GLM_SOURCE = 'baric-glm-lightning-src';
const GLM_LAYER = 'baric-glm-lightning-layer';
const STORM_CONES_SOURCE = 'baric-storm-cones-src';
const STORM_CONES_FILL = 'baric-storm-cones-fill';
const STORM_CONES_LINE = 'baric-storm-cones-line';
const STORM_TRACKS_SOURCE = 'baric-storm-tracks-src';
const STORM_TRACKS_CASING = 'baric-storm-tracks-casing';
const STORM_TRACKS_LINE = 'baric-storm-tracks-line';
const STORM_WAYPOINTS_SOURCE = 'baric-storm-waypoints-src';
const STORM_WAYPOINTS_DOT = 'baric-storm-waypoints-dot';
const STORM_WAYPOINTS_LABEL = 'baric-storm-waypoints-label';
const STORM_CELLS_SOURCE = 'baric-storm-cells-src';
const STORM_CELLS_HALO = 'baric-storm-cells-halo';
const STORM_CELLS_DOT = 'baric-storm-cells-dot';
const STORM_CELLS_LABEL = 'baric-storm-cells-label';
const ISOBARS_SOURCE = 'baric-isobars-src';
const ISOBARS_LINE = 'baric-isobars-line';
const ISOBARS_LABEL = 'baric-isobars-label';
const CENTERS_SOURCE = 'baric-centers-src';
const CENTERS_BADGE = 'baric-centers-badge';
const TDWR_SOURCE = 'baric-tdwr-src';
const TDWR_LAYER = 'baric-tdwr-layer';
const SPC_SOURCE = 'baric-spc-src';
const SPC_FILL = 'baric-spc-fill';
const SPC_LINE = 'baric-spc-line';
const ALERTS_SOURCE = 'baric-alerts-src';
const ALERTS_FILL = 'baric-alerts-fill';
const ALERTS_LINE = 'baric-alerts-line';
const RINGS_SOURCE = 'baric-rings-src';
const RINGS_LINE = 'baric-rings-line';
const LSR_SOURCE = 'baric-lsr-src';
const LSR_LAYER = 'baric-lsr-layer';
const STATIONS_SOURCE = 'baric-stations-src';
const STATIONS_GLOW = 'baric-stations-glow';
const STATIONS_DOT = 'baric-stations-dot';
const STATIONS_LABEL = 'baric-stations-label';
const USER_LOC_SOURCE = 'baric-user-loc-src';
const USER_LOC_PULSE = 'baric-user-loc-pulse';
const USER_LOC_DOT = 'baric-user-loc-dot';
const PIN_SOURCE = 'baric-pin-src';
const PIN_RING = 'baric-pin-ring';
const PIN_DOT = 'baric-pin-dot';
const MEASURE_LINE_SOURCE = 'baric-measure-line-src';
const MEASURE_LINE_CASING = 'baric-measure-line-casing';
const MEASURE_LINE_LAYER = 'baric-measure-line';
const MEASURE_PTS_SOURCE = 'baric-measure-pts-src';
const MEASURE_PTS_LAYER = 'baric-measure-pts';
const MEASURE_PTS_LABEL = 'baric-measure-pts-label';
const TRIP_LINE_SOURCE = 'baric-trip-line-src';
const TRIP_LINE_CASING = 'baric-trip-line-casing';
const TRIP_LINE_LAYER = 'baric-trip-line';
const TRIP_PTS_SOURCE = 'baric-trip-pts-src';
const TRIP_PTS_LAYER = 'baric-trip-pts';
const TRIP_PTS_LABEL = 'baric-trip-pts-label';
const RHI_LINE_SOURCE = 'baric-rhi-line-src';
const RHI_LINE_CASING = 'baric-rhi-line-casing';
const RHI_LINE_LAYER = 'baric-rhi-line';
const RHI_PTS_SOURCE = 'baric-rhi-pts-src';
const RHI_PTS_LAYER = 'baric-rhi-pts';
const RHI_PTS_LABEL = 'baric-rhi-pts-label';
const RHI_HOVER_SOURCE = 'baric-rhi-hover-src';
const RHI_HOVER_LAYER = 'baric-rhi-hover';

function computeContiguousLoopRange(
  ready: Set<number>,
  totalFrames: number,
  liveIdx: number,
): { start: number; end: number; count: number } {
  if (totalFrames <= 0 || ready.size === 0) {
    return { start: 0, end: 0, count: 0 };
  }
  let anchor = -1;
  const clampedLive = Math.max(0, Math.min(totalFrames - 1, liveIdx));
  if (ready.has(clampedLive)) {
    anchor = clampedLive;
  } else {
    for (let i = clampedLive - 1; i >= 0; i--) {
      if (ready.has(i)) {
        anchor = i;
        break;
      }
    }
    if (anchor === -1) {
      for (let i = totalFrames - 1; i >= 0; i--) {
        if (ready.has(i)) {
          anchor = i;
          break;
        }
      }
    }
  }
  if (anchor === -1) return { start: 0, end: 0, count: 0 };

  let start = anchor;
  while (start > 0 && ready.has(start - 1)) start--;
  let end = anchor;
  while (end < totalFrames - 1 && ready.has(end + 1)) end++;
  return { start, end, count: end - start + 1 };
}

function buildStationsGeoJson(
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

export function RadarMap(props: RadarMapProps) {
  const [fallbackReason, setFallbackReason] = useState<string | null>(() => {
    const probe = detectWebGL2Support();
    return probe.supported ? null : (probe.reason ?? 'WebGL2 is disabled in this browser.');
  });

  useEffect(() => {
    if (fallbackReason !== null && props.mapCaptureRef) {
      props.mapCaptureRef.current = {
        getMap: () => null,
        isWebGLActive: () => false,
      };
    }
  }, [fallbackReason, props.mapCaptureRef]);

  if (fallbackReason !== null) {
    return (
      <Suspense fallback={<div className="split-pane-primary" />}>
        <LazyFallbackRadarMap
          theme={props.theme}
          basemap={props.basemap}
          initialCenter={props.initialCenter}
          initialZoom={props.initialZoom}
          compositeMode={props.compositeMode}
          radarOpacity={props.radarOpacity}
          cloudOpacity={props.cloudOpacity}
          smoothRadar={props.smoothRadar}
          frames={props.frames}
          activeFrameIndex={props.activeFrameIndex}
          isPlaying={props.isPlaying}
          speed={props.speed}
          overlays={props.overlays}
          alertsGeoJson={props.alertsGeoJson}
          alertsList={props.alertsList}
          selectedPin={props.selectedPin}
          userLocation={props.userLocation}
          measureMode={props.measureMode}
          onToggleMeasureMode={props.onToggleMeasureMode}
          measurePoints={props.measurePoints}
          measurePreview={props.measurePreview}
          onMeasureClick={props.onMeasureClick}
          onMeasurePreview={props.onMeasurePreview}
          tripOpen={props.tripOpen}
          tripPickingSlot={props.tripPickingSlot}
          tripOrigin={props.tripOrigin}
          tripDestination={props.tripDestination}
          tripEvaluation={props.tripEvaluation}
          tripActiveWaypointIdx={props.tripActiveWaypointIdx}
          onToggleTripOpen={props.onToggleTripOpen}
          onTripMapPick={props.onTripMapPick}
          clipOpen={props.clipOpen}
          onToggleClipOpen={props.onToggleClipOpen}
          cameraCommand={props.cameraCommand}
          onMapClick={props.onMapClick}
          onSelectAlert={props.onSelectAlert}
          onFrameReadinessChange={props.onFrameReadinessChange}
          onPlaybackFrameChange={props.onPlaybackFrameChange}
          onQualityChange={props.onQualityChange}
          onCameraChange={props.onCameraChange}
          fallbackReason={fallbackReason}
        />
      </Suspense>
    );
  }

  return <WebGLRadarMap {...props} onWebGLFailed={setFallbackReason} />;
}

interface WebGLRadarMapProps extends RadarMapProps {
  onWebGLFailed: (reason: string) => void;
}

function WebGLRadarMap(props: WebGLRadarMapProps) {
  const {
    theme,
    basemap,
    initialCenter,
    initialZoom,
    initialBearing = 0,
    initialPitch = 0,
    view3D,
    terrainExaggeration,
    buildings3D,
    stormRelief3D,
    estimatedRelief3D,
    compositeMode,
    winterPrecip,
    palette,
    radarOpacity,
    cloudOpacity = 1,
    smoothRadar,
    frames,
    activeFrameIndex,
    isPlaying,
    speed,
    loopPrimed,
    canadaLoopPrimed,
    futureEnabled,
    windEnabled,
    windAltitude,
    isobarsEnabled,
    units,
    liquidFlow,
    minDbz,
    stormBloom,
    proMode,
    overlays,
    stations,
    selectedStation,
    level2Volume,
    level2Scans,
    level2Volumes,
    level2ActiveIndex,
    selectedMoment,
    selectedElevationDeg,
    stormMotion,
    splitView,
    secondaryMoment,
    volumetric3D,
    volCutoffDbz,
    volExaggeration,
    volDensity,
    rhiMode,
    rhiPoints,
    rhiPreview,
    rhiBaseline,
    rhiHoverCoord,
    tdwrProduct,
    alertsGeoJson,
    spcGeoJson,
    lsrGeoJson,
    stormTracksBundle,
    selectedStormCellId,
    lightningBucket,
    satelliteBucket,
    selectedPin,
    userLocation,
    measureMode,
    onToggleMeasureMode,
    measurePoints,
    measurePreview,
    tripOpen,
    tripPickingSlot,
    tripOrigin,
    tripDestination,
    tripEvaluation,
    tripActiveWaypointIdx,
    onToggleTripOpen,
    clipOpen,
    clipRecording,
    onToggleClipOpen,
    mapCaptureRef,
    cameraCommand,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mirrorCrosshairRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const compassNeedleRef = useRef<SVGGElement | null>(null);
  const [isRotated, setIsRotated] = useState(false);
  const [isPitched, setIsPitched] = useState(false);
  const [alertHoverTip, setAlertHoverTip] = useState<{
    x: number;
    y: number;
    event: string;
    severity: string;
    color: string;
  } | null>(null);
  const [show3DHint, setShow3DHint] = useState(false);
  const hintTimerRef = useRef<number | null>(null);
  const prevView3DRef = useRef(view3D);
  const pitchLockTimerRef = useRef<number | null>(null);
  const prevBasemapRef = useRef<BasemapStyle>(basemap);
  const basemapLoadTimerRef = useRef<number | null>(null);
  const styleReadyRef = useRef(false);
  const anchorLayerRef = useRef<string | undefined>(undefined);
  const polarLayerRef = useRef<PolarRadarLayer | null>(null);
  const volumetricLayerRef = useRef<VolumetricRadarLayer | null>(null);
  const stormReliefLayerRef = useRef<StormReliefLayer | null>(null);
  const stormColumnsLayerRef = useRef<StormColumns3DLayer | null>(null);
  const gpuLayerRef = useRef<GpuRadarLayer | null>(null);
  const gpuSatLayerRef = useRef<GpuSatelliteLayer | null>(null);
  const windLayerRef = useRef<WindParticleLayer | null>(null);
  const windGridRef = useRef<WindGrid | null>(null);
  const windAbortRef = useRef<AbortController | null>(null);
  const isobarWorkerRef = useRef<Worker | null>(null);
  const isobarReqIdRef = useRef(0);
  const isobarBundleRef = useRef<IsobarGeoJsonBundle | null>(null);
  const isobarSigRef = useRef<string>('');
  const gpuTakingOverRef = useRef<boolean>(false);
  const zoomInteractingRef = useRef<boolean>(false);
  const lastOpacityRef = useRef<Map<string, number>>(new Map());
  const readySetRef = useRef<Set<number>>(new Set());
  const loopRangeRef = useRef<{ start: number; end: number; count: number }>({
    start: 0,
    end: 0,
    count: 0,
  });
  const playheadRef = useRef<number>(activeFrameIndex);
  const lastEmittedFrameRef = useRef<number>(activeFrameIndex);
  const l2PlayheadRef = useRef<number>(level2ActiveIndex);
  const l2LastEmittedRef = useRef<number>(level2ActiveIndex);
  const l2RangeRef = useRef<{ start: number; end: number; count: number }>({
    start: 0,
    end: 0,
    count: 0,
  });
  const frameUrlsRef = useRef<string[]>([]);
  const caUrlsRef = useRef<string[]>([]);
  const hiresUrlRef = useRef<string>('');
  const hiresLoadedRef = useRef<boolean>(false);
  const readySigRef = useRef<string>('');
  const qualitySigRef = useRef<RadarQualityState | ''>('');
  const reportReadinessRef = useRef<() => void>(() => {});
  const evaluateQualityRef = useRef<() => void>(() => {});
  const syncGpuVisibilityRef = useRef<() => void>(() => {});
  const refreshWindRef = useRef<() => void>(() => {});
  const syncStormColumnsRef = useRef<() => void>(() => {});

  // Keep latest callbacks/data accessible in map event handlers without rebinding
  const latestRef = useRef(props);
  latestRef.current = props;

  // 1. Initialize MapLibre once
  useEffect(() => {
    registerBaricTileProtocol();
    registerBaricGlmProtocol();
    registerBaricSatProtocol();
    registerBaricUsgsProtocol();
    if (!containerRef.current) return;

    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container: containerRef.current,
        style: {
          version: 8,
          sources: {},
          layers: [
            {
              id: 'background',
              type: 'background',
              paint: { 'background-color': theme === 'dark' ? '#060d1a' : '#f4f7fb' },
            },
          ],
        },
        center: initialCenter,
        zoom: initialZoom,
        bearing: initialBearing,
        pitch: view3D ? initialPitch : 0,
        minZoom: 1.6,
        maxZoom: 15,
        maxPitch: view3D ? 75 : 0,
        pitchWithRotate: true,
        attributionControl: false,
      });
    } catch (err) {
      latestRef.current.onWebGLFailed(
        err instanceof Error ? err.message : 'WebGL2 map context failed to initialize.',
      );
      return;
    }

    if (!view3D) {
      map.touchPitch.disable();
    }

    map.addControl(
      new maplibregl.AttributionControl({
        compact: true,
        customAttribution:
          'NOAA NEXRAD · GOES GLM · CMORPH2 (UW SSEC) · ECCC · DWD · KNMI · FMI · RainViewer · JMA · MET Norway · SMHI · IEM · NWS · Open-Meteo (CC BY 4.0) · OpenFreeMap · Mapterhorn (3D Terrain) · EOX Sentinel-2 · USGS National Map · NASA GIBS VIIRS',
      }),
      'bottom-right',
    );
    // Keep attribution cleanly collapsed to its compact info pill on desktop so it never touches
    // the timeline dock, and sync native <details open> + Escape dismissal for keyboard/SR users
    let attribKeyEl: HTMLElement | null = null;
    const onAttribKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && attribKeyEl) {
        attribKeyEl.removeAttribute('open');
        attribKeyEl.classList.remove('maplibregl-compact-show');
        const btn = attribKeyEl.querySelector<HTMLElement>('summary, .maplibregl-ctrl-attrib-button');
        btn?.focus();
      }
    };
    const attribRaf = requestAnimationFrame(() => {
      const el = containerRef.current?.querySelector<HTMLElement>('.maplibregl-ctrl-attrib');
      if (el) {
        el.removeAttribute('open');
        el.classList.remove('maplibregl-compact-show');
        attribKeyEl = el;
        el.addEventListener('keydown', onAttribKeyDown);
      }
    });

    polarLayerRef.current = new PolarRadarLayer();
    volumetricLayerRef.current = new VolumetricRadarLayer();
    stormReliefLayerRef.current = new StormReliefLayer();
    stormColumnsLayerRef.current = new StormColumns3DLayer();
    gpuLayerRef.current = new GpuRadarLayer();
    gpuSatLayerRef.current = new GpuSatelliteLayer();
    windLayerRef.current = new WindParticleLayer();
    mapRef.current = map;
    if (mapCaptureRef) {
      mapCaptureRef.current = {
        getMap: () => mapRef.current,
        isWebGLActive: () => Boolean(mapRef.current),
      };
    }

    const resizeObserver = new ResizeObserver(() => {
      map.resize();
    });
    resizeObserver.observe(containerRef.current);

    // Register primary side of the Dual-Pane Split View camera & crosshair sync bus
    const syncBus = latestRef.current.dualPaneSyncBus;
    syncBus.syncFromSecondary = (cam) => {
      map.jumpTo({
        center: cam.center,
        zoom: cam.zoom,
        bearing: cam.bearing,
        pitch: cam.pitch,
      });
    };
    syncBus.setPrimaryMirrorCoord = (pt) => {
      const el = mirrorCrosshairRef.current;
      if (!el) return;
      if (!pt) {
        el.style.opacity = '0';
        return;
      }
      const projected = map.project([pt.lon, pt.lat]);
      el.style.transform = `translate(${projected.x.toFixed(1)}px, ${projected.y.toFixed(1)}px)`;
      el.style.opacity = '1';
    };

    if (typeof Worker !== 'undefined') {
      try {
        const isoWorker = new Worker(
          new URL('../providers/isobarWorker.ts', import.meta.url),
          { type: 'module' },
        );
        isoWorker.onmessage = (ev: MessageEvent<IsobarWorkerResponse>) => {
          const msg = ev.data;
          if (msg.requestId !== isobarReqIdRef.current) return;
          isobarBundleRef.current = msg.bundle;
          applyIsobarBundleToMap(map, msg.bundle, latestRef.current.isobarsEnabled);
        };
        isoWorker.onerror = () => {
          isoWorker.terminate();
          if (isobarWorkerRef.current === isoWorker) {
            isobarWorkerRef.current = null;
          }
        };
        isobarWorkerRef.current = isoWorker;
      } catch {
        isobarWorkerRef.current = null;
      }
    }

    // Interactive click handler (RHI slice picker > measure mode > storm cells > stations > alerts > point weather)
    map.on('click', (e) => {
      const cur = latestRef.current;
      if (cur.rhiMode && !cur.rhiBaseline) {
        cur.onRhiClick?.({ lat: e.lngLat.lat, lon: e.lngLat.lng });
        return;
      }
      if (cur.measureMode) {
        cur.onMeasureClick?.({ lat: e.lngLat.lat, lon: e.lngLat.lng });
        return;
      }
      if (cur.tripPickingSlot) {
        cur.onTripMapPick?.(e.lngLat.lat, e.lngLat.lng);
        return;
      }
      // 1. Check active NEXRAD storm cell markers first
      if (cur.overlays.stormTracks && cur.stormTracksBundle && map.getLayer(STORM_CELLS_DOT)) {
        const cellHits = map.queryRenderedFeatures(e.point, {
          layers: [STORM_CELLS_DOT, STORM_CELLS_HALO],
        });
        const cellId = cellHits[0]?.properties?.id as string | undefined;
        if (cellId) {
          const found = cur.stormTracksBundle.cellsById[cellId];
          if (found) {
            cur.onSelectStormCell(found);
            return;
          }
        }
      }

      // 2. Check radar station pins
      if (map.getLayer(STATIONS_DOT)) {
        const hits = map.queryRenderedFeatures(e.point, {
          layers: [STATIONS_DOT, STATIONS_GLOW],
        });
        const hitId = hits[0]?.properties?.id as string | undefined;
        if (hitId) {
          const st = cur.stations.find((s) => s.id === hitId);
          if (st) {
            cur.onSelectStation(st);
            return;
          }
        }
      }

      // 3. Check NWS alert polygons
      if (cur.overlays.nwsAlerts && map.getLayer(ALERTS_FILL)) {
        const alertHits = map.queryRenderedFeatures(e.point, {
          layers: [ALERTS_FILL],
        });
        const alertId = alertHits[0]?.properties?.id as string | undefined;
        if (alertId) {
          const found = cur.alertsList.find((a) => a.id === alertId);
          if (found) {
            cur.onSelectAlert(found);
            return;
          }
        }
      }

      // 4. Otherwise inspect local weather at clicked point
      cur.onSelectStormCell(null);
      cur.onMapClick(e.lngLat.lat, e.lngLat.lng);
    });

    // Cursor hover pointer + live Pro telemetry readout + Split-View mirrored crosshair
    let lastMoveTs = 0;
    map.on('mousemove', (e) => {
      const cur = latestRef.current;
      if (cur.splitView) {
        cur.dualPaneSyncBus.setSecondaryMirrorCoord?.({
          lat: e.lngLat.lat,
          lon: e.lngLat.lng,
        });
      }
      if ((cur.rhiMode && !cur.rhiBaseline) || cur.measureMode) {
        map.getCanvas().style.cursor = 'crosshair';
        setAlertHoverTip((prev) => (prev ? null : prev));
      } else {
        // Pointer styling on interactive features + lightweight hover tooltip on alert polygons
        const interactiveLayers: string[] = [];
        if (cur.overlays.stormTracks && map.getLayer(STORM_CELLS_DOT)) {
          interactiveLayers.push(STORM_CELLS_DOT, STORM_CELLS_HALO);
        }
        if (map.getLayer(STATIONS_DOT)) interactiveLayers.push(STATIONS_DOT);
        if (cur.overlays.nwsAlerts && map.getLayer(ALERTS_FILL)) {
          interactiveLayers.push(ALERTS_FILL);
        }
        if (interactiveLayers.length > 0) {
          const hovered = map.queryRenderedFeatures(e.point, { layers: interactiveLayers });
          map.getCanvas().style.cursor = hovered.length > 0 ? 'pointer' : '';
          const topHit = hovered[0];
          if (topHit && topHit.layer.id === ALERTS_FILL) {
            const aid = topHit.properties?.id as string | undefined;
            const found = aid ? cur.alertsList.find((a) => a.id === aid) : undefined;
            if (found) {
              const canvas = map.getCanvas();
              const cw = canvas.clientWidth || 800;
              const ch = canvas.clientHeight || 600;
              const tx = Math.min(cw - 190, Math.max(12, e.point.x + 14));
              const ty = Math.min(ch - 88, Math.max(72, e.point.y - 36));
              setAlertHoverTip({
                x: tx,
                y: ty,
                event: found.event,
                severity: found.severity,
                color: found.categoryColor,
              });
            } else {
              setAlertHoverTip((prev) => (prev ? null : prev));
            }
          } else {
            setAlertHoverTip((prev) => (prev ? null : prev));
          }
        } else {
          map.getCanvas().style.cursor = '';
          setAlertHoverTip((prev) => (prev ? null : prev));
        }
      }

      const now = performance.now();
      if (now - lastMoveTs < 40) return;
      lastMoveTs = now;

      const lat = e.lngLat.lat;
      const lon = e.lngLat.lng;

      if (cur.rhiMode && !cur.rhiBaseline && cur.rhiPoints.length === 1) {
        cur.onRhiPreview?.({ lat, lon });
      }

      if (cur.measureMode && cur.measurePoints.length === 1) {
        cur.onMeasurePreview?.({ lat, lon });
        const midLat = (cur.measurePoints[0].lat + lat) * 0.5;
        const midLon = (cur.measurePoints[0].lon + lon) * 0.5;
        const af = cur.frames[cur.activeFrameIndex];
        const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
        const steering = sampleSteeringVectorAt(midLat, midLon, { hourFloat: hr });
        cur.onMeasureSteeringChange?.(steering);
      }

      // In Pro Single-Site WSR-88D mode, compute exact polar gate & 4/3 beam height AGL
      // (plus SRV storm-motion subtraction & dual-pane secondary moment when Split View is on!)
      if (
        cur.proMode &&
        cur.selectedStation &&
        cur.selectedStation.stationType === 'WSR-88D' &&
        cur.level2Volume
      ) {
        const formatPolarMoment = (momentKey: SingleSiteProduct) => {
          const rawMoment = resolveRawMoment(momentKey);
          const t = selectSweepForMoment(
            cur.level2Volume!,
            cur.selectedElevationDeg,
            momentKey,
          );
          const s = t?.moments[rawMoment];
          if (!t || !s) return null;
          const samp = samplePolarTilt(
            cur.selectedStation!.lat,
            cur.selectedStation!.lon,
            cur.selectedStation!.elevationM,
            t,
            s,
            lat,
            lon,
          );
          if (!samp) return null;
          let displayVal = samp.value;
          if (displayVal !== null) {
            if (momentKey === 'SRV') {
              displayVal =
                applyStormRelativeVelocity(
                  displayVal,
                  samp.azimuthDeg,
                  cur.stormMotion,
                ) * 1.94384;
            } else if (momentKey === 'VEL') {
              displayVal = displayVal * 1.94384;
            }
          }
          const unit =
            momentKey === 'REF'
              ? 'dBZ'
              : momentKey === 'VEL' || momentKey === 'SRV'
                ? 'kt'
                : momentKey === 'RHO'
                  ? 'ρhv'
                  : momentKey === 'ZDR'
                    ? 'dB'
                    : momentKey === 'SW'
                      ? 'm/s'
                      : '°';
          return {
            sample: samp,
            displayVal,
            unit,
            elevationDeg: t.elevationDeg,
          };
        };

        const primary = formatPolarMoment(cur.selectedMoment);
        if (primary) {
          const secondary = cur.splitView
            ? formatPolarMoment(cur.secondaryMoment)
            : null;
          cur.onTelemetryChange({
            lat,
            lon,
            stationId: cur.selectedStation.id,
            rangeKm: primary.sample.rangeKm,
            azimuthDeg: primary.sample.azimuthDeg,
            beamHeightFt: primary.sample.beamHeightFt,
            beamHeightM: primary.sample.beamHeightM,
            value: primary.displayVal,
            unit: primary.unit,
            moment: cur.selectedMoment,
            elevationDeg: primary.elevationDeg,
            secondaryMoment: secondary ? cur.secondaryMoment : undefined,
            secondaryValue: secondary ? secondary.displayVal : undefined,
            secondaryUnit: secondary ? secondary.unit : undefined,
          });
          return;
        }
      }

      // Otherwise sample cached composite intensity grid + live wind & sea-level pressure field
      const activeFrame = cur.frames[cur.activeFrameIndex];
      const compSample = sampleCompositeAt(
        lat,
        lon,
        map.getZoom(),
        activeFrame?.isoTime ?? '',
        cur.winterPrecip,
      );
      const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);
      const windSample =
        cur.windEnabled && windGridRef.current
          ? sampleWindAt(windGridRef.current, lat, lon, forecastHour)
          : null;
      const upperWindSample =
        cur.windEnabled && cur.windAltitude === 'stacked' && windGridRef.current
          ? sampleUpperWindAt(windGridRef.current, lat, lon, forecastHour)
          : null;
      const windShearKt =
        windSample && upperWindSample
          ? computeVectorShearKt(windSample, upperWindSample)
          : null;
      const pressureSample =
        cur.isobarsEnabled && windGridRef.current
          ? samplePressureAt(windGridRef.current, lat, lon, forecastHour)
          : null;

      let echoTopKft: number | null = null;
      let echoTopSource: 'measured' | 'estimated' | null = null;
      if (cur.view3D && cur.stormRelief3D && compSample) {
        const isHrrr = activeFrame?.kind === 'hrrr';
        const measured = !isHrrr
          ? sampleEchoTopAt(lat, lon, map.getZoom(), activeFrame?.isoTime ?? '')
          : null;
        if (measured) {
          echoTopKft = measured.kft;
          echoTopSource = 'measured';
        } else if (
          cur.estimatedRelief3D &&
          (isHrrr || !isPointInNoaaEchoTops(lat, lon))
        ) {
          const est = estimateEchoTopKftFromDbz(compSample.dbz);
          if (est >= 2) {
            echoTopKft = est;
            echoTopSource = 'estimated';
          }
        }
      }

      cur.onTelemetryChange({
        lat,
        lon,
        compositeDbz: compSample?.dbz ?? null,
        compositePrecipType: compSample?.precipType ?? null,
        echoTopKft,
        echoTopSource,
        windSpeedKmh: windSample?.speedKmh ?? null,
        windDirectionDeg: windSample?.directionFromDeg ?? null,
        windAltitude: cur.windEnabled ? cur.windAltitude : undefined,
        windUpperSpeedKmh: upperWindSample?.speedKmh ?? null,
        windUpperDirectionDeg: upperWindSample?.directionFromDeg ?? null,
        windShearKt,
        pressureHpa: pressureSample,
      });
    });

    const clearTransientHover = () => {
      latestRef.current.dualPaneSyncBus.setSecondaryMirrorCoord?.(null);
      latestRef.current.onTelemetryChange(null);
      setAlertHoverTip((prev) => (prev ? null : prev));
    };
    map.on('mouseout', clearTransientHover);
    map.on('movestart', clearTransientHover);
    const canvasEl = map.getCanvas();
    canvasEl.addEventListener('pointerleave', clearTransientHover);

    // Report strictly 100%-complete timeline frames so playback NEVER steps onto a half-loaded frame!
    // Also maintains the contiguous ready loop range [start..end] so playback smoothly plays the
    // complete ready prefix and seamlessly extends into Future/HRRR as each frame finishes 100%!
    const reportReadiness = () => {
      const cur = latestRef.current;
      const gpu = gpuLayerRef.current;
      const useGpuReadiness = cur.liquidFlow && cur.compositeMode !== 'us-ptype';
      const ready: number[] = [];

      for (let i = 0; i < cur.frames.length; i++) {
        if (useGpuReadiness) {
          if (gpu?.hasFrameCoverage(i)) {
            ready.push(i);
          }
        } else {
          const id = `${COMP_PREFIX}${i}`;
          if (map.getSource(id) && map.isSourceLoaded(id)) {
            ready.push(i);
          }
        }
      }

      const nextSet = new Set(ready);
      readySetRef.current = nextSet;
      const range = computeContiguousLoopRange(
        nextSet,
        cur.frames.length,
        cur.liveFrameIndex,
      );
      loopRangeRef.current = range;
      gpu?.setLoopBounds(range.start, range.end, cur.liveFrameIndex);

      const sig = ready.join(',');
      if (sig !== readySigRef.current) {
        readySigRef.current = sig;
        cur.onFrameReadinessChange(ready);
      }
    };
    reportReadinessRef.current = reportReadiness;

    const setLayerOpacity = (layerId: string, opacity: number) => {
      if (lastOpacityRef.current.get(layerId) === opacity) return;
      if (map.getLayer(layerId)) {
        lastOpacityRef.current.set(layerId, opacity);
        map.setPaintProperty(layerId, 'raster-opacity', opacity);
      }
    };

    // Single source of truth for GPU composite takeover vs. MapLibre raster fallback!
    // NEVER sets MapLibre raster opacity to 0 unless GpuRadarLayer confirms strict 100% coverage!
    // NEVER overwrites `playhead` during active playback so incoming background tiles never jerk the loop!
    const syncGpuVisibility = () => {
      const cur = latestRef.current;
      const gpu = gpuLayerRef.current;
      if (!gpu || !styleReadyRef.current || cur.frames.length === 0) return;

      const singleWsrMode =
        cur.proMode &&
        cur.selectedStation !== null &&
        cur.selectedStation.stationType === 'WSR-88D' &&
        cur.level2Scans.length > 0;
      const compositePlaying = cur.isPlaying && !singleWsrMode;
      const singleSiteActive =
        cur.proMode &&
        cur.selectedStation !== null &&
        (cur.selectedStation.stationType === 'TDWR' || cur.level2Volume !== null);
      const muteComposite =
        singleSiteActive &&
        (cur.volumetric3D ||
          (cur.selectedStation?.stationType === 'WSR-88D' && cur.selectedMoment !== 'REF'));
      const effectiveOpacity = muteComposite
        ? 0
        : singleSiteActive
          ? cur.radarOpacity * 0.22
          : cur.radarOpacity;
      const stormReliefActive =
        cur.view3D &&
        cur.stormRelief3D &&
        !cur.volumetric3D &&
        !singleSiteActive &&
        cur.compositeMode !== 'us-ptype';
      const reliefPitchBlend = stormReliefActive
        ? Math.max(0, Math.min(1, (map.getPitch() - 3) / 16))
        : 0;
      const groundOpacity = effectiveOpacity * (1 - 0.14 * reliefPitchBlend);

      const wantGpu =
        cur.compositeMode !== 'us-ptype' &&
        ((compositePlaying && cur.liquidFlow) ||
          cur.minDbz > 0 ||
          (cur.stormBloom && cur.theme === 'dark'));

      gpu.setConfig({
        enabled: wantGpu,
        compositeMode: cur.compositeMode,
        winterPrecip: cur.winterPrecip,
        palette: cur.palette,
        opacity: groundOpacity,
        smooth: cur.smoothRadar,
        minDbz: cur.minDbz,
        stormBloom: cur.stormBloom,
        theme: cur.theme,
        frames: cur.frames,
        isPlaying: compositePlaying && cur.liquidFlow,
      });

      stormReliefLayerRef.current?.setConfig({
        enabled: stormReliefActive,
        estimatedOutsideConus: cur.estimatedRelief3D,
        terrainExaggeration: cur.terrainExaggeration,
        compositeMode: cur.compositeMode,
        winterPrecip: cur.winterPrecip,
        palette: cur.palette,
        opacity: effectiveOpacity,
        smooth: cur.smoothRadar,
        minDbz: cur.minDbz,
        stormBloom: cur.stormBloom,
        theme: cur.theme,
        frames: cur.frames,
        isPlaying: compositePlaying && cur.liquidFlow,
        liquidFlow: cur.liquidFlow,
      });

      const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';
      gpuSatLayerRef.current?.setConfig({
        mode: cur.overlays.satellite,
        theme: mapTheme,
        frames: cur.frames,
        isPlaying: compositePlaying,
        refreshBucket: cur.satelliteBucket,
        opacityScale: cur.cloudOpacity ?? 1,
      });

      if (!compositePlaying) {
        gpuSatLayerRef.current?.setPlayhead(cur.activeFrameIndex);
      }
      if (!compositePlaying || !cur.liquidFlow) {
        playheadRef.current = cur.activeFrameIndex;
        gpu.setPlayhead(cur.activeFrameIndex);
        stormReliefLayerRef.current?.setPlayhead(cur.activeFrameIndex);
      }

      const covered = wantGpu && gpu.hasRenderableCoverage();
      gpuTakingOverRef.current = covered;

      const activeFrame = cur.frames[cur.activeFrameIndex];
      const rasterOpacity = covered ? 0 : groundOpacity;
      for (let i = 0; i < cur.frames.length; i++) {
        const id = `${COMP_PREFIX}${i}`;
        const isCurrent = i === cur.activeFrameIndex;
        const hideForHires =
          !compositePlaying &&
          activeFrame?.kind === 'observed' &&
          hiresLoadedRef.current;
        setLayerOpacity(id, isCurrent && !hideForHires ? rasterOpacity : 0);

        const caId = `${CA_PREFIX}${i}`;
        const showCa = i === cur.activeFrameIndex && cur.frames[i]?.kind !== 'hrrr';
        setLayerOpacity(caId, showCa ? rasterOpacity : 0);
      }
      const wantHires = !compositePlaying && activeFrame?.kind === 'observed';
      setLayerOpacity(HIRES_ACTIVE, wantHires ? rasterOpacity : 0);
    };
    syncGpuVisibilityRef.current = syncGpuVisibility;

    // Throttle non-active MapLibre raster fetches during active zoom gestures (eliminates 36-source tile storm!)
    const applyZoomLayerVisibility = (interacting: boolean) => {
      const cur = latestRef.current;
      if (!styleReadyRef.current || cur.frames.length === 0) return;
      for (let i = 0; i < cur.frames.length; i++) {
        const frame = cur.frames[i];
        const id = `${COMP_PREFIX}${i}`;
        if (map.getLayer(id)) {
          const shouldBeVisible = interacting
            ? i === cur.activeFrameIndex
            : frame.kind === 'hrrr'
              ? i === cur.activeFrameIndex || cur.isPlaying || cur.futureEnabled
              : i === cur.activeFrameIndex || cur.loopPrimed || cur.isPlaying;
          const nextVis = shouldBeVisible ? 'visible' : 'none';
          if (map.getLayoutProperty(id, 'visibility') !== nextVis) {
            map.setLayoutProperty(id, 'visibility', nextVis);
          }
        }
        const caId = `${CA_PREFIX}${i}`;
        if (map.getLayer(caId)) {
          const shouldShowCa =
            frame.kind !== 'hrrr' &&
            (interacting
              ? i === cur.activeFrameIndex
              : i === cur.activeFrameIndex || cur.canadaLoopPrimed || cur.isPlaying);
          const nextCaVis = shouldShowCa ? 'visible' : 'none';
          if (map.getLayoutProperty(caId, 'visibility') !== nextCaVis) {
            map.setLayoutProperty(caId, 'visibility', nextCaVis);
          }
        }
      }
    };

    // Coalesce burst tile-arrival callbacks to at most 1 readiness + GPU sync per animation frame!
    let gpuSyncRaf = 0;
    const scheduleGpuSync = () => {
      if (gpuSyncRaf) return;
      gpuSyncRaf = requestAnimationFrame(() => {
        gpuSyncRaf = 0;
        reportReadiness();
        syncGpuVisibility();
      });
    };

    // Dispatch off-main-thread marching-squares contour & H/L pressure center computation
    const dispatchIsobars = (grid: WindGrid | null, hourFloat: number, enabled: boolean) => {
      if (!enabled || !grid) {
        applyIsobarBundleToMap(map, null, false);
        return;
      }
      const sig = `${grid.fetchedAtMs}|${grid.west},${grid.south},${grid.east},${grid.north}|${hourFloat.toFixed(2)}`;
      if (sig === isobarSigRef.current && isobarBundleRef.current) {
        applyIsobarBundleToMap(map, isobarBundleRef.current, true);
        return;
      }
      isobarSigRef.current = sig;
      const input = {
        west: grid.west,
        south: grid.south,
        east: grid.east,
        north: grid.north,
        cols: grid.cols,
        rows: grid.rows,
        hours: grid.hours,
        pressureHpa: grid.pressureHpa,
        hourFloat,
      };
      if (isobarWorkerRef.current) {
        const reqId = ++isobarReqIdRef.current;
        isobarWorkerRef.current.postMessage({
          requestId: reqId,
          input,
        } satisfies IsobarWorkerRequest);
      } else {
        const bundle = generateIsobarsFromGrid(input);
        isobarBundleRef.current = bundle;
        applyIsobarBundleToMap(map, bundle, true);
      }
    };

    // Fetch / refresh shared global Open-Meteo 6×6 wind + sea-level pressure grid
    // (1 single batch request powers BOTH Wind Streamlines AND Live Baric Isobars!)
    let windTimer: number | null = null;
    const refreshWind = () => {
      const cur = latestRef.current;
      const windLayer = windLayerRef.current;
      if (!windLayer) return;

      const activeFrame = cur.frames[cur.activeFrameIndex];
      const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);
      const hasForecastFrames = cur.frames.some((f) => f.kind !== 'observed');
      // Lazily warm the 6×6 steering grid (includes 10 m, 700 hPa & 500 hPa) on Play, +6h,
      // Measure ETA ruler, or Pro WSR-88D SRV — ZERO calls on passive page load!
      const srvActive =
        cur.proMode &&
        cur.selectedStation?.stationType === 'WSR-88D' &&
        (cur.selectedMoment === 'SRV' || (cur.splitView && cur.secondaryMoment === 'SRV'));
      const needSteering = cur.isPlaying || hasForecastFrames || cur.measureMode || srvActive;
      const needAtmosphere = cur.windEnabled || cur.isobarsEnabled || needSteering;

      if (!needAtmosphere) {
        windAbortRef.current?.abort();
        windAbortRef.current = null;
        windLayer.setConfig({
          enabled: false,
          view3D: cur.view3D,
          terrainExaggeration: cur.terrainExaggeration,
          theme: cur.theme,
          grid: windGridRef.current,
          hourFloat: forecastHour,
        });
        dispatchIsobars(null, forecastHour, false);
        return;
      }

      if (!cur.windEnabled) {
        windLayer.setConfig({
          enabled: false,
          view3D: cur.view3D,
          terrainExaggeration: cur.terrainExaggeration,
          theme: cur.theme,
          grid: windGridRef.current,
          hourFloat: forecastHour,
        });
      }

      const b = map.getBounds();
      const vp = {
        west: b.getWest(),
        south: b.getSouth(),
        east: b.getEast(),
        north: b.getNorth(),
      };

      // Sea-level pressure is altitude-independent, so reuse any valid cached grid when Wind is OFF
      const requiredAlt = cur.windEnabled
        ? cur.windAltitude
        : (windGridRef.current?.altitude ?? cur.windAltitude);

      if (windGridCoversViewport(windGridRef.current, vp, requiredAlt)) {
        gpuSatLayerRef.current?.setWindGrid(windGridRef.current, forecastHour);
        if (cur.windEnabled) {
          windLayer.setConfig({
            enabled: true,
            view3D: cur.view3D,
            terrainExaggeration: cur.terrainExaggeration,
            theme: cur.theme,
            grid: windGridRef.current,
            hourFloat: forecastHour,
          });
        }
        dispatchIsobars(windGridRef.current, forecastHour, cur.isobarsEnabled);
        return;
      }

      windAbortRef.current?.abort();
      const ctrl = new AbortController();
      windAbortRef.current = ctrl;

      fetchWindGrid(vp, requiredAlt, ctrl.signal)
        .then((grid) => {
          if (ctrl.signal.aborted) return;
          windGridRef.current = grid;
          setSharedWindGrid(grid);
          const latest = latestRef.current;
          const af = latest.frames[latest.activeFrameIndex];
          const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
          gpuSatLayerRef.current?.setWindGrid(grid, hr);
          windLayer.setConfig({
            enabled: latest.windEnabled,
            view3D: latest.view3D,
            terrainExaggeration: latest.terrainExaggeration,
            theme: latest.theme,
            grid,
            hourFloat: hr,
          });
          dispatchIsobars(grid, hr, latest.isobarsEnabled);
          if (latest.measureMode && latest.measurePoints.length >= 1) {
            const p0 = latest.measurePoints[0];
            const p1 = latest.measurePoints[1] ?? latest.measurePreview;
            if (p0 && p1) {
              const steering = sampleSteeringVectorAt(
                (p0.lat + p1.lat) * 0.5,
                (p0.lon + p1.lon) * 0.5,
                { hourFloat: hr },
              );
              latest.onMeasureSteeringChange?.(steering);
            }
          }
          map.triggerRepaint();
        })
        .catch(() => {
          // Ignore abort or transient network error
        });
    };
    refreshWindRef.current = refreshWind;

    const syncStormColumns = () => {
      const cur = latestRef.current;
      const colLayer = stormColumnsLayerRef.current;
      if (!colLayer) return;
      const af = cur.frames[cur.activeFrameIndex];
      colLayer.setConfig({
        view3D: cur.view3D,
        terrainExaggeration: cur.terrainExaggeration,
        theme: cur.theme,
        stormTracksEnabled: cur.overlays.stormTracks,
        cells: cur.stormTracksBundle?.cells ?? [],
        selectedCellId: cur.selectedStormCellId,
        lightningEnabled: cur.overlays.lightning,
        flashes: cur.overlays.lightning ? getCachedGlmFlashes(cur.lightningBucket) : [],
        activeTimeIso: af?.isoTime ?? '',
      });
    };
    syncStormColumnsRef.current = syncStormColumns;

    // Track progressive resolution state (loading -> sharpening SD→HD -> hd) and manage seamless 256px->512px handoff
    const evaluateQuality = () => {
      const cur = latestRef.current;
      if (!styleReadyRef.current || cur.frames.length === 0) return;

      let next: RadarQualityState;
      const activeCompId = `${COMP_PREFIX}${cur.activeFrameIndex}`;
      const activeFrame = cur.frames[cur.activeFrameIndex];
      const singleWsrMode =
        cur.proMode &&
        cur.selectedStation !== null &&
        cur.selectedStation.stationType === 'WSR-88D' &&
        cur.level2Scans.length > 0;
      const compositePlaying = cur.isPlaying && !singleWsrMode;
      const singleSiteActive =
        cur.proMode &&
        cur.selectedStation !== null &&
        (cur.selectedStation.stationType === 'TDWR' || cur.level2Volume !== null);
      const muteComposite =
        singleSiteActive &&
        (cur.volumetric3D ||
          (cur.selectedStation?.stationType === 'WSR-88D' && cur.selectedMoment !== 'REF'));
      const effectiveOpacity =
        gpuTakingOverRef.current || muteComposite
          ? 0
          : singleSiteActive
            ? cur.radarOpacity * 0.22
            : cur.radarOpacity;

      if (compositePlaying) {
        next = 'preview';
      } else if (activeFrame && activeFrame.kind !== 'observed') {
        const compLoaded = Boolean(map.getSource(activeCompId) && map.isSourceLoaded(activeCompId));
        next = compLoaded ? 'hd' : 'loading';
      } else {
        const compLoaded = Boolean(map.getSource(activeCompId) && map.isSourceLoaded(activeCompId));
        const hiresLoaded = Boolean(map.getSource(HIRES_ACTIVE) && map.isSourceLoaded(HIRES_ACTIVE));

        if (hiresLoaded) {
          next = 'hd';
          if (!hiresLoadedRef.current) {
            hiresLoadedRef.current = true;
            setLayerOpacity(activeCompId, 0);
          }
        } else if (compLoaded) {
          next = 'sharpening';
          if (hiresLoadedRef.current) {
            hiresLoadedRef.current = false;
            setLayerOpacity(activeCompId, effectiveOpacity);
          }
        } else {
          next = 'loading';
          if (hiresLoadedRef.current) {
            hiresLoadedRef.current = false;
            setLayerOpacity(activeCompId, effectiveOpacity);
          }
        }
      }

      if (next !== qualitySigRef.current) {
        qualitySigRef.current = next;
        cur.onQualityChange(next);
      }
    };
    evaluateQualityRef.current = evaluateQuality;

    const unsubField = onTileFieldCached(() => {
      scheduleGpuSync();
      stormReliefLayerRef.current?.triggerRepaint();
    });
    const unsubEchoTops = onEchoTopsCached(() => {
      stormReliefLayerRef.current?.triggerRepaint();
      syncStormColumnsRef.current();
    });
    const unsubGlm = onGlmFlashesUpdated(() => {
      syncStormColumnsRef.current();
    });

    // Smooth hardware WebGL zoom during playback:
    // - Keeps GPU locked on already-uploaded VRAM textures while zooming in (continuous 60 FPS!)
    // - Throttles non-active MapLibre raster layers during the gesture (no 36-source tile storm!)
    // - Immediately falls back to MapLibre's active raster pyramid if zooming out exposes uncached bounds!
    let zoomSettleTimer: number | null = null;
    map.on('zoomstart', () => {
      if (zoomSettleTimer) {
        window.clearTimeout(zoomSettleTimer);
        zoomSettleTimer = null;
      }
      clearTransientHover();
      zoomInteractingRef.current = true;
      gpuLayerRef.current?.setInteracting(true);
      gpuSatLayerRef.current?.setInteracting(true);
      stormReliefLayerRef.current?.setInteracting(true);
      applyZoomLayerVisibility(true);
      syncGpuVisibility();
    });
    map.on('move', () => {
      scheduleGpuSync();
      const bus = latestRef.current.dualPaneSyncBus;
      if (bus.syncFromPrimary && bus.lock !== 'secondary') {
        bus.lock = 'primary';
        try {
          const c = map.getCenter();
          bus.syncFromPrimary({
            center: [c.lng, c.lat],
            zoom: map.getZoom(),
            bearing: map.getBearing(),
            pitch: map.getPitch(),
          });
        } finally {
          bus.lock = null;
        }
      }
    });
    map.on('zoomend', () => {
      if (zoomSettleTimer) window.clearTimeout(zoomSettleTimer);
      zoomSettleTimer = window.setTimeout(() => {
        zoomSettleTimer = null;
        zoomInteractingRef.current = false;
        gpuLayerRef.current?.setInteracting(false);
        gpuSatLayerRef.current?.setInteracting(false);
        stormReliefLayerRef.current?.setInteracting(false);
        applyZoomLayerVisibility(false);
        reportReadiness();
        syncGpuVisibility();
      }, 180);
    });

    map.on('dataloading', (ev) => {
      const srcId = (ev as { sourceId?: string }).sourceId;
      if (srcId === HIRES_ACTIVE || srcId?.startsWith(COMP_PREFIX)) {
        evaluateQuality();
      }
    });

    map.on('sourcedata', (ev) => {
      if (ev.sourceId?.startsWith(COMP_PREFIX) && ev.isSourceLoaded) {
        reportReadiness();
      }
      if (ev.sourceId === HIRES_ACTIVE || ev.sourceId?.startsWith(COMP_PREFIX)) {
        evaluateQuality();
        scheduleGpuSync();
      }
    });

    const syncCompass = () => {
      const bearing = map.getBearing();
      const pitch = map.getPitch();
      if (compassNeedleRef.current) {
        const tiltDeg = Math.min(58, pitch * 0.72);
        compassNeedleRef.current.style.transform = `perspective(120px) rotateX(${tiltDeg.toFixed(1)}deg) rotate(${(-bearing).toFixed(1)}deg)`;
      }
      const rotatedNow = Math.abs(bearing) >= 0.5;
      const pitchedNow = pitch >= 1.5;
      setIsRotated((prev) => (prev === rotatedNow ? prev : rotatedNow));
      setIsPitched((prev) => (prev === pitchedNow ? prev : pitchedNow));
    };
    map.on('rotate', syncCompass);
    map.on('pitch', () => {
      syncCompass();
      scheduleGpuSync();
    });
    syncCompass();

    map.on('moveend', (ev) => {
      syncCompass();
      evaluateQuality();
      scheduleGpuSync();
      const c = map.getCenter();
      latestRef.current.onCameraChange?.({
        center: [c.lng, c.lat],
        zoom: map.getZoom(),
        bearing: map.getBearing(),
        pitch: map.getPitch(),
        userInitiated: Boolean((ev as { originalEvent?: unknown }).originalEvent),
      });
      if (
        latestRef.current.windEnabled ||
        latestRef.current.isobarsEnabled ||
        latestRef.current.isPlaying ||
        latestRef.current.measureMode ||
        latestRef.current.frames.some((f) => f.kind !== 'observed')
      ) {
        if (windTimer) window.clearTimeout(windTimer);
        windTimer = window.setTimeout(refreshWind, 750);
      }
    });
    map.on('idle', () => {
      reportReadiness();
      evaluateQuality();
      scheduleGpuSync();
    });

    return () => {
      cancelAnimationFrame(attribRaf);
      if (attribKeyEl) {
        attribKeyEl.removeEventListener('keydown', onAttribKeyDown);
        attribKeyEl = null;
      }
      canvasEl.removeEventListener('pointerleave', clearTransientHover);
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
        hintTimerRef.current = null;
      }
      unsubField();
      unsubEchoTops();
      unsubGlm();
      resizeObserver.disconnect();
      syncBus.syncFromSecondary = null;
      syncBus.setPrimaryMirrorCoord = null;
      if (gpuSyncRaf) cancelAnimationFrame(gpuSyncRaf);
      if (zoomSettleTimer) window.clearTimeout(zoomSettleTimer);
      if (windTimer) window.clearTimeout(windTimer);
      if (pitchLockTimerRef.current !== null) {
        window.clearTimeout(pitchLockTimerRef.current);
        pitchLockTimerRef.current = null;
      }
      windAbortRef.current?.abort();
      windAbortRef.current = null;
      isobarWorkerRef.current?.terminate();
      isobarWorkerRef.current = null;
      styleReadyRef.current = false;
      map.remove();
      mapRef.current = null;
      if (mapCaptureRef) {
        mapCaptureRef.current = null;
      }
      polarLayerRef.current = null;
      volumetricLayerRef.current = null;
      stormReliefLayerRef.current = null;
      stormColumnsLayerRef.current = null;
      gpuLayerRef.current = null;
      gpuSatLayerRef.current = null;
      windLayerRef.current = null;
    };
  }, []);

  // 2. Load & apply vector or hybrid satellite basemap whenever theme or basemap changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    let cancelled = false;
    let activeStyleListener: (() => void) | null = null;
    styleReadyRef.current = false;
    frameUrlsRef.current = [];
    caUrlsRef.current = [];
    hiresUrlRef.current = '';
    hiresLoadedRef.current = false;
    readySigRef.current = '';
    qualitySigRef.current = '';
    lastOpacityRef.current.clear();

    const effectiveMapTheme: ResolvedTheme = basemap === 'vector' ? theme : 'dark';
    const isBasemapSwitch = prevBasemapRef.current !== basemap;
    prevBasemapRef.current = basemap;
    let idleClearListener: (() => void) | null = null;
    if (isBasemapSwitch) {
      latestRef.current.onBasemapLoadingChange?.(true);
      if (basemapLoadTimerRef.current !== null) {
        window.clearTimeout(basemapLoadTimerRef.current);
      }
      basemapLoadTimerRef.current = window.setTimeout(() => {
        basemapLoadTimerRef.current = null;
        latestRef.current.onBasemapLoadingChange?.(false);
      }, 3500);
    }

    loadBasemapStyle(theme, basemap)
      .then((style) => {
        if (cancelled || !mapRef.current) return;
        const anchor = findRadarAnchorLayer(style);
        anchorLayerRef.current = anchor;

        let mounted = false;
        const onStyleReady = () => {
          if (mounted || cancelled || !mapRef.current) return;
          mounted = true;
          styleReadyRef.current = true;
          if (isBasemapSwitch) {
            const clearLoading = () => {
              if (basemapLoadTimerRef.current !== null) {
                window.clearTimeout(basemapLoadTimerRef.current);
                basemapLoadTimerRef.current = null;
              }
              latestRef.current.onBasemapLoadingChange?.(false);
            };
            idleClearListener = clearLoading;
            map.once('idle', clearLoading);
          }
          setupOverlayLayers(
            map,
            anchor,
            gpuSatLayerRef.current!,
            gpuLayerRef.current!,
            polarLayerRef.current!,
            stormReliefLayerRef.current!,
            stormColumnsLayerRef.current!,
            volumetricLayerRef.current!,
            windLayerRef.current!,
            effectiveMapTheme,
            latestRef.current.units,
          );
          apply3DWorldState(map, {
            enabled: latestRef.current.view3D,
            theme: latestRef.current.theme,
            basemap: latestRef.current.basemap,
            exaggeration: latestRef.current.terrainExaggeration,
            buildings3D: latestRef.current.buildings3D,
            anchorLayerId: anchor,
          });
          if (isobarBundleRef.current && latestRef.current.isobarsEnabled) {
            applyIsobarBundleToMap(map, isobarBundleRef.current, true);
          }
          syncAllDynamicLayers(
            map,
            anchor,
            latestRef.current,
            polarLayerRef.current!,
            volumetricLayerRef.current!,
            {
              frameUrlsRef,
              caUrlsRef,
              hiresUrlRef,
              hiresLoadedRef,
              lastOpacityRef,
            },
          );
          syncGpuVisibilityRef.current();
          evaluateQualityRef.current();
          refreshWindRef.current();
          syncStormColumnsRef.current();
        };

        activeStyleListener = onStyleReady;
        map.once('style.load', onStyleReady);
        map.setStyle(style);
        if (map.isStyleLoaded()) {
          onStyleReady();
        }
      })
      .catch((err) => {
        console.error('Failed loading OpenFreeMap style:', err);
        if (isBasemapSwitch) {
          latestRef.current.onBasemapLoadingChange?.(false);
        }
      });

    return () => {
      cancelled = true;
      if (activeStyleListener && mapRef.current) {
        mapRef.current.off('style.load', activeStyleListener);
      }
      if (idleClearListener && mapRef.current) {
        mapRef.current.off('idle', idleClearListener);
      }
    };
  }, [theme, basemap]);

  // 2b. Synchronize 3D Terrain, Hillshade, 3D Buildings, Pitch interaction & smooth camera tilt
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (pitchLockTimerRef.current !== null) {
      window.clearTimeout(pitchLockTimerRef.current);
      pitchLockTimerRef.current = null;
    }

    const toggled = prevView3DRef.current !== view3D;
    prevView3DRef.current = view3D;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const dur = reduced ? 0 : 520;

    if (view3D) {
      map.setMaxPitch(75);
      map.touchPitch.enable();
      if (styleReadyRef.current) {
        apply3DWorldState(map, {
          enabled: true,
          theme,
          basemap,
          exaggeration: terrainExaggeration,
          buildings3D,
          anchorLayerId: anchorLayerRef.current,
        });
      }
      if (toggled && map.getPitch() < 10) {
        map.easeTo({ pitch: 52, duration: dur, essential: true });
      }
      if (toggled) {
        try {
          if (!localStorage.getItem('baric:3d-hint-seen')) {
            localStorage.setItem('baric:3d-hint-seen', '1');
            setShow3DHint(true);
            if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
            hintTimerRef.current = window.setTimeout(() => {
              setShow3DHint(false);
              hintTimerRef.current = null;
            }, 6500);
          }
        } catch {
          // Ignore storage errors
        }
      }
    } else {
      setShow3DHint(false);
      if (styleReadyRef.current) {
        apply3DWorldState(map, {
          enabled: false,
          theme,
          basemap,
          exaggeration: terrainExaggeration,
          buildings3D,
          anchorLayerId: anchorLayerRef.current,
        });
      }
      map.touchPitch.disable();
      if (toggled && map.getPitch() > 0.5) {
        map.easeTo({ pitch: 0, duration: reduced ? 0 : 420, essential: true });
        pitchLockTimerRef.current = window.setTimeout(() => {
          pitchLockTimerRef.current = null;
          if (!latestRef.current.view3D && mapRef.current) {
            mapRef.current.setMaxPitch(0);
          }
        }, reduced ? 0 : 450);
      } else {
        map.setMaxPitch(0);
      }
    }
    return () => {
      if (pitchLockTimerRef.current !== null) {
        window.clearTimeout(pitchLockTimerRef.current);
        pitchLockTimerRef.current = null;
      }
    };
  }, [view3D, theme, basemap, terrainExaggeration, buildings3D]);

  // 3. Synchronize composite frames, progressive hi-res layer, Canada companion, palette, opacity
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;
    // Detect external frame seeks (user dragged scrubber, clicked step arrows, toggled +6h off, or refreshed)
    if (activeFrameIndex !== lastEmittedFrameRef.current) {
      lastEmittedFrameRef.current = activeFrameIndex;
      playheadRef.current = activeFrameIndex;
      gpuLayerRef.current?.setPlayhead(activeFrameIndex);
      gpuSatLayerRef.current?.setPlayhead(activeFrameIndex);
      stormReliefLayerRef.current?.setPlayhead(activeFrameIndex);
    }
    syncCompositeLayers(
      map,
      anchorLayerRef.current,
      latestRef.current,
      {
        frameUrlsRef,
        caUrlsRef,
        hiresUrlRef,
        hiresLoadedRef,
        lastOpacityRef,
      },
      zoomInteractingRef.current,
    );
    reportReadinessRef.current();
    syncGpuVisibilityRef.current();
    evaluateQualityRef.current();
  }, [
    compositeMode,
    winterPrecip,
    palette,
    radarOpacity,
    cloudOpacity,
    smoothRadar,
    frames,
    activeFrameIndex,
    isPlaying,
    loopPrimed,
    canadaLoopPrimed,
    futureEnabled,
    liquidFlow,
    minDbz,
    stormBloom,
    theme,
    view3D,
    terrainExaggeration,
    stormRelief3D,
    estimatedRelief3D,
    volumetric3D,
    proMode,
    selectedStation,
    selectedMoment,
    level2Volume,
  ]);

  // 3b. Synchronize shared Open-Meteo Wind Streamlines, Live Baric Isobars & lazy steering grid
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshWindRef.current();
    if (latestRef.current.measureMode && latestRef.current.measurePoints.length >= 2) {
      const [p0, p1] = latestRef.current.measurePoints;
      const af = latestRef.current.frames[latestRef.current.activeFrameIndex];
      const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
      const steering = sampleSteeringVectorAt(
        (p0.lat + p1.lat) * 0.5,
        (p0.lon + p1.lon) * 0.5,
        { hourFloat: hr },
      );
      latestRef.current.onMeasureSteeringChange?.(steering);
    }
  }, [
    windEnabled,
    windAltitude,
    isobarsEnabled,
    isPlaying,
    measureMode,
    proMode,
    selectedStation,
    selectedMoment,
    splitView,
    secondaryMoment,
    stormTracksBundle,
    view3D,
    terrainExaggeration,
    theme,
    activeFrameIndex,
    frames,
  ]);

  // 3b1. Synchronize 3D Severe Storm Columns (Hail/Meso/TVS) & Elevated GOES GLM Lightning Glows
  useEffect(() => {
    if (!styleReadyRef.current) return;
    syncStormColumnsRef.current();
  }, [
    view3D,
    terrainExaggeration,
    theme,
    overlays.stormTracks,
    stormTracksBundle,
    selectedStormCellId,
    overlays.lightning,
    lightningBucket,
    activeFrameIndex,
    frames,
  ]);

  // 3b2. Switch isobar contour & H/L center unit labels live between hPa (metric) and inHg (imperial)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;
    syncIsobarLabelUnits(map, units);
  }, [units, theme]);

  const singleWsrMode =
    proMode &&
    selectedStation !== null &&
    selectedStation.stationType === 'WSR-88D' &&
    level2Scans.length > 0;

  // 3c. Single Unified 60 FPS Composite Playhead Engine (paused automatically when looping a single-site WSR-88D dome!)
  useEffect(() => {
    if (!isPlaying || singleWsrMode || frames.length <= 1) {
      return;
    }
    const gpu = gpuLayerRef.current;
    const useGpu = liquidFlow && compositeMode !== 'us-ptype' && gpu !== null;

    reportReadinessRef.current();
    syncGpuVisibilityRef.current();

    const initRange = loopRangeRef.current;
    if (initRange.count >= 2) {
      if (playheadRef.current < initRange.start || playheadRef.current >= initRange.end) {
        playheadRef.current = initRange.start;
        if (useGpu) gpu.setPlayhead(initRange.start);
        gpuSatLayerRef.current?.setPlayhead(initRange.start);
        stormReliefLayerRef.current?.setPlayhead(initRange.start);
        if (lastEmittedFrameRef.current !== initRange.start) {
          lastEmittedFrameRef.current = initRange.start;
          latestRef.current.onPlaybackFrameChange(initRange.start);
        }
      }
    }

    let lastNow = performance.now();
    let endHoldMs = 0;
    let hasAdvancedOnce = false;
    let rafId = 0;

    const tick = (now: number) => {
      const dtMs = Math.min(250, Math.max(0, now - lastNow));
      lastNow = now;

      if (!document.hidden) {
        const range = loopRangeRef.current;
        const canAdvance =
          range.count >= 2 &&
          (!zoomInteractingRef.current || (useGpu && gpuTakingOverRef.current));

        if (canAdvance) {
          const frameDurationMs = 560 / Math.max(0.25, speed);
          const holdDurationMs = 360 / Math.max(0.5, speed);

          if (playheadRef.current < range.start) {
            playheadRef.current = range.start;
            endHoldMs = 0;
          } else if (playheadRef.current >= range.end) {
            if (!hasAdvancedOnce) {
              playheadRef.current = range.start;
              endHoldMs = 0;
            } else {
              playheadRef.current = range.end;
              endHoldMs += dtMs;
              if (endHoldMs >= holdDurationMs) {
                endHoldMs = 0;
                playheadRef.current = range.start;
              }
            }
          } else {
            endHoldMs = 0;
            const next = playheadRef.current + dtMs / frameDurationMs;
            if (next >= range.end) {
              playheadRef.current = range.end;
              endHoldMs = 0;
            } else {
              playheadRef.current = next;
            }
          }
          hasAdvancedOnce = true;

          if (useGpu) {
            gpu.setPlayhead(playheadRef.current);
          }
          gpuSatLayerRef.current?.setPlayhead(playheadRef.current);
          stormReliefLayerRef.current?.setPlayhead(playheadRef.current);

          const floorIdx = Math.max(
            0,
            Math.min(frames.length - 1, Math.floor(playheadRef.current)),
          );
          if (floorIdx !== lastEmittedFrameRef.current) {
            lastEmittedFrameRef.current = floorIdx;
            latestRef.current.onPlaybackFrameChange(floorIdx);
          }
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, singleWsrMode, speed, frames.length, liquidFlow, compositeMode]);

  // 4. Synchronize single-site WebGL polar radar + FAA TDWR WMS + Range Rings
  useEffect(() => {
    const ready = new Set<number>();
    for (let i = 0; i < level2Scans.length; i++) {
      if (level2Volumes[level2Scans[i].key]) ready.add(i);
    }
    l2RangeRef.current = computeContiguousLoopRange(
      ready,
      level2Scans.length,
      Math.max(0, level2Scans.length - 1),
    );

    if (level2ActiveIndex !== l2LastEmittedRef.current) {
      l2LastEmittedRef.current = level2ActiveIndex;
      l2PlayheadRef.current = level2ActiveIndex;
    }

    const map = mapRef.current;
    const polar = polarLayerRef.current;
    const volumetric = volumetricLayerRef.current;
    if (!map || !polar || !volumetric || !styleReadyRef.current) return;
    const playhead =
      isPlaying && singleWsrMode ? l2PlayheadRef.current : level2ActiveIndex;
    syncSingleSiteLayers(
      map,
      anchorLayerRef.current,
      latestRef.current,
      polar,
      volumetric,
      playhead,
    );
  }, [
    proMode,
    selectedStation,
    level2Volume,
    level2Scans,
    level2Volumes,
    level2ActiveIndex,
    isPlaying,
    singleWsrMode,
    liquidFlow,
    selectedMoment,
    selectedElevationDeg,
    stormMotion,
    volumetric3D,
    volCutoffDbz,
    volExaggeration,
    volDensity,
    tdwrProduct,
    palette,
    radarOpacity,
    smoothRadar,
    overlays.rangeRings,
  ]);

  // 4b. 60 FPS Single-Site NEXRAD Level II Polar & Volumetric 3D Loop Engine
  // Smoothly glides through the contiguous decoded S3 volume scans using PolarRadarLayer's
  // and VolumetricRadarLayer's bounded GPU texture ring buffers!
  useEffect(() => {
    if (!isPlaying || !singleWsrMode || level2Scans.length <= 1) {
      return;
    }
    const polar = polarLayerRef.current;
    const volumetric = volumetricLayerRef.current;
    const map = mapRef.current;
    if (!polar || !volumetric || !map || !styleReadyRef.current) return;

    const initRange = l2RangeRef.current;
    if (initRange.count >= 2) {
      if (l2PlayheadRef.current < initRange.start || l2PlayheadRef.current >= initRange.end) {
        l2PlayheadRef.current = initRange.start;
        if (l2LastEmittedRef.current !== initRange.start) {
          l2LastEmittedRef.current = initRange.start;
          latestRef.current.onLevel2FrameChange(initRange.start);
        }
      }
      renderPolarLoopAtPlayhead(polar, volumetric, latestRef.current, l2PlayheadRef.current);
    }

    let lastNow = performance.now();
    let endHoldMs = 0;
    let hasAdvancedOnce = false;
    let rafId = 0;

    const tick = (now: number) => {
      const dtMs = Math.min(250, Math.max(0, now - lastNow));
      lastNow = now;

      if (!document.hidden) {
        const range = l2RangeRef.current;
        if (range.count >= 2) {
          const frameDurationMs = 620 / Math.max(0.25, speed);
          const holdDurationMs = 420 / Math.max(0.5, speed);

          if (l2PlayheadRef.current < range.start) {
            l2PlayheadRef.current = range.start;
            endHoldMs = 0;
          } else if (l2PlayheadRef.current >= range.end) {
            if (!hasAdvancedOnce) {
              l2PlayheadRef.current = range.start;
              endHoldMs = 0;
            } else {
              l2PlayheadRef.current = range.end;
              endHoldMs += dtMs;
              if (endHoldMs >= holdDurationMs) {
                endHoldMs = 0;
                l2PlayheadRef.current = range.start;
              }
            }
          } else {
            endHoldMs = 0;
            const next = l2PlayheadRef.current + dtMs / frameDurationMs;
            if (next >= range.end) {
              l2PlayheadRef.current = range.end;
              endHoldMs = 0;
            } else {
              l2PlayheadRef.current = next;
            }
          }
          hasAdvancedOnce = true;

          const cur = latestRef.current;
          renderPolarLoopAtPlayhead(polar, volumetric, cur, l2PlayheadRef.current);
          cur.dualPaneSyncBus.syncPolarPlayhead?.(l2PlayheadRef.current);

          const floorIdx = Math.max(
            0,
            Math.min(cur.level2Scans.length - 1, Math.floor(l2PlayheadRef.current)),
          );
          if (floorIdx !== l2LastEmittedRef.current) {
            l2LastEmittedRef.current = floorIdx;
            cur.onLevel2FrameChange(floorIdx);
          }
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, singleWsrMode, speed, level2Scans.length]);

  // 5. Synchronize GOES satellite, GLM lightning, NEXRAD storm tracks, NWS alerts, SPC outlooks, LSRs, Radar domes, User beacon, Selected pin
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;
    syncOverlaysAndVectors(map, anchorLayerRef.current, latestRef.current);
    syncGpuVisibilityRef.current();
  }, [
    theme,
    proMode,
    overlays,
    stations,
    selectedStation,
    alertsGeoJson,
    spcGeoJson,
    lsrGeoJson,
    stormTracksBundle,
    selectedStormCellId,
    lightningBucket,
    satelliteBucket,
    selectedPin,
    userLocation,
    measureMode,
    measurePoints,
    measurePreview,
    tripOpen,
    tripOrigin,
    tripDestination,
    tripEvaluation,
    tripActiveWaypointIdx,
    units,
    rhiMode,
    rhiPoints,
    rhiPreview,
    rhiBaseline,
    rhiHoverCoord,
  ]);

  // 5b. Keep map canvas crosshair & smart steering ETA synchronized with Measure Mode, Trip picker & RHI slice picker
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const wantCrosshair = (rhiMode && !rhiBaseline) || measureMode || Boolean(tripPickingSlot);
    map.getCanvas().style.cursor = wantCrosshair ? 'crosshair' : '';
    if (measureMode && measurePoints.length === 2) {
      const [p0, p1] = measurePoints;
      const af = latestRef.current.frames[latestRef.current.activeFrameIndex];
      const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
      const steering = sampleSteeringVectorAt(
        (p0.lat + p1.lat) * 0.5,
        (p0.lon + p1.lon) * 0.5,
        { hourFloat: hr },
      );
      latestRef.current.onMeasureSteeringChange?.(steering);
    } else if (!measureMode) {
      latestRef.current.onMeasureSteeringChange?.(null);
    }
  }, [measureMode, measurePoints, stormTracksBundle, rhiMode, rhiBaseline, tripPickingSlot]);

  // 6. Camera jump commands (region switch, search result, geolocate)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !cameraCommand) return;
    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 820;
    const padBottom =
      isMobile && cameraCommand.bottomSheetPadding
        ? Math.min(340, Math.round(window.innerHeight * 0.42))
        : 0;
    map.flyTo({
      center: cameraCommand.center,
      zoom: cameraCommand.zoom,
      padding: padBottom > 0 ? { top: 112, bottom: padBottom, left: 0, right: 0 } : { top: 0, bottom: 0, left: 0, right: 0 },
      duration: 950,
      essential: true,
    });
  }, [cameraCommand]);

  const handleResetOrientation = () => {
    const map = mapRef.current;
    if (!map) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const dur = reduced ? 0 : 420;
    const bearing = map.getBearing();
    if (Math.abs(bearing) >= 0.5) {
      map.easeTo({ bearing: 0, duration: dur, essential: true });
    } else if (map.getPitch() >= 1.5) {
      map.easeTo({ pitch: 0, duration: dur, essential: true });
    } else if (view3D) {
      map.easeTo({ pitch: 52, duration: dur, essential: true });
    }
  };
  const showCompass = isRotated || isPitched || view3D;
  const compassLabel = isRotated
    ? 'Reset map orientation to true north'
    : isPitched
      ? 'Flatten 3D camera pitch'
      : 'Tilt camera into 3D perspective';
  const compassText = isRotated ? 'North' : isPitched ? 'Flat 2D' : 'Tilt 3D';
  const isCoarsePointer =
    typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

  return (
    <div className="split-pane-primary">
      <div
        ref={containerRef}
        className="baric-map-canvas"
        role="application"
        aria-label="Interactive North America and global weather radar map"
      />
      {splitView && selectedStation && (
        <div className="split-primary-badge glass-pill" aria-hidden="true">
          Pane 1 · {selectedMoment === 'RHO' ? 'CC' : selectedMoment}{' '}
          {selectedElevationDeg.toFixed(1)}°
        </div>
      )}
      {alertHoverTip && (
        <div
          className="alert-hover-tip glass-pill"
          style={{ left: `${alertHoverTip.x}px`, top: `${alertHoverTip.y}px` }}
          aria-hidden="true"
        >
          <span
            className="alert-hover-dot"
            style={{ background: alertHoverTip.color }}
          />
          <span className="alert-hover-event">{alertHoverTip.event}</span>
          <span className="alert-hover-sev">{alertHoverTip.severity}</span>
        </div>
      )}
      {show3DHint && view3D && (
        <div className="gesture-3d-toast glass-pill" role="status">
          <span>
            {isCoarsePointer
              ? 'Two-finger drag up/down to tilt 3D · Twist to rotate'
              : 'Right-drag or Ctrl+drag to tilt & rotate in 3D'}
          </span>
          <button
            type="button"
            className="icon-mini-btn gesture-3d-close"
            onClick={() => setShow3DHint(false)}
            aria-label="Dismiss 3D gesture tip"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
      <div
        ref={mirrorCrosshairRef}
        className="mirror-crosshair"
        aria-hidden="true"
      >
        <svg viewBox="0 0 28 28" width="28" height="28">
          <circle cx="14" cy="14" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M14 2V8M14 20V26M2 14H8M20 14H26" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </div>
      <div className="canvas-utility-stack">
        {(onToggleClipOpen || onToggleTripOpen || onToggleMeasureMode) && (
          <div className="canvas-utility-row">
            {onToggleClipOpen && (
              <button
                type="button"
                className={`map-util-btn glass-pill ${clipOpen ? 'is-on' : ''} ${clipRecording ? 'is-recording' : ''}`}
                onClick={onToggleClipOpen}
                aria-pressed={Boolean(clipOpen)}
                aria-label={clipOpen ? 'Close Storm Clip exporter' : 'Record 3D Storm Clip or save snapshot'}
                title="Record 3D Storm Clip or save HD PNG"
              >
                <Video size={15} aria-hidden="true" />
                <span className="map-util-lbl">Clip</span>
              </button>
            )}
            {onToggleTripOpen && (
              <button
                type="button"
                className={`map-util-btn glass-pill ${tripOpen ? 'is-on' : ''}`}
                onClick={onToggleTripOpen}
                aria-pressed={Boolean(tripOpen)}
                aria-label={tripOpen ? 'Close Trip Corridor weather planner' : 'Plan time-shifted Trip Corridor weather'}
                title="Time-shifted Trip / Commute Corridor Weather"
              >
                <Route size={15} aria-hidden="true" />
                <span className="map-util-lbl">Trip</span>
              </button>
            )}
            {onToggleMeasureMode && (
              <button
                type="button"
                className={`map-util-btn glass-pill ${measureMode ? 'is-on' : ''}`}
                onClick={onToggleMeasureMode}
                aria-pressed={measureMode}
                aria-label={measureMode ? 'Exit distance and storm ETA ruler' : 'Measure distance and storm ETA (M)'}
                title="Measure distance & storm ETA (M)"
              >
                <Ruler size={15} aria-hidden="true" />
                <span className="map-util-lbl">Measure</span>
              </button>
            )}
          </div>
        )}
        <button
          type="button"
          className={`compass-reset-btn glass-pill ${showCompass ? 'is-visible' : ''}`}
          onClick={handleResetOrientation}
          aria-label={compassLabel}
          aria-hidden={!showCompass}
          tabIndex={showCompass ? 0 : -1}
          title={compassLabel}
        >
          <svg viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <circle
              cx="16"
              cy="16"
              r="12.5"
              stroke="currentColor"
              strokeOpacity="0.22"
              strokeWidth="1.2"
            />
            <g ref={compassNeedleRef} className="compass-needle">
              {/* North pointer (coral red) */}
              <path d="M16 5.5 L19.4 16 L16 14.3 L12.6 16 Z" fill="#f43f5e" />
              {/* South pointer (subtle neutral) */}
              <path
                d="M16 26.5 L19.4 16 L16 17.7 L12.6 16 Z"
                fill="currentColor"
                fillOpacity="0.45"
              />
              <circle cx="16" cy="16" r="1.7" fill="currentColor" />
            </g>
          </svg>
          <span className="compass-reset-lbl">{compassText}</span>
        </button>
      </div>
    </div>
  );
}

function setupOverlayLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  gpuSatLayer: GpuSatelliteLayer,
  gpuLayer: GpuRadarLayer,
  polarLayer: PolarRadarLayer,
  stormReliefLayer: StormReliefLayer,
  stormColumnsLayer: StormColumns3DLayer,
  volumetricLayer: VolumetricRadarLayer,
  windLayer: WindParticleLayer,
  theme: ResolvedTheme,
  units: UnitsSystem,
): void {
  const emptyFc: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

  // GPU Timeline-Synced Animated Satellite Layer (strictly beneath ALL composite, Canada & single-site radar!)
  if (!map.getLayer(gpuSatLayer.id)) {
    map.addLayer(gpuSatLayer, anchor);
  }

  // GPU Composite Shader Layer (60 FPS Liquid Flow, dBZ core filter, storm bloom)
  if (!map.getLayer(gpuLayer.id)) {
    map.addLayer(gpuLayer, anchor);
  }

  // Polar Level II WebGL layer (inserted beneath labels & highways)
  if (!map.getLayer(polarLayer.id)) {
    map.addLayer(polarLayer, anchor);
  }

  // CONUS 3D Sculpted Storm-Height Relief Layer (NOAA conus_neet_v18 Enhanced Echo Tops)
  if (!map.getLayer(stormReliefLayer.id)) {
    map.addLayer(stormReliefLayer);
  }

  // True 3D Multi-Altitude Wind Ribbons & Stacked 3D Shear Layer (10 m / 850 hPa / 250 hPa)
  if (!map.getLayer(windLayer.id)) {
    map.addLayer(windLayer);
  }

  // 3D Severe Storm Columns (Hail / Mesocyclone / TVS) & Elevated GOES GLM Lightning Glows
  if (!map.getLayer(stormColumnsLayer.id)) {
    map.addLayer(stormColumnsLayer);
  }

  // True WebGL2 TEXTURE_3D Volumetric NEXRAD Storm Raymarcher (soars above 3D terrain & buildings!)
  if (!map.getLayer(volumetricLayer.id)) {
    map.addLayer(volumetricLayer);
  }

  // Live Baric Isobars (smooth 4 hPa / 2 hPa sea-level pressure contours + inline labels beneath city text)
  if (!map.getSource(ISOBARS_SOURCE)) {
    const isDark = theme === 'dark';
    const haloColor = isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(244, 247, 251, 0.94)';
    map.addSource(ISOBARS_SOURCE, { type: 'geojson', data: emptyFc });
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
          'line-width': [
            'case',
            ['==', ['get', 'isMajor'], 1],
            1.7,
            1.05,
          ],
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
          'text-field': ['get', units === 'imperial' ? 'labelImperial' : 'labelMetric'],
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

  // Synoptic High (H) & Low (L) Pressure Center Badges (single atomic formatted symbol so H/L never collides with its value)
  if (!map.getSource(CENTERS_SOURCE)) {
    const isDark = theme === 'dark';
    const haloColor = isDark ? 'rgba(6, 13, 26, 0.94)' : 'rgba(244, 247, 251, 0.96)';
    map.addSource(CENTERS_SOURCE, { type: 'geojson', data: emptyFc });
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

  // SPC Convective Outlook (beneath labels)
  if (!map.getSource(SPC_SOURCE)) {
    map.addSource(SPC_SOURCE, { type: 'geojson', data: emptyFc });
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

  // NWS Active Warnings & Watches (above labels so severe warnings never hide!)
  if (!map.getSource(ALERTS_SOURCE)) {
    map.addSource(ALERTS_SOURCE, { type: 'geojson', data: emptyFc });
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
        'line-width': [
          'match',
          ['get', 'severity'],
          'Extreme',
          3,
          'Severe',
          2.2,
          1.4,
        ],
        'line-opacity': 0.92,
      },
    });
  }

  // Radar Range Rings
  if (!map.getSource(RINGS_SOURCE)) {
    map.addSource(RINGS_SOURCE, { type: 'geojson', data: emptyFc });
    map.addLayer({
      id: RINGS_LINE,
      type: 'line',
      source: RINGS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'line-color':
          theme === 'dark'
            ? 'rgba(125, 211, 252, 0.38)'
            : 'rgba(2, 132, 199, 0.42)',
        'line-width': 1,
        'line-dasharray': [4, 4],
      },
    });
  }

  // Local Storm Reports
  if (!map.getSource(LSR_SOURCE)) {
    map.addSource(LSR_SOURCE, { type: 'geojson', data: emptyFc });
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

  // NEXRAD Storm Motion Uncertainty Cones (+15m / +30m / +45m)
  if (!map.getSource(STORM_CONES_SOURCE)) {
    map.addSource(STORM_CONES_SOURCE, { type: 'geojson', data: emptyFc });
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

  // NEXRAD Storm Motion Projected Tracks (now -> +15m -> +30m -> +45m)
  if (!map.getSource(STORM_TRACKS_SOURCE)) {
    const isDark = theme === 'dark';
    map.addSource(STORM_TRACKS_SOURCE, { type: 'geojson', data: emptyFc });
    map.addLayer({
      id: STORM_TRACKS_CASING,
      type: 'line',
      source: STORM_TRACKS_SOURCE,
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

  // Forecast Track Waypoints (+15m, +30m, +45m)
  if (!map.getSource(STORM_WAYPOINTS_SOURCE)) {
    const isDark = theme === 'dark';
    map.addSource(STORM_WAYPOINTS_SOURCE, { type: 'geojson', data: emptyFc });
    map.addLayer({
      id: STORM_WAYPOINTS_DOT,
      type: 'circle',
      source: STORM_WAYPOINTS_SOURCE,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': [
          'step',
          ['zoom'],
          ['case', ['>=', ['get', 'rank'], 3], 2.6, 0],
          5.6,
          ['case', ['>=', ['get', 'rank'], 2], 2.8, 0],
          6.6,
          2.6,
        ],
        'circle-color': isDark ? '#f8fafc' : '#0f172a',
        'circle-stroke-color': ['coalesce', ['get', 'color'], '#38bdf8'],
        'circle-stroke-width': 1.4,
      },
    });
    map.addLayer({
      id: STORM_WAYPOINTS_LABEL,
      type: 'symbol',
      source: STORM_WAYPOINTS_SOURCE,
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
        'text-halo-color': isDark
          ? 'rgba(6, 13, 26, 0.92)'
          : 'rgba(255, 255, 255, 0.94)',
        'text-halo-width': 1.5,
      },
    });
  }

  // NEXRAD Storm Cell Attributes (TVS, Mesocyclone, Hail Size & Cell ID markers)
  if (!map.getSource(STORM_CELLS_SOURCE)) {
    const isDark = theme === 'dark';
    map.addSource(STORM_CELLS_SOURCE, { type: 'geojson', data: emptyFc });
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
        'text-halo-color': isDark
          ? 'rgba(6, 13, 26, 0.94)'
          : 'rgba(255, 255, 255, 0.96)',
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

  // US NEXRAD + FAA TDWR Radar Domes
  if (!map.getSource(STATIONS_SOURCE)) {
    map.addSource(STATIONS_SOURCE, { type: 'geojson', data: emptyFc });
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
        'text-color': theme === 'dark' ? '#e2e8f0' : '#0f172a',
        'text-halo-color':
          theme === 'dark'
            ? 'rgba(6, 13, 26, 0.92)'
            : 'rgba(255, 255, 255, 0.92)',
        'text-halo-width': 1.5,
      },
    });
  }

  // User Live Browser Location Beacon ("You are here")
  if (!map.getSource(USER_LOC_SOURCE)) {
    map.addSource(USER_LOC_SOURCE, { type: 'geojson', data: emptyFc });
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
    map.addSource(PIN_SOURCE, { type: 'geojson', data: emptyFc });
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

  // Distance & Storm ETA Measure Tool geodesic line & pins
  if (!map.getSource(MEASURE_LINE_SOURCE)) {
    const isDark = theme === 'dark';
    map.addSource(MEASURE_LINE_SOURCE, { type: 'geojson', data: emptyFc });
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
    map.addSource(MEASURE_PTS_SOURCE, { type: 'geojson', data: emptyFc });
    map.addLayer({
      id: MEASURE_PTS_LAYER,
      type: 'circle',
      source: MEASURE_PTS_SOURCE,
      paint: {
        'circle-radius': 8.5,
        'circle-color': theme === 'dark' ? '#0f172a' : '#ffffff',
        'circle-stroke-color': theme === 'dark' ? '#38bdf8' : '#0284c7',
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
        'text-color': theme === 'dark' ? '#38bdf8' : '#0369a1',
      },
    });
  }

  // Time-Shifted Trip / Commute Weather Corridor Polyline & Waypoints
  if (!map.getSource(TRIP_LINE_SOURCE)) {
    const isDark = theme === 'dark';
    map.addSource(TRIP_LINE_SOURCE, { type: 'geojson', data: emptyFc });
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
    const isDark = theme === 'dark';
    map.addSource(TRIP_PTS_SOURCE, { type: 'geojson', data: emptyFc });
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
        'text-offset': ['case', ['==', ['get', 'isEnd'], 1], ['literal', [0, 0]], ['literal', [0, -1.45]]],
        'text-allow-overlap': true,
      },
      paint: {
        'text-color': isDark ? '#f1f5f9' : '#0f172a',
        'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.92)' : 'rgba(255, 255, 255, 0.95)',
        'text-halo-width': 1.5,
      },
    });
  }

  // Interactive 3D Vertical Cross-Section (RHI) A -> B baseline & live synced hover point
  if (!map.getSource(RHI_LINE_SOURCE)) {
    const isDark = theme === 'dark';
    map.addSource(RHI_LINE_SOURCE, { type: 'geojson', data: emptyFc });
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
    map.addSource(RHI_PTS_SOURCE, { type: 'geojson', data: emptyFc });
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
    map.addSource(RHI_HOVER_SOURCE, { type: 'geojson', data: emptyFc });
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

interface CompositeRefs {
  frameUrlsRef: React.MutableRefObject<string[]>;
  caUrlsRef: React.MutableRefObject<string[]>;
  hiresUrlRef: React.MutableRefObject<string>;
  hiresLoadedRef: React.MutableRefObject<boolean>;
  lastOpacityRef: React.MutableRefObject<Map<string, number>>;
}

function syncAllDynamicLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  props: RadarMapProps,
  polar: PolarRadarLayer,
  volumetric: VolumetricRadarLayer,
  refs: CompositeRefs,
): void {
  syncCompositeLayers(map, anchor, props, refs);
  syncSingleSiteLayers(map, anchor, props, polar, volumetric);
  syncOverlaysAndVectors(map, anchor, props);
}

function syncCompositeLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  props: RadarMapProps,
  refs: CompositeRefs,
  zoomInteracting = false,
): void {
  const {
    compositeMode,
    winterPrecip,
    palette,
    radarOpacity,
    smoothRadar,
    frames,
    activeFrameIndex,
    isPlaying,
    loopPrimed,
    canadaLoopPrimed,
    futureEnabled,
    proMode,
    selectedStation,
    level2Volume,
  } = props;

  if (frames.length === 0) return;

  const resampling = smoothRadar ? 'linear' : 'nearest';
  const beforeLayer = map.getLayer('baric-gpu-composite')
    ? 'baric-gpu-composite'
    : map.getLayer('baric-polar-l2')
      ? 'baric-polar-l2'
      : anchor;

  // Dim composite slightly when a single-site radar is actively overlaid in Pro mode
  const singleWsrMode =
    proMode &&
    selectedStation !== null &&
    selectedStation.stationType === 'WSR-88D' &&
    props.level2Scans.length > 0;
  const compositePlaying = isPlaying && !singleWsrMode;
  const singleSiteActive =
    proMode &&
    selectedStation !== null &&
    (selectedStation.stationType === 'TDWR' || level2Volume !== null);
  const muteComposite =
    singleSiteActive &&
    (props.volumetric3D ||
      (selectedStation?.stationType === 'WSR-88D' && props.selectedMoment !== 'REF'));
  const effectiveOpacity = muteComposite
    ? 0
    : singleSiteActive
      ? radarOpacity * 0.22
      : radarOpacity;

  // 1. Primary fast animation pool (256px tiles = ~220ms each over HTTP/2 -> entire 10-frame loop buffers in < 1s!)
  const prevUrls = refs.frameUrlsRef.current;
  for (let i = frames.length; i < prevUrls.length; i++) {
    const id = `${COMP_PREFIX}${i}`;
    if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(id)) map.removeSource(id);
  }

  const nextUrls: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const id = `${COMP_PREFIX}${i}`;
    // Progressive resolution: use fast 256px for loop frames (buffers ~2x faster!),
    // while the paused/active frame upgrades seamlessly via HIRES_ACTIVE at 512px below!
    const tileUrl = buildBaricTileUrl(
      compositeMode,
      palette,
      frame.isoTime,
      frame.iemOffset,
      256,
      winterPrecip,
    );
    nextUrls.push(tileUrl);

    if (prevUrls[i] !== tileUrl || !map.getLayer(id)) {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
      refs.lastOpacityRef.current.delete(id);
      map.addSource(id, {
        type: 'raster',
        tiles: [tileUrl],
        tileSize: 1024,
        maxzoom: 8,
      });
      map.addLayer(
        {
          id,
          type: 'raster',
          source: id,
          layout: {
            visibility:
              frame.kind === 'hrrr'
                ? i === activeFrameIndex || compositePlaying || futureEnabled
                  ? 'visible'
                  : 'none'
                : i === activeFrameIndex || loopPrimed || compositePlaying
                  ? 'visible'
                  : 'none',
          },
          paint: {
            'raster-opacity': 0,
            'raster-opacity-transition': { duration: 0, delay: 0 },
            'raster-fade-duration': 0,
            'raster-resampling': resampling,
          },
        },
        beforeLayer,
      );
      refs.lastOpacityRef.current.set(id, 0);
    }
  }
  refs.frameUrlsRef.current = nextUrls;

  // Keep observed & nowcast frames mounted once primed; pre-warm HRRR frames once the user
  // explicitly toggles Future (+6h) ON so Past -> Future playback never stalls on cold tiles!
  // Note: `raster-opacity` is owned exclusively by `syncGpuVisibility()` right after this call
  // so MapLibre raster layers NEVER blank to 0 unless `GpuRadarLayer` confirms 100% coverage!
  for (let i = 0; i < frames.length; i++) {
    const id = `${COMP_PREFIX}${i}`;
    if (!map.getLayer(id)) continue;
    const frame = frames[i];
    const shouldBeVisible = zoomInteracting
      ? i === activeFrameIndex
      : frame.kind === 'hrrr'
        ? i === activeFrameIndex || compositePlaying || futureEnabled
        : i === activeFrameIndex || loopPrimed || compositePlaying;
    const nextVis = shouldBeVisible ? 'visible' : 'none';
    if (map.getLayoutProperty(id, 'visibility') !== nextVis) {
      map.setLayoutProperty(id, 'visibility', nextVis);
    }
    if (map.getPaintProperty(id, 'raster-resampling') !== resampling) {
      map.setPaintProperty(id, 'raster-resampling', resampling);
    }
  }

  // 2. Progressive 512px Hi-Res Sharpening Layer (activates smoothly when paused on any observed frame!)
  const activeFrame = frames[activeFrameIndex];
  const wantHires = !compositePlaying && activeFrame != null && activeFrame.kind === 'observed';
  if (wantHires && activeFrame) {
    const hiUrl = buildBaricTileUrl(
      compositeMode,
      palette,
      activeFrame.isoTime,
      activeFrame.iemOffset,
      512,
      winterPrecip,
    );
    if (refs.hiresUrlRef.current !== hiUrl || !map.getLayer(HIRES_ACTIVE)) {
      refs.hiresLoadedRef.current = false;
      if (map.getLayer(HIRES_ACTIVE)) map.removeLayer(HIRES_ACTIVE);
      if (map.getSource(HIRES_ACTIVE)) map.removeSource(HIRES_ACTIVE);
      map.addSource(HIRES_ACTIVE, {
        type: 'raster',
        tiles: [hiUrl],
        tileSize: 1024,
        maxzoom: 8,
      });
      map.addLayer(
        {
          id: HIRES_ACTIVE,
          type: 'raster',
          source: HIRES_ACTIVE,
          paint: {
            'raster-opacity': effectiveOpacity,
            'raster-opacity-transition': { duration: 0, delay: 0 },
            'raster-fade-duration': 160,
            'raster-resampling': resampling,
          },
        },
        beforeLayer,
      );
      refs.lastOpacityRef.current.set(HIRES_ACTIVE, effectiveOpacity);
      refs.hiresUrlRef.current = hiUrl;
    } else {
      map.setLayoutProperty(HIRES_ACTIVE, 'visibility', 'visible');
      if (refs.lastOpacityRef.current.get(HIRES_ACTIVE) !== effectiveOpacity) {
        refs.lastOpacityRef.current.set(HIRES_ACTIVE, effectiveOpacity);
        map.setPaintProperty(HIRES_ACTIVE, 'raster-opacity', effectiveOpacity);
      }
      map.setPaintProperty(HIRES_ACTIVE, 'raster-resampling', resampling);
      if (refs.hiresLoadedRef.current) {
        const activeId = `${COMP_PREFIX}${activeFrameIndex}`;
        if (map.getLayer(activeId) && refs.lastOpacityRef.current.get(activeId) !== 0) {
          refs.lastOpacityRef.current.set(activeId, 0);
          map.setPaintProperty(activeId, 'raster-opacity', 0);
        }
      }
    }
  } else if (map.getLayer(HIRES_ACTIVE)) {
    map.setLayoutProperty(HIRES_ACTIVE, 'visibility', 'none');
  }

  // 3. Non-blocking Canada Companion Layer (ECCC GeoMet clipped north of US-Canada border)
  // Runs independently in unified mode so slower Canadian WMS never stalls US radar or playback!
  const wantCanada = compositeMode === 'unified';
  const prevCaUrls = refs.caUrlsRef.current;

  if (!wantCanada) {
    for (let i = 0; i < prevCaUrls.length; i++) {
      const id = `${CA_PREFIX}${i}`;
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    }
    refs.caUrlsRef.current = [];
  } else {
    for (let i = frames.length; i < prevCaUrls.length; i++) {
      const id = `${CA_PREFIX}${i}`;
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    }
    const nextCaUrls: string[] = [];
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const id = `${CA_PREFIX}${i}`;
      const caUrl = buildBaricTileUrl(
        'canada-eccc',
        palette,
        frame.isoTime,
        frame.iemOffset,
        256,
        winterPrecip,
      );
      nextCaUrls.push(caUrl);

      if (prevCaUrls[i] !== caUrl || !map.getLayer(id)) {
        if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(id)) map.removeSource(id);
        refs.lastOpacityRef.current.delete(id);
        map.addSource(id, {
          type: 'raster',
          tiles: [caUrl],
          tileSize: 1024,
          maxzoom: 8,
        });
        map.addLayer(
          {
            id,
            type: 'raster',
            source: id,
            layout: {
              visibility:
                i === activeFrameIndex || canadaLoopPrimed || compositePlaying
                  ? 'visible'
                  : 'none',
            },
            paint: {
              'raster-opacity': 0,
              'raster-opacity-transition': { duration: 0, delay: 0 },
              'raster-fade-duration': 0,
              'raster-resampling': resampling,
            },
          },
          beforeLayer,
        );
        refs.lastOpacityRef.current.set(id, 0);
      }
    }
    refs.caUrlsRef.current = nextCaUrls;

    for (let i = 0; i < frames.length; i++) {
      const id = `${CA_PREFIX}${i}`;
      if (!map.getLayer(id)) continue;
      const frame = frames[i];
      if (frame.kind === 'hrrr') {
        if (map.getLayoutProperty(id, 'visibility') !== 'none') {
          map.setLayoutProperty(id, 'visibility', 'none');
        }
        if (refs.lastOpacityRef.current.get(id) !== 0) {
          refs.lastOpacityRef.current.set(id, 0);
          map.setPaintProperty(id, 'raster-opacity', 0);
        }
        continue;
      }
      // Keep HTTP/1.1 ECCC GeoMet on active-frame-only until the user actually plays/scrubs the loop!
      const shouldBeVisible = zoomInteracting
        ? i === activeFrameIndex
        : i === activeFrameIndex || canadaLoopPrimed || compositePlaying;
      const nextVis = shouldBeVisible ? 'visible' : 'none';
      if (map.getLayoutProperty(id, 'visibility') !== nextVis) {
        map.setLayoutProperty(id, 'visibility', nextVis);
      }
      if (map.getPaintProperty(id, 'raster-resampling') !== resampling) {
        map.setPaintProperty(id, 'raster-resampling', resampling);
      }
    }
  }
}

function resolvePolarSweep(
  volume: Level2Volume | null | undefined,
  elevationDeg: number,
  moment: SingleSiteProduct,
): PolarSweepRef | null {
  if (!volume) return null;
  const rawMoment = resolveRawMoment(moment);
  const tilt = selectSweepForMoment(volume, elevationDeg, moment);
  const slice = tilt?.moments[rawMoment];
  if (!tilt || !slice) return null;
  return { scanKey: volume.scanKey, tilt, slice };
}

function renderPolarLoopAtPlayhead(
  polar: PolarRadarLayer,
  volumetric: VolumetricRadarLayer,
  props: RadarMapProps,
  playhead: number,
): void {
  const {
    proMode,
    selectedStation,
    level2Volume,
    level2Scans,
    level2Volumes,
    selectedMoment,
    selectedElevationDeg,
    stormMotion,
    volumetric3D,
    volCutoffDbz,
    volExaggeration,
    volDensity,
    palette,
    radarOpacity,
    smoothRadar,
    liquidFlow,
    isPlaying,
  } = props;

  if (
    !proMode ||
    !selectedStation ||
    selectedStation.stationType !== 'WSR-88D'
  ) {
    polar.setLoopFrame(null);
    volumetric.setVolumeInput(null);
    return;
  }

  const idxA = Math.max(0, Math.min(level2Scans.length - 1, Math.floor(playhead)));
  const frac = Math.max(0, Math.min(1, playhead - idxA));
  const scanA = level2Scans[idxA];
  const volA = (scanA ? level2Volumes[scanA.key] : null) ?? level2Volume;
  const sweepA = resolvePolarSweep(volA, selectedElevationDeg, selectedMoment);
  if (!sweepA || !volA) {
    polar.setLoopFrame(null);
    volumetric.setVolumeInput(null);
    return;
  }

  let sweepB: PolarSweepRef | null = null;
  let volB: Level2Volume | null = null;
  let mix = 0;
  if (isPlaying && liquidFlow && frac > 0.001 && idxA + 1 < level2Scans.length) {
    const scanB = level2Scans[idxA + 1];
    const candidateVolB = scanB ? level2Volumes[scanB.key] : null;
    sweepB = resolvePolarSweep(candidateVolB, selectedElevationDeg, selectedMoment);
    if (sweepB && candidateVolB) {
      volB = candidateVolB;
      mix = frac;
    }
  }

  // When Volumetric 3D Cloud Mode is active, drive the WebGL2 TEXTURE_3D raymarcher directly
  // above the 3D terrain while keeping a crisp 45% terrain-draped polar footprint beneath it!
  if (volumetric3D) {
    volumetric.setVolumeInput({
      stationId: selectedStation.id,
      stationLat: selectedStation.lat,
      stationLon: selectedStation.lon,
      stationElevationM: selectedStation.elevationM,
      moment: selectedMoment,
      stormMotion,
      volumeA: volA,
      volumeB: volB,
      mix,
      palette,
      opacity: Math.min(1, radarOpacity * 1.15),
      cutoffDbz: volCutoffDbz,
      verticalExaggeration: volExaggeration,
      density: volDensity,
    });
  } else {
    volumetric.setVolumeInput(null);
  }

  polar.setLoopFrame({
    stationId: selectedStation.id,
    stationLat: selectedStation.lat,
    stationLon: selectedStation.lon,
    moment: selectedMoment,
    stormMotion,
    sweepA,
    sweepB,
    mix,
    palette,
    opacity: volumetric3D ? radarOpacity * 0.45 : radarOpacity,
    smooth: smoothRadar,
  });
}

function syncSingleSiteLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  props: RadarMapProps,
  polar: PolarRadarLayer,
  volumetric: VolumetricRadarLayer,
  playheadOverride?: number,
): void {
  const {
    proMode,
    selectedStation,
    tdwrProduct,
    radarOpacity,
    smoothRadar,
    overlays,
  } = props;

  // Tear down previous TDWR layer if no longer active
  const wantTdwr =
    proMode && selectedStation !== null && selectedStation.stationType === 'TDWR';

  if (wantTdwr && selectedStation) {
    polar.setLoopFrame(null);
    volumetric.setVolumeInput(null);
    const code = selectedStation.id.toLowerCase();
    const wmsUrl =
      `https://opengeo.ncep.noaa.gov/geoserver/${code}/${code}_${tdwrProduct}/ows` +
      `?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${code}_${tdwrProduct}` +
      `&STYLES=&FORMAT=image/png&TRANSPARENT=true&WIDTH=256&HEIGHT=256&CRS=EPSG:3857&BBOX={bbox-epsg-3857}`;

    const existingSrc = map.getSource(TDWR_SOURCE) as maplibregl.RasterTileSource | undefined;
    const prevUrl = (existingSrc as unknown as { tiles?: string[] } | undefined)?.tiles?.[0];
    if (prevUrl !== wmsUrl) {
      if (map.getLayer(TDWR_LAYER)) map.removeLayer(TDWR_LAYER);
      if (map.getSource(TDWR_SOURCE)) map.removeSource(TDWR_SOURCE);
      map.addSource(TDWR_SOURCE, {
        type: 'raster',
        tiles: [wmsUrl],
        tileSize: 256,
        maxzoom: 12,
      });
      map.addLayer(
        {
          id: TDWR_LAYER,
          type: 'raster',
          source: TDWR_SOURCE,
          paint: {
            'raster-opacity': radarOpacity,
            'raster-resampling': smoothRadar ? 'linear' : 'nearest',
          },
        },
        anchor,
      );
    } else if (map.getLayer(TDWR_LAYER)) {
      map.setPaintProperty(TDWR_LAYER, 'raster-opacity', radarOpacity);
      map.setPaintProperty(
        TDWR_LAYER,
        'raster-resampling',
        smoothRadar ? 'linear' : 'nearest',
      );
    }
  } else {
    if (map.getLayer(TDWR_LAYER)) map.removeLayer(TDWR_LAYER);
    if (map.getSource(TDWR_SOURCE)) map.removeSource(TDWR_SOURCE);

    // WSR-88D native browser-decoded Level II WebGL Polar + Volumetric 3D Renderer
    renderPolarLoopAtPlayhead(
      polar,
      volumetric,
      props,
      playheadOverride ?? props.level2ActiveIndex,
    );
  }

  // Range rings around selected single-site radar dome
  const ringsSrc = map.getSource(RINGS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (ringsSrc && map.getLayer(RINGS_LINE)) {
    if (proMode && selectedStation && overlays.rangeRings) {
      const radii =
        selectedStation.stationType === 'TDWR' ? [25, 50, 89] : [50, 100, 150, 230];
      ringsSrc.setData(
        buildRangeRingsGeoJson(selectedStation.lat, selectedStation.lon, radii),
      );
      map.setLayoutProperty(RINGS_LINE, 'visibility', 'visible');
    } else {
      map.setLayoutProperty(RINGS_LINE, 'visibility', 'none');
    }
  }
}

function syncOverlaysAndVectors(
  map: maplibregl.Map,
  anchor: string | undefined,
  props: RadarMapProps,
): void {
  const {
    theme,
    proMode,
    overlays,
    stations,
    selectedStation,
    alertsGeoJson,
    spcGeoJson,
    lsrGeoJson,
    stormTracksBundle,
    selectedStormCellId,
    lightningBucket,
    selectedPin,
    userLocation,
    measureMode,
    measurePoints,
    measurePreview,
    tripOpen,
    tripOrigin,
    tripDestination,
    tripEvaluation,
    tripActiveWaypointIdx,
    units,
    rhiMode,
    rhiPoints,
    rhiPreview,
    rhiBaseline,
    rhiHoverCoord,
  } = props;

  // GOES-19 / GOES-18 GLM Lightning Flash Extent Density (above radar, below city labels & alerts)
  if (!overlays.lightning) {
    if (map.getLayer(GLM_LAYER)) map.removeLayer(GLM_LAYER);
    if (map.getSource(GLM_SOURCE)) map.removeSource(GLM_SOURCE);
  } else {
    const glmUrl = buildBaricGlmTileUrl(theme, lightningBucket);
    const existingGlm = map.getSource(GLM_SOURCE) as unknown as { tiles?: string[] } | undefined;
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

  // Animated global/GOES satellite rendering is now handled by `GpuSatelliteLayer`
  // (`baric-gpu-satellite`, synced directly to the radar timeline playhead in `syncGpuVisibility`).

  // NWS Active Alerts
  const alertsSrc = map.getSource(ALERTS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (alertsSrc && map.getLayer(ALERTS_FILL)) {
    if (alertsGeoJson) alertsSrc.setData(alertsGeoJson);
    const vis = overlays.nwsAlerts ? 'visible' : 'none';
    map.setLayoutProperty(ALERTS_FILL, 'visibility', vis);
    map.setLayoutProperty(ALERTS_LINE, 'visibility', vis);
  }

  // SPC Convective Outlook
  const spcSrc = map.getSource(SPC_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (spcSrc && map.getLayer(SPC_FILL)) {
    if (spcGeoJson) spcSrc.setData(spcGeoJson);
    const vis = proMode && overlays.spcOutlook ? 'visible' : 'none';
    map.setLayoutProperty(SPC_FILL, 'visibility', vis);
    map.setLayoutProperty(SPC_LINE, 'visibility', vis);
  }

  // Local Storm Reports
  const lsrSrc = map.getSource(LSR_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (lsrSrc && map.getLayer(LSR_LAYER)) {
    if (lsrGeoJson) lsrSrc.setData(lsrGeoJson);
    const vis = proMode && overlays.stormReports ? 'visible' : 'none';
    map.setLayoutProperty(LSR_LAYER, 'visibility', vis);
  }

  // NEXRAD Storm Tracks, Uncertainty Cones, Waypoints & Cell Badges (Hail / Meso / TVS)
  const stormVis = overlays.stormTracks && stormTracksBundle ? 'visible' : 'none';
  const conesSrc = map.getSource(STORM_CONES_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const tracksSrc = map.getSource(STORM_TRACKS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const wpSrc = map.getSource(STORM_WAYPOINTS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const cellsSrc = map.getSource(STORM_CELLS_SOURCE) as maplibregl.GeoJSONSource | undefined;

  if (stormTracksBundle) {
    conesSrc?.setData(stormTracksBundle.conesGeoJson);
    tracksSrc?.setData(stormTracksBundle.tracksGeoJson);
    wpSrc?.setData(stormTracksBundle.waypointsGeoJson);
    if (cellsSrc) {
      cellsSrc.setData({
        type: 'FeatureCollection',
        features: stormTracksBundle.cellsGeoJson.features.map((f) => ({
          ...f,
          properties: {
            ...(f.properties ?? {}),
            selected: f.properties?.id === selectedStormCellId ? 1 : 0,
          },
        })),
      });
    }
  }
  for (const lid of [
    STORM_CONES_FILL,
    STORM_CONES_LINE,
    STORM_TRACKS_CASING,
    STORM_TRACKS_LINE,
    STORM_WAYPOINTS_DOT,
    STORM_WAYPOINTS_LABEL,
    STORM_CELLS_HALO,
    STORM_CELLS_DOT,
    STORM_CELLS_LABEL,
  ]) {
    if (map.getLayer(lid)) map.setLayoutProperty(lid, 'visibility', stormVis);
  }

  // Radar Domes (shown in Pro mode when toggle is enabled)
  const stSrc = map.getSource(STATIONS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (stSrc && map.getLayer(STATIONS_DOT)) {
    stSrc.setData(buildStationsGeoJson(stations, selectedStation?.id ?? null));
    const vis = proMode && overlays.radarDomes ? 'visible' : 'none';
    map.setLayoutProperty(STATIONS_GLOW, 'visibility', vis);
    map.setLayoutProperty(STATIONS_DOT, 'visibility', vis);
    map.setLayoutProperty(STATIONS_LABEL, 'visibility', vis);
  }

  // User Live Location Beacon
  const userSrc = map.getSource(USER_LOC_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (userSrc) {
    userSrc.setData(
      userLocation
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'Point',
                  coordinates: [userLocation.lon, userLocation.lat],
                },
                properties: {},
              },
            ],
          }
        : { type: 'FeatureCollection', features: [] },
    );
  }

  // Clicked Location Pin
  const pinSrc = map.getSource(PIN_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (pinSrc) {
    pinSrc.setData(
      selectedPin
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'Point',
                  coordinates: [selectedPin.lon, selectedPin.lat],
                },
                properties: {},
              },
            ],
          }
        : { type: 'FeatureCollection', features: [] },
    );
  }

  // Distance & Storm ETA Measure Geodesic Line & Endpoints
  const mLineSrc = map.getSource(MEASURE_LINE_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const mPtsSrc = map.getSource(MEASURE_PTS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (mLineSrc && mPtsSrc) {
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
    mPtsSrc.setData({ type: 'FeatureCollection', features: pts });
    mLineSrc.setData(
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
        : { type: 'FeatureCollection', features: [] },
    );
  }

  // Time-Shifted Trip Corridor Polyline & Waypoint Markers
  const tripLineSrc = map.getSource(TRIP_LINE_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const tripPtsSrc = map.getSource(TRIP_PTS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (tripLineSrc && tripPtsSrc) {
    if (tripOpen && tripEvaluation) {
      tripLineSrc.setData({
        type: 'FeatureCollection',
        features: tripEvaluation.segments.map((seg) => ({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: seg.coordinates },
          properties: { color: seg.color, tier: seg.tier },
        })),
      });
      const lastWpIdx = tripEvaluation.waypoints.length - 1;
      tripPtsSrc.setData({
        type: 'FeatureCollection',
        features: tripEvaluation.waypoints.map((wp) => {
          const isEnd = wp.index === 0 || wp.index === lastWpIdx;
          const tempStr =
            units === 'imperial'
              ? `${Math.round((wp.tempC * 9) / 5 + 32)}°`
              : `${Math.round(wp.tempC)}°`;
          const label = wp.index === 0 ? 'A' : wp.index === lastWpIdx ? 'B' : tempStr;
          return {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [wp.lon, wp.lat] },
            properties: {
              label,
              color: wp.color,
              isEnd: isEnd ? 1 : 0,
              isActive: tripActiveWaypointIdx === wp.index ? 1 : 0,
            },
          };
        }),
      });
    } else if (tripOpen && (tripOrigin || tripDestination)) {
      tripLineSrc.setData({ type: 'FeatureCollection', features: [] });
      const pendingPts: GeoJSON.Feature[] = [];
      if (tripOrigin) {
        pendingPts.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [tripOrigin.lon, tripOrigin.lat] },
          properties: { label: 'A', color: '#22c55e', isEnd: 1, isActive: 0 },
        });
      }
      if (tripDestination) {
        pendingPts.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [tripDestination.lon, tripDestination.lat] },
          properties: { label: 'B', color: '#38bdf8', isEnd: 1, isActive: 0 },
        });
      }
      tripPtsSrc.setData({ type: 'FeatureCollection', features: pendingPts });
    } else {
      tripLineSrc.setData({ type: 'FeatureCollection', features: [] });
      tripPtsSrc.setData({ type: 'FeatureCollection', features: [] });
    }
  }

  // Interactive 3D Vertical Cross-Section (RHI) A -> B baseline & live synced hover point
  const rhiLineSrc = map.getSource(RHI_LINE_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const rhiPtsSrc = map.getSource(RHI_PTS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const rhiHoverSrc = map.getSource(RHI_HOVER_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (rhiLineSrc && rhiPtsSrc) {
    const rStart = rhiMode ? (rhiBaseline?.start ?? rhiPoints[0]) : undefined;
    const rEnd = rhiMode ? (rhiBaseline?.end ?? rhiPoints[1] ?? rhiPreview ?? undefined) : undefined;
    const rPts: GeoJSON.Feature[] = [];
    if (rStart) {
      rPts.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [rStart.lon, rStart.lat] },
        properties: { label: 'A' },
      });
    }
    if (rEnd) {
      rPts.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [rEnd.lon, rEnd.lat] },
        properties: { label: 'B' },
      });
    }
    rhiPtsSrc.setData({ type: 'FeatureCollection', features: rPts });
    rhiLineSrc.setData(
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
        : { type: 'FeatureCollection', features: [] },
    );
  }

  if (rhiHoverSrc) {
    rhiHoverSrc.setData(
      rhiMode && rhiHoverCoord
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'Point',
                  coordinates: [rhiHoverCoord.lon, rhiHoverCoord.lat],
                },
                properties: {},
              },
            ],
          }
        : { type: 'FeatureCollection', features: [] },
    );
  }
}

function buildCenterBadgeTextField(units: UnitsSystem): maplibregl.ExpressionSpecification {
  return [
    'format',
    ['get', 'kind'],
    { 'font-scale': 2.2 },
    '\n',
    {},
    ['get', units === 'imperial' ? 'valueImperial' : 'valueMetric'],
    { 'font-scale': 0.92 },
  ];
}

function applyIsobarBundleToMap(
  map: maplibregl.Map,
  bundle: IsobarGeoJsonBundle | null,
  visible: boolean,
): void {
  const vis = visible && bundle ? 'visible' : 'none';
  const isoSrc = map.getSource(ISOBARS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const ctrSrc = map.getSource(CENTERS_SOURCE) as maplibregl.GeoJSONSource | undefined;

  if (bundle) {
    isoSrc?.setData(bundle.contours);
    ctrSrc?.setData(bundle.centers);
  }
  if (map.getLayer(ISOBARS_LINE)) map.setLayoutProperty(ISOBARS_LINE, 'visibility', vis);
  if (map.getLayer(ISOBARS_LABEL)) map.setLayoutProperty(ISOBARS_LABEL, 'visibility', vis);
  if (map.getLayer(CENTERS_BADGE)) map.setLayoutProperty(CENTERS_BADGE, 'visibility', vis);
}

function syncIsobarLabelUnits(map: maplibregl.Map, units: UnitsSystem): void {
  if (map.getLayer(ISOBARS_LABEL)) {
    map.setLayoutProperty(ISOBARS_LABEL, 'text-field', [
      'get',
      units === 'imperial' ? 'labelImperial' : 'labelMetric',
    ]);
  }
  if (map.getLayer(CENTERS_BADGE)) {
    map.setLayoutProperty(CENTERS_BADGE, 'text-field', buildCenterBadgeTextField(units));
  }
}
