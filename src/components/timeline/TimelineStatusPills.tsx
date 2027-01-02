import { Loader2, RotateCcw } from 'lucide-react';
import type { Level2ScanRef } from '../../nexrad/s3Client';
import type { RadarQualityState, TimelineFrame } from '../../types/radar';
import type { TimelineViewModel } from './timelineModel';

export interface ActiveSuperResInfo {
  stationId: string;
  resolutionLabel: '150m' | '250m';
  kind: 'tdwr' | 'wsr88d';
  loopActive: boolean;
}

interface TimelineStatusPillsProps {
  vm: TimelineViewModel;
  framesCount: number;
  readyCount: number;
  radarQuality: RadarQualityState;
  superResInfo?: ActiveSuperResInfo | null;
  level2Scans: Level2ScanRef[];
  level2ReadyCount: number;
  onJumpLive: () => void;
}

function getQualityPillTitle(
  radarQuality: RadarQualityState,
  superResInfo?: ActiveSuperResInfo | null,
): string {
  const radarKind = superResInfo?.kind === 'tdwr' ? 'FAA TDWR' : 'NEXRAD WSR-88D';
  if (radarQuality === 'hd') {
    return superResInfo
      ? `Full-resolution 512px HD radar fused with ${superResInfo.stationId} ${superResInfo.resolutionLabel} ${radarKind} (MRMS clutter QC)`
      : 'Full-resolution 512px HD radar loaded';
  }
  if (radarQuality === 'sharpening') {
    return superResInfo
      ? `Fast preview visible — streaming 512px HD + ${superResInfo.stationId} ${superResInfo.resolutionLabel} ${radarKind}`
      : 'Fast preview visible — streaming crisp 512px HD tiles';
  }
  if (radarQuality === 'preview') {
    return superResInfo?.loopActive
      ? `Playing smooth 60 FPS loop fused with ${superResInfo.stationId} ${superResInfo.resolutionLabel} ${radarKind} (MRMS clutter QC)`
      : 'Playing smooth 60 FPS radar loop (pauses sharpen to 512px HD)';
  }
  return 'Loading live radar tiles';
}

function getQualityPillText(
  radarQuality: RadarQualityState,
  superResInfo?: ActiveSuperResInfo | null,
): string {
  if (radarQuality === 'hd') return superResInfo ? `HD · ${superResInfo.resolutionLabel}` : 'HD';
  if (radarQuality === 'sharpening') return 'SD→HD';
  if (radarQuality === 'preview') {
    return superResInfo?.loopActive ? `LOOP · ${superResInfo.resolutionLabel}` : 'LOOP';
  }
  return 'SYNC';
}

function Level2StatusBadge(props: {
  isL2Streaming: boolean;
  isAtLive: boolean;
  minsDelta: number;
  scansCount: number;
  readyCount: number;
  onJumpLive: () => void;
}) {
  const { isL2Streaming, isAtLive, minsDelta, scansCount, readyCount, onJumpLive } = props;

  if (isL2Streaming) {
    return (
      <span
        className="buffer-pill"
        title={`Buffering NOAA S3 Level II volume scans (${readyCount} of ${scansCount} ready)`}
      >
        <Loader2 size={10} className="spin" aria-hidden="true" />
        L2 {readyCount}/{scansCount}
      </span>
    );
  }

  return (
    <>
      {isAtLive ? (
        <span className="live-pill">LIVE</span>
      ) : (
        <button
          type="button"
          className="delta-pill is-jump-live"
          onClick={onJumpLive}
          title="Jump back to latest LIVE scan"
          aria-label={`-${minsDelta} minutes behind live. Activate to jump to LIVE`}
        >
          <span>-{minsDelta}m</span>
          <RotateCcw size={9} aria-hidden="true" />
        </button>
      )}
      <span
        className="quality-pill is-hd"
        title={`${scansCount} NEXRAD Level II volume scans cached for 60 FPS playback`}
      >
        L2
      </span>
    </>
  );
}

function ForecastStatusButton(props: {
  activeFrame: TimelineFrame;
  forecastDeltaLabel: string;
  hrrrRunShort: string | null;
  onJumpLive: () => void;
}) {
  const { activeFrame, forecastDeltaLabel, hrrrRunShort, onJumpLive } = props;

  if (activeFrame.kind === 'nowcast' && activeFrame.hrrrBlendWeight) {
    const flowPct = Math.round((1 - activeFrame.hrrrBlendWeight) * 100);
    const hrrrPct = Math.round(activeFrame.hrrrBlendWeight * 100);
    const runInfo = hrrrRunShort ? `, ${hrrrRunShort} run` : '';
    return (
      <button
        type="button"
        className="forecast-pill is-blend is-jump-live"
        onClick={onJumpLive}
        title={`Smooth Forecast Blend (${flowPct}% Flow + ${hrrrPct}% NOAA HRRR${runInfo}) — click to jump back to LIVE`}
        aria-label={`Forecast blend ${forecastDeltaLabel}. Activate to jump back to LIVE`}
      >
        <span>BLEND {forecastDeltaLabel}</span>
        <RotateCcw size={9} aria-hidden="true" />
      </button>
    );
  }

  if (activeFrame.kind === 'nowcast') {
    return (
      <button
        type="button"
        className="forecast-pill is-nowcast is-jump-live"
        onClick={onJumpLive}
        title="Steering-Guided Optical-Flow Nowcast — click to jump back to LIVE"
        aria-label={`Optical flow forecast ${forecastDeltaLabel}. Activate to jump back to LIVE`}
      >
        <span>FLOW {forecastDeltaLabel}</span>
        <RotateCcw size={9} aria-hidden="true" />
      </button>
    );
  }

  return (
    <button
      type="button"
      className="forecast-pill is-hrrr is-jump-live"
      onClick={onJumpLive}
      title={`NOAA HRRR 3 km Physics-Model Forecast${hrrrRunShort ? ` (${hrrrRunShort} run)` : ''} — click to jump back to LIVE`}
      aria-label={`HRRR forecast ${forecastDeltaLabel}. Activate to jump back to LIVE`}
    >
      <span>HRRR {forecastDeltaLabel}</span>
      <RotateCcw size={9} aria-hidden="true" />
    </button>
  );
}

function CompositeStatusBadge(props: {
  vm: TimelineViewModel;
  framesCount: number;
  readyCount: number;
  onJumpLive: () => void;
}) {
  const { vm, framesCount, readyCount, onJumpLive } = props;

  if (vm.isBuffering) {
    return (
      <span className="buffer-pill" title="Buffering historical radar frames">
        <Loader2 size={10} className="spin" aria-hidden="true" />
        {readyCount}/{framesCount}
      </span>
    );
  }

  if (vm.isForecastFrame && vm.activeFrame) {
    return (
      <ForecastStatusButton
        activeFrame={vm.activeFrame}
        forecastDeltaLabel={vm.forecastDeltaLabel}
        hrrrRunShort={vm.hrrrRunShort}
        onJumpLive={onJumpLive}
      />
    );
  }

  if (vm.isAtLive && !vm.isSingleWsr) {
    return <span className="live-pill">LIVE</span>;
  }

  return (
    <button
      type="button"
      className="delta-pill is-jump-live"
      onClick={onJumpLive}
      title="Jump back to LIVE radar"
      aria-label={`-${vm.minsDelta} minutes behind live. Activate to jump to LIVE`}
    >
      <span>-{vm.minsDelta}m</span>
      <RotateCcw size={9} aria-hidden="true" />
    </button>
  );
}

export function TimelineStatusPills(props: TimelineStatusPillsProps) {
  const {
    vm,
    framesCount,
    readyCount,
    radarQuality,
    superResInfo,
    level2Scans,
    level2ReadyCount,
    onJumpLive,
  } = props;

  const showQualityPill = !vm.isSingleWsr && !vm.isBuffering && !vm.isForecastFrame;
  const showQualitySpinner = radarQuality === 'loading' || radarQuality === 'sharpening';

  return (
    <div className="timeline-status-slot">
      {vm.useLevel2Timeline ? (
        <Level2StatusBadge
          isL2Streaming={vm.isL2Streaming}
          isAtLive={vm.isAtLive}
          minsDelta={vm.minsDelta}
          scansCount={level2Scans.length}
          readyCount={level2ReadyCount}
          onJumpLive={onJumpLive}
        />
      ) : (
        <CompositeStatusBadge
          vm={vm}
          framesCount={framesCount}
          readyCount={readyCount}
          onJumpLive={onJumpLive}
        />
      )}
      {showQualityPill && (
        <span
          className={`quality-pill is-${radarQuality}`}
          aria-live="polite"
          title={getQualityPillTitle(radarQuality, superResInfo)}
        >
          {showQualitySpinner && <Loader2 size={10} className="spin" aria-hidden="true" />}
          {getQualityPillText(radarQuality, superResInfo)}
        </span>
      )}
    </div>
  );
}
