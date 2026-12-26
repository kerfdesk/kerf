// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The DOM ladder of the order book card: the rows of the market's tick grid around a centre
// price, each with the book's bid and ask size, what is yours resting at that price and the volume
// traded there. No DOM and no React in here, so it is tested on its own (tests/dom.test.mjs).

// with its extension, so node --test loads these modules as they are
import { pxDecimals } from "./format.ts";
import { volumeAt } from "./volume.ts";
import type { VolumeProfile } from "./volume.ts";
import type { BookLevel, Order } from "./types";

/** Height of one row of the ladder, CSS px, in the Comfortable density (`--row-ladder` of index.css; Compact is src/density.ts). */
export const LADDER_ROW_PX = 19;
/** The ladder never shows fewer rows than this. */
export const LADDER_MIN_ROWS = 5;

/** Yours at one price: the resting orders that are not exchange stops. */
export interface OwnAtPrice {
  isBuy: boolean;
  /** coins resting at this price */
  sz: number;
  usd: number;
  count: number;
  /** the order a drag moves: the first one the core can move, if any */
  moveOid: number | null;
}

export type OwnOrder = Pick<Order, "oid" | "is_buy" | "px" | "sz" | "trigger_px" | "movable">;

/** The resting limit orders of one market by price; trigger orders (stops, take-profits) are not in it. */
export function ownByPrice(orders: readonly OwnOrder[] | undefined): Map<number, OwnAtPrice> {
  const own = new Map<number, OwnAtPrice>();
  for (const order of orders ?? []) {
    if (order.trigger_px) continue;
    const px = Number(order.px);
    const sz = Number(order.sz);
    if (!(px > 0) || !(sz > 0)) continue;
    const at = own.get(px) ?? { isBuy: order.is_buy, sz: 0, usd: 0, count: 0, moveOid: null };
    at.sz += sz;
    at.usd += px * sz;
    at.count += 1;
    if (at.moveOid === null && order.movable) at.moveOid = order.oid;
    own.set(px, at);
  }
  return own;
}

export interface LadderRow {
  px: number;
  /** size of the book's bid and ask at this price, coins (0: none) */
  bid: number;
  ask: number;
  /** traded here since the recording began: aggressive buys and sells, coins */
  buy: number;
  sell: number;
  own: OwnAtPrice | null;
  /** the best bid or the best ask is on this row */
  best: "bid" | "ask" | null;
  /** strictly between the best bid and the best ask */
  inSpread: boolean;
}

export interface Ladder {
  /** highest price first */
  rows: LadderRow[];
  bestBid: number | null;
  bestAsk: number | null;
  mid: number | null;
  /** the largest bid or ask size on the rows, and the largest traded volume (buy + sell) */
  maxSize: number;
  maxVolume: number;
  decimals: number;
  tick: number;
}

/** The tick grid at a price: Hyperliquid's rule of 5 significant figures and the market's size decimals. */
export function ladderGrid(refPx: number, szDecimals: number, pxMax?: number): { decimals: number; tick: number } {
  const decimals = pxDecimals(refPx, szDecimals, pxMax);
  return { decimals, tick: 10 ** -decimals };
}

/**
 * The price a click on the row at `px` sends. A ladder has one tick, the one at its centre, so past a change of the number of digits it has rows
 * that are not prices of the exchange (100.003 on a ladder of 0.001 around 99.99: five significant figures is 100.00). The order goes to the
 * nearest price that is one, never toward the other side: down for a buy, up for a sell, which is how the core rounds a 1-click price. A row that is a
 * price is sent as it is.
 */
export function rowOrderPx(px: number, isBuy: boolean, szDecimals: number, pxMax?: number): number {
  const decimals = pxDecimals(px, szDecimals, pxMax);
  const scale = 10 ** decimals;
  const scaled = px * scale;
  const near = Math.round(scaled);
  const steps = Math.abs(scaled - near) < 1e-6 ? near : isBuy ? Math.floor(scaled) : Math.ceil(scaled);
  return Number((steps / scale).toFixed(decimals));
}

/** The middle of the spread of a book, without the floating-point tail (100 and 100.02 give 100.01); null without both sides. */
export function bookMid(book: { bids: BookLevel[]; asks: BookLevel[] } | null | undefined): number | null {
  if (!book || book.bids.length === 0 || book.asks.length === 0) return null;
  const mid = (Number(book.bids[0][0]) + Number(book.asks[0][0])) / 2;
  return Number.isFinite(mid) ? Number(mid.toPrecision(12)) : null;
}

/** The price nearest to `px` on the grid, written with the grid's decimals so it compares equal to a price from the wire. */
export function snapToGrid(px: number, grid: { decimals: number; tick: number }): number {
  return Number((Math.round(px / grid.tick) * grid.tick).toFixed(grid.decimals));
}

/**
 * The ladder of `count` rows (an odd number: one row is the centre) around `centerPx`. The book's
 * levels, the volume and your orders are put on the rows by price; a price with none of them is an
 * empty row, so the grid never has gaps.
 */
export function buildLadder(input: {
  book: { bids: BookLevel[]; asks: BookLevel[] } | null;
  centerPx: number;
  count: number;
  szDecimals: number;
  pxMax?: number;
  volume?: VolumeProfile | null;
  own?: ReadonlyMap<number, OwnAtPrice>;
}): Ladder {
  const grid = ladderGrid(input.centerPx, input.szDecimals, input.pxMax);
  const bids = new Map<number, number>();
  const asks = new Map<number, number>();
  for (const [px, sz] of input.book?.bids ?? []) bids.set(Number(px), Number(sz));
  for (const [px, sz] of input.book?.asks ?? []) asks.set(Number(px), Number(sz));
  const bestBid = input.book && input.book.bids.length > 0 ? Number(input.book.bids[0][0]) : null;
  const bestAsk = input.book && input.book.asks.length > 0 ? Number(input.book.asks[0][0]) : null;
  const mid = bookMid(input.book);
  const half = Math.max(0, Math.floor((input.count - 1) / 2));
  const centerKey = Math.round(input.centerPx / grid.tick);
  const rows: LadderRow[] = [];
  let maxSize = 0;
  let maxVolume = 0;
  for (let at = centerKey + half; at >= centerKey - half; at -= 1) {
    const px = Number((at * grid.tick).toFixed(grid.decimals));
    const bid = bids.get(px) ?? 0;
    const ask = asks.get(px) ?? 0;
    const traded = volumeAt(input.volume, px);
    maxSize = Math.max(maxSize, bid, ask);
    maxVolume = Math.max(maxVolume, traded.buy + traded.sell);
    rows.push({
      px,
      bid,
      ask,
      buy: traded.buy,
      sell: traded.sell,
      own: input.own?.get(px) ?? null,
      best: px === bestBid ? "bid" : px === bestAsk ? "ask" : null,
      inSpread: bestBid !== null && bestAsk !== null && px > bestBid && px < bestAsk,
    });
  }
  return { rows, bestBid, bestAsk, mid, maxSize, maxVolume, decimals: grid.decimals, tick: grid.tick };
}

/**
 * Where the ladder is centred. `auto` follows the mid once it has left the middle third of the
 * rows (a book that flickers a tick does not move the rows); otherwise the centre stays where it
 * was put. With no centre yet the ladder starts on the mid.
 */
export function nextCenter(current: number | null, mid: number | null, grid: { decimals: number; tick: number }, halfRows: number, auto: boolean): number | null {
  if (mid === null || !(mid > 0)) return current;
  if (current === null) return snapToGrid(mid, grid);
  if (!auto) return current;
  const limit = Math.max(1, Math.floor(halfRows / 3));
  // in whole ticks, so a mid exactly `limit` ticks away is not moved by a rounding tail
  return Math.abs(Math.round(mid / grid.tick) - Math.round(current / grid.tick)) > limit ? snapToGrid(mid, grid) : current;
}

/** The centre moved by `ticks` (negative: down), for the wheel. */
export function shiftCenter(center: number, ticks: number, grid: { decimals: number; tick: number }): number {
  return snapToGrid(center + ticks * grid.tick, grid);
}

/**
 * Which side a click on a price takes: a bid or lower is a buy, an ask or higher a sell, and a
 * price inside the spread goes by the mid. The exact mid of the spread is neither: `null`.
 */
export function clickSide(px: number, bestBid: number | null, bestAsk: number | null): "buy" | "sell" | null {
  if (bestBid === null || bestAsk === null) return null;
  if (px <= bestBid) return "buy";
  if (px >= bestAsk) return "sell";
  const below = px - bestBid;
  const above = bestAsk - px;
  // the exact middle, to a part in a billion of the price
  if (Math.abs(below - above) <= bestAsk * 1e-9) return null;
  return below < above ? "buy" : "sell";
}

/** Rows that fit a list of this height: odd, so the centre has a row of its own. */
export function ladderRowCount(heightPx: number, rowPx: number = LADDER_ROW_PX): number {
  const fit = heightPx > 0 ? Math.floor(heightPx / rowPx) : 0;
  return Math.max(LADDER_MIN_ROWS, fit % 2 === 0 ? fit - 1 : fit);
}

/** The row under a pointer at `clientY` in a list whose top edge is `top`; null above or below the rows. */
export function rowAt(clientY: number, top: number, rows: number, rowPx: number = LADDER_ROW_PX): number | null {
  const at = Math.floor((clientY - top) / rowPx);
  return at >= 0 && at < rows ? at : null;
}

const usdWords = (usd: number): string => `$${usd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** The words on the 1-click switch of the book: locked, or armed with the size every click sends. */
export function oneClickChip(armed: boolean, usd: number): string {
  if (!armed) return "1-CLICK OFF";
  return `1-CLICK ARMED · ${usd > 0 && Number.isFinite(usd) ? usdWords(usd) : "no size"}`;
}

/** The same switch at the foot of the new desk's book: "1-click is off", "1-click is on" (its size has a field of its own beside it). */
export const oneClickWords = (armed: boolean): string => (armed ? "1-click is on" : "1-click is off");

/** What a click on a row would send while 1-click is armed: "BUY $100", "SELL $100"; null in the exact middle of the spread or without a size. */
export function clickAffordance(side: "buy" | "sell" | null, usd: number): string | null {
  if (side === null || !(usd > 0) || !Number.isFinite(usd)) return null;
  return `${side === "buy" ? "BUY" : "SELL"} ${usdWords(usd)}`;
}

/** The book from the touch to one price: what an order would have to trade through to reach it. */
export interface DepthTo {
  side: "bid" | "ask";
  /** coins and dollars resting from the touch to the price, the price's own level included */
  sz: number;
  usd: number;
  levels: number;
  /** false when the price is beyond the last level the desk holds: the real figure is larger */
  complete: boolean;
}

/**
 * The cumulative size and notional from the best bid down to `px`, or from the best ask up to it.
 * Null for a price inside the spread or a book without that side.
 */
export function depthTo(book: { bids: BookLevel[]; asks: BookLevel[] } | null | undefined, px: number): DepthTo | null {
  if (!book || !(px > 0)) return null;
  const bestBid = book.bids.length > 0 ? Number(book.bids[0][0]) : null;
  const bestAsk = book.asks.length > 0 ? Number(book.asks[0][0]) : null;
  const side = bestBid !== null && px <= bestBid ? "bid" : bestAsk !== null && px >= bestAsk ? "ask" : null;
  if (side === null) return null;
  const levels = side === "bid" ? book.bids : book.asks;
  let sz = 0;
  let usd = 0;
  let count = 0;
  for (const [levelPx, levelSz] of levels) {
    const at = Number(levelPx);
    if (side === "bid" ? at < px : at > px) break;
    sz += Number(levelSz);
    usd += at * Number(levelSz);
    count += 1;
  }
  const last = Number(levels[levels.length - 1][0]);
  return { side, sz, usd, levels: count, complete: side === "bid" ? px >= last : px <= last };
}
