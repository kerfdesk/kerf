// v1.3.1 (look-131, L-11): where a ladder's orders live. On a real desk the ladder's card said "ON EXCHANGE" and the same orders were "Buy $17
// in KERF" on the chart and "Local: A pair's entry, hedge and exit are driven by KERF" in Orders. KERF writes the owner of every task's order
// as "engine#<number>" (the number of the task, not its kind); the sandbox wrote "ladder#5", so no test saw it. Here the sandbox's state is
// given the real desk's owners, in a real browser: the page reads the task from the state's own lists, and every place says the same.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("task-owner");
});

after(async () => {
  await desk?.stop();
});

/** The owners as a real desk sends them: the number of the task, and "engine" for its kind. */
const asRealOwners = () =>
  desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, orders: m.orders.map((order) => ({ ...order, owner: order.owner.replace(/^(?:ladder|chase|split|twap|entry|iceberg|pair|reverse)#/, "engine#") })) } : m);
  });

const orderRows = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-order-row]")].map((row) => {
      const badge = row.querySelector("[data-placement]");
      return { oid: String(row.dataset.orderRow), place: badge?.dataset.placement ?? null, word: badge?.dataset.word ?? null, title: badge?.title ?? "", text: row.innerText.replace(/\s+/g, " ").trim() };
    }),
  );

test("a ladder's resting levels are on the exchange in Orders, in a ladder's words; a Smart Maker's order is KERF's; the ticket lists the levels once", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false });
  await asRealOwners();
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: 20, end_bps: 80 });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, offset_ticks: 12, max_chase_bps: 5 });
  await desk.run(12);
  // the simulated core's own names, to know which order is whose
  const state = await desk.state();
  const ladder = state.orders.filter((order) => order.owner.startsWith("ladder#")).map((order) => String(order.oid));
  const maker = state.orders.filter((order) => order.owner.startsWith("chase#")).map((order) => String(order.oid));
  assert.equal(ladder.length, 5, "five levels rest");
  assert.ok(maker.length > 0, "the Smart Maker's order rests");
  // and what the page was sent: no kind, as a real desk sends it
  const sent = await desk.page.evaluate(() => window.__KERF_SANDBOX__.mangle({ t: "state", orders: window.__KERF_SANDBOX__.desk().state().orders }).orders.map((order) => order.owner));
  assert.ok(sent.length >= 6 && sent.every((owner) => /^engine#\d+$/.test(owner)), `the page is sent ${sent.join(", ")}`);

  await desk.bottomTab("^Orders");
  await desk.page.waitFor(() => document.querySelectorAll("[data-order-row]").length >= 6, { what: "the orders listed" });
  const rows = await orderRows();
  const listed = rows.map((r) => `${r.oid} ${r.place}`).join(", ");
  for (const oid of ladder) {
    const row = rows.find((r) => r.oid === oid);
    assert.ok(row, `the ladder's level #${oid} is listed (${listed})`);
    assert.equal(row.place, "exchange", `the ladder's level #${oid}: ${row.title}`);
    assert.match(row.title, /^On-exchange: A level of a scaled ladder: a resting limit order on Hyperliquid\.\nRests on Hyperliquid: it keeps working if KERF closes or the internet drops\./);
  }
  // (the Smart Maker moves its order with the book, so its number changes from one message to the next: its rows are the ones that are not the ladder's)
  const moved = rows.filter((row) => !ladder.includes(row.oid));
  assert.ok(moved.length > 0, `the Smart Maker's order is listed (${listed})`);
  for (const row of moved) {
    assert.equal(row.place, "local", `the Smart Maker's order #${row.oid}: ${row.title}`);
    assert.match(row.title, /^Local: Smart Maker re-quotes the order as the book moves/);
  }
  assert.ok(rows.every((row) => !/pair's entry, hedge and exit/.test(row.title)), "no order of these is a pair's");

  // the ticket: the ladder's card says where its levels rest, and the market's card does not list them a second time
  const ticket = await desk.page.evaluate(() => ({
    listed: [...document.querySelectorAll("[data-ticket-working] [data-market-card-order]")].map((el) => String(el.dataset.marketCardOrder)),
    words: document.querySelector("[data-ticket-working]")?.innerText.replace(/\s+/g, " ") ?? "",
  }));
  assert.deepEqual(ticket.listed.filter((oid) => ladder.includes(oid)), [], "the ladder's levels are on the ladder's card, not listed again under it");
  assert.match(ticket.words, /ladder/i);
  assert.deepEqual(desk.page.errors, []);
});
