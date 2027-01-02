import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Route, Ruler, Video, X } from 'lucide-react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';

maplibregl.setWorkerUrl(maplibreWorkerUrl);

import type { PolarRadarLayer } from '../nexrad/PolarRadarLayer';
import type { VolumetricRadarLayer } from '../nexrad/VolumetricRadarLayer';
import type * as EchoTopsModule from '../providers/echoTops';
import type { IsobarGeoJsonBundle } from '../providers/isobars';
import type { IsobarWorkerRequest, IsobarWorkerResponse } from '../providers/isobarWorker';
import type * as LightningModule from '../providers/lightning';
import type * as MarineModule from '../providers/marine';
import type * as SnotelModule from '../providers/snotel';
import { sampleSteeringVectorAt, setSharedWindGrid } from '../providers/steeringFlow';
import type * as TemperatureModule from '../providers/temperature';
import { onTileFieldCached, registerBaricTileProtocol } from '../providers/tileHarmonizer';
import { fetchWindGrid, windGridCoversViewport } from '../providers/wind';
import type * as WinterForecastModule from '../providers/winterForecast';
import type { DualPaneSyncBus } from '../utils/dualPaneSync';
import {
  isForecastAccumMode,
  type AirQualityGrid,
  type AirQualityMode,
  type BasemapStyle,
  type BuoyObservation,
  type ForecastAccumMode,
  type ForecastAccumStep,
  type MarineGrid,
  type MetarObservation,
  type OverlayState,
  type PrecipAccumGrid,
  type PrecipAccumMode,
  type RadarQualityState,
  type ResolvedTheme,
  type SnotelObservation,
  type StormTracksBundle,
  type TempOverlayField,
  type TemperatureGrid,
  type TimelineFrame,
  type UnitPreferences,
  type WeatherFrontsBundle,
  type WindAltitude,
  type WindGrid,
  type WinterForecastGrid,
} from '../types/radar';
import type { AirQualityLayer } from './AirQualityLayer';
import { GpuRadarLayer } from './GpuRadarLayer';
import type { GpuSatelliteLayer } from './GpuSatelliteLayer';
import type { PrecipAccumLayer } from './PrecipAccumLayer';
import type { StormColumns3DLayer } from './StormColumns3DLayer';
import type { StormReliefLayer } from './StormReliefLayer';
import type { TemperatureLayer } from './TemperatureLayer';
import type { WaveHeightLayer } from './WaveHeightLayer';
import type { WindParticleLayer } from './WindParticleLayer';
import { findRadarAnchorLayer, loadBasemapStyle, registerBaricUsgsProtocol } from './basemap';
import {
  applyZoomLayerVisibility,
  computeCompositeReadiness,
  evaluateCompositeQuality,
  syncCompositeLayers,
  syncGpuAndReliefVisibility,
  type CompositeSyncInput,
} from './compositeLayerSync';
import {
  handleMapClickInteraction,
  handleMapMouseMoveInteraction,
  type AlertHoverTip,
} from './mapPointerTelemetry';
import { MapZoomControls } from './MapZoomControls';
import type { MapZoomStepper } from './mapZoomController';
import {
  applyBuoysToMap,
  applyIsobarBundleToMap,
  applySwellArrowsToMap,
  applyTempLabelsToMap,
  collectRenderedCityAnchors,
  setupOverlayLayers,
  syncIsobarLabelUnits,
  type OverlayCustomLayers,
} from './overlaySetup';
import { startPlaybackRafLoop } from './playbackLoop';
import {
  COMP_PREFIX,
  HIRES_ACTIVE,
  ISOBARS_LINE,
  type CameraCommand,
  type CompositeRefs,
  type LoopRange,
  type RadarMapProps,
  type ZoomCommand,
} from './radarMapConstants';
import {
  computeLevel2ReadyRange,
  renderPolarLoopAtPlayhead,
  syncSingleSiteLayers,
} from './singleSiteLayerSync';
import { apply3DWorldState } from './terrain3d';
import { syncOverlaysAndVectors } from './vectorOverlaySync';
import { detectWebGL2Support } from './webglSupport';

export type { CameraCommand, ZoomCommand };

const LazyFallbackRadarMap = lazy(() => import('./FallbackRadarMap'));

export function RadarMap(props: RadarMapProps) {
  const { mapCaptureRef } = props;
  const [fallbackReason, setFallbackReason] = useState<string | null>(() => {
    const probe = detectWebGL2Support();
    return probe.supported ? null : (probe.reason ?? 'WebGL2 is disabled in this browser.');
  });

  useEffect(() => {
    if (fallbackReason !== null && mapCaptureRef) {
      mapCaptureRef.current = {
        getMap: () => null,
        isWebGLActive: () => false,
      };
    }
  }, [fallbackReason, mapCaptureRef]);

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
          onSelectTripWaypoint={props.onSelectTripWaypoint}
          clipOpen={props.clipOpen}
          onToggleClipOpen={props.onToggleClipOpen}
          cameraCommand={props.cameraCommand}
          zoomCommand={props.zoomCommand}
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

interface StormColumnsSyncInput {
  view3D: boolean;
  terrainExaggeration: number;
  theme: ResolvedTheme;
  overlays: Pick<OverlayState, 'stormTracks' | 'lightning'>;
  stormTracksBundle: StormTracksBundle | null;
  selectedStormCellId: string | null;
  lightningBucket: number;
  frames: TimelineFrame[];
  activeFrameIndex: number;
}

interface WindRefreshInput {
  frames: TimelineFrame[];
  activeFrameIndex: number;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  isobarsEnabled: boolean;
  isPlaying: boolean;
  measureMode: boolean;
  measurePoints: RadarMapProps['measurePoints'];
  measurePreview: RadarMapProps['measurePreview'];
  proMode: boolean;
  selectedStation: RadarMapProps['selectedStation'];
  selectedMoment: RadarMapProps['selectedMoment'];
  splitView: boolean;
  secondaryMoment: RadarMapProps['secondaryMoment'];
  view3D: boolean;
  terrainExaggeration: number;
  theme: ResolvedTheme;
}

interface MarineRefreshInput {
  frames: TimelineFrame[];
  activeFrameIndex: number;
  wavesEnabled: boolean;
  basemap: BasemapStyle;
  theme: ResolvedTheme;
  units: UnitPreferences;
}

interface TempRefreshInput {
  frames: TimelineFrame[];
  activeFrameIndex: number;
  tempEnabled: boolean;
  tempField?: TempOverlayField;
  basemap: BasemapStyle;
  theme: ResolvedTheme;
  units: UnitPreferences;
}

interface AirQualityRefreshInput {
  frames: TimelineFrame[];
  activeFrameIndex: number;
  airQualityMode?: AirQualityMode;
  basemap: BasemapStyle;
  theme: ResolvedTheme;
}

interface PrecipAccumRefreshInput {
  precipAccumMode?: PrecipAccumMode;
  forecastAccumStep?: ForecastAccumStep;
  units: UnitPreferences;
  basemap: BasemapStyle;
  theme: ResolvedTheme;
}

function syncStormColumnsLayer(
  colLayer: StormColumns3DLayer | null,
  input: StormColumnsSyncInput,
  lightningMod: typeof LightningModule | null,
): void {
  if (!colLayer) return;
  const af = input.frames[input.activeFrameIndex];
  colLayer.setConfig({
    view3D: input.view3D,
    terrainExaggeration: input.terrainExaggeration,
    theme: input.theme,
    stormTracksEnabled: input.overlays.stormTracks,
    cells: input.stormTracksBundle?.cells ?? [],
    selectedCellId: input.selectedStormCellId,
    lightningEnabled: input.overlays.lightning,
    flashes:
      input.overlays.lightning && lightningMod
        ? lightningMod.getCachedGlmFlashes(input.lightningBucket)
        : [],
    activeTimeIso: af?.isoTime ?? '',
  });
}

function createIsobarWorker(
  map: maplibregl.Map,
  isobarReqIdRef: { current: number },
  isobarBundleRef: { current: IsobarGeoJsonBundle | null },
  isobarWorkerRef: { current: Worker | null },
  getLatest: () => RadarMapProps,
): Worker | null {
  if (typeof Worker === 'undefined') return null;
  try {
    const isoWorker = new Worker(new URL('../providers/isobarWorker.ts', import.meta.url), {
      type: 'module',
    });
    isoWorker.addEventListener('message', (ev: MessageEvent<IsobarWorkerResponse>) => {
      const msg = ev.data;
      if (msg.requestId !== isobarReqIdRef.current) return;
      isobarBundleRef.current = msg.bundle;
      applyIsobarBundleToMap(map, msg.bundle, getLatest().isobarsEnabled);
    });
    isoWorker.addEventListener('error', () => {
      isoWorker.terminate();
      if (isobarWorkerRef.current === isoWorker) {
        isobarWorkerRef.current = null;
      }
    });
    return isoWorker;
  } catch {
    return null;
  }
}

function setupAttributionCollapse(container: HTMLElement): () => void {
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
    const el = container.querySelector<HTMLElement>('.maplibregl-ctrl-attrib');
    if (el) {
      el.removeAttribute('open');
      el.classList.remove('maplibregl-compact-show');
      attribKeyEl = el;
      el.addEventListener('keydown', onAttribKeyDown);
    }
  });
  return () => {
    cancelAnimationFrame(attribRaf);
    if (attribKeyEl) {
      attribKeyEl.removeEventListener('keydown', onAttribKeyDown);
      attribKeyEl = null;
    }
  };
}

function registerDualPaneSyncHandlers(
  map: maplibregl.Map,
  syncBus: DualPaneSyncBus,
  mirrorCrosshairRef: { current: HTMLDivElement | null },
): () => void {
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
  return () => {
    syncBus.syncFromSecondary = null;
    syncBus.setPrimaryMirrorCoord = null;
  };
}

function forwardPrimaryMoveToSplitBus(map: maplibregl.Map, bus: DualPaneSyncBus): void {
  if (!bus.syncFromPrimary || bus.lock === 'secondary') return;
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

function needsAtmosphereGrid(cur: WindRefreshInput): boolean {
  const hasForecastFrames = cur.frames.some((f) => f.kind !== 'observed');
  const srvActive =
    cur.proMode &&
    cur.selectedStation?.stationType === 'WSR-88D' &&
    (cur.selectedMoment === 'SRV' || (cur.splitView && cur.secondaryMoment === 'SRV'));
  const needSteering = cur.isPlaying || hasForecastFrames || cur.measureMode || srvActive;
  return cur.windEnabled || cur.isobarsEnabled || needSteering;
}

function updateMeasureSteeringFromLatest(latest: RadarMapProps, hourFloat: number): void {
  if (!latest.measureMode || latest.measurePoints.length < 1) return;
  const p0 = latest.measurePoints[0];
  const p1 = latest.measurePoints[1] ?? latest.measurePreview;
  if (!p0 || !p1) return;
  const steering = sampleSteeringVectorAt((p0.lat + p1.lat) * 0.5, (p0.lon + p1.lon) * 0.5, {
    hourFloat,
  });
  latest.onMeasureSteeringChange?.(steering);
}

function ensureLazyCustomLayer<T extends maplibregl.CustomLayerInterface>(params: {
  map: maplibregl.Map;
  layerRef: { current: T | null };
  pendingSet: Set<string>;
  key: string;
  load: () => Promise<T>;
  getBeforeId: () => string | undefined;
  isStyleReady: () => boolean;
  isAlive: () => boolean;
  onAttached: () => void;
}): boolean {
  if (params.layerRef.current) {
    if (params.isStyleReady() && !params.map.getLayer(params.layerRef.current.id)) {
      params.map.addLayer(params.layerRef.current, params.getBeforeId());
    }
    return true;
  }
  if (params.pendingSet.has(params.key)) return false;
  params.pendingSet.add(params.key);
  void params
    .load()
    .then((layer) => {
      params.pendingSet.delete(params.key);
      if (!params.isAlive()) return;
      if (!params.layerRef.current) params.layerRef.current = layer;
      if (params.isStyleReady() && !params.map.getLayer(layer.id)) {
        params.map.addLayer(layer, params.getBeforeId());
      }
      params.onAttached();
    })
    .catch(() => {
      params.pendingSet.delete(params.key);
    });
  return false;
}

function createWindRefreshController(deps: {
  map: maplibregl.Map;
  windLayerRef: { current: WindParticleLayer | null };
  ensureWindLayer: () => void;
  gpuSatLayerRef: { current: GpuSatelliteLayer | null };
  windGridRef: { current: WindGrid | null };
  windAbortRef: { current: AbortController | null };
  isobarWorkerRef: { current: Worker | null };
  isobarReqIdRef: { current: number };
  isobarBundleRef: { current: IsobarGeoJsonBundle | null };
  isobarSigRef: { current: string };
  getLatest: () => RadarMapProps;
}) {
  const dispatchIsobars = (grid: WindGrid | null, hourFloat: number, enabled: boolean) => {
    if (!enabled || !grid) {
      applyIsobarBundleToMap(deps.map, null, false);
      return;
    }
    const sig = `${grid.fetchedAtMs}|${grid.west},${grid.south},${grid.east},${grid.north}|${hourFloat.toFixed(2)}`;
    if (sig === deps.isobarSigRef.current && deps.isobarBundleRef.current) {
      applyIsobarBundleToMap(deps.map, deps.isobarBundleRef.current, true);
      return;
    }
    deps.isobarSigRef.current = sig;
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
    if (deps.isobarWorkerRef.current) {
      const reqId = ++deps.isobarReqIdRef.current;
      deps.isobarWorkerRef.current.postMessage({
        requestId: reqId,
        input,
      } satisfies IsobarWorkerRequest);
    } else {
      const reqId = ++deps.isobarReqIdRef.current;
      void import('../providers/isobars')
        .then(({ generateIsobarsFromGrid }) => {
          if (reqId !== deps.isobarReqIdRef.current) return;
          const bundle = generateIsobarsFromGrid(input);
          deps.isobarBundleRef.current = bundle;
          applyIsobarBundleToMap(deps.map, bundle, deps.getLatest().isobarsEnabled);
        })
        .catch(() => {});
    }
  };

  return (cur: WindRefreshInput) => {
    const windLayer = deps.windLayerRef.current;
    const activeFrame = cur.frames[cur.activeFrameIndex];
    const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);

    if (!needsAtmosphereGrid(cur)) {
      deps.windAbortRef.current?.abort();
      deps.windAbortRef.current = null;
      windLayer?.setConfig({
        enabled: false,
        view3D: cur.view3D,
        terrainExaggeration: cur.terrainExaggeration,
        theme: cur.theme,
        grid: deps.windGridRef.current,
        hourFloat: forecastHour,
      });
      dispatchIsobars(null, forecastHour, false);
      return;
    }

    if (cur.windEnabled && !windLayer) {
      deps.ensureWindLayer();
    } else if (!cur.windEnabled) {
      windLayer?.setConfig({
        enabled: false,
        view3D: cur.view3D,
        terrainExaggeration: cur.terrainExaggeration,
        theme: cur.theme,
        grid: deps.windGridRef.current,
        hourFloat: forecastHour,
      });
    }

    const b = deps.map.getBounds();
    const vp = {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth(),
    };
    const requiredAlt = cur.windEnabled
      ? cur.windAltitude
      : (deps.windGridRef.current?.altitude ?? cur.windAltitude);

    if (windGridCoversViewport(deps.windGridRef.current, vp, requiredAlt)) {
      deps.gpuSatLayerRef.current?.setWindGrid(deps.windGridRef.current, forecastHour);
      if (cur.windEnabled) {
        deps.windLayerRef.current?.setConfig({
          enabled: true,
          view3D: cur.view3D,
          terrainExaggeration: cur.terrainExaggeration,
          theme: cur.theme,
          grid: deps.windGridRef.current,
          hourFloat: forecastHour,
        });
      }
      dispatchIsobars(deps.windGridRef.current, forecastHour, cur.isobarsEnabled);
      return;
    }

    deps.windAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.windAbortRef.current = ctrl;

    fetchWindGrid(vp, requiredAlt, ctrl.signal)
      .then((grid) => {
        if (ctrl.signal.aborted) return;
        deps.windGridRef.current = grid;
        setSharedWindGrid(grid);
        const latest = deps.getLatest();
        const af = latest.frames[latest.activeFrameIndex];
        const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
        deps.gpuSatLayerRef.current?.setWindGrid(grid, hr);
        deps.windLayerRef.current?.setConfig({
          enabled: latest.windEnabled,
          view3D: latest.view3D,
          terrainExaggeration: latest.terrainExaggeration,
          theme: latest.theme,
          grid,
          hourFloat: hr,
        });
        dispatchIsobars(grid, hr, latest.isobarsEnabled);
        updateMeasureSteeringFromLatest(latest, hr);
        deps.map.triggerRepaint();
      })
      .catch(() => {
        // Ignore abort or transient network error
      });
  };
}

function createMarineRefreshController(deps: {
  map: maplibregl.Map;
  waveLayerRef: { current: WaveHeightLayer | null };
  ensureWaveLayer: () => void;
  marineModRef: { current: typeof MarineModule | null };
  marineGridRef: { current: MarineGrid | null };
  marineAbortRef: { current: AbortController | null };
  buoysRef: { current: BuoyObservation[] };
  buoysByIdRef: { current: Map<string, BuoyObservation> };
  buoysAbortRef: { current: AbortController | null };
  getLatest: () => RadarMapProps;
}) {
  const applySwell = (
    mod: typeof MarineModule | null,
    grid: MarineGrid | null,
    hourFloat: number,
    visible: boolean,
  ) => {
    const fc =
      visible && grid?.hasWaterData && mod ? mod.buildSwellArrowsGeoJson(grid, hourFloat) : null;
    applySwellArrowsToMap(deps.map, fc, visible);
  };

  const applyBuoys = (
    mod: typeof MarineModule | null,
    buoys: BuoyObservation[],
    units: UnitPreferences,
    visible: boolean,
  ) => {
    const fc = visible && buoys.length > 0 && mod ? mod.buildBuoysGeoJson(buoys, units) : null;
    applyBuoysToMap(deps.map, fc, visible);
  };

  const ensureBuoysLoaded = (mod: typeof MarineModule, units: UnitPreferences) => {
    if (deps.buoysRef.current.length > 0) {
      applyBuoys(mod, deps.buoysRef.current, units, true);
    }
    if (deps.buoysAbortRef.current) return;

    const buoyCtrl = new AbortController();
    deps.buoysAbortRef.current = buoyCtrl;
    mod
      .fetchLiveBuoys(buoyCtrl.signal)
      .then((buoys) => {
        if (deps.buoysAbortRef.current === buoyCtrl) deps.buoysAbortRef.current = null;
        if (buoyCtrl.signal.aborted) return;
        deps.buoysRef.current = buoys;
        const byId = new Map<string, BuoyObservation>();
        for (const b of buoys) byId.set(b.id, b);
        deps.buoysByIdRef.current = byId;
        const latest = deps.getLatest();
        applyBuoys(mod, buoys, latest.units, latest.wavesEnabled);
      })
      .catch(() => {
        if (deps.buoysAbortRef.current === buoyCtrl) deps.buoysAbortRef.current = null;
      });
  };

  const runWithModule = (mod: typeof MarineModule, cur: MarineRefreshInput) => {
    const activeFrame = cur.frames[cur.activeFrameIndex];
    const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';

    if (!deps.waveLayerRef.current) {
      deps.ensureWaveLayer();
    }
    ensureBuoysLoaded(mod, cur.units);

    const b = deps.map.getBounds();
    const vp = {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth(),
    };

    if (mod.marineGridCoversViewport(deps.marineGridRef.current, vp)) {
      deps.waveLayerRef.current?.setConfig({
        enabled: true,
        theme: mapTheme,
        grid: deps.marineGridRef.current,
        hourFloat: forecastHour,
      });
      applySwell(mod, deps.marineGridRef.current, forecastHour, true);
      return;
    }

    if (deps.marineGridRef.current?.hasWaterData) {
      deps.waveLayerRef.current?.setConfig({
        enabled: true,
        theme: mapTheme,
        grid: deps.marineGridRef.current,
        hourFloat: forecastHour,
      });
      applySwell(mod, deps.marineGridRef.current, forecastHour, true);
    }

    deps.marineAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.marineAbortRef.current = ctrl;

    mod
      .fetchMarineGrid(vp, ctrl.signal)
      .then((grid) => {
        if (ctrl.signal.aborted) return;
        deps.marineGridRef.current = grid;
        const latest = deps.getLatest();
        const af = latest.frames[latest.activeFrameIndex];
        const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
        const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
        deps.waveLayerRef.current?.setConfig({
          enabled: latest.wavesEnabled,
          theme: latestTheme,
          grid,
          hourFloat: hr,
        });
        applySwell(mod, grid, hr, latest.wavesEnabled);
        deps.map.triggerRepaint();
      })
      .catch(() => {
        // Ignore abort or transient network error
      });
  };

  return (cur: MarineRefreshInput) => {
    const activeFrame = cur.frames[cur.activeFrameIndex];
    const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';

    if (!cur.wavesEnabled) {
      deps.marineAbortRef.current?.abort();
      deps.marineAbortRef.current = null;
      deps.buoysAbortRef.current?.abort();
      deps.buoysAbortRef.current = null;
      deps.waveLayerRef.current?.setConfig({
        enabled: false,
        theme: mapTheme,
        grid: deps.marineGridRef.current,
        hourFloat: forecastHour,
      });
      applySwellArrowsToMap(deps.map, null, false);
      applyBuoysToMap(deps.map, null, false);
      return;
    }

    if (deps.marineModRef.current) {
      runWithModule(deps.marineModRef.current, cur);
      return;
    }

    void import('../providers/marine').then((mod) => {
      deps.marineModRef.current = mod;
      const latest = deps.getLatest();
      if (latest.wavesEnabled) runWithModule(mod, latest);
    });
  };
}

interface TempControllerDeps {
  map: maplibregl.Map;
  tempLayerRef: { current: TemperatureLayer | null };
  ensureTempLayer: () => void;
  tempModRef: { current: typeof TemperatureModule | null };
  tempGridRef: { current: TemperatureGrid | null };
  tempAbortRef: { current: AbortController | null };
  getLatest: () => RadarMapProps;
}

function buildTempLabelSyncSig(
  anchors: readonly { lat: number; lon: number }[],
  grid: TemperatureGrid,
  hourFloat: number,
  field: TempOverlayField,
  tempUnit: UnitPreferences['temp'],
): string {
  const first = anchors[0];
  const last = anchors[anchors.length - 1];
  const edge = first && last ? `${first.lat.toFixed(1)},${last.lon.toFixed(1)}` : 'grid';
  return `${grid.fetchedAtMs}|${hourFloat.toFixed(2)}|${field}|${tempUnit}|${anchors.length}|${edge}`;
}

function syncTempLabelsForCurrentState(
  deps: Pick<TempControllerDeps, 'map' | 'tempModRef' | 'tempGridRef' | 'getLatest'>,
  allowGridFallback: boolean,
  lastSigRef: { current: string },
): boolean {
  const latest = deps.getLatest();
  const mod = deps.tempModRef.current;
  const grid = deps.tempGridRef.current;
  if (!latest.tempEnabled || !mod || !grid?.hasData) return false;
  const anchors = collectRenderedCityAnchors(deps.map);
  if (anchors.length === 0 && !allowGridFallback) return false;
  const af = latest.frames[latest.activeFrameIndex];
  const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
  const field: TempOverlayField = latest.tempField ?? 'temp';
  const sig = buildTempLabelSyncSig(anchors, grid, hr, field, latest.units.temp);
  if (sig === lastSigRef.current) return anchors.length > 0;
  lastSigRef.current = sig;
  const fc = mod.buildTempLabelsGeoJson(grid, hr, latest.units, field, anchors);
  applyTempLabelsToMap(deps.map, fc, true);
  return anchors.length > 0;
}

function createTempRefreshController(deps: TempControllerDeps) {
  let inflightVpKey: string | null = null;
  let reanchorTimer: number | null = null;
  let fallbackTimer: number | null = null;
  const lastSigRef = { current: '' };

  const clearTimers = () => {
    if (reanchorTimer !== null) {
      window.clearTimeout(reanchorTimer);
      reanchorTimer = null;
    }
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const scheduleTileReanchor = (delayMs: number) => {
    if (reanchorTimer !== null) window.clearTimeout(reanchorTimer);
    reanchorTimer = window.setTimeout(() => {
      reanchorTimer = null;
      const found = syncTempLabelsForCurrentState(deps, false, lastSigRef);
      if (found && fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    }, delayMs);
  };

  deps.map.on('sourcedata', (ev) => {
    if (ev.sourceId !== 'openmaptiles') return;
    if (!deps.getLatest().tempEnabled || !deps.tempGridRef.current?.hasData) return;
    scheduleTileReanchor(320);
  });

  deps.map.on('idle', () => {
    if (!deps.getLatest().tempEnabled || !deps.tempGridRef.current?.hasData) return;
    syncTempLabelsForCurrentState(deps, false, lastSigRef);
  });

  const applyTempVisuals = (
    mod: typeof TemperatureModule | null,
    grid: TemperatureGrid | null,
    enabled: boolean,
    field: TempOverlayField,
    theme: ResolvedTheme,
    hourFloat: number,
    units: UnitPreferences,
  ) => {
    deps.tempLayerRef.current?.setConfig({ enabled, field, theme, grid, hourFloat });
    if (!enabled || !grid?.hasData || !mod) {
      clearTimers();
      lastSigRef.current = '';
      applyTempLabelsToMap(deps.map, null, false);
      return;
    }
    const anchors = collectRenderedCityAnchors(deps.map);
    if (anchors.length > 0) {
      lastSigRef.current = buildTempLabelSyncSig(anchors, grid, hourFloat, field, units.temp);
      const fc = mod.buildTempLabelsGeoJson(grid, hourFloat, units, field, anchors);
      applyTempLabelsToMap(deps.map, fc, true);
      scheduleTileReanchor(600);
      return;
    }
    scheduleTileReanchor(350);
    if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    fallbackTimer = window.setTimeout(() => {
      fallbackTimer = null;
      syncTempLabelsForCurrentState(deps, true, lastSigRef);
    }, 3200);
  };

  const runWithModule = (mod: typeof TemperatureModule, cur: TempRefreshInput) => {
    const activeFrame = cur.frames[cur.activeFrameIndex];
    const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';
    const field: TempOverlayField = cur.tempField ?? 'temp';

    if (!deps.tempLayerRef.current) {
      deps.ensureTempLayer();
    }

    const b = deps.map.getBounds();
    const vp = {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth(),
    };

    if (mod.tempGridCoversViewport(deps.tempGridRef.current, vp)) {
      applyTempVisuals(
        mod,
        deps.tempGridRef.current,
        true,
        field,
        mapTheme,
        forecastHour,
        cur.units,
      );
      return;
    }

    if (deps.tempGridRef.current?.hasData) {
      applyTempVisuals(
        mod,
        deps.tempGridRef.current,
        true,
        field,
        mapTheme,
        forecastHour,
        cur.units,
      );
    }

    const vpKey = `${vp.west.toFixed(2)},${vp.south.toFixed(2)},${vp.east.toFixed(2)},${vp.north.toFixed(2)}`;
    if (
      deps.tempAbortRef.current &&
      !deps.tempAbortRef.current.signal.aborted &&
      inflightVpKey === vpKey
    ) {
      return;
    }

    deps.tempAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.tempAbortRef.current = ctrl;
    inflightVpKey = vpKey;

    mod
      .fetchTemperatureGrid(vp, ctrl.signal)
      .then((grid) => {
        if (ctrl.signal.aborted) return;
        deps.tempGridRef.current = grid;
        const latest = deps.getLatest();
        const af = latest.frames[latest.activeFrameIndex];
        const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
        const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
        applyTempVisuals(
          mod,
          grid,
          latest.tempEnabled,
          latest.tempField ?? 'temp',
          latestTheme,
          hr,
          latest.units,
        );
        deps.map.triggerRepaint();
      })
      .catch(() => {
        // Ignore abort or transient network error
      })
      .finally(() => {
        if (deps.tempAbortRef.current === ctrl) {
          inflightVpKey = null;
        }
      });
  };

  return (cur: TempRefreshInput) => {
    const activeFrame = cur.frames[cur.activeFrameIndex];
    const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';
    const field: TempOverlayField = cur.tempField ?? 'temp';

    if (!cur.tempEnabled) {
      deps.tempAbortRef.current?.abort();
      deps.tempAbortRef.current = null;
      inflightVpKey = null;
      clearTimers();
      applyTempVisuals(
        deps.tempModRef.current,
        deps.tempGridRef.current,
        false,
        field,
        mapTheme,
        forecastHour,
        cur.units,
      );
      return;
    }

    if (deps.tempModRef.current) {
      runWithModule(deps.tempModRef.current, cur);
      return;
    }

    void import('../providers/temperature').then((mod) => {
      deps.tempModRef.current = mod;
      const latest = deps.getLatest();
      if (latest.tempEnabled) runWithModule(mod, latest);
    });
  };
}

function createFrontsRefreshController(deps: {
  map: maplibregl.Map;
  frontsBundleRef: { current: WeatherFrontsBundle | null };
  frontsAbortRef: { current: AbortController | null };
  getLatest: () => RadarMapProps;
}) {
  return (cur: {
    frontsEnabled?: boolean;
    isobarsEnabled: boolean;
    theme: ResolvedTheme;
    basemap: BasemapStyle;
  }) => {
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';
    const enabled = Boolean(cur.frontsEnabled);
    if (!enabled) {
      deps.frontsAbortRef.current?.abort();
      deps.frontsAbortRef.current = null;
      if (deps.frontsBundleRef.current) {
        void import('./frontSprites').then(({ applyFrontsToMap }) =>
          applyFrontsToMap(deps.map, null, false, false, mapTheme),
        );
      }
      return;
    }

    if (deps.frontsBundleRef.current) {
      const cached = deps.frontsBundleRef.current;
      void import('./frontSprites').then(({ applyFrontsToMap }) => {
        const latest = deps.getLatest();
        const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
        applyFrontsToMap(
          deps.map,
          cached,
          Boolean(latest.frontsEnabled),
          !latest.isobarsEnabled,
          latestTheme,
        );
      });
      return;
    }

    deps.frontsAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.frontsAbortRef.current = ctrl;

    void Promise.all([import('../providers/frontsAndMetars'), import('./frontSprites')])
      .then(async ([{ fetchWpcFrontsBundle }, { applyFrontsToMap }]) => {
        const bundle = await fetchWpcFrontsBundle(ctrl.signal);
        if (ctrl.signal.aborted || !bundle) return;
        deps.frontsBundleRef.current = bundle;
        const latest = deps.getLatest();
        const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
        applyFrontsToMap(
          deps.map,
          bundle,
          Boolean(latest.frontsEnabled),
          !latest.isobarsEnabled,
          latestTheme,
        );
      })
      .catch(() => {});
  };
}

function createMetarsRefreshController(deps: {
  map: maplibregl.Map;
  metarsRef: { current: MetarObservation[] };
  metarsByIdRef: { current: Map<string, MetarObservation> };
  metarsAbortRef: { current: AbortController | null };
  getLatest: () => RadarMapProps;
}) {
  return (cur: {
    metarsEnabled?: boolean;
    units: UnitPreferences;
    theme: ResolvedTheme;
    basemap: BasemapStyle;
  }) => {
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';
    if (!cur.metarsEnabled) {
      deps.metarsAbortRef.current?.abort();
      deps.metarsAbortRef.current = null;
      if (deps.metarsRef.current.length > 0) {
        void import('./frontSprites').then(({ applyMetarsToMap }) =>
          applyMetarsToMap(deps.map, null, false, mapTheme),
        );
      }
      return;
    }

    const b = deps.map.getBounds();
    const vp = {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth(),
    };
    const zoom = deps.map.getZoom();

    deps.metarsAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.metarsAbortRef.current = ctrl;

    void Promise.all([import('../providers/frontsAndMetars'), import('./frontSprites')])
      .then(async ([{ buildMetarsGeoJson, fetchViewportMetars }, { applyMetarsToMap }]) => {
        if (deps.metarsRef.current.length > 0) {
          applyMetarsToMap(
            deps.map,
            buildMetarsGeoJson(deps.metarsRef.current, cur.units),
            true,
            mapTheme,
          );
        }
        const obs = await fetchViewportMetars(vp, zoom, ctrl.signal);
        if (ctrl.signal.aborted) return;
        deps.metarsRef.current = obs;
        const byId = new Map<string, MetarObservation>();
        for (const m of obs) byId.set(m.id, m);
        deps.metarsByIdRef.current = byId;
        const latest = deps.getLatest();
        const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
        applyMetarsToMap(
          deps.map,
          buildMetarsGeoJson(obs, latest.units),
          Boolean(latest.metarsEnabled),
          latestTheme,
        );
      })
      .catch(() => {});
  };
}

function createSnotelRefreshController(deps: {
  map: maplibregl.Map;
  snotelRef: { current: SnotelObservation[] };
  snotelByIdRef: { current: Map<string, SnotelObservation> };
  snotelModRef: { current: typeof SnotelModule | null };
  snotelAbortRef: { current: AbortController | null };
  getLatest: () => RadarMapProps;
}) {
  return (cur: {
    snotelEnabled?: boolean;
    units: UnitPreferences;
    theme: ResolvedTheme;
    basemap: BasemapStyle;
  }) => {
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';
    if (!cur.snotelEnabled) {
      deps.snotelAbortRef.current?.abort();
      deps.snotelAbortRef.current = null;
      if (deps.snotelRef.current.length > 0) {
        void import('./snotelOverlays').then(({ applySnotelToMap }) =>
          applySnotelToMap(deps.map, null, false, mapTheme),
        );
      }
      return;
    }

    const b = deps.map.getBounds();
    const vp = {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth(),
    };
    const zoom = deps.map.getZoom();

    deps.snotelAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.snotelAbortRef.current = ctrl;

    void Promise.all([import('../providers/snotel'), import('./snotelOverlays')])
      .then(async ([snotelMod, { applySnotelToMap }]) => {
        deps.snotelModRef.current = snotelMod;
        if (deps.snotelRef.current.length > 0) {
          applySnotelToMap(
            deps.map,
            snotelMod.buildSnotelGeoJson(deps.snotelRef.current, cur.units),
            true,
            mapTheme,
          );
        }
        const obs = await snotelMod.fetchViewportSnotel(vp, zoom, ctrl.signal);
        if (ctrl.signal.aborted) return;
        deps.snotelRef.current = obs;
        const byId = new Map<string, SnotelObservation>();
        for (const item of obs) byId.set(item.triplet, item);
        deps.snotelByIdRef.current = byId;
        const latest = deps.getLatest();
        const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
        applySnotelToMap(
          deps.map,
          snotelMod.buildSnotelGeoJson(obs, latest.units),
          Boolean(latest.snotelEnabled),
          latestTheme,
        );
      })
      .catch(() => {});
  };
}

interface AirQualityControllerDeps {
  map: maplibregl.Map;
  aqLayerRef: { current: AirQualityLayer | null };
  ensureAqLayer: () => void;
  aqGridRef: { current: AirQualityGrid | null };
  smokeGeoRef: { current: GeoJSON.FeatureCollection | null };
  airNowGeoRef: { current: GeoJSON.FeatureCollection | null };
  aqAbortRef: { current: AbortController | null };
  getLatest: () => RadarMapProps;
}

function applyAqOverlayVisuals(
  deps: Pick<
    AirQualityControllerDeps,
    'map' | 'aqLayerRef' | 'aqGridRef' | 'smokeGeoRef' | 'airNowGeoRef'
  >,
  mode: AirQualityMode,
  theme: ResolvedTheme,
  hourFloat: number,
): void {
  const grid = deps.aqGridRef.current;
  const smoke = deps.smokeGeoRef.current;
  const airNow = deps.airNowGeoRef.current;
  deps.aqLayerRef.current?.setConfig({ mode, theme, grid, hourFloat });
  if (mode === 'off') {
    if (!grid && !smoke && !airNow) return;
    void import('./airQualityOverlays').then(
      ({ applyAirNowMonitorsToMap, applyAirQualityLabelsToMap, applySmokePlumesToMap }) => {
        applyAirQualityLabelsToMap(deps.map, null, false, theme);
        applySmokePlumesToMap(deps.map, null, false, theme);
        applyAirNowMonitorsToMap(deps.map, null, false, theme);
      },
    );
    return;
  }
  void Promise.all([import('../providers/airQuality'), import('./airQualityOverlays')])
    .then(
      ([
        { buildAirQualityLabelsGeoJson },
        { applyAirNowMonitorsToMap, applyAirQualityLabelsToMap, applySmokePlumesToMap },
      ]) => {
        const labels = grid ? buildAirQualityLabelsGeoJson(grid, mode, hourFloat) : null;
        applyAirQualityLabelsToMap(deps.map, labels, Boolean(grid?.hasData), theme);
        applySmokePlumesToMap(deps.map, smoke, mode === 'aqi' && Boolean(smoke), theme);
        applyAirNowMonitorsToMap(deps.map, airNow, mode === 'aqi' && Boolean(airNow), theme);
      },
    )
    .catch(() => {});
}

async function fetchAqForViewport(
  deps: AirQualityControllerDeps,
  vp: { west: number; south: number; east: number; north: number },
  mode: Exclude<AirQualityMode, 'off'>,
  signal: AbortSignal,
): Promise<void> {
  const {
    airQualityGridCoversViewport,
    buildAirNowMonitorsGeoJson,
    fetchAirNowMonitors,
    fetchAirQualityGrid,
    fetchNoaaSmokePlumes,
  } = await import('../providers/airQuality');
  const needsGrid = !airQualityGridCoversViewport(deps.aqGridRef.current, vp);
  const needsSmoke = mode === 'aqi' && !deps.smokeGeoRef.current;
  const needsAirNow = mode === 'aqi' && !deps.airNowGeoRef.current;
  if (!needsGrid && !needsSmoke && !needsAirNow) return;

  const [nextGrid, nextSmoke, nextMonitors] = await Promise.all([
    needsGrid ? fetchAirQualityGrid(vp, signal) : Promise.resolve(deps.aqGridRef.current),
    needsSmoke ? fetchNoaaSmokePlumes(signal) : Promise.resolve(deps.smokeGeoRef.current),
    needsAirNow ? fetchAirNowMonitors(signal) : Promise.resolve(null),
  ]);
  if (signal.aborted) return;
  if (nextGrid) deps.aqGridRef.current = nextGrid;
  if (nextSmoke) deps.smokeGeoRef.current = nextSmoke;
  if (nextMonitors && nextMonitors.length > 0) {
    deps.airNowGeoRef.current = buildAirNowMonitorsGeoJson(nextMonitors);
  }

  const latest = deps.getLatest();
  const latestMode: AirQualityMode = latest.airQualityMode ?? 'off';
  const latestAf = latest.frames[latest.activeFrameIndex];
  const hr = Math.max(0, (latestAf?.forecastMinutes ?? 0) / 60);
  const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
  applyAqOverlayVisuals(deps, latestMode, latestTheme, hr);
  deps.map.triggerRepaint();
}

function createAirQualityRefreshController(deps: AirQualityControllerDeps) {
  return (cur: AirQualityRefreshInput) => {
    const mode: AirQualityMode = cur.airQualityMode ?? 'off';
    const af = cur.frames[cur.activeFrameIndex];
    const hourFloat = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';

    if (mode === 'off') {
      deps.aqAbortRef.current?.abort();
      deps.aqAbortRef.current = null;
      applyAqOverlayVisuals(deps, 'off', mapTheme, hourFloat);
      return;
    }

    if (!deps.aqLayerRef.current) deps.ensureAqLayer();
    if (deps.aqGridRef.current?.hasData || deps.airNowGeoRef.current || deps.smokeGeoRef.current) {
      applyAqOverlayVisuals(deps, mode, mapTheme, hourFloat);
    }

    const b = deps.map.getBounds();
    const vp = { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
    deps.aqAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.aqAbortRef.current = ctrl;
    void fetchAqForViewport(deps, vp, mode, ctrl.signal).catch(() => {});
  };
}

function scheduleMoveEndRefreshes(
  schedule: (ref: { current: number | null }, fn: () => void, delayMs: number) => void,
  entries: Array<{
    enabled: boolean;
    timerRef: { current: number | null };
    run: () => void;
    delayMs: number;
  }>,
): void {
  for (const item of entries) {
    if (item.enabled) schedule(item.timerRef, item.run, item.delayMs);
  }
}

interface PrecipAccumControllerDeps {
  map: maplibregl.Map;
  accumLayerRef: { current: PrecipAccumLayer | null };
  ensureAccumLayer: () => void;
  accumGridRef: { current: PrecipAccumGrid | null };
  winterForecastGridRef: { current: WinterForecastGrid | null };
  winterForecastModRef: { current: typeof WinterForecastModule | null };
  ndfdGeoRef: { current: GeoJSON.FeatureCollection | null };
  accumAbortRef: { current: AbortController | null };
  getLatest: () => RadarMapProps;
}

function hideWinterForecastIfLoaded(
  deps: Pick<PrecipAccumControllerDeps, 'map' | 'winterForecastModRef'>,
  theme: ResolvedTheme,
): void {
  if (!deps.winterForecastModRef.current) return;
  void import('./winterForecastOverlays').then(({ applyWinterForecastOverlaysToMap }) =>
    applyWinterForecastOverlaysToMap(deps.map, 'off', 'total', null, null, theme),
  );
}

function applyAccumOverlayVisuals(
  deps: Pick<PrecipAccumControllerDeps, 'map' | 'accumLayerRef' | 'winterForecastModRef'>,
  grid: PrecipAccumGrid | null,
  mode: PrecipAccumMode,
  theme: ResolvedTheme,
  units: UnitPreferences,
): void {
  deps.accumLayerRef.current?.setConfig({ mode, step: 'total', theme, grid });
  hideWinterForecastIfLoaded(deps, theme);
  if (mode === 'off') {
    if (!grid && !deps.accumLayerRef.current) return;
    void import('./precipAccumOverlays').then(({ applyPrecipAccumOverlaysToMap }) =>
      applyPrecipAccumOverlaysToMap(deps.map, 'off', null, theme),
    );
    return;
  }
  void Promise.all([import('../providers/precipAccum'), import('./precipAccumOverlays')])
    .then(([{ buildPrecipAccumLabelsGeoJson }, { applyPrecipAccumOverlaysToMap }]) => {
      const labels = grid ? buildPrecipAccumLabelsGeoJson(grid, mode, units) : null;
      applyPrecipAccumOverlaysToMap(deps.map, mode, labels, theme);
    })
    .catch(() => {});
}

function applyForecastOverlayVisuals(
  deps: Pick<
    PrecipAccumControllerDeps,
    'map' | 'accumLayerRef' | 'winterForecastGridRef' | 'winterForecastModRef' | 'ndfdGeoRef'
  >,
  mode: ForecastAccumMode,
  step: ForecastAccumStep,
  theme: ResolvedTheme,
  units: UnitPreferences,
): void {
  const wfMod = deps.winterForecastModRef.current;
  const wfGrid = deps.winterForecastGridRef.current;
  const sliceGrid = wfMod && wfGrid ? wfMod.extractForecastSliceAsAccumGrid(wfGrid, step) : null;
  deps.accumLayerRef.current?.setConfig({ mode, step, theme, grid: sliceGrid });

  void import('./precipAccumOverlays').then(({ applyPrecipAccumOverlaysToMap }) =>
    applyPrecipAccumOverlaysToMap(deps.map, mode, null, theme),
  );
  void import('./winterForecastOverlays').then(({ applyWinterForecastOverlaysToMap }) => {
    const labels =
      wfMod && wfGrid ? wfMod.buildWinterForecastLabelsGeoJson(wfGrid, mode, step, units) : null;
    applyWinterForecastOverlaysToMap(deps.map, mode, step, deps.ndfdGeoRef.current, labels, theme);
  });
}

async function fetchWinterForecastForViewport(
  deps: PrecipAccumControllerDeps,
  vp: { west: number; south: number; east: number; north: number },
  mode: ForecastAccumMode,
  step: ForecastAccumStep,
  signal: AbortSignal,
): Promise<void> {
  const wfMod = await import('../providers/winterForecast');
  deps.winterForecastModRef.current = wfMod;
  if (signal.aborted) return;

  const gridPromise = wfMod.winterForecastGridCoversViewport(deps.winterForecastGridRef.current, vp)
    ? Promise.resolve(deps.winterForecastGridRef.current)
    : wfMod.fetchWinterForecastGrid(vp, signal).catch(() => deps.winterForecastGridRef.current);

  const ndfdPromise =
    mode === 'snowFcst' || mode === 'iceFcst'
      ? wfMod
          .fetchNdfdPolygons(mode === 'snowFcst' ? 'snow' : 'ice', vp, step, signal)
          .then((b) => b.geoJson)
          .catch(() => null)
      : Promise.resolve(null);

  const [nextGrid, ndfdGeo] = await Promise.all([gridPromise, ndfdPromise]);
  if (signal.aborted) return;
  deps.winterForecastGridRef.current = nextGrid;
  deps.ndfdGeoRef.current = ndfdGeo;

  const latest = deps.getLatest();
  const latestMode: PrecipAccumMode = latest.precipAccumMode ?? 'off';
  if (!isForecastAccumMode(latestMode)) return;
  const latestStep: ForecastAccumStep = latest.forecastAccumStep ?? 'total';
  const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
  applyForecastOverlayVisuals(deps, latestMode, latestStep, latestTheme, latest.units);
  deps.map.triggerRepaint();
}

async function fetchAccumForViewport(
  deps: PrecipAccumControllerDeps,
  vp: { west: number; south: number; east: number; north: number },
  signal: AbortSignal,
): Promise<void> {
  const { fetchPrecipAccumGrid, precipAccumGridCoversViewport } =
    await import('../providers/precipAccum');
  if (precipAccumGridCoversViewport(deps.accumGridRef.current, vp)) return;
  const nextGrid = await fetchPrecipAccumGrid(vp, signal);
  if (signal.aborted) return;
  deps.accumGridRef.current = nextGrid;
  const latest = deps.getLatest();
  const latestMode: PrecipAccumMode = latest.precipAccumMode ?? 'off';
  if (isForecastAccumMode(latestMode)) return;
  const latestTheme: ResolvedTheme = latest.basemap === 'vector' ? latest.theme : 'dark';
  applyAccumOverlayVisuals(deps, nextGrid, latestMode, latestTheme, latest.units);
  deps.map.triggerRepaint();
}

function createPrecipAccumRefreshController(deps: PrecipAccumControllerDeps) {
  return (cur: PrecipAccumRefreshInput) => {
    const mode: PrecipAccumMode = cur.precipAccumMode ?? 'off';
    const step: ForecastAccumStep = cur.forecastAccumStep ?? 'total';
    const mapTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';

    if (mode === 'off') {
      deps.accumAbortRef.current?.abort();
      deps.accumAbortRef.current = null;
      deps.ndfdGeoRef.current = null;
      applyAccumOverlayVisuals(deps, deps.accumGridRef.current, 'off', mapTheme, cur.units);
      return;
    }

    if (!deps.accumLayerRef.current) deps.ensureAccumLayer();
    const b = deps.map.getBounds();
    const vp = { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
    deps.accumAbortRef.current?.abort();
    const ctrl = new AbortController();
    deps.accumAbortRef.current = ctrl;

    if (isForecastAccumMode(mode)) {
      applyForecastOverlayVisuals(deps, mode, step, mapTheme, cur.units);
      void fetchWinterForecastForViewport(deps, vp, mode, step, ctrl.signal).catch(() => {});
      return;
    }

    deps.ndfdGeoRef.current = null;
    applyAccumOverlayVisuals(deps, deps.accumGridRef.current, mode, mapTheme, cur.units);
    void fetchAccumForViewport(deps, vp, ctrl.signal).catch(() => {});
  };
}

function getCompassDisplayState(isRotated: boolean, isPitched: boolean) {
  if (isRotated) {
    return {
      label: 'Reset map orientation to true north',
      text: 'North',
    };
  }
  if (isPitched) {
    return {
      label: 'Flatten 3D camera pitch',
      text: 'Flat 2D',
    };
  }
  return {
    label: 'Tilt camera into 3D perspective',
    text: 'Tilt 3D',
  };
}

interface MapHudOverlaysProps {
  splitView: boolean;
  selectedStationName: string | null;
  selectedMoment: RadarMapProps['selectedMoment'];
  selectedElevationDeg: number;
  alertHoverTip: AlertHoverTip | null;
  show3DHint: boolean;
  view3D: boolean;
  onDismiss3DHint: () => void;
  mirrorCrosshairRef: { current: HTMLDivElement | null };
  clipOpen?: boolean;
  clipRecording?: boolean;
  onToggleClipOpen?: () => void;
  tripOpen?: boolean;
  onToggleTripOpen?: () => void;
  measureMode: boolean;
  onToggleMeasureMode?: () => void;
  showCompass: boolean;
  isRotated: boolean;
  isPitched: boolean;
  compassNeedleRef: { current: SVGGElement | null };
  onResetOrientation: () => void;
  atMinZoom: boolean;
  atMaxZoom: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
}

function MapUtilityButtons(props: {
  clipOpen?: boolean;
  clipRecording?: boolean;
  onToggleClipOpen?: () => void;
  tripOpen?: boolean;
  onToggleTripOpen?: () => void;
  measureMode: boolean;
  onToggleMeasureMode?: () => void;
}) {
  if (!props.onToggleClipOpen && !props.onToggleTripOpen && !props.onToggleMeasureMode) {
    return null;
  }
  return (
    <div className="canvas-utility-row">
      {props.onToggleClipOpen && (
        <button
          type="button"
          className={`map-util-btn glass-pill ${props.clipOpen ? 'is-on' : ''} ${props.clipRecording ? 'is-recording' : ''}`}
          onClick={props.onToggleClipOpen}
          aria-pressed={Boolean(props.clipOpen)}
          aria-label={
            props.clipOpen ? 'Close Storm Clip exporter' : 'Record 3D Storm Clip or save snapshot'
          }
          title="Record 3D Storm Clip or save HD PNG"
        >
          <Video size={15} aria-hidden="true" />
          <span className="map-util-lbl">Clip</span>
        </button>
      )}
      {props.onToggleTripOpen && (
        <button
          type="button"
          className={`map-util-btn glass-pill ${props.tripOpen ? 'is-on' : ''}`}
          onClick={props.onToggleTripOpen}
          aria-pressed={Boolean(props.tripOpen)}
          aria-label={
            props.tripOpen
              ? 'Close Trip Corridor weather planner'
              : 'Plan time-shifted Trip Corridor weather'
          }
          title="Time-shifted Trip / Commute Corridor Weather"
        >
          <Route size={15} aria-hidden="true" />
          <span className="map-util-lbl">Trip</span>
        </button>
      )}
      {props.onToggleMeasureMode && (
        <button
          type="button"
          className={`map-util-btn glass-pill ${props.measureMode ? 'is-on' : ''}`}
          onClick={props.onToggleMeasureMode}
          aria-pressed={props.measureMode}
          aria-label={
            props.measureMode
              ? 'Exit distance and storm ETA ruler'
              : 'Measure distance and storm ETA (M)'
          }
          title="Measure distance & storm ETA (M)"
        >
          <Ruler size={15} aria-hidden="true" />
          <span className="map-util-lbl">Measure</span>
        </button>
      )}
    </div>
  );
}

function MapHudOverlays(props: MapHudOverlaysProps) {
  const { label: compassLabel, text: compassText } = getCompassDisplayState(
    props.isRotated,
    props.isPitched,
  );
  const isCoarsePointer =
    typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

  return (
    <>
      {props.splitView && props.selectedStationName && (
        <div className="split-primary-badge glass-pill" aria-hidden="true">
          Pane 1 · {props.selectedMoment === 'RHO' ? 'CC' : props.selectedMoment}{' '}
          {props.selectedElevationDeg.toFixed(1)}°
        </div>
      )}
      {props.alertHoverTip && (
        <div
          className="alert-hover-tip glass-pill"
          style={{ left: `${props.alertHoverTip.x}px`, top: `${props.alertHoverTip.y}px` }}
          aria-hidden="true"
        >
          <span className="alert-hover-dot" style={{ background: props.alertHoverTip.color }} />
          <span className="alert-hover-event">{props.alertHoverTip.event}</span>
          <span className="alert-hover-sev">{props.alertHoverTip.severity}</span>
        </div>
      )}
      {props.show3DHint && props.view3D && (
        <div className="gesture-3d-toast glass-pill" role="status">
          <span>
            {isCoarsePointer
              ? 'Two-finger drag up/down to tilt 3D · Twist to rotate'
              : 'Right-drag or Ctrl+drag to tilt & rotate in 3D'}
          </span>
          <button
            type="button"
            className="icon-mini-btn gesture-3d-close"
            onClick={props.onDismiss3DHint}
            aria-label="Dismiss 3D gesture tip"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
      <div ref={props.mirrorCrosshairRef} className="mirror-crosshair" aria-hidden="true">
        <svg viewBox="0 0 28 28" width="28" height="28">
          <circle cx="14" cy="14" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path
            d="M14 2V8M14 20V26M2 14H8M20 14H26"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      </div>
      <div className="canvas-utility-stack">
        <MapUtilityButtons
          clipOpen={props.clipOpen}
          clipRecording={props.clipRecording}
          onToggleClipOpen={props.onToggleClipOpen}
          tripOpen={props.tripOpen}
          onToggleTripOpen={props.onToggleTripOpen}
          measureMode={props.measureMode}
          onToggleMeasureMode={props.onToggleMeasureMode}
        />
        <div className="canvas-nav-row">
          <button
            type="button"
            className={`compass-reset-btn glass-pill ${props.showCompass ? 'is-visible' : ''}`}
            onClick={props.onResetOrientation}
            aria-label={compassLabel}
            aria-hidden={!props.showCompass}
            tabIndex={props.showCompass ? 0 : -1}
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
              <g ref={props.compassNeedleRef} className="compass-needle">
                <path d="M16 5.5 L19.4 16 L16 14.3 L12.6 16 Z" fill="#f43f5e" />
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
          <MapZoomControls
            onZoomIn={props.onZoomIn}
            onZoomOut={props.onZoomOut}
            atMinZoom={props.atMinZoom}
            atMaxZoom={props.atMaxZoom}
          />
        </div>
      </div>
    </>
  );
}

function clearTimerRef(timerRef: { current: number | null }): void {
  if (timerRef.current !== null) {
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }
}

function createInitialMapInstance(
  container: HTMLElement,
  init: WebGLRadarMapProps,
): maplibregl.Map | null {
  try {
    return new maplibregl.Map({
      container,
      style: {
        version: 8,
        sources: {},
        layers: [
          {
            id: 'background',
            type: 'background',
            paint: { 'background-color': init.theme === 'dark' ? '#060d1a' : '#f4f7fb' },
          },
        ],
      },
      center: init.initialCenter,
      zoom: init.initialZoom,
      bearing: init.initialBearing ?? 0,
      pitch: init.view3D ? (init.initialPitch ?? 0) : 0,
      minZoom: 1.6,
      maxZoom: 15,
      maxPitch: init.view3D ? 75 : 0,
      pitchWithRotate: true,
      attributionControl: false,
    });
  } catch (err) {
    init.onWebGLFailed(
      err instanceof Error ? err.message : 'WebGL2 map context failed to initialize.',
    );
    return null;
  }
}

function scheduleFirstTime3DHint(
  hintTimerRef: { current: number | null },
  setShow3DHint: (show: boolean) => void,
): number {
  try {
    if (localStorage.getItem('baric:3d-hint-seen')) return 0;
    localStorage.setItem('baric:3d-hint-seen', '1');
    const rafId = requestAnimationFrame(() => setShow3DHint(true));
    clearTimerRef(hintTimerRef);
    hintTimerRef.current = window.setTimeout(() => {
      setShow3DHint(false);
      hintTimerRef.current = null;
    }, 6500);
    return rafId;
  } catch {
    return 0;
  }
}

function ensureSingleSiteCustomLayers(params: {
  map: maplibregl.Map;
  wantWsr: boolean;
  volumetric3D: boolean;
  polarLayerRef: { current: PolarRadarLayer | null };
  volumetricLayerRef: { current: VolumetricRadarLayer | null };
  pendingSet: Set<string>;
  getAnchor: () => string | undefined;
  isStyleReady: () => boolean;
  isAlive: () => boolean;
  onPolarAttached: (layer: PolarRadarLayer | null) => void;
  onVolumetricAttached: (layer: VolumetricRadarLayer | null) => void;
}): void {
  if (!params.wantWsr) return;
  const { map, pendingSet, isStyleReady, isAlive } = params;
  ensureLazyCustomLayer({
    map,
    layerRef: params.polarLayerRef,
    pendingSet,
    key: 'polar',
    load: () => import('../nexrad/PolarRadarLayer').then((m) => new m.PolarRadarLayer()),
    getBeforeId: params.getAnchor,
    isStyleReady,
    isAlive,
    onAttached: () => params.onPolarAttached(params.polarLayerRef.current),
  });
  if (!params.volumetric3D) return;
  ensureLazyCustomLayer({
    map,
    layerRef: params.volumetricLayerRef,
    pendingSet,
    key: 'volumetric',
    load: () => import('../nexrad/VolumetricRadarLayer').then((m) => new m.VolumetricRadarLayer()),
    getBeforeId: () => (map.getLayer(ISOBARS_LINE) ? ISOBARS_LINE : undefined),
    isStyleReady,
    isAlive,
    onAttached: () => params.onVolumetricAttached(params.volumetricLayerRef.current),
  });
}

function syncView3DCameraAndHint(params: {
  map: maplibregl.Map;
  view3D: boolean;
  toggled: boolean;
  styleReady: boolean;
  theme: ResolvedTheme;
  basemap: BasemapStyle;
  terrainExaggeration: number;
  buildings3D: boolean;
  anchorLayerId: string | undefined;
  pitchLockTimerRef: { current: number | null };
  hintTimerRef: { current: number | null };
  setShow3DHint: (show: boolean) => void;
  isStill3D: () => boolean;
}): number {
  const { map, view3D, toggled, styleReady } = params;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const dur = reduced ? 0 : 520;

  if (styleReady) {
    apply3DWorldState(map, {
      enabled: view3D,
      theme: params.theme,
      basemap: params.basemap,
      exaggeration: params.terrainExaggeration,
      buildings3D: params.buildings3D,
      anchorLayerId: params.anchorLayerId,
    });
  }

  if (view3D) {
    map.setMaxPitch(75);
    map.touchPitch.enable();
    if (toggled && map.getPitch() < 10) {
      map.easeTo({ pitch: 52, duration: dur, essential: true });
    }
    return toggled ? scheduleFirstTime3DHint(params.hintTimerRef, params.setShow3DHint) : 0;
  }

  map.touchPitch.disable();
  if (toggled && map.getPitch() > 0.5) {
    map.easeTo({ pitch: 0, duration: reduced ? 0 : 420, essential: true });
    params.pitchLockTimerRef.current = window.setTimeout(
      () => {
        params.pitchLockTimerRef.current = null;
        if (!params.isStill3D()) {
          map.setMaxPitch(0);
        }
      },
      reduced ? 0 : 450,
    );
  } else {
    map.setMaxPitch(0);
  }
  return 0;
}

function WebGLRadarMap(props: WebGLRadarMapProps) {
  const {
    theme,
    basemap,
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
    liveFrameIndex,
    isPlaying,
    speed,
    loopPrimed,
    canadaLoopPrimed,
    futureEnabled,
    windEnabled,
    windAltitude,
    isobarsEnabled,
    frontsEnabled = false,
    metarsEnabled = false,
    snotelEnabled = false,
    airQualityMode = 'off',
    precipAccumMode = 'off',
    forecastAccumStep = 'total',
    tropicalEnabled = false,
    tropicalBundle = null,
    wavesEnabled,
    tempEnabled,
    tempField = 'temp',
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
    onMeasureSteeringChange,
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
    cameraCommand,
    zoomCommand,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mirrorCrosshairRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const zoomStepperRef = useRef<MapZoomStepper | null>(null);
  const compassNeedleRef = useRef<SVGGElement | null>(null);
  const [isRotated, setIsRotated] = useState(false);
  const [isPitched, setIsPitched] = useState(false);
  const [zoomBounds, setZoomBounds] = useState<{ atMin: boolean; atMax: boolean }>(() => ({
    atMin: props.initialZoom <= 1.65,
    atMax: props.initialZoom >= 14.95,
  }));
  const [alertHoverTip, setAlertHoverTip] = useState<AlertHoverTip | null>(null);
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
  const waveLayerRef = useRef<WaveHeightLayer | null>(null);
  const marineModRef = useRef<typeof MarineModule | null>(null);
  const marineGridRef = useRef<MarineGrid | null>(null);
  const marineAbortRef = useRef<AbortController | null>(null);
  const tempLayerRef = useRef<TemperatureLayer | null>(null);
  const tempModRef = useRef<typeof TemperatureModule | null>(null);
  const tempGridRef = useRef<TemperatureGrid | null>(null);
  const tempAbortRef = useRef<AbortController | null>(null);
  const echoTopsModRef = useRef<typeof EchoTopsModule | null>(null);
  const lightningModRef = useRef<typeof LightningModule | null>(null);
  const [glmProtocolReady, setGlmProtocolReady] = useState(false);
  const glmProtocolReadyRef = useRef(false);
  const buoysRef = useRef<BuoyObservation[]>([]);
  const buoysByIdRef = useRef<Map<string, BuoyObservation>>(new Map());
  const buoysAbortRef = useRef<AbortController | null>(null);
  const frontsBundleRef = useRef<WeatherFrontsBundle | null>(null);
  const frontsAbortRef = useRef<AbortController | null>(null);
  const metarsRef = useRef<MetarObservation[]>([]);
  const metarsByIdRef = useRef<Map<string, MetarObservation>>(new Map());
  const metarsAbortRef = useRef<AbortController | null>(null);
  const snotelRef = useRef<SnotelObservation[]>([]);
  const snotelByIdRef = useRef<Map<string, SnotelObservation>>(new Map());
  const snotelModRef = useRef<typeof SnotelModule | null>(null);
  const snotelAbortRef = useRef<AbortController | null>(null);
  const aqLayerRef = useRef<AirQualityLayer | null>(null);
  const aqGridRef = useRef<AirQualityGrid | null>(null);
  const smokeGeoRef = useRef<GeoJSON.FeatureCollection | null>(null);
  const airNowGeoRef = useRef<GeoJSON.FeatureCollection | null>(null);
  const aqAbortRef = useRef<AbortController | null>(null);
  const accumLayerRef = useRef<PrecipAccumLayer | null>(null);
  const accumGridRef = useRef<PrecipAccumGrid | null>(null);
  const winterForecastGridRef = useRef<WinterForecastGrid | null>(null);
  const winterForecastModRef = useRef<typeof WinterForecastModule | null>(null);
  const ndfdGeoRef = useRef<GeoJSON.FeatureCollection | null>(null);
  const accumAbortRef = useRef<AbortController | null>(null);
  const isobarWorkerRef = useRef<Worker | null>(null);
  const isobarReqIdRef = useRef(0);
  const isobarBundleRef = useRef<IsobarGeoJsonBundle | null>(null);
  const isobarSigRef = useRef<string>('');
  const gpuTakingOverRef = useRef<boolean>(false);
  const zoomInteractingRef = useRef<boolean>(false);
  const lastOpacityRef = useRef<Map<string, number>>(new Map());
  const readySetRef = useRef<Set<number>>(new Set());
  const loopRangeRef = useRef<LoopRange>({ start: 0, end: 0, count: 0 });
  const playheadRef = useRef<number>(activeFrameIndex);
  const lastEmittedFrameRef = useRef<number>(activeFrameIndex);
  const l2PlayheadRef = useRef<number>(level2ActiveIndex);
  const l2LastEmittedRef = useRef<number>(level2ActiveIndex);
  const l2RangeRef = useRef<LoopRange>({ start: 0, end: 0, count: 0 });
  const frameUrlsRef = useRef<string[]>([]);
  const caUrlsRef = useRef<string[]>([]);
  const hiresUrlRef = useRef<string>('');
  const hiresLoadedRef = useRef<boolean>(false);
  const readySigRef = useRef<string>('');
  const qualitySigRef = useRef<RadarQualityState | ''>('');
  const lastMoveTsRef = useRef<number>(0);

  const reportReadinessRef = useRef<() => void>(() => {});
  const evaluateQualityRef = useRef<() => void>(() => {});
  const syncGpuVisibilityRef = useRef<() => void>(() => {});
  const refreshWindRef = useRef<(input: WindRefreshInput) => void>(() => {});
  const refreshMarineRef = useRef<(input: MarineRefreshInput) => void>(() => {});
  const refreshTempRef = useRef<(input: TempRefreshInput) => void>(() => {});
  const refreshFrontsRef = useRef<
    (input: {
      frontsEnabled?: boolean;
      isobarsEnabled: boolean;
      theme: ResolvedTheme;
      basemap: BasemapStyle;
    }) => void
  >(() => {});
  const refreshMetarsRef = useRef<
    (input: {
      metarsEnabled?: boolean;
      units: UnitPreferences;
      theme: ResolvedTheme;
      basemap: BasemapStyle;
    }) => void
  >(() => {});
  const refreshSnotelRef = useRef<
    (input: {
      snotelEnabled?: boolean;
      units: UnitPreferences;
      theme: ResolvedTheme;
      basemap: BasemapStyle;
    }) => void
  >(() => {});
  const refreshAqRef = useRef<(input: AirQualityRefreshInput) => void>(() => {});
  const refreshAccumRef = useRef<(input: PrecipAccumRefreshInput) => void>(() => {});
  const syncStormColumnsRef = useRef<(input: StormColumnsSyncInput) => void>(() => {});
  const lazyLayerPendingRef = useRef<Set<string>>(new Set());
  const currentStyleKey = `${theme}:${basemap}`;
  const [loadedStyleKey, setLoadedStyleKey] = useState<string | null>(null);
  const styleReady = loadedStyleKey === currentStyleKey;
  const [polarLayerState, setPolarLayerState] = useState<PolarRadarLayer | null>(null);
  const [volumetricLayerState, setVolumetricLayerState] = useState<VolumetricRadarLayer | null>(
    null,
  );

  // Keep latest callbacks/data accessible in map event handlers without rebinding
  const latestRef = useRef(props);
  useLayoutEffect(() => {
    latestRef.current = props;
  });

  // 1. Initialize MapLibre once
  useEffect(() => {
    registerBaricTileProtocol();
    registerBaricUsgsProtocol();
    const container = containerRef.current;
    if (!container) return undefined;

    const init = latestRef.current;
    const map = createInitialMapInstance(container, init);
    if (!map) return undefined;

    if (!init.view3D) {
      map.touchPitch.disable();
    }

    let zoomControllerDisposed = false;
    let cleanupTrackpadZoom: (() => void) | null = null;
    void import('./mapZoomController').then((mod) => {
      if (zoomControllerDisposed) return;
      cleanupTrackpadZoom = mod.attachTrackpadZoomEnhancer(map);
      zoomStepperRef.current = mod.createMapZoomStepper(map);
    });

    const syncZoomBounds = () => {
      const z = map.getZoom();
      const atMin = z <= map.getMinZoom() + 0.05;
      const atMax = z >= map.getMaxZoom() - 0.05;
      setZoomBounds((prev) =>
        prev.atMin === atMin && prev.atMax === atMax ? prev : { atMin, atMax },
      );
    };
    syncZoomBounds();

    map.addControl(
      new maplibregl.AttributionControl({
        compact: true,
        customAttribution:
          'NOAA NEXRAD · GOES GLM · EUMETSAT MTG-LI · NOAA ERR (UW SSEC) · ECCC · DWD · KNMI · FMI · RainViewer · JMA · MET Norway · SMHI · IEM · NWS · Open-Meteo (CC BY 4.0) · OpenFreeMap · Mapterhorn (3D Terrain) · EOX Sentinel-2 · USGS National Map · NASA GIBS VIIRS',
      }),
      'bottom-right',
    );
    const cleanupAttribution = setupAttributionCollapse(container);

    // Only core 2D composite radar initializes eagerly; Satellite, Lightning, 3D, Wind, Waves, Temp & Level II load on demand
    gpuLayerRef.current = new GpuRadarLayer();
    mapRef.current = map;
    if (init.mapCaptureRef) {
      init.mapCaptureRef.current = {
        getMap: () => mapRef.current,
        isWebGLActive: () => Boolean(mapRef.current),
      };
    }

    const resizeObserver = new ResizeObserver(() => {
      map.resize();
    });
    resizeObserver.observe(container);

    const cleanupSyncBus = registerDualPaneSyncHandlers(
      map,
      init.dualPaneSyncBus,
      mirrorCrosshairRef,
    );

    isobarWorkerRef.current = createIsobarWorker(
      map,
      isobarReqIdRef,
      isobarBundleRef,
      isobarWorkerRef,
      () => latestRef.current,
    );

    const reportReadiness = () => {
      const cur = latestRef.current;
      const gpu = gpuLayerRef.current;
      const { ready, readySet, range } = computeCompositeReadiness(map, gpu, cur);
      readySetRef.current = readySet;
      loopRangeRef.current = range;

      const sig = ready.join(',');
      if (sig !== readySigRef.current) {
        readySigRef.current = sig;
        cur.onFrameReadinessChange(ready);
      }
    };
    reportReadinessRef.current = reportReadiness;

    const syncGpuVisibility = () => {
      const gpu = gpuLayerRef.current;
      if (!gpu || !styleReadyRef.current) return;
      syncGpuAndReliefVisibility(
        map,
        {
          gpu,
          gpuSat: gpuSatLayerRef.current,
          stormRelief: stormReliefLayerRef.current,
        },
        latestRef.current,
        { hiresLoadedRef, lastOpacityRef },
        playheadRef,
        gpuTakingOverRef,
      );
    };
    syncGpuVisibilityRef.current = syncGpuVisibility;

    let gpuSyncRaf = 0;
    const scheduleGpuSync = () => {
      if (gpuSyncRaf) return;
      gpuSyncRaf = requestAnimationFrame(() => {
        gpuSyncRaf = 0;
        if (!zoomInteractingRef.current) {
          reportReadiness();
        }
        syncGpuVisibility();
      });
    };

    const isMapAlive = () => mapRef.current === map;
    const getAboveGroundBeforeId = () => (map.getLayer(ISOBARS_LINE) ? ISOBARS_LINE : undefined);
    const getWaterBeforeId = () =>
      map.getLayer('baric-coastline') ? 'baric-coastline' : anchorLayerRef.current;

    const ensureWindLayer = () => {
      ensureLazyCustomLayer({
        map,
        layerRef: windLayerRef,
        pendingSet: lazyLayerPendingRef.current,
        key: 'wind',
        load: () => import('./WindParticleLayer').then((m) => new m.WindParticleLayer()),
        getBeforeId: getAboveGroundBeforeId,
        isStyleReady: () => styleReadyRef.current,
        isAlive: isMapAlive,
        onAttached: () => refreshWindRef.current(latestRef.current),
      });
    };

    const ensureWaveLayer = () => {
      ensureLazyCustomLayer({
        map,
        layerRef: waveLayerRef,
        pendingSet: lazyLayerPendingRef.current,
        key: 'wave',
        load: () => import('./WaveHeightLayer').then((m) => new m.WaveHeightLayer()),
        getBeforeId: getWaterBeforeId,
        isStyleReady: () => styleReadyRef.current,
        isAlive: isMapAlive,
        onAttached: () => refreshMarineRef.current(latestRef.current),
      });
    };

    const ensureTempLayer = () => {
      ensureLazyCustomLayer({
        map,
        layerRef: tempLayerRef,
        pendingSet: lazyLayerPendingRef.current,
        key: 'temp',
        load: () => import('./TemperatureLayer').then((m) => new m.TemperatureLayer()),
        getBeforeId: () => (map.getLayer('baric-wave-gpu') ? 'baric-wave-gpu' : getWaterBeforeId()),
        isStyleReady: () => styleReadyRef.current,
        isAlive: isMapAlive,
        onAttached: () => refreshTempRef.current(latestRef.current),
      });
    };

    const ensureAqLayer = () => {
      ensureLazyCustomLayer({
        map,
        layerRef: aqLayerRef,
        pendingSet: lazyLayerPendingRef.current,
        key: 'aq',
        load: () => import('./AirQualityLayer').then((m) => new m.AirQualityLayer()),
        getBeforeId: () => (map.getLayer('baric-wave-gpu') ? 'baric-wave-gpu' : getWaterBeforeId()),
        isStyleReady: () => styleReadyRef.current,
        isAlive: isMapAlive,
        onAttached: () => refreshAqRef.current(latestRef.current),
      });
    };

    const ensureAccumLayer = () => {
      ensureLazyCustomLayer({
        map,
        layerRef: accumLayerRef,
        pendingSet: lazyLayerPendingRef.current,
        key: 'accum',
        load: () => import('./PrecipAccumLayer').then((m) => new m.PrecipAccumLayer()),
        getBeforeId: () => (map.getLayer('baric-wave-gpu') ? 'baric-wave-gpu' : getWaterBeforeId()),
        isStyleReady: () => styleReadyRef.current,
        isAlive: isMapAlive,
        onAttached: () => refreshAccumRef.current(latestRef.current),
      });
    };

    const refreshWind = createWindRefreshController({
      map,
      windLayerRef,
      ensureWindLayer,
      gpuSatLayerRef,
      windGridRef,
      windAbortRef,
      isobarWorkerRef,
      isobarReqIdRef,
      isobarBundleRef,
      isobarSigRef,
      getLatest: () => latestRef.current,
    });
    refreshWindRef.current = refreshWind;

    const refreshMarine = createMarineRefreshController({
      map,
      waveLayerRef,
      ensureWaveLayer,
      marineModRef,
      marineGridRef,
      marineAbortRef,
      buoysRef,
      buoysByIdRef,
      buoysAbortRef,
      getLatest: () => latestRef.current,
    });
    refreshMarineRef.current = refreshMarine;

    const refreshTemp = createTempRefreshController({
      map,
      tempLayerRef,
      ensureTempLayer,
      tempModRef,
      tempGridRef,
      tempAbortRef,
      getLatest: () => latestRef.current,
    });
    refreshTempRef.current = refreshTemp;

    const refreshFronts = createFrontsRefreshController({
      map,
      frontsBundleRef,
      frontsAbortRef,
      getLatest: () => latestRef.current,
    });
    refreshFrontsRef.current = refreshFronts;

    const refreshMetars = createMetarsRefreshController({
      map,
      metarsRef,
      metarsByIdRef,
      metarsAbortRef,
      getLatest: () => latestRef.current,
    });
    refreshMetarsRef.current = refreshMetars;

    const refreshSnotel = createSnotelRefreshController({
      map,
      snotelRef,
      snotelByIdRef,
      snotelModRef,
      snotelAbortRef,
      getLatest: () => latestRef.current,
    });
    refreshSnotelRef.current = refreshSnotel;

    const refreshAq = createAirQualityRefreshController({
      map,
      aqLayerRef,
      ensureAqLayer,
      aqGridRef,
      smokeGeoRef,
      airNowGeoRef,
      aqAbortRef,
      getLatest: () => latestRef.current,
    });
    refreshAqRef.current = refreshAq;

    const refreshAccum = createPrecipAccumRefreshController({
      map,
      accumLayerRef,
      ensureAccumLayer,
      accumGridRef,
      winterForecastGridRef,
      winterForecastModRef,
      ndfdGeoRef,
      accumAbortRef,
      getLatest: () => latestRef.current,
    });
    refreshAccumRef.current = refreshAccum;

    const syncStormColumns = (input: StormColumnsSyncInput) => {
      syncStormColumnsLayer(stormColumnsLayerRef.current, input, lightningModRef.current);
    };
    syncStormColumnsRef.current = syncStormColumns;

    const evaluateQuality = () => {
      if (!styleReadyRef.current) return;
      const cur = latestRef.current;
      const next = evaluateCompositeQuality(
        map,
        cur,
        { hiresLoadedRef, lastOpacityRef },
        gpuTakingOverRef.current,
      );
      if (next !== null && next !== qualitySigRef.current) {
        qualitySigRef.current = next;
        cur.onQualityChange(next);
      }
    };
    evaluateQualityRef.current = evaluateQuality;

    map.on('click', (e) => {
      handleMapClickInteraction(
        map,
        e,
        latestRef.current,
        buoysByIdRef.current,
        metarsByIdRef.current,
        snotelByIdRef.current,
      );
    });

    map.on('mousemove', (e) => {
      handleMapMouseMoveInteraction(map, e, latestRef.current, {
        buoysById: buoysByIdRef.current,
        snotelById: snotelByIdRef.current,
        windGrid: windGridRef.current,
        marineGrid: marineGridRef.current,
        tempGrid: tempGridRef.current,
        aqGrid: aqGridRef.current,
        accumGrid: accumGridRef.current,
        winterForecastGrid: winterForecastGridRef.current,
        marineMod: marineModRef.current,
        snotelMod: snotelModRef.current,
        tempMod: tempModRef.current,
        echoTopsMod: echoTopsModRef.current,
        winterForecastMod: winterForecastModRef.current,
        lastMoveTsRef,
        setAlertHoverTip,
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

    const unsubField = onTileFieldCached(() => {
      scheduleGpuSync();
      stormReliefLayerRef.current?.triggerRepaint();
    });

    let zoomSettleTimer: number | null = null;
    map.on('zoomstart', (ev) => {
      if (zoomSettleTimer) {
        window.clearTimeout(zoomSettleTimer);
        zoomSettleTimer = null;
      }
      const origType = (ev as { originalEvent?: { type?: string } }).originalEvent?.type;
      if (origType !== 'baric-zoom-control') {
        zoomStepperRef.current?.reset();
      }
      clearTransientHover();
      zoomInteractingRef.current = true;
      gpuLayerRef.current?.setInteracting(true);
      gpuSatLayerRef.current?.setInteracting(true);
      stormReliefLayerRef.current?.setInteracting(true);
      windLayerRef.current?.setInteracting(true);
      if (styleReadyRef.current) {
        applyZoomLayerVisibility(map, latestRef.current, true);
      }
      evaluateQuality();
      syncGpuVisibility();
    });
    map.on('move', () => {
      scheduleGpuSync();
      forwardPrimaryMoveToSplitBus(map, latestRef.current.dualPaneSyncBus);
    });
    map.on('zoomend', () => {
      syncZoomBounds();
      if (zoomSettleTimer) window.clearTimeout(zoomSettleTimer);
      zoomSettleTimer = window.setTimeout(() => {
        zoomSettleTimer = null;
        zoomInteractingRef.current = false;
        gpuLayerRef.current?.setInteracting(false);
        gpuSatLayerRef.current?.setInteracting(false);
        stormReliefLayerRef.current?.setInteracting(false);
        windLayerRef.current?.setInteracting(false);
        if (styleReadyRef.current) {
          applyZoomLayerVisibility(map, latestRef.current, false);
        }
        reportReadiness();
        syncGpuVisibility();
      }, 220);
    });

    map.on('dataloading', (ev) => {
      const srcId = (ev as { sourceId?: string }).sourceId;
      if (srcId === HIRES_ACTIVE || srcId?.startsWith(COMP_PREFIX)) {
        evaluateQuality();
      }
    });
    map.on('sourcedata', (ev) => {
      if (
        ev.sourceId?.startsWith(COMP_PREFIX) &&
        ev.isSourceLoaded &&
        !zoomInteractingRef.current
      ) {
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

    const windTimerRef = { current: null as number | null };
    const marineTimerRef = { current: null as number | null };
    const tempTimerRef = { current: null as number | null };
    const metarsTimerRef = { current: null as number | null };
    const snotelTimerRef = { current: null as number | null };
    const aqTimerRef = { current: null as number | null };
    const accumTimerRef = { current: null as number | null };
    const scheduleDebounced = (
      ref: { current: number | null },
      fn: () => void,
      delayMs: number,
    ) => {
      clearTimerRef(ref);
      ref.current = window.setTimeout(() => {
        ref.current = null;
        fn();
      }, delayMs);
    };
    map.on('moveend', (ev) => {
      syncCompass();
      evaluateQuality();
      scheduleGpuSync();
      const cur = latestRef.current;
      const c = map.getCenter();
      cur.onCameraChange?.({
        center: [c.lng, c.lat],
        zoom: map.getZoom(),
        bearing: map.getBearing(),
        pitch: map.getPitch(),
        userInitiated: Boolean((ev as { originalEvent?: unknown }).originalEvent),
      });
      scheduleMoveEndRefreshes(scheduleDebounced, [
        {
          enabled: needsAtmosphereGrid(cur),
          timerRef: windTimerRef,
          run: () => refreshWind(latestRef.current),
          delayMs: 750,
        },
        {
          enabled: cur.wavesEnabled,
          timerRef: marineTimerRef,
          run: () => refreshMarine(latestRef.current),
          delayMs: 650,
        },
        {
          enabled: cur.tempEnabled,
          timerRef: tempTimerRef,
          run: () => refreshTemp(latestRef.current),
          delayMs: 650,
        },
        {
          enabled: Boolean(cur.metarsEnabled),
          timerRef: metarsTimerRef,
          run: () => refreshMetars(latestRef.current),
          delayMs: 550,
        },
        {
          enabled: Boolean(cur.snotelEnabled),
          timerRef: snotelTimerRef,
          run: () => refreshSnotel(latestRef.current),
          delayMs: 600,
        },
        {
          enabled: Boolean(cur.airQualityMode && cur.airQualityMode !== 'off'),
          timerRef: aqTimerRef,
          run: () => refreshAq(latestRef.current),
          delayMs: 650,
        },
        {
          enabled: Boolean(cur.precipAccumMode && cur.precipAccumMode !== 'off'),
          timerRef: accumTimerRef,
          run: () => refreshAccum(latestRef.current),
          delayMs: 700,
        },
      ]);
    });
    map.on('idle', () => {
      reportReadiness();
      evaluateQuality();
      scheduleGpuSync();
    });

    return () => {
      zoomControllerDisposed = true;
      cleanupTrackpadZoom?.();
      zoomStepperRef.current = null;
      cleanupAttribution();
      cleanupSyncBus();
      canvasEl.removeEventListener('pointerleave', clearTransientHover);
      for (const ref of [
        hintTimerRef,
        basemapLoadTimerRef,
        pitchLockTimerRef,
        windTimerRef,
        marineTimerRef,
        tempTimerRef,
        metarsTimerRef,
        snotelTimerRef,
        aqTimerRef,
        accumTimerRef,
      ]) {
        clearTimerRef(ref);
      }
      unsubField();
      resizeObserver.disconnect();
      if (gpuSyncRaf) cancelAnimationFrame(gpuSyncRaf);
      if (zoomSettleTimer) window.clearTimeout(zoomSettleTimer);
      for (const abortRef of [
        windAbortRef,
        marineAbortRef,
        buoysAbortRef,
        tempAbortRef,
        frontsAbortRef,
        metarsAbortRef,
        snotelAbortRef,
        aqAbortRef,
        accumAbortRef,
      ]) {
        abortRef.current?.abort();
        abortRef.current = null;
      }
      isobarWorkerRef.current?.terminate();
      isobarWorkerRef.current = null;
      styleReadyRef.current = false;
      map.remove();
      mapRef.current = null;
      const capRef = latestRef.current.mapCaptureRef;
      if (capRef) capRef.current = null;
      polarLayerRef.current = null;
      volumetricLayerRef.current = null;
      stormReliefLayerRef.current = null;
      stormColumnsLayerRef.current = null;
      gpuLayerRef.current = null;
      gpuSatLayerRef.current = null;
      tempLayerRef.current = null;
      aqLayerRef.current = null;
      accumLayerRef.current = null;
      waveLayerRef.current = null;
      windLayerRef.current = null;
    };
  }, []);

  // 2. Load & apply vector or hybrid satellite basemap whenever theme or basemap changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return undefined;

    let cancelled = false;
    let activeStyleListener: (() => void) | null = null;
    let idleClearListener: (() => void) | null = null;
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

          const customLayers: OverlayCustomLayers = {
            tempLayer: tempLayerRef.current,
            aqLayer: aqLayerRef.current,
            accumLayer: accumLayerRef.current,
            waveLayer: waveLayerRef.current,
            gpuSatLayer: gpuSatLayerRef.current,
            gpuLayer: gpuLayerRef.current!,
            polarLayer: polarLayerRef.current,
            stormReliefLayer: stormReliefLayerRef.current,
            stormColumnsLayer: stormColumnsLayerRef.current,
            volumetricLayer: volumetricLayerRef.current,
            windLayer: windLayerRef.current,
          };
          const cur = latestRef.current;
          setupOverlayLayers(map, anchor, customLayers, effectiveMapTheme, cur.units);
          apply3DWorldState(map, {
            enabled: cur.view3D,
            theme: cur.theme,
            basemap: cur.basemap,
            exaggeration: cur.terrainExaggeration,
            buildings3D: cur.buildings3D,
            anchorLayerId: anchor,
          });
          if (isobarBundleRef.current && cur.isobarsEnabled) {
            applyIsobarBundleToMap(map, isobarBundleRef.current, true);
          }

          const refs: CompositeRefs = {
            frameUrlsRef,
            caUrlsRef,
            hiresUrlRef,
            hiresLoadedRef,
            lastOpacityRef,
          };
          syncCompositeLayers(map, anchor, cur, refs);
          syncSingleSiteLayers(map, anchor, cur, polarLayerRef.current, volumetricLayerRef.current);
          syncOverlaysAndVectors(map, anchor, {
            ...cur,
            glmProtocolReady: glmProtocolReadyRef.current,
          });
          syncGpuVisibilityRef.current();
          evaluateQualityRef.current();
          refreshWindRef.current(cur);
          refreshMarineRef.current(cur);
          refreshTempRef.current(cur);
          refreshFrontsRef.current(cur);
          refreshMetarsRef.current(cur);
          refreshSnotelRef.current(cur);
          refreshAqRef.current(cur);
          refreshAccumRef.current(cur);
          if (cur.tropicalEnabled && cur.tropicalBundle) {
            const latestTheme: ResolvedTheme = cur.basemap === 'vector' ? cur.theme : 'dark';
            void import('./tropicalOverlays').then(({ applyTropicalCyclonesToMap }) =>
              applyTropicalCyclonesToMap(map, cur.tropicalBundle ?? null, true, latestTheme),
            );
          }
          syncStormColumnsRef.current(cur);
          setLoadedStyleKey(`${theme}:${basemap}`);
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
    if (!map) return undefined;

    clearTimerRef(pitchLockTimerRef);
    const toggled = prevView3DRef.current !== view3D;
    prevView3DRef.current = view3D;

    const showHintRaf = syncView3DCameraAndHint({
      map,
      view3D,
      toggled,
      styleReady: styleReadyRef.current,
      theme,
      basemap,
      terrainExaggeration,
      buildings3D,
      anchorLayerId: anchorLayerRef.current,
      pitchLockTimerRef,
      hintTimerRef,
      setShow3DHint,
      isStill3D: () => latestRef.current.view3D,
    });

    return () => {
      if (showHintRaf) cancelAnimationFrame(showHintRaf);
      clearTimerRef(pitchLockTimerRef);
    };
  }, [view3D, theme, basemap, terrainExaggeration, buildings3D]);

  // 2c. Lazily load 3D Storm Relief, Storm Columns & Echo Tops provider only once 3D mode is enabled
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !view3D || !styleReady) return undefined;
    let cancelled = false;
    let unsubEchoTops: (() => void) | null = null;
    const isAlive = () => mapRef.current === map;
    const getBeforeId = () => (map.getLayer(ISOBARS_LINE) ? ISOBARS_LINE : undefined);
    ensureLazyCustomLayer({
      map,
      layerRef: stormReliefLayerRef,
      pendingSet: lazyLayerPendingRef.current,
      key: 'stormRelief',
      load: () => import('./StormReliefLayer').then((m) => new m.StormReliefLayer()),
      getBeforeId,
      isStyleReady: () => styleReadyRef.current,
      isAlive,
      onAttached: () => syncGpuVisibilityRef.current(),
    });
    ensureLazyCustomLayer({
      map,
      layerRef: stormColumnsLayerRef,
      pendingSet: lazyLayerPendingRef.current,
      key: 'stormColumns',
      load: () => import('./StormColumns3DLayer').then((m) => new m.StormColumns3DLayer()),
      getBeforeId,
      isStyleReady: () => styleReadyRef.current,
      isAlive,
      onAttached: () => syncStormColumnsRef.current(latestRef.current),
    });
    void import('../providers/echoTops').then((mod) => {
      if (cancelled || !isAlive()) return;
      echoTopsModRef.current = mod;
      unsubEchoTops = mod.onEchoTopsCached(() => {
        stormReliefLayerRef.current?.triggerRepaint();
        syncStormColumnsRef.current(latestRef.current);
      });
    });
    return () => {
      cancelled = true;
      unsubEchoTops?.();
    };
  }, [view3D, styleReady]);

  // 2d. Lazily load GPU Satellite layer + satellite tile protocol only once a satellite mode is enabled
  useEffect(() => {
    const map = mapRef.current;
    if (!map || overlays.satellite === 'off' || !styleReady) return;
    const isAlive = () => mapRef.current === map;
    ensureLazyCustomLayer({
      map,
      layerRef: gpuSatLayerRef,
      pendingSet: lazyLayerPendingRef.current,
      key: 'gpuSat',
      load: async () => {
        const [satMod, layerMod] = await Promise.all([
          import('../providers/satellite'),
          import('./GpuSatelliteLayer'),
        ]);
        satMod.registerBaricSatProtocol();
        return new layerMod.GpuSatelliteLayer();
      },
      getBeforeId: () => anchorLayerRef.current,
      isStyleReady: () => styleReadyRef.current,
      isAlive,
      onAttached: () => {
        const cur = latestRef.current;
        gpuSatLayerRef.current?.setPlayhead(playheadRef.current);
        if (windGridRef.current) {
          const af = cur.frames[cur.activeFrameIndex];
          const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
          gpuSatLayerRef.current?.setWindGrid(windGridRef.current, hr);
        }
        syncGpuVisibilityRef.current();
      },
    });
  }, [overlays.satellite, styleReady]);

  // 2e. Lazily register GOES GLM / EUMETSAT MTG-LI lightning protocol only once lightning is enabled
  useEffect(() => {
    if (!overlays.lightning) return undefined;
    let cancelled = false;
    let unsubGlm: (() => void) | null = null;
    void import('../providers/lightning').then((mod) => {
      if (cancelled) return;
      mod.registerBaricGlmProtocol();
      lightningModRef.current = mod;
      if (!glmProtocolReadyRef.current) {
        glmProtocolReadyRef.current = true;
        setGlmProtocolReady(true);
      }
      unsubGlm = mod.onGlmFlashesUpdated(() => {
        syncStormColumnsRef.current(latestRef.current);
      });
      syncStormColumnsRef.current(latestRef.current);
    });
    return () => {
      cancelled = true;
      unsubGlm?.();
    };
  }, [overlays.lightning]);

  // 3. Synchronize composite frames, progressive hi-res layer, Canada companion, palette, opacity
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;
    if (activeFrameIndex !== lastEmittedFrameRef.current) {
      lastEmittedFrameRef.current = activeFrameIndex;
      playheadRef.current = activeFrameIndex;
      gpuLayerRef.current?.setPlayhead(activeFrameIndex);
      gpuSatLayerRef.current?.setPlayhead(activeFrameIndex);
      stormReliefLayerRef.current?.setPlayhead(activeFrameIndex);
    }
    const compositeInput: CompositeSyncInput = {
      compositeMode,
      winterPrecip,
      palette,
      radarOpacity,
      cloudOpacity,
      smoothRadar,
      frames,
      activeFrameIndex,
      liveFrameIndex,
      isPlaying,
      loopPrimed,
      canadaLoopPrimed,
      futureEnabled,
      liquidFlow,
      minDbz,
      stormBloom,
      theme,
      basemap,
      view3D,
      terrainExaggeration,
      stormRelief3D,
      estimatedRelief3D,
      volumetric3D,
      proMode,
      selectedStation,
      selectedMoment,
      level2Volume,
      level2Scans,
      satelliteBucket,
      overlays,
    };
    syncCompositeLayers(
      map,
      anchorLayerRef.current,
      compositeInput,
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
    liveFrameIndex,
    isPlaying,
    loopPrimed,
    canadaLoopPrimed,
    futureEnabled,
    liquidFlow,
    minDbz,
    stormBloom,
    theme,
    basemap,
    view3D,
    terrainExaggeration,
    stormRelief3D,
    estimatedRelief3D,
    volumetric3D,
    proMode,
    selectedStation,
    selectedMoment,
    level2Volume,
    level2Scans,
    satelliteBucket,
    overlays,
  ]);

  // 3b. Synchronize shared Open-Meteo Wind Streamlines, Live Baric Isobars & lazy steering grid
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshWindRef.current({
      frames,
      activeFrameIndex,
      windEnabled,
      windAltitude,
      isobarsEnabled,
      isPlaying,
      measureMode,
      measurePoints,
      measurePreview,
      proMode,
      selectedStation,
      selectedMoment,
      splitView,
      secondaryMoment,
      view3D,
      terrainExaggeration,
      theme,
    });
    if (measureMode && measurePoints.length >= 2) {
      const [p0, p1] = measurePoints;
      const af = frames[activeFrameIndex];
      const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
      const steering = sampleSteeringVectorAt((p0.lat + p1.lat) * 0.5, (p0.lon + p1.lon) * 0.5, {
        hourFloat: hr,
        stormTracks: stormTracksBundle,
      });
      onMeasureSteeringChange?.(steering);
    }
  }, [
    windEnabled,
    windAltitude,
    isobarsEnabled,
    isPlaying,
    measureMode,
    measurePoints,
    measurePreview,
    onMeasureSteeringChange,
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
    syncStormColumnsRef.current({
      view3D,
      terrainExaggeration,
      theme,
      overlays,
      stormTracksBundle,
      selectedStormCellId,
      lightningBucket,
      frames,
      activeFrameIndex,
    });
  }, [
    view3D,
    terrainExaggeration,
    theme,
    overlays,
    stormTracksBundle,
    selectedStormCellId,
    lightningBucket,
    activeFrameIndex,
    frames,
  ]);

  // 3b2. Switch isobar contour & H/L center unit labels live between hPa and inHg
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;
    syncIsobarLabelUnits(map, units);
  }, [units]);

  // 3b3. Synchronize Marine Wave Height GPU layer, directional Swell Arrows & NOAA NDBC Buoys
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshMarineRef.current({
      wavesEnabled,
      theme,
      basemap,
      activeFrameIndex,
      frames,
      units,
    });
  }, [wavesEnabled, theme, basemap, activeFrameIndex, frames, units]);

  // 3b4. Synchronize Surface 2 m Temperature / Dew Point GPU layer & microclimate labels
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshTempRef.current({
      tempEnabled,
      tempField,
      theme,
      basemap,
      activeFrameIndex,
      frames,
      units,
    });
  }, [tempEnabled, tempField, theme, basemap, activeFrameIndex, frames, units]);

  // 3b5. Synchronize NOAA WPC Surface Analysis Weather Fronts & High/Low centers
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshFrontsRef.current({ frontsEnabled, isobarsEnabled, theme, basemap });
  }, [frontsEnabled, isobarsEnabled, theme, basemap]);

  // 3b6. Synchronize Global NOAA AWC Live Surface METAR observations
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshMetarsRef.current({ metarsEnabled, units, theme, basemap });
  }, [metarsEnabled, units, theme, basemap]);

  // 3b6b. Synchronize Official USDA NRCS SNOTEL Mountain Snowpack Telemetry
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshSnotelRef.current({ snotelEnabled, units, theme, basemap });
  }, [snotelEnabled, units, theme, basemap]);

  // 3b7. Synchronize Global Air Quality (US AQI + NOAA NDGD Smoke Plumes) & UV Index layer
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshAqRef.current({
      airQualityMode,
      theme,
      basemap,
      activeFrameIndex,
      frames,
    });
  }, [airQualityMode, theme, basemap, activeFrameIndex, frames]);

  // 3b8. Synchronize Observed Rainfall/Snow Depth & 72h/6h Forecast Snow/Ice/QPF layer
  useEffect(() => {
    if (!styleReadyRef.current) return;
    refreshAccumRef.current({
      precipAccumMode,
      forecastAccumStep,
      units,
      theme,
      basemap,
    });
  }, [precipAccumMode, forecastAccumStep, units, theme, basemap]);

  // 3b9. Synchronize Active Tropical Cyclones & NOAA NHC 5-day Forecast Cones
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;
    if (!tropicalEnabled && !tropicalBundle) return;
    const mapTheme: ResolvedTheme = basemap === 'vector' ? theme : 'dark';
    void import('./tropicalOverlays').then(({ applyTropicalCyclonesToMap }) => {
      if (mapRef.current === map) {
        applyTropicalCyclonesToMap(map, tropicalBundle, tropicalEnabled, mapTheme);
      }
    });
  }, [tropicalEnabled, tropicalBundle, theme, basemap]);

  const singleWsrMode =
    proMode &&
    selectedStation !== null &&
    selectedStation.stationType === 'WSR-88D' &&
    level2Scans.length > 0;

  // 3c. Single Unified 60 FPS Composite Playhead Engine (paused automatically when looping a single-site WSR-88D dome!)
  useEffect(() => {
    if (!isPlaying || singleWsrMode || frames.length <= 1) {
      return undefined;
    }
    const gpu = gpuLayerRef.current;
    const useGpu = liquidFlow && compositeMode !== 'us-ptype' && gpu !== null;

    reportReadinessRef.current();
    syncGpuVisibilityRef.current();

    return startPlaybackRafLoop({
      playheadRef,
      lastEmittedRef: lastEmittedFrameRef,
      getRange: () => loopRangeRef.current,
      canAdvance: () => !zoomInteractingRef.current || (useGpu && gpuTakingOverRef.current),
      getTiming: () => ({
        frameDurationMs: 560 / Math.max(0.25, speed),
        holdDurationMs: 360 / Math.max(0.5, speed),
      }),
      getMaxIndex: () => latestRef.current.frames.length - 1,
      onInitOutOfRange: (startIdx) => {
        if (useGpu) gpu.setPlayhead(startIdx);
        gpuSatLayerRef.current?.setPlayhead(startIdx);
        stormReliefLayerRef.current?.setPlayhead(startIdx);
      },
      onRender: (playhead) => {
        if (useGpu) gpu.setPlayhead(playhead);
        gpuSatLayerRef.current?.setPlayhead(playhead);
        stormReliefLayerRef.current?.setPlayhead(playhead);
      },
      onIndexChange: (idx) => latestRef.current.onPlaybackFrameChange(idx),
    });
  }, [isPlaying, singleWsrMode, speed, frames.length, liquidFlow, compositeMode]);

  // 4. Synchronize single-site WebGL polar radar + FAA TDWR WMS + Range Rings
  useEffect(() => {
    l2RangeRef.current = computeLevel2ReadyRange(level2Scans, level2Volumes);

    if (level2ActiveIndex !== l2LastEmittedRef.current) {
      l2LastEmittedRef.current = level2ActiveIndex;
      l2PlayheadRef.current = level2ActiveIndex;
    }

    const map = mapRef.current;
    if (!map || !styleReady) return;

    ensureSingleSiteCustomLayers({
      map,
      wantWsr: proMode && selectedStation?.stationType === 'WSR-88D',
      volumetric3D,
      polarLayerRef,
      volumetricLayerRef,
      pendingSet: lazyLayerPendingRef.current,
      getAnchor: () => anchorLayerRef.current,
      isStyleReady: () => styleReadyRef.current,
      isAlive: () => mapRef.current === map,
      onPolarAttached: setPolarLayerState,
      onVolumetricAttached: setVolumetricLayerState,
    });

    const playhead = isPlaying && singleWsrMode ? l2PlayheadRef.current : level2ActiveIndex;
    syncSingleSiteLayers(
      map,
      anchorLayerRef.current,
      {
        proMode,
        selectedStation,
        level2Volume,
        level2Scans,
        level2Volumes,
        level2ActiveIndex,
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
        liquidFlow,
        isPlaying,
        overlays,
      },
      polarLayerState ?? polarLayerRef.current,
      volumetricLayerState ?? volumetricLayerRef.current,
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
    overlays,
    styleReady,
    polarLayerState,
    volumetricLayerState,
  ]);

  // 4b. 60 FPS Single-Site NEXRAD Level II Polar & Volumetric 3D Loop Engine
  useEffect(() => {
    if (
      !isPlaying ||
      !singleWsrMode ||
      level2Scans.length <= 1 ||
      !styleReady ||
      !polarLayerState
    ) {
      return undefined;
    }
    const map = mapRef.current;
    if (!map) return undefined;

    return startPlaybackRafLoop({
      playheadRef: l2PlayheadRef,
      lastEmittedRef: l2LastEmittedRef,
      getRange: () => l2RangeRef.current,
      canAdvance: () => true,
      getTiming: () => ({
        frameDurationMs: 620 / Math.max(0.25, speed),
        holdDurationMs: 420 / Math.max(0.5, speed),
      }),
      getMaxIndex: () => latestRef.current.level2Scans.length - 1,
      onInitReady: () => {
        renderPolarLoopAtPlayhead(
          polarLayerRef.current,
          volumetricLayerRef.current,
          latestRef.current,
          l2PlayheadRef.current,
        );
      },
      onRender: (playhead) => {
        const cur = latestRef.current;
        renderPolarLoopAtPlayhead(polarLayerRef.current, volumetricLayerRef.current, cur, playhead);
        cur.dualPaneSyncBus.syncPolarPlayhead?.(playhead);
      },
      onIndexChange: (idx) => latestRef.current.onLevel2FrameChange(idx),
    });
  }, [isPlaying, singleWsrMode, speed, level2Scans.length, styleReady, polarLayerState]);

  // 5. Synchronize GOES satellite, GLM lightning, NEXRAD storm tracks, NWS alerts, SPC outlooks, LSRs, Radar domes, User beacon, Selected pin
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;
    syncOverlaysAndVectors(map, anchorLayerRef.current, {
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
      glmProtocolReady,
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
    });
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
    glmProtocolReady,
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
      const steering = sampleSteeringVectorAt((p0.lat + p1.lat) * 0.5, (p0.lon + p1.lon) * 0.5, {
        hourFloat: hr,
        stormTracks: stormTracksBundle,
      });
      onMeasureSteeringChange?.(steering);
    } else if (!measureMode) {
      onMeasureSteeringChange?.(null);
    }
  }, [
    measureMode,
    measurePoints,
    stormTracksBundle,
    rhiMode,
    rhiBaseline,
    tripPickingSlot,
    onMeasureSteeringChange,
  ]);

  // 6. Camera jump commands (region switch, search result, geolocate)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !cameraCommand) return;
    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 820;
    const padBottom =
      isMobile && cameraCommand.bottomSheetPadding
        ? Math.min(340, Math.round(window.innerHeight * 0.42))
        : 0;
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    map.flyTo({
      center: cameraCommand.center,
      zoom: cameraCommand.zoom,
      padding:
        padBottom > 0
          ? { top: 112, bottom: padBottom, left: 0, right: 0 }
          : { top: 0, bottom: 0, left: 0, right: 0 },
      duration: reduced ? 0 : 950,
      essential: true,
    });
  }, [cameraCommand]);

  const stepMapZoom = (delta: number) => {
    if (zoomStepperRef.current) {
      zoomStepperRef.current.step(delta);
      return;
    }
    const map = mapRef.current;
    if (!map) return;
    const target = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), map.getZoom() + delta));
    map.easeTo(
      { zoom: target, duration: 240, essential: true },
      { originalEvent: { type: 'baric-zoom-control' } },
    );
  };

  // 6b. Incremental keyboard/button zoom commands (+ / −)
  useEffect(() => {
    if (!zoomCommand) return;
    stepMapZoom(zoomCommand.delta);
  }, [zoomCommand]);

  const handleZoomIn = () => stepMapZoom(1);
  const handleZoomOut = () => stepMapZoom(-1);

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

  return (
    <div className="split-pane-primary">
      <div
        ref={containerRef}
        className="baric-map-canvas"
        role="application"
        aria-label="Interactive North America and global weather radar map"
      />
      <MapHudOverlays
        splitView={splitView}
        selectedStationName={selectedStation?.id ?? null}
        selectedMoment={selectedMoment}
        selectedElevationDeg={selectedElevationDeg}
        alertHoverTip={alertHoverTip}
        show3DHint={show3DHint}
        view3D={view3D}
        onDismiss3DHint={() => setShow3DHint(false)}
        mirrorCrosshairRef={mirrorCrosshairRef}
        clipOpen={clipOpen}
        clipRecording={clipRecording}
        onToggleClipOpen={onToggleClipOpen}
        tripOpen={tripOpen}
        onToggleTripOpen={onToggleTripOpen}
        measureMode={measureMode}
        onToggleMeasureMode={onToggleMeasureMode}
        showCompass={isRotated || isPitched || view3D}
        isRotated={isRotated}
        isPitched={isPitched}
        compassNeedleRef={compassNeedleRef}
        onResetOrientation={handleResetOrientation}
        atMinZoom={zoomBounds.atMin}
        atMaxZoom={zoomBounds.atMax}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
      />
    </div>
  );
}
