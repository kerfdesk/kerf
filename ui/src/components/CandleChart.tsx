// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Candle chart on TradingView Lightweight Charts (bundled, nothing loaded from outside). The
// library draws the candles, the volume, the studies, the panes and the time axis; the desk's own
// layers draw the levels, the order flow and the drawings on them (src/chartView.ts). This is the
// React side: it hands the chart its props and shows the readout, the legends of the panes and the
// notes on the recording.
//
// Candles with volume underneath, a crosshair with the candle's OHLCV, and the desk's own live
// levels across the chart (position ENTRY, resting limit orders, exchange SL / TP, the ends of a
// ladder's grid). A level the core can move carries a small grip at the price axis and is dragged
// to its new price.

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react";
import { legendLines, NO_INDICATORS, NO_STUDIES, type ChartLevel, type ChartMark, type IndicatorChoice, type LevelMove, type StudyChoice } from "../chart";
import type { AnalysisChoice, AnalysisTool } from "../analysis";
import { GUTTER } from "../chartDesk";
import type { NavSnapshot } from "../chartNav";
import { LOADING_HINT, LOADING_WORDS, SLOW_HINT, slowAfterMs, type ChartNote } from "../chartLoad";
import { ChartView, LINE_LOOK, type ChartHost, type ChartProps, type ChartSignals, type DrawInput, type FlowStatus, type FootSnapshot, type MenuRequest, type PickMode, type Picked } from "../chartView";
import type { Drawing, DrawingKind } from "../drawings";
import { droppedNote, NO_FLOW, type FlowChoice } from "../flow";
import { fmtCompact, fmtPnlUsd, fmtTickPx, rounded } from "../format";
import type { MagnetView } from "../magnets.ts";
import { obiBar, signalsTitle, vpinGauge } from "../microflow";
import type { ChartLegend } from "../signalReads";
import { exitFeesOf, moveStillLive } from "../chartTrade";
import { zoneLegend } from "../xray.ts";
import { ChartLegends } from "./ChartLegends";
import { ChartHint, ChartScaleBar, useChartHint } from "./ChartScaleBar";
import { valueAt, type ScriptLayerData, type TradeMark } from "../scriptChart";
import { get, getSnapshot, post, subscribeStore } from "../store";
import { subscribeTopTraders, topTradersNow } from "../topTradersCell";
import type { OverlaySettings } from "../chartOverlays";
import { whaleLabel, whaleName } from "../whaleBook";
import { feeBpsFor, feeTierNow } from "../feeTier";
import { riskContext } from "../chartRiskContext";
import type { Candle, CandleInterval, Micro } from "../types";
import { ObiMeter, VpinMeter } from "./FlowSignals";
import { useWidth } from "./ui";
import { NOTE_PX, panesInRoom, waitingWords } from "../chartPanes";
import { useDesk } from "../deskShell";
import { shareHidesAmounts } from "../shareMode";

/** The names of the levels on the new desk carry their dollars; while the figures are masked they are names alone. */
const TIDY = { money: (usd: number): string | null => (shareHidesAmounts() ? null : fmtPnlUsd(usd)) };

export type { ChartLevel, LevelMove, LevelTone } from "../chart";
export type { MenuRequest } from "../chartView";

/** What the chart hands out for the page around it. */
export interface ChartCallbacks {
  /** asks the core to move a dragged level (`from`: where its line stood); resolves with the price the core put it at. Without it no line has a grip. */
  onMove?: (move: LevelMove, px: number, from: number) => Promise<number>;
  /** the order a Shift+Click at a price would place (`stop`: Shift+Alt, a breakout entry), for the line that follows the pointer; null: none */
  ghost?: (px: number, stop: boolean) => { text: string; ok: boolean; side: "buy" | "sell"; stop: boolean } | null;
  /** Shift+Click at a price of the pane */
  onOrder?: (px: number, stop: boolean) => void;
  /** a right-click on a price */
  onMenu?: (request: MenuRequest) => void;
  /** the cross at the end of an alert's name was clicked */
  onRemoveAlert?: (id: number) => void;
  /** a drawing was placed or the tool was let go */
  onToolDone?: () => void;
  /** the click a `pick` asked for (null: given up with a right-click) */
  onPick?: (picked: Picked | null) => void;
  /** an analysis tool placed what it makes, or was let go */
  onAnalysisToolDone?: () => void;
  /** the footprint candles on show (null: the table is off), for the footprint table */
  onFootprint?: (snapshot: FootSnapshot | null) => void;
  /** a whale bubble with a known wallet was clicked: the page opens its dossier */
  onWhale?: (address: string) => void;
  /** EXECUTE was pressed on an R:R box of the chart: the page sizes it, runs its guards and sends it */
  onBoxAction?: (id: string, action: "execute") => void;
  /** the drawings of the chart changed or another one was selected */
  onDrawings?: (list: readonly Drawing[], selected: string | null) => void;
  /** Delete was pressed with a drawing selected: the page may ask first (without it the drawing goes) */
  onDeleteDrawing?: (id: string) => void;
}

/** What "recorded from 16:43" takes on the info line, px: 19 characters of the chart's small figures and its padding. */
const RECORDED_PX = 140;
/** A chart of the new desk narrower than this has one line of legend, and the rest of it under the pointer. */
const BRIEF_LEGEND_PX = 560;
const NO_STATUS: FlowStatus = { busy: false, error: null, dropped: 0, truncated: false, uncovered: false, answered: false, start: null };
const NO_PANES: { id: string; top: number; height: number }[] = [];

export function CandleChart(
  props: ChartCallbacks & {
    candles: Candle[];
    interval: CandleInterval;
    szDecimals: number;
    /** the market's `px_max_decimals`: 6 for perps (the default), 8 for spot */
    pxMaxDecimals?: number;
    levels: ChartLevel[];
    height: number;
    /** what the chart says in its middle while it has no candle: loading, no trades, or an error with Retry (absent: loading) */
    note?: ChartNote | null;
    /** indicator lines to draw (none by default) */
    indicators?: IndicatorChoice;
    studies?: StudyChoice;
    /** the order-flow views that are on */
    flow?: FlowChoice;
    /** price alerts and reference quotes as lines */
    marks?: ChartMark[];
    /** the market as shown, for the message of a refused move */
    name?: string;
    /** the market's coin: a move sent on it stays on its chart when another market is shown */
    market?: string;
    /** the recording is on (null or absent: not known) */
    recording?: boolean | null;
    /** the drawing tool that is armed */
    tool?: DrawingKind | null;
    /** the next click is a choice for the page (a bar, a price), not a click on the chart */
    pick?: PickMode | null;
    /** what the drawings take from the page: their looks, bells and captions */
    draws?: DrawInput;
    /** the studies of the Studies menu that are on */
    analysis?: AnalysisChoice;
    /** the analysis tool that is armed */
    analysisTool?: AnalysisTool | null;
    /** the liquidation zones to draw (absent: the layer is off), and what the legend says when there are none to show */
    magnets?: MagnetView;
    magnetsNote?: string;
    /** the order flow layers (absorption markers, the open interest profile, the Whale VWAP) */
    signals?: ChartSignals;
    /** the desk's order flow signals of this chart's market for the legend: absent, no readout; null, a readout of "-" (the desk reads another market, or has no book yet) */
    micro?: Micro | null;
    /** the market is a spot pair, a perp's spot pair and name, and the funding rate predicted for the hour in progress */
    spot?: boolean;
    spotPair?: string | null;
    spotPairName?: string;
    funding?: number | null;
    /** the overlay buttons' choice (absent: no overlay: a spread, a replay) and whether the read-only market feeds are on */
    overlays?: OverlaySettings;
    feedsOn?: boolean | null;
    /** why an R:R box cannot be sent from this chart (a replay, a spot pair); absent: nothing stands in the way */
    riskBlocked?: string | null;
    /** gets the chart's controller, for the page's own actions on it */
    apiRef?: MutableRefObject<ChartView | null>;
    /** the scripts of the chart, run and laid on its candles */
    scripts?: ScriptLayerData[];
    /** the trades of a backtest to show on the chart */
    trades?: TradeMark[];
    /** drawn over the chart, inside it (the legend chips of the scripts) */
    overlay?: ReactNode;
    /** the quick buttons of the market's position: they stand at the right end of its entry line while the pointer is near the line */
    entryBar?: ReactNode;
    /** the info line under the candle readout (funding, volume, spread): it is given the width it may take, px */
    info?: (room: number) => ReactNode;
    /** the pointer came onto the chart: the page notes which chart it is working on */
    onActive?: () => void;
  },
) {
  const [measure, width] = useWidth<HTMLDivElement>(600);
  const wrap = useRef<HTMLDivElement | null>(null);
  const view = useRef<ChartView | null>(null);
  // the box as state too: the card of the gestures waits for it
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null);
  const setWrap = useCallback(
    (element: HTMLDivElement | null) => {
      wrap.current = element;
      setWrapEl(element);
      measure(element);
    },
    [measure],
  );
  const [nav, setNav] = useState<NavSnapshot | null>(null);
  const bar = useRef<HTMLDivElement | null>(null);
  const [hint, closeHint] = useChartHint(wrapEl);
  const [hover, setHover] = useState<number | null>(null);
  const [status, setStatus] = useState<FlowStatus>(NO_STATUS);
  const [panes, setPanes] = useState(NO_PANES);
  const [studyNotes, setStudyNotes] = useState<string[]>(NO_NOTES);
  const [legends, setLegends] = useState<ChartLegend[]>(NO_LEGENDS);
  // the labels of the panes the Studies menu adds are made by the chart: it says when they changed
  const [, setLabels] = useState(0);
  const lean = useDesk().shell === "modes";
  const legendBox = useRef<HTMLDivElement | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const latest = useRef(props);
  latest.current = props;
  // the panes under the candles that this height has room for (src/chartPanes.ts); the classic page gives each of them its own room and scrolls
  const askedStudies = props.studies ?? NO_STUDIES;
  const askedFlow = props.flow ?? NO_FLOW;
  const askedAnalysis = props.analysis;
  const room = useMemo(
    () => (lean ? panesInRoom(props.height, askedStudies, askedFlow.cvd, askedAnalysis) : { studies: askedStudies, cvd: askedFlow.cvd, analysis: askedAnalysis, waiting: 0 }),
    [lean, props.height, askedStudies, askedFlow.cvd, askedAnalysis],
  );
  const roomFlow = useMemo(() => (room.cvd === askedFlow.cvd ? askedFlow : { ...askedFlow, cvd: room.cvd }), [askedFlow, room.cvd]);
  const chartPx = props.height - (room.waiting > 0 ? NOTE_PX : 0);

  const chartProps = (): ChartProps => ({
    candles: props.candles,
    interval: props.interval,
    szDecimals: props.szDecimals,
    pxMaxDecimals: props.pxMaxDecimals ?? 6,
    levels: props.levels,
    marks: props.marks ?? EMPTY_MARKS,
    width,
    height: chartPx,
    indicators: props.indicators ?? NO_INDICATORS,
    studies: room.studies,
    flow: roomFlow,
    name: props.name ?? "",
    market: props.market ?? "",
    recording: props.recording ?? null,
    tool: props.tool ?? null,
    pick: props.pick ?? null,
    draws: props.draws,
    scripts: props.scripts,
    trades: props.trades,
    analysis: room.analysis,
    analysisTool: props.analysisTool ?? null,
    magnets: props.magnets,
    signals: props.signals,
    spot: props.spot,
    spotPair: props.spotPair,
    spotPairName: props.spotPairName,
    funding: props.funding,
    overlays: props.overlays,
    feedsOn: props.feedsOn,
    infoRow: props.info !== undefined && !(lean && width > 0 && width < BRIEF_LEGEND_PX),
    tidy: lean ? TIDY : null,
  });

  const host = useRef<ChartHost>({
    move: null,
    menu: (request) => latest.current.onMenu?.(request),
    removeAlert: (id) => latest.current.onRemoveAlert?.(id),
    toolDone: () => latest.current.onToolDone?.(),
    drawings: (list, selected) => latest.current.onDrawings?.(list, selected),
    pick: (picked) => latest.current.onPick?.(picked),
    status: (next) => setStatus(next),
    hover: (index) => setHover(index),
    panes: (boxes) => setPanes(boxes),
    read: <T,>(path: string) => get<T>(path),
    clock: () => getSnapshot().state?.now ?? 0,
    ask: (path, body) => post(path, body),
    analysisToolDone: () => latest.current.onAnalysisToolDone?.(),
    notes: (next) => setStudyNotes(next),
    legends: (next) => setLegends(next),
    footprint: (snapshot) => latest.current.onFootprint?.(snapshot),
    labels: () => setLabels((n) => n + 1),
    nav: (snapshot) => setNav(snapshot),
    ghost: (px, stop) => latest.current.ghost?.(px, stop) ?? null,
    order: (px, stop) => latest.current.onOrder?.(px, stop),
    fees: (market) => {
      const snapshot = getSnapshot();
      return exitFeesOf(snapshot.marketByCoin.get(market), snapshot.hello);
    },
    // the overlays read the store themselves, outside React: a chart that draws them does not re-render for a book frame
    overlay: {
      feed: () => {
        const snapshot = getSnapshot();
        const coin = latest.current.market ?? "";
        return { book: snapshot.book, xray: snapshot.xray, top: topTradersNow(), reference: snapshot.state?.reference, execLog: snapshot.state?.exec_log, mid: snapshot.mids[coin] ?? null, now: snapshot.state?.now ?? 0 };
      },
      namer: (address) => ({ label: whaleLabel(address), named: whaleName(address) !== null }),
      // the store, and Top traders' own cell (it is not a field of the store)
      watch: (listener) => {
        const stops = [subscribeStore(listener), subscribeTopTraders(listener)];
        return () => stops.forEach((stop) => stop());
      },
    },
    whale: (address) => latest.current.onWhale?.(address),
    // the live numbers of an R:R box: this market's rates with KERF's builder fee at the account's tier, the equity, the position
    risk: (market) => {
      const snapshot = getSnapshot();
      const found = snapshot.marketByCoin.get(market);
      const context = riskContext({ coin: market, market: found, marketByCoin: snapshot.marketByCoin, hello: snapshot.hello, state: snapshot.state, builderBps: feeBpsFor(feeTierNow(), found?.growth_mode ?? false) });
      const stale = snapshot.state?.stale?.[market];
      const blocked = latest.current.riskBlocked ?? (snapshot.link !== "open" ? "no connection to the local KERF engine" : stale ? `stale data: ${stale}` : null);
      return { context, blocked };
    },
    boxAction: (id, action) => latest.current.onBoxAction?.(id, action),
    // the market the desk has selected: the test hook of the chart's labels answers for that chart
    selected: () => getSnapshot().state?.selected.coin ?? null,
    // the order behind a dragged line, read from the desk's live lists at the moment of the drop
    live: (move) => moveStillLive(move, getSnapshot().state),
    // the quick buttons of the position: placed by the chart, drawn here; moved by hand, not by a render (the line moves with every candle)
    entryCluster: (y) => {
      const element = bar.current;
      if (!element) return;
      if (y === null) {
        element.style.display = "none";
        return;
      }
      element.style.display = "flex";
      const height = element.offsetHeight || 18;
      // above the line, or under it when there is no room above
      element.style.top = `${Math.round(y - 4 - height < 20 ? y + 4 : y - 4 - height)}px`;
    },
  });
  host.current.move = props.onMove ?? null;

  // the chart is built once the element is there and torn down with it
  useEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const chart = new ChartView(element, host.current, chartProps());
    view.current = chart;
    if (latest.current.apiRef) latest.current.apiRef.current = chart;
    return () => {
      chart.dispose();
      view.current = null;
      if (latest.current.apiRef) latest.current.apiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // every render hands it the props; it does the work only for what changed
  useEffect(() => {
    view.current?.setProps(chartProps());
  });

  // Delete takes the selected drawing away, Esc lets go of the tool (the chart holds the desk's own Esc back while a tool is armed)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.closest("input, textarea, select, [contenteditable]") || target.isContentEditable)) return;
      const chart = view.current;
      if (!chart) return;
      if (event.key === "Escape" && latest.current.tool) {
        latest.current.onToolDone?.();
      } else if ((event.key === "Delete" || event.key === "Backspace") && chart.selectedDrawing()) {
        event.preventDefault();
        const id = chart.selectedDrawing() as string;
        if (latest.current.onDeleteDrawing) latest.current.onDeleteDrawing(id);
        else chart.removeDrawingById(id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const chart = view.current;
  const index = hover != null && hover < props.candles.length ? hover : props.candles.length - 1;
  const shown = props.candles[index];
  const pxMax = props.pxMaxDecimals ?? 6;
  const fmt = (px: number) => fmtTickPx(px, props.szDecimals, pxMax);
  // round first: a 0.001 % dip reads "+0.00%", never "-0.00%"
  const change = shown ? rounded(shown.o > 0 ? (shown.c / shown.o - 1) * 100 : 0, 2) : 0;
  const tone = shown && shown.c >= shown.o ? "text-bid" : "text-ask";
  // the legend is computed here, from the candles: it does not wait for the chart
  const legend = useMemo(() => legendLines(props.candles, props.indicators ?? NO_INDICATORS, props.studies ?? NO_STUDIES), [props.candles, props.indicators, props.studies]);
  const values = shown
    ? [
        ...legend.map((line) => ({ id: line.id as string, name: LINE_LOOK[line.id].name, color: LINE_LOOK[line.id].color, value: line.values[index] ?? null })),
        ...(chart ? chart.valuesAt(index).filter((entry) => entry.id === "cvd") : []),
      ]
    : [];
  const scriptLayers = props.scripts ?? NO_SCRIPT_LAYERS;
  const flow = props.flow ?? NO_FLOW;
  const flowOn = flow.cvd || flow.footprint || flow.vpvr || flow.heatmap;
  const notes: string[] = [];
  if (flowOn) {
    if (props.recording === false) notes.push("the recording is off: there is nothing to draw");
    if (status.error) notes.push(`recording: ${status.error}`);
    const dropped = droppedNote(status.dropped);
    if (dropped) notes.push(dropped);
    if (status.truncated) notes.push("the recording answered with its first bars only: zoom in for the newest");
    if (status.answered && status.uncovered && !status.error) notes.push("the desk did not record this market in the range on show");
    if (status.busy && !status.answered) notes.push("reading the recording…");
  }
  for (const note of studyNotes) if (!notes.includes(note)) notes.push(note);
  // the zones are what X-Ray has read: the legend says so, so nobody takes them for the exchange's data
  const magnetLegend = props.magnets ? zoneLegend(props.magnets.accounts) : (props.magnetsNote ?? null);
  if (magnetLegend) notes.push(magnetLegend);
  // where the recording starts, on the info line when the chart has room for it beside the funding and the countdown, else in the notes of the legend (the "i" chip)
  const infoRoom = Math.max(0, width - 82);
  const showRecorded = status.start !== null && props.info !== undefined && infoRoom >= RECORDED_PX + 10 + 140;
  if (flowOn && status.start !== null && !showRecorded) notes.push(`recorded from ${status.start}: the stretch before it is not recorded`);
  const loading = props.candles.length === 0;
  // a narrow chart of the new desk: the legend is one line, O H L C, and all of it while the pointer is on it. The legend itself takes no press (what is
  // under it is the chart's), so the pointer is looked at from the chart's box
  const brief = lean && width > 0 && width < BRIEF_LEGEND_PX;
  const folded = brief && !legendOpen;
  const onLegend = (event: ReactMouseEvent) => {
    const box = legendBox.current?.getBoundingClientRect();
    const on = !!box && event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    if (on !== legendOpen) setLegendOpen(on);
  };
  return (
    <div
      ref={setWrap}
      className="relative w-full select-none"
      style={{ height: props.height }}
      data-chart-market={props.market ?? ""}
      onMouseEnter={props.onActive}
      onMouseMove={brief ? onLegend : undefined}
      onMouseLeave={brief ? () => setLegendOpen(false) : undefined}
    >
      {loading && <ChartNoteView note={props.note ?? LOADING_NOTE} />}
      {shown && !loading && (
        <div className="absolute left-1.5 top-0.5 z-[2] flex max-w-[calc(100%-76px)] flex-col items-start gap-px" data-chart-head data-legend={brief ? (folded ? "line" : "open") : undefined} ref={legendBox}>
        <div
          className={`num pointer-events-none flex flex-wrap gap-x-2 rounded-[2px] bg-ink-850/85 px-1 text-read leading-[calc(14px+var(--k-fs-step))] text-fg-dim ${folded ? "h-[calc(14px+var(--k-fs-step))] overflow-hidden" : ""}`}
          data-chart-readout
        >
          <span>
            <span className="text-fg-faint">O</span> {fmt(shown.o)}
          </span>
          <span>
            <span className="text-fg-faint">H</span> {fmt(shown.h)}
          </span>
          <span>
            <span className="text-fg-faint">L</span> {fmt(shown.l)}
          </span>
          <span className={tone}>
            <span className="text-fg-faint">C</span> {fmt(shown.c)}
          </span>
          <span className={tone}>
            {change >= 0 ? "+" : ""}
            {change.toFixed(2)}%
          </span>
          <span>
            <span className="text-fg-faint">V</span> {fmtCompact(shown.v)}
          </span>
          {props.micro !== undefined && <FlowChips micro={props.micro} />}
          {values
            .filter((entry) => entry.id !== "rsi" && entry.id !== "cvd")
            .map((entry) => (
              <span key={entry.id}>
                <span style={{ color: LINE_LOOK[entry.id]?.color ?? entry.color }}>{entry.name}</span> {entry.value == null ? "—" : fmt(entry.value)}
              </span>
            ))}
          {scriptLayers
            .filter((layer) => layer.pane === "price" && !layer.hidden && !layer.error)
            .flatMap((layer) => layer.plots.map((plot, i) => ({ key: `${layer.uid}:${i}`, plot })))
            .map(({ key, plot }) => (
              <span key={key}>
                <span style={{ color: plot.color }}>{plot.name}</span> {valueAt(plot, index) == null ? "—" : fmt(valueAt(plot, index) as number)}
              </span>
            ))}
        </div>
        {/* where the recording starts goes on the info line, under the legend: the chart's price area has the lines, the tags and the candles, and no word fits there (DR-10). It gives way to the info items (it shrinks to an ellipsis, then to nothing) */}
        {props.info !== undefined && !folded && (
          <div className="flex max-w-full items-center gap-x-2.5">
            {props.info(showRecorded ? infoRoom - RECORDED_PX - 10 : infoRoom)}
            {showRecorded && (
              <span className="num pointer-events-none shrink-0 whitespace-nowrap rounded-[2px] bg-ink-850/85 px-1 text-read leading-[calc(14px+var(--k-fs-step))] text-fg-dim" data-chart-recorded={status.start} title={`The recording starts at ${status.start}: the stretch before it is not recorded, and the shaded part of the chart is that stretch`}>
                recorded from {status.start}
              </span>
            )}
          </div>
        )}
        </div>
      )}
      {panes.map((box) => {
        const own = box.id.startsWith("script:") ? scriptLayers.find((layer) => layer.uid === box.id.slice("script:".length)) : undefined;
        if (box.id.startsWith("script:")) {
          return (
            <div key={box.id} className="num pointer-events-none absolute left-1.5 z-[2] flex max-w-[calc(100%-76px)] flex-wrap gap-x-2 rounded-[2px] bg-ink-850/85 px-1 text-read leading-[calc(14px+var(--k-fs-step))] text-fg-dim" style={{ top: box.top + 2, maxHeight: Math.max(14, box.height - 4), overflow: "hidden" }} data-chart-pane={box.id}>
              <span className="text-fg">{own?.name}</span>
              {own?.plots.map((plot, i) => (
                <span key={i}>
                  <span style={{ color: plot.color }}>{plot.name}</span> {valueAt(plot, index) == null ? "—" : signed(valueAt(plot, index) as number)}
                </span>
              ))}
            </div>
          );
        }
        if (box.id.startsWith("deriv:")) {
          const label = chart?.derivLabels(index).find((item) => item.id === box.id);
          return (
            <div key={box.id} className="num absolute left-1.5 z-[2] flex max-w-[calc(100%-76px)] flex-wrap gap-x-2 rounded-[2px] bg-ink-850/85 px-1 text-read leading-[calc(14px+var(--k-fs-step))] text-fg-dim" style={{ top: box.top + 2, maxHeight: Math.max(14, box.height - 4), overflow: "hidden" }} data-chart-pane={box.id} title={label?.title || undefined}>
              <span style={{ color: label?.color }}>{label?.name}</span>
              {label?.text ? <span className="text-fg">{label.text}</span> : null}
              {label?.note ? <span className={label.warn ? "text-amber" : "text-fg-faint"}>{label.note}</span> : null}
            </div>
          );
        }
        const entry = values.find((item) => item.id === box.id);
        return (
          <div key={box.id} className="num pointer-events-none absolute left-1.5 z-[2] rounded-[2px] bg-ink-850/85 px-1 text-read leading-[calc(14px+var(--k-fs-step))] text-fg-dim" style={{ top: box.top + 2, maxHeight: Math.max(14, box.height - 4), overflow: "hidden" }} data-chart-pane={box.id}>
            <span style={{ color: LINE_LOOK[box.id]?.color }}>{LINE_LOOK[box.id]?.name}</span> {entry?.value == null ? "—" : box.id === "rsi" ? entry.value.toFixed(1) : signed(entry.value)}
          </div>
        );
      })}
      {room.waiting > 0 && (
        <div className="absolute inset-x-0 bottom-0 truncate px-1.5 text-read leading-[18px] text-fg-faint" title="The candles keep 45 % of the height. The panes that do not fit come back when the panel is taller." data-chart-panes-waiting={room.waiting}>
          {waitingWords(room.waiting)}
        </div>
      )}
      {props.overlay}
      {props.entryBar && (
        <div ref={bar} className="absolute z-[4]" style={{ right: GUTTER + 8, display: "none" }} data-chart-ui data-entry-cluster>
          {props.entryBar}
        </div>
      )}
      {(notes.length > 0 || legends.length > 0) && <ChartLegends legends={legends} notes={notes} bottom={30 + props.height - chartPx + panes.reduce((sum, box) => sum + box.height + 1, 0)} />}
      {/* in the price axis column, under the price area: over neither the volume bars nor the time axis nor the legends' row */}
      {!loading && <ChartScaleBar nav={nav} bottom={30 + props.height - chartPx + panes.reduce((sum, box) => sum + box.height + 1, 0)} paneHeight={chartPx - 28 - panes.reduce((sum, box) => sum + box.height + 1, 0)} onCommand={(command) => view.current?.command(command)} />}
      {hint && !loading && <ChartHint onClose={closeHint} />}
    </div>
  );
}

const EMPTY_MARKS: ChartMark[] = [];
const LOADING_NOTE: ChartNote = { kind: "loading", text: LOADING_WORDS, hint: LOADING_HINT };

/** The middle of a chart without candles: the three states (loading, no trades, error with Retry). Only the Retry button takes the pointer, and it stands over the chart's own canvases (z 2). */
function ChartNoteView(props: { note: ChartNote }) {
  const { note } = props;
  const error = note.kind === "error";
  // a chart that has waited for about 8 s says what to check (its first start takes 3 to 6 s); the clock starts when the loading note comes up
  const [slow, setSlow] = useState(false);
  const loadingWithHint = note.kind === "loading" && note.hint !== undefined;
  useEffect(() => {
    setSlow(false);
    if (!loadingWithHint) return;
    const timer = window.setTimeout(() => setSlow(true), slowAfterMs() + Math.max(0, (note.at ?? 0) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [loadingWithHint, note.at]);
  return (
    <div className="pointer-events-none absolute inset-0 z-[3] flex flex-col items-center justify-center gap-2 px-6 text-center text-read" data-chart-note={note.kind} role={note.kind === "loading" ? undefined : "status"}>
      <span className={error ? "text-amber" : "text-fg-faint"} data-chart-note-text>
        {note.text}
      </span>
      {note.hint !== undefined && (
        <span className="max-w-[46ch] text-read text-fg-faint" data-chart-note-hint={slow ? "slow" : "waiting"}>
          {slow ? SLOW_HINT : note.hint}
        </span>
      )}
      {note.at !== undefined && <ChartNoteClock key={note.at} at={note.at} error={error} />}
      {error && note.retry && (
        <button type="button" className="btn btn-sm pointer-events-auto px-2" data-chart-ui data-chart-retry onClick={note.retry}>
          Retry
        </button>
      )}
    </div>
  );
}
/** The seconds until the ask goes out: the desk's own queue lets it through, or the chart asks again by itself. Gone when they are over. */
function ChartNoteClock(props: { at: number; error: boolean }) {
  const left = () => Math.ceil((props.at - Date.now()) / 1000);
  const [seconds, setSeconds] = useState(left);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(left()), 250);
    return () => window.clearInterval(timer);
  }, [props.at]);
  if (seconds <= 0) return null;
  return (
    <span className="num text-read text-fg-faint" data-chart-note-clock>
      {props.error ? `Trying again in ${seconds} s` : `KERF's request goes out in ${seconds} s`}
    </span>
  );
}

const NO_LEGENDS: ChartLegend[] = [];

/** OBI and VPIN in the chart's legend, next to the candle's numbers: "-" while the desk has none for this market. */
function FlowChips(props: { micro: Micro | null }) {
  const obi = obiBar(props.micro?.obi);
  const gauge = vpinGauge(props.micro);
  return (
    <span data-chart-flow title={signalsTitle(props.micro)} data-obi={props.micro?.obi != null ? String(Math.round(props.micro.obi * 1000) / 1000) : ""} data-vpin={props.micro?.vpin != null ? String(Math.round(props.micro.vpin * 1000) / 1000) : ""} className="inline-flex items-center gap-1">
      <span className="text-fg-faint">OBI</span>
      <ObiMeter obi={props.micro?.obi} width={36} />
      <span className={obi.side === "bid" ? "text-bid" : obi.side === "ask" ? "text-ask" : undefined}>{obi.text}</span>
      <span className="ml-1 text-fg-faint">VPIN</span>
      <VpinMeter micro={props.micro} width={28} />
      <span className={gauge.tone === "high" || gauge.tone === "extreme" ? "text-amber" : undefined}>{gauge.text}</span>
      <span className="text-fg-faint">{gauge.buckets}</span>
    </span>
  );
}
const NO_NOTES: string[] = [];
const NO_SCRIPT_LAYERS: ScriptLayerData[] = [];

function signed(value: number): string {
  const abs = Math.abs(value);
  const text = abs >= 1e6 ? `${(abs / 1e6).toFixed(2)}M` : abs >= 1e3 ? `${(abs / 1e3).toFixed(2)}K` : abs >= 100 ? abs.toFixed(0) : abs.toFixed(2);
  return `${value < 0 ? "-" : value > 0 ? "+" : ""}${text}`;
}
