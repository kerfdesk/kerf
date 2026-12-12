// v1.2.3, two states that said too little. They stand on the first screen of a first start, so they say what they wait for.
//   - the chart's "Loading candles from Hyperliquid..." has a line under it that says what the chart waits for, and after about 8 seconds (80 % of the time the chart
//     gives an ask before it calls it an error) says what to check; a replay's or a spread's own loading words keep their own, without that line;
//   - the Basket tab with nothing in it says what a basket is, in one sentence, and offers the first thing to do as a button; it goes once two markets are named, or a
//     total is typed;
// Every browser test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { openChart } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { LOADING_HINT, LOADING_WORDS, SLOW_HINT, chartNote, slowAfterMs } from "../src/chartLoad.ts";

describe("the words, on their own", () => {
  test("the chart's own loading words come with the hint; a replay's and a spread's do not", () => {
    assert.deepEqual(chartNote({ state: "loading" }, { name: "HYPE" }), { kind: "loading", text: LOADING_WORDS, hint: LOADING_HINT });
    assert.deepEqual(chartNote({ state: "loading" }, { name: "x", loading: "Loading the bars of the spread..." }), { kind: "loading", text: "Loading the bars of the spread..." });
    assert.equal(LOADING_HINT, "The candles of this market and interval come from Hyperliquid: the chart draws as soon as they arrive.");
    assert.match(SLOW_HINT, /^Taking longer than usual\. Check your internet connection/);
  });

  test("the slow hint comes at 80 % of the time an ask is given", () => {
    assert.equal(slowAfterMs(), 8000);
  });

});

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-empty-states");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const CHART = "main [data-axis-rows]";

// ---------------------------------------------------------------------------------------------
// the chart's loading

/** The same rewrite of the desk's own `candles_init` as tests/v123-chart-states.test.mjs: the core does not answer for the market under test. */
const silence = () =>
  desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const hold = (window.__hold = { on: false, coin: "" });
    const was = box.mangle;
    box.mangle = (m) => {
      const out = was ? was(m) : m;
      if (!hold.on) return out;
      if (out.t === "candle" && out.coin === hold.coin) return { t: "noop" };
      if (out.t === "candles_init" && out.coin === hold.coin) return { t: "noop" };
      return out;
    };
    box.candleAnswerMs = 6000;
  });

const loadingNote = () =>
  desk.page.evaluate((selector) => {
    const found = document.querySelector(selector)?.querySelector("[data-chart-note]");
    return found ? { kind: found.dataset.chartNote, text: found.querySelector("[data-chart-note-text]")?.textContent ?? "", hint: found.querySelector("[data-chart-note-hint]")?.textContent ?? null, hintState: found.querySelector("[data-chart-note-hint]")?.dataset.chartNoteHint ?? null } : null;
  }, CHART);

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the chart that loads says what it waits for, and after about 8 s (80 % of its time) what to check`, { skip, timeout: 120_000 }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await desk.page.waitFor((s) => Number(document.querySelector(s)?.dataset.chartBars) >= 100, { args: [CHART], what: "the candles of the market" });
    await silence();
    await desk.page.evaluate(() => {
      window.__hold.on = true;
      window.__hold.coin = "HYPE";
    });
    // a new interval asks again, and nothing answers
    await desk.page.click(() => [...document.querySelector("main").querySelectorAll("button[aria-pressed]")].find((b) => b.offsetParent !== null && b.textContent.trim() === "5m" && /candles/.test(b.title)));
    await desk.page.waitFor((s) => document.querySelector(s)?.querySelector('[data-chart-note="loading"]') !== null, { args: [CHART], what: "the loading note" });
    const first = await loadingNote();
    assert.equal(first.kind, "loading");
    assert.equal(first.text, "Loading candles from Hyperliquid...");
    assert.equal(first.hint, "The candles of this market and interval come from Hyperliquid: the chart draws as soon as they arrive.");
    assert.equal(first.hintState, "waiting");
    // not yet the slow words: the clock is 4.8 s of 6 s in this test
    await desk.page.waitFor((s) => document.querySelector(s)?.querySelector('[data-chart-note-hint="slow"]') !== null, { args: [CHART], what: "the slow hint", timeout: 12_000 });
    const slow = await loadingNote();
    if (slow.kind === "loading") {
      assert.equal(slow.hint, "Taking longer than usual. Check your internet connection: after 10 seconds this chart says what failed and offers Retry.");
      assert.equal(slow.hintState, "slow");
    }
    // the chart then calls it an error, with its reason and Retry, as it always did
    await desk.page.waitFor((s) => document.querySelector(s)?.querySelector('[data-chart-note="error"]') !== null, { args: [CHART], what: "the error", timeout: 15_000 });
    assert.equal((await loadingNote()).hint, null, "an error has its own words and no loading hint");
    assert.deepEqual(errors(), []);
  });
}

// ---------------------------------------------------------------------------------------------
// the Basket tab

test("the Basket tab with nothing in it says what a basket is and offers the first thing to do; it goes once two markets are named or a total is typed", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  await desk.bottomTab("^Basket");
  await desk.page.waitFor(() => document.querySelector("[data-basket]") !== null, { what: "the Basket tab" });
  // the first leg starts on the market on screen; the second is empty
  await desk.page.waitFor(() => (document.querySelector('[data-basket-leg] input[list]')?.value ?? "") !== "", { what: "the first leg named" });
  const intro = await desk.page.evaluate(() => ({ text: document.querySelector("[data-basket-intro] > span")?.textContent.replace(/\s+/g, " ").trim() ?? null, button: document.querySelector("[data-basket-start]")?.textContent.trim() ?? null }));
  assert.equal(intro.text, "A basket buys and sells 2 to 6 markets at once: name each market, give it a weight, and one total is split between them.");
  assert.equal(intro.button, "Name the next market");
  // the button puts the cursor where the first thing is to be typed
  await desk.page.click(() => document.querySelector("[data-basket-start]"));
  await desk.frame();
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-basket-leg] input[list]")[1] === document.activeElement), true, "the second leg's market field has the keyboard");
  // two markets named: the sentence has done its work
  await desk.typeInto("[data-basket-leg]:nth-of-type(2) input[list]", "ETH");
  await desk.page.waitFor(() => document.querySelector("[data-basket-intro]") === null, { what: "the intro gone" });
  assert.deepEqual(errors(), []);
});
