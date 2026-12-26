// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The user's drawings on a candle series: trend lines, rectangles, Fibonacci retracements and
// extensions, parallel channels, text notes and R:R boxes, and the one in progress. A horizontal
// line is a mark of the desk layer (it has a price on the axis); everything else is drawn here, at
// times and prices, so a drawing keeps its place when the chart is zoomed or moved. A drawing that
// has an alert wears a bell: an outline while the alert waits, filled once it fired.

import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, Time } from "lightweight-charts";
import { timeToLogical } from "./chart";
import { BOTTOM_MARGIN, COLORS, FONT, textWidth } from "./chartDesk";
import { LABEL_H, LAYER_PRIORITY, type LabelInput, type LabelPlaced, type Point, type Rect } from "./chartLabelLayout";
import { READOUT_PX } from "./chartOverlayLayer";
import { logicalX } from "./chartFlow";
import { measure, measureLines } from "./measure";
import { panelLines, type BoxSizing, type FeeRates, type PanelLine, type RiskLive, type Tone } from "./rrLive";
import type { BellState } from "./drawingAlerts";
import { channelOf, fibExtLevels, fibLevels, ratioText, reachEnds } from "./drawingGeometry";
import { EMPTY_BOOK, dashArray, resolveStyle, type DrawStyle, type StyleBook } from "./drawingStyle";
import { NOTE_HEIGHT, drawingHandles, noteWidth, toolPoints, type DrawPoint, type Drawing, type DrawingKind, type XY } from "./drawings";
import { fmtFixed, pxDecimals } from "./format";
import { boxLevels, isRiskKind, rMultiple, rText } from "./riskBox";
import type { Candle } from "./types";
import { theme } from "./theme/theme";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

export interface DraftDrawing {
  kind: DrawingKind;
  /** the points clicked so far */
  points: DrawPoint[];
  /** where the pointer is: the drawing so far ends there */
  to: DrawPoint | null;
}

/** What the plan says of an R:R box, as text to write on its lines. */
export interface RiskCaptions {
  stop: string;
  targets: string[];
  /** the size the plan gave the box: the chart writes the same one as the panel under it (see `sizingWords` of src/rrLive.ts) */
  sizing?: BoxSizing;
  /** why the plan's order cannot be sent (below the exchange's minimum, more margin than is free); the box's EXECUTE is then off and says so */
  blocked?: string | null;
}

/** The live numbers of a box with what they were worked out from: drawn on the box as the panel beside it. */
export interface RiskLiveView {
  live: RiskLive;
  rates: FeeRates;
  equity: number | null;
  /** why the box cannot be sent now (a replay, a spot pair, no link, stale data); null when it can */
  blocked: string | null;
  /** the size the plan gave this box (its `live` numbers are worked out for it); null while the plan has not answered and the estimate stands */
  sizing: BoxSizing | null;
}

/** A button on an R:R box, where the last frame drew it. */
export interface RiskButton {
  id: string;
  action: "execute" | "close" | "flip";
  x: number;
  y: number;
  w: number;
  h: number;
  enabled: boolean;
  hint: string;
}

export interface DrawLayerView {
  candles: readonly Candle[];
  interval: number;
  drawings: readonly Drawing[];
  selectedId: string | null;
  draft: DraftDrawing | null;
  /** the looks the user chose for the tools */
  styles: StyleBook;
  /** the bell of each drawing that has an alert */
  bells: Readonly<Record<string, BellState>>;
  /** the dollars of the plan, by box */
  captions: Readonly<Record<string, RiskCaptions>>;
  szDecimals: number;
  pxMax: number;
  /** the handle of the selected drawing under the pointer */
  hotHandle: string | null;
  /** the live numbers of each R:R box, by box */
  live: Readonly<Record<string, RiskLiveView>>;
  /** the market's name, for the size the panel of a box writes */
  marketName: string;
  /** why a box cannot be sent now, the same for every box of the chart */
  blocked: string | null;
  /** the button of a box the pointer is on ("id:action") */
  hotButton: string | null;
  /** the box a press and drag of the R:R tool is stretching, drawn as a preview until the button comes up */
  stretch: Drawing | null;
  /** places on the pane other layers keep their tags in: a box's panel stands where it covers none of them when it can */
  avoid: () => { x: number; y: number; w: number; h: number }[];
  /** where the layout of the chart's labels put a label of a box (its tags and its panel): null while it has none, and for a label it left out */
  placed: (id: string) => LabelPlaced | null;
  /** where the page's own text over the top of the chart (the readout and its info line, on a backdrop) ends, px: a panel stands under it */
  headBottom: () => number;
}

/** What the panel of a box says, how big it is and the places it may stand in, the best first. */
interface PanelPlan {
  lines: PanelLine[];
  w: number;
  h: number;
  execW: number;
  flipW: number;
  closeW: number;
  rowH: number;
  lineH: number;
  alts: Point[];
}

const HANDLE = 3.5;
const bellColor = () => theme.color("amber");

/** The draft of a tool as a drawing to draw: what the clicks and the pointer make of it so far. */
export function draftAsDrawing(draft: DraftDrawing): Drawing | null {
  const to = draft.to;
  const [first, second] = draft.points;
  if (!first || !to) return null;
  const need = toolPoints(draft.kind);
  if (need === 1) return null;
  if (draft.points.length === 1) return { id: "draft", kind: need === 2 ? draft.kind : "trend", a: first, b: to };
  if (draft.points.length === 2 && second) return { id: "draft", kind: draft.kind, a: first, b: second, c: to };
  return null;
}

export class DrawLayer implements ISeriesPrimitive<Time> {
  view: DrawLayerView = { candles: [], interval: 60_000, drawings: [], selectedId: null, draft: null, styles: EMPTY_BOOK, bells: {}, captions: {}, szDecimals: 2, pxMax: 6, hotHandle: null, live: {}, marketName: "", blocked: null, hotButton: null, stretch: null, avoid: () => [], placed: () => null, headBottom: () => READOUT_PX };
  /** the buttons of the R:R boxes as the last frame drew them */
  buttons: RiskButton[] = [];
  /** the words each box's panel wrote in the last frame, by box, and where it stood */
  panelText: Record<string, string[]> = {};
  panelRect: Record<string, { x: number; y: number; w: number; h: number }> = {};
  /** where each name tag of a box (ENTRY, STOP, TP1...) stood in the last frame, for the tests */
  tagRects: { id: string; text: string; x: number; y: number; w: number; h: number }[] = [];
  /** told what the last frame drew of the boxes, as JSON: the tests read it from the page (null: no box on the chart) */
  onFrame: ((summary: string | null) => void) | null = null;
  private paneW = 0;
  private paneH = 0;
  /** the lines of the boxes (and their handles) are painted; the tests that compare the chart with and without them switch it off (`ChartView.probePaint`) */
  paintLines = true;
  /**
   * What the normal pass leaves for the top one: the tags and the panels of the R:R boxes. Every line of the chart (the desk's and the boxes') is painted before any
   * label, and a label is painted on an opaque background, so no line, leader, handle or candle shows through a label.
   */
  private deferred: ((ctx: CanvasRenderingContext2D) => void)[] = [];
  /** the normal pass drew a frame, which the top pass finishes */
  private pending = false;
  /** the panels as the last layout wanted them: the paint reads them again, it does not work the numbers out twice */
  private panels = new Map<string, PanelPlan>();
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
  }

  refresh() {
    this.update?.();
  }

  updateAllViews() {}

  /** A point of a drawing on the pane; null while the chart has no scale for it. */
  project = (point: DrawPoint): XY | null => {
    const logical = timeToLogical(this.view.candles, this.view.interval, point.t);
    if (logical == null || !this.chart || !this.series) return null;
    const x = logicalX(this.chart.timeScale(), logical);
    const y = this.series.priceToCoordinate(point.px);
    return x == null || y == null ? null : { x, y };
  };

  /** The button of an R:R box under a point of the pane, if any. */
  buttonAt(x: number, y: number): RiskButton | null {
    for (const button of this.buttons) if (x >= button.x && x <= button.x + button.w && y >= button.y && y <= button.y + button.h) return button;
    return null;
  }

  /** The button of a box by its name, wherever this frame has it (null: the box is gone). */
  buttonOf(id: string, action: RiskButton["action"]): RiskButton | null {
    return this.buttons.find((button) => button.id === id && button.action === action) ?? null;
  }

  /** The handle of the selected drawing within `reach` px of a pointer, the nearest one. */
  handleAt(drawing: Drawing | null, x: number, y: number, reach = 7): string | null {
    if (!drawing) return null;
    let best: string | null = null;
    let nearest = reach;
    for (const handle of drawingHandles(drawing)) {
      const at = this.project(handle.at);
      if (!at) continue;
      const distance = Math.hypot(at.x - x, at.y - y);
      if (distance <= nearest) {
        best = handle.id;
        nearest = distance;
      }
    }
    return best;
  }

  private px(px: number): string {
    return fmtFixed(px, pxDecimals(px, this.view.szDecimals, this.view.pxMax));
  }

  private look(drawing: Drawing): DrawStyle {
    return resolveStyle(drawing.kind, drawing.style, this.view.styles);
  }

  private pen(ctx: CanvasRenderingContext2D, style: DrawStyle, selected: boolean, draft: boolean, forceDash?: number[]) {
    ctx.strokeStyle = style.color;
    ctx.lineWidth = style.width + (selected ? 0.75 : 0);
    ctx.setLineDash(draft ? [4, 3] : (forceDash ?? dashArray(style.dash, style.width)));
  }

  private line(ctx: CanvasRenderingContext2D, from: XY, to: XY) {
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  }

  /**
   * Where a name tag of a box stands: at `x`, or further left where that would put it on a tag of the overlays (the rail on the right edge, the
   * session names), so the chart's own tags never hide each other. Never left of the pane's edge.
   */
  private clearOfTags(x: number, y: number, w: number): number {
    const taken = this.view.avoid();
    // a tag that would run past the pane's right edge is pulled back inside it
    let at = this.paneW > 0 ? Math.min(x, this.paneW - 2 - w) : x;
    for (let pass = 0; pass < 6; pass += 1) {
      const hit = taken.find((other) => at < other.x + other.w && at + w > other.x && y - 7 < other.y + other.h && y + 7 > other.y);
      if (!hit) break;
      at = hit.x - 4 - w;
    }
    return Math.max(2, at);
  }

  /** A text tag: the price or the name of a line, on the chart's own tag plate. */
  private tag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, filled = false) {
    const w = Math.ceil(ctx.measureText(text).width) + 8;
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    ctx.fillStyle = filled ? color : COLORS.tagBg;
    ctx.fillRect(x, y - 7, w, 14);
    ctx.strokeStyle = color;
    ctx.strokeRect(x + 0.5, y - 6.5, w - 1, 13);
    ctx.fillStyle = filled ? theme.color("canvas") : color;
    ctx.textAlign = "left";
    ctx.fillText(text, x + 4, y + 0.5);
    return w;
  }

  private bell(ctx: CanvasRenderingContext2D, cx: number, cy: number, state: BellState) {
    if (state === "none") return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = bellColor();
    ctx.fillStyle = bellColor();
    ctx.beginPath();
    ctx.moveTo(cx - 5, cy + 3.5);
    ctx.lineTo(cx + 5, cy + 3.5);
    ctx.lineTo(cx + 3.5, cy + 2.5);
    ctx.bezierCurveTo(cx + 3.5, cy - 1, cx + 3, cy - 4.5, cx, cy - 4.5);
    ctx.bezierCurveTo(cx - 3, cy - 4.5, cx - 3.5, cy - 1, cx - 3.5, cy + 2.5);
    ctx.closePath();
    if (state === "fired") ctx.fill();
    else {
      ctx.fillStyle = COLORS.tagBg;
      ctx.fill();
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(cx, cy + 5.8, 1.3, 0, Math.PI * 2);
    ctx.fillStyle = bellColor();
    ctx.fill();
    ctx.restore();
  }

  private handles(ctx: CanvasRenderingContext2D, drawing: Drawing, color: string) {
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    for (const handle of drawingHandles(drawing)) {
      const at = this.project(handle.at);
      if (!at) continue;
      const hot = this.view.hotHandle === handle.id;
      ctx.fillStyle = hot ? color : COLORS.tagBg;
      ctx.strokeStyle = color;
      ctx.fillRect(at.x - HANDLE, at.y - HANDLE, HANDLE * 2, HANDLE * 2);
      ctx.strokeRect(at.x - HANDLE, at.y - HANDLE, HANDLE * 2, HANDLE * 2);
    }
  }

  /** One drawing: the strokes of its kind, then its bell and, selected, its handles. */
  private draw(ctx: CanvasRenderingContext2D, drawing: Drawing, selected: boolean, draft: boolean, width: number) {
    const style = this.look(drawing);
    const a = this.project(drawing.a);
    const b = drawing.b ? this.project(drawing.b) : null;
    const c = drawing.c ? this.project(drawing.c) : null;
    let bell: XY | null = null;
    ctx.font = FONT;
    ctx.textBaseline = "middle";
    if (drawing.kind === "hline") {
      if (a) bell = { x: width - 14, y: a.y - 9 };
    } else if (!a) {
      return;
    } else if (drawing.kind === "trend" && b) {
      this.pen(ctx, style, selected, draft);
      const [from, to] = reachEnds(a, b, drawing.extend ?? "none");
      this.line(ctx, from, to);
      bell = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - 10 };
    } else if (drawing.kind === "rect" && b) {
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.abs(b.x - a.x);
      const h = Math.abs(b.y - a.y);
      ctx.fillStyle = withAlpha(style.color, 0.1);
      ctx.fillRect(x, y, w, h);
      this.pen(ctx, style, selected, draft);
      ctx.strokeRect(x + 0.5, y + 0.5, w, h);
      bell = { x: x + w - 10, y: y + 10 };
    } else if (drawing.kind === "fib" && b && drawing.b) {
      bell = this.fib(ctx, drawing, a, b, style, selected, draft);
    } else if (drawing.kind === "fibext" && b && c && drawing.b && drawing.c) {
      bell = this.fibExt(ctx, drawing, a, b, c, style, selected, draft);
    } else if (drawing.kind === "channel" && b && c) {
      bell = this.channel(ctx, drawing, style, selected, draft);
    } else if (drawing.kind === "note") {
      this.note(ctx, drawing, a, style, selected);
    } else if (drawing.kind === "measure" && b && drawing.b) {
      this.measureTool(ctx, drawing, a, b, selected, draft);
    } else if (isRiskKind(drawing.kind) && b) {
      this.risk(ctx, drawing, a, style, selected, draft);
    }
    const state = this.view.bells[drawing.id];
    if (state && bell) this.bell(ctx, bell.x, bell.y, state);
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    if (selected && !draft && this.paintLines) this.handles(ctx, drawing, style.color);
  }

  private fib(ctx: CanvasRenderingContext2D, drawing: Drawing, a: XY, b: XY, style: DrawStyle, selected: boolean, draft: boolean): XY | null {
    const levels = fibLevels(drawing.a, drawing.b as DrawPoint, drawing.extra === true);
    const left = Math.min(a.x, b.x);
    const right = Math.max(a.x, b.x);
    // the move itself, dotted
    ctx.strokeStyle = withAlpha(style.color, 0.55);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    this.line(ctx, a, b);
    let previous: number | null = null;
    levels.forEach((level, i) => {
      const at = this.project({ t: drawing.a.t, px: level.px });
      if (!at) return;
      if (previous !== null && i % 2 === 1) {
        ctx.fillStyle = withAlpha(style.color, 0.05);
        ctx.fillRect(left, Math.min(previous, at.y), right - left, Math.abs(at.y - previous));
      }
      previous = at.y;
      this.pen(ctx, style, selected && (level.ratio === 0 || level.ratio === 1), draft);
      this.line(ctx, { x: left, y: at.y }, { x: right, y: at.y });
      if (style.label) {
        ctx.fillStyle = style.color;
        ctx.textAlign = "left";
        ctx.fillText(`${ratioText(level.ratio)} (${this.px(level.px)})`, left + 4, at.y - 6);
      }
    });
    return { x: right - 10, y: (levels[0] ? (this.project({ t: drawing.a.t, px: levels[0].px })?.y ?? a.y) : a.y) - 10 };
  }

  private fibExt(ctx: CanvasRenderingContext2D, drawing: Drawing, a: XY, b: XY, c: XY, style: DrawStyle, selected: boolean, draft: boolean): XY | null {
    const levels = fibExtLevels(drawing.a, drawing.b as DrawPoint, drawing.c as DrawPoint);
    const left = Math.min(a.x, b.x, c.x);
    const right = Math.max(a.x, b.x, c.x);
    ctx.strokeStyle = withAlpha(style.color, 0.55);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    this.line(ctx, a, b);
    this.line(ctx, b, c);
    let top: XY | null = null;
    for (const level of levels) {
      const at = this.project({ t: drawing.a.t, px: level.px });
      if (!at) continue;
      this.pen(ctx, style, selected && (level.ratio === 0 || level.ratio === 1), draft);
      this.line(ctx, { x: left, y: at.y }, { x: right, y: at.y });
      if (style.label) {
        ctx.fillStyle = style.color;
        ctx.textAlign = "left";
        ctx.fillText(`${ratioText(level.ratio)} (${this.px(level.px)})`, left + 4, at.y - 6);
      }
      if (!top || at.y < top.y) top = at;
    }
    return top ? { x: right - 10, y: top.y - 10 } : null;
  }

  private channel(ctx: CanvasRenderingContext2D, drawing: Drawing, style: DrawStyle, selected: boolean, draft: boolean): XY | null {
    const channel = channelOf(drawing.a, drawing.b as DrawPoint, drawing.c as DrawPoint);
    if (!channel) return null;
    const ends = (seg: { t1: number; p1: number; t2: number; p2: number }): [XY, XY] | null => {
      const from = this.project({ t: seg.t1, px: seg.p1 });
      const to = this.project({ t: seg.t2, px: seg.p2 });
      return from && to ? reachEnds(from, to, drawing.extend ?? "none") : null;
    };
    const base = ends(channel.base);
    const parallel = ends(channel.parallel);
    if (!base || !parallel) return null;
    ctx.fillStyle = withAlpha(style.color, 0.06);
    ctx.beginPath();
    ctx.moveTo(base[0].x, base[0].y);
    ctx.lineTo(base[1].x, base[1].y);
    ctx.lineTo(parallel[1].x, parallel[1].y);
    ctx.lineTo(parallel[0].x, parallel[0].y);
    ctx.closePath();
    ctx.fill();
    this.pen(ctx, style, selected, draft);
    this.line(ctx, base[0], base[1]);
    this.line(ctx, parallel[0], parallel[1]);
    if (drawing.middle) {
      const middle = ends(channel.middle);
      if (middle) {
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;
        this.line(ctx, middle[0], middle[1]);
      }
    }
    const upper = ends(channel.upper);
    return upper ? { x: (upper[0].x + upper[1].x) / 2, y: (upper[0].y + upper[1].y) / 2 - 10 } : null;
  }

  private note(ctx: CanvasRenderingContext2D, drawing: Drawing, at: XY, style: DrawStyle, selected: boolean) {
    const text = drawing.text || "Note";
    const w = noteWidth(drawing.text ?? "");
    ctx.setLineDash([]);
    if (style.label) {
      ctx.fillStyle = COLORS.tagBg;
      ctx.fillRect(at.x, at.y - NOTE_HEIGHT / 2, w, NOTE_HEIGHT);
      ctx.strokeStyle = style.color;
      ctx.lineWidth = selected ? 1.75 : 1;
      ctx.strokeRect(at.x + 0.5, at.y - NOTE_HEIGHT / 2 + 0.5, w - 1, NOTE_HEIGHT - 1);
    } else if (selected) {
      ctx.strokeStyle = withAlpha(style.color, 0.6);
      ctx.lineWidth = 1;
      ctx.strokeRect(at.x + 0.5, at.y - NOTE_HEIGHT / 2 + 0.5, w - 1, NOTE_HEIGHT - 1);
    }
    ctx.fillStyle = drawing.text ? style.color : withAlpha(style.color, 0.5);
    ctx.textAlign = "left";
    ctx.fillText(text, at.x + 5, at.y + 0.5);
  }

  /** A measurement: the box between its two points, an arrow along the move and what it came to in price, percent, bps, candles and time. */
  private measureTool(ctx: CanvasRenderingContext2D, drawing: Drawing, a: XY, b: XY, selected: boolean, draft: boolean) {
    const to = drawing.b as DrawPoint;
    const move = measure(drawing.a, to, this.view.interval);
    const color = move.up ? COLORS.up : COLORS.down;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.abs(b.x - a.x);
    const h = Math.abs(b.y - a.y);
    ctx.fillStyle = withAlpha(color, 0.1);
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = withAlpha(color, selected ? 0.9 : 0.55);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.strokeRect(x + 0.5, y + 0.5, w, h);
    ctx.setLineDash(draft ? [4, 3] : []);
    ctx.strokeStyle = color;
    ctx.lineWidth = selected ? 1.75 : 1.25;
    this.line(ctx, a, b);
    // the arrow head at the end of the move
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - 8 * Math.cos(angle - 0.4), b.y - 8 * Math.sin(angle - 0.4));
    ctx.lineTo(b.x - 8 * Math.cos(angle + 0.4), b.y - 8 * Math.sin(angle + 0.4));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    // the readout stands beside the end of the move, inside the pane
    const decimals = pxDecimals(drawing.a.px, this.view.szDecimals, this.view.pxMax);
    const lines = measureLines(move, (abs) => fmtFixed(abs, decimals));
    const tw = Math.max(...lines.map((line) => ctx.measureText(line).width)) + 12;
    const th = lines.length * 13 + 6;
    const room = this.paneW || 1e6;
    let tx = b.x >= a.x ? b.x + 10 : b.x - tw - 10;
    if (tx + tw > room - 4) tx = Math.max(4, b.x - tw - 10);
    if (tx < 4) tx = 4;
    const ty = Math.max(4, Math.min((this.paneH || 1e6) - th - 4, b.y - th / 2));
    ctx.fillStyle = COLORS.tagBg;
    ctx.fillRect(tx, ty, tw, th);
    ctx.strokeStyle = color;
    ctx.strokeRect(tx + 0.5, ty + 0.5, tw - 1, th - 1);
    ctx.textAlign = "left";
    lines.forEach((line, i) => {
      ctx.fillStyle = i === 0 ? color : COLORS.text;
      ctx.fillText(line, tx + 6, ty + 10 + i * 13);
    });
  }

  /** The levels of a box on the pane: its rows and its edges. Null while the chart has no scale for one of them. */
  private riskGeometry(drawing: Drawing, a: XY) {
    const levels = boxLevels(drawing);
    if (!levels || !isRiskKind(drawing.kind)) return null;
    const kind = drawing.kind;
    const at = (px: number): number | null => this.project({ t: drawing.a.t, px })?.y ?? null;
    const entryY = at(levels.entry);
    const stopY = at(levels.stop);
    const farthest = levels.targets.reduce((best, target) => (kind === "long" ? Math.max(best, target.px) : Math.min(best, target.px)), levels.targets[0].px);
    const farY = at(farthest);
    if (entryY === null || stopY === null || farY === null) return null;
    const b = drawing.b ? this.project(drawing.b) : null;
    if (!b) return null;
    return { levels, kind, at, entryY, stopY, farY, left: Math.min(a.x, b.x), right: Math.max(a.x, b.x) };
  }

  /** The tags of a box, in the order of their importance: the entry, the stop, then each target. */
  private riskTags(drawing: Drawing, geometry: NonNullable<ReturnType<DrawLayer["riskGeometry"]>>) {
    const { levels, kind, at, entryY, stopY } = geometry;
    const captions = this.view.captions[drawing.id];
    const rOf = (px: number) => rText(rMultiple(kind, levels.entry, levels.stop, px));
    const tags: { key: string; y: number; color: string; text: string; dash: number[]; force: boolean }[] = [
      { key: "entry", y: entryY, color: COLORS.entry, text: `ENTRY ${this.px(levels.entry)}`, dash: [], force: true },
      { key: "stop", y: stopY, color: COLORS.down, text: `STOP ${this.px(levels.stop)} ${rOf(levels.stop)}${captions?.stop ? ` ${captions.stop}` : ""}`, dash: [6, 3], force: true },
    ];
    levels.targets.forEach((target, i) => {
      const y = at(target.px);
      if (y === null) return;
      tags.push({ key: `tp${i}`, y, color: COLORS.up, text: `TP${i + 1} ${this.px(target.px)} ${rOf(target.px)} ${Math.round(target.share * 100) / 100}%${captions?.targets[i] ? ` ${captions.targets[i]}` : ""}`, dash: [6, 3], force: false });
    });
    return tags;
  }

  /**
   * The panel of an R:R box: its EXECUTE button, the arrows that turn it over and the cross that takes it away, over the
   * numbers it works out for itself (size, risk, reward-to-risk, net P&L after fees, the average entry and the liquidation
   * estimate). It stands beside the box, on the right of it when there is room, else on its left, else inside it: the
   * places it may stand in are listed best first, and the layout of the chart's labels takes the first that is free.
   */
  private panelPlan(drawing: Drawing, left: number, right: number, entryY: number): PanelPlan {
    const entry = this.view.live[drawing.id];
    const kind = drawing.kind === "long" ? "long" : "short";
    const lines: PanelLine[] = entry
      ? panelLines({ kind, name: this.view.marketName, live: entry.live, equity: entry.equity, rates: entry.rates, fmtPx: (px) => this.px(px), fmtSize: (size) => fmtFixed(size, Math.max(0, this.view.szDecimals)), compact: (this.paneH || 1e6) < 300, sizing: entry.sizing })
      : [[{ text: kind.toUpperCase(), tone: "head" }, { text: " working out…", tone: "dim" }]];
    const lineH = 13;
    const widths = lines.map((line) => line.reduce((sum, part) => sum + textWidth(part.text), 0));
    const execW = Math.ceil(textWidth("EXECUTE")) + 12;
    const flipW = 18;
    const closeW = 16;
    const buttonsW = execW + flipW + closeW + 8;
    const w = Math.ceil(Math.max(buttonsW, ...widths)) + 12;
    const rowH = 16;
    const h = rowH + 8 + lines.length * lineH + 3;
    const paneW = this.paneW || 1e6;
    const paneH = this.paneH || 1e6;
    // where the panel stands: beside the box (right, then left), centred on its entry, at the top or at the bottom of the pane
    // under the chart's own readout row, which takes the top of the pane (and the first of the places is its centre on the entry)
    const roof = Math.max(READOUT_PX, this.view.headBottom() + 2);
    const floor = paneH - h - 4 >= roof ? roof : 4;
    const clampY = (value: number) => Math.max(floor, Math.min(paneH - h - 4, value));
    const taken = this.view.avoid();
    const places: { x: number; y: number; penalty: number }[] = [];
    for (const [i, x] of [right + 8, left - w - 8, Math.max(4, Math.min(paneW - w - 4, right - w - 6))].entries()) {
      if (x < 4 || x + w > paneW - 4) continue;
      for (const [j, y] of [clampY(entryY - h / 2), floor, paneH - h - 4].entries()) places.push({ x, y: clampY(y), penalty: i * 40 + j * 8 + (i === 2 ? 4000 : 0) });
    }
    if (places.length === 0) places.push({ x: Math.max(4, Math.min(paneW - w - 4, right + 8)), y: clampY(entryY - h / 2), penalty: 0 });
    // a place that stands on a tag of the overlays has a twin pushed left of the tag (a few pixels are all it takes where the box ends at the rail)
    for (const place of [...places]) {
      let at = place.x;
      for (let pass = 0; pass < 4; pass += 1) {
        const hit = taken.find((t) => at < t.x + t.w && at + w > t.x && place.y < t.y + t.h && place.y + h > t.y);
        if (!hit) break;
        at = hit.x - 4 - w;
      }
      if (at !== place.x && at >= 4) places.push({ x: at, y: place.y, penalty: place.penalty + 12 });
    }
    places.sort((p, q) => p.penalty - q.penalty);
    return { lines, w, h, execW, flipW, closeW, rowH, lineH, alts: places.map((place) => ({ x: place.x, y: place.y })) };
  }

  /**
   * The labels the R:R boxes of this chart want on the pane, for the one layout pass of the chart (src/chartLabelLayout.ts): the panel of each
   * box (with its EXECUTE button: it stands first in its group and nothing covers it, and nothing stands on the way the pointer takes from the
   * box's entry to the button) and the tags of its entry, stop and targets. Called by the desk layer when it lays the frame out.
   */
  wanted(geometry: { width: number; priceH: number }): { labels: LabelInput[]; blockers: Rect[] } {
    this.paneW = geometry.width;
    this.paneH = geometry.priceH;
    this.panels = new Map();
    const out: LabelInput[] = [];
    // the handles of the selected box (the stop's and the targets' stand in the middle of their lines): no tag is laid over one
    const blockers: Rect[] = [];
    for (const drawing of this.view.drawings) {
      if (!isRiskKind(drawing.kind) || !drawing.b) continue;
      const a = this.project(drawing.a);
      const box = a ? this.riskGeometry(drawing, a) : null;
      if (!box) continue;
      const style = this.look(drawing);
      const entryId = `box:${drawing.id}:entry`;
      if (drawing.id === this.view.selectedId) {
        for (const handle of drawingHandles(drawing)) {
          if (handle.id !== "stop" && !handle.id.startsWith("target:")) continue;
          const at = this.project(handle.at);
          if (at) blockers.push({ x: at.x - HANDLE - 1, y: at.y - HANDLE - 1, w: 2 * HANDLE + 2, h: 2 * HANDLE + 2 });
        }
      }
      if (style.label) {
        this.riskTags(drawing, box).forEach((tag, i) => {
          // a level off the price area has no row to stand on
          if (tag.y < 0 || tag.y > geometry.priceH) return;
          const w = Math.ceil(textWidth(tag.text)) + 8;
          // (the entry's handle stands at the left end of its line: the tags begin a little in from it)
          const x = this.clearOfTags(box.left + HANDLE + 3, tag.y, w);
          out.push({ id: `box:${drawing.id}:${tag.key}`, layer: "box", priority: LAYER_PRIORITY.box, rank: 1 + i, x, y: tag.y - LABEL_H / 2, w, h: LABEL_H, anchorY: tag.y, side: "left", text: tag.text, color: tag.color, fill: COLORS.tagBg });
        });
      }
      const panel = this.panelPlan(drawing, box.left, box.right, box.entryY);
      this.panels.set(drawing.id, panel);
      const first = panel.alts[0];
      out.push({
        id: `box:${drawing.id}:panel`,
        layer: "box",
        priority: LAYER_PRIORITY.box,
        rank: 0,
        x: first.x,
        y: first.y,
        w: panel.w,
        h: panel.h,
        anchorY: box.entryY,
        side: "left",
        color: drawing.kind === "long" ? COLORS.up : COLORS.down,
        fill: COLORS.tagBg,
        text: panel.lines.map((line) => line.map((part) => part.text).join("")).join(" | "),
        alts: panel.alts,
        forced: true,
        noLeader: true,
        // the pointer goes from the entry handle (the left end of the entry line) to EXECUTE: nothing stands on that way, but the entry's own tag
        keepOut: (placed: Rect) => {
          const bx = placed.x + 6 + panel.execW / 2;
          const by = placed.y + 4 + panel.rowH / 2;
          const steps = Math.max(1, Math.ceil(Math.hypot(bx - box.left, by - box.entryY) / 8));
          const rects: Rect[] = [];
          for (let i = 0; i <= steps; i += 1) rects.push({ x: box.left + ((bx - box.left) * i) / steps - 5, y: box.entryY + ((by - box.entryY) * i) / steps - 5, w: 10, h: 10 });
          return { rects, except: [entryId] };
        },
      });
    }
    return { labels: out, blockers };
  }

  /** The panel of a committed box, where the layout put it (nothing while the layout has not run or left it out). */
  private riskPanel(ctx: CanvasRenderingContext2D, drawing: Drawing, left: number, right: number, entryY: number) {
    const slot = this.view.placed(`box:${drawing.id}:panel`);
    if (!slot) return;
    const plan = this.panels.get(drawing.id) ?? this.panelPlan(drawing, left, right, entryY);
    const { lines, w, h, execW, flipW, closeW, rowH, lineH } = plan;
    const entry = this.view.live[drawing.id];
    const kind = drawing.kind === "long" ? "long" : "short";
    const sideColor = kind === "long" ? COLORS.up : COLORS.down;
    this.panelText[drawing.id] = lines.map((line) => line.map((part) => part.text).join(""));
    const tone: Record<Tone, string> = { head: sideColor, gain: theme.color("gain-soft"), loss: theme.color("loss-soft"), warn: theme.color("amber"), dim: COLORS.axis, plain: COLORS.text };
    const paneW = this.paneW || 1e6;
    const paneH = this.paneH || 1e6;
    // on whole pixels across, like the names of the box's levels: the slot's place comes from the time axis
    const x = Math.round(slot.x);
    const y = slot.y;
    this.panelRect[drawing.id] = { x, y, w, h };
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.tagBg;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = sideColor;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    // the buttons
    const blocked = entry?.blocked ?? null;
    const problem = entry && entry.live.size <= 0 ? entry.live.problem : null;
    const why = blocked ?? problem ?? (entry?.live.problem ?? null);
    const canSend = !blocked && Boolean(entry) && (entry?.live.size ?? 0) > 0 && !(entry?.live.problem ?? null);
    const by = y + 4;
    const buttons: [RiskButton["action"], string, number, number, boolean, string][] = [
      ["execute", "EXECUTE", x + 6, execW, canSend, canSend ? "Smart Maker entry (a level entry when the entry is away from the touch) with the stop and the take-profits resting on Hyperliquid" : `cannot send: ${why ?? "working out the numbers"}`],
      ["flip", "⇅", x + 6 + execW + 4, flipW, true, "turn the box over: the same entry, the stop and the targets on the other side"],
      ["close", "×", x + 6 + execW + 4 + flipW + 4, closeW, true, "take this box away"],
    ];
    let hint: string | null = null;
    for (const [action, text, bx, bw, enabled, title] of buttons) {
      const hot = this.view.hotButton === `${drawing.id}:${action}`;
      const filled = action === "execute" && enabled;
      ctx.fillStyle = filled ? (hot ? theme.color("fg-strong") : sideColor) : hot ? COLORS.grip : COLORS.tagBg;
      ctx.fillRect(bx, by, bw, rowH);
      ctx.strokeStyle = enabled ? sideColor : COLORS.cross;
      ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, rowH - 1);
      ctx.fillStyle = filled ? theme.color("canvas") : enabled ? sideColor : COLORS.cross;
      ctx.textAlign = "center";
      ctx.fillText(text, bx + bw / 2, by + rowH / 2 + 0.5);
      this.buttons.push({ id: drawing.id, action, x: bx, y: by, w: bw, h: rowH, enabled, hint: title });
      if (hot) hint = title;
    }
    // the numbers
    ctx.textAlign = "left";
    let ty = by + rowH + 8;
    for (const line of lines) {
      let tx = x + 6;
      for (const part of line) {
        ctx.fillStyle = tone[part.tone];
        ctx.fillText(part.text, tx, ty);
        tx += ctx.measureText(part.text).width;
      }
      ty += lineH;
    }
    // what the button under the pointer would do, or why it cannot
    if (hint) {
      const hw = Math.min(Math.ceil(ctx.measureText(hint).width) + 10, paneW - 8);
      const hx = Math.max(4, Math.min(x, paneW - hw - 4));
      const hy = y + h + 14 < paneH ? y + h + 4 : y - 18;
      ctx.fillStyle = COLORS.tagBg;
      ctx.fillRect(hx, hy, hw, 15);
      ctx.strokeStyle = COLORS.cross;
      ctx.strokeRect(hx + 0.5, hy + 0.5, hw - 1, 14);
      ctx.fillStyle = COLORS.text;
      ctx.save();
      ctx.beginPath();
      ctx.rect(hx, hy, hw, 15);
      ctx.clip();
      ctx.fillText(hint, hx + 5, hy + 8);
      ctx.restore();
    }
    ctx.restore();
  }

  /** A leader: the 1 px line from a tag that stands off its row to the row, in the tag's colour at 60 %, with a dot on the line. */
  private leader(ctx: CanvasRenderingContext2D, points: readonly Point[], color: string) {
    if (points.length < 2) return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.6;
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

  /**
   * An R:R box: the zone of the loss and the zone of the profit, the lines of the entry, the stop and each target with their R multiples. The names
   * of a box on the chart stand where the layout of the chart's labels put them; the one being drawn (a preview) has no panel and its names stand on their rows.
   */
  private risk(ctx: CanvasRenderingContext2D, drawing: Drawing, a: XY, style: DrawStyle, selected: boolean, preview = false) {
    const geometry = this.riskGeometry(drawing, a);
    if (!geometry || !isRiskKind(drawing.kind)) return;
    const { entryY, stopY, farY, left, right } = geometry;
    ctx.fillStyle = withAlpha(COLORS.down, 0.14);
    ctx.fillRect(left, Math.min(entryY, stopY), right - left, Math.abs(stopY - entryY));
    ctx.fillStyle = withAlpha(COLORS.up, 0.12);
    ctx.fillRect(left, Math.min(entryY, farY), right - left, Math.abs(farY - entryY));
    const used: number[] = [];
    for (const tag of this.riskTags(drawing, geometry)) {
      if (this.paintLines) {
        ctx.strokeStyle = tag.color;
        ctx.lineWidth = style.width + (selected ? 0.5 : 0);
        ctx.setLineDash(tag.dash);
        this.line(ctx, { x: left, y: tag.y }, { x: right, y: tag.y });
      }
      if (!style.label) continue;
      if (preview) {
        if (!tag.force && used.some((other) => Math.abs(other - tag.y) < 14)) continue;
        used.push(tag.y);
        const w = Math.ceil(ctx.measureText(tag.text).width) + 8;
        const x = Math.round(this.clearOfTags(left + 2, tag.y, w));
        this.deferred.push((top) => {
          this.tagRects.push({ id: drawing.id, text: tag.text, x, y: tag.y - 7, w, h: 14 });
          this.tag(top, tag.text, x, tag.y, tag.color);
        });
        continue;
      }
      const slot = this.view.placed(`box:${drawing.id}:${tag.key}`);
      if (!slot) continue;
      // the leader is a line: it goes with the lines, under every label; the tag itself comes after them all
      if (slot.leader && this.paintLines) this.leader(ctx, slot.leader, tag.color);
      // The box's left edge is a moment on the time axis, a fraction of a pixel: a plate painted from there has its two vertical borders across
      // two columns each, 50-80 % as bright as the colour they are drawn in, and reads as blurred. The name stands on whole pixels across.
      const x = Math.round(slot.x);
      this.deferred.push((top) => {
        this.tagRects.push({ id: drawing.id, text: tag.text, x, y: slot.y, w: slot.w, h: slot.h });
        this.tag(top, tag.text, x, slot.y + slot.h / 2, tag.color);
      });
    }
    // the box's edges
    if (this.paintLines) {
      ctx.strokeStyle = withAlpha(style.color, 0.7);
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      const top = Math.min(entryY, stopY, farY);
      const bottom = Math.max(entryY, stopY, farY);
      this.line(ctx, { x: left, y: top }, { x: left, y: bottom });
      this.line(ctx, { x: right, y: top }, { x: right, y: bottom });
    }
    if (!preview) this.deferred.push((top) => this.riskPanel(top, drawing, left, right, entryY));
  }

  /** The drawings and the lines of the R:R boxes. Their tags and panels are left for the top pass (`topView_`), which paints them after every line of the chart. */
  private view_: IPrimitivePaneView = {
    zOrder: () => "normal",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          const { drawings, selectedId, draft, stretch } = this.view;
          this.paneW = mediaSize.width;
          this.paneH = mediaSize.height * (1 - BOTTOM_MARGIN);
          // the buttons are where this frame puts them
          this.buttons = [];
          this.panelText = {};
          this.panelRect = {};
          this.tagRects = [];
          this.deferred = [];
          this.pending = false;
          if (drawings.length === 0 && !draft && !stretch) {
            this.onFrame?.(null);
            return;
          }
          this.pending = true;
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, mediaSize.width, mediaSize.height);
          ctx.clip();
          for (const drawing of drawings) this.draw(ctx, drawing, drawing.id === selectedId, false, mediaSize.width);
          const preview = draft ? draftAsDrawing(draft) : null;
          if (preview) this.draw(ctx, preview, false, true, mediaSize.width);
          // a box being stretched: dashed, with no panel or buttons until it is let go
          if (stretch) this.draw(ctx, stretch, false, true, mediaSize.width);
          ctx.restore();
        }),
    }),
  };

  /** The tags and the panels of the R:R boxes, on the top layer: after every line of the chart, the desk's as well. */
  private topView_: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          if (!this.pending) return;
          this.pending = false;
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, mediaSize.width, mediaSize.height);
          ctx.clip();
          ctx.font = FONT;
          ctx.textBaseline = "middle";
          for (const paint of this.deferred) paint(ctx);
          this.deferred = [];
          ctx.restore();
          if (this.onFrame) {
            const round = (value: number) => Math.round(value * 10) / 10;
            this.onFrame(this.buttons.length === 0 ? null : JSON.stringify({ buttons: this.buttons.map((b) => ({ id: b.id, action: b.action, x: round(b.x), y: round(b.y), w: round(b.w), h: round(b.h), enabled: b.enabled })), panels: this.panelText, rects: this.panelRect, tags: this.tagRects.map((t) => ({ id: t.id, text: t.text, x: round(t.x), y: round(t.y), w: round(t.w), h: t.h })) }));
          }
        }),
    }),
  };

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view_, this.topView_];
  }
}

/** A color of the form `#rrggbb` at an opacity, for a canvas. */
export function withAlpha(color: string, alpha: number): string {
  return theme.withAlpha(color, alpha);
}
