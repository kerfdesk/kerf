// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ticket's Limit (v1.3.1): an order at a price of the person's own, `POST /api/order/limit`. What it says about that price, and the question it asks
// about one that looks like a slip. Pure: no page, no store. The core has the same rule and refuses such a price by itself (crates/kerf/src/core_market.rs,
// `looks_like_a_slip`); the page asks first, so that the question is there before anything is sent.

import { fmtTickPx, pxAlone } from "./format.ts";

/** How far through the touch an order may be priced before it is asked about: the cap of a market order. */
export const THROUGH_BPS = 50;
/** How far from the mid, as a share. */
export const FAR_SHARE = 0.1;
/** How the core's refusal of such a price begins. */
export const FAR_PRICE = "far_price: ";

export interface LimitMarket {
  /** the best prices of the book; null while it is not read */
  bid: number | null;
  ask: number | null;
  mid: number | null;
}

/**
 * The price typed as the core puts it on the market's grid: a buy down, a sell up, never at a worse price than the one typed (`limit_order`,
 * crates/kerf/src/core_market.rs). The button said the nearest one: "at $0.003920" for a sell of 0.0039202 that the core placed at 0.003921.
 */
export function gridPrice(isBuy: boolean, typed: number, szDecimals: number, pxMaxDecimals = 6): number {
  if (!(typed > 0) || !Number.isFinite(typed)) return 0;
  // five significant figures of the price as typed, the level below a power of ten being the finer one (px.rs, `px_decimals_at`)
  const magnitude = Number(typed.toExponential().split("e")[1]);
  const decimals = Math.max(0, Math.min(4 - magnitude, pxMaxDecimals - szDecimals));
  // counted in ticks; the core reads nine decimals of a price, and no more are left of the tick, so 0.003921 is 3921 ticks and not 3921.0000000000005
  const ticks = Number((typed * 10 ** decimals).toFixed(Math.max(0, 9 - decimals)));
  return Number(((isBuy ? Math.floor(ticks) : Math.ceil(ticks)) / 10 ** decimals).toFixed(decimals));
}

/** The price an order waits at in front of the others: the best bid for a buy, the best ask for a sell; the mid of a market whose book is not read here. */
export function bestPrice(isBuy: boolean, market: LimitMarket): number | null {
  return (isBuy ? market.bid : market.ask) ?? market.mid;
}

/** The price an order takes from: the best one of the other side, or the mid while the market's book is not read here. */
const takesFrom = (isBuy: boolean, market: LimitMarket): number | null => (isBuy ? market.ask : market.bid) ?? market.mid;

/** Whether an order at this price takes from the book at once. */
export function crossesBook(isBuy: boolean, px: number, market: LimitMarket): boolean {
  const touch = takesFrom(isBuy, market);
  return px > 0 && touch !== null && (isBuy ? px >= touch : px <= touch);
}

/**
 * The price the typed dollars are counted at: the order's own, and for a sell under the market the market's, where it fills. So the dollars
 * typed are the most the order trades for. The core sizes the order the same way.
 */
export function sizingPrice(isBuy: boolean, px: number, market: LimitMarket): number {
  return isBuy || !(px > 0) ? px : Math.max(px, takesFrom(false, market) ?? px);
}

export interface Slip {
  /** it would take through the touch by more than a market order may; else it is only far from the market */
  through: boolean;
  /** how far, in percent, always above zero */
  pct: number;
  above: boolean;
  /** what it is measured from: the touch, or the mid */
  from: number;
  /** measured from the mid although it is `through`: the market's book is not read here */
  noBook?: boolean;
}

/** A price that looks like a slip of the hand: a digit too many, or the other side's price. Null for any other. */
export function limitSlip(isBuy: boolean, px: number, market: LimitMarket): Slip | null {
  if (!(px > 0)) return null;
  const touch = takesFrom(isBuy, market);
  if (touch !== null && touch > 0) {
    const past = (px / touch - 1) * (isBuy ? 1 : -1);
    if (past * 10_000 > THROUGH_BPS) return { through: true, pct: past * 100, above: isBuy, from: touch, ...((isBuy ? market.ask : market.bid) === null ? { noBook: true } : {}) };
  }
  if (market.mid === null || !(market.mid > 0)) return null;
  const away = px / market.mid - 1;
  return Math.abs(away) > FAR_SHARE ? { through: false, pct: Math.abs(away) * 100, above: away > 0, from: market.mid } : null;
}

/** A price as the ticket says it: "$59,940", "0.0123 HYPE". */
export interface PriceWords {
  szDecimals: number;
  pxMaxDecimals?: number;
  quote?: string | null;
}
export const priceWords = (px: number, words: PriceWords): string => pxAlone(fmtTickPx(px, words.szDecimals, words.pxMaxDecimals), words.quote);

/** The question about such a price. */
export function slipQuestion(isBuy: boolean, px: number, slip: Slip, words: PriceWords): string {
  const far = `${slip.pct >= 10 ? Math.round(slip.pct) : slip.pct.toFixed(1)}% ${slip.above ? "above" : "below"}`;
  return slip.through
    ? `That is ${far} ${slip.noBook ? "the market" : `the best ${isBuy ? "ask" : "bid"}`}, ${priceWords(slip.from, words)}. The order fills at once, at any price ${isBuy ? "up" : "down"} to ${priceWords(px, words)}.`
    : `That is ${far} the market, ${priceWords(slip.from, words)}. Check the price for a digit too many or too few.`;
}

/** The core's own words about such a price, when it was the core that saw it; null for any other refusal. */
export function farPriceWords(message: string): string | null {
  const at = message.indexOf(FAR_PRICE);
  if (at < 0) return null;
  const words = message.slice(at + FAR_PRICE.length).trim();
  return words === "" ? null : `${words[0].toUpperCase()}${words.slice(1)}.`;
}

export interface LimitOrder {
  coin: string;
  isBuy: boolean;
  px: number;
  usd: number;
  /** the coins, when that is what was typed: the order is these, whatever they are worth at the price; without it `usd` says the size */
  size?: number | null;
  reduceOnly: boolean;
  postOnly: boolean;
}

/** The body of `POST /api/order/limit`. `sure`: the person was asked about the price and said yes. */
export function limitBody(order: LimitOrder, sure: boolean): Record<string, unknown> {
  return {
    coin: order.coin,
    is_buy: order.isBuy,
    px: order.px,
    ...(order.size != null ? { size: order.size } : { usd: order.usd }),
    ...(order.reduceOnly ? { reduce_only: true } : {}),
    ...(order.postOnly ? { post_only: true } : {}),
    ...(sure ? { far_ok: true } : {}),
  };
}

/** What the core answers. */
export interface LimitAnswer {
  side: "buy" | "sell";
  size: string;
  px: string;
  crosses: boolean;
  reduce_only: boolean;
}

/** The notice of an order that was sent. */
export function limitNotice(name: string, answer: LimitAnswer, words: PriceWords, stopIsOn: boolean): string {
  return `Limit order sent: ${answer.side} ${answer.size} ${name} at ${priceWords(Number(answer.px), words)}${answer.crosses ? " · it takes what the book has up to its price now, the rest waits" : ""}${answer.reduce_only ? " · reduce-only" : stopIsOn ? " · no stop attached" : ""}`;
}
