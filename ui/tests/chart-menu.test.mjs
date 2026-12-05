import assert from "node:assert/strict";
import { test } from "node:test";
import { breakoutSide, menuItems } from "../src/chartMenu.ts";

const input = (over = {}) => ({ px: 99.9, pxText: "99.9", last: 100, bestBid: 99.95, bestAsk: 100.05, oneClick: false, quickUsd: 100, ...over });
const by = (items, action) => items.find((item) => item.action === action);

test("without 1-click a limit goes to the Smart Maker form with the price", () => {
  const items = menuItems(input());
  assert.deepEqual(
    items.map((item) => item.action),
    ["buy", "sell", "breakout", "alert"],
  );
  for (const action of ["buy", "sell"]) {
    const item = by(items, action);
    assert.equal(item.enabled, true);
    assert.equal(item.why, null);
    assert.match(item.detail, /Smart Maker form/);
  }
  assert.equal(by(items, "buy").label, "Buy limit at 99.9");
  assert.equal(by(items, "sell").label, "Sell limit at 99.9");
});

test("with 1-click armed the book's rule decides the side: a bid or lower buys, an ask or higher sells", () => {
  const armed = (over) => menuItems(input({ oneClick: true, ...over }));
  // below the best bid: a buy
  let items = armed({ px: 99.5, pxText: "99.5" });
  assert.equal(by(items, "buy").enabled, true);
  assert.equal(by(items, "buy").detail, "1-click: post-only, $100");
  assert.equal(by(items, "sell").enabled, false);
  assert.match(by(items, "sell").why, /1-click buys at this price/);
  // at or above the best ask: a sell
  items = armed({ px: 100.05, pxText: "100.05" });
  assert.equal(by(items, "sell").enabled, true);
  assert.equal(by(items, "buy").enabled, false);
  assert.match(by(items, "buy").why, /1-click sells at this price/);
  // inside the spread it goes by the mid: the lower half buys, the upper half sells
  assert.equal(by(armed({ px: 99.96 }), "buy").enabled, true);
  assert.equal(by(armed({ px: 100.04 }), "sell").enabled, true);
  // the exact middle is neither
  items = armed({ px: 100 });
  assert.equal(by(items, "buy").enabled, false);
  assert.equal(by(items, "sell").enabled, false);
  assert.match(by(items, "buy").why, /middle of the spread/);
  // no book: neither
  items = armed({ bestBid: null, bestAsk: null });
  assert.equal(by(items, "buy").enabled, false);
});

test("1-click is blocked on stale data and under the minimum, as in the book", () => {
  const stale = menuItems(input({ oneClick: true, px: 99.5, stale: "reconnect drill: market data paused" }));
  assert.equal(by(stale, "buy").enabled, false);
  assert.equal(by(stale, "buy").why, "stale data - 1-click blocked (reconnect drill: market data paused)");
  const small = menuItems(input({ oneClick: true, px: 99.5, quickUsd: 5 }));
  assert.equal(by(small, "buy").enabled, false);
  assert.match(by(small, "buy").why, /1-click size: min \$10/);
  const none = menuItems(input({ oneClick: true, px: 99.5, quickUsd: 0 }));
  assert.match(by(none, "buy").why, /enter a size/);
  // stale data does not stop the Smart Maker form, which has its own checks
  const form = menuItems(input({ stale: "x" }));
  assert.equal(by(form, "buy").enabled, true);
});

test("a breakout entry buys above the price and sells below it, and has nothing to say at the price itself", () => {
  assert.equal(breakoutSide(101, 100), "buy");
  assert.equal(breakoutSide(99, 100), "sell");
  assert.equal(breakoutSide(100, 100), null);
  assert.equal(breakoutSide(0, 100), null);
  assert.equal(breakoutSide(101, 0), null);
  let item = by(menuItems(input({ px: 101, pxText: "101" })), "breakout");
  assert.equal(item.label, "Breakout entry: buy above 101");
  assert.equal(item.enabled, true);
  item = by(menuItems(input({ px: 99, pxText: "99" })), "breakout");
  assert.equal(item.label, "Breakout entry: sell below 99");
  item = by(menuItems(input({ px: 100, pxText: "100" })), "breakout");
  assert.equal(item.enabled, false);
  assert.match(item.why, /this level is the price now/);
});

test("an alert can be set at any price but the one the price is at", () => {
  assert.equal(by(menuItems(input()), "alert").label, "Alert at 99.9");
  assert.equal(by(menuItems(input()), "alert").enabled, true);
  const at = by(menuItems(input({ px: 100, pxText: "100" })), "alert");
  assert.equal(at.enabled, false);
  assert.match(at.why, /at this level now/);
});

test("on a drawing the menu offers to delete it, on a horizontal line also to alert on its price", () => {
  const line = menuItems(input({ drawing: { id: "a", kind: "hline", px: 98, pxText: "98" } }));
  assert.deepEqual(
    line.map((item) => item.action),
    ["drawing-remove", "line-alert", "buy", "sell", "breakout", "alert"],
  );
  assert.equal(by(line, "drawing-remove").label, "Delete line");
  assert.equal(by(line, "line-alert").label, "Alert on this line at 98");
  assert.equal(by(line, "line-alert").enabled, true);
  const trend = menuItems(input({ drawing: { id: "b", kind: "trend", px: 98, pxText: "98" } }));
  assert.equal(by(trend, "drawing-remove").label, "Delete trend line");
  assert.equal(by(trend, "line-alert"), undefined);
  assert.equal(by(menuItems(input({ drawing: { id: "c", kind: "rect", px: 98, pxText: "98" } })), "drawing-remove").label, "Delete rectangle");
  // a line at the price now cannot carry an alert
  assert.equal(by(menuItems(input({ drawing: { id: "a", kind: "hline", px: 100, pxText: "100" } })), "line-alert").enabled, false);
});

test("on an alert line the menu offers to remove it", () => {
  const items = menuItems(input({ alert: { id: 7 } }));
  assert.equal(items[0].action, "alert-remove");
  assert.equal(items[0].label, "Remove this alert");
  assert.equal(by(menuItems(input()), "alert-remove"), undefined);
});
