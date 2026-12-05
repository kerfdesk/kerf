// The order-flow layer on the candle series: the book heatmap behind the candles, the footprint
// cells over them, the volume profile on the right, and the honest edges of the recording (the
// shaded stretches it did not cover, a marker where it starts). Everything is drawn from the data
// the chart's code hands in (flow.ts builds it from the recording's answers); nothing here reads a
// candle's volume, and where there is no data there is no drawing.

import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, ITimeScaleApi, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";
import { logicalToTime, timeToLogical } from "./chart";
import { COLORS, FONT, BOTTOM_MARGIN } from "./chartDesk";
import { isCrashMode } from "./crashMode";
import type { BarExtra } from "./chartFootStats";
import { FOOTPRINT_ROW_PX, FOOTPRINT_SLOT_PX, gapsIn, heatShade, sizeText, type FlowChoice, type FootBar, type Heatmap, type Span, type VolumeProfile } from "./flow";
import { fmtFixed, pxDecimals } from "./format";
import { deltaLabels, profileRowPx, type DeltaLabel } from "./profileDelta";
import type { Candle } from "./types";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** A candle's slot narrower than this has no readable cells at all (the footprint says to zoom in). */
export const FOOTPRINT_MIN_SLOT_PX = 12;

/**
 * The x of a position on the index axis, fractions included (the library answers only for whole
 * indices): the bars are evenly spaced, so it is the x of index 0 plus the bar width per index.
 */
export function logicalX(scale: ITimeScaleApi<Time>, logical: number): number | null {
  const zero = scale.logicalToCoordinate(0 as Logical);
  const one = scale.logicalToCoordinate(1 as Logical);
  return zero == null || one == null ? null : zero + logical * (one - zero);
}

export interface FlowLayerView {
  choice: FlowChoice;
  candles: readonly Candle[];
  /** the candle width in ms */
  interval: number;
  /** what the recording covers; null while no answer has come */
  coverage: Span[] | null;
  /** the first time the recording covers */
  start: number | null;
  foot: readonly FootBar[];
  /** the stacked imbalances and the delta swing of each footprint candle, by its open time */
  stats: ReadonlyMap<number, BarExtra>;
  bucket: number;
  profile: VolumeProfile | null;
  heat: Heatmap | null;
  szDecimals: number;
  pxMax: number;
}

export function emptyFlowView(): FlowLayerView {
  return { choice: { cvd: false, footprint: false, vpvr: false, heatmap: false }, candles: [], interval: 60_000, coverage: null, start: null, foot: [], stats: new Map(), bucket: 0, profile: null, heat: null, szDecimals: 2, pxMax: 6 };
}

const SHADES = 14;
const BID_SHADES = Array.from({ length: SHADES }, (_, i) => `rgba(16,185,129,${(0.05 + (0.5 * (i + 1)) / SHADES).toFixed(3)})`);
const ASK_SHADES = Array.from({ length: SHADES }, (_, i) => `rgba(239,68,68,${(0.05 + (0.5 * (i + 1)) / SHADES).toFixed(3)})`);

const clock = (t: number) => {
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * The delta of each row of a profile as a small number on its bar (cluster over profile): light green
 * where the buyers took more of the row, light red where the sellers did, with a dark outline so
 * it reads over the bar and over the chart. `x` is where the numbers stand, `align` the side of it
 * the text grows from.
 */
export function drawDeltaLabels(ctx: CanvasRenderingContext2D, labels: readonly DeltaLabel[], x: number, align: "left" | "right") {
  if (labels.length === 0) return;
  ctx.save();
  ctx.font = FONT;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "rgba(5,7,10,0.88)";
  // every outline first, so that the outline of one number never covers the digits of the row beside it
  for (const label of labels) ctx.strokeText(label.text, x, label.y + 0.5);
  for (const label of labels) {
    ctx.fillStyle = label.tone === "buy" ? "#bff0dc" : "#f6c3c3";
    ctx.fillText(label.text, x, label.y + 0.5);
  }
  ctx.restore();
}

/** The rows between the point of control's tag and the tags of the value area's edges, px: a tag is 13 px high. */
const PROFILE_TAG_GAP = 14;

export class FlowLayer implements ISeriesPrimitive<Time> {
  view: FlowLayerView = emptyFlowView();
  /** told what the last frame wrote on the profile's rows, as JSON: the tests read it from the page */
  onDeltas: ((summary: string) => void) | null = null;
  /** the core's clock: the open end of the coverage is now, and nothing after it is a gap */
  now: () => number = () => 0;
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

  /** The width of one candle's slot, in px; 0 before the chart has candles. */
  slot(): number {
    const ts = this.chart?.timeScale();
    const a = ts?.logicalToCoordinate(0 as Logical);
    const b = ts?.logicalToCoordinate(1 as Logical);
    return a == null || b == null ? 0 : b - a;
  }

  /** The left edge of the slot of the candle that opens at `t`, in px of the pane. */
  xOf(t: number): number | null {
    const ts = this.chart?.timeScale();
    const logical = timeToLogical(this.view.candles, this.view.interval, t);
    if (!ts || logical == null) return null;
    const x = logicalX(ts, logical);
    return x == null ? null : x - this.slot() / 2;
  }

  /** The time range on show, from the visible candles' slots. */
  visibleTimes(): [number, number] | null {
    const range = this.chart?.timeScale().getVisibleLogicalRange();
    if (!range) return null;
    const from = logicalToTime(this.view.candles, this.view.interval, range.from + 0.5);
    const to = logicalToTime(this.view.candles, this.view.interval, range.to - 0.5);
    return from == null || to == null ? null : [from - this.view.interval / 2, to + this.view.interval / 2];
  }

  private size(): { width: number; height: number; priceH: number } | null {
    const size = this.chart?.paneSize(0);
    if (!size || size.width < 40 || size.height < 40) return null;
    return { width: size.width, height: size.height, priceH: size.height * (1 - BOTTOM_MARGIN) };
  }

  private drawHeat(ctx: CanvasRenderingContext2D, width: number, height: number) {
    const { heat } = this.view;
    const series = this.series;
    if (!heat || heat.cells.length === 0 || !series) return;
    const bucket = heat.bucket;
    let column = NaN;
    let x0 = 0;
    let x1 = 0;
    for (const cell of heat.cells) {
      if (cell.t !== column) {
        column = cell.t;
        const a = this.xOf(cell.t);
        const b = this.xOf(cell.t + heat.step);
        if (a == null || b == null) {
          x0 = x1 = -1;
        } else {
          x0 = a;
          x1 = b;
        }
      }
      if (x1 < 0 || x0 > width) continue;
      const top = series.priceToCoordinate(cell.level + bucket);
      const bottom = series.priceToCoordinate(cell.level);
      if (top == null || bottom == null || bottom < 0 || top > height) continue;
      const shade = Math.min(SHADES - 1, Math.floor(heatShade(cell.usd, heat.scale) * SHADES));
      ctx.fillStyle = (cell.bid ? BID_SHADES : ASK_SHADES)[shade];
      ctx.fillRect(x0, top, Math.max(1, x1 - x0), Math.max(1, bottom - top));
    }
  }

  // the stretches the recording did not cover, shaded, and a marker where it starts
  private drawCoverage(ctx: CanvasRenderingContext2D, width: number, height: number) {
    // under the chart's legend (the OHLC line and the row of chips lie over the top 44 px of the pane), or at the middle of a pane too short for that
    const tagTop = Math.min(46, Math.max(4, Math.round(height / 2) - 18));
    const { coverage, start } = this.view;
    const now = this.now();
    if (!coverage) return;
    const times = this.visibleTimes();
    if (!times) return;
    const from = times[0];
    const to = Math.min(times[1], now > 0 ? now : times[1]);
    ctx.fillStyle = "rgba(100,116,139,0.10)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const [a, b] of gapsIn(coverage, from, to)) {
      const x0 = Math.max(0, this.xOf(a) ?? 0);
      const x1 = Math.min(width, this.xOf(b) ?? width);
      if (x1 - x0 < 2) continue;
      ctx.fillRect(x0, 0, x1 - x0, height);
      if (x1 - x0 >= 96) {
        ctx.fillStyle = COLORS.axis;
        ctx.globalAlpha = 0.7;
        ctx.fillText("not recorded", (x0 + x1) / 2, tagTop + 24);
        ctx.globalAlpha = 1;
        ctx.fillStyle = "rgba(100,116,139,0.10)";
      }
    }
    if (start != null && start >= from && start <= to) {
      const x = this.xOf(start);
      if (x != null && x >= 0 && x <= width) {
        ctx.strokeStyle = COLORS.axis;
        ctx.globalAlpha = 0.8;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, 0);
        ctx.lineTo(Math.round(x) + 0.5, height);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        const text = `recorded from ${clock(start)}`;
        const w = ctx.measureText(text).width + 8;
        // to the left of the line, over the stretch that was not recorded: the profile's own labels (VAH, POC, VAL) are on its right
        const left = x - 4 - w >= 2 ? x - 4 - w : Math.min(x + 4, Math.max(2, width - w - 2));
        ctx.fillStyle = COLORS.tagBg;
        ctx.fillRect(left, tagTop, w, 14);
        ctx.strokeStyle = COLORS.axis;
        ctx.strokeRect(left + 0.5, tagTop + 0.5, w - 1, 13);
        ctx.fillStyle = COLORS.text;
        ctx.textAlign = "left";
        ctx.fillText(text, left + 4, tagTop + 7.5);
      }
    }
  }

  private drawFootprint(ctx: CanvasRenderingContext2D, width: number, priceH: number) {
    const { foot, bucket, choice, stats } = this.view;
    const series = this.series;
    if (!choice.footprint || !series || bucket <= 0) return;
    const slot = this.slot();
    if (slot < FOOTPRINT_MIN_SLOT_PX) {
      ctx.fillStyle = COLORS.axis;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText("footprint: zoom in to read the cells", width - 8, 14);
      return;
    }
    const gap = slot >= 20 ? 1 : 0;
    const writes = slot >= FOOTPRINT_SLOT_PX;
    const half = (slot - 2 * gap) / 2;
    ctx.textBaseline = "middle";
    for (const bar of foot) {
      const left = this.xOf(bar.t);
      if (left == null || left + slot < 0 || left > width) continue;
      const cx = left + slot / 2;
      const extra = stats.get(bar.t);
      for (const cell of bar.cells) {
        const top = series.priceToCoordinate(cell.level + bucket);
        const bottom = series.priceToCoordinate(cell.level);
        if (top == null || bottom == null || bottom < 0 || top > priceH) continue;
        const h = bottom - top;
        const mix = Math.min(1, Math.abs(cell.delta) / (bar.maxTotal || 1));
        ctx.fillStyle = cell.delta >= 0 ? `rgba(16,185,129,${(0.1 + 0.5 * mix).toFixed(3)})` : `rgba(239,68,68,${(0.1 + 0.5 * mix).toFixed(3)})`;
        const y = top + (h > 3 ? 0.5 : 0);
        const rowH = Math.max(1, h - (h > 3 ? 1 : 0));
        ctx.fillRect(left + gap, y, slot - 2 * gap, rowH);
        // a diagonal imbalance of 300% or more lights the half of the cell it is on: the selling on the left, the buying on the right
        if (cell.sellImbalance) {
          ctx.fillStyle = "rgba(239,68,68,0.55)";
          ctx.fillRect(left + gap, y, half, rowH);
        }
        if (cell.buyImbalance) {
          ctx.fillStyle = "rgba(16,185,129,0.55)";
          ctx.fillRect(left + gap + half, y, half, rowH);
        }
        if (cell.poc) {
          ctx.strokeStyle = COLORS.last;
          ctx.strokeRect(left + gap + 0.5, top + 0.5, slot - 2 * gap - 1, Math.max(1, h - 1));
        }
        if (writes && h >= FOOTPRINT_ROW_PX) {
          // the selling to the left of the candle's wick, the buying to the right of it
          const mid = (top + bottom) / 2 + 0.5;
          ctx.textAlign = "right";
          ctx.font = cell.sellImbalance ? `bold ${FONT}` : FONT;
          ctx.fillStyle = cell.sellImbalance ? "#fecaca" : COLORS.text;
          ctx.fillText(sizeText(cell.sell), cx - 3, mid);
          ctx.textAlign = "left";
          ctx.font = cell.buyImbalance ? `bold ${FONT}` : FONT;
          ctx.fillStyle = cell.buyImbalance ? "#a7f3d0" : COLORS.text;
          ctx.fillText(sizeText(cell.buy), cx + 3, mid);
          ctx.font = FONT;
        }
      }
      // stacked imbalances: three or more rows in a row, marked as a zone beside the cells of their side
      for (const run of extra?.stacks ?? []) {
        const top = series.priceToCoordinate(run.high);
        const bottom = series.priceToCoordinate(run.low);
        if (top == null || bottom == null || bottom < 0 || top > priceH) continue;
        const buy = run.side === "buy";
        const zoneX = buy ? left + gap + half : left + gap;
        ctx.strokeStyle = buy ? "#34d399" : "#f87171";
        ctx.lineWidth = 1.25;
        ctx.setLineDash([3, 2]);
        ctx.strokeRect(zoneX + 0.5, top + 0.5, half - 1, Math.max(1, bottom - top - 1));
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
        ctx.fillStyle = buy ? "#34d399" : "#f87171";
        ctx.fillRect(buy ? left + slot - gap - 3 : left + gap, top + 0.5, 3, Math.max(1, bottom - top - 1));
        if (writes) {
          ctx.textAlign = buy ? "right" : "left";
          ctx.textBaseline = "alphabetic";
          ctx.fillText(`${run.rows}x`, buy ? left + slot - gap - 5 : left + gap + 5, top - 2);
          ctx.textBaseline = "middle";
        }
      }
      // under the candle: its delta and the highest and lowest point the running delta reached
      if (writes) {
        const lines: { text: string; color: string }[] = [{ text: `\u0394 ${signedSize(bar.delta)}`, color: bar.delta >= 0 ? "#6ee7b7" : "#fca5a5" }];
        if (extra?.swing) {
          lines.push({ text: `\u25B2 ${signedSize(extra.swing.max)}`, color: COLORS.text });
          lines.push({ text: `\u25BC ${signedSize(extra.swing.min)}`, color: COLORS.text });
        }
        ctx.textAlign = "center";
        lines.forEach((line, i) => {
          const y = priceH + 4 + i * 11;
          ctx.fillStyle = "rgba(15,21,31,0.78)";
          ctx.fillRect(left + gap, y - 5, slot - 2 * gap, 11);
          ctx.fillStyle = line.color;
          ctx.fillText(line.text, cx, y + 0.5);
        });
      }
    }
  }

  private drawProfile(ctx: CanvasRenderingContext2D, width: number, priceH: number) {
    const { profile, choice } = this.view;
    const series = this.series;
    if (!choice.vpvr || !profile || profile.rows.length === 0 || !series || profile.maxTotal <= 0) {
      this.onDeltas?.(JSON.stringify({ rowPx: 0, labels: [] }));
      return;
    }
    const room = Math.min(width * 0.25, 160);
    const edge = width - 2;
    const insideValue = (level: number) => profile.valueLow != null && profile.valueHigh != null && level >= profile.valueLow - 1e-9 && level < profile.valueHigh - 1e-9;
    for (const row of profile.rows) {
      if (row.total <= 0) continue;
      const top = series.priceToCoordinate(row.level + profile.bucket);
      const bottom = series.priceToCoordinate(row.level);
      if (top == null || bottom == null || bottom < 0 || top > priceH) continue;
      const total = (row.total / profile.maxTotal) * room;
      const buy = (row.buy / row.total) * total;
      const sell = total - buy;
      const value = insideValue(row.level);
      const h = Math.max(1, bottom - top - (bottom - top > 3 ? 1 : 0));
      ctx.fillStyle = value ? "rgba(16,185,129,0.55)" : "rgba(16,185,129,0.26)";
      ctx.fillRect(edge - buy, top + 0.5, buy, h);
      ctx.fillStyle = value ? "rgba(239,68,68,0.55)" : "rgba(239,68,68,0.26)";
      ctx.fillRect(edge - buy - sell, top + 0.5, sell, h);
    }
    // the point of control runs across the chart; the value area's edges run along the bars. Only the lines are in the pane:
    // their names (VAH, POC, VAL with the price) are tags on the price axis (profileTags, drawn by axisView), where they can
    // never cover the numbers a footprint writes on its cells
    const mark = (level: number, color: string, dash: number[], where: "poc" | "high" | "low") => {
      const y = series.priceToCoordinate(level);
      if (y == null || y < 0 || y > priceH) return;
      const row = Math.round(y) + 0.5;
      const across = where === "poc";
      ctx.strokeStyle = color;
      ctx.globalAlpha = across ? 0.85 : 0.7;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(across ? 0 : edge - room, row);
      ctx.lineTo(edge, row);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    };
    // the delta of each row, where the row is tall enough to hold its number
    const yOf = (px: number) => series.priceToCoordinate(px);
    const labels = deltaLabels(profile.rows, profile.bucket, yOf, priceH);
    drawDeltaLabels(ctx, labels, edge - 3, "right");
    this.onDeltas?.(JSON.stringify({ rowPx: Math.round(profileRowPx(profile.rows, profile.bucket, yOf) * 10) / 10, labels: labels.map((label) => ({ text: label.text, tone: label.tone, y: Math.round(label.y * 10) / 10, level: label.level })) }));
    ctx.font = FONT;
    if (profile.valueHigh != null) mark(profile.valueHigh, COLORS.axis, [2, 3], "high");
    if (profile.valueLow != null) mark(profile.valueLow, COLORS.axis, [2, 3], "low");
    // last, so it is on top where the value area is only a row or two tall
    if (profile.poc != null) mark(profile.poc + profile.bucket / 2, "#f5b544", [6, 3], "poc");
  }

  /**
   * The names of the volume profile's three lines as tags for the price axis, which the desk's layer draws with its own tags (src/chartDesk.ts,
   * `extraTags`): the value area's high, its low, then the point of control. A tag stands on its line's row; where the three would touch
   * (a value area of a row or two) the high is moved up and the low down off the point of control, so every name is whole. Nothing without a profile.
   */
  profileTags(priceH: number): { y: number; text: string; color: string }[] {
    const { profile, choice, szDecimals, pxMax } = this.view;
    const series = this.series;
    if (!choice.vpvr || !profile || profile.rows.length === 0 || !series || profile.maxTotal <= 0) return [];
    const text = (level: number) => fmtFixed(level, pxDecimals(level, szDecimals, pxMax));
    const rowOf = (level: number): number | null => {
      const y = series.priceToCoordinate(level);
      return y == null || y < 0 || y > priceH ? null : Math.round(y) + 0.5;
    };
    const clamp = (y: number) => Math.max(7, Math.min(priceH - 7, y));
    const poc = profile.poc != null ? profile.poc + profile.bucket / 2 : null;
    const pocY = poc != null ? rowOf(poc) : null;
    const highY = profile.valueHigh != null ? rowOf(profile.valueHigh) : null;
    const lowY = profile.valueLow != null ? rowOf(profile.valueLow) : null;
    const out: { y: number; text: string; color: string }[] = [];
    if (profile.valueHigh != null && highY != null) out.push({ y: clamp(pocY != null ? Math.min(highY, pocY - PROFILE_TAG_GAP) : highY), text: `VAH ${text(profile.valueHigh)}`, color: COLORS.axis });
    if (profile.valueLow != null && lowY != null) out.push({ y: clamp(pocY != null ? Math.max(lowY, pocY + PROFILE_TAG_GAP) : lowY), text: `VAL ${text(profile.valueLow)}`, color: COLORS.axis });
    if (poc != null && pocY != null) out.push({ y: clamp(pocY), text: `POC ${text(poc)}`, color: "#f5b544" });
    return out;
  }

  private backView: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const size = this.size();
          if (!size) return;
          const { choice } = this.view;
          const flowOn = choice.cvd || choice.footprint || choice.vpvr || choice.heatmap;
          if (!flowOn) return;
          ctx.save();
          ctx.font = FONT;
          if (choice.heatmap && !isCrashMode()) this.drawHeat(ctx, size.width, size.height);
          this.drawCoverage(ctx, size.width, size.height);
          ctx.restore();
        }),
    }),
  };

  private frontView: IPrimitivePaneView = {
    zOrder: () => "normal",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const size = this.size();
          if (!size) return;
          ctx.save();
          ctx.font = FONT;
          ctx.beginPath();
          ctx.rect(0, 0, size.width, size.priceH + 40);
          ctx.clip();
          this.drawFootprint(ctx, size.width, size.priceH);
          this.drawProfile(ctx, size.width, size.priceH);
          ctx.restore();
        }),
    }),
  };

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.backView, this.frontView];
  }
}

/** A size with its sign: "+12.3K", "-4.5", "0". */
function signedSize(value: number): string {
  if (!(Math.abs(value) > 0)) return "0";
  return `${value < 0 ? "-" : "+"}${sizeText(value)}`;
}
