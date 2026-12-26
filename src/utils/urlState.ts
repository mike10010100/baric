import type {
  BasemapStyle,
  CompositeMode,
  OverlayState,
  PaletteId,
  SingleSiteProduct,
  SatelliteMode,
  TdwrProduct,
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

const VALID_PALETTES = new Set<PaletteId>([
  'atmospheric',
  'nws',
  'radarscope',
  'colorblind',
]);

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

const VALID_MOMENTS = new Set<SingleSiteProduct>([
  'REF',
  'VEL',
  'SRV',
  'RHO',
  'ZDR',
  'SW',
  'PHI',
]);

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

  const mapRaw = params.get('map');
  if (mapRaw) {
    const parts = mapRaw.split('/');
    if (parts.length === 3) {
      const z = parseFiniteParam(parts[0]);
      const lat = parseFiniteParam(parts[1]);
      const lon = parseFiniteParam(parts[2]);
      if (z !== null && lat !== null && lon !== null) {
        out.map = {
          zoom: clamp(z, 2, 14),
          center: [clamp(lon, -180, 180), clamp(lat, -85, 85)],
        };
        out.hasAnyParam = true;
        out.hasCameraOverride = true;
      }
    }
  }

  const baseRaw = params.get('base')?.trim().toLowerCase();
  if (baseRaw && VALID_BASEMAPS.has(baseRaw as BasemapStyle)) {
    out.basemap = baseRaw as BasemapStyle;
    out.hasAnyParam = true;
  }

  const view3DVal = parseBoolParam(params.get('3d'));
  if (view3DVal !== undefined) {
    out.view3D = view3DVal;
    out.hasAnyParam = true;
  }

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
    const rawNorm = Math.round((((b + 180) % 360) + 360) % 360 - 180);
    const normB = rawNorm === 0 ? 0 : rawNorm;
    if (out.map) {
      out.map.bearing = normB;
    }
    out.hasAnyParam = true;
  }

  const ex = parseFiniteParam(params.get('exag'));
  if (ex !== null) {
    out.terrainExaggeration = Math.round(clamp(ex, 0.5, 3) * 100) / 100;
    out.hasAnyParam = true;
  }

  const bldgVal = parseBoolParam(params.get('bldg'));
  if (bldgVal !== undefined) {
    out.buildings3D = bldgVal;
    out.hasAnyParam = true;
  }

  const reliefVal = parseBoolParam(params.get('relief'));
  if (reliefVal !== undefined) {
    out.stormRelief3D = reliefVal;
    out.hasAnyParam = true;
  }

  const est3dVal = parseBoolParam(params.get('est3d'));
  if (est3dVal !== undefined) {
    out.estimatedRelief3D = est3dVal;
    out.hasAnyParam = true;
  }

  const proVal = parseBoolParam(params.get('pro'));
  if (proVal !== undefined) {
    out.proMode = proVal;
    out.hasAnyParam = true;
  }

  const windRaw = params.get('wind');
  if (windRaw) {
    if (windRaw === '0' || windRaw === 'false') {
      out.windEnabled = false;
      out.hasAnyParam = true;
    } else if (windRaw === '1' || windRaw === 'true') {
      out.windEnabled = true;
      out.windAltitude = '10m';
      out.hasAnyParam = true;
    } else if (VALID_WIND_ALTS.has(windRaw as WindAltitude)) {
      out.windEnabled = true;
      out.windAltitude = windRaw as WindAltitude;
      if (windRaw === 'stacked' && out.view3D === undefined) {
        out.view3D = true;
      }
      out.hasAnyParam = true;
    }
  }

  const isoVal = parseBoolParam(params.get('iso'));
  if (isoVal !== undefined) {
    out.isobarsEnabled = isoVal;
    out.hasAnyParam = true;
  }

  const futureVal = parseBoolParam(params.get('f'));
  if (futureVal !== undefined) {
    out.futureEnabled = futureVal;
    out.hasAnyParam = true;
  }

  const alertsVal = parseBoolParam(params.get('alerts'));
  if (alertsVal !== undefined) {
    out.nwsAlerts = alertsVal;
    out.hasAnyParam = true;
  }

  const satRaw = params.get('sat');
  if (satRaw && VALID_SATS.has(satRaw as SatelliteMode)) {
    out.satellite = satRaw as SatelliteMode;
    out.hasAnyParam = true;
  }

  const spcVal = parseBoolParam(params.get('spc'));
  if (spcVal !== undefined) {
    out.spcOutlook = spcVal;
    if (spcVal) out.proMode = true;
    out.hasAnyParam = true;
  }

  const lsrVal = parseBoolParam(params.get('lsr'));
  if (lsrVal !== undefined) {
    out.stormReports = lsrVal;
    if (lsrVal) out.proMode = true;
    out.hasAnyParam = true;
  }

  const tracksVal = parseBoolParam(params.get('tracks'));
  if (tracksVal !== undefined) {
    out.stormTracks = tracksVal;
    out.hasAnyParam = true;
  }

  const ltgVal = parseBoolParam(params.get('ltg'));
  if (ltgVal !== undefined) {
    out.lightning = ltgVal;
    out.hasAnyParam = true;
  }

  const domesVal = parseBoolParam(params.get('domes'));
  if (domesVal !== undefined) {
    out.radarDomes = domesVal;
    out.hasAnyParam = true;
  }

  const ringsVal = parseBoolParam(params.get('rings'));
  if (ringsVal !== undefined) {
    out.rangeRings = ringsVal;
    out.hasAnyParam = true;
  }

  const modeRaw = params.get('mode');
  if (modeRaw && VALID_MODES.has(modeRaw as CompositeMode)) {
    out.compositeMode = modeRaw as CompositeMode;
    out.hasAnyParam = true;
  }

  const winterVal = parseBoolParam(params.get('winter'));
  if (winterVal !== undefined) {
    out.winterPrecip = winterVal;
    out.hasAnyParam = true;
  }

  const palRaw = params.get('pal');
  if (palRaw && VALID_PALETTES.has(palRaw as PaletteId)) {
    out.palette = palRaw as PaletteId;
    out.hasAnyParam = true;
  }

  const dbzVal = parseFiniteParam(params.get('dbz'));
  if (dbzVal !== null) {
    out.minDbz = Math.round(clamp(dbzVal, 0, 50) / 5) * 5;
    out.hasAnyParam = true;
  }

  const bloomVal = parseBoolParam(params.get('bloom'));
  if (bloomVal !== undefined) {
    out.stormBloom = bloomVal;
    out.hasAnyParam = true;
  }

  const flowVal = parseBoolParam(params.get('flow'));
  if (flowVal !== undefined) {
    out.liquidFlow = flowVal;
    out.hasAnyParam = true;
  }

  const domeRaw = params.get('dome')?.trim().toUpperCase();
  if (domeRaw && /^[A-Z0-9]{3,5}$/.test(domeRaw)) {
    out.domeId = domeRaw;
    out.proMode = true;
    out.hasAnyParam = true;
    out.hasCameraOverride = true;
  }

  const momentRaw = params.get('m')?.trim().toUpperCase();
  if (momentRaw && VALID_MOMENTS.has(momentRaw as SingleSiteProduct)) {
    out.moment = momentRaw as SingleSiteProduct;
    out.hasAnyParam = true;
  }

  const tiltDeg = parseFiniteParam(params.get('t'));
  if (tiltDeg !== null && tiltDeg >= 0.1 && tiltDeg <= 25) {
    out.tiltDeg = Math.round(tiltDeg * 10) / 10;
    out.hasAnyParam = true;
  }

  const splitVal = parseBoolParam(params.get('split'));
  if (splitVal !== undefined) {
    out.splitView = splitVal;
    if (splitVal) out.proMode = true;
    out.hasAnyParam = true;
  }

  const moment2Raw = params.get('m2')?.trim().toUpperCase();
  if (moment2Raw && VALID_MOMENTS.has(moment2Raw as SingleSiteProduct)) {
    out.secondaryMoment = moment2Raw as SingleSiteProduct;
    out.hasAnyParam = true;
  }

  const volVal = parseBoolParam(params.get('vol'));
  if (volVal !== undefined) {
    out.volumetric3D = volVal;
    if (volVal) {
      out.proMode = true;
      out.view3D = true;
    }
    out.hasAnyParam = true;
  }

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

  const tdwrRaw = params.get('tm')?.trim().toLowerCase();
  if (tdwrRaw && VALID_TDWR.has(tdwrRaw as TdwrProduct)) {
    out.tdwrProduct = tdwrRaw as TdwrProduct;
    out.hasAnyParam = true;
  }

  const pinRaw = params.get('pin');
  if (pinRaw) {
    const parts = pinRaw.split(',');
    if (parts.length === 2) {
      const lat = parseFiniteParam(parts[0]);
      const lon = parseFiniteParam(parts[1]);
      if (lat !== null && lon !== null) {
        out.pin = {
          lat: clamp(lat, -85, 85),
          lon: clamp(lon, -180, 180),
        };
        out.hasAnyParam = true;
        out.hasCameraOverride = true;
      }
    }
  }

  return out;
}

/**
 * Serializes current Baric state into a compact URL hash, omitting defaults so links stay crisp.
 */
export function serializeUrlHash(state: ShareableAppState): string {
  const parts: string[] = [];
  const z = safeClamp(state.camera.zoom, 2, 14, 3.7);
  const precision = z >= 8 ? 4 : 3;
  const lat = safeClamp(state.camera.center[1], -85, 85, 42.5).toFixed(precision);
  const lon = safeClamp(state.camera.center[0], -180, 180, -96.5).toFixed(precision);
  parts.push(`map=${z.toFixed(2)}/${lat}/${lon}`);

  if (state.basemap !== 'vector') parts.push(`base=${state.basemap}`);
  if (state.view3D) parts.push('3d=1');
  const pitch = Math.round(safeClamp(state.camera.pitch ?? 0, 0, 75, 0));
  if (state.view3D && pitch >= 2) parts.push(`p=${pitch}`);
  const rawBearing = Number.isFinite(state.camera.bearing) ? state.camera.bearing! : 0;
  const bearing = Math.round(rawBearing);
  if (Math.abs(bearing) >= 2) parts.push(`b=${bearing}`);
  const exag = safeClamp(state.terrainExaggeration, 0.5, 3, 1.35);
  if (state.view3D && Math.abs(exag - 1.35) > 0.05) {
    parts.push(`exag=${exag.toFixed(2)}`);
  }
  if (state.view3D && !state.buildings3D) parts.push('bldg=0');
  if (state.view3D && !state.stormRelief3D) parts.push('relief=0');
  if (state.view3D && state.estimatedRelief3D) parts.push('est3d=1');

  if (state.proMode) parts.push('pro=1');
  if (state.windEnabled) parts.push(`wind=${state.windAltitude}`);
  if (state.isobarsEnabled) parts.push('iso=1');
  if (state.futureEnabled) parts.push('f=1');
  if (!state.overlays.nwsAlerts) parts.push('alerts=0');
  if (state.overlays.satellite !== 'off') parts.push(`sat=${state.overlays.satellite}`);
  if (state.overlays.spcOutlook) parts.push('spc=1');
  if (state.overlays.stormReports) parts.push('lsr=1');
  if (state.overlays.stormTracks) parts.push('tracks=1');
  if (state.overlays.lightning) parts.push('ltg=1');
  if (state.proMode && !state.overlays.radarDomes) parts.push('domes=0');
  if (state.proMode && !state.overlays.rangeRings) parts.push('rings=0');
  if (state.compositeMode !== 'unified') parts.push(`mode=${state.compositeMode}`);
  if (!state.winterPrecip) parts.push('winter=0');
  if (state.palette !== 'atmospheric') parts.push(`pal=${state.palette}`);
  const minDbz = safeClamp(state.minDbz, 0, 50, 0);
  if (minDbz > 0) parts.push(`dbz=${Math.round(minDbz)}`);
  if (state.stormBloom) parts.push('bloom=1');
  if (!state.liquidFlow) parts.push('flow=0');

  if (state.selectedStationId) {
    parts.push(`dome=${encodeURIComponent(state.selectedStationId)}`);
    if (state.selectedStationType === 'TDWR') {
      if (state.tdwrProduct !== 'bref1') parts.push(`tm=${state.tdwrProduct}`);
    } else {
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
      if (state.volumetric3D) {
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
    }
  }

  if (
    state.selectedPin &&
    Number.isFinite(state.selectedPin.lat) &&
    Number.isFinite(state.selectedPin.lon)
  ) {
    parts.push(
      `pin=${clamp(state.selectedPin.lat, -85, 85).toFixed(4)},${clamp(state.selectedPin.lon, -180, 180).toFixed(4)}`,
    );
  }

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
