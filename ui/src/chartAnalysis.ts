// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The analysis layer on the candle series: the fixed range volume profiles, the anchored VWAPs with
// their bands, the TPO profile of each session and the range being dragged. Everything is drawn
// from data the chart's code hands in (frvp.ts, avwap.ts and tpo.ts make it); where there is no data
// there is no drawing, and a profile says how much of its range the recording covers.

import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";
import { AVWAP_TONES, type AnalysisTool, type AvwapItem, type FrvpItem } from "./analysis";
import { anchoredVwap, type AnchoredVwap } from "./avwap";
import { logicalToTime, timeToLogical } from "./chart";
import { BOTTOM_MARGIN, COLORS, FONT } from "./chartDesk";
import { drawDeltaLabels, logicalX } from "./chartFlow";
import { deskMinute } from "./deskTime";
import { chooseBucket, sizeText } from "./flow";
import { fmtFixed, pxDecimals } from "./format";
import { deltaLabels, profileRowPx } from "./profileDelta";
import { coverageNote, type FrvpResult } from "./frvp";
import { buildSessions, letterOf, nakedPocs, type NakedPoc, type Period, type TpoSession } from "./tpo";
import type { Candle } from "./types";
import { theme } from "./theme/theme";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

const AVWAP_TOKENS = ["avwap-1", "avwap-2", "avwap-3", "avwap-4", "avwap-5"] as const;
/** The colour of an anchored VWAP of a tone (the tones go round the five). */
export const avwapColor = (tone: number): string => theme.color(AVWAP_TOKENS[tone % AVWAP_TONES]);
const PROFILE_LOOK = theme.palette({ frvp: "series-blue", poc: "amber", ib: "series-blue", single: "profile-single", letter: "profile-letter", ibLetter: "profile-ib-letter" });
const MAX_LETTER_PX = 7;
const MIN_BLOCK_PX = 3;
const LETTER_ROW_PX = 8;
const TAG_H = 14;

/** What the layer draws for one profile: the item, and what the recording gave for its range. */
export interface FrvpDraw {
  item: FrvpItem;
  result: FrvpResult | null;
  busy: boolean;
  error: string | null;
}

export interface AnalysisView {
  candles: readonly Candle[];
  /** the candle width in ms */
  interval: number;
  szDecimals: number;
  pxMax: number;
  /** the market's tick at the last price, for the size of a TPO row */
  tick: number;
  frvp: readonly FrvpDraw[];
  avwap: readonly AvwapItem[];
  /** the range being dragged */
  draft: { tool: AnalysisTool; from: number; to: number } | null;
  tpo: boolean;
  periods: readonly Period[];
  /** changes whenever `periods` do */
  periodsKey: string;
  /** the core's clock, ms (0 when not known) */
  now: number;
}

export function emptyAnalysisView(): AnalysisView {
  return { candles: [], interval: 60_000, szDecimals: 2, pxMax: 6, tick: 0.01, frvp: [], avwap: [], draft: null, tpo: false, periods: [], periodsKey: "", now: 0 };
}

/** A part of a tag the pointer can press. */
export interface HitBox {
  id: string;
  action: "remove" | "flip";
  x: number;
  y: number;
  w: number;
  h: number;
}

const day = (t: number) => {
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}`;
};

export class AnalysisLayer implements ISeriesPrimitive<Time> {
  view: AnalysisView = emptyAnalysisView();
  /** the parts of tags the last frame drew, for the pointer */
  boxes: HitBox[] = [];
  /** told what the last frame drew, as JSON: the tests read it from the page */
  onFrame: ((summary: string) => void) | null = null;
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private update: (() => void) | null = null;
  private avwapMemo = new Map<string, { key: string; line: AnchoredVwap | null }>();
  private sessionsMemo: { key: string; sessions: TpoSession[]; naked: NakedPoc[] } | null = null;
  /** the numbers each profile wrote on its rows in the last frame, by its id */
  private deltaTexts = new Map<string, { rowPx: number; texts: string[] }>();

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

  // the chart's scales

  /** The width of one candle's slot, in px; 0 before the chart has candles. */
  slot(): number {
    const ts = this.chart?.timeScale();
    const a = ts?.logicalToCoordinate(0 as Logical);
    const b = ts?.logicalToCoordinate(1 as Logical);
    return a == null || b == null ? 0 : b - a;
  }

  /** The x of a time: the left edge of the slot of the candle that opens at `t`, a fraction of a slot per fraction of a candle between. */
  xAt(t: number): number | null {
    const ts = this.chart?.timeScale();
    const logical = timeToLogical(this.view.candles, this.view.interval, t);
    if (!ts || logical == null) return null;
    const x = logicalX(ts, logical);
    return x == null ? null : x - this.slot() / 2;
  }

  /** The time at an x of the pane: the other way of `xAt`. */
  timeAt(x: number): number | null {
    const logical = this.chart?.timeScale().coordinateToLogical(x);
    return logical == null ? null : logicalToTime(this.view.candles, this.view.interval, logical + 0.5);
  }

  /** The candle under an x of the pane: its index, or the nearest end one when the pointer is beyond the candles and `clamp` is set. */
  candleAt(x: number, clamp: boolean): number | null {
    const logical = this.chart?.timeScale().coordinateToLogical(x);
    const n = this.view.candles.length;
    if (logical == null || n === 0) return null;
    const index = Math.round(logical);
    if (index >= 0 && index < n) return index;
    return clamp ? (index < 0 ? 0 : n - 1) : null;
  }

  private size(): { width: number; height: number; priceH: number } | null {
    const size = this.chart?.paneSize(0);
    if (!size || size.width < 40 || size.height < 40) return null;
    return { width: size.width, height: size.height, priceH: size.height * (1 - BOTTOM_MARGIN) };
  }

  private px(level: number): string {
    return fmtFixed(level, pxDecimals(level, this.view.szDecimals, this.view.pxMax));
  }

  // tags

  private tag(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, parts: { text: string; color: string; hit?: { id: string; action: HitBox["action"] } }[]): number {
    const widths = parts.map((part) => ctx.measureText(part.text).width);
    const total = widths.reduce((sum, w) => sum + w, 0) + 6 + (parts.length - 1) * 6;
    const left = Math.max(2, Math.min(x, width - total - 2));
    ctx.fillStyle = COLORS.tagBg;
    ctx.globalAlpha = 0.92;
    ctx.fillRect(left, y, total, TAG_H);
    ctx.globalAlpha = 1;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    let at = left + 3;
    parts.forEach((part, i) => {
      ctx.fillStyle = part.color;
      ctx.fillText(part.text, at, y + TAG_H / 2 + 0.5);
      if (part.hit) this.boxes.push({ id: part.hit.id, action: part.hit.action, x: at - 3, y, w: widths[i] + 6, h: TAG_H });
      at += widths[i] + 6;
    });
    return left + total;
  }

  /** The part of a tag at a point of the pane, for the pointer. */
  hitAt(x: number, y: number): HitBox | null {
    for (const box of this.boxes) if (x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h) return box;
    return null;
  }

  // the fixed range volume profiles

  private drawFrvp(ctx: CanvasRenderingContext2D, width: number, priceH: number) {
    const series = this.series;
    if (!series) return;
    const items = [...this.view.frvp].sort((a, b) => a.item.from - b.item.from);
    this.deltaTexts.clear();
    const lanes: number[] = [];
    for (const draw of items) {
      const { item, result } = draw;
      const x0 = this.xAt(item.from);
      const x1 = this.xAt(item.to);
      if (x0 == null || x1 == null || x1 < 0 || x0 > width) continue;
      const left = Math.max(0, x0);
      const right = Math.min(width, x1);
      ctx.fillStyle = theme.rgba("series-blue", 0.045);
      ctx.fillRect(left, 0, right - left, priceH);
      ctx.strokeStyle = PROFILE_LOOK.frvp;
      ctx.globalAlpha = 0.5;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      for (const x of [x0, x1]) {
        if (x < 0 || x > width) continue;
        ctx.moveTo(Math.round(x) + 0.5, 0);
        ctx.lineTo(Math.round(x) + 0.5, priceH);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      // the part of the range the recording did not cover is shaded, and said so
      if (result) {
        ctx.fillStyle = theme.rgba("ink-500", 0.22);
        for (const [a, b] of result.coverage.gaps) {
          const gx0 = this.xAt(a);
          const gx1 = this.xAt(b);
          if (gx0 == null || gx1 == null) continue;
          const from = Math.max(left, gx0);
          const to = Math.min(right, gx1);
          if (to - from < 1) continue;
          ctx.fillRect(from, 0, to - from, priceH);
          if (to - from >= 96) {
            ctx.fillStyle = COLORS.axis;
            ctx.globalAlpha = 0.75;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("not recorded", (from + to) / 2, priceH - 12);
            ctx.globalAlpha = 1;
            ctx.fillStyle = theme.rgba("ink-500", 0.22);
          }
        }
        this.drawProfileBars(ctx, draw, result, x0, x1, width, priceH);
      }
      // the tag: what the range is, how much of it the recording covers, and its two buttons
      let text = "FRVP";
      if (result) {
        const profile = result.profile;
        const note = coverageNote(result.coverage);
        if (profile.rows.length === 0) text += result.coverage.pct <= 0 ? " · recorded 0% of this range: nothing to draw" : " · no trades in this range";
        else text += ` · ${sizeText(profile.total)}${note ? ` · ${note}` : ""}`;
        if (result.dropped > 0) text += ` · ${result.dropped} dropped`;
      } else if (draw.error) text += ` · ${draw.error}`;
      else text += draw.busy ? " · reading the recording…" : "";
      const w = ctx.measureText(text).width + 6 + 2 * 18 + 6;
      const tx = Math.max(4, x0 + 4);
      let lane = lanes.findIndex((end) => end + 6 < tx);
      if (lane < 0) {
        lane = lanes.length;
        lanes.push(0);
      }
      lanes[lane] = tx + w;
      this.tag(ctx, tx, 40 + lane * (TAG_H + 2), width, [
        { text, color: PROFILE_LOOK.frvp },
        { text: item.side === "right" ? "◧" : "◨", color: COLORS.axis, hit: { id: item.id, action: "flip" } },
        { text: "×", color: COLORS.axis, hit: { id: item.id, action: "remove" } },
      ]);
    }
  }

  private drawProfileBars(ctx: CanvasRenderingContext2D, draw: FrvpDraw, result: FrvpResult, x0: number, x1: number, width: number, priceH: number) {
    const series = this.series;
    const profile = result.profile;
    if (!series || profile.rows.length === 0 || !(profile.maxTotal > 0)) return;
    const { item } = draw;
    const room = Math.min(220, Math.max(28, (x1 - x0) * 0.6));
    const right = item.side === "right";
    const edge = right ? Math.min(x1, width - 2) : Math.max(x0, 2);
    const inside = (level: number) => profile.valueLow != null && profile.valueHigh != null && level >= profile.valueLow - 1e-9 && level < profile.valueHigh - 1e-9;
    for (const row of profile.rows) {
      if (row.total <= 0) continue;
      const top = series.priceToCoordinate(row.level + profile.bucket);
      const bottom = series.priceToCoordinate(row.level);
      if (top == null || bottom == null || bottom < 0 || top > priceH) continue;
      const length = (row.total / profile.maxTotal) * room;
      const buy = (row.buy / row.total) * length;
      const sell = length - buy;
      const value = inside(row.level);
      const h = Math.max(1, bottom - top - (bottom - top > 3 ? 1 : 0));
      ctx.fillStyle = value ? theme.rgba("bid", 0.55) : theme.rgba("bid", 0.26);
      ctx.fillRect(right ? edge - buy : edge, top + 0.5, buy, h);
      ctx.fillStyle = value ? theme.rgba("ask", 0.55) : theme.rgba("ask", 0.26);
      ctx.fillRect(right ? edge - buy - sell : edge + buy, top + 0.5, sell, h);
    }
    // the delta of each row, where the row is tall enough to hold its number (cluster over profile)
    const yOf = (px: number) => series.priceToCoordinate(px);
    const labels = deltaLabels(profile.rows, profile.bucket, yOf, priceH);
    drawDeltaLabels(ctx, labels, right ? edge - 3 : edge + 3, right ? "right" : "left");
    this.deltaTexts.set(item.id, { rowPx: profileRowPx(profile.rows, profile.bucket, yOf), texts: labels.map((label) => label.text) });
    const left = Math.max(0, x0);
    const end = Math.min(width, x1);
    const mark = (level: number, color: string, dash: number[], text: string, across: boolean, above: boolean) => {
      const y = series.priceToCoordinate(level);
      if (y == null || y < 0 || y > priceH) return;
      const row = Math.round(y) + 0.5;
      ctx.strokeStyle = color;
      ctx.globalAlpha = across ? 0.85 : 0.7;
      ctx.setLineDash(dash);
      ctx.beginPath();
      const from = across ? left : right ? Math.max(left, edge - room) : edge;
      const to = across ? end : right ? edge : Math.min(end, edge + room);
      ctx.moveTo(from, row);
      ctx.lineTo(to, row);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.textBaseline = "middle";
      ctx.textAlign = across ? "left" : right ? "right" : "left";
      ctx.fillText(text, across ? left + 4 : right ? edge - 2 : edge + 2, row + (across ? -7 : above ? -7 : 7));
    };
    if (profile.poc != null) mark(profile.poc + profile.bucket / 2, PROFILE_LOOK.poc, [6, 3], `POC ${this.px(profile.poc + profile.bucket / 2)}`, true, true);
    if (profile.valueHigh != null) mark(profile.valueHigh, COLORS.axis, [2, 3], `VAH ${this.px(profile.valueHigh)}`, false, true);
    if (profile.valueLow != null) mark(profile.valueLow, COLORS.axis, [2, 3], `VAL ${this.px(profile.valueLow)}`, false, false);
  }

  // the anchored VWAPs

  private lineOf(item: AvwapItem): AnchoredVwap | null {
    const { candles, interval } = this.view;
    const last = candles[candles.length - 1];
    const key = `${candles.length}|${candles[0]?.t}|${last?.t}|${last?.h}|${last?.l}|${last?.c}|${last?.v}|${interval}|${item.t}`;
    const held = this.avwapMemo.get(item.id);
    if (held && held.key === key) return held.line;
    const line = anchoredVwap(candles, interval, item.t);
    this.avwapMemo.set(item.id, { key, line });
    return line;
  }

  private drawAvwap(ctx: CanvasRenderingContext2D, width: number, priceH: number) {
    const series = this.series;
    const ts = this.chart?.timeScale();
    if (!series || !ts) return;
    const { candles } = this.view;
    this.view.avwap.forEach((item, order) => {
      const color = avwapColor(item.tone);
      const line = this.lineOf(item);
      const stack = (order % 3) * (TAG_H + 1);
      if (!line) {
        // the candle it was anchored on is older than the candles loaded: its volume is not known
        this.tag(ctx, 6, 22 + stack, width, [
          { text: `AVWAP ${deskMinute(item.t)} · starts before the candles loaded`, color },
          { text: "×", color: COLORS.axis, hit: { id: item.id, action: "remove" } },
        ]);
        return;
      }
      const point = (i: number, value: number | null): [number, number] | null => {
        if (value == null) return null;
        const x = logicalX(ts, i);
        const y = series.priceToCoordinate(value);
        return x == null || y == null ? null : [x, y];
      };
      const path = (values: (number | null)[]) => {
        let open = false;
        for (let i = line.start; i < candles.length; i++) {
          const p = point(i, values[i]);
          if (!p) {
            open = false;
            continue;
          }
          if (open) ctx.lineTo(p[0], p[1]);
          else ctx.moveTo(p[0], p[1]);
          open = true;
        }
      };
      // the one-deviation band is shaded
      const upper = line.bands[0].upper;
      const lower = line.bands[0].lower;
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.07;
      ctx.beginPath();
      const top: [number, number][] = [];
      const bottom: [number, number][] = [];
      for (let i = line.start; i < candles.length; i++) {
        const a = point(i, upper[i]);
        const b = point(i, lower[i]);
        if (a && b) {
          top.push(a);
          bottom.push(b);
        }
      }
      if (top.length > 1) {
        top.forEach((p, i) => (i === 0 ? ctx.moveTo(p[0], p[1]) : ctx.lineTo(p[0], p[1])));
        for (let i = bottom.length - 1; i >= 0; i--) ctx.lineTo(bottom[i][0], bottom[i][1]);
        ctx.closePath();
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = color;
      line.bands.forEach((band, k) => {
        ctx.lineWidth = 1;
        ctx.globalAlpha = k === 0 ? 0.65 : 0.45;
        ctx.setLineDash(k === 0 ? [5, 3] : [2, 3]);
        for (const values of [band.upper, band.lower]) {
          ctx.beginPath();
          path(values);
          ctx.stroke();
        }
      });
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      path(line.vwap);
      ctx.stroke();
      ctx.lineWidth = 1;
      // a mark on the anchor candle, and the tag with its time, its last value and its button
      const startX = logicalX(ts, line.start);
      const startV = line.vwap[line.start] ?? line.vwap.find((v) => v != null) ?? null;
      const lastV = [...line.vwap].reverse().find((v) => v != null) ?? null;
      const startY = startV == null ? null : series.priceToCoordinate(startV);
      if (startX != null && startY != null && startX >= 0 && startX <= width) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(startX, startY - 1);
        ctx.lineTo(startX - 4, startY - 8);
        ctx.lineTo(startX + 4, startY - 8);
        ctx.closePath();
        ctx.fill();
      }
      const labelX = startX != null && startX >= 0 ? startX + 6 : 6;
      const labelY = startY != null && startY > TAG_H + 24 && startY < priceH ? startY - 10 - TAG_H - stack : 22 + stack;
      this.tag(ctx, labelX, Math.max(18, Math.min(priceH - TAG_H - 2, labelY)), width, [
        { text: `AVWAP ${deskMinute(item.t)}${lastV == null ? "" : ` ${this.px(lastV)}`}`, color },
        { text: "×", color: COLORS.axis, hit: { id: item.id, action: "remove" } },
      ]);
    });
  }

  // the range being dragged

  private drawDraft(ctx: CanvasRenderingContext2D, width: number, priceH: number) {
    const draft = this.view.draft;
    if (!draft) return;
    const x0 = this.xAt(Math.min(draft.from, draft.to));
    const x1 = this.xAt(Math.max(draft.from, draft.to));
    if (x0 == null || x1 == null) return;
    const left = Math.max(0, x0);
    const right = Math.min(width, x1);
    ctx.fillStyle = theme.rgba("series-blue", 0.12);
    ctx.fillRect(left, 0, right - left, priceH);
    ctx.strokeStyle = PROFILE_LOOK.frvp;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    for (const x of [x0, x1]) {
      ctx.moveTo(Math.round(x) + 0.5, 0);
      ctx.lineTo(Math.round(x) + 0.5, priceH);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    const text = `FRVP ${deskMinute(Math.min(draft.from, draft.to))} - ${deskMinute(Math.max(draft.from, draft.to))}`;
    this.tag(ctx, left + 4, 40, width, [{ text, color: PROFILE_LOOK.frvp }]);
  }

  // the TPO profile

  private tpoFor(bucket: number): { sessions: TpoSession[]; naked: NakedPoc[] } {
    const { periods, periodsKey, now } = this.view;
    const key = `${periodsKey}|${bucket}|${Math.floor(now / 60_000)}`;
    if (this.sessionsMemo && this.sessionsMemo.key === key) return this.sessionsMemo;
    const sessions = buildSessions(periods, bucket, now);
    const held = { key, sessions, naked: nakedPocs(sessions, periods) };
    this.sessionsMemo = held;
    return held;
  }

  private drawTpo(ctx: CanvasRenderingContext2D, width: number, priceH: number) {
    const { tpo, tick } = this.view;
    const series = this.series;
    if (!tpo || !series || this.view.periods.length === 0) return;
    const top = series.coordinateToPrice(0);
    const bottom = series.coordinateToPrice(priceH);
    if (top == null || bottom == null || !(top > bottom)) return;
    const bucket = chooseBucket({ tick, lo: bottom, hi: top, heightPx: priceH, minRowPx: 9 });
    if (!(bucket > 0)) return;
    const { sessions, naked } = this.tpoFor(bucket);
    for (const session of sessions) {
      const xs = this.xAt(session.start);
      const xe = this.xAt(session.end);
      if (xs == null || xe == null || xe < 0 || xs > width) continue;
      this.drawSession(ctx, session, xs, xe, width, priceH);
    }
    // a naked point of control is a ray from the end of its session to the right, until it is traded through
    ctx.font = FONT;
    for (const poc of naked) {
      const x = this.xAt(poc.from);
      const y = series.priceToCoordinate(poc.px);
      if (x == null || y == null || x > width || y < 0 || y > priceH) continue;
      const row = Math.round(y) + 0.5;
      ctx.strokeStyle = PROFILE_LOOK.poc;
      ctx.globalAlpha = 0.75;
      ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.max(0, x), row);
      ctx.lineTo(width, row);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.fillStyle = PROFILE_LOOK.poc;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(`nPOC ${day(poc.start)} ${this.px(poc.px)}`, width - 4, row - 7);
    }
  }

  private drawSession(ctx: CanvasRenderingContext2D, session: TpoSession, xs: number, xe: number, width: number, priceH: number) {
    const series = this.series;
    if (!series) return;
    const rows = session.rows;
    const maxCount = Math.max(...rows.map((row) => row.count));
    const anchor = Math.max(xs, 4);
    // the profile stays inside its session: the letters get narrower, down to blocks, as the chart is zoomed out
    const room = Math.max(0, Math.min(xe, width) - anchor - 8);
    const letter = Math.max(MIN_BLOCK_PX, Math.min(MAX_LETTER_PX, room / Math.max(1, maxCount)));
    const yOf = (level: number) => series.priceToCoordinate(level);
    const sample = yOf(rows[0].level + session.bucket);
    const sample2 = yOf(rows[0].level);
    const rowPx = sample == null || sample2 == null ? 0 : sample2 - sample;
    const letters = rowPx >= LETTER_ROW_PX && letter >= 5.5;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, priceH);
    ctx.clip();
    const singleRows = new Set<number>();
    for (const run of session.singles) for (let r = run.from; r <= run.to; r++) singleRows.add(r);
    rows.forEach((row, r) => {
      const yTop = yOf(row.level + session.bucket);
      const yBot = yOf(row.level);
      if (yTop == null || yBot == null || yBot < 0 || yTop > priceH) return;
      const mid = (yTop + yBot) / 2;
      const poc = r === session.pocRow;
      const value = row.level >= session.valueLow - 1e-9 && row.level + session.bucket <= session.valueHigh + 1e-9;
      if (poc || value) {
        ctx.fillStyle = poc ? theme.rgba("amber", 0.14) : theme.rgba("neutral", 0.07);
        ctx.fillRect(anchor - 2, yTop, Math.max(0, Math.min(xe, width) - anchor + 2), Math.max(1, yBot - yTop));
      }
      const single = singleRows.has(r);
      row.periods.forEach((index, k) => {
        const x = anchor + k * letter;
        if (x + letter > Math.min(xe, width) + 1) return;
        const first = index < 2;
        if (letters) {
          ctx.font = poc ? `bold ${FONT}` : FONT;
          ctx.fillStyle = poc ? PROFILE_LOOK.poc : single ? PROFILE_LOOK.single : first ? PROFILE_LOOK.ibLetter : PROFILE_LOOK.letter;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(letterOf(index), x, mid + 0.5);
        } else {
          ctx.fillStyle = poc ? theme.rgba("amber", 0.75) : single ? theme.rgba("profile-single", 0.7) : first ? theme.rgba("profile-ib-letter", 0.6) : theme.rgba("profile-letter", 0.5);
          ctx.fillRect(x, yTop + (yBot - yTop > 3 ? 0.5 : 0), Math.max(1, letter - 1), Math.max(1, yBot - yTop - (yBot - yTop > 3 ? 1 : 0)));
        }
      });
    });
    ctx.font = FONT;
    // single prints: a bar at the left edge of the profile, next to each run of rows with one letter
    ctx.fillStyle = PROFILE_LOOK.single;
    for (const run of session.singles) {
      const a = yOf(rows[run.to].level + session.bucket);
      const b = yOf(rows[run.from].level);
      if (a != null && b != null) ctx.fillRect(anchor - 4, a, 2, Math.max(1, b - a));
    }
    const edge = Math.min(xe, width);
    const line = (level: number, color: string, dash: number[], text: string, from: number, to: number, alpha: number) => {
      const y = yOf(level);
      if (y == null || y < 0 || y > priceH) return;
      const row = Math.round(y) + 0.5;
      ctx.strokeStyle = color;
      ctx.globalAlpha = alpha;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(from, row);
      ctx.lineTo(to, row);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      if (text) {
        ctx.fillStyle = color;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(text, to - 3, row - 7);
      }
    };
    line(session.poc, PROFILE_LOOK.poc, [6, 3], `POC ${this.px(session.poc)}`, anchor, edge, 0.7);
    if (session.ib) {
      line(session.ib.high, PROFILE_LOOK.ib, [4, 3], `IBH ${this.px(session.ib.high)}`, anchor, edge, 0.6);
      line(session.ib.low, PROFILE_LOOK.ib, [4, 3], `IBL ${this.px(session.ib.low)}`, anchor, edge, 0.6);
    }
    // the value area's edges and the poor extremes are written beside the profile, where its letters end
    const reach = Math.min(anchor + maxCount * letter + 4, edge - 4);
    const beside = (level: number, text: string, color: string, below: boolean) => {
      const y = yOf(level);
      if (y == null || y < 0 || y > priceH) return;
      ctx.fillStyle = color;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(text, reach, y + (below ? 5 : -5));
    };
    beside(session.valueHigh, `VAH ${this.px(session.valueHigh)}`, COLORS.axis, false);
    beside(session.valueLow, `VAL ${this.px(session.valueLow)}`, COLORS.axis, true);
    if (session.poorHigh) beside(rows[rows.length - 1].level + session.bucket, "poor high", PROFILE_LOOK.poc, false);
    if (session.poorLow) beside(rows[0].level, "poor low", PROFILE_LOOK.poc, true);
    const base = yOf(rows[0].level);
    if (base != null && base + 12 < priceH) {
      ctx.fillStyle = COLORS.axis;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(`TPO ${day(session.start)} UTC${session.late ? ` from ${deskMinute(session.periods[0].t)}` : ""}`, anchor, base + 10);
    }
    ctx.restore();
  }

  /** What the frame drew, in numbers: the sessions of the TPO, the profiles and the anchored lines. */
  private summary(): string {
    const { view } = this;
    const tpo = view.tpo && this.sessionsMemo ? this.sessionsMemo : null;
    return JSON.stringify({
      tpo: tpo
        ? {
            bucket: tpo.sessions[0]?.bucket ?? 0,
            sessions: tpo.sessions.map((session) => ({
              day: day(session.start),
              rows: session.rows.length,
              letters: session.total,
              poc: session.poc,
              valueLow: session.valueLow,
              valueHigh: session.valueHigh,
              ib: session.ib,
              singles: session.singles.map((run) => [run.from, run.to]),
              poorHigh: session.poorHigh,
              poorLow: session.poorLow,
              late: session.late,
              complete: session.complete,
            })),
            naked: tpo.naked.map((poc) => ({ day: day(poc.start), px: poc.px })),
          }
        : null,
      frvp: view.frvp.map((draw) => ({
        id: draw.item.id,
        side: draw.item.side,
        pending: draw.result === null,
        error: draw.error,
        rows: draw.result?.profile.rows.length ?? 0,
        total: draw.result?.profile.total ?? 0,
        poc: draw.result?.profile.poc ?? null,
        valueLow: draw.result?.profile.valueLow ?? null,
        valueHigh: draw.result?.profile.valueHigh ?? null,
        bucket: draw.result?.bucket ?? 0,
        pct: draw.result ? Math.round(draw.result.coverage.pct * 10) / 10 : null,
        note: draw.result ? coverageNote(draw.result.coverage) : null,
        deltas: this.deltaTexts.get(draw.item.id)?.texts ?? [],
        deltaRowPx: Math.round((this.deltaTexts.get(draw.item.id)?.rowPx ?? 0) * 10) / 10,
      })),
      avwap: view.avwap.map((item) => {
        const line = this.lineOf(item);
        const last = line ? [...line.vwap].reverse().find((v) => v != null) ?? null : null;
        const sd = line ? [...line.sd].reverse().find((v) => v != null) ?? null : null;
        return { id: item.id, start: line?.start ?? -1, last, sd };
      }),
      // the buttons of the tags as drawn, in px of the pane
      boxes: this.boxes.map((box) => ({ id: box.id, action: box.action, x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: box.h })),
    });
  }

  private paintView: IPrimitivePaneView = {
    zOrder: () => "normal",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          this.boxes = [];
          const size = this.size();
          if (!size) return;
          const { view } = this;
          if (view.candles.length === 0) return;
          if (!view.tpo && view.frvp.length === 0 && view.avwap.length === 0 && !view.draft) {
            this.onFrame?.(this.summary());
            return;
          }
          ctx.save();
          ctx.font = FONT;
          ctx.beginPath();
          ctx.rect(0, 0, size.width, size.priceH + 12);
          ctx.clip();
          this.drawTpo(ctx, size.width, size.priceH);
          this.drawFrvp(ctx, size.width, size.priceH);
          this.drawAvwap(ctx, size.width, size.priceH);
          this.drawDraft(ctx, size.width, size.priceH);
          ctx.restore();
          this.onFrame?.(this.summary());
        }),
    }),
  };

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.paintView];
  }
}
