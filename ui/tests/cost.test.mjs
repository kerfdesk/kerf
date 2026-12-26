// The page's cost calculation (src/cost.ts) against the core's (crates/hl-core/src/cost.rs): both
// read the same vectors, written by the Rust module's own test. A formula changed on one side and
// not on the other fails here or there. And the builder rule: where KERF's fee is charged at all.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  MANUAL_NO_FEE,
  MARKOUT_HORIZONS_S,
  carriesKerfFee,
  costTotalBps,
  costTotalUsd,
  estimate,
  exchangeBps,
  feeAtRate,
  feeBps,
  feeBpsNoRebate,
  fillCost,
  fundingEstimate,
  fundingSettlements,
  kerfBps,
  makerFeeSaving,
  markout,
  orderCost,
  ratesOf,
  reportedFees,
  savedVsTaker,
  usdPerMillion,
} from "../src/cost.ts";

const vectors = JSON.parse(readFileSync(new URL("../../crates/hl-core/src/testdata/cost-vectors.json", import.meta.url), "utf8"));

// the same arithmetic in the same order on both sides: equal to the last bit, but a zero may be -0 on one of them
const same = (actual, expected, what) => assert.ok(actual === expected || Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)), `${what}: ${actual} is not ${expected}`);

/** A cost of the page against a cost as the core serialises it (snake_case). */
function sameCost(actual, expected, what) {
  const pairs = [
    ["notionalUsd", "notional_usd"],
    ["exchangeFeeUsd", "exchange_fee_usd"],
    ["builderFeeUsd", "builder_fee_usd"],
    ["priorityFeeUsd", "priority_fee_usd"],
    ["unpricedFees", "unpriced_fees"],
    ["slippageUsd", "slippage_usd"],
    ["slippageNotionalUsd", "slippage_notional_usd"],
    ["delayUsd", "delay_usd"],
    ["delayNotionalUsd", "delay_notional_usd"],
    ["missedUsd", "missed_usd"],
    ["fundingUsd", "funding_usd"],
    ["fills", "fills"],
  ];
  assert.equal(Object.keys(expected).length, pairs.length, `${what}: the core's cost has a field this port does not know`);
  for (const [mine, theirs] of pairs) same(actual[mine], expected[theirs], `${what} ${theirs}`);
}

const RATES = { standard: { taker: 0.00045, maker: 0.00015, builder: 0.00005 }, growth: { taker: 0.00009, maker: 0.00003, builder: 0.00002 } };

test("an estimate is the core's estimate: every method, both sides, both fee schedules", () => {
  assert.equal(vectors.estimates.length, 24);
  for (const v of vectors.estimates) {
    const what = `${v.rates} ${v.method} ${v.is_buy ? "buy" : "sell"} ${v.sz} @ ${v.px}`;
    const cost = estimate(v.is_buy, v.sz, v.mid, v.px, v.method, RATES[v.rates]);
    sameCost(cost, v.cost, what);
    same(costTotalUsd(cost), v.total_usd, `${what} total`);
    same(costTotalBps(cost), v.total_bps, `${what} bps`);
    same(usdPerMillion(cost), v.total_bps * 100, `${what} per million`);
  }
});

test("a fill: the reported fee is split once, the slippage is from the mid at the send, the delay from the mid at the open", () => {
  const cost = fillCost({ isBuy: true, px: 100.05, sz: 2, fees: reportedFees(0.1, 0.01), midAtSend: 100, midAtOpen: 99.9, fundingUsd: 0.03 });
  sameCost(cost, vectors.fill.cost, "fill");
  same(costTotalUsd(cost), vectors.fill.total_usd, "fill total");
  // the delay is shown and is not in the total
  same(costTotalUsd(cost), 0.1 + cost.slippageUsd + 0.03, "the total is fees + slippage + funding");
  // a fill whose fee is not known says so, and a mid that is no price measures nothing
  const bare = fillCost({ isBuy: false, px: 50, sz: 1, midAtSend: 0, midAtOpen: 49 });
  assert.deepEqual([bare.unpricedFees, bare.slippageNotionalUsd, bare.delayNotionalUsd], [1, 0, 0]);
  assert.deepEqual(reportedFees(0.1), { exchangeUsd: 0.1, builderUsd: 0, priorityUsd: 0 });
});

test("an order: its fills, how much filled, and what the unfilled part of a maker order missed", () => {
  const order = { isBuy: true, sz: 10, maker: true, midAtSend: 100, midAtCancel: 100.5 };
  const fills = [
    { isBuy: true, px: 99.99, sz: 3, fees: reportedFees(0.06, 0.015), midAtSend: 100 },
    { isBuy: true, px: 99.98, sz: 1, fees: reportedFees(0.02, 0.005), midAtSend: 100 },
  ];
  const got = orderCost(order, fills);
  sameCost(got.cost, vectors.order.cost, "order");
  same(got.filledSz, vectors.order.filled_sz, "filled");
  same(got.unfilledSz, vectors.order.unfilled_sz, "unfilled");
  same(got.filledPct, vectors.order.filled_pct, "filled %");
  same(got.vwap, vectors.order.vwap, "vwap");
  same(costTotalUsd(got.cost), vectors.order_total_usd, "order total");
  // a taker order has no missed part, and a filled order none either
  assert.equal(orderCost({ ...order, maker: false }, fills).cost.missedUsd, 0);
  assert.equal(orderCost({ ...order, sz: 4 }, fills).cost.missedUsd, 0);
  assert.equal(orderCost({ ...order, sz: 0 }, []).vwap, null);
});

test("saved against a taker is fees and price apart, net of KERF's fee", () => {
  const algo = estimate(true, 100, 100, 99.99, "algo", RATES.standard);
  const taker = estimate(true, 100, 100, 100.02, "taker", RATES.standard);
  const saved = savedVsTaker(algo, taker);
  same(saved.feeUsd, vectors.saved.fee_usd, "fee");
  same(saved.priceUsd, vectors.saved.price_usd, "price");
  same(saved.netUsd, vectors.saved.net_usd, "net");
  // a maker fill's fee saving: the taker fee at the taker rate (no builder on a taker) minus all it paid
  same(makerFeeSaving(true, 1000, 0.00045, reportedFees(0.2, 0.05)), 0.25, "maker saving");
  assert.equal(makerFeeSaving(false, 1000, 0.00045, reportedFees(0.45)), null, "a taker fill is not part of the figure");
  assert.equal(makerFeeSaving(true, 1000, null, reportedFees(0.2)), "unpriced");
  assert.equal(makerFeeSaving(true, 1000, 0.00045, null), "unpriced", "an unknown fee is never a zero");
});

test("the markout is taken at the core's horizons and signed the fill's way", () => {
  assert.deepEqual([...MARKOUT_HORIZONS_S], vectors.markout_horizons_s);
  const got = [markout(true, 100, 100.2, 5), markout(false, 100, 100.2, 5), markout(true, 0, 100, 1)];
  got.forEach((m, i) => {
    const expected = vectors.markouts[i];
    if (expected == null) return assert.equal(m, null);
    same(m.usd, expected.usd, `markout ${i} usd`);
    same(m.bps, expected.bps, `markout ${i} bps`);
  });
});

test("a fee is cut to six decimals toward zero, a rebate as well", () => {
  for (const v of vectors.fees) assert.equal(Number(feeAtRate(v.px, v.sz, v.rate)), Number(v.fee), `${v.px} x ${v.sz} at ${v.rate}`);
  assert.equal(feeAtRate("440.75", "1.952", 0.00009), "0.077430", "0.07743096 is charged as 0.077430");
  assert.equal(feeAtRate("100", "1.23456789", -0.00001), "-0.001234");
  assert.equal(feeAtRate("100", "1", 0.00045), "0.045000");
  assert.equal(feeAtRate("0.5", "3", 0.5), "0.750000");
});

test("funding is one payment per hour mark crossed: none inside an hour", () => {
  for (const v of vectors.funding) assert.equal(fundingSettlements(v.from, v.to), v.n, `${v.from}..${v.to}`);
  const hour = 3_600_000;
  same(fundingEstimate(true, 10_000, 0.000013, hour - 1, hour * 2 + 1), vectors.funding_estimate, "funding estimate");
  assert.equal(fundingSettlements(hour * 2, hour), 0);
  // a short receives what a long pays
  assert.equal(fundingEstimate(false, 10_000, 0.000013, hour - 1, hour + 1), -fundingEstimate(true, 10_000, 0.000013, hour - 1, hour + 1));
});

test("the builder rule: KERF's fee rides only on an algorithm's post-only order", () => {
  const rates = { takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 };
  assert.deepEqual(["taker", "limit", "algo"].map(carriesKerfFee), [false, false, true]);
  assert.deepEqual(["taker", "limit", "algo"].map((m) => kerfBps(m, rates)), [0, 0, 0.5]);
  assert.deepEqual(["taker", "limit", "algo"].map((m) => exchangeBps(m, rates)), [4.5, 1.5, 1.5]);
  assert.deepEqual(["taker", "limit", "algo"].map((m) => feeBps(m, rates)), [4.5, 1.5, 2]);
  // a rebate is a negative maker rate: counted by the estimate of a fill, not by a line that must not count on it
  const rebate = { takerBps: 2.4, makerBps: -0.1, builderBps: 0.2 };
  same(feeBps("algo", rebate), 0.1, "rebate");
  same(feeBpsNoRebate("algo", rebate), 0.2, "no rebate");
  assert.equal(feeBpsNoRebate("limit", rebate), 0);
  assert.equal(kerfBps("algo", { builderBps: Number.NaN }), 0, "an unknown rate charges nothing");
  assert.deepEqual(ratesOf(rates), { taker: 0.00045, maker: 0.00015, builder: 0.00005 });
  assert.equal(MANUAL_NO_FEE, "Manual order: no KERF fee");
});
