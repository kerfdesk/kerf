// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The height a box hands to the chart it holds, when the chart can change the box.
//
// A chart of the classic page and of a workspace panel is as tall as the room its box has (components/ChartDock.tsx, `Fit`). The box is read
// straight after each render, so that a box that got another height in that very commit (the card asking for the room of a drawing's panel)
// reaches the chart before the paint. Each new height is a synchronous render. A box whose height answers to the chart's (a scrollbar that comes
// with one height and goes with the other is enough) would feed itself: v1.2.1 took the whole panel down there, at React's limit of 50 nested
// renders ("Maximum update depth exceeded", error #185).
//
// So the heights taken in one frame are counted. Past `FIT_SETTLE_LIMIT` the box is not settling: the chart keeps the least height seen (it
// fits the box whichever way the box stands), nothing more is taken until the frame is over, and the box's observer has the next word. No DOM
// and no React in here: tests/fit-settle.test.mjs.
//
// A frame ends when the browser draws one. A page that draws none (a tab in the background, a minimized window) still renders, so the count
// also ends by the clock, `FIT_FRAME_MS` after its first height: heights taken minutes apart are not one box going back and forth.

/** How many new heights one frame may take straight after a render. The page's own cascades need two (a card that grows, then its chart). */
export const FIT_SETTLE_LIMIT = 4;

/** The longest a count of heights lasts when no frame is drawn. An update loop runs inside one task, far under this. */
export const FIT_FRAME_MS = 250;

export interface FitSettle {
  /** the heights taken since the frame began, in order */
  taken: number[];
  /** the frame is over its limit: the least height is kept, nothing more is taken */
  held: boolean;
  /** when the first height of the count was taken, on the caller's clock (ms); 0 before any */
  since: number;
}

export function newFitSettle(): FitSettle {
  return { taken: [], held: false, since: 0 };
}

/**
 * What to do with the height the box has straight after a render: the height to show now, or `null` to leave the one on show (`shown`).
 * Notes the answer in `state`. `now` is the caller's clock in ms: a count older than `FIT_FRAME_MS` is over, frame or no frame.
 */
export function settleHeight(state: FitSettle, shown: number, measured: number, now = 0, limit = FIT_SETTLE_LIMIT): number | null {
  if (state.taken.length > 0 && now - state.since > FIT_FRAME_MS) frameOver(state);
  if (measured === shown) return null;
  if (state.taken.length < limit) {
    if (state.taken.length === 0) state.since = now;
    state.taken.push(measured);
    return measured;
  }
  if (state.held) return null;
  state.held = true;
  // the least height that still shows a chart: a box that was 0 px for a moment does not take the chart away
  const heights = [...state.taken, measured].filter((height) => height > 0);
  const least = heights.length > 0 ? Math.min(...heights) : 0;
  return least === shown ? null : least;
}

/** The frame is over: the next one counts from nothing. */
export function frameOver(state: FitSettle): void {
  state.taken = [];
  state.held = false;
  state.since = 0;
}

/** The one line a box that did not settle leaves in the console and in the desk's report: layout numbers only. */
export function unsettledNote(taken: readonly number[], box: { scrollbarX: number; scrollbarY: number; overflowX: number; overflowY: number }, view: { width: number; height: number; pixelRatio: number }): string {
  return `the room of a chart did not settle: its box was ${taken.join(", ")} px tall within one frame (scrollbars ${box.scrollbarY}/${box.scrollbarX} px, overflow ${box.overflowX}/${box.overflowY} px, window ${view.width}x${view.height} at ${view.pixelRatio}); the chart keeps the least of them`;
}
