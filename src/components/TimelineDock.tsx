import { useEffect, useRef } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RefreshCw,
} from 'lucide-react';
import {
  RADAR_PALETTES,
  buildGradientCss,
  getMomentColorSpec,
} from '../data/palettes';
import { formatUtcTime } from '../providers/registry';
import type {
  CompositeMode,
  PaletteId,
  RadarQualityState,
  RadarStation,
  SingleSiteProduct,
  TimelineFrame,
} from '../types/radar';

interface TimelineDockProps {
  frames: TimelineFrame[];
  activeIndex: number;
  isPlaying: boolean;
  readyCount: number;
  radarQuality: RadarQualityState;
  speed: number;
  onTogglePlay: () => void;
  onChangeIndex: (idx: number) => void;
  onCycleSpeed: () => void;
  onRefresh: () => void;
  palette: PaletteId;
  compositeMode: CompositeMode;
  proMode: boolean;
  selectedStation: RadarStation | null;
  selectedMoment: SingleSiteProduct;
  singleSiteTimestampMs: number | null;
}

export function TimelineDock(props: TimelineDockProps) {
  const {
    frames,
    activeIndex,
    isPlaying,
    readyCount,
    radarQuality,
    speed,
    onTogglePlay,
    onChangeIndex,
    onCycleSpeed,
    onRefresh,
    palette,
    compositeMode,
    proMode,
    selectedStation,
    selectedMoment,
    singleSiteTimestampMs,
  } = props;

  const sliderRef = useRef<HTMLInputElement | null>(null);
  const maxIdx = Math.max(0, frames.length - 1);
  const activeFrame = frames[activeIndex];

  useEffect(() => {
    const el = sliderRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '0');
    el.style.setProperty('--attr-max', String(Math.max(1, maxIdx)));
    el.style.setProperty('--control-value', String(activeIndex));
  }, [activeIndex, maxIdx]);

  const isSingleWsr =
    proMode && selectedStation !== null && selectedStation.stationType === 'WSR-88D';
  const momentSpec = isSingleWsr
    ? getMomentColorSpec(selectedMoment, palette)
    : null;
  const paletteMeta = RADAR_PALETTES[palette];
  const displayTs =
    isSingleWsr && singleSiteTimestampMs
      ? singleSiteTimestampMs
      : activeFrame?.timestampMs ?? Date.now();

  const minsDelta = Math.max(0, Math.round((Date.now() - displayTs) / 60000));
  const isBuffering = isPlaying && frames.length > 1 && readyCount < frames.length;
  const showResolutionShimmer =
    !isSingleWsr &&
    !isPlaying &&
    (radarQuality === 'loading' || radarQuality === 'sharpening');

  return (
    <section className="timeline-dock glass-surface" aria-label="Radar playback timeline">
      <div
        className={`dock-progress-track ${showResolutionShimmer ? 'is-active' : ''}`}
        role="progressbar"
        aria-hidden={!showResolutionShimmer}
        aria-label={
          radarQuality === 'loading'
            ? 'Loading radar tiles'
            : 'Sharpening radar to 512px HD'
        }
      >
        <div className="dock-progress-shimmer" />
      </div>
      <div className="timeline-row">
        {/* Playback controls */}
        <div className="playback-controls">
          <button
            type="button"
            className="play-btn"
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause radar loop' : 'Play radar loop'}
            title={
              isBuffering
                ? `Buffering radar frames (${readyCount}/${frames.length})…`
                : isPlaying
                  ? 'Pause (Space)'
                  : 'Play loop (Space)'
            }
          >
            {isBuffering && readyCount < 3 ? (
              <Loader2 size={16} className="spin" />
            ) : isPlaying ? (
              <Pause size={16} />
            ) : (
              <Play size={16} />
            )}
          </button>

          <button
            type="button"
            className="icon-mini-btn"
            onClick={() =>
              onChangeIndex(activeIndex <= 0 ? maxIdx : activeIndex - 1)
            }
            aria-label="Previous radar frame"
            title="Step back (←)"
          >
            <ChevronLeft size={16} />
          </button>

          <button
            type="button"
            className="icon-mini-btn"
            onClick={() =>
              onChangeIndex(activeIndex >= maxIdx ? 0 : activeIndex + 1)
            }
            aria-label="Next radar frame"
            title="Step forward (→)"
          >
            <ChevronRight size={16} />
          </button>
        </div>

        {/* Native accessible range scrubber */}
        <div className="scrubber-wrap">
          <input
            ref={sliderRef}
            type="range"
            className="radome-range timeline-range"
            min={0}
            max={maxIdx}
            step={1}
            value={activeIndex}
            aria-label="Radar time scrubber"
            aria-valuetext={
              activeFrame
                ? `${activeFrame.label} (${formatUtcTime(activeFrame.timestampMs)})`
                : 'Live'
            }
            onChange={(e) => onChangeIndex(Number(e.target.value))}
          />
          <div className="frame-ticks" aria-hidden="true">
            {frames.map((f, idx) => (
              <span
                key={f.id}
                className={`frame-tick ${idx === activeIndex ? 'is-active' : ''}`}
              />
            ))}
          </div>
        </div>

        {/* Timestamp & speed */}
        <div className="time-meta">
          <div className="time-readout">
            <span className="time-local">
              {new Intl.DateTimeFormat(undefined, {
                hour: 'numeric',
                minute: '2-digit',
              }).format(new Date(displayTs))}
            </span>
            <span className="time-utc">{formatUtcTime(displayTs)}</span>
          </div>
          {isBuffering ? (
            <span className="buffer-pill" title="Buffering historical radar frames">
              <Loader2 size={10} className="spin" />
              {readyCount}/{frames.length}
            </span>
          ) : activeFrame?.isLive && !isSingleWsr ? (
            <span className="live-pill">LIVE</span>
          ) : (
            <span className="delta-pill">-{minsDelta}m</span>
          )}
          {!isSingleWsr && !isBuffering && (
            <span
              className={`quality-pill is-${radarQuality}`}
              aria-live="polite"
              title={
                radarQuality === 'hd'
                  ? 'Full-resolution 512px HD radar loaded'
                  : radarQuality === 'sharpening'
                    ? 'Fast preview visible — streaming crisp 512px HD tiles'
                    : radarQuality === 'preview'
                      ? 'Playing smooth 256px loop (pauses sharpen to 512px HD)'
                      : 'Loading live radar tiles'
              }
            >
              {(radarQuality === 'loading' || radarQuality === 'sharpening') && (
                <Loader2 size={10} className="spin" aria-hidden="true" />
              )}
              {radarQuality === 'hd'
                ? 'HD'
                : radarQuality === 'sharpening'
                  ? 'SD→HD'
                  : radarQuality === 'preview'
                    ? 'LOOP'
                    : 'SYNC'}
            </span>
          )}
          <button
            type="button"
            className="speed-btn"
            onClick={onCycleSpeed}
            title="Change playback speed"
            aria-label={`Playback speed ${speed}x`}
          >
            {speed}×
          </button>
          <button
            type="button"
            className="icon-mini-btn"
            onClick={onRefresh}
            title="Refresh live radar timestamps"
            aria-label="Refresh radar feed"
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {/* Adaptive Color Legend */}
      <div className="legend-row" aria-label="Radar color scale">
        {momentSpec ? (
          <>
            <span className="legend-title">
              {momentSpec.shortLabel} ({momentSpec.unit})
            </span>
            <div className="legend-bar-wrap">
              <div
                className="legend-gradient"
                style={{
                  background: buildGradientCss(
                    momentSpec.stops,
                    momentSpec.minVal,
                    momentSpec.maxVal,
                  ),
                }}
              />
              <div className="legend-ticks">
                {momentSpec.ticks.map((t) => (
                  <span key={t.label} style={{ left: `${t.pct}%` }}>
                    {t.label}
                  </span>
                ))}
              </div>
            </div>
          </>
        ) : compositeMode === 'us-ptype' ? (
          <div className="ptype-legend">
            <span className="ptype-item">
              <i style={{ background: '#22c55e' }} /> Rain
            </span>
            <span className="ptype-item">
              <i style={{ background: '#f59e0b' }} /> Heavy Rain
            </span>
            <span className="ptype-item">
              <i style={{ background: '#ec4899' }} /> Freezing / Mix
            </span>
            <span className="ptype-item">
              <i style={{ background: '#60a5fa' }} /> Snow
            </span>
          </div>
        ) : (
          <>
            <span className="legend-title">Intensity</span>
            <div className="legend-bar-wrap">
              <div
                className="legend-gradient"
                style={{
                  background: buildGradientCss(paletteMeta.rainStops, 0, 75),
                }}
              />
              <div className="legend-ticks">
                <span style={{ left: '8%' }}>Light</span>
                <span style={{ left: '38%' }}>Mod</span>
                <span style={{ left: '66%' }}>Heavy</span>
                <span style={{ left: '92%' }}>Extreme</span>
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
