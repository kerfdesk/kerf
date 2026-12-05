import assert from "node:assert/strict";
import { test } from "node:test";
import { anchoredVwap, AVWAP_BANDS, candleAt } from "../src/avwap.ts";

const MIN = 60_000;
const candle = (i, h, l, c, v) => ({ t: i * MIN, o: c, h, l, c, v, n: 1 });

function near(actual, expected, what, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) < eps, `${what}: ${actual} is not ${expected}`);
}

test("the candle that holds a time: the one that opened at or before it and has not closed", () => {
  const candles = [candle(0, 1, 1, 1, 1), candle(1, 1, 1, 1, 1), candle(2, 1, 1, 1, 1)];
  assert.equal(candleAt(candles, MIN, 0), 0);
  assert.equal(candleAt(candles, MIN, MIN - 1), 0);
  assert.equal(candleAt(candles, MIN, MIN), 1);
  assert.equal(candleAt(candles, MIN, 3 * MIN - 1), 2);
  assert.equal(candleAt(candles, MIN, 3 * MIN), -1, "after the last one closed");
  assert.equal(candleAt(candles, MIN, -1), -1, "before the first one opened");
  assert.equal(candleAt([], MIN, 0), -1);
  assert.equal(candleAt(candles, MIN, Number.NaN), -1);
});

test("the anchored VWAP: the volume-weighted typical price from the anchor and its deviation, nothing before the anchor", () => {
  // typical prices 10, 12, 15 with volumes 1, 3, 2
  const candles = [candle(0, 11, 9, 10, 1), candle(1, 13, 11, 12, 3), candle(2, 16, 14, 15, 2)];
  const line = anchoredVwap(candles, MIN, MIN + 30_000);
  assert.ok(line);
  assert.equal(line.start, 1, "a time inside a candle anchors on that candle");
  assert.equal(line.vwap[0], null);
  assert.equal(line.sd[0], null);
  near(line.vwap[1], 12, "at the anchor");
  near(line.sd[1], 0, "no deviation with one candle");
  // (12 x 3 + 15 x 2) / 5, and the weighted variance (3 x 1.2^2 + 2 x 1.8^2) / 5
  near(line.vwap[2], 13.2, "vwap");
  near(line.sd[2], Math.sqrt(2.16), "deviation");
  assert.equal(AVWAP_BANDS.length, 2);
  near(line.bands[0].upper[2], 13.2 + Math.sqrt(2.16), "+1 sigma");
  near(line.bands[0].lower[2], 13.2 - Math.sqrt(2.16), "-1 sigma");
  near(line.bands[1].upper[2], 13.2 + 2 * Math.sqrt(2.16), "+2 sigma");
  near(line.bands[1].lower[2], 13.2 - 2 * Math.sqrt(2.16), "-2 sigma");
  // the first candle is not part of it
  const wide = anchoredVwap(candles, MIN, 0);
  near(wide.vwap[2], (10 * 1 + 12 * 3 + 15 * 2) / 6, "anchored on the first candle");
});

test("an anchor that is not among the candles has no line; a candle with no volume adds nothing", () => {
  const candles = [candle(5, 11, 9, 10, 1), candle(6, 13, 11, 12, 1)];
  assert.equal(anchoredVwap(candles, MIN, 0), null, "older than the first candle loaded: its volume is not known");
  assert.equal(anchoredVwap(candles, MIN, 7 * MIN), null, "after the last");
  const quiet = [candle(0, 11, 9, 10, 0), candle(1, 13, 11, 12, 2), candle(2, 13, 11, 12, 0)];
  const line = anchoredVwap(quiet, MIN, 0);
  assert.equal(line.vwap[0], null, "nothing has traded yet");
  near(line.vwap[1], 12, "starts with the first volume");
  near(line.vwap[2], 12, "a silent candle keeps the line");
  assert.equal(anchoredVwap([candle(0, 11, 9, 10, Number.NaN)], MIN, 0).vwap[0], null, "a volume that is not a number is no volume");
});

test("the running deviation agrees with the one computed from all the candles at once", () => {
  let seed = 12345;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 4294967296;
  };
  const candles = [];
  let px = 100;
  for (let i = 0; i < 500; i++) {
    px += (rnd() - 0.5) * 2;
    const h = px + rnd();
    const l = px - rnd();
    candles.push(candle(i, h, l, px, 0.1 + rnd() * 50));
  }
  const line = anchoredVwap(candles, MIN, 100 * MIN);
  for (const i of [100, 101, 250, 499]) {
    let w = 0;
    let sum = 0;
    for (let j = 100; j <= i; j++) {
      const p = (candles[j].h + candles[j].l + candles[j].c) / 3;
      w += candles[j].v;
      sum += candles[j].v * p;
    }
    const mean = sum / w;
    let spread = 0;
    for (let j = 100; j <= i; j++) {
      const p = (candles[j].h + candles[j].l + candles[j].c) / 3;
      spread += candles[j].v * (p - mean) ** 2;
    }
    near(line.vwap[i], mean, `vwap at ${i}`, 1e-9);
    near(line.sd[i], Math.sqrt(spread / w), `deviation at ${i}`, 1e-9);
  }
});
