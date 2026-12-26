// The ticket's first touch is told to the core once, and again only after the gap (src/ticketOpen.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { TICKET_OPEN_GAP_MS, ticketTouch, ticketTouched } from "../src/ticketOpen.ts";

test("a touch is told once a market, and again after the gap", () => {
  const seen = new Map();
  assert.equal(ticketTouch("", 1_000, seen), false, "no market, nothing to tell");
  assert.equal(ticketTouch("BTC", 1_000, seen), true);
  assert.equal(ticketTouch("BTC", 1_000 + TICKET_OPEN_GAP_MS - 1, seen), false);
  assert.equal(ticketTouch("ETH", 1_001, seen), true, "another market is another ticket");
  assert.equal(ticketTouch("BTC", 1_000 + TICKET_OPEN_GAP_MS, seen), true);
  // a clock that went back does not silence the ticket
  assert.equal(ticketTouch("BTC", 10, seen), true);
});

test("the core is asked /api/ticket/open with the market, and a failure is swallowed", async () => {
  const sent = [];
  ticketTouched("xyz:NVDA", (path, body) => {
    sent.push([path, body]);
    return Promise.reject(new Error("no price for xyz:NVDA yet"));
  }, 50_000_000);
  ticketTouched("xyz:NVDA", () => assert.fail("told twice"), 50_000_001);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent, [["/api/ticket/open", { coin: "xyz:NVDA" }]]);
});
