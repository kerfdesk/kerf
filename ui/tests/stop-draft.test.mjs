// (the screen audit of 1.3.0, U-3) The price of a stop belongs to the market it was typed for, in every form that has one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makerRefusal } from "../src/components/ticket/rules.ts";
import { DEFAULT_ENTRY_FORM, stopDraftOf } from "../src/entry.ts";
import { stopMissing, stopProblem, withoutStopPrice } from "../src/stopDraft.ts";

const px = { on: true, mode: "px", stop: "44427", tp: "4" };
const pct = { on: true, mode: "pct", stop: "2", tp: "4" };

test("a stop's price is gone with its market, its switch and its take-profit in percent stay; a distance holds for any market", () => {
  assert.deepEqual(withoutStopPrice(px), { on: true, mode: "px", stop: "", tp: "4" });
  assert.equal(withoutStopPrice(pct), pct);
  const typed = { ...DEFAULT_ENTRY_FORM, stopDraft: px, stopFor: "BTC" };
  assert.equal(stopDraftOf(typed, "BTC"), px);
  assert.equal(stopDraftOf(typed, "ETH").stop, "");
  assert.equal(stopDraftOf({ ...typed, stopDraft: pct }, "ETH"), pct);
});

test("a stop that is on and has no value holds the ticket's button, with the reason", () => {
  assert.equal(stopMissing(withoutStopPrice(px)), "price");
  assert.equal(stopMissing({ ...pct, stop: "" }), "distance");
  assert.equal(stopMissing({ ...px, on: false, stop: "" }), null);
  assert.equal(stopMissing(px), null);
  const fine = { hasMarket: true, sizeProblem: null, riskMode: false, planReady: false, planError: "", planShown: false, orderUsd: 100, sellProblem: null, margin: null, chaseProblem: null, guardProblem: null };
  assert.equal(makerRefusal(fine), null);
  assert.equal(makerRefusal({ ...fine, stopMissing: "price" }), "Enter the stop's price, or switch the stop off.");
});

test("a stop or a take-profit the core refuses is said by the form, in the core's words", () => {
  const draft = (patch) => ({ on: true, mode: "pct", stop: "2", tp: "", ...patch });
  const far = "The stop distance must be below 50%.";
  for (const stop of ["50", "120", "60000"]) assert.equal(stopProblem(draft({ stop }), true, 64), far, stop);
  assert.equal(stopProblem(draft({ stop: "49.9" }), true, 64), null);
  assert.equal(stopProblem(draft({ stop: "" }), true, 64), "Enter the stop's distance, or switch the stop off.");
  assert.equal(stopProblem(draft({ on: false, stop: "120" }), true, 64), null, "a stop that is off is nobody's concern");
  // a price on the wrong side; with no price of the market there is nothing to compare it with
  assert.equal(stopProblem(draft({ mode: "px", stop: "65" }), true, 64), "A long's stop must be below the price.");
  assert.equal(stopProblem(draft({ mode: "px", stop: "60" }), false, 64), "A short's stop must be above the price.");
  assert.equal(stopProblem(draft({ mode: "px", stop: "60" }), true, 64), null);
  assert.equal(stopProblem(draft({ mode: "px", stop: "65" }), true, null), null);
  // the take-profit: 0 to 500 %, a short's below 100 %
  const tp = "The take-profit distance must be between 0 and 500%.";
  assert.equal(stopProblem(draft({ tp: "500" }), true, 64), tp);
  assert.equal(stopProblem(draft({ tp: "-3" }), true, 64), tp);
  assert.equal(stopProblem(draft({ tp: "120" }), true, 64), null);
  assert.equal(stopProblem(draft({ tp: "120" }), false, 64), "A short's take-profit distance must be below 100%.");
  assert.equal(stopProblem(draft({ tpMode: "ladder", ladder: [{ distance: "120", share: "50" }] }), false, 64), "Rung 1: a short's take-profit distance must be below 100%.");
  const fine = { hasMarket: true, sizeProblem: null, riskMode: false, planReady: false, planError: "", planShown: false, orderUsd: 100, sellProblem: null, margin: null, chaseProblem: null, guardProblem: null };
  assert.equal(makerRefusal({ ...fine, stopProblem: far }), far);
});
