// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's Leak Audit (`GET /api/analytics/leaks`) and its day counter (`GET /api/cost/today`), from the simulator's own
// fills, funding payments and markouts: the shapes of crates/kerf/src/leaks.rs and core_today.rs. Every `*_usd` is a cost -
// positive is money lost - and a line nothing was measured on is null, never a zero.
//
// The spread is the book's half spread when the fill was booked (the sandbox has no send apart from the booking): a cost on a taker
// fill, a gain on a maker fill, as the core counts it; the Slippage line is the rest of a taker fill's distance from the mid.

import { paidLeaks, type LeakId, type LeakLine, type LeakRow, type Leaks } from "../leaks.ts";
import { makerFeeSaving, tcaNoteOf, type TcaFillRec, type TcaMarket } from "./tca.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BPS = 10_000;

export interface LeakSource {
  fills: TcaFillRec[];
  fundings: { t: number; usdc: number; coin: string }[];
  market: (coin: string) => TcaMarket | null;
  name: (coin: string) => string;
  now: number;
}

/** The start of the day `now` is in, for a day that begins at `startH` o'clock UTC (core_today.rs, `day_start_ms`). */
export function dayStartMs(now: number, startH: number): number {
  const hour = Math.floor(now / HOUR_MS);
  const into = (hour + 24 - (((startH % 24) + 24) % 24)) % 24;
  return (hour - Math.min(into, hour)) * HOUR_MS;
}

/** The hour a day begins at, as the query gives it; null when it is not an hour of the day. */
export function startHourOf(text: string | null): number | null {
  if (text == null || text === "") return 0;
  const hour = Number(text);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

interface Sums extends LeakLine {
  spreadSeen: boolean;
}

const empty = (): Sums => ({
  fills: 0,
  volume_usd: 0,
  fees_usd: 0,
  kerf_fee_usd: 0,
  unpriced_fees: 0,
  spread_usd: null,
  spread_fills: 0,
  slippage_usd: null,
  slippage_fills: 0,
  markout_usd: null,
  markout_fills: 0,
  funding_usd: 0,
  stop_overrun_usd: null,
  stop_fills: 0,
  priority_usd: 0,
  total_usd: 0,
  total_bps: null,
  spreadSeen: false,
});

function addFill(line: Sums, fill: TcaFillRec): void {
  line.fills += 1;
  line.volume_usd += fill.usd;
  line.fees_usd += fill.fee;
  line.kerf_fee_usd += fill.builder;
  const half = tcaNoteOf(fill)?.halfSpreadBps;
  if (half !== undefined && Number.isFinite(half)) {
    line.spread_usd = (line.spread_usd ?? 0) + ((fill.liquidity === "maker" ? -half : half) / BPS) * fill.usd;
    line.spread_fills += 1;
  }
  if (fill.liquidity === "maker") {
    if (fill.m30 !== null) {
      line.markout_usd = (line.markout_usd ?? 0) - (fill.m30 / BPS) * fill.usd;
      line.markout_fills += 1;
    }
    return;
  }
  const note = tcaNoteOf(fill);
  if (!note) return;
  const sign = fill.isBuy ? 1 : -1;
  if (note.stopTrigger !== undefined) {
    line.stop_overrun_usd = (line.stop_overrun_usd ?? 0) + sign * (fill.px - note.stopTrigger) * fill.sz;
    line.stop_fills += 1;
  } else {
    line.slippage_usd = (line.slippage_usd ?? 0) + sign * (fill.px - note.mid) * fill.sz - (half !== undefined && Number.isFinite(half) ? (half / BPS) * fill.usd : 0);
    line.slippage_fills += 1;
  }
}

function finish(sums: Sums): LeakLine {
  const { spreadSeen: _spreadSeen, ...line } = sums;
  line.total_usd = line.fees_usd + (line.spread_usd ?? 0) + (line.slippage_usd ?? 0) + (line.markout_usd ?? 0) + line.funding_usd + (line.stop_overrun_usd ?? 0) + line.priority_usd;
  line.total_bps = line.volume_usd > 0 ? (line.total_usd / line.volume_usd) * BPS : null;
  return line;
}

const LINE_OF: readonly [LeakId, (line: LeakLine) => number | null][] = [
  ["fees", (l) => l.fees_usd],
  ["spread", (l) => l.spread_usd],
  ["slippage", (l) => l.slippage_usd],
  ["markout", (l) => l.markout_usd],
  ["funding", (l) => l.funding_usd],
  ["stop_overrun", (l) => l.stop_overrun_usd],
  ["priority", (l) => l.priority_usd],
];

/** The audit of a range: `today` (from the hour the day starts at), `7d`, `30d`, `session` or `all` (this visit: every fill it has). Null for any other word. */
export function leaksOf(source: LeakSource, range: string | null, startH: number): Leaks | null {
  const word = range ?? "today";
  const from = word === "today" ? dayStartMs(source.now, startH) : word === "7d" ? source.now - 7 * DAY_MS : word === "30d" ? source.now - 30 * DAY_MS : word === "session" || word === "all" ? 0 : null;
  if (from === null) return null;
  const total = empty();
  const markets = new Map<string, Sums>();
  const hours = Array.from({ length: 24 }, empty);
  const hourOf = (t: number) => Math.floor(t / HOUR_MS) % 24;
  const marketOf = (coin: string) => {
    let line = markets.get(coin);
    if (!line) markets.set(coin, (line = empty()));
    return line;
  };
  for (const fill of source.fills) {
    if (fill.t < from || fill.t > source.now) continue;
    for (const line of [total, marketOf(fill.coin), hours[hourOf(fill.t)]]) addFill(line, fill);
  }
  for (const payment of source.fundings) {
    if (payment.t < from || payment.t > source.now) continue;
    // a payment received is a gain: a cost below zero
    for (const line of [total, marketOf(payment.coin), hours[hourOf(payment.t)]]) line.funding_usd -= payment.usdc;
  }
  const done = finish(total);
  let main: LeakId | null = null;
  let most = 0;
  for (const [id, of] of LINE_OF) {
    const usd = of(done);
    if (usd !== null && usd > most) [main, most] = [id, usd];
  }
  const by_market: LeakRow[] = [...markets.entries()]
    .map(([coin, line]) => ({ key: coin, name: source.name(coin), ...finish(line) }))
    .sort((a, b) => b.total_usd - a.total_usd || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const by_hour: LeakRow[] = hours.map((line, hour) => {
    const key = String(hour).padStart(2, "0");
    return { key, name: `${key}:00 UTC`, ...finish(line) };
  });
  return { range: word, from_ms: from, to_ms: source.now, total: done, main, by_market, by_hour, network: "sandbox", mode: "paper" };
}

const CSV_HEADER = "scope,key,name,fills,volume_usd,fees_usd,kerf_fee_usd,spread_usd,slippage_usd,markout_30s_usd,funding_usd,stop_overrun_usd,priority_usd,total_usd,total_bps";

/** The audit as the desk's CSV: the total, a row per market, a row per hour that has anything. An empty cell is a line not measured.
 * Its totals are what was paid, as on the page: `markout_30s_usd` is a column of its own and in no sum. */
export function leaksCsv(audit: Leaks): string {
  const leaks = paidLeaks(audit);
  const cell = (value: number | null) => (value === null ? "" : value.toFixed(6));
  const quoted = (text: string) => (/[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  const row = (scope: string, key: string, name: string, l: LeakLine) =>
    [scope, quoted(key), quoted(name), l.fills, cell(l.volume_usd), cell(l.fees_usd), cell(l.kerf_fee_usd), cell(l.spread_usd), cell(l.slippage_usd), cell(l.markout_usd), cell(l.funding_usd), cell(l.stop_overrun_usd), cell(l.priority_usd), cell(l.total_usd), l.total_bps === null ? "" : l.total_bps.toFixed(4)].join(",");
  const lines = [CSV_HEADER, row("total", "", "", leaks.total)];
  for (const market of leaks.by_market) lines.push(row("market", market.key, market.name, market));
  for (const hour of leaks.by_hour) if (hour.fills > 0 || hour.funding_usd !== 0) lines.push(row("hour", hour.key, hour.name, hour));
  return `${lines.join("\n")}\n`;
}

/** `GET /api/cost/today`: the day's fees, and what the maker fills saved against the market's taker rate (core_today.rs). */
export function todayOf(source: LeakSource, startH: number) {
  const from = dayStartMs(source.now, startH);
  let fees = 0;
  let fills = 0;
  let saved = 0;
  let savedFills = 0;
  let unpriced = 0;
  for (const fill of source.fills) {
    if (fill.t < from || fill.t > source.now) continue;
    fills += 1;
    fees += fill.fee;
    const market = source.market(fill.coin);
    const saving = makerFeeSaving(fill.liquidity === "maker", fill.usd, market ? market.takerBps / BPS : null, fill.fee, fill.builder);
    if (saving.kind === "saved") {
      saved += saving.usd;
      savedFills += 1;
    } else if (saving.kind === "unpriced") unpriced += 1;
  }
  return {
    start_ms: from,
    start_h: startH,
    fees_usd: fees,
    unpriced_fees: 0,
    fills,
    // null: there are maker fills and none of them can be priced
    saved_vs_taker_usd: savedFills === 0 && unpriced > 0 ? null : saved,
    saved_unpriced: unpriced,
    complete: true,
  };
}
