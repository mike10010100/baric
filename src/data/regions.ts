import type { RegionPreset } from '../types/radar';

export const REGION_PRESETS: RegionPreset[] = [
  {
    id: 'north-america',
    label: 'North America',
    shortLabel: 'N. America',
    center: [-96.5, 43.2],
    zoom: 3.7,
    suggestedComposite: 'unified',
  },
  {
    id: 'us-conus',
    label: 'United States',
    shortLabel: 'US',
    center: [-96.2, 38.6],
    zoom: 4.35,
    suggestedComposite: 'unified',
  },
  {
    id: 'canada',
    label: 'Canada',
    shortLabel: 'Canada',
    center: [-96.0, 53.8],
    zoom: 3.85,
    suggestedComposite: 'unified',
  },
  {
    id: 'alaska',
    label: 'Alaska',
    shortLabel: 'Alaska',
    center: [-150.5, 62.6],
    zoom: 4.6,
    suggestedComposite: 'unified',
  },
  {
    id: 'hawaii',
    label: 'Hawaii',
    shortLabel: 'Hawaii',
    center: [-157.5, 20.8],
    zoom: 6.5,
    suggestedComposite: 'unified',
  },
  {
    id: 'caribbean',
    label: 'Caribbean & PR',
    shortLabel: 'Caribbean',
    center: [-66.5, 18.2],
    zoom: 6.8,
    suggestedComposite: 'unified',
  },
  {
    id: 'europe',
    label: 'Europe (Full Continent)',
    shortLabel: 'Europe',
    center: [10.5, 50.5],
    zoom: 4.15,
    suggestedComposite: 'unified',
  },
  {
    id: 'japan',
    label: 'Japan / East Asia',
    shortLabel: 'Japan',
    center: [137.5, 36.2],
    zoom: 5.1,
    badge: '250m',
    suggestedComposite: 'unified',
  },
  {
    id: 'global',
    label: 'Global View',
    shortLabel: 'Global',
    center: [12.0, 20.0],
    zoom: 2.05,
    badge: 'World',
    suggestedComposite: 'unified',
  },
];

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * Automatically detects the region matching the user's current camera viewport so the
 * TopBar badge, regional alert count, and agency subtitle follow the map seamlessly
 * as you pan across continents — with zero manual source switching.
 */
export function detectViewportRegion(center: [number, number], zoom: number): string {
  const lon = wrapLon(center[0]);
  const lat = center[1];
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || zoom < 3.0) {
    return 'global';
  }
  if (lon >= -163 && lon <= -152 && lat >= 17 && lat <= 25) return 'hawaii';
  if (lon >= -72 && lon <= -59 && lat >= 13 && lat <= 23) return 'caribbean';
  if (lon >= -179 && lon <= -130 && lat >= 51 && lat <= 73) return 'alaska';
  if (lon >= 120 && lon <= 152 && lat >= 20 && lat <= 48.5) return 'japan';
  if (lon >= -26 && lon <= 42 && lat >= 34 && lat <= 73) return 'europe';
  if (lon >= -142 && lon <= -50 && lat >= 20 && lat <= 72) {
    if (zoom < 4.2 && lat >= 36 && lat <= 51) return 'north-america';
    if (lat >= 49.3) return 'canada';
    if (lon >= -129 && lon <= -64 && lat >= 22 && lat <= 49.3) return 'us-conus';
    return 'north-america';
  }
  return 'global';
}

/**
 * Returns a concise live-agency subtitle reflecting the actual interleaved radar feed(s)
 * active under the user's current viewport in `unified` auto-interleave mode.
 */
export function getUnifiedAgencySubtitle(
  center: [number, number],
  zoom: number,
  regionId: string,
): string {
  const lon = wrapLon(center[0]);
  const lat = center[1];
  if (regionId === 'europe') {
    if (zoom >= 5.2 && lon >= 5.8 && lon <= 15.2 && lat >= 47.2 && lat <= 55.1) {
      return 'Germany · DWD 1 km Live';
    }
    if (zoom >= 6.0 && lon >= 3.1 && lon <= 7.3 && lat >= 50.7 && lat <= 53.6) {
      return 'Benelux · KNMI 1 km Live';
    }
    if (zoom >= 5.2 && lon >= 19.5 && lon <= 31.6 && lat >= 59.5 && lat <= 70.1) {
      return 'Finland · FMI 1 km Live';
    }
    return 'Europe · Multi-Agency Live';
  }
  if (regionId === 'japan') return 'Japan · JMA 250 m Live';
  if (regionId === 'canada') return 'Canada · ECCC 1 km Live';
  if (regionId === 'alaska') return 'Alaska · NOAA MRMS Live';
  if (regionId === 'hawaii') return 'Hawaii · NOAA MRMS Live';
  if (regionId === 'caribbean') return 'Caribbean · NOAA MRMS Live';
  if (regionId === 'us-conus') return 'US · NOAA NEXRAD Live';
  if (regionId === 'north-america') return 'N. America · NEXRAD · ECCC';
  return 'Global · Auto Radar + Sat';
}
