// A price picked on a chart is a price of that chart's market (v1.3.1): it never lands in a ticket that is on another market.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { chooseIn } from "./select-drive.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-picked-price");
});
after(async () => {
  await desk?.stop();
});

const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });
const field = (id) => desk.page.evaluate((i) => document.querySelector(`[data-price-field="${i}"]`)?.value ?? null, id);
const ticketText = () => desk.page.evaluate(() => (document.querySelector("[data-ticket]") ?? document.querySelector("main section.panel")).innerText.replace(/\s+/g, " ").slice(0, 60));

/** the chart in cell `index`: a right click a third of the way down it, then "Buy limit" of its menu; the price the menu names */
async function buyHere(index) {
  await wait((i) => document.querySelectorAll("main [data-axis-rows]").length > i, "the charts", [index]);
  await desk.page.evaluate((i) => {
    const wrap = document.querySelectorAll("main [data-axis-rows]")[i];
    const r = wrap.getBoundingClientRect();
    wrap.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + r.width / 3, clientY: r.top + r.height * 0.4, button: 2, buttons: 2 }));
  }, index);
  await wait(() => document.querySelector("[data-chart-menu]") !== null, "the chart's menu");
  const row = await desk.page.evaluate(() => {
    const e = document.querySelector('[data-chart-menu] [data-menu-action="buy"]');
    return { off: e?.getAttribute("aria-disabled"), text: document.querySelector("[data-chart-menu]").innerText.replace(/\s+/g, " ").slice(0, 160) };
  });
  assert.notEqual(row.off, "true", row.text);
  await desk.page.click(() => document.querySelector('[data-chart-menu] [data-menu-action="buy"]'));
  await desk.run(3);
  return row.text;
}
const cellMarket = (index, coin) => chooseIn(desk.page, `[data-chart-cell-header="${index}"] [data-select]`, coin);
/** the price the menu was opened at: "at $60,136 Buy limit ..." */
const named = (menu) => /^at \$([\d,.]+)/.exec(menu)[1].replaceAll(",", "");
const near = (text, mid) => Number(text) > 0 && Math.abs(Number(text) / mid - 1) < 0.03;
const mid = async (coin) => desk.page.evaluate((c) => { const d = window.__KERF_SANDBOX__.desk(); return Number(d.byCoin.get(c).mark ?? d.byCoin.get(c).mid); }, coin);

test("the Limit form waits for a price on HYPE, the price is picked on the BTC chart: HYPE's order does not get it", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, coin: "HYPE", prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "2" } });
  await desk.run(4);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]'));
  await wait(() => (document.querySelector('[data-price-field="limit-px"]')?.value ?? "") !== "", "the form with its price");
  await desk.palette("chart layout");
  await desk.page.click(() => document.querySelector('[data-overlay] [data-command="charts:2"]'));
  await desk.run(3);
  await wait(() => document.querySelector('[data-chart-cell-header="1"]') !== null, "the second chart");
  await cellMarket(1, "BTC");
  await desk.run(4);
  const menu = await buyHere(1);
  const now = { menu, coin: (await desk.state()).selected.coin, px: await field("limit-px"), button: await desk.text("[data-ticket-action] button"), btc: await mid("BTC") };
  assert.ok(now.coin === "BTC" || !near(now.px, now.btc), `a BTC price stands in an order of ${now.coin}: ${JSON.stringify(now)}`);
  // what the menu says is what happens: the Smart Maker form, on BTC, with this price
  assert.equal(now.coin, "BTC");
  // (the new desk keeps the plan under More, Advanced settings)
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await wait(() => document.querySelector("[data-ticket-more-menu]") !== null, "the More menu");
  await desk.page.click(() => document.querySelector("[data-ticket-advanced-item]"));
  await wait(() => document.querySelector('[data-price-field="maker-entry"]') !== null, "the plan with the price");
  assert.equal(await field("maker-entry"), named(menu));
});

test("the plan's stop-loss waits for a price on HYPE, the price is picked on the BTC chart: the plan does not get it", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "HYPE", prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "2" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await cellMarket(1, "BTC");
  await desk.run(4);
  if ((await field("maker-sl")) === null) await desk.press("^Plan ");
  await wait(() => document.querySelector('[data-price-field="maker-sl"]') !== null, "the plan");
  await desk.page.evaluate(() => document.querySelector('[data-price-field="maker-sl"]').focus());
  const menu = await buyHere(1);
  const now = { menu, coin: (await desk.state()).selected.coin, sl: await field("maker-sl"), entry: await field("maker-entry"), ticket: await ticketText(), btc: await mid("BTC") };
  assert.ok(now.coin === "BTC" || !near(now.sl, now.btc), `a BTC price is the stop-loss of ${now.coin}: ${JSON.stringify(now)}`);
});

test("the ticket has a market of its own (Lime, SOL), the price is picked on the desk's HYPE chart: the ticket comes to HYPE and has it", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "HYPE", prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "2", "kerf.links": JSON.stringify({ choices: { entry: "lime" }, markets: { lime: "SOL" } }) } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(4);
  const before = await ticketText();
  assert.match(before, /SOL/, before);
  const menu = await buyHere(0);
  // the ticket comes to the market first and gets the price a moment after (`whenTicketOn` in src/linkStore.ts)
  await wait(() => (document.querySelector('[data-price-field="maker-entry"]')?.value ?? "") !== "", "the price in the form that came to HYPE");
  const now = { menu, ticket: await ticketText(), entry: await field("maker-entry"), hype: await mid("HYPE") };
  assert.match(now.ticket, /HYPE/, JSON.stringify(now));
  assert.equal(now.entry, named(menu), `the ticket came to HYPE with the price that was picked: ${JSON.stringify(now)}`);
});

/** the new desk with two charts: HYPE's and BTC's */
async function twoCharts(extra = {}) {
  await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, coin: "HYPE", prefs: { "kerf.pulseChart": "candles", ...extra } });
  await desk.run(4);
  await desk.palette("chart layout");
  await desk.page.click(() => document.querySelector('[data-overlay] [data-command="charts:2"]'));
  await wait(() => document.querySelector('[data-chart-cell-header="1"]') !== null, "the second chart");
  await cellMarket(1, "BTC");
  await desk.run(4);
}

test("the ladder waits for its first price without a press in it, the price is picked on the BTC chart: HYPE's ladder does not get it", { skip }, async () => {
  await twoCharts();
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await wait(() => document.querySelector('[data-ticket-algo="ladder"]') !== null, "the menu");
  await desk.page.click(() => document.querySelector('[data-ticket-algo="ladder"]'));
  await wait(() => document.querySelector('[data-price-field="ladder-start"]') !== null, "the ladder");
  const menu = await buyHere(1);
  const now = { menu, coin: (await desk.state()).selected.coin, start: await field("ladder-start"), end: await field("ladder-end"), btc: await mid("BTC") };
  assert.ok(now.coin === "BTC" || !near(now.start, now.btc), `a BTC price starts the ladder of ${now.coin}: ${JSON.stringify(now)}`);
});

test("the ticket has a market of its own (Lime, SOL) and its Limit waits, the price is picked in the desk's HYPE book: SOL's order does not get it", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, coin: "HYPE", prefs: { "kerf.links": JSON.stringify({ choices: { entry: "lime" }, markets: { lime: "SOL" } }) } });
  await desk.run(4);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]'));
  await wait(() => document.querySelector('[data-price-field="limit-px"]') !== null, "the form");
  await desk.run(2);
  const was = { px: await field("limit-px"), button: await desk.text("[data-ticket-action] button") };
  await desk.page.click(() => document.querySelector('[data-book-row][data-book-side="bid"]'));
  await desk.run(2);
  const now = { was, px: await field("limit-px"), button: await desk.text("[data-ticket-action] button"), hype: await mid("HYPE") };
  assert.ok(!/SOL/.test(now.button) || !near(now.px, now.hype), `a HYPE price stands in SOL's order: ${JSON.stringify(now)}`);
});

test("a field that waits takes the price of its own market, from the chart and from the book", { skip }, async () => {
  await twoCharts();
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]'));
  await wait(() => (document.querySelector('[data-price-field="limit-px"]')?.value ?? "") !== "", "the form with its price");
  const menu = await buyHere(0);
  assert.equal(await field("limit-px"), named(menu), "the chart of HYPE");
  assert.match(await desk.text("[data-ticket-action] button"), /HYPE/);
  const px = await desk.page.evaluate(() => { const row = [...document.querySelectorAll('[data-book-row][data-book-side="bid"]')].at(-1); row.click(); return row.dataset.bookRow; });
  await desk.run(1);
  assert.equal(Number(await field("limit-px")), Number(px), "the book of HYPE");
});

test("the form goes to another market: the prices of the one before are gone, one typed there stays", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "HYPE", prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "2" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(3);
  if ((await field("maker-sl")) === null) await desk.press("^Plan ");
  await wait(() => document.querySelector('[data-price-field="maker-sl"]') !== null, "the plan");
  await desk.typeInto('[data-price-field="maker-sl"]', "60");
  await desk.typeInto('[data-price-field="maker-tp"]', "80");
  await desk.post("/api/select", { coin: "BTC" });
  await desk.run(3);
  if ((await field("maker-sl")) === null) await desk.press("^Plan ");
  await wait(() => document.querySelector('[data-price-field="maker-sl"]') !== null, "the plan of BTC");
  assert.deepEqual([await field("maker-sl"), await field("maker-tp")], ["", ""]);
  await desk.typeInto('[data-price-field="maker-sl"]', "59000");
  await desk.run(4);
  assert.equal(await field("maker-sl"), "59000");
});

test("an alert's price is of the market it was typed for", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "HYPE" });
  await desk.press("^Alerts", "[data-bottom-panel]");
  await wait(() => document.querySelector("[data-alert-form]") !== null, "the alert form");
  await desk.typeInto('[data-price-field="alert-price"]', "60");
  await desk.post("/api/select", { coin: "BTC" });
  await desk.run(3);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[aria-label="Alert market"]').value), "BTC");
  assert.equal(await field("alert-price"), "", "HYPE's 60 is no level of BTC");
  await desk.typeInto('[data-price-field="alert-price"]', "61000");
  await desk.run(3);
  assert.equal(await field("alert-price"), "61000");
});

test("a size in coins is of the market it was typed for: 10 HYPE do not become 10 BTC, in the Smart Maker form and in the iceberg; dollars stay", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "HYPE" });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(3);
  const usd = await desk.page.evaluate(() => document.getElementById("maker-start").textContent);
  assert.match(usd, /HYPE · \$1,000/);
  await desk.press("^Size$", "main section.panel");
  await desk.run(1);
  await desk.page.evaluate(() => ([...document.querySelectorAll("main section.panel input")].find((x) => x.type === "number" && x.offsetParent).dataset.coins = "1"));
  await desk.typeInto('[data-coins="1"]', "10");
  await desk.run(1);
  const start = () => desk.page.evaluate(() => { const e = document.getElementById("maker-start"); return { off: e.disabled || e.getAttribute("aria-disabled") === "true", text: e.textContent.replace(/\s+/g, " ") }; });
  assert.match((await start()).text, /Buy 10\.00 HYPE/i);
  // the ticket has one size: what 10 HYPE come to is its dollars from here on
  const worth = /\$[\d,]+/.exec((await start()).text)?.[0];
  assert.ok(worth && worth !== "$1,000", worth);
  await desk.post("/api/select", { coin: "BTC" });
  await desk.run(3);
  const now = await start();
  assert.doesNotMatch(now.text, /10\.0* BTC/, now.text);
  await desk.clearRequests();
  await desk.page.evaluate(() => document.getElementById("maker-start").click());
  await desk.run(2);
  assert.deepEqual((await desk.requests("/api/chase/start")).map((r) => r.body), [], "nothing goes out without a size");
  // the dollars were never a market's: they are there
  await desk.press("^Notional", "main section.panel");
  await desk.run(1);
  assert.ok((await start()).text.includes(`BTC · ${worth}`), `${worth}: ${(await start()).text}`);
});
