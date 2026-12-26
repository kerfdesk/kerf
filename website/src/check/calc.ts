// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The arithmetic of the /check page: what an account's own fills say of its fees, and what resting instead of taking would have cost.
// Pure: no DOM, no request. Basis points are the desk's own (`bpsOf` of ui/src/cost.ts, held to the Rust module by shared vectors).
//
// The saving is estimated only where the desk was measured: taker orders up to $50,000 in BTC, ETH and SOL perpetuals. For one such fill:
//
//   saving = the exchange fee it paid - the account's maker fee - what waiting gives back on the price
//
// `WAIT_BPS` is that last term: the price cost of an order that rests at the best price and follows it, less the price cost of a taker.
// Measured on the recorded order book of 2-11 December 2025 (37,440 orders, the rest taken after 90 s), not on live orders.

import { bpsOf } from "../../../ui/src/cost.ts";
import { MAX_ORDER_USD, MEASURED, WAIT_BPS } from "../measured.ts";
import type { Case } from "../measured.ts";

export const DAYS = 30;
export const DAY_MS = 86_400_000;
export { MAX_ORDER_USD, MEASURED, WAIT_BPS };
export type { Case };

/** One line of `userFills`, as far as the page reads it. */
export interface Fill {
  coin: string;
  px: string;
  sz: string;
  side: "B" | "A";
  time: number;
  crossed: boolean;
  fee: string;
  builderFee?: string;
  feeToken?: string;
  oid: number;
  tid: number;
}

export interface Result {
  fills: number;
  fromMs: number;
  toMs: number;
  volumeUsd: number;
  takerUsd: number;
  /** 0..1 */
  takerShare: number;
  /** everything paid, the builders' part inside it */
  feesUsd: number;
  builderUsd: number;
  feeBps: number;
  /** taker dollars the estimate covers, and the ones it does not */
  coveredUsd: number;
  uncoveredUsd: number;
  saving: Record<Case, { usd: number; bps: number }>;
}

const num = (text: string | undefined): number => {
  const value = Number(text ?? 0);
  return Number.isFinite(value) ? value : 0;
};
const DOLLARS = new Set(["USDC", "USDT0", "USDH", "USDE"]);

/** The fee of a fill in dollars: one charged in the token it bought is priced at the fill. */
function dollars(fill: Fill, amount: number): number {
  return !fill.feeToken || DOLLARS.has(fill.feeToken) ? amount : amount * num(fill.px);
}

/** Fills of overlapping pages once each. */
export function unique(fills: Fill[]): Fill[] {
  const seen = new Map<string, Fill>();
  for (const fill of fills) seen.set(`${fill.tid}:${fill.time}`, fill);
  return [...seen.values()].sort((a, b) => a.time - b.time);
}

/** `makerRate`: the account's maker fee as a fraction (`userFees.userAddRate`), negative for a rebate. Null without a fill. */
export function check(fills: Fill[], makerRate: number): Result | null {
  const usable = fills.filter((fill) => num(fill.px) > 0 && num(fill.sz) > 0);
  if (usable.length === 0) return null;
  const orders = new Map<number, number>();
  for (const fill of usable) if (fill.crossed) orders.set(fill.oid, (orders.get(fill.oid) ?? 0) + num(fill.px) * num(fill.sz));
  let volumeUsd = 0;
  let takerUsd = 0;
  let feesUsd = 0;
  let builderUsd = 0;
  let coveredUsd = 0;
  let overMakerUsd = 0;
  for (const fill of usable) {
    const usd = num(fill.px) * num(fill.sz);
    const fee = dollars(fill, num(fill.fee));
    const builder = dollars(fill, num(fill.builderFee));
    volumeUsd += usd;
    feesUsd += fee;
    builderUsd += builder;
    if (!fill.crossed) continue;
    takerUsd += usd;
    if (!(MEASURED as readonly string[]).includes(fill.coin) || (orders.get(fill.oid) ?? 0) > MAX_ORDER_USD) continue;
    coveredUsd += usd;
    overMakerUsd += fee - builder - usd * makerRate;
  }
  const saving = (wait: number) => {
    const usd = overMakerUsd - (coveredUsd * wait) / 10_000;
    return { usd, bps: bpsOf(usd, coveredUsd) ?? 0 };
  };
  return {
    fills: usable.length,
    fromMs: usable.reduce((least, fill) => Math.min(least, fill.time), Infinity),
    toMs: usable.reduce((most, fill) => Math.max(most, fill.time), 0),
    volumeUsd,
    takerUsd,
    takerShare: takerUsd / volumeUsd,
    feesUsd,
    builderUsd,
    feeBps: bpsOf(feesUsd, volumeUsd) ?? 0,
    coveredUsd,
    uncoveredUsd: takerUsd - coveredUsd,
    saving: { pessimistic: saving(WAIT_BPS.pessimistic), realistic: saving(WAIT_BPS.realistic), optimistic: saving(WAIT_BPS.optimistic) },
  };
}

export const isAddress = (text: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(text.trim());

export interface Group {
  id: string;
  label: string;
  fromUsd: number;
  toUsd: number;
  accounts: number;
  takerShare: number;
  feeBps: number;
}

/** The group of an account by its month's volume; none below the smallest. */
export const groupOf = (groups: readonly Group[], monthUsd: number): Group | null => groups.find((group) => monthUsd >= group.fromUsd && monthUsd < group.toUsd) ?? null;
