// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's account book: what an address that the simulated tape shows holds and did, when there is no
// simulated account behind it (a maker the scanner never read) or when the account holds more than the scanner
// reads of it (positions on the other dexs, trades of the last day). Everything here is made up from the address
// alone: the same address is always the same account, at any time, and nothing in it was ever on an exchange.
// The dossier says "simulated account" over it. No DOM, erasable TypeScript only.

import { mulberry32 } from "./rng.ts";

/** A perp market as the book sees it. */
export interface BookQuote {
  coin: string;
  name: string;
  /** "" is the main dex */
  dex: string;
  mid: number;
  szDecimals: number;
  maxLeverage: number;
}

export interface BookPosition {
  coin: string;
  /** signed: positive long */
  szi: number;
  entry: number;
  lev: number;
  cross: boolean;
  /** the price it is liquidated at; none for an account the exchange gives no price for */
  liq: number | null;
}

export interface BookFill {
  t_ms: number;
  coin: string;
  side: "buy" | "sell";
  dir: string;
  px: number;
  sz: number;
  closed_pnl: number | null;
  fee: number;
  taker: boolean;
}

/** A 32-bit number of a text (FNV-1a): the seed of an address. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const LEVERAGES = [2, 3, 5, 5, 10, 10, 20];
const SIZE_CLASSES = [
  { min: 15_000, max: 250_000 },
  { min: 200_000, max: 2_500_000 },
  { min: 2_000_000, max: 18_000_000 },
];

const decimals = (value: number, szDecimals: number) => Number(value.toFixed(Math.max(0, szDecimals)));

/**
 * The positions of an address: `count` of them, on distinct markets of `quotes`, a third of them with a
 * liquidation price within a few percent of the mark when the book was made, the rest further away, now and then
 * one the exchange gives no liquidation price for.
 */
export function syntheticPositions(address: string, quotes: readonly BookQuote[], count: number, salt = 0): BookPosition[] {
  if (quotes.length === 0 || count <= 0) return [];
  const rnd = mulberry32(hash32(address.toLowerCase()) ^ (0x9e3779b9 + salt));
  const size = SIZE_CLASSES[Math.floor(rnd() * SIZE_CLASSES.length)];
  const pool = [...quotes];
  const out: BookPosition[] = [];
  for (let i = 0; i < count && pool.length > 0; i += 1) {
    const quote = pool.splice(Math.floor(rnd() * pool.length), 1)[0];
    const long = rnd() < 0.55;
    const usd = Math.exp(Math.log(size.min) + rnd() * (Math.log(size.max) - Math.log(size.min)));
    const lev = Math.min(quote.maxLeverage, LEVERAGES[Math.floor(rnd() * LEVERAGES.length)]);
    const entry = quote.mid * (1 + (rnd() - 0.5) * 0.12);
    const near = rnd() < 0.34;
    // how far from the mark the liquidation was made to be, percent
    const away = near ? 1.5 + rnd() * 7.5 : 11 + rnd() * 34;
    const none = rnd() < 0.1;
    out.push({
      coin: quote.coin,
      szi: (long ? 1 : -1) * decimals(usd / quote.mid, quote.szDecimals),
      entry,
      lev,
      cross: rnd() < 0.6,
      liq: none ? null : quote.mid * (1 + (long ? -1 : 1) * (away / 100)),
    });
  }
  return out.filter((p) => p.szi !== 0);
}

const DIR = {
  openLong: "Open Long",
  openShort: "Open Short",
  closeLong: "Close Long",
  closeShort: "Close Short",
};

/**
 * The trades of the last day before `anchorMs`, newest first: a few dozen to a hundred and some, openings and closings on
 * the markets of the account, a closing with what it realized. About a fifth of them as a maker.
 */
export function syntheticFills(address: string, quotes: readonly BookQuote[], anchorMs: number, coins: readonly string[]): BookFill[] {
  const rnd = mulberry32(hash32(address.toLowerCase()) ^ 0x51ed270b);
  const byCoin = new Map(quotes.map((q) => [q.coin, q]));
  const pool = coins.filter((coin) => byCoin.has(coin));
  const markets = pool.length > 0 ? pool : quotes.slice(0, 4).map((q) => q.coin);
  const count = 40 + Math.floor(rnd() * 110);
  const out: BookFill[] = [];
  let t = anchorMs;
  for (let i = 0; i < count; i += 1) {
    // ~ 24 h over the count, with a long quiet now and then
    t -= Math.floor((86_400_000 / count) * (0.15 + rnd() * 1.7));
    if (t < anchorMs - 86_400_000) break;
    const quote = byCoin.get(markets[Math.floor(rnd() * markets.length)]);
    if (!quote) continue;
    const closing = rnd() < 0.42;
    const long = rnd() < 0.55;
    const px = quote.mid * (1 + (rnd() - 0.5) * 0.04);
    const usd = 4_000 + rnd() * rnd() * 400_000;
    const sz = decimals(usd / px, quote.szDecimals);
    if (!(sz > 0)) continue;
    const taker = rnd() > 0.2;
    out.push({
      t_ms: t,
      coin: quote.coin,
      // closing a long sells, opening a long buys
      side: (closing ? !long : long) ? "buy" : "sell",
      dir: closing ? (long ? DIR.closeLong : DIR.closeShort) : long ? DIR.openLong : DIR.openShort,
      px: Number(px.toPrecision(6)),
      sz,
      closed_pnl: closing ? Number(((rnd() - 0.42) * 0.03 * sz * px).toFixed(2)) : 0,
      fee: Number((sz * px * (taker ? 0.00045 : 0.00015)).toFixed(4)),
      taker,
    });
  }
  return out;
}
