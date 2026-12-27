import { useEffect, useRef, useState } from 'react';
import { Bell, BellRing, RefreshCw, Sparkles, X } from 'lucide-react';
import {
  ALERT_PRESETS,
  detectAlertPreset,
  type WatchedPlaceInput,
  type WatchedPlaceStatus,
} from '../providers/alertWatchdog';
import { handleRadioGroupKeyDown } from '../utils/a11y';
import type {
  AlertWatchdogRules,
  UnitPreferences,
  WatchdogLogEntry,
  WeatherAlertFeature,
} from '../types/radar';
import { DeliverySettingsCard } from './alerts/DeliverySettingsCard';
import { TriggerRulesSection } from './alerts/TriggerRulesSection';
import { WatchedPlacesSection } from './alerts/WatchedPlacesSection';
import { fmtRelativeTime } from './alerts/alertFormatters';

interface AlertCenterPanelProps {
  open: boolean;
  onClose: () => void;
  rules: AlertWatchdogRules;
  onUpdateRules: (patch: Partial<AlertWatchdogRules>) => void;
  onToggleMutePlace: (placeId: string) => void;
  watchedPlaces: WatchedPlaceInput[];
  statuses: WatchedPlaceStatus[];
  checking: boolean;
  onRefreshNow: () => void;
  logEntries: WatchdogLogEntry[];
  onClearLog: () => void;
  units: UnitPreferences;
  hasUserLocation: boolean;
  locating: boolean;
  onLocateMe: () => void;
  canPinSelectedSpot: boolean;
  selectedSpotName: string | null;
  onPinSelectedSpot: () => void;
  onFlyToPlace: (lat: number, lon: number, name: string) => void;
  onAddWatchedPlace?: (place: { name: string; lat: number; lon: number }) => void;
  onRemoveSavedLocation: (id: string) => void;
  onOpenOfficialAlert: (alert: WeatherAlertFeature) => void;
}

function AlertCenterContent(
  props: Omit<AlertCenterPanelProps, 'open'> & {
    closeBtnRef: React.RefObject<HTMLButtonElement | null>;
  },
) {
  const {
    onClose,
    closeBtnRef,
    rules,
    onUpdateRules,
    onToggleMutePlace,
    watchedPlaces,
    statuses,
    checking,
    onRefreshNow,
    logEntries,
    onClearLog,
    units,
    hasUserLocation,
    locating,
    onLocateMe,
    canPinSelectedSpot,
    selectedSpotName,
    onPinSelectedSpot,
    onFlyToPlace,
    onAddWatchedPlace,
    onRemoveSavedLocation,
    onOpenOfficialAlert,
  } = props;

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const totalActiveAlerts = statuses.reduce((sum, s) => sum + s.activeAlerts.length, 0);
  const activePreset = detectAlertPreset(rules);
  const activePresetMeta = ALERT_PRESETS.find((p) => p.id === activePreset);
  const lastUpdatedMs = statuses.reduce((max, s) => Math.max(max, s.updatedAtMs ?? 0), 0);

  const subtitle = checking
    ? 'Checking live radar & alerts…'
    : lastUpdatedMs > 0
      ? `Checked ${fmtRelativeTime(lastUpdatedMs, nowMs)} · rain, lightning & warnings`
      : 'Hyperlocal rain onset, lightning & severe warnings';

  return (
    <>
      <div className="alert-center-header">
        <div className="alert-center-title-group">
          <span className={`alert-center-icon ${totalActiveAlerts > 0 ? 'has-active' : ''}`}>
            {totalActiveAlerts > 0 ? (
              <BellRing size={16} aria-hidden="true" />
            ) : (
              <Bell size={16} aria-hidden="true" />
            )}
          </span>
          <div>
            <h2 id="alert-center-title" className="alert-center-title">
              My Weather Alerts
            </h2>
            <p className="alert-center-sub">{subtitle}</p>
          </div>
        </div>
        <div className="alert-center-header-actions">
          {totalActiveAlerts > 0 && (
            <button
              type="button"
              className="alert-inline-btn"
              onClick={onClearLog}
              aria-label="Dismiss active weather notifications"
              title="Dismiss active notification badge"
            >
              <span>Dismiss</span>
            </button>
          )}
          <button
            type="button"
            className="alert-inline-btn"
            onClick={onRefreshNow}
            disabled={checking}
            aria-label="Check watched locations now"
            title="Check watched locations now"
          >
            <RefreshCw size={12} className={checking ? 'spin' : ''} aria-hidden="true" />
            <span>{checking ? 'Checking…' : 'Check'}</span>
          </button>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-mini-btn"
            onClick={onClose}
            aria-label="Close My Weather Alerts"
            title="Close (Esc)"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="alert-center-body">
        <DeliverySettingsCard
          rules={rules}
          onUpdateRules={onUpdateRules}
          watchedPlaces={watchedPlaces}
          statuses={statuses}
          units={units}
        />

        {/* One-Tap Quick Presets */}
        <section className="alert-section" aria-label="Quick notification profiles">
          <div className="alert-section-head">
            <span className="alert-section-title">
              <Sparkles
                size={11}
                aria-hidden="true"
                style={{ marginRight: 4, verticalAlign: -1 }}
              />
              Quick Profile
            </span>
            {activePreset === 'custom' && <span className="micro-badge">Custom</span>}
          </div>
          <div
            className="alert-presets-row"
            role="radiogroup"
            tabIndex={-1}
            aria-label="Notification preset"
            onKeyDown={handleRadioGroupKeyDown}
          >
            {ALERT_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={activePreset === preset.id}
                className={`alert-preset-btn ${activePreset === preset.id ? 'is-active' : ''}`}
                title={preset.description}
                onClick={() => onUpdateRules(preset.patch)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <p className="alert-preset-summary">
            {activePresetMeta
              ? activePresetMeta.description
              : 'Custom rule mix — tap any preset above to reset.'}
          </p>
        </section>

        <WatchedPlacesSection
          statuses={statuses}
          rules={rules}
          units={units}
          hasUserLocation={hasUserLocation}
          locating={locating}
          onLocateMe={onLocateMe}
          canPinSelectedSpot={canPinSelectedSpot}
          selectedSpotName={selectedSpotName}
          onPinSelectedSpot={onPinSelectedSpot}
          onToggleMutePlace={onToggleMutePlace}
          onFlyToPlace={onFlyToPlace}
          onAddWatchedPlace={onAddWatchedPlace}
          onRemoveSavedLocation={onRemoveSavedLocation}
          onOpenOfficialAlert={onOpenOfficialAlert}
        />

        <TriggerRulesSection
          rules={rules}
          watchedCount={statuses.length}
          units={units}
          onUpdateRules={onUpdateRules}
        />

        {/* Recent Alert Log */}
        {logEntries.length > 0 && (
          <section className="alert-section" aria-label="Recent triggered alerts">
            <div className="alert-section-head">
              <span className="alert-section-title">Recent History ({logEntries.length})</span>
              <button type="button" className="alert-inline-btn" onClick={onClearLog}>
                Clear
              </button>
            </div>
            <div className="alert-log-list">
              {logEntries.slice(0, 8).map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className={`alert-log-item is-${entry.category}`}
                  onClick={() => onFlyToPlace(entry.lat, entry.lon, entry.placeName)}
                >
                  <div className="alert-log-top">
                    <span className="alert-log-title">{entry.title}</span>
                    <span className="alert-log-time">
                      {fmtRelativeTime(entry.firedAtMs, nowMs)}
                    </span>
                  </div>
                  <span className="alert-log-body">{entry.body}</span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </>
  );
}

/**
 * Dark Sky–inspired "My Alerts" Watchdog Drawer:
 * - One-tap Notification Presets (Essential · Storm Chaser · Severe Only) + fine-grained tuning
 * - Dual delivery: instant On-Device Alerts while open + optional Closed-App Encrypted Web Push
 * - Per-location live rain/snow countdowns, 2-hour sparkbars, and 1-tap Mute/Unmute toggles
 */
export function AlertCenterPanel(props: AlertCenterPanelProps) {
  const { open, onClose, ...contentProps } = props;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Native <dialog>.showModal() provides browser-managed inert backdrop, Tab/Shift+Tab
  // focus trap, Escape dismissal, and automatic focus restoration to the trigger button.
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        try {
          el.showModal();
        } catch {
          // Graceful fallback if modal top-layer cannot open in restricted environments
          el.setAttribute('open', '');
        }
        closeBtnRef.current?.focus();
      }
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  const isPointerOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>) => {
    const el = dialogRef.current;
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  if (!open) {
    return <dialog ref={dialogRef} className="alert-center-dialog glass-surface" />;
  }

  return (
    <dialog
      ref={dialogRef}
      className="alert-center-dialog alert-center-panel glass-surface"
      aria-labelledby="alert-center-title"
      onCancel={(e) => {
        e.preventDefault();
        onCloseRef.current();
      }}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isPointerOutsideDialog(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutsideRef.current && isPointerOutsideDialog(e)) {
          pressedOutsideRef.current = false;
          onCloseRef.current();
        } else {
          pressedOutsideRef.current = false;
        }
      }}
    >
      <AlertCenterContent onClose={onClose} closeBtnRef={closeBtnRef} {...contentProps} />
    </dialog>
  );
}
