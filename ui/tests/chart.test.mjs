import assert from "node:assert/strict";
import { test } from "node:test";
import { axisLabelFree, distanceBps, ema, formatIndicators, indicatorMemo, moveProblem, NO_INDICATORS, parseIndicators, snapPx, tickAt, triggerPnl, vwap } from "../src/chart.ts";
import { pxDecimals } from "../src/format.ts";

const candle = (t, h, l, c, v = 1) => ({ t, o: c, h, l, c, v, n: 1 });
const closes = (...values) => values.map((c, i) => candle(i * 60_000, c, c, c));
const hour = (day, h) => Date.UTC(2026, 10, day, h);

function near(actual, expected, what) {
  if (expected === null) return assert.equal(actual, null, what);
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
}

function series(actual, expected) {
  assert.equal(actual.length, expected.length, "one value per candle");
  expected.forEach((value, i) => near(actual[i], value, `candle ${i}`));
}

test("perp tick follows the price level", () => {
  assert.equal(tickAt(141.64, 3), 0.01);
  assert.equal(tickAt(99.5, 3), 0.001);
  assert.equal(tickAt(61709, 5), 1);
  assert.equal(pxDecimals(141.64, 3), 2);
  assert.equal(pxDecimals(99.5, 3), 3);
  assert.equal(pxDecimals(61709, 5), 0);
});

test("spot allows eight decimals less the lot", () => {
  assert.equal(tickAt(0.0026373, 0, 8), 0.0000001);
  assert.equal(snapPx(0.00263734, 0, 8), 0.0026373);
  // the same price on a perp grid stops at six decimals
  assert.equal(tickAt(0.0026373, 0), 0.000001);
});

test("a price snaps to the nearest tick", () => {
  assert.equal(snapPx(141.637, 3), 141.64);
  assert.equal(snapPx(99.50049, 3), 99.5);
  assert.equal(snapPx(61709.4, 5), 61709);
  assert.equal(snapPx(61709.6, 5), 61710);
  // integers are always valid, whatever their figures
  assert.equal(snapPx(123456.7, 5), 123457);
});

test("dragging down through 100 switches to the finer tick", () => {
  assert.equal(snapPx(100.004, 3), 100);
  assert.equal(snapPx(99.9996, 3), 100);
  assert.equal(snapPx(99.9994, 3), 99.999);
  let previous = Infinity;
  let firstBelow = null;
  for (let k = 0; k <= 600; k++) {
    const px = snapPx((1_000_300 - k) / 10_000, 3);
    const decimals = px >= 100 ? 2 : 3;
    assert.ok(Math.abs(px * 10 ** decimals - Math.round(px * 10 ** decimals)) < 1e-6, `${px} is off the grid`);
    assert.equal(Number(px.toPrecision(5)), px, `${px} has more than 5 figures`);
    assert.ok(px <= previous, `${px} went up`);
    if (px < 100 && firstBelow === null) firstBelow = px;
    previous = px;
  }
  assert.equal(firstBelow, 99.999);
});

test("what is not a price snaps to zero", () => {
  for (const px of [0, -1, NaN, Infinity]) {
    assert.equal(snapPx(px, 3), 0, `${px}`);
    assert.equal(pxDecimals(px, 3), 0, `${px}`);
  }
});

test("a grid price gives way to a tag on its row", () => {
  // a tag is 14 px tall and a grid price 10: closer than 13 px and one shows through the other
  const tags = [85.5, 43.5];
  assert.equal(axisLabelFree(120.5, tags), true);
  assert.equal(axisLabelFree(98.5, tags), true, "13 px away is clear");
  assert.equal(axisLabelFree(97.5, tags), false, "12 px away is under the tag's edge");
  assert.equal(axisLabelFree(85.5, tags), false);
  assert.equal(axisLabelFree(40.5, tags), false, "the second tag counts too");
  assert.equal(axisLabelFree(85.5, []), true, "no tag, nothing to give way to");
});

test("a long's stop stays below the price and its take-profit above", () => {
  assert.equal(moveProblem("sl", true, 99, 100), null);
  assert.match(moveProblem("sl", true, 100, 100), /long's stop must stay below/);
  assert.match(moveProblem("sl", true, 101, 100), /below/);
  assert.equal(moveProblem("tp", true, 101, 100), null);
  assert.match(moveProblem("tp", true, 100, 100), /long's take-profit must stay above/);
  assert.match(moveProblem("tp", true, 99, 100), /above/);
});

test("a short's stop stays above the price and its take-profit below", () => {
  assert.equal(moveProblem("sl", false, 101, 100), null);
  assert.match(moveProblem("sl", false, 100, 100), /short's stop must stay above/);
  assert.match(moveProblem("sl", false, 99, 100), /above/);
  assert.equal(moveProblem("tp", false, 99, 100), null);
  assert.match(moveProblem("tp", false, 100, 100), /short's take-profit must stay below/);
  assert.match(moveProblem("tp", false, 101, 100), /below/);
});

test("a buy limit rests below the last price and a sell limit above", () => {
  assert.equal(moveProblem("limit", true, 99, 100), null);
  assert.match(moveProblem("limit", true, 100, 100), /buy limit must stay below the last price/);
  assert.match(moveProblem("limit", true, 101, 100), /below/);
  assert.equal(moveProblem("limit", false, 101, 100), null);
  assert.match(moveProblem("limit", false, 100, 100), /sell limit must stay above the last price/);
  assert.match(moveProblem("limit", false, 99, 100), /above/);
});

test("without a last price the core decides, a price of zero never goes", () => {
  assert.equal(moveProblem("sl", true, 99, 0), null);
  assert.equal(moveProblem("limit", false, 99, NaN), null);
  assert.match(moveProblem("tp", true, 0, 100), /above zero/);
});

test("distance in bps is signed, percent is a hundredth of it", () => {
  near(distanceBps(101, 100), 100, "one percent up");
  near(distanceBps(99, 100), -100, "one percent down");
  near(distanceBps(100.05, 100), 5, "five bps");
  assert.ok(Number.isNaN(distanceBps(100, 0)), "no reference");
});

test("pnl at the level is size times the move, signed by the side", () => {
  // long 2 from 100
  near(triggerPnl(110, 100, 2), 20, "long take-profit");
  near(triggerPnl(95, 100, 2), -10, "long stop");
  // short 2 from 100
  near(triggerPnl(90, 100, -2), 20, "short take-profit");
  near(triggerPnl(105, 100, -2), -10, "short stop");
});

test("ema starts at the plain average of its first closes", () => {
  series(ema(closes(1, 2, 3, 4, 5, 6), 3), [null, null, 2, 3, 4, 5]);
  // weight 2/3: 10.5, then 10.5 + 1.5 * 2/3, 11.5 - 0.5 * 2/3, 67/6 + 11/6 * 2/3
  series(ema(closes(10, 11, 12, 11, 13), 2), [null, 10.5, 11.5, 67 / 6, 223 / 18]);
});

test("ema draws nothing before n candles", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => 100 + i);
  series(ema(closes(...twenty.slice(0, 19)), 20), Array(19).fill(null));
  series(ema(closes(...twenty), 20), [...Array(19).fill(null), 109.5]);
  series(ema([], 20), []);
});

test("vwap starts at 00:00 UTC", () => {
  const candles = [candle(hour(25, 22), 12, 8, 10, 5), candle(hour(25, 23), 14, 10, 12, 1), candle(hour(26, 0), 21, 18, 21, 2), candle(hour(26, 1), 33, 27, 30, 3)];
  // typical price (h + l + c) / 3: 20 x 2, then 30 x 3
  series(vwap(candles), [null, null, 20, 26]);
});

test("vwap starts at the first candle when the day began before it", () => {
  series(vwap([candle(hour(26, 5), 11, 9, 10, 1), candle(hour(26, 6), 13, 11, 12, 3)]), [10, 11.5]);
});

test("vwap waits for traded volume", () => {
  series(vwap([candle(hour(26, 5), 11, 9, 10, 0), candle(hour(26, 6), 13, 11, 12, 2), candle(hour(26, 7), 15, 13, 14, 2)]), [null, 12, 13]);
  series(vwap([]), []);
});

test("the indicator choice survives its stored text", () => {
  const choice = { vwap: true, ema20: false, ema50: true };
  assert.equal(formatIndicators(choice), "vwap,ema50");
  assert.deepEqual(parseIndicators(formatIndicators(choice)), choice);
  assert.deepEqual(parseIndicators(null), NO_INDICATORS);
  assert.deepEqual(parseIndicators("ema20,macd"), { vwap: false, ema20: true, ema50: false });
  assert.equal(formatIndicators(NO_INDICATORS), "");
});

test("indicator lines are recomputed only when the candles change", () => {
  const linesOf = indicatorMemo();
  const on = { vwap: true, ema20: true, ema50: false };
  const candles = closes(...Array.from({ length: 30 }, (_, i) => 100 + (i % 7)));
  const first = linesOf(candles, on);
  assert.equal(first.ema50, null, "a line that is off is not computed");
  assert.equal(first.ema20.length, 30);
  assert.equal(linesOf(candles, { ...on }), first, "same candles, same choice");
  const longer = [...candles, candle(30 * 60_000, 120, 120, 120)];
  const grown = linesOf(longer, on);
  assert.notEqual(grown, first, "a new candle");
  assert.equal(linesOf(longer, on), grown, "asked again on the next frame");
  // the candle being built, changed in place in the same array
  longer[30].c = longer[30].h = 130;
  const moved = linesOf(longer, on);
  assert.notEqual(moved, grown, "the last candle changed");
  assert.notEqual(moved.ema20[30], grown.ema20[30]);
  assert.notEqual(linesOf(longer, { ...on, ema50: true }), moved, "another choice");
});
