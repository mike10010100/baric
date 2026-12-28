import { selectModelStatsForDay } from '../../providers/aiEnsemble';
import { formatTempDeg, formatWindSpeedKmh } from '../../utils/units';
import type {
  AiEnsembleDay,
  AiEnsembleForecast,
  DailyForecastPoint,
  EnsembleModelFilter,
  HourlyForecastPoint,
  NwsForecastPeriod,
  UnitPreferences,
} from '../../types/radar';

export interface PeakHourInfo {
  idx: number;
  label: string;
  isSnow: boolean;
}

export interface TenDayRange {
  minC: number;
  spanC: number;
  ensByDate: Map<string, AiEnsembleDay>;
}

export function fmtTemp(c: number, units: UnitPreferences): string {
  return formatTempDeg(c, units);
}

export function fmtWind(kmh: number, units: UnitPreferences): string {
  return formatWindSpeedKmh(kmh, units);
}

export function fmtDist(km: number, units: UnitPreferences): string {
  return units.distance === 'mi' ? `${Math.round(km * 0.621371)} mi` : `${Math.round(km)} km`;
}

export function fmtLiquid(mm: number, units: UnitPreferences): string {
  if (units.distance === 'mi') {
    const inches = mm / 25.4;
    if (inches < 0.01) return '0"';
    if (inches < 0.05) return '<0.05"';
    return `${inches.toFixed(2)}"`;
  }
  if (mm < 0.2) return '0 mm';
  if (mm < 1) return '<1 mm';
  return `${mm.toFixed(1)} mm`;
}

export function fmtSnow(cm: number, units: UnitPreferences): string {
  if (units.distance === 'mi') {
    const inches = cm / 2.54;
    if (inches < 0.1) return '0"';
    if (inches < 0.5) return '<0.5"';
    return `${inches.toFixed(1)}"`;
  }
  if (cm < 0.2) return '0 cm';
  if (cm < 1) return '<1 cm';
  return `${cm.toFixed(1)} cm`;
}

export function isSnowWmo(code?: number, snowCm?: number): boolean {
  if (typeof snowCm === 'number' && snowCm >= 0.05) return true;
  if (typeof code !== 'number') return false;
  return (code >= 71 && code <= 77) || code === 85 || code === 86;
}

export function isIceWmo(code?: number): boolean {
  return code === 56 || code === 57 || code === 66 || code === 67;
}

export function formatHourShort(
  isoTime: string,
  idx: number,
  showNowAtZero = true,
): { label: string; isMidnight: boolean; dayHint: string | null } {
  const dt = new Date(isoTime);
  const hr = dt.getHours();
  if (!Number.isFinite(hr)) {
    return { label: '—', isMidnight: false, dayHint: null };
  }
  if (showNowAtZero && idx === 0) {
    return { label: 'Now', isMidnight: false, dayHint: null };
  }
  const label = hr === 0 ? '12a' : hr < 12 ? `${hr}a` : hr === 12 ? '12p' : `${hr - 12}p`;
  const isMidnight = showNowAtZero && hr === 0;
  const dayHint = isMidnight ? dt.toLocaleDateString(undefined, { weekday: 'short' }) : null;
  return { label, isMidnight, dayHint };
}

export function formatHourFullLabel(isoTime: string, dayPrefix?: string): string {
  const dt = new Date(isoTime);
  const hr = dt.getHours();
  if (!Number.isFinite(hr)) return dayPrefix ?? isoTime;
  const hourStr =
    hr === 0 ? '12:00 AM' : hr < 12 ? `${hr}:00 AM` : hr === 12 ? '12:00 PM' : `${hr - 12}:00 PM`;
  if (dayPrefix) return `${dayPrefix} · ${hourStr}`;
  const dayStr = dt.toLocaleDateString(undefined, { weekday: 'short' });
  return `${dayStr} · ${hourStr}`;
}

function formatHourAmPm(isoTime: string, idx: number): string {
  if (idx === 0) return 'Now';
  const hr = new Date(isoTime).getHours();
  if (!Number.isFinite(hr)) return 'Soon';
  if (hr === 0) return '12 AM';
  if (hr < 12) return `${hr} AM`;
  return hr === 12 ? '12 PM' : `${hr - 12} PM`;
}

export function computePeakHourInfo(hours: HourlyForecastPoint[]): PeakHourInfo | null {
  if (hours.length === 0) return null;
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < hours.length; i++) {
    const h = hours[i];
    const prob = Number.isFinite(h.precipProb) ? h.precipProb : 0;
    const amt = Number.isFinite(h.precipMm) ? h.precipMm : 0;
    const score = prob + Math.min(40, amt * 12);
    if ((prob >= 20 || amt >= 0.2) && score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) {
    return { idx: -1, label: 'Dry next 24h', isSnow: false };
  }
  const h = hours[bestIdx];
  const hrLabel = formatHourAmPm(h.time, bestIdx);
  const isSnow = isSnowWmo(h.weatherCode, h.snowfallCm);
  const prob = Math.round(Math.max(0, Math.min(100, h.precipProb)));
  return {
    idx: bestIdx,
    label: `Peak ${hrLabel} · ${prob}%${isSnow ? ' Snow' : ''}`,
    isSnow,
  };
}

export function computeTenDayRange(
  daily: DailyForecastPoint[],
  ensemble: AiEnsembleForecast | null,
  modelFilter: EnsembleModelFilter,
): TenDayRange {
  const ensByDate = new Map<string, AiEnsembleDay>();
  if (ensemble) {
    for (const d of ensemble.days) ensByDate.set(d.date, d);
  }
  let minC = Infinity;
  let maxC = -Infinity;
  for (let i = 0; i < daily.length; i++) {
    const d = daily[i];
    const ai = ensByDate.get(d.date);
    const sel = selectModelStatsForDay(ai, modelFilter);
    if (sel) {
      minC = Math.min(minC, sel.tempMinC.p10);
      maxC = Math.max(maxC, sel.tempMaxC.p90);
      if (i === 0 && modelFilter === 'all') {
        minC = Math.min(minC, d.tempMinC);
        maxC = Math.max(maxC, d.tempMaxC);
      }
    } else {
      minC = Math.min(minC, d.tempMinC);
      maxC = Math.max(maxC, d.tempMaxC);
    }
  }
  if (!Number.isFinite(minC) || !Number.isFinite(maxC)) {
    return { minC: 0, spanC: 10, ensByDate };
  }
  return { minC, spanC: Math.max(2, maxC - minC), ensByDate };
}

export function formatDayHeading(dateStr: string, idx: number): { short: string; sub: string } {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return { short: idx === 0 ? 'Today' : dateStr, sub: '' };
  }
  const dt = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  const short = idx === 0 ? 'Today' : dt.toLocaleDateString(undefined, { weekday: 'short' });
  const sub = dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return { short, sub };
}

export function matchNwsPeriodsForDate(
  periods: NwsForecastPeriod[] | undefined,
  dateStr: string,
): NwsForecastPeriod[] {
  if (!periods || periods.length === 0) return [];
  return periods.filter((p) => p.startTime.startsWith(dateStr)).slice(0, 2);
}

export function findClosestHourlyIdx(
  hours: HourlyForecastPoint[],
  targetTimeMs: number | null | undefined,
  maxDiffMs = 90 * 60_000,
): number | null {
  if (targetTimeMs == null || !Number.isFinite(targetTimeMs) || hours.length === 0) return null;
  let bestIdx = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < hours.length; i++) {
    const t = Date.parse(hours[i].time);
    if (!Number.isFinite(t)) continue;
    const diff = Math.abs(t - targetTimeMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx >= 0 && bestDiff <= maxDiffMs ? bestIdx : null;
}

export function formatLocalIsoDate(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
