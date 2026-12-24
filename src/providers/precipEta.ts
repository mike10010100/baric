import { sampleCompositeAt } from './tileHarmonizer';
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
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function formatClockFromOffset(offsetMin: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(Date.now() + offsetMin * 60_000));
}

function dbzToLevel01(dbz: number): number {
  if (dbz < 12) return 0;
  return Math.max(0.14, Math.min(1, (dbz - 8) / 48));
}

function precipMm15ToLevel01(mm15: number, snowCm15: number): number {
  const effective = Math.max(mm15, snowCm15 * 0.8);
  if (effective < 0.06) return 0;
  return Math.max(0.14, Math.min(1, Math.sqrt(effective / 2.2)));
}

/**
 * Synthesizes a 6-hour, 15-minute resolution precipitation arrival/ending countdown by fusing:
 * 1. Live radar & cached Optical-Flow Nowcast (+15m/+30m/+45m) + HRRR radar tiles at the pin
 * 2. Open-Meteo's 15-minute HRRR/NWP precipitation timeline (fetched on the same weather call!)
 */
export function computePrecipEta(
  weather: PointWeather,
  frames: TimelineFrame[],
  mapZoom: number,
  winterPrecip: boolean,
): PrecipEtaSummary {
  const slots = 24; // 0m .. +345m in 15-min steps (6 hours)
  const activeFlags = new Array<boolean>(slots).fill(false);
  const levels = new Array<number>(slots).fill(0);
  const types = new Array<PrecipType>(slots).fill('rain');
  const fromRadar = new Array<boolean>(slots).fill(false);

  const minutely = weather.minutely15 ?? [];
  let usedRadarFlow = false;

  // Map cached radar/nowcast/HRRR frames by nearest 15-minute slot
  const radarBySlot = new Map<number, { dbz: number; precipType: PrecipType; kind: string }>();
  const liveSample = sampleCompositeAt(weather.lat, weather.lon, mapZoom, '', winterPrecip);
  if (liveSample) {
    radarBySlot.set(0, { ...liveSample, kind: 'live' });
  }
  for (const f of frames) {
    if (f.kind === 'observed' || !f.forecastMinutes) continue;
    const slotIdx = Math.round(f.forecastMinutes / 15);
    if (slotIdx < 1 || slotIdx >= slots) continue;
    const sample = sampleCompositeAt(weather.lat, weather.lon, mapZoom, f.isoTime, winterPrecip);
    if (sample) {
      radarBySlot.set(slotIdx, { ...sample, kind: f.kind });
    }
  }

  for (let i = 0; i < slots; i++) {
    const m = minutely[i];
    const mPrecip = m?.precipMm ?? 0;
    const mSnow = m?.snowCm ?? 0;
    const mRain = m?.rainMm ?? 0;
    const mCode = m?.weatherCode ?? (i === 0 ? weather.weatherCode : 0);

    const mLevel = precipMm15ToLevel01(mPrecip, mSnow);
    const mType = precipTypeFromWmo(mCode, mSnow, mRain);

    const rHit = radarBySlot.get(i);
    const rLevel = rHit ? dbzToLevel01(rHit.dbz) : 0;

    if (rLevel > 0) {
      if (i > 0) usedRadarFlow = true;
      levels[i] = Math.max(rLevel, mLevel);
      types[i] = winterPrecip ? rHit!.precipType : mType;
      activeFlags[i] = true;
      fromRadar[i] = true;
    } else if (mLevel > 0) {
      levels[i] = mLevel;
      types[i] = mType;
      activeFlags[i] = true;
    } else if (i === 0 && weather.precipMm > 0.05) {
      levels[0] = precipMm15ToLevel01(weather.precipMm * 0.25, 0);
      types[0] = precipTypeFromWmo(weather.weatherCode, 0, weather.precipMm);
      activeFlags[0] = true;
    }
  }

  // Fallback to hourly precip if minutely_15 was unavailable for an extreme remote coordinate
  if (minutely.length === 0 && weather.hourly.length > 0) {
    for (let h = 0; h < Math.min(6, weather.hourly.length); h++) {
      const hr = weather.hourly[h];
      if (hr.precipMm > 0.1 || hr.precipProb >= 65) {
        const lvl = hr.precipMm > 0.1 ? precipMm15ToLevel01(hr.precipMm * 0.25, 0) : 0.22;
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

  const sourceLabel = usedRadarFlow
    ? 'Radar Flow + 15m HRRR'
    : fromRadar[0]
      ? 'Live Radar + 15m'
      : '15m Forecast';

  // Case 1: Active precipitation right now
  if (activeFlags[0]) {
    const nowType = types[0];
    const isHeavy = levels[0] >= 0.62;
    const prefix = isHeavy ? `Heavy ${precipTypeWord(nowType, false)}` : precipTypeWord(nowType, true);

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
      // Check if another wave arrives later within 6h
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

  // Case 2: Dry right now — scan forward for incoming precipitation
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
