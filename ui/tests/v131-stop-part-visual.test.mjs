// A stop that closes a part of its position (the live walk of 1.3.0, L-10). A Smart Maker with a stop buys, the stop is placed for what it bought; a second
// order makes the position larger. The row of the position, and the ticket's card, must say that the stop closes a part ("… of …", amber) and offer the one
// action that makes it the position's: Cover all. Move stop on the row moves the stop and covers the position, and its form says so before the press.
// A plain move from elsewhere keeps the size, as the core does. Real clicks on the desk's simulated core.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
const SHOTS = process.env.KERF_SHOTS;

before(async () => {
  if (skip) return;
  desk = await startDesk("stop-part");
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await desk?.stop();
});

const shot = async (name) => {
  if (!SHOTS) return;
  const { data } = await desk.page.cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
};
const text = (selector) => desk.page.evaluate((s) => (document.querySelector(s)?.textContent ?? "").replace(/\s+/g, " ").trim(), selector);
const count = (selector) => desk.page.evaluate((s) => document.querySelectorAll(s).length, selector);
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const held = async (coin) => Math.abs(Number((await desk.state()).positions.find((p) => p.coin === coin)?.szi ?? 0));
const stopOrders = async (coin) => (await desk.state()).orders.filter((o) => o.coin === coin && o.tpsl === "sl");
const stopSize = async (coin) => (await stopOrders(coin)).reduce((sum, o) => sum + Number(o.sz), 0);
const ROW = '[data-position-row="HYPE"], [data-position-card="HYPE"]';
const inRow = (selector) => ROW.split(", ").map((row) => `${row} ${selector}`).join(", ");
const amber = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    const probe = document.createElement("span");
    probe.className = "text-amber";
    document.body.append(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return el ? getComputedStyle(el).color === want : false;
  }, selector);

/** A long HYPE of two orders: a Smart Maker with a 2 % stop, filled, then a market buy without one. The stop closes the first order's size. */
async function openWithPart() {
  // the new desk: its ticket has the card of the market's position
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 400, exchange_stop: { stop_pct: 2 } });
  // until it has bought all of it: the position stands still for three looks in a row, with its stop resting
  let last = -1;
  let still = 0;
  for (let i = 0; i < 80 && still < 3; i += 1) {
    await desk.run(8);
    const now = await held("HYPE");
    still = now > 0 && now === last && (await stopSize("HYPE")) > 0 ? still + 1 : 0;
    last = now;
  }
  const first = await held("HYPE");
  assert.ok(first > 0, "the Smart Maker bought");
  assert.ok(Math.abs((await stopSize("HYPE")) - first) < 1e-9, `its stop closes what it bought: ${await stopSize("HYPE")} of ${first}`);
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 400 });
  await desk.run(12);
  const size = await held("HYPE");
  assert.ok(size > first * 1.5, `the position grew: ${first} -> ${size}`);
  assert.ok(Math.abs((await stopSize("HYPE")) - first) < 1e-9, "the stop kept its size");
  // Positions is the strip's tab already; a click on the tab that is open would fold the strip
  await desk.page.evaluate(() => {
    const tab = document.querySelector('[data-bottom-tabs] [data-tab="positions"]');
    if (tab && (document.querySelector("[data-strip-folded]") || tab.getAttribute("aria-selected") === "false")) tab.click();
  });
  await desk.frame();
  await desk.page.waitFor(() => document.querySelector('[data-position-row="HYPE"], [data-position-card="HYPE"]')?.getBoundingClientRect().height > 0, { what: "the row of the position on screen" });
  await desk.run(8);
  await desk.clearRequests();
  return { first, size };
}

const plain = (value) => String(Number(value.toFixed(2)));

test("the row and the ticket say the stop closes a part, in amber, with Cover all beside it; Cover all makes the stop the position's at the same price", { skip }, async () => {
  const { first, size } = await openWithPart();
  const words = `${plain(first)} of ${plain(size)}`;
  const inTable = await text(inRow("[data-stop-part]"));
  assert.equal(inTable, `· ${words}`, "beside the stop's price in the row");
  assert.ok(await amber(inRow("[data-stop-part]")), "amber");
  assert.equal(await count(inRow('[data-act="stop-cover"]')), 1, "one Cover all on the row");
  assert.match(await text("[data-market-card-stop]"), new RegExp(`^Stop \\$[\\d.,]+ · ${words.replace(/\./g, "\\.")}$`), "and in the ticket's card");
  assert.ok(await amber("[data-market-card-stop]"));
  assert.equal(await count('[data-market-card] [data-act="stop-cover"]'), 1);
  await shot("part-1440");
  const before = (await stopOrders("HYPE"))[0].trigger_px;
  await click(inRow('[data-act="stop-cover"]'));
  await desk.run(8);
  const sent = await desk.requests("/api/positions/stop");
  assert.deepEqual(sent.map((r) => r.body), [{ coin: "HYPE", cover: true }]);
  assert.equal(sent[0].ok, true);
  assert.ok(Math.abs((await stopSize("HYPE")) - size) < 1e-9, `the stop closes the whole position now: ${await stopSize("HYPE")} of ${size}`);
  assert.equal((await stopOrders("HYPE"))[0].trigger_px, before, "at the price it stood at");
  assert.equal(await count("[data-stop-part]"), 0, "nothing says a part any more");
  assert.equal(await count('[data-act="stop-cover"]'), 0);
  assert.match(await text("[data-market-card-stop]"), /^Stop \$[\d.,]+$/);
  await shot("covered-1440");
  // it follows the position from now on
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 200 });
  await desk.run(12);
  assert.ok(Math.abs((await stopSize("HYPE")) - (await held("HYPE"))) < 1e-9, "and it follows the position");
});

test("Move stop on the row names it and does it: the stop goes to the new level and closes the whole position; a plain move from elsewhere keeps the size", { skip }, async () => {
  const { first, size } = await openWithPart();
  // a move that does not say `cover` (the chart's menu of an order, the API) keeps the size the stop was placed for, as the core does
  const kept = await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2.5 });
  await desk.run(8);
  assert.ok(Math.abs((await stopSize("HYPE")) - first) < 1e-9, `a plain move keeps ${first}: ${await stopSize("HYPE")} (${JSON.stringify(kept)})`);
  assert.equal(await count(inRow("[data-stop-part]")), 1);
  await desk.clearRequests();
  await click('[data-act="move-sl"]');
  await desk.run(2);
  const says = await text("[data-stop-covers]");
  assert.equal(says, `and covers the whole position: ${plain(first)} of ${plain(size)} now`, "the form says what the press will do");
  assert.ok(await amber("[data-stop-covers]"));
  await shot("move-form-1440");
  await desk.press("^Move stop$", "[data-stop-form]");
  await desk.run(8);
  const sent = await desk.requests("/api/positions/stop");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.cover, true);
  assert.equal(sent[0].body.stop_pct, 2);
  assert.equal(sent[0].ok, true);
  assert.ok(Math.abs((await stopSize("HYPE")) - size) < 1e-9, `the moved stop closes the whole position: ${await stopSize("HYPE")} of ${size}`);
  assert.equal(await count("[data-stop-part]"), 0);
});
