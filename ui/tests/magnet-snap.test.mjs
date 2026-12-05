// The wick magnet (M toggles it, Ctrl held turns it over for a click) and the Measure tool's readout.
import assert from "node:assert/strict";
import { test } from "node:test";
import { magnetActive, snapToCandle } from "../src/magnetSnap.ts";
import { magnetPrice } from "../src/chartNav.ts";
import { measure, measureLines, spanText } from "../src/measure.ts";

const candle = { o: 100, h: 106, l: 97, c: 103 };

test("the magnet is the saved choice turned over while Ctrl is held", () => {
  assert.equal(magnetActive(false, false), false);
  assert.equal(magnetActive(true, false), true);
  assert.equal(magnetActive(true, true), false, "Ctrl turns an armed magnet off");
  assert.equal(magnetActive(false, true), true, "and a magnet that is off on");
});

test("a point snaps to the nearest of the candle's open, high, low and close", () => {
  assert.deepEqual(snapToCandle(candle, 105, 10), { px: 106, field: "h" });
  assert.deepEqual(snapToCandle(candle, 98.2, 10), { px: 97, field: "l" });
  assert.deepEqual(snapToCandle(candle, 101, 10), { px: 100, field: "o" });
  assert.deepEqual(snapToCandle(candle, 102.4, 10), { px: 103, field: "c" });
  // above the high and below the low: the wick's end
  assert.deepEqual(snapToCandle(candle, 130, 10), { px: 106, field: "h" });
  assert.deepEqual(snapToCandle(candle, 10, 10), { px: 97, field: "l" });
});

test("a reach keeps a point that is far from every level where it is; no candle or scale leaves it too", () => {
  assert.deepEqual(snapToCandle(candle, 120, 10, 14), { px: 120, field: null }, "14 px is 1.4 price units: the high is 14 away");
  assert.deepEqual(snapToCandle(candle, 107.2, 10, 14), { px: 106, field: "h" });
  assert.deepEqual(snapToCandle(null, 5, 10), { px: 5, field: null });
  assert.deepEqual(snapToCandle(candle, 5, 0), { px: 5, field: null });
  assert.deepEqual(snapToCandle(undefined, 5, 10), { px: 5, field: null });
});

test("the desk's own magnet and this one agree", () => {
  for (const px of [96, 98, 100.4, 101.6, 104.4, 105.5, 109]) assert.equal(snapToCandle(candle, px, 7, 14).px, magnetPrice(candle, px, 7, 14), `at ${px}`);
});

test("a measurement: the move in price, percent and bps, the candles and the time", () => {
  const m = measure({ t: 0, px: 100 }, { t: 3_600_000 * 2 + 5 * 60_000, px: 101.25 }, 5 * 60_000);
  assert.equal(m.dPx, 1.25);
  assert.equal(m.pct, 1.25);
  assert.equal(m.bps, 125);
  assert.equal(m.bars, 25);
  assert.equal(m.up, true);
  const down = measure({ t: 1_000_000, px: 200 }, { t: 0, px: 190 }, 60_000);
  assert.equal(down.dPx, -10);
  assert.equal(down.pct, -5);
  assert.equal(down.up, false);
  assert.ok(down.bars < 0, "measured against the time axis");
  assert.equal(measure({ t: 0, px: 0 }, { t: 0, px: 5 }, 0).bps, 0);
});

test("the readout lines carry their signs; the length of a span is minutes and hours", () => {
  const up = measureLines(measure({ t: 0, px: 100 }, { t: 3_900_000, px: 101.25 }, 60_000), (abs) => abs.toFixed(2));
  assert.deepEqual(up, ["+1.25 (+1.25%)", "+125.0 bps", "65 bars · 1h 05m"]);
  const down = measureLines(measure({ t: 0, px: 100 }, { t: 60_000, px: 99.5 }, 60_000), (abs) => abs.toFixed(2));
  assert.deepEqual(down, ["-0.50 (-0.50%)", "-50.0 bps", "1 bar · 1m"]);
  assert.equal(spanText(30_000), "30s");
  assert.equal(spanText(2 * 86_400_000 + 3 * 3_600_000), "2d 3h");
  assert.equal(spanText(-45 * 60_000), "45m");
});
