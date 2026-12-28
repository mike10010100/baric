import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as maplibregl from 'maplibre-gl';
import {
  attachFallbackWheelAndGestureZoom,
  computeFallbackWheelZoomDelta,
  computeTwoPointerMetrics,
} from '../src/map/fallbackZoomGestures';
import {
  attachTrackpadZoomEnhancer,
  BARIC_TRACKPAD_ZOOM_RATE,
  BARIC_WHEEL_ZOOM_RATE,
  clampZoomTarget,
  computeCtrlPinchWheelDelta,
  computeSafariGestureWheelDelta,
  createMapZoomStepper,
  normalizeWheelDeltaPx,
  splitTrackpadWheelDeltas,
} from '../src/map/mapZoomController';

class FakeEventTarget {
  private listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, fn: EventListener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: EventListener) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: Event): boolean {
    const set = this.listeners.get(ev.type);
    if (set) {
      for (const fn of set) {
        fn(ev);
      }
    }
    return !ev.defaultPrevented;
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeElement extends FakeEventTarget {
  private children = new Set<FakeElement>();

  addChild(child: FakeElement) {
    this.children.add(child);
  }

  contains(node: Node | null): boolean {
    if (!node) return false;
    if ((node as unknown) === this) return true;
    for (const c of this.children) {
      if (c.contains(node)) return true;
    }
    return false;
  }

  getBoundingClientRect() {
    return { left: 100, top: 50, width: 800, height: 600 };
  }
}

class FakeWheelEvent extends Event {
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly clientX: number;
  readonly clientY: number;
  stoppedImmediate = false;
  private customTarget: unknown;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      deltaY?: number;
      deltaMode?: number;
      ctrlKey?: boolean;
      altKey?: boolean;
      metaKey?: boolean;
      clientX?: number;
      clientY?: number;
      target?: unknown;
    } = {},
  ) {
    super(type, { bubbles: init.bubbles, cancelable: init.cancelable ?? true });
    this.deltaY = init.deltaY ?? 0;
    this.deltaMode = init.deltaMode ?? 0;
    this.ctrlKey = Boolean(init.ctrlKey);
    this.altKey = Boolean(init.altKey);
    this.metaKey = Boolean(init.metaKey);
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.customTarget = init.target ?? null;
  }

  override get target(): EventTarget | null {
    return (this.customTarget as EventTarget | null) ?? super.target;
  }

  override stopImmediatePropagation(): void {
    this.stoppedImmediate = true;
    super.stopImmediatePropagation();
  }
}

function makeGestureEvent(
  type: string,
  init: { scale?: number; clientX?: number; clientY?: number; target?: unknown },
): Event {
  const ev = new Event(type, { cancelable: true });
  Object.defineProperty(ev, 'scale', { value: init.scale });
  Object.defineProperty(ev, 'clientX', { value: init.clientX });
  Object.defineProperty(ev, 'clientY', { value: init.clientY });
  if (init.target !== undefined) {
    Object.defineProperty(ev, 'target', { value: init.target });
  }
  return ev;
}

const origWheelEvent = globalThis.WheelEvent;

afterEach(() => {
  if (origWheelEvent === undefined) {
    delete (globalThis as { WheelEvent?: unknown }).WheelEvent;
  } else {
    globalThis.WheelEvent = origWheelEvent;
  }
  vi.restoreAllMocks();
});

describe('mapZoomController pure math', () => {
  it('normalizes wheel deltas across pixel, line, page, zero, and non-finite inputs', () => {
    expect(normalizeWheelDeltaPx(0, 0)).toBe(0);
    expect(normalizeWheelDeltaPx(Number.NaN, 0)).toBe(0);
    expect(normalizeWheelDeltaPx(Number.POSITIVE_INFINITY, 1)).toBe(0);
    expect(normalizeWheelDeltaPx(-12.5, 0)).toBe(-12.5);
    expect(normalizeWheelDeltaPx(3, 1)).toBe(120);
    expect(normalizeWheelDeltaPx(-1, 2)).toBe(-400);
  });

  it('computes 1:1 physical pinch gain for continuous trackpad ctrl+wheel and clamps discrete notches', () => {
    expect(computeCtrlPinchWheelDelta({ deltaY: 0, deltaMode: 0, ctrlKey: true })).toBe(0);

    // At BARIC_TRACKPAD_ZOOM_RATE = 1/75, gain = 2 / (100 * 1/75) = 1.5
    const continuous = computeCtrlPinchWheelDelta({ deltaY: 6, deltaMode: 0, ctrlKey: true });
    expect(continuous).toBeCloseTo(9, 5);

    const continuousZoomIn = computeCtrlPinchWheelDelta({
      deltaY: -10,
      deltaMode: 0,
      ctrlKey: true,
    });
    expect(continuousZoomIn).toBeCloseTo(-15, 5);

    // Large continuous delta clamps at 42
    expect(computeCtrlPinchWheelDelta({ deltaY: 40, deltaMode: 0, ctrlKey: true })).toBe(42);

    // Mechanical Ctrl+wheel click (100px pixel mode or line mode) maps to controlled 24..42 step
    const discretePixel = computeCtrlPinchWheelDelta({ deltaY: 100, deltaMode: 0, ctrlKey: true });
    expect(discretePixel).toBeCloseTo(32, 5);
    const discreteLine = computeCtrlPinchWheelDelta({ deltaY: -3, deltaMode: 1, ctrlKey: true });
    expect(discreteLine).toBeCloseTo(-38.4, 5);
  });

  it('inverts MapLibre zoom sigmoid analytically for Safari gesturechange scale ratios', () => {
    expect(computeSafariGestureWheelDelta(1)).toBe(0);
    expect(computeSafariGestureWheelDelta(0)).toBe(0);
    expect(computeSafariGestureWheelDelta(-1.2)).toBe(0);
    expect(computeSafariGestureWheelDelta(Number.NaN)).toBe(0);

    // Zoom in (ratio > 1 -> negative deltaY)
    const dIn = computeSafariGestureWheelDelta(1.25, BARIC_TRACKPAD_ZOOM_RATE);
    expect(dIn).toBeLessThan(0);
    const recoveredIn = 2 / (1 + Math.exp(-Math.abs(dIn) * BARIC_TRACKPAD_ZOOM_RATE));
    expect(recoveredIn).toBeCloseTo(1.25, 5);

    // Zoom out (ratio < 1 -> positive deltaY)
    const dOut = computeSafariGestureWheelDelta(0.8, BARIC_TRACKPAD_ZOOM_RATE);
    expect(dOut).toBeGreaterThan(0);
    const recoveredOut = 1 / (2 / (1 + Math.exp(-Math.abs(dOut) * BARIC_TRACKPAD_ZOOM_RATE)));
    expect(recoveredOut).toBeCloseTo(0.8, 5);

    // Extreme glitch ratios are safely clamped to [0.65, 1.55]
    const extremeIn = computeSafariGestureWheelDelta(5.0, BARIC_TRACKPAD_ZOOM_RATE);
    const clampedIn = computeSafariGestureWheelDelta(1.55, BARIC_TRACKPAD_ZOOM_RATE);
    expect(extremeIn).toBeCloseTo(clampedIn, 5);
  });

  it('splits large trackpad deltas so the leading event has |deltaY| < 4 and avoids MapLibre wheel sentinel', () => {
    expect(splitTrackpadWheelDeltas(0)).toEqual([]);
    expect(splitTrackpadWheelDeltas(Number.NaN)).toEqual([]);

    // Small delta stays a single event
    expect(splitTrackpadWheelDeltas(-2.5)).toEqual([-2.5]);

    // Large delta splits with |first| < 4 and sums cleanly
    const parts = splitTrackpadWheelDeltas(12);
    expect(parts).toHaveLength(2);
    expect(Math.abs(parts[0])).toBeLessThan(4);
    expect(parts[0] + parts[1]).toBeCloseTo(12, 5);

    // Sentinel exact multiple (4.000244140625 * 3) is nudged so no piece hits % sentinel === 0
    const sentinel = 4.000244140625;
    const nudged = splitTrackpadWheelDeltas(sentinel * 3);
    expect(nudged).toHaveLength(2);
    for (const p of nudged) {
      expect(Math.abs(p % sentinel)).toBeGreaterThan(1e-4);
    }
  });

  it('computes proportional fallback wheel deltas across trackpad scroll, mouse wheel, and ctrl pinch', () => {
    expect(computeFallbackWheelZoomDelta({ deltaY: 0, deltaMode: 0, ctrlKey: false })).toBe(0);

    // Smooth two-finger trackpad scroll (negative deltaY zooms in)
    const smoothIn = computeFallbackWheelZoomDelta({ deltaY: -20, deltaMode: 0, ctrlKey: false });
    expect(smoothIn).toBeGreaterThan(0);
    expect(smoothIn).toBeLessThan(0.2);

    // Discrete mechanical wheel click
    const wheelOut = computeFallbackWheelZoomDelta({ deltaY: 100, deltaMode: 0, ctrlKey: false });
    expect(wheelOut).toBeCloseTo(-0.48, 5);

    // Continuous ctrl+wheel trackpad pinch
    const pinchOut = computeFallbackWheelZoomDelta({ deltaY: 20, deltaMode: 0, ctrlKey: true });
    expect(pinchOut).toBeCloseTo(-20 / (100 * Math.LN2), 5);

    // Discrete ctrl+wheel click
    const ctrlWheel = computeFallbackWheelZoomDelta({ deltaY: -120, deltaMode: 0, ctrlKey: true });
    expect(ctrlWheel).toBeCloseTo(0.45, 5);
  });

  it('clamps zoom targets and reports boundary flags', () => {
    expect(clampZoomTarget(6, { minZoom: 1.4, maxZoom: 18 })).toEqual({
      zoom: 6,
      atMin: false,
      atMax: false,
    });
    expect(clampZoomTarget(0.5, { minZoom: 1.4, maxZoom: 18 })).toEqual({
      zoom: 1.4,
      atMin: true,
      atMax: false,
    });
    expect(clampZoomTarget(22, { minZoom: 1.4, maxZoom: 18 })).toEqual({
      zoom: 18,
      atMin: false,
      atMax: true,
    });
  });

  it('computes two-pointer pinch distance and midpoint only when 2 pointers are active', () => {
    expect(computeTwoPointerMetrics(new Map())).toBeNull();
    expect(computeTwoPointerMetrics(new Map([[1, { x: 0, y: 0 }]]))).toBeNull();

    const m = computeTwoPointerMetrics(
      new Map([
        [1, { x: 10, y: 20 }],
        [2, { x: 40, y: 60 }],
      ]),
    );
    expect(m).toEqual({ dist: 50, midX: 25, midY: 40 });
  });
});

describe('createMapZoomStepper', () => {
  it('accumulates rapid consecutive clicks, clamps at bounds, and resets on external zoom', () => {
    let currentZoom = 5;
    const easeCalls: Array<{ zoom: number; duration: number; origType: string }> = [];
    const mockMap = {
      getZoom: () => currentZoom,
      getMinZoom: () => 1.4,
      getMaxZoom: () => 7.5,
      easeTo: (
        opts: { zoom?: number; duration?: number },
        eventData?: { originalEvent?: { type?: string } },
      ) => {
        easeCalls.push({
          zoom: opts.zoom ?? currentZoom,
          duration: opts.duration ?? -1,
          origType: eventData?.originalEvent?.type ?? '',
        });
      },
    } as unknown as Pick<maplibregl.Map, 'getZoom' | 'getMinZoom' | 'getMaxZoom' | 'easeTo'>;

    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const stepper = createMapZoomStepper(mockMap);
    stepper.step(1);
    now += 80;
    stepper.step(1);
    now += 80;
    stepper.step(1); // Should clamp at 7.5

    expect(easeCalls.map((c) => c.zoom)).toEqual([6, 7, 7.5]);
    expect(easeCalls.every((c) => c.origType === 'baric-zoom-control')).toBe(true);

    // Reset clears pending accumulation and reads live getZoom()
    currentZoom = 4.2;
    stepper.reset();
    now += 50;
    stepper.step(-1);
    expect(easeCalls[3].zoom).toBeCloseTo(3.2, 5);
  });
});

describe('attachTrackpadZoomEnhancer', () => {
  it('tunes scrollZoom rates, normalizes ctrl+wheel pinches, bridges Safari gestures, and cleans up', () => {
    globalThis.WheelEvent = FakeWheelEvent as unknown as typeof WheelEvent;

    const rootEl = new FakeElement();
    const canvasContainer = new FakeElement();
    const canvas = new FakeElement();
    const outsideHud = new FakeElement();
    canvasContainer.addChild(canvas);
    rootEl.addChild(canvasContainer);
    rootEl.addChild(outsideHud);

    const receivedCanvasDeltas: number[] = [];
    canvas.addEventListener('wheel', (ev) => {
      receivedCanvasDeltas.push((ev as unknown as FakeWheelEvent).deltaY);
    });

    const setZoomRate = vi.fn<(rate: number) => void>();
    const setWheelZoomRate = vi.fn<(rate: number) => void>();
    let scrollEnabled = true;
    const mockMap = {
      scrollZoom: {
        setZoomRate,
        setWheelZoomRate,
        isEnabled: () => scrollEnabled,
      },
      getContainer: () => rootEl as unknown as HTMLElement,
      getCanvasContainer: () => canvasContainer as unknown as HTMLElement,
      getCanvas: () => canvas as unknown as HTMLCanvasElement,
    } as unknown as maplibregl.Map;

    const cleanup = attachTrackpadZoomEnhancer(mockMap);
    expect(setZoomRate).toHaveBeenCalledWith(BARIC_TRACKPAD_ZOOM_RATE);
    expect(setWheelZoomRate).toHaveBeenCalledWith(BARIC_WHEEL_ZOOM_RATE);

    // 1. Ctrl+wheel pinch over canvas is prevented and split with |first| < 4
    const pinchEv = new FakeWheelEvent('wheel', {
      deltaY: 6,
      deltaMode: 0,
      ctrlKey: true,
      clientX: 300,
      clientY: 220,
      target: canvas,
    });
    rootEl.dispatchEvent(pinchEv);
    expect(pinchEv.defaultPrevented).toBe(true);
    expect(pinchEv.stoppedImmediate).toBe(true);
    expect(receivedCanvasDeltas).toHaveLength(2);
    expect(Math.abs(receivedCanvasDeltas[0])).toBeLessThan(4);
    expect(receivedCanvasDeltas[0] + receivedCanvasDeltas[1]).toBeCloseTo(9, 5);

    // 2. Non-ctrl wheel passes through untouched
    receivedCanvasDeltas.length = 0;
    const scrollEv = new FakeWheelEvent('wheel', {
      deltaY: 12,
      ctrlKey: false,
      target: canvas,
    });
    rootEl.dispatchEvent(scrollEv);
    expect(scrollEv.defaultPrevented).toBe(false);
    expect(receivedCanvasDeltas).toHaveLength(0);

    // 3. Ctrl+wheel outside canvasContainer (e.g. drawer) is untouched
    const outsideEv = new FakeWheelEvent('wheel', {
      deltaY: 6,
      ctrlKey: true,
      target: outsideHud,
    });
    rootEl.dispatchEvent(outsideEv);
    expect(outsideEv.defaultPrevented).toBe(false);

    // 4. Safari trackpad gesturestart/gesturechange/gestureend zooms when no touches active
    const gs = makeGestureEvent('gesturestart', { scale: 1, target: canvas });
    canvasContainer.dispatchEvent(gs);
    expect(gs.defaultPrevented).toBe(true);

    const gc = makeGestureEvent('gesturechange', {
      scale: 1.25,
      clientX: 400,
      clientY: 300,
      target: canvas,
    });
    canvasContainer.dispatchEvent(gc);
    expect(gc.defaultPrevented).toBe(true);
    expect(receivedCanvasDeltas.length).toBeGreaterThan(0);
    const totalGestureDelta = receivedCanvasDeltas.reduce((a, b) => a + b, 0);
    expect(totalGestureDelta).toBeLessThan(0); // zooming in

    // 5. While iOS touch fingers are active, gesturechange prevents page zoom but skips synthetic wheel
    receivedCanvasDeltas.length = 0;
    const ts = new Event('touchstart');
    Object.defineProperty(ts, 'touches', { value: [{}, {}] });
    canvasContainer.dispatchEvent(ts);

    const gcTouch = makeGestureEvent('gesturechange', { scale: 1.5, target: canvas });
    canvasContainer.dispatchEvent(gcTouch);
    expect(gcTouch.defaultPrevented).toBe(true);
    expect(receivedCanvasDeltas).toHaveLength(0);

    const te = new Event('touchend');
    Object.defineProperty(te, 'touches', { value: [] });
    canvasContainer.dispatchEvent(te);
    canvasContainer.dispatchEvent(makeGestureEvent('gestureend', { scale: 1, target: canvas }));

    // 6. When scrollZoom is disabled, ctrl+wheel is ignored
    scrollEnabled = false;
    const disabledEv = new FakeWheelEvent('wheel', {
      deltaY: 6,
      ctrlKey: true,
      target: canvas,
    });
    rootEl.dispatchEvent(disabledEv);
    expect(receivedCanvasDeltas).toHaveLength(0);

    // 7. Cleanup removes all listeners cleanly
    cleanup();
    expect(rootEl.listenerCount('wheel')).toBe(0);
    expect(canvasContainer.listenerCount('gesturechange')).toBe(0);
    expect(canvasContainer.listenerCount('touchstart')).toBe(0);
  });
});

describe('attachFallbackWheelAndGestureZoom', () => {
  it('handles non-passive wheel and Safari gestures on 2D fallback stage and respects active touch guard', () => {
    const stage = new FakeElement();
    const calls: Array<{ delta: number; focalPx: { x: number; y: number } }> = [];
    let touchActive = false;

    const cleanup = attachFallbackWheelAndGestureZoom(
      stage as unknown as HTMLElement,
      (delta, focalPx) => calls.push({ delta, focalPx }),
      () => touchActive,
    );

    const wheelEv = new FakeWheelEvent('wheel', {
      deltaY: 100,
      deltaMode: 0,
      ctrlKey: false,
      clientX: 350,
      clientY: 250,
    });
    stage.dispatchEvent(wheelEv);
    expect(wheelEv.defaultPrevented).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].delta).toBeCloseTo(-0.48, 5);
    expect(calls[0].focalPx).toEqual({ x: 250, y: 200 });

    // Safari trackpad gesture zooms smoothly around cursor
    stage.dispatchEvent(makeGestureEvent('gesturestart', { scale: 1 }));
    stage.dispatchEvent(
      makeGestureEvent('gesturechange', { scale: 1.4, clientX: 500, clientY: 350 }),
    );
    expect(calls).toHaveLength(2);
    expect(calls[1].delta).toBeCloseTo(Math.log2(1.4), 5);
    expect(calls[1].focalPx).toEqual({ x: 400, y: 300 });

    // Guard skips Safari gesture when touch pointers are active
    touchActive = true;
    stage.dispatchEvent(makeGestureEvent('gesturechange', { scale: 1.6 }));
    expect(calls).toHaveLength(2);

    stage.dispatchEvent(makeGestureEvent('gestureend', { scale: 1 }));
    cleanup();
    expect(stage.listenerCount('wheel')).toBe(0);
    expect(stage.listenerCount('gesturechange')).toBe(0);
  });
});
