// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one calculation of what an execution cost, for the page: the TypeScript port of the core's
// `hl_core::cost` (crates/hl-core/src/cost.rs). Fees (the exchange's, KERF's, a priority fee),
// the fill price against the mid when the order was sent, what the unfilled part of a maker order
// missed, funding, the markout; and the builder rule, which says where KERF's fee is charged at
// all. The numbers the core sends are made by the Rust module; this file makes the same numbers
// where the page has to estimate on its own (the ticket's fee line, a line dragged on the chart,
// the demo) and is held to the Rust module by the vectors both read
// (crates/hl-core/src/testdata/cost-vectors.json, tests/cost.test.mjs).
//
// Every `*Usd` of a cost is a cost: positive is money lost. No DOM and no React in here.

/** Seconds after a fill the markout is taken at. */
export const MARKOUT_HORIZONS_S = [1, 5, 30] as const;
/** Funding settles once an hour, on the hour (UTC). */
export const FUNDING_INTERVAL_MS = 3_600_000;
/** Decimals of a USDC amount on Hyperliquid: a fee is cut (not rounded) to them. */
export const USDC_DECIMALS = 6;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const usable = (px: number | null | undefined): number | null => (finite(px) && px > 0 ? px : null);

/** +1 for a buy, -1 for a sell. */
export const sideSign = (isBuy: boolean): number => (isBuy ? 1 : -1);

/** Basis points of `usd` against `notionalUsd`; null without a notional. */
export function bpsOf(usd: number, notionalUsd: number): number | null {
  return notionalUsd > 0 && Number.isFinite(usd) ? (usd / notionalUsd) * 10_000 : null;
}

// ---- the builder rule ----

/**
 * How an order gets filled, which is also who pays KERF's fee (the builder rule of 1.3):
 * - `taker`: crosses the spread now. No KERF fee: a taker order carries no builder code, whoever sends it.
 * - `limit`: a resting limit of the person's own (the ticket, the DOM, the chart, the API). No KERF fee.
 * - `maker`: the person's Smart Maker, on one venue or split, and a passive close. No KERF fee. The core prices it as a
 *   `limit`; the page keeps the word apart to say what the order is.
 * - `algo`: a post-only order of a Passive TWAP or of a bot's Smart Maker. The only orders the builder code rides on:
 *   a Ladder's, an Iceberg's and a pair's carry none.
 */
export type Method = "taker" | "limit" | "maker" | "algo";

/** Whether an order filled this way carries KERF's builder code. */
export const carriesKerfFee = (method: Method): boolean => method === "algo";

/** The words for an order KERF charges nothing on. */
export const MANUAL_NO_FEE = "Manual order: no KERF fee";

/** Rates in basis points of the notional, as the page holds them (`taker_bps`, `maker_bps`, `builder_bps` of a market). */
export interface RatesBps {
  takerBps: number;
  makerBps: number;
  /** KERF's rate on the market for this account; charged only on an `algo` fill */
  builderBps: number;
}

/** KERF's fee on a fill of this method, bps. */
export function kerfBps(method: Method, rates: Pick<RatesBps, "builderBps">): number {
  return carriesKerfFee(method) && finite(rates.builderBps) ? Math.max(rates.builderBps, 0) : 0;
}

/** The exchange's rate on a fill of this method, bps (a negative maker rate is a rebate). */
export function exchangeBps(method: Method, rates: Pick<RatesBps, "takerBps" | "makerBps">): number {
  return method === "taker" ? rates.takerBps : rates.makerBps;
}

/** Everything a fill of this method pays in fees, bps: the exchange's rate and, on an algorithm's post-only order, KERF's. */
export function feeBps(method: Method, rates: RatesBps): number {
  return exchangeBps(method, rates) + kerfBps(method, rates);
}

/**
 * [`feeBps`] for an estimate that does not count on a rebate (a line on the chart, a stop's risk): a negative exchange
 * rate is taken as nothing.
 */
export function feeBpsNoRebate(method: Method, rates: RatesBps): number {
  return Math.max(exchangeBps(method, rates), 0) + kerfBps(method, rates);
}

// ---- fees ----

/** The fees of one fill, in USD. A negative `exchangeUsd` is a maker rebate. */
export interface Fees {
  exchangeUsd: number;
  builderUsd: number;
  priorityUsd: number;
}

/**
 * The fees of a fill as the exchange reports them: `totalUsd` is its `fee` (the builder's share INSIDE it), `builderUsd`
 * its `builderFee` (absent when zero). The one place the reported fee is split.
 */
export function reportedFees(totalUsd: number, builderUsd?: number | null): Fees {
  const builder = finite(builderUsd) ? builderUsd : 0;
  return { exchangeUsd: totalUsd - builder, builderUsd: builder, priorityUsd: 0 };
}

/** The fees of `notionalUsd` at these rates (fractions of notional), for an estimate. */
export function feesAtRates(notionalUsd: number, exchangeRate: number, builderRate: number): Fees {
  return { exchangeUsd: notionalUsd * exchangeRate, builderUsd: notionalUsd * builderRate, priorityUsd: 0 };
}

export const feesTotalUsd = (fees: Fees): number => fees.exchangeUsd + fees.builderUsd + fees.priorityUsd;

/**
 * What the exchange charges for `px x sz` at `rate` (a fraction: 0.00045 is 4.5 bps), exactly as it books it: the product
 * cut to six decimals toward zero. `px` and `sz` are the decimal strings of the fill; the answer is a decimal string.
 */
export function feeAtRate(px: string, sz: string, rate: number): string {
  const parse = (text: string): { digits: bigint; scale: number } => {
    const negative = text.startsWith("-");
    const [whole, fraction = ""] = (negative ? text.slice(1) : text).split(".");
    const digits = BigInt((whole || "0") + fraction);
    return { digits: negative ? -digits : digits, scale: fraction.length };
  };
  // twelve decimals keep every rate of the schedule and drop the binary noise
  const [a, b, c] = [parse(px), parse(sz), parse(rate.toFixed(12))];
  const product = a.digits * b.digits * c.digits;
  const scale = a.scale + b.scale + c.scale;
  // BigInt division cuts toward zero, as the exchange does (a rebate as well)
  const cut = scale > USDC_DECIMALS ? product / 10n ** BigInt(scale - USDC_DECIMALS) : product * 10n ** BigInt(USDC_DECIMALS - scale);
  const negative = cut < 0n;
  const text = (negative ? -cut : cut).toString().padStart(USDC_DECIMALS + 1, "0");
  return `${negative ? "-" : ""}${text.slice(0, -USDC_DECIMALS)}.${text.slice(-USDC_DECIMALS)}`;
}

// ---- the cost of a fill and of an order ----

/** What is known of one fill. */
export interface FillFacts {
  isBuy: boolean;
  px: number;
  sz: number;
  /** null while the fee is not known: it is then left out, and the cost says so */
  fees?: Fees | null;
  /** the mid when the order that made this fill was sent */
  midAtSend?: number | null;
  /** the mid when the ticket of that order was opened */
  midAtOpen?: number | null;
  /** the funding the size of this fill paid while it was held, as a cost (positive: paid) */
  fundingUsd?: number;
}

/** What a fill, an order or a set of them cost. */
export interface Cost {
  notionalUsd: number;
  exchangeFeeUsd: number;
  builderFeeUsd: number;
  priorityFeeUsd: number;
  /** fills whose fee is not known (their fee is missing from the three lines above) */
  unpricedFees: number;
  /** fill price against the mid when the order was sent */
  slippageUsd: number;
  /** the notional of the fills `slippageUsd` covers (the others had no mid at the send) */
  slippageNotionalUsd: number;
  /** the move of the mid between opening the ticket and sending: shown, not in the total */
  delayUsd: number;
  delayNotionalUsd: number;
  /** what the unfilled part of a maker order missed */
  missedUsd: number;
  /** funding paid while the size was held */
  fundingUsd: number;
  fills: number;
}

export const noCost = (): Cost => ({ notionalUsd: 0, exchangeFeeUsd: 0, builderFeeUsd: 0, priorityFeeUsd: 0, unpricedFees: 0, slippageUsd: 0, slippageNotionalUsd: 0, delayUsd: 0, delayNotionalUsd: 0, missedUsd: 0, fundingUsd: 0, fills: 0 });

/** Exchange + builder + priority. */
export const costFeesUsd = (cost: Cost): number => cost.exchangeFeeUsd + cost.builderFeeUsd + cost.priorityFeeUsd;
/** The cost: fees + slippage + what the unfilled part missed + funding. */
export const costTotalUsd = (cost: Cost): number => costFeesUsd(cost) + cost.slippageUsd + cost.missedUsd + cost.fundingUsd;
/** The cost in basis points of the notional filled. */
export const costTotalBps = (cost: Cost): number | null => bpsOf(costTotalUsd(cost), cost.notionalUsd);
export const costFeesBps = (cost: Cost): number | null => bpsOf(costFeesUsd(cost), cost.notionalUsd);
/** Slippage in basis points of the fills it was measured on. */
export const costSlippageBps = (cost: Cost): number | null => bpsOf(cost.slippageUsd, cost.slippageNotionalUsd);
export const costDelayBps = (cost: Cost): number | null => bpsOf(cost.delayUsd, cost.delayNotionalUsd);
/** Dollars per million dollars traded: the unit the release's targets are written in. */
export function usdPerMillion(cost: Cost): number | null {
  const bps = costTotalBps(cost);
  return bps == null ? null : bps * 100;
}

/** A cost as the core writes it in its answers (the field names of `hl_core::cost::Cost`). */
export function costToWire(cost: Cost): Record<string, number> {
  return {
    notional_usd: cost.notionalUsd,
    exchange_fee_usd: cost.exchangeFeeUsd,
    builder_fee_usd: cost.builderFeeUsd,
    priority_fee_usd: cost.priorityFeeUsd,
    unpriced_fees: cost.unpricedFees,
    slippage_usd: cost.slippageUsd,
    slippage_notional_usd: cost.slippageNotionalUsd,
    delay_usd: cost.delayUsd,
    delay_notional_usd: cost.delayNotionalUsd,
    missed_usd: cost.missedUsd,
    funding_usd: cost.fundingUsd,
    fills: cost.fills,
  };
}

export function addCost(into: Cost, other: Cost): Cost {
  into.notionalUsd += other.notionalUsd;
  into.exchangeFeeUsd += other.exchangeFeeUsd;
  into.builderFeeUsd += other.builderFeeUsd;
  into.priorityFeeUsd += other.priorityFeeUsd;
  into.unpricedFees += other.unpricedFees;
  into.slippageUsd += other.slippageUsd;
  into.slippageNotionalUsd += other.slippageNotionalUsd;
  into.delayUsd += other.delayUsd;
  into.delayNotionalUsd += other.delayNotionalUsd;
  into.missedUsd += other.missedUsd;
  into.fundingUsd += other.fundingUsd;
  into.fills += other.fills;
  return into;
}

/** `(price - reference) x side x size`: what a price worse than the reference cost. */
export function priceCost(isBuy: boolean, px: number, reference: number, sz: number): number {
  return (px - reference) * sideSign(isBuy) * sz;
}

/** The cost of one fill. */
export function fillCost(fill: FillFacts): Cost {
  const notional = fill.px * fill.sz;
  const cost = noCost();
  cost.notionalUsd = notional;
  cost.fundingUsd = fill.fundingUsd ?? 0;
  cost.fills = 1;
  if (fill.fees) {
    cost.exchangeFeeUsd = fill.fees.exchangeUsd;
    cost.builderFeeUsd = fill.fees.builderUsd;
    cost.priorityFeeUsd = fill.fees.priorityUsd;
  } else {
    cost.unpricedFees = 1;
  }
  const mid = usable(fill.midAtSend);
  if (mid != null) {
    cost.slippageUsd = priceCost(fill.isBuy, fill.px, mid, fill.sz);
    cost.slippageNotionalUsd = notional;
    const open = usable(fill.midAtOpen);
    if (open != null) {
      cost.delayUsd = priceCost(fill.isBuy, mid, open, fill.sz);
      cost.delayNotionalUsd = notional;
    }
  }
  return cost;
}

/** What is known of one order. */
export interface OrderFacts {
  isBuy: boolean;
  /** the size asked for */
  sz: number;
  /** a resting (post-only) order: only such an order has a missed part */
  maker: boolean;
  midAtSend?: number | null;
  /** the mid when what was left of it was cancelled (or it ended unfilled) */
  midAtCancel?: number | null;
}

/** The cost of an order and how much of it filled. */
export interface OrderCost {
  cost: Cost;
  filledSz: number;
  unfilledSz: number;
  /** 0..100 */
  filledPct: number;
  vwap: number | null;
}

/** The cost of an order: its fills, and for a maker order what its unfilled part missed. */
export function orderCost(order: OrderFacts, fills: FillFacts[]): OrderCost {
  const cost = noCost();
  let filled = 0;
  for (const fill of fills) {
    addCost(cost, fillCost(fill));
    filled += fill.sz;
  }
  // sizes are exact decimals carried in floats: a dust-sized difference is no remainder
  let unfilled = Math.max(order.sz - filled, 0);
  if (unfilled < Math.abs(order.sz) * 1e-9) unfilled = 0;
  if (order.maker && unfilled > 0) {
    const sent = usable(order.midAtSend);
    const cancel = usable(order.midAtCancel);
    if (sent != null && cancel != null) cost.missedUsd = priceCost(order.isBuy, cancel, sent, unfilled);
  }
  return { cost, filledSz: filled, unfilledSz: unfilled, filledPct: order.sz > 0 ? Math.min((filled / order.sz) * 100, 100) : 0, vwap: filled > 0 ? cost.notionalUsd / filled : null };
}

// ---- the markout ----

/** How the market moved after a fill. Positive: the fill's way. */
export interface Markout {
  usd: number;
  bps: number;
}

/** The markout of a fill against the mid `midAfter` some seconds later; null for prices that are no prices. */
export function markout(isBuy: boolean, fillPx: number, midAfter: number, sz: number): Markout | null {
  if (!(fillPx > 0) || !(midAfter > 0) || !Number.isFinite(fillPx) || !Number.isFinite(midAfter)) return null;
  const perUnit = (midAfter - fillPx) * sideSign(isBuy);
  return { usd: perUnit * sz, bps: (perUnit / fillPx) * 10_000 };
}

// ---- the estimate ----

/** The rates an estimate is made at, as fractions of notional. */
export interface Rates {
  taker: number;
  maker: number;
  /** KERF's builder rate; charged only where the builder rule puts the code on the order */
  builder: number;
}

/** The page's rates (bps) as the fractions an estimate takes. */
export const ratesOf = (bps: RatesBps): Rates => ({ taker: bps.takerBps / 10_000, maker: bps.makerBps / 10_000, builder: bps.builderBps / 10_000 });

/**
 * The estimate of an order of `sz` filled at `fillPx` against the `mid` now: fees at the rates and the price against the
 * mid. `fillPx` is the sweep's average price for a taker and the resting price for a maker.
 */
export function estimate(isBuy: boolean, sz: number, mid: number, fillPx: number, method: Method, rates: Rates): Cost {
  const notional = fillPx * sz;
  const fees = method === "taker" ? feesAtRates(notional, rates.taker, 0) : feesAtRates(notional, rates.maker, carriesKerfFee(method) ? rates.builder : 0);
  return fillCost({ isBuy, px: fillPx, sz, fees, midAtSend: mid });
}

/** What was saved against a taker: in fees, in price, and together. */
export interface Saving {
  /** the taker's fees minus the fees paid (KERF's fee included in what was paid) */
  feeUsd: number;
  /** the taker's slippage minus the slippage paid */
  priceUsd: number;
  netUsd: number;
}

/** What `actual` saved against `taker` (the same size taken at once). */
export function savedVsTaker(actual: Cost, taker: Cost): Saving {
  const fee = costFeesUsd(taker) - costFeesUsd(actual);
  const price = taker.slippageUsd + taker.missedUsd - (actual.slippageUsd + actual.missedUsd);
  return { feeUsd: fee, priceUsd: price, netUsd: fee + price };
}

/**
 * The fee a maker fill saved: what the same notional would have paid as a taker (the exchange's taker rate, and no
 * builder code: a taker order carries none) minus everything the fill paid, KERF's fee included. Null for a taker fill
 * (it saved nothing and is not part of the figure); `"unpriced"` for a maker fill whose saving cannot be worked out.
 */
export function makerFeeSaving(maker: boolean, notionalUsd: number, takerRate: number | null | undefined, fees: Fees | null | undefined): number | "unpriced" | null {
  if (!maker) return null;
  if (!finite(takerRate) || !fees) return "unpriced";
  const saved = notionalUsd * takerRate - feesTotalUsd(fees);
  return Number.isFinite(saved) ? saved : "unpriced";
}

// ---- funding ----

/** Hour marks (funding settlements) in `(fromMs, toMs]`. */
export function fundingSettlements(fromMs: number, toMs: number): number {
  if (toMs <= fromMs) return 0;
  return Math.floor(toMs / FUNDING_INTERVAL_MS) - Math.floor(fromMs / FUNDING_INTERVAL_MS);
}

/**
 * The funding a position of `notionalUsd` is expected to pay from `fromMs` to `toMs` at `hourlyRate` (positive: longs
 * pay shorts), as a cost: one payment per hour mark crossed. A position opened and closed inside one hour pays none.
 */
export function fundingEstimate(isLong: boolean, notionalUsd: number, hourlyRate: number, fromMs: number, toMs: number): number {
  return fundingSettlements(fromMs, toMs) * notionalUsd * hourlyRate * sideSign(isLong);
}
