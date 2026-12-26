// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Replay Paper: the account that trades the bars of a Bar Replay. It is not the journal, not the
// analytics and not the desk's paper mode: nothing here touches the core. The account is told the
// bars one at a time, in bar order, and fills its orders from them alone:
//
//   - a market order fills at the open of the next bar, with the market's taker fee;
//   - a limit order fills when a later bar trades through its price (low <= a buy limit, high >= a
//     sell limit) at the limit price with the maker fee; a bar that OPENS beyond the limit fills it
//     at the open;
//   - a stop and the rungs of a take-profit ladder trigger from each bar's high and low and fill at
//     their price with the taker fee; a bar that opens through one fills it at the open;
//   - a bar cannot show the order its prices came in, so the worse one is assumed: when one bar
//     reaches the stop and a take-profit, the stop comes first. A take-profit closes its share of the
//     position (the shares are cut to the lot as the desk's own ladder is, tpLadder.ts), the stop
//     closes what is left;
//   - an order fills on bars that open after it was placed, never on the bar it was placed on. The
//     exits that go with a limit entry take part from the bar the entry filled on, except that its
//     take-profits wait for the next bar: whether they came before or after the fill cannot be told.
//
// Fees are the market's `taker_bps` / `maker_bps`: the orders of a replay are manual, and a manual order pays no KERF fee
// (the builder rule, src/cost.ts). No DOM and no React in here,
// so it is tested on its own (tests/replay-paper.test.mjs).

import { snapPx } from "./chart.ts";
import type { ChartLevel } from "./chart.ts";
import { fmtFixed, rounded } from "./format.ts";
import { ownLabel } from "./shareMode.ts";
import { MIN_ORDER_USD } from "./order.ts";
import { ladderSizes, MAX_RUNGS } from "./tpLadder.ts";

export { MAX_RUNGS };

/** The balance a Replay Paper account starts with. */
export const PAPER_BALANCE = 10_000;

/** What the account may carry, as a multiple of its equity (Hyperliquid's markets go from 3x to 50x). */
export const PAPER_LEVERAGE = 20;

const EPS = 1e-9;

export type PaperSide = "buy" | "sell";

/** Fees as fractions of the notional (the exchange's alone: a manual order carries no builder code). */
export interface PaperFees {
  taker: number;
  maker: number;
}

/** What the page knows of a market's fees (`market` of `/api/script/bars`). */
export interface FeeRates {
  taker_bps: number;
  maker_bps?: number | null;
  builder_bps?: number | null;
}

const bps = (value: number | null | undefined) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** The fees of a market: taker and maker, without KERF's (`builder_bps` is not charged on a manual order). A maker rate the core did not give is the taker's. */
export function paperFees(rates: FeeRates): PaperFees {
  const taker = bps(rates.taker_bps);
  const maker = typeof rates.maker_bps === "number" && Number.isFinite(rates.maker_bps) && rates.maker_bps >= 0 ? rates.maker_bps : taker;
  return { taker: taker / 10_000, maker: maker / 10_000 };
}

/** The market the account trades, as the replay knows it. */
export interface PaperMarket {
  coin: string;
  szDecimals: number;
  pxMaxDecimals: number;
  fees: PaperFees;
  /** a spot pair: no leverage and no short, the account holds only what it paid for */
  spot?: boolean;
}

/** The part of a candle the account reads. */
export interface PaperBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** One rung of the take-profit ladder: a price and its share of the position, in percent. */
export interface PaperRung {
  px: number;
  share: number;
  done: boolean;
}

/** The exits of a position: its stop and its take-profit ladder. */
export interface PaperExits {
  stop: number | null;
  rungs: PaperRung[];
}

export const NO_EXITS: PaperExits = { stop: null, rungs: [] };

/** Exits as typed: prices and shares, nothing checked yet. */
export interface ExitsDraft {
  stop: number | null;
  rungs: { px: number; share: number }[];
}

export interface PaperOrder {
  id: number;
  kind: "market" | "limit";
  side: PaperSide;
  size: number;
  /** a limit order's price */
  px: number | null;
  /** only ever reduces the position: it is dropped once there is nothing on its side to reduce */
  reduceOnly: boolean;
  /** the exits that go on once this order has opened or added to a position */
  exits: PaperExits | null;
  /** the open time of the first bar it may fill on */
  from: number;
}

export interface PaperPosition {
  long: boolean;
  /** coins, always above zero */
  size: number;
  /** the average entry */
  entry: number;
  /** the open time of the bar it was opened on */
  since: number;
}

export type PaperFillKind = "market" | "limit" | "stop" | "tp" | "liquidation";

export interface PaperFill {
  id: number;
  /** the open time of the bar it filled on */
  t: number;
  kind: PaperFillKind;
  side: PaperSide;
  size: number;
  px: number;
  fee: number;
  /** the PnL of the part this fill closed, before fees; null when it only opened or added */
  pnl: number | null;
  /** the number of the take-profit rung (from 1) */
  rung: number | null;
}

export interface PaperAccount {
  /** the starting balance */
  start: number;
  /** the PnL of everything closed, before fees */
  realized: number;
  fees: number;
  position: PaperPosition | null;
  exits: PaperExits;
  orders: PaperOrder[];
  fills: PaperFill[];
  next: number;
}

export function newAccount(start: number = PAPER_BALANCE): PaperAccount {
  return { start, realized: 0, fees: 0, position: null, exits: NO_EXITS, orders: [], fills: [], next: 1 };
}

/** The balance with everything closed: the start, the realized PnL, less the fees paid. */
export function balanceOf(account: PaperAccount): number {
  return account.start + account.realized - account.fees;
}

/** The PnL of the open position at `price`, before fees. */
export function unrealizedOf(account: PaperAccount, price: number): number {
  const position = account.position;
  if (!position || !(price > 0)) return 0;
  return (price - position.entry) * position.size * (position.long ? 1 : -1);
}

export function equityOf(account: PaperAccount, price: number): number {
  return balanceOf(account) + unrealizedOf(account, price);
}

/** The most notional the account may carry now, at the leverage cap (a spot pair has none: what the equity buys). */
export function buyingPower(account: PaperAccount, price: number, spot = false): number {
  return Math.max(0, equityOf(account, price)) * (spot ? 1 : PAPER_LEVERAGE);
}

// ---------------------------------------------------------------------------------------------
// numbers

const clean = (value: number) => Math.round(value * 1e10) / 1e10;

/** `value` rounded down to the lot of the market. */
export function floorToLot(value: number, szDecimals: number): number {
  if (!(value > 0) || !Number.isFinite(value)) return 0;
  const scale = 10 ** szDecimals;
  return Math.floor(value * scale + 1e-6) / scale;
}

const lotOf = (szDecimals: number) => 10 ** -szDecimals;

/** A price on the market's tick grid; 0 for anything that is not a price. */
export function gridPx(market: PaperMarket, px: number): number {
  return snapPx(px, market.szDecimals, market.pxMaxDecimals);
}

// ---------------------------------------------------------------------------------------------
// what an order or a set of exits may be

export type Placed = { ok: true; account: PaperAccount; id: number } | { ok: false; error: string };
export type Changed = { ok: true; account: PaperAccount } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

export interface PlaceRequest {
  kind: "market" | "limit";
  side: PaperSide;
  /** coins */
  size: number;
  /** a limit order's price */
  px?: number;
  reduceOnly?: boolean;
  exits?: ExitsDraft | null;
}

/** The moment an order is placed at: the cursor of the replay. */
export interface PlaceContext {
  /** the open time of the next bar: the order may fill from it, never before */
  from: number;
  /** the price now: the close of the bar the cursor is on */
  last: number;
}

function copyExits(exits: PaperExits): PaperExits {
  return { stop: exits.stop, rungs: exits.rungs.map((rung) => ({ ...rung })) };
}

function copyAccount(account: PaperAccount): PaperAccount {
  return {
    ...account,
    position: account.position ? { ...account.position } : null,
    exits: copyExits(account.exits),
    orders: account.orders.map((order) => ({ ...order, exits: order.exits ? copyExits(order.exits) : null })),
    fills: account.fills.slice(),
  };
}

const sideWord = (buy: boolean) => (buy ? "long" : "short");

/**
 * Whether exits are right for a position of `size` that is entered at `ref` on the side `buy`: a
 * stop on the losing side, every rung on the winning side, at most four rungs whose shares add up to
 * at most 100%, each rung at least a lot and worth at least $10 (unless it closes the whole
 * position). Null when they are.
 */
export function exitsProblem(buy: boolean, ref: number, exits: ExitsDraft, size: number, market: PaperMarket): string | null {
  const word = sideWord(buy);
  if (exits.stop != null) {
    if (!(exits.stop > 0)) return "the stop price must be above zero";
    if (buy && !(exits.stop < ref)) return `a long's stop must stay below the price (${ref})`;
    if (!buy && !(exits.stop > ref)) return `a short's stop must stay above the price (${ref})`;
  }
  if (exits.rungs.length > MAX_RUNGS) return `a take-profit ladder has at most ${MAX_RUNGS} rungs (${exits.rungs.length} given)`;
  let total = 0;
  for (const [i, rung] of exits.rungs.entries()) {
    const n = i + 1;
    if (!(rung.px > 0)) return `rung ${n}: the price must be above zero`;
    if (buy && !(rung.px > ref)) return `rung ${n}: a ${word}'s take-profit must stay above the price (${ref})`;
    if (!buy && !(rung.px < ref)) return `rung ${n}: a ${word}'s take-profit must stay below the price (${ref})`;
    if (!(rung.share > 0 && rung.share <= 100)) return `rung ${n}: the share must be above 0 and at most 100% of the position`;
    total += rung.share;
  }
  if (total > 100 + 1e-6) return `the rungs' shares add up to ${rounded(total, 4)}%: at most 100% of the position can be closed`;
  if (exits.rungs.length > 0 && size > 0) {
    const sizes = ladderSizes(
      exits.rungs.map((rung) => ({ px: rung.px, share_pct: rung.share })),
      size,
      market.szDecimals,
    );
    for (const [i, rung] of exits.rungs.entries()) {
      const part = sizes[i];
      if (!(part > 0)) return `rung ${i + 1}: ${rung.share}% of ${size} is less than one lot (${lotOf(market.szDecimals)}): raise its share or drop the rung`;
      if (part < size - EPS && part * rung.px < MIN_ORDER_USD) return `rung ${i + 1}: ${rung.share}% is ${part}, worth $${rounded(part * rung.px, 2)}: Hyperliquid refuses orders under $${MIN_ORDER_USD}. Raise its share or use fewer rungs`;
    }
  }
  return null;
}

/** The exits on the market's tick grid, as the account keeps them. */
function gridExits(market: PaperMarket, exits: ExitsDraft): PaperExits {
  return {
    stop: exits.stop != null ? gridPx(market, exits.stop) : null,
    rungs: exits.rungs.map((rung) => ({ px: gridPx(market, rung.px), share: rung.share, done: false })),
  };
}

/**
 * Puts an order on the account. A market order fills at the open of the next bar, a limit order
 * when a bar from then on trades through it. Refused (with the reason) for a size under a lot or
 * under $10, a position beyond what the equity carries at the leverage cap, a reduce-only order with
 * nothing to reduce, and exits on the wrong side of the entry.
 */
export function placeOrder(account: PaperAccount, market: PaperMarket, request: PlaceRequest, ctx: PlaceContext): Placed {
  const buy = request.side === "buy";
  if (!(ctx.last > 0)) return fail("there is no price yet");
  if (!(request.size > 0) || !Number.isFinite(request.size)) return fail("enter a size");
  const size = floorToLot(request.size, market.szDecimals);
  if (!(size > 0)) return fail(`the size is under one lot (${lotOf(market.szDecimals)})`);
  let px: number | null = null;
  if (request.kind === "limit") {
    px = gridPx(market, request.px ?? Number.NaN);
    if (!(px > 0)) return fail("enter the price of the limit order");
  }
  const ref = px ?? ctx.last;
  const position = account.position;
  const opposes = position != null && position.long !== buy;
  const reduceOnly = request.reduceOnly === true;
  if (reduceOnly) {
    if (!position || !opposes) return fail(`reduce only: there is no ${buy ? "short" : "long"} position to reduce`);
    if (size > position.size + EPS) return fail(`reduce only: the position is ${position.size}, the order ${size}`);
  }
  const closesAll = opposes && size >= (position?.size ?? 0) - EPS;
  if (size * ref < MIN_ORDER_USD && !closesAll) return fail(`the order is worth $${rounded(size * ref, 2)}: Hyperliquid refuses orders under $${MIN_ORDER_USD}`);
  // what the position would be if the order filled: the cap is on that, not on the order
  if (!reduceOnly) {
    const net = (position ? (position.long ? position.size : -position.size) : 0) + (buy ? size : -size);
    if (market.spot && net < -EPS) return fail("a spot pair has no short: a sell only closes what the account holds");
    const power = buyingPower(account, ctx.last, market.spot);
    if (Math.abs(net) * ref > power + EPS && Math.abs(net) > (position?.size ?? 0)) {
      const rate = market.spot ? "with no leverage" : `at ${PAPER_LEVERAGE}x`;
      return fail(`a position of $${Math.round(Math.abs(net) * ref).toLocaleString("en-US")} is more than the account carries: its equity of $${Math.round(equityOf(account, ctx.last)).toLocaleString("en-US")} ${rate} allows $${Math.round(power).toLocaleString("en-US")}`);
    }
  }
  let exits: PaperExits | null = null;
  if (request.exits && (request.exits.stop != null || request.exits.rungs.length > 0)) {
    if (opposes && size <= (position?.size ?? 0) + EPS) return fail("exits go with an order that opens a position: set them on the position instead");
    const held = opposes ? Math.max(0, size - (position?.size ?? 0)) : size + (position?.size ?? 0);
    const grid = gridExits(market, request.exits);
    const problem = exitsProblem(buy, ref, { stop: grid.stop, rungs: grid.rungs.map((rung) => ({ px: rung.px, share: rung.share })) }, held, market);
    if (problem) return fail(problem);
    exits = grid;
  }
  const order: PaperOrder = { id: account.next, kind: request.kind, side: request.side, size, px, reduceOnly, exits, from: ctx.from };
  return { ok: true, account: { ...account, orders: [...account.orders, order], next: account.next + 1 }, id: order.id };
}

/** Takes an order off the book. */
export function cancelOrder(account: PaperAccount, id: number): PaperAccount {
  if (!account.orders.some((order) => order.id === id)) return account;
  return { ...account, orders: account.orders.filter((order) => order.id !== id) };
}

/** Every resting order off the book. */
export function cancelAll(account: PaperAccount): PaperAccount {
  return account.orders.length === 0 ? account : { ...account, orders: [] };
}

/** Moves a resting limit order to a new price; its exits must still be on the right side of it. */
export function moveOrder(account: PaperAccount, market: PaperMarket, id: number, px: number): Changed {
  const order = account.orders.find((o) => o.id === id);
  if (!order || order.kind !== "limit") return fail("the order is no longer there to move: it was filled or canceled");
  const to = gridPx(market, px);
  if (!(to > 0)) return fail("the price must be above zero");
  if (order.exits) {
    const buy = order.side === "buy";
    const held = order.size + (account.position && account.position.long === buy ? account.position.size : 0);
    const problem = exitsProblem(buy, to, { stop: order.exits.stop, rungs: order.exits.rungs.map((rung) => ({ px: rung.px, share: rung.share })) }, held, market);
    if (problem) return fail(problem);
  }
  return { ok: true, account: { ...account, orders: account.orders.map((o) => (o.id === id ? { ...o, px: to } : o)) } };
}

/**
 * Sets the stop and the take-profit ladder of the open position (a ladder given replaces the one
 * there; `null` leaves the stop or the ladder as it is). Checked against the price now.
 */
export function setExits(account: PaperAccount, market: PaperMarket, exits: ExitsDraft, ctx: PlaceContext): Changed {
  const position = account.position;
  if (!position) return fail("there is no position: exits go with the next order, or on the position once it is open");
  if (!(ctx.last > 0)) return fail("there is no price yet");
  const grid = gridExits(market, exits);
  const problem = exitsProblem(position.long, ctx.last, { stop: grid.stop, rungs: grid.rungs.map((rung) => ({ px: rung.px, share: rung.share })) }, position.size, market);
  if (problem) return fail(problem);
  return { ok: true, account: { ...account, exits: grid } };
}

/** Takes the stop and the ladder off the position. */
export function clearExits(account: PaperAccount): PaperAccount {
  return account.exits.stop == null && account.exits.rungs.length === 0 ? account : { ...account, exits: NO_EXITS };
}

/** Sets or moves the position's stop; the ladder stays as it is. */
export function setStop(account: PaperAccount, market: PaperMarket, px: number, ctx: PlaceContext): Changed {
  const position = account.position;
  if (!position) return fail("there is no position to put a stop on: the position was closed a moment ago");
  const to = gridPx(market, px);
  if (!(to > 0)) return fail("the price must be above zero");
  const problem = exitsProblem(position.long, ctx.last, { stop: to, rungs: [] }, position.size, market);
  if (problem) return fail(problem);
  return { ok: true, account: { ...account, exits: { ...account.exits, stop: to } } };
}

/** Adds a rung to the ladder of the position, with the share of the position the other rungs leave (at most four rungs). */
export function addRung(account: PaperAccount, market: PaperMarket, px: number, ctx: PlaceContext): Changed {
  const position = account.position;
  if (!position) return fail("there is no position to take profit on");
  if (account.exits.rungs.length >= MAX_RUNGS) return fail(`a take-profit ladder has at most ${MAX_RUNGS} rungs: move one instead`);
  const left = rounded(100 - account.exits.rungs.reduce((sum, rung) => sum + rung.share, 0), 4);
  if (!(left > 0)) return fail("the rungs' shares already add up to 100%: lower a rung's share to make room");
  const to = gridPx(market, px);
  if (!(to > 0)) return fail("the price must be above zero");
  const rungs = [...account.exits.rungs, { px: to, share: left, done: false }];
  const problem = exitsProblem(position.long, ctx.last, { stop: null, rungs: rungs.filter((rung) => !rung.done).map((rung) => ({ px: rung.px, share: rung.share })) }, position.size, market);
  if (problem) return fail(problem);
  return { ok: true, account: { ...account, exits: { ...account.exits, rungs } } };
}

/** Moves a rung (counted from 0) of the position's ladder. */
export function moveRung(account: PaperAccount, market: PaperMarket, index: number, px: number, ctx: PlaceContext): Changed {
  const position = account.position;
  const rung = account.exits.rungs[index];
  if (!position || !rung || rung.done) return fail("the take-profit is no longer there to move: it was filled a moment ago");
  const to = gridPx(market, px);
  if (!(to > 0)) return fail("the price must be above zero");
  const problem = exitsProblem(position.long, ctx.last, { stop: null, rungs: [{ px: to, share: rung.share }] }, 0, market);
  if (problem) return fail(problem);
  return { ok: true, account: { ...account, exits: { ...account.exits, rungs: account.exits.rungs.map((r, i) => (i === index ? { ...r, px: to } : r)) } } };
}

// ---------------------------------------------------------------------------------------------
// the bars

interface Run {
  acc: PaperAccount;
  market: PaperMarket;
  bar: PaperBar;
  /** a limit entry filled inside this bar: its take-profits wait for the next bar */
  hold: boolean;
}

/** The price at which the account is wiped out, with the position as it is. */
function liquidationPx(acc: PaperAccount): number | null {
  const position = acc.position;
  if (!position) return null;
  const balance = balanceOf(acc);
  return position.long ? position.entry - balance / position.size : position.entry + balance / position.size;
}

/** One fill: the book-keeping of the position, the realized PnL and the fee. */
function fillAt(run: Run, fill: { kind: PaperFillKind; side: PaperSide; size: number; px: number; rate: number; rung?: number }): PaperFill {
  const { acc, bar } = run;
  const buy = fill.side === "buy";
  const position = acc.position;
  let closed = 0;
  let pnl: number | null = null;
  if (position && position.long !== buy) {
    closed = Math.min(position.size, fill.size);
    pnl = (fill.px - position.entry) * closed * (position.long ? 1 : -1);
    acc.realized += pnl;
    position.size = clean(position.size - closed);
    if (position.size <= EPS) {
      acc.position = null;
      acc.exits = NO_EXITS;
    }
  }
  const opened = clean(fill.size - closed);
  if (opened > EPS) {
    const held = acc.position;
    if (held) {
      held.entry = (held.entry * held.size + fill.px * opened) / (held.size + opened);
      held.size = clean(held.size + opened);
    } else {
      acc.position = { long: buy, size: opened, entry: fill.px, since: bar.t };
    }
  }
  const fee = fill.size * fill.px * fill.rate;
  acc.fees += fee;
  const record: PaperFill = { id: acc.next, t: bar.t, kind: fill.kind, side: fill.side, size: fill.size, px: fill.px, fee, pnl, rung: fill.rung ?? null };
  acc.next += 1;
  acc.fills.push(record);
  return record;
}

/** Fills a resting order at `px`; the exits it carries go on when it leaves the position on its own side. */
function fillOrder(run: Run, order: PaperOrder, px: number, inside: boolean) {
  const { acc, market } = run;
  acc.orders = acc.orders.filter((o) => o.id !== order.id);
  let size = order.size;
  if (order.reduceOnly) {
    const position = acc.position;
    if (!position || position.long === (order.side === "buy")) return;
    size = Math.min(size, position.size);
  }
  const maker = order.kind === "limit";
  fillAt(run, { kind: order.kind, side: order.side, size, px, rate: maker ? market.fees.maker : market.fees.taker });
  const position = acc.position;
  if (order.exits && position && position.long === (order.side === "buy")) {
    acc.exits = copyExits(order.exits);
    if (inside) run.hold = true;
  } else if (inside && position && position.long === (order.side === "buy")) {
    run.hold = true;
  }
}

/** Closes the whole position at `px`. */
function closeAll(run: Run, kind: PaperFillKind, px: number, rate: number) {
  const position = run.acc.position;
  if (!position) return;
  fillAt(run, { kind, side: position.long ? "sell" : "buy", size: position.size, px, rate });
}

function liquidate(run: Run) {
  const px = liquidationPx(run.acc);
  if (px == null) return;
  closeAll(run, "liquidation", px, 0);
}

/** Fires the take-profit rungs `reached` says were touched, nearest to the open first. */
function fireRungs(run: Run, reached: (rung: PaperRung) => boolean, priceOf: (rung: PaperRung) => number) {
  const { acc, market, bar } = run;
  const position = acc.position;
  if (!position) return;
  const sizes = ladderSizes(
    acc.exits.rungs.map((rung) => ({ px: rung.px, share_pct: rung.share, done: rung.done })),
    position.size,
    market.szDecimals,
  );
  const order = acc.exits.rungs.map((_, i) => i).sort((a, b) => Math.abs(acc.exits.rungs[a].px - bar.o) - Math.abs(acc.exits.rungs[b].px - bar.o));
  for (const i of order) {
    const rung = acc.exits.rungs[i];
    const held = acc.position;
    if (!held) return;
    if (rung.done || !reached(rung)) continue;
    let size = Math.min(sizes[i], held.size);
    // less than a lot would be left: the rung takes it
    if (held.size - size < lotOf(market.szDecimals) / 2) size = held.size;
    rung.done = true;
    if (!(size > 0)) continue;
    fillAt(run, { kind: "tp", side: held.long ? "sell" : "buy", size, px: priceOf(rung), rate: market.fees.taker, rung: i + 1 });
  }
}

/**
 * The account after `bar`: the bar is the next one in time, after every bar the account has seen.
 * The same account comes back when nothing was filled.
 */
export function advance(account: PaperAccount, market: PaperMarket, bar: PaperBar): PaperAccount {
  if (!account.position && account.orders.length === 0) return account;
  const acc = copyAccount(account);
  const run: Run = { acc, market, bar, hold: false };
  const before = acc.fills.length;

  // the open: market orders, limit orders the bar opens through, and the exits it gaps through
  for (const order of [...acc.orders]) {
    if (order.from > bar.t) continue;
    if (order.kind === "market") fillOrder(run, order, bar.o, false);
    else if (order.px != null && (order.side === "buy" ? bar.o <= order.px : bar.o >= order.px)) fillOrder(run, order, bar.o, false);
  }
  const atOpen = acc.position;
  if (atOpen) {
    fireRungs(run, (rung) => (atOpen.long ? bar.o >= rung.px : bar.o <= rung.px), () => bar.o);
    const held = acc.position;
    const stop = acc.exits.stop;
    if (held && stop != null && (held.long ? bar.o <= stop : bar.o >= stop)) closeAll(run, "stop", bar.o, market.fees.taker);
    const alive = acc.position;
    const liq = liquidationPx(acc);
    if (alive && liq != null && (alive.long ? bar.o <= liq : bar.o >= liq)) liquidate(run);
  }

  // inside the bar: the entries it trades through, then the stop (or the end of the account), then
  // the take-profits and the orders that reduce the position
  const reduces = (order: PaperOrder) => acc.position != null && acc.position.long !== (order.side === "buy");
  const touched = (order: PaperOrder) => order.kind === "limit" && order.px != null && order.from <= bar.t && (order.side === "buy" ? bar.l <= order.px : bar.h >= order.px);
  for (const order of [...acc.orders]) {
    if (touched(order) && !reduces(order)) fillOrder(run, order, order.px as number, true);
  }
  const position = acc.position;
  if (position) {
    const stop = acc.exits.stop;
    const liq = liquidationPx(acc);
    const reach = (px: number) => (position.long ? bar.l <= px : bar.h >= px);
    const stopFirst = stop != null && liq != null && (position.long ? stop >= liq : stop <= liq);
    if (stop != null && reach(stop) && stopFirst) closeAll(run, "stop", stop, market.fees.taker);
    else if (liq != null && reach(liq)) liquidate(run);
  }
  if (acc.position && !run.hold) {
    const long = acc.position.long;
    fireRungs(run, (rung) => (long ? bar.h >= rung.px : bar.l <= rung.px), (rung) => rung.px);
  }
  for (const order of [...acc.orders]) {
    if (touched(order) && reduces(order)) fillOrder(run, order, order.px as number, true);
  }
  // an order that only reduces has nothing to reduce once the position is gone or has turned
  acc.orders = acc.orders.filter((order) => !order.reduceOnly || reduces(order));
  return acc.fills.length === before && acc.orders.length === account.orders.length ? account : acc;
}

// ---------------------------------------------------------------------------------------------
// what the page shows of the account

export interface PaperSummary {
  /** the price the position is marked at */
  price: number;
  balance: number;
  equity: number;
  unrealized: number;
  realized: number;
  fees: number;
  /** equity over the starting balance, in percent */
  returnPct: number;
  position: PaperPosition | null;
  /** the position's notional at the price */
  notional: number;
}

export function summarize(account: PaperAccount, price: number): PaperSummary {
  const unrealized = unrealizedOf(account, price);
  const balance = balanceOf(account);
  const equity = balance + unrealized;
  return {
    price,
    balance,
    equity,
    unrealized,
    realized: account.realized,
    fees: account.fees,
    returnPct: account.start > 0 ? (equity / account.start - 1) * 100 : 0,
    position: account.position,
    notional: account.position && price > 0 ? account.position.size * price : 0,
  };
}

/** The name of a fill on the trades list. */
export function fillName(fill: PaperFill): string {
  if (fill.kind === "tp") return `TP${fill.rung ?? ""}`;
  if (fill.kind === "stop") return "STOP";
  if (fill.kind === "liquidation") return "LIQUIDATED";
  return fill.kind === "market" ? "MARKET" : "LIMIT";
}

// ---------------------------------------------------------------------------------------------
// the lines the chart draws

/** The paper account's lines on the chart: the position, the resting orders, the exits. */
export function paperLevels(account: PaperAccount, szDecimals: number): ChartLevel[] {
  const levels: ChartLevel[] = [];
  const position = account.position;
  if (position) {
    levels.push({ px: position.entry, label: `ENTRY ${position.long ? "LONG" : "SHORT"}`, tone: "entry" });
    const signed = position.long ? 1 : -1;
    if (account.exits.stop != null) {
      levels.push({ px: account.exits.stop, label: "SL", tone: "sl", move: { kind: "paper_stop", oid: 0, long: position.long, entry: position.entry, szi: signed * position.size } });
    }
    const sizes = ladderSizes(
      account.exits.rungs.map((rung) => ({ px: rung.px, share_pct: rung.share, done: rung.done })),
      position.size,
      szDecimals,
    );
    account.exits.rungs.forEach((rung, i) => {
      if (rung.done) return;
      levels.push({ px: rung.px, label: `TP${i + 1} ${rounded(rung.share, 2)}%`, tone: "tp", move: { kind: "paper_tp", oid: i, long: position.long, entry: position.entry, szi: signed * Math.min(position.size, sizes[i] || position.size) } });
    });
  }
  for (const order of account.orders) {
    const buy = order.side === "buy";
    if (order.kind === "limit" && order.px != null) {
      levels.push({ px: order.px, label: ownLabel(buy ? "BUY" : "SELL", String(order.size)), tone: buy ? "buy" : "sell", move: { kind: "paper_limit", oid: order.id, long: buy } });
    }
    if (order.exits) {
      if (order.exits.stop != null) levels.push({ px: order.exits.stop, label: "SL on order", tone: "sl" });
      order.exits.rungs.forEach((rung, i) => levels.push({ px: rung.px, label: `TP${i + 1} on order`, tone: "tp" }));
    }
  }
  return levels;
}

// ---------------------------------------------------------------------------------------------
// risk and reward

/** What the R:R tool is asked: three prices and how much to risk. */
export interface RiskInput {
  entry: number;
  stop: number;
  target: number;
  /** the risk is dollars, or a percent of the balance */
  mode: "usd" | "pct";
  amount: number;
  balance: number;
  /** the entry is a limit order (maker fee) or a market order (taker fee) */
  entryKind: "limit" | "market";
}

export interface RiskPlan {
  buy: boolean;
  /** coins, on the lot */
  size: number;
  notional: number;
  /** what the stop loses and what the target wins, before fees */
  riskUsd: number;
  rewardUsd: number;
  /** the reward over the risk */
  r: number;
  /** entry and exit fees of a round trip that is stopped out */
  feesUsd: number;
}

/**
 * The position the R:R tool describes. The side is read from the lines (a target above the entry
 * and a stop below it is a long). The size is the risk asked for over the distance from the entry to
 * the stop, rounded down to the lot, so the risk never exceeds it.
 */
export function riskPlan(input: RiskInput, market: PaperMarket): RiskPlan | string {
  const { entry, stop, target } = input;
  if (!(entry > 0 && stop > 0 && target > 0)) return "enter the entry, the stop and the target";
  const buy = target > entry && stop < entry;
  const sell = target < entry && stop > entry;
  if (!buy && !sell) return "the stop and the target must be on opposite sides of the entry";
  const want = input.mode === "pct" ? (input.balance * input.amount) / 100 : input.amount;
  if (!(want > 0) || !Number.isFinite(want)) return input.mode === "pct" ? "enter the risk as a percent of the balance" : "enter the risk in dollars";
  const distance = Math.abs(entry - stop);
  const size = floorToLot(want / distance, market.szDecimals);
  if (!(size > 0)) return `a risk of $${rounded(want, 2)} is less than one lot (${lotOf(market.szDecimals)}) at this distance to the stop`;
  const riskUsd = size * distance;
  const rewardUsd = size * Math.abs(target - entry);
  const entryRate = input.entryKind === "limit" ? market.fees.maker : market.fees.taker;
  return { buy, size, notional: size * entry, riskUsd, rewardUsd, r: rewardUsd / riskUsd, feesUsd: size * entry * entryRate + size * stop * market.fees.taker };
}

/** The three lines of the R:R tool as they start: a stop 1% and a target 2% away from the price. */
export function riskLines(px: number, buy: boolean, market: PaperMarket): { entry: number; stop: number; target: number } {
  const at = (factor: number) => gridPx(market, px * factor);
  return buy ? { entry: at(1), stop: at(0.99), target: at(1.02) } : { entry: at(1), stop: at(1.01), target: at(0.98) };
}

/**
 * Turns the plan into an order: a limit at the entry line or a market order, with the stop line as
 * its stop and the target line as its only take-profit (the whole position).
 */
export function placeRisk(account: PaperAccount, market: PaperMarket, input: RiskInput, ctx: PlaceContext): Placed {
  const plan = riskPlan(input, market);
  if (typeof plan === "string") return fail(plan);
  return placeOrder(
    account,
    market,
    {
      kind: input.entryKind,
      side: plan.buy ? "buy" : "sell",
      size: plan.size,
      px: input.entryKind === "limit" ? input.entry : undefined,
      exits: { stop: input.stop, rungs: [{ px: input.target, share: 100 }] },
    },
    ctx,
  );
}

/** The R:R lines as chart levels, each with what it risks or wins on its label, each draggable. */
export function riskLevels(input: RiskInput, plan: RiskPlan | string): ChartLevel[] {
  const long = input.target > input.entry;
  const ready = typeof plan === "string" ? null : plan;
  const entry = ready ? `R:R ENTRY ${ready.size}` : "R:R ENTRY";
  const stop = ready ? `R:R STOP -$${fmtFixed(ready.riskUsd, 2)}` : "R:R STOP";
  const target = ready ? `R:R TARGET +$${fmtFixed(ready.rewardUsd, 2)} ${fmtFixed(ready.r, 2)}R` : "R:R TARGET";
  return [
    { px: input.entry, label: entry, tone: "entry", move: { kind: "rr_entry", oid: 0, long } },
    { px: input.stop, label: stop, tone: "sl", move: { kind: "rr_stop", oid: 0, long } },
    { px: input.target, label: target, tone: "tp", move: { kind: "rr_target", oid: 0, long } },
  ];
}

// ---------------------------------------------------------------------------------------------
// the chart's menu

export type PaperMenuAction = "paper-buy-limit" | "paper-sell-limit" | "paper-stop" | "paper-tp" | "paper-rr-long" | "paper-rr-short";

export interface PaperMenuItem {
  action: PaperMenuAction;
  label: string;
  detail: string | null;
  enabled: boolean;
  why: string | null;
}

/** What a right-click at `px` on a replaying chart offers: every choice goes to the Replay Paper. */
export function paperMenu(account: PaperAccount, px: number, pxText: string, last: number): PaperMenuItem[] {
  const position = account.position;
  const need = position ? null : "there is no position";
  const side = (buy: boolean): PaperMenuItem => ({ action: buy ? "paper-buy-limit" : "paper-sell-limit", label: `${buy ? "Buy" : "Sell"} limit at ${pxText}`, detail: "Replay Paper, fills from the replayed bars", enabled: px > 0, why: px > 0 ? null : "the price must be above zero" });
  const stopWhy = !position ? need : position.long ? (px < last ? null : "a long's stop goes below the price") : px > last ? null : "a short's stop goes above the price";
  const tpWhy = !position ? need : position.long ? (px > last ? null : "a long's take-profit goes above the price") : px < last ? null : "a short's take-profit goes below the price";
  return [
    side(true),
    side(false),
    { action: "paper-stop", label: `Stop at ${pxText}`, detail: "the position's stop", enabled: stopWhy === null, why: stopWhy },
    { action: "paper-tp", label: `Take-profit at ${pxText}`, detail: "adds a rung to the ladder", enabled: tpWhy === null, why: tpWhy },
    { action: "paper-rr-long", label: `Risk:reward long from ${pxText}`, detail: "three lines to drag, sized for the risk you choose", enabled: px > 0, why: px > 0 ? null : "the price must be above zero" },
    { action: "paper-rr-short", label: `Risk:reward short from ${pxText}`, detail: "three lines to drag, sized for the risk you choose", enabled: px > 0, why: px > 0 ? null : "the price must be above zero" },
  ];
}
