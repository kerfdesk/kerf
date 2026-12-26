// LEDGER 166 (the lead's decision, 23.12): after Stop & flatten, and when its loss limit is hit, a strategy tries its close for up to
// five polls before it is gone. For those seconds its card said "Running". The core marks the view `closing`; the card says so and
// offers no Stop to press again. No DOM: the words are decided in src/scriptStrategy.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { statusWord, stopOffered } from "../src/scriptStrategy.ts";

test("a strategy whose close is still being tried says Closing and offers no Stop; every other card is as it was", () => {
  assert.equal(statusWord({ status: "running", closing: true }), "Closing");
  assert.equal(stopOffered({ status: "running", closing: true }), false);
  // a core that sends no mark (1.3.0), and a strategy at work
  for (const closing of [undefined, false]) {
    assert.equal(statusWord({ status: "running", closing }), "Running");
    assert.equal(stopOffered({ status: "running", closing }), true);
  }
  // one that has left keeps its own word whatever the mark says
  for (const [status, word] of [["stopped", "Stopped"], ["killed", "Killed"], ["failed", "Failed"]]) {
    assert.equal(statusWord({ status, closing: true }), word);
    assert.equal(stopOffered({ status, closing: true }), false);
    assert.equal(stopOffered({ status }), false);
  }
  // the card draws both from these two functions
  const card = readFileSync(new URL("../src/components/StrategiesPanel.tsx", import.meta.url), "utf8");
  assert.match(card, /\{statusWord\(s\)\}/);
  assert.match(card, /\{stopOffered\(s\) && \(/);
  assert.match(card, /data-strategy-closing/);
});
