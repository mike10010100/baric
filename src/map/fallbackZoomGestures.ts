import {
  normalizeWheelDeltaPx,
  readPositiveScale,
  resolveGestureClientPoint,
  type SafariGestureEventLike,
  type WheelDeltaLike,
} from './mapZoomController';

const MIN_GESTURE_SCALE_RATIO = 0.65;
const MAX_GESTURE_SCALE_RATIO = 1.55;

/**
 * Computes a proportional, smooth zoom delta for the zero-WebGL 2D Safe Mode fallback map
 * across mouse wheels, two-finger trackpad scroll, and `ctrlKey` trackpad pinch.
 */
export function computeFallbackWheelZoomDelta(ev: WheelDeltaLike): number {
  const raw = normalizeWheelDeltaPx(ev.deltaY, ev.deltaMode);
  if (raw === 0) return 0;

  if (ev.ctrlKey) {
    const isDiscrete = ev.deltaMode !== 0 || Math.abs(raw) >= 48;
    const rawZoom = isDiscrete ? -Math.sign(raw) * 0.45 : -raw / (100 * Math.LN2);
    return Math.max(-0.65, Math.min(0.65, rawZoom));
  }

  // Smooth continuous trackpad scroll vs crisp discrete mouse-wheel click (~0.48 zoom/notch)
  const isDiscreteWheel = ev.deltaMode !== 0 || Math.abs(raw) >= 48;
  if (isDiscreteWheel) {
    const clicks = Math.max(-2, Math.min(2, raw / 100));
    return -clicks * 0.48;
  }
  return Math.max(-0.45, Math.min(0.45, -raw * 0.0065));
}

/**
 * Attaches non-passive wheel + Safari trackpad gesture listeners to the zero-WebGL 2D fallback map
 * stage so trackpad pinch/scroll zoom smoothly without triggering browser tab zoom.
 */
export function attachFallbackWheelAndGestureZoom(
  stageEl: HTMLElement,
  onZoomDelta: (delta: number, focalPx: { x: number; y: number }) => void,
  hasActiveTouchPointers: () => boolean,
): () => void {
  let lastScale = 1;

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const delta = computeFallbackWheelZoomDelta(e);
    if (delta === 0) return;
    const r = stageEl.getBoundingClientRect();
    onZoomDelta(delta, { x: e.clientX - r.left, y: e.clientY - r.top });
  };

  const onGestureStart = (raw: Event) => {
    const e = raw as SafariGestureEventLike;
    e.preventDefault();
    lastScale = readPositiveScale(e) || 1;
  };

  const onGestureChange = (raw: Event) => {
    const e = raw as SafariGestureEventLike;
    e.preventDefault();
    if (hasActiveTouchPointers()) return;
    const nextScale = readPositiveScale(e);
    if (nextScale <= 0 || lastScale <= 0) return;
    const ratio = Math.max(
      MIN_GESTURE_SCALE_RATIO,
      Math.min(MAX_GESTURE_SCALE_RATIO, nextScale / lastScale),
    );
    lastScale = nextScale;
    const delta = Math.log2(ratio);
    if (Math.abs(delta) < 1e-4) return;
    const rect = stageEl.getBoundingClientRect();
    const pt = resolveGestureClientPoint(e, rect);
    onZoomDelta(delta, { x: pt.x - rect.left, y: pt.y - rect.top });
  };

  const onGestureEnd = (raw: Event) => {
    raw.preventDefault();
    lastScale = 1;
  };

  stageEl.addEventListener('wheel', onWheel, { passive: false });
  stageEl.addEventListener('gesturestart', onGestureStart, { passive: false });
  stageEl.addEventListener('gesturechange', onGestureChange, { passive: false });
  stageEl.addEventListener('gestureend', onGestureEnd, { passive: false });

  return () => {
    stageEl.removeEventListener('wheel', onWheel);
    stageEl.removeEventListener('gesturestart', onGestureStart);
    stageEl.removeEventListener('gesturechange', onGestureChange);
    stageEl.removeEventListener('gestureend', onGestureEnd);
  };
}

/** Computes pairwise distance and midpoint for a 2-finger touch pinch gesture. */
export function computeTwoPointerMetrics(
  pointers: ReadonlyMap<number, { x: number; y: number }>,
): { dist: number; midX: number; midY: number } | null {
  if (pointers.size !== 2) return null;
  const iter = pointers.values();
  const a = iter.next().value;
  const b = iter.next().value;
  if (!a || !b) return null;
  return {
    dist: Math.hypot(b.x - a.x, b.y - a.y),
    midX: (a.x + b.x) * 0.5,
    midY: (a.y + b.y) * 0.5,
  };
}
