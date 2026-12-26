// v1.3.1 (LEDGER 142): what starts trading waits for the number the core knows the window by.
//
// The core lets one desk page trade and refuses the others by the number on their requests (X-Kerf-Connection); a request with no number it
// refuses to nobody (crates/kerf/src/api.rs: "a script names no page"). A page learns its number from the first message of its socket. So a
// page that only watches could trade in the moment before that message: while it loads again, and while its socket comes back. And its order
// panel in a window of its own kept the number of the connection that was gone, which the core does not refuse either.
//
// Now: a desk page with no number sends no entry and says so; a window whose page is on its way holds its entries until the page names its
// number (src/sessions.ts `numberOwed`, src/pagePass.ts `pageAwaited`). Cancels and closes go as always.
//
// The sandbox's core is one per tab and refuses nobody, so what is read here is what leaves the page: its requests and their header.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
let opened = [];

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-number-owed");
});

afterEach(async () => {
  for (const page of opened) await page.close();
  opened = [];
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (page, name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot(path.join(SHOTS, `${name}.png`));
};

const WORDS = /Not sent: this window is not connected to KERF yet\. Try again in a moment\./;
const BUY = "[data-ticket-action] button:not([data-ticket-earns]):not([aria-haspopup])";

/** The ticket on a market order, its Buy button ready. */
async function marketReady(page) {
  await page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  await page.waitFor(
    (selector) => {
      const button = document.querySelector(selector);
      return button !== null && !button.disabled && /^Buy /.test(button.textContent.trim());
    },
    { args: [BUY], what: "the Buy button of a market order" },
  );
}

const pressBuy = (page) => page.click((selector) => document.querySelector(selector), BUY);
const orders = (page) => page.evaluate(() => window.__KERF_SANDBOX__.connectionHeaders.filter((h) => h.path === "/api/order/market"));
const forget = (page) => page.evaluate(() => (window.__KERF_SANDBOX__.connectionHeaders.length = 0));
const said = (page) => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));

test("a desk page whose socket has not named it yet sends no entry and says so; with its number the order goes, and carries it", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  // the socket comes back, and its first message (the page's number) is still on its way: every other message arrives
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    box.heard = 0;
    box.mangle = (m) => {
      if (m.t === "hello") box.heard += 1;
      return m.t === "connection" ? { t: "noop" } : m;
    };
    box.dropSocket();
  });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.heard > 0, { what: "the socket back, with no number said", timeout: 20_000 });
  await desk.run(8);
  await marketReady(desk.page);
  await forget(desk.page);
  await pressBuy(desk.page);
  await desk.page.waitFor((source) => new RegExp(source).test(document.body.innerText.replace(/\s+/g, " ")), { args: [WORDS.source], what: "the words of an entry that was not sent" });
  await desk.run(3);
  assert.deepEqual(await orders(desk.page), [], "nothing left the page");
  await shot(desk.page, "number-owed-1440x900");
  await forget(desk.page);

  // the socket names the page: the same press sends the order, with the page's number on it
  await desk.dismissToasts();
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    box.number = null;
    box.mangle = (m) => {
      if (m.t === "connection") box.number = m.id;
      return m;
    };
    box.dropSocket();
  });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.number !== null, { what: "the page's number", timeout: 20_000 });
  const number = await desk.page.evaluate(() => window.__KERF_SANDBOX__.number);
  await desk.run(8);
  await marketReady(desk.page);
  await forget(desk.page);
  await pressBuy(desk.page);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.connectionHeaders.some((h) => h.path === "/api/order/market"), { what: "the market order" });
  const sent = await orders(desk.page);
  assert.equal(sent.length, 1, "one order");
  assert.equal(String(sent[0].connection), String(number), `the order carries the page's number: ${JSON.stringify(sent)}`);
  assert.doesNotMatch(await said(desk.page), WORDS);
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no error of the page");
});

test("the order panel in its own window holds its entry while its page loads again, and sends with the page's new number", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.page.waitFor(() => /^[a-z0-9]{12}$/.test(sessionStorage.getItem("kerf.deskPage") ?? ""), { what: "the page's token" });
  const token = await desk.page.evaluate(() => sessionStorage.getItem("kerf.deskPage"));
  const address = await desk.page.evaluate(() => location.href);
  // the core: this page is number 77 and another one (999) trades
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.desk().send({ t: "connection", id: 77 });
    window.__KERF_SANDBOX__.desk().send({ t: "ui_sessions", count: 2, controller: 999 });
  });
  await desk.page.waitFor(() => document.querySelector('[data-session-banner="view-only"]') !== null, { what: "the page's own view-only banner" });

  const win = await desk.page.newPage();
  opened.push(win);
  await win.viewport(520, 900);
  await win.goto(`${desk.server.url}/?seed=42&frozen=1&desk=modes&pop=panel&kind=order&from=${token}`, { labs: false });
  await win.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-popout]") !== null && document.querySelector("[data-ticket-action]") !== null, { what: "the order panel in its window" });
  await win.evaluate(() => window.__KERF_SANDBOX__.run(8));
  await win.waitFor(() => document.querySelector('[data-session-banner="view-only"]') !== null, { what: "the window's view-only banner" });
  await marketReady(win);
  await forget(win);

  // the page's tab leaves (the first half of a reload): the window hears it, and its entry stays in the window
  await desk.page.goto(`${desk.server.url}/no-desk.html`);
  // (it hears it a moment later; an entry of that moment still carries the page's old number, which the core refuses to a page that only watches)
  await win.waitFor(() => document.querySelector('[data-session-banner="view-only"]') === null, { what: "the window to hear that its page has left" });
  await pressBuy(win);
  await win.waitFor((source) => new RegExp(source).test(document.body.innerText.replace(/\s+/g, " ")), { args: [WORDS.source], what: "the words of an entry that was not sent" });
  await win.evaluate(() => window.__KERF_SANDBOX__.run(3));
  assert.deepEqual(await orders(win), [], "nothing left the window while its page was away");
  await shot(win, "number-owed-window-520x900");

  // the page is back in its tab, under its token: the window's order carries the page's new number
  await desk.page.goto(address);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()), { what: "the desk page again" });
  assert.equal(await desk.page.evaluate(() => sessionStorage.getItem("kerf.deskPage")), token, "the tab kept the page's token");
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.desk().send({ t: "connection", id: 78 });
    window.__KERF_SANDBOX__.desk().send({ t: "ui_sessions", count: 2, controller: 999 });
  });
  await win.waitFor(() => document.querySelector('[data-session-banner="view-only"]') !== null, { what: "the window's banner again" });
  await win.evaluate(() => {
    for (const close of document.querySelectorAll('[role="status"] button[aria-label="Dismiss"], [role="status"] button[title="Dismiss"]')) close.click();
  });
  await marketReady(win);
  await forget(win);
  await pressBuy(win);
  await win.waitFor(() => window.__KERF_SANDBOX__.connectionHeaders.some((h) => h.path === "/api/order/market"), { what: "the market order" });
  const sent = await orders(win);
  assert.equal(String(sent[0].connection), "78", `the page's new number, which the core answers with its refusal: ${JSON.stringify(sent)}`);
  assert.deepEqual(win.errors.filter((e) => !/favicon/i.test(e)), [], "no error in the window");
});
