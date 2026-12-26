// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order form's preview on the sandbox's simulated core (`/api/order/plan`): the desk's own
// formula, on the simulated market. The loss of one coin at the stop is the price move plus the
// entry fee on the entry plus the exit fee and the slippage buffer on the stop; a risk is divided
// by it and rounded down to the lot. No DOM, erasable TypeScript only.

import { MIN_ORDER_USD } from "../order.ts";

type Json = Record<string, unknown>;

/** What the formula needs of a market. */
export interface PlanMarket {
  coin: string;
  name: string;
  spot: boolean;
  bid: number;
  ask: number;
  mid: number;
  szDecimals: number;
  maxLeverage: number;
  /** the leverage the market is set to */
  leverage: number;
  /** fractions: the maker and taker rates and the builder's */
  makerFee: number;
  takerFee: number;
  builderFee: number;
}

/** The account the margin is counted against. */
export interface PlanAccount {
  equityUsd: number;
  availableUsd: number;
}

const DEFAULT_SLIPPAGE_BPS = 5;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const positive = (value: unknown): number | null => (Number(value) > 0 && Number.isFinite(Number(value)) ? Number(value) : null);

/** A size rounded down to the lot, the epsilon keeping 0.07 * 100 and 7 on the same lot. */
function floorLot(size: number, szDecimals: number): number {
  const factor = 10 ** szDecimals;
  return Math.floor(size * factor + 1e-9) / factor;
}

const wire = (value: number, decimals: number): string => String(Number(value.toFixed(decimals)));

/**
 * The plan of an order, or a refusal in the core's words (`refuse` throws). `body` is the request:
 * `{ coin, is_buy, mode, value, entry_px?, stop_px?, tp_px?, maker?, slippage_bps?, leverage? }`.
 */
export function orderPlan(market: PlanMarket, account: PlanAccount, body: Json, refuse: (message: string) => never): Json {
  if (market.spot) refuse("sizing by leverage and stops is for perps; a spot pair is bought with its tokens");
  const isBuy = body.is_buy !== false;
  const maker = body.maker !== false;
  const mode = body.mode;
  if (mode !== "notional_usd" && mode !== "size" && mode !== "risk_usd" && mode !== "risk_pct_equity") refuse(`unknown sizing mode '${String(mode)}' (notional_usd, size, risk_usd or risk_pct_equity)`);
  // a resting buy waits on the bid, a taking buy pays the ask
  const entry = positive(body.entry_px) ?? (isBuy === maker ? market.bid : market.ask) ?? market.mid;
  if (!(entry > 0)) refuse("no entry price");
  // the builder rule: a person's Smart Maker, a taker entry and the stop carry no builder code
  const entryFee = Math.max(0, maker ? market.makerFee : market.takerFee);
  const exitFee = market.takerFee;
  const leverage = positive(body.leverage) ?? market.leverage;
  if (!(leverage >= 1)) refuse("leverage must be at least 1x");
  if (market.maxLeverage > 0 && leverage > market.maxLeverage) refuse(`${leverage}x is above this market's maximum of ${market.maxLeverage}x`);
  const slippageBps = body.slippage_bps == null ? DEFAULT_SLIPPAGE_BPS : Number(body.slippage_bps);
  if (!(finite(slippageBps) && slippageBps >= 0 && slippageBps <= 1000)) refuse("the slippage buffer must be between 0 and 1000 bps");
  const slip = slippageBps / 10_000;
  let stop: number | null = null;
  if (body.stop_px != null) {
    const raw = Number(body.stop_px);
    if (!(Number.isFinite(raw) && raw > 0)) refuse("the stop must be a price");
    if (isBuy ? raw >= entry : raw <= entry) refuse(`a ${isBuy ? "long's" : "short's"} stop must be ${isBuy ? "below" : "above"} the entry`);
    stop = raw;
  }
  const lossPerCoin = stop == null ? null : Math.abs(entry - stop) + entry * entryFee + stop * (exitFee + slip);
  const value = Number(body.value);
  let risk: number | null = null;
  if (mode === "risk_pct_equity") {
    if (!(Number.isFinite(value) && value > 0 && value <= 100)) refuse("the risk must be between 0 and 100% of the equity");
    if (!(account.equityUsd > 0)) refuse("the account's equity is not known yet");
    risk = (account.equityUsd * value) / 100;
  } else if (mode === "risk_usd") {
    risk = value;
  }
  let rawSize: number;
  if (mode === "notional_usd") {
    if (!(Number.isFinite(value) && value > 0)) refuse("enter the notional");
    rawSize = value / entry;
  } else if (mode === "size") {
    if (!(Number.isFinite(value) && value > 0)) refuse("enter the size");
    rawSize = value;
  } else {
    if (!(risk != null && Number.isFinite(risk) && risk > 0)) refuse("enter the dollar amount you are willing to lose");
    if (lossPerCoin == null) refuse("set the stop-loss: the risk is measured to it");
    rawSize = (risk as number) / (lossPerCoin as number);
  }
  const size = floorLot(rawSize, market.szDecimals);
  if (!(size > 0)) refuse("that is less than one lot");
  const notional = size * entry;
  const warnings: string[] = [];
  if (notional < MIN_ORDER_USD) warnings.push(`$${notional.toFixed(2)} is below the $10 minimum order: the exchange refuses it`);
  const requiredMargin = notional / leverage;
  const marginOk = account.availableUsd >= 0 ? requiredMargin <= account.availableUsd + 1e-9 : null;
  if (marginOk === false) warnings.push(`needs $${requiredMargin.toFixed(2)} of margin at ${leverage}x, $${account.availableUsd.toFixed(2)} is free`);
  const estMaxLoss = lossPerCoin == null ? null : lossPerCoin * size;
  let reward: number | null = null;
  const tp = positive(body.tp_px);
  if (tp != null) {
    if (isBuy ? tp > entry : tp < entry) reward = (Math.abs(tp - entry) - entry * entryFee - tp * exitFee) * size;
    else warnings.push("the take-profit is on the losing side of the entry");
  }
  const rr = reward != null && estMaxLoss != null && estMaxLoss > 0 ? reward / estMaxLoss : null;
  // the stop about where an isolated position at this leverage would be liquidated
  if (stop != null && Math.abs(entry - stop) >= (entry / leverage) * 0.9) warnings.push(`the stop is about as far as the liquidation at ${leverage}x: lower the leverage`);
  return {
    size: wire(size, market.szDecimals),
    notional_usd: notional,
    required_margin_usd: requiredMargin,
    leverage,
    leverage_source: "paper",
    est_max_loss_usd: estMaxLoss,
    reward_usd: reward,
    rr,
    fees_usd: notional * (entryFee + exitFee),
    margin_ok: marginOk,
    warnings,
    entry_px: entry,
    entry_fee_bps: entryFee * 10_000,
    exit_fee_bps: exitFee * 10_000,
    // the sandbox reads no account: the base rates stand in
    fees_source: "base",
  };
}
