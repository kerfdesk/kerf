// v1.3.1 (look-131, L): Start copying starts the copy with the settings the core holds, and its question lists the settings the page read when
// the tab opened. Settings changed since then by another window or by a program (a follower added or switched on) were started all the same: the
// question said "1 follower copies", and two accounts received the leader's orders. In a real browser on the sandbox's own desks: the answer to
// the question reads the settings again; if they are not the ones it shows, nothing starts, the question says why and shows them as they are, and
// the next answer starts exactly what is listed.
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

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-copy-stale-sandbox-"));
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

test("settings changed elsewhere after the tab opened: the answer to Start copying starts nothing and shows them; the next answer starts what is listed", { skip, timeout: 240_000 }, async () => {
  await page.viewport(1280, 720);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(2);
  await page.evaluate((a) => window.__KERF_SANDBOX__.post("/api/onboarding/account", { address: a }), MASTER);
  await page.waitFor((a) => window.__KERF_SANDBOX__.desk().bound === a, { args: [MASTER], what: "the bound account" });
  await run(2);
  await press("^Desks", "[data-bottom-panel]");
  await page.waitFor(() => document.querySelector("[data-desks-panel]") !== null && document.querySelector("[data-sub-accounts]") !== null, { what: "the DESKS tab with the sub-accounts" });
  for (const [index, address] of [SCALPS, CARRY].entries()) {
    await press("^Add to Multi-Account Desk$", `[data-sub="${address}"]`);
    await page.waitFor((n) => document.querySelectorAll("[data-follower]").length === n, { args: [index + 1], what: `${index + 1} follower rows` });
  }
  // one follower copies, the other is listed and switched off
  await flip(SCALPS);
  await save();
  const kept = (await sandboxRequests("/api/copy/config")).at(-1);
  assert.deepEqual(kept.body.followers.map((f) => [f.address, f.enabled]), [[SCALPS, true], [CARRY, false]]);
  for (const address of [SCALPS, CARRY]) assert.equal(await ask("/api/desks/start", { address }), "taken", address);
  await run(2);
  await page.waitFor(() => document.querySelectorAll("[data-desk]").length === 3, { what: "three desks" });

  // elsewhere (another window, a program with the API token): the second follower is switched on. This page is told nothing.
  const elsewhere = { ...kept.body, followers: kept.body.followers.map((f) => ({ ...f, enabled: true })) };
  assert.equal(await ask("/api/copy/config", elsewhere), "taken");
  await run(1);
  assert.deepEqual((await followerRows()).map((row) => [row.address, row.on]), [[SCALPS, true], [CARRY, false]], "the page still shows what it read");

  await sleep(450);
  await press("^Start copying$", "[data-copy]");
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Start copying"]') !== null, { what: "the question" });
  assert.match(await text('[role="dialog"]'), /1 follower cop/i, "the question lists one follower");
  const before = (await sandboxRequests("/api/copy/start")).length;
  await press("^Start copying$", '[role="dialog"]');
  await page.waitFor(() => document.querySelector('[role="dialog"] [data-error-line]') !== null || document.querySelector("[data-copy-status]") !== null, { what: "the answer: a refusal in the question, or a running copy" });
  // what copies is never more than the question listed
  const copying = await page.evaluate(() => [...document.querySelectorAll("[data-follower-status]")].map((row) => row.dataset.followerStatus));
  assert.deepEqual(copying, [], `nothing copies yet: the question listed one follower and the core holds two (${copying.join(", ")})`);
  assert.equal((await sandboxRequests("/api/copy/start")).length, before, "nothing was started");
  assert.match(await text('[role="dialog"] [data-error-line]'), /^The copy settings were changed elsewhere since this question opened\. Nothing was started/);
  // the question shows the settings as they are now, and so does the form under it
  assert.match(await text('[role="dialog"]'), /2 followers cop/i, "the question lists both now");
  assert.deepEqual((await followerRows()).map((row) => [row.address, row.on]), [[SCALPS, true], [CARRY, true]]);
  await layout("the refusal in the question");

  // the person reads it and answers again: exactly what is listed starts
  await sleep(450);
  await press("^Start copying$", '[role="dialog"]');
  await page.waitFor(() => document.querySelector("[data-copy-status]") !== null, { what: "the running copy" });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-follower-status]")].map((row) => row.dataset.followerStatus)), [SCALPS, CARRY]);
  assert.equal((await sandboxRequests("/api/copy/start")).length, before + 1, "one start");
});

// TASK part R, point 13: FLATTEN ALL ACCOUNTS names the group by the settings the page read when the tab opened. KERF flattens the group it has:
// an account taken out of the group since then by another window or a program was not flattened, and the question had counted it (the person
// believes it is flat); one added since then was flattened without being listed.
test("the group changed elsewhere after the tab opened: FLATTEN ALL ACCOUNTS asks about the group as it is now, and says as of when its list is", { skip, timeout: 240_000 }, async () => {
  await page.viewport(1280, 720);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(2);
  await page.evaluate((a) => window.__KERF_SANDBOX__.post("/api/onboarding/account", { address: a }), MASTER);
  await page.waitFor((a) => window.__KERF_SANDBOX__.desk().bound === a, { args: [MASTER], what: "the bound account" });
  await run(2);
  await press("^Desks", "[data-bottom-panel]");
  await page.waitFor(() => document.querySelector("[data-desks-panel]") !== null && document.querySelector("[data-sub-accounts]") !== null, { what: "the DESKS tab with the sub-accounts" });
  for (const [index, address] of [SCALPS, CARRY].entries()) {
    await press("^Add to Multi-Account Desk$", `[data-sub="${address}"]`);
    await page.waitFor((n) => document.querySelectorAll("[data-follower]").length === n, { args: [index + 1], what: `${index + 1} follower rows` });
  }
  await save();
  const kept = (await sandboxRequests("/api/copy/config")).at(-1);
  for (const address of [SCALPS, CARRY]) assert.equal(await ask("/api/desks/start", { address }), "taken", address);
  await run(2);
  await page.waitFor(() => document.querySelectorAll("[data-desk]").length === 3, { what: "three desks" });
  const question = () => page.evaluate(() => [...document.querySelectorAll("[data-multi-bar] button")].find((b) => /flatten (all|\d+) accounts?/i.test(b.textContent)).title);
  const AS_OF = /\nThe list as read from KERF at \d\d:\d\d:\d\d \S+\. KERF flattens the group as it has it when you press: the report names each account\.$/;

  // elsewhere (another window, a program with the API token): the second follower leaves the group. This page is told nothing.
  assert.equal(await ask("/api/copy/config", { ...kept.body, followers: kept.body.followers.filter((f) => f.address !== CARRY) }), "taken");
  await run(1);
  assert.equal((await followerRows()).length, 2, "the page still shows the group it read");

  await sleep(450);
  await press("^Flatten all accounts$", "[data-multi-bar]");
  await page.waitFor(() => /confirm: flatten \d+ accounts?\?/i.test(document.querySelector("[data-multi-bar]").innerText), { what: "the button's question" });
  // the group is read again as the pointer comes to the button: the question counts the accounts KERF will flatten
  await page.waitFor(() => /confirm: flatten 2 accounts\?/i.test(document.querySelector("[data-multi-bar]").innerText), { timeout: 5_000, what: "the question about the two accounts KERF will flatten (it asked about the three this page had read)" });
  assert.equal((await question()).split("\n").length, 4, `the question lists each of the two accounts and says as of when: ${await question()}`);
  assert.match(await question(), AS_OF);
  assert.equal((await sandboxRequests("/api/copy/flatten-all")).length, 0, "nothing is sent by the first click");

  // the question is left unanswered and goes; elsewhere the follower joins the group again
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
  await page.waitFor(() => !/confirm: flatten/i.test(document.querySelector("[data-multi-bar]").innerText), { what: "the question gone, unanswered" });
  assert.equal(await ask("/api/copy/config", kept.body), "taken");
  await run(1);
  await sleep(450);
  await press("^Flatten all accounts$", "[data-multi-bar]");
  await page.waitFor(() => /confirm: flatten 3 accounts\?/i.test(document.querySelector("[data-multi-bar]").innerText), { timeout: 5_000, what: "the question about the three accounts KERF will flatten now" });
  assert.equal((await question()).split("\n").length, 5);
  assert.match(await question(), AS_OF);
  await press("^Confirm: flatten 3 accounts\\?$", "[data-multi-bar]");
  await page.waitFor(() => document.querySelector("[data-group-report]") !== null, { what: "the report" });
  // what was flattened is what the question listed: the leader and the two followers
  const flattened = await page.evaluate(() => [...document.querySelectorAll("[data-report-account]")].map((li) => li.dataset.reportAccount));
  assert.equal(flattened.length, 3, flattened.join(", "));
  assert.deepEqual(flattened.slice(1), [SCALPS, CARRY]);
  assert.equal((await sandboxRequests("/api/copy/flatten-all")).length, 1);
});
