/**
 * Lightweight, zero-network overlay metadata & formatters shared by eager UI chrome
 * (TopBar, TelemetryBar, Timeline legends) so heavy data fetchers & WebGL2 layers
 * (`satellite.ts`, `marine.ts`, `temperature.ts`, `lightning.ts`) remain strictly lazy-loaded.
 */
import type {
  ResolvedTheme,
  SatelliteMode,
  TempOverlayField,
  UnitPreferences,
  UnitsSystem,
} from '../types/radar';
import { resolveUnitPreferences } from '../utils/units';

export type ActiveSatelliteMode = Exclude<SatelliteMode, 'off'>;

export interface SatelliteLayerSpec {
  mode: ActiveSatelliteMode;
  label: string;
  shortLabel: string;
  chipLabel: string;
  description: string;
  attribution: string;
  opacity: number;
  maxzoom: number;
  proOnly?: boolean;
}

export const SATELLITE_MODE_ORDER: ActiveSatelliteMode[] = [
  'clouds',
  'ir',
  'geocolor',
  'vis',
  'wv',
];

export const SATELLITE_PRO_MODES: ActiveSatelliteMode[] = [
  'night-fog',
  'convection',
  'fire',
  'airmass',
];

export const SATELLITE_LAYERS: Record<ActiveSatelliteMode, SatelliteLayerSpec> = {
  clouds: {
    mode: 'clouds',
    label: 'Global Cloud Cover (IR)',
    shortLabel: 'Clouds',
    chipLabel: 'IR',
    description:
      'Timeline-synced 24/7 clear-sky-transparent clouds (GOES-19/18 5m · Himawari-9 · Global IR)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.8,
    maxzoom: 7,
  },
  ir: {
    mode: 'ir',
    label: 'Enhanced IR (Cloud Tops)',
    shortLabel: 'Enh IR',
    chipLabel: 'Enh',
    description:
      'Animated IR cloud-top temperatures (−30°C to −80°C) synced to timeline (GOES · Himawari · Global)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.82,
    maxzoom: 7,
  },
  geocolor: {
    mode: 'geocolor',
    label: 'Global GeoColor (Day/Night)',
    shortLabel: 'GeoColor',
    chipLabel: 'Geo',
    description:
      'Animated daytime true-color & nighttime clouds (GOES-19/18 5m · Himawari-9 True Color · Meteosat)',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · EUMETSAT · CIRA/SSEC',
    opacity: 0.84,
    maxzoom: 7,
  },
  vis: {
    mode: 'vis',
    label: 'Visible (Daytime)',
    shortLabel: 'Visible',
    chipLabel: 'Vis',
    description:
      'Animated sunlit cloud texture (GOES 5m CONUS · Himawari 10m · Meteosat · transparent at night)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.84,
    maxzoom: 7,
  },
  wv: {
    mode: 'wv',
    label: 'Water Vapor (6.2 µm)',
    shortLabel: 'Water Vapor',
    chipLabel: 'WV',
    description:
      'Animated upper-tropospheric moisture plumes, jet-stream troughs & dry slots (GOES · Himawari · Global)',
    attribution: 'UW-Madison SSEC / NOAA GOES / JMA Himawari',
    opacity: 0.74,
    maxzoom: 7,
  },
  'night-fog': {
    mode: 'night-fog',
    label: 'Night Microphysics (Fog)',
    shortLabel: 'Night Fog',
    chipLabel: 'Fog',
    description:
      'Meteorologist RGB separating low stratus & valley fog (aqua-teal) from mid clouds (green) and high ice (red-magenta)',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.82,
    maxzoom: 7,
    proOnly: true,
  },
  convection: {
    mode: 'convection',
    label: 'Day Convection RGB',
    shortLabel: 'Convection',
    chipLabel: 'Conv',
    description:
      'Daytime RGB lighting up severe updrafts and small-ice overshooting tops in vivid yellow-orange',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.84,
    maxzoom: 7,
    proOnly: true,
  },
  fire: {
    mode: 'fire',
    label: 'Fire & Hotspots RGB',
    shortLabel: 'Fire/Smoke',
    chipLabel: 'Fire',
    description:
      'Shortwave-IR RGB highlighting active wildfire & thermal hotspots in glowing red-yellow through smoke',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.88,
    maxzoom: 7,
    proOnly: true,
  },
  airmass: {
    mode: 'airmass',
    label: 'Air Mass RGB',
    shortLabel: 'Air Mass',
    chipLabel: 'Air',
    description:
      'Synoptic RGB revealing jet streaks, stratospheric PV intrusions (orange-red) & polar vs tropical air',
    attribution: 'NOAA GOES-19/18 · JMA Himawari-9 · SSEC',
    opacity: 0.76,
    maxzoom: 7,
    proOnly: true,
  },
};

/** Max wave height mapped to the top of the GPU color ramp (meters; ~23 ft) */
export const WAVE_COLOR_MAX_M = 7.0;

/**
 * Exact CSS linear-gradient matching `WaveHeightLayer.ts`'s WebGL2 fragment shader ramp.
 */
export const WAVE_GRADIENT_CSS =
  'linear-gradient(to right, #125680 0%, #0ea5e9 11%, #10b981 22%, #bee034 36%, #f59e0b 50%, #f43f5e 71%, #c026d3 100%)';

export function formatWaveHeight(meters: number, units: UnitPreferences | UnitsSystem): string {
  if (!Number.isFinite(meters)) return '—';
  const prefs = resolveUnitPreferences(units);
  if (prefs.distance === 'mi') {
    const ft = meters * 3.28084;
    if (ft < 10) return `${ft.toFixed(1)} ft`;
    return `${Math.round(ft)} ft`;
  }
  if (meters < 10) return `${meters.toFixed(1)} m`;
  return `${Math.round(meters)} m`;
}

/** Temperature colormap range mapped to [0, 1] in `TemperatureLayer.ts` (-35°C .. +45°C) */
export const TEMP_MIN_C = -35;
export const TEMP_MAX_C = 45;

/** Dew point colormap range mapped to [0, 1] in `TemperatureLayer.ts` (-10°C .. +30°C) */
export const DEWPOINT_MIN_C = -10;
export const DEWPOINT_MAX_C = 30;

export const TEMP_GRADIENT_CSS =
  'linear-gradient(to right, #4c1d95 0%, #4338ca 19%, #2563eb 31%, #06b6d4 44%, #10b981 56%, #84cc16 66%, #facc15 74%, #f97316 81%, #ef4444 90%, #d946ef 100%)';

export const DEWPOINT_GRADIENT_CSS =
  'linear-gradient(to right, #64748b 0%, #a8a29e 25%, #38bdf8 45%, #14b8a6 60%, #22c55e 70%, #eab308 78%, #f97316 88%, #d946ef 100%)';

export interface OverlayLegendTick {
  label: string;
  pct: number;
}

function linearScalePct(valC: number, minC: number, maxC: number): number {
  return Math.round(((valC - minC) / (maxC - minC)) * 1000) / 10;
}

/**
 * Returns exact scale-aligned ticks (`pct` in 0..100 matching `TemperatureLayer.ts`
 * and `TEMP_GRADIENT_CSS` / `DEWPOINT_GRADIENT_CSS`) so freezing `32°F / 0°C` sits
 * directly under cyan and warm `75°F` sits directly under yellow at every viewport width.
 */
export function resolveTempLegendTicks(
  field: TempOverlayField,
  units: UnitPreferences,
): OverlayLegendTick[] {
  const isF = units.temp === 'F';
  if (field === 'dewpoint') {
    return isF
      ? [
          { label: '14°', pct: 0 },
          { label: '32°', pct: linearScalePct(0, DEWPOINT_MIN_C, DEWPOINT_MAX_C) },
          { label: '50°', pct: linearScalePct(10, DEWPOINT_MIN_C, DEWPOINT_MAX_C) },
          { label: '68°', pct: linearScalePct(20, DEWPOINT_MIN_C, DEWPOINT_MAX_C) },
          { label: '86°F', pct: 100 },
        ]
      : [
          { label: '-10°', pct: 0 },
          { label: '0°', pct: linearScalePct(0, DEWPOINT_MIN_C, DEWPOINT_MAX_C) },
          { label: '10°', pct: linearScalePct(10, DEWPOINT_MIN_C, DEWPOINT_MAX_C) },
          { label: '20°', pct: linearScalePct(20, DEWPOINT_MIN_C, DEWPOINT_MAX_C) },
          { label: '30°C', pct: 100 },
        ];
  }
  return isF
    ? [
        { label: '-30°', pct: 0 },
        { label: '5°', pct: linearScalePct(-15, TEMP_MIN_C, TEMP_MAX_C) },
        { label: '32°', pct: linearScalePct(0, TEMP_MIN_C, TEMP_MAX_C) },
        { label: '75°', pct: linearScalePct((75 - 32) * (5 / 9), TEMP_MIN_C, TEMP_MAX_C) },
        { label: '110°F', pct: 100 },
      ]
    : [
        { label: '-35°', pct: 0 },
        { label: '-15°', pct: linearScalePct(-15, TEMP_MIN_C, TEMP_MAX_C) },
        { label: '0°', pct: linearScalePct(0, TEMP_MIN_C, TEMP_MAX_C) },
        { label: '25°', pct: linearScalePct(25, TEMP_MIN_C, TEMP_MAX_C) },
        { label: '45°C', pct: 100 },
      ];
}

export interface DewpointComfort {
  label: string;
  color: string;
}

/**
 * Maps 2 m surface dew point (°C) to plain-English human comfort tiers widely used by meteorologists.
 */
export function describeDewpointComfort(dewpointC: number): DewpointComfort {
  if (dewpointC < 10) return { label: 'Dry', color: '#38bdf8' };
  if (dewpointC < 15.6) return { label: 'Comfortable', color: '#14b8a6' };
  if (dewpointC < 18.3) return { label: 'Noticeable', color: '#22c55e' };
  if (dewpointC < 21.1) return { label: 'Muggy', color: '#eab308' };
  if (dewpointC < 23.9) return { label: 'Oppressive', color: '#f97316' };
  return { label: 'Sweltering', color: '#ef4444' };
}

export function buildBaricGlmTileUrl(theme: ResolvedTheme, bucket: number): string {
  return `baric-glm://${theme}/${bucket}/{z}/{x}/{y}`;
}
