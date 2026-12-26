// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the page decides about its own arrangement, each kept in this browser and heard by every
// part of the page that shows it (and by the layouts, which set them from outside). The keys are the
// ones the panels always used.

import { createPref } from "./prefs";
import {
  isBottomHeight,
  isChartLayout,
  isChartMode,
  isDomView,
  isInterval,
  isMarketTab,
  type BottomHeight,
  type ChartLayout,
  type ChartMode,
  type DomView,
  type MarketTab,
} from "./layouts.ts";
import { isCockpitChoice, type CockpitChoice } from "./cockpit.ts";
import { DEFAULT_RISK_USD, DEFAULT_STOP_PCT, isIntentFilter, type IntentFilter } from "./xray.ts";
import { DEFAULT_GROUPING, isTapeGrouping, type TapeGrouping } from "./tape.ts";
import type { CandleInterval } from "./types";

const isText = (value: string): value is string => typeof value === "string";

/** One, two or four charts in the market card. */
export const chartLayoutPref = createPref<ChartLayout>("kerf.chart.layout", "1", isChartLayout);
/** The market and timeframe of the charts after the first, as JSON (see `parseCells`). */
export const chartCellsPref = createPref<string>("kerf.chart.cells", "", isText);
/** The market card's chart: the live pulse or the candles. */
export const chartModePref = createPref<ChartMode>("kerf.pulseChart", "pulse", isChartMode);
/** The timeframe of the first chart. */
export const candleIntervalPref = createPref<CandleInterval>("kerf.candleInterval", "1m", isInterval);
/** The order book card: the book, the DOM ladder or the tape. */
export const domViewPref = createPref<DomView>("kerf.domView", "book", isDomView);
/** The segment of the market list. */
export const MARKET_TAB_KEY = "kerf.market.tab";
export const marketTabPref = createPref<MarketTab>(MARKET_TAB_KEY, "hip3", isMarketTab);
/** X-Ray in the order book card: the tape of large orders or the wallets. */
export type XrayView = "tape" | "wallets" | "top";
export const xrayViewPref = createPref<XrayView>("kerf.xray.view", "tape", (value): value is XrayView => value === "tape" || value === "wallets" || value === "top");
/** What the X-Ray tape shows besides its size and whales-only choice (a versioned JSON in src/xrayTape.ts): the kind of order. */
export const xrayIntentPref = createPref<IntentFilter>("kerf.xray.intent", "all", (value): value is IntentFilter => isIntentFilter(value));
/** What Mirror and Fade risk, in dollars, and how far from the price their exchange stop is, in percent. */
export const xrayRiskPref = createPref<string>("kerf.xray.riskUsd", String(DEFAULT_RISK_USD), isText);
export const xrayStopPref = createPref<string>("kerf.xray.stopPct", String(DEFAULT_STOP_PCT), isText);

/** The tape's rows: one per print, or one per aggressor and moment (see `TapeGrouping` in src/tape.ts). */
export const tapeGroupingPref = createPref<TapeGrouping>("kerf.tape.grouping", DEFAULT_GROUPING, isTapeGrouping);

// the size from which a print counts as a whale (empty: the tape shows every print and the Whale VWAP counts from $25k): the tape's minimum and the chart's Whale VWAP share it
export const whaleMinUsdPref = createPref<string>("kerf.whale.minUsd", "", isText);
/** The market list shows favorites only. */
export const favoritesOnlyPref = createPref<"on" | "off">("kerf.market.favorites", "off", (value): value is "on" | "off" => value === "on" || value === "off");
/** The bottom panel's height. */
export const bottomHeightPref = createPref<BottomHeight>("kerf.bottom.height", "standard", isBottomHeight);
/** The last commands used in the palette, as JSON (see `parseRecent`). */
export const recentCommandsPref = createPref<string>("kerf.palette.recent", "", isText);
/** The scripts added to each chart of the dock, as JSON (see `parseChartScripts`). */
export const chartScriptsPref = createPref<string>("kerf.chart.scripts", "", isText);
/** The script being edited in the SCRIPTS tab: its name and its text, kept so a reload does not lose it. */
export const scriptDraftPref = createPref<string>("kerf.scripts.draft", "", isText);
/** The looks the user saved for the chart's drawing tools: named templates and a default for each tool, as JSON (see `parseBook`). */
export const drawStylesPref = createPref<string>("kerf.chart.styles", "", isText);
/** The spread each of the four charts shows instead of one market, as JSON (see `parseSpreads`). */
export const chartSpreadsPref = createPref<string>("kerf.chart.spreads", "", isText);
/** The order flow views of the charts (CVD, Footprint, VPVR, Heatmap), as "cvd,vpvr". */
export const chartFlowPref = createPref<string>("kerf.chart.flow", "", isText);
/** The cockpit mode of this window: none, CLEAN, SCALPER or ORDERFLOW. */
export const cockpitPref = createPref<CockpitChoice>("kerf.cockpit", "none", isCockpitChoice);
/** The layout the user had before the first mode was entered, as JSON, so leaving the mode puts it back. */
export const cockpitOwnPref = createPref<string>("kerf.cockpit.own", "", isText);
/** The chips of the panel links of this window and the market of each colour, as JSON (see `parseLinks`). */
export const linksPref = createPref<string>("kerf.links", "", isText);
/** The same for a pop-out window of the desk: its own chips. */
export const popLinksPref = createPref<string>("kerf.links.pop", "", isText);
/** The risk a new R:R box asks for: the one used last, as JSON. */
export const rrRiskPref = createPref<string>("kerf.chart.rrRisk", "", isText);
