// The order a Smart Maker or a Chase Exit is moving: its mark for the book, the DOM ladder and the
// chart, and the live strip of a working task's card. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chaseStrip, chasingByPrice, chasingLabel, chasingMarks } from "../src/chasing.ts";

const near = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} is not ${expected}`);

const savings = (over = {}) => ({ saved_usd: 0, saved_bps: 0, price_saved_usd: 0, fee_saved_usd: 0, filled_sz: 0, filled_usd: 0, taker_fee_bps: 4.5, maker_fee_bps: 1.5, builder_fee_bps: 0.5, ...over });
const chase = (over = {}) => ({
  id: 1,
  coin: "BTC",
  is_buy: true,
  outcome: null,
  total_sz: "0.01648",
  filled_sz: "0",
  resting_px: "60664",
  resting_sz: "0.01648",
  stats: { placed: 1, requotes: 0, alo_rejects: 0, cancels: 0, fills: 0, slices_done: 0 },
  savings: savings(),
  ...over,
});

test("the tag names the side of the book the order rests on", () => {
  assert.equal(chasingLabel(true), "CHASING BID");
  assert.equal(chasingLabel(false), "CHASING ASK");
});

test("a working task with an order on the book has a mark at its resting price", () => {
  const marks = chasingMarks({ chases: [chase({ id: 7, stats: { requotes: 3 } })], chase_exits: [] });
  assert.deepEqual(marks, [{ id: 7, coin: "BTC", side: "bid", px: 60664, sz: 0.01648, label: "CHASING BID", exit: false, requotes: 3 }]);
});

test("a sell rests on the ask, and a Chase Exit is marked as one", () => {
  const [mark] = chasingMarks({ chases: [chase({ id: 9, is_buy: false, resting_px: "60665", resting_sz: "0.5" })], chase_exits: [9] });
  assert.equal(mark.side, "ask");
  assert.equal(mark.label, "CHASING ASK");
  assert.equal(mark.exit, true);
  assert.equal(mark.px, 60665);
  assert.equal(mark.sz, 0.5);
});

test("the mark follows a re-quote: it is read from the task's resting price each time", () => {
  const before = chasingMarks({ chases: [chase()] });
  const after = chasingMarks({ chases: [chase({ resting_px: "60666", stats: { requotes: 1 } })] });
  assert.equal(before[0].px, 60664);
  assert.equal(after[0].px, 60666);
  assert.equal(after[0].requotes, 1);
});

test("no mark for a finished task, for one with nothing resting, or without a state", () => {
  assert.deepEqual(chasingMarks(null), []);
  assert.deepEqual(chasingMarks(undefined), []);
  assert.deepEqual(chasingMarks({}), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ outcome: "done" })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ outcome: "canceled" })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ resting_px: null, resting_sz: null })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ resting_sz: "0" })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ resting_px: "abc" })] }), []);
  // an older core sends no list of exits: the marks are there, none is an exit
  assert.equal(chasingMarks({ chases: [chase()] })[0].exit, false);
});

test("the marks of one market by price", () => {
  const marks = chasingMarks({
    chases: [chase({ id: 1 }), chase({ id: 2, coin: "ETH", resting_px: "3000.5" }), chase({ id: 3, is_buy: false, resting_px: "60670" }), chase({ id: 4 })],
  });
  const btc = chasingByPrice(marks, "BTC");
  assert.deepEqual([...btc.keys()], [60664, 60670]);
  assert.equal(btc.get(60664).id, 1, "two tasks at one price: the first of the state carries the tag");
  assert.equal(btc.get(60670).label, "CHASING ASK");
  assert.equal(chasingByPrice(marks, "ETH").get(3000.5).id, 2);
  assert.equal(chasingByPrice(marks, "SOL").size, 0);
});

test("the strip before the first fill: nothing saved yet, the whole order at the fee edge", () => {
  const strip = chaseStrip(chase());
  assert.equal(strip.label, "CHASING BID");
  assert.equal(strip.px, "60664");
  assert.equal(strip.requotes, 0);
  assert.equal(strip.filledPct, 0);
  assert.equal(strip.savedUsd, null, "a number the core did not send is not shown");
  near(strip.edgeBps, 2.5);
  // 0.01648 x 60,664 = $999.74, 2.5 bps of it
  near(strip.fullUsd, 0.01648 * 60664 * 0.00025);
});

test("the strip of a task filled 40 %: the core's saving so far, plus the fee edge on the rest", () => {
  const strip = chaseStrip(
    chase({
      total_sz: "0.01",
      filled_sz: "0.004",
      resting_px: "60000",
      stats: { placed: 4, requotes: 3, alo_rejects: 0, cancels: 0, fills: 1, slices_done: 0 },
      savings: savings({ saved_usd: 0.12, filled_sz: 0.004, filled_usd: 240 }),
    }),
  );
  assert.equal(strip.filledPct, 40);
  assert.equal(strip.requotes, 3);
  assert.equal(strip.savedUsd, 0.12);
  // the rest: 0.006 x 60,000 = $360 at 2.5 bps = $0.09
  near(strip.fullUsd, 0.12 + 0.09);
});

test("the strip has no projection without a resting price or once nothing is left", () => {
  assert.equal(chaseStrip(chase({ resting_px: null })).fullUsd, null);
  assert.equal(chaseStrip(chase({ filled_sz: "0.01648", savings: savings({ saved_usd: 0.3, filled_sz: 0.01648 }) })).fullUsd, null);
  assert.equal(chaseStrip(chase({ filled_sz: "0.01648", savings: savings({ saved_usd: 0.3, filled_sz: 0.01648 }) })).filledPct, 100);
});

test("the strip is honest when a maker fill is not cheaper: the projection goes down, not up", () => {
  const strip = chaseStrip(chase({ total_sz: "1", filled_sz: "0", resting_px: "100", savings: savings({ taker_fee_bps: 1, maker_fee_bps: 1, builder_fee_bps: 0.5 }) }));
  near(strip.edgeBps, -0.5);
  near(strip.fullUsd, -0.005);
});
