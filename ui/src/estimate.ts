// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What an order is expected to cost, how long it is expected to take and how sure that is, for the three ways the desk can
// send it: a taker order, a Smart Maker of a given urgency and a Passive TWAP (v1.3). Pure: no page, no store.
//
// The port of crates/hl-engines/src/estimate.rs and of the part of queue_model.rs it reads; both sides are held to
// crates/hl-engines/src/testdata/estimate-vectors.json (tests/estimate.test.mjs), the numbers of the model and of the
// urgencies included. Every figure is an estimate: `usd` is the middle outcome (half of such orders cost less), `p25Usd` and
// `p75Usd` its quartiles, `medianS` the time within which half are done, `chance` the chance of a complete fill the way it was
// meant within `withinS`.

import { bpsOf, costFeesUsd, costTotalUsd, estimate, type Rates } from "./cost.ts";
import type { Urgency } from "./deskShell.ts";

/** The queue model's four numbers (`Model::FITTED`). */
export interface Model {
  a: number;
  bh: number;
  be: number;
  bd: number;
}

export const MODEL: Model = { a: -0.08, bh: 1.22, be: 0.22, bd: 3.78 };

export const TAKER_DELAY_S = 0.3;
export const PASSIVE_WITHIN_S = 60;
export const MAKER_P25 = -0.15;
export const MAKER_P75 = 1.15;
export const TAKE_DRIFT = 0.8;
/** The Passive TWAP of the estimate when the form names no duration: five minutes. */
export const TWAP_DEFAULT_S = 300;
const QUARTILE = 0.6745;
const EXPECTED_MIN_S = 0.05;
const MEDIAN_MAX_S = 3600;

/** The numbers of an urgency the estimate reads (`Urgency::plan`). */
export interface Plan {
  urgency: Urgency;
  /** what is left is taken once the order has worked this long; null: never */
  takeAfterMs: number | null;
  /** ...or once the mid has moved this far away, in bps */
  takeAdverseBps: number | null;
  driftWeight: number | null;
  /** the order rests a tick inside the best price where the spread has room (the price of the exchange's Chase order) */
  inside: boolean;
  /** the order steps in front of the queue once its chance within 30 s is under this; 1 or more: in front from the start */
  stepInBelow: number | null;
}

export const PLANS: Readonly<Record<Urgency, Plan>> = {
  passive: { urgency: "passive", takeAfterMs: null, takeAdverseBps: null, driftWeight: null, inside: false, stepInBelow: null },
  normal: { urgency: "normal", takeAfterMs: 60_000, takeAdverseBps: null, driftWeight: null, inside: true, stepInBelow: null },
  urgent: { urgency: "urgent", takeAfterMs: 15_000, takeAdverseBps: 2, driftWeight: null, inside: false, stepInBelow: 1 },
  now: { urgency: "now", takeAfterMs: 0, takeAdverseBps: null, driftWeight: null, inside: false, stepInBelow: null },
};

/** The readings of a market's flow meter for the side an order would rest on (`/api/impact` → `flow`). */
export interface Flow {
  /** size resting at the best price of that side */
  ahead: number;
  /** size traded against that side per second */
  trade_rate: number;
  /** share of that level canceled per second */
  cancel_rate: number;
  /** how much the mid moves in a second, bps */
  vol_bps: number | null;
  /** moments a second at which anything trades against that side */
  event_rate: number | null;
}

export interface WayInputs {
  isBuy: boolean;
  /** coins */
  size: number;
  mid: number;
  /** the best price of the order's own side */
  makerPx: number;
  /** the average price a market order of the size pays */
  sweepPx: number;
  rates: Rates;
  flow: Flow | null;
  plan: Plan;
  /** the Smart Maker is a bot's task: KERF's fee rides on it (a person's carries none) */
  bot?: boolean;
  twapS: number;
}

export type WayKind = "taker" | "smart_maker" | "twap";

export interface Way {
  way: WayKind;
  usd: number;
  bps: number | null;
  feesUsd: number;
  priceUsd: number;
  p25Usd: number | null;
  p75Usd: number | null;
  medianS: number | null;
  chance: number | null;
  withinS: number | null;
}

export interface Ways {
  taker: Way;
  smartMaker: Way;
  twap: Way;
  cheapest: WayKind;
}

const positive = (x: number): boolean => Number.isFinite(x) && x > 0;

/** The share of a normal spread below `x` (Abramowitz and Stegun 7.1.26). */
export function normalBelow(x: number): number {
  const t = 1 / (1 + 0.3275911 * (Math.abs(x) / Math.SQRT2));
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** What a resting order pays on average past the best price it joined at, in moves of the mid a second, and the move assumed while it is not measured. */
export const PASSIVE_DRIFT = 1.2;
export const VOL_UNKNOWN_BPS = 1;

export function passiveDriftBps(volBps: number | null): number {
  return PASSIVE_DRIFT * (volBps != null && Number.isFinite(volBps) && volBps >= 0 ? volBps : VOL_UNKNOWN_BPS);
}

/** The chance that a market moving `volBps` a second has been `awayBps` or more against an order at some moment within `seconds`. */
export function movedAway(awayBps: number, volBps: number, seconds: number): number {
  if (!(awayBps > 0) || !(seconds > 0) || !(volBps > 0)) return 0;
  return Math.max(0, Math.min(1, 2 * (1 - normalBelow(awayBps / (volBps * Math.sqrt(seconds))))));
}

/** The time until `ahead` is gone and `own` has traded, at the tape's speeds. Infinite when nobody trades. */
export function expectedFillS(ahead: number, own: number, tradeRate: number, cancelRate: number): number {
  ahead = Math.max(ahead, 0);
  own = Math.max(own, 0);
  if (!(tradeRate > 0) || !Number.isFinite(tradeRate)) return Infinity;
  const front = cancelRate > 1e-9 && Number.isFinite(cancelRate) ? Math.log(1 + (cancelRate * ahead) / tradeRate) / cancelRate : ahead / tradeRate;
  return front + own / tradeRate;
}

/** The model's chance of a complete fill within `horizonS` for an order at the best price of its side. */
function modelChance(model: Model, horizonS: number, expectedS: number): number {
  if (!(horizonS > 0) || Number.isNaN(expectedS) || !Number.isFinite(expectedS)) return 0;
  const expected = Math.max(expectedS, EXPECTED_MIN_S);
  // at the best price nothing is behind: the model's term for the distance (`bd`) is zero
  const z = model.a + model.bh * Math.log(horizonS) - model.be * Math.log(expected);
  return 1 / (1 + Math.exp(-z));
}

function modelMedianS(model: Model, expectedS: number): number | null {
  const at = (t: number) => modelChance(model, t, expectedS);
  if (!Number.isFinite(expectedS) || at(MEDIAN_MAX_S) < 0.5) return null;
  let low = 0.1;
  let high = MEDIAN_MAX_S;
  if (at(low) >= 0.5) return low;
  for (let i = 0; i < 40; i++) {
    const mid = Math.sqrt(low * high);
    if (at(mid) >= 0.5) high = mid;
    else low = mid;
  }
  return high;
}

/** A fill is no likelier than a trade against the side: `1 - exp(-rate * horizon)`; 1 when the rate is not known. */
export function noTradeCap(eventRate: number | null, horizonS: number): number {
  if (eventRate == null) return 1;
  return Number.isFinite(eventRate) && eventRate >= 0 && horizonS > 0 ? 1 - Math.exp(-eventRate * horizonS) : 0;
}

function cappedChance(model: Model, horizonS: number, expectedS: number, eventRate: number | null): number {
  return Math.min(modelChance(model, horizonS, expectedS), noTradeCap(eventRate, horizonS));
}

function cappedMedianS(model: Model, expectedS: number, eventRate: number | null): number | null {
  const median = modelMedianS(model, expectedS);
  if (median == null) return null;
  let soonest = 0;
  if (eventRate != null) {
    if (!(Number.isFinite(eventRate) && eventRate > 0)) return null;
    soonest = Math.LN2 / eventRate;
  }
  const capped = Math.max(median, soonest);
  return capped <= MEDIAN_MAX_S ? capped : null;
}

/** The three ways for `inputs`. Null when a price or the size is not a positive number. */
export function ways(inputs: WayInputs, model: Model = MODEL): Ways | null {
  const { isBuy, size, mid, makerPx, sweepPx, rates, plan, twapS } = inputs;
  if (![size, mid, makerPx, sweepPx].every(positive)) return null;
  const notional = size * mid;
  const flow = inputs.flow && Number.isFinite(inputs.flow.ahead) && Number.isFinite(inputs.flow.trade_rate) ? inputs.flow : null;
  const vol = flow && flow.vol_bps != null && Number.isFinite(flow.vol_bps) && flow.vol_bps >= 0 ? flow.vol_bps : null;
  const moveUsd = (seconds: number): number | null => (vol == null ? null : ((notional * vol) / 10_000) * Math.sqrt(Math.max(seconds, 0)));
  const way = (kind: WayKind, usd: number, feesUsd: number): Way => ({ way: kind, usd, bps: bpsOf(usd, notional), feesUsd, priceUsd: usd - feesUsd, p25Usd: null, p75Usd: null, medianS: null, chance: null, withinS: null });

  // a taker order: now, whole, at the book's price
  const taking = estimate(isBuy, size, mid, sweepPx, "taker", rates);
  const takingUsd = costTotalUsd(taking);
  const move = moveUsd(TAKER_DELAY_S);
  const arrival = move == null ? null : QUARTILE * move;
  const taker: Way = { ...way("taker", takingUsd, costFeesUsd(taking)), p25Usd: arrival == null ? null : takingUsd - arrival, p75Usd: arrival == null ? null : takingUsd + arrival, medianS: 0, chance: 1, withinS: TAKER_DELAY_S };

  // a post-only order at the best price of its side
  const resting = estimate(isBuy, size, mid, makerPx, inputs.bot ? "algo" : "maker", rates);
  const total = costTotalUsd(resting);
  const deadline = plan.takeAfterMs == null ? null : plan.takeAfterMs / 1000;
  let smartMaker: Way;
  if (deadline === 0) {
    smartMaker = { ...taker, way: "smart_maker" };
  } else {
    const within = deadline ?? PASSIVE_WITHIN_S;
    const takes = plan.takeAfterMs != null || plan.takeAdverseBps != null || plan.driftWeight != null;
    const inFront = plan.stepInBelow != null && plan.stepInBelow >= 1;
    const queue = flow ? expectedFillS(inFront ? 0 : Math.max(flow.ahead, 0), size, flow.trade_rate, flow.cancel_rate) : null;
    const events = flow ? flow.event_rate : null;
    const median = queue == null ? null : cappedMedianS(model, queue, events);
    let chance: number | null = null;
    if (queue != null) {
      const filled = cappedChance(model, within, queue, events);
      const stays = plan.takeAdverseBps != null && vol != null ? 1 - movedAway(plan.takeAdverseBps, vol, Math.min(median ?? within, within)) : 1;
      chance = Math.max(0, Math.min(1, filled * stays));
    }
    const middleTime = median != null ? (takes ? Math.min(median, within) : median) : takes ? within : null;
    const spread = middleTime == null ? null : moveUsd(middleTime);
    const asMaker = (u: number): number | null => {
      if (spread == null) return null;
      const low = total + MAKER_P25 * spread;
      const high = total + MAKER_P75 * spread;
      if (u <= 0.25) return low;
      if (u <= 0.5) return low + ((total - low) * (u - 0.25)) / 0.25;
      return total + ((high - total) * (u - 0.5)) / 0.25;
    };
    let taken: ReturnType<typeof estimate> | null = null;
    if (takes) {
      const walk = vol == null ? null : TAKE_DRIFT * vol * Math.sqrt(within);
      const driftBps = plan.takeAdverseBps != null ? (walk == null ? plan.takeAdverseBps : Math.min(plan.takeAdverseBps, walk)) : (walk ?? 0);
      taken = estimate(isBuy, size, mid, sweepPx * (1 + ((isBuy ? 1 : -1) * driftBps) / 10_000), "taker", rates);
    }
    const takenUsd = taken ? costTotalUsd(taken) : null;
    const outcome = (v: number): { usd: number; byTaking: boolean } | null => {
      if (chance != null && takenUsd != null) {
        if (chance < v) return { usd: takenUsd, byTaking: true };
        const usd = asMaker(v / chance);
        return usd == null ? null : { usd: Math.min(usd, takenUsd), byTaking: false };
      }
      if (takenUsd != null) return null;
      const usd = asMaker(v);
      return usd == null ? null : { usd, byTaking: false };
    };
    const middle = outcome(0.5) ?? { usd: total, byTaking: false };
    const fees = middle.byTaking && taken ? costFeesUsd(taken) : costFeesUsd(resting);
    smartMaker = { ...way("smart_maker", middle.usd, fees), p25Usd: outcome(0.25)?.usd ?? null, p75Usd: outcome(0.75)?.usd ?? null, medianS: middle.byTaking ? within : middleTime, chance, withinS: within };
  }

  // a Passive TWAP: the average price over its duration
  const duration = positive(twapS) ? twapS : 0;
  const drift = moveUsd(duration / 3);
  const wander = drift == null ? null : QUARTILE * drift;
  const parts = estimate(isBuy, size, mid, makerPx, "algo", rates);
  // the average of many slices pays for the waiting, as the engine's `passive_drift_bps` has it
  const partsUsd = costTotalUsd(parts) + (notional * passiveDriftBps(vol)) / 10_000;
  const twap: Way = { ...way("twap", partsUsd, costFeesUsd(parts)), p25Usd: wander == null ? null : partsUsd - wander, p75Usd: wander == null ? null : partsUsd + wander, medianS: duration };

  let cheapest = taker;
  if (smartMaker.usd < cheapest.usd) cheapest = smartMaker;
  if (deadline == null && duration > 0 && twap.usd < cheapest.usd) cheapest = twap;
  return { taker, smartMaker, twap, cheapest: cheapest.way };
}
