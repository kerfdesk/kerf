// Switching from one chart to two with the overlays on (Walls, Whale Liq, Ghost, Whales, My Fills) must not take the Smart Maker panel
// down. Found on a real desk on 2026-12-08: the panel's boundary showed TRY AGAIN after "TypeError: Cannot read properties of undefined
// (reading 't')" in chartOverlayLayer.layout. The first chart is made smaller (the room of one chart is shared by two) in the same turn
// that it holds no candles for a moment: the library lays the chart out on the old candles and, while that layout asks it for a
// price's y, tells the chart its range moved; the chart hands the layer the candles it has now, none, and the Ghost line (which has
// points) read the first of them. It happens on every switch in the sandbox, so the test has no timing to arrange. Two starts: the
// plain sandbox with the five overlays switched on, and the public demo's wow start (?wow=1, where Walls, Ghost and Whales are on by
// default, the clock running). The unit test of the layer alone, with no browser, is chart-overlay-layer.test.mjs.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHART, openChart } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("overlays-two");
});

after(async () => {
  await desk?.stop();
});

/** The five overlays of the toolbar on (Levels stays off), as the browser keeps them. */
const FIVE_ON = JSON.stringify({ v: 1, walls: { on: true }, liq: { on: true }, ghost: { on: true, venue: "auto" }, bubbles: { on: true }, fills: { on: true } });

const summary = (index = 0) => desk.page.evaluate((selector, n) => JSON.parse(document.querySelectorAll(selector)[n]?.dataset.chartOverlays ?? "null"), CHART, index);
const charts = () => desk.page.evaluate((selector) => document.querySelectorAll(selector).length, CHART);
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
/** The panels that are showing their boundary's card (it says what failed and has a Try again button). */
const failedPanels = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="alert"]')].map((el) => el.innerText.replace(/\s+/g, " ").trim()).filter((text) => /try again/i.test(text)));
const pressed = (label) => desk.page.evaluate((text) => [...document.querySelectorAll("[data-chart-tools] button")].find((b) => b.textContent.trim() === text)?.getAttribute("aria-pressed") ?? null, label);

/** Runs the clock until the first chart draws its Ghost line (it needs a few readings of the other venue's price). */
async function untilGhost(live) {
  for (let i = 0; i < 40; i += 1) {
    if (!live) await desk.run(40);
    else await sleep(500);
    const sum = await summary();
    if (sum && sum.ghost > 2) return sum;
  }
  assert.fail("the Ghost line never had points on the first chart");
}

/** The chart count is pressed to `count` ("1", "2"): waits for the charts to stand, or for a panel to fail, then lets the desk run a little. */
async function showCharts(count) {
  await desk.press(`^${count}$`, "[data-chart-tools]");
  await desk.page.waitFor(
    (selector, n) => (document.querySelectorAll(selector).length === n && [...document.querySelectorAll(selector)].every((w) => Boolean(w.dataset.axisRows))) || [...document.querySelectorAll('[role="alert"]')].some((el) => /try again/i.test(el.innerText)),
    { args: [CHART, Number(count)], what: `${count} chart(s) with candles, or a panel that failed` },
  );
  await desk.run(12);
  await sleep(300);
}

/** What must hold after each switch: no panel fell back to its boundary, nothing in the console, the charts stand and the first still draws its Ghost line. */
async function holds(where, count) {
  assert.deepEqual(await failedPanels(), [], `${where}: no panel tripped its boundary`);
  assert.deepEqual(errors(), [], `${where}: no console error`);
  assert.equal(await charts(), count, `${where}: ${count} chart(s) on the page`);
  await desk.page.waitFor((selector) => (JSON.parse(document.querySelector(selector)?.dataset.chartOverlays ?? "null")?.ghost ?? 0) > 0, { args: [CHART], what: `${where}: the first chart drawing its Ghost line again`, timeout: 15_000 });
}

test("plain sandbox, the five overlays on: one chart to two, and back, takes no panel down", { skip }, async () => {
  await openChart(desk, { layout: "1", prefs: { "kerf.chart.overlays": FIVE_ON, "kerf.demo.feeds": "on" } });
  for (const label of ["Walls", "Whale Liq", "Ghost", "Whales", "Fills"]) assert.equal(await pressed(label), "true", `${label} is on`);
  const one = await untilGhost(false);
  assert.ok(one.bands > 0 && one.ghost > 2, `one chart draws walls and the Ghost line: ${JSON.stringify({ bands: one.bands, ghost: one.ghost })}`);
  await showCharts("2");
  await holds("two charts", 2);
  await showCharts("1");
  await holds("one chart again", 1);
  await showCharts("2");
  await holds("two charts again", 2);
});

test("the public demo's wow start (?wow=1): one chart to two takes no panel down", { skip }, async () => {
  const { page } = desk;
  page.errors.length = 0;
  await page.viewport(1920, 1080);
  await page.goto(`${desk.server.url}/no-desk.html`);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${desk.server.url}/?seed=42&wow=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  if (!(await desk.exists(CHART))) await desk.press("^Candles$");
  await page.waitFor((s) => Boolean(document.querySelector(s)?.dataset.chartPaneSize), { args: [CHART], what: "the chart" });
  for (const label of ["Walls", "Ghost", "Whales"]) assert.equal(await pressed(label), "true", `${label} is on at the wow start`);
  await untilGhost(true);
  await showCharts("2");
  await holds("two charts", 2);
  await showCharts("1");
  await holds("one chart again", 1);
});
