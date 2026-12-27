import { computeBunkersRightMover, vectorFromSpeedAndFromDeg } from './steeringFlow';
import { formatTempWithUnit, resolveUnitPreferences } from '../utils/units';
import type {
  AirColumnLevel,
  AirColumnLevelLabel,
  HourlyAirColumn,
  HourlyForecastPoint,
  UnitPreferences,
  UnitsSystem,
} from '../types/radar';

const MS_TO_KMH = 3.6;
const MS_TO_KT = 1.94384449;
const RD_OVER_G = 29.271; // R_d / g in m / K for dry-air hypsometric equation

export interface DryWindowSummary {
  status: 'dry-24h' | 'window' | 'clearing' | 'wet-all-day';
  headline: string;
  detail: string;
  windowStartIdx?: number;
  windowEndIdx?: number;
}

export type ColumnPrecipPhase =
  'freezing-rain' | 'sleet' | 'snow' | 'rain' | 'warm-nose-dry' | 'dry';

export interface SoundingMetrics {
  surfaceTempC: number;
  surfaceWetBulbC: number;
  maxAloftTempC: number;
  maxAloftPressureHpa: number | null;
  maxAloftAltAglM: number | null;
  hasWarmNose: boolean;
  precipPhase: ColumnPrecipPhase;
  slrRatio: number | null;
  lapseRate700500CPerKm: number | null;
  bulkShear06Kt: number | null;
  srh01M2S2: number | null;
  srh03M2S2: number | null;
  bunkersMotion: {
    uKt: number;
    vKt: number;
    fromDeg: number;
    speedKt: number;
  } | null;
  freezingLevelM: number | null;
  capeJkg: number;
}

export type AirColumnHazardKind =
  'freezing-rain' | 'sleet' | 'severe-shear' | 'all-snow' | 'warm-nose-aloft';

export interface AirColumnHazard {
  kind: AirColumnHazardKind;
  severity: 'danger' | 'warning' | 'info';
  badge: string;
  headline: string;
  detail: string;
  peakHourIdx: number;
}

export interface AirColumnAnalysis24h {
  hourlyMetrics: SoundingMetrics[];
  hazard: AirColumnHazard | null;
  suggestedHourIdx: number;
}

/** Magnus-Tetens dewpoint (°C) from air temperature (°C) and relative humidity (%). */
export function dewpointFromTempRh(tempC: number, rhPct: number): number {
  if (!Number.isFinite(tempC)) return 0;
  const rh = Number.isFinite(rhPct) ? Math.max(1, Math.min(100, rhPct)) : 50;
  const gamma = Math.log(rh / 100) + (17.625 * tempC) / (243.04 + tempC);
  const td = (243.04 * gamma) / (17.625 - gamma);
  return Math.min(tempC, Number.isFinite(td) ? td : tempC - 5);
}

/** Stull (2011) empirical wet-bulb temperature (°C) from T (°C) and RH (%). */
export function wetBulbFromTempRh(tempC: number, rhPct: number): number {
  if (!Number.isFinite(tempC)) return 0;
  const rh = Number.isFinite(rhPct) ? Math.max(1, Math.min(100, rhPct)) : 50;
  const tw =
    tempC * Math.atan(0.151977 * Math.sqrt(rh + 8.313659)) +
    Math.atan(tempC + rh) -
    Math.atan(rh - 1.676331) +
    0.00391838 * Math.pow(rh, 1.5) * Math.atan(0.023101 * rh) -
    4.686035;
  const td = dewpointFromTempRh(tempC, rh);
  if (!Number.isFinite(tw)) return Math.min(tempC, td);
  return Math.max(td, Math.min(tempC, tw));
}

/** Estimate station surface pressure (hPa) from MSL pressure and terrain elevation (m). */
export function estimateStationPressureHpa(mslPressureHpa: number, elevationM: number): number {
  const msl = Number.isFinite(mslPressureHpa) && mslPressureHpa > 800 ? mslPressureHpa : 1013.25;
  const z = Number.isFinite(elevationM) ? Math.max(0, Math.min(6000, elevationM)) : 0;
  return msl * Math.pow(1 - (0.0065 * z) / 288.15, 5.25588);
}

/** Hypsometric thickness in meters between lower pressure p1 and upper pressure p2 (p1 > p2). */
function hypsometricThicknessM(p1Hpa: number, p2Hpa: number, t1C: number, t2C: number): number {
  if (p1Hpa <= p2Hpa || p2Hpa <= 0) return 0;
  const meanTempK = 0.5 * (t1C + t2C) + 273.15;
  return RD_OVER_G * Math.max(180, meanTempK) * Math.log(p1Hpa / p2Hpa);
}

export interface RawHourlySoundingArrays {
  times: string[];
  temp2m: unknown[];
  rh2m: unknown[];
  windSpd10m: unknown[];
  windDir10m: unknown[];
  pressureMsl: unknown[];
  temp925: unknown[];
  rh925: unknown[];
  windSpd925: unknown[];
  windDir925: unknown[];
  temp850: unknown[];
  rh850: unknown[];
  windSpd850: unknown[];
  windDir850: unknown[];
  temp700: unknown[];
  rh700: unknown[];
  windSpd700: unknown[];
  windDir700: unknown[];
  temp500: unknown[];
  rh500: unknown[];
  windSpd500: unknown[];
  windDir500: unknown[];
  freezingLevelM: unknown[];
  cape: unknown[];
}

function numOrNull(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

/**
 * Builds up to 24 hourly vertical air-column profiles (SFC -> 925 -> 850 -> 700 -> 500 hPa)
 * from piggybacked Open-Meteo hourly arrays, automatically skipping subterranean pressure
 * levels for high-elevation terrain (e.g. Denver, Alpine cities).
 */
export function buildHourlyAirColumns(
  raw: RawHourlySoundingArrays,
  elevationM: number,
  fallbackTempC: number,
  fallbackRhPct: number,
  fallbackWindSpdKmh: number,
  fallbackWindDirDeg: number,
  fallbackMslHpa: number,
): HourlyAirColumn[] {
  const count = Math.min(24, raw.times.length);
  const columns: HourlyAirColumn[] = [];

  const aloftDefs: Array<{
    pressureHpa: number;
    label: AirColumnLevelLabel;
    temps: unknown[];
    rhs: unknown[];
    spds: unknown[];
    dirs: unknown[];
  }> = [
    {
      pressureHpa: 925,
      label: '925',
      temps: raw.temp925,
      rhs: raw.rh925,
      spds: raw.windSpd925,
      dirs: raw.windDir925,
    },
    {
      pressureHpa: 850,
      label: '850',
      temps: raw.temp850,
      rhs: raw.rh850,
      spds: raw.windSpd850,
      dirs: raw.windDir850,
    },
    {
      pressureHpa: 700,
      label: '700',
      temps: raw.temp700,
      rhs: raw.rh700,
      spds: raw.windSpd700,
      dirs: raw.windDir700,
    },
    {
      pressureHpa: 500,
      label: '500',
      temps: raw.temp500,
      rhs: raw.rh500,
      spds: raw.windSpd500,
      dirs: raw.windDir500,
    },
  ];

  for (let i = 0; i < count; i++) {
    const tSfc = numOrNull(raw.temp2m[i]) ?? fallbackTempC;
    const rhSfc = Math.max(1, Math.min(100, numOrNull(raw.rh2m[i]) ?? fallbackRhPct));
    const spdSfc = Math.max(0, numOrNull(raw.windSpd10m[i]) ?? fallbackWindSpdKmh);
    const dirSfc = numOrNull(raw.windDir10m[i]) ?? fallbackWindDirDeg;
    const mslHpa = numOrNull(raw.pressureMsl[i]) ?? fallbackMslHpa;
    const pSfc = estimateStationPressureHpa(mslHpa, elevationM);

    const levels: AirColumnLevel[] = [
      {
        pressureHpa: Math.round(pSfc),
        label: 'SFC',
        altAglM: 10,
        tempC: tSfc,
        dewpointC: dewpointFromTempRh(tSfc, rhSfc),
        rhPct: rhSfc,
        windSpeedKmh: spdSfc,
        windDirDeg: dirSfc,
      },
    ];

    let prevP = pSfc;
    let prevT = tSfc;
    let prevAltM = 10;

    for (const def of aloftDefs) {
      // Skip pressure surfaces underground or practically on the ground (< 18 hPa above station)
      if (def.pressureHpa >= pSfc - 18) continue;
      const tVal = numOrNull(def.temps[i]);
      if (tVal == null) continue;
      const rhVal = Math.max(1, Math.min(100, numOrNull(def.rhs[i]) ?? 50));
      const spdVal = Math.max(0, numOrNull(def.spds[i]) ?? 0);
      const dirVal = numOrNull(def.dirs[i]) ?? 0;

      const dz = hypsometricThicknessM(prevP, def.pressureHpa, prevT, tVal);
      const altAglM = Math.round(prevAltM + dz);

      levels.push({
        pressureHpa: def.pressureHpa,
        label: def.label,
        altAglM,
        tempC: tVal,
        dewpointC: dewpointFromTempRh(tVal, rhVal),
        rhPct: rhVal,
        windSpeedKmh: spdVal,
        windDirDeg: dirVal,
      });

      prevP = def.pressureHpa;
      prevT = tVal;
      prevAltM = altAglM;
    }

    // Only keep hours where we actually got pressure-level aloft profiles
    if (levels.length < 3) continue;

    columns.push({
      time: raw.times[i],
      freezingLevelM: numOrNull(raw.freezingLevelM[i]),
      capeJkg: Math.max(0, numOrNull(raw.cape[i]) ?? 0),
      wetBulbC: wetBulbFromTempRh(tSfc, rhSfc),
      levels,
    });
  }

  return columns;
}

function fmtClockHour(isoTime: string, idx: number, allowNow = true): string {
  if (allowNow && idx === 0) return 'Now';
  const dt = new Date(isoTime);
  const hr = dt.getHours();
  if (!Number.isFinite(hr)) return `+${idx}h`;
  if (hr === 0) return '12 AM';
  if (hr < 12) return `${hr} AM`;
  if (hr === 12) return '12 PM';
  return `${hr - 12} PM`;
}

function fmtTempShort(c: number, units: UnitPreferences | UnitsSystem): string {
  return formatTempWithUnit(c, units);
}

function fmtAltShort(altM: number, units: UnitPreferences | UnitsSystem): string {
  const prefs = resolveUnitPreferences(units);
  if (prefs.distance === 'mi') {
    const ft = Math.round((altM * 3.28084) / 100) * 100;
    return `${ft.toLocaleString()} ft`;
  }
  if (altM >= 1000) return `${(altM / 1000).toFixed(1)} km`;
  return `${Math.round(altM / 50) * 50} m`;
}

function isDryHour(h: HourlyForecastPoint): boolean {
  const prob = Number.isFinite(h.precipProb) ? h.precipProb : 0;
  const mm = Number.isFinite(h.precipMm) ? h.precipMm : 0;
  return prob < 25 && mm < 0.2;
}

/**
 * Plain-English everyday decision helper: finds the best practical dry stretch
 * over the next 24 hours (favoring daytime 6 AM – 10 PM hours when precip is expected).
 */
export function computeBestDryWindow(
  hourly: HourlyForecastPoint[],
  units: UnitPreferences | UnitsSystem,
): DryWindowSummary | null {
  const slice = hourly.slice(0, 24);
  if (slice.length < 4) return null;

  const dryFlags = slice.map(isDryHour);
  const dryCount = dryFlags.filter(Boolean).length;

  // All 24h dry -> report warmest practical hour
  if (dryCount === slice.length) {
    let warmIdx = 0;
    for (let i = 1; i < slice.length; i++) {
      if (slice[i].tempC > slice[warmIdx].tempC) warmIdx = i;
    }
    return {
      status: 'dry-24h',
      headline: 'Dry for the next 24 hours',
      detail: `Warmest around ${fmtClockHour(slice[warmIdx].time, warmIdx, false)} (${fmtTempShort(slice[warmIdx].tempC, units)})`,
      windowStartIdx: 0,
      windowEndIdx: slice.length - 1,
    };
  }

  // Collect contiguous dry runs
  const runs: Array<{ start: number; end: number; len: number; score: number }> = [];
  let i = 0;
  while (i < dryFlags.length) {
    if (!dryFlags[i]) {
      i++;
      continue;
    }
    const start = i;
    while (i < dryFlags.length && dryFlags[i]) i++;
    const end = i - 1;
    const len = end - start + 1;
    // Score favors longer windows and practical waking hours (6 AM – 10 PM)
    let dayHours = 0;
    for (let k = start; k <= end; k++) {
      const hr = new Date(slice[k].time).getHours();
      if (Number.isFinite(hr) && hr >= 6 && hr <= 21) dayHours++;
    }
    const soonBonus = start <= 6 ? 1.0 : 0;
    const score = len + dayHours * 0.65 + soonBonus;
    runs.push({ start, end, len, score });
  }

  // No >=2h dry stretch -> find lightest lull
  const viableRuns = runs.filter((r) => r.len >= 2);
  if (viableRuns.length === 0) {
    let bestLullIdx = 0;
    let lowestScore = Infinity;
    for (let k = 0; k < slice.length; k++) {
      const s = (slice[k].precipProb || 0) + (slice[k].precipMm || 0) * 20;
      if (s < lowestScore) {
        lowestScore = s;
        bestLullIdx = k;
      }
    }
    const prob = Math.round(Math.max(0, Math.min(100, slice[bestLullIdx].precipProb || 0)));
    return {
      status: 'wet-all-day',
      headline: 'Wet off & on next 24h',
      detail: `Lightest lull around ${fmtClockHour(slice[bestLullIdx].time, bestLullIdx)} (${prob}% chance)`,
    };
  }

  viableRuns.sort((a, b) => b.score - a.score);
  const best = viableRuns[0];
  const endBoundIdx = Math.min(slice.length - 1, best.end + 1);
  const startLabel = fmtClockHour(slice[best.start].time, best.start, true);
  const endLabel =
    best.end === slice.length - 1
      ? fmtClockHour(slice[best.end].time, best.end, false)
      : fmtClockHour(slice[endBoundIdx].time, endBoundIdx, false);

  const wetNow = !dryFlags[0];
  if (wetNow) {
    const firstDry = runs.find((r) => r.len >= 2);
    if (firstDry && firstDry.start === best.start) {
      const clearLabel = fmtClockHour(slice[best.start].time, best.start, false);
      return {
        status: 'clearing',
        headline:
          best.end === slice.length - 1
            ? `Clears by ${clearLabel} · Dry after`
            : `Clears by ${clearLabel} · Dry until ${endLabel}`,
        detail: `${best.len}h dry window ahead`,
        windowStartIdx: best.start,
        windowEndIdx: best.end,
      };
    }
  }

  if (best.start === 0) {
    return {
      status: 'window',
      headline: `Best dry window: Now – ${endLabel}`,
      detail: `${best.len}h dry before precip arrives`,
      windowStartIdx: best.start,
      windowEndIdx: best.end,
    };
  }

  return {
    status: 'window',
    headline:
      best.end === slice.length - 1
        ? `Best dry window: After ${startLabel}`
        : `Best dry window: ${startLabel} – ${endLabel}`,
    detail: `${best.len}h dry stretch in the next 24h`,
    windowStartIdx: best.start,
    windowEndIdx: best.end,
  };
}

/** Linearly interpolate wind vector `(u, v)` in m/s at target altitude `zM` AGL. */
function interpolateWindAtAlt(
  profile: Array<{ altM: number; u: number; v: number }>,
  zM: number,
): { u: number; v: number } | null {
  if (profile.length === 0) return null;
  if (zM <= profile[0].altM) return { u: profile[0].u, v: profile[0].v };
  const last = profile[profile.length - 1];
  if (zM >= last.altM) return { u: last.u, v: last.v };
  for (let i = 0; i < profile.length - 1; i++) {
    const a = profile[i];
    const b = profile[i + 1];
    if (zM >= a.altM && zM <= b.altM) {
      const span = b.altM - a.altM;
      const t = span > 0 ? (zM - a.altM) / span : 0;
      return {
        u: a.u + (b.u - a.u) * t,
        v: a.v + (b.v - a.v) * t,
      };
    }
  }
  return null;
}

/**
 * Integrates cyclonic Storm-Relative Helicity (m²/s²) from surface up to `topAltM` AGL
 * relative to storm motion `(cx, cy)` in m/s. Uses Southern Hemisphere sign mirror when `lat < 0`.
 */
function computeSrhLayer(
  profile: Array<{ altM: number; u: number; v: number }>,
  topAltM: number,
  cx: number,
  cy: number,
  lat: number,
): number | null {
  if (profile.length < 2) return null;
  const lastAlt = profile[profile.length - 1].altM;
  if (lastAlt < topAltM * 0.75) return null;

  const pts: Array<{ altM: number; u: number; v: number }> = [];
  for (const p of profile) {
    if (p.altM < topAltM) pts.push(p);
  }
  const topWind = interpolateWindAtAlt(profile, topAltM);
  if (!topWind) return null;
  pts.push({ altM: topAltM, u: topWind.u, v: topWind.v });
  if (pts.length < 2) return null;

  let srh = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const u0 = pts[i].u - cx;
    const v0 = pts[i].v - cy;
    const u1 = pts[i + 1].u - cx;
    const v1 = pts[i + 1].v - cy;
    srh += u1 * v0 - u0 * v1;
  }
  // Mirror sign in Southern Hemisphere so positive SRH always represents cyclonic helicity
  const hemi = lat >= 0 ? 1 : -1;
  return Math.round(srh * hemi);
}

/** Estimate snow-to-liquid ratio (SLR) from 850/700 hPa cloud-layer thermal profile. */
function estimateSnowRatio(levels: AirColumnLevel[]): number {
  const sfc = levels[0];
  const l850 = levels.find((l) => l.label === '850');
  const l700 = levels.find((l) => l.label === '700');
  const refT =
    l850 && l700
      ? 0.45 * l850.tempC + 0.35 * l700.tempC + 0.2 * sfc.tempC
      : l700
        ? 0.65 * l700.tempC + 0.35 * sfc.tempC
        : sfc.tempC;
  if (refT >= -2) return 8;
  if (refT >= -5) return 10;
  if (refT >= -9) return 12;
  if (refT >= -14) return 15;
  return 18;
}

/** Computes thermodynamic & severe-weather kinematics for a single hourly vertical column. */
export function computeSoundingMetrics(
  col: HourlyAirColumn,
  hourForecast: HourlyForecastPoint | undefined,
  lat: number,
): SoundingMetrics {
  const sfc = col.levels[0];
  const aloft = col.levels.slice(1);
  const l925 = col.levels.find((l) => l.label === '925');
  const l850 = col.levels.find((l) => l.label === '850');
  const l700 = col.levels.find((l) => l.label === '700');
  const l500 = col.levels.find((l) => l.label === '500');

  let maxAloftTempC = -99;
  let maxAloftPressureHpa: number | null = null;
  let maxAloftAltAglM: number | null = null;
  for (const lv of aloft) {
    if (lv.tempC > maxAloftTempC) {
      maxAloftTempC = lv.tempC;
      maxAloftPressureHpa = lv.pressureHpa;
      maxAloftAltAglM = lv.altAglM;
    }
  }
  if (!Number.isFinite(maxAloftTempC) || maxAloftTempC === -99) {
    maxAloftTempC = sfc.tempC;
  }

  // Warm nose = above-freezing layer aloft (typically 925 or 850 hPa) above freezing/near-freezing ground
  const lowerAloftMaxC = Math.max(
    l925 ? l925.tempC : -99,
    l850 ? l850.tempC : -99,
    !l925 && !l850 && l700 ? l700.tempC : -99,
  );
  const surfaceCold = sfc.tempC <= 0.5 || (col.wetBulbC <= 0 && sfc.tempC <= 1.2);
  const hasWarmNose = surfaceCold && lowerAloftMaxC >= 0.4;

  const hasPrecip =
    hourForecast != null &&
    (hourForecast.precipProb >= 25 ||
      hourForecast.precipMm >= 0.2 ||
      (hourForecast.snowfallCm ?? 0) >= 0.15);

  let precipPhase: ColumnPrecipPhase = 'dry';
  let slrRatio: number | null = null;

  if (hasPrecip) {
    // Deep cold refreezing layer beneath a shallow warm nose -> Sleet / Ice Pellets
    const deepRefreeze =
      sfc.tempC <= -1.5 &&
      l925 != null &&
      l925.tempC <= -1.0 &&
      l850 != null &&
      l850.tempC >= 0.3 &&
      l850.tempC <= 2.5;
    if (deepRefreeze) {
      precipPhase = 'sleet';
    } else if (surfaceCold && lowerAloftMaxC >= 0.8) {
      precipPhase = 'freezing-rain';
    } else if (sfc.tempC <= 1.0 && col.wetBulbC <= 0.5 && aloft.every((lv) => lv.tempC <= 0.3)) {
      precipPhase = 'snow';
      slrRatio = estimateSnowRatio(col.levels);
    } else {
      precipPhase = 'rain';
    }
  } else if (sfc.tempC <= -0.5 && lowerAloftMaxC >= 2.0) {
    precipPhase = 'warm-nose-dry';
  }

  // 700–500 hPa Mid-Level Lapse Rate (°C/km) using hypsometric thickness
  let lapseRate700500CPerKm: number | null = null;
  if (l700 && l500) {
    const dzKm = hypsometricThicknessM(700, 500, l700.tempC, l500.tempC) / 1000;
    if (dzKm > 1.5) {
      lapseRate700500CPerKm = Number(((l700.tempC - l500.tempC) / dzKm).toFixed(1));
    }
  }

  // Wind kinematics (m/s vectors at each vertical level)
  const windProfile = col.levels.map((lv) => {
    const vec = vectorFromSpeedAndFromDeg(lv.windSpeedKmh / MS_TO_KMH, lv.windDirDeg);
    return { altM: lv.altAglM, u: vec.uMs, v: vec.vMs };
  });

  let bulkShear06Kt: number | null = null;
  let srh01M2S2: number | null = null;
  let srh03M2S2: number | null = null;
  let bunkersMotion: SoundingMetrics['bunkersMotion'] = null;

  if (windProfile.length >= 2 && l500) {
    const sfcVec = windProfile[0];
    const topVec = windProfile[windProfile.length - 1];
    const bunkers = computeBunkersRightMover(sfcVec, topVec, lat);
    bulkShear06Kt = bunkers.shearKt;
    bunkersMotion = {
      uKt: bunkers.uMs * MS_TO_KT,
      vKt: bunkers.vMs * MS_TO_KT,
      fromDeg: bunkers.fromDeg,
      speedKt: bunkers.speedKt,
    };
    srh01M2S2 = computeSrhLayer(windProfile, 1000, bunkers.uMs, bunkers.vMs, lat);
    srh03M2S2 = computeSrhLayer(windProfile, 3000, bunkers.uMs, bunkers.vMs, lat);
  }

  return {
    surfaceTempC: sfc.tempC,
    surfaceWetBulbC: col.wetBulbC,
    maxAloftTempC,
    maxAloftPressureHpa,
    maxAloftAltAglM,
    hasWarmNose,
    precipPhase,
    slrRatio,
    lapseRate700500CPerKm,
    bulkShear06Kt,
    srh01M2S2,
    srh03M2S2,
    bunkersMotion,
    freezingLevelM: col.freezingLevelM,
    capeJkg: col.capeJkg,
  };
}

function collectPhaseIndices(
  hourlyMetrics: SoundingMetrics[],
  phase: SoundingMetrics['precipPhase'],
): number[] {
  const out: number[] = [];
  for (let i = 0; i < hourlyMetrics.length; i++) {
    if (hourlyMetrics[i].precipPhase === phase) out.push(i);
  }
  return out;
}

function detectFreezingRainHazard(
  airColumn: HourlyAirColumn[],
  hourlyMetrics: SoundingMetrics[],
  units: UnitPreferences | UnitsSystem,
): AirColumnAnalysis24h | null {
  const fzraIndices = collectPhaseIndices(hourlyMetrics, 'freezing-rain');
  if (fzraIndices.length === 0) return null;
  let peakIdx = fzraIndices[0];
  for (const idx of fzraIndices) {
    if (hourlyMetrics[idx].maxAloftTempC > hourlyMetrics[peakIdx].maxAloftTempC) {
      peakIdx = idx;
    }
  }
  const pm = hourlyMetrics[peakIdx];
  const startLbl = fmtClockHour(airColumn[fzraIndices[0]].time, fzraIndices[0]);
  const endLbl = fmtClockHour(
    airColumn[fzraIndices[fzraIndices.length - 1]].time,
    fzraIndices[fzraIndices.length - 1],
    false,
  );
  const windowStr = fzraIndices.length > 1 ? `${startLbl}–${endLbl}` : `around ${startLbl}`;
  const altStr = pm.maxAloftAltAglM ? fmtAltShort(pm.maxAloftAltAglM, units) : '850 hPa';
  return {
    hourlyMetrics,
    suggestedHourIdx: peakIdx,
    hazard: {
      kind: 'freezing-rain',
      severity: 'danger',
      badge: 'Warm Nose · Icing',
      headline: 'Freezing-Rain Warm Nose Detected',
      detail: `${fmtTempShort(pm.maxAloftTempC, units)} aloft at ${altStr} over ${fmtTempShort(pm.surfaceTempC, units)} surface (${windowStr}) — glaze ice risk.`,
      peakHourIdx: peakIdx,
    },
  };
}

function detectSleetHazard(
  airColumn: HourlyAirColumn[],
  hourlyMetrics: SoundingMetrics[],
  units: UnitPreferences | UnitsSystem,
): AirColumnAnalysis24h | null {
  const sleetIndices = collectPhaseIndices(hourlyMetrics, 'sleet');
  if (sleetIndices.length === 0) return null;
  const peakIdx = sleetIndices[0];
  const pm = hourlyMetrics[peakIdx];
  const when = fmtClockHour(airColumn[peakIdx].time, peakIdx);
  return {
    hourlyMetrics,
    suggestedHourIdx: peakIdx,
    hazard: {
      kind: 'sleet',
      severity: 'warning',
      badge: 'Sleet Layer',
      headline: 'Sleet / Ice Pellet Profile',
      detail: `Shallow melting layer (${fmtTempShort(pm.maxAloftTempC, units)}) over deep sub-freezing air (${fmtTempShort(pm.surfaceTempC, units)}) near ${when}.`,
      peakHourIdx: peakIdx,
    },
  };
}

function detectSevereShearHazard(
  airColumn: HourlyAirColumn[],
  hourlyMetrics: SoundingMetrics[],
): AirColumnAnalysis24h | null {
  let peakIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < hourlyMetrics.length; i++) {
    const m = hourlyMetrics[i];
    const shear = m.bulkShear06Kt ?? 0;
    const srh = m.srh03M2S2 ?? 0;
    const lapse = m.lapseRate700500CPerKm ?? 0;
    if (m.capeJkg < 400 || (shear < 35 && srh < 150 && lapse < 7.0)) continue;
    const score = m.capeJkg * 0.5 + shear * 10 + Math.max(0, srh) * 2;
    if (score > bestScore) {
      bestScore = score;
      peakIdx = i;
    }
  }
  if (peakIdx < 0) return null;
  const pm = hourlyMetrics[peakIdx];
  const when = fmtClockHour(airColumn[peakIdx].time, peakIdx);
  const parts: string[] = [`CAPE ${Math.round(pm.capeJkg).toLocaleString()} J/kg`];
  if (pm.bulkShear06Kt != null) parts.push(`${pm.bulkShear06Kt} kt 0–6 km shear`);
  if (pm.srh03M2S2 != null && pm.srh03M2S2 >= 100) parts.push(`${pm.srh03M2S2} m²/s² SRH`);
  return {
    hourlyMetrics,
    suggestedHourIdx: peakIdx,
    hazard: {
      kind: 'severe-shear',
      severity: 'warning',
      badge: 'Severe Profile',
      headline: `Storm Shear Environment (${when})`,
      detail: `${parts.join(' · ')} — supportive of organized storms.`,
      peakHourIdx: peakIdx,
    },
  };
}

function detectAllSnowHazard(
  hourly: HourlyForecastPoint[],
  hourlyMetrics: SoundingMetrics[],
): AirColumnAnalysis24h | null {
  const snowIndices = collectPhaseIndices(hourlyMetrics, 'snow');
  if (snowIndices.length === 0) return null;
  let peakIdx = snowIndices[0];
  for (const idx of snowIndices) {
    if ((hourly[idx]?.precipProb ?? 0) > (hourly[peakIdx]?.precipProb ?? 0)) {
      peakIdx = idx;
    }
  }
  const slr = hourlyMetrics[peakIdx].slrRatio ?? 10;
  const texture = slr >= 14 ? 'dry fluffy' : slr >= 11 ? 'powdery' : 'wet heavy';
  return {
    hourlyMetrics,
    suggestedHourIdx: peakIdx,
    hazard: {
      kind: 'all-snow',
      severity: 'info',
      badge: `All-Snow · ~${slr}:1`,
      headline: 'All-Snow Vertical Air Column',
      detail: `Sub-freezing surface to 500 hPa (no warm nose) — favors ${texture} ~${slr}:1 snow.`,
      peakHourIdx: peakIdx,
    },
  };
}

function detectDryWarmNoseHazard(
  hourlyMetrics: SoundingMetrics[],
  units: UnitPreferences | UnitsSystem,
): AirColumnAnalysis24h | null {
  let peakIdx = -1;
  for (let i = 0; i < hourlyMetrics.length; i++) {
    if (hourlyMetrics[i].precipPhase !== 'warm-nose-dry') continue;
    if (peakIdx < 0 || hourlyMetrics[i].maxAloftTempC > hourlyMetrics[peakIdx].maxAloftTempC) {
      peakIdx = i;
    }
  }
  if (peakIdx < 0) return null;
  const pm = hourlyMetrics[peakIdx];
  const altStr = pm.maxAloftAltAglM ? fmtAltShort(pm.maxAloftAltAglM, units) : '850 hPa';
  return {
    hourlyMetrics,
    suggestedHourIdx: peakIdx,
    hazard: {
      kind: 'warm-nose-aloft',
      severity: 'info',
      badge: 'Warm Nose Aloft',
      headline: 'Temperature Inversion Aloft (Dry)',
      detail: `${fmtTempShort(pm.maxAloftTempC, units)} at ${altStr} over ${fmtTempShort(pm.surfaceTempC, units)} surface — any stray precip could freeze.`,
      peakHourIdx: peakIdx,
    },
  };
}

function findDefaultSuggestedHour(hourly: HourlyForecastPoint[], limit: number): number {
  let suggested = 0;
  let bestProb = 0;
  for (let i = 0; i < limit; i++) {
    const p = hourly[i]?.precipProb ?? 0;
    if (p >= 25 && p > bestProb) {
      bestProb = p;
      suggested = i;
    }
  }
  return suggested;
}

/**
 * Scans all 24 hourly air columns to surface high-signal vertical hazards
 * (Freezing-Rain Warm Nose, Sleet Refreezing Layer, Severe Shear/CAPE, All-Snow Column)
 * and zero noise during mundane weather.
 */
export function analyzeAirColumn24h(
  airColumn: HourlyAirColumn[] | undefined,
  hourly: HourlyForecastPoint[],
  lat: number,
  units: UnitPreferences | UnitsSystem,
): AirColumnAnalysis24h | null {
  if (!airColumn || airColumn.length === 0) return null;
  const hourlyMetrics = airColumn.map((col, idx) => computeSoundingMetrics(col, hourly[idx], lat));

  return (
    detectFreezingRainHazard(airColumn, hourlyMetrics, units) ??
    detectSleetHazard(airColumn, hourlyMetrics, units) ??
    detectSevereShearHazard(airColumn, hourlyMetrics) ??
    detectAllSnowHazard(hourly, hourlyMetrics) ??
    detectDryWarmNoseHazard(hourlyMetrics, units) ?? {
      hourlyMetrics,
      hazard: null,
      suggestedHourIdx: findDefaultSuggestedHour(hourly, Math.min(hourly.length, airColumn.length)),
    }
  );
}
