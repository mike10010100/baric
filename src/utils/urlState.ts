import type {
  AirQualityMode,
  BasemapStyle,
  CompositeMode,
  ForecastAccumStep,
  OverlayState,
  PaletteId,
  PrecipAccumMode,
  SingleSiteProduct,
  SatelliteMode,
  TdwrProduct,
  TempOverlayField,
  WindAltitude,
} from '../types/radar';

export interface CameraView {
  center: [number, number]; // [lon, lat]
  zoom: number;
  bearing?: number;
  pitch?: number;
}

export interface ParsedUrlState {
  hasAnyParam: boolean;
  hasCameraOverride: boolean;
  map?: CameraView;
  basemap?: BasemapStyle;
  view3D?: boolean;
  terrainExaggeration?: number;
  buildings3D?: boolean;
  stormRelief3D?: boolean;
  estimatedRelief3D?: boolean;
  proMode?: boolean;
  windEnabled?: boolean;
  windAltitude?: WindAltitude;
  isobarsEnabled?: boolean;
  frontsEnabled?: boolean;
  metarsEnabled?: boolean;
  snotelEnabled?: boolean;
  airQualityMode?: AirQualityMode;
  precipAccumMode?: PrecipAccumMode;
  forecastAccumStep?: ForecastAccumStep;
  tropicalEnabled?: boolean;
  wavesEnabled?: boolean;
  tempEnabled?: boolean;
  tempField?: TempOverlayField;
  futureEnabled?: boolean;
  nwsAlerts?: boolean;
  satellite?: SatelliteMode;
  spcOutlook?: boolean;
  stormReports?: boolean;
  stormTracks?: boolean;
  lightning?: boolean;
  radarDomes?: boolean;
  rangeRings?: boolean;
  compositeMode?: CompositeMode;
  winterPrecip?: boolean;
  palette?: PaletteId;
  minDbz?: number;
  stormBloom?: boolean;
  liquidFlow?: boolean;
  domeId?: string;
  moment?: SingleSiteProduct;
  tiltDeg?: number;
  splitView?: boolean;
  secondaryMoment?: SingleSiteProduct;
  volumetric3D?: boolean;
  volCutoffDbz?: number;
  volExaggeration?: number;
  volDensity?: number;
  tdwrProduct?: TdwrProduct;
  pin?: { lat: number; lon: number };
}

export interface ShareableAppState {
  camera: CameraView;
  basemap: BasemapStyle;
  view3D: boolean;
  terrainExaggeration: number;
  buildings3D: boolean;
  stormRelief3D: boolean;
  estimatedRelief3D: boolean;
  proMode: boolean;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  isobarsEnabled: boolean;
  frontsEnabled?: boolean;
  metarsEnabled?: boolean;
  snotelEnabled?: boolean;
  airQualityMode?: AirQualityMode;
  precipAccumMode?: PrecipAccumMode;
  forecastAccumStep?: ForecastAccumStep;
  tropicalEnabled?: boolean;
  wavesEnabled: boolean;
  tempEnabled: boolean;
  tempField?: TempOverlayField;
  futureEnabled: boolean;
  overlays: OverlayState;
  compositeMode: CompositeMode;
  winterPrecip: boolean;
  palette: PaletteId;
  minDbz: number;
  stormBloom: boolean;
  liquidFlow: boolean;
  selectedStationId: string | null;
  selectedStationType: 'WSR-88D' | 'TDWR' | null;
  selectedMoment: SingleSiteProduct;
  selectedElevationDeg: number;
  splitView: boolean;
  secondaryMoment: SingleSiteProduct;
  volumetric3D: boolean;
  volCutoffDbz: number;
  volExaggeration: number;
  volDensity: number;
  tdwrProduct: TdwrProduct;
  selectedPin: { lat: number; lon: number } | null;
}

const VALID_MODES = new Set<CompositeMode>([
  'unified',
  'canada-eccc',
  'na-eccc',
  'us-noaa',
  'us-ptype',
  'us-iem',
  'europe-beta',
  'japan-jma',
]);

const VALID_PALETTES = new Set<PaletteId>(['atmospheric', 'nws', 'radarscope', 'colorblind']);

const VALID_BASEMAPS = new Set<BasemapStyle>(['vector', 'satellite', 'night', 'earth']);

const VALID_SATS = new Set<SatelliteMode>([
  'off',
  'clouds',
  'ir',
  'geocolor',
  'vis',
  'wv',
  'night-fog',
  'convection',
  'fire',
  'airmass',
]);

const VALID_WIND_ALTS = new Set<WindAltitude>(['10m', '850hPa', '250hPa', 'stacked']);

const VALID_MOMENTS = new Set<SingleSiteProduct>(['REF', 'VEL', 'SRV', 'RHO', 'ZDR', 'SW', 'PHI']);

const VALID_TDWR = new Set<TdwrProduct>(['bref1', 'bvel']);

const MAX_URL_HASH_CHARS = 4096;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function safeClamp(n: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

function parseFiniteParam(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === '1' || norm === 'true') return true;
  if (norm === '0' || norm === 'false') return false;
  return undefined;
}

function parseEnumParam<T extends string>(
  raw: string | null,
  valid: ReadonlySet<T>,
  transform?: 'lower' | 'upper',
): T | undefined {
  if (!raw) return undefined;
  let normalized = raw;
  if (transform === 'lower') normalized = raw.trim().toLowerCase();
  else if (transform === 'upper') normalized = raw.trim().toUpperCase();
  return valid.has(normalized as T) ? (normalized as T) : undefined;
}

function applyBoolField(
  params: URLSearchParams,
  key: string,
  out: ParsedUrlState,
  assign: (val: boolean) => void,
): void {
  const val = parseBoolParam(params.get(key));
  if (val === undefined) return;
  assign(val);
  out.hasAnyParam = true;
}

function parseMapCenterZoomParam(params: URLSearchParams, out: ParsedUrlState): void {
  const mapRaw = params.get('map');
  if (!mapRaw) return;
  const parts = mapRaw.split('/');
  if (parts.length !== 3) return;
  const z = parseFiniteParam(parts[0]);
  const lat = parseFiniteParam(parts[1]);
  const lon = parseFiniteParam(parts[2]);
  if (z === null || lat === null || lon === null) return;
  out.map = {
    zoom: clamp(z, 2, 14),
    center: [clamp(lon, -180, 180), clamp(lat, -85, 85)],
  };
  out.hasAnyParam = true;
  out.hasCameraOverride = true;
}

function parseMapCameraParams(params: URLSearchParams, out: ParsedUrlState): void {
  parseMapCenterZoomParam(params, out);

  const p = parseFiniteParam(params.get('p'));
  if (p !== null) {
    const clampedP = Math.round(clamp(p, 0, 75));
    if (!out.map) {
      out.map = { center: [-96.5, 42.5], zoom: 3.7, pitch: clampedP };
    } else {
      out.map.pitch = clampedP;
    }
    if (clampedP >= 5 && out.view3D === undefined) {
      out.view3D = true;
    }
    out.hasAnyParam = true;
  }

  const b = parseFiniteParam(params.get('b'));
  if (b !== null) {
    const rawNorm = Math.round(((((b + 180) % 360) + 360) % 360) - 180);
    const normB = rawNorm === 0 ? 0 : rawNorm;
    if (out.map) {
      out.map.bearing = normB;
    }
    out.hasAnyParam = true;
  }
}

function parse3DAndBasemapParams(params: URLSearchParams, out: ParsedUrlState): void {
  const baseVal = parseEnumParam(params.get('base'), VALID_BASEMAPS, 'lower');
  if (baseVal) {
    out.basemap = baseVal;
    out.hasAnyParam = true;
  }

  applyBoolField(params, '3d', out, (v) => {
    out.view3D = v;
  });

  const ex = parseFiniteParam(params.get('exag'));
  if (ex !== null) {
    out.terrainExaggeration = Math.round(clamp(ex, 0.5, 3) * 100) / 100;
    out.hasAnyParam = true;
  }

  applyBoolField(params, 'bldg', out, (v) => {
    out.buildings3D = v;
  });
  applyBoolField(params, 'relief', out, (v) => {
    out.stormRelief3D = v;
  });
  applyBoolField(params, 'est3d', out, (v) => {
    out.estimatedRelief3D = v;
  });
}

function parseWindParam(params: URLSearchParams, out: ParsedUrlState): void {
  const windRaw = params.get('wind');
  if (!windRaw) return;
  if (windRaw === '0' || windRaw === 'false') {
    out.windEnabled = false;
    out.hasAnyParam = true;
    return;
  }
  if (windRaw === '1' || windRaw === 'true') {
    out.windEnabled = true;
    out.windAltitude = '10m';
    out.hasAnyParam = true;
    return;
  }
  const alt = parseEnumParam(windRaw, VALID_WIND_ALTS);
  if (!alt) return;
  out.windEnabled = true;
  out.windAltitude = alt;
  if (alt === 'stacked' && out.view3D === undefined) {
    out.view3D = true;
  }
  out.hasAnyParam = true;
}

function parseTempParam(params: URLSearchParams, out: ParsedUrlState): void {
  const raw = params.get('temp')?.trim().toLowerCase();
  if (!raw) return;
  if (raw === 'dew' || raw === 'dewpoint' || raw === 'dp') {
    out.tempEnabled = true;
    out.tempField = 'dewpoint';
    out.hasAnyParam = true;
  } else if (raw === '1' || raw === 'true' || raw === 'temp') {
    out.tempEnabled = true;
    out.tempField = 'temp';
    out.hasAnyParam = true;
  } else if (raw === '0' || raw === 'false' || raw === 'off') {
    out.tempEnabled = false;
    out.hasAnyParam = true;
  }
}

const ACCUM_URL_MAP: Record<string, PrecipAccumMode> = {
  '24h': 'qpe24',
  qpe24: 'qpe24',
  '1': 'qpe24',
  '72h': 'qpe72',
  qpe72: 'qpe72',
  snow: 'snow',
  'snow-fcst': 'snowFcst',
  snowfcst: 'snowFcst',
  'ice-fcst': 'iceFcst',
  icefcst: 'iceFcst',
  'qpf-fcst': 'qpfFcst',
  qpf: 'qpfFcst',
  '0': 'off',
  off: 'off',
};

function parseAccumAndStepParams(params: URLSearchParams, out: ParsedUrlState): void {
  const accumRaw = params.get('accum')?.toLowerCase();
  if (accumRaw && Object.hasOwn(ACCUM_URL_MAP, accumRaw)) {
    out.precipAccumMode = ACCUM_URL_MAP[accumRaw];
    out.hasAnyParam = true;
  }
  const fstepRaw = params.get('fstep')?.toLowerCase();
  if (fstepRaw === 'total' || fstepRaw === '72h') {
    out.forecastAccumStep = 'total';
    out.hasAnyParam = true;
    return;
  }
  if (!fstepRaw) return;
  const parsedStep = Number(fstepRaw);
  if (Number.isFinite(parsedStep) && parsedStep >= 0 && parsedStep <= 66) {
    out.forecastAccumStep = Math.floor(parsedStep / 6) * 6;
    out.hasAnyParam = true;
  }
}

function parseOverlayParams(params: URLSearchParams, out: ParsedUrlState): void {
  // Accept both `&nerd=1` and legacy `&pro=1` so existing shared links keep working
  const nerdVal = parseBoolParam(params.get('nerd')) ?? parseBoolParam(params.get('pro'));
  if (nerdVal !== undefined) {
    out.proMode = nerdVal;
    out.hasAnyParam = true;
  }

  parseWindParam(params, out);

  applyBoolField(params, 'iso', out, (v) => {
    out.isobarsEnabled = v;
  });
  applyBoolField(params, 'fronts', out, (v) => {
    out.frontsEnabled = v;
  });
  applyBoolField(params, 'metars', out, (v) => {
    out.metarsEnabled = v;
  });
  applyBoolField(params, 'snotel', out, (v) => {
    out.snotelEnabled = v;
  });
  const aqRaw = params.get('aqi');
  if (aqRaw === '1' || aqRaw === 'aqi' || aqRaw === 'smoke') {
    out.airQualityMode = 'aqi';
    out.hasAnyParam = true;
  } else if (aqRaw === 'uv') {
    out.airQualityMode = 'uv';
    out.hasAnyParam = true;
  } else if (aqRaw === '0' || aqRaw === 'off') {
    out.airQualityMode = 'off';
    out.hasAnyParam = true;
  }
  parseAccumAndStepParams(params, out);
  applyBoolField(params, 'tropical', out, (v) => {
    out.tropicalEnabled = v;
  });
  applyBoolField(params, 'waves', out, (v) => {
    out.wavesEnabled = v;
  });
  parseTempParam(params, out);
  applyBoolField(params, 'f', out, (v) => {
    out.futureEnabled = v;
  });
  applyBoolField(params, 'alerts', out, (v) => {
    out.nwsAlerts = v;
  });

  const satVal = parseEnumParam(params.get('sat'), VALID_SATS);
  if (satVal) {
    out.satellite = satVal;
    out.hasAnyParam = true;
  }

  applyBoolField(params, 'spc', out, (v) => {
    out.spcOutlook = v;
    if (v) out.proMode = true;
  });
  applyBoolField(params, 'lsr', out, (v) => {
    out.stormReports = v;
    if (v) out.proMode = true;
  });
  applyBoolField(params, 'tracks', out, (v) => {
    out.stormTracks = v;
  });
  applyBoolField(params, 'ltg', out, (v) => {
    out.lightning = v;
  });
  applyBoolField(params, 'domes', out, (v) => {
    out.radarDomes = v;
  });
  applyBoolField(params, 'rings', out, (v) => {
    out.rangeRings = v;
  });
}

function parseCompositeAndStyleParams(params: URLSearchParams, out: ParsedUrlState): void {
  const modeVal = parseEnumParam(params.get('mode'), VALID_MODES);
  if (modeVal) {
    out.compositeMode = modeVal;
    out.hasAnyParam = true;
  }

  applyBoolField(params, 'winter', out, (v) => {
    out.winterPrecip = v;
  });

  const palVal = parseEnumParam(params.get('pal'), VALID_PALETTES);
  if (palVal) {
    out.palette = palVal;
    out.hasAnyParam = true;
  }

  const dbzVal = parseFiniteParam(params.get('dbz'));
  if (dbzVal !== null) {
    out.minDbz = Math.round(clamp(dbzVal, 0, 50) / 5) * 5;
    out.hasAnyParam = true;
  }

  applyBoolField(params, 'bloom', out, (v) => {
    out.stormBloom = v;
  });
  applyBoolField(params, 'flow', out, (v) => {
    out.liquidFlow = v;
  });
}

function parseSingleSiteParams(params: URLSearchParams, out: ParsedUrlState): void {
  const domeRaw = params.get('dome')?.trim().toUpperCase();
  if (domeRaw && /^[A-Z0-9]{3,5}$/.test(domeRaw)) {
    out.domeId = domeRaw;
    out.proMode = true;
    out.hasAnyParam = true;
    out.hasCameraOverride = true;
  }

  const momentVal = parseEnumParam(params.get('m'), VALID_MOMENTS, 'upper');
  if (momentVal) {
    out.moment = momentVal;
    out.hasAnyParam = true;
  }

  const tiltDeg = parseFiniteParam(params.get('t'));
  if (tiltDeg !== null && tiltDeg >= 0.1 && tiltDeg <= 25) {
    out.tiltDeg = Math.round(tiltDeg * 10) / 10;
    out.hasAnyParam = true;
  }

  applyBoolField(params, 'split', out, (v) => {
    out.splitView = v;
    if (v) out.proMode = true;
  });

  const moment2Val = parseEnumParam(params.get('m2'), VALID_MOMENTS, 'upper');
  if (moment2Val) {
    out.secondaryMoment = moment2Val;
    out.hasAnyParam = true;
  }

  applyBoolField(params, 'vol', out, (v) => {
    out.volumetric3D = v;
    if (v) {
      out.proMode = true;
      out.view3D = true;
    }
  });

  const vDbz = parseFiniteParam(params.get('vdbz'));
  if (vDbz !== null) {
    out.volCutoffDbz = Math.round(clamp(vDbz, 5, 45));
    out.hasAnyParam = true;
  }

  const vExag = parseFiniteParam(params.get('vexag'));
  if (vExag !== null) {
    out.volExaggeration = Math.round(clamp(vExag, 1, 4) * 10) / 10;
    out.hasAnyParam = true;
  }

  const vDens = parseFiniteParam(params.get('vdens'));
  if (vDens !== null) {
    out.volDensity = Math.round(clamp(vDens, 0.4, 1.6) * 100) / 100;
    out.hasAnyParam = true;
  }

  const tdwrVal = parseEnumParam(params.get('tm'), VALID_TDWR, 'lower');
  if (tdwrVal) {
    out.tdwrProduct = tdwrVal;
    out.hasAnyParam = true;
  }
}

function parsePinParam(params: URLSearchParams, out: ParsedUrlState): void {
  const pinRaw = params.get('pin');
  if (!pinRaw) return;
  const parts = pinRaw.split(',');
  if (parts.length !== 2) return;
  const lat = parseFiniteParam(parts[0]);
  const lon = parseFiniteParam(parts[1]);
  if (lat === null || lon === null) return;
  out.pin = {
    lat: clamp(lat, -85, 85),
    lon: clamp(lon, -180, 180),
  };
  out.hasAnyParam = true;
  out.hasCameraOverride = true;
}

/**
 * Parses Baric's shareable URL hash (`#map=6.70/40.865/-72.864&pro=1&dome=KOKX&m=VEL`).
 * Strictly validates and clamps every field so malformed URLs degrade safely.
 */
export function parseUrlHash(hash: string): ParsedUrlState {
  if (typeof hash !== 'string') {
    return { hasAnyParam: false, hasCameraOverride: false };
  }
  const stripped = hash.startsWith('#') ? hash.slice(1) : hash;
  const cleaned = stripped.slice(0, MAX_URL_HASH_CHARS);
  if (!cleaned.trim()) {
    return { hasAnyParam: false, hasCameraOverride: false };
  }

  const params = new URLSearchParams(cleaned);
  const out: ParsedUrlState = {
    hasAnyParam: false,
    hasCameraOverride: false,
  };

  parse3DAndBasemapParams(params, out);
  parseMapCameraParams(params, out);
  parseOverlayParams(params, out);
  parseCompositeAndStyleParams(params, out);
  parseSingleSiteParams(params, out);
  parsePinParam(params, out);

  return out;
}

function appendCameraAnd3DParams(parts: string[], state: ShareableAppState): void {
  const z = safeClamp(state.camera.zoom, 2, 14, 3.7);
  const precision = z >= 8 ? 4 : 3;
  const lat = safeClamp(state.camera.center[1], -85, 85, 42.5).toFixed(precision);
  const lon = safeClamp(state.camera.center[0], -180, 180, -96.5).toFixed(precision);
  parts.push(`map=${z.toFixed(2)}/${lat}/${lon}`);

  if (state.basemap !== 'vector') parts.push(`base=${state.basemap}`);
  if (state.view3D) parts.push('3d=1');
  const pitch = Math.round(safeClamp(state.camera.pitch ?? 0, 0, 75, 0));
  if (state.view3D && pitch >= 2) parts.push(`p=${pitch}`);
  const rawBearing = Number.isFinite(state.camera.bearing) ? (state.camera.bearing ?? 0) : 0;
  const bearing = Math.round(rawBearing);
  if (Math.abs(bearing) >= 2) parts.push(`b=${bearing}`);

  if (!state.view3D) return;
  const exag = safeClamp(state.terrainExaggeration, 0.5, 3, 1.35);
  if (Math.abs(exag - 1.35) > 0.05) {
    parts.push(`exag=${exag.toFixed(2)}`);
  }
  if (!state.buildings3D) parts.push('bldg=0');
  if (!state.stormRelief3D) parts.push('relief=0');
  if (state.estimatedRelief3D) parts.push('est3d=1');
}

function appendOverlayParams(parts: string[], state: ShareableAppState): void {
  const entries: Array<[boolean, string]> = [
    [state.proMode, 'nerd=1'],
    [state.windEnabled, `wind=${state.windAltitude}`],
    [state.isobarsEnabled, 'iso=1'],
    [Boolean(state.frontsEnabled), 'fronts=1'],
    [Boolean(state.metarsEnabled), 'metars=1'],
    [Boolean(state.snotelEnabled), 'snotel=1'],
    [state.airQualityMode === 'aqi', 'aqi=1'],
    [state.airQualityMode === 'uv', 'aqi=uv'],
    [state.precipAccumMode === 'qpe24', 'accum=24h'],
    [state.precipAccumMode === 'qpe72', 'accum=72h'],
    [state.precipAccumMode === 'snow', 'accum=snow'],
    [state.precipAccumMode === 'snowFcst', 'accum=snow-fcst'],
    [state.precipAccumMode === 'iceFcst', 'accum=ice-fcst'],
    [state.precipAccumMode === 'qpfFcst', 'accum=qpf-fcst'],
    [
      (state.precipAccumMode === 'snowFcst' ||
        state.precipAccumMode === 'iceFcst' ||
        state.precipAccumMode === 'qpfFcst') &&
        typeof state.forecastAccumStep === 'number',
      `fstep=${typeof state.forecastAccumStep === 'number' ? Math.floor(Math.max(0, Math.min(66, state.forecastAccumStep)) / 6) * 6 : 0}`,
    ],
    [Boolean(state.tropicalEnabled), 'tropical=1'],
    [state.wavesEnabled, 'waves=1'],
    [state.tempEnabled, state.tempField === 'dewpoint' ? 'temp=dew' : 'temp=1'],
    [state.futureEnabled, 'f=1'],
    [!state.overlays.nwsAlerts, 'alerts=0'],
    [state.overlays.satellite !== 'off', `sat=${state.overlays.satellite}`],
    [state.overlays.spcOutlook, 'spc=1'],
    [state.overlays.stormReports, 'lsr=1'],
    [state.overlays.stormTracks, 'tracks=1'],
    [state.overlays.lightning, 'ltg=1'],
    [state.proMode && !state.overlays.radarDomes, 'domes=0'],
    [state.proMode && !state.overlays.rangeRings, 'rings=0'],
  ];
  for (const [cond, param] of entries) {
    if (cond) parts.push(param);
  }
}

function appendCompositeAndStyleParams(parts: string[], state: ShareableAppState): void {
  if (state.compositeMode !== 'unified') parts.push(`mode=${state.compositeMode}`);
  if (!state.winterPrecip) parts.push('winter=0');
  if (state.palette !== 'atmospheric') parts.push(`pal=${state.palette}`);
  const minDbz = safeClamp(state.minDbz, 0, 50, 0);
  if (minDbz > 0) parts.push(`dbz=${Math.round(minDbz)}`);
  if (state.stormBloom) parts.push('bloom=1');
  if (!state.liquidFlow) parts.push('flow=0');
}

function appendVolumetricParams(parts: string[], state: ShareableAppState): void {
  if (!state.volumetric3D) return;
  parts.push('vol=1');
  const vDbz = safeClamp(state.volCutoffDbz, 5, 45, 15);
  if (Math.abs(vDbz - 15) >= 1) {
    parts.push(`vdbz=${Math.round(vDbz)}`);
  }
  const vExag = safeClamp(state.volExaggeration, 1, 4, 2.2);
  if (Math.abs(vExag - 2.2) >= 0.1) {
    parts.push(`vexag=${vExag.toFixed(1)}`);
  }
  const vDens = safeClamp(state.volDensity, 0.4, 1.6, 1.1);
  if (Math.abs(vDens - 1.1) >= 0.04) {
    parts.push(`vdens=${vDens.toFixed(2)}`);
  }
}

function appendSingleSiteParams(parts: string[], state: ShareableAppState): void {
  if (!state.selectedStationId) return;
  parts.push(`dome=${encodeURIComponent(state.selectedStationId)}`);
  if (state.selectedStationType === 'TDWR') {
    if (state.tdwrProduct !== 'bref1') parts.push(`tm=${state.tdwrProduct}`);
    return;
  }
  if (state.selectedMoment !== 'REF') parts.push(`m=${state.selectedMoment}`);
  const tiltRounded = Math.round(safeClamp(state.selectedElevationDeg, 0.1, 25, 0.5) * 10) / 10;
  if (Math.abs(tiltRounded - 0.5) > 0.05) {
    parts.push(`t=${tiltRounded.toFixed(1)}`);
  }
  if (state.splitView) {
    parts.push('split=1');
    if (state.secondaryMoment !== 'VEL') {
      parts.push(`m2=${state.secondaryMoment}`);
    }
  }
  appendVolumetricParams(parts, state);
}

function appendPinParam(parts: string[], state: ShareableAppState): void {
  if (
    state.selectedPin &&
    Number.isFinite(state.selectedPin.lat) &&
    Number.isFinite(state.selectedPin.lon)
  ) {
    parts.push(
      `pin=${clamp(state.selectedPin.lat, -85, 85).toFixed(4)},${clamp(state.selectedPin.lon, -180, 180).toFixed(4)}`,
    );
  }
}

/**
 * Serializes current Baric state into a compact URL hash, omitting defaults so links stay crisp.
 */
export function serializeUrlHash(state: ShareableAppState): string {
  const parts: string[] = [];
  appendCameraAnd3DParams(parts, state);
  appendOverlayParams(parts, state);
  appendCompositeAndStyleParams(parts, state);
  appendSingleSiteParams(parts, state);
  appendPinParam(parts, state);
  return `#${parts.join('&')}`;
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const field = Object.assign(document.createElement('textarea'), { value: text });
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

/**
 * Copies text via Async Clipboard API with synchronous fallback per modern-web-guidance/copy-button.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy execCommand copy
  }
  return legacyCopy(text);
}
