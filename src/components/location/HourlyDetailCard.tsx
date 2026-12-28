import type React from 'react';
import { Clock, Layers, X } from 'lucide-react';
import { compassFromDeg, describeWmoCode } from '../../providers/weather';
import { formatPressure } from '../../providers/wind';
import type { HourlyForecastPoint, UnitPreferences } from '../../types/radar';
import {
  fmtLiquid,
  fmtSnow,
  fmtTemp,
  fmtWind,
  formatHourFullLabel,
  formatHourShort,
  isIceWmo,
  isSnowWmo,
} from './locationFormatters';

interface InteractiveHourlyBarsProps {
  hours: HourlyForecastPoint[];
  selectedIdx: number | null;
  peakIdx: number;
  units: UnitPreferences;
  ariaLabel: string;
  showNowAtZero?: boolean;
  compact?: boolean;
  railRef?: React.RefObject<HTMLDivElement | null>;
  onSelectHour: (idx: number) => void;
}

function HourlyBarButton(props: {
  h: HourlyForecastPoint;
  idx: number;
  isSelected: boolean;
  isPeak: boolean;
  showNowAtZero: boolean;
  units: UnitPreferences;
  onSelect: () => void;
}) {
  const { h, idx, isSelected, isPeak, showNowAtZero, units, onSelect } = props;
  const { label, isMidnight, dayHint } = formatHourShort(h.time, idx, showNowAtZero);
  const prob = Number.isFinite(h.precipProb)
    ? Math.max(0, Math.min(100, Math.round(h.precipProb)))
    : 0;
  const isSnow = isSnowWmo(h.weatherCode, h.snowfallCm);
  const isIce = isIceWmo(h.weatherCode);
  const liquidHint = h.precipMm > 0 ? ` (${fmtLiquid(h.precipMm, units)})` : '';
  const fillClass = isIce ? 'is-ice' : isSnow ? 'is-snow' : '';
  const summary = `${formatHourFullLabel(h.time)}: ${fmtTemp(h.tempC, units)}, ${prob}% precip${liquidHint}`;

  return (
    <button
      type="button"
      className={`hour-col is-interactive ${isPeak ? 'is-peak' : ''} ${
        isSelected ? 'is-selected' : ''
      } ${isMidnight ? 'is-day-break' : ''}`}
      aria-pressed={isSelected}
      aria-label={summary}
      title={`${summary} — tap for full hour details`}
      onClick={onSelect}
    >
      <span className="hour-temp">{fmtTemp(h.tempC, units)}</span>
      <div className="hour-bar-track" aria-hidden="true">
        <div className={`hour-bar-fill ${fillClass}`} style={{ height: `${Math.max(4, prob)}%` }} />
      </div>
      <span className={`hour-prob ${isSnow ? 'is-snow' : ''}`}>{prob > 0 ? `${prob}%` : '·'}</span>
      <span className="hour-lbl">{dayHint ?? label}</span>
    </button>
  );
}

export function InteractiveHourlyBars(props: InteractiveHourlyBarsProps) {
  const {
    hours,
    selectedIdx,
    peakIdx,
    units,
    ariaLabel,
    showNowAtZero = true,
    compact = false,
    railRef,
    onSelectHour,
  } = props;

  return (
    <div
      ref={railRef}
      className={`hourly-bars is-24h ${compact ? 'is-day-drilldown' : ''}`}
      role="region"
      aria-label={ariaLabel}
      tabIndex={0}
    >
      {hours.map((h, idx) => (
        <HourlyBarButton
          key={h.time}
          h={h}
          idx={idx}
          isSelected={selectedIdx === idx}
          isPeak={peakIdx === idx}
          showNowAtZero={showNowAtZero}
          units={units}
          onSelect={() => onSelectHour(idx)}
        />
      ))}
    </div>
  );
}

interface HourlyDetailCardProps {
  hour: HourlyForecastPoint;
  dayPrefix?: string;
  units: UnitPreferences;
  onOpenSounding?: () => void;
  onClose: () => void;
}

function buildPrecipSummary(hour: HourlyForecastPoint, units: UnitPreferences): string {
  const prob = Math.round(Math.max(0, Math.min(100, hour.precipProb)));
  const parts: string[] = [`${prob}%`];
  if (hour.precipMm >= 0.05) {
    parts.push(`${fmtLiquid(hour.precipMm, units)}/h`);
  }
  if ((hour.snowfallCm ?? 0) >= 0.05) {
    parts.push(`${fmtSnow(hour.snowfallCm ?? 0, units)}/h snow`);
  }
  return parts.join(' · ');
}

function buildWindSummary(hour: HourlyForecastPoint, units: UnitPreferences): string | null {
  if (hour.windSpeedKmh == null) return null;
  const dir = hour.windDirectionDeg != null ? ` ${compassFromDeg(hour.windDirectionDeg)}` : '';
  const base = `${fmtWind(hour.windSpeedKmh, units)}${dir}`;
  if (hour.windGustKmh != null && hour.windGustKmh >= hour.windSpeedKmh + 6) {
    return `${base} (G ${fmtWind(hour.windGustKmh, units)})`;
  }
  return base;
}

export function HourlyDetailCard(props: HourlyDetailCardProps) {
  const { hour, dayPrefix, units, onOpenSounding, onClose } = props;
  const heading = formatHourFullLabel(hour.time, dayPrefix);
  const condition = describeWmoCode(hour.weatherCode ?? 0);
  const precipText = buildPrecipSummary(hour, units);
  const windText = buildWindSummary(hour, units);

  return (
    <div className="hour-detail-card" role="region" aria-label={`Hourly forecast for ${heading}`}>
      <div className="hour-detail-head">
        <div className="hour-detail-title-group">
          <span className="hour-detail-time">
            <Clock size={12} className="accent" aria-hidden="true" />
            <strong>{heading}</strong>
          </span>
          <span className="hour-detail-cond">{condition}</span>
        </div>
        <div className="hour-detail-actions">
          {onOpenSounding && (
            <button
              type="button"
              className="hour-detail-sounding-btn"
              onClick={onOpenSounding}
              title="Jump to vertical air column sounding for this hour"
            >
              <Layers size={11} aria-hidden="true" />
              <span>Sounding</span>
            </button>
          )}
          <button
            type="button"
            className="hour-detail-close-btn"
            onClick={onClose}
            aria-label="Close hour details"
            title="Close hour details"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="hour-detail-grid">
        <div className="hour-detail-stat">
          <span className="hour-detail-lbl">Temp</span>
          <strong className="hour-detail-val">
            {fmtTemp(hour.tempC, units)}
            {hour.apparentTempC != null && Math.round(hour.apparentTempC) !== Math.round(hour.tempC)
              ? ` · Feels ${fmtTemp(hour.apparentTempC, units)}`
              : ''}
          </strong>
        </div>

        <div className="hour-detail-stat">
          <span className="hour-detail-lbl">Precip</span>
          <strong className="hour-detail-val">{precipText}</strong>
        </div>

        {windText && (
          <div className="hour-detail-stat">
            <span className="hour-detail-lbl">Wind</span>
            <strong className="hour-detail-val">{windText}</strong>
          </div>
        )}

        {(hour.dewpointC != null || hour.humidityPct != null) && (
          <div className="hour-detail-stat">
            <span className="hour-detail-lbl">Dew Pt / RH</span>
            <strong className="hour-detail-val">
              {hour.dewpointC != null ? fmtTemp(hour.dewpointC, units) : '—'}
              {hour.humidityPct != null ? ` · ${Math.round(hour.humidityPct)}%` : ''}
            </strong>
          </div>
        )}

        {hour.pressureHpa != null && (
          <div className="hour-detail-stat">
            <span className="hour-detail-lbl">Pressure</span>
            <strong className="hour-detail-val">{formatPressure(hour.pressureHpa, units)}</strong>
          </div>
        )}
      </div>
    </div>
  );
}
