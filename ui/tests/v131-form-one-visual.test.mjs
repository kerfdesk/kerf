// v1.3.1 (LEDGER 73): the desk and its windows have one order form.
//
// The order panel can stand in a window of its own. The form went one way, from the desk page to its windows: a size typed in the window
// stayed in the window, and a hotkey pressed on the desk page (Buy Market, Ctrl+Shift+B) sent the size of the page's own form, which with
// the panel in its window nobody can see. Here, two tabs of one browser: the size typed in the window is the size the page's key sends, and
// the size typed on the page is the size the window shows.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";

let desk;
let opened = [];

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-form-one");
});

afterEach(async () => {
  for (const page of opened) await page.close();
  opened = [];
});

after(async () => {
  await desk?.stop();
});

const SIZE = "[data-ticket-size] input";
const sizeOf = (page) => page.evaluate((selector) => document.querySelector(selector)?.value ?? null, SIZE);

/** Types a size into the ticket of `page`, as a keyboard does. */
async function typeSize(page, text) {
  await page.cdp("Page.bringToFront");
  const found = await page.evaluate((selector) => {
    const field = document.querySelector(selector);
    if (!field) return false;
    field.focus();
    field.select();
    return true;
  }, SIZE);
  assert.ok(found, "the size field");
  for (const letter of text) await page.cdp("Input.insertText", { text: letter });
  // out of the field: a hotkey is silent while a field has the focus
  await page.evaluate(() => document.activeElement?.blur());
}

test("the order panel in its own window: the size typed there is the size the desk page's Buy Market key sends, and the page's size is the window's", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: { "kerf.hotkeys": "on" } });
  await desk.page.waitFor(() => /^[a-z0-9]{12}$/.test(sessionStorage.getItem("kerf.deskPage") ?? ""), { what: "the page's token" });
  const token = await desk.page.evaluate(() => sessionStorage.getItem("kerf.deskPage"));
  const before = await sizeOf(desk.page);
  assert.ok(Number(before) > 0 && before !== "250", `the page's own size: ${before}`);

  const win = await desk.page.newPage();
  opened.push(win);
  await win.viewport(520, 900);
  await win.goto(`${desk.server.url}/?seed=42&frozen=1&desk=modes&pop=panel&kind=order&from=${token}`, { labs: false });
  await win.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-popout]") !== null && document.querySelector("[data-ticket-action]") !== null, { what: "the order panel in its window" });
  await win.evaluate(() => window.__KERF_SANDBOX__.run(8));
  await win.waitFor((selector, size) => document.querySelector(selector)?.value === size, { args: [SIZE, before], what: "the page's form in the window" });

  // the person types a size in the window, one key at a time
  await typeSize(win, "250");
  assert.equal(await sizeOf(win), "250", "the window keeps what was typed: no answer of the page puts an older text back");
  await desk.page.cdp("Page.bringToFront");
  await desk.page.waitFor((selector) => document.querySelector(selector)?.value === "250", { args: [SIZE], what: "the size typed in the window, on the desk page" });
  // the page's key sends that size
  await desk.clearRequests();
  await press(desk, "Ctrl+Shift+B");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/order/market"), { what: "the market buy of the key" });
  const sent = (await desk.requests("/api/order/market")).at(-1).body;
  assert.equal(sent.usd, 250, `the key sends the size the person sees in the window: ${JSON.stringify(sent)}`);
  assert.equal(sent.is_buy, true);

  // the other way, as before: the page's size is the window's
  await typeSize(desk.page, "75");
  await win.cdp("Page.bringToFront");
  await win.waitFor((selector) => document.querySelector(selector)?.value === "75", { args: [SIZE], what: "the page's size in the window" });
  assert.equal(await sizeOf(desk.page), "75");
  assert.deepEqual(win.errors.filter((e) => !/favicon/i.test(e)), [], "no error in the window");
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no error of the page");
});
