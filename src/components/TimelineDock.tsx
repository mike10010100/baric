import { useEffect, useMemo, useRef } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import {
  RADAR_PALETTES,
  buildGradientCss,
  getMomentColorSpec,
  sampleStops,
} from '../data/palettes';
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
  const isSingleWsr =
    proMode && selectedStation !== null && selectedStation.stationType === 'WSR-88D';
  const useLevel2Timeline = isSingleWsr && level2Scans.length > 0;

  const maxIdx = useLevel2Timeline
    ? Math.max(0, level2Scans.length - 1)
    : Math.max(0, frames.length - 1);
  const currentIdx = useLevel2Timeline
    ? Math.max(0, Math.min(maxIdx, level2ActiveIndex))
    : activeIndex;
  const activeFrame = frames[activeIndex];
  const activeL2Scan = useLevel2Timeline ? level2Scans[currentIdx] : null;
  const l2ReadySet = useMemo(() => new Set(level2ReadyIndices), [level2ReadyIndices]);

  useEffect(() => {
    const el = sliderRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '0');
    el.style.setProperty('--attr-max', String(Math.max(1, maxIdx)));
    el.style.setProperty('--control-value', String(currentIdx));
  }, [currentIdx, maxIdx]);

  const momentSpec = isSingleWsr
    ? getMomentColorSpec(selectedMoment, palette)
    : null;
  const paletteMeta = RADAR_PALETTES[palette];
  const rawDisplayTs = useLevel2Timeline
    ? activeL2Scan?.timestampMs ?? singleSiteTimestampMs ?? Date.now()
    : isSingleWsr && singleSiteTimestampMs
      ? singleSiteTimestampMs
      : activeFrame?.timestampMs ?? Date.now();
  const displayTs = Number.isFinite(rawDisplayTs) ? rawDisplayTs : Date.now();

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
  const isL2Streaming =
    useLevel2Timeline &&
    (level2LoadingScanKey !== null || level2ReadyIndices.length < level2Scans.length);
  const isBuffering = useLevel2Timeline
    ? isPlaying && level2ReadyIndices.length < 2
    : isPlaying && frames.length > 1 && readyCount < Math.min(frames.length, liveIndex + 1);
  const showResolutionShimmer = useLevel2Timeline
    ? level2LoadingScanKey !== null
    : !isSingleWsr &&
      !isPlaying &&
      (radarQuality === 'loading' || radarQuality === 'sharpening');
  const playDisabled = useLevel2Timeline && level2ReadyIndices.length < 2;
  const targetLiveIdx = useLevel2Timeline ? Math.max(0, level2Scans.length - 1) : liveIndex;
  const isAtLive = useLevel2Timeline
    ? currentIdx === level2Scans.length - 1
    : Boolean(activeFrame?.isLive);
  const nowMarkerPct =
    futureEnabled && !useLevel2Timeline && maxIdx > 0
      ? (liveIndex / maxIdx) * 100
      : null;
  const showWindShearLegend = windEnabled && windAltitude === 'stacked';

  const handleSelectIdx = (nextIdx: number) => {
    if (useLevel2Timeline) {
      onChangeLevel2Index(nextIdx);
    } else {
      onChangeIndex(nextIdx);
    }
  };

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
          useLevel2Timeline
            ? `Buffering NEXRAD Level II scans (${level2ReadyIndices.length} of ${level2Scans.length} ready)`
            : radarQuality === 'loading'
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
            disabled={playDisabled}
            onClick={onTogglePlay}
            aria-label={
              playDisabled
                ? 'Buffering Level II scans before playback'
                : isPlaying
                  ? 'Pause radar loop'
                  : 'Play radar loop'
            }
            title={
              useLevel2Timeline
                ? playDisabled
                  ? `Buffering ${selectedStation?.id} Level II scans (${level2ReadyIndices.length}/${level2Scans.length})…`
                  : isBuffering
                    ? `Buffering ${selectedStation?.id} Level II loop (${level2ReadyIndices.length}/${level2Scans.length})…`
                    : isPlaying
                      ? 'Pause Level II polar loop (Space)'
                      : `Play ${selectedStation?.id} 60 FPS Level II loop (Space)`
                : isBuffering
                  ? `Buffering radar frames (${readyCount}/${frames.length})…`
                  : isPlaying
                    ? 'Pause (Space)'
                    : 'Play loop (Space)'
            }
          >
            {isBuffering && (useLevel2Timeline ? level2ReadyIndices.length < 2 : readyCount < 3) ? (
              <Loader2 size={16} className="spin" aria-hidden="true" />
            ) : isPlaying ? (
              <Pause size={16} aria-hidden="true" />
            ) : (
              <Play size={16} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="icon-mini-btn"
            onClick={() =>
              handleSelectIdx(currentIdx <= 0 ? maxIdx : currentIdx - 1)
            }
            aria-label={useLevel2Timeline ? 'Previous Level II scan' : 'Previous radar frame'}
            title="Step back (←)"
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-mini-btn"
            onClick={() =>
              handleSelectIdx(currentIdx >= maxIdx ? 0 : currentIdx + 1)
            }
            aria-label={useLevel2Timeline ? 'Next Level II scan' : 'Next radar frame'}
            title="Step forward (→)"
          >
            <ChevronRight size={16} aria-hidden="true" />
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
            id="baric-timeline-scrubber"
            name="radar-timeline"
            type="range"
            className="baric-range timeline-range"
            min={0}
            max={maxIdx}
            step={1}
            value={currentIdx}
            aria-label={
              useLevel2Timeline
                ? `${selectedStation?.id} NEXRAD Level II scan scrubber`
                : 'Radar time scrubber'
            }
            aria-valuetext={
              useLevel2Timeline && activeL2Scan
                ? `${selectedStation?.id} ${activeL2Scan.label} (${l2ReadySet.has(currentIdx) ? 'buffered' : 'loading'})`
                : activeFrame
                  ? `${activeFrame.label} (${formatUtcTime(activeFrame.timestampMs)})`
                  : 'Live'
            }
            onChange={(e) => handleSelectIdx(Number(e.target.value))}
          />
          <div className="frame-ticks" aria-hidden="true">
            {useLevel2Timeline
              ? level2Scans.map((sc, idx) => {
                  const isReady = l2ReadySet.has(idx);
                  const isLoading = level2LoadingScanKey === sc.key;
                  return (
                    <span
                      key={sc.key}
                      className={`frame-tick is-l2-dot ${
                        isReady ? 'is-ready' : isLoading ? 'is-loading' : 'is-pending'
                      } ${idx === currentIdx ? 'is-active' : ''}`}
                    />
                  );
                })
              : frames.map((f, idx) => (
                  <span
                    key={f.id}
                    className={`frame-tick ${idx === activeIndex ? 'is-active' : ''} ${
                      futureEnabled && idx === liveIndex ? 'is-now-divider' : ''
                    } ${f.kind !== 'observed' ? 'is-forecast' : ''}`}
                  />
                ))}
          </div>
          {nowMarkerPct !== null && (
            <span
              className="timeline-now-tag"
              style={{ left: `${nowMarkerPct}%` }}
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
              <span className="time-local">{LOCAL_TIME_FMT.format(new Date(displayTs))}</span>
              <span className="time-utc">{formatUtcTime(displayTs)}</span>
            </div>
            <div className="timeline-status-slot">
              {useLevel2Timeline ? (
                isL2Streaming ? (
                  <span
                    className="buffer-pill"
                    title={`Buffering NOAA S3 Level II volume scans (${level2ReadyIndices.length} of ${level2Scans.length} ready)`}
                  >
                    <Loader2 size={10} className="spin" aria-hidden="true" />
                    L2 {level2ReadyIndices.length}/{level2Scans.length}
                  </span>
                ) : currentIdx === level2Scans.length - 1 ? (
                  <>
                    <span className="live-pill">LIVE</span>
                    <span
                      className="quality-pill is-hd"
                      title={`${level2Scans.length} NEXRAD Level II volume scans cached for 60 FPS playback`}
                    >
                      L2
                    </span>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="delta-pill is-jump-live"
                      onClick={() => handleSelectIdx(targetLiveIdx)}
                      title="Jump back to latest LIVE scan"
                      aria-label={`-${minsDelta} minutes behind live. Activate to jump to LIVE`}
                    >
                      <span>-{minsDelta}m</span>
                      <RotateCcw size={9} aria-hidden="true" />
                    </button>
                    <span
                      className="quality-pill is-hd"
                      title={`${level2Scans.length} NEXRAD Level II volume scans cached for 60 FPS playback`}
                    >
                      L2
                    </span>
                  </>
                )
              ) : isBuffering ? (
                <span className="buffer-pill" title="Buffering historical radar frames">
                  <Loader2 size={10} className="spin" aria-hidden="true" />
                  {readyCount}/{frames.length}
                </span>
              ) : isForecastFrame && activeFrame?.kind === 'nowcast' && activeFrame.hrrrBlendWeight ? (
                <button
                  type="button"
                  className="forecast-pill is-blend is-jump-live"
                  onClick={() => handleSelectIdx(targetLiveIdx)}
                  title={`Smooth Forecast Blend (${Math.round((1 - activeFrame.hrrrBlendWeight) * 100)}% Flow + ${Math.round(activeFrame.hrrrBlendWeight * 100)}% NOAA HRRR${hrrrRunShort ? `, ${hrrrRunShort} run` : ''}) — click to jump back to LIVE`}
                  aria-label={`Forecast blend ${forecastDeltaLabel}. Activate to jump back to LIVE`}
                >
                  <span>BLEND {forecastDeltaLabel}</span>
                  <RotateCcw size={9} aria-hidden="true" />
                </button>
              ) : isForecastFrame && activeFrame?.kind === 'nowcast' ? (
                <button
                  type="button"
                  className="forecast-pill is-nowcast is-jump-live"
                  onClick={() => handleSelectIdx(targetLiveIdx)}
                  title="Steering-Guided Optical-Flow Nowcast — click to jump back to LIVE"
                  aria-label={`Optical flow forecast ${forecastDeltaLabel}. Activate to jump back to LIVE`}
                >
                  <span>FLOW {forecastDeltaLabel}</span>
                  <RotateCcw size={9} aria-hidden="true" />
                </button>
              ) : isForecastFrame && activeFrame?.kind === 'hrrr' ? (
                <button
                  type="button"
                  className="forecast-pill is-hrrr is-jump-live"
                  onClick={() => handleSelectIdx(targetLiveIdx)}
                  title={`NOAA HRRR 3 km Physics-Model Forecast${hrrrRunShort ? ` (${hrrrRunShort} run)` : ''} — click to jump back to LIVE`}
                  aria-label={`HRRR forecast ${forecastDeltaLabel}. Activate to jump back to LIVE`}
                >
                  <span>HRRR {forecastDeltaLabel}</span>
                  <RotateCcw size={9} aria-hidden="true" />
                </button>
              ) : isAtLive && !isSingleWsr ? (
                <span className="live-pill">LIVE</span>
              ) : (
                <button
                  type="button"
                  className="delta-pill is-jump-live"
                  onClick={() => handleSelectIdx(targetLiveIdx)}
                  title="Jump back to LIVE radar"
                  aria-label={`-${minsDelta} minutes behind live. Activate to jump to LIVE`}
                >
                  <span>-{minsDelta}m</span>
                  <RotateCcw size={9} aria-hidden="true" />
                </button>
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
          </div>
          <div className="timeline-action-group">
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
      {showWindShearLegend && (
        <div className="wind-shear-legend" aria-label="3D wind shear altitude key">
          <span className="shear-key-title">3D Shear</span>
          <span className="shear-key-item">
            <i style={{ background: '#38bdf8' }} /> 10m Surface
          </span>
          <span className="shear-key-item">
            <i style={{ background: 'linear-gradient(90deg, #facc15, #f43f5e)' }} /> 250 hPa Jet
          </span>
        </div>
      )}
    </section>
  );
}
