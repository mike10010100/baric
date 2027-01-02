import type * as maplibregl from 'maplibre-gl';
import { buildBaricTileUrl } from '../providers/tileHarmonizer';
import type {
  BasemapStyle,
  CompositeMode,
  Level2Volume,
  OverlayState,
  PaletteId,
  RadarQualityState,
  RadarStation,
  ResolvedTheme,
  SingleSiteProduct,
  TimelineFrame,
} from '../types/radar';
import type { Level2ScanRef } from '../nexrad/s3Client';
import type { GpuRadarLayer } from './GpuRadarLayer';
import type { GpuSatelliteLayer } from './GpuSatelliteLayer';
import type { StormReliefLayer } from './StormReliefLayer';
import {
  CA_PREFIX,
  COMP_PREFIX,
  computeContiguousLoopRange,
  HIRES_ACTIVE,
  type CompositeRefs,
  type LoopRange,
} from './radarMapConstants';

export interface CompositeSyncInput {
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
  loopPrimed: boolean;
  canadaLoopPrimed: boolean;
  futureEnabled: boolean;
  liquidFlow: boolean;
  minDbz: number;
  stormBloom: boolean;
  theme: ResolvedTheme;
  basemap: BasemapStyle;
  view3D: boolean;
  terrainExaggeration: number;
  stormRelief3D: boolean;
  estimatedRelief3D: boolean;
  volumetric3D: boolean;
  proMode: boolean;
  selectedStation: RadarStation | null;
  selectedMoment: SingleSiteProduct;
  level2Volume: Level2Volume | null;
  level2Scans: Level2ScanRef[];
  satelliteBucket: number;
  overlays: Pick<OverlayState, 'satellite'>;
}

interface CompositeOpacityState {
  singleWsrMode: boolean;
  compositePlaying: boolean;
  singleSiteActive: boolean;
  effectiveOpacity: number;
}

function resolveCompositeOpacityState(
  props: Pick<
    CompositeSyncInput,
    | 'proMode'
    | 'selectedStation'
    | 'level2Scans'
    | 'isPlaying'
    | 'level2Volume'
    | 'volumetric3D'
    | 'selectedMoment'
    | 'radarOpacity'
  >,
): CompositeOpacityState {
  const singleWsrMode =
    props.proMode &&
    props.selectedStation !== null &&
    props.selectedStation.stationType === 'WSR-88D' &&
    props.level2Scans.length > 0;
  const compositePlaying = props.isPlaying && !singleWsrMode;
  const singleSiteActive =
    props.proMode &&
    props.selectedStation !== null &&
    (props.selectedStation.stationType === 'TDWR' || props.level2Volume !== null);
  const muteComposite =
    singleSiteActive &&
    (props.volumetric3D ||
      (props.selectedStation?.stationType === 'WSR-88D' && props.selectedMoment !== 'REF'));
  const effectiveOpacity = muteComposite
    ? 0
    : singleSiteActive
      ? props.radarOpacity * 0.22
      : props.radarOpacity;

  return { singleWsrMode, compositePlaying, singleSiteActive, effectiveOpacity };
}

function setRasterLayerOpacity(
  map: maplibregl.Map,
  lastOpacityMap: Map<string, number>,
  layerId: string,
  opacity: number,
): void {
  if (lastOpacityMap.get(layerId) === opacity) return;
  if (map.getLayer(layerId)) {
    lastOpacityMap.set(layerId, opacity);
    map.setPaintProperty(layerId, 'raster-opacity', opacity);
  }
}

function getCompositeFrameVisibility(
  frame: TimelineFrame,
  index: number,
  activeFrameIndex: number,
  compositePlaying: boolean,
  loopPrimed: boolean,
  futureEnabled: boolean,
  zoomInteracting: boolean,
): 'visible' | 'none' {
  if (zoomInteracting) {
    return index === activeFrameIndex ? 'visible' : 'none';
  }
  const visible =
    frame.kind === 'hrrr'
      ? index === activeFrameIndex || compositePlaying || futureEnabled
      : index === activeFrameIndex || loopPrimed || compositePlaying;
  return visible ? 'visible' : 'none';
}

function getCanadaFrameVisibility(
  index: number,
  activeFrameIndex: number,
  compositePlaying: boolean,
  canadaLoopPrimed: boolean,
  zoomInteracting: boolean,
): 'visible' | 'none' {
  if (zoomInteracting) {
    return index === activeFrameIndex ? 'visible' : 'none';
  }
  return index === activeFrameIndex || canadaLoopPrimed || compositePlaying ? 'visible' : 'none';
}

function recreateCompositeRasterLayer(
  map: maplibregl.Map,
  id: string,
  tileUrl: string,
  visibility: 'visible' | 'none',
  resampling: 'linear' | 'nearest',
  beforeLayer: string | undefined,
  lastOpacityMap: Map<string, number>,
): void {
  if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource(id)) map.removeSource(id);
  lastOpacityMap.delete(id);
  map.addSource(id, {
    type: 'raster',
    tiles: [tileUrl],
    tileSize: 1024,
    maxzoom: 10,
  });
  map.addLayer(
    {
      id,
      type: 'raster',
      source: id,
      layout: { visibility },
      paint: {
        'raster-opacity': 0,
        'raster-opacity-transition': { duration: 0, delay: 0 },
        'raster-fade-duration': 0,
        'raster-resampling': resampling,
      },
    },
    beforeLayer,
  );
  lastOpacityMap.set(id, 0);
}

function syncPrimaryCompositePool(
  map: maplibregl.Map,
  beforeLayer: string | undefined,
  props: CompositeSyncInput,
  refs: CompositeRefs,
  resampling: 'linear' | 'nearest',
  compositePlaying: boolean,
  zoomInteracting: boolean,
): void {
  const {
    frames,
    activeFrameIndex,
    loopPrimed,
    futureEnabled,
    compositeMode,
    palette,
    winterPrecip,
    autoHiRes = true,
  } = props;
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
    const tileUrl = buildBaricTileUrl(
      compositeMode,
      palette,
      frame.isoTime,
      frame.iemOffset,
      256,
      winterPrecip,
      autoHiRes,
    );
    nextUrls.push(tileUrl);

    const initVis = getCompositeFrameVisibility(
      frame,
      i,
      activeFrameIndex,
      compositePlaying,
      loopPrimed,
      futureEnabled,
      false,
    );
    if (prevUrls[i] !== tileUrl || !map.getLayer(id)) {
      recreateCompositeRasterLayer(
        map,
        id,
        tileUrl,
        initVis,
        resampling,
        beforeLayer,
        refs.lastOpacityRef.current,
      );
    }
  }
  refs.frameUrlsRef.current = nextUrls;

  for (let i = 0; i < frames.length; i++) {
    const id = `${COMP_PREFIX}${i}`;
    if (!map.getLayer(id)) continue;
    const nextVis = getCompositeFrameVisibility(
      frames[i],
      i,
      activeFrameIndex,
      compositePlaying,
      loopPrimed,
      futureEnabled,
      zoomInteracting,
    );
    if (map.getLayoutProperty(id, 'visibility') !== nextVis) {
      map.setLayoutProperty(id, 'visibility', nextVis);
    }
    if (map.getPaintProperty(id, 'raster-resampling') !== resampling) {
      map.setPaintProperty(id, 'raster-resampling', resampling);
    }
  }
}

function syncHiresActiveLayer(
  map: maplibregl.Map,
  beforeLayer: string | undefined,
  props: CompositeSyncInput,
  refs: CompositeRefs,
  resampling: 'linear' | 'nearest',
  effectiveOpacity: number,
  compositePlaying: boolean,
): void {
  const {
    frames,
    activeFrameIndex,
    compositeMode,
    palette,
    winterPrecip,
    autoHiRes = true,
  } = props;
  const activeFrame = frames[activeFrameIndex];
  const wantHires = !compositePlaying && activeFrame != null && activeFrame.kind === 'observed';

  if (!wantHires || !activeFrame) {
    if (map.getLayer(HIRES_ACTIVE)) {
      map.setLayoutProperty(HIRES_ACTIVE, 'visibility', 'none');
    }
    return;
  }

  const hiUrl = buildBaricTileUrl(
    compositeMode,
    palette,
    activeFrame.isoTime,
    activeFrame.iemOffset,
    512,
    winterPrecip,
    autoHiRes,
  );
  if (refs.hiresUrlRef.current !== hiUrl || !map.getLayer(HIRES_ACTIVE)) {
    refs.hiresLoadedRef.current = false;
    if (map.getLayer(HIRES_ACTIVE)) map.removeLayer(HIRES_ACTIVE);
    if (map.getSource(HIRES_ACTIVE)) map.removeSource(HIRES_ACTIVE);
    map.addSource(HIRES_ACTIVE, {
      type: 'raster',
      tiles: [hiUrl],
      tileSize: 1024,
      maxzoom: 10,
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
    return;
  }

  map.setLayoutProperty(HIRES_ACTIVE, 'visibility', 'visible');
  setRasterLayerOpacity(map, refs.lastOpacityRef.current, HIRES_ACTIVE, effectiveOpacity);
  map.setPaintProperty(HIRES_ACTIVE, 'raster-resampling', resampling);
  if (refs.hiresLoadedRef.current) {
    setRasterLayerOpacity(map, refs.lastOpacityRef.current, `${COMP_PREFIX}${activeFrameIndex}`, 0);
  }
}

function removeLayerPoolTail(
  map: maplibregl.Map,
  prefix: string,
  fromIndex: number,
  toIndex: number,
): void {
  for (let i = fromIndex; i < toIndex; i++) {
    const id = `${prefix}${i}`;
    if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(id)) map.removeSource(id);
  }
}

function syncCanadaCompanionPool(
  map: maplibregl.Map,
  beforeLayer: string | undefined,
  props: CompositeSyncInput,
  refs: CompositeRefs,
  resampling: 'linear' | 'nearest',
  compositePlaying: boolean,
  zoomInteracting: boolean,
): void {
  const { compositeMode, frames, activeFrameIndex, canadaLoopPrimed, palette, winterPrecip } =
    props;
  const prevCaUrls = refs.caUrlsRef.current;

  if (compositeMode !== 'unified') {
    removeLayerPoolTail(map, CA_PREFIX, 0, prevCaUrls.length);
    refs.caUrlsRef.current = [];
    return;
  }

  removeLayerPoolTail(map, CA_PREFIX, frames.length, prevCaUrls.length);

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
      const initVis = getCanadaFrameVisibility(
        i,
        activeFrameIndex,
        compositePlaying,
        canadaLoopPrimed,
        false,
      );
      recreateCompositeRasterLayer(
        map,
        id,
        caUrl,
        initVis,
        resampling,
        beforeLayer,
        refs.lastOpacityRef.current,
      );
    }
  }
  refs.caUrlsRef.current = nextCaUrls;
  updateCanadaLayerVisibility(
    map,
    frames,
    activeFrameIndex,
    compositePlaying,
    canadaLoopPrimed,
    zoomInteracting,
    resampling,
    refs.lastOpacityRef.current,
  );
}

function updateCanadaLayerVisibility(
  map: maplibregl.Map,
  frames: TimelineFrame[],
  activeFrameIndex: number,
  compositePlaying: boolean,
  canadaLoopPrimed: boolean,
  zoomInteracting: boolean,
  resampling: 'linear' | 'nearest',
  lastOpacityMap: Map<string, number>,
): void {
  for (let i = 0; i < frames.length; i++) {
    const id = `${CA_PREFIX}${i}`;
    if (!map.getLayer(id)) continue;
    if (frames[i].kind === 'hrrr') {
      if (map.getLayoutProperty(id, 'visibility') !== 'none') {
        map.setLayoutProperty(id, 'visibility', 'none');
      }
      setRasterLayerOpacity(map, lastOpacityMap, id, 0);
      continue;
    }
    const nextVis = getCanadaFrameVisibility(
      i,
      activeFrameIndex,
      compositePlaying,
      canadaLoopPrimed,
      zoomInteracting,
    );
    if (map.getLayoutProperty(id, 'visibility') !== nextVis) {
      map.setLayoutProperty(id, 'visibility', nextVis);
    }
    if (map.getPaintProperty(id, 'raster-resampling') !== resampling) {
      map.setPaintProperty(id, 'raster-resampling', resampling);
    }
  }
}

export function syncCompositeLayers(
  map: maplibregl.Map,
  anchor: string | undefined,
  props: CompositeSyncInput,
  refs: CompositeRefs,
  zoomInteracting = false,
): void {
  if (props.frames.length === 0) return;

  const resampling = props.smoothRadar ? 'linear' : 'nearest';
  const beforeLayer = map.getLayer('baric-gpu-composite')
    ? 'baric-gpu-composite'
    : map.getLayer('baric-polar-l2')
      ? 'baric-polar-l2'
      : anchor;
  const { compositePlaying, effectiveOpacity } = resolveCompositeOpacityState(props);

  syncPrimaryCompositePool(
    map,
    beforeLayer,
    props,
    refs,
    resampling,
    compositePlaying,
    zoomInteracting,
  );
  syncHiresActiveLayer(
    map,
    beforeLayer,
    props,
    refs,
    resampling,
    effectiveOpacity,
    compositePlaying,
  );
  syncCanadaCompanionPool(
    map,
    beforeLayer,
    props,
    refs,
    resampling,
    compositePlaying,
    zoomInteracting,
  );
}

export function applyZoomLayerVisibility(
  map: maplibregl.Map,
  props: Pick<
    CompositeSyncInput,
    | 'frames'
    | 'activeFrameIndex'
    | 'isPlaying'
    | 'futureEnabled'
    | 'loopPrimed'
    | 'canadaLoopPrimed'
  >,
  interacting: boolean,
): void {
  if (props.frames.length === 0) return;
  for (let i = 0; i < props.frames.length; i++) {
    const frame = props.frames[i];
    const id = `${COMP_PREFIX}${i}`;
    if (map.getLayer(id)) {
      const nextVis = getCompositeFrameVisibility(
        frame,
        i,
        props.activeFrameIndex,
        props.isPlaying,
        props.loopPrimed,
        props.futureEnabled,
        interacting,
      );
      if (map.getLayoutProperty(id, 'visibility') !== nextVis) {
        map.setLayoutProperty(id, 'visibility', nextVis);
      }
    }
    const caId = `${CA_PREFIX}${i}`;
    if (map.getLayer(caId)) {
      const nextCaVis =
        frame.kind === 'hrrr'
          ? 'none'
          : getCanadaFrameVisibility(
              i,
              props.activeFrameIndex,
              props.isPlaying,
              props.canadaLoopPrimed,
              interacting,
            );
      if (map.getLayoutProperty(caId, 'visibility') !== nextCaVis) {
        map.setLayoutProperty(caId, 'visibility', nextCaVis);
      }
    }
  }
}

export function computeCompositeReadiness(
  map: maplibregl.Map,
  gpu: GpuRadarLayer | null,
  props: Pick<CompositeSyncInput, 'liquidFlow' | 'compositeMode' | 'frames' | 'liveFrameIndex'>,
): { ready: number[]; readySet: Set<number>; range: LoopRange } {
  const useGpuReadiness = props.liquidFlow && props.compositeMode !== 'us-ptype';
  const ready: number[] = [];

  for (let i = 0; i < props.frames.length; i++) {
    if (useGpuReadiness) {
      if (gpu?.hasFrameCoverage(i)) ready.push(i);
    } else {
      const id = `${COMP_PREFIX}${i}`;
      if (map.getSource(id) && map.isSourceLoaded(id)) ready.push(i);
    }
  }

  const readySet = new Set(ready);
  const range = computeContiguousLoopRange(readySet, props.frames.length, props.liveFrameIndex);
  gpu?.setLoopBounds(range.start, range.end, props.liveFrameIndex);
  return { ready, readySet, range };
}

function updateCompositeRasterOpacities(
  map: maplibregl.Map,
  props: Pick<CompositeSyncInput, 'frames' | 'activeFrameIndex'>,
  refs: Pick<CompositeRefs, 'hiresLoadedRef' | 'lastOpacityRef'>,
  compositePlaying: boolean,
  rasterOpacity: number,
): void {
  const activeFrame = props.frames[props.activeFrameIndex];
  for (let i = 0; i < props.frames.length; i++) {
    const id = `${COMP_PREFIX}${i}`;
    const isCurrent = i === props.activeFrameIndex;
    const hideForHires =
      !compositePlaying && activeFrame?.kind === 'observed' && refs.hiresLoadedRef.current;
    setRasterLayerOpacity(
      map,
      refs.lastOpacityRef.current,
      id,
      isCurrent && !hideForHires ? rasterOpacity : 0,
    );

    const caId = `${CA_PREFIX}${i}`;
    const showCa = i === props.activeFrameIndex && props.frames[i]?.kind !== 'hrrr';
    setRasterLayerOpacity(map, refs.lastOpacityRef.current, caId, showCa ? rasterOpacity : 0);
  }
  const wantHires = !compositePlaying && activeFrame?.kind === 'observed';
  setRasterLayerOpacity(
    map,
    refs.lastOpacityRef.current,
    HIRES_ACTIVE,
    wantHires ? rasterOpacity : 0,
  );
}

function shouldEnableGpuRadar(
  props: CompositeSyncInput,
  compositePlaying: boolean,
  zoom: number,
): boolean {
  if (props.compositeMode === 'us-ptype') return false;
  return (
    (compositePlaying && props.liquidFlow) ||
    props.minDbz > 0 ||
    (props.stormBloom && props.theme === 'dark') ||
    (props.smoothRadar && zoom >= 9.0)
  );
}

export function syncGpuAndReliefVisibility(
  map: maplibregl.Map,
  layers: {
    gpu: GpuRadarLayer;
    gpuSat: GpuSatelliteLayer | null;
    stormRelief: StormReliefLayer | null;
  },
  props: CompositeSyncInput,
  refs: Pick<CompositeRefs, 'hiresLoadedRef' | 'lastOpacityRef'>,
  playheadRef: { current: number },
  gpuTakingOverRef: { current: boolean },
): void {
  if (props.frames.length === 0) return;

  const { compositePlaying, singleSiteActive, effectiveOpacity } =
    resolveCompositeOpacityState(props);
  const stormReliefActive =
    props.view3D &&
    props.stormRelief3D &&
    !props.volumetric3D &&
    !singleSiteActive &&
    props.compositeMode !== 'us-ptype';
  const reliefPitchBlend = stormReliefActive
    ? Math.max(0, Math.min(1, (map.getPitch() - 3) / 16))
    : 0;
  const groundOpacity = effectiveOpacity * (1 - 0.14 * reliefPitchBlend);
  const autoHiRes = props.autoHiRes ?? true;
  const wantGpu = shouldEnableGpuRadar(props, compositePlaying, map.getZoom());

  layers.gpu.setConfig({
    enabled: wantGpu,
    compositeMode: props.compositeMode,
    winterPrecip: props.winterPrecip,
    autoHiRes,
    palette: props.palette,
    opacity: groundOpacity,
    smooth: props.smoothRadar,
    minDbz: props.minDbz,
    stormBloom: props.stormBloom,
    theme: props.theme,
    frames: props.frames,
    isPlaying: compositePlaying && props.liquidFlow,
  });

  layers.stormRelief?.setConfig({
    enabled: stormReliefActive,
    estimatedOutsideConus: props.estimatedRelief3D,
    terrainExaggeration: props.terrainExaggeration,
    compositeMode: props.compositeMode,
    winterPrecip: props.winterPrecip,
    autoHiRes,
    palette: props.palette,
    opacity: effectiveOpacity,
    smooth: props.smoothRadar,
    minDbz: props.minDbz,
    stormBloom: props.stormBloom,
    theme: props.theme,
    frames: props.frames,
    isPlaying: compositePlaying && props.liquidFlow,
    liquidFlow: props.liquidFlow,
  });

  const mapTheme: ResolvedTheme = props.basemap === 'vector' ? props.theme : 'dark';
  layers.gpuSat?.setConfig({
    mode: props.overlays.satellite,
    theme: mapTheme,
    frames: props.frames,
    isPlaying: compositePlaying,
    refreshBucket: props.satelliteBucket,
    opacityScale: props.cloudOpacity ?? 1,
  });

  if (!compositePlaying) {
    layers.gpuSat?.setPlayhead(props.activeFrameIndex);
  }
  if (!compositePlaying || !props.liquidFlow) {
    playheadRef.current = props.activeFrameIndex;
    layers.gpu.setPlayhead(props.activeFrameIndex);
    layers.stormRelief?.setPlayhead(props.activeFrameIndex);
  }

  const covered = wantGpu && layers.gpu.hasRenderableCoverage();
  gpuTakingOverRef.current = covered;
  updateCompositeRasterOpacities(map, props, refs, compositePlaying, covered ? 0 : groundOpacity);
}

export function evaluateCompositeQuality(
  map: maplibregl.Map,
  props: CompositeSyncInput,
  refs: Pick<CompositeRefs, 'hiresLoadedRef' | 'lastOpacityRef'>,
  gpuTakingOver: boolean,
): RadarQualityState | null {
  if (props.frames.length === 0) return null;

  const { compositePlaying, effectiveOpacity } = resolveCompositeOpacityState(props);
  if (compositePlaying) return 'preview';

  const activeCompId = `${COMP_PREFIX}${props.activeFrameIndex}`;
  const activeFrame = props.frames[props.activeFrameIndex];
  const compLoaded = Boolean(map.getSource(activeCompId) && map.isSourceLoaded(activeCompId));

  if (activeFrame && activeFrame.kind !== 'observed') {
    return compLoaded ? 'hd' : 'loading';
  }

  const hiresLoaded = Boolean(map.getSource(HIRES_ACTIVE) && map.isSourceLoaded(HIRES_ACTIVE));
  const fallbackOpacity = gpuTakingOver ? 0 : effectiveOpacity;

  if (hiresLoaded) {
    if (!refs.hiresLoadedRef.current) {
      refs.hiresLoadedRef.current = true;
      setRasterLayerOpacity(map, refs.lastOpacityRef.current, activeCompId, 0);
    }
    return 'hd';
  }

  if (refs.hiresLoadedRef.current) {
    refs.hiresLoadedRef.current = false;
    setRasterLayerOpacity(map, refs.lastOpacityRef.current, activeCompId, fallbackOpacity);
  }
  return compLoaded ? 'sharpening' : 'loading';
}
