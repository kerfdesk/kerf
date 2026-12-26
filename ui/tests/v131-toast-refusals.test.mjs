// v1.3.1 (look-131, L): which card goes when a fifth toast comes. Without a browser: the store of src/toast.ts alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dismissToast, orderToast, SENT_REFUSED_MS, shownToasts, startToast, takeBackSent, toast } from "../src/toast.ts";

// TASK part R, point 13: PAPER refuses for margin a moment after the desk said the order was sent, and both cards were shown at once.
test("the card that said an order was sent goes when the exchange refuses that order: the market as a word of its own, within a few seconds, a sent order only", () => {
  const clear = () => { for (const shown of [...shownToasts()]) dismissToast(shown.id); };
  const texts = () => shownToasts().map((shown) => shown.text);
  clear();
  orderToast("ETH: BUY 136.8878 at market, no worse than 1,470.5 (50 bps from the best price)");
  orderToast("Limit order sent: buy 0.5 SOL at $84.10");
  orderToast("1-click: Buy $100 ETHFI post-only @ 1.2 placed");
  startToast("ETH: Smart Maker #4 started, buy $500");
  assert.equal(takeBackSent("ETH"), true);
  assert.deepEqual(texts(), ["ETH: Smart Maker #4 started, buy $500", "1-click: Buy $100 ETHFI post-only @ 1.2 placed", "Limit order sent: buy 0.5 SOL at $84.10"], "ETHFI is another market, a task that started is not a sent order");
  assert.equal(takeBackSent("SOL"), true, "the market inside the sentence");
  assert.equal(takeBackSent("ETHFI"), true);
  assert.equal(takeBackSent("BTC"), false, "nothing of that market");
  assert.equal(takeBackSent(""), false);
  assert.deepEqual(texts(), ["ETH: Smart Maker #4 started, buy $500"]);
  // a card older than the answer can be: it stays
  clear();
  orderToast("ETH: SELL 1 at market, no worse than 1,400");
  const shown = shownToasts()[0];
  assert.equal(takeBackSent("ETH", shown.at + SENT_REFUSED_MS + 1), false, "too long ago to be that order's answer");
  assert.equal(takeBackSent("ETH", shown.at + SENT_REFUSED_MS), true);
  clear();
});

// v1.3.1 (look-131, L): four cards are shown, and a fifth pushed the oldest out whatever it said. A refusal ("Buy not sent: ...", shown for 7 or
// 8 s) followed by four confirmations within a second was gone before it could be read, and the person took the order for sent.
test("a refusal is not pushed out by confirmations: the card that goes is the oldest of the least important", () => {
  const clear = () => { for (const shown of [...shownToasts()]) dismissToast(shown.id); };
  clear();
  toast("Buy not sent: the price is stale", "warn");
  toast("Sell not sent: no connection to the engine", "error");
  for (const n of [1, 2, 3, 4]) toast(`Layout ${n} saved`, "ok");
  const texts = () => shownToasts().map((shown) => shown.text);
  assert.equal(shownToasts().length, 4, "four cards at most");
  assert.ok(texts().includes("Buy not sent: the price is stale"), `the warning is still shown (${texts().join(" | ")})`);
  assert.ok(texts().includes("Sell not sent: no connection to the engine"), `the error is still shown (${texts().join(" | ")})`);
  assert.deepEqual(texts().filter((text) => text.startsWith("Layout")), ["Layout 4 saved", "Layout 3 saved"], "the newest confirmations beside them");
  // refusals alone: the oldest goes, a warning before an error
  clear();
  toast("first refusal", "error");
  toast("a warning", "warn");
  for (const n of [2, 3, 4]) toast(`refusal ${n}`, "error");
  assert.deepEqual(texts(), ["refusal 4", "refusal 3", "refusal 2", "first refusal"], "a warning goes before an error");
  toast("refusal 5", "error");
  assert.deepEqual(texts(), ["refusal 5", "refusal 4", "refusal 3", "refusal 2"], "among errors the oldest goes");
  // the new card is always shown: with four refusals on the screen the oldest of them makes room, three stay
  toast("Layout saved", "ok");
  assert.deepEqual(texts(), ["Layout saved", "refusal 5", "refusal 4", "refusal 3"]);
  clear();
});
