import type * as maplibregl from 'maplibre-gl';

export type ClipMode = 'loop' | 'orbit' | 'free';
export type ClipPresetDuration = 6 | 10 | 15;

export interface MapCaptureHandle {
  getMap: () => maplibregl.Map | null;
  isWebGLActive: () => boolean;
}

export interface ClipHudState {
  timeLabel: string;
  badgeText: string;
  badgeTone: 'live' | 'forecast' | 'pro';
  subtitle?: string;
  includeHud: boolean;
  theme: 'dark' | 'light';
}

export interface ClipExportResult {
  kind: 'video' | 'image';
  blob: Blob;
  url: string;
  mimeType: string;
  extension: 'mp4' | 'webm' | 'png';
  filename: string;
  width: number;
  height: number;
  durationSec: number;
  sizeBytes: number;
}

export interface ClipSupportInfo {
  canRecordVideo: boolean;
  canSnapshot: boolean;
  mimeType: string | null;
  extension: 'mp4' | 'webm';
}

export interface StormClipSession {
  stop: () => void;
  cancel: () => void;
}

const MIME_CANDIDATES: Array<{ mime: string; ext: 'mp4' | 'webm' }> = [
  // Let modern Chrome (126+) & Safari (16+) select their native working MP4 encoder
  // rather than hardcoding an H.264 profile level that fails on >SD or Linux OpenH264.
  { mime: 'video/mp4', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp9', ext: 'webm' },
  { mime: 'video/webm;codecs=vp8', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];

export function detectStormClipSupport(): ClipSupportInfo {
  const hasCanvas =
    typeof document !== 'undefined' && typeof HTMLCanvasElement !== 'undefined';
  const hasCapture =
    hasCanvas && typeof HTMLCanvasElement.prototype.captureStream === 'function';
  const hasRecorder = typeof MediaRecorder !== 'undefined';

  if (hasCapture && hasRecorder) {
    for (const c of MIME_CANDIDATES) {
      try {
        if (
          typeof MediaRecorder.isTypeSupported !== 'function' ||
          MediaRecorder.isTypeSupported(c.mime)
        ) {
          return {
            canRecordVideo: true,
            canSnapshot: hasCanvas,
            mimeType: c.mime,
            extension: c.ext,
          };
        }
      } catch {
        // Try next codec
      }
    }
  }

  return {
    canRecordVideo: false,
    canSnapshot: hasCanvas,
    mimeType: null,
    extension: 'webm',
  };
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function buildClipFilename(prefix: string, ext: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${prefix}-${stamp}.${ext}`;
}

function computeAlignedDimensions(
  srcW: number,
  srcH: number,
  maxLongEdge: number,
): { width: number; height: number } {
  const safeW = Math.max(320, srcW || 1280);
  const safeH = Math.max(240, srcH || 720);
  const scale = Math.min(1, maxLongEdge / Math.max(safeW, safeH));
  // Align to 16px macroblocks for maximum H.264 / VP9 / VP8 encoder compatibility
  const width = Math.max(320, Math.round((safeW * scale) / 16) * 16);
  const height = Math.max(240, Math.round((safeH * scale) / 16) * 16);
  return { width, height };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

/**
 * Draws a crisp, scale-adaptive broadcast HUD overlay (Baric live clock pill + bottom-left
 * radar intensity legend & baric.app watermark) directly onto the export canvas.
 */
export function drawBroadcastHud(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  hud: ClipHudState,
): void {
  if (!hud.includeHud) return;
  const s = Math.max(0.75, Math.min(1.25, Math.min(width, height) / 720));
  const pad = Math.round(18 * s);
  const isDark = hud.theme === 'dark';

  const pillBg = isDark ? 'rgba(9, 15, 28, 0.78)' : 'rgba(255, 255, 255, 0.86)';
  const pillBorder = isDark ? 'rgba(148, 163, 184, 0.34)' : 'rgba(15, 23, 42, 0.2)';
  const textPrimary = isDark ? '#f1f5f9' : '#0f172a';
  const textMuted = isDark ? '#94a3b8' : '#475569';
  const accentColor =
    hud.badgeTone === 'live'
      ? isDark
        ? '#4ade80'
        : '#16a34a'
      : hud.badgeTone === 'forecast'
        ? isDark
          ? '#c084fc'
          : '#7c3aed'
        : isDark
          ? '#38bdf8'
          : '#0284c7';

  ctx.save();
  ctx.textBaseline = 'middle';

  // 1. Top-left Baric Brand + Live Timestamp Pill
  const titleFont = `700 ${Math.round(14 * s)}px Inter, system-ui, -apple-system, sans-serif`;
  const monoFont = `600 ${Math.round(12 * s)}px "JetBrains Mono", ui-monospace, monospace`;
  const subFont = `500 ${Math.round(11 * s)}px Inter, system-ui, -apple-system, sans-serif`;

  ctx.font = titleFont;
  const brandW = ctx.measureText('Baric').width;
  ctx.font = monoFont;
  const timeW = ctx.measureText(hud.timeLabel).width;
  const badgeW = ctx.measureText(hud.badgeText).width + 14 * s;
  const topRowW = 24 * s + brandW + 12 * s + badgeW + 10 * s + timeW + 24 * s;

  let subW = 0;
  if (hud.subtitle) {
    ctx.font = subFont;
    subW = ctx.measureText(hud.subtitle).width + 32 * s;
  }

  const topPillW = Math.min(width - pad * 2, Math.max(topRowW, subW));
  const topPillH = hud.subtitle ? Math.round(52 * s) : Math.round(36 * s);

  drawRoundedRect(ctx, pad, pad, topPillW, topPillH, 12 * s);
  ctx.fillStyle = pillBg;
  ctx.fill();
  ctx.lineWidth = Math.max(1, s);
  ctx.strokeStyle = pillBorder;
  ctx.stroke();

  const row1Y = pad + Math.round(18 * s);
  let cursorX = pad + Math.round(14 * s);

  // Concentric radar emblem dot
  ctx.beginPath();
  ctx.arc(cursorX + 5 * s, row1Y, 6 * s, 0, Math.PI * 2);
  ctx.strokeStyle = isDark ? 'rgba(56, 189, 248, 0.55)' : 'rgba(2, 132, 199, 0.45)';
  ctx.lineWidth = 1.5 * s;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cursorX + 5 * s, row1Y, 2.8 * s, 0, Math.PI * 2);
  ctx.fillStyle = isDark ? '#38bdf8' : '#0284c7';
  ctx.fill();
  cursorX += 18 * s;

  ctx.font = titleFont;
  ctx.fillStyle = textPrimary;
  ctx.fillText('Baric', cursorX, row1Y);
  cursorX += brandW + 10 * s;

  // Status badge pill
  const bH = Math.round(18 * s);
  drawRoundedRect(ctx, cursorX, row1Y - bH / 2, badgeW, bH, 9 * s);
  ctx.fillStyle = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(15,23,42,0.07)';
  ctx.fill();
  ctx.font = monoFont;
  ctx.fillStyle = accentColor;
  ctx.fillText(hud.badgeText, cursorX + 7 * s, row1Y + 0.5);
  cursorX += badgeW + 9 * s;

  ctx.fillStyle = textPrimary;
  ctx.fillText(hud.timeLabel, cursorX, row1Y + 0.5);

  if (hud.subtitle) {
    ctx.font = subFont;
    ctx.fillStyle = textMuted;
    ctx.fillText(hud.subtitle, pad + Math.round(14 * s), pad + Math.round(38 * s));
  }

  // 2. Bottom-left baric.app watermark + compact radar intensity ramp
  const botPillW = Math.round(212 * s);
  const botPillH = Math.round(30 * s);
  const botY = height - pad - botPillH;

  drawRoundedRect(ctx, pad, botY, botPillW, botPillH, 10 * s);
  ctx.fillStyle = pillBg;
  ctx.fill();
  ctx.strokeStyle = pillBorder;
  ctx.stroke();

  const barX = pad + Math.round(11 * s);
  const barW = Math.round(110 * s);
  const barH = Math.round(6 * s);
  const barY = botY + Math.round((botPillH - barH) / 2);

  const grad = ctx.createLinearGradient(barX, barY, barX + barW, barY);
  grad.addColorStop(0.0, '#38bdf8');
  grad.addColorStop(0.28, '#22c55e');
  grad.addColorStop(0.55, '#eab308');
  grad.addColorStop(0.78, '#f97316');
  grad.addColorStop(1.0, '#ec4899');
  drawRoundedRect(ctx, barX, barY, barW, barH, 3 * s);
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.font = monoFont;
  ctx.fillStyle = textPrimary;
  ctx.fillText('baric.app', barX + barW + Math.round(11 * s), botY + botPillH / 2 + 0.5);

  ctx.restore();
}

/**
 * Captures a single razor-sharp PNG snapshot directly inside MapLibre's synchronous `render`
 * hook (guaranteed non-blank even with `preserveDrawingBuffer: false`).
 */
export function captureStormSnapshot(
  map: maplibregl.Map,
  hud: ClipHudState,
): Promise<ClipExportResult> {
  return new Promise((resolve, reject) => {
    const glCanvas = map.getCanvas();
    const { width, height } = computeAlignedDimensions(glCanvas.width, glCanvas.height, 1920);
    const outCanvas = document.createElement('canvas');
    outCanvas.width = width;
    outCanvas.height = height;
    const ctx = outCanvas.getContext('2d');
    if (!ctx) {
      reject(new Error('2D canvas unavailable for snapshot export.'));
      return;
    }

    let settled = false;
    const captureFrame = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(fallbackTimer);
      try {
        ctx.drawImage(glCanvas, 0, 0, width, height);
        drawBroadcastHud(ctx, width, height, hud);
        outCanvas.toBlob(
          (blob) => {
            if (!blob) {
              reject(new Error('Failed to encode PNG snapshot.'));
              return;
            }
            resolve({
              kind: 'image',
              blob,
              url: URL.createObjectURL(blob),
              mimeType: 'image/png',
              extension: 'png',
              filename: buildClipFilename('baric-storm', 'png'),
              width,
              height,
              durationSec: 0,
              sizeBytes: blob.size,
            });
          },
          'image/png',
        );
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Snapshot capture failed.'));
      }
    };

    const fallbackTimer = window.setTimeout(captureFrame, 1200);
    map.once('render', captureFrame);
    map.triggerRepaint();
  });
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

export interface StartRecordingOptions {
  map: maplibregl.Map;
  mode: ClipMode;
  durationSec: number;
  getHud: () => ClipHudState;
  onProgress: (elapsedSec: number, progress01: number) => void;
  onComplete: (result: ClipExportResult) => void;
  onError: (message: string) => void;
}

/**
 * Records a crisp 30fps HD Storm Clip directly from MapLibre's live WebGL render pipeline
 * using an offscreen composite canvas + MediaRecorder (preferring native MP4 when supported,
 * gracefully falling back to WebM VP9/VP8). Zero server uploads, zero blank frames.
 */
export function startStormClipRecording(opts: StartRecordingOptions): StormClipSession {
  const { map, mode, durationSec, getHud, onProgress, onComplete, onError } = opts;
  const support = detectStormClipSupport();
  if (!support.canRecordVideo || !support.mimeType) {
    onError('Video recording is not supported in this browser. Try PNG Snapshot instead.');
    return { stop: () => {}, cancel: () => {} };
  }

  const glCanvas = map.getCanvas();
  const { width, height } = computeAlignedDimensions(glCanvas.width, glCanvas.height, 1280);

  // Double-buffered capture:
  // 1) `frameCanvas` grabs WebGL synchronously inside MapLibre's `render` callback (never blank!)
  // 2) `outCanvas` composites `frameCanvas` + HUD on every rAF tick so captureStream stays steady
  const frameCanvas = document.createElement('canvas');
  frameCanvas.width = width;
  frameCanvas.height = height;
  const frameCtx = frameCanvas.getContext('2d');

  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const ctx = outCanvas.getContext('2d');
  if (!ctx || !frameCtx) {
    onError('Unable to initialize video capture canvas.');
    return { stop: () => {}, cancel: () => {} };
  }

  const bgFill = getHud().theme === 'dark' ? '#060d1a' : '#f4f7fb';
  frameCtx.fillStyle = bgFill;
  frameCtx.fillRect(0, 0, width, height);
  ctx.fillStyle = bgFill;
  ctx.fillRect(0, 0, width, height);
  try {
    frameCtx.drawImage(glCanvas, 0, 0, width, height);
    ctx.drawImage(frameCanvas, 0, 0, width, height);
    drawBroadcastHud(ctx, width, height, getHud());
  } catch {
    // Will populate on first synchronous MapLibre render event
  }

  let stream: MediaStream;
  let recorder: MediaRecorder;
  try {
    stream = outCanvas.captureStream(30);
    recorder = new MediaRecorder(stream, { mimeType: support.mimeType });
  } catch (err) {
    onError(
      err instanceof Error
        ? `Unable to start video encoder: ${err.message}`
        : 'Unable to start video encoder.',
    );
    return { stop: () => {}, cancel: () => {} };
  }

  const chunks: BlobPart[] = [];
  const maxDurationSec = mode === 'free' ? 20 : Math.max(3, Math.min(20, durationSec));
  const startMs = performance.now();
  if (mode === 'orbit' && map.getMaxPitch() < 60) {
    map.setMaxPitch(75);
  }
  const startBearing = map.getBearing();
  const startPitch = map.getPitch();
  const targetOrbitPitch = Math.max(startPitch, 50);
  const orbitSweepDeg = 72; // Silky cinematic 72° drone orbit

  let finished = false;
  let cancelled = false;
  let rafId = 0;
  let lastTriggerMs = 0;
  let lastBlitMs = 0;
  let framesPainted = 0;

  // Synchronous WebGL blit inside MapLibre's render pass -> always grabs live pixels!
  const onMapRender = () => {
    if (finished) return;
    const now = performance.now();
    if (now - lastBlitMs < 30) return;
    lastBlitMs = now;
    try {
      frameCtx.drawImage(glCanvas, 0, 0, width, height);
    } catch {
      // Ignore transient resize copy error
    }
  };

  map.on('render', onMapRender);

  const cleanup = () => {
    finished = true;
    if (rafId) cancelAnimationFrame(rafId);
    map.off('render', onMapRender);
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
  };

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  recorder.onerror = () => {
    if (finished) return;
    cleanup();
    onError('Video recording failed unexpectedly. Try PNG Snapshot or shorter clip.');
  };

  recorder.onstop = () => {
    const elapsedSec = Math.max(0.5, (performance.now() - startMs) / 1000);
    cleanup();
    if (cancelled) return;
    const mime = recorder.mimeType || support.mimeType || 'video/webm';
    const ext: 'mp4' | 'webm' = mime.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type: mime });
    if (blob.size < 1024) {
      onError('Recorded clip was empty. Make sure the map tab stays visible while recording.');
      return;
    }
    onComplete({
      kind: 'video',
      blob,
      url: URL.createObjectURL(blob),
      mimeType: mime,
      extension: ext,
      filename: buildClipFilename('baric-storm-clip', ext),
      width,
      height,
      durationSec: Number(elapsedSec.toFixed(1)),
      sizeBytes: blob.size,
    });
  };

  const stop = () => {
    if (finished) return;
    finished = true;
    if (rafId) cancelAnimationFrame(rafId);
    map.off('render', onMapRender);
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        cleanup();
      }
    }
  };

  const cancel = () => {
    cancelled = true;
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        cleanup();
      }
    } else {
      cleanup();
    }
  };

  const tick = (now: number) => {
    if (finished) return;
    const elapsedSec = (now - startMs) / 1000;
    const progress01 = Math.min(1, elapsedSec / maxDurationSec);
    onProgress(elapsedSec, progress01);

    // Composite latest captured WebGL bitmap + live broadcast HUD every animation frame
    ctx.drawImage(frameCanvas, 0, 0, width, height);
    drawBroadcastHud(ctx, width, height, getHud());
    framesPainted++;

    if (mode === 'orbit' && now - lastTriggerMs >= 50) {
      lastTriggerMs = now;
      const eased = easeInOutCubic(progress01);
      const pitchRamp = Math.min(1, elapsedSec / 1.4);
      const nextPitch = startPitch + (targetOrbitPitch - startPitch) * easeInOutCubic(pitchRamp);
      map.jumpTo({
        bearing: startBearing + orbitSweepDeg * eased,
        pitch: nextPitch,
      });
    } else if (mode !== 'orbit' && now - lastTriggerMs >= 42) {
      lastTriggerMs = now;
      map.triggerRepaint();
    }

    if (elapsedSec >= maxDurationSec && (framesPainted >= 4 || elapsedSec >= maxDurationSec + 2.5)) {
      stop();
      return;
    }
    rafId = requestAnimationFrame(tick);
  };

  recorder.start(500);
  map.triggerRepaint();
  rafId = requestAnimationFrame(tick);

  return { stop, cancel };
}
