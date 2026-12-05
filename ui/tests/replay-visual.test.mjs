// Bar Replay in a real browser, on the desk's simulated core: the chart plays a market's history
// from /api/script/bars up to a cursor and no further (Play, Pause, +1 bar, back to the start,
// speed, a start picked on the chart or typed in UTC, Space and the right arrow with the chart in
// focus), and the Replay Paper account trades the replayed bars: its orders, stop and take-profit
// ladder, the R:R tool and its lines dragged on the chart. Nothing a replaying chart does reaches
// the desk's order routes. The controls and the paper panel leave no defect at 1920x1080, 1536x864
// and 1280x720.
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

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-replay-sandbox-"));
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

const sandboxPost = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const requestLog = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.map((r) => ({ method: r.method, path: r.path.split("?")[0], body: r.body, ok: r.ok })));

const CHART = "main [data-axis-rows]";
const PAPER = "[data-replay-paper]";
const BAR = "[data-replay-bar]";

/** Opens the desk on the Smart Maker tab with the candle chart, preferences already stored in the browser. */
async function openDesk({ width = 1920, height = 1080, prefs = {} } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.evaluate((stored) => {
    localStorage.clear();
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
  }, prefs);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), "Smart Maker & Ladder");
  await page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker tab" });
  await press("^Candles$");
  await page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await run(4);
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "main") => page.click(findButton, pattern, scope);
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? "", selector);
const attribute = (selector, name) => page.evaluate((s, n) => document.querySelector(s)?.getAttribute(n) ?? null, selector, name);
const chartData = (name) => page.evaluate((selector, key) => document.querySelector(selector)?.dataset[key] ?? null, CHART, name);
/**
 * The names of the lines the chart draws, once it has painted what the page last asked of it. A line
 * off the price area (or at its very edge) is an arrow tag at the edge, "▼ SL 63.7": it is named here
 * all the same.
 */
const chartLines = async () => {
  await frames();
  await frames();
  const lines = ((await chartData("chartLines")) ?? "").split("|").filter(Boolean);
  const edges = ((await chartData("chartEdges")) ?? "")
    .split("|")
    .filter(Boolean)
    .map((tag) => tag.replace(/^[▲▼] /, "").replace(/ [\d.,]+$/, ""));
  return [...lines, ...edges];
};

async function typeInto(selector, value) {
  const found = await page.evaluate(
    (s) => {
      const el = document.querySelector(s);
      if (!el) return false;
      el.focus();
      el.select();
      return true;
    },
    selector,
  );
  assert.ok(found, `no field to type into: ${selector}`);
  await page.cdp("Input.insertText", { text: value });
  await frames();
}
const field = (label) => `input[aria-label="${label}"]`;

/** sets a field the way a paste does (an empty text clears it); typing cannot make a field empty */
async function setValue(selector, value) {
  const found = await page.evaluate(
    (s, v) => {
      const el = document.querySelector(s);
      if (!el) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    selector,
    value,
  );
  assert.ok(found, `no field to set: ${selector}`);
  await frames();
}

async function sendKey(key, code, windowsVirtualKeyCode, typed) {
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, text: typed, unmodifiedText: typed });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  await frames();
}
const space = () => sendKey(" ", "Space", 32, " ");
const arrowRight = () => sendKey("ArrowRight", "ArrowRight", 39);
const escape = () => sendKey("Escape", "Escape", 27);

const chartBox = () =>
  page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, CHART);

/** a real click `dx`, `dy` px into the chart */
async function clickChart(dx, dy) {
  const box = await chartBox();
  await page.mouse("mouseMoved", box.left + dx, box.top + dy);
  await page.mouse("mousePressed", box.left + dx, box.top + dy);
  await page.mouse("mouseReleased", box.left + dx, box.top + dy);
  await frames();
}

/** where the cursor of the replay is: the bar number (from 1) and how many bars there are */
async function cursor() {
  const match = /bar (\d+) of (\d+)/.exec(await text("[data-replay-cursor]"));
  assert.ok(match, "the bar line says where the cursor is");
  return { at: Number(match[1]), of: Number(match[2]) };
}
const shown = async () => Number(await chartData("chartBars"));
const badge = () => text("[data-replay-badge]");
const readout = () => text("[data-chart-readout]");

async function startReplay() {
  await press("^Replay$", "[data-chart-tools]");
  await page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [PAPER], what: "the Replay Paper panel" });
  await page.waitFor((selector) => !document.querySelector(selector).querySelector("[data-replay-error]") && /bar \d+ of \d+/.test(document.querySelector("[data-replay-cursor]")?.innerText ?? ""), { args: [BAR], what: "the bars of the replay" });
  await page.waitFor((selector) => Number(document.querySelector(selector)?.dataset.chartBars) > 0, { args: [CHART], what: "the replayed candles on the chart" });
  await frames();
}

/** the history the replay was given, read the way the page reads it */
const history = () => sandboxPost("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 500 });

const money = (value) => Number(String(value).replace(/[$,+]/g, ""));
const accountNumber = async (label) => {
  const value = await page.evaluate((l) => [...document.querySelectorAll("[data-replay-account] span")].find((s) => s.className.includes("label") && s.textContent.trim().toLowerCase() === l.toLowerCase())?.nextElementSibling?.textContent ?? "", label);
  return money(value);
};
const tradeRows = () => page.evaluate(() => [...document.querySelectorAll("[data-replay-trades] tbody tr")].map((row) => [...row.children].map((cell) => cell.textContent.trim())));

/** the paper account's own lines are the only ones a replaying chart draws */
const LIVE_ROUTES = /^\/api\/(oneclick|chase|ladder|twap|entry|iceberg|orders|positions|cancel|flatten|alerts|pairs\/(start|close)|venues|carry|leverage|protect)/;

test("replay: the chart plays the history of /api/script/bars up to a cursor and no further; Play, Pause, +1 bar, speed, back to the start, exit", { skip }, async () => {
  await openDesk();
  assert.equal(await page.evaluate((selector) => document.querySelector(selector), BAR), null, "no replay until it is asked for");
  const live = await shown();
  assert.ok(live >= 100, `the live chart holds its candles (${live})`);
  await startReplay();
  // the history came from the core's own route, for this market and timeframe, in the number asked
  const asks = (await requestLog()).filter((r) => r.path === "/api/script/bars");
  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0].body, { coin: "HYPE", interval: "1m", bars: 500 });
  assert.equal(asks[0].ok, true);
  const data = await history();
  assert.equal(data.time.length, 500);
  const start = await cursor();
  assert.equal(start.of, data.closed, "only the bars that have closed are replayed");
  assert.equal(start.at, Math.floor(data.closed * 0.8) + 1, "it starts a fifth of the history from the end");
  // the chart shows the bars up to the cursor and none after it
  assert.equal(await shown(), start.at);
  assert.equal(Number(await chartData("chartLast")), data.time[start.at - 1], "the newest candle on the chart is the cursor's bar");
  assert.match(await badge(), /^REPLAY \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  assert.match(await badge(), new RegExp(new Date(data.time[start.at - 1]).toISOString().slice(0, 16).replace("T", " ")));
  assert.equal(await attribute(`[data-replay-chart]`, "data-overlay"), null, "the chart is not in focus yet");

  // one bar on, by the button and by the right arrow with the chart in focus
  await press("^\\+1 bar$", BAR);
  assert.equal((await cursor()).at, start.at + 1);
  assert.equal(await shown(), start.at + 1);
  await clickChart(120, 60);
  assert.notEqual(await attribute(`[data-replay-chart]`, "data-overlay"), null, "a chart in focus is marked, so the desk's order hotkeys stand back");
  await arrowRight();
  assert.equal((await cursor()).at, start.at + 2);
  // Space plays at the speed chosen and pauses
  await press("^20x$", BAR);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-replay-bar] button")].find((b) => /^20x$/.test(b.textContent.trim())).getAttribute("aria-pressed")), "true");
  // a click on a button took the focus: the chart takes it back
  await clickChart(120, 60);
  await space();
  await page.waitFor(() => /pause/i.test(document.querySelector("[data-replay-bar]").innerText), { what: "Play to turn into Pause" });
  await page.waitFor((from) => Number(/bar (\d+) of/.exec(document.querySelector("[data-replay-cursor]").innerText)[1]) >= from + 4, { args: [start.at + 2], what: "the cursor to move on its own", timeout: 5000 });
  await space();
  await page.waitFor(() => /play/i.test(document.querySelector("[data-replay-bar]").innerText) && !/pause/i.test(document.querySelector("[data-replay-bar]").innerText), { what: "Pause to turn back into Play" });
  const paused = await cursor();
  await sleep(300);
  assert.equal((await cursor()).at, paused.at, "paused: the cursor stays");
  assert.equal(await shown(), paused.at);
  // the keys are the chart's own: with the focus elsewhere they do nothing
  await page.click(() => document.querySelector("[data-replay-paper] .label"));
  await arrowRight();
  await space();
  await sleep(150);
  assert.equal((await cursor()).at, paused.at, "no key reaches the replay while the chart is not in focus");
  // the play stops at the end of the history
  await press("^Play$", BAR);
  await page.waitFor((of) => Number(/bar (\d+) of/.exec(document.querySelector("[data-replay-cursor]").innerText)[1]) === of, { args: [start.of], what: "the cursor to reach the end", timeout: 20_000 });
  assert.match(await text("[data-replay-cursor]"), /end of the history/);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-replay-bar] button")].find((b) => /^\+1 bar$/.test(b.textContent.trim())).disabled), true);
  assert.equal(await shown(), start.of);
  // back to the start
  await press("^Back to start$", BAR);
  assert.equal((await cursor()).at, start.at);
  assert.equal(await shown(), start.at);
  // exit: the chart is live again
  await press("^Exit replay$", BAR);
  await page.waitFor((selector) => !document.querySelector(selector), { args: [BAR], what: "the replay to end" });
  await page.waitFor((selector, n) => Number(document.querySelector(selector).dataset.chartBars) >= n, { args: [CHART, live], what: "the live candles back" });
  assert.equal(await page.evaluate((selector) => document.querySelector(selector), "[data-replay-badge]"), null);
  assert.deepEqual(page.errors, []);
});

test("replay: the start is picked on the chart or typed in UTC, and a market or timeframe change ends the replay", { skip }, async () => {
  await openDesk();
  await startReplay();
  const first = await cursor();
  // Pick bar shows the whole history, the next click starts from the bar under it
  await press("^Pick bar$", BAR);
  await page.waitFor((selector) => document.querySelector(selector)?.dataset.chartPick === "bar", { args: [CHART], what: "the chart to wait for a bar" });
  assert.equal(await shown(), first.of, "the whole history is shown while a bar is picked");
  assert.match(await badge(), /PICK A START BAR/i);
  assert.match(await text("[data-replay-pick-hint]"), /Click the bar to start from/);
  const box = await chartBox();
  const x = box.left + box.width * 0.4;
  await page.mouse("mouseMoved", x, box.top + 60);
  await frames();
  const hovered = /C ([\d.,]+)/.exec(await readout())[1];
  await page.mouse("mousePressed", x, box.top + 60);
  await page.mouse("mouseReleased", x, box.top + 60);
  await frames();
  await page.waitFor((selector) => !document.querySelector(selector)?.dataset.chartPick, { args: [CHART], what: "the pick to end" });
  const picked = await cursor();
  assert.notEqual(picked.at, first.at, "the start moved to the bar under the click");
  assert.equal(await shown(), picked.at, "and nothing is shown after it");
  await page.mouse("mouseMoved", box.left + 2, box.top + box.height + 40);
  await frames();
  assert.equal(/C ([\d.,]+)/.exec(await readout())[1], hovered, "the cursor is the bar that was under the pointer");
  // Esc lets go of a pick, and so does a right-click
  await press("^Pick bar$", BAR);
  await page.waitFor((selector) => document.querySelector(selector)?.dataset.chartPick === "bar", { args: [CHART] });
  await escape();
  await page.waitFor((selector) => !document.querySelector(selector)?.dataset.chartPick, { args: [CHART], what: "Esc to let go" });
  assert.equal((await cursor()).at, picked.at);
  await press("^Pick bar$", BAR);
  await page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const r = wrap.getBoundingClientRect();
    wrap.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 200, clientY: r.top + 60, button: 2, buttons: 2 }));
  }, CHART);
  await page.waitFor((selector) => !document.querySelector(selector)?.dataset.chartPick, { args: [CHART], what: "a right-click to let go" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-chart-menu]")), null, "a right-click that lets go of a pick opens no menu");
  assert.equal((await cursor()).at, picked.at);

  // a time typed in UTC: the bar it falls in
  const data = await history();
  const target = data.time[200] + 17_000;
  const stamp = new Date(target).toISOString().slice(0, 16).replace("T", " ");
  await typeInto(field("Replay start, UTC"), stamp);
  await press("^Go$", BAR);
  assert.equal((await cursor()).at, 201, "the bar the time falls in (the first bar is bar 1)");
  assert.equal(await shown(), 201);
  assert.match(await badge(), new RegExp(new Date(data.time[200]).toISOString().slice(0, 16).replace("T", " ")));
  assert.match(await text(BAR), /your time \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)/, "the same moment on this computer's clock is said next to it");
  // Enter does the same
  await typeInto(field("Replay start, UTC"), new Date(data.time[300]).toISOString().slice(0, 16).replace("T", " "));
  await sendKey("Enter", "Enter", 13, "\r");
  assert.equal((await cursor()).at, 301);
  // what is not a time, and a time outside the bars, are named
  await typeInto(field("Replay start, UTC"), "soon");
  await press("^Go$", BAR);
  assert.match(await text("[data-replay-start-error]"), /type a UTC date and time as 2026-11-28 14:30/);
  await typeInto(field("Replay start, UTC"), "2001-01-01 00:00");
  await press("^Go$", BAR);
  assert.match(await text("[data-replay-start-error]"), /the loaded bars start at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  assert.equal((await cursor()).at, 301, "a refused start changes nothing");

  // another number of bars: the same moment stays where it is when the new bars cover it
  const moment = await badge();
  await press("^1000$", BAR);
  await page.waitFor(() => /bar \d+ of 9\d\d/.test(document.querySelector("[data-replay-cursor]")?.innerText ?? ""), { what: "1000 bars" });
  assert.equal(await badge(), moment, "the cursor is still on the same moment");
  assert.ok((await requestLog()).some((r) => r.path === "/api/script/bars" && r.body.bars === 1000));

  // a replay ends when the chart's market changes
  await sandboxPost("/api/select", { coin: "ETH" });
  await run(4);
  await page.waitFor((selector) => !document.querySelector(selector), { args: [BAR], what: "the replay to end with the market" });
  assert.deepEqual(page.errors, []);
});

test("replay paper: a market order fills at the open of the next bar with the taker fee, and the account says what it holds", { skip }, async () => {
  await openDesk();
  await startReplay();
  const data = await history();
  const { taker_bps, builder_bps } = data.market;
  const rate = (taker_bps + builder_bps) / 10_000;
  const { at } = await cursor();
  const c = at - 1;
  assert.equal(await accountNumber("Equity"), 10_000);
  await typeInto(field("Order size"), "1000");
  await press("^Market buy$", PAPER);
  // placed, not filled: it waits for the next bar
  assert.match(await text("[data-replay-note]"), /^Market BUY [\d.]+ HYPE: it fills at the open of the next bar$/);
  assert.match(await text("[data-replay-orders]"), /^Orders BUY market [\d.]+/i);
  assert.match(await text("[data-replay-position]"), /flat/, "nothing held yet");
  await press("^\\+1 bar$", BAR);
  const position = await text("[data-replay-position]");
  const size = Number(/LONG ([\d.]+) HYPE/.exec(position)[1]);
  assert.ok(Math.abs(size * data.close[c] - 1000) < 1000 * 0.02 + 1, `about $1,000 at the close of the cursor's bar (${size} x ${data.close[c]})`);
  const [row] = await tradeRows();
  const opening = data.open[c + 1];
  assert.equal(money(row[3]), opening, "filled at the open of the next bar");
  assert.match(row[1], /^BUY MARKET$/);
  assert.equal(money(row[2]), size);
  assert.equal(row[4], `$${(size * opening * rate).toFixed(2)}`, "the taker fee and the builder fee");
  assert.equal(row[5], "—", "an opening fill has no PnL");
  assert.match(row[0], /^\d{2}-\d{2} \d{2}:\d{2}$/);
  // the position at the close of the cursor's bar
  const close = data.close[c + 1];
  const upnl = (close - opening) * size;
  assert.ok(Math.abs((await accountNumber("uPnL")) - Math.round(upnl * 100) / 100) <= 0.011, `uPnL ${await accountNumber("uPnL")} is ${upnl}`);
  assert.ok(Math.abs((await accountNumber("Equity")) - (10_000 - size * opening * rate + upnl)) <= 0.02);
  assert.ok(Math.abs((await accountNumber("Fees")) - size * opening * rate) <= 0.006);
  // the balance changes only while the account is flat
  assert.equal(await page.evaluate(() => document.querySelector('input[aria-label="Replay Paper starting balance"]').disabled), true);
  // Close position: a market order for all of it, at the open of the next bar
  await press("^Close position$", PAPER);
  await press("^\\+1 bar$", BAR);
  assert.match(await text("[data-replay-position]"), /flat/);
  const rows = await tradeRows();
  assert.equal(rows.length, 2);
  assert.match(rows[0][1], /^SELL MARKET$/);
  assert.equal(money(rows[0][3]), data.open[c + 2]);
  const realized = (data.open[c + 2] - opening) * size;
  assert.ok(Math.abs((await accountNumber("Realized")) - Math.round(realized * 100) / 100) <= 0.011);
  // Reset starts the account over
  await press("^Reset$", PAPER);
  assert.equal(await accountNumber("Equity"), 10_000);
  assert.equal((await tradeRows()).length, 0);
  // the balance of a flat account is the user's
  await typeInto(field("Replay Paper starting balance"), "2500");
  assert.equal(await accountNumber("Equity"), 2500);
  assert.deepEqual(page.errors, []);
});

test("replay paper: a limit order fills when a later bar trades through it, a stop and a take-profit ladder close the position, lines are dragged on the chart", { skip }, async () => {
  await openDesk();
  await startReplay();
  const data = await history();
  const { at } = await cursor();
  const c = at - 1;
  const { maker_bps, builder_bps } = data.market;
  // a buy limit at the lowest low of the next three bars fills on the first bar that reaches it
  const lows = [1, 2, 3].map((n) => data.low[c + n]);
  const price = Math.min(...lows);
  const bar = c + 1 + lows.indexOf(price);
  await typeInto(field("Order size"), "1000");
  await typeInto(field("Limit price"), String(price));
  await press("^Limit buy$", PAPER);
  assert.match(await text("[data-replay-orders]"), new RegExp(`BUY limit [\\d.]+ at ${price.toFixed(3).replace(/0+$/, "").replace(/\\.$/, "")}`));
  assert.ok((await chartLines()).some((name) => /^BUY [\d.]+$/.test(name)), `the resting order is a line on the chart: ${(await chartLines()).join(" | ")}`);
  for (let n = c + 1; n <= bar; n += 1) {
    assert.match(await text("[data-replay-position]"), /flat/, `bar ${n - c}: not filled before the bar that reaches it`);
    await press("^\\+1 bar$", BAR);
  }
  const [limit] = await tradeRows();
  assert.match(limit[1], /^BUY LIMIT$/);
  assert.equal(money(limit[3]), data.open[bar] <= price ? data.open[bar] : price, "at its price, or at the open of a bar that opens through it");
  const size = money(limit[2]);
  assert.equal(limit[4], `$${(size * money(limit[3]) * ((maker_bps + builder_bps) / 10_000)).toFixed(2)}`, "the maker fee");
  assert.equal((await chartLines()).filter((name) => /^BUY [\d.]+$/.test(name)).length, 0, "a filled order is no line any more");
  assert.ok((await chartLines()).includes("ENTRY LONG"));

  // the stop and a ladder of two take-profits go on the position
  const entry = money(limit[3]);
  await typeInto(field("Stop price"), (entry * 0.97).toFixed(3));
  await typeInto(field("Take-profit 1 price"), (entry * 1.03).toFixed(3));
  await typeInto(field("Take-profit 1 share"), "60");
  await typeInto(field("Take-profit 2 price"), (entry * 1.06).toFixed(3));
  await typeInto(field("Take-profit 2 share"), "40");
  await press("^Set on position$", PAPER);
  assert.match(await text("[data-replay-note]"), /^Exits set on the position$/);
  const names = await chartLines();
  assert.ok(names.includes("SL") && names.includes("TP1 60%") && names.includes("TP2 40%"), names.join(" | "));
  assert.match(await text("[data-replay-book]"), /SL [\d.]+ · TP1 [\d.]+ 60% · TP2 [\d.]+ 40%/);
  // a ladder that adds up to more than the position is refused with the reason
  await typeInto(field("Take-profit 2 share"), "50");
  await press("^Set on position$", PAPER);
  assert.match(await text("[data-error-line]"), /add up to 110%/);

  // the stop is a line with a grip: dragged down on the chart, the paper account moves it
  for (const label of ["Take-profit 1 price", "Take-profit 1 share", "Take-profit 2 price", "Take-profit 2 share"]) await setValue(field(label), "");
  await press("^Clear$", PAPER);
  // between the lowest low on show and the price now: inside the price area, where a line has its grip
  const here = (await cursor()).at - 1;
  const lowOnShow = Math.min(...data.low.slice(here - 119, here + 1));
  await setValue(field("Stop price"), ((data.close[here] + lowOnShow) / 2).toFixed(3));
  await press("^Set on position$", PAPER);
  assert.match(await text("[data-replay-note]"), /^Exits set on the position$/);
  const before = Number(/SL ([\d.]+)/.exec(await text("[data-replay-book]"))[1]);
  const requestsBefore = (await requestLog()).length;
  const box = await chartBox();
  const handleX = box.left + box.width - 66 - 8;
  let handleY = null;
  for (let y = box.top + 4; y < box.top + box.height * 0.75; y += 3) {
    await page.mouse("mouseMoved", handleX, y);
    if ((await chartData("chartCursor")) === "row-resize") {
      handleY = y;
      break;
    }
  }
  assert.ok(handleY, "the stop has a grip next to the price axis");
  await page.drag(handleX, handleY, handleX, handleY + 14);
  await frames();
  const after = Number(/SL ([\d.]+)/.exec(await text("[data-replay-book]"))[1]);
  assert.ok(after < before, `dragged down: ${before} -> ${after}`);
  assert.equal((await requestLog()).slice(requestsBefore).filter((r) => LIVE_ROUTES.test(r.path)).length, 0, "the drag moved the paper stop, not an order of the desk");
  // a drag to the wrong side of the price is refused with the reason, and the stop stays
  await page.drag(handleX, handleY + 14, handleX, box.top + 6);
  await frames();
  assert.equal(Number(/SL ([\d.]+)/.exec(await text("[data-replay-book]"))[1]), after);

  // the stop closes the position when a bar reaches it: put it at the low of the first bar that falls under the price now
  const now = (await cursor()).at - 1;
  let hit = now + 1;
  while (!(data.low[hit] < data.close[now])) hit += 1;
  await typeInto(field("Stop price"), String(data.low[hit]));
  await press("^Set on position$", PAPER);
  assert.match(await text("[data-replay-note]"), /^Exits set on the position$/);
  for (let n = now + 1; n <= hit; n += 1) {
    assert.match(await text("[data-replay-position]"), /LONG/, `bar ${n - now}: the stop has not been reached`);
    await press("^\\+1 bar$", BAR);
  }
  const [stopped] = await tradeRows();
  assert.match(stopped[1], /^SELL STOP$/);
  assert.equal(money(stopped[3]), data.open[hit] <= data.low[hit] ? data.open[hit] : data.low[hit], "at its price, or at the open of a bar that opens through it");
  assert.equal(stopped[0], new Date(data.time[hit]).toISOString().slice(5, 16).replace("T", " "), "on the bar that reached it");
  assert.equal(money(stopped[5]), Math.round((money(stopped[3]) - entry) * size * 100) / 100, "the PnL of the closed position");
  assert.match(await text("[data-replay-position]"), /flat/);
  assert.equal((await chartLines()).filter((name) => name === "SL" || name === "ENTRY LONG").length, 0, "the lines of a closed position are gone");
  assert.deepEqual(page.errors, []);
});

test("replay paper: the R:R tool sizes a risk, its three lines are dragged on the chart, and Place turns them into an order with its stop and target", { skip }, async () => {
  await openDesk();
  await startReplay();
  assert.deepEqual((await chartLines()).filter((name) => /^R:R/.test(name)), []);
  await press("^R:R long$", PAPER);
  const lines = await chartLines();
  assert.ok(lines.some((name) => /^R:R ENTRY [\d.]+$/.test(name)), lines.join(" | "));
  assert.ok(lines.some((name) => /^R:R STOP -\$[\d.]+$/.test(name)));
  assert.ok(lines.some((name) => /^R:R TARGET \+\$[\d.]+ 2\.00R$/.test(name)), "a stop 1% down and a target 2% up is 2R");
  const plan = await text("[data-replay-rr-plan]");
  assert.match(plan, /^LONG [\d.]+ HYPE · \$[\d,]+ · risk \$\d+\.\d\d · reward \$\d+\.\d\d · 2\.00R · fees about \$\d+\.\d\d$/);
  // the risk asked for is the most it risks; the size is cut to the lot
  const risk = Number(/risk \$([\d.]+)/.exec(plan)[1]);
  assert.ok(risk <= 100 && risk > 99, `$100 asked, $${risk} risked`);
  // percent of the balance
  await press("^% bal$", PAPER);
  await typeInto(field("Risk amount"), "0.5");
  const pct = await text("[data-replay-rr-plan]");
  assert.ok(Math.abs(Number(/risk \$([\d.]+)/.exec(pct)[1]) - 50) < 1, pct);
  // typed prices: the lines follow, the R multiple follows the lines
  const entry = Number(await page.evaluate(() => document.querySelector('input[aria-label="R:R entry price"]').value));
  await typeInto(field("R:R target price"), (entry * 1.03).toFixed(3));
  assert.match(await text("[data-replay-rr-plan]"), /· 3\.00R ·/);
  assert.ok((await chartLines()).some((name) => /^R:R TARGET \+\$[\d.]+ 3\.00R$/.test(name)), "the line says it too");
  // a line with the stop on the wrong side of the entry is said, not placed
  await typeInto(field("R:R stop price"), (entry * 1.01).toFixed(3));
  assert.match(await text("[data-replay-rr-plan]"), /the stop and the target must be on opposite sides of the entry/);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll(`[data-replay-rr] button`)].find((b) => /^Place$/.test(b.textContent.trim())).disabled), true);
  await typeInto(field("R:R stop price"), (entry * 0.99).toFixed(3));
  // the target line has a grip: drag it up and the target moves
  const targetBefore = Number(await page.evaluate(() => document.querySelector('input[aria-label="R:R target price"]').value));
  const box = await chartBox();
  const handleX = box.left + box.width - 66 - 8;
  let handleY = null;
  for (let y = box.top + 4; y < box.top + box.height * 0.75; y += 3) {
    await page.mouse("mouseMoved", handleX, y);
    if ((await chartData("chartCursor")) === "row-resize") {
      handleY = y;
      break;
    }
  }
  assert.ok(handleY, "an R:R line has a grip next to the price axis");
  await page.drag(handleX, handleY, handleX, handleY + 10);
  await frames();
  const moved = [
    Number(await page.evaluate(() => document.querySelector('input[aria-label="R:R entry price"]').value)),
    Number(await page.evaluate(() => document.querySelector('input[aria-label="R:R stop price"]').value)),
    Number(await page.evaluate(() => document.querySelector('input[aria-label="R:R target price"]').value)),
  ];
  assert.notDeepEqual(moved, [entry, entry * 0.99, targetBefore].map((v) => Number(v.toFixed(3))), "a line moved");
  // Place: a limit at the entry line, with its stop and its target
  await press("^Limit$", "[data-replay-rr]");
  await typeInto(field("R:R entry price"), (entry * 0.998).toFixed(3));
  await typeInto(field("R:R stop price"), (entry * 0.99).toFixed(3));
  await typeInto(field("R:R target price"), (entry * 1.03).toFixed(3));
  const sized = await text("[data-replay-rr-plan]");
  await press("^Place$", "[data-replay-rr]");
  assert.match(await text("[data-replay-note]"), /^Limit BUY [\d.]+ HYPE with its stop and target: risk \$[\d.,]+, reward \$[\d.,]+, \d\.\d\dR$/);
  assert.match(await text("[data-replay-orders]"), /BUY limit [\d.]+ at [\d.]+ · SL [\d.]+ · 1 TP/);
  const orderSize = Number(/LONG ([\d.]+) HYPE/.exec(sized)[1]);
  assert.match(await text("[data-replay-orders]"), new RegExp(`limit ${orderSize} at`));
  const names = await chartLines();
  assert.ok(names.includes("SL on order") && names.includes("TP1 on order"), names.join(" | "));
  // the same lines as a market order: filled at the open of the next bar, with the exits on the position
  await page.click(() => document.querySelector('[data-replay-orders] button[aria-label^="Cancel the buy"]'));
  await press("^Market$", "[data-replay-rr]");
  await press("^Place$", "[data-replay-rr]");
  await press("^\\+1 bar$", BAR);
  assert.match(await text("[data-replay-book]"), /LONG [\d.]+ HYPE at [\d.]+ SL [\d.]+ · TP1 [\d.]+ 100%/);
  await press("^Close tool$", PAPER);
  assert.deepEqual((await chartLines()).filter((name) => /^R:R/.test(name)), []);
  assert.deepEqual(page.errors, []);
});

test("replay paper: the chart's right-click menu and a price picked on the chart go to the paper account, and nothing a replaying chart does reaches the desk's order routes", { skip }, async () => {
  await openDesk();
  await sandboxPost("/api/oneclick/arm", { on: true });
  await run(2);
  await startReplay();
  const before = (await requestLog()).length;
  await typeInto(field("Order size"), "500");
  // a right-click opens the paper menu: the desk's own (breakout entry, alerts, 1-click) is not offered
  const box = await chartBox();
  await page.evaluate(
    (x, y, selector) => {
      document.querySelector(selector).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2 }));
    },
    box.left + 300,
    box.top + 120,
    CHART,
  );
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")), { what: "the chart's menu" });
  const menu = await text("[data-chart-menu]");
  assert.match(menu, /Replay Paper, never the exchange/);
  assert.match(menu, /Buy limit at/);
  assert.match(menu, /Sell limit at/);
  assert.match(menu, /Risk:reward long from/);
  assert.doesNotMatch(menu, /Breakout|Alert|1-click|Smart Maker/i);
  assert.equal(await page.evaluate(() => document.querySelector('[data-chart-menu] [data-menu-action="paper-stop"]').getAttribute("aria-disabled")), "true", "no position, no stop");
  await page.click(() => document.querySelector('[data-chart-menu] [data-menu-action="paper-buy-limit"]'));
  await page.waitFor(() => /BUY\s+limit/.test(document.querySelector("[data-replay-orders]")?.innerText ?? ""), { what: "the paper order from the menu" });
  assert.match(await text("[data-replay-note]"), /^Limit BUY [\d.]+ HYPE at [\d.]+: it fills when a bar trades through it$/);
  // the R:R tool from the menu
  await page.evaluate(
    (x, y, selector) => {
      document.querySelector(selector).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2 }));
    },
    box.left + 300,
    box.top + 120,
    CHART,
  );
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")));
  await page.click(() => document.querySelector('[data-chart-menu] [data-menu-action="paper-rr-short"]'));
  await page.waitFor(() => Boolean(document.querySelector("[data-replay-rr]")), { what: "the R:R tool" });
  assert.match(await text("[data-replay-rr-plan]"), /^SHORT /);
  await press("^Close tool$", PAPER);
  // a price picked on the chart fills the field that waits for it
  await page.click(() => document.querySelector('[data-replay-paper] input[aria-label="Stop price"]').closest("div").querySelector("button"));
  await page.waitFor((selector) => document.querySelector(selector)?.dataset.chartPick === "price", { args: [CHART], what: "the chart to wait for a price" });
  assert.match(await text("[data-replay-pick-hint]"), /Click the chart at the price for the field/);
  await clickChart(400, 90);
  await page.waitFor((selector) => !document.querySelector(selector)?.dataset.chartPick, { args: [CHART], what: "the pick to end" });
  const picked = Number(await page.evaluate(() => document.querySelector('input[aria-label="Stop price"]').value));
  assert.ok(picked > 0, `the clicked price is in the field (${picked})`);
  // the book's rule for a clicked price (a field of the desk that waits for one) is not used
  assert.equal(await page.evaluate(() => document.querySelector('main input[aria-label="Limit price"]') === document.activeElement), false);
  // a drawing is still a drawing on a replaying chart
  await press("Line/Ray$", "[data-chart-tools]");
  await clickChart(500, 70);
  await page.waitFor((selector) => Number(document.querySelector(selector)?.dataset.chartDrawings) >= 1, { args: [CHART], what: "the drawing" });
  const asked = (await requestLog()).slice(before);
  const live = asked.filter((r) => LIVE_ROUTES.test(r.path));
  assert.deepEqual(live, [], `a replaying chart sent nothing to the desk's order routes: ${JSON.stringify(live)}`);
  const s = await page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
  assert.equal(s.orders.length, 0, "no resting order on the desk");
  assert.equal(s.positions.length, 0, "no position on the desk");
  assert.equal(s.exec_log.length, 0, "nothing in the desk's execution log");
  assert.deepEqual(page.errors, []);
});

test("replay: where the desk recorded the market, the tape of the cursor's bar is read from the recording, and nowhere else", { skip }, async () => {
  await openDesk();
  // the simulated desk records from its first tick: a minute and a half of it (760 ticks of 125 ms) covers the newest bars, whatever second of the minute the page was opened at
  for (let left = 760; left > 0; left -= 100) await run(Math.min(100, left));
  await startReplay();
  assert.equal(await page.evaluate(() => document.querySelector("[data-replay-tape]")), null, "no tape where the desk did not record");
  assert.equal((await requestLog()).filter((r) => r.path === "/api/record/trades").length, 0, "and nothing was read");
  const data = await history();
  const last = data.closed - 1;
  assert.ok(data.market.recorded.intervals.some(([from, to]) => to > data.time[last] && from < data.time[last] + 60_000), "the recording covers the newest closed bar");
  const stamp = new Date(data.time[last - 1]).toISOString().slice(0, 16).replace("T", " ");
  await typeInto(field("Replay start, UTC"), stamp);
  await press("^Go$", BAR);
  assert.equal((await cursor()).at, last, "started on the bar before the newest");
  await press("^\\+1 bar$", BAR);
  assert.equal((await cursor()).at, last + 1);
  await page.waitFor(() => document.querySelectorAll("[data-replay-print]").length > 0, { what: "the prints of the bar" });
  const reads = (await requestLog()).filter((r) => r.path === "/api/record/trades");
  assert.ok(reads.length >= 1);
  assert.equal(reads.at(-1).method, "GET");
  const prints = await page.evaluate(() => [...document.querySelectorAll("[data-replay-print]")].map((p) => p.textContent.replace(/\s+/g, " ").trim()));
  const minute = new Date(data.time[last]).toISOString().slice(11, 16);
  assert.ok(prints.length >= 1 && prints.length <= 8, `${prints.length} prints`);
  for (const print of prints) assert.match(print, new RegExp(`^${minute}:\\d\\d [BS] [\\d.]+ at [\\d.]+$`), "a print of the cursor's bar: its time, its side, its size and its price");
  assert.match(await text("[data-replay-tape]"), /^Tape of this bar/i);
  assert.deepEqual(page.errors, []);
});

/** what is cut off or sticks out of the replay's own boxes, beyond what probeLayout finds */
const overflow = () =>
  page.evaluate(() => {
    const found = [];
    for (const selector of ["[data-replay-bar]", "[data-replay-paper]"]) {
      const element = document.querySelector(selector);
      if (!element) {
        found.push(`${selector} is not on the page`);
        continue;
      }
      element.scrollIntoView({ block: "nearest" });
      const box = element.getBoundingClientRect();
      if (element.scrollWidth > element.clientWidth + 1) found.push(`${selector} scrolls sideways: ${element.scrollWidth}px of content in ${element.clientWidth}px`);
      if (box.right > window.innerWidth + 1 || box.left < -1) found.push(`${selector} reaches past the window (${Math.round(box.left)}..${Math.round(box.right)})`);
      for (const child of element.querySelectorAll("button, input, label, span, th, td")) {
        if (child.closest("[data-replay-trades]")) continue;
        const r = child.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        if (r.right > box.right + 1.5 || r.left < box.left - 1.5) found.push(`${selector}: ${child.tagName.toLowerCase()} "${child.textContent.trim().slice(0, 24)}" sticks out by ${Math.round(Math.max(r.right - box.right, box.left - r.left))}px`);
      }
    }
    return found;
  });

async function layoutDefects(where) {
  const found = [];
  for (const [width, height] of [
    [1920, 1080],
    [1536, 864],
    [1280, 720],
  ]) {
    await page.viewport(width, height);
    await run(1);
    await sleep(150);
    for (const defect of await page.evaluate(probeLayout)) found.push(`${where} · ${width}x${height}: ${defect}`);
    for (const defect of await overflow()) found.push(`${where} · ${width}x${height}: ${defect}`);
  }
  await page.viewport(1920, 1080);
  await run(1);
  return found;
}

test("layout: the replay's controls and the paper panel leave no defect at 1920x1080, 1536x864 and 1280x720, with the R:R tool, trades and a refusal on show", { skip }, async () => {
  const defects = [];
  for (const layout of ["1", "2", "4"]) {
    await openDesk({ prefs: { "kerf.chart.layout": layout } });
    // the replay of the first chart (the switch is on the tools row with one chart, on the chart's header with several)
    if (layout === "1") await press("^Replay$", "[data-chart-tools]");
    else await press("^Replay$", '[data-chart-cell-header="0"]');
    await page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [PAPER], what: "the Replay Paper panel" });
    await page.waitFor(() => /bar \d+ of \d+/.test(document.querySelector("[data-replay-cursor]")?.innerText ?? ""), { what: "the bars of the replay" });
    await typeInto(field("Order size"), "1000");
    await typeInto(field("Stop price"), "1");
    await typeInto(field("Take-profit 1 price"), "1000");
    await typeInto(field("Take-profit 1 share"), "50");
    await press("^Market buy$", PAPER);
    await press("^\\+1 bar$", BAR);
    await press("^R:R long$", PAPER);
    // a refusal in words
    await press("^Limit buy$", PAPER);
    defects.push(...(await layoutDefects(`layout ${layout}`)));
    // a start being picked
    await press("^Pick bar$", BAR);
    defects.push(...(await layoutDefects(`layout ${layout} picking a bar`)));
    await escape();
    // the menu of the replaying chart opens at the bottom right of the chart and stays inside the window
    for (const [width, height] of [
      [1920, 1080],
      [1280, 720],
    ]) {
      await page.viewport(width, height);
      await run(1);
      const box = await chartBox();
      await page.evaluate(
        (x, y, selector) => {
          document.querySelector(selector).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2 }));
        },
        box.left + box.width - 90,
        box.top + box.height * 0.55,
        CHART,
      );
      await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")), { what: "the menu" });
      const inside = await page.evaluate(() => {
        const r = document.querySelector("[data-chart-menu]").getBoundingClientRect();
        return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
      });
      if (!inside) defects.push(`layout ${layout} · ${width}x${height}: the menu reaches past the window`);
      await escape();
      await page.waitFor(() => !document.querySelector("[data-chart-menu]"));
    }
    await page.viewport(1920, 1080);
  }
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  assert.deepEqual(page.errors, []);
});
