import assert from "node:assert/strict";
import { test } from "node:test";
import { ledgerCells, ledgerMoney, pairLedger } from "../src/pairLedger.ts";

const HOUR = 3_600_000;
const T0 = 1_795_800_000_000;

const leg = (extra = {}) => ({ coin: "HYPE", position: "0", target_sz: "2.5", entry_px: null, mid: 40, pnl_usd: 0, fees_usd: 0, ...extra });

/** A carry of $100 a leg: spot fees 0.04 (no builder on the buy), perp fees 0.07 of which 0.01 builder. */
const carry = (extra = {}) => ({
  id: 3,
  config: { kind: "carry", leg_a: "@107", leg_b: "HYPE", long_spread: true, usd_per_leg: 100, beta: 1 },
  state: "open",
  leg_a: leg({ coin: "@107", fees_usd: 0.04, builder_fees_usd: 0, opened_usd: 99.98 }),
  leg_b: leg({ fees_usd: 0.07, builder_fees_usd: 0.01, funding_usd: 0.25, opened_usd: 100.05 }),
  // price PnL of +0.15 less the 0.11 of fees
  pnl_usd: 0.04,
  funding_usd: 0.25,
  funding_payments: 10,
  last_funding_ms: T0 + 10 * HOUR,
  held_since_ms: T0,
  finished_ms: null,
  ...extra,
});

test("the card's money: spread before fees, funding apart, net = spread - fees + funding", () => {
  const ledger = pairLedger(carry(), T0 + 10 * HOUR);
  assert.ok(Math.abs(ledger.spreadUsd - 0.15) < 1e-12);
  assert.equal(ledger.fundingUsd, 0.25);
  assert.ok(Math.abs(ledger.feesUsd - 0.11) < 1e-12);
  assert.ok(Math.abs(ledger.feesA - 0.04) < 1e-12 && Math.abs(ledger.feesB - 0.06) < 1e-12 && Math.abs(ledger.builderUsd - 0.01) < 1e-12);
  assert.ok(Math.abs(ledger.netUsd - (ledger.spreadUsd - ledger.feesUsd + ledger.fundingUsd)) < 1e-12);
  assert.ok(Math.abs(ledger.netUsd - 0.29) < 1e-12);
  assert.equal(ledger.payments, 10);
  assert.equal(ledger.heldMs, 10 * HOUR);
});

test("realized APR: the funding booked over the time held on the perp leg's notional", () => {
  const ledger = pairLedger(carry(), T0 + 10 * HOUR);
  // $0.25 in 10 h on $100.05: 876 periods of 10 h a year
  const want = (0.25 / 100.05) * 876 * 100;
  assert.ok(Math.abs(ledger.realizedAprPct - want) < 1e-9, `${ledger.realizedAprPct}`);
  const cells = ledgerCells(ledger, true, 10.96);
  assert.equal(cells.realized, `+${want.toFixed(1)}% APR, 10 payments`);
  assert.match(cells.realizedTitle, /over 10h 0m held .*current rate pays \+11\.0% APR/);
  // a finished pair keeps its numbers: held up to its end, not to now
  const done = pairLedger(carry({ state: "closed", finished_ms: T0 + 5 * HOUR, funding_payments: 5 }), T0 + 50 * HOUR);
  assert.equal(done.heldMs, 5 * HOUR);
  assert.ok(Math.abs(done.realizedAprPct - 2 * want) < 1e-9);
  // paying funding reads negative
  const paying = pairLedger(carry({ funding_usd: -0.05 }), T0 + 10 * HOUR);
  assert.ok(paying.realizedAprPct < 0);
  assert.match(ledgerCells(paying, true).realized, /^-\d+\.\d% APR, 10 payments$/);
});

test("each payment counts at least its hour: a pair opened just before one reads the rate", () => {
  // opened ten minutes before the hour: one payment of a whole hour, 0.00125 on $100.05
  const early = pairLedger(carry({ funding_payments: 1, funding_usd: 0.00125 }), T0 + 10 * 60_000);
  assert.ok(Math.abs(early.realizedAprPct - (0.00125 / 100.05) * 8760 * 100) < 1e-9, `${early.realizedAprPct}`);
  assert.equal(ledgerCells(early, true).realized, "+10.9% APR, 1 payment");
  // held longer than its payments: the time held counts
  const later = pairLedger(carry({ funding_payments: 1, funding_usd: 0.00125 }), T0 + 2 * HOUR);
  assert.ok(Math.abs(later.realizedAprPct - early.realizedAprPct / 2) < 1e-9);
});

test("no realized APR before a payment, or without the time held", () => {
  assert.equal(pairLedger(carry({ funding_payments: 0, funding_usd: 0 }), T0 + 10 * HOUR).realizedAprPct, null);
  assert.equal(ledgerCells(pairLedger(carry({ funding_payments: 0, funding_usd: 0 }), T0 + 10 * HOUR), true).realized, "no payment yet");
  const unknown = pairLedger(carry({ held_since_ms: null }), T0 + 10 * HOUR);
  assert.equal(unknown.realizedAprPct, null);
  assert.equal(ledgerCells(unknown, true).realized, "time held not known");
  // a leg notional the core does not send falls back to the size asked for
  const old = pairLedger(carry({ leg_b: leg({ fees_usd: 0.07 }) }), T0 + 10 * HOUR);
  assert.ok(Math.abs(old.realizedAprPct - (0.25 / 100) * 876 * 100) < 1e-9);
});

test("a spread is quoted on leg A and names its legs A and B", () => {
  const spread = carry({
    config: { kind: "spread", leg_a: "xyz:NVDA", leg_b: "io:NVDA", long_spread: true, usd_per_leg: 3000, beta: 1 },
    leg_a: leg({ coin: "xyz:NVDA", fees_usd: 0.3, builder_fees_usd: 0.05, funding_usd: -0.4, opened_usd: 2999 }),
    leg_b: leg({ coin: "io:NVDA", fees_usd: 0.2, builder_fees_usd: 0.02, funding_usd: 0.9, opened_usd: 3001 }),
    funding_usd: 0.5,
  });
  const ledger = pairLedger(spread, T0 + 10 * HOUR);
  assert.ok(Math.abs(ledger.realizedAprPct - (0.5 / 2999) * 876 * 100) < 1e-9);
  const cells = ledgerCells(ledger, false);
  assert.equal(cells.split, "A $0.2500 + B $0.1800 + builder $0.0700");
  assert.equal(ledgerCells(pairLedger(carry(), T0 + 10 * HOUR), true).split, "spot $0.0400 + perp $0.0600 + builder $0.0100");
});

test("an older core without funding fields reads as no funding; a missing mid shows a dash", () => {
  const old = carry({ funding_usd: undefined, funding_payments: undefined, held_since_ms: undefined, leg_a: leg({ fees_usd: 0.04 }), leg_b: leg({ fees_usd: 0.07 }) });
  const ledger = pairLedger(old, T0);
  assert.equal(ledger.fundingUsd, 0);
  assert.equal(ledger.builderUsd, 0);
  assert.equal(ledger.realizedAprPct, null);
  assert.ok(Math.abs(ledger.netUsd - 0.04) < 1e-12);
  const unknown = pairLedger(carry({ pnl_usd: null }), T0);
  assert.equal(unknown.spreadUsd, null);
  assert.equal(unknown.netUsd, null);
  const cells = ledgerCells(unknown, true);
  assert.equal(cells.spread, "-");
  assert.equal(cells.net, "-");
  assert.equal(cells.funding, "+$0.2500");
});

test("money on the card: four decimals under a dollar, cents above, the sign always", () => {
  assert.equal(ledgerMoney(0.001251), "+$0.0013");
  assert.equal(ledgerMoney(-0.02001), "-$0.0200");
  assert.equal(ledgerMoney(12.345), "+$12.35");
  assert.equal(ledgerMoney(-0), "+$0.0000");
  assert.equal(ledgerMoney(null), "-");
  assert.equal(ledgerMoney(Number.NaN), "-");
  const cells = ledgerCells(pairLedger(carry(), T0 + 10 * HOUR), true);
  assert.equal(cells.fees, "$0.1100");
  assert.match(cells.fundingTitle, /10 payments/);
});
