// The built /demo page at the window sizes its Smart Maker & Ladder tab went down at in v1.2.1 (React error #185, "Maximum update depth
// exceeded": 1366x768, 1280x720 and 800x600), and at 1920x1080, as a visitor gets it: dist/ served with dist/_headers, a browser that has never
// seen the page (so the card of the chart's gestures comes up and goes after five seconds), the demo's own clean start and
// the one with its overlays on (`?wow=1`: a Live R:R box, Walls, the ghost line, Whales) on a market that runs. No panel may fail and none may have to be put up again. What keeps it so is tested in the desk's own page:
// ui/tests/fit-settle.test.mjs and ui/tests/smart-tab-sizes-visual.test.mjs.
// Run it after `npm run build`. Without a build, or without Chrome, Chromium or Edge, it is skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, serveDist } from "./dist-host.mjs";

const browser = findBrowser();
const built = existsSync(path.join(DIST, "demo", "index.html")) || existsSync(path.join(DIST, "demo.html"));
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

/** how long a load is watched: past the five seconds of the gestures' card */
const WATCH_MS = 6500;
const SIZES = [
  [1366, 768],
  [1280, 720],
  [800, 600],
  [1920, 1080],
];

let host;
let page;

before(async () => {
  if (skip) return;
  host = await serveDist();
  // the visitor's own page: the Labs modules as a clean profile has them, not switched on by the test helper
  page = await launch(browser, { width: 1366, height: 768, labs: false });
});

after(async () => {
  await page?.close();
  await host?.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the page shows of its panels: the failed ones by their card, one being put up again, the chosen main tab, the chart. */
const LOOK = `(() => {
  const text = (node) => (node.textContent ?? "").replace(/\\s+/g, " ").trim();
  return {
    failed: [...document.querySelectorAll('[role="alert"]')].map(text).filter((line) => /failed/i.test(line)),
    restarting: [...document.querySelectorAll("[data-panel-restarting]")].map(text),
    tab: text(document.querySelector('[role="tab"][aria-selected="true"]') ?? document.body).slice(0, 40),
    card: document.querySelector("[data-classic-chart]")?.getAttribute("data-classic-chart") ?? null,
    canvas: document.querySelector("[data-chart-fit] canvas") !== null,
    hint: document.querySelector("[data-chart-hint]") !== null,
  };
})()`;

/** Opens /demo in a browser that holds nothing of the site, at a size, and watches it: a look every quarter of a second. */
async function load(width, height, query, desk) {
  page.desk = desk;
  await page.viewport(width, height);
  // a page of the same origin that runs nothing: its storage is the demo's
  await page.goto(`${host.origin}/no-such-page`);
  await page.evaluate(() => localStorage.clear());
  page.errors.length = 0;
  page.console.length = 0;
  await page.goto(`${host.origin}/demo${query}`);
  // under 900 px the page shows what the demo is in the desk's place; the desk opens by its button (tests/demo-narrow.test.mjs)
  if (width < 900) await page.click(() => document.querySelector("[data-demo-open]"));
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-chart-fit]") !== null, { what: "the demo's desk and its chart" });
  const looks = [];
  const started = Date.now();
  while (Date.now() - started < WATCH_MS) {
    looks.push(await page.evaluate(LOOK));
    await sleep(250);
  }
  looks.push(await page.evaluate(LOOK));
  return looks;
}

for (const [width, height] of SIZES) {
  test(`/demo loads whole at ${width}x${height}: no panel fails in the first seconds, on a fixed market and on the visit's own`, { skip, timeout: 120_000 }, async () => {
    // `?seed=7` is one market every time, with the overlays on, on the classic desk, where the panels went down: the heavier page; no query on the
    // new desk is what a visitor gets (a market seeded by the clock)
    for (const [query, desk] of [["?seed=7&wow=1", "classic"], ["", "modes"]]) {
      const what = `/demo${query} at ${width}x${height}`;
      const looks = await load(width, height, query, desk);
      assert.deepEqual(looks.flatMap((look) => look.failed), [], `${what}: no panel failed`);
      assert.deepEqual(looks.flatMap((look) => look.restarting), [], `${what}: no panel had to be put up again`);
      assert.deepEqual(page.errors.filter((line) => !/favicon/.test(line)), [], `${what}: nothing in the console`);
      // the load never comes near the limit of the chart's box (ui/src/fitSettle.ts): the line of a box that did not settle is not there
      assert.deepEqual(page.console.filter((line) => /the room of a chart did not settle/.test(line.text)).map((line) => line.text.slice(0, 160)), [], `${what}: every chart box settled within its few renders`);
      const last = looks[looks.length - 1];
      assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chart.overlays") !== null), query !== "", `${what}: the demo opens clean, the overlays are on only where the address asks`);
      assert.ok(last.canvas, `${what}: the chart is drawn`);
      if (desk === "modes") continue;
      assert.match(last.tab, /^Smart Maker & Ladder/, `${what}: the tab on show`);
      assert.equal(last.card, "candles", `${what}: with its overlays on the chart shows the candles`);
      assert.ok(looks.some((look) => look.hint), `${what}: the card of the gestures came up (a first visit)`);
      assert.equal(last.hint, false, `${what}: and went`);
    }
  });
}
