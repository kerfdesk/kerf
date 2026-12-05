// Dollars into a size on the lot grid, the way the core does it, and the guard that keeps a
// kill switch from going out twice. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIN_ORDER_USD, floorCents, floorUsd, singleFlight, sizeForUsd } from "../src/order.ts";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

test("a size in dollars is rounded down to the lot", () => {
  // $11.50 of ETH at 1,668.7 with a lot of 0.0001: 0.00689... is 0.0068, never 0.0069
  near(sizeForUsd(11.5, 1668.7, 4), 0.0068);
  near(sizeForUsd(11.9, 1668.7, 4), 0.0071);
  near(sizeForUsd(1000, 59_956, 5), 0.01667);
  near(sizeForUsd(1000, 0.071912, 0), 13_905);
  near(sizeForUsd(1000, 147.47, 3), 6.781);
  // exactly on the grid stays there, whatever the floating point makes of the division
  near(sizeForUsd(7, 100, 2), 0.07);
  near(sizeForUsd(1000, 100, 3), 10);
});

test("a $10 request is not rounded under the exchange's minimum", () => {
  // the core's own example: $10 at 128.00 is 0.079 (about $10.11), not 0.078 (about $9.98)
  near(sizeForUsd(10, 128, 3), 0.079);
  assert.ok(sizeForUsd(10, 128, 3) * 128 >= MIN_ORDER_USD);
  // a lot too coarse for that: one more would be over 110% of the request, so it stays down
  near(sizeForUsd(10, 6, 0), 1);
  assert.equal(sizeForUsd(10, 59_956, 3), 0, "less than one lot is nothing to send");
  // under $10 nothing is bumped: the form says the minimum instead
  near(sizeForUsd(9.99, 128, 3), 0.078);
});

test("no size for a request or a price that is not one", () => {
  for (const [usd, px] of [
    [0, 100],
    [-5, 100],
    [NaN, 100],
    [Infinity, 100],
    [100, 0],
    [100, -1],
    [100, NaN],
    [100, Infinity],
  ]) {
    assert.equal(sizeForUsd(usd, px, 2), 0, `${usd} at ${px}`);
  }
});

test("a quick size is rounded down: cents, whole dollars from $100", () => {
  assert.equal(floorUsd(99.999), 99.99);
  assert.equal(floorUsd(100.99), 100);
  assert.equal(floorUsd(1234.56), 1234);
  assert.equal(floorUsd(0.07), 0.07);
  assert.equal(floorUsd(0), 0);
  assert.equal(floorUsd(-3), 0);
  assert.equal(floorUsd(NaN), 0);
  assert.equal(floorCents(1234.567), 1234.56);
  assert.equal(floorCents(0.29), 0.29, "0.29 * 100 is 28.999999999999996");
});

test("a request on its way is not sent a second time", async () => {
  let sent = 0;
  let answer;
  const changes = [];
  const cancelAll = singleFlight(
    () => {
      sent += 1;
      return new Promise((resolve) => (answer = resolve));
    },
    (busy) => changes.push(busy),
  );
  assert.equal(cancelAll.busy(), false);
  const first = cancelAll();
  // a double click, then a hotkey, before the core has answered
  const second = cancelAll();
  const third = cancelAll();
  assert.equal(sent, 1, "one request, whoever asked");
  assert.equal(second, first, "the later callers wait for the same answer");
  assert.equal(third, first);
  assert.equal(cancelAll.busy(), true);
  assert.deepEqual(changes, [true]);
  answer({ engines: 2, orders: 3 });
  assert.deepEqual(await second, { engines: 2, orders: 3 });
  assert.equal(cancelAll.busy(), false);
  assert.deepEqual(changes, [true, false]);
  // answered: the next press is a new request
  const again = cancelAll();
  assert.equal(sent, 2);
  answer({ engines: 0, orders: 0 });
  await again;
});

test("a failed request frees the switch for the next press", async () => {
  let sent = 0;
  const flatten = singleFlight((body) => {
    sent += 1;
    return sent === 1 ? Promise.reject(new Error("No answer from the local KERF engine.")) : Promise.resolve(body);
  });
  await assert.rejects(flatten({ sell_spot: true }), /No answer/);
  assert.equal(flatten.busy(), false);
  assert.deepEqual(await flatten({ sell_spot: false }), { sell_spot: false }, "the arguments of the new press, not of the failed one");
  // a request that throws before it is sent rejects like one that failed
  const broken = singleFlight(() => {
    throw new Error("could not build the request");
  });
  await assert.rejects(broken(), /could not build/);
  assert.equal(broken.busy(), false);
});
