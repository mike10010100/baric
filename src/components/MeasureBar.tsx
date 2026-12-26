import { RotateCcw, Ruler, X } from 'lucide-react';
import {
  bearingDeg,
  classifyMeasureSteeringAlignment,
  formatMeasureBearing,
  formatMeasureDistance,
  formatStormEta,
  haversineKm,
} from '../utils/geoMeasure';
import type { MeasurePoint, UnitsSystem } from '../types/radar';

interface MeasureBarProps {
  active: boolean;
  points: MeasurePoint[];
  preview: MeasurePoint | null;
  units: UnitsSystem;
  speedKmh: number;
  speedLabel: string;
  isSteeringSpeed?: boolean;
  steeringToDeg?: number | null;
  steeringTooltip?: string;
  onCycleSpeed: () => void;
  onReset: () => void;
  onClose: () => void;
}

export function MeasureBar(props: MeasureBarProps) {
  const {
    active,
    points,
    preview,
    units,
    speedKmh,
    speedLabel,
    isSteeringSpeed = false,
    steeringToDeg = null,
    steeringTooltip,
    onCycleSpeed,
    onReset,
    onClose,
  } = props;

  if (!active) return null;

  const origin = points[0] ?? null;
  const target = points[1] ?? preview;
  const hasLine = Boolean(origin && target);
  const rawDistKm = hasLine ? haversineKm(origin!, target!) : 0;
  const rawBrg = hasLine ? bearingDeg(origin!, target!) : 0;
  const distKm = Number.isFinite(rawDistKm) ? rawDistKm : 0;
  const brg = Number.isFinite(rawBrg) ? rawBrg : 0;
  const alignment =
    hasLine && isSteeringSpeed && steeringToDeg !== null
      ? classifyMeasureSteeringAlignment(brg, steeringToDeg)
      : null;

  return (
    <div className="measure-bar glass-pill" role="region" aria-label="Distance and storm ETA ruler">
      <Ruler size={14} className="measure-icon" aria-hidden="true" />
      {!origin ? (
        <span className="measure-hint">Tap map to set origin point</span>
      ) : !hasLine ? (
        <span className="measure-hint">Tap destination for distance &amp; ETA</span>
      ) : (
        <div className="measure-metrics">
          <strong className="measure-dist">{formatMeasureDistance(distKm, units)}</strong>
          <span className="measure-sep measure-brg-sep" aria-hidden="true">·</span>
          <span className="measure-brg">{formatMeasureBearing(brg)}</span>
          <span className="measure-sep" aria-hidden="true">·</span>
          <span className="measure-eta">ETA {formatStormEta(distKm, speedKmh)}</span>
          {alignment?.isMovingAway && (
            <span
              className="measure-away"
              title={`Storm steering opposes drawn A→B bearing by ${alignment.angleDiffDeg}°`}
            >
              (moving away)
            </span>
          )}
          <button
            type="button"
            className={`measure-speed-chip ${isSteeringSpeed ? 'is-steering' : ''}`}
            onClick={onCycleSpeed}
            title={steeringTooltip ?? 'Tap to cycle storm steering speed'}
          >
            @ {speedLabel}
          </button>
        </div>
      )}

      {origin && (
        <button
          type="button"
          className="icon-mini-btn measure-action-btn"
          onClick={onReset}
          aria-label="Reset measurement"
          title="Start new measurement"
        >
          <RotateCcw size={13} aria-hidden="true" />
          <span className="show-mobile-lbl">Reset</span>
        </button>
      )}
      <button
        type="button"
        className="icon-mini-btn measure-action-btn"
        onClick={onClose}
        aria-label="Exit measure mode"
        title="Exit measure mode (Esc)"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
