/**
 * Multi-Model AI Ensemble Intelligence Engine:
 * Lazily fetches Google DeepMind WeatherNext 2 (64 members) + ECMWF AIFS 0.25° (51 members)
 * = 115 AI forecast trajectories directly from Open-Meteo's free CORS-enabled Ensemble API.
 *
 * Zero passive cold-load requests: only queried on demand when inspecting a location's
 * 5-Day AI tab, with 30-minute spatial caching and bounded LRU eviction.
 */

import { fetchWithTimeout, safeParseJson } from '../utils/fetchWithTimeout';
import type {
  AiEnsembleDay,
  AiEnsembleForecast,
  EnsembleConfidenceTier,
  EnsembleQuantiles,
  EnsembleScenarioSignal,
  UnitsSystem,
} from '../types/radar';

const ENSEMBLE_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 24;

const WN2_SUFFIX = 'google_weathernext2_ensemble';
const AIFS_SUFFIX = 'ecmwf_aifs025_ensemble';

const cache = new Map<string, AiEnsembleForecast>();
const inflight = new Map<string, Promise<AiEnsembleForecast | null>>();

function cacheKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

function setCached(key: string, val: AiEnsembleForecast): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, val);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function getCachedAiEnsemble(lat: number, lon: number): AiEnsembleForecast | null {
  const key = cacheKey(lat, lon);
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.fetchedAtMs > ENSEMBLE_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeDist(values: number[]): EnsembleQuantiles {
  if (values.length === 0) {
    return { p10: 0, p50: 0, p90: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];
  return {
    p10: quantile(sorted, 0.1),
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    mean: sum / sorted.length,
  };
}

function medianOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return quantile(sorted, 0.5);
}

function collectSeriesByModel(
  daily: Record<string, unknown>,
  variable: string,
  modelSuffix: string,
): number[][] {
  const out: number[][] = [];
  const prefix = `${variable}`;
  for (const [key, raw] of Object.entries(daily)) {
    if (!key.startsWith(prefix) || !key.endsWith(modelSuffix) || !Array.isArray(raw)) {
      continue;
    }
    // Match exact base key (`var_model`) or member key (`var_memberNN_model`)
    const middle = key.slice(prefix.length, key.length - modelSuffix.length);
    if (middle !== '_' && !/^_member\d+_$/.test(middle)) {
      continue;
    }
    out.push(raw.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN)));
  }
  return out;
}

function valuesAtDay(seriesList: number[][], dayIdx: number): number[] {
  const vals: number[] = [];
  for (let i = 0; i < seriesList.length; i++) {
    const v = seriesList[i][dayIdx];
    if (Number.isFinite(v)) vals.push(v);
  }
  return vals;
}

function formatDayShort(dateStr: string, dayIdx: number): string {
  if (dayIdx === 0) return 'Today';
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return dateStr;
  const d = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  return d.toLocaleDateString(undefined, { weekday: 'short' });
}

function fmtAmount(mm: number, isSnow: boolean, units: UnitsSystem): string {
  if (isSnow) {
    // mm argument here is cm for snowfall
    if (units === 'imperial') {
      const inches = mm / 2.54;
      return inches < 0.5 ? '<0.5"' : `${inches.toFixed(1)}"`;
    }
    return mm < 1 ? '<1 cm' : `${mm.toFixed(1)} cm`;
  }
  if (units === 'imperial') {
    const inches = mm / 25.4;
    return inches < 0.05 ? '<0.05"' : `${inches.toFixed(2)}"`;
  }
  return mm < 1 ? '<1 mm' : `${mm.toFixed(0)} mm`;
}

/**
 * Formats a plain-English scenario callout localized to the user's Imperial or Metric units.
 */
export function formatEnsembleScenarioText(
  day: AiEnsembleDay,
  units: UnitsSystem,
): string | null {
  const sc = day.scenario;
  if (!sc) return null;

  if (sc.kind === 'rain-snow-split') {
    const snowPct = sc.snowPct ?? day.snowPct;
    const rainPct = sc.rainPct ?? Math.max(0, day.wetPct - snowPct);
    const dryPct = sc.dryPct ?? Math.max(0, 100 - snowPct - rainPct);
    const snowAmt =
      sc.snowClusterMedianCm && sc.snowClusterMedianCm >= 0.5
        ? ` (~${fmtAmount(sc.snowClusterMedianCm, true, units)})`
        : '';
    const dryPart = dryPct >= 10 ? `, and ${dryPct}% stay dry` : '';
    return `Rain/snow line uncertainty: ${snowPct}% of ${day.memberCount} AI runs drop snow${snowAmt}, ${rainPct}% stay rain${dryPart}.`;
  }

  if (sc.kind === 'track-split') {
    const wetPct = sc.wetPct ?? day.wetPct;
    const dryPct = sc.dryPct ?? Math.max(0, 100 - wetPct);
    const wetAmt =
      sc.wetClusterMedianMm && sc.wetClusterMedianMm >= 1
        ? ` (~${fmtAmount(sc.wetClusterMedianMm, false, units)})`
        : '';
    return `Storm track split: ${wetPct}% of ${day.memberCount} AI runs bring measurable precip${wetAmt}, while ${dryPct}% keep it dry.`;
  }

  if (sc.kind === 'model-divergence') {
    const wn2P = day.wn2.precipMm;
    const aifsP = day.aifs.precipMm;
    if (wn2P != null && aifsP != null && Math.abs(wn2P - aifsP) >= 10) {
      return `AI models diverge on storm strength: WeatherNext 2 median ${fmtAmount(wn2P, false, units)} vs ECMWF AIFS ${fmtAmount(aifsP, false, units)}.`;
    }
    const wn2T = day.wn2.tempMaxC;
    const aifsT = day.aifs.tempMaxC;
    if (wn2T != null && aifsT != null) {
      const fmtT = (c: number) =>
        units === 'imperial' ? `${Math.round((c * 9) / 5 + 32)}°F` : `${Math.round(c)}°C`;
      return `AI models diverge on temps: WeatherNext 2 high ${fmtT(wn2T)} vs ECMWF AIFS ${fmtT(aifsT)}.`;
    }
    return sc.summary;
  }

  return sc.summary;
}

function classifyDay(
  dayIdx: number,
  date: string,
  wn2Max: number[],
  aifsMax: number[],
  wn2Min: number[],
  aifsMin: number[],
  wn2Precip: number[],
  aifsPrecip: number[],
  wn2Snow: number[],
  aifsSnow: number[],
  wn2Wind: number[],
  aifsWind: number[],
): AiEnsembleDay {
  const allMax = [...wn2Max, ...aifsMax];
  const allMin = [...wn2Min, ...aifsMin];
  const allPrecip = [...wn2Precip, ...aifsPrecip];
  const allSnow = [...wn2Snow, ...aifsSnow];
  const allWind = [...wn2Wind, ...aifsWind];

  const tempMaxC = summarizeDist(allMax);
  const tempMinC = summarizeDist(allMin);
  const precipMm = summarizeDist(allPrecip);
  const snowCm = summarizeDist(allSnow);
  const windMaxKmh = summarizeDist(allWind);

  const memberCount = Math.max(allMax.length, allPrecip.length);
  const wn2MemberCount = Math.max(wn2Max.length, wn2Precip.length);
  const aifsMemberCount = Math.max(aifsMax.length, aifsPrecip.length);

  const wetMembers = allPrecip.filter((v) => v >= 0.5);
  const heavyWetMembers = allPrecip.filter((v) => v >= 2.5);
  const dryMembers = allPrecip.filter((v) => v < 0.5);
  const snowMembers = allSnow.filter((v) => v >= 0.5);

  const pairCount = Math.min(allPrecip.length, allSnow.length);
  let rainOnlyCount = 0;
  let snowCountPaired = 0;
  let dryPairedCount = 0;
  for (let i = 0; i < pairCount; i++) {
    const p = allPrecip[i];
    const s = allSnow[i];
    if (s >= 0.5) snowCountPaired++;
    else if (p >= 0.5) rainOnlyCount++;
    else dryPairedCount++;
  }

  const wetPct =
    allPrecip.length > 0 ? Math.round((wetMembers.length / allPrecip.length) * 100) : 0;
  const dryPct =
    pairCount > 0
      ? Math.round((dryPairedCount / pairCount) * 100)
      : allPrecip.length > 0
        ? Math.round((dryMembers.length / allPrecip.length) * 100)
        : 0;
  const snowPct =
    pairCount > 0
      ? Math.round((snowCountPaired / pairCount) * 100)
      : allSnow.length > 0
        ? Math.round((snowMembers.length / allSnow.length) * 100)
        : 0;
  const rainPct = pairCount > 0 ? Math.round((rainOnlyCount / pairCount) * 100) : Math.max(0, wetPct - snowPct);

  const wn2MedMax = medianOrNull(wn2Max);
  const aifsMedMax = medianOrNull(aifsMax);
  const wn2MedPrecip = medianOrNull(wn2Precip);
  const aifsMedPrecip = medianOrNull(aifsPrecip);

  const tempSpreadC = tempMaxC.p90 - tempMaxC.p10;
  const precipSpreadMm = precipMm.p90 - precipMm.p10;
  const modelTempDiffC =
    wn2MedMax != null && aifsMedMax != null ? Math.abs(wn2MedMax - aifsMedMax) : 0;
  const modelPrecipDiffMm =
    wn2MedPrecip != null && aifsMedPrecip != null
      ? Math.abs(wn2MedPrecip - aifsMedPrecip)
      : 0;
  const modelPrecipRatio =
    wn2MedPrecip != null && aifsMedPrecip != null
      ? Math.max(wn2MedPrecip, aifsMedPrecip) / Math.max(1, Math.min(wn2MedPrecip, aifsMedPrecip))
      : 1;

  // Scenario clustering & bimodal split detection
  let scenario: EnsembleScenarioSignal | null = null;

  // 1. Rain / Snow boundary split (true bimodal p-type uncertainty: >=15% snow AND >=15% rain!)
  if (wetPct >= 35 && snowPct >= 15 && rainPct >= 15) {
    const snowClusterMedianCm = medianOrNull(snowMembers) ?? 0;
    scenario = {
      kind: 'rain-snow-split',
      badge: 'Rain/Snow Split',
      summary: `${snowPct}% of ${memberCount} AI runs predict snow vs ${rainPct}% rain.`,
      snowPct,
      rainPct,
      dryPct,
      snowClusterMedianCm,
    };
  }
  // 2. Storm track bimodal split (substantial cluster of wet runs vs substantial dry cluster)
  else if (
    wetPct >= 25 &&
    wetPct <= 75 &&
    dryPct >= 22 &&
    heavyWetMembers.length >= Math.max(10, Math.round(allPrecip.length * 0.22)) &&
    (medianOrNull(heavyWetMembers) ?? 0) >= 6
  ) {
    const wetClusterMedianMm = medianOrNull(heavyWetMembers) ?? 0;
    scenario = {
      kind: 'track-split',
      badge: 'Track Split',
      summary: `${wetPct}% of ${memberCount} AI runs bring rain/snow while ${dryPct}% keep it dry.`,
      wetPct,
      dryPct,
      wetClusterMedianMm,
    };
  }
  // 3. Cross-model divergence between Google WeatherNext 2 and ECMWF AIFS
  else if (
    modelTempDiffC >= 3.0 ||
    (modelPrecipDiffMm >= 10 && modelPrecipRatio >= 1.55)
  ) {
    scenario = {
      kind: 'model-divergence',
      badge: 'Models Split',
      summary: 'WeatherNext 2 and ECMWF AIFS diverge on intensity or temperature.',
    };
  }

  // Overall confidence tier (avoid flagging normal heavy-rain spread as Low when p10 is already wet & ratio < 2x)
  const highPrecipUncertainty =
    precipSpreadMm >= 18 &&
    (precipMm.p10 < 5 || precipMm.p90 / Math.max(1, precipMm.p50) >= 2.0);
  let confidence: EnsembleConfidenceTier = 'high';
  if (
    scenario?.kind === 'rain-snow-split' ||
    scenario?.kind === 'track-split' ||
    tempSpreadC >= 5.5 ||
    modelTempDiffC >= 3.5 ||
    highPrecipUncertainty
  ) {
    confidence = 'low';
  } else if (
    scenario?.kind === 'model-divergence' ||
    tempSpreadC >= 3.0 ||
    modelTempDiffC >= 1.8 ||
    precipSpreadMm >= 7 ||
    (wetPct >= 25 && wetPct <= 75)
  ) {
    confidence = 'moderate';
  }

  if (!scenario && confidence === 'high' && dayIdx <= 4) {
    scenario = {
      kind: 'high-confidence',
      badge: 'High Consensus',
      summary: `Tight agreement across all ${memberCount} WeatherNext 2 + AIFS runs.`,
    };
  }

  return {
    date,
    memberCount,
    wn2MemberCount,
    aifsMemberCount,
    tempMaxC,
    tempMinC,
    precipMm,
    snowCm,
    windMaxKmh,
    wetPct,
    snowPct,
    wn2: {
      tempMaxC: wn2MedMax,
      tempMinC: medianOrNull(wn2Min),
      precipMm: wn2MedPrecip,
      snowCm: medianOrNull(wn2Snow),
    },
    aifs: {
      tempMaxC: aifsMedMax,
      tempMinC: medianOrNull(aifsMin),
      precipMm: aifsMedPrecip,
      snowCm: medianOrNull(aifsSnow),
    },
    confidence,
    scenario,
  };
}

function buildHeadline(days: AiEnsembleDay[], totalMembers: number): string {
  if (days.length === 0) return 'Multi-model AI ensemble ready.';

  // Highlight the most notable uncertainty / split day first
  const splitIdx = days.findIndex(
    (d) =>
      d.scenario?.kind === 'rain-snow-split' ||
      d.scenario?.kind === 'track-split' ||
      d.scenario?.kind === 'model-divergence',
  );

  if (splitIdx >= 0) {
    const d = days[splitIdx];
    const dayLbl = formatDayShort(d.date, splitIdx);
    if (d.scenario?.kind === 'rain-snow-split') {
      const rp = d.scenario.rainPct ?? Math.max(0, d.wetPct - d.snowPct);
      return `Rain/snow boundary split ${dayLbl} (${d.snowPct}% snow vs ${rp}% rain across ${totalMembers} AI runs).`;
    }
    if (d.scenario?.kind === 'track-split') {
      return `Storm track uncertain ${dayLbl} (${d.wetPct}% wet vs ${Math.max(0, 100 - d.wetPct)}% dry across ${totalMembers} AI runs).`;
    }
    return `WeatherNext 2 & ECMWF AIFS diverge ${dayLbl} — tap ${dayLbl} to compare models.`;
  }

  const highCount = days.filter((d) => d.confidence === 'high').length;
  if (highCount >= 4) {
    return `High consensus across ${totalMembers} WeatherNext 2 + ECMWF AIFS runs over the next 5 days.`;
  }
  const lowIdx = days.findIndex((d) => d.confidence === 'low');
  if (lowIdx >= 0) {
    const dayLbl = formatDayShort(days[lowIdx].date, lowIdx);
    return `High confidence near term; wider temperature/precip spread by ${dayLbl} across ${totalMembers} AI runs.`;
  }
  return `Solid agreement across ${totalMembers} WeatherNext 2 + ECMWF AIFS runs with typical day 3–5 spread.`;
}

export async function fetchAiEnsembleForecast(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<AiEnsembleForecast | null> {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 85 ||
    Math.abs(lon) > 180
  ) {
    return null;
  }

  const key = cacheKey(lat, lon);
  const cached = getCachedAiEnsemble(lat, lon);
  if (cached) return cached;

  const existing = inflight.get(key);
  if (existing) return existing;

  const url =
    `https://ensemble-api.open-meteo.com/v1/ensemble` +
    `?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,wind_speed_10m_max` +
    `&forecast_days=5&timezone=auto` +
    `&models=google_weathernext2_ensemble,ecmwf_aifs025`;

  const req = (async (): Promise<AiEnsembleForecast | null> => {
    try {
      const res = await fetchWithTimeout(url, { signal }, 11_000);
      if (!res.ok) return null;
      const json = await safeParseJson<{ daily?: Record<string, unknown> }>(res);
      const daily = json?.daily;
      if (!daily || typeof daily !== 'object') return null;

      const times = Array.isArray(daily.time)
        ? daily.time.filter((x): x is string => typeof x === 'string').slice(0, 5)
        : [];
      if (times.length === 0) return null;

      const wn2MaxAll = collectSeriesByModel(daily, 'temperature_2m_max', WN2_SUFFIX);
      const aifsMaxAll = collectSeriesByModel(daily, 'temperature_2m_max', AIFS_SUFFIX);
      const wn2MinAll = collectSeriesByModel(daily, 'temperature_2m_min', WN2_SUFFIX);
      const aifsMinAll = collectSeriesByModel(daily, 'temperature_2m_min', AIFS_SUFFIX);
      const wn2PrecipAll = collectSeriesByModel(daily, 'precipitation_sum', WN2_SUFFIX);
      const aifsPrecipAll = collectSeriesByModel(daily, 'precipitation_sum', AIFS_SUFFIX);
      const wn2SnowAll = collectSeriesByModel(daily, 'snowfall_sum', WN2_SUFFIX);
      const aifsSnowAll = collectSeriesByModel(daily, 'snowfall_sum', AIFS_SUFFIX);
      const wn2WindAll = collectSeriesByModel(daily, 'wind_speed_10m_max', WN2_SUFFIX);
      const aifsWindAll = collectSeriesByModel(daily, 'wind_speed_10m_max', AIFS_SUFFIX);

      const days: AiEnsembleDay[] = times.map((date, idx) =>
        classifyDay(
          idx,
          date,
          valuesAtDay(wn2MaxAll, idx),
          valuesAtDay(aifsMaxAll, idx),
          valuesAtDay(wn2MinAll, idx),
          valuesAtDay(aifsMinAll, idx),
          valuesAtDay(wn2PrecipAll, idx),
          valuesAtDay(aifsPrecipAll, idx),
          valuesAtDay(wn2SnowAll, idx),
          valuesAtDay(aifsSnowAll, idx),
          valuesAtDay(wn2WindAll, idx),
          valuesAtDay(aifsWindAll, idx),
        ),
      );

      const wn2Members = Math.max(wn2MaxAll.length, wn2PrecipAll.length);
      const aifsMembers = Math.max(aifsMaxAll.length, aifsPrecipAll.length);
      const totalMembers = wn2Members + aifsMembers;
      if (totalMembers === 0) return null;

      const result: AiEnsembleForecast = {
        lat,
        lon,
        fetchedAtMs: Date.now(),
        totalMembers,
        wn2Members,
        aifsMembers,
        headline: buildHeadline(days, totalMembers),
        days,
      };
      setCached(key, result);
      return result;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, req);
  return req;
}
