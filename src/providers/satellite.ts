import type { SatelliteMode } from '../types/radar';

export interface SatelliteLayerSpec {
  mode: Exclude<SatelliteMode, 'off'>;
  label: string;
  shortLabel: string;
  description: string;
  tileUrl: string;
  attribution: string;
  opacity: number;
}

export const SATELLITE_LAYERS: Record<Exclude<SatelliteMode, 'off'>, SatelliteLayerSpec> = {
  ir: {
    mode: 'ir',
    label: 'GOES Clean IR (Band 13)',
    shortLabel: 'IR Clouds',
    description: 'Day & night cloud-top infrared across North America',
    tileUrl:
      'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/goes_east_fulldisk_ch13-900913/{z}/{x}/{y}.png',
    attribution: 'NOAA GOES-19 / IEM',
    opacity: 0.52,
  },
  vis: {
    mode: 'vis',
    label: 'GOES Visible (1 km)',
    shortLabel: 'Visible',
    description: 'Daytime 1 km visible cloud imagery (CONUS)',
    tileUrl:
      'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/conus-goes-vis-1km-900913/{z}/{x}/{y}.png',
    attribution: 'NOAA GOES-19 / IEM',
    opacity: 0.56,
  },
  wv: {
    mode: 'wv',
    label: 'GOES Water Vapor',
    shortLabel: 'Water Vapor',
    description: 'Upper-tropospheric moisture & jet stream bands',
    tileUrl:
      'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/conus-goes-wv-4km-900913/{z}/{x}/{y}.png',
    attribution: 'NOAA GOES-19 / IEM',
    opacity: 0.54,
  },
};
