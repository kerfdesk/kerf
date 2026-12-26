// The sub-accounts of the connected master wallet in a real browser, on the sandbox: the list in the DESKS tab (and in Setup, Saved
// accounts and sub-accounts) with one click to put one into the Multi-Account Desk, asked once, hidden when the wallet has none or is
// not a master, and each row's button saying why it cannot add when copying runs or the desk is full. Every state is checked for
// layout at 1280x720 and 1920x1080. The sandbox is built into a folder of its own, so this file runs next to the other browser tests.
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
import { optionsIn } from "./select-drive.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1280, 720],
  [1920, 1080],
];
const MASTER = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const SCALPS = "0x00000000000000000000000000000000000000a1";
const CARRY = "0x00000000000000000000000000000000000000a2";
const FOLLOWER = "0x00000000000000000000000000000000000000b1";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-subs-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1280, height: 720 });
  // the test can replace what the simulated core answers to a route, and what its hello says
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__CALLS__ = [];
      window.__HELLO__ = {};
      window.__FAKE__ = {};
      let sandbox;
      Object.defineProperty(window, "__KERF_SANDBOX__", {
        configurable: true,
        get: () => sandbox,
        set: (value) => {
          sandbox = value;
          value.mangle = (message) => (message.t === "hello" ? { ...message, ...window.__HELLO__ } : message);
          const real = value.transport.fetch.bind(value.transport);
          value.transport.fetch = (path, init) => {
            const handler = window.__FAKE__[path.split("?")[0]];
            if (!handler) return real(path, init);
            const body = init && init.body ? JSON.parse(init.body) : {};
            window.__CALLS__.push({ path, body });
            let answer;
            try {
              answer = { ok: true, data: handler(body) };
            } catch (e) {
              answer = { ok: false, error: String((e && e.message) || e) };
            }
            return Promise.resolve({ status: answer.ok ? 200 : 400, json: () => Promise.resolve(answer) });
          };
          window.__push = () => {
            const d = sandbox.desk();
            d.send(d.hello());
          };
        },
      });
    })();`,
  });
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

/** Opens the desk (the sandbox's simulated core on a frozen clock); `setup` runs in the page first. */
async function openDesk({ width = 1280, height = 720, setup = "" } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.evaluate(() => localStorage.clear()).catch(() => {});
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  if (setup) await page.evaluate(setup);
  await run(2);
}

/** The sandbox's wallet step: an address bound as the simulated master account. */
async function connect(address = MASTER) {
  await page.evaluate((a) => window.__KERF_SANDBOX__.post("/api/onboarding/account", { address: a }), address);
  await page.waitFor((a) => window.__KERF_SANDBOX__.desk().bound === a, { args: [address], what: "the bound account" });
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
const present = (pattern, scope = "") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);
const sandboxRequests = (prefix) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith(p)), prefix);
const calls = (prefix = "") => page.evaluate((p) => window.__CALLS__.filter((c) => c.path.startsWith(p)), prefix);
const bodyText = () => page.evaluate(() => document.body.innerText);
const exists = (selector) => page.evaluate((s) => document.querySelector(s) !== null, selector);
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim() ?? null, selector);
const copyNow = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/copy", {}).body.data);

async function openDesksTab() {
  await press("^Desks", "[data-bottom-panel]");
  await page.waitFor(() => document.querySelector("[data-desks-panel]") !== null, { what: "the DESKS tab" });
  await frames();
}

/** The rows of the list: name, short address, equity, and what the button says (the in-desk mark is a word of its own). */
const rows = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-sub-accounts] [data-sub]")].map((row) => ({
      address: row.dataset.sub,
      name: row.querySelector("span.truncate")?.textContent ?? "",
      equity: row.querySelector("[data-sub-equity]")?.textContent ?? "",
      button: row.querySelector("button")?.textContent.trim() ?? null,
      blocked: row.querySelector("button")?.getAttribute("aria-disabled") === "true",
      title: row.querySelector("button")?.title ?? null,
      inDesk: row.querySelector('[data-sub-state="in-desk"]')?.textContent.trim() ?? null,
    })),
  );

test("DESKS: the master's sub-accounts, asked once, and one click puts one into the Multi-Account Desk as a follower that is switched off", { skip }, async () => {
  await openDesk();
  assert.equal(await exists("[data-sub-accounts]"), false, "nothing of it before a wallet is connected");
  await connect();
  await openDesksTab();
  await page.waitFor(() => document.querySelector("[data-sub-accounts]") !== null, { what: "the list of sub-accounts" });
  const listed = await rows();
  assert.deepEqual(
    listed.map(({ title: _title, ...row }) => row),
    [
      { address: SCALPS, name: "Example scalps", equity: "$30.00", button: "Add to Multi-Account Desk", blocked: false, inDesk: null },
      { address: CARRY, name: "Example carry", equity: "$1,650.50", button: "Add to Multi-Account Desk", blocked: false, inDesk: null },
      { address: FOLLOWER, name: "Example follower", equity: "$5,000.00", button: "Add to Multi-Account Desk", blocked: false, inDesk: null },
    ],
  );
  assert.match(listed[0].title, /^Saves the account if it is not saved yet and adds it to the Multi-Account Desk as a follower that is switched off: a fixed 1x, no cap\./);
  assert.equal(await text("[data-sub-summary]"), "3 sub-accounts");
  // asked once, for the connected wallet, however often the page draws it again
  await run(20);
  assert.deepEqual((await sandboxRequests("/api/accounts/discover")).map((r) => [r.body.master, r.ok]), [[MASTER, true]]);

  // one click: the request names the account and the name it has; the row says it is in
  await press("^Add to Multi-Account Desk$", `[data-sub="${CARRY}"]`);
  await page.waitFor((a) => document.querySelector(`[data-sub="${a}"] [data-sub-state="in-desk"]`) !== null, { args: [CARRY], what: "the row that joined" });
  assert.deepEqual((await sandboxRequests("/api/copy/followers/add")).map((r) => [r.body, r.ok]), [[{ address: CARRY, name: "Example carry" }, true]]);
  assert.equal(await text("[data-sub-summary]"), "3 sub-accounts · 1 in the desk");
  const after = await rows();
  assert.equal(after[1].inDesk, "In the desk ✓");
  assert.equal(after[1].button, null, "its button is gone");
  assert.equal(after[0].button, "Add to Multi-Account Desk", "the others can still be added");
  await page.waitFor(() => /Example carry is in the Multi-Account Desk as a follower, switched off\./.test(document.body.innerText), { what: "the toast" });
  // the core's settings: a follower that is switched off, a fixed 1x, no cap, the account on screen leading
  const config = (await copyNow()).config;
  assert.equal(config.leader, "0x0000000000000000000000000000000000000000");
  assert.deepEqual(config.followers, [{ address: CARRY, sizing: { mode: "fixed", value: 1 }, max_order_usd: null, max_position_usd: null, kill_loss_usd: null, enabled: false }]);
  // the form below follows the settings: the follower is a row of it, not yet switched on
  await page.waitFor(() => document.querySelectorAll("[data-follower]").length === 1, { what: "the follower row of the form" });
  assert.equal(await page.evaluate(() => document.querySelector('[data-copy] [data-select][aria-label="Account of follower 1"]').dataset.value), CARRY);
  assert.equal(await exists("[data-unsaved]"), false, "the form holds what the core keeps");
  // the account is saved now: the desk can start it in the background
  assert.ok((await optionsIn(page, "[data-start-desk] [data-select]")).map((o) => o.value).includes(CARRY));
  // adding another keeps the first
  await press("^Add to Multi-Account Desk$", `[data-sub="${SCALPS}"]`);
  await page.waitFor(() => document.querySelectorAll("[data-follower]").length === 2, { what: "two follower rows" });
  assert.equal(await text("[data-sub-summary]"), "3 sub-accounts · 2 in the desk");
  assert.deepEqual((await copyNow()).config.followers.map((f) => [f.address, f.enabled]), [[CARRY, false], [SCALPS, false]]);
  assert.deepEqual(page.errors, []);
});

for (const [width, height] of VIEWPORTS) {
  test(`at ${width}x${height} the list of sub-accounts holds its layout, with its rows, the ones that joined and a button that says why it cannot`, { skip }, async () => {
    await openDesk({ width, height });
    await connect();
    await openDesksTab();
    await page.waitFor(() => document.querySelector("[data-sub-accounts]") !== null, { what: "the list" });
    assert.deepEqual(await page.evaluate(probeLayout), [], "the list as it comes");
    await press("^Add to Multi-Account Desk$", `[data-sub="${SCALPS}"]`);
    await page.waitFor((a) => document.querySelector(`[data-sub="${a}"] [data-sub-state="in-desk"]`) !== null, { args: [SCALPS], what: "a row in the desk" });
    assert.deepEqual(await page.evaluate(probeLayout), [], "with a row in the desk and the form beside it");
    // a copy that runs: nothing is added then, and the button says why
    await page.evaluate(() => {
      const d = window.__KERF_SANDBOX__.desk();
      d.request("POST", "/api/copy/start", {});
    });
    await page.evaluate(() => window.__KERF_SANDBOX__.run(3));
    await page.waitFor(() => document.querySelector("[data-copy-state]")?.dataset.copyState === "running", { what: "the copy running" });
    const blocked = (await rows()).filter((row) => row.button);
    assert.ok(blocked.length >= 1 && blocked.every((row) => row.blocked), JSON.stringify(blocked));
    assert.ok(blocked.every((row) => row.title === "Copying runs: stop copying first"), "the reason is the button's own words");
    assert.deepEqual(await page.evaluate(probeLayout), [], "with copying running");
    await press("^Add to Multi-Account Desk$", `[data-sub="${CARRY}"]`);
    await page.waitFor(() => /Copying runs: stop copying first/.test(document.querySelector("[data-sub-accounts]").innerText), { what: "the reason in the block" });
    assert.equal((await sandboxRequests("/api/copy/followers/add")).length, 1, "nothing more was sent");
    assert.deepEqual(page.errors, []);
  });
}

test("hidden entirely: a master with no sub-accounts, a wallet that is not a master, and a core that does not answer show nothing", { skip }, async () => {
  const none = `window.__FAKE__["/api/accounts/discover"] = (body) => ({ master: body.master, sub_accounts: [] })`;
  await openDesk({ setup: none });
  await connect();
  await openDesksTab();
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/accounts/discover"), { what: "the ask" });
  await frames();
  assert.equal(await exists("[data-sub-accounts]"), false, "no sub-accounts: no empty block");
  assert.equal(/sub-account/i.test(await text("[data-desks-panel]")), false, "not a word of it in the tab");
  assert.deepEqual(await page.evaluate(probeLayout), []);
  // a wallet that is itself a sub-account lists nothing and asks nothing
  await openDesk({ setup: `window.__HELLO__ = { account: "${SCALPS}", account_role: { kind: "sub", master: "${MASTER}" } }; ${none}; window.__push()` });
  await openDesksTab();
  await frames();
  assert.equal(await exists("[data-sub-accounts]"), false);
  assert.equal((await calls("/api/accounts/discover")).length, 0, "a sub-account is not asked about");
  // a core that refuses: nothing shown, and not asked again in a loop
  await openDesk({ setup: `window.__FAKE__["/api/accounts/discover"] = () => { throw new Error("Hyperliquid did not list the sub-accounts: timed out"); }` });
  await connect(CARRY);
  await openDesksTab();
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/accounts/discover"), { what: "the ask" });
  await run(40);
  assert.equal(await exists("[data-sub-accounts]"), false);
  assert.equal((await calls("/api/accounts/discover")).length, 1, "asked once, not in a loop");
  assert.deepEqual(page.errors, []);
});

test("a balance the exchange did not give is a dash in its row, and a full desk says so on every button", { skip }, async () => {
  const subs = [
    { name: "Scalps", address: SCALPS, account_value: null, spot_usdc: null, equity_usd: null, withdrawable_usd: null, saved: true, in_group: false },
    { name: "Carry", address: CARRY, account_value: 100, spot_usdc: 0, equity_usd: 12345.67, withdrawable_usd: 100, saved: true, in_group: false },
  ];
  // a desk that already has its seven followers in the settings the core keeps
  const followers = Array.from({ length: 7 }, (_, i) => ({ address: `0x00000000000000000000000000000000000000d${i}`, sizing: { mode: "fixed", value: 1 }, max_order_usd: null, max_position_usd: null, kill_loss_usd: null, enabled: false }));
  await openDesk({
    setup: `window.__FAKE__["/api/accounts/discover"] = (body) => ({ master: body.master, sub_accounts: ${JSON.stringify(subs)} });
            window.__FAKE__["/api/copy"] = () => ({ config: { leader: "0x0000000000000000000000000000000000000000", followers: ${JSON.stringify(followers)}, slippage_bps: 30, group: { daily_loss_usd: null, flatten_on_breach: true } }, status: null, note: null })`,
  });
  await connect();
  await openDesksTab();
  await page.waitFor(() => document.querySelector("[data-sub-accounts]") !== null, { what: "the list" });
  const listed = await rows();
  assert.deepEqual(listed.map((r) => [r.name, r.equity]), [["Scalps", "—"], ["Carry", "$12,346"]], "a dash, never $0.00; whole dollars from five figures on");
  assert.ok(listed.every((r) => r.blocked && /^The desk has 7 followers already, the most: remove one in the Multi-Account Desk first$/.test(r.title)), JSON.stringify(listed));
  await press("^Add to Multi-Account Desk$", `[data-sub="${SCALPS}"]`);
  await page.waitFor(() => /The desk has 7 followers already/.test(document.querySelector("[data-sub-accounts]").innerText), { what: "the reason" });
  assert.equal((await calls("/api/copy/followers/add")).length, 0, "nothing is sent");
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    await frames();
    assert.deepEqual(await page.evaluate(probeLayout, "[data-sub-accounts]"), [], `${width}x${height}`);
  }
  assert.deepEqual(page.errors, []);
});

test("Setup: Saved accounts and sub-accounts has the list, asked when the section opens", { skip }, async () => {
  await openDesk();
  await connect();
  await press("^Setup$");
  await page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await press("^All settings$", "[data-setup]");
  assert.equal((await sandboxRequests("/api/accounts/discover")).length, 0, "not asked while the section is folded");
  await page.click(() => document.querySelector('[data-setup-control="saved-accounts"] [data-fold-toggle]'));
  await page.waitFor(() => document.querySelector('[data-setup-control="saved-accounts"] [data-sub-accounts]') !== null, { what: "the list in Setup" });
  assert.deepEqual((await rows()).map((r) => r.name), ["Example scalps", "Example carry", "Example follower"]);
  assert.equal((await sandboxRequests("/api/accounts/discover")).length, 1);
  await press("^Add to Multi-Account Desk$", `[data-sub="${SCALPS}"]`);
  await page.waitFor((a) => document.querySelector(`[data-sub="${a}"] [data-sub-state="in-desk"]`) !== null, { args: [SCALPS], what: "the row that joined" });
  assert.equal((await copyNow()).config.followers[0].address, SCALPS);
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    await frames();
    assert.deepEqual(await page.evaluate(probeLayout, '[data-setup]'), [], `${width}x${height}`);
  }
  assert.deepEqual(page.errors, []);
});
