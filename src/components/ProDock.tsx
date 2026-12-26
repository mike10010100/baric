import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Box,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Columns2,
  Compass,
  Flame,
  Layers,
  Loader2,
  PanelLeftClose,
  Pause,
  Play,
  Radio,
  Radar,
  RotateCcw,
  Ruler,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Target,
  Wind,
  X,
  Zap,
} from 'lucide-react';
import { RADAR_PALETTES, buildGradientCss, getMomentColorSpec } from '../data/palettes';
import { getUniqueElevations } from '../nexrad/level2Parser';
import type { Level2ScanRef } from '../nexrad/s3Client';
import { SATELLITE_LAYERS } from '../providers/satellite';
import { handleRadioGroupKeyDown } from '../utils/a11y';
import type {
  CompositeMode,
  Level2Volume,
  OverlayState,
  PaletteId,
  RadarStation,
  SatelliteMode,
  SingleSiteProduct,
  StormMotionVector,
  TdwrProduct,
  WindAltitude,
} from '../types/radar';

interface ProDockProps {
  isOpen: boolean;
  onToggleOpen: () => void;
  onExitPro: () => void;
  compositeMode: CompositeMode;
  onChangeCompositeMode: (m: CompositeMode) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  overlays: OverlayState;
  onUpdateOverlays: (patch: Partial<OverlayState>) => void;
  stormSevereCount?: number;
  windEnabled: boolean;
  onToggleWind: () => void;
  windAltitude: WindAltitude;
  onChangeWindAltitude: (alt: WindAltitude) => void;
  isobarsEnabled: boolean;
  onToggleIsobars: () => void;
  measureMode: boolean;
  onToggleMeasureMode: () => void;
  futureEnabled: boolean;
  onToggleFuture: () => void;
  liquidFlow: boolean;
  onToggleLiquidFlow: () => void;
  minDbz: number;
  onChangeMinDbz: (dbz: number) => void;
  stormBloom: boolean;
  onToggleStormBloom: () => void;
  stations: RadarStation[];
  selectedStation: RadarStation | null;
  onSelectStation: (station: RadarStation | null) => void;
  level2Volume: Level2Volume | null;
  level2Scans: Level2ScanRef[];
  level2Volumes: Record<string, Level2Volume>;
  level2ActiveIndex: number;
  level2LoadingScanKey: string | null;
  level2Status: string | null;
  level2Error: string | null;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onSelectScanKey: (key: string) => void;
  selectedMoment: SingleSiteProduct;
  onSelectMoment: (m: SingleSiteProduct) => void;
  selectedElevationDeg: number;
  onSelectElevationDeg: (deg: number) => void;
  splitView: boolean;
  onToggleSplitView: () => void;
  secondaryMoment: SingleSiteProduct;
  stormMotion: StormMotionVector;
  onChangeStormMotion: (patch: Partial<Pick<StormMotionVector, 'fromDeg' | 'speedKt'>>) => void;
  onResetStormMotionAuto: () => void;
  rhiMode: boolean;
  onToggleRhi: () => void;
  volumetric3D: boolean;
  onToggleVolumetric3D: () => void;
  volCutoffDbz: number;
  onChangeVolCutoffDbz: (dbz: number) => void;
  volExaggeration: number;
  onChangeVolExaggeration: (exag: number) => void;
  volDensity: number;
  onChangeVolDensity: (dens: number) => void;
  tdwrProduct: TdwrProduct;
  onSelectTdwrProduct: (p: TdwrProduct) => void;
}

const COMPOSITE_OPTIONS: Array<{ id: CompositeMode; label: string; sub: string }> = [
  { id: 'unified', label: 'Auto (Global Seamless)', sub: 'US · CA · Full EU · JP · Global' },
  { id: 'us-noaa', label: 'NOAA QC Base Refl', sub: 'CONUS · AK · HI · PR (2-min)' },
  { id: 'us-ptype', label: 'NOAA Precip Type', sub: 'Rain / Snow / Ice / Mix' },
  { id: 'us-iem', label: 'IEM NEXRAD N0Q', sub: '5-min US loop' },
  { id: 'europe-beta', label: 'Europe Radar', sub: 'DWD · KNMI · FMI · RainViewer' },
  { id: 'japan-jma', label: 'Japan (JMA 250m)', sub: 'High-Res 5-min Nowcast' },
];

const QUICK_DOMES = ['KLOT', 'KTLX', 'KOKX', 'KBOX', 'KHGX', 'TORD'];

const ALL_MOMENTS: SingleSiteProduct[] = ['REF', 'VEL', 'SRV', 'RHO', 'ZDR', 'SW', 'PHI'];
const COMPACT_MOMENTS: SingleSiteProduct[] = ['REF', 'VEL', 'SRV', 'RHO'];

export function ProDock(props: ProDockProps) {
  const {
    isOpen,
    onToggleOpen,
    onExitPro,
    compositeMode,
    onChangeCompositeMode,
    palette,
    onChangePalette,
    overlays,
    onUpdateOverlays,
    stormSevereCount = 0,
    windEnabled,
    onToggleWind,
    windAltitude,
    onChangeWindAltitude,
    isobarsEnabled,
    onToggleIsobars,
    measureMode,
    onToggleMeasureMode,
    futureEnabled,
    onToggleFuture,
    liquidFlow,
    onToggleLiquidFlow,
    minDbz,
    onChangeMinDbz,
    stormBloom,
    onToggleStormBloom,
    stations,
    selectedStation,
    onSelectStation,
    level2Volume,
    level2Scans,
    level2Volumes,
    level2ActiveIndex,
    level2LoadingScanKey,
    level2Status,
    level2Error,
    isPlaying,
    onTogglePlay,
    onSelectScanKey,
    selectedMoment,
    onSelectMoment,
    selectedElevationDeg,
    onSelectElevationDeg,
    splitView,
    onToggleSplitView,
    secondaryMoment,
    stormMotion,
    onChangeStormMotion,
    onResetStormMotionAuto,
    rhiMode,
    onToggleRhi,
    volumetric3D,
    onToggleVolumetric3D,
    volCutoffDbz,
    onChangeVolCutoffDbz,
    volExaggeration,
    onChangeVolExaggeration,
    volDensity,
    onChangeVolDensity,
    tdwrProduct,
    onSelectTdwrProduct,
  } = props;

  const dbzSliderRef = useRef<HTMLInputElement | null>(null);
  const collapsedRailRef = useRef<HTMLDivElement | null>(null);
  const [proRailOverflow, setProRailOverflow] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });

  useEffect(() => {
    const el = dbzSliderRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '0');
    el.style.setProperty('--attr-max', '50');
    el.style.setProperty('--control-value', String(minDbz));
  }, [minDbz, isOpen]);

  useEffect(() => {
    if (isOpen) return;
    const el = collapsedRailRef.current;
    if (!el) return;
    const update = () => {
      const left = el.scrollLeft > 4;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      setProRailOverflow((prev) =>
        prev.left === left && prev.right === right ? prev : { left, right },
      );
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [isOpen, selectedStation, selectedMoment, volumetric3D, splitView, rhiMode]);

  const uniqueElevs = level2Volume ? getUniqueElevations(level2Volume).slice(0, 8) : [];
  const volumeMoments = new Set<SingleSiteProduct>();
  if (level2Volume) {
    for (const t of level2Volume.tilts) {
      for (const m of t.availableMoments) {
        volumeMoments.add(m);
        if (m === 'VEL') volumeMoments.add('SRV');
      }
    }
  }
  const srvControlsVisible =
    selectedMoment === 'SRV' || (splitView && secondaryMoment === 'SRV');

  if (!isOpen) {
    return (
      <div
        className={`pro-collapsed-bar glass-pill ${measureMode ? 'has-measure-bar' : ''}`}
        role="region"
        aria-label="Pro radar quick controls"
      >
        {selectedStation ? (
          <>
            <div className="pro-collapsed-rail-wrap">
              {proRailOverflow.left && (
                <button
                  type="button"
                  className="rail-scroll-cue is-left"
                  onClick={() => {
                    const el = collapsedRailRef.current;
                    if (!el) return;
                    const step = Math.max(140, Math.round(el.clientWidth * 0.8));
                    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                    el.scrollTo({ left: Math.max(0, el.scrollLeft - step), behavior: reduced ? 'auto' : 'smooth' });
                  }}
                  aria-label="Scroll Pro controls left"
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                </button>
              )}
              <div
                ref={collapsedRailRef}
                className={`pro-collapsed-rail ${proRailOverflow.left ? 'has-more-left' : ''} ${proRailOverflow.right ? 'has-more-right' : ''}`}
              >
              <button
                type="button"
                className="pro-pill-station"
                onClick={onToggleOpen}
                title="Open Pro controls panel (tilts, scans, overlays)"
                aria-label={`Open Pro controls for ${selectedStation.id}`}
              >
                {level2Status ? (
                  <Loader2 size={13} className="spin accent" aria-hidden="true" />
                ) : (
                  <Radio size={13} className="accent" aria-hidden="true" />
                )}
                <strong>{selectedStation.id}</strong>
                {selectedStation.stationType === 'WSR-88D' && !level2Status && (
                  <span className="pro-pill-tilt">{selectedElevationDeg.toFixed(1)}°</span>
                )}
                <ChevronDown size={12} className="pro-pill-chevron" aria-hidden="true" />
              </button>

              <span className="pro-pill-divider" aria-hidden="true" />

              {selectedStation.stationType === 'WSR-88D' ? (
                <div className="pro-pill-moments" role="group" aria-label="Quick radar moment">
                  {COMPACT_MOMENTS.map((m) => {
                    const spec = getMomentColorSpec(m, palette);
                    const available = !level2Volume || volumeMoments.has(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        disabled={!available}
                        className={`pro-pill-moment ${selectedMoment === m ? 'is-active' : ''}`}
                        onClick={() => onSelectMoment(m)}
                        aria-pressed={selectedMoment === m}
                        title={spec.description}
                      >
                        {spec.shortLabel}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="pro-pill-moments" role="group" aria-label="Quick TDWR product">
                  <button
                    type="button"
                    className={`pro-pill-moment ${tdwrProduct === 'bref1' ? 'is-active' : ''}`}
                    onClick={() => onSelectTdwrProduct('bref1')}
                    aria-pressed={tdwrProduct === 'bref1'}
                  >
                    REF
                  </button>
                  <button
                    type="button"
                    className={`pro-pill-moment ${tdwrProduct === 'bvel' ? 'is-active' : ''}`}
                    onClick={() => onSelectTdwrProduct('bvel')}
                    aria-pressed={tdwrProduct === 'bvel'}
                  >
                    VEL
                  </button>
                </div>
              )}

              {selectedStation.stationType === 'WSR-88D' && (
                <>
                  <button
                    type="button"
                    className={`pro-pill-tool ${volumetric3D ? 'is-active' : ''}`}
                    onClick={onToggleVolumetric3D}
                    disabled={!level2Volume}
                    aria-pressed={volumetric3D}
                    aria-label="Toggle Volumetric 3D Storm Clouds"
                    title="Volumetric 3D Storm Raymarcher (V)"
                  >
                    <Box size={13} aria-hidden="true" />
                    <span className="show-mobile-lbl">Vol 3D</span>
                  </button>
                  <button
                    type="button"
                    className={`pro-pill-tool ${splitView ? 'is-active' : ''}`}
                    onClick={onToggleSplitView}
                    aria-pressed={splitView}
                    aria-label="Toggle Dual-Pane Split View"
                    title="Dual-Pane Split View (S)"
                  >
                    <Columns2 size={13} aria-hidden="true" />
                    <span className="show-mobile-lbl">Split</span>
                  </button>
                  <button
                    type="button"
                    className={`pro-pill-tool ${rhiMode ? 'is-active' : ''}`}
                    onClick={onToggleRhi}
                    aria-pressed={rhiMode}
                    aria-label="Toggle 3D Vertical Cross-Section"
                    title="3D Vertical Cross-Section RHI (X)"
                  >
                    <Scissors size={13} aria-hidden="true" />
                    <span className="show-mobile-lbl">Slice</span>
                  </button>
                </>
              )}
              </div>
              {proRailOverflow.right && (
                <button
                  type="button"
                  className="rail-scroll-cue is-right"
                  onClick={() => {
                    const el = collapsedRailRef.current;
                    if (!el) return;
                    const step = Math.max(140, Math.round(el.clientWidth * 0.8));
                    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                    el.scrollTo({ left: el.scrollLeft + step, behavior: reduced ? 'auto' : 'smooth' });
                  }}
                  aria-label="More Pro tools — scroll right"
                >
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="pro-collapsed-pinned">
              <button
                type="button"
                className="pro-pill-expand"
                onClick={onToggleOpen}
                aria-label="Open full Pro controls panel"
                title="Open Pro controls (tilts, scans, overlays)"
              >
                <SlidersHorizontal size={13} aria-hidden="true" />
                <span className="pro-pill-expand-lbl">Controls</span>
              </button>

              <button
                type="button"
                className="pro-pill-close"
                onClick={() => onSelectStation(null)}
                aria-label={`Exit ${selectedStation.id} single-site view`}
                title="Exit single-site dome"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              className="pro-pill-expand is-standalone"
              onClick={onToggleOpen}
              aria-label="Open Pro controls panel"
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>Pro Controls</span>
            </button>
            <button
              type="button"
              className="pro-pill-close"
              onClick={onExitPro}
              aria-label="Exit Pro Mode"
              title="Exit Pro Mode"
            >
              <X size={13} aria-hidden="true" />
              <span className="show-mobile-lbl">Exit</span>
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <aside className="pro-dock glass-surface" aria-label="Pro meteorology controls">
      <div className="pro-dock-header">
        <span className="pro-dock-heading">
          <SlidersHorizontal size={13} aria-hidden="true" />
          <span>Pro Controls</span>
        </span>
        <div className="pro-dock-header-actions">
          <button
            type="button"
            className="pro-hide-btn"
            onClick={onToggleOpen}
            aria-label="Hide Pro controls panel to view full map"
            title="Hide panel (keeps single-site radar & Pro layers active)"
          >
            <PanelLeftClose size={13} aria-hidden="true" />
            <span>Hide</span>
          </button>
          <button
            type="button"
            className="icon-mini-btn"
            onClick={onExitPro}
            aria-label="Exit Pro Mode"
            title="Exit Pro Mode"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="pro-section">
        <div className="pro-section-head">
          <span className="pro-section-title">
            <Radio size={14} aria-hidden="true" />
            Single-Site Raw Radar
          </span>
          {selectedStation && (
            <button
              type="button"
              className="text-action-btn"
              onClick={() => onSelectStation(null)}
            >
              <X size={13} aria-hidden="true" /> Exit Dome
            </button>
          )}
        </div>

        {!selectedStation ? (
          <div className="dome-empty">
            <p className="pro-hint">
              Tap or click any dome on the map (cyan = WSR-88D Level II, violet = FAA TDWR) or
              inspect a live site:
            </p>
            <div className="chip-row">
              {QUICK_DOMES.map((code) => {
                const st = stations.find((s) => s.id === code);
                if (!st) return null;
                return (
                  <button
                    key={code}
                    type="button"
                    className={`dome-chip ${st.stationType === 'TDWR' ? 'is-tdwr' : ''}`}
                    onClick={() => onSelectStation(st)}
                    title={`${st.name}${st.state ? `, ${st.state}` : ''} (${st.stationType})`}
                  >
                    {code}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="station-active-box">
            <div className="station-title-row">
              <div>
                <div className="station-code-line">
                  <strong>{selectedStation.id}</strong>
                  <span
                    className={`micro-badge ${selectedStation.stationType === 'TDWR' ? 'is-purple' : ''}`}
                  >
                    {selectedStation.stationType}
                  </span>
                  {level2Volume?.vcp && (
                    <span className="micro-badge">VCP {level2Volume.vcp}</span>
                  )}
                </div>
                <div className="station-sub">
                  {selectedStation.name}
                  {selectedStation.state ? `, ${selectedStation.state}` : ''} ·{' '}
                  {selectedStation.elevationM}m
                </div>
              </div>
            </div>

            {selectedStation.stationType === 'WSR-88D' ? (
              <>
                {level2Status && (
                  <div className="decode-status">
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                    <span>{level2Status}</span>
                  </div>
                )}

                {level2Error && (
                  <div className="decode-error" role="alert">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>{level2Error}</span>
                  </div>
                )}

                {/* Pro Workstation Tools: Volumetric 3D Storm Cloud, Dual-Pane Split & Vertical Slice (RHI) */}
                <div className="workstation-actions is-3col">
                  <button
                    type="button"
                    className={`workstation-btn ${volumetric3D ? 'is-active' : ''}`}
                    onClick={onToggleVolumetric3D}
                    aria-pressed={volumetric3D}
                    disabled={!level2Volume}
                    title="Raymarch all 15–18 Level II tilts as true volumetric 3D storm clouds in WebGL2 (V)"
                  >
                    <Box size={13} aria-hidden="true" />
                    <span>Vol 3D</span>
                  </button>
                  <button
                    type="button"
                    className={`workstation-btn ${splitView ? 'is-active' : ''}`}
                    onClick={onToggleSplitView}
                    aria-pressed={splitView}
                    title="Compare two synchronized Level II moments side-by-side (S)"
                  >
                    <Columns2 size={13} aria-hidden="true" />
                    <span>Split</span>
                  </button>
                  <button
                    type="button"
                    className={`workstation-btn ${rhiMode ? 'is-active' : ''}`}
                    onClick={onToggleRhi}
                    aria-pressed={rhiMode}
                    disabled={!level2Volume}
                    title="Slice vertically through all elevation tilts with terrain profile (X)"
                  >
                    <Scissors size={13} aria-hidden="true" />
                    <span>3D Slice</span>
                  </button>
                </div>

                {/* Volumetric 3D Cloud Controls (Core Cutoff, Height Scale, Optical Density) */}
                {volumetric3D && level2Volume && (
                  <div className="vol3d-controls-box">
                    <div className="srv-motion-head">
                      <span className="pro-sublabel" style={{ marginTop: 0 }}>
                        3D Volume Cloud
                      </span>
                      <span className="micro-badge">
                        {uniqueElevs.length} angles · {level2Volume.tilts.length} sweeps
                      </span>
                    </div>
                    <div className="srv-slider-grid">
                      <label className="srv-slider-row" htmlFor="pro-vol3d-cutoff">
                        <span>Cutoff</span>
                        <input
                          id="pro-vol3d-cutoff"
                          name="vol3d-cutoff-dbz"
                          type="range"
                          className="baric-range"
                          min={5}
                          max={45}
                          step={1}
                          value={volCutoffDbz}
                          style={
                            {
                              '--attr-min': 5,
                              '--attr-max': 45,
                              '--control-value': volCutoffDbz,
                            } as React.CSSProperties
                          }
                          aria-label="Volumetric 3D reflectivity core cutoff in dBZ"
                          onChange={(e) => onChangeVolCutoffDbz(Number(e.target.value))}
                        />
                        <span className="vol3d-val">{volCutoffDbz} dBZ</span>
                      </label>
                      <label className="srv-slider-row" htmlFor="pro-vol3d-height">
                        <span>Height</span>
                        <input
                          id="pro-vol3d-height"
                          name="vol3d-height-exag"
                          type="range"
                          className="baric-range"
                          min={1}
                          max={4}
                          step={0.2}
                          value={volExaggeration}
                          style={
                            {
                              '--attr-min': 1,
                              '--attr-max': 4,
                              '--control-value': volExaggeration,
                            } as React.CSSProperties
                          }
                          aria-label="Volumetric 3D vertical altitude exaggeration"
                          onChange={(e) => onChangeVolExaggeration(Number(e.target.value))}
                        />
                        <span className="vol3d-val">{volExaggeration.toFixed(1)}×</span>
                      </label>
                      <label className="srv-slider-row" htmlFor="pro-vol3d-density">
                        <span>Density</span>
                        <input
                          id="pro-vol3d-density"
                          name="vol3d-density"
                          type="range"
                          className="baric-range"
                          min={40}
                          max={160}
                          step={5}
                          value={Math.round(volDensity * 100)}
                          style={
                            {
                              '--attr-min': 40,
                              '--attr-max': 160,
                              '--control-value': Math.round(volDensity * 100),
                            } as React.CSSProperties
                          }
                          aria-label="Volumetric 3D cloud optical density"
                          onChange={(e) => onChangeVolDensity(Number(e.target.value) / 100)}
                        />
                        <span className="vol3d-val">{Math.round(volDensity * 100)}%</span>
                      </label>
                    </div>
                  </div>
                )}

                {/* Moment product tabs */}
                <div className="pro-sublabel">Radar Moment (Browser-Decoded L2)</div>
                <div className="moment-grid">
                  {ALL_MOMENTS.map((m) => {
                    const spec = getMomentColorSpec(m, palette);
                    const available = !level2Volume || volumeMoments.has(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        disabled={!available}
                        className={`moment-btn ${selectedMoment === m ? 'is-active' : ''}`}
                        aria-pressed={selectedMoment === m}
                        onClick={() => onSelectMoment(m)}
                        title={spec.description}
                      >
                        <span className="moment-code">{spec.shortLabel}</span>
                        <span className="moment-unit">{spec.unit}</span>
                      </button>
                    );
                  })}
                </div>

                {/* SRV Storm Motion Vector Controls (live GPU subtraction) */}
                {srvControlsVisible && (
                  <div className="srv-motion-box">
                    <div className="srv-motion-head">
                      <span className="pro-sublabel" style={{ marginTop: 0 }}>
                        Storm Motion
                      </span>
                      <div className="srv-motion-meta">
                        <span className="mono-val">
                          {String(Math.round(stormMotion.fromDeg)).padStart(3, '0')}° @{' '}
                          {Math.round(stormMotion.speedKt)} kt
                        </span>
                        {stormMotion.source === 'manual' ? (
                          <button
                            type="button"
                            className="srv-reset-btn"
                            onClick={onResetStormMotionAuto}
                            title="Manual override active — click to restore auto storm motion (Storm Cells / Bunkers RM / 700 hPa)"
                          >
                            <RotateCcw size={10} aria-hidden="true" /> Manual · Auto
                          </button>
                        ) : (
                          <span
                            className={`micro-badge ${
                              stormMotion.source === 'bunkers-rm' || stormMotion.source === 'storm-cell'
                                ? 'is-steering'
                                : ''
                            }`}
                            title={
                              stormMotion.source === 'storm-cell'
                                ? 'Auto-seeded from nearby live NEXRAD tracked storm cells'
                                : stormMotion.source === 'bunkers-rm'
                                  ? `Bunkers (2000) Right-Moving Supercell motion from 10 m & 500 hPa wind${
                                      typeof stormMotion.shearKt === 'number'
                                        ? ` (0–6 km shear: ${stormMotion.shearKt} kt)`
                                        : ''
                                    }`
                                  : stormMotion.source === 'steering-700'
                                    ? 'Auto-seeded from 700 hPa (~10,000 ft) steering wind'
                                    : 'Default storm motion (waiting for nearby cells or steering wind)'
                            }
                          >
                            {stormMotion.source === 'storm-cell'
                              ? 'Storm Cells'
                              : stormMotion.source === 'bunkers-rm'
                                ? 'Bunkers RM'
                                : stormMotion.source === 'steering-700'
                                  ? '700 hPa'
                                  : 'Default'}
                          </span>
                        )}
                      </div>
                    </div>
                    {typeof stormMotion.shearKt === 'number' && (
                      <div className="srv-shear-note">
                        0–6 km shear: {stormMotion.shearKt} kt ·{' '}
                        {stormMotion.source === 'manual' ? 'Manual Override' : 'Right-Mover'}
                      </div>
                    )}
                    <div className="srv-slider-grid">
                      <label className="srv-slider-row" htmlFor="pro-srv-from">
                        <span>From</span>
                        <input
                          id="pro-srv-from"
                          name="srv-motion-from-deg"
                          type="range"
                          className="baric-range"
                          min={0}
                          max={355}
                          step={5}
                          value={(((Math.round(stormMotion.fromDeg / 5) * 5) % 360) + 360) % 360}
                          style={
                            {
                              '--attr-min': 0,
                              '--attr-max': 355,
                              '--control-value':
                                (((Math.round(stormMotion.fromDeg / 5) * 5) % 360) + 360) % 360,
                            } as React.CSSProperties
                          }
                          aria-label="Storm motion direction from degrees"
                          onChange={(e) =>
                            onChangeStormMotion({ fromDeg: Number(e.target.value) })
                          }
                        />
                      </label>
                      <label className="srv-slider-row" htmlFor="pro-srv-speed">
                        <span>Speed</span>
                        <input
                          id="pro-srv-speed"
                          name="srv-motion-speed-kt"
                          type="range"
                          className="baric-range"
                          min={0}
                          max={80}
                          step={2}
                          value={Math.round(stormMotion.speedKt)}
                          style={
                            {
                              '--attr-min': 0,
                              '--attr-max': 80,
                              '--control-value': Math.round(stormMotion.speedKt),
                            } as React.CSSProperties
                          }
                          aria-label="Storm motion speed in knots"
                          onChange={(e) =>
                            onChangeStormMotion({ speedKt: Number(e.target.value) })
                          }
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* Elevation Tilt Pills */}
                {uniqueElevs.length > 0 && (
                  <>
                    <div className="pro-sublabel">Elevation Tilt Angle</div>
                    <div className="chip-row">
                      {uniqueElevs.map((deg) => (
                        <button
                          key={deg}
                          type="button"
                          className={`tilt-chip ${Math.abs(selectedElevationDeg - deg) < 0.18 ? 'is-active' : ''}`}
                          aria-pressed={Math.abs(selectedElevationDeg - deg) < 0.18}
                          onClick={() => onSelectElevationDeg(deg)}
                        >
                          {deg.toFixed(1)}°
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {/* Recent S3 Volume Scans & Loop Buffer */}
                {level2Scans.length > 1 && (() => {
                  const readyCount = level2Scans.filter((sc) => Boolean(level2Volumes[sc.key])).length;
                  const activeKey =
                    level2Scans[level2ActiveIndex]?.key ??
                    level2Volume?.scanKey ??
                    level2Scans[level2Scans.length - 1]?.key;
                  return (
                    <>
                      <div className="l2-loop-head">
                        <div className="pro-sublabel" style={{ marginTop: 0 }}>
                          Level II Loop ({readyCount}/{level2Scans.length})
                        </div>
                        <button
                          type="button"
                          className={`l2-loop-btn ${isPlaying ? 'is-playing' : ''}`}
                          onClick={onTogglePlay}
                          disabled={readyCount < 2}
                          title={
                            readyCount < 2
                              ? 'Waiting for at least 2 decoded Level II scans…'
                              : isPlaying
                                ? 'Pause 60 FPS polar loop (Space)'
                                : 'Play 60 FPS polar loop (Space)'
                          }
                        >
                          {isPlaying ? <Pause size={11} aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}
                          <span>{isPlaying ? 'Pause' : 'Play'}</span>
                        </button>
                      </div>
                      <div
                        className="l2-buffer-dots"
                        role="status"
                        aria-label={`${readyCount} of ${level2Scans.length} NEXRAD Level II scans buffered`}
                      >
                        {level2Scans.map((sc, idx) => {
                          const isReady = Boolean(level2Volumes[sc.key]);
                          const isLoading = level2LoadingScanKey === sc.key;
                          const isActive = idx === level2ActiveIndex;
                          return (
                            <button
                              key={sc.key}
                              type="button"
                              className={`l2-buf-seg ${
                                isReady ? 'is-ready' : isLoading ? 'is-loading' : 'is-pending'
                              } ${isActive ? 'is-active' : ''}`}
                              onClick={() => onSelectScanKey(sc.key)}
                              title={`${sc.label} · ${
                                isReady ? 'Buffered' : isLoading ? 'Streaming…' : 'Queued'
                              }`}
                              aria-label={`Jump to ${sc.label} scan (${isReady ? 'buffered' : 'queued'})`}
                            />
                          );
                        })}
                      </div>
                      <select
                        id="pro-l2-scan-select"
                        name="l2-scan-time"
                        className="scan-select"
                        aria-label="Select NEXRAD Level II scan time"
                        value={activeKey}
                        onChange={(e) => onSelectScanKey(e.target.value)}
                      >
                        {[...level2Scans].reverse().map((sc, i) => {
                          const cached = Boolean(level2Volumes[sc.key]);
                          return (
                            <option key={sc.key} value={sc.key}>
                              {cached ? '● ' : '○ '}
                              {sc.label} {i === 0 ? '(Latest)' : ''} ·{' '}
                              {(sc.size / 1048576).toFixed(1)} MB
                            </option>
                          );
                        })}
                      </select>
                    </>
                  );
                })()}
              </>
            ) : (
              <>
                <div className="pro-sublabel">FAA Airport C-Band Product</div>
                <div className="segmented-2">
                  <button
                    type="button"
                    className={`seg-btn ${tdwrProduct === 'bref1' ? 'is-active' : ''}`}
                    aria-pressed={tdwrProduct === 'bref1'}
                    onClick={() => onSelectTdwrProduct('bref1')}
                  >
                    Reflectivity
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${tdwrProduct === 'bvel' ? 'is-active' : ''}`}
                    aria-pressed={tdwrProduct === 'bvel'}
                    onClick={() => onSelectTdwrProduct('bvel')}
                  >
                    Base Velocity
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Composite Feed Selector */}
      <div className="pro-section">
        <div className="pro-section-head">
          <span className="pro-section-title">
            <Radar size={14} aria-hidden="true" />
            Composite Network
          </span>
        </div>
        <div className="composite-list">
          {COMPOSITE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`composite-item ${compositeMode === opt.id ? 'is-active' : ''}`}
              aria-pressed={compositeMode === opt.id}
              onClick={() => onChangeCompositeMode(opt.id)}
            >
              <span className="composite-label">{opt.label}</span>
              <span className="composite-sub">{opt.sub}</span>
            </button>
          ))}
        </div>
      </div>

      {/* GPU Shaders, Wind Streamlines, Baric Isobars & Forecast */}
      <div className="pro-section">
        <div className="pro-section-head">
          <span className="pro-section-title">
            <Wind size={14} aria-hidden="true" />
            Wind, Pressure &amp; Shaders
          </span>
        </div>

        <div className="overlay-toggles">
          <button
            type="button"
            className={`overlay-chip ${windEnabled ? 'is-on' : ''}`}
            onClick={onToggleWind}
            aria-pressed={windEnabled}
          >
            <Wind size={13} aria-hidden="true" /> Wind Flow
          </button>
          <button
            type="button"
            className={`overlay-chip ${isobarsEnabled ? 'is-on' : ''}`}
            onClick={onToggleIsobars}
            aria-pressed={isobarsEnabled}
          >
            Isobars (H/L)
          </button>
          <button
            type="button"
            className={`overlay-chip ${measureMode ? 'is-on' : ''}`}
            onClick={onToggleMeasureMode}
            aria-pressed={measureMode}
          >
            <Ruler size={13} aria-hidden="true" /> Measure ETA
          </button>
          <button
            type="button"
            className={`overlay-chip ${futureEnabled ? 'is-on' : ''}`}
            onClick={onToggleFuture}
            aria-pressed={futureEnabled}
          >
            <Sparkles size={13} aria-hidden="true" /> Future +6h
          </button>
          <button
            type="button"
            className={`overlay-chip ${liquidFlow ? 'is-on' : ''}`}
            onClick={onToggleLiquidFlow}
            aria-pressed={liquidFlow}
          >
            Liquid 60fps
          </button>
          <button
            type="button"
            className={`overlay-chip ${stormBloom ? 'is-on' : ''}`}
            onClick={onToggleStormBloom}
            aria-pressed={stormBloom}
          >
            Core Bloom
          </button>
        </div>

        <div className={`pro-wind-alt-wrap ${!windEnabled ? 'is-inactive' : ''}`}>
          <div className="setting-label-row" style={{ marginTop: 6 }}>
            <span className="pro-sublabel" style={{ marginTop: 0 }}>
              Wind Altitude Level
            </span>
            {!windEnabled && <span className="setting-hint-pill">Turns on Wind</span>}
          </div>
          <div
            className="segmented-4"
            role="radiogroup"
            aria-label="Wind streamline altitude"
            onKeyDown={handleRadioGroupKeyDown}
          >
            {(
              [
                ['10m', 'SFC'],
                ['850hPa', '850'],
                ['250hPa', 'Jet'],
                ['stacked', 'Shear'],
              ] as Array<[WindAltitude, string]>
            ).map(([alt, lbl]) => (
              <button
                key={alt}
                type="button"
                role="radio"
                aria-checked={windAltitude === alt}
                className={`seg-btn ${windAltitude === alt ? 'is-active' : ''}`}
                title={
                  alt === 'stacked'
                    ? 'Render Surface (10 m) cyan and Jet Stream (250 hPa) gold ribbons simultaneously in 3D to expose vertical wind shear'
                    : undefined
                }
                onClick={() => {
                  onChangeWindAltitude(alt);
                  if (!windEnabled) onToggleWind();
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="setting-label-row" style={{ marginTop: 4 }}>
          <label htmlFor="pro-dbz-filter" className="pro-sublabel" style={{ marginTop: 0 }}>
            GPU Core Filter
          </label>
          <span className="mono-val">{minDbz > 0 ? `≥ ${minDbz} dBZ` : 'All'}</span>
        </div>
        <input
          ref={dbzSliderRef}
          id="pro-dbz-filter"
          name="gpu-core-filter-dbz"
          type="range"
          className="baric-range"
          min={0}
          max={50}
          step={5}
          value={minDbz}
          aria-valuetext={minDbz > 0 ? `${minDbz} dBZ minimum` : 'Off, showing all precipitation'}
          onChange={(e) => onChangeMinDbz(Number(e.target.value))}
        />
      </div>

      {/* Global & GOES Satellite */}
      <div className="pro-section">
        <div className="pro-section-head">
          <span className="pro-section-title">
            <Cloud size={14} aria-hidden="true" />
            Global &amp; GOES Satellite
          </span>
          {overlays.satellite !== 'off' && (
            <span className="micro-badge">
              {SATELLITE_LAYERS[overlays.satellite].chipLabel} · Synced
            </span>
          )}
        </div>
        <div
          className="sat-mode-grid"
          role="radiogroup"
          aria-label="Satellite cloud band"
          onKeyDown={handleRadioGroupKeyDown}
        >
          {(
            [
              ['off', 'Off'],
              ['clouds', 'Clouds'],
              ['ir', 'Enh IR'],
              ['geocolor', 'GeoColor'],
              ['vis', 'Visible'],
              ['wv', 'Water Vapor'],
            ] as Array<[SatelliteMode, string]>
          ).map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              role="radio"
              aria-checked={overlays.satellite === val}
              className={`seg-btn ${overlays.satellite === val ? 'is-active' : ''}`}
              title={val === 'off' ? 'Hide satellite clouds' : SATELLITE_LAYERS[val].description}
              onClick={() => onUpdateOverlays({ satellite: val })}
            >
              {lbl}
            </button>
          ))}
        </div>
        <div className="sat-pro-group">
          <span className="sat-pro-label">Pro Meteorologist RGBs</span>
          <div
            className="sat-mode-grid sat-mode-grid-2"
            role="radiogroup"
            aria-label="Pro satellite RGB composites"
            onKeyDown={handleRadioGroupKeyDown}
          >
            {(
              [
                ['night-fog', 'Night Fog'],
                ['convection', 'Convection'],
                ['fire', 'Fire / Smoke'],
                ['airmass', 'Air Mass'],
              ] as Array<[SatelliteMode, string]>
            ).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                role="radio"
                aria-checked={overlays.satellite === val}
                className={`seg-btn ${overlays.satellite === val ? 'is-active' : ''}`}
                title={SATELLITE_LAYERS[val as Exclude<SatelliteMode, 'off'>].description}
                onClick={() => onUpdateOverlays({ satellite: val })}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
        {overlays.satellite !== 'off' && (
          <p className="sat-mode-desc">{SATELLITE_LAYERS[overlays.satellite].description}</p>
        )}
      </div>

      {/* Severe & Station Overlays */}
      <div className="pro-section">
        <div className="pro-section-head">
          <span className="pro-section-title">
            <Layers size={14} aria-hidden="true" />
            Overlays
          </span>
        </div>
        <div className="overlay-toggles">
          <button
            type="button"
            className={`overlay-chip ${overlays.stormTracks ? 'is-on' : ''}`}
            onClick={() => onUpdateOverlays({ stormTracks: !overlays.stormTracks })}
            aria-pressed={overlays.stormTracks}
            title="Live NEXRAD storm cell tracks (+15m–45m), hail cores, Mesocyclones & TVS (T)"
          >
            <Compass size={13} aria-hidden="true" /> Storm Tracks
            {overlays.stormTracks && stormSevereCount > 0 && (
              <span className="overlay-chip-badge">{stormSevereCount}</span>
            )}
          </button>
          <button
            type="button"
            className={`overlay-chip is-lightning ${overlays.lightning ? 'is-on' : ''}`}
            onClick={() => onUpdateOverlays({ lightning: !overlays.lightning })}
            aria-pressed={overlays.lightning}
            title="Live GOES-19 / GOES-18 GLM Lightning Flash Extent Density (L)"
          >
            <Zap size={13} aria-hidden="true" /> GLM Lightning
          </button>
          <button
            type="button"
            className={`overlay-chip ${overlays.nwsAlerts ? 'is-on' : ''}`}
            onClick={() => onUpdateOverlays({ nwsAlerts: !overlays.nwsAlerts })}
            aria-pressed={overlays.nwsAlerts}
          >
            <AlertTriangle size={13} aria-hidden="true" /> NWS Warnings
          </button>
          <button
            type="button"
            className={`overlay-chip ${overlays.spcOutlook ? 'is-on' : ''}`}
            onClick={() => onUpdateOverlays({ spcOutlook: !overlays.spcOutlook })}
            aria-pressed={overlays.spcOutlook}
          >
            <Flame size={13} aria-hidden="true" /> SPC Day 1
          </button>
          <button
            type="button"
            className={`overlay-chip ${overlays.stormReports ? 'is-on' : ''}`}
            onClick={() => onUpdateOverlays({ stormReports: !overlays.stormReports })}
            aria-pressed={overlays.stormReports}
          >
            <Target size={13} aria-hidden="true" /> Storm Reports
          </button>
          <button
            type="button"
            className={`overlay-chip ${overlays.radarDomes ? 'is-on' : ''}`}
            onClick={() => onUpdateOverlays({ radarDomes: !overlays.radarDomes })}
            aria-pressed={overlays.radarDomes}
          >
            <Radio size={13} aria-hidden="true" /> Radar Domes
          </button>
          <button
            type="button"
            className={`overlay-chip ${overlays.rangeRings ? 'is-on' : ''}`}
            onClick={() => onUpdateOverlays({ rangeRings: !overlays.rangeRings })}
            aria-pressed={overlays.rangeRings}
          >
            <Radar size={13} aria-hidden="true" /> Range Rings
          </button>
        </div>
      </div>

      {/* Color Table */}
      <div className="pro-section">
        <div className="pro-section-head">
          <span className="pro-section-title">Color Table</span>
        </div>
        <div className="palette-grid">
          {(Object.keys(RADAR_PALETTES) as PaletteId[]).map((pid) => {
            const p = RADAR_PALETTES[pid];
            return (
              <button
                key={pid}
                type="button"
                className={`palette-card ${palette === pid ? 'is-active' : ''}`}
                aria-pressed={palette === pid}
                onClick={() => onChangePalette(pid)}
              >
                <span
                  className="palette-swatch"
                  style={{ background: buildGradientCss(p.rainStops, 0, 75) }}
                />
                <span className="palette-name">{p.name}</span>
              </button>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
