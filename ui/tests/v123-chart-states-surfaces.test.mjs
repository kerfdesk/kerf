// v1.2.3, the chart's three states on the other surfaces that load candles (see v123-chart-states.test.mjs for the desk's own chart and a
// further chart): a Bar Replay reads its bars once from the exchange (`POST /api/script/bars`): loading, then ready, or the refusal with
// Retry (too few bars is a refusal: "Hyperliquid gave too few closed bars of this market to replay"); a chart that shows a spread asks the
// desk for the bars of the two markets (`POST /api/script/bars` with `spread`): loading, an answer with no bar at all ("No bars of this
// spread in this window."), or the refusal with Retry. Every refusal can be asked again from the chart.
// At 1366x768 and 1920x1080; every test fails on any pageerror / console.error. KERF_SHOTS=<folder> saves screenshots.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { openChart } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-chart-states-surfaces");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const CHART = "main [data-axis-rows]";

const note = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const found = wrap?.querySelector("[data-chart-note]");
    return { kind: found ? found.dataset.chartNote : null, text: found ? (found.querySelector("[data-chart-note-text]")?.textContent ?? "") : "", retry: found?.querySelector("[data-chart-retry]")?.textContent.trim() ?? null, bars: Number(wrap?.dataset.chartBars) };
  }, CHART);
const waitNote = (kind, what) =>
  desk.page.waitFor((want) => {
    const found = document.querySelector("main [data-axis-rows]")?.querySelector("[data-chart-note]");
    return (found ? found.dataset.chartNote : null) === want;
  }, { args: [kind], what, timeout: 15_000 });
const waitBars = (count, what) => desk.page.waitFor((least) => Number(document.querySelector("main [data-axis-rows]")?.dataset.chartBars) >= least && !document.querySelector("main [data-axis-rows] [data-chart-note]"), { args: [count], what, timeout: 15_000 });

/** What `POST /api/script/bars` answers, by mode: `pass`, `refuse` (HTTP 400), `hold` (no answer until `release`), `none` (an answer with no bar). Replay and spread asks are told apart by their body. */
const install = () =>
  desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    const hold = (window.__bars = { replay: "pass", spread: "pass", release: [] });
    transport.fetch = (path, init) => {
      if (path !== "/api/script/bars") return real(path, init);
      let body = {};
      try {
        body = JSON.parse(init?.body ?? "{}");
      } catch {
        body = {};
      }
      const mode = body.spread ? hold.spread : hold.replay;
      if (mode === "refuse") return Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "the bars could not be read" }) });
      if (mode === "none") return Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true, data: { time: [], open: [], high: [], low: [], close: [], volume: [] } }) });
      if (mode === "hold") return new Promise((resolve) => hold.release.push(() => resolve(real(path, init))));
      return real(path, init);
    };
  });
const bars = (what, mode) => desk.page.evaluate((w, m) => (window.__bars[w] = m), what, mode);
/**
 * Lets the held asks go, and holds no more. It first waits for the page's ask to BE in the hold: the chart draws "loading" as it renders, and
 * its ask goes out from an effect a moment later (seen: 90 to 120 ms after the click), so a release made the moment the note shows would let
 * go of nothing, the ask would then be held for ever and the chart would say "No candles ... within 10 s" (the test timed out waiting for bars).
 */
const release = async () => {
  await desk.page.waitFor(() => window.__bars.release.length > 0, { what: "the ask the desk is holding", timeout: 15_000 });
  await desk.page.evaluate(() => {
    window.__bars.replay = "pass";
    window.__bars.spread = "pass";
    window.__bars.release.splice(0).forEach((go) => go());
  });
};
// the timeframe of the chart: the one switch of the page (a single chart)
const interval = (label) =>
  desk.page.click((l) => [...document.querySelectorAll("main button[aria-pressed]")].find((b) => b.offsetParent !== null && b.textContent.trim() === l && /candles/.test(b.title)), label);
const retry = () => desk.page.click(() => document.querySelector("main [data-axis-rows] [data-chart-retry]"));

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: a Bar Replay is loading while it reads, a refusal is an error with Retry, and Retry reads again`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await waitBars(100, "the candles of the market");
    await install();
    // a refusal: the replay says why, on the chart, with Retry
    await bars("replay", "refuse");
    await desk.press("^Replay$", "[data-chart-tools]");
    await waitNote("error", "the error of a replay that could not read its bars");
    const refused = await note();
    assert.equal(refused.text, "The bars could not be read.");
    assert.equal(refused.retry, "Retry");
    assert.equal(refused.bars, 0);
    await shot(`${at}-replay-error`);
    // Retry reads again; the desk holds the answer a while: loading, with the words of the replay
    await bars("replay", "hold");
    await retry();
    await waitNote("loading", "loading while the replay reads its bars");
    const loading = await note();
    assert.match(loading.text, /^Loading \d+ bars of .+ from Hyperliquid\.\.\.$/);
    await release();
    await waitBars(1, "the replay's bars");
    assert.equal((await note()).kind, null);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a replay that gets too few bars says so as an error with Retry`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await waitBars(100, "the candles of the market");
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      window.__few = true;
      box.mangleAnswer = (route, data) => (window.__few && route === "/api/script/bars" && data !== undefined ? { time: [1, 2], open: [1, 1], high: [1, 1], low: [1, 1], close: [1, 1], volume: [1, 1], closed: 2 } : undefined);
    });
    await desk.press("^Replay$", "[data-chart-tools]");
    await waitNote("error", "the error of a replay with too few bars");
    assert.equal((await note()).text, "Hyperliquid gave too few closed bars of this market to replay.");
    assert.equal((await note()).retry, "Retry");
    await desk.page.evaluate(() => (window.__few = false));
    await retry();
    await waitBars(1, "the replay's bars after Retry");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a spread chart is loading, "no bars" when the desk answers with none, an error with Retry when it refuses`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await waitBars(100, "the candles of the market");
    await install();
    const toggle = () => desk.page.click(() => document.querySelector('[data-spread-toggle="0"]'));
    // the desk answers with no bar at all
    await bars("spread", "none");
    await toggle();
    await waitNote("empty", "the empty state of a spread with no bar");
    const empty = await note();
    assert.equal(empty.text, "No bars of this spread in this window.");
    assert.equal(empty.retry, null);
    assert.equal(await desk.count(`${CHART} [data-chart-note="loading"]`), 0, "loading is not shown after the answer");
    await shot(`${at}-spread-empty`);
    // another timeframe of the spread while the desk holds the answer: loading, never the empty state of the timeframe before
    await bars("spread", "hold");
    await interval("5m");
    await waitNote("loading", "loading while the desk makes the bars of the spread");
    assert.equal((await note()).text, "Loading the bars of the spread...");
    await shot(`${at}-spread-loading`);
    await release();
    await waitBars(5, "the bars of the spread");
    // a refusal: the reason and Retry; Retry asks again and the bars are drawn
    await bars("spread", "refuse");
    await interval("15m");
    await waitNote("error", "the error of a refused spread");
    const refused = await note();
    assert.equal(refused.text, "The bars could not be read.");
    assert.equal(refused.retry, "Retry");
    await shot(`${at}-spread-error`);
    await bars("spread", "pass");
    await retry();
    await waitBars(5, "the bars of the spread after Retry");
    assert.deepEqual(errors(), [], "no console error");
  });
}
