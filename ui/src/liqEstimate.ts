// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Where the position of a market would be liquidated once the ticket's order is filled, and a stop that stands inside the spread's
// own noise. An estimate from Hyperliquid's documented formula:
//   liq = price - side * margin_available / size / (1 - l * side),  l = the maintenance rate = 1 / (2 * max leverage)
// The margin tiers of large positions and what a portfolio margin account nets are not in it. No React.

import { fmtPct, fmtTickPx, fmtUsd } from "./format.ts";

export interface LiqPosition {
  coin: string;
  szi: string;
  mark_px: number | null;
  margin_used?: number | null;
  cross?: boolean | null;
}

export interface LiqInput {
  coin: string;
  isBuy: boolean;
  /** coins of the order */
  size: number;
  price: number;
  reduceOnly: boolean;
  leverage: number | null;
  cross: boolean;
  equity: number | null;
  positions: LiqPosition[];
  maxLeverage: (coin: string) => number | null;
}

export type LiqEstimate =
  | { kind: "px"; px: number; /** the move to it, percent of the price, signed */ pct: number; usd: number; long: boolean }
  /** the margin covers the whole position: no price liquidates it */
  | { kind: "none" }
  /** a cross position, and the account's value is not known (PAPER with no account connected, or not read yet) */
  | { kind: "unread" }
  /** nothing open after the order, or a figure of a market is missing */
  | null;

const rate = (max: number | null): number | null => (max != null && max > 0 ? 1 / (2 * max) : null);

export function liquidationAfter(input: LiqInput): LiqEstimate {
  const { price } = input;
  if (!(price > 0)) return null;
  const held = input.positions.find((p) => p.coin === input.coin);
  const before = held ? Number(held.szi) : 0;
  const side = input.isBuy ? 1 : -1;
  let change = Number.isFinite(input.size) && input.size > 0 ? side * input.size : 0;
  // a reduce-only order stops at flat
  if (input.reduceOnly) change = before === 0 || Math.sign(before) === side ? 0 : side * Math.min(Math.abs(change), Math.abs(before));
  const after = before + change;
  const l = rate(input.maxLeverage(input.coin));
  if (Math.abs(after) < 1e-12 || l === null) return null;
  const long = after > 0;
  const notional = Math.abs(after) * price;
  let free: number;
  if (held && before !== 0 ? held.cross === false : !input.cross) {
    if (input.leverage == null || !(input.leverage > 0)) return null;
    const own = before !== 0 ? (held?.margin_used ?? (Math.abs(before) * price) / input.leverage) : 0;
    // what is added brings its own margin, what is closed takes its share away
    const margin = Math.sign(after) === Math.sign(before) && Math.abs(after) < Math.abs(before) ? (own * Math.abs(after)) / Math.abs(before) : Math.sign(after) !== Math.sign(before) ? notional / input.leverage : own + (Math.abs(change) * price) / input.leverage;
    free = margin - notional * l;
  } else {
    if (input.equity == null) return { kind: "unread" };
    free = input.equity - notional * l;
    for (const other of input.positions) {
      const size = Math.abs(Number(other.szi));
      if (other.coin === input.coin || !(size > 0)) continue;
      if (other.cross === false) {
        free -= other.margin_used ?? 0;
        continue;
      }
      const theirs = rate(input.maxLeverage(other.coin));
      if (theirs === null || other.mark_px == null) return null;
      free -= size * other.mark_px * theirs;
    }
  }
  const dir = long ? 1 : -1;
  const px = price - (dir * free) / Math.abs(after) / (1 - l * dir);
  if (!(px > 0) || !Number.isFinite(px)) return { kind: "none" };
  return { kind: "px", px, pct: ((px - price) / price) * 100, usd: Math.abs(px - price), long };
}

/** A position of PAPER, with what its margin is worked out from. */
export interface PaperPosition extends LiqPosition {
  entry_px: number;
  leverage?: number | null;
  upnl?: number | null;
}

/**
 * The account in PAPER as the exchange would count it: an isolated position holds the margin put on it at the entry and what it has made since (PAPER
 * says the notional of the moment over the leverage, which would move the liquidation along with the price), and an equity that paper trades do not
 * change (`fixedEquity`: a wallet is connected, and it is the wallet's own value) gets the result of the open positions.
 */
export function paperMargins<T extends PaperPosition>(positions: readonly T[], equity: number | null, fixedEquity: boolean): { positions: T[]; equity: number | null } {
  const open = positions.filter((p) => Number(p.szi) !== 0);
  return {
    positions: open.map((p) => (p.leverage != null && p.leverage > 0 && p.entry_px > 0 ? { ...p, margin_used: (Math.abs(Number(p.szi)) * p.entry_px) / p.leverage + (p.upnl ?? 0) } : p)),
    equity: equity === null || !fixedEquity ? equity : equity + open.reduce((sum, p) => sum + (p.upnl ?? 0), 0),
  };
}

const PAPER_TIP = "Paper does not liquidate you.";

/** The Liquidation of an open position in PAPER: the estimate of the ticket, at the position's mark, with the words of a row. Null when a figure is missing. */
export function paperLiquidation(coin: string, book: { positions: PaperPosition[]; equity: number | null }, maxLeverage: (coin: string) => number | null, szDecimals: number, pxMax?: number): { text: string; title: string } | null {
  const held = book.positions.find((p) => p.coin === coin);
  if (!held || held.mark_px == null) return null;
  const liq = liquidationAfter({ coin, isBuy: Number(held.szi) > 0, size: 0, price: held.mark_px, reduceOnly: false, leverage: held.leverage ?? null, cross: held.cross !== false, equity: book.equity, positions: book.positions, maxLeverage });
  if (liq === null) return null;
  if (liq.kind === "unread") return { text: "liq not known", title: `${PAPER_TIP} On Hyperliquid cross margin rests on the whole account, and its value is not known here.` };
  if (liq.kind === "none") return { text: "liq none", title: `${PAPER_TIP} On Hyperliquid the margin would cover the whole position.` };
  if (liq.long ? liq.pct >= 0 : liq.pct <= 0) return { text: "liq at once", title: `${PAPER_TIP} On Hyperliquid the margin would not hold this position.` };
  const px = fmtTickPx(liq.px, szDecimals, pxMax);
  if (Math.abs(liq.pct) > LIQ_IN_REACH_PCT) return { text: "liq none in reach", title: `${PAPER_TIP} On Hyperliquid it would be near ${px}, ${fmtPct(liq.pct, 0)} from the mark.` };
  return { text: `liq ~${px}`, title: `${PAPER_TIP} On Hyperliquid it would be near this price, ${fmtPct(liq.pct, 1)} from the mark.` };
}

const TIP = "Where Hyperliquid would liquidate this market's position once the order is filled: an estimate from the documented formula at the market's lowest margin tier. In Live the exchange's own price stands on the position after the fill.";

/** A liquidation further than this from the price, percent, is said in words: "~5,994,736 · +9881.4%" of a small short tells a person nothing. The number stays in the hint. */
export const LIQ_IN_REACH_PCT = 500;

export function liqText(liq: LiqEstimate, szDecimals: number, pxMax?: number): { text: string; tone: "dim" | "plain" | "warn"; title: string } {
  if (liq === null) return { text: "—", tone: "dim", title: `${TIP} Nothing to show without a size.` };
  if (liq.kind === "unread") return { text: "needs an account's margin", tone: "dim", title: `${TIP} Cross margin rests on the whole account, and its value is not known here.` };
  if (liq.kind === "none") return { text: "none: the margin covers it", tone: "dim", title: TIP };
  const past = liq.long ? liq.pct >= 0 : liq.pct <= 0;
  if (past) return { text: "at once: not enough margin", tone: "warn", title: TIP };
  if (Math.abs(liq.pct) > LIQ_IN_REACH_PCT)
    return { text: "none in reach", tone: "dim", title: `${TIP} Here it is ~${fmtTickPx(liq.px, szDecimals, pxMax)}, ${fmtPct(liq.pct, 0)} from the price.` };
  return { text: `~${fmtTickPx(liq.px, szDecimals, pxMax)} · ${fmtPct(liq.pct, 1)} · ${fmtUsd(liq.usd, liq.usd >= 100 ? 0 : 2)} away`, tone: Math.abs(liq.pct) < 5 ? "warn" : "plain", title: TIP };
}

/** A stop nearer than this many spreads is a stop the quote alone can reach. */
export const STOP_MIN_SPREADS = 2;

/** Why a stop is too near, or null. `stopBps`: how far it is from the price. */
export function stopTooNear(stopBps: number | null, halfSpreadBps: number | null | undefined): string | null {
  if (stopBps == null || !(stopBps > 0) || halfSpreadBps == null || !(halfSpreadBps > 0)) return null;
  const spread = 2 * halfSpreadBps;
  if (stopBps >= STOP_MIN_SPREADS * spread) return null;
  return `The stop is ${stopBps.toFixed(1)} bps away and the spread is ${spread.toFixed(1)}: the quote alone can fire it`;
}

/** How far the stop of a form is from the price, bps; null without a stop. */
export function stopBpsOf(draft: { on: boolean; mode: "pct" | "px"; stop: string }, price: number): number | null {
  const value = Number(draft.stop);
  if (!draft.on || !(value > 0) || !(price > 0)) return null;
  return draft.mode === "pct" ? value * 100 : (Math.abs(value - price) / price) * 10_000;
}
