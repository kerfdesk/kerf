// The Review page's "forecast vs fact": the buckets of the desk's own fit of the queue model as the chart draws them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitBars, fitGap, fitHeadline, fitVerdict } from "../src/queueFit.ts";

const bucket = (i, orders, forecast, filled) => ({ from: i / 10, to: (i + 1) / 10, orders, forecast, filled });
const fit = (over = {}) => ({
  model: { a: -0.3, bh: 1.2, be: 0.2, bd: 3.7 },
  tapes: { a: -0.08, bh: 1.22, be: 0.22, bd: 3.78 },
  orders: 60,
  outcomes: 150,
  shift: -0.2,
  scale: 1.0,
  own_share: 60 / 90,
  tapes_worth_orders: 30,
  samples: 60,
  since_ms: 1,
  complete: true,
  calibration: [
    { horizon_s: 10, forecasts: 0, buckets: Array.from({ length: 10 }, (_, i) => bucket(i, 0, null, null)) },
    { horizon_s: 30, forecasts: 50, buckets: Array.from({ length: 10 }, (_, i) => (i === 6 ? bucket(i, 20, 0.66, 0.6) : i === 8 ? bucket(i, 30, 0.85, 0.9) : bucket(i, 0, null, null))) },
  ],
  ...over,
});

test("every bucket is a bar, the empty ones too; a pointer reads the numbers", () => {
  const bars = fitBars(fit(), 30);
  assert.equal(bars.length, 10);
  assert.deepEqual(bars.map((b) => b.orders).filter(Boolean), [20, 30]);
  assert.equal(bars[6].label, "60-70%");
  assert.equal(bars[6].title, "Forecast 60-70% (mean 66%): 60% filled as a maker within 30 s, of 20 orders");
  assert.equal(bars[0].title, "Forecast 0-10%: no orders");
  assert.equal(bars[0].filled, null);
  assert.deepEqual(fitBars(fit(), 45), []);
  assert.deepEqual(fitBars(null, 30), []);
});

test("the gap is the buckets' mean distance, by their orders", () => {
  const bars = fitBars(fit(), 30);
  assert.ok(Math.abs(fitGap(bars) - (0.06 * 20 + 0.05 * 30) / 50) < 1e-12);
  assert.equal(fitGap(fitBars(fit(), 10)), null);
  assert.match(fitVerdict(bars, 30), /^50 orders · forecast and fact 5 points apart on average\./);
  assert.equal(fitVerdict(fitBars(fit(), 10), 10), "No order has lived through 10 s yet.");
});

test("the headline says whose model it is", () => {
  assert.equal(fitHeadline(fit()), "Fitted on 60 Smart Maker orders of this desk: they have 67% of the say, the recorded tapes the rest.");
  assert.match(fitHeadline(fit({ orders: 0, own_share: 0 })), /^The model of the recorded tapes/);
  assert.equal(fitHeadline(fit({ orders: 0, complete: false })), "Reading the journal's orders.");
});
