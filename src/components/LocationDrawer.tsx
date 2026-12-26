import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  ChevronDown,
  ChevronUp,
  Droplets,
  Gauge,
  Loader2,
  Radio,
  Star,
  Wind,
  X,
} from 'lucide-react';
import type { PrecipEtaSummary } from '../providers/precipEta';
import { compassFromDeg, describeWmoCode } from '../providers/weather';
import { formatPressure } from '../providers/wind';
import type {
  PointWeather,
  RadarStation,
  UnitsSystem,
  WeatherAlertFeature,
} from '../types/radar';

interface LocationDrawerProps {
  weather: PointWeather | null;
  loading: boolean;
  error: string | null;
  pointAlerts: WeatherAlertFeature[];
  precipEta: PrecipEtaSummary | null;
  isSaved: boolean;
  onToggleSave: () => void;
  onOpenAlertCenter?: () => void;
  units: UnitsSystem;
  onClose: () => void;
  onInspectStation: (station: RadarStation) => void;
  onOpenAlert: (alert: WeatherAlertFeature) => void;
}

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

function fmtDist(km: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round(km * 0.621371)} mi`
    : `${Math.round(km)} km`;
}

export function LocationDrawer(props: LocationDrawerProps) {
  const {
    weather,
    loading,
    error,
    pointAlerts,
    precipEta,
    isSaved,
    onToggleSave,
    onOpenAlertCenter,
    units,
    onClose,
    onInspectStation,
    onOpenAlert,
  } = props;

  const [expanded, setExpanded] = useState(false);

  // Reset to compact half-height sheet whenever a new location is inspected
  useEffect(() => {
    setExpanded(false);
  }, [weather?.lat, weather?.lon]);

  if (!weather && !loading && !error) return null;

  return (
    <aside
      className={`location-drawer glass-surface ${expanded ? 'is-expanded' : ''}`}
      aria-label="Local weather details"
    >
      <div className="drawer-header">
        <button
          type="button"
          className="drawer-grabber-btn"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? 'Collapse weather sheet' : 'Expand weather sheet'}
        >
          <span className="drawer-grabber" aria-hidden="true" />
        </button>
        <div className="drawer-title-group">
          <h2 className="drawer-title">
            {loading ? 'Loading local conditions…' : weather?.placeName ?? 'Location'}
          </h2>
          {weather && (
            <div className="drawer-coords">
              {Math.abs(weather.lat).toFixed(3)}°{weather.lat >= 0 ? 'N' : 'S'},{' '}
              {Math.abs(weather.lon).toFixed(3)}°{weather.lon >= 0 ? 'E' : 'W'}
            </div>
          )}
        </div>
        <div className="drawer-header-actions">
          {weather && !loading && (
            <>
              <button
                type="button"
                className={`drawer-action-btn drawer-save-btn ${isSaved ? 'is-saved' : ''}`}
                onClick={onToggleSave}
                aria-pressed={isSaved}
                aria-label={isSaved ? 'Watching — click to stop watching this place' : 'Watch this place in My Alerts'}
                title={isSaved ? 'Watching in My Alerts — click to unsave' : 'Watch in My Weather Alerts'}
              >
                <Star size={14} fill={isSaved ? 'currentColor' : 'none'} aria-hidden="true" />
                <span>{isSaved ? 'Watching' : 'Watch'}</span>
              </button>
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
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? 'Shrink weather sheet' : 'Expand weather sheet'}
            title={expanded ? 'Compact view' : 'Expand details'}
          >
            {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
            <span className="show-mobile-lbl">{expanded ? 'Less' : 'More'}</span>
          </button>
        </div>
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
          <span>Fetching live observations &amp; hourly forecast…</span>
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
          {/* Active NWS alerts at clicked point */}
          {pointAlerts.length > 0 && (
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
                    <small>Tap to read official NWS bulletin</small>
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* Hero Temp + Conditions */}
          <div className="weather-hero">
            <div className="hero-temp">{fmtTemp(weather.temperatureC, units)}</div>
            <div className="hero-meta">
              <div className="hero-cond">{describeWmoCode(weather.weatherCode)}</div>
              <div className="hero-feels">
                Feels like {fmtTemp(weather.apparentTempC, units)}
              </div>
            </div>
          </div>

          {/* Optical-Flow + 15-Min Precip Arrival / Ending Countdown */}
          {precipEta && (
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
              {precipEta.bars.some((b) => b.level01 > 0) && (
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
          )}

          {/* Metrics Row */}
          <div className="metrics-grid">
            <div className="metric-card">
              <Wind size={14} className="metric-icon" aria-hidden="true" />
              <span className="metric-label">Wind</span>
              <span className="metric-val">
                {fmtWind(weather.windSpeedKmh, units)}{' '}
                {compassFromDeg(weather.windDirectionDeg)}
              </span>
              {weather.windGustKmh > weather.windSpeedKmh + 5 && (
                <span className="metric-sub">
                  Gusts {fmtWind(weather.windGustKmh, units)}
                </span>
              )}
            </div>
            <div className="metric-card">
              <Droplets size={14} className="metric-icon" aria-hidden="true" />
              <span className="metric-label">Humidity</span>
              <span className="metric-val">{weather.humidityPct}%</span>
              <span className="metric-sub">
                {weather.precipMm > 0
                  ? units === 'imperial'
                    ? `${(weather.precipMm / 25.4).toFixed(2)} in/h now`
                    : `${weather.precipMm.toFixed(1)} mm/h now`
                  : 'Dry right now'}
              </span>
            </div>
            {weather.pressureHpa != null && (
              <div className="metric-card is-wide">
                <div className="metric-wide-left">
                  <Gauge size={14} className="metric-icon" aria-hidden="true" />
                  <span className="metric-label">Pressure</span>
                </div>
                <div className="metric-wide-right">
                  <span className="metric-val">
                    {formatPressure(weather.pressureHpa, units)}
                  </span>
                  {weather.pressureTrend && (
                    <span className={`metric-trend is-${weather.pressureTrend}`}>
                      {weather.pressureTrend === 'rising'
                        ? '↗ Rising'
                        : weather.pressureTrend === 'falling'
                          ? '↘ Falling'
                          : '→ Steady'}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 12-Hour Precipitation & Temp Bar Chart */}
          {weather.hourly.length > 0 && (
            <div className="hourly-block">
              <div className="pro-sublabel">Next 12 Hours · Precip Chance &amp; Temp</div>
              <div className="hourly-bars">
                {weather.hourly.slice(0, 10).map((h) => {
                  const hr = new Date(h.time).getHours();
                  const lbl = !Number.isFinite(hr)
                    ? '—'
                    : hr === 0
                      ? '12a'
                      : hr < 12
                        ? `${hr}a`
                        : hr === 12
                          ? '12p'
                          : `${hr - 12}p`;
                  const prob = Number.isFinite(h.precipProb)
                    ? Math.max(0, Math.min(100, Math.round(h.precipProb)))
                    : 0;
                  return (
                    <div key={h.time} className="hour-col">
                      <span className="hour-temp">{fmtTemp(h.tempC, units)}</span>
                      <div className="hour-bar-track">
                        <div
                          className="hour-bar-fill"
                          style={{ height: `${Math.max(4, prob)}%` }}
                          title={`${prob}% precip chance`}
                        />
                      </div>
                      <span className="hour-prob">
                        {prob > 0 ? `${prob}%` : '·'}
                      </span>
                      <span className="hour-lbl">{lbl}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Official NWS Text Forecast (when in US) */}
          {weather.nwsSummary && (
            <div className="nws-summary">
              <div className="pro-sublabel">NWS · {weather.nwsSummary.periodName}</div>
              <p>{weather.nwsSummary.detailedForecast}</p>
            </div>
          )}

          {/* Nearest Radar Dome 1-click Pro Inspection */}
          {weather.nearestStation && weather.nearestStation.distanceKm < 450 && (
            <div className="nearest-dome-card">
              <div className="nearest-dome-info">
                <Radio size={15} className="accent" aria-hidden="true" />
                <div>
                  <div className="nearest-dome-title">
                    {weather.nearestStation.station.id} ·{' '}
                    {weather.nearestStation.station.name}
                  </div>
                  <div className="nearest-dome-sub">
                    {weather.nearestStation.station.stationType} ·{' '}
                    {fmtDist(weather.nearestStation.distanceKm, units)} away
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="inspect-dome-btn"
                onClick={() => onInspectStation(weather.nearestStation!.station)}
              >
                Open in Pro Radar →
              </button>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
