// One press, one order (the screen audit of 1.3.0, U-5), in a real browser on the desk's simulated core: a double click on a button that sends, on a
// price of the order book with 1-click trading on (also when the book has moved between its clicks), or on a share of a
// position is one order; a click of its own on another price is another order; a key held down is one
// press; "Allow repeat clicks" of Setup gives every click its order; two orders in the same words are two toasts.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("press-once");
});

after(async () => {
  await desk?.stop();
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const trading = (value) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { trading: { v: 1, ...value } } }) });
const REPEATS = trading({ allow_repeat_clicks: true });

async function open(more = {}, [width, height] = [1920, 1080]) {
  await desk.open({ width, height, coin: "ETH", desk: "modes", prefs: { "kerf.hotkeys": "on", ...more } });
  await desk.asRealDesk();
  await desk.run(4);
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("#maker-start") !== null, { what: "the ticket" });
  if ((await desk.page.evaluate(() => document.querySelector("[data-ticket-stop]").dataset.ticketStop)) === "on") await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
  await desk.clearRequests();
}

/** The middle of an element, on the screen. */
const middle = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);

/** A press of the left button; `count` is what the system says of it: 2 for the second click of a double. */
async function press({ x, y }, count = 1) {
  for (const type of ["mousePressed", "mouseReleased"]) await desk.page.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: count });
}

/** A double click as a hand makes it: 150 ms between its clicks, long after the core has answered the first. */
async function doubleClick(selector) {
  const at = await middle(selector);
  await press(at, 1);
  await sleep(150);
  await press(at, 2);
  await sleep(250);
}

const count = async (route) => (await desk.requests(route)).length;
const toasts = (pattern) => desk.page.evaluate((p) => [...document.querySelectorAll("[data-toast-card]")].map((el) => el.innerText.replace(/\s+/g, " ")).filter((text) => new RegExp(p, "i").test(text)).length, pattern.source);

for (const method of ["taker", "maker"]) {
  test(`a double click on the ticket's button (${method}) sends one order, a press half a second later the next`, { skip }, async () => {
    await open();
    await desk.page.click((m) => document.querySelector(`[data-ticket-method-option="${m}"]`), method);
    await desk.frame();
    const route = method === "taker" ? "/api/order/market" : "/api/chase/start";
    await doubleClick("#maker-start");
    assert.equal(await count(route), 1);
    // a quick click the system does not call a double (another pointer, a slow hand moved off): held for 0.4 s after the answer
    await press(await middle("#maker-start"), 1);
    await sleep(100);
    assert.equal(await count(route), 1, "0.25 s after the answer the button takes no press");
    await sleep(500);
    await press(await middle("#maker-start"), 1);
    await sleep(200);
    assert.equal(await count(route), 2, "a press of its own is an order of its own");
    assert.deepEqual(desk.page.errors, [], "no console error");
  });
}

test("Enter held down on the ticket's button is one order", { skip }, async () => {
  await open();
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  await desk.page.evaluate(() => document.querySelector("#maker-start").focus());
  const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
  for (let i = 0; i < 20; i += 1) {
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", autoRepeat: i > 0, ...enter });
    await sleep(60);
  }
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
  assert.equal(await count("/api/order/market"), 1);
});

test("two market orders in the same words are one card that says two", { skip }, async () => {
  await open();
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  await desk.dismissToasts();
  for (let i = 0; i < 2; i += 1) {
    await press(await middle("#maker-start"), 1);
    await sleep(700);
  }
  assert.equal(await count("/api/order/market"), 2);
  assert.equal(await toasts(/2 orders sent\s*ETH: buy .* at market/), 1);
  assert.equal(await toasts(/ETH: buy .* at market/), 1);
});

test("1-click in the order book: a double click on a price is one order, a click on the next price always goes", { skip }, async () => {
  await open();
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(1);
  const [first, second] = await desk.page.evaluate(() => [...document.querySelectorAll('[data-book-row][data-book-side="bid"]')].slice(2, 4).map((row) => `[data-book-side="bid"][data-book-row="${row.dataset.bookRow}"]`));
  await desk.clearRequests();
  await doubleClick(first);
  assert.equal(await count("/api/oneclick/order"), 1);
  await press(await middle(second), 1);
  await sleep(120);
  assert.equal(await count("/api/oneclick/order"), 2, "another price is another order");
  await sleep(450);
  await press(await middle(first), 1);
  await sleep(120);
  assert.equal(await count("/api/oneclick/order"), 3, "the first price again, a click of its own");
  assert.deepEqual(desk.page.errors, [], "no console error");
});

test("quick clicks on several rows are several orders, in BOOK and in DOM; two on one row, wherever across it, are one (U-25)", { skip }, async () => {
  await open();
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(1);
  for (const [view, rows] of [
    ["BOOK", '[data-book-row][data-book-side="bid"]'],
    ["DOM", '[data-ladder-row][data-row-side="buy"]'],
  ]) {
    if (!(await desk.exists(rows))) {
      await desk.page.click((v) => [...document.querySelectorAll("button")].find((b) => b.offsetParent !== null && b.innerText.trim().toUpperCase() === v), view);
      await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [rows], what: view });
      await desk.run(1);
    }
    const at = await desk.page.evaluate(
      (s) =>
        [...document.querySelectorAll(s)].slice(2, 6).map((row) => {
          const r = row.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, far: r.left + r.width * 0.8 };
        }),
      rows,
    );
    await sleep(600);
    await desk.clearRequests();
    for (const row of at) {
      await press(row, 1);
      await sleep(60);
    }
    assert.equal(await count("/api/oneclick/order"), at.length, `${view}: every row its order`);
    // the price under the row moves between the clicks; on a busy machine that may take the half second they have to fall in, and then it is done again
    for (let left = 5, gap = Infinity; gap > 420; left -= 1) {
      assert.ok(left > 0, `${view}: the clicks were ${gap} ms apart`);
      await sleep(600);
      await desk.clearRequests();
      await press(at[0], 1);
      const pressed = Date.now();
      await desk.run(40);
      gap = Date.now() - pressed;
      await press({ x: at[0].far, y: at[0].y }, 1);
      await sleep(150);
    }
    assert.equal(await count("/api/oneclick/order"), 1, `${view}: one row, one order`);
    await desk.post("/api/cancel-all", {});
  }
  assert.deepEqual(desk.page.errors, [], "no console error");
});

test("the book moved between the clicks of a double: the second one, on another price now, is no order; after it a click is", { skip }, async () => {
  await open();
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(1);
  const prices = await desk.page.evaluate(() => [...document.querySelectorAll('[data-book-row][data-book-side="bid"]')].slice(2, 5).map((row) => `[data-book-side="bid"][data-book-row="${row.dataset.bookRow}"]`));
  await desk.clearRequests();
  await press(await middle(prices[0]), 1);
  await sleep(150);
  await press(await middle(prices[1]), 2);
  await sleep(150);
  await press(await middle(prices[2]), 3);
  await sleep(150);
  assert.equal(await count("/api/oneclick/order"), 1);
  assert.equal(await toasts(/not placed|not sent/), 0, "nothing failed, so nothing is said");
  await press(await middle(prices[1]), 1);
  await sleep(150);
  assert.equal(await count("/api/oneclick/order"), 2);
  assert.deepEqual(desk.page.errors, [], "no console error");
});

test("Enter held down on a proposal's Confirm arms a large size and does not confirm it (U-9)", { skip }, async () => {
  await open();
  await desk.page.evaluate((spec) => window.__KERF_SANDBOX__.propose(spec), { coin: "BTC", side: "buy", size_usd: 80, reason: "a size that needs two presses", client: "a" });
  const button = "[data-proposal-card] [data-proposal-confirm]";
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [button], what: "the card" });
  await sleep(1000);
  await desk.page.evaluate((s) => document.querySelector(s).focus(), button);
  const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
  for (let i = 0; i < 30; i += 1) {
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", autoRepeat: i > 0, ...enter });
    await sleep(40);
  }
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
  const confirms = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => /^\/api\/proposals\/[^/]+\/confirm$/.test(r.path)).length);
  assert.equal(await confirms(), 0);
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).dataset.armed, button), "1", "the first press armed it");
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", ...enter });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
  await sleep(200);
  assert.equal(await confirms(), 1, "a second press confirms");
});

test("Allow repeat clicks: every click is an order, on the ticket's button and in the book", { skip }, async () => {
  await open(REPEATS);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  await desk.frame();
  await doubleClick("#maker-start");
  assert.equal(await count("/api/order/market"), 2);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(1);
  const row = await desk.page.evaluate(() => `[data-book-side="bid"][data-book-row="${document.querySelectorAll('[data-book-row][data-book-side="bid"]')[2].dataset.bookRow}"]`);
  await doubleClick(row);
  assert.equal(await count("/api/oneclick/order"), 2);
  const next = await desk.page.evaluate(() => `[data-book-side="bid"][data-book-row="${document.querySelectorAll('[data-book-row][data-book-side="bid"]')[3].dataset.bookRow}"]`);
  await press(await middle(next), 1);
  await sleep(100);
  await press(await middle(row), 2);
  await sleep(150);
  assert.equal(await count("/api/oneclick/order"), 4, "the second click of a double on another price too");
});

test("a double click on 50 % of a position closes half of it once, with 1-click trading on", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "ETH" });
  await desk.asRealDesk();
  await desk.run(4);
  await desk.post("/api/order/market", { coin: "ETH", is_buy: true, usd: 4000 });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(3);
  await desk.bottomTab("^Positions");
  await desk.page.waitFor(() => document.querySelector('[data-close-share="0.5"]:not([disabled])') !== null, { what: "the position's 50 % button" });
  await desk.clearRequests();
  await doubleClick('[data-close-share="0.5"]');
  assert.equal(await count("/api/positions/close"), 1);
});

test("Setup has the switch, off, with the words of both states", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  const card = '[data-setup-control="repeat-clicks"]';
  await desk.page.waitFor((c) => document.querySelector(c) !== null, { args: [card], what: "the switch" });
  assert.match(await desk.text(card), /Allow repeat clicks[\s\S]*Off: a double click is one order/i);
  await desk.page.click((c) => document.querySelector(`${c} [role="switch"]`), card);
  await desk.page.waitFor((c) => /On: every click is an order/.test(document.querySelector(c).innerText), { args: [card], what: "the words of On" });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") ?? "{}").sections?.trading?.allow_repeat_clicks === true, { what: "the switch in the saved settings" });
});

test("while FLATTEN ALL still sweeps the ticket's button says so and counts it down; an order that only closes goes (U-6)", { skip }, async () => {
  await open();
  // the simulated desk closes everything at once: the run a real desk has for five seconds after the press is put into its state
  const sweeping = (ms) =>
    desk.page.evaluate((left) => {
      const box = window.__KERF_SANDBOX__;
      const was = (box.mangleOfTheDesk ??= box.mangle ?? ((m) => m));
      const end = Date.now() + left;
      box.mangle = (m) => {
        const out = was(m);
        if (out.t !== "state" || !left) return out;
        return { ...out, flatten: { ...out.flatten, running: { reason: "FLATTEN ALL", started_ms: out.now - 1000, running_ms: 1000, left_ms: Math.max(0, end - Date.now()), rounds_sent: 1, rounds: 2, caps_pct: [3, 3], flat_ms: null } } };
      };
    }, ms);
  await sweeping(60_000);
  await desk.run(6);
  const button = () => desk.page.evaluate(() => ({ text: document.querySelector("#maker-start").innerText.trim(), title: document.querySelector("#maker-start").title }));
  await desk.page.waitFor(() => /FLATTEN ALL is still sweeping, [1-5]?[0-9] s/i.test(document.querySelector("#maker-start").innerText), { what: "the seconds on the button" });
  assert.match((await button()).title, /Closes and cancels go at once/);
  await desk.page.click(() => document.querySelector("#maker-start"));
  await desk.run(1);
  assert.equal((await count("/api/chase/start")) + (await count("/api/order/market")), 0);
  await sweeping(0);
  await desk.run(6);
  await desk.page.waitFor(() => /^BUY/i.test(document.querySelector("#maker-start").innerText.trim()), { what: "the order on the button again" });
});
