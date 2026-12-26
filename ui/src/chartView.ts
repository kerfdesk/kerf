// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The candle chart on TradingView Lightweight Charts (Apache-2.0, bundled: nothing is loaded from
// outside). The library draws the candles, the volume, the indicator lines, the panes and the time
// axis; the desk's own layers (chartDesk, chartFlow, chartDrawings) draw everything it puts on them.
//
// This class owns one chart: its series and panes, the data they are fed, the pointer (a level of
// the desk is dragged to a new price, a right-click opens the trading menu, a drawing is placed or
// picked) and the reads of the desk's recording that the order-flow views are made from. The React
// component around it (components/CandleChart.tsx) only hands it the props and the host callbacks.

import { ColorType, CandlestickSeries, CrosshairMode, HistogramSeries, LineSeries, LineStyle, createChart, type IChartApi, type IPaneApi, type IPriceLine, type ISeriesApi, type LineData, type UTCTimestamp, type WhitespaceData } from "lightweight-charts";
import {
  bollinger,
  candleChange,
  ema,
  lineMarks,
  logicalToTime,
  moveProblem,
  moveShown,
  onChart,
  pricesWithLevels,
  rsi,
  samePx,
  sameLine,
  sma,
  fmtValue,
  snapPx,
  tickAt,
  timeLabel,
  vwap,
  type ChartLevel,
  type ChartMark,
  type IndicatorChoice,
  type LevelMove,
  type MoveKind,
  type PendingMove,
  type Series,
  type StudyChoice,
} from "./chart";
import { COLORS, DeskLayer, GUTTER, BOTTOM_MARGIN, TOP_MARGIN, type EdgeTag, type Held, type LaidLabel } from "./chartDesk";
import { labelWouldBeCut } from "./chartAxis";
import { CHART_FAMILY, CHART_PX } from "./typeScale";
import { isCrashMode } from "./crashMode";
import { boxesTouch, chartPrefs, navAttributes, onNavChange, pointerOn, regionAt, registerNav, sameNav, type NavCommand, type NavHandle, type NavRegion, type NavSnapshot, type TimeView } from "./chartNav";
import { ChartPan, type PanSurface } from "./chartPan";
import { goneMoveText, gridProblem, isMoveCanceled, movedGrid, shiftLineMoved } from "./chartTrade";
import { publishSync, registerSync, syncMoved, syncTimeOf, syncWanted, type SyncView } from "./chartSync";
import { DrawLayer, type DraftDrawing, type RiskButton, type RiskCaptions, type RiskLiveView } from "./chartDrawings";
import { READOUT_PX } from "./chartOverlayLayer";
import type { Rect } from "./chartLabelLayout";
import type { BellState } from "./drawingAlerts";
import { cleanStyle, EMPTY_BOOK, type StyleBook } from "./drawingStyle";
import { DEFAULT_RISK, defaultDistance, effectiveRisk, flipBox, isRiskKind, newBox, stretchedBox, type RiskKind } from "./riskBox";
import { rrRiskPref } from "./deskPrefs";
import { magnetActive } from "./magnetSnap";
import { riskLive, type RiskLive } from "./rrLive";
import type { RiskContext } from "./chartRiskContext";
import { FlowLayer } from "./chartFlow";
import { currentDeskZone, deskDayMonth, deskMinute } from "./deskTime";
import { prefsStore } from "./prefsStore";
import { NO_ANALYSIS, type AnalysisChoice, type AnalysisTool } from "./analysis";
import { AnalysisLayer } from "./chartAnalysis";
import { MagnetLayer } from "./chartMagnets";
import { SignalLayer } from "./chartSignals";
import { OverlayEngine, type OverlayFeed, type OverlayInput } from "./chartOverlayData";
import { OverlayLayer } from "./chartOverlayLayer";
import { DEFAULT_OVERLAYS, type OverlaySettings } from "./chartOverlays";
import type { Namer } from "./whaleLiq";
import { SignalReads, type ChartLegend, type SignalInput } from "./signalReads";
import { whaleThreshold } from "./whale";
import { NO_MAGNETS, type MagnetView } from "./magnets.ts";
import { AnalysisTools } from "./chartAnalysisTools";
import { ChartStudies, type PaneLabel } from "./chartDerivs";
import { FootStats } from "./chartFootStats";
import type { DeltaSwing } from "./footprintStats";
import { addDrawing, drawingHandles, drawingsChangedElsewhere, loadDrawings, moveHandle, newDrawing, pickDrawing, removeDrawing, saveDrawings, settleDrawing, toolPoints, type DrawPoint, type Drawing, type DrawingKind, type RiskSetup } from "./drawings";
import {
  FOOTPRINT_ROW_PX,
  FOOTPRINT_SLOT_PX,
  INTERVAL_MS,
  MAX_BARS,
  booksUrl,
  chooseBucket,
  chooseStep,
  cvdPoints,
  flowUrl,
  flowWindow,
  footprint,
  heatmap,
  mergeSpans,
  needsRead,
  recordingStart,
  volumeProfile,
  type FlowChoice,
  type FlowLoaded,
  type FootBar,
  type Span,
} from "./flow";
import { fmtTickPx, pxAlone } from "./format";
import { ScriptSeries } from "./chartScripts";
import type { ScriptLayerData, TradeMark } from "./scriptChart";
import { toast, toastError } from "./toast";
import type { Candle, CandleInterval, MicroAbsorption, RecordBooks, RecordFlow } from "./types";
import type { ExitFees } from "./chartTrade";
import { theme } from "./theme/theme.ts";

export interface ChartProps {
  candles: Candle[];
  interval: CandleInterval;
  szDecimals: number;
  pxMaxDecimals: number;
  levels: ChartLevel[];
  /** price alerts and reference quotes; the user's horizontal lines are added here */
  marks: ChartMark[];
  width: number;
  height: number;
  indicators: IndicatorChoice;
  studies: StudyChoice;
  flow: FlowChoice;
  name: string;
  market: string;
  /** the recording is on (null: not known yet) */
  recording: boolean | null;
  /** the drawing tool that is armed, if any */
  tool: DrawingKind | null;
  /** the scripts the chart holds, run and laid on its candles (src/scriptChart.ts) */
  scripts?: ScriptLayerData[];
  /** the trades of a backtest shown on the chart */
  trades?: TradeMark[];
  /** the next click is not a click on the chart but a choice for the page: a bar or a price (a Bar Replay) */
  pick?: PickMode | null;
  /** what the drawings take from the page: their looks, bells and captions */
  draws?: DrawInput;
  /** the studies of the Studies menu that are on: the TPO profile, the derivative panes, the footprint table */
  analysis?: AnalysisChoice;
  /** the liquidation zones X-Ray has read for this chart's market (absent: the layer is off or the zones are of another market) */
  magnets?: MagnetView;
  /** the order flow layers: absorption markers, the open interest profile, the Whale VWAP */
  signals?: ChartSignals;
  /** the analysis tool that is armed: a fixed range volume profile or an anchored VWAP */
  analysisTool?: AnalysisTool | null;
  /** the market is a spot pair (it has no funding, open interest or oracle) */
  spot?: boolean;
  /** the spot pair of a perp (its coin and the name the market list gives it): the basis pane reads it */
  spotPair?: string | null;
  spotPairName?: string;
  /** the funding rate predicted for the hour in progress, a fraction per hour (null: not known) */
  funding?: number | null;
  /** the overlay buttons: which overlays are on and their thresholds (absent: none; a spread or a replay has none) */
  overlays?: OverlaySettings;
  /** the read-only market feeds are on (true), off (false) or not known yet (null): the ghost line says so */
  feedsOn?: boolean | null;
  /** the chart's header carries a second row (the info line): the tags of the lines that are off the chart stand below it */
  infoRow?: boolean;
  /** the new desk: the names of the levels at the right of the candles, in words and with their dollars (src/chartDesk.ts, `tidy`), and room kept for them */
  tidy?: { money(usd: number): string | null } | null;
}

/** What the order flow layers of a chart take from the page around it. */
export interface ChartSignals {
  /** the absorption markers are on, and the absorptions this page saw of the chart's market (oldest first) */
  absorption: boolean;
  absorptions: readonly MicroAbsorption[];
  /** what the legend says instead of markers while the desk reads another market than this chart's */
  absorptionNote?: string;
  /** the open interest profile and the Whale VWAP are on, and the size the line counts prints from, USD */
  oi: boolean;
  whale: boolean;
  whaleUsd: number;
}

/** What the drawings of a chart take from the page around it. */
export interface DrawInput {
  /** the templates and the default each tool starts from */
  styles: StyleBook;
  /** the bell of each drawing that has an alert */
  bells: Record<string, BellState>;
  /** the dollars of the plan, written on the lines of an R:R box */
  captions: Record<string, RiskCaptions>;
  /** the risk a new R:R box asks for */
  risk: RiskSetup["risk"];
}

/** What the page waits for from the chart: the bar under the next click, or its price. */
export type PickMode = "bar" | "price";

/** What a click picked: the candle under it (an index into the candles, null off the candles) and its price on the market's grid. */
export interface Picked {
  index: number | null;
  px: number | null;
}

/** What a right-click on the chart asks the page to open. */
export interface MenuRequest {
  clientX: number;
  clientY: number;
  px: number;
  drawing: Drawing | null;
  alertId: number | null;
}

/** The footprint candles on show and what was read beside them, for the footprint table. */
export interface FootSnapshot {
  bars: readonly FootBar[];
  swings: ReadonlyMap<number, DeltaSwing>;
  bucket: number;
  /** the first time the recording covers, ms */
  start: number | null;
  /** the market's price grid, for writing a price */
  szDecimals: number;
  pxMax: number;
}

/** What the order-flow views say about their data, for the notes on the chart. */
export interface FlowStatus {
  busy: boolean;
  error: string | null;
  dropped: number;
  truncated: boolean;
  /** the recording covers nothing in the range asked */
  uncovered: boolean;
  /** the answer to the last read came */
  answered: boolean;
  /** the clock time the recording starts at (`16:43`) while that moment is on show, so a stretch before it is not recorded: the chart's info line says it; null otherwise */
  start: string | null;
}

export interface ChartHost {
  /** asks the core to move a dragged level (`from` is where the line stood); resolves with the price the core put it at */
  move: ((move: LevelMove, px: number, from: number) => Promise<number>) | null;
  /** whether the order behind a dragged level is still on the desk's live list now (false: it was filled or canceled during the drag, nothing is sent) */
  live?: (move: LevelMove) => boolean;
  menu: (request: MenuRequest) => void;
  removeAlert: (id: number) => void;
  /** a drawing was placed: the tool is let go */
  toolDone: () => void;
  /** the drawings of the chart changed, or another one was selected */
  drawings?: (list: readonly Drawing[], selected: string | null) => void;
  /** the click a `pick` asked for (null: it was given up with a right-click) */
  pick?: (picked: Picked | null) => void;
  status: (status: FlowStatus) => void;
  /** the candle under the pointer (an index into the candles), null for the last one */
  hover: (index: number | null) => void;
  /** where the panes under the candles are, for their labels */
  panes: (boxes: { id: string; top: number; height: number }[]) => void;
  /** reads the recording */
  read: <T>(path: string) => Promise<T>;
  /** the core's clock, ms (0 before the first state) */
  clock: () => number;
  /** asks a route of the core with a body: the bars the derivative panes and the TPO read */
  ask?: (path: string, body: unknown) => Promise<unknown>;
  /** the analysis tool placed what it makes, or was let go */
  analysisToolDone?: () => void;
  /** what the studies say about their data, for the notes on the chart */
  notes?: (notes: string[]) => void;
  /** the legends of the order flow layers that are on */
  legends?: (legends: ChartLegend[]) => void;
  /** the footprint candles on show, for the table (null when the table is off) */
  footprint?: (snapshot: FootSnapshot | null) => void;
  /** the labels of the panes under the candles changed */
  labels?: () => void;
  /** what the chart's navigation says changed (the scale, the lock, the crosshair, the magnet): the scale bar shows it */
  nav?: (snapshot: NavSnapshot) => void;
  /** the order a Shift+Click at this price would place (`stop`: with Alt, a breakout entry), for the ghost line; null: nothing to say */
  ghost?: (px: number, stop: boolean) => { text: string; ok: boolean; side: "buy" | "sell"; stop: boolean } | null;
  /** Shift+Click at a price of the pane: the page places the order, or says why it does not */
  order?: (px: number, stop: boolean) => void;
  /** what a stop or a take-profit on this market pays when it fires, for the plate's P&L after fees (null: the rates are not known yet) */
  fees?: (market: string) => ExitFees | null;
  /** the page behind the overlays: what the desk knows now, the names of accounts, and a way to hear the store change (outside React) */
  overlay?: { feed: () => OverlayFeed; namer: Namer; watch: (listener: () => void) => () => void };
  /** a whale bubble with a known wallet was clicked: the page opens its dossier */
  whale?: (address: string) => void;
  /** what the live numbers of an R:R box need of the account (null: the rates are not known yet), and why a box cannot be sent now (null: it can) */
  risk?: (market: string) => { context: RiskContext | null; blocked: string | null };
  /** a button on an R:R box was pressed: EXECUTE sends it, the cross takes it away (the chart does that itself), the arrows turn it over */
  boxAction?: (id: string, action: "execute") => void;
  /** the pointer is near the position's entry line: where (y of the pane) the page puts its quick buttons, null: it hides them */
  entryCluster?: (y: number | null) => void;
  /** the market the desk has selected (for the test hook of the labels: the chart of the selected market answers it) */
  selected?: () => string | null;
}

// what a refused move calls the level
const MOVE_NAME: Record<MoveKind, string> = {
  sl: "SL",
  tp: "TP",
  limit: "limit order",
  entry: "entry level",
  ladder_start: "ladder start",
  ladder_end: "ladder end",
  ladder_level: "ladder level",
  paper_limit: "paper limit order",
  paper_stop: "paper stop",
  paper_tp: "paper take-profit",
  rr_entry: "R:R entry",
  rr_stop: "R:R stop",
  rr_target: "R:R target",
};

const DRAG_SLOP = 3; // px the pointer must travel before a press counts as a move

/** The order a Shift+Click would place, as the chart draws it at the pointer. */
type DeskGhost = { px: number; text: string; ok: boolean; side: "buy" | "sell"; stop: boolean } | null;
const SETTLE_MS = 3000; // how long a moved line waits for the order list to show it
const LADDER_SETTLE_MS = 8000; // a grid is pulled and laid out again: the new one comes up after a moment
const SUB_PANE_PX = 64;
const TIME_AXIS_PX = 26; // about what the library's time axis takes at the bottom
/**
 * The strip at the foot of the price pane, under the volume bars and above the time axis, that the library's credit stands in: the bars stop this far above the foot, so the
 * credit is never drawn over a bar. 18 px holds its 12 px line, the 3 px above the axis and a margin.
 */
const CREDIT_STRIP_PX = 18;
const CREDIT_LINE_PX = 12;
const LEVEL_ROOM_PX = 12;
/** A pane this tall (px) has room for the volume profile's rows to be at least VPVR_ROW_ROOM_PX tall, so that each carries its delta number. */
const VPVR_ROOMY_PX = 300;
const VPVR_ROW_ROOM_PX = 8; // between a level that widened the price range and the edge of the price area
const READ_DELAY_MS = 350;
const POLL_MS = 2000;
const NO_SCRIPTS: ScriptLayerData[] = [];
const NO_ABSORPTIONS: readonly MicroAbsorption[] = [];
const NO_TRADES: TradeMark[] = [];
const NO_FOOT: readonly FootBar[] = [];
const NO_FEED: OverlayFeed = { book: null, xray: null, top: null, reference: undefined, execLog: undefined, mid: null, now: 0 };
const NO_OVERLAYS: OverlaySettings = DEFAULT_OVERLAYS;
const NO_BELLS: Record<string, BellState> = {};
const NO_LIVE: Record<string, RiskLiveView> = {};
const NO_CAPTIONS: Record<string, RiskCaptions> = {};

/** Color of the lines drawn over the candles: muted tones that are neither a direction nor the brand. */
export const LINE_LOOK: Record<string, { name: string; color: string }> = {
  vwap: { name: "VWAP", get color() { return theme.color("series-sand"); } },
  ema20: { name: "EMA20", get color() { return theme.color("series-blue"); } },
  ema50: { name: "EMA50", get color() { return theme.color("series-mauve"); } },
  sma20: { name: "SMA20", get color() { return theme.color("series-sage"); } },
  sma50: { name: "SMA50", get color() { return theme.color("series-clay"); } },
  boll: { name: "BB 20·2", get color() { return theme.color("series-slate"); } },
  rsi: { name: "RSI 14", get color() { return theme.color("series-sand"); } },
  cvd: { name: "CVD", get color() { return theme.color("bright"); } },
};

const STYLE_ID = "kerf-chart-style";

/**
 * What the chart adds to the page's own styles, as two pieces that are text and nothing else (the sandbox of the website carries the
 * very same rules in its own stylesheet, so they are kept whole and are never put together at run time). The first: the ring that
 * pulses around the dot of a chased order's tag (a quiet beat, still for whoever asked for less motion), and the legend chips and the
 * scale bar that step aside while the tools are opened over a small chart (they are not there to be pressed through it).
 */
export const OVERLAY_STYLE = "[data-chart-chasing] { position: absolute; width: 9px; height: 9px; margin: -4.5px 0 0 -4.5px; border-radius: 9999px; border: 1px solid #05070a; pointer-events: none; z-index: 1; animation: kerf-chasing 1.6s ease-out infinite; } @keyframes kerf-chasing { 0% { transform: scale(0.45); opacity: 0.95; } 70% { transform: scale(1.15); opacity: 0; } 100% { transform: scale(1.15); opacity: 0; } } @media (prefers-reduced-motion: reduce) { [data-chart-chasing] { animation: none; opacity: 0.6; } } [data-chart-box]:has([data-chart-tools-over]) [data-flow-note], [data-chart-box]:has([data-chart-tools-over]) [data-chart-scalebar-box] { visibility: hidden; } ";

/** The height (px) the info line adds to the header of the chart. Where the recording starts is said on that line too (CandleChart.tsx), so it adds nothing. */
const INFO_ROW_PX = 15;

/** The name of the position's entry line, as chartLevels gives it. */
/** The new desk: the room kept at the right of the last candle for the names of the levels ("Long +$1,234.50"), px. */
const LABEL_ROOM_PX = 104;
const ENTRY_LINE = /^ENTRY (LONG|SHORT)$/;
/** How far above and below the entry line (px) the pointer shows its quick buttons: they stand above the line, so the reach above is longer. */
const CLUSTER_REACH_UP = 32;
const CLUSTER_REACH_DOWN = 12;

/** The pointer is over a control the page put on the chart (marked `data-chart-ui`): a press there is the control's, not a press on a line or a pan. */
function overChartUi(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element && typeof element.closest === "function" && element.closest("[data-chart-ui]"));
}

/** The second: the cursor of a held or grabbable line has to win over the library's own on every canvas of the chart. */
export const CURSOR_STYLE = '[data-chart-cursor="row-resize"] *, [data-chart-cursor="row-resize"] canvas { cursor: row-resize !important; } [data-chart-cursor="ns-resize"] *, [data-chart-cursor="ns-resize"] canvas { cursor: ns-resize !important; } [data-chart-cursor="pointer"] *, [data-chart-cursor="pointer"] canvas { cursor: pointer !important; } [data-chart-cursor="crosshair"] *, [data-chart-cursor="crosshair"] canvas { cursor: crosshair !important; } [data-chart-cursor="ew-resize"] *, [data-chart-cursor="ew-resize"] canvas { cursor: ew-resize !important; }';

// both pieces in one <style> of the page
function ensureStyle() {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = OVERLAY_STYLE + CURSOR_STYLE;
  document.head.appendChild(style);
}

/**
 * A pointer position in the chart's own CSS pixels. A CSS zoom or a transform on the page scales
 * the client coordinates but not those: the ratio of the two sizes undoes it (1 without either).
 */
function pointIn(element: HTMLElement, clientX: number, clientY: number): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  const sx = rect.width > 0 ? element.clientWidth / rect.width : 1;
  const sy = rect.height > 0 ? element.clientHeight / rect.height : 1;
  return { x: (clientX - rect.left) * sx, y: (clientY - rect.top) * sy };
}

/** The library's crosshair as the chart's saved choices want it: hidden, free, or snapped to the candle's open, high, low and close. */
function crosshairMode(): CrosshairMode {
  const prefs = chartPrefs();
  return !prefs.crosshair ? CrosshairMode.Hidden : prefs.magnet ? CrosshairMode.MagnetOHLC : CrosshairMode.Normal;
}

const seconds = (t: number) => Math.floor(t / 1000) as UTCTimestamp;

/** The key was pressed in a text field. */
function typingIn(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element && typeof element.closest === "function" && (element.closest("input, textarea, select, [contenteditable]") || element.isContentEditable));
}

/** A dialog or a menu is open over the page (anything marked `data-overlay` that is not this chart's own mark and has it not inside it). */
function busyElsewhere(wrap: HTMLElement): boolean {
  for (const element of document.querySelectorAll("[data-overlay]")) {
    if (element !== wrap && !wrap.contains(element) && !element.hasAttribute("data-axis-rows")) return true;
  }
  return false;
}

type LineSeriesApi = ISeriesApi<"Line">;

interface Study {
  series: LineSeriesApi[];
}

interface SubPane {
  id: "rsi" | "cvd";
  series: LineSeriesApi;
  /** the reference lines of the pane (RSI 30 / 70, the zero of CVD): their colour is set again when a theme is applied */
  lines: IPriceLine[];
}

// ---- the test hook of the labels

const labelViews = new Set<ChartView>();

/**
 * `window.__KERF_CHART_LABELS__()`: every label of the chart of the selected market as its last frame laid it out (`{id, layer, text, x, y, w, h, trueY, moved,
 * merged}`, CSS px on the chart's canvas; the price axis's tags have `side: "axis"` and stand right of the pane). `.edges()` is the arrow tags at the pane's edges
 * (the levels off the range) with the pane's size, where the readout ends and where the credit begins: the room they must stand in. Only in the sandbox build, like
 * the other `__KERF_*` hooks (the real desk has no such door).
 */
function registerLabelHook(view: ChartView) {
  labelViews.add(view);
  const scope = globalThis as { __KERF_SANDBOX__?: unknown; __KERF_CHART_LABELS__?: LabelHook };
  if (scope.__KERF_SANDBOX__ === undefined || scope.__KERF_CHART_LABELS__) return;
  // the chart of the selected market (the largest, when the desk shows several of it), else the largest there is; or the chart in the box `element`
  const chartOf = (element?: Element | null): ChartView | null => {
    if (element) return [...labelViews].find((chart) => chart.box() === element) ?? null;
    const reports = [...labelViews].map((chart) => ({ chart, report: chart.labelReport() })).filter((entry) => entry.report !== null);
    reports.sort((a, b) => Number(b.report?.selected) - Number(a.report?.selected) || (b.report?.area ?? 0) - (a.report?.area ?? 0));
    return reports[0]?.chart ?? null;
  };
  const hook = (() => chartOf()?.labelReport()?.labels ?? []) as LabelHook;
  // the chart's own scale, for the tests that put the pointer on a price: the y (CSS px on the chart) of a price and the price at a y, null without a scale
  hook.y = (px, element) => chartOf(element)?.desk.yOfPx(px) ?? null;
  hook.price = (y, element) => chartOf(element)?.desk.priceAtY(y) ?? null;
  // the chart with its lines, leaders, handles, candles and volume left out (false) and back (true): a label painted on an opaque background looks the same in both
  hook.paint = (on) => {
    for (const chart of labelViews) chart.probePaint(on);
  };
  hook.edges = (element) => chartOf(element)?.edgeReport() ?? null;
  scope.__KERF_CHART_LABELS__ = hook;
}

/** The test hook of the labels: the labels as laid out, the chart's own scale, and the switch that leaves the lines out. */
type LabelHook = (() => LaidLabel[]) & {
  y: (px: number, element?: Element | null) => number | null;
  price: (y: number, element?: Element | null) => number | null;
  paint: (on: boolean) => void;
  edges: (element?: Element | null) => EdgeReport | null;
};

/** What `hook.edges()` says: the arrow tags at the edges of the chart's pane and the room they stand in (CSS px on the pane). */
export interface EdgeReport {
  width: number;
  /** the foot of the price area: the lowest a tag may stand */
  priceH: number;
  /** where the page's readout over the top of the pane ends, and where the credit at the foot begins */
  head: number;
  foot: number;
  tags: EdgeTag[];
}

function forgetLabelHook(view: ChartView) {
  labelViews.delete(view);
}

export class ChartView {
  readonly desk = new DeskLayer();
  readonly flowLayer = new FlowLayer();
  readonly drawLayer = new DrawLayer();
  readonly analysisLayer = new AnalysisLayer();
  readonly magnetLayer = new MagnetLayer();
  readonly signalLayer = new SignalLayer();
  readonly overlayLayer = new OverlayLayer();
  private overlayEngine: OverlayEngine;
  /** the way to stop hearing the store: held only while an overlay that reads it is on */
  private unwatchStore: (() => void) | null = null;
  host: ChartHost;
  props: ChartProps;
  private chart: IChartApi;
  private candleSeries: ISeriesApi<"Candlestick">;
  private volumeSeries: ISeriesApi<"Histogram">;
  private scriptSeries: ScriptSeries;
  private lines = new Map<string, Study>();
  private subs: SubPane[] = [];
  private shown: Candle[] = [];
  private shownKey = "";
  private fitted = "";
  private footprintOn = false;
  /** the bar width the footprint widened for its cells (null: it did not widen; 0: the chart's own default, it was not fitted yet): the chart goes back to it when the footprint goes off */
  private widenedFrom: number | null = null;
  private pending: PendingMove[] = [];
  private held: Held | null = null;
  /** the market a held line was taken on, and whether its price scale was on Auto when it was taken (it stands still until the line is let go) */
  private heldMarket = "";
  private frozenAuto = false;
  private listening: AbortController | null = null;
  private pointer: { x: number; y: number } | null = null;
  /** where the pointer was when the line of a Shift+Click was last counted: a click there is a click on that line */
  private ghostAt: { x: number; y: number } | null = null;
  private frame = 0;
  private cursor = "";
  private drawings: Drawing[] = [];
  private drawingsFor = "";
  private selected: string | null = null;
  private draft: { kind: DrawingKind; points: DrawPoint[] } | null = null;
  /** a handle of the selected drawing that is being dragged */
  private dragging: { id: string; handle: string; moved: boolean; before: Drawing; stop: AbortController } | null = null;
  private disposed = false;
  private hoverIndex: number | null = null;
  // the recording
  private flowData: RecordFlow | null = null;
  private flowLoaded: FlowLoaded | null = null;
  private booksData: RecordBooks | null = null;
  private booksLoaded: FlowLoaded | null = null;
  private heatKey = "";
  private seq = 0;
  private readTimer = 0;
  private pollTimer = 0;
  private busy = 0;
  private flowError: string | null = null;
  private foot: FootBar[] = [];
  private footKey = "";
  private statusKey = "";
  private cvdKey = "";
  private rangeKey = "";
  private cvdSummary: { slots: number; last: number | null } = { slots: 0, last: null };
  private tools: AnalysisTools;
  private studies: ChartStudies;
  private footStats: FootStats;
  private notesKey = "";
  private footPublished = "";
  private signalReads: SignalReads;
  private signalTimer = 0;
  private legendsKey = "";

  constructor(
    private wrap: HTMLDivElement,
    host: ChartHost,
    props: ChartProps,
  ) {
    ensureStyle();
    this.host = host;
    this.props = props;
    this.overlayEngine = new OverlayEngine({
      feed: () => this.host.overlay?.feed() ?? NO_FEED,
      namer: (address) => this.host.overlay?.namer(address) ?? { label: address, named: false },
      ask: (path, body) => (this.host.ask ? this.host.ask(path, body) : Promise.reject(new Error("the desk cannot be asked from here"))),
      read: (path) => this.host.read(path),
    });
    this.overlayEngine.onAnswer = () => this.syncOverlays();
    const holder = document.createElement("div");
    holder.style.cssText = "position:absolute;left:0;top:0";
    wrap.appendChild(holder);
    this.holder = holder;
    const credit = document.createElement("div");
    this.credit = credit;
    credit.setAttribute("data-chart-credit", "");
    credit.textContent = "Charts: TradingView Lightweight Charts";
    credit.title = "TradingView Lightweight Charts™, Copyright (c) 2025 TradingView, Inc. (tradingview.com), Apache License 2.0";
    // in the strip under the volume bars and above the time axis (a row of about 26 px at the chart's foot): on the axis it lay on the first time label, and over the bars it lay on
    // them. The colour is the hint text of the desk, which every palette holds to 4.5:1 on the surface behind the chart (the credit stays: it is the library's licence notice)
    credit.style.cssText = `position:absolute;left:4px;bottom:${TIME_AXIS_PX + 3}px;font:${CHART_PX.label}px/${CREDIT_LINE_PX}px sans-serif;white-space:nowrap;color:${theme.css("fg-faint")};pointer-events:none;user-select:none;z-index:1`;
    wrap.appendChild(credit);
    this.chart = createChart(holder, {
      width: Math.max(120, props.width),
      height: props.height,
      autoSize: false,
      layout: {
        background: { type: ColorType.Solid, color: theme.clear },
        textColor: COLORS.axis,
        fontSize: CHART_PX.label,
        fontFamily: CHART_FAMILY,
        // the library's logo is a link out of the desk: the credit is plain text instead
        attributionLogo: false,
        panes: { enableResize: false, separatorColor: theme.color("chart-sep"), separatorHoverColor: theme.color("chart-sep") },
      },
      grid: { vertLines: { visible: false }, horzLines: { visible: false } },
      // the mouse is the desk's own (src/chartPan.ts: pan in both directions, the wheel, the axes, the double click); the library keeps the touch gestures
      handleScroll: { mouseWheel: false, pressedMouseMove: false, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: { time: false, price: false }, axisDoubleClickReset: { time: false, price: false } },
      crosshair: {
        mode: crosshairMode(),
        // the time under the crosshair is a tag of the desk's own at the foot of the pane (src/chartDesk.ts): the library's label on the time axis covers the tick beside it
        vertLine: { color: COLORS.cross, style: LineStyle.Dashed, width: 1, labelVisible: false, labelBackgroundColor: COLORS.tagBg },
        horzLine: { color: COLORS.cross, style: LineStyle.Dashed, width: 1, labelVisible: false },
      },
      rightPriceScale: { borderVisible: false, minimumWidth: GUTTER },
      timeScale: {
        borderVisible: false,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 3,
        minBarSpacing: 1.5,
        tickMarkFormatter: (time: unknown, type: number) => {
          // a tick so near the left edge that its label would be cut (":40" for "01:40") is left without one (src/chartAxis.ts)
          if (labelWouldBeCut(this.chart?.timeScale().timeToCoordinate(time as never), CHART_PX.label)) return "";
          const ms = Number(time) * 1000;
          // a daily candle is a day of UTC: its date is that day's wherever the desk runs, and the first of a year says the year
          if (this.props.interval === "1d") return type === 0 ? String(new Date(ms).getUTCFullYear()) : deskDayMonth(ms, "utc");
          return type <= 2 ? deskDayMonth(ms) : deskMinute(ms);
        },
      },
      localization: this.timeWords(),
    });
    this.candleSeries = this.chart.addSeries(CandlestickSeries, {
      upColor: COLORS.up,
      downColor: COLORS.down,
      borderVisible: false,
      wickUpColor: COLORS.wickUp,
      wickDownColor: COLORS.wickDown,
      lastValueVisible: false,
      priceLineVisible: false,
    });
    this.candleSeries.priceScale().applyOptions({ scaleMargins: { top: TOP_MARGIN, bottom: BOTTOM_MARGIN }, textColor: theme.clear, ticksVisible: false, minimumWidth: GUTTER, borderVisible: false });
    this.volumeSeries = this.chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "vol",
      lastValueVisible: false,
      priceLineVisible: false,
      autoscaleInfoProvider: (original: () => { priceRange: { minValue: number; maxValue: number } | null } | null) => {
        const base = original();
        return base && base.priceRange ? { priceRange: { minValue: 0, maxValue: base.priceRange.maxValue } } : base;
      },
    });
    this.volumeSeries.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0.04 } });
    this.scriptSeries = new ScriptSeries(this.chart, this.candleSeries);
    this.flowLayer.now = () => this.host.clock();
    this.desk.extraTags = (priceH) => this.flowLayer.profileTags(priceH);
    this.candleSeries.attachPrimitive(this.flowLayer);
    this.candleSeries.attachPrimitive(this.magnetLayer);
    this.candleSeries.attachPrimitive(this.signalLayer);
    this.candleSeries.attachPrimitive(this.overlayLayer);
    this.candleSeries.attachPrimitive(this.analysisLayer);
    this.candleSeries.attachPrimitive(this.drawLayer);
    this.candleSeries.attachPrimitive(this.desk);
    this.desk.onFrame = (rows, ms, names, boxes, edges, places, axisTags, timeTag) => {
      // the line of a Shift+Click is counted again with every frame drawn while Shift is held: the pointer rests, the price and the scale do not, and the
      // line has to name the order a click would place now (its side is the side of the last price the pointer's price is on)
      if (this.shift) this.updateGhost();
      if (this.wrap.dataset.chartPlaces !== places) this.wrap.dataset.chartPlaces = places;
      if (this.wrap.dataset.chartAxisTags !== axisTags) this.wrap.dataset.chartAxisTags = axisTags;
      if (timeTag === "") {
        if (this.wrap.dataset.chartTimeTag !== undefined) delete this.wrap.dataset.chartTimeTag;
      } else if (this.wrap.dataset.chartTimeTag !== timeTag) this.wrap.dataset.chartTimeTag = timeTag;
      if (this.wrap.dataset.chartEdges !== edges) this.wrap.dataset.chartEdges = edges;
      if (this.wrap.dataset.chartAlertBoxes !== boxes) this.wrap.dataset.chartAlertBoxes = boxes;
      if (this.wrap.dataset.axisRows !== rows) this.wrap.dataset.axisRows = rows;
      if (this.wrap.dataset.chartLines !== names) this.wrap.dataset.chartLines = names;
      // where the handles of the selected drawing are on the pane, readable from outside
      const handles = this.handleDump();
      if (handles) {
        if (this.wrap.dataset.chartHandles !== handles) this.wrap.dataset.chartHandles = handles;
      } else if (this.wrap.dataset.chartHandles !== undefined) delete this.wrap.dataset.chartHandles;
      // the frame is drawn: the library has the range that was asked for
      this.pendingTime = null;
      this.publishNav();
      // where each line of the desk stands on the pane (its name and the row of its price), readable from outside
      const lineRows = JSON.stringify(this.desk.frame.lines.map((line) => [line.text, Math.round(line.y)]));
      if (this.wrap.dataset.chartLineRows !== lineRows) this.wrap.dataset.chartLineRows = lineRows;
      // what the plate of a held line says, and the order a Shift+Click would place: readable from outside
      const held = this.desk.view.held;
      const plate = held && held.live && !held.off ? held.plate.map((part) => part.text).join(" | ") : "";
      if (plate) {
        if (this.wrap.dataset.chartPlate !== plate) this.wrap.dataset.chartPlate = plate;
      } else if (this.wrap.dataset.chartPlate !== undefined) delete this.wrap.dataset.chartPlate;
      const ghost = this.desk.view.ghost;
      if (ghost) {
        const text = `${ghost.ok ? "" : "refused: "}${ghost.text}`;
        if (this.wrap.dataset.chartGhost !== text) this.wrap.dataset.chartGhost = text;
      } else if (this.wrap.dataset.chartGhost !== undefined) delete this.wrap.dataset.chartGhost;
      this.syncChasing();
      this.syncCluster();
      this.syncLabelChip();
      // where the time line of another chart's crosshair stands on this pane (Crosshair Sync), readable from outside
      const syncX = this.desk.frame.syncX;
      if (syncX !== null) {
        const text = String(Math.round(syncX));
        if (this.wrap.dataset.chartSyncX !== text) this.wrap.dataset.chartSyncX = text;
      } else if (this.wrap.dataset.chartSyncX !== undefined) delete this.wrap.dataset.chartSyncX;
      const text = ms.toFixed(1);
      if (this.wrap.dataset.drawMs !== text && performance.now() - this.stampedAt >= 250) {
        this.stampedAt = performance.now();
        this.wrap.dataset.drawMs = text;
      }
    };
    // how far the lines are from the candles' own scale at each frame drawn: counted while the box carries the attribute (the tests put it there)
    this.desk.onGlue = (frames, worst) => {
      const text = `${frames}|${worst}`;
      if (this.wrap.dataset.chartGlue !== undefined && this.wrap.dataset.chartGlue !== text) this.wrap.dataset.chartGlue = text;
    };
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(() => this.onRange());
    this.studies = new ChartStudies(
      this.chart,
      (path, body) => (this.host.ask ? this.host.ask(path, body) : Promise.reject(new Error("the desk cannot be asked from here"))),
      () => this.clockNow(),
      () => this.onStudies(),
    );
    this.footStats = new FootStats(
      <T,>(path: string) => this.host.read<T>(path),
      () => this.clockNow(),
      () => this.refresh(),
    );
    this.magnetLayer.onFrame = (summary) => {
      if (this.wrap.dataset.chartMagnets !== summary) this.wrap.dataset.chartMagnets = summary;
    };
    this.signalReads = new SignalReads(
      <T,>(path: string) => this.host.read<T>(path),
      () => this.onSignals(),
    );
    this.signalLayer.onFrame = (summary) => {
      if (this.wrap.dataset.chartSignals !== summary) this.wrap.dataset.chartSignals = summary;
    };
    // the desk's labels and a box's panel keep off the tags of the overlays; the R:R boxes' tags and panels are laid out with the desk's own labels, in one pass
    const overlayTags = () => [...this.overlayLayer.geo.rail.map((item) => ({ x: item.x, y: item.labelY - 7, w: item.w, h: 14 })), ...this.overlayLayer.geo.names.map((name) => ({ x: name.x, y: name.y - 7, w: name.w, h: 14 }))];
    this.drawLayer.view.avoid = overlayTags;
    this.desk.avoid = overlayTags;
    this.desk.boxLabels = (geometry) => this.drawLayer.wanted(geometry);
    this.desk.readout = () => this.head().rects;
    this.desk.bounds = () => {
      const { bottom, foot } = this.head();
      return { top: bottom, foot };
    };
    this.drawLayer.view.headBottom = () => this.head().bottom;
    this.drawLayer.view.placed = (id) => {
      const placed = this.desk.frame.placedById.get(id);
      return placed ?? null;
    };
    registerLabelHook(this);
    // the R:R boxes: where their buttons are and what their panels say, readable from outside
    this.drawLayer.onFrame = (summary) => {
      if (summary === null) {
        if (this.wrap.dataset.chartBoxes !== undefined) delete this.wrap.dataset.chartBoxes;
      } else if (this.wrap.dataset.chartBoxes !== summary) this.wrap.dataset.chartBoxes = summary;
    };
    // the overlays: what the last frame laid out (the tests read it) and how long the layout took
    this.overlayLayer.view.reserved = () => this.magnetLayer.bands.map((band) => ({ y: band.labelY, w: band.label.length * 6 + 8 }));
    this.overlayLayer.onFrame = (summary, ms) => {
      const chosen = this.overlayLayer.view.settings;
      // nothing is switched on: nothing is published, and a fresh profile leaves the chart's box as it was
      if (!chosen || !(OverlayEngine.wantsStore(chosen) || chosen.levels.on)) {
        if (this.wrap.dataset.chartOverlays !== undefined) delete this.wrap.dataset.chartOverlays;
        if (this.wrap.dataset.overlayMs !== undefined) delete this.wrap.dataset.overlayMs;
        return;
      }
      if (this.wrap.dataset.chartOverlays !== summary) this.wrap.dataset.chartOverlays = summary;
      if (this.wrap.dataset.overlayMs !== ms.toFixed(2) && performance.now() - this.overlayStamp >= 250) {
        this.overlayStamp = performance.now();
        this.wrap.dataset.overlayMs = ms.toFixed(2);
      }
    };
    this.analysisLayer.onFrame = (summary) => {
      if (this.wrap.dataset.chartAnalysis !== summary) this.wrap.dataset.chartAnalysis = summary;
    };
    // the delta written on each row of the volume profile (cluster over profile), readable from outside
    this.flowLayer.onDeltas = (summary) => {
      if (this.wrap.dataset.chartProfileDeltas !== summary) this.wrap.dataset.chartProfileDeltas = summary;
    };
    // the analysis tools listen before the chart's own pointer code: while a tool is armed they take the events
    this.tools = new AnalysisTools({
      wrap,
      layer: this.analysisLayer,
      state: () => ({ coin: this.props.market, candles: this.props.candles, intervalMs: INTERVAL_MS[this.props.interval], tick: this.tickNow() }),
      pane: () => (this.desk.frame.ready ? { width: this.desk.frame.width, height: this.desk.frame.height } : null),
      read: <T,>(path: string) => this.host.read<T>(path),
      clock: () => this.clockNow(),
      done: () => this.host.analysisToolDone?.(),
      changed: () => this.refresh(),
    });
    wrap.addEventListener("mousemove", this.onMove, true);
    wrap.addEventListener("mouseleave", this.onLeave, true);
    wrap.addEventListener("mousedown", this.onDown, true);
    wrap.addEventListener("mouseup", this.onUp, true);
    wrap.addEventListener("contextmenu", this.onContext, true);
    window.addEventListener("storage", this.onStorage);
    window.addEventListener("mousedown", this.onPressSeen, true);
    window.addEventListener("keydown", this.onKey);
    window.addEventListener("keyup", this.onKey);
    window.addEventListener("blur", this.onBlur);
    this.pollTimer = window.setInterval(() => this.poll(), POLL_MS);
    // the navigation: the pointer code, and the door the rest of the page drives the chart by (src/chartNav.ts)
    this.surface = this.panSurface();
    this.pan = new ChartPan(this.surface);
    this.navHandle = { wrap, command: (command, on) => this.command(command, on), snapshot: () => this.navSnapshot() };
    this.unregister = registerNav(this.navHandle);
    this.unregisterSync = registerSync(this.syncView);
    this.offPrefs = onNavChange(() => this.applyLooks());
    this.offTheme = theme.onChange(() => this.applyTheme());
    this.offClock = prefsStore.subscribe(() => this.applyClock());
    this.applyLooks();
    this.apply(props, true);
  }

  /**
   * A theme was applied (src/theme/theme.ts): what the library holds of colours is set again (its text, the crosshair, the separators, the candles and
   * their volume, the lines over them and their reference lines, the derivative panes), then every layer of the desk paints with the new ones.
   */
  private applyTheme() {
    if (this.disposed) return;
    const sep = theme.color("chart-sep");
    this.chart.applyOptions({ layout: { textColor: COLORS.axis, panes: { separatorColor: sep, separatorHoverColor: sep } }, crosshair: { vertLine: { color: COLORS.cross, labelBackgroundColor: COLORS.tagBg }, horzLine: { color: COLORS.cross } } });
    this.candleSeries.applyOptions(this.candleLook(this.footprintOn));
    if (this.props.candles.length > 0) this.volumeSeries.setData(this.props.candles.map((c) => this.volumeBar(c)));
    for (const [id, study] of this.lines) for (const series of study.series) series.applyOptions({ color: LINE_LOOK[id].color });
    for (const sub of this.subs) {
      sub.series.applyOptions({ color: LINE_LOOK[sub.id].color });
      for (const line of sub.lines) line.applyOptions({ color: theme.color("ink-600") });
    }
    this.studies.retheme();
    // the page's own legends carry colours (their swatches): said again, with the new ones
    this.syncSignals();
    this.refresh();
  }

  private pan: ChartPan;
  private surface: PanSurface;
  private navHandle: NavHandle;
  private unregister: () => void;
  private offPrefs: () => void;
  private offClock: () => void;
  private zone = currentDeskZone();
  private offTheme: () => void;
  private navKey = "";
  private lastNav: NavSnapshot | null = null;

  /** A drawing made, moved or removed in another window of the desk (a pop-out, the desk page): this chart shows it too. */
  private onStorage = (event: StorageEvent) => {
    const changed = this.disposed ? null : drawingsChangedElsewhere(event.key, this.drawingsFor, this.selected);
    if (!changed) return;
    this.drawings = changed.drawings;
    this.selected = changed.selected;
    this.publishDrawings();
    this.host.drawings?.(this.drawings, this.selected);
    this.desk.view.marks = this.drawMarks();
    this.drawLayer.view.drawings = this.drawings;
    this.drawLayer.view.selectedId = this.selected;
    this.refresh();
  };

  /** The labels the layout left out for lack of room, as the `+N` chip in the chart's corner: how many, and their texts in its tooltip. */
  private syncLabelChip() {
    const f = this.desk.frame;
    const gone = f.ready ? f.dropped : [];
    let chip = this.labelChip;
    if (gone.length === 0) {
      if (chip) chip.style.display = "none";
      return;
    }
    if (!chip) {
      chip = document.createElement("div");
      chip.setAttribute("data-chart-label-chip", "");
      // a control of the page on the chart: a press on it is its own
      chip.setAttribute("data-chart-ui", "");
      chip.style.cssText = `position:absolute;right:${GUTTER + 6}px;top:${READOUT_PX + 2}px;z-index:3;padding:0 5px;height:14px;line-height:13px;font:${CHART_PX.label}px/13px ${CHART_FAMILY};color:${theme.css("fg-dim")};background:${theme.css("ink-800")};border:1px solid ${theme.css("ink-500")};border-radius:2px;cursor:default;user-select:none`;
      this.wrap.appendChild(chip);
      this.labelChip = chip;
    }
    const text = `+${gone.length}`;
    const title = [`${gone.length === 1 ? "A label was" : "Labels were"} left out for lack of room on this chart:`, ...gone.map((label) => label.text ?? label.id)].join("\n");
    if (chip.textContent !== text) chip.textContent = text;
    if (chip.title !== title) chip.title = title;
    chip.style.display = "block";
  }
  private labelChip: HTMLDivElement | null = null;

  /** The element the chart is built in. */
  box(): HTMLElement {
    return this.wrap;
  }

  /**
   * The chart with its price lines, leaders, handles, candles and volume left out (`false`) or back (`true`). For the tests that compare a frame with and
   * without them: inside the box of a label, painted on an opaque background after every line, the two frames are the same.
   */
  probePaint(on: boolean) {
    this.desk.paintLines = on;
    this.drawLayer.paintLines = on;
    const clear = theme.clear;
    this.candleSeries.applyOptions(on ? { upColor: COLORS.up, downColor: COLORS.down, wickUpColor: COLORS.wickUp, wickDownColor: COLORS.wickDown } : { upColor: clear, downColor: clear, wickUpColor: clear, wickDownColor: clear });
    this.volumeSeries.applyOptions({ visible: on });
    this.refresh();
  }

  /**
   * The page's own text over the top of the canvas, which stands on a backdrop (the candle readout and the info line under it, and the legends' note): where
   * it is on the chart, in CSS px, and where the readout ends. A label laid under one would be drawn pale, so none is (read at most every 30 ms: it is layout).
   */
  private head(): { rects: Rect[]; bottom: number; foot: number } {
    const now = performance.now();
    if (this.headRead && now - this.headRead.at < 30) return this.headRead;
    const outer = this.wrap.getBoundingClientRect();
    const sx = outer.width > 0 ? this.wrap.clientWidth / outer.width : 1;
    const sy = outer.height > 0 ? this.wrap.clientHeight / outer.height : 1;
    const rects: Rect[] = [];
    let bottom = 0;
    for (const element of this.wrap.querySelectorAll<HTMLElement>("[data-chart-head] > *, [data-flow-note]")) {
      const r = element.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) continue;
      const rect = { x: (r.left - outer.left) * sx, y: (r.top - outer.top) * sy, w: r.width * sx, h: r.height * sy };
      rects.push(rect);
      if (element.parentElement?.hasAttribute("data-chart-head")) bottom = Math.max(bottom, rect.y + rect.h);
    }
    // the credit at the foot of the pane: the arrow tags of a level below the range stand above it
    const credit = this.credit.getBoundingClientRect();
    const foot = credit.height > 2 ? (credit.top - outer.top) * sy : Infinity;
    this.headRead = { at: now, rects, bottom, foot };
    return this.headRead;
  }
  private headRead: { at: number; rects: Rect[]; bottom: number; foot: number } | null = null;

  /** What the arrow tags at the pane's edges are in the last frame, and the room they stand in (the test hook's `edges()`). */
  edgeReport(): EdgeReport | null {
    const f = this.desk.frame;
    if (!f.ready || !this.wrap.isConnected) return null;
    const { bottom, foot } = this.head();
    return { width: f.width, priceH: f.priceH, head: bottom, foot: Number.isFinite(foot) ? foot : f.height, tags: this.desk.edgeDump() };
  }

  /** What this chart laid out in its last frame (the test hook `window.__KERF_CHART_LABELS__` reads it): the market, the chart's area and every label. */
  labelReport(): { market: string; area: number; selected: boolean; labels: LaidLabel[] } | null {
    const f = this.desk.frame;
    if (!f.ready || !this.wrap.isConnected) return null;
    const selected = this.host.selected?.() ?? null;
    return { market: this.props.market, area: this.wrap.clientWidth * this.wrap.clientHeight, selected: selected !== null && selected === this.props.market, labels: this.desk.labelDump() };
  }

  /**
   * The rings on the tags of the chased orders, and what the tags say (`data-chart-chasing-tags`: words, side, price and
   * row of each), set where the frame just laid them out: they move with the canvas, not a frame behind it.
   */
  private syncChasing() {
    const tags = this.desk.frame.chasing;
    while (this.rings.length > tags.length) this.rings.pop()?.remove();
    tags.forEach((tag, i) => {
      let ring = this.rings[i];
      if (!ring) {
        ring = document.createElement("span");
        ring.setAttribute("data-chart-chasing", "");
        this.wrap.appendChild(ring);
        this.rings.push(ring);
      }
      const left = `${tag.x}px`;
      const top = `${tag.y}px`;
      if (ring.style.left !== left) ring.style.left = left;
      if (ring.style.top !== top) ring.style.top = top;
      if (ring.dataset.chartChasing !== tag.text) ring.dataset.chartChasing = tag.text;
      if (ring.dataset.side !== tag.side) ring.dataset.side = tag.side;
    });
    const said = tags.length > 0 ? JSON.stringify(tags.map((tag) => [tag.text, tag.side, tag.px, Math.round(tag.y)])) : "";
    if (said) {
      if (this.wrap.dataset.chartChasingTags !== said) this.wrap.dataset.chartChasingTags = said;
    } else if (this.wrap.dataset.chartChasingTags !== undefined) delete this.wrap.dataset.chartChasingTags;
    // the probe of the lines against the candles' scale counts while its attribute is there
    const probing = this.wrap.dataset.chartGlue !== undefined;
    if (probing !== this.desk.probing) {
      this.desk.probing = probing;
      this.desk.glue = { frames: 0, worst: 0 };
    }
  }
  private rings: HTMLSpanElement[] = [];

  private holder: HTMLDivElement;
  private credit: HTMLDivElement;
  /** the share of the price pane the volume bars leave free at its foot, for the credit (see `placeCredit`) */
  private creditStrip = 0.04;
  private stampedAt = -Infinity;
  private overlayStamp = -Infinity;

  // the overlays

  private overlayInput(): OverlayInput {
    const { props } = this;
    const times = this.flowLayer.visibleTimes();
    return {
      settings: props.overlays ?? NO_OVERLAYS,
      market: props.market,
      intervalMs: INTERVAL_MS[props.interval],
      candles: props.candles,
      tick: this.tickNow(),
      visible: times ? [times[0], times[1]] : null,
      suppressed: !props.overlays,
      feedsOn: props.feedsOn ?? null,
    };
  }

  /**
   * Brings the overlays up to date from the page: what the engine holds, the layer's view, and the store listener (held
   * only while an overlay that reads the store is on). A frame is asked for only when something drawn changed.
   */
  private syncOverlays() {
    if (this.disposed) return;
    const { props } = this;
    const settings = props.overlays;
    const layer = this.overlayLayer.view;
    layer.settings = settings ?? null;
    layer.engine = this.overlayEngine;
    layer.candles = props.candles;
    layer.interval = INTERVAL_MS[props.interval];
    layer.szDecimals = props.szDecimals;
    layer.pxMax = props.pxMaxDecimals;
    layer.tick = this.tickNow();
    layer.now = this.clockNow();
    const wants = Boolean(settings && OverlayEngine.wantsStore(settings));
    if (wants && !this.unwatchStore && this.host.overlay) this.unwatchStore = this.host.overlay.watch(() => this.onOverlayStore());
    else if (!wants && this.unwatchStore) {
      this.unwatchStore();
      this.unwatchStore = null;
    }
    const changed = this.overlayEngine.sync(this.overlayInput());
    if (changed || settings !== this.overlaysSeen) {
      this.overlaysSeen = settings;
      this.publishNotes();
      this.schedule();
    }
  }
  private overlaysSeen: OverlaySettings | undefined;

  /** The store changed (a book frame, a quote, a fill): the overlays read it, at most once a frame. */
  private onOverlayStore() {
    if (this.disposed) return;
    const layer = this.overlayLayer.view;
    layer.now = this.clockNow();
    if (this.overlayEngine.sync(this.overlayInput())) {
      this.publishNotes();
      this.schedule();
    }
  }

  /** The words of a moment for the library's own labels. A new object: the library forgets the labels of the axis it has kept when it is given one. */
  private timeWords() {
    return { timeFormatter: (time: unknown) => timeLabel(Number(time) * 1000, this.props.interval, true) };
  }

  /** The desk's clock was changed between Local and UTC: the axis and every label of the chart are written anew. */
  private applyClock() {
    const zone = currentDeskZone();
    if (this.disposed || zone === this.zone) return;
    this.zone = zone;
    this.chart.applyOptions({ localization: this.timeWords() });
    this.publishNotes();
    // the words "recorded from 14:03" are made with the read
    this.scheduleRead(0);
    this.schedule();
  }

  /** Hands the chart new props. Cheap when nothing changed. */
  setProps(props: ChartProps) {
    this.apply(props, false);
  }

  dispose() {
    this.disposed = true;
    window.clearInterval(this.pollTimer);
    window.clearTimeout(this.readTimer);
    window.clearTimeout(this.signalTimer);
    this.unwatchStore?.();
    this.unwatchStore = null;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.listening?.abort();
    this.listening = null;
    this.dragging?.stop.abort();
    this.dragging = null;
    this.held = null;
    this.pan.dispose();
    this.unregister();
    forgetLabelHook(this);
    this.offPrefs();
    this.offClock();
    this.offTheme();
    this.tools.dispose();
    this.studies.dispose();
    this.unregisterSync?.();
    this.wrap.removeAttribute("data-overlay");
    this.wrap.removeEventListener("mousemove", this.onMove, true);
    this.wrap.removeEventListener("mouseleave", this.onLeave, true);
    this.wrap.removeEventListener("mousedown", this.onDown, true);
    this.wrap.removeEventListener("mouseup", this.onUp, true);
    this.wrap.removeEventListener("contextmenu", this.onContext, true);
    window.removeEventListener("storage", this.onStorage);
    window.removeEventListener("mousedown", this.onPressSeen, true);
    window.removeEventListener("keydown", this.onKey);
    window.removeEventListener("keyup", this.onKey);
    window.removeEventListener("blur", this.onBlur);
    for (const entry of this.pending) window.clearTimeout(entry.timer);
    this.pending.length = 0;
    this.chart.remove();
    this.holder.remove();
    this.credit.remove();
    for (const ring of this.rings) ring.remove();
    this.rings.length = 0;
  }

  // navigation: what src/chartPan.ts needs of this chart, and the commands of src/chartNav.ts

  private panSurface(): PanSurface {
    const scale = () => this.candleSeries.priceScale();
    const times = () => this.chart.timeScale();
    return {
      wrap: this.wrap,
      point: (event) => this.pointOf(event),
      geometry: () => {
        const f = this.desk.frame;
        if (!f.ready) return null;
        const chartH = this.wrap.clientHeight;
        return { paneW: f.width, mainH: f.height, panesH: Math.max(f.height, chartH - times().height()), chartW: this.wrap.clientWidth, chartH };
      },
      time: () => {
        // the library applies a new visible range at its next frame: until then the range that was asked for is the one the chart has
        const asked = this.askedTime();
        if (asked) return asked;
        const ts = times();
        const range = ts.getVisibleLogicalRange();
        const width = ts.width();
        if (!range || !(width > 0)) return null;
        return { width, barSpacing: width / (range.to - range.from + 1), rightOffset: ts.scrollPosition() };
      },
      setTime: (view) => {
        const ts = times();
        const range = ts.getVisibleLogicalRange();
        if (!range || !(view.barSpacing > 0)) return;
        // the library's own coordinates: the last bar's index is where the right offset counts from
        const to = range.to - ts.scrollPosition() + view.rightOffset;
        ts.setVisibleLogicalRange({ from: to - view.width / view.barSpacing + 1, to });
        this.pendingTime = view;
        this.pendingAt = performance.now();
      },
      spacingBounds: () => {
        const options = times().options();
        return { min: options.minBarSpacing > 0 ? options.minBarSpacing : 0.5, max: options.maxBarSpacing > 0 ? options.maxBarSpacing : times().width() * 0.5 };
      },
      defaultTime: () => {
        const width = times().width();
        return width > 0 ? { width, barSpacing: this.defaultSpacing(), rightOffset: times().options().rightOffset } : null;
      },
      range: () => scale().getVisibleRange(),
      setRange: (range) => scale().setVisibleRange(range),
      setAuto: (on) => scale().setAutoScale(on),
      isAuto: () => scale().options().autoScale,
      priceAt: (y) => this.desk.priceAtY(y),
      innerPx: () => {
        const range = scale().getVisibleRange();
        const top = this.candleSeries.coordinateToPrice(20);
        const bottom = this.candleSeries.coordinateToPrice(120);
        if (!range || top == null || bottom == null || !(top > bottom)) return 100;
        return ((range.to - range.from) * 100) / (top - bottom);
      },
      spanLimits: () => {
        const last = this.props.candles[this.props.candles.length - 1];
        const tick = this.tickNow();
        return { min: tick * 6, max: Math.max(tick * 1e6, (last ? Math.abs(last.c) : 1) * 200) };
      },
      candles: () => {
        const all = this.props.candles;
        const range = times().getVisibleLogicalRange();
        if (!range) return { visible: [], all };
        const from = Math.max(0, Math.ceil(range.from));
        const to = Math.min(all.length - 1, Math.floor(range.to));
        return { visible: all.slice(from, to + 1), all };
      },
      objectAt: (point) => this.desk.grabAt(point.x, point.y) !== null || this.drawLayer.handleAt(this.selectedOne(), point.x, point.y) !== null || this.desk.crossAt(point.x, point.y) !== null || pickDrawing(this.drawings, this.drawLayer.project, point.x, point.y) !== null,
      changed: () => {
        this.refresh();
        this.publishNav();
        this.onRange();
      },
      looks: () => this.applyLooks(),
    };
  }

  /** The bar width a chart starts with (and Reset and a double click on the time axis go back to): about 120 candles over the pane. */
  private defaultSpacing(): number {
    const { candles, width } = this.props;
    const plot = Math.max(60, width - GUTTER - (this.props.tidy ? LABEL_ROOM_PX : 0));
    // a footprint needs room for its cells whatever the number of candles
    return this.props.flow.footprint ? FOOTPRINT_SLOT_PX + 8 : Math.max(4, Math.min(14, plot / Math.min(Math.max(candles.length, 1), 120)));
  }

  /** The bar width and the room at the right a chart starts with: on the new desk the names of the levels stand in that room, clear of the candles. */
  private startTime(): { barSpacing: number; rightOffset: number } {
    const barSpacing = this.defaultSpacing();
    return { barSpacing, rightOffset: this.props.tidy && !this.props.flow.footprint ? Math.ceil(LABEL_ROOM_PX / barSpacing) : 3 };
  }

  /** The command of the scale bar, the palette and Alt+R. */
  command(command: NavCommand, on?: boolean) {
    this.pan.command(command, on);
  }

  /** What the chart's navigation shows now. */
  navSnapshot(): NavSnapshot {
    const scale = this.candleSeries.priceScale();
    const ts = this.chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    const width = ts.width();
    const prefs = chartPrefs();
    const pending = this.askedTime();
    return {
      auto: scale.options().autoScale,
      lock: prefs.lock,
      crosshair: prefs.crosshair,
      magnet: prefs.magnet,
      range: scale.getVisibleRange(),
      spacing: pending ? pending.barSpacing : range && width > 0 ? width / (range.to - range.from + 1) : 0,
      offset: pending ? pending.rightOffset : range ? ts.scrollPosition() : 0,
    };
  }
  /** a time range asked for that the library has not drawn yet (and since when: one that no frame came for is forgotten) */
  private pendingTime: TimeView | null = null;
  private pendingAt = 0;
  private askedTime(): TimeView | null {
    return this.pendingTime && performance.now() - this.pendingAt < 400 ? this.pendingTime : null;
  }

  /** Puts what the navigation shows on the chart's box (`data-chart-scale` and the others) and tells the scale bar when its buttons change. */
  private publishNav() {
    if (this.disposed) return;
    this.syncBarYield();
    // the pane's size, so a reader of the range and the spacing can place a pixel on the chart
    const frame = this.desk.frame;
    const pane = frame.ready ? `${Math.round(frame.width)}x${Math.round(frame.height)}` : "";
    if (this.wrap.getAttribute("data-chart-pane-size") !== pane) this.wrap.setAttribute("data-chart-pane-size", pane);
    const next = this.navSnapshot();
    if (this.lastNav && sameNav(this.lastNav, next)) return;
    this.lastNav = next;
    for (const [name, value] of Object.entries(navAttributes(next))) if (this.wrap.getAttribute(name) !== value) this.wrap.setAttribute(name, value);
    const key = `${next.auto}|${next.lock}|${next.crosshair}|${next.magnet}`;
    if (key !== this.navKey) {
      this.navKey = key;
      this.host.nav?.(next);
    }
  }

  /**
   * The scale bar dims while a name or an edge tag of a line is within a few pixels of it (`data-chart-bar-yield`),
   * so it never hides one; the buttons stay where they are and keep working.
   */
  private syncBarYield() {
    const f = this.desk.frame;
    if (!f.ready) return;
    const key = `${f.labels.map((label) => `${Math.round(label.x)},${Math.round(label.y)},${Math.round(label.w)}`).join(";")}|${this.wrap.clientWidth}x${this.wrap.clientHeight}`;
    if (key === this.yieldKey) return;
    this.yieldKey = key;
    const bar = this.wrap.querySelector<HTMLElement>("[data-chart-scalebar]");
    if (!bar) return;
    const outer = this.wrap.getBoundingClientRect();
    const inner = bar.getBoundingClientRect();
    const sx = outer.width > 0 ? this.wrap.clientWidth / outer.width : 1;
    const sy = outer.height > 0 ? this.wrap.clientHeight / outer.height : 1;
    const box = { x: (inner.left - outer.left) * sx, y: (inner.top - outer.top) * sy, w: inner.width * sx, h: inner.height * sy };
    const touches = f.labels.some((label) => boxesTouch(box, { x: label.x, y: label.y - 7, w: label.w, h: 14 }));
    if (touches) this.wrap.setAttribute("data-chart-bar-yield", "");
    else this.wrap.removeAttribute("data-chart-bar-yield");
  }
  private yieldKey = "";

  /** The crosshair and the magnet as the saved choices have them (they are changed in any window). */
  private applyLooks() {
    if (this.disposed) return;
    const prefs = chartPrefs();
    const key = `${prefs.crosshair}|${prefs.magnet}`;
    if (key !== this.looksKey) {
      this.looksKey = key;
      this.chart.applyOptions({ crosshair: { mode: crosshairMode() } });
      this.desk.view.crosshair = prefs.crosshair;
      this.desk.view.magnet = this.magnetOn();
      this.refresh();
    }
    this.publishNav();
  }
  private looksKey = "";

  // props

  private apply(props: ChartProps, first: boolean) {
    const before = this.props;
    this.props = props;
    const key = `${props.market}|${props.interval}`;
    const keyChanged = key !== this.shownKey;
    if (keyChanged) {
      this.cancelHold();
      this.draft = null;
      this.selected = null;
      this.flowData = null;
      this.flowLoaded = null;
      this.booksData = null;
      this.booksLoaded = null;
      this.heatKey = "";
      this.foot = [];
      this.footKey = "";
      this.cvdKey = "";
      this.seq += 1;
      this.desk.view.hot = null;
      this.flowLayer.view.heat = null;
      this.flowLayer.view.profile = null;
      this.flowLayer.view.foot = [];
      this.flowLayer.view.coverage = null;
      this.flowLayer.view.start = null;
      this.cvdSummary = { slots: 0, last: null };
      for (const sub of this.subs) if (sub.id === "cvd") sub.series.setData([]);
      this.studies.reset();
      this.signalReads.clear();
      this.footStats.clear();
      this.flowLayer.view.stats = this.footStats.extra;
      // a range kept by hand means nothing on another market or timeframe: back to Auto
      this.pan.marketChanged();
    }
    this.tools.setMarket(props.market);
    this.tools.setTool(props.analysisTool ?? null);
    const drawingsChanged = props.market !== this.drawingsFor;
    if (drawingsChanged) {
      this.drawingsFor = props.market;
      this.drawings = loadDrawings(props.market);
      this.selected = null;
      this.dragging?.stop.abort();
      this.dragging = null;
      this.publishDrawings();
      this.host.drawings?.(this.drawings, this.selected);
    }
    const sized = first || props.width !== before.width || props.height !== before.height;
    if (sized) this.chart.resize(Math.max(120, props.width), props.height, true);
    if (first || props.szDecimals !== before.szDecimals || props.pxMaxDecimals !== before.pxMaxDecimals || keyChanged) this.applyFormat();
    const candlesChanged = first || keyChanged || props.candles !== before.candles;
    const studiesChanged = first || keyChanged || props.indicators !== before.indicators || props.studies !== before.studies;
    const flowChanged = first || keyChanged || props.flow !== before.flow;
    const levelsChanged = first || keyChanged || props.levels !== before.levels;
    const marksChanged = first || keyChanged || drawingsChanged || props.marks !== before.marks || props.draws?.styles !== before.draws?.styles;
    const toolChanged = props.tool !== before.tool || (props.pick ?? null) !== (before.pick ?? null) || (props.analysisTool ?? null) !== (before.analysisTool ?? null);
    // the candles first: every layer reads them
    if (candlesChanged) {
      this.syncCandles(props.candles, keyChanged);
      this.shownKey = key;
      // how many candles the chart holds and the open time of the newest, readable from outside (a replay shows nothing after its cursor)
      this.wrap.dataset.chartBars = String(props.candles.length);
      this.wrap.dataset.chartLast = String(props.candles[props.candles.length - 1]?.t ?? "");
    }
    if (candlesChanged || studiesChanged) this.syncLines();
    if (candlesChanged || studiesChanged || flowChanged) this.syncSubPanes();
    // the derivative panes of the Studies menu stand after those, and before the scripts' ones
    const analysisChanged = first || keyChanged || (props.analysis ?? NO_ANALYSIS) !== (before.analysis ?? NO_ANALYSIS) || props.spot !== before.spot || props.spotPair !== before.spotPair || props.funding !== before.funding || props.recording !== before.recording;
    if (candlesChanged || studiesChanged || flowChanged || analysisChanged) this.syncStudies();
    // the labels of the panes were made before this: they read again
    if (analysisChanged && !first) this.host.labels?.();
    // the scripts' panes come after the studies' ones, so a study switched on or off moves them
    const scriptsChanged = first || keyChanged || studiesChanged || flowChanged || analysisChanged || props.scripts !== before.scripts || props.trades !== before.trades;
    if (scriptsChanged) {
      this.scriptSeries.sync(props.scripts ?? NO_SCRIPTS, props.candles, 1 + this.subs.length + this.studies.count(), props.trades ?? NO_TRADES);
      const drawn = this.scriptSeries.counts();
      this.wrap.dataset.scriptSeries = String(drawn.series);
      this.wrap.dataset.scriptMarkers = String(drawn.markers);
    }
    if (flowChanged) this.syncFootprintLook(before.flow.footprint);
    // the layers
    const desk = this.desk.view;
    desk.candles = props.candles;
    desk.interval = INTERVAL_MS[props.interval];
    desk.levels = props.levels;
    desk.szDecimals = props.szDecimals;
    desk.pxMax = props.pxMaxDecimals;
    desk.fees = this.host.fees?.(props.market) ?? null;
    desk.movable = this.host.move != null;
    desk.headInset = props.infoRow ? INFO_ROW_PX : 0;
    this.desk.tidy = props.tidy ?? null;
    if (marksChanged) desk.marks = this.drawMarks();
    const flow = this.flowLayer.view;
    flow.choice = props.flow;
    flow.candles = props.candles;
    flow.interval = INTERVAL_MS[props.interval];
    flow.szDecimals = props.szDecimals;
    flow.pxMax = props.pxMaxDecimals;
    this.syncAnalysisLayer();
    const magnets = this.magnetLayer.view;
    magnets.zones = (props.magnets ?? NO_MAGNETS).zones;
    magnets.szDecimals = props.szDecimals;
    magnets.pxMax = props.pxMaxDecimals;
    this.syncSignals();
    this.syncOverlays();
    if (first || keyChanged) this.tools.sync();
    const draw = this.drawLayer.view;
    draw.candles = props.candles;
    draw.interval = INTERVAL_MS[props.interval];
    draw.drawings = this.drawings;
    draw.selectedId = this.selected;
    draw.styles = props.draws?.styles ?? EMPTY_BOOK;
    draw.bells = props.draws?.bells ?? NO_BELLS;
    draw.captions = props.draws?.captions ?? NO_CAPTIONS;
    draw.szDecimals = props.szDecimals;
    draw.pxMax = props.pxMaxDecimals;
    if (toolChanged && props.tool === null) this.draft = null;
    if (toolChanged || first) this.syncOverlay();
    if (toolChanged || keyChanged) draw.draft = this.draftView();
    if (levelsChanged) this.settle();
    this.fit();
    if (levelsChanged) this.refreshLevelsScale();
    if (sized || studiesChanged || flowChanged || analysisChanged || scriptsChanged) {
      this.settlePanes();
      this.reportPanes();
    }
    if (flowChanged) this.scheduleRead(0);
    else if (candlesChanged) this.derive();
    if (candlesChanged || studiesChanged || flowChanged || analysisChanged || levelsChanged || marksChanged || toolChanged || sized || props.magnets !== before.magnets || props.signals !== before.signals) {
      this.refresh();
      this.emitStatus();
    }
  }

  private clockNow(): number {
    const core = this.host.clock();
    return core > 0 ? core : Date.now();
  }

  private tickNow(): number {
    const last = this.props.candles[this.props.candles.length - 1];
    return last ? tickAt(last.c, this.props.szDecimals, this.props.pxMaxDecimals) : 0.01;
  }

  /** The chart's state, for the derivative panes and the TPO. */
  private syncStudies() {
    const { props } = this;
    this.studies.sync(
      {
        coin: props.market,
        interval: props.interval,
        intervalMs: INTERVAL_MS[props.interval],
        candles: props.candles,
        choice: props.analysis ?? NO_ANALYSIS,
        spot: Boolean(props.spot),
        pair: props.spotPair ?? null,
        pairName: props.spotPairName ?? "",
        predicted: props.funding ?? null,
        recording: props.recording,
      },
      1 + this.subs.length,
    );
  }

  /** What the analysis layer draws from the chart's state. */
  private syncAnalysisLayer() {
    const { props } = this;
    const view = this.analysisLayer.view;
    view.candles = props.candles;
    view.interval = INTERVAL_MS[props.interval];
    view.szDecimals = props.szDecimals;
    view.pxMax = props.pxMaxDecimals;
    view.tick = this.tickNow();
    view.tpo = Boolean((props.analysis ?? NO_ANALYSIS).tpo);
    view.now = this.clockNow();
    const made = this.studies.periods();
    view.periods = made.periods;
    view.periodsKey = made.key;
  }

  /** The studies have an answer, or a new word about their data. */
  private onStudies() {
    if (this.disposed) return;
    this.syncAnalysisLayer();
    this.publishNotes();
    this.host.labels?.();
    this.refresh();
  }

  private publishNotes() {
    const notes = [this.studies.tpoNote(), this.footStats.note() ? `trades: ${this.footStats.note()}` : null, ...this.signalReads.notes(this.signalInput()), ...this.overlayEngine.notes()].filter((note): note is string => note !== null);
    const key = JSON.stringify(notes);
    if (key === this.notesKey) return;
    this.notesKey = key;
    this.host.notes?.(notes);
  }

  /** The labels of the panes the Studies menu adds, at a candle. */
  derivLabels(index: number): PaneLabel[] {
    return this.studies.labels(index);
  }

  /** How many profiles and anchors the chart holds, for the tests. */
  analysisCount(): number {
    return this.tools.count();
  }

  private applyFormat() {
    const { szDecimals, pxMaxDecimals } = this.props;
    const last = this.props.candles[this.props.candles.length - 1];
    const tick = last ? tickAt(Math.abs(last.c), szDecimals, pxMaxDecimals) : 0.01;
    this.candleSeries.applyOptions({
      priceFormat: { type: "custom", minMove: tick, formatter: (px: number) => fmtValue(px, szDecimals, pxMaxDecimals) },
    });
  }

  /** A candle's volume bar: its colour is the candle's, faint. */
  private volumeBar(c: Candle) {
    return { time: seconds(c.t), value: Number.isFinite(c.v) ? c.v : 0, color: c.c >= c.o ? theme.rgba("candle-up", 0.32) : theme.rgba("candle-down", 0.32) };
  }

  private syncCandles(candles: Candle[], reset: boolean) {
    const bar = (c: Candle) => ({ time: seconds(c.t), open: c.o, high: c.h, low: c.l, close: c.c });
    const vol = (c: Candle) => this.volumeBar(c);
    const set = () => {
      this.candleSeries.setData(candles.map(bar));
      this.volumeSeries.setData(candles.map(vol));
    };
    const change = candleChange(this.shown, candles);
    try {
      if (reset || !change.tail || this.shown.length === 0) set();
      else {
        for (let i = change.keep; i < candles.length; i++) {
          this.candleSeries.update(bar(candles[i]));
          this.volumeSeries.update(vol(candles[i]));
        }
      }
    } catch {
      // candles the library will not take (out of order): the chart shows what it can instead of taking the page down
      try {
        set();
      } catch {
        this.candleSeries.setData([]);
        this.volumeSeries.setData([]);
      }
    }
    this.shown = candles;
  }

  /** The line series the choices ask for, each fed from the closes. */
  private syncLines() {
    const { candles, indicators, studies } = this.props;
    const want = new Map<string, () => Series[]>();
    if (indicators.vwap) want.set("vwap", () => [vwap(candles)]);
    if (indicators.ema20) want.set("ema20", () => [ema(candles, 20)]);
    if (indicators.ema50) want.set("ema50", () => [ema(candles, 50)]);
    if (studies.sma20) want.set("sma20", () => [sma(candles, 20)]);
    if (studies.sma50) want.set("sma50", () => [sma(candles, 50)]);
    if (studies.boll) {
      want.set("boll", () => {
        const bands = bollinger(candles, 20, 2);
        return [bands.upper, bands.mid, bands.lower];
      });
    }
    for (const [id, study] of this.lines) {
      if (want.has(id)) continue;
      for (const series of study.series) this.chart.removeSeries(series);
      this.lines.delete(id);
    }
    for (const [id, compute] of want) {
      const values = compute();
      let study = this.lines.get(id);
      if (!study) {
        const color = LINE_LOOK[id].color;
        study = {
          series: values.map((_, index) =>
            this.chart.addSeries(LineSeries, {
              color,
              lineWidth: 1,
              lineStyle: id === "boll" && index === 1 ? LineStyle.Dashed : LineStyle.Solid,
              priceLineVisible: false,
              lastValueVisible: false,
              crosshairMarkerVisible: false,
            }),
          ),
        };
        this.lines.set(id, study);
      }
      study.series.forEach((series, index) => series.setData(lineData(candles, values[index])));
    }
  }

  /** RSI and CVD sit in panes of their own under the candles, in this order. */
  private syncSubPanes() {
    const { studies, flow, candles } = this.props;
    const wanted: ("rsi" | "cvd")[] = [];
    if (studies.rsi) wanted.push("rsi");
    if (flow.cvd) wanted.push("cvd");
    const same = wanted.length === this.subs.length && wanted.every((id, i) => this.subs[i].id === id);
    if (!same) {
      // the studies' and the scripts' panes stand after these: they are laid out again once these are
      this.studies.release();
      this.scriptSeries.release();
      for (const sub of this.subs) this.chart.removeSeries(sub.series);
      this.subs = wanted.map((id, i) => {
        const series = this.chart.addSeries(
          LineSeries,
          {
            color: LINE_LOOK[id].color,
            lineWidth: 1,
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerVisible: false,
            ...(id === "rsi"
              ? { autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }), priceFormat: { type: "custom" as const, minMove: 0.1, formatter: (v: number) => v.toFixed(0) } }
              : { priceFormat: { type: "custom" as const, minMove: 0.0001, formatter: (v: number) => signedSize(v) } }),
          },
          i + 1,
        );
        const lines: IPriceLine[] = [];
        if (id === "rsi") {
          for (const level of [30, 70]) lines.push(series.createPriceLine({ price: level, color: theme.color("ink-600"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false, title: "" }));
        } else lines.push(series.createPriceLine({ price: 0, color: theme.color("ink-600"), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" }));
        return { id, series, lines };
      });
      this.cvdKey = "";
      this.layoutPanes();
    }
    const rsiSub = this.subs.find((sub) => sub.id === "rsi");
    if (rsiSub) rsiSub.series.setData(lineData(candles, rsi(candles, 14)));
  }

  private panesKey = "";

  /**
   * The credit stands at the foot of the price pane (above the panes of the studies, when there are some) in a strip the volume bars leave free: their scale stops
   * `CREDIT_STRIP_PX` short of the foot.
   */
  private placeCredit() {
    const under = this.subPaneBoxes().reduce((sum, box) => sum + box.height + 1, 0);
    this.credit.style.bottom = `${TIME_AXIS_PX + 3 + under}px`;
    const pane = this.desk.frame.ready ? this.desk.frame.height : this.props.height - TIME_AXIS_PX - under;
    const bottom = Math.min(0.2, CREDIT_STRIP_PX / Math.max(100, pane));
    if (bottom !== this.creditStrip) {
      this.creditStrip = bottom;
      this.volumeSeries.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom } });
    }
  }

  // where the panes stand once the library has laid them out
  private reportPanes() {
    const key = `${this.subs.map((sub) => sub.id).join(",")}|${this.studies.key()}|${this.scriptSeries.key()}|${this.props.width}|${this.props.height}`;
    if (key === this.panesKey) return;
    this.panesKey = key;
    requestAnimationFrame(() => {
      if (this.disposed) return;
      this.placeCredit();
      this.host.panes(this.subPaneBoxes());
    });
  }

  // The library gives a pane the height it is asked for out of the other panes' current heights, and
  // the heights of panes made a moment ago are not known to it yet: several panes added together
  // shrink to its minimum. With the derivative panes there, every pane under the candles is given
  // its height as a share of the chart's in one go.
  private settlePanes() {
    const panes = this.chart.panes();
    const under = panes.length - 1;
    if (this.studies.count() === 0 || under < 1) return;
    const room = Math.max(120, this.props.height - TIME_AXIS_PX - under);
    const main = Math.max(100, room - SUB_PANE_PX * under);
    panes.forEach((pane, i) => pane.setStretchFactor(i === 0 ? main : SUB_PANE_PX));
  }

  private layoutPanes() {
    const panes: IPaneApi<unknown>[] = this.chart.panes() as IPaneApi<unknown>[];
    this.subs.forEach((_, i) => {
      const pane = panes[i + 1];
      if (pane) pane.setHeight(SUB_PANE_PX);
      this.chart.priceScale("right", i + 1).applyOptions({ minimumWidth: GUTTER, borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.12 } });
    });
  }

  /** The candles' colours: a footprint turns the bodies into a faint backdrop for its cells. */
  private candleLook(footprint: boolean) {
    return footprint
      ? { upColor: theme.rgba("candle-up", 0.16), downColor: theme.rgba("candle-down", 0.16), borderVisible: true, borderUpColor: theme.rgba("candle-up", 0.55), borderDownColor: theme.rgba("candle-down", 0.55) }
      : { upColor: COLORS.up, downColor: COLORS.down, wickUpColor: COLORS.wickUp, wickDownColor: COLORS.wickDown, borderVisible: false };
  }

  // a footprint turns the candles' bodies into a faint backdrop for its cells
  private syncFootprintLook(was: boolean) {
    const on = this.props.flow.footprint;
    if (on === this.footprintOn && was === on) return;
    this.footprintOn = on;
    this.candleSeries.applyOptions(this.candleLook(on));
    if (on) {
      const spacing = this.chart.timeScale().options().barSpacing;
      if (spacing < FOOTPRINT_SLOT_PX + 8) {
        this.widenedFrom = this.fitted ? spacing : 0;
        this.chart.timeScale().applyOptions({ barSpacing: FOOTPRINT_SLOT_PX + 8 });
        this.chart.timeScale().scrollToRealTime();
      }
    } else if (this.widenedFrom !== null) {
      // (v1.3) the bars were widened for the cells and nobody zoomed since: without the cells they are back at the width they had.
      // A layout of the desk that has no footprint, chosen after one that has, keeps this chart: it must not keep twelve candles.
      const spacing = this.chart.timeScale().options().barSpacing;
      if (Math.abs(spacing - (FOOTPRINT_SLOT_PX + 8)) < 0.5) {
        this.chart.timeScale().applyOptions(this.widenedFrom > 0 ? { barSpacing: this.widenedFrom } : this.startTime());
        this.chart.timeScale().scrollToRealTime();
      }
      this.widenedFrom = null;
    }
  }

  // a chart shows the last 120 candles or so at a readable width whenever it gets other candles to show
  private fit() {
    const { candles, market, interval } = this.props;
    const key = `${market}|${interval}`;
    if (candles.length === 0 || this.fitted === key) return;
    this.fitted = key;
    this.chart.timeScale().applyOptions(this.startTime());
    this.chart.timeScale().scrollToRealTime();
  }

  // A level close to the candles on show widens the price range, a far one stays outside (it has an
  // arrow tag at the edge). The library asks for the range when it autoscales; a new function is how
  // it is asked again when the levels changed.
  private refreshLevelsScale() {
    this.candleSeries.applyOptions({
      autoscaleInfoProvider: (base: () => { priceRange: { minValue: number; maxValue: number } | null; margins?: { above: number; below: number } } | null) => {
        const info = base();
        // the selected R:R box is on the chart whole, so that every one of its levels can be taken hold of
        const focus = this.focusPrices();
        if (!info || !info.priceRange || (this.props.levels.length === 0 && focus.length === 0)) return info;
        const { minValue, maxValue } = info.priceRange;
        const near = pricesWithLevels(minValue, maxValue, this.props.levels);
        const wide = focus.reduce((span, px) => ({ lo: Math.min(span.lo, px), hi: Math.max(span.hi, px) }), near);
        if (wide.lo === minValue && wide.hi === maxValue) return info;
        // a level that widened the range keeps clear of the edge of the price area
        const room = { above: info.margins?.above ?? 0, below: info.margins?.below ?? 0 };
        if (wide.hi > maxValue) room.above = Math.max(room.above, LEVEL_ROOM_PX);
        if (wide.lo < minValue) room.below = Math.max(room.below, LEVEL_ROOM_PX);
        return { priceRange: { minValue: wide.lo, maxValue: wide.hi }, margins: room };
      },
    });
  }

  /** The prices of the selected R:R box (as it was when a drag of it began: the scale does not move under the pointer). */
  private focusPrices(): number[] {
    const box = this.dragging ? this.dragging.before : this.selectedOne();
    if (!box || !isRiskKind(box.kind) || !box.b || !box.rr) return [];
    return [box.a.px, box.b.px, ...box.rr.targets.map((target) => target.px)];
  }

  refresh() {
    this.magnetLayer.refresh();
    this.signalLayer.refresh();
    this.overlayLayer.refresh();
    this.desk.refresh();
    this.flowLayer.refresh();
    this.syncRiskLive();
    this.drawLayer.refresh();
  }

  /** The live numbers of the R:R boxes of this chart, worked out here (no round trip to the core) for the panel drawn beside each. */
  private syncRiskLive() {
    const view = this.drawLayer.view;
    const boxes = this.drawings.filter((drawing) => isRiskKind(drawing.kind) && drawing.b && drawing.rr);
    if (boxes.length === 0) {
      if (view.live !== NO_LIVE) view.live = NO_LIVE;
      return;
    }
    const info = this.host.risk?.(this.props.market);
    const context = info?.context ?? null;
    const next: Record<string, RiskLiveView> = {};
    if (context) {
      // what the plan says of the selected box (the page asks the core for it): its size is the size this chart writes, so the panel under the chart and the label here
      // are one figure; a box the plan has not answered for (or any other box) is sized here, as an estimate
      const captions = this.props.draws?.captions ?? NO_CAPTIONS;
      const byHand = rrRiskPref.get() !== "";
      for (const box of boxes) {
        const levels = box.b && box.rr ? { stop: box.b.px, targets: box.rr.targets, risk: box.rr.risk } : null;
        if (!levels) continue;
        // the factory risk on an account too small for it is the 1 % the panel sizes the box by (src/riskBox.ts)
        const risk = effectiveRisk(levels.risk, { equity: context.equity, byHand, entry: box.a.px, stop: levels.stop }).risk;
        const plan = captions[box.id] ?? null;
        const size = plan?.sizing && Number(plan.sizing.size) > 0 ? Number(plan.sizing.size) : null;
        let live: RiskLive = riskLive({ kind: box.kind as RiskKind, entry: box.a.px, stop: levels.stop, targets: levels.targets, risk, equity: context.equity, rates: context.rates, szDecimals: context.szDecimals, position: context.position, margin: context.margin, planned: size !== null ? plan?.sizing ?? null : null });
        // the plan's verdict on the order (the exchange's minimum, the margin) is the one the EXECUTE of the panel under the chart gives
        if (size !== null && plan?.blocked) live = { ...live, problem: plan.blocked };
        next[box.id] = { live, rates: context.rates, equity: context.equity, blocked: info?.blocked ?? null, sizing: size !== null && plan?.sizing ? plan.sizing : null };
      }
    }
    view.live = next;
    view.marketName = this.props.name;
    view.blocked = info?.blocked ?? null;
  }

  private schedule() {
    if (this.frame === 0 && !this.disposed) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.refresh();
      });
    }
  }

  // levels: the pointer, the grip, the drag

  private setCursor(value: string) {
    if (this.cursor === value) return;
    this.cursor = value;
    if (value) this.wrap.dataset.chartCursor = value;
    else delete this.wrap.dataset.chartCursor;
  }

  private pointOf(event: MouseEvent) {
    return pointIn(this.wrap, event.clientX, event.clientY);
  }

  private onMove = (event: MouseEvent) => {
    const point = this.pointOf(event);
    this.pointer = point;
    pointerOn(this.navHandle);
    this.shift = event.shiftKey;
    this.alt = event.altKey;
    this.setCtrl(event.ctrlKey || event.metaKey);
    if (this.stretch) this.stretchTo(point);
    if (this.pressed && (event.buttons & 1) === 1 && Math.hypot(point.x - this.pressed.x, point.y - this.pressed.y) > DRAG_SLOP) this.pressedFar = true;
    const f = this.desk.frame;
    const onPane = f.ready && point.x >= 0 && point.x <= f.width && point.y >= 0 && point.y <= f.height;
    this.desk.view.pointer = this.held ? null : point;
    this.magnetLayer.view.pointer = this.held ? null : point;
    this.signalLayer.view.pointer = this.held ? null : point;
    this.overlayLayer.view.pointer = this.held ? null : point;
    if (!this.held) {
      const armed = this.props.tool || this.props.pick || this.props.analysisTool;
      // a handle of a drawing that is being dragged keeps the pointer: no line is hot under it
      const dragged = this.dragging?.handle ?? null;
      // a control of the page over the chart (the position's quick buttons) is the page's: no line is hot under it
      const overUi = overChartUi(event.target);
      const hot = armed || dragged || overUi ? null : this.desk.grabAt(point.x, point.y);
      const cross = armed ? null : this.desk.crossAt(point.x, point.y);
      this.desk.view.hot = hot;
      this.desk.view.hotMark = cross?.id ?? null;
      const handle = armed || this.dragging ? null : this.drawLayer.handleAt(this.selectedOne(), point.x, point.y);
      this.drawLayer.view.hotHandle = handle;
      const grip = handle ?? dragged;
      // the price axis is dragged up and down, the time axis sideways: the pointer says so
      const part = armed ? "outside" : this.partAt(point);
      // a line that moves up and down is row-resize wherever it comes from (an order, a stop, a grid, the stop and target of an R:R box); the axes scale, so they are ns-resize and ew-resize
      // a whale bubble with a wallet behind it opens its dossier: the pointer says so
      const bubble = armed || part !== "pane" ? null : this.overlayLayer.bubbleAt(point.x, point.y);
      // a button on an R:R box lights while the pointer is on it
      const button = armed || this.dragging ? null : this.drawLayer.buttonAt(point.x, point.y);
      const lit = button ? `${button.id}:${button.action}` : null;
      if (lit !== this.drawLayer.view.hotButton) this.drawLayer.view.hotButton = lit;
      this.setCursor(overUi ? "" : this.props.pick || this.props.analysisTool ? "crosshair" : hot ? "row-resize" : grip ? (grip === "stop" || grip.startsWith("target:") ? "row-resize" : "pointer") : cross || bubble?.address || button ? "pointer" : part === "price-axis" ? "ns-resize" : part === "time-axis" ? "ew-resize" : "");
      if (onPane) this.hoverIndex = this.indexAt(point.x);
      else this.hoverIndex = null;
      this.host.hover(this.hoverIndex);
      if (this.draft) this.drawLayer.view.draft = this.draftView();
    }
    this.updateGhost();
    this.syncCluster();
    this.shareTime(onPane && !this.held ? point.x : null);
    this.schedule();
  };

  // Crosshair Sync (src/chartSync.ts): this chart tells the others the time under its pointer, and draws the line of theirs

  private unregisterSync: (() => void) | null = null;
  /** the time this chart last told the others, null: it told them the pointer is away */
  private sharedTime: number | null = null;
  private syncView: SyncView = {
    setSyncTime: (time) => {
      // the pointer of this chart is on it: it has a crosshair of its own
      if (this.desk.view.syncTime === time) return;
      this.desk.view.syncTime = time;
      this.schedule();
    },
  };

  /** Tells the other charts the time at pixel `x` of this one (null: the pointer left it). Nothing is computed with one chart or with the switch off. */
  private shareTime(x: number | null) {
    if (!syncWanted()) {
      // the switch went off while a line was shared: the others let go of it
      if (this.sharedTime !== null) {
        this.sharedTime = null;
        publishSync(this.syncView, null);
      }
      return;
    }
    const logical = x === null ? null : this.chart.timeScale().coordinateToLogical(x);
    const time = syncTimeOf(this.props.candles, INTERVAL_MS[this.props.interval], logical);
    const spacing = this.surface.time()?.barSpacing ?? 0;
    if (!syncMoved(this.sharedTime, time, INTERVAL_MS[this.props.interval], spacing > 0 ? 1 / spacing : 1)) return;
    this.sharedTime = time;
    publishSync(this.syncView, time);
  }

  /**
   * The quick buttons of the position (BE, 25%, 50%, Flip) stand at the right end of its entry line while the pointer is near
   * the line: the page draws them (they are buttons with words and tooltips), this says where. Nothing while a line is held,
   * a tool is armed or the pointer is away.
   */
  private syncCluster() {
    const show = this.host.entryCluster;
    if (!show) return;
    const f = this.desk.frame;
    const p = this.pointer;
    const entry = f.ready ? f.lines.find((line) => ENTRY_LINE.test(line.text)) : undefined;
    const armed = this.props.tool || this.props.pick || this.props.analysisTool;
    const near = entry && p && !armed && !this.held && !this.dragging && p.x >= 0 && p.x <= f.width && p.y > entry.y - CLUSTER_REACH_UP && p.y < entry.y + CLUSTER_REACH_DOWN;
    const at = near ? Math.round(entry.y) : null;
    if (at === this.clusterAt) return;
    this.clusterAt = at;
    show(at);
  }

  /** where the position's quick buttons stand now (the entry line's row), null: hidden */
  private clusterAt: number | null = null;

  /** Which part of the chart a point of the box is on (the pane, the price axis, the time axis ...). */
  private partAt(point: { x: number; y: number }): NavRegion {
    const g = this.surface.geometry();
    return g ? regionAt(point.x, point.y, g) : "outside";
  }

  private onLeave = (event?: MouseEvent) => {
    // between the chart and a control of the page on it (the position's quick buttons) the pointer has not left the chart
    if (event && (overChartUi(event.target) || overChartUi(event.relatedTarget))) return;
    this.pointer = null;
    this.syncCluster();
    this.shareTime(null);
    pointerOn(null);
    this.desk.view.pointer = null;
    this.magnetLayer.view.pointer = null;
    this.signalLayer.view.pointer = null;
    this.overlayLayer.view.pointer = null;
    this.stretch = null;
    this.pressedButton = null;
    this.drawLayer.view.stretch = null;
    this.drawLayer.view.hotButton = null;
    this.desk.view.hot = null;
    this.desk.view.hotMark = null;
    if (!this.held) {
      this.setCursor("");
      this.hoverIndex = null;
      this.host.hover(null);
    }
    this.updateGhost();
    this.schedule();
  };

  // Shift held over the pane: the order a click would place is drawn at the pointer

  private shift = false;
  private alt = false;
  /** Ctrl (or Cmd) is held: it turns the magnet over for the click */
  private ctrl = false;
  /** a press and drag with the R:R tool: the entry it began at and where the pointer is now (the box is stretched between) */
  private stretch: { entry: DrawPoint; moved: boolean } | null = null;
  /** a button of an R:R box the press began on */
  private pressedButton: RiskButton | null = null;

  /** Whether the magnet snaps now: the saved choice, turned over while Ctrl is held. */
  private magnetOn(): boolean {
    return magnetActive(chartPrefs().magnet, this.ctrl);
  }

  /** Ctrl went down or up: the crosshair's tag and a new drawing's points follow the magnet as it is now. */
  private setCtrl(held: boolean) {
    if (held === this.ctrl) return;
    this.ctrl = held;
    this.desk.view.magnet = this.magnetOn();
    this.wrap.dataset.chartMagnetNow = this.magnetOn() ? "on" : "off";
    if (this.draft) this.drawLayer.view.draft = this.draftView();
    this.schedule();
  }

  private onKey = (event: KeyboardEvent) => {
    if (event.key === "Control" || event.key === "Meta") {
      this.setCtrl(event.ctrlKey || event.metaKey);
      return;
    }
    if (event.key !== "Shift" && event.key !== "Alt") return;
    // Shift held to type a capital letter in a field is not a hand on the chart
    this.shift = event.shiftKey && !typingIn(event.target);
    this.alt = event.altKey;
    this.updateGhost();
  };

  private onBlur = () => {
    this.shift = false;
    this.alt = false;
    this.setCtrl(false);
    this.updateGhost();
  };

  private updateGhost() {
    const view = this.desk.view;
    const p = this.pointer;
    const f = this.desk.frame;
    let next: DeskGhost = null;
    const armed = this.props.tool || this.props.pick || this.props.analysisTool;
    if (this.shift && p && f.ready && !armed && !this.held && !this.dragging && !this.pan.dragging() && !this.pressedFar && !busyElsewhere(this.wrap) && p.x >= 0 && p.x <= f.width && p.y >= 0 && p.y <= f.priceH) {
      const px = this.shiftPx(p);
      const info = px > 0 ? this.host.ghost?.(px, this.alt) : null;
      if (info) next = { px, ...info };
    }
    this.ghostAt = next && p ? { x: p.x, y: p.y } : null;
    const before = view.ghost;
    if (before === next || (before && next && before.px === next.px && before.text === next.text && before.ok === next.ok)) return;
    view.ghost = next;
    this.setCursor(next ? "crosshair" : this.cursor === "crosshair" && !this.props.pick && !this.props.analysisTool ? "" : this.cursor);
    this.schedule();
  }

  /**
   * The price a Shift+Click at a point of the pane means: the one the crosshair's tag shows there (the open, high, low or
   * close of the candle under the pointer with the magnet on), on the market's tick grid. 0 off the price area.
   */
  private shiftPx(point: { x: number; y: number }): number {
    const raw = point.y <= this.desk.frame.priceH ? this.desk.priceAtY(point.y) : null;
    if (raw == null) return 0;
    return snapPx(this.magnetOn() ? this.desk.magnetAtX(point.x, raw) : raw, this.props.szDecimals, this.props.pxMaxDecimals);
  }

  /** the press in progress has left the place it began at: it is a drag, and no order follows it */
  private pressedFar = false;

  /** The box a press at the entry and the pointer's price as the stop would make, as the preview the draw layer shows while the button is down. */
  private stretchBox(entry: DrawPoint, point: { x: number; y: number }) {
    const raw = this.desk.priceAtY(this.desk.clampY(point.y));
    if (raw == null) return null;
    const px = this.magnetOn() ? this.desk.magnetAtX(point.x, raw) : raw;
    const logical = this.chart.timeScale().coordinateToLogical(point.x);
    const endT = logical == null ? entry.t : (logicalToTime(this.props.candles, INTERVAL_MS[this.props.interval], Math.round(logical)) ?? entry.t);
    const { szDecimals, pxMaxDecimals, interval } = this.props;
    return stretchedBox(entry, px, endT, INTERVAL_MS[interval], (price) => snapPx(price, szDecimals, pxMaxDecimals), this.props.draws?.risk ?? DEFAULT_RISK);
  }

  private stretchTo(point: { x: number; y: number }) {
    const stretch = this.stretch;
    if (!stretch) return;
    const start = this.desk.yOfPx(stretch.entry.px);
    if (!stretch.moved && (start == null || Math.abs(point.y - start) <= DRAG_SLOP)) return;
    stretch.moved = true;
    const box = this.stretchBox(stretch.entry, point);
    this.drawLayer.view.stretch = box ? { id: "stretch", kind: box.kind, a: box.a, b: box.b, rr: box.rr } : null;
    this.schedule();
  }

  private commitStretch(entry: DrawPoint, point: { x: number; y: number }) {
    const box = this.stretchBox(entry, point);
    this.drawLayer.view.stretch = null;
    if (!box) {
      this.schedule();
      return;
    }
    this.commit(newDrawing(box.kind, box.a, box.b, undefined, { rr: box.rr, ...this.styleOf(box.kind) }));
  }

  /** A button of an R:R box: the cross takes the box away, the arrows turn it over, EXECUTE is the page's to send. */
  private boxButton(id: string, action: "execute" | "close" | "flip", enabled = true) {
    // a button that is off (an order under the minimum, more margin than is free, no plan yet) does nothing: not even a request for the plan
    if (action === "execute" && !enabled) return;
    if (action === "close") {
      this.removeDrawingById(id);
      return;
    }
    if (action === "flip") {
      const drawing = this.drawingById(id);
      const { szDecimals, pxMaxDecimals } = this.props;
      const next = drawing ? flipBox(drawing, (px) => snapPx(px, szDecimals, pxMaxDecimals)) : null;
      if (next) this.updateDrawing(id, () => next);
      else toast("The box cannot stand on the other side of its entry: a target would fall at or below zero", "warn");
      return;
    }
    this.host.boxAction?.(id, "execute");
  }

  /**
   * A dialog or a menu was open when the press began. The menu closes itself on a press outside it, before the click is over:
   * that press only dismisses it, and no order follows it. Read by a capturing listener on the window, which runs ahead of the menu's own.
   */
  private pressedBusy = false;
  private onPressSeen = () => {
    this.pressedBusy = busyElsewhere(this.wrap);
  };

  // a click is a press and a release at about the same place. The library's own click is not used:
  // it takes a second click within half a second for the start of a double click and says nothing.
  private pressed: { x: number; y: number } | null = null;

  private onUp = (event: MouseEvent) => {
    const down = this.pressed;
    this.pressed = null;
    this.pressedFar = false;
    if (event.button !== 0 || !down || this.held || this.dragging) return;
    const point = this.pointOf(event);
    const pressedButton = this.pressedButton;
    this.pressedButton = null;
    if (pressedButton) {
      // The box moves with the chart: a new candle or a new scale carried the button from under a finger that stood still, and the press was lost
      // without a word. A finger that has not moved presses what it went down on, wherever the button is now; one drawn away takes the press back.
      const { id, action, enabled } = pressedButton;
      const under = this.drawLayer.buttonAt(point.x, point.y);
      const still = Math.hypot(point.x - down.x, point.y - down.y) <= DRAG_SLOP;
      const button = under?.id === id && under.action === action ? under : still ? this.drawLayer.buttonOf(id, action) : null;
      if (button) this.boxButton(id, action, button.enabled);
      // it could be sent when it was pressed and cannot now: said, or the person thinks the order went
      if (still && action === "execute" && enabled && !button?.enabled) toast(`R:R box not placed: ${button ? button.hint.replace(/^cannot send: /, "") : "it is no longer on the chart"}`, "warn");
      return;
    }
    const stretched = this.stretch;
    this.stretch = null;
    this.drawLayer.view.stretch = null;
    if (stretched?.moved) {
      this.commitStretch(stretched.entry, point);
      return;
    }
    if (Math.hypot(point.x - down.x, point.y - down.y) > DRAG_SLOP) return;
    const f = this.desk.frame;
    if (!f.ready || point.x < 0 || point.x > f.width || point.y < 0 || point.y > f.height) return;
    // Shift+Click places an order at the price clicked (Shift+Alt: a stop entry); nothing else is clicked then
    if (event.shiftKey && !(this.props.tool || this.props.pick || this.props.analysisTool)) {
      // a dialog or a menu over the page has the click (it was open when the press began, or is now): no order is placed under it
      const px = this.pressedBusy || busyElsewhere(this.wrap) ? 0 : this.shiftPx(point);
      if (px > 0) {
        // the click places what the line at the pointer says, or nothing: if the price or the scale has moved under the resting pointer since the line was
        // drawn, the order would be another one (the other side, another price). The line is drawn anew, and the next click is a click on it
        const shown = this.desk.view.ghost;
        const at = this.ghostAt;
        if (shown && at && Math.hypot(point.x - at.x, point.y - at.y) <= DRAG_SLOP) {
          const now = this.host.ghost?.(px, event.altKey) ?? null;
          if (shiftLineMoved(shown, px, now)) {
            this.pointer = { x: point.x, y: point.y };
            this.updateGhost();
            toast(`Shift+Click not sent: the price moved under the pointer. The line said "${shown.ok ? "" : "refused: "}${shown.text}"${now ? `, now it says "${now.ok ? "" : "refused: "}${now.text}"` : ""}`, "warn");
            return;
          }
        }
        this.host.order?.(px, event.altKey);
      }
      return;
    }
    this.onClick(point, this.chart.timeScale().coordinateToLogical(point.x));
  };

  private onDown = (event: MouseEvent) => {
    if (event.button !== 0 || this.held || overChartUi(event.target)) return;
    const { x, y } = this.pointOf(event);
    this.pressed = { x, y };
    this.pressedFar = false;
    // an armed tool takes the click; a drag still moves the chart under it
    if (this.props.tool || this.props.pick || this.props.analysisTool) {
      // the R:R tool is stretched instead: the press is the entry, the release the stop
      if (this.props.tool && isRiskKind(this.props.tool) && !this.props.pick && !this.props.analysisTool) {
        const at = this.pointToDraw({ x, y }, null);
        if (at) {
          event.preventDefault();
          event.stopPropagation();
          this.stretch = { entry: at, moved: false };
          return;
        }
      }
      this.pan.press(event);
      return;
    }
    // a button on an R:R box is pressed here and acts when the button comes up on it
    const button = this.drawLayer.buttonAt(x, y);
    if (button) {
      event.preventDefault();
      event.stopPropagation();
      this.pressedButton = button;
      return;
    }
    const handle = this.drawLayer.handleAt(this.selectedOne(), x, y);
    if (handle) {
      // no text selection, no pan and no native drag while a handle is held
      event.preventDefault();
      event.stopPropagation();
      this.dragHandle(handle, { x, y });
      return;
    }
    // Shift is for placing an order: a line is not taken hold of then
    const level = event.shiftKey ? null : this.desk.grabAt(x, y);
    if (!level) {
      // nothing of the desk's is under the pointer: the drag moves the chart
      this.pan.press(event);
      return;
    }
    // no text selection, no pan and no native drag while the line is held
    event.preventDefault();
    event.stopPropagation();
    this.grab(level, x, y);
  };

  private onContext = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (this.held) return;
    // a pick is given up with a right-click, as a drawing tool is
    if (this.props.pick) {
      this.host.pick?.(null);
      return;
    }
    if (this.props.tool || this.draft) {
      this.draft = null;
      this.host.toolDone();
      this.drawLayer.view.draft = null;
      this.schedule();
      return;
    }
    if (this.dragging) return;
    const { x, y } = this.pointOf(event);
    const f = this.desk.frame;
    if (!f.ready || x < 0 || x > f.width || y < 0 || y > f.priceH) return;
    const raw = this.desk.priceAtY(y);
    if (raw == null) return;
    const px = snapPx(raw, this.props.szDecimals, this.props.pxMaxDecimals);
    if (!(px > 0)) return;
    const cross = this.desk.crossAt(x, y);
    const drawing = pickDrawing(this.drawings, this.drawLayer.project, x, y);
    this.host.menu({ clientX: event.clientX, clientY: event.clientY, px, drawing, alertId: cross?.alertId ?? this.alertAt(y) });
  };

  // the alert line under a right-click: the one whose line is within a few pixels of it
  private alertAt(y: number): number | null {
    let best: number | null = null;
    let reach = 5;
    for (const box of this.desk.frame.markBoxes) {
      if (box.alertId == null) continue;
      const off = Math.abs(box.y - y);
      if (off <= reach) {
        best = box.alertId;
        reach = off;
      }
    }
    return best;
  }

  private indexAt(x: number): number | null {
    const logical = this.chart.timeScale().coordinateToLogical(x);
    if (logical == null) return null;
    const index = Math.round(logical);
    return index >= 0 && index < this.props.candles.length ? index : null;
  }

  private ownMoves() {
    return this.pending.filter((entry) => entry.market === this.props.market);
  }

  // The mark that makes the execution hotkeys stand back: while a line is held or a drawing tool is
  // armed, Esc is the chart's (it lets go), and must not go on to cancel orders.
  private syncOverlay() {
    if (this.held || this.dragging || this.props.tool || this.props.pick || this.props.analysisTool) this.wrap.setAttribute("data-overlay", "");
    else this.wrap.removeAttribute("data-overlay");
    if (this.props.pick) this.wrap.dataset.chartPick = this.props.pick;
    else delete this.wrap.dataset.chartPick;
    if (!this.props.pick && !this.props.analysisTool && this.cursor === "crosshair") this.setCursor("");
  }

  /** Lets go of the held line; nothing is sent. */
  private release() {
    this.listening?.abort();
    this.listening = null;
    this.held = null;
    this.thawScale();
    this.desk.view.held = null;
    this.syncOverlay();
    this.setCursor("");
    this.syncMoving();
    this.schedule();
  }

  /**
   * While a line is held the price scale stands still: a scale on Auto is kept at the range on show (the candles that come in, and a line
   * dragged past the top or the bottom, do not rescale the chart under the pointer) and given back to Auto when the line is let go.
   */
  private freezeScale() {
    if (this.frozenAuto || !this.candleSeries.priceScale().options().autoScale) return;
    this.pan.command("auto", false);
    this.frozenAuto = true;
  }

  private thawScale() {
    if (!this.frozenAuto) return;
    this.frozenAuto = false;
    // a market that changed meanwhile has taken the scale back to Auto already
    if (!this.candleSeries.priceScale().options().autoScale) this.pan.command("auto", true);
  }

  private cancelHold() {
    if (this.held) this.release();
  }

  private syncMoving() {
    this.desk.view.moving = this.ownMoves().map((entry) => ({ level: entry.level, px: entry.px }));
  }

  private forget(entry: PendingMove) {
    window.clearTimeout(entry.timer);
    const index = this.pending.indexOf(entry);
    if (index >= 0) this.pending.splice(index, 1);
    this.syncMoving();
    this.schedule();
  }

  // an accepted move is the order list's again once the list shows it (the list of its own market)
  private settle() {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const entry = this.pending[i];
      if (entry.timer && entry.market === this.props.market && moveShown(this.props.levels, entry)) this.forget(entry);
    }
    this.syncMoving();
    // a held line follows its order: the fresh copy of it (its plate laid out again: the size may
    // have changed), or nothing to hold once the order is gone
    const held = this.held;
    if (!held) return;
    const fresh = this.props.levels.find((level) => sameLine(level, held.level));
    if (fresh) {
      held.level = fresh;
      held.px = NaN;
    } else {
      // its order is gone (filled, canceled, or its market was left): the line lets go, and says so when it was being carried
      const name = held.level.move ? MOVE_NAME[held.level.move.kind] : "order";
      const carried = held.live && this.heldMarket === this.props.market;
      this.release();
      if (carried) toast(goneMoveText(this.props.name ? `${this.props.name}: ` : "", name), "warn");
    }
  }

  // the button came up: the level is checked here first, then the core is asked
  private drop(x: number, y: number) {
    const held = this.held;
    if (held) {
      // where the button came up is where the line is dropped
      held.x = x;
      held.y = y;
      held.off = false;
    }
    this.release();
    const { candles, szDecimals, pxMaxDecimals, name, market } = this.props;
    const move = held?.level.move;
    const onMove = this.host.move;
    if (!held || !held.live || !move || !onMove || candles.length === 0) return;
    // the price the plate showed: the pointer's, or the candle's open, high, low or close the magnet took it to
    const px = this.desk.heldPx(held);
    if (!(px > 0) || samePx(px, held.level.px)) return;
    const who = name ? `${name}: ` : "";
    // the order behind the line may have been filled or canceled while the button was down: nothing is sent for an order that is gone
    if (this.host.live && !this.host.live(move)) {
      toast(goneMoveText(who, MOVE_NAME[move.kind]), "warn");
      return;
    }
    const last = candles[candles.length - 1].c;
    // a grid dragged by a level between its ends moves as a whole: its nearest level is what is checked against the price
    let problem: string | null;
    if (move.kind === "ladder_level" && move.grid) {
      const next = movedGrid(move.grid, move.kind, held.level.px, px);
      problem = gridProblem(move.long, move.long ? Math.max(...next.levels) : Math.min(...next.levels), last);
    } else problem = moveProblem(move.kind, move.long, px, last, move.other);
    if (problem) {
      toast(`${who}${problem} (${pxAlone(fmtTickPx(last, szDecimals, pxMaxDecimals))}) - nothing sent`, "warn");
      return;
    }
    const entry: PendingMove = { market, level: held.level, px, timer: 0 };
    this.pending.push(entry);
    this.syncMoving();
    this.schedule();
    onMove(move, px, held.level.px).then(
      (answered) => {
        // the chart went away meanwhile
        if (!this.pending.includes(entry)) return;
        if (answered > 0) entry.px = answered;
        entry.timer = window.setTimeout(() => this.forget(entry), move.kind.startsWith("ladder_") ? LADDER_SETTLE_MS : SETTLE_MS);
        this.settle();
        this.syncMoving();
        this.schedule();
      },
      (error: unknown) => {
        // a move the trader answered No to is no failure: the line goes back, nothing is said
        if (!isMoveCanceled(error)) toastError(`${who}${MOVE_NAME[move.kind]} not moved`, error);
        this.forget(entry);
      },
    );
  }

  // takes hold of a line. From here the window is listened to, so the button's release is heard wherever it
  // comes; the pointer leaving the chart (or the window) gives the gesture up: nothing is sent, the line goes back
  // to its order. The price scale stands still while the line is held.
  private grab(level: ChartLevel, x: number, y: number) {
    const at = this.desk.yOfPx(level.px);
    if (at == null) return;
    const held: Held = { level, x, y, grip: y - at, live: false, off: false, px: NaN, ref: NaN, plate: [], plateW: 0 };
    this.held = held;
    this.heldMarket = this.props.market;
    this.freezeScale();
    this.desk.view.held = held;
    this.desk.view.hot = null;
    this.desk.view.pointer = null;
    this.setCursor("row-resize");
    const stop = new AbortController();
    this.listening = stop;
    const signal = stop.signal;
    const where = (event: MouseEvent) => {
      const point = this.pointOf(event);
      return { x: point.x, y: point.y, on: onChart(point.x, point.y, this.wrap.clientWidth, this.wrap.clientHeight) };
    };
    window.addEventListener(
      "mousemove",
      (event) => {
        const current = this.held;
        if (!current) return;
        // the button came up where no mouseup reached this window
        if ((event.buttons & 1) === 0) {
          this.release();
          return;
        }
        const point = where(event);
        // the pointer left the chart: the gesture is given up on the spot, nothing is sent and the line goes back to its order
        if (!point.on) {
          this.release();
          return;
        }
        // a press on a line is the line's until the button comes up: it moves up and down with the pointer, and a sideways
        // move leaves both the line and the chart where they are
        current.x = point.x;
        current.y = point.y;
        current.off = false;
        if (Math.abs(current.y - y) >= DRAG_SLOP) current.live = true;
        // drawn with the chart's next frame, not the one after it: the plate's numbers are the pointer's
        this.refresh();
      },
      { signal },
    );
    window.addEventListener(
      "mouseup",
      (event) => {
        if (event.button !== 0) return;
        const point = where(event);
        if (point.on) this.drop(point.x, point.y);
        else this.release();
      },
      { signal },
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        this.release();
      },
      { signal, capture: true },
    );
    window.addEventListener("blur", () => this.release(), { signal });
    // the pointer left the window altogether (no move over the chart says so): the same as leaving the chart
    document.documentElement.addEventListener("mouseleave", () => this.release(), { signal });
    // the page stays put under a held line
    window.addEventListener("wheel", (event) => event.preventDefault(), { signal, passive: false });
    // Esc belongs to the drag: with this mark the execution hotkeys stand back, as for a dialog
    this.syncOverlay();
    this.schedule();
  }

  // drawings

  private pointToDraw(point: { x: number; y: number }, logical: number | null): DrawPoint | null {
    const raw = this.desk.priceAtY(point.y);
    const at = logical ?? this.chart.timeScale().coordinateToLogical(point.x);
    if (raw == null || at == null) return null;
    const t = logicalToTime(this.props.candles, INTERVAL_MS[this.props.interval], Math.round(at));
    if (t == null) return null;
    // the magnet puts a point on the open, high, low or close of the candle it is at
    const px = this.magnetOn() ? this.desk.magnetAtX(point.x, raw) : raw;
    return { t, px: snapPx(px, this.props.szDecimals, this.props.pxMaxDecimals) };
  }

  private draftTo(): DrawPoint | null {
    if (!this.draft || !this.pointer) return null;
    return this.pointToDraw(this.pointer, null);
  }

  private draftView(): DraftDrawing | null {
    return this.draft ? { kind: this.draft.kind, points: this.draft.points, to: this.draftTo() } : null;
  }

  private handleDump(): string {
    const drawing = this.selectedOne();
    if (!drawing) return "";
    const found: { id: string; x: number; y: number }[] = [];
    for (const handle of drawingHandles(drawing)) {
      const at = this.drawLayer.project(handle.at);
      if (at) found.push({ id: handle.id, x: Math.round(at.x), y: Math.round(at.y) });
    }
    return found.length > 0 ? JSON.stringify(found) : "";
  }

  private selectedOne(): Drawing | null {
    return this.selected ? (this.drawings.find((drawing) => drawing.id === this.selected) ?? null) : null;
  }

  /** The lines the page puts on the chart (its alerts, its quotes) and the horizontal lines the user drew, with their looks. */
  private drawMarks(): ChartMark[] {
    return [...this.props.marks, ...lineMarks(this.drawings, this.selected, this.props.draws?.styles)];
  }

  /** Takes hold of a handle of the selected drawing: it follows the pointer until the button comes up; Esc puts it back. */
  private dragHandle(handle: string, from: { x: number; y: number }) {
    const drawing = this.selectedOne();
    if (!drawing) return;
    this.dragging?.stop.abort();
    const stop = new AbortController();
    const drag = { id: drawing.id, handle, moved: false, before: drawing, stop };
    this.dragging = drag;
    this.refreshLevelsScale();
    const signal = stop.signal;
    const finish = (keep: boolean) => {
      if (this.dragging !== drag) return;
      stop.abort();
      this.dragging = null;
      this.syncOverlay();
      this.setCursor("");
      if (!keep) this.replaceDrawing(drag.before);
      if (keep && drag.moved) this.replaceDrawing(settleDrawing(this.drawings.find((item) => item.id === drag.id) ?? drag.before));
      if (drag.moved || !keep) this.afterDrawingsChanged();
      else this.schedule();
    };
    window.addEventListener(
      "mousemove",
      (event) => {
        // the button came up where no mouseup reached this window
        if ((event.buttons & 1) === 0) {
          finish(true);
          return;
        }
        const point = this.pointOf(event);
        if (!drag.moved && Math.hypot(point.x - from.x, point.y - from.y) < DRAG_SLOP) return;
        drag.moved = true;
        const at = this.pointToDraw({ x: point.x, y: this.desk.clampY(point.y) }, null);
        if (!at) return;
        const { szDecimals, pxMaxDecimals } = this.props;
        this.replaceDrawing(moveHandle(drag.before, handle, at, tickAt(drag.before.a.px, szDecimals, pxMaxDecimals)));
        this.schedule();
      },
      { signal },
    );
    window.addEventListener("mouseup", (event) => event.button === 0 && finish(true), { signal });
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      },
      { signal, capture: true },
    );
    window.addEventListener("blur", () => finish(false), { signal });
    window.addEventListener("wheel", (event) => event.preventDefault(), { signal, passive: false });
    this.syncOverlay();
  }

  /** A drawing swapped for its changed self, drawn at once and not yet kept. */
  private replaceDrawing(next: Drawing) {
    this.drawings = this.drawings.map((drawing) => (drawing.id === next.id ? next : drawing));
    this.drawLayer.view.drawings = this.drawings;
    this.schedule();
  }

  private onClick(point: { x: number; y: number } | null, logical: number | null) {
    if (!point || this.held) return;
    if (this.props.pick) {
      const raw = this.desk.priceAtY(point.y);
      const px = raw == null ? null : snapPx(raw, this.props.szDecimals, this.props.pxMaxDecimals);
      this.host.pick?.({ index: this.indexAt(point.x), px: px != null && px > 0 ? px : null });
      return;
    }
    const tool = this.props.tool;
    if (tool) {
      const at = this.pointToDraw(point, logical);
      if (!at) return;
      const need = toolPoints(tool);
      if (need === 1) {
        this.commit(this.placed(tool, at));
        return;
      }
      const points = this.draft ? [...this.draft.points, at] : [at];
      if (points.length < need) {
        this.draft = { kind: tool, points };
        this.drawLayer.view.draft = { kind: tool, points, to: at };
        this.schedule();
        return;
      }
      const previous = points[points.length - 2];
      this.draft = null;
      // a click where the last one was gives nothing to draw
      if (previous.t === at.t && previous.px === at.px) {
        this.drawLayer.view.draft = null;
        this.schedule();
        return;
      }
      this.commit(newDrawing(tool, points[0], points[1], undefined, { ...(need === 3 ? { c: at } : {}), ...this.styleOf(tool) }));
      return;
    }
    const cross = this.desk.crossAt(point.x, point.y);
    if (cross?.alertId != null) {
      this.host.removeAlert(cross.alertId);
      return;
    }
    // a whale bubble with a known wallet: its dossier
    const bubble = this.overlayLayer.bubbleAt(point.x, point.y);
    if (bubble?.address) {
      this.host.whale?.(bubble.address);
      return;
    }
    const picked = pickDrawing(this.drawings, this.drawLayer.project, point.x, point.y);
    this.select(picked ? picked.id : null);
  }

  /** The look the user chose as the default of a tool, to be kept with the drawing made with it. */
  private styleOf(kind: DrawingKind): { style?: ReturnType<typeof cleanStyle> } {
    const chosen = this.props.draws?.styles.defaults[kind];
    const style = chosen ? cleanStyle(chosen) : undefined;
    return style ? { style } : {};
  }

  /** A drawing of a one-click tool, made at a point: a line, a note, an R:R box. */
  private placed(kind: DrawingKind, at: DrawPoint): Drawing {
    const { szDecimals, pxMaxDecimals, interval } = this.props;
    // Shift while placing a horizontal line makes it a ray: it starts at the candle clicked and runs on to the right
    if (kind === "hline") return newDrawing("hline", at, null, undefined, { ...this.styleOf(kind), ...(this.shift ? { ray: true } : {}) });
    if (kind === "note") return newDrawing("note", at, null, undefined, { text: "", ...this.styleOf(kind) });
    if (isRiskKind(kind)) {
      const box = newBox(kind, at, INTERVAL_MS[interval], (px) => snapPx(px, szDecimals, pxMaxDecimals), this.props.draws?.risk ?? DEFAULT_RISK, defaultDistance(this.props.candles, at.px));
      return newDrawing(kind, box.a, box.b, undefined, { rr: box.rr, ...this.styleOf(kind) });
    }
    return newDrawing(kind, at, null, undefined, this.styleOf(kind));
  }

  private commit(drawing: Drawing) {
    this.drawings = addDrawing(this.drawings, drawing);
    this.afterDrawingsChanged();
    this.selected = drawing.id;
    this.host.toolDone();
    this.afterDrawingsChanged();
  }

  select(id: string | null) {
    if (this.selected === id) return;
    this.selected = id;
    this.afterDrawingsChanged();
  }

  /** The id of the selected drawing, if any. */
  selectedDrawing(): string | null {
    return this.selected;
  }

  removeDrawingById(id: string) {
    this.drawings = removeDrawing(this.drawings, id);
    if (this.selected === id) this.selected = null;
    this.afterDrawingsChanged();
  }

  drawingCount(): number {
    return this.drawings.length;
  }

  clearDrawings() {
    this.drawings = [];
    this.selected = null;
    this.afterDrawingsChanged();
  }

  // how many drawings the chart holds and which one is selected, readable from outside
  private publishDrawings() {
    this.wrap.dataset.chartDrawings = String(this.drawings.length);
    if (this.selected) this.wrap.dataset.chartSelected = this.selected;
    else delete this.wrap.dataset.chartSelected;
  }

  private afterDrawingsChanged() {
    this.publishDrawings();
    saveDrawings(this.props.market, this.drawings);
    this.desk.view.marks = this.drawMarks();
    this.drawLayer.view.drawings = this.drawings;
    this.drawLayer.view.selectedId = this.selected;
    this.drawLayer.view.draft = this.draftView();
    this.host.drawings?.(this.drawings, this.selected);
    this.refreshLevelsScale();
    this.refresh();
  }

  /** The drawing with this id, if the chart has it. */
  drawingById(id: string): Drawing | null {
    return this.drawings.find((drawing) => drawing.id === id) ?? null;
  }

  /** Changes a drawing of the chart: kept with the others, drawn at once, told to the page. */
  updateDrawing(id: string, change: (drawing: Drawing) => Drawing) {
    const drawing = this.drawingById(id);
    if (!drawing) return;
    this.replaceDrawing(change(drawing));
    this.afterDrawingsChanged();
  }

  // readout

  /** The values of the panes under the candles at a candle, for their labels. */
  valuesAt(index: number): { id: string; name: string; color: string; value: number | null }[] {
    const out: { id: string; name: string; color: string; value: number | null }[] = [];
    for (const sub of this.subs) {
      const point = sub.series.dataByIndex(index) as LineData | null;
      out.push({ id: sub.id, name: LINE_LOOK[sub.id].name, color: LINE_LOOK[sub.id].color, value: point && "value" in point ? point.value : null });
    }
    return out;
  }

  /** The top (in px of the chart) and height of each sub-pane, for the labels on them. */
  subPaneBoxes(): { id: string; top: number; height: number }[] {
    const panes = this.chart.panes();
    const subs = this.subs.map((sub, i) => {
      const element = panes[i + 1]?.getHTMLElement();
      const chartTop = this.holder.getBoundingClientRect().top;
      const box = element?.getBoundingClientRect();
      return { id: sub.id as string, top: box ? box.top - chartTop : 0, height: box?.height ?? SUB_PANE_PX };
    });
    return [...subs, ...this.studies.paneBoxes(this.holder), ...this.scriptSeries.paneBoxes(this.holder)];
  }

  // the recording

  private onRange() {
    if (this.disposed) return;
    const times = this.flowLayer.visibleTimes();
    const key = times ? `${Math.round(times[0])}|${Math.round(times[1])}` : "";
    if (key === this.rangeKey) return;
    this.rangeKey = key;
    this.syncOverlays();
    this.scheduleSignals(READ_DELAY_MS);
    const needs = this.props.flow.cvd || this.props.flow.footprint || this.props.flow.vpvr || this.props.flow.heatmap;
    if (!needs) return;
    this.derive();
    this.scheduleRead(READ_DELAY_MS);
  }

  private poll() {
    if (this.disposed) return;
    const flow = this.props.flow;
    this.studies.poll();
    this.tools.sync();
    this.syncSignals();
    this.syncOverlays();
    if ((flow.cvd || flow.footprint || flow.vpvr || flow.heatmap) && !isCrashMode()) this.scheduleRead(0);
  }

  // the order flow layers

  private signalInput(): SignalInput {
    const { props } = this;
    const signals = props.signals;
    const view = this.priceView();
    return {
      coin: props.market,
      spanMs: INTERVAL_MS[props.interval],
      oi: Boolean(signals?.oi),
      whale: Boolean(signals?.whale),
      whaleUsd: signals?.whaleUsd ?? whaleThreshold(""),
      times: this.flowLayer.visibleTimes(),
      prices: view ? { lo: view.lo, hi: view.hi } : null,
      tick: this.tickNow(),
      szDecimals: props.szDecimals,
      pxMax: props.pxMaxDecimals,
      now: this.clockNow(),
    };
  }

  private scheduleSignals(delay: number) {
    window.clearTimeout(this.signalTimer);
    this.signalTimer = window.setTimeout(() => this.syncSignals(), delay);
  }

  /** The layer's view from the page's props and the reads, the reads asked for what is missing, and the legends said. */
  private syncSignals() {
    if (this.disposed) return;
    const { props } = this;
    const signals = props.signals;
    const input = this.signalInput();
    this.signalReads.sync(input);
    const layer = this.signalLayer.view;
    layer.candles = props.candles;
    layer.interval = INTERVAL_MS[props.interval];
    layer.szDecimals = props.szDecimals;
    layer.pxMax = props.pxMaxDecimals;
    layer.absorption = Boolean(signals?.absorption);
    layer.absorptions = signals?.absorptions ?? NO_ABSORPTIONS;
    layer.now = input.now;
    layer.oi = input.oi ? this.signalReads.oi : null;
    layer.whale = input.whale ? this.signalReads.whale : null;
    this.publishLegends(input);
    this.publishNotes();
    this.signalLayer.refresh();
  }

  /** The reads have an answer, or a new word about their data. */
  private onSignals() {
    if (this.disposed) return;
    this.syncSignals();
  }

  /** The legends of the order flow layers that are on: what each draws, with its colours and totals. */
  private publishLegends(input: SignalInput) {
    const { props } = this;
    const signals = props.signals;
    const px = (value: number) => fmtTickPx(value, props.szDecimals, props.pxMaxDecimals);
    const legends = this.signalReads.legends(input, px);
    if (signals?.absorption) {
      const times = input.times;
      const inView = times ? signals.absorptions.filter((event) => event.at_ms >= times[0] && event.at_ms <= times[1]).length : 0;
      legends.unshift({
        id: "absorption",
        chip: { text: signals.absorptionNote ? "Absorption: not read" : inView === 0 ? "Absorption: none yet" : `Absorption ${inView}`, swatches: signals.absorptionNote ? undefined : [theme.color("bid"), theme.color("ask")] },
        items: signals.absorptionNote
          ? [{ text: signals.absorptionNote }]
          : [
              { text: "Absorption" },
              { text: "▲ bid held: support", color: theme.color("bid") },
              { text: "▼ ask held: resistance", color: theme.color("ask") },
              { text: inView === 0 ? "none seen on this chart yet (counted from when this page opened)" : `${inView} in view` },
            ],
      });
    }
    const key = JSON.stringify(legends);
    if (key === this.legendsKey) return;
    this.legendsKey = key;
    this.host.legends?.(legends);
  }

  private scheduleRead(delay: number) {
    window.clearTimeout(this.readTimer);
    this.readTimer = window.setTimeout(() => void this.read(), delay);
  }

  /** The price range on show and the height of the price area, for the choice of a bucket. */
  private priceView(): { lo: number; hi: number; heightPx: number } | null {
    const f = this.desk.frame;
    if (!f.ready) return null;
    const top = this.desk.priceAtY(0);
    const bottom = this.desk.priceAtY(f.priceH);
    if (top == null || bottom == null || !(top > bottom)) return null;
    return { lo: bottom, hi: top, heightPx: f.priceH };
  }

  private async read() {
    if (this.disposed) return;
    const { flow, market, interval, candles } = this.props;
    const wantFlow = flow.cvd || flow.footprint || flow.vpvr;
    const wantBooks = flow.heatmap;
    if (!wantFlow && !wantBooks) {
      this.statusKey = "";
      this.emitStatus();
      return;
    }
    const times = this.flowLayer.visibleTimes();
    if (!times || candles.length === 0 || !market) return;
    const span = INTERVAL_MS[interval];
    const range = flowWindow(times[0], times[1], span);
    const core = this.host.clock();
    const clock = core > 0 ? core : Date.now();
    const view = this.priceView();
    const tick = candles.length ? tickAt(candles[candles.length - 1].c, this.props.szDecimals, this.props.pxMaxDecimals) : 0;
    const seq = this.seq;
    const jobs: Promise<void>[] = [];
    if (wantFlow) {
      let bucket = 0;
      if ((flow.footprint || flow.vpvr) && view && tick > 0) {
        // The volume profile's rows: a pane with room (VPVR_ROOMY_PX and up) keeps rows of at least 8 px, tall enough for the delta written on each (src/chartFlow.ts); a
        // short pane takes the finest rows that still read, about 5 px (a number only goes on a row that is tall enough)
        const roomy = flow.vpvr && this.desk.frame.height >= VPVR_ROOMY_PX;
        const rows = [flow.footprint ? FOOTPRINT_ROW_PX + 2 : 0, flow.vpvr ? (roomy ? VPVR_ROW_ROOM_PX : 5) : 0].filter((n) => n > 0);
        bucket = Math.max(...rows.map((minRowPx) => chooseBucket({ tick, lo: view.lo, hi: view.hi, heightPx: view.heightPx, minRowPx })));
        // a bucket within the reach of the one read keeps it: no read for every nudge of the scale (but never one finer than the rows the pane has room for)
        const kept = this.flowLoaded?.bucket ?? 0;
        if (kept > 0 && kept >= bucket * (roomy ? 0.999 : 0.5) && kept <= bucket * 4) bucket = kept;
      }
      const want = { coin: market, interval: span, bucket, from: times[0], to: times[1] };
      if (needsRead(this.flowLoaded, want, clock)) {
        this.busy += 1;
        this.emitStatus();
        jobs.push(
          this.host
            .read<RecordFlow>(flowUrl(market, range.from, range.to, span, bucket))
            .then((data) => {
              if (seq !== this.seq || this.disposed) return;
              this.flowData = data;
              this.flowLoaded = { coin: market, interval: span, bucket, from: range.from, to: range.to, at: clock };
              this.flowError = null;
              this.cvdKey = "";
              this.footKey = "";
            })
            .catch((error: Error) => {
              if (seq !== this.seq || this.disposed) return;
              this.flowError = error.message;
              this.flowLoaded = { coin: market, interval: span, bucket, from: range.from, to: range.to, at: clock };
            })
            .finally(() => {
              this.busy -= 1;
            }),
        );
      }
    }
    if (wantBooks) {
      const width = Math.max(1, this.desk.frame.width);
      const step = chooseStep(times[1] - times[0], width);
      const want = { coin: market, interval: step, bucket: 0, from: times[0], to: times[1] };
      if (needsRead(this.booksLoaded, want, clock)) {
        this.busy += 1;
        this.emitStatus();
        const limit = Math.min(5000, Math.ceil((range.to - range.from) / step) + 10);
        jobs.push(
          this.host
            .read<RecordBooks>(booksUrl(market, range.from, range.to, step, limit))
            .then((data) => {
              if (seq !== this.seq || this.disposed) return;
              this.booksData = data;
              this.booksLoaded = { coin: market, interval: step, bucket: 0, from: range.from, to: range.to, at: clock };
              this.flowError = null;
              this.heatKey = "";
            })
            .catch((error: Error) => {
              if (seq !== this.seq || this.disposed) return;
              this.flowError = error.message;
              this.booksLoaded = { coin: market, interval: step, bucket: 0, from: range.from, to: range.to, at: clock };
            })
            .finally(() => {
              this.busy -= 1;
            }),
        );
      }
    }
    await Promise.all(jobs);
    if (seq !== this.seq || this.disposed) return;
    this.derive();
  }

  /** Builds what the layers draw from the answers of the recording and the range on show. */
  private derive() {
    const { flow, candles, interval } = this.props;
    if (!(flow.cvd || flow.footprint || flow.vpvr || flow.heatmap)) {
      delete this.wrap.dataset.flowState;
      return;
    }
    const span = INTERVAL_MS[interval];
    const layer = this.flowLayer.view;
    const data = this.flowData;
    const loaded = this.flowLoaded;
    const books = this.booksData;
    const times = this.flowLayer.visibleTimes();
    const coverage: Span[] | null = data ? mergeSpans(data.coverage.intervals) : books ? mergeSpans(books.coverage.intervals) : null;
    layer.coverage = coverage;
    layer.start = data ? recordingStart(data.coverage) : books ? recordingStart(books.coverage) : null;
    layer.bucket = loaded?.bucket ?? 0;
    if (data && times && (flow.footprint || flow.vpvr) && data.bucket > 0) {
      const from = times[0];
      const to = times[1];
      const key = `${data.from_ms}|${data.to_ms}|${data.bucket}|${data.bars.length}|${Math.round(from)}|${Math.round(to)}|${flow.footprint}|${flow.vpvr}`;
      if (key !== this.footKey) {
        this.footKey = key;
        this.foot = flow.footprint ? data.bars.filter((bar) => bar.t_ms + span > from && bar.t_ms <= to).slice(-400).map((bar) => footprint(bar, data.bucket)) : [];
        layer.foot = this.foot;
        layer.profile = flow.vpvr ? volumeProfile(data.bars, data.bucket, from, to, span) : null;
      }
    } else {
      layer.foot = [];
      layer.profile = null;
      this.footKey = "";
    }
    if (flow.heatmap && books && this.booksLoaded) {
      const view = this.priceView();
      const tick = candles.length ? tickAt(candles[candles.length - 1].c, this.props.szDecimals, this.props.pxMaxDecimals) : 0;
      const bucket = view && tick > 0 ? chooseBucket({ tick, lo: view.lo, hi: view.hi, heightPx: view.heightPx, minRowPx: 6 }) : tick;
      const key = `${books.from_ms}|${books.to_ms}|${books.step_ms}|${books.books.length}|${bucket}`;
      if (key !== this.heatKey && bucket > 0) {
        this.heatKey = key;
        layer.heat = heatmap(books.books, this.booksLoaded.from, books.step_ms, bucket);
      }
    } else if (!flow.heatmap) {
      layer.heat = null;
      this.heatKey = "";
    }
    this.syncFootStats();
    this.syncCvd();
    this.refresh();
    this.emitStatus();
    this.wrap.dataset.flowState = JSON.stringify(this.debug());
  }

  // the stacked imbalances and the delta swing of the footprint candles, and the table that shows them
  private syncFootStats() {
    const { flow, interval, market, analysis } = this.props;
    const table = Boolean(analysis?.footTable) && flow.footprint;
    const zoomed = this.flowLayer.slot() >= FOOTPRINT_SLOT_PX;
    const bars = flow.footprint ? this.foot : NO_FOOT;
    this.footStats.update(market, bars, this.flowLayer.view.bucket, INTERVAL_MS[interval], flow.footprint && (zoomed || table));
    this.flowLayer.view.stats = this.footStats.extra;
    this.publishNotes();
    const key = table ? `${this.footKey}|${this.footStats.version}|${this.flowLayer.view.bucket}` : "";
    if (key === this.footPublished) return;
    this.footPublished = key;
    this.host.footprint?.(table ? { bars: this.foot, swings: this.footStats.swingsRead(), bucket: this.flowLayer.view.bucket, start: this.flowLayer.view.start, szDecimals: this.props.szDecimals, pxMax: this.props.pxMaxDecimals } : null);
  }

  // the cumulative delta, only over the candles the recording covers: a candle it did not record has no value
  private syncCvd() {
    const sub = this.subs.find((item) => item.id === "cvd");
    const data = this.flowData;
    const { candles, interval } = this.props;
    if (!sub) return;
    const key = `${data?.from_ms}|${data?.to_ms}|${data?.bars.length}|${candles.length}|${candles[candles.length - 1]?.t}`;
    if (key === this.cvdKey) return;
    this.cvdKey = key;
    if (!data || candles.length === 0) {
      sub.series.setData([]);
      return;
    }
    const span = INTERVAL_MS[interval];
    const points = cvdPoints(data.bars, data.coverage.intervals, span, candles[0].t, candles[candles.length - 1].t + span);
    const byTime = new Map(points.map((p) => [p.t, p.value]));
    this.cvdSummary = { slots: points.length, last: points.length > 0 ? points[points.length - 1].value : null };
    sub.series.setData(
      candles.map((c): LineData | WhitespaceData => {
        const value = byTime.get(c.t);
        return value === undefined ? { time: seconds(c.t) } : { time: seconds(c.t), value };
      }),
    );
  }

  private emitStatus() {
    const { flow } = this.props;
    const on = flow.cvd || flow.footprint || flow.vpvr || flow.heatmap;
    const data = this.flowData;
    const books = this.booksData;
    const dropped = data?.dropped ?? 0;
    const times = this.flowLayer.visibleTimes();
    let uncovered = false;
    const coverage = data?.coverage ?? books?.coverage;
    if (on && coverage && times) uncovered = !mergeSpans(coverage.intervals).some((s) => s[0] <= times[1] && s[1] >= times[0]);
    const status: FlowStatus = {
      busy: this.busy > 0,
      error: on ? this.flowError : null,
      dropped: on ? dropped : 0,
      truncated: on && Boolean(data?.truncated || (data && data.bars.length >= MAX_BARS) || books?.truncated),
      uncovered: on && uncovered,
      answered: Boolean(data || books),
      // the recording starts inside the stretch on show: what is left of it is not recorded
      start: on && !uncovered && times && coverage && this.flowLayer.view.start != null && this.flowLayer.view.start > times[0] && this.flowLayer.view.start <= times[1] ? deskMinute(this.flowLayer.view.start) : null,
    };
    const key = JSON.stringify(status);
    if (key === this.statusKey) return;
    this.statusKey = key;
    this.host.status(status);
  }

  /** Logical bounds of the candles on show, for the tests. */
  visibleLogical(): { from: number; to: number } | null {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    return range ? { from: range.from, to: range.to } : null;
  }

  /** The chart the library built, for the tests and the screenshot. */
  api(): IChartApi {
    return this.chart;
  }

  /** The state of the flow reads, for the tests. */
  debug() {
    return {
      flowLoaded: this.flowLoaded,
      booksLoaded: this.booksLoaded,
      bars: this.flowData?.bars.length ?? 0,
      books: this.booksData?.books.length ?? 0,
      bucket: this.flowLayer.view.bucket,
      foot: this.flowLayer.view.foot.length,
      cells: this.flowLayer.view.heat?.cells.length ?? 0,
      profileRows: this.flowLayer.view.profile?.rows.length ?? 0,
      coverage: this.flowLayer.view.coverage,
      start: this.flowLayer.view.start,
      visible: this.flowLayer.visibleTimes(),
      subs: this.subs.map((sub) => sub.id),
      lines: [...this.lines.keys()],
      drawings: this.drawings.length,
      selected: this.selected,
      slot: this.flowLayer.slot(),
      cvd: this.cvdSummary,
      stats: {
        stacks: [...this.footStats.extra.values()].reduce((sum, extra) => sum + extra.stacks.length, 0),
        swings: [...this.footStats.extra.values()].filter((extra) => extra.swing !== null).length,
      },
    };
  }
}

function lineData(candles: readonly Candle[], values: Series): (LineData | WhitespaceData)[] {
  return candles.map((c, i): LineData | WhitespaceData => {
    const value = values[i];
    return value == null || !isFinite(value) ? { time: seconds(c.t) } : { time: seconds(c.t), value };
  });
}

function signedSize(value: number): string {
  const abs = Math.abs(value);
  const text = abs >= 1e6 ? `${(abs / 1e6).toFixed(1)}M` : abs >= 1e3 ? `${(abs / 1e3).toFixed(1)}K` : abs >= 100 ? abs.toFixed(0) : abs >= 1 ? abs.toFixed(1) : abs.toFixed(2);
  return `${value < 0 ? "-" : value > 0 ? "+" : ""}${text}`;
}
