import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertDialog } from './components/AlertDialog';
import { InstallBanner } from './components/InstallBanner';
import { LocationDrawer } from './components/LocationDrawer';
import { ProDock } from './components/ProDock';
import { TelemetryBar } from './components/TelemetryBar';
import { TimelineDock } from './components/TimelineDock';
import { TopBar } from './components/TopBar';
import { FALLBACK_STATIONS, loadRadarStations } from './data/stations';
import { RadarMap, type CameraCommand } from './map/RadarMap';
import { getUniqueElevations } from './nexrad/level2Parser';
import type { WorkerRequest, WorkerResponse } from './nexrad/level2Worker';
import type { Level2ScanRef } from './nexrad/s3Client';
import {
  fetchActiveNwsAlerts,
  fetchLocalStormReports,
  fetchSpcDay1Outlook,
  findAlertsAtPoint,
} from './providers/alerts';
import {
  buildForecastFrames,
  buildInitialTimeline,
  fetchHrrrMetadata,
  fetchRadarTimeline,
  type HrrrRunMeta,
} from './providers/registry';
import { clearBaricTileCache } from './providers/tileHarmonizer';
import { fetchPointWeather } from './providers/weather';
import {
  copyTextToClipboard,
  parseUrlHash,
  serializeUrlHash,
  type CameraView,
  type ParsedUrlState,
} from './utils/urlState';
import type {
  ColorSchemePreference,
  CompositeMode,
  CursorTelemetry,
  Level2Volume,
  OverlayState,
  PaletteId,
  PointWeather,
  RadarQualityState,
  RadarStation,
  RegionPreset,
  ResolvedTheme,
  SearchResult,
  SingleSiteProduct,
  TdwrProduct,
  TimelineFrame,
  UnitsSystem,
  WeatherAlertFeature,
  WindAltitude,
} from './types/radar';

const SCHEME_KEY = 'baric:color-scheme';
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

function getSystemPrefersDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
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
  const [proMode, setProMode] = useState<boolean>(initialUrl.proMode ?? false);
  const [units, setUnits] = useState<UnitsSystem>('imperial');
  const [compositeMode, setCompositeMode] = useState<CompositeMode>(
    initialUrl.compositeMode ?? 'unified',
  );
  const [winterPrecip, setWinterPrecip] = useState<boolean>(
    initialUrl.winterPrecip ?? true,
  );
  const [palette, setPalette] = useState<PaletteId>(initialUrl.palette ?? 'atmospheric');
  const [radarOpacity, setRadarOpacity] = useState(0.84);
  const [smoothRadar, setSmoothRadar] = useState(true);
  const [activeRegionId, setActiveRegionId] = useState<string>(
    initialUrl.compositeMode === 'europe-beta' ? 'europe' : 'north-america',
  );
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
    radarDomes: initialUrl.radarDomes ?? true,
    rangeRings: initialUrl.rangeRings ?? true,
  });

  // Live datasets
  const [stations, setStations] = useState<RadarStation[]>(FALLBACK_STATIONS);
  const [alertsList, setAlertsList] = useState<WeatherAlertFeature[]>([]);
  const [alertsGeoJson, setAlertsGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [spcGeoJson, setSpcGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [lsrGeoJson, setLsrGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);

  // Pro Single-Site State (WSR-88D Level II Web Worker + FAA TDWR)
  const [selectedStation, setSelectedStation] = useState<RadarStation | null>(null);
  const [level2Volume, setLevel2Volume] = useState<Level2Volume | null>(null);
  const [level2Scans, setLevel2Scans] = useState<Level2ScanRef[]>([]);
  const [level2Status, setLevel2Status] = useState<string | null>(null);
  const [level2Error, setLevel2Error] = useState<string | null>(null);
  const [selectedMoment, setSelectedMoment] = useState<SingleSiteProduct>(
    initialUrl.moment ?? 'REF',
  );
  const [selectedElevationDeg, setSelectedElevationDeg] = useState<number>(
    initialUrl.tiltDeg ?? 0.5,
  );
  const [tdwrProduct, setTdwrProduct] = useState<TdwrProduct>(
    initialUrl.tdwrProduct ?? 'bref1',
  );

  // Interactive Location Drawer, Alert Dialog, Cursor Telemetry
  const [selectedPin, setSelectedPin] = useState<{ lat: number; lon: number } | null>(
    initialUrl.pin ?? null,
  );
  const [pointWeather, setPointWeather] = useState<PointWeather | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [activeAlert, setActiveAlert] = useState<WeatherAlertFeature | null>(null);
  const [telemetry, setTelemetry] = useState<CursorTelemetry | null>(null);
  const [isStandalonePwa, setIsStandalonePwa] = useState<boolean>(isRunningStandalone);
  const [installPromptEvent, setInstallPromptEvent] =
    useState<BeforeInstallPromptEvent | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const pageVisibleRef = useRef(true);
  const futureEnabledRef = useRef(futureEnabled);
  futureEnabledRef.current = futureEnabled;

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
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onMqChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onMqChange);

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
      mq.removeEventListener('change', onMqChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Battery-friendly visibility tracking (per modern-web-guidance/efficient-background-processing)
  useEffect(() => {
    const onVis = () => {
      pageVisibleRef.current = !document.hidden;
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Load timeline + live radar stations + live NWS alerts
  const refreshLiveFeeds = useCallback(async (clearCache = false) => {
    if (clearCache) {
      setTimelineLoading(true);
      clearBaricTileCache();
    }
    try {
      const nextFrames = await fetchRadarTimeline(10);
      setObservedFrames(nextFrames);
      setActiveFrameIndex((prev) =>
        clearCache ? nextFrames.length - 1 : Math.min(prev, nextFrames.length - 1),
      );
      if (futureEnabledRef.current) {
        fetchHrrrMetadata().then((m) => m && setHrrrMeta(m)).catch(() => {});
      }
    } finally {
      if (clearCache) setTimelineLoading(false);
    }
    fetchActiveNwsAlerts()
      .then((bundle) => {
        setAlertsList(bundle.alerts);
        setAlertsGeoJson(bundle.geojson);
      })
      .catch(() => {
        // Silently degrade if NWS is temporarily unavailable
      });
  }, []);

  useEffect(() => {
    // Load alerts & stations immediately in parallel with live radar tiles
    loadRadarStations().then(setStations);
    fetchActiveNwsAlerts()
      .then((bundle) => {
        setAlertsList(bundle.alerts);
        setAlertsGeoJson(bundle.geojson);
      })
      .catch(() => {});

    // Sync exact NOAA OpenGeo timestamps (~145ms over HTTP/2!)
    fetchRadarTimeline(10)
      .then((nextFrames) => {
        setObservedFrames(nextFrames);
      })
      .catch(() => {});

    // Automatic browser-based location identification on startup
    if (navigator.geolocation) {
      setLocating(true);
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setLocating(false);
          const loc = { lat: pos.coords.latitude, lon: pos.coords.longitude };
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
          setLocating(false);
        },
        { enableHighAccuracy: false, maximumAge: 300000, timeout: 8000 },
      );
    }

    // Jittered 5–6 minute refresh timer (prevents thunder-herding upstream NOAA/NWS servers)
    let refreshTimer: number | null = null;
    const scheduleRefresh = () => {
      const jitterMs = Math.floor(Math.random() * 60_000);
      refreshTimer = window.setTimeout(() => {
        if (pageVisibleRef.current) refreshLiveFeeds(false);
        scheduleRefresh();
      }, 5 * 60 * 1000 + jitterMs);
    };
    scheduleRefresh();
    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
    };
  }, [refreshLiveFeeds]);

  // Fetch HRRR model init timestamp lazily whenever Future Radar is turned on
  useEffect(() => {
    if (futureEnabled && !hrrrMeta) {
      fetchHrrrMetadata().then((m) => m && setHrrrMeta(m)).catch(() => {});
    }
  }, [futureEnabled, hrrrMeta]);

  const handleToggleFuture = useCallback(() => {
    setFutureEnabled((prev) => {
      const next = !prev;
      if (next) {
        // Immediately pre-warm optical-flow nowcast & HRRR tiles off-thread so Play transitions smoothly!
        setLoopPrimed(true);
      } else {
        setActiveFrameIndex((idx) => Math.min(idx, Math.max(0, observedFrames.length - 1)));
      }
      return next;
    });
  }, [observedFrames.length]);

  const handleCycleWindAltitude = useCallback(() => {
    setWindAltitude((cur) =>
      cur === '10m' ? '850hPa' : cur === '850hPa' ? '250hPa' : '10m',
    );
  }, []);

  // On-demand fetch for Pro overlays (SPC Day 1 & Local Storm Reports)
  useEffect(() => {
    if (proMode && overlays.spcOutlook && !spcGeoJson) {
      fetchSpcDay1Outlook().then(setSpcGeoJson).catch(() => {});
    }
  }, [proMode, overlays.spcOutlook, spcGeoJson]);

  useEffect(() => {
    if (proMode && overlays.stormReports && !lsrGeoJson) {
      fetchLocalStormReports().then(setLsrGeoJson).catch(() => {});
    }
  }, [proMode, overlays.stormReports, lsrGeoJson]);

  // Dedicated NEXRAD Level II Web Worker
  useEffect(() => {
    const worker = new Worker(
      new URL('./nexrad/level2Worker.ts', import.meta.url),
      { type: 'module' },
    );
    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (msg.requestId !== requestIdRef.current) return;

      if (msg.type === 'progress') {
        setLevel2Status(msg.stage);
        setLevel2Error(null);
        if (msg.scans) setLevel2Scans(msg.scans);
      } else if (msg.type === 'volume') {
        setLevel2Volume(msg.volume);
        setLevel2Scans(msg.scans);
        setLevel2Status(null);
        setLevel2Error(null);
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
      } else if (msg.type === 'error') {
        setLevel2Status(null);
        setLevel2Error(msg.message);
      }
    };
    workerRef.current = worker;
    return () => {
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  const triggerLevel2Load = useCallback((stationId: string, scanKey?: string) => {
    if (!workerRef.current) return;
    const reqId = ++requestIdRef.current;
    setLevel2Status(`Connecting to NOAA S3 (${stationId})…`);
    setLevel2Error(null);
    const req: WorkerRequest = {
      type: 'load-station',
      requestId: reqId,
      stationId,
      scanKey,
    };
    workerRef.current.postMessage(req);
  }, []);

  // Good-neighbor loop priming: never fetch 10 historical WMS frames for passive visitors
  // who only view live radar. Instead, warm the loop on playback intent (hover/focus/click
  // on Play or scrubber, keyboard shortcuts, or toggling +6h Future Radar).
  const handlePrimeLoop = useCallback(() => {
    if (loopPrimed || frames.length <= 1) return;
    setLoopPrimed(true);
  }, [loopPrimed, frames.length]);

  // Prime all loop sources immediately whenever playback starts (frame advancement is driven
  // by RadarMap's unified 60 FPS contiguous-ready playhead clock with zero timer drift!).
  useEffect(() => {
    if (!isPlaying || frames.length <= 1) return;
    setLoopPrimed(true);
    setCanadaLoopPrimed(true);
  }, [isPlaying, frames.length]);

  // Global keyboard shortcuts (Space = play/pause, Arrows = step, P = Pro, Esc = dismiss drawer)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        setLoopPrimed(true);
        setCanadaLoopPrimed(true);
        setIsPlaying((p) => !p);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIsPlaying(false);
        setLoopPrimed(true);
        setCanadaLoopPrimed(true);
        setActiveFrameIndex((idx) => (idx <= 0 ? Math.max(0, frames.length - 1) : idx - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIsPlaying(false);
        setLoopPrimed(true);
        setCanadaLoopPrimed(true);
        setActiveFrameIndex((idx) => (idx >= frames.length - 1 ? 0 : idx + 1));
      } else if (e.key.toLowerCase() === 'p' && !e.metaKey && !e.ctrlKey) {
        setProMode((v) => !v);
      } else if (e.key.toLowerCase() === 'w' && !e.metaKey && !e.ctrlKey) {
        setWindEnabled((v) => !v);
      } else if (e.key.toLowerCase() === 'i' && !e.metaKey && !e.ctrlKey) {
        setIsobarsEnabled((v) => !v);
      } else if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey) {
        handleToggleFuture();
      } else if (e.key === 'Escape') {
        setPointWeather(null);
        setSelectedPin(null);
        setWeatherError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [frames.length, handleToggleFuture]);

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
      if (!station) {
        requestIdRef.current++;
        pendingDeepLinkTiltRef.current = null;
        setLevel2Volume(null);
        setLevel2Scans([]);
        setLevel2Status(null);
        setLevel2Error(null);
        return;
      }

      userInteractedCameraRef.current = true;
      setProMode(true);
      setIsPlaying(false);
      if (!options?.preserveCamera) {
        setCameraCommand({
          center: [station.lon, station.lat],
          zoom: station.stationType === 'TDWR' ? 8.1 : 6.7,
          nonce: Date.now(),
        });
      }

      if (station.stationType === 'WSR-88D') {
        setLevel2Volume(null);
        setLevel2Scans([]);
        setSelectedMoment(options?.moment ?? 'REF');
        pendingDeepLinkTiltRef.current = options?.tiltDeg ?? null;
        triggerLevel2Load(station.id);
      } else {
        requestIdRef.current++;
        pendingDeepLinkTiltRef.current = null;
        if (options?.tdwrProduct) setTdwrProduct(options.tdwrProduct);
        setLevel2Volume(null);
        setLevel2Scans([]);
        setLevel2Status(null);
        setLevel2Error(null);
      }
    },
    [triggerLevel2Load],
  );

  const inspectPoint = useCallback(
    (lat: number, lon: number, labelOverride?: string) => {
      urlDirtyRef.current = true;
      setSelectedPin({ lat, lon });
      setWeatherLoading(true);
      setWeatherError(null);
      fetchPointWeather(lat, lon, stations, labelOverride)
        .then((w) => {
          setPointWeather(w);
          setWeatherLoading(false);
        })
        .catch((err) => {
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
    (view: { center: [number, number]; zoom: number; userInitiated: boolean }) => {
      const next: CameraView = { center: view.center, zoom: view.zoom };
      cameraViewRef.current = next;
      if (view.userInitiated) {
        userInteractedCameraRef.current = true;
        urlDirtyRef.current = true;
      }
      setCameraView(next);
    },
    [],
  );

  const buildCurrentShareHash = useCallback(
    () =>
      serializeUrlHash({
        camera: cameraViewRef.current,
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
        tdwrProduct,
        selectedPin,
      }),
    [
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

  const handleSelectRegion = useCallback((region: RegionPreset) => {
    userInteractedCameraRef.current = true;
    urlDirtyRef.current = true;
    setActiveRegionId(region.id);
    if (region.suggestedComposite) {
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
  }, []);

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
      });
      inspectPoint(userLocation.lat, userLocation.lon);
    }
    if (!navigator.geolocation) return;
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        const loc = { lat: pos.coords.latitude, lon: pos.coords.longitude };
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
        });
        inspectPoint(loc.lat, loc.lon);
      },
      () => {
        setLocating(false);
      },
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 8000 },
    );
  }, [inspectPoint, userLocation]);

  const pointAlerts = useMemo(() => {
    if (!selectedPin || alertsList.length === 0) return [];
    return findAlertsAtPoint(selectedPin.lat, selectedPin.lon, alertsList);
  }, [selectedPin, alertsList]);

  const statusLabel = useMemo(() => {
    if (level2Status) return level2Status;
    if (proMode && selectedStation) {
      if (selectedStation.stationType === 'TDWR') {
        return `${selectedStation.id} · FAA TDWR ${tdwrProduct === 'bvel' ? 'Velocity' : 'Refl'}`;
      }
      if (level2Volume) {
        return `${selectedStation.id} · L2 ${selectedMoment} ${selectedElevationDeg.toFixed(1)}°`;
      }
      return `${selectedStation.id} · NEXRAD L2`;
    }
    const labels: Record<CompositeMode, string> = {
      unified: 'N. America + EU · 1 km Live',
      'canada-eccc': 'Canada · ECCC 1 km',
      'na-eccc': 'ECCC N. America · 1 km',
      'us-noaa': 'NOAA OpenGeo · US QC',
      'us-ptype': 'NOAA · Precip Type',
      'us-iem': 'IEM · US NEXRAD N0Q',
      'europe-beta': 'Europe · DWD + FMI Beta',
    };
    return labels[compositeMode];
  }, [
    level2Status,
    proMode,
    selectedStation,
    tdwrProduct,
    level2Volume,
    selectedMoment,
    selectedElevationDeg,
    compositeMode,
  ]);

  return (
    <main className="baric-shell">
      <RadarMap
        theme={resolvedTheme}
        initialCenter={initialCamera.center}
        initialZoom={initialCamera.zoom}
        compositeMode={compositeMode}
        winterPrecip={winterPrecip}
        palette={palette}
        radarOpacity={radarOpacity}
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
        selectedMoment={selectedMoment}
        selectedElevationDeg={selectedElevationDeg}
        tdwrProduct={tdwrProduct}
        alertsGeoJson={alertsGeoJson}
        alertsList={alertsList}
        spcGeoJson={spcGeoJson}
        lsrGeoJson={lsrGeoJson}
        selectedPin={selectedPin}
        userLocation={userLocation}
        cameraCommand={cameraCommand}
        onMapClick={(lat, lon) => inspectPoint(lat, lon)}
        onSelectStation={handleSelectStation}
        onSelectAlert={setActiveAlert}
        onTelemetryChange={setTelemetry}
        onFrameReadinessChange={setReadyFrames}
        onPlaybackFrameChange={setActiveFrameIndex}
        onQualityChange={setRadarQuality}
        onCameraChange={handleCameraChange}
      />

      <TopBar
        proMode={proMode}
        onTogglePro={() => setProMode((v) => !v)}
        onShareView={handleShareView}
        statusLabel={statusLabel}
        isLoading={timelineLoading || Boolean(level2Status) || radarQuality === 'loading'}
        stations={stations}
        activeRegionId={activeRegionId}
        onSelectRegion={handleSelectRegion}
        onSelectSearchResult={handleSelectSearchResult}
        onLocateMe={handleLocateMe}
        hasUserLocation={Boolean(userLocation)}
        locating={locating}
        alertsCount={alertsList.length}
        alertsEnabled={overlays.nwsAlerts}
        onToggleAlerts={() =>
          setOverlays((o) => ({ ...o, nwsAlerts: !o.nwsAlerts }))
        }
        windEnabled={windEnabled}
        windAltitude={windAltitude}
        onToggleWind={() => setWindEnabled((v) => !v)}
        onCycleWindAltitude={handleCycleWindAltitude}
        isobarsEnabled={isobarsEnabled}
        onToggleIsobars={() => setIsobarsEnabled((v) => !v)}
        colorSchemePref={colorSchemePref}
        resolvedTheme={resolvedTheme}
        onChangeColorScheme={setColorSchemePref}
        units={units}
        onChangeUnits={setUnits}
        palette={palette}
        onChangePalette={setPalette}
        radarOpacity={radarOpacity}
        onChangeOpacity={setRadarOpacity}
        smoothRadar={smoothRadar}
        onToggleSmooth={() => setSmoothRadar((s) => !s)}
        winterPrecip={winterPrecip}
        onToggleWinterPrecip={() => setWinterPrecip((v) => !v)}
        liquidFlow={liquidFlow}
        onToggleLiquidFlow={() => setLiquidFlow((v) => !v)}
        stormBloom={stormBloom}
        onToggleStormBloom={() => setStormBloom((v) => !v)}
        canInstallPwa={!isStandalonePwa && installPromptEvent !== null}
        isStandalonePwa={isStandalonePwa}
        onInstallPwa={handleInstallPwa}
      />

      <InstallBanner
        canInstallPwa={!isStandalonePwa && installPromptEvent !== null}
        isStandalonePwa={isStandalonePwa}
        suppressed={
          Boolean(pointWeather || weatherLoading || weatherError || activeAlert)
        }
        proMode={proMode}
        onInstallPwa={handleInstallPwa}
      />

      {proMode && (
        <ProDock
          compositeMode={compositeMode}
          onChangeCompositeMode={(m) => {
            setCompositeMode(m);
            setIsPlaying(false);
            setLoopPrimed(false);
            setCanadaLoopPrimed(false);
            if (m === 'europe-beta') {
              setActiveRegionId('europe');
              setCameraCommand({ center: [14.5, 55.2], zoom: 4.45, nonce: Date.now() });
            }
          }}
          palette={palette}
          onChangePalette={setPalette}
          overlays={overlays}
          onUpdateOverlays={(patch) => setOverlays((o) => ({ ...o, ...patch }))}
          windEnabled={windEnabled}
          onToggleWind={() => setWindEnabled((v) => !v)}
          windAltitude={windAltitude}
          onChangeWindAltitude={setWindAltitude}
          isobarsEnabled={isobarsEnabled}
          onToggleIsobars={() => setIsobarsEnabled((v) => !v)}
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
          level2Status={level2Status}
          level2Error={level2Error}
          onSelectScanKey={(key) => {
            if (selectedStation) triggerLevel2Load(selectedStation.id, key);
          }}
          selectedMoment={selectedMoment}
          onSelectMoment={setSelectedMoment}
          selectedElevationDeg={selectedElevationDeg}
          onSelectElevationDeg={setSelectedElevationDeg}
          tdwrProduct={tdwrProduct}
          onSelectTdwrProduct={setTdwrProduct}
        />
      )}

      <LocationDrawer
        weather={pointWeather}
        loading={weatherLoading}
        error={weatherError}
        pointAlerts={pointAlerts}
        units={units}
        onClose={() => {
          setPointWeather(null);
          setSelectedPin(null);
          setWeatherError(null);
        }}
        onInspectStation={(st) => handleSelectStation(st)}
        onOpenAlert={setActiveAlert}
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
          setLoopPrimed(true);
          setCanadaLoopPrimed(true);
          setIsPlaying((p) => !p);
        }}
        onPrimeLoop={handlePrimeLoop}
        onChangeIndex={(idx) => {
          setIsPlaying(false);
          setLoopPrimed(true);
          setCanadaLoopPrimed(true);
          setActiveFrameIndex(idx);
        }}
        onCycleSpeed={() =>
          setSpeed((s) => (s === 1 ? 2 : s === 2 ? 0.5 : 1))
        }
        onRefresh={() => refreshLiveFeeds(true)}
        palette={palette}
        compositeMode={compositeMode}
        winterPrecip={winterPrecip}
        proMode={proMode}
        selectedStation={selectedStation}
        selectedMoment={selectedMoment}
        singleSiteTimestampMs={level2Volume?.timestampMs ?? null}
      />

      <AlertDialog alert={activeAlert} onClose={() => setActiveAlert(null)} />
    </main>
  );
}
export default App;
