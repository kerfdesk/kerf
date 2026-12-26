// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one row of controls above a chart in a panel of the workspace, and where the chart's tools go.
// The row never wraps and is the only thing above the candles: the market, the timeframes, the
// Indicators menu, the Draw menu and the Tools button. On a narrow panel the timeframes become one
// menu. The tools (overlays, panes, flow views, studies, replay, the number of charts) are not rows
// of their own: the Tools button opens them over the top of the chart and they go away again, so
// the toolbar never takes the candles' room. No DOM and no React in here, so it is tested on its own
// (tests/chart-strip.test.mjs).

/** The height of the row, px. */
export const STRIP_PX = 30;
/** The same row on the new desk: the head of the panel (v1.3.1), px. */
export const LEAN_STRIP_PX = 36;
/** The header of a panel of the workspace, px. */
export const PANEL_HEADER_PX = 28;

/** The form the timeframes take at a width: the six side by side, or one menu named by the one on show. */
export interface StripPlan {
  timeframes: "seg" | "menu";
}

// what the parts of the row take, px: measured on the desk's own faces, with a little to spare
const NAME_PX = 88;
const TIMEFRAMES_PX = 204;
const INDICATORS_PX = 100;
const DRAW_PX = 72;
const TOOLS_PX = 72;
const GAPS_PX = 56;

/**
 * The row at `width` px. `timeframes`: the row has the timeframe switch at all (with several charts in
 * the panel each chart has its own).
 */
export function stripPlan(width: number, timeframes = true): StripPlan {
  const fixed = NAME_PX + INDICATORS_PX + DRAW_PX + TOOLS_PX + GAPS_PX;
  if (!timeframes || width >= fixed + TIMEFRAMES_PX) return { timeframes: "seg" };
  return { timeframes: "menu" };
}

/**
 * Where the tools are: `over` the chart while the switch is pressed, else `closed`. They are never pinned above the chart (a
 * layout saved before that holds `tools: "on"` in its panel: the key is kept as it was saved and no longer opens a second row).
 */
export function toolsPlace(opened: boolean): "over" | "closed" {
  return opened ? "over" : "closed";
}
