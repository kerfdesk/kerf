import assert from "node:assert/strict";
import { test } from "node:test";
import { alignValues, amountText, bpsText, changes, derivNote, derivOrder, DERIVS, firstValue, fundingApr, fundingBps, fundingText, fundingValues, markOracleBps, NO_DERIVS, signedAmount, spotPairOf } from "../src/derivatives.ts";
import { clockText } from "../src/scriptChart.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 28, 14, 0);
const candles = (n) => Array.from({ length: n }, (_, i) => ({ t: T0 + i * MIN }));

function near(actual, expected, what) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
}

test("the values of an answer at the chart's candles: a bar the answer lacks, or a gap in it, has none", () => {
  const time = [T0 + MIN, T0 + 2 * MIN, T0 + 3 * MIN];
  assert.deepEqual(alignValues(time, [10, null, 30], candles(5)), [null, 10, null, 30, null]);
  assert.deepEqual(alignValues(time, [10, Number.NaN, 30], candles(4)), [null, 10, null, 30]);
  assert.deepEqual(alignValues(time, [], candles(2)), [null, null], "a series the desk has nothing for is an empty list");
  assert.deepEqual(alignValues(time, undefined, candles(2)), [null, null]);
  assert.deepEqual(alignValues([], [1], candles(2)), [null, null]);
});

test("the change of open interest from one bar to the next: none across a hole", () => {
  assert.deepEqual(changes([100, 105, 103, null, 110, 111]), [null, 5, -2, null, null, 1]);
  assert.deepEqual(changes([]), []);
  assert.deepEqual(changes([null, null]), [null, null]);
});

test("mark minus oracle in bps, for the bars that have both", () => {
  const bps = markOracleBps([101, 100, null, 99, 100], [100, 100, 100, 100, null]);
  near(bps[0], 100, "1% is 100 bps");
  near(bps[1], 0, "level");
  assert.equal(bps[2], null);
  near(bps[3], -100, "below");
  assert.equal(bps[4], null, "no oracle, no gap");
  assert.equal(markOracleBps([1], [0])[0], null, "an oracle of zero is none");
});

test("funding: the rate in bps per hour and as a yearly rate, the predicted rate in place of the last bar's", () => {
  near(fundingBps(0.0000125), 0.125, "bps per hour");
  near(fundingApr(0.0000125), 10.95, "a yearly rate of 10.95%");
  const made = fundingValues([0.00001, null, 0.00002], 0.00003);
  near(made.values[0], 0.1, "settled");
  assert.equal(made.values[1], null);
  near(made.values[2], 0.3, "the last bar is the predicted rate");
  near(made.predicted, 0.3, "and says so");
  const none = fundingValues([0.00001, 0.00002], null);
  near(none.values[1], 0.2, "no predicted rate: the settled one stays");
  assert.equal(none.predicted, null);
  assert.deepEqual(fundingValues([], 0.1).values, []);
  assert.equal(fundingText(0.1), "+0.100 bps/h · +8.8% APR");
  assert.equal(fundingText(0.1, true), "+0.100 bps/h · +8.8% APR (predicted)");
  assert.equal(fundingText(-2.5), "-2.50 bps/h · -219.0% APR");
  assert.equal(fundingText(0), "0.000 bps/h · 0.0% APR");
});

test("which candle a series starts at", () => {
  assert.equal(firstValue([null, null, 5, 6], candles(4)), T0 + 2 * MIN);
  assert.equal(firstValue([null, null], candles(2)), null);
  assert.equal(firstValue([], []), null);
});

test("the spot pair of a perp is the spot market the desk links to it", () => {
  const markets = [
    { coin: "HYPE", kind: "perp" },
    { coin: "@107", kind: "spot", carry_perp: "HYPE" },
    { coin: "PURR/USDC", kind: "spot", carry_perp: "PURR" },
    { coin: "ETH" },
  ];
  assert.equal(spotPairOf(markets, "HYPE"), "@107");
  assert.equal(spotPairOf(markets, "PURR"), "PURR/USDC");
  assert.equal(spotPairOf(markets, "ETH"), null, "no spot pair on Hyperliquid");
  assert.equal(spotPairOf(markets, "@107"), null);
  assert.equal(spotPairOf([], "HYPE"), null);
});

test("what a pane says about where its values come from", () => {
  const base = { spot: false, from: T0 + 5 * MIN, last: T0 + 60 * MIN, recording: true, pair: "@107", pairName: "HYPE/USDC", loading: false, error: null };
  const from = clockText(T0 + 5 * MIN, T0 + 60 * MIN);
  assert.deepEqual(derivNote("oi", base), { text: `OI recorded from ${from}`, warn: false });
  assert.deepEqual(derivNote("markOracle", base), { text: `mark - oracle recorded from ${from}`, warn: false });
  assert.deepEqual(derivNote("oi", { ...base, recording: false }), { text: `OI recorded from ${from} (the recording is off)`, warn: true });
  assert.deepEqual(derivNote("oi", { ...base, from: null }), { text: "OI not recorded: start the recording in SETUP", warn: true });
  assert.deepEqual(derivNote("oi", { ...base, from: null, loading: true }), { text: "reading the recording...", warn: false });
  assert.deepEqual(derivNote("oi", { ...base, from: null, error: "the desk says no" }), { text: "the desk says no", warn: true });
  assert.equal(derivNote("oi", { ...base, spot: true }).text, "a spot pair has no open interest");
  assert.equal(derivNote("markOracle", { ...base, spot: true }).text, "a spot pair has no oracle");
  assert.equal(derivNote("funding", { ...base, spot: true }).text, "a spot pair has no funding");
  assert.match(derivNote("funding", base).text, /last value is the rate predicted/);
  assert.equal(derivNote("funding", { ...base, from: null }).text, "Hyperliquid has no funding history for these bars");
  assert.equal(derivNote("basis", { ...base, pair: null }).text, "no spot pair on Hyperliquid");
  assert.equal(derivNote("basis", { ...base, spot: true }).text, "a spot pair has no basis: pick its perp");
  assert.equal(derivNote("basis", base).text, "perp vs HYPE/USDC, from the candles of both");
  assert.equal(derivNote("basis", { ...base, from: null }).warn, true);
});

test("the panes in the order they stand, and the words of their labels", () => {
  assert.deepEqual(derivOrder(NO_DERIVS), []);
  assert.deepEqual(derivOrder({ ...NO_DERIVS, markOracle: true, oi: true }), ["oi", "markOracle"], "the menu's order, not the order they were switched on in");
  assert.deepEqual(
    DERIVS.map((deriv) => deriv.id),
    ["oi", "funding", "oifund", "basis", "markOracle"],
  );
  assert.equal(amountText(1_234_567), "1.23M");
  assert.equal(amountText(12_345), "12.3K");
  assert.equal(amountText(512.3), "512");
  assert.equal(amountText(0.0123), "0.012");
  assert.equal(signedAmount(-4500), "-4.5K");
  assert.equal(signedAmount(2391), "+2.4K");
  assert.equal(signedAmount(0), "0");
  assert.equal(bpsText(3.456), "+3.46 bps");
  assert.equal(bpsText(-12.34), "-12.3 bps");
  assert.equal(bpsText(250.6), "+251 bps");
  assert.equal(bpsText(0.001), "0.00 bps");
});
