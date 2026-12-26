// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order flow layers on the candle series: the open interest profile along the chart's left edge,
// the Whale VWAP, and the markers of the absorptions at the touch. Everything is drawn from data
// the chart's code hands in (oiProfile.ts, whale.ts and microflow.ts make it); where there is no
// data there is no drawing. A tooltip names the marker or the row under the pointer.

import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";
import { timeToLogical } from "./chart";
import { BOTTOM_MARGIN, COLORS, FONT } from "./chartDesk";
import { logicalX } from "./chartFlow";
import { fmtFixed, pxDecimals } from "./format";
import { absorptionLines, absorptionMarks, markAt, MARK_SIZE, type AbsorptionMark } from "./microflow";
import { theme } from "./theme/theme";
import { oiBars, oiRowAt, oiRowLines, OI_KINDS, type OiBars } from "./oiProfile";
import type { MicroAbsorption, RecordOiProfile } from "./types";
import type { WhaleVwap } from "./whale";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** The colour of the Whale VWAP line. */
const whaleColor = () => theme.color("whale");
const bidRgb = () => theme.channels("bid");
const askRgb = () => theme.channels("ask");

export interface SignalView {
  candles: readonly { t: number }[];
  /** the candle width in ms */
  interval: number;
  szDecimals: number;
  pxMax: number;
  /** the markers of absorptions are on, and the absorptions this page saw of the chart's market, oldest first */
  absorption: boolean;
  absorptions: readonly MicroAbsorption[];
  /** the core's clock, ms */
  now: number;
  /** the open interest profile of the range on show (null: the study is off or nothing has been read) */
  oi: RecordOiProfile | null;
  whale: WhaleVwap | null;
  /** the pointer on the pane (null: off it) */
  pointer: { x: number; y: number } | null;
}

export function emptySignalView(): SignalView {
  return { candles: [], interval: 60_000, szDecimals: 2, pxMax: 6, absorption: false, absorptions: [], now: 0, oi: null, whale: null, pointer: null };
}

export class SignalLayer implements ISeriesPrimitive<Time> {
  view: SignalView = emptySignalView();
  /** told what the last frame drew, as JSON: the tests read it from the page */
  onFrame: ((summary: string) => void) | null = null;
  /** the markers and the profile rows of the last frame */
  marks: AbsorptionMark[] = [];
  bars: OiBars | null = null;
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private update: (() => void) | null = null;
  private tipLines: string[] | null = null;
  private path: [number, number][][] = [];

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

  private size(): { width: number; height: number; priceH: number } | null {
    const size = this.chart?.paneSize(0);
    if (!size || size.width < 40 || size.height < 40) return null;
    return { width: size.width, height: size.height, priceH: size.height * (1 - BOTTOM_MARGIN) };
  }

  /** The width of one candle's slot, px. */
  private slot(): number {
    const ts = this.chart?.timeScale();
    const a = ts?.logicalToCoordinate(0 as Logical);
    const b = ts?.logicalToCoordinate(1 as Logical);
    return a == null || b == null ? 0 : b - a;
  }

  /** The x of a time: the left edge of the candle's slot, a fraction of a slot per fraction of a candle. */
  xOf(t: number): number | null {
    const ts = this.chart?.timeScale();
    const logical = timeToLogical(this.view.candles, this.view.interval, t);
    if (!ts || logical == null) return null;
    const x = logicalX(ts, logical);
    return x == null ? null : x - this.slot() / 2;
  }

  private yOf = (px: number): number | null => {
    const y = this.series?.priceToCoordinate(px);
    return y == null || !Number.isFinite(y) ? null : y;
  };

  private px(level: number): string {
    return fmtFixed(level, pxDecimals(level, this.view.szDecimals, this.view.pxMax));
  }

  /** The width of the profile's longest row. */
  private room(width: number): number {
    return Math.min(width * 0.2, 140);
  }

  /** Works out what the frame holds (the markers, the rows, the tooltip) from the view and the pointer. */
  private layout(): { width: number; priceH: number } | null {
    const size = this.size();
    const { view } = this;
    this.marks = [];
    this.bars = null;
    this.tipLines = null;
    this.path = [];
    if (!size || !this.series || view.candles.length === 0) return null;
    if (view.absorption && view.absorptions.length > 0) this.marks = absorptionMarks(view.absorptions, (t) => this.xOf(t), this.yOf, size.width, size.priceH, view.now);
    if (view.oi && view.oi.levels.length > 0) this.bars = oiBars(view.oi, this.room(size.width));
    const at = view.pointer;
    if (at && at.x >= 0 && at.x <= size.width && at.y >= 0 && at.y <= size.priceH) {
      const mark = markAt(this.marks, at.x, at.y);
      if (mark) this.tipLines = absorptionLines(mark.event, view.now, (px) => this.px(px));
      else if (this.bars && view.oi && at.x <= this.room(size.width) + 4) {
        const row = oiRowAt(this.bars.rows, this.bars.bucket, this.yOf, at.y);
        if (row) this.tipLines = oiRowLines(row, this.bars.bucket, (px) => this.px(px));
      }
    }
    return { width: size.width, priceH: size.priceH };
  }

  /** The text of the tooltip: the marker or the row under the pointer, or none. */
  tip(): string[] | null {
    return this.tipLines;
  }

  private summary(): string {
    const { view } = this;
    const round = (value: number) => Math.round(value * 10) / 10;
    return JSON.stringify({
      marks: this.marks.map((mark) => ({ side: mark.event.side, px: mark.event.px, at: mark.event.at_ms, x: round(mark.x), y: round(mark.y), up: mark.up })),
      oi:
        this.bars && view.oi
          ? {
              bucket: view.oi.bucket,
              rows: this.bars.rows.length,
              max: this.bars.max,
              widest: round(Math.max(0, ...this.bars.rows.map((row) => row.segments.reduce((sum, segment) => sum + segment.width, 0)))),
              kinds: OI_KINDS.map((kind) => this.bars?.rows.reduce((sum, row) => sum + (row.segments.some((s) => s.kind === kind.id) ? 1 : 0), 0) ?? 0),
            }
          : null,
      whale: view.whale
        ? { threshold: view.whale.threshold, prints: view.whale.prints, vwap: view.whale.vwap, anchor: view.whale.anchor, runs: this.path.length, points: this.path.reduce((sum, run) => sum + run.length, 0), first: this.path[0]?.[0] ? [round(this.path[0][0][0]), round(this.path[0][0][1])] : null }
        : null,
      tip: this.tipLines,
    });
  }

  private backView: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const frame = this.layout();
          if (!frame) {
            this.onFrame?.(this.summary());
            return;
          }
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, frame.width, frame.priceH);
          ctx.clip();
          this.drawOi(ctx, frame.priceH);
          ctx.restore();
        }),
    }),
  };

  private drawOi(ctx: CanvasRenderingContext2D, priceH: number) {
    const bars = this.bars;
    const profile = this.view.oi;
    if (!bars || !profile || bars.rows.length === 0) return;
    const edge = 1;
    for (const row of bars.rows) {
      const top = this.yOf(row.level + bars.bucket);
      const bottom = this.yOf(row.level);
      if (top == null || bottom == null || bottom < 0 || top > priceH) continue;
      const h = Math.max(1, bottom - top - (bottom - top > 3 ? 1 : 0));
      for (const segment of row.segments) {
        const kind = OI_KINDS.find((item) => item.id === segment.kind);
        if (!kind) continue;
        ctx.fillStyle = kind.color;
        ctx.globalAlpha = 0.62;
        ctx.fillRect(edge + segment.from, top + 0.5, segment.width, h);
      }
    }
    ctx.globalAlpha = 1;
  }

  private frontView: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          const size = this.size();
          if (!size) return;
          ctx.save();
          ctx.font = FONT;
          ctx.beginPath();
          ctx.rect(0, 0, size.width, size.priceH + 12);
          ctx.clip();
          this.drawWhale(ctx, size.width, size.priceH);
          this.drawMarks(ctx);
          this.drawTip(ctx, mediaSize.width, mediaSize.height);
          ctx.restore();
          this.onFrame?.(this.summary());
        }),
    }),
  };

  /** The Whale VWAP as a step line: it moves at each print that counts, and is broken where the recording stopped. */
  private drawWhale(ctx: CanvasRenderingContext2D, width: number, priceH: number) {
    const whale = this.view.whale;
    this.path = [];
    if (!whale || whale.points.length === 0) return;
    let run: [number, number][] = [];
    const flush = () => {
      if (run.length > 0) this.path.push(run);
      run = [];
    };
    whale.points.forEach((point, i) => {
      const x = this.xOf(point.t);
      const y = this.yOf(point.vwap);
      if (x == null || y == null) return;
      const before = run[run.length - 1];
      // a step: level until the print, then the move
      if (before) run.push([x, before[1]]);
      run.push([x, y]);
      if (whale.gaps[i]) flush();
    });
    // after the last print the average stands as far as the recording reaches, never past now or the last candle
    const last = whale.points[whale.points.length - 1];
    const lastY = this.yOf(last.vwap);
    const candles = this.view.candles;
    const edge = candles.length > 0 ? candles[candles.length - 1].t + this.view.interval : last.t;
    const until = Math.min(whale.reach ?? last.t, this.view.now > 0 ? this.view.now : edge, edge);
    const endX = until > last.t ? this.xOf(until) : null;
    if (run.length > 0 && lastY != null && endX != null && endX > run[run.length - 1][0]) run.push([endX, lastY]);
    flush();
    ctx.strokeStyle = whaleColor();
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.95;
    for (const points of this.path) {
      ctx.beginPath();
      points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1;
    // its last value at the right edge
    const tail = this.path[this.path.length - 1];
    if (tail && lastY != null && lastY >= 0 && lastY <= priceH) {
      const text = `W ${this.px(last.vwap)}`;
      const w = ctx.measureText(text).width + 8;
      const x = Math.min(width - 4, tail[tail.length - 1][0] + w + 4);
      ctx.fillStyle = COLORS.tagBg;
      ctx.globalAlpha = 0.9;
      ctx.fillRect(x - w, lastY - 14, w, 12);
      ctx.globalAlpha = 1;
      ctx.fillStyle = whaleColor();
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(text, x - 4, lastY - 7.5);
    }
  }

  /** A triangle at the time and price of each absorption: pointing up from a bid that held (support), down from an ask (resistance). */
  private drawMarks(ctx: CanvasRenderingContext2D) {
    for (const mark of this.marks) {
      const rgb = mark.event.side === "bid" ? bidRgb() : askRgb();
      const half = MARK_SIZE / 2;
      ctx.beginPath();
      if (mark.up) {
        ctx.moveTo(mark.x, mark.y - half);
        ctx.lineTo(mark.x - half, mark.y + half - 1);
        ctx.lineTo(mark.x + half, mark.y + half - 1);
      } else {
        ctx.moveTo(mark.x, mark.y + half);
        ctx.lineTo(mark.x - half, mark.y - half + 1);
        ctx.lineTo(mark.x + half, mark.y - half + 1);
      }
      ctx.closePath();
      ctx.fillStyle = theme.withChannels(rgb, 0.55 + 0.4 * mark.alpha);
      ctx.fill();
      ctx.strokeStyle = theme.rgba("canvas", 0.9);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  private drawTip(ctx: CanvasRenderingContext2D, width: number, height: number) {
    const tip = this.tipLines;
    const at = this.view.pointer;
    if (!tip || !at) return;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const widths = tip.map((line) => ctx.measureText(line).width);
    const w = Math.max(...widths) + 12;
    const h = tip.length * 13 + 8;
    const x = Math.max(4, Math.min(at.x + 14, width - w - 4));
    const y = Math.max(4, Math.min(at.y + 14, height - h - 4));
    ctx.fillStyle = COLORS.tagBg;
    ctx.globalAlpha = 0.96;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = COLORS.grip;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    tip.forEach((line, i) => {
      ctx.fillStyle = i === 0 ? COLORS.last : COLORS.text;
      ctx.fillText(line, x + 6, y + 10 + i * 13);
    });
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.backView, this.frontView];
  }
}
