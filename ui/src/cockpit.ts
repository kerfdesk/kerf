// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Cockpit modes: CLEAN, SCALPER and ORDERFLOW are three built-in workspaces, switched from the top of the
// main tab bar and the command palette; each is a tree of panels (workspaceTree.ts `presetWorkspace`), and
// leaving a mode puts back the layout the user had before (layoutStore.ts). What is kept here is the
// version 1 form of the modes: a layout saved by an older KERF names its mode in `cockpit` and applies as the
// fixed page (CLASSIC) in that mode, and what such a mode changes about the chrome (the size of the chart,
// the strips of the order book card) is told here as plain numbers and flags. No DOM and no React in here,
// so it is tested on its own (tests/cockpit.test.mjs).

import { formatFlow, NO_FLOW } from "./flow.ts";
import type { CockpitMode, LayoutV1 } from "./layouts.ts";

export type { CockpitMode } from "./layouts.ts";

/** What the page stores: no mode, or one of the three. */
export type CockpitChoice = "none" | CockpitMode;

export interface ModeSpec {
  id: CockpitMode;
  label: string;
  /** one line: what the mode puts on screen */
  hint: string;
  layout: LayoutV1;
}

/** The three modes, in the order the switch lists them. */
export const MODES: readonly ModeSpec[] = [
  {
    id: "clean",
    label: "Clean",
    hint: "The chart large, the order entry and your positions. No flow strip, no reference quotes, no tape.",
    layout: { v: 1, cockpit: "clean", tab: "smart", charts: { mode: "candles", layout: "1", flow: "" }, bottom: { tab: "positions", height: "standard" }, dom: { view: "book" } },
  },
  {
    id: "scalper",
    label: "Scalper",
    hint: "The DOM ladder large with the tape under it and the 1-click size next to it, the order entry, a small chart.",
    layout: { v: 1, cockpit: "scalper", tab: "smart", charts: { mode: "candles", layout: "1", flow: "" }, bottom: { tab: "orders", height: "standard" }, dom: { view: "dom" } },
  },
  {
    id: "orderflow",
    label: "Orderflow",
    hint: "The chart with Footprint, VPVR and CVD on, the DOM with X-Ray under it, the flow signals.",
    layout: { v: 1, cockpit: "orderflow", tab: "smart", charts: { mode: "candles", layout: "1", flow: formatFlow({ ...NO_FLOW, cvd: true, footprint: true, vpvr: true }) }, bottom: { tab: "positions", height: "standard" }, dom: { view: "dom" } },
  },
];

export function modeOf(id: CockpitMode): ModeSpec {
  return MODES.find((mode) => mode.id === id) as ModeSpec;
}

/** What a click on a segment of the switch does: the active one again leaves the mode. */
export function afterClick(current: CockpitChoice, clicked: CockpitMode): CockpitMode | null {
  return current === clicked ? null : clicked;
}

/** The candle chart's own height in px (the number a chart is drawn with before its panes). */
export const NORMAL_CHART_PX = 214;
export const SMALL_CHART_PX = 150;

/** How tall the chart's candles are in a mode, given the window's height in px: large in CLEAN, small in SCALPER. */
export function chartBasePx(choice: CockpitChoice, viewportHeight: number): number {
  if (choice === "scalper") return SMALL_CHART_PX;
  if (choice === "clean") return Math.round(Math.max(260, Math.min(420, viewportHeight * 0.36)));
  return NORMAL_CHART_PX;
}

/** What the order book card holds under its ladder: the tape in SCALPER, X-Ray in ORDERFLOW. */
export function domExtra(choice: CockpitChoice): "tape" | "xray" | null {
  return choice === "scalper" ? "tape" : choice === "orderflow" ? "xray" : null;
}

/** The height of that section in px: a part of the window, never less than a few rows. */
export function domExtraPx(choice: CockpitChoice, viewportHeight: number): number {
  if (domExtra(choice) === null) return 0;
  return Math.round(Math.max(132, Math.min(250, viewportHeight * 0.2)));
}

/** The strip of OBI and VPIN under the order book card's title, and the reference quotes, are clutter in CLEAN. */
export function showsFlowStrip(choice: CockpitChoice): boolean {
  return choice !== "clean";
}

/** The Perp Pulse card has no place in the two modes that are about the chart and the ladder alone. */
export function showsPerpPulse(choice: CockpitChoice): boolean {
  return choice === "none" || choice === "orderflow";
}

/** SCALPER keeps the 1-click size on screen even while 1-click is locked, so it is ready to type. */
export function keepsQuickSize(choice: CockpitChoice): boolean {
  return choice === "scalper";
}

export const isCockpitChoice = (value: string): value is CockpitChoice => value === "none" || MODES.some((mode) => mode.id === value);
