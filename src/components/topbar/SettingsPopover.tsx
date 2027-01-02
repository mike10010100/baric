import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  CloudRain,
  Compass,
  Download,
  Mountain,
  Plane,
  Ruler,
  Snowflake,
  Sun,
  Thermometer,
  Waves,
  X,
  Zap,
} from 'lucide-react';
import { RADAR_PALETTES, buildGradientCss } from '../../data/palettes';
import { REGION_PRESETS } from '../../data/regions';
import { BASEMAP_ORDER, BASEMAP_SPECS } from '../../map/basemap';
import { RADAR_PROVIDERS } from '../../providers/registry';
import { SATELLITE_LAYERS } from '../../providers/overlayMeta';
import { fetchBaricSystemHealth, type BaricSystemHealth } from '../../providers/telemetry';
import { handleRadioGroupKeyDown } from '../../utils/a11y';
import {
  IMPERIAL_UNIT_PREFS,
  METRIC_UNIT_PREFS,
  detectUnitPreset,
  summarizeUnitPreferences,
} from '../../utils/units';
import type {
  AirQualityMode,
  BasemapStyle,
  ColorSchemePreference,
  DistanceUnit,
  PaletteId,
  PrecipAccumMode,
  PressureUnit,
  RegionPreset,
  SatelliteMode,
  TempUnit,
  UnitPreferences,
  WindUnit,
} from '../../types/radar';

export interface SettingsPopoverProps {
  isOpen: boolean;
  onHidePopover: () => void;
  colorSchemePref: ColorSchemePreference;
  systemPrefersDark: boolean;
  onChangeColorScheme: (pref: ColorSchemePreference) => void;
  basemap: BasemapStyle;
  onChangeBasemap: (style: BasemapStyle) => void;
  units: UnitPreferences;
  onChangeUnits: (u: UnitPreferences) => void;
  radarOpacity: number;
  onChangeOpacity: (v: number) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  activeRegionId: string;
  onSelectRegion: (region: RegionPreset) => void;
  canInstallPwa: boolean;
  isStandalonePwa: boolean;
  onInstallPwa: () => void;
  satelliteMode: SatelliteMode;
  onChangeSatelliteMode: (mode: SatelliteMode) => void;
  proMode: boolean;
  cloudOpacity: number;
  onChangeCloudOpacity: (v: number) => void;
  view3D: boolean;
  terrainExaggeration: number;
  onCycleTerrainExaggeration: () => void;
  buildings3D: boolean;
  onToggleBuildings3D: () => void;
  stormRelief3D: boolean;
  onToggleStormRelief3D: () => void;
  estimatedRelief3D: boolean;
  onToggleEstimatedRelief3D: () => void;
  winterPrecip: boolean;
  onToggleWinterPrecip: () => void;
  smoothRadar: boolean;
  onToggleSmooth: () => void;
  autoHiRes: boolean;
  onToggleAutoHiRes: () => void;
  liquidFlow: boolean;
  onToggleLiquidFlow: () => void;
  stormBloom: boolean;
  onToggleStormBloom: () => void;
  measureMode: boolean;
  onToggleMeasureMode: () => void;
  stormTracksEnabled: boolean;
  onToggleStormTracks: () => void;
  lightningEnabled: boolean;
  onToggleLightning: () => void;
  tempEnabled: boolean;
  onToggleTemp: () => void;
  wavesEnabled: boolean;
  onToggleWaves: () => void;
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
  telemetryEnabled: boolean;
  onToggleTelemetry: () => void;
}

type SettingsTabId = 'display' | 'layers' | 'feeds';

const SETTINGS_TABS: Array<{ id: SettingsTabId; label: string }> = [
  { id: 'display', label: 'Display' },
  { id: 'layers', label: 'Layers & 3D' },
  { id: 'feeds', label: 'Feeds' },
];

const SATELLITE_BAND_OPTIONS: Array<[SatelliteMode, string]> = [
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

const TEMP_UNIT_OPTIONS: Array<[TempUnit, string]> = [
  ['F', '°F'],
  ['C', '°C'],
];

const WIND_UNIT_OPTIONS: Array<[WindUnit, string]> = [
  ['mph', 'mph'],
  ['kt', 'kt'],
  ['kmh', 'km/h'],
  ['ms', 'm/s'],
];

const PRESSURE_UNIT_OPTIONS: Array<[PressureUnit, string]> = [
  ['hPa', 'hPa (mb)'],
  ['inHg', 'inHg'],
];

const DISTANCE_UNIT_OPTIONS: Array<[DistanceUnit, string]> = [
  ['mi', 'mi · ft · in'],
  ['km', 'km · m · mm'],
];

function resolveNextSettingsTabIdx(key: string, curIdx: number, count: number): number {
  if (key === 'ArrowRight') return (curIdx + 1) % count;
  if (key === 'ArrowLeft') return (curIdx - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

function UnitsSettingsGroup(props: {
  units: UnitPreferences;
  onChangeUnits: (u: UnitPreferences) => void;
}) {
  const { units, onChangeUnits } = props;
  const preset = detectUnitPreset(units);

  return (
    <div className="setting-group">
      <div className="setting-label-row">
        <span className="setting-label">Units</span>
        <span className="mono-val">{summarizeUnitPreferences(units)}</span>
      </div>
      <div
        className="segmented-2"
        role="radiogroup"
        tabIndex={-1}
        aria-label="Measurement unit preset"
        onKeyDown={handleRadioGroupKeyDown}
      >
        <button
          type="button"
          role="radio"
          aria-checked={preset === 'imperial'}
          className={`seg-btn ${preset === 'imperial' ? 'is-active' : ''}`}
          onClick={() => onChangeUnits(IMPERIAL_UNIT_PREFS)}
        >
          Imperial
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={preset === 'metric'}
          className={`seg-btn ${preset === 'metric' ? 'is-active' : ''}`}
          onClick={() => onChangeUnits(METRIC_UNIT_PREFS)}
        >
          Metric
        </button>
      </div>
      <details className="units-custom-details" open={preset === 'custom'}>
        <summary className="units-custom-summary">
          <span>Customize individual units</span>
          {preset === 'custom' && <span className="micro-badge">Custom</span>}
        </summary>
        <div className="units-custom-grid">
          <div className="unit-custom-row">
            <span className="unit-custom-lbl">Temp</span>
            <div
              className="segmented-2 unit-mini-seg"
              role="radiogroup"
              tabIndex={-1}
              aria-label="Temperature unit"
              onKeyDown={handleRadioGroupKeyDown}
            >
              {TEMP_UNIT_OPTIONS.map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={units.temp === val}
                  className={`seg-btn ${units.temp === val ? 'is-active' : ''}`}
                  onClick={() => onChangeUnits({ ...units, temp: val })}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="unit-custom-row">
            <span className="unit-custom-lbl">Wind</span>
            <div
              className="segmented-4 unit-mini-seg"
              role="radiogroup"
              tabIndex={-1}
              aria-label="Wind speed unit"
              onKeyDown={handleRadioGroupKeyDown}
            >
              {WIND_UNIT_OPTIONS.map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={units.wind === val}
                  className={`seg-btn ${units.wind === val ? 'is-active' : ''}`}
                  onClick={() => onChangeUnits({ ...units, wind: val })}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="unit-custom-row">
            <span className="unit-custom-lbl">Pressure</span>
            <div
              className="segmented-2 unit-mini-seg"
              role="radiogroup"
              tabIndex={-1}
              aria-label="Barometric pressure unit"
              onKeyDown={handleRadioGroupKeyDown}
            >
              {PRESSURE_UNIT_OPTIONS.map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={units.pressure === val}
                  className={`seg-btn ${units.pressure === val ? 'is-active' : ''}`}
                  onClick={() => onChangeUnits({ ...units, pressure: val })}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="unit-custom-row">
            <span className="unit-custom-lbl">Dist / Rain</span>
            <div
              className="segmented-2 unit-mini-seg"
              role="radiogroup"
              tabIndex={-1}
              aria-label="Distance, height, and precipitation unit"
              onKeyDown={handleRadioGroupKeyDown}
            >
              {DISTANCE_UNIT_OPTIONS.map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={units.distance === val}
                  className={`seg-btn ${units.distance === val ? 'is-active' : ''}`}
                  onClick={() => onChangeUnits({ ...units, distance: val })}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}

function DisplaySettingsTab(props: {
  colorSchemePref: ColorSchemePreference;
  systemPrefersDark: boolean;
  onChangeColorScheme: (pref: ColorSchemePreference) => void;
  basemap: BasemapStyle;
  onChangeBasemap: (style: BasemapStyle) => void;
  units: UnitPreferences;
  onChangeUnits: (u: UnitPreferences) => void;
  radarOpacity: number;
  onChangeOpacity: (v: number) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  activeRegionId: string;
  onSelectRegion: (region: RegionPreset) => void;
  canInstallPwa: boolean;
  isStandalonePwa: boolean;
  onInstallPwa: () => void;
  onHidePopover: () => void;
}) {
  const {
    colorSchemePref,
    systemPrefersDark,
    onChangeColorScheme,
    basemap,
    onChangeBasemap,
    units,
    onChangeUnits,
    radarOpacity,
    onChangeOpacity,
    palette,
    onChangePalette,
    activeRegionId,
    onSelectRegion,
    canInstallPwa,
    isStandalonePwa,
    onInstallPwa,
    onHidePopover,
  } = props;

  const opacityRef = useRef<HTMLInputElement | null>(null);
  const opacityPct = Math.round(radarOpacity * 100);

  useEffect(() => {
    const el = opacityRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '20');
    el.style.setProperty('--attr-max', '100');
    el.style.setProperty('--control-value', String(opacityPct));
  }, [opacityPct]);

  const themeOptions: Array<readonly [ColorSchemePreference, string]> = [
    ['system', `System (${systemPrefersDark ? 'Dark' : 'Light'})`],
    ['dark', 'Dark'],
    ['light', 'Light'],
  ];

  return (
    <div className="settings-tab-content">
      <div className="setting-group">
        <span className="setting-label">Appearance</span>
        <div
          className="segmented-3"
          role="radiogroup"
          tabIndex={-1}
          aria-label="Color theme"
          onKeyDown={handleRadioGroupKeyDown}
        >
          {themeOptions.map(([val, label]) => (
            <button
              key={val}
              type="button"
              role="radio"
              aria-checked={colorSchemePref === val}
              className={`seg-btn ${colorSchemePref === val ? 'is-active' : ''}`}
              onClick={() => onChangeColorScheme(val)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-group">
        <div className="setting-label-row">
          <span className="setting-label">Map Basemap</span>
          <span className="mono-val">{BASEMAP_SPECS[basemap].label}</span>
        </div>
        <div
          className="segmented-4 basemap-grid"
          role="radiogroup"
          tabIndex={-1}
          aria-label="Map basemap imagery"
          onKeyDown={handleRadioGroupKeyDown}
        >
          {BASEMAP_ORDER.map((id) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={basemap === id}
              className={`seg-btn ${basemap === id ? 'is-active' : ''}`}
              title={BASEMAP_SPECS[id].description}
              onClick={() => onChangeBasemap(id)}
            >
              {BASEMAP_SPECS[id].shortLabel}
            </button>
          ))}
        </div>
        <p className="sat-mode-desc">{BASEMAP_SPECS[basemap].description}</p>
      </div>

      <UnitsSettingsGroup units={units} onChangeUnits={onChangeUnits} />

      <div className="setting-group">
        <div className="setting-label-row">
          <label htmlFor="baric-opacity-slider" className="setting-label">
            Radar Opacity
          </label>
          <span className="mono-val">{opacityPct}%</span>
        </div>
        <input
          ref={opacityRef}
          id="baric-opacity-slider"
          name="radar-opacity"
          type="range"
          className="baric-range"
          min={20}
          max={100}
          step={5}
          value={opacityPct}
          aria-valuetext={`${opacityPct} percent`}
          onChange={(e) => onChangeOpacity(Number(e.target.value) / 100)}
        />
      </div>

      <div className="setting-group">
        <span className="setting-label">Unified Color Palette</span>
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

      <div className="setting-group">
        <div className="setting-label-row">
          <span className="setting-label">Jump to Region</span>
          <span className="mono-val">Auto-Interleaved</span>
        </div>
        <div className="quick-jump-grid is-settings" role="group" aria-label="Jump to region">
          {REGION_PRESETS.map((r) => (
            <button
              key={r.id}
              type="button"
              className={`quick-jump-chip ${r.id === activeRegionId ? 'is-active' : ''}`}
              aria-current={r.id === activeRegionId ? 'location' : undefined}
              onClick={() => {
                onSelectRegion(r);
                onHidePopover();
              }}
            >
              <span>{r.shortLabel}</span>
            </button>
          ))}
        </div>
      </div>

      {(canInstallPwa || isStandalonePwa) && (
        <div className="setting-group pwa-group">
          {canInstallPwa ? (
            <button type="button" className="pwa-install-btn" onClick={onInstallPwa}>
              <Download size={14} aria-hidden="true" />
              <span>Install Baric App</span>
            </button>
          ) : (
            <span className="pwa-installed-note">
              <Check size={13} aria-hidden="true" />
              <span>Running as installed app</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function SatelliteLayerSettingsGroup(props: {
  satelliteMode: SatelliteMode;
  onChangeSatelliteMode: (mode: SatelliteMode) => void;
  proMode: boolean;
  cloudOpacity: number;
  onChangeCloudOpacity: (v: number) => void;
}) {
  const { satelliteMode, onChangeSatelliteMode, proMode, cloudOpacity, onChangeCloudOpacity } =
    props;
  const cloudOpacityRef = useRef<HTMLInputElement | null>(null);
  const cloudOpacityPct = Math.round(cloudOpacity * 100);

  useEffect(() => {
    const el = cloudOpacityRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '20');
    el.style.setProperty('--attr-max', '100');
    el.style.setProperty('--control-value', String(cloudOpacityPct));
  }, [cloudOpacityPct]);

  return (
    <div className="setting-group">
      <div className="setting-label-row">
        <span className="setting-label">Cloud &amp; Satellite Overlay</span>
        <span className="mono-val">
          {satelliteMode === 'off'
            ? 'Off'
            : `${SATELLITE_LAYERS[satelliteMode].shortLabel} · Synced`}
        </span>
      </div>
      <div
        className="sat-mode-grid"
        role="radiogroup"
        tabIndex={-1}
        aria-label="Cloud and satellite band"
        onKeyDown={handleRadioGroupKeyDown}
      >
        {SATELLITE_BAND_OPTIONS.map(([val, lbl]) => (
          <button
            key={val}
            type="button"
            role="radio"
            aria-checked={satelliteMode === val}
            className={`seg-btn ${satelliteMode === val ? 'is-active' : ''}`}
            title={val === 'off' ? 'Hide satellite clouds' : SATELLITE_LAYERS[val].description}
            onClick={() => onChangeSatelliteMode(val)}
          >
            {lbl}
          </button>
        ))}
      </div>
      {proMode && (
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
                aria-checked={satelliteMode === val}
                className={`seg-btn ${satelliteMode === val ? 'is-active' : ''}`}
                title={SATELLITE_LAYERS[val].description}
                onClick={() => onChangeSatelliteMode(val)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      )}
      {satelliteMode !== 'off' && (
        <p className="sat-mode-desc">{SATELLITE_LAYERS[satelliteMode].description}</p>
      )}

      <div className={`setting-subslider ${satelliteMode === 'off' ? 'is-muted' : ''}`}>
        <div className="setting-label-row">
          <label htmlFor="baric-cloud-opacity-slider" className="setting-label">
            Cloud Opacity
          </label>
          <span className="mono-val">{cloudOpacityPct}%</span>
        </div>
        <input
          ref={cloudOpacityRef}
          id="baric-cloud-opacity-slider"
          name="cloud-opacity"
          type="range"
          className="baric-range"
          min={20}
          max={100}
          step={5}
          value={cloudOpacityPct}
          aria-valuetext={`${cloudOpacityPct} percent`}
          onChange={(e) => {
            onChangeCloudOpacity(Number(e.target.value) / 100);
            if (satelliteMode === 'off') onChangeSatelliteMode('clouds');
          }}
        />
      </div>
    </div>
  );
}

function GlobeReliefSettingsGroup(props: {
  view3D: boolean;
  terrainExaggeration: number;
  onCycleTerrainExaggeration: () => void;
  buildings3D: boolean;
  onToggleBuildings3D: () => void;
  stormRelief3D: boolean;
  onToggleStormRelief3D: () => void;
  estimatedRelief3D: boolean;
  onToggleEstimatedRelief3D: () => void;
}) {
  const {
    view3D,
    terrainExaggeration,
    onCycleTerrainExaggeration,
    buildings3D,
    onToggleBuildings3D,
    stormRelief3D,
    onToggleStormRelief3D,
    estimatedRelief3D,
    onToggleEstimatedRelief3D,
  } = props;

  return (
    <div className="setting-group">
      <div className="setting-label-row">
        <span className="setting-label">3D Globe &amp; Relief</span>
        {!view3D && <span className="setting-hint-pill">Requires 3D</span>}
      </div>
      <div className="setting-label-row">
        <span className="setting-label">3D Terrain Relief</span>
        <button
          type="button"
          className={`chip-toggle ${view3D ? 'is-on' : ''}`}
          onClick={onCycleTerrainExaggeration}
          title="Cycle 3D mountain height exaggeration (1.0×, 1.35×, 2.2×)"
        >
          {terrainExaggeration.toFixed(terrainExaggeration % 1 === 0 ? 0 : 2)}× Relief
        </button>
      </div>
      <div className="setting-label-row">
        <span className="setting-label">3D City Buildings</span>
        <button
          type="button"
          className={`chip-toggle ${buildings3D ? 'is-on' : ''}`}
          onClick={onToggleBuildings3D}
          aria-pressed={buildings3D}
          title="Show subtle translucent 3D building skylines at city zoom when 3D is active"
        >
          {buildings3D ? 'On (3D)' : 'Off'}
        </button>
      </div>
      <div className="setting-label-row">
        <span className="setting-label">3D Storm Heights</span>
        <button
          type="button"
          className={`chip-toggle ${stormRelief3D ? 'is-on' : ''}`}
          onClick={onToggleStormRelief3D}
          aria-pressed={stormRelief3D}
          title="Sculpt 3D radar storm decks across the US using live NOAA 1 km Enhanced Echo Tops (conus_neet_v18) when 3D is active"
        >
          {stormRelief3D ? 'Measured (US)' : 'Flat'}
        </button>
      </div>
      <div className="setting-label-row">
        <span className="setting-label">Estimated 3D Relief</span>
        <button
          type="button"
          className={`chip-toggle ${estimatedRelief3D ? 'is-on' : ''}`}
          onClick={onToggleEstimatedRelief3D}
          aria-pressed={estimatedRelief3D}
          title="Outside NOAA measured Echo Tops coverage (Canada, Europe, Japan, Global) & HRRR forecasts, estimate 3D storm relief from reflectivity"
        >
          {estimatedRelief3D ? 'Est. Outside US' : 'Off (Measured Only)'}
        </button>
      </div>
    </div>
  );
}

function AirQualitySettingRow(props: {
  airQualityMode: AirQualityMode;
  onCycleAirQuality: () => void;
}) {
  const { airQualityMode, onCycleAirQuality } = props;
  const label =
    airQualityMode === 'aqi' ? 'AQI · Smoke' : airQualityMode === 'uv' ? 'UV Index' : 'Off';
  return (
    <div className="setting-label-row">
      <span className="setting-label">Air Quality &amp; UV</span>
      <button
        type="button"
        className={`chip-toggle is-aqi ${airQualityMode !== 'off' ? 'is-on' : ''}`}
        onClick={onCycleAirQuality}
        aria-pressed={airQualityMode !== 'off'}
        title="Cycle Global US AQI + NOAA Wildfire Smoke Plumes, UV Index, or Off (Q)"
      >
        <Sun size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
        {label}
        <span className="kbd-hint"> (Q)</span>
      </button>
    </div>
  );
}

const ACCUM_MODE_LABELS: Record<PrecipAccumMode, string> = {
  off: 'Off',
  snowFcst: '72h Snow Fcst',
  iceFcst: '72h Ice Fcst',
  qpfFcst: '72h QPF',
  qpe24: '24h Rain',
  qpe72: '72h Rain',
  snow: 'Snow Depth',
};

function PrecipAccumSettingRow(props: {
  precipAccumMode: PrecipAccumMode;
  onCyclePrecipAccum: () => void;
}) {
  const { precipAccumMode, onCyclePrecipAccum } = props;
  const Icon =
    precipAccumMode === 'snow' || precipAccumMode === 'snowFcst' || precipAccumMode === 'iceFcst'
      ? Snowflake
      : CloudRain;
  return (
    <div className="setting-label-row">
      <span className="setting-label">Snow, Ice &amp; Rain Maps</span>
      <button
        type="button"
        className={`chip-toggle is-waves ${precipAccumMode !== 'off' ? 'is-on' : ''}`}
        onClick={onCyclePrecipAccum}
        aria-pressed={precipAccumMode !== 'off'}
        title="Cycle 72h Snow Forecast (NDFD), 72h Ice Forecast (NDFD), 72h Precip Forecast (WPC QPF), Past 24h/72h Rain, Ground Snow Depth, or Off (R)"
      >
        <Icon size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
        {ACCUM_MODE_LABELS[precipAccumMode]}
        <span className="kbd-hint"> (R)</span>
      </button>
    </div>
  );
}

function SnotelSettingRow(props: { snotelEnabled: boolean; onToggleSnotel: () => void }) {
  const { snotelEnabled, onToggleSnotel } = props;
  return (
    <div className="setting-label-row">
      <span className="setting-label">SNOTEL Mountain Snowpack</span>
      <button
        type="button"
        className={`chip-toggle is-waves ${snotelEnabled ? 'is-on' : ''}`}
        onClick={onToggleSnotel}
        aria-pressed={snotelEnabled}
        title="Official USDA NRCS SNOTEL live snow depth, SWE & % of 1991–2020 median across 919 Western US & Alaska mountain sites"
      >
        <Mountain size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
        {snotelEnabled ? 'Live' : 'Off'}
      </button>
    </div>
  );
}

function TropicalSettingRow(props: { tropicalEnabled: boolean; onToggleTropical: () => void }) {
  const { tropicalEnabled, onToggleTropical } = props;
  return (
    <div className="setting-label-row">
      <span className="setting-label">Tropical Cyclones</span>
      <button
        type="button"
        className={`chip-toggle is-fronts ${tropicalEnabled ? 'is-on' : ''}`}
        onClick={onToggleTropical}
        aria-pressed={tropicalEnabled}
        title="Active Tropical Cyclones, NOAA NHC 5-day Forecast Cones, Tracks & Global GDACS Cyclones (H)"
      >
        <Compass size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
        {tropicalEnabled ? 'Active' : 'Off'}
        <span className="kbd-hint"> (H)</span>
      </button>
    </div>
  );
}

function LayersSettingsTab(props: {
  satelliteMode: SatelliteMode;
  onChangeSatelliteMode: (mode: SatelliteMode) => void;
  proMode: boolean;
  cloudOpacity: number;
  onChangeCloudOpacity: (v: number) => void;
  view3D: boolean;
  terrainExaggeration: number;
  onCycleTerrainExaggeration: () => void;
  buildings3D: boolean;
  onToggleBuildings3D: () => void;
  stormRelief3D: boolean;
  onToggleStormRelief3D: () => void;
  estimatedRelief3D: boolean;
  onToggleEstimatedRelief3D: () => void;
  winterPrecip: boolean;
  onToggleWinterPrecip: () => void;
  smoothRadar: boolean;
  onToggleSmooth: () => void;
  autoHiRes: boolean;
  onToggleAutoHiRes: () => void;
  liquidFlow: boolean;
  onToggleLiquidFlow: () => void;
  stormBloom: boolean;
  onToggleStormBloom: () => void;
  measureMode: boolean;
  onToggleMeasureMode: () => void;
  stormTracksEnabled: boolean;
  onToggleStormTracks: () => void;
  lightningEnabled: boolean;
  onToggleLightning: () => void;
  tempEnabled: boolean;
  onToggleTemp: () => void;
  wavesEnabled: boolean;
  onToggleWaves: () => void;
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
  onHidePopover: () => void;
}) {
  const {
    satelliteMode,
    onChangeSatelliteMode,
    proMode,
    cloudOpacity,
    onChangeCloudOpacity,
    view3D,
    terrainExaggeration,
    onCycleTerrainExaggeration,
    buildings3D,
    onToggleBuildings3D,
    stormRelief3D,
    onToggleStormRelief3D,
    estimatedRelief3D,
    onToggleEstimatedRelief3D,
    winterPrecip,
    onToggleWinterPrecip,
    smoothRadar,
    onToggleSmooth,
    autoHiRes,
    onToggleAutoHiRes,
    liquidFlow,
    onToggleLiquidFlow,
    stormBloom,
    onToggleStormBloom,
    measureMode,
    onToggleMeasureMode,
    stormTracksEnabled,
    onToggleStormTracks,
    lightningEnabled,
    onToggleLightning,
    tempEnabled,
    onToggleTemp,
    wavesEnabled,
    onToggleWaves,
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
    onHidePopover,
  } = props;

  return (
    <div className="settings-tab-content">
      <SatelliteLayerSettingsGroup
        satelliteMode={satelliteMode}
        onChangeSatelliteMode={onChangeSatelliteMode}
        proMode={proMode}
        cloudOpacity={cloudOpacity}
        onChangeCloudOpacity={onChangeCloudOpacity}
      />

      <GlobeReliefSettingsGroup
        view3D={view3D}
        terrainExaggeration={terrainExaggeration}
        onCycleTerrainExaggeration={onCycleTerrainExaggeration}
        buildings3D={buildings3D}
        onToggleBuildings3D={onToggleBuildings3D}
        stormRelief3D={stormRelief3D}
        onToggleStormRelief3D={onToggleStormRelief3D}
        estimatedRelief3D={estimatedRelief3D}
        onToggleEstimatedRelief3D={onToggleEstimatedRelief3D}
      />

      <div className="setting-group">
        <span className="setting-label">Radar &amp; Severe Overlays</span>
        <div className="setting-label-row">
          <span className="setting-label">Winter Precip Type</span>
          <button
            type="button"
            className={`chip-toggle ${winterPrecip ? 'is-on' : ''}`}
            onClick={onToggleWinterPrecip}
            aria-pressed={winterPrecip}
            title="Distinguish Rain, Snow, Wintry Mix, and Freezing Rain in Unified & Future Radar"
          >
            {winterPrecip ? 'Rain · Snow · Ice' : 'Pure Reflectivity'}
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Radar Detail</span>
          <button
            type="button"
            className={`chip-toggle ${smoothRadar ? 'is-on' : ''}`}
            onClick={onToggleSmooth}
            aria-pressed={smoothRadar}
            title="Smooth radar texture interpolation vs. crisp unsmoothed native radar gates"
          >
            {smoothRadar ? 'Smooth' : 'Crisp Raw'}
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Zoom Super-Res</span>
          <button
            type="button"
            className={`chip-toggle ${autoHiRes ? 'is-on' : ''}`}
            onClick={onToggleAutoHiRes}
            aria-pressed={autoHiRes}
            title="Automatically fuse local 150 m FAA TDWR & 250 m NEXRAD super-res reflectivity (MRMS-gated clutter QC) when zoomed into US cities"
          >
            {autoHiRes ? 'Auto (150–250m)' : 'Composite (1 km)'}
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">60 FPS Liquid Flow</span>
          <button
            type="button"
            className={`chip-toggle ${liquidFlow ? 'is-on' : ''}`}
            onClick={onToggleLiquidFlow}
            aria-pressed={liquidFlow}
            title="Smooth optical-flow GPU morphing between radar frames"
          >
            {liquidFlow ? 'Optical Flow' : 'Step Frames'}
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Severe-Core Bloom</span>
          <button
            type="button"
            className={`chip-toggle ${stormBloom ? 'is-on' : ''}`}
            onClick={onToggleStormBloom}
            aria-pressed={stormBloom}
            aria-label={`${stormBloom ? 'On' : 'Off'} — Severe-Core Bloom`}
            title="Subtle GPU glow halo around intense >= 45 dBZ cores in Dark mode"
          >
            {stormBloom ? 'On' : 'Off'}
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Distance &amp; Storm ETA</span>
          <button
            type="button"
            className={`chip-toggle ${measureMode ? 'is-on' : ''}`}
            onClick={() => {
              onToggleMeasureMode();
              onHidePopover();
            }}
            aria-pressed={measureMode}
            title="Measure distance, bearing & storm arrival ETA between two map points (M)"
          >
            <Ruler size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
            {measureMode ? 'Measuring' : 'Measure'}
            {!measureMode && <span className="kbd-hint"> (M)</span>}
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">NEXRAD Storm Tracks</span>
          <button
            type="button"
            className={`chip-toggle ${stormTracksEnabled ? 'is-on' : ''}`}
            onClick={onToggleStormTracks}
            aria-pressed={stormTracksEnabled}
            title="Live WSR-88D SCIT storm tracks (observed past trails + variable 15–60m forecast), hail size, Mesocyclone & TVS markers (T)"
          >
            <Compass size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
            {stormTracksEnabled ? 'Active' : 'Off'}
            <span className="kbd-hint"> (T)</span>
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Live Lightning</span>
          <button
            type="button"
            className={`chip-toggle is-lightning ${lightningEnabled ? 'is-on' : ''}`}
            onClick={onToggleLightning}
            aria-pressed={lightningEnabled}
            title="Live 5-min satellite lightning: NOAA GOES-19/18 GLM (Americas & Pacific) + EUMETSAT MTG-LI (Europe, Africa & Middle East) (L)"
          >
            <Zap size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
            {lightningEnabled ? 'Live' : 'Off'}
            <span className="kbd-hint"> (L)</span>
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Surface Temp &amp; Dew Point</span>
          <button
            type="button"
            className={`chip-toggle is-temp ${tempEnabled ? 'is-on' : ''}`}
            onClick={onToggleTemp}
            aria-pressed={tempEnabled}
            title="Live 2 m Surface Temperature & Dew Point comfort gradient with 1-tap Temp / Dew Pt switching on the map pill (E)"
          >
            <Thermometer
              size={12}
              aria-hidden="true"
              style={{ marginRight: 4, verticalAlign: -1 }}
            />
            {tempEnabled ? 'Active' : 'Off'}
            <span className="kbd-hint"> (E)</span>
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Marine Wave Height</span>
          <button
            type="button"
            className={`chip-toggle is-waves ${wavesEnabled ? 'is-on' : ''}`}
            onClick={onToggleWaves}
            aria-pressed={wavesEnabled}
            title="Live Significant Wave Height & Swell direction across Global Oceans and all 5 Great Lakes (O)"
          >
            <Waves size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
            {wavesEnabled ? 'Active' : 'Off'}
            <span className="kbd-hint"> (O)</span>
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Weather Fronts (WPC)</span>
          <button
            type="button"
            className={`chip-toggle is-fronts ${frontsEnabled ? 'is-on' : ''}`}
            onClick={onToggleFronts}
            aria-pressed={frontsEnabled}
            title="NOAA WPC analyzed Cold, Warm, Stationary & Occluded Fronts plus Surface Troughs (G)"
          >
            <Activity size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
            {frontsEnabled ? 'Active' : 'Off'}
            <span className="kbd-hint"> (G)</span>
          </button>
        </div>
        <div className="setting-label-row">
          <span className="setting-label">Surface METARs</span>
          <button
            type="button"
            className={`chip-toggle is-metars ${metarsEnabled ? 'is-on' : ''}`}
            onClick={onToggleMetars}
            aria-pressed={metarsEnabled}
            title="Global live airport METAR stations colored by VFR / MVFR / IFR / LIFR flight category (K)"
          >
            <Plane size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
            {metarsEnabled ? 'Live' : 'Off'}
            <span className="kbd-hint"> (K)</span>
          </button>
        </div>
        <AirQualitySettingRow
          airQualityMode={airQualityMode}
          onCycleAirQuality={onCycleAirQuality}
        />
        <PrecipAccumSettingRow
          precipAccumMode={precipAccumMode}
          onCyclePrecipAccum={onCyclePrecipAccum}
        />
        <SnotelSettingRow snotelEnabled={snotelEnabled} onToggleSnotel={onToggleSnotel} />
        <TropicalSettingRow tropicalEnabled={tropicalEnabled} onToggleTropical={onToggleTropical} />
      </div>
    </div>
  );
}

function FeedsSettingsTab(props: {
  telemetryEnabled: boolean;
  onToggleTelemetry: () => void;
  systemHealth: BaricSystemHealth | null;
}) {
  const { telemetryEnabled, onToggleTelemetry, systemHealth } = props;

  return (
    <div className="settings-tab-content">
      <div className="setting-group">
        <div className="setting-label-row">
          <span className="setting-label">Anonymous Error Reporting</span>
          <button
            type="button"
            className={`chip-toggle ${telemetryEnabled ? 'is-on' : ''}`}
            onClick={onToggleTelemetry}
            aria-pressed={telemetryEnabled}
            aria-label={`${telemetryEnabled ? 'On' : 'Off'} — Anonymous Error Reporting`}
            title="Send anonymized crash & upstream outage counts to Baric Ops (zero location or personal data)"
          >
            {telemetryEnabled ? 'On' : 'Off'}
          </button>
        </div>
        <p className="sat-mode-desc">
          Logs anonymized crash &amp; feed outage counts to auto-detect upstream breaks — zero
          location or personal data.
        </p>
        {systemHealth && systemHealth.upstreams.length > 0 && (
          <details className="settings-health-details">
            <summary className="settings-health-row">
              <span
                className={`health-dot ${systemHealth.ok ? 'is-ok' : 'is-degraded'}`}
                aria-hidden="true"
              />
              <span className="settings-health-text">
                {systemHealth.ok
                  ? `${systemHealth.upstreams.length}/${systemHealth.upstreams.length} Live Feeds Healthy`
                  : `${systemHealth.upstreams.filter((u) => u.ok === 1).length}/${systemHealth.upstreams.length} Feeds Healthy (${systemHealth.upstreams
                      .filter((u) => u.ok !== 1)
                      .map((u) => u.provider)
                      .join(', ')})`}
              </span>
            </summary>
            <ul className="health-upstream-list">
              {systemHealth.upstreams.map((u) => (
                <li key={u.provider}>
                  <span className="health-up-name">
                    <span
                      className={`health-dot ${u.ok === 1 ? 'is-ok' : 'is-degraded'}`}
                      aria-hidden="true"
                    />
                    {u.provider}
                  </span>
                  <span className="mono-val">
                    {u.ok === 1
                      ? u.latency_ms
                        ? `${u.latency_ms}ms`
                        : 'OK'
                      : `HTTP ${u.status_code || 'Err'}`}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      <details className="sources-details" open>
        <summary>Live Public Radar Feeds ({RADAR_PROVIDERS.length})</summary>
        <ul className="sources-list">
          {RADAR_PROVIDERS.map((src) => (
            <li key={src.id}>
              <span className="source-title">
                {src.agency} {src.status === 'beta' && <span className="micro-badge">Beta</span>}
              </span>
              <span className="source-meta">
                {src.region} · {src.resolution}
              </span>
            </li>
          ))}
        </ul>
        <p className="sources-note">
          Browser-direct open government &amp; academic feeds (plus Mapterhorn 3D terrain DEM) —
          optional anonymous outage counts &amp; encrypted push, zero accounts or ad tracking.
        </p>
      </details>
    </div>
  );
}

export default function SettingsPopover(props: SettingsPopoverProps) {
  const {
    isOpen,
    onHidePopover,
    colorSchemePref,
    systemPrefersDark,
    onChangeColorScheme,
    basemap,
    onChangeBasemap,
    units,
    onChangeUnits,
    radarOpacity,
    onChangeOpacity,
    palette,
    onChangePalette,
    activeRegionId,
    onSelectRegion,
    canInstallPwa,
    isStandalonePwa,
    onInstallPwa,
    satelliteMode,
    onChangeSatelliteMode,
    proMode,
    cloudOpacity,
    onChangeCloudOpacity,
    view3D,
    terrainExaggeration,
    onCycleTerrainExaggeration,
    buildings3D,
    onToggleBuildings3D,
    stormRelief3D,
    onToggleStormRelief3D,
    estimatedRelief3D,
    onToggleEstimatedRelief3D,
    winterPrecip,
    onToggleWinterPrecip,
    smoothRadar,
    onToggleSmooth,
    autoHiRes,
    onToggleAutoHiRes,
    liquidFlow,
    onToggleLiquidFlow,
    stormBloom,
    onToggleStormBloom,
    measureMode,
    onToggleMeasureMode,
    stormTracksEnabled,
    onToggleStormTracks,
    lightningEnabled,
    onToggleLightning,
    tempEnabled,
    onToggleTemp,
    wavesEnabled,
    onToggleWaves,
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
    telemetryEnabled,
    onToggleTelemetry,
  } = props;

  const [systemHealth, setSystemHealth] = useState<BaricSystemHealth | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('display');
  const settingsTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const healthAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    healthAbortRef.current?.abort();
    const ctrl = new AbortController();
    healthAbortRef.current = ctrl;
    void fetchBaricSystemHealth(ctrl.signal)
      .then((h) => {
        if (!ctrl.signal.aborted && h) setSystemHealth(h);
      })
      .catch(() => {});
    return () => {
      ctrl.abort();
    };
  }, [isOpen]);

  const handleSettingsTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const curIdx = SETTINGS_TABS.findIndex((t) => t.id === settingsTab);
    const nextIdx = resolveNextSettingsTabIdx(e.key, curIdx, SETTINGS_TABS.length);
    if (nextIdx >= 0) {
      e.preventDefault();
      e.stopPropagation();
      setSettingsTab(SETTINGS_TABS[nextIdx].id);
      settingsTabRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <>
      <div className="popover-header">
        <h2 id="baric-settings-title" className="popover-title">
          Display &amp; Feeds
        </h2>
        <button
          type="button"
          className="icon-mini-btn"
          popoverTarget="baric-settings-popover"
          popoverTargetAction="hide"
          aria-label="Close settings"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div
        className="settings-tablist"
        role="tablist"
        tabIndex={-1}
        aria-label="Settings sections"
        onKeyDown={handleSettingsTabKeyDown}
      >
        {SETTINGS_TABS.map((tab, idx) => (
          <button
            key={tab.id}
            ref={(el) => {
              settingsTabRefs.current[idx] = el;
            }}
            id={`baric-settings-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={settingsTab === tab.id}
            tabIndex={settingsTab === tab.id ? 0 : -1}
            className="settings-tab-btn"
            onClick={() => setSettingsTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div
        role="tabpanel"
        aria-labelledby="baric-settings-tab-display"
        hidden={settingsTab !== 'display'}
      >
        <DisplaySettingsTab
          colorSchemePref={colorSchemePref}
          systemPrefersDark={systemPrefersDark}
          onChangeColorScheme={onChangeColorScheme}
          basemap={basemap}
          onChangeBasemap={onChangeBasemap}
          units={units}
          onChangeUnits={onChangeUnits}
          radarOpacity={radarOpacity}
          onChangeOpacity={onChangeOpacity}
          palette={palette}
          onChangePalette={onChangePalette}
          activeRegionId={activeRegionId}
          onSelectRegion={onSelectRegion}
          canInstallPwa={canInstallPwa}
          isStandalonePwa={isStandalonePwa}
          onInstallPwa={onInstallPwa}
          onHidePopover={onHidePopover}
        />
      </div>

      <div
        role="tabpanel"
        aria-labelledby="baric-settings-tab-layers"
        hidden={settingsTab !== 'layers'}
      >
        <LayersSettingsTab
          satelliteMode={satelliteMode}
          onChangeSatelliteMode={onChangeSatelliteMode}
          proMode={proMode}
          cloudOpacity={cloudOpacity}
          onChangeCloudOpacity={onChangeCloudOpacity}
          view3D={view3D}
          terrainExaggeration={terrainExaggeration}
          onCycleTerrainExaggeration={onCycleTerrainExaggeration}
          buildings3D={buildings3D}
          onToggleBuildings3D={onToggleBuildings3D}
          stormRelief3D={stormRelief3D}
          onToggleStormRelief3D={onToggleStormRelief3D}
          estimatedRelief3D={estimatedRelief3D}
          onToggleEstimatedRelief3D={onToggleEstimatedRelief3D}
          winterPrecip={winterPrecip}
          onToggleWinterPrecip={onToggleWinterPrecip}
          smoothRadar={smoothRadar}
          onToggleSmooth={onToggleSmooth}
          autoHiRes={autoHiRes}
          onToggleAutoHiRes={onToggleAutoHiRes}
          liquidFlow={liquidFlow}
          onToggleLiquidFlow={onToggleLiquidFlow}
          stormBloom={stormBloom}
          onToggleStormBloom={onToggleStormBloom}
          measureMode={measureMode}
          onToggleMeasureMode={onToggleMeasureMode}
          stormTracksEnabled={stormTracksEnabled}
          onToggleStormTracks={onToggleStormTracks}
          lightningEnabled={lightningEnabled}
          onToggleLightning={onToggleLightning}
          tempEnabled={tempEnabled}
          onToggleTemp={onToggleTemp}
          wavesEnabled={wavesEnabled}
          onToggleWaves={onToggleWaves}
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
          onHidePopover={onHidePopover}
        />
      </div>

      <div
        role="tabpanel"
        aria-labelledby="baric-settings-tab-feeds"
        hidden={settingsTab !== 'feeds'}
      >
        <FeedsSettingsTab
          telemetryEnabled={telemetryEnabled}
          onToggleTelemetry={onToggleTelemetry}
          systemHealth={systemHealth}
        />
      </div>
    </>
  );
}
