// v1.3.1 (look-131, N2), on the page of the new desk: one thing has one name.
// - The Panels menu offered "Analytics" and "Replay Lab"; in Review the same two are the pages Results and Replay. The menu, the head of the panel
//   once it is on the desk and the search say Results and Replay.
// - The stop of a position: the buttons say "Set stop" and "Move stop", the line of a position said "SL $62.1" and "no SL". It says "Stop $62.1"
//   and "no stop"; in the open card the price stands under the words "Exchange stop".
// The classic desk keeps the words of v1.2.3 (tests/labs-visual.test.mjs, tests/v123-position-row.test.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-panel-names");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });

/** The Panels menu, open: the names on its rows of panels to add, and every word in it. */
const panelsMenu = async () => {
  if (!(await desk.exists('[data-desk-menu="panels"]'))) {
    await desk.page.click(() => document.querySelector("[data-desk-panels-menu]"));
    await wait(() => document.querySelector('[data-desk-menu="panels"]') !== null, "the Panels menu");
  }
  return desk.page.evaluate(() => {
    const menu = document.querySelector('[data-desk-menu="panels"]');
    return {
      // a tile to add: its name, then the "+" mark
      add: Object.fromEntries([...menu.querySelectorAll("[data-panels-add]")].map((row) => [row.getAttribute("data-panels-add"), row.textContent.trim().replace(/\s*\+$/, "")])),
      here: Object.fromEntries([...menu.querySelectorAll("[data-panels-row]")].map((row) => [row.getAttribute("data-panels-row"), row.textContent.trim()])),
      text: menu.innerText,
      titles: [...menu.querySelectorAll("[title]")].map((el) => el.getAttribute("title")).join("\n"),
    };
  });
};

for (const labs of [false, true]) {
  test(`Labs ${labs ? "on" : "off"}: the Panels menu, the head of the panel and the search call the panels as Review calls its pages`, { skip, timeout: 180_000 }, async () => {
    await desk.open({ width: 1440, height: 900, desk: "modes", labs });
    await wait(() => document.querySelectorAll("[data-ws-frame]").length >= 1, "the panels of Trading");
    const menu = await panelsMenu();
    await shot(`panels-menu-labs-${labs ? "on" : "off"}-1440x900`);
    assert.equal(menu.add.analytics, "Results", `the row of the results: ${JSON.stringify(menu.add)}`);
    assert.equal(menu.add.script, labs ? "Script / Backtest" : "Replay", "the Script panel is the replay alone while Labs is off");
    assert.doesNotMatch(menu.text, /Analytics|Replay Lab/, "the menu has no second name for a page of Review");
    assert.doesNotMatch(menu.titles, /Add Analytics|Add Replay Lab/, "nor do its hints");

    // on the desk: the head of the panel, and the menu's row of it
    await desk.page.click(() => document.querySelector('[data-panels-add="analytics"]'));
    await wait(() => document.querySelector('[data-ws-frame][data-panel-id="analytics"]') !== null, "the Results panel on the desk");
    await desk.frame();
    const head = await desk.page.evaluate(() => {
      const frame = document.querySelector('[data-ws-frame][data-panel-id="analytics"]');
      const title = frame.querySelector("[data-panel-head-title]") ?? frame.querySelector('[role="tab"][aria-selected="true"]');
      return title?.textContent.trim() ?? null;
    });
    assert.match(head ?? "", /^Results$/i, "the head of the panel");
    const after = await panelsMenu();
    assert.match(after.here.analytics ?? "", /^Results/, `the menu's row of the panel that is on the desk: ${JSON.stringify(after.here)}`);
    assert.doesNotMatch(after.text, /Analytics|Replay Lab/);
    await shot(`panels-results-on-desk-labs-${labs ? "on" : "off"}-1440x900`);
    await desk.key("Escape");

    // the search offers the panels under the same names
    await desk.palette("add panel");
    const rows = await desk.paletteRows();
    const added = rows.filter((row) => row.id.startsWith("workspace:add:"));
    assert.ok(added.length > 0, `the search offers panels to add: ${JSON.stringify(rows.slice(0, 6))}`);
    assert.ok(!added.some((row) => /Analytics|Replay Lab/.test(row.text)), `no panel under a second name: ${JSON.stringify(added.map((row) => row.text))}`);
    const script = added.find((row) => row.id === "workspace:add:script");
    assert.match(script?.text ?? "", labs ? /Add panel: Script \/ Backtest/ : /Add panel: Replay(?! Lab)/, "the Script panel in the search");
    await desk.key("Escape");
    assert.deepEqual(desk.page.errors, [], "no error on the page");
  });
}

test("the line of a position says Stop, as its buttons do: \"Stop $…\", \"no stop\", and the open card has the price under Exchange stop", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  // three positions: the strip shows a line each (the one-line form, from three)
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 300 });
  await desk.post("/api/order/market", { coin: "BTC", is_buy: true, usd: 500 });
  await desk.run(6);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 3, tp_pct: 4 });
  await desk.run(6);
  await wait(() => document.querySelectorAll("[data-position-card]").length === 3, "a line for each of the three positions");
  await wait(() => /\$\d/.test(document.querySelector('[data-position-card="HYPE"] [data-stop-chip]')?.textContent ?? ""), "the stop of HYPE in its line");
  await desk.frame();
  const chips = await desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-position-card]")].map((card) => [card.getAttribute("data-position-card"), card.querySelector("[data-stop-chip]")?.textContent.trim() ?? null])));
  assert.match(chips.HYPE, /^Stop \$\d.* Target \$\d/, `an armed stop, with its take-profit: ${JSON.stringify(chips)}`);
  assert.equal(chips.ETH, "no stop");
  assert.equal(chips.BTC, "no stop");
  await shot("positions-lines-stop-1440x900");
  // the buttons of the same lines
  const buttons = await desk.page.evaluate(() => [...document.querySelectorAll("[data-position-card] button")].map((b) => b.textContent.trim()).filter((word) => /stop|SL/i.test(word)));
  assert.ok(buttons.length > 0 && buttons.every((word) => /^(Set|Move) stop$/.test(word)), `the buttons: ${JSON.stringify(buttons)}`);
  // open the card of HYPE: the stop's block
  await desk.page.click(() => document.querySelector('[data-position-card="HYPE"] [data-stop-chip]'));
  await wait(() => document.querySelector('[data-position-card="HYPE"] [data-card-stop]') !== null, "the card of HYPE, open");
  const block = await desk.page.evaluate(() => document.querySelector('[data-position-card="HYPE"] [data-card-stop]').innerText.replace(/\s+/g, " ").trim());
  assert.match(block, /^Exchange stop \$\d/i, `the price stands under its words: ${block}`);
  await shot("positions-card-stop-1440x900");
  // nowhere in the strip is the stop called by a second name
  const strip = await desk.page.evaluate(() => document.querySelector("[data-bottom-panel]").innerText);
  assert.doesNotMatch(strip, /\b(SL|TP)\b/, "no \"SL\" and no \"TP\" in the strip");
  // nor in the ticket, whose card has the position of its market in the words of the chart
  await desk.post("/api/select", { coin: "HYPE" });
  await wait(() => /Stop \$/.test(document.querySelector('[data-market-card="HYPE"] [data-market-card-position]')?.innerText ?? ""), "the position of HYPE in the ticket");
  const card = await desk.page.evaluate(() => document.querySelector('[data-market-card="HYPE"] [data-market-card-position]').innerText.replace(/\s+/g, " ").trim());
  assert.match(card, /Stop \$[\d.,]+ · Target \$[\d.,]+/, card);
  assert.doesNotMatch(card, /\b(SL|TP)\b/, card);
  assert.deepEqual(desk.page.errors, [], "no error on the page");
});
