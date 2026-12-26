import { useEffect, useRef, useState } from 'react';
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
  Plus,
  Radio,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Snowflake,
  Sparkles,
  Trash2,
  Wind,
  X,
  Zap,
} from 'lucide-react';
import {
  ALERT_PRESETS,
  detectAlertPreset,
  formatHourLabel,
  getBackgroundPushCapability,
  getNotificationSupportState,
  requestBrowserNotificationPermission,
  sendRealBackgroundPushTest,
  sendTestWatchdogNotification,
  subscribeBackgroundPush,
  unsubscribeBackgroundPush,
  type NotificationSupportState,
  type WatchedPlaceInput,
  type WatchedPlaceStatus,
} from '../providers/alertWatchdog';
import { searchLocations } from '../providers/weather';
import { handleRadioGroupKeyDown } from '../utils/a11y';
import type {
  AlertWatchdogRules,
  PrecipMinIntensity,
  SearchResult,
  UnitsSystem,
  WarningTier,
  WatchdogLogEntry,
  WeatherAlertFeature,
} from '../types/radar';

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
  units: UnitsSystem;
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

const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);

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
  if (!Number.isFinite(tsMs)) return 'Just now';
  const diffMin = Math.max(0, Math.round((Date.now() - tsMs) / 60_000));
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const h = Math.floor(diffMin / 60);
  return `${h}h ago`;
}

/**
 * Dark Sky–inspired "My Alerts" Watchdog Drawer:
 * - One-tap Notification Presets (Essential · Storm Chaser · Severe Only) + fine-grained tuning
 * - Dual delivery: instant On-Device Alerts while open + optional Closed-App Encrypted Web Push
 * - Per-location live rain/snow countdowns, 2-hour sparkbars, and 1-tap Mute/Unmute toggles
 */
export function AlertCenterPanel(props: AlertCenterPanelProps) {
  const {
    open,
    onClose,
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

  const [permState, setPermState] = useState<NotificationSupportState>(() =>
    getNotificationSupportState(),
  );
  const [testSent, setTestSent] = useState<'idle' | 'sent' | 'failed'>('idle');
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const [pushTestState, setPushTestState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [addCityOpen, setAddCityOpen] = useState(false);
  const [addCityQuery, setAddCityQuery] = useState('');
  const [addCityResults, setAddCityResults] = useState<SearchResult[]>([]);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const mountedRef = useRef(true);
  const testTimerRef = useRef<number | null>(null);
  const pushTestTimerRef = useRef<number | null>(null);

  const pushCap = getBackgroundPushCapability();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (testTimerRef.current !== null) window.clearTimeout(testTimerRef.current);
      if (pushTestTimerRef.current !== null) window.clearTimeout(pushTestTimerRef.current);
    };
  }, []);

  // Native <dialog>.showModal() provides browser-managed inert backdrop, Tab/Shift+Tab
  // focus trap, Escape dismissal, and automatic focus restoration to the trigger button.
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      setPermState(getNotificationSupportState());
      setPushError(null);
      if (!el.open) {
        try {
          el.showModal();
        } catch {
          // Graceful fallback if modal top-layer cannot open in restricted environments
          el.setAttribute('open', '');
        }
      }
    } else if (el.open) {
      el.close();
      setAddCityOpen(false);
      setAddCityQuery('');
      setAddCityResults([]);
    }
  }, [open]);

  // Debounced inline city search inside Watched Places
  useEffect(() => {
    if (!addCityOpen || !addCityQuery.trim()) {
      setAddCityResults([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      searchLocations(addCityQuery, [], ctrl.signal)
        .then((items) => {
          if (!ctrl.signal.aborted) {
            setAddCityResults(items.filter((i) => i.kind === 'place').slice(0, 5));
          }
        })
        .catch(() => {});
    }, 200);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [addCityOpen, addCityQuery]);

  if (!open) {
    return <dialog ref={dialogRef} className="alert-center-dialog glass-surface" />;
  }

  const totalActiveAlerts = statuses.reduce((sum, s) => sum + s.activeAlerts.length, 0);
  const activePreset = detectAlertPreset(rules);
  const activePresetMeta = ALERT_PRESETS.find((p) => p.id === activePreset);
  const lastUpdatedMs = statuses.reduce((max, s) => Math.max(max, s.updatedAtMs ?? 0), 0);

  const handleEnableOsNotifications = async () => {
    if (permState === 'granted') {
      onUpdateRules({ browserNotifications: !rules.browserNotifications });
      return;
    }
    try {
      const next = await requestBrowserNotificationPermission();
      if (!mountedRef.current) return;
      setPermState(next);
      if (next === 'granted') {
        onUpdateRules({ enabled: true, browserNotifications: true });
      }
    } catch {
      if (mountedRef.current) setPermState(getNotificationSupportState());
    }
  };

  const handleToggleBackgroundPush = async () => {
    setPushError(null);
    if (rules.backgroundPush) {
      setPushBusy(true);
      try {
        await unsubscribeBackgroundPush();
        if (!mountedRef.current) return;
        onUpdateRules({ backgroundPush: false });
      } catch {
        if (mountedRef.current) {
          setPushError('Could not disable background push cleanly.');
        }
      } finally {
        if (mountedRef.current) setPushBusy(false);
      }
      return;
    }

    setPushBusy(true);
    try {
      const nextRules: AlertWatchdogRules = {
        ...rules,
        enabled: true,
        browserNotifications: true,
        backgroundPush: true,
      };
      const res = await subscribeBackgroundPush(watchedPlaces, nextRules, units);
      if (!mountedRef.current) return;
      setPermState(getNotificationSupportState());
      if (res.ok) {
        onUpdateRules({ enabled: true, browserNotifications: true, backgroundPush: true });
      } else {
        setPushError(res.error ?? 'Could not enable background push.');
      }
    } catch {
      if (mountedRef.current) {
        setPushError('Could not enable background push.');
      }
    } finally {
      if (mountedRef.current) setPushBusy(false);
    }
  };

  const handleTestNotification = async () => {
    const primary = statuses[0];
    let ok = false;
    try {
      ok = await sendTestWatchdogNotification(
        primary?.name ?? 'Your Location',
        primary?.lat ?? 40.713,
        primary?.lon ?? -74.006,
      );
    } catch {
      ok = false;
    }
    if (!mountedRef.current) return;
    setTestSent(ok ? 'sent' : 'failed');
    if (testTimerRef.current !== null) window.clearTimeout(testTimerRef.current);
    testTimerRef.current = window.setTimeout(() => {
      testTimerRef.current = null;
      if (mountedRef.current) setTestSent('idle');
    }, 3000);
  };

  const handleRealPushTest = async () => {
    const primary = statuses[0] ?? watchedPlaces[0];
    setPushError(null);
    setPushTestState('sending');
    try {
      const res = await sendRealBackgroundPushTest(
        primary?.name ?? 'Baric',
        primary?.lat ?? 40.713,
        primary?.lon ?? -74.006,
      );
      if (!mountedRef.current) return;
      if (res.ok) {
        setPushTestState('sent');
      } else {
        setPushTestState('failed');
        setPushError(res.error ?? 'Push test failed.');
      }
    } catch {
      if (!mountedRef.current) return;
      setPushTestState('failed');
      setPushError('Push test failed.');
    }
    if (pushTestTimerRef.current !== null) window.clearTimeout(pushTestTimerRef.current);
    pushTestTimerRef.current = window.setTimeout(() => {
      pushTestTimerRef.current = null;
      if (mountedRef.current) setPushTestState('idle');
    }, 3500);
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

  const warningTierOptions: Array<{ val: WarningTier; label: string }> = [
    { val: 'all', label: 'All Official' },
    { val: 'warnings', label: 'Warnings+' },
    { val: 'extreme', label: 'Extreme Only' },
  ];

  const precipIntensityOptions: Array<{ val: PrecipMinIntensity; label: string }> = [
    { val: 'any', label: 'Any Rain / Snow' },
    { val: 'heavy', label: 'Heavy Only' },
  ];

  const isPointerOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>) => {
    const el = dialogRef.current;
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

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
              <p className="alert-center-sub">
                {checking
                  ? 'Checking live radar & alerts…'
                  : lastUpdatedMs > 0
                    ? `Checked ${fmtRelativeTime(lastUpdatedMs)} · rain, lightning & warnings`
                    : 'Hyperlocal rain onset, lightning & severe warnings'}
              </p>
            </div>
          </div>
          <div className="alert-center-header-actions">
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
              type="button"
              className="icon-mini-btn"
              onClick={onClose}
              autoFocus
              aria-label="Close My Weather Alerts"
              title="Close (Esc)"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="alert-center-body">
          {/* Notification Delivery Card (On-Device + Closed-App Encrypted Push) */}
          <section className="alert-card alert-notify-card" aria-label="Notification delivery settings">
            <div className="alert-card-row">
              <div className="alert-card-info">
                <span className="alert-card-heading">
                  {permState === 'granted' && rules.browserNotifications
                    ? 'On-Device Alerts Active'
                    : permState === 'denied'
                      ? 'Notifications Blocked in Browser'
                      : 'On-Device Alerts (While Open)'}
                </span>
                <span className="alert-card-meta">
                  {permState === 'unsupported'
                    ? 'Live in-app alerts & history remain active while Baric is open (browser lacks Web Notifications).'
                    : permState === 'denied'
                      ? 'In-app alerts & history still work while open. To unlock OS & background push, allow Notifications in your browser address-bar site settings.'
                      : 'Instant rain onset, lightning & warning popups while Baric is open.'}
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
                  aria-label={
                    permState === 'granted' && rules.browserNotifications
                      ? 'On — On-Device Alerts'
                      : permState === 'granted'
                        ? 'Off — On-Device Alerts'
                        : 'Enable On-Device Alerts'
                  }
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

            <div className="alert-card-divider" />

            {/* Closed-App Encrypted Web Push via baric-api Cloudflare Worker */}
            <div className="alert-card-row">
              <div className="alert-card-info">
                <span className="alert-card-heading alert-heading-inline">
                  <Radio size={13} className="accent" aria-hidden="true" />
                  Background Push (Closed App)
                </span>
                <span className="alert-card-meta">
                  {pushCap.isIosNeedsHomescreen
                    ? 'On iPhone/iPad, tap Share → Add to Home Screen first to unlock closed-app push.'
                    : !pushCap.supported
                      ? 'Push API unavailable in this browser.'
                      : rules.backgroundPush && permState === 'granted'
                        ? 'Encrypted Web Push active · checks NWS/ECCC warnings & rain onset every 5 min while closed.'
                        : 'Closed-app NWS/ECCC warnings & rain onset (zero account). Lightning, wind & freeze run while Baric is open.'}
                </span>
              </div>
              {pushCap.supported && permState !== 'denied' && (
                <button
                  type="button"
                  className={`chip-toggle ${
                    rules.backgroundPush && permState === 'granted' ? 'is-on' : ''
                  }`}
                  onClick={handleToggleBackgroundPush}
                  disabled={pushBusy}
                  aria-pressed={rules.backgroundPush && permState === 'granted'}
                  aria-label={
                    pushBusy
                      ? 'Saving Background Push setting'
                      : rules.backgroundPush && permState === 'granted'
                        ? 'On — Background Push'
                        : 'Enable Background Push'
                  }
                >
                  {pushBusy ? 'Saving…' : rules.backgroundPush && permState === 'granted' ? 'On' : 'Enable'}
                </button>
              )}
            </div>

            {pushError && permState !== 'denied' && (
              <p className="alert-push-error" role="alert">
                {pushError}
              </p>
            )}

            {permState === 'granted' && (rules.browserNotifications || rules.backgroundPush) && (
              <div className="alert-test-row">
                <div className="alert-test-btns">
                  {rules.browserNotifications && (
                    <button
                      type="button"
                      className="alert-test-btn"
                      onClick={handleTestNotification}
                    >
                      {testSent === 'sent' ? (
                        <>
                          <CheckCircle2 size={13} aria-hidden="true" /> Local Sent
                        </>
                      ) : (
                        <>
                          <Send size={13} aria-hidden="true" /> Local Test
                        </>
                      )}
                    </button>
                  )}
                  {rules.backgroundPush && (
                    <button
                      type="button"
                      className="alert-test-btn is-push"
                      onClick={handleRealPushTest}
                      disabled={pushTestState === 'sending'}
                    >
                      {pushTestState === 'sent' ? (
                        <>
                          <CheckCircle2 size={13} aria-hidden="true" /> Push Verified
                        </>
                      ) : pushTestState === 'sending' ? (
                        <>Sending…</>
                      ) : (
                        <>
                          <Radio size={13} aria-hidden="true" /> Test Push
                        </>
                      )}
                    </button>
                  )}
                </div>
                <span className="alert-test-note">Zero account · Anonymous</span>
              </div>
            )}
          </section>

          {/* One-Tap Quick Presets */}
          <section className="alert-section" aria-label="Quick notification profiles">
            <div className="alert-section-head">
              <span className="alert-section-title">
                <Sparkles size={11} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
                Quick Profile
              </span>
              {activePreset === 'custom' && (
                <span className="micro-badge">Custom</span>
              )}
            </div>
            <div
              className="alert-presets-row"
              role="radiogroup"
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

          {/* Watched Locations Live Dark Sky Status */}
          <section className="alert-section" aria-label="Watched locations">
            <div className="alert-section-head">
              <span className="alert-section-title">Watched Places ({statuses.length})</span>
              <div className="alert-section-actions">
                {onAddWatchedPlace && (
                  <button
                    type="button"
                    className={`alert-inline-btn ${addCityOpen ? 'is-accent' : ''}`}
                    onClick={() => setAddCityOpen((v) => !v)}
                    aria-expanded={addCityOpen}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>Add City</span>
                  </button>
                )}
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

            {addCityOpen && onAddWatchedPlace && (
              <div className="alert-add-city-box">
                <div className="alert-add-city-input-wrap">
                  <Search size={13} className="search-icon" aria-hidden="true" />
                  <input
                    id="baric-alert-add-city"
                    name="watch-city-search"
                    type="search"
                    className="search-input"
                    value={addCityQuery}
                    onChange={(e) => setAddCityQuery(e.target.value)}
                    placeholder="Type a city to watch…"
                    aria-label="Search city to watch in My Weather Alerts"
                    autoComplete="off"
                  />
                </div>
                {addCityResults.length > 0 && (
                  <ul className="alert-add-city-results" aria-label="Matching cities">
                    {addCityResults.map((item) => {
                      const label = item.subtitle ? `${item.title}, ${item.subtitle}` : item.title;
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="menu-row"
                            onClick={() => {
                              onAddWatchedPlace({ name: label, lat: item.lat, lon: item.lon });
                              setAddCityQuery('');
                              setAddCityResults([]);
                              setAddCityOpen(false);
                            }}
                          >
                            <MapPin size={13} className="row-icon" aria-hidden="true" />
                            <span className="row-text">
                              <span className="row-title">{item.title}</span>
                              <span className="row-sub">{item.subtitle}</span>
                            </span>
                            <span className="micro-badge">Watch</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            {statuses.length === 0 ? (
              <div className="alert-empty-box">
                <p>
                  No places watched yet. Click <strong>Use My Location</strong> or tap any city on
                  the map and hit <strong>Watch</strong> to track minute-by-minute rain, lightning
                  &amp; severe warnings here.
                </p>
              </div>
            ) : (
              <div className="watched-places-list">
                {statuses.map((st) => {
                  const eta = st.precipEta;
                  const bars = eta?.bars ?? [];
                  const isMuted = rules.mutedPlaceIds.includes(st.id);
                  return (
                    <div
                      key={st.id}
                      className={`watched-place-card ${
                        !isMuted && st.activeAlerts.length > 0 ? 'has-alerts' : ''
                      } ${isMuted ? 'is-muted' : ''}`}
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
                          {isMuted && <span className="watched-muted-pill">Muted</span>}
                        </button>
                        <div className="watched-place-actions">
                          <button
                            type="button"
                            className={`icon-mini-btn ${isMuted ? 'is-muted-btn' : ''}`}
                            onClick={() => onToggleMutePlace(st.id)}
                            aria-pressed={isMuted}
                            aria-label={isMuted ? `Unmute alerts for ${st.name}` : `Mute alerts for ${st.name}`}
                            title={isMuted ? `Unmute alerts for ${st.name}` : `Mute alerts for ${st.name}`}
                          >
                            {isMuted ? (
                              <BellOff size={13} aria-hidden="true" />
                            ) : (
                              <Bell size={13} aria-hidden="true" />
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
              <span className="alert-section-title">Fine-Tune Triggers</span>
              <button
                type="button"
                className={`chip-toggle ${rules.enabled && statuses.length > 0 ? 'is-on' : ''}`}
                onClick={() => onUpdateRules({ enabled: !rules.enabled })}
                aria-pressed={rules.enabled}
                aria-label={rules.enabled ? 'Active — All alert triggers' : 'Paused — All alert triggers'}
              >
                {rules.enabled ? 'Active' : 'Paused'}
              </button>
            </div>

            <div className={`alert-rules-box ${!rules.enabled ? 'is-paused' : ''}`}>
              {/* Rain & Snow Onset + Intensity */}
              <div className="alert-rule-stack">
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
                    aria-label={`${rules.rainOnset ? 'On' : 'Off'} — Rain and Snow Onset alerts`}
                  >
                    {rules.rainOnset ? 'On' : 'Off'}
                  </button>
                </div>
                {rules.rainOnset && (
                  <div
                    className="segmented-2"
                    role="radiogroup"
                    aria-label="Minimum precipitation intensity"
                    onKeyDown={handleRadioGroupKeyDown}
                  >
                    {precipIntensityOptions.map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        role="radio"
                        aria-checked={rules.precipMinIntensity === opt.val}
                        className={`seg-btn ${
                          rules.precipMinIntensity === opt.val ? 'is-active' : ''
                        }`}
                        onClick={() => onUpdateRules({ precipMinIntensity: opt.val })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Official Severe Warnings + Tier Filter */}
              <div className="alert-rule-stack">
                <div className="alert-rule-row">
                  <span className="alert-rule-label">
                    <AlertTriangle size={14} aria-hidden="true" />
                    Official Weather Alerts
                  </span>
                  <button
                    type="button"
                    className={`chip-toggle ${rules.severeWarnings ? 'is-on' : ''}`}
                    onClick={() => onUpdateRules({ severeWarnings: !rules.severeWarnings })}
                    aria-pressed={rules.severeWarnings}
                    aria-label={`${rules.severeWarnings ? 'On' : 'Off'} — Official Weather Alerts`}
                  >
                    {rules.severeWarnings ? 'On' : 'Off'}
                  </button>
                </div>
                {rules.severeWarnings && (
                  <div
                    className="segmented-3"
                    role="radiogroup"
                    aria-label="Official alert severity filter"
                    onKeyDown={handleRadioGroupKeyDown}
                  >
                    {warningTierOptions.map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        role="radio"
                        aria-checked={rules.warningTier === opt.val}
                        className={`seg-btn ${rules.warningTier === opt.val ? 'is-active' : ''}`}
                        onClick={() => onUpdateRules({ warningTier: opt.val })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Live GOES GLM Lightning Proximity */}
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
                    aria-label={`${rules.lightningProximity ? 'On' : 'Off'} — Lightning Proximity alerts`}
                  >
                    {rules.lightningProximity ? 'On' : 'Off'}
                  </button>
                </div>
                {rules.lightningProximity && (
                  <div
                    className="segmented-3"
                    role="radiogroup"
                    aria-label="Lightning alert radius"
                    onKeyDown={handleRadioGroupKeyDown}
                  >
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

              {/* High Wind Gust Threshold */}
              <div className="alert-rule-stack">
                <span className="alert-rule-label">
                  <Wind size={14} aria-hidden="true" />
                  High Wind Gust Threshold
                </span>
                <div
                  className="segmented-4"
                  role="radiogroup"
                  aria-label="High wind gust alert threshold"
                  onKeyDown={handleRadioGroupKeyDown}
                >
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

              {/* Freeze / Black Ice */}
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
                  aria-label={`${rules.freezeAlert ? 'On' : 'Off'} — Freeze and Black Ice alerts`}
                >
                  {rules.freezeAlert ? 'On' : 'Off'}
                </button>
              </div>

              {/* Custom Quiet Hours Schedule + Extreme Bypass */}
              <div className="alert-rule-stack">
                <div className="alert-rule-row">
                  <span className="alert-rule-label">
                    <Moon size={14} aria-hidden="true" />
                    Quiet Hours
                  </span>
                  <button
                    type="button"
                    className={`chip-toggle ${rules.quietHoursEnabled ? 'is-on' : ''}`}
                    onClick={() =>
                      onUpdateRules({ quietHoursEnabled: !rules.quietHoursEnabled })
                    }
                    aria-pressed={rules.quietHoursEnabled}
                    aria-label={
                      rules.quietHoursEnabled
                        ? `${formatHourLabel(rules.quietStartHour)}–${formatHourLabel(rules.quietEndHour)} — Quiet Hours enabled`
                        : 'Off — Quiet Hours'
                    }
                  >
                    {rules.quietHoursEnabled
                      ? `${formatHourLabel(rules.quietStartHour)}–${formatHourLabel(rules.quietEndHour)}`
                      : 'Off'}
                  </button>
                </div>

                {rules.quietHoursEnabled && (
                  <div className="alert-sub-rule">
                    <div className="quiet-hours-controls">
                      <label className="quiet-hour-field" htmlFor="baric-quiet-start">
                        <span>From</span>
                        <select
                          id="baric-quiet-start"
                          name="quiet-start-hour"
                          className="quiet-hour-select"
                          value={rules.quietStartHour}
                          onChange={(e) =>
                            onUpdateRules({ quietStartHour: Number(e.target.value) })
                          }
                          aria-label="Quiet hours start time"
                        >
                          {HOURS_24.map((h) => (
                            <option key={h} value={h}>
                              {formatHourLabel(h)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <span className="quiet-hour-dash" aria-hidden="true">
                        to
                      </span>
                      <label className="quiet-hour-field" htmlFor="baric-quiet-end">
                        <span className="sr-only">Until</span>
                        <select
                          id="baric-quiet-end"
                          name="quiet-end-hour"
                          className="quiet-hour-select"
                          value={rules.quietEndHour}
                          onChange={(e) =>
                            onUpdateRules({ quietEndHour: Number(e.target.value) })
                          }
                          aria-label="Quiet hours end time"
                        >
                          {HOURS_24.map((h) => (
                            <option key={h} value={h}>
                              {formatHourLabel(h)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="alert-rule-row quiet-bypass-row">
                      <span className="alert-sub-label">
                        <ShieldAlert size={12} aria-hidden="true" />
                        Tornadoes &amp; Extreme bypass quiet hours
                      </span>
                      <button
                        type="button"
                        className={`chip-toggle ${rules.quietBypassExtreme ? 'is-on' : ''}`}
                        onClick={() =>
                          onUpdateRules({ quietBypassExtreme: !rules.quietBypassExtreme })
                        }
                        aria-pressed={rules.quietBypassExtreme}
                        aria-label={
                          rules.quietBypassExtreme
                            ? 'Bypass — Extreme alerts bypass quiet hours'
                            : 'Silence All — Silence extreme alerts during quiet hours'
                        }
                      >
                        {rules.quietBypassExtreme ? 'Bypass' : 'Silence All'}
                      </button>
                    </div>
                  </div>
                )}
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
    </dialog>
  );
}
