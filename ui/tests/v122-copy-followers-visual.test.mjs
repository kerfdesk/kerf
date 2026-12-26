// (v1.2.2) What a user sees in the Multi-Account Desk with more followers switched on than can copy at once, in a real browser on the
// sandbox's own desks. At most 3 desks run at once (each holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address), so
// the leader and 2 followers copy at a time; the settings may list up to 7.
//
// The question this file answers: is a third follower refused in words, or does it quietly not copy? In words. The settings take three
// followers that are switched on, and then nothing copies at all: Start copying is dimmed with the reason in its tooltip, a click writes
// the reason under the buttons and sends nothing, and the core refuses the same request in the same words. With the third switched off
// the copy starts, and that follower reads OFF in its row and is not among the accounts that copy.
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const MASTER = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const SCALPS = "0x00000000000000000000000000000000000000a1";
const CARRY = "0x00000000000000000000000000000000000000a2";
const FOLLOWER = "0x00000000000000000000000000000000000000b1";
// written out here, not built from the page's constants: the words the core and the page must both say
const WHY = "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address";
const TOO_MANY = `this copy has 3 followers switched on and needs 4 desks; at most 3 desks run at once (${WHY}): switch followers off until 2 are on`;
const FOURTH_DESK = `at most 3 desks run at once (${WHY}): stop one in the desks list`;

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-copy3-sandbox-"));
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
const exists = (selector) => page.evaluate((s) => document.querySelector(s) !== null, selector);
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim() ?? null, selector);
const layout = (what) => page.evaluate(probeLayout).then((defects) => assert.deepEqual(defects, [], what));
/** a request made straight to the simulated core, as a program would make it: its answer, or the words of its refusal */
const ask = (route, body = {}) =>
  page.evaluate(
    (r, b) => {
      try {
        window.__KERF_SANDBOX__.post(r, b);
        return "taken";
      } catch (error) {
        return String(error.message);
      }
    },
    route,
    body,
  );
/** Start copying as the page shows it: dimmed or not, and what its tooltip says */
const startButton = () =>
  page.evaluate(`(() => { const b = (${findButton})("^Start copying$", "[data-copy]"); return b ? { dimmed: b.getAttribute("aria-disabled") === "true", title: b.title } : null; })()`);
/** each follower row of the form: its account, its switch, the tooltip of the switch and its state chip */
const followerRows = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-follower]")].map((row) => {
      const toggle = row.querySelector('[role="switch"]');
      return { address: row.dataset.follower, on: toggle.getAttribute("aria-checked") === "true", title: toggle.title, state: row.querySelector("[data-ready]").dataset.ready };
    }),
  );
const flip = async (address) => {
  await page.click((a) => document.querySelector(`[data-follower="${a}"] [role="switch"]`), address);
  await frames();
};
const save = async () => {
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await press("^Save$", "[data-copy]");
  await page.waitFor(() => document.querySelector("[data-unsaved]") === null, { what: "the settings saved" });
};

test("three followers switched on: the settings take them, Start copying is refused with the reason on the page and by the core, nothing copies; with the third off the copy starts and that follower reads OFF", { skip, timeout: 180_000 }, async () => {
  await page.viewport(1280, 720);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(2);
  // a connected wallet with three sub-accounts: one click each puts them into the Multi-Account Desk, switched off
  await page.evaluate((a) => window.__KERF_SANDBOX__.post("/api/onboarding/account", { address: a }), MASTER);
  await page.waitFor((a) => window.__KERF_SANDBOX__.desk().bound === a, { args: [MASTER], what: "the bound account" });
  await run(2);
  await press("^Desks", "[data-bottom-panel]");
  await page.waitFor(() => document.querySelector("[data-desks-panel]") !== null && document.querySelector("[data-sub-accounts]") !== null, { what: "the DESKS tab with the sub-accounts" });
  for (const [index, address] of [SCALPS, CARRY, FOLLOWER].entries()) {
    await press("^Add to Multi-Account Desk$", `[data-sub="${address}"]`);
    await page.waitFor((n) => document.querySelectorAll("[data-follower]").length === n, { args: [index + 1], what: `${index + 1} follower rows` });
  }
  assert.deepEqual((await followerRows()).map((row) => [row.address, row.on, row.state]), [[SCALPS, false, "off"], [CARRY, false, "off"], [FOLLOWER, false, "off"]], "three followers, each switched off as it came");
  // the head of the block says the rule before anything is tried
  assert.match(await text("[data-multi-desk]"), /One leader, up to 7 follower accounts in the settings, 2 switched on at once, each through its own desk and agent\./i);

  // all three switched on and saved: the settings take that (they may list seven), the limit is on what copies at once
  for (const address of [SCALPS, CARRY, FOLLOWER]) await flip(address);
  await save();
  const kept = (await sandboxRequests("/api/copy/config")).at(-1);
  assert.equal(kept.ok, true, "the settings are saved");
  assert.deepEqual(kept.body.followers.map((f) => [f.address, f.enabled]), [[SCALPS, true], [CARRY, true], [FOLLOWER, true]]);

  // Start copying is dimmed and its tooltip is the reason
  assert.deepEqual(await startButton(), { dimmed: true, title: TOO_MANY });
  // a click sends nothing and asks nothing: it writes the reason under the buttons, in the page
  await press("^Start copying$", "[data-copy]");
  await page.waitFor(() => document.querySelector("[data-copy] [data-error-line]") !== null, { what: "the reason under the buttons" });
  assert.equal(await text("[data-copy] [data-error-line]"), TOO_MANY);
  assert.equal(await exists('[role="dialog"][aria-label="Start copying"]'), false, "no confirmation is asked for");
  assert.equal((await sandboxRequests("/api/copy/start")).length, 0, "nothing was sent");
  assert.equal(await exists('[data-copy-state="running"]'), false, "nothing copies");
  assert.equal(await exists("[data-copy-status]"), false);
  await layout("the refusal under the buttons");
  // a program that asks the core itself is told the same, and no copy runs after it
  assert.equal(await ask("/api/copy/start"), TOO_MANY);
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/copy", {}).body.data.status), null, "no copy runs");

  // two of the followers get their desks; the fourth desk is refused with the limit and its reason
  for (const address of [SCALPS, CARRY]) assert.equal(await ask("/api/desks/start", { address }), "taken", address);
  await run(2);
  await page.waitFor(() => document.querySelectorAll("[data-desk]").length === 3, { what: "three desks" });
  assert.equal(await ask("/api/desks/start", { address: FOLLOWER }), FOURTH_DESK);
  // still refused for the number of followers, whatever runs
  assert.deepEqual(await startButton(), { dimmed: true, title: TOO_MANY });

  // the third switched off and saved: the copy can start, and it asks first
  await flip(FOLLOWER);
  await save();
  assert.deepEqual(await startButton(), { dimmed: false, title: "Starts copying with the saved settings (asks first)" });
  await press("^Start copying$", "[data-copy]");
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Start copying"]') !== null, { what: "the confirmation" });
  assert.match(await text('[role="dialog"]'), /2 followers copy/i);
  await press("^Start copying$", '[role="dialog"]');
  await page.waitFor(() => document.querySelector("[data-copy-status]") !== null, { what: "the running copy" });
  assert.equal(await exists('[data-copy-state="running"]'), true);
  // the two that copy are in the running copy's table; the third is not among them and its row reads OFF, with what that means
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-follower-status]")].map((row) => row.dataset.followerStatus)), [SCALPS, CARRY]);
  const rows = await followerRows();
  assert.deepEqual(rows.map((row) => [row.address, row.on]), [[SCALPS, true], [CARRY, true], [FOLLOWER, false]]);
  assert.equal(rows[2].state, "off");
  assert.equal(rows[2].title, "This follower is left out of the copy. Click to include it.");
  assert.match(await text(`[data-follower="${FOLLOWER}"]`), /\bOFF\b/i, "the switch of the third reads OFF");
  await layout("copying with the third follower off");
  assert.deepEqual(page.errors, []);
});
