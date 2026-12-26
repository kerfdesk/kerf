// v1.1.4, the L2 Replay Lab in a real browser on the sandbox's simulated core, at 1280x720 and 1920x1080: the note under the markout bars
// belongs to the queue model the RESULT ran with (PROP/OPT: "may be higher than shown"; only PESS.: "upper bound"), a result whose
// settings were changed after its run says STALE (amber, at the top, with the settings it was run with) until the setting is put back or
// the replay run again, the Anti-snipe switch off reads 0 shield retreats and a toggle afterwards makes that result STALE, and
// `Size filled` carries its footnote. Nothing clipped; the nine metric headers stay whole.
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

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1280, 720],
  [1920, 1080],
];

const STALE = "STALE: settings changed (re-run to update)";
const UPPER = "Fill-through model: adverse selection shown is an upper bound";
const ESTIMATE = "Queue-position estimate (PROP/OPT): L2 approximation — actual adverse selection may be higher than shown";
const FILL_NOTE = "Size filled: partial fills follow the tape at the order's price; a print or book move through the price fills no more than the size that came through, an L2 estimate, not L3 precision";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-l2lab114-sandbox-"));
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
const exists = (selector) => page.evaluate((s) => document.querySelector(s) !== null, selector);
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim() ?? null, selector);
const layout = (what) => page.evaluate(probeLayout).then((defects) => assert.deepEqual(defects, [], what));

async function typeInto(selector, value) {
  const found = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${selector}`);
  await page.cdp("Input.insertText", { text: value });
  await frames();
}

async function clearToasts() {
  await page.evaluate(() => document.querySelectorAll('[role="status"] > div').forEach((toast) => toast.click()));
  await frames();
}

async function openLab() {
  await bottomTab("^Scripts$");
  await page.waitFor(() => document.querySelectorAll("[data-library-item]").length > 0, { what: "the library: the engine compiled and answered" });
  await press("^Backtest$", "[data-script-side]");
  await page.waitFor(() => document.querySelector("[data-replay-lab]") !== null, { what: "the lab's block" });
  await page.click(() => document.querySelector("[data-replay-lab-toggle]"));
  await frames();
  await page.waitFor(() => document.querySelector("[data-l2-recordings] [data-l2-recording]") !== null, { what: "the folder's recordings" });
}

/** Runs the replay with the form as it is, and waits for the new result (the old one is gone while it runs). */
async function runReplay() {
  await clearToasts();
  await press("^Run replay$", "[data-l2-form]");
  await page.waitFor(() => document.querySelector("[data-replay-result]") !== null && document.querySelector("[data-l2-progress]") === null, { what: "the result", timeout: 20_000 });
  await frames();
}

const retreats = async () => Number(/(\d+) shield retreats/.exec((await text("[data-replay-queue]")) ?? "")?.[1] ?? NaN);
const badge = () => text('[data-testid="l2lab-stale"]');
const markoutNote = () => text('[data-testid="l2lab-markout-note"]');
const runWith = () => text('[data-testid="l2lab-runwith"]');
const setModel = (label) => press(`^${label}\\.$`, "[data-l2-form]");
const switchShield = () => press("^Anti-snipe shield$", "[data-l2-form]");

async function headersWhole() {
  const heads = await page.evaluate(() => [...document.querySelectorAll("[data-replay-metrics] [data-l2-metric-title]")].map((el) => [el.textContent.trim(), el.scrollWidth <= el.clientWidth + 0.5]));
  assert.equal(heads.length, 9, "the nine metrics");
  assert.deepEqual(
    heads.map(([name]) => name),
    ["Fills", "Orders filled", "Size filled", "Net P&L", "Fees", "Max drawdown", "Requotes", "Post-only rejects", "Lost cancel races"],
  );
  assert.deepEqual(heads.filter(([, whole]) => !whole), [], "every metric header is whole");
}

for (const [width, height] of VIEWPORTS) {
  test(`at ${width}x${height} the note follows the model of the result, a changed setting makes it STALE, the shield off reads 0 retreats, Size filled has its footnote`, { skip }, async () => {
    await openDesk({ width, height });
    await openLab();

    // 1: PROP. (the default): the estimate sentence, not the upper-bound one; no badge; the settings it was run with
    await runReplay();
    assert.equal(await exists("[data-compare-row]"), false, "a single run");
    assert.equal(await markoutNote(), ESTIMATE);
    assert.equal(await page.evaluate(() => document.querySelector('[data-testid="l2lab-markout-note"]').dataset.queueModel), "PROP");
    assert.ok(!/upper bound/.test(await page.evaluate(() => document.querySelector("[data-replay-result]").innerText)), "no upper-bound sentence for PROP.");
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false, "a fresh result has no badge");
    assert.equal(await runWith(), "run with: QUEUE PROP · Anti-snipe ON · LATENCY 50 ms · SIZE $100 · OFFSET 0 · FEE STD · buy");
    assert.ok((await retreats()) > 0, "the shield on steps back");
    // Size filled: its footnote is on the page, the tooltip says how a fill is modelled, and it is not the whole size
    assert.equal(await text('[data-testid="l2lab-fill-note"]'), FILL_NOTE);
    const size = await page.evaluate(() => {
      const cell = document.querySelector('[data-l2-metric="size"]');
      return { value: cell.querySelector(".num").textContent, title: cell.title, note: document.querySelector('[data-testid="l2lab-fill-note"]').getBoundingClientRect().height > 0 };
    });
    assert.notEqual(size.value, "100.0%");
    assert.match(size.title, /Partial fills are modeled against the tape/);
    assert.match(size.title, /not L3 precision/);
    assert.equal(size.note, true, "the footnote is visible");
    await headersWhole();
    await layout("a fresh PROP. result");

    // 2: the queue control changed to PESS. without a run: the badge, at the top; the old sentence and the old settings stay
    await setModel("Pess");
    assert.equal(await badge(), STALE);
    assert.equal(await page.evaluate(() => document.querySelector("[data-replay-result]").firstElementChild.dataset.testid), "l2lab-stale", "the badge is the first thing of the result block");
    assert.equal(await markoutNote(), ESTIMATE, "the note belongs to the result, not to the control");
    assert.match((await runWith()) ?? "", /^run with: QUEUE PROP ·/);
    const amber = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="l2lab-stale"]')).color);
    assert.equal(amber, "rgb(239, 195, 88)", "amber");
    assert.match(await page.evaluate(() => document.querySelector('[data-testid="l2lab-stale"]').title), /QUEUE/);
    await headersWhole();
    await layout("a stale result");
    // put it back: the badge goes
    await setModel("Prop");
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false, "back to the value of the run: no badge");
    await setModel("Pess");
    assert.equal(await badge(), STALE);

    // 3: run again: the badge is gone, the note is the fill-through one, the line says PESS.
    await runReplay();
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false);
    assert.equal(await markoutNote(), UPPER);
    assert.equal(await page.evaluate(() => document.querySelector('[data-testid="l2lab-markout-note"]').dataset.queueModel), "PESS");
    assert.match(await page.evaluate(() => document.querySelector('[data-testid="l2lab-markout-note"]').title), /upper bound on toxicity/);
    assert.match((await runWith()) ?? "", /^run with: QUEUE PESS · Anti-snipe ON/);
    // and the control changed to OPT. does not change the sentence of this result either
    await setModel("Opt");
    assert.equal(await markoutNote(), UPPER);
    assert.equal(await badge(), STALE);
    await runReplay();
    assert.equal(await markoutNote(), ESTIMATE, "OPT. says the same as PROP.");
    assert.equal(await page.evaluate(() => document.querySelector('[data-testid="l2lab-markout-note"]').dataset.queueModel), "OPT");
    assert.ok(!/upper bound/.test(await page.evaluate(() => document.querySelector("[data-replay-result]").innerText)));
    await setModel("Prop");
    await runReplay();

    // 4: the Anti-snipe shield off, run: 0 retreats and the line says OFF; toggled afterwards: STALE (no "off above, 25 below")
    const withShield = await retreats();
    assert.ok(withShield > 0);
    await switchShield();
    assert.equal(await badge(), STALE);
    assert.equal(await retreats(), withShield, "the old result still shows its own count");
    assert.match((await runWith()) ?? "", /Anti-snipe ON/);
    await runReplay();
    assert.equal(await retreats(), 0, "the shield off: 0 shield retreats");
    assert.match((await text("[data-replay-queue]")) ?? "", /\b0 shield retreats$/);
    assert.match((await runWith()) ?? "", /Anti-snipe OFF/);
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false);
    await switchShield();
    assert.equal(await badge(), STALE, "the switch toggled after the run");
    assert.match((await runWith()) ?? "", /Anti-snipe OFF/, "the result says what it was run with");
    assert.match(await page.evaluate(() => document.querySelector('[data-testid="l2lab-stale"]').title), /ANTI-SNIPE/);
    await switchShield();
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false, "the switch put back");

    // 5: size, latency, offset, side and fee tier each make it stale and each put back makes it fresh
    await typeInto('[data-l2-field="size"]', "250");
    assert.equal(await badge(), STALE);
    await typeInto('[data-l2-field="size"]', "100");
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false, "the size put back");
    await typeInto('[data-l2-field="latency"]', "60");
    assert.equal(await badge(), STALE);
    await typeInto('[data-l2-field="latency"]', "50");
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false);
    await typeInto('[data-l2-field="offset"]', "2");
    assert.equal(await badge(), STALE);
    await typeInto('[data-l2-field="offset"]', "0");
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false);
    await press("^Both$", "[data-l2-form]");
    assert.equal(await badge(), STALE);
    await press("^Buy$", "[data-l2-form]");
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false);
    await press("^Pro$", "[data-l2-form]");
    assert.equal(await badge(), STALE);
    await press("^Std$", "[data-l2-form]");
    assert.equal(await exists('[data-testid="l2lab-stale"]'), false);
    await headersWhole();
    await layout("all put back");
    assert.deepEqual(page.errors, []);
  });
}
