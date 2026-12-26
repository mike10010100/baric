import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  Download,
  Film,
  Orbit,
  RotateCcw,
  Share2,
  Square,
  Video,
  X,
} from 'lucide-react';
import {
  captureStormSnapshot,
  detectStormClipSupport,
  formatBytesCompact,
  startStormClipRecording,
  type ClipExportResult,
  type ClipHudState,
  type ClipMode,
  type ClipPresetDuration,
  type MapCaptureHandle,
  type StormClipSession,
} from '../utils/stormClipExporter';

interface StormClipPanelProps {
  open: boolean;
  mapCaptureRef: React.RefObject<MapCaptureHandle | null>;
  getHudState: (includeHud: boolean) => ClipHudState;
  onBeforeStartClip: (mode: ClipMode) => void;
  onRecordingStateChange: (recording: boolean) => void;
  onClose: () => void;
}

const DURATION_OPTIONS: ClipPresetDuration[] = [6, 10, 15];

const MODE_META: Array<{ id: ClipMode; label: string; desc: string }> = [
  {
    id: 'loop',
    label: 'Radar Loop',
    desc: 'Auto-plays the radar loop and captures a smooth clip.',
  },
  {
    id: 'orbit',
    label: '3D Orbit',
    desc: 'Tilts into 3D and sweeps smoothly around the storm.',
  },
  {
    id: 'free',
    label: 'Free Record',
    desc: 'Pan, tilt, zoom, or scrub live — tap Stop when ready.',
  },
];

export function StormClipPanel(props: StormClipPanelProps) {
  const {
    open,
    mapCaptureRef,
    getHudState,
    onBeforeStartClip,
    onRecordingStateChange,
    onClose,
  } = props;

  const [mode, setMode] = useState<ClipMode>('orbit');
  const [durationSec, setDurationSec] = useState<ClipPresetDuration>(6);
  const [includeHud, setIncludeHud] = useState(true);
  const [recording, setRecording] = useState(false);
  const [snapshotting, setSnapshotting] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [progress01, setProgress01] = useState(0);
  const [result, setResult] = useState<ClipExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sharedFeedback, setSharedFeedback] = useState(false);

  const sessionRef = useRef<StormClipSession | null>(null);
  const support = useMemo(() => detectStormClipSupport(), []);

  // Revoke object URL whenever replaced or unmounted
  useEffect(() => {
    return () => {
      if (result?.url) URL.revokeObjectURL(result.url);
    };
  }, [result?.url]);

  // Cancel active recording cleanly if closed externally (e.g. Escape)
  useEffect(() => {
    if (!open && sessionRef.current) {
      sessionRef.current.cancel();
      sessionRef.current = null;
      setRecording(false);
      onRecordingStateChange(false);
    }
  }, [open, onRecordingStateChange]);

  // Keep parent informed of active recording state
  useEffect(() => {
    onRecordingStateChange(recording);
  }, [recording, onRecordingStateChange]);

  if (!open) return null;

  const handle = mapCaptureRef.current;
  const webglReady = Boolean(handle?.isWebGLActive() && handle.getMap());

  const handleStartRecord = () => {
    const map = mapCaptureRef.current?.getMap();
    if (!map || !mapCaptureRef.current?.isWebGLActive()) {
      setError('3D Storm Clip recording requires WebGL2 (unavailable in 2D Safe Mode).');
      return;
    }
    setError(null);
    setResult(null);
    setElapsedSec(0);
    setProgress01(0);

    // Prepare 3D perspective / radar playback before capturing frames
    onBeforeStartClip(mode);

    // Give React + MapLibre a short tick to apply 3D world / playback state before frame 1
    window.setTimeout(() => {
      setRecording(true);
      sessionRef.current = startStormClipRecording({
        map,
        mode,
        durationSec,
        getHud: () => getHudState(includeHud),
        onProgress: (el, p01) => {
          setElapsedSec(el);
          setProgress01(p01);
        },
        onComplete: (res) => {
          sessionRef.current = null;
          setRecording(false);
          setResult(res);
        },
        onError: (msg) => {
          sessionRef.current = null;
          setRecording(false);
          setError(msg);
        },
      });
    }, mode === 'orbit' ? 140 : 40);
  };

  const handleSnapshot = async () => {
    const map = mapCaptureRef.current?.getMap();
    if (!map || !mapCaptureRef.current?.isWebGLActive()) {
      setError('HD Snapshot requires WebGL2 (use system screenshot in 2D Safe Mode).');
      return;
    }
    setError(null);
    setResult(null);
    setSnapshotting(true);
    try {
      const res = await captureStormSnapshot(map, getHudState(includeHud));
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to capture PNG snapshot.');
    } finally {
      setSnapshotting(false);
    }
  };

  const handleStopNow = () => {
    sessionRef.current?.stop();
  };

  const handleCancelRecording = () => {
    sessionRef.current?.cancel();
    sessionRef.current = null;
    setRecording(false);
  };

  const handleDownload = () => {
    if (!result) return;
    const a = document.createElement('a');
    a.href = result.url;
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const canNativeShare = (() => {
    if (!result || typeof navigator === 'undefined' || typeof navigator.canShare !== 'function') {
      return false;
    }
    try {
      const file = new File([result.blob], result.filename, { type: result.mimeType });
      return navigator.canShare({ files: [file] });
    } catch {
      return false;
    }
  })();

  const handleNativeShare = async () => {
    if (!result || !canNativeShare) return;
    try {
      const file = new File([result.blob], result.filename, { type: result.mimeType });
      await navigator.share({
        title: 'Baric Storm Clip',
        text: 'Live radar view captured on baric.app',
        files: [file],
      });
      setSharedFeedback(true);
      window.setTimeout(() => setSharedFeedback(false), 1800);
    } catch {
      // User dismissed share sheet
    }
  };

  // While actively recording: collapse to a tiny unobstructed floating REC pill!
  if (recording) {
    const maxSec = mode === 'free' ? 20 : durationSec;
    return (
      <div className="clip-rec-hud glass-pill" role="status" aria-live="polite">
        <span className="clip-rec-dot" aria-hidden="true" />
        <div className="clip-rec-meta">
          <span className="clip-rec-time">
            REC {elapsedSec.toFixed(1)}s / {maxSec}s
          </span>
          <div className="clip-rec-track" aria-hidden="true">
            <div
              className="clip-rec-fill"
              style={{ width: `${Math.round(progress01 * 100)}%` }}
            />
          </div>
        </div>
        <button
          type="button"
          className="clip-rec-stop-btn"
          onClick={handleStopNow}
          aria-label="Stop recording and preview clip"
        >
          <Square size={11} fill="currentColor" aria-hidden="true" />
          <span>Stop</span>
        </button>
        <button
          type="button"
          className="overlay-pill-close"
          onClick={handleCancelRecording}
          aria-label="Cancel recording"
          title="Cancel"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const activeModeDesc = MODE_META.find((m) => m.id === mode)?.desc ?? '';

  return (
    <aside
      className="location-drawer clip-drawer glass-surface"
      aria-label="Storm Clip video and snapshot exporter"
    >
      <div className="drawer-header">
        <div className="drawer-title-group">
          <h2 className="drawer-title trip-header-title">
            <Video size={15} className="accent" aria-hidden="true" />
            <span>Storm Clip</span>
          </h2>
          <div className="drawer-coords">Export HD 3D radar loops &amp; snapshots</div>
        </div>
        <button
          type="button"
          className="drawer-action-btn drawer-close-btn"
          onClick={onClose}
          aria-label="Close Storm Clip exporter"
          title="Close (Esc)"
        >
          <X size={17} aria-hidden="true" />
        </button>
      </div>

      <div className="drawer-body clip-body">
        {!webglReady && (
          <div className="decode-error" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>
              2D Safe Mode is active (WebGL2 disabled). Enable WebGL2 to record 3D storm clips or
              export HD radar snapshots.
            </span>
          </div>
        )}

        {error && (
          <div className="decode-error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {/* Result Preview Mode (Looping Video or HD Snapshot PNG) */}
        {result ? (
          <div className="clip-preview-block">
            <div className="clip-preview-frame">
              {result.kind === 'video' ? (
                <video
                  src={result.url}
                  className="clip-preview-media"
                  autoPlay
                  loop
                  muted
                  playsInline
                  controls
                />
              ) : (
                <img
                  src={result.url}
                  alt="Captured Baric radar snapshot"
                  className="clip-preview-media"
                />
              )}
            </div>

            <div className="clip-result-meta">
              <span className="clip-format-chip">{result.extension.toUpperCase()}</span>
              <span>
                {result.width}×{result.height}
                {result.kind === 'video' ? ` · ${result.durationSec.toFixed(1)}s` : ''} ·{' '}
                {formatBytesCompact(result.sizeBytes)}
              </span>
            </div>

            <div className="clip-result-actions">
              <button
                type="button"
                className="clip-primary-btn"
                onClick={handleDownload}
              >
                <Download size={14} aria-hidden="true" />
                <span>Download {result.extension.toUpperCase()}</span>
              </button>
              {canNativeShare && (
                <button
                  type="button"
                  className="clip-secondary-btn"
                  onClick={handleNativeShare}
                >
                  {sharedFeedback ? (
                    <Check size={14} aria-hidden="true" />
                  ) : (
                    <Share2 size={14} aria-hidden="true" />
                  )}
                  <span>{sharedFeedback ? 'Shared' : 'Share'}</span>
                </button>
              )}
            </div>

            <button
              type="button"
              className="clip-again-btn"
              onClick={() => setResult(null)}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>Record another clip</span>
            </button>
          </div>
        ) : (
          /* Setup Controls Mode */
          <>
            <div className="clip-section">
              <span className="clip-section-lbl">Capture Style</span>
              <div className="clip-mode-grid" role="group" aria-label="Capture style">
                {MODE_META.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`clip-mode-btn ${mode === m.id ? 'is-active' : ''}`}
                    aria-pressed={mode === m.id}
                    onClick={() => setMode(m.id)}
                  >
                    {m.id === 'orbit' ? (
                      <Orbit size={13} aria-hidden="true" />
                    ) : m.id === 'loop' ? (
                      <Film size={13} aria-hidden="true" />
                    ) : (
                      <Video size={13} aria-hidden="true" />
                    )}
                    <span>{m.label}</span>
                  </button>
                ))}
              </div>
              <p className="clip-mode-desc">{activeModeDesc}</p>
            </div>

            {mode !== 'free' && (
              <div className="clip-section">
                <span className="clip-section-lbl">Clip Length</span>
                <div className="clip-dur-row" role="group" aria-label="Clip duration">
                  {DURATION_OPTIONS.map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      className={`clip-dur-btn ${durationSec === sec ? 'is-active' : ''}`}
                      aria-pressed={durationSec === sec}
                      onClick={() => setDurationSec(sec)}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
              </div>
            )}

            <label className="clip-hud-toggle">
              <input
                type="checkbox"
                checked={includeHud}
                onChange={(e) => setIncludeHud(e.target.checked)}
              />
              <span>Bake live timestamp, radar scale &amp; baric.app badge</span>
            </label>

            <div className="clip-cta-stack">
              <button
                type="button"
                className="clip-primary-btn is-record"
                disabled={!webglReady || !support.canRecordVideo}
                onClick={handleStartRecord}
              >
                <span className="clip-btn-rec-dot" aria-hidden="true" />
                <span>
                  {mode === 'free'
                    ? 'Start Free Recording'
                    : `Record ${durationSec}s ${mode === 'orbit' ? '3D Orbit' : 'Loop'} (${support.extension.toUpperCase()})`}
                </span>
              </button>

              <button
                type="button"
                className="clip-secondary-btn"
                disabled={!webglReady || snapshotting}
                onClick={handleSnapshot}
              >
                <Camera size={14} aria-hidden="true" />
                <span>{snapshotting ? 'Capturing PNG…' : 'Save HD PNG Snapshot'}</span>
              </button>
            </div>

            {!support.canRecordVideo && webglReady && (
              <p className="ai-attribution-note">
                This browser does not expose MediaRecorder canvas capture — HD PNG Snapshot is
                ready to use.
              </p>
            )}

            <p className="ai-attribution-note">
              100% local in-browser capture (zero server upload). Frame the storm before recording!
            </p>
          </>
        )}
      </div>
    </aside>
  );
}
