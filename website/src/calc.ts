// The savings estimate of the calculator: one pure function, no imports at run time.
//
// It models the fee-and-spread structure only:
//
//   shifted         = volume * shiftedShare
//   fee_saved       = shifted * (taker - maker) / 10,000
//   spread_saved    = shifted * assumedSpread * spreadCreditFraction / 10,000
//   kerf_fee        = volume * kerfBuilder / 10,000          (on the whole volume, shifted or not)
//   third_party_fee = volume * thirdPartyBuilder / 10,000    (only against a third-party terminal)
//   net             = fee_saved + spread_saved - kerf_fee + third_party_fee
//
// All rates are in basis points of notional. Nothing here knows about fill behaviour.

import type { MarketMix, MarketRates } from "./config";

export type Baseline = "native" | "third_party";

export interface CalcRates {
  markets: Record<MarketMix, MarketRates>;
  SPREAD_CREDIT_FRACTION: number;
  thirdPartyBuilderBps: number;
}

export interface CalcInput {
  /** Monthly traded notional, USD. */
  monthlyVolumeUsd: number;
  /** Share of that volume shifted from taker fills to passive maker fills, 0..1. */
  shiftedShare: number;
  marketMix: MarketMix;
  /** What KERF is compared against. */
  baseline: Baseline;
}

export interface CalcResult {
  shiftedVolumeUsd: number;
  feeSavedUsd: number;
  spreadSavedUsd: number;
  /** fee_saved + spread_saved */
  feeAndSpreadSavedUsd: number;
  kerfBuilderFeeUsd: number;
  /** The baseline terminal's builder fee that is no longer paid; 0 against the native baseline. */
  thirdPartyFeeUsd: number;
  netMonthlyUsd: number;
  netAnnualUsd: number;
  /** The net advantage in bps of the monthly volume (0 when the volume is 0). */
  netBps: number;
}

const BPS = 10_000;

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

export function estimateSavings(input: CalcInput, rates: CalcRates): CalcResult {
  const volume = Number.isFinite(input.monthlyVolumeUsd) ? Math.max(0, input.monthlyVolumeUsd) : 0;
  const share = Number.isFinite(input.shiftedShare) ? clamp(input.shiftedShare, 0, 1) : 0;
  const m = rates.markets[input.marketMix];

  const shiftedVolumeUsd = volume * share;
  const feeSavedUsd = (shiftedVolumeUsd * (m.takerBps - m.makerBps)) / BPS;
  const spreadSavedUsd = (shiftedVolumeUsd * m.assumedSpreadBps * rates.SPREAD_CREDIT_FRACTION) / BPS;
  const feeAndSpreadSavedUsd = feeSavedUsd + spreadSavedUsd;
  const kerfBuilderFeeUsd = (volume * m.kerfBuilderBps) / BPS;
  const thirdPartyFeeUsd = input.baseline === "third_party" ? (volume * rates.thirdPartyBuilderBps) / BPS : 0;
  const netMonthlyUsd = feeAndSpreadSavedUsd - kerfBuilderFeeUsd + thirdPartyFeeUsd;

  return {
    shiftedVolumeUsd,
    feeSavedUsd,
    spreadSavedUsd,
    feeAndSpreadSavedUsd,
    kerfBuilderFeeUsd,
    thirdPartyFeeUsd,
    netMonthlyUsd,
    netAnnualUsd: netMonthlyUsd * 12,
    netBps: volume > 0 ? (netMonthlyUsd / volume) * BPS : 0,
  };
}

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
