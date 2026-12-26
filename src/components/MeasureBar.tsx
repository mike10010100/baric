import { ArrowLeftRight, RotateCcw, Ruler, X } from 'lucide-react';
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
  onFlipDirection?: () => void;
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
    onFlipDirection,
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
        <span className="measure-hint">Select origin point A on the map</span>
      ) : !hasLine ? (
        <span className="measure-hint">Select destination B for distance &amp; storm ETA</span>
      ) : (
        <div className="measure-metrics">
          <strong className="measure-dist">{formatMeasureDistance(distKm, units)}</strong>
          <span className="measure-sep measure-brg-sep" aria-hidden="true">·</span>
          <span className="measure-brg">{formatMeasureBearing(brg)}</span>
          <span className="measure-sep" aria-hidden="true">·</span>
          {alignment?.isMovingAway ? (
            <span
              className="measure-away"
              title={`Storm steering opposes drawn A→B bearing by ${alignment.angleDiffDeg}°`}
            >
              Moving away ({alignment.angleDiffDeg}° off-track)
            </span>
          ) : (
            <span className="measure-eta">ETA {formatStormEta(distKm, speedKmh)}</span>
          )}
          <button
            type="button"
            className={`measure-speed-chip ${isSteeringSpeed ? 'is-steering' : ''}`}
            onClick={onCycleSpeed}
            title={steeringTooltip ?? 'Click to cycle storm steering speed presets'}
          >
            @ {speedLabel} ↻
          </button>
        </div>
      )}

      {points.length === 2 && onFlipDirection && (
        <button
          type="button"
          className="icon-mini-btn measure-action-btn"
          onClick={onFlipDirection}
          aria-label="Flip measurement direction A to B"
          title="Flip A ↔ B direction"
        >
          <ArrowLeftRight size={13} aria-hidden="true" />
          <span className="show-mobile-lbl">Flip</span>
        </button>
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
