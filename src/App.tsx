import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Compass, X, Zap } from 'lucide-react';
import { AlertCenterPanel } from './components/AlertCenterPanel';
import { AlertDialog } from './components/AlertDialog';
import { CrossSectionPanel } from './components/CrossSectionPanel';
import { DarkSkyBanner } from './components/DarkSkyBanner';
import { InstallBanner } from './components/InstallBanner';
import { LocationDrawer } from './components/LocationDrawer';
import { MeasureBar } from './components/MeasureBar';
import { ProDock } from './components/ProDock';
import { createDualPaneSyncBus, SplitRadarPane } from './components/SplitRadarPane';
import { hasOpenBlockingOverlay } from './utils/a11y';
import { StormCellCard } from './components/StormCellCard';
import { StormClipPanel } from './components/StormClipPanel';
import { TelemetryBar } from './components/TelemetryBar';
import { TimelineDock } from './components/TimelineDock';
import { TopBar } from './components/TopBar';
import { TripPlannerPanel, type TripPickSlot } from './components/TripPlannerPanel';
import { FALLBACK_STATIONS, loadRadarStations } from './data/stations';
import { detectViewportRegion, getUnifiedAgencySubtitle } from './data/regions';
import { BASEMAP_ORDER } from './map/basemap';
import { RadarMap, type CameraCommand } from './map/RadarMap';
import { findStrongestStormBaseline } from './nexrad/crossSection';
import { getUniqueElevations } from './nexrad/level2Parser';
import type { WorkerRequest, WorkerResponse } from './nexrad/level2Worker';
import type { Level2ScanRef } from './nexrad/s3Client';
import {
  fetchAllActiveAlerts,
  fetchLocalStormReports,
  fetchSpcDay1Outlook,
  findAlertsAtPoint,
} from './providers/alerts';
import {
  buildWatchedPlaces,
  dispatchNewWatchdogAlerts,
  evaluateAllWatchedPlaces,
  loadWatchdogLog,
  loadWatchdogRules,
  persistWatchdogLog,
  persistWatchdogRules,
  pickHeadlineAlert,
  syncBackgroundPushIfActive,
  syncWatchdogToServiceWorker,
  type WatchedPlaceStatus,
} from './providers/alertWatchdog';
import {
  initErrorTelemetry,
  isTelemetryEnabled,
  setTelemetryEnabled,
} from './providers/telemetry';
import { clearEchoTopsCache } from './providers/echoTops';
import { clearBaricGlmCache } from './providers/lightning';
import {
  SATELLITE_MODE_ORDER,
  SATELLITE_PRO_MODES,
  clearBaricSatCache,
  type ActiveSatelliteMode,
} from './providers/satellite';
import { computePrecipEta } from './providers/precipEta';
import {
  computeSrvStormMotionAt,
  onSteeringUpdated,
  setSharedStormTracks,
  type SteeringVector,
} from './providers/steeringFlow';
import { formatWindCompass } from './providers/wind';
import { fetchNexradStormTracks } from './providers/stormTracks';
import {
  buildForecastFrames,
  buildInitialTimeline,
  fetchHrrrMetadata,
  fetchJmaTargetTimes,
  fetchRadarTimeline,
  fetchRainViewerFrames,
  hasRainViewerManifest,
  type HrrrRunMeta,
} from './providers/registry';
import { clearBaricTileCache, onTileFieldCached } from './providers/tileHarmonizer';
import { evaluateTripCorridor, fetchTripCorridor } from './providers/tripCorridor';
import { fetchPointWeather } from './providers/weather';
import {
  findMatchingSavedLocation,
  loadSavedLocations,
  removeSavedLocationFromList,
  toggleSavedLocationInList,
} from './utils/savedLocations';
import {
  copyTextToClipboard,
  parseUrlHash,
  serializeUrlHash,
  type CameraView,
  type ParsedUrlState,
} from './utils/urlState';
import type { ClipHudState, ClipMode, MapCaptureHandle } from './utils/stormClipExporter';
import type {
  AlertWatchdogRules,
  BasemapStyle,
  ColorSchemePreference,
  CompositeMode,
  CrossSectionBaseline,
  CursorTelemetry,
  Level2Volume,
  MeasurePoint,
  OverlayState,
  PaletteId,
  PointWeather,
  RadarQualityState,
  RadarStation,
  RegionPreset,
  ResolvedTheme,
  SatelliteMode,
  SavedLocation,
  SearchResult,
  SingleSiteProduct,
  StormCellAttribute,
  StormMotionVector,
  StormTracksBundle,
  TdwrProduct,
  TimelineFrame,
  TripCorridorRaw,
  TripEndpoint,
  TripWaypointForecast,
  UnitsSystem,
  WatchdogLogEntry,
  WeatherAlertFeature,
  WindAltitude,
} from './types/radar';

const SCHEME_KEY = 'baric:color-scheme';
const BASEMAP_KEY = 'baric:basemap';
const LEGACY_SCHEME_KEYS = ['oktas:color-scheme', 'radome:color-scheme'] as const;
const LOCATION_KEY = 'baric:user-location';
const LEGACY_LOCATION_KEYS = ['oktas:user-location', 'radome:user-location'] as const;

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

function isRunningStandalone(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.matchMedia?.('(display-mode: window-controls-overlay)').matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  );
}

function readSavedLocation(): { lat: number; lon: number } | null {
  try {
    const raw =
      localStorage.getItem(LOCATION_KEY) ??
      localStorage.getItem(LEGACY_LOCATION_KEYS[0]) ??
      localStorage.getItem(LEGACY_LOCATION_KEYS[1]);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { lat?: number; lon?: number };
    if (
      typeof parsed.lat === 'number' &&
      typeof parsed.lon === 'number' &&
      Number.isFinite(parsed.lat) &&
      Number.isFinite(parsed.lon) &&
      Math.abs(parsed.lat) <= 85 &&
      Math.abs(parsed.lon) <= 180
    ) {
      return { lat: parsed.lat, lon: parsed.lon };
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function readInitialColorScheme(): ColorSchemePreference {
  try {
    const saved =
      localStorage.getItem(SCHEME_KEY) ??
      localStorage.getItem(LEGACY_SCHEME_KEYS[0]) ??
      localStorage.getItem(LEGACY_SCHEME_KEYS[1]);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // Ignore restricted storage
  }
  return 'system';
}

function readInitialBasemap(): BasemapStyle {
  try {
    const saved = localStorage.getItem(BASEMAP_KEY);
    if (saved === 'vector' || saved === 'satellite' || saved === 'night' || saved === 'earth') {
      return saved;
    }
  } catch {
    // Ignore restricted storage
  }
  return 'vector';
}

function getSystemPrefersDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
}

function isCompactViewport(): boolean {
  return window.matchMedia?.('(max-width: 820px)').matches ?? false;
}

function firstGeoPoint(geom: GeoJSON.Geometry): [number, number] | null {
  if (!geom) return null;
  if (geom.type === 'Point') return [geom.coordinates[0], geom.coordinates[1]];
  if (geom.type === 'Polygon') {
    const pt = geom.coordinates[0]?.[0];
    return pt ? [pt[0], pt[1]] : null;
  }
  if (geom.type === 'MultiPolygon') {
    const pt = geom.coordinates[0]?.[0]?.[0];
    return pt ? [pt[0], pt[1]] : null;
  }
  if (geom.type === 'LineString') {
    const pt = geom.coordinates[0];
    return pt ? [pt[0], pt[1]] : null;
  }
  return null;
}

function alertMatchesRegion(alert: WeatherAlertFeature, regionId: string): boolean {
  if (regionId === 'global') return true;
  const pt = firstGeoPoint(alert.geometry);
  if (!pt) return regionId === 'north-america';
  const [lon, lat] = pt;
  switch (regionId) {
    case 'europe':
      return lon >= -25 && lon <= 45 && lat >= 34 && lat <= 75;
    case 'japan':
      return lon >= 118 && lon <= 156 && lat >= 18 && lat <= 50;
    case 'alaska':
      return lon <= -129 && lat >= 51;
    case 'hawaii':
      return lon >= -163 && lon <= -153 && lat >= 17 && lat <= 24;
    case 'caribbean':
      return lon >= -76 && lon <= -59 && lat >= 12 && lat <= 23;
    case 'canada':
      return (
        alert.senderName.toLowerCase().includes('canada') ||
        alert.senderName.toLowerCase().includes('eccc') ||
        (lon >= -142 && lon <= -50 && lat >= 49)
      );
    case 'us-conus':
      return lon >= -128 && lon <= -64 && lat >= 23 && lat <= 50;
    case 'north-america':
    default:
      return lon <= -45 && lat >= 10;
  }
}

export function App() {
  // Appearance & theme (per modern-web-guidance/dark-mode-toggle)
  const [colorSchemePref, setColorSchemePref] = useState<ColorSchemePreference>(
    readInitialColorScheme,
  );
  const [systemDark, setSystemDark] = useState<boolean>(getSystemPrefersDark);
  const resolvedTheme: ResolvedTheme =
    colorSchemePref === 'system' ? (systemDark ? 'dark' : 'light') : colorSchemePref;

  // Parse shareable deep-link URL hash once on initial boot
  const [initialUrl] = useState<ParsedUrlState>(() => parseUrlHash(window.location.hash));
  const [basemap, setBasemap] = useState<BasemapStyle>(
    () => initialUrl.basemap ?? readInitialBasemap(),
  );

  // Browser-based location identification (restores last known position immediately & refreshes live)
  const [initialSavedLoc] = useState<{ lat: number; lon: number } | null>(readSavedLocation);

  // Initial camera priority: URL #map -> URL #dome (if in fallback stations) -> URL #pin -> saved location -> N. America
  const [initialCamera] = useState<CameraView>(() => {
    if (initialUrl.map) return initialUrl.map;
    if (initialUrl.domeId) {
      const st = FALLBACK_STATIONS.find((s) => s.id === initialUrl.domeId);
      if (st) {
        return {
          center: [st.lon, st.lat],
          zoom: st.stationType === 'TDWR' ? 8.1 : 6.7,
        };
      }
    }
    if (initialUrl.pin) {
      return { center: [initialUrl.pin.lon, initialUrl.pin.lat], zoom: 7.4 };
    }
    if (initialSavedLoc) {
      return { center: [initialSavedLoc.lon, initialSavedLoc.lat], zoom: 6.2 };
    }
    return { center: [-96.5, 42.5], zoom: 3.7 };
  });

  // Core UI & Radar State
  const [view3D, setView3D] = useState<boolean>(initialUrl.view3D ?? false);
  const [terrainExaggeration, setTerrainExaggeration] = useState<number>(
    initialUrl.terrainExaggeration ?? 1.35,
  );
  const [buildings3D, setBuildings3D] = useState<boolean>(initialUrl.buildings3D ?? true);
  const [stormRelief3D, setStormRelief3D] = useState<boolean>(
    initialUrl.stormRelief3D ?? true,
  );
  const [estimatedRelief3D, setEstimatedRelief3D] = useState<boolean>(
    initialUrl.estimatedRelief3D ?? false,
  );
  const [proMode, setProMode] = useState<boolean>(initialUrl.proMode ?? false);
  const [proPanelOpen, setProPanelOpen] = useState<boolean>(() => {
    if (!(initialUrl.proMode ?? false)) return false;
    // On phones, deep-linked single-site views show the unobstructed radar immediately with the quick pill
    if (initialUrl.domeId && isCompactViewport()) return false;
    return true;
  });
  const [units, setUnits] = useState<UnitsSystem>('imperial');
  const [compositeMode, setCompositeMode] = useState<CompositeMode>(
    initialUrl.compositeMode ?? 'unified',
  );
  const [winterPrecip, setWinterPrecip] = useState<boolean>(
    initialUrl.winterPrecip ?? true,
  );
  const [palette, setPalette] = useState<PaletteId>(initialUrl.palette ?? 'atmospheric');
  const [radarOpacity, setRadarOpacity] = useState(0.85);
  const [cloudOpacity, setCloudOpacity] = useState(1.0);
  const [smoothRadar, setSmoothRadar] = useState(true);
  const [activeRegionId, setActiveRegionId] = useState<string>(() => {
    if (initialUrl.compositeMode === 'europe-beta') return 'europe';
    if (initialUrl.compositeMode === 'japan-jma') return 'japan';
    return detectViewportRegion(initialCamera.center, initialCamera.zoom);
  });
  const [cameraCommand, setCameraCommand] = useState<CameraCommand | null>(null);
  const [cameraView, setCameraView] = useState<CameraView>(initialCamera);
  const cameraViewRef = useRef<CameraView>(initialCamera);

  const [userLocation, setUserLocation] = useState<{ lat: number; lon: number } | null>(
    initialSavedLoc,
  );
  const [locating, setLocating] = useState(false);
  // Deep-linked URLs take camera precedence over automatic startup geolocation
  const userInteractedCameraRef = useRef(initialUrl.hasCameraOverride);
  const urlDirtyRef = useRef(initialUrl.hasAnyParam);
  const pendingDeepLinkDomeRef = useRef<{
    id: string;
    moment: SingleSiteProduct;
    tiltDeg: number | null;
    tdwrProduct: TdwrProduct;
    hasExplicitMap: boolean;
  } | null>(
    initialUrl.domeId
      ? {
          id: initialUrl.domeId,
          moment: initialUrl.moment ?? 'REF',
          tiltDeg: initialUrl.tiltDeg ?? null,
          tdwrProduct: initialUrl.tdwrProduct ?? 'bref1',
          hasExplicitMap: Boolean(initialUrl.map),
        }
      : null,
  );
  const pendingDeepLinkTiltRef = useRef<number | null>(
    initialUrl.domeId && initialUrl.tiltDeg != null ? initialUrl.tiltDeg : null,
  );

  // Timeline animation — initialized synchronously so live radar fetches at t=0ms!
  const [observedFrames, setObservedFrames] = useState<TimelineFrame[]>(() =>
    buildInitialTimeline(10),
  );
  const [futureEnabled, setFutureEnabled] = useState<boolean>(
    initialUrl.futureEnabled ?? false,
  );
  const [hrrrMeta, setHrrrMeta] = useState<HrrrRunMeta | null>(null);
  const frames = useMemo(
    () =>
      futureEnabled
        ? [...observedFrames, ...buildForecastFrames(observedFrames, hrrrMeta)]
        : observedFrames,
    [observedFrames, futureEnabled, hrrrMeta],
  );
  const liveFrameIndex = Math.max(0, observedFrames.length - 1);

  const [activeFrameIndex, setActiveFrameIndex] = useState(9);
  const [isPlaying, setIsPlaying] = useState(false);
  const [loopPrimed, setLoopPrimed] = useState<boolean>(initialUrl.futureEnabled ?? false);
  const [canadaLoopPrimed, setCanadaLoopPrimed] = useState(false);
  const [radarQuality, setRadarQuality] = useState<RadarQualityState>('loading');
  const [readyFrames, setReadyFrames] = useState<number[]>([]);
  const [speed, setSpeed] = useState<number>(1);
  const [timelineLoading, setTimelineLoading] = useState(false);

  // WebGL Wind Streamlines, Live Baric Isobars & Custom GPU Radar Shader FX
  const [windEnabled, setWindEnabled] = useState<boolean>(initialUrl.windEnabled ?? false);
  const [windAltitude, setWindAltitude] = useState<WindAltitude>(
    initialUrl.windAltitude ?? '10m',
  );
  const [isobarsEnabled, setIsobarsEnabled] = useState<boolean>(
    initialUrl.isobarsEnabled ?? false,
  );
  const [liquidFlow, setLiquidFlow] = useState<boolean>(initialUrl.liquidFlow ?? true);
  const [minDbz, setMinDbz] = useState<number>(initialUrl.minDbz ?? 0);
  const [stormBloom, setStormBloom] = useState<boolean>(initialUrl.stormBloom ?? false);

  // Overlays
  const [overlays, setOverlays] = useState<OverlayState>({
    satellite: initialUrl.satellite ?? 'off',
    nwsAlerts: initialUrl.nwsAlerts ?? true,
    spcOutlook: initialUrl.spcOutlook ?? false,
    stormReports: initialUrl.stormReports ?? false,
    stormTracks: initialUrl.stormTracks ?? false,
    lightning: initialUrl.lightning ?? false,
    radarDomes: initialUrl.radarDomes ?? true,
    rangeRings: initialUrl.rangeRings ?? true,
  });

  // Live datasets
  const [stations, setStations] = useState<RadarStation[]>(FALLBACK_STATIONS);
  const [alertsList, setAlertsList] = useState<WeatherAlertFeature[]>([]);
  const [alertsGeoJson, setAlertsGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [spcGeoJson, setSpcGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [lsrGeoJson, setLsrGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [stormTracksBundle, setStormTracksBundle] = useState<StormTracksBundle | null>(null);
  const [selectedStormCell, setSelectedStormCell] = useState<StormCellAttribute | null>(null);
  const [lightningBucket, setLightningBucket] = useState<number>(() =>
    Math.floor(Date.now() / 120_000),
  );
  const [satelliteBucket, setSatelliteBucket] = useState<number>(() =>
    Math.floor(Date.now() / 600_000),
  );
  const lastSatModeRef = useRef<ActiveSatelliteMode>(
    initialUrl.satellite && initialUrl.satellite !== 'off'
      ? initialUrl.satellite
      : 'clouds',
  );

  // Pro Single-Site State (WSR-88D Level II Progressive Loop Worker + FAA TDWR)
  const [selectedStation, setSelectedStation] = useState<RadarStation | null>(null);
  const [level2Scans, setLevel2Scans] = useState<Level2ScanRef[]>([]);
  const [level2Volumes, setLevel2Volumes] = useState<Record<string, Level2Volume>>({});
  const [level2ActiveIndex, setLevel2ActiveIndex] = useState<number>(0);
  const [level2LoadingScanKey, setLevel2LoadingScanKey] = useState<string | null>(null);
  const [level2Status, setLevel2Status] = useState<string | null>(null);
  const [level2Error, setLevel2Error] = useState<string | null>(null);
  const [selectedMoment, setSelectedMoment] = useState<SingleSiteProduct>(
    initialUrl.moment ?? 'REF',
  );
  const [selectedElevationDeg, setSelectedElevationDeg] = useState<number>(
    initialUrl.tiltDeg ?? 0.5,
  );
  const [splitView, setSplitView] = useState<boolean>(initialUrl.splitView ?? false);
  const [secondaryMoment, setSecondaryMoment] = useState<SingleSiteProduct>(
    initialUrl.secondaryMoment ?? (initialUrl.moment === 'VEL' || initialUrl.moment === 'SRV' ? 'REF' : 'VEL'),
  );
  const [stormMotion, setStormMotion] = useState<StormMotionVector>({
    fromDeg: 245,
    speedKt: 30,
    source: 'default',
  });
  const [rhiMode, setRhiMode] = useState<boolean>(false);
  const [rhiPoints, setRhiPoints] = useState<MeasurePoint[]>([]);
  const [rhiPreview, setRhiPreview] = useState<MeasurePoint | null>(null);
  const [rhiBaseline, setRhiBaseline] = useState<CrossSectionBaseline | null>(null);
  const [rhiMoment, setRhiMoment] = useState<SingleSiteProduct>('REF');
  const [rhiHoverCoord, setRhiHoverCoord] = useState<MeasurePoint | null>(null);
  const [volumetric3D, setVolumetric3D] = useState<boolean>(
    initialUrl.volumetric3D ?? false,
  );
  const [volCutoffDbz, setVolCutoffDbz] = useState<number>(
    initialUrl.volCutoffDbz ?? 15,
  );
  const [volExaggeration, setVolExaggeration] = useState<number>(
    initialUrl.volExaggeration ?? 2.2,
  );
  const [volDensity, setVolDensity] = useState<number>(initialUrl.volDensity ?? 1.1);
  const vol3dAutoEnabled3DRef = useRef(false);
  const dualPaneSyncBusRef = useRef(createDualPaneSyncBus());
  const [tdwrProduct, setTdwrProduct] = useState<TdwrProduct>(
    initialUrl.tdwrProduct ?? 'bref1',
  );

  const isSingleWsr =
    proMode && selectedStation !== null && selectedStation.stationType === 'WSR-88D';
  const splitViewActive = isSingleWsr && splitView;

  const level2Volume = useMemo<Level2Volume | null>(() => {
    const activeScan = level2Scans[level2ActiveIndex];
    if (activeScan && level2Volumes[activeScan.key]) {
      return level2Volumes[activeScan.key];
    }
    for (let i = level2Scans.length - 1; i >= 0; i--) {
      const vol = level2Volumes[level2Scans[i].key];
      if (vol) return vol;
    }
    return null;
  }, [level2Scans, level2ActiveIndex, level2Volumes]);

  const level2ReadyIndices = useMemo<number[]>(() => {
    const ready: number[] = [];
    for (let i = 0; i < level2Scans.length; i++) {
      if (level2Volumes[level2Scans[i].key]) ready.push(i);
    }
    return ready;
  }, [level2Scans, level2Volumes]);

  // Interactive Location Drawer, Saved Places, Measure Tool, Alert Dialog, Cursor Telemetry
  const [selectedPin, setSelectedPin] = useState<{ lat: number; lon: number } | null>(
    initialUrl.pin ?? null,
  );
  const [savedLocations, setSavedLocations] = useState<SavedLocation[]>(loadSavedLocations);
  const [radarCacheTick, setRadarCacheTick] = useState(0);
  const [measureMode, setMeasureMode] = useState(false);
  const [measurePoints, setMeasurePoints] = useState<MeasurePoint[]>([]);
  const [measurePreview, setMeasurePreview] = useState<MeasurePoint | null>(null);
  const [measureSteering, setMeasureSteering] = useState<SteeringVector | null>(null);
  const [steeringTick, setSteeringTick] = useState(0);
  // Presets: [0 = live storm steering when available, then 35 mph / 50 mph / 20 mph]
  const [measureSpeedPresetIdx, setMeasureSpeedPresetIdx] = useState(0);
  // Time-Shifted Trip / Commute Corridor Weather Planner
  const [tripOpen, setTripOpen] = useState(false);
  const [tripOrigin, setTripOrigin] = useState<TripEndpoint | null>(null);
  const [tripDestination, setTripDestination] = useState<TripEndpoint | null>(null);
  const [tripPickingSlot, setTripPickingSlot] = useState<TripPickSlot>(null);
  const [tripDepartOffsetHours, setTripDepartOffsetHours] = useState(0);
  const [tripRaw, setTripRaw] = useState<TripCorridorRaw | null>(null);
  const [tripNowAnchorMs, setTripNowAnchorMs] = useState<number>(() => Date.now());
  const [tripLoading, setTripLoading] = useState(false);
  const [tripError, setTripError] = useState<string | null>(null);
  const [tripActiveWaypointIdx, setTripActiveWaypointIdx] = useState<number | null>(null);
  // One-Tap 3D Storm Clip Exporter
  const [clipOpen, setClipOpen] = useState(false);
  const [clipRecording, setClipRecording] = useState(false);
  const mapCaptureRef = useRef<MapCaptureHandle | null>(null);
  const [pointWeather, setPointWeather] = useState<PointWeather | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [activeAlert, setActiveAlert] = useState<WeatherAlertFeature | null>(null);
  const [alertRules, setAlertRules] = useState<AlertWatchdogRules>(loadWatchdogRules);
  const [alertCenterOpen, setAlertCenterOpen] = useState(false);
  const [watchedStatuses, setWatchedStatuses] = useState<WatchedPlaceStatus[]>([]);
  const [watchdogChecking, setWatchdogChecking] = useState(false);
  const [alertLog, setAlertLog] = useState<WatchdogLogEntry[]>(loadWatchdogLog);
  const [dismissedBannerKey, setDismissedBannerKey] = useState<string | null>(null);
  const [watchdogRefreshNonce, setWatchdogRefreshNonce] = useState(0);
  const [telemetryEnabled, setTelemetryEnabledState] = useState<boolean>(isTelemetryEnabled);
  const [telemetry, setTelemetry] = useState<CursorTelemetry | null>(null);
  const [basemapLoading, setBasemapLoading] = useState(false);
  const [isStandalonePwa, setIsStandalonePwa] = useState<boolean>(isRunningStandalone);
  const [installPromptEvent, setInstallPromptEvent] =
    useState<BeforeInstallPromptEvent | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const pointWeatherReqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const level2InitialScanKeyRef = useRef<string | undefined>(undefined);
  const level2ScansRef = useRef<Level2ScanRef[]>([]);
  level2ScansRef.current = level2Scans;
  const level2VolumesRef = useRef<Record<string, Level2Volume>>({});
  level2VolumesRef.current = level2Volumes;
  const pageVisibleRef = useRef(true);
  const proModeRef = useRef(proMode);
  proModeRef.current = proMode;
  const futureEnabledRef = useRef(futureEnabled);
  futureEnabledRef.current = futureEnabled;
  const stormTracksEnabledRef = useRef(overlays.stormTracks);
  stormTracksEnabledRef.current = overlays.stormTracks;
  const lightningEnabledRef = useRef(overlays.lightning);
  lightningEnabledRef.current = overlays.lightning;
  const satelliteModeRef = useRef(overlays.satellite);
  satelliteModeRef.current = overlays.satellite;

  // Sync <meta name="color-scheme">, <meta name="theme-color">, localStorage & cross-tab storage
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) {
      meta.content = colorSchemePref === 'system' ? 'light dark' : colorSchemePref;
    }
    const themeColor = resolvedTheme === 'dark' ? '#060d1a' : '#f4f7fb';
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((el) => {
      el.content = themeColor;
    });
    try {
      if (colorSchemePref === 'system') localStorage.removeItem(SCHEME_KEY);
      else localStorage.setItem(SCHEME_KEY, colorSchemePref);
    } catch {
      // Ignore storage failures
    }
  }, [colorSchemePref, resolvedTheme]);

  // Persist basemap selection cleanly across visits
  useEffect(() => {
    try {
      if (basemap === 'vector') localStorage.removeItem(BASEMAP_KEY);
      else localStorage.setItem(BASEMAP_KEY, basemap);
    } catch {
      // Ignore storage failures
    }
  }, [basemap]);

  const handleCycleBasemap = useCallback(() => {
    setBasemap((cur) => {
      const idx = BASEMAP_ORDER.indexOf(cur);
      return BASEMAP_ORDER[(idx + 1) % BASEMAP_ORDER.length];
    });
  }, []);

  // Capture browser PWA install prompt so a compact top-bar button triggers Chrome's
  // native Richer Install bottom sheet on tap without putting a floating banner over the map.
  useEffect(() => {
    const onBeforeInstall = (ev: Event) => {
      ev.preventDefault();
      setInstallPromptEvent(ev as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstallPromptEvent(null);
      setIsStandalonePwa(true);
    };
    const standaloneMq = window.matchMedia?.('(display-mode: standalone)');
    const onDisplayModeChange = () => setIsStandalonePwa(isRunningStandalone());

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    standaloneMq?.addEventListener('change', onDisplayModeChange);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
      standaloneMq?.removeEventListener('change', onDisplayModeChange);
    };
  }, []);

  const handleInstallPwa = useCallback(async () => {
    if (!installPromptEvent) return;
    try {
      await installPromptEvent.prompt();
      const choice = await installPromptEvent.userChoice;
      if (choice.outcome === 'accepted') {
        setInstallPromptEvent(null);
      }
    } catch {
      // Ignore cancelled prompt
    }
  }, [installPromptEvent]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pointWeatherReqIdRef.current++;
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onMqChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq?.addEventListener('change', onMqChange);

    const onStorage = (e: StorageEvent) => {
      if (e.key === SCHEME_KEY) {
        if (e.newValue === 'dark' || e.newValue === 'light') {
          setColorSchemePref(e.newValue);
        } else {
          setColorSchemePref('system');
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      mq?.removeEventListener('change', onMqChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Battery-friendly visibility tracking (per modern-web-guidance/efficient-background-processing)
  useEffect(() => {
    const onVis = () => {
      pageVisibleRef.current = !document.hidden;
      workerRef.current?.postMessage({
        type: 'set-paused',
        paused: document.hidden || !proModeRef.current,
      } satisfies WorkerRequest);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    workerRef.current?.postMessage({
      type: 'set-paused',
      paused: document.hidden || !proMode,
    } satisfies WorkerRequest);
  }, [proMode]);

  // Load timeline + live radar stations + live NWS alerts
  const refreshLiveFeeds = useCallback(async (clearCache = false) => {
    if (clearCache) {
      setTimelineLoading(true);
      clearBaricTileCache();
      clearEchoTopsCache();
      clearBaricGlmCache();
      clearBaricSatCache();
    }
    if (lightningEnabledRef.current || clearCache) {
      setLightningBucket(Math.floor(Date.now() / 120_000));
    }
    if (satelliteModeRef.current !== 'off' || clearCache) {
      setSatelliteBucket(Math.floor(Date.now() / 600_000));
    }
    if (stormTracksEnabledRef.current) {
      fetchNexradStormTracks()
        .then((bundle) => {
          setStormTracksBundle(bundle);
          setSelectedStormCell((prev) => (prev ? bundle.cellsById[prev.id] ?? null : null));
        })
        .catch(() => {});
    }
    try {
      const nextFrames = await fetchRadarTimeline(10);
      if (!mountedRef.current) return;
      setObservedFrames(nextFrames);
      setActiveFrameIndex((prev) =>
        clearCache ? nextFrames.length - 1 : Math.min(prev, nextFrames.length - 1),
      );
      if (futureEnabledRef.current) {
        fetchHrrrMetadata()
          .then((m) => {
            if (mountedRef.current && m) setHrrrMeta(m);
          })
          .catch(() => {});
      }
    } catch {
      // Keep current timeline frames if refresh temporarily fails
    } finally {
      if (clearCache && mountedRef.current) setTimelineLoading(false);
    }
    fetchAllActiveAlerts()
      .then((bundle) => {
        if (!mountedRef.current) return;
        setAlertsList(bundle.alerts);
        setAlertsGeoJson(bundle.geojson);
      })
      .catch(() => {
        // Silently degrade if alert feeds are temporarily unavailable
      });
    void fetchJmaTargetTimes(clearCache).catch(() => {});
    if (hasRainViewerManifest()) {
      void fetchRainViewerFrames(clearCache).catch(() => {});
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Load multi-agency alerts (US NWS + Canada ECCC + MET Norway) & stations in parallel
    loadRadarStations()
      .then((next) => {
        if (!cancelled) setStations(next);
      })
      .catch(() => {});
    fetchAllActiveAlerts()
      .then((bundle) => {
        if (cancelled) return;
        setAlertsList(bundle.alerts);
        setAlertsGeoJson(bundle.geojson);
      })
      .catch(() => {});

    // Sync exact NOAA OpenGeo timestamps (~145ms over HTTP/2!)
    fetchRadarTimeline(10)
      .then((nextFrames) => {
        if (!cancelled) setObservedFrames(nextFrames);
      })
      .catch(() => {});

    // Automatic browser-based location identification on startup
    if (navigator.geolocation) {
      setLocating(true);
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (cancelled) return;
          setLocating(false);
          const lat = pos.coords.latitude;
          const lon = pos.coords.longitude;
          if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
            return;
          }
          const loc = { lat, lon };
          setUserLocation(loc);
          try {
            localStorage.setItem(LOCATION_KEY, JSON.stringify(loc));
          } catch {
            // Ignore storage errors
          }
          // Fly smoothly to user's metro area if they haven't already navigated elsewhere
          if (!userInteractedCameraRef.current) {
            setCameraCommand({
              center: [loc.lon, loc.lat],
              zoom: 6.4,
              nonce: Date.now(),
            });
          }
        },
        () => {
          if (!cancelled) setLocating(false);
        },
        { enableHighAccuracy: false, maximumAge: 300000, timeout: 8000 },
      );
    }

    // Jittered 5–6 minute refresh timer (prevents thunder-herding upstream NOAA/NWS servers)
    let refreshTimer: number | null = null;
    const scheduleRefresh = () => {
      const jitterMs = Math.floor(Math.random() * 60_000);
      refreshTimer = window.setTimeout(() => {
        if (pageVisibleRef.current) void refreshLiveFeeds(false);
        scheduleRefresh();
      }, 5 * 60 * 1000 + jitterMs);
    };
    scheduleRefresh();
    return () => {
      cancelled = true;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
    };
  }, [refreshLiveFeeds]);

  // Fetch HRRR model init timestamp lazily whenever Future Radar is turned on
  useEffect(() => {
    if (!futureEnabled || hrrrMeta) return;
    let cancelled = false;
    fetchHrrrMetadata()
      .then((m) => {
        if (!cancelled && m) setHrrrMeta(m);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [futureEnabled, hrrrMeta]);

  const handleToggleFuture = useCallback(() => {
    setFutureEnabled((prev) => {
      const next = !prev;
      if (next) {
        // Immediately pre-warm optical-flow nowcast & HRRR tiles off-thread and step onto +15m
        // when paused at LIVE so Future Radar is visibly active right away!
        setLoopPrimed(true);
        setActiveFrameIndex((idx) =>
          idx >= observedFrames.length - 1 ? observedFrames.length : idx,
        );
      } else {
        setActiveFrameIndex((idx) => Math.min(idx, Math.max(0, observedFrames.length - 1)));
      }
      return next;
    });
  }, [observedFrames.length]);

  const handleCycleTerrainExaggeration = useCallback(() => {
    setView3D(true);
    setTerrainExaggeration((cur) => (cur < 1.2 ? 1.35 : cur < 1.9 ? 2.2 : 1.0));
  }, []);

  const handleCycleWindAltitude = useCallback(() => {
    setWindAltitude((cur) => {
      const next: WindAltitude =
        cur === '10m'
          ? '850hPa'
          : cur === '850hPa'
            ? '250hPa'
            : cur === '250hPa'
              ? 'stacked'
              : '10m';
      if (next === 'stacked') {
        setView3D(true);
      }
      return next;
    });
  }, []);

  const handleChangeWindAltitude = useCallback((alt: WindAltitude) => {
    setWindAltitude(alt);
    if (alt === 'stacked') {
      setView3D(true);
    }
  }, []);

  const handleChangeSatelliteMode = useCallback((mode: SatelliteMode) => {
    if (mode !== 'off') {
      lastSatModeRef.current = mode;
    }
    setOverlays((o) => ({ ...o, satellite: mode }));
  }, []);

  const handleToggleClouds = useCallback(() => {
    setOverlays((o) => ({
      ...o,
      satellite: o.satellite === 'off' ? lastSatModeRef.current : 'off',
    }));
  }, []);

  const handleCycleSatelliteMode = useCallback(() => {
    setOverlays((o) => {
      if (o.satellite === 'off') {
        return { ...o, satellite: lastSatModeRef.current };
      }
      const order = proMode
        ? [...SATELLITE_MODE_ORDER, ...SATELLITE_PRO_MODES]
        : SATELLITE_MODE_ORDER;
      const idx = order.indexOf(o.satellite);
      const next = order[(idx + 1 + order.length) % order.length];
      lastSatModeRef.current = next;
      return { ...o, satellite: next };
    });
  }, [proMode]);

  // On-demand fetch for Pro overlays (SPC Day 1 & Local Storm Reports)
  useEffect(() => {
    if (!proMode || !overlays.spcOutlook || spcGeoJson) return;
    let cancelled = false;
    fetchSpcDay1Outlook()
      .then((gj) => {
        if (!cancelled) setSpcGeoJson(gj);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [proMode, overlays.spcOutlook, spcGeoJson]);

  useEffect(() => {
    if (!proMode || !overlays.stormReports || lsrGeoJson) return;
    let cancelled = false;
    fetchLocalStormReports()
      .then((gj) => {
        if (!cancelled) setLsrGeoJson(gj);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [proMode, overlays.stormReports, lsrGeoJson]);

  // On-demand fetch & 3-minute visibility-aware refresh for live IEM NEXRAD Storm Tracks
  useEffect(() => {
    if (!overlays.stormTracks) {
      setSelectedStormCell(null);
      return;
    }
    const ctrl = new AbortController();
    const loadTracks = () => {
      fetchNexradStormTracks(ctrl.signal)
        .then((bundle) => {
          setStormTracksBundle(bundle);
          setSelectedStormCell((prev) => (prev ? bundle.cellsById[prev.id] ?? null : null));
        })
        .catch(() => {});
    };
    loadTracks();
    const timer = window.setInterval(() => {
      if (pageVisibleRef.current) loadTracks();
    }, 3 * 60 * 1000);
    return () => {
      ctrl.abort();
      window.clearInterval(timer);
    };
  }, [overlays.stormTracks]);

  // Keep GLM Lightning fresh every 2 minutes while active and tab is visible
  useEffect(() => {
    if (!overlays.lightning) return;
    setLightningBucket(Math.floor(Date.now() / 120_000));
    const timer = window.setInterval(() => {
      if (pageVisibleRef.current) {
        setLightningBucket(Math.floor(Date.now() / 120_000));
      }
    }, 2 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [overlays.lightning]);

  // Keep Global / GOES Satellite fresh every 5 minutes (matching GOES-19/18 CONUS 5m cadence)
  useEffect(() => {
    if (overlays.satellite === 'off') return;
    setSatelliteBucket(Math.floor(Date.now() / 300_000));
    const timer = window.setInterval(() => {
      if (pageVisibleRef.current) {
        setSatelliteBucket(Math.floor(Date.now() / 300_000));
      }
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [overlays.satellite]);

  // Dedicated NEXRAD Level II Progressive Multi-Scan Loop Web Worker
  useEffect(() => {
    if (typeof Worker === 'undefined') return;
    let worker: Worker;
    try {
      worker = new Worker(
        new URL('./nexrad/level2Worker.ts', import.meta.url),
        { type: 'module' },
      );
    } catch {
      workerRef.current = null;
      return;
    }
    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (msg.requestId !== requestIdRef.current) return;

      if (msg.type === 'progress') {
        setLevel2Status(msg.stage);
        setLevel2Error(null);
        if (msg.scans) setLevel2Scans(msg.scans);
      } else if (msg.type === 'scans') {
        setLevel2Scans(msg.scans);
        const validKeys = new Set(msg.scans.map((s) => s.key));
        setLevel2Volumes((prev) => {
          const next: Record<string, Level2Volume> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (validKeys.has(k)) next[k] = v;
          }
          return next;
        });
        const reqKey = level2InitialScanKeyRef.current;
        const initIdx = reqKey
          ? msg.scans.findIndex((s) => s.key === reqKey)
          : -1;
        setLevel2ActiveIndex(initIdx >= 0 ? initIdx : Math.max(0, msg.scans.length - 1));
      } else if (msg.type === 'scan-loading') {
        setLevel2LoadingScanKey(msg.scanKey);
      } else if (msg.type === 'volume') {
        setLevel2Volumes((prev) => ({ ...prev, [msg.scanKey]: msg.volume }));
        setLevel2Scans(msg.scans);
        setLevel2Error(null);
        setLevel2LoadingScanKey((cur) => (cur === msg.scanKey ? null : cur));
        if (msg.isInitial) {
          setLevel2Status(null);
          const elevs = getUniqueElevations(msg.volume);
          if (elevs.length > 0) {
            const desiredTilt = pendingDeepLinkTiltRef.current;
            pendingDeepLinkTiltRef.current = null;
            if (desiredTilt !== null) {
              const closest = elevs.reduce((best, cur) =>
                Math.abs(cur - desiredTilt) < Math.abs(best - desiredTilt) ? cur : best,
              );
              setSelectedElevationDeg(closest);
            } else {
              setSelectedElevationDeg(elevs[0]);
            }
          }
        }
      } else if (msg.type === 'scan-error') {
        setLevel2LoadingScanKey((cur) => (cur === msg.scanKey ? null : cur));
      } else if (msg.type === 'loop-complete') {
        setLevel2LoadingScanKey(null);
        setLevel2Status(null);
      } else if (msg.type === 'error') {
        setLevel2Status(null);
        setLevel2LoadingScanKey(null);
        setLevel2Error(msg.message);
      }
    };
    worker.onerror = () => {
      setLevel2Status(null);
      setLevel2LoadingScanKey(null);
      setLevel2Error('NEXRAD Level II decoder worker encountered an error.');
    };
    worker.onmessageerror = () => {
      setLevel2Status(null);
      setLevel2LoadingScanKey(null);
      setLevel2Error('Unable to receive decoded NEXRAD Level II volume from worker.');
    };
    workerRef.current = worker;
    return () => {
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  const triggerLevel2Load = useCallback(
    (stationId: string, initialScanKey?: string, cachedKeys?: string[]) => {
      if (!workerRef.current) return;
      const reqId = ++requestIdRef.current;
      level2InitialScanKeyRef.current = initialScanKey;
      const compactMobile = isCompactViewport();
      const maxScans = compactMobile ? 6 : 8;
      if (!cachedKeys || cachedKeys.length === 0) {
        setLevel2Status(`Connecting to NOAA S3 (${stationId})…`);
      }
      setLevel2Error(null);
      const req: WorkerRequest = {
        type: 'load-station',
        requestId: reqId,
        stationId,
        maxScans,
        compactMobile,
        initialScanKey,
        cachedKeys,
      };
      workerRef.current.postMessage(req);
    },
    [],
  );

  const handleSelectLevel2Index = useCallback((idx: number) => {
    const scans = level2ScansRef.current;
    if (scans.length === 0) return;
    const clamped = Math.max(0, Math.min(scans.length - 1, idx));
    setIsPlaying(false);
    setTelemetry(null);
    setLevel2ActiveIndex(clamped);
    const targetScan = scans[clamped];
    if (targetScan && !level2VolumesRef.current[targetScan.key] && workerRef.current) {
      workerRef.current.postMessage({
        type: 'prioritize-scan',
        requestId: requestIdRef.current,
        scanKey: targetScan.key,
      } satisfies WorkerRequest);
    }
  }, []);

  // Good-neighbor loop priming: never fetch 10 historical WMS frames for passive visitors
  // who only view live radar. Instead, warm the loop on playback intent (hover/focus/click
  // on Play or scrubber, keyboard shortcuts, or toggling +6h Future Radar).
  const handlePrimeLoop = useCallback(() => {
    if (isSingleWsr || loopPrimed || frames.length <= 1) return;
    setLoopPrimed(true);
  }, [isSingleWsr, loopPrimed, frames.length]);

  // Prime all composite loop sources immediately whenever composite playback starts
  // (skipped in single-site WSR-88D mode so composite WMS never downloads behind a polar loop).
  useEffect(() => {
    if (!isPlaying || isSingleWsr || frames.length <= 1) return;
    setLoopPrimed(true);
    setCanadaLoopPrimed(true);
  }, [isPlaying, isSingleWsr, frames.length]);

  const handleExitPro = useCallback(() => {
    setIsPlaying(false);
    setMinDbz(0);
    setStormBloom(false);
    setSelectedStation(null);
    requestIdRef.current++;
    workerRef.current?.postMessage({ type: 'cancel' } satisfies WorkerRequest);
    pendingDeepLinkTiltRef.current = null;
    setLevel2Volumes({});
    setLevel2Scans([]);
    setLevel2ActiveIndex(0);
    setLevel2LoadingScanKey(null);
    setLevel2Status(null);
    setLevel2Error(null);
    setSplitView(false);
    setVolumetric3D(false);
    if (vol3dAutoEnabled3DRef.current) {
      vol3dAutoEnabled3DRef.current = false;
      setView3D(false);
    }
    setRhiMode(false);
    setRhiBaseline(null);
    setRhiPoints([]);
    setRhiPreview(null);
    setRhiHoverCoord(null);
    setTelemetry(null);
    setProMode(false);
    setProPanelOpen(false);
  }, []);

  const handleTogglePro = useCallback(() => {
    if (!proMode) {
      setProMode(true);
      setProPanelOpen(true);
    } else if (!proPanelOpen) {
      setProPanelOpen(true);
    } else {
      handleExitPro();
    }
  }, [proMode, proPanelOpen, handleExitPro]);

  // Mirror live NEXRAD storm-cell vectors into shared steering flow engine (PR 1–5 fusion)
  useEffect(() => {
    setSharedStormTracks(stormTracksBundle);
  }, [stormTracksBundle]);

  // Wake Pro SRV Bunkers RM auto-seed immediately whenever shared WindGrid or Storm Tracks update
  useEffect(() => {
    if (!proMode || !selectedStation) return;
    return onSteeringUpdated(() => setSteeringTick((t) => t + 1));
  }, [proMode, selectedStation]);

  // Auto-seed SRV storm motion vector (Storm Cells -> Bunkers Right-Mover -> 700 hPa)
  // unless the user manually adjusted the SRV sliders
  useEffect(() => {
    if (!selectedStation || selectedStation.stationType !== 'WSR-88D' || stormMotion.source === 'manual') {
      return;
    }
    const autoVec = computeSrvStormMotionAt(selectedStation.lat, selectedStation.lon, {
      stationId: selectedStation.id,
    });
    if (!autoVec) return;
    setStormMotion((prev) => {
      if (
        prev.source === autoVec.source &&
        prev.fromDeg === autoVec.fromDeg &&
        prev.speedKt === autoVec.speedKt &&
        prev.shearKt === autoVec.shearKt
      ) {
        return prev;
      }
      return autoVec;
    });
  }, [selectedStation, stormTracksBundle, steeringTick, stormMotion.source]);

  const handleToggleSplitView = useCallback(() => {
    setTelemetry(null);
    setSplitView((prev) => {
      const next = !prev;
      if (next) {
        setSecondaryMoment((cur) =>
          cur === selectedMoment
            ? selectedMoment === 'REF'
              ? 'VEL'
              : 'REF'
            : cur,
        );
        // Auto-collapse Pro Controls drawer on standard desktop/laptop & mobile widths
        // so both Split View panes remain completely unobstructed.
        if (window.innerWidth < 1680) setProPanelOpen(false);
      }
      return next;
    });
  }, [selectedMoment]);

  const handleToggleVolumetric3D = useCallback(() => {
    setTelemetry(null);
    setVolumetric3D((prev) => {
      const next = !prev;
      if (next) {
        setView3D((was3D) => {
          if (!was3D) vol3dAutoEnabled3DRef.current = true;
          return true;
        });
        if (isCompactViewport()) setProPanelOpen(false);
      } else if (vol3dAutoEnabled3DRef.current) {
        vol3dAutoEnabled3DRef.current = false;
        setView3D(false);
      }
      return next;
    });
  }, []);

  const handleToggleRhi = useCallback(() => {
    setRhiMode((prev) => {
      if (prev) {
        setRhiPoints([]);
        setRhiPreview(null);
        setRhiBaseline(null);
        setRhiHoverCoord(null);
        return false;
      }
      setMeasureMode(false);
      setMeasurePoints([]);
      setMeasurePreview(null);
      setRhiPoints([]);
      setRhiPreview(null);
      setRhiBaseline(null);
      setRhiHoverCoord(null);
      setRhiMoment(selectedMoment === 'PHI' || selectedMoment === 'SW' ? 'REF' : selectedMoment);
      if (isCompactViewport()) setProPanelOpen(false);
      return true;
    });
  }, [selectedMoment]);

  const handleAutoSliceCore = useCallback(() => {
    if (!selectedStation || !level2Volume) return;
    const autoBase = findStrongestStormBaseline(selectedStation, level2Volume);
    if (!autoBase) return;
    setMeasureMode(false);
    setMeasurePoints([]);
    setMeasurePreview(null);
    setRhiMode(true);
    setRhiPoints([autoBase.start, autoBase.end]);
    setRhiPreview(null);
    setRhiBaseline(autoBase);
    setRhiHoverCoord(null);
  }, [selectedStation, level2Volume]);

  const handleRhiClick = useCallback((pt: MeasurePoint) => {
    setRhiPoints((prev) => {
      if (prev.length === 0 || prev.length >= 2) {
        setRhiBaseline(null);
        setRhiPreview(null);
        return [pt];
      }
      setRhiPreview(null);
      setRhiBaseline({ start: prev[0], end: pt });
      return [prev[0], pt];
    });
  }, []);

  const handleResetStormMotionAuto = useCallback(() => {
    if (selectedStation && selectedStation.stationType === 'WSR-88D') {
      const autoVec = computeSrvStormMotionAt(selectedStation.lat, selectedStation.lon, {
        stationId: selectedStation.id,
      });
      if (autoVec) {
        setStormMotion(autoVec);
        return;
      }
    }
    setStormMotion({ fromDeg: 245, speedKt: 30, source: 'default' });
  }, [selectedStation]);

  // Global keyboard shortcuts (Space = play/pause, Arrows = step, P = Pro, Esc = dismiss drawer)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || targetEl?.isContentEditable) {
        return;
      }

      if (e.key === 'Escape') {
        if (activeAlert) {
          setActiveAlert(null);
          return;
        }
        if (alertCenterOpen) {
          setAlertCenterOpen(false);
          return;
        }
        if (rhiMode) {
          setRhiMode(false);
          setRhiPoints([]);
          setRhiPreview(null);
          setRhiBaseline(null);
          setRhiHoverCoord(null);
          return;
        }
        if (measureMode) {
          setMeasureMode(false);
          setMeasurePoints([]);
          setMeasurePreview(null);
          return;
        }
        if (tripPickingSlot) {
          setTripPickingSlot(null);
          return;
        }
        if (tripOpen) {
          setTripOpen(false);
          setTripPickingSlot(null);
          return;
        }
        if (clipOpen) {
          setClipOpen(false);
          return;
        }
        if (proMode && proPanelOpen && isCompactViewport()) {
          setProPanelOpen(false);
          return;
        }
        pointWeatherReqIdRef.current++;
        setWeatherLoading(false);
        setSelectedStormCell(null);
        setPointWeather(null);
        setSelectedPin(null);
        setWeatherError(null);
        return;
      }

      // Do not intercept map shortcuts while a modal dialog, popover, menu, or ARIA widget is active
      if (activeAlert || alertCenterOpen || hasOpenBlockingOverlay()) return;
      if (
        targetEl instanceof Element &&
        targetEl.closest(
          '[role="radiogroup"], [role="menu"], [role="listbox"], [role="combobox"], [role="slider"], [role="tablist"]',
        )
      ) {
        return;
      }

      const isMapCanvasFocused = Boolean(
        targetEl instanceof Element && targetEl.classList.contains('maplibregl-canvas'),
      );

      if (e.code === 'Space') {
        // Preserve native keyboard activation when focus is on a button, link, or disclosure summary
        if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return;
        e.preventDefault();
        if (!isSingleWsr) {
          setLoopPrimed(true);
          setCanadaLoopPrimed(true);
        }
        setIsPlaying((p) => !p);
      } else if (
        (e.key === 'ArrowLeft' && !isMapCanvasFocused && !e.shiftKey) ||
        e.key === '['
      ) {
        e.preventDefault();
        if (isSingleWsr && level2ScansRef.current.length > 0) {
          const len = level2ScansRef.current.length;
          setLevel2ActiveIndex((idx) => {
            const next = idx <= 0 ? len - 1 : idx - 1;
            const sc = level2ScansRef.current[next];
            if (sc && !level2VolumesRef.current[sc.key] && workerRef.current) {
              workerRef.current.postMessage({
                type: 'prioritize-scan',
                requestId: requestIdRef.current,
                scanKey: sc.key,
              } satisfies WorkerRequest);
            }
            return next;
          });
          setIsPlaying(false);
        } else {
          setIsPlaying(false);
          setLoopPrimed(true);
          setCanadaLoopPrimed(true);
          setActiveFrameIndex((idx) => (idx <= 0 ? Math.max(0, frames.length - 1) : idx - 1));
        }
      } else if (
        (e.key === 'ArrowRight' && !isMapCanvasFocused && !e.shiftKey) ||
        e.key === ']'
      ) {
        e.preventDefault();
        if (isSingleWsr && level2ScansRef.current.length > 0) {
          const len = level2ScansRef.current.length;
          setLevel2ActiveIndex((idx) => {
            const next = idx >= len - 1 ? 0 : idx + 1;
            const sc = level2ScansRef.current[next];
            if (sc && !level2VolumesRef.current[sc.key] && workerRef.current) {
              workerRef.current.postMessage({
                type: 'prioritize-scan',
                requestId: requestIdRef.current,
                scanKey: sc.key,
              } satisfies WorkerRequest);
            }
            return next;
          });
          setIsPlaying(false);
        } else {
          setIsPlaying(false);
          setLoopPrimed(true);
          setCanadaLoopPrimed(true);
          setActiveFrameIndex((idx) => (idx >= frames.length - 1 ? 0 : idx + 1));
        }
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === '3') {
          setView3D((v) => !v);
        } else if (key === 'b') {
          handleCycleBasemap();
        } else if (key === 'p') {
          handleTogglePro();
        } else if (key === 'w') {
          setWindEnabled((v) => !v);
        } else if (key === 'c') {
          handleToggleClouds();
        } else if (key === 'a') {
          setAlertCenterOpen((v) => !v);
        } else if (key === 'i') {
          setIsobarsEnabled((v) => !v);
        } else if (key === 'm') {
          setMeasureMode((v) => {
            if (v) {
              setMeasurePoints([]);
              setMeasurePreview(null);
            }
            return !v;
          });
        } else if (key === 'f') {
          handleToggleFuture();
        } else if (key === 't') {
          setOverlays((o) => ({ ...o, stormTracks: !o.stormTracks }));
        } else if (key === 'l') {
          setOverlays((o) => ({ ...o, lightning: !o.lightning }));
        } else if (key === 'x' && isSingleWsr) {
          handleToggleRhi();
        } else if (key === 's' && isSingleWsr) {
          handleToggleSplitView();
        } else if (key === 'v' && isSingleWsr) {
          handleToggleVolumetric3D();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeAlert,
    alertCenterOpen,
    frames.length,
    handleCycleBasemap,
    handleToggleClouds,
    handleToggleFuture,
    handleTogglePro,
    handleToggleRhi,
    handleToggleSplitView,
    handleToggleVolumetric3D,
    isSingleWsr,
    measureMode,
    tripOpen,
    tripPickingSlot,
    clipOpen,
    proMode,
    proPanelOpen,
    rhiMode,
  ]);

  const handleSelectStation = useCallback(
    (
      station: RadarStation | null,
      options?: {
        preserveCamera?: boolean;
        moment?: SingleSiteProduct;
        tiltDeg?: number | null;
        tdwrProduct?: TdwrProduct;
      },
    ) => {
      urlDirtyRef.current = true;
      setSelectedStation(station);
      setIsPlaying(false);
      setTelemetry(null);
      // Reset SRV storm motion when entering/switching domes so manual vectors never leak across stations
      if (!station) {
        setStormMotion({ fromDeg: 245, speedKt: 30, source: 'default' });
      } else if (station.stationType === 'WSR-88D') {
        setStormMotion(
          computeSrvStormMotionAt(station.lat, station.lon, { stationId: station.id }) ?? {
            fromDeg: 245,
            speedKt: 30,
            source: 'default',
          },
        );
      }
      if (!station) {
        requestIdRef.current++;
        workerRef.current?.postMessage({ type: 'cancel' } satisfies WorkerRequest);
        pendingDeepLinkTiltRef.current = null;
        setSplitView(false);
        setVolumetric3D(false);
        setRhiMode(false);
        setRhiPoints([]);
        setRhiPreview(null);
        setRhiBaseline(null);
        setRhiHoverCoord(null);
        setLevel2Volumes({});
        setLevel2Scans([]);
        setLevel2ActiveIndex(0);
        setLevel2LoadingScanKey(null);
        setLevel2Status(null);
        setLevel2Error(null);
        return;
      }

      userInteractedCameraRef.current = true;
      setProMode(true);
      // On phones/tablets, tuck the Pro drawer into its compact quick-bar once a dome is picked
      // so the single-site Level II sweep fills the screen unobstructed.
      if (isCompactViewport()) {
        setProPanelOpen(false);
      } else {
        setProPanelOpen(true);
      }
      if (!options?.preserveCamera) {
        setCameraCommand({
          center: [station.lon, station.lat],
          zoom: station.stationType === 'TDWR' ? 8.1 : 6.7,
          nonce: Date.now(),
        });
      }

      if (station.stationType === 'WSR-88D') {
        setRhiMode(false);
        setRhiPoints([]);
        setRhiPreview(null);
        setRhiBaseline(null);
        setRhiHoverCoord(null);
        setLevel2Volumes({});
        setLevel2Scans([]);
        setLevel2ActiveIndex(0);
        setLevel2LoadingScanKey(null);
        setSelectedMoment(options?.moment ?? 'REF');
        pendingDeepLinkTiltRef.current = options?.tiltDeg ?? null;
        triggerLevel2Load(station.id);
      } else {
        requestIdRef.current++;
        workerRef.current?.postMessage({ type: 'cancel' } satisfies WorkerRequest);
        pendingDeepLinkTiltRef.current = null;
        setSplitView(false);
        setVolumetric3D(false);
        setRhiMode(false);
        setRhiPoints([]);
        setRhiPreview(null);
        setRhiBaseline(null);
        setRhiHoverCoord(null);
        if (options?.tdwrProduct) setTdwrProduct(options.tdwrProduct);
        setLevel2Volumes({});
        setLevel2Scans([]);
        setLevel2ActiveIndex(0);
        setLevel2LoadingScanKey(null);
        setLevel2Status(null);
        setLevel2Error(null);
      }
    },
    [triggerLevel2Load],
  );

  const closeLocationInspector = useCallback(() => {
    pointWeatherReqIdRef.current++;
    setWeatherLoading(false);
    setSelectedStormCell(null);
    setPointWeather(null);
    setSelectedPin(null);
    setWeatherError(null);
  }, []);

  const inspectPoint = useCallback(
    (lat: number, lon: number, labelOverride?: string) => {
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
        return;
      }
      // Close Settings popover when inspecting a map location so panels never overlap
      const settingsPop = document.getElementById('baric-settings-popover') as
        | (HTMLElement & { hidePopover?: () => void })
        | null;
      try {
        if (settingsPop?.matches(':popover-open')) settingsPop.hidePopover?.();
      } catch {
        // Ignore if Popover API is unavailable
      }
      const reqId = ++pointWeatherReqIdRef.current;
      urlDirtyRef.current = true;
      setSelectedStormCell(null);
      setSelectedPin({ lat, lon });
      setWeatherLoading(true);
      setWeatherError(null);
      fetchPointWeather(lat, lon, stations, labelOverride)
        .then((w) => {
          if (reqId !== pointWeatherReqIdRef.current) return;
          setPointWeather(w);
          setWeatherLoading(false);
        })
        .catch((err) => {
          if (reqId !== pointWeatherReqIdRef.current) return;
          setWeatherLoading(false);
          setWeatherError(err instanceof Error ? err.message : 'Unable to fetch forecast');
        });
    },
    [stations],
  );

  // Hydrate deep-linked Pro dome once its station metadata is available (immediately for
  // fallback domes, or as soon as loadRadarStations() resolves for any of ~200 US domes)
  useEffect(() => {
    const pending = pendingDeepLinkDomeRef.current;
    if (!pending) return;
    const match = stations.find((s) => s.id === pending.id);
    if (!match) return;
    pendingDeepLinkDomeRef.current = null;
    handleSelectStation(match, {
      preserveCamera: pending.hasExplicitMap,
      moment: pending.moment,
      tiltDeg: pending.tiltDeg,
      tdwrProduct: pending.tdwrProduct,
    });
  }, [stations, handleSelectStation]);

  // Hydrate deep-linked forecast pin once on mount
  const deepLinkPinHydratedRef = useRef(false);
  useEffect(() => {
    if (deepLinkPinHydratedRef.current || !initialUrl.pin) return;
    deepLinkPinHydratedRef.current = true;
    inspectPoint(initialUrl.pin.lat, initialUrl.pin.lon);
  }, [initialUrl.pin, inspectPoint]);

  const handleCameraChange = useCallback(
    (view: {
      center: [number, number];
      zoom: number;
      bearing: number;
      pitch: number;
      userInitiated: boolean;
    }) => {
      const next: CameraView = {
        center: view.center,
        zoom: view.zoom,
        bearing: view.bearing,
        pitch: view.pitch,
      };
      cameraViewRef.current = next;
      if (view.userInitiated) {
        userInteractedCameraRef.current = true;
        urlDirtyRef.current = true;
      }
      setCameraView(next);
    },
    [],
  );

  // Auto-track the active region & warm regional manifests seamlessly as the user pans/zooms
  useEffect(() => {
    if (compositeMode !== 'unified') return;
    const detected = detectViewportRegion(cameraView.center, cameraView.zoom);
    setActiveRegionId((prev) => (prev === detected ? prev : detected));
    if (detected === 'japan') {
      void fetchJmaTargetTimes();
    }
  }, [compositeMode, cameraView.center, cameraView.zoom]);

  const buildCurrentShareHash = useCallback(
    () =>
      serializeUrlHash({
        camera: cameraViewRef.current,
        basemap,
        view3D,
        terrainExaggeration,
        buildings3D,
        stormRelief3D,
        estimatedRelief3D,
        proMode,
        windEnabled,
        windAltitude,
        isobarsEnabled,
        futureEnabled,
        overlays,
        compositeMode,
        winterPrecip,
        palette,
        minDbz,
        stormBloom,
        liquidFlow,
        selectedStationId: selectedStation?.id ?? null,
        selectedStationType: selectedStation?.stationType ?? null,
        selectedMoment,
        selectedElevationDeg,
        splitView: splitViewActive,
        secondaryMoment,
        volumetric3D: isSingleWsr && volumetric3D,
        volCutoffDbz,
        volExaggeration,
        volDensity,
        tdwrProduct,
        selectedPin,
      }),
    [
      basemap,
      view3D,
      terrainExaggeration,
      buildings3D,
      stormRelief3D,
      estimatedRelief3D,
      proMode,
      windEnabled,
      windAltitude,
      isobarsEnabled,
      futureEnabled,
      overlays,
      compositeMode,
      winterPrecip,
      palette,
      minDbz,
      stormBloom,
      liquidFlow,
      selectedStation,
      selectedMoment,
      selectedElevationDeg,
      splitViewActive,
      secondaryMoment,
      isSingleWsr,
      volumetric3D,
      volCutoffDbz,
      volExaggeration,
      volDensity,
      tdwrProduct,
      selectedPin,
    ],
  );

  // Mark URL dirty whenever a user changes non-default shareable controls
  const urlMountRef = useRef(true);
  useEffect(() => {
    if (urlMountRef.current) {
      urlMountRef.current = false;
      return;
    }
    urlDirtyRef.current = true;
  }, [
    basemap,
    view3D,
    terrainExaggeration,
    buildings3D,
    stormRelief3D,
    estimatedRelief3D,
    proMode,
    windEnabled,
    windAltitude,
    isobarsEnabled,
    futureEnabled,
    overlays,
    compositeMode,
    winterPrecip,
    palette,
    minDbz,
    stormBloom,
    liquidFlow,
    selectedStation,
    selectedMoment,
    selectedElevationDeg,
    splitViewActive,
    secondaryMoment,
    volumetric3D,
    volCutoffDbz,
    volExaggeration,
    volDensity,
    tdwrProduct,
    selectedPin,
  ]);

  // Debounced URL hash sync via history.replaceState (never spams browser history)
  useEffect(() => {
    if (!urlDirtyRef.current) return;
    const timer = window.setTimeout(() => {
      const nextHash = buildCurrentShareHash();
      if (window.location.hash !== nextHash) {
        try {
          window.history.replaceState(null, '', nextHash);
        } catch {
          // Ignore restricted history API contexts
        }
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [cameraView, buildCurrentShareHash]);

  // Flush exact latest URL hash synchronously and copy full shareable link
  const handleShareView = useCallback(async (): Promise<boolean> => {
    urlDirtyRef.current = true;
    const nextHash = buildCurrentShareHash();
    try {
      window.history.replaceState(null, '', nextHash);
    } catch {
      // Ignore restricted history API contexts
    }
    const shareUrl = `${window.location.origin}${window.location.pathname}${window.location.search}${nextHash}`;
    return copyTextToClipboard(shareUrl);
  }, [buildCurrentShareHash]);

  const handleSelectRegion = useCallback(
    (region: RegionPreset) => {
      userInteractedCameraRef.current = true;
      urlDirtyRef.current = true;
      setActiveRegionId(region.id);
      setTelemetry(null);
      if (region.id === 'japan' || region.id === 'global') {
        void fetchJmaTargetTimes();
      }
      if (region.id === 'europe' || region.id === 'global') {
        void fetchRainViewerFrames();
      }
      if (region.suggestedComposite && region.suggestedComposite !== compositeMode) {
        setCompositeMode(region.suggestedComposite);
        setIsPlaying(false);
        setLoopPrimed(false);
        setCanadaLoopPrimed(false);
      }
      setCameraCommand({
        center: region.center,
        zoom: region.zoom,
        nonce: Date.now(),
      });
    },
    [compositeMode],
  );

  const handleSelectSearchResult = useCallback(
    (result: SearchResult) => {
      userInteractedCameraRef.current = true;
      if (result.kind === 'station' && result.station) {
        handleSelectStation(result.station);
        return;
      }
      setCameraCommand({
        center: [result.lon, result.lat],
        zoom: 7.4,
        nonce: Date.now(),
        bottomSheetPadding: true,
      });
      inspectPoint(
        result.lat,
        result.lon,
        result.subtitle ? `${result.title}, ${result.subtitle}` : result.title,
      );
    },
    [handleSelectStation, inspectPoint],
  );

  const handleLocateMe = useCallback(() => {
    userInteractedCameraRef.current = true;
    urlDirtyRef.current = true;
    if (userLocation) {
      setCameraCommand({
        center: [userLocation.lon, userLocation.lat],
        zoom: 7.4,
        nonce: Date.now(),
        bottomSheetPadding: true,
      });
      inspectPoint(userLocation.lat, userLocation.lon);
    }
    if (!navigator.geolocation) return;
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!mountedRef.current) return;
        setLocating(false);
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
          return;
        }
        const loc = { lat, lon };
        setUserLocation(loc);
        try {
          localStorage.setItem(LOCATION_KEY, JSON.stringify(loc));
        } catch {
          // Ignore storage errors
        }
        setCameraCommand({
          center: [loc.lon, loc.lat],
          zoom: 7.4,
          nonce: Date.now(),
          bottomSheetPadding: true,
        });
        inspectPoint(loc.lat, loc.lon);
      },
      () => {
        if (mountedRef.current) setLocating(false);
      },
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 8000 },
    );
  }, [inspectPoint, userLocation]);

  const pointAlerts = useMemo(() => {
    if (!selectedPin || alertsList.length === 0) return [];
    return findAlertsAtPoint(selectedPin.lat, selectedPin.lon, alertsList);
  }, [selectedPin, alertsList]);

  // Refresh Precip ETA reactively if radar/nowcast tiles or steering winds update while drawer is open
  useEffect(() => {
    if (!pointWeather) return;
    let raf = 0;
    const bump = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setRadarCacheTick((n) => n + 1);
      });
    };
    const offTiles = onTileFieldCached(bump);
    const offSteering = onSteeringUpdated(bump);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      offTiles();
      offSteering();
    };
  }, [pointWeather]);

  const pointPrecipEta = useMemo(() => {
    if (!pointWeather) return null;
    void radarCacheTick;
    return computePrecipEta(pointWeather, frames, cameraView.zoom, winterPrecip);
  }, [pointWeather, frames, cameraView.zoom, winterPrecip, radarCacheTick]);

  const isCurrentPinSaved = useMemo(() => {
    if (!pointWeather) return false;
    return Boolean(
      findMatchingSavedLocation(savedLocations, pointWeather.lat, pointWeather.lon),
    );
  }, [savedLocations, pointWeather]);

  const handleToggleSaveCurrentPin = useCallback(() => {
    if (!pointWeather) return;
    setSavedLocations((prev) =>
      toggleSavedLocationInList(prev, {
        name: pointWeather.placeName,
        lat: pointWeather.lat,
        lon: pointWeather.lon,
      }).next,
    );
  }, [pointWeather]);

  const handleSelectSavedLocation = useCallback(
    (loc: SavedLocation) => {
      userInteractedCameraRef.current = true;
      setCameraCommand({
        center: [loc.lon, loc.lat],
        zoom: 7.4,
        nonce: Date.now(),
        bottomSheetPadding: true,
      });
      inspectPoint(loc.lat, loc.lon, loc.name);
    },
    [inspectPoint],
  );

  const handleRemoveSavedLocation = useCallback((id: string) => {
    setSavedLocations((prev) => removeSavedLocationFromList(prev, id));
  }, []);

  const handleAddWatchedPlace = useCallback((place: { name: string; lat: number; lon: number }) => {
    setSavedLocations((prev) => {
      if (findMatchingSavedLocation(prev, place.lat, place.lon)) return prev;
      return toggleSavedLocationInList(prev, place).next;
    });
  }, []);

  const handleUpdateAlertRules = useCallback((patch: Partial<AlertWatchdogRules>) => {
    setAlertRules((prev) => {
      const next = { ...prev, ...patch };
      persistWatchdogRules(next);
      return next;
    });
  }, []);

  const handleToggleMutePlace = useCallback((placeId: string) => {
    setAlertRules((prev) => {
      const has = prev.mutedPlaceIds.includes(placeId);
      const nextMuted = has
        ? prev.mutedPlaceIds.filter((id) => id !== placeId)
        : [...prev.mutedPlaceIds, placeId];
      const next = { ...prev, mutedPlaceIds: nextMuted };
      persistWatchdogRules(next);
      return next;
    });
  }, []);

  const handleToggleTelemetry = useCallback(() => {
    setTelemetryEnabledState((prev) => {
      const next = !prev;
      setTelemetryEnabled(next);
      return next;
    });
  }, []);

  // Initialize privacy-first anonymous error & outage reporting to Cloudflare Workers Observability
  useEffect(() => initErrorTelemetry(), []);

  const handleClearAlertLog = useCallback(() => {
    setAlertLog([]);
    persistWatchdogLog([]);
  }, []);

  const watchedPlaces = useMemo(
    () => buildWatchedPlaces(userLocation, savedLocations),
    [userLocation, savedLocations],
  );

  // Sync watched locations & alert rules to Service Worker Cache Storage + Periodic Background Sync
  useEffect(() => {
    void syncWatchdogToServiceWorker(watchedPlaces, alertRules);
  }, [watchedPlaces, alertRules]);

  // Debounced sync of watched places, notification rules, and units to baric-api when Background Push is enabled
  useEffect(() => {
    if (!alertRules.backgroundPush) return;
    const timer = window.setTimeout(() => {
      void syncBackgroundPushIfActive(watchedPlaces, alertRules, units);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [watchedPlaces, alertRules, units]);

  // Listen for Service Worker notification clicks so tapping an OS alert flies straight to that spot
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onSwMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; lat?: number; lon?: number } | undefined;
      if (
        msg?.type === 'BARIC_FOCUS_ALERT' &&
        typeof msg.lat === 'number' &&
        typeof msg.lon === 'number' &&
        Number.isFinite(msg.lat) &&
        Number.isFinite(msg.lon) &&
        Math.abs(msg.lat) <= 85 &&
        Math.abs(msg.lon) <= 180
      ) {
        userInteractedCameraRef.current = true;
        setCameraCommand({
          center: [msg.lon, msg.lat],
          zoom: 8.4,
          nonce: Date.now(),
        });
        inspectPoint(msg.lat, msg.lon);
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, [inspectPoint]);

  // Dark Sky Hyperlocal Watchdog evaluator: checks watched places politely every 5 minutes
  // while tab is visible (and reactively on new official alerts, lightning, or rule changes).
  useEffect(() => {
    if (watchedPlaces.length === 0) {
      setWatchedStatuses([]);
      return;
    }
    const ctrl = new AbortController();
    let active = true;

    const runCheck = async () => {
      if (!active) return;
      setWatchdogChecking(true);
      try {
        const nextStatuses = await evaluateAllWatchedPlaces({
          places: watchedPlaces,
          rules: alertRules,
          alertsList,
          frames,
          mapZoom: cameraViewRef.current.zoom,
          winterPrecip,
          lightningBucket,
          units,
          signal: ctrl.signal,
        });
        if (!active || ctrl.signal.aborted) return;
        setWatchedStatuses(nextStatuses);

        const newlyFired = await dispatchNewWatchdogAlerts(nextStatuses, alertRules);
        if (active && newlyFired.length > 0) {
          setAlertLog((prev) => {
            const merged = [...newlyFired, ...prev].slice(0, 20);
            persistWatchdogLog(merged);
            return merged;
          });
        }
      } catch {
        // Silently degrade if background watchdog evaluation fails transiently
      } finally {
        if (active) setWatchdogChecking(false);
      }
    };

    const bootTimer = window.setTimeout(runCheck, 1200);
    const pollTimer = window.setInterval(() => {
      if (pageVisibleRef.current) {
        void runCheck();
      }
    }, 5 * 60 * 1000);

    return () => {
      active = false;
      ctrl.abort();
      window.clearTimeout(bootTimer);
      window.clearInterval(pollTimer);
    };
  }, [
    watchedPlaces,
    alertRules,
    alertsList,
    frames,
    winterPrecip,
    lightningBucket,
    units,
    watchdogRefreshNonce,
  ]);

  const personalAlertsCount = useMemo(
    () => watchedStatuses.reduce((sum, s) => sum + s.activeAlerts.length, 0),
    [watchedStatuses],
  );

  const headlineWatchdog = useMemo(
    () => pickHeadlineAlert(watchedStatuses, alertRules),
    [watchedStatuses, alertRules],
  );

  const regionAlertsCount = useMemo(
    () => alertsList.filter((a) => alertMatchesRegion(a, activeRegionId)).length,
    [alertsList, activeRegionId],
  );

  const handleCloseAlertCenter = useCallback(() => {
    setAlertCenterOpen(false);
  }, []);

  const handleFlyToWatchedPlace = useCallback(
    (lat: number, lon: number, name: string) => {
      setAlertCenterOpen(false);
      userInteractedCameraRef.current = true;
      setCameraCommand({
        center: [lon, lat],
        zoom: 8.2,
        nonce: Date.now(),
      });
      inspectPoint(lat, lon, name);
    },
    [inspectPoint],
  );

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

  const fitTripToCamera = useCallback((raw: TripCorridorRaw) => {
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
    if (!Number.isFinite(minLat) || !Number.isFinite(maxLat)) return;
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
    userInteractedCameraRef.current = true;
    setCameraCommand({
      center: [centerLon, centerLat],
      zoom,
      bottomSheetPadding: true,
      nonce: Date.now(),
    });
  }, []);

  // Fetch OSRM driving route + batched 48h Open-Meteo forecasts whenever both endpoints are set
  useEffect(() => {
    if (!tripOpen || !tripOrigin || !tripDestination) {
      setTripLoading(false);
      if (!tripOrigin || !tripDestination) {
        setTripRaw(null);
        setTripError(null);
      }
      return;
    }

    const ctrl = new AbortController();
    let active = true;
    setTripLoading(true);
    setTripError(null);
    setTripActiveWaypointIdx(null);

    fetchTripCorridor(tripOrigin, tripDestination, ctrl.signal)
      .then((res) => {
        if (!active || ctrl.signal.aborted) return;
        setTripRaw(res);
        setTripNowAnchorMs(Date.now());
        setTripLoading(false);
        fitTripToCamera(res);
      })
      .catch((err) => {
        if (!active || ctrl.signal.aborted) return;
        setTripLoading(false);
        setTripRaw(null);
        setTripError(err instanceof Error ? err.message : 'Unable to route trip corridor.');
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [
    tripOpen,
    tripOrigin?.lat,
    tripOrigin?.lon,
    tripOrigin?.label,
    tripDestination?.lat,
    tripDestination?.lon,
    tripDestination?.label,
    fitTripToCamera,
  ]);

  const tripEvaluation = useMemo(() => {
    if (!tripOpen || !tripRaw) return null;
    const departMs = tripNowAnchorMs + tripDepartOffsetHours * 3600_000;
    return evaluateTripCorridor(tripRaw, departMs, alertsList, units);
  }, [tripOpen, tripRaw, tripNowAnchorMs, tripDepartOffsetHours, alertsList, units]);

  const handleToggleTripOpen = useCallback(() => {
    setTripOpen((prev) => {
      const next = !prev;
      if (next) {
        setMeasureMode(false);
        setMeasurePoints([]);
        setMeasurePreview(null);
        setClipOpen(false);
        closeLocationInspector();
        setTripNowAnchorMs(Date.now());
        if (!tripOrigin && userLocation) {
          setTripOrigin({
            label: 'My Location',
            lat: userLocation.lat,
            lon: userLocation.lon,
          });
        }
      } else {
        setTripPickingSlot(null);
      }
      return next;
    });
  }, [closeLocationInspector, tripOrigin, userLocation]);

  const handlePlanTripToPoint = useCallback(
    (lat: number, lon: number, label: string) => {
      setMeasureMode(false);
      setMeasurePoints([]);
      setMeasurePreview(null);
      closeLocationInspector();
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
      setTripOpen(true);
    },
    [closeLocationInspector, tripOrigin, userLocation],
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

  const handleSelectTripWaypoint = useCallback((wp: TripWaypointForecast) => {
    setTripActiveWaypointIdx(wp.index);
    userInteractedCameraRef.current = true;
    setCameraCommand({
      center: [wp.lon, wp.lat],
      zoom: Math.max(6.8, cameraViewRef.current.zoom),
      bottomSheetPadding: true,
      nonce: Date.now(),
    });
  }, []);

  const handleInspectTripWaypointWeather = useCallback(
    (wp: TripWaypointForecast) => {
      setTripOpen(false);
      setTripPickingSlot(null);
      inspectPoint(wp.lat, wp.lon);
    },
    [inspectPoint],
  );

  const handleToggleClipOpen = useCallback(() => {
    setClipOpen((prev) => {
      const next = !prev;
      if (next) {
        setMeasureMode(false);
        setMeasurePoints([]);
        setMeasurePreview(null);
        setTripOpen(false);
        setTripPickingSlot(null);
        closeLocationInspector();
      }
      return next;
    });
  }, [closeLocationInspector]);

  const handleBeforeStartClip = useCallback(
    (mode: ClipMode) => {
      if (mode === 'orbit') {
        setView3D(true);
      }
      if (mode === 'loop' || mode === 'orbit') {
        if (!isSingleWsr) {
          setLoopPrimed(true);
          setCanadaLoopPrimed(true);
        }
        setIsPlaying(true);
      }
    },
    [isSingleWsr],
  );

  // Live HUD snapshot ref read synchronously on every recorded video frame
  const clipHudLiveRef = useRef<Omit<ClipHudState, 'includeHud'>>({
    timeLabel: 'LIVE',
    badgeText: 'LIVE',
    badgeTone: 'live',
    theme: resolvedTheme,
  });
  useEffect(() => {
    const activeFrame = frames[activeFrameIndex];
    const dt = activeFrame ? new Date(activeFrame.timestampMs) : new Date();
    const timeStr = dt.toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
    let badgeText = 'LIVE';
    let badgeTone: ClipHudState['badgeTone'] = 'live';
    if (isSingleWsr && selectedStation) {
      badgeText = `${selectedStation.id} ${selectedMoment}`;
      badgeTone = 'pro';
    } else if (activeFrame && activeFrame.kind !== 'observed') {
      const fMin = activeFrame.forecastMinutes ?? 0;
      badgeText = fMin >= 60 ? `+${(fMin / 60).toFixed(fMin % 60 === 0 ? 0 : 1)}H` : `+${fMin}M`;
      badgeTone = 'forecast';
    } else if (activeFrame && !activeFrame.isLive) {
      const agoMin = Math.max(1, Math.round((Date.now() - activeFrame.timestampMs) / 60000));
      badgeText = `-${agoMin}M`;
      badgeTone = 'pro';
    }
    const subParts: string[] = [];
    if (view3D) subParts.push('3D Globe');
    if (overlays.satellite !== 'off') subParts.push('Satellite');
    if (windEnabled) subParts.push('Wind Flow');
    if (isSingleWsr && selectedStation) subParts.push(`${selectedElevationDeg.toFixed(1)}° Tilt`);
    clipHudLiveRef.current = {
      timeLabel: timeStr,
      badgeText,
      badgeTone,
      subtitle: subParts.length > 0 ? subParts.join(' · ') : undefined,
      theme: resolvedTheme,
    };
  }, [
    frames,
    activeFrameIndex,
    isSingleWsr,
    selectedStation,
    selectedMoment,
    selectedElevationDeg,
    view3D,
    overlays.satellite,
    windEnabled,
    resolvedTheme,
  ]);

  const getClipHudState = useCallback(
    (includeHud: boolean): ClipHudState => ({
      ...clipHudLiveRef.current,
      includeHud,
    }),
    [],
  );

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

  // Measure speed options: [live storm steering (Cells / 700–500 hPa), 35 mph, 50 mph, 20 mph]
  const measureSpeedOptions = useMemo(() => {
    const opts: Array<{
      kmh: number;
      label: string;
      isSteering: boolean;
      steeringToDeg: number | null;
      tooltip?: string;
    }> = [];
    if (measureSteering && measureSteering.speedKmh >= 6) {
      const spdStr =
        units === 'imperial'
          ? `${Math.round(measureSteering.speedKmh * 0.621371)} mph`
          : `${Math.round(measureSteering.speedKmh)} km/h`;
      const travelCompass = formatWindCompass(measureSteering.toDeg);
      const srcTag =
        measureSteering.source === 'storm-cells' ? 'Cells' : measureSteering.sourceLabel;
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
        label: units === 'imperial' ? '20 mph' : '30 km/h',
        isSteering: false,
        steeringToDeg: null,
      },
      {
        kmh: 56.3,
        label: units === 'imperial' ? '35 mph' : '55 km/h',
        isSteering: false,
        steeringToDeg: null,
      },
      {
        kmh: 80.5,
        label: units === 'imperial' ? '50 mph' : '80 km/h',
        isSteering: false,
        steeringToDeg: null,
      },
    );
    return opts;
  }, [measureSteering, units]);
  const activeMeasureSpeed =
    measureSpeedOptions[measureSpeedPresetIdx % measureSpeedOptions.length];

  const statusLabel = useMemo(() => {
    if (level2Status) return level2Status;
    if (proMode && selectedStation) {
      if (selectedStation.stationType === 'TDWR') {
        return `${selectedStation.id} · FAA TDWR ${tdwrProduct === 'bvel' ? 'Velocity' : 'Refl'}`;
      }
      if (level2Volume) {
        const mLabel = selectedMoment === 'RHO' ? 'CC' : selectedMoment;
        const m2Label = secondaryMoment === 'RHO' ? 'CC' : secondaryMoment;
        return splitViewActive
          ? `${selectedStation.id} · ${mLabel} | ${m2Label} ${selectedElevationDeg.toFixed(1)}°`
          : `${selectedStation.id} · L2 ${mLabel} ${selectedElevationDeg.toFixed(1)}°`;
      }
      return `${selectedStation.id} · NEXRAD L2`;
    }
    if (compositeMode === 'unified') {
      return getUnifiedAgencySubtitle(cameraView.center, cameraView.zoom, activeRegionId);
    }
    const labels: Record<CompositeMode, string> = {
      unified: 'Global · Auto Radar + Sat',
      'canada-eccc': 'Canada · ECCC 1 km',
      'na-eccc': 'ECCC N. America · 1 km',
      'us-noaa': 'NOAA OpenGeo · US QC',
      'us-ptype': 'NOAA · Precip Type',
      'us-iem': 'IEM · US NEXRAD N0Q',
      'europe-beta': 'Europe · Multi-Agency Live',
      'japan-jma': 'Japan · JMA 250 m Live',
    };
    return labels[compositeMode];
  }, [
    level2Status,
    proMode,
    selectedStation,
    tdwrProduct,
    level2Volume,
    selectedMoment,
    secondaryMoment,
    splitViewActive,
    selectedElevationDeg,
    compositeMode,
    activeRegionId,
    cameraView.center,
    cameraView.zoom,
  ]);

  return (
    <div
      className={`baric-shell ${proMode && proPanelOpen ? 'has-pro-dock' : ''} ${
        pointWeather || weatherLoading || weatherError || selectedStormCell
          ? 'has-mobile-sheet'
          : ''
      }`}
    >
      <TopBar
        view3D={view3D}
        onToggle3D={() => {
          vol3dAutoEnabled3DRef.current = false;
          setView3D((v) => !v);
        }}
        terrainExaggeration={terrainExaggeration}
        onCycleTerrainExaggeration={handleCycleTerrainExaggeration}
        buildings3D={buildings3D}
        onToggleBuildings3D={() => setBuildings3D((v) => !v)}
        stormRelief3D={stormRelief3D}
        onToggleStormRelief3D={() => setStormRelief3D((v) => !v)}
        estimatedRelief3D={estimatedRelief3D}
        onToggleEstimatedRelief3D={() => setEstimatedRelief3D((v) => !v)}
        proMode={proMode}
        onTogglePro={handleTogglePro}
        onShareView={handleShareView}
        statusLabel={statusLabel}
        isLoading={timelineLoading || Boolean(level2Status) || radarQuality === 'loading'}
        stations={stations}
        savedLocations={savedLocations}
        onSelectSavedLocation={handleSelectSavedLocation}
        onRemoveSavedLocation={handleRemoveSavedLocation}
        activeRegionId={activeRegionId}
        onSelectRegion={handleSelectRegion}
        onSelectSearchResult={handleSelectSearchResult}
        onLocateMe={handleLocateMe}
        hasUserLocation={Boolean(userLocation)}
        locating={locating}
        alertsCount={regionAlertsCount}
        alertsEnabled={overlays.nwsAlerts}
        onToggleAlerts={() =>
          setOverlays((o) => ({ ...o, nwsAlerts: !o.nwsAlerts }))
        }
        personalAlertsCount={personalAlertsCount}
        alertCenterOpen={alertCenterOpen}
        onToggleAlertCenter={() => setAlertCenterOpen((v) => !v)}
        windEnabled={windEnabled}
        windAltitude={windAltitude}
        onToggleWind={() => setWindEnabled((v) => !v)}
        onCycleWindAltitude={handleCycleWindAltitude}
        satelliteMode={overlays.satellite}
        onToggleClouds={handleToggleClouds}
        onCycleSatelliteMode={handleCycleSatelliteMode}
        onChangeSatelliteMode={handleChangeSatelliteMode}
        isobarsEnabled={isobarsEnabled}
        onToggleIsobars={() => setIsobarsEnabled((v) => !v)}
        colorSchemePref={colorSchemePref}
        systemPrefersDark={systemDark}
        onChangeColorScheme={setColorSchemePref}
        basemap={basemap}
        basemapLoading={basemapLoading}
        onChangeBasemap={setBasemap}
        onCycleBasemap={handleCycleBasemap}
        onSettingsOpen={closeLocationInspector}
        units={units}
        onChangeUnits={setUnits}
        palette={palette}
        onChangePalette={setPalette}
        radarOpacity={radarOpacity}
        onChangeOpacity={setRadarOpacity}
        cloudOpacity={cloudOpacity}
        onChangeCloudOpacity={setCloudOpacity}
        smoothRadar={smoothRadar}
        onToggleSmooth={() => setSmoothRadar((s) => !s)}
        winterPrecip={winterPrecip}
        onToggleWinterPrecip={() => setWinterPrecip((v) => !v)}
        liquidFlow={liquidFlow}
        onToggleLiquidFlow={() => setLiquidFlow((v) => !v)}
        stormBloom={stormBloom}
        onToggleStormBloom={() => setStormBloom((v) => !v)}
        measureMode={measureMode}
        onToggleMeasureMode={handleToggleMeasureMode}
        stormTracksEnabled={overlays.stormTracks}
        onToggleStormTracks={() =>
          setOverlays((o) => ({ ...o, stormTracks: !o.stormTracks }))
        }
        lightningEnabled={overlays.lightning}
        onToggleLightning={() =>
          setOverlays((o) => ({ ...o, lightning: !o.lightning }))
        }
        canInstallPwa={!isStandalonePwa && installPromptEvent !== null}
        isStandalonePwa={isStandalonePwa}
        onInstallPwa={handleInstallPwa}
        telemetryEnabled={telemetryEnabled}
        onToggleTelemetry={handleToggleTelemetry}
      />

      <main className="baric-main">
      <div
        className={`map-stage ${splitViewActive ? 'is-split' : ''} ${
          basemap !== 'vector' ? 'is-space-dark' : ''
        }`}
      >
        <RadarMap
          theme={resolvedTheme}
          basemap={basemap}
          initialCenter={initialCamera.center}
          initialZoom={initialCamera.zoom}
          initialBearing={initialCamera.bearing}
          initialPitch={initialCamera.pitch}
          view3D={view3D}
          terrainExaggeration={terrainExaggeration}
          buildings3D={buildings3D}
          stormRelief3D={stormRelief3D}
          estimatedRelief3D={estimatedRelief3D}
          compositeMode={compositeMode}
          winterPrecip={winterPrecip}
          palette={palette}
          radarOpacity={radarOpacity}
          cloudOpacity={cloudOpacity}
          smoothRadar={smoothRadar}
          frames={frames}
          activeFrameIndex={activeFrameIndex}
          liveFrameIndex={liveFrameIndex}
          isPlaying={isPlaying}
          speed={speed}
          loopPrimed={loopPrimed}
          canadaLoopPrimed={canadaLoopPrimed}
          futureEnabled={futureEnabled}
          windEnabled={windEnabled}
          windAltitude={windAltitude}
          isobarsEnabled={isobarsEnabled}
          units={units}
          liquidFlow={liquidFlow}
          minDbz={minDbz}
          stormBloom={stormBloom}
          proMode={proMode}
          overlays={overlays}
          stations={stations}
          selectedStation={selectedStation}
          level2Volume={level2Volume}
          level2Scans={level2Scans}
          level2Volumes={level2Volumes}
          level2ActiveIndex={level2ActiveIndex}
          onLevel2FrameChange={setLevel2ActiveIndex}
          selectedMoment={selectedMoment}
          selectedElevationDeg={selectedElevationDeg}
          stormMotion={stormMotion}
          splitView={splitViewActive}
          secondaryMoment={secondaryMoment}
          volumetric3D={isSingleWsr && volumetric3D}
          volCutoffDbz={volCutoffDbz}
          volExaggeration={volExaggeration}
          volDensity={volDensity}
          dualPaneSyncBus={dualPaneSyncBusRef.current}
          rhiMode={rhiMode}
          rhiPoints={rhiPoints}
          rhiPreview={rhiPreview}
          rhiBaseline={rhiBaseline}
          rhiHoverCoord={rhiHoverCoord}
          onRhiClick={handleRhiClick}
          onRhiPreview={setRhiPreview}
          tdwrProduct={tdwrProduct}
          alertsGeoJson={alertsGeoJson}
          alertsList={alertsList}
          spcGeoJson={spcGeoJson}
          lsrGeoJson={lsrGeoJson}
          stormTracksBundle={stormTracksBundle}
          selectedStormCellId={selectedStormCell?.id ?? null}
          lightningBucket={lightningBucket}
          satelliteBucket={satelliteBucket}
          selectedPin={selectedPin}
          userLocation={userLocation}
          measureMode={measureMode}
          onToggleMeasureMode={handleToggleMeasureMode}
          measurePoints={measurePoints}
          measurePreview={measurePreview}
          onMeasureClick={handleMeasureClick}
          onMeasurePreview={setMeasurePreview}
          onMeasureSteeringChange={setMeasureSteering}
          tripOpen={tripOpen}
          tripPickingSlot={tripPickingSlot}
          tripOrigin={tripOrigin}
          tripDestination={tripDestination}
          tripEvaluation={tripEvaluation}
          tripActiveWaypointIdx={tripActiveWaypointIdx}
          onToggleTripOpen={handleToggleTripOpen}
          onTripMapPick={handleTripMapPick}
          clipOpen={clipOpen}
          clipRecording={clipRecording}
          onToggleClipOpen={handleToggleClipOpen}
          mapCaptureRef={mapCaptureRef}
          cameraCommand={cameraCommand}
          onMapClick={(lat, lon) => {
            if (clipRecording) return;
            if (tripOpen) {
              setTripOpen(false);
              setTripPickingSlot(null);
            }
            if (clipOpen) {
              setClipOpen(false);
            }
            inspectPoint(lat, lon);
          }}
          onSelectStation={handleSelectStation}
          onSelectAlert={setActiveAlert}
          onSelectStormCell={(cell) => {
            setSelectedStormCell(cell);
            if (cell) {
              pointWeatherReqIdRef.current++;
              setWeatherLoading(false);
              setPointWeather(null);
              setSelectedPin(null);
              setWeatherError(null);
            }
          }}
          onTelemetryChange={setTelemetry}
          onFrameReadinessChange={setReadyFrames}
          onPlaybackFrameChange={setActiveFrameIndex}
          onQualityChange={setRadarQuality}
          onBasemapLoadingChange={setBasemapLoading}
          onCameraChange={handleCameraChange}
        />

        {splitViewActive && selectedStation && (
          <SplitRadarPane
            theme={resolvedTheme}
            basemap={basemap}
            initialCenter={cameraViewRef.current.center}
            initialZoom={cameraViewRef.current.zoom}
            initialBearing={cameraViewRef.current.bearing}
            initialPitch={cameraViewRef.current.pitch}
            view3D={view3D}
            terrainExaggeration={terrainExaggeration}
            buildings3D={buildings3D}
            station={selectedStation}
            level2Volume={level2Volume}
            level2Scans={level2Scans}
            level2Volumes={level2Volumes}
            level2ActiveIndex={level2ActiveIndex}
            isPlaying={isPlaying}
            liquidFlow={liquidFlow}
            primaryMoment={selectedMoment}
            secondaryMoment={secondaryMoment}
            onChangeSecondaryMoment={setSecondaryMoment}
            onCloseSplit={() => setSplitView(false)}
            selectedElevationDeg={selectedElevationDeg}
            stormMotion={stormMotion}
            palette={palette}
            radarOpacity={radarOpacity}
            smoothRadar={smoothRadar}
            showRangeRings={overlays.rangeRings}
            rhiMode={rhiMode}
            rhiPoints={rhiPoints}
            rhiBaseline={rhiBaseline}
            rhiHoverCoord={rhiHoverCoord}
            onRhiClick={handleRhiClick}
            onTelemetryChange={setTelemetry}
            syncBus={dualPaneSyncBusRef.current}
          />
        )}
      </div>

      {(overlays.stormTracks || overlays.lightning) && (
        <div className="active-overlay-pills" role="region" aria-label="Active severe map overlays">
          {overlays.stormTracks && (
            <div className="active-overlay-pill glass-pill">
              <Compass size={12} className="accent" aria-hidden="true" />
              <span>
                Storm Tracks ·{' '}
                {stormTracksBundle
                  ? `${stormTracksBundle.cells.length} cell${stormTracksBundle.cells.length === 1 ? '' : 's'}`
                  : 'Syncing…'}
              </span>
              <button
                type="button"
                className="overlay-pill-close"
                onClick={() => setOverlays((o) => ({ ...o, stormTracks: false }))}
                aria-label="Hide NEXRAD Storm Tracks overlay"
                title="Hide Storm Tracks (T)"
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          )}
          {overlays.lightning && (
            <div className="active-overlay-pill glass-pill is-lightning">
              <Zap size={12} aria-hidden="true" />
              <span>GLM Lightning Live</span>
              <button
                type="button"
                className="overlay-pill-close"
                onClick={() => setOverlays((o) => ({ ...o, lightning: false }))}
                aria-label="Hide GOES GLM Lightning overlay"
                title="Hide GLM Lightning (L)"
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      <MeasureBar
        active={measureMode}
        points={measurePoints}
        preview={measurePreview}
        units={units}
        speedKmh={activeMeasureSpeed.kmh}
        speedLabel={activeMeasureSpeed.label}
        isSteeringSpeed={activeMeasureSpeed.isSteering}
        steeringToDeg={activeMeasureSpeed.steeringToDeg}
        steeringTooltip={activeMeasureSpeed.tooltip}
        onCycleSpeed={() => setMeasureSpeedPresetIdx((i) => i + 1)}
        onFlipDirection={() =>
          setMeasurePoints((prev) => (prev.length === 2 ? [prev[1], prev[0]] : prev))
        }
        onReset={() => {
          setMeasurePoints([]);
          setMeasurePreview(null);
          setMeasureSteering(null);
        }}
        onClose={handleToggleMeasureMode}
      />

      <InstallBanner
        canInstallPwa={!isStandalonePwa && installPromptEvent !== null}
        isStandalonePwa={isStandalonePwa}
        suppressed={
          Boolean(
            pointWeather ||
              weatherLoading ||
              weatherError ||
              activeAlert ||
              alertCenterOpen ||
              (headlineWatchdog && dismissedBannerKey !== headlineWatchdog.alert.dedupeKey) ||
              selectedStormCell ||
              measureMode ||
              tripOpen ||
              clipOpen ||
              splitViewActive ||
              rhiMode,
          )
        }
        proMode={proMode}
        onInstallPwa={handleInstallPwa}
      />

      {proMode && (
        <ProDock
          isOpen={proPanelOpen}
          onToggleOpen={() => setProPanelOpen((v) => !v)}
          onExitPro={handleExitPro}
          compositeMode={compositeMode}
          onChangeCompositeMode={(m) => {
            setCompositeMode(m);
            setIsPlaying(false);
            setLoopPrimed(false);
            setCanadaLoopPrimed(false);
            if (m === 'europe-beta') {
              setActiveRegionId('europe');
              setCameraCommand({ center: [10.5, 52.8], zoom: 4.35, nonce: Date.now() });
            } else if (m === 'japan-jma') {
              setActiveRegionId('japan');
              void fetchJmaTargetTimes();
              setCameraCommand({ center: [137.5, 36.2], zoom: 5.1, nonce: Date.now() });
            }
          }}
          palette={palette}
          onChangePalette={setPalette}
          overlays={overlays}
          onUpdateOverlays={(patch) => {
            if (patch.satellite && patch.satellite !== 'off') {
              lastSatModeRef.current = patch.satellite;
            }
            setOverlays((o) => ({ ...o, ...patch }));
          }}
          stormSevereCount={
            stormTracksBundle
              ? stormTracksBundle.tvsCount +
                stormTracksBundle.mesoCount +
                stormTracksBundle.hailCount
              : 0
          }
          windEnabled={windEnabled}
          onToggleWind={() => setWindEnabled((v) => !v)}
          windAltitude={windAltitude}
          onChangeWindAltitude={handleChangeWindAltitude}
          isobarsEnabled={isobarsEnabled}
          onToggleIsobars={() => setIsobarsEnabled((v) => !v)}
          measureMode={measureMode}
          onToggleMeasureMode={handleToggleMeasureMode}
          futureEnabled={futureEnabled}
          onToggleFuture={handleToggleFuture}
          liquidFlow={liquidFlow}
          onToggleLiquidFlow={() => setLiquidFlow((v) => !v)}
          minDbz={minDbz}
          onChangeMinDbz={setMinDbz}
          stormBloom={stormBloom}
          onToggleStormBloom={() => setStormBloom((v) => !v)}
          stations={stations}
          selectedStation={selectedStation}
          onSelectStation={handleSelectStation}
          level2Volume={level2Volume}
          level2Scans={level2Scans}
          level2Volumes={level2Volumes}
          level2ActiveIndex={level2ActiveIndex}
          level2LoadingScanKey={level2LoadingScanKey}
          level2Status={level2Status}
          level2Error={level2Error}
          isPlaying={isPlaying}
          onTogglePlay={() => setIsPlaying((p) => !p)}
          onSelectScanKey={(key) => {
            const idx = level2Scans.findIndex((s) => s.key === key);
            if (idx >= 0) {
              handleSelectLevel2Index(idx);
            } else if (selectedStation) {
              triggerLevel2Load(selectedStation.id, key, Object.keys(level2Volumes));
            }
          }}
          selectedMoment={selectedMoment}
          onSelectMoment={(m) => {
            setTelemetry(null);
            setSelectedMoment(m);
          }}
          selectedElevationDeg={selectedElevationDeg}
          onSelectElevationDeg={setSelectedElevationDeg}
          splitView={splitViewActive}
          onToggleSplitView={handleToggleSplitView}
          secondaryMoment={secondaryMoment}
          stormMotion={stormMotion}
          onChangeStormMotion={(patch) =>
            setStormMotion((prev) => ({ ...prev, ...patch, source: 'manual' }))
          }
          onResetStormMotionAuto={handleResetStormMotionAuto}
          rhiMode={rhiMode}
          onToggleRhi={handleToggleRhi}
          volumetric3D={isSingleWsr && volumetric3D}
          onToggleVolumetric3D={handleToggleVolumetric3D}
          volCutoffDbz={volCutoffDbz}
          onChangeVolCutoffDbz={setVolCutoffDbz}
          volExaggeration={volExaggeration}
          onChangeVolExaggeration={setVolExaggeration}
          volDensity={volDensity}
          onChangeVolDensity={setVolDensity}
          tdwrProduct={tdwrProduct}
          onSelectTdwrProduct={setTdwrProduct}
        />
      )}

      {isSingleWsr && (
        <CrossSectionPanel
          active={rhiMode}
          station={selectedStation}
          volume={level2Volume}
          moment={rhiMoment}
          onChangeMoment={setRhiMoment}
          palette={palette}
          units={units}
          stormMotion={stormMotion}
          points={rhiPoints}
          baseline={rhiBaseline}
          onAutoSliceCore={handleAutoSliceCore}
          onRedraw={() => {
            setRhiPoints([]);
            setRhiPreview(null);
            setRhiBaseline(null);
            setRhiHoverCoord(null);
          }}
          onClose={() => {
            setRhiMode(false);
            setRhiPoints([]);
            setRhiPreview(null);
            setRhiBaseline(null);
            setRhiHoverCoord(null);
          }}
          onHoverCoord={setRhiHoverCoord}
        />
      )}

      <StormCellCard
        cell={selectedStormCell}
        units={units}
        stations={stations}
        onClose={() => setSelectedStormCell(null)}
        onInspectStation={(st, moment) => {
          setSelectedStormCell(null);
          handleSelectStation(st, { moment });
        }}
      />

      <LocationDrawer
        weather={pointWeather}
        loading={weatherLoading}
        error={weatherError}
        pointAlerts={pointAlerts}
        precipEta={pointPrecipEta}
        isSaved={isCurrentPinSaved}
        onToggleSave={handleToggleSaveCurrentPin}
        onOpenAlertCenter={() => setAlertCenterOpen(true)}
        onPlanTripHere={handlePlanTripToPoint}
        units={units}
        proMode={proMode}
        onClose={() => {
          pointWeatherReqIdRef.current++;
          setWeatherLoading(false);
          setPointWeather(null);
          setSelectedPin(null);
          setWeatherError(null);
        }}
        onInspectStation={(st) => handleSelectStation(st)}
        onOpenAlert={setActiveAlert}
      />

      <TripPlannerPanel
        open={tripOpen}
        origin={tripOrigin}
        destination={tripDestination}
        pickingSlot={tripPickingSlot}
        departOffsetHours={tripDepartOffsetHours}
        loading={tripLoading}
        error={tripError}
        evaluation={tripEvaluation}
        activeWaypointIdx={tripActiveWaypointIdx}
        userLocation={userLocation}
        stations={stations}
        units={units}
        onChangeOrigin={setTripOrigin}
        onChangeDestination={setTripDestination}
        onSwapEndpoints={handleSwapTripEndpoints}
        onChangePickingSlot={setTripPickingSlot}
        onChangeDepartOffsetHours={setTripDepartOffsetHours}
        onSelectWaypoint={handleSelectTripWaypoint}
        onInspectWaypointWeather={handleInspectTripWaypointWeather}
        onFitRoute={() => {
          if (tripRaw) fitTripToCamera(tripRaw);
        }}
        onOpenAlert={setActiveAlert}
        onClose={() => {
          setTripOpen(false);
          setTripPickingSlot(null);
        }}
      />

      <StormClipPanel
        open={clipOpen}
        mapCaptureRef={mapCaptureRef}
        getHudState={getClipHudState}
        onBeforeStartClip={handleBeforeStartClip}
        onRecordingStateChange={setClipRecording}
        onClose={() => setClipOpen(false)}
      />

      <TelemetryBar
        telemetry={telemetry}
        units={units}
        proMode={proMode}
        winterPrecip={winterPrecip}
      />

      <TimelineDock
        frames={frames}
        activeIndex={activeFrameIndex}
        liveIndex={liveFrameIndex}
        futureEnabled={futureEnabled}
        onToggleFuture={handleToggleFuture}
        isPlaying={isPlaying}
        readyCount={readyFrames.length}
        radarQuality={radarQuality}
        speed={speed}
        onTogglePlay={() => {
          if (!isSingleWsr) {
            setLoopPrimed(true);
            setCanadaLoopPrimed(true);
          }
          setIsPlaying((p) => !p);
        }}
        onPrimeLoop={handlePrimeLoop}
        onChangeIndex={(idx) => {
          setIsPlaying(false);
          setTelemetry(null);
          setLoopPrimed(true);
          setCanadaLoopPrimed(true);
          setActiveFrameIndex(idx);
        }}
        onCycleSpeed={() =>
          setSpeed((s) => (s === 1 ? 2 : s === 2 ? 0.5 : 1))
        }
        onRefresh={() => {
          if (isSingleWsr && selectedStation) {
            triggerLevel2Load(
              selectedStation.id,
              undefined,
              Object.keys(level2Volumes),
            );
          } else {
            refreshLiveFeeds(true);
          }
        }}
        palette={palette}
        compositeMode={compositeMode}
        winterPrecip={winterPrecip}
        windEnabled={windEnabled}
        windAltitude={windAltitude}
        proMode={proMode}
        selectedStation={selectedStation}
        selectedMoment={selectedMoment}
        singleSiteTimestampMs={level2Volume?.timestampMs ?? null}
        level2Scans={level2Scans}
        level2ActiveIndex={level2ActiveIndex}
        level2ReadyIndices={level2ReadyIndices}
        level2LoadingScanKey={level2LoadingScanKey}
        onChangeLevel2Index={handleSelectLevel2Index}
      />

      {headlineWatchdog &&
        !alertCenterOpen &&
        dismissedBannerKey !== headlineWatchdog.alert.dedupeKey && (
          <DarkSkyBanner
            alert={headlineWatchdog.alert}
            status={headlineWatchdog.status}
            onSelect={() => {
              if (headlineWatchdog.alert.officialAlert) {
                setActiveAlert(headlineWatchdog.alert.officialAlert);
              } else {
                handleFlyToWatchedPlace(
                  headlineWatchdog.alert.lat,
                  headlineWatchdog.alert.lon,
                  headlineWatchdog.alert.placeName,
                );
              }
            }}
            onDismiss={() => setDismissedBannerKey(headlineWatchdog.alert.dedupeKey)}
          />
        )}

      <AlertCenterPanel
        open={alertCenterOpen}
        onClose={handleCloseAlertCenter}
        rules={alertRules}
        onUpdateRules={handleUpdateAlertRules}
        onToggleMutePlace={handleToggleMutePlace}
        watchedPlaces={watchedPlaces}
        statuses={watchedStatuses}
        checking={watchdogChecking}
        onRefreshNow={() => setWatchdogRefreshNonce((n) => n + 1)}
        logEntries={alertLog}
        onClearLog={handleClearAlertLog}
        units={units}
        hasUserLocation={Boolean(userLocation)}
        locating={locating}
        onLocateMe={handleLocateMe}
        canPinSelectedSpot={Boolean(pointWeather && !isCurrentPinSaved)}
        selectedSpotName={pointWeather?.placeName ?? null}
        onPinSelectedSpot={handleToggleSaveCurrentPin}
        onFlyToPlace={handleFlyToWatchedPlace}
        onAddWatchedPlace={handleAddWatchedPlace}
        onRemoveSavedLocation={handleRemoveSavedLocation}
        onOpenOfficialAlert={(a) => {
          setAlertCenterOpen(false);
          setActiveAlert(a);
        }}
      />

      <AlertDialog alert={activeAlert} onClose={() => setActiveAlert(null)} />
      </main>
    </div>
  );
}
export default App;
