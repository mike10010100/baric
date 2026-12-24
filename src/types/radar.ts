export type ColorSchemePreference = 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

export type PaletteId = 'atmospheric' | 'nws' | 'radarscope' | 'colorblind';

export type CompositeMode =
  | 'unified'
  | 'canada-eccc'
  | 'na-eccc'
  | 'us-noaa'
  | 'us-ptype'
  | 'us-iem'
  | 'europe-beta';

export type SingleSiteProduct = 'REF' | 'VEL' | 'RHO' | 'ZDR' | 'SW' | 'PHI';

export type TdwrProduct = 'bref1' | 'bvel';

export type SatelliteMode = 'off' | 'ir' | 'vis' | 'wv';

export type UnitsSystem = 'imperial' | 'metric';

export type RadarQualityState = 'loading' | 'preview' | 'sharpening' | 'hd';

export interface RadarStation {
  id: string;
  name: string;
  state: string;
  country: 'US' | 'CA';
  lat: number;
  lon: number;
  elevationM: number;
  stationType: 'WSR-88D' | 'TDWR';
  rdaStatus?: string;
}

export interface TimelineFrame {
  id: string;
  timestampMs: number;
  isoTime: string;
  iemOffset: string; // '' for current, '-m05m' .. '-m50m'
  label: string;
  isLive: boolean;
}

export interface RegionPreset {
  id: string;
  label: string;
  shortLabel: string;
  center: [number, number];
  zoom: number;
  badge?: string;
  suggestedComposite?: CompositeMode;
}

export interface Level2MomentSlice {
  moment: SingleSiteProduct;
  gateCount: number;
  firstGateM: number;
  gateSizeM: number;
  scale: number;
  offset: number;
  dataWordSize: 8 | 16;
  /** Row-major array [radialIndex * gateCount + gateIndex], raw scaled float or NaN for below-threshold/RF */
  values: Float32Array;
  minVal: number;
  maxVal: number;
}

export interface Level2Tilt {
  elevationNumber: number;
  elevationDeg: number;
  radialCount: number;
  /** Azimuth in degrees [0, 360) for each radial, sorted ascending */
  azimuths: Float32Array;
  nyquistMs: number | null;
  moments: Partial<Record<SingleSiteProduct, Level2MomentSlice>>;
  availableMoments: SingleSiteProduct[];
}

export interface Level2Volume {
  stationId: string;
  scanKey: string;
  timestampMs: number;
  vcp: number | null;
  tilts: Level2Tilt[];
}

export interface CursorTelemetry {
  lat: number;
  lon: number;
  stationId?: string;
  rangeKm?: number;
  azimuthDeg?: number;
  beamHeightFt?: number;
  beamHeightM?: number;
  value?: number | null;
  unit?: string;
  moment?: SingleSiteProduct;
  elevationDeg?: number;
  compositeDbz?: number | null;
  compositePrecipType?: 'rain' | 'snow' | null;
}

export interface WeatherAlertFeature {
  id: string;
  event: string;
  severity: 'Extreme' | 'Severe' | 'Moderate' | 'Minor' | 'Unknown';
  urgency: string;
  certainty: string;
  headline: string;
  description: string;
  instruction: string | null;
  areaDesc: string;
  senderName: string;
  onset: string | null;
  expires: string | null;
  categoryColor: string;
  geometry: GeoJSON.Geometry;
}

export interface PointWeather {
  lat: number;
  lon: number;
  placeName: string;
  admin?: string;
  country?: string;
  temperatureC: number;
  apparentTempC: number;
  humidityPct: number;
  windSpeedKmh: number;
  windDirectionDeg: number;
  windGustKmh: number;
  precipMm: number;
  weatherCode: number;
  isDay: boolean;
  hourly: Array<{
    time: string;
    tempC: number;
    precipProb: number;
    precipMm: number;
  }>;
  nwsSummary?: {
    shortForecast: string;
    detailedForecast: string;
    periodName: string;
  };
  nearestStation?: {
    station: RadarStation;
    distanceKm: number;
  };
}

export interface SearchResult {
  id: string;
  kind: 'place' | 'station';
  title: string;
  subtitle: string;
  lat: number;
  lon: number;
  station?: RadarStation;
}

export interface OverlayState {
  satellite: SatelliteMode;
  nwsAlerts: boolean;
  spcOutlook: boolean;
  stormReports: boolean;
  radarDomes: boolean;
  rangeRings: boolean;
}
