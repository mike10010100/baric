import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  ChevronDown,
  ChevronUp,
  Loader2,
  Route,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { analyzeAirColumn24h, computeBestDryWindow } from '../providers/airColumnPhysics';
import { fetchAiEnsembleForecast, getCachedAiEnsemble } from '../providers/aiEnsemble';
import type { PrecipEtaSummary } from '../providers/precipEta';
import {
  describeWmoCode,
  fetchExtendedHourlyForecast,
  getCachedExtendedHourly,
} from '../providers/weather';
import type {
  AiEnsembleForecast,
  BuoyObservation,
  CompositeMode,
  EnsembleModelFilter,
  HourlyForecastPoint,
  MetarObservation,
  PointWeather,
  RadarStation,
  SnotelObservation,
  UnitPreferences,
  WeatherAlertFeature,
} from '../types/radar';
import { LocationEnsembleTab } from './location/LocationEnsembleTab';
import { LocationHourlyTab } from './location/LocationHourlyTab';
import {
  computePeakHourInfo,
  computeTenDayRange,
  findClosestHourlyIdx,
  fmtTemp,
  formatLocalIsoDate,
} from './location/locationFormatters';

interface LocationDrawerProps {
  weather: PointWeather | null;
  loading: boolean;
  error: string | null;
  pointAlerts: WeatherAlertFeature[];
  precipEta: PrecipEtaSummary | null;
  selectedBuoy?: BuoyObservation | null;
  selectedMetar?: MetarObservation | null;
  selectedSnotel?: SnotelObservation | null;
  wavesEnabled?: boolean;
  metarsEnabled?: boolean;
  compositeMode?: CompositeMode;
  targetTimeMs?: number | null;
  hasActiveTrip?: boolean;
  onReturnToTrip?: () => void;
  isSaved: boolean;
  onToggleSave: () => void;
  onOpenAlertCenter?: () => void;
  onPlanTripHere?: (lat: number, lon: number, label: string) => void;
  units: UnitPreferences;
  proMode?: boolean;
  onClose: () => void;
  onInspectStation: (station: RadarStation) => void;
  onOpenAlert: (alert: WeatherAlertFeature) => void;
}

type DrawerTab = '24h' | '10day';

const DRAWER_TABS: Array<{ id: DrawerTab; label: string }> = [
  { id: '24h', label: 'Now · 24h' },
  { id: '10day', label: '10-Day · Models' },
];

function DrawerPrecipEtaCard(props: { precipEta: PrecipEtaSummary }) {
  const { precipEta } = props;
  const hasBars = precipEta.bars.some((b) => b.level01 > 0);
  return (
    <div
      className={`precip-eta-card is-${precipEta.status} is-${precipEta.precipType}`}
      aria-label="Precipitation timing forecast"
    >
      <div className="precip-eta-top">
        <span className="precip-eta-headline">
          <span className="precip-eta-dot" aria-hidden="true" />
          {precipEta.headline}
        </span>
        <span className="precip-eta-source">{precipEta.sourceLabel}</span>
      </div>
      <div className="precip-eta-sub">{precipEta.subline}</div>
      {hasBars && (
        <div className="precip-eta-bars" aria-hidden="true">
          {precipEta.bars.map((b) => (
            <div key={b.offsetMin} className="eta-bar-col">
              <div className="eta-bar-track">
                <div
                  className={`eta-bar-fill is-${b.precipType}`}
                  style={{
                    height: b.level01 > 0 ? `${Math.max(14, Math.round(b.level01 * 100))}%` : '4%',
                    opacity: b.level01 > 0 ? 1 : 0.2,
                  }}
                />
              </div>
              <span className="eta-bar-lbl">{b.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function DrawerHeaderActions(props: {
  weather: PointWeather | null;
  loading: boolean;
  isSaved: boolean;
  expanded: boolean;
  hasActiveTrip?: boolean;
  onReturnToTrip?: () => void;
  onToggleSave: () => void;
  onPlanTripHere?: (lat: number, lon: number, label: string) => void;
  onOpenAlertCenter?: () => void;
  onToggleExpand: () => void;
}) {
  const {
    weather,
    loading,
    isSaved,
    expanded,
    hasActiveTrip,
    onReturnToTrip,
    onToggleSave,
    onPlanTripHere,
    onOpenAlertCenter,
    onToggleExpand,
  } = props;

  return (
    <div className="drawer-header-actions">
      {hasActiveTrip && onReturnToTrip && (
        <button
          type="button"
          className="drawer-action-btn drawer-trip-back-btn"
          onClick={onReturnToTrip}
          aria-label="Return to Trip Corridor planner"
          title="Back to Trip Corridor"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Trip</span>
        </button>
      )}
      {weather && !loading && (
        <>
          <button
            type="button"
            className={`drawer-action-btn drawer-save-btn ${isSaved ? 'is-saved' : ''}`}
            onClick={onToggleSave}
            aria-pressed={isSaved}
            aria-label={
              isSaved
                ? 'Watching — click to stop watching this place'
                : 'Watch this place in My Alerts'
            }
            title={
              isSaved ? 'Watching in My Alerts — click to unsave' : 'Watch in My Weather Alerts'
            }
          >
            <Star size={14} fill={isSaved ? 'currentColor' : 'none'} aria-hidden="true" />
            <span>{isSaved ? 'Watching' : 'Watch'}</span>
          </button>
          {!hasActiveTrip && onPlanTripHere && (
            <button
              type="button"
              className="drawer-action-btn"
              onClick={() => onPlanTripHere(weather.lat, weather.lon, weather.placeName)}
              aria-label="Plan weather trip corridor to this location"
              title="Plan time-shifted drive weather to this place"
            >
              <Route size={14} aria-hidden="true" />
              <span>Trip</span>
            </button>
          )}
          {onOpenAlertCenter && (
            <button
              type="button"
              className="drawer-action-btn"
              onClick={onOpenAlertCenter}
              aria-label="Open My Weather Alerts"
              title="Configure Dark Sky rain, lightning & warning alerts"
            >
              <Bell size={15} aria-hidden="true" />
              <span className="show-mobile-lbl">Alerts</span>
            </button>
          )}
        </>
      )}
      <button
        type="button"
        className="drawer-action-btn drawer-expand-btn"
        onClick={onToggleExpand}
        aria-expanded={expanded}
        aria-label={expanded ? 'Shrink weather sheet' : 'Expand weather sheet'}
        title={expanded ? 'Compact view' : 'Expand details'}
      >
        {expanded ? (
          <ChevronDown size={16} aria-hidden="true" />
        ) : (
          <ChevronUp size={16} aria-hidden="true" />
        )}
        <span className="show-mobile-lbl">{expanded ? 'Less' : 'More'}</span>
      </button>
    </div>
  );
}

function DrawerPointAlerts(props: {
  pointAlerts: WeatherAlertFeature[];
  onOpenAlert: (alert: WeatherAlertFeature) => void;
}) {
  const { pointAlerts, onOpenAlert } = props;
  if (pointAlerts.length === 0) return null;

  return (
    <div className="drawer-alerts">
      {pointAlerts.map((alert) => (
        <button
          key={alert.id}
          type="button"
          className="point-alert-banner"
          style={{ borderColor: alert.categoryColor }}
          onClick={() => onOpenAlert(alert)}
        >
          <AlertTriangle
            size={15}
            style={{ color: alert.categoryColor, flexShrink: 0 }}
            aria-hidden="true"
          />
          <span>
            <strong>{alert.event}</strong>
            <small>Tap to read official bulletin</small>
          </span>
        </button>
      ))}
    </div>
  );
}

function resolveNextTabIndex(key: string, curIdx: number, count: number): number {
  if (key === 'ArrowRight') return (curIdx + 1) % count;
  if (key === 'ArrowLeft') return (curIdx - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

function DrawerCoords(props: { weather: PointWeather | null }) {
  const { weather } = props;
  if (!weather) return null;
  return (
    <div className="drawer-coords">
      {Math.abs(weather.lat).toFixed(3)}°{weather.lat >= 0 ? 'N' : 'S'},{' '}
      {Math.abs(weather.lon).toFixed(3)}°{weather.lon >= 0 ? 'E' : 'W'}
    </div>
  );
}

function useLocationEnsemble(weather: PointWeather | null, activeTab: DrawerTab, locKey: string) {
  const [ensembleFetchState, setEnsembleFetchState] = useState<{
    key: string;
    data: AiEnsembleForecast | null;
    failed: boolean;
  }>({ key: '', data: null, failed: false });

  const cachedEnsemble =
    weather && activeTab === '10day' ? getCachedAiEnsemble(weather.lat, weather.lon) : null;

  useEffect(() => {
    if (!weather || activeTab !== '10day' || cachedEnsemble) return undefined;

    const targetKey = `${weather.lat},${weather.lon}`;
    const ctrl = new AbortController();
    let active = true;

    fetchAiEnsembleForecast(weather.lat, weather.lon, ctrl.signal)
      .then((res) => {
        if (!active || ctrl.signal.aborted) return;
        setEnsembleFetchState({ key: targetKey, data: res, failed: res === null });
      })
      .catch(() => {
        if (!active || ctrl.signal.aborted) return;
        setEnsembleFetchState({ key: targetKey, data: null, failed: true });
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [weather, activeTab, cachedEnsemble]);

  const ensemble =
    cachedEnsemble ?? (ensembleFetchState.key === locKey ? ensembleFetchState.data : null);
  const ensembleLoading = Boolean(
    weather && activeTab === '10day' && !cachedEnsemble && ensembleFetchState.key !== locKey,
  );
  const ensembleFailed =
    !cachedEnsemble && ensembleFetchState.key === locKey && ensembleFetchState.failed;

  return { ensemble, ensembleLoading, ensembleFailed };
}

function useExtendedHourly(
  weather: PointWeather | null,
  expandedDayDate: string | null,
  locKey: string,
) {
  const [fetchState, setFetchState] = useState<{
    key: string;
    data: HourlyForecastPoint[] | null;
  }>({ key: '', data: null });

  const cached =
    weather && expandedDayDate ? getCachedExtendedHourly(weather.lat, weather.lon) : null;

  useEffect(() => {
    if (!weather || !expandedDayDate || cached) return undefined;
    const targetKey = `${weather.lat},${weather.lon}`;
    const ctrl = new AbortController();
    let active = true;

    fetchExtendedHourlyForecast(weather.lat, weather.lon, ctrl.signal)
      .then((hours) => {
        if (!active || ctrl.signal.aborted) return;
        setFetchState({ key: targetKey, data: hours });
      })
      .catch(() => {
        if (!active || ctrl.signal.aborted) return;
        setFetchState({ key: targetKey, data: null });
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [weather, expandedDayDate, cached]);

  const extendedHourly = cached ?? (fetchState.key === locKey ? fetchState.data : null);
  const extendedHourlyLoading = Boolean(
    weather && expandedDayDate && !cached && fetchState.key !== locKey,
  );
  return { extendedHourly, extendedHourlyLoading };
}

function DrawerWeatherHero(props: { weather: PointWeather; units: UnitPreferences }) {
  const { weather, units } = props;
  const todaySummary = weather.daily?.[0];
  return (
    <div className="weather-hero">
      <div className="hero-temp">{fmtTemp(weather.temperatureC, units)}</div>
      <div className="hero-meta">
        <div className="hero-cond">{describeWmoCode(weather.weatherCode)}</div>
        <div className="hero-feels">
          Feels {fmtTemp(weather.apparentTempC, units)}
          {todaySummary && (
            <>
              {' · '}H {fmtTemp(todaySummary.tempMaxC, units)} · L{' '}
              {fmtTemp(todaySummary.tempMinC, units)}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function resolveTargetTimeFocus(
  weather: PointWeather | null,
  targetTimeMs: number | null,
): {
  defaultTab: DrawerTab;
  default24hIdx: number | null;
  defaultExpandedDayDate: string | null;
} {
  if (!weather || targetTimeMs == null || !Number.isFinite(targetTimeMs)) {
    return { defaultTab: '24h', default24hIdx: null, defaultExpandedDayDate: null };
  }
  const idx24 = findClosestHourlyIdx(weather.hourly.slice(0, 24), targetTimeMs);
  if (idx24 !== null) {
    return { defaultTab: '24h', default24hIdx: idx24, defaultExpandedDayDate: null };
  }
  const targetDate = formatLocalIsoDate(targetTimeMs);
  const daily = weather.daily ?? [];
  const exactDay = daily.find((d) => d.date === targetDate);
  if (exactDay) {
    return { defaultTab: '10day', default24hIdx: null, defaultExpandedDayDate: exactDay.date };
  }
  // Fallback: closest day within 18h (handles edge timezone offsets)
  let bestDate: string | null = null;
  let bestDiff = Infinity;
  for (const d of daily) {
    const midMs = Date.parse(`${d.date}T12:00:00`);
    if (!Number.isFinite(midMs)) continue;
    const diff = Math.abs(midMs - targetTimeMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestDate = d.date;
    }
  }
  if (bestDate && bestDiff <= 18 * 3600_000) {
    return { defaultTab: '10day', default24hIdx: null, defaultExpandedDayDate: bestDate };
  }
  return { defaultTab: '24h', default24hIdx: null, defaultExpandedDayDate: null };
}

export function LocationDrawer(props: LocationDrawerProps) {
  const {
    weather,
    loading,
    error,
    pointAlerts,
    precipEta,
    selectedBuoy = null,
    selectedMetar = null,
    selectedSnotel = null,
    wavesEnabled = false,
    metarsEnabled = false,
    compositeMode = 'unified',
    targetTimeMs = null,
    hasActiveTrip = false,
    onReturnToTrip,
    isSaved,
    onToggleSave,
    onOpenAlertCenter,
    onPlanTripHere,
    units,
    proMode = false,
    onClose,
    onInspectStation,
    onOpenAlert,
  } = props;

  const locKey = weather ? `${weather.lat},${weather.lon}` : 'none';
  const focusKey = `${locKey}:${targetTimeMs ?? 'none'}`;
  const targetFocus = useMemo(
    () => resolveTargetTimeFocus(weather, targetTimeMs),
    [weather, targetTimeMs],
  );

  const [expandedState, setExpandedState] = useState<{ key: string; val: boolean }>({
    key: locKey,
    val: false,
  });
  const [tabState, setTabState] = useState<{ key: string; val: DrawerTab }>({
    key: focusKey,
    val: targetFocus.defaultTab,
  });
  const [modelFilter, setModelFilter] = useState<EnsembleModelFilter>('all');
  const [expandedDayState, setExpandedDayState] = useState<{ key: string; date: string | null }>({
    key: focusKey,
    date: targetFocus.defaultExpandedDayDate,
  });
  const [soundingOverride, setSoundingOverride] = useState<{ key: string; open: boolean } | null>(
    null,
  );
  const [soundingHourOverride, setSoundingHourOverride] = useState<{
    key: string;
    idx: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hourlyRailRef = useRef<HTMLDivElement | null>(null);
  const soundingWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const expanded = expandedState.key === locKey ? expandedState.val : false;
  const activeTab: DrawerTab = weather
    ? tabState.key === focusKey
      ? tabState.val
      : targetFocus.defaultTab
    : '24h';
  const expandedDayDate =
    expandedDayState.key === focusKey ? expandedDayState.date : targetFocus.defaultExpandedDayDate;

  const airColumn = weather?.airColumn;
  const hourly = weather?.hourly;
  const weatherLat = weather?.lat;
  const daily = weather?.daily;

  const airColumnAnalysis = useMemo(() => {
    if (!airColumn || airColumn.length === 0 || !hourly || weatherLat == null) return null;
    return analyzeAirColumn24h(airColumn, hourly, weatherLat, units);
  }, [airColumn, hourly, weatherLat, units]);

  const dryWindow = useMemo(() => {
    if (!hourly || hourly.length === 0) return null;
    return computeBestDryWindow(hourly, units);
  }, [hourly, units]);

  const soundingKey = `${locKey}:${proMode}`;
  const soundingOpen = soundingOverride?.key === soundingKey ? soundingOverride.open : proMode;

  const soundingHourKey = `${locKey}:${airColumnAnalysis?.suggestedHourIdx ?? 0}`;
  const soundingHourIdx =
    soundingHourOverride?.key === soundingHourKey
      ? soundingHourOverride.idx
      : (airColumnAnalysis?.suggestedHourIdx ?? 0);

  const { ensemble, ensembleLoading, ensembleFailed } = useLocationEnsemble(
    weather,
    activeTab,
    locKey,
  );
  const { extendedHourly, extendedHourlyLoading } = useExtendedHourly(
    weather,
    activeTab === '10day' ? expandedDayDate : null,
    locKey,
  );

  const peakHourInfo = useMemo(() => computePeakHourInfo(hourly ?? []), [hourly]);

  const tenDayRange = useMemo(
    () => computeTenDayRange(daily ?? [], ensemble, modelFilter),
    [daily, ensemble, modelFilter],
  );

  if (!weather && !loading && !error) return null;

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const curIdx = DRAWER_TABS.findIndex((t) => t.id === activeTab);
    const nextIdx = resolveNextTabIndex(e.key, curIdx, DRAWER_TABS.length);
    if (nextIdx >= 0) {
      e.preventDefault();
      e.stopPropagation();
      setTabState({ key: focusKey, val: DRAWER_TABS[nextIdx].id });
      tabRefs.current[nextIdx]?.focus();
    }
  };

  const scrollHourly = (dir: -1 | 1) => {
    const el = hourlyRailRef.current;
    if (!el) return;
    const step = Math.max(160, Math.round(el.clientWidth * 0.72));
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({ left: dir * step, behavior: reduced ? 'auto' : 'smooth' });
  };

  const handleJumpToSoundingHour = (hourIdx: number) => {
    setSoundingHourOverride({ key: soundingHourKey, idx: hourIdx });
    setSoundingOverride({ key: soundingKey, open: true });
    window.requestAnimationFrame(() => {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      soundingWrapRef.current?.scrollIntoView({
        behavior: reduced ? 'auto' : 'smooth',
        block: 'nearest',
      });
    });
  };

  return (
    <aside
      className={`location-drawer glass-surface ${expanded ? 'is-expanded' : ''}`}
      aria-label="Local weather details"
    >
      <div className="drawer-header">
        <button
          type="button"
          className="drawer-grabber-btn"
          onClick={() => setExpandedState({ key: locKey, val: !expanded })}
          aria-expanded={expanded}
          aria-label={expanded ? 'Collapse weather sheet' : 'Expand weather sheet'}
        >
          <span className="drawer-grabber" aria-hidden="true" />
        </button>
        <div className="drawer-title-group">
          <h2 className="drawer-title">
            {loading ? 'Loading local conditions…' : (weather?.placeName ?? 'Location')}
          </h2>
          <DrawerCoords weather={weather} />
        </div>
        <DrawerHeaderActions
          weather={weather}
          loading={loading}
          isSaved={isSaved}
          expanded={expanded}
          hasActiveTrip={hasActiveTrip}
          onReturnToTrip={onReturnToTrip}
          onToggleSave={onToggleSave}
          onPlanTripHere={onPlanTripHere}
          onOpenAlertCenter={onOpenAlertCenter}
          onToggleExpand={() => setExpandedState({ key: locKey, val: !expanded })}
        />
        <button
          type="button"
          className="drawer-action-btn drawer-close-btn"
          onClick={onClose}
          aria-label="Close weather details"
          title="Close (Esc)"
        >
          <X size={17} aria-hidden="true" />
        </button>
      </div>

      {loading && (
        <div className="drawer-loading">
          <Loader2 size={18} className="spin" aria-hidden="true" />
          <span>Fetching live observations &amp; 10-day forecast…</span>
        </div>
      )}

      {error && !loading && (
        <div className="decode-error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {weather && !loading && (
        <div className="drawer-body">
          <DrawerPointAlerts pointAlerts={pointAlerts} onOpenAlert={onOpenAlert} />

          <DrawerWeatherHero weather={weather} units={units} />

          {precipEta && <DrawerPrecipEtaCard precipEta={precipEta} />}

          <div
            className="drawer-tablist"
            role="tablist"
            tabIndex={-1}
            aria-label="Forecast horizon"
            onKeyDown={handleTabKeyDown}
          >
            {DRAWER_TABS.map((tab, idx) => (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                id={`baric-drawer-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className="drawer-tab-btn"
                onClick={() => setTabState({ key: focusKey, val: tab.id })}
              >
                {tab.id === '10day' && <Sparkles size={12} aria-hidden="true" />}
                <span>{tab.label}</span>
              </button>
            ))}
          </div>

          <div role="tabpanel" aria-labelledby="baric-drawer-tab-24h" hidden={activeTab !== '24h'}>
            <LocationHourlyTab
              weather={weather}
              selectedBuoy={selectedBuoy}
              selectedMetar={selectedMetar}
              selectedSnotel={selectedSnotel}
              wavesEnabled={wavesEnabled}
              metarsEnabled={metarsEnabled}
              compositeMode={compositeMode}
              focusKey={focusKey}
              defaultSelectedHourIdx={targetFocus.default24hIdx}
              units={units}
              nowMs={nowMs}
              dryWindow={dryWindow}
              airColumnAnalysis={airColumnAnalysis}
              peakHourInfo={peakHourInfo}
              hourlyRailRef={hourlyRailRef}
              soundingWrapRef={soundingWrapRef}
              soundingOpen={soundingOpen}
              onToggleSoundingOpen={(open) => setSoundingOverride({ key: soundingKey, open })}
              soundingHourIdx={soundingHourIdx}
              onSelectSoundingHourIdx={(idx) =>
                setSoundingHourOverride({ key: soundingHourKey, idx })
              }
              onJumpToSoundingHour={handleJumpToSoundingHour}
              onScrollHourly={scrollHourly}
              onInspectStation={onInspectStation}
            />
          </div>

          <div
            role="tabpanel"
            aria-labelledby="baric-drawer-tab-10day"
            hidden={activeTab !== '10day'}
          >
            <LocationEnsembleTab
              weather={weather}
              units={units}
              ensemble={ensemble}
              ensembleLoading={ensembleLoading}
              ensembleFailed={ensembleFailed}
              extendedHourly={extendedHourly}
              extendedHourlyLoading={extendedHourlyLoading}
              targetTimeMs={targetTimeMs}
              modelFilter={modelFilter}
              onChangeModelFilter={setModelFilter}
              tenDayRange={tenDayRange}
              expandedDayDate={expandedDayDate}
              onToggleDay={(date) =>
                setExpandedDayState({
                  key: focusKey,
                  date: expandedDayDate === date ? null : date,
                })
              }
            />
          </div>
        </div>
      )}
    </aside>
  );
}
