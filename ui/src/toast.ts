// Toasts: short confirmations for actions and for the engine's alerts. Since v1.2.0 they never lie on a control of a position or an order:
// they stand in a lane at the top centre, directly under the header, and their cards take no pointer events (a click goes through to whatever is
// under them; only the small close button of each card is clickable). The host (components/DeskChrome.tsx) measures the zones marked
// `data-toast-keepout` (the order entry, the positions panel, CANCEL ALL and FLATTEN ALL) and places the lane where its stack touches none of
// them, shifted sideways when a workspace has a panel at the top centre; where no free lane exists it shows a one-line ticker in the header's row
// instead (the newest message and a +N counter). `planToasts` below is that decision, on numbers alone (tests/v120-toasts.test.mjs).

import { useSyncExternalStore } from "react";
import { explainError } from "./errors.ts";

export type ToastTone = "info" | "ok" | "warn" | "error" | "signal";

export interface Toast {
  id: number;
  text: string;
  tone: ToastTone;
  /** small caption above the text (alert level and coin) */
  title?: string;
  at: number;
}

const MAX_VISIBLE = 4;
const LIFETIME_MS: Record<ToastTone, number> = { info: 4500, ok: 4500, warn: 7000, error: 8000, signal: 7000 };

let toasts: Toast[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit() {
  listeners.forEach((listener) => listener());
}

export function dismissToast(id: number) {
  const timer = timers.get(id);
  if (timer) clearTimeout(timer);
  timers.delete(id);
  const next = toasts.filter((t) => t.id !== id);
  if (next.length !== toasts.length) {
    toasts = next;
    emit();
  }
}

// an identical toast that is still on screen is not repeated
export function toast(text: string, tone: ToastTone = "info", title?: string): void {
  if (!text) return;
  if (toasts.some((t) => t.text === text && t.tone === tone)) return;
  const id = ++seq;
  toasts = [{ id, text, tone, title, at: Date.now() }, ...toasts].slice(0, MAX_VISIBLE);
  timers.set(
    id,
    setTimeout(() => dismissToast(id), LIFETIME_MS[tone]),
  );
  emit();
}

/** An error toast from anything caught: "prefix: what happened and what to do", the original text under it. */
export function toastError(prefix: string, error: unknown): void {
  const message = explainError(error);
  toast(prefix ? `${prefix}: ${message}` : message, "error");
}

export function useToasts(): Toast[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => toasts,
  );
}

// ---- where the toasts stand (a pure decision: the host measures the page and calls it)

/** A box on the page, in px from the window's top left. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The lane's width, px: the least free width the stack asks for. */
export const LANE_WIDTH = 320;
/** The gap kept between the stack and a keep-out zone, px (the card slides in by a few px, a shadow is drawn around it). */
export const KEEPOUT_GAP = 8;
/** The gap between the header and the lane, px. */
export const LANE_TOP_GAP = 6;
/** The ticker: its height and its least width, px. */
export const TICKER_HEIGHT = 24;
export const TICKER_MIN_WIDTH = 200;
export const TICKER_MAX_WIDTH = 520;

export type ToastPlan =
  | { mode: "lane"; left: number; top: number; width: number }
  | { mode: "ticker"; left: number; top: number; width: number };

const overlapsY = (box: Box, top: number, bottom: number) => box.bottom > top && box.top < bottom;

/**
 * The widest-free spans of a horizontal band, as [left, right] pairs: the window's width less every obstacle that reaches into the band (each grown by
 * `gap`), left to right.
 */
export function freeSpans(obstacles: readonly Box[], band: { top: number; bottom: number }, width: number, gap = KEEPOUT_GAP): [number, number][] {
  const taken = obstacles
    .filter((box) => overlapsY(box, band.top - gap, band.bottom + gap))
    .map((box): [number, number] => [box.left - gap, box.right + gap])
    .sort((a, b) => a[0] - b[0]);
  const spans: [number, number][] = [];
  let at = 0;
  for (const [left, right] of taken) {
    if (left > at) spans.push([at, left]);
    at = Math.max(at, right);
  }
  if (at < width) spans.push([at, width]);
  return spans;
}

/**
 * Puts a box between `min` and `max` px wide in the span of `spans` that holds one of at least `min` px and lies nearest to `centre`: as wide as the span
 * allows (less `pad` on each side), as near to `centre` as the span allows. `null` when no span is wide enough.
 */
function placeIn(spans: readonly [number, number][], min: number, max: number, centre: number, pad = 0): { left: number; width: number } | null {
  let best: { left: number; width: number; away: number } | null = null;
  for (const [from, to] of spans) {
    const room = to - from - pad * 2;
    if (room < min) continue;
    const width = Math.min(max, room);
    const left = Math.min(Math.max(centre - width / 2, from + pad), to - pad - width);
    const away = Math.abs(left + width / 2 - centre);
    if (best === null || away < best.away) best = { left, width, away };
  }
  return best ? { left: best.left, width: best.width } : null;
}

/**
 * Where the toasts stand. `keepouts`: the boxes a toast may never lie on (grown by KEEPOUT_GAP here). `stackHeight`: the height of the stack as it is now
 * (its cards, six lines at most each). The lane is at the top centre under the header (and under the banners that stand there), moved sideways to the nearest free span of LANE_WIDTH px whose
 * height holds the whole stack; when there is none the answer is the ticker, a line in the header's own row: in the free span of `headerItems` (the
 * header's controls and readouts, which it must not cover) that is nearest to the centre, or, when the row has none, on the line under the header
 * (`underItems`: what stands on it).
 */
export function planToasts(input: { width: number; headerBottom: number; /** the bottom of the banners under the header (PAUSED, the mode strip...), when there are some: the lane stands under them, never over their buttons */ bannersBottom?: number; stackHeight: number; keepouts: readonly Box[]; headerItems: readonly Box[]; underItems?: readonly Box[] }): ToastPlan {
  const { width, headerBottom, stackHeight, keepouts } = input;
  const top = Math.max(headerBottom, input.bannersBottom ?? 0) + LANE_TOP_GAP;
  const lane = placeIn(freeSpans(keepouts, { top, bottom: top + stackHeight }, width), LANE_WIDTH, LANE_WIDTH, width / 2, 4);
  if (lane) return { mode: "lane", left: Math.round(lane.left), top, width: LANE_WIDTH };
  // the ticker: first in the header's own row, among its items; failing that, on the line right under it
  const row = { top: 0, bottom: headerBottom };
  const inRow = placeIn(freeSpans([...input.headerItems, ...keepouts], row, width, 4), TICKER_MIN_WIDTH, TICKER_MAX_WIDTH, width / 2, 4);
  if (inRow) return { mode: "ticker", left: Math.round(inRow.left), top: Math.max(0, Math.round((headerBottom - TICKER_HEIGHT) / 2)), width: Math.round(inRow.width) };
  const under = { top: headerBottom, bottom: headerBottom + TICKER_HEIGHT };
  const below = placeIn(freeSpans([...(input.underItems ?? []), ...keepouts], under, width, 4), TICKER_MIN_WIDTH, TICKER_MAX_WIDTH, width / 2, 4);
  const at = below ?? { left: Math.max(4, width / 2 - TICKER_MIN_WIDTH / 2), width: TICKER_MIN_WIDTH };
  return { mode: "ticker", left: Math.round(at.left), top: headerBottom + 2, width: Math.round(at.width) };
}

// ---- the close button of a card (the one part of a card that takes the pointer)

/** The close button's side, px. */
export const DISMISS_SIZE = 20;

/**
 * Where the Dismiss button stands inside a card of `card` px: the top right corner, unless a control of the page lies under it there (the card is an
 * overlay, and the one thing of it that takes the pointer must not sit on another button), and then the first place of the card, scanning down the right
 * edge and then leftwards, where none does. `at` is where the card is on the page, `controls` the boxes of the page's visible controls. Returns the
 * button's left and top inside the card, or `null` when the card is wholly over controls (a row of tabs): the lane then stands somewhere else.
 */
export function placeDismiss(card: { width: number; height: number }, at: { left: number; top: number }, controls: readonly Box[]): { left: number; top: number } | null {
  // only what lies under the card matters
  const under = controls.filter((c) => c.left < at.left + card.width && c.right > at.left && c.top < at.top + card.height && c.bottom > at.top);
  const free = (left: number, top: number) => {
    const x = at.left + left;
    const y = at.top + top;
    return !under.some((c) => c.left < x + DISMISS_SIZE + 1 && c.right > x - 1 && c.top < y + DISMISS_SIZE + 1 && c.bottom > y - 1);
  };
  const home = { left: card.width - DISMISS_SIZE - 4, top: 4 };
  if (free(home.left, home.top)) return home;
  for (let left = home.left; left >= 4; left -= 8) {
    for (let top = 4; top <= card.height - DISMISS_SIZE - 4; top += 4) if (free(left, top)) return { left, top };
  }
  return null;
}
