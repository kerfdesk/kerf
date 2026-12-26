// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What Select (./Select.tsx) works out without a DOM: which row an arrow, a page key or a typed letter lands on, and where the list goes. Plain code, so the rules are tested
// without a browser (tests/v123-select.test.mjs).

/** The most rows the list shows before it scrolls, in pixels of height. */
export const MAX_LIST_PX = 288;
/** The gap between the button and the list, and the least gap kept to the window's edge. */
export const GAP = 4;
export const EDGE = 4;

/** The next enabled option from `from` in the direction `step`, stopping at the ends (-1 when there is none). */
export function stepOption(options: readonly { disabled?: boolean }[], from: number, step: 1 | -1): number {
  for (let i = from + step; i >= 0 && i < options.length; i += step) if (!options[i].disabled) return i;
  return -1;
}

/** The first enabled option from `from` (inclusive) in the direction `step`, or -1. */
export function edgeOption(options: readonly { disabled?: boolean }[], from: number, step: 1 | -1): number {
  for (let i = from; i >= 0 && i < options.length; i += step) if (!options[i].disabled) return i;
  return -1;
}

/** Moves `count` enabled options from `from` in the direction `step`, stopping at the end (a `from` of -1 or the length starts from the edge). */
export function moveOption(options: readonly { disabled?: boolean }[], from: number, step: 1 | -1, count = 1): number {
  let at = from;
  for (let n = 0; n < count; n += 1) {
    const next = stepOption(options, at, step);
    if (next < 0) break;
    at = next;
  }
  return at;
}

/**
 * The option a typed prefix jumps to: the first enabled option, after `active` (round the end), whose label starts with it. One letter typed again (or typed over and
 * over) moves on to the next option of that letter; a longer prefix may stay on the active one.
 */
export function typeAheadOption(options: readonly { label: string; disabled?: boolean }[], active: number, typed: string): number {
  const wanted = typed.toLowerCase();
  const prefix = wanted.length > 1 && [...wanted].every((c) => c === wanted[0]) ? wanted[0] : wanted;
  const from = prefix.length === 1 ? active + 1 : active;
  for (let n = 0; n < options.length; n += 1) {
    const i = (((from + n) % options.length) + options.length) % options.length;
    if (!options[i].disabled && options[i].label.toLowerCase().startsWith(prefix)) return i;
  }
  return -1;
}

/** Where the list goes: under the button, inside the window, above the button when it does not fit below and there is more room above. */
export function placeList(box: { left: number; top: number; bottom: number; width: number }, own: { width: number; height: number }, win: { width: number; height: number }): { left: number; top: number; width: number; maxHeight: number } {
  const below = win.height - box.bottom - GAP - EDGE;
  const above = box.top - GAP - EDGE;
  const want = Math.min(own.height, MAX_LIST_PX);
  const up = want > below && above > below;
  const room = up ? above : below;
  const maxHeight = Math.max(72, Math.min(MAX_LIST_PX, room));
  const height = Math.min(want, maxHeight);
  const width = Math.min(Math.max(box.width, own.width), win.width - 2 * EDGE);
  return {
    left: Math.max(EDGE, Math.min(box.left, win.width - width - EDGE)),
    top: Math.max(EDGE, up ? box.top - GAP - height : Math.min(box.bottom + GAP, win.height - height - EDGE)),
    width,
    maxHeight,
  };
}
