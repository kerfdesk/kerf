// v1.3.1 (LEDGER 99): a reload of the tab keeps the size the tab was trading with.
//
// On the owner's walk as a newcomer: $100 typed into the ticket, the page reloaded, and the next TWAP and limit order went out at $1,000,
// the size a new page starts with. In a real browser: the size typed is the size of the ticket after F5, and the size of the order sent
// then; a page opened any other way (the address typed again, a new tab) starts with the defaults.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
let opened = [];

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-size-kept");
});

afterEach(async () => {
  for (const page of opened) await page.close();
  opened = [];
});

after(async () => {
  await desk?.stop();
});

const SIZE = "[data-ticket-size] input";
const BUY = "[data-ticket-action] button:not([data-ticket-earns]):not([aria-haspopup])";
const sizeOf = (page) => page.evaluate((selector) => document.querySelector(selector)?.value ?? null, SIZE);
const ready = (page) => page.waitFor((selector) => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector(selector) !== null, { args: [SIZE], what: "the desk and its ticket" });

test("a size typed into the ticket is the ticket's size after a reload of the tab, and the size of the order sent then; any other way in starts with the default", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  const address = await desk.page.evaluate(() => location.href);
  const factory = await sizeOf(desk.page);
  assert.equal(factory, "1000", "the size a new page starts with");
  await desk.typeInto(SIZE, "100");
  assert.equal(await sizeOf(desk.page), "100");

  // F5
  await desk.page.cdp("Page.reload");
  await desk.page.waitFor(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && document.readyState === "complete", { what: "the page loaded again" });
  await ready(desk.page);
  await desk.run(8);
  await desk.page.waitFor((selector) => document.querySelector(selector)?.value === "100", { args: [SIZE], what: "the size the tab had before the reload" });
  // and it is the size that goes
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  await desk.page.waitFor(
    (selector) => {
      const button = document.querySelector(selector);
      return button !== null && !button.disabled && /^Buy /.test(button.textContent.trim());
    },
    { args: [BUY], what: "the Buy button of a market order" },
  );
  await desk.clearRequests();
  await desk.page.click((selector) => document.querySelector(selector), BUY);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/order/market"), { what: "the market order" });
  const sent = (await desk.requests("/api/order/market")).at(-1).body;
  const mark = (await desk.state()).markets?.find?.((m) => m.coin === "HYPE")?.mark_px;
  const worth = sent.usd ?? Number(sent.size) * Number(mark);
  assert.ok(Math.abs(worth - 100) < 3, `the order is worth the $100 on the ticket, not the $1,000 of a new page: ${JSON.stringify(sent)}`);
  assert.deepEqual(desk.page.errors, [], "no error of the page");

  // a new tab of the same browser is a new page: the default
  const other = await desk.page.newPage();
  opened.push(other);
  await other.viewport(1440, 900);
  await other.goto(address, { labs: false });
  await ready(other);
  await other.evaluate(() => window.__KERF_SANDBOX__.run(8));
  await other.waitFor((selector) => document.querySelector(selector)?.value !== "", { args: [SIZE], what: "the new tab's size" });
  assert.equal(await sizeOf(other), "1000", "a new tab starts with the default");

  // the address opened again in the first tab is not a reload either: the default, and nothing older comes back with the next F5
  await desk.page.goto(address, { labs: false });
  await ready(desk.page);
  await desk.run(8);
  assert.equal(await sizeOf(desk.page), "1000", "a page opened by its address starts with the default");
  await desk.page.cdp("Page.reload");
  await desk.page.waitFor(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && document.readyState === "complete", { what: "the page loaded again" });
  await ready(desk.page);
  await desk.run(8);
  assert.equal(await sizeOf(desk.page), "1000", "the $100 of the page before is forgotten");
});

test("a size kept in coins comes back on its own market, and on another market the field is empty: ten HYPE are not ten BTC", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  const seen = {};
  for (const market of ["HYPE", "BTC"]) {
    await desk.page.evaluate((m) => sessionStorage.setItem("kerf.formSize", JSON.stringify({ sizing: "size", usd: "250", coins: "10", risk: "25", riskPct: "1", market: m })), market);
    await desk.page.cdp("Page.reload");
    await desk.page.waitFor(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && document.readyState === "complete", { what: "the page loaded again" });
    await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-ticket-action]") !== null, { what: "the desk and its ticket" });
    await desk.run(16);
    // the field of a size in coins, and what the button would send
    seen[market] = await desk.page.evaluate(() => ({ tens: [...document.querySelectorAll("input")].filter((el) => el.value === "10" && el.offsetParent !== null).length, button: document.querySelector("[data-ticket-action]").innerText.replace(/\s+/g, " ") }));
  }
  assert.match(seen.HYPE.button, /\b10(\.0+)? HYPE\b/i, JSON.stringify(seen));
  assert.ok(seen.HYPE.tens >= 1, JSON.stringify(seen));
  assert.doesNotMatch(seen.BTC.button, /\b10\b/, JSON.stringify(seen));
  assert.equal(seen.BTC.tens, seen.HYPE.tens - 1, JSON.stringify(seen));
  assert.deepEqual(desk.page.errors, []);
});
