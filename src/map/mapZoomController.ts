import type * as maplibregl from 'maplibre-gl';

/** Tuned MapLibre scrollZoom rates: responsive trackpad scroll + crisp mouse-wheel notches. */
export const BARIC_TRACKPAD_ZOOM_RATE = 1 / 75;
export const BARIC_WHEEL_ZOOM_RATE = 1 / 260;

/** MapLibre's internal mouse-wheel sentinel multiple; synthetic trackpad deltas must avoid it. */
const MAPLIBRE_WHEEL_SENTINEL = 4.000244140625;
/** Deltas with |deltaY| < 4 lock MapLibre's ScrollZoomHandler directly into immediate trackpad mode. */
const TRACKPAD_LOCK_DELTA = 1.25;
/** Cap single-event zoom step so Ctrl+mechanical-wheel clicks stay smooth and controlled. */
const MAX_CTRL_PINCH_DELTA = 42;
/** Cap per-event Safari gesture scale ratio to avoid huge jumps on wake/glitches. */
const MIN_GESTURE_SCALE_RATIO = 0.65;
const MAX_GESTURE_SCALE_RATIO = 1.55;

export interface WheelDeltaLike {
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
}

export interface ZoomBounds {
  minZoom: number;
  maxZoom: number;
}

export interface SafariGestureEventLike extends Event {
  scale?: number;
  clientX?: number;
  clientY?: number;
}

export function readPositiveScale(e: SafariGestureEventLike): number {
  return typeof e.scale === 'number' && Number.isFinite(e.scale) && e.scale > 0 ? e.scale : 0;
}

export function resolveGestureClientPoint(
  e: SafariGestureEventLike,
  rect: DOMRect,
): { x: number; y: number } {
  const x =
    typeof e.clientX === 'number' && Number.isFinite(e.clientX)
      ? e.clientX
      : rect.left + rect.width * 0.5;
  const y =
    typeof e.clientY === 'number' && Number.isFinite(e.clientY)
      ? e.clientY
      : rect.top + rect.height * 0.5;
  return { x, y };
}

/** Normalizes WheelEvent deltaY across pixel, line, and page modes into CSS pixels. */
export function normalizeWheelDeltaPx(deltaY: number, deltaMode: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  if (deltaMode === 1) return deltaY * 40;
  if (deltaMode === 2) return deltaY * 400;
  return deltaY;
}

/**
 * Converts a browser `ctrlKey` pinch-to-zoom `wheel` event into a MapLibre trackpad-rate
 * pixel delta matching 1:1 physical pinch magnification (`scale = exp(-deltaY / 100)`).
 *
 * MapLibre's `ScrollZoomHandler` uses `scale = 2 / (1 + exp(-|d| * zoomRate))`, whose small-angle
 * slope is `zoomRate / 2`. Matching Chromium's `1/100` pinch slope requires `2 / (100 * zoomRate)`
 * (`1.5x` at `zoomRate = 1/75`). Large mechanical `Ctrl+wheel` notches (`|raw| >= 48` or line/page
 * mode) are clamped to a smooth, predictable click step.
 */
export function computeCtrlPinchWheelDelta(
  ev: WheelDeltaLike,
  zoomRate = BARIC_TRACKPAD_ZOOM_RATE,
): number {
  const raw = normalizeWheelDeltaPx(ev.deltaY, ev.deltaMode);
  if (raw === 0) return 0;

  const isDiscreteWheel = ev.deltaMode !== 0 || Math.abs(raw) >= 48;
  if (isDiscreteWheel) {
    return Math.sign(raw) * Math.min(MAX_CTRL_PINCH_DELTA, Math.max(24, Math.abs(raw) * 0.32));
  }

  const gain = 2 / (100 * zoomRate);
  const scaled = raw * gain;
  return Math.max(-MAX_CTRL_PINCH_DELTA, Math.min(MAX_CTRL_PINCH_DELTA, scaled));
}

/**
 * Converts a Safari `gesturechange` incremental scale ratio (`e.scale / prevScale`) into the
 * exact MapLibre `ScrollZoomHandler` trackpad pixel delta using the analytic inverse of
 * MapLibre's zoom sigmoid `r = 2 / (1 + exp(-|d| * zoomRate))`.
 */
export function computeSafariGestureWheelDelta(
  scaleRatio: number,
  zoomRate = BARIC_TRACKPAD_ZOOM_RATE,
): number {
  if (!Number.isFinite(scaleRatio) || scaleRatio <= 0 || Math.abs(scaleRatio - 1) < 1e-4) {
    return 0;
  }
  const clamped = Math.max(MIN_GESTURE_SCALE_RATIO, Math.min(MAX_GESTURE_SCALE_RATIO, scaleRatio));
  const r = clamped >= 1 ? clamped : 1 / clamped;
  const x = Math.log(r / (2 - r));
  const mag = x / zoomRate;
  return clamped >= 1 ? -mag : mag;
}

function avoidWheelSentinel(delta: number): number {
  if (delta === 0) return 0;
  const rem = Math.abs(delta % MAPLIBRE_WHEEL_SENTINEL);
  if (rem < 1e-4 || Math.abs(rem - MAPLIBRE_WHEEL_SENTINEL) < 1e-4) {
    return delta + (delta > 0 ? 0.017 : -0.017);
  }
  return delta;
}

/**
 * Splits a normalized trackpad pinch delta into 1 or 2 sub-deltas so the first event ALWAYS
 * satisfies `0 < |deltaY| < 4`, locking MapLibre's `ScrollZoomHandler` into immediate
 * `"trackpad"` mode (0 ms delay, zero `"wheel"` 4.5x slowdown under frame drops).
 */
export function splitTrackpadWheelDeltas(totalDelta: number): number[] {
  if (!Number.isFinite(totalDelta) || Math.abs(totalDelta) < 1e-4) return [];
  const safeTotal = avoidWheelSentinel(totalDelta);
  if (Math.abs(safeTotal) < 3.8) {
    return [safeTotal];
  }
  const first = Math.sign(safeTotal) * TRACKPAD_LOCK_DELTA;
  const rest = avoidWheelSentinel(safeTotal - first);
  return Math.abs(rest) < 1e-4 ? [first] : [first, rest];
}

/** Clamps a target zoom level safely inside `[minZoom, maxZoom]` and reports boundary flags. */
export function clampZoomTarget(
  target: number,
  bounds: ZoomBounds,
): { zoom: number; atMin: boolean; atMax: boolean } {
  const zoom = Math.max(bounds.minZoom, Math.min(bounds.maxZoom, target));
  return {
    zoom,
    atMin: zoom <= bounds.minZoom + 0.05,
    atMax: zoom >= bounds.maxZoom - 0.05,
  };
}

/**
 * Tunes MapLibre's `scrollZoom` rates and bridges two cross-browser trackpad pinch gaps:
 * 1. Chrome/Edge/Firefox `ctrlKey` pixel-mode pinch events -> guaranteed immediate `"trackpad"`
 *    classification at 1:1 physical magnification (never misclassified as slow mouse wheel!).
 * 2. macOS / iPadOS Safari `gesturestart`/`gesturechange`/`gestureend` trackpad pinch events ->
 *    prevented from zooming the browser tab and mapped cleanly onto MapLibre's native cursor-anchored
 *    Globe/Terrain zoom solver (guarded by active touch count so iOS touchscreens never double-zoom).
 */
export function attachTrackpadZoomEnhancer(map: maplibregl.Map): () => void {
  map.scrollZoom.setZoomRate(BARIC_TRACKPAD_ZOOM_RATE);
  map.scrollZoom.setWheelZoomRate(BARIC_WHEEL_ZOOM_RATE);

  const rootEl = map.getContainer();
  const canvasContainer = map.getCanvasContainer();
  const canvas = map.getCanvas();
  const syntheticEvents = new WeakSet<Event>();
  let activeTouches = 0;
  let lastGestureScale = 1;

  const dispatchTrackpadDeltas = (deltas: number[], clientX: number, clientY: number) => {
    for (const d of deltas) {
      const synth = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        deltaY: d,
        deltaMode: 0,
        ctrlKey: true,
      });
      syntheticEvents.add(synth);
      canvas.dispatchEvent(synth);
    }
  };

  const onWheelCapture = (e: WheelEvent) => {
    if (syntheticEvents.has(e)) return;
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    if (!canvasContainer.contains(e.target as Node | null)) return;
    if (!map.scrollZoom.isEnabled()) return;

    // Always block browser tab zoom when pinching over the map canvas
    e.preventDefault();
    e.stopImmediatePropagation();

    if (e.deltaY === 0) return;
    const totalDelta = computeCtrlPinchWheelDelta(e, BARIC_TRACKPAD_ZOOM_RATE);
    const parts = splitTrackpadWheelDeltas(totalDelta);
    if (parts.length > 0) {
      dispatchTrackpadDeltas(parts, e.clientX, e.clientY);
    }
  };

  const syncTouchCount = (e: TouchEvent) => {
    activeTouches = e.touches.length;
  };

  const onGestureStart = (raw: Event) => {
    const e = raw as SafariGestureEventLike;
    if (!canvasContainer.contains(e.target as Node | null)) return;
    e.preventDefault();
    lastGestureScale = readPositiveScale(e) || 1;
  };

  const onGestureChange = (raw: Event) => {
    const e = raw as SafariGestureEventLike;
    if (!canvasContainer.contains(e.target as Node | null)) return;
    e.preventDefault();
    if (!map.scrollZoom.isEnabled() || activeTouches > 0) return;
    const nextScale = readPositiveScale(e);
    if (nextScale <= 0 || lastGestureScale <= 0) return;
    const ratio = nextScale / lastGestureScale;
    lastGestureScale = nextScale;
    const parts = splitTrackpadWheelDeltas(
      computeSafariGestureWheelDelta(ratio, BARIC_TRACKPAD_ZOOM_RATE),
    );
    if (parts.length === 0) return;
    const pt = resolveGestureClientPoint(e, canvas.getBoundingClientRect());
    dispatchTrackpadDeltas(parts, pt.x, pt.y);
  };

  const onGestureEnd = (raw: Event) => {
    const e = raw as SafariGestureEventLike;
    if (!canvasContainer.contains(e.target as Node | null)) return;
    e.preventDefault();
    lastGestureScale = 1;
  };

  rootEl.addEventListener('wheel', onWheelCapture, { capture: true, passive: false });
  canvasContainer.addEventListener('touchstart', syncTouchCount, { passive: true });
  canvasContainer.addEventListener('touchend', syncTouchCount, { passive: true });
  canvasContainer.addEventListener('touchcancel', syncTouchCount, { passive: true });
  canvasContainer.addEventListener('gesturestart', onGestureStart, { passive: false });
  canvasContainer.addEventListener('gesturechange', onGestureChange, { passive: false });
  canvasContainer.addEventListener('gestureend', onGestureEnd, { passive: false });

  return () => {
    rootEl.removeEventListener('wheel', onWheelCapture, { capture: true });
    canvasContainer.removeEventListener('touchstart', syncTouchCount);
    canvasContainer.removeEventListener('touchend', syncTouchCount);
    canvasContainer.removeEventListener('touchcancel', syncTouchCount);
    canvasContainer.removeEventListener('gesturestart', onGestureStart);
    canvasContainer.removeEventListener('gesturechange', onGestureChange);
    canvasContainer.removeEventListener('gestureend', onGestureEnd);
  };
}

export interface MapZoomStepper {
  step: (delta: number) => void;
  reset: () => void;
}

/**
 * Accumulates rapid `+` / `-` zoom button clicks or keyboard presses into a smooth target zoom
 * so 3 quick clicks cleanly advance 3 full zoom levels without losing intermediate clicks.
 */
export function createMapZoomStepper(
  map: Pick<maplibregl.Map, 'getZoom' | 'getMinZoom' | 'getMaxZoom' | 'easeTo'>,
): MapZoomStepper {
  let pendingTarget: number | null = null;
  let lastStepMs = 0;

  return {
    step(delta: number) {
      const now = performance.now();
      const base = pendingTarget !== null && now - lastStepMs < 450 ? pendingTarget : map.getZoom();
      const { zoom: target } = clampZoomTarget(base + delta, {
        minZoom: map.getMinZoom(),
        maxZoom: map.getMaxZoom(),
      });
      pendingTarget = target;
      lastStepMs = now;
      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      map.easeTo(
        {
          zoom: target,
          duration: reduced ? 0 : 240,
          essential: true,
        },
        { originalEvent: { type: 'baric-zoom-control' } },
      );
    },
    reset() {
      pendingTarget = null;
    },
  };
}
