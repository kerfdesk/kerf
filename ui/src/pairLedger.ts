// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The money of one pair on its card: the price PnL of the spread, the funding booked to it, the
// fees by leg with the builder's part, the net, and the funding APR realized so far. No DOM and
// no React in here, so it is tested on its own (tests/pair-ledger.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtDuration, fmtSignedUsd, fmtUsd, rounded } from "./format.ts";
import type { Pair } from "./types";

const HOUR_MS = 3_600_000;
const YEAR_MS = 365 * 24 * HOUR_MS;

export interface PairLedger {
  /** price PnL of both legs, before fees and funding (`null` while a leg has no mid) */
  spreadUsd: number | null;
  /** positive received, negative paid */
  fundingUsd: number;
  payments: number;
  /** what the fills paid: leg A and leg B without the builder's part, then the builder's part */
  feesUsd: number;
  feesA: number;
  feesB: number;
  builderUsd: number;
  /** spread - fees + funding (`null` while a leg has no mid) */
  netUsd: number | null;
  /** from the first fill to now, or to the end for a finished pair */
  heldMs: number | null;
  /**
   * The funding booked over the time held, % a year of the funded leg's notional. Each payment
   * is a whole hour of funding on the position held at its settlement, so the time counts at
   * least an hour per payment: a pair opened ten minutes before its first one reads its rate,
   * not six times it.
   */
  realizedAprPct: number | null;
}

const finite = (value: number | null | undefined): number => (value != null && Number.isFinite(value) ? value : 0);

/** The pair's numbers. A core that books no funding (an older one) reads as no funding. */
export function pairLedger(pair: Pair, now: number): PairLedger {
  const builderA = finite(pair.leg_a.builder_fees_usd);
  const builderB = finite(pair.leg_b.builder_fees_usd);
  const feesUsd = finite(pair.leg_a.fees_usd) + finite(pair.leg_b.fees_usd);
  const fundingUsd = finite(pair.funding_usd);
  const pnl = pair.pnl_usd != null && Number.isFinite(pair.pnl_usd) ? pair.pnl_usd : null;
  const held = pair.held_since_ms != null ? Math.max(0, (pair.finished_ms ?? now) - pair.held_since_ms) : null;
  // a carry is paid on its perp leg; a spread on both, quoted on leg A like its funding APR
  const legNotional = pair.config.kind === "carry" ? finite(pair.leg_b.opened_usd) : finite(pair.leg_a.opened_usd);
  const notional = legNotional > 0 ? legNotional : pair.config.usd_per_leg;
  const payments = pair.funding_payments ?? 0;
  const span = held == null ? null : Math.max(held, payments * HOUR_MS);
  const realizedAprPct = payments > 0 && span != null && span > 0 && notional > 0 ? (fundingUsd / notional) * (YEAR_MS / span) * 100 : null;
  return {
    // the PnL is net of the fees: what the fees took is added back for the price alone
    spreadUsd: pnl == null ? null : pnl + feesUsd,
    fundingUsd,
    payments,
    feesUsd,
    feesA: finite(pair.leg_a.fees_usd) - builderA,
    feesB: finite(pair.leg_b.fees_usd) - builderB,
    builderUsd: builderA + builderB,
    // the core's own net when it sends one (an older core sends none)
    netUsd: pair.net_pnl_usd != null && Number.isFinite(pair.net_pnl_usd) ? pair.net_pnl_usd : pnl == null ? null : pnl + fundingUsd,
    heldMs: held,
    realizedAprPct,
  };
}

/** Signed dollars for a cell: four decimals under $1 (a payment of a tenth of a cent is not $0.00). */
export function ledgerMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  return fmtSignedUsd(value, Math.abs(value) < 1 ? 4 : 2);
}

function cost(value: number): string {
  return fmtUsd(value, Math.abs(value) < 1 ? 4 : 2);
}

export interface LedgerCells {
  spread: string;
  funding: string;
  fees: string;
  net: string;
  /** the fees by leg: "spot $0.0400 + perp $0.0700 + builder $0.0100" */
  split: string;
  /** "+8.1% APR, 3 payments", or why there is none yet */
  realized: string;
  fundingTitle: string;
  realizedTitle: string;
}

/** The ledger as the card writes it; `carry` names the legs spot and perp, a spread's A and B. */
export function ledgerCells(ledger: PairLedger, carry: boolean, aprNowPct?: number | null): LedgerCells {
  const [a, b] = carry ? ["spot", "perp"] : ["A", "B"];
  const now = aprNowPct == null || !Number.isFinite(aprNowPct) ? "" : `; the current rate pays ${rounded(aprNowPct, 1) >= 0 ? "+" : ""}${rounded(aprNowPct, 1).toFixed(1)}% APR`;
  const payments = ledger.payments === 1 ? "1 payment" : `${ledger.payments} payments`;
  let realized = "no payment yet";
  if (ledger.realizedAprPct != null) {
    const r = rounded(ledger.realizedAprPct, 1);
    realized = `${r >= 0 ? "+" : ""}${r.toFixed(1)}% APR, ${payments}`;
  } else if (ledger.payments > 0) {
    realized = "time held not known";
  }
  const held = ledger.heldMs == null ? "" : ` over ${fmtDuration(ledger.heldMs)} held (at least an hour per payment)`;
  return {
    spread: ledgerMoney(ledger.spreadUsd),
    funding: ledgerMoney(ledger.fundingUsd),
    fees: cost(ledger.feesUsd),
    net: ledgerMoney(ledger.netUsd),
    split: `${a} ${cost(ledger.feesA)} + ${b} ${cost(ledger.feesB)} + builder ${cost(ledger.builderUsd)}`,
    realized,
    fundingTitle: `funding payments booked to the pair (${payments}): positive received, negative paid. It is not part of the PnL that TP / SL watch.`,
    realizedTitle: `funding actually booked${held}, a year's worth, on the funded leg's notional${now}`,
  };
}
