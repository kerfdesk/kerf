// The Order panel keeps the order a person has set up (v1.3.1, look-131 N2): its kind, its side and a filled ladder are there after Review, in another layout
// and beside another screen, so the next press sends what was chosen; the size is in sight in a low window, with the table of every way asked for.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-ticket-kept");
});
after(async () => {
  await desk?.stop();
});

const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });
const open = async (options = {}) => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC", ...options });
  await desk.run(4);
};
const side = (name) => desk.page.click((n) => [...document.querySelectorAll("[data-ticket-side] button")].find((b) => b.textContent.trim() === n), name);
const kind = (name) => desk.page.click((n) => document.querySelector(`[data-ticket-method-option="${n}"]`), name);
const button = () => desk.page.evaluate(() => document.querySelector("[data-ticket-action] button").innerText.replace(/\s+/g, " ").trim());
const there = async () => {
  await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
  await wait(() => document.querySelector("[data-desk-review]") !== null, "Review");
  await desk.page.click(() => document.querySelector('[data-desk-mode="trading"]'));
  await wait(() => document.querySelector("[data-ticket-action] button") !== null, "the ticket again");
};
const layout = async (id) => {
  await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
  await wait((l) => document.querySelector(`[data-desk-layout-item="${l}"]`) !== null, id, [id]);
  await desk.page.click((l) => document.querySelector(`[data-desk-layout-item="${l}"]`), id);
  await wait(() => document.querySelector("[data-ticket-action] button") !== null, `the ticket in ${id}`);
};

test("Market and Sell are still Market and Sell after Review and in another layout, and the press sends that order", { skip }, async () => {
  await open();
  await kind("taker");
  await side("Sell");
  await desk.frame();
  const chosen = await button();
  assert.match(chosen, /^Sell .* at market$/);
  const same = async (where) => {
    const now = await button();
    assert.match(now, /^Sell .* at market$/, `${where}: ${now}`);
  };
  await there();
  await same("after Review");
  await layout("scalper");
  await same("in Scalper");
  await layout("standard");
  await same("in Standard again");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => /^\/api\/(order|chase)/.test(r.path)), "the order");
  const sent = (await desk.requests("/api/order/market")).map((r) => r.body);
  assert.deepEqual(sent.map((b) => [b.coin, b.is_buy]), [["BTC", false]]);
  assert.deepEqual(desk.page.errors, []);
});

test("every other tab of the ticket is kept as well, and a new page starts at the Smart Maker's Buy", { skip }, async () => {
  await open();
  for (const name of ["limit", "twap"]) {
    await kind(name);
    await there();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket]").dataset.ticket), name);
  }
  await open();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket]").dataset.ticketMethod), "maker");
  assert.match(await button(), /^Buy /);
});

test("a ladder that was filled in is there as it was left, its prices only for the market and side they were set for", { skip }, async () => {
  await open();
  const algo = async () => {
    await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
    await wait(() => document.querySelector('[data-ticket-algo="ladder"]') !== null, "the menu");
    await desk.page.click(() => document.querySelector('[data-ticket-algo="ladder"]'));
    await wait(() => document.querySelector('[data-price-field="ladder-start"]') !== null, "the ladder");
  };
  await algo();
  const start = "[data-price-field=ladder-start]";
  await desk.typeInto(start, "59000");
  await there();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket]").dataset.ticket), "ladder");
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, start), "59000");
  // another market meanwhile: its prices are not the other one's
  await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
  await wait(() => document.querySelector("[data-desk-review]") !== null, "Review");
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(2);
  await desk.page.click(() => document.querySelector('[data-desk-mode="trading"]'));
  await wait((s) => document.querySelector(s) !== null, "the ladder of ETH", [start]);
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, start), "");
});

test("a ladder too small for its orders is refused with the level and what it would be worth, whole", { skip }, async () => {
  await open();
  await desk.typeInto("[data-ticket-size] input", "100");
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await wait(() => document.querySelector('[data-ticket-algo="ladder"]') !== null, "the menu");
  await desk.page.click(() => document.querySelector('[data-ticket-algo="ladder"]'));
  await wait(() => /Level \d would be \$\d\.\d\d/.test(document.querySelector("[data-ticket-refusal]")?.innerText ?? ""), "the refusal with its number");
  const line = await desk.page.evaluate(() => { const e = document.querySelector("[data-ready-words]"); return e && { text: e.innerText.replace(/\s+/g, " "), whole: e.scrollWidth <= e.clientWidth + 1 }; });
  assert.deepEqual(line, { text: "BTC: Ladder, buy", whole: true });
});

test("in a low window the size, the stop and Reduce only stay in sight with every way asked for; in a high one the table stands under the cards", { skip }, async () => {
  const seen = () =>
    desk.page.evaluate(() => {
      const form = document.querySelector("[data-ticket-form]");
      const box = form.getBoundingClientRect();
      const inside = (e) => { const b = e?.getBoundingClientRect(); return !!b && b.top >= box.top - 1 && b.bottom <= box.bottom + 1; };
      return { size: inside(document.querySelector("[data-ticket-size]")), reduce: inside(document.querySelector("[data-ticket-reduce-only]")), scrolls: form.scrollHeight > form.clientHeight + 1, ways: document.querySelector("[data-ticket-ways]")?.dataset.ticketWays ?? null };
    });
  const press = async () => {
    await desk.page.click(() => document.querySelector("[data-ticket-estimate-line]"));
    await wait(() => document.querySelectorAll("[data-ticket-ways] [data-ticket-way]").length === 3, "the three ways");
    await sleep(100);
  };
  await open({ width: 1920, height: 1080 });
  await press();
  assert.deepEqual(await seen(), { size: true, reduce: true, scrolls: false, ways: "true" });
  // the same choice in a low window: folded by itself, and laid over the page when it is asked for
  await desk.page.cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await wait(() => document.querySelector("[data-ticket-ways]") === null, "folded for want of room");
  assert.deepEqual(await seen(), { size: true, reduce: true, scrolls: false, ways: null });
  await press();
  assert.deepEqual(await seen(), { size: true, reduce: true, scrolls: false, ways: "over" });
  // the hint of the figure says how it adds up (L-18; tests/cost-sum.test.mjs has the arithmetic)
  assert.match(await desk.page.evaluate(() => document.querySelectorAll("[data-ticket-made]")[1].title), /^Fee \$[\d.]+, half the spread (\+\$[\d.]+|\$0\.00)(, total \$[\d.]+$|\n)/);
  assert.deepEqual(desk.page.errors, []);
});
