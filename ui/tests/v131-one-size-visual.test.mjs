// One size for every tab of the ticket, however it was given (the lead, 23.12): 0.005 BTC typed at the Smart Maker, about $300, was $50,000 on Limit,
// because a size in coins or by risk left the dollars of before behind. Every pair of tabs: the size given on one is on the button of the other.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-one-size");
});
after(async () => {
  await desk?.stop();
});

const TABS = ["maker", "limit", "twap", "ladder", "entry", "iceberg"];
const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });
const market = () => desk.page.evaluate(() => { const m = window.__KERF_SANDBOX__.desk().byCoin.get("BTC"); return (m.bid + m.ask) / 2; });
const open = async () => {
  await desk.open({ width: 1440, height: 1000, desk: "modes", labs: false, coin: "BTC" });
  await desk.run(4);
  await desk.typeInto("[data-ticket-size] input", "50000");
};
const go = async (tab) => {
  const inRow = await desk.page.evaluate((t) => Boolean(document.querySelector(`[data-ticket-method-option="${t}"]`)?.offsetWidth), tab);
  if (inRow) await desk.page.click((t) => document.querySelector(`[data-ticket-method-option="${t}"]`), tab);
  else {
    await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
    await wait((t) => document.querySelector(`[data-ticket-algo="${t}"]`) !== null, "the menu", [tab]);
    await desk.page.click((t) => document.querySelector(`[data-ticket-algo="${t}"]`), tab);
  }
  await wait((t) => document.querySelector("[data-ticket]")?.dataset.ticket === t, `the tab ${tab}`, [tab]);
  await desk.frame();
};
const label = () => desk.page.evaluate(() => (document.querySelector("[data-ticket-action] [data-action-order]") ?? document.querySelector("[data-ticket-action] button")).textContent.replace(/\s+/g, " ").trim());
/** the dollars the button speaks of: its own figure, or its coins at the price */
const worth = (text, px) => {
  const usd = /(?:Buy|Sell|orders ·) \$([\d,.]+)(K?)/.exec(text);
  if (usd) return Number(usd[1].replace(/,/g, "")) * (usd[2] ? 1000 : 1);
  const coins = /(?:Buy|Sell) ([\d,.]+) BTC/.exec(text);
  return coins ? Number(coins[1].replace(/,/g, "")) * px : null;
};
const holds = async (want, what) => {
  const px = await market();
  // the grid of a ladder is worked out by the core
  let text = "";
  for (let i = 0; i < 25; i += 1) {
    text = await label();
    const now = worth(text, px);
    if (now !== null && Math.abs(now - want) <= Math.max(want * 0.012, px * 1e-5 * 6)) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(`${what}: about $${want.toFixed(2)} was given, the button says "${text}"`);
};
/** types into the first field of the form whose words begin so */
const typeUnder = async (words, value) => {
  const place = await desk.page.evaluate((w) => {
    const begins = new RegExp(`^(${w})`);
    const own = document.querySelector("[data-ticket-form] [data-ticket-size] input");
    const label = [...document.querySelectorAll("[data-ticket-form] label, [data-ticket-form] [data-field]")].find((e) => begins.test(e.textContent.trim()) && e.querySelector("input"));
    const field = own ?? label?.querySelector("input");
    if (!field) return null;
    const all = [...document.querySelectorAll("input")];
    all.forEach((e, i) => e.setAttribute("data-nth", String(i)));
    return all.indexOf(field);
  }, words);
  assert.notEqual(place, null, `no field ${words}`);
  await desk.typeInto(`[data-nth="${place}"]`, value);
};
const advanced = async (way) => {
  if (!(await desk.page.evaluate(() => document.querySelector("[data-ticket-advanced]") !== null))) {
    await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
    await wait(() => [...document.querySelectorAll("[data-ticket-more-menu] button")].some((b) => /Advanced settings/.test(b.textContent)), "the menu");
    await desk.page.click(() => [...document.querySelectorAll("[data-ticket-more-menu] button")].find((b) => /Advanced settings/.test(b.textContent)));
    await wait(() => document.querySelector("[data-size-modes]") !== null, "the ways of giving the size");
  }
  await desk.page.click((w) => document.querySelectorAll("[data-size-modes] button")[w], ["usd", "size", "risk", "risk_pct"].indexOf(way));
  await desk.frame();
};

test("coins typed at the Smart Maker are the size of every other tab", { skip }, async () => {
  for (const tab of TABS.slice(1)) {
    await open();
    await advanced("size");
    await typeUnder("Size", "0.02");
    const want = 0.02 * (await market());
    await holds(want, "the Smart Maker");
    await go(tab);
    await holds(want, `Smart Maker, 0.02 BTC, then ${tab}`);
    // nobody has changed it: the coins are still there
    await go("maker");
    assert.match(await label(), /^Buy 0\.02000 BTC/);
  }
});

test("coins typed at the Smart Maker go to Limit as they are, at any price; dollars typed there are dollars again", { skip }, async () => {
  const limits = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/order/limit").map((r) => r.body));
  const field = () => desk.page.evaluate(() => Number(document.querySelector("[data-ticket-size] input").value));
  // by way of the dollars each of these lost a lot at one price or another
  for (const coins of ["0.005", "0.02", "0.0137"]) {
    await open();
    await advanced("size");
    await typeUnder("Size", coins);
    await go("limit");
    const lots = Number(coins).toFixed(5);
    for (const share of [1, 0.9993, 0.97, 0.93]) {
      const px = Math.round((await market()) * share);
      await desk.typeInto("[data-limit-price] input", String(px));
      await desk.frame();
      assert.ok((await label()).startsWith(`Buy ${lots} BTC at`), `${coins} at ${px}: ${await label()}`);
      if (share < 1) assert.ok(Math.abs((await field()) - Number(coins) * px) < 0.02, `the field says what they come to: ${await field()}`);
    }
    await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
    await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "the order");
    const sent = (await limits()).at(-1);
    assert.equal(sent.size, Number(coins));
    assert.equal(sent.usd, undefined);
    // dollars from here on: on Limit, and back at the Smart Maker
    await typeUnder("Size", "750");
    assert.equal(await field(), 750);
    await desk.page.click(() => document.querySelector("[data-limit-best]"));
    await desk.frame();
    await holds(750, "dollars typed on Limit");
    await go("maker");
    await holds(750, "and the Smart Maker is in dollars again");
  }
  assert.deepEqual(desk.page.errors, []);
});

test("the share of the account pressed while the size is in coins is the size of Limit too", { skip }, async () => {
  await open();
  await advanced("size");
  await typeUnder("Size", "0.02");
  const before = await label();
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket-form] button")].find((b) => b.offsetParent && b.textContent.trim() === "25%"));
  await wait((b) => (document.querySelector("[data-ticket-action] [data-action-order]") ?? document.querySelector("[data-ticket-action] button")).textContent.replace(/\s+/g, " ").trim() !== b, "the size", [before]);
  const want = worth(await label(), await market());
  assert.ok(want > 2000 && Math.abs(want - 50000) > 1000, `${want}`);
  await go("limit");
  await holds(want, "25% in coins, then Limit");
});

test("a size by risk is the size of every other tab as its button said it; one that cannot be counted leaves the size of a new form, not the dollars of before", { skip }, async () => {
  for (const tab of TABS.slice(1)) {
    await open();
    const px = await market();
    await advanced("risk");
    await typeUnder("Max risk", "20");
    await desk.typeInto('[data-price-field="maker-sl"]', String(Math.round(px * 0.98)));
    await wait(() => /[\d.]+ BTC/.test(document.querySelector("[data-ticket-action]").textContent), "the size of the risk");
    const want = worth(await label(), px);
    assert.ok(want > 300 && want < 1100, `${want}`);
    await go(tab);
    await holds(want, `Smart Maker, risk $20, then ${tab}`);
  }
  await open();
  await advanced("risk");
  await typeUnder("Max risk", "20");
  await go("limit");
  await holds(1000, "a risk with no stop, then Limit");
});

test("dollars changed on another tab are the size of the tab that was in coins or by risk", { skip }, async () => {
  for (const [tab, usd] of [["limit", "700"], ["twap", "800"], ["entry", "900"]]) {
    await open();
    await advanced("size");
    await typeUnder("Size", "0.02");
    await go(tab);
    await typeUnder("Size|Total", usd);
    await go("maker");
    await holds(Number(usd), `$${usd} at ${tab}, then the Smart Maker`);
    await advanced("size");
    await holds(Number(usd), `$${usd} given in coins`);
  }
  // a ladder that was by risk goes back to dollars
  await go("ladder");
  await desk.page.click(() => [...document.querySelectorAll("[data-ladder-form] button")].find((b) => /^Max risk/.test(b.textContent.trim())));
  await go("limit");
  await desk.typeInto("[data-ticket-size] input", "1500");
  await go("ladder");
  await holds(1500, "$1,500 at Limit, then the ladder that was by risk");
});

test("dollars typed on any tab are on every other one, and every button says how much", { skip }, async () => {
  await open();
  let usd = 600;
  for (const from of ["limit", "twap", "ladder", "entry"])
    for (const to of TABS) {
      if (from === to) continue;
      await go(from);
      usd += 10;
      await typeUnder("Size|Total", String(usd));
      await go(to);
      await holds(usd, `$${usd} at ${from}, then ${to}`);
    }
  await go("iceberg");
  assert.match(await label(), /^Start iceberg · Buy 0\.\d{5} BTC$/);
  await go("entry");
  assert.match(await label(), /^Arm breakout · Buy \$\d+ BTC$/);
});

test("while the core counts Max the button cannot be pressed, and a size typed meanwhile stands", { skip }, async () => {
  const send = () => desk.page.evaluate(() => document.querySelector("[data-ticket-send]").disabled);
  for (const typed of [null, "300"]) {
    await open();
    await go("limit");
    await desk.typeInto("[data-ticket-size] input", "100");
    assert.equal(await send(), false);
    // the answer of the core comes when the test lets it
    await desk.page.evaluate(() => {
      const transport = window.__KERF_SANDBOX__.transport;
      const own = transport.fetch.bind(transport);
      window.__letGo = null;
      transport.fetch = (path, init) => (String(path).startsWith("/api/size-pct") ? new Promise((done) => (window.__letGo = () => done(own(path, init)))) : own(path, init));
    });
    await desk.page.click(() => [...document.querySelectorAll("[data-ticket-form] button")].find((b) => b.offsetParent && /^Max$/.test(b.textContent.trim())));
    await wait(() => window.__letGo !== null, "the question");
    assert.equal(await send(), true, "off while the size is counted");
    if (typed) await desk.typeInto("[data-ticket-size] input", typed);
    await desk.page.evaluate(() => window.__letGo());
    await wait(() => !document.querySelector("[data-ticket-send]").disabled, "the button on again");
    const now = worth(await label(), await market());
    if (typed) await holds(300, "typed while Max was counted");
    else assert.ok(now > 10000, `Max: ${now}`);
  }
});
