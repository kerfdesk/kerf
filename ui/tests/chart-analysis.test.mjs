// The analysis views of the candle chart in a real browser, on the desk's simulated core: fixed range
// volume profiles dragged on the chart, anchored VWAPs, the TPO profile, the footprint's stacked
// imbalances, delta swing and table, and the derivative panes. What the page draws is checked
// against the same numbers made by the pure modules from the simulator's own recording and bars.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { anchoredVwap } from "../src/avwap.ts";
import { tickAt } from "../src/chart.ts";
import { footprint, sizeText } from "../src/flow.ts";
import { deltaSwings, footprintTable, stackedRuns } from "../src/footprintStats.ts";
import { frvpBucket, frvpInterval, frvpResult } from "../src/frvp.ts";
import { clockText } from "../src/scriptChart.ts";
import { buildSessions, foldPeriods, nakedPocs } from "../src/tpo.ts";
import { findBrowser, launch, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";
import { moreChecked, pressTool } from "./chart-tools.mjs";
import { pinClock } from "./clock-pin.mjs";
import { fuse } from "./timed.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";
const MIN = 60_000;

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-analysis-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1920, height: 1080 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frames();
}

/** ticks of simulated time, in steps the page can keep up with */
async function runFor(ticks) {
  for (let left = ticks; left > 0; left -= 100) await run(Math.min(100, left));
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.split("?")[0] === p), path_);
const read = (path_) =>
  page.evaluate(async (p) => {
    const answer = await window.__KERF_SANDBOX__.transport.fetch(p);
    return (await answer.json()).data;
  }, path_);
const bars = (body) => post("/api/script/bars", body);
const deskNow = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().now);
const candlesOf = (coin, interval) => page.evaluate((c, i) => window.__KERF_SANDBOX__.desk().candlesOf(c, i).map((x) => ({ ...x })), coin, interval);

const CHART = "main [data-axis-rows]";

/** Opens the desk on the Smart Maker tab with the chart shown, preferences already stored in the browser. */
async function openDesk({ width = 1920, height = 1080, prefs = {}, coin = "HYPE" } = {}) {
  page.errors.length = 0;
  page.requests.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.evaluate((stored) => {
    localStorage.clear();
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
  }, prefs);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
  if (coin !== "HYPE") await post("/api/select", { coin });
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), "Smart Maker & Ladder");
  await page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker tab" });
  await press("^Candles$");
  await page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await run(4);
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"], [role="menuitemcheckbox"]') ?? [])].filter((b) => b.offsetParent !== null && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "main") => pressTool(page, findButton, pattern, scope);

const chartBox = () =>
  page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, CHART);
const dataset = (name) => page.evaluate((selector, key) => document.querySelector(selector)?.dataset[key] ?? null, CHART, name);
const flowState = () => page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.flowState ?? "null"), CHART);
const analysis = () => page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartAnalysis ?? "null"), CHART);
const stored = (key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), key);
const pressed = (label) => (label === "FRVP" ? moreChecked(page, "Fixed range volume profile") : page.evaluate((text) => [...document.querySelectorAll("main button[aria-pressed='true']")].some((b) => b.textContent.trim() === text), label));
const flowNote = () => page.evaluate(() => document.querySelector("[data-flow-notes]")?.innerText ?? "");

/** a click the library takes for one: the pointer is seen to arrive first */
async function click(x, y) {
  await page.mouse("mouseMoved", x, y);
  await sleep(120);
  await page.mouse("mousePressed", x, y);
  await page.mouse("mouseReleased", x, y);
  await frames();
}

const escape = async () => {
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await frames();
  await sleep(100);
};

const rightClickAt = (dx, dy) =>
  page.evaluate(
    (selector, x, y) => {
      const wrap = document.querySelector(selector);
      const r = wrap.getBoundingClientRect();
      wrap.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, button: 2, buttons: 2 }));
    },
    CHART,
    dx,
    dy,
  );

/**
 * a press of a button of a tag, found by the id and the action the layer says it drew (once the tags have stopped moving).
 * "Stopped moving" is not "has its answer": while the profile's read is outstanding (after a market or a timeframe change it is asked
 * again, and it lands whenever the chart next asks) the tag is the short "FRVP" with its buttons at one place, and when the answer
 * comes the tag grows and the buttons move on 260 px. A tag that sat still for 150 ms in that wait was pressed where it was, and the
 * answer came between the pointer's arrival and its press. So the tag is pressed once its profile is not pending.
 */
async function pressTag(id, action) {
  await page.waitFor(
    (want) => {
      const s = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null");
      // an anchor of the AVWAP tool has no read to wait for: only a profile that is still pending is waited on
      return Boolean(s) && !s.frvp.some((draw) => draw.id === want && draw.pending);
    },
    { args: [id], what: `the answer for the profile ${id}`, timeout: 20_000 },
  );
  let boxes = (await analysis()).boxes;
  for (let tries = 0; tries < 20; tries += 1) {
    await sleep(150);
    const next = (await analysis()).boxes;
    const same = JSON.stringify(next) === JSON.stringify(boxes);
    boxes = next;
    if (same) break;
  }
  const box = await chartBox();
  const found = boxes.find((b) => b.id === id && b.action === action);
  assert.ok(found, `a ${action} button on the tag of ${id}`);
  await click(box.left + found.x + found.w / 2, box.top + found.y + found.h / 2);
}

const noPanelFailed = () => page.evaluate(() => [...document.querySelectorAll('[role="alert"]')].map((el) => el.innerText).filter((text) => /failed/.test(text)));

async function layoutDefects(where) {
  const found = [];
  for (const [width, height] of [
    [1920, 1080],
    [1536, 864],
    [1280, 720],
  ]) {
    await page.viewport(width, height);
    await run(1);
    await sleep(200);
    for (const defect of await page.evaluate(probeLayout)) found.push(`${where} · ${width}x${height}: ${defect}`);
  }
  await page.viewport(1920, 1080);
  await run(1);
  return found;
}

test("FRVP: a time range dragged on the chart is read from the recording and says how much of it was recorded", { skip }, async () => {
  await openDesk();
  await runFor(3000);
  await run(50);
  // the simulated clock starts at the real time of day, so where in its minute the range is drawn differs from run
  // to run: drawn in the last seconds of a candle, no trade may come before the range's end and the profile never
  // grows. The range is drawn early in a candle.
  for (let i = 0; i < 400 && !((await deskNow()) % MIN > 3_000 && (await deskNow()) % MIN < 20_000); i += 1) await run(2);
  const box = await chartBox();
  assert.equal(await pressed("FRVP"), false);
  await press("^FRVP$");
  assert.equal(await pressed("FRVP"), true);
  assert.equal(await page.evaluate((selector) => document.querySelector(selector).hasAttribute("data-overlay"), CHART), true, "while a tool is armed the execution hotkeys stand back");
  await page.mouse("mouseMoved", box.left + 600, box.top + 90);
  await sleep(100);
  assert.equal(await dataset("chartCursor"), "crosshair", "an armed tool points with a crosshair");
  // a drag too short for a range makes none, and the tool stays armed
  await page.drag(box.left + 700, box.top + 90, box.left + 702, box.top + 90, 2);
  await frames();
  assert.equal(await stored("kerf.chart.analysis:HYPE"), null);
  assert.equal(await pressed("FRVP"), true);
  // a range over the last candles, where the recording is
  await page.drag(box.left + box.width * 0.8, box.top + 90, box.left + box.width * 0.96, box.top + 90, 12);
  await page.waitFor(() => {
    const s = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null");
    return s && s.frvp.length === 1 && !s.frvp[0].pending;
  }, { what: "the profile of the range", timeout: 20_000 });
  assert.equal(await pressed("FRVP"), false, "the tool is let go once it has placed a profile");
  const item = (await stored("kerf.chart.analysis:HYPE")).frvp[0];
  assert.equal(item.from % MIN, 0, "the range begins at the open of a candle");
  assert.equal(item.to % MIN, 0, "and ends at the close of one");
  assert.ok(item.to - item.from >= 5 * MIN);
  const candles = await candlesOf("HYPE", "1m");
  const inside = candles.filter((c) => c.t >= item.from && c.t < item.to);
  // the open candle on the chart holds the newest price already (spread.ts), the desk's own takes it with its next step: a few ticks apart
  const spanned = [Math.min(...inside.map((c) => c.l)), Math.max(...inside.map((c) => c.h))];
  assert.ok(Math.abs(item.lo - spanned[0]) < 0.03 && Math.abs(item.hi - spanned[1]) < 0.03, `the prices the range's candles spanned: ${item.lo}..${item.hi}, ${spanned.join("..")}`);
  assert.equal(item.side, "right");
  // the page's numbers are the ones the same read gives
  // the recording still grows inside the range's last candle: the page and a read of the test are compared once they agree on
  // the trades they saw (a few tries), never across a trade that came between them
  let s, result;
  for (let tries = 0; tries < 10; tries++) {
    s = (await analysis()).frvp[0];
    const now = await deskNow();
    const answer = await read(`/api/record/flow?coin=HYPE&from=${item.from}&to=${item.to}&interval=${frvpInterval(item.from, item.to)}&bucket=${s.bucket}`);
    result = frvpResult(answer, item.from, item.to, now, now);
    if (Math.abs(s.total - result.profile.total) < 1e-6 * result.profile.total) break;
    await new Promise((done) => setTimeout(done, 300));
  }
  const tick = tickAt(candles[candles.length - 1].c, 2, 6);
  assert.equal(s.bucket, frvpBucket(item.lo, item.hi, tick), "rows of about a sixtieth of the range's prices, on the tick grid");
  assert.ok(result.profile.rows.length > 5, "the recording holds trades in the range");
  assert.equal(s.rows, result.profile.rows.length);
  assert.equal(s.poc, result.profile.poc);
  assert.equal(s.valueLow, result.profile.valueLow);
  assert.equal(s.valueHigh, result.profile.valueHigh);
  assert.ok(Math.abs(s.total - result.profile.total) < 1e-6 * result.profile.total);
  assert.ok(result.coverage.pct > 0 && result.coverage.pct < 100, `the recording covers part of the range: ${result.coverage.pct}%`);
  assert.ok(Math.abs(s.pct - Math.round(result.coverage.pct * 10) / 10) <= 0.1, `${s.pct}% against ${result.coverage.pct}%`);
  assert.match(s.note, /^recorded \d+% of this range$/);
  // the range is live: the recording grows, the profile is read again
  // the simulator keeps trading while the page waits for its throttled read (on a busy machine one
  // burst of steps can end before the next read is due)
  const grown = (before) => {
    const next = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null");
    return Boolean(next && next.frvp[0] && next.frvp[0].total > before);
  };
  const until = Date.now() + fuse(75_000);
  for (;;) {
    await run(40);
    if (await page.evaluate(grown, s.total)) break;
    if (Date.now() > until) {
      const seen = await page.evaluate(() => document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "none");
      const flowReads = (await requests("/api/record/flow")).length;
      throw new Error(`timed out waiting for the profile read again: desk now ${await deskNow()}, range ${item.from}..${item.to}, total at first ${s.total}, flow reads ${flowReads}, analysis ${seen.slice(0, 400)}`);
    }
    await sleep(1_000);
  }
  assert.deepEqual(page.errors, []);
  assert.deepEqual(await noPanelFailed(), []);
});

test("FRVP: a range before the recording says it is not recorded and draws nothing; the profile is kept per market, flipped to the other edge and removed", { skip }, async () => {
  await openDesk();
  await runFor(3000);
  await run(50);
  const box = await chartBox();
  await press("^FRVP$");
  await page.drag(box.left + box.width * 0.3, box.top + 90, box.left + box.width * 0.5, box.top + 90, 12);
  await page.waitFor(() => {
    const s = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null");
    return s && s.frvp.length === 1 && !s.frvp[0].pending;
  }, { what: "the profile of the range", timeout: 20_000 });
  const before = (await analysis()).frvp[0];
  assert.equal(before.rows, 0, "nothing was recorded then: nothing is drawn");
  assert.equal(before.pct, 0);
  assert.equal(before.note, "recorded 0% of this range");
  // it belongs to the market, and to its time: another market has none, a timeframe keeps it
  await post("/api/select", { coin: "ETH" });
  await run(4);
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-chart-market='ETH'][data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.frvp.length === 0, { what: "the chart of ETH with none" });
  await post("/api/select", { coin: "HYPE" });
  await run(4);
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-chart-market='HYPE'][data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.frvp.length === 1, { what: "HYPE's profile again" });
  await press("^5M$");
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.frvp.length === 1, { what: "the profile on the 5m chart" });
  assert.equal((await analysis()).frvp[0].id, before.id);
  await press("^1M$");
  // the button on its tag puts it at the other edge, and again
  assert.equal((await stored("kerf.chart.analysis:HYPE")).frvp[0].side, "right");
  // the click is saved on the page's next frame: under a loaded machine that can be a moment later
  const sideBecomes = async (want) => {
    for (let tries = 0; tries < 50; tries += 1) {
      if ((await stored("kerf.chart.analysis:HYPE")).frvp[0].side === want) return;
      await sleep(100);
    }
    assert.equal((await stored("kerf.chart.analysis:HYPE")).frvp[0].side, want);
  };
  await pressTag(before.id, "flip");
  await sideBecomes("left");
  assert.equal((await analysis()).frvp[0].side, "left");
  await pressTag(before.id, "flip");
  await sideBecomes("right");
  // several on one chart, each removed by the cross on its own tag
  await press("^FRVP$");
  await page.drag(box.left + box.width * 0.82, box.top + 90, box.left + box.width * 0.95, box.top + 90, 10);
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.frvp.length === 2, { what: "a second profile" });
  assert.equal((await stored("kerf.chart.analysis:HYPE")).frvp.length, 2);
  await pressTag(before.id, "remove");
  assert.equal((await analysis()).frvp.length, 1);
  assert.deepEqual(
    (await stored("kerf.chart.analysis:HYPE")).frvp.map((item) => item.id),
    [(await analysis()).frvp[0].id],
  );
  const left = (await analysis()).frvp[0];
  await pressTag(left.id, "remove");
  assert.equal((await analysis()).frvp.length, 0);
  assert.equal((await stored("kerf.chart.analysis:HYPE")).frvp.length, 0);
  assert.deepEqual(page.errors, []);
});

test("tools: Esc and a right-click let go of an armed tool, and neither reaches the desk (no order is canceled, no menu opens)", { skip }, async () => {
  await openDesk({ prefs: { "kerf.hotkeys": "on" } });
  const sent = async () => (await requests("/api/cancel-market")).length;
  const asked = await sent();
  await press("^AVWAP$");
  assert.equal(await pressed("AVWAP"), true);
  await escape();
  assert.equal(await pressed("AVWAP"), false);
  assert.equal(await sent(), asked, "no order was canceled");
  await press("^FRVP$");
  await rightClickAt(400, 120);
  await frames();
  assert.equal(await pressed("FRVP"), false, "a right-click lets go of it");
  assert.equal(await page.evaluate(() => Boolean(document.querySelector("[data-chart-menu]"))), false, "and opens no trading menu");
  // arming one lets go of the other
  await press("^FRVP$");
  await press("^AVWAP$");
  assert.equal(await pressed("FRVP"), false);
  assert.equal(await pressed("AVWAP"), true);
  await press("^AVWAP$");
  assert.equal(await pressed("AVWAP"), false);
  assert.deepEqual(page.errors, []);
});

test("AVWAP: an anchor on a clicked candle with bands at one and two deviations, several of them, kept, and removed", { skip }, async () => {
  await openDesk();
  await runFor(3000);
  await run(50);
  const box = await chartBox();
  await press("^AVWAP$");
  await click(box.left + box.width * 0.5, box.top + 100);
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.avwap.length === 1, { what: "the anchor" });
  assert.equal(await pressed("AVWAP"), false, "the tool is let go");
  await run(2);
  await sleep(500);
  const first = (await stored("kerf.chart.analysis:HYPE")).avwap[0];
  const candles = await candlesOf("HYPE", "1m");
  assert.ok(candles.some((c) => c.t === first.t), "anchored on a candle's open");
  // the line is the anchored VWAP of the chart's own candles
  const expected = anchoredVwap(candles, MIN, first.t);
  const last = expected.vwap[expected.vwap.length - 1];
  const sd = expected.sd[expected.sd.length - 1];
  const s = (await analysis()).avwap[0];
  assert.equal(s.start, expected.start);
  assert.ok(Math.abs(s.last - last) < 1e-9, `${s.last} vs ${last}`);
  assert.ok(Math.abs(s.sd - sd) < 1e-9);
  assert.ok(sd > 0);
  // a second anchor takes a tone of its own, and both stay
  await press("^AVWAP$");
  await click(box.left + box.width * 0.75, box.top + 100);
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.avwap.length === 2, { what: "the second anchor" });
  const two = (await stored("kerf.chart.analysis:HYPE")).avwap;
  assert.notEqual(two[0].tone, two[1].tone);
  assert.ok(two[1].t > two[0].t);
  // a click beyond the candles anchors nothing
  await press("^AVWAP$");
  await click(box.left + box.width - 20, box.top + 100);
  assert.equal((await stored("kerf.chart.analysis:HYPE")).avwap.length, 2);
  await escape();
  // the other timeframe starts from the candle that holds the time
  await press("^5M$");
  await page.waitFor((n) => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.avwap.length === n, { args: [2], what: "the anchors on 5m" });
  await sleep(300);
  const candles5 = await candlesOf("HYPE", "5m");
  const on5 = anchoredVwap(candles5, 5 * MIN, first.t);
  const at5 = (await analysis()).avwap.find((a) => a.id === two[0].id);
  assert.equal(at5.start, on5.start);
  assert.ok(Math.abs(at5.last - on5.vwap[on5.vwap.length - 1]) < 1e-9);
  await press("^1M$");
  // the cross on a tag removes its anchor
  await pressTag(two[0].id, "remove");
  assert.equal((await stored("kerf.chart.analysis:HYPE")).avwap.length, 1);
  assert.equal((await stored("kerf.chart.analysis:HYPE")).avwap[0].id, two[1].id);
  // an anchor older than the candles loaded has no line, and says so rather than starting somewhere else
  await page.evaluate(() => {
    localStorage.setItem("kerf.chart.analysis:ETH", JSON.stringify({ frvp: [], avwap: [{ id: "old", t: 1000, tone: 0 }] }));
  });
  await post("/api/select", { coin: "ETH" });
  await run(4);
  // the chart's market attribute turns to ETH a render before its analysis does, and HYPE also has
  // one anchor left: wait for ETH's own anchor by its id
  await page.waitFor(() => {
    const a = JSON.parse(document.querySelector("main [data-chart-market='ETH'][data-axis-rows]")?.dataset.chartAnalysis ?? "null");
    return a?.avwap.length === 1 && a.avwap[0].id === "old";
  }, { what: "ETH's anchor" });
  assert.equal((await analysis()).avwap[0].start, -1);
  assert.equal((await analysis()).boxes.some((b) => b.id === "old" && b.action === "remove"), true, "it can still be removed");
  assert.deepEqual(page.errors, []);
});

const DAY = 86_400_000;

/**
 * The TPO profile is a function of the UTC clock: the sandbox's 400 half-hour bars end in the bar the clock is in, so the first of them, and
 * with it the first day of the data, depends on the time of day (1.2.2 passed at every hour but 07:30-07:59 UTC, when the first bar is a
 * midnight and the first day is whole, not late). So the test pins the page's clock instead of reading the wall clock's, and walks the hours
 * where the profile changes shape. `start` is the instant the clock is pinned at; the test then runs the core 3062 ticks (6 min 23 s), and
 * `between` is where the clock must be when the profile is read (the guard that keeps a scenario aimed at its edge). `first`: what the first
 * day of the data is: "late" (its first period is not there), "whole" (the first bar is a midnight: all 48 periods) or "one" (only the last
 * period, 23:30, is there).
 */
const TPO_CLOCKS = [
  { name: "midday", start: "2026-12-09T12:00:00Z", between: ["2026-12-09T12:00:00Z", "2026-12-09T12:30:00Z"], first: "late", full: true },
  { name: "the first bar of the 400 is a UTC midnight", start: "2026-12-09T07:35:00Z", between: ["2026-12-09T07:30:00Z", "2026-12-09T08:00:00Z"], first: "whole" },
  { name: "the first day of the data holds one period", start: "2026-12-09T07:10:00Z", between: ["2026-12-09T07:00:00Z", "2026-12-09T07:30:00Z"], first: "one" },
  { name: "the clock just before midnight", start: "2026-12-09T23:40:00Z", between: ["2026-12-09T23:30:00Z", "2026-12-10T00:00:00Z"], first: "late" },
  { name: "the clock just after midnight", start: "2026-12-09T23:55:00Z", between: ["2026-12-10T00:00:00Z", "2026-12-10T00:10:00Z"], first: "late" },
];

for (const clock of TPO_CLOCKS) {
  test(`TPO (${clock.name}): the sessions of the UTC days from the thirty-minute periods, as the pure module makes them from the same candles`, { skip }, async () => {
    const unpin = await pinClock(page, clock.start);
    try {
      await openDesk();
      await runFor(3000);
      await run(50);
      const clockNow = await deskNow();
      assert.ok(clockNow >= Date.parse(clock.between[0]) && clockNow < Date.parse(clock.between[1]), `the clock is at ${new Date(clockNow).toISOString()}, the scenario is for ${clock.between.join(" to ")}`);
      // switched on from the Studies menu
      await press("^Studies");
      await page.waitFor(() => Boolean(document.querySelector("[data-studies-menu]")), { what: "the Studies menu" });
      assert.match(await page.evaluate(() => document.querySelector("[data-studies-menu]").innerText), /TPO profile/);
      await page.click(() => document.querySelector('[data-studies-menu] [data-study="tpo"]'));
      await page.waitFor(() => document.querySelector('[data-studies-menu] [data-study="tpo"]')?.getAttribute("aria-checked") === "true");
      assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chart.analysis")), "tpo");
      await escape();
      assert.equal(await page.evaluate(() => Boolean(document.querySelector("[data-studies-menu]"))), false, "Esc closes the menu");
      await page.waitFor(() => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.tpo?.sessions.length > 3, { what: "the sessions", timeout: 20_000 });
      const s = (await analysis()).tpo;
      // the same sessions from the same data: Hyperliquid's 30m bars the core answers and the chart's own 1m candles
      const read30 = await bars({ coin: "HYPE", interval: "30m", bars: 400 });
      const own = await candlesOf("HYPE", "1m");
      const periods = foldPeriods([...read30.time.map((t, i) => ({ t, h: read30.high[i], l: read30.low[i] })), ...own]);
      const now = await deskNow();
      const sessions = buildSessions(periods, s.bucket, now);
      assert.equal(s.sessions.length, sessions.length);
      const day = (t) => `${String(new Date(t).getUTCDate()).padStart(2, "0")}.${String(new Date(t).getUTCMonth() + 1).padStart(2, "0")}`;
      sessions.forEach((session, i) => {
        const seen = s.sessions[i];
        assert.equal(seen.day, day(session.start));
        assert.equal(seen.rows, session.rows.length);
        assert.equal(seen.letters, session.total);
        assert.equal(seen.poc, session.poc);
        assert.equal(seen.valueLow, session.valueLow);
        assert.equal(seen.valueHigh, session.valueHigh);
        assert.deepEqual(seen.ib, session.ib);
        assert.deepEqual(seen.singles, session.singles.map((run) => [run.from, run.to]));
        assert.equal(seen.poorHigh, session.poorHigh);
        assert.equal(seen.poorLow, session.poorLow);
        assert.equal(seen.late, session.late);
        assert.equal(seen.complete, session.complete);
      });
      assert.deepEqual(
        s.naked,
        nakedPocs(sessions, periods).map((poc) => ({ day: day(poc.start), px: poc.px })),
      );
      // the day in progress is the UTC day of the clock, and is not over; the days before it are
      const last = s.sessions[s.sessions.length - 1];
      assert.equal(last.day, day(now), "the last session is the UTC day the clock is in");
      assert.equal(last.complete, false);
      assert.deepEqual(
        s.sessions.slice(0, -1).map((session) => session.complete),
        s.sessions.slice(0, -1).map(() => true),
        "every day before it is over",
      );
      // the first day of the data: late (its first period is before the data), whole (the data begins at a midnight) or one period long
      const firstDay = sessions[0];
      assert.equal(firstDay.late, periods[0].t % DAY !== 0, "the first day is late exactly when the data does not begin at its midnight");
      if (clock.first === "whole") assert.deepEqual([firstDay.late, firstDay.periods.length, s.sessions[0].ib !== null], [false, 48, true], "the first day is whole: 48 periods and an initial balance");
      else assert.equal(s.sessions[0].ib, null, "a late first day has no initial balance");
      if (clock.first === "one") assert.equal(firstDay.periods.length, 1, "the first day holds its last period only");
      if (clock.first !== "whole") assert.equal(s.sessions[0].late, true, "the first day of the data began before it");
      assert.equal(s.sessions[0].late, firstDay.late);
      // a whole first day may stand as a naked point of control; a late one never does
      if (clock.first === "late" || clock.first === "one") assert.equal(s.naked.some((poc) => poc.day === day(firstDay.start)), false, "a late day has no naked point of control");
      assert.equal(await flowNote(), "TPO from Hyperliquid's 30m candles", "the note says where the periods come from");
      if (clock.full) {
        // an hourly chart cannot fold into periods of its own, and needs no candles of its own: the periods are Hyperliquid's 30m ones
        await press("^1H$");
        await page.waitFor(() => /^TPO from Hyperliquid's 30m candles$/.test(document.querySelector("[data-flow-notes]")?.innerText.trim() ?? ""), { what: "the note on the hourly chart" });
        assert.ok((await analysis()).tpo.sessions.length > 3, "the sessions are still there, from the 30m candles");
        const asked = (await requests("/api/script/bars")).filter((r) => r.body.interval === "30m");
        assert.ok(asked.length >= 1 && asked.every((r) => r.body.coin === "HYPE" && r.body.bars === 400 && r.ok));
        assert.equal((await requests("/api/script/bars")).filter((r) => r.body.interval === "15m").length, 0, "no 15m candles are read any more");
        await press("^15M$");
        await page.waitFor(() => /^TPO from Hyperliquid's 30m candles$/.test(document.querySelector("[data-flow-notes]")?.innerText.trim() ?? ""), { what: "the same note on 15m" });
        assert.ok((await analysis()).tpo.sessions.length > 3);
      }
      assert.deepEqual(page.errors, []);
      assert.deepEqual(await noPanelFailed(), []);
    } finally {
      await unpin();
    }
  });
}

test("derivative panes: open interest and its change, funding with its predicted rate and APR, the basis against the spot pair, mark minus oracle", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.analysis": "oi,funding,basis,markOracle" } });
  await runFor(3000);
  await run(50);
  await page.waitFor(() => document.querySelectorAll('[data-chart-pane^="deriv:"]').length === 4, { what: "the four labels" });
  await page.waitFor(() => /recorded from/.test(document.querySelector('[data-chart-pane="deriv:oi"]')?.innerText ?? ""), { what: "the OI label", timeout: 20_000 });
  const text = (id) => page.evaluate((pane) => document.querySelector(`[data-chart-pane="deriv:${pane}"]`)?.innerText.replace(/\s+/g, " ") ?? "", id);
  // the sandbox's clock is held: it moves a little, the panes ask again, and then it stands still while they are read
  const asks = async () => (await requests("/api/script/bars")).filter((r) => !r.body.spread && r.body.interval === "1m").length;
  const settle = async () => {
    const before = await asks();
    await run(200);
    for (let waited = 0; (await asks()) === before && waited < 100; waited += 1) await sleep(100);
    await sleep(500);
    return bars({ coin: "HYPE", interval: "1m", bars: 400 });
  };
  let answer = await settle();
  // The clock starts at the time of day the test runs at, so where in a minute it stops is the wall clock's. In the first moments of a
  // minute the newest candle has no sample of the recording yet and mark - oracle has no value there: the pane says "—" (seen once in
  // a whole run of the suite, v1.2.2). The clock is moved on, 25 s at a time, until that candle has one.
  for (let again = 0; again < 3 && (answer.mark[answer.time.length - 1] === null || /^MARK-ORACLE —/.test(await text("markOracle"))); again += 1) answer = await settle();
  const last = answer.time[answer.time.length - 1];
  // OI: from the first bar the recording has a value for, said in the words the scripts' legends use
  const firstOi = answer.time[answer.oi.findIndex((v) => v !== null)];
  assert.ok(firstOi > answer.time[0], "the recording began long after the first bar the chart holds");
  // the newest candle has its value from the recording's first sample in it on; before that the
  // pane says "—" (the clock is held, so which of the two depends on where it stopped)
  assert.match(await text("oi"), new RegExp(`^OI (—|[\\d.]+[KM]? (· [+-]?[\\d.]+[KM]? )?)\\s?OI recorded from ${clockText(firstOi, last)}$`));
  // funding: the settled rate, and the live rate of the market as the last value, with the yearly rate
  const funding = (await page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").funding)) * 10_000;
  assert.match(await text("funding"), /^FUNDING \+0\.125 bps\/h · \+(10\.9|11\.0)% APR \(predicted\) settled hourly rates; the last value is the rate predicted for this hour$/);
  assert.ok(Math.abs(funding - 0.125) < 1e-9, "the market's own rate");
  assert.match(await page.evaluate(() => document.querySelector('[data-chart-pane="deriv:funding"]').title), /predicted for the hour in progress.*APR/);
  // mark - oracle at the last bar, from the recording
  const lastIndex = answer.time.length - 1;
  const gap = ((answer.mark[lastIndex] - answer.oracle[lastIndex]) / answer.oracle[lastIndex]) * 10_000;
  const shown = (await text("markOracle")).match(/^MARK-ORACLE ([+-]?[\d.]+) bps mark - oracle recorded from (\d\d:\d\d)$/);
  assert.ok(shown, await text("markOracle"));
  assert.ok(Math.abs(Number(shown[1]) - gap) < 0.006, `${shown[1]} bps against ${gap}`);
  // the basis is read from the core over the pair, and says what it is
  const basisAsk = (await requests("/api/script/bars")).find((r) => r.body.spread);
  assert.deepEqual(basisAsk.body.spread, { leg_b: "@107", mode: "basis_bps" });
  assert.equal(basisAsk.body.coin, "HYPE");
  assert.ok(basisAsk.ok);
  assert.match(await text("basis"), /^BASIS [+-]\d+\.\d+ bps perp vs HYPE\/USDC, from the candles of both$/);
  // moving the pointer over an older candle reads that candle's settled rate, not the predicted one
  const box = await chartBox();
  await page.mouse("mouseMoved", box.left + box.width * 0.5, box.top + 80);
  await sleep(200);
  assert.match(await text("funding"), /^FUNDING [+-]?\d+\.\d+ bps\/h · [+-]?\d+\.\d% APR settled hourly rates/);
  assert.doesNotMatch(await text("funding"), /predicted\)/);
  // the panes stand under the candles, one under the other
  const tops = await page.evaluate(() => ["oi", "funding", "basis", "markOracle"].map((id) => document.querySelector(`[data-chart-pane="deriv:${id}"]`).getBoundingClientRect().top));
  assert.ok(tops.every((top, i) => i === 0 || top > tops[i - 1] + 40), `in order: ${tops}`);
  // the recording is off: the pane says so beside where it recorded
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, recording: { ...message.recording, on: false } } : message);
  });
  await run(4);
  await page.waitFor(() => /\(the recording is off\)/.test(document.querySelector('[data-chart-pane="deriv:oi"]')?.innerText ?? ""), { what: "the OI label after the recording went off" });
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.deepEqual(page.errors, []);
  assert.deepEqual(await noPanelFailed(), []);
});

test("derivative panes: a perp with no spot pair says so, a spot pair has no funding, open interest, oracle or basis, and none of them is made up", { skip }, async () => {
  await openDesk({ coin: "ETH", prefs: { "kerf.chart.analysis": "oi,funding,basis,markOracle" } });
  await runFor(600);
  await page.waitFor(() => /no spot pair on Hyperliquid/.test(document.querySelector('[data-chart-pane="deriv:basis"]')?.innerText ?? ""), { what: "the basis pane of ETH", timeout: 20_000 });
  assert.equal((await requests("/api/script/bars")).filter((r) => r.body.spread).length, 0, "no spread is asked for a market with no pair");
  await post("/api/select", { coin: "@107" });
  await run(8);
  await page.waitFor(() => /a spot pair has no basis/.test(document.querySelector('[data-chart-pane="deriv:basis"]')?.innerText ?? ""), { what: "the basis pane of the spot pair", timeout: 20_000 });
  const text = (id) => page.evaluate((pane) => document.querySelector(`[data-chart-pane="deriv:${pane}"]`)?.innerText.replace(/\s+/g, " ") ?? "", id);
  assert.equal(await text("oi"), "OI a spot pair has no open interest");
  assert.equal(await text("funding"), "FUNDING a spot pair has no funding");
  assert.equal(await text("markOracle"), "MARK-ORACLE a spot pair has no oracle");
  assert.equal((await requests("/api/script/bars")).filter((r) => r.body.coin === "@107").length, 0, "nothing is asked for a spot pair");
  assert.deepEqual(page.errors, []);
});

test("footprint: diagonal imbalances, stacked imbalances, the delta's swing under each candle, and the table with its totals, from the recording", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.flow": "footprint", "kerf.chart.analysis": "footTable" } });
  await runFor(3000);
  await run(50);
  await page.waitFor(() => {
    const s = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.flowState ?? "null");
    return Boolean(s && s.foot > 3 && s.stats && s.stats.swings > 3 && document.querySelector('[data-footprint-table="on"]'));
  }, { what: "the footprint, its swings and the table", timeout: 20_000 });
  // the sandbox's clock is held: let it move on, wait for the page's reads at the clock it stops at, then compare
  await run(120);
  const stopped = await deskNow();
  await page.waitFor((at) => {
    const flow = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.flowState ?? "null");
    return Boolean(flow && flow.flowLoaded && flow.flowLoaded.at >= at - 125);
  }, { args: [stopped], what: "the page's read at the final clock", timeout: 45_000 });
  await sleep(1500);
  // the chart settles on a price bucket as it is zoomed in for the cells: read it once it has stood still
  const snapshot = async () => {
    const flow = await flowState();
    const table = await page.evaluate(() => ({ columns: document.querySelector("[data-footprint-table]")?.dataset.tableColumns, rows: document.querySelector("[data-footprint-table]")?.dataset.tableRows }));
    return JSON.stringify([flow.bucket, flow.foot, flow.stats, table]);
  };
  for (let still = 0, last = ""; still < 4; await sleep(300)) {
    const now = await snapshot();
    still = now === last ? still + 1 : 0;
    last = now;
  }
  const state = await flowState();
  assert.ok(state.stats.swings >= state.foot - 1, "the swing of the delta is read for the candles on show");
  // the table's columns are the newest candles with trades, its rows the price buckets
  const columns = Number(await page.evaluate(() => document.querySelector("[data-footprint-table]").dataset.tableColumns));
  assert.ok(columns >= 3 && columns <= 30);
  const to = await deskNow();
  const flow = await read(`/api/record/flow?coin=HYPE&from=${to - 3 * 3_600_000}&to=${to}&interval=60000&bucket=${state.bucket}`);
  const feet = flow.bars.map((bar) => footprint(bar, state.bucket)).slice(-columns);
  const trades = await read(`/api/record/trades?coin=HYPE&from=${to - 3 * 3_600_000}&to=${to}&limit=200000`);
  const swings = deltaSwings(trades.trades, 60_000, trades.truncated);
  const table = footprintTable(feet, swings, state.bucket);
  assert.equal(Number(await page.evaluate(() => document.querySelector("[data-footprint-table]").dataset.tableRows)), table.levels.length);
  // the totals under each column: volume, delta, and the highest and lowest point of the running delta
  const totals = (label) => page.evaluate((name) => [...document.querySelectorAll(`[data-table-total="${name}"] td`)].slice(1).map((td) => td.innerText.trim()), label);
  const signed = (v) => (v === 0 ? "0" : `${v > 0 ? "+" : "-"}${sizeText(v)}`);
  assert.deepEqual(await totals("Volume"), table.columns.map((column) => sizeText(column.volume)));
  assert.deepEqual(await totals("Delta"), table.columns.map((column) => signed(column.delta)));
  assert.deepEqual(await totals("Max delta"), table.columns.map((column) => (column.maxDelta === null ? "-" : signed(column.maxDelta))));
  assert.deepEqual(await totals("Min delta"), table.columns.map((column) => (column.minDelta === null ? "-" : signed(column.minDelta))));
  assert.ok(table.columns.every((column) => column.maxDelta !== null && column.maxDelta >= Math.max(0, column.delta) - 1e-6 && column.minDelta <= Math.min(0, column.delta) + 1e-6), "the swing contains the start and the end of the candle (the two sums of the same prints agree to rounding)");
  // the imbalanced rows and the stacks are marked in the table as they are in the candles
  const marks = await page.evaluate(() => ({
    buy: document.querySelectorAll('[data-footprint-table] [data-cell-imbalance="buy"]').length,
    sell: document.querySelectorAll('[data-footprint-table] [data-cell-imbalance="sell"]').length,
    stacks: document.querySelectorAll("[data-footprint-table] [data-cell-stack]").length,
  }));
  const shown = table.cells.flat().filter(Boolean);
  assert.equal(marks.buy, shown.filter((cell) => cell.buyImbalance).length);
  assert.equal(marks.sell, shown.filter((cell) => cell.sellImbalance && !cell.buyImbalance).length);
  assert.equal(marks.stacks, shown.filter((cell) => cell.stackBuy || cell.stackSell).length);
  assert.ok(marks.buy + marks.sell > 0, "the sandbox's tape has imbalanced rows");
  assert.equal(state.stats.stacks, feet.reduce((sum, bar) => sum + stackedRuns(bar.cells, state.bucket).length, 0), "the same stacks on the candles");
  // the recording's boundary is said, in the words the scripts use, when it began inside the candles of the table
  const head = await page.evaluate(() => document.querySelector("[data-footprint-table]").innerText);
  if (state.start > table.columns[0].t) assert.match(head, /recorded from \d\d:\d\d: earlier candles are not in the table/);
  else assert.doesNotMatch(head, /recorded from/);
  // and on the chart: where the recording starts is said in a row of the chart's own header, under the legend, never as a word drawn in the price area, where the entry and
  // alert lines struck it through and a wick crossed it (design review DR-10); the shading of the stretch before it and a line at its start stay
  const recorded = await page.evaluate(() => {
    const el = document.querySelector("[data-chart-recorded]");
    if (!el) return null;
    const row = el.getBoundingClientRect();
    const head = el.closest("[data-chart-head]");
    const chart = el.closest("[data-chart-market]").getBoundingClientRect();
    const readout = head ? head.firstElementChild.getBoundingClientRect() : null;
    const info = document.querySelector("[data-chart-info]")?.getBoundingClientRect() ?? null;
    return { text: el.innerText.replace(/\s+/g, " ").trim(), clock: el.dataset.chartRecorded, inHead: head !== null, top: row.top - chart.top, bottom: row.bottom - chart.top, readoutBottom: readout ? readout.bottom - chart.top : 0, infoRight: info ? info.right : null, left: row.left };
  });
  const startOnShow = state.start != null && state.visible != null && state.start > state.visible[0] && state.start <= state.visible[1];
  assert.equal(recorded !== null, startOnShow, "the row is there exactly while the start of the recording is on show (the stretch before it is on the chart)");
  if (recorded) {
    const at = new Date(state.start);
    const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    assert.equal(recorded.clock, hhmm, "the row says the time the recording starts");
    assert.match(recorded.text, /^recorded from \d\d:\d\d$/);
    assert.equal(recorded.inHead, true, "in the chart's header, on the info line under the legend");
    assert.ok(recorded.top >= recorded.readoutBottom - 1 && recorded.bottom <= 80, `under the readout, at the top of the chart, never in the price area: ${JSON.stringify(recorded)}`);
    if (recorded.infoRight !== null) assert.ok(recorded.left >= recorded.infoRight - 1, "after the info items, not over them");
  }
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-chart-recorded]").length <= 1), true, "one row per chart");
  assert.deepEqual(page.errors, []);
  assert.deepEqual(await noPanelFailed(), []);
});

test("footprint: the table is that view's candles, so it asks for the view; the Studies menu says so and the table is gone with its choice", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.analysis": "footTable" } });
  await run(40);
  assert.match(await page.evaluate(() => document.querySelector("[data-footprint-table]")?.innerText ?? ""), /switch Footprint on in Flow/);
  await press("^Studies");
  await page.waitFor(() => Boolean(document.querySelector("[data-studies-menu]")));
  assert.equal(await page.evaluate(() => document.querySelector('[data-study="footTable"]').getAttribute("aria-disabled")), "true");
  await page.click(() => document.querySelector('[data-study="footTable"]'));
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chart.analysis")), "footTable", "a refused choice changes nothing");
  await escape();
  await press("^FOOTPRINT$");
  await runFor(1500);
  await page.waitFor(() => Boolean(document.querySelector('[data-footprint-table="on"]')), { what: "the table once Footprint is on", timeout: 20_000 });
  await press("^Studies");
  await page.waitFor(() => Boolean(document.querySelector("[data-studies-menu]")));
  assert.equal(await page.evaluate(() => document.querySelector('[data-study="footTable"]').getAttribute("aria-disabled")), "false");
  await page.click(() => document.querySelector('[data-study="footTable"]'));
  await page.waitFor(() => !document.querySelector("[data-footprint-table]"), { what: "the table gone" });
  await page.mouse("mousePressed", 5, 5);
  await page.mouse("mouseReleased", 5, 5);
  await page.waitFor(() => !document.querySelector("[data-studies-menu]"), { what: "the menu closed by a click outside" });
  assert.deepEqual(page.errors, []);
});

test("analysis: everything at once reads from the desk's own routes only, and the screen holds at 1920x1080, 1536x864 and 1280x720", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.flow": "cvd,footprint,vpvr", "kerf.chart.analysis": "tpo,footTable,oi,funding,basis,markOracle", "kerf.chart.studies": "rsi" } });
  await runFor(3000);
  await run(50);
  const box = await chartBox();
  await press("^FRVP$");
  await page.drag(box.left + box.width * 0.78, box.top + 90, box.left + box.width * 0.96, box.top + 90, 12);
  await press("^AVWAP$");
  await click(box.left + box.width * 0.6, box.top + 100);
  await page.waitFor(() => {
    const s = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null");
    return s && s.frvp.length === 1 && !s.frvp[0].pending && s.avwap.length === 1 && s.tpo?.sessions.length > 3;
  }, { what: "the profile, the anchor and the sessions", timeout: 20_000 });
  await page.waitFor(() => document.querySelectorAll('[data-chart-pane^="deriv:"]').length === 4 && Boolean(document.querySelector('[data-footprint-table="on"]')), { what: "the panes and the table" });
  await sleep(500);
  const foreign = page.requests.filter((r) => !r.url.startsWith(server.url) && !r.url.startsWith("data:") && !r.url.startsWith("blob:") && !r.url.startsWith("about:"));
  assert.deepEqual(foreign, [], "no request leaves the page");
  const defects = await layoutDefects("all the analysis views");
  assert.deepEqual(defects, []);
  assert.deepEqual(page.errors, []);
  assert.deepEqual(await noPanelFailed(), [], "the chart's panel did not fail");
});
