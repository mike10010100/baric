import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeModelSkillWeights,
  ENSEMBLE_MODEL_SPECS,
  fetchAiEnsembleForecast,
  formatEnsembleScenarioText,
  getCachedAiEnsemble,
  selectModelStatsForDay,
} from '../src/providers/aiEnsemble';
import type { AiEnsembleDay, EnsembleModelKey } from '../src/types/radar';

const ALL_MODELS: EnsembleModelKey[] = ['wn2', 'euro-ifs', 'euro-aifs', 'gfs', 'icon', 'gem'];

interface ModelDayMemberSpec {
  max: number | null;
  min?: number | null;
  precip?: number | null;
  snow?: number | null;
  wind?: number | null;
}

/**
 * Builds a realistic Open-Meteo `/v1/ensemble` daily response payload from per-model
 * member definitions across `dates`. Uses control (`_suffix`) for member 0 and
 * `_member01_suffix`, `_member02_suffix`, ... for additional members.
 */
function buildEnsemblePayload(
  dates: string[],
  models: Partial<Record<EnsembleModelKey, ModelDayMemberSpec[][]>>,
): { daily: Record<string, unknown> } {
  const daily: Record<string, unknown> = { time: dates };

  for (const spec of ENSEMBLE_MODEL_SPECS) {
    const perMemberByDay = models[spec.id];
    if (!perMemberByDay) continue;
    const memberCount = perMemberByDay.length;
    for (let m = 0; m < memberCount; m++) {
      const mid = m === 0 ? '_' : `_member${String(m).padStart(2, '0')}_`;
      const dayEntries = perMemberByDay[m];
      daily[`temperature_2m_max${mid}${spec.responseSuffix}`] = dayEntries.map((d) => d.max);
      daily[`temperature_2m_min${mid}${spec.responseSuffix}`] = dayEntries.map((d) =>
        d.min !== undefined ? d.min : d.max !== null ? d.max - 8 : null,
      );
      daily[`precipitation_sum${mid}${spec.responseSuffix}`] = dayEntries.map((d) =>
        d.precip !== undefined ? d.precip : 0,
      );
      daily[`snowfall_sum${mid}${spec.responseSuffix}`] = dayEntries.map((d) =>
        d.snow !== undefined ? d.snow : 0,
      );
      daily[`wind_speed_10m_max${mid}${spec.responseSuffix}`] = dayEntries.map((d) =>
        d.wind !== undefined ? d.wind : 20,
      );
    }
  }

  return { daily };
}

function makeDates(count = 10): string[] {
  return Array.from({ length: count }, (_, i) => {
    const dt = new Date(Date.UTC(2026, 4, 10 + i));
    return dt.toISOString().slice(0, 10);
  });
}

function constantMembers(
  memberCount: number,
  days: number,
  entry: ModelDayMemberSpec,
): ModelDayMemberSpec[][] {
  return Array.from({ length: memberCount }, () =>
    Array.from({ length: days }, () => ({ ...entry })),
  );
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

describe('global 6-model ensemble lead-time skill weighting', () => {
  it('normalizes model weights to exactly 1.0 across any subset of present models', () => {
    const full = computeModelSkillWeights(0, 40.7, -74.0, ALL_MODELS);
    const fullSum = Object.values(full).reduce((acc, v) => acc + v, 0);
    expect(fullSum).toBeCloseTo(1.0, 6);

    const subset = computeModelSkillWeights(8, -33.86, 151.2, ['wn2', 'euro-ifs', 'euro-aifs']);
    const subsetSum = Object.values(subset).reduce((acc, v) => acc + v, 0);
    expect(subsetSum).toBeCloseTo(1.0, 6);
    expect(subset.icon).toBe(0);
    expect(subset.gfs).toBe(0);
  });

  it('shifts weight toward AI medium-range leaders (WeatherNext 2 + Euro AIFS) by Days 7–10', () => {
    const day1 = computeModelSkillWeights(0, -33.86, 151.2, ALL_MODELS);
    const day9 = computeModelSkillWeights(8, -33.86, 151.2, ALL_MODELS);

    const aiDay1 = day1.wn2 + day1['euro-aifs'];
    const aiDay9 = day9.wn2 + day9['euro-aifs'];
    expect(aiDay9).toBeGreaterThan(aiDay1 + 0.15);
    expect(day9.wn2).toBeGreaterThan(day9.gfs);
    expect(day9.wn2).toBeGreaterThan(day9.icon);
  });

  it('applies gentle Days 1–2 regional assimilation boosts that fade cleanly by Day 4', () => {
    const euDay1 = computeModelSkillWeights(0, 52.5, 13.4, ALL_MODELS);
    const naDay1 = computeModelSkillWeights(0, 41.8, -87.6, ALL_MODELS);
    const euDay5 = computeModelSkillWeights(4, 52.5, 13.4, ALL_MODELS);
    const naDay5 = computeModelSkillWeights(4, 41.8, -87.6, ALL_MODELS);

    expect(euDay1.icon).toBeGreaterThan(naDay1.icon);
    expect(naDay1.gfs).toBeGreaterThan(euDay1.gfs);
    expect(euDay5.icon).toBeCloseTo(naDay5.icon, 6);
    expect(euDay5.gfs).toBeCloseTo(naDay5.gfs, 6);
  });

  it('handles empty model lists, longitude wrapping past ±180°, and Day 3 partial regional fade', () => {
    const empty = computeModelSkillWeights(0, 40, -74, []);
    expect(Object.values(empty)).toEqual([0, 0, 0, 0, 0, 0]);

    // 370° wraps to 10°E (Europe)
    const wrappedEu = computeModelSkillWeights(0, 50, 370, ALL_MODELS);
    const normalEu = computeModelSkillWeights(0, 50, 10, ALL_MODELS);
    expect(wrappedEu.icon).toBeCloseTo(normalEu.icon, 6);

    // Day 3 (dayIdx=2) has half regional boost compared to Day 2 (dayIdx=1) vs neutral Tokyo
    const euDay2 = computeModelSkillWeights(1, 52.5, 13.4, ALL_MODELS);
    const tokyoDay2 = computeModelSkillWeights(1, 35.7, 139.7, ALL_MODELS);
    const euDay3 = computeModelSkillWeights(2, 52.5, 13.4, ALL_MODELS);
    const tokyoDay3 = computeModelSkillWeights(2, 35.7, 139.7, ALL_MODELS);
    const euDay4 = computeModelSkillWeights(3, 52.5, 13.4, ALL_MODELS);
    const tokyoDay4 = computeModelSkillWeights(3, 35.7, 139.7, ALL_MODELS);

    expect(euDay2.icon - tokyoDay2.icon).toBeGreaterThan(euDay3.icon - tokyoDay3.icon);
    expect(euDay3.icon).toBeGreaterThan(tokyoDay3.icon);
    expect(euDay4.icon).toBeCloseTo(tokyoDay4.icon, 6);
  });
});

describe('fetchAiEnsembleForecast — multi-model consensus, partial failures, scenarios & caching', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects out-of-range or non-finite global coordinates without calling fetch', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchSpy);

    expect(await fetchAiEnsembleForecast(86, 0)).toBeNull();
    expect(await fetchAiEnsembleForecast(-86, 0)).toBeNull();
    expect(await fetchAiEnsembleForecast(0, 181)).toBeNull();
    expect(await fetchAiEnsembleForecast(Number.NaN, 10)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches all 6 global models, computes skill-weighted quantiles, handles Days 8–10 ICON dropout & tight high-confidence headline', async () => {
    const dates = makeDates(10);
    // ICON only reports Days 1–7 (nulls on Days 8–10, matching real DWD ICON-EPS 7d horizon)
    const iconMembers = Array.from({ length: 4 }, () =>
      dates.map((_, idx) =>
        idx < 7
          ? { max: 21, min: 13, precip: 0, snow: 0, wind: 18 }
          : { max: null, min: null, precip: null, snow: null, wind: null },
      ),
    );

    const payload = buildEnsemblePayload(dates, {
      'euro-ifs': constantMembers(5, 10, { max: 22, min: 14, precip: 0, snow: 0, wind: 20 }),
      'euro-aifs': constantMembers(5, 10, { max: 22.5, min: 14.5, precip: 0, snow: 0, wind: 19 }),
      wn2: constantMembers(6, 10, { max: 23, min: 15, precip: 0, snow: 0, wind: 21 }),
      gfs: constantMembers(4, 10, { max: 21.5, min: 13.5, precip: 0, snow: 0, wind: 22 }),
      icon: iconMembers,
      gem: constantMembers(3, 10, { max: 21.8, min: 13.8, precip: 0, snow: 0, wind: 17 }),
    });
    // Add an unrelated key that must be ignored by collectSeriesByModel
    payload.daily.temperature_2m_max_weird_google_weathernext2_ensemble = dates.map(() => 99);

    let capturedUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        capturedUrl = requestUrl(input);
        return new Response(JSON.stringify(payload), { status: 200 });
      }),
    );

    const res = await fetchAiEnsembleForecast(-33.86, 151.21);
    expect(res).not.toBeNull();
    expect(capturedUrl).toContain('ensemble-api.open-meteo.com/v1/ensemble');
    expect(capturedUrl).toContain('forecast_days=10');
    for (const spec of ENSEMBLE_MODEL_SPECS) {
      expect(capturedUrl).toContain(spec.apiParam);
    }

    expect(res!.modelCount).toBe(6);
    expect(res!.totalMembers).toBe(27);
    expect(res!.wn2Members).toBe(6);
    expect(res!.aifsMembers).toBe(5);
    expect(res!.days).toHaveLength(10);

    // Day 1: all 6 models present, high confidence with 'high-confidence' badge
    const day0 = res!.days[0];
    expect(day0.memberCount).toBe(27);
    expect(day0.confidence).toBe('high');
    expect(day0.scenario?.kind).toBe('high-confidence');
    expect(day0.wn2.tempMaxC).toBeCloseTo(23, 5);
    expect(day0.aifs.tempMaxC).toBeCloseTo(22.5, 5);
    expect(day0.models.icon?.memberCount).toBe(4);
    // Weighted mean on Day 1 matches exact skill-weighted combination
    const w0 = computeModelSkillWeights(0, -33.86, 151.21, ALL_MODELS);
    const expectedMean0 =
      w0['euro-ifs'] * 22 +
      w0['euro-aifs'] * 22.5 +
      w0.wn2 * 23 +
      w0.gfs * 21.5 +
      w0.icon * 21 +
      w0.gem * 21.8;
    expect(day0.tempMaxC.mean).toBeCloseTo(expectedMean0, 5);

    // Day 9 (idx 8): ICON dropped out cleanly; memberCount drops to 23 and scenario is null past Day 6
    const day8 = res!.days[8];
    expect(day8.memberCount).toBe(23);
    expect(day8.models.icon).toBeUndefined();
    expect(day8.confidence).toBe('high');
    expect(day8.scenario).toBeNull();

    // Headline reflects high consensus through Day 5
    expect(res!.headline).toContain('High consensus across 27 runs');
  });

  it('handles partial upstream model availability and upstream HTTP/malformed/network failures gracefully', async () => {
    const dates = makeDates(5);
    // Only US GFS returns members (all AI & Euro models missing!)
    const gfsOnly = buildEnsemblePayload(dates, {
      gfs: [
        dates.map(() => ({ max: 16, min: 8, precip: 0, snow: 0, wind: 15 })),
        dates.map(() => ({ max: 18, min: 9, precip: 0, snow: 0, wind: 18 })),
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(JSON.stringify(gfsOnly), { status: 200 })),
    );

    const partial = await fetchAiEnsembleForecast(35.68, 139.77);
    expect(partial).not.toBeNull();
    expect(partial!.modelCount).toBe(1);
    expect(partial!.totalMembers).toBe(2);
    expect(partial!.wn2Members).toBe(0);
    expect(partial!.aifsMembers).toBe(0);
    expect(partial!.days[0].models.gfs?.weightPct).toBe(100);
    expect(partial!.days[0].wn2).toEqual({
      tempMaxC: null,
      tempMinC: null,
      precipMm: null,
      snowCm: null,
    });
    expect(partial!.days[0].aifs).toEqual({
      tempMaxC: null,
      tempMinC: null,
      precipMm: null,
      snowCm: null,
    });

    // HTTP 500 -> null (not cached)
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response('upstream error', { status: 500 })),
    );
    expect(await fetchAiEnsembleForecast(10.1, 10.1)).toBeNull();
    expect(getCachedAiEnsemble(10.1, 10.1)).toBeNull();

    // Empty daily.time -> null
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ daily: { time: [] } }), { status: 200 }),
      ),
    );
    expect(await fetchAiEnsembleForecast(10.2, 10.2)).toBeNull();

    // Valid dates but zero model members -> null
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ daily: { time: dates } }), { status: 200 }),
      ),
    );
    expect(await fetchAiEnsembleForecast(10.3, 10.3)).toBeNull();

    // Network rejection -> null and inflight cleared so retry works
    const fetchFailThenOk = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(new Response(JSON.stringify(gfsOnly), { status: 200 }));
    vi.stubGlobal('fetch', fetchFailThenOk);
    expect(await fetchAiEnsembleForecast(10.4, 10.4)).toBeNull();
    const recovered = await fetchAiEnsembleForecast(10.4, 10.4);
    expect(recovered?.modelCount).toBe(1);
  });

  it('detects rain-snow-split, track-split, flagship precip divergence, flagship temp divergence & low-confidence wide spread', async () => {
    const dates = makeDates(6);

    // Day 0: rain-snow-split (50% snow, 50% rain)
    // Day 1: track-split (50% heavy wet 14mm, 50% dry 0mm)
    // Day 2: flagship precip divergence (WeatherNext 2 = 25mm vs Euro IFS = 3mm)
    // Day 3: flagship temp divergence (WeatherNext 2 = 26°C vs Euro IFS = 21°C, diff = 5°C -> low confidence)
    // Day 4: wide temp spread without flagship median divergence (p90 - p10 >= 6°C -> low confidence)
    // Day 5: moderate spread (wetPct 50%, light rain 1mm -> moderate confidence)
    const wn2Members: ModelDayMemberSpec[][] = [
      [
        { max: 1, precip: 10, snow: 6 },
        { max: 14, precip: 14, snow: 0 },
        { max: 18, precip: 25, snow: 0 },
        { max: 26, precip: 0, snow: 0 },
        { max: 12, precip: 0, snow: 0 },
        { max: 18, precip: 1.0, snow: 0 },
      ],
      [
        { max: 3, precip: 10, snow: 0 },
        { max: 14, precip: 0, snow: 0 },
        { max: 18, precip: 25, snow: 0 },
        { max: 26, precip: 0, snow: 0 },
        { max: 24, precip: 0, snow: 0 },
        { max: 18, precip: 0, snow: 0 },
      ],
    ];
    const ifsMembers: ModelDayMemberSpec[][] = [
      [
        { max: 1, precip: 10, snow: 5 },
        { max: 14, precip: 12, snow: 0 },
        { max: 18, precip: 3, snow: 0 },
        { max: 21, precip: 0, snow: 0 },
        { max: 13, precip: 0, snow: 0 },
        { max: 18, precip: 1.0, snow: 0 },
      ],
      [
        { max: 3, precip: 10, snow: 0 },
        { max: 14, precip: 0, snow: 0 },
        { max: 18, precip: 3, snow: 0 },
        { max: 21, precip: 0, snow: 0 },
        { max: 23, precip: 0, snow: 0 },
        { max: 18, precip: 0, snow: 0 },
      ],
    ];

    const payload = buildEnsemblePayload(dates, { wn2: wn2Members, 'euro-ifs': ifsMembers });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(JSON.stringify(payload), { status: 200 })),
    );

    const res = await fetchAiEnsembleForecast(42.36, -71.06);
    expect(res).not.toBeNull();

    // Day 0: rain-snow-split
    expect(res!.days[0].scenario?.kind).toBe('rain-snow-split');
    expect(res!.days[0].confidence).toBe('low');
    expect(res!.headline).toContain('Rain/snow boundary split Today');

    // Day 1: track-split
    expect(res!.days[1].scenario?.kind).toBe('track-split');
    expect(res!.days[1].confidence).toBe('low');

    // Day 2: precip model-divergence
    expect(res!.days[2].scenario?.kind).toBe('model-divergence');
    expect(res!.days[2].scenario?.divergence?.metric).toBe('precip');
    expect(res!.days[2].scenario?.divergence?.highLabel).toBe('WeatherNext 2');
    expect(res!.days[2].scenario?.divergence?.lowLabel).toBe('Euro IFS');

    // Day 3: temp model-divergence (>= 4°C diff -> low confidence)
    expect(res!.days[3].scenario?.kind).toBe('model-divergence');
    expect(res!.days[3].scenario?.divergence?.metric).toBe('temp');
    expect(res!.days[3].confidence).toBe('low');

    // Day 4: wide temp spread without scenario -> low confidence
    expect(res!.days[4].scenario).toBeNull();
    expect(res!.days[4].confidence).toBe('low');

    // Day 5: moderate confidence (wetPct = 50% with light precip)
    expect(res!.days[5].scenario).toBeNull();
    expect(res!.days[5].confidence).toBe('moderate');

    // Also test headline variants when track-split, model-divergence, wide-spread, or moderate-only lead
    const trackOnlyPayload = buildEnsemblePayload(dates.slice(0, 2), {
      wn2: wn2Members.map((m) => [m[1], m[1]]),
      'euro-ifs': ifsMembers.map((m) => [m[1], m[1]]),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify(trackOnlyPayload), { status: 200 }),
      ),
    );
    const trackRes = await fetchAiEnsembleForecast(43.0, -72.0);
    expect(trackRes!.headline).toContain('Storm track uncertain Today');

    const divOnlyPayload = buildEnsemblePayload(dates.slice(0, 2), {
      wn2: wn2Members.map((m) => [m[2], m[2]]),
      'euro-ifs': ifsMembers.map((m) => [m[2], m[2]]),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify(divOnlyPayload), { status: 200 }),
      ),
    );
    const divRes = await fetchAiEnsembleForecast(44.0, -73.0);
    expect(divRes!.headline).toContain('WeatherNext 2 & Euro IFS diverge Today');

    const wideOnlyPayload = buildEnsemblePayload(dates.slice(0, 2), {
      wn2: wn2Members.map((m) => [m[4], m[4]]),
      'euro-ifs': ifsMembers.map((m) => [m[4], m[4]]),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify(wideOnlyPayload), { status: 200 }),
      ),
    );
    const wideRes = await fetchAiEnsembleForecast(45.0, -74.0);
    expect(wideRes!.headline).toContain('wider spread by Today');

    const modOnlyPayload = buildEnsemblePayload(dates.slice(0, 2), {
      wn2: wn2Members.map((m) => [m[5], m[5]]),
      'euro-ifs': ifsMembers.map((m) => [m[5], m[5]]),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify(modOnlyPayload), { status: 200 }),
      ),
    );
    const modRes = await fetchAiEnsembleForecast(46.0, -75.0);
    expect(modRes!.headline).toContain('Solid agreement across');
  });

  it('caches ensemble forecasts for 30 minutes, shares concurrent in-flight requests, and evicts LRU entries past 24 coords', async () => {
    const dates = makeDates(3);
    const payload = buildEnsemblePayload(dates, {
      wn2: constantMembers(2, 3, { max: 20, min: 10, precip: 0 }),
    });

    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        calls++;
        return new Response(JSON.stringify(payload), { status: 200 });
      }),
    );

    // Concurrent calls share 1 fetch
    const [a, b] = await Promise.all([
      fetchAiEnsembleForecast(1.11, 2.22),
      fetchAiEnsembleForecast(1.11, 2.22),
    ]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect(getCachedAiEnsemble(1.11, 2.22)).toBe(a);

    // Within 30 min -> cache hit
    vi.advanceTimersByTime(20 * 60 * 1000);
    expect(await fetchAiEnsembleForecast(1.11, 2.22)).toBe(a);
    expect(calls).toBe(1);

    // Past 30 min -> expires and refetches
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(getCachedAiEnsemble(1.11, 2.22)).toBeNull();
    await fetchAiEnsembleForecast(1.11, 2.22);
    expect(calls).toBe(2);

    // Fill > 24 distinct cells to trigger LRU eviction of (1.11, 2.22)
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => fetchAiEnsembleForecast(20 + i * 0.5, 30.0)),
    );
    expect(getCachedAiEnsemble(1.11, 2.22)).toBeNull();
  });

  it('surfaces Days 8–10 splits when Days 1–7 are quiet and formats weekday names for future days', async () => {
    const dates = makeDates(10);
    // Days 0..7 dry & calm; Day 8 has rain-snow-split -> headline uses weekday name (not Today)
    const calm = { max: 18, min: 10, precip: 0, snow: 0, wind: 15 };
    const splitMembers: ModelDayMemberSpec[][] = [
      dates.map((_, idx) => (idx === 8 ? { max: 1, precip: 10, snow: 6 } : calm)),
      dates.map((_, idx) => (idx === 8 ? { max: 3, precip: 10, snow: 0 } : calm)),
    ];
    const payload = buildEnsemblePayload(dates, {
      wn2: splitMembers,
      'euro-ifs': splitMembers,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(JSON.stringify(payload), { status: 200 })),
    );

    const res = await fetchAiEnsembleForecast(55.0, -3.0);
    expect(res).not.toBeNull();
    expect(res!.days[8].scenario?.kind).toBe('rain-snow-split');
    expect(res!.headline).toContain('Rain/snow boundary split');
    expect(res!.headline).not.toContain('Today');
  });

  it('selects consensus or single-model day stats and formats scenario text in Imperial and Metric units', () => {
    const baseQ = { p10: 10, p50: 15, p90: 20, mean: 15 };
    const day: AiEnsembleDay = {
      date: '2026-05-12',
      memberCount: 100,
      wn2MemberCount: 64,
      aifsMemberCount: 36,
      tempMaxC: baseQ,
      tempMinC: { p10: 2, p50: 5, p90: 8, mean: 5 },
      precipMm: { p10: 0, p50: 10, p90: 25, mean: 11 },
      snowCm: { p10: 0, p50: 5, p90: 12, mean: 5.5 },
      windMaxKmh: { p10: 15, p50: 25, p90: 40, mean: 26 },
      wetPct: 70,
      snowPct: 40,
      models: {
        wn2: {
          id: 'wn2',
          label: 'WeatherNext 2',
          shortLabel: 'WeatherNext 2',
          kind: 'ai',
          memberCount: 64,
          weightPct: 55,
          tempMaxC: { p10: 11, p50: 16, p90: 21, mean: 16 },
          tempMinC: { p10: 3, p50: 6, p90: 9, mean: 6 },
          precipMm: { p10: 1, p50: 12, p90: 26, mean: 12 },
          snowCm: { p10: 0, p50: 4, p90: 10, mean: 4 },
          windMaxKmh: { p10: 15, p50: 24, p90: 38, mean: 25 },
          wetPct: 75,
          snowPct: 35,
        },
      },
      wn2: { tempMaxC: 16, tempMinC: 6, precipMm: 12, snowCm: 4 },
      aifs: { tempMaxC: null, tempMinC: null, precipMm: null, snowCm: null },
      confidence: 'low',
      scenario: null,
    };

    expect(selectModelStatsForDay(undefined, 'all')).toBeNull();
    expect(selectModelStatsForDay(day, 'all')?.memberCount).toBe(100);
    expect(selectModelStatsForDay(day, 'wn2')?.memberCount).toBe(64);
    expect(selectModelStatsForDay(day, 'wn2')?.tempMaxC.p50).toBe(16);
    expect(selectModelStatsForDay(day, 'gem')).toBeNull();

    // null scenario
    expect(formatEnsembleScenarioText(day, 'imperial')).toBeNull();

    // rain-snow-split (with dryPct >= 10 and snowClusterMedianCm >= 0.5)
    const rainSnowDay: AiEnsembleDay = {
      ...day,
      scenario: {
        kind: 'rain-snow-split',
        badge: 'Rain/Snow Split',
        summary: 'fallback',
        snowPct: 40,
        rainPct: 45,
        dryPct: 15,
        snowClusterMedianCm: 7.62,
      },
    };
    const rsImp = formatEnsembleScenarioText(rainSnowDay, 'imperial');
    const rsMet = formatEnsembleScenarioText(rainSnowDay, 'metric');
    expect(rsImp).toContain('40% of 100 runs drop snow (~3.0")');
    expect(rsImp).toContain('45% stay rain, and 15% stay dry.');
    expect(rsMet).toContain('(~7.6 cm)');

    // track-split
    const trackDay: AiEnsembleDay = {
      ...day,
      scenario: {
        kind: 'track-split',
        badge: 'Track Split',
        summary: 'fallback',
        wetPct: 55,
        dryPct: 45,
        wetClusterMedianMm: 25.4,
      },
    };
    expect(formatEnsembleScenarioText(trackDay, 'imperial')).toContain(
      '55% of 100 runs bring measurable precip (~1.00"), while 45% keep it dry.',
    );
    expect(formatEnsembleScenarioText(trackDay, 'metric')).toContain('(~25 mm)');

    // model-divergence (precip)
    const precipDivDay: AiEnsembleDay = {
      ...day,
      scenario: {
        kind: 'model-divergence',
        badge: 'Models Split',
        summary: 'fallback',
        divergence: {
          metric: 'precip',
          highLabel: 'Euro IFS',
          highVal: 25.4,
          lowLabel: 'US GFS',
          lowVal: 0.5,
        },
      },
    };
    expect(formatEnsembleScenarioText(precipDivDay, 'imperial')).toContain(
      'Euro IFS median 1.00" vs US GFS <0.05".',
    );
    expect(formatEnsembleScenarioText(precipDivDay, 'metric')).toContain(
      'Euro IFS median 25 mm vs US GFS <1 mm.',
    );

    // model-divergence (temp)
    const tempDivDay: AiEnsembleDay = {
      ...day,
      scenario: {
        kind: 'model-divergence',
        badge: 'Models Split',
        summary: 'fallback',
        divergence: {
          metric: 'temp',
          highLabel: 'WeatherNext 2',
          highVal: 20,
          lowLabel: 'Euro IFS',
          lowVal: 15,
        },
      },
    };
    expect(formatEnsembleScenarioText(tempDivDay, 'imperial')).toContain(
      'WeatherNext 2 high 68°F vs Euro IFS 59°F.',
    );
    expect(formatEnsembleScenarioText(tempDivDay, 'metric')).toContain(
      'WeatherNext 2 high 20°C vs Euro IFS 15°C.',
    );

    // high-confidence falls through to sc.summary
    const highConfDay: AiEnsembleDay = {
      ...day,
      scenario: {
        kind: 'high-confidence',
        badge: 'High Consensus',
        summary: 'Tight agreement across all 100 global Euro, AI & physics runs.',
      },
    };
    expect(formatEnsembleScenarioText(highConfDay, 'imperial')).toBe(
      'Tight agreement across all 100 global Euro, AI & physics runs.',
    );
  });
});
