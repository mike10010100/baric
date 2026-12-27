import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Link2,
  Loader2,
  Map as MapIcon,
  Radar,
  Settings2,
  SlidersHorizontal,
  Thermometer,
  Waves,
  Wind,
} from 'lucide-react';
import { BASEMAP_SPECS } from '../../map/basemap';
import { SATELLITE_LAYERS } from '../../providers/overlayMeta';
import { WIND_ALTITUDES } from '../../providers/wind';
import type { BasemapStyle, SatelliteMode, WindAltitude } from '../../types/radar';

interface ActionsRailProps {
  satelliteMode: SatelliteMode;
  onToggleClouds: () => void;
  onCycleSatelliteMode: () => void;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  onToggleWind: () => void;
  onCycleWindAltitude: () => void;
  isobarsEnabled: boolean;
  onToggleIsobars: () => void;
  tempEnabled: boolean;
  onToggleTemp: () => void;
  wavesEnabled: boolean;
  onToggleWaves: () => void;
  alertsCount: number;
  alertsEnabled: boolean;
  onToggleAlerts: () => void;
  view3D: boolean;
  onToggle3D: () => void;
  basemap: BasemapStyle;
  basemapLoading: boolean;
  onCycleBasemap: () => void;
  proMode: boolean;
  onTogglePro: () => void;
  onShareView: () => Promise<boolean>;
  personalAlertsCount: number;
  alertCenterOpen: boolean;
  onToggleAlertCenter: () => void;
}

function scrollRailBy(el: HTMLDivElement | null, dir: -1 | 1): void {
  if (!el) return;
  const step = Math.max(150, Math.round(el.clientWidth * 0.8));
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  el.scrollTo({
    left: dir < 0 ? Math.max(0, el.scrollLeft - step) : el.scrollLeft + step,
    behavior: reduced ? 'auto' : 'smooth',
  });
}

function ShareActionButton(props: {
  shareState: 'idle' | 'copied' | 'failed';
  onClick: () => void;
}) {
  const { shareState, onClick } = props;
  const label = shareState === 'copied' ? 'Copied' : shareState === 'failed' ? 'Retry' : 'Share';
  return (
    <button
      type="button"
      className="icon-btn share-btn action-item-share"
      data-copied={shareState === 'copied' ? '' : undefined}
      data-failed={shareState === 'failed' ? '' : undefined}
      aria-label="Copy shareable link to this radar view"
      title="Copy shareable link to this view"
      onClick={onClick}
    >
      {shareState === 'copied' ? (
        <Check size={15} aria-hidden="true" />
      ) : shareState === 'failed' ? (
        <AlertTriangle size={15} aria-hidden="true" />
      ) : (
        <Link2 size={15} aria-hidden="true" />
      )}
      <span className="show-mobile-lbl">{label}</span>
    </button>
  );
}

function IsobarButtonIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <g transform="rotate(-24 12 12)">
        <ellipse
          cx="12"
          cy="12"
          rx="9.5"
          ry="7.6"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeOpacity="0.58"
        />
        <ellipse cx="13" cy="11.6" rx="5.4" ry="4.2" stroke="currentColor" strokeWidth="1.8" />
        <circle cx="13.8" cy="11.4" r="1.5" fill="currentColor" />
      </g>
    </svg>
  );
}

function PinnedUtilityActions(props: {
  personalAlertsCount: number;
  alertCenterOpen: boolean;
  onToggleAlertCenter: () => void;
}) {
  const { personalAlertsCount, alertCenterOpen, onToggleAlertCenter } = props;
  const myAlertsAriaLabel =
    personalAlertsCount > 0
      ? `Open My Weather Alerts, ${personalAlertsCount} active`
      : 'Open My Weather Alerts and rules';

  return (
    <div className="actions-pinned">
      <button
        type="button"
        className={`icon-btn my-alerts-btn ${alertCenterOpen ? 'is-open' : ''} ${
          personalAlertsCount > 0 ? 'has-active' : ''
        }`}
        onClick={onToggleAlertCenter}
        aria-pressed={alertCenterOpen}
        aria-label={myAlertsAriaLabel}
        title="My Weather Alerts — Dark Sky rain onset, lightning & warning rules (A)"
      >
        {personalAlertsCount > 0 ? (
          <BellRing size={15} aria-hidden="true" />
        ) : (
          <Bell size={15} aria-hidden="true" />
        )}
        {personalAlertsCount > 0 && <span className="my-alerts-dot">{personalAlertsCount}</span>}
      </button>

      <button
        type="button"
        className="icon-btn settings-btn action-item-settings"
        popoverTarget="baric-settings-popover"
        aria-label="Appearance and radar settings"
        title="Appearance, units & data sources"
      >
        <Settings2 size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

function SatelliteAndWindButtons(props: {
  satelliteMode: SatelliteMode;
  onToggleClouds: () => void;
  onCycleSatelliteMode: () => void;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  onToggleWind: () => void;
  onCycleWindAltitude: () => void;
}) {
  const {
    satelliteMode,
    onToggleClouds,
    onCycleSatelliteMode,
    windEnabled,
    windAltitude,
    onToggleWind,
    onCycleWindAltitude,
  } = props;
  const satActive = satelliteMode !== 'off';
  const cloudsTitle = satActive
    ? `Cloud/Satellite active: ${SATELLITE_LAYERS[satelliteMode].label} — click to hide (C)`
    : 'Toggle live Global Cloud Coverage & GOES Satellite overlay (C)';

  return (
    <>
      <div className={`sat-btn-group action-item-clouds ${satActive ? 'is-on' : ''}`}>
        <button
          type="button"
          className={`action-btn sat-btn ${satActive ? 'is-on' : ''}`}
          onClick={onToggleClouds}
          aria-pressed={satActive}
          aria-label="Clouds and satellite overlay"
          title={cloudsTitle}
        >
          <Cloud size={15} aria-hidden="true" />
          <span className="action-label">Clouds</span>
        </button>
        {satActive && (
          <button
            type="button"
            className="sat-mode-chip"
            onClick={onCycleSatelliteMode}
            title={`${SATELLITE_LAYERS[satelliteMode].label}: ${SATELLITE_LAYERS[satelliteMode].description} — click to cycle bands`}
            aria-label={`Cycle satellite band, current ${SATELLITE_LAYERS[satelliteMode].label}`}
          >
            <span>{SATELLITE_LAYERS[satelliteMode].chipLabel}</span>
            <span className="chip-cycle-cue" aria-hidden="true">
              ▾
            </span>
          </button>
        )}
      </div>

      <div className={`wind-btn-group action-item-wind ${windEnabled ? 'is-on' : ''}`}>
        <button
          type="button"
          className={`action-btn wind-btn ${windEnabled ? 'is-on' : ''}`}
          onClick={onToggleWind}
          aria-pressed={windEnabled}
          aria-label="Wind streamlines overlay"
          title="Toggle 60 FPS animated GPU wind streamlines (W)"
        >
          <Wind size={15} aria-hidden="true" />
          <span className="action-label">Wind</span>
        </button>
        {windEnabled && (
          <button
            type="button"
            className="wind-alt-chip"
            onClick={onCycleWindAltitude}
            title={`Wind altitude: ${WIND_ALTITUDES[windAltitude].label} (${WIND_ALTITUDES[windAltitude].approxHeight}) — click to cycle`}
            aria-label={`Cycle wind altitude, current ${WIND_ALTITUDES[windAltitude].label}`}
          >
            <span>{WIND_ALTITUDES[windAltitude].shortLabel}</span>
            <span className="chip-cycle-cue" aria-hidden="true">
              ▾
            </span>
          </button>
        )}
      </div>
    </>
  );
}

function RailLayerButtons(props: {
  satelliteMode: SatelliteMode;
  onToggleClouds: () => void;
  onCycleSatelliteMode: () => void;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  onToggleWind: () => void;
  onCycleWindAltitude: () => void;
  isobarsEnabled: boolean;
  onToggleIsobars: () => void;
  tempEnabled: boolean;
  onToggleTemp: () => void;
  wavesEnabled: boolean;
  onToggleWaves: () => void;
  alertsCount: number;
  alertsEnabled: boolean;
  onToggleAlerts: () => void;
  view3D: boolean;
  onToggle3D: () => void;
  basemap: BasemapStyle;
  basemapLoading: boolean;
  onCycleBasemap: () => void;
  proMode: boolean;
  onTogglePro: () => void;
  shareState: 'idle' | 'copied' | 'failed';
  onCopyLink: () => void;
}) {
  const {
    satelliteMode,
    onToggleClouds,
    onCycleSatelliteMode,
    windEnabled,
    windAltitude,
    onToggleWind,
    onCycleWindAltitude,
    isobarsEnabled,
    onToggleIsobars,
    tempEnabled,
    onToggleTemp,
    wavesEnabled,
    onToggleWaves,
    alertsCount,
    alertsEnabled,
    onToggleAlerts,
    view3D,
    onToggle3D,
    basemap,
    basemapLoading,
    onCycleBasemap,
    proMode,
    onTogglePro,
    shareState,
    onCopyLink,
  } = props;

  return (
    <>
      <SatelliteAndWindButtons
        satelliteMode={satelliteMode}
        onToggleClouds={onToggleClouds}
        onCycleSatelliteMode={onCycleSatelliteMode}
        windEnabled={windEnabled}
        windAltitude={windAltitude}
        onToggleWind={onToggleWind}
        onCycleWindAltitude={onCycleWindAltitude}
      />

      <button
        type="button"
        className={`action-btn temp-btn action-item-temp ${tempEnabled ? 'is-on' : ''}`}
        onClick={onToggleTemp}
        aria-pressed={tempEnabled}
        aria-label="Surface temperature overlay"
        title="Toggle live 2 m Surface Temperature Gradient & local microclimate labels (E)"
      >
        <Thermometer size={15} aria-hidden="true" />
        <span className="action-label">Temp</span>
      </button>

      <button
        type="button"
        className={`action-btn isobars-btn action-item-isobars ${isobarsEnabled ? 'is-on' : ''}`}
        onClick={onToggleIsobars}
        aria-pressed={isobarsEnabled}
        aria-label="Pressure isobars overlay"
        title="Toggle live Baric Isobars & High/Low pressure centers (I)"
      >
        <IsobarButtonIcon />
        <span className="action-label">Isobars</span>
      </button>

      <button
        type="button"
        className={`action-btn waves-btn action-item-waves ${wavesEnabled ? 'is-on' : ''}`}
        onClick={onToggleWaves}
        aria-pressed={wavesEnabled}
        aria-label="Marine wave height overlay"
        title="Toggle live Marine Wave Height & Swell overlay — Global Oceans & Great Lakes (O)"
      >
        <Waves size={15} aria-hidden="true" />
        <span className="action-label">Waves</span>
      </button>

      <button
        type="button"
        className={`action-btn alerts-btn action-item-alerts ${alertsEnabled ? 'is-on' : ''}`}
        onClick={onToggleAlerts}
        aria-label={
          alertsCount > 0
            ? `Weather alerts overlay, ${alertsCount} active`
            : 'Weather alerts overlay'
        }
        title="Toggle live Weather Alerts (US NWS · Canada ECCC · MET Norway · SMHI)"
        aria-pressed={alertsEnabled}
      >
        <AlertTriangle size={15} aria-hidden="true" />
        <span className="action-label">Alerts</span>
        {alertsCount > 0 && <span className="count-chip">{alertsCount}</span>}
      </button>

      <button
        type="button"
        className={`action-btn view3d-btn action-item-3d ${view3D ? 'is-on' : ''}`}
        onClick={onToggle3D}
        aria-pressed={view3D}
        title="Toggle 3D Terrain, Camera Pitch & 3D Buildings (3)"
      >
        <Box size={15} aria-hidden="true" />
        <span>3D</span>
      </button>

      <button
        type="button"
        className={`action-btn basemap-btn action-item-basemap ${
          basemap !== 'vector' ? 'is-on' : ''
        }`}
        onClick={onCycleBasemap}
        aria-pressed={basemap !== 'vector'}
        aria-busy={basemapLoading || undefined}
        aria-label={`Cycle map basemap, current ${BASEMAP_SPECS[basemap].label}`}
        title={`Map Basemap: ${BASEMAP_SPECS[basemap].label} — click to cycle Vector · Satellite · Night · Live Earth (B)`}
      >
        {basemapLoading ? (
          <Loader2 size={15} className="spin" aria-hidden="true" />
        ) : (
          <MapIcon size={15} aria-hidden="true" />
        )}
        <span className="action-label">
          {basemap === 'vector' ? 'Map' : BASEMAP_SPECS[basemap].shortLabel}
        </span>
      </button>

      <button
        type="button"
        className={`pro-toggle-btn action-item-pro ${proMode ? 'is-pro' : ''}`}
        onClick={onTogglePro}
        aria-pressed={proMode}
        title="Toggle Nerd Mode — free raw NEXRAD Level II, FAA TDWR, Velocity, CC, 3D Volumes & RGB Satellite (N / P)"
      >
        {proMode ? (
          <SlidersHorizontal size={15} aria-hidden="true" />
        ) : (
          <Radar size={15} aria-hidden="true" />
        )}
        <span>Nerd</span>
      </button>

      <ShareActionButton shareState={shareState} onClick={onCopyLink} />
    </>
  );
}

export function ActionsRail(props: ActionsRailProps) {
  const {
    satelliteMode,
    onToggleClouds,
    onCycleSatelliteMode,
    windEnabled,
    windAltitude,
    onToggleWind,
    onCycleWindAltitude,
    isobarsEnabled,
    onToggleIsobars,
    tempEnabled,
    onToggleTemp,
    wavesEnabled,
    onToggleWaves,
    alertsCount,
    alertsEnabled,
    onToggleAlerts,
    view3D,
    onToggle3D,
    basemap,
    basemapLoading,
    onCycleBasemap,
    proMode,
    onTogglePro,
    onShareView,
    personalAlertsCount,
    alertCenterOpen,
    onToggleAlertCenter,
  } = props;

  const actionsRailRef = useRef<HTMLDivElement | null>(null);
  const shareTimerRef = useRef<number | null>(null);
  const lastShareMsgRef = useRef('');

  const [railOverflow, setRailOverflow] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const [shareState, setShareState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [shareMessage, setShareMessage] = useState('');

  useEffect(() => {
    return () => {
      if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
    };
  }, []);

  // Track horizontal overflow on the mobile swipeable action rail for adaptive edge fade hints
  useEffect(() => {
    const el = actionsRailRef.current;
    if (!el) return undefined;
    const update = () => {
      const left = el.scrollLeft > 4;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      setRailOverflow((prev) =>
        prev.left === left && prev.right === right ? prev : { left, right },
      );
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true });
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);

  const handleCopyLinkClick = async () => {
    let ok = false;
    try {
      ok = await onShareView();
    } catch {
      ok = false;
    }
    if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
    let msg = ok ? 'Link copied' : 'Copy failed';
    if (msg === lastShareMsgRef.current) msg += '\u00A0';
    lastShareMsgRef.current = msg;
    setShareState(ok ? 'copied' : 'failed');
    setShareMessage(msg);
    shareTimerRef.current = window.setTimeout(() => {
      setShareState('idle');
      setShareMessage('');
      shareTimerRef.current = null;
    }, 2000);
  };

  return (
    <>
      <div
        className="glass-pill actions-cluster"
        role="region"
        aria-label="Map layers and controls"
      >
        <div className="actions-rail-wrap">
          {railOverflow.left && (
            <button
              type="button"
              className="rail-scroll-cue is-left"
              onClick={() => scrollRailBy(actionsRailRef.current, -1)}
              aria-label="Scroll layer buttons left"
              title="Scroll left"
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
          )}
          <div
            ref={actionsRailRef}
            className={`actions-rail ${railOverflow.left ? 'has-more-left' : ''} ${
              railOverflow.right ? 'has-more-right' : ''
            }`}
          >
            <RailLayerButtons
              satelliteMode={satelliteMode}
              onToggleClouds={onToggleClouds}
              onCycleSatelliteMode={onCycleSatelliteMode}
              windEnabled={windEnabled}
              windAltitude={windAltitude}
              onToggleWind={onToggleWind}
              onCycleWindAltitude={onCycleWindAltitude}
              isobarsEnabled={isobarsEnabled}
              onToggleIsobars={onToggleIsobars}
              tempEnabled={tempEnabled}
              onToggleTemp={onToggleTemp}
              wavesEnabled={wavesEnabled}
              onToggleWaves={onToggleWaves}
              alertsCount={alertsCount}
              alertsEnabled={alertsEnabled}
              onToggleAlerts={onToggleAlerts}
              view3D={view3D}
              onToggle3D={onToggle3D}
              basemap={basemap}
              basemapLoading={basemapLoading}
              onCycleBasemap={onCycleBasemap}
              proMode={proMode}
              onTogglePro={onTogglePro}
              shareState={shareState}
              onCopyLink={() => {
                void handleCopyLinkClick();
              }}
            />
          </div>
          {railOverflow.right && (
            <button
              type="button"
              className="rail-scroll-cue is-right"
              onClick={() => scrollRailBy(actionsRailRef.current, 1)}
              aria-label="More map layers — scroll right"
              title="More layers"
            >
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          )}
        </div>

        <PinnedUtilityActions
          personalAlertsCount={personalAlertsCount}
          alertCenterOpen={alertCenterOpen}
          onToggleAlertCenter={onToggleAlertCenter}
        />
      </div>

      <span
        className={`copy-tip ${shareState !== 'idle' ? 'is-visible' : ''} ${
          shareState === 'failed' ? 'is-failed' : ''
        }`}
        role="status"
      >
        {shareMessage}
      </span>
    </>
  );
}
