// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Bar Replay: the history a chart replays and the cursor that walks it. The bars come from
// `POST /api/script/bars` (the desk's own history of a market, closed bars only); the chart shows
// the bars up to the cursor and nothing after it, and every bar the cursor passes is told to the
// Replay Paper account (src/replayPaper.ts). No DOM and no React in here, so it is tested on its
// own (tests/replay-paper.test.mjs).

import { INTERVAL_MS } from "./flow.ts";
import { sizeForUsd } from "./order.ts";
import { advance, floorToLot, newAccount, paperFees, type ExitsDraft, type PaperAccount, type PaperFees, type PaperMarket, type PlaceContext } from "./replayPaper.ts";
import type { Candle, CandleInterval } from "./types";

/** How many bars a replay loads: the choices of its switch (the core answers 50 to 5000). */
export const REPLAY_BARS = [500, 1000, 2000, 5000] as const;

/** How many bars a second the replay plays. */
export const REPLAY_SPEEDS = [1, 2, 5, 10, 20] as const;

/** `POST /api/script/bars`: a market's history as a script sees it. A series the desk has nothing for is empty, a bar it lacks is `null`. */
export interface ReplayAnswer {
  /** the open time of each bar, ms */
  time: number[];
  open: (number | null)[];
  high: (number | null)[];
  low: (number | null)[];
  close: (number | null)[];
  volume: (number | null)[];
  market: {
    coin: string;
    name: string;
    interval: string;
    spot: boolean;
    /** an imported file: the gap between its bars (the answer has no interval of a market then) */
    interval_ms?: number | null;
    taker_bps: number;
    maker_bps?: number | null;
    builder_bps?: number | null;
    fees_source?: string | null;
    /** where the desk's recording covers the bars: `null` when it covers none */
    recorded: null | { intervals: [number, number][]; flow_bars: number; context_bars: number; dropped: number };
  };
  /** how many bars have closed: the last one may still be forming */
  closed: number;
}

/** The history a replay walks. */
export interface ReplayData {
  coin: string;
  name: string;
  interval: CandleInterval;
  barMs: number;
  /** the closed bars, oldest first */
  bars: Candle[];
  spot: boolean;
  fees: PaperFees;
  feesSource: string;
  /** the time the desk's recording covers inside the bars (ends inclusive) */
  recorded: [number, number][];
}

const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * The bars of an answer as candles: only the bars that have closed, and only those with an open, a
 * high, a low and a close (a bar the exchange left out is not invented). The reason when there is
 * nothing to replay.
 */
export function parseReplay(answer: ReplayAnswer, interval: CandleInterval): ReplayData | string {
  // the bars of an imported file have a gap of their own
  const barMs = answer?.market?.interval_ms && answer.market.interval_ms > 0 ? answer.market.interval_ms : INTERVAL_MS[interval];
  const times = Array.isArray(answer?.time) ? answer.time : [];
  const closed = Math.max(0, Math.min(times.length, Math.floor(Number(answer?.closed ?? times.length))));
  const bars: Candle[] = [];
  for (let i = 0; i < closed; i += 1) {
    const t = times[i];
    const o = answer.open?.[i];
    const h = answer.high?.[i];
    const l = answer.low?.[i];
    const c = answer.close?.[i];
    if (!finite(t) || !finite(o) || !finite(h) || !finite(l) || !finite(c)) continue;
    if (bars.length > 0 && t <= bars[bars.length - 1].t) continue;
    const v = answer.volume?.[i];
    bars.push({ t, o, h, l, c, v: finite(v) ? v : 0, n: 0 });
  }
  if (bars.length < 3) return "Hyperliquid gave too few closed bars of this market to replay";
  const market = answer.market;
  const recorded = (market?.recorded?.intervals ?? []).filter((span): span is [number, number] => Array.isArray(span) && finite(span[0]) && finite(span[1]));
  return {
    coin: market?.coin ?? "",
    name: market?.name ?? market?.coin ?? "",
    interval,
    barMs,
    bars,
    spot: market?.spot === true,
    fees: paperFees({ taker_bps: market?.taker_bps ?? 0, maker_bps: market?.maker_bps, builder_bps: market?.builder_bps }),
    feesSource: market?.fees_source ?? "",
    recorded,
  };
}

/** Where a replay starts when nothing else was asked: a fifth of the history from the end, so there is plenty to play. */
export function defaultStart(count: number): number {
  return Math.max(0, Math.min(count - 2, Math.floor(count * 0.8)));
}

/** The bar a time falls in, or null before the first bar or after the last. */
export function indexAtTime(bars: readonly Candle[], t: number, barMs: number): number | null {
  const n = bars.length;
  if (n === 0 || !Number.isFinite(t) || t < bars[0].t || t >= bars[n - 1].t + barMs) return null;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const STAMP = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*(?:Z|UTC)?$/i;

/** A date and time typed in UTC ("2026-11-28 14:30", "2026-11-28T14:30Z", or a day alone for its midnight) as ms; null when it is not one. */
export function parseUtcStamp(text: string): number | null {
  const match = STAMP.exec(text.trim());
  if (!match) return null;
  const [year, month, day, hour, minute, second] = [match[1], match[2], match[3], match[4] ?? "0", match[5] ?? "0", match[6] ?? "0"].map(Number);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const back = new Date(ms);
  // a day that does not exist (February 30) or an hour past 23 rolls over: that is not what was typed
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  return ms;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-11-28 14:30" in UTC. */
export function fmtUtcStamp(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** The same moment on this computer's clock: "your time 2026-11-28 17:30 (UTC+03:00)". */
export function localHint(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const offset = -d.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return `your time ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)})`;
}

/** Why a typed start cannot be used, or null: the text is not a time, or the time is outside the bars loaded. */
export function startProblem(data: ReplayData, text: string): string | null {
  const t = parseUtcStamp(text);
  if (t == null) return "type a UTC date and time as 2026-11-28 14:30";
  const first = data.bars[0].t;
  const last = data.bars[data.bars.length - 1].t + data.barMs;
  if (t < first) return `the loaded bars start at ${fmtUtcStamp(first)} UTC: pick a later time or load more bars`;
  if (t >= last) return `the loaded bars end at ${fmtUtcStamp(last)} UTC`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// the cursor

/** Where a replay stands: where it started, the bar the cursor is on, and the account that has traded the bars up to it. */
export interface ReplayRun {
  start: number;
  cursor: number;
  account: PaperAccount;
}

export function startRun(index: number, balance: number): ReplayRun {
  return { start: index, cursor: index, account: newAccount(balance) };
}

/** The bar the cursor is on has been told to the account; there is no bar after it. */
export function atEnd(data: ReplayData, run: ReplayRun): boolean {
  return run.cursor >= data.bars.length - 1;
}

/** One bar on: the account trades it. The same run comes back at the end of the history. */
export function stepRun(data: ReplayData, market: PaperMarket, run: ReplayRun): ReplayRun {
  if (atEnd(data, run)) return run;
  const bar = data.bars[run.cursor + 1];
  return { start: run.start, cursor: run.cursor + 1, account: advance(run.account, market, bar) };
}

/** The same start again: the cursor goes back to it and the account starts over with its balance. */
export function rewindRun(run: ReplayRun, balance: number): ReplayRun {
  return startRun(run.start, balance);
}

/** The bars the chart shows: up to the cursor (all of them while a start is being picked). */
export function shownBars(data: ReplayData, run: ReplayRun, all: boolean): Candle[] {
  return all ? data.bars : data.bars.slice(0, run.cursor + 1);
}

/** The moment orders are placed at: the close of the cursor's bar, so they fill from the bar after it. */
export function placeContext(data: ReplayData, run: ReplayRun): PlaceContext {
  const bar = data.bars[run.cursor];
  return { from: bar.t + data.barMs, last: bar.c };
}

export function paperMarketOf(data: ReplayData, szDecimals: number, pxMaxDecimals: number): PaperMarket {
  return { coin: data.coin, szDecimals, pxMaxDecimals, fees: data.fees, spot: data.spot };
}

/** The read of the desk's recorded trades inside one bar (`GET /api/record/trades`). */
export function barTradesUrl(coin: string, barT: number, barMs: number, limit: number): string {
  return `/api/record/trades?coin=${encodeURIComponent(coin)}&from=${Math.round(barT)}&to=${Math.round(barT + barMs - 1)}&limit=${Math.round(limit)}`;
}

/** The time the recording covers inside a bar, as a share of the bar (0 to 1), to say whether its tape can be shown. */
export function recordedShare(data: ReplayData, barT: number): number {
  const end = barT + data.barMs;
  let covered = 0;
  for (const [from, to] of data.recorded) covered += Math.max(0, Math.min(end, to) - Math.max(barT, from));
  return Math.min(1, covered / data.barMs);
}

// ---------------------------------------------------------------------------------------------
// the form

/** One rung of the form as typed. */
export interface RungText {
  px: string;
  share: string;
}

/** The stop and the rungs of the form as typed: a blank field is nothing, a half-filled rung is named. */
export function exitsFromText(stop: string, rungs: readonly RungText[]): ExitsDraft | string {
  let stopPx: number | null = null;
  if (stop.trim() !== "") {
    stopPx = Number(stop);
    if (!(stopPx > 0)) return "the stop price must be a number above zero";
  }
  const out: { px: number; share: number }[] = [];
  for (const [i, row] of rungs.entries()) {
    const px = row.px.trim();
    const share = row.share.trim();
    if (px === "" && share === "") continue;
    if (px === "" || share === "") return `rung ${i + 1}: give its price and its share of the position`;
    if (!(Number(px) > 0)) return `rung ${i + 1}: the price must be a number above zero`;
    if (!(Number(share) > 0)) return `rung ${i + 1}: the share must be a number above zero`;
    out.push({ px: Number(px), share: Number(share) });
  }
  return { stop: stopPx, rungs: out };
}

/** The size of an order in coins from what was typed: dollars at the price (as the desk's own forms size them), or coins cut to the lot. */
export function sizeFromText(unit: "usd" | "coin", text: string, px: number, szDecimals: number): number | string {
  const value = Number(text);
  if (text.trim() === "" || !(value > 0) || !Number.isFinite(value)) return unit === "usd" ? "enter the size in dollars" : "enter the size in coins";
  const size = unit === "usd" ? sizeForUsd(value, px, szDecimals) : floorToLot(value, szDecimals);
  return size > 0 ? size : `the size is under one lot (${10 ** -szDecimals})`;
}

// ---------------------------------------------------------------------------------------------
// the keyboard

export type ReplayKey = "toggle" | "step";

/**
 * What a key does on the replaying chart: Space plays and pauses, the right arrow goes one bar on.
 * Nothing while a field or a button has the focus (Space is theirs), or with a modifier held.
 */
export function replayKey(event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean; targetTag?: string }): ReplayKey | null {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  const tag = (event.targetTag ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return null;
  if (event.key === " " || event.key === "Spacebar") return "toggle";
  if (event.key === "ArrowRight") return "step";
  return null;
}

/** The delay between two bars at `speed` bars a second. */
export function stepDelayMs(speed: number): number {
  return speed > 0 ? Math.round(1000 / speed) : 1000;
}
