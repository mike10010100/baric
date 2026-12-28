import { AlertTriangle, Clock, Maximize2, Navigation, Route, X } from 'lucide-react';
import { formatTripDistance, formatTripDuration, TIER_LABEL } from '../providers/tripCorridor';
import { compassFromDeg } from '../providers/weather';
import { formatTempDeg, formatWindSpeedKmh } from '../utils/units';
import type {
  TripCorridorEvaluation,
  TripEndpoint,
  TripWaypointForecast,
  UnitPreferences,
  WeatherAlertFeature,
} from '../types/radar';
import { fmtLiquid, fmtSnow } from './location/locationFormatters';

function fmtArrivalHeading(ms: number): string {
  const dt = new Date(ms);
  const now = new Date();
  const timeStr = dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (dt.toDateString() === now.toDateString()) {
    return `Today · ${timeStr}`;
  }
  const dayStr = dt.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  return `${dayStr} · ${timeStr}`;
}

function fmtShortArrivalClock(ms: number): string {
  const dt = new Date(ms);
  const now = new Date();
  const timeStr = dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (dt.toDateString() === now.toDateString()) return timeStr;
  const dayStr = dt.toLocaleDateString(undefined, { weekday: 'short' });
  return `${dayStr} ${timeStr}`;
}

function fmtVisibility(meters: number, units: UnitPreferences): string {
  if (!Number.isFinite(meters) || meters <= 0) return '—';
  if (units.distance === 'mi') {
    const mi = meters / 1609.344;
    if (mi >= 10) return '10+ mi';
    return `${mi < 1 ? mi.toFixed(2) : mi.toFixed(1)} mi`;
  }
  const km = meters / 1000;
  if (km >= 16) return '16+ km';
  return `${km < 1 ? km.toFixed(2) : km.toFixed(1)} km`;
}

function fmtWaypointPrecip(wp: TripWaypointForecast, units: UnitPreferences): string {
  const prob = Math.round(Math.max(0, Math.min(100, wp.precipProb)));
  const parts: string[] = [`${prob}%`];
  if (wp.precipMm >= 0.05) {
    parts.push(`${fmtLiquid(wp.precipMm, units)}/h`);
  }
  if (wp.snowfallCm >= 0.05) {
    parts.push(`${fmtSnow(wp.snowfallCm, units)}/h snow`);
  }
  return parts.join(' · ');
}

function fmtWaypointWind(wp: TripWaypointForecast, units: UnitPreferences): string {
  const dir = wp.windDirectionDeg != null ? ` ${compassFromDeg(wp.windDirectionDeg)}` : '';
  const base = `${formatWindSpeedKmh(wp.windSpeedKmh, units)}${dir}`;
  if (wp.windGustKmh >= wp.windSpeedKmh + 6) {
    return `${base} (G ${formatWindSpeedKmh(wp.windGustKmh, units)})`;
  }
  return base;
}

function shortCityLabel(ep: TripEndpoint | null): string {
  if (!ep) return '—';
  return ep.label.split(',')[0].trim() || ep.label;
}

export interface TripWaypointDetailCardProps {
  waypoint: TripWaypointForecast;
  units: UnitPreferences;
  variant: 'inline' | 'floating';
  onInspectWeather: (wp: TripWaypointForecast) => void;
  onOpenAlert: (alert: WeatherAlertFeature) => void;
  onClose?: () => void;
}

export function TripWaypointDetailCard(props: TripWaypointDetailCardProps) {
  const { waypoint: wp, units, variant, onInspectWeather, onOpenAlert, onClose } = props;
  const arrivalHeading = fmtArrivalHeading(wp.arrivalMs);
  const legSub =
    wp.index === 0
      ? 'Trip departure'
      : `+${formatTripDistance(wp.distFromStartM, units)} · +${formatTripDuration(wp.elapsedSec)} into drive`;
  const showAloft = wp.temp850C != null && (wp.tempC <= 4 || wp.hasWarmNoseIce);

  return (
    <div
      className={`trip-wp-detail-card is-${variant} ${variant === 'floating' ? 'glass-surface' : ''}`}
      role="region"
      aria-label={`Arrival forecast for ${wp.label}`}
    >
      <div className="trip-wp-detail-head">
        <div className="trip-wp-detail-title-group">
          <div className="trip-wp-detail-time">
            <Clock size={12} className="accent" aria-hidden="true" />
            <strong>{variant === 'floating' ? wp.label : arrivalHeading}</strong>
          </div>
          <span className="trip-wp-detail-sub">
            {variant === 'floating' ? `${arrivalHeading} · ${legSub}` : legSub}
          </span>
        </div>
        <div className="trip-wp-detail-head-right">
          <span className={`trip-tier-pill is-${wp.tier}`}>{wp.conditionLabel}</span>
          {onClose && (
            <button
              type="button"
              className="hour-detail-close-btn"
              onClick={onClose}
              aria-label="Close waypoint arrival details"
              title="Close waypoint details"
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {wp.hasWarmNoseIce && (
        <div className="trip-wp-ice-note" role="status">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>Warm air aloft over freezing surface — freezing rain / glaze risk at arrival.</span>
        </div>
      )}

      <div className="trip-wp-detail-grid">
        <div className="hour-detail-stat">
          <span className="hour-detail-lbl">{wp.dewpointC != null ? 'Temp / Dew Pt' : 'Temp'}</span>
          <strong className="hour-detail-val">
            {formatTempDeg(wp.tempC, units)}
            {wp.dewpointC != null ? ` · DP ${formatTempDeg(wp.dewpointC, units)}` : ''}
          </strong>
        </div>

        <div className="hour-detail-stat">
          <span className="hour-detail-lbl">Precip</span>
          <strong className="hour-detail-val">{fmtWaypointPrecip(wp, units)}</strong>
        </div>

        <div className="hour-detail-stat">
          <span className="hour-detail-lbl">Wind</span>
          <strong className="hour-detail-val">{fmtWaypointWind(wp, units)}</strong>
        </div>

        <div className="hour-detail-stat">
          <span className="hour-detail-lbl">Visibility</span>
          <strong className="hour-detail-val">{fmtVisibility(wp.visibilityM, units)}</strong>
        </div>

        {showAloft && wp.temp850C != null && (
          <div className="hour-detail-stat">
            <span className="hour-detail-lbl">850 hPa Aloft</span>
            <strong className="hour-detail-val">
              {formatTempDeg(wp.temp850C, units)}
              {wp.temp925C != null ? ` · 925: ${formatTempDeg(wp.temp925C, units)}` : ''}
            </strong>
          </div>
        )}
      </div>

      {wp.alerts.length > 0 && (
        <div className="trip-wp-detail-alerts">
          {wp.alerts.slice(0, 2).map((alert) => (
            <button
              key={alert.id}
              type="button"
              className="trip-wp-alert-chip"
              style={{ borderColor: alert.categoryColor }}
              onClick={() => onOpenAlert(alert)}
            >
              <AlertTriangle size={11} style={{ color: alert.categoryColor }} aria-hidden="true" />
              <span>{alert.event}</span>
            </button>
          ))}
        </div>
      )}

      <button type="button" className="trip-wp-detail-cta" onClick={() => onInspectWeather(wp)}>
        <Navigation size={12} aria-hidden="true" />
        <span>Full Forecast at {fmtShortArrivalClock(wp.arrivalMs)} →</span>
      </button>
    </div>
  );
}

export interface TripCollapsedBarProps {
  origin: TripEndpoint | null;
  destination: TripEndpoint | null;
  departOffsetHours: number;
  evaluation: TripCorridorEvaluation | null;
  activeWaypoint: TripWaypointForecast | null;
  units: UnitPreferences;
  onRestore: () => void;
  onFitRoute: () => void;
  onClose: () => void;
  onInspectWaypointWeather: (wp: TripWaypointForecast) => void;
  onClearActiveWaypoint: () => void;
  onOpenAlert: (alert: WeatherAlertFeature) => void;
}

export function TripCollapsedBar(props: TripCollapsedBarProps) {
  const {
    origin,
    destination,
    departOffsetHours,
    evaluation,
    activeWaypoint,
    units,
    onRestore,
    onFitRoute,
    onClose,
    onInspectWaypointWeather,
    onClearActiveWaypoint,
    onOpenAlert,
  } = props;

  const routeLabel =
    origin && destination
      ? `${shortCityLabel(origin)} → ${shortCityLabel(destination)}`
      : 'Trip Corridor';
  const offsetTag =
    departOffsetHours <= 0.01
      ? 'Now'
      : departOffsetHours >= 48
        ? `+${(departOffsetHours / 24).toFixed(departOffsetHours % 24 === 0 ? 0 : 1)}d`
        : `+${departOffsetHours}h`;

  return (
    <div className="trip-collapsed-stack">
      {activeWaypoint && (
        <TripWaypointDetailCard
          waypoint={activeWaypoint}
          units={units}
          variant="floating"
          onInspectWeather={onInspectWaypointWeather}
          onOpenAlert={onOpenAlert}
          onClose={onClearActiveWaypoint}
        />
      )}
      <div
        className="trip-collapsed-bar glass-pill"
        role="region"
        aria-label="Minimized Trip Corridor"
      >
        <button
          type="button"
          className="trip-collapsed-main"
          onClick={onRestore}
          aria-label="Reopen Trip Corridor panel"
          title="Reopen Trip Corridor planner"
        >
          <Route size={14} className="accent" aria-hidden="true" />
          <span className="trip-collapsed-route">{routeLabel}</span>
          <span className="trip-collapsed-offset">{offsetTag}</span>
          {evaluation && (
            <span className={`trip-tier-pill is-${evaluation.worstTier}`}>
              {TIER_LABEL[evaluation.worstTier]}
            </span>
          )}
        </button>
        <div className="trip-collapsed-actions">
          <button
            type="button"
            className="trip-collapsed-btn"
            onClick={onRestore}
            aria-label="Reopen Trip Corridor details"
          >
            Details
          </button>
          {evaluation && (
            <button
              type="button"
              className="trip-collapsed-icon-btn"
              onClick={onFitRoute}
              aria-label="Fit entire route on map"
              title="Fit full route"
            >
              <Maximize2 size={13} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="trip-collapsed-icon-btn"
            onClick={onClose}
            aria-label="Close Trip Corridor planner"
            title="Close Trip Corridor"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
