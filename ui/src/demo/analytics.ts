// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's ANALYTICS answer, computed from the simulator's own fills and funding payments with
// the definitions of the desk's core (crates/kerf/src/analytics.rs): the net P&L of a fill is its
// realized P&L minus its fee (the fee of a spot buy is paid in the token and left out), a funding
// payment adds its USDC, days are UTC days, and the Sharpe figure is the mean over the standard
// deviation of the active days' net times the square root of 365. The sandbox has only this visit's
// fills, so every range holds the same ones.
//
// Win rate, avg win, avg loss, expectancy, largest win and loss and the profit factor are worked out
// on CLOSED TRADES, as the core does: a closing fill (the closing part of a fill that flips a
// position) is one trade whose net is its realized P&L, less the fee of its closing part, less the
// entry fees of the lots it closes (FIFO, pro rata to the size closed), plus the funding those lots
// accrued. So the nets of the closed trades plus what is still open (`open_costs_usd`: the entry fees
// and the funding of positions still open) are the net P&L of the range, always. See `roundTrips`.

import type { Analytics, AnalyticsDay, AnalyticsEngine, AnalyticsMetrics, JournalRange } from "../types";

const DAY_MS = 86_400_000;
const RANGES: JournalRange[] = ["session", "today", "7d", "30d", "all"];

/** The part of a fill the analytics read. */
export interface AnalyticsFill {
  t: number;
  usd: number;
  maker: boolean;
  /** the exchange's and the builder's fee together */
  fee: number;
  realized: number;
  /** a spot buy: its fee was paid in the token it bought */
  feeInKind: boolean;
  /**
   * The market, the side and the size, to walk what is open. A fill without them (a hand-made one) is a close when it
   * realized something and a cost waiting in `open_costs_usd` when it did not.
   */
  coin?: string;
  isBuy?: boolean;
  sz?: number;
  spot?: boolean;
  /** who sent it, as the core writes it: "manual", "engine#3", "bot#1" */
  owner?: string;
}

export interface AnalyticsFunding {
  t: number;
  usdc: number;
  /** the market the payment was settled on (a payment without one waits for a close that no lot is behind) */
  coin?: string;
}

export interface AnalyticsSource {
  fills: AnalyticsFill[];
  fundings: AnalyticsFunding[];
  /** when the session began, and now (simulated clock) */
  from_ms: number;
  to_ms: number;
  network: Analytics["network"];
  account: string | null;
  mode: Analytics["mode"];
}

export function rangeOf(text: string | null | undefined): JournalRange | null {
  const value = (text ?? "session").trim().toLowerCase();
  return RANGES.find((candidate) => candidate === value) ?? null;
}

/** Why a range is refused, in the core's words (any case and spaces around are fine), or `null`. */
export function analyticsRangeProblem(text: string | null | undefined): string | null {
  if (rangeOf(text)) return null;
  return `unknown range '${(text ?? "").trim().toLowerCase().slice(0, 16)}' (session, today, 7d, 30d or all)`;
}

/** `YYYY-MM-DD` of a UTC day number (days since 1970-01-01). */
export function civilDate(days: number): string {
  return new Date(days * DAY_MS).toISOString().slice(0, 10);
}

interface Event {
  t: number;
  net: number;
  realized: number;
  fees: number;
  funding: number;
  /** `trade`: the net of the closed trade the fill ended, `null` when it closed nothing */
  fill: { usd: number; maker: boolean; trade: number | null; engine: string; isBuy: boolean } | null;
}

// the closed trades (the twin of `round_trips` in crates/kerf/src/analytics.rs)

/** What is too small to be a size: the dust of adding decimals as floats. */
const DUST = 1e-9;

/** A size that is open and what it carries: its entry fee and the funding it accrued, as cash flow (negative: paid). */
interface Lot {
  rem: number;
  cost: number;
}

/** What is open on a market: lots of one side, the oldest first, and the funding that came while nothing was open. */
interface Book {
  lots: Lot[];
  long: boolean;
  pending: number;
}

/** What the fee of a fill takes from the net P&L: all of it, except a spot buy's, which the token paid. */
function charged(fill: AnalyticsFill): number {
  return fill.feeInKind ? 0 : fill.fee;
}

function closeLots(book: Book, size: number): { closed: number; cost: number } {
  let closed = 0;
  let cost = 0;
  while (book.lots.length > 0) {
    const lot = book.lots[0];
    const want = size - closed;
    if (want <= size * DUST) break;
    // the oldest lot goes whole when what is wanted reaches it (its size, but for dust)
    const whole = want >= lot.rem * (1 - DUST);
    const take = whole ? lot.rem : want;
    const part = whole ? lot.cost : (lot.cost * take) / lot.rem;
    cost += part;
    closed += take;
    lot.cost -= part;
    lot.rem -= take;
    if (whole) book.lots.shift();
  }
  return { closed, cost };
}

/** A funding payment goes to what is open, pro rata to the sizes; with nothing open it waits. */
function fundBook(book: Book, usdc: number): void {
  const total = book.lots.reduce((sum, lot) => sum + lot.rem, 0);
  if (book.lots.length === 0 || !(total > 0)) {
    book.pending += usdc;
    return;
  }
  for (const lot of book.lots) lot.cost += (usdc * lot.rem) / total;
}

/**
 * Walks the fills (the ones before the range only to know what was open when it began) and the range's funding in time order
 * and closes trades. Nothing of the range's net P&L is lost: every realized P&L, fee and funding payment of the range ends in
 * a closed trade (`closed`, by the index of the fill that closed it) or in `openCosts`.
 */
export function roundTrips(fills: AnalyticsFill[], fundings: AnalyticsFunding[], from: number, to: number): { closed: Map<number, number>; closedNet: number; openCosts: number } {
  type Item = { t: number; kind: 0 | 1; fill?: number; payment?: AnalyticsFunding };
  const items: Item[] = [];
  fills.forEach((fill, i) => {
    if (fill.t <= to) items.push({ t: fill.t, kind: 0, fill: i });
  });
  for (const payment of fundings) if (payment.t >= from && payment.t <= to) items.push({ t: payment.t, kind: 1, payment });
  // the order of the analytics' events: by time, a fill before a payment of the same millisecond
  items.sort((a, b) => a.t - b.t || a.kind - b.kind);

  const closed = new Map<number, number>();
  let closedNet = 0;
  let stray = 0;
  const books = new Map<string, Book>();
  const bookOf = (coin: string | undefined): Book => {
    const key = coin ?? "";
    let book = books.get(key);
    if (!book) {
      book = { lots: [], long: true, pending: 0 };
      books.set(key, book);
    }
    return book;
  };
  for (const item of items) {
    if (item.payment) {
      fundBook(bookOf(item.payment.coin), item.payment.usdc);
      continue;
    }
    const index = item.fill as number;
    const fill = fills[index];
    const counted = fill.t >= from;
    const fee = counted ? charged(fill) : 0;
    const realized = counted ? fill.realized : 0;
    // the exchange says it closed something whenever it reports a realized P&L
    const exchangeCloses = fill.realized !== 0;
    const size = fill.sz ?? 0;
    if (!(Number.isFinite(size) && size > 0)) {
      if (counted && realized !== 0) {
        closed.set(index, realized - fee);
        closedNet += realized - fee;
      } else {
        stray -= fee;
      }
      continue;
    }
    const isBuy = fill.isBuy ?? true;
    const spot = fill.spot ?? false;
    const book = bookOf(fill.coin);
    // 1. what it closes of the lots seen open
    let closing = 0;
    let carried = 0;
    if (book.lots.length > 0 && book.long !== isBuy) ({ closed: closing, cost: carried } = closeLots(book, size));
    let rest = size - closing;
    if (rest <= size * DUST) rest = 0;
    // 2. a close with no lot behind it (a position from before the journal, tokens it never saw bought): the funding that waited goes to it
    let ghost = false;
    if (rest > 0 && exchangeCloses && (closing === 0 || spot)) {
      closing += rest;
      rest = 0;
      ghost = true;
    }
    // the whole fee goes with the closing part when nothing is left to open
    const feeClosing = rest > 0 ? (fee * closing) / size : fee;
    // 3. the rest opens a lot (a spot sale that closes nothing cannot open one)
    if (rest > 0) {
      const feeOpening = fee - feeClosing;
      if (spot && !isBuy) {
        stray -= feeOpening;
      } else {
        if (book.lots.length === 0) book.long = isBuy;
        book.lots.push({ rem: rest, cost: -feeOpening });
      }
    }
    if (closing > 0 && counted) {
      let net = realized - feeClosing + carried;
      if (ghost) {
        net += book.pending;
        book.pending = 0;
      }
      if (spot && !exchangeCloses) {
        // a spot sale the exchange gave no realized P&L is no trade (as it never was): what it cost waits with the rest
        stray += net;
      } else {
        closed.set(index, net);
        closedNet += net;
      }
    }
  }
  let openCosts = stray;
  for (const book of books.values()) openCosts += book.pending + book.lots.reduce((sum, lot) => sum + lot.cost, 0);
  return { closed, closedNet, openCosts };
}

/** The answer for a range; one `analyticsRangeProblem` accepts (any other falls back to the session). */
export function analyticsOf(source: AnalyticsSource, rangeText: string | null | undefined): Analytics {
  const range = rangeOf(rangeText) ?? "session";
  const from = source.from_ms;
  const to = source.to_ms;
  const trades = roundTrips(source.fills, source.fundings, from, to);
  const events: Event[] = [
    ...source.fills
      .map((fill, i) => ({ fill, i }))
      .filter(({ fill }) => fill.t >= from && fill.t <= to)
      .map(({ fill, i }) => ({ t: fill.t, net: fill.realized - (fill.feeInKind ? 0 : fill.fee), realized: fill.realized, fees: fill.fee, funding: 0, fill: { usd: fill.usd, maker: fill.maker, trade: trades.closed.get(i) ?? null, engine: (fill.owner ?? "manual").split("#")[0], isBuy: fill.isBuy ?? true } })),
    ...source.fundings.filter((payment) => payment.t >= from && payment.t <= to).map((payment) => ({ t: payment.t, net: payment.usdc, realized: 0, fees: 0, funding: payment.usdc, fill: null })),
  ];
  events.sort((a, b) => a.t - b.t);

  const metrics: AnalyticsMetrics = {
    net_usd: 0,
    realized_usd: 0,
    fees_usd: 0,
    funding_usd: 0,
    volume_usd: 0,
    maker_pct: null,
    fills: 0,
    closing_fills: 0,
    wins: 0,
    losses: 0,
    win_rate_pct: null,
    profit_factor: null,
    avg_win_usd: null,
    avg_loss_usd: null,
    expectancy_usd: null,
    largest_win_usd: null,
    largest_loss_usd: null,
    closed_net_usd: trades.closedNet,
    open_costs_usd: trades.openCosts,
    max_drawdown_usd: 0,
    max_drawdown_from_ms: null,
    max_drawdown_to_ms: null,
    best_day: null,
    worst_day: null,
    active_days: 0,
    winning_days: 0,
    sharpe_active_days: null,
  };
  const engines = new Map<string, AnalyticsEngine>();
  const longs = { trades: 0, net_usd: 0 };
  const shorts = { trades: 0, net_usd: 0 };
  const days = new Map<number, AnalyticsDay>();
  const curve: [number, number][] = [];
  let equity = 0;
  let peak = 0;
  let peakMs: number | null = null;
  let grossWin = 0;
  let grossLoss = 0;
  let makerVolume = 0;
  for (const event of events) {
    equity += event.net;
    curve.push([event.t, equity]);
    if (equity > peak) {
      peak = equity;
      peakMs = event.t;
    }
    const fall = peak - equity;
    if (fall > metrics.max_drawdown_usd) {
      metrics.max_drawdown_usd = fall;
      metrics.max_drawdown_from_ms = peakMs ?? from;
      metrics.max_drawdown_to_ms = event.t;
    }
    metrics.net_usd += event.net;
    metrics.realized_usd += event.realized;
    metrics.fees_usd += event.fees;
    metrics.funding_usd += event.funding;
    const start = Math.floor(event.t / DAY_MS) * DAY_MS;
    let day = days.get(start);
    if (!day) {
      day = { date: civilDate(start / DAY_MS), start_ms: start, net_usd: 0, realized_usd: 0, fees_usd: 0, funding_usd: 0, fills: 0, closing_fills: 0, volume_usd: 0 };
      days.set(start, day);
    }
    day.net_usd += event.net;
    day.realized_usd += event.realized;
    day.fees_usd += event.fees;
    day.funding_usd += event.funding;
    if (!event.fill) continue;
    metrics.fills += 1;
    metrics.volume_usd += event.fill.usd;
    day.fills += 1;
    day.volume_usd += event.fill.usd;
    if (event.fill.maker) makerVolume += event.fill.usd;
    const line = engines.get(event.fill.engine) ?? { engine: event.fill.engine, fills: 0, trades: 0, wins: 0, net_usd: 0, fees_usd: 0, volume_usd: 0, cost_bps: null, avg_hold_ms: null };
    engines.set(event.fill.engine, line);
    line.fills += 1;
    line.net_usd += event.net;
    line.fees_usd += event.fees;
    line.volume_usd += event.fill.usd;
    if (event.fill.trade === null) continue;
    line.trades += 1;
    if (event.fill.trade > 0) line.wins += 1;
    // a buy that closes closes a short
    const side = event.fill.isBuy ? shorts : longs;
    side.trades += 1;
    side.net_usd += event.fill.trade;
    metrics.closing_fills += 1;
    day.closing_fills += 1;
    const outcome = event.fill.trade;
    if (outcome > 0) {
      metrics.wins += 1;
      grossWin += outcome;
      metrics.largest_win_usd = Math.max(metrics.largest_win_usd ?? outcome, outcome);
    } else {
      metrics.losses += 1;
      grossLoss += -outcome;
      metrics.largest_loss_usd = Math.min(metrics.largest_loss_usd ?? outcome, outcome);
    }
  }
  metrics.longs = longs;
  metrics.shorts = shorts;
  metrics.by_engine = [...engines.values()]
    .map((line) => ({ ...line, cost_bps: line.volume_usd > 0 ? (line.fees_usd / line.volume_usd) * 10_000 : null }))
    .sort((a, b) => b.net_usd - a.net_usd || a.engine.localeCompare(b.engine));
  if (metrics.closing_fills > 0) {
    metrics.win_rate_pct = (metrics.wins / metrics.closing_fills) * 100;
    metrics.expectancy_usd = (grossWin - grossLoss) / metrics.closing_fills;
  }
  metrics.profit_factor = grossLoss > 0 ? grossWin / grossLoss : null;
  metrics.avg_win_usd = metrics.wins > 0 ? grossWin / metrics.wins : null;
  metrics.avg_loss_usd = metrics.losses > 0 ? -grossLoss / metrics.losses : null;
  metrics.maker_pct = metrics.volume_usd > 0 ? (makerVolume / metrics.volume_usd) * 100 : null;
  const list = [...days.values()].sort((a, b) => a.start_ms - b.start_ms);
  metrics.active_days = list.length;
  metrics.winning_days = list.filter((day) => day.net_usd > 0).length;
  // the first of equals wins, as in the core
  metrics.best_day = list.reduce<AnalyticsDay | null>((top, day) => (top && top.net_usd >= day.net_usd ? top : day), null);
  metrics.worst_day = list.reduce<AnalyticsDay | null>((low, day) => (low && low.net_usd <= day.net_usd ? low : day), null);
  if (list.length >= 2) {
    const n = list.length;
    const mean = list.reduce((sum, day) => sum + day.net_usd, 0) / n;
    const sd = Math.sqrt(list.reduce((sum, day) => sum + (day.net_usd - mean) ** 2, 0) / (n - 1));
    metrics.sharpe_active_days = sd > 0 ? (mean / sd) * Math.sqrt(365) : null;
  }
  return { range, from_ms: from, to_ms: to, curve, days: list, metrics, skipped_lines: 0, network: source.network, account: source.account, mode: source.mode };
}

/** The calendar as the desk's CSV export: one row per UTC day. */
export function daysCsv(answer: Pick<Analytics, "days">): string {
  const head = "date_utc,net_usd,realized_usd,fees_usd,funding_usd,fills,closing_fills,volume_usd";
  const rows = answer.days.map((day) => [day.date, day.net_usd.toFixed(6), day.realized_usd.toFixed(6), day.fees_usd.toFixed(6), day.funding_usd.toFixed(6), day.fills, day.closing_fills, day.volume_usd.toFixed(2)].join(","));
  return `${[head, ...rows].join("\n")}\n`;
}
