import { useEffect, useRef } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import {
  RADAR_PALETTES,
  buildGradientCss,
  getMomentColorSpec,
  sampleStops,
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
  liveIndex: number;
  futureEnabled: boolean;
  onToggleFuture: () => void;
  isPlaying: boolean;
  readyCount: number;
  radarQuality: RadarQualityState;
  speed: number;
  onTogglePlay: () => void;
  onPrimeLoop?: () => void;
  onChangeIndex: (idx: number) => void;
  onCycleSpeed: () => void;
  onRefresh: () => void;
  palette: PaletteId;
  compositeMode: CompositeMode;
  winterPrecip: boolean;
  proMode: boolean;
  selectedStation: RadarStation | null;
  selectedMoment: SingleSiteProduct;
  singleSiteTimestampMs: number | null;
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
    speed,
    onTogglePlay,
    onPrimeLoop,
    onChangeIndex,
    onCycleSpeed,
    onRefresh,
    palette,
    compositeMode,
    winterPrecip,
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
  const isForecastFrame = !isSingleWsr && activeFrame != null && activeFrame.kind !== 'observed';
  const forecastMin = activeFrame?.forecastMinutes ?? 0;
  const forecastDeltaLabel =
    forecastMin >= 60
      ? `+${Number((forecastMin / 60).toFixed(1))}h`
      : `+${forecastMin}m`;
  const hrrrRunShort = activeFrame?.hrrrModelInitIso
    ? formatUtcTime(Date.parse(activeFrame.hrrrModelInitIso))
    : null;
  const isBuffering = isPlaying && frames.length > 1 && readyCount < Math.min(frames.length, liveIndex + 1);
  const showResolutionShimmer =
    !isSingleWsr &&
    !isPlaying &&
    (radarQuality === 'loading' || radarQuality === 'sharpening');

  const showWinterLegend =
    !isSingleWsr &&
    winterPrecip &&
    (compositeMode === 'unified' || compositeMode === 'canada-eccc');
  const toRgbCss = (rgba: [number, number, number, number]) =>
    `rgb(${rgba[0]}, ${rgba[1]}, ${rgba[2]})`;
  const rainSwatch = toRgbCss(sampleStops(paletteMeta.rainStops, 26));
  const snowSwatch = toRgbCss(sampleStops(paletteMeta.snowStops, 0.4));
  const mixSwatch = toRgbCss(sampleStops(paletteMeta.mixStops, 0.52));
  const iceSwatch = toRgbCss(sampleStops(paletteMeta.iceStops, 0.52));

  return (
    <section
      className={`timeline-dock glass-surface ${isForecastFrame ? 'is-forecast-active' : ''}`}
      aria-label="Radar playback timeline"
    >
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
        <div
          className="playback-controls"
          onPointerEnter={onPrimeLoop}
          onFocus={onPrimeLoop}
        >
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
        <div
          className="scrubber-wrap"
          onPointerEnter={onPrimeLoop}
          onFocus={onPrimeLoop}
        >
          <input
            ref={sliderRef}
            type="range"
            className="baric-range timeline-range"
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
                className={`frame-tick ${idx === activeIndex ? 'is-active' : ''} ${
                  futureEnabled && idx === liveIndex ? 'is-now-divider' : ''
                } ${f.kind !== 'observed' ? 'is-forecast' : ''}`}
              />
            ))}
          </div>
        </div>

        {/* Timestamp, status pills, Future Radar toggle & speed */}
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
          <div className="timeline-status-slot">
            {isBuffering ? (
              <span className="buffer-pill" title="Buffering historical radar frames">
                <Loader2 size={10} className="spin" />
                {readyCount}/{frames.length}
              </span>
            ) : isForecastFrame && activeFrame?.kind === 'nowcast' ? (
              <span
                className="forecast-pill is-nowcast"
                title="Browser Optical-Flow Nowcast extrapolated directly from live radar scans"
              >
                FLOW {forecastDeltaLabel}
              </span>
            ) : isForecastFrame && activeFrame?.kind === 'hrrr' ? (
              <span
                className="forecast-pill is-hrrr"
                title={`NOAA HRRR 3 km Physics-Model Forecast${hrrrRunShort ? ` (${hrrrRunShort} run)` : ''}`}
              >
                HRRR {forecastDeltaLabel}
              </span>
            ) : activeFrame?.isLive && !isSingleWsr ? (
              <span className="live-pill">LIVE</span>
            ) : (
              <span className="delta-pill">-{minsDelta}m</span>
            )}
            {!isSingleWsr && !isBuffering && !isForecastFrame && (
              <span
                className={`quality-pill is-${radarQuality}`}
                aria-live="polite"
                title={
                  radarQuality === 'hd'
                    ? 'Full-resolution 512px HD radar loaded'
                    : radarQuality === 'sharpening'
                      ? 'Fast preview visible — streaming crisp 512px HD tiles'
                      : radarQuality === 'preview'
                        ? 'Playing smooth 60 FPS radar loop (pauses sharpen to 512px HD)'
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
          </div>
          {!isSingleWsr && (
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
      <div
        className={`legend-row ${showWinterLegend ? 'has-winter' : ''}`}
        aria-label="Radar color scale"
      >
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
              <i style={{ background: '#0450a4' }} /> Stratiform Rain
            </span>
            <span className="ptype-item">
              <i style={{ background: '#6effff' }} /> Cool Rain
            </span>
            <span className="ptype-item">
              <i style={{ background: '#c8c8c8' }} /> Snow
            </span>
            <span className="ptype-item">
              <i style={{ background: '#ff3232' }} /> Convective
            </span>
            <span className="ptype-item">
              <i style={{ background: '#960096' }} /> Hail
            </span>
          </div>
        ) : (
          <>
            {showWinterLegend ? (
              <div className="winter-legend-keys" aria-label="Precipitation type key">
                <span className="winter-key">
                  <i style={{ background: rainSwatch }} />
                  Rain
                </span>
                <span className="winter-key">
                  <i style={{ background: snowSwatch }} />
                  Snow
                </span>
                <span className="winter-key">
                  <i style={{ background: mixSwatch }} />
                  Mix
                </span>
                <span className="winter-key">
                  <i style={{ background: iceSwatch }} />
                  Ice
                </span>
              </div>
            ) : (
              <span className="legend-title">Intensity</span>
            )}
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
