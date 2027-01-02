import type React from 'react';

/**
 * Standard WAI-ARIA radiogroup arrow-key navigation handler.
 * Moves focus and activates the next/previous [role="radio"] within the group,
 * stopping propagation so global map/timeline shortcuts never hijack radiogroups.
 */
export function handleRadioGroupKeyDown(e: React.KeyboardEvent<HTMLElement>): void {
  const key = e.key;
  if (
    key !== 'ArrowRight' &&
    key !== 'ArrowDown' &&
    key !== 'ArrowLeft' &&
    key !== 'ArrowUp' &&
    key !== 'Home' &&
    key !== 'End'
  ) {
    return;
  }
  const group = e.currentTarget;
  const radios = Array.from(
    group.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'),
  );
  if (radios.length === 0) return;

  const currentIdx = radios.findIndex((el) => el === document.activeElement);
  let nextIdx = currentIdx;
  if (key === 'Home') {
    nextIdx = 0;
  } else if (key === 'End') {
    nextIdx = radios.length - 1;
  } else if (key === 'ArrowRight' || key === 'ArrowDown') {
    nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % radios.length;
  } else {
    nextIdx = currentIdx <= 0 ? radios.length - 1 : currentIdx - 1;
  }

  const target = radios[nextIdx];
  if (!target) return;
  e.preventDefault();
  e.stopPropagation();
  target.focus();
  target.click();
}

/**
 * Returns true if any modal <dialog>, top-layer [popover], or floating [role="menu"]
 * is currently open, so global single-key shortcuts stay cleanly paused.
 */
export function hasOpenBlockingOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('dialog[open]')) return true;
  if (document.querySelector('[role="menu"]')) return true;
  for (const id of ['baric-settings-popover', 'baric-mobile-layers-sheet']) {
    const pop = document.getElementById(id);
    if (!pop) continue;
    try {
      if (pop.matches(':popover-open') || pop.classList.contains(':popover-open')) {
        return true;
      }
    } catch {
      if (pop.classList.contains(':popover-open')) return true;
    }
  }
  return false;
}
