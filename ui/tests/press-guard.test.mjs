// (the screen audit of 1.3.0, U-5) One press, one order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RepeatedPress, STILL_ON_ITS_WAY, explainError } from "../src/errors.ts";
import { ENTRY_ROUTES, REPEAT_HOLD_MS, admitEntry, claimKey, currentPress, heldKey, holdAfterAnswer, isEntryRoute, keyPressed, pointerPressed, repeatedOrder, secondOfDouble, slippedClose } from "../src/pressGuard.ts";
import { dismissToast, orderToast, startToast, shownToasts, toast, toastError } from "../src/toast.ts";
import { DEFAULT_TRADING, readTrading } from "../src/tradingDefaults.ts";

test("the second click of a double is no press; a single click and a key are; Allow repeat clicks takes every click", () => {
  assert.equal(secondOfDouble({ detail: 1 }), false);
  assert.equal(secondOfDouble({ detail: 2 }), true);
  assert.equal(secondOfDouble({ detail: 3 }), true);
  assert.equal(secondOfDouble({ detail: 0 }), false, "Enter and Space on a button");
  assert.equal(secondOfDouble(undefined), false);
  assert.equal(secondOfDouble({ detail: 2 }, true), false);
  assert.equal(holdAfterAnswer(), REPEAT_HOLD_MS);
  assert.equal(holdAfterAnswer(true), 0);
});

test("the same price within 400 ms is a repeat, another price, side or market is an order", () => {
  assert.equal(repeatedOrder("book|ETH|buy|1465.0", 1000), false);
  assert.equal(repeatedOrder("book|ETH|buy|1465.0", 1150), true);
  assert.equal(repeatedOrder("book|ETH|buy|1465.1", 1160), false);
  assert.equal(repeatedOrder("book|ETH|sell|1465.0", 1170), false);
  assert.equal(repeatedOrder("book|BTC|buy|1465.0", 1180), false);
  assert.equal(repeatedOrder("book|ETH|buy|1465.0", 1500), true, "a run of quick clicks is one order: 350 ms after the last of them");
  assert.equal(repeatedOrder("book|ETH|buy|1465.0", 1901), false, "a click of its own");
  assert.equal(repeatedOrder("book|ETH|buy|1465.0", 1950, true), false, "Allow repeat clicks");
});

test("a key held down is no press, whatever the switch says", () => {
  assert.equal(heldKey({ repeat: true, key: "Enter" }), true);
  assert.equal(heldKey({ repeat: true, key: " " }), true);
  assert.equal(heldKey({ repeat: true, key: "Tab" }), false);
  assert.equal(heldKey({ repeat: false, key: "Enter" }), false);
});

// ---- the one guard every entry passes on its way out (`admitEntry`, asked by `post`)

/** An entry the core answers 50 ms after it was sent; whether it was sent. */
function enter(path, body, at, allowed = false) {
  const answered = admitEntry(path, body, at, allowed);
  if (typeof answered !== "function") return false;
  answered(at + 50);
  return true;
}
const click = "/api/oneclick/order";

test("every entry: the second click of a double sends nothing, whatever it lands on; Allow repeat clicks sends each", () => {
  let at = 100_000;
  for (const route of ENTRY_ROUTES.map((path) => path.replace(":id", "7"))) {
    assert.equal(isEntryRoute(route), true, route);
    at += 10_000;
    pointerPressed(1, at);
    assert.equal(enter(route, { coin: "BTC", is_buy: true, px: 100 }, at), true, route);
    pointerPressed(2, at + 150);
    assert.equal(enter(route, { coin: "BTC", is_buy: true, px: 100.5 }, at + 150), false, `${route}: the price moved between the clicks`);
    assert.equal(enter(click, { coin: "ETH", is_buy: false, px: 7 }, at + 160), false, "another entry under the pointer now");
    pointerPressed(3, at + 300);
    assert.equal(enter(route, { coin: "BTC", is_buy: true, px: 101 }, at + 300), false, `${route}: a third click`);
    pointerPressed(1, at + 5000);
    assert.equal(enter(route, { coin: "BTC", is_buy: true, px: 100 }, at + 5000, true), true);
    pointerPressed(2, at + 5150);
    assert.equal(enter(route, { coin: "BTC", is_buy: true, px: 100.5 }, at + 5150, true), true, `${route}: Allow repeat clicks`);
  }
  for (const other of ["/api/positions/close", "/api/cancel-all", "/api/order/plan", "/api/proposals/7/reject", "/api/order/market/x"]) assert.equal(isEntryRoute(other), false, other);
});

test("two clicks the pointer moved between are one entry until 0.4 s after the answer; another market, side or price of the book goes", () => {
  const buy = { coin: "BTC", is_buy: true, usd: 500 };
  pointerPressed(1, 1_000_000);
  const answered = admitEntry("/api/order/market", buy, 1_000_000, false);
  pointerPressed(1, 1_000_150);
  assert.equal(enter("/api/order/market", buy, 1_000_150), false, "on its way");
  answered(1_000_200);
  pointerPressed(1, 1_000_500);
  assert.equal(enter("/api/order/market", buy, 1_000_500), false, "0.3 s after its answer");
  assert.equal(enter("/api/order/market", { ...buy, is_buy: false }, 1_000_510), true, "the other side");
  assert.equal(enter("/api/order/market", { ...buy, coin: "ETH" }, 1_000_520), true, "another market");
  pointerPressed(1, 1_000_601);
  assert.equal(enter("/api/order/market", buy, 1_000_601), true, "0.4 s after its answer");
});

test("quick clicks on several rows of the book are several orders; one within 4 px and 0.5 s of the last is none, whatever stands there now", () => {
  const at = 1_100_000;
  for (let row = 0; row < 6; row += 1) {
    pointerPressed(1, at + row * 90, 400, 300 + row * 16);
    assert.equal(enter(click, { coin: "BTC", is_buy: true, px: 100 - row }, at + row * 90), true, `row ${row}`);
  }
  const last = at + 5 * 90;
  const again = (ms, dx, dy, body) => {
    pointerPressed(1, last + ms, 400 + dx, 380 + dy);
    return enter(click, body, last + ms);
  };
  assert.equal(again(150, 0, 0, { coin: "BTC", is_buy: true, px: 94 }), false, "the price moved under the pointer");
  assert.equal(again(200, 4, -4, { coin: "ETH", is_buy: true, px: 1600 }), false, "the market changed under the pointer");
  assert.equal(again(250, 5, 0, { coin: "ETH", is_buy: true, px: 1600 }), true, "5 px away");
  assert.equal(again(900, 5, 0, { coin: "ETH", is_buy: true, px: 1601 }), true, "0.65 s after it");
  // a script's click has no place: only what it sends counts
  pointerPressed(1, last + 5000);
  assert.equal(enter(click, { coin: "BTC", is_buy: true, px: 90 }, last + 5000), true);
  pointerPressed(1, last + 5010);
  assert.equal(enter(click, { coin: "BTC", is_buy: true, px: 89 }, last + 5010), true);
});

test("in the book and on the chart the row is the place: two clicks on one row within 0.5 s are one, also on another price; any click is, once the market changed (U-25)", () => {
  const panel = { left: 0, top: 100, right: 300, bottom: 900 };
  let from = 5_000_000;
  // the first click on the row 400 to 416, then one `ms` later, at (x, y)
  const second = (ms, x, y, body, allowed = false) => {
    from += 10_000;
    const price = (cx, cy) => ({ x: cx, y: cy, panel, row: { top: 400 + 16 * Math.floor((cy - 400) / 16), bottom: 416 + 16 * Math.floor((cy - 400) / 16) } });
    pointerPressed(1, from, 1100, 1408, price(100, 408));
    assert.equal(enter(click, { coin: "BTC", is_buy: true, px: 100 }, from), true);
    pointerPressed(1, from + ms, 1000 + x, 1000 + y, price(x, y));
    return enter(click, body, from + ms, allowed);
  };
  const moved = { coin: "BTC", is_buy: true, px: 99 };
  assert.equal(second(150, 105, 408, moved), false, "5 px along the row, the price moved");
  assert.equal(second(150, 290, 401, moved), false, "the other end of the row");
  assert.equal(second(150, 105, 408, moved, true), true, "Allow repeat clicks");
  assert.equal(second(150, 100, 417, moved), true, "the next row of the same market");
  assert.equal(second(150, 100, 700, { coin: "ETH", is_buy: true, px: 1600 }), false, "another row, but the panel shows another market by now");
  assert.equal(second(501, 105, 408, moved), true, "0.5 s later");
  assert.equal(second(150, 400, 408, { coin: "ETH", is_buy: true, px: 1600 }), true, "another panel");
});

test("a key held down enters once, with Allow repeat clicks too; the same key pressed again enters 0.4 s after its answer, another key at once", () => {
  const buy = { coin: "BTC", is_buy: true };
  keyPressed(false, 2_000_000);
  assert.equal(enter("/api/order/market", buy, 2_000_000), true);
  for (const allowed of [false, true]) {
    keyPressed(true, 2_000_500);
    assert.equal(enter("/api/order/market", buy, 2_000_500, allowed), false);
  }
  keyPressed(false, 2_000_600);
  assert.equal(enter("/api/order/market", buy, 2_000_600), true, "released and pressed again");
  const market = "Ctrl+Shift+KeyB";
  const pressed = (at, key, body, allowed = false) => {
    keyPressed(false, at - 5, "Ctrl+ControlLeft");
    keyPressed(false, at, key);
    return enter("/api/order/market", body, at, allowed);
  };
  assert.equal(pressed(2_005_000, market, buy), true);
  assert.equal(pressed(2_005_150, market, buy), false, "0.1 s after the answer");
  assert.equal(pressed(2_005_200, market, { coin: "ETH", is_buy: true }), false, "the market changed between the presses");
  assert.equal(pressed(2_005_250, "Ctrl+Shift+KeyS", { coin: "BTC", is_buy: false }), true, "another key");
  assert.equal(pressed(2_005_300, market, buy, true), true, "Allow repeat clicks");
  assert.equal(pressed(2_005_751, market, buy), true, "0.4 s after the answer");
  // one press of a key that sends several entries (the legs of a strategy) sends them all
  keyPressed(false, 2_007_000, "Ctrl+KeyL");
  assert.equal(enter("/api/entry/start", buy, 2_007_000), true);
  assert.equal(enter("/api/entry/start", { coin: "ETH", is_buy: true }, 2_007_001), true);
  // a modifier held for a click repeats too: it is no second press of the click
  keyPressed(true, 2_010_000);
  pointerPressed(1, 2_010_010);
  keyPressed(true, 2_010_020);
  assert.equal(enter(click, { ...buy, px: 1 }, 2_010_030), true);
});

test("a double whose first click sent nothing sends with the second (the first only armed); an entry no press sent is not held", () => {
  pointerPressed(1, 3_000_000);
  pointerPressed(2, 3_000_600);
  assert.equal(enter("/api/proposals/9/confirm", {}, 3_000_600), true);
  assert.equal(enter("/api/proposals/9/confirm", {}, 3_020_000), true, "long after the last press");
});

test("an entry with no answer for a second is not sent again, and the person is told; the answer lets the next one go", () => {
  const buy = { coin: "SOL", is_buy: true };
  for (const again of [(at) => pointerPressed(1, at), (at) => keyPressed(false, at, "Ctrl+Shift+KeyB")]) {
    const at = again.toString().includes("pointer") ? 4_000_000 : 4_100_000;
    again(at);
    const answered = admitEntry("/api/order/market", buy, at, false);
    again(at + 900);
    assert.equal(admitEntry("/api/order/market", buy, at + 900, false), null, "a repeat");
    again(at + 1100);
    assert.equal(admitEntry("/api/order/market", buy, at + 1100, false), "waiting");
    answered(at + 3000);
    again(at + 3500);
    assert.equal(enter("/api/order/market", buy, at + 3500), true);
  }
  assert.equal(explainError(new Error(STILL_ON_ITS_WAY)), STILL_ON_ITS_WAY);
});

test("an entry that waits for its size belongs to the press it was made with, not to the last one (U-27)", () => {
  const route = "/api/order/market";
  const buy = { coin: "SOL", is_buy: true };
  const key = (at) => (keyPressed(false, at, "Ctrl+Shift+KeyB"), currentPress());
  let at = 5_000_000;
  // the same key twice within 150 ms: the second one is refused at once, and the first goes when its plan is here
  const first = key(at);
  const done = claimKey(first, at, false);
  assert.equal(typeof done, "function");
  assert.equal(claimKey(key(at + 150), at + 150, false), null);
  assert.equal(claimKey(key(at + 1100), at + 1100, false), "waiting", "a second later the person is told");
  const answered = admitEntry(route, buy, at + 1200, false, first);
  assert.equal(typeof answered, "function", "whatever was pressed since");
  done();
  assert.equal(claimKey(key(at + 1250), at + 1250, false), null, "on its way");
  answered(at + 1300);
  assert.equal(claimKey(key(at + 1300 + REPEAT_HOLD_MS - 1), at + 1300 + REPEAT_HOLD_MS - 1, false), null);
  claimKey(key(at + 1300 + REPEAT_HOLD_MS), at + 1300 + REPEAT_HOLD_MS, false)();
  // given up (its plan was refused): the next press goes, half a second later or at once
  at += 100_000;
  claimKey(key(at), at, false)();
  claimKey(key(at + 10), at + 10, false)();
  // Allow repeat clicks: every press is an order; the repeats of a key held down are not
  at += 100_000;
  const [one, two] = [key(at), key(at + 150)];
  assert.equal(typeof claimKey(two, at + 150, true), "function");
  for (const press of [one, two]) admitEntry(route, buy, at + 300, true, press)(at + 350);
  keyPressed(true, at + 700, "Ctrl+Shift+KeyB");
  assert.equal(admitEntry(route, buy, at + 710, true, two), null);
  // clicks (Mirror, EXECUTE on a box): two in one place, the answers to both after the first was sent and answered
  at += 100_000;
  pointerPressed(1, at, 300, 300);
  const left = currentPress();
  pointerPressed(1, at + 450, 304, 300);
  const again = currentPress();
  admitEntry("/api/chase/start", buy, at + 1000, false, left)(at + 1010);
  assert.equal(admitEntry("/api/chase/start", buy, at + 1010 + REPEAT_HOLD_MS + 500, false, again), null, "pressed before the first had left");
  // two different keys, or a key and a click, are two orders, in whatever order they leave
  at += 100_000;
  const buys = key(at);
  keyPressed(false, at + 100, "Ctrl+Shift+KeyS");
  const sells = currentPress();
  assert.equal(typeof claimKey(sells, at + 100, false), "function");
  assert.equal(typeof admitEntry(route, { coin: "SOL", is_buy: false }, at + 200, false, sells), "function");
  assert.equal(typeof admitEntry(route, buy, at + 300, false, buys), "function");
});

test("the table moved between two clicks on a share: the second one, on the same place, closes nothing of the row that came there", () => {
  pointerPressed(1, 50_000, 400, 700);
  assert.equal(slippedClose("BTC", 50_000, false), false);
  // the second click of a double keeps the place of the first
  pointerPressed(2, 50_150, 400, 700);
  assert.equal(slippedClose("ETH", 50_150, false), true, "another position under the same click");
  pointerPressed(1, 50_300, 402, 699);
  assert.equal(slippedClose("ETH", 50_300, false), true);
  // the same position again is the business of `repeatedOrder`; another place, or half a second later, is a press of its own
  assert.equal(slippedClose("BTC", 50_310, false), false);
  pointerPressed(1, 50_400, 400, 730);
  assert.equal(slippedClose("ETH", 50_400, false), false, "the row below");
  pointerPressed(1, 51_000, 400, 730);
  assert.equal(slippedClose("SOL", 51_000, false), false);
  pointerPressed(1, 51_100, 400, 730);
  assert.equal(slippedClose("ETH", 51_100, true), false, "Allow repeat clicks takes every click");
  // a key has no place
  keyPressed(false, 51_150, "Enter");
  assert.equal(slippedClose("BTC", 51_150, false), false);
});

test("a run of quick clicks on one place closes one position: the third and the fourth click close nothing of the row that came there, a click after a pause does", () => {
  pointerPressed(1, 60_000, 500, 640);
  assert.equal(slippedClose("BTC", 60_000, false), false, "the click that closes BTC");
  pointerPressed(2, 60_300, 500, 640);
  assert.equal(slippedClose("ETH", 60_300, false), true, "ETH came under the pointer");
  // 0.6 s after the first click, 0.3 s after the last: still the same run
  pointerPressed(3, 60_600, 500, 640);
  assert.equal(slippedClose("ETH", 60_600, false), true, "the third click of the run");
  pointerPressed(1, 60_900, 501, 641);
  assert.equal(slippedClose("ETH", 60_900, false), true, "the fourth");
  // the hand rested for half a second: this one is meant
  pointerPressed(1, 61_450, 500, 640);
  assert.equal(slippedClose("ETH", 61_450, false), false, "a press of its own");
  pointerPressed(1, 61_600, 500, 640);
  assert.equal(slippedClose("SOL", 61_600, false), true, "and the row after it is guarded again");
});

test("a repeat is no failure: nothing is said of it", () => {
  const before = shownToasts().length;
  toastError("BTC: order not sent", new RepeatedPress());
  assert.equal(shownToasts().length, before);
  assert.equal(explainError(new RepeatedPress()), "");
});

test("the switch is off unless the settings hold a real true", () => {
  assert.equal(DEFAULT_TRADING.allow_repeat_clicks, false);
  assert.equal(readTrading({ v: 1 }).allow_repeat_clicks, false);
  assert.equal(readTrading({ v: 1, allow_repeat_clicks: true }).allow_repeat_clicks, true);
  for (const odd of ["true", 1, null, [], {}]) assert.equal(readTrading({ v: 1, allow_repeat_clicks: odd }).allow_repeat_clicks, false);
});

test("the same order again is one card that says how many went; another order, or a task started, has a card of its own; any other message still stands once", () => {
  orderToast("ETH: buy 0.68 at market, no worse than 1668.2 (50 bps from the best price)");
  // the worst price of the moment is another one: the order is the same
  orderToast("ETH: buy 0.68 at market, no worse than 1668.4 (50 bps from the best price)");
  toast("the feed is back", "ok");
  toast("the feed is back", "ok");
  assert.deepEqual(shownToasts().map((t) => [t.title, t.text]), [[undefined, "the feed is back"], ["2 orders sent", "ETH: buy 0.68 at market, no worse than 1668.4 (50 bps from the best price)"]]);
  for (const { id } of shownToasts()) dismissToast(id);
  // three Smart Makers of one kind differ by their number alone: the card has the newest one's
  for (const n of [1, 2, 3]) startToast(`Smart Maker #${n} started: buy $1,000 of BTC`);
  startToast("Smart Maker #4 started: sell $1,000 of BTC");
  assert.deepEqual(shownToasts().map((t) => [t.title, t.text]), [
    [undefined, "Smart Maker #4 started: sell $1,000 of BTC"],
    ["3 orders started", "Smart Maker #3 started: buy $1,000 of BTC"],
  ]);
  for (const { id } of shownToasts()) dismissToast(id);
  // counted anew once the card has gone
  startToast("Smart Maker #5 started: buy $1,000 of BTC");
  assert.equal(shownToasts()[0].title, undefined);
  for (const { id } of shownToasts()) dismissToast(id);
});
