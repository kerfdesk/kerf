// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The pure half of the calm book (src/bookCalm.ts has the page's one drawn book and the hooks): the saved choice of Setup → Workspace →
// Book refresh, the pacer of drawn frames, the shift of a side of the book between two frames and the slide of its rows. No store in here.

import { useSyncExternalStore } from "react";
import { prefsStore, type Section } from "./prefsStore.ts";

export type BookRefresh = "calm" | "live";
export const BOOK_REFRESH_SECTION = "book_refresh";
/** Calm: one drawn frame of the book per this many ms at most (4 a second). */
export const CALM_BOOK_MS = 250;
/** Calm: the slide of the rows and the easing of a depth bar, ms. */
export const BOOK_SLIDE_MS = 120;
/** Calm: the least time between two pulses of one row, ms. */
export const CALM_PULSE_GAP_MS = 500;
/** The largest move of the touch, in ticks and in rows, that slides; a larger one is drawn at once. */
export const SLIDE_MAX_ROWS = 3;

export const BOOK_REFRESH_HINT =
  "Calm draws the order book and the DOM four times a second, the rows sliding into place; Live draws every update. Only the drawing: orders, Smart Maker and the prices of the Order panel always use the live book.";

let fallback: BookRefresh = "calm";

/** What the desk draws while the settings have no choice: Calm. The sandbox's tests ask for Live (`?book=live`, src/demo/install.ts): a default, not a saved setting. */
export function setDefaultBookRefresh(mode: BookRefresh): void {
  fallback = mode;
}

/** The saved choice, read leniently: no choice (a new folder, and every desk from before 1.3.0) or anything else is the default, Calm. */
export function parseBookRefresh(section: unknown): BookRefresh {
  const mode = typeof section === "object" && section !== null && (section as Section).v === 1 ? (section as Section).mode : null;
  return mode === "live" || mode === "calm" ? mode : fallback;
}

export const currentBookRefresh = (): BookRefresh => parseBookRefresh(prefsStore.get(BOOK_REFRESH_SECTION));
export const saveBookRefresh = (mode: BookRefresh): void => {
  prefsStore.save(BOOK_REFRESH_SECTION, { v: 1, mode });
};
export const useBookRefresh = (): BookRefresh => useSyncExternalStore(prefsStore.subscribe, currentBookRefresh);

/** What a pacer needs of the world: a clock and a timer (the page's, or a test's). */
export interface PacerClock {
  now: () => number;
  later: (fn: () => void, ms: number) => unknown;
  cancel: (handle: unknown) => void;
}

/**
 * A pacer of drawn frames: `push` hands it each book, `draw` gets the ones to draw. With a gap of 0 (Live) every book is drawn at once.
 * Otherwise a book is drawn at once when `gap` has passed since the last drawn one, or when it is another market's (or none); else it is
 * kept, and the last one kept is drawn when the gap is over. `flush` draws a kept book now (Calm turned to Live).
 */
export function createPacer<T extends { coin: string } | null>(clock: PacerClock, gap: () => number, draw: (value: T) => void) {
  let shownKey: string | null | undefined;
  let lastAt = -Infinity;
  let pending: { value: T } | null = null;
  let timer: unknown = null;
  const show = (value: T) => {
    pending = null;
    if (timer !== null) clock.cancel(timer);
    timer = null;
    shownKey = value?.coin ?? null;
    lastAt = clock.now();
    draw(value);
  };
  return {
    push(value: T) {
      const wait = gap();
      const key = value?.coin ?? null;
      const now = clock.now();
      if (wait <= 0 || key !== shownKey || key === null || now - lastAt >= wait) {
        show(value);
        return;
      }
      pending = { value };
      if (timer === null)
        timer = clock.later(() => {
          timer = null;
          if (pending) show(pending.value);
        }, lastAt + wait - now);
    },
    flush() {
      if (pending) show(pending.value);
    },
  };
}

/**
 * How many rows a side of the book moved between two drawn frames, from the prices of its levels, the touch first (bids high to low, asks
 * low to high): positive when levels came in at the touch and the rows moved away from the spread, negative when levels at the touch went
 * and the rows moved towards it, 0 for no move, another market, or a move of the touch of more than `SLIDE_MAX_ROWS` ticks or rows.
 */
export function sideShift(before: readonly number[] | null, after: readonly number[], tick: number): number {
  if (!before || before.length === 0 || after.length === 0 || !(tick > 0)) return 0;
  const was = before[0];
  const is = after[0];
  if (was === is) return 0;
  const ticks = Math.round(Math.abs(is - was) / tick);
  if (ticks < 1 || ticks > SLIDE_MAX_ROWS) return 0;
  const away = after.indexOf(was);
  if (away >= 1 && away <= SLIDE_MAX_ROWS) return away;
  const towards = before.indexOf(is);
  if (towards >= 1 && towards <= SLIDE_MAX_ROWS) return -towards;
  return 0;
}

/** Calm: a depth bar eases only when it moves at least this many px (a pixel a frame at 60 fps over the 120 ms); a smaller change is drawn at once. */
export const BAR_EASE_MIN_PX = 8;

/**
 * The transition of a depth bar that goes from the share `before` to `after` of its box, `width` px wide: linear over 120 ms when it moves
 * BAR_EASE_MIN_PX or more (every frame of it moves the bar), none for a smaller change (eased, it would move under a pixel a frame: frames
 * drawn twice) or when `on` is false (Live, Reduce motion, a frame whose rows moved).
 */
export function barEase(on: boolean, before: number | undefined, after: number, width: number): string | undefined {
  return on && before !== undefined && Math.abs(after - before) * width >= BAR_EASE_MIN_PX ? `transform ${BOOK_SLIDE_MS}ms linear` : undefined;
}

/**
 * The rows of a list moved by `fromPx` are drawn there first and slide into their places (a Web Animation of the box that holds them).
 * `leaving`: the box of the rows that left with that move (hidden in the page), seen for the time of the slide only.
 */
export function slideFrom(element: HTMLElement | null, fromPx: number, leaving?: HTMLElement | null): void {
  if (!element || fromPx === 0 || typeof element.animate !== "function") return;
  for (const running of element.getAnimations?.() ?? []) running.cancel();
  element.animate([{ transform: `translateY(${fromPx}px)` }, { transform: "translateY(0px)" }], { duration: BOOK_SLIDE_MS, easing: "ease-out" });
  if (!leaving) return;
  for (const running of leaving.getAnimations?.() ?? []) running.cancel();
  leaving.animate([{ visibility: "visible" }, { visibility: "visible" }], { duration: BOOK_SLIDE_MS });
}

