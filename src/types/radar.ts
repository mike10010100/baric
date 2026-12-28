export type ColorSchemePreference = 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';
export type BasemapStyle = 'vector' | 'satellite' | 'night' | 'earth';

export type PaletteId = 'atmospheric' | 'nws' | 'radarscope' | 'colorblind';

export type PrecipType = 'rain' | 'snow' | 'mix' | 'ice';

export type CompositeMode =
  | 'unified'
  | 'canada-eccc'
  | 'na-eccc'
  | 'us-noaa'
  | 'us-ptype'
  | 'us-iem'
  | 'europe-beta'
  | 'japan-jma';

export type SingleSiteProduct = 'REF' | 'VEL' | 'SRV' | 'RHO' | 'ZDR' | 'SW' | 'PHI';

export interface StormMotionVector {
  /** Meteorological FROM direction in degrees [0, 360) (e.g. 245 = moving from WSW toward ENE) */
  fromDeg: number;
  /** Storm translation speed in knots */
  speedKt: number;
  source: 'storm-cell' | 'bunkers-rm' | 'steering-700' | 'wind' | 'default' | 'manual';
  /** Optional 0–6 km bulk vertical wind shear in knots when derived via Bunkers Right-Mover */
  shearKt?: number;
}

export interface CrossSectionBaseline {
  start: MeasurePoint;
  end: MeasurePoint;
}

export type TdwrProduct = 'bref1' | 'bvel';

export type SatelliteMode =
  | 'off'
  | 'clouds'
  | 'ir'
  | 'geocolor'
  | 'vis'
  | 'wv'
  | 'night-fog'
  | 'convection'
  | 'fire'
  | 'airmass';

export type UnitsSystem = 'imperial' | 'metric';
export type TempUnit = 'F' | 'C';
export type WindUnit = 'mph' | 'kt' | 'kmh' | 'ms';
export type PressureUnit = 'inHg' | 'hPa';
export type DistanceUnit = 'mi' | 'km';

export interface UnitPreferences {
  temp: TempUnit;
  wind: WindUnit;
  pressure: PressureUnit;
  distance: DistanceUnit;
}

export type RadarQualityState = 'loading' | 'preview' | 'sharpening' | 'hd';

export type WindAltitude = '10m' | '850hPa' | '250hPa' | 'stacked';

export type FrameKind = 'observed' | 'nowcast' | 'hrrr';

export interface WindGrid {
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
  hours: number;
  /** Flattened [hour * rows * cols + row * cols + col], eastward m/s */
  u: Float32Array;
  /** Flattened [hour * rows * cols + row * cols + col], northward m/s */
  v: Float32Array;
  /** Surface 10 m wind vectors (reuses u/v when altitude is 10m/stacked) for Bunkers 0–6 km shear */
  u10?: Float32Array;
  v10?: Float32Array;
  /** Mid-level 700 hPa (~10,000 ft) storm-steering wind vectors, eastward/northward m/s */
  u700?: Float32Array;
  v700?: Float32Array;
  /** Mid-upper 500 hPa (~18,000 ft) steering & shear wind vectors, eastward/northward m/s */
  u500?: Float32Array;
  v500?: Float32Array;
  /** Upper-level (250 hPa Jet Stream) wind vectors when `altitude === 'stacked'` */
  uUpper?: Float32Array;
  vUpper?: Float32Array;
  maxSpeedUpperMs?: number;
  /** Flattened [hour * rows * cols + row * cols + col], mean sea-level pressure in hPa */
  pressureHpa: Float32Array;
  maxSpeedMs: number;
  altitude: WindAltitude;
  fetchedAtMs: number;
}

export interface MarineGrid {
  /** Continuous longitude bounds (east may exceed 180 across the Antimeridian) */
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
  hours: number;
  /** Flattened [hour * rows * cols + row * cols + col], significant wave height in meters (NaN on land) */
  waveHeightM: Float32Array;
  /** Meteorological FROM direction in degrees [0, 360) (NaN on land) */
  waveDirDeg: Float32Array;
  /** Mean/peak wave period in seconds (NaN on land) */
  wavePeriodS: Float32Array;
  /** Primary swell wave height in meters (NaN when unavailable or on land) */
  swellHeightM: Float32Array;
  maxWaveM: number;
  hasWaterData: boolean;
  fetchedAtMs: number;
}

export type TempOverlayField = 'temp' | 'dewpoint';

export interface TemperatureGrid {
  /** Continuous longitude bounds (east may exceed 180 across the Antimeridian) */
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
  hours: number;
  /** Flattened [hour * rows * cols + row * cols + col], 2 m surface temperature in °C */
  tempC: Float32Array;
  /** Flattened [hour * rows * cols + row * cols + col], 2 m surface dew point in °C */
  dewpointC?: Float32Array;
  minTempC: number;
  maxTempC: number;
  hasData: boolean;
  fetchedAtMs: number;
}

export type AirQualityMode = 'off' | 'aqi' | 'uv';

export interface AirQualityGrid {
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
  hours: number;
  /** Flattened [hour * rows * cols + row * cols + col], US EPA AQI (0..500) */
  usAqi: Float32Array;
  /** Flattened [hour * rows * cols + row * cols + col], PM2.5 (µg/m³) */
  pm25: Float32Array;
  /** Flattened [hour * rows * cols + row * cols + col], UV index (0..14+) */
  uvIndex: Float32Array;
  hasData: boolean;
  fetchedAtMs: number;
}

export type AirPollutant = 'pm25' | 'ozone' | 'pm10';

export interface AirMonitorObservation {
  id: string;
  siteName: string;
  lat: number;
  lon: number;
  timeMs: number;
  aqi: number;
  pollutantAqi: Record<AirPollutant, number | null>;
  concentrations: Record<AirPollutant, number | null>;
}

export interface AirPollutantReading {
  pollutant: AirPollutant;
  aqi: number;
  concentration: number | null;
  monitor: {
    siteName: string;
    distanceKm: number;
    timeMs: number;
  } | null;
}

export interface PointAirQuality {
  usAqi: number | null;
  europeanAqi: number | null;
  pm25: number | null;
  pm10: number | null;
  uvIndex: number | null;
  uvMaxToday: number | null;
  dust: number | null;
  timeIso: string;
  /** Whether headline US AQI comes from a measured EPA AirNow monitor or CAMS model */
  source?: 'measured' | 'modeled';
  dominantPollutant?: AirPollutant;
  readings?: AirPollutantReading[];
  /** Only populated when no real monitor is within 40 km */
  modelPeak24hAqi?: number | null;
}

export interface BuoyObservation {
  id: string;
  lat: number;
  lon: number;
  timeIso: string;
  windDirDeg: number | null;
  windSpeedMs: number | null;
  windGustMs: number | null;
  waveHeightM: number | null;
  dominantPeriodS: number | null;
  meanWaveDirDeg: number | null;
  pressureHpa: number | null;
  airTempC: number | null;
  waterTempC: number | null;
}

export type FrontKind = 'cold' | 'warm' | 'stationary' | 'occluded' | 'trough' | 'dryline';

export interface WeatherFrontsBundle {
  frontsGeoJson: GeoJSON.FeatureCollection;
  centersGeoJson: GeoJSON.FeatureCollection;
  validLabel: string | null;
  fetchedAtMs: number;
}

export type FlightCategory = 'VFR' | 'MVFR' | 'IFR' | 'LIFR' | 'UNKNOWN';

export interface MetarObservation {
  id: string;
  lat: number;
  lon: number;
  timeIso: string;
  rawText: string;
  tempC: number | null;
  dewpointC: number | null;
  windDirDeg: number | null;
  windSpeedKt: number | null;
  windGustKt: number | null;
  visibilityMi: string | null;
  altimInHg: number | null;
  seaLevelPressureMb: number | null;
  wxString: string | null;
  skyCover: string | null;
  ceilingFt: number | null;
  flightCategory: FlightCategory;
  elevationM: number | null;
  priority: number;
}

export interface SnotelDailyPoint {
  date: string;
  snowDepthIn: number | null;
  sweIn: number | null;
  sweMedianIn: number | null;
  tempF: number | null;
}

export interface SnotelStationMeta {
  triplet: string;
  stationId: string;
  state: string;
  name: string;
  county: string | null;
  elevationFt: number;
  lat: number;
  lon: number;
}

export interface SnotelObservation extends SnotelStationMeta {
  observedAt: string | null;
  snowDepthIn: number | null;
  snowDepth24hDeltaIn: number | null;
  snowDepth72hDeltaIn: number | null;
  sweIn: number | null;
  swe24hDeltaIn: number | null;
  sweMedianIn: number | null;
  swePctMedian: number | null;
  tempF: number | null;
  medianPeakMonth: number | null;
  medianPeakDay: number | null;
  medianPeakSweIn: number | null;
  dailyHistory: SnotelDailyPoint[];
}

export interface PointMarineSummary {
  waveHeightM: number;
  waveDirDeg: number | null;
  wavePeriodS: number | null;
  swellHeightM: number | null;
  swellDirDeg: number | null;
  swellPeriodS: number | null;
  windWaveHeightM: number | null;
  seaSurfaceTempC: number | null;
  peak24hWaveM: number | null;
  peak24hTime?: string;
}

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
  kind: FrameKind;
  /** Forecast lead time in minutes from NOW (0 for observed) */
  forecastMinutes?: number;
  /** HRRR forecast step in minutes from HRRR model init (e.g. 180 -> F0180) */
  hrrrForecastMin?: number;
  /** HRRR run initialization UTC ISO string */
  hrrrModelInitIso?: string;
  /** Blend weight toward NOAA HRRR on transitional nowcast frames (0 = pure flow, 0.8 = 20% flow / 80% HRRR) */
  hrrrBlendWeight?: number;
  /** For browser optical-flow nowcast: latest live ISO & prior reference ISO */
  nowcastBaseIso?: string;
  nowcastPrevIso?: string;
  /** Multiplier of (base - prev) elapsed interval for optical-flow advection */
  nowcastScale?: number;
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
  /**
   * Compact row-major raw NEXRAD gate values [radialIndex * gateCount + gateIndex].
   * 0 = below threshold, 1 = range-folded (RF), >= 2 = (raw - offset) / scale.
   * Uses Uint8Array (8-bit moments: REF/VEL/RHO/ZDR/SW) or Uint16Array (16-bit: PHI)
   * for ~4x lower RAM and zero-copy Web Worker transfer across multi-scan loops.
   */
  raw: Uint8Array | Uint16Array;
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
  /** Secondary pane value & moment when Dual-Pane Split View is active */
  secondaryMoment?: SingleSiteProduct;
  secondaryValue?: number | null;
  secondaryUnit?: string;
  compositeDbz?: number | null;
  compositePrecipType?: PrecipType | null;
  /** Measured NOAA Enhanced Echo Top (kft MSL) or optional clearly-labeled estimate */
  echoTopKft?: number | null;
  echoTopSource?: 'measured' | 'estimated' | null;
  windSpeedKmh?: number | null;
  windDirectionDeg?: number | null;
  windAltitude?: WindAltitude;
  /** Upper-level Jet Stream (250 hPa) wind & bulk vertical shear when Stacked 3D is active */
  windUpperSpeedKmh?: number | null;
  windUpperDirectionDeg?: number | null;
  windShearKt?: number | null;
  pressureHpa?: number | null;
  /** Marine Significant Wave Height, period, direction, primary swell & optional live NDBC buoy when Waves is active */
  waveHeightM?: number | null;
  /** Air Quality (US AQI, PM2.5) & UV Index hover readout when AQI/UV overlay is active */
  airQualityAqi?: number | null;
  airQualityPm25?: number | null;
  airQualityUv?: number | null;
  /** Observed 24h / 72h rainfall (mm) or snow depth (m) when QPE / Snow Depth overlay is active */
  accumRain24Mm?: number | null;
  accumRain72Mm?: number | null;
  accumSnowDepthM?: number | null;
  /** Formatted 72h or 6h Forecast Snow / Ice / QPF hover readout (US NDFD or Global Open-Meteo) */
  forecastAccumLabel?: string | null;
  /** Live USDA NRCS SNOTEL station hover readout when SNOTEL snowpack layer is active */
  snotelLabel?: string | null;
  wavePeriodS?: number | null;
  waveDirDeg?: number | null;
  swellHeightM?: number | null;
  buoyId?: string | null;
  buoyWaterTempC?: number | null;
  /** Surface 2 m air temperature (°C) when Surface Temperature overlay is active */
  tempC?: number | null;
  /** Surface 2 m dew point (°C) when Dew Point overlay is active */
  dewpointC?: number | null;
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

export interface Minutely15Point {
  time: string;
  precipMm: number;
  rainMm: number;
  snowCm: number;
  weatherCode: number;
}

export interface SavedLocation {
  id: string;
  name: string;
  lat: number;
  lon: number;
  savedAtMs: number;
}

export interface MeasurePoint {
  lat: number;
  lon: number;
}

export interface TripEndpoint {
  label: string;
  lat: number;
  lon: number;
}

export type TripConditionTier = 'clear' | 'rain' | 'heavy-rain' | 'snow' | 'ice' | 'wind';

export interface TripHourlySlice {
  /** UTC epoch milliseconds for each forecast hour */
  timesMs: number[];
  tempC: number[];
  dewpointC?: number[];
  precipProb: number[];
  precipMm: number[];
  snowfallCm: number[];
  weatherCode: number[];
  windSpeedKmh: number[];
  windDirectionDeg?: number[];
  windGustKmh: number[];
  visibilityM: number[];
  temp925C: number[];
  temp850C: number[];
}

export interface TripCorridorRaw {
  origin: TripEndpoint;
  destination: TripEndpoint;
  /** Route polyline as [lon, lat][] pairs */
  geometry: Array<[number, number]>;
  totalDistanceM: number;
  totalDurationSec: number;
  isEstimatedFallback: boolean;
  waypoints: Array<{
    index: number;
    lat: number;
    lon: number;
    distFromStartM: number;
    elapsedSec: number;
    geometryIdx: number;
    label: string;
    hourly: TripHourlySlice;
  }>;
  fetchedAtMs: number;
}

export interface TripWaypointForecast {
  index: number;
  lat: number;
  lon: number;
  label: string;
  distFromStartM: number;
  elapsedSec: number;
  arrivalMs: number;
  tempC: number;
  dewpointC?: number;
  precipProb: number;
  precipMm: number;
  snowfallCm: number;
  weatherCode: number;
  windSpeedKmh: number;
  windDirectionDeg?: number;
  windGustKmh: number;
  visibilityM: number;
  temp925C?: number;
  temp850C?: number;
  hasWarmNoseIce: boolean;
  tier: TripConditionTier;
  color: string;
  conditionLabel: string;
  alerts: WeatherAlertFeature[];
}

export interface TripDepartureRecommendation {
  bestOffsetHours: number;
  bestDepartMs: number;
  bestScore: number;
  currentScore: number;
  summary: string;
}

export interface TripCorridorEvaluation {
  departMs: number;
  arrivalMs: number;
  totalDistanceM: number;
  totalDurationSec: number;
  isEstimatedFallback: boolean;
  worstTier: TripConditionTier;
  headline: string;
  waypoints: TripWaypointForecast[];
  segments: Array<{
    coordinates: Array<[number, number]>;
    tier: TripConditionTier;
    color: string;
  }>;
  intersectingAlerts: WeatherAlertFeature[];
  recommendation: TripDepartureRecommendation | null;
  /** True when departure or arrival extends past 48h into Day 3–6 synoptic rough-planning range */
  isExtendedHorizon?: boolean;
}

export interface HourlyForecastPoint {
  time: string;
  tempC: number;
  apparentTempC?: number;
  dewpointC?: number;
  humidityPct?: number;
  precipProb: number;
  precipMm: number;
  snowfallCm?: number;
  weatherCode?: number;
  windSpeedKmh?: number;
  windDirectionDeg?: number;
  windGustKmh?: number;
  pressureHpa?: number;
}

export type AirColumnLevelLabel = 'SFC' | '925' | '850' | '700' | '500';

export interface AirColumnLevel {
  /** Nominal pressure in hPa (surface uses barometric station pressure; aloft uses 925/850/700/500) */
  pressureHpa: number;
  label: AirColumnLevelLabel;
  /** Approximate altitude in meters AGL (derived via hypsometric thickness) */
  altAglM: number;
  tempC: number;
  dewpointC: number;
  rhPct: number;
  windSpeedKmh: number;
  windDirDeg: number;
}

export interface HourlyAirColumn {
  time: string;
  /** Freezing level altitude in meters MSL (null if unavailable) */
  freezingLevelM: number | null;
  /** Surface-based CAPE in J/kg */
  capeJkg: number;
  /** Surface 2 m wet-bulb temperature in °C */
  wetBulbC: number;
  /** Ordered surface -> 500 hPa, skipping subterranean pressure levels at high elevation */
  levels: AirColumnLevel[];
}

export interface DailyForecastPoint {
  /** Local ISO calendar date YYYY-MM-DD */
  date: string;
  weatherCode: number;
  tempMaxC: number;
  tempMinC: number;
  precipSumMm: number;
  snowfallSumCm: number;
  precipProbMax: number;
  windMaxKmh: number;
}

export interface NwsForecastPeriod {
  name: string;
  startTime: string;
  isDaytime: boolean;
  temperature: number;
  temperatureUnit: string;
  shortForecast: string;
  detailedForecast: string;
}

export interface EnsembleQuantiles {
  p10: number;
  p50: number;
  p90: number;
  mean: number;
}

export type EnsembleConfidenceTier = 'high' | 'moderate' | 'low';

export type EnsembleScenarioKind =
  'rain-snow-split' | 'track-split' | 'model-divergence' | 'high-confidence';

export type EnsembleModelKey = 'wn2' | 'euro-ifs' | 'euro-aifs' | 'gfs' | 'icon' | 'gem';

export type EnsembleModelFilter = 'all' | EnsembleModelKey;

export interface EnsembleModelDaySummary {
  id: EnsembleModelKey;
  label: string;
  shortLabel: string;
  kind: 'ai' | 'physics';
  memberCount: number;
  /** Lead-time-aware skill weight share (0..100%) in this day's global consensus */
  weightPct: number;
  tempMaxC: EnsembleQuantiles;
  tempMinC: EnsembleQuantiles;
  precipMm: EnsembleQuantiles;
  snowCm: EnsembleQuantiles;
  windMaxKmh: EnsembleQuantiles;
  wetPct: number;
  snowPct: number;
}

export interface EnsembleScenarioSignal {
  kind: EnsembleScenarioKind;
  badge: string;
  summary: string;
  /** Optional probability split for bimodal rain/snow or wet/dry scenarios */
  snowPct?: number;
  rainPct?: number;
  wetPct?: number;
  dryPct?: number;
  snowClusterMedianCm?: number;
  wetClusterMedianMm?: number;
  /** Exact pair of flagship models driving a cross-model split */
  divergence?: {
    metric: 'temp' | 'precip';
    highLabel: string;
    highVal: number;
    lowLabel: string;
    lowVal: number;
  };
}

export interface AiEnsembleDay {
  date: string;
  memberCount: number;
  wn2MemberCount: number;
  aifsMemberCount: number;
  tempMaxC: EnsembleQuantiles;
  tempMinC: EnsembleQuantiles;
  precipMm: EnsembleQuantiles;
  snowCm: EnsembleQuantiles;
  windMaxKmh: EnsembleQuantiles;
  /** Share of all members predicting >= 0.5 mm liquid-equivalent precip (0..100) */
  wetPct: number;
  /** Share of paired members predicting >= 0.5 cm snowfall (0..100) */
  snowPct: number;
  /** Full per-model ensemble summaries (WeatherNext 2, Euro IFS, Euro AIFS, US GFS, DWD ICON, Canada GEM) */
  models: Partial<Record<EnsembleModelKey, EnsembleModelDaySummary>>;
  /** Legacy per-model median aliases for WeatherNext 2 & ECMWF AIFS */
  wn2: {
    tempMaxC: number | null;
    tempMinC: number | null;
    precipMm: number | null;
    snowCm: number | null;
  };
  aifs: {
    tempMaxC: number | null;
    tempMinC: number | null;
    precipMm: number | null;
    snowCm: number | null;
  };
  confidence: EnsembleConfidenceTier;
  scenario: EnsembleScenarioSignal | null;
}

export interface AiEnsembleForecast {
  lat: number;
  lon: number;
  fetchedAtMs: number;
  totalMembers: number;
  modelCount: number;
  modelCounts: Partial<Record<EnsembleModelKey, number>>;
  wn2Members: number;
  aifsMembers: number;
  headline: string;
  days: AiEnsembleDay[];
}

export interface PointWeather {
  lat: number;
  lon: number;
  placeName: string;
  admin?: string;
  country?: string;
  temperatureC: number;
  apparentTempC: number;
  dewpointC?: number;
  humidityPct: number;
  windSpeedKmh: number;
  windDirectionDeg: number;
  windGustKmh: number;
  /** Mid-level 700 hPa storm-steering wind (piggybacked on point weather call, 0 extra requests) */
  steeringWindKmh?: number;
  steeringWindFromDeg?: number;
  precipMm: number;
  pressureHpa?: number | null;
  pressureTrend?: 'rising' | 'falling' | 'steady';
  weatherCode: number;
  isDay: boolean;
  elevationM?: number;
  minutely15?: Minutely15Point[];
  hourly: HourlyForecastPoint[];
  airColumn?: HourlyAirColumn[];
  daily?: DailyForecastPoint[];
  nwsSummary?: {
    shortForecast: string;
    detailedForecast: string;
    periodName: string;
  };
  nwsPeriods?: NwsForecastPeriod[];
  marine?: PointMarineSummary;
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

export type StormSeverityTier = 'tvs' | 'meso' | 'hail' | 'strong' | 'cell';

export interface StormCellAttribute {
  id: string;
  nexrad: string;
  stationId: string;
  stormId: string;
  lat: number;
  lon: number;
  azimuthDeg: number;
  rangeNm: number;
  tvs: 'TVS' | 'ETVS' | 'NONE';
  meso: number | null;
  posh: number;
  poh: number;
  maxHailIn: number;
  vil: number;
  maxDbz: number;
  maxDbzHeightKft: number;
  topKft: number;
  /** Meteorological FROM direction in degrees [0, 360) */
  motionFromDeg: number;
  /** Travel TO bearing in degrees [0, 360) */
  motionToDeg: number;
  speedKt: number;
  validIso: string;
  severityTier: StormSeverityTier;
  color: string;
  badgeLabel: string;
  /** 'nst' when enriched from live WSR-88D Level III Product 58 (SCIT), 'vector' when estimated from motion vector */
  trackSource?: 'nst' | 'vector';
  /** True when WSR-88D SCIT classifies this as a newly detected cell with no forecast track yet */
  isNewCell?: boolean;
  /** Published forecast horizon in minutes (0, 15, 30, 45, or 60) */
  forecastHorizonMin?: number;
  /** Count of observed past volume-scan centroids in the curved SCIT history trail */
  pastPointsCount?: number;
  /** WSR-88D SCIT latest forecast error (nautical miles) */
  fcstErrNm?: number | null;
  /** WSR-88D SCIT mean historical forecast error (nautical miles) */
  meanErrNm?: number | null;
}

export interface StormTracksBundle {
  cells: StormCellAttribute[];
  cellsById: Record<string, StormCellAttribute>;
  cellsGeoJson: GeoJSON.FeatureCollection;
  tracksGeoJson: GeoJSON.FeatureCollection;
  conesGeoJson: GeoJSON.FeatureCollection;
  waypointsGeoJson: GeoJSON.FeatureCollection;
  tvsCount: number;
  mesoCount: number;
  hailCount: number;
  fetchedAtMs: number;
}

export interface OverlayState {
  satellite: SatelliteMode;
  nwsAlerts: boolean;
  spcOutlook: boolean;
  stormReports: boolean;
  stormTracks: boolean;
  lightning: boolean;
  radarDomes: boolean;
  rangeRings: boolean;
}

export type WatchdogAlertCategory = 'extreme' | 'severe' | 'lightning' | 'precip' | 'advisory';

export type WarningTier = 'all' | 'warnings' | 'extreme';
export type PrecipMinIntensity = 'any' | 'heavy';
export type AlertPresetId = 'essential' | 'chaser' | 'severe' | 'custom';

export interface AlertWatchdogRules {
  /** Master toggle for live in-app Dark Sky status banner & watchdog evaluation */
  enabled: boolean;
  /** Dispatch native OS / PWA notifications while Baric is open */
  browserNotifications: boolean;
  /** Opt-in closed-app encrypted Web Push via baric-api Cloudflare Worker */
  backgroundPush: boolean;
  /** Dark Sky hyperlocal rain / snow starting soon & ending soon alerts */
  rainOnset: boolean;
  /** Minimum precipitation intensity to trigger onset alerts */
  precipMinIntensity: PrecipMinIntensity;
  /** Official NWS / ECCC / MET Norway warnings intersecting watched locations */
  severeWarnings: boolean;
  /** Severity tier filter for official warnings */
  warningTier: WarningTier;
  /** Live GOES GLM lightning strike proximity alerts */
  lightningProximity: boolean;
  /** Lightning alert radius in km (16 = 10 mi, 24 = 15 mi, 40 = 25 mi) */
  lightningRadiusKm: 16 | 24 | 40;
  /** Wind gust alert threshold in km/h (null = off, 48 ≈ 30 mph, 64 ≈ 40 mph, 80 ≈ 50 mph) */
  highWindThresholdKmh: number | null;
  /** Alert when temperature or feels-like drops to <= 0°C (32°F) */
  freezeAlert: boolean;
  /** Suppress OS/push notifications during custom quiet hours */
  quietHoursEnabled: boolean;
  /** Local quiet-hours start hour [0..23] (default 22 = 10 PM) */
  quietStartHour: number;
  /** Local quiet-hours end hour [0..23] (default 7 = 7 AM) */
  quietEndHour: number;
  /** Allow Tornado Warnings & Extreme emergencies to break through quiet hours */
  quietBypassExtreme: boolean;
  /** Per-location muted place IDs (still viewable in dashboard, no banner or push) */
  mutedPlaceIds: string[];
}

export interface WatchdogAlertItem {
  id: string;
  dedupeKey: string;
  placeId: string;
  placeName: string;
  lat: number;
  lon: number;
  category: WatchdogAlertCategory;
  title: string;
  body: string;
  timestampMs: number;
  officialAlert?: WeatherAlertFeature;
}

export interface WatchdogLogEntry {
  id: string;
  dedupeKey: string;
  category: WatchdogAlertCategory;
  title: string;
  body: string;
  placeName: string;
  lat: number;
  lon: number;
  firedAtMs: number;
}

export type PrecipAccumMode =
  'off' | 'qpe24' | 'qpe72' | 'snow' | 'snowFcst' | 'iceFcst' | 'qpfFcst';

export type ForecastAccumMode = 'snowFcst' | 'iceFcst' | 'qpfFcst';

/** `'total'` = 72-hour storm total; `0 | 6 | 12 | ... | 66` = 6-hour forecast slice offset (hours) */
export type ForecastAccumStep = 'total' | number;

export function isForecastAccumMode(mode: PrecipAccumMode): mode is ForecastAccumMode {
  return mode === 'snowFcst' || mode === 'iceFcst' || mode === 'qpfFcst';
}

export interface NdfdTimeWindow {
  startMs: number;
  endMs: number;
  label: string;
}

export interface WinterForecastGrid {
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
  /** UTC epoch ms of the 00h start of the 72h forecast grid */
  baseTimeMs: number;
  /** 72h cumulative forecast snowfall (cm), freezing-rain ice (mm), and total precip (mm) */
  snow72Cm: Float32Array;
  ice72Mm: Float32Array;
  precip72Mm: Float32Array;
  /** 12 × 6-hour incremental slices [stepIdx * rows * cols + r * cols + c] */
  snow6hCm: Float32Array;
  ice6hMm: Float32Array;
  precip6hMm: Float32Array;
  hasSnowData: boolean;
  hasIceData: boolean;
  hasPrecipData: boolean;
  fetchedAtMs: number;
}

export interface PrecipAccumGrid {
  west: number;
  south: number;
  east: number;
  north: number;
  cols: number;
  rows: number;
  /** Trailing 24-hour accumulated precipitation (mm) per grid point [rows * cols] */
  rain24Mm: Float32Array;
  /** Trailing 72-hour accumulated precipitation (mm) per grid point [rows * cols] */
  rain72Mm: Float32Array;
  /** Current snow depth on ground (meters) per grid point [rows * cols] */
  snowDepthM: Float32Array;
  hasRainData: boolean;
  hasSnowData: boolean;
  fetchedAtMs: number;
}

export interface PointPrecipAccum {
  rain24Mm: number;
  rain72Mm: number;
  snowDepthM: number;
  fetchedAtMs: number;
}

export type TropicalCategory = 'TD' | 'TS' | 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'INVEST';

export interface TropicalForecastPoint {
  label: string;
  lat: number;
  lon: number;
  maxWindKt: number | null;
  category: TropicalCategory;
}

export interface TropicalCyclone {
  id: string;
  name: string;
  basin: string;
  source: 'nhc' | 'gdacs';
  category: TropicalCategory;
  categoryLabel: string;
  color: string;
  lat: number;
  lon: number;
  maxWindKt: number | null;
  gustKt: number | null;
  pressureHpa: number | null;
  advisoryNum: string | null;
  advisoryTime: string | null;
  summary: string | null;
  reportUrl: string | null;
  forecastPoints: TropicalForecastPoint[];
}

export interface TropicalCyclonesBundle {
  storms: TropicalCyclone[];
  eyesGeoJson: GeoJSON.FeatureCollection;
  conesGeoJson: GeoJSON.FeatureCollection;
  tracksGeoJson: GeoJSON.FeatureCollection;
  windRadiiGeoJson: GeoJSON.FeatureCollection;
  watchesGeoJson: GeoJSON.FeatureCollection;
  outlooksGeoJson: GeoJSON.FeatureCollection;
  fetchedAtMs: number;
}
