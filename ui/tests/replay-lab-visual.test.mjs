// The L2 Replay Lab block of SCRIPTS / BACKTEST in a real browser, on the sandbox's simulated core, at 1280x720 and 1920x1080: collapsed
// by default (nothing of it until it is opened), the recording (counted while it runs, kept when it stops, deleted after two clicks),
// the form of a replay, the progress, and the result card with its numbers, its curve, the markout bars, the fills and the three
// latencies side by side. Every stage is checked for layout. The sandbox is built into a folder of its own, so this file runs next to
// the other browser tests.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser, launch, pressBottomTab, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1280, 720],
  [1920, 1080],
];

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-l2lab-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1280, height: 720 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frames();
}

async function openDesk({ width, height }) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.evaluate(() => localStorage.clear()).catch(() => {});
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(2);
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="switch"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test((b.getAttribute("aria-label") || b.textContent).trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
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
const sandboxRequests = (prefix) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith(p)), prefix);
const exists = (selector) => page.evaluate((s) => document.querySelector(s) !== null, selector);
const count = (selector) => page.evaluate((s) => document.querySelectorAll(s).length, selector);
const clip = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim().toLowerCase() ?? null, selector);
const layout = (what) => page.evaluate(probeLayout).then((defects) => assert.deepEqual(defects, [], what));

async function typeInto(selector, text) {
  const found = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${selector}`);
  await page.cdp("Input.insertText", { text });
  await frames();
}

/** The toasts sit over the bottom right corner for a few seconds: a click on one dismisses it, so they are cleared before a button under them is pressed. */
async function clearToasts() {
  await page.evaluate(() => document.querySelectorAll('[role="status"] > div').forEach((toast) => toast.click()));
  await frames();
}

async function openBacktest() {
  await bottomTab("^Scripts$");
  await page.waitFor(() => document.querySelectorAll("[data-library-item]").length > 0, { what: "the library: the engine compiled and answered" });
  await press("^Backtest$", "[data-script-side]");
  await page.waitFor(() => document.querySelector("[data-replay-lab]") !== null, { what: "the lab's block" });
  await frames();
}

for (const [width, height] of VIEWPORTS) {
  test(`at ${width}x${height} the L2 Replay Lab: collapsed at first, a recording counted and kept, a replay with its result and the three latencies side by side`, { skip }, async () => {
    await openDesk({ width, height });
    await openBacktest();
    // collapsed by default: nothing of it until it is asked for, and nothing asked of the core
    assert.equal(await page.evaluate(() => document.querySelector("[data-replay-lab-toggle]").getAttribute("aria-expanded")), "false");
    assert.equal(await exists("[data-replay-lab-body]"), false);
    assert.equal((await sandboxRequests("/api/l2/")).length, 0, "the folder is read when the block opens, not before");
    // the honest caveat sits in the header, closed or open: an L2 approximation, not L3 FIFO matching, with the longer tooltip
    assert.equal(await clip('[data-testid="l2lab-model-note"]'), "l2 approximation - not l3 fifo matching");
    assert.match(await page.evaluate(() => document.querySelector('[data-testid="l2lab-model-note"]').title), /not FIFO matching/);
    await layout("collapsed");
    await page.click(() => document.querySelector("[data-replay-lab-toggle]"));
    await frames();
    await page.waitFor(() => document.querySelector("[data-l2-recordings] [data-l2-recording]") !== null, { what: "the folder's recordings" });
    assert.equal(await page.evaluate(() => document.querySelector("[data-replay-lab-toggle]").getAttribute("aria-expanded")), "true");
    // the folder of the sandbox: one whole recording, chosen for the replay, and the caps the core states
    assert.equal(await count("[data-l2-recording]"), 1);
    assert.equal(await page.evaluate(() => document.querySelector("[data-l2-recording]").dataset.chosen), "true");
    assert.match(await clip("[data-l2-recording]"), /^btc \d\d\.\d\d \d\d:\d\d \| 30:00 \| \d+ kb \| delete \| 13,320 books · 5,580 trades · simulated$/);
    assert.match(await clip("[data-l2-caps]"), /^every book update and trade, not one a second\. ends by itself at the minutes set \(up to 240\)/);
    await layout("open, nothing recorded");

    // a recording: the minutes are checked, counted while it runs, and the file is in the list when it stops
    await typeInto('[data-l2-field="minutes"]', "0");
    await press("^Record L2$", "[data-l2-record]");
    await page.waitFor(() => /a recording is 1 to 240 minutes/.test(document.body.innerText), { what: "the core's refusal" });
    await clearToasts();
    await typeInto('[data-l2-field="minutes"]', "5");
    // one press is one order: a button takes the next press 0.4 s after its answer
    await sleep(450);
    await press("^Record L2$", "[data-l2-record]");
    await page.waitFor(() => document.querySelector("[data-l2-live]") !== null, { what: "the live counters" });
    await run(80);
    await page.waitFor(() => /[1-9]\d* books/.test(document.querySelector("[data-l2-live]")?.innerText ?? ""), { what: "books counted" });
    assert.equal(await count("[data-l2-recording]"), 2, "the file being written is listed");
    assert.match(await clip("[data-l2-recordings]"), /recording/);
    await layout("recording");
    await press("^Stop$", "[data-l2-record]");
    await page.waitFor(() => document.querySelector("[data-l2-live]") === null, { what: "the recording stopped" });
    assert.equal(await count("[data-l2-recording]"), 2, "kept");
    // a file is deleted after two clicks, and the one being replayed is the chosen one
    const names = await page.evaluate(() => [...document.querySelectorAll("[data-l2-recording]")].map((row) => row.dataset.l2Recording));
    const fresh = names.find((name) => !name.startsWith("BTC-mainnet-2")) ?? names[1];
    await press("^Delete$", `[data-l2-recording="${fresh}"]`);
    assert.equal((await sandboxRequests("/api/l2/recordings/delete")).length, 0, "the first click only asks");
    await press("^Sure\\?$", `[data-l2-recording="${fresh}"]`);
    await page.waitFor(() => document.querySelectorAll("[data-l2-recording]").length === 1, { what: "the recording deleted" });
    assert.equal((await sandboxRequests("/api/l2/recordings/delete")).length, 1);

    // a replay: the settings, the three latencies compared, the progress and the result card
    await typeInto('[data-l2-field="size"]', "150");
    await press("^Both$", "[data-l2-form]");
    await press("^Compare 0 / 50 / 200 ms$", "[data-l2-form]");
    await layout("the form");
    await press("^Run replay$", "[data-l2-form]");
    await page.waitFor(() => document.querySelector("[data-replay-result]") !== null, { what: "the result", timeout: 20_000 });
    const started = (await sandboxRequests("/api/l2/replay/start")).at(-1);
    assert.equal(started.ok, true);
    assert.equal(started.body.compare_latency, true);
    assert.equal(started.body.params.size_usd, 150);
    assert.equal(started.body.params.side, "both");
    assert.equal(await count("[data-replay-metrics] [data-l2-metric]"), 9);
    assert.equal(await count("[data-compare-row]"), 3);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-compare-row]")].map((row) => row.dataset.compareRow)), ["0", "50", "200"]);
    assert.equal(await count("[data-replay-curve]"), 1);
    assert.equal(await count("[data-markout]"), 2);
    // next to the markout bars: the default queue (PROP.) estimates the place in the queue, so the note says the adverse selection may be higher (v1.1.4:
    // the upper-bound sentence is only for PESS.; v114-replay-lab-visual.test.mjs runs all three)
    assert.equal(await count('[data-testid="l2lab-markout-note"]'), 1);
    assert.equal(await clip('[data-testid="l2lab-markout-note"]'), "queue-position estimate (prop/opt): l2 approximation — actual adverse selection may be higher than shown");
    assert.match(await page.evaluate(() => document.querySelector('[data-testid="l2lab-markout-note"]').title), /real adverse selection may be higher than shown/);
    assert.equal(await exists('[data-replay-markout] [data-testid="l2lab-markout-note"]'), true, "the note is part of the markout block");
    assert.ok((await count("[data-replay-fills] tbody tr")) >= 1 && (await count("[data-replay-fills] tbody tr")) <= 8, "the first fills");
    assert.match(await clip("[data-replay-subject]"), /^btc · .* · smart maker · both sides · \$150 · 0 ms$/);
    assert.match(await clip("[data-replay-queue]"), /through the queue/);
    await layout("the result, 0 ms");
    // a click on a row of the comparison shows that run
    await page.click(() => document.querySelector('[data-compare-row="200"]'));
    await frames();
    assert.match(await clip("[data-replay-subject]"), /· 200 ms$/);
    await layout("the result, 200 ms");
    assert.deepEqual(page.errors, []);
  });
}
