import { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, BellRing, CheckCircle2, Radio, Send, ShieldAlert } from 'lucide-react';
import {
  getBackgroundPushCapability,
  getNotificationSupportState,
  requestBrowserNotificationPermission,
  sendRealBackgroundPushTest,
  sendTestWatchdogNotification,
  subscribeBackgroundPush,
  unsubscribeBackgroundPush,
  type BackgroundPushCapability,
  type NotificationSupportState,
  type WatchedPlaceInput,
  type WatchedPlaceStatus,
} from '../../providers/alertWatchdog';
import type { AlertWatchdogRules, UnitPreferences } from '../../types/radar';

interface DeliverySettingsCardProps {
  rules: AlertWatchdogRules;
  onUpdateRules: (patch: Partial<AlertWatchdogRules>) => void;
  watchedPlaces: WatchedPlaceInput[];
  statuses: WatchedPlaceStatus[];
  units: UnitPreferences;
}

function getOsHeadingText(
  permState: NotificationSupportState,
  browserNotifications: boolean,
): string {
  if (permState === 'granted' && browserNotifications) return 'On-Device Alerts Active';
  if (permState === 'denied') return 'Notifications Blocked in Browser';
  return 'On-Device Alerts (While Open)';
}

function getOsMetaText(permState: NotificationSupportState): string {
  if (permState === 'unsupported') {
    return 'Live in-app alerts & history remain active while Baric is open (browser lacks Web Notifications).';
  }
  if (permState === 'denied') {
    return 'In-app alerts & history still work while open. To unlock OS & background push, allow Notifications in your browser address-bar site settings.';
  }
  return 'Instant rain onset, lightning & warning popups while Baric is open.';
}

function getPushMetaText(
  pushCap: BackgroundPushCapability,
  backgroundPush: boolean,
  permState: NotificationSupportState,
): string {
  if (pushCap.isIosNeedsHomescreen) {
    return 'On iPhone/iPad, tap Share → Add to Home Screen first to unlock closed-app push.';
  }
  if (!pushCap.supported) return 'Push API unavailable in this browser.';
  if (backgroundPush && permState === 'granted') {
    return 'Encrypted Web Push active · checks US NWS (polygon + county/zone), Canada ECCC, rain, wind & freeze every 5 min while closed.';
  }
  return 'Closed-app US NWS, Canada ECCC, rain, wind & freeze push (zero account). Lightning proximity runs while Baric is open.';
}

function getPushButtonAriaLabel(
  pushBusy: boolean,
  backgroundPush: boolean,
  permState: NotificationSupportState,
): string {
  if (pushBusy) return 'Saving Background Push setting';
  if (backgroundPush && permState === 'granted') return 'On — Background Push';
  return 'Enable Background Push';
}

function OsToggleContent(props: {
  permState: NotificationSupportState;
  browserNotifications: boolean;
}) {
  const { permState, browserNotifications } = props;
  if (permState === 'granted' && browserNotifications) {
    return (
      <>
        <BellRing size={13} aria-hidden="true" /> On
      </>
    );
  }
  if (permState === 'granted') {
    return (
      <>
        <BellOff size={13} aria-hidden="true" /> Off
      </>
    );
  }
  return (
    <>
      <Bell size={13} aria-hidden="true" /> Enable
    </>
  );
}

function getOsButtonAriaLabel(osOn: boolean, permState: NotificationSupportState): string {
  if (osOn) return 'On — On-Device Alerts';
  return permState === 'granted' ? 'Off — On-Device Alerts' : 'Enable On-Device Alerts';
}

function DeliveryTestRow(props: {
  browserNotifications: boolean;
  backgroundPush: boolean;
  testSent: 'idle' | 'sent' | 'failed';
  pushTestState: 'idle' | 'sending' | 'sent' | 'failed';
  onLocalTest: () => void;
  onPushTest: () => void;
}) {
  const { browserNotifications, backgroundPush, testSent, pushTestState, onLocalTest, onPushTest } =
    props;

  return (
    <div className="alert-test-row">
      <div className="alert-test-btns">
        {browserNotifications && (
          <button type="button" className="alert-test-btn" onClick={onLocalTest}>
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
        {backgroundPush && (
          <button
            type="button"
            className="alert-test-btn is-push"
            onClick={onPushTest}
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
  );
}

export function DeliverySettingsCard(props: DeliverySettingsCardProps) {
  const { rules, onUpdateRules, watchedPlaces, statuses, units } = props;

  const [permState, setPermState] = useState<NotificationSupportState>(() =>
    getNotificationSupportState(),
  );
  const [testSent, setTestSent] = useState<'idle' | 'sent' | 'failed'>('idle');
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const [pushTestState, setPushTestState] = useState<'idle' | 'sending' | 'sent' | 'failed'>(
    'idle',
  );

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

  const handleDisablePush = async () => {
    setPushBusy(true);
    try {
      await unsubscribeBackgroundPush();
      if (mountedRef.current) onUpdateRules({ backgroundPush: false });
    } catch {
      if (mountedRef.current) setPushError('Could not disable background push cleanly.');
    } finally {
      if (mountedRef.current) setPushBusy(false);
    }
  };

  const handleEnablePush = async () => {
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
      if (mountedRef.current) setPushError('Could not enable background push.');
    } finally {
      if (mountedRef.current) setPushBusy(false);
    }
  };

  const handleToggleBackgroundPush = () => {
    setPushError(null);
    if (rules.backgroundPush) {
      void handleDisablePush();
    } else {
      void handleEnablePush();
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

  const osOn = permState === 'granted' && rules.browserNotifications;
  const pushOn = rules.backgroundPush && permState === 'granted';
  const showTestRow =
    permState === 'granted' && (rules.browserNotifications || rules.backgroundPush);

  return (
    <section className="alert-card alert-notify-card" aria-label="Notification delivery settings">
      <div className="alert-card-row">
        <div className="alert-card-info">
          <span className="alert-card-heading">
            {getOsHeadingText(permState, rules.browserNotifications)}
          </span>
          <span className="alert-card-meta">{getOsMetaText(permState)}</span>
        </div>
        {permState !== 'unsupported' && permState !== 'denied' && (
          <button
            type="button"
            className={`chip-toggle ${osOn ? 'is-on' : ''}`}
            onClick={() => {
              void handleEnableOsNotifications();
            }}
            aria-pressed={osOn}
            aria-label={getOsButtonAriaLabel(osOn, permState)}
          >
            <OsToggleContent
              permState={permState}
              browserNotifications={rules.browserNotifications}
            />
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
            {getPushMetaText(pushCap, rules.backgroundPush, permState)}
          </span>
        </div>
        {pushCap.supported && permState !== 'denied' && (
          <button
            type="button"
            className={`chip-toggle ${pushOn ? 'is-on' : ''}`}
            onClick={handleToggleBackgroundPush}
            disabled={pushBusy}
            aria-pressed={pushOn}
            aria-label={getPushButtonAriaLabel(pushBusy, rules.backgroundPush, permState)}
          >
            {pushBusy ? 'Saving…' : pushOn ? 'On' : 'Enable'}
          </button>
        )}
      </div>

      {pushError && permState !== 'denied' && (
        <p className="alert-push-error" role="alert">
          {pushError}
        </p>
      )}

      {showTestRow && (
        <DeliveryTestRow
          browserNotifications={rules.browserNotifications}
          backgroundPush={rules.backgroundPush}
          testSent={testSent}
          pushTestState={pushTestState}
          onLocalTest={() => {
            void handleTestNotification();
          }}
          onPushTest={() => {
            void handleRealPushTest();
          }}
        />
      )}

      <p className="alert-safety-note" role="note">
        <ShieldAlert size={13} className="alert-safety-icon" aria-hidden="true" />
        <span>
          Supplemental alerts only: closed-app push checks every 5 min and depends on OS push
          delivery and quiet hours. Keep phone Wireless Emergency Alerts (WEA) or a NOAA Weather
          Radio on for life-threatening weather.
        </span>
      </p>
    </section>
  );
}
