// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The hover words of the terms a newcomer meets on the first screen of the desk, in one place. Each says what the term is in one or two plain
// sentences, and each was written against the code that computes the number it names (the place is named in the comment). The tests of the first
// screen (tests/v123-first-screen-words.test.mjs) look for a title on every one of these terms, in the Classic page and in CLEAN.

/** The leverage readout of the order book's head (MarketPanel BookLeverage), the ticket's own button says the same of its two segments. */
export const LEVERAGE_TIP = "Leverage and margin mode of this market. Cross: the whole account backs the position. Isolated: only the margin put on it can be lost. Change it in ORDER ENTRY.";

/** Tick, Lot and Max under the market's name (MarketPanel: tick from `fmtTick`, lot from the size decimals, max from the market's `max_leverage`). */
export function tickLotTip(assetId: number, spot: boolean): string {
  return `Tick: the price step at the current price. Lot: the size step. ${spot ? "" : "Max: the highest leverage this market allows. "}Asset id ${assetId}.`;
}

/** The book's third column (MarketPanel: `divBps` = (mark - oracle) / oracle in bps; amber from 50 bps, red from 100). */
export const MARK_ORACLE_TIP = "Mark - oracle, in bps: how far the exchange's mark price is from its oracle price. Plus means the mark is above the oracle. The number turns amber at 50 bps and red at 100 bps.";

/** The Market Pulse legends (MarketPulse: `spread_bps` of the book; `bid_usd` / `ask_usd` = book.depth_usd_within(0.1 %) = 10 bps; `imbalanceOf`). */
export const SPREAD_TIP = "Spread: the gap between the best ask and the best bid, in bps of the mid price.";
export const DEPTH_TIP = "Depth within 10 bps of the mid: the dollars resting on the bid side, then on the ask side. The percentage is the imbalance, (bids - asks) / (bids + asks): plus when the bids are the heavier side.";

/** The other-venue chips under the Market Pulse (`alt.funding` is a rate per hour). */
export function fundTip(coin: string): string {
  return `${coin}: the same asset on another market. Its spread, and its funding rate per hour: with a positive rate longs pay shorts, with a negative one shorts pay longs.`;
}

/** The Margin line of the ticket's summary (src/ticket.ts `ticketMargin`: the notional over the leverage; spot is paid in full; a reduce-only order takes none). */
export const MARGIN_TIP = "Margin: the collateral this order ties up, its size divided by the leverage. A spot order is paid in full; an order that only reduces a position ties up none.";

/** The PERP PULSE card (src/components/PerpPulse.tsx) and the line that says how to turn it on. */
export const PERP_PULSE_TIP = "Perp pulse: the same perpetual on Binance, Bybit, OKX and Coinbase beside Hyperliquid: price, basis, funding and open interest. Read-only public data, no key.";
export const FEEDS_TAB_TIP = "Feeds & MCP is a tab of Setup. There you switch on the read-only market feeds, and connect an AI assistant (MCP, the Model Context Protocol).";

/** The second main tab (GuardPanel's own first lines). */
export const GUARD_TAB_TIP = "HIP-3 Guard: watches oracle divergence, book depth and spread on the markets you add. On a trip, two switches decide what happens to your orders there.";

/** The columns of the execution log (core.rs `log_exec`: owner, kind, detail; the shield and verdict rows of a Smart Maker's retreat). */
export const LOG_ENGINE_TIP = "Which part of the desk acted: the order engine (engine#1), a Smart Maker task (chase#1), a proposal, a pairs trade. The number is the task's.";
export const LOG_ACTION_TIP = "What it did: PLACE, MODIFY or CANCEL an order, a FILL, a SHIELD (the Anti-Snipe Shield pulled an order back) and its VERDICT a few seconds later (a toxic move confirmed, or a false alarm).";
export const LOG_DETAIL_TIP = "What the order or the event was. A click on a line shows the whole text. Alo: add liquidity only, a post-only order that never takes. oid: the exchange's order id.";
export const LOG_DECIDE_TIP = "Decision time, in microseconds (µs): from the market data frame read off the socket to the order handed to the signer.";
export const LOG_SIGN_TIP = "Signing time, in microseconds (µs): msgpack, keccak, EIP-712 and secp256k1.";
