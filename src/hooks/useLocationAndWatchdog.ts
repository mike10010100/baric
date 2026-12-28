import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { CameraCommand } from '../map/RadarMap';
import {
  fetchAllActiveAlerts,
  fetchLocalStormReports,
  fetchPointNwsAlerts,
  fetchSpcDay1Outlook,
  findAlertsAtPoint,
  mergeAlertsForPoint,
} from '../providers/alerts';
import {
  buildWatchedPlaces,
  dismissWatchdogAlerts,
  dispatchNewWatchdogAlerts,
  evaluateAllWatchedPlaces,
  filterEffectiveWatchedStatuses,
  loadDismissedWatchdogAlerts,
  loadWatchdogLog,
  loadWatchdogRules,
  persistDismissedWatchdogAlerts,
  persistWatchdogLog,
  persistWatchdogRules,
  pickHeadlineAlert,
  syncBackgroundPushIfActive,
  syncWatchdogToServiceWorker,
  type WatchedPlaceStatus,
} from '../providers/alertWatchdog';
import { computePrecipEta } from '../providers/precipEta';
import { onSteeringUpdated } from '../providers/steeringFlow';
import { onTileFieldCached } from '../providers/tileHarmonizer';
import { fetchPointWeather } from '../providers/weather';
import type {
  AlertWatchdogRules,
  BuoyObservation,
  MetarObservation,
  PointWeather,
  RadarStation,
  SavedLocation,
  SnotelObservation,
  StormCellAttribute,
  StormTracksBundle,
  TimelineFrame,
  UnitPreferences,
  WatchdogLogEntry,
  WeatherAlertFeature,
} from '../types/radar';
import {
  findMatchingSavedLocation,
  loadSavedLocations,
  removeSavedLocationFromList,
  toggleSavedLocationInList,
} from '../utils/savedLocations';
import type { CameraView } from '../utils/urlState';
import { alertMatchesRegion } from './alertRegionMatch';

const LOCATION_KEY = 'baric:user-location';
const LEGACY_LOCATION_KEYS = ['oktas:user-location', 'radome:user-location'] as const;

export function readSavedLocation(): { lat: number; lon: number } | null {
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

function isValidCoords(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180
  );
}

function persistUserLocation(loc: { lat: number; lon: number }): void {
  try {
    // Store neighborhood-level (~1.1 km) rounded coordinates rather than raw GPS precision
    const coarse = {
      lat: Math.round(loc.lat * 100) / 100,
      lon: Math.round(loc.lon * 100) / 100,
    };
    localStorage.setItem(LOCATION_KEY, JSON.stringify(coarse));
  } catch {
    // Ignore storage errors
  }
}

export interface UseLocationAndWatchdogOptions {
  initialSavedLoc: { lat: number; lon: number } | null;
  initialPin?: { lat: number; lon: number };
  stations: RadarStation[];
  proMode: boolean;
  spcOutlookEnabled: boolean;
  stormReportsEnabled: boolean;
  stormTracksEnabled: boolean;
  frames: TimelineFrame[];
  cameraZoom: number;
  cameraViewRef: RefObject<CameraView>;
  winterPrecip: boolean;
  lightningBucket: number;
  units: UnitPreferences;
  activeRegionId: string;
  pageVisibleRef: RefObject<boolean>;
  userInteractedCameraRef: RefObject<boolean>;
  onFlyToCamera: (cmd: CameraCommand) => void;
  onMarkUrlDirty: () => void;
  onUserInteractedCamera: () => void;
}

async function executeWatchdogPass(params: {
  places: ReturnType<typeof buildWatchedPlaces>;
  rules: AlertWatchdogRules;
  alertsList: WeatherAlertFeature[];
  frames: TimelineFrame[];
  mapZoom: number;
  winterPrecip: boolean;
  lightningBucket: number;
  units: UnitPreferences;
  signal: AbortSignal;
  isActive: () => boolean;
  setWatchedStatuses: (s: WatchedPlaceStatus[]) => void;
  setAlertLog: (updater: (prev: WatchdogLogEntry[]) => WatchdogLogEntry[]) => void;
}): Promise<void> {
  const nextStatuses = await evaluateAllWatchedPlaces({
    places: params.places,
    rules: params.rules,
    alertsList: params.alertsList,
    frames: params.frames,
    mapZoom: params.mapZoom,
    winterPrecip: params.winterPrecip,
    lightningBucket: params.lightningBucket,
    units: params.units,
    signal: params.signal,
  });
  if (!params.isActive() || params.signal.aborted) return;
  params.setWatchedStatuses(nextStatuses);

  const newlyFired = await dispatchNewWatchdogAlerts(nextStatuses, params.rules);
  if (params.isActive() && newlyFired.length > 0) {
    params.setAlertLog((prev) => {
      const merged = [...newlyFired, ...prev].slice(0, 20);
      persistWatchdogLog(merged);
      return merged;
    });
  }
}

export function useLocationAndWatchdog({
  initialSavedLoc,
  initialPin,
  stations,
  proMode,
  spcOutlookEnabled,
  stormReportsEnabled,
  stormTracksEnabled,
  frames,
  cameraZoom,
  cameraViewRef,
  winterPrecip,
  lightningBucket,
  units,
  activeRegionId,
  pageVisibleRef,
  userInteractedCameraRef,
  onFlyToCamera,
  onMarkUrlDirty,
  onUserInteractedCamera,
}: UseLocationAndWatchdogOptions) {
  const [userLocation, setUserLocation] = useState<{ lat: number; lon: number } | null>(
    initialSavedLoc,
  );
  const [locating, setLocating] = useState(
    () => typeof navigator !== 'undefined' && Boolean(navigator.geolocation),
  );
  const [selectedPin, setSelectedPin] = useState<{ lat: number; lon: number } | null>(
    initialPin ?? null,
  );
  const [selectedPinTargetTimeMs, setSelectedPinTargetTimeMs] = useState<number | null>(null);
  const [savedLocations, setSavedLocations] = useState<SavedLocation[]>(loadSavedLocations);
  const [radarCacheTick, setRadarCacheTick] = useState(0);

  const [alertsList, setAlertsList] = useState<WeatherAlertFeature[]>([]);
  const [alertsGeoJson, setAlertsGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [spcGeoJson, setSpcGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [lsrGeoJson, setLsrGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [stormTracksBundle, setStormTracksBundle] = useState<StormTracksBundle | null>(null);
  const [selectedStormCell, setSelectedStormCell] = useState<StormCellAttribute | null>(null);
  const [selectedBuoy, setSelectedBuoy] = useState<BuoyObservation | null>(null);
  const [selectedMetar, setSelectedMetar] = useState<MetarObservation | null>(null);
  const [selectedSnotel, setSelectedSnotel] = useState<SnotelObservation | null>(null);

  const [pointWeather, setPointWeather] = useState<PointWeather | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [activeAlert, setActiveAlert] = useState<WeatherAlertFeature | null>(null);
  const [alertRules, setAlertRules] = useState<AlertWatchdogRules>(loadWatchdogRules);
  const [alertCenterOpen, setAlertCenterOpen] = useState(false);
  const [watchedStatuses, setWatchedStatuses] = useState<WatchedPlaceStatus[]>([]);
  const [watchdogChecking, setWatchdogChecking] = useState(false);
  const [alertLog, setAlertLog] = useState<WatchdogLogEntry[]>(loadWatchdogLog);
  const [dismissedAlerts, setDismissedAlerts] = useState<Record<string, number>>(
    loadDismissedWatchdogAlerts,
  );

  const mountedRef = useRef(true);
  const pointWeatherReqIdRef = useRef(0);
  const stormTracksEnabledRef = useRef(stormTracksEnabled);
  const runWatchdogRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    stormTracksEnabledRef.current = stormTracksEnabled;
  }, [stormTracksEnabled]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshAlerts = useCallback(() => {
    fetchAllActiveAlerts()
      .then((bundle) => {
        if (!mountedRef.current) return;
        setAlertsList(bundle.alerts);
        setAlertsGeoJson(bundle.geojson);
      })
      .catch(() => {
        // Silently degrade if alert feeds are temporarily unavailable
      });
  }, []);

  const refreshStormTracks = useCallback(() => {
    if (!stormTracksEnabledRef.current) return;
    void import('../providers/stormTracks')
      .then(({ fetchNexradStormTracks }) =>
        fetchNexradStormTracks(undefined, cameraViewRef.current.center),
      )
      .then((bundle) => {
        if (!mountedRef.current) return;
        setStormTracksBundle(bundle);
        setSelectedStormCell((prev) => (prev ? (bundle.cellsById[prev.id] ?? null) : null));
      })
      .catch(() => {});
  }, [cameraViewRef]);

  // Load multi-agency alerts & run startup geolocation on mount
  useEffect(() => {
    let cancelled = false;
    fetchAllActiveAlerts()
      .then((bundle) => {
        if (cancelled) return;
        setAlertsList(bundle.alerts);
        setAlertsGeoJson(bundle.geojson);
      })
      .catch(() => {});

    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (cancelled) return;
          setLocating(false);
          const lat = pos.coords.latitude;
          const lon = pos.coords.longitude;
          if (!isValidCoords(lat, lon)) return;
          const loc = { lat, lon };
          setUserLocation(loc);
          persistUserLocation(loc);
          if (!userInteractedCameraRef.current) {
            onFlyToCamera({ center: [loc.lon, loc.lat], zoom: 6.4, nonce: Date.now() });
          }
        },
        () => {
          if (!cancelled) setLocating(false);
        },
        { enableHighAccuracy: false, maximumAge: 300000, timeout: 8000 },
      );
    }

    return () => {
      cancelled = true;
    };
  }, [onFlyToCamera, userInteractedCameraRef]);

  // On-demand fetch for Pro overlays (SPC Day 1 & Local Storm Reports)
  useEffect(() => {
    if (!proMode || !spcOutlookEnabled || spcGeoJson) return undefined;
    let cancelled = false;
    fetchSpcDay1Outlook()
      .then((gj) => {
        if (!cancelled) setSpcGeoJson(gj);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [proMode, spcOutlookEnabled, spcGeoJson]);

  useEffect(() => {
    if (!proMode || !stormReportsEnabled || lsrGeoJson) return undefined;
    let cancelled = false;
    fetchLocalStormReports()
      .then((gj) => {
        if (!cancelled) setLsrGeoJson(gj);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [proMode, stormReportsEnabled, lsrGeoJson]);

  // On-demand fetch & 3-minute visibility-aware refresh for live IEM NEXRAD Storm Tracks
  useEffect(() => {
    if (!stormTracksEnabled) return undefined;
    const ctrl = new AbortController();
    const loadTracks = () => {
      void import('../providers/stormTracks')
        .then(({ fetchNexradStormTracks }) =>
          fetchNexradStormTracks(ctrl.signal, cameraViewRef.current.center),
        )
        .then((bundle) => {
          setStormTracksBundle(bundle);
          setSelectedStormCell((prev) => (prev ? (bundle.cellsById[prev.id] ?? null) : null));
        })
        .catch(() => {});
    };
    loadTracks();
    const timer = window.setInterval(
      () => {
        if (pageVisibleRef.current) loadTracks();
      },
      3 * 60 * 1000,
    );
    return () => {
      ctrl.abort();
      window.clearInterval(timer);
    };
  }, [stormTracksEnabled, pageVisibleRef, cameraViewRef]);

  const closeLocationInspector = useCallback(() => {
    pointWeatherReqIdRef.current++;
    setWeatherLoading(false);
    setSelectedStormCell(null);
    setSelectedBuoy(null);
    setSelectedMetar(null);
    setSelectedSnotel(null);
    setPointWeather(null);
    setSelectedPin(null);
    setSelectedPinTargetTimeMs(null);
    setWeatherError(null);
  }, []);

  const inspectPoint = useCallback(
    (
      lat: number,
      lon: number,
      labelOverride?: string,
      buoyOverride: BuoyObservation | null = null,
      metarOverride: MetarObservation | null = null,
      targetTimeMs: number | null = null,
      snotelOverride: SnotelObservation | null = null,
    ) => {
      if (!isValidCoords(lat, lon)) return;
      const settingsPop = document.getElementById('baric-settings-popover');
      try {
        if (settingsPop?.matches(':popover-open')) settingsPop.hidePopover?.();
      } catch {
        // Ignore if Popover API is unavailable
      }
      const reqId = ++pointWeatherReqIdRef.current;
      onMarkUrlDirty();
      setSelectedStormCell(null);
      setSelectedBuoy(buoyOverride);
      setSelectedMetar(metarOverride);
      setSelectedSnotel(snotelOverride);
      setSelectedPin({ lat, lon });
      setSelectedPinTargetTimeMs(targetTimeMs);
      setWeatherLoading(true);
      setWeatherError(null);
      fetchPointWeather(lat, lon, stations, labelOverride)
        .then((w) => {
          if (!mountedRef.current || reqId !== pointWeatherReqIdRef.current) return;
          setPointWeather(w);
          setWeatherLoading(false);
        })
        .catch((err) => {
          if (!mountedRef.current || reqId !== pointWeatherReqIdRef.current) return;
          setWeatherLoading(false);
          setWeatherError(err instanceof Error ? err.message : 'Unable to fetch forecast');
        });
    },
    [onMarkUrlDirty, stations],
  );

  // Hydrate deep-linked forecast pin once on mount
  const deepLinkPinHydratedRef = useRef(false);
  useEffect(() => {
    if (deepLinkPinHydratedRef.current || !initialPin) return;
    deepLinkPinHydratedRef.current = true;
    inspectPoint(initialPin.lat, initialPin.lon);
  }, [initialPin, inspectPoint]);

  const handleSelectStormCell = useCallback((cell: StormCellAttribute | null) => {
    setSelectedStormCell(cell);
    if (cell) {
      pointWeatherReqIdRef.current++;
      setWeatherLoading(false);
      setPointWeather(null);
      setSelectedPin(null);
      setWeatherError(null);
    }
  }, []);

  const handleLocateMe = useCallback(() => {
    onUserInteractedCamera();
    onMarkUrlDirty();
    if (userLocation) {
      onFlyToCamera({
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
        if (!isValidCoords(lat, lon)) return;
        const loc = { lat, lon };
        setUserLocation(loc);
        persistUserLocation(loc);
        onFlyToCamera({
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
  }, [inspectPoint, onFlyToCamera, onMarkUrlDirty, onUserInteractedCamera, userLocation]);

  const [selectedPinZoneState, setSelectedPinZoneState] = useState<{
    key: string;
    alerts: WeatherAlertFeature[];
  }>({ key: '', alerts: [] });

  const selectedPinLat = selectedPin?.lat ?? null;
  const selectedPinLon = selectedPin?.lon ?? null;
  const selectedPinKey =
    selectedPinLat !== null && selectedPinLon !== null
      ? `${selectedPinLat.toFixed(3)},${selectedPinLon.toFixed(3)}`
      : '';

  useEffect(() => {
    if (selectedPinLat === null || selectedPinLon === null) return undefined;
    const key = `${selectedPinLat.toFixed(3)},${selectedPinLon.toFixed(3)}`;
    let cancelled = false;
    void fetchPointNwsAlerts(selectedPinLat, selectedPinLon)
      .then((zoneAlerts) => {
        if (!cancelled) setSelectedPinZoneState({ key, alerts: zoneAlerts });
      })
      .catch(() => {
        if (!cancelled) setSelectedPinZoneState({ key, alerts: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPinLat, selectedPinLon]);

  const pointAlerts = useMemo(() => {
    if (!selectedPin) return [];
    const polyMatches =
      alertsList.length > 0 ? findAlertsAtPoint(selectedPin.lat, selectedPin.lon, alertsList) : [];
    const zoneMatches =
      selectedPinZoneState.key === selectedPinKey ? selectedPinZoneState.alerts : [];
    return mergeAlertsForPoint(polyMatches, zoneMatches);
  }, [selectedPin, selectedPinKey, alertsList, selectedPinZoneState]);

  // Refresh Precip ETA reactively if radar/nowcast tiles or steering winds update while drawer is open
  useEffect(() => {
    if (!pointWeather) return undefined;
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
    if (!pointWeather || radarCacheTick < 0) return null;
    return computePrecipEta(pointWeather, frames, cameraZoom, winterPrecip);
  }, [pointWeather, frames, cameraZoom, winterPrecip, radarCacheTick]);

  const isCurrentPinSaved = useMemo(() => {
    if (!pointWeather) return false;
    return Boolean(findMatchingSavedLocation(savedLocations, pointWeather.lat, pointWeather.lon));
  }, [savedLocations, pointWeather]);

  const handleToggleSaveCurrentPin = useCallback(() => {
    if (!pointWeather) return;
    setSavedLocations(
      (prev) =>
        toggleSavedLocationInList(prev, {
          name: pointWeather.placeName,
          lat: pointWeather.lat,
          lon: pointWeather.lon,
        }).next,
    );
  }, [pointWeather]);

  const handleSelectSavedLocation = useCallback(
    (loc: SavedLocation) => {
      onUserInteractedCamera();
      onFlyToCamera({
        center: [loc.lon, loc.lat],
        zoom: 7.4,
        nonce: Date.now(),
        bottomSheetPadding: true,
      });
      inspectPoint(loc.lat, loc.lon, loc.name);
    },
    [inspectPoint, onFlyToCamera, onUserInteractedCamera],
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

  const handleDismissWatchdogAlert = useCallback(
    (alert: { dedupeKey: string; officialAlert?: WeatherAlertFeature }) => {
      setDismissedAlerts((prev) => {
        const next = dismissWatchdogAlerts(prev, [
          { dedupeKey: alert.dedupeKey, isOfficial: Boolean(alert.officialAlert) },
        ]);
        persistDismissedWatchdogAlerts(next);
        return next;
      });
    },
    [],
  );

  const handleClearAlertLog = useCallback(() => {
    const itemsToDismiss: Array<{ dedupeKey: string; isOfficial?: boolean }> = [];
    for (const st of watchedStatuses) {
      for (const item of st.activeAlerts) {
        itemsToDismiss.push({
          dedupeKey: item.dedupeKey,
          isOfficial: Boolean(item.officialAlert),
        });
      }
    }
    for (const entry of alertLog) {
      itemsToDismiss.push({
        dedupeKey: entry.dedupeKey,
        isOfficial: entry.dedupeKey.startsWith('official:'),
      });
    }
    if (itemsToDismiss.length > 0) {
      setDismissedAlerts((prev) => {
        const next = dismissWatchdogAlerts(prev, itemsToDismiss);
        persistDismissedWatchdogAlerts(next);
        return next;
      });
    }
    setAlertLog([]);
    persistWatchdogLog([]);
  }, [alertLog, watchedStatuses]);

  const watchedPlaces = useMemo(
    () => buildWatchedPlaces(userLocation, savedLocations),
    [userLocation, savedLocations],
  );

  // Sync watched locations & alert rules to Service Worker Cache Storage + Periodic Background Sync
  useEffect(() => {
    void syncWatchdogToServiceWorker(watchedPlaces, alertRules);
  }, [watchedPlaces, alertRules]);

  // Debounced sync to baric-api when Background Push is enabled
  useEffect(() => {
    if (!alertRules.backgroundPush) return undefined;
    const timer = window.setTimeout(() => {
      void syncBackgroundPushIfActive(watchedPlaces, alertRules, units);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [watchedPlaces, alertRules, units]);

  // Listen for Service Worker notification clicks so tapping an OS alert flies straight to that spot
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;
    const onSwMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; lat?: number; lon?: number } | undefined;
      if (
        msg?.type === 'BARIC_FOCUS_ALERT' &&
        typeof msg.lat === 'number' &&
        typeof msg.lon === 'number' &&
        isValidCoords(msg.lat, msg.lon)
      ) {
        onUserInteractedCamera();
        onFlyToCamera({ center: [msg.lon, msg.lat], zoom: 8.4, nonce: Date.now() });
        inspectPoint(msg.lat, msg.lon);
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, [inspectPoint, onFlyToCamera, onUserInteractedCamera]);

  // Dark Sky Hyperlocal Watchdog evaluator
  useEffect(() => {
    if (watchedPlaces.length === 0) {
      runWatchdogRef.current = null;
      return undefined;
    }
    const ctrl = new AbortController();
    let active = true;

    const runCheck = async () => {
      if (!active) return;
      setWatchdogChecking(true);
      try {
        await executeWatchdogPass({
          places: watchedPlaces,
          rules: alertRules,
          alertsList,
          frames,
          mapZoom: cameraViewRef.current.zoom,
          winterPrecip,
          lightningBucket,
          units,
          signal: ctrl.signal,
          isActive: () => active,
          setWatchedStatuses,
          setAlertLog,
        });
      } catch {
        // Silently degrade if background watchdog evaluation fails transiently
      } finally {
        if (active) setWatchdogChecking(false);
      }
    };

    runWatchdogRef.current = runCheck;
    const bootTimer = window.setTimeout(runCheck, 1200);
    const pollTimer = window.setInterval(
      () => {
        if (pageVisibleRef.current) void runCheck();
      },
      5 * 60 * 1000,
    );

    return () => {
      active = false;
      runWatchdogRef.current = null;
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
    cameraViewRef,
    pageVisibleRef,
  ]);

  const effectiveWatchedStatuses = useMemo(
    () =>
      filterEffectiveWatchedStatuses(watchedStatuses, watchedPlaces, alertRules, dismissedAlerts),
    [watchedStatuses, watchedPlaces, alertRules, dismissedAlerts],
  );

  const personalAlertsCount = useMemo(
    () => effectiveWatchedStatuses.reduce((sum, s) => sum + s.activeAlerts.length, 0),
    [effectiveWatchedStatuses],
  );

  const headlineWatchdog = useMemo(
    () => pickHeadlineAlert(effectiveWatchedStatuses, alertRules),
    [effectiveWatchedStatuses, alertRules],
  );

  const regionAlertsCount = useMemo(
    () => alertsList.filter((a) => alertMatchesRegion(a, activeRegionId)).length,
    [alertsList, activeRegionId],
  );

  const handleCloseAlertCenter = useCallback(() => {
    setAlertCenterOpen(false);
  }, []);

  const handleRefreshWatchdogNow = useCallback(() => {
    void runWatchdogRef.current?.();
  }, []);

  const handleFlyToWatchedPlace = useCallback(
    (lat: number, lon: number, name: string) => {
      setAlertCenterOpen(false);
      onUserInteractedCamera();
      onFlyToCamera({ center: [lon, lat], zoom: 8.2, nonce: Date.now() });
      inspectPoint(lat, lon, name);
    },
    [inspectPoint, onFlyToCamera, onUserInteractedCamera],
  );

  return {
    userLocation,
    locating,
    selectedPin,
    selectedPinTargetTimeMs,
    savedLocations,
    alertsList,
    alertsGeoJson,
    spcGeoJson,
    lsrGeoJson,
    stormTracksBundle,
    selectedStormCell: stormTracksEnabled ? selectedStormCell : null,
    selectedBuoy,
    selectedMetar,
    selectedSnotel,
    pointWeather,
    weatherLoading,
    weatherError,
    activeAlert,
    setActiveAlert,
    alertRules,
    alertCenterOpen,
    setAlertCenterOpen,
    watchedStatuses: effectiveWatchedStatuses,
    watchdogChecking,
    alertLog,
    pointAlerts,
    pointPrecipEta,
    isCurrentPinSaved,
    watchedPlaces,
    personalAlertsCount,
    headlineWatchdog,
    regionAlertsCount,
    refreshAlerts,
    refreshStormTracks,
    inspectPoint,
    closeLocationInspector,
    handleSelectStormCell,
    handleLocateMe,
    handleToggleSaveCurrentPin,
    handleSelectSavedLocation,
    handleRemoveSavedLocation,
    handleAddWatchedPlace,
    handleUpdateAlertRules,
    handleToggleMutePlace,
    handleDismissWatchdogAlert,
    handleClearAlertLog,
    handleCloseAlertCenter,
    handleRefreshWatchdogNow,
    handleFlyToWatchedPlace,
  };
}
