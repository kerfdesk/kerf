// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// How many of the panes under the candles a chart has room for (v1.3.1). A chart of the new desk is as tall as its panel and never scrolls, so each pane
// that is on (RSI, CVD, open interest, funding, basis, mark - oracle) takes its height from the candles: four of them in a low panel left the price about
// 60 px and laid their names on each other. The price keeps 45 % of the height; the panes that do not fit, the last ones first, wait for a taller panel,
// and the chart says how many.

import type { StudyChoice } from "./chart.ts";
import { derivOrder, type DerivChoice } from "./derivatives.ts";

/** What the price keeps of the chart's height, its time axis not counted. */
export const PRICE_SHARE = 0.45;
/** A pane with its divider, the time axis, and the line that says how many wait. */
export const PANE_PX = 65;
export const AXIS_PX = 26;
export const NOTE_PX = 18;

/** How many of `asked` panes fit under the candles of a chart this tall. */
export function panesThatFit(height: number, asked: number): number {
  let count = asked;
  while (count > 0 && height - AXIS_PX - (count < asked ? NOTE_PX : 0) - count * PANE_PX < height * PRICE_SHARE) count -= 1;
  return count;
}

export interface PaneChoice<A extends DerivChoice> {
  studies: StudyChoice;
  cvd: boolean;
  analysis: A | undefined;
  /** how many panes wait for more room */
  waiting: number;
}

/** The panes that are drawn: the ones asked for, in their order from the candles down, as far as the height goes. */
export function panesInRoom<A extends DerivChoice>(height: number, studies: StudyChoice, cvd: boolean, analysis: A | undefined): PaneChoice<A> {
  const derivs = analysis ? derivOrder(analysis) : [];
  const asked = (studies.rsi ? 1 : 0) + (cvd ? 1 : 0) + derivs.length;
  const fit = panesThatFit(height, asked);
  if (fit === asked) return { studies, cvd, analysis, waiting: 0 };
  let left = fit;
  const take = (on: boolean) => on && left-- > 0;
  const rsi = take(studies.rsi);
  const flow = take(cvd);
  const off = Object.fromEntries(derivs.slice(Math.max(0, left)).map((id) => [id, false]));
  return { studies: rsi === studies.rsi ? studies : { ...studies, rsi }, cvd: flow, analysis: analysis ? { ...analysis, ...off } : analysis, waiting: asked - fit };
}

export const waitingWords = (count: number): string => `${count} more pane${count === 1 ? "" : "s"}: make the panel taller`;
