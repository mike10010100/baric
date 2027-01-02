import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  CloudRain,
  Compass,
  Droplets,
  Mountain,
  Plane,
  Snowflake,
  Sun,
  Thermometer,
  Waves,
  X,
  Zap,
} from 'lucide-react';
import { DarkSkyBanner } from './components/DarkSkyBanner';
import { InstallBanner } from './components/InstallBanner';
import { TelemetryBar } from './components/TelemetryBar';
import { TimelineDock } from './components/TimelineDock';
import { TopBar } from './components/TopBar';
import { detectViewportRegion, getUnifiedAgencySubtitle } from './data/regions';
import { findBestLocalSuperResStation } from './data/stations';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { readSavedLocation, useLocationAndWatchdog } from './hooks/useLocationAndWatchdog';
import { useRadarTimeline } from './hooks/useRadarTimeline';
import { useSingleSiteLevel2 } from './hooks/useSingleSiteLevel2';
import { useThemeAndPreferences } from './hooks/useThemeAndPreferences';
import { useTripAndClip } from './hooks/useTripAndClip';
import { resolveInitialCamera, useUrlHashSync } from './hooks/useUrlHashSync';
import { RadarMap, type CameraCommand, type ZoomCommand } from './map/RadarMap';
import {
  DEWPOINT_GRADIENT_CSS,
  SATELLITE_MODE_ORDER,
  SATELLITE_PRO_MODES,
  TEMP_GRADIENT_CSS,
  WAVE_GRADIENT_CSS,
  resolveTempLegendTicks,
  type ActiveSatelliteMode,
} from './providers/overlayMeta';
import { fetchJmaTargetTimes, fetchRainViewerFrames } from './providers/registry';
import { setSharedStormTracks } from './providers/steeringFlow';
import {
  isForecastAccumMode,
  type AirQualityMode,
  type CompositeMode,
  type CursorTelemetry,
  type ForecastAccumStep,
  type Level2Volume,
  type MetarObservation,
  type OverlayState,
  type PaletteId,
  type PrecipAccumMode,
  RadarStation,
  RegionPreset,
  SatelliteMode,
  SearchResult,
  SingleSiteProduct,
  SnotelObservation,
  StormTracksBundle,
  TdwrProduct,
  TempOverlayField,
  TropicalCyclone,
  TropicalCyclonesBundle,
  UnitPreferences,
  WindAltitude,
} from './types/radar';
import { parseUrlHash, type CameraView, type ParsedUrlState } from './utils/urlState';

function LazyPanel({ show, children }: { show: boolean; children: ReactNode }) {
  return show ? <Suspense fallback={null}>{children}</Suspense> : null;
}

// On-demand panels split out of the cold-load bundle; downloaded only when the user opens them
const LazyProDock = lazy(() =>
  import('./components/ProDock').then((m) => ({ default: m.ProDock })),
);
const LazySplitRadarPane = lazy(() =>
  import('./components/SplitRadarPane').then((m) => ({ default: m.SplitRadarPane })),
);
const LazyCrossSectionPanel = lazy(() =>
  import('./components/CrossSectionPanel').then((m) => ({ default: m.CrossSectionPanel })),
);
const LazyLocationDrawer = lazy(() =>
  import('./components/LocationDrawer').then((m) => ({ default: m.LocationDrawer })),
);
const LazyTripPlannerPanel = lazy(() =>
  import('./components/TripPlannerPanel').then((m) => ({ default: m.TripPlannerPanel })),
);
const LazyStormClipPanel = lazy(() =>
  import('./components/StormClipPanel').then((m) => ({ default: m.StormClipPanel })),
);
const LazyAlertCenterPanel = lazy(() =>
  import('./components/AlertCenterPanel').then((m) => ({ default: m.AlertCenterPanel })),
);
const LazyAlertDialog = lazy(() =>
  import('./components/AlertDialog').then((m) => ({ default: m.AlertDialog })),
);
const LazyTropicalCycloneCard = lazy(() => import('./components/TropicalCycloneCard'));
const LazyStormCellCard = lazy(() =>
  import('./components/StormCellCard').then((m) => ({ default: m.StormCellCard })),
);
const LazyMeasureBar = lazy(() =>
  import('./components/MeasureBar').then((m) => ({ default: m.MeasureBar })),
);

const COMPOSITE_LABELS: Record<CompositeMode, string> = {
  unified: 'Global · Auto Radar + Sat',
  'canada-eccc': 'Canada · ECCC 1 km',
  'na-eccc': 'ECCC N. America · 1 km',
  'us-noaa': 'NOAA OpenGeo · US QC',
  'us-ptype': 'NOAA · Precip Type',
  'us-iem': 'IEM · US NEXRAD N0Q',
  'europe-beta': 'Europe · Multi-Agency Live',
  'japan-jma': 'Japan · JMA 250 m Live',
};

function deriveProStationStatus(
  station: RadarStation,
  tdwrProduct: TdwrProduct,
  level2Volume: Level2Volume | null,
  selectedMoment: SingleSiteProduct,
  secondaryMoment: SingleSiteProduct,
  splitViewActive: boolean,
  selectedElevationDeg: number,
): string {
  if (station.stationType === 'TDWR') {
    return `${station.id} · FAA TDWR ${tdwrProduct === 'bvel' ? 'Velocity' : 'Refl'}`;
  }
  if (!level2Volume) {
    return `${station.id} · NEXRAD L2`;
  }
  const mLabel = selectedMoment === 'RHO' ? 'CC' : selectedMoment;
  const m2Label = secondaryMoment === 'RHO' ? 'CC' : secondaryMoment;
  return splitViewActive
    ? `${station.id} · ${mLabel} | ${m2Label} ${selectedElevationDeg.toFixed(1)}°`
    : `${station.id} · L2 ${mLabel} ${selectedElevationDeg.toFixed(1)}°`;
}

function deriveStatusLabel(params: {
  level2Status: string | null;
  proMode: boolean;
  selectedStation: RadarStation | null;
  tdwrProduct: TdwrProduct;
  level2Volume: Level2Volume | null;
  selectedMoment: SingleSiteProduct;
  secondaryMoment: SingleSiteProduct;
  splitViewActive: boolean;
  selectedElevationDeg: number;
  compositeMode: CompositeMode;
  activeRegionId: string;
  cameraCenter: [number, number];
  cameraZoom: number;
}): string {
  if (params.level2Status) return params.level2Status;
  if (params.proMode && params.selectedStation) {
    return deriveProStationStatus(
      params.selectedStation,
      params.tdwrProduct,
      params.level2Volume,
      params.selectedMoment,
      params.secondaryMoment,
      params.splitViewActive,
      params.selectedElevationDeg,
    );
  }
  if (params.compositeMode === 'unified') {
    return getUnifiedAgencySubtitle(params.cameraCenter, params.cameraZoom, params.activeRegionId);
  }
  return COMPOSITE_LABELS[params.compositeMode];
}

function resolveInitialRegion(initialUrl: ParsedUrlState, initialCamera: CameraView): string {
  if (initialUrl.compositeMode === 'europe-beta') return 'europe';
  if (initialUrl.compositeMode === 'japan-jma') return 'japan';
  return detectViewportRegion(initialCamera.center, initialCamera.zoom);
}

function computeStormSevereCount(bundle: StormTracksBundle | null): number {
  if (!bundle) return 0;
  return bundle.tvsCount + bundle.mesoCount + bundle.hailCount;
}

function buildInitialOverlayState(initialUrl: ParsedUrlState): OverlayState {
  return {
    satellite: initialUrl.satellite ?? 'off',
    nwsAlerts: initialUrl.nwsAlerts ?? true,
    spcOutlook: initialUrl.spcOutlook ?? false,
    stormReports: initialUrl.stormReports ?? false,
    stormTracks: initialUrl.stormTracks ?? false,
    lightning: initialUrl.lightning ?? false,
    radarDomes: initialUrl.radarDomes ?? true,
    rangeRings: initialUrl.rangeRings ?? true,
  };
}

function resolveInitialSatelliteMode(initialUrl: ParsedUrlState): ActiveSatelliteMode {
  return initialUrl.satellite && initialUrl.satellite !== 'off' ? initialUrl.satellite : 'clouds';
}

function computeAppLayoutFlags(params: {
  proMode: boolean;
  proPanelOpen: boolean;
  splitViewActive: boolean;
  basemap: string;
  pointWeather: unknown;
  weatherLoading: boolean;
  weatherError: unknown;
  selectedStormCell: unknown;
  activeAlert: unknown;
  alertCenterOpen: boolean;
  headlineDedupeKey: string | undefined;
  measureMode: boolean;
  tripOpen: boolean;
  tripMinimized: boolean;
  clipOpen: boolean;
  rhiMode: boolean;
  hasOverlayPills: boolean;
}) {
  const hasMobileSheet = Boolean(
    params.pointWeather ||
    params.weatherLoading ||
    params.weatherError ||
    params.selectedStormCell ||
    (params.tripOpen && !params.tripMinimized),
  );
  const showWatchdogBanner = Boolean(params.headlineDedupeKey) && !params.alertCenterOpen;
  const installBannerSuppressed = Boolean(
    hasMobileSheet ||
    params.activeAlert ||
    params.alertCenterOpen ||
    showWatchdogBanner ||
    params.measureMode ||
    params.tripOpen ||
    params.clipOpen ||
    params.splitViewActive ||
    params.rhiMode ||
    params.hasOverlayPills,
  );
  const shellClassName = [
    'baric-shell',
    params.proMode && params.proPanelOpen ? 'has-pro-dock' : '',
    hasMobileSheet ? 'has-mobile-sheet' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const stageClassName = [
    'map-stage',
    params.splitViewActive ? 'is-split' : '',
    params.basemap !== 'vector' ? 'is-space-dark' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return { showWatchdogBanner, installBannerSuppressed, shellClassName, stageClassName };
}

function FrontsLegendPill({ onHide }: { onHide: () => void }) {
  return (
    <div
      className="active-overlay-pill glass-pill is-fronts"
      aria-label="Weather Fronts color legend"
    >
      <Activity size={12} aria-hidden="true" />
      <span className="wave-legend-title">Fronts</span>
      <span className="overlay-swatch-row">
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-line" style={{ background: '#38bdf8' }} />
          Cold
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-line" style={{ background: '#f87171' }} />
          Warm
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-line" style={{ background: '#c084fc' }} />
          Occl
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-line" style={{ background: '#fbbf24' }} />
          Trough
        </span>
      </span>
      <button
        type="button"
        className="overlay-pill-close"
        onClick={onHide}
        aria-label="Hide Weather Fronts overlay"
        title="Hide Fronts (G)"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function MetarsLegendPill({ onHide }: { onHide: () => void }) {
  return (
    <div
      className="active-overlay-pill glass-pill is-metars"
      aria-label="METAR flight category color legend"
    >
      <Plane size={12} aria-hidden="true" />
      <span className="wave-legend-title">METARs</span>
      <span className="overlay-swatch-row">
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#22c55e' }} />
          VFR
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#38bdf8' }} />
          MVFR
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#ef4444' }} />
          IFR
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#e879f9' }} />
          LIFR
        </span>
      </span>
      <button
        type="button"
        className="overlay-pill-close"
        onClick={onHide}
        aria-label="Hide Surface METARs overlay"
        title="Hide METARs (K)"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

const AQI_LEGEND_GRADIENT =
  'linear-gradient(to right, #22c55e 0%, #84cc16 17%, #eab308 33%, #f97316 50%, #ef4444 67%, #a855f7 85%, #be123c 100%)';
const UV_LEGEND_GRADIENT =
  'linear-gradient(to right, #22c55e 0%, #84cc16 20%, #eab308 42%, #f97316 62%, #ef4444 80%, #a855f7 100%)';

function AirQualityLegendPill({
  mode,
  onToggleMode,
  onHide,
}: {
  mode: Exclude<AirQualityMode, 'off'>;
  onToggleMode: () => void;
  onHide: () => void;
}) {
  const isUv = mode === 'uv';
  return (
    <div
      className="active-overlay-pill glass-pill is-aqi"
      aria-label={isUv ? 'UV Index color scale' : 'Air Quality and Smoke color scale'}
    >
      <Sun size={12} aria-hidden="true" />
      <span className="wave-legend-title">{isUv ? 'UV Index' : 'AQI · Smoke'}</span>
      <div className="wave-legend-scale">
        <span
          className="wave-legend-bar"
          style={{ background: isUv ? UV_LEGEND_GRADIENT : AQI_LEGEND_GRADIENT }}
          aria-hidden="true"
        />
        <span className="wave-legend-ticks">
          {isUv ? (
            <>
              <span>0</span>
              <span>3</span>
              <span>6</span>
              <span>8</span>
              <span>11+</span>
            </>
          ) : (
            <>
              <span>0</span>
              <span>50</span>
              <span>100</span>
              <span>150</span>
              <span>250+</span>
            </>
          )}
        </span>
      </div>
      <button
        type="button"
        className="overlay-pill-mode-btn"
        onClick={onToggleMode}
        title={isUv ? 'Switch to US AQI + Wildfire Smoke' : 'Switch to UV Index'}
      >
        {isUv ? 'AQI' : 'UV'}
      </button>
      <button
        type="button"
        className="overlay-pill-close"
        onClick={onHide}
        aria-label="Hide Air Quality and UV overlay"
        title="Hide Air Quality / UV (Q)"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

const QPE_LEGEND_GRADIENT =
  'linear-gradient(to right, #10b981 0%, #06b6d4 18%, #2563eb 40%, #7c3aed 65%, #db2777 85%, #f97316 100%)';
const SNOW_LEGEND_GRADIENT =
  'linear-gradient(to right, #bae6fd 0%, #38bdf8 16%, #3b82f6 35%, #6366f1 58%, #a855f7 80%, #ec4899 100%)';
const ICE_LEGEND_GRADIENT =
  'linear-gradient(to right, #a5f3fc 0%, #38bdf8 22%, #e879f9 48%, #d946ef 74%, #9d174d 100%)';

const OBSERVED_ACCUM_OPTIONS: Array<[Exclude<PrecipAccumMode, 'off'>, string]> = [
  ['qpe24', '24h'],
  ['qpe72', '72h'],
  ['snow', 'Depth'],
];

const FORECAST_ACCUM_OPTIONS: Array<[Exclude<PrecipAccumMode, 'off'>, string]> = [
  ['snowFcst', 'Snow'],
  ['iceFcst', 'Ice'],
  ['qpfFcst', 'QPF'],
];

const ACCUM_TICKS_IMP: Record<
  Exclude<PrecipAccumMode, 'off'>,
  { total: string[]; step6h?: string[] }
> = {
  snowFcst: {
    total: ['1"', '3"', '6"', '12"', '24"+'],
    step6h: ['1"', '3"', '6"', '12"+'],
  },
  iceFcst: {
    total: ['0.1"', '0.25"', '0.5"', '1"+'],
    step6h: ['0.05"', '0.1"', '0.25"', '0.5"+'],
  },
  qpfFcst: {
    total: ['0.25"', '1"', '2"', '4"', '6"+'],
    step6h: ['0.1"', '0.5"', '1"', '2"+'],
  },
  snow: { total: ['1"', '6"', '18"', '36"', '72"+'] },
  qpe72: { total: ['0.1"', '1"', '3"', '6"', '10"+'] },
  qpe24: { total: ['0.1"', '0.5"', '1.5"', '3"', '6"+'] },
};

const ACCUM_TICKS_METRIC: Record<
  Exclude<PrecipAccumMode, 'off'>,
  { total: string[]; step6h?: string[] }
> = {
  snowFcst: {
    total: ['2', '8', '15', '30', '60+ cm'],
    step6h: ['2', '8', '15', '30+ cm'],
  },
  iceFcst: {
    total: ['2', '6', '13', '25+ mm'],
    step6h: ['1', '3', '6', '13+ mm'],
  },
  qpfFcst: {
    total: ['6', '25', '50', '100', '150+ mm'],
    step6h: ['2', '12', '25', '50+ mm'],
  },
  snow: { total: ['2', '15', '45', '90', '180+ cm'] },
  qpe72: { total: ['2', '25', '75', '150', '250+ mm'] },
  qpe24: { total: ['2', '15', '40', '75', '150+ mm'] },
};

function resolveAccumTicks(
  mode: Exclude<PrecipAccumMode, 'off'>,
  step: ForecastAccumStep,
  units: UnitPreferences,
): string[] {
  const table = units.distance === 'mi' ? ACCUM_TICKS_IMP : ACCUM_TICKS_METRIC;
  const entry = table[mode];
  return typeof step === 'number' && entry.step6h ? entry.step6h : entry.total;
}

function resolveAccumMeta(
  mode: Exclude<PrecipAccumMode, 'off'>,
  step: ForecastAccumStep,
): { title: string; gradient: string; isSnowOrIce: boolean } {
  const winTag = step === 'total' ? '72h' : `+${step}–${step + 6}h`;
  if (mode === 'snowFcst') {
    return { title: `Snow Fcst · ${winTag}`, gradient: SNOW_LEGEND_GRADIENT, isSnowOrIce: true };
  }
  if (mode === 'iceFcst') {
    return { title: `Ice Fcst · ${winTag}`, gradient: ICE_LEGEND_GRADIENT, isSnowOrIce: true };
  }
  if (mode === 'qpfFcst') {
    return { title: `QPF Fcst · ${winTag}`, gradient: QPE_LEGEND_GRADIENT, isSnowOrIce: false };
  }
  if (mode === 'snow') {
    return { title: 'Snow Depth', gradient: SNOW_LEGEND_GRADIENT, isSnowOrIce: true };
  }
  return {
    title: mode === 'qpe72' ? '72h Rain' : '24h Rain',
    gradient: QPE_LEGEND_GRADIENT,
    isSnowOrIce: false,
  };
}

function ForecastStepButtons({
  step,
  onChangeStep,
}: {
  step: ForecastAccumStep;
  onChangeStep: (next: ForecastAccumStep) => void;
}) {
  const isTotal = step === 'total';
  const curStep = typeof step === 'number' ? step : 0;
  return (
    <>
      <button
        type="button"
        className={`overlay-pill-mode-btn${isTotal ? ' is-current' : ''}`}
        onClick={() => onChangeStep('total')}
        aria-pressed={isTotal}
        title="72-hour storm total forecast"
      >
        72h
      </button>
      <button
        type="button"
        className="overlay-pill-mode-btn"
        onClick={() => onChangeStep(isTotal ? 66 : Math.max(0, curStep - 6))}
        disabled={!isTotal && curStep <= 0}
        aria-label="Previous 6-hour forecast window"
        title="Previous 6-hour forecast step"
      >
        <ChevronLeft size={11} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={`overlay-pill-mode-btn${!isTotal ? ' is-current' : ''}`}
        onClick={() => onChangeStep(isTotal ? 0 : curStep)}
        aria-pressed={!isTotal}
        title="Step through 6-hour forecast slices (0–72h)"
      >
        {isTotal ? '6h' : `+${curStep}–${curStep + 6}h`}
      </button>
      <button
        type="button"
        className="overlay-pill-mode-btn"
        onClick={() => onChangeStep(isTotal ? 0 : Math.min(66, curStep + 6))}
        disabled={!isTotal && curStep >= 66}
        aria-label="Next 6-hour forecast window"
        title="Next 6-hour forecast step"
      >
        <ChevronRight size={11} aria-hidden="true" />
      </button>
    </>
  );
}

function SnotelLegendPill({ onHide }: { onHide: () => void }) {
  return (
    <div
      className="active-overlay-pill glass-pill is-waves"
      aria-label="USDA SNOTEL snowpack percent of 1991–2020 median scale"
    >
      <Mountain size={12} aria-hidden="true" />
      <span className="wave-legend-title">SNOTEL · % Med</span>
      <span className="overlay-swatch-row">
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#ef4444' }} />
          &lt;50%
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#f97316' }} />
          75%
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#22c55e' }} />
          100%
        </span>
        <span className="overlay-swatch-item">
          <span className="overlay-swatch-dot" style={{ background: '#38bdf8' }} />
          125%+
        </span>
      </span>
      <button
        type="button"
        className="overlay-pill-close"
        onClick={onHide}
        aria-label="Hide USDA SNOTEL snowpack overlay"
        title="Hide SNOTEL Snowpack"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function PrecipAccumLegendPill({
  mode,
  step,
  units,
  snotelEnabled,
  onToggleSnotel,
  onSelectMode,
  onChangeStep,
  onHide,
}: {
  mode: Exclude<PrecipAccumMode, 'off'>;
  step: ForecastAccumStep;
  units: UnitPreferences;
  snotelEnabled: boolean;
  onToggleSnotel: () => void;
  onSelectMode: (m: Exclude<PrecipAccumMode, 'off'>) => void;
  onChangeStep: (s: ForecastAccumStep) => void;
  onHide: () => void;
}) {
  const isFcst = isForecastAccumMode(mode);
  const { title, gradient, isSnowOrIce } = resolveAccumMeta(mode, step);
  const ticks = resolveAccumTicks(mode, step, units);
  const options = isFcst ? FORECAST_ACCUM_OPTIONS : OBSERVED_ACCUM_OPTIONS;
  return (
    <div className="active-overlay-pill glass-pill is-waves" aria-label={`${title} color scale`}>
      {isSnowOrIce ? (
        <Snowflake size={12} aria-hidden="true" />
      ) : (
        <CloudRain size={12} aria-hidden="true" />
      )}
      <span className="wave-legend-title">{title}</span>
      <div className="wave-legend-scale">
        <span className="wave-legend-bar" style={{ background: gradient }} aria-hidden="true" />
        <span className="wave-legend-ticks">
          {ticks.map((t) => (
            <span key={t}>{t}</span>
          ))}
        </span>
      </div>
      {options.map(([id, lbl]) => (
        <button
          key={id}
          type="button"
          className={`overlay-pill-mode-btn${mode === id ? ' is-current' : ''}`}
          onClick={() => onSelectMode(id)}
          aria-pressed={mode === id}
        >
          {lbl}
        </button>
      ))}
      {isFcst && <ForecastStepButtons step={step} onChangeStep={onChangeStep} />}
      <button
        type="button"
        className="overlay-pill-mode-btn"
        onClick={() => onSelectMode(isFcst ? 'qpe24' : 'snowFcst')}
        title={
          isFcst
            ? 'Switch to observed past rain & snow depth'
            : 'Switch to 72h snow, ice & precip forecast maps'
        }
      >
        {isFcst ? 'Past' : 'Fcst'}
      </button>
      {!snotelEnabled && (mode === 'snow' || mode === 'snowFcst') && (
        <button
          type="button"
          className="overlay-pill-mode-btn"
          onClick={onToggleSnotel}
          aria-pressed={false}
          title="Layer official USDA NRCS SNOTEL live snowpack stations on the map"
        >
          SNOTEL
        </button>
      )}
      <button
        type="button"
        className="overlay-pill-close"
        onClick={onHide}
        aria-label="Hide Snow, Ice and Rain Totals overlay"
        title="Hide Snow / Ice / Rain overlay (R)"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function TropicalLegendPill({
  bundle,
  onSelectStorm,
  onHide,
}: {
  bundle: TropicalCyclonesBundle | null;
  onSelectStorm: (storm: TropicalCyclone) => void;
  onHide: () => void;
}) {
  const storms = bundle?.storms ?? [];
  return (
    <div className="active-overlay-pill glass-pill is-fronts" aria-label="Active tropical cyclones">
      <Compass size={12} aria-hidden="true" />
      <span className="wave-legend-title">
        {!bundle
          ? 'Tropical · Syncing…'
          : storms.length === 0
            ? 'Tropical · Quiet (0 active)'
            : `Tropical (${storms.length})`}
      </span>
      {storms.slice(0, 3).map((s) => (
        <button
          key={s.id}
          type="button"
          className="overlay-pill-mode-btn"
          style={{ borderColor: `${s.color}88` }}
          onClick={() => onSelectStorm(s)}
          title={`Fly to ${s.name} (${s.categoryLabel}, ${s.basin})`}
        >
          <span
            className="swatch-dot"
            style={{ background: s.color, marginRight: 4 }}
            aria-hidden="true"
          />
          {s.name}
        </button>
      ))}
      <button
        type="button"
        className="overlay-pill-close"
        onClick={onHide}
        aria-label="Hide Tropical Cyclones overlay"
        title="Hide Tropical Cyclones (H)"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function hasAnyOverlayPillActive(flags: {
  tempEnabled: boolean;
  wavesEnabled: boolean;
  frontsEnabled: boolean;
  metarsEnabled: boolean;
  snotelEnabled: boolean;
  airQualityMode: AirQualityMode;
  precipAccumMode: PrecipAccumMode;
  tropicalEnabled: boolean;
  overlays: Pick<OverlayState, 'stormTracks' | 'lightning'>;
}): boolean {
  return (
    flags.tempEnabled ||
    flags.wavesEnabled ||
    flags.frontsEnabled ||
    flags.metarsEnabled ||
    flags.snotelEnabled ||
    flags.airQualityMode !== 'off' ||
    flags.precipAccumMode !== 'off' ||
    flags.tropicalEnabled ||
    flags.overlays.stormTracks ||
    flags.overlays.lightning
  );
}

const TEMP_PILL_OPTIONS: Array<[TempOverlayField, string]> = [
  ['temp', 'Temp'],
  ['dewpoint', 'Dew Pt'],
];

function TempLegendPill({
  field,
  units,
  onSelectField,
  onHide,
}: {
  field: TempOverlayField;
  units: UnitPreferences;
  onSelectField: (next: TempOverlayField) => void;
  onHide: () => void;
}) {
  const isDew = field === 'dewpoint';
  const ticks = resolveTempLegendTicks(field, units);
  return (
    <div
      className={`active-overlay-pill glass-pill ${isDew ? 'is-dewpoint' : 'is-temp'}`}
      aria-label={isDew ? 'Surface dew point comfort scale' : 'Surface temperature color scale'}
    >
      {isDew ? (
        <Droplets size={12} aria-hidden="true" />
      ) : (
        <Thermometer size={12} aria-hidden="true" />
      )}
      <span className="wave-legend-title">{isDew ? 'Dew Pt' : 'Temp'}</span>
      <div className="wave-legend-scale temp-legend-scale">
        <span
          className="wave-legend-bar"
          style={{ background: isDew ? DEWPOINT_GRADIENT_CSS : TEMP_GRADIENT_CSS }}
          aria-hidden="true"
        />
        <span className="wave-legend-ticks is-positioned">
          {ticks.map((t) => {
            const cls = t.pct <= 0 ? 'is-start' : t.pct >= 100 ? 'is-end' : 'is-mid';
            return (
              <span
                key={t.label}
                className={cls}
                style={cls === 'is-mid' ? { left: `${t.pct}%` } : undefined}
              >
                {t.label}
              </span>
            );
          })}
        </span>
      </div>
      {TEMP_PILL_OPTIONS.map(([id, lbl]) => (
        <button
          key={id}
          type="button"
          className={`overlay-pill-mode-btn${field === id ? ' is-current' : ''}`}
          onClick={() => onSelectField(id)}
          aria-pressed={field === id}
          title={
            id === 'dewpoint'
              ? 'Switch map overlay to 2 m Surface Dew Point (humidity comfort)'
              : 'Switch map overlay to 2 m Surface Air Temperature'
          }
        >
          {lbl}
        </button>
      ))}
      <button
        type="button"
        className="overlay-pill-close"
        onClick={onHide}
        aria-label={isDew ? 'Hide Surface Dew Point overlay' : 'Hide Surface Temperature overlay'}
        title="Hide Surface Temp / Dew Pt (E)"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function ActiveOverlayPills({
  tempEnabled,
  tempField,
  wavesEnabled,
  frontsEnabled,
  metarsEnabled,
  snotelEnabled,
  airQualityMode,
  precipAccumMode,
  forecastAccumStep,
  tropicalEnabled,
  tropicalBundle,
  units,
  overlays,
  stormTracksBundle,
  onSelectTempField,
  onHideTemp,
  onHideWaves,
  onHideFronts,
  onHideMetars,
  onToggleSnotel,
  onHideSnotel,
  onSwapAirQuality,
  onHideAirQuality,
  onSelectPrecipAccum,
  onChangeForecastAccumStep,
  onHidePrecipAccum,
  onSelectTropicalCyclone,
  onHideTropical,
  onHideStormTracks,
  onHideLightning,
}: {
  tempEnabled: boolean;
  tempField: TempOverlayField;
  wavesEnabled: boolean;
  frontsEnabled: boolean;
  metarsEnabled: boolean;
  snotelEnabled: boolean;
  airQualityMode: AirQualityMode;
  precipAccumMode: PrecipAccumMode;
  forecastAccumStep: ForecastAccumStep;
  tropicalEnabled: boolean;
  tropicalBundle: TropicalCyclonesBundle | null;
  units: UnitPreferences;
  overlays: OverlayState;
  stormTracksBundle: StormTracksBundle | null;
  onSelectTempField: (field: TempOverlayField) => void;
  onHideTemp: () => void;
  onHideWaves: () => void;
  onHideFronts: () => void;
  onHideMetars: () => void;
  onToggleSnotel: () => void;
  onHideSnotel: () => void;
  onSwapAirQuality: () => void;
  onHideAirQuality: () => void;
  onSelectPrecipAccum: (m: Exclude<PrecipAccumMode, 'off'>) => void;
  onChangeForecastAccumStep: (s: ForecastAccumStep) => void;
  onHidePrecipAccum: () => void;
  onSelectTropicalCyclone: (storm: TropicalCyclone) => void;
  onHideTropical: () => void;
  onHideStormTracks: () => void;
  onHideLightning: () => void;
}) {
  const anyVisible = hasAnyOverlayPillActive({
    tempEnabled,
    wavesEnabled,
    frontsEnabled,
    metarsEnabled,
    snotelEnabled,
    airQualityMode,
    precipAccumMode,
    tropicalEnabled,
    overlays,
  });
  if (!anyVisible) return null;

  return (
    <div
      className="active-overlay-pills"
      role="region"
      aria-label="Active map overlays and legends"
    >
      {tempEnabled && (
        <TempLegendPill
          field={tempField}
          units={units}
          onSelectField={onSelectTempField}
          onHide={onHideTemp}
        />
      )}
      {wavesEnabled && (
        <div
          className="active-overlay-pill glass-pill is-waves"
          aria-label="Significant wave height color scale"
        >
          <Waves size={12} aria-hidden="true" />
          <span className="wave-legend-title">Waves</span>
          <div className="wave-legend-scale">
            <span
              className="wave-legend-bar"
              style={{ background: WAVE_GRADIENT_CSS }}
              aria-hidden="true"
            />
            <span className="wave-legend-ticks">
              {units.distance === 'mi' ? (
                <>
                  <span>0</span>
                  <span>5</span>
                  <span>10</span>
                  <span>16</span>
                  <span>23+ ft</span>
                </>
              ) : (
                <>
                  <span>0</span>
                  <span>1.5</span>
                  <span>3</span>
                  <span>5</span>
                  <span>7+ m</span>
                </>
              )}
            </span>
          </div>
          <button
            type="button"
            className="overlay-pill-close"
            onClick={onHideWaves}
            aria-label="Hide Marine Wave Height overlay"
            title="Hide Waves (O)"
          >
            <X size={11} aria-hidden="true" />
          </button>
        </div>
      )}
      {frontsEnabled && <FrontsLegendPill onHide={onHideFronts} />}
      {metarsEnabled && <MetarsLegendPill onHide={onHideMetars} />}
      {airQualityMode !== 'off' && (
        <AirQualityLegendPill
          mode={airQualityMode}
          onToggleMode={onSwapAirQuality}
          onHide={onHideAirQuality}
        />
      )}
      {precipAccumMode !== 'off' && (
        <PrecipAccumLegendPill
          mode={precipAccumMode}
          step={forecastAccumStep}
          units={units}
          snotelEnabled={snotelEnabled}
          onToggleSnotel={onToggleSnotel}
          onSelectMode={onSelectPrecipAccum}
          onChangeStep={onChangeForecastAccumStep}
          onHide={onHidePrecipAccum}
        />
      )}
      {snotelEnabled && <SnotelLegendPill onHide={onHideSnotel} />}
      {tropicalEnabled && (
        <TropicalLegendPill
          bundle={tropicalBundle}
          onSelectStorm={onSelectTropicalCyclone}
          onHide={onHideTropical}
        />
      )}
      {overlays.stormTracks && (
        <div className="active-overlay-pill glass-pill">
          <Compass size={12} className="accent" aria-hidden="true" />
          <span>
            Storm Tracks ·{' '}
            {stormTracksBundle
              ? `${stormTracksBundle.cells.length} cell${stormTracksBundle.cells.length === 1 ? '' : 's'}`
              : 'Syncing…'}
          </span>
          <button
            type="button"
            className="overlay-pill-close"
            onClick={onHideStormTracks}
            aria-label="Hide NEXRAD Storm Tracks overlay"
            title="Hide Storm Tracks (T)"
          >
            <X size={11} aria-hidden="true" />
          </button>
        </div>
      )}
      {overlays.lightning && (
        <div className="active-overlay-pill glass-pill is-lightning">
          <Zap size={12} aria-hidden="true" />
          <span>Lightning Live</span>
          <button
            type="button"
            className="overlay-pill-close"
            onClick={onHideLightning}
            aria-label="Hide Live Lightning overlay"
            title="Hide Live Lightning (L)"
          >
            <X size={11} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

interface InitialAppDefaults {
  view3D: boolean;
  terrainExaggeration: number;
  buildings3D: boolean;
  stormRelief3D: boolean;
  estimatedRelief3D: boolean;
  compositeMode: CompositeMode;
  winterPrecip: boolean;
  palette: PaletteId;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  isobarsEnabled: boolean;
  frontsEnabled: boolean;
  metarsEnabled: boolean;
  snotelEnabled: boolean;
  airQualityMode: AirQualityMode;
  precipAccumMode: PrecipAccumMode;
  forecastAccumStep: ForecastAccumStep;
  tropicalEnabled: boolean;
  tempEnabled: boolean;
  tempField: TempOverlayField;
  wavesEnabled: boolean;
  liquidFlow: boolean;
  minDbz: number;
  stormBloom: boolean;
}

const DEFAULT_APP_INIT: InitialAppDefaults = {
  view3D: false,
  terrainExaggeration: 1.35,
  buildings3D: true,
  stormRelief3D: true,
  estimatedRelief3D: false,
  compositeMode: 'unified',
  winterPrecip: true,
  palette: 'atmospheric',
  windEnabled: false,
  windAltitude: '10m',
  isobarsEnabled: false,
  frontsEnabled: false,
  metarsEnabled: false,
  snotelEnabled: false,
  airQualityMode: 'off',
  precipAccumMode: 'off',
  forecastAccumStep: 'total',
  tropicalEnabled: false,
  tempEnabled: false,
  tempField: 'temp',
  wavesEnabled: false,
  liquidFlow: true,
  minDbz: 0,
  stormBloom: false,
};

function resolveActiveSuperResInfo(
  autoHiRes: boolean,
  proMode: boolean,
  compositeMode: CompositeMode,
  cameraCenter: [number, number],
  cameraZoom: number,
  stations: RadarStation[],
) {
  if (
    !autoHiRes ||
    proMode ||
    (compositeMode !== 'unified' && compositeMode !== 'us-noaa') ||
    cameraZoom < 9.0
  ) {
    return null;
  }
  const match = findBestLocalSuperResStation(cameraCenter[1], cameraCenter[0], stations);
  if (!match) return null;
  return {
    stationId: match.station.id,
    resolutionLabel: match.resolutionLabel,
    kind: match.kind,
    loopActive: cameraZoom >= 10.0,
  };
}

function resolveInitialAppDefaults(initialUrl: ParsedUrlState): InitialAppDefaults {
  const result: InitialAppDefaults = { ...DEFAULT_APP_INIT };
  for (const key of Object.keys(DEFAULT_APP_INIT) as Array<keyof InitialAppDefaults>) {
    const val = initialUrl[key];
    if (val !== undefined) {
      (result as unknown as Record<string, unknown>)[key] = val;
    }
  }
  return result;
}

export default function App() {
  const [initialUrl] = useState<ParsedUrlState>(() => parseUrlHash(window.location.hash));
  const [initialSavedLoc] = useState(readSavedLocation);
  const [initialCamera] = useState<CameraView>(() =>
    resolveInitialCamera(initialUrl, initialSavedLoc),
  );
  const [initDefaults] = useState(() => resolveInitialAppDefaults(initialUrl));

  const [cameraCommand, setCameraCommand] = useState<CameraCommand | null>(null);
  const [zoomCommand, setZoomCommand] = useState<ZoomCommand | null>(null);
  const zoomCommandNonceRef = useRef(0);
  const [cameraView, setCameraView] = useState<CameraView>(initialCamera);
  const cameraViewRef = useRef<CameraView>(initialCamera);
  const userInteractedCameraRef = useRef(initialUrl.hasCameraOverride);
  const urlDirtyRef = useRef(initialUrl.hasAnyParam);

  const [view3D, setView3D] = useState<boolean>(initDefaults.view3D);
  const [terrainExaggeration, setTerrainExaggeration] = useState<number>(
    initDefaults.terrainExaggeration,
  );
  const [buildings3D, setBuildings3D] = useState<boolean>(initDefaults.buildings3D);
  const [stormRelief3D, setStormRelief3D] = useState<boolean>(initDefaults.stormRelief3D);
  const [estimatedRelief3D, setEstimatedRelief3D] = useState<boolean>(
    initDefaults.estimatedRelief3D,
  );
  const [compositeMode, setCompositeMode] = useState<CompositeMode>(initDefaults.compositeMode);
  const [winterPrecip, setWinterPrecip] = useState<boolean>(initDefaults.winterPrecip);
  const [palette, setPalette] = useState<PaletteId>(initDefaults.palette);
  const [radarOpacity, setRadarOpacity] = useState(0.85);
  const [cloudOpacity, setCloudOpacity] = useState(1.0);
  const [smoothRadar, setSmoothRadar] = useState(true);
  const [activeRegionId, setActiveRegionId] = useState<string>(() =>
    resolveInitialRegion(initialUrl, initialCamera),
  );

  const [windEnabled, setWindEnabled] = useState<boolean>(initDefaults.windEnabled);
  const [windAltitude, setWindAltitude] = useState<WindAltitude>(initDefaults.windAltitude);
  const [isobarsEnabled, setIsobarsEnabled] = useState<boolean>(initDefaults.isobarsEnabled);
  const [frontsEnabled, setFrontsEnabled] = useState<boolean>(initDefaults.frontsEnabled);
  const [metarsEnabled, setMetarsEnabled] = useState<boolean>(initDefaults.metarsEnabled);
  const [snotelEnabled, setSnotelEnabled] = useState<boolean>(initDefaults.snotelEnabled);
  const [airQualityMode, setAirQualityMode] = useState<AirQualityMode>(initDefaults.airQualityMode);
  const [precipAccumMode, setPrecipAccumMode] = useState<PrecipAccumMode>(
    initDefaults.precipAccumMode,
  );
  const [forecastAccumStep, setForecastAccumStep] = useState<ForecastAccumStep>(
    initDefaults.forecastAccumStep,
  );
  const [tropicalEnabled, setTropicalEnabled] = useState<boolean>(initDefaults.tropicalEnabled);
  const [tropicalBundle, setTropicalBundle] = useState<TropicalCyclonesBundle | null>(null);
  const [selectedTropicalCyclone, setSelectedTropicalCyclone] = useState<TropicalCyclone | null>(
    null,
  );
  const [tempEnabled, setTempEnabled] = useState<boolean>(initDefaults.tempEnabled);
  const [tempField, setTempField] = useState<TempOverlayField>(initDefaults.tempField);
  const [wavesEnabled, setWavesEnabled] = useState<boolean>(initDefaults.wavesEnabled);
  const [liquidFlow, setLiquidFlow] = useState<boolean>(initDefaults.liquidFlow);
  const [minDbz, setMinDbz] = useState<number>(initDefaults.minDbz);
  const [stormBloom, setStormBloom] = useState<boolean>(initDefaults.stormBloom);
  const [overlays, setOverlays] = useState<OverlayState>(() =>
    buildInitialOverlayState(initialUrl),
  );
  const [telemetry, setTelemetry] = useState<CursorTelemetry | null>(null);

  const lastSatModeRef = useRef<ActiveSatelliteMode>(resolveInitialSatelliteMode(initialUrl));
  const pageVisibleRef = useRef(true);

  const markUserInteractedCamera = useCallback(() => {
    userInteractedCameraRef.current = true;
  }, []);
  const markUrlDirty = useCallback(() => {
    urlDirtyRef.current = true;
  }, []);
  const clearTelemetry = useCallback(() => setTelemetry(null), []);
  const resetFilterFx = useCallback(() => {
    setMinDbz(0);
    setStormBloom(false);
  }, []);

  const themePrefs = useThemeAndPreferences(initialUrl.basemap);

  // Cross-domain callback bridges updated in effects to keep hooks strictly acyclic
  const pausePlaybackRef = useRef<() => void>(() => {});
  const clearMeasureRef = useRef<() => void>(() => {});
  const refreshAlertsRef = useRef<() => void>(() => {});
  const refreshStormTracksRef = useRef<() => void>(() => {});
  const isSingleWsrRef = useRef(false);

  const pausePlayback = useCallback(() => pausePlaybackRef.current(), []);
  const clearMeasure = useCallback(() => clearMeasureRef.current(), []);
  const refreshAlerts = useCallback(() => refreshAlertsRef.current(), []);
  const refreshStormTracks = useCallback(() => refreshStormTracksRef.current(), []);

  const {
    futureEnabled,
    frames,
    liveFrameIndex,
    activeFrameIndex,
    setActiveFrameIndex,
    isPlaying,
    setIsPlaying,
    loopPrimed,
    setLoopPrimed,
    canadaLoopPrimed,
    setCanadaLoopPrimed,
    radarQuality,
    setRadarQuality,
    readyFrames,
    setReadyFrames,
    speed,
    handleCycleSpeed,
    timelineLoading,
    lightningBucket,
    satelliteBucket,
    bumpLightningBucket,
    bumpSatelliteBucket,
    refreshLiveFeeds,
    handleToggleFuture,
    handlePrimeLoop,
    primeCompositeLoop,
    handleTogglePlay,
    handleChangeTimelineIndex,
    resetLoopOnModeChange,
  } = useRadarTimeline({
    initialFutureEnabled: initialUrl.futureEnabled,
    lightningEnabled: overlays.lightning,
    satelliteMode: overlays.satellite,
    isSingleWsrRef,
    pageVisibleRef,
    onRefreshAlerts: refreshAlerts,
    onRefreshStormTracks: refreshStormTracks,
    onClearTelemetry: clearTelemetry,
  });

  const {
    stations,
    proMode,
    proPanelOpen,
    setProPanelOpen,
    selectedStation,
    level2Scans,
    level2Volumes,
    level2Volume,
    level2ActiveIndex,
    setLevel2ActiveIndex,
    level2ReadyIndices,
    level2LoadingScanKey,
    level2Status,
    level2Error,
    selectedMoment,
    setSelectedMoment,
    selectedElevationDeg,
    setSelectedElevationDeg,
    splitViewActive,
    setSplitView,
    secondaryMoment,
    setSecondaryMoment,
    stormMotion,
    setStormMotion,
    rhiMode,
    rhiPoints,
    rhiPreview,
    setRhiPreview,
    rhiBaseline,
    rhiMoment,
    setRhiMoment,
    rhiHoverCoord,
    setRhiHoverCoord,
    volumetric3D,
    volCutoffDbz,
    setVolCutoffDbz,
    volExaggeration,
    setVolExaggeration,
    volDensity,
    setVolDensity,
    clearVol3dAutoEnabled3D,
    dualPaneSyncBus,
    tdwrProduct,
    setTdwrProduct,
    isSingleWsr,
    hasLevel2Scans,
    syncWorkerVisibilityPause,
    triggerLevel2Load,
    handleSelectLevel2Index,
    stepLevel2Scan,
    handleSelectStation,
    handleExitPro,
    handleTogglePro,
    handleToggleSplitView,
    handleToggleVolumetric3D,
    handleToggleRhi,
    resetRhiState,
    handleAutoSliceCore,
    handleRhiClick,
    handleResetStormMotionAuto,
  } = useSingleSiteLevel2({
    initialUrl,
    pageVisibleRef,
    onPausePlayback: pausePlayback,
    onClearTelemetry: clearTelemetry,
    onResetFilterFx: resetFilterFx,
    onSetView3D: setView3D,
    onClearMeasure: clearMeasure,
    onFlyToCamera: setCameraCommand,
    onMarkUrlDirty: markUrlDirty,
    onUserInteractedCamera: markUserInteractedCamera,
  });

  const {
    userLocation,
    locating,
    selectedPin,
    selectedPinTargetTimeMs,
    savedLocations,
    alertsList,
    alertsGeoJson,
    spcGeoJson,
    lsrGeoJson,
    stormTracksBundle,
    selectedStormCell,
    selectedBuoy,
    selectedMetar,
    selectedSnotel,
    pointWeather,
    weatherLoading,
    weatherError,
    activeAlert,
    setActiveAlert,
    alertRules,
    alertCenterOpen,
    setAlertCenterOpen,
    watchedStatuses,
    watchdogChecking,
    alertLog,
    pointAlerts,
    pointPrecipEta,
    isCurrentPinSaved,
    watchedPlaces,
    personalAlertsCount,
    headlineWatchdog,
    regionAlertsCount,
    refreshAlerts: locationRefreshAlerts,
    refreshStormTracks: locationRefreshStormTracks,
    inspectPoint,
    closeLocationInspector,
    handleSelectStormCell,
    handleLocateMe,
    handleToggleSaveCurrentPin,
    handleSelectSavedLocation,
    handleRemoveSavedLocation,
    handleAddWatchedPlace,
    handleUpdateAlertRules,
    handleToggleMutePlace,
    handleDismissWatchdogAlert,
    handleClearAlertLog,
    handleCloseAlertCenter,
    handleRefreshWatchdogNow,
    handleFlyToWatchedPlace,
  } = useLocationAndWatchdog({
    initialSavedLoc,
    initialPin: initialUrl.pin,
    stations,
    proMode,
    spcOutlookEnabled: overlays.spcOutlook,
    stormReportsEnabled: overlays.stormReports,
    stormTracksEnabled: overlays.stormTracks,
    frames,
    cameraZoom: cameraView.zoom,
    cameraViewRef,
    winterPrecip,
    lightningBucket,
    units: themePrefs.units,
    activeRegionId,
    pageVisibleRef,
    userInteractedCameraRef,
    onFlyToCamera: setCameraCommand,
    onMarkUrlDirty: markUrlDirty,
    onUserInteractedCamera: markUserInteractedCamera,
  });

  const handleStartPlaybackWithPrime = useCallback(() => {
    primeCompositeLoop();
    setIsPlaying(true);
  }, [primeCompositeLoop, setIsPlaying]);

  const tripClip = useTripAndClip({
    userLocation,
    alertsList,
    units: themePrefs.units,
    cameraViewRef,
    frames,
    activeFrameIndex,
    isSingleWsr,
    selectedStation,
    selectedMoment,
    selectedElevationDeg,
    view3D,
    satelliteMode: overlays.satellite,
    windEnabled,
    tempEnabled,
    tempField,
    wavesEnabled,
    resolvedTheme: themePrefs.resolvedTheme,
    onCloseLocationInspector: () => {
      setSelectedTropicalCyclone(null);
      closeLocationInspector();
    },
    onInspectPoint: inspectPoint,
    onFlyToCamera: setCameraCommand,
    onUserInteractedCamera: markUserInteractedCamera,
    onSetView3D: setView3D,
    onStartPlaybackWithPrime: handleStartPlaybackWithPrime,
  });

  const { clearMeasure: tripClearMeasure } = tripClip;

  useEffect(() => {
    pausePlaybackRef.current = () => setIsPlaying(false);
    clearMeasureRef.current = tripClearMeasure;
    refreshAlertsRef.current = locationRefreshAlerts;
    refreshStormTracksRef.current = locationRefreshStormTracks;
    isSingleWsrRef.current = isSingleWsr;
  }, [
    setIsPlaying,
    tripClearMeasure,
    locationRefreshAlerts,
    locationRefreshStormTracks,
    isSingleWsr,
  ]);

  useEffect(() => {
    setSharedStormTracks(stormTracksBundle);
  }, [stormTracksBundle]);

  useEffect(() => {
    if (!tropicalEnabled) return undefined;
    const ctrl = new AbortController();
    void import('./providers/tropicalCyclones')
      .then(({ fetchTropicalCyclonesBundle }) => fetchTropicalCyclonesBundle(ctrl.signal))
      .then((bundle) => {
        if (!ctrl.signal.aborted) setTropicalBundle(bundle);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [tropicalEnabled]);

  // Battery-friendly visibility tracking
  useEffect(() => {
    const onVis = () => {
      pageVisibleRef.current = !document.hidden;
      syncWorkerVisibilityPause(document.hidden);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [syncWorkerVisibilityPause]);

  // Auto-track active region & warm regional manifests when panning/zooming in unified mode
  const handleCameraMoved = useCallback(
    (next: CameraView) => {
      if (compositeMode !== 'unified') return;
      const detected = detectViewportRegion(next.center, next.zoom);
      setActiveRegionId((prev) => (prev === detected ? prev : detected));
      if (detected === 'japan') {
        void fetchJmaTargetTimes();
      }
    },
    [compositeMode],
  );

  const shareParams = useMemo(
    () => ({
      basemap: themePrefs.basemap,
      view3D,
      terrainExaggeration,
      buildings3D,
      stormRelief3D,
      estimatedRelief3D,
      proMode,
      windEnabled,
      windAltitude,
      isobarsEnabled,
      frontsEnabled,
      metarsEnabled,
      snotelEnabled,
      airQualityMode,
      precipAccumMode,
      forecastAccumStep,
      tropicalEnabled,
      tempEnabled,
      tempField,
      wavesEnabled,
      futureEnabled,
      overlays,
      compositeMode,
      winterPrecip,
      palette,
      minDbz,
      stormBloom,
      liquidFlow,
      selectedStationId: selectedStation?.id ?? null,
      selectedStationType: selectedStation?.stationType ?? null,
      selectedMoment,
      selectedElevationDeg,
      splitView: splitViewActive,
      secondaryMoment,
      volumetric3D: isSingleWsr && volumetric3D,
      volCutoffDbz,
      volExaggeration,
      volDensity,
      tdwrProduct,
      selectedPin,
    }),
    [
      themePrefs.basemap,
      view3D,
      terrainExaggeration,
      buildings3D,
      stormRelief3D,
      estimatedRelief3D,
      proMode,
      windEnabled,
      windAltitude,
      isobarsEnabled,
      frontsEnabled,
      metarsEnabled,
      snotelEnabled,
      airQualityMode,
      precipAccumMode,
      forecastAccumStep,
      tropicalEnabled,
      tempEnabled,
      tempField,
      wavesEnabled,
      futureEnabled,
      overlays,
      compositeMode,
      winterPrecip,
      palette,
      minDbz,
      stormBloom,
      liquidFlow,
      selectedStation,
      selectedMoment,
      selectedElevationDeg,
      splitViewActive,
      secondaryMoment,
      isSingleWsr,
      volumetric3D,
      volCutoffDbz,
      volExaggeration,
      volDensity,
      tdwrProduct,
      selectedPin,
    ],
  );

  const urlSync = useUrlHashSync({
    cameraView,
    setCameraView,
    cameraViewRef,
    userInteractedCameraRef,
    urlDirtyRef,
    shareParams,
    onCameraMoved: handleCameraMoved,
  });

  // Overlay & control handlers
  const handleCycleTerrainExaggeration = useCallback(() => {
    setView3D(true);
    setTerrainExaggeration((cur) => (cur < 1.2 ? 1.35 : cur < 1.9 ? 2.2 : 1.0));
  }, []);

  const handleCycleWindAltitude = useCallback(() => {
    setWindAltitude((cur) => {
      const next: WindAltitude =
        cur === '10m'
          ? '850hPa'
          : cur === '850hPa'
            ? '250hPa'
            : cur === '250hPa'
              ? 'stacked'
              : '10m';
      if (next === 'stacked') setView3D(true);
      return next;
    });
  }, []);

  const handleChangeWindAltitude = useCallback((alt: WindAltitude) => {
    setWindAltitude(alt);
    if (alt === 'stacked') setView3D(true);
  }, []);

  const handleChangeSatelliteMode = useCallback(
    (mode: SatelliteMode) => {
      if (mode !== 'off') {
        lastSatModeRef.current = mode;
        bumpSatelliteBucket();
      }
      setOverlays((o) => ({ ...o, satellite: mode }));
    },
    [bumpSatelliteBucket],
  );

  const handleToggleClouds = useCallback(() => {
    setOverlays((o) => {
      const nextSat = o.satellite === 'off' ? lastSatModeRef.current : 'off';
      if (nextSat !== 'off') bumpSatelliteBucket();
      return { ...o, satellite: nextSat };
    });
  }, [bumpSatelliteBucket]);

  const handleCycleSatelliteMode = useCallback(() => {
    setOverlays((o) => {
      bumpSatelliteBucket();
      if (o.satellite === 'off') {
        return { ...o, satellite: lastSatModeRef.current };
      }
      const order = proMode
        ? [...SATELLITE_MODE_ORDER, ...SATELLITE_PRO_MODES]
        : SATELLITE_MODE_ORDER;
      const idx = order.indexOf(o.satellite);
      const next = order[(idx + 1 + order.length) % order.length];
      lastSatModeRef.current = next;
      return { ...o, satellite: next };
    });
  }, [proMode, bumpSatelliteBucket]);

  const handleCycleAirQuality = useCallback(() => {
    setAirQualityMode((cur) => (cur === 'off' ? 'aqi' : cur === 'aqi' ? 'uv' : 'off'));
  }, []);

  const handleCyclePrecipAccum = useCallback(() => {
    const order: PrecipAccumMode[] = [
      'off',
      'snowFcst',
      'iceFcst',
      'qpfFcst',
      'qpe24',
      'qpe72',
      'snow',
    ];
    setPrecipAccumMode((cur) => order[(order.indexOf(cur) + 1) % order.length]);
  }, []);

  const handleChangeTripDepartOffsetHours = useCallback(
    (hours: number) => {
      tripClip.setTripDepartOffsetHours(hours);
      if (isForecastAccumMode(precipAccumMode) && typeof forecastAccumStep === 'number') {
        setForecastAccumStep(Math.min(66, Math.floor(Math.max(0, hours) / 6) * 6));
      }
    },
    [tripClip, precipAccumMode, forecastAccumStep],
  );

  const handleToggleTropical = useCallback(() => {
    setTropicalEnabled((v) => {
      if (v) setSelectedTropicalCyclone(null);
      return !v;
    });
  }, []);

  const handleFocusTropicalCyclone = useCallback(
    (storm: TropicalCyclone) => {
      markUserInteractedCamera();
      closeLocationInspector();
      setSelectedTropicalCyclone(storm);
      setCameraCommand({
        center: [storm.lon, storm.lat],
        zoom: 5.2,
        nonce: Date.now(),
      });
    },
    [closeLocationInspector, markUserInteractedCamera],
  );

  const handleToggleStormTracks = useCallback(() => {
    setOverlays((o) => ({ ...o, stormTracks: !o.stormTracks }));
  }, []);

  const handleToggleLightning = useCallback(() => {
    setOverlays((o) => {
      const next = !o.lightning;
      if (next) bumpLightningBucket();
      return { ...o, lightning: next };
    });
  }, [bumpLightningBucket]);

  const handleUpdateOverlays = useCallback(
    (patch: Partial<OverlayState>) => {
      if (patch.satellite && patch.satellite !== 'off') {
        lastSatModeRef.current = patch.satellite;
        bumpSatelliteBucket();
      }
      if (patch.lightning) {
        bumpLightningBucket();
      }
      setOverlays((o) => ({ ...o, ...patch }));
    },
    [bumpLightningBucket, bumpSatelliteBucket],
  );

  const handleChangeCompositeMode = useCallback(
    (m: CompositeMode) => {
      setCompositeMode(m);
      resetLoopOnModeChange();
      if (m === 'europe-beta') {
        setActiveRegionId('europe');
        setCameraCommand({ center: [10.5, 52.8], zoom: 4.35, nonce: Date.now() });
      } else if (m === 'japan-jma') {
        setActiveRegionId('japan');
        void fetchJmaTargetTimes();
        setCameraCommand({ center: [137.5, 36.2], zoom: 5.1, nonce: Date.now() });
      } else if (m === 'unified') {
        const detected = detectViewportRegion(
          cameraViewRef.current.center,
          cameraViewRef.current.zoom,
        );
        setActiveRegionId(detected);
      }
    },
    [resetLoopOnModeChange],
  );

  const handleSelectRegion = useCallback(
    (region: RegionPreset) => {
      markUserInteractedCamera();
      markUrlDirty();
      setActiveRegionId(region.id);
      setTelemetry(null);
      if (region.id === 'japan' || region.id === 'global') {
        void fetchJmaTargetTimes();
      }
      if (region.id === 'europe' || region.id === 'global') {
        void fetchRainViewerFrames();
      }
      if (region.suggestedComposite && region.suggestedComposite !== compositeMode) {
        setCompositeMode(region.suggestedComposite);
        resetLoopOnModeChange();
      }
      setCameraCommand({ center: region.center, zoom: region.zoom, nonce: Date.now() });
    },
    [compositeMode, markUrlDirty, markUserInteractedCamera, resetLoopOnModeChange],
  );

  const handleSelectSearchResult = useCallback(
    (result: SearchResult) => {
      markUserInteractedCamera();
      if (result.kind === 'station' && result.station) {
        handleSelectStation(result.station);
        return;
      }
      setCameraCommand({
        center: [result.lon, result.lat],
        zoom: 7.4,
        nonce: Date.now(),
        bottomSheetPadding: true,
      });
      inspectPoint(
        result.lat,
        result.lon,
        result.subtitle ? `${result.title}, ${result.subtitle}` : result.title,
      );
    },
    [handleSelectStation, inspectPoint, markUserInteractedCamera],
  );

  const handleStepCompositeFrame = useCallback(
    (delta: -1 | 1) => {
      setIsPlaying(false);
      setLoopPrimed(true);
      setCanadaLoopPrimed(true);
      const len = frames.length;
      setActiveFrameIndex((idx) => {
        if (delta < 0) return idx <= 0 ? Math.max(0, len - 1) : idx - 1;
        return idx >= len - 1 ? 0 : idx + 1;
      });
    },
    [frames.length, setActiveFrameIndex, setCanadaLoopPrimed, setIsPlaying, setLoopPrimed],
  );

  const handleMapClick = useCallback(
    (lat: number, lon: number) => {
      if (tripClip.clipRecording) return;
      tripClip.dismissTripAndClip();
      inspectPoint(lat, lon);
    },
    [inspectPoint, tripClip],
  );

  const handleSelectBuoy = useCallback(
    (
      buoy: { lat: number; lon: number; id: string } & Parameters<typeof inspectPoint>[3] & object,
    ) => {
      if (tripClip.clipRecording) return;
      tripClip.dismissTripAndClip();
      inspectPoint(buoy.lat, buoy.lon, `NOAA Buoy ${buoy.id}`, buoy);
    },
    [inspectPoint, tripClip],
  );

  const handleSelectMetar = useCallback(
    (metar: MetarObservation) => {
      if (tripClip.clipRecording) return;
      tripClip.dismissTripAndClip();
      inspectPoint(metar.lat, metar.lon, `METAR ${metar.id}`, null, metar);
    },
    [inspectPoint, tripClip],
  );

  const handleSelectSnotel = useCallback(
    (obs: SnotelObservation) => {
      if (tripClip.clipRecording) return;
      tripClip.dismissTripAndClip();
      inspectPoint(obs.lat, obs.lon, `${obs.name}, ${obs.state}`, null, null, null, obs);
    },
    [inspectPoint, tripClip],
  );

  const handleSelectScanKey = useCallback(
    (key: string) => {
      const idx = level2Scans.findIndex((s) => s.key === key);
      if (idx >= 0) {
        handleSelectLevel2Index(idx);
      } else if (selectedStation) {
        triggerLevel2Load(selectedStation.id, key, Object.keys(level2Volumes));
      }
    },
    [handleSelectLevel2Index, level2Scans, level2Volumes, selectedStation, triggerLevel2Load],
  );

  const handleRefreshTimeline = useCallback(() => {
    if (isSingleWsr && selectedStation) {
      triggerLevel2Load(selectedStation.id, undefined, Object.keys(level2Volumes));
    } else {
      void refreshLiveFeeds(true);
    }
  }, [isSingleWsr, level2Volumes, refreshLiveFeeds, selectedStation, triggerLevel2Load]);

  const handleSelectHeadlineWatchdog = useCallback(() => {
    if (!headlineWatchdog) return;
    if (headlineWatchdog.alert.officialAlert) {
      setActiveAlert(headlineWatchdog.alert.officialAlert);
    } else {
      handleFlyToWatchedPlace(
        headlineWatchdog.alert.lat,
        headlineWatchdog.alert.lon,
        headlineWatchdog.alert.placeName,
      );
    }
  }, [handleFlyToWatchedPlace, headlineWatchdog, setActiveAlert]);

  const handleDismissHeadlineWatchdog = useCallback(() => {
    if (headlineWatchdog) handleDismissWatchdogAlert(headlineWatchdog.alert);
  }, [handleDismissWatchdogAlert, headlineWatchdog]);

  const handleZoomStep = useCallback((delta: -1 | 1) => {
    setZoomCommand({ delta, nonce: ++zoomCommandNonceRef.current });
  }, []);

  useKeyboardShortcuts({
    hasActiveAlert: Boolean(activeAlert),
    alertCenterOpen,
    rhiMode,
    measureMode: tripClip.measureMode,
    tripPickingSlot: Boolean(tripClip.tripPickingSlot),
    locationInspectorOpen: Boolean(
      pointWeather || weatherLoading || weatherError || selectedTropicalCyclone,
    ),
    tripOpen: tripClip.tripOpen,
    clipOpen: tripClip.clipOpen,
    proMode,
    proPanelOpen,
    isSingleWsr,
    hasLevel2Scans,
    onClearActiveAlert: () => setActiveAlert(null),
    onCloseAlertCenter: () => setAlertCenterOpen(false),
    onResetRhi: resetRhiState,
    onClearMeasure: tripClip.clearMeasure,
    onClearTripPickingSlot: () => tripClip.setTripPickingSlot(null),
    onCloseTrip: tripClip.handleCloseTrip,
    onCloseClip: () => tripClip.setClipOpen(false),
    onCloseProPanel: () => setProPanelOpen(false),
    onCloseLocationInspector: () => {
      setSelectedTropicalCyclone(null);
      closeLocationInspector();
    },
    onTogglePlay: handleTogglePlay,
    onStepLevel2Scan: stepLevel2Scan,
    onStepCompositeFrame: handleStepCompositeFrame,
    onToggleView3D: () => setView3D((v) => !v),
    onCycleBasemap: themePrefs.handleCycleBasemap,
    onTogglePro: handleTogglePro,
    onToggleWind: () => setWindEnabled((v) => !v),
    onToggleClouds: handleToggleClouds,
    onToggleAlertCenter: () => setAlertCenterOpen((v) => !v),
    onToggleIsobars: () => setIsobarsEnabled((v) => !v),
    onToggleFronts: () => setFrontsEnabled((v) => !v),
    onToggleMetars: () => setMetarsEnabled((v) => !v),
    onCycleAirQuality: handleCycleAirQuality,
    onCyclePrecipAccum: handleCyclePrecipAccum,
    onToggleTropical: handleToggleTropical,
    onToggleTemp: () => setTempEnabled((v) => !v),
    onToggleWaves: () => setWavesEnabled((v) => !v),
    onToggleMeasureMode: tripClip.handleToggleMeasureMode,
    onToggleFuture: handleToggleFuture,
    onToggleStormTracks: handleToggleStormTracks,
    onToggleLightning: handleToggleLightning,
    onToggleRhi: handleToggleRhi,
    onToggleSplitView: handleToggleSplitView,
    onToggleVolumetric3D: handleToggleVolumetric3D,
    onZoomIn: () => handleZoomStep(1),
    onZoomOut: () => handleZoomStep(-1),
  });

  const statusLabel = useMemo(
    () =>
      deriveStatusLabel({
        level2Status,
        proMode,
        selectedStation,
        tdwrProduct,
        level2Volume,
        selectedMoment,
        secondaryMoment,
        splitViewActive,
        selectedElevationDeg,
        compositeMode,
        activeRegionId,
        cameraCenter: cameraView.center,
        cameraZoom: cameraView.zoom,
      }),
    [
      level2Status,
      proMode,
      selectedStation,
      tdwrProduct,
      level2Volume,
      selectedMoment,
      secondaryMoment,
      splitViewActive,
      selectedElevationDeg,
      compositeMode,
      activeRegionId,
      cameraView.center,
      cameraView.zoom,
    ],
  );

  const { showWatchdogBanner, installBannerSuppressed, shellClassName, stageClassName } =
    computeAppLayoutFlags({
      proMode,
      proPanelOpen,
      splitViewActive,
      basemap: themePrefs.basemap,
      pointWeather,
      weatherLoading,
      weatherError,
      selectedStormCell,
      activeAlert,
      alertCenterOpen,
      headlineDedupeKey: headlineWatchdog?.alert.dedupeKey,
      measureMode: tripClip.measureMode,
      tripOpen: tripClip.tripOpen,
      tripMinimized: tripClip.tripMinimized,
      clipOpen: tripClip.clipOpen,
      rhiMode,
      hasOverlayPills: hasAnyOverlayPillActive({
        tempEnabled,
        wavesEnabled,
        frontsEnabled,
        metarsEnabled,
        snotelEnabled,
        airQualityMode,
        precipAccumMode,
        tropicalEnabled,
        overlays,
      }),
    });

  const isTopBarLoading = timelineLoading || Boolean(level2Status) || radarQuality === 'loading';
  const isProDockOpen = proMode && proPanelOpen;

  const activeSuperResInfo = useMemo(
    () =>
      resolveActiveSuperResInfo(
        themePrefs.autoHiRes,
        proMode,
        compositeMode,
        cameraView.center,
        cameraView.zoom,
        stations,
      ),
    [themePrefs.autoHiRes, proMode, compositeMode, cameraView.center, cameraView.zoom, stations],
  );

  return (
    <div className={shellClassName}>
      <TopBar
        view3D={view3D}
        onToggle3D={() => {
          clearVol3dAutoEnabled3D();
          setView3D((v) => !v);
        }}
        terrainExaggeration={terrainExaggeration}
        onCycleTerrainExaggeration={handleCycleTerrainExaggeration}
        buildings3D={buildings3D}
        onToggleBuildings3D={() => setBuildings3D((v) => !v)}
        stormRelief3D={stormRelief3D}
        onToggleStormRelief3D={() => setStormRelief3D((v) => !v)}
        estimatedRelief3D={estimatedRelief3D}
        onToggleEstimatedRelief3D={() => setEstimatedRelief3D((v) => !v)}
        proMode={proMode}
        onTogglePro={handleTogglePro}
        onShareView={urlSync.handleShareView}
        statusLabel={statusLabel}
        isLoading={isTopBarLoading}
        stations={stations}
        savedLocations={savedLocations}
        onSelectSavedLocation={handleSelectSavedLocation}
        onRemoveSavedLocation={handleRemoveSavedLocation}
        activeRegionId={activeRegionId}
        onSelectRegion={handleSelectRegion}
        onSelectSearchResult={handleSelectSearchResult}
        onLocateMe={handleLocateMe}
        hasUserLocation={Boolean(userLocation)}
        locating={locating}
        alertsCount={regionAlertsCount}
        alertsEnabled={overlays.nwsAlerts}
        onToggleAlerts={() => setOverlays((o) => ({ ...o, nwsAlerts: !o.nwsAlerts }))}
        personalAlertsCount={personalAlertsCount}
        alertCenterOpen={alertCenterOpen}
        onToggleAlertCenter={() => setAlertCenterOpen((v) => !v)}
        windEnabled={windEnabled}
        windAltitude={windAltitude}
        onToggleWind={() => setWindEnabled((v) => !v)}
        onCycleWindAltitude={handleCycleWindAltitude}
        satelliteMode={overlays.satellite}
        onToggleClouds={handleToggleClouds}
        onCycleSatelliteMode={handleCycleSatelliteMode}
        onChangeSatelliteMode={handleChangeSatelliteMode}
        isobarsEnabled={isobarsEnabled}
        onToggleIsobars={() => setIsobarsEnabled((v) => !v)}
        frontsEnabled={frontsEnabled}
        onToggleFronts={() => setFrontsEnabled((v) => !v)}
        metarsEnabled={metarsEnabled}
        onToggleMetars={() => setMetarsEnabled((v) => !v)}
        snotelEnabled={snotelEnabled}
        onToggleSnotel={() => setSnotelEnabled((v) => !v)}
        airQualityMode={airQualityMode}
        onCycleAirQuality={handleCycleAirQuality}
        precipAccumMode={precipAccumMode}
        onCyclePrecipAccum={handleCyclePrecipAccum}
        tropicalEnabled={tropicalEnabled}
        onToggleTropical={handleToggleTropical}
        tempEnabled={tempEnabled}
        onToggleTemp={() => setTempEnabled((v) => !v)}
        wavesEnabled={wavesEnabled}
        onToggleWaves={() => setWavesEnabled((v) => !v)}
        colorSchemePref={themePrefs.colorSchemePref}
        systemPrefersDark={themePrefs.systemDark}
        onChangeColorScheme={themePrefs.setColorSchemePref}
        basemap={themePrefs.basemap}
        basemapLoading={themePrefs.basemapLoading}
        onChangeBasemap={themePrefs.setBasemap}
        onCycleBasemap={themePrefs.handleCycleBasemap}
        units={themePrefs.units}
        onChangeUnits={themePrefs.setUnits}
        palette={palette}
        onChangePalette={setPalette}
        radarOpacity={radarOpacity}
        onChangeOpacity={setRadarOpacity}
        cloudOpacity={cloudOpacity}
        onChangeCloudOpacity={setCloudOpacity}
        smoothRadar={smoothRadar}
        onToggleSmooth={() => setSmoothRadar((s) => !s)}
        autoHiRes={themePrefs.autoHiRes}
        onToggleAutoHiRes={themePrefs.handleToggleAutoHiRes}
        winterPrecip={winterPrecip}
        onToggleWinterPrecip={() => setWinterPrecip((v) => !v)}
        liquidFlow={liquidFlow}
        onToggleLiquidFlow={() => setLiquidFlow((v) => !v)}
        stormBloom={stormBloom}
        onToggleStormBloom={() => setStormBloom((v) => !v)}
        measureMode={tripClip.measureMode}
        onToggleMeasureMode={tripClip.handleToggleMeasureMode}
        stormTracksEnabled={overlays.stormTracks}
        onToggleStormTracks={handleToggleStormTracks}
        lightningEnabled={overlays.lightning}
        onToggleLightning={handleToggleLightning}
        canInstallPwa={themePrefs.canInstallPwa}
        isStandalonePwa={themePrefs.isStandalonePwa}
        onInstallPwa={themePrefs.handleInstallPwa}
        telemetryEnabled={themePrefs.telemetryEnabled}
        onToggleTelemetry={themePrefs.handleToggleTelemetry}
      />

      <main className="baric-main">
        <div className={stageClassName}>
          <RadarMap
            theme={themePrefs.resolvedTheme}
            basemap={themePrefs.basemap}
            initialCenter={initialCamera.center}
            initialZoom={initialCamera.zoom}
            initialBearing={initialCamera.bearing}
            initialPitch={initialCamera.pitch}
            view3D={view3D}
            terrainExaggeration={terrainExaggeration}
            buildings3D={buildings3D}
            stormRelief3D={stormRelief3D}
            estimatedRelief3D={estimatedRelief3D}
            compositeMode={compositeMode}
            winterPrecip={winterPrecip}
            autoHiRes={themePrefs.autoHiRes}
            palette={palette}
            radarOpacity={radarOpacity}
            cloudOpacity={cloudOpacity}
            smoothRadar={smoothRadar}
            frames={frames}
            activeFrameIndex={activeFrameIndex}
            liveFrameIndex={liveFrameIndex}
            isPlaying={isPlaying}
            speed={speed}
            loopPrimed={loopPrimed}
            canadaLoopPrimed={canadaLoopPrimed}
            futureEnabled={futureEnabled}
            windEnabled={windEnabled}
            windAltitude={windAltitude}
            isobarsEnabled={isobarsEnabled}
            frontsEnabled={frontsEnabled}
            metarsEnabled={metarsEnabled}
            snotelEnabled={snotelEnabled}
            airQualityMode={airQualityMode}
            precipAccumMode={precipAccumMode}
            forecastAccumStep={forecastAccumStep}
            tropicalEnabled={tropicalEnabled}
            tropicalBundle={tropicalBundle}
            tempEnabled={tempEnabled}
            tempField={tempField}
            wavesEnabled={wavesEnabled}
            units={themePrefs.units}
            liquidFlow={liquidFlow}
            minDbz={minDbz}
            stormBloom={stormBloom}
            proMode={proMode}
            overlays={overlays}
            stations={stations}
            selectedStation={selectedStation}
            level2Volume={level2Volume}
            level2Scans={level2Scans}
            level2Volumes={level2Volumes}
            level2ActiveIndex={level2ActiveIndex}
            onLevel2FrameChange={setLevel2ActiveIndex}
            selectedMoment={selectedMoment}
            selectedElevationDeg={selectedElevationDeg}
            stormMotion={stormMotion}
            splitView={splitViewActive}
            secondaryMoment={secondaryMoment}
            volumetric3D={isSingleWsr && volumetric3D}
            volCutoffDbz={volCutoffDbz}
            volExaggeration={volExaggeration}
            volDensity={volDensity}
            dualPaneSyncBus={dualPaneSyncBus}
            rhiMode={rhiMode}
            rhiPoints={rhiPoints}
            rhiPreview={rhiPreview}
            rhiBaseline={rhiBaseline}
            rhiHoverCoord={rhiHoverCoord}
            onRhiClick={handleRhiClick}
            onRhiPreview={setRhiPreview}
            tdwrProduct={tdwrProduct}
            alertsGeoJson={alertsGeoJson}
            alertsList={alertsList}
            spcGeoJson={spcGeoJson}
            lsrGeoJson={lsrGeoJson}
            stormTracksBundle={stormTracksBundle}
            selectedStormCellId={selectedStormCell?.id ?? null}
            lightningBucket={lightningBucket}
            satelliteBucket={satelliteBucket}
            selectedPin={selectedPin}
            userLocation={userLocation}
            measureMode={tripClip.measureMode}
            onToggleMeasureMode={tripClip.handleToggleMeasureMode}
            measurePoints={tripClip.measurePoints}
            measurePreview={tripClip.measurePreview}
            onMeasureClick={tripClip.handleMeasureClick}
            onMeasurePreview={tripClip.setMeasurePreview}
            onMeasureSteeringChange={tripClip.setMeasureSteering}
            tripOpen={tripClip.tripOpen}
            tripPickingSlot={tripClip.tripPickingSlot}
            tripOrigin={tripClip.tripOrigin}
            tripDestination={tripClip.tripDestination}
            tripEvaluation={tripClip.tripEvaluation}
            tripActiveWaypointIdx={tripClip.tripActiveWaypointIdx}
            onToggleTripOpen={tripClip.handleToggleTripOpen}
            onTripMapPick={tripClip.handleTripMapPick}
            onSelectTripWaypoint={tripClip.handleSelectMapTripWaypoint}
            clipOpen={tripClip.clipOpen}
            clipRecording={tripClip.clipRecording}
            onToggleClipOpen={tripClip.handleToggleClipOpen}
            onLocateMe={handleLocateMe}
            hasUserLocation={Boolean(userLocation)}
            locating={locating}
            activeLayersCount={
              Number(overlays.satellite !== 'off') +
              Number(windEnabled) +
              Number(tempEnabled) +
              Number(isobarsEnabled) +
              Number(wavesEnabled) +
              Number(view3D) +
              Number(themePrefs.basemap !== 'vector') +
              Number(proMode)
            }
            mapCaptureRef={tripClip.mapCaptureRef}
            cameraCommand={cameraCommand}
            zoomCommand={zoomCommand}
            onMapClick={handleMapClick}
            onSelectBuoy={handleSelectBuoy}
            onSelectMetar={handleSelectMetar}
            onSelectSnotel={handleSelectSnotel}
            onSelectTropicalCyclone={(storm) => {
              closeLocationInspector();
              setSelectedTropicalCyclone(storm);
            }}
            onSelectStation={handleSelectStation}
            onSelectAlert={setActiveAlert}
            onSelectStormCell={handleSelectStormCell}
            onTelemetryChange={setTelemetry}
            onFrameReadinessChange={setReadyFrames}
            onPlaybackFrameChange={setActiveFrameIndex}
            onQualityChange={setRadarQuality}
            onBasemapLoadingChange={themePrefs.setBasemapLoading}
            onCameraChange={urlSync.handleCameraChange}
          />

          {splitViewActive && selectedStation && (
            <Suspense fallback={null}>
              <LazySplitRadarPane
                theme={themePrefs.resolvedTheme}
                basemap={themePrefs.basemap}
                initialCenter={cameraView.center}
                initialZoom={cameraView.zoom}
                initialBearing={cameraView.bearing}
                initialPitch={cameraView.pitch}
                view3D={view3D}
                terrainExaggeration={terrainExaggeration}
                buildings3D={buildings3D}
                station={selectedStation}
                level2Volume={level2Volume}
                level2Scans={level2Scans}
                level2Volumes={level2Volumes}
                level2ActiveIndex={level2ActiveIndex}
                isPlaying={isPlaying}
                liquidFlow={liquidFlow}
                primaryMoment={selectedMoment}
                secondaryMoment={secondaryMoment}
                onChangeSecondaryMoment={setSecondaryMoment}
                onCloseSplit={() => setSplitView(false)}
                selectedElevationDeg={selectedElevationDeg}
                stormMotion={stormMotion}
                palette={palette}
                radarOpacity={radarOpacity}
                smoothRadar={smoothRadar}
                showRangeRings={overlays.rangeRings}
                rhiMode={rhiMode}
                rhiPoints={rhiPoints}
                rhiBaseline={rhiBaseline}
                rhiHoverCoord={rhiHoverCoord}
                onRhiClick={handleRhiClick}
                onTelemetryChange={setTelemetry}
                syncBus={dualPaneSyncBus}
              />
            </Suspense>
          )}
        </div>

        <ActiveOverlayPills
          tempEnabled={tempEnabled}
          tempField={tempField}
          wavesEnabled={wavesEnabled}
          frontsEnabled={frontsEnabled}
          metarsEnabled={metarsEnabled}
          snotelEnabled={snotelEnabled}
          airQualityMode={airQualityMode}
          precipAccumMode={precipAccumMode}
          forecastAccumStep={forecastAccumStep}
          tropicalEnabled={tropicalEnabled}
          tropicalBundle={tropicalBundle}
          units={themePrefs.units}
          overlays={overlays}
          stormTracksBundle={stormTracksBundle}
          onSelectTempField={setTempField}
          onHideTemp={() => setTempEnabled(false)}
          onHideWaves={() => setWavesEnabled(false)}
          onHideFronts={() => setFrontsEnabled(false)}
          onHideMetars={() => setMetarsEnabled(false)}
          onToggleSnotel={() => setSnotelEnabled((v) => !v)}
          onHideSnotel={() => setSnotelEnabled(false)}
          onSwapAirQuality={() => setAirQualityMode((m) => (m === 'aqi' ? 'uv' : 'aqi'))}
          onHideAirQuality={() => setAirQualityMode('off')}
          onSelectPrecipAccum={setPrecipAccumMode}
          onChangeForecastAccumStep={setForecastAccumStep}
          onHidePrecipAccum={() => setPrecipAccumMode('off')}
          onSelectTropicalCyclone={handleFocusTropicalCyclone}
          onHideTropical={() => {
            setTropicalEnabled(false);
            setSelectedTropicalCyclone(null);
          }}
          onHideStormTracks={() => setOverlays((o) => ({ ...o, stormTracks: false }))}
          onHideLightning={() => setOverlays((o) => ({ ...o, lightning: false }))}
        />

        <LazyPanel show={tripClip.measureMode}>
          <LazyMeasureBar
            active={tripClip.measureMode}
            points={tripClip.measurePoints}
            preview={tripClip.measurePreview}
            units={themePrefs.units}
            speedKmh={tripClip.activeMeasureSpeed.kmh}
            speedLabel={tripClip.activeMeasureSpeed.label}
            isSteeringSpeed={tripClip.activeMeasureSpeed.isSteering}
            steeringToDeg={tripClip.activeMeasureSpeed.steeringToDeg}
            steeringTooltip={tripClip.activeMeasureSpeed.tooltip}
            onCycleSpeed={tripClip.handleCycleMeasureSpeed}
            onFlipDirection={tripClip.handleFlipMeasureDirection}
            onReset={tripClip.handleResetMeasure}
            onClose={tripClip.handleToggleMeasureMode}
          />
        </LazyPanel>

        <InstallBanner
          canInstallPwa={themePrefs.canInstallPwa}
          isStandalonePwa={themePrefs.isStandalonePwa}
          suppressed={installBannerSuppressed}
          proMode={proMode}
          onInstallPwa={themePrefs.handleInstallPwa}
        />

        <LazyPanel show={proMode}>
          <LazyProDock
            isOpen={isProDockOpen}
            onToggleOpen={() => setProPanelOpen((v) => !v)}
            onExitPro={handleExitPro}
            compositeMode={compositeMode}
            onChangeCompositeMode={handleChangeCompositeMode}
            palette={palette}
            onChangePalette={setPalette}
            overlays={overlays}
            onUpdateOverlays={handleUpdateOverlays}
            stormSevereCount={computeStormSevereCount(stormTracksBundle)}
            windEnabled={windEnabled}
            onToggleWind={() => setWindEnabled((v) => !v)}
            windAltitude={windAltitude}
            onChangeWindAltitude={handleChangeWindAltitude}
            isobarsEnabled={isobarsEnabled}
            onToggleIsobars={() => setIsobarsEnabled((v) => !v)}
            frontsEnabled={frontsEnabled}
            onToggleFronts={() => setFrontsEnabled((v) => !v)}
            metarsEnabled={metarsEnabled}
            onToggleMetars={() => setMetarsEnabled((v) => !v)}
            snotelEnabled={snotelEnabled}
            onToggleSnotel={() => setSnotelEnabled((v) => !v)}
            airQualityMode={airQualityMode}
            onCycleAirQuality={handleCycleAirQuality}
            precipAccumMode={precipAccumMode}
            onCyclePrecipAccum={handleCyclePrecipAccum}
            tropicalEnabled={tropicalEnabled}
            onToggleTropical={handleToggleTropical}
            tempEnabled={tempEnabled}
            onToggleTemp={() => setTempEnabled((v) => !v)}
            wavesEnabled={wavesEnabled}
            onToggleWaves={() => setWavesEnabled((v) => !v)}
            measureMode={tripClip.measureMode}
            onToggleMeasureMode={tripClip.handleToggleMeasureMode}
            futureEnabled={futureEnabled}
            onToggleFuture={handleToggleFuture}
            liquidFlow={liquidFlow}
            onToggleLiquidFlow={() => setLiquidFlow((v) => !v)}
            minDbz={minDbz}
            onChangeMinDbz={setMinDbz}
            stormBloom={stormBloom}
            onToggleStormBloom={() => setStormBloom((v) => !v)}
            stations={stations}
            mapCenter={cameraView.center}
            units={themePrefs.units}
            selectedStation={selectedStation}
            onSelectStation={handleSelectStation}
            level2Volume={level2Volume}
            level2Scans={level2Scans}
            level2Volumes={level2Volumes}
            level2ActiveIndex={level2ActiveIndex}
            level2LoadingScanKey={level2LoadingScanKey}
            level2Status={level2Status}
            level2Error={level2Error}
            isPlaying={isPlaying}
            onTogglePlay={handleTogglePlay}
            onSelectScanKey={handleSelectScanKey}
            selectedMoment={selectedMoment}
            onSelectMoment={(m) => {
              setTelemetry(null);
              setSelectedMoment(m);
            }}
            selectedElevationDeg={selectedElevationDeg}
            onSelectElevationDeg={setSelectedElevationDeg}
            splitView={splitViewActive}
            onToggleSplitView={handleToggleSplitView}
            secondaryMoment={secondaryMoment}
            stormMotion={stormMotion}
            onChangeStormMotion={(patch) =>
              setStormMotion((prev) => ({ ...prev, ...patch, source: 'manual' }))
            }
            onResetStormMotionAuto={handleResetStormMotionAuto}
            rhiMode={rhiMode}
            onToggleRhi={handleToggleRhi}
            volumetric3D={isSingleWsr && volumetric3D}
            onToggleVolumetric3D={handleToggleVolumetric3D}
            volCutoffDbz={volCutoffDbz}
            onChangeVolCutoffDbz={setVolCutoffDbz}
            volExaggeration={volExaggeration}
            onChangeVolExaggeration={setVolExaggeration}
            volDensity={volDensity}
            onChangeVolDensity={setVolDensity}
            tdwrProduct={tdwrProduct}
            onSelectTdwrProduct={setTdwrProduct}
          />
        </LazyPanel>

        <LazyPanel show={isSingleWsr && rhiMode}>
          <LazyCrossSectionPanel
            active={rhiMode}
            station={selectedStation}
            volume={level2Volume}
            moment={rhiMoment}
            onChangeMoment={setRhiMoment}
            palette={palette}
            units={themePrefs.units}
            stormMotion={stormMotion}
            points={rhiPoints}
            baseline={rhiBaseline}
            onAutoSliceCore={handleAutoSliceCore}
            onRedraw={resetRhiState}
            onClose={resetRhiState}
            onHoverCoord={setRhiHoverCoord}
          />
        </LazyPanel>

        {selectedStormCell && (
          <Suspense fallback={null}>
            <LazyStormCellCard
              cell={selectedStormCell}
              units={themePrefs.units}
              stations={stations}
              onClose={() => handleSelectStormCell(null)}
              onInspectStation={(st, moment) => {
                handleSelectStormCell(null);
                handleSelectStation(st, { moment });
              }}
            />
          </Suspense>
        )}

        {selectedTropicalCyclone && (
          <Suspense fallback={null}>
            <LazyTropicalCycloneCard
              storm={selectedTropicalCyclone}
              units={themePrefs.units}
              onClose={() => setSelectedTropicalCyclone(null)}
            />
          </Suspense>
        )}

        <LazyPanel show={Boolean(pointWeather || weatherLoading || weatherError)}>
          <LazyLocationDrawer
            weather={pointWeather}
            loading={weatherLoading}
            error={weatherError}
            pointAlerts={pointAlerts}
            precipEta={pointPrecipEta}
            selectedBuoy={selectedBuoy}
            selectedMetar={selectedMetar}
            selectedSnotel={selectedSnotel}
            wavesEnabled={wavesEnabled}
            metarsEnabled={metarsEnabled}
            compositeMode={compositeMode}
            targetTimeMs={selectedPinTargetTimeMs}
            hasActiveTrip={tripClip.tripOpen}
            onReturnToTrip={tripClip.handleRestoreTrip}
            isSaved={isCurrentPinSaved}
            onToggleSave={handleToggleSaveCurrentPin}
            onOpenAlertCenter={() => setAlertCenterOpen(true)}
            onPlanTripHere={tripClip.handlePlanTripToPoint}
            units={themePrefs.units}
            proMode={proMode}
            onClose={closeLocationInspector}
            onInspectStation={(st) => handleSelectStation(st)}
            onOpenAlert={setActiveAlert}
          />
        </LazyPanel>

        <LazyPanel show={tripClip.tripOpen}>
          <LazyTripPlannerPanel
            open={tripClip.tripOpen}
            minimized={tripClip.tripMinimized}
            locationDrawerOpen={Boolean(
              pointWeather || weatherLoading || weatherError || selectedStormCell,
            )}
            origin={tripClip.tripOrigin}
            destination={tripClip.tripDestination}
            pickingSlot={tripClip.tripPickingSlot}
            departOffsetHours={tripClip.tripDepartOffsetHours}
            loading={tripClip.tripLoading}
            error={tripClip.tripError}
            evaluation={tripClip.tripEvaluation}
            activeWaypointIdx={tripClip.tripActiveWaypointIdx}
            userLocation={userLocation}
            stations={stations}
            units={themePrefs.units}
            onChangeOrigin={tripClip.setTripOrigin}
            onChangeDestination={tripClip.setTripDestination}
            onSwapEndpoints={tripClip.handleSwapTripEndpoints}
            onChangePickingSlot={tripClip.setTripPickingSlot}
            onChangeDepartOffsetHours={handleChangeTripDepartOffsetHours}
            onSelectWaypoint={tripClip.handleSelectTripWaypoint}
            onClearActiveWaypoint={tripClip.handleClearActiveWaypoint}
            onInspectWaypointWeather={tripClip.handleInspectTripWaypointWeather}
            onMinimize={tripClip.handleMinimizeTrip}
            onRestore={tripClip.handleRestoreTrip}
            onFitRoute={() => {
              if (tripClip.tripRaw) tripClip.fitTripToCamera(tripClip.tripRaw);
            }}
            onOpenAlert={setActiveAlert}
            onClose={tripClip.handleCloseTrip}
            precipAccumMode={precipAccumMode}
            forecastAccumStep={forecastAccumStep}
            onSelectForecastMap={setPrecipAccumMode}
            onChangeForecastStep={setForecastAccumStep}
          />
        </LazyPanel>

        <LazyPanel show={tripClip.clipOpen}>
          <LazyStormClipPanel
            open={tripClip.clipOpen}
            mapCaptureRef={tripClip.mapCaptureRef}
            getHudState={tripClip.getClipHudState}
            onBeforeStartClip={tripClip.handleBeforeStartClip}
            onRecordingStateChange={tripClip.setClipRecording}
            onClose={() => tripClip.setClipOpen(false)}
          />
        </LazyPanel>

        <TelemetryBar
          telemetry={telemetry}
          units={themePrefs.units}
          proMode={proMode}
          winterPrecip={winterPrecip}
          compositeMode={compositeMode}
        />

        <TimelineDock
          frames={frames}
          activeIndex={activeFrameIndex}
          liveIndex={liveFrameIndex}
          futureEnabled={futureEnabled}
          onToggleFuture={handleToggleFuture}
          isPlaying={isPlaying}
          readyCount={readyFrames.length}
          radarQuality={radarQuality}
          superResInfo={activeSuperResInfo}
          speed={speed}
          onTogglePlay={handleTogglePlay}
          onPrimeLoop={handlePrimeLoop}
          onChangeIndex={handleChangeTimelineIndex}
          onCycleSpeed={handleCycleSpeed}
          onRefresh={handleRefreshTimeline}
          palette={palette}
          compositeMode={compositeMode}
          winterPrecip={winterPrecip}
          windEnabled={windEnabled}
          windAltitude={windAltitude}
          proMode={proMode}
          selectedStation={selectedStation}
          selectedMoment={selectedMoment}
          singleSiteTimestampMs={level2Volume?.timestampMs ?? null}
          level2Scans={level2Scans}
          level2ActiveIndex={level2ActiveIndex}
          level2ReadyIndices={level2ReadyIndices}
          level2LoadingScanKey={level2LoadingScanKey}
          onChangeLevel2Index={handleSelectLevel2Index}
        />

        {showWatchdogBanner && headlineWatchdog && (
          <DarkSkyBanner
            alert={headlineWatchdog.alert}
            status={headlineWatchdog.status}
            onSelect={handleSelectHeadlineWatchdog}
            onDismiss={handleDismissHeadlineWatchdog}
          />
        )}

        <LazyPanel show={alertCenterOpen}>
          <LazyAlertCenterPanel
            open={alertCenterOpen}
            onClose={handleCloseAlertCenter}
            rules={alertRules}
            onUpdateRules={handleUpdateAlertRules}
            onToggleMutePlace={handleToggleMutePlace}
            watchedPlaces={watchedPlaces}
            statuses={watchedStatuses}
            checking={watchdogChecking}
            onRefreshNow={handleRefreshWatchdogNow}
            logEntries={alertLog}
            onClearLog={handleClearAlertLog}
            units={themePrefs.units}
            hasUserLocation={Boolean(userLocation)}
            locating={locating}
            onLocateMe={handleLocateMe}
            canPinSelectedSpot={Boolean(pointWeather && !isCurrentPinSaved)}
            selectedSpotName={pointWeather?.placeName ?? null}
            onPinSelectedSpot={handleToggleSaveCurrentPin}
            onFlyToPlace={handleFlyToWatchedPlace}
            onAddWatchedPlace={handleAddWatchedPlace}
            onRemoveSavedLocation={handleRemoveSavedLocation}
            onOpenOfficialAlert={(a) => {
              setAlertCenterOpen(false);
              setActiveAlert(a);
            }}
          />
        </LazyPanel>

        {activeAlert && (
          <Suspense fallback={null}>
            <LazyAlertDialog
              key={activeAlert.id}
              alert={activeAlert}
              onClose={() => setActiveAlert(null)}
            />
          </Suspense>
        )}
      </main>
    </div>
  );
}
