// Crosshair Sync in headless Chrome on the sandbox: with two or four charts the vertical time line of the crosshair follows the pointer
// on the other charts (the price line stays on the chart under the pointer), a compact Sync button in the chart toolbar and the Alt+Y
// key turn it over, it is on by default and saved, and with one chart there is no button and no line. At 1280x720 and 1920x1080.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { press } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-sync");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const move = (x, y) => desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});
/** the x of the shared time line on each chart (null: none) */
const syncXs = () => desk.page.evaluate((selector) => [...document.querySelectorAll(selector)].map((wrap) => (wrap.dataset.chartSyncX === undefined ? null : Number(wrap.dataset.chartSyncX))), CHART);
const button = () => desk.page.evaluate(() => { const el = document.querySelector("[data-chart-sync]"); return el ? { state: el.dataset.chartSync, pressed: el.getAttribute("aria-pressed"), title: el.title, text: el.innerText.trim() } : null; });
const waitSync = (check, what) => desk.page.waitFor(check, { args: [CHART], what, timeout: 6000 });

for (const [width, height] of SIZES) {
  test(`${width}x${height}: two charts share the time line of the crosshair: the other chart draws it where the pointer's time is, the chart under the pointer keeps its own`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "2" });
    await desk.run(6);
    await sleep(200);
    const b = await button();
    assert.ok(b, "a Sync button in the toolbar with two charts");
    assert.deepEqual([b.state, b.pressed, b.text.toLowerCase()], ["on", "true", "sync"], "on by default");
    assert.match(b.title, /Crosshair Sync is on/);
    assert.deepEqual(await syncXs(), [null, null], "nothing while the pointer is elsewhere");
    const first = await read(desk, 0);
    const second = await read(desk, 1);
    // the pointer on the first chart: the second shows a line at the same time
    await move(first.left + first.paneW * 0.3, first.top + first.paneH * 0.5);
    await waitSync((selector) => document.querySelectorAll(selector)[1].dataset.chartSyncX !== undefined, "the line on the second chart");
    let xs = await syncXs();
    assert.equal(xs[0], null, "the chart under the pointer has its own crosshair, no second line");
    assert.ok(xs[1] > 0 && xs[1] < second.paneW, `inside the second chart's pane: ${xs[1]}`);
    // the second chart has a timeframe of its own: the line stands where that chart has the pointer's time, which is not the same x
    // it follows
    await move(first.left + first.paneW * 0.7, first.top + first.paneH * 0.5);
    await desk.page.waitFor((selector, before) => Number(document.querySelectorAll(selector)[1].dataset.chartSyncX) > before, { args: [CHART, xs[1]], what: "the line follows the pointer" });
    // the other way round: the pointer on the second chart's newest candle, a time the first chart (another timeframe) also shows
    // (a fixed share of the pane can stand on a time before or after what the first chart has on screen)
    const now = await read(desk, 1);
    const newestX = Math.min(now.paneW * 0.95, Math.max(now.paneW * 0.05, now.paneW - 1 - now.offset * now.spacing - now.spacing / 2));
    await move(now.left + newestX, now.top + now.paneH * 0.5);
    await waitSync((selector) => document.querySelectorAll(selector)[0].dataset.chartSyncX !== undefined && document.querySelectorAll(selector)[1].dataset.chartSyncX === undefined, "the line on the first chart, none on the second");
    xs = await syncXs();
    assert.ok(xs[0] > 0 && xs[1] === null);
    // the pointer leaves the charts: the line goes
    await move(first.left + first.paneW / 2, 5);
    await waitSync((selector) => [...document.querySelectorAll(selector)].every((wrap) => wrap.dataset.chartSyncX === undefined), "the lines gone");
    await desk.probe(`${width}x${height}: sync`);
    assert.deepEqual(errors(), []);
  });
}

test("the Sync button and Alt+Y turn it off and on, and the choice is saved", { skip }, async () => {
  await openChart(desk, { width: 1920, height: 1080, layout: "2" });
  await desk.run(6);
  const first = await read(desk, 0);
  await desk.page.click(() => document.querySelector("[data-chart-sync]"));
  await desk.page.waitFor(() => document.querySelector("[data-chart-sync]").dataset.chartSync === "off", { what: "Sync off" });
  assert.equal(await desk.stored("kerf.chart.sync"), "off", "saved with the chart's other choices");
  assert.match((await button()).title, /Crosshair Sync is off/);
  await move(first.left + first.paneW * 0.4, first.top + first.paneH * 0.5);
  await sleep(300);
  assert.deepEqual(await syncXs(), [null, null], "off: each chart has its own crosshair only");
  // the key turns it on again (it needs no execution hotkeys: it is a chart key)
  await press(desk, "Alt+Y");
  await desk.page.waitFor(() => document.querySelector("[data-chart-sync]").dataset.chartSync === "on", { what: "Sync on by Alt+Y" });
  await move(first.left + first.paneW * 0.5, first.top + first.paneH * 0.45);
  await waitSync((selector) => document.querySelectorAll(selector)[1].dataset.chartSyncX !== undefined, "the line is back");
  // turned off while a line is shown: it goes at once
  await desk.page.click(() => document.querySelector("[data-chart-sync]"));
  await waitSync((selector) => [...document.querySelectorAll(selector)].every((wrap) => wrap.dataset.chartSyncX === undefined), "the line goes with the switch");
  // a reload keeps the choice
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk after a reload" });
  await desk.run(8);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor(() => document.querySelector("[data-chart-sync]")?.dataset.chartSync === "off", { what: "the choice kept" });
  assert.deepEqual(errors(), []);
});

test("four charts: the line is on the three others; one chart has no button and no line", { skip }, async () => {
  await openChart(desk, { width: 1920, height: 1080, layout: "4" });
  await desk.run(6);
  await sleep(200);
  assert.ok(await button(), "a button with four charts");
  const first = await read(desk, 0);
  await move(first.left + first.paneW * 0.35, first.top + first.paneH * 0.5);
  await waitSync((selector) => [1, 2, 3].every((i) => document.querySelectorAll(selector)[i].dataset.chartSyncX !== undefined), "the line on each of the three others");
  const xs = await syncXs();
  assert.equal(xs[0], null);
  assert.ok(xs.slice(1).every((x) => x > 0));
  // one chart: nothing to sync, no button, and the pointer draws no line
  await openChart(desk, { width: 1920, height: 1080, layout: "1" });
  await desk.run(6);
  assert.equal(await button(), null, "no button with one chart");
  const only = await read(desk, 0);
  await move(only.left + only.paneW * 0.4, only.top + only.paneH * 0.5);
  await sleep(250);
  assert.deepEqual(await syncXs(), [null]);
  assert.deepEqual(errors(), []);
});
