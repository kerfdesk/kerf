// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The savings estimate of the calculator: one pure function.
//
//   shifted         = volume * shiftedShare
//   saved           = shifted * (taker - maker - wait) / 10,000   (three cases of `wait`, see measured.ts)
//   third_party_fee = volume * thirdPartyBuilder / 10,000         (only against a third-party terminal)
//   net             = saved + third_party_fee
//
// `wait` is what a resting order gives back on the price against a taker, measured. A person's own resting order pays KERF nothing.
// All rates are in basis points of notional.

import { FEES } from "./config.ts";
import { WAIT_BPS } from "./measured.ts";
import type { Case } from "./measured.ts";

export type Baseline = "native" | "third_party";

export interface CalcRates {
  standard: { takerBps: number; makerBps: number };
  thirdPartyBuilderBps: number;
}

export interface CalcInput {
  /** Monthly traded notional, USD. */
  monthlyVolumeUsd: number;
  /** Share of that volume shifted from taker fills to resting orders, 0..1. */
  shiftedShare: number;
  /** What KERF is compared against. */
  baseline: Baseline;
}

export interface CalcResult {
  shiftedVolumeUsd: number;
  /** What a shifted dollar saves in each case, bps, and the dollars a month. */
  savedBps: Record<Case, number>;
  savedUsd: Record<Case, number>;
  /** The baseline terminal's builder fee that is no longer paid; 0 against the native baseline. */
  thirdPartyFeeUsd: number;
  netMonthlyUsd: Record<Case, number>;
  netAnnualUsd: Record<Case, number>;
}

const BPS = 10_000;

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

const each = (f: (c: Case) => number): Record<Case, number> => ({ pessimistic: f("pessimistic"), realistic: f("realistic"), optimistic: f("optimistic") });

export function estimateSavings(input: CalcInput, rates: CalcRates): CalcResult {
  const volume = Number.isFinite(input.monthlyVolumeUsd) ? Math.max(0, input.monthlyVolumeUsd) : 0;
  const share = Number.isFinite(input.shiftedShare) ? clamp(input.shiftedShare, 0, 1) : 0;

  const shiftedVolumeUsd = volume * share;
  const savedBps = each((c) => rates.standard.takerBps - rates.standard.makerBps - WAIT_BPS[c]);
  const savedUsd = each((c) => (shiftedVolumeUsd * savedBps[c]) / BPS);
  const thirdPartyFeeUsd = input.baseline === "third_party" ? (volume * rates.thirdPartyBuilderBps) / BPS : 0;
  const netMonthlyUsd = each((c) => savedUsd[c] + thirdPartyFeeUsd);

  return { shiftedVolumeUsd, savedBps, savedUsd, thirdPartyFeeUsd, netMonthlyUsd, netAnnualUsd: each((c) => netMonthlyUsd[c] * 12) };
}

/** What one order costs: Hyperliquid's fee, less what a referral code takes off it, and what the app adds. */
export function orderCost(order: { usd: number; exchangeBps: number; addedBps?: number; offPct?: number }): { exchangeUsd: number; addedUsd: number; totalUsd: number } {
  const exchangeUsd = ((order.usd * order.exchangeBps) / BPS) * (1 - (order.offPct ?? 0) / 100);
  const addedUsd = (order.usd * (order.addedBps ?? 0)) / BPS;
  return { exchangeUsd, addedUsd, totalUsd: exchangeUsd + addedUsd };
}

/** "$0", "$4.50" */
export const dollars = (value: number): string => (value === 0 ? "$0" : `$${value.toFixed(2)}`);

const { takerBps, makerBps, kerfBuilderBps } = FEES.markets.standard;
/** What a person or a bot sends, and which fees it meets; `atLeast`: it may be a market order too, which costs more. The same places as the first table of docs/fees.md. */
export const ORDER_TYPES: readonly { name: string; exchangeBps: number; kerfBps: number; atLeast?: true }[] = [
  { name: "Market orders, stops, closes", exchangeBps: takerBps, kerfBps: 0 },
  { name: "Limit orders", exchangeBps: makerBps, kerfBps: 0 },
  { name: "Smart Maker, ladder, iceberg", exchangeBps: makerBps, kerfBps: 0 },
  { name: "Your bot's own orders", exchangeBps: makerBps, kerfBps: 0, atLeast: true },
  { name: "An AI's order you confirm", exchangeBps: makerBps, kerfBps: 0, atLeast: true },
  { name: "Charts, review, replay, paper trading", exchangeBps: 0, kerfBps: 0 },
  { name: "Passive TWAP", exchangeBps: makerBps, kerfBps: kerfBuilderBps },
  { name: "Your bot asks KERF to fill its order", exchangeBps: makerBps, kerfBps: kerfBuilderBps },
];

// The volume slider is logarithmic: position 0..steps maps to min..max.

export function volumeFromSlider(pos: number, steps: number, minUsd: number, maxUsd: number): number {
  const t = clamp(pos / steps, 0, 1);
  const raw = minUsd * Math.pow(maxUsd / minUsd, t);
  // three significant figures, so the readout stays tidy
  const mag = Math.pow(10, Math.floor(Math.log10(raw)) - 2);
  return clamp(Math.round(raw / mag) * mag, minUsd, maxUsd);
}

export function sliderFromVolume(volumeUsd: number, steps: number, minUsd: number, maxUsd: number): number {
  const v = clamp(volumeUsd, minUsd, maxUsd);
  return Math.round((Math.log(v / minUsd) / Math.log(maxUsd / minUsd)) * steps);
}
