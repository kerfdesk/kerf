// The v1.2.1 UX audit, second part: the dialogs, menus, popovers and secondary screens that tests/v121-ux-audit.test.mjs does not walk, at
// 1920x1080 and 1280x720 on the simulated core, held to the same rules (tests/v121-audit-lib.mjs, tests/layout-probe.mjs, no console error,
// no failed request) and saved with the same naming (`<size>-<scene>.png` in KERF_AUDIT_OUT).
//
//   - the Connect wallet wizard beyond its first screen (address, approvals with and without a wallet in the page)
//   - the header's layers: Go LIVE and Unlock, the hotkeys window, the Accounts window, the Execution Scorecard
//   - the workspace's chart menus, the Layouts dialogs and the Add panel menu
//   - the bottom panel's dialogs: the rule editor, the larger Analytics, the Stop desk question
//   - the left panel on each tab, the X-Ray dossier, MARKETS with no match
//   - Pairs / Spread in Spot-Perp Carry, the two window banners, FLATTEN ALL unverified, the read-only feeds' consent
//
// A scene that breaks a rule is a finding, not a failed test on the spot: it is collected (with every defect it has, one line each), its
// picture is still taken and the tour goes on. The last test fails with the whole list, so one run shows everything that needs fixing.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { probeLayout } from "./layout-probe.mjs";
import { auditLayout, failedRequests } from "./v121-audit-lib.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-ux-audit-screens");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const OUT = process.env.KERF_AUDIT_OUT ? path.resolve(process.env.KERF_AUDIT_OUT) : null;

const shot = async (name) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  // the pointer rests in a corner: no hover state and no tooltip in the picture
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.settled();
  await desk.page.screenshot(path.join(OUT, `${name}.png`));
};

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const tag = ([w, h]) => `${w}x${h}`;

/**
 * One look at the screen as it stands: the rules of the audit for the whole page (no nested-scroller rule there: a page column with a
 * table of its own is the desk's layout) and, with them, for each of `scopes` (a dialog, the ticket), where a scroller inside a scroller is
 * a defect; the layout probe (`probe: false` skips it, `probeScope` probes one window alone); no console error; no failed request.
 */
async function look(size, scene, { scopes = [], probe = true, probeScope = undefined, page = true, allowNested = [], allowScrollX = [] } = {}) {
  const where = `${tag(size)} ${scene}`;
  await desk.settled();
  if (page) {
    const defects = await desk.page.evaluate(auditLayout, null, { nested: false, allowScrollX });
    assert.deepEqual(defects, [], `${where}: the page holds the audit's rules`);
  }
  for (const scope of scopes) {
    const defects = await desk.page.evaluate(auditLayout, scope, { nested: true, allowNested, allowScrollX });
    assert.deepEqual(defects, [], `${where}: ${scope} holds the audit's rules`);
  }
  if (probe) await desk.probe(where, probeScope);
  assert.deepEqual(errors(), [], `${where}: no console error`);
  assert.deepEqual(failedRequests(desk.page), [], `${where}: no failed request`);
  await shot(`${tag(size)}-${scene.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase()}`);
}

const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
const gotIt = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const appears = (selector, what = selector) => desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [selector], what });
const gone = (selector, what = `${selector} gone`) => desk.page.waitFor((s) => document.querySelector(s) === null, { args: [selector], what });

/** the core's state messages are rewritten by `edit` (a function of the message, shipped as text) */
const rewriteState = (edit, ...args) =>
  desk.page.evaluate(
    (source, rest) => {
      const rewrite = new Function(`return (${source})`)();
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? rewrite(message, ...rest) : message);
    },
    String(edit),
    args,
  );

async function openClassic(size, { labs = false, prefs = {}, firstRun = false } = {}) {
  await desk.open({ width: size[0], height: size[1], labs, prefs, firstRun });
  await gotIt();
}
async function openWorkspace(size, id, { labs = false } = {}) {
  await desk.open({ width: size[0], height: size[1], labs, workspace: true, prefs: workspacePrefs(id) });
  await gotIt();
  await desk.run(8);
}
/** a long and a short, a working order: the tables have rows */
async function trade() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(8);
  // a stop and a take-profit on the long, a resting ladder, a price alert, a rule and a headline: every tab of the bottom panel has a row
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.post("/api/alerts", { coin: "HYPE", px: 90, note: "breakout" });
  await desk.post("/api/rules/save", { rule: { name: "BTC above 1e9", coin: "BTC", match: "all", triggers: [{ kind: "price_above", px: 1e9 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: false } });
  await desk.post("/api/news/test", { headline: "Spot Bitcoin ETF sees record inflow" }).catch(() => {});
  await desk.run(16);
}

// ---- what this file adds: findings instead of a stop at the first broken rule

/** every defect of the scene that `look` would stop at, one line each (the same checks, each on its own) */
async function defectsOf({ scopes = [], probe = true, probeScope = undefined, page = true } = {}) {
  await desk.settled();
  const found = [];
  if (page) for (const defect of await desk.page.evaluate(auditLayout, null, { nested: false, allowScrollX: [] })) found.push(`page: ${defect}`);
  for (const scope of scopes) for (const defect of await desk.page.evaluate(auditLayout, scope, { nested: true, allowNested: [], allowScrollX: [] })) found.push(`${scope}: ${defect}`);
  if (probe) for (const defect of await desk.page.evaluate(probeLayout, probeScope)) found.push(`layout probe${probeScope ? ` of ${probeScope}` : ""}: ${defect}`);
  if (await desk.page.evaluate(() => /something went wrong|error boundary/i.test(document.body.innerText))) found.push("a panel tripped its Error Boundary");
  for (const error of errors()) found.push(`console: ${error}`);
  for (const request of failedRequests(desk.page)) found.push(`request: ${request}`);
  return found;
}

const findings = [];
const fileOf = (size, scene) => `${tag(size)}-${scene.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase()}`;

/** `look`, but a broken rule is written down (every defect of the scene) and the picture is taken all the same */
async function audited(size, scene, options = {}) {
  try {
    await look(size, scene, options);
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    const lines = await defectsOf(options);
    for (const line of lines.length > 0 ? lines : [String(error.message).split("\n")[0]]) findings.push(`${tag(size)} ${scene} -> ${line}`);
    await shot(fileOf(size, scene));
  }
}

/** one scene: when the desk cannot be brought to it, that is a finding too, and the next scene starts from a page of its own */
async function scene(size, name, run) {
  try {
    await run();
  } catch (error) {
    findings.push(`${tag(size)} ${name} -> the scene could not be reached: ${String(error.message).split("\n")[0]}`);
  }
}

// ---- 1. the Connect wallet wizard beyond its first screen
// The core's answers for the onboarding routes are a fake that records nothing here, and `window.ethereum` a fake wallet that is there only
// when the page says `?wallet=1` (the same pair as tests/v121-connect-wizard.test.mjs, which also tests what the wizard does).

const MAIN = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const AGENT = "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9";
const LINK = "http://127.0.0.1:8787/connect-wallet?token=abc123";

/** Runs in the page before its own scripts: the fake core's hooks, the fake wallet, a clipboard that records. */
const INJECT = `(() => {
  window.__CALLS__ = [];
  window.__HELLO__ = {};
  window.__FAKE__ = {};
  window.__WALLET_LOG__ = [];
  window.__COPIED__ = [];
  window.__WALLET__ = { account: "${MAIN}", reject: false, hold: false, release: null };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.__COPIED__.push(text); } } });
  if (new URLSearchParams(location.search).has("wallet")) {
    window.ethereum = {
      request: async ({ method, params }) => {
        window.__WALLET_LOG__.push({ method, params });
        if (method === "eth_requestAccounts") return [window.__WALLET__.account];
        if (method === "eth_chainId") return "0xa4b1";
        if (method === "eth_signTypedData_v4") return "0x" + "ab".repeat(65);
        throw new Error("unexpected wallet call " + method);
      },
    };
  }
  let sandbox;
  Object.defineProperty(window, "__KERF_SANDBOX__", {
    configurable: true,
    get: () => sandbox,
    set: (value) => {
      sandbox = value;
      // the hello the page gets is the simulated one with whatever a test put into __HELLO__; a page with a fake wallet (?wallet=1) or
      // opened as a real desk (?real=1) says it is not the sandbox
      value.mangle = (message) => {
        if (message.t !== "hello") return message;
        const patch = window.__HELLO__;
        const real = /[?&](wallet|real)=/.test(location.search) && !("sandbox" in patch) ? { sandbox: false } : {};
        return { ...message, ...real, ...patch, window: { ...message.window, ...patch.window }, builder: { ...message.builder, ...patch.builder } };
      };
      const real = value.transport.fetch.bind(value.transport);
      value.transport.fetch = (path, init) => {
        const handler = window.__FAKE__[path];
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
})();`;

/** The fake core of an account that is not set up yet: each step of the flow changes what the desk says. */
const EMPTY_DESK = `(() => {
  window.__HELLO__ = { account: null, accounts: [], agent: null, agent_approved: null, builder: { approved_tenths: 0, active: true, max_fee_bps: 0.5 } };
  const push = () => window.__push();
  window.__FAKE__["/api/onboarding/account"] = (body) => {
    window.__HELLO__.account = body.address;
    window.__HELLO__.account_role = { kind: "master" };
    window.__HELLO__.accounts = [{ name: "Main", address: body.address }];
    push();
    return {};
  };
  window.__FAKE__["/api/onboarding/agent"] = () => {
    window.__HELLO__.agent = "${AGENT}";
    window.__HELLO__.agent_approved = false;
    push();
    return { agent: "${AGENT}" };
  };
  window.__FAKE__["/api/onboarding/typed-data"] = (body) => ({ typed_data: { kind: body.kind, signer: body.signer }, action: { type: body.kind }, nonce: 7, network: body.network });
  window.__FAKE__["/api/onboarding/submit"] = (body) => {
    if (body.action.type === "approveAgent") window.__HELLO__.agent_approved = true;
    else window.__HELLO__.builder = { ...window.__HELLO__.builder, approved_tenths: 5 };
    push();
    return {};
  };
  window.__FAKE__["/api/onboarding/connect-link"] = (body) => ({ opened: body.open !== false, expires_s: 600, page: "/connect-wallet", url: body.open === false ? "${LINK}" : undefined });
})()`;

const WIZARD = "[data-connect-wizard]";
const waitStep = (step) => desk.page.waitFor((s) => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === s, { args: [step], what: `the wizard on step "${step}"`, timeout: 10_000 });
const preview = () => desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the address" });

/** A first visit (nothing kept in the browser) at `query`; `setup` runs in the page once the core is up (the fake core's answers), and the desk says its hello again. */
async function visit({ size, query = "", setup = "" }) {
  const { page } = desk;
  page.errors.length = 0;
  page.requests.length = 0;
  await page.viewport(size[0], size[1]);
  await page.goto(`${desk.server.url}/no-desk.html`);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
    // a desk that was started before (the settings say so): a first start opens no dialog and puts the desk on CLEAN (1.2.3)
    localStorage.setItem("kerf.sandbox.prefs", JSON.stringify({ schema_version: 1, sections: { setup: { v: 1, tab: "account", level: "basic", welcomed: true } } }));
  });
  await page.goto(`${desk.server.url}/?seed=42&frozen=1${query}`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && (document.querySelector('nav[aria-label="Main tabs"] [role="tab"]') !== null || document.querySelector("[data-connect-wallet]") !== null), { what: "the desk on its simulated core" });
  if (setup) {
    await page.evaluate(setup);
    await page.evaluate(() => window.__push());
  }
  await desk.run(4);
}

/** the wizard of an account that is not set up, on its address step (the wallet card chosen) */
async function wizardAddress(size, query = "&real=1") {
  await visit({ size, query, setup: EMPTY_DESK });
  // the wizard is the one the lime chip of the top bar opens
  await click("[data-hdr-account][data-account-state=none]");
  await waitStep("mode");
  await click("[data-wizard-choice=wallet]");
  await waitStep("address");
  await desk.settled();
}
/** the same, with the address typed and Continue pressed: the approvals step */
async function wizardApprove(size, query) {
  await wizardAddress(size, query);
  await desk.typeInto("[data-wizard-address]", MAIN);
  await preview();
  await click("[data-wizard-continue]");
  await waitStep("approve");
  await desk.settled();
}

for (const size of SIZES) {
  test(`${tag(size)}: the Connect wallet wizard: the address step, and the approvals with and without a wallet in the page`, { skip }, async () => {
    const injected = await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: INJECT });
    try {
      await scene(size, "connect wizard address", async () => {
        await wizardAddress(size);
        await audited(size, "connect wizard address", { scopes: [WIZARD], probeScope: WIZARD });
        // the answer of Hyperliquid about the address: one more line in the step
        await desk.typeInto("[data-wizard-address]", MAIN);
        await preview();
        await audited(size, "connect wizard address looked up", { scopes: [WIZARD], probeScope: WIZARD });
        // the longest thing the step says: a private key pasted by mistake
        await desk.typeInto("[data-wizard-address]", `0x${"ab".repeat(32)}`);
        await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "bad", { what: "the warning about a private key" });
        await audited(size, "connect wizard address private key", { scopes: [WIZARD], probeScope: WIZARD });
      });
      // a wallet in the page: one button signs both approvals here
      await scene(size, "connect wizard approve", async () => {
        await wizardApprove(size, "&real=1&wallet=1");
        assert.equal(await desk.exists("[data-wizard-connect]"), true, "a wallet in the page: the button that signs here");
        await audited(size, "connect wizard approve", { scopes: [WIZARD], probeScope: WIZARD });
      });
      // no wallet in this window: Open in Chrome / Default Browser and Copy link
      await scene(size, "connect wizard approve no wallet", async () => {
        await wizardApprove(size, "&real=1");
        assert.equal(await desk.exists("[data-wizard-open-browser]"), true, "no wallet in the page: the hand-off to the system browser");
        await audited(size, "connect wizard approve no wallet", { scopes: [WIZARD], probeScope: WIZARD });
      });
    } finally {
      await desk.page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: injected.identifier });
    }
  });
}

// ---- 2. the header's layers: Go LIVE and Unlock, the hotkeys, the Accounts window, the Execution Scorecard

const GO_LIVE = '[role="dialog"][aria-label="Go live"]';
const A = "0x00000000000000000000000000000000000000c9";
const B = "0x00000000000000000000000000000000000000b1";
/** the account is set up, the agent approved and the mainnet lock open: LIVE is one switch away (asks first) */
const READY = { sandbox: false, network: "mainnet", exec_mode: "paper", mode: "paper", account: A, account_role: { kind: "master" }, agent: "0x00000000000000000000000000000000000a9e17", agent_approved: true, builder: { approved_tenths: 5 }, allow_mainnet_live: true, live_blockers: [], live_ready: true };

/** what the desk's hello says now: the simulated one with `patch` over it, said again */
const tell = (patch) =>
  desk.page.evaluate((over) => {
    const sandbox = window.__KERF_SANDBOX__;
    sandbox.mangle = (message) => (message.t === "hello" ? { ...message, ...over, builder: { ...message.builder, ...(over.builder ?? {}) } } : message);
    const core = sandbox.desk();
    core.send(core.hello());
  }, patch);

/** two saved accounts, the first the active one: the header has an account menu */
const twoAccounts = () =>
  desk.page.evaluate(
    (accounts) => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "hello" ? { ...out, accounts, account: accounts[0].address } : out;
      };
      const core = box.desk();
      core.send(core.hello());
    },
    [
      { name: "Main desk", address: A },
      { name: "Scalps", address: B },
    ],
  );

for (const size of SIZES) {
  test(`${tag(size)}: the header's layers: Go LIVE, Unlock, the hotkeys window, the Accounts window and the Execution Scorecard`, { skip }, async () => {
    // a real desk whose account, agent and mainnet lock are all in place: LIVE in the top bar asks first, in the Go live dialog
    await scene(size, "go live dialog", async () => {
      await openClassic(size);
      await desk.asRealDesk();
      await tell(READY);
      await desk.page.waitFor(() => /asks first/.test(document.querySelectorAll('header [aria-label="Execution mode"] button')[1]?.title ?? ""), { what: "the LIVE switch, ready and saying it asks first" });
      await desk.page.click(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1]);
      await appears(GO_LIVE, "the Go live dialog");
      await audited(size, "go live dialog", { scopes: [GO_LIVE], probeScope: GO_LIVE });
    });

    // an account bound and the mainnet lock closed: the same LIVE opens Setup on the unlock dialog (two boxes and the word)
    await scene(size, "unlock dialog", async () => {
      await openClassic(size);
      await click("header [data-setup-button]");
      await appears("[data-setup]", "Setup");
      await desk.unfoldAccount();
      await desk.typeInto("[data-address-field]", A);
      await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
      await desk.press("^Use this account$", "[data-setup-tab=account]");
      await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "step 3" });
      await desk.asRealDesk();
      await desk.key("Escape");
      await gone("[data-setup]", "Setup closed");
      await desk.page.click(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1]);
      await appears("[data-unlock-dialog]", "the unlock dialog");
      await desk.frame();
      await audited(size, "unlock dialog", { scopes: ["[data-unlock-dialog]"], probeScope: "[data-unlock-dialog]" });
    });

    await scene(size, "help hotkeys", async () => {
      await openClassic(size);
      await desk.page.click(() => document.querySelector('header [aria-label="Help and hotkeys"]'));
      await appears("[data-hotkey-help]", "the hotkeys window");
      await audited(size, "help hotkeys", { scopes: ["[data-hotkey-help]"], probeScope: "[data-hotkey-help]" });
    });

    await scene(size, "accounts window", async () => {
      await openClassic(size);
      await twoAccounts();
      await desk.run(4);
      await desk.page.click(() => document.querySelector("[data-hdr-account]"));
      await desk.press("^Accounts overview", '[role="menu"]');
      const ACCOUNTS = '[role="dialog"][aria-label="Accounts"]';
      await desk.page.waitFor((s) => document.querySelectorAll(`${s} [data-account]`).length > 0, { args: [ACCOUNTS], what: "the Accounts window with its rows" });
      await audited(size, "accounts window", { scopes: [ACCOUNTS], probeScope: ACCOUNTS });
    });

    await scene(size, "execution scorecard", async () => {
      await openClassic(size);
      await trade();
      await click("[data-desk-health]");
      await appears('[role="dialog"][aria-label="Desk Health & Guardrails"]', "the Desk Health popover");
      await click('[data-health-row="fees"]');
      const CARD = '[role="dialog"][aria-label="Execution scorecard"]';
      await appears(CARD, "the Execution Scorecard");
      await audited(size, "execution scorecard", { scopes: [CARD], probeScope: CARD });
      // its other view: the fills by market from the execution journal
      await desk.press("^Journal$", CARD);
      await desk.run(4);
      await audited(size, "execution scorecard journal", { scopes: [CARD], probeScope: CARD });
    });
  });
}

// ---- 3. the workspace (Clean): the chart's menus, the Layouts dialogs, the Add panel menu

async function openClean(size) {
  await openWorkspace(size, "clean");
  await desk.page.waitFor(() => document.querySelector("[data-chart-market]") !== null, { what: "the chart" });
  await desk.run(6);
  await desk.settled();
}
async function openMenu(name) {
  await desk.page.click((n) => document.querySelector(`[data-strip-menu="${n}"]`), name);
  await desk.page.waitFor((n) => document.querySelector(`[data-strip-menu-list="${n}"]`) !== null, { args: [name], what: `the ${name} menu` });
  await desk.frame();
}
/** the Layouts menu, once it has the saved layouts it will list, and one of its buttons pressed */
async function layoutsMenuPress(what, saved = 0) {
  await desk.page.click(() => document.querySelector("[data-layouts-button]"));
  await desk.page.waitFor((n) => document.querySelector("[data-layouts-menu]") !== null && document.querySelectorAll("[data-layouts-menu] [data-layout-row]").length === n && !/Loading the saved layouts/.test(document.querySelector("[data-layouts-menu]").innerText), { args: [saved], what: "the Layouts menu with its saved layouts" });
  await desk.settled();
  await click(what);
}

for (const size of SIZES) {
  test(`${tag(size)}: the Clean workspace: the chart's Tools, Draw and Indicators layers, the Layouts dialogs and the Add panel menu`, { skip }, async () => {
    await scene(size, "chart tools open", async () => {
      await openClean(size);
      await click("[data-chart-tools-toggle]");
      await appears("[data-chart-tools-over]", "the tools over the chart");
      await audited(size, "chart tools open", { scopes: ["[data-chart-tools-over]"], probeScope: "[data-chart-tools-over]" });
    });
    await scene(size, "chart draw menu", async () => {
      await openClean(size);
      await openMenu("draw");
      await audited(size, "chart draw menu", { scopes: ['[data-strip-menu-list="draw"]'], probeScope: '[data-strip-menu-list="draw"]' });
    });
    await scene(size, "chart indicators menu", async () => {
      await openClean(size);
      await openMenu("indicators");
      await audited(size, "chart indicators menu", { scopes: ['[data-strip-menu-list="indicators"]'], probeScope: '[data-strip-menu-list="indicators"]' });
    });
    await scene(size, "layouts save as", async () => {
      await openClean(size);
      await layoutsMenuPress("[data-layouts-manage]");
      await appears('[data-ws-dialog="manager"]', "the layouts manager");
      await click("[data-manager-save-as]");
      await appears('[data-ws-dialog="save"]', "the Save As dialog");
      await audited(size, "layouts save as", { scopes: ['[data-ws-dialog="save"]'], probeScope: '[data-ws-dialog="save"]' });
    });
    await scene(size, "layouts manager", async () => {
      await openClean(size);
      // three saved layouts: the rows the manager is for
      for (const [name, preset] of [["Morning scalp", "scalper"], ["Order flow", "orderflow"], ["Quiet day", "clean"]]) await desk.post("/api/layouts/save", { name, layout: { v: 2, workspace: captureWorkspace(presetWorkspace(preset)) } });
      await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts.length === 3, { what: "the saved layouts" });
      await layoutsMenuPress("[data-layouts-manage]", 3);
      await desk.page.waitFor(() => document.querySelectorAll("[data-manager-row]").length === 3, { what: "the manager's rows" });
      await audited(size, "layouts manager", { scopes: ['[data-ws-dialog="manager"]'], probeScope: '[data-ws-dialog="manager"]' });
    });
    await scene(size, "layouts manager many", async () => {
      await openClean(size);
      // twelve saved layouts: the body of the dialog scrolls, once, between its header and its foot
      for (let i = 1; i <= 12; i += 1) await desk.post("/api/layouts/save", { name: `Layout ${String(i).padStart(2, "0")}`, layout: { v: 2, workspace: captureWorkspace(presetWorkspace(i % 2 ? "scalper" : "orderflow")) } });
      await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts.length === 12, { what: "the saved layouts" });
      await layoutsMenuPress("[data-layouts-manage]", 12);
      await desk.page.waitFor(() => document.querySelectorAll("[data-manager-row]").length === 12, { what: "the manager's rows" });
      await audited(size, "layouts manager many", { scopes: ['[data-ws-dialog="manager"]'], probeScope: '[data-ws-dialog="manager"]' });
    });
    await scene(size, "add panel menu", async () => {
      await openClean(size);
      await click("[data-add-panel]");
      await appears("[data-add-panel-menu]", "the Add panel menu");
      await audited(size, "add panel menu", { scopes: ["[data-add-panel-menu]"], probeScope: "[data-add-panel-menu]" });
    });
  });
}

// ---- 4. the bottom panel's dialogs: the rule editor, the larger Analytics, the Stop desk question

const bottomTab = async (id) => {
  const strip = '[data-bottom-panel] [role="tablist"]';
  if (await desk.page.evaluate((s) => document.querySelector(s)?.offsetParent != null, `${strip} [data-tab="${id}"]`)) await click(`${strip} [data-tab="${id}"]`);
  else {
    await desk.press("^More", strip);
    await appears("[data-bottom-more-menu]", "the More menu");
    await click(`[data-bottom-more-menu] [data-more-item="${id}"]`);
  }
  await desk.run(2);
};

for (const size of SIZES) {
  test(`${tag(size)}: the bottom panel's dialogs: the rule editor, the larger Analytics and the Stop desk question`, { skip }, async () => {
    await scene(size, "rule editor", async () => {
      await openClassic(size, { labs: true });
      await bottomTab("rules");
      await desk.press("^New rule$", "[data-rules-tab]");
      await appears("[data-rule-editor]", "the rule editor");
      await audited(size, "rule editor", { scopes: ["[data-rule-editor]"], probeScope: "[data-rule-editor]" });
      // the fullest editor: every trigger and every action it takes
      for (let i = 0; i < 5; i += 1) await desk.press("^Add trigger$", "[data-rule-editor]");
      for (let i = 0; i < 3; i += 1) await desk.press("^Add action$", "[data-rule-editor]");
      await desk.settled();
      await audited(size, "rule editor full", { scopes: ["[data-rule-editor]"], probeScope: "[data-rule-editor]" });
    });

    await scene(size, "analytics expanded", async () => {
      await openClassic(size, { labs: true });
      await trade();
      await bottomTab("analytics");
      await appears("[data-analytics-view] [data-metric='net']", "the analytics figures");
      await desk.press("^Expand$", "[data-bottom-panel]");
      const BIG = '[role="dialog"][aria-label="Analytics"]';
      await appears(`${BIG} [data-metric="net"]`, "the larger analytics window");
      await audited(size, "analytics expanded", { scopes: [BIG], probeScope: BIG });
    });

    // a second desk in the background, and the question that stops it
    await scene(size, "stop desk dialog", async () => {
      await openClassic(size);
      await twoAccounts();
      await desk.run(4);
      await bottomTab("desks");
      await appears("[data-desks-panel]", "the DESKS tab");
      await desk.post("/api/desks/start", { address: B });
      await desk.run(6);
      await desk.page.waitFor(() => [...document.querySelectorAll("[data-desk] button")].some((b) => /^Stop$/.test(b.textContent.trim())), { what: "a Stop button" });
      await desk.page.click(() => [...document.querySelectorAll("[data-desk] button")].find((b) => /^Stop$/.test(b.textContent.trim())));
      await appears(".modal", "the Stop desk dialog");
      await audited(size, "stop desk dialog", { scopes: [".modal"], probeScope: ".modal" });
    });
  });
}

// ---- 5. the classic page's left panel on each of its tabs

/** The left column's view: the narrow window has tabs, the wide one a list above the card, whose segments switch the view. */
async function leftView([width], view) {
  if (width <= 1366) await click(`[data-left-tab="${view}"]`);
  else if (view !== "markets") await desk.press(`^${{ book: "Book", dom: "DOM", tape: "Tape", xray: "X-Ray" }[view]}$`, "aside[data-left-column]");
  await desk.run(4);
  await desk.settled();
}

for (const size of SIZES) {
  test(`${tag(size)}: the left panel of the classic page: BOOK, DOM, TAPE, X-RAY and MARKETS, the X-Ray dossier, MARKETS with no match`, { skip }, async () => {
    await scene(size, "left book", async () => {
      await openClassic(size);
      await leftView(size, "book");
      await desk.page.waitFor(() => document.querySelectorAll("[data-book-row]").length > 4, { what: "the book" });
      await audited(size, "left book", { scopes: ["aside[data-left-column]"] });
    });
    await scene(size, "left dom", async () => {
      await openClassic(size);
      await leftView(size, "dom");
      await desk.page.waitFor(() => document.querySelectorAll("[data-ladder-row]").length > 8, { what: "the ladder" });
      await audited(size, "left dom", { scopes: ["aside[data-left-column]"] });
    });
    await scene(size, "left tape", async () => {
      await openClassic(size);
      await leftView(size, "tape");
      await appears("[data-whale-filter]", "the whale filter");
      await audited(size, "left tape", { scopes: ["aside[data-left-column]"] });
    });
    await scene(size, "left xray", async () => {
      await openClassic(size);
      await leftView(size, "xray");
      await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length > 3, { what: "the X-Ray tape" });
      await audited(size, "left xray", { scopes: ["aside[data-left-column]"] });
    });
    await scene(size, "xray dossier", async () => {
      await openClassic(size);
      await leftView(size, "xray");
      await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length > 3, { what: "the X-Ray tape" });
      await click("[data-xray-row]");
      await appears("[data-dossier]", "the dossier");
      await desk.run(4);
      await audited(size, "xray dossier loading", { scopes: ["[data-dossier]"] });
      // the account read: its positions and recent trades in place of the skeleton
      for (let i = 0; i < 80; i += 1) {
        if (await desk.page.evaluate(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready")) break;
        await desk.run(4);
        await new Promise((done) => setTimeout(done, 30));
      }
      assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier]")?.dataset.dossierState), "ready", "the dossier is read");
      await audited(size, "xray dossier", { scopes: ["[data-dossier]"] });
    });
    await scene(size, "left markets", async () => {
      await openClassic(size);
      await leftView(size, "markets");
      await desk.page.waitFor(() => document.querySelectorAll("[data-market-list] [data-market-row]").length >= 6, { what: "the market list" });
      await audited(size, "left markets", { scopes: ["aside[data-left-column]"] });
    });
    await scene(size, "markets no match", async () => {
      await openClassic(size);
      await leftView(size, "markets");
      await desk.typeInto('input[placeholder="Search market"]', "zzzxx");
      await appears("[data-market-list] [data-empty-state]", "the empty state");
      await audited(size, "markets no match", { scopes: ["aside[data-left-column]"] });
    });
  });
}

// ---- 6. Pairs / Spread in its Spot-Perp Carry mode

for (const size of SIZES) {
  test(`${tag(size)}: Pairs / Spread in Spot-Perp Carry`, { skip }, async () => {
    await scene(size, "pairs carry", async () => {
      await openClassic(size, { labs: true });
      await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
      await desk.press("^Spot-Perp Carry$", "main");
      await desk.run(6);
      await audited(size, "pairs carry");
    });
    // a Cash & Carry pair open: the card of the pair, its ledger and its hedge tiles
    await scene(size, "pairs carry open", async () => {
      await openClassic(size, { labs: true });
      await desk.post("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
      await desk.run(300);
      await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().pairs.some((p) => p.config.kind === "carry" && p.state === "open"), { what: "the carry open", timeout: 15_000 });
      await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
      await desk.press("^Spot-Perp Carry$", "main");
      await desk.run(6);
      await appears("[data-pair-ledger]", "the pair card");
      await audited(size, "pairs carry open");
    });
  });
}

// ---- 7. the two window banners (as tests/v121-window-banners.test.mjs makes them)

const send = (message) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);
/** the sandbox answers the takeover as a core with one other window would: held until the test lets it go */
async function holdTakeover() {
  await desk.page.evaluate(() => {
    const transport = window.__KERF_TRANSPORT__;
    if (!window.__realFetch) window.__realFetch = transport.fetch;
    window.__takeovers = [];
    window.__release = null;
    transport.fetch = (path, init) => {
      if (path !== "/api/ui/takeover") return window.__realFetch(path, init);
      window.__takeovers.push(JSON.parse(init.body));
      return new Promise((resolve) => {
        window.__release = (ok) => resolve({ status: ok ? 200 : 500, json: () => Promise.resolve(ok ? { ok: true, data: {} } : { ok: false, error: "the other window did not let go" }) });
      });
    };
  });
}

for (const size of SIZES) {
  test(`${tag(size)}: the two window banners: the note of the window in control and the amber view-only banner`, { skip }, async () => {
    await scene(size, "banner view only", async () => {
      await openClassic(size);
      await desk.run(6);
      await send({ t: "ui_sessions", count: 2, controller: 999 });
      await appears("[data-session-banner]", "the view-only banner");
      await audited(size, "banner view only");
    });
    await scene(size, "banner controlling", async () => {
      await openClassic(size);
      await desk.run(6);
      await send({ t: "ui_sessions", count: 2, controller: 999 });
      await appears("[data-session-banner]", "the view-only banner");
      // Take Control Here: the core lets this window take it, and says so
      await holdTakeover();
      await click("[data-take-control]");
      await desk.page.waitFor(() => window.__takeovers.length === 1, { what: "the takeover request" });
      await desk.page.evaluate(() => window.__release(true));
      const taken = await desk.page.evaluate(() => window.__takeovers);
      await send({ t: "ui_sessions", count: 2, controller: taken[0].connection });
      await desk.page.waitFor(() => document.querySelector("[data-session-note]") !== null && document.querySelector("[data-session-banner]") === null, { what: "the note of the window in control" });
      await audited(size, "banner controlling");
    });
  });
}

// ---- 8. FLATTEN ALL that could not read a dex (as tests/v121-flatten-unverified.test.mjs makes it)

for (const size of SIZES) {
  test(`${tag(size)}: the amber FLATTEN ALL unverified alert`, { skip }, async () => {
    await scene(size, "flatten unverified", async () => {
      await openClassic(size);
      await desk.page.evaluate(() => {
        window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" && m.flatten ? { ...m, flatten: { ...m.flatten, unread_dexs: ["xyz", ""], last: { state: "unverified", unread_dexs: ["xyz", ""] } } } : m);
      });
      await desk.run(2);
      await appears("[data-flatten-unverified]", "the FLATTEN ALL unverified strip");
      await audited(size, "flatten unverified");
    });
  });
}

// ---- 9. Setup, Feeds & MCP: the consent of the read-only market feeds

for (const size of SIZES) {
  test(`${tag(size)}: the consent dialog of the read-only market feeds`, { skip }, async () => {
    await scene(size, "feeds consent", async () => {
      await openClassic(size);
      await click("header [data-setup-button]");
      await appears("[data-setup]", "Setup");
      await desk.page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
      await desk.page.waitFor(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]') !== null, { what: "the feeds tab" });
      await desk.run(2);
      await desk.page.evaluate(() => document.querySelector('[data-setup-control="reference-feeds"]').scrollIntoView({ block: "center" }));
      await desk.page.click(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]'));
      await appears("[data-reference-consent]", "the consent dialog");
      await audited(size, "feeds consent", { scopes: ["[data-reference-consent]"], probeScope: "[data-reference-consent]" });
    });
  });
}

// ---- what the tour found

test("the screens of this tour hold the audit's rules: no finding", { skip }, () => {
  assert.deepEqual(findings, [], `${findings.length} findings:\n${findings.join("\n")}`);
});
