import { AlertTriangle, CloudHail, Compass, Flame, Radio, Radar, X } from 'lucide-react';
import { formatWindCompass } from '../providers/wind';
import { formatWindSpeedKt } from '../utils/units';
import type {
  RadarStation,
  SingleSiteProduct,
  StormCellAttribute,
  UnitPreferences,
} from '../types/radar';

interface StormCellCardProps {
  cell: StormCellAttribute | null;
  units: UnitPreferences;
  stations: RadarStation[];
  onClose: () => void;
  onInspectStation: (station: RadarStation, moment: SingleSiteProduct) => void;
}

function formatAge(validIso: string): string {
  if (!validIso) return 'Live';
  const ms = Date.parse(validIso);
  if (!Number.isFinite(ms)) return 'Live';
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
}

function formatHeight(kft: number, units: UnitPreferences): string {
  if (kft <= 0) return '—';
  if (units.distance === 'km') {
    return `${(kft * 0.3048).toFixed(1)} km`;
  }
  return `${kft.toFixed(1)} kft`;
}

function formatHailSize(inches: number, units: UnitPreferences): string {
  if (inches <= 0) return 'None';
  if (units.distance === 'km') {
    return `${(inches * 2.54).toFixed(1)} cm`;
  }
  return `${inches.toFixed(2).replace(/0$/, '')}"`;
}

function formatStormSpeed(kt: number, units: UnitPreferences): string {
  return formatWindSpeedKt(kt, units);
}

function severityTitle(cell: StormCellAttribute): string {
  switch (cell.severityTier) {
    case 'tvs':
      return cell.tvs === 'ETVS'
        ? 'Elevated Tornado Vortex (ETVS)'
        : 'Tornado Vortex Signature (TVS)';
    case 'meso':
      return `Mesocyclone · Level ${cell.meso}`;
    case 'hail':
      return cell.maxHailIn >= 0.75 ? 'Severe Hail Core' : 'Hail-Bearing Storm';
    case 'strong':
      return 'Strong Convective Cell';
    default:
      return 'NEXRAD Tracked Storm Cell';
  }
}

function formatScitTrackSummary(cell: StormCellAttribute): string | null {
  if (cell.trackSource !== 'nst') return null;
  if (cell.isNewCell) return 'SCIT NEW · no forecast yet';
  const parts: string[] = [];
  if (cell.forecastHorizonMin && cell.forecastHorizonMin > 0) {
    parts.push(`SCIT +${cell.forecastHorizonMin}m`);
  } else {
    parts.push('SCIT suppressed');
  }
  if (cell.pastPointsCount && cell.pastPointsCount > 0) {
    parts.push(`${cell.pastPointsCount} past`);
  }
  if (cell.fcstErrNm != null && cell.fcstErrNm > 0) {
    parts.push(`±${cell.fcstErrNm.toFixed(1)} nm`);
  }
  return parts.join(' · ');
}

export function StormCellCard({
  cell,
  units,
  stations,
  onClose,
  onInspectStation,
}: StormCellCardProps) {
  if (!cell) return null;

  const reportingStation =
    stations.find((s) => s.id === cell.stationId) ??
    stations.find((s) => s.id.endsWith(cell.nexrad));

  const recommendedMoment: SingleSiteProduct =
    cell.severityTier === 'tvs' || cell.severityTier === 'meso' ? 'VEL' : 'REF';

  const ageLabel = formatAge(cell.validIso);
  const motionHeading = formatWindCompass(cell.motionToDeg);
  const motionText = cell.isNewCell
    ? 'New cell'
    : cell.speedKt >= 5
      ? `${motionHeading} at ${formatStormSpeed(cell.speedKt, units)}`
      : 'Stationary';
  const scitSummary = formatScitTrackSummary(cell);
  const motionSub = cell.isNewCell
    ? (scitSummary ?? 'Tracking motion…')
    : cell.speedKt >= 5
      ? (scitSummary ?? `From ${String(cell.motionFromDeg).padStart(3, '0')}° · ${cell.speedKt} kt`)
      : (scitSummary ?? 'No steady drift');

  const hasHail = cell.maxHailIn > 0 || cell.poh > 0 || cell.posh > 0;
  const hailPrimary =
    cell.maxHailIn >= 0.25
      ? `Max ${formatHailSize(cell.maxHailIn, units)}`
      : cell.poh > 0
        ? `${cell.poh}% Prob`
        : 'None';
  const hailSub = hasHail ? `POH ${cell.poh}% · Severe ${cell.posh}%` : 'No hail signature';

  const rotationPrimary =
    cell.tvs !== 'NONE'
      ? cell.tvs
      : cell.meso !== null && cell.meso >= 5
        ? `Meso ${cell.meso}`
        : cell.meso !== null
          ? `3D Shear (${cell.meso})`
          : 'None';
  const rotationSub =
    cell.tvs !== 'NONE'
      ? cell.meso !== null
        ? `Tornado vortex + MDA rank ${cell.meso}`
        : 'Tornado vortex detected'
      : cell.meso !== null && cell.meso >= 5
        ? 'Mesocyclone (MDA ≥ 5)'
        : cell.meso !== null
          ? 'Correlated shear (MDA < 5)'
          : 'No rotation signature';

  return (
    <article
      className="storm-card glass-surface"
      aria-label={`Storm cell ${cell.stationId} ${cell.stormId} attributes`}
    >
      <header className="storm-card-head">
        <div className="storm-card-title-wrap">
          <span
            className="storm-tier-pill"
            style={{
              background: `${cell.color}24`,
              color: cell.color,
              borderColor: `${cell.color}66`,
            }}
          >
            {cell.severityTier === 'tvs' || cell.severityTier === 'meso' ? (
              <AlertTriangle size={12} aria-hidden="true" />
            ) : cell.severityTier === 'hail' ? (
              <CloudHail size={12} aria-hidden="true" />
            ) : (
              <Flame size={12} aria-hidden="true" />
            )}
            <span>{severityTitle(cell)}</span>
          </span>
          <h2 className="storm-card-heading">
            <span className="storm-card-id">
              {cell.stationId} · Cell {cell.stormId}
            </span>
            <span className="storm-card-age">{ageLabel}</span>
          </h2>
          <div className="storm-card-coords">
            {Math.abs(cell.lat).toFixed(3)}°{cell.lat >= 0 ? 'N' : 'S'},{' '}
            {Math.abs(cell.lon).toFixed(3)}°{cell.lon >= 0 ? 'E' : 'W'} · {cell.azimuthDeg}° at{' '}
            {cell.rangeNm} nm
          </div>
        </div>
        <button
          type="button"
          className="icon-mini-btn"
          onClick={onClose}
          aria-label="Close storm cell details"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>

      <dl className="storm-metrics-grid">
        <div className="storm-metric">
          <dt>Max Reflectivity</dt>
          <dd className="storm-metric-val">{cell.maxDbz} dBZ</dd>
          <dd className="storm-metric-sub">Core at {formatHeight(cell.maxDbzHeightKft, units)}</dd>
        </div>

        <div className="storm-metric">
          <dt>Echo Tops · VIL</dt>
          <dd className="storm-metric-val">{formatHeight(cell.topKft, units)}</dd>
          <dd className="storm-metric-sub">VIL {cell.vil} kg/m²</dd>
        </div>

        <div className="storm-metric">
          <dt>
            <Compass size={11} aria-hidden="true" /> Storm Motion
          </dt>
          <dd className="storm-metric-val">{motionText}</dd>
          <dd className="storm-metric-sub">{motionSub}</dd>
        </div>

        <div
          className={`storm-metric ${cell.tvs !== 'NONE' || (cell.meso !== null && cell.meso >= 5) ? 'is-alert' : ''}`}
        >
          <dt>Rotation / TVS</dt>
          <dd
            className="storm-metric-val"
            style={
              cell.tvs !== 'NONE' || (cell.meso !== null && cell.meso >= 5)
                ? { color: cell.color }
                : undefined
            }
          >
            {rotationPrimary}
          </dd>
          <dd className="storm-metric-sub">{rotationSub}</dd>
        </div>

        <div
          className={`storm-metric storm-metric-wide ${cell.severityTier === 'hail' ? 'is-hail' : ''}`}
        >
          <dt>
            <CloudHail size={11} aria-hidden="true" /> Hail Signature
          </dt>
          <div className="storm-metric-inline">
            <dd
              className="storm-metric-val"
              style={cell.severityTier === 'hail' ? { color: cell.color } : undefined}
            >
              {hailPrimary}
            </dd>
            <dd className="storm-metric-sub">{hailSub}</dd>
          </div>
        </div>
      </dl>

      {reportingStation && (
        <footer className="storm-card-footer">
          <button
            type="button"
            className="inspect-dome-btn"
            onClick={() => onInspectStation(reportingStation, recommendedMoment)}
          >
            {recommendedMoment === 'VEL' ? (
              <Radar size={14} aria-hidden="true" />
            ) : (
              <Radio size={14} aria-hidden="true" />
            )}
            <span>
              Inspect {reportingStation.id} Level II{' '}
              {recommendedMoment === 'VEL' ? 'Velocity' : 'Reflectivity'} →
            </span>
          </button>
        </footer>
      )}
    </article>
  );
}
