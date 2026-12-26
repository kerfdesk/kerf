// v1.3.1 (look-131, O.2), two windows of one browser: the order panel in a window of its own, opened from a desk page that only watches.
// Until v1.3.1 its order went out with no page's number on it, and the core never refuses such a request (crates/kerf/src/api.rs: "a script
// names no page"): the window traded past "view only". Now the window learns its page on a BroadcastChannel (src/pagePass.ts): its order
// carries the page's number in X-Kerf-Connection, which the core answers with HTTP 409, and the window wears the page's banner.
//
// The sandbox's core is one per tab and refuses nobody, so what is read here is what leaves the window: the header of its order. That the core
// refuses a view-only page's number is `a_second_page_is_view_only_until_it_takes_over` (crates/kerf/src/api.rs).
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
  desk = await startDesk("v131-popout-view-only");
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

/** What the core would say to the desk page: its number, and who trades. */
const say = (page, message) => page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);

/** The order panel in a window of its own, in another tab of the same browser. `from`: the page it was opened from (null: an address with none). */
async function orderWindow(from) {
  const page = await desk.page.newPage();
  opened.push(page);
  await page.viewport(520, 900);
  await page.goto(`${desk.server.url}/?seed=42&frozen=1&desk=modes&pop=panel&kind=order${from ? `&from=${from}` : ""}`, { labs: false });
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-popout]") !== null && document.querySelector("[data-ticket-action]") !== null, { what: "the order panel in its window" });
  await page.evaluate(() => window.__KERF_SANDBOX__.run(8));
  return page;
}

/** Sends a market order from the window's own panel and gives the header it left with. */
async function sendMarket(page) {
  await page.evaluate(() => (window.__KERF_SANDBOX__.connectionHeaders.length = 0));
  await page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  await page.waitFor(
    () => {
      const button = document.querySelector("[data-ticket-action] button:not([data-ticket-earns]):not([aria-haspopup])");
      return button !== null && !button.disabled && /^Buy /.test(button.textContent.trim());
    },
    { what: "the Buy button of a market order" },
  );
  await page.click(() => document.querySelector("[data-ticket-action] button:not([data-ticket-earns]):not([aria-haspopup])"));
  await page.waitFor(() => window.__KERF_SANDBOX__.connectionHeaders.some((h) => h.path === "/api/order/market"), { what: "the market order" });
  return page.evaluate(() => window.__KERF_SANDBOX__.connectionHeaders.find((h) => h.path === "/api/order/market"));
}

const banner = (page) => page.evaluate(() => document.querySelector("[data-session-banner]")?.innerText.replace(/\s+/g, " ").trim() ?? null);

test("the order panel in its own window, opened from a view-only page: its order names that page, and the window says it only watches", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  // the page's name among the pages of this browser: what a window opened from it carries in its address
  await desk.page.waitFor(() => /^[a-z0-9]{12}$/.test(sessionStorage.getItem("kerf.deskPage") ?? ""), { what: "the page's token" });
  const token = await desk.page.evaluate(() => sessionStorage.getItem("kerf.deskPage"));
  // the core: this page is number 77, two pages are open and another one (999) trades
  await say(desk.page, { t: "connection", id: 77 });
  await say(desk.page, { t: "ui_sessions", count: 2, controller: 999 });
  await desk.page.waitFor(() => document.querySelector('[data-session-banner="view-only"]') !== null, { what: "the page's own view-only banner" });

  const win = await orderWindow(token);
  await win.waitFor(() => document.querySelector('[data-session-banner="view-only"]') !== null, { what: "the window's view-only banner" });
  assert.match(await banner(win), /View-only: another KERF window has control\. You can watch, cancel and close here; new orders are blocked\./);
  assert.match(await banner(win), /Take Control Here/);
  await shot(win, "order-window-view-only-520x900");
  const sent = await sendMarket(win);
  assert.equal(String(sent.connection), "77", `the order carries the number of the view-only page: ${JSON.stringify(sent)}`);

  // the page takes the control (here: the core says so): its window trades again, and says nothing
  await say(desk.page, { t: "ui_sessions", count: 2, controller: 77 });
  await win.waitFor(() => document.querySelector("[data-session-banner]") === null, { what: "the banner to leave the window" });
  // a window opened now asks for its page and hears the same: no banner, and its order carries the page's number (the core lets its controller pass)
  const second = await orderWindow(token);
  assert.equal(await banner(second), null);
  const after = await sendMarket(second);
  assert.equal(String(after.connection), "77", `the page's number: ${JSON.stringify(after)}`);

  // Take Control Here in the window asks for the page: the page's number goes to the core
  await say(desk.page, { t: "ui_sessions", count: 2, controller: 999 });
  await win.waitFor(() => document.querySelector("[data-take-control]") !== null, { what: "the button in the window" });
  await win.evaluate(() => (window.__KERF_SANDBOX__.requests.length = 0));
  await win.click(() => document.querySelector("[data-take-control]"));
  await win.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ui/takeover"), { what: "the takeover request" });
  const takeover = await win.evaluate(() => window.__KERF_SANDBOX__.requests.find((r) => r.path === "/api/ui/takeover").body);
  assert.deepEqual(takeover, { connection: 77 }, "the window's page takes the control");
  assert.deepEqual(win.errors.filter((e) => !/favicon/i.test(e)), [], "no error in the window");
});

test("a window whose page is not found sends as before: no number, no banner", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await say(desk.page, { t: "connection", id: 77 });
  await say(desk.page, { t: "ui_sessions", count: 2, controller: 999 });
  // an address with no page in it
  const plain = await orderWindow(null);
  assert.equal(await banner(plain), null);
  assert.equal((await sendMarket(plain)).connection, null, "no number: the request of a window with no page is as it was");
  // an address that names a page nobody answers for
  const stray = await orderWindow("zzzzzzzzzzzz");
  assert.equal(await banner(stray), null);
  // (a window that has just asked for its page waits half a second for the answer before it counts the page as not found: LEDGER 142)
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal((await sendMarket(stray)).connection, null);
});
