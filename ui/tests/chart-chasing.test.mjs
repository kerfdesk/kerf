// The order a Smart Maker or a Chase Exit is moving, as the candle chart draws it. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chartLevels } from "../src/chart.ts";
import { chasingLevels, ordersLessChased } from "../src/chartChasing.ts";
import { chasingMarks } from "../src/chasing.ts";

const order = (over = {}) => ({ oid: 1, coin: "BTC", is_buy: true, px: "60664", sz: "0.01648", orig_sz: "0.01648", owner: "chase#7", reduce_only: false, t_ms: 1, ...over });
const chase = (over = {}) => ({ id: 7, coin: "BTC", is_buy: true, outcome: null, resting_px: "60664", resting_sz: "0.01648", stats: { requotes: 2 }, ...over });

test("a chased order is a line of its own with the task's words and the order's size, on the side it rests on", () => {
  const marks = chasingMarks({ chases: [chase(), chase({ id: 9, is_buy: false, resting_px: "60700", resting_sz: "0.5" })], chase_exits: [9] });
  const levels = chasingLevels("BTC", marks);
  assert.deepEqual(levels, [
    { px: 60664, label: "CHASING BID $1.0K", tone: "buy", chasing: "bid", placement: "local" },
    { px: 60700, label: "CHASING ASK $30.4K", tone: "sell", chasing: "ask", placement: "local" },
  ]);
  assert.deepEqual(chasingLevels("ETH", marks), [], "another market has none");
  assert.ok(levels.every((level) => level.move === undefined), "the task moves it: it has no grip");
});

test("the plain line of the same order is left out: the chart never draws a chased order twice", () => {
  const marks = chasingMarks({ chases: [chase()], chase_exits: [] });
  const orders = [order(), order({ oid: 2, owner: "manual", px: "60600", movable: true }), order({ oid: 3, coin: "ETH", owner: "chase#7" }), order({ oid: 4, owner: "chase#7", tpsl: "sl", trigger_px: "60000" })];
  const rest = ordersLessChased("BTC", orders, marks);
  assert.deepEqual(rest.map((o) => o.oid), [2, 3, 4], "the task's resting order goes; a manual order, another market's and a trigger stay");
  const levels = [...chartLevels("BTC", rest, [], []), ...chasingLevels("BTC", marks)];
  assert.deepEqual(levels.map((level) => level.label).sort(), ["BUY $999", "CHASING BID $1.0K", "SL"].sort());
  // with no task working, every order is drawn as it always was
  assert.deepEqual(ordersLessChased("BTC", orders, []), orders);
  assert.deepEqual(ordersLessChased("BTC", undefined, marks), []);
});

test("the line follows a re-quote: the task's new resting price is where it stands, whatever the order list still says", () => {
  const before = chasingLevels("BTC", chasingMarks({ chases: [chase()], chase_exits: [] }));
  const after = chasingLevels("BTC", chasingMarks({ chases: [chase({ resting_px: "60668", stats: { requotes: 3 } })], chase_exits: [] }));
  assert.equal(before[0].px, 60664);
  assert.equal(after[0].px, 60668);
  // the order list has not caught up: the old order of the task is not drawn as a second line
  assert.deepEqual(ordersLessChased("BTC", [order()], chasingMarks({ chases: [chase({ resting_px: "60668" })], chase_exits: [] })), []);
});

test("a task between two orders, or finished, has no line", () => {
  assert.deepEqual(chasingLevels("BTC", chasingMarks({ chases: [chase({ resting_px: null, resting_sz: null })], chase_exits: [] })), []);
  assert.deepEqual(chasingLevels("BTC", chasingMarks({ chases: [chase({ outcome: "done" })], chase_exits: [] })), []);
});
