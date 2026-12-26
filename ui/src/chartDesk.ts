// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk's own layer on a Lightweight Charts candle series: the price grid and its prices on the
// axis, the live levels (position ENTRY, resting orders, exchange SL / TP, ladder bounds, waiting
// entries) with their names and grips, price alerts, reference quotes and horizontal lines, the
// last-price tag and the crosshair price, and the plate of a level being dragged. A level the core
// can move carries a small grip next to the price axis. The library draws the candles, the volume
// and the time axis; this draws everything the desk puts on them, so a level is never silently
// missing: one off the chart has an arrow tag at the edge.
//
// Every text that hangs on a price (the names of the lines, the reference venues' tags, the R:R boxes' tags and panels, the tags on the price axis) is laid out
// in ONE pass per frame (src/chartLabelLayout.ts): the lines stay on their true prices, the labels do not touch, and a label that had to step aside has a leader.

import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";
import { axisLabelFree, gridPrices, labelX, moveOf, niceStep, sameLine, snapPx, snapValue, timeLabel, timeToLogical, levelWords, type ChartLevel, type ChartMark, type LabelBox, type LevelTone, type MarkKind } from "./chart";
import { LABEL_H, LAYER_PRIORITY, MERGED_ID, MERGE_FULL_ROOM, layoutLabels, mergeReferences, type LabelInput, type LabelLayer, type LabelPlaced, type Point, type Rect, type ReferenceQuote } from "./chartLabelLayout";
import { magnetPrice } from "./chartNav";
import { fitPlate, plateReadings, type ExitFees, type PlateTone } from "./chartTrade";
import { fmtFixed, pxDecimals } from "./format";
import { VENUE_COLORS } from "./theme/palette";
import { theme } from "./theme/theme";
import { CHART_PX, chartFont } from "./typeScale";

import type { Candle } from "./types";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** The chart's own colours: each reads its token when it is asked for, so a theme reaches a chart that is already open. */
export const COLORS = theme.palette({
  up: "candle-up",
  down: "candle-down",
  grid: "chart-grid",
  axis: "neutral",
  text: "fg-dim",
  cross: "ink-500",
  last: "bright",
  entry: "fg",
  tagBg: "ink-800",
  plain: "panel",
  grip: "ink-700",
  wickUp: "wick-up",
  wickDown: "wick-down",
});

export const TONE: Record<LevelTone, { color: string; dash: number[] }> = {
  entry: { get color() { return COLORS.entry; }, dash: [6, 4] },
  sl: { get color() { return COLORS.down; }, dash: [6, 4] },
  tp: { get color() { return COLORS.up; }, dash: [6, 4] },
  buy: { get color() { return COLORS.up; }, dash: [2, 3] },
  sell: { get color() { return COLORS.down; }, dash: [2, 3] },
  // a level the desk watches, not an order
  trigger: { get color() { return COLORS.axis; }, dash: [2, 5] },
  // where an armed Auto-BE will put the stop: a level the desk will move an order to, not an order
  be: { get color() { return COLORS.axis; }, dash: [6, 4] },
  // a conditional entry's level: watched by the desk, its order goes out only at the cross
  breakout: { get color() { return theme.color("chart-breakout"); }, dash: [10, 3, 2, 3] },
  // an end of a scaled ladder's grid
  ladder: { get color() { return theme.color("chart-ladder"); }, dash: [4, 2, 1, 2] },
};

// what is not an order: an alert waiting, one that fired, another venue's price, a line the user drew
const MARK_LOOK: Record<MarkKind, { color: string; dash: number[]; width: number; tag: boolean; edge: boolean }> = {
  alert: { get color() { return theme.color("amber"); }, dash: [8, 3], width: 1, tag: true, edge: true },
  fired: { get color() { return theme.color("chart-fired"); }, dash: [1, 3], width: 1, tag: true, edge: true },
  reference: { get color() { return theme.color("sky"); }, dash: [3, 3], width: 1, tag: false, edge: false },
  line: { get color() { return theme.color("series-blue"); }, dash: [], width: 1, tag: true, edge: true },
};
const staleColor = () => theme.color("chart-stale");

/** The venues' own colours and initials, for the one tag that stands for several reference quotes (a muted shade of each venue's brand colour). */
const VENUES: Record<string, { short: string; color: string }> = {
  Binance: { short: "BIN", color: VENUE_COLORS.Binance },
  Coinbase: { short: "CB", color: VENUE_COLORS.Coinbase },
  Bybit: { short: "BYB", color: VENUE_COLORS.Bybit },
  OKX: { short: "OKX", color: VENUE_COLORS.OKX },
};

/** Width of the price axis. */
export const GUTTER = 66;
/** The share of the pane's height under the price area: the volume bars stand there. */
export const BOTTOM_MARGIN = 0.27;
/** The share of the pane's height above the price area that stays free for the readout. */
export const TOP_MARGIN = 0.07;
/** The chart's own readout (OHLC, OBI, VPIN) takes the top of the pane, two rows of it on a narrow chart: tags and panels stay under it. */
export const READOUT_PX = 36;
/** Where the chart's readout stands when the page has not said (its backdrop runs the width of the room once the readout wraps): no name is laid over it. */
const READOUT_W = 460;
export const FONT = chartFont(CHART_PX.label);
/** The small tags of other layers on the axis: their boxes are measured at SMALL_SCALE of FONT. */
export const TAG_FONT = chartFont(CHART_PX.tag);
const PLACE_FONT = chartFont(CHART_PX.place);
/** The room a grip takes at the axis: a name of the new desk stands left of it. */
const TIDY_GRIP_PX = 26;
const GRAB_W = 56; // the stretch of a movable line next to the axis that carries its grip
/** How far above or below a movable line a press takes hold of it, CSS px: at its grip next to the axis, and along the rest of it. */
export const GRAB_H = 8;
export const LINE_GRAB_H = 6;
const CHASE_DOT = 10; // the room the pulsing dot of a chased order takes at the left of its tag
const PLATE_GAP = 8;
const EDGE_ROW = 12; // rows of the tags of levels off the chart
const PENDING_ALPHA = 0.45;
const INSET = 4;

export interface PlatePart {
  text: string;
  color: string;
  w: number;
}

/** A line the pointer holds. */
export interface Held {
  level: ChartLevel;
  /** the pointer on the chart (x: where it is along the time axis, for the magnet), and how far from the line it took hold */
  x: number;
  y: number;
  grip: number;
  /** the pointer has travelled: from here on the line follows it */
  live: boolean;
  /** the pointer is off the chart: the line waits on its order, and letting go there sends nothing */
  off: boolean;
  /** the plate, laid out for this price against this reference */
  px: number;
  ref: number;
  plate: PlatePart[];
  plateW: number;
}

export interface Moving {
  level: ChartLevel;
  px: number;
}

/** What the layer draws. The chart's code sets these and asks for a repaint. */
export interface DeskView {
  candles: readonly Candle[];
  /** the candle width, ms: a ray starts at a time */
  interval: number;
  levels: readonly ChartLevel[];
  marks: readonly ChartMark[];
  /** the moves on their way for this chart's market: drawn lighter, at the new price */
  moving: readonly Moving[];
  held: Held | null;
  hot: ChartLevel | null;
  /** the id of the mark whose cross the pointer is over */
  hotMark: string | null;
  /** the pointer on the chart (pane coordinates) */
  pointer: { x: number; y: number } | null;
  szDecimals: number;
  pxMax: number;
  /** a level may be dragged: its lines carry a grip */
  movable: boolean;
  /** the crosshair's price tag is drawn at the pointer (the crosshair is on) */
  crosshair: boolean;
  /** the tag, a new drawing's price and a line dragged on the chart snap to the open, high, low or close of the candle under the pointer */
  magnet: boolean;
  /** Crosshair Sync: the time (ms) the pointer of another chart is at, drawn as a vertical line (null: none) */
  syncTime: number | null;
  /** px the header of the chart has below the candle readout (the info line): the tags of lines above the chart stand under it */
  headInset: number;
  /** the order a Shift+Click would place, drawn at the pointer while Shift is held: its price, what it says and whether it can be placed */
  ghost: { px: number; text: string; ok: boolean; side: "buy" | "sell"; stop: boolean } | null;
  /** the rates a stop or a take-profit pays when it fires, for the plate's P&L after fees (null: not known yet, the plate shows the P&L of the prices alone) */
  fees: ExitFees | null;
}

export function emptyView(): DeskView {
  return { candles: [], interval: 60_000, levels: [], marks: [], moving: [], held: null, hot: null, hotMark: null, pointer: null, szDecimals: 2, pxMax: 6, movable: false, crosshair: true, magnet: false, syncTime: null, headInset: 0, ghost: null, fees: null };
}

interface LineOp {
  /** where the line starts, px (a ray); absent: at the left edge */
  x0?: number;
  y: number;
  /** the price the line stands for */
  px: number;
  /** the order a Smart Maker or a Chase Exit is moving: a solid line and a filled tag with a dot in it */
  chasing?: boolean;
  color: string;
  dash: number[];
  width: number;
  alpha: number;
  text: string;
  /** what is written for the name (the new desk: "Long" for ENTRY LONG), and the dollars after it with their colour */
  words: string;
  money?: { text: string; color: string };
  /** where the order lives (EX on the exchange, LOC in KERF), drawn small after the name; not a part of the name */
  place?: string;
  textX: number;
  textW: number;
  /** a grip next to the axis; lit while it is the hot one or the held one */
  grip: "none" | "idle" | "hot";
  /** the name's label in the layout of the labels ("": it has none) */
  labelId: string;
  /** the row the name stands on: the line's own row, until the layout moves the name off it */
  labelY: number;
  /** the layout kept the name (a name it left out is not drawn) */
  labelOn: boolean;
  /** the 1 px line from a name that stands off its price to the price */
  leader: Point[] | null;
}

interface TagOp {
  /** the tag's label in the layout ("": the crosshair's tag, which stands wherever the pointer is) */
  id: string;
  /** the row of the price */
  trueY: number;
  /** the layout kept the tag */
  on: boolean;
  /** the 1 px line from a tag that stands off its price to the price */
  leader: Point[] | null;
  /** the row the tag stands on (the price's own, until the layout moves it) */
  y: number;
  text: string;
  color: string;
  filled: boolean;
  /** drawn in the small font: a tag of another layer, whose words are longer than the desk's own prices */
  small?: boolean;
}

/** The small font's share of the chart's (the volume profile's tags on the axis). */
const SMALL_SCALE = 0.9;

interface EdgeOp {
  x: number;
  y: number;
  text: string;
  color: string;
  alpha: number;
  /** stands at the top edge (a level above the range) rather than the foot */
  up: boolean;
}

/** An arrow tag at an edge as drawn, for the test hook `window.__KERF_CHART_LABELS__.edges()`: its box on the pane in CSS px (the backdrop the canvas fills) and which edge it stands at. */
export interface EdgeTag {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  up: boolean;
}

/** The backdrop of an edge tag, around the row `y` its words are drawn on: 2 px either side of the words, EDGE_ROW tall. */
const edgeBox = (op: EdgeOp): EdgeTag => ({ text: op.text, x: op.x - 2, y: op.y - EDGE_ROW / 2, w: widthOf(op.text) + 4, h: EDGE_ROW, up: op.up });

/** A mark's label as drawn, for the pointer to find its cross. */
export interface MarkBox {
  id: string;
  alertId?: number;
  x: number;
  y: number;
  w: number;
}

interface Frame {
  ready: boolean;
  width: number;
  height: number;
  priceH: number;
  lines: LineOp[];
  tags: TagOp[];
  edges: EdgeOp[];
  grid: { y: number; text: string; free: boolean }[];
  lastY: number;
  lastColor: string;
  crossY: number | null;
  /** where the shared time line of Crosshair Sync stands on the pane (null: none) */
  syncX: number | null;
  /**
   * The time under the crosshair as a tag at the foot of the pane, centred on the crosshair's line (null: none). The library's own
   * label sits on the time axis, where it covers half of the tick label beside it; this one is above the axis and never touches a tick.
   */
  timeTag: { x: number; w: number; text: string } | null;
  held: { y: number; color: string; plate: boolean } | null;
  ghost: { y: number; x: number; w: number; text: string; color: string; dash: number[] } | null;
  markBoxes: MarkBox[];
  /** where every name and edge tag stands (x, the middle of its row, width): the scale bar steps aside from them */
  labels: LabelBox[];
  rows: string;
  /** the tags of the orders a task is chasing the book with: the middle of the dot in each, the words and the price */
  chasing: ChasingTag[];
  /** every label the layout kept, in the plot and on the axis (the axis ones in the pane's own coordinates: x from the pane's right edge on) */
  placed: LabelPlaced[];
  placedById: Map<string, LabelPlaced>;
  /** the labels left out for lack of room (the `+N` chip counts them) */
  dropped: LabelInput[];
  /** the one tag that stands for several reference quotes, and what it says */
  mergedTag: { box: LabelPlaced; quotes: ReferenceQuote[]; full: boolean } | null;
}

/** What the test hook `window.__KERF_CHART_LABELS__` reports of a label: its box on the chart in CSS px, where its price is, and what became of it. */
export interface LaidLabel {
  id: string;
  layer: LabelLayer;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  trueY: number;
  moved: boolean;
  merged: boolean;
  side: "left" | "right" | "axis";
  /** the colour of its border and of its background, as drawn */
  color: string;
  fill: string;
}

/** The tag of a chased order as drawn: where its dot is on the pane, what it says, its side and its price. */
export interface ChasingTag {
  x: number;
  y: number;
  text: string;
  side: "bid" | "ask";
  px: number;
}

const NO_FRAME: Frame = { ready: false, width: 0, height: 0, priceH: 0, lines: [], tags: [], edges: [], grid: [], lastY: 0, lastColor: COLORS.up, crossY: null, syncX: null, timeTag: null, held: null, ghost: null, markBoxes: [], labels: [], rows: "", chasing: [], placed: [], placedById: new Map(), dropped: [], mergedTag: null };

let measuring: CanvasRenderingContext2D | null = null;

function measure(): CanvasRenderingContext2D | null {
  if (measuring) return measuring;
  if (typeof document === "undefined") return null;
  // A canvas takes the digits' style from the page it stands in, and the page's are tabular (index.css): one off the page
  // measured every 1 narrower than it is drawn, and "Stop 47,211 below" ran 7 px over its frame.
  const canvas = document.createElement("canvas");
  canvas.style.display = "none";
  canvas.setAttribute("aria-hidden", "true");
  document.body.append(canvas);
  measuring = canvas.getContext("2d");
  if (measuring) measuring.font = FONT;
  return measuring;
}

const widthOf = (text: string) => measure()?.measureText(text).width ?? text.length * 6;

/** The width of a text in the chart's font, px: the one measure every layer lays its labels out with. */
export const textWidth = widthOf;

/** The word that says where a level's order lives is drawn at this share of the name's size. */
const PLACE_SCALE = 0.85;
const placeWord = (placement: "exchange" | "local" | undefined) => (placement === "exchange" ? "EX" : placement === "local" ? "LOC" : undefined);

/** The text of a price on the market's own grid, "—" without one. */
function pxText(px: number | null | undefined, szDecimals: number, pxMax: number): string {
  // a spread chart's value can be below zero: it is written by its size, with its sign
  if (px != null && px < 0) return `-${pxText(-px, szDecimals, pxMax)}`;
  return fmtFixed(px, px == null ? 0 : pxDecimals(px, szDecimals, pxMax));
}

/** What the layout of the labels needs to know of a label beside where it wants to stand. */
interface LabelMeta {
  /** the same from frame to frame while the thing is the same, so a label that moved keeps its side */
  key: string;
  layer: LabelLayer;
  rank: number;
  pinned?: boolean;
  still?: boolean;
  quote?: ReferenceQuote;
  /** the new desk: dollars said after the name */
  usd?: number;
}

/** The layer and rank of a level's label: the position's entry, stop and take-profits first, then every other order. */
function levelMeta(level: ChartLevel, prefix: string): LabelMeta {
  const key = `${prefix}:${level.tone}:${level.label}:${level.chasing ? "chase" : (level.move?.oid ?? level.px)}`;
  if (level.tone === "entry") return { key, layer: "position", rank: 0, usd: level.usd };
  if (level.tone === "sl") return { key, layer: "position", rank: 1, usd: level.usd };
  if (level.tone === "tp") return { key, layer: "position", rank: 2, usd: level.usd };
  return { key, layer: "order", rank: 3 };
}

/** The layer and rank of a mark's label: another venue's price is a reference tag (with what a merged tag needs of it); alerts and the user's lines are drawings. */
function markMeta(mark: ChartMark, fmtPx: (px: number) => string): LabelMeta {
  if (mark.kind === "reference") {
    const venue = mark.id.startsWith("ref:") ? mark.id.slice(4) : (mark.label.split(" ")[0] ?? "");
    const known = VENUES[venue];
    // the price as the tag writes it: the word after the venue's name
    const price = mark.label.startsWith(`${venue} `) ? (mark.label.slice(venue.length + 1).split(" ")[0] ?? "") : "";
    return { key: mark.id, layer: "reference", rank: 0, quote: { venue, short: known?.short ?? venue.slice(0, 3).toUpperCase(), price: price || fmtPx(mark.px), color: mark.stale ? staleColor() : (known?.color ?? MARK_LOOK.reference.color) } };
  }
  return { key: mark.id, layer: "drawing", rank: mark.kind === "alert" ? 0 : 1 };
}

export class DeskLayer implements ISeriesPrimitive<Time> {
  view: DeskView = emptyView();
  /** the rows of the price axis as drawn (grid prices written | left out | tags), how long the layout took, the names of the lines on the chart and where the names of the alerts are */
  onFrame: ((rows: string, ms: number, names: string, boxes: string, edges: string, places: string, axisTags: string, timeTag: string) => void) | null = null;
  /** the probe counted a frame (see `glue`) */
  onGlue: ((frames: number, worst: number) => void) | null = null;
  frame: Frame = NO_FRAME;
  /**
   * Tags another layer of the chart wants on the price axis (the volume profile's VAH, POC and VAL): y of the row and the words. They are laid
   * out with the desk's own tags, under them (the last price and the crosshair stay on top), and the grid prices step aside from them. Where the
   * whole words ("VAH 2,345.5") are wider than the axis only the name is written.
   */
  extraTags: ((priceH: number) => { y: number; text: string; color: string }[]) | null = null;
  /** the labels another layer wants on the pane (the R:R boxes' tags and panels): laid out with the desk's own, in one pass */
  boxLabels: ((geometry: { width: number; priceH: number }) => { labels: LabelInput[]; blockers: Rect[] }) | null = null;
  /** places on the pane the tags of other layers stand in (the overlays' rail and names): no label is laid on them */
  avoid: (() => Rect[]) | null = null;
  /** the boxes of the page's own text over the canvas (the chart's readout and its info line, with a backdrop): no label stands under one, or it would be drawn pale */
  readout: (() => Rect[]) | null = null;
  /**
   * Where the pane's free room for the arrow tags at its edges runs, measured on the page: `top` is where the readout ends (its rows, however many the
   * Pro metrics and the width make of them), `foot` where the credit at the bottom begins. Null (no page): the room the readout of two rows has.
   */
  bounds: (() => { top: number; foot: number }) | null = null;
  /**
   * The new desk (v1.3.1): the names of the levels stand in the free room at the right of the candles, in words and with their dollars ("Long +$12.40",
   * "Stop -$10.45"), without a frame; `money` writes the dollars (it hides them while the figures are masked).
   */
  tidy: { money(usd: number): string | null } | null = null;
  /** switched off by the tests that compare the chart with and without its lines (see `ChartView.probePaint`): the price lines, leaders and grips are left out */
  paintLines = true;
  /** where the labels that stood off their price were last frame (their tops), and whether the reference tags were merged: the layout keeps its choices */
  private lastTops = new Map<string, number>();
  private lastMerged = false;
  /**
   * How far the lines drawn were from where the candles' own scale puts their prices, measured at the moment
   * of drawing (the candles are painted with that scale in the same pass): the frames drawn since it was
   * switched on and the worst distance among them, px. Counted only while `probing` (the tests ask for it).
   */
  probing = false;
  glue = { frames: 0, worst: 0 };
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private update: (() => void) | null = null;

  attached(param: SeriesAttachedParameter<Time>) {
    this.chart = param.chart as IChartApi;
    this.series = param.series as ISeriesApi<"Candlestick">;
    this.update = param.requestUpdate;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.update = null;
    this.frame = NO_FRAME;
  }

  /** Asks the chart to draw the layer again. */
  refresh() {
    this.update?.();
  }

  /** The arrow tags at the edges as the last frame drew them, in CSS px on the pane (what `window.__KERF_CHART_LABELS__.edges()` reports). */
  edgeDump(): EdgeTag[] {
    const round = (value: number) => Math.round(value * 10) / 10;
    return this.frame.edges.map((op) => {
      const box = edgeBox(op);
      return { ...box, x: round(box.x), y: round(box.y), w: round(box.w) };
    });
  }

  /** Every label of the last frame as the layout put it, in CSS px on the chart (what `window.__KERF_CHART_LABELS__` reports). */
  labelDump(): LaidLabel[] {
    const round = (value: number) => Math.round(value * 10) / 10;
    return this.frame.placed.map((p) => ({ id: p.id, layer: p.layer, text: p.text ?? "", x: round(p.x), y: round(p.y), w: round(p.w), h: round(p.h), trueY: round(p.trueY), moved: p.moved, merged: p.merged, side: p.side, color: p.color ?? COLORS.text, fill: p.fill ?? COLORS.tagBg }));
  }

  /** The price at a y of the pane, null before the chart has a scale. */
  priceAtY(y: number): number | null {
    const px = this.series?.coordinateToPrice(y);
    return px == null || !isFinite(px) ? null : px;
  }

  /** The y of a price in the pane, null before the chart has a scale. */
  yOfPx(px: number): number | null {
    const y = this.series?.priceToCoordinate(px);
    return y == null || !isFinite(y) ? null : y;
  }

  /** `px` snapped to the open, high, low or close of the candle at pixel `x` that is nearest to it; `px` itself where there is no candle. */
  magnetAtX(x: number, px: number): number {
    const logical = this.chart?.timeScale().coordinateToLogical(x);
    const candle = logical == null ? null : this.view.candles[Math.round(logical)];
    const a = this.series?.coordinateToPrice(0);
    const b = this.series?.coordinateToPrice(100);
    if (!candle || a == null || b == null || !(a > b)) return px;
    return magnetPrice(candle, px, 100 / (a - b), Infinity);
  }

  /** A y of the pane held inside the price area, so a dragged line never leaves it. */
  clampY(y: number): number {
    return Math.max(INSET, Math.min(this.frame.priceH - INSET, y));
  }

  /**
   * The price a held line is at: the pointer's, on the market's grid; the line's own while it waits on its order. With the magnet on
   * (the M key, or Ctrl held for the drag) it is the open, high, low or close of the candle under the pointer that is nearest to it,
   * as for the points of a drawing.
   */
  heldPx(held: Held): number {
    const { szDecimals, pxMax } = this.view;
    if (!held.live || held.off) return held.level.px;
    const raw = this.priceAtY(this.clampY(held.y - held.grip));
    if (raw == null) return held.level.px;
    return snapPx(this.view.magnet ? this.magnetAtX(held.x, raw) : raw, szDecimals, pxMax);
  }

  /** The movable line under the pointer: anywhere along it (the grip and the stretch next to the axis a little more generously) or its price on the axis. */
  grabAt(x: number, y: number): ChartLevel | null {
    const f = this.frame;
    if (!this.view.movable || !f.ready || x < 0 || x > f.width) return null;
    let best: ChartLevel | null = null;
    let reach = (x >= f.width - GRAB_W ? GRAB_H : LINE_GRAB_H) + 0.5;
    for (const level of this.view.levels) {
      // a line whose move is still on its way cannot be taken again
      if (!level.move || moveOf(this.view.moving, level)) continue;
      const at = this.yOfPx(level.px);
      if (at == null || at < INSET || at > f.priceH - INSET) continue;
      const off = Math.abs(y - at);
      if (off < reach) {
        best = level;
        reach = off;
      }
    }
    return best;
  }

  /** The mark whose cross (the end of its label) the pointer is on. */
  crossAt(x: number, y: number): MarkBox | null {
    for (const box of this.frame.markBoxes) {
      if (box.alertId == null) continue;
      if (x >= box.x + box.w - 14 && x <= box.x + box.w && Math.abs(y - box.y) <= 7) return box;
    }
    return null;
  }

  updateAllViews() {
    const started = typeof performance === "undefined" ? 0 : performance.now();
    this.frame = this.layout();
    const ended = typeof performance === "undefined" ? 0 : performance.now();
    this.onFrame?.(
      this.frame.rows,
      ended - started,
      this.frame.lines.map((line) => line.text).join("|"),
      JSON.stringify(this.frame.markBoxes.filter((box) => box.alertId != null)),
      this.frame.edges.map((edge) => edge.text).join("|"),
      // where each line's order lives, in the order of the names ("EX", "LOC" or nothing)
      this.frame.lines.map((line) => line.place ?? "").join("|"),
      // the tags on the price axis, as "row text" (the tests read where the volume profile's VAH / POC / VAL stand), and the time tag at the foot of the pane
      this.frame.tags.map((tag) => `${Math.round(tag.y)} ${tag.text}`).join("|"),
      this.frame.timeTag ? JSON.stringify({ x: this.frame.timeTag.x, w: this.frame.timeTag.w, y: this.frame.height - 18, h: 14, text: this.frame.timeTag.text, paneH: this.frame.height }) : "",
    );
  }

  private layout(): Frame {
    const { chart, series } = this;
    const view = this.view;
    if (!chart || !series || view.candles.length === 0) return NO_FRAME;
    const size = chart.paneSize(0);
    const width = size.width;
    const height = size.height;
    if (width < 40 || height < 40) return NO_FRAME;
    const priceH = height * (1 - BOTTOM_MARGIN);
    const top = series.coordinateToPrice(INSET);
    const bottom = series.coordinateToPrice(priceH - INSET);
    if (top == null || bottom == null || !(top > bottom)) return NO_FRAME;
    const { szDecimals, pxMax } = view;
    const fmt = (px: number | null) => pxText(px, szDecimals, pxMax);
    const yOf = (px: number) => series.priceToCoordinate(px);
    const lines: LineOp[] = [];
    const tags: TagOp[] = [];
    const edges: EdgeOp[] = [];
    const edgeBoxes: LabelBox[] = [];
    const tagRows: number[] = [];
    const markBoxes: MarkBox[] = [];
    const chasing: ChasingTag[] = [];
    // every label that hangs on a price is handed to ONE layout pass (src/chartLabelLayout.ts) once the frame's lines are known: the plot's names and the price axis's tags
    const wants: LabelInput[] = [];
    const axisWants: LabelInput[] = [];
    const nameOf = new Map<string, LineOp>();
    const tagOf = new Map<string, TagOp>();
    const markOf = new Map<LineOp, MarkBox>();
    const chasedOf: { tag: ChasingTag; op: LineOp }[] = [];
    const taken = new Map<string, number>();
    const claim = (base: string): string => {
      const n = (taken.get(base) ?? 0) + 1;
      taken.set(base, n);
      return n === 1 ? base : `${base}#${n}`;
    };
    const addTag = (y: number, text: string, color: string, filled: boolean, meta?: LabelMeta) => {
      const at = Math.max(7, Math.min(priceH - 7, y));
      const tag: TagOp = { id: "", trueY: at, on: true, leader: null, y: at, text, color, filled };
      if (meta) {
        tag.id = claim(`tag:${meta.key}`);
        tagOf.set(tag.id, tag);
        axisWants.push({ id: tag.id, layer: meta.layer, priority: LAYER_PRIORITY[meta.layer], rank: meta.rank, x: 1, y: at - LABEL_H / 2, w: GUTTER - 2, h: LABEL_H, anchorY: at, side: "axis", text, color, fill: filled ? color : COLORS.tagBg, pinned: meta.pinned });
      } else tagRows.push(at);
      tags.push(tag);
    };
    // a line at `px`, its name on the left (clear of the names already placed) and its price on the axis
    // where a ray starts: the middle of its candle
    const xAtTime = (t: number): number | null => {
      const logical = timeToLogical(view.candles, view.interval, t);
      const zero = chart.timeScale().logicalToCoordinate(0 as Logical);
      const one = chart.timeScale().logicalToCoordinate(1 as Logical);
      return logical == null || zero == null || one == null ? null : zero + logical * (one - zero);
    };
    const line = (px: number, color: string, dash: number[], widthPx: number, alpha: number, name: string, tag: boolean, grip: LineOp["grip"], mark?: ChartMark, place?: string, meta?: LabelMeta): number | null => {
      const raw = yOf(px);
      if (raw == null) return null;
      const y = Math.round(raw) + 0.5;
      const words = this.tidy ? levelWords(name) : name;
      const dollars = this.tidy && name !== "" && meta?.usd !== undefined ? this.tidy.money(meta.usd) : null;
      const money = dollars ? { text: ` ${dollars}`, color: (meta?.usd ?? 0) < 0 ? COLORS.down : COLORS.up } : undefined;
      // on the new desk an order that rests on the exchange is the ordinary case and is not said; one that KERF holds itself is
      if (this.tidy && place) place = place === "LOC" ? "in KERF" : undefined;
      const w = widthOf(words) + (money ? widthOf(money.text) : 0) + (place ? widthOf(` ${place}`) * PLACE_SCALE : 0) + 8;
      const start = mark?.fromT != null ? xAtTime(mark.fromT) : null;
      const x0 = start != null && start > 0 ? start : undefined;
      // a ray's name stands at its start, where the line is; the others at the pane's left edge (the layout moves them along the column, never sideways)
      const right = width - (grip === "none" ? 6 : TIDY_GRIP_PX) - w;
      const x = this.tidy && x0 === undefined ? Math.max(4, right) : Math.max(4, Math.min(x0 ?? 4, width - 4 - w));
      const op: LineOp = { y, px, color, dash, width: widthPx, alpha, text: name, words, money, place, textX: x, textW: w, grip, labelId: "", labelY: y, labelOn: false, leader: null, ...(x0 !== undefined ? { x0 } : {}) };
      lines.push(op);
      if (name !== "" && meta) {
        op.labelId = claim(`lbl:${meta.key}`);
        nameOf.set(op.labelId, op);
        // another venue's price may also stand at the right of the pane, where the readout's words do not reach
        const columns = meta.layer === "reference" ? [x, Math.max(x, width - 4 - w)] : undefined;
        wants.push({ id: op.labelId, layer: meta.layer, priority: LAYER_PRIORITY[meta.layer], rank: meta.rank, x, y: y - LABEL_H / 2, w, h: LABEL_H, anchorY: y, side: this.tidy && x0 === undefined ? "right" : "left", text: `${words}${money?.text ?? ""}${place ? ` ${place}` : ""}`, color, fill: COLORS.tagBg, pinned: meta.pinned, still: meta.still, quote: meta.quote, ...(columns ? { columns } : {}) });
      }
      if (mark) {
        const box: MarkBox = { id: mark.id, alertId: mark.alertId, x, y, w };
        markBoxes.push(box);
        markOf.set(op, box);
      }
      if (tag) addTag(y, fmt(px), color, false, meta);
      return y;
    };
    // the order a task is chasing the book with: lit, so it is never taken for an order that just rests
    const chased = (level: ChartLevel) => {
      const raw = yOf(level.px);
      if (raw == null || !level.chasing) return;
      const y = Math.round(raw) + 0.5;
      const place = placeWord(level.placement);
      const words = this.tidy ? levelWords(level.label) : level.label;
      const w = CHASE_DOT + widthOf(words) + (place && !this.tidy ? widthOf(` ${place}`) * PLACE_SCALE : 0) + 8;
      const x = this.tidy ? Math.max(4, width - 6 - w) : 4;
      const meta = levelMeta(level, "lvl");
      const op: LineOp = { y, px: level.px, color: TONE[level.tone].color, dash: [], width: 1, alpha: 1, text: level.label, words, place: this.tidy ? undefined : place, textX: x, textW: w, grip: "none", chasing: true, labelId: claim(`lbl:${meta.key}`), labelY: y, labelOn: false, leader: null };
      lines.push(op);
      nameOf.set(op.labelId, op);
      wants.push({ id: op.labelId, layer: meta.layer, priority: LAYER_PRIORITY[meta.layer], rank: meta.rank, x, y: y - LABEL_H / 2, w, h: LABEL_H, anchorY: y, side: this.tidy ? "right" : "left", text: this.tidy ? words : place ? `${level.label} ${place}` : level.label, color: TONE[level.tone].color, fill: TONE[level.tone].color });
      const dot: ChasingTag = { x: x + 2 + CHASE_DOT / 2, y, text: level.label, side: level.chasing, px: level.px };
      chasing.push(dot);
      chasedOf.push({ tag: dot, op });
      addTag(y, fmt(level.px), TONE[level.tone].color, false, meta);
    };
    // off the chart: an arrow tag at the edge, so a far stop is never silently missing (the top
    // one under the readout, which would cover it: its rows are measured, not assumed, and the
    // foot one above the credit). Several off one edge stand in a row, and a full row continues
    // one row further in.
    const room = this.bounds?.() ?? { top: 0, foot: Infinity };
    const edge = (name: string, px: number, color: string, alpha: number, up: boolean) => {
      // an alert's name ends in the cross that removes it, which only a line on the chart carries: at the edge it would be a dead glyph
      // (the new desk says the way in a word as well: at the foot the tag stood on the line of the last price and read as its name)
      const text = `${up ? "▲" : "▼"} ${(this.tidy ? levelWords(name) : name).replace(/ ×$/, "")} ${fmt(px)}${this.tidy ? (up ? " above" : " below") : ""}`;
      const w = widthOf(text);
      let y = up ? Math.max(24 + view.headInset, room.top + 2 + EDGE_ROW / 2) : Math.min(priceH - 9, room.foot - 3 - EDGE_ROW / 2);
      let x = labelX(edgeBoxes, y, w, 6, EDGE_ROW, 10);
      while (x + w > width - 4 && (up ? y + EDGE_ROW < priceH / 2 : y - EDGE_ROW > priceH / 2)) {
        y += up ? EDGE_ROW : -EDGE_ROW;
        x = labelX(edgeBoxes, y, w, 6, EDGE_ROW, 10);
      }
      edgeBoxes.push({ x, y, w });
      edges.push({ x, y, text, color, alpha, up });
    };
    const inside = (y: number) => y >= INSET && y <= priceH - INSET;

    const held = view.held;
    // a scaled grid dragged by a level between its ends moves as a whole: how far the held level is from where it was
    const shifting = held && held.live && !held.off && held.level.move?.kind === "ladder_level" && held.level.move.grid ? { grid: held.level.move.grid.id, delta: this.heldPx(held) - held.level.px } : null;
    for (const level of view.levels) {
      // a line on the move is drawn where it is taken to, further down
      if (level.move && ((held && sameLine(held.level, level)) || moveOf(view.moving, level))) continue;
      const y = yOf(level.px);
      if (y == null) continue;
      const tone = TONE[level.tone];
      if (!inside(y)) {
        edge(level.label, level.px, tone.color, 1, y < INSET);
        continue;
      }
      // a grid held by one of its inner levels: the levels it leaves are faint, and where they would stand is drawn below
      if (shifting && level.move?.grid?.id === shifting.grid && !(held && sameLine(held.level, level))) {
        line(level.px, tone.color, tone.dash, 1, 0.25, "", false, "none");
        continue;
      }
      if (level.chasing) {
        chased(level);
        continue;
      }
      // a level of a scaled grid is a thin line: its size is written only while there is room for it (its row is free of every other name)
      if (level.thin) {
        line(level.px, tone.color, [2, 3], 1, 0.6, level.label, false, level.move && view.movable ? (level === view.hot ? "hot" : "idle") : "none", undefined, placeWord(level.placement), { ...levelMeta(level, "lvl"), rank: 4, still: true });
        continue;
      }
      line(level.px, tone.color, tone.dash, 1, 1, level.label, true, level.move && view.movable ? (level === view.hot ? "hot" : "idle") : "none", undefined, placeWord(level.placement), levelMeta(level, "lvl"));
    }
    // where the grid would stand once the held level is dropped: every other level shifted by the same price
    if (shifting) {
      for (const level of view.levels) {
        if (level.move?.grid?.id !== shifting.grid || (held && sameLine(held.level, level))) continue;
        const shifted = level.px + shifting.delta;
        const y = yOf(shifted);
        if (y != null && inside(y)) line(shifted, TONE[level.tone].color, [2, 3], 1, 0.6, "", false, "none");
      }
    }
    // the marks: alerts, other venues' prices, lines the user drew
    for (const mark of view.marks) {
      const given = MARK_LOOK[mark.kind];
      // a line the user drew has the look they gave it
      const look = mark.look ? { ...given, color: mark.look.color, dash: mark.look.dash, width: mark.look.width } : given;
      const color = mark.stale ? staleColor() : look.color;
      const y = yOf(mark.px);
      if (y == null) continue;
      if (!inside(y)) {
        if (look.edge) edge(mark.label, mark.px, color, 1, y < INSET);
        continue;
      }
      const widthPx = mark.selected ? look.width + 1 : look.width;
      line(mark.px, color, look.dash, widthPx, mark.kind === "reference" ? 0.85 : 1, mark.look && !mark.look.name ? "" : mark.label, look.tag, "none", mark, undefined, markMeta(mark, fmt));
    }
    // sent to the core, not in the order list yet: lighter, at the new price
    for (const entry of view.moving) {
      const tone = TONE[entry.level.tone];
      const y = yOf(entry.px);
      if (y == null) continue;
      if (inside(y)) line(entry.px, tone.color, tone.dash, 1, PENDING_ALPHA, entry.level.label, true, "none", undefined, undefined, levelMeta(entry.level, "mv"));
      else edge(entry.level.label, entry.px, tone.color, PENDING_ALPHA, y < INSET);
    }

    const last = view.candles[view.candles.length - 1];
    const lastRaw = yOf(last.c);
    const lastColor = last.c >= last.o ? COLORS.up : COLORS.down;
    const lastY = lastRaw == null ? -1 : Math.round(lastRaw) + 0.5;
    if (lastRaw != null) addTag(lastY, fmt(last.c), lastColor, true, { key: "last", layer: "last", rank: 0 });

    const point = view.pointer;
    let crossY: number | null = null;
    if (!held && view.crosshair && point && point.x >= 0 && point.x <= width && point.y >= 0 && point.y <= priceH) {
      const raw = this.priceAtY(point.y);
      if (raw != null) {
        // with the magnet on the tag is the price of the candle's open, high, low or close nearest to the pointer
        const px = view.magnet ? this.magnetAtX(point.x, raw) : raw;
        crossY = view.magnet ? (yOf(px) ?? point.y) : point.y;
        addTag(crossY, fmt(snapValue(px, szDecimals, pxMax)), COLORS.cross, false);
      }
    }

    // the time of the candle under the pointer, in a tag at the foot of the pane (the axis's own label would run into its ticks)
    let timeTag: Frame["timeTag"] = null;
    if (!held && view.crosshair && point && point.x >= 0 && point.x <= width && point.y >= 0 && point.y <= height) {
      const logical = chart.timeScale().coordinateToLogical(point.x);
      const index = logical == null ? -1 : Math.round(logical);
      const candle = view.candles[index];
      const at = candle ? chart.timeScale().logicalToCoordinate(index as Logical) : null;
      if (candle && at != null) {
        const text = timeLabel(candle.t, view.interval >= 86_400_000 ? "1d" : "1m", true);
        const w = Math.ceil(widthOf(text)) + 12;
        timeTag = { x: Math.round(Math.max(2, Math.min(width - w - 2, at - w / 2))), w, text };
      }
    }

    // Crosshair Sync: the time another chart's pointer is at, as a vertical line where this chart has that time
    let syncX: number | null = null;
    if (view.syncTime !== null && view.crosshair && !point) {
      const x = xAtTime(view.syncTime);
      if (x != null && x >= 0 && x <= width) syncX = Math.round(x) + 0.5;
    }

    // the order a Shift+Click would place: a dashed line at the pointer's price and what it would do
    let ghostOp: Frame["ghost"] = null;
    if (view.ghost && !held && point) {
      const y = yOf(view.ghost.px);
      if (y != null && y >= INSET && y <= priceH - INSET) {
        const color = !view.ghost.ok ? theme.color("amber") : view.ghost.side === "buy" ? COLORS.up : COLORS.down;
        const w = Math.ceil(widthOf(view.ghost.text)) + 12;
        ghostOp = { y: Math.round(y) + 0.5, x: Math.max(2, Math.min(width - w - 4, point.x + 14)), w, text: view.ghost.text, color, dash: view.ghost.stop ? [8, 3, 2, 3] : [4, 3] };
      }
    }

    let heldOp: Frame["held"] = null;
    if (held) {
      const tone = TONE[held.level.tone];
      const px = this.heldPx(held);
      const y = line(px, tone.color, tone.dash, 1, 1, held.level.label, true, "hot", undefined, placeWord(held.level.placement), { ...levelMeta(held.level, "held"), key: "held", pinned: true });
      if (y != null) {
        const follows = held.live && !held.off;
        if (follows) this.layPlate(held, px, last.c, width - 34);
        heldOp = { y, color: tone.color, plate: follows };
      }
    }

    // One pass for every label that hangs on a price: the plot's names (the desk's own and the R:R boxes') and the axis's tags. The money at risk keeps its
    // row, the rest step aside by the least distance with a leader to their price (the lines themselves never move), and a stack of reference tags becomes one.
    // (the chart's readout is page text on the canvas, left at the top: the names keep under it, or go to the free right of it)
    const fromBoxes = this.boxLabels?.({ width, priceH }) ?? { labels: [], blockers: [] };
    const blockers: Rect[] = [...(this.avoid?.() ?? []), ...fromBoxes.blockers, ...edgeBoxes.map((box) => ({ x: box.x, y: box.y - EDGE_ROW / 2, w: box.w, h: EDGE_ROW }))];
    const readout: Rect[] = this.readout?.() ?? [{ x: 0, y: 0, w: Math.min(width, READOUT_W), h: READOUT_PX + view.headInset }];
    const merged = mergeReferences([...wants, ...fromBoxes.labels], { h: LABEL_H, measure: widthOf, room: width - 8, was: this.lastMerged });
    const merge = { ...merged, items: merged.items.map((item) => (item.id === MERGED_ID ? { ...item, color: MARK_LOOK.reference.color, fill: COLORS.tagBg } : item)) };
    this.lastMerged = merge.merged !== null;
    const plot = layoutLabels(merge.items, { bounds: { x: 0, y: 2, w: width, h: priceH - 2 }, blockers, reserved: readout, previous: this.lastTops });
    const axis = layoutLabels(axisWants, { bounds: { x: 0, y: 0, w: GUTTER, h: priceH }, previous: this.lastTops });
    this.lastTops = new Map([...plot.placed, ...axis.placed].filter((p) => p.moved).map((p) => [p.id, p.y]));
    for (const p of plot.placed) {
      const op = nameOf.get(p.id);
      if (!op) continue;
      op.labelOn = true;
      op.textX = p.x;
      op.labelY = p.y + p.h / 2;
      op.leader = p.leader;
    }
    // a grid's thin line whose row is taken goes without its name
    for (const gone of plot.dropped) {
      const op = nameOf.get(gone.id);
      if (op && gone.still) op.text = "";
    }
    for (const p of axis.placed) {
      const tag = tagOf.get(p.id);
      if (!tag) continue;
      tag.y = p.y + p.h / 2;
      tag.leader = p.leader;
    }
    for (const gone of axis.dropped) {
      const tag = tagOf.get(gone.id);
      if (tag) tag.on = false;
    }
    for (const tag of tags) if (tag.id && tag.on) tagRows.push(tag.y);
    // what stands where the layout put it: the alerts' crosses, the chased orders' dots
    const marksShown: MarkBox[] = [];
    for (const [op, box] of markOf) {
      if (!op.labelOn) continue;
      box.x = op.textX;
      box.y = op.labelY;
      marksShown.push(box);
    }
    const chasingShown: ChasingTag[] = [];
    for (const { tag, op } of chasedOf) {
      if (!op.labelOn) continue;
      tag.x = op.textX + 2 + CHASE_DOT / 2;
      tag.y = op.labelY;
      chasingShown.push(tag);
    }
    const labels: LabelBox[] = [...edgeBoxes, ...plot.placed.filter((p) => p.layer !== "box").map((p) => ({ x: p.x, y: p.y + p.h / 2, w: p.w }))];
    const mergedAt = plot.placed.find((p) => p.id === MERGED_ID);
    const mergedTag = mergedAt ? { box: mergedAt, quotes: merge.quotes, full: width - 8 >= MERGE_FULL_ROOM } : null;
    const laid: LabelPlaced[] = [...plot.placed, ...axis.placed.map((p) => ({ ...p, x: width + p.x }))];
    const placedById = new Map(laid.map((p) => [p.id, p]));
    const dropped = [...plot.dropped.filter((d) => !d.still), ...axis.dropped];

    // The tags of other layers (the volume profile's VAH / POC / VAL), small and under the desk's own: each on the nearest free row to
    // its line, so none covers the last price or another tag, and the grid prices step aside from them
    for (const extra of this.extraTags?.(priceH) ?? []) {
      const whole = widthOf(extra.text) * SMALL_SCALE + 8 <= GUTTER - 2;
      let at = Math.max(7, Math.min(priceH - 7, extra.y));
      for (const step of [0, 1, -1, 2, -2, 3, -3]) {
        const y = extra.y + step * 14;
        if (y >= 7 && y <= priceH - 7 && tagRows.every((row) => Math.abs(row - y) >= 14)) {
          at = y;
          break;
        }
      }
      tagRows.push(at);
      tags.unshift({ id: "", trueY: at, on: true, leader: null, y: at, text: whole ? extra.text : (extra.text.split(" ")[0] ?? extra.text), color: extra.color, filled: false, small: true });
    }

    // The grid's prices are written last, once every tag of the axis has its row: a grid price
    // next to the last-price tag (or a level's, or the crosshair's) would show through its edge.
    const grid: Frame["grid"] = [];
    const step = niceStep(top - bottom, 5);
    for (const p of gridPrices(bottom, top, step)) {
      const raw = yOf(p);
      if (raw == null) continue;
      const y = Math.round(raw) + 0.5;
      if (y < 0 || y > priceH) continue;
      grid.push({ y, text: fmt(p), free: axisLabelFree(y, tagRows) });
    }
    const rows = `${grid.filter((g) => g.free).map((g) => g.y).join(",")}|${grid.filter((g) => !g.free).map((g) => g.y).join(",")}|${tagRows.join(",")}`;
    return { ready: true, width, height, priceH, lines, tags, edges, grid, lastY, lastColor, crossY, syncX, timeTag, held: heldOp, ghost: ghostOp, markBoxes: marksShown, labels, rows, chasing: chasingShown, placed: laid, placedById, dropped, mergedTag };
  }

  /**
   * What the plate of a dragged line says: the new price, the size, how far it is from the last price and what
   * it would realize (src/chartTrade.ts). Laid out again only when the snapped price or the last price changes,
   * not on every frame.
   */
  private layPlate(held: Held, px: number, last: number, room: number) {
    const move = held.level.move;
    if (!move) return;
    if (px === held.px && last === held.ref) return;
    held.px = px;
    held.ref = last;
    const { szDecimals, pxMax } = this.view;
    const color: Record<PlateTone, string> = { side: TONE[held.level.tone].color, text: COLORS.text, dim: COLORS.axis, up: COLORS.up, down: COLORS.down };
    const readings = plateReadings(move, held.level.label, held.level.px, px, last, { px: (value) => pxText(value, szDecimals, pxMax), sz: (value) => fmtFixed(value, szDecimals), fees: this.view.fees });
    // a narrow chart keeps the numbers and drops the faint readings and the captions, then the size, the distance and the R:R: the
    // price, the move and what it would realize (after fees) stay
    const fitted = fitPlate(readings, widthOf, room, PLATE_GAP);
    held.plate.length = 0;
    for (const reading of fitted) held.plate.push({ text: reading.text, color: color[reading.tone], w: widthOf(reading.text) });
    held.plateW = held.plate.reduce((w, part) => w + part.w, 0) + PLATE_GAP * (held.plate.length - 1);
  }

  /** The lines as laid out against the scale the candles are being painted with right now: 0 px apart while they are glued. */
  private probeGlue(f: Frame) {
    const series = this.series;
    if (!series) return;
    let worst = 0;
    for (const op of f.lines) {
      const raw = series.priceToCoordinate(op.px);
      if (raw != null) worst = Math.max(worst, Math.abs(Math.round(raw) + 0.5 - op.y));
    }
    const last = this.view.candles[this.view.candles.length - 1];
    const lastRaw = last ? series.priceToCoordinate(last.c) : null;
    if (lastRaw != null && f.lastY >= 0) worst = Math.max(worst, Math.abs(Math.round(lastRaw) + 0.5 - f.lastY));
    this.glue = { frames: this.glue.frames + 1, worst: Math.max(this.glue.worst, worst) };
    this.onGlue?.(this.glue.frames, this.glue.worst);
  }

  private chartFont(ctx: CanvasRenderingContext2D) {
    ctx.font = FONT;
    ctx.textBaseline = "middle";
  }

  /** The line of a level across the chart: its stroke and, when its name stands off its price, the leader to it. Every line of the frame is painted before any label. */
  private strokeLine(ctx: CanvasRenderingContext2D, op: LineOp, plotW: number) {
    ctx.strokeStyle = op.color;
    ctx.lineWidth = op.width;
    ctx.globalAlpha = 0.9 * op.alpha;
    ctx.setLineDash(op.dash);
    ctx.beginPath();
    ctx.moveTo(op.x0 ?? 0, op.y);
    ctx.lineTo(plotW, op.y);
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.globalAlpha = op.alpha;
    ctx.setLineDash([]);
    // the name stands off its price: a thin leader (the line's colour, 60 %) joins it to the price
    if (op.text !== "" && op.labelOn && op.leader) this.drawLeader(ctx, op.leader, op.color, 0.6 * op.alpha);
    ctx.globalAlpha = 1;
  }

  /**
   * The name of a level on its plate, painted after every line of the frame and on an opaque background, so nothing of any layer shows through it (a line
   * drawn for it, for a neighbour or for the R:R box, a leader, a candle). A line with no name has no plate, nor has one whose name the layout left out
   * for lack of room.
   */
  private drawName(ctx: CanvasRenderingContext2D, op: LineOp) {
    if (op.text === "" || !op.labelOn) return;
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    ctx.globalAlpha = 1;
    const ly = op.labelY;
    // a chased order's tag is filled with its side's colour, its words dark on it, a dot at its left
    const inset = op.chasing ? CHASE_DOT : 0;
    ctx.fillStyle = op.chasing ? op.color : this.tidy ? COLORS.plain : COLORS.tagBg;
    if (this.tidy) {
      ctx.beginPath();
      ctx.roundRect(op.textX, ly - 8, op.textW, 16, 4);
      ctx.fill();
    } else {
      ctx.fillRect(op.textX, ly - 7, op.textW, 14);
      ctx.strokeStyle = op.color;
      ctx.strokeRect(op.textX + 0.5, ly - 6.5, op.textW - 1, 13);
    }
    ctx.fillStyle = op.chasing ? theme.color("canvas") : op.color;
    if (op.chasing) {
      ctx.beginPath();
      ctx.arc(op.textX + 2 + CHASE_DOT / 2, ly, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.textAlign = "left";
    ctx.fillText(op.words, op.textX + 4 + inset, ly + 0.5);
    if (op.money) {
      ctx.fillStyle = op.money.color;
      ctx.fillText(op.money.text, op.textX + 4 + inset + widthOf(op.words), ly + 0.5);
      ctx.fillStyle = op.color;
    }
    // where the order lives, smaller and fainter, after its name
    if (op.place) {
      ctx.save();
      ctx.font = PLACE_FONT;
      ctx.globalAlpha = 0.7;
      ctx.fillText(` ${op.place}`, op.textX + 4 + inset + widthOf(op.words) + (op.money ? widthOf(op.money.text) : 0), ly + 0.5);
      ctx.restore();
    }
  }

  /** The leader of a label that stands off its price: a 1 px line in the level's colour, with a dot where it meets the price. */
  private drawLeader(ctx: CanvasRenderingContext2D, points: readonly Point[], color: string, alpha: number) {
    if (points.length < 2) return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
    ctx.stroke();
    const end = points[points.length - 1];
    ctx.beginPath();
    ctx.arc(end.x, end.y, 1.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /** The one tag that stands for the reference quotes of a stack: the venues' names in their own colours, the prices in the chart's text colour. */
  private drawMerged(ctx: CanvasRenderingContext2D, merged: NonNullable<Frame["mergedTag"]>) {
    const { box, quotes, full } = merged;
    ctx.fillStyle = COLORS.tagBg;
    ctx.fillRect(box.x, box.y, box.w, box.h);
    ctx.strokeStyle = MARK_LOOK.reference.color;
    ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);
    ctx.textAlign = "left";
    let at = box.x + 4;
    const mid = box.y + box.h / 2 + 0.5;
    const put = (text: string, color: string) => {
      ctx.fillStyle = color;
      ctx.fillText(text, at, mid);
      at += widthOf(text);
    };
    quotes.forEach((quote, i) => {
      if (i > 0) put(" · ", COLORS.axis);
      put(full ? quote.venue : quote.short, quote.color);
      put(` ${quote.price}`, COLORS.text);
    });
  }

  // a small grip on a movable line, just left of the price axis
  private drawGrip(ctx: CanvasRenderingContext2D, plotW: number, y: number, color: string, hot: boolean) {
    const row = Math.round(y - 0.5);
    ctx.setLineDash([]);
    ctx.fillStyle = hot ? COLORS.grip : COLORS.tagBg;
    ctx.fillRect(plotW - 14, row - 4, 12, 9);
    ctx.strokeStyle = color;
    ctx.globalAlpha = hot ? 1 : 0.6;
    ctx.strokeRect(plotW - 13.5, row - 3.5, 11, 8);
    ctx.beginPath();
    ctx.moveTo(plotW - 10, row - 0.5);
    ctx.lineTo(plotW - 5, row - 0.5);
    ctx.moveTo(plotW - 10, row + 1.5);
    ctx.lineTo(plotW - 5, row + 1.5);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  private drawPlate(ctx: CanvasRenderingContext2D, held: Held, plotW: number, y: number) {
    const w = Math.round(held.plateW) + 12;
    const x = Math.max(2, plotW - 20 - w);
    const row = Math.round(y - 0.5);
    // above the line; under it near the top, where the readout row is
    const top = row >= 42 ? row - 23 : row + 9;
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.tagBg;
    ctx.fillRect(x, top, w, 15);
    ctx.strokeStyle = TONE[held.level.tone].color;
    ctx.strokeRect(x + 0.5, top + 0.5, w - 1, 14);
    ctx.textAlign = "left";
    let at = x + 6;
    for (const part of held.plate) {
      ctx.fillStyle = part.color;
      ctx.fillText(part.text, at, top + 8);
      at += part.w + PLATE_GAP;
    }
  }

  private gridView: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const f = this.frame;
          if (!f.ready) return;
          ctx.save();
          ctx.strokeStyle = COLORS.grid;
          ctx.lineWidth = 1;
          ctx.setLineDash([]);
          ctx.beginPath();
          for (const row of f.grid) {
            ctx.moveTo(0, row.y);
            ctx.lineTo(f.width, row.y);
          }
          ctx.stroke();
          ctx.restore();
        }),
    }),
  };

  /** The lines: every price line of the desk across the chart, the leaders and the grips. No label is painted here (they come after, on the top layer). */
  private levelsView: IPrimitivePaneView = {
    zOrder: () => "normal",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const f = this.frame;
          if (!f.ready) return;
          ctx.save();
          this.chartFont(ctx);
          if (this.paintLines) {
            // Crosshair Sync: the vertical line of another chart's crosshair, drawn as the library draws its own (dashed, the crosshair's grey, the whole pane)
            if (f.syncX !== null) {
              ctx.strokeStyle = COLORS.cross;
              ctx.setLineDash([4, 4]);
              ctx.beginPath();
              ctx.moveTo(f.syncX, 0);
              ctx.lineTo(f.syncX, f.height);
              ctx.stroke();
              ctx.setLineDash([]);
            }
            ctx.beginPath();
            ctx.rect(0, 0, f.width, f.priceH + 12);
            ctx.clip();
            // the last price: a dotted line across the chart
            if (f.lastY >= 0) {
              ctx.strokeStyle = f.lastColor;
              ctx.globalAlpha = 0.55;
              ctx.setLineDash([1, 2]);
              ctx.beginPath();
              ctx.moveTo(0, f.lastY);
              ctx.lineTo(f.width, f.lastY);
              ctx.stroke();
              ctx.globalAlpha = 1;
            }
            for (const op of f.lines) {
              this.strokeLine(ctx, op, f.width);
              if (op.grip !== "none") this.drawGrip(ctx, f.width, op.y, op.color, op.grip === "hot");
            }
            // the order a Shift+Click would place: its dashed line at the pointer's price (its words come with the labels)
            const ghost = f.ghost;
            if (ghost) {
              ctx.strokeStyle = ghost.color;
              ctx.globalAlpha = 0.9;
              ctx.setLineDash(ghost.dash);
              ctx.beginPath();
              ctx.moveTo(0, ghost.y);
              ctx.lineTo(f.width, ghost.y);
              ctx.stroke();
              ctx.setLineDash([]);
              ctx.globalAlpha = 1;
            }
            if (f.mergedTag?.box.leader) this.drawLeader(ctx, f.mergedTag.box.leader, MARK_LOOK.reference.color, 0.6);
          }
          ctx.restore();
          if (this.probing) this.probeGlue(f);
        }),
    }),
  };

  /** The labels, painted after every line of the frame (the desk's and the R:R boxes') on opaque backgrounds: the names of the levels, the reference tag, the plates of the pointer. */
  private topView: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const f = this.frame;
          if (!f.ready) return;
          ctx.save();
          this.chartFont(ctx);
          for (const op of f.lines) this.drawName(ctx, op);
          if (f.mergedTag) this.drawMerged(ctx, f.mergedTag);
          // a tag at the edge for a level off the chart: on its own backdrop, so no line runs through its words
          for (const op of f.edges) {
            const w = widthOf(op.text);
            ctx.globalAlpha = 1;
            ctx.fillStyle = COLORS.tagBg;
            ctx.fillRect(op.x - 2, op.y - 6, w + 4, 12);
            ctx.globalAlpha = op.alpha;
            if (this.tidy) {
              // its own frame: a tag, not the name of the line behind it
              ctx.strokeStyle = op.color;
              ctx.lineWidth = 1;
              ctx.setLineDash([]);
              ctx.strokeRect(Math.round(op.x) - 2.5, Math.round(op.y) - 6.5, Math.round(w) + 5, 13);
            }
            ctx.fillStyle = op.color;
            ctx.textAlign = "left";
            ctx.fillText(op.text, op.x, op.y);
          }
          ctx.globalAlpha = 1;
          // the time under the crosshair: a tag at the foot of the pane, above the axis and its tick labels
          const timeTag = f.timeTag;
          if (timeTag) {
            const top = f.height - 18;
            ctx.fillStyle = COLORS.tagBg;
            ctx.fillRect(timeTag.x, top, timeTag.w, 14);
            ctx.strokeStyle = COLORS.cross;
            ctx.strokeRect(timeTag.x + 0.5, top + 0.5, timeTag.w - 1, 13);
            ctx.fillStyle = COLORS.text;
            ctx.textAlign = "center";
            ctx.fillText(timeTag.text, timeTag.x + timeTag.w / 2, top + 7.5);
          }
          // the words of the order a Shift+Click would place
          const ghost = f.ghost;
          if (ghost) {
            const top = ghost.y >= 42 ? ghost.y - 23 : ghost.y + 9;
            ctx.fillStyle = COLORS.tagBg;
            ctx.fillRect(ghost.x, top, ghost.w, 15);
            ctx.strokeStyle = ghost.color;
            ctx.strokeRect(ghost.x + 0.5, top + 0.5, ghost.w - 1, 14);
            ctx.fillStyle = ghost.color;
            ctx.textAlign = "left";
            ctx.fillText(ghost.text, ghost.x + 6, top + 8);
          }
          // the held line has the pointer to itself: its plate says what the crosshair would
          const held = this.view.held;
          if (held && f.held?.plate) this.drawPlate(ctx, held, f.width, f.held.y);
          ctx.restore();
        }),
    }),
  };

  private axisGridView: IPrimitivePaneView = {
    zOrder: () => "normal",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const f = this.frame;
          if (!f.ready) return;
          ctx.save();
          this.chartFont(ctx);
          ctx.fillStyle = COLORS.axis;
          ctx.textAlign = "left";
          for (const row of f.grid) if (row.free) ctx.fillText(row.text, 6, row.y);
          ctx.restore();
        }),
    }),
  };

  private axisTagView: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          const f = this.frame;
          if (!f.ready) return;
          const w = mediaSize.width;
          ctx.save();
          this.chartFont(ctx);
          ctx.setLineDash([]);
          // a tag that stands off its price has a leader to it: all the leaders first, then the tags, so a leader never shows through another tag
          if (this.paintLines) for (const tag of f.tags) if (tag.leader && (!tag.id || tag.on)) this.drawLeader(ctx, tag.leader, tag.color, 0.6);
          for (const tag of f.tags) {
            // a tag the layout left out for lack of room is not drawn
            if (tag.id && !tag.on) continue;
            ctx.fillStyle = tag.filled ? tag.color : COLORS.tagBg;
            if (this.tidy) {
              // a price on the axis is a rounded plate: the last price in its colour, the others on the tag's ground with a tint of theirs
              ctx.beginPath();
              ctx.roundRect(1, tag.y - 8, w - 3, 16, 4);
              ctx.fill();
              if (!tag.filled) {
                ctx.save();
                ctx.globalAlpha = 0.16;
                ctx.fillStyle = tag.color;
                ctx.fill();
                ctx.restore();
              }
            } else {
              ctx.fillRect(1, tag.y - 7, w - 2, 14);
              ctx.strokeStyle = tag.color;
              ctx.strokeRect(1.5, tag.y - 6.5, w - 3, 13);
            }
            ctx.fillStyle = tag.filled ? theme.color("canvas") : tag.color;
            ctx.textAlign = "left";
            if (tag.small) ctx.font = TAG_FONT;
            ctx.fillText(tag.text, 5, tag.y + 0.5);
            if (tag.small) ctx.font = FONT;
          }
          ctx.restore();
        }),
    }),
  };

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.gridView, this.levelsView, this.topView];
  }

  priceAxisPaneViews(): readonly IPrimitivePaneView[] {
    return [this.axisGridView, this.axisTagView];
  }
}
