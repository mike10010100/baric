import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { TripPickSlot } from '../components/TripPlannerPanel';
import type { CameraCommand } from '../map/RadarMap';
import type { SteeringVector } from '../providers/steeringFlow';
import { formatWindCompass } from '../providers/wind';
import type {
  MeasurePoint,
  RadarStation,
  ResolvedTheme,
  SatelliteMode,
  SingleSiteProduct,
  TempOverlayField,
  TimelineFrame,
  TripCorridorRaw,
  TripEndpoint,
  TripWaypointForecast,
  UnitPreferences,
  WeatherAlertFeature,
} from '../types/radar';
import type { ClipHudState, ClipMode, MapCaptureHandle } from '../utils/stormClipExporter';
import { formatWindSpeedKmh } from '../utils/units';
import type { CameraView } from '../utils/urlState';
import { startTripFetchCycle } from './tripFetchCycle';

export interface MeasureSpeedOption {
  kmh: number;
  label: string;
  isSteering: boolean;
  steeringToDeg: number | null;
  tooltip?: string;
}

export interface UseTripAndClipOptions {
  userLocation: { lat: number; lon: number } | null;
  alertsList: WeatherAlertFeature[];
  units: UnitPreferences;
  cameraViewRef: RefObject<CameraView>;
  frames: TimelineFrame[];
  activeFrameIndex: number;
  isSingleWsr: boolean;
  selectedStation: RadarStation | null;
  selectedMoment: SingleSiteProduct;
  selectedElevationDeg: number;
  view3D: boolean;
  satelliteMode: SatelliteMode;
  windEnabled: boolean;
  tempEnabled: boolean;
  tempField?: TempOverlayField;
  wavesEnabled: boolean;
  resolvedTheme: ResolvedTheme;
  onCloseLocationInspector: () => void;
  onInspectPoint: (
    lat: number,
    lon: number,
    labelOverride?: string,
    buoyOverride?: null,
    metarOverride?: null,
    targetTimeMs?: number | null,
  ) => void;
  onFlyToCamera: (cmd: CameraCommand) => void;
  onUserInteractedCamera: () => void;
  onSetView3D: (value: boolean) => void;
  onStartPlaybackWithPrime: () => void;
}

function buildMeasureSpeedOptions(
  measureSteering: SteeringVector | null,
  units: UnitPreferences,
): MeasureSpeedOption[] {
  const opts: MeasureSpeedOption[] = [];
  if (measureSteering && measureSteering.speedKmh >= 6) {
    const spdStr = formatWindSpeedKmh(measureSteering.speedKmh, units);
    const travelCompass = formatWindCompass(measureSteering.toDeg);
    const srcTag = measureSteering.source === 'storm-cells' ? 'Cells' : measureSteering.sourceLabel;
    opts.push({
      kmh: measureSteering.speedKmh,
      label: `${spdStr} ${travelCompass} · ${srcTag}`,
      isSteering: true,
      steeringToDeg: measureSteering.toDeg,
      tooltip: `Live storm motion toward ${travelCompass} (${Math.round(measureSteering.toDeg)}°) from ${measureSteering.sourceLabel} — tap to cycle manual presets`,
    });
  }
  opts.push(
    {
      kmh: 32.2,
      label: formatWindSpeedKmh(32.2, units),
      isSteering: false,
      steeringToDeg: null,
    },
    {
      kmh: 56.3,
      label: formatWindSpeedKmh(56.3, units),
      isSteering: false,
      steeringToDeg: null,
    },
    {
      kmh: 80.5,
      label: formatWindSpeedKmh(80.5, units),
      isSteering: false,
      steeringToDeg: null,
    },
  );
  return opts;
}

function resolveClipBadge(
  activeFrame: TimelineFrame | undefined,
  isSingleWsr: boolean,
  selectedStation: RadarStation | null,
  selectedMoment: SingleSiteProduct,
): { badgeText: string; badgeTone: ClipHudState['badgeTone'] } {
  if (isSingleWsr && selectedStation) {
    return { badgeText: `${selectedStation.id} ${selectedMoment}`, badgeTone: 'pro' };
  }
  if (activeFrame && activeFrame.kind !== 'observed') {
    const fMin = activeFrame.forecastMinutes ?? 0;
    const text = fMin >= 60 ? `+${(fMin / 60).toFixed(fMin % 60 === 0 ? 0 : 1)}H` : `+${fMin}M`;
    return { badgeText: text, badgeTone: 'forecast' };
  }
  if (activeFrame && !activeFrame.isLive) {
    const agoMin = Math.max(1, Math.round((Date.now() - activeFrame.timestampMs) / 60000));
    return { badgeText: `-${agoMin}M`, badgeTone: 'pro' };
  }
  return { badgeText: 'LIVE', badgeTone: 'live' };
}

function buildClipHudSnapshot(params: {
  activeFrame: TimelineFrame | undefined;
  isSingleWsr: boolean;
  selectedStation: RadarStation | null;
  selectedMoment: SingleSiteProduct;
  selectedElevationDeg: number;
  view3D: boolean;
  satelliteMode: SatelliteMode;
  windEnabled: boolean;
  tempEnabled: boolean;
  tempField?: TempOverlayField;
  wavesEnabled: boolean;
  resolvedTheme: ResolvedTheme;
}): Omit<ClipHudState, 'includeHud'> {
  const dt = params.activeFrame ? new Date(params.activeFrame.timestampMs) : new Date();
  const timeLabel = dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const { badgeText, badgeTone } = resolveClipBadge(
    params.activeFrame,
    params.isSingleWsr,
    params.selectedStation,
    params.selectedMoment,
  );
  const subParts: string[] = [];
  if (params.view3D) subParts.push('3D Globe');
  if (params.satelliteMode !== 'off') subParts.push('Satellite');
  if (params.windEnabled) subParts.push('Wind Flow');
  if (params.tempEnabled) {
    subParts.push(params.tempField === 'dewpoint' ? 'Dew Point' : 'Surface Temp');
  }
  if (params.wavesEnabled) subParts.push('Waves');
  if (params.isSingleWsr && params.selectedStation) {
    subParts.push(`${params.selectedElevationDeg.toFixed(1)}° Tilt`);
  }
  return {
    timeLabel,
    badgeText,
    badgeTone,
    subtitle: subParts.length > 0 ? subParts.join(' · ') : undefined,
    theme: params.resolvedTheme,
  };
}

function computeTripCameraFit(raw: TripCorridorRaw): CameraCommand | null {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const [lon, lat] of raw.geometry) {
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
    minLon = Math.min(minLon, lon);
    maxLon = Math.max(maxLon, lon);
  }
  if (!Number.isFinite(minLat) || !Number.isFinite(maxLat)) return null;
  const centerLat = (minLat + maxLat) * 0.5;
  const centerLon = (minLon + maxLon) * 0.5;
  const latSpan = Math.max(0.08, (maxLat - minLat) * 1.45);
  const lonSpan = Math.max(0.1, (maxLon - minLon) * 1.65);
  const cosLat = Math.max(0.2, Math.cos((centerLat * Math.PI) / 180));
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const usableW = vw > 820 ? Math.max(360, vw - 420) : Math.max(260, vw - 48);
  const usableH = vw > 820 ? Math.max(320, vh - 220) : Math.max(220, vh * 0.45);
  const zLon = Math.log2((usableW * 360) / (lonSpan * 256));
  const zLat = Math.log2((usableH * 180) / ((latSpan / cosLat) * 256));
  const zoom = Math.max(2.6, Math.min(11.5, Math.min(zLon, zLat)));
  return {
    center: [centerLon, centerLat],
    zoom,
    bottomSheetPadding: true,
    nonce: Date.now(),
  };
}

export function useTripAndClip({
  userLocation,
  alertsList,
  units,
  cameraViewRef,
  frames,
  activeFrameIndex,
  isSingleWsr,
  selectedStation,
  selectedMoment,
  selectedElevationDeg,
  view3D,
  satelliteMode,
  windEnabled,
  tempEnabled,
  tempField = 'temp',
  wavesEnabled,
  resolvedTheme,
  onCloseLocationInspector,
  onInspectPoint,
  onFlyToCamera,
  onUserInteractedCamera,
  onSetView3D,
  onStartPlaybackWithPrime,
}: UseTripAndClipOptions) {
  const [measureMode, setMeasureMode] = useState(false);
  const [measurePoints, setMeasurePoints] = useState<MeasurePoint[]>([]);
  const [measurePreview, setMeasurePreview] = useState<MeasurePoint | null>(null);
  const [measureSteering, setMeasureSteering] = useState<SteeringVector | null>(null);
  const [measureSpeedPresetIdx, setMeasureSpeedPresetIdx] = useState(0);

  const [tripOpen, setTripOpen] = useState(false);
  const [tripMinimized, setTripMinimized] = useState(false);
  const [tripOrigin, setTripOrigin] = useState<TripEndpoint | null>(null);
  const [tripDestination, setTripDestination] = useState<TripEndpoint | null>(null);
  const [tripPickingSlot, setTripPickingSlot] = useState<TripPickSlot>(null);
  const [tripDepartOffsetHours, setTripDepartOffsetHours] = useState(0);
  const [tripRaw, setTripRaw] = useState<TripCorridorRaw | null>(null);
  const [tripNowAnchorMs, setTripNowAnchorMs] = useState<number>(() => Date.now());
  const [tripLoading, setTripLoading] = useState(false);
  const [tripError, setTripError] = useState<string | null>(null);
  const [tripActiveWaypointIdx, setTripActiveWaypointIdx] = useState<number | null>(null);
  const [tripCorridorMod, setTripCorridorMod] = useState<
    typeof import('../providers/tripCorridor') | null
  >(null);

  useEffect(() => {
    if (!tripOpen || tripCorridorMod) return undefined;
    let active = true;
    void import('../providers/tripCorridor')
      .then((mod) => {
        if (active) setTripCorridorMod(mod);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [tripOpen, tripCorridorMod]);

  const [clipOpen, setClipOpen] = useState(false);
  const [clipRecording, setClipRecording] = useState(false);
  const mapCaptureRef = useRef<MapCaptureHandle | null>(null);

  const clipHudLiveRef = useRef<Omit<ClipHudState, 'includeHud'>>({
    timeLabel: 'LIVE',
    badgeText: 'LIVE',
    badgeTone: 'live',
    theme: resolvedTheme,
  });

  useEffect(() => {
    clipHudLiveRef.current = buildClipHudSnapshot({
      activeFrame: frames[activeFrameIndex],
      isSingleWsr,
      selectedStation,
      selectedMoment,
      selectedElevationDeg,
      view3D,
      satelliteMode,
      windEnabled,
      tempEnabled,
      tempField,
      wavesEnabled,
      resolvedTheme,
    });
  }, [
    frames,
    activeFrameIndex,
    isSingleWsr,
    selectedStation,
    selectedMoment,
    selectedElevationDeg,
    view3D,
    satelliteMode,
    windEnabled,
    tempEnabled,
    tempField,
    wavesEnabled,
    resolvedTheme,
  ]);

  const fitTripToCamera = useCallback(
    (raw: TripCorridorRaw) => {
      const cmd = computeTripCameraFit(raw);
      if (!cmd) return;
      onUserInteractedCamera();
      onFlyToCamera(cmd);
    },
    [onFlyToCamera, onUserInteractedCamera],
  );

  // Fetch OSRM driving route + batched 48h Open-Meteo forecasts whenever both endpoints are set
  useEffect(() => {
    if (!tripOpen || !tripOrigin || !tripDestination || !tripCorridorMod) return undefined;
    return startTripFetchCycle({
      origin: tripOrigin,
      destination: tripDestination,
      fetcher: tripCorridorMod.fetchTripCorridor,
      setTripLoading,
      setTripError,
      setTripActiveWaypointIdx,
      setTripRaw,
      setTripNowAnchorMs,
      onSuccessFit: fitTripToCamera,
    });
  }, [tripOpen, tripOrigin, tripDestination, tripCorridorMod, fitTripToCamera]);

  const effectiveTripLoading = Boolean(tripOpen && tripOrigin && tripDestination && tripLoading);
  const effectiveTripRaw = tripOrigin && tripDestination ? tripRaw : null;
  const effectiveTripError = tripOrigin && tripDestination ? tripError : null;

  const tripEvaluation = useMemo(() => {
    if (!tripOpen || !effectiveTripRaw || !tripCorridorMod) return null;
    const departMs = tripNowAnchorMs + tripDepartOffsetHours * 3600_000;
    return tripCorridorMod.evaluateTripCorridor(effectiveTripRaw, departMs, alertsList, units);
  }, [
    tripOpen,
    effectiveTripRaw,
    tripCorridorMod,
    tripNowAnchorMs,
    tripDepartOffsetHours,
    alertsList,
    units,
  ]);

  const clearMeasure = useCallback(() => {
    setMeasureMode(false);
    setMeasurePoints([]);
    setMeasurePreview(null);
    setMeasureSteering(null);
  }, []);

  const handleToggleMeasureMode = useCallback(() => {
    setMeasureMode((prev) => {
      if (prev) {
        setMeasurePoints([]);
        setMeasurePreview(null);
        setMeasureSteering(null);
      } else {
        setTripOpen(false);
        setTripPickingSlot(null);
        setClipOpen(false);
        setMeasureSpeedPresetIdx(0);
      }
      return !prev;
    });
  }, []);

  const handleMeasureClick = useCallback((pt: MeasurePoint) => {
    setMeasurePoints((prev) => {
      if (prev.length === 0 || prev.length >= 2) {
        setMeasurePreview(null);
        return [pt];
      }
      setMeasurePreview(null);
      return [prev[0], pt];
    });
  }, []);

  const handleFlipMeasureDirection = useCallback(() => {
    setMeasurePoints((prev) => (prev.length === 2 ? [prev[1], prev[0]] : prev));
  }, []);

  const handleResetMeasure = useCallback(() => {
    setMeasurePoints([]);
    setMeasurePreview(null);
    setMeasureSteering(null);
  }, []);

  const handleCycleMeasureSpeed = useCallback(() => {
    setMeasureSpeedPresetIdx((i) => i + 1);
  }, []);

  const handleToggleTripOpen = useCallback(() => {
    if (tripOpen && tripMinimized) {
      setMeasureMode(false);
      setMeasurePoints([]);
      setMeasurePreview(null);
      setClipOpen(false);
      onCloseLocationInspector();
      setTripMinimized(false);
      return;
    }
    setTripOpen((prev) => {
      const next = !prev;
      if (next) {
        setTripMinimized(false);
        setMeasureMode(false);
        setMeasurePoints([]);
        setMeasurePreview(null);
        setClipOpen(false);
        onCloseLocationInspector();
        setTripNowAnchorMs(Date.now());
        if (!tripOrigin && userLocation) {
          setTripOrigin({
            label: 'My Location',
            lat: userLocation.lat,
            lon: userLocation.lon,
          });
        }
      } else {
        setTripMinimized(false);
        setTripPickingSlot(null);
        setTripActiveWaypointIdx(null);
      }
      return next;
    });
  }, [onCloseLocationInspector, tripMinimized, tripOpen, tripOrigin, userLocation]);

  const handlePlanTripToPoint = useCallback(
    (lat: number, lon: number, label: string) => {
      setMeasureMode(false);
      setMeasurePoints([]);
      setMeasurePreview(null);
      onCloseLocationInspector();
      setTripDestination({ label, lat, lon });
      setTripNowAnchorMs(Date.now());
      if (!tripOrigin && userLocation) {
        setTripOrigin({
          label: 'My Location',
          lat: userLocation.lat,
          lon: userLocation.lon,
        });
        setTripPickingSlot(null);
      } else if (!tripOrigin) {
        setTripPickingSlot('origin');
      }
      setTripMinimized(false);
      setTripOpen(true);
    },
    [onCloseLocationInspector, tripOrigin, userLocation],
  );

  const handleTripMapPick = useCallback(
    (lat: number, lon: number) => {
      const label = `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;
      if (tripPickingSlot === 'origin') {
        setTripOrigin({ label, lat, lon });
        setTripPickingSlot(tripDestination ? null : 'destination');
      } else if (tripPickingSlot === 'destination') {
        setTripDestination({ label, lat, lon });
        setTripPickingSlot(null);
      }
    },
    [tripPickingSlot, tripDestination],
  );

  const handleSwapTripEndpoints = useCallback(() => {
    setTripOrigin(tripDestination);
    setTripDestination(tripOrigin);
  }, [tripOrigin, tripDestination]);

  const handleMinimizeTrip = useCallback(() => {
    setTripPickingSlot(null);
    setTripMinimized(true);
  }, []);

  const handleRestoreTrip = useCallback(() => {
    onCloseLocationInspector();
    setTripMinimized(false);
  }, [onCloseLocationInspector]);

  const handleClearActiveWaypoint = useCallback(() => {
    setTripActiveWaypointIdx(null);
  }, []);

  const handleSelectTripWaypoint = useCallback(
    (wp: TripWaypointForecast) => {
      const isClosing = tripActiveWaypointIdx === wp.index;
      setTripActiveWaypointIdx(isClosing ? null : wp.index);
      if (isClosing) return;
      onUserInteractedCamera();
      onFlyToCamera({
        center: [wp.lon, wp.lat],
        zoom: Math.max(6.8, cameraViewRef.current.zoom),
        bottomSheetPadding: !tripMinimized,
        nonce: Date.now(),
      });
    },
    [cameraViewRef, onFlyToCamera, onUserInteractedCamera, tripActiveWaypointIdx, tripMinimized],
  );

  const handleSelectMapTripWaypoint = useCallback(
    (wp: TripWaypointForecast) => {
      onCloseLocationInspector();
      setTripActiveWaypointIdx(wp.index);
      onUserInteractedCamera();
      onFlyToCamera({
        center: [wp.lon, wp.lat],
        zoom: Math.max(6.8, cameraViewRef.current.zoom),
        bottomSheetPadding: !tripMinimized,
        nonce: Date.now(),
      });
    },
    [cameraViewRef, onCloseLocationInspector, onFlyToCamera, onUserInteractedCamera, tripMinimized],
  );

  const handleInspectTripWaypointWeather = useCallback(
    (wp: TripWaypointForecast) => {
      setTripMinimized(true);
      setTripPickingSlot(null);
      setTripActiveWaypointIdx(wp.index);
      onInspectPoint(wp.lat, wp.lon, wp.label, null, null, wp.arrivalMs);
    },
    [onInspectPoint],
  );

  const handleCloseTrip = useCallback(() => {
    setTripOpen(false);
    setTripMinimized(false);
    setTripPickingSlot(null);
    setTripActiveWaypointIdx(null);
  }, []);

  const handleToggleClipOpen = useCallback(() => {
    setClipOpen((prev) => {
      const next = !prev;
      if (next) {
        setMeasureMode(false);
        setMeasurePoints([]);
        setMeasurePreview(null);
        setTripOpen(false);
        setTripPickingSlot(null);
        onCloseLocationInspector();
      }
      return next;
    });
  }, [onCloseLocationInspector]);

  const handleBeforeStartClip = useCallback(
    (mode: ClipMode) => {
      if (mode === 'orbit') {
        onSetView3D(true);
      }
      if (mode === 'loop' || mode === 'orbit') {
        onStartPlaybackWithPrime();
      }
    },
    [onSetView3D, onStartPlaybackWithPrime],
  );

  const getClipHudState = useCallback(
    (includeHud: boolean): ClipHudState => ({
      ...clipHudLiveRef.current,
      includeHud,
    }),
    [],
  );

  const dismissTripAndClip = useCallback(() => {
    if (tripOpen && !tripMinimized) {
      setTripMinimized(true);
      setTripPickingSlot(null);
    }
    if (clipOpen) {
      setClipOpen(false);
    }
  }, [tripOpen, tripMinimized, clipOpen]);

  const measureSpeedOptions = useMemo(
    () => buildMeasureSpeedOptions(measureSteering, units),
    [measureSteering, units],
  );
  const activeMeasureSpeed =
    measureSpeedOptions[measureSpeedPresetIdx % measureSpeedOptions.length];

  return {
    measureMode,
    measurePoints,
    measurePreview,
    setMeasurePreview,
    setMeasureSteering,
    activeMeasureSpeed,
    clearMeasure,
    handleToggleMeasureMode,
    handleMeasureClick,
    handleFlipMeasureDirection,
    handleResetMeasure,
    handleCycleMeasureSpeed,
    tripOpen,
    tripMinimized,
    tripOrigin,
    setTripOrigin,
    tripDestination,
    setTripDestination,
    tripPickingSlot,
    setTripPickingSlot,
    tripDepartOffsetHours,
    setTripDepartOffsetHours,
    tripRaw: effectiveTripRaw,
    tripLoading: effectiveTripLoading,
    tripError: effectiveTripError,
    tripActiveWaypointIdx,
    tripEvaluation,
    fitTripToCamera,
    handleToggleTripOpen,
    handlePlanTripToPoint,
    handleTripMapPick,
    handleSwapTripEndpoints,
    handleMinimizeTrip,
    handleRestoreTrip,
    handleClearActiveWaypoint,
    handleSelectTripWaypoint,
    handleSelectMapTripWaypoint,
    handleInspectTripWaypointWeather,
    handleCloseTrip,
    clipOpen,
    setClipOpen,
    clipRecording,
    setClipRecording,
    mapCaptureRef,
    getClipHudState,
    handleToggleClipOpen,
    handleBeforeStartClip,
    dismissTripAndClip,
  };
}
