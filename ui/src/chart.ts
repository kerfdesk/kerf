// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The candle chart's arithmetic: the price grid a dragged level snaps to, the checks before a move
// is sent, the numbers on the drag plate and the local indicators (VWAP, EMA, SMA, Bollinger Bands,
// RSI), the lines of price alerts and reference quotes. No DOM and no React in here, so it is tested
// on its own (tests/chart.test.mjs, tests/chart-studies.test.mjs).

import { deskDayMonth, deskMinute, deskStamp } from "./deskTime.ts";
import { fmtAvgPx, fmtCompact, fmtSignedBps, fmtTickPx, pxDecimals } from "./format.ts";
import type { Drawing } from "./drawings.ts";
import { dashArray, resolveStyle, type StyleBook } from "./drawingStyle.ts";
import { placementOfOrder, type Placement } from "./placement.ts";
import { ownLabel } from "./shareMode.ts";
import { rungLabel } from "./tpLadder.ts";
import type { Candle, CandleInterval, Order, Position, PriceAlert, ProtectSnapshot, ReferenceView } from "./types";

/**
 * What `/api/orders/move` moves: the position's stop or take-profit, or a resting limit order.
 * `entry`: the level of a waiting breakout entry (`/api/entry/move`; `oid` is the entry's id).
 * `ladder_start` and `ladder_end`: the nearest and the deepest level of a ladder still on the
 * book (`/api/ladder/move`; `oid` is the ladder's id). `ladder_level`: any level between them: dragged,
 * it shifts the whole grid in parallel (`oid` is that level's own order, the grid is in `grid`).
 * `paper_*` and `rr_*`: the lines of a Bar Replay (the Replay Paper account's order, stop and
 * take-profit rung, and the three lines of its R:R tool): moved in the page, never sent to the core.
 */
export type MoveKind = "sl" | "tp" | "limit" | "entry" | "ladder_start" | "ladder_end" | "ladder_level" | "paper_limit" | "paper_stop" | "paper_tp" | "rr_entry" | "rr_stop" | "rr_target";

/** The lines of a Bar Replay: the replay checks their price itself. */
export function isReplayMove(kind: MoveKind): boolean {
  return kind === "paper_limit" || kind === "paper_stop" || kind === "paper_tp" || kind === "rr_entry" || kind === "rr_stop" || kind === "rr_target";
}

/**
 * `breakout`: the level a conditional entry waits for (nothing rests on the exchange there, unless
 * it is an exchange trigger); `ladder`: an end of a scaled ladder's grid
 */
export type LevelTone = "entry" | "sl" | "tp" | "buy" | "sell" | "trigger" | "be" | "breakout" | "ladder";

/** What the core is asked to move when the level's line is dragged. */
export interface LevelMove {
  kind: MoveKind;
  oid: number;
  /** a stop or take-profit of a long, a limit that buys, or an entry that waits for a cross up */
  long: boolean;
  /** stops and take-profits: the position's entry and the signed size the trigger closes */
  entry?: number;
  szi?: number;
  /** a ladder's bound: where the other bound stands, which the dragged one is paired with */
  other?: number;
  /** the size in coins of the order behind a limit or entry line (a stop's is `szi`) */
  size?: number;
  /** the position on the market: what a limit order dragged on the chart would make of it */
  position?: { entry: number; szi: number };
  /** a stop or a take-profit: where the other side of the trade stands (the position's stop; its take-profit, the average of the rungs by size), for the plate's R:R */
  stopPx?: number;
  targetPx?: number;
  /** the scaled grid a ladder line belongs to */
  grid?: GridInfo;
}

/** The levels of a scaled grid still on the book, and its bounds: what a drag of one of its lines is measured against. */
export interface GridInfo {
  /** the id of the grid that is current */
  id: number;
  start: number;
  end: number;
  levels: { px: number; sz: number }[];
}

/** One of the desk's live levels across the candle chart. */
export interface ChartLevel {
  px: number;
  label: string;
  tone: LevelTone;
  /** set on a line the user may drag to a new price */
  move?: LevelMove;
  /** where the order behind the line lives: the chart adds EX or LOC to its label (absent: not said) */
  placement?: Placement;
  /** one level of a scaled grid: a thin line, its name only where there is room */
  thin?: boolean;
  /** the order a Smart Maker or a Chase Exit is moving, and the side of the book it rests on: its line is lit and follows every re-quote */
  chasing?: "bid" | "ask";
  /** dollars said after the name on the new desk: the unrealized P&L at the entry, what a stop or a target would make at its price */
  usd?: number;
}

/** The names of the levels in the words of the new desk: "ENTRY LONG" is "Long", "SL" is "Stop"; any other name is kept, in sentence case. */
export function levelWords(label: string): string {
  const entry = /^ENTRY (LONG|SHORT)$/.exec(label);
  if (entry) return entry[1] === "LONG" ? "Long" : "Short";
  if (label === "SL") return "Stop";
  if (label === "TP" || /^TP\b/.test(label)) return label.replace("TP", "Target");
  return label.replace(/\b(BUY|SELL|CHASING|BID|ASK|ENTRY|LONG|SHORT|TRAIL|WAIT|STOP|LIMIT)\b/g, (word) => word.toLowerCase()).replace(/^[a-z]/, (letter) => letter.toUpperCase());
}

/** The signed size a stop or take-profit closes: its own size when it is a part of the position. */
function closedSize(order: Order, szi: number): number {
  const own = Math.abs(Number(order.sz));
  const held = Math.abs(szi);
  return Math.sign(szi) * (own > 0 && own < held ? own : held);
}

/** Where the stop of a market's position stands and where its take-profit does (several rungs: their average by size), from its trigger orders. */
export function tradeSides(coin: string, orders: readonly Order[] | undefined): { stopPx?: number; targetPx?: number } {
  let stopPx: number | undefined;
  let notional = 0;
  let size = 0;
  for (const order of orders ?? []) {
    if (order.coin !== coin || !order.tpsl || !order.trigger_px) continue;
    const px = Number(order.trigger_px);
    if (!(px > 0)) continue;
    if (order.tpsl === "sl") stopPx ??= px;
    else {
      // a rung with no size of its own (it closes the whole position) counts once
      const sz = Math.abs(Number(order.sz)) || 1;
      notional += px * sz;
      size += sz;
    }
  }
  return { ...(stopPx !== undefined ? { stopPx } : {}), ...(size > 0 ? { targetPx: notional / size } : {}) };
}

/**
 * The desk's live levels on a market, for the candle chart: the position's ENTRY, the exchange
 * SL / TP, resting limit orders (one line per price), and the mark an armed Auto-BE or trailing
 * stop waits for and the breakeven stop an armed Auto-BE will set. What the core can move (`movable`) can be dragged: the stops of the position,
 * among them an earlier session's stop the desk adopted, and limit orders, which then get a line
 * each so the drag names its order. An earlier session's stop not adopted (no position to guard)
 * is drawn and cannot be dragged.
 */
export function chartLevels(coin: string, orders: readonly Order[] | undefined, positions: readonly Position[] | undefined, protectors: readonly ProtectSnapshot[] | undefined): ChartLevel[] {
  const levels: ChartLevel[] = [];
  const position = positions?.find((p) => p.coin === coin && Number(p.szi) !== 0);
  if (position && position.entry_px > 0) levels.push({ px: position.entry_px, label: `ENTRY ${Number(position.szi) > 0 ? "LONG" : "SHORT"}`, tone: "entry", ...(position.upnl != null && Number.isFinite(position.upnl) ? { usd: position.upnl } : {}) });
  const limits = new Map<number, { buy: boolean; usd: number; places: Set<Placement | undefined> }>();
  const sides = position ? tradeSides(coin, orders) : {};
  for (const order of orders ?? []) {
    if (order.coin !== coin) continue;
    // the entries of a scaled grid are drawn as the grid's own lines (one thin line per level, with its size: src/ladder.ts)
    if (order.owner.startsWith("ladder#") && !order.reduce_only && !order.trigger_px) continue;
    if (order.tpsl && order.trigger_px) {
      // a rung of a take-profit ladder names itself and its share: each one is dragged on its own
      const label = order.tpsl === "sl" ? "SL" : order.rung ? rungLabel(order.rung) : "TP";
      const level: ChartLevel = { px: Number(order.trigger_px), label, tone: order.tpsl, placement: "exchange" };
      // without a position the core has no stop to move
      if (order.movable && position) {
        const szi = Number(position.szi);
        level.move = { kind: order.tpsl, oid: order.oid, long: szi > 0, entry: position.entry_px, szi: closedSize(order, szi), ...sides };
      }
      if (position && position.entry_px > 0) level.usd = (level.px - position.entry_px) * closedSize(order, Number(position.szi));
      levels.push(level);
      continue;
    }
    const px = Number(order.px);
    if (order.movable && !order.trigger_px) {
      const held = position ? { entry: position.entry_px, szi: Number(position.szi) } : undefined;
      levels.push({ px, label: ownLabel(order.is_buy ? "BUY" : "SELL", `$${fmtCompact(px * Number(order.sz))}`), tone: order.is_buy ? "buy" : "sell", move: { kind: "limit", oid: order.oid, long: order.is_buy, size: Math.abs(Number(order.sz)), ...(held ? { position: held } : {}) }, placement: placementOfOrder(order)?.placement });
      continue;
    }
    const level = limits.get(px) ?? { buy: order.is_buy, usd: 0, places: new Set<Placement | undefined>() };
    level.usd += px * Number(order.sz);
    level.places.add(placementOfOrder(order)?.placement);
    limits.set(px, level);
  }
  for (const [px, level] of limits) {
    // one line for the orders at a price: its place is said only when they all live in the same one
    const place = level.places.size === 1 ? [...level.places][0] : undefined;
    levels.push({ px, label: ownLabel(level.buy ? "BUY" : "SELL", `$${fmtCompact(level.usd)}`), tone: level.buy ? "buy" : "sell", ...(place ? { placement: place } : {}) });
  }
  // gone once the mark got there: from then on the stop's own line tells the story
  const protector = protectors?.find((p) => p.coin === coin && !p.finished_ms && (p.badge === "BE ARMED" || p.badge === "TRAIL ARMED"));
  // a trail that starts at a price waits for that price; one with no activation is TRAILING at once,
  // and an Auto-BE that waits for the first take-profit alone has no level to watch
  const startPx = protector?.config.mode === "trail" && protector.config.activate_px ? protector.config.activate_px : protector?.trigger_px;
  if (protector && startPx) levels.push({ px: startPx, label: protector.mode === "auto_be" ? "BE TRIG" : "TRAIL ON", tone: "trigger", placement: "local" });
  // where an armed Auto-BE will put the stop: fees (and the offset) beyond the entry
  if (protector?.mode === "auto_be" && protector.breakeven_px) levels.push({ px: protector.breakeven_px, label: "BE", tone: "be", placement: "local" });
  return levels;
}

/** `px_max_decimals` of a perp; spot markets carry 8. */
export const PERP_PX_DECIMALS = 6;

/** The tick at `px`. It changes with the price level: the grid gets finer below a power of ten. */
export function tickAt(px: number, szDecimals: number, pxMaxDecimals = PERP_PX_DECIMALS): number {
  return Number(`1e-${pxDecimals(px, szDecimals, pxMaxDecimals)}`);
}

/** The nearest price on the market's grid; 0 for anything that is not a price. */
export function snapPx(px: number, szDecimals: number, pxMaxDecimals = PERP_PX_DECIMALS): number {
  if (!(px > 0) || !isFinite(px)) return 0;
  return Number(px.toFixed(pxDecimals(px, szDecimals, pxMaxDecimals)));
}

/** A value on a spread chart's scale, which can be below zero: the grid of its size, with the sign kept. */
export function snapValue(value: number, szDecimals: number, pxMaxDecimals = PERP_PX_DECIMALS): number {
  return value < 0 ? -snapPx(-value, szDecimals, pxMaxDecimals) || 0 : snapPx(value, szDecimals, pxMaxDecimals);
}

/** A value on a spread chart's scale as text: the price grid of its size, with its sign. */
export function fmtValue(value: number, szDecimals: number, pxMaxDecimals = PERP_PX_DECIMALS): string {
  return value < 0 ? `-${fmtTickPx(-value, szDecimals, pxMaxDecimals)}` : fmtTickPx(value, szDecimals, pxMaxDecimals);
}

/**
 * The rows of the price axis already taken by a tag (the last price, a level, the crosshair), as
 * the middle of each tag in CSS px. A grid label whose middle is closer than `clear` to one of
 * them would show through the tag's edge, so it is not drawn: the tag says the price there.
 */
export function axisLabelFree(y: number, tags: readonly number[], clear = 13): boolean {
  return tags.every((tag) => Math.abs(tag - y) >= clear);
}

/**
 * Why a level dragged to `px` would be refused, or null. `long`: the position is long (a stop or
 * a take-profit) or the order buys (a limit); `last` is the price the level is checked against.
 * The same rules as the core, asked here first so the answer is instant; the core checks again.
 */
export function moveProblem(kind: MoveKind, long: boolean, px: number, last: number, other?: number): string | null {
  if (!(px > 0)) return "the price must be above zero";
  // a replay's line is checked by the replay: its own account, its own price
  if (isReplayMove(kind)) return null;
  if ((kind === "ladder_start" || kind === "ladder_end") && other != null && Math.abs(px - other) <= 1e-9 * other) return "the two ends of a ladder must be at different prices";
  // no price to check against: the core decides
  if (!(last > 0)) return null;
  if (kind === "ladder_start" || kind === "ladder_end") {
    if (long && px >= last) return "a buy ladder's levels must stay below the last price";
    if (!long && px <= last) return "a sell ladder's levels must stay above the last price";
    return null;
  }
  if (kind === "limit") {
    if (long && px >= last) return "a buy limit must stay below the last price";
    if (!long && px <= last) return "a sell limit must stay above the last price";
    return null;
  }
  // a level already crossed would be refused by the core: an entry is never fired at once
  // the levels of a grid are checked as a whole by the chart: its nearest level against the last price
  if (kind === "ladder_level") return null;
  if (kind === "entry") {
    if (long && px <= last) return "a cross-up entry's level must stay above the price";
    if (!long && px >= last) return "a cross-down entry's level must stay below the price";
    return null;
  }
  const what = `a ${long ? "long" : "short"}'s ${kind === "sl" ? "stop" : "take-profit"}`;
  // a long's stop and a short's take-profit wait below the price, the other two above it
  const below = (kind === "sl") === long;
  if (below && px >= last) return `${what} must stay below the price`;
  if (!below && px <= last) return `${what} must stay above the price`;
  return null;
}

/** How far `px` is from `ref` in basis points, signed (above it = positive). Percent is a hundredth of it. */
export function distanceBps(px: number, ref: number): number {
  return ref > 0 ? (px / ref - 1) * 10_000 : NaN;
}

/** PnL in USD if a stop or take-profit fires at `px`: `szi` is the signed size it closes (a long's > 0, a short's < 0). */
export function triggerPnl(px: number, entry: number, szi: number): number {
  return (px - entry) * szi;
}

/**
 * The moves still on their way (sent, not in the order list yet) that a chart of `market` draws:
 * its own. A move sent just before the market was switched belongs to the market it was made on.
 */
export function movesOn<T extends { market: string }>(moves: readonly T[], market: string): T[] {
  return moves.filter((move) => move.market === market);
}

/**
 * Whether a `candles_init` is this tab's chart: the desk keeps one chart per tab and sends every
 * tab's history to every tab, so a tab takes only the market and interval it watches itself.
 */
export function ownsCandles(watch: { coin: string; interval: string }, message: { coin?: unknown; interval?: unknown }): boolean {
  return watch.coin !== "" && message.coin === watch.coin && (message.interval ?? "1m") === watch.interval;
}

/**
 * Whether a pointer at (x, y), in the chart's own CSS pixels, is on a chart of `width` x `height`.
 * A held line let go off the chart is dropped, nothing is sent; on the chart its move is checked
 * and sent.
 */
export function onChart(x: number, y: number, width: number, height: number): boolean {
  return width > 0 && height > 0 && x >= 0 && y >= 0 && x <= width && y <= height;
}

/** A label drawn on the chart: its left edge, the middle of its row and its width, CSS px. */
export interface LabelBox {
  x: number;
  y: number;
  w: number;
}

/**
 * Where a label `w` wide on the row `y` goes so that it covers none of the labels already drawn:
 * at `x0`, or after those in its way. The names of lines at about the same price, and the tags of
 * levels off the same edge, stand side by side instead of on top of each other.
 */
export function labelX(placed: readonly LabelBox[], y: number, w: number, x0 = 4, height = 14, gap = 4): number {
  let x = x0;
  // the labels of this row, left to right: jumping past one can only meet those further right
  const row = placed.filter((box) => Math.abs(box.y - y) < height).sort((a, b) => a.x - b.x);
  for (const box of row) {
    if (x < box.x + box.w + gap && x + w + gap > box.x) x = box.x + box.w + gap;
  }
  return x;
}

/** A candle watch the core refused, with the market and interval it was asked for. */
export interface WatchError {
  coin: string;
  interval: string;
  message: string;
}

/**
 * What a chart without candles says of a refused watch: the refusal of its own market and
 * interval, never the late answer for one it no longer shows.
 */
export function watchProblem(error: WatchError | null, coin: string, interval: string): string | undefined {
  return error && error.coin === coin && error.interval === interval ? error.message : undefined;
}

export type IndicatorId = "vwap" | "ema20" | "ema50";

/** Which indicator lines are switched on. */
export type IndicatorChoice = Record<IndicatorId, boolean>;

export const INDICATORS: readonly { id: IndicatorId; label: string; title: string }[] = [
  { id: "vwap", label: "VWAP", title: "volume-weighted average price since 00:00 UTC, computed here from the candles on the chart" },
  { id: "ema20", label: "EMA 20", title: "exponential moving average of the last 20 closes, computed here from the candles on the chart" },
  { id: "ema50", label: "EMA 50", title: "exponential moving average of the last 50 closes, computed here from the candles on the chart" },
];

export const NO_INDICATORS: IndicatorChoice = { vwap: false, ema20: false, ema50: false };

/** The choice as it is stored ("vwap,ema20"); names it does not know are ignored. */
export function parseIndicators(text: string | null | undefined): IndicatorChoice {
  const names = (text ?? "").split(",");
  return { vwap: names.includes("vwap"), ema20: names.includes("ema20"), ema50: names.includes("ema50") };
}

export function formatIndicators(choice: IndicatorChoice): string {
  return INDICATORS.filter((indicator) => choice[indicator.id])
    .map((indicator) => indicator.id)
    .join(",");
}

/** One value per candle; null where the line has nothing to show. */
export type Series = (number | null)[];

/** EMA of the closes, seeded with the plain average of the first `period` of them: nothing before that. */
export function ema(candles: Candle[], period: number): Series {
  const out: Series = new Array<number | null>(candles.length).fill(null);
  if (period < 1 || candles.length < period) return out;
  let value = 0;
  for (let i = 0; i < period; i++) value += candles[i].c;
  value /= period;
  out[period - 1] = value;
  const weight = 2 / (period + 1);
  for (let i = period; i < candles.length; i++) {
    value += (candles[i].c - value) * weight;
    out[i] = value;
  }
  return out;
}

const DAY_MS = 86_400_000;

/**
 * VWAP of the current UTC day: typical price (h + l + c) / 3 times volume, summed, over the summed
 * volume. The day is the last candle's; when it began before the first loaded candle the sum
 * starts there. Nothing before the anchor and nothing while no volume has traded, and nothing on daily candles:
 * a day is one of them there, and its (h + l + c) / 3 is not the price the day traded at.
 */
export function vwap(candles: Candle[]): Series {
  const out: Series = new Array<number | null>(candles.length).fill(null);
  if (candles.length === 0) return out;
  if (candles.length > 1 && candles[candles.length - 1].t - candles[candles.length - 2].t >= DAY_MS) return out;
  const dayStart = Math.floor(candles[candles.length - 1].t / DAY_MS) * DAY_MS;
  let turnover = 0;
  let volume = 0;
  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i];
    if (candle.t < dayStart) continue;
    turnover += ((candle.h + candle.l + candle.c) / 3) * candle.v;
    volume += candle.v;
    if (volume > 0) out[i] = turnover / volume;
  }
  return out;
}

/** The lines that are switched on, each over all loaded candles; null for one that is off. */
export type IndicatorLines = Record<IndicatorId, Series | null>;

/**
 * Indicator lines that are recomputed only when the candles changed (another array, or the same
 * one with another last candle) or the choice did. A chart asks on every frame and gets the same
 * arrays back until then.
 */
export function indicatorMemo(): (candles: Candle[], on: IndicatorChoice) => IndicatorLines {
  let lines: IndicatorLines = { vwap: null, ema20: null, ema50: null };
  let seen: Candle[] | null = null;
  let size = 0;
  let last: Candle | undefined;
  // the candle being built changes in place on some feeds: its numbers are part of the key
  let high = 0;
  let low = 0;
  let close = 0;
  let volume = 0;
  let choice = NO_INDICATORS;
  return (candles, on) => {
    const tail = candles[candles.length - 1];
    const sameCandles = candles === seen && candles.length === size && tail === last && (!tail || (tail.h === high && tail.l === low && tail.c === close && tail.v === volume));
    if (sameCandles && on.vwap === choice.vwap && on.ema20 === choice.ema20 && on.ema50 === choice.ema50) return lines;
    seen = candles;
    size = candles.length;
    last = tail;
    high = tail?.h ?? 0;
    low = tail?.l ?? 0;
    close = tail?.c ?? 0;
    volume = tail?.v ?? 0;
    choice = { vwap: on.vwap, ema20: on.ema20, ema50: on.ema50 };
    lines = { vwap: on.vwap ? vwap(candles) : null, ema20: on.ema20 ? ema(candles, 20) : null, ema50: on.ema50 ? ema(candles, 50) : null };
    return lines;
  };
}

export type StudyId = "sma20" | "sma50" | "boll" | "rsi";

/** Which of the further studies are switched on (the lines above are VWAP and EMA). */
export type StudyChoice = Record<StudyId, boolean>;

export const STUDIES: readonly { id: StudyId; label: string; title: string }[] = [
  { id: "sma20", label: "SMA 20", title: "simple moving average of the last 20 closes, computed here from the candles on the chart" },
  { id: "sma50", label: "SMA 50", title: "simple moving average of the last 50 closes, computed here from the candles on the chart" },
  { id: "boll", label: "BB 20·2", title: "Bollinger Bands: the average of the last 20 closes and two standard deviations either side of it, computed here from the candles on the chart" },
  { id: "rsi", label: "RSI 14", title: "relative strength index of the last 14 closes (Wilder's smoothing) in a pane of its own, computed here from the candles on the chart" },
];

export const NO_STUDIES: StudyChoice = { sma20: false, sma50: false, boll: false, rsi: false };

/** The choice as it is stored ("sma20,rsi"); names it does not know are ignored. */
export function parseStudies(text: string | null | undefined): StudyChoice {
  const names = (text ?? "").split(",");
  return { sma20: names.includes("sma20"), sma50: names.includes("sma50"), boll: names.includes("boll"), rsi: names.includes("rsi") };
}

export function formatStudies(choice: StudyChoice): string {
  return STUDIES.filter((study) => choice[study.id])
    .map((study) => study.id)
    .join(",");
}

/** Simple moving average of the closes: nothing before `period` candles. */
export function sma(candles: Candle[], period: number): Series {
  const out: Series = new Array<number | null>(candles.length).fill(null);
  if (period < 1 || candles.length < period) return out;
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].c;
    if (i >= period) sum -= candles[i - period].c;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** The three lines of Bollinger Bands: the average and `mult` population standard deviations either side. */
export interface BollingerBands {
  mid: Series;
  upper: Series;
  lower: Series;
}

export function bollinger(candles: Candle[], period = 20, mult = 2): BollingerBands {
  const mid = sma(candles, period);
  const upper: Series = new Array<number | null>(candles.length).fill(null);
  const lower: Series = new Array<number | null>(candles.length).fill(null);
  for (let i = period - 1; i < candles.length; i++) {
    const mean = mid[i];
    if (mean == null) continue;
    let squares = 0;
    for (let j = i - period + 1; j <= i; j++) squares += (candles[j].c - mean) ** 2;
    const deviation = Math.sqrt(squares / period);
    upper[i] = mean + mult * deviation;
    lower[i] = mean - mult * deviation;
  }
  return { mid, upper, lower };
}

/**
 * RSI of the closes with Wilder's smoothing: the first average gain and loss are plain averages of
 * the first `period` changes, then each is (previous x (period - 1) + this change) / period.
 * Nothing before `period + 1` candles. No loss at all reads 100, no change at all 50.
 */
export function rsi(candles: Candle[], period = 14): Series {
  const out: Series = new Array<number | null>(candles.length).fill(null);
  if (period < 1 || candles.length <= period) return out;
  const read = (gain: number, loss: number) => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = candles[i].c - candles[i - 1].c;
    if (change > 0) gain += change;
    else loss -= change;
  }
  gain /= period;
  loss /= period;
  out[period] = read(gain, loss);
  for (let i = period + 1; i < candles.length; i++) {
    const change = candles[i].c - candles[i - 1].c;
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = read(gain, loss);
  }
  return out;
}

/** The studies that are switched on, each over all loaded candles; null for one that is off. */
export interface StudyLines {
  sma20: Series | null;
  sma50: Series | null;
  boll: BollingerBands | null;
  rsi: Series | null;
}

export function studyLines(candles: Candle[], on: StudyChoice): StudyLines {
  return {
    sma20: on.sma20 ? sma(candles, 20) : null,
    sma50: on.sma50 ? sma(candles, 50) : null,
    boll: on.boll ? bollinger(candles, 20, 2) : null,
    rsi: on.rsi ? rsi(candles, 14) : null,
  };
}

/** "Nice" grid step for a price range: 1, 2 or 5 x a power of ten. */
export function niceStep(range: number, lines: number): number {
  const raw = range / Math.max(1, lines);
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  return (unit >= 5 ? 5 : unit >= 2 ? 2 : 1) * power;
}

/** The prices of the grid between `lo` and `hi`: multiples of `step`, lowest first. */
export function gridPrices(lo: number, hi: number, step: number): number[] {
  const out: number[] = [];
  if (!(step > 0) || !(hi > lo)) return out;
  for (let p = Math.ceil(lo / step) * step; p <= hi && out.length < 200; p += step) out.push(p);
  return out;
}

/** A candle's open time as the axis writes it, by the desk's clock: the time of day, with the date on an hourly or four-hourly chart or when `withDay` asks.
 * A daily candle is a day of UTC, as Hyperliquid cuts it, and has its date alone: in the computer's time west of UTC it would be named after the day before. */
export function timeLabel(t: number, interval: CandleInterval, withDay: boolean): string {
  if (interval === "1d") return `${deskDayMonth(t, "utc")}.${new Date(t).getUTCFullYear()}`;
  return interval === "1h" || interval === "4h" || withDay ? deskStamp(t) : deskMinute(t);
}

/**
 * Where the loaded candles changed. `keep` candles at the start are the same as before. When only
 * the last candle was rebuilt, or candles were added behind it, `tail` is true and the chart
 * updates them one by one; otherwise the whole series is set again.
 */
export function candleChange(before: readonly Candle[], after: readonly Candle[]): { keep: number; tail: boolean } {
  const same = (a: Candle, b: Candle) => a === b || (a.t === b.t && a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v);
  let keep = 0;
  const limit = Math.min(before.length, after.length);
  while (keep < limit && same(before[keep], after[keep])) keep++;
  const rebuilt = keep === before.length - 1;
  const tail = before.length > 0 && keep >= before.length - 1 && after.length >= before.length && (!rebuilt || after[keep]?.t === before[keep].t);
  return { keep, tail };
}

/** What a mark on the chart is: a price alert still waiting, one that fired, another venue's price, or a horizontal line the user drew. */
export type MarkKind = "alert" | "fired" | "reference" | "line";

/**
 * A line on the chart that is not an order of the desk: a price alert (removable from the chart)
 * or a reference quote. `px` is the level, `label` what the line says on the left.
 */
export interface ChartMark {
  id: string;
  kind: MarkKind;
  px: number;
  label: string;
  /** the alert's id, for the lines that can be removed */
  alertId?: number;
  /** the drawing a horizontal line belongs to */
  drawingId?: string;
  /** a ray: the line starts at this time (ms) and runs on to the right, not across the whole chart */
  fromT?: number;
  /** a drawing that is selected */
  selected?: boolean;
  /** a reference quote that is old or has no price yet */
  stale?: boolean;
  /** the look a line the user drew was given: its color, dash and width, and whether it carries its name */
  look?: { color: string; dash: number[]; width: number; name: boolean };
}

const NOTE_SHOWN = 24;

/** The price alerts of a market as marks: a waiting one at its level, a fired one at its level too, named apart. */
export function alertMarks(coin: string, alerts: readonly PriceAlert[] | undefined, szDecimals: number, pxMaxDecimals = PERP_PX_DECIMALS): ChartMark[] {
  const marks: ChartMark[] = [];
  for (const alert of alerts ?? []) {
    // an alert on a sloped line or a zone has no level of its own to draw: its drawing carries it
    if (alert.coin !== coin || !(alert.px > 0) || alert.line || alert.zone) continue;
    const arrow = alert.way === "up" ? "▲" : "▼";
    if (alert.fired_ms == null) {
      const note = alert.note ? ` ${alert.note.length > NOTE_SHOWN ? `${alert.note.slice(0, NOTE_SHOWN - 1)}…` : alert.note}` : "";
      marks.push({ id: `alert:${alert.id}`, kind: "alert", px: alert.px, label: `ALERT ${arrow}${note} ×`, alertId: alert.id });
    } else {
      const at = alert.fired_px != null && alert.fired_px > 0 ? ` at ${fmtTickPx(alert.fired_px, szDecimals, pxMaxDecimals)}` : "";
      marks.push({ id: `alert:${alert.id}`, kind: "fired", px: alert.px, label: `FIRED ${arrow}${at} ×`, alertId: alert.id });
    }
  }
  return marks;
}

/**
 * The other venues' mids of a market as thin lines: "Binance 64,250.1 (+1.2 bps)". Nothing unless
 * the desk was started with reference feeds, and only for the market the quotes stand for. A quote
 * with no mid has no line.
 */
export function referenceMarks(coin: string, reference: ReferenceView | undefined, szDecimals: number, pxMaxDecimals = PERP_PX_DECIMALS): ChartMark[] {
  if (!reference || !reference.allowed) return [];
  if (reference.coin && reference.coin !== coin) return [];
  const marks: ChartMark[] = [];
  for (const quote of reference.quotes) {
    if (quote.mid == null || !(quote.mid > 0)) continue;
    const basis = quote.basis_bps == null ? "" : ` (${fmtSignedBps(quote.basis_bps, 1)})`;
    marks.push({ id: `ref:${quote.venue}`, kind: "reference", px: quote.mid, label: `${quote.venue} ${fmtAvgPx(quote.mid, szDecimals, pxMaxDecimals)}${basis}`, stale: quote.stale });
  }
  return marks;
}

/**
 * The span of prices the chart shows for candles whose lows and highs are `lo` and `hi`: a level
 * close enough to them widens it (one far off stays outside, with an arrow tag at the edge).
 */
export function pricesWithLevels(lo: number, hi: number, levels: readonly { px: number }[]): { lo: number; hi: number } {
  const span = Math.max(hi - lo, hi * 1e-4);
  let low = lo;
  let high = hi;
  for (const level of levels) {
    if (level.px > hi && level.px - hi <= span * 0.6) high = Math.max(high, level.px);
    if (level.px < lo && lo - level.px <= span * 0.6) low = Math.min(low, level.px);
  }
  return { lo: low, hi: high };
}

/**
 * Where a time sits on the chart's index axis: the candle number, fractional between two candles
 * and beyond the first and the last (one candle of `interval` ms per step there). Null without candles.
 */
export function timeToLogical(candles: readonly { t: number }[], interval: number, t: number): number | null {
  const n = candles.length;
  if (n === 0 || !Number.isFinite(t)) return null;
  if (t >= candles[n - 1].t) return n - 1 + (t - candles[n - 1].t) / interval;
  if (t <= candles[0].t) return (t - candles[0].t) / interval;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].t <= t) lo = mid;
    else hi = mid;
  }
  return lo + (t - candles[lo].t) / (candles[hi].t - candles[lo].t);
}

/** The other way: the time at a position of the index axis. Null without candles. */
export function logicalToTime(candles: readonly { t: number }[], interval: number, logical: number): number | null {
  const n = candles.length;
  if (n === 0 || !Number.isFinite(logical)) return null;
  if (logical >= n - 1) return candles[n - 1].t + (logical - (n - 1)) * interval;
  if (logical <= 0) return candles[0].t + logical * interval;
  const i = Math.floor(logical);
  return candles[i].t + (logical - i) * (candles[i + 1].t - candles[i].t);
}

/** Whether two levels are the same movable line: the same kind of order and the same order. */
export function sameLine(a: ChartLevel, b: ChartLevel): boolean {
  return a.move != null && b.move != null && a.move.kind === b.move.kind && a.move.oid === b.move.oid;
}

/** Whether two prices are the same to a part in a billion. */
export function samePx(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
}

/** A released line the order list does not show at its new price yet. */
export interface PendingMove {
  /** the market it was moved on: drawn on that market's chart only */
  market: string;
  level: ChartLevel;
  /** where it is drawn: the released price, then the one the core answered */
  px: number;
  /** set once the core accepted the move: drops the line after the settle time */
  timer: number;
}

export function moveOf<T extends { level: ChartLevel }>(moves: readonly T[], level: ChartLevel): T | null {
  for (const entry of moves) if (sameLine(entry.level, level)) return entry;
  return null;
}

/** The order list shows a move once a line of that kind is at the new price and the old one has left its place. */
export function moveShown(levels: readonly ChartLevel[], entry: { level: ChartLevel; px: number }): boolean {
  let there = false;
  for (const level of levels) {
    if (level.tone !== entry.level.tone) continue;
    if (samePx(level.px, entry.px)) there = true;
    else if (sameLine(level, entry.level) && samePx(level.px, entry.level.px)) return false;
  }
  return there;
}

/** The horizontal lines among the drawings as marks: they carry a price tag on the axis like an alert does. */
export function lineMarks(drawings: readonly Drawing[], selectedId: string | null, styles?: StyleBook): ChartMark[] {
  const marks: ChartMark[] = [];
  for (const drawing of drawings) {
    if (drawing.kind !== "hline") continue;
    const style = resolveStyle("hline", drawing.style, styles);
    marks.push({
      id: `line:${drawing.id}`,
      kind: "line",
      px: drawing.a.px,
      label: "LINE",
      drawingId: drawing.id,
      ...(drawing.ray ? { fromT: drawing.a.t } : {}),
      selected: drawing.id === selectedId,
      look: { color: style.color, dash: dashArray(style.dash, style.width), width: style.width, name: style.label },
    });
  }
  return marks;
}

/** Candles kept per chart, the same bound as the engine. */
export const CANDLES_KEEP = 360;

/**
 * The candle list after a push: the candles of `incoming` (the one being built and the one before
 * it, so a close between two pushes is kept) replace those of the same open time or are added
 * behind the last one. The list is kept to its newest `keep`.
 */
export function mergeCandles(items: readonly Candle[], incoming: readonly Candle[], keep = CANDLES_KEEP): Candle[] {
  const out = items.slice();
  for (const candle of incoming) {
    const last = out[out.length - 1];
    if (!last || candle.t > last.t) out.push(candle);
    else {
      const index = out.findIndex((c) => c.t === candle.t);
      if (index >= 0) out[index] = candle;
    }
  }
  return out.length > keep ? out.slice(-keep) : out;
}

/** The markets a further chart starts on: the most traded perps that are not already on a chart. */
export function topMarkets(markets: readonly { coin: string; volume: number; kind?: string }[], skip: readonly string[], count: number): string[] {
  return markets
    .filter((market) => (market.kind ?? "perp") === "perp" && !skip.includes(market.coin))
    .sort((a, b) => b.volume - a.volume)
    .slice(0, count)
    .map((market) => market.coin);
}

/** One entry of the chart's legend: a line or study that is on, with its value at every candle (the middle line of Bollinger Bands). */
export interface LegendLine {
  id: IndicatorId | StudyId;
  values: Series;
}

export function legendLines(candles: Candle[], indicators: IndicatorChoice, studies: StudyChoice): LegendLine[] {
  const lines: LegendLine[] = [];
  if (indicators.vwap) lines.push({ id: "vwap", values: vwap(candles) });
  if (indicators.ema20) lines.push({ id: "ema20", values: ema(candles, 20) });
  if (indicators.ema50) lines.push({ id: "ema50", values: ema(candles, 50) });
  if (studies.sma20) lines.push({ id: "sma20", values: sma(candles, 20) });
  if (studies.sma50) lines.push({ id: "sma50", values: sma(candles, 50) });
  if (studies.boll) lines.push({ id: "boll", values: bollinger(candles, 20, 2).mid });
  if (studies.rsi) lines.push({ id: "rsi", values: rsi(candles, 14) });
  return lines;
}

// the timeframes and the markets of the charts after the first

export const INTERVALS: CandleInterval[] = ["1m", "5m", "15m", "30m", "1h", "4h", "1d"];

/** What one chart after the first shows. */
export interface CellConfig {
  /** empty: one of the most traded markets, as long as none is chosen */
  coin: string;
  interval: CandleInterval;
}

export const DEFAULT_CELLS: CellConfig[] = [
  { coin: "", interval: "5m" },
  { coin: "", interval: "15m" },
  { coin: "", interval: "1h" },
];

/** The three cells as remembered: anything that is not a market name and a timeframe falls back to the default. */
export function parseCells(text: string): CellConfig[] {
  let raw: unknown = [];
  try {
    raw = JSON.parse(text || "[]");
  } catch {
    raw = [];
  }
  const list = Array.isArray(raw) ? raw : [];
  return DEFAULT_CELLS.map((fallback, i) => {
    const item = list[i] as Partial<CellConfig> | undefined;
    return {
      coin: typeof item?.coin === "string" && item.coin.length <= 40 ? item.coin : fallback.coin,
      interval: item?.interval && INTERVALS.includes(item.interval) ? item.interval : fallback.interval,
    };
  });
}
