// The newcomer's second look at Bots (23.12, look-131 part N2), on the screen. In the sandbox, at 1280x720:
//   3. the sample bot refused beside the person's own Paper position: the reason stands in the sample's row, beside its button, with
//      "Close ETH and start", which closes the position and starts the sample;
//   1. the sample bot's card counts from the events its journal shows: Fills, Position, P&L, Filled as maker and Cost;
//   7. Activity starts with fills and refusals; the orders and cancels the bots sent are a press away, and counted;
//   6. a bot of all markets whose order rests on BTC: Orders in flight opens on BTC and says 1, as its tab does, and the journal's line
//      keeps its price;
//   4. that bot's checklist has its six items, and the count says so;
//   8. the lane of the list does not name Hyperliquid in the sandbox.
// The pure half is tests/v131-bots-n2.test.mjs. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("bots-n2");
});
after(async () => {
  await desk?.stop();
});

const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);

/** The sandbox with no bot, on its real clock: the bots made here take seconds to ask and to trade. */
async function openEmpty(size = [1280, 720]) {
  await desk.open({ width: size[0], height: size[1], desk: "modes", labs: false, query: "", frozen: false });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await desk.page.waitFor(() => document.querySelector("[data-bots-empty]") !== null, { what: "the screen with no bot" });
}

const logTab = (name) => desk.page.click((n) => [...document.querySelectorAll("[data-bots-pane='log'] button")].find((b) => b.textContent.trim().startsWith(n)), name);

test("the sample refused beside a person's position says so in its own row with the press that sets it right, and then trades with its figures counted from its fills", { skip, timeout: 240_000 }, async () => {
  await openEmpty();
  // the first thing a newcomer does: buys
  await desk.post("/api/order/market", { coin: "ETH", is_buy: true, usd: 100 });
  await click('[data-bots-empty] [data-connect-press="sample"]');
  await desk.page.waitFor(() => document.querySelector('[data-connect-refused="sample"]') !== null, { what: "the refusal in the sample's row" });
  const said = await desk.page.evaluate(() => {
    const box = (el) => el.getBoundingClientRect();
    const row = document.querySelector('[role="dialog"] [data-connect-way="sample"]');
    const refused = row.querySelector("[data-connect-refused]");
    const press = refused.querySelector("[data-connect-refused-press]");
    const start = row.querySelector('[data-connect-press="sample"]');
    return {
      text: refused.querySelector("[role=alert]").innerText.trim(),
      press: press.innerText.trim(),
      // how far the reason is from the button that was pressed
      gap: Math.round(Math.max(0, box(refused).top - box(start).bottom, box(start).top - box(refused).bottom)),
      inRow: box(refused).top >= box(row).top && box(refused).bottom <= box(row).bottom + 1,
      onScreen: box(press).bottom <= innerHeight && box(press).right <= innerWidth,
      foot: document.querySelector('[role="dialog"] [data-error-line]')?.innerText ?? null,
      pressHeight: Math.round(box(press).height),
    };
  });
  assert.match(said.text, /^Not started: you are long \d+(\.\d+)? ETH in Paper, and a bot opens nothing beside your position\.$/);
  assert.equal(said.press, "Close ETH and start");
  assert.ok(said.inRow && said.gap <= 40 && said.onScreen, `the reason and its press are in the sample's row, on the screen: ${JSON.stringify(said)}`);
  assert.equal(said.foot, null, "it is not said a second time at the foot");
  await desk.probe("the sample's refusal in its row", '[role="dialog"]');
  // the press closes the person's ETH in Paper and starts the sample. A person reads the line first: a click within half a second of the
  // one that asked for the sample is taken for its double and starts nothing (the guard of one press, one entry)
  await new Promise((r) => setTimeout(r, 800));
  await click("[data-connect-refused-press]");
  try {
    await desk.page.waitFor(() => document.querySelector('[data-connect-screen="sample"]') !== null, { what: "the sample's screen", timeout: 20_000 });
  } catch (e) {
    const left = await desk.page.evaluate(() => ({
      dialog: document.querySelector('[role="dialog"]')?.innerText.slice(0, 900),
      requests: window.__KERF_SANDBOX__.requests.filter((r) => /sample|close|order/.test(r.path)).map((r) => `${r.path} ${r.ok} ${JSON.stringify(r.error ?? r.answer ?? "").slice(0, 120)}`),
    }));
    throw new Error(`${e.message}: ${JSON.stringify(left)}`);
  }
  const sent = await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/positions/close").map((r) => ({ ok: r.ok, body: r.body })));
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.equal(sent[0].ok, true);
  await click("[data-connect-done]");
  await desk.page.waitFor(() => document.querySelector("[data-bot-row]") !== null && document.querySelector('[role="dialog"]') === null, { what: "the sample bot in the list" });
  await click("[data-bot-row]");
  await desk.page.waitFor(() => document.querySelector("[data-bot-card]") !== null, { what: "its card" });

  // 8: the sandbox's lane is not named after the exchange
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bots-lane-name]").textContent.trim()), "Orders on their way, simulated");

  // 7: Activity starts with fills and refusals. The bot has sent orders by now and no fill yet: the log says where the orders are
  await desk.page.waitFor(() => Number(document.querySelector("[data-activity-hidden]")?.dataset.activityHidden ?? 0) >= 2, { what: "the bot's first orders, counted and not shown", timeout: 30_000 });
  const quiet = await desk.page.evaluate(() => ({
    lines: document.querySelector("[data-activity-lines]").dataset.activityLines,
    checked: [...document.querySelectorAll("[data-activity-choice]")].map((b) => `${b.textContent.trim()}:${b.getAttribute("aria-checked")}`),
    rows: [...document.querySelectorAll("[data-bots-activity] [data-activity-row]")].map((r) => r.innerText),
    hidden: document.querySelector("[data-activity-hidden]").textContent.trim(),
  }));
  assert.equal(quiet.lines, "fills");
  assert.deepEqual(quiet.checked, ["Fills and refusals:true", "Everything:false"]);
  assert.ok(quiet.rows.every((r) => !/order sent|cancel sent/.test(r)), JSON.stringify(quiet.rows));
  assert.match(quiet.hidden, /^\d+ orders and cancels not shown$/);

  // 1: the first fill. The card and the journal are one look of the same events
  const figures = () =>
    desk.page.evaluate(() => {
      const card = document.querySelector("[data-bot-card]").innerText;
      const of = (name) => new RegExp(`${name}\\n([^\\n]+)`).exec(card)?.[1] ?? null;
      return {
        fills: Number(of("Fills")),
        position: of("Position"),
        pnl: of("P&L"),
        maker: of("Filled as maker"),
        cost: of("Cost"),
        journal: [...document.querySelectorAll("[data-bots-activity] [data-activity-row]")].map((r) => r.innerText.replace(/\s+/g, " ")).filter((r) => / filled/.test(r)),
        tab: document.querySelector("[data-bots-view='flight']").textContent.trim(),
      };
    });
  await desk.page.waitFor(() => /Fills\n[1-9]/.test(document.querySelector("[data-bot-card]")?.innerText ?? ""), { what: "the sample's first fill on its card", timeout: 40_000 });
  const one = await figures();
  assert.ok(one.fills >= 1, JSON.stringify(one));
  assert.equal(one.journal.length, one.fills, `the journal has a line for each fill the card counts: ${JSON.stringify(one)}`);
  assert.match(one.journal.at(-1), /quoter-eth ETH buy filled · maker · 0\.02 /, "its first fill is the bid, taken");
  assert.equal(one.maker, "100%");
  assert.notEqual(one.pnl, "no fills yet");
  assert.notEqual(one.cost, "no fills yet", "a bot with a fill does not say it has none");
  if (one.fills === 1) assert.match(one.position, /^\+\$\d+/, `after the buy it holds ETH: ${JSON.stringify(one)}`);
  // and the second: the offer taken, the position closed, the result on the card
  await desk.page.waitFor(() => /Fills\n([2-9]|\d\d)/.test(document.querySelector("[data-bot-card]")?.innerText ?? ""), { what: "the sale after it", timeout: 40_000 });
  const two = await figures();
  assert.equal(two.journal.length, two.fills, JSON.stringify(two));
  assert.ok(two.journal.some((r) => /ETH sell filled · maker/.test(r)), JSON.stringify(two.journal));
  assert.match(two.pnl, /^[+−]\$\d+\.\d\d$/, `Today is a sum: ${JSON.stringify(two)}`);

  // 7: everything is a press away, and the count of what was left out goes with it
  await click('[data-activity-choice="all"]');
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-bots-activity] [data-activity-row]")].some((r) => /order sent/.test(r.innerText)), { what: "the orders in the log" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-activity-hidden]")), null);
  assert.equal(await desk.page.evaluate(() => localStorage.getItem("kerf.bots.activity")), "all");
  await desk.probe("Activity with its choice of lines", "[data-bots-page]");
  await click('[data-activity-choice="fills"]');

  // 6: the tab's number and the view's are the same orders
  await click("[data-bots-view='flight']");
  await desk.page.waitFor(() => document.querySelectorAll("[data-flight-tag]").length > 0, { what: "the sample's quotes on the book" });
  const flight = await desk.page.evaluate(() => ({
    tab: document.querySelector("[data-bots-view='flight']").textContent.trim(),
    inside: /(\d+)\s*in flight/.exec(document.querySelector("[data-orders-in-flight]").innerText)?.[1],
    market: [...document.querySelectorAll("[data-orders-in-flight] [role='radio']")].find((b) => b.getAttribute("aria-checked") === "true")?.textContent.trim(),
  }));
  assert.equal(flight.market, "ETH");
  assert.equal(flight.inside, flight.tab, JSON.stringify(flight));
  assert.deepEqual(desk.page.errors, []);
});

test("a bot of all markets whose order rests on BTC: Orders in flight opens there and says what its tab says, the journal's line keeps its price, and the checklist has six items", { skip, timeout: 180_000 }, async () => {
  await openEmpty();
  // the account holds ETH by hand: the bot of all markets places on the next market
  await desk.post("/api/order/market", { coin: "ETH", is_buy: true, usd: 100 });
  await click('[data-bots-empty] [data-connect-press="code"]');
  await desk.page.waitFor(() => document.querySelector('[data-connect-screen="code"]') !== null, { what: "the address of the new bot" });
  await click("[data-connect-done]");
  await desk.page.waitFor(() => document.querySelector("[data-bot-row]") !== null && document.querySelector('[role="dialog"]') === null, { what: "the bot in the list" });
  await click("[data-bot-row]");
  await desk.page.waitFor(() => document.querySelector("[data-bot-card]") !== null, { what: "its card" });

  // 4: the checklist says how many items it has, and has them
  const list = await desk.page.evaluate(() => {
    const fold = document.querySelector("[data-fold='checklist']");
    const hint = fold.querySelector("button").innerText.replace(/\s+/g, " ").trim();
    fold.querySelector("button[aria-expanded='false']")?.click();
    return hint;
  });
  assert.match(list, /^Checklist 1 of 6/);
  await desk.page.waitFor(() => document.querySelectorAll("[data-fold='checklist'] [data-check-item]").length === 6, { what: "the six items of the checklist" });

  // its first order: one line of the journal under Everything, at one price
  await desk.page.waitFor(() => document.querySelector("[data-bots-view='flight']")?.textContent.trim() === "1", { what: "the bot's first order", timeout: 40_000 });
  await click('[data-activity-choice="all"]');
  const line = () =>
    desk.page.evaluate(() => [...document.querySelectorAll("[data-bots-activity] [data-activity-row]")].map((r) => r.innerText.replace(/\s+/g, " ").trim()).filter((r) => /order sent/.test(r)));
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-bots-activity] [data-activity-row]")].some((r) => /BTC buy order sent/.test(r.innerText)), { what: "the order's line" });
  const first = await line();
  assert.equal(first.length, 1, JSON.stringify(first));
  // the market moves on for a while (the sandbox's prices tick): the line is the same line
  await new Promise((r) => setTimeout(r, 12_000));
  assert.deepEqual(await line(), first, "the line of the journal keeps its time and its price");

  // Orders in flight opens on the market of the order, and counts what its tab counts
  await click("[data-bots-view='flight']");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-orders-in-flight] [role='radio']")].some((b) => b.textContent.trim() === "BTC" && b.getAttribute("aria-checked") === "true"), { what: "the view on BTC", timeout: 20_000 });
  await desk.page.waitFor(() => /(^|\s)1\s*in flight/.test(document.querySelector("[data-orders-in-flight]").innerText), { what: "the order in the view", timeout: 20_000 });
  const flight = await desk.page.evaluate(() => ({
    tab: document.querySelector("[data-bots-view='flight']").textContent.trim(),
    inside: /(\d+)\s*in flight/.exec(document.querySelector("[data-orders-in-flight]").innerText)?.[1],
    markets: [...document.querySelectorAll("[data-orders-in-flight] [role='radio']")].map((b) => b.textContent.trim()),
  }));
  assert.deepEqual(flight, { tab: "1", inside: "1", markets: ["BTC"] });
  await desk.probe("Orders in flight on the market of the bot's order", "[data-bots-page]");
  await logTab("Activity");
  assert.deepEqual(desk.page.errors, []);
});
