// The ticket's Limit on the page (v1.3.1): a price that goes with the best one until the person sets it, a click on the book, what the price means beside it and under the button,
// the question about a slip, one press one order, and nothing of it carried to another market.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-limit");
});
after(async () => {
  await desk?.stop();
});

const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });
const FIELD = "[data-limit-price] input";
const price = () => desk.page.evaluate((f) => document.querySelector(f).value, FIELD);
const button = () => desk.page.evaluate(() => { const b = document.querySelector("[data-ticket-action] button"); return { off: b.disabled, text: b.innerText.replace(/\s+/g, " ").trim() }; });
const sent = async () => (await desk.requests("/api/order/limit")).map((r) => r.body);
const market = async (coin = "HYPE") => {
  const s = await desk.state();
  assert.equal(s.selected.coin, coin);
  const book = await desk.page.evaluate(() => { const rows = [...document.querySelectorAll("[data-ws-body-kind=dom] [data-book-row]")]; return rows.length; });
  return { state: s, rows: book };
};
async function open(options = {}) {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE", ...options });
  await desk.run(4);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]'));
  await wait(() => document.querySelector("[data-limit-form]") !== null && document.querySelector("[data-limit-price] input").value !== "", "the form with its price");
  await desk.clearRequests();
}
const mine = async () => (await desk.state()).orders.filter((o) => o.coin === "HYPE" && !o.tpsl);

test("Limit: a price typed stays, the button says the order, one press rests one order there", { skip }, async () => {
  await open();
  const first = Number(await price());
  assert.ok(first > 0);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-limit-means]").dataset.limitMeans), "waits");
  assert.match((await button()).text, /^Buy [\d.]+ HYPE at \$[\d,.]+$/);
  // both fees are said: Hyperliquid's as a maker, KERF's none
  assert.match(await desk.text("[data-fee=exchange]"), /\$\d/);
  assert.match(await desk.text("[data-fee=kerf]"), /\$0$/);
  assert.match(await desk.text("[data-ticket-liq]"), /^Liquidation/);
  await desk.typeInto("[data-ticket-size] input", "250");
  await desk.typeInto(FIELD, (first * 0.99).toFixed(3));
  await desk.run(6);
  assert.equal(Number(await price()), Number((first * 0.99).toFixed(3)), "the market moves, the price typed does not");
  const before = (await mine()).length;
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "the order sent");
  await desk.run(1);
  const bodies = await sent();
  assert.equal(bodies.length, 1);
  assert.deepEqual([bodies[0].coin, bodies[0].is_buy, bodies[0].usd, bodies[0].post_only, bodies[0].far_ok], ["HYPE", true, 250, undefined, undefined]);
  assert.equal((await mine()).length, before + 1, "it rests, with the 1-click lock on");
  assert.equal((await desk.state()).one_click, false);
  assert.deepEqual(desk.page.errors, []);
});

const lit = () => desk.page.evaluate(() => document.querySelector("[data-limit-best]").getAttribute("aria-pressed"));
test("Limit: a price between two ticks is on the button as the core places it, a sell up and a buy down, and that one is sent", { skip }, async () => {
  await open();
  for (const side of ["Sell", "Buy"]) {
    // the button refuses a second press within 0.5 s of the last one (pressGuard.ts), and a test changes a whole form faster than that
    await new Promise((done) => setTimeout(done, 700));
    await desk.page.click((s) => [...document.querySelectorAll("[data-ticket-side] button")].find((b) => b.textContent.trim() === s), side);
    await wait(() => document.querySelector("[data-limit-price] input").value !== "", "the price of the side");
    const tick = Math.round(Number(await price()) * 1000) / 1000;
    // a tenth of a tick above the best price, and it still waits in the book for a sell; the buy goes down to the best bid
    const typed = (tick + 0.0002).toFixed(4);
    const stands = side === "Sell" ? tick + 0.001 : tick;
    await desk.typeInto("[data-ticket-size] input", "250");
    await desk.typeInto(FIELD, typed);
    const said = Number(/at \$([\d,.]+)/.exec((await button()).text)[1].replace(/,/g, ""));
    assert.ok(Math.abs(said - stands) < 1e-9, `${side}: typed ${typed}, the button says ${said}`);
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
    await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "the order sent");
    await desk.run(1);
    const [body] = await sent();
    assert.equal(body.px, said, "what is sent is what the button says");
    assert.ok((await mine()).some((o) => Number(o.px) === said), "and it rests there");
  }
});

test("Limit: until a price is set it goes with the best one, the order still waits after the market has moved, and what is sent is what the button says", { skip }, async () => {
  await open();
  assert.equal(await lit(), "true");
  const seen = new Set();
  for (let i = 0; i < 40 && seen.size < 3; i += 1) {
    await desk.run(1);
    await desk.frame();
    seen.add(await price());
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-limit-means]").dataset.limitMeans), "waits", `after ${i + 1} s it still waits: ${await price()}`);
  }
  assert.ok(seen.size >= 3, `the price went with the market: ${[...seen]}`);
  // the cursor in the field, nothing typed: the number holds still, and goes on when the cursor leaves
  await desk.page.evaluate((f) => document.querySelector(f).focus(), FIELD);
  await desk.frame();
  const still = await price();
  await desk.run(8);
  await desk.frame();
  assert.equal(await price(), still, "nothing moves under the cursor");
  await desk.page.evaluate((f) => document.querySelector(f).blur(), FIELD);
  await wait(() => document.querySelector("[data-limit-best]").getAttribute("aria-pressed") === "true", "Best lit again");
  // the first edit sets it
  const own = (Number(await price()) * 0.98).toFixed(3);
  await desk.typeInto(FIELD, own);
  await desk.page.evaluate((f) => document.querySelector(f).blur(), FIELD);
  await desk.run(8);
  await desk.frame();
  assert.equal(Number(await price()), Number(own));
  assert.equal(await lit(), "false");
  // Best: with the market again, and what is sent is what the button says
  await desk.page.click(() => document.querySelector("[data-limit-best]"));
  await wait((f, px) => Number(document.querySelector(f).value) > Number(px), "the best price again", [FIELD, own]);
  assert.equal(await lit(), "true");
  const said = (await button()).text;
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "the order sent");
  const bodies = await sent();
  assert.equal(bodies.length, 1);
  assert.equal(Number(said.replace(/,/g, "").match(/at \$([\d.]+)$/)[1]), bodies[0].px, said);
});

test("Limit: a click on a row of the book fills the price, Best puts the best one back, and Sell starts at its own side", { skip }, async () => {
  await open();
  const best = Number(await price());
  const row = await desk.page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-ws-body-kind=dom] [data-book-row]")];
    const low = rows[rows.length - 2].getBoundingClientRect();
    return { x: low.left + low.width / 3, y: low.top + low.height / 2 };
  });
  for (const type of ["mousePressed", "mouseReleased"]) await desk.page.cdp("Input.dispatchMouseEvent", { type, x: row.x, y: row.y, button: "left", clickCount: 1 });
  await wait((f, b) => Number(document.querySelector(f).value) < b, "a lower bid from the book", [FIELD, best]);
  assert.equal((await sent()).length, 0, "the click fills the field and sends nothing");
  const clicked = await price();
  await desk.run(6);
  assert.deepEqual([await price(), await lit()], [clicked, "false"], "a price from the book is set too");
  assert.equal((await desk.requests("/api/oneclick/order")).length, 0);
  await desk.page.click(() => document.querySelector("[data-limit-best]"));
  await wait((f, b) => Math.abs(Number(document.querySelector(f).value) / b - 1) < 0.01, "the best bid again", [FIELD, best]);
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket-side] button")].find((b) => b.textContent.trim() === "Sell"));
  await wait(() => /^Sell /.test(document.querySelector("[data-ticket-action] button").innerText), "the sell");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-limit-means]").dataset.limitMeans), "waits", "the best ask waits as well");
});

test("Limit: a price through the market says so and pays as a taker; with Post only it is refused before it is sent", { skip }, async () => {
  await open();
  const fee = () => desk.page.evaluate(() => Number(document.querySelector("[data-fee=exchange]").innerText.match(/\$([\d.]+)/)[1]));
  const waits = await fee();
  const ask = await desk.page.evaluate(() => window.__KERF_SANDBOX__.sim?.byCoin?.get("HYPE")?.ask ?? null);
  const through = ((ask ?? Number(await price())) * 1.002).toFixed(3);
  await desk.typeInto(FIELD, through);
  await wait(() => document.querySelector("[data-limit-means]").dataset.limitMeans === "fills", "fills now");
  assert.match(await desk.text("[data-ticket-note]"), /^Fills now, at market price: the best ask is \$/);
  assert.ok((await fee()) > waits * 2, "Hyperliquid's taker fee");
  await desk.page.click(() => document.querySelector("[data-limit-post-only] [role=switch]"));
  await wait(() => document.querySelector("[data-ticket-refusal]") !== null, "the refusal");
  assert.match(await desk.text("[data-ticket-refusal]"), /^Post only: this buy would fill at once/);
  assert.equal((await button()).off, true);
  await desk.page.click(() => document.querySelector("[data-limit-post-only] [role=switch]"));
  await wait(() => !document.querySelector("[data-ticket-action] button").disabled, "on again");
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "sent");
  assert.equal((await sent()).length, 1);
});

test("Limit: a digit too few is asked about; Cancel sends nothing, yes sends it once with far_ok", { skip }, async () => {
  await open();
  const best = Number(await price());
  await desk.typeInto(FIELD, (best / 10).toFixed(3));
  await desk.frame();
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await wait(() => document.querySelector("[data-limit-question]") !== null, "the question");
  assert.match(await desk.text("[data-limit-question]"), /^That is 90% below the market, \$/);
  assert.equal((await sent()).length, 0, "nothing is sent before the answer");
  const press = (word) => desk.page.click((w) => [...document.querySelectorAll("[role=dialog] button")].find((b) => b.textContent.trim().startsWith(w)), word);
  await press("Cancel");
  await wait(() => document.querySelector("[data-limit-question]") === null, "closed");
  assert.equal((await sent()).length, 0);
  await sleep(300);
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await wait(() => document.querySelector("[data-limit-question]") !== null, "asked again");
  await sleep(500);
  await press("Buy at");
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "sent");
  await wait(() => document.querySelector("[data-limit-question]") === null, "the question is gone");
  const bodies = await sent();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].far_ok, true);
});

test("Limit: no price or a zero sends nothing, and another market starts at its own best price", { skip }, async () => {
  await open();
  for (const bad of ["", "0"]) {
    await desk.typeInto(FIELD, bad);
    await desk.frame();
    assert.equal(await desk.text("[data-ticket-refusal]"), "Enter a price.", JSON.stringify(bad));
    assert.equal((await button()).off, true);
  }
  const hype = 77.777;
  await desk.typeInto(FIELD, String(hype));
  await desk.post("/api/select", { coin: "BTC" });
  await desk.run(3);
  await wait((f) => Number(document.querySelector(f).value) > 1000, "the price of BTC", [FIELD]);
  assert.match((await button()).text, /BTC at \$\d\d,\d{3}/);
  assert.equal((await sent()).length, 0);
  // the size is one for every tab
  await desk.typeInto("[data-ticket-size] input", "100");
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="twap"]'));
  await wait(() => document.querySelector("[data-ticket]")?.dataset.ticket === "twap", "the TWAP");
  assert.match((await button()).text, /^Start TWAP · Buy \$100(\.00)? BTC$/);
});
