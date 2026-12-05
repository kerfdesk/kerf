import assert from "node:assert/strict";
import { test } from "node:test";
import { PAIR_KNOBS, SETTLE_MS, Z_DEFAULT, chartHedge, formatSpreads, isSpreadMode, nextRefresh, openPairOf, pairCloseBody, pairEntryLevel, pairOpenBody, pairProblem, pairSideText, parseSpreads, spreadBody, spreadCandles, spreadKey, spreadName, spreadOf, spreadProblem, withLiveBar, withSpread, zLayer, zScore } from "../src/spread.ts";

const config = (over = {}) => ({ legB: "BTC", mode: "ratio", beta: 1, z: 0, ...over });
const kinds = { ETH: false, BTC: false, SOL: false, "@107": true };
const markets = { isSpot: (coin) => (coin in kinds ? kinds[coin] : null) };

test("the value of a spread is the desk's: A over B, A less beta times B, the basis in basis points", () => {
  assert.equal(spreadOf("ratio", 1, 30, 150), 0.2);
  assert.equal(spreadOf("diff", 0.05, 3000, 60_000), 0);
  assert.equal(spreadOf("diff", 1, 10, 4), 6);
  assert.ok(Math.abs(spreadOf("basis_bps", 1, 100.1, 100) - 10) < 1e-9);
  assert.ok(Number.isNaN(spreadOf("ratio", 1, 1, 0)));
  assert.equal(isSpreadMode("diff") && isSpreadMode("ratio") && isSpreadMode("basis_bps"), true);
  assert.equal(isSpreadMode("basis"), false);
});

test("the spreads of the charts are remembered, four slots, and what does not read as one is none", () => {
  const list = [config({ mode: "diff", beta: 0.05, z: 50 }), null, config({ legB: "@107", mode: "basis_bps" }), null];
  assert.deepEqual(parseSpreads(formatSpreads(list)), list);
  assert.deepEqual(parseSpreads(""), [null, null, null, null]);
  assert.deepEqual(parseSpreads("{no"), [null, null, null, null]);
  const odd = parseSpreads(JSON.stringify([{ legB: "", mode: "ratio" }, { legB: "BTC", mode: "weird" }, { legB: "BTC", mode: "ratio", beta: -3, z: 2 }, { legB: "BTC", mode: "diff", beta: 0.5, z: 5000 }, "x"]));
  assert.deepEqual(odd, [null, null, config({ z: 0 }), config({ mode: "diff", beta: 0.5, z: 0 })], "a beta below zero, a window out of range");
  // only a difference has a beta
  assert.equal(parseSpreads(JSON.stringify([config({ mode: "ratio", beta: 7 })]))[0].beta, 1);
  assert.deepEqual(withSpread([null, config(), null, null], 0, config({ legB: "SOL" }))[0].legB, "SOL");
  assert.equal(withSpread([config(), null, null, null], 0, null)[0], null);
  assert.equal(withSpread([config(), null, null, null], 2, config())[2].legB, "BTC");
});

test("the request the bars are asked with, the key a chart's drawings are kept under and the name it shows", () => {
  assert.deepEqual(spreadBody(config()), { leg_b: "BTC", mode: "ratio" });
  assert.deepEqual(spreadBody(config({ mode: "diff", beta: 0.05 })), { leg_b: "BTC", mode: "diff", beta: 0.05 });
  assert.deepEqual(spreadBody(config({ mode: "basis_bps" })), { leg_b: "BTC", mode: "basis_bps" });
  assert.equal(spreadKey("ETH", config()), "spread:ETH~BTC:ratio");
  assert.equal(spreadKey("ETH", config({ mode: "diff", beta: 0.05 })), "spread:ETH~BTC:diff:0.05");
  assert.notEqual(spreadKey("ETH", config({ mode: "diff", beta: 0.05 })), spreadKey("ETH", config({ mode: "diff", beta: 0.06 })), "another weight is another spread, with its own drawings");
  assert.equal(spreadName("ETH", "BTC", config()), "ETH / BTC");
  assert.equal(spreadName("ETH", "BTC", config({ mode: "diff" })), "ETH - BTC");
  assert.equal(spreadName("ETH", "BTC", config({ mode: "diff", beta: 0.05 })), "ETH - 0.05 x BTC");
  assert.equal(spreadName("ETH", "ETH/USDC", config({ mode: "basis_bps" })), "ETH basis vs ETH/USDC");
});

test("a spread is of two different markets, a ratio and a difference of two perps, the basis of a perp and a spot pair", () => {
  assert.equal(spreadProblem("ETH", config(), markets), null);
  assert.equal(spreadProblem("ETH", config({ mode: "diff", beta: 0.05 }), markets), null);
  assert.equal(spreadProblem("ETH", config({ legB: "@107", mode: "basis_bps" }), markets), null);
  assert.match(spreadProblem("ETH", config({ legB: "ETH" }), markets), /two different markets/);
  assert.match(spreadProblem("ETH", config({ legB: "NOPE" }), markets), /not a market/);
  assert.match(spreadProblem("ETH", config({ legB: "@107" }), markets), /basis/);
  assert.match(spreadProblem("@107", config({ legB: "ETH", mode: "basis_bps" }), markets), /A is the perp/);
  assert.match(spreadProblem("ETH", config({ legB: "BTC", mode: "basis_bps" }), markets), /B is the spot pair/);
  assert.match(spreadProblem("ETH", config({ mode: "diff", beta: 0 }), markets), /beta/);
  assert.equal(spreadProblem("", config(), markets), "no market");
});

const answer = {
  time: [60_000, 120_000, 180_000, 240_000],
  open: [1, 2, null, 4],
  high: [1.5, 2.5, 3.5, 4.5],
  low: [0.9, 1.9, 2.9, 3.9],
  close: [1.1, 2.1, 3.1, 4.1],
  closed: 3,
};

test("the bars of the desk's answer are candles without volume; a bar it could not value is left out", () => {
  const candles = spreadCandles(answer);
  assert.deepEqual(
    candles.map((c) => c.t),
    [60_000, 120_000, 240_000],
  );
  assert.deepEqual(candles[0], { t: 60_000, o: 1, h: 1.5, l: 0.9, c: 1.1, v: 0, n: 0 });
  assert.deepEqual(spreadCandles(null), []);
  assert.deepEqual(spreadCandles({ time: [2, 1, 1], open: [1, 1, 1], high: [1, 1, 1], low: [1, 1, 1], close: [1, 1, 1] }).length, 1, "times only go forward");
});

test("the forming bar follows the live spread; a bar that has closed does not", () => {
  const candles = spreadCandles({ time: [0, 60_000], open: [1, 1], high: [1.2, 1.2], low: [0.9, 0.9], close: [1, 1.1] });
  const live = withLiveBar(candles, "1m", 90_000, 1.3);
  assert.equal(live[1].c, 1.3);
  assert.equal(live[1].h, 1.3);
  assert.equal(live[1].l, 0.9);
  assert.equal(live[0], candles[0]);
  assert.equal(candles[1].c, 1.1, "the fetched bars are not changed");
  assert.equal(withLiveBar(candles, "1m", 90_000, 0.5)[1].l, 0.5);
  assert.equal(withLiveBar(candles, "1m", 90_000, 1.1), candles, "nothing moved");
  assert.equal(withLiveBar(candles, "1m", 130_000, 1.3), candles, "the last bar has closed: the next fetch brings the next one");
  assert.equal(withLiveBar(candles, "1m", 90_000, NaN), candles);
  assert.deepEqual(withLiveBar([], "1m", 90_000, 1), []);
});

test("the bars are asked again a moment after the forming bar closes", () => {
  const candles = spreadCandles({ time: [0, 60_000], open: [1, 1], high: [1, 1], low: [1, 1], close: [1, 1] });
  assert.equal(nextRefresh(candles, "1m", 90_000), 120_000 + SETTLE_MS - 90_000);
  // the newest bar closed already: the next one closes a bar after its open time
  assert.equal(nextRefresh(candles, "1m", 121_000), 180_000 + SETTLE_MS - 121_000);
  assert.ok(nextRefresh([], "5m", 0) >= 500);
});

test("the Z-Score: how far a close is from the mean of the last window, in standard deviations, nothing before a full window", () => {
  const closes = [1, 2, 3, 4, 5].map((c) => ({ c }));
  const z = zScore(closes, 3);
  assert.deepEqual(z.slice(0, 2), [null, null]);
  // the window 1, 2, 3: mean 2, population deviation sqrt(2/3)
  assert.ok(Math.abs(z[2] - 1 / Math.sqrt(2 / 3)) < 1e-12);
  assert.ok(Math.abs(z[4] - z[2]) < 1e-12, "a straight climb reads the same in every window");
  // a flat stretch has no deviation, so no value
  assert.deepEqual(zScore([{ c: 5 }, { c: 5 }, { c: 5 }], 3), [null, null, null]);
  assert.deepEqual(zScore(closes, 1), [null, null, null, null, null]);
  assert.deepEqual(zScore([], 10), []);
  // a spike far off the mean is far off in z too
  const spike = zScore([...Array.from({ length: 19 }, (_, i) => ({ c: 10 + (i % 2) * 0.1 })), { c: 12 }], 20);
  assert.ok(spike[19] > 3);
});

test("the Z-Score pane carries its line and the two at plus and minus 2, and is none while off", () => {
  const candles = Array.from({ length: 30 }, (_, i) => ({ c: 100 + Math.sin(i) }));
  const layer = zLayer(candles, Z_DEFAULT - 30);
  assert.equal(layer.uid, "zscore");
  assert.equal(layer.name, "Z-Score 20");
  assert.equal(layer.pane, "below");
  assert.deepEqual(
    layer.plots.map((plot) => [plot.kind, plot.name]),
    [
      ["line", "Z"],
      ["band", "±2"],
    ],
  );
  assert.equal(layer.plots[0].values.length, 30);
  assert.deepEqual(layer.plots[1].values.slice(0, 2), [2, 2]);
  assert.deepEqual(layer.plots[1].lower.slice(0, 2), [-2, -2]);
  assert.equal(zLayer(candles, 0), null);
  assert.equal(zLayer(candles, 3), null, "a window under the least is off");
});

test("the pair behind a chart: the hedge, the request that opens it and the one that closes it", () => {
  assert.deepEqual(chartHedge(config(), 3000, 60_000), { hedge: "dollar_neutral", beta: 1 });
  // A less 0.05 x B: B's units are 0.05 a unit of A, which is 0.05 x 60000 / 3000 = 1 of A's notional
  assert.deepEqual(chartHedge(config({ mode: "diff", beta: 0.05 }), 3000, 60_000), { hedge: "beta", beta: 1 });
  assert.deepEqual(chartHedge(config({ mode: "diff", beta: 0.025 }), 3000, 60_000), { hedge: "beta", beta: 0.5 });
  assert.equal(chartHedge(config({ mode: "basis_bps" }), 1, 1), null);
  assert.equal(chartHedge(config({ mode: "diff" }), 0, 100), null);
  assert.match(pairProblem(config({ mode: "basis_bps" })), /carry/);
  assert.equal(pairProblem(config()), null);
  const body = pairOpenBody(config(), "ETH", true, 123.456, { hedge: "dollar_neutral", beta: 1 });
  assert.deepEqual(body, {
    kind: "spread",
    leg_a: "ETH",
    leg_b: "BTC",
    long_spread: true,
    usd_per_leg: 123.45,
    beta: 1,
    entry: "passive",
    hedge: "dollar_neutral",
    tp_pct: PAIR_KNOBS.tpPct,
    sl_pct: PAIR_KNOBS.slPct,
    hedge_slippage_bps: 10,
    slice_usd: 250,
    close_mode: "maker",
    shield_enabled: true,
    funding_guard: null,
  });
  assert.equal(pairOpenBody(config(), "ETH", false, 50, { hedge: "beta", beta: 0.7 }, { ...PAIR_KNOBS, tpPct: 0, slPct: 0 }).tp_pct, null);
  assert.deepEqual(pairCloseBody({ id: 9 }, "taker"), { id: 9, mode: "taker" });
  assert.equal(pairSideText(true, "ETH", "BTC"), "LONG spread: buys ETH, sells BTC");
  assert.equal(pairSideText(false, "ETH", "BTC"), "SHORT spread: sells ETH, buys BTC");
});

test("the chart finds its pair among the desk's, and draws its entry as the spread of the legs' average prices", () => {
  const pair = (over = {}, config_ = {}) => ({ id: 1, state: "open", config: { leg_a: "ETH", leg_b: "BTC", kind: "spread", ...config_ }, leg_a: { entry_px: 3000 }, leg_b: { entry_px: 60_000 }, ...over });
  assert.equal(openPairOf([pair()], "ETH", "BTC").id, 1);
  assert.equal(openPairOf([pair({ state: "opening" })], "ETH", "BTC").id, 1);
  assert.equal(openPairOf([pair({ state: "closed" })], "ETH", "BTC"), undefined);
  assert.equal(openPairOf([pair()], "BTC", "ETH"), undefined, "the other way round is another pair");
  assert.equal(openPairOf([pair({}, { kind: "carry" })], "ETH", "BTC"), undefined);
  assert.equal(openPairOf([{ ...pair(), config: { leg_a: "ETH", leg_b: "BTC" } }], "ETH", "BTC").id, 1, "an older core sends no kind: a spread");
  assert.equal(openPairOf(undefined, "ETH", "BTC"), undefined);
  assert.equal(pairEntryLevel(pair(), config()), 3000 / 60_000);
  assert.equal(pairEntryLevel(pair(), config({ mode: "diff", beta: 0.05 })), 0);
  assert.ok(Math.abs(pairEntryLevel({ leg_a: { entry_px: 100.1 }, leg_b: { entry_px: 100 } }, config({ mode: "basis_bps" })) - 10) < 1e-9);
  assert.equal(pairEntryLevel({ leg_a: { entry_px: null }, leg_b: { entry_px: 5 } }, config()), null, "a leg that has not filled");
});
