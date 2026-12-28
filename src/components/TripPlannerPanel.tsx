import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Clock,
  CloudRain,
  Crosshair,
  Loader2,
  LocateFixed,
  Map as MapIcon,
  Maximize2,
  Navigation,
  Route,
  Snowflake,
  Sparkles,
  X,
} from 'lucide-react';
import { formatTripDistance, formatTripDuration, TIER_LABEL } from '../providers/tripCorridor';
import { searchLocations } from '../providers/weather';
import { formatTempDeg, formatWindSpeedKmh } from '../utils/units';
import { TripCollapsedBar, TripWaypointDetailCard } from './TripWaypointDetailCard';
import {
  isForecastAccumMode,
  type ForecastAccumMode,
  type ForecastAccumStep,
  type PrecipAccumMode,
  type RadarStation,
  type SearchResult,
  type TripCorridorEvaluation,
  type TripEndpoint,
  type TripWaypointForecast,
  type UnitPreferences,
  type WeatherAlertFeature,
} from '../types/radar';

export type TripPickSlot = 'origin' | 'destination' | null;

interface TripPlannerPanelProps {
  open: boolean;
  minimized?: boolean;
  locationDrawerOpen?: boolean;
  origin: TripEndpoint | null;
  destination: TripEndpoint | null;
  pickingSlot: TripPickSlot;
  departOffsetHours: number;
  loading: boolean;
  error: string | null;
  evaluation: TripCorridorEvaluation | null;
  activeWaypointIdx: number | null;
  userLocation: { lat: number; lon: number } | null;
  stations: RadarStation[];
  units: UnitPreferences;
  onChangeOrigin: (ep: TripEndpoint | null) => void;
  onChangeDestination: (ep: TripEndpoint | null) => void;
  onSwapEndpoints: () => void;
  onChangePickingSlot: (slot: TripPickSlot) => void;
  onChangeDepartOffsetHours: (hours: number) => void;
  onSelectWaypoint: (wp: TripWaypointForecast) => void;
  onClearActiveWaypoint?: () => void;
  onInspectWaypointWeather: (wp: TripWaypointForecast) => void;
  onMinimize?: () => void;
  onRestore?: () => void;
  onFitRoute: () => void;
  onOpenAlert: (alert: WeatherAlertFeature) => void;
  onClose: () => void;
  precipAccumMode?: PrecipAccumMode;
  forecastAccumStep?: ForecastAccumStep;
  onSelectForecastMap?: (mode: ForecastAccumMode | 'off') => void;
  onChangeForecastStep?: (step: ForecastAccumStep) => void;
}

const DEPART_PRESETS = [
  { label: 'Now', hours: 0 },
  { label: '+2h', hours: 2 },
  { label: '+6h', hours: 6 },
  { label: '+12h', hours: 12 },
  { label: '+24h', hours: 24 },
  { label: '+48h', hours: 48 },
  { label: '+72h', hours: 72 },
];

const MAX_DEPART_OFFSET_HOURS = 144;

const TRIP_FORECAST_MAP_OPTIONS: Array<{ id: ForecastAccumMode; label: string }> = [
  { id: 'snowFcst', label: 'Snow' },
  { id: 'iceFcst', label: 'Ice' },
  { id: 'qpfFcst', label: 'Precip' },
];

function fmtTemp(c: number, units: UnitPreferences): string {
  return formatTempDeg(c, units);
}

function fmtWind(kmh: number, units: UnitPreferences): string {
  return formatWindSpeedKmh(kmh, units);
}

function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function fmtDepartBadge(offsetHours: number, departMs: number): string {
  if (offsetHours <= 0.01) return `Now (${fmtClock(departMs)})`;
  const dt = new Date(departMs);
  const now = new Date();
  const sameDay = dt.toDateString() === now.toDateString();
  const timeStr = fmtClock(departMs);
  if (sameDay) return `${timeStr} (+${offsetHours}h)`;
  const dayStr = dt.toLocaleDateString(undefined, { weekday: 'short' });
  const leadStr =
    offsetHours >= 48
      ? `+${(offsetHours / 24).toFixed(offsetHours % 24 === 0 ? 0 : 1)}d`
      : `+${offsetHours}h`;
  return `${dayStr} ${timeStr} (${leadStr})`;
}

export function TripPlannerPanel(props: TripPlannerPanelProps) {
  const {
    open,
    minimized = false,
    locationDrawerOpen = false,
    origin,
    destination,
    pickingSlot,
    departOffsetHours,
    loading,
    error,
    evaluation,
    activeWaypointIdx,
    userLocation,
    stations,
    units,
    onChangeOrigin,
    onChangeDestination,
    onSwapEndpoints,
    onChangePickingSlot,
    onChangeDepartOffsetHours,
    onSelectWaypoint,
    onClearActiveWaypoint,
    onInspectWaypointWeather,
    onMinimize,
    onRestore,
    onFitRoute,
    onOpenAlert,
    onClose,
    precipAccumMode = 'off',
    forecastAccumStep = 'total',
    onSelectForecastMap,
    onChangeForecastStep,
  } = props;

  const [expanded, setExpanded] = useState(false);
  const [openedAtMs] = useState(() => Date.now());
  const [draftOriginQuery, setDraftOriginQuery] = useState<string | null>(null);
  const [draftDestQuery, setDraftDestQuery] = useState<string | null>(null);
  const [focusedField, setFocusedField] = useState<'origin' | 'destination' | null>(null);
  const [searchState, setSearchState] = useState<{
    query: string;
    items: SearchResult[];
    searching: boolean;
  }>({ query: '', items: [], searching: false });
  const searchAbortRef = useRef<AbortController | null>(null);

  const originQuery = draftOriginQuery ?? origin?.label ?? '';
  const destQuery = draftDestQuery ?? destination?.label ?? '';

  // Debounced place search for whichever endpoint input is active
  const activeQuery =
    focusedField === 'origin' ? originQuery : focusedField === 'destination' ? destQuery : '';
  const trimmedQuery = activeQuery.trim();
  const currentLabel =
    focusedField === 'origin' ? (origin?.label ?? '') : (destination?.label ?? '');
  const canSearch = Boolean(
    focusedField && trimmedQuery.length >= 2 && trimmedQuery !== currentLabel,
  );

  useEffect(() => {
    if (!canSearch) return undefined;

    const queryKey = `${focusedField}:${trimmedQuery}`;
    const timer = window.setTimeout(() => {
      searchAbortRef.current?.abort();
      const ctrl = new AbortController();
      searchAbortRef.current = ctrl;
      setSearchState((prev) => ({
        query: queryKey,
        items: prev.query === queryKey ? prev.items : [],
        searching: true,
      }));
      searchLocations(trimmedQuery, stations, ctrl.signal)
        .then((res) => {
          if (ctrl.signal.aborted) return;
          // Prefer geographic places over radar stations for road routing
          const places = res.filter((r) => r.kind === 'place');
          setSearchState({
            query: queryKey,
            items: (places.length > 0 ? places : res).slice(0, 5),
            searching: false,
          });
        })
        .catch(() => {
          if (ctrl.signal.aborted) return;
          setSearchState((prev) => ({ ...prev, searching: false }));
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      searchAbortRef.current?.abort();
    };
  }, [canSearch, focusedField, trimmedQuery, stations]);

  if (!open) return null;

  const activeWaypoint =
    evaluation && activeWaypointIdx !== null
      ? (evaluation.waypoints.find((w) => w.index === activeWaypointIdx) ?? null)
      : null;

  if (minimized) {
    if (locationDrawerOpen) return null;
    return (
      <TripCollapsedBar
        origin={origin}
        destination={destination}
        departOffsetHours={departOffsetHours}
        evaluation={evaluation}
        activeWaypoint={activeWaypoint}
        units={units}
        onRestore={() => onRestore?.()}
        onFitRoute={onFitRoute}
        onClose={onClose}
        onInspectWaypointWeather={onInspectWaypointWeather}
        onClearActiveWaypoint={() => onClearActiveWaypoint?.()}
        onOpenAlert={onOpenAlert}
      />
    );
  }

  const activeSearchKey = `${focusedField}:${trimmedQuery}`;
  const suggestions = canSearch && searchState.query === activeSearchKey ? searchState.items : [];
  const searching = canSearch && searchState.query === activeSearchKey && searchState.searching;
  const departMs = evaluation?.departMs ?? openedAtMs + departOffsetHours * 3600_000;

  const handlePickSuggestion = (field: 'origin' | 'destination', item: SearchResult) => {
    const label = item.subtitle ? `${item.title}, ${item.subtitle.split(',')[0]}` : item.title;
    const ep: TripEndpoint = { label, lat: item.lat, lon: item.lon };
    if (field === 'origin') {
      setDraftOriginQuery(null);
      onChangeOrigin(ep);
    } else {
      setDraftDestQuery(null);
      onChangeDestination(ep);
    }
    setFocusedField(null);
    onChangePickingSlot(null);
  };

  return (
    <aside
      className={`location-drawer trip-drawer glass-surface ${expanded ? 'is-expanded' : ''}`}
      aria-label="Trip weather corridor planner"
    >
      <div className="drawer-header">
        <button
          type="button"
          className="drawer-grabber-btn"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? 'Collapse trip sheet' : 'Expand trip sheet'}
        >
          <span className="drawer-grabber" aria-hidden="true" />
        </button>
        <div className="drawer-title-group">
          <h2 className="drawer-title trip-header-title">
            <Route size={15} className="accent" aria-hidden="true" />
            <span>Trip Corridor</span>
          </h2>
          <div className="drawer-coords">Time-shifted weather along your route</div>
        </div>
        <div className="drawer-header-actions">
          {onMinimize && (
            <button
              type="button"
              className="drawer-action-btn"
              onClick={onMinimize}
              aria-label="Minimize Trip planner to view radar map"
              title="Minimize to see radar map while keeping route live"
            >
              <MapIcon size={14} aria-hidden="true" />
              <span>Map</span>
            </button>
          )}
          {evaluation && (
            <button
              type="button"
              className="drawer-action-btn"
              onClick={onFitRoute}
              aria-label="Fit entire route on map"
              title="Zoom map to full route"
            >
              <Maximize2 size={14} aria-hidden="true" />
              <span>Fit</span>
            </button>
          )}
          <button
            type="button"
            className="drawer-action-btn drawer-expand-btn"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? 'Shrink trip sheet' : 'Expand trip sheet'}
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
        <button
          type="button"
          className="drawer-action-btn drawer-close-btn"
          onClick={onClose}
          aria-label="Close Trip Corridor planner"
          title="Close (Esc)"
        >
          <X size={17} aria-hidden="true" />
        </button>
      </div>

      <div className="drawer-body trip-body">
        {/* A -> B Endpoint Picker */}
        <div className="trip-inputs-card">
          <div className="trip-input-row">
            <span className="trip-pin-badge is-a" aria-hidden="true">
              A
            </span>
            <input
              type="text"
              className="trip-endpoint-input"
              value={originQuery}
              placeholder="Start city, address, or click map…"
              aria-label="Trip start location"
              onFocus={() => {
                setFocusedField('origin');
                setDraftOriginQuery(origin?.label ?? '');
              }}
              onBlur={() => {
                setFocusedField((prev) => (prev === 'origin' ? null : prev));
                setDraftOriginQuery(null);
              }}
              onChange={(e) => setDraftOriginQuery(e.target.value)}
            />
            {userLocation && (
              <button
                type="button"
                className="trip-mini-btn"
                title="Use my current location as Start"
                aria-label="Use my current location as Start"
                onClick={() => {
                  onChangeOrigin({
                    label: 'My Location',
                    lat: userLocation.lat,
                    lon: userLocation.lon,
                  });
                  setDraftOriginQuery(null);
                  setFocusedField(null);
                  onChangePickingSlot(null);
                }}
              >
                <LocateFixed size={13} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className={`trip-mini-btn ${pickingSlot === 'origin' ? 'is-active' : ''}`}
              aria-pressed={pickingSlot === 'origin'}
              title="Click map to pick Start point A"
              aria-label="Click map to pick Start point A"
              onClick={() => onChangePickingSlot(pickingSlot === 'origin' ? null : 'origin')}
            >
              <Crosshair size={13} aria-hidden="true" />
            </button>
          </div>

          <div className="trip-divider-row">
            <span className="trip-divider-line" aria-hidden="true" />
            <button
              type="button"
              className="trip-swap-btn"
              onClick={onSwapEndpoints}
              disabled={!origin && !destination}
              aria-label="Swap start and destination"
              title="Swap A and B"
            >
              <ArrowUpDown size={12} aria-hidden="true" />
            </button>
          </div>

          <div className="trip-input-row">
            <span className="trip-pin-badge is-b" aria-hidden="true">
              B
            </span>
            <input
              type="text"
              className="trip-endpoint-input"
              value={destQuery}
              placeholder="Destination city or click map…"
              aria-label="Trip destination"
              onFocus={() => {
                setFocusedField('destination');
                setDraftDestQuery(destination?.label ?? '');
              }}
              onBlur={() => {
                setFocusedField((prev) => (prev === 'destination' ? null : prev));
                setDraftDestQuery(null);
              }}
              onChange={(e) => setDraftDestQuery(e.target.value)}
            />
            <button
              type="button"
              className={`trip-mini-btn ${pickingSlot === 'destination' ? 'is-active' : ''}`}
              aria-pressed={pickingSlot === 'destination'}
              title="Click map to pick Destination point B"
              aria-label="Click map to pick Destination point B"
              onClick={() =>
                onChangePickingSlot(pickingSlot === 'destination' ? null : 'destination')
              }
            >
              <Crosshair size={13} aria-hidden="true" />
            </button>
          </div>

          {/* Inline Autocomplete Results */}
          {focusedField && (searching || suggestions.length > 0) && (
            <div className="trip-suggest-list" role="listbox" aria-label="Location suggestions">
              {searching && suggestions.length === 0 && (
                <div className="trip-suggest-empty">
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                  <span>Searching places…</span>
                </div>
              )}
              {suggestions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="trip-suggest-item"
                  onMouseDown={(e) => {
                    // Prevent input blur before click fires
                    e.preventDefault();
                    handlePickSuggestion(focusedField, item);
                  }}
                >
                  <strong>{item.title}</strong>
                  {item.subtitle && <span>{item.subtitle}</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Map-Click Prompt Banner when picking A or B */}
        {pickingSlot && (
          <div className="trip-pick-hint" role="status">
            <Crosshair size={13} className="accent" aria-hidden="true" />
            <span>
              Click anywhere on the map to set{' '}
              <strong>{pickingSlot === 'origin' ? 'Start (A)' : 'Destination (B)'}</strong>.
            </span>
          </div>
        )}

        {/* Departure Time Chips + Live 0–36h Scrubber */}
        <div className="trip-depart-card">
          <div className="trip-depart-head">
            <span className="trip-depart-lbl">
              <Clock size={12} className="accent" aria-hidden="true" />
              <span>Depart</span>
            </span>
            <span className="trip-depart-clock">
              {fmtDepartBadge(departOffsetHours, departMs)}
              {evaluation && ` → ${fmtClock(evaluation.arrivalMs)}`}
            </span>
          </div>
          <div className="trip-preset-row" role="group" aria-label="Departure time presets">
            {DEPART_PRESETS.map((p) => (
              <button
                key={p.hours}
                type="button"
                className={`trip-preset-btn ${
                  Math.abs(departOffsetHours - p.hours) < 0.01 ? 'is-active' : ''
                }`}
                aria-pressed={Math.abs(departOffsetHours - p.hours) < 0.01}
                onClick={() => onChangeDepartOffsetHours(p.hours)}
              >
                {p.label}
              </button>
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={MAX_DEPART_OFFSET_HOURS}
            step={1}
            value={Math.min(MAX_DEPART_OFFSET_HOURS, departOffsetHours)}
            aria-label="Departure time offset in hours"
            className="trip-depart-slider"
            onChange={(e) => onChangeDepartOffsetHours(Number(e.target.value))}
          />
          {departOffsetHours > 48 && (
            <div className="trip-horizon-note">
              Days 3–6 synoptic rough plan · verify closer to departure
            </div>
          )}
        </div>

        {/* Integrated 72h / 6h Forecast Snow, Ice & QPF Map Overlay Strip */}
        {onSelectForecastMap && (
          <div
            className="trip-fcst-map-card"
            role="group"
            aria-label="72-hour forecast map overlays"
          >
            <div className="trip-fcst-map-head">
              <span className="trip-depart-lbl">
                {precipAccumMode === 'qpfFcst' ? (
                  <CloudRain size={12} className="accent" aria-hidden="true" />
                ) : (
                  <Snowflake size={12} className="accent" aria-hidden="true" />
                )}
                <span>72h Map Overlay</span>
              </span>
              {isForecastAccumMode(precipAccumMode) && onChangeForecastStep && (
                <div className="trip-fcst-step-toggle">
                  <button
                    type="button"
                    className={`trip-preset-btn ${forecastAccumStep === 'total' ? 'is-active' : ''}`}
                    aria-pressed={forecastAccumStep === 'total'}
                    onClick={() => onChangeForecastStep('total')}
                  >
                    72h Total
                  </button>
                  <button
                    type="button"
                    className={`trip-preset-btn ${typeof forecastAccumStep === 'number' ? 'is-active' : ''}`}
                    aria-pressed={typeof forecastAccumStep === 'number'}
                    onClick={() =>
                      onChangeForecastStep(
                        Math.min(66, Math.floor(Math.max(0, departOffsetHours) / 6) * 6),
                      )
                    }
                    title="Show the 6-hour forecast window matching your departure time"
                  >
                    6h @ Depart
                  </button>
                </div>
              )}
            </div>
            <div className="trip-preset-row">
              {TRIP_FORECAST_MAP_OPTIONS.map((opt) => {
                const isOn = precipAccumMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`trip-preset-btn ${isOn ? 'is-active' : ''}`}
                    aria-pressed={isOn}
                    onClick={() => onSelectForecastMap(isOn ? 'off' : opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Loading / Error / Empty States */}
        {loading && (
          <div className="drawer-loading">
            <Loader2 size={16} className="spin" aria-hidden="true" />
            <span>Routing corridor &amp; fetching 7-day time-shifted weather…</span>
          </div>
        )}

        {error && !loading && (
          <div className="decode-error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {!loading && !error && !evaluation && (
          <div className="trip-empty-hint">
            <Navigation size={15} className="accent" aria-hidden="true" />
            <p>
              Pick a <strong>Start (A)</strong> and <strong>Destination (B)</strong> — by search or
              clicking on the map — to see exact weather waiting for you at every milepost.
            </p>
          </div>
        )}

        {/* Active Time-Shifted Corridor Results */}
        {!loading && evaluation && (
          <>
            {/* Summary Card */}
            <div className={`trip-summary-card is-${evaluation.worstTier}`}>
              <div className="trip-summary-top">
                <span className={`trip-tier-pill is-${evaluation.worstTier}`}>
                  {TIER_LABEL[evaluation.worstTier]}
                </span>
                <span className="trip-meta-nums">
                  {formatTripDistance(evaluation.totalDistanceM, units)} ·{' '}
                  {formatTripDuration(evaluation.totalDurationSec)}
                  {evaluation.isEstimatedFallback ? ' (est.)' : ''}
                </span>
              </div>
              <p className="trip-summary-headline">{evaluation.headline}</p>
            </div>

            {/* Smart Departure Optimizer Suggestion */}
            {evaluation.recommendation && (
              <div className="trip-opt-card" role="status">
                <div className="trip-opt-copy">
                  <Sparkles size={13} className="accent" aria-hidden="true" />
                  <span>{evaluation.recommendation.summary}</span>
                </div>
                <button
                  type="button"
                  className="trip-opt-btn"
                  onClick={() =>
                    onChangeDepartOffsetHours(
                      Math.min(
                        MAX_DEPART_OFFSET_HOURS,
                        departOffsetHours + evaluation.recommendation!.bestOffsetHours,
                      ),
                    )
                  }
                >
                  Shift
                </button>
              </div>
            )}

            {/* Official NWS / ECCC Warnings Intersecting the Corridor */}
            {evaluation.intersectingAlerts.length > 0 && (
              <div className="trip-alerts-list">
                {evaluation.intersectingAlerts.slice(0, 3).map((alert) => (
                  <button
                    key={alert.id}
                    type="button"
                    className="point-alert-banner"
                    style={{ borderColor: alert.categoryColor }}
                    onClick={() => onOpenAlert(alert)}
                  >
                    <AlertTriangle
                      size={14}
                      style={{ color: alert.categoryColor, flexShrink: 0 }}
                      aria-hidden="true"
                    />
                    <span>
                      <strong>Route crosses {alert.event}</strong>
                      <small>Tap to read official warning</small>
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* Vertical Milepost Weather Timeline */}
            <div className="trip-waypoints-list" role="list" aria-label="Route weather mileposts">
              {evaluation.waypoints.map((wp, idx) => {
                const isActive = activeWaypointIdx === wp.index;
                const isLast = idx === evaluation.waypoints.length - 1;
                const highGust = wp.windGustKmh >= 40;
                return (
                  <div
                    key={wp.index}
                    role="listitem"
                    className={`trip-wp-item ${isActive ? 'is-active' : ''}`}
                  >
                    <div className={`trip-wp-row ${isActive ? 'is-active' : ''}`}>
                      <button
                        type="button"
                        className="trip-wp-main-btn"
                        aria-expanded={isActive}
                        onClick={() => onSelectWaypoint(wp)}
                      >
                        <div className="trip-wp-rail" aria-hidden="true">
                          <span className="trip-wp-dot" style={{ background: wp.color }} />
                          {!isLast && <span className="trip-wp-stem" />}
                        </div>
                        <div className="trip-wp-info">
                          <div className="trip-wp-top">
                            <span className="trip-wp-label">{wp.label}</span>
                            <span className="trip-wp-eta">{fmtClock(wp.arrivalMs)}</span>
                          </div>
                          <div className="trip-wp-bottom">
                            <span className={`trip-wp-cond is-${wp.tier}`}>
                              {wp.conditionLabel}
                            </span>
                            <span className="trip-wp-metrics">
                              {fmtTemp(wp.tempC, units)}
                              {wp.precipProb >= 20 ? ` · ${wp.precipProb}%` : ''}
                              {highGust ? ` · Gusts ${fmtWind(wp.windGustKmh, units)}` : ''}
                            </span>
                          </div>
                        </div>
                      </button>
                      <button
                        type="button"
                        className="trip-wp-inspect-btn"
                        aria-label={`Inspect full 10-day weather and sounding at ${wp.label}`}
                        title="Open full forecast at arrival time"
                        onClick={() => onInspectWaypointWeather(wp)}
                      >
                        →
                      </button>
                    </div>
                    {isActive && (
                      <TripWaypointDetailCard
                        waypoint={wp}
                        units={units}
                        variant="inline"
                        onInspectWeather={onInspectWaypointWeather}
                        onOpenAlert={onOpenAlert}
                        onClose={onClearActiveWaypoint}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            <p className="ai-attribution-note">
              {evaluation.isEstimatedFallback
                ? 'Estimated great-circle corridor · '
                : 'Driving route via OSRM · '}
              {evaluation.isExtendedHorizon
                ? '7-day Open-Meteo synoptic corridor · verify timing closer to departure.'
                : 'Time-shifted 7-day Open-Meteo hourly + 925/850 hPa warm-nose ice physics.'}
            </p>
          </>
        )}
      </div>
    </aside>
  );
}
