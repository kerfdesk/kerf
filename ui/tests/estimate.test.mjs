// The page's estimate of the three ways (src/estimate.ts) against the core's (crates/hl-engines/src/estimate.rs): both read
// the same vectors, written by the Rust module's own test. The numbers of the queue model and of the urgencies are in the
// vectors too, so a refit on one side that the other missed fails here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAKER_P25, MAKER_P75, MODEL, PASSIVE_WITHIN_S, PLANS, TAKER_DELAY_S, TAKE_DRIFT, movedAway, noTradeCap, normalBelow, ways } from "../src/estimate.ts";

const vectors = JSON.parse(readFileSync(new URL("../../crates/hl-engines/src/testdata/estimate-vectors.json", import.meta.url), "utf8"));

// the same arithmetic on both sides, but exp, log and sqrt of two runtimes may differ in the last bits
const same = (actual, expected, what) => {
  if (expected == null || actual == null) return assert.equal(actual ?? null, expected ?? null, what);
  assert.ok(actual === expected || Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${what}: ${actual} is not ${expected}`);
};

const planOf = (wire) => ({ urgency: wire.urgency, takeAfterMs: wire.take_after_ms, takeAdverseBps: wire.take_adverse_bps, driftWeight: wire.drift_weight, inside: wire.inside, stepInBelow: wire.step_in_below });

function sameWay(actual, expected, what) {
  assert.equal(actual.way, expected.way, what);
  for (const [mine, wire] of [
    ["usd", "usd"],
    ["bps", "bps"],
    ["feesUsd", "fees_usd"],
    ["priceUsd", "price_usd"],
    ["p25Usd", "p25_usd"],
    ["p75Usd", "p75_usd"],
    ["medianS", "median_s"],
    ["chance", "chance"],
    ["withinS", "within_s"],
  ]) {
    same(actual[mine], expected[wire], `${what}: ${wire}`);
  }
}

test("the model, the constants and the urgencies are the core's", () => {
  assert.deepEqual(MODEL, vectors.model);
  assert.deepEqual({ taker_delay_s: TAKER_DELAY_S, passive_within_s: PASSIVE_WITHIN_S, maker_p25: MAKER_P25, maker_p75: MAKER_P75, take_drift: TAKE_DRIFT }, vectors.constants);
  assert.equal(vectors.plans.length, 4);
  for (const wire of vectors.plans) assert.deepEqual(PLANS[wire.urgency], planOf(wire), wire.urgency);
  for (const { x, share } of vectors.normal_below) same(normalBelow(x), share, `normalBelow(${x})`);
});

test("every case of the vectors comes out as the core worked it out", () => {
  assert.ok(vectors.cases.length >= 30);
  for (const { name, inputs, ways: expected } of vectors.cases) {
    const actual = ways({ isBuy: inputs.is_buy, size: inputs.size, mid: inputs.mid, makerPx: inputs.maker_px, sweepPx: inputs.sweep_px, rates: inputs.rates, flow: inputs.flow, plan: planOf(inputs.plan), twapS: inputs.twap_s, bot: inputs.bot }, vectors.model);
    assert.ok(actual, name);
    sameWay(actual.taker, expected.taker, `${name}: taker`);
    sameWay(actual.smartMaker, expected.smart_maker, `${name}: smart maker`);
    sameWay(actual.twap, expected.twap, `${name}: twap`);
    assert.equal(actual.cheapest, expected.cheapest, `${name}: cheapest`);
  }
});

test("nothing is said without a size or a price, and a fill is no likelier than a trade", () => {
  const good = { isBuy: true, size: 0.01, mid: 100_000, makerPx: 99_999.5, sweepPx: 100_000.5, rates: { taker: 0.00045, maker: 0.00015, builder: 0.00005 }, flow: null, plan: PLANS.normal, twapS: 300 };
  assert.ok(ways(good));
  for (const bad of [0, -1, NaN, Infinity]) {
    for (const key of ["size", "mid", "makerPx", "sweepPx"]) assert.equal(ways({ ...good, [key]: bad }), null, `${key} ${bad}`);
  }
  assert.equal(noTradeCap(null, 30), 1);
  assert.equal(noTradeCap(0, 30), 0);
  assert.ok(Math.abs(noTradeCap(1 / 60, 30) - 0.3935) < 1e-3);
  assert.equal(movedAway(0, 0.7, 15), 0);
  assert.ok(Math.abs(movedAway(2, 0.7, 15) - 0.4607) < 2e-3);
});
