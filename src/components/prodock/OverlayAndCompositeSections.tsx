import { useEffect, useRef } from 'react';
import {
  Activity,
  AlertTriangle,
  Cloud,
  CloudRain,
  Compass,
  Flame,
  Layers,
  Mountain,
  Plane,
  Radar,
  Radio,
  Ruler,
  Snowflake,
  Sparkles,
  Sun,
  Target,
  Thermometer,
  Waves,
  Wind,
  Zap,
} from 'lucide-react';
import { RADAR_PALETTES, buildGradientCss } from '../../data/palettes';
import { SATELLITE_LAYERS } from '../../providers/overlayMeta';
import { handleRadioGroupKeyDown } from '../../utils/a11y';
import type {
  AirQualityMode,
  CompositeMode,
  OverlayState,
  PaletteId,
  PrecipAccumMode,
  SatelliteMode,
  WindAltitude,
} from '../../types/radar';
import { COMPOSITE_OPTIONS } from './proDockUtils';

interface OverlayAndCompositeSectionsProps {
  compositeMode: CompositeMode;
  onChangeCompositeMode: (m: CompositeMode) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  overlays: OverlayState;
  onUpdateOverlays: (patch: Partial<OverlayState>) => void;
  stormSevereCount: number;
  windEnabled: boolean;
  onToggleWind: () => void;
  windAltitude: WindAltitude;
  onChangeWindAltitude: (alt: WindAltitude) => void;
  isobarsEnabled: boolean;
  onToggleIsobars: () => void;
  frontsEnabled: boolean;
  onToggleFronts: () => void;
  metarsEnabled: boolean;
  onToggleMetars: () => void;
  snotelEnabled: boolean;
  onToggleSnotel: () => void;
  airQualityMode: AirQualityMode;
  onCycleAirQuality: () => void;
  precipAccumMode: PrecipAccumMode;
  onCyclePrecipAccum: () => void;
  tropicalEnabled: boolean;
  onToggleTropical: () => void;
  tempEnabled: boolean;
  onToggleTemp: () => void;
  wavesEnabled: boolean;
  onToggleWaves: () => void;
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
}

const WIND_ALT_OPTIONS: Array<[WindAltitude, string]> = [
  ['10m', 'SFC'],
  ['850hPa', '850'],
  ['250hPa', 'Jet'],
  ['stacked', 'Shear'],
];

const SATELLITE_PRIMARY_OPTIONS: Array<[SatelliteMode, string]> = [
  ['off', 'Off'],
  ['clouds', 'Clouds'],
  ['ir', 'Enh IR'],
  ['geocolor', 'GeoColor'],
  ['vis', 'Visible'],
  ['wv', 'Water Vapor'],
];

const SATELLITE_RGB_OPTIONS: Array<[Exclude<SatelliteMode, 'off'>, string]> = [
  ['night-fog', 'Night Fog'],
  ['convection', 'Convection'],
  ['fire', 'Fire / Smoke'],
  ['airmass', 'Air Mass'],
];

function OverlayToggleChip(props: {
  active: boolean;
  onClick: () => void;
  variant?: string;
  title?: string;
  children: React.ReactNode;
}) {
  const { active, onClick, variant, title, children } = props;
  const cls = `overlay-chip${variant ? ` ${variant}` : ''}${active ? ' is-on' : ''}`;
  return (
    <button type="button" className={cls} onClick={onClick} aria-pressed={active} title={title}>
      {children}
    </button>
  );
}

function WindAndShadersSection(props: {
  windEnabled: boolean;
  onToggleWind: () => void;
  windAltitude: WindAltitude;
  onChangeWindAltitude: (alt: WindAltitude) => void;
  isobarsEnabled: boolean;
  onToggleIsobars: () => void;
  frontsEnabled: boolean;
  onToggleFronts: () => void;
  metarsEnabled: boolean;
  onToggleMetars: () => void;
  snotelEnabled: boolean;
  onToggleSnotel: () => void;
  airQualityMode: AirQualityMode;
  onCycleAirQuality: () => void;
  precipAccumMode: PrecipAccumMode;
  onCyclePrecipAccum: () => void;
  tropicalEnabled: boolean;
  onToggleTropical: () => void;
  tempEnabled: boolean;
  onToggleTemp: () => void;
  wavesEnabled: boolean;
  onToggleWaves: () => void;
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
}) {
  const {
    windEnabled,
    onToggleWind,
    windAltitude,
    onChangeWindAltitude,
    isobarsEnabled,
    onToggleIsobars,
    frontsEnabled,
    onToggleFronts,
    metarsEnabled,
    onToggleMetars,
    snotelEnabled,
    onToggleSnotel,
    airQualityMode,
    onCycleAirQuality,
    precipAccumMode,
    onCyclePrecipAccum,
    tropicalEnabled,
    onToggleTropical,
    tempEnabled,
    onToggleTemp,
    wavesEnabled,
    onToggleWaves,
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
  } = props;

  const dbzSliderRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = dbzSliderRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '0');
    el.style.setProperty('--attr-max', '50');
    el.style.setProperty('--control-value', String(minDbz));
  }, [minDbz]);

  return (
    <div className="pro-section">
      <div className="pro-section-head">
        <span className="pro-section-title">
          <Wind size={14} aria-hidden="true" />
          Wind, Pressure &amp; Shaders
        </span>
      </div>

      <div className="overlay-toggles">
        <OverlayToggleChip active={windEnabled} onClick={onToggleWind}>
          <Wind size={13} aria-hidden="true" /> Wind Flow
        </OverlayToggleChip>
        <OverlayToggleChip
          active={tempEnabled}
          onClick={onToggleTemp}
          variant="is-temp"
          title="Live 2 m Surface Temperature Gradient & local microclimate labels (E)"
        >
          <Thermometer size={13} aria-hidden="true" /> Temp
        </OverlayToggleChip>
        <OverlayToggleChip active={isobarsEnabled} onClick={onToggleIsobars}>
          Isobars (H/L)
        </OverlayToggleChip>
        <OverlayToggleChip
          active={frontsEnabled}
          onClick={onToggleFronts}
          variant="is-fronts"
          title="NOAA WPC analyzed Cold, Warm, Stationary & Occluded Fronts plus Troughs (G)"
        >
          <Activity size={13} aria-hidden="true" /> Fronts
        </OverlayToggleChip>
        <OverlayToggleChip
          active={metarsEnabled}
          onClick={onToggleMetars}
          variant="is-metars"
          title="Global live airport METAR stations colored by VFR / MVFR / IFR / LIFR flight category (K)"
        >
          <Plane size={13} aria-hidden="true" /> METARs
        </OverlayToggleChip>
        <OverlayToggleChip
          active={airQualityMode !== 'off'}
          onClick={onCycleAirQuality}
          variant="is-aqi"
          title="Cycle Global US AQI + Wildfire Smoke Plumes, UV Index, or Off (Q)"
        >
          <Sun size={13} aria-hidden="true" />{' '}
          {airQualityMode === 'uv' ? 'UV Index' : 'AQI · Smoke'}
        </OverlayToggleChip>
        <OverlayToggleChip
          active={precipAccumMode !== 'off'}
          onClick={onCyclePrecipAccum}
          variant="is-waves"
          title="Cycle 72h Snow/Ice/QPF Forecasts (NOAA NDFD/WPC + Global), Past 24h/72h Rain, Ground Snow Depth, or Off (R)"
        >
          {precipAccumMode === 'snow' ||
          precipAccumMode === 'snowFcst' ||
          precipAccumMode === 'iceFcst' ? (
            <Snowflake size={13} aria-hidden="true" />
          ) : (
            <CloudRain size={13} aria-hidden="true" />
          )}{' '}
          {precipAccumMode === 'snowFcst'
            ? '72h Snow'
            : precipAccumMode === 'iceFcst'
              ? '72h Ice'
              : precipAccumMode === 'qpfFcst'
                ? '72h QPF'
                : precipAccumMode === 'qpe72'
                  ? '72h Rain'
                  : precipAccumMode === 'snow'
                    ? 'Snow Depth'
                    : 'Snow · Rain'}
        </OverlayToggleChip>
        <OverlayToggleChip
          active={snotelEnabled}
          onClick={onToggleSnotel}
          variant="is-waves"
          title="Official USDA NRCS SNOTEL live snow depth, SWE & % of 1991–2020 median across Western US & Alaska mountains"
        >
          <Mountain size={13} aria-hidden="true" /> SNOTEL
        </OverlayToggleChip>
        <OverlayToggleChip
          active={tropicalEnabled}
          onClick={onToggleTropical}
          variant="is-fronts"
          title="Active Tropical Cyclones, NOAA NHC 5-day Cones & Global GDACS Cyclones (H)"
        >
          <Compass size={13} aria-hidden="true" /> Tropical
        </OverlayToggleChip>
        <OverlayToggleChip
          active={wavesEnabled}
          onClick={onToggleWaves}
          variant="is-waves"
          title="Live Significant Wave Height & Swell overlay across Global Oceans & Great Lakes (O)"
        >
          <Waves size={13} aria-hidden="true" /> Waves
        </OverlayToggleChip>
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
          tabIndex={-1}
          aria-label="Wind streamline altitude"
          onKeyDown={handleRadioGroupKeyDown}
        >
          {WIND_ALT_OPTIONS.map(([alt, lbl]) => (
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
  );
}

function SatelliteSection(props: {
  satellite: SatelliteMode;
  onUpdateOverlays: (patch: Partial<OverlayState>) => void;
}) {
  const { satellite, onUpdateOverlays } = props;

  return (
    <div className="pro-section">
      <div className="pro-section-head">
        <span className="pro-section-title">
          <Cloud size={14} aria-hidden="true" />
          Global &amp; GOES Satellite
        </span>
        {satellite !== 'off' && (
          <span className="micro-badge">{SATELLITE_LAYERS[satellite].chipLabel} · Synced</span>
        )}
      </div>
      <div
        className="sat-mode-grid"
        role="radiogroup"
        tabIndex={-1}
        aria-label="Satellite cloud band"
        onKeyDown={handleRadioGroupKeyDown}
      >
        {SATELLITE_PRIMARY_OPTIONS.map(([val, lbl]) => (
          <button
            key={val}
            type="button"
            role="radio"
            aria-checked={satellite === val}
            className={`seg-btn ${satellite === val ? 'is-active' : ''}`}
            title={val === 'off' ? 'Hide satellite clouds' : SATELLITE_LAYERS[val].description}
            onClick={() => onUpdateOverlays({ satellite: val })}
          >
            {lbl}
          </button>
        ))}
      </div>
      <div className="sat-pro-group">
        <span className="sat-pro-label">Meteorologist RGBs</span>
        <div
          className="sat-mode-grid sat-mode-grid-2"
          role="radiogroup"
          tabIndex={-1}
          aria-label="Meteorologist satellite RGB composites"
          onKeyDown={handleRadioGroupKeyDown}
        >
          {SATELLITE_RGB_OPTIONS.map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              role="radio"
              aria-checked={satellite === val}
              className={`seg-btn ${satellite === val ? 'is-active' : ''}`}
              title={SATELLITE_LAYERS[val].description}
              onClick={() => onUpdateOverlays({ satellite: val })}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>
      {satellite !== 'off' && (
        <p className="sat-mode-desc">{SATELLITE_LAYERS[satellite].description}</p>
      )}
    </div>
  );
}

export function OverlayAndCompositeSections(props: OverlayAndCompositeSectionsProps) {
  const {
    compositeMode,
    onChangeCompositeMode,
    palette,
    onChangePalette,
    overlays,
    onUpdateOverlays,
    stormSevereCount,
    windEnabled,
    onToggleWind,
    windAltitude,
    onChangeWindAltitude,
    isobarsEnabled,
    onToggleIsobars,
    frontsEnabled,
    onToggleFronts,
    metarsEnabled,
    onToggleMetars,
    snotelEnabled,
    onToggleSnotel,
    airQualityMode,
    onCycleAirQuality,
    precipAccumMode,
    onCyclePrecipAccum,
    tropicalEnabled,
    onToggleTropical,
    tempEnabled,
    onToggleTemp,
    wavesEnabled,
    onToggleWaves,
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
  } = props;

  return (
    <>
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

      <WindAndShadersSection
        windEnabled={windEnabled}
        onToggleWind={onToggleWind}
        windAltitude={windAltitude}
        onChangeWindAltitude={onChangeWindAltitude}
        isobarsEnabled={isobarsEnabled}
        onToggleIsobars={onToggleIsobars}
        frontsEnabled={frontsEnabled}
        onToggleFronts={onToggleFronts}
        metarsEnabled={metarsEnabled}
        onToggleMetars={onToggleMetars}
        snotelEnabled={snotelEnabled}
        onToggleSnotel={onToggleSnotel}
        airQualityMode={airQualityMode}
        onCycleAirQuality={onCycleAirQuality}
        precipAccumMode={precipAccumMode}
        onCyclePrecipAccum={onCyclePrecipAccum}
        tropicalEnabled={tropicalEnabled}
        onToggleTropical={onToggleTropical}
        tempEnabled={tempEnabled}
        onToggleTemp={onToggleTemp}
        wavesEnabled={wavesEnabled}
        onToggleWaves={onToggleWaves}
        measureMode={measureMode}
        onToggleMeasureMode={onToggleMeasureMode}
        futureEnabled={futureEnabled}
        onToggleFuture={onToggleFuture}
        liquidFlow={liquidFlow}
        onToggleLiquidFlow={onToggleLiquidFlow}
        minDbz={minDbz}
        onChangeMinDbz={onChangeMinDbz}
        stormBloom={stormBloom}
        onToggleStormBloom={onToggleStormBloom}
      />

      <SatelliteSection satellite={overlays.satellite} onUpdateOverlays={onUpdateOverlays} />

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
            title="Live WSR-88D SCIT storm tracks (observed past trails + variable 15–60m forecast), hail cores, Mesocyclones & TVS (T)"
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
            title="Live 5-min satellite lightning: NOAA GOES-19/18 GLM + EUMETSAT MTG-LI (L)"
          >
            <Zap size={13} aria-hidden="true" /> Lightning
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
    </>
  );
}
