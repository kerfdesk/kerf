// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The venue advisor of the sandbox's simulated core: one contract listed by several HIP-3
// deployers, each with its own book, fees and funding. For one order it compares the listings and
// says whether another is cheaper (`/api/venues`), and it splits the size between the best of them
// (the Smart Maker's and the Passive TWAP's "Split across valid deployers"). A port of
// crates/hl-engines/src/venue.rs, on the simulated books. No DOM, erasable TypeScript only.

/** Listings further apart than this (2%) are not the same contract. */
export const SAME_UNIT_BAND = 0.02;
/** An alternative is suggested only if it saves at least this much, in bps. */
export const MIN_ADVICE_BPS = 1.5;
export const MAX_SPLIT_VENUES = 3;
/** A leg of a split gets at least this much (the exchange minimum is $10; the margin covers lot rounding). */
export const MIN_LEG_USD = 12;
/** Each bp a venue costs more than the cheapest takes this share off its weight. */
const COST_WEIGHT_PER_BP = 0.1;
const MIN_COST_WEIGHT = 0.1;
/** An alternative with less than this resting near the mid is not suggested. */
const MIN_ALT_DEPTH_USD = 250;

/** One listing as seen right now. Fees and funding are fractions, the funding hourly. */
export interface VenueQuote {
  coin: string;
  bid: number;
  ask: number;
  /** USD resting within 10 bps of the mid, both sides */
  depthUsd: number;
  /** average price of taking the whole size now; null when there is nothing to take */
  sweepPx: number | null;
  sweepComplete: boolean;
  makerFee: number;
  takerFee: number;
  builderFee: number;
  funding: number;
  growthMode: boolean;
  isolatedOnly: boolean;
}

export interface VenueCost {
  price_bps: number;
  fee_bps: number;
  funding_bps: number;
  total_bps: number;
}

export interface VenueRow {
  coin: string;
  current: boolean;
  cost: VenueCost;
  depth_usd: number;
  spread_bps: number;
  growth_mode: boolean;
  isolated_only: boolean;
}

export interface VenueAdvice {
  coin: string;
  saves_bps: number;
  saves_usd: number;
  isolated_only: boolean;
  growth_mode: boolean;
  price_bps: number;
  fee_bps: number;
  funding_bps: number;
  label: string;
}

/** One venue of a route and its share of the order, 0 to 1 (the shares of a route add up to 1). */
export interface RouteLeg {
  coin: string;
  weight: number;
}

const mid = (quote: VenueQuote): number => (quote.bid + quote.ask) / 2;
const spreadBps = (quote: VenueQuote): number => ((quote.ask - quote.bid) / mid(quote)) * 10_000;

/** Whether two prices can be the same contract. */
export function sameUnit(a: number, b: number): boolean {
  if (!(a > 0 && b > 0 && Number.isFinite(a) && Number.isFinite(b))) return false;
  const ratio = a / b;
  return Math.max(ratio, 1 / ratio) - 1 <= SAME_UNIT_BAND;
}

/** "$48", "$1.2k", "$100k", "$2.5M". */
export function shortUsd(usd: number): string {
  const trim = (value: number, unit: string) => `$${value.toFixed(1).replace(/0+$/, "").replace(/\.$/, "")}${unit}`;
  const abs = Math.abs(usd);
  if (abs >= 1e6) return trim(usd / 1e6, "M");
  if (abs >= 1e3) return trim(usd / 1e3, "k");
  if (abs >= 100) return `$${usd.toFixed(0)}`;
  return trim(usd, "");
}

/** The market the order is for plus the other listings of the same contract that can be traded now. */
export class VenueSet {
  readonly mismatched: number;
  private readonly isBuy: boolean;
  private readonly usd: number;
  private readonly primary: VenueQuote;
  private readonly others: VenueQuote[] = [];
  /** the order takes: a market order */
  private readonly taker: boolean;

  constructor(isBuy: boolean, usd: number, primary: VenueQuote, candidates: VenueQuote[], taker = false) {
    this.isBuy = isBuy;
    this.taker = taker;
    this.usd = usd;
    this.primary = primary;
    const reference = mid(primary);
    let mismatched = 0;
    for (const quote of candidates) {
      if (quote.coin === primary.coin || this.others.some((other) => other.coin === quote.coin)) continue;
      if (sameUnit(reference, mid(quote))) this.others.push(quote);
      else mismatched += 1;
    }
    this.mismatched = mismatched;
  }

  /** Enough near the mid to matter next to the current venue, and a spread that is not a gap. */
  private liquid(quote: VenueQuote): boolean {
    const need = Math.max(Math.min(this.usd, this.primary.depthUsd) * 0.5, MIN_ALT_DEPTH_USD);
    return (!this.taker || quote.sweepComplete) && quote.depthUsd >= need && spreadBps(quote) <= Math.max(spreadBps(this.primary) * 2, 5);
  }

  /** Cost of the entry on one venue, passive or a market order's, in bps of the market the order is for: lower is better. */
  private cost(quote: VenueQuote): VenueCost {
    const reference = mid(this.primary);
    const bid = (quote.bid - this.primary.bid) / reference;
    const ask = (quote.ask - this.primary.ask) / reference;
    const paid = ((quote.sweepPx ?? (this.isBuy ? quote.ask : quote.bid)) - reference) / reference;
    const price = (this.taker ? (this.isBuy ? paid : -paid) : this.isBuy ? Math.max(bid, ask) : Math.max(-bid, -ask)) * 10_000;
    const fee = ((this.taker ? quote.takerFee : quote.makerFee) + quote.builderFee) * 10_000;
    const funding = (this.isBuy ? quote.funding : -quote.funding) * 10_000;
    return { price_bps: price, fee_bps: fee, funding_bps: funding, total_bps: price + fee + funding };
  }

  /** Venues a split could use, the current one included. */
  validVenues(): number {
    return 1 + this.others.filter((quote) => this.liquid(quote)).length;
  }

  rows(): VenueRow[] {
    return [this.primary, ...this.others].map((quote) => ({
      coin: quote.coin,
      current: quote.coin === this.primary.coin,
      cost: this.cost(quote),
      depth_usd: quote.depthUsd,
      spread_bps: spreadBps(quote),
      growth_mode: quote.growthMode,
      isolated_only: quote.isolatedOnly,
    }));
  }

  /** The cheapest liquid alternative, if it beats the current venue by `MIN_ADVICE_BPS`. */
  advise(): VenueAdvice | null {
    const here = this.cost(this.primary);
    let best: { quote: VenueQuote; cost: VenueCost } | null = null;
    for (const quote of this.others) {
      if (!this.liquid(quote)) continue;
      const cost = this.cost(quote);
      if (best === null || cost.total_bps < best.cost.total_bps) best = { quote, cost };
    }
    if (best === null) return null;
    const savesBps = here.total_bps - best.cost.total_bps;
    if (!(savesBps >= MIN_ADVICE_BPS)) return null;
    const savesUsd = (savesBps / 10_000) * this.usd;
    return {
      coin: best.quote.coin,
      saves_bps: savesBps,
      saves_usd: savesUsd,
      isolated_only: best.quote.isolatedOnly,
      growth_mode: best.quote.growthMode,
      price_bps: here.price_bps - best.cost.price_bps,
      fee_bps: here.fee_bps - best.cost.fee_bps,
      funding_bps: here.funding_bps - best.cost.funding_bps,
      label: `Better venue: ${best.quote.coin} saves +${savesBps.toFixed(1)} bps (${shortUsd(savesUsd)} on ${shortUsd(this.usd)})`,
    };
  }

  /**
   * Splits the order between up to three liquid venues, by depth near the mid and cost. A share
   * below `MIN_LEG_USD` goes to the larger legs; an order too small to split, or with no liquid
   * alternative, stays on one venue (one leg).
   */
  route(): RouteLeg[] {
    const liquid = [this.primary, ...this.others.filter((quote) => this.liquid(quote))];
    const cheapest = Math.min(...liquid.map((quote) => this.cost(quote).total_bps));
    let weighted = liquid
      .map((quote) => {
        const dearer = Math.max(this.cost(quote).total_bps - cheapest, 0);
        return { quote, weight: Math.max(quote.depthUsd, 0) * Math.max(1 - dearer * COST_WEIGHT_PER_BP, MIN_COST_WEIGHT) };
      })
      .filter((entry) => entry.weight > 0 && Number.isFinite(entry.weight))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, MAX_SPLIT_VENUES);
    // the smallest share goes while it is below the minimum
    while (weighted.length > 1) {
      const sum = weighted.reduce((total, entry) => total + entry.weight, 0);
      if ((this.usd * weighted[weighted.length - 1].weight) / sum >= MIN_LEG_USD) break;
      weighted = weighted.slice(0, -1);
    }
    if (weighted.length < 2) return [{ coin: weighted[0]?.quote.coin ?? this.primary.coin, weight: 1 }];
    // the market the order is for comes first when it is part of the split
    weighted.sort((a, b) => Number(a.quote.coin !== this.primary.coin) - Number(b.quote.coin !== this.primary.coin));
    const sum = weighted.reduce((total, entry) => total + entry.weight, 0);
    return weighted.map((entry) => ({ coin: entry.quote.coin, weight: entry.weight / sum }));
  }

  isSplit(): boolean {
    return this.route().length > 1;
  }
}
