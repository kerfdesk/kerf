// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The wick magnet of the drawing tools: while it is on, the points of a new drawing snap to the open, high, low or close
// of the candle they are on (the nearest of the four). `M` switches it on and off; holding Ctrl while drawing turns it the
// other way for that click (a magnet that is on is off while Ctrl is down, and the other way round). No DOM and no React
// in here, so it is tested on its own (tests/magnet-snap.test.mjs).

export type SnapField = "o" | "h" | "l" | "c";

/** Whether the magnet snaps now: the saved choice, turned over while Ctrl (or Cmd) is held. */
export function magnetActive(saved: boolean, ctrlHeld: boolean): boolean {
  return saved !== ctrlHeld;
}

/**
 * The open, high, low or close of `candle` nearest to `px`, and which it is. `pxPerPrice` is pixels per price unit and
 * `reachPx` how far (in pixels) a level may be and still catch the point; with no reach left the price stays as it is.
 */
export function snapToCandle(candle: { o: number; h: number; l: number; c: number } | null | undefined, px: number, pxPerPrice: number, reachPx = Infinity): { px: number; field: SnapField | null } {
  if (!candle || !(pxPerPrice > 0) || !Number.isFinite(px)) return { px, field: null };
  let best: { px: number; field: SnapField | null } = { px, field: null };
  let reach = reachPx + 0.0001;
  const fields: [SnapField, number][] = [
    ["o", candle.o],
    ["h", candle.h],
    ["l", candle.l],
    ["c", candle.c],
  ];
  for (const [field, level] of fields) {
    const off = Math.abs(level - px) * pxPerPrice;
    if (off < reach) {
      best = { px: level, field };
      reach = off;
    }
  }
  return best;
}
