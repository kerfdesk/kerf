// No drawing of the desk mixes two markets (LEDGER, 23.12). What is cleared in an effect after the market has changed is still on the page for one frame:
// Limit said "Buy 13,894 BTC at $0.1" for 5 to 8 ms, and a press in that frame sent it. A watcher reads the page after every change of it, so a frame
// nobody sees is seen here.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-one-market");
});
after(async () => {
  await desk?.stop();
});

const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });
const open = async (coin = "HYPE") => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin });
  await desk.run(4);
};
/** From now on every drawing is written down: the market in the header, and what stands in the forms. */
const watch = () =>
  desk.page.evaluate(() => {
    const read = () => {
      const value = (id) => document.querySelector(`[data-price-field="${id}"]`)?.value ?? null;
      return JSON.stringify({
        coin: [...document.querySelectorAll('button[aria-haspopup="dialog"]')].map((b) => /^[A-Z]{2,6}(?=\s|$)/.exec(b.textContent.trim().replace(/[▾\s].*$/, ""))?.[0]).find((c) => ["BTC", "HYPE", "ETH"].includes(c)) ?? null,
        button: document.querySelector("[data-ticket-action] [data-action-order]")?.textContent ?? null,
        limit: value("limit-px"),
        // the markets the ticket and the DOM are on: the header may be drawn a moment before them, that mixes nothing
        ticket: document.querySelector("[data-ticket-market]")?.dataset.ticketMarket ?? null,
        rows: Number(document.querySelector("[data-ladder-row]")?.dataset.ladderRow) > 1000 ? "BTC" : "HYPE",
        ladder: document.querySelector("[data-ladder-form]")?.dataset.ladderForm ?? null,
        start: value("ladder-start"),
        end: value("ladder-end"),
        leverage: document.querySelector("[data-leverage-popover]") !== null,
        drag: /^(move|drop)/.test(document.querySelector("[data-volume-note]")?.textContent ?? ""),
      });
    };
    window.__seen = [read()];
    window.__watch?.disconnect();
    window.__watch = new MutationObserver(() => {
      const now = read();
      if (window.__seen.at(-1) !== now) window.__seen.push(now);
    });
    window.__watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
const seen = async () => (await desk.page.evaluate(() => window.__seen)).map((one) => JSON.parse(one));
const go = async (coin) => {
  await desk.post("/api/select", { coin });
  await desk.run(3);
  await wait((c) => window.__seen.some((one) => JSON.parse(one).coin === c), `the desk on ${coin}`, [coin]);
  await desk.frame();
};

for (const typed of [false, true])
  test(`Limit, ${typed ? "a price of the person's" : "the cursor in the price field"}: the button never names the new market with the price of the one before`, { skip }, async () => {
    await open();
    await desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]'));
    await wait(() => Number(document.querySelector('[data-price-field="limit-px"]')?.value) > 0, "the price");
    if (typed) await desk.typeInto('[data-price-field="limit-px"]', "50");
    else await desk.page.click(() => document.querySelector('[data-price-field="limit-px"]'));
    await desk.run(1);
    await watch();
    await go("BTC");
    const all = await seen();
    assert.ok(all.some((one) => / HYPE at /.test(one.button ?? "")), "it was HYPE's");
    const btc = all.filter((one) => / BTC at /.test(one.button ?? ""));
    assert.ok(btc.length > 0, "it is BTC's");
    const wrong = btc.filter((one) => !(Number(one.limit) > 1000) || !(Number(/at \$([\d,.]+)/.exec(one.button)[1].replace(/,/g, "")) > 1000));
    assert.deepEqual(wrong, []);
  });

test("a ladder's prices are never on the page of another market", { skip }, async () => {
  await open();
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await wait(() => document.querySelector('[data-ticket-algo="ladder"]') !== null, "the menu");
  await desk.page.click(() => document.querySelector('[data-ticket-algo="ladder"]'));
  await wait(() => document.querySelector('[data-price-field="ladder-start"]') !== null, "the ladder");
  await desk.typeInto('[data-price-field="ladder-start"]', "55");
  await desk.typeInto('[data-price-field="ladder-end"]', "50");
  await desk.run(1);
  await watch();
  await go("BTC");
  const all = await seen();
  assert.ok(all.some((one) => one.ladder === "HYPE" && one.start === "55" && one.end === "50"), "the prices were HYPE's");
  // (the form's own market: the header may be drawn a moment before the form)
  assert.ok(all.some((one) => one.ladder === "BTC"));
  assert.deepEqual(all.filter((one) => one.ladder === "BTC" && (one.start || one.end)), []);
});

test("the leverage popover of a market is never drawn on another one", { skip }, async () => {
  await open();
  await desk.page.click(() => [...document.querySelectorAll("[data-leverage-button] > button")].find((b) => b.offsetParent !== null));
  await wait(() => document.querySelector("[data-leverage-popover]") !== null, "the popover");
  await watch();
  await go("BTC");
  const all = await seen();
  assert.ok(all.some((one) => one.ticket === "HYPE" && one.leverage));
  assert.ok(all.some((one) => one.ticket === "BTC"));
  assert.deepEqual(all.filter((one) => one.ticket === "BTC" && one.leverage), []);
  await go("HYPE");
  assert.equal((await seen()).at(-1).leverage, false, "nor does it come back by itself");
});

test("an order held over the DOM is let go when the market changes, in the same drawing", { skip }, async () => {
  await open();
  await desk.page.click(() => [...document.querySelectorAll("button, [role=tab]")].find((b) => b.offsetParent && b.textContent.trim() === "DOM"));
  const px = await desk.page.evaluate(() => {
    const m = window.__KERF_SANDBOX__.desk().byCoin.get("HYPE");
    return (m.bid - 3 * m.tick).toFixed(m.d);
  });
  await desk.post("/api/order/limit", { coin: "HYPE", is_buy: true, px: Number(px), usd: 100 });
  await desk.run(2);
  await wait((p) => Boolean(document.querySelector(`[data-ladder-row="${p}"] [data-own-chip]`)), "the order on its row", [px]);
  const at = await desk.page.evaluate((p) => {
    const r = document.querySelector(`[data-ladder-row="${p}"] [data-own-chip]`).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, px);
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await desk.page.mouse("mousePressed", at.x, at.y);
  await desk.page.mouse("mouseMoved", at.x, at.y + 40, 1);
  await wait(() => /^(move|drop)/.test(document.querySelector("[data-volume-note]")?.textContent ?? ""), "the drag");
  await desk.clearRequests();
  await watch();
  await go("BTC");
  await desk.page.mouse("mouseReleased", at.x, at.y + 40);
  const all = await seen();
  assert.ok(all.some((one) => one.rows === "HYPE" && one.drag));
  assert.ok(all.some((one) => one.rows === "BTC"));
  assert.deepEqual(all.filter((one) => one.rows === "BTC" && one.drag), []);
  assert.deepEqual(await desk.requests("/api/orders/move"), []);
});
