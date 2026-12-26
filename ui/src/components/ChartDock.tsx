// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The chart pane of Market Pulse (and of the Pairs tab's leg A): the controls of the charts, one to
// four charts each with its own market and timeframe, and what a right-click on a price does. The
// first chart follows the selected market and takes its candles from the desk's own stream; every
// other chart opens a connection of its own to the core (src/chartFeed.ts), because the core gives
// a connection one candle watch.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMenuPlace } from "../placeMenu";
import { createPortal } from "react-dom";
import { alertMarks, chartLevels, formatIndicators, formatStudies, INDICATORS, parseCells, parseIndicators, parseStudies, referenceMarks, STUDIES, topMarkets, watchProblem, type CellConfig, type ChartLevel, type ChartMark, type IndicatorChoice, type IndicatorId, type StudyChoice, type StudyId, type WatchError } from "../chart";
import { menuItems, popoutItems, type MenuInput, type MenuItem } from "../chartMenu";
import { chartPrefs, showChartTips } from "../chartNav";
import { chartSyncPref, syncTitle, toggleSync, useChartsOnScreen } from "../chartSync";
import type { ChartSignals, ChartView, FootSnapshot, MenuRequest } from "../chartView";
import { useSideCandles } from "../chartFeed";
import { chartNote, networkName, sentence, shown, useAutoRetry, useChartLoad, type ChartNote, type FeedWait } from "../chartLoad";
import { DRAWING_KINDS, drawingName, type Drawing, type DrawingKind } from "../drawings";
import { DEFAULT_ENTRY_FORM, entryArmedText, entryBlocked, entryLevels, entryRequest } from "../entry";
import { onlyReduces, sendOneClick } from "../oneClick";
import { oneClickUsd } from "../oneClickArm";
import { exitFeesOf, moveAsk, moveCanceled, popoutForm, shiftPlan, type ShiftContext } from "../chartTrade";
import { chasingLevels, ordersLessChased } from "../chartChasing";
import { chasingMarks } from "../chasing";
import { isSpot as marketIsSpot } from "../carry";
import { isRiskMode, sizeText, sizeUsdOf, typedPrice } from "../plan";
import { onThisPress, riskNotionalAt } from "../hotkeyActions";
import type { Press } from "../pressGuard";
import { tradingViewUrl } from "../external";
import { FLOW_VIEWS, NO_FLOW, formatFlow, parseFlow, type FlowChoice, type FlowViewId } from "../flow";
import { ANALYSIS_TOOLS } from "../analysis";
import { recordClientIssue, withoutRecording } from "../diagnostics.ts";
import { cx, fmtSizeUsd, fmtTickPx, pxAlone, pxPlain } from "../format";
import { frameOver, newFitSettle, settleHeight, unsettledNote } from "../fitSettle.ts";
import { ladderLevels } from "../ladder";
import { oneClickPlaced } from "../notices";
import { chartCellsPref, chartFlowPref, chartLayoutPref, drawStylesPref, rrRiskPref, whaleMinUsdPref } from "../deskPrefs";
import { createCell, createPref } from "../prefs";
import { belowPaneCount } from "../scriptChart";
import { activeChartCell, registerChart, tradeMarksFor, tradesOnChartCell, useChartScripts } from "../scriptStore";
import type { PopRequest } from "../popout";
import { paperMenu } from "../replayPaper";
import { moveReplayLine, onPicked, reloadReplay, runPaperMenu, type ReplaySession } from "../replaySession";
import { ensureXray, getSnapshot, openMaker, post, retryCandles, sendPrice, setMakerForm, useStore, watchCandles } from "../store";
import { lockNow } from "../tiltStore";
import { orderToast, toast, toastError } from "../toast";
import type { Candle, CandleInterval, MicroAbsorption } from "../types";
import { whaleThreshold } from "../whale";
import { CandleChart, type LevelMove } from "./CandleChart";
import { LinkChip } from "./LinkChip";
import { ConfirmDialog, ExecNote } from "./ui";
import { chooseLinked, useLinkedCoin, whenTicketOn } from "../linkStore";
import type { LinkPanel } from "../links";
import { cockpitPref } from "../deskPrefs";
import { chartBasePx } from "../cockpit";
import type { MagnetView } from "../magnets.ts";
import { magnetNote, magnetState, NO_ZONES, zoneAccounts, zonesFor } from "../xray.ts";
import { ScriptLegend } from "./ScriptLegend";
import { alertsOnDesk, clearDrawingAlerts, removeAlertIds, setDrawingAlerts } from "../drawingActions";
import { bellsOf } from "../drawingAlerts";
import { parseBook, type StyleBook } from "../drawingStyle";
import { isRiskKind, parseRiskPref } from "../riskBox";
import { openPairOf, pairEntryLevel, spreadKey, spreadName, zLayer, type SpreadConfig } from "../spread";
import { useSpreadCandles } from "../spreadFeed";
import { FibAlertDialog, RemoveDrawingDialog } from "./DrawingDialogs";
import { DrawingPanel } from "./DrawingPanel";
import { captionsFor, useBoxPlans } from "./RiskBoxPanel";
import { SpreadControls, SpreadToggle, useSpreadConfig } from "./SpreadBar";
import { useLabs } from "../labs";
import { useDesk } from "../deskShell";
import { ToolsCard } from "./trading/ToolsCard";
import { MENU_BOX } from "./trading/menuRows";
import { NO_ANALYSIS, type AnalysisChoice } from "../analysis";
import { analysisToolCell, useAnalysisChoice } from "../analysisState";
import { derivOrder, spotPairOf } from "../derivatives";
import { AnalysisToolButton, StudiesButton } from "./AnalysisTools";
import { ChartPopover } from "./ChartPopover";
import { OverlayControls, PaneControls } from "./OverlayBar";
import { WhaleCard } from "./WhaleCard";
import { useOverlays } from "../chartOverlayStore";
import { useFeeTier } from "../feeTier";
import { useBoxExecute } from "./RiskExecute";
import { useReferenceFeeds } from "../referenceFeeds";
import { FootprintTable } from "./FootprintTable";
import { moveEntryLevel, setEntryLevel } from "./EntryPanel";
import { ExternalButton } from "./ExternalButton";
import { moveLadderBounds } from "./LadderPanel";
import { PopButton } from "./PopButton";
import { PositionQuick } from "./PositionQuick";
import { ChartInfo } from "./ChartInfo";
import { ReplayBar, ReplayFrame, ReplayToggle, replayChartNote, useReplayLevels, useReplaySlot } from "./ReplayBar";
import { ReplayPaper } from "./ReplayPaper";
import { useProMetrics } from "../pro";
import { useMicro } from "./FlowSignals";
import { useHeight } from "./ui";
import { useFold } from "./fold";
import { Select } from "./Select";
import { useBindings, useKeyTip } from "../hotkeyBindings";
import { intervalOptions } from "../keyTitles";
import { MENU_ITEM, MENU_PANEL, menuItemsOf, menuKey } from "./workspace/menuKit";

/** The least height of a candle chart (its time axis included) that is not given its room by a panel: a pop-out window before it is measured. */
export const CANDLE_HEIGHT = 260;
/** What the footprint table under a chart of the workspace is given out of the chart's room: its head and its rows. */
const FOOT_TABLE_PX = 250;
// each pane under the candles, and what a footprint adds, in px
const PANE_PX = 65;
const FOOTPRINT_EXTRA_PX = 96;

// the timeframe switch of a chart: every width, each with its name and the key of the main chart that shows it
export function TimeframeSeg(props: { value: CandleInterval; onChange: (value: CandleInterval) => void }) {
  const bindings = useBindings();
  return <MiniSeg value={props.value} onChange={props.onChange} options={intervalOptions(bindings)} />;
}

// neutral segmented switch for chart modes and intervals (graphite, never a color)
export function MiniSeg<T extends string>(props: { value: T; options: { value: T; label: string; title?: string }[]; onChange: (value: T) => void }) {
  return (
    <span className="seg-group seg-group-sm grid-flow-col">
      {props.options.map((option) => (
        <button key={option.value} type="button" title={option.title} aria-pressed={props.value === option.value} className={cx("seg px-1.5", props.value === option.value && "seg-on")} onClick={() => props.onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </span>
  );
}

// One choice of indicator lines, studies and order-flow views for every candle chart (Market Pulse
// and the pair's leg A), remembered in this browser like the chart modes.
const indicatorPref = createPref<string>("kerf.chart.indicators", "", (value): value is string => typeof value === "string");
const studyPref = createPref<string>("kerf.chart.studies", "", (value): value is string => typeof value === "string");
const flowPref = chartFlowPref;

export function useIndicators(): IndicatorChoice {
  const text = indicatorPref.use();
  return useMemo(() => parseIndicators(text), [text]);
}

export function useStudies(): StudyChoice {
  const text = studyPref.use();
  return useMemo(() => parseStudies(text), [text]);
}

function useFlow(): FlowChoice {
  const text = flowPref.use();
  return useMemo(() => parseFlow(text), [text]);
}

export function toggleIndicator(id: IndicatorId) {
  const next = { ...parseIndicators(indicatorPref.get()) };
  next[id] = !next[id];
  indicatorPref.set(formatIndicators(next));
}

export function toggleStudy(id: StudyId) {
  const next = { ...parseStudies(studyPref.get()) };
  next[id] = !next[id];
  studyPref.set(formatStudies(next));
}

function toggleFlow(id: FlowViewId) {
  const next = { ...parseFlow(flowPref.get()) };
  next[id] = !next[id];
  flowPref.set(formatFlow(next));
}

// the local indicator lines and studies, each switched on and off by itself (graphite like the interval switch)
export function IndicatorChips() {
  const on = useIndicators();
  const studies = useStudies();
  return (
    <span className="seg-group seg-group-sm grid-flow-col">
      {INDICATORS.map((indicator) => (
        <button key={indicator.id} type="button" title={indicator.title} aria-pressed={on[indicator.id]} className={cx("seg px-1.5", on[indicator.id] && "seg-on")} onClick={() => toggleIndicator(indicator.id)}>
          {indicator.label}
        </button>
      ))}
      {STUDIES.map((study) => (
        <button key={study.id} type="button" title={study.title} aria-pressed={studies[study.id]} className={cx("seg px-1.5", studies[study.id] && "seg-on")} onClick={() => toggleStudy(study.id)}>
          {study.label}
        </button>
      ))}
    </span>
  );
}

// the layout and what each chart after the first shows are remembered in this browser (src/deskPrefs.ts)

// the drawing tool armed on the charts: one at a time, for whichever chart is clicked
/** The drawing tool that is armed (the hotkeys of the catalogue arm it too). */
export const toolCell = createCell<DrawingKind | null>(null);

function useCells(): [CellConfig[], (index: number, patch: Partial<CellConfig>) => void] {
  const text = chartCellsPref.use();
  const cells = useMemo(() => parseCells(text), [text]);
  const set = useCallback((index: number, patch: Partial<CellConfig>) => {
    const next = parseCells(chartCellsPref.get());
    next[index] = { ...next[index], ...patch };
    chartCellsPref.set(JSON.stringify(next));
  }, []);
  return [cells, set];
}

/**
 * The desk's live levels on a market (`chartLevels`). Keeps its identity while nothing changed, so
 * the 4 Hz state stream does not redraw an idle chart.
 */
export function useChartLevels(coin: string): ChartLevel[] {
  const orders = useStore((s) => s.state?.orders);
  const positions = useStore((s) => s.state?.positions);
  const protectors = useStore((s) => s.state?.protectors);
  const entries = useStore((s) => s.state?.entries);
  const ladders = useStore((s) => s.state?.ladders);
  const chases = useStore((s) => s.state?.chases);
  const chaseExits = useStore((s) => s.state?.chase_exits);
  const previous = useRef<{ key: string; levels: ChartLevel[] }>({ key: "", levels: [] });
  return useMemo(() => {
    // the order a Smart Maker or a Chase Exit is moving has a line of its own, lit, in place of the plain line of a resting order
    const marks = chasingMarks({ chases, chase_exits: chaseExits });
    // a waiting entry's plate says its size: the core's total, in coins
    const sizes = new Map((entries ?? []).map((entry) => [entry.id, Number(entry.total_sz)]));
    const waiting = entryLevels(coin, entries).map((level) => (level.move?.kind === "entry" && sizes.get(level.move.oid) ? { ...level, move: { ...level.move, size: sizes.get(level.move.oid) } } : level));
    const levels = [...chartLevels(coin, ordersLessChased(coin, orders, marks), positions, protectors), ...chasingLevels(coin, marks), ...waiting, ...ladderLevels(coin, ladders)];
    // what a move carries is part of the key: a partial close keeps the entry but changes the PnL
    // the drag plate shows for a stop
    const key = levels.map((l) => `${l.tone}:${l.px}:${l.label}:${l.usd?.toFixed(2) ?? ""}:${l.placement ?? ""}:${l.chasing ?? ""}${l.move ? `:${l.move.oid}:${l.move.entry}:${l.move.szi}:${l.move.stopPx ?? ""}:${l.move.targetPx ?? ""}` : ""}`).join("|");
    if (key === previous.current.key) return previous.current.levels;
    previous.current = { key, levels };
    return levels;
  }, [orders, positions, protectors, entries, ladders, chases, chaseExits, coin]);
}

/** The price alerts and reference quotes of a market as marks; they keep their identity while nothing changed. */
function useChartMarks(coin: string, szDecimals: number, pxMax: number, ghost = false): ChartMark[] {
  const alerts = useStore((s) => s.state?.price_alerts);
  const reference = useStore((s) => s.state?.reference);
  const previous = useRef<{ key: string; marks: ChartMark[] }>({ key: "", marks: [] });
  return useMemo(() => {
    // the Ghost line says what the plain lines of the other venues say, with its history: it takes their place while it is on
    const marks = [...alertMarks(coin, alerts, szDecimals, pxMax), ...(ghost ? [] : referenceMarks(coin, reference, szDecimals, pxMax))];
    const key = marks.map((m) => `${m.id}:${m.px}:${m.label}:${m.stale ? 1 : 0}`).join("|");
    if (key === previous.current.key) return previous.current.marks;
    previous.current = { key, marks };
    return marks;
  }, [alerts, reference, coin, szDecimals, pxMax, ghost]);
}

/** Asks the core to move a level dragged on the chart; resolves with the price the core put it at. */
async function moveLevel(coin: string, move: LevelMove, px: number, from: number): Promise<number> {
  if (move.kind === "entry") return moveEntryLevel(move.oid, px);
  if (move.kind === "ladder_start" || move.kind === "ladder_end" || move.kind === "ladder_level") return moveLadderBounds(move, px, from);
  // the order dragged, by its oid: a stop line moves that stop only, not every stop of the position
  const body = { coin, kind: move.kind, px, oid: move.oid };
  const answer = await post<{ kind: string; px: string; moved: number }>("/api/orders/move", body);
  if (answer.moved === 0) throw new Error("The order is no longer there to move: it was filled or canceled a moment ago. The chart catches up by itself.");
  return Number(answer.px);
}

// the height of a chart: the candles' own, a pane for each study under them, more room for a footprint
function chartHeight(base: number, studies: StudyChoice, flow: FlowChoice, analysis: AnalysisChoice = NO_ANALYSIS): number {
  return base + underPanes(studies, flow, analysis) + (flow.footprint ? FOOTPRINT_EXTRA_PX : 0);
}

/** What the panes under the candles take: one for each study that has a pane of its own. */
function underPanes(studies: StudyChoice, flow: FlowChoice, analysis: AnalysisChoice = NO_ANALYSIS): number {
  return (studies.rsi ? PANE_PX : 0) + (flow.cvd ? PANE_PX : 0) + derivOrder(analysis).length * PANE_PX;
}

/**
 * The least height of the candles' own pane (with its time axis) in a panel of the workspace. A neighbour that needs more room scrolls inside
 * itself; the candles never shrink under this.
 */
const FIT_MIN_PX = 260;
/** The classic page's card keeps the room its column gives it (the card asks for its own least height, and the editor of a script may take a share of the column): the candles give way a little there rather than scroll. */
const FIT_MIN_CARD_PX = 150;

/**
 * The least height of the candles' pane in the classic layout while an R:R box is on the chart: the box's ENTRY, STOP, targets and
 * its EXECUTE card are laid over the candles and need the room (at the 214 px the Smart Maker tab gives a plain chart they pile up).
 */
export const RR_BOX_MIN_PX = 340;

/**
 * The room the panel of the drawing selected on the first chart takes under its candles while that chart is as tall as its room (0 with no panel): the
 * classic page's card adds it to the least height it asks for, so that the candles keep theirs and the column scrolls for the rest.
 */
export const drawPanelRoom = createCell<number>(0);

/**
 * Whether the first chart carries an R:R box (a long or a short box among its drawings) while it is as tall as its room. The box lays its ENTRY, STOP,
 * targets and EXECUTE over the candles and asks for RR_BOX_MIN_PX of them however short the classic page's card is: with one on the chart the card keeps
 * that much and the column scrolls, as it always did.
 */
export const riskBoxOnChart = createCell<boolean>(false);

/**
 * The least the candles take in a panel of the new desk while the form of a box or the footprint table stands under them. The chart is as tall as its
 * room and is never scrolled (owner 23.12: a scrollbar beside the candles): what stands under it scrolls inside itself.
 */
const LEAN_MIN_PX = 140;

/** The token a market's prices are in, for a price written in words. */
const quoteOf = (coin: string) => getSnapshot().marketByCoin.get(coin)?.quote;

/** The height of what stands under a chart, rounded up: what is left of the room for the chart is never a fraction of a pixel too much. */
function useWholeHeight<T extends HTMLElement>(): [(element: T | null) => void, number] {
  const [height, setHeight] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((element: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    const read = () => setHeight(Math.ceil(element.getBoundingClientRect().height));
    const next = new ResizeObserver(read);
    next.observe(element);
    observer.current = next;
    read();
  }, []);
  return [ref, height];
}

/** A choice of the chart's menu: the desk's own (a `MenuItem`) or the Replay Paper's. */
type MenuRow = Omit<MenuItem, "action"> & { action: string };

interface MenuState {
  request: MenuRequest;
  items: MenuRow[];
  px: number;
  pxText: string;
  /** The market of the chart when the menu was opened: what is picked is for it, whatever the chart shows by then. */
  coin: string;
  /** What Buy and Sell said when it was opened: 1-click for `usd` dollars, or the order form (`false`). */
  oneClick: boolean;
  usd: number;
  /** the last price then: which way a breakout goes */
  last: number;
  /** the menu of a replaying chart: every choice goes to the Replay Paper account */
  replay?: boolean;
}

function ChartMenu(props: { menu: MenuState; onPick: (item: MenuRow) => void; onClose: () => void }) {
  const lean = useDesk().shell === "modes";
  const ref = useRef<HTMLDivElement | null>(null);
  const { clientX, clientY } = props.menu.request;
  // inside the window, whatever the corner it was opened in
  const at = useMenuPlace(true, useMemo(() => ({ x: clientX, y: clientY }), [clientX, clientY]), ref, { gap: 0 });
  // the keyboard is in the menu when it opens (the arrows move, Enter picks)
  useEffect(() => {
    menuItemsOf(ref.current)[0]?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const close = () => props.onClose();
    const outside = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("contextmenu", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("wheel", close, { passive: true });
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("contextmenu", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("wheel", close);
    };
  }, [props]);
  return createPortal(
    <div ref={ref} data-overlay data-chart-menu role="menu" aria-label="Chart menu" className={lean ? cx("fixed z-[60] w-[280px]", MENU_BOX, "!p-2") : cx("fixed z-[60] w-[260px] py-1", MENU_PANEL)} style={at} onKeyDown={(event) => menuKey(ref.current, event)}>
      <div className={lean ? "num px-1 pb-1.5 text-read text-fg-dim" : "num border-b border-line px-3 pb-1 text-read text-fg-faint"}>
        at {props.menu.pxText}
        {props.menu.replay ? " · Replay Paper, never the exchange" : ""}
      </div>
      <div className={lean ? "divide-y divide-line overflow-hidden rounded-ctl border border-frame bg-elevated" : "contents"}>
      {props.menu.items.map((item) => (
        <button
          key={item.action}
          type="button"
          role="menuitem"
          data-menu-action={item.action}
          aria-disabled={!item.enabled}
          title={item.why ?? undefined}
          className={cx(MENU_ITEM, "flex-col items-start")}
          onClick={() => {
            if (!item.enabled) return;
            props.onPick(item);
          }}
        >
          <span>{item.label}</span>
          {item.detail && item.enabled && <span className="text-read text-fg-dim">{item.detail}</span>}
          {item.why && !item.enabled && <span className="whitespace-normal text-read text-amber">{item.why}</span>}
        </button>
      ))}
      </div>
    </div>,
    document.body,
  );
}

function bestOf(coin: string): { bid: number | null; ask: number | null } {
  const book = getSnapshot().book;
  if (!book || book.coin !== coin) return { bid: null, ask: null };
  const bid = book.bids.length > 0 ? Number(book.bids[0][0]) : null;
  const ask = book.asks.length > 0 ? Number(book.asks[0][0]) : null;
  return { bid, ask };
}

const NO_MARKS: ChartMark[] = [];
const NO_ABSORPTIONS: readonly MicroAbsorption[] = [];

/** The chart of one market and interval, its candles given: levels, marks, studies, flow views, drawings, the menu. */
function ChartBody(props: { coin: string; interval: CandleInterval; items: Candle[]; /** what the chart says while it has no candle: loading, no trades, or an error with Retry */ note?: ChartNote | null; height?: number; popout?: boolean; /** a chart of the workspace: `height` is all the room it has, the panes under the candles come out of it */ fit?: boolean; /** the least height of the candles when `fit` (the panel's own is FIT_MIN_PX) */ floor?: number; /** which chart of the dock this is: the first is 0 (scripts are kept per chart) */ chart?: number; /** the Bar Replay of this chart while it has one: `items` are then its bars up to the cursor */ replay?: ReplaySession | null; /** the live market's candles while the chart replays: the scripts keep reading those */ live?: Candle[]; /** the chart shows the spread of its market and another one: `items` are the bars of that spread */ spread?: SpreadConfig | null }) {
  const { coin, interval } = props;
  const spread = props.spread ?? null;
  const chartIndex = props.chart ?? 0;
  const replay = props.replay ?? null;
  const replayLines = useReplayLevels(replay);
  const szd = useStore((s) => s.marketByCoin.get(coin)?.sz_decimals) ?? 2;
  const pxMaxDecimals = useStore((s) => s.marketByCoin.get(coin)?.px_max_decimals);
  const name = useStore((s) => s.marketByCoin.get(coin)?.name) || coin;
  const levels = useChartLevels(coin);
  // the overlay buttons' choice: the chart draws them itself, from the store, outside React (a book frame re-renders nothing here)
  const overlaySettings = useOverlays();
  const marks = useChartMarks(coin, szd, pxMaxDecimals ?? 6, overlaySettings.ghost.on);
  const feeds = useReferenceFeeds();
  const referenceAllowed = useStore((s) => s.state?.reference?.allowed);
  const feedsOn = feeds ? feeds.enabled : referenceAllowed === undefined ? null : referenceAllowed;
  // the wallet whose dossier is open over the chart (a whale bubble was clicked)
  const [whale, setWhale] = useState<string | null>(null);
  // the fee tier is read every minute: the box's net numbers use the builder fee of the account's tier
  useFeeTier();
  // X-Ray's view is what the liquidation tags and the bubbles are made of: asked for at once when one of them is switched on
  const wantsXray = overlaySettings.liq.on || overlaySettings.bubbles.on;
  useEffect(() => {
    if (wantsXray) ensureXray();
  }, [wantsXray]);
  const indicators = useIndicators();
  const studies = useStudies();
  const flow = useFlow();
  const tool = toolCell.use();
  // the Studies menu: the TPO profile, the footprint table and the panes under the price (none while a chart replays old bars)
  const analysisChoice = useAnalysisChoice();
  const analysis = replay || spread ? NO_ANALYSIS : analysisChoice;
  const analysisTool = analysisToolCell.use();
  const isSpot = useStore((s) => s.marketByCoin.get(coin)?.kind === "spot");
  // a perp position of this market: its entry line carries the quick buttons (BE, 25%, 50%, Flip) while the pointer is near it
  const hasPosition = useStore((s) => s.state?.positions.some((p) => p.coin === coin && Number(p.szi) !== 0) ?? false);
  const funding = useStore((s) => s.marketByCoin.get(coin)?.funding) ?? null;
  const markets = useStore((s) => s.markets);
  const spotPair = useMemo(() => spotPairOf(markets, coin), [markets, coin]);
  const spotPairName = useStore((s) => (spotPair ? s.marketByCoin.get(spotPair)?.name : undefined)) ?? spotPair ?? "";
  // the liquidation zones X-Ray read for this chart's market, when the Studies menu has them on: the store keeps their identity while they do not change
  const magnetsOn = analysis.magnets;
  const zones = useStore((s) => (magnetsOn ? zonesFor(s.xray, coin) : NO_ZONES));
  const magnetStateNow = useStore((s) => (magnetsOn ? magnetState(s.xray, coin) : "ok"));
  const magnets = useMemo<MagnetView | undefined>(() => (magnetsOn && magnetStateNow === "ok" ? { zones, accounts: zoneAccounts(zones) } : undefined), [magnetsOn, magnetStateNow, zones]);
  // the order flow layers (absorption markers, the open interest profile, the Whale VWAP) and the legend's OBI and VPIN readout
  const absorptionLog = useStore((s) => s.absorptions);
  const readingCoin = useStore((s) => s.state?.selected.coin ?? "");
  const whaleUsd = whaleThreshold(whaleMinUsdPref.use());
  const micro = useMicro(coin);
  // the OBI and VPIN readout of the legend is a Pro metric: with the switch off it is not drawn; on the new desk it comes with the book's Signals
  const pro = useProMetrics();
  const desk = useDesk();
  const flowShown = desk.shell === "modes" ? desk.signals : pro;
  const ownAbsorptions = absorptionLog.coin === coin;
  const absorptionNote = !analysis.absorption || ownAbsorptions ? undefined : readingCoin !== coin ? `absorption: the desk reads the selected market only (${readingCoin || "none"})` : "absorption: waiting for the desk's first reading of this market";
  const signals = useMemo<ChartSignals | undefined>(
    () => (analysis.absorption || analysis.oiProfile || analysis.whaleVwap ? { absorption: analysis.absorption, absorptions: ownAbsorptions ? absorptionLog.list : NO_ABSORPTIONS, absorptionNote, oi: analysis.oiProfile, whale: analysis.whaleVwap, whaleUsd } : undefined),
    [analysis.absorption, analysis.oiProfile, analysis.whaleVwap, ownAbsorptions, absorptionLog.list, absorptionNote, whaleUsd],
  );
  // the info line (funding and its countdown, volume, spread) is in the header of the chart the pointer worked on last
  const activeChart = activeChartCell.use();
  // the strip over the new desk says all of it about the desk's market; a chart of another market, or in a window of its own, has no other place for it
  const deskCoin = useStore((s) => s.state?.selected.coin ?? "");
  const inMarketStrip = desk.shell === "modes" && !props.popout && coin === deskCoin;
  const [footprint, setFootprint] = useState<FootSnapshot | null>(null);
  const recording = useStore((s) => (s.state?.recording ? s.state.recording.on : null));
  const view = useRef<ChartView | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  // a line dropped at a new price while 1-click is locked: it asks first, and the chart waits for the answer
  const [moveAsked, setMoveAsked] = useState<{ move: LevelMove; px: number; from: number; resolve: (px: number) => void; reject: (error: Error) => void } | null>(null);
  const moveLine = (move: LevelMove, px: number, from: number): Promise<number> => {
    if (replay) return moveReplayLine(replay.slot, move, px);
    // the lines of a Bar Replay are paper; everything else is an order of the exchange, and 1-click says whether it is sent without asking
    if (getSnapshot().state?.one_click) return moveLevel(coin, move, px, from);
    return new Promise<number>((resolve, reject) => setMoveAsked({ move, px, from, resolve, reject }));
  };
  // the scripts of this chart, run on its market and timeframe, and the trades of a backtest shown on it
  const { layers, scripts } = useChartScripts(chartIndex, coin, interval, props.live ?? props.items, name, spread);
  // a backtest's trades on the chart are KERF Script's (a Labs module): none is drawn while the switch is off
  const labs = useLabs();
  const shownTradesNow = tradesOnChartCell.use();
  const shownTrades = labs ? shownTradesNow : null;
  const firstT = props.items[0]?.t;
  const lastT = props.items[props.items.length - 1]?.t;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const trades = useMemo(() => tradeMarksFor(shownTrades, chartIndex, coin, interval, props.items), [shownTrades, chartIndex, coin, interval, props.items.length, firstT, lastT]);
  const spreadSig = spread ? spreadKey(coin, spread) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => registerChart(chartIndex, { coin, interval, spread }), [chartIndex, coin, interval, spreadSig]);
  // a spread chart has the Z-Score of its closes in a pane under the candles, like a script's
  const zLayerNow = useMemo(() => (spread ? zLayer(props.items, spread.z) : null), [spread, props.items]);
  const allLayers = useMemo(() => (zLayerNow ? [...layers, zLayerNow] : layers), [layers, zLayerNow]);
  // the drawings of this chart: its list and the one selected, told by the chart; the looks, risk and alerts they take from the page
  const [drawState, setDrawState] = useState<{ list: readonly Drawing[]; selected: string | null }>({ list: [], selected: null });
  const bookText = drawStylesPref.use();
  const book: StyleBook = useMemo(() => parseBook(bookText), [bookText]);
  const riskText = rrRiskPref.use();
  const risk = useMemo(() => parseRiskPref(riskText), [riskText]);
  const priceAlerts = useStore((s) => s.state?.price_alerts);
  const bells = useMemo(() => bellsOf(drawState.list, priceAlerts), [drawState.list, priceAlerts]);
  const selectedDrawing = drawState.selected ? (drawState.list.find((drawing) => drawing.id === drawState.selected) ?? null) : null;
  const box = selectedDrawing && isRiskKind(selectedDrawing.kind) ? selectedDrawing : null;
  const plans = useBoxPlans(box, coin, !replay && !spread && !isSpot);
  const captions = useMemo(() => captionsFor(box, plans.numbers), [box, plans.numbers]);
  const draws = useMemo(() => ({ styles: book, bells, captions, risk }), [book, bells, captions, risk]);
  const [removing, setRemoving] = useState<Drawing | null>(null);
  const [fibFor, setFibFor] = useState<Drawing | null>(null);
  // a drawing that set alerts asks whether they go with it
  const requestRemove = (id: string) => {
    const drawing = view.current?.drawingById(id);
    if (!drawing) return;
    if (alertsOnDesk(drawing).length > 0) setRemoving(drawing);
    else view.current?.removeDrawingById(id);
  };
  // a spread has no order book to trade and no price to alert on: its pair's entry is the one line it carries
  const pairs = useStore((s) => s.state?.pairs);
  const pair = spread ? openPairOf(pairs, coin, spread.legB) : undefined;
  const pairEntry = pair && spread ? pairEntryLevel(pair, spread) : null;
  const pairId = pair?.id;
  const pairLong = pair?.config.long_spread;
  const pairLevels = useMemo<ChartLevel[]>(() => (pairEntry != null ? [{ px: pairEntry, label: `${pairLong ? "LONG" : "SHORT"} PAIR ENTRY #${pairId}`, tone: "entry" }] : []), [pairEntry, pairId, pairLong]);
  const nameB = useStore((s) => (spread ? s.marketByCoin.get(spread.legB)?.name : undefined)) || spread?.legB || "";
  const spreadLabel = spread ? spreadName(name, nameB, spread) : name;
  // a replay that starts over (a new start, new bars) shows the right edge of its candles
  const epoch = replay?.epoch;
  useEffect(() => {
    if (epoch !== undefined) view.current?.api().timeScale().scrollToRealTime();
  }, [epoch]);
  // each script that has a pane of its own takes one under the candles; a pop-out gives the room to them
  const scriptPanes = belowPaneCount(allLayers) * PANE_PX;
  const mode = cockpitPref.use();
  const dockBase = chartBasePx(mode, typeof window === "undefined" ? 800 : window.innerHeight);
  const fitted = props.fit === true && props.height !== undefined;
  const lean = useDesk().shell === "modes";
  // what stands under a chart of the new desk scrolls inside itself, the chart does not
  const under = fitted && lean ? "min-h-0 overflow-y-auto" : "contents";
  // the footprint table under the chart has its share of the room
  const tableReserve = fitted && !replay && analysisChoice.footTable ? FOOT_TABLE_PX : 0;
  // so has the panel of the selected drawing, which stands under the chart. Inside a box as tall as the chart alone it was under the box's fold: out of
  // sight until the box was scrolled, and then the top of the candles (with the buttons of the boxes there) was cut instead
  const panelOpen = Boolean(selectedDrawing && view.current && !spread);
  // a chart that is as tall as its room keeps every px of it for the candles: the panel of a drawing floats over the lower edge of the chart, as a compact
  // bar. The one exception is an R:R box, whose panel (the sizing, the targets, EXECUTE) is the form of an order: it stands under the chart and takes its room
  const floating = props.popout === true || (fitted && !(selectedDrawing && isRiskKind(selectedDrawing.kind)));
  const [panelBox, panelPx] = useWholeHeight<HTMLDivElement>();
  const panelReserve = fitted && !floating && panelOpen ? panelPx : 0;
  const tellsRoom = chartIndex === 0 && fitted && !props.popout;
  useLayoutEffect(() => {
    if (!tellsRoom) return;
    drawPanelRoom.set(panelReserve);
    return () => drawPanelRoom.set(0);
  }, [tellsRoom, panelReserve]);
  // an R:R box on the chart of the classic layout asks for room (a chart of the workspace is as tall as its panel, and a pop-out as its window)
  const hasRiskBox = drawState.list.some((drawing) => isRiskKind(drawing.kind));
  useLayoutEffect(() => {
    if (!tellsRoom) return;
    riskBoxOnChart.set(hasRiskBox);
    return () => riskBoxOnChart.set(false);
  }, [tellsRoom, hasRiskBox]);
  const base = props.popout ? Math.max(120, (props.height ?? CANDLE_HEIGHT) - scriptPanes) : Math.max(props.height ?? dockBase, hasRiskBox && !fitted ? RR_BOX_MIN_PX : 0);
  // a chart of the workspace is exactly as tall as its room: the panes under the candles come out of it (never under
  // what the candles and those panes need to be read, where the box scrolls instead)
  const height = fitted && lean ? Math.max(LEAN_MIN_PX, (props.height as number) - tableReserve - panelReserve) : fitted ? Math.max((props.floor ?? FIT_MIN_PX) + underPanes(studies, spread ? NO_FLOW : flow, analysis) + scriptPanes, (props.height as number) - tableReserve - panelReserve) : chartHeight(base, studies, spread ? NO_FLOW : flow, analysis) + scriptPanes;

  // EXECUTE on an R:R box: the same route and guards as the panel under the chart
  const boxBlocked = replay ? "Replay has its own R:R tool: this box is a drawing here" : isSpot ? "a spot pair has no stop on the exchange and no risk sizing: the box is a drawing here" : null;
  const boxRun = useBoxExecute({ coin, name, szDecimals: szd, pxMax: pxMaxDecimals ?? 6, spot: isSpot, replay: Boolean(replay), view, last: () => props.items[props.items.length - 1]?.c ?? 0 });

  const onMenu = (request: MenuRequest) => {
    // a spread has no price to trade or alert on
    if (spread) return;
    if (replay?.run && replay.data) {
      // a replaying chart's menu is the Replay Paper's: nothing in it reaches the desk's order forms or the exchange
      const pxText = pxAlone(fmtTickPx(request.px, szd, pxMaxDecimals ?? 6), quoteOf(coin));
      const rows: MenuRow[] = paperMenu(replay.run.account, request.px, pxText, replay.data.bars[replay.run.cursor].c);
      if (request.drawing) rows.unshift({ action: "drawing-remove", label: "Delete this drawing", detail: null, enabled: true, why: null });
      setMenu({ request, items: rows, px: request.px, pxText, coin, oneClick: false, usd: 0, last: 0, replay: true });
      return;
    }
    const snapshot = getSnapshot();
    const last = props.items[props.items.length - 1]?.c ?? 0;
    const { bid, ask } = bestOf(coin);
    const px = request.px;
    const pxText = pxAlone(fmtTickPx(px, szd, pxMaxDecimals ?? 6), quoteOf(coin));
    const input: MenuInput = {
      px,
      pxText,
      last,
      bestBid: bid,
      bestAsk: ask,
      oneClick: snapshot.state?.one_click ?? false,
      quickUsd: oneClickUsd(),
      stale: snapshot.link !== "open" ? "no connection to the local KERF engine" : snapshot.state?.stale?.[coin],
      drawing: request.drawing
        ? {
            id: request.drawing.id,
            kind: request.drawing.kind,
            px: request.drawing.a.px,
            pxText: pxAlone(fmtTickPx(request.drawing.a.px, szd, pxMaxDecimals ?? 6), quoteOf(coin)),
            extend: request.drawing.extend,
            linked: alertsOnDesk(request.drawing).length,
          }
        : null,
      alert: request.alertId != null ? { id: request.alertId } : null,
      nav: { crosshair: chartPrefs().crosshair, magnet: chartPrefs().magnet },
    };
    const items = menuItems(input);
    setMenu({ request, items: props.popout ? popoutItems(items, input.oneClick) : items, px, pxText, coin, oneClick: input.oneClick, usd: input.quickUsd, last });
  };

  // Shift+Click: the order at the clicked price, with the Smart Maker form's size; the menu's refusals and its 1-click rule
  const shiftContext = (px: number, stop: boolean): ShiftContext => {
    const snapshot = getSnapshot();
    const { bid, ask } = bestOf(coin);
    return {
      px,
      pxText: pxAlone(fmtTickPx(px, szd, pxMaxDecimals ?? 6), quoteOf(coin)),
      last: props.items[props.items.length - 1]?.c ?? 0,
      bestBid: bid,
      bestAsk: ask,
      stop,
      oneClick: snapshot.state?.one_click ?? false,
      sizeUsd: sizeUsdOf(snapshot.makerForm, snapshot.mids[coin]),
      risk: isRiskMode(snapshot.makerForm.sizing) ? sizeText(snapshot.makerForm, name) : null,
      stopPx: typedPrice(snapshot.makerForm.stop),
      stale: snapshot.link !== "open" ? "no connection to the local KERF engine" : snapshot.state?.stale?.[coin],
      replay: Boolean(replay),
      spread: Boolean(spread),
      popout: Boolean(props.popout),
      formReady: popoutForm.get() !== false,
      reduceOnly: onlyReduces(coin),
    };
  };
  const ghostFor = (px: number, stop: boolean) => {
    // a replaying chart and a spread have their own ways: no line follows the pointer there
    if (replay || spread) return null;
    const plan = shiftPlan(shiftContext(px, stop));
    // a hard Tilt Guard lock holds the entries that would be sent: the line says so instead of promising an order
    const lock = plan.ok && plan.send ? lockNow({ coin, isBuy: plan.side === "buy", spot: marketIsSpot(getSnapshot().marketByCoin.get(coin)), size: px > 0 && plan.usd !== null ? plan.usd / px : null }) : null;
    if (lock) return { text: lock.label, ok: false, side: plan.ok ? plan.side : ("buy" as const), stop };
    return plan.ok ? { text: plan.text, ok: true, side: plan.side, stop: plan.type === "stop" } : { text: plan.reason, ok: false, side: "buy" as const, stop };
  };
  const shiftOrder = async (px: number, stop: boolean) => {
    const context = shiftContext(px, stop);
    const plan = shiftPlan(context);
    if (!plan.ok) {
      toast(`Shift+Click not sent: ${plan.reason}`, "warn");
      return;
    }
    const buy = plan.side === "buy";
    const markets = getSnapshot().marketByCoin;
    const plain = pxPlain(context.pxText);
    // a hard Tilt Guard lock refuses new entries: nothing is sent while it runs (a form that only opens is no order)
    const lock = plan.send ? lockNow({ coin, isBuy: buy, spot: marketIsSpot(markets.get(coin)), size: px > 0 && plan.usd !== null ? plan.usd / px : null }) : null;
    if (lock) {
      toast(`Shift+Click not sent: ${lock.reason}`, "warn");
      return;
    }
    try {
      // a size by risk: the core says what it is worth at this price before the order leaves, and the order belongs to this press (U-24, U-27)
      const sized = (send: (usd: number, by?: Press) => Promise<unknown>) =>
        plan.usd !== null ? send(plan.usd) : onThisPress(async (by) => send(await riskNotionalAt(coin, buy, px, plan.type === "limit"), by));
      if (plan.type === "limit" && plan.send) {
        let usd = plan.usd;
        await sized(async (dollars, by) => {
          usd = dollars;
          const note = await sendOneClick(coin, buy, px, dollars, by);
          orderToast(oneClickPlaced(buy, dollars, coin, markets, context.pxText) + note);
        }).catch((error: Error) => toastError(`Shift+Click ${buy ? "BUY" : "SELL"} ${usd === null ? context.risk : fmtSizeUsd(usd)} @ ${context.pxText} not placed`, error));
      } else if (plan.type === "limit") {
        // the menu's own way without 1-click: a field that waits for a price takes it, else the Smart Maker form opens with it
        const label = sendPrice(plain, coin);
        if (label) {
          toast(`${context.pxText} -> ${label}`, "info");
          return;
        }
        openMaker(coin, buy, "maker");
        if (!(await whenTicketOn(coin))) {
          toast(`The order form did not come to ${name}: ${context.pxText} is not set`, "warn");
          return;
        }
        setMakerForm({ entryPx: plain });
        toast(`${buy ? "BUY" : "SELL"} limit at ${context.pxText}: the Smart Maker form has it as its entry price (1-click is locked)`, "info");
      } else if (plan.send) {
        // a stop entry with the Breakout form's own defaults, sized by the Smart Maker form
        const market = markets.get(coin);
        await sized(async (dollars, by) => {
          const form = { ...DEFAULT_ENTRY_FORM, isBuy: buy, level: plain, levelFor: coin, usd: plan.usd === null ? dollars.toFixed(2) : String(dollars) };
          const entry = { coin, spot: marketIsSpot(market), price: context.last, stop: null };
          const body = entryRequest(form, entry);
          if (!body) {
            toast(`Shift+Alt+Click not sent: ${entryBlocked(form, entry) ?? "the entry cannot be sent"}`, "warn");
            return;
          }
          const started = await post<Parameters<typeof entryArmedText>[0]>("/api/entry/start", body, undefined, by);
          toast(entryArmedText(started, name, form.style), "ok");
        });
      } else {
        openMaker(coin, buy, "entry");
        setEntryLevel(coin, plain, buy);
        toast(`Breakout entry form: ${buy ? "buy above" : "sell below"} ${context.pxText} (1-click is locked)`, "info");
      }
    } catch (error) {
      toastError("Shift+Click failed", error);
    }
  };

  const run = async (menuState: MenuState, item: MenuRow) => {
    setMenu(null);
    // the market, the price and what a press does are the menu's, from when it was opened
    const { request, px, pxText, coin } = menuState;
    if (menuState.replay) {
      if (item.action === "drawing-remove" && request.drawing) view.current?.removeDrawingById(request.drawing.id);
      else if (replay) runPaperMenu(replay.slot, item.action, px);
      return;
    }
    const snapshot = getSnapshot();
    const markets = snapshot.marketByCoin;
    const side = item.action === "buy";
    try {
      if (item.action === "buy" || item.action === "sell") {
        if (menuState.oneClick) {
          const usd = menuState.usd;
          if (!snapshot.state?.one_click) {
            toast("1-click not sent: it has been locked since the menu was opened", "warn");
            return;
          }
          const lock = lockNow({ coin, isBuy: side, spot: marketIsSpot(markets.get(coin)), size: px > 0 ? usd / px : null });
          if (lock) {
            toast(`1-click not sent: ${lock.reason}`, "warn");
            return;
          }
          await sendOneClick(coin, side, px, usd).then(
            (note) => orderToast(oneClickPlaced(side, usd, coin, markets, pxText) + note),
            (error: Error) => toastError(`1-click ${side ? "BUY" : "SELL"} ${fmtSizeUsd(usd)} @ ${pxText} not placed`, error),
          );
          return;
        }
        // the book's rule for a clicked price: a field that waits for one takes it
        const label = sendPrice(pxPlain(pxText), coin);
        if (label) {
          toast(`${pxText} -> ${label}`, "info");
          return;
        }
        openMaker(coin, side, "maker");
        if (!(await whenTicketOn(coin))) {
          toast(`The order form did not come to ${markets.get(coin)?.name || coin}: ${pxText} is not set`, "warn");
          return;
        }
        setMakerForm({ entryPx: pxPlain(pxText) });
        toast(`${side ? "BUY" : "SELL"} limit at ${pxText}: the Smart Maker form has it as its entry price`, "info");
      } else if (item.action === "breakout") {
        const buy = px > menuState.last;
        openMaker(coin, buy, "entry");
        setEntryLevel(coin, pxPlain(pxText), buy);
        toast(`Breakout entry form: ${buy ? "buy above" : "sell below"} ${pxText}`, "info");
      } else if (item.action === "line-alert" && request.drawing && view.current) {
        await setDrawingAlerts(view.current, request.drawing.id, coin, drawingName(request.drawing.kind), {});
      } else if (item.action.startsWith("drawing-alert-") && request.drawing && view.current) {
        const what = item.action.slice("drawing-alert-".length);
        if (what === "levels") setFibFor(request.drawing);
        else await setDrawingAlerts(view.current, request.drawing.id, coin, drawingName(request.drawing.kind), what === "exit" ? { on: "exit" } : { on: "enter" });
      } else if (item.action === "drawing-alerts-clear" && request.drawing && view.current) {
        await clearDrawingAlerts(view.current, request.drawing.id);
      } else if (item.action === "alert") {
        await post("/api/alerts", { coin, px }).then(
          () => toast(`Alert set: ${markets.get(coin)?.name || coin} at ${pxText}`, "ok"),
          (error: Error) => toastError(`Alert at ${pxText} not set`, error),
        );
      } else if (item.action === "crosshair" || item.action === "magnet") {
        view.current?.command(item.action);
      } else if (item.action === "tips") {
        showChartTips();
      } else if (item.action === "alert-remove" && request.alertId != null) {
        await post("/api/alerts/remove", { id: request.alertId }).catch((error: Error) => toastError("Alert not removed", error));
      } else if (item.action === "drawing-remove" && request.drawing) {
        requestRemove(request.drawing.id);
      }
    } catch (error) {
      toastError("Chart action failed", error);
    }
  };

  const panel =
    selectedDrawing && view.current && !spread ? (
      <DrawingPanel
        key={selectedDrawing.id}
        drawing={selectedDrawing}
        host={view.current}
        book={book}
        coin={coin}
        name={name}
        szDecimals={szd}
        pxMax={pxMaxDecimals ?? 6}
        last={props.items[props.items.length - 1]?.c ?? 0}
        alertsOff={replay ? "a replaying chart has no alerts" : null}
        plans={plans}
        spot={isSpot}
        replay={replay !== null}
        alerts={priceAlerts}
        onDelete={(drawing) => requestRemove(drawing.id)}
        onLevels={setFibFor}
        overlay={floating}
      />
    ) : null;

  return (
    <>
      <ReplayFrame session={replay}>
      <CandleChart
        apiRef={view}
        candles={props.items}
        interval={interval}
        szDecimals={spread ? 0 : szd}
        pxMaxDecimals={spread ? 8 : pxMaxDecimals}
        levels={replay ? replayLines : spread ? pairLevels : levels}
        marks={replay || spread ? NO_MARKS : marks}
        height={height}
        note={props.note}
        indicators={indicators}
        studies={studies}
        flow={spread ? NO_FLOW : flow}
        recording={recording}
        tool={spread ? null : tool}
        name={spread ? spreadLabel : name}
        market={spread ? spreadKey(coin, spread) : coin}
        onMove={moveLine}
        ghost={(px, stop) => ghostFor(px, stop)}
        onOrder={(px, stop) => void shiftOrder(px, stop)}
        onMenu={onMenu}
        pick={replay?.pick ? replay.pick.kind : null}
        onPick={(picked) => replay && onPicked(replay.slot, picked)}
        onToolDone={() => toolCell.set(null)}
        analysis={analysis}
        overlays={replay || spread ? undefined : overlaySettings}
        feedsOn={feedsOn}
        onWhale={setWhale}
        riskBlocked={boxBlocked}
        onBoxAction={(id) => void boxRun.execute(id)}
        magnets={magnets}
        magnetsNote={magnetsOn ? (magnetNote(magnetStateNow) ?? undefined) : undefined}
        signals={signals}
        micro={replay || spread || !flowShown ? undefined : micro}
        analysisTool={spread ? null : analysisTool}
        onAnalysisToolDone={() => analysisToolCell.set(null)}
        spot={spread ? false : isSpot}
        spotPair={spread ? null : spotPair}
        spotPairName={spread ? "" : spotPairName}
        funding={spread ? null : funding}
        onFootprint={setFootprint}
        onRemoveAlert={(id) => void post("/api/alerts/remove", { id }).catch((error: Error) => toastError("Alert not removed", error))}
        scripts={replay ? undefined : allLayers}
        trades={replay ? undefined : trades}
        onActive={() => activeChartCell.set(chartIndex)}
        overlay={!replay && scripts.length > 0 && <ScriptLegend chart={chartIndex} scripts={scripts} layers={layers} />}
        entryBar={hasPosition && !replay && !spread && !isSpot ? <PositionQuick coin={coin} /> : undefined}
        info={!replay && !spread && activeChart === chartIndex && !inMarketStrip ? (room) => <ChartInfo coin={coin} room={room} /> : undefined}
        draws={draws}
        onDrawings={(list, selected) => setDrawState({ list, selected })}
        onDeleteDrawing={requestRemove}
      />
      {floating && panel}
      </ReplayFrame>
      {/* measured: the chart above gives it its room (a box for each drawing, so that the measure is taken before the first paint of its panel) */}
      {!floating && panel && (
        <div className={under}>
          <div key={drawState.selected ?? ""} ref={panelBox} className="flow-root" data-draw-panel-room>
            {panel}
          </div>
        </div>
      )}
      {!replay && analysisChoice.footTable && (
        <div className={under}>
          <FootprintTable snapshot={footprint} footprint={flow.footprint} recording={recording} />
        </div>
      )}
      {fibFor && view.current && (
        <FibAlertDialog
          drawing={fibFor}
          szDecimals={szd}
          pxMax={pxMaxDecimals ?? 6}
          onSet={async (ratios) => {
            const outcome = await setDrawingAlerts(view.current as ChartView, fibFor.id, coin, drawingName(fibFor.kind), { ratios });
            if (outcome.made === 0) throw new Error(outcome.refused.join(" · ") || "No alert was set.");
          }}
          onClose={() => setFibFor(null)}
        />
      )}
      {removing && (
        <RemoveDrawingDialog
          drawing={removing}
          count={alertsOnDesk(removing).length}
          onRemove={async (withAlerts) => {
            if (withAlerts) await removeAlertIds(alertsOnDesk(removing));
            view.current?.removeDrawingById(removing.id);
          }}
          onClose={() => setRemoving(null)}
        />
      )}
      {menu &&<ChartMenu menu={menu} onPick={(item) => void run(menu, item)} onClose={() => setMenu(null)} />}
      {moveAsked && <MoveDialog coin={coin} name={name} ask={moveAsked} last={props.items[props.items.length - 1]?.c ?? 0} szDecimals={szd} pxMax={pxMaxDecimals ?? 6} onClose={() => setMoveAsked(null)} />}
      {whale && <WhaleCard address={whale} coin={coin} onClose={() => setWhale(null)} onOpen={setWhale} />}
      {boxRun.dialog}
    </>
  );
}

/** The question a dragged line asks while 1-click is locked: the move and the numbers the plate showed. No sends nothing; Yes sends the move as a drag with 1-click would. */
function MoveDialog(props: { coin: string; name: string; ask: { move: LevelMove; px: number; from: number; resolve: (px: number) => void; reject: (error: Error) => void }; last: number; szDecimals: number; pxMax: number; onClose: () => void }) {
  const { ask } = props;
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const market = useStore((s) => s.marketByCoin.get(props.coin));
  const hello = useStore((s) => s.hello);
  const fees = exitFeesOf(market, hello);
  const asked = moveAsk(ask.move, props.name, ask.from, ask.px, props.last, { px: (value) => pxAlone(fmtTickPx(value, props.szDecimals, props.pxMax)), sz: (value) => value.toFixed(props.szDecimals), fees });
  return (
    <ConfirmDialog
      order
      title={asked.title}
      confirmLabel="Move"
      onClose={() => {
        // a No (or Esc) after nothing was sent: the chart takes the line back without a word
        ask.reject(moveCanceled());
        props.onClose();
      }}
      onConfirm={async () => {
        ask.resolve(await moveLevel(props.coin, ask.move, ask.px, ask.from));
      }}
    >
      <p data-move-ask>{asked.sentence}</p>
      {asked.readings.length > 0 && (
        <p className="num text-fg-faint" data-move-readings>
          {asked.readings.join(" · ")}
        </p>
      )}
      <p className="text-fg-faint">1-click is locked, so a move asks first. Unlock 1-click in the order book header to move lines without asking.</p>
      <ExecNote paper={paper} />
    </ConfirmDialog>
  );
}

/**
 * What a chart without candles says, whichever feed loads them: the desk's own stream, a further chart's connection (both come
 * as `feed`), a spread's bars or a replay's. Loading, no trades (the answer came and holds none: the market and the network are
 * named), or the reason with Retry. A chart with candles says nothing.
 */
function useChartNote(input: { coin: string; interval: CandleInterval; count: number; feed: FeedWait & { refusal?: string }; retry: () => void; spread: SpreadConfig | null; spreadBars: ReturnType<typeof useSpreadCandles>; replay: ReplaySession | null }): ChartNote | null {
  const { coin, interval, spread, spreadBars, replay } = input;
  const name = useStore((s) => s.marketByCoin.get(coin)?.name) || coin;
  const network = networkName(useStore((s) => s.hello?.network));
  const own = useChartLoad({ key: `${coin}|${interval}`, count: input.count, name, ...input.feed });
  // the history is asked for again by the chart itself, also under the candles of the core before
  const again = useAutoRetry({ key: `${coin}|${interval}`, ...input.feed }, input.retry);
  // a spread's bars come from the desk's own answer: the answer, a refusal, or nothing yet
  const bars = useChartLoad({ key: `${coin}|${interval}|spread`, count: spreadBars.items.length, history: spreadBars.error ? "failed" : spreadBars.answered ? "ready" : "loading", why: spreadBars.error, asked: spreadBars.asked, name: "this spread" });
  if (replay) {
    // a replay reads its bars once, on request: it says how many, and a refusal (too few bars included) can be asked again
    if (replay.status === "error") return { kind: "error", text: sentence(replay.error), retry: () => reloadReplay(replay.slot) };
    return replay.shown.length === 0 && replay.status === "loading" ? { kind: "loading", text: sentence(replayChartNote(replay) ?? "") } : null;
  }
  if (spread) return chartNote(bars, { name: "this spread", loading: "Loading the bars of the spread…", empty: "No bars of this spread in this window.", retry: spreadBars.retry });
  return chartNote(own, { name, network, retry: input.retry, goes: input.feed.goes, again });
}

/** The chart that follows the selected market (or the pair's leg A), on the desk's own candle stream. */
function PrimaryChart(props: { coin: string; interval: CandleInterval; height?: number; popout?: boolean; fit?: boolean; floor?: number; /** the chart of the dock this is, where it can be replayed */ slot?: number }) {
  const feed = useStore((s) => s.candles);
  // a refusal keeps the market and interval it answered: a late one for the chart before is not this one's
  const [error, setError] = useState<WatchError | null>(null);
  useEffect(() => {
    const coin = props.coin;
    const interval = props.interval;
    if (!coin) return;
    setError(null);
    watchCandles(coin, interval).catch((e: Error) => setError({ coin, interval, message: e.message }));
    return () => {
      watchCandles(null, interval).catch(() => {});
    };
  }, [props.coin, props.interval]);
  // a chart of the dock can show a spread of its market and another one; the pop-out and the Pairs tab's chart show the market
  const chosen = useSpreadConfig(props.slot ?? 0);
  const spread = props.slot !== undefined && !props.popout ? chosen : null;
  const spreadBars = useSpreadCandles(props.coin, props.interval, spread);
  // what the feed holds is the chart's own only when it is this market and interval: the one before is never shown (nor what it said of its history)
  const own = feed.coin === props.coin && feed.interval === props.interval;
  const items = own ? shown(feed) : [];
  const replay = useReplaySlot(spread ? undefined : props.slot, props.coin, props.interval);
  const retry = () => {
    const { coin, interval } = props;
    setError(null);
    retryCandles(coin, interval).catch((e: Error) => setError({ coin, interval, message: e.message }));
  };
  const note = useChartNote({ coin: props.coin, interval: props.interval, count: items.length, feed: { refusal: watchProblem(error, props.coin, props.interval), history: own ? feed.history : undefined, why: own ? feed.why : undefined, asked: own ? feed.asked : undefined, goes: own ? feed.goes : undefined }, retry, spread, spreadBars, replay });
  return (
    <>
      {replay && <ReplayBar session={replay} />}
      <ChartBody coin={props.coin} interval={props.interval} items={spread ? spreadBars.items : replay ? replay.shown : items} live={spread ? spreadBars.items : items} replay={replay} note={note} height={props.height} popout={props.popout} fit={props.fit} spread={spread} floor={props.floor} />
      {replay && <ReplayPaper session={replay} />}
    </>
  );
}

/** A further chart: its candles come over a connection of its own. */
function SideChart(props: { coin: string; interval: CandleInterval; height?: number; fit?: boolean; floor?: number; chart: number }) {
  const spread = useSpreadConfig(props.chart);
  // a chart of a spread asks the desk for the bars of the two markets, not for the candles of one
  const { items, error, history, why, asked, goes, retry } = useSideCandles(spread ? "" : props.coin, props.interval);
  const spreadBars = useSpreadCandles(props.coin, props.interval, spread);
  const replay = useReplaySlot(spread ? undefined : props.chart, props.coin, props.interval);
  const note = useChartNote({ coin: props.coin, interval: props.interval, count: items.length, feed: { refusal: error, history, why, asked, goes }, retry, spread, spreadBars, replay });
  return (
    <>
      {replay && <ReplayBar session={replay} />}
      <ChartBody coin={props.coin} interval={props.interval} items={spread ? spreadBars.items : replay ? replay.shown : items} live={spread ? spreadBars.items : items} replay={replay} note={note} height={props.height} fit={props.fit} chart={props.chart} spread={spread} floor={props.floor} />
      {replay && <ReplayPaper session={replay} />}
    </>
  );
}

/** One chart of the pair's leg A: the same controls, one chart. */
export function CandlePane(props: { coin: string; interval: CandleInterval; height?: number }) {
  return (
    <div>
      <ChartTools layout={false} />
      <PrimaryChart coin={props.coin} interval={props.interval} height={props.height} />
    </div>
  );
}

export const TOOL_HINT: Record<DrawingKind, string> = {
  hline: "click the price for the line (Shift+click a candle for a ray from it)",
  trend: "click the two ends of the line",
  rect: "click two opposite corners",
  measure: "click the start and the end of the move",
  channel: "click the two ends of a line, then a point for its parallel",
  note: "click where the note goes, then type its text",
  fib: "click where the move starts and where it ends",
  fibext: "click the start and the end of a move, then where the next one starts",
  long: "press at the entry and drag to the stop (a stop above makes a short), or click for a box sized by the candles",
  short: "click the entry of the short",
};

/** The six tools of the toolbar's own row, in the order they stand; the anchored VWAP is an analysis tool, the others are drawings. */
const MAIN_TOOLS: readonly (DrawingKind | "avwap")[] = ["hline", "trend", "rect", "avwap", "measure", "long"];

/** The tools that are not one of the six, under the More menu: the drawings first, then the fixed range profile. */
function MoreTools(props: { tool: DrawingKind | null }) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const analysis = analysisToolCell.use();
  const extras = DRAWING_KINDS.filter((drawing) => !drawing.main);
  const armed = (props.tool !== null && extras.some((drawing) => drawing.kind === props.tool)) || analysis === "frvp";
  return (
    <>
      <button ref={setAnchor} type="button" aria-haspopup="menu" aria-expanded={open} data-strip-more title="More tools: channel, note, Fibonacci retracement and extension, a short R:R box, the fixed range volume profile" className={cx("btn btn-sm px-1.5", (open || armed) && "border-ink-500 text-fg")} onClick={() => setOpen((was) => !was)}>
        More ▾
      </button>
      {open && anchor && (
        <ChartPopover anchor={anchor} name="More tools" onClose={() => setOpen(false)} width={196}>
          <div role="menu" aria-label="More tools" className="-mx-3 -my-2 py-1" data-more-menu>
            {extras.map((drawing) => {
              const on = props.tool === drawing.kind;
              return (
                <button
                  key={drawing.kind}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={on}
                  data-draw-tool={drawing.kind}
                  title={drawing.title}
                  className={cx(MENU_ITEM, "items-center gap-2")}
                  onClick={() => {
                    analysisToolCell.set(null);
                    toolCell.set(on ? null : drawing.kind);
                    setOpen(false);
                  }}
                >
                  <span className={cx("num inline-block w-3 text-center", on ? "text-accent" : "text-ink-500")} aria-hidden="true">
                    {on ? "✓" : "·"}
                  </span>
                  <span>{drawing.kind === "fib" ? "Fib retracement" : drawing.kind === "fibext" ? "Fib extension" : drawing.kind === "short" ? "Short R:R box" : drawing.label.replace(/^\S+ /, "")}</span>
                </button>
              );
            })}
            <AnalysisToolButton
              tool="frvp"
              menu
              label="Fixed range volume profile"
              onChoose={() => {
                toolCell.set(null);
                setOpen(false);
              }}
            />
          </div>
        </ChartPopover>
      )}
    </>
  );
}

/** How many charts stand side by side. */
const CHART_COUNTS: { value: "1" | "2" | "4"; label: string; title: string }[] = [
  { value: "1", label: "1", title: "one chart" },
  { value: "2", label: "2", title: "two charts: the first follows the selected market, the second has a market and timeframe of its own" },
  { value: "4", label: "4", title: "four charts: the first follows the selected market, the others have a market and timeframe of their own" },
];

/** What the desk's recording has written, in a tooltip. */
const recordingTitle = (recording: { on: boolean; dir: string; written: number; dropped: number }): string => recording.on ? `recording to ${recording.dir}: ${recording.written.toLocaleString("en-US")} records written, ${recording.dropped.toLocaleString("en-US")} dropped` : "the desk is not recording market data";

/** The controls under the header: the six tools, the overlays and panes, the order-flow views, the Studies menu and the number of charts. */
export function ChartTools(props: { layout?: boolean; pop?: PopRequest | null; /** one chart: its Bar Replay switch is here (with several, each chart's header has its own) */ replay?: { coin: string; interval: CandleInterval }; /** one chart: its link chip is here too */ link?: { panel: LinkPanel; coin: string }; /** `false`: the drawing tools are not here (the panel's row has them in its Draw menu) */ draw?: boolean; /** laid out as labelled rows, the way the Tools panel over a workspace chart shows them */ stack?: boolean }) {
  const popKey = useKeyTip("pop_out_chart");
  const flow = useFlow();
  const tool = toolCell.use();
  const analysisTool = analysisToolCell.use();
  const layout = chartLayoutPref.use();
  const recording = useStore((s) => (s.state?.recording ? s.state.recording : null));
  const labs = useLabs();
  const spread = useSpreadConfig(0);
  const labsOrSpread = labs || spread !== null;
  const armedHint = analysisTool ? ANALYSIS_TOOLS.find((item) => item.tool === analysisTool)?.hint : tool ? TOOL_HINT[tool] : null;
  const stack = props.stack === true;
  if (useDesk().shell === "modes" && stack)
    return (
      <ToolsCard
        recording={recording ? <span title={recordingTitle(recording)}>{recording.on ? "Recording on" : "Recording off"}</span> : undefined}
        studies={<StudiesButton footprint={flow.footprint} />}
        compare={props.replay && labsOrSpread ? <SpreadToggle index={0} coin={props.replay.coin} /> : null}
        replay={props.replay ? <ReplayToggle slot={0} coin={props.replay.coin} interval={props.replay.interval} /> : null}
        charts={
          props.layout !== false ? (
            <MiniSeg
              value={layout}
              onChange={(next) => chartLayoutPref.set(next)}
              options={CHART_COUNTS}
            />
          ) : null
        }
        window={
          <>
            {props.link && <LinkChip panel={props.link.panel} coin={props.link.coin} labeled />}
            <SyncToggle />
            <OpenInTv />
            {props.pop !== undefined && <PopButton request={props.pop} why="no market selected" title={`Pop out the main chart in a window of its own${popKey}`} />}
          </>
        }
      />
    );
  return (
    <div
      className={cx(stack ? "flex flex-col items-start gap-2 px-3 text-caption [&>*]:!ml-0 [&>*]:flex-wrap [&>*>.label:first-child]:w-[76px] [&>*>.label:first-child]:shrink-0" : "flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-1 text-read")}
      data-chart-tools
      data-chart-tools-stack={stack ? "" : undefined}
    >
      {props.draw !== false && (
      <span className="flex items-center gap-1.5" data-draw-group="draw" data-tools-once>
        <span className="label" title="The six drawing tools. M turns the wick magnet on and off; Ctrl held turns it over for a click.">
          Draw
        </span>
        <span className="seg-group seg-group-sm grid-flow-col">
          {MAIN_TOOLS.map((item) => {
            if (item === "avwap") return <AnalysisToolButton key="avwap" tool="avwap" label="AVWAP" onChoose={() => toolCell.set(null)} />;
            const drawing = DRAWING_KINDS.find((one) => one.kind === item);
            if (!drawing) return null;
            return (
              <button
                key={drawing.kind}
                type="button"
                data-draw-tool={drawing.kind}
                title={`${drawing.title} (Esc lets go of the tool; select a drawing and press Delete)`}
                aria-pressed={tool === drawing.kind}
                className={cx("seg px-1.5", tool === drawing.kind && "seg-on")}
                onClick={() => {
                  analysisToolCell.set(null);
                  toolCell.set(tool === drawing.kind ? null : drawing.kind);
                }}
              >
                {drawing.label}
              </button>
            );
          })}
        </span>
        <MoreTools tool={tool} />
        {armedHint && <span className="text-fg-faint">{armedHint}</span>}
      </span>
      )}
      <OverlayControls />
      <PaneControls />
      <span className="flex items-center gap-1.5" data-flow-group>
        <span className="label" title="Drawn from the desk's own recording of trades and books, never from the candles.">
          Flow
        </span>
        <span className="seg-group seg-group-sm grid-flow-col">
          {FLOW_VIEWS.filter((view) => view.id !== "cvd").map((view) => (
            <button key={view.id} type="button" title={view.title} aria-pressed={flow[view.id]} className={cx("seg px-1.5", flow[view.id] && "seg-on")} onClick={() => toggleFlow(view.id)}>
              {view.label}
            </button>
          ))}
        </span>
        {recording && (
          <span className="num whitespace-nowrap text-fg-faint" title={recordingTitle(recording)}>
            {recording.on ? "Recording on" : "Recording off"}
          </span>
        )}
      </span>
      {/* `data-tools-once`: a choice that needs the chart next (a tool to place, a replay to start): tools opened over the chart step aside after it */}
      <span className={stack ? "flex items-center gap-1.5" : "contents"} data-tools-once>
        {stack && <span className="label">Analysis</span>}
        <StudiesButton footprint={flow.footprint} />
        {props.replay && (
          <>
            <SpreadToggle index={0} coin={props.replay.coin} />
            <ReplayToggle slot={0} coin={props.replay.coin} interval={props.replay.interval} />
          </>
        )}
      </span>
      {props.layout !== false && (
        <span className="ml-auto flex items-center gap-1.5">
          <span className="label">Charts</span>
          <MiniSeg
            value={layout}
            onChange={(next) => chartLayoutPref.set(next)}
            options={CHART_COUNTS}
          />
        </span>
      )}
      <span className={cx("flex items-center gap-1", props.layout === false && "ml-auto")}>
        {stack && <span className="label mr-0.5">More</span>}
        {props.link && <LinkChip panel={props.link.panel} coin={props.link.coin} labeled />}
        <SyncToggle />
        <OpenInTv />
        {props.pop !== undefined && <PopButton request={props.pop} why="no market selected" title={`Pop out the main chart in a window of its own${popKey}`} />}
      </span>
    </div>
  );
}

/** Crosshair Sync: with more than one chart on screen, the time line of the crosshair follows the pointer on every chart. No button with one chart. */
function SyncToggle() {
  const charts = useChartsOnScreen();
  const choice = chartSyncPref.use();
  const key = useKeyTip("toggle_sync");
  if (charts < 2) return null;
  return (
    <button type="button" data-chart-sync={choice} aria-pressed={choice === "on"} className={cx("btn btn-sm px-1.5", choice === "on" && "border-ink-500 text-fg")} title={`${syncTitle(choice, charts)}${key}`} onClick={() => toggleSync()}>
      Sync
    </button>
  );
}

/** The selected market on TradingView, in the system browser (never in the desk's window). */
function OpenInTv() {
  const coin = useStore((s) => s.state?.selected.coin ?? "");
  const name = useStore((s) => s.marketByCoin.get(coin)?.name) || coin;
  const url = tradingViewUrl(coin);
  if (!url) {
    return (
      // inactive, so it is one: a disabled button (the .btn:disabled look, out of the tab order, announced as unavailable) with the reason in its tooltip, not a faded span
      <button type="button" className="btn btn-sm px-1.5" disabled title={coin ? `${name}: a HIP-3 market or a spot pair has no TradingView index chart` : "no market selected"} data-open-in-tv="none">
        Open in TV
      </button>
    );
  }
  return (
    <ExternalButton className="btn-sm px-1.5" url={url} title={`${name} on TradingView (its CRYPTO index chart)`}>
      Open in TV
    </ExternalButton>
  );
}

const CELL_PANEL: readonly LinkPanel[] = ["chart0", "chart1", "chart2", "chart3"];

/** The header of one chart of several: its timeframes stand as buttons while the row is one line, then they are one menu. */
const CELL_FOLDS = ["wide", "menu"] as const;

const wrapTools = (wrap: ((tools: ReactNode) => ReactNode) | undefined, tools: ReactNode): ReactNode => (wrap ? wrap(tools) : tools);

function CellHeader(props: { index: number; coin: string; selected: string; interval: CandleInterval; onCoin: (coin: string) => void; onInterval: (interval: CandleInterval) => void }) {
  const markets = useStore((s) => s.markets);
  const bindings = useBindings();
  const fold = useFold(CELL_FOLDS);
  const name = useStore((s) => s.marketByCoin.get(props.coin)?.name) || props.coin;
  const options = useMemo(() => {
    const list = [...markets].sort((a, b) => b.volume - a.volume).slice(0, 120);
    if (props.coin && !list.some((market) => market.coin === props.coin)) {
      const own = markets.find((market) => market.coin === props.coin);
      if (own) list.push(own);
    }
    return list;
  }, [markets, props.coin]);
  return (
    <>
    <div ref={fold} className="group/cell flex flex-wrap items-center gap-x-2 gap-y-0.5 px-1 pb-0.5 text-read data-[gives=wide]:flex-nowrap data-[gives=menu]:gap-x-1 [&>*]:shrink-0" data-chart-cell-header={props.index}>
      {props.index === 0 ? (
        <span className="num text-fg" title="This chart follows the selected market.">
          {name || "—"}
        </span>
      ) : (
        <Select size="sm" className="w-auto max-w-[170px]" value={props.coin} label={`Market of chart ${props.index + 1}`} options={options.map((market) => ({ value: market.coin, label: market.name || market.coin }))} onChange={props.onCoin} />
      )}
      <LinkChip panel={CELL_PANEL[props.index]} coin={props.coin} />
      <span className="inline-flex group-data-[gives=menu]/cell:hidden">
        <TimeframeSeg value={props.interval} onChange={props.onInterval} />
      </span>
      <span className="hidden group-data-[gives=menu]/cell:inline-flex" data-cell-timeframe>
        <Select size="sm" value={props.interval} label={`Timeframe of chart ${props.index + 1}`} options={intervalOptions(bindings).map((option) => ({ value: option.value, label: option.label }))} onChange={props.onInterval} />
      </span>
      <SpreadToggle index={props.index} coin={props.coin} />
      <span className="ml-auto">
        <ReplayToggle slot={props.index} coin={props.coin} interval={props.interval} />
      </span>
    </div>
    <SpreadControls index={props.index} coin={props.coin} name={name} />
    </>
  );
}

/** A box that tells what is inside it how tall it is: the chart of a workspace panel is as tall as the room it is given. */
function Fit(props: { className?: string; children: (height: number) => ReactNode }) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  const lean = useDesk().shell === "modes";
  // the heights taken straight after a render in this frame (../fitSettle.ts)
  const settle = useRef({ state: newFitSettle(), frame: 0, said: false });
  useLayoutEffect(() => {
    if (!box) return;
    const observer = new ResizeObserver(() => setHeight(box.clientHeight));
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);
  // and after each render of its own: what gives the box another height in this very commit (the card asking for the room of a drawing's panel)
  // reaches the chart before the paint, not a frame later through the observer (for that frame the candles were as short as the old room left them).
  // Each new height is a render before the paint, so a frame takes only a few: a box whose height answers to the chart's (v1.2.1: React error #185,
  // "Maximum update depth exceeded", and the whole Smart Maker & Ladder tab went with it) gets the least height it had, and the observer the next word
  useLayoutEffect(() => {
    if (!box) return;
    const own = settle.current;
    const held = own.state.held;
    const next = settleHeight(own.state, height, box.clientHeight, performance.now());
    if (own.state.taken.length > 0 && !own.frame) {
      own.frame = requestAnimationFrame(() => {
        own.frame = 0;
        frameOver(own.state);
      });
    }
    if (own.state.held && !held && !own.said) {
      // said once for a box, into the desk's report as well: what made the box go back and forth is worth knowing
      own.said = true;
      const note = unsettledNote(own.state.taken, { scrollbarX: box.offsetHeight - box.clientHeight, scrollbarY: box.offsetWidth - box.clientWidth, overflowX: box.scrollWidth - box.clientWidth, overflowY: box.scrollHeight - box.clientHeight }, { width: window.innerWidth, height: window.innerHeight, pixelRatio: window.devicePixelRatio });
      recordClientIssue("warning", note);
      withoutRecording(() => console.warn(`KERF: ${note}`));
    }
    if (next !== null) setHeight(next);
  });
  useEffect(() => () => cancelAnimationFrame(settle.current.frame), []);
  // the box's own padding (pb-1 and pt-0.5, 6 px) is not room for the chart. It never scrolls sideways: what is a few px wider than the chart for a
  // moment (a hint, the old canvas while the window gets narrower) brought a scrollbar, the scrollbar took 8 px of the height, and the chart went back
  // and forth between the two (owner 23.12, a window of 855 px: 487, 479, 487, 479). On the new desk it does not scroll at all
  return (
    <div ref={setBox} className={cx("min-h-0", lean ? "flex flex-col overflow-hidden" : "overflow-y-auto overflow-x-hidden", props.className)} data-chart-fit>
      {height > 0 ? props.children(Math.max(0, height - 6)) : null}
    </div>
  );
}

/** The markets of the dock's charts: the first follows the selection (or its colour), the others their own, or the most traded ones that are not on a chart. */
function useDockCoins(selected: string) {
  // the first chart's market: the selected one while it is Blue (as it always was), else its colour's or its own
  const coin0 = useLinkedCoin("chart0") || selected;
  const name0 = useStore((s) => s.marketByCoin.get(coin0)?.name) || coin0;
  const [cells, setCell] = useCells();
  const markets = useStore((s) => s.markets);
  // a chart after the first with a colour follows it; with none it has the market it always had, or the most traded one that is not on a chart
  const linked = [useLinkedCoin("chart1"), useLinkedCoin("chart2"), useLinkedCoin("chart3")];
  const chosen = cells.map((cell, i) => linked[i] || cell.coin).filter(Boolean);
  const auto = useMemo(() => topMarkets(markets, [coin0, ...chosen], 3), [markets, coin0, chosen.join("|")]);
  let free = 0;
  const coins = cells.map((cell, i) => linked[i] || cell.coin || auto[free++] || "");
  return { coin0, name0, cells, setCell, coins };
}

/**
 * The charts of the Market Pulse card: one, two or four, each with its own market and timeframe
 * (the first follows the selected market and the interval of the card's switch). In a panel of the
 * workspace (`fill`) the charts are as tall as the room they have; `single` shows one chart whatever
 * the page's choice, for a panel that has the other charts' panels of their own.
 */
export function ChartDock(props: { coin: string; interval: CandleInterval; onInterval: (interval: CandleInterval) => void; fill?: boolean; single?: boolean; /** the tools row (flow views, drawing tools, studies) is there; a panel too small for it leaves it out */ tools?: boolean; /** puts the tools somewhere else than above the charts (over a small chart: components/ChartStrip.tsx) */ toolsWrap?: (tools: ReactNode) => ReactNode; /** the chart is in a panel of the workspace: the drawing tools are the Draw menu of the panel's row, and the rest of the tools are laid out as labelled rows */ strip?: boolean }) {
  const layoutPref = chartLayoutPref.use();
  const layout = props.single ? "1" : layoutPref;
  const fill = props.fill === true;
  const { coin0, name0, cells, setCell, coins } = useDockCoins(props.coin);
  const count = layout === "4" ? 4 : layout === "2" ? 2 : 1;
  // a panel of the workspace keeps the candles at FIT_MIN_PX; the classic page's card gives way a little rather than scroll
  const floor = props.strip ? undefined : FIT_MIN_CARD_PX;
  return (
    <div className={fill ? "flex h-full min-h-0 flex-col" : undefined}>
      {props.tools !== false && wrapTools(props.toolsWrap, <ChartTools layout={props.single ? false : undefined} draw={props.strip ? false : undefined} stack={props.strip} pop={fill ? undefined : coin0 ? { panel: "chart", coin: coin0, interval: props.interval } : null} replay={count === 1 ? { coin: coin0, interval: props.interval } : undefined} link={count === 1 ? { panel: "chart0", coin: coin0 } : undefined} />)}
      {count === 1 && (
        <div className="px-2">
          <SpreadControls index={0} coin={coin0} name={name0} />
        </div>
      )}
      {count === 1 ? (
        fill ? (
          <Fit className="min-h-0 flex-1 px-2 pb-1 pt-0.5">{(room) => <PrimaryChart coin={coin0} interval={props.interval} slot={0} height={room} fit floor={floor} />}</Fit>
        ) : (
          <div className="px-2 pb-1 pt-0.5">
            <PrimaryChart coin={coin0} interval={props.interval} slot={0} />
          </div>
        )
      ) : (
        <div className={cx("grid grid-cols-2 gap-x-2 gap-y-1 px-2 pb-1 pt-0.5", fill && "min-h-0 flex-1")} style={fill ? { gridTemplateRows: `repeat(${count / 2}, minmax(0, 1fr))` } : undefined} data-chart-grid={count}>
          {Array.from({ length: count }, (_, index) => {
            const cell = cells[index - 1];
            const coin = coins[index - 1];
            const panel = CELL_PANEL[index];
            return (
              <div key={index} className={cx("min-w-0", fill && "flex min-h-0 flex-col")}>
                <CellHeader
                  index={index}
                  coin={index === 0 ? coin0 : coin}
                  selected={props.coin}
                  interval={index === 0 ? props.interval : cell.interval}
                  onCoin={(next) => {
                    if (index === 0) return;
                    // a market chosen in a chart moves its colour's panels, or the desk's selection (Blue); with no colour it is this chart's own
                    if (chooseLinked(panel, next).to === "own") setCell(index - 1, { coin: next });
                  }}
                  onInterval={(next) => (index === 0 ? props.onInterval(next) : setCell(index - 1, { interval: next }))}
                />
                {fill ? (
                  <Fit className="min-h-0 flex-1">{(room) => (index === 0 ? <PrimaryChart coin={coin0} interval={props.interval} slot={0} height={room} fit floor={floor} /> : <SideChart coin={coin} interval={cell.interval} chart={index} height={room} fit floor={floor} />)}</Fit>
                ) : index === 0 ? (
                  <PrimaryChart coin={coin0} interval={props.interval} slot={0} />
                ) : (
                  <SideChart coin={coin} interval={cell.interval} chart={index} />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * One chart of its own as a panel of the workspace (the Footprint and the Derivatives panels): the
 * tools of the dock above it, the chart as tall as the room left, its candles over a connection of
 * its own. `slot` is the chart's place among the four that scripts, spreads and replays are kept for.
 */
export function ChartSolo(props: { coin: string; interval: CandleInterval; slot: number; tools?: boolean; toolsWrap?: (tools: ReactNode) => ReactNode; /** in a panel of the workspace (see `ChartDock`) */ strip?: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-chart-solo={props.slot}>
      {props.tools !== false && wrapTools(props.toolsWrap, <ChartTools layout={false} draw={props.strip ? false : undefined} stack={props.strip} />)}
      <Fit className="min-h-0 flex-1 px-2 pb-1 pt-0.5">{(room) => <SideChart coin={props.coin} interval={props.interval} chart={props.slot} height={room} fit />}</Fit>
    </div>
  );
}

/**
 * One of the dock's further charts (2 to 4) alone, as a panel of the workspace: its market and
 * timeframe are the dock's settings of that chart, its link chip is the chip of that chart.
 */
export function ChartCell(props: { index: number }) {
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const { cells, setCell, coins } = useDockCoins(selected);
  const slot = Math.min(3, Math.max(1, props.index));
  const cell = cells[slot - 1];
  const coin = coins[slot - 1];
  const panel = CELL_PANEL[slot];
  return (
    <div className="flex h-full min-h-0 flex-col px-2 pb-1 pt-1" data-chart-cell={slot}>
      <CellHeader
        index={slot}
        coin={coin}
        selected={selected}
        interval={cell.interval}
        onCoin={(next) => {
          if (chooseLinked(panel, next).to === "own") setCell(slot - 1, { coin: next });
        }}
        onInterval={(next) => setCell(slot - 1, { interval: next })}
      />
      <Fit className="min-h-0 flex-1">{(room) => <SideChart coin={coin} interval={cell.interval} chart={slot} height={room} fit />}</Fit>
    </div>
  );
}

/** The number of charts on show, for the header of the card (the interval switch is per chart when there are several). */
export function useChartCount(): number {
  const layout = chartLayoutPref.use();
  return layout === "4" ? 4 : layout === "2" ? 2 : 1;
}

/**
 * The chart of a pop-out window: one market and timeframe, the tools of the dock, the chart as tall
 * as the window leaves room for. The candles come over this page's own connection to the core.
 */
export function ChartWindow(props: { coin: string; interval: CandleInterval }) {
  const studies = useStudies();
  const flow = useFlow();
  const analysis = useAnalysisChoice();
  const [measure, room] = useHeight<HTMLDivElement>(CANDLE_HEIGHT);
  // the box's padding, then each pane under the candles, are part of what the chart's height holds
  const base = Math.max(120, room - 6 - chartHeight(0, studies, flow, analysis));
  return (
    <div className="flex h-full min-h-0 flex-col" data-chart-window>
      <ChartTools layout={false} />
      <div ref={measure} className="min-h-0 flex-1 overflow-hidden px-2 pb-1 pt-0.5">
        <PrimaryChart coin={props.coin} interval={props.interval} height={base} popout />
      </div>
    </div>
  );
}
