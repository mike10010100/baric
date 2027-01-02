import { useEffect, useRef, useState } from 'react';
import { Crosshair, Layers, Route, Ruler, Video, Wrench, X } from 'lucide-react';

export interface MapUtilityControlsProps {
  clipOpen?: boolean;
  clipRecording?: boolean;
  onToggleClipOpen?: () => void;
  tripOpen?: boolean;
  onToggleTripOpen?: () => void;
  measureMode: boolean;
  onToggleMeasureMode?: () => void;
  onLocateMe?: () => void;
  hasUserLocation?: boolean;
  locating?: boolean;
  activeLayersCount?: number;
}

function ToolButtonsRow(props: {
  clipOpen?: boolean;
  clipRecording?: boolean;
  onToggleClipOpen?: () => void;
  tripOpen?: boolean;
  onToggleTripOpen?: () => void;
  measureMode: boolean;
  onToggleMeasureMode?: () => void;
  toolsOpen: boolean;
  onPickTool: (fn: () => void) => void;
}) {
  const {
    clipOpen,
    clipRecording,
    onToggleClipOpen,
    tripOpen,
    onToggleTripOpen,
    measureMode,
    onToggleMeasureMode,
    toolsOpen,
    onPickTool,
  } = props;

  return (
    <div className={`canvas-utility-row ${toolsOpen ? 'is-mobile-open' : ''}`}>
      {onToggleClipOpen && (
        <button
          type="button"
          className={`map-util-btn glass-pill ${clipOpen ? 'is-on' : ''} ${clipRecording ? 'is-recording' : ''}`}
          onClick={() => onPickTool(onToggleClipOpen)}
          aria-pressed={Boolean(clipOpen)}
          aria-label={
            clipOpen ? 'Close Storm Clip exporter' : 'Record 3D Storm Clip or save snapshot'
          }
          title="Record 3D Storm Clip or save HD PNG"
        >
          <Video size={15} aria-hidden="true" />
          <span className="map-util-lbl">Clip</span>
        </button>
      )}
      {onToggleTripOpen && (
        <button
          type="button"
          className={`map-util-btn glass-pill ${tripOpen ? 'is-on' : ''}`}
          onClick={() => onPickTool(onToggleTripOpen)}
          aria-pressed={Boolean(tripOpen)}
          aria-label={
            tripOpen
              ? 'Close Trip Corridor weather planner'
              : 'Plan time-shifted Trip Corridor weather'
          }
          title="Time-shifted Trip / Commute Corridor Weather"
        >
          <Route size={15} aria-hidden="true" />
          <span className="map-util-lbl">Trip</span>
        </button>
      )}
      {onToggleMeasureMode && (
        <button
          type="button"
          className={`map-util-btn glass-pill ${measureMode ? 'is-on' : ''}`}
          onClick={() => onPickTool(onToggleMeasureMode)}
          aria-pressed={measureMode}
          aria-label={
            measureMode ? 'Exit distance and storm ETA ruler' : 'Measure distance and storm ETA (M)'
          }
          title="Measure distance & storm ETA (M)"
        >
          <Ruler size={15} aria-hidden="true" />
          <span className="map-util-lbl">Measure</span>
        </button>
      )}
    </div>
  );
}

export function MapUtilityControls(props: MapUtilityControlsProps) {
  const {
    clipOpen,
    clipRecording,
    onToggleClipOpen,
    tripOpen,
    onToggleTripOpen,
    measureMode,
    onToggleMeasureMode,
    onLocateMe,
    hasUserLocation = false,
    locating = false,
    activeLayersCount = 0,
  } = props;

  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!toolsOpen) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      if (toolsAnchorRef.current && !toolsAnchorRef.current.contains(e.target as Node)) {
        setToolsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setToolsOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [toolsOpen]);

  const hasAnyTool = Boolean(onToggleClipOpen || onToggleTripOpen || onToggleMeasureMode);
  const anyToolActive = Boolean(clipOpen) || Boolean(tripOpen) || measureMode;
  const layersAriaLabel =
    activeLayersCount > 0 ? `Open map layers, ${activeLayersCount} active` : 'Open map layers';

  const handlePickTool = (fn: () => void) => {
    setToolsOpen(false);
    fn();
  };

  return (
    <>
      <button
        type="button"
        className={`mobile-fab-btn mobile-layers-fab glass-pill ${activeLayersCount > 0 ? 'is-on' : ''}`}
        popoverTarget="baric-mobile-layers-sheet"
        aria-label={layersAriaLabel}
        title="Map layers"
      >
        <Layers size={18} aria-hidden="true" />
        {activeLayersCount > 0 && <span className="mobile-fab-badge">{activeLayersCount}</span>}
      </button>

      {hasAnyTool && (
        <div ref={toolsAnchorRef} className="canvas-tools-anchor">
          <ToolButtonsRow
            clipOpen={clipOpen}
            clipRecording={clipRecording}
            onToggleClipOpen={onToggleClipOpen}
            tripOpen={tripOpen}
            onToggleTripOpen={onToggleTripOpen}
            measureMode={measureMode}
            onToggleMeasureMode={onToggleMeasureMode}
            toolsOpen={toolsOpen}
            onPickTool={handlePickTool}
          />
          <button
            type="button"
            className={`mobile-fab-btn mobile-tools-fab glass-pill ${toolsOpen || anyToolActive ? 'is-on' : ''} ${clipRecording ? 'is-recording' : ''}`}
            onClick={() => setToolsOpen((v) => !v)}
            aria-expanded={toolsOpen}
            aria-label={toolsOpen ? 'Close map tools' : 'Open map tools: Clip, Trip, and Measure'}
            title="Map tools"
          >
            {toolsOpen ? (
              <X size={18} aria-hidden="true" />
            ) : (
              <Wrench size={18} aria-hidden="true" />
            )}
          </button>
        </div>
      )}

      {onLocateMe && (
        <LocateFabButton
          onLocateMe={onLocateMe}
          hasUserLocation={hasUserLocation}
          locating={locating}
        />
      )}
    </>
  );
}

function LocateFabButton(props: {
  onLocateMe: () => void;
  hasUserLocation: boolean;
  locating: boolean;
}) {
  const { onLocateMe, hasUserLocation, locating } = props;
  const label = locating ? 'Finding my location' : 'Locate me on map';
  const title = hasUserLocation
    ? 'Re-center on your location & open local forecast'
    : 'Locate me on map';
  return (
    <button
      type="button"
      className={`mobile-fab-btn mobile-locate-fab glass-pill ${hasUserLocation ? 'is-located' : ''} ${locating ? 'is-locating' : ''}`}
      onClick={onLocateMe}
      aria-label={label}
      title={title}
    >
      <Crosshair size={18} aria-hidden="true" />
    </button>
  );
}
