import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Box,
  Check,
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
  X,
} from 'lucide-react';
import { BASEMAP_SPECS } from '../../map/basemap';
import { SATELLITE_LAYERS } from '../../providers/overlayMeta';
import { WIND_ALTITUDES } from '../../providers/wind';
import type { BasemapStyle, SatelliteMode, WindAltitude } from '../../types/radar';

export interface MobileLayersSheetProps {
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
  onHideSheet: () => void;
}

function IsobarGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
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

function DynamicLayerTiles(props: {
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

  return (
    <>
      <div className={`mobile-layer-tile-wrap ${satActive ? 'is-on is-clouds' : ''}`}>
        <button
          type="button"
          className={`mobile-layer-tile ${satActive ? 'is-on is-clouds' : ''}`}
          onClick={onToggleClouds}
          aria-pressed={satActive}
          aria-label="Clouds and satellite overlay"
        >
          <Cloud size={19} aria-hidden="true" />
          <span className="mobile-layer-label">Clouds</span>
        </button>
        {satActive && (
          <button
            type="button"
            className="mobile-layer-subchip"
            onClick={onCycleSatelliteMode}
            aria-label={`Cycle satellite band, current ${SATELLITE_LAYERS[satelliteMode].label}`}
          >
            {SATELLITE_LAYERS[satelliteMode].chipLabel} ▾
          </button>
        )}
      </div>

      <div className={`mobile-layer-tile-wrap ${windEnabled ? 'is-on is-wind' : ''}`}>
        <button
          type="button"
          className={`mobile-layer-tile ${windEnabled ? 'is-on is-wind' : ''}`}
          onClick={onToggleWind}
          aria-pressed={windEnabled}
          aria-label="Wind streamlines overlay"
        >
          <Wind size={19} aria-hidden="true" />
          <span className="mobile-layer-label">Wind</span>
        </button>
        {windEnabled && (
          <button
            type="button"
            className="mobile-layer-subchip"
            onClick={onCycleWindAltitude}
            aria-label={`Cycle wind altitude, current ${WIND_ALTITUDES[windAltitude].label}`}
          >
            {WIND_ALTITUDES[windAltitude].shortLabel} ▾
          </button>
        )}
      </div>
    </>
  );
}

function LayerGridTiles(props: MobileLayersSheetProps) {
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
    onHideSheet,
  } = props;

  const mapLabel = basemap === 'vector' ? 'Map' : BASEMAP_SPECS[basemap].shortLabel;

  const handleToggleNerd = () => {
    const turningOn = !proMode;
    onTogglePro();
    if (turningOn) onHideSheet();
  };

  return (
    <div className="mobile-layers-grid" role="group" aria-label="Map layer toggles">
      <DynamicLayerTiles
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
        className={`mobile-layer-tile ${tempEnabled ? 'is-on is-temp' : ''}`}
        onClick={onToggleTemp}
        aria-pressed={tempEnabled}
        aria-label="Surface temperature overlay"
      >
        <Thermometer size={19} aria-hidden="true" />
        <span className="mobile-layer-label">Temp</span>
      </button>

      <button
        type="button"
        className={`mobile-layer-tile ${isobarsEnabled ? 'is-on is-isobars' : ''}`}
        onClick={onToggleIsobars}
        aria-pressed={isobarsEnabled}
        aria-label="Pressure isobars overlay"
      >
        <IsobarGlyph />
        <span className="mobile-layer-label">Isobars</span>
      </button>

      <button
        type="button"
        className={`mobile-layer-tile ${wavesEnabled ? 'is-on is-waves' : ''}`}
        onClick={onToggleWaves}
        aria-pressed={wavesEnabled}
        aria-label="Marine wave height overlay"
      >
        <Waves size={19} aria-hidden="true" />
        <span className="mobile-layer-label">Waves</span>
      </button>

      <button
        type="button"
        className={`mobile-layer-tile ${alertsEnabled ? 'is-on is-alerts' : ''}`}
        onClick={onToggleAlerts}
        aria-pressed={alertsEnabled}
        aria-label={
          alertsCount > 0
            ? `Weather alerts overlay, ${alertsCount} active`
            : 'Weather alerts overlay'
        }
      >
        <AlertTriangle size={19} aria-hidden="true" />
        <span className="mobile-layer-label">
          Alerts{alertsCount > 0 ? ` (${alertsCount})` : ''}
        </span>
      </button>

      <button
        type="button"
        className={`mobile-layer-tile ${view3D ? 'is-on is-3d' : ''}`}
        onClick={onToggle3D}
        aria-pressed={view3D}
        aria-label="Toggle 3D terrain and buildings"
      >
        <Box size={19} aria-hidden="true" />
        <span className="mobile-layer-label">3D</span>
      </button>

      <button
        type="button"
        className={`mobile-layer-tile ${basemap !== 'vector' ? 'is-on is-basemap' : ''}`}
        onClick={onCycleBasemap}
        aria-pressed={basemap !== 'vector'}
        aria-busy={basemapLoading || undefined}
        aria-label={`Cycle map basemap, current ${BASEMAP_SPECS[basemap].label}`}
      >
        {basemapLoading ? (
          <Loader2 size={19} className="spin" aria-hidden="true" />
        ) : (
          <MapIcon size={19} aria-hidden="true" />
        )}
        <span className="mobile-layer-label">{mapLabel}</span>
      </button>

      <button
        type="button"
        className={`mobile-layer-tile ${proMode ? 'is-on is-pro' : ''}`}
        onClick={handleToggleNerd}
        aria-pressed={proMode}
        aria-label="Nerd Mode"
      >
        {proMode ? (
          <SlidersHorizontal size={19} aria-hidden="true" />
        ) : (
          <Radar size={19} aria-hidden="true" />
        )}
        <span className="mobile-layer-label">Nerd</span>
      </button>
    </div>
  );
}

export default function MobileLayersSheet(props: MobileLayersSheetProps) {
  const { onShareView, onHideSheet } = props;
  const shareTimerRef = useRef<number | null>(null);
  const [shareState, setShareState] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    return () => {
      if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
    };
  }, []);

  const handleShare = async () => {
    let ok = false;
    try {
      ok = await onShareView();
    } catch {
      ok = false;
    }
    if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
    setShareState(ok ? 'copied' : 'failed');
    shareTimerRef.current = window.setTimeout(() => {
      setShareState('idle');
      shareTimerRef.current = null;
    }, 2000);
  };

  const shareText =
    shareState === 'copied' ? 'Link copied' : shareState === 'failed' ? 'Retry copy' : 'Share view';

  return (
    <div className="mobile-layers-body">
      <div className="mobile-layers-grabber-wrap" aria-hidden="true">
        <span className="mobile-layers-grabber" />
      </div>

      <div className="mobile-layers-head">
        <h2 id="baric-layers-title" className="mobile-layers-title">
          Map Layers
        </h2>
        <button
          type="button"
          className="icon-btn mobile-layers-close"
          onClick={onHideSheet}
          aria-label="Close map layers"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <LayerGridTiles {...props} />

      <div className="mobile-layers-footer">
        <button
          type="button"
          className={`mobile-layers-action ${shareState === 'copied' ? 'is-copied' : ''}`}
          onClick={() => {
            void handleShare();
          }}
          aria-label="Copy shareable link to this radar view"
        >
          {shareState === 'copied' ? (
            <Check size={15} aria-hidden="true" />
          ) : shareState === 'failed' ? (
            <AlertTriangle size={15} aria-hidden="true" />
          ) : (
            <Link2 size={15} aria-hidden="true" />
          )}
          <span>{shareText}</span>
        </button>

        <button
          type="button"
          className="mobile-layers-action"
          popoverTarget="baric-settings-popover"
        >
          <Settings2 size={15} aria-hidden="true" />
          <span>More &amp; Settings</span>
        </button>
      </div>
    </div>
  );
}
