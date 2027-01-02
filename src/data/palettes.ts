import type { PaletteId, PrecipType, SingleSiteProduct } from '../types/radar';

/**
 * Compact 1-byte-per-pixel precipitation field encoding:
 * - Bits 0..5 (0..63): normalized intensity (0 = clear sky, 1..63 -> 0..75 dBZ)
 * - Bits 6..7 (0..3):  precipitation class (0=Rain, 1=Snow, 2=Wintry Mix, 3=Freezing Rain)
 */
export const PRECIP_RAIN = 0;
export const PRECIP_SNOW = 1;
export const PRECIP_MIX = 2;
export const PRECIP_ICE = 3;
export const PRECIP_INTENSITY_MASK = 63;
export const PRECIP_CLASS_SHIFT = 6;

export type PrecipClassCode = 0 | 1 | 2 | 3;

export function precipClassToType(code: number): PrecipType {
  if (code === PRECIP_SNOW) return 'snow';
  if (code === PRECIP_MIX) return 'mix';
  if (code === PRECIP_ICE) return 'ice';
  return 'rain';
}

export interface ColorStop {
  value: number;
  rgba: [number, number, number, number];
}

export interface PaletteMeta {
  id: PaletteId;
  name: string;
  tagline: string;
  rainStops: ColorStop[]; // dBZ domain: 0..75
  snowStops: ColorStop[]; // normalized intensity 0..1
  mixStops: ColorStop[]; // normalized intensity 0..1 (sleet / rain-snow mix)
  iceStops: ColorStop[]; // normalized intensity 0..1 (freezing rain / ice)
}

/**
 * Interpolates a sorted array of ColorStops into a 256-entry RGBA Uint8Array LUT.
 */
export function buildLut(stops: ColorStop[], minVal: number, maxVal: number): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  if (!stops.length) return lut;
  const safeMin = Number.isFinite(minVal) ? minVal : 0;
  const safeMax = Number.isFinite(maxVal) ? maxVal : safeMin + 1;
  const span = safeMax - safeMin || 1;
  for (let i = 0; i < 256; i++) {
    const val = safeMin + (i / 255) * span;
    const rgba = sampleStops(stops, val);
    const o = i * 4;
    lut[o] = rgba[0];
    lut[o + 1] = rgba[1];
    lut[o + 2] = rgba[2];
    lut[o + 3] = rgba[3];
  }
  return lut;
}

export function sampleStops(stops: ColorStop[], value: number): [number, number, number, number] {
  if (!stops.length) return [0, 0, 0, 0];
  if (!Number.isFinite(value) || value <= stops[0].value) return stops[0].rgba;
  const last = stops[stops.length - 1];
  if (value >= last.value) return last.rgba;

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (value >= a.value && value <= b.value) {
      const t = (value - a.value) / (b.value - a.value || 1);
      return [
        Math.round(a.rgba[0] + (b.rgba[0] - a.rgba[0]) * t),
        Math.round(a.rgba[1] + (b.rgba[1] - a.rgba[1]) * t),
        Math.round(a.rgba[2] + (b.rgba[2] - a.rgba[2]) * t),
        Math.round(a.rgba[3] + (b.rgba[3] - a.rgba[3]) * t),
      ];
    }
  }
  return last.rgba;
}

export const RADAR_PALETTES: Record<PaletteId, PaletteMeta> = {
  atmospheric: {
    id: 'atmospheric',
    name: 'Atmospheric',
    tagline: 'Luminous cyan-cobalt-magenta',
    rainStops: [
      { value: 0, rgba: [14, 165, 233, 0] },
      { value: 6, rgba: [20, 184, 166, 32] },
      { value: 14, rgba: [34, 211, 238, 128] },
      { value: 22, rgba: [14, 165, 233, 186] },
      { value: 30, rgba: [59, 130, 246, 216] },
      { value: 38, rgba: [99, 102, 241, 232] },
      { value: 45, rgba: [168, 85, 247, 242] },
      { value: 52, rgba: [236, 72, 153, 248] },
      { value: 58, rgba: [244, 63, 94, 252] },
      { value: 64, rgba: [251, 146, 60, 255] },
      { value: 70, rgba: [253, 224, 71, 255] },
      { value: 75, rgba: [255, 251, 235, 255] },
    ],
    snowStops: [
      { value: 0.0, rgba: [172, 206, 242, 0] },
      { value: 0.09, rgba: [156, 198, 244, 152] },
      { value: 0.24, rgba: [182, 216, 252, 212] },
      { value: 0.42, rgba: [152, 196, 252, 238] },
      { value: 0.66, rgba: [216, 234, 255, 250] },
      { value: 1.0, rgba: [248, 252, 255, 255] },
    ],
    mixStops: [
      { value: 0.0, rgba: [216, 180, 254, 0] },
      { value: 0.1, rgba: [216, 180, 254, 134] },
      { value: 0.32, rgba: [192, 132, 252, 202] },
      { value: 0.58, rgba: [168, 85, 247, 234] },
      { value: 0.82, rgba: [147, 51, 234, 248] },
      { value: 1.0, rgba: [233, 213, 255, 255] },
    ],
    iceStops: [
      { value: 0.0, rgba: [251, 182, 206, 0] },
      { value: 0.1, rgba: [249, 168, 212, 144] },
      { value: 0.32, rgba: [244, 114, 182, 212] },
      { value: 0.58, rgba: [236, 72, 153, 240] },
      { value: 0.82, rgba: [219, 39, 119, 252] },
      { value: 1.0, rgba: [253, 242, 248, 255] },
    ],
  },
  nws: {
    id: 'nws',
    name: 'NWS Classic',
    tagline: 'Traditional green-yellow-red',
    rainStops: [
      { value: 0, rgba: [4, 233, 231, 0] },
      { value: 6, rgba: [4, 233, 231, 45] },
      { value: 15, rgba: [1, 159, 244, 155] },
      { value: 22, rgba: [2, 253, 2, 195] },
      { value: 30, rgba: [1, 197, 1, 220] },
      { value: 37, rgba: [0, 142, 0, 235] },
      { value: 42, rgba: [253, 248, 2, 242] },
      { value: 48, rgba: [229, 188, 0, 248] },
      { value: 53, rgba: [253, 149, 0, 252] },
      { value: 58, rgba: [253, 0, 0, 255] },
      { value: 64, rgba: [212, 0, 0, 255] },
      { value: 69, rgba: [248, 0, 253, 255] },
      { value: 75, rgba: [255, 255, 255, 255] },
    ],
    snowStops: [
      { value: 0.0, rgba: [191, 219, 254, 0] },
      { value: 0.14, rgba: [147, 197, 253, 154] },
      { value: 0.42, rgba: [96, 165, 250, 212] },
      { value: 0.72, rgba: [59, 130, 246, 240] },
      { value: 1.0, rgba: [224, 242, 254, 255] },
    ],
    mixStops: [
      { value: 0.0, rgba: [216, 180, 254, 0] },
      { value: 0.14, rgba: [216, 180, 254, 154] },
      { value: 0.44, rgba: [168, 85, 247, 218] },
      { value: 0.76, rgba: [126, 34, 206, 244] },
      { value: 1.0, rgba: [243, 232, 255, 255] },
    ],
    iceStops: [
      { value: 0.0, rgba: [249, 168, 212, 0] },
      { value: 0.14, rgba: [249, 168, 212, 160] },
      { value: 0.44, rgba: [244, 114, 182, 224] },
      { value: 0.76, rgba: [219, 39, 119, 248] },
      { value: 1.0, rgba: [253, 242, 248, 255] },
    ],
  },
  radarscope: {
    id: 'radarscope',
    name: 'Storm Pro',
    tagline: 'High-contrast severe structure',
    rainStops: [
      { value: 0, rgba: [60, 90, 110, 0] },
      { value: 8, rgba: [80, 130, 145, 70] },
      { value: 18, rgba: [52, 178, 128, 175] },
      { value: 26, rgba: [26, 214, 90, 210] },
      { value: 34, rgba: [18, 148, 48, 228] },
      { value: 41, rgba: [246, 224, 42, 242] },
      { value: 47, rgba: [245, 140, 20, 248] },
      { value: 53, rgba: [232, 32, 32, 253] },
      { value: 59, rgba: [168, 10, 42, 255] },
      { value: 64, rgba: [230, 56, 220, 255] },
      { value: 70, rgba: [132, 240, 255, 255] },
      { value: 75, rgba: [255, 255, 255, 255] },
    ],
    snowStops: [
      { value: 0.0, rgba: [165, 243, 252, 0] },
      { value: 0.14, rgba: [125, 211, 252, 152] },
      { value: 0.44, rgba: [56, 189, 248, 212] },
      { value: 0.74, rgba: [129, 140, 248, 240] },
      { value: 1.0, rgba: [240, 249, 255, 255] },
    ],
    mixStops: [
      { value: 0.0, rgba: [216, 180, 254, 0] },
      { value: 0.14, rgba: [192, 132, 252, 156] },
      { value: 0.46, rgba: [168, 85, 247, 218] },
      { value: 0.78, rgba: [124, 58, 237, 245] },
      { value: 1.0, rgba: [237, 233, 254, 255] },
    ],
    iceStops: [
      { value: 0.0, rgba: [253, 164, 175, 0] },
      { value: 0.14, rgba: [251, 113, 133, 160] },
      { value: 0.46, rgba: [236, 72, 153, 226] },
      { value: 0.78, rgba: [190, 24, 93, 248] },
      { value: 1.0, rgba: [255, 241, 242, 255] },
    ],
  },
  colorblind: {
    id: 'colorblind',
    name: 'Colorblind Safe',
    tagline: 'Perceptually uniform Viridis-Gold',
    rainStops: [
      { value: 0, rgba: [48, 18, 59, 0] },
      { value: 8, rgba: [62, 74, 137, 85] },
      { value: 18, rgba: [49, 104, 142, 175] },
      { value: 28, rgba: [33, 145, 140, 212] },
      { value: 38, rgba: [94, 201, 98, 232] },
      { value: 48, rgba: [189, 223, 38, 244] },
      { value: 56, rgba: [253, 231, 37, 250] },
      { value: 64, rgba: [251, 159, 58, 255] },
      { value: 70, rgba: [242, 92, 84, 255] },
      { value: 75, rgba: [255, 252, 240, 255] },
    ],
    snowStops: [
      { value: 0.0, rgba: [203, 213, 225, 0] },
      { value: 0.18, rgba: [186, 200, 218, 154] },
      { value: 0.48, rgba: [226, 232, 240, 218] },
      { value: 0.78, rgba: [241, 245, 249, 244] },
      { value: 1.0, rgba: [255, 255, 255, 255] },
    ],
    mixStops: [
      { value: 0.0, rgba: [147, 197, 253, 0] },
      { value: 0.18, rgba: [147, 197, 253, 156] },
      { value: 0.5, rgba: [59, 130, 246, 220] },
      { value: 0.8, rgba: [29, 78, 216, 246] },
      { value: 1.0, rgba: [219, 234, 254, 255] },
    ],
    iceStops: [
      { value: 0.0, rgba: [249, 168, 212, 0] },
      { value: 0.18, rgba: [244, 114, 182, 162] },
      { value: 0.5, rgba: [236, 72, 153, 226] },
      { value: 0.8, rgba: [190, 24, 93, 248] },
      { value: 1.0, rgba: [253, 242, 248, 255] },
    ],
  },
};

export interface MomentColorSpec {
  minVal: number;
  maxVal: number;
  unit: string;
  label: string;
  shortLabel: string;
  description: string;
  stops: ColorStop[];
  ticks: Array<{ label: string; pct: number }>;
}

export const VELOCITY_STOPS: ColorStop[] = [
  { value: -55, rgba: [168, 85, 247, 255] },
  { value: -40, rgba: [56, 189, 248, 252] },
  { value: -28, rgba: [16, 240, 140, 246] },
  { value: -16, rgba: [22, 186, 86, 232] },
  { value: -6, rgba: [28, 118, 68, 205] },
  { value: -1.5, rgba: [71, 85, 105, 155] },
  { value: 0, rgba: [100, 116, 139, 145] },
  { value: 1.5, rgba: [115, 76, 84, 160] },
  { value: 6, rgba: [158, 42, 54, 205] },
  { value: 16, rgba: [224, 38, 48, 234] },
  { value: 28, rgba: [255, 92, 92, 246] },
  { value: 40, rgba: [251, 146, 60, 252] },
  { value: 55, rgba: [253, 224, 71, 255] },
];

export const RHO_STOPS: ColorStop[] = [
  { value: 0.2, rgba: [15, 23, 42, 120] },
  { value: 0.45, rgba: [29, 78, 216, 210] },
  { value: 0.65, rgba: [6, 182, 212, 232] },
  { value: 0.8, rgba: [34, 197, 94, 238] },
  { value: 0.88, rgba: [250, 204, 21, 244] },
  { value: 0.93, rgba: [249, 115, 22, 248] },
  { value: 0.965, rgba: [220, 38, 38, 250] },
  { value: 0.99, rgba: [219, 39, 119, 252] },
  { value: 1.02, rgba: [245, 208, 254, 255] },
];

export const ZDR_STOPS: ColorStop[] = [
  { value: -4, rgba: [79, 70, 229, 235] },
  { value: -1.5, rgba: [56, 189, 248, 220] },
  { value: -0.2, rgba: [71, 85, 105, 165] },
  { value: 0.3, rgba: [34, 197, 94, 205] },
  { value: 1.2, rgba: [250, 204, 21, 235] },
  { value: 2.5, rgba: [249, 115, 22, 248] },
  { value: 4.5, rgba: [239, 68, 68, 254] },
  { value: 7.5, rgba: [245, 208, 254, 255] },
];

export const SW_STOPS: ColorStop[] = [
  { value: 0, rgba: [51, 65, 85, 90] },
  { value: 3, rgba: [56, 189, 248, 175] },
  { value: 7, rgba: [34, 197, 94, 215] },
  { value: 12, rgba: [250, 204, 21, 238] },
  { value: 18, rgba: [244, 63, 94, 250] },
  { value: 25, rgba: [232, 121, 249, 255] },
];

export const PHI_STOPS: ColorStop[] = [
  { value: 0, rgba: [14, 165, 233, 180] },
  { value: 90, rgba: [34, 197, 94, 215] },
  { value: 180, rgba: [250, 204, 21, 232] },
  { value: 270, rgba: [236, 72, 153, 240] },
  { value: 360, rgba: [14, 165, 233, 240] },
];

export function getMomentColorSpec(
  moment: SingleSiteProduct,
  paletteId: PaletteId,
): MomentColorSpec {
  switch (moment) {
    case 'REF':
      return {
        minVal: 0,
        maxVal: 75,
        unit: 'dBZ',
        label: 'Base Reflectivity',
        shortLabel: 'REF',
        description: 'Precipitation intensity (super-res 250m)',
        stops: (RADAR_PALETTES[paletteId] ?? RADAR_PALETTES.atmospheric).rainStops,
        ticks: [
          { label: '5', pct: 7 },
          { label: '20', pct: 27 },
          { label: '35', pct: 47 },
          { label: '50', pct: 67 },
          { label: '65+', pct: 88 },
        ],
      };
    case 'VEL':
      return {
        minVal: -55,
        maxVal: 55,
        unit: 'kt',
        label: 'Base Velocity',
        shortLabel: 'VEL',
        description: 'Green inbound · Red outbound (rotation)',
        stops: VELOCITY_STOPS,
        ticks: [
          { label: '-80 kt', pct: 12 },
          { label: '-30', pct: 34 },
          { label: '0', pct: 50 },
          { label: '+30', pct: 66 },
          { label: '+80 kt', pct: 88 },
        ],
      };
    case 'SRV':
      return {
        minVal: -55,
        maxVal: 55,
        unit: 'kt',
        label: 'Storm-Rel Velocity',
        shortLabel: 'SRV',
        description: 'Storm motion subtracted — exposes rotation couplets',
        stops: VELOCITY_STOPS,
        ticks: [
          { label: '-80 kt', pct: 12 },
          { label: '-30', pct: 34 },
          { label: '0', pct: 50 },
          { label: '+30', pct: 66 },
          { label: '+80 kt', pct: 88 },
        ],
      };
    case 'RHO':
      return {
        minVal: 0.2,
        maxVal: 1.02,
        unit: 'ρhv',
        label: 'Correlation Coeff.',
        shortLabel: 'CC',
        description: 'Tornado debris & haildrop uniformity',
        stops: RHO_STOPS,
        ticks: [
          { label: '0.30', pct: 12 },
          { label: '0.60', pct: 48 },
          { label: '0.85', pct: 79 },
          { label: '0.98', pct: 95 },
        ],
      };
    case 'ZDR':
      return {
        minVal: -4,
        maxVal: 7.5,
        unit: 'dB',
        label: 'Diff. Reflectivity',
        shortLabel: 'ZDR',
        description: 'Drop shape · hail cores & ZDR arcs',
        stops: ZDR_STOPS,
        ticks: [
          { label: '-3', pct: 9 },
          { label: '0', pct: 35 },
          { label: '+2', pct: 52 },
          { label: '+5 dB', pct: 78 },
        ],
      };
    case 'SW':
      return {
        minVal: 0,
        maxVal: 25,
        unit: 'm/s',
        label: 'Spectrum Width',
        shortLabel: 'SW',
        description: 'Velocity turbulence & wind shear',
        stops: SW_STOPS,
        ticks: [
          { label: '0', pct: 4 },
          { label: '8', pct: 32 },
          { label: '16', pct: 64 },
          { label: '24+', pct: 94 },
        ],
      };
    case 'PHI':
    default:
      return {
        minVal: 0,
        maxVal: 360,
        unit: '°',
        label: 'Diff. Phase',
        shortLabel: 'PHI',
        description: 'Heavy rain rate propagation phase',
        stops: PHI_STOPS,
        ticks: [
          { label: '0°', pct: 4 },
          { label: '120°', pct: 33 },
          { label: '240°', pct: 67 },
          { label: '360°', pct: 96 },
        ],
      };
  }
}

export function buildGradientCss(stops: ColorStop[], minVal: number, maxVal: number): string {
  if (!stops.length) return 'transparent';
  const safeMin = Number.isFinite(minVal) ? minVal : 0;
  const safeMax = Number.isFinite(maxVal) ? maxVal : safeMin + 1;
  const span = safeMax - safeMin || 1;
  const parts = stops.map((s) => {
    const pct = Math.max(0, Math.min(100, ((s.value - safeMin) / span) * 100));
    const [r, g, b, a] = s.rgba;
    const alpha = Math.max(0.25, a / 255);
    return `rgba(${r},${g},${b},${alpha.toFixed(2)}) ${pct.toFixed(1)}%`;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

/**
 * Known RGB tables from public national meteorological WMS/TMS agencies so our
 * browser tile harmonizer can invert each agency's RGB back into unified physical intensity [0..1].
 */
interface AgencyStop {
  r: number;
  g: number;
  b: number;
  intensity: number; // 0..1 corresponding to ~5..75 dBZ
}

// ECCC GeoMet RADAR_1KM_RRAI (exact continuous Radar-Rain_14colors curve 0.1..200 mm/h)
const ECCC_RAIN_TABLE: AgencyStop[] = [
  { r: 153, g: 204, b: 255, intensity: 0.14 }, // 0.1 mm/h
  { r: 0, g: 153, b: 255, intensity: 0.24 }, // 1.0 mm/h
  { r: 0, g: 255, b: 102, intensity: 0.34 }, // 2.0 mm/h
  { r: 0, g: 204, b: 0, intensity: 0.42 }, // 4.0 mm/h
  { r: 0, g: 140, b: 0, intensity: 0.49 }, // 8.0 mm/h
  { r: 0, g: 92, b: 0, intensity: 0.55 }, // 12.0 mm/h
  { r: 255, g: 255, b: 0, intensity: 0.62 }, // 16.0 mm/h
  { r: 255, g: 192, b: 0, intensity: 0.68 }, // 24.0 mm/h
  { r: 255, g: 120, b: 0, intensity: 0.74 }, // 32.0 mm/h
  { r: 255, g: 0, b: 0, intensity: 0.81 }, // 50.0 mm/h
  { r: 255, g: 0, b: 175, intensity: 0.88 }, // 64.0 mm/h
  { r: 165, g: 0, b: 215, intensity: 0.94 }, // 100.0 mm/h
  { r: 72, g: 0, b: 118, intensity: 1.0 }, // 200.0 mm/h
];

// ECCC GeoMet RADAR_1KM_RSNO (snow cm/hr table)
const ECCC_SNOW_TABLE: AgencyStop[] = [
  { r: 196, g: 230, b: 255, intensity: 0.16 },
  { r: 153, g: 204, b: 255, intensity: 0.28 },
  { r: 102, g: 178, b: 255, intensity: 0.4 },
  { r: 51, g: 153, b: 255, intensity: 0.52 },
  { r: 0, g: 102, b: 255, intensity: 0.64 },
  { r: 0, g: 51, b: 204, intensity: 0.75 },
  { r: 102, g: 0, b: 204, intensity: 0.86 },
  { r: 153, g: 51, b: 255, intensity: 0.94 },
  { r: 204, g: 153, b: 255, intensity: 1.0 },
];

// Exact NOAA OpenGeo conus_bref_qcd / alaska_bref_qcd ramp (sampled directly from GetLegendGraphic).
// Values below +8 dBZ (olive/tan/gray/slate clear-air ground clutter) map to intensity 0 (transparent!).
const OPENGEO_BREF_TABLE: AgencyStop[] = [
  { r: 141, g: 129, b: 127, intensity: 0.0 },
  { r: 147, g: 140, b: 96, intensity: 0.0 },
  { r: 160, g: 157, b: 101, intensity: 0.0 },
  { r: 180, g: 180, b: 134, intensity: 0.0 },
  { r: 201, g: 203, b: 167, intensity: 0.0 },
  { r: 196, g: 199, b: 180, intensity: 0.0 },
  { r: 173, g: 179, b: 180, intensity: 0.0 },
  { r: 154, g: 161, b: 181, intensity: 0.0 },
  { r: 125, g: 138, b: 175, intensity: 0.0 },
  { r: 94, g: 114, b: 167, intensity: 0.0 },
  { r: 72, g: 98, b: 160, intensity: 0.04 },
  { r: 80, g: 133, b: 183, intensity: 0.14 },
  { r: 91, g: 180, b: 198, intensity: 0.21 },
  { r: 83, g: 208, b: 168, intensity: 0.28 },
  { r: 45, g: 214, b: 85, intensity: 0.35 },
  { r: 13, g: 197, b: 19, intensity: 0.42 },
  { r: 11, g: 143, b: 15, intensity: 0.48 },
  { r: 10, g: 111, b: 11, intensity: 0.54 },
  { r: 73, g: 128, b: 6, intensity: 0.59 },
  { r: 240, g: 218, b: 0, intensity: 0.65 },
  { r: 240, g: 178, b: 32, intensity: 0.71 },
  { r: 254, g: 177, b: 1, intensity: 0.75 },
  { r: 245, g: 18, b: 12, intensity: 0.81 },
  { r: 193, g: 10, b: 11, intensity: 0.85 },
  { r: 167, g: 10, b: 11, intensity: 0.88 },
  { r: 254, g: 252, b: 255, intensity: 0.91 },
  { r: 235, g: 157, b: 252, intensity: 0.94 },
  { r: 237, g: 116, b: 253, intensity: 0.97 },
  { r: 167, g: 0, b: 249, intensity: 0.99 },
  { r: 110, g: 0, b: 221, intensity: 1.0 },
];

// IEM N0Q NWS reflectivity RGB table
const NWS_BREF_TABLE: AgencyStop[] = [
  { r: 100, g: 100, b: 100, intensity: 0.0 },
  { r: 4, g: 233, b: 231, intensity: 0.16 },
  { r: 1, g: 159, b: 244, intensity: 0.25 },
  { r: 3, g: 0, b: 244, intensity: 0.32 },
  { r: 2, g: 253, b: 2, intensity: 0.4 },
  { r: 1, g: 197, b: 1, intensity: 0.47 },
  { r: 0, g: 142, b: 0, intensity: 0.54 },
  { r: 253, g: 248, b: 2, intensity: 0.62 },
  { r: 229, g: 188, b: 0, intensity: 0.69 },
  { r: 253, g: 149, b: 0, intensity: 0.76 },
  { r: 253, g: 0, b: 0, intensity: 0.83 },
  { r: 212, g: 0, b: 0, intensity: 0.88 },
  { r: 188, g: 0, b: 0, intensity: 0.92 },
  { r: 248, g: 0, b: 253, intensity: 0.96 },
  { r: 152, g: 84, b: 198, intensity: 0.98 },
  { r: 253, g: 253, b: 253, intensity: 1.0 },
];

// DWD Germany, KNMI Netherlands (precip-rainbow) & FMI Finland European precip RGB table
const EUROPE_PRECIP_TABLE: AgencyStop[] = [
  { r: 0, g: 0, b: 255, intensity: 0.14 },
  { r: 130, g: 210, b: 255, intensity: 0.18 },
  { r: 0, g: 155, b: 255, intensity: 0.27 },
  { r: 0, g: 245, b: 245, intensity: 0.36 },
  { r: 0, g: 210, b: 100, intensity: 0.45 },
  { r: 0, g: 215, b: 0, intensity: 0.52 },
  { r: 255, g: 240, b: 0, intensity: 0.65 },
  { r: 255, g: 165, b: 0, intensity: 0.76 },
  { r: 255, g: 40, b: 0, intensity: 0.87 },
  { r: 200, g: 0, b: 130, intensity: 0.94 },
  { r: 255, g: 0, b: 255, intensity: 1.0 },
];

// Official Japan Meteorological Agency (JMA) 250m High-Resolution Precipitation Nowcast (hrpns)
// Exact 8-level rainfall ramp verified from live jma.go.jp tiles (<1 -> >=80 mm/h)
const JMA_HRPNS_TABLE: AgencyStop[] = [
  { r: 242, g: 242, b: 255, intensity: 0.16 }, // < 1 mm/h
  { r: 160, g: 210, b: 255, intensity: 0.28 }, // 1-5 mm/h
  { r: 33, g: 140, b: 255, intensity: 0.41 }, // 5-10 mm/h
  { r: 0, g: 65, b: 255, intensity: 0.52 }, // 10-20 mm/h
  { r: 250, g: 245, b: 0, intensity: 0.64 }, // 20-30 mm/h
  { r: 255, g: 153, b: 0, intensity: 0.76 }, // 30-50 mm/h
  { r: 255, g: 40, b: 0, intensity: 0.88 }, // 50-80 mm/h
  { r: 180, g: 0, b: 104, intensity: 0.98 }, // >= 80 mm/h
];

// NOAA OSPO Enterprise Rain Rate (NOAA-ERR via UW-Madison SSEC RealEarth).
// Exact live-verified legend ramp (0..75+ mm/hr), Marshall-Palmer Z-R calibrated
// to match ECCC_RAIN_TABLE so offshore rain blends seamlessly with coastal ground radar.
const NOAA_ERR_TABLE: AgencyStop[] = [
  { r: 0, g: 255, b: 255, intensity: 0.0 }, // 0.0 mm/hr trace floor
  { r: 0, g: 248, b: 255, intensity: 0.0 }, // trace floor (prevents 3D-LUT bin leak on pure cyan)
  { r: 0, g: 240, b: 255, intensity: 0.14 }, // ~0.3 mm/hr
  { r: 0, g: 204, b: 255, intensity: 0.24 }, // 1.0 mm/hr
  { r: 0, g: 128, b: 255, intensity: 0.36 }, // 2.5 mm/hr
  { r: 0, g: 0, b: 255, intensity: 0.45 }, // 5.0 mm/hr
  { r: 0, g: 64, b: 128, intensity: 0.49 }, // 7.5 mm/hr
  { r: 0, g: 128, b: 0, intensity: 0.52 }, // 10.0 mm/hr
  { r: 128, g: 192, b: 0, intensity: 0.62 }, // 17.5 mm/hr
  { r: 255, g: 255, b: 0, intensity: 0.68 }, // 25.0 mm/hr
  { r: 255, g: 128, b: 0, intensity: 0.75 }, // 37.5 mm/hr
  { r: 255, g: 0, b: 0, intensity: 0.81 }, // 50.0 mm/hr
  { r: 64, g: 0, b: 128, intensity: 0.9 }, // 75.0 mm/hr
];

// NOAA CMORPH2 Global 1-Hour Satellite-Merged Precipitation (c2accum1hr via UW-Madison SSEC RealEarth).
// Exact live-verified legend ramp, Marshall-Palmer Z-R calibrated to match ECCC_RAIN_TABLE.
const CMORPH2_GLOBAL_TABLE: AgencyStop[] = [
  { r: 101, g: 222, b: 251, intensity: 0.0 }, // < 0.5 mm
  { r: 72, g: 163, b: 182, intensity: 0.16 }, // 0.5-1 mm
  { r: 83, g: 181, b: 53, intensity: 0.26 }, // 1-2 mm
  { r: 117, g: 249, b: 87, intensity: 0.36 }, // 2-4 mm
  { r: 255, g: 253, b: 84, intensity: 0.44 }, // 4-6 mm
  { r: 222, g: 204, b: 68, intensity: 0.48 }, // 6-8 mm
  { r: 154, g: 121, b: 38, intensity: 0.51 }, // 8-10 mm
  { r: 147, g: 50, b: 21, intensity: 0.56 }, // 10-15 mm
  { r: 170, g: 34, b: 23, intensity: 0.61 }, // 15-20 mm
  { r: 234, g: 55, b: 152, intensity: 0.66 }, // 20-25 mm
  { r: 169, g: 50, b: 246, intensity: 0.7 }, // 25-30 mm
  { r: 114, g: 35, b: 197, intensity: 0.75 }, // 30-40 mm
  { r: 67, g: 22, b: 154, intensity: 0.82 }, // >= 40 mm
];

export type AgencyDecoderKind =
  | 'eccc-rain'
  | 'eccc-snow'
  | 'opengeo-bref'
  | 'nws-bref'
  | 'europe'
  | 'jma-hrpns'
  | 'noaa-err'
  | 'cmorph2-global'
  | 'rainviewer'
  | 'hrrr-refp'
  | 'noaa-ptype-mask'
  | 'eccc-sfcptype-mask';

export type ScalarDecoderKind =
  | 'eccc-rain'
  | 'eccc-snow'
  | 'opengeo-bref'
  | 'nws-bref'
  | 'europe'
  | 'jma-hrpns'
  | 'noaa-err'
  | 'cmorph2-global';

export type PackedDecoderKind =
  'rainviewer' | 'hrrr-refp' | 'noaa-ptype-mask' | 'eccc-sfcptype-mask';

const DECODER_TABLES: Record<ScalarDecoderKind, AgencyStop[]> = {
  'eccc-rain': ECCC_RAIN_TABLE,
  'eccc-snow': ECCC_SNOW_TABLE,
  'opengeo-bref': OPENGEO_BREF_TABLE,
  'nws-bref': NWS_BREF_TABLE,
  europe: EUROPE_PRECIP_TABLE,
  'jma-hrpns': JMA_HRPNS_TABLE,
  'noaa-err': NOAA_ERR_TABLE,
  'cmorph2-global': CMORPH2_GLOBAL_TABLE,
};

interface PackedRgbStop {
  r: number;
  g: number;
  b: number;
  packed: number; // (precipClass << 6) | intensity63
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Exact pyIEM radar_ptype() 88-color ramp used by IEM hrrr::REFP (0..55 dBZ in 2.5 dBZ steps)
const HRRR_REFP_HEX: Record<PrecipClassCode, string[]> = {
  [PRECIP_RAIN]: (
    '#eef8ea #e5f5e0 #d6efd0 #c7e9c0 #b4e1ad #a0d99b #8ace88 #73c476 ' +
    '#5ab769 #40aa5d #319a50 #228a44 #117b38 #006c2c #005723 #00441b ' +
    '#ffe81a #ffd710 #ffc505 #ffb700 #ffab00 #ffa000'
  ).split(' '),
  [PRECIP_SNOW]: (
    '#b4dae6 #99ccdd #81c0d5 #66b3cc #4ea6c4 #3399bb #1b8db3 #0080aa ' +
    '#0073a2 #006699 #005a91 #004d88 #003f7f #003377 #00266e #001a66 ' +
    '#8d003b #b80b4e #d81b6a #e53592 #df66b0 #cd8bc2'
  ).split(' '),
  [PRECIP_ICE]: (
    '#ffeee6 #fee6da #fedecf #fdd0bc #fcc2aa #fcb499 #fca588 #fc9576 ' +
    '#fc8767 #fb7858 #fb694a #f7593f #f24734 #ec382b #de2b25 #d11e1f ' +
    '#c4161c #b61319 #a81016 #940b13 #7c0510 #67000d'
  ).split(' '),
  [PRECIP_MIX]: (
    '#f8f6fa #f3f1f7 #eeecf4 #e6e5f1 #dedded #d5d5e9 #cacae3 #bebfdd ' +
    '#b4b4d7 #a9a7cf #9e9ac8 #9390c3 #8885be #7e79b8 #7669af #6e58a7 ' +
    '#66499f #5e3a98 #552a90 #4e1c8a #460d83 #3f007d'
  ).split(' '),
};

function buildHrrrRefpStops(): PackedRgbStop[] {
  const out: PackedRgbStop[] = [];
  for (const cls of [PRECIP_RAIN, PRECIP_SNOW, PRECIP_MIX, PRECIP_ICE] as PrecipClassCode[]) {
    const hexes = HRRR_REFP_HEX[cls];
    for (let i = 0; i < hexes.length; i++) {
      const [r, g, b] = hexToRgb(hexes[i]);
      // Index i spans 2.5*i .. 2.5*(i+1) dBZ; map cleanly onto Baric's 0..75 dBZ -> 1..63 scale
      const dbz = i * 2.5 + 1.25;
      const intensity63 = Math.max(2, Math.min(63, Math.round((dbz / 75) * 63)));
      out.push({ r, g, b, packed: (cls << PRECIP_CLASS_SHIFT) | intensity63 });
    }
  }
  return out;
}

// Official RainViewer Universal Blue (color=2, smooth=0, snow=1) exact RGB -> dBZ + Rain/Snow stops
// Verified directly from RainViewer's official rainviewer_api_colors_table.csv.
// Suppresses clear-air noise floor (< 8 dBZ) while preserving calibrated Rain (cyan->blue->yellow->red->magenta)
// AND disjoint Snow (B=255 ice-blue ramp) into Baric's palette-independent packed field!
const RAINVIEWER_RAIN_DBZ: Array<[string, number]> = [
  ['#636159', 0],
  ['#6f6b5f', 0],
  ['#7c7565', 0],
  ['#88806c', 0],
  ['#9e9375', 0],
  ['#b6a97e', 8],
  ['#cec087', 10],
  ['#d6c88f', 12],
  ['#ded097', 14],
  ['#6cd1eb', 16],
  ['#36bae5', 18],
  ['#00a3e0', 20],
  ['#0091ca', 22],
  ['#007fb4', 24],
  ['#0070a3', 26],
  ['#006295', 28],
  ['#005588', 30],
  ['#004e78', 32],
  ['#004768', 34],
  ['#ffe000', 36],
  ['#ffc500', 38],
  ['#ffaa00', 40],
  ['#ff9500', 42],
  ['#ff8100', 44],
  ['#f23600', 46],
  ['#d91b00', 48],
  ['#c10000', 50],
  ['#8f0000', 52],
  ['#5d0000', 54],
  ['#ff9fff', 56],
  ['#ff8bff', 58],
  ['#ff77ff', 60],
  ['#ff62ff', 62],
  ['#ff4eff', 64],
  ['#ffffff', 68],
  ['#00ff00', 75],
];

const RAINVIEWER_SNOW_DBZ: Array<[string, number]> = [
  ['#c7ffff', 0],
  ['#c2ffff', 0],
  ['#c0ffff', 8],
  ['#bfffff', 10],
  ['#b2f2ff', 12],
  ['#a5e5ff', 14],
  ['#98d8ff', 16],
  ['#8bcbff', 18],
  ['#7fbfff', 20],
  ['#72b2ff', 22],
  ['#65a5ff', 24],
  ['#5b9bff', 26],
  ['#5595ff', 28],
  ['#4f8fff', 30],
  ['#4888ff', 32],
  ['#4282ff', 34],
  ['#3b7bff', 36],
  ['#3575ff', 38],
  ['#2f6fff', 40],
  ['#2868ff', 42],
  ['#2262ff', 44],
  ['#1b5bff', 46],
  ['#1555ff', 48],
  ['#0f4fff', 50],
  ['#0645ff', 53],
  ['#003bff', 56],
  ['#002fff', 60],
  ['#001fff', 65],
  ['#0000ff', 75],
];

// RainViewer v2 Wintry Mix / Freezing Rain / Sleet rose-pink ramp (verified from live Nordic winter tiles)
// Keeps freezing rain/sleet cleanly classified as PRECIP_MIX instead of mis-matching high-dBZ rain magenta/white.
const RAINVIEWER_MIX_DBZ: Array<[string, number]> = [
  ['#ffecf2', 0],
  ['#ffe5ed', 0],
  ['#ffe1ea', 8],
  ['#ffdae5', 10],
  ['#ffd3e0', 12],
  ['#ffcbdb', 14],
  ['#ffc4d6', 16],
  ['#ffbdd1', 18],
  ['#ffb6cc', 20],
  ['#ffaec6', 24],
  ['#ffa7c1', 28],
  ['#ff91b0', 34],
  ['#ff739c', 40],
  ['#ff5082', 48],
];

function buildRainViewerStops(): PackedRgbStop[] {
  const out: PackedRgbStop[] = [];
  for (const [hex, dbz] of RAINVIEWER_RAIN_DBZ) {
    const [r, g, b] = hexToRgb(hex);
    const intensity63 = dbz <= 0 ? 0 : Math.max(2, Math.min(63, Math.round((dbz / 75) * 63)));
    out.push({
      r,
      g,
      b,
      packed: intensity63 === 0 ? 0 : (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | intensity63,
    });
  }
  for (const [hex, dbz] of RAINVIEWER_SNOW_DBZ) {
    const [r, g, b] = hexToRgb(hex);
    const intensity63 = dbz <= 0 ? 0 : Math.max(2, Math.min(63, Math.round((dbz / 75) * 63)));
    out.push({
      r,
      g,
      b,
      packed: intensity63 === 0 ? 0 : (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | intensity63,
    });
  }
  for (const [hex, dbz] of RAINVIEWER_MIX_DBZ) {
    const [r, g, b] = hexToRgb(hex);
    const intensity63 = dbz <= 0 ? 0 : Math.max(2, Math.min(63, Math.round((dbz / 75) * 63)));
    out.push({
      r,
      g,
      b,
      packed: intensity63 === 0 ? 0 : (PRECIP_MIX << PRECIP_CLASS_SHIFT) | intensity63,
    });
  }
  return out;
}

// Exact NOAA OpenGeo MRMS conus_pcpn_typ / alaska_pcpn_typ 7-class categorical stops
// (sampled directly from GetLegendGraphic & live tiles: S = #c8c8c8 is Snow; WS/CS/C/H/ST/CT = Rain)
const NOAA_PTYPE_MASK_STOPS: PackedRgbStop[] = [
  { r: 200, g: 200, b: 200, packed: (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 1 }, // S: Snow
  { r: 4, g: 80, b: 164, packed: 0 }, // WS: Warm Stratiform Rain
  { r: 110, g: 255, b: 255, packed: 0 }, // CS: Cool Stratiform Rain
  { r: 255, g: 50, b: 50, packed: 0 }, // C: Convective Rain
  { r: 150, g: 0, b: 150, packed: 0 }, // H: Hail
  { r: 0, g: 249, b: 0, packed: 0 }, // ST: Stratiform Tropical
  { r: 0, g: 151, b: 0, packed: 0 }, // CT: Convective Tropical
];

// Exact ECCC MSC GeoMet Radar_1km_SfcPrecipType 12-class categorical stops
// (sampled directly from GetLegendGraphic & live North America tiles)
const ECCC_SFCPTYPE_MASK_STOPS: PackedRgbStop[] = [
  // Snow (Light / Moderate / Heavy)
  { r: 127, g: 224, b: 236, packed: (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 10 },
  { r: 71, g: 165, b: 241, packed: (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 22 },
  { r: 0, g: 0, b: 224, packed: (PRECIP_SNOW << PRECIP_CLASS_SHIFT) | 36 },
  // Mixed Rain/Snow (Light / Moderate / Heavy)
  { r: 225, g: 190, b: 231, packed: (PRECIP_MIX << PRECIP_CLASS_SHIFT) | 13 },
  { r: 196, g: 109, b: 211, packed: (PRECIP_MIX << PRECIP_CLASS_SHIFT) | 25 },
  { r: 155, g: 39, b: 175, packed: (PRECIP_MIX << PRECIP_CLASS_SHIFT) | 38 },
  // Freezing Rain (Light / Moderate-Heavy)
  { r: 255, g: 204, b: 201, packed: (PRECIP_ICE << PRECIP_CLASS_SHIFT) | 15 },
  { r: 255, g: 30, b: 13, packed: (PRECIP_ICE << PRECIP_CLASS_SHIFT) | 32 },
  // Rain + Hail/Rain (keeps intensity from RRAI, fallback floor only if RRAI missed)
  { r: 155, g: 254, b: 155, packed: (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 10 },
  { r: 0, g: 204, b: 0, packed: (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 24 },
  { r: 0, g: 128, b: 0, packed: (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 38 },
  { r: 255, g: 193, b: 7, packed: (PRECIP_RAIN << PRECIP_CLASS_SHIFT) | 46 },
];

function projectRgbToIntensity(r: number, g: number, b: number, table: AgencyStop[]): number {
  let bestDist = Infinity;
  let bestIntensity = 0;

  for (let i = 0; i < table.length - 1; i++) {
    const s0 = table[i];
    const s1 = table[i + 1];
    const vx = s1.r - s0.r;
    const vy = s1.g - s0.g;
    const vz = s1.b - s0.b;
    const lenSq = vx * vx + vy * vy + vz * vz;

    let t = 0;
    if (lenSq > 0) {
      t = ((r - s0.r) * vx + (g - s0.g) * vy + (b - s0.b) * vz) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }

    const px = s0.r + t * vx - r;
    const py = s0.g + t * vy - g;
    const pz = s0.b + t * vz - b;
    const dist = px * px + py * py + pz * pz;

    if (dist < bestDist) {
      bestDist = dist;
      bestIntensity = s0.intensity + t * (s1.intensity - s0.intensity);
      if (dist < 4) break;
    }
  }

  return bestIntensity;
}

/**
 * Lazily precomputed 32x32x32 (32 KB) 3D RGB->intensity LUT per agency.
 * Turns 512x512 pixel harmonization from ~3M float ops into a single O(1) Uint8 lookup (~1ms/tile).
 */
const decoderLutCache = new Map<ScalarDecoderKind, Uint8Array>();

export function getAgencyDecoderLut(kind: AgencyDecoderKind): Uint8Array {
  const scalarKind: ScalarDecoderKind =
    kind === 'rainviewer' ||
    kind === 'hrrr-refp' ||
    kind === 'noaa-ptype-mask' ||
    kind === 'eccc-sfcptype-mask'
      ? 'opengeo-bref'
      : kind;
  let lut = decoderLutCache.get(scalarKind);
  if (lut) return lut;
  lut = new Uint8Array(32 * 32 * 32);
  const table = DECODER_TABLES[scalarKind] ?? OPENGEO_BREF_TABLE;
  let idx = 0;
  for (let ri = 0; ri < 32; ri++) {
    const r = (ri << 3) + 4;
    for (let gi = 0; gi < 32; gi++) {
      const g = (gi << 3) + 4;
      for (let bi = 0; bi < 32; bi++) {
        const b = (bi << 3) + 4;
        const val = projectRgbToIntensity(r, g, b, table);
        lut[idx++] = Math.min(255, Math.max(0, Math.round(val * 255)));
      }
    }
  }
  decoderLutCache.set(scalarKind, lut);
  return lut;
}

const packedLutCache = new Map<PackedDecoderKind, Uint8Array>();

/**
 * Lazily precomputed 32x32x32 (32 KB) 3D RGB -> packed byte `(precipClass << 6) | intensity63`
 * LUT for multi-class winter precipitation feeds (NOAA MRMS PrecipFlag, ECCC Dual-Pol
 * Surface Precip Type, and IEM HRRR REFP).
 */
export function getPackedDecoderLut(kind: PackedDecoderKind): Uint8Array {
  let lut = packedLutCache.get(kind);
  if (lut) return lut;
  lut = new Uint8Array(32 * 32 * 32);
  const stops =
    kind === 'rainviewer'
      ? buildRainViewerStops()
      : kind === 'hrrr-refp'
        ? buildHrrrRefpStops()
        : kind === 'noaa-ptype-mask'
          ? NOAA_PTYPE_MASK_STOPS
          : ECCC_SFCPTYPE_MASK_STOPS;
  const maxDistSq = kind === 'rainviewer' ? 2800 : kind === 'hrrr-refp' ? 3200 : 4800;

  let idx = 0;
  for (let ri = 0; ri < 32; ri++) {
    const r = (ri << 3) + 4;
    for (let gi = 0; gi < 32; gi++) {
      const g = (gi << 3) + 4;
      for (let bi = 0; bi < 32; bi++) {
        const b = (bi << 3) + 4;
        let bestDist = Infinity;
        let bestPacked = 0;
        for (let s = 0; s < stops.length; s++) {
          const st = stops[s];
          const dr = r - st.r;
          const dg = g - st.g;
          const db = b - st.b;
          const d = dr * dr + dg * dg + db * db;
          if (d < bestDist) {
            bestDist = d;
            bestPacked = st.packed;
          }
        }
        lut[idx++] = bestDist <= maxDistSq ? bestPacked : 0;
      }
    }
  }
  packedLutCache.set(kind, lut);
  return lut;
}

/**
 * Fast O(1) 3D-LUT RGB->intensity inversion [0..1] for agency radar pixels.
 */
export function decodeAgencyPixel(
  r: number,
  g: number,
  b: number,
  a: number,
  kind: AgencyDecoderKind,
): number {
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
    return 0;
  }
  const cr = Math.max(0, Math.min(255, r | 0));
  const cg = Math.max(0, Math.min(255, g | 0));
  const cb = Math.max(0, Math.min(255, b | 0));
  const ca = Math.max(0, Math.min(255, a));
  if (ca < 18) return 0;
  if (cr < 12 && cg < 12 && cb < 12) return 0;
  const lut = getAgencyDecoderLut(kind);
  const intensity = lut[((cr >> 3) << 10) | ((cg >> 3) << 5) | (cb >> 3)] / 255;
  return ca < 220 ? intensity * (ca / 220) : intensity;
}
