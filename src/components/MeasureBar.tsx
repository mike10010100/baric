import { RotateCcw, Ruler, X } from 'lucide-react';
import {
  bearingDeg,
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
    onCycleSpeed,
    onReset,
    onClose,
  } = props;

  if (!active) return null;

  const origin = points[0] ?? null;
  const target = points[1] ?? preview;
  const hasLine = Boolean(origin && target);
  const distKm = hasLine ? haversineKm(origin!, target!) : 0;
  const brg = hasLine ? bearingDeg(origin!, target!) : 0;

  return (
    <div className="measure-bar glass-pill" role="region" aria-label="Distance and storm ETA ruler">
      <Ruler size={14} className="measure-icon" aria-hidden="true" />
      {!origin ? (
        <span className="measure-hint">Click map to set storm or origin point</span>
      ) : !hasLine ? (
        <span className="measure-hint">Click destination to measure distance &amp; ETA</span>
      ) : (
        <div className="measure-metrics">
          <strong className="measure-dist">{formatMeasureDistance(distKm, units)}</strong>
          <span className="measure-sep" aria-hidden="true">·</span>
          <span className="measure-brg">{formatMeasureBearing(brg)}</span>
          <span className="measure-sep" aria-hidden="true">·</span>
          <span className="measure-eta">ETA {formatStormEta(distKm, speedKmh)}</span>
          <button
            type="button"
            className="measure-speed-chip"
            onClick={onCycleSpeed}
            title="Click to cycle storm steering speed"
          >
            @ {speedLabel}
          </button>
        </div>
      )}

      {origin && (
        <button
          type="button"
          className="icon-mini-btn"
          onClick={onReset}
          aria-label="Reset measurement"
          title="Start new measurement"
        >
          <RotateCcw size={13} />
        </button>
      )}
      <button
        type="button"
        className="icon-mini-btn"
        onClick={onClose}
        aria-label="Exit measure mode"
        title="Exit measure mode (Esc)"
      >
        <X size={14} />
      </button>
    </div>
  );
}
