// The SCRIPTS tab, the scripts on a chart and the strategies, in a real browser on the desk's
// simulated core (the engine is the desk's own, compiled to WebAssembly in the page): the library,
// the editor and its errors, a run and its inputs, saving, importing and exporting, a script drawn
// on a chart with its legend, a backtest, the strategy dialog and the header chip, and that none of
// it overflows at 1920x1080, 1536x864 and 1280x720.
// The sandbox is built into a folder of its own, so this file runs next to the other browser tests.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser, launch, pressBottomTab, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];

let out;
let files;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-scripts-sandbox-"));
  files = mkdtempSync(path.join(os.tmpdir(), "kerf-scripts-files-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1920, height: 1080 });
  // ?live=1 makes the simulated core say it is in LIVE mode (the strategies' chip and dialog change with it)
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      let sandbox;
      Object.defineProperty(window, "__KERF_SANDBOX__", {
        configurable: true,
        get: () => sandbox,
        set: (value) => {
          sandbox = value;
          const live = new URLSearchParams(location.search).get("live") === "1";
          value.mangle = (message) => (live && message.t === "hello" ? { ...message, exec_mode: "live" } : message);
        },
      });
    })();`,
  });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
  if (files) rmSync(files, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function openDesk({ width = 1920, height = 1080, keep = false, live = false } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  if (!keep) await page.evaluate(() => localStorage.clear()).catch(() => {});
  await page.goto(`${server.url}/?seed=42&frozen=1${live ? "&live=1" : ""}`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
}

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frames();
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "") => {
  await page.click(findButton, pattern, scope);
  await frames();
};
// a tab of the bottom panel is in the strip or, in a font or a window that needs more room, in its More menu
const bottomTab = async (pattern) => {
  await pressBottomTab(page, findButton, pattern);
  await frames();
};
const clickSelector = async (selector) => {
  await page.click((sel) => document.querySelector(sel), selector);
  await frames();
};
const text = () => page.evaluate(() => document.body.innerText);
const count = (selector) => page.evaluate((s) => document.querySelectorAll(s).length, selector);
const exists = async (selector) => (await count(selector)) > 0;
const requests = (prefix) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith(p)).map((r) => ({ path: r.path, body: r.body, ok: r.ok, error: r.error })), prefix);
const post = (route, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), route, body);

/** Sets a field the way typing does: React hears the input. */
async function setValue(selector, value) {
  const found = await page.evaluate(
    (sel, v) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    selector,
    value,
  );
  assert.ok(found, `no field ${selector}`);
  await frames();
}

/** Toasts sit over the bottom right corner of the page: a click on a button under one would hit the toast. */
async function clearToasts() {
  await page.evaluate(() => document.querySelectorAll('[role="status"] > div').forEach((toast) => toast.click()));
  await frames();
}

const editorText = () => page.evaluate(() => document.querySelector('[data-script-editor] textarea').value);

async function openScripts() {
  await bottomTab("^Scripts$");
  await page.waitFor(() => document.querySelectorAll("[data-library-item]").length === 18, { what: "the library: the engine compiled and answered" });
  await frames();
}

/** Opens a library script; text that was changed since it was loaded asks for a second click. */
async function loadFromLibrary(id) {
  await clickSelector(`[data-library-item="${id}"]`);
  if (await exists("[data-library-warning]")) await clickSelector(`[data-library-item="${id}"]`);
}

async function chartsOn() {
  await press("^Smart Maker");
  await press("^Candles$");
  await page.waitFor(() => document.querySelectorAll("[data-chart-market] canvas").length > 0 && document.querySelector("[data-chart-readout]") !== null, { what: "the chart" });
}

async function defects(label) {
  return (await page.evaluate(probeLayout)).map((defect) => `${label}: ${defect}`);
}

/** The probe over a dialog alone: what lies under its backdrop is not a control the user can reach. */
async function defectsOfDialog(label) {
  await page.evaluate(() => (document.getElementById("root").style.visibility = "hidden"));
  const found = await defects(label);
  await page.evaluate(() => (document.getElementById("root").style.visibility = ""));
  return found;
}

/** Types the three limits of a strategy into the dialog. */
async function typeLimits(notional, trades, kill) {
  for (const [label, value] of [["Max notional", notional], ["Trades / hour", trades], ["Kill at loss", kill]]) {
    await page.evaluate(
      (l, v) => {
        const field = [...document.querySelectorAll("[data-strategy-dialog] label")].find((el) => el.textContent.includes(l)).querySelector("input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, v);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      },
      label,
      value,
    );
  }
  await frames();
}

for (const [width, height] of VIEWPORTS) {
  test(`the SCRIPTS tab at ${width}x${height}: library, editor, a run, the reference, a backtest and the strategies stay inside their boxes`, { skip }, async () => {
    await openDesk({ width, height });
    await openScripts();
    assert.equal(await count("[data-library-item]"), 18);
    assert.match(await text(), /my scripts/i);
    const found = [...(await defects("empty tab"))];
    // an indicator: loaded, run, its inputs and what it draws
    await loadFromLibrary("rsi");
    assert.match(await editorText(), /^\/\/ RSI/);
    await press("^Run$");
    await page.waitFor(() => document.querySelector("[data-script-status]")?.innerText.includes("bars"), { what: "the run's status" });
    const status = await page.evaluate(() => document.querySelector("[data-script-status]").innerText);
    assert.match(status, /500 bars/);
    assert.match(status, /ops \d[\d,]*\/\d[\d,]*/);
    assert.match(status, /fees taker 4\.5 \+ builder 0\.5 bps/);
    const sent = (await requests("/api/script/run")).pop();
    assert.deepEqual([sent.body.coin, sent.body.interval, sent.ok], ["HYPE", "1m", true], "the run is on the market of the chart");
    assert.ok(await exists("[data-script-inputs]"));
    assert.match(await page.evaluate(() => document.querySelector("[data-script-inputs]").innerText), /length[\s\S]*upper[\s\S]*lower/);
    found.push(...(await defects("a run")));
    // an input changed runs the script again
    await page.evaluate(() => {
      const field = [...document.querySelectorAll("[data-script-inputs] label")].find((el) => el.textContent.trim().startsWith("length")).querySelector("input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "7");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/script/run").length >= 2, { what: "a second run" });
    assert.equal((await requests("/api/script/run")).pop().body.inputs.length, 7);
    // the language's names
    await press("^Reference$");
    assert.ok((await count("[data-script-reference] button")) > 60);
    await page.click(() => [...document.querySelectorAll("[data-script-reference] button")].find((b) => b.textContent === "sma"));
    assert.match(await editorText(), /sma\(/, "a click inserts the name at the cursor");
    found.push(...(await defects("the reference")));
    // a strategy script: a backtest
    await loadFromLibrary("ema_cross");
    await press("^Backtest$");
    await press("^Run backtest");
    await page.waitFor(() => document.querySelector("[data-backtest-metrics]") !== null, { what: "the backtest's numbers" });
    assert.equal(await count("[data-backtest-metrics] [data-metric]"), 13);
    const net = await page.evaluate(() => document.querySelector('[data-metric="net"]').innerText);
    assert.match(net, /net pnl\s+[+-]\$/i);
    assert.ok(await exists("[data-backtest-curves] canvas"), "the equity and the drawdown are drawn");
    found.push(...(await defects("a backtest")));
    // the strategies
    await press("^Strategies$", "[data-script-side]");
    assert.match(await text(), /0 of 4 running/);
    found.push(...(await defects("strategies")));
    await press("^Run as strategy");
    await page.waitFor(() => document.querySelector("[data-strategy-dialog]") !== null, { what: "the strategy dialog" });
    assert.equal(await page.evaluate(() => document.querySelector("[data-strategy-start]").disabled), true, "no start without the three limits");
    found.push(...(await defectsOfDialog("the strategy dialog")));
    await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitFor(() => document.querySelector("[data-strategy-dialog]") === null, { what: "the dialog to close" });
    assert.deepEqual(found, [], found.join("\n"));
    assert.deepEqual(page.errors, [], "no console error");
  });
}

test("an error shows where it is: the line is marked and `line:col message` stands under the editor", { skip }, async () => {
  await openDesk();
  await openScripts();
  await setValue("[data-script-editor] textarea", 'input n = 3\nlet a = sma(close, n)\nplot_line("a", clsoe)\n');
  await press("^Run$");
  await page.waitFor(() => document.querySelector("[data-script-error]") !== null, { what: "the error line" });
  const error = await page.evaluate(() => document.querySelector("[data-script-error]").innerText.trim());
  assert.match(error, /^3:\d+ .*clsoe/);
  assert.ok(await exists("[data-error-line-bar]"), "the error's line is highlighted");
  const bar = await page.evaluate(() => {
    const box = document.querySelector("[data-error-line-bar]").getBoundingClientRect();
    const area = document.querySelector("[data-script-editor] textarea").getBoundingClientRect();
    return { top: box.top - area.top, height: box.height };
  });
  assert.equal(bar.height, 16);
  assert.equal(bar.top, 6 + 2 * 16, "the third line");
  // Ctrl+Enter runs
  const before = (await requests("/api/script/run")).length;
  await setValue("[data-script-editor] textarea", 'plot_line("a", close)\n');
  await page.evaluate(() => document.querySelector("[data-script-editor] textarea").focus());
  await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
  await page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/script/run").length > n, { args: [before], what: "a run by Ctrl+Enter" });
  await page.waitFor(() => document.querySelector("[data-script-error]") === null, { what: "the error to go with a script that runs" });
  assert.deepEqual(page.errors, []);
});

test("save, import, export and delete: the desk's names, the schema line, and the refusals as they are", { skip }, async () => {
  await openDesk();
  await openScripts();
  await loadFromLibrary("rsi");
  // a name the desk refuses is refused in its words
  await press("^Save$");
  await setValue('input[aria-label="Name of the script"]', "a/b");
  await press("^Save as");
  await page.waitFor(() => /1-48 letters, digits, spaces, - or _/.test(document.querySelector("[data-script-toolbar]").innerText), { what: "the refusal" });
  await setValue('input[aria-label="Name of the script"]', "My RSI");
  await press("^Save as");
  await page.waitFor(() => document.querySelector('[data-saved-item="My RSI"]') !== null, { what: "the saved script in the list" });
  assert.match(await text(), /Script My RSI saved/);
  assert.equal((await requests("/api/scripts/save")).pop().body.name, "My RSI");
  // export: a file named after the script, the schema line first
  await page.evaluate(() => {
    window.__BLOBS__ = [];
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => (window.__BLOBS__.push(blob), create(blob));
    window.__DOWNLOADS__ = [];
    HTMLAnchorElement.prototype.click = function () {
      window.__DOWNLOADS__.push(this.download);
    };
  });
  await press("^Export$");
  assert.deepEqual(await page.evaluate(() => window.__DOWNLOADS__), ["My RSI.kerf"]);
  const exported = await page.evaluate(() => window.__BLOBS__[0].text());
  assert.ok(exported.startsWith("// schema_version: 1\n// RSI"), exported.slice(0, 60));
  // import: a file of a newer schema is refused with the desk's words; one of this schema opens in the editor without its line
  const newer = path.join(files, "newer.kerf");
  const good = path.join(files, "Imported One.kerf");
  writeFileSync(newer, '// schema_version: 2\nplot_line("f", 1)\n');
  writeFileSync(good, '// schema_version: 1\nplot_line("g", close)\n');
  const pick = async (file) => {
    const { root } = await page.cdp("DOM.getDocument");
    const { nodeId } = await page.cdp("DOM.querySelector", { nodeId: root.nodeId, selector: "[data-script-import]" });
    await page.cdp("DOM.setFileInputFiles", { files: [file], nodeId });
    await sleep(300);
    await frames();
  };
  await pick(newer);
  assert.match(await text(), /this file is of schema 2; this desk reads up to 1/);
  assert.notEqual(await editorText(), 'plot_line("f", 1)\n', "the refused file did not replace the script");
  await pick(good);
  assert.equal(await editorText(), 'plot_line("g", close)\n');
  // delete: two clicks
  await clickSelector('[data-saved-item="My RSI"]');
  assert.ok(await exists("[data-library-warning]"), "the imported text is not saved: the first click asks");
  await clickSelector('[data-saved-item="My RSI"]');
  assert.match(await editorText(), /^\/\/ RSI/);
  await press("^Delete$");
  await press("^Delete it\\?");
  await page.waitFor(() => document.querySelector('[data-saved-item="My RSI"]') === null, { what: "the script to go" });
  assert.deepEqual((await requests("/api/scripts/remove")).map((r) => r.body.name), ["My RSI"]);
  assert.deepEqual(page.errors, []);
});

for (const [width, height] of VIEWPORTS) {
  test(`a script on a chart at ${width}x${height}: drawn on the chart, in a pane of its own, with its legend, run again once per closed bar, remembered`, { skip }, async () => {
    await openDesk({ width, height });
    await chartsOn();
    await openScripts();
    const found = [];
    const heightOf = () => page.evaluate(() => document.querySelector("[data-chart-market]").offsetHeight);
    const plain = await heightOf();
    // an indicator with a pane of its own
    await loadFromLibrary("rsi");
    await press("^Add to chart");
    await page.waitFor(() => document.querySelector("[data-script-chip]") !== null && document.querySelector('[data-chart-market]').dataset.scriptSeries === "3", { what: "the script on the chart" });
    const chip = await page.evaluate(() => document.querySelector("[data-script-chip]").innerText);
    assert.match(chip, /RSI/);
    // v1.2.0: the chart of the page is exactly as tall as its room (the candles take the height the old fixed box left unused), so the pane of 65 px
    // comes out of the candles; only a room too small for the candles (150 px) and the pane together makes the box taller, and its panel scrolls
    const fitted = Math.max(plain, 150 + 65);
    assert.equal(await heightOf(), fitted, "a pane under the candles, out of the chart's own room");
    await page.waitFor(() => document.querySelector('[data-chart-pane^="script:"]') !== null, { what: "the pane's label" });
    const pane = await page.evaluate(() => {
      const chart = document.querySelector("[data-chart-market]").getBoundingClientRect();
      const label = document.querySelector('[data-chart-pane^="script:"]').getBoundingClientRect();
      return { fromTop: Math.round(label.top - chart.top), fromBottom: Math.round(chart.bottom - label.top) };
    });
    assert.ok(pane.fromTop >= 100, `the candles keep their room over the pane: ${JSON.stringify(pane)}`);
    assert.ok(pane.fromBottom >= 65 && pane.fromBottom <= 65 + 40, `the pane is the 65 px over the time axis: ${JSON.stringify(pane)}`);
    assert.match(await page.evaluate(() => document.querySelector('[data-chart-pane^="script:"]').innerText), /RSI\s+RSI\s+\+?[\d.]+/, "its name and its value at the candle");
    let runs = await requests("/api/script/run");
    assert.equal(runs.length >= 1, true);
    assert.deepEqual([runs.at(-1).body.coin, runs.at(-1).body.interval, runs.at(-1).body.bars], ["HYPE", "1m", 500]);
    found.push(...(await defects("an RSI pane")));
    // a script on the price chart: bands and lines on the candles, its alert as a notice
    await loadFromLibrary("bollinger");
    await press("^Add to chart");
    await page.waitFor(() => document.querySelectorAll("[data-script-chip]").length === 2 && document.querySelector('[data-chart-market]').dataset.scriptSeries === "6", { what: "the bands" });
    assert.equal(await heightOf(), fitted, "the price chart takes no pane");
    assert.match(await page.evaluate(() => document.querySelector("[data-chart-readout]").innerText), /Basis/);
    found.push(...(await defects("two scripts")));
    // hide, edit, remove
    await page.click(() => [...document.querySelectorAll("[data-script-chip]")].find((c) => c.innerText.includes("Bollinger")).querySelector("button"));
    await page.waitFor(() => document.querySelector('[data-chart-market]').dataset.scriptSeries === "3", { what: "the hidden script to go from the chart" });
    assert.match(await page.evaluate(() => document.querySelector("[data-script-chip]:nth-child(2)").innerText), /show/);
    await page.click(() => [...document.querySelectorAll("[data-script-chip]")].find((c) => c.innerText.includes("Bollinger")).querySelector("button"));
    await page.waitFor(() => document.querySelector('[data-chart-market]').dataset.scriptSeries === "6", { what: "the shown script back" });
    // once per closed bar, never on a tick: early in a bar the simulated clock moves a few seconds and nothing runs
    await page.evaluate(() => window.__KERF_SANDBOX__.run(Math.ceil((60_000 - (window.__KERF_SANDBOX__.desk().now % 60_000) + 1_000) / 125)));
    await sleep(2800);
    const before = (await requests("/api/script/run")).length;
    await run(40);
    await sleep(2500);
    assert.equal((await requests("/api/script/run")).length, before, "a few ticks of the same bar run nothing");
    await run(Math.ceil(60_000 / 125));
    await page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/script/run").length >= n, { args: [before + 2], timeout: 8000, what: "both scripts to run again for the bar that closed" });
    // remembered: the page opens again with its scripts
    await page.goto(`${server.url}/?seed=42&frozen=1`);
    await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk" });
    await press("^Smart Maker");
    await press("^Candles$");
    await page.waitFor(() => document.querySelectorAll("[data-script-chip]").length === 2, { what: "the scripts on the chart again" });
    await page.click(() => document.querySelector("[data-script-chip] button[aria-label^='Remove']"));
    await page.waitFor(() => document.querySelectorAll("[data-script-chip]").length === 1, { what: "a script removed" });
    assert.deepEqual(found, [], found.join("\n"));
    assert.deepEqual(page.errors, [], "no console error");
  });
}

test("a script's alert raises one notice for the bar that closed, and not again for the same bar", { skip }, async () => {
  await openDesk();
  await chartsOn();
  await openScripts();
  await setValue("[data-script-editor] textarea", 'alert("price is above zero", close > 0)\nplot_line("c", close)\n');
  await press("^Add to chart");
  await page.waitFor(() => /price is above zero/.test(document.body.innerText), { what: "the notice" });
  const first = await page.evaluate(() => [...document.body.innerText.matchAll(/price is above zero/g)].length);
  assert.equal(first, 1);
  assert.match(await text(), /script alert/i);
  await run(Math.ceil(60_000 / 125));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/script/run").length >= 2, { timeout: 8000, what: "the run after the bar closed" });
  await sleep(500);
  const both = await page.evaluate(() => [...document.body.innerText.matchAll(/price is above zero/g)].length);
  assert.equal(both, 2, "one notice for each bar that closed, none twice");
  assert.deepEqual(page.errors, []);
});

test("a backtest's trades are drawn on the chart when asked: arrows for the entries, circles for the exits", { skip }, async () => {
  await openDesk();
  await chartsOn();
  await openScripts();
  await loadFromLibrary("ema_cross");
  await press("^Backtest$", "[data-script-side]");
  await setValue("[data-backtest] input", "1000");
  await press("^Run backtest");
  await page.waitFor(() => document.querySelector("[data-backtest-metrics]") !== null, { what: "the numbers" });
  const trades = Number(await page.evaluate(() => document.querySelector('[data-metric="trades"]').innerText.replace(/\D+/g, "")));
  assert.ok(trades > 0, `${trades} trades`);
  assert.equal(await page.evaluate(() => document.querySelector("[data-chart-market]").dataset.scriptMarkers), "0");
  await press("^On$", "[data-backtest]");
  await page.waitFor(() => Number(document.querySelector("[data-chart-market]").dataset.scriptMarkers) > 0, { what: "the trades on the chart" });
  await press("^Off$", "[data-backtest]");
  await page.waitFor(() => document.querySelector("[data-chart-market]").dataset.scriptMarkers === "0", { what: "the trades to go" });
  assert.match(await page.evaluate(() => document.querySelector("[data-backtest-trades]").innerText), /long|short/i);
  assert.deepEqual(page.errors, []);
});

test("a strategy: the dialog starts it only with the three limits, the chip counts it, it acts on a closed bar and stops", { skip }, async () => {
  await openDesk({ width: 1280, height: 720 });
  await chartsOn();
  await openScripts();
  await setValue("[data-script-editor] textarea", 'enter_long(close > 0)\nexit_long(close < 0)\n');
  await press("^Run$");
  await page.waitFor(() => document.querySelector("[data-script-status]")?.innerText.includes("bars"), { what: "the run" });
  await press("^Run as strategy");
  await page.waitFor(() => document.querySelector("[data-strategy-dialog]") !== null, { what: "the dialog" });
  const dialog = await page.evaluate(() => document.querySelector("[data-strategy-dialog]").innerText);
  assert.match(dialog, /evaluated once per closed bar/);
  assert.match(dialog, /never holds more than the max notional/);
  assert.match(dialog, /sandbox: the strategy trades on the simulated market/i);
  await typeLimits("500", "6", "");
  assert.equal(await page.evaluate(() => document.querySelector("[data-strategy-start]").disabled), true, "two limits are not three");
  await typeLimits("500", "6", "40");
  assert.equal(await page.evaluate(() => document.querySelector("[data-strategy-start]").disabled), false);
  assert.equal(await exists("[data-strategies-chip]"), false);
  await clickSelector("[data-strategy-start]");
  await page.waitFor(() => document.querySelector("[data-strategies-chip]") !== null, { what: "the chip" });
  // the long word while the bar has room for it, the short one (1 STRAT) when the font in use needs the room: the chip counts the strategy either way
  assert.match(await page.evaluate(() => document.querySelector("[data-strategies-chip]").innerText.trim()), /^1 STRAT(EGY)?$/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-strategies-chip]").dataset.live), "0");
  const start = (await requests("/api/script/strategy/start")).pop();
  assert.deepEqual(start.body.limits, { max_notional_usd: 500, max_trades_per_hour: 6, kill_on_drawdown_usd: 40 });
  assert.equal(start.ok, true);
  assert.match(await page.evaluate(() => document.querySelector("[data-strategy]").innerText), /RUNNING[\s\S]*HYPE 1m/);
  assert.deepEqual(await defects("a strategy runs"), []);
  // a bar closes: the strategy acts through the simulated engines
  await run(Math.ceil(70_000 / 125));
  await page.waitFor(() => /enter_long/.test(document.querySelector("[data-strategy]")?.innerText ?? ""), { timeout: 10_000, what: "its action" });
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().inspect().fills > 0, { what: "a fill of the paper engine" });
  // the chip opens the tab on the strategies, from another tab of the bottom panel
  await bottomTab("^Alerts");
  await clickSelector("[data-strategies-chip]");
  await page.waitFor(() => document.querySelector("[data-strategies]") !== null, { what: "the strategies" });
  // stop and flatten: two clicks
  await clearToasts();
  await press("^Stop & flatten");
  await press("^Flatten it\\?");
  await page.waitFor(() => document.querySelector('[data-strategy] [data-strategy-status]')?.innerText === "STOPPED", { what: "the strategy to stop" });
  await page.waitFor(() => document.querySelector("[data-strategies-chip]") === null, { what: "the chip to go" });
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.desk().state().positions.filter((p) => Number(p.szi) !== 0).length), 0);
  assert.deepEqual(page.errors, []);
});

test("on a LIVE desk the dialog says the strategy places real orders and the header chip is amber", { skip }, async () => {
  await openDesk({ width: 1536, height: 864, live: true });
  await openScripts();
  await setValue("[data-script-editor] textarea", 'enter_long(close > 0)\n');
  await press("^Run$");
  await page.waitFor(() => document.querySelector("[data-script-status]")?.innerText.includes("bars"), { what: "the run" });
  await press("^Run as strategy");
  await page.waitFor(() => document.querySelector("[data-strategy-dialog]") !== null, { what: "the dialog" });
  assert.match(await page.evaluate(() => document.querySelector("[data-strategy-warning]").innerText), /The desk is LIVE: this strategy places real orders/);
  assert.match(await page.evaluate(() => document.querySelector("[data-strategy-start]").innerText), /places real orders/i);
  await typeLimits("100", "2", "5");
  await clickSelector("[data-strategy-start]");
  await page.waitFor(() => document.querySelector("[data-strategies-chip]") !== null, { what: "the chip" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-strategies-chip]").dataset.live), "1");
  assert.match(await page.evaluate(() => document.querySelector("[data-strategies-chip]").className), /text-amber/);
  assert.match(await page.evaluate(() => document.querySelector("[data-strategies-chip]").title), /LIVE: these place real orders/);
  assert.deepEqual(await defects("a LIVE chip"), []);
  assert.deepEqual(page.errors, []);
});
