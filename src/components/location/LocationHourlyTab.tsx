import type React from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Droplets,
  Gauge,
  Radio,
  Snowflake,
  Sun,
  Thermometer,
  ThermometerSnowflake,
  Umbrella,
  Wind,
} from 'lucide-react';
import type { AirColumnAnalysis24h, DryWindowSummary } from '../../providers/airColumnPhysics';
import { describeRadarCoverageAt } from '../../providers/registry';
import { describeDewpointComfort } from '../../providers/overlayMeta';
import { compassFromDeg } from '../../providers/weather';
import { formatPressure } from '../../providers/wind';
import type {
  BuoyObservation,
  CompositeMode,
  HourlyForecastPoint,
  MetarObservation,
  PointWeather,
  RadarStation,
  UnitPreferences,
} from '../../types/radar';
import { AirColumnCard } from '../AirColumnCard';
import { LocationAccumCard } from './LocationAccumCard';
import { LocationAirQualityCard } from './LocationAirQualityCard';
import { LocationMarineCard } from './LocationMarineCard';
import { LocationMetarCard } from './LocationMetarCard';
import {
  fmtDist,
  fmtLiquid,
  fmtTemp,
  fmtWind,
  formatHourShort,
  isIceWmo,
  isSnowWmo,
  type PeakHourInfo,
} from './locationFormatters';

interface LocationHourlyTabProps {
  weather: PointWeather;
  selectedBuoy: BuoyObservation | null;
  selectedMetar: MetarObservation | null;
  wavesEnabled: boolean;
  metarsEnabled: boolean;
  compositeMode: CompositeMode;
  units: UnitPreferences;
  nowMs: number;
  dryWindow: DryWindowSummary | null;
  airColumnAnalysis: AirColumnAnalysis24h | null;
  peakHourInfo: PeakHourInfo | null;
  hourlyRailRef: React.RefObject<HTMLDivElement | null>;
  soundingWrapRef: React.RefObject<HTMLDivElement | null>;
  soundingOpen: boolean;
  onToggleSoundingOpen: (open: boolean) => void;
  soundingHourIdx: number;
  onSelectSoundingHourIdx: (idx: number) => void;
  onJumpToSoundingHour: (hourIdx: number) => void;
  onScrollHourly: (dir: -1 | 1) => void;
  onInspectStation: (station: RadarStation) => void;
}

function HourlyBarColumn(props: {
  h: HourlyForecastPoint;
  idx: number;
  isPeak: boolean;
  units: UnitPreferences;
}) {
  const { h, idx, isPeak, units } = props;
  const { label, isMidnight, dayHint } = formatHourShort(h.time, idx);
  const prob = Number.isFinite(h.precipProb)
    ? Math.max(0, Math.min(100, Math.round(h.precipProb)))
    : 0;
  const isSnow = isSnowWmo(h.weatherCode, h.snowfallCm);
  const isIce = isIceWmo(h.weatherCode);
  const liquidHint = h.precipMm > 0 ? ` (${fmtLiquid(h.precipMm, units)})` : '';
  const dpHint = h.dewpointC != null ? `, dew pt ${fmtTemp(h.dewpointC, units)}` : '';
  const fillClass = isIce ? 'is-ice' : isSnow ? 'is-snow' : '';

  return (
    <div
      className={`hour-col ${isPeak ? 'is-peak' : ''} ${isMidnight ? 'is-day-break' : ''}`}
      title={`${label}: ${fmtTemp(h.tempC, units)}${dpHint}, ${prob}% precip${liquidHint}`}
    >
      <span className="hour-temp">{fmtTemp(h.tempC, units)}</span>
      <div className="hour-bar-track">
        <div className={`hour-bar-fill ${fillClass}`} style={{ height: `${Math.max(4, prob)}%` }} />
      </div>
      <span className={`hour-prob ${isSnow ? 'is-snow' : ''}`}>{prob > 0 ? `${prob}%` : '·'}</span>
      <span className="hour-lbl">{dayHint ?? label}</span>
    </div>
  );
}

function renderHazardIcon(kind: string) {
  if (kind === 'all-snow') return <Snowflake size={13} aria-hidden="true" />;
  if (kind === 'severe-shear') return <AlertTriangle size={13} aria-hidden="true" />;
  return <ThermometerSnowflake size={13} aria-hidden="true" />;
}

function getPressureTrendLabel(trend: PointWeather['pressureTrend']): string {
  if (trend === 'rising') return '↗ Rising';
  if (trend === 'falling') return '↘ Falling';
  return '→ Steady';
}

function MetricsGrid(props: { weather: PointWeather; units: UnitPreferences }) {
  const { weather, units } = props;
  const precipRateNow =
    weather.precipMm > 0
      ? units.distance === 'mi'
        ? `${(weather.precipMm / 25.4).toFixed(2)} in/h now`
        : `${weather.precipMm.toFixed(1)} mm/h now`
      : 'Dry right now';
  const dpComfort = weather.dewpointC != null ? describeDewpointComfort(weather.dewpointC) : null;
  const pressureIsWide = weather.dewpointC == null;

  return (
    <div className="metrics-grid">
      <div className="metric-card">
        <Wind size={14} className="metric-icon" aria-hidden="true" />
        <span className="metric-label">Wind</span>
        <span className="metric-val">
          {fmtWind(weather.windSpeedKmh, units)} {compassFromDeg(weather.windDirectionDeg)}
        </span>
        {weather.windGustKmh > weather.windSpeedKmh + 5 && (
          <span className="metric-sub">Gusts {fmtWind(weather.windGustKmh, units)}</span>
        )}
      </div>
      {weather.dewpointC != null && dpComfort && (
        <div className="metric-card">
          <Thermometer size={14} className="metric-icon" aria-hidden="true" />
          <span className="metric-label">Dew Point</span>
          <span className="metric-val">{fmtTemp(weather.dewpointC, units)}</span>
          <span className="metric-sub metric-dew-comfort">
            <span className="aq-dot" style={{ background: dpComfort.color }} aria-hidden="true" />
            {dpComfort.label}
          </span>
        </div>
      )}
      <div className="metric-card">
        <Droplets size={14} className="metric-icon" aria-hidden="true" />
        <span className="metric-label">Humidity</span>
        <span className="metric-val">{weather.humidityPct}%</span>
        <span className="metric-sub">{precipRateNow}</span>
      </div>
      {weather.pressureHpa != null &&
        (pressureIsWide ? (
          <div className="metric-card is-wide">
            <div className="metric-wide-left">
              <Gauge size={14} className="metric-icon" aria-hidden="true" />
              <span className="metric-label">Pressure</span>
            </div>
            <div className="metric-wide-right">
              <span className="metric-val">{formatPressure(weather.pressureHpa, units)}</span>
              {weather.pressureTrend && (
                <span className={`metric-trend is-${weather.pressureTrend}`}>
                  {getPressureTrendLabel(weather.pressureTrend)}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="metric-card">
            <Gauge size={14} className="metric-icon" aria-hidden="true" />
            <span className="metric-label">Pressure</span>
            <span className="metric-val">{formatPressure(weather.pressureHpa, units)}</span>
            {weather.pressureTrend && (
              <span className={`metric-trend is-${weather.pressureTrend}`}>
                {getPressureTrendLabel(weather.pressureTrend)}
              </span>
            )}
          </div>
        ))}
    </div>
  );
}

export function LocationHourlyTab(props: LocationHourlyTabProps) {
  const {
    weather,
    selectedBuoy,
    selectedMetar,
    wavesEnabled,
    metarsEnabled,
    compositeMode,
    units,
    nowMs,
    dryWindow,
    airColumnAnalysis,
    peakHourInfo,
    hourlyRailRef,
    soundingWrapRef,
    soundingOpen,
    onToggleSoundingOpen,
    soundingHourIdx,
    onSelectSoundingHourIdx,
    onJumpToSoundingHour,
    onScrollHourly,
    onInspectStation,
  } = props;

  const hazard = airColumnAnalysis?.hazard ?? null;
  const radarCoverage = describeRadarCoverageAt(weather.lat, weather.lon, compositeMode);

  return (
    <div className="drawer-tab-content">
      <MetricsGrid weather={weather} units={units} />

      <LocationAirQualityCard weather={weather} units={units} nowMs={nowMs} />

      <LocationMarineCard
        weather={weather}
        selectedBuoy={selectedBuoy}
        wavesEnabled={wavesEnabled}
        units={units}
        nowMs={nowMs}
      />

      <LocationMetarCard
        weather={weather}
        selectedMetar={selectedMetar}
        metarsEnabled={metarsEnabled}
        units={units}
        nowMs={nowMs}
      />

      <LocationAccumCard weather={weather} units={units} />

      {/* Plain-English Best Dry Window Helper */}
      {dryWindow && (
        <div className={`dry-window-strip is-${dryWindow.status}`}>
          <span className="dry-window-icon" aria-hidden="true">
            {dryWindow.status === 'wet-all-day' ? <Umbrella size={13} /> : <Sun size={13} />}
          </span>
          <div className="dry-window-copy">
            <strong>{dryWindow.headline}</strong>
            <span>{dryWindow.detail}</span>
          </div>
        </div>
      )}

      {/* Automatic Vertical Air-Column Hazard Banner */}
      {hazard && (
        <div
          className={`air-hazard-banner is-${hazard.severity}`}
          role={hazard.severity === 'danger' ? 'alert' : 'status'}
        >
          <div className="air-hazard-head">
            <span className="air-hazard-title">
              {renderHazardIcon(hazard.kind)}
              <strong>{hazard.headline}</strong>
            </span>
            <button
              type="button"
              className="air-hazard-jump-btn"
              onClick={() => onJumpToSoundingHour(hazard.peakHourIdx)}
            >
              View Sounding
            </button>
          </div>
          <p className="air-hazard-detail">{hazard.detail}</p>
        </div>
      )}

      {/* Full 24-Hour Scrollable Precip & Temp Timeline */}
      {weather.hourly.length > 0 && (
        <div className="hourly-block">
          <div className="hourly-head-row">
            <span className="pro-sublabel" style={{ marginTop: 0 }}>
              Next 24 Hours
            </span>
            <div className="hourly-head-right">
              {peakHourInfo && (
                <span
                  className={`hourly-peak-pill ${peakHourInfo.idx >= 0 ? 'is-wet' : ''} ${
                    peakHourInfo.isSnow ? 'is-snow' : ''
                  }`}
                >
                  {peakHourInfo.label}
                </span>
              )}
              <div className="hourly-nav-btns">
                <button
                  type="button"
                  className="hourly-nav-btn"
                  onClick={() => onScrollHourly(-1)}
                  aria-label="Scroll earlier hours"
                  title="Earlier hours"
                >
                  <ChevronLeft size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="hourly-nav-btn"
                  onClick={() => onScrollHourly(1)}
                  aria-label="Scroll later hours"
                  title="Later hours"
                >
                  <ChevronRight size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
          <div
            ref={hourlyRailRef}
            className="hourly-bars is-24h"
            role="region"
            aria-label="24-hour temperature and precipitation forecast"
            tabIndex={0}
          >
            {weather.hourly.slice(0, 24).map((h, idx) => (
              <HourlyBarColumn
                key={h.time}
                h={h}
                idx={idx}
                isPeak={peakHourInfo?.idx === idx}
                units={units}
              />
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Vertical Air Column Sounding */}
      {weather.airColumn && weather.airColumn.length > 0 && airColumnAnalysis && (
        <div ref={soundingWrapRef}>
          <AirColumnCard
            airColumn={weather.airColumn}
            analysis={airColumnAnalysis}
            elevationM={weather.elevationM}
            units={units}
            open={soundingOpen}
            onToggleOpen={onToggleSoundingOpen}
            selectedHourIdx={soundingHourIdx}
            onSelectHourIdx={onSelectSoundingHourIdx}
          />
        </div>
      )}

      {/* Official NWS Text Forecast */}
      {weather.nwsSummary && (
        <div className="nws-summary">
          <div className="pro-sublabel" style={{ marginTop: 0 }}>
            NWS · {weather.nwsSummary.periodName}
          </div>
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
                {weather.nearestStation.station.id} · {weather.nearestStation.station.name}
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
            Open in Nerd Radar →
          </button>
        </div>
      )}

      {/* Active Precipitation Radar / Satellite Source for this Location */}
      <div className={`radar-source-strip is-${radarCoverage.tier}`} aria-label="Radar data source">
        <Radio size={12} className="radar-source-icon" aria-hidden="true" />
        <span className="radar-source-lbl">Precip source</span>
        <span className="radar-source-val">
          <strong>{radarCoverage.agency}</strong> · {radarCoverage.resolution}
        </span>
      </div>
    </div>
  );
}
