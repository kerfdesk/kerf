// v1.3.1 (LEDGER 75): an order dragged on the DOM ladder, and the wheel turned while it is held.
//
// The drag's move and release were heard by the order's chip. The wheel moves the ladder three rows: the order's row is then drawn in
// another place, with a new chip, and the chip that held the pointer is gone with its listeners. The release was never heard: the drag
// stayed for good, "move 60,100 → 60,103" in the head of the ladder, and the ladder no longer following the market (it waits while an
// order is dragged). Nothing told the person, and the order had not moved.
//
// Now the drag is heard on the window: the release ends it wherever it lands, and the order goes to the price under the pointer then.
// Here, with a real mouse: a plain drag moves the order to the row it is dropped on (one request, no order by click); a drag with the
// wheel turned moves it to the price under the pointer at the release, and the ladder says nothing of a drag afterwards.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-dom-drag");
});

after(async () => {
  await desk?.stop();
});

const ROW = "[data-ladder-row]";
const note = () => desk.page.evaluate(() => document.querySelector("[data-volume-note]")?.textContent.replace(/\s+/g, " ").trim() ?? "");
const plain = (text) => Number(String(text).replace(/,/g, ""));

/** Where the own order's chip is now, and the height of a row. */
const chipAt = () =>
  desk.page.evaluate((selector) => {
    const chip = document.querySelector(`${selector} [data-own-chip]`);
    if (!chip) return null;
    const box = chip.getBoundingClientRect();
    const row = chip.closest(selector);
    return { x: box.left + box.width / 2, y: box.top + box.height / 2, px: row.dataset.ladderRow, rowHeight: row.getBoundingClientRect().height };
  }, ROW);

/** The price of the ladder's row under a point of the page. */
const priceAt = (x, y) => desk.page.evaluate((selector, px, py) => document.elementFromPoint(px, py)?.closest(selector)?.dataset.ladderRow ?? null, ROW, x, y);

async function openLadder() {
  await desk.open({ width: 1920, height: 1080, prefs: { "kerf.domView": "dom" } });
  await desk.page.waitFor(() => document.querySelector("[data-dom-ladder], [data-book-row]") !== null, { what: "the card" });
  if (!(await desk.exists(ROW))) await desk.press("^DOM$", "[data-dom-card]");
  await desk.page.waitFor((selector) => document.querySelectorAll(selector).length > 20, { args: [ROW], what: "the ladder" });
  await desk.run(6);
  // a buy well under the market: it rests, and its row stays on the ladder
  await desk.post("/api/oneclick/arm", { on: true });
  const px = await desk.page.evaluate((selector) => {
    const rows = [...document.querySelectorAll(selector)];
    return rows[rows.length - 9].dataset.ladderRow;
  }, ROW);
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: plain(px), usd: 250 });
  await desk.run(1);
  await desk.page.waitFor((selector) => document.querySelector(`${selector} [data-own-chip]`) !== null, { args: [ROW], what: "the order on its row" });
  assert.equal((await desk.state()).orders.length, 1, "one resting order");
  await desk.clearRequests();
}

const moves = () => desk.requests("/api/orders/move");
const entries = async () => [...(await desk.requests("/api/oneclick/order")), ...(await desk.requests("/api/order/limit")), ...(await desk.requests("/api/order/market"))];

test("an order dragged on the ladder goes to the row it is dropped on: one move, no order by the release", { skip, timeout: 120_000 }, async () => {
  await openLadder();
  const from = await chipAt();
  await desk.page.mouse("mouseMoved", from.x, from.y);
  await desk.page.mouse("mousePressed", from.x, from.y);
  const y = from.y - 4 * from.rowHeight;
  await desk.page.mouse("mouseMoved", from.x, from.y - from.rowHeight, 1);
  await desk.page.mouse("mouseMoved", from.x, y, 1);
  await desk.frame();
  const target = await priceAt(from.x, y);
  assert.ok(target && plain(target) !== plain(from.px), `a row to drop on: ${target}`);
  assert.match(await note(), /^move [\d,.]+ → [\d,.]+$/, "the head of the ladder says where the order goes");
  await desk.page.mouse("mouseReleased", from.x, y);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move"), { what: "the move" });
  await desk.frame();
  const sent = await moves();
  assert.equal(sent.length, 1, "one move");
  assert.equal(sent[0].body.px, plain(target), `to the row under the pointer: ${JSON.stringify(sent[0].body)}`);
  assert.deepEqual(await entries(), [], "the release is not a click on the row: no order");
  assert.doesNotMatch(await note(), /^(move |drop on)/, "the drag is over");
  assert.deepEqual(desk.page.errors, []);
});

test("the wheel turned while an order is held: the release still ends the drag, and the order goes to the price under the pointer then", { skip, timeout: 120_000 }, async () => {
  await openLadder();
  const from = await chipAt();
  await desk.page.mouse("mouseMoved", from.x, from.y);
  await desk.page.mouse("mousePressed", from.x, from.y);
  const y = from.y - 2 * from.rowHeight;
  await desk.page.mouse("mouseMoved", from.x, from.y - from.rowHeight, 1);
  await desk.page.mouse("mouseMoved", from.x, y, 1);
  await desk.frame();
  const before = await priceAt(from.x, y);
  // the wheel moves the ladder three rows under the held order
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: from.x, y, deltaX: 0, deltaY: 100, buttons: 1 });
  await desk.page.waitFor((selector, px, py, was) => document.elementFromPoint(px, py)?.closest(selector)?.dataset.ladderRow !== was, { args: [ROW, from.x, y, before], what: "the ladder to move under the pointer" });
  await desk.frame();
  const target = await priceAt(from.x, y);
  assert.ok(target && plain(target) !== plain(before), `another price under the pointer: ${before} -> ${target}`);
  assert.match(await note(), /^move [\d,.]+ → [\d,.]+$/);
  assert.equal(plain((await note()).split("→")[1]), plain(target), "the head names the price that is under the pointer now");
  await desk.page.mouse("mouseReleased", from.x, y);
  await desk.frame();
  await desk.frame();
  assert.doesNotMatch(await note(), /^(move |drop on)/, "the drag is over: the head of the ladder says its volume again");
  const sent = await moves();
  if (plain(target) === plain(from.px)) assert.equal(sent.length, 0, "dropped on its own price: nothing to move");
  else {
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move"), { what: "the move" });
    const now = await moves();
    assert.equal(now.length, 1, "one move");
    assert.equal(now[0].body.px, plain(target), `to the price under the pointer at the release: ${JSON.stringify(now[0].body)}`);
  }
  assert.deepEqual(await entries(), [], "no order by the release");
  // the ladder is free again: a pointer that only passes over the order moves nothing
  const chip = await chipAt();
  if (chip) {
    await desk.clearRequests();
    await desk.page.mouse("mouseMoved", chip.x, chip.y);
    await desk.page.mouse("mouseMoved", chip.x, chip.y - 3 * chip.rowHeight);
    await desk.frame();
    assert.doesNotMatch(await note(), /^(move |drop on)/);
    assert.deepEqual(await moves(), []);
  }
  assert.deepEqual(desk.page.errors, []);
});
