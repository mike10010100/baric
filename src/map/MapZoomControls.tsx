import { Minus, Plus } from 'lucide-react';

export interface MapZoomControlsProps {
  onZoomIn: () => void;
  onZoomOut: () => void;
  atMinZoom?: boolean;
  atMaxZoom?: boolean;
}

export function MapZoomControls({
  onZoomIn,
  onZoomOut,
  atMinZoom = false,
  atMaxZoom = false,
}: MapZoomControlsProps) {
  return (
    <div className="map-zoom-group glass-pill" role="group" aria-label="Map zoom controls">
      <button
        type="button"
        className="map-zoom-btn"
        onClick={onZoomOut}
        disabled={atMinZoom}
        aria-label="Zoom out"
        title="Zoom out (−)"
      >
        <Minus size={15} aria-hidden="true" />
      </button>
      <span className="map-zoom-divider" aria-hidden="true" />
      <button
        type="button"
        className="map-zoom-btn"
        onClick={onZoomIn}
        disabled={atMaxZoom}
        aria-label="Zoom in"
        title="Zoom in (+)"
      >
        <Plus size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
