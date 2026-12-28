import { useMemo, useState } from 'react';
import { ChevronDown, CloudRain, Loader2, Snowflake, Sparkles } from 'lucide-react';
import {
  ENSEMBLE_MODEL_SPECS,
  formatEnsembleScenarioText,
  selectModelStatsForDay,
  type EnsembleModelSpec,
  type SelectedModelDayStats,
} from '../../providers/aiEnsemble';
import { describeWmoCode, groupHourlyByDate } from '../../providers/weather';
import { handleRadioGroupKeyDown } from '../../utils/a11y';
import type {
  AiEnsembleDay,
  AiEnsembleForecast,
  DailyForecastPoint,
  EnsembleModelDaySummary,
  EnsembleModelFilter,
  HourlyForecastPoint,
  NwsForecastPeriod,
  PointWeather,
  UnitPreferences,
} from '../../types/radar';
import { HourlyDetailCard, InteractiveHourlyBars } from './HourlyDetailCard';
import {
  computePeakHourInfo,
  findClosestHourlyIdx,
  fmtLiquid,
  fmtSnow,
  fmtTemp,
  fmtWind,
  formatDayHeading,
  matchNwsPeriodsForDate,
  type TenDayRange,
} from './locationFormatters';

interface LocationEnsembleTabProps {
  weather: PointWeather;
  units: UnitPreferences;
  ensemble: AiEnsembleForecast | null;
  ensembleLoading: boolean;
  ensembleFailed: boolean;
  extendedHourly: HourlyForecastPoint[] | null;
  extendedHourlyLoading: boolean;
  targetTimeMs?: number | null;
  modelFilter: EnsembleModelFilter;
  onChangeModelFilter: (filter: EnsembleModelFilter) => void;
  tenDayRange: TenDayRange;
  expandedDayDate: string | null;
  onToggleDay: (date: string) => void;
}

function getSplitBadgeSubtext(splitBadge: NonNullable<AiEnsembleDay['scenario']>): string {
  if (splitBadge.kind === 'rain-snow-split') {
    return `${splitBadge.snowPct}% snow · ${splitBadge.rainPct}% rain`;
  }
  if (splitBadge.kind === 'track-split') {
    return `${splitBadge.wetPct}% wet · ${splitBadge.dryPct}% dry`;
  }
  if (splitBadge.divergence) {
    return `${splitBadge.divergence.highLabel} vs ${splitBadge.divergence.lowLabel}`;
  }
  return 'Tap to compare models';
}

function getConfidenceLabel(confidence: AiEnsembleDay['confidence']): string {
  if (confidence === 'high') return 'High Confidence';
  if (confidence === 'moderate') return 'Moderate Spread';
  return 'High Uncertainty';
}

function clampPct(val: number): number {
  return Math.max(0, Math.min(100, val));
}

function computeBarPercents(
  day: DailyForecastPoint,
  sel: SelectedModelDayStats | null,
  tenDayRange: TenDayRange,
  idx: number,
  modelFilter: EnsembleModelFilter,
) {
  const anchorLocalToday = idx === 0 && modelFilter === 'all';
  const lowC = sel && !anchorLocalToday ? sel.tempMinC.p50 : day.tempMinC;
  const highC = sel && !anchorLocalToday ? sel.tempMaxC.p50 : day.tempMaxC;
  const barLeftPct = clampPct(((lowC - tenDayRange.minC) / tenDayRange.spanC) * 100);
  const barRightPct = Math.max(
    barLeftPct + 4,
    clampPct(((highC - tenDayRange.minC) / tenDayRange.spanC) * 100),
  );
  const p10LeftPct = sel
    ? Math.min(
        barLeftPct,
        clampPct(((sel.tempMinC.p10 - tenDayRange.minC) / tenDayRange.spanC) * 100),
      )
    : barLeftPct;
  const p90RightPct = sel
    ? Math.max(
        barRightPct,
        clampPct(((sel.tempMaxC.p90 - tenDayRange.minC) / tenDayRange.spanC) * 100),
      )
    : barRightPct;
  return { lowC, highC, barLeftPct, barRightPct, p10LeftPct, p90RightPct };
}

function EnsembleModelCompareList(props: {
  availableModels: EnsembleModelDaySummary[];
  modelFilter: EnsembleModelFilter;
  shortDay: string;
  units: UnitPreferences;
}) {
  const { availableModels, modelFilter, shortDay, units } = props;
  if (availableModels.length === 0) return null;

  return (
    <div className="ai-model-compare">
      {availableModels.map((m) => {
        const precipText =
          m.precipMm.p50 >= 0.3 ? ` · ${fmtLiquid(m.precipMm.p50, units)}` : ' · Dry';
        const snowText = m.snowCm.p50 >= 0.5 ? ` (${fmtSnow(m.snowCm.p50, units)}❄)` : '';
        return (
          <div
            key={m.id}
            className={`ai-model-row ${modelFilter === m.id ? 'is-selected' : ''}`}
            title={`${m.label}: ${m.memberCount} ensemble members · ${m.weightPct}% skill weight on ${shortDay}`}
          >
            <span className="ai-model-name">
              <span>{m.label}</span>
              <span className={`ai-model-kind is-${m.kind}`}>
                {m.kind === 'ai' ? 'AI' : 'PHYS'}
              </span>
              <span className="ai-model-cnt">
                {modelFilter === 'all' ? `${m.weightPct}%` : `(${m.memberCount})`}
              </span>
            </span>
            <span className="ai-model-nums">
              {fmtTemp(m.tempMaxC.p50, units)} / {fmtTemp(m.tempMinC.p50, units)}
              {precipText}
              {snowText}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function DayHourlyDrilldown(props: {
  dayDate: string;
  dayIdx: number;
  dayHeading: string;
  dayHours: HourlyForecastPoint[];
  targetTimeMs?: number | null;
  loading: boolean;
  units: UnitPreferences;
}) {
  const { dayDate, dayIdx, dayHeading, dayHours, targetTimeMs = null, loading, units } = props;
  const selectionKey = `${dayDate}:${targetTimeMs ?? 'none'}`;
  const defaultIdx = useMemo(
    () => findClosestHourlyIdx(dayHours, targetTimeMs),
    [dayHours, targetTimeMs],
  );
  const [selectedState, setSelectedState] = useState<{ key: string; idx: number | null }>({
    key: '',
    idx: null,
  });
  const selectedIdx = selectedState.key === selectionKey ? selectedState.idx : defaultIdx;
  const peakInfo = useMemo(() => computePeakHourInfo(dayHours), [dayHours]);

  if (dayIdx >= 7) {
    return (
      <p className="day-hourly-note">
        Hour-by-hour drill-down covers Days 1–7 · 6-model ensemble spread shown below.
      </p>
    );
  }
  if (loading && dayHours.length === 0) {
    return (
      <div className="day-hourly-loading">
        <Loader2 size={12} className="spin" aria-hidden="true" />
        <span>Loading hour-by-hour forecast for {dayHeading}…</span>
      </div>
    );
  }
  if (dayHours.length === 0) return null;

  const selectedHour =
    selectedIdx !== null && selectedIdx >= 0 && selectedIdx < dayHours.length
      ? dayHours[selectedIdx]
      : null;

  return (
    <div className="day-hourly-block">
      <div className="day-hourly-head">
        <span className="day-hourly-lbl">Hour-by-Hour ({dayHeading})</span>
        <span className="day-hourly-sub">Tap any hour</span>
      </div>
      <InteractiveHourlyBars
        hours={dayHours}
        selectedIdx={selectedIdx}
        peakIdx={peakInfo?.idx ?? -1}
        units={units}
        ariaLabel={`Hourly forecast for ${dayHeading}`}
        showNowAtZero={false}
        compact
        onSelectHour={(idx) =>
          setSelectedState({ key: selectionKey, idx: selectedIdx === idx ? null : idx })
        }
      />
      {selectedHour && (
        <HourlyDetailCard
          hour={selectedHour}
          dayPrefix={dayHeading}
          units={units}
          onClose={() => setSelectedState({ key: selectionKey, idx: null })}
        />
      )}
    </div>
  );
}

function EnsembleDayDetail(props: {
  day: DailyForecastPoint;
  dayIdx: number;
  ai: AiEnsembleDay | undefined;
  sel: SelectedModelDayStats | null;
  splitBadge: AiEnsembleDay['scenario'] | null;
  modelFilter: EnsembleModelFilter;
  shortDay: string;
  daySub: string;
  dayHours: HourlyForecastPoint[];
  targetTimeMs?: number | null;
  extendedHourlyLoading: boolean;
  nwsDayPeriods: NwsForecastPeriod[];
  units: UnitPreferences;
}) {
  const {
    day,
    dayIdx,
    ai,
    sel,
    splitBadge,
    modelFilter,
    shortDay,
    daySub,
    dayHours,
    targetTimeMs,
    extendedHourlyLoading,
    nwsDayPeriods,
    units,
  } = props;
  const scenarioText = ai ? formatEnsembleScenarioText(ai, units) : null;
  const dayHeading = daySub ? `${shortDay}, ${daySub}` : shortDay;
  const availableModels = ai
    ? ENSEMBLE_MODEL_SPECS.map((spec) => ai.models[spec.id]).filter(
        (m): m is EnsembleModelDaySummary => Boolean(m && m.memberCount > 0),
      )
    : [];

  return (
    <div className="five-day-detail">
      <div className="five-day-detail-top">
        <span className="five-day-cond-text">
          {describeWmoCode(day.weatherCode)} · Wind up to{' '}
          {fmtWind(sel ? sel.windMaxKmh.p50 : day.windMaxKmh, units)}
        </span>
        {ai && (
          <span className={`ai-conf-pill is-${ai.confidence}`}>
            {getConfidenceLabel(ai.confidence)}
          </span>
        )}
      </div>

      <DayHourlyDrilldown
        dayDate={day.date}
        dayIdx={dayIdx}
        dayHeading={dayHeading}
        dayHours={dayHours}
        targetTimeMs={targetTimeMs}
        loading={extendedHourlyLoading}
        units={units}
      />

      {scenarioText && (
        <p className={`ai-scenario-callout ${splitBadge ? `is-${splitBadge.kind}` : ''}`}>
          {scenarioText}
        </p>
      )}

      {ai && (
        <>
          {sel && (
            <div className="ai-spread-grid">
              <div className="ai-spread-box">
                <span className="ai-spread-lbl">High (p10–p90)</span>
                <strong className="ai-spread-val">
                  {fmtTemp(sel.tempMaxC.p10, units)} – {fmtTemp(sel.tempMaxC.p90, units)}
                </strong>
              </div>
              <div className="ai-spread-box">
                <span className="ai-spread-lbl">Low (p10–p90)</span>
                <strong className="ai-spread-val">
                  {fmtTemp(sel.tempMinC.p10, units)} – {fmtTemp(sel.tempMinC.p90, units)}
                </strong>
              </div>
              <div className="ai-spread-box">
                <span className="ai-spread-lbl">Precip (p10–p90)</span>
                <strong className="ai-spread-val">
                  {fmtLiquid(sel.precipMm.p10, units)} – {fmtLiquid(sel.precipMm.p90, units)}
                </strong>
              </div>
              <div className="ai-spread-box">
                <span className="ai-spread-lbl">Snow Chance</span>
                <strong className="ai-spread-val">
                  {sel.snowPct > 0
                    ? `${sel.snowPct}% (p90 ${fmtSnow(sel.snowCm.p90, units)})`
                    : '0%'}
                </strong>
              </div>
            </div>
          )}

          <EnsembleModelCompareList
            availableModels={availableModels}
            modelFilter={modelFilter}
            shortDay={shortDay}
            units={units}
          />
        </>
      )}

      {nwsDayPeriods.length > 0 && (
        <div className="five-day-nws-box">
          {nwsDayPeriods.map((p) => (
            <div key={p.name} className="five-day-nws-period">
              <strong>NWS {p.name}:</strong> {p.detailedForecast}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EnsembleDayPrecipCol(props: {
  modelUnavailableForDay: boolean;
  activeModelSpec: EnsembleModelSpec | null;
  precipPct: number;
  snowFlag: boolean;
  weatherCode: number;
}) {
  const { modelUnavailableForDay, activeModelSpec, precipPct, snowFlag, weatherCode } = props;
  if (modelUnavailableForDay) {
    return <span className="five-day-dry-label">{activeModelSpec?.shortLabel ?? 'Model'} 7d</span>;
  }
  if (precipPct >= 15) {
    return (
      <span className={`five-day-precip-pill ${snowFlag ? 'is-snow' : 'is-rain'}`}>
        {snowFlag ? (
          <Snowflake size={11} aria-hidden="true" />
        ) : (
          <CloudRain size={11} aria-hidden="true" />
        )}
        <span>{Math.round(precipPct)}%</span>
      </span>
    );
  }
  return (
    <span className="five-day-dry-label">
      {describeWmoCode(weatherCode).replace('Mainly ', '')}
    </span>
  );
}

function EnsembleDayRow(props: {
  day: DailyForecastPoint;
  idx: number;
  ai: AiEnsembleDay | undefined;
  isOpen: boolean;
  tenDayRange: TenDayRange;
  modelFilter: EnsembleModelFilter;
  activeModelSpec: EnsembleModelSpec | null;
  dayHours: HourlyForecastPoint[];
  targetTimeMs?: number | null;
  extendedHourlyLoading: boolean;
  nwsDayPeriods: NwsForecastPeriod[];
  units: UnitPreferences;
  onToggleDay: () => void;
}) {
  const {
    day,
    idx,
    ai,
    isOpen,
    tenDayRange,
    modelFilter,
    activeModelSpec,
    dayHours,
    targetTimeMs,
    extendedHourlyLoading,
    nwsDayPeriods,
    units,
    onToggleDay,
  } = props;

  const sel = selectModelStatsForDay(ai, modelFilter);
  const modelUnavailableForDay = Boolean(ai && modelFilter !== 'all' && !sel);
  const { short, sub } = formatDayHeading(day.date, idx);
  const { lowC, highC, barLeftPct, barRightPct, p10LeftPct, p90RightPct } = computeBarPercents(
    day,
    sel,
    tenDayRange,
    idx,
    modelFilter,
  );

  const precipPct = sel
    ? modelFilter === 'all'
      ? Math.max(day.precipProbMax, sel.wetPct)
      : sel.wetPct
    : day.precipProbMax;
  const snowFlag = sel ? sel.snowPct >= 20 : day.snowfallSumCm >= 0.3;
  const splitBadge =
    modelFilter === 'all' && ai?.scenario && ai.scenario.kind !== 'high-confidence'
      ? ai.scenario
      : null;

  const itemClasses = [
    'five-day-item',
    isOpen ? 'is-open' : '',
    splitBadge ? `has-${splitBadge.kind}` : '',
    modelUnavailableForDay ? 'is-model-ended' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const trackTitle = sel
    ? `p10–p90 spread (${sel.memberCount} runs): Low ${fmtTemp(sel.tempMinC.p10, units)}–${fmtTemp(sel.tempMinC.p90, units)}, High ${fmtTemp(sel.tempMaxC.p10, units)}–${fmtTemp(sel.tempMaxC.p90, units)}`
    : undefined;

  return (
    <div className={itemClasses}>
      <button
        type="button"
        className="five-day-row-btn"
        aria-expanded={isOpen}
        onClick={onToggleDay}
      >
        <div className="five-day-name-col">
          <span className="five-day-weekday">{short}</span>
          <span className="five-day-date">{sub}</span>
        </div>

        <div className="five-day-precip-col">
          <EnsembleDayPrecipCol
            modelUnavailableForDay={modelUnavailableForDay}
            activeModelSpec={activeModelSpec}
            precipPct={precipPct}
            snowFlag={snowFlag}
            weatherCode={day.weatherCode}
          />
        </div>

        <div className="five-day-temp-col">
          <span className="five-day-low">{fmtTemp(lowC, units)}</span>
          <div className="five-day-range-track" aria-hidden="true" title={trackTitle}>
            {sel && (
              <span
                className="five-day-range-whisker"
                style={{
                  left: `${p10LeftPct.toFixed(1)}%`,
                  width: `${Math.max(4, p90RightPct - p10LeftPct).toFixed(1)}%`,
                }}
              />
            )}
            <span
              className="five-day-range-core"
              style={{
                left: `${barLeftPct.toFixed(1)}%`,
                width: `${Math.max(6, barRightPct - barLeftPct).toFixed(1)}%`,
              }}
            />
          </div>
          <span className="five-day-high">{fmtTemp(highC, units)}</span>
        </div>

        <ChevronDown
          size={14}
          className={`five-day-chevron ${isOpen ? 'is-rotated' : ''}`}
          aria-hidden="true"
        />
      </button>

      {splitBadge && !isOpen && (
        <div className="five-day-inline-alert">
          <span className={`ai-split-tag is-${splitBadge.kind}`}>{splitBadge.badge}</span>
          <span className="five-day-inline-sub">{getSplitBadgeSubtext(splitBadge)}</span>
        </div>
      )}

      {isOpen && (
        <EnsembleDayDetail
          day={day}
          dayIdx={idx}
          ai={ai}
          sel={sel}
          splitBadge={splitBadge}
          modelFilter={modelFilter}
          shortDay={short}
          daySub={sub}
          dayHours={dayHours}
          targetTimeMs={targetTimeMs}
          extendedHourlyLoading={extendedHourlyLoading}
          nwsDayPeriods={nwsDayPeriods}
          units={units}
        />
      )}
    </div>
  );
}

function EnsembleBannerBody(props: {
  ensemble: AiEnsembleForecast | null;
  ensembleLoading: boolean;
  ensembleFailed: boolean;
  modelFilter: EnsembleModelFilter;
  activeModelSpec: EnsembleModelSpec | null;
  onChangeModelFilter: (filter: EnsembleModelFilter) => void;
}) {
  const {
    ensemble,
    ensembleLoading,
    ensembleFailed,
    modelFilter,
    activeModelSpec,
    onChangeModelFilter,
  } = props;

  if (ensembleLoading) {
    return (
      <div className="ai-consensus-loading">
        <Loader2 size={13} className="spin" aria-hidden="true" />
        <span>Analyzing 258 Euro IFS/AIFS, WeatherNext 2, GFS, ICON &amp; GEM runs…</span>
      </div>
    );
  }

  if (!ensemble) {
    return (
      <p className="ai-consensus-headline is-muted">
        {ensembleFailed
          ? 'Showing 10-day forecast (multi-model ensemble temporarily unavailable).'
          : 'Loading Euro IFS, Euro AIFS, WeatherNext 2, GFS, ICON & GEM spread…'}
      </p>
    );
  }

  const subtitle = activeModelSpec
    ? `Showing 10-day ${activeModelSpec.label} median & p10–p90 spread${
        activeModelSpec.id === 'icon' ? ' (DWD ICON runs through Day 7).' : '.'
      }`
    : ensemble.headline;

  return (
    <>
      <p className="ai-consensus-headline">{subtitle}</p>
      <div
        className="model-filter-bar"
        role="radiogroup"
        tabIndex={-1}
        aria-label="Forecast ensemble model filter"
        onKeyDown={handleRadioGroupKeyDown}
      >
        <button
          type="button"
          role="radio"
          aria-checked={modelFilter === 'all'}
          className={`model-filter-pill ${modelFilter === 'all' ? 'is-active' : ''}`}
          onClick={() => onChangeModelFilter('all')}
        >
          <span>All</span>
          <span className="model-pill-cnt">{ensemble.totalMembers}</span>
        </button>
        {ENSEMBLE_MODEL_SPECS.map((spec) => {
          const cnt = ensemble.modelCounts[spec.id] ?? 0;
          if (cnt === 0) return null;
          return (
            <button
              key={spec.id}
              type="button"
              role="radio"
              aria-checked={modelFilter === spec.id}
              className={`model-filter-pill ${modelFilter === spec.id ? 'is-active' : ''}`}
              title={`${spec.label} (${cnt} ${spec.kind === 'ai' ? 'AI' : 'physics'} ensemble members)`}
              onClick={() => onChangeModelFilter(spec.id)}
            >
              <span>{spec.shortLabel}</span>
              <span className="model-pill-cnt">{cnt}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function EnsembleConsensusBanner(props: {
  ensemble: AiEnsembleForecast | null;
  ensembleLoading: boolean;
  ensembleFailed: boolean;
  modelFilter: EnsembleModelFilter;
  activeModelSpec: EnsembleModelSpec | null;
  onChangeModelFilter: (filter: EnsembleModelFilter) => void;
}) {
  const {
    ensemble,
    ensembleLoading,
    ensembleFailed,
    modelFilter,
    activeModelSpec,
    onChangeModelFilter,
  } = props;

  const headingText =
    activeModelSpec && ensemble
      ? `${activeModelSpec.label} (${ensemble.modelCounts[activeModelSpec.id] ?? 0} runs)`
      : ensemble
        ? `Skill-Weighted · ${ensemble.totalMembers} Runs`
        : 'Global Multi-Model Ensemble';

  const chipLabel = activeModelSpec
    ? activeModelSpec.kind === 'ai'
      ? 'AI Model'
      : 'Physics'
    : ensemble
      ? `${ensemble.modelCount} Global Models`
      : null;

  return (
    <div className="ai-consensus-card" aria-live="polite">
      <div className="ai-consensus-head">
        <span className="ai-consensus-title">
          <Sparkles size={13} className="accent" aria-hidden="true" />
          <span>{headingText}</span>
        </span>
        {ensemble && chipLabel && (
          <span
            className="ai-model-chip"
            title={
              activeModelSpec
                ? undefined
                : 'Lead-time skill weighted globally: balanced AI + physics Days 1–3, ramping to ~91% WeatherNext 2 + Euro AIFS/IFS by Days 7–10'
            }
          >
            {chipLabel}
          </span>
        )}
      </div>
      <EnsembleBannerBody
        ensemble={ensemble}
        ensembleLoading={ensembleLoading}
        ensembleFailed={ensembleFailed}
        modelFilter={modelFilter}
        activeModelSpec={activeModelSpec}
        onChangeModelFilter={onChangeModelFilter}
      />
    </div>
  );
}

export function LocationEnsembleTab(props: LocationEnsembleTabProps) {
  const {
    weather,
    units,
    ensemble,
    ensembleLoading,
    ensembleFailed,
    extendedHourly,
    extendedHourlyLoading,
    targetTimeMs = null,
    modelFilter,
    onChangeModelFilter,
    tenDayRange,
    expandedDayDate,
    onToggleDay,
  } = props;

  const activeModelSpec =
    modelFilter === 'all' ? null : (ENSEMBLE_MODEL_SPECS.find((m) => m.id === modelFilter) ?? null);

  const hourlyByDate = useMemo(
    () => groupHourlyByDate(extendedHourly ?? weather.hourly),
    [extendedHourly, weather.hourly],
  );

  return (
    <div className="drawer-tab-content">
      <EnsembleConsensusBanner
        ensemble={ensemble}
        ensembleLoading={ensembleLoading}
        ensembleFailed={ensembleFailed}
        modelFilter={modelFilter}
        activeModelSpec={activeModelSpec}
        onChangeModelFilter={onChangeModelFilter}
      />

      {weather.daily && weather.daily.length > 0 ? (
        <div className="five-day-list">
          {weather.daily.map((day, idx) => (
            <EnsembleDayRow
              key={day.date}
              day={day}
              idx={idx}
              ai={tenDayRange.ensByDate.get(day.date)}
              isOpen={expandedDayDate === day.date}
              tenDayRange={tenDayRange}
              modelFilter={modelFilter}
              activeModelSpec={activeModelSpec}
              dayHours={hourlyByDate.get(day.date) ?? []}
              targetTimeMs={targetTimeMs}
              extendedHourlyLoading={extendedHourlyLoading}
              nwsDayPeriods={matchNwsPeriodsForDate(weather.nwsPeriods, day.date)}
              units={units}
              onToggleDay={() => onToggleDay(day.date)}
            />
          ))}
        </div>
      ) : (
        <div className="alert-empty-box">
          <p>10-day forecast unavailable for this point.</p>
        </div>
      )}

      <p className="ai-attribution-note">
        Lead-time skill weighted globally: WeatherNext 2 (64) · ECMWF IFS (51) &amp; AIFS (51) · DWD
        ICON (40) · NOAA GEFS (31) · ECCC GEM (21) via Open-Meteo
        {weather.nwsPeriods && weather.nwsPeriods.length > 0 ? ' · Official NWS text' : ''}.
      </p>
    </div>
  );
}
