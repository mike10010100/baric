import { Compass, ExternalLink, Gauge, Wind, X } from 'lucide-react';
import { formatPressure } from '../providers/wind';
import { formatWindSpeedKt } from '../utils/units';
import type { TropicalCyclone, UnitPreferences } from '../types/radar';

interface TropicalCycloneCardProps {
  storm: TropicalCyclone;
  units: UnitPreferences;
  onClose: () => void;
}

export default function TropicalCycloneCard({ storm, units, onClose }: TropicalCycloneCardProps) {
  const windPrimary = storm.maxWindKt !== null ? formatWindSpeedKt(storm.maxWindKt, units) : '—';
  const windSub =
    storm.maxWindKt !== null
      ? `${storm.maxWindKt} kt sustained${storm.gustKt !== null ? ` · Gusts ${storm.gustKt} kt` : ''}`
      : 'Wind estimate pending';
  const pressurePrimary =
    storm.pressureHpa !== null ? formatPressure(storm.pressureHpa, units) : '—';
  const agencyLabel = storm.source === 'nhc' ? 'NOAA NHC Official' : 'GDACS Global TC';

  return (
    <article
      className="storm-card glass-surface"
      aria-label={`Tropical Cyclone ${storm.name} advisory details`}
    >
      <header className="storm-card-head">
        <div className="storm-card-title-wrap">
          <span
            className="storm-tier-pill"
            style={{
              background: `${storm.color}24`,
              color: storm.color,
              borderColor: `${storm.color}66`,
            }}
          >
            <Compass size={12} aria-hidden="true" />
            <span>{storm.categoryLabel}</span>
          </span>
          <h2 className="storm-card-heading">
            <span className="storm-card-id">{storm.name}</span>
            <span className="storm-card-age">{storm.basin}</span>
          </h2>
          <div className="storm-card-coords">
            {Math.abs(storm.lat).toFixed(2)}°{storm.lat >= 0 ? 'N' : 'S'},{' '}
            {Math.abs(storm.lon).toFixed(2)}°{storm.lon >= 0 ? 'E' : 'W'} · {agencyLabel}
            {storm.advisoryNum ? ` · Adv #${storm.advisoryNum}` : ''}
          </div>
        </div>
        <button
          type="button"
          className="icon-mini-btn"
          onClick={onClose}
          aria-label="Close tropical cyclone details"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>

      <dl className="storm-metrics-grid">
        <div className="storm-metric">
          <dt>
            <Wind size={11} aria-hidden="true" /> Max Winds
          </dt>
          <dd className="storm-metric-val" style={{ color: storm.color }}>
            {windPrimary}
          </dd>
          <dd className="storm-metric-sub">{windSub}</dd>
        </div>

        <div className="storm-metric">
          <dt>
            <Gauge size={11} aria-hidden="true" /> Central Pressure
          </dt>
          <dd className="storm-metric-val">{pressurePrimary}</dd>
          <dd className="storm-metric-sub">{storm.advisoryTime ?? 'Latest bulletin'}</dd>
        </div>

        {storm.summary && (
          <div className="storm-metric storm-metric-wide">
            <dt>Advisory Summary</dt>
            <dd
              className="storm-metric-sub"
              style={{ marginTop: 2, whiteSpace: 'normal', lineHeight: 1.4 }}
            >
              {storm.summary}
            </dd>
          </div>
        )}
      </dl>

      {storm.reportUrl && (
        <footer className="storm-card-footer">
          <a
            href={storm.reportUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inspect-dome-btn"
            style={{ textDecoration: 'none' }}
          >
            <ExternalLink size={14} aria-hidden="true" />
            <span>Open Official {storm.source === 'nhc' ? 'NHC' : 'GDACS'} Bulletin →</span>
          </a>
        </footer>
      )}
    </article>
  );
}
