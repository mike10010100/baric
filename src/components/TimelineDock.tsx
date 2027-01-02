import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Loader2, Pause, Play, RefreshCw, Sparkles } from 'lucide-react';
import { formatUtcTime } from '../providers/registry';
import type { Level2ScanRef } from '../nexrad/s3Client';
import type {
  CompositeMode,
  PaletteId,
  RadarQualityState,
  RadarStation,
  SingleSiteProduct,
  TimelineFrame,
  WindAltitude,
} from '../types/radar';
import { TimelineLegend } from './timeline/TimelineLegend';
import { TimelineStatusPills, type ActiveSuperResInfo } from './timeline/TimelineStatusPills';
import { deriveTimelineViewModel, type TimelineViewModel } from './timeline/timelineModel';

interface TimelineDockProps {
  frames: TimelineFrame[];
  activeIndex: number;
  liveIndex: number;
  futureEnabled: boolean;
  onToggleFuture: () => void;
  isPlaying: boolean;
  readyCount: number;
  radarQuality: RadarQualityState;
  superResInfo?: ActiveSuperResInfo | null;
  speed: number;
  onTogglePlay: () => void;
  onPrimeLoop?: () => void;
  onChangeIndex: (idx: number) => void;
  onCycleSpeed: () => void;
  onRefresh: () => void;
  palette: PaletteId;
  compositeMode: CompositeMode;
  winterPrecip: boolean;
  windEnabled?: boolean;
  windAltitude?: WindAltitude;
  proMode: boolean;
  selectedStation: RadarStation | null;
  selectedMoment: SingleSiteProduct;
  singleSiteTimestampMs: number | null;
  level2Scans: Level2ScanRef[];
  level2ActiveIndex: number;
  level2ReadyIndices: number[];
  level2LoadingScanKey: string | null;
  onChangeLevel2Index: (idx: number) => void;
}

const LOCAL_TIME_FMT = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

function getPlayButtonTitle(
  vm: TimelineViewModel,
  stationId: string | undefined,
  isPlaying: boolean,
  readyCount: number,
  framesLength: number,
  level2ReadyCount: number,
  level2ScansLength: number,
): string {
  if (vm.useLevel2Timeline) {
    if (vm.playDisabled) {
      return `Buffering ${stationId} Level II scans (${level2ReadyCount}/${level2ScansLength})…`;
    }
    if (vm.isBuffering) {
      return `Buffering ${stationId} Level II loop (${level2ReadyCount}/${level2ScansLength})…`;
    }
    return isPlaying
      ? 'Pause Level II polar loop (Space)'
      : `Play ${stationId} 60 FPS Level II loop (Space)`;
  }
  if (vm.isBuffering) return `Buffering radar frames (${readyCount}/${framesLength})…`;
  return isPlaying ? 'Pause (Space)' : 'Play loop (Space)';
}

function getPlayButtonAriaLabel(playDisabled: boolean, isPlaying: boolean): string {
  if (playDisabled) return 'Buffering Level II scans before playback';
  return isPlaying ? 'Pause radar loop' : 'Play radar loop';
}

function getProgressAriaLabel(
  useLevel2Timeline: boolean,
  level2ReadyCount: number,
  level2ScansLength: number,
  radarQuality: RadarQualityState,
): string {
  if (useLevel2Timeline) {
    return `Buffering NEXRAD Level II scans (${level2ReadyCount} of ${level2ScansLength} ready)`;
  }
  return radarQuality === 'loading' ? 'Loading radar tiles' : 'Sharpening radar to 512px HD';
}

function getScrubberValueText(
  vm: TimelineViewModel,
  stationId: string | undefined,
  l2ReadySet: Set<number>,
): string {
  if (vm.useLevel2Timeline && vm.activeL2Scan) {
    const stateLabel = l2ReadySet.has(vm.currentIdx) ? 'buffered' : 'loading';
    return `${stationId} ${vm.activeL2Scan.label} (${stateLabel})`;
  }
  if (vm.activeFrame) {
    return `${vm.activeFrame.label} (${formatUtcTime(vm.activeFrame.timestampMs)})`;
  }
  return 'Live';
}

function renderPlayIcon(showPlaySpinner: boolean, isPlaying: boolean) {
  if (showPlaySpinner) return <Loader2 size={16} className="spin" aria-hidden="true" />;
  if (isPlaying) return <Pause size={16} aria-hidden="true" />;
  return <Play size={16} aria-hidden="true" />;
}

function TimelineFrameTicks(props: {
  useLevel2Timeline: boolean;
  level2Scans: Level2ScanRef[];
  l2ReadySet: Set<number>;
  level2LoadingScanKey: string | null;
  currentIdx: number;
  frames: TimelineFrame[];
  activeIndex: number;
  futureEnabled: boolean;
  liveIndex: number;
}) {
  const {
    useLevel2Timeline,
    level2Scans,
    l2ReadySet,
    level2LoadingScanKey,
    currentIdx,
    frames,
    activeIndex,
    futureEnabled,
    liveIndex,
  } = props;

  if (useLevel2Timeline) {
    return (
      <>
        {level2Scans.map((sc, idx) => {
          const statusClass = l2ReadySet.has(idx)
            ? 'is-ready'
            : level2LoadingScanKey === sc.key
              ? 'is-loading'
              : 'is-pending';
          return (
            <span
              key={sc.key}
              className={`frame-tick is-l2-dot ${statusClass} ${idx === currentIdx ? 'is-active' : ''}`}
            />
          );
        })}
      </>
    );
  }

  return (
    <>
      {frames.map((f, idx) => (
        <span
          key={f.id}
          className={`frame-tick ${idx === activeIndex ? 'is-active' : ''} ${
            futureEnabled && idx === liveIndex ? 'is-now-divider' : ''
          } ${f.kind !== 'observed' ? 'is-forecast' : ''}`}
        />
      ))}
    </>
  );
}

export function TimelineDock(props: TimelineDockProps) {
  const {
    frames,
    activeIndex,
    liveIndex,
    futureEnabled,
    onToggleFuture,
    isPlaying,
    readyCount,
    radarQuality,
    superResInfo,
    speed,
    onTogglePlay,
    onPrimeLoop,
    onChangeIndex,
    onCycleSpeed,
    onRefresh,
    palette,
    compositeMode,
    winterPrecip,
    windEnabled = false,
    windAltitude = '10m',
    proMode,
    selectedStation,
    selectedMoment,
    singleSiteTimestampMs,
    level2Scans,
    level2ActiveIndex,
    level2ReadyIndices,
    level2LoadingScanKey,
    onChangeLevel2Index,
  } = props;

  const sliderRef = useRef<HTMLInputElement | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const vm = deriveTimelineViewModel(
    {
      frames,
      activeIndex,
      liveIndex,
      futureEnabled,
      isPlaying,
      readyCount,
      radarQuality,
      compositeMode,
      winterPrecip,
      windEnabled,
      windAltitude,
      proMode,
      selectedStation,
      selectedMoment,
      singleSiteTimestampMs,
      level2Scans,
      level2ActiveIndex,
      level2ReadyIndices,
      level2LoadingScanKey,
    },
    nowMs,
  );

  const l2ReadySet = useMemo(() => new Set(level2ReadyIndices), [level2ReadyIndices]);

  useEffect(() => {
    const el = sliderRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '0');
    el.style.setProperty('--attr-max', String(Math.max(1, vm.maxIdx)));
    el.style.setProperty('--control-value', String(vm.currentIdx));
  }, [vm.currentIdx, vm.maxIdx]);

  const handleSelectIdx = (nextIdx: number) => {
    if (vm.useLevel2Timeline) {
      onChangeLevel2Index(nextIdx);
    } else {
      onChangeIndex(nextIdx);
    }
  };

  const showPlaySpinner =
    vm.isBuffering && (vm.useLevel2Timeline ? level2ReadyIndices.length < 2 : readyCount < 3);
  const prevIdx = vm.currentIdx <= 0 ? vm.maxIdx : vm.currentIdx - 1;
  const nextIdx = vm.currentIdx >= vm.maxIdx ? 0 : vm.currentIdx + 1;

  return (
    <section
      className={`timeline-dock glass-surface ${vm.isForecastFrame ? 'is-forecast-active' : ''}`}
      aria-label="Radar playback timeline"
    >
      <div
        className={`dock-progress-track ${vm.showResolutionShimmer ? 'is-active' : ''}`}
        role="progressbar"
        aria-hidden={!vm.showResolutionShimmer}
        aria-label={getProgressAriaLabel(
          vm.useLevel2Timeline,
          level2ReadyIndices.length,
          level2Scans.length,
          radarQuality,
        )}
      >
        <div className="dock-progress-shimmer" />
      </div>

      <div className="timeline-row">
        {/* Playback controls */}
        <div className="playback-controls" onPointerEnter={onPrimeLoop} onFocus={onPrimeLoop}>
          <button
            type="button"
            className="play-btn"
            disabled={vm.playDisabled}
            onClick={onTogglePlay}
            aria-label={getPlayButtonAriaLabel(vm.playDisabled, isPlaying)}
            title={getPlayButtonTitle(
              vm,
              selectedStation?.id,
              isPlaying,
              readyCount,
              frames.length,
              level2ReadyIndices.length,
              level2Scans.length,
            )}
          >
            {renderPlayIcon(showPlaySpinner, isPlaying)}
          </button>

          <button
            type="button"
            className="icon-mini-btn"
            onClick={() => handleSelectIdx(prevIdx)}
            aria-label={vm.useLevel2Timeline ? 'Previous Level II scan' : 'Previous radar frame'}
            title="Step back (←)"
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-mini-btn"
            onClick={() => handleSelectIdx(nextIdx)}
            aria-label={vm.useLevel2Timeline ? 'Next Level II scan' : 'Next radar frame'}
            title="Step forward (→)"
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>

        {/* Native accessible range scrubber */}
        <div className="scrubber-wrap" onPointerEnter={onPrimeLoop} onFocus={onPrimeLoop}>
          <input
            ref={sliderRef}
            id="baric-timeline-scrubber"
            name="radar-timeline"
            type="range"
            className="baric-range timeline-range"
            min={0}
            max={vm.maxIdx}
            step={1}
            value={vm.currentIdx}
            aria-label={
              vm.useLevel2Timeline
                ? `${selectedStation?.id} NEXRAD Level II scan scrubber`
                : 'Radar time scrubber'
            }
            aria-valuetext={getScrubberValueText(vm, selectedStation?.id, l2ReadySet)}
            onChange={(e) => handleSelectIdx(Number(e.target.value))}
          />
          <div className="frame-ticks" aria-hidden="true">
            <TimelineFrameTicks
              useLevel2Timeline={vm.useLevel2Timeline}
              level2Scans={level2Scans}
              l2ReadySet={l2ReadySet}
              level2LoadingScanKey={level2LoadingScanKey}
              currentIdx={vm.currentIdx}
              frames={frames}
              activeIndex={activeIndex}
              futureEnabled={futureEnabled}
              liveIndex={liveIndex}
            />
          </div>
          {vm.nowMarkerPct !== null && (
            <span
              className="timeline-now-tag"
              style={{ left: `${vm.nowMarkerPct}%` }}
              aria-hidden="true"
            >
              NOW
            </span>
          )}
        </div>

        {/* Timestamp, status pills, Future Radar toggle & speed */}
        <div className="time-meta">
          <div className="time-info-stack">
            <div className="time-readout">
              <span className="time-local">{LOCAL_TIME_FMT.format(new Date(vm.displayTs))}</span>
              <span className="time-utc">{formatUtcTime(vm.displayTs)}</span>
            </div>
            <TimelineStatusPills
              vm={vm}
              framesCount={frames.length}
              readyCount={readyCount}
              radarQuality={radarQuality}
              superResInfo={superResInfo}
              level2Scans={level2Scans}
              level2ReadyCount={level2ReadyIndices.length}
              onJumpLive={() => handleSelectIdx(vm.targetLiveIdx)}
            />
          </div>
          <div className="timeline-action-group">
            {!vm.isSingleWsr && (
              <button
                type="button"
                className={`future-btn ${futureEnabled ? 'is-on' : ''}`}
                onClick={onToggleFuture}
                aria-pressed={futureEnabled}
                title="Toggle Future Radar (+15m–45m Optical-Flow Nowcast + 1h–6h NOAA HRRR Forecast) (F)"
              >
                <Sparkles size={11} aria-hidden="true" />
                <span>+6h</span>
              </button>
            )}
            <button
              type="button"
              className="speed-btn"
              onClick={onCycleSpeed}
              title="Change playback speed"
              aria-label={`Playback speed ${speed}×`}
            >
              {speed}×
            </button>
            <button
              type="button"
              className="icon-mini-btn timeline-refresh-btn"
              onClick={onRefresh}
              title="Sync and refresh live radar timestamps"
              aria-label="Sync and refresh radar feed"
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span className="show-mobile-lbl">Sync</span>
            </button>
          </div>
        </div>
      </div>

      {/* Adaptive Color Legend */}
      <TimelineLegend
        isSingleWsr={vm.isSingleWsr}
        selectedMoment={selectedMoment}
        palette={palette}
        compositeMode={compositeMode}
        showWinterLegend={vm.showWinterLegend}
        showWindShearLegend={vm.showWindShearLegend}
      />
    </section>
  );
}
