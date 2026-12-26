import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Clock,
  Crosshair,
  Loader2,
  LocateFixed,
  Maximize2,
  Navigation,
  Route,
  Sparkles,
  X,
} from 'lucide-react';
import {
  formatTripDistance,
  formatTripDuration,
  TIER_LABEL,
} from '../providers/tripCorridor';
import { searchLocations } from '../providers/weather';
import type {
  RadarStation,
  SearchResult,
  TripCorridorEvaluation,
  TripEndpoint,
  TripWaypointForecast,
  UnitsSystem,
  WeatherAlertFeature,
} from '../types/radar';

export type TripPickSlot = 'origin' | 'destination' | null;

interface TripPlannerPanelProps {
  open: boolean;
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
  units: UnitsSystem;
  onChangeOrigin: (ep: TripEndpoint | null) => void;
  onChangeDestination: (ep: TripEndpoint | null) => void;
  onSwapEndpoints: () => void;
  onChangePickingSlot: (slot: TripPickSlot) => void;
  onChangeDepartOffsetHours: (hours: number) => void;
  onSelectWaypoint: (wp: TripWaypointForecast) => void;
  onInspectWaypointWeather: (wp: TripWaypointForecast) => void;
  onFitRoute: () => void;
  onOpenAlert: (alert: WeatherAlertFeature) => void;
  onClose: () => void;
}

const DEPART_PRESETS = [
  { label: 'Now', hours: 0 },
  { label: '+1h', hours: 1 },
  { label: '+2h', hours: 2 },
  { label: '+4h', hours: 4 },
  { label: '+6h', hours: 6 },
  { label: '+12h', hours: 12 },
];

function fmtTemp(c: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round((c * 9) / 5 + 32)}°`
    : `${Math.round(c)}°`;
}

function fmtWind(kmh: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round(kmh * 0.621371)} mph`
    : `${Math.round(kmh)} km/h`;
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
  return `${dayStr} ${timeStr}`;
}

export function TripPlannerPanel(props: TripPlannerPanelProps) {
  const {
    open,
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
    onInspectWaypointWeather,
    onFitRoute,
    onOpenAlert,
    onClose,
  } = props;

  const [expanded, setExpanded] = useState(false);
  const [originQuery, setOriginQuery] = useState(origin?.label ?? '');
  const [destQuery, setDestQuery] = useState(destination?.label ?? '');
  const [focusedField, setFocusedField] = useState<'origin' | 'destination' | null>(null);
  const [suggestions, setSuggestions] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const searchAbortRef = useRef<AbortController | null>(null);

  // Keep input text synced when endpoints change via map click, swap, or LocationDrawer shortcut
  useEffect(() => {
    if (focusedField !== 'origin') {
      setOriginQuery(origin?.label ?? '');
    }
  }, [origin?.label, focusedField]);

  useEffect(() => {
    if (focusedField !== 'destination') {
      setDestQuery(destination?.label ?? '');
    }
  }, [destination?.label, focusedField]);

  // Debounced place search for whichever endpoint input is active
  const activeQuery = focusedField === 'origin' ? originQuery : focusedField === 'destination' ? destQuery : '';
  useEffect(() => {
    if (!focusedField) {
      setSuggestions([]);
      setSearching(false);
      return;
    }
    const q = activeQuery.trim();
    const currentLabel =
      focusedField === 'origin' ? origin?.label ?? '' : destination?.label ?? '';
    if (q.length < 2 || q === currentLabel) {
      setSuggestions([]);
      setSearching(false);
      return;
    }

    const timer = window.setTimeout(() => {
      searchAbortRef.current?.abort();
      const ctrl = new AbortController();
      searchAbortRef.current = ctrl;
      setSearching(true);
      searchLocations(q, stations, ctrl.signal)
        .then((res) => {
          if (ctrl.signal.aborted) return;
          // Prefer geographic places over radar stations for road routing
          const places = res.filter((r) => r.kind === 'place');
          setSuggestions((places.length > 0 ? places : res).slice(0, 5));
          setSearching(false);
        })
        .catch(() => {
          if (ctrl.signal.aborted) return;
          setSearching(false);
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      searchAbortRef.current?.abort();
    };
  }, [activeQuery, focusedField, origin?.label, destination?.label, stations]);

  if (!open) return null;

  const departMs = evaluation?.departMs ?? Date.now() + departOffsetHours * 3600_000;

  const handlePickSuggestion = (field: 'origin' | 'destination', item: SearchResult) => {
    const label = item.subtitle ? `${item.title}, ${item.subtitle.split(',')[0]}` : item.title;
    const ep: TripEndpoint = { label, lat: item.lat, lon: item.lon };
    if (field === 'origin') {
      setOriginQuery(label);
      onChangeOrigin(ep);
    } else {
      setDestQuery(label);
      onChangeDestination(ep);
    }
    setFocusedField(null);
    setSuggestions([]);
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
              onFocus={() => setFocusedField('origin')}
              onChange={(e) => setOriginQuery(e.target.value)}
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
                  setOriginQuery('My Location');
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
              onClick={() =>
                onChangePickingSlot(pickingSlot === 'origin' ? null : 'origin')
              }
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
              onFocus={() => setFocusedField('destination')}
              onChange={(e) => setDestQuery(e.target.value)}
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
            max={36}
            step={0.5}
            value={departOffsetHours}
            aria-label="Departure time offset in hours"
            className="trip-depart-slider"
            onChange={(e) => onChangeDepartOffsetHours(Number(e.target.value))}
          />
        </div>

        {/* Loading / Error / Empty States */}
        {loading && (
          <div className="drawer-loading">
            <Loader2 size={16} className="spin" aria-hidden="true" />
            <span>Routing corridor &amp; fetching 48h time-shifted weather…</span>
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
                        36,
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
                    className={`trip-wp-row ${isActive ? 'is-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="trip-wp-main-btn"
                      onClick={() => onSelectWaypoint(wp)}
                    >
                      <div className="trip-wp-rail" aria-hidden="true">
                        <span
                          className="trip-wp-dot"
                          style={{ background: wp.color }}
                        />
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
                      aria-label={`Inspect full weather and sounding at ${wp.label}`}
                      title="Open full local weather & sounding"
                      onClick={() => onInspectWaypointWeather(wp)}
                    >
                      →
                    </button>
                  </div>
                );
              })}
            </div>

            <p className="ai-attribution-note">
              {evaluation.isEstimatedFallback
                ? 'Estimated great-circle corridor · '
                : 'Driving route via OSRM · '}
              Time-shifted 48h Open-Meteo hourly + 925/850 hPa warm-nose ice physics.
            </p>
          </>
        )}
      </div>
    </aside>
  );
}
