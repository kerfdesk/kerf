// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The basket order form: the legs as typed, the dollars each would get, what the core would refuse
// before it is asked, and the request. No DOM and no React in here, so it is tested on its own
// (tests/basket.test.mjs).

// with its extension, so node --test loads these modules as they are
import { MIN_ORDER_USD } from "./order.ts";
import { parseFillRow } from "./chartMarkers.ts";
import type { BasketAnswer, BasketLegAnswer, Chase, ExecLog, Market } from "./types";

export const MIN_LEGS = 2;
export const MAX_LEGS = 6;
/** The IOC slippage the core uses when none is sent, bps. */
export const DEFAULT_SLIPPAGE_BPS = 50;
export const MAX_SLIPPAGE_BPS = 500;

/** One row of the form, as typed. */
export interface LegDraft {
  /** stays with the row while others are added and removed */
  key: number;
  /** a market's coin or name ("ETH", "HYPE/USDC", "@107") */
  market: string;
  isBuy: boolean;
  weight: string;
}

type Named = Pick<Market, "coin" | "name" | "kind">;

/** The market a row names: by its coin or its name, any case. `null` when it is none of them. */
export function resolveMarket(text: string, markets: readonly Named[]): Named | null {
  const wanted = text.trim().toLowerCase();
  if (!wanted) return null;
  return markets.find((m) => m.coin.toLowerCase() === wanted) ?? markets.find((m) => (m.name ?? "").toLowerCase() === wanted) ?? null;
}

/** The dollars each leg gets: the total split by weight, the same proportions the core uses. Empty when a weight is not above zero. */
export function basketSplit(weights: readonly number[], totalUsd: number): number[] {
  if (weights.length === 0 || !weights.every((w) => w > 0 && Number.isFinite(w)) || !(totalUsd > 0) || !Number.isFinite(totalUsd)) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => (totalUsd * w) / sum);
}

export interface LegPlan {
  key: number;
  coin: string | null;
  /** the market as it is shown: HYPE/USDC for the spot coin @107 */
  name: string;
  isBuy: boolean;
  weight: number | null;
  /** the leg's share of the total, USD; null while a weight or the total is not usable */
  usd: number | null;
  /** why the core would refuse the whole basket because of this leg */
  problem: string | null;
  /** the part of the row the problem is about */
  field: "market" | "weight" | "usd" | null;
}

export interface BasketPlan {
  legs: LegPlan[];
  /** the basket-wide reason, when there is one: the number of legs, the total, the slippage */
  problem: string | null;
  /** the first thing wrong anywhere, for the button's tooltip; null when the basket can be sent */
  blocked: string | null;
}

/** How many markets one side of the basket has, in words. */
export const marketsText = (n: number): string => `${n} ${n === 1 ? "market" : "markets"}`;

/** Everything the core checks before it sends anything, as far as the page can tell. */
export function planBasket(drafts: readonly LegDraft[], totalText: string, slippageText: string | null, markets: readonly Named[]): BasketPlan {
  const total = Number(totalText);
  const weights = drafts.map((d) => (d.weight.trim() === "" ? NaN : Number(d.weight)));
  const split = basketSplit(weights, total);
  const seen = new Map<string, number>();
  const legs = drafts.map((draft, i): LegPlan => {
    const market = resolveMarket(draft.market, markets);
    const label = market ? market.name || market.coin : draft.market.trim() || `row ${i + 1}`;
    const base = { key: draft.key, coin: market?.coin ?? null, name: label, isBuy: draft.isBuy, weight: weights[i] > 0 && Number.isFinite(weights[i]) ? weights[i] : null };
    const usd = split.length > 0 ? split[i] : null;
    let problem: string | null = null;
    let field: LegPlan["field"] = null;
    if (!draft.market.trim()) [problem, field] = ["pick a market", "market"];
    else if (!market) [problem, field] = [`${draft.market.trim()} is not a market on this network`, "market"];
    else if (seen.has(market.coin)) [problem, field] = [`${label} is in the basket twice`, "market"];
    else if (!(weights[i] > 0 && Number.isFinite(weights[i]))) [problem, field] = ["the weight is a number above zero", "weight"];
    else if (usd !== null && usd < MIN_ORDER_USD) [problem, field] = [`$${usd.toFixed(2)} of the basket is below the $${MIN_ORDER_USD} minimum order`, "usd"];
    if (market) seen.set(market.coin, i);
    return { ...base, usd, problem, field };
  });
  let problem: string | null = null;
  if (drafts.length < MIN_LEGS || drafts.length > MAX_LEGS) problem = `a basket has ${MIN_LEGS} to ${MAX_LEGS} legs`;
  else if (!(total > 0) || !Number.isFinite(total)) problem = "enter the basket's total in USD";
  else if (slippageText !== null) {
    const slip = Number(slippageText);
    if (slippageText.trim() === "" || !(slip >= 1 && slip <= MAX_SLIPPAGE_BPS)) problem = `the slippage cap is 1 to ${MAX_SLIPPAGE_BPS} bps`;
  }
  const legProblem = legs.find((leg) => leg.problem !== null);
  return { legs, problem, blocked: problem ?? (legProblem ? `${legProblem.name}: ${legProblem.problem}` : null) };
}

export interface BasketBody {
  legs: { coin: string; is_buy: boolean; weight: number }[];
  total_usd: number;
  maker: boolean;
  slippage_bps?: number;
}

/** The request of a plan that can be sent (see `planBasket`); `slippageText` is left out for a Smart Maker basket. */
export function basketBody(plan: BasketPlan, totalText: string, maker: boolean, slippageText: string): BasketBody {
  return {
    legs: plan.legs.map((leg) => ({ coin: leg.coin ?? "", is_buy: leg.isBuy, weight: leg.weight ?? 1 })),
    total_usd: Number(totalText),
    maker,
    ...(maker ? {} : { slippage_bps: Number(slippageText) }),
  };
}

/** The next free row key. */
export function nextKey(drafts: readonly LegDraft[]): number {
  return drafts.reduce((most, draft) => Math.max(most, draft.key), 0) + 1;
}

/** What a leg got so far: its size and its average price. */
export interface LegFill {
  sz: number;
  px: number;
}
/** An order at market fills at once or not at all; its trades may reach the log a moment later. */
export const FILL_WAIT_MS = 15_000;

/** The number of the newest row of the log: the fills of a basket come after the one it was sent at. */
export const newestRow = (log: readonly ExecLog[] | undefined): number => (log ?? []).reduce((most, row) => Math.max(most, row.seq ?? 0), 0);

/** What each leg at market got, by its coin: the fills of orders sent by hand on that market and side, after `since`, never more than the leg asked for. */
export function basketFills(answer: BasketAnswer, log: readonly ExecLog[] | undefined, since: number): Record<string, LegFill> {
  const got: Record<string, LegFill> = {};
  const rows = (log ?? []).filter((row) => row.fill && row.owner === "manual" && (row.seq ?? 0) > since).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  for (const leg of answer.legs) {
    if (leg.limit_px == null || leg.error) continue;
    const asked = Number(leg.size);
    let [sz, usd] = [0, 0];
    for (const row of rows) {
      const fill = row.coin === leg.coin ? parseFillRow(row) : null;
      if (!fill || fill.buy !== leg.is_buy || sz + fill.sz > asked * (1 + 1e-9)) continue;
      sz += fill.sz;
      usd += fill.sz * fill.px;
    }
    if (sz > 0) got[leg.coin] = { sz, px: usd / sz };
  }
  return got;
}

/** The line of a leg under its name: what it got and at which price, or what it waits for. `over`: nothing more of an order at market can come. */
export function legSays(leg: BasketLegAnswer, got: LegFill | undefined, chase: Pick<Chase, "filled_sz" | "total_sz" | "outcome" | "savings"> | undefined, over: boolean, price: (px: number) => string): string {
  if (leg.error) return leg.error;
  const asked = Number(leg.size);
  const size = (sz: number) => (sz >= asked * (1 - 1e-9) ? leg.size : `${Number(sz.toPrecision(12))} of ${leg.size}`);
  if (leg.limit_px != null) {
    if (got) return `${size(got.sz)} filled at ${price(got.px)}`;
    return over ? `${leg.size} · not filled, nothing within ${price(Number(leg.limit_px))}` : `${leg.size} · sent, no worse than ${price(Number(leg.limit_px))}`;
  }
  const name = `Smart Maker #${leg.id}`;
  if (!chase) return `${leg.size} · ${name}`;
  const filled = Number(chase.filled_sz);
  const at = chase.savings?.fill_vwap;
  if (!(filled > 0)) return `${leg.size} · ${name}, ${chase.outcome ? "ended with nothing filled" : "waiting for a fill"}`;
  return `${size(filled)} filled${at ? ` at ${price(at)}` : ""} · ${name}`;
}
