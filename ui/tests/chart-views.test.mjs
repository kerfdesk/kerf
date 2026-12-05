// The candle chart on Lightweight Charts in a real browser, on the desk's simulated core: the
// studies and their panes, the order-flow views drawn from the simulator's own recording (and only
// where it covers), drawings kept per market, the right-click menu, price alerts as lines, reference
// quotes, one to four charts with a market and timeframe each, and nothing leaving the page.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser, launch, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";
import { pressTool } from "./chart-tools.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-chart-sandbox-"));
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

/** minutes of simulated time, in steps the page can keep up with */
async function runFor(ticks) {
  for (let left = ticks; left > 0; left -= 100) await run(Math.min(100, left));
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.split("?")[0] === p), path_);
const read = (path_) =>
  page.evaluate(async (p) => {
    const answer = await window.__KERF_SANDBOX__.transport.fetch(p);
    return (await answer.json()).data;
  }, path_);

/** the chart of the card: the first one when there are several */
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
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"]') ?? [])].filter((b) => b.offsetParent !== null && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "main") => pressTool(page, findButton, pattern, scope);

const flowState = () => page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.flowState ?? "null"), CHART);
const chartBox = (index = 0) =>
  page.evaluate(
    (selector, n) => {
      const wrap = document.querySelectorAll(selector)[n];
      wrap.scrollIntoView({ block: "center" });
      const r = wrap.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    CHART,
    index,
  );
const dataset = (name, index = 0) => page.evaluate((selector, n, key) => document.querySelectorAll(selector)[n]?.dataset[key] ?? null, CHART, index, name);

const rightClick = (clientX, clientY) =>
  page.evaluate(
    (x, y) => {
      const wrap = document.querySelector("main [data-axis-rows]");
      wrap.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2 }));
    },
    clientX,
    clientY,
  );
/** a right-click `dx`, `dy` px into the chart, wherever the page has put it by now */
const rightClickAt = async (dx, dy, index = 0) => {
  const box = await chartBox(index);
  await rightClick(box.left + dx, box.top + dy);
};
const menuText = () => page.evaluate(() => document.querySelector("[data-chart-menu]")?.innerText ?? "");
const menuItem = (action) => page.evaluate((a) => document.querySelector(`[data-chart-menu] [data-menu-action="${a}"]`)?.getAttribute("aria-disabled") ?? null, action);
const clickMenu = (action) => page.click((a) => document.querySelector(`[data-chart-menu] [data-menu-action="${a}"]`), action);

/** The simulated underlying of a market jumps by `factor`: the next tick's mark follows it. */
const jump = (coin, factor) =>
  page.evaluate(
    (c, f) => {
      const desk = window.__KERF_SANDBOX__.desk();
      desk.groups.get(desk.byCoin.get(c).group).u *= f;
    },
    coin,
    factor,
  );

async function layoutDefects(where) {
  const found = [];
  for (const [width, height] of [
    [1920, 1080],
    [1536, 864],
    [1280, 720],
  ]) {
    await page.viewport(width, height);
    await run(1);
    await sleep(120);
    for (const defect of await page.evaluate(probeLayout)) found.push(`${where} · ${width}x${height}: ${defect}`);
  }
  await page.viewport(1920, 1080);
  await run(1);
  return found;
}

test("chart: built on a bundled Lightweight Charts, nothing is requested from outside, credited in plain text without a link", { skip }, async () => {
  await openDesk();
  const links = await page.evaluate((selector) => [...document.querySelectorAll(`${selector} a[href]`)].map((a) => a.href), CHART);
  assert.deepEqual(links, [], "no link out of the desk on the chart");
  const credit = await page.evaluate((selector) => document.querySelector(`${selector} [data-chart-credit]`)?.textContent ?? "", CHART);
  assert.match(credit, /TradingView Lightweight Charts/);
  const foreign = page.requests.filter((r) => !r.url.startsWith(server.url) && !r.url.startsWith("data:") && !r.url.startsWith("blob:") && !r.url.startsWith("about:"));
  assert.deepEqual(foreign, [], "no request leaves the page");
  assert.deepEqual(page.errors, []);
});

test("chart: the studies are drawn from the closes, RSI in a pane of its own, and are remembered", { skip }, async () => {
  await openDesk();
  assert.equal(await page.evaluate(() => document.querySelector("[data-chart-pane]") === null), true, "no pane until a study asks for one");
  const before = (await chartBox()).height;
  await press("^SMA 20$");
  await press("^BB 20");
  await press("^RSI 14$");
  await page.waitFor(() => Boolean(document.querySelector('[data-chart-pane="rsi"]')), { what: "the RSI pane label" });
  const label = await page.evaluate(() => document.querySelector('[data-chart-pane="rsi"]').innerText);
  assert.match(label, /^RSI 14 \d{1,3}\.\d$/);
  const legend = await page.evaluate(() => document.querySelector("[data-chart-readout]").innerText);
  assert.match(legend, /SMA20 [\d.,]+/);
  assert.match(legend, /BB 20·2 [\d.,]+/);
  // v1.2.0: the classic page's chart is the room its column leaves, so the pane comes out of it and the box does not grow (it used to, under a column that scrolled)
  const after = (await chartBox()).height;
  assert.ok(Math.abs(after - before) <= 2, `the chart keeps its room, the pane comes out of it (${before} px before, ${after} px after)`);
  assert.equal(await page.evaluate(() => { const pane = document.querySelector('[data-chart-pane="rsi"]').getBoundingClientRect(); const box = document.querySelector("main [data-axis-rows]").getBoundingClientRect(); return pane.top >= box.top && pane.bottom <= box.bottom; }), true, "and the RSI pane is inside it");
  const stored = await page.evaluate(() => localStorage.getItem("kerf.chart.studies"));
  assert.equal(stored, "sma20,boll,rsi");
  // the choice is there after a reload
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4);
  await run(8);
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), "Smart Maker & Ladder");
  await page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker tab" });
  await press("^Candles$");
  await page.waitFor(() => Boolean(document.querySelector('[data-chart-pane="rsi"]')), { what: "the RSI pane after a reload" });
  await press("^RSI 14$");
  await page.waitFor(() => !document.querySelector('[data-chart-pane="rsi"]'), { what: "the RSI pane gone" });
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chart.studies")), "sma20,boll");
  assert.deepEqual(page.errors, []);
});

test("order flow: CVD, the footprint, the volume profile and the heatmap come from the recording and only over what it covers", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.flow": "cvd,footprint,vpvr,heatmap" } });
  await runFor(3000);
  await run(100);
  const bound = (await page.evaluate(() => window.__KERF_SANDBOX__.desk().now)) - 125;
  await page.waitFor((at) => {
    const s = JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.flowState ?? "null");
    return s && s.flowLoaded && s.flowLoaded.at >= at && s.bars > 0 && s.cells > 0 && s.profileRows > 0;
  }, { args: [bound], timeout: 20_000, what: "the recording's answers at the end of the run" });
  const s = await flowState();
  assert.deepEqual(s.subs, ["cvd"]);
  assert.equal(s.coverage.length, 1, "one stretch of recording");
  const [start, end] = s.coverage[0];
  const desk = await page.evaluate(() => ({ started: window.__KERF_SANDBOX__.desk().started, now: window.__KERF_SANDBOX__.desk().now }));
  assert.ok(start >= desk.started && start <= desk.started + 1000, `the recording starts with the sandbox (${start} vs ${desk.started})`);
  assert.equal(s.start, start, "the marker is where the recording starts");
  // the same read the chart made, asked again by hand: the bars, and the delta over them
  const api = await read(`/api/record/flow?coin=HYPE&from=${s.flowLoaded.from}&to=${s.flowLoaded.at}&interval=60000&bucket=0`);
  assert.equal(s.bars, api.bars.length);
  const delta = api.bars.reduce((sum, b) => sum + b.buy - b.sell, 0);
  assert.ok(Math.abs(s.cvd.last - delta) < 1e-6, `the CVD ends at the recorded delta: ${s.cvd.last} vs ${delta}`);
  // a value only for the candles the recording covered: a few minutes of the 360 on the chart
  const slots = Math.floor(end / 60_000) - Math.floor(start / 60_000) + 1;
  assert.equal(s.cvd.slots, slots);
  assert.ok(slots < 30, "the chart holds hours of candles; the recording only minutes");
  // the footprint is on and the chart zoomed in for it; its bars have rows
  assert.ok(s.slot >= 40, `zoomed in for the cells: ${s.slot} px a candle`);
  assert.ok(s.foot > 0 && s.foot <= s.bars);
  assert.ok(s.bucket > 0, "the price bucket is a multiple of the tick");
  assert.deepEqual(page.errors, []);
});

test("order flow: a reconnect drill is a hole in the coverage, and dropped records are named on the chart", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.flow": "cvd" } });
  await runFor(400);
  await post("/api/drill/reconnect");
  await runFor(200);
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.flowState ?? "null")?.coverage?.length === 2, { timeout: 20_000, what: "two stretches of coverage" });
  const s = await flowState();
  const hole = s.coverage[1][0] - s.coverage[0][1];
  assert.ok(hole >= 2_000 && hole <= 5_000, `the hole is the drill's three seconds: ${hole} ms`);
  assert.equal(await page.evaluate(() => document.querySelector("[data-flow-note]")?.innerText ?? ""), "", "nothing dropped, nothing to say");
  // the recorder lost seven records: the chart says so
  await page.evaluate(() => window.__KERF_SANDBOX__.desk().dropRecords(7));
  await runFor(200);
  await page.waitFor(() => /7 records dropped: holes in the flow/.test(document.querySelector("[data-flow-note]")?.innerText ?? ""), { timeout: 20_000, what: "the note about dropped records" });
  assert.deepEqual(page.errors, []);
});

test("order flow: with the recording off the chart says so, and without a view on it reads nothing", { skip }, async () => {
  await openDesk();
  await runFor(200);
  assert.equal((await requests("/api/record/flow")).length + (await requests("/api/record/books")).length, 0, "no read while no flow view is on");
  assert.equal(await page.evaluate(() => JSON.parse(document.querySelector("main [data-axis-rows]").dataset.flowState ?? "null")), null);
  await press("^CVD$");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.startsWith("/api/record/flow") && r.ok), { what: "the first read" });
  assert.match((await requests("/api/record/flow")).length > 0 ? "read" : "", /read/);
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, recording: { ...message.recording, on: false } } : message);
  });
  await run(4);
  await page.waitFor(() => /the recording is off/.test(document.querySelector("[data-flow-note]")?.innerText ?? ""), { what: "the note that it is off" });
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
});

test("drawings: a line, a trend line and a box are placed with the tools, selected, deleted, and kept per market", { skip }, async () => {
  await openDesk({ prefs: { "kerf.hotkeys": "on" } });
  const box = await chartBox();
  const click = async (x, y) => {
    // the library takes a click for one at a place the pointer was seen to arrive at
    await page.mouse("mouseMoved", x, y);
    await sleep(120);
    await page.mouse("mousePressed", x, y);
    await page.mouse("mouseReleased", x, y);
    await frames();
  };
  const count = async () => Number(await dataset("chartDrawings"));
  const arm = async (pattern) => {
    await press(pattern);
    await frames();
  };
  // a horizontal line: one click
  await arm("^─ Line$");
  await click(box.left + 400, box.top + 60);
  assert.equal(await count(), 1);
  assert.ok((await dataset("chartLines")).split("|").includes("LINE"), "a horizontal line has a name and a price on the axis");
  assert.ok(await dataset("chartSelected"), "the new drawing is selected");
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("main button[aria-pressed='true']")].some((b) => /Line$/.test(b.textContent.trim()))), false, "the tool is let go");
  // a trend line and a box: two clicks each
  await arm("^╱ Trend$");
  await click(box.left + 300, box.top + 90);
  await click(box.left + 700, box.top + 40);
  assert.equal(await count(), 2, "a trend line after its two clicks");
  await arm("^▭ Box$");
  await click(box.left + 500, box.top + 100);
  await click(box.left + 800, box.top + 140);
  assert.equal(await count(), 3);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("kerf.chart.drawings:HYPE")));
  assert.deepEqual(
    stored.map((d) => d.kind),
    ["hline", "trend", "rect"],
  );
  assert.ok(stored[2].a.t < stored[2].b.t && stored[2].a.px > stored[2].b.px, "a box has its corners in order");
  // a click on the trend line's middle selects it, Delete takes it away
  await click(box.left + 500, box.top + 65);
  const picked = await dataset("chartSelected");
  assert.equal(picked, stored[1].id);
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  await frames();
  assert.equal(await count(), 2);
  assert.deepEqual(
    (await page.evaluate(() => JSON.parse(localStorage.getItem("kerf.chart.drawings:HYPE")))).map((d) => d.kind),
    ["hline", "rect"],
  );
  // they belong to the market: another market has none, this one gets them back
  await post("/api/select", { coin: "ETH" });
  await run(4);
  await page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartMarket === "ETH" || document.querySelector("main [data-chart-market='ETH']"), { what: "the chart of ETH" });
  assert.equal(await count(), 0);
  await post("/api/select", { coin: "HYPE" });
  await run(4);
  await page.waitFor(() => Boolean(document.querySelector("main [data-chart-market='HYPE'][data-chart-drawings='2']")), { what: "the drawings of HYPE again" });
  // Esc lets go of a tool and goes no further: with the execution hotkeys on it would otherwise cancel the market's orders
  const sent = async () => (await requests("/api/cancel-market")).length;
  const escape = async () => {
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await frames();
    await sleep(150);
  };
  await arm("^─ Line$");
  const asked = await sent();
  await escape();
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("main button[aria-pressed='true']")].some((b) => /Line$/.test(b.textContent.trim()))), false);
  assert.equal(await sent(), asked, "no order was canceled");
  // v1.1.3: with no tool armed Esc is still nobody's order key - it cancels nothing, ever
  await escape();
  assert.equal(await sent(), asked, "Esc with nothing open cancels no order");
  assert.deepEqual(page.errors, []);
});

test("alerts: a right-click sets one, it is a line with a cross, fires once and is removed from the chart", { skip }, async () => {
  await openDesk();
  const mark = (await state()).selected.ctx.mark;
  await rightClickAt(500, 40);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")), { what: "the menu" });
  assert.match(await menuText(), /^at [\d.,]+\nBuy limit at/);
  assert.equal(await menuItem("alert"), "false");
  await clickMenu("alert");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/alerts" && r.ok), { what: "the alert to be set" });
  const sent = (await requests("/api/alerts")).at(-1);
  assert.equal(sent.body.coin, "HYPE");
  assert.ok(sent.body.px > 0 && sent.body.px !== mark);
  await run(4);
  const waiting = (await state()).price_alerts;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].fired_ms, null);
  await page.waitFor(() => (document.querySelector("main [data-axis-rows]")?.dataset.chartLines ?? "").includes("ALERT"), { what: "the alert's line" });
  assert.match(await dataset("chartLines"), /ALERT [▲▼] ×/);
  // the mark goes through it: it fires, once, and stays as a line of its own kind
  const level = waiting[0].px;
  await jump("HYPE", (level * (waiting[0].way === "up" ? 1.0006 : 0.9994)) / mark);
  await run(6);
  const fired = (await state()).price_alerts[0];
  assert.ok(fired.fired_ms > 0 && fired.fired_px > 0);
  await page.waitFor(() => /FIRED [▲▼] at [\d.,]+ ×/.test(document.querySelector("main [data-axis-rows]")?.dataset.chartLines ?? ""), { what: "the fired alert's line" });
  assert.equal((await state()).alerts.filter((a) => /price alert/.test(a.message)).length, 1, "raised once");
  // a click on the cross at the end of its name removes it, for the fired one and for a waiting one
  const cross = async () => {
    const [mark] = JSON.parse(await dataset("chartAlertBoxes"));
    const box = await chartBox();
    return { id: mark.alertId, x: box.left + mark.x + mark.w - 6, y: box.top + mark.y };
  };
  let at = await cross();
  assert.equal(at.id, fired.id);
  await page.mouse("mouseMoved", at.x, at.y);
  await sleep(80);
  assert.equal(await dataset("chartCursor"), "pointer", "the cross takes a click");
  await page.mouse("mousePressed", at.x, at.y);
  await page.mouse("mouseReleased", at.x, at.y);
  await page.waitFor((id) => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/alerts/remove" && r.body.id === id && r.ok), { args: [fired.id], what: "the fired alert to be removed" });
  await run(4);
  await page.waitFor(() => !(document.querySelector("main [data-axis-rows]")?.dataset.chartLines ?? "").includes("FIRED"), { what: "the line gone" });
  assert.equal((await state()).price_alerts.length, 0);
  // the menu on a line removes it too, and Esc closes the menu
  await rightClickAt(500, 40);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  await clickMenu("alert");
  await run(4);
  const second = (await state()).price_alerts[0];
  await page.waitFor(() => (document.querySelector("main [data-axis-rows]")?.dataset.chartLines ?? "").includes("ALERT"));
  at = await cross();
  await rightClick(at.x - 40, at.y);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  assert.equal(await menuItem("alert-remove"), "false", "a right-click on an alert's line offers to remove it");
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.waitFor(() => !document.querySelector("[data-chart-menu]"), { what: "the menu closed by Esc" });
  assert.equal((await state()).price_alerts.length, 1);
  await rightClick(at.x - 40, at.y);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  await clickMenu("alert-remove");
  await page.waitFor((id) => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/alerts/remove" && r.body.id === id && r.ok), { args: [second.id], what: "the waiting alert to be removed" });
  assert.deepEqual(page.errors, []);
});

test("menu: a limit goes to the Smart Maker form, or out post-only when 1-click is armed and the price is on the side of the book; a breakout fills its form", { skip }, async () => {
  await openDesk();
  const box = await chartBox();
  const at = { x: box.left + 600, y: box.top + 150 };
  // not armed: the Smart Maker form gets the price
  await rightClickAt(600, 100);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  const text = await menuText();
  const price = text.match(/Buy limit at ([\d.,]+)/)[1].replace(/,/g, "");
  assert.match(text, /opens the Smart Maker form with this price/);
  await clickMenu("buy");
  await page.waitFor((p) => document.querySelector("main").innerText.includes("ORDER ENTRY") && [...document.querySelectorAll("main input")].some((i) => i.value === p), { args: [price], what: "the entry price in the Smart Maker form" });
  assert.equal((await requests("/api/oneclick/order")).length, 0, "nothing was sent");
  assert.equal((await requests("/api/chase/start")).length, 0);
  // armed: the book's rule for a clicked price
  await post("/api/oneclick/arm", { on: true });
  await run(4);
  await rightClickAt(600, 40);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  const armed = await menuText();
  assert.match(armed, /1-click: post-only, \$100/);
  // one side is on offer, the other refused in the book's words
  const buys = (await menuItem("buy")) === "false";
  const sells = (await menuItem("sell")) === "false";
  assert.notEqual(buys, sells, "a price is a buy or a sell, never both");
  assert.match(armed, buys ? /1-click buys at this price/ : /1-click sells at this price/);
  await clickMenu(buys ? "buy" : "sell");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/oneclick/order" && r.ok), { what: "the post-only order" });
  const order = (await requests("/api/oneclick/order")).at(-1);
  assert.deepEqual([order.body.coin, order.body.is_buy, order.body.usd], ["HYPE", buys, 100]);
  const mark = (await state()).selected.ctx.mark;
  assert.ok(order.body.px > 0 && (buys ? order.body.px < mark : order.body.px > mark), `a ${buys ? "buy below" : "sell above"} the mark: ${order.body.px} vs ${mark}`);
  await run(4);
  assert.equal((await state()).orders.filter((o) => o.coin === "HYPE" && o.is_buy === buys).length, 1, "it rests on the book");
  // a breakout entry at a level above the price opens that form with the level and the buy side
  await post("/api/oneclick/arm", { on: false });
  await run(2);
  await rightClickAt(600, 30);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  const label = (await menuText()).match(/Breakout entry: (buy above|sell below) ([\d.,]+)/);
  assert.ok(label, await menuText());
  await clickMenu("breakout");
  await page.waitFor((level) => /ARM BREAKOUT/.test(document.querySelector("main").innerText.toUpperCase()) && [...document.querySelectorAll("main input")].some((i) => i.value === level), { args: [label[2].replace(/,/g, "")], what: "the breakout entry form with the level" });
  assert.deepEqual(page.errors, []);
});

test("menu: it carries the book's checks, closes on Esc and outside, and keeps the execution hotkeys quiet while open", { skip }, async () => {
  await openDesk();
  await post("/api/oneclick/arm", { on: true });
  await run(2);
  // on stale data 1-click is blocked
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, stale: { HYPE: "reconnect drill: market data paused" } } : message);
  });
  await run(4);
  await rightClickAt(600, 40);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  assert.match(await menuText(), /stale data - 1-click blocked \(reconnect drill: market data paused\)/);
  assert.equal(await menuItem("buy"), "true");
  assert.equal(await menuItem("sell"), "true");
  assert.equal(await page.evaluate(() => document.querySelector("[data-chart-menu]").hasAttribute("data-overlay")), true, "an open dialog is marked, so the execution hotkeys stand back");
  await page.mouse("mousePressed", 5, 5);
  await page.mouse("mouseReleased", 5, 5);
  await page.waitFor(() => !document.querySelector("[data-chart-menu]"), { what: "the menu closed by a click outside" });
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.equal((await requests("/api/oneclick/order")).length, 0);
  assert.deepEqual(page.errors, []);
});

test("reference prices: a thin line per venue when the desk allows them, nothing otherwise", { skip }, async () => {
  await openDesk();
  const lines = () => dataset("chartLines");
  assert.doesNotMatch(await lines(), /Binance|Coinbase/, "the sandbox has no reference feeds");
  const mark = (await state()).selected.ctx.mark;
  await page.evaluate((m) => {
    window.__KERF_SANDBOX__.mangle = (message) =>
      message.t === "state"
        ? {
            ...message,
            reference: {
              allowed: true,
              coin: "HYPE",
              quotes: [
                { venue: "Binance", symbol: "HYPEUSDT", bid: m, ask: m, mid: m * 0.9999, basis_bps: 1.2, age_ms: 120, stale: false },
                { venue: "Coinbase", symbol: "HYPE-USD", bid: m, ask: m, mid: m * 1.0001, basis_bps: -1.0, age_ms: 40_000, stale: true },
              ],
              error: null,
              note: "",
            },
          }
        : message;
  }, mark);
  await run(4);
  await page.waitFor((selector) => /Binance/.test(document.querySelector(selector)?.dataset.chartLines ?? ""), { args: [CHART], what: "the reference line" });
  assert.match(await lines(), /Binance [\d.,]+ \(\+1\.2 bps\)/);
  assert.match(await lines(), /Coinbase [\d.,]+ \(-1\.0 bps\)/, "a stale quote is still there, greyed");
  // quotes of another market are not this chart's
  await page.evaluate(() => {
    const was = window.__KERF_SANDBOX__.mangle;
    window.__KERF_SANDBOX__.mangle = (message) => {
      const next = was(message);
      return next.t === "state" ? { ...next, reference: { ...next.reference, coin: "BTC" } } : next;
    };
  });
  await run(4);
  await page.waitFor((selector) => !/Binance/.test(document.querySelector(selector)?.dataset.chartLines ?? ""), { args: [CHART], what: "the line gone for another market" });
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.deepEqual(page.errors, []);
});

test("charts: one, two or four, each with its own market and timeframe, the first following the selected market", { skip }, async () => {
  await openDesk();
  assert.equal(await page.evaluate((selector) => document.querySelectorAll(selector).length, CHART), 1);
  await press("^2$", "[data-chart-tools]");
  await page.waitFor((selector) => document.querySelectorAll(selector).length === 2 && [...document.querySelectorAll(selector)].every((w) => Boolean(w.dataset.axisRows)), { args: [CHART], what: "two charts with candles" });
  const markets = await page.evaluate((selector) => [...document.querySelectorAll(selector)].map((w) => w.dataset.chartMarket), CHART);
  assert.equal(markets[0], "HYPE");
  assert.notEqual(markets[1], "HYPE");
  // the second one asked the core for its own watch over a connection of its own
  const watches = await requests("/api/candles/watch");
  const side = watches.filter((r) => r.body.connection != null && r.body.coin === markets[1]);
  assert.ok(side.length >= 1 && side.every((r) => r.ok), JSON.stringify(watches));
  assert.deepEqual(
    await page.evaluate(() => [...document.querySelectorAll("[data-chart-cell-header] button[aria-pressed='true']")].map((b) => b.textContent.trim())),
    ["1m", "5m"],
    "the first has the card's timeframe, the second its own",
  );
  // another market and timeframe for the second
  const other = await page.evaluate((current) => [...document.querySelectorAll('[data-chart-cell-header="1"] select option')].map((o) => o.value).find((v) => v !== current && v !== "HYPE" && v !== "ETH" && !v.startsWith("@") && !v.includes(":")), markets[1]);
  await page.evaluate((value) => {
    const select = document.querySelector('[data-chart-cell-header="1"] select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, other);
  await page.click(() => [...document.querySelectorAll('[data-chart-cell-header="1"] button')].find((b) => b.textContent.trim().toLowerCase() === "1h"));
  await page.waitFor((coin) => document.querySelectorAll("main [data-axis-rows]")[1]?.dataset.chartMarket === coin && Boolean(document.querySelectorAll("main [data-axis-rows]")[1].dataset.axisRows), { args: [other], what: "the second chart on its new market" });
  assert.ok((await requests("/api/candles/watch")).some((r) => r.body.coin === other && r.body.interval === "1h" && r.body.connection != null && r.ok));
  // the first follows the selection, the second does not
  await post("/api/select", { coin: "ETH" });
  await run(4);
  await page.waitFor((selector) => document.querySelectorAll(selector)[0]?.dataset.chartMarket === "ETH", { args: [CHART], what: "the first chart on the selected market" });
  assert.equal(await dataset("chartMarket", 1), other);
  // four: the two new ones start on the most traded markets that are not on a chart already
  await press("^4$", "[data-chart-tools]");
  await page.waitFor((selector) => document.querySelectorAll(selector).length === 4 && [...document.querySelectorAll(selector)].every((w) => Boolean(w.dataset.axisRows)), { args: [CHART], what: "four charts" });
  const four = await page.evaluate((selector) => [...document.querySelectorAll(selector)].map((w) => w.dataset.chartMarket), CHART);
  assert.equal(four[0], "ETH");
  assert.equal(four[1], other, "the market chosen for the second stays");
  assert.equal(new Set(four).size, 4, `four markets: ${four.join(", ")}`);
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chart.layout")), "4");
  // the candles stream in each: the live candle of every chart changes as the market moves
  const closeOf = (index) => page.evaluate((selector, n) => document.querySelectorAll(selector)[n].querySelector("[data-chart-readout]").innerText.match(/C ([\d.,]+)/)?.[1], CHART, index);
  const before = await Promise.all([0, 1, 2, 3].map(closeOf));
  await runFor(800);
  const after = await Promise.all([0, 1, 2, 3].map(closeOf));
  assert.ok(after.filter((value, i) => value !== before[i]).length >= 3, `the candles move: ${before.join(" ")} -> ${after.join(" ")}`);
  // back to one: the extra connections are let go
  await press("^1$", "[data-chart-tools]");
  await page.waitFor((selector) => document.querySelectorAll(selector).length === 1, { args: [CHART] });
  assert.deepEqual(page.errors, []);
});

test("layout: every view of the chart at once leaves no defect at 1920x1080, 1536x864 and 1280x720", { skip }, async () => {
  const defects = [];
  for (const layout of ["1", "2", "4"]) {
    await openDesk({ prefs: { "kerf.chart.flow": "cvd,footprint,vpvr,heatmap", "kerf.chart.studies": "sma20,sma50,boll,rsi", "kerf.chart.indicators": "vwap,ema20,ema50", "kerf.chart.layout": layout } });
    await runFor(800);
    defects.push(...(await layoutDefects(`layout ${layout}`)));
    // and with the menu open
    await rightClickAt(500, 60);
    await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
    defects.push(...(await layoutDefects(`layout ${layout} with the menu`)));
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  }
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  assert.deepEqual(page.errors, []);
});

test("pairs: the candles of leg A are the same chart, with the same studies and tools and no layout switch", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.studies": "sma20", "kerf.pairChart": "candles" } });
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), "Pairs / Spread");
  await page.waitFor(() => /PAIR/i.test(document.querySelector("main").innerText), { what: "the Pairs tab" });
  // the Pairs form watches its own legs and posts them again whenever its inputs settle (its beta
  // statistics arrive a moment later): the watch of ETH / BTC is sent until the chart shows it
  const until = Date.now() + 25_000;
  const legA = (selector) => Boolean(document.querySelector(selector)?.dataset.axisRows) && document.querySelector(selector).dataset.chartMarket === "ETH";
  for (;;) {
    await post("/api/pairs/watch", { leg_a: "ETH", leg_b: "BTC", long_spread: true, beta: 1 });
    await run(8);
    if (await page.evaluate(legA, CHART)) break;
    if (Date.now() > until) throw new Error("timed out waiting for the chart of leg A");
    await sleep(500);
  }
  // the readout follows the chart's first draw
  await page.waitFor(() => /SMA20 [\d.,]+/.test(document.querySelector("[data-chart-readout]")?.innerText ?? ""), { what: "the SMA20 readout" });
  const tools = await page.evaluate(() => document.querySelector("[data-chart-tools]")?.innerText ?? "");
  assert.match(tools, /FLOW/i);
  assert.match(tools, /DRAW/i);
  assert.doesNotMatch(tools, /CHARTS/i, "one chart there");
  const defects = await layoutDefects("the pair's candles");
  assert.deepEqual(defects, [], defects.join("\n"));
  assert.deepEqual(page.errors, []);
});

test("levels: an order near the candles widens the range and is a line, one far off is an arrow tag at the edge, and a grip is dragged to a new price", { skip }, async () => {
  await openDesk();
  await post("/api/oneclick/arm", { on: true });
  const mark = (await state()).selected.ctx.mark;
  const dec = (px) => Number(px.toFixed(3));
  await post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: dec(mark * 0.9985), usd: 100 });
  await post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: dec(mark * 0.8), usd: 200 });
  await run(4);
  await page.waitFor((selector) => (document.querySelector(selector)?.dataset.chartLines ?? "").includes("BUY $100"), { args: [CHART], what: "the near order's line" });
  const lines = (await dataset("chartLines")).split("|");
  assert.ok(lines.includes("BUY $100"));
  assert.ok(!lines.some((name) => name.startsWith("BUY $200")), "a level 20% away is not a line");
  const edges = (await dataset("chartEdges")).split("|");
  assert.ok(edges.some((text) => /^▼ BUY \$200 [\d.,]+$/.test(text)), `an arrow tag at the lower edge: ${edges.join(" | ")}`);
  // an order just under the lowest candle on show is within reach: the range grows to hold it
  const below = await page.evaluate(() => {
    const candles = window.__KERF_SANDBOX__.desk().candlesOf("HYPE", "1m").slice(-110);
    const lo = Math.min(...candles.map((c) => c.l));
    const hi = Math.max(...candles.map((c) => c.h));
    return Number((lo - 0.2 * (hi - lo)).toFixed(3));
  });
  await post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: below, usd: 300 });
  await run(4);
  // the size is cut to the lot, so $300 is written $299
  await page.waitFor((selector) => (document.querySelector(selector)?.dataset.chartLines ?? "").split("|").some((name) => /^BUY \$29\d$/.test(name)), { args: [CHART], what: "the line of the order under the candles" });
  assert.ok(!/BUY \$29\d/.test(await dataset("chartEdges")), "within reach, so no arrow tag");
  // a limit order's grip is found next to the axis, and dragging it sends the move
  await page.waitFor(() => Boolean(document.querySelector("main [data-axis-rows]")?.dataset.axisRows));
  const box = await chartBox();
  let found = null;
  for (let y = box.top + 4; y < box.top + box.height * 0.75 && !found; y += 3) {
    await page.mouse("mouseMoved", box.left + box.width - 66 - 8, y);
    if ((await dataset("chartCursor")) === "row-resize") found = { x: box.left + box.width - 74, y };
  }
  assert.ok(found, "the near order has a grip");
  await page.drag(found.x, found.y, found.x, found.y + 10);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move"), { what: "the move" });
  const move = (await requests("/api/orders/move")).at(-1);
  assert.equal(move.ok, true, move.error);
  assert.equal(move.body.kind, "limit");
  assert.ok(move.body.px < dec(mark * 0.9985), "dragged down");
  assert.deepEqual(page.errors, []);
});
