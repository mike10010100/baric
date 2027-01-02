import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { clearRegisteredLazyCaches } from '../providers/lazyCacheRegistry';
import {
  buildForecastFrames,
  buildInitialTimeline,
  fetchHrrrMetadata,
  fetchJmaTargetTimes,
  fetchNoaaErrTimes,
  fetchRadarTimeline,
  fetchRainViewerFrames,
  hasNoaaErrTimes,
  hasRainViewerManifest,
  type HrrrRunMeta,
} from '../providers/registry';
import { clearBaricTileCache } from '../providers/tileHarmonizer';
import type { RadarQualityState, SatelliteMode, TimelineFrame } from '../types/radar';

export interface UseRadarTimelineOptions {
  initialFutureEnabled?: boolean;
  lightningEnabled: boolean;
  satelliteMode: SatelliteMode;
  isSingleWsrRef: RefObject<boolean>;
  pageVisibleRef: RefObject<boolean>;
  onRefreshAlerts: () => void;
  onRefreshStormTracks: () => void;
  onClearTelemetry: () => void;
}

function currentLightningBucket(): number {
  return Math.floor(Date.now() / 120_000);
}

function currentSatelliteBucket(periodMs = 300_000): number {
  return Math.floor(Date.now() / periodMs);
}

function clearLiveCaches(): void {
  clearBaricTileCache();
  clearRegisteredLazyCaches();
}

function triggerSecondaryFeeds(clearCache: boolean, onRefreshAlerts: () => void): void {
  onRefreshAlerts();
  void fetchJmaTargetTimes(clearCache).catch(() => {});
  if (hasRainViewerManifest()) {
    void fetchRainViewerFrames(clearCache).catch(() => {});
  }
  if (hasNoaaErrTimes()) {
    void fetchNoaaErrTimes(clearCache).catch(() => {});
  }
}

export function useRadarTimeline({
  initialFutureEnabled,
  lightningEnabled,
  satelliteMode,
  isSingleWsrRef,
  pageVisibleRef,
  onRefreshAlerts,
  onRefreshStormTracks,
  onClearTelemetry,
}: UseRadarTimelineOptions) {
  const [observedFrames, setObservedFrames] = useState<TimelineFrame[]>(() =>
    buildInitialTimeline(10),
  );
  const [futureEnabled, setFutureEnabled] = useState<boolean>(initialFutureEnabled ?? false);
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
  const [loopPrimed, setLoopPrimed] = useState<boolean>(initialFutureEnabled ?? false);
  const [canadaLoopPrimed, setCanadaLoopPrimed] = useState(false);
  const [radarQuality, setRadarQuality] = useState<RadarQualityState>('loading');
  const [readyFrames, setReadyFrames] = useState<number[]>([]);
  const [speed, setSpeed] = useState<number>(1);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [lightningBucket, setLightningBucket] = useState<number>(currentLightningBucket);
  const [satelliteBucket, setSatelliteBucket] = useState<number>(() =>
    currentSatelliteBucket(600_000),
  );

  const mountedRef = useRef(true);
  const futureEnabledRef = useRef(futureEnabled);
  const lightningEnabledRef = useRef(lightningEnabled);
  const satelliteModeRef = useRef(satelliteMode);
  const framesLenRef = useRef(frames.length);
  const onRefreshAlertsRef = useRef(onRefreshAlerts);
  const onRefreshStormTracksRef = useRef(onRefreshStormTracks);

  useEffect(() => {
    futureEnabledRef.current = futureEnabled;
    lightningEnabledRef.current = lightningEnabled;
    satelliteModeRef.current = satelliteMode;
    framesLenRef.current = frames.length;
    onRefreshAlertsRef.current = onRefreshAlerts;
    onRefreshStormTracksRef.current = onRefreshStormTracks;
  }, [
    futureEnabled,
    lightningEnabled,
    satelliteMode,
    frames.length,
    onRefreshAlerts,
    onRefreshStormTracks,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncFramesAndHrrr = useCallback(async (clearCache: boolean) => {
    const nextFrames = await fetchRadarTimeline(10);
    if (!mountedRef.current) return;
    setObservedFrames(nextFrames);
    setActiveFrameIndex((prev) =>
      clearCache ? nextFrames.length - 1 : Math.min(prev, nextFrames.length - 1),
    );
    if (futureEnabledRef.current) {
      const meta = await fetchHrrrMetadata().catch(() => null);
      if (mountedRef.current && meta) setHrrrMeta(meta);
    }
  }, []);

  const refreshLiveFeeds = useCallback(
    async (clearCache = false) => {
      if (clearCache) {
        setTimelineLoading(true);
        clearLiveCaches();
      }
      if (lightningEnabledRef.current || clearCache) {
        setLightningBucket(currentLightningBucket());
      }
      if (satelliteModeRef.current !== 'off' || clearCache) {
        setSatelliteBucket(currentSatelliteBucket(600_000));
      }
      onRefreshStormTracksRef.current();
      try {
        await syncFramesAndHrrr(clearCache);
      } catch {
        // Keep current timeline frames if refresh temporarily fails
      } finally {
        if (clearCache && mountedRef.current) setTimelineLoading(false);
      }
      triggerSecondaryFeeds(clearCache, onRefreshAlertsRef.current);
    },
    [syncFramesAndHrrr],
  );

  // Initial NOAA OpenGeo timeline fetch + jittered 5–6 minute refresh timer
  useEffect(() => {
    let cancelled = false;
    fetchRadarTimeline(10)
      .then((nextFrames) => {
        if (!cancelled) setObservedFrames(nextFrames);
      })
      .catch(() => {});

    let refreshTimer: number | null = null;
    const scheduleRefresh = () => {
      const jitterMs = Math.floor(Math.random() * 60_000);
      refreshTimer = window.setTimeout(
        () => {
          if (pageVisibleRef.current) void refreshLiveFeeds(false);
          scheduleRefresh();
        },
        5 * 60 * 1000 + jitterMs,
      );
    };
    scheduleRefresh();
    return () => {
      cancelled = true;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
    };
  }, [pageVisibleRef, refreshLiveFeeds]);

  // Fetch HRRR model init timestamp lazily whenever Future Radar is turned on
  useEffect(() => {
    if (!futureEnabled || hrrrMeta) return undefined;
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

  // Keep GLM Lightning fresh every 2 minutes while active and tab is visible
  useEffect(() => {
    if (!lightningEnabled) return undefined;
    const timer = window.setInterval(
      () => {
        if (pageVisibleRef.current) {
          setLightningBucket(currentLightningBucket());
        }
      },
      2 * 60 * 1000,
    );
    return () => window.clearInterval(timer);
  }, [lightningEnabled, pageVisibleRef]);

  // Keep Global / GOES Satellite fresh every 5 minutes (matching GOES-19/18 CONUS 5m cadence)
  useEffect(() => {
    if (satelliteMode === 'off') return undefined;
    const timer = window.setInterval(
      () => {
        if (pageVisibleRef.current) {
          setSatelliteBucket(currentSatelliteBucket(300_000));
        }
      },
      5 * 60 * 1000,
    );
    return () => window.clearInterval(timer);
  }, [satelliteMode, pageVisibleRef]);

  const handleToggleFuture = useCallback(() => {
    setFutureEnabled((prev) => {
      const next = !prev;
      if (next) {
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

  const handlePrimeLoop = useCallback(() => {
    if (isSingleWsrRef.current || loopPrimed || framesLenRef.current <= 1) return;
    setLoopPrimed(true);
  }, [isSingleWsrRef, loopPrimed]);

  const primeCompositeLoop = useCallback(() => {
    if (!isSingleWsrRef.current && framesLenRef.current > 1) {
      setLoopPrimed(true);
      setCanadaLoopPrimed(true);
    }
  }, [isSingleWsrRef]);

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      const next = !prev;
      if (next && !isSingleWsrRef.current && framesLenRef.current > 1) {
        setLoopPrimed(true);
        setCanadaLoopPrimed(true);
      }
      return next;
    });
  }, [isSingleWsrRef]);

  const handleChangeTimelineIndex = useCallback(
    (idx: number) => {
      setIsPlaying(false);
      onClearTelemetry();
      setLoopPrimed(true);
      setCanadaLoopPrimed(true);
      setActiveFrameIndex(idx);
    },
    [onClearTelemetry],
  );

  const handleCycleSpeed = useCallback(() => {
    setSpeed((s) => (s === 1 ? 2 : s === 2 ? 0.5 : 1));
  }, []);

  const resetLoopOnModeChange = useCallback(() => {
    setIsPlaying(false);
    setLoopPrimed(false);
    setCanadaLoopPrimed(false);
  }, []);

  const bumpLightningBucket = useCallback(() => {
    setLightningBucket(currentLightningBucket());
  }, []);

  const bumpSatelliteBucket = useCallback(() => {
    setSatelliteBucket(currentSatelliteBucket(300_000));
  }, []);

  return {
    futureEnabled,
    frames,
    liveFrameIndex,
    activeFrameIndex,
    setActiveFrameIndex,
    isPlaying,
    setIsPlaying,
    loopPrimed,
    setLoopPrimed,
    canadaLoopPrimed,
    setCanadaLoopPrimed,
    radarQuality,
    setRadarQuality,
    readyFrames,
    setReadyFrames,
    speed,
    handleCycleSpeed,
    timelineLoading,
    lightningBucket,
    satelliteBucket,
    bumpLightningBucket,
    bumpSatelliteBucket,
    refreshLiveFeeds,
    handleToggleFuture,
    handlePrimeLoop,
    primeCompositeLoop,
    handleTogglePlay,
    handleChangeTimelineIndex,
    resetLoopOnModeChange,
  };
}
