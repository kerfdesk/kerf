// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's Execution Leak Audit answer (`GET /api/analytics/tca`), computed from the simulator's
// own fills, funding payments and markouts, so the numbers move with what the visitor does and agree
// with the sandbox's ANALYTICS answer for the same range (same fills, same volume, same fees).
//
// The shape and the sign convention are the contract's (CONTRACT-A.md, section 3): every cost is
// positive when money was lost and negative when it was gained, a number the journal does not have is
// `null`, never a made-up zero. What the simulator keeps and the audit needs beyond a fill record - the
// mid at the moment of the fill, the trigger of a stop that fired - is noted here, next to the record,
// by two one-line hooks in sim.ts (`tcaNote`, `tcaStop`).
//
// Definitions, as the contract gives them:
// - maker saved: what EVERY maker fill (whatever order made it) would have paid at the taker rate, minus what it paid the
//   exchange (`makerFeeSaving`, the twin of `tca::maker_fee_saving` in the core), added up by `FeeSavings`; the session's figure
//   is the running sum the sandbox keeps as it books each fill (`bookFeeSavings`), the header's SESSION FEE SAVINGS;
// - VIP saved: KERF's builder fee at the Standard tier minus the fee charged (the sandbox charges the Standard one);
// - taker only: the fees if every fill had been a taker fill at the Standard tier;
// - adverse: the markout of the maker fills at +5 s and +30 s, signed as a cost, in bps of the volume of the fills measured;
// - slippage: a taker fill against the mid at the moment of the fill (the sandbox sends and fills in one tick);
// - stop overrun: the fill of a stop-loss against its trigger price (an exchange stop is not counted as slippage too).

import type { JournalRange } from "../types";
import { rangeOf } from "./analytics.ts";

/** What the audit reads of a fill record of the simulator. */
export interface TcaFillRec {
  t: number;
  coin: string;
  isBuy: boolean;
  px: number;
  sz: number;
  usd: number;
  liquidity: "maker" | "taker";
  /** the exchange's and the builder's fee together */
  fee: number;
  builder: number;
  /** the markouts in bps, positive when the mid moved in the fill's favour; null until measured */
  m5: number | null;
  m30: number | null;
}

/** What the audit reads of a market. */
export interface TcaMarket {
  spot: boolean;
  takerBps: number;
  makerBps: number;
  /** the builder fee of the Standard tier on this market */
  builderBps: number;
}

export interface TcaSource {
  fills: TcaFillRec[];
  fundings: { t: number; usdc: number }[];
  /** what the desk knows of a market; `null` for one it does not know */
  market: (coin: string) => TcaMarket | null;
  /** when the session began, and now (simulated clock) */
  from_ms: number;
  to_ms: number;
  /** the running figure of the session's fee savings: the audit of the session carries it instead of adding the fills up again */
  session_fee_savings?: FeeSavings;
}

// the fee savings: one function for a fill, one sum

/** What one fill saved by being a maker fill instead of a taker fill. */
export type FillSaving = { kind: "taker" } | { kind: "saved"; usd: number } | { kind: "unpriced" };

/**
 * THE definition (the twin of `tca::maker_fee_saving`): what a maker fill would have cost at the exchange's taker rate on
 * its market (and no builder fee: a taker order carries no builder code), minus everything it paid, KERF's fee included. A taker fill saved
 * nothing; a maker fill with no market or no fee cannot be priced (never counted as zero).
 */
export function makerFeeSaving(maker: boolean, notionalUsd: number, takerRate: number | null, fee: number | null, builder: number | null): FillSaving {
  if (!maker) return { kind: "taker" };
  if (takerRate === null || fee === null) return { kind: "unpriced" };
  // `fee` is everything the fill paid, the builder's share inside (`builder` is that share, kept for the callers that show it)
  void builder;
  const usd = notionalUsd * takerRate - fee;
  return Number.isFinite(usd) ? { kind: "saved", usd } : { kind: "unpriced" };
}

/** The sum of `makerFeeSaving` over a set of fills. */
export interface FeeSavings {
  usd: number;
  priced: number;
  unpriced: number;
}

export function newFeeSavings(): FeeSavings {
  return { usd: 0, priced: 0, unpriced: 0 };
}

export function addSaving(into: FeeSavings, saving: FillSaving): void {
  if (saving.kind === "saved") {
    into.usd += saving.usd;
    into.priced += 1;
  } else if (saving.kind === "unpriced") {
    into.unpriced += 1;
  }
}

/** The figure on screen: exactly 0 while there is no maker fill, `null` when there are some and none can be priced. */
export function feeSavingsValue(of: FeeSavings): number | null {
  return of.priced > 0 || of.unpriced === 0 ? of.usd : null;
}

/** Adds a fill the sandbox has just booked to the session's running figure. */
export function bookFeeSavings(into: FeeSavings, fill: Pick<TcaFillRec, "liquidity" | "usd" | "fee" | "builder">, market: TcaMarket | null): void {
  addSaving(into, makerFeeSaving(fill.liquidity === "maker", fill.usd, market ? market.takerBps / 10_000 : null, fill.fee, fill.builder));
}

interface Note {
  /** the book mid when the fill was booked */
  mid: number;
  /** half the spread of the book then, in bps of the mid: the spread's part of a fill's price against the mid (the core's `spread_bps`) */
  halfSpreadBps?: number;
  /** a stop-loss that fired: its trigger price */
  stopTrigger?: number;
}

const notes = new WeakMap<object, Note>();

/** Remembers the book mid at the moment a fill was booked. */
export function tcaNote(fill: object, mid: number, halfSpreadBps?: number) {
  notes.set(fill, { mid, halfSpreadBps });
}

/** What was remembered of a fill: the mid of its booking, and its stop's trigger when it is the fill of a stop-loss. */
export function tcaNoteOf(fill: object): { mid: number; halfSpreadBps?: number; stopTrigger?: number } | undefined {
  return notes.get(fill);
}

/** Remembers that a fill is the fill of an exchange stop: what it is measured against is its trigger. A take-profit is not a stop. */
export function tcaStop(fill: object, trigger: number, kind: "sl" | "tp") {
  const note = notes.get(fill);
  if (note && kind === "sl") note.stopTrigger = trigger;
}

const BPS = 10_000;

interface Cost {
  /** dollars, positive = lost */
  usd: number;
  /** the volume the cost is measured over */
  volume: number;
  count: number;
}

const none = (): Cost => ({ usd: 0, volume: 0, count: 0 });

function costOf(cost: Cost): { usd: number | null; bps: number | null } {
  return cost.count === 0 ? { usd: null, bps: null } : { usd: cost.usd, bps: cost.volume > 0 ? (cost.usd / cost.volume) * BPS : null };
}

/** The audit of a range (any other word falls back to the session, as the ANALYTICS answer does). */
export function tcaOf(source: TcaSource, rangeText: string | null | undefined) {
  const range: JournalRange = rangeOf(rangeText) ?? "session";
  const from = source.from_ms;
  const to = source.to_ms;
  const fills = source.fills.filter((fill) => fill.t >= from && fill.t <= to);
  const fundings = source.fundings.filter((payment) => payment.t >= from && payment.t <= to);

  let volume = 0;
  let paid = 0;
  let builderPaid = 0;
  let makerVolume = 0;
  let takerVolume = 0;
  let makerFills = 0;
  const makerSaved = newFeeSavings();
  let vipSaved = 0;
  let takerOnly = 0;
  const m5 = none();
  const m30 = none();
  const slip = none();
  const stop = none();
  for (const fill of fills) {
    const market = source.market(fill.coin);
    volume += fill.usd;
    paid += fill.fee;
    builderPaid += fill.builder;
    bookFeeSavings(makerSaved, fill, market);
    if (market) {
      // a spot buy pays its fee in the token it buys, and no builder fee
      const standardBuilder = market.spot && fill.isBuy ? 0 : (fill.usd * market.builderBps) / BPS;
      // a taker pays the exchange alone; the discount of a tier is on the fills whose order carried the code
      takerOnly += (fill.usd * market.takerBps) / BPS;
      if (fill.builder > 0) vipSaved += Math.max(0, standardBuilder - fill.builder);
    }
    if (fill.liquidity === "maker") {
      makerVolume += fill.usd;
      makerFills += 1;
      for (const [cost, markout] of [[m5, fill.m5], [m30, fill.m30]] as const) {
        if (markout === null) continue;
        cost.usd -= (markout / BPS) * fill.usd;
        cost.volume += fill.usd;
        cost.count += 1;
      }
      continue;
    }
    takerVolume += fill.usd;
    const note = notes.get(fill);
    if (!note) continue;
    const sign = fill.isBuy ? 1 : -1;
    if (note.stopTrigger !== undefined) {
      stop.usd += sign * (fill.px - note.stopTrigger) * fill.sz;
      stop.volume += fill.usd;
      stop.count += 1;
    } else {
      slip.usd += sign * (fill.px - note.mid) * fill.sz;
      slip.volume += fill.usd;
      slip.count += 1;
    }
  }
  const net = fundings.reduce((sum, payment) => sum + payment.usdc, 0);
  const funding = {
    net_usd: net,
    paid_usd: fundings.reduce((sum, payment) => sum + Math.max(0, -payment.usdc), 0),
    received_usd: fundings.reduce((sum, payment) => sum + Math.max(0, payment.usdc), 0),
    // a cost: positive when more was paid than received
    cost_bps: volume > 0 ? (-net / volume) * BPS : null,
  };
  const adverse5 = costOf(m5);
  const adverse30 = costOf(m30);
  const slippage = costOf(slip);
  const overrun = costOf(stop);
  const feesBps = volume > 0 ? (paid / volume) * BPS : null;
  // the session's audit wears the running figure the sandbox keeps (the header's), any other range what its fills add up to
  const saved = range === "session" && source.session_fee_savings ? source.session_fee_savings : makerSaved;
  const answer = {
    range,
    from_ms: from,
    to_ms: to,
    fills: fills.length,
    volume_usd: volume,
    fees: {
      paid_usd: paid,
      paid_bps: feesBps,
      maker_volume_usd: makerVolume,
      taker_volume_usd: takerVolume,
      maker_pct: volume > 0 ? (makerVolume / volume) * 100 : null,
      maker_saved_usd: feeSavingsValue(saved),
      maker_unpriced_fills: saved.unpriced,
      vip_saved_usd: vipSaved,
      builder_paid_usd: builderPaid,
      taker_only_usd: takerOnly,
    },
    adverse: {
      maker_fills: makerFills,
      measured_5s: m5.count,
      measured_30s: m30.count,
      cost_5s_usd: adverse5.usd,
      cost_5s_bps: adverse5.bps,
      cost_30s_usd: adverse30.usd,
      cost_30s_bps: adverse30.bps,
    },
    funding,
    slippage: {
      taker_fills: slip.count,
      slippage_usd: slippage.usd,
      slippage_bps: slippage.bps,
      stops: stop.count,
      stop_overrun_usd: overrun.usd,
      stop_overrun_bps: overrun.bps,
    },
    main_leak: mainLeak(fills.length, [
      ["fees", paid, feesBps],
      ["adverse", adverse30.usd, adverse30.bps],
      ["funding", -net, funding.cost_bps],
      ["slippage", slippage.usd, slippage.bps],
      ["stop_overrun", overrun.usd, overrun.bps],
    ]),
  };
  return answer;
}

/** The largest positive cost, the first of equals; "none" when nothing is positive or there are no fills. */
function mainLeak(fills: number, costs: [string, number | null, number | null][]) {
  let best: { key: string; usd: number; bps: number | null } | null = null;
  for (const [key, usd, bps] of costs) {
    if (usd !== null && usd > 0 && (!best || usd > best.usd)) best = { key, usd, bps };
  }
  return fills === 0 || !best ? { key: "none", usd: null, bps: null } : best;
}
