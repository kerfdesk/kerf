// The refusal of a non-trading action while algorithms work, as the page reads it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nonTradingHold } from "../src/priority.ts";

const CORE =
  "updateLeverage waits: 2 algorithms with working orders. On Hyperliquid an action that is not an order or a cancel puts every order and cancel of the account behind in the queue until it is committed, so the desk does not send one while its algorithms work. Stop them or let them finish, or allow it for 30 s (POST /api/priority/allow)";

test("the hold is read from the core's refusal, without the hint for API clients", () => {
  const hold = nonTradingHold(CORE);
  assert.match(hold, /^Not sent: 2 algorithms with working orders\. On Hyperliquid/);
  assert.match(hold, /Stop them or let them finish\.$/);
  assert.ok(!hold.includes("/api/"));
  assert.match(nonTradingHold("BTC: leverage not changed: setReferrer waits: 1 algorithm with working orders. x"), /^Not sent: 1 algorithm with working orders\. x\.$/);
});

test("any other error is not a hold", () => {
  assert.equal(nonTradingHold("Hyperliquid refused: leverage too high"), null);
  assert.equal(nonTradingHold(""), null);
  assert.equal(nonTradingHold(null), null);
});
