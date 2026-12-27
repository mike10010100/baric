import { sampleSteeringVectorAt, type SteeringVector } from './steeringFlow';
import { destinationPoint } from '../utils/geoMeasure';
import { sampleCompositeAt, sampleLiveFieldFineAt, type FineRadarSample } from './tileHarmonizer';
import type { Minutely15Point, PointWeather, PrecipType, TimelineFrame } from '../types/radar';

export interface PrecipEtaBar {
  offsetMin: number;
  label: string;
  level01: number; // 0..1 normalized intensity
  precipType: PrecipType;
  fromRadar: boolean;
}

export interface PrecipEtaSummary {
  status: 'active' | 'incoming' | 'dry';
  headline: string;
  subline: string;
  precipType: PrecipType;
  sourceLabel: string;
  bars: PrecipEtaBar[];
}

export interface PrecipEtaOptions {
  sampleLiveFine?: (
    lat: number,
    lon: number,
    zoom: number,
    winterPrecip?: boolean,
  ) => FineRadarSample;
  steeringOverride?: SteeringVector | null;
}

interface FineRaySlot {
  offsetMin: number;
  covered: boolean;
  dbz: number;
  level01: number;
  precipType: PrecipType;
}

const RAY_STEP_MIN = 5;
const RAY_SLOTS = 13; // 0, 5, 10, ..., 60 min
const RAY_MIN_DBZ = 14; // Ignore faint <14 dBZ ground clutter / clear-air chaff
const RAY_SOLID_DBZ = 20; // Single-step confident echo threshold

function precipTypeFromWmo(code: number, snowCm: number, rainMm: number): PrecipType {
  if (code === 56 || code === 57 || code === 66 || code === 67) return 'ice';
  if (snowCm > 0.02 && rainMm > 0.05) return 'mix';
  if (snowCm > 0.02 || (code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  return 'rain';
}

function precipTypeWord(t: PrecipType, capitalize = true): string {
  const raw =
    t === 'snow' ? 'snow' : t === 'mix' ? 'wintry mix' : t === 'ice' ? 'freezing rain' : 'rain';
  return capitalize ? raw.charAt(0).toUpperCase() + raw.slice(1) : raw;
}

function formatDurationShort(mins: number): string {
  const safeMins = Number.isFinite(mins) ? Math.max(0, Math.round(mins)) : 0;
  if (safeMins < 60) return `${safeMins} min`;
  const h = Math.floor(safeMins / 60);
  const m = safeMins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function formatClockFromOffset(offsetMin: number): string {
  const safeOffset = Number.isFinite(offsetMin) ? offsetMin : 0;
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(Date.now() + safeOffset * 60_000));
}

function dbzToLevel01(dbz: number): number {
  if (!Number.isFinite(dbz) || dbz < 12) return 0;
  return Math.max(0.14, Math.min(1, (dbz - 8) / 48));
}

function precipMm15ToLevel01(mm15: number, snowCm15: number): number {
  const safeMm = Number.isFinite(mm15) && mm15 > 0 ? mm15 : 0;
  const safeSnow = Number.isFinite(snowCm15) && snowCm15 > 0 ? snowCm15 : 0;
  const effective = Math.max(safeMm, safeSnow * 0.8);
  if (effective < 0.06) return 0;
  return Math.max(0.14, Math.min(1, Math.sqrt(effective / 2.2)));
}

function sampleCrossTrackRaySlot(
  cLat: number,
  cLon: number,
  offsetMin: number,
  perpLeft: number,
  perpRight: number,
  mapZoom: number,
  winterPrecip: boolean,
  sampleFn: (lat: number, lon: number, zoom: number, winterPrecip?: boolean) => FineRadarSample,
): { covered: boolean; bestDbz: number; bestType: PrecipType } {
  const center = sampleFn(cLat, cLon, mapZoom, winterPrecip);
  let covered = center.covered;
  let bestDbz = center.dbz;
  let bestType = center.precipType;

  // For lead times > 0, check ±1.5..4 km cross-track so narrow squall bands aren't missed
  if (offsetMin > 0) {
    const spreadKm = Math.min(4.0, 1.5 + offsetMin * 0.045);
    const [lLon, lLat] = destinationPoint(cLat, cLon, perpLeft, spreadKm);
    const [rLon, rLat] = destinationPoint(cLat, cLon, perpRight, spreadKm);
    const left = sampleFn(lLat, lLon, mapZoom, winterPrecip);
    const right = sampleFn(rLat, rLon, mapZoom, winterPrecip);
    covered = covered || left.covered || right.covered;
    if (left.dbz > bestDbz) {
      bestDbz = left.dbz;
      bestType = left.precipType;
    }
    if (right.dbz > bestDbz) {
      bestDbz = right.dbz;
      bestType = right.precipType;
    }
  }

  return { covered, bestDbz, bestType };
}

/**
 * Marches a 1D upwind ray across 0..60 min in 5-minute steps through already-cached
 * high-resolution live radar tiles along the physical storm steering vector
 * (NEXRAD 3D cell motion -> 700/500 hPa mid-level steering wind).
 * Samples a narrow 3-point cross-track spread (±1.5..4 km) to absorb minor heading drift
 * while costing <0.15 ms CPU and zero extra network requests.
 */
function traceUpwindRadarRay(
  lat: number,
  lon: number,
  mapZoom: number,
  winterPrecip: boolean,
  steering: SteeringVector | null,
  sampleFn: (lat: number, lon: number, zoom: number, winterPrecip?: boolean) => FineRadarSample,
): FineRaySlot[] | null {
  if (
    !steering ||
    !Number.isFinite(steering.speedKmh) ||
    !Number.isFinite(steering.fromDeg) ||
    steering.speedKmh < 6 ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 85
  ) {
    return null;
  }

  const slots: FineRaySlot[] = [];
  const perpLeft = (((steering.fromDeg + 270) % 360) + 360) % 360;
  const perpRight = (((steering.fromDeg + 90) % 360) + 360) % 360;
  let anyCovered = false;

  for (let i = 0; i < RAY_SLOTS; i++) {
    const offsetMin = i * RAY_STEP_MIN;
    const distKm = (steering.speedKmh * offsetMin) / 60;
    const [cLon, cLat] =
      distKm > 0.05 ? destinationPoint(lat, lon, steering.fromDeg, distKm) : [lon, lat];

    const { covered, bestDbz, bestType } = sampleCrossTrackRaySlot(
      cLat,
      cLon,
      offsetMin,
      perpLeft,
      perpRight,
      mapZoom,
      winterPrecip,
      sampleFn,
    );

    if (covered) anyCovered = true;
    const cleanDbz = bestDbz >= RAY_MIN_DBZ ? bestDbz : 0;
    slots.push({
      offsetMin,
      covered,
      dbz: cleanDbz,
      level01: dbzToLevel01(cleanDbz),
      precipType: bestType,
    });
  }

  return anyCovered ? slots : null;
}

interface RadarSlotHit {
  dbz: number;
  precipType: PrecipType;
  kind: string;
}

function resolveSteeringVector(
  weather: PointWeather,
  hasValidCoord: boolean,
  options?: PrecipEtaOptions,
): SteeringVector | null {
  if (options?.steeringOverride !== undefined) {
    return options.steeringOverride;
  }
  if (!hasValidCoord) return null;
  const fallbackPointWind =
    weather.steeringWindKmh != null && weather.steeringWindFromDeg != null
      ? {
          speedKmh: weather.steeringWindKmh,
          fromDeg: weather.steeringWindFromDeg,
        }
      : null;
  return sampleSteeringVectorAt(weather.lat, weather.lon, {
    hourFloat: 0,
    fallbackPointWind,
  });
}

function buildRadarSlotMap(
  weather: PointWeather,
  frames: TimelineFrame[],
  mapZoom: number,
  winterPrecip: boolean,
  hasValidCoord: boolean,
  sampleFine: (lat: number, lon: number, zoom: number, winterPrecip?: boolean) => FineRadarSample,
  slots: number,
): Map<number, RadarSlotHit> {
  const radarBySlot = new Map<number, RadarSlotHit>();
  if (!hasValidCoord) return radarBySlot;

  const liveFine0 = sampleFine(weather.lat, weather.lon, mapZoom, winterPrecip);
  if (liveFine0.covered && Number.isFinite(liveFine0.dbz) && liveFine0.dbz >= RAY_MIN_DBZ) {
    radarBySlot.set(0, { dbz: liveFine0.dbz, precipType: liveFine0.precipType, kind: 'live' });
  } else {
    const liveSample = sampleCompositeAt(weather.lat, weather.lon, mapZoom, '', winterPrecip);
    if (liveSample) {
      radarBySlot.set(0, { ...liveSample, kind: 'live' });
    }
  }

  for (const f of frames) {
    if (
      f.kind === 'observed' ||
      typeof f.forecastMinutes !== 'number' ||
      !Number.isFinite(f.forecastMinutes) ||
      f.forecastMinutes <= 0
    ) {
      continue;
    }
    const slotIdx = Math.round(f.forecastMinutes / 15);
    if (slotIdx < 1 || slotIdx >= slots) continue;
    const sample = sampleCompositeAt(weather.lat, weather.lon, mapZoom, f.isoTime, winterPrecip);
    if (sample) {
      radarBySlot.set(slotIdx, { ...sample, kind: f.kind });
    }
  }

  return radarBySlot;
}

function aggregateUpwindRaySlot(
  upwindRay: FineRaySlot[] | null,
  slotIdx: number,
  fallbackType: PrecipType,
): { rayMaxLevel: number; rayType: PrecipType; rayCoveredAll: boolean } {
  if (!upwindRay || slotIdx > 4) {
    return { rayMaxLevel: 0, rayType: fallbackType, rayCoveredAll: false };
  }
  const s0 = slotIdx === 0 ? 0 : (slotIdx - 1) * 3 + 1;
  const sEnd = slotIdx === 0 ? 0 : Math.min(upwindRay.length - 1, s0 + 2);
  let rayMaxLevel = 0;
  let rayType = fallbackType;
  let rayCoveredAll = true;
  for (let s = s0; s <= sEnd; s++) {
    const rs = upwindRay[s];
    if (!rs.covered) rayCoveredAll = false;
    if (rs.level01 > rayMaxLevel) {
      rayMaxLevel = rs.level01;
      rayType = rs.precipType;
    }
  }
  return { rayMaxLevel, rayType, rayCoveredAll };
}

function computeSlotEntry(
  i: number,
  m: Minutely15Point | undefined,
  upwindRay: FineRaySlot[] | null,
  rHit: RadarSlotHit | undefined,
  currentPrecipMm: number,
  currentWeatherCode: number,
  winterPrecip: boolean,
): {
  active: boolean;
  level: number;
  precipType: PrecipType;
  fromRadar: boolean;
  usedRadarFlow: boolean;
  usedUpwindRay: boolean;
} {
  const mPrecip = m && Number.isFinite(m.precipMm) ? m.precipMm : 0;
  const mSnow = m && Number.isFinite(m.snowCm) ? m.snowCm : 0;
  const mRain = m && Number.isFinite(m.rainMm) ? m.rainMm : 0;
  const mCode =
    m && Number.isFinite(m.weatherCode) ? m.weatherCode : i === 0 ? currentWeatherCode : 0;

  const mLevel = precipMm15ToLevel01(mPrecip, mSnow);
  const mType = precipTypeFromWmo(mCode, mSnow, mRain);

  const { rayMaxLevel, rayType, rayCoveredAll } = aggregateUpwindRaySlot(upwindRay, i, mType);
  const usedUpwindRay = rayMaxLevel > 0 && i > 0;
  const rLevel = rHit ? dbzToLevel01(rHit.dbz) : 0;
  const bestRadarLevel = Math.max(rayMaxLevel, rLevel);
  const bestRadarType =
    rayMaxLevel >= rLevel && rayMaxLevel > 0 ? rayType : (rHit?.precipType ?? mType);

  if (bestRadarLevel > 0) {
    return {
      active: true,
      level: Math.max(bestRadarLevel, mLevel),
      precipType: winterPrecip ? bestRadarType : mType,
      fromRadar: true,
      usedRadarFlow: i > 0 && rLevel > 0,
      usedUpwindRay,
    };
  }
  if (mLevel > 0) {
    const suppressGhostDrizzle =
      rayCoveredAll && i === 0 && currentPrecipMm < 0.05 && mLevel < 0.25;
    return {
      active: !suppressGhostDrizzle,
      level: suppressGhostDrizzle ? 0 : mLevel,
      precipType: mType,
      fromRadar: false,
      usedRadarFlow: false,
      usedUpwindRay,
    };
  }
  if (i === 0 && currentPrecipMm > 0.05) {
    return {
      active: true,
      level: precipMm15ToLevel01(currentPrecipMm * 0.25, 0),
      precipType: precipTypeFromWmo(currentWeatherCode, 0, currentPrecipMm),
      fromRadar: false,
      usedRadarFlow: false,
      usedUpwindRay,
    };
  }
  return {
    active: false,
    level: 0,
    precipType: 'rain',
    fromRadar: false,
    usedRadarFlow: false,
    usedUpwindRay,
  };
}

function applyMinutelyAndRadarSlots(
  slots: number,
  minutely: PointWeather['minutely15'],
  upwindRay: FineRaySlot[] | null,
  radarBySlot: Map<number, RadarSlotHit>,
  currentPrecipMm: number,
  currentWeatherCode: number,
  winterPrecip: boolean,
): {
  activeFlags: boolean[];
  levels: number[];
  types: PrecipType[];
  fromRadar: boolean[];
  usedRadarFlow: boolean;
  usedUpwindRay: boolean;
} {
  const activeFlags = new Array<boolean>(slots).fill(false);
  const levels = new Array<number>(slots).fill(0);
  const types = new Array<PrecipType>(slots).fill('rain');
  const fromRadar = new Array<boolean>(slots).fill(false);
  let usedRadarFlow = false;
  let usedUpwindRay = false;
  const minutelyList = Array.isArray(minutely) ? minutely : [];

  for (let i = 0; i < slots; i++) {
    const entry = computeSlotEntry(
      i,
      minutelyList[i],
      upwindRay,
      radarBySlot.get(i),
      currentPrecipMm,
      currentWeatherCode,
      winterPrecip,
    );
    activeFlags[i] = entry.active;
    levels[i] = entry.level;
    types[i] = entry.precipType;
    fromRadar[i] = entry.fromRadar;
    if (entry.usedRadarFlow) usedRadarFlow = true;
    if (entry.usedUpwindRay) usedUpwindRay = true;
  }

  return { activeFlags, levels, types, fromRadar, usedRadarFlow, usedUpwindRay };
}

function applyHourlyFallback(
  hourlyList: PointWeather['hourly'],
  slots: number,
  activeFlags: boolean[],
  levels: number[],
): void {
  const list = Array.isArray(hourlyList) ? hourlyList : [];
  for (let h = 0; h < Math.min(6, list.length); h++) {
    const hr = list[h];
    const hrPrecip = hr && Number.isFinite(hr.precipMm) ? hr.precipMm : 0;
    const hrProb = hr && Number.isFinite(hr.precipProb) ? hr.precipProb : 0;
    if (hrPrecip <= 0.1 && hrProb < 65) continue;

    const lvl = hrPrecip > 0.1 ? precipMm15ToLevel01(hrPrecip * 0.25, 0) : 0.22;
    for (let q = 0; q < 4; q++) {
      const idx = h * 4 + q;
      if (idx < slots && !activeFlags[idx]) {
        levels[idx] = lvl;
        activeFlags[idx] = true;
      }
    }
  }
}

function buildEtaBars(levels: number[], types: PrecipType[], fromRadar: boolean[]): PrecipEtaBar[] {
  const bars: PrecipEtaBar[] = [];
  for (let i = 0; i < 8; i++) {
    const mins = i * 15;
    bars.push({
      offsetMin: mins,
      label:
        mins === 0 ? 'Now' : mins === 30 ? '30m' : mins === 60 ? '1h' : mins === 90 ? '90m' : '',
      level01: levels[i],
      precipType: types[i],
      fromRadar: fromRadar[i],
    });
  }
  return bars;
}

interface UpwindTimingResult {
  fineEndMin: number | null;
  fineStartMin: number | null;
  fineStartDurMin: number | null;
  fineStartType: PrecipType | null;
  fineStartHeavy: boolean;
  usedRay: boolean;
}

const EMPTY_UPWIND_TIMING: UpwindTimingResult = {
  fineEndMin: null,
  fineStartMin: null,
  fineStartDurMin: null,
  fineStartType: null,
  fineStartHeavy: false,
  usedRay: false,
};

function findUpwindClearBreakMin(upwindRay: FineRaySlot[]): number | null {
  for (let i = 1; i < upwindRay.length - 1; i++) {
    const cur = upwindRay[i];
    const next = upwindRay[i + 1];
    if (cur.covered && next.covered && cur.dbz === 0 && next.dbz === 0) {
      return cur.offsetMin;
    }
  }
  return null;
}

function findUpwindIncomingStart(
  upwindRay: FineRaySlot[],
  types: PrecipType[],
  currentTempC: number,
  winterPrecip: boolean,
): UpwindTimingResult {
  for (let i = 1; i < upwindRay.length; i++) {
    const cur = upwindRay[i];
    const next = upwindRay[i + 1];
    const confirmed =
      cur.dbz >= RAY_SOLID_DBZ ||
      (cur.dbz >= RAY_MIN_DBZ && next !== undefined && next.dbz >= RAY_MIN_DBZ);
    if (!confirmed) continue;

    const bucketIdx = Math.min(4, Math.ceil(i / 3));
    const fallbackType: PrecipType =
      types[bucketIdx] !== 'rain' ? types[bucketIdx] : currentTempC <= 0.5 ? 'snow' : 'rain';
    let peakDbz = cur.dbz;
    let count = 0;
    for (let j = i; j < upwindRay.length && upwindRay[j].dbz >= RAY_MIN_DBZ; j++) {
      count++;
      if (upwindRay[j].dbz > peakDbz) peakDbz = upwindRay[j].dbz;
    }
    return {
      fineEndMin: null,
      fineStartMin: cur.offsetMin,
      fineStartDurMin: Math.max(10, count * RAY_STEP_MIN),
      fineStartType: winterPrecip ? cur.precipType : fallbackType,
      fineStartHeavy: peakDbz >= 40,
      usedRay: true,
    };
  }
  return EMPTY_UPWIND_TIMING;
}

function detectUpwindOnsetOrEnd(
  upwindRay: FineRaySlot[] | null,
  activeFlags: boolean[],
  types: PrecipType[],
  currentTempC: number,
  winterPrecip: boolean,
): UpwindTimingResult {
  if (!upwindRay) return EMPTY_UPWIND_TIMING;

  if (activeFlags[0] && upwindRay[0].dbz >= RAY_MIN_DBZ) {
    const fineEndMin = findUpwindClearBreakMin(upwindRay);
    return fineEndMin !== null
      ? { ...EMPTY_UPWIND_TIMING, fineEndMin, usedRay: true }
      : EMPTY_UPWIND_TIMING;
  }

  if (!activeFlags[0]) {
    return findUpwindIncomingStart(upwindRay, types, currentTempC, winterPrecip);
  }

  return EMPTY_UPWIND_TIMING;
}

function findNextActiveSlotMin(
  activeFlags: boolean[],
  startSlot: number,
  slots: number,
): number | null {
  for (let j = Math.max(1, startSlot); j < slots; j++) {
    if (activeFlags[j]) return j * 15;
  }
  return null;
}

function buildActivePrecipSummary(
  slots: number,
  activeFlags: boolean[],
  levels: number[],
  types: PrecipType[],
  fineEndMin: number | null,
  sourceLabel: string,
  bars: PrecipEtaBar[],
): PrecipEtaSummary {
  const nowType = types[0];
  const isHeavy = levels[0] >= 0.62;
  const prefix = isHeavy
    ? `Heavy ${precipTypeWord(nowType, false)}`
    : precipTypeWord(nowType, true);

  let resolvedEndMin = fineEndMin;
  if (resolvedEndMin === null) {
    for (let i = 1; i < slots; i++) {
      if (!activeFlags[i] && (i + 1 >= slots || !activeFlags[i + 1])) {
        resolvedEndMin = i * 15;
        break;
      }
    }
  }

  if (resolvedEndMin !== null) {
    const resumeMin = findNextActiveSlotMin(
      activeFlags,
      Math.ceil((resolvedEndMin + 20) / 15),
      slots,
    );
    const subline =
      resumeMin !== null
        ? `Dry break near ${formatClockFromOffset(resolvedEndMin)} · another wave ~${formatClockFromOffset(resumeMin)}`
        : `Expected to taper off around ${formatClockFromOffset(resolvedEndMin)}`;
    return {
      status: 'active',
      headline: `${prefix} ending in ~${formatDurationShort(resolvedEndMin)}`,
      subline,
      precipType: nowType,
      sourceLabel,
      bars,
    };
  }

  return {
    status: 'active',
    headline: `${prefix} continuing for 6+ hrs`,
    subline: 'Steady precipitation expected through the next 6 hours',
    precipType: nowType,
    sourceLabel,
    bars,
  };
}

function buildIncomingPrecipSummary(
  slots: number,
  activeFlags: boolean[],
  types: PrecipType[],
  upwindRay: FineRaySlot[] | null,
  timing: UpwindTimingResult,
  sourceLabel: string,
  bars: PrecipEtaBar[],
): PrecipEtaSummary | null {
  if (timing.fineStartMin !== null) {
    const inType = timing.fineStartType ?? 'rain';
    const word = timing.fineStartHeavy
      ? `Heavy ${precipTypeWord(inType, false)}`
      : precipTypeWord(inType, true);
    const durMins = timing.fineStartDurMin ?? 15;
    const stillActiveAt60 = upwindRay != null && upwindRay[upwindRay.length - 1].dbz >= RAY_MIN_DBZ;
    let totalDurMins = durMins;
    if (stillActiveAt60) {
      let extraSlots = 0;
      for (let j = 4; j < slots && activeFlags[j]; j++) extraSlots++;
      totalDurMins = Math.max(durMins, 60 - timing.fineStartMin + extraSlots * 15);
    }
    const subline =
      totalDurMins >= 240
        ? `Arriving around ${formatClockFromOffset(timing.fineStartMin)} · lasting several hours`
        : `Arriving near ${formatClockFromOffset(timing.fineStartMin)} · lasts ~${formatDurationShort(totalDurMins)}`;
    return {
      status: 'incoming',
      headline: `${word} starting in ~${formatDurationShort(timing.fineStartMin)}`,
      subline,
      precipType: inType,
      sourceLabel,
      bars,
    };
  }

  const startMin = findNextActiveSlotMin(activeFlags, 1, slots);
  if (startMin === null) return null;
  const startIdx = startMin / 15;
  const inType = types[startIdx];
  let durSlots = 0;
  for (let j = startIdx; j < slots && activeFlags[j]; j++) durSlots++;
  const durMins = Math.max(15, durSlots * 15);
  const subline =
    startIdx + durSlots >= slots
      ? `Arriving around ${formatClockFromOffset(startMin)} · lasting into evening`
      : `Arriving near ${formatClockFromOffset(startMin)} · lasts ~${formatDurationShort(durMins)}`;
  return {
    status: 'incoming',
    headline: `${precipTypeWord(inType, true)} starting in ~${formatDurationShort(startMin)}`,
    subline,
    precipType: inType,
    sourceLabel,
    bars,
  };
}

function selectSourceLabel(
  usedUpwindRay: boolean,
  steering: SteeringVector | null,
  usedRadarFlow: boolean,
  liveFromRadar: boolean,
): string {
  if (usedUpwindRay) return `Upwind · ${steering?.sourceLabel ?? 'Radar'}`;
  if (usedRadarFlow) return 'Radar Flow + 15m HRRR';
  if (liveFromRadar) return 'Live Radar + 15m';
  return '15m Forecast';
}

/**
 * Synthesizes a 6-hour precipitation arrival/ending countdown (5-minute precision inside
 * the first hour when live radar & steering flow cover upwind skies!) by fusing:
 * 1. Live high-res radar upwind raycast along NEXRAD cell / 700–500 hPa steering flow (0–60m, 5m steps)
 * 2. Cached Optical-Flow Nowcast (+15m/+30m/+45m) + HRRR radar tiles when Future Radar is active
 * 3. Open-Meteo's 15-minute HRRR/NWP precipitation timeline (fetched on the same weather call!)
 */
export function computePrecipEta(
  weather: PointWeather,
  frames: TimelineFrame[],
  mapZoom: number,
  winterPrecip: boolean,
  options?: PrecipEtaOptions,
): PrecipEtaSummary {
  const slots = 24; // 0m .. +345m in 15-min steps (6 hours)
  const minutely = Array.isArray(weather.minutely15) ? weather.minutely15 : [];
  const hourlyList = Array.isArray(weather.hourly) ? weather.hourly : [];
  const safeZoom = Number.isFinite(mapZoom) ? mapZoom : 6;
  const hasValidCoord =
    Number.isFinite(weather.lat) && Number.isFinite(weather.lon) && Math.abs(weather.lat) <= 85;
  const currentPrecipMm = Number.isFinite(weather.precipMm) ? weather.precipMm : 0;
  const currentWeatherCode = Number.isFinite(weather.weatherCode) ? weather.weatherCode : 0;
  const currentTempC = Number.isFinite(weather.temperatureC) ? weather.temperatureC : 10;

  const sampleFine = options?.sampleLiveFine ?? sampleLiveFieldFineAt;
  const steering = resolveSteeringVector(weather, hasValidCoord, options);
  const upwindRay = hasValidCoord
    ? traceUpwindRadarRay(weather.lat, weather.lon, safeZoom, winterPrecip, steering, sampleFine)
    : null;
  const radarBySlot = buildRadarSlotMap(
    weather,
    frames,
    safeZoom,
    winterPrecip,
    hasValidCoord,
    sampleFine,
    slots,
  );

  const slotState = applyMinutelyAndRadarSlots(
    slots,
    minutely,
    upwindRay,
    radarBySlot,
    currentPrecipMm,
    currentWeatherCode,
    winterPrecip,
  );

  if (minutely.length === 0 && hourlyList.length > 0) {
    applyHourlyFallback(hourlyList, slots, slotState.activeFlags, slotState.levels);
  }

  const bars = buildEtaBars(slotState.levels, slotState.types, slotState.fromRadar);
  const timing = detectUpwindOnsetOrEnd(
    upwindRay,
    slotState.activeFlags,
    slotState.types,
    currentTempC,
    winterPrecip,
  );
  const sourceLabel = selectSourceLabel(
    slotState.usedUpwindRay || timing.usedRay,
    steering,
    slotState.usedRadarFlow,
    slotState.fromRadar[0],
  );

  if (slotState.activeFlags[0]) {
    return buildActivePrecipSummary(
      slots,
      slotState.activeFlags,
      slotState.levels,
      slotState.types,
      timing.fineEndMin,
      sourceLabel,
      bars,
    );
  }

  return (
    buildIncomingPrecipSummary(
      slots,
      slotState.activeFlags,
      slotState.types,
      upwindRay,
      timing,
      sourceLabel,
      bars,
    ) ?? {
      status: 'dry',
      headline: 'Dry for the next 6 hours',
      subline: 'No measurable precipitation on radar or 15-min forecast',
      precipType: 'rain',
      sourceLabel,
      bars,
    }
  );
}
