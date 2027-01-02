import { useEffect, useMemo, useRef, useState } from 'react';
import { Route, Ruler, ShieldCheck, Video, X } from 'lucide-react';
import {
  fetchNoaaErrTimes,
  fetchRainViewerFrames,
  needsNoaaErrTimes,
  needsRainViewerManifest,
  onNoaaErrTimesReady,
  onRainViewerManifestReady,
  resolveUpstreamTasks,
} from '../providers/registry';
import { buildGeodesicLine } from '../utils/geoMeasure';
import type {
  BasemapStyle,
  CompositeMode,
  MeasurePoint,
  OverlayState,
  RadarQualityState,
  ResolvedTheme,
  TimelineFrame,
  TripCorridorEvaluation,
  TripEndpoint,
  TripWaypointForecast,
  WeatherAlertFeature,
} from '../types/radar';
import type { CameraCommand, ZoomCommand } from './RadarMap';
import { MapZoomControls } from './MapZoomControls';
import {
  attachFallbackWheelAndGestureZoom,
  computeTwoPointerMetrics,
} from './fallbackZoomGestures';

export interface FallbackRadarMapProps {
  theme: ResolvedTheme;
  basemap: BasemapStyle;
  initialCenter: [number, number];
  initialZoom: number;
  compositeMode: CompositeMode;
  radarOpacity: number;
  cloudOpacity?: number;
  smoothRadar: boolean;
  frames: TimelineFrame[];
  activeFrameIndex: number;
  isPlaying: boolean;
  speed: number;
  overlays: OverlayState;
  alertsGeoJson: GeoJSON.FeatureCollection | null;
  alertsList: WeatherAlertFeature[];
  selectedPin: { lat: number; lon: number } | null;
  userLocation: { lat: number; lon: number } | null;
  measureMode: boolean;
  onToggleMeasureMode?: () => void;
  measurePoints: MeasurePoint[];
  measurePreview: MeasurePoint | null;
  onMeasureClick?: (pt: MeasurePoint) => void;
  onMeasurePreview?: (pt: MeasurePoint | null) => void;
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
  onToggleClipOpen?: () => void;
  cameraCommand: CameraCommand | null;
  zoomCommand?: ZoomCommand | null;
  onMapClick: (lat: number, lon: number) => void;
  onSelectAlert: (alert: WeatherAlertFeature) => void;
  onFrameReadinessChange: (readyIndices: number[]) => void;
  onPlaybackFrameChange: (index: number) => void;
  onQualityChange: (quality: RadarQualityState) => void;
  onCameraChange?: (view: {
    center: [number, number];
    zoom: number;
    bearing: number;
    pitch: number;
    userInitiated: boolean;
  }) => void;
  fallbackReason?: string | null;
}

const TILE_SIZE = 256;
const MIN_ZOOM = 1.6;
const MAX_ZOOM = 13;
const MAX_LAT = 85.05112878;

function clampLat(lat: number): number {
  return Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
}

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** MapLibre uses 512px tile scale; standard 256px slippy tiles are zoom + 1 */
function toSlippyZoom(maplibreZoom: number): number {
  return maplibreZoom + 1;
}

function lonToWorldX(lon: number, slippyZoom: number): number {
  const world = TILE_SIZE * Math.pow(2, slippyZoom);
  return ((lon + 180) / 360) * world;
}

function latToWorldY(lat: number, slippyZoom: number): number {
  const world = TILE_SIZE * Math.pow(2, slippyZoom);
  const sin = Math.sin((clampLat(lat) * Math.PI) / 180);
  const y = 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
  return y * world;
}

function worldXToLon(wx: number, slippyZoom: number): number {
  const world = TILE_SIZE * Math.pow(2, slippyZoom);
  return wrapLon((wx / world) * 360 - 180);
}

function worldYToLat(wy: number, slippyZoom: number): number {
  const world = TILE_SIZE * Math.pow(2, slippyZoom);
  const n = Math.PI - (2 * Math.PI * wy) / world;
  return clampLat((180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))));
}

function buildBasemapTileUrl(
  basemap: BasemapStyle,
  theme: ResolvedTheme,
  z: number,
  x: number,
  y: number,
): string {
  if (basemap === 'satellite' && z <= 13) {
    return `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/GoogleMapsCompatible/${z}/${y}/${x}.jpg`;
  }
  if (basemap === 'night' && z <= 8) {
    return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/default/GoogleMapsCompatible_Level8/${z}/${y}/${x}.png`;
  }
  if (basemap === 'earth' && z <= 9) {
    return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_SNPP_CorrectedReflectance_TrueColor/default/default/GoogleMapsCompatible_Level9/${z}/${y}/${x}.jpg`;
  }
  const service =
    theme === 'light' && basemap === 'vector' ? 'World_Light_Gray_Base' : 'World_Dark_Gray_Base';
  return `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${service}/MapServer/tile/${z}/${y}/${x}`;
}

function buildReferenceLabelTileUrl(
  basemap: BasemapStyle,
  theme: ResolvedTheme,
  z: number,
  x: number,
  y: number,
): string {
  const service =
    theme === 'light' && basemap === 'vector'
      ? 'World_Light_Gray_Reference'
      : 'World_Dark_Gray_Reference';
  return `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${service}/MapServer/tile/${z}/${y}/${x}`;
}

function buildFallbackSatTileUrl(
  mode: OverlayState['satellite'],
  z: number,
  x: number,
  y: number,
): string | null {
  if (mode === 'off') return null;
  if (mode === 'wv') return `https://realearth.ssec.wisc.edu/tiles/globalwv/${z}/${x}/${y}.png`;
  if (mode === 'vis')
    return `https://realearth.ssec.wisc.edu/tiles/globalvis-tsp/${z}/${x}/${y}.png`;
  if (mode === 'geocolor') {
    return `https://realearth.ssec.wisc.edu/tiles/G19-ABI-CONUS-geo-color/${z}/${x}/${y}.png`;
  }
  return `https://realearth.ssec.wisc.edu/tiles/globalir/${z}/${x}/${y}.png`;
}

interface VisibleTile {
  key: string;
  tx: number;
  ty: number;
  wx: number;
  left: number;
  top: number;
  size: number;
}

function computeVisibleTiles(
  centerLon: number,
  centerLat: number,
  slippyZ: number,
  tileZ: number,
  width: number,
  height: number,
): VisibleTile[] {
  const n = 1 << tileZ;
  const scale = Math.pow(2, slippyZ - tileZ);
  const tilePx = TILE_SIZE * scale;
  const centerWx = lonToWorldX(centerLon, slippyZ);
  const centerWy = latToWorldY(centerLat, slippyZ);
  const originX = centerWx - width / 2;
  const originY = centerWy - height / 2;

  const minTx = Math.floor(originX / tilePx) - 1;
  const maxTx = Math.floor((originX + width) / tilePx) + 1;
  const minTy = Math.max(0, Math.floor(originY / tilePx) - 1);
  const maxTy = Math.min(n - 1, Math.floor((originY + height) / tilePx) + 1);

  const tiles: VisibleTile[] = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      const wx = ((tx % n) + n) % n;
      tiles.push({
        key: `${tileZ}/${tx}/${ty}`,
        tx,
        ty,
        wx,
        left: tx * tilePx - originX,
        top: ty * tilePx - originY,
        size: tilePx + 0.5,
      });
    }
  }
  return tiles;
}

function ringToSvgPath(
  ring: number[][],
  centerWx: number,
  centerWy: number,
  slippyZ: number,
  halfW: number,
  halfH: number,
): string {
  if (ring.length < 2) return '';
  const world = TILE_SIZE * Math.pow(2, slippyZ);
  let d = '';
  for (let i = 0; i < ring.length; i++) {
    const [lon, lat] = ring[i];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    let dx = lonToWorldX(lon, slippyZ) - centerWx;
    if (dx > world / 2) dx -= world;
    if (dx < -world / 2) dx += world;
    const dy = latToWorldY(lat, slippyZ) - centerWy;
    const x = halfW + dx;
    const y = halfH + dy;
    d += i === 0 ? `M${x.toFixed(1)},${y.toFixed(1)}` : `L${x.toFixed(1)},${y.toFixed(1)}`;
  }
  return d ? `${d}Z` : '';
}

function projectGeoCoord(
  lat: number,
  lon: number,
  centerWx: number,
  centerWy: number,
  slippyZ: number,
  halfW: number,
  halfH: number,
): { x: number; y: number } {
  const world = TILE_SIZE * Math.pow(2, slippyZ);
  let dx = lonToWorldX(lon, slippyZ) - centerWx;
  if (dx > world / 2) dx -= world;
  if (dx < -world / 2) dx += world;
  const dy = latToWorldY(lat, slippyZ) - centerWy;
  return { x: halfW + dx, y: halfH + dy };
}

function geometryToSvgPath(
  geom: GeoJSON.Geometry,
  centerWx: number,
  centerWy: number,
  slippyZ: number,
  halfW: number,
  halfH: number,
): string {
  if (geom.type === 'Polygon') {
    return geom.coordinates
      .map((ring) => ringToSvgPath(ring, centerWx, centerWy, slippyZ, halfW, halfH))
      .join(' ');
  }
  if (geom.type === 'MultiPolygon') {
    return geom.coordinates
      .flatMap((poly) =>
        poly.map((ring) => ringToSvgPath(ring, centerWx, centerWy, slippyZ, halfW, halfH)),
      )
      .join(' ');
  }
  return '';
}

function safeReleasePointerCapture(el: HTMLDivElement | null, pointerId: number): void {
  try {
    if (el?.hasPointerCapture?.(pointerId)) {
      el.releasePointerCapture(pointerId);
    }
  } catch {
    // Ignore if capture was already released
  }
}

function computePinchStep(
  pointers: Map<number, { x: number; y: number }>,
  prevDist: number | null,
  rect: DOMRect | undefined,
): { nextDist: number; delta: number; focalPx: { x: number; y: number } } | null {
  const metrics = computeTwoPointerMetrics(pointers);
  if (!metrics) return null;
  if (!prevDist || prevDist <= 8 || metrics.dist <= 8 || !rect) {
    return { nextDist: metrics.dist, delta: 0, focalPx: { x: 0, y: 0 } };
  }
  const ratio = Math.max(0.65, Math.min(1.55, metrics.dist / prevDist));
  return {
    nextDist: metrics.dist,
    delta: Math.log2(ratio),
    focalPx: { x: metrics.midX - rect.left, y: metrics.midY - rect.top },
  };
}

/**
 * Zero-WebGL, zero-canvas-readback interactive 2D radar fallback for browsers where
 * WebGL2 is disabled or unavailable (LibreWolf, Mullvad, Tor, hardened Firefox with
 * `webgl.disabled=true` / `AllowWebgl2:false`, or software/blocklisted GPUs).
 *
 * Uses pure HTML `<img>` slippy tiles + inline SVG overlays so live radar, playback,
 * search, alerts, measure ruler, and 24h + 5-day AI forecasts work with zero fingerprinting APIs.
 */
export default function FallbackRadarMap(props: FallbackRadarMapProps) {
  const {
    theme,
    basemap,
    initialCenter,
    initialZoom,
    compositeMode,
    radarOpacity,
    cloudOpacity = 1,
    smoothRadar,
    frames,
    activeFrameIndex,
    isPlaying,
    speed,
    overlays,
    alertsGeoJson,
    alertsList,
    selectedPin,
    userLocation,
    measureMode,
    onToggleMeasureMode,
    measurePoints,
    measurePreview,
    onMeasureClick,
    onMeasurePreview,
    tripOpen,
    tripPickingSlot,
    tripOrigin,
    tripDestination,
    tripEvaluation,
    tripActiveWaypointIdx,
    onToggleTripOpen,
    onTripMapPick,
    onSelectTripWaypoint,
    clipOpen,
    onToggleClipOpen,
    cameraCommand,
    zoomCommand,
    onMapClick,
    onSelectAlert,
    onFrameReadinessChange,
    onPlaybackFrameChange,
    onQualityChange,
    onCameraChange,
    fallbackReason,
  } = props;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 1280, height: 800 });
  const [center, setCenter] = useState<[number, number]>(initialCenter);
  const [zoom, setZoom] = useState<number>(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, initialZoom)));
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [rvManifestTick, setRvManifestTick] = useState(0);
  const [alertHoverTip, setAlertHoverTip] = useState<{
    x: number;
    y: number;
    event: string;
    severity: string;
    color: string;
  } | null>(null);

  const centerRef = useRef(center);
  const zoomRef = useRef(zoom);
  const activeIdxRef = useRef(activeFrameIndex);
  const adjustZoomRef = useRef<(delta: number, focalPx?: { x: number; y: number }) => void>(
    () => {},
  );
  const activeTouchPointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchDistRef = useRef<number | null>(null);
  const lastZoomCmdNonceRef = useRef<number | null>(null);
  useEffect(() => {
    centerRef.current = center;
    zoomRef.current = zoom;
    activeIdxRef.current = activeFrameIndex;
  });

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startCenterWx: number;
    startCenterWy: number;
    moved: boolean;
  } | null>(null);

  // Measure viewport cleanly with ResizeObserver
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setSize({ width: Math.round(r.width), height: Math.round(r.height) });
      }
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  // Subscribe to RainViewer & NOAA ERR manifest updates so 2D Safe Mode immediately paints offshore/global tiles
  useEffect(() => {
    const bump = () => setRvManifestTick((n) => n + 1);
    const offRv = onRainViewerManifestReady(bump);
    const offErr = onNoaaErrTimesReady(bump);
    return () => {
      offRv();
      offErr();
    };
  }, []);

  // Report all frames ready & HD quality immediately so TimelineDock Play/Scrubber works smoothly
  useEffect(() => {
    onFrameReadinessChange(frames.map((_, idx) => idx));
    onQualityChange(isPlaying ? 'preview' : 'hd');
  }, [frames, isPlaying, onFrameReadinessChange, onQualityChange]);

  // Simple rock-solid timer-based timeline playback loop
  useEffect(() => {
    if (!isPlaying || frames.length <= 1) return undefined;
    const stepMs = Math.max(180, Math.round(620 / Math.max(0.25, speed)));
    const id = window.setInterval(() => {
      if (document.hidden) return;
      const next = (activeIdxRef.current + 1) % frames.length;
      onPlaybackFrameChange(next);
    }, stepMs);
    return () => window.clearInterval(id);
  }, [isPlaying, frames.length, speed, onPlaybackFrameChange]);

  // Handle Region / Search / Locate Me camera commands
  const [appliedCameraCmd, setAppliedCameraCmd] = useState<typeof cameraCommand>(null);
  if (cameraCommand && cameraCommand !== appliedCameraCmd) {
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, cameraCommand.zoom));
    setAppliedCameraCmd(cameraCommand);
    setCenter(cameraCommand.center);
    setZoom(nextZoom);
  }

  useEffect(() => {
    if (!cameraCommand) return;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, cameraCommand.zoom));
    onCameraChange?.({
      center: cameraCommand.center,
      zoom: nextZoom,
      bearing: 0,
      pitch: 0,
      userInitiated: false,
    });
  }, [cameraCommand, onCameraChange]);

  const slippyZ = toSlippyZoom(zoom);
  const baseTileZ = Math.max(2, Math.min(13, Math.round(slippyZ)));
  const radarTileZ = Math.max(2, Math.min(7, Math.floor(slippyZ)));
  const satTileZ = Math.max(2, Math.min(6, Math.floor(slippyZ)));
  const activeFrame = frames[activeFrameIndex] ?? frames[frames.length - 1];

  const baseTiles = useMemo(
    () => computeVisibleTiles(center[0], center[1], slippyZ, baseTileZ, size.width, size.height),
    [center, slippyZ, baseTileZ, size.width, size.height],
  );

  const radarTiles = useMemo(
    () => computeVisibleTiles(center[0], center[1], slippyZ, radarTileZ, size.width, size.height),
    [center, slippyZ, radarTileZ, size.width, size.height],
  );

  const satTiles = useMemo(() => {
    if (overlays.satellite === 'off') return [];
    return computeVisibleTiles(center[0], center[1], slippyZ, satTileZ, size.width, size.height);
  }, [overlays.satellite, center, slippyZ, satTileZ, size.width, size.height]);

  // Lazily fetch RainViewer & NOAA ERR manifests in 2D Safe Mode only when visible tiles need them
  useEffect(() => {
    if (!activeFrame) return;
    if (
      radarTiles.some((t) =>
        needsRainViewerManifest(compositeMode, radarTileZ, t.wx, t.ty, activeFrame.isoTime),
      )
    ) {
      void fetchRainViewerFrames();
    }
    if (
      radarTiles.some((t) =>
        needsNoaaErrTimes(compositeMode, radarTileZ, t.wx, t.ty, activeFrame.isoTime),
      )
    ) {
      void fetchNoaaErrTimes();
    }
  }, [radarTiles, compositeMode, radarTileZ, activeFrame]);

  const radarImgEntries = useMemo(() => {
    if (!activeFrame || rvManifestTick < 0) return [];
    const entries: Array<{ key: string; url: string; left: number; top: number; size: number }> =
      [];
    for (const t of radarTiles) {
      const tasks = resolveUpstreamTasks(
        compositeMode,
        radarTileZ,
        t.wx,
        t.ty,
        activeFrame.isoTime,
        activeFrame.iemOffset,
        256,
        false,
      ).filter((task) => !task.isPrecipMask);

      for (const task of tasks) {
        entries.push({
          key: `${t.key}:${task.id}:${activeFrame.id}`,
          url: task.url,
          left: t.left,
          top: t.top,
          size: t.size,
        });
      }

      if (compositeMode === 'unified' && activeFrame.kind !== 'hrrr') {
        const caTasks = resolveUpstreamTasks(
          'canada-eccc',
          radarTileZ,
          t.wx,
          t.ty,
          activeFrame.isoTime,
          activeFrame.iemOffset,
          256,
          false,
        ).filter((task) => !task.isPrecipMask);
        for (const task of caTasks) {
          entries.push({
            key: `${t.key}:${task.id}:${activeFrame.id}`,
            url: task.url,
            left: t.left,
            top: t.top,
            size: t.size,
          });
        }
      }
    }
    return entries;
  }, [radarTiles, compositeMode, radarTileZ, activeFrame, rvManifestTick]);

  const centerWx = lonToWorldX(center[0], slippyZ);
  const centerWy = latToWorldY(center[1], slippyZ);
  const halfW = size.width / 2;
  const halfH = size.height / 2;

  const projectCoord = (lat: number, lon: number): { x: number; y: number } =>
    projectGeoCoord(lat, lon, centerWx, centerWy, slippyZ, halfW, halfH);

  const unprojectPixel = (px: number, py: number): { lat: number; lon: number } => {
    const wx = centerWx + (px - halfW);
    const wy = centerWy + (py - halfH);
    return {
      lat: worldYToLat(wy, slippyZ),
      lon: worldXToLon(wx, slippyZ),
    };
  };

  const alertsById = useMemo(() => {
    const map = new Map<string, WeatherAlertFeature>();
    for (const a of alertsList) map.set(a.id, a);
    return map;
  }, [alertsList]);

  const alertSvgPaths = useMemo(() => {
    if (!overlays.nwsAlerts || !alertsGeoJson) return [];
    const cWx = lonToWorldX(center[0], slippyZ);
    const cWy = latToWorldY(center[1], slippyZ);
    const hw = size.width / 2;
    const hh = size.height / 2;
    const out: Array<{ id: string; d: string; color: string; strokeWidth: number }> = [];
    for (const f of alertsGeoJson.features) {
      if (!f.geometry) continue;
      const id = String(f.properties?.id ?? '');
      const color = String(f.properties?.color ?? '#f59e0b');
      const sev = String(f.properties?.severity ?? 'Moderate');
      const d = geometryToSvgPath(f.geometry, cWx, cWy, slippyZ, hw, hh);
      if (!d) continue;
      out.push({
        id,
        d,
        color,
        strokeWidth: sev === 'Extreme' ? 2.6 : sev === 'Severe' ? 1.9 : 1.3,
      });
    }
    return out;
  }, [overlays.nwsAlerts, alertsGeoJson, center, slippyZ, size.width, size.height]);

  const emitCamera = (nextCenter: [number, number], nextZoom: number) => {
    onCameraChange?.({
      center: nextCenter,
      zoom: nextZoom,
      bearing: 0,
      pitch: 0,
      userInitiated: true,
    });
  };

  const adjustZoomAround = (delta: number, focalPx?: { x: number; y: number }) => {
    const curZ = zoomRef.current;
    const nextZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number((curZ + delta).toFixed(3))));
    if (nextZ === curZ) return;
    let nextCenter = centerRef.current;
    if (focalPx) {
      const curSZ = toSlippyZoom(curZ);
      const nextSZ = toSlippyZoom(nextZ);
      const cWx = lonToWorldX(centerRef.current[0], curSZ);
      const cWy = latToWorldY(centerRef.current[1], curSZ);
      const anchorLon = worldXToLon(cWx + (focalPx.x - halfW), curSZ);
      const anchorLat = worldYToLat(cWy + (focalPx.y - halfH), curSZ);
      const nextAnchorWx = lonToWorldX(anchorLon, nextSZ);
      const nextAnchorWy = latToWorldY(anchorLat, nextSZ);
      nextCenter = [
        worldXToLon(nextAnchorWx - (focalPx.x - halfW), nextSZ),
        worldYToLat(nextAnchorWy - (focalPx.y - halfH), nextSZ),
      ];
    }
    setCenter(nextCenter);
    setZoom(nextZ);
    emitCamera(nextCenter, nextZ);
  };
  useEffect(() => {
    adjustZoomRef.current = adjustZoomAround;
  });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    return attachFallbackWheelAndGestureZoom(
      el,
      (delta, focalPx) => adjustZoomRef.current(delta, focalPx),
      () => activeTouchPointersRef.current.size > 0,
    );
  }, []);

  useEffect(() => {
    if (!zoomCommand || zoomCommand.nonce === lastZoomCmdNonceRef.current) return;
    lastZoomCmdNonceRef.current = zoomCommand.nonce;
    adjustZoomRef.current(zoomCommand.delta);
  }, [zoomCommand]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if ((e.target as HTMLElement).closest('button, a')) return;
    const el = stageRef.current;
    try {
      el?.setPointerCapture?.(e.pointerId);
    } catch {
      // Non-fatal on synthetic or already-released pointer IDs in Firefox
    }
    if (e.pointerType !== 'mouse') {
      activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const metrics = computeTwoPointerMetrics(activeTouchPointersRef.current);
      if (metrics) {
        dragRef.current = null;
        pinchDistRef.current = metrics.dist;
        return;
      }
    }
    const curSZ = toSlippyZoom(zoomRef.current);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startCenterWx: lonToWorldX(centerRef.current[0], curSZ),
      startCenterWy: latToWorldY(centerRef.current[1], curSZ),
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeTouchPointersRef.current.has(e.pointerId)) {
      activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const step = computePinchStep(
        activeTouchPointersRef.current,
        pinchDistRef.current,
        stageRef.current?.getBoundingClientRect(),
      );
      if (step) {
        pinchDistRef.current = step.nextDist;
        if (step.delta !== 0) adjustZoomAround(step.delta, step.focalPx);
        return;
      }
    }
    const drag = dragRef.current;
    if (drag?.pointerId === e.pointerId) {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 5) {
        drag.moved = true;
        setAlertHoverTip(null);
      }
      if (drag.moved) {
        const curSZ = toSlippyZoom(zoomRef.current);
        setCenter([
          worldXToLon(drag.startCenterWx - dx, curSZ),
          worldYToLat(drag.startCenterWy - dy, curSZ),
        ]);
      }
      return;
    }

    if (measureMode && measurePoints.length === 1 && stageRef.current) {
      const r = stageRef.current.getBoundingClientRect();
      onMeasurePreview?.(unprojectPixel(e.clientX - r.left, e.clientY - r.top));
    }
  };

  const dispatchStageClick = (e: React.PointerEvent<HTMLDivElement>) => {
    const targetEl = e.target as Element | null;
    if (targetEl?.closest('[data-alert-id]')) return;
    const r = stageRef.current?.getBoundingClientRect();
    if (!r) return;
    const pt = unprojectPixel(e.clientX - r.left, e.clientY - r.top);
    if (measureMode) {
      onMeasureClick?.(pt);
    } else if (tripPickingSlot) {
      onTripMapPick?.(pt.lat, pt.lon);
    } else {
      onMapClick(pt.lat, pt.lon);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    activeTouchPointersRef.current.delete(e.pointerId);
    if (activeTouchPointersRef.current.size < 2) pinchDistRef.current = null;
    const drag = dragRef.current;
    if (drag?.pointerId !== e.pointerId) return;
    dragRef.current = null;
    safeReleasePointerCapture(stageRef.current, e.pointerId);
    if (drag.moved) {
      emitCamera(centerRef.current, zoomRef.current);
      return;
    }
    dispatchStageClick(e);
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    activeTouchPointersRef.current.delete(e.pointerId);
    if (activeTouchPointersRef.current.size < 2) pinchDistRef.current = null;
    const drag = dragRef.current;
    if (drag?.pointerId !== e.pointerId) return;
    dragRef.current = null;
    safeReleasePointerCapture(stageRef.current, e.pointerId);
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a')) return;
    const r = stageRef.current?.getBoundingClientRect();
    if (!r) return;
    adjustZoomAround(1, { x: e.clientX - r.left, y: e.clientY - r.top });
  };

  const measureStart = measureMode ? measurePoints[0] : undefined;
  const measureEnd = measureMode ? (measurePoints[1] ?? measurePreview ?? undefined) : undefined;
  const measurePolylinePts = useMemo(() => {
    if (!measureStart || !measureEnd) return '';
    const cWx = lonToWorldX(center[0], slippyZ);
    const cWy = latToWorldY(center[1], slippyZ);
    const hw = size.width / 2;
    const hh = size.height / 2;
    return buildGeodesicLine(measureStart, measureEnd, 32)
      .map(([lon, lat]) => {
        const p = projectGeoCoord(lat, lon, cWx, cWy, slippyZ, hw, hh);
        return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      })
      .join(' ');
  }, [measureStart, measureEnd, center, slippyZ, size.width, size.height]);

  const pinPx = selectedPin ? projectCoord(selectedPin.lat, selectedPin.lon) : null;
  const userPx = userLocation ? projectCoord(userLocation.lat, userLocation.lon) : null;

  return (
    <div className="split-pane-primary">
      <div
        ref={stageRef}
        className={`fallback-map-stage ${theme === 'light' && basemap === 'vector' ? 'is-light' : 'is-dark'} ${measureMode || tripPickingSlot ? 'is-measuring' : ''}`}
        role="application"
        aria-label="Interactive 2D weather radar map (WebGL-free privacy mode)"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onDoubleClick={handleDoubleClick}
      >
        {/* 1. Basemap raster tiles */}
        <div className="fallback-tile-layer" aria-hidden="true">
          {baseTiles.map((t) => (
            <img
              key={`base:${basemap}:${theme}:${t.key}`}
              src={buildBasemapTileUrl(basemap, theme, baseTileZ, t.wx, t.ty)}
              alt=""
              draggable={false}
              decoding="async"
              className="fallback-tile-img"
              style={{
                left: `${t.left.toFixed(1)}px`,
                top: `${t.top.toFixed(1)}px`,
                width: `${t.size.toFixed(1)}px`,
                height: `${t.size.toFixed(1)}px`,
              }}
            />
          ))}
        </div>

        {/* 2. Optional Cloud / Satellite overlay */}
        {satTiles.length > 0 && (
          <div
            className="fallback-tile-layer"
            style={{ opacity: Math.max(0.15, Math.min(1, cloudOpacity)) * 0.72 }}
            aria-hidden="true"
          >
            {satTiles.map((t) => {
              const url = buildFallbackSatTileUrl(overlays.satellite, satTileZ, t.wx, t.ty);
              if (!url) return null;
              return (
                <img
                  key={`sat:${overlays.satellite}:${t.key}`}
                  src={url}
                  alt=""
                  draggable={false}
                  decoding="async"
                  className="fallback-tile-img"
                  style={{
                    left: `${t.left.toFixed(1)}px`,
                    top: `${t.top.toFixed(1)}px`,
                    width: `${t.size.toFixed(1)}px`,
                    height: `${t.size.toFixed(1)}px`,
                  }}
                />
              );
            })}
          </div>
        )}

        {/* 3. Live Multi-Agency Government Radar PNG tiles */}
        <div
          className="fallback-tile-layer"
          style={{
            opacity: radarOpacity,
            imageRendering: smoothRadar ? 'auto' : 'pixelated',
          }}
          aria-hidden="true"
        >
          {radarImgEntries.map((tile) => (
            <img
              key={tile.key}
              src={tile.url}
              alt=""
              draggable={false}
              decoding="async"
              className="fallback-tile-img"
              style={{
                left: `${tile.left.toFixed(1)}px`,
                top: `${tile.top.toFixed(1)}px`,
                width: `${tile.size.toFixed(1)}px`,
                height: `${tile.size.toFixed(1)}px`,
              }}
              onError={(e) => {
                e.currentTarget.style.display = 'none';
              }}
            />
          ))}
        </div>

        {/* 3b. Crisp city/border reference labels layered ABOVE radar */}
        <div className="fallback-tile-layer" aria-hidden="true">
          {baseTiles.map((t) => (
            <img
              key={`ref:${basemap}:${theme}:${t.key}`}
              src={buildReferenceLabelTileUrl(basemap, theme, baseTileZ, t.wx, t.ty)}
              alt=""
              draggable={false}
              decoding="async"
              className="fallback-tile-img"
              style={{
                left: `${t.left.toFixed(1)}px`,
                top: `${t.top.toFixed(1)}px`,
                width: `${t.size.toFixed(1)}px`,
                height: `${t.size.toFixed(1)}px`,
              }}
              onError={(e) => {
                e.currentTarget.style.display = 'none';
              }}
            />
          ))}
        </div>

        {/* 4. Interactive SVG Vector Overlays: Alerts, Measure Line, User Beacon & Pin */}
        <svg
          className="fallback-svg-layer"
          width={size.width}
          height={size.height}
          viewBox={`0 0 ${size.width} ${size.height}`}
        >
          {alertSvgPaths.map((a) => (
            <path
              key={a.id}
              data-alert-id={a.id}
              d={a.d}
              fill={a.color}
              fillOpacity={0.18}
              stroke={a.color}
              strokeWidth={a.strokeWidth}
              strokeOpacity={0.9}
              className="fallback-alert-path"
              onMouseMove={(ev) => {
                const found = alertsById.get(a.id);
                const r = stageRef.current?.getBoundingClientRect();
                if (!found || !r) return;
                setAlertHoverTip({
                  x: Math.min(size.width - 190, Math.max(12, ev.clientX - r.left + 14)),
                  y: Math.min(size.height - 88, Math.max(72, ev.clientY - r.top - 36)),
                  event: found.event,
                  severity: found.severity,
                  color: found.categoryColor,
                });
              }}
              onMouseLeave={() => setAlertHoverTip(null)}
              onClick={(ev) => {
                ev.stopPropagation();
                const found = alertsById.get(a.id);
                if (found) onSelectAlert(found);
              }}
            />
          ))}

          {measurePolylinePts && (
            <>
              <polyline
                points={measurePolylinePts}
                fill="none"
                stroke={theme === 'dark' ? 'rgba(6, 13, 26, 0.85)' : 'rgba(255, 255, 255, 0.9)'}
                strokeWidth={5}
                strokeLinecap="round"
              />
              <polyline
                points={measurePolylinePts}
                fill="none"
                stroke={theme === 'dark' ? '#38bdf8' : '#0284c7'}
                strokeWidth={2.5}
                strokeDasharray="6 5"
                strokeLinecap="round"
              />
            </>
          )}

          {measureStart &&
            (() => {
              const p = projectCoord(measureStart.lat, measureStart.lon);
              return (
                <g transform={`translate(${p.x}, ${p.y})`}>
                  <circle
                    r={9}
                    fill={theme === 'dark' ? '#0f172a' : '#ffffff'}
                    stroke="#38bdf8"
                    strokeWidth={2.2}
                  />
                  <text
                    textAnchor="middle"
                    dy="0.35em"
                    fontSize="10"
                    fontWeight="700"
                    fill="#38bdf8"
                  >
                    A
                  </text>
                </g>
              );
            })()}

          {measureEnd &&
            (() => {
              const p = projectCoord(measureEnd.lat, measureEnd.lon);
              return (
                <g transform={`translate(${p.x}, ${p.y})`}>
                  <circle
                    r={9}
                    fill={theme === 'dark' ? '#0f172a' : '#ffffff'}
                    stroke="#38bdf8"
                    strokeWidth={2.2}
                  />
                  <text
                    textAnchor="middle"
                    dy="0.35em"
                    fontSize="10"
                    fontWeight="700"
                    fill="#38bdf8"
                  >
                    B
                  </text>
                </g>
              );
            })()}

          {tripOpen && tripEvaluation && (
            <g pointerEvents="none">
              {tripEvaluation.segments.map((seg) => {
                const firstCoord = seg.coordinates[0];
                const lastCoord = seg.coordinates[seg.coordinates.length - 1];
                const segKey = `${seg.tier}-${seg.coordinates.length}-${firstCoord?.[0] ?? 0}-${firstCoord?.[1] ?? 0}-${lastCoord?.[0] ?? 0}-${lastCoord?.[1] ?? 0}`;
                const pts = seg.coordinates
                  .map(([lon, lat]) => {
                    const p = projectCoord(lat, lon);
                    return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
                  })
                  .join(' ');
                return (
                  <g key={segKey}>
                    <polyline
                      points={pts}
                      fill="none"
                      stroke={
                        theme === 'dark' ? 'rgba(6, 13, 26, 0.9)' : 'rgba(255, 255, 255, 0.94)'
                      }
                      strokeWidth={7}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    <polyline
                      points={pts}
                      fill="none"
                      stroke={seg.color}
                      strokeWidth={4}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </g>
                );
              })}
              {tripEvaluation.waypoints.map((wp) => {
                const p = projectCoord(wp.lat, wp.lon);
                const lastIdx = tripEvaluation.waypoints.length - 1;
                const isEnd = wp.index === 0 || wp.index === lastIdx;
                const isActive = tripActiveWaypointIdx === wp.index;
                return (
                  <g
                    key={`trip-wp-${wp.index}`}
                    transform={`translate(${p.x}, ${p.y})`}
                    pointerEvents={onSelectTripWaypoint ? 'auto' : 'none'}
                    style={onSelectTripWaypoint ? { cursor: 'pointer' } : undefined}
                    onClick={(ev) => {
                      if (!onSelectTripWaypoint) return;
                      ev.stopPropagation();
                      onSelectTripWaypoint(wp);
                    }}
                  >
                    <circle
                      r={isActive ? 10 : isEnd ? 9.5 : 5.5}
                      fill={isEnd ? (theme === 'dark' ? '#0b111d' : '#ffffff') : wp.color}
                      stroke={isEnd ? wp.color : theme === 'dark' ? '#060d1a' : '#ffffff'}
                      strokeWidth={isActive ? 3 : 2.2}
                    />
                    {isEnd && (
                      <text
                        textAnchor="middle"
                        dy="0.35em"
                        fontSize="10"
                        fontWeight="700"
                        fill={theme === 'dark' ? '#f1f5f9' : '#0f172a'}
                      >
                        {wp.index === 0 ? 'A' : 'B'}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {tripOpen && !tripEvaluation && (
            <g pointerEvents="none">
              {tripOrigin &&
                (() => {
                  const p = projectCoord(tripOrigin.lat, tripOrigin.lon);
                  return (
                    <g transform={`translate(${p.x}, ${p.y})`}>
                      <circle
                        r={9.5}
                        fill={theme === 'dark' ? '#0b111d' : '#ffffff'}
                        stroke="#22c55e"
                        strokeWidth={2.4}
                      />
                      <text
                        textAnchor="middle"
                        dy="0.35em"
                        fontSize="10"
                        fontWeight="700"
                        fill={theme === 'dark' ? '#f1f5f9' : '#0f172a'}
                      >
                        A
                      </text>
                    </g>
                  );
                })()}
              {tripDestination &&
                (() => {
                  const p = projectCoord(tripDestination.lat, tripDestination.lon);
                  return (
                    <g transform={`translate(${p.x}, ${p.y})`}>
                      <circle
                        r={9.5}
                        fill={theme === 'dark' ? '#0b111d' : '#ffffff'}
                        stroke="#38bdf8"
                        strokeWidth={2.4}
                      />
                      <text
                        textAnchor="middle"
                        dy="0.35em"
                        fontSize="10"
                        fontWeight="700"
                        fill={theme === 'dark' ? '#f1f5f9' : '#0f172a'}
                      >
                        B
                      </text>
                    </g>
                  );
                })()}
            </g>
          )}

          {userPx && (
            <g transform={`translate(${userPx.x}, ${userPx.y})`} pointerEvents="none">
              <circle
                r={14}
                fill="#3b82f6"
                fillOpacity={0.22}
                stroke="rgba(96, 165, 250, 0.6)"
                strokeWidth={1.5}
              />
              <circle r={5.5} fill="#3b82f6" stroke="#ffffff" strokeWidth={2.2} />
            </g>
          )}

          {pinPx && (
            <g transform={`translate(${pinPx.x}, ${pinPx.y})`} pointerEvents="none">
              <circle r={11} fill="#38bdf8" fillOpacity={0.26} />
              <circle r={5} fill="#f8fafc" stroke="#0284c7" strokeWidth={2.5} />
            </g>
          )}
        </svg>

        {alertHoverTip && (
          <div
            className="alert-hover-tip glass-pill"
            style={{ left: `${alertHoverTip.x}px`, top: `${alertHoverTip.y}px` }}
            aria-hidden="true"
          >
            <span className="alert-hover-dot" style={{ background: alertHoverTip.color }} />
            <span className="alert-hover-event">{alertHoverTip.event}</span>
            <span className="alert-hover-sev">{alertHoverTip.severity}</span>
          </div>
        )}
      </div>

      {/* Non-intrusive dismissible 2D Privacy/Safe Mode notice */}
      {!bannerDismissed && (
        <div
          className="fallback-mode-pill glass-pill"
          role="status"
          title={
            fallbackReason
              ? `2D Safe Mode (${fallbackReason}). Enable WebGL2 for 3D Globe, Wind particles & Pro L2.`
              : 'WebGL2 is disabled in this browser. Live radar, alerts & 10-day Euro/AI forecasts remain active.'
          }
        >
          <ShieldCheck size={14} className="accent" aria-hidden="true" />
          <span>2D Safe Mode · WebGL off (radar, alerts &amp; 10-day models active)</span>
          <button
            type="button"
            className="overlay-pill-close"
            onClick={() => setBannerDismissed(true)}
            aria-label="Dismiss 2D Safe Mode notice"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Bottom-right utility stack (Clip / Trip / Measure + unified − / + zoom pill) */}
      <div className="canvas-utility-stack">
        {(onToggleClipOpen || onToggleTripOpen || onToggleMeasureMode) && (
          <div className="canvas-utility-row">
            {onToggleClipOpen && (
              <button
                type="button"
                className={`map-util-btn glass-pill ${clipOpen ? 'is-on' : ''}`}
                onClick={onToggleClipOpen}
                aria-pressed={Boolean(clipOpen)}
                aria-label={
                  clipOpen ? 'Close Storm Clip exporter' : 'Record 3D Storm Clip or save snapshot'
                }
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
                aria-label={
                  tripOpen
                    ? 'Close Trip Corridor weather planner'
                    : 'Plan time-shifted Trip Corridor weather'
                }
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
                aria-label={
                  measureMode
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
        )}
        <div className="canvas-nav-row">
          <MapZoomControls
            onZoomIn={() => adjustZoomAround(1)}
            onZoomOut={() => adjustZoomAround(-1)}
            atMinZoom={zoom <= MIN_ZOOM + 0.05}
            atMaxZoom={zoom >= MAX_ZOOM - 0.05}
          />
        </div>
      </div>

      <div className="fallback-attribution" aria-label="Map attribution">
        NOAA · ECCC · DWD · KNMI · FMI · RainViewer · JMA · SMHI · Esri
      </div>
    </div>
  );
}
