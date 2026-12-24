import type { PaletteId, SingleSiteProduct } from '../types/radar';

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
}

/**
 * Interpolates a sorted array of ColorStops into a 256-entry RGBA Uint8Array LUT.
 */
export function buildLut(
  stops: ColorStop[],
  minVal: number,
  maxVal: number,
): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  const span = maxVal - minVal || 1;
  for (let i = 0; i < 256; i++) {
    const val = minVal + (i / 255) * span;
    const rgba = sampleStops(stops, val);
    const o = i * 4;
    lut[o] = rgba[0];
    lut[o + 1] = rgba[1];
    lut[o + 2] = rgba[2];
    lut[o + 3] = rgba[3];
  }
  return lut;
}

export function sampleStops(
  stops: ColorStop[],
  value: number,
): [number, number, number, number] {
  if (value <= stops[0].value) return stops[0].rgba;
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
      { value: 0.0, rgba: [186, 230, 253, 0] },
      { value: 0.12, rgba: [186, 230, 253, 115] },
      { value: 0.35, rgba: [147, 197, 253, 190] },
      { value: 0.6, rgba: [129, 140, 248, 225] },
      { value: 0.82, rgba: [196, 181, 253, 244] },
      { value: 1.0, rgba: [245, 243, 255, 255] },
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
      { value: 0.15, rgba: [147, 197, 253, 150] },
      { value: 0.45, rgba: [96, 165, 250, 210] },
      { value: 0.75, rgba: [59, 130, 246, 238] },
      { value: 1.0, rgba: [224, 242, 254, 255] },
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
      { value: 0.15, rgba: [103, 232, 249, 145] },
      { value: 0.45, rgba: [56, 189, 248, 205] },
      { value: 0.75, rgba: [129, 140, 248, 238] },
      { value: 1.0, rgba: [240, 249, 255, 255] },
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
      { value: 0.2, rgba: [148, 163, 184, 150] },
      { value: 0.5, rgba: [203, 213, 225, 212] },
      { value: 0.8, rgba: [241, 245, 249, 242] },
      { value: 1.0, rgba: [255, 255, 255, 255] },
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
        stops: RADAR_PALETTES[paletteId].rainStops,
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
    case 'RHO':
      return {
        minVal: 0.2,
        maxVal: 1.02,
        unit: 'CC',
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
  const span = maxVal - minVal || 1;
  const parts = stops.map((s) => {
    const pct = Math.max(0, Math.min(100, ((s.value - minVal) / span) * 100));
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
  { r: 0, g: 153, b: 255, intensity: 0.24 },   // 1.0 mm/h
  { r: 0, g: 255, b: 102, intensity: 0.34 },   // 2.0 mm/h
  { r: 0, g: 204, b: 0, intensity: 0.42 },     // 4.0 mm/h
  { r: 0, g: 140, b: 0, intensity: 0.49 },     // 8.0 mm/h
  { r: 0, g: 92, b: 0, intensity: 0.55 },      // 12.0 mm/h
  { r: 255, g: 255, b: 0, intensity: 0.62 },   // 16.0 mm/h
  { r: 255, g: 192, b: 0, intensity: 0.68 },   // 24.0 mm/h
  { r: 255, g: 120, b: 0, intensity: 0.74 },   // 32.0 mm/h
  { r: 255, g: 0, b: 0, intensity: 0.81 },     // 50.0 mm/h
  { r: 255, g: 0, b: 175, intensity: 0.88 },   // 64.0 mm/h
  { r: 165, g: 0, b: 215, intensity: 0.94 },   // 100.0 mm/h
  { r: 72, g: 0, b: 118, intensity: 1.0 },     // 200.0 mm/h
];

// ECCC GeoMet RADAR_1KM_RSNO (snow cm/hr table)
const ECCC_SNOW_TABLE: AgencyStop[] = [
  { r: 196, g: 230, b: 255, intensity: 0.16 },
  { r: 153, g: 204, b: 255, intensity: 0.28 },
  { r: 102, g: 178, b: 255, intensity: 0.40 },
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
  { r: 2, g: 253, b: 2, intensity: 0.40 },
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

// DWD Germany & FMI Finland European precip RGB table
const EUROPE_PRECIP_TABLE: AgencyStop[] = [
  { r: 130, g: 210, b: 255, intensity: 0.16 },
  { r: 0, g: 170, b: 255, intensity: 0.28 },
  { r: 0, g: 110, b: 255, intensity: 0.38 },
  { r: 0, g: 210, b: 120, intensity: 0.46 },
  { r: 0, g: 170, b: 40, intensity: 0.54 },
  { r: 255, g: 240, b: 0, intensity: 0.66 },
  { r: 255, g: 165, b: 0, intensity: 0.76 },
  { r: 255, g: 50, b: 0, intensity: 0.86 },
  { r: 200, g: 0, b: 130, intensity: 0.94 },
  { r: 255, g: 0, b: 255, intensity: 1.0 },
];

export type AgencyDecoderKind =
  | 'eccc-rain'
  | 'eccc-snow'
  | 'opengeo-bref'
  | 'nws-bref'
  | 'europe';

const DECODER_TABLES: Record<AgencyDecoderKind, AgencyStop[]> = {
  'eccc-rain': ECCC_RAIN_TABLE,
  'eccc-snow': ECCC_SNOW_TABLE,
  'opengeo-bref': OPENGEO_BREF_TABLE,
  'nws-bref': NWS_BREF_TABLE,
  europe: EUROPE_PRECIP_TABLE,
};

function projectRgbToIntensity(
  r: number,
  g: number,
  b: number,
  table: AgencyStop[],
): number {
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
const decoderLutCache = new Map<AgencyDecoderKind, Uint8Array>();

export function getAgencyDecoderLut(kind: AgencyDecoderKind): Uint8Array {
  let lut = decoderLutCache.get(kind);
  if (lut) return lut;
  lut = new Uint8Array(32 * 32 * 32);
  const table = DECODER_TABLES[kind];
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
  decoderLutCache.set(kind, lut);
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
  if (a < 18) return 0;
  if (r < 12 && g < 12 && b < 12) return 0;
  const lut = getAgencyDecoderLut(kind);
  const intensity = lut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)] / 255;
  return a < 220 ? intensity * (a / 220) : intensity;
}
