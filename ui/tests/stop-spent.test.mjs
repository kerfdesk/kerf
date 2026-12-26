// The prices of the ticket's stop go with the position they were typed for (src/stopSpent.ts), and a plan is asked as the order goes: resting or taking.
import assert from "node:assert/strict";
import { test } from "node:test";
import { closedSince, heldOn, watchClosed } from "../src/stopSpent.ts";
import { stopByDistance } from "../src/stopDraft.ts";
import { planRequest } from "../src/plan.ts";
import { pctOfPower } from "../src/leanTicket.ts";

test("only a position that was there and is gone, on the same market and the same desk, is a closed one", () => {
  const was = heldOn("ETH", [{ coin: "ETH", szi: "-0.5" }], 1);
  assert.equal(was.held, true);
  assert.equal(closedSince(was, heldOn("ETH", [], 1)), true);
  assert.equal(closedSince(was, heldOn("ETH", [{ coin: "ETH", szi: "0" }], 1)), true);
  assert.equal(closedSince(was, heldOn("ETH", [{ coin: "ETH", szi: "-0.1" }], 1)), false, "a part of it is still held");
  assert.equal(closedSince(was, heldOn("BTC", [], 1)), false, "the ticket went to another market");
  assert.equal(closedSince(was, heldOn("ETH", [], 2)), false, "another desk");
  assert.equal(closedSince(null, heldOn("ETH", [], 1)), false);
});

test("a window is told once per close, and a desk that says nothing has closed nothing", () => {
  let told = 0;
  let hear = () => {};
  let now = heldOn("ETH", [{ coin: "ETH", szi: "1" }], 1);
  watchClosed({ subscribe: (one) => ((hear = one), () => {}), now: () => now, spent: () => (told += 1) });
  hear();
  now = null;
  hear();
  assert.equal(told, 0);
  now = heldOn("ETH", [], 1);
  hear();
  hear();
  assert.equal(told, 1);
});

test("a stop typed as a price goes back to percent with its switch as it was; one in percent stays as typed", () => {
  assert.deepEqual(stopByDistance({ on: true, mode: "px", stop: "46750", tp: "49000" }), { on: true, mode: "pct", stop: "2", tp: "" });
  assert.equal(stopByDistance({ on: false, mode: "px", stop: "46750", tp: "" }).on, false);
  const own = { on: true, mode: "pct", stop: "1.5", tp: "3" };
  assert.equal(stopByDistance(own), own);
});

test("the plan of a market order is asked as one that takes", () => {
  const form = { sizing: "risk", usd: "", coins: "", risk: "100", riskPct: "", entryPx: "", stop: "46750", tpPx: "", leverage: "" };
  assert.equal(planRequest("BTC", true, form).maker, true);
  assert.equal(planRequest("BTC", true, form, false).maker, false);
});

test("dollars as a percent of the buying power: tenths, one figure under a tenth, nothing while it is not known", () => {
  assert.equal(pctOfPower(100, 94_806), "0.1");
  assert.equal(pctOfPower(47_403, 94_806), "50");
  assert.equal(pctOfPower(10, 94_806), "0.01");
  assert.equal(pctOfPower(100, null), "");
  assert.equal(pctOfPower(NaN, 94_806), "");
});
