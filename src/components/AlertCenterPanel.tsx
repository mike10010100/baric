import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  BellRing,
  CheckCircle2,
  CloudRain,
  Crosshair,
  MapPin,
  Moon,
  Navigation,
  RefreshCw,
  Send,
  Snowflake,
  Trash2,
  Wind,
  X,
  Zap,
} from 'lucide-react';
import {
  getNotificationSupportState,
  requestBrowserNotificationPermission,
  sendTestWatchdogNotification,
  type NotificationSupportState,
  type WatchedPlaceStatus,
} from '../providers/alertWatchdog';
import type {
  AlertWatchdogRules,
  UnitsSystem,
  WatchdogLogEntry,
  WeatherAlertFeature,
} from '../types/radar';

interface AlertCenterPanelProps {
  open: boolean;
  onClose: () => void;
  rules: AlertWatchdogRules;
  onUpdateRules: (patch: Partial<AlertWatchdogRules>) => void;
  statuses: WatchedPlaceStatus[];
  checking: boolean;
  onRefreshNow: () => void;
  logEntries: WatchdogLogEntry[];
  onClearLog: () => void;
  units: UnitsSystem;
  hasUserLocation: boolean;
  locating: boolean;
  onLocateMe: () => void;
  canPinSelectedSpot: boolean;
  selectedSpotName: string | null;
  onPinSelectedSpot: () => void;
  onFlyToPlace: (lat: number, lon: number, name: string) => void;
  onRemoveSavedLocation: (id: string) => void;
  onOpenOfficialAlert: (alert: WeatherAlertFeature) => void;
}

function fmtTemp(c: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round((c * 9) / 5 + 32)}°F`
    : `${Math.round(c)}°C`;
}

function fmtSpeed(kmh: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round(kmh * 0.621371)} mph`
    : `${Math.round(kmh)} km/h`;
}

function fmtDist(km: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.max(1, Math.round(km * 0.621371))} mi`
    : `${Math.max(1, Math.round(km))} km`;
}

function fmtRelativeTime(tsMs: number): string {
  const diffMin = Math.max(0, Math.round((Date.now() - tsMs) / 60_000));
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const h = Math.floor(diffMin / 60);
  return `${h}h ago`;
}

/**
 * Dark Sky–inspired "My Alerts" Watchdog Drawer:
 * - Live hyperlocal rain/snow countdown cards + 2-hour sparkbars for Current Location & Saved Places
 * - Customizable rules (rain onset, severe warnings, lightning radius, wind gusts, freeze, quiet hours)
 * - Opt-in OS / PWA Notification controls + instant Test Notification + Alert History Log
 */
export function AlertCenterPanel(props: AlertCenterPanelProps) {
  const {
    open,
    onClose,
    rules,
    onUpdateRules,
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
    onRemoveSavedLocation,
    onOpenOfficialAlert,
  } = props;

  const [permState, setPermState] = useState<NotificationSupportState>(() =>
    getNotificationSupportState(),
  );
  const [testSent, setTestSent] = useState<'idle' | 'sent' | 'failed'>('idle');

  useEffect(() => {
    if (!open) return;
    setPermState(getNotificationSupportState());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const totalActiveAlerts = statuses.reduce((sum, s) => sum + s.activeAlerts.length, 0);

  const handleEnableOsNotifications = async () => {
    if (permState === 'granted') {
      onUpdateRules({ browserNotifications: !rules.browserNotifications });
      return;
    }
    const next = await requestBrowserNotificationPermission();
    setPermState(next);
    if (next === 'granted') {
      onUpdateRules({ enabled: true, browserNotifications: true });
    }
  };

  const handleTestNotification = async () => {
    const primary = statuses[0];
    const ok = await sendTestWatchdogNotification(
      primary?.name ?? 'Your Location',
      primary?.lat ?? 40.713,
      primary?.lon ?? -74.006,
    );
    setTestSent(ok ? 'sent' : 'failed');
    window.setTimeout(() => setTestSent('idle'), 3000);
  };

  const windOptions: Array<{ val: number | null; label: string }> = [
    { val: null, label: 'Off' },
    { val: 48, label: units === 'imperial' ? '30 mph' : '50 km/h' },
    { val: 64, label: units === 'imperial' ? '40 mph' : '65 km/h' },
    { val: 80, label: units === 'imperial' ? '50 mph' : '80 km/h' },
  ];

  const lightningOptions: Array<{ val: 16 | 24 | 40; label: string }> = [
    { val: 16, label: units === 'imperial' ? '10 mi' : '16 km' },
    { val: 24, label: units === 'imperial' ? '15 mi' : '24 km' },
    { val: 40, label: units === 'imperial' ? '25 mi' : '40 km' },
  ];

  return (
    <div
      className="alert-center-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="alert-center-panel glass-surface"
        role="dialog"
        aria-label="Personal Dark Sky weather alerts and watchdog rules"
      >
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
              <h2 className="alert-center-title">My Weather Alerts</h2>
              <p className="alert-center-sub">
                Hyperlocal rain onset, lightning &amp; severe warnings
              </p>
            </div>
          </div>
          <div className="alert-center-header-actions">
            <button
              type="button"
              className="icon-mini-btn"
              onClick={onRefreshNow}
              disabled={checking}
              aria-label="Check watched locations now"
              title="Check watched locations now"
            >
              <RefreshCw size={14} className={checking ? 'spin' : ''} aria-hidden="true" />
            </button>
            <button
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
          {/* OS / PWA Notification Delivery Card */}
          <section className="alert-card alert-notify-card" aria-label="Browser notification settings">
            <div className="alert-card-row">
              <div className="alert-card-info">
                <span className="alert-card-heading">
                  {permState === 'granted' && rules.browserNotifications
                    ? 'System Alerts Enabled'
                    : permState === 'denied'
                      ? 'Notifications Blocked in Browser'
                      : 'Desktop & Mobile Alerts'}
                </span>
                <span className="alert-card-meta">
                  {permState === 'unsupported'
                    ? 'In-app live banner active (browser lacks Web Notifications).'
                    : permState === 'denied'
                      ? 'Re-enable notifications in site settings to receive OS alerts.'
                      : 'Runs 100% on-device while open (+ Android PWA periodic sync).'}
                </span>
              </div>
              {permState !== 'unsupported' && permState !== 'denied' && (
                <button
                  type="button"
                  className={`chip-toggle ${
                    permState === 'granted' && rules.browserNotifications ? 'is-on' : ''
                  }`}
                  onClick={handleEnableOsNotifications}
                  aria-pressed={permState === 'granted' && rules.browserNotifications}
                >
                  {permState === 'granted' && rules.browserNotifications ? (
                    <>
                      <BellRing size={13} aria-hidden="true" /> On
                    </>
                  ) : permState === 'granted' ? (
                    <>
                      <BellOff size={13} aria-hidden="true" /> Off
                    </>
                  ) : (
                    <>
                      <Bell size={13} aria-hidden="true" /> Enable
                    </>
                  )}
                </button>
              )}
            </div>

            {permState === 'granted' && rules.browserNotifications && (
              <div className="alert-test-row">
                <button
                  type="button"
                  className="alert-test-btn"
                  onClick={handleTestNotification}
                >
                  {testSent === 'sent' ? (
                    <>
                      <CheckCircle2 size={13} aria-hidden="true" /> Test Alert Sent
                    </>
                  ) : (
                    <>
                      <Send size={13} aria-hidden="true" /> Send Test Alert
                    </>
                  )}
                </button>
                <span className="alert-test-note">
                  Zero account · Zero tracking
                </span>
              </div>
            )}
          </section>

          {/* Watched Locations Live Dark Sky Status */}
          <section className="alert-section" aria-label="Watched locations">
            <div className="alert-section-head">
              <span className="alert-section-title">Watched Places ({statuses.length})</span>
              <div className="alert-section-actions">
                {!hasUserLocation && (
                  <button
                    type="button"
                    className="alert-inline-btn"
                    onClick={onLocateMe}
                    disabled={locating}
                  >
                    <Crosshair size={12} aria-hidden="true" />
                    {locating ? 'Locating…' : 'Use My Location'}
                  </button>
                )}
                {canPinSelectedSpot && selectedSpotName && (
                  <button
                    type="button"
                    className="alert-inline-btn is-accent"
                    onClick={onPinSelectedSpot}
                  >
                    <MapPin size={12} aria-hidden="true" />
                    Watch {selectedSpotName}
                  </button>
                )}
              </div>
            </div>

            {statuses.length === 0 ? (
              <div className="alert-empty-box">
                <p>
                  No places watched yet. Click <strong>Use My Location</strong> or tap any city on
                  the map and hit <strong>Save</strong> to track minute-by-minute rain, lightning &amp;
                  severe warnings here.
                </p>
              </div>
            ) : (
              <div className="watched-places-list">
                {statuses.map((st) => {
                  const eta = st.precipEta;
                  const bars = eta?.bars ?? [];
                  return (
                    <div
                      key={st.id}
                      className={`watched-place-card ${
                        st.activeAlerts.length > 0 ? 'has-alerts' : ''
                      }`}
                    >
                      <div className="watched-place-top">
                        <button
                          type="button"
                          className="watched-place-name-btn"
                          onClick={() => onFlyToPlace(st.lat, st.lon, st.name)}
                          title={`Jump to ${st.name}`}
                        >
                          {st.isCurrentLocation ? (
                            <Navigation size={13} className="watched-place-pin is-gps" aria-hidden="true" />
                          ) : (
                            <MapPin size={13} className="watched-place-pin" aria-hidden="true" />
                          )}
                          <span className="watched-place-name">{st.name}</span>
                          {st.tempC !== null && (
                            <span className="watched-place-temp">{fmtTemp(st.tempC, units)}</span>
                          )}
                        </button>
                        {!st.isCurrentLocation && (
                          <button
                            type="button"
                            className="icon-mini-btn"
                            onClick={() => onRemoveSavedLocation(st.id)}
                            aria-label={`Stop watching ${st.name}`}
                            title={`Stop watching ${st.name}`}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      {/* Official active warning pills for this location */}
                      {st.officialAlerts.length > 0 && (
                        <div className="watched-official-row">
                          {st.officialAlerts.slice(0, 2).map((oa) => (
                            <button
                              key={oa.id}
                              type="button"
                              className="watched-official-pill"
                              style={{ borderColor: oa.categoryColor, color: oa.categoryColor }}
                              onClick={() => onOpenOfficialAlert(oa)}
                            >
                              <AlertTriangle size={11} aria-hidden="true" />
                              <span>{oa.event}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Dark Sky minute-by-minute precip headline + 2-hour sparkbar */}
                      {eta && (
                        <div className={`watched-eta-block is-${eta.status}`}>
                          <div className="watched-eta-head">
                            <span className="watched-eta-headline">{eta.headline}</span>
                            <span className="watched-eta-sub">{eta.subline}</span>
                          </div>
                          {bars.length > 0 && eta.status !== 'dry' && (
                            <div className="watched-spark-row" aria-hidden="true">
                              {bars.map((b) => (
                                <div key={b.offsetMin} className="watched-spark-col">
                                  <div className="watched-spark-track">
                                    <div
                                      className={`watched-spark-fill is-${b.precipType}`}
                                      style={{
                                        height: `${Math.max(8, Math.round(b.level01 * 100))}%`,
                                        opacity: b.level01 > 0 ? 0.95 : 0.16,
                                      }}
                                    />
                                  </div>
                                  <span className="watched-spark-lbl">{b.label}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Quick metrics strip (lightning proximity & wind gusts) */}
                      {(st.nearestLightningKm !== null || (st.gustKmh !== null && st.gustKmh >= 30)) && (
                        <div className="watched-metrics-strip">
                          {st.nearestLightningKm !== null && (
                            <span className="watched-metric is-lightning">
                              <Zap size={11} aria-hidden="true" />
                              Lightning {fmtDist(st.nearestLightningKm, units)} away
                            </span>
                          )}
                          {st.gustKmh !== null && st.gustKmh >= 30 && (
                            <span className="watched-metric">
                              <Wind size={11} aria-hidden="true" />
                              Gusts {fmtSpeed(st.gustKmh, units)}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Customizable Watchdog Rules */}
          <section className="alert-section" aria-label="Alert trigger rules">
            <div className="alert-section-head">
              <span className="alert-section-title">Alert Triggers</span>
              <button
                type="button"
                className={`chip-toggle ${rules.enabled ? 'is-on' : ''}`}
                onClick={() => onUpdateRules({ enabled: !rules.enabled })}
                aria-pressed={rules.enabled}
              >
                {rules.enabled ? 'Active' : 'Paused'}
              </button>
            </div>

            <div className={`alert-rules-box ${!rules.enabled ? 'is-paused' : ''}`}>
              <div className="alert-rule-row">
                <span className="alert-rule-label">
                  <CloudRain size={14} aria-hidden="true" />
                  Rain &amp; Snow Onset (Dark Sky)
                </span>
                <button
                  type="button"
                  className={`chip-toggle ${rules.rainOnset ? 'is-on' : ''}`}
                  onClick={() => onUpdateRules({ rainOnset: !rules.rainOnset })}
                  aria-pressed={rules.rainOnset}
                >
                  {rules.rainOnset ? 'On' : 'Off'}
                </button>
              </div>

              <div className="alert-rule-row">
                <span className="alert-rule-label">
                  <AlertTriangle size={14} aria-hidden="true" />
                  Official Severe Warnings
                </span>
                <button
                  type="button"
                  className={`chip-toggle ${rules.severeWarnings ? 'is-on' : ''}`}
                  onClick={() => onUpdateRules({ severeWarnings: !rules.severeWarnings })}
                  aria-pressed={rules.severeWarnings}
                >
                  {rules.severeWarnings ? 'On' : 'Off'}
                </button>
              </div>

              <div className="alert-rule-stack">
                <div className="alert-rule-row">
                  <span className="alert-rule-label">
                    <Zap size={14} aria-hidden="true" />
                    Lightning Proximity (GLM)
                  </span>
                  <button
                    type="button"
                    className={`chip-toggle ${rules.lightningProximity ? 'is-on' : ''}`}
                    onClick={() =>
                      onUpdateRules({ lightningProximity: !rules.lightningProximity })
                    }
                    aria-pressed={rules.lightningProximity}
                  >
                    {rules.lightningProximity ? 'On' : 'Off'}
                  </button>
                </div>
                {rules.lightningProximity && (
                  <div className="segmented-3" role="radiogroup" aria-label="Lightning alert radius">
                    {lightningOptions.map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        role="radio"
                        aria-checked={rules.lightningRadiusKm === opt.val}
                        className={`seg-btn ${
                          rules.lightningRadiusKm === opt.val ? 'is-active' : ''
                        }`}
                        onClick={() => onUpdateRules({ lightningRadiusKm: opt.val })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="alert-rule-stack">
                <span className="alert-rule-label">
                  <Wind size={14} aria-hidden="true" />
                  High Wind Gust Threshold
                </span>
                <div className="segmented-4" role="radiogroup" aria-label="High wind gust alert threshold">
                  {windOptions.map((opt) => (
                    <button
                      key={String(opt.val)}
                      type="button"
                      role="radio"
                      aria-checked={rules.highWindThresholdKmh === opt.val}
                      className={`seg-btn ${
                        rules.highWindThresholdKmh === opt.val ? 'is-active' : ''
                      }`}
                      onClick={() => onUpdateRules({ highWindThresholdKmh: opt.val })}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="alert-rule-row">
                <span className="alert-rule-label">
                  <Snowflake size={14} aria-hidden="true" />
                  Freeze / Black Ice ({units === 'imperial' ? '≤ 32°F' : '≤ 0°C'})
                </span>
                <button
                  type="button"
                  className={`chip-toggle ${rules.freezeAlert ? 'is-on' : ''}`}
                  onClick={() => onUpdateRules({ freezeAlert: !rules.freezeAlert })}
                  aria-pressed={rules.freezeAlert}
                >
                  {rules.freezeAlert ? 'On' : 'Off'}
                </button>
              </div>

              <div className="alert-rule-row">
                <span className="alert-rule-label">
                  <Moon size={14} aria-hidden="true" />
                  Quiet Hours (10p–7a · Tornadoes bypass)
                </span>
                <button
                  type="button"
                  className={`chip-toggle ${rules.quietHoursEnabled ? 'is-on' : ''}`}
                  onClick={() =>
                    onUpdateRules({ quietHoursEnabled: !rules.quietHoursEnabled })
                  }
                  aria-pressed={rules.quietHoursEnabled}
                >
                  {rules.quietHoursEnabled ? 'On' : 'Off'}
                </button>
              </div>
            </div>
          </section>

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
                      <span className="alert-log-time">{fmtRelativeTime(entry.firedAtMs)}</span>
                    </div>
                    <span className="alert-log-body">{entry.body}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}
