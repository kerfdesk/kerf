// What a newcomer met in the ticket of the release candidate (24.12): a size in percent that stood empty over a button that bought $100, a plan of a market
// order with the maker's fee, two stops in one form sized by risk and a risk of $100 nobody had chosen, the price of a stop still switched on for the next
// order, and Market gone after F5.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-newcomer-ticket");
});
after(async () => {
  await desk?.stop();
});

const BUTTON = "[data-ticket-action] [data-ticket-send]";
const SIZE = "[data-ticket-size] input";
const wait = (fn, what, ...args) => desk.page.waitFor(fn, { what, args });
const open = async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await wait((s) => document.querySelector(s) !== null, "the ticket", BUTTON);
};
const market = () => desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
const pressed = (words) => desk.page.click((w) => [...document.querySelectorAll("[data-ticket] button")].find((b) => new RegExp(w).test(b.innerText.trim())), words);
const mid = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").mid);
const send = async () => {
  await wait((s) => { const b = document.querySelector(s); return b && !b.disabled && /^Buy [\d.,]+ HYPE/.test(b.innerText); }, "the button with its size", BUTTON);
  await desk.clearRequests();
  await desk.page.click((s) => document.querySelector(s), BUTTON);
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => /^\/api\/(chase\/start|order\/market)$/.test(r.path)), "the order");
};

test("a size in dollars stands in the percent field as its percent, the dollars of a percent are read before any press, and an emptied field is no order", { skip, timeout: 120_000 }, async () => {
  await open();
  await market();
  await desk.typeInto(SIZE, "100");
  await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
  await wait((s) => Number(document.querySelector(s)?.value) > 0, "the percent of $100", SIZE);
  const seen = await desk.page.evaluate((s) => ({ pct: Number(document.querySelector(s).value), worth: document.querySelector("[data-size-worth]")?.textContent, power: document.querySelector("[data-size-power]")?.textContent }), SIZE);
  assert.equal(seen.worth, "$100", "the size is still what was typed");
  const power = /^of buying power, \d+x: \$([\d,]+)/.exec(seen.power);
  assert.ok(power, `what the percent is of: ${seen.power}`);
  const all = Number(power[1].replace(/,/g, ""));
  assert.ok(Math.abs(seen.pct - (100 / all) * 100) <= 0.05 + 1e-9, `${seen.pct} % of ${all}`);
  const colour = await desk.page.evaluate(() => { const of = (s) => getComputedStyle(document.querySelector(s)).color; return { worth: of("[data-size-worth]"), size: of("[data-ticket-size] input"), faint: of("[data-size-hint] > :last-child") }; });
  assert.notEqual(colour.worth, colour.faint, "the dollars are not in the faint colour");
  // half of the buying power: the dollars are on the page, nothing has been sent
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('[data-size-pct="50"]'));
  await wait((half) => Math.abs(Number((document.querySelector("[data-size-worth]")?.textContent ?? "").replace(/[$,]/g, "")) - half) < half * 0.02, "the dollars of 50 %", all / 2);
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, SIZE), "50");
  assert.equal((await desk.requests("/api/order/market")).length + (await desk.requests("/api/chase/start")).length, 0);
  // no percent is no size
  await desk.typeInto(SIZE, "");
  await wait((s) => document.querySelector(s)?.disabled === true, "the button is off over an empty field", BUTTON);
  await desk.typeInto(SIZE, "1");
  await wait((s) => document.querySelector(s)?.disabled === false, "and on again with a percent", BUTTON);
  const one = await desk.page.evaluate(() => Number(document.querySelector("[data-size-worth]").textContent.replace(/[$,]/g, "")));
  assert.ok(Math.abs(one - all / 100) < all * 0.0005 + 1, `1 % is ${one} of ${all}`);
  assert.deepEqual(desk.page.errors, []);
});

test("the plan of a market order counts the entry at the taker fee, and the Smart Maker's at the maker fee", { skip, timeout: 120_000 }, async () => {
  await open();
  await pressed("^More");
  await desk.page.click(() => [...document.querySelectorAll("button")].find((b) => /^Advanced settings/.test(b.innerText.trim())));
  await wait(() => document.querySelector("[data-ticket-advanced]") !== null, "the advanced settings");
  await pressed("^Risk \\$$");
  await desk.typeInto("[data-ticket] input[inputmode]", "25");
  await desk.typeInto('[data-ticket] [data-price-field="maker-sl"]', ((await mid()) * 0.98).toFixed(2));
  const fee = async () => {
    await wait(() => /entry [\d.]+ bps/.test(document.querySelector('[data-order-plan="fresh"]')?.innerText ?? ""), "the plan");
    return Number(/entry ([\d.]+) bps/.exec(await desk.text('[data-order-plan="fresh"]'))[1]);
  };
  const maker = await fee();
  await market();
  await wait((was) => { const found = /entry ([\d.]+) bps · exit ([\d.]+) bps/.exec(document.querySelector('[data-order-plan="fresh"]')?.innerText ?? ""); return found && Number(found[1]) > was && found[1] === found[2]; }, "the taker fee in and out", maker);
  assert.deepEqual(desk.page.errors, []);
});

test("a size by risk: one stop in the advanced settings, and a risk only when it has been typed", { skip, timeout: 120_000 }, async () => {
  await open();
  await desk.typeInto(SIZE, "100");
  await pressed("^More");
  await desk.page.click(() => [...document.querySelectorAll("button")].find((b) => /^Advanced settings/.test(b.innerText.trim())));
  await wait(() => document.querySelector("[data-ticket-advanced]") !== null, "the advanced settings");
  await pressed("^Risk \\$$");
  await wait(() => document.querySelector('[data-ticket] [data-price-field="maker-sl"]') !== null, "the plan's prices");
  const risk = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket] label, [data-ticket] .label")].map((l) => l.closest("label, div")).find((l) => /Max risk/i.test(l.textContent))?.querySelector("input")?.value ?? null);
  assert.equal(await risk(), "", "a risk nobody typed is not $100");
  assert.match(await desk.text("[data-ticket-action]"), /dollar risk/i);
  const stops = () => desk.page.evaluate(() => [...document.querySelectorAll('[data-ticket-advanced] [role="switch"], [data-ticket-advanced] input[type="checkbox"]')].filter((s) => /^Attach|stop/i.test(s.getAttribute("aria-label") ?? s.closest("label, div")?.innerText ?? "")).length);
  assert.equal(await stops(), 0, "no second stop beside the one the form asks for");
  await desk.typeInto('[data-ticket] [data-price-field="maker-sl"]', ((await mid()) * 0.98).toFixed(2));
  await wait(() => /Attach [^\n]+ on Hyperliquid/.test(document.querySelector("[data-ticket-advanced]").innerText), "the switch of that stop");
  assert.equal(await stops(), 1);
  assert.deepEqual(desk.page.errors, []);
});

const stopRow = () => desk.page.evaluate(() => { const row = document.querySelector("[data-ticket-stop]"); return { on: row?.dataset.ticketStop, unit: row?.querySelector("[data-stop-unit-switch]")?.innerText.trim(), value: row?.querySelector("input")?.value ?? null }; });
const stopAt = async (px) => {
  if ((await stopRow()).on !== "on") await desk.page.click(() => document.querySelector('[data-ticket-stop] [role="switch"]'));
  if ((await stopRow()).unit !== "price") await desk.page.click(() => document.querySelector("[data-stop-unit-switch]"));
  await desk.typeInto("[data-ticket-stop] input", px);
};
const BY_DISTANCE = { on: "on", unit: "%", value: "2" };

test("the price of a stop serves one order: it is gone once the order is sent, and once the position is closed", { skip, timeout: 120_000 }, async () => {
  await open();
  await market();
  await desk.typeInto(SIZE, "100");
  const px = ((await mid()) * 0.97).toFixed(2);
  await stopAt(px);
  await send();
  assert.equal(Number((await desk.requests("/api/chase/start"))[0].body.exchange_stop?.stop_px), Number(px), "this order had it");
  await wait(() => document.querySelector("[data-stop-unit-switch]")?.innerText.trim() === "%", "the stop in percent again");
  assert.deepEqual(await stopRow(), BY_DISTANCE);
  // typed again while the position is held, and the position is closed
  await desk.run(6);
  await wait(() => window.__KERF_SANDBOX__.desk().positions.get("HYPE") !== undefined, "the position");
  await desk.run(2);
  await stopAt(px);
  await desk.run(4);
  assert.equal((await stopRow()).value, px, "a position that is held changes nothing");
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1 });
  await desk.run(6);
  await wait(() => document.querySelector("[data-stop-unit-switch]")?.innerText.trim() === "%", "the stop in percent after the close");
  assert.deepEqual(await stopRow(), BY_DISTANCE);
  assert.deepEqual(desk.page.errors, []);
});

test("after F5 the ticket is on the tab, the side and the size it was on", { skip, timeout: 120_000 }, async () => {
  await open();
  await market();
  await pressed("^Sell$");
  await desk.typeInto(SIZE, "100");
  await wait((s) => /^Sell /.test(document.querySelector(s)?.innerText ?? ""), "a sale", BUTTON);
  await desk.page.cdp("Page.reload");
  await wait(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && Boolean(window.__KERF_SANDBOX__?.desk()) && document.readyState === "complete", "the page loaded again");
  await desk.run(8);
  await wait((s) => document.querySelector(s)?.value === "100", "the size", SIZE);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket]").dataset.ticketMethod), "taker", "Market");
  assert.match(await desk.text(BUTTON), /^Sell /);
  assert.deepEqual(desk.page.errors, []);
});
