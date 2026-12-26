// The Multi-Account Desk block of the DESKS tab in a real browser, on the sandbox's own desks, at 1280x720 and 1920x1080: the leader and
// the follower rows with their multiplier presets, caps and ready states, the group's daily loss limit, the preview of what each follower
// would do (and why a trade is cut), the confirmation that names the group's limit, the running copy, and FLATTEN ALL ACCOUNTS - two
// clicks, nothing sent by the first - with the report of what each account did. Every stage is checked for layout.
// The sandbox is built into a folder of its own, so this file runs next to the other browser tests.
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
import { chooseIn } from "./select-drive.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1280, 720],
  [1920, 1080],
];
const LEADER = "0x0000000000000000000000000000000000000000";
const SCALPS = "0x00000000000000000000000000000000000000b1";
const HEDGE = "0x00000000000000000000000000000000000000b2";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-multi-sandbox-"));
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
  return [...(root?.querySelectorAll('button, [role="tab"], [role="switch"]') ?? [])].filter((b) => b.offsetParent !== null && re.test((b.getAttribute("aria-label") || b.textContent).trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "") => {
  await page.click(findButton, pattern, scope);
  await frames();
};
const sandboxRequests = (prefix) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith(p)), prefix);
/** the text of an element as it is shown, in lower case: the style sheet sets headings and buttons in capitals */
const clip = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim().toLowerCase() ?? null, selector);
const exists = (selector) => page.evaluate((s) => document.querySelector(s) !== null, selector);
const layout = (what) => page.evaluate(probeLayout).then((defects) => assert.deepEqual(defects, [], what));

async function typeInto(selector, text) {
  const found = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${selector}`);
  await page.cdp("Input.insertText", { text });
  await frames();
}

/** picks an option of a Select the way a user does (a click opens the list, a click on a row picks it) */
const choose = (selector, value) => chooseIn(page, selector.replace(/select\[/, "[data-select]["), value);

async function openDesksTab() {
  await press("^Desks", "[data-bottom-panel]");
  await page.waitFor(() => document.querySelector("[data-desks-panel]") !== null, { what: "the DESKS tab" });
  await frames();
}

for (const [width, height] of VIEWPORTS) {
  test(`at ${width}x${height} the Multi-Account Desk: followers with presets and caps, the group limit, the preview, the confirmation, the running copy and FLATTEN ALL ACCOUNTS`, { skip }, async () => {
    await openDesk({ width, height });
    await openDesksTab();
    // the block is there with two saved accounts besides the one on screen, and empty
    assert.equal(await exists("[data-multi-desk]"), true);
    assert.match(await clip("[data-multi-desk]"), /^multi-account desk \| copy off/);
    await layout("the block as it comes");
    // both follower desks run in the background (PAPER), as the page would start them
    for (const address of [SCALPS, HEDGE]) await page.evaluate((a) => window.__KERF_SANDBOX__.post("/api/desks/start", { address: a }), address);
    await run(2);
    await page.waitFor(() => document.querySelectorAll("[data-desk]").length === 3, { what: "three desks" });

    // the form: a leader, two followers, a 1x preset and a multiplier of its own with a cap per trade, the group's limit
    await choose('[data-copy] select[aria-label="Leader"]', LEADER);
    await press("^Add follower$", "[data-copy]");
    await choose('[data-copy] select[aria-label="Account of follower 1"]', SCALPS);
    await press("^1x$", "[data-follower]");
    await press("^Add follower$", "[data-copy]");
    await choose('[data-copy] select[aria-label="Account of follower 2"]', HEDGE);
    await press("^Custom$", `[data-follower="${HEDGE}"]`);
    await typeInto('[data-copy] input[aria-label^="Multiplier of Example hedge"]', "1.5");
    await typeInto('[data-copy] input[aria-label^="Cap per trade of Example hedge"]', "50");
    await typeInto('[data-group-limit] input[aria-label="Group daily loss limit in USD"]', "500");
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-follower]")].map((row) => [row.dataset.follower, row.dataset.sizing])), [[SCALPS, "1"], [HEDGE, "custom"]]);
    assert.equal(await exists("[data-unsaved]"), true, "typed, not saved yet");
    await layout("the form filled in");
    await press("^Save$", "[data-copy]");
    await page.waitFor(() => document.querySelector("[data-unsaved]") === null, { what: "the settings saved" });
    const saved = (await sandboxRequests("/api/copy/config")).at(-1);
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.body.group, { daily_loss_usd: 500, flatten_on_breach: true });
    assert.deepEqual(saved.body.followers.map((f) => [f.address, f.sizing, f.max_order_usd, f.enabled]), [
      [SCALPS, { mode: "fixed", value: 1 }, null, true],
      [HEDGE, { mode: "fixed", value: 1.5 }, 50, true],
    ]);
    assert.match(await clip("[data-group-readout]"), /\$500/);
    // each follower is armed in PAPER (a PAPER desk needs no agent) and shows its day
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-follower]")].map((row) => row.querySelector("[data-ready]").dataset.ready)), ["paper", "paper"]);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-follower] [data-today]")].map((cell) => cell.textContent.trim())), ["$0.00", "$0.00"]);
    await layout("saved");

    // the preview of an example trade: what each follower would do and why one is cut, nothing sent
    await press("^An example$", "[data-copy-preview]");
    await press("^Show what each follower would do$", "[data-copy-preview]");
    await page.waitFor(() => document.querySelector("[data-preview-result]") !== null, { what: "the preview" });
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-preview-row]")].map((row) => [row.dataset.previewRow, row.dataset.verdict])), [[SCALPS, "sends"], [HEDGE, "cut"]]);
    const why = await clip(`[data-preview-row="${HEDGE}"] [data-preview-why]`);
    assert.match(why, /^sizing: 1\.5x of every fill \| clipped by the largest order of \$50\.00: /);
    // v1.3: a copied order is not one of KERF's own post-only orders, so it carries no builder code
    assert.match(why, /fee: no builder fee \(its own standard tier\)$/);
    assert.equal((await sandboxRequests("/api/copy/preview")).at(-1).ok, true);
    await layout("with the preview");

    // Start asks first and says what it does, the group's limit included
    await press("^Start copying$", "[data-copy]");
    await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Start copying"]') !== null, { what: "the confirmation" });
    const asked = await clip('[role="dialog"]');
    assert.match(asked, /sandbox paper account leads, 2 followers copy, and the group stops at a loss of \$500 today and flattens every account\./);
    assert.match(asked, /example follower: 1x/);
    assert.match(asked, /example hedge: 1\.5x, at most \$50 a trade/);
    assert.equal((await sandboxRequests("/api/copy/start")).length, 0, "nothing before the confirmation");
    await layout("the confirmation");
    await press("^Start copying$", '[role="dialog"]');
    await page.waitFor(() => document.querySelector("[data-copy-status]") !== null, { what: "the running copy" });
    assert.equal(await exists('[data-copy-state="running"]'), true);
    await layout("copying");

    // the button's question says as of when its list of accounts is (TASK part R, point 13): the pointer comes to the button, the group is read
    // again, and the tooltip names that moment; the page hears KERF, so nothing beside the button calls the list old
    const spot = await page.evaluate(() => {
      const box = [...document.querySelectorAll("[data-multi-bar] button")].find((b) => /flatten all accounts/i.test(b.textContent)).getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    });
    const reads = (await sandboxRequests("/api/copy")).filter((r) => r.path === "/api/copy").length;
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y });
    await page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/copy").length > n, { args: [reads], what: "the group read again as the pointer comes to the button" });
    await page.waitFor(() => /\nThe list as read from KERF at \d\d:\d\d:\d\d \S+\. KERF flattens the group as it has it when you press: the report names each account\.$/.test([...document.querySelectorAll("[data-multi-bar] button")].find((b) => /flatten all accounts/i.test(b.textContent))?.title ?? ""), { what: "the tooltip that says as of when the list is" });
    assert.equal(await exists("[data-flatten-list-old]"), false);
    // FLATTEN ALL ACCOUNTS: the first click only arms it, the second sends
    await press("^FLATTEN ALL ACCOUNTS$", "[data-multi-bar]");
    assert.match(await clip("[data-multi-bar]"), /confirm: flatten 3 accounts\?/);
    assert.equal((await sandboxRequests("/api/copy/flatten-all")).length, 0, "nothing is sent by the first click");
    await layout("the button armed");
    await press("^Confirm: flatten 3 accounts\\?$", "[data-multi-bar]");
    await page.waitFor(() => document.querySelector("[data-group-report]") !== null, { what: "the report" });
    assert.equal((await sandboxRequests("/api/copy/flatten-all")).length, 1);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-report-account]")].map((li) => [li.dataset.reportAccount, li.dataset.tone])), [[LEADER, "ok"], [SCALPS, "ok"], [HEDGE, "ok"]]);
    assert.match(await clip("[data-group-report]"), /^flatten all accounts: 3 of 3 accounts flat|^FLATTEN ALL ACCOUNTS/i);
    await page.waitFor(() => document.querySelector("[data-copy-ended]") !== null, { what: "the copy ended" });
    assert.match(await clip("[data-copy-ended]"), /flatten all accounts was pressed/);
    await layout("after FLATTEN ALL ACCOUNTS");
    assert.deepEqual(page.errors, []);
  });
}
