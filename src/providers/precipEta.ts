import {
  sampleSteeringVectorAt,
  type SteeringVector,
} from './steeringFlow';
import { destinationPoint } from './stormTracks';
import {
  sampleCompositeAt,
  sampleLiveFieldFineAt,
  type FineRadarSample,
} from './tileHarmonizer';
import type { PointWeather, PrecipType, TimelineFrame } from '../types/radar';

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
    t === 'snow'
      ? 'snow'
      : t === 'mix'
        ? 'wintry mix'
        : t === 'ice'
          ? 'freezing rain'
          : 'rain';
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
  sampleFn: (
    lat: number,
    lon: number,
    zoom: number,
    winterPrecip?: boolean,
  ) => FineRadarSample,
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
      distKm > 0.05
        ? destinationPoint(lat, lon, steering.fromDeg, distKm)
        : [lon, lat];

    const center = sampleFn(cLat, cLon, mapZoom, winterPrecip);
    let covered = center.covered;
    let bestDbz = center.dbz;
    let bestType = center.precipType;

    // For lead times > 0, check ±1.5..4 km cross-track so narrow squall bands aren't missed
    if (i > 0) {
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
  const activeFlags = new Array<boolean>(slots).fill(false);
  const levels = new Array<number>(slots).fill(0);
  const types = new Array<PrecipType>(slots).fill('rain');
  const fromRadar = new Array<boolean>(slots).fill(false);

  const minutely = Array.isArray(weather.minutely15) ? weather.minutely15 : [];
  const hourlyList = Array.isArray(weather.hourly) ? weather.hourly : [];
  const safeZoom = Number.isFinite(mapZoom) ? mapZoom : 6;
  const hasValidCoord =
    Number.isFinite(weather.lat) &&
    Number.isFinite(weather.lon) &&
    Math.abs(weather.lat) <= 85;
  const currentPrecipMm = Number.isFinite(weather.precipMm) ? weather.precipMm : 0;
  const currentWeatherCode = Number.isFinite(weather.weatherCode) ? weather.weatherCode : 0;
  const currentTempC = Number.isFinite(weather.temperatureC) ? weather.temperatureC : 10;

  let usedRadarFlow = false;
  let usedUpwindRay = false;

  const sampleFine = options?.sampleLiveFine ?? sampleLiveFieldFineAt;
  const steering =
    options?.steeringOverride !== undefined
      ? options.steeringOverride
      : hasValidCoord
        ? sampleSteeringVectorAt(weather.lat, weather.lon, {
            hourFloat: 0,
            fallbackPointWind:
              weather.steeringWindKmh != null && weather.steeringWindFromDeg != null
                ? {
                    speedKmh: weather.steeringWindKmh,
                    fromDeg: weather.steeringWindFromDeg,
                  }
                : null,
          })
        : null;

  const upwindRay = hasValidCoord
    ? traceUpwindRadarRay(
        weather.lat,
        weather.lon,
        safeZoom,
        winterPrecip,
        steering,
        sampleFine,
      )
    : null;

  // Map cached radar/nowcast/HRRR frames by nearest 15-minute slot
  const radarBySlot = new Map<number, { dbz: number; precipType: PrecipType; kind: string }>();
  if (hasValidCoord) {
    const liveFine0 = sampleFine(weather.lat, weather.lon, safeZoom, winterPrecip);
    if (liveFine0.covered && Number.isFinite(liveFine0.dbz) && liveFine0.dbz >= RAY_MIN_DBZ) {
      radarBySlot.set(0, { dbz: liveFine0.dbz, precipType: liveFine0.precipType, kind: 'live' });
    } else {
      const liveSample = sampleCompositeAt(weather.lat, weather.lon, safeZoom, '', winterPrecip);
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
      const sample = sampleCompositeAt(weather.lat, weather.lon, safeZoom, f.isoTime, winterPrecip);
      if (sample) {
        radarBySlot.set(slotIdx, { ...sample, kind: f.kind });
      }
    }
  }

  for (let i = 0; i < slots; i++) {
    const m = minutely[i];
    const mPrecip = m && Number.isFinite(m.precipMm) ? m.precipMm : 0;
    const mSnow = m && Number.isFinite(m.snowCm) ? m.snowCm : 0;
    const mRain = m && Number.isFinite(m.rainMm) ? m.rainMm : 0;
    const mCode =
      m && Number.isFinite(m.weatherCode) ? m.weatherCode : i === 0 ? currentWeatherCode : 0;

    const mLevel = precipMm15ToLevel01(mPrecip, mSnow);
    const mType = precipTypeFromWmo(mCode, mSnow, mRain);

    // Aggregate 5-min upwind ray sub-slots inside each 15-min bucket:
    // bucket 0 (Now) uses ONLY offset 0m so rain arriving in 5–10m never marks "Now" as wet;
    // buckets 1..4 (15m..60m) cover (5..15m), (20..30m), (35..45m), (50..60m).
    let rayMaxLevel = 0;
    let rayType: PrecipType = mType;
    let rayCoveredAll = false;
    if (upwindRay && i <= 4) {
      const s0 = i === 0 ? 0 : (i - 1) * 3 + 1;
      const sEnd = i === 0 ? 0 : Math.min(upwindRay.length - 1, s0 + 2);
      rayCoveredAll = true;
      for (let s = s0; s <= sEnd; s++) {
        const rs = upwindRay[s];
        if (!rs.covered) rayCoveredAll = false;
        if (rs.level01 > rayMaxLevel) {
          rayMaxLevel = rs.level01;
          rayType = rs.precipType;
        }
      }
      if (rayMaxLevel > 0 && i > 0) usedUpwindRay = true;
    }

    const rHit = radarBySlot.get(i);
    const rLevel = rHit ? dbzToLevel01(rHit.dbz) : 0;
    const bestRadarLevel = Math.max(rayMaxLevel, rLevel);
    const bestRadarType =
      rayMaxLevel >= rLevel && rayMaxLevel > 0 ? rayType : (rHit?.precipType ?? mType);

    if (bestRadarLevel > 0) {
      if (i > 0 && rLevel > 0) usedRadarFlow = true;
      levels[i] = Math.max(bestRadarLevel, mLevel);
      types[i] = winterPrecip ? bestRadarType : mType;
      activeFlags[i] = true;
      fromRadar[i] = true;
    } else if (mLevel > 0) {
      // If high-res upwind radar covers this near-term slot completely and sees clear sky,
      // dampen ghost NWP drizzle slightly in bars while still honoring strong NWP signals
      if (rayCoveredAll && i === 0 && currentPrecipMm < 0.05 && mLevel < 0.25) {
        levels[i] = 0;
      } else {
        levels[i] = mLevel;
        types[i] = mType;
        activeFlags[i] = true;
      }
    } else if (i === 0 && currentPrecipMm > 0.05) {
      levels[0] = precipMm15ToLevel01(currentPrecipMm * 0.25, 0);
      types[0] = precipTypeFromWmo(currentWeatherCode, 0, currentPrecipMm);
      activeFlags[0] = true;
    }
  }

  // Fallback to hourly precip if minutely_15 was unavailable for an extreme remote coordinate
  if (minutely.length === 0 && hourlyList.length > 0) {
    for (let h = 0; h < Math.min(6, hourlyList.length); h++) {
      const hr = hourlyList[h];
      const hrPrecip = hr && Number.isFinite(hr.precipMm) ? hr.precipMm : 0;
      const hrProb = hr && Number.isFinite(hr.precipProb) ? hr.precipProb : 0;
      if (hrPrecip > 0.1 || hrProb >= 65) {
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
  }

  // Build crisp 8-bar 2-hour sparkbar (Now .. +1h45m)
  const bars: PrecipEtaBar[] = [];
  for (let i = 0; i < 8; i++) {
    const mins = i * 15;
    bars.push({
      offsetMin: mins,
      label: mins === 0 ? 'Now' : mins === 30 ? '30m' : mins === 60 ? '1h' : mins === 90 ? '90m' : '',
      level01: levels[i],
      precipType: types[i],
      fromRadar: fromRadar[i],
    });
  }

  // Check if fine 5-minute upwind ray gives sharper onset / ending timing inside 0..60 min
  let fineEndMin: number | null = null;
  let fineStartMin: number | null = null;
  let fineStartDurMin: number | null = null;
  let fineStartType: PrecipType | null = null;
  let fineStartHeavy = false;

  if (upwindRay) {
    const rayNowWet = upwindRay[0].dbz >= RAY_MIN_DBZ;
    if (activeFlags[0] && rayNowWet) {
      // Require 2 consecutive verified-dry 5-min upwind slots (10-min clear break)
      for (let i = 1; i < upwindRay.length - 1; i++) {
        if (
          upwindRay[i].covered &&
          upwindRay[i + 1].covered &&
          upwindRay[i].dbz === 0 &&
          upwindRay[i + 1].dbz === 0
        ) {
          fineEndMin = upwindRay[i].offsetMin;
          usedUpwindRay = true;
          break;
        }
      }
    } else if (!activeFlags[0]) {
      // Scan 5..60 min for incoming upwind echo (solid >= 20 dBZ or 2 adjacent >= 14 dBZ slots)
      for (let i = 1; i < upwindRay.length; i++) {
        const cur = upwindRay[i];
        const next = upwindRay[i + 1];
        const confirmed =
          cur.dbz >= RAY_SOLID_DBZ ||
          (cur.dbz >= RAY_MIN_DBZ && Boolean(next && next.dbz >= RAY_MIN_DBZ));
        if (confirmed) {
          fineStartMin = cur.offsetMin;
          const bucketIdx = Math.min(4, Math.ceil(i / 3));
          const fallbackType: PrecipType =
            types[bucketIdx] !== 'rain'
              ? types[bucketIdx]
              : currentTempC <= 0.5
                ? 'snow'
                : 'rain';
          fineStartType = winterPrecip ? cur.precipType : fallbackType;
          let peakDbz = cur.dbz;
          let count = 0;
          for (let j = i; j < upwindRay.length && upwindRay[j].dbz >= RAY_MIN_DBZ; j++) {
            count++;
            if (upwindRay[j].dbz > peakDbz) peakDbz = upwindRay[j].dbz;
          }
          fineStartHeavy = peakDbz >= 40;
          fineStartDurMin = Math.max(10, count * RAY_STEP_MIN);
          usedUpwindRay = true;
          break;
        }
      }
    }
  }

  const sourceLabel = usedUpwindRay
    ? `Upwind · ${steering?.sourceLabel ?? 'Radar'}`
    : usedRadarFlow
      ? 'Radar Flow + 15m HRRR'
      : fromRadar[0]
        ? 'Live Radar + 15m'
        : '15m Forecast';

  // Case 1: Active precipitation right now
  if (activeFlags[0]) {
    const nowType = types[0];
    const isHeavy = levels[0] >= 0.62;
    const prefix = isHeavy ? `Heavy ${precipTypeWord(nowType, false)}` : precipTypeWord(nowType, true);

    if (fineEndMin !== null) {
      // Check if another wave arrives later within 6h
      let resumeMin: number | null = null;
      const resumeSlotStart = Math.ceil((fineEndMin + 20) / 15);
      for (let j = Math.max(1, resumeSlotStart); j < slots; j++) {
        if (activeFlags[j]) {
          resumeMin = j * 15;
          break;
        }
      }
      const subline =
        resumeMin !== null
          ? `Dry break near ${formatClockFromOffset(fineEndMin)} · another wave ~${formatClockFromOffset(resumeMin)}`
          : `Expected to taper off around ${formatClockFromOffset(fineEndMin)}`;
      return {
        status: 'active',
        headline: `${prefix} ending in ~${formatDurationShort(fineEndMin)}`,
        subline,
        precipType: nowType,
        sourceLabel,
        bars,
      };
    }

    // Require 2 consecutive dry 15-min slots (30 min break) to declare precipitation ending
    let endIdx = -1;
    for (let i = 1; i < slots; i++) {
      const nextDry = i + 1 >= slots || !activeFlags[i + 1];
      if (!activeFlags[i] && nextDry) {
        endIdx = i;
        break;
      }
    }

    if (endIdx !== -1) {
      const endMins = endIdx * 15;
      let resumeIdx = -1;
      for (let j = endIdx + 2; j < slots; j++) {
        if (activeFlags[j]) {
          resumeIdx = j;
          break;
        }
      }
      const subline =
        resumeIdx !== -1
          ? `Dry break near ${formatClockFromOffset(endMins)} · another wave ~${formatClockFromOffset(resumeIdx * 15)}`
          : `Expected to taper off around ${formatClockFromOffset(endMins)}`;
      return {
        status: 'active',
        headline: `${prefix} ending in ~${formatDurationShort(endMins)}`,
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

  // Case 2: Dry right now — prefer fine 5-min upwind radar arrival if detected inside 60 min
  if (fineStartMin !== null) {
    const inType = fineStartType ?? 'rain';
    const word = fineStartHeavy
      ? `Heavy ${precipTypeWord(inType, false)}`
      : precipTypeWord(inType, true);
    const durMins = fineStartDurMin ?? 15;
    const stillActiveAt60 = upwindRay != null && upwindRay[upwindRay.length - 1].dbz >= RAY_MIN_DBZ;
    let totalDurMins = durMins;
    if (stillActiveAt60) {
      // Extend duration through 15-min forecast slots past +60 min
      let extraSlots = 0;
      for (let j = 4; j < slots && activeFlags[j]; j++) extraSlots++;
      totalDurMins = Math.max(durMins, 60 - fineStartMin + extraSlots * 15);
    }
    const subline =
      totalDurMins >= 240
        ? `Arriving around ${formatClockFromOffset(fineStartMin)} · lasting several hours`
        : `Arriving near ${formatClockFromOffset(fineStartMin)} · lasts ~${formatDurationShort(totalDurMins)}`;
    return {
      status: 'incoming',
      headline: `${word} starting in ~${formatDurationShort(fineStartMin)}`,
      subline,
      precipType: inType,
      sourceLabel,
      bars,
    };
  }

  // Fallback to 15-minute model scan for +15m..+6h incoming precipitation
  let startIdx = -1;
  for (let i = 1; i < slots; i++) {
    if (activeFlags[i]) {
      startIdx = i;
      break;
    }
  }

  if (startIdx !== -1) {
    const startMins = startIdx * 15;
    const inType = types[startIdx];
    let durSlots = 0;
    for (let j = startIdx; j < slots && activeFlags[j]; j++) durSlots++;
    const durMins = Math.max(15, durSlots * 15);
    const subline =
      startIdx + durSlots >= slots
        ? `Arriving around ${formatClockFromOffset(startMins)} · lasting into evening`
        : `Arriving near ${formatClockFromOffset(startMins)} · lasts ~${formatDurationShort(durMins)}`;
    return {
      status: 'incoming',
      headline: `${precipTypeWord(inType, true)} starting in ~${formatDurationShort(startMins)}`,
      subline,
      precipType: inType,
      sourceLabel,
      bars,
    };
  }

  // Case 3: Dry for the next 6 hours
  return {
    status: 'dry',
    headline: 'Dry for the next 6 hours',
    subline: 'No measurable precipitation on radar or 15-min forecast',
    precipType: 'rain',
    sourceLabel,
    bars,
  };
}
