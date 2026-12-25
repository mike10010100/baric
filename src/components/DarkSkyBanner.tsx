import { AlertTriangle, CloudRain, CloudSnow, Snowflake, Wind, X, Zap } from 'lucide-react';
import type { WatchedPlaceStatus } from '../providers/alertWatchdog';
import type { WatchdogAlertItem } from '../types/radar';

interface DarkSkyBannerProps {
  alert: WatchdogAlertItem;
  status: WatchedPlaceStatus;
  onSelect: () => void;
  onDismiss: () => void;
}

function renderAlertIcon(alert: WatchdogAlertItem, status: WatchedPlaceStatus) {
  if (alert.category === 'extreme' || alert.category === 'severe') {
    return <AlertTriangle size={15} aria-hidden="true" />;
  }
  if (alert.category === 'lightning') {
    return <Zap size={15} aria-hidden="true" />;
  }
  if (alert.category === 'precip') {
    const pt = status.precipEta?.precipType;
    if (pt === 'snow' || pt === 'mix') return <CloudSnow size={15} aria-hidden="true" />;
    if (pt === 'ice') return <Snowflake size={15} aria-hidden="true" />;
    return <CloudRain size={15} aria-hidden="true" />;
  }
  if (alert.title.toLowerCase().includes('freez')) {
    return <Snowflake size={15} aria-hidden="true" />;
  }
  return <Wind size={15} aria-hidden="true" />;
}

/**
 * Floating Dark Sky–style hyperlocal status pill tucked cleanly below the TopBar
 * whenever a watched location has active/incoming precipitation, nearby lightning,
 * wind/freeze threshold triggers, or an active official warning.
 */
export function DarkSkyBanner(props: DarkSkyBannerProps) {
  const { alert, status, onSelect, onDismiss } = props;
  const bars = alert.category === 'precip' ? status.precipEta?.bars ?? [] : [];

  return (
    <div
      className="darksky-banner-region"
      role="region"
      aria-label="Live personal weather alert"
    >
      <div
        className={`darksky-banner glass-pill is-${alert.category}`}
        role="status"
        aria-live="polite"
      >
        <button
          type="button"
          className="darksky-banner-main"
          onClick={onSelect}
          title={`${alert.title} — ${alert.body}. Click to inspect`}
        >
          <span className={`darksky-banner-icon is-${alert.category}`}>
            {renderAlertIcon(alert, status)}
          </span>
          <span className="darksky-banner-copy">
            <span className="darksky-banner-title">{alert.title}</span>
            <span className="darksky-banner-sub">{alert.body}</span>
          </span>
          {bars.length > 0 && (
            <span className="darksky-mini-spark" aria-hidden="true">
              {bars.map((b) => (
                <span
                  key={b.offsetMin}
                  className={`darksky-mini-bar is-${b.precipType}`}
                  style={{
                    height: `${Math.max(16, Math.round(b.level01 * 100))}%`,
                    opacity: b.level01 > 0 ? 0.95 : 0.2,
                  }}
                />
              ))}
            </span>
          )}
        </button>
        <button
          type="button"
          className="darksky-banner-dismiss"
          onClick={onDismiss}
          aria-label="Dismiss weather alert banner"
          title="Dismiss"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
