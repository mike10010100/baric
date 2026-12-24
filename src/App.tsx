import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertDialog } from './components/AlertDialog';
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
import { buildInitialTimeline, fetchRadarTimeline } from './providers/registry';
import { clearRadomeTileCache } from './providers/tileHarmonizer';
import { fetchPointWeather } from './providers/weather';
import type {
  ColorSchemePreference,
  CompositeMode,
  CursorTelemetry,
  Level2Volume,
  OverlayState,
  PaletteId,
  PointWeather,
  RadarStation,
  RegionPreset,
  ResolvedTheme,
  SearchResult,
  SingleSiteProduct,
  TdwrProduct,
  TimelineFrame,
  UnitsSystem,
  WeatherAlertFeature,
} from './types/radar';

const SCHEME_KEY = 'radome:color-scheme';

function readInitialColorScheme(): ColorSchemePreference {
  try {
    const saved = localStorage.getItem(SCHEME_KEY);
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

  // Core UI & Radar State
  const [proMode, setProMode] = useState(false);
  const [units, setUnits] = useState<UnitsSystem>('imperial');
  const [compositeMode, setCompositeMode] = useState<CompositeMode>('unified');
  const [palette, setPalette] = useState<PaletteId>('atmospheric');
  const [radarOpacity, setRadarOpacity] = useState(0.84);
  const [smoothRadar, setSmoothRadar] = useState(true);
  const [activeRegionId, setActiveRegionId] = useState('north-america');
  const [cameraCommand, setCameraCommand] = useState<CameraCommand | null>(null);

  // Timeline animation — initialized synchronously so live radar fetches at t=0ms!
  const [frames, setFrames] = useState<TimelineFrame[]>(() => buildInitialTimeline(11));
  const [activeFrameIndex, setActiveFrameIndex] = useState(10);
  const [isPlaying, setIsPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(1);
  const [timelineLoading, setTimelineLoading] = useState(false);

  // Overlays
  const [overlays, setOverlays] = useState<OverlayState>({
    satellite: 'off',
    nwsAlerts: true,
    spcOutlook: false,
    stormReports: false,
    radarDomes: true,
    rangeRings: true,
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
  const [selectedMoment, setSelectedMoment] = useState<SingleSiteProduct>('REF');
  const [selectedElevationDeg, setSelectedElevationDeg] = useState<number>(0.5);
  const [tdwrProduct, setTdwrProduct] = useState<TdwrProduct>('bref1');

  // Interactive Location Drawer, Alert Dialog, Cursor Telemetry
  const [selectedPin, setSelectedPin] = useState<{ lat: number; lon: number } | null>(null);
  const [pointWeather, setPointWeather] = useState<PointWeather | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [activeAlert, setActiveAlert] = useState<WeatherAlertFeature | null>(null);
  const [telemetry, setTelemetry] = useState<CursorTelemetry | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const pageVisibleRef = useRef(true);

  // Sync <meta name="color-scheme">, localStorage, media query & cross-tab storage
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) {
      meta.content = colorSchemePref === 'system' ? 'light dark' : colorSchemePref;
    }
    try {
      if (colorSchemePref === 'system') localStorage.removeItem(SCHEME_KEY);
      else localStorage.setItem(SCHEME_KEY, colorSchemePref);
    } catch {
      // Ignore storage failures
    }
  }, [colorSchemePref]);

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
      clearRadomeTileCache();
    }
    try {
      const nextFrames = await fetchRadarTimeline(11);
      setFrames(nextFrames);
      setActiveFrameIndex((prev) =>
        clearCache ? nextFrames.length - 1 : Math.min(prev, nextFrames.length - 1),
      );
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

    // Defer ECCC GetCapabilities XML by 2.6s so it doesn't compete on geo.weather.gc.ca's
    // HTTP/1.1 6-connection pool while initial live radar tiles are streaming in!
    const initSyncTimer = window.setTimeout(() => {
      if (pageVisibleRef.current) {
        fetchRadarTimeline(11)
          .then((nextFrames) => {
            setFrames(nextFrames);
          })
          .catch(() => {});
      }
    }, 2600);

    const interval = setInterval(() => {
      if (pageVisibleRef.current) refreshLiveFeeds(false);
    }, 5 * 60 * 1000);
    return () => {
      clearTimeout(initSyncTimer);
      clearInterval(interval);
    };
  }, [refreshLiveFeeds]);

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
          setSelectedElevationDeg(elevs[0]);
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

  // Playback timer
  useEffect(() => {
    if (!isPlaying || frames.length <= 1) return;
    const baseMs = 620 / speed;
    const id = window.setInterval(() => {
      if (!pageVisibleRef.current) return;
      setActiveFrameIndex((prev) => (prev >= frames.length - 1 ? 0 : prev + 1));
    }, baseMs);
    return () => clearInterval(id);
  }, [isPlaying, frames.length, speed]);

  // Global keyboard shortcuts (Space = play/pause, Arrows = step, P = Pro, Esc = dismiss drawer)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        setIsPlaying((p) => !p);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIsPlaying(false);
        setActiveFrameIndex((idx) => (idx <= 0 ? Math.max(0, frames.length - 1) : idx - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIsPlaying(false);
        setActiveFrameIndex((idx) => (idx >= frames.length - 1 ? 0 : idx + 1));
      } else if (e.key.toLowerCase() === 'p' && !e.metaKey && !e.ctrlKey) {
        setProMode((v) => !v);
      } else if (e.key === 'Escape') {
        setPointWeather(null);
        setSelectedPin(null);
        setWeatherError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [frames.length]);

  const handleSelectStation = useCallback(
    (station: RadarStation | null) => {
      setSelectedStation(station);
      if (!station) {
        requestIdRef.current++;
        setLevel2Volume(null);
        setLevel2Scans([]);
        setLevel2Status(null);
        setLevel2Error(null);
        return;
      }

      setProMode(true);
      setIsPlaying(false);
      setCameraCommand({
        center: [station.lon, station.lat],
        zoom: station.stationType === 'TDWR' ? 8.1 : 6.7,
        nonce: Date.now(),
      });

      if (station.stationType === 'WSR-88D') {
        setLevel2Volume(null);
        setLevel2Scans([]);
        setSelectedMoment('REF');
        triggerLevel2Load(station.id);
      } else {
        requestIdRef.current++;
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

  const handleSelectRegion = useCallback((region: RegionPreset) => {
    setActiveRegionId(region.id);
    if (region.suggestedComposite) {
      setCompositeMode(region.suggestedComposite);
    }
    setCameraCommand({
      center: region.center,
      zoom: region.zoom,
      nonce: Date.now(),
    });
  }, []);

  const handleSelectSearchResult = useCallback(
    (result: SearchResult) => {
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
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        setCameraCommand({
          center: [longitude, latitude],
          zoom: 7.6,
          nonce: Date.now(),
        });
        inspectPoint(latitude, longitude);
      },
      () => {
        // Permission denied or unavailable
      },
      { enableHighAccuracy: false, timeout: 6000 },
    );
  }, [inspectPoint]);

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
    <main className="radome-shell">
      <RadarMap
        theme={resolvedTheme}
        compositeMode={compositeMode}
        palette={palette}
        radarOpacity={radarOpacity}
        smoothRadar={smoothRadar}
        frames={frames}
        activeFrameIndex={activeFrameIndex}
        isPlaying={isPlaying}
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
        cameraCommand={cameraCommand}
        onMapClick={(lat, lon) => inspectPoint(lat, lon)}
        onSelectStation={handleSelectStation}
        onSelectAlert={setActiveAlert}
        onTelemetryChange={setTelemetry}
      />

      <TopBar
        proMode={proMode}
        onTogglePro={() => setProMode((v) => !v)}
        statusLabel={statusLabel}
        isLoading={timelineLoading || Boolean(level2Status)}
        stations={stations}
        activeRegionId={activeRegionId}
        onSelectRegion={handleSelectRegion}
        onSelectSearchResult={handleSelectSearchResult}
        onLocateMe={handleLocateMe}
        alertsCount={alertsList.length}
        alertsEnabled={overlays.nwsAlerts}
        onToggleAlerts={() =>
          setOverlays((o) => ({ ...o, nwsAlerts: !o.nwsAlerts }))
        }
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
      />

      {proMode && (
        <ProDock
          compositeMode={compositeMode}
          onChangeCompositeMode={(m) => {
            setCompositeMode(m);
            if (m === 'europe-beta') {
              setActiveRegionId('europe');
              setCameraCommand({ center: [14.5, 55.2], zoom: 4.45, nonce: Date.now() });
            }
          }}
          palette={palette}
          onChangePalette={setPalette}
          overlays={overlays}
          onUpdateOverlays={(patch) => setOverlays((o) => ({ ...o, ...patch }))}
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

      <TelemetryBar telemetry={telemetry} units={units} proMode={proMode} />

      <TimelineDock
        frames={frames}
        activeIndex={activeFrameIndex}
        isPlaying={isPlaying}
        speed={speed}
        onTogglePlay={() => setIsPlaying((p) => !p)}
        onChangeIndex={(idx) => {
          setIsPlaying(false);
          setActiveFrameIndex(idx);
        }}
        onCycleSpeed={() =>
          setSpeed((s) => (s === 1 ? 2 : s === 2 ? 0.5 : 1))
        }
        onRefresh={() => refreshLiveFeeds(true)}
        palette={palette}
        compositeMode={compositeMode}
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
