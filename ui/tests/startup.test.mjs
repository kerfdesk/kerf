// The start-up check banner and the dust of a FLATTEN ALL, as words (src/startup.ts). The page is checked in a browser in
// tests/v113-ui-a-visual.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DUST_TITLE, DUST_USD, DUST_WHY, allDust, readStartup, startupText } from "../src/startup.ts";

const check = (extra = {}) => ({ t_ms: 1, positions: 2, orders: 3, stops: 1, interrupted: 0, bots_paused: false, clean: false, ...extra });

test("the start-up banner says what Hyperliquid holds and that nothing of the last session was resumed; a clean check or none says nothing", () => {
  assert.equal(startupText(check()), "Start-up check: Hyperliquid holds 2 position(s), 3 resting order(s), 1 exchange stop(s). No algorithm of the last session was resumed - compare before trading.");
  assert.equal(
    startupText(check({ bots_paused: true })),
    "Start-up check: Hyperliquid holds 2 position(s), 3 resting order(s), 1 exchange stop(s). No algorithm of the last session was resumed - compare before trading. The automation API is on PAUSE BOTS.",
  );
  assert.match(startupText(check({ positions: 0, orders: 0, stops: 0, interrupted: 2 })), /holds 0 position\(s\), 0 resting order\(s\), 0 exchange stop\(s\)\./);
  assert.equal(startupText(check({ clean: true })), null);
  for (const none of [null, undefined]) assert.equal(startupText(none), null);
});

test("state.startup is read as it comes: counts are whole numbers, a value that is no check is none", () => {
  assert.deepEqual(readStartup({ t_ms: 5, positions: 1, orders: 2.9, stops: -3, interrupted: "x", bots_paused: true, clean: false }), { t_ms: 5, positions: 1, orders: 2, stops: 0, interrupted: 0, bots_paused: true, clean: false });
  assert.equal(readStartup({ positions: 1 }), null, "no verdict, no check");
  assert.equal(readStartup({ clean: "false" }), null);
  for (const odd of [undefined, null, 0, "x", [], true]) assert.equal(readStartup(odd), null, JSON.stringify(odd));
  assert.equal(readStartup({ clean: true, bots_paused: "yes" }).bots_paused, false, "only a real true");
});

test("a residual is dust only when every row says so: a normal row keeps the red alert", () => {
  assert.equal(DUST_USD, 10);
  assert.equal(DUST_TITLE, "DUST (< $10)");
  assert.equal(DUST_WHY, "under Hyperliquid's $10 minimum order - nothing more is sent for it; close it from the position row or leave it");
  assert.equal(allDust([{ dust: true }]), true);
  assert.equal(allDust([{ dust: true }, { dust: true }]), true);
  assert.equal(allDust([{ dust: true }, { dust: false }]), false);
  assert.equal(allDust([{ dust: true }, {}]), false);
  assert.equal(allDust([{}]), false, "an older core says nothing: a real residual");
  assert.equal(allDust([]), false, "nothing left is no dust alert at all");
  assert.equal(allDust([{ dust: "true" }]), false);
});
