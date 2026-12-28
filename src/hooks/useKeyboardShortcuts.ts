import { useEffect, useRef } from 'react';
import { hasOpenBlockingOverlay } from '../utils/a11y';

export interface UseKeyboardShortcutsOptions {
  hasActiveAlert: boolean;
  alertCenterOpen: boolean;
  rhiMode: boolean;
  measureMode: boolean;
  tripPickingSlot: boolean;
  locationInspectorOpen?: boolean;
  tripOpen: boolean;
  clipOpen: boolean;
  proMode: boolean;
  proPanelOpen: boolean;
  isSingleWsr: boolean;
  hasLevel2Scans: () => boolean;
  onClearActiveAlert: () => void;
  onCloseAlertCenter: () => void;
  onResetRhi: () => void;
  onClearMeasure: () => void;
  onClearTripPickingSlot: () => void;
  onCloseTrip: () => void;
  onCloseClip: () => void;
  onCloseProPanel: () => void;
  onCloseLocationInspector: () => void;
  onTogglePlay: () => void;
  onStepLevel2Scan: (delta: -1 | 1) => void;
  onStepCompositeFrame: (delta: -1 | 1) => void;
  onToggleView3D: () => void;
  onCycleBasemap: () => void;
  onTogglePro: () => void;
  onToggleWind: () => void;
  onToggleClouds: () => void;
  onToggleAlertCenter: () => void;
  onToggleIsobars: () => void;
  onToggleFronts: () => void;
  onToggleMetars: () => void;
  onCycleAirQuality: () => void;
  onCyclePrecipAccum: () => void;
  onToggleTropical: () => void;
  onToggleTemp: () => void;
  onToggleWaves: () => void;
  onToggleMeasureMode: () => void;
  onToggleFuture: () => void;
  onToggleStormTracks: () => void;
  onToggleLightning: () => void;
  onToggleRhi: () => void;
  onToggleSplitView: () => void;
  onToggleVolumetric3D: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
}

const ARIA_WIDGET_SELECTOR =
  '[role="radiogroup"], [role="menu"], [role="listbox"], [role="combobox"], [role="slider"], [role="tablist"]';

function isEditableTarget(targetEl: HTMLElement | null): boolean {
  const tag = targetEl?.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    Boolean(targetEl?.isContentEditable)
  );
}

function isCompactViewport(): boolean {
  return window.matchMedia?.('(max-width: 820px)').matches ?? false;
}

function handleEscapeAction(ctx: UseKeyboardShortcutsOptions): void {
  if (ctx.hasActiveAlert) {
    ctx.onClearActiveAlert();
  } else if (ctx.alertCenterOpen) {
    ctx.onCloseAlertCenter();
  } else if (ctx.rhiMode) {
    ctx.onResetRhi();
  } else if (ctx.measureMode) {
    ctx.onClearMeasure();
  } else if (ctx.tripPickingSlot) {
    ctx.onClearTripPickingSlot();
  } else if (ctx.locationInspectorOpen) {
    ctx.onCloseLocationInspector();
  } else if (ctx.tripOpen) {
    ctx.onCloseTrip();
  } else if (ctx.clipOpen) {
    ctx.onCloseClip();
  } else if (ctx.proMode && ctx.proPanelOpen && isCompactViewport()) {
    ctx.onCloseProPanel();
  } else {
    ctx.onCloseLocationInspector();
  }
}

function stepTimeline(delta: -1 | 1, ctx: UseKeyboardShortcutsOptions): void {
  if (ctx.isSingleWsr && ctx.hasLevel2Scans()) {
    ctx.onStepLevel2Scan(delta);
  } else {
    ctx.onStepCompositeFrame(delta);
  }
}

function handleZoomKeyShortcut(
  e: KeyboardEvent,
  isMapCanvasFocused: boolean,
  ctx: UseKeyboardShortcutsOptions,
): boolean {
  if (isMapCanvasFocused || e.metaKey || e.ctrlKey || e.altKey) return false;
  if ((e.key === '+' || e.key === '=') && ctx.onZoomIn) {
    e.preventDefault();
    ctx.onZoomIn();
    return true;
  }
  if ((e.key === '-' || e.key === '_') && ctx.onZoomOut) {
    e.preventDefault();
    ctx.onZoomOut();
    return true;
  }
  return false;
}

function handleStepOrPlayAction(
  e: KeyboardEvent,
  targetEl: HTMLElement | null,
  ctx: UseKeyboardShortcutsOptions,
): boolean {
  const isMapCanvasFocused =
    targetEl instanceof Element && targetEl.classList.contains('maplibregl-canvas');
  const tag = targetEl?.tagName;

  if (e.code === 'Space') {
    if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
    e.preventDefault();
    ctx.onTogglePlay();
    return true;
  }

  const isPrev = (e.key === 'ArrowLeft' && !isMapCanvasFocused && !e.shiftKey) || e.key === '[';
  if (isPrev) {
    e.preventDefault();
    stepTimeline(-1, ctx);
    return true;
  }

  const isNext = (e.key === 'ArrowRight' && !isMapCanvasFocused && !e.shiftKey) || e.key === ']';
  if (isNext) {
    e.preventDefault();
    stepTimeline(1, ctx);
    return true;
  }

  return handleZoomKeyShortcut(e, isMapCanvasFocused, ctx);
}

function handleSingleKeyShortcut(key: string, ctx: UseKeyboardShortcutsOptions): void {
  const handlers: Record<string, (() => void) | undefined> = {
    '3': ctx.onToggleView3D,
    b: ctx.onCycleBasemap,
    n: ctx.onTogglePro,
    p: ctx.onTogglePro,
    w: ctx.onToggleWind,
    c: ctx.onToggleClouds,
    a: ctx.onToggleAlertCenter,
    i: ctx.onToggleIsobars,
    g: ctx.onToggleFronts,
    k: ctx.onToggleMetars,
    q: ctx.onCycleAirQuality,
    r: ctx.onCyclePrecipAccum,
    h: ctx.onToggleTropical,
    e: ctx.onToggleTemp,
    o: ctx.onToggleWaves,
    m: ctx.onToggleMeasureMode,
    f: ctx.onToggleFuture,
    t: ctx.onToggleStormTracks,
    l: ctx.onToggleLightning,
  };
  const direct = handlers[key];
  if (direct) {
    direct();
    return;
  }
  if (!ctx.isSingleWsr) return;
  if (key === 'x') ctx.onToggleRhi();
  else if (key === 's') ctx.onToggleSplitView();
  else if (key === 'v') ctx.onToggleVolumetric3D();
}

function processKeyDown(e: KeyboardEvent, ctx: UseKeyboardShortcutsOptions): void {
  const targetEl = e.target as HTMLElement | null;
  if (isEditableTarget(targetEl)) return;

  if (e.key === 'Escape') {
    handleEscapeAction(ctx);
    return;
  }

  if (ctx.hasActiveAlert || ctx.alertCenterOpen || hasOpenBlockingOverlay()) return;
  if (targetEl instanceof Element && targetEl.closest(ARIA_WIDGET_SELECTOR)) return;

  if (handleStepOrPlayAction(e, targetEl, ctx)) return;

  if (!e.metaKey && !e.ctrlKey && !e.altKey) {
    handleSingleKeyShortcut(e.key.toLowerCase(), ctx);
  }
}

export function useKeyboardShortcuts(options: UseKeyboardShortcutsOptions): void {
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => processKeyDown(e, optionsRef.current);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
