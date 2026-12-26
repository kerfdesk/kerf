// v1.2.1, the Connect wallet wizard and the page the desk opens in the system browser, in headless Chrome on the desk's simulated core.
//
// The core's answers for the onboarding routes are replaced in the page by a fake that records every call (the simulated core has no
// connect-link, no check, and its account route approves everything at once), and `window.ethereum` is a fake wallet that answers
// eth_requestAccounts, eth_chainId and eth_signTypedData_v4 (set by a script that runs before the page's own, `?wallet=1`). A page with
// `?real=1` or `?wallet=1` is a real desk's: its core says it is not the sandbox. Every test fails on any pageerror or console.error.
//
// What is checked: the CONNECT WALLET chip opens the wizard on step 1 (not Setup; a first start opens no dialog, that is in
// v123-first-run.test.mjs); Paper closes it; step 2 validates as typed and Continue posts the address; step 3 hands the link to the system
// browser once, copies it, follows `hello` through "1 of 2" and "2 of 2" to Connected, where it stays until Done or Go LIVE, checks the status on request; a desk with a wallet signs right in the wizard; the page of the system browser
// asks exactly two signatures in order, says where each stands, keeps a plain message and a Retry when the wallet refuses; Esc, the veil,
// Back and Open full Setup; the layout holds at 1920x1080 and 1280x720 on every step.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

const MAIN = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const AGENT = "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9";
const LINK = "http://127.0.0.1:8787/connect-wallet?token=abc123";
const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;

let desk;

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
        if (method === "eth_signTypedData_v4") {
          if (window.__WALLET__.reject) throw { code: 4001, message: "User rejected the request." };
          if (window.__WALLET__.hold) {
            // holds this one signature until the test lets it go (a test looks at the page while the wallet is asked)
            window.__WALLET__.hold = false;
            await new Promise((resolve) => { window.__WALLET__.release = () => { window.__WALLET__.release = null; resolve(); }; });
          }
          return "0x" + "ab".repeat(65);
        }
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

/** An account that is set up and approved: the wizard says Connected. */
const SET_UP = `(() => {
  window.__HELLO__ = { account: "${MAIN}", account_role: { kind: "master" }, accounts: [{ name: "Main", address: "${MAIN}" }], agent: "${AGENT}", agent_approved: true, builder: { approved_tenths: 5, active: true, max_fee_bps: 0.5 } };
})()`;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-wizard");
  await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: INJECT });
});

after(async () => {
  await desk?.stop();
});

const frame = () => desk.frame();

/**
 * A first visit (nothing kept in the browser) at `query`/`hash`; `setup` runs in the page once the core is up (the fake core's answers and
 * what its hello says), and the desk says its hello again.
 */
async function visit({ width = 1280, height = 720, query = "", hash = "", setup = "", prefs = {}, firstStart = false, wizard = hash === "" } = {}) {
  const { page } = desk;
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${desk.server.url}/no-desk.html`);
  // a desk that was welcomed before (the settings say so), unless the test is of the first start itself: the first start puts a desk with no account on the CLEAN workspace
  const stored = firstStart || "kerf.sandbox.prefs" in prefs ? prefs : { ...prefs, "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { setup: { v: 1, tab: "account", level: "basic", welcomed: true } } }) };
  await page.evaluate((values) => {
    localStorage.clear();
    sessionStorage.clear();
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
  }, stored);
  await page.goto(`${desk.server.url}/?seed=42&frozen=1${query}${hash}`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && (document.querySelector('nav[aria-label="Main tabs"] [role="tab"]') !== null || document.querySelector("[data-workspace]") !== null || document.querySelector("[data-connect-wallet]") !== null), { what: "the desk on its simulated core" });
  if (setup) {
    await page.evaluate(setup);
    await page.evaluate(() => window.__push());
  }
  await desk.run(4);
  // the wizard is opened the way a person opens it: the CONNECT WALLET chip of the top bar (a desk with an account has no such chip)
  if (wizard && (await desk.exists("[data-hdr-account][data-account-state=none]"))) await click("[data-hdr-account][data-account-state=none]");
}

const WIZARD = "[data-connect-wizard]";
const waitStep = (step) => desk.page.waitFor((s) => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === s, { args: [step], what: `the wizard on step "${step}"`, timeout: 10_000 });
const waitClosed = () => desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed", timeout: 10_000 });
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const words = (selector) => desk.text(selector);
const waitWords = (selector, text) =>
  desk.page.waitFor((s, t) => (document.querySelector(s)?.innerText ?? "").replace(/\s+/g, " ").includes(t), { args: [selector, text], what: `"${text}" in ${selector}`, timeout: 10_000 });
/** What the desk's hello says now: merged into the fake core's hello, and sent. */
const tell = (patch) =>
  desk.page.evaluate((p) => {
    const { builder, ...rest } = p;
    Object.assign(window.__HELLO__, rest);
    if (builder) window.__HELLO__.builder = { ...window.__HELLO__.builder, ...builder };
    window.__push();
  }, patch);
const calls = (route) => desk.page.evaluate((r) => window.__CALLS__.filter((c) => c.path === r), route);
const walletCalls = () => desk.page.evaluate(() => window.__WALLET_LOG__.map((c) => c.method));
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const dots = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-wizard-dot]")].map((el) => [el.dataset.wizardDot, el.dataset.state]));
const signatures = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-wizard-signature]")].map((el) => [el.dataset.wizardSignature, el.dataset.state]));
const progress = () => desk.page.evaluate(() => ({ phase: document.querySelector("[data-wizard-progress]")?.dataset.phase, text: document.querySelector("[data-wizard-progress]")?.innerText.replace(/\s+/g, " ").trim() }));
/** the focus is inside the dialog, and the dialog neither scrolls nor hangs out of the window */
const holds = () =>
  desk.page.evaluate(() => {
    const veil = document.querySelector("[data-connect-wizard]");
    const dialog = veil.querySelector(".modal");
    const body = veil.querySelector(".modal-body");
    const r = dialog.getBoundingClientRect();
    return { veilScroll: veil.scrollHeight - veil.clientHeight, bodyScroll: body.scrollHeight - body.clientHeight, whole: r.top >= 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, width: Math.round(r.width) };
  });
const check = async (where) => {
  await desk.probe(where, WIZARD);
  const fits = await holds();
  assert.equal(fits.whole, true, `${where}: the dialog is on screen`);
  assert.ok(fits.veilScroll <= 1, `${where}: the dialog does not scroll the page`);
  assert.ok(fits.bodyScroll <= 1, `${where}: the body needs no scrollbar`);
  assert.ok(fits.width >= 560 && fits.width <= 720, `${where}: about 720 px wide (${fits.width})`);
};

/** From the first step to the address of the saved account's step: the wallet card, then the address typed and answered. */
async function toAddress() {
  await waitStep("mode");
  await click("[data-wizard-choice=wallet]");
  await waitStep("address");
}
async function typeAddress(value) {
  await desk.typeInto("[data-wizard-address]", value);
}
const lineOf = () => desk.page.evaluate(() => ({ state: document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine, text: document.querySelector("[data-wizard-address-line]")?.innerText.replace(/\s+/g, " ").trim() }));

// ---------------------------------------------------------------------------------------------
// the first start

test("the CONNECT WALLET chip opens the wizard on step 1, not Setup; Try Paper Mode Now closes it into the desk in Paper and it does not open again on a reload", { skip }, async () => {
  await visit({ query: "&real=1" });
  await waitStep("mode");
  assert.equal(await desk.exists("[data-setup]"), false, "not Setup");
  assert.deepEqual(await dots(), [["mode", "current"], ["address", "todo"], ["approve", "todo"]], "the header says where you are");
  assert.match(await words("[data-wizard-heading]"), /^Choose how to start/i);
  const paper = await words("[data-wizard-choice=paper]");
  assert.match(paper, /Try Paper now/i);
  assert.match(paper, /live Hyperliquid book/i);
  assert.match(paper, /No wallet/i);
  assert.match(await words("[data-wizard-heading]"), /Nothing reaches the exchange until you go live\./i, "one line that says nothing is sent");
  assert.match(await words("[data-wizard-choice=watch]"), /Watch an address.*nothing signed or sent/i, "the third way in: read only");
  const wallet = await words("[data-wizard-choice=wallet]");
  assert.match(wallet, /Connect a Hyperliquid wallet/i);
  assert.match(wallet, /The private key never leaves the wallet\./);
  // the step takes the focus on its next frame: wait for it instead of asking in the same frame
  // owner 20.12: the wallet leads (first, lime frame, focused: Enter takes it), then Watch, then PAPER last
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-wizard-choice]")].map((e) => e.dataset.wizardChoice)), ["wallet", "watch", "paper"]);
  await desk.page.waitFor(() => document.querySelector("[data-wizard-choice=wallet]") === document.activeElement, { what: "the focus on the wallet card" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[role=dialog]").getAttribute("aria-modal")), "true");
  // Paper: the wizard closes, the desk is in PAPER and works, nothing was sent anywhere
  await desk.clearRequests();
  await click("[data-wizard-choice=paper]");
  await waitClosed();
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper");
  assert.equal(await desk.exists("[data-setup]"), false);
  assert.equal((await desk.requests("/api/session")).length + (await desk.requests("/api/onboarding/account")).length, 0, "nothing is sent for Paper");
  // a reload of the same page: it does not come back by itself
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&real=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-mode-chip]") !== null, { what: "the desk again" });
  await desk.run(8);
  assert.equal(await desk.exists(WIZARD), false, "it does not reopen by itself");
  assert.deepEqual(errors(), []);
});

test("a desk that is set up never opens the wizard by itself, and the sandbox of /demo does not either", { skip }, async () => {
  // a real desk that has an account from its first hello (the simulated core's own account preset)
  await visit({ query: "&real=1&account=1", wizard: false });
  await desk.run(8);
  assert.equal(await desk.exists(WIZARD), false, "an account is bound");
  await visit({ wizard: false });
  await desk.run(8);
  assert.equal(await desk.exists(WIZARD), false, "/demo does not ask for a dialog");
  assert.deepEqual(errors(), []);
});

test("in the sandbox the wallet card opens the Download KERF lock and the wizard stays under it; Paper just closes the wizard", { skip }, async () => {
  await visit({});
  await waitStep("mode");
  assert.match(await words("[data-wizard-choice=paper]"), /simulated market/i, "it does not say real data in the simulation");
  await click("[data-wizard-choice=wallet]");
  await desk.page.waitFor(() => document.querySelector('[data-demo-lock="wallet"]') !== null, { what: "the lockdown modal" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep), "mode", "still on step 1");
  // Esc shuts the lock only; the next Esc shuts the wizard
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "the lock closed" });
  assert.equal(await desk.exists(WIZARD), true, "the first Esc closed the lock only");
  await click("[data-wizard-choice=paper]");
  await waitClosed();
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper");
  assert.equal((await desk.requests("/api/onboarding/account")).length, 0);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// step 2: the address

test("step 2 validates as you type, says exactly what is wrong, looks the address up and Continue posts it", { skip }, async () => {
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await toAddress();
  assert.deepEqual(await dots(), [["mode", "done"], ["address", "current"], ["approve", "todo"]]);
  assert.match(await words("[data-wizard-heading]"), /^Connect your wallet/i);
  assert.match(await words("[data-wizard-key-caption]"), /^Your private key never leaves your wallet\.$/);
  // the wallet leads (v1.3.0): its button has the focus, the field is the second way in, and Continue comes with the first key typed
  await desk.page.waitFor(() => document.querySelector("[data-wizard-open-browser]") === document.activeElement, { what: "the focus on the wallet's button" });
  assert.deepEqual(await desk.page.evaluate(() => [document.querySelector("[data-wizard-continue]"), document.querySelector("[data-wizard-why]")]), [null, null]);
  // the optional link of a person who has no account yet: what the code gives, and who gains by it
  assert.match(await desk.text("[data-wizard-new-account]"), /^No Hyperliquid account yet\? Open one with the code KERF.*\(optional\): 4% off .*first \$25M.*pays KERF a part of its fees/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-new-account] [data-external-link]").dataset.externalLink), "https://app.hyperliquid.xyz/join/KERF");
  if (process.env.KERF_SHOTS) await desk.page.screenshot(path.join(process.env.KERF_SHOTS, "wizard-address.png"));
  const continueOff = () => desk.page.evaluate(() => document.querySelector("[data-wizard-continue]").disabled);
  // nothing typed: what the field is for
  assert.deepEqual(await lineOf(), { state: "empty", text: "For a sub-account, or a wallet that is not in this computer's browser." });
  // what is wrong, as typed
  const wrong = [
    ["8c967e73e7b15087c42a10d344cff4c96d877f1d", "bad", "Missing 0x: an address starts with 0x."],
    ["0x8c967e", "bad", "Too short: 6 of 40 characters after 0x."],
    ["0x8c96zz", "bad", '"z" is not a hex digit (0-9, a-f), character 7.'],
    [`${MAIN}ab`, "bad", "Too long: 42 characters after 0x, an address has 40."],
    [`0x${"ab".repeat(32)}`, "bad", "That looks like a private key (64 characters). Never paste a private key anywhere. Use your public address: 0x and 40 characters."],
  ];
  for (const [typed, state, message] of wrong) {
    await typeAddress(typed);
    assert.deepEqual(await lineOf(), { state, text: message }, typed);
    assert.equal(await continueOff(), true, `Continue is off for ${typed.slice(0, 12)}`);
    assert.equal(await words("[data-wizard-why]"), "Fix the address to continue.");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-address]").getAttribute("aria-invalid")), "true");
  }
  // a whole address: Hyperliquid is asked, then its answer is shown, then Continue is on
  await typeAddress(MAIN);
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the address" });
  assert.match((await lineOf()).text, /^✓\s*Master account · \$[\d,]+\.\d\d available$/);
  assert.equal(await continueOff(), false);
  assert.equal(await words("[data-wizard-why]"), "", "nothing to explain");
  await desk.clearRequests();
  await click("[data-wizard-continue]");
  await waitStep("approve");
  assert.deepEqual((await calls("/api/onboarding/account")).map((c) => c.body), [{ address: MAIN }], "Continue saves the address as the account, once");
  assert.deepEqual(await dots(), [["mode", "done"], ["address", "done"], ["approve", "current"]]);
  // the account that is saved is shown filled in, and Continue then saves nothing
  await click("[data-wizard-back]");
  await waitStep("address");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-address]").value), MAIN, "the saved account is filled in");
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the saved address" });
  await click("[data-wizard-continue]");
  await waitStep("approve");
  assert.equal((await calls("/api/onboarding/account")).length, 1, "the same address is not saved twice");
  assert.deepEqual(errors(), []);
});

test("an address Hyperliquid refuses cannot be continued, and a look-up that fails still lets a whole address through", { skip }, async () => {
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    window.__PREVIEW__ = "refuse";
    transport.fetch = (path, init) => {
      if (path !== "/api/accounts/preview") return real(path, init);
      const body = JSON.parse(init.body);
      if (window.__PREVIEW__ === "fail") return Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, error: "no answer from the local KERF engine" }) });
      const answer = { address: body.address, network: "mainnet", role: { kind: "unsupported", reason: "it is a vault" }, balance: null, mode_label: null, saved: false, name: null };
      return Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true, data: answer }) });
    };
  });
  await toAddress();
  await typeAddress(MAIN);
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "refused", { what: "the refusal" });
  assert.equal((await lineOf()).text, "This address cannot trade: it is a vault");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-continue]").disabled), true);
  assert.equal(await words("[data-wizard-why]"), "This address cannot trade.");
  await desk.page.evaluate(() => {
    window.__PREVIEW__ = "fail";
  });
  await typeAddress(`${MAIN.slice(0, -1)}e`);
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "failed", { what: "the failed look-up" });
  assert.match((await lineOf()).text, /^Hyperliquid could not be asked right now\. The address is valid and can still be used\./);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-continue]").disabled), false, "the address is valid: it can be used");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// step 3: the hand-off to the system browser

/** Opens the wizard of an account that is saved and not approved yet, on step 3. */
async function toApprove(options = {}) {
  await visit({ query: "&real=1", setup: EMPTY_DESK, ...options });
  await toAddress();
  await typeAddress(MAIN);
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the address" });
  await click("[data-wizard-continue]");
  await waitStep("approve");
}

test("step 3 hands the link to the system browser once, copies it on request, and says plainly what is waited for", { skip }, async () => {
  await toApprove();
  assert.match(await words("[data-wizard-heading]"), /^Approve a trade-only key/i);
  assert.match(await words("[data-wizard-heading]"), /not in this window/i, "the desk's window has no wallet extension: it says so");
  // the two signatures, each with its one line of why, honestly counted
  assert.deepEqual(await signatures(), [["approveAgent", "waiting"], ["approveBuilderFee", "waiting"]]);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-wizard-signature]")].map((el) => el.querySelector("[data-wizard-signature-count]").textContent.trim())), ["1 of 2", "2 of 2"]);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-wizard-signature-reason]")].map((el) => el.textContent.trim())), [
    "Lets KERF place and cancel orders for you. It can never withdraw.",
    "At most 0.5 bps, and only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.",
  ]);
  // nothing is waited for before the page was opened
  assert.deepEqual(await progress(), { phase: "idle", text: "Two signatures to approve" });
  assert.match(await words("[data-wizard-mode-hint]"), /switch between Paper and Live with the switch in the top bar\. Live always asks you to confirm first\./);
  assert.match(await words("[data-wizard-open-browser]"), /Open in Chrome \/ Default Browser/i);
  assert.equal(await desk.exists("[data-wizard-connect]"), false, "no wallet in this window: no button that signs here");

  // Open in Browser: one request, the notice, the waiting state
  await click("[data-wizard-open-browser]");
  await waitWords("[data-wizard-link-note]", "Continue in your browser. The link works once, for 10 minutes.");
  assert.deepEqual((await calls("/api/onboarding/connect-link")).map((c) => c.body), [{ open: true }], "one request, asking the core to open it");
  assert.deepEqual(await progress(), { phase: "waiting", text: "Waiting for your wallet…" });
  assert.deepEqual(await signatures(), [["approveAgent", "sign"], ["approveBuilderFee", "waiting"]], "the first signature is the one asked for");

  // Copy link: the core opens nothing and the link is on the clipboard
  await click("[data-wizard-copy-link]");
  await waitWords("[data-wizard-link-note]", "Link copied.");
  assert.deepEqual((await calls("/api/onboarding/connect-link")).map((c) => c.body), [{ open: true }, { open: false }]);
  assert.deepEqual(await desk.page.evaluate(() => window.__COPIED__), [LINK], "the link of the answer, whole");
  assert.match(await words("[data-wizard-link-note]"), /Paste it into the browser that has your wallet\. It works once, for 10 minutes\./);
  assert.deepEqual(errors(), []);
});

test("a core that cannot open the page or hand the link back says so in plain words; an older core without a link says to use the button", { skip }, async () => {
  await toApprove();
  await desk.page.evaluate(() => {
    window.__FAKE__["/api/onboarding/connect-link"] = () => {
      throw new Error("KERF is shutting down: nothing new starts");
    };
  });
  await click("[data-wizard-open-browser]");
  await desk.page.waitFor(() => document.querySelector("[data-wizard-problem]") !== null, { what: "the problem" });
  assert.equal(await words("[data-wizard-problem-title]"), "The wallet page did not open");
  assert.match(await words("[data-wizard-problem-fix]"), /Press the button again/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-open-browser]").disabled), false, "the button is back for another try");
  // an older core: the link is not in the answer
  await desk.page.evaluate(() => {
    window.__FAKE__["/api/onboarding/connect-link"] = () => ({ opened: false, expires_s: 600, page: "/connect-wallet" });
  });
  await click("[data-wizard-copy-link]");
  await desk.page.waitFor(() => (document.querySelector("[data-wizard-problem-fix]")?.textContent ?? "").includes("cannot hand the link back"), { what: "the older core's words" });
  assert.deepEqual(await desk.page.evaluate(() => window.__COPIED__), [], "nothing was copied");
  assert.deepEqual(errors(), []);
});

test("the wizard follows the desk's own pushes: Waiting -> 1 of 2 Agent approved -> 2 of 2 Builder fee approved -> Connected, and stays there until Done or Go LIVE", { skip }, async () => {
  await toApprove();
  await click("[data-wizard-open-browser]");
  await waitWords("[data-wizard-link-note]", "Continue in your browser");
  // the agent key is made on this machine while the page runs: the address shows, nothing is approved
  await tell({ agent: AGENT, agent_approved: false });
  await waitWords("[data-wizard-agent]", "0xa9a9...a9a9");
  assert.deepEqual(await progress(), { phase: "waiting", text: "Waiting for your wallet…" });
  // the first signature is in
  await tell({ agent_approved: true });
  await waitWords("[data-wizard-progress]", "1 of 2 Agent approved");
  assert.equal((await progress()).phase, "partial");
  assert.deepEqual(await signatures(), [["approveAgent", "done"], ["approveBuilderFee", "sign"]]);
  assert.equal(await desk.exists(WIZARD), true);
  // the second
  await tell({ builder: { approved_tenths: 5 } });
  await waitWords("[data-wizard-progress]", "2 of 2 Builder fee approved");
  assert.deepEqual(await signatures(), [["approveAgent", "done"], ["approveBuilderFee", "done"]]);
  // Connected: a PAPER desk stays on it, with Go LIVE and Done as the two ways on (a window that closed after a second was no door to LIVE)
  await waitStep("connected");
  assert.match(await words("[data-wizard-heading]"), /^Connected ✓/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-connected]").dataset.wizardConnected), "shown");
  assert.deepEqual(await dots(), [["mode", "done"], ["address", "done"], ["approve", "done"]]);
  await new Promise((resolve) => setTimeout(resolve, 2600));
  assert.equal(await desk.exists(WIZARD), true, "it did not close by itself");
  assert.equal(await desk.exists("[data-wizard-go-live]"), true, "Go LIVE is there");
  await click("[data-wizard-done]");
  await waitClosed();
  assert.equal(await desk.exists("[data-setup]"), false, "the desk is in front, not Setup");
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper", "the desk stays in Paper");
  assert.deepEqual(errors(), []);
});

test("both approvals in one push say 2 of 2 and then Connected; a build with no builder fee asks one signature and says 1 of 1", { skip }, async () => {
  await toApprove();
  await tell({ agent: AGENT, agent_approved: true, builder: { approved_tenths: 5 } });
  await waitStep("connected");
  // a PAPER desk stays on Connected: Done is the way out (a desk that is LIVE already closes itself)
  await click("[data-wizard-done]");
  await waitClosed();
  // no builder fee in this build
  await toApprove({ setup: `${EMPTY_DESK}; window.__HELLO__.builder = { active: false, approved_tenths: null, max_fee_bps: 0 }` });
  assert.deepEqual(await signatures(), [["approveAgent", "waiting"]], "one signature");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-signature-count]").textContent.trim()), "1 of 1");
  assert.deepEqual(await progress(), { phase: "idle", text: "One signature to approve" });
  await tell({ agent: AGENT, agent_approved: true });
  await waitWords("[data-wizard-progress]", "1 of 1 Agent approved");
  await waitStep("connected");
  // a PAPER desk stays on Connected: Done is the way out (a desk that is LIVE already closes itself)
  await click("[data-wizard-done]");
  await waitClosed();
  assert.deepEqual(errors(), []);
});

test("Already approved? Check status asks the core to read Hyperliquid now and says what it found", { skip }, async () => {
  await toApprove();
  const answer = (over) =>
    desk.page.evaluate((o) => {
      window.__FAKE__["/api/onboarding/check"] = () => ({ account: o.account ?? null, agent: o.agent ?? null, agent_approved: o.agent_approved ?? null, fee_approved: o.fee_approved ?? null });
    }, over);
  const ask = async (expected) => {
    await click("[data-wizard-check]");
    await waitWords("[data-wizard-check-result]", expected);
  };
  await answer({ account: MAIN, agent: null });
  await ask("No trading agent exists yet.");
  await answer({ account: MAIN, agent: AGENT, agent_approved: false, fee_approved: false });
  await ask("Hyperliquid does not show the agent as approved yet.");
  await answer({ account: MAIN, agent: AGENT, agent_approved: true, fee_approved: false });
  await ask("The agent is approved. The builder fee is not yet: approve it in your wallet.");
  await answer({ account: MAIN, agent: AGENT, agent_approved: null, fee_approved: null });
  await ask("Hyperliquid did not answer in time.");
  assert.equal((await calls("/api/onboarding/check")).length, 4, "one request per press");
  // everything is in place: it says so, and the fresh hello that follows takes the wizard to Connected
  await answer({ account: MAIN, agent: AGENT, agent_approved: true, fee_approved: true });
  await desk.page.evaluate(() => {
    const was = window.__FAKE__["/api/onboarding/check"];
    window.__FAKE__["/api/onboarding/check"] = (body) => {
      window.__HELLO__.agent = "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9";
      window.__HELLO__.agent_approved = true;
      window.__HELLO__.builder = { ...window.__HELLO__.builder, approved_tenths: 5 };
      window.__push();
      return was(body);
    };
  });
  await ask("Both approvals are in place.");
  await waitStep("connected");
  // a PAPER desk stays on Connected: Done is the way out (a desk that is LIVE already closes itself)
  await click("[data-wizard-done]");
  await waitClosed();
  assert.deepEqual(errors(), []);
});

test("approvals that were all in before the wizard came to step 3 are Connected, not another wait; it stays until Done, and Use another address goes back to step 2", { skip }, async () => {
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await waitStep("mode");
  // the account and both approvals arrive while the wizard is on its first step (a wallet connected from the other window)
  await tell({ account: MAIN, account_role: { kind: "master" }, accounts: [{ name: "Main", address: MAIN }], agent: AGENT, agent_approved: true, builder: { approved_tenths: 5 } });
  await click("[data-wizard-choice=wallet]");
  await waitStep("address");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-address]").value), MAIN, "the saved account is filled in");
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the saved address" });
  await click("[data-wizard-continue]");
  await waitStep("connected");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-connected]").dataset.wizardConnected), "shown", "no automatic close: nobody was waiting");
  assert.match(await words("[data-wizard-heading]"), /^Connected ✓/);
  assert.match(await words("[data-wizard-summary]"), /Account\s+0x8c96\.\.\.7f1d/);
  assert.match(await words("[data-wizard-summary]"), /Trading agent\s+0xa9a9\.\.\.a9a9/);
  assert.match(await words("[data-wizard-summary]"), /It can never withdraw\./);
  assert.match(await words("[data-wizard-mode-hint]"), /switch between Paper and Live with the switch in the top bar/);
  assert.match(await words("[data-wizard-heading]"), /The desk is in Paper/);
  // what Go LIVE does is said beside it, in plain words, and that the trading key cannot withdraw
  assert.match(await words("[data-wizard-go-live]"), /^go live$/i);
  assert.equal(await words("[data-wizard-go-live-hint]"), "Go live opens a last check: your account and limits, two ticks and the word LIVE. Nothing is sent before you confirm there. The trading key can place and cancel orders, never withdraw.");
  await click("[data-wizard-copy=agent]");
  assert.deepEqual(await desk.page.evaluate(() => window.__COPIED__), [AGENT]);
  await click("[data-wizard-change]");
  await waitStep("address");
  await click("[data-wizard-back]");
  await waitStep("mode");
  await click("[data-wizard-choice=wallet]");
  await waitStep("address");
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the saved address" });
  await click("[data-wizard-continue]");
  await waitStep("connected");
  await click("[data-wizard-done]");
  await waitClosed();
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// Connected is the end of the wizard and the start of LIVE: one door

/** To Connected the way a person gets there from a desk with no account: the account arrives while the wizard is on step 1, then Continue. */
async function toConnected(extra = {}) {
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await waitStep("mode");
  await tell({ account: MAIN, account_role: { kind: "master" }, accounts: [{ name: "Main", address: MAIN }], agent: AGENT, agent_approved: true, builder: { approved_tenths: 5 }, live_blockers: [], ...extra });
  await click("[data-wizard-choice=wallet]");
  await waitStep("address");
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the saved address" });
  await click("[data-wizard-continue]");
  await waitStep("connected");
}

test("Go LIVE on the Connected step goes on to the wizard's last step when the mainnet lock is the one thing left, and leaves the wizard for the top bar's one question when it is open", { skip }, async () => {
  // the lock is closed: the last check (two ticks and the word LIVE: unchanged) is the next step of this window, not a dialog over Setup
  await toConnected({ allow_mainnet_live: false });
  assert.match(await words("[data-wizard-go-live-hint]"), /never withdraw\.$/);
  await desk.clearRequests();
  await click("[data-wizard-go-live]");
  await waitStep("live");
  await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the last check" });
  assert.equal(await desk.exists("[data-setup]"), false, "it is a step of the wizard: Setup is not opened");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-unlock-confirm]").disabled), true, "the button is off until both ticks and the word are there");
  assert.equal((await desk.requests("/api/session")).length + (await desk.requests("/api/live/unlock")).length, 0, "nothing was sent: the step only asks");
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper", "still Paper");
  // the lock is open: the top bar's question
  await toConnected({ allow_mainnet_live: true });
  await desk.clearRequests();
  await click("[data-wizard-go-live]");
  await waitClosed();
  // the top bar's own question is asked (its dialog needs the simulated core's mode facts to be ready, which they are not without a bound account: the way is
  // the one of the palette's Go LIVE, tested in mode-visual.test.mjs); what is checked here is that Setup does not open and nothing is sent
  assert.equal(await desk.exists("[data-setup]"), false, "not Setup");
  assert.equal((await desk.requests("/api/session")).length + (await desk.requests("/api/live/unlock")).length, 0, "nothing was sent");
  assert.deepEqual(errors(), []);
});

test("a desk that is LIVE already has no Go LIVE on Connected; it asks nothing more", { skip }, async () => {
  await toConnected({ exec_mode: "live", mode: "live" });
  assert.equal(await desk.exists("[data-wizard-go-live]"), false);
  assert.equal(await desk.exists("[data-wizard-go-live-hint]"), false);
  assert.match(await words("[data-wizard-heading]"), /The desk is Live\./);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// a desk shown in a browser that has a wallet extension signs right in the wizard

test("with a wallet in the page, step 3 is one button: it signs the two approvals in order and shows 1 of 2, 2 of 2, Connected", { skip }, async () => {
  await visit({ query: "&real=1&wallet=1", setup: EMPTY_DESK });
  await toAddress();
  await typeAddress(MAIN);
  await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the address" });
  await click("[data-wizard-continue]");
  await waitStep("approve");
  assert.equal(await desk.exists("[data-wizard-open-browser]"), false, "no hand-off: the wallet is here");
  assert.match(await words("[data-wizard-connect]"), /Connect wallet & approve/i);
  assert.doesNotMatch(await words("[data-wizard-heading]"), /not in this window/i);
  // the wallet is asked for the first signature: the wizard says which one
  await desk.page.evaluate(() => {
    window.__WALLET__.hold = true;
  });
  await click("[data-wizard-connect]");
  await desk.page.waitFor(() => typeof window.__WALLET__.release === "function", { what: "the wallet asked for the first signature" });
  assert.deepEqual(await signatures(), [["approveAgent", "sign"], ["approveBuilderFee", "waiting"]]);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-connect]").disabled), true, "one press, one run");
  await desk.page.evaluate(() => {
    window.__WALLET__.hold = true;
    window.__WALLET__.release();
  });
  // the agent is approved; the wallet is asked for the second
  await desk.page.waitFor(() => typeof window.__WALLET__.release === "function", { what: "the wallet asked for the second signature" });
  await waitWords("[data-wizard-progress]", "1 of 2 Agent approved");
  assert.deepEqual(await signatures(), [["approveAgent", "done"], ["approveBuilderFee", "sign"]]);
  await desk.page.evaluate(() => window.__WALLET__.release());
  await waitStep("connected");
  // a PAPER desk stays on Connected: Done is the way out (a desk that is LIVE already closes itself)
  await click("[data-wizard-done]");
  await waitClosed();
  assert.deepEqual(await walletCalls(), ["eth_requestAccounts", "eth_chainId", "eth_requestAccounts", "eth_chainId", "eth_signTypedData_v4", "eth_requestAccounts", "eth_chainId", "eth_signTypedData_v4"], "the wallet is asked to connect, then to sign twice");
  assert.deepEqual((await calls("/api/onboarding/typed-data")).map((c) => c.body.kind), ["approveAgent", "approveBuilderFee"]);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// the page of the system browser

async function openPage({ wallet = true, setup = EMPTY_DESK, width = 1280, height = 720 } = {}) {
  await visit({ width, height, query: `&real=1${wallet ? "&wallet=1" : ""}`, hash: "#connect-wallet", setup });
  await desk.page.waitFor(() => document.querySelector("[data-connect-wallet]") !== null, { what: "the wallet page" });
}
const pageProgress = () => desk.page.evaluate(() => document.querySelector("[data-wizard-progress]")?.innerText.replace(/\s+/g, " ").trim());

/** The first press of the page: the wallet gives its account, and Hyperliquid's word on it is there. */
async function takeAccount() {
  await click("[data-pick-connect]");
  await desk.page.waitFor(() => document.querySelector("[data-wallet-pick]")?.dataset.walletPick === "ok", { what: "the wallet's account with what is on it" });
}

test("the wallet page: the KERF mark, the network, one button, the two signatures; it asks exactly two signatures in order and ends with the last words", { skip }, async () => {
  await openPage();
  assert.equal(await desk.page.evaluate(() => document.title), "Connect wallet | KERF");
  assert.equal(await desk.page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"]') === null && document.querySelector("header") === null), true, "not the desk");
  assert.match(await words("[data-connect-wallet]"), /KERF/);
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-connect-wallet] svg").length > 0 && /mainnet/i.test(document.querySelector("[data-connect-wallet]").innerText)), true, "the mark and the network");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("button")].filter((b) => b.classList.contains("btn-lime")).length), 1, "the one button of the screen");
  assert.match(await words("[data-connect-wallet] .btn-lime"), /^Connect wallet$/i);
  assert.deepEqual(await signatures(), [["approveAgent", "waiting"], ["approveBuilderFee", "waiting"]]);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-wizard-signature-reason]")].map((el) => el.textContent.trim())), [
    "Lets KERF place and cancel orders for you. It can never withdraw.",
    "At most 0.5 bps, and only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.",
  ]);
  assert.equal(await pageProgress(), "Two signatures to approve");

  // pressed: the wallet gives its account, which stands on the page before anything is saved or signed
  await takeAccount();
  assert.deepEqual([await calls("/api/onboarding/account"), (await walletCalls()).includes("eth_signTypedData_v4")], [[], false]);
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("button")].filter((b) => b.classList.contains("btn-lime")).length), 1, "still one lime button");
  assert.match(await words("[data-connect-wallet] .btn-lime"), /^Approve with this account$/i);
  // pressed again: the wallet is asked for the first signature
  await desk.page.evaluate(() => {
    window.__WALLET__.hold = true;
  });
  await click("[data-connect-wallet] .btn-lime");
  await desk.page.waitFor(() => typeof window.__WALLET__.release === "function", { what: "the wallet asked for the first signature" });
  assert.deepEqual(await signatures(), [["approveAgent", "sign"], ["approveBuilderFee", "waiting"]]);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-signature=approveAgent] [data-wizard-signature-state]").textContent.trim()), "Sign in your wallet");
  assert.equal(await pageProgress(), "Waiting for your wallet…");
  // the first is signed: "1 of 2", and the wallet is asked for the second
  await desk.page.evaluate(() => {
    window.__WALLET__.hold = true;
    window.__WALLET__.release();
  });
  await desk.page.waitFor(() => typeof window.__WALLET__.release === "function", { what: "the wallet asked for the second signature" });
  await desk.page.waitFor(() => /1 of 2\s+Agent approved/.test(document.querySelector("[data-wizard-progress]")?.innerText ?? ""), { what: "1 of 2" });
  assert.deepEqual(await signatures(), [["approveAgent", "done"], ["approveBuilderFee", "sign"]]);
  await desk.page.evaluate(() => window.__WALLET__.release());
  // the end
  await desk.page.waitFor(() => document.querySelector("[data-connect-done]") !== null, { what: "the end of the flow", timeout: 30_000 });
  assert.equal(await words("[data-connect-done]"), "Connected ✓ Return to KERF. You can close this tab.");
  assert.equal(await pageProgress(), "2 of 2 Builder fee approved");
  assert.deepEqual(await signatures(), [["approveAgent", "done"], ["approveBuilderFee", "done"]]);
  assert.equal(await desk.has("Connect wallet & approve", "[data-connect-wallet]"), false, "nothing more to press");
  // the order of the calls: the agent's typed data, its submission, the fee's typed data, its submission; two signatures, no more
  const onboarding = await desk.page.evaluate(() => window.__CALLS__.filter((c) => c.path.startsWith("/api/onboarding/")).map((c) => c.path.replace("/api/onboarding/", "") + (c.body.kind ? `:${c.body.kind}` : c.body.action ? `:${c.body.action.type}` : "")));
  assert.deepEqual(onboarding, ["account", "agent", "typed-data:approveAgent", "submit:approveAgent", "typed-data:approveBuilderFee", "submit:approveBuilderFee"]);
  assert.equal((await walletCalls()).filter((m) => m === "eth_signTypedData_v4").length, 2, "exactly two signatures were asked");
  assert.deepEqual(errors(), []);
});

test("a wallet that rejects the first signature leaves a plain message and a Retry that goes on from there", { skip }, async () => {
  await openPage();
  await takeAccount();
  await desk.page.evaluate(() => {
    window.__WALLET__.reject = true;
  });
  await click("[data-connect-wallet] .btn-lime");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wallet] [data-wizard-problem]") !== null, { what: "the failed step" });
  assert.equal(await words("[data-wizard-problem-title]"), "The wallet prompt was closed");
  assert.match(await words("[data-wizard-problem-fix]"), /Nothing was signed\. Press the button again and approve the request in your wallet\./);
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-connect-wallet] [data-wizard-problem]").length), 1, "one plain block");
  assert.deepEqual(await signatures(), [["approveAgent", "failed"], ["approveBuilderFee", "waiting"]]);
  assert.match(await words("[data-connect-wallet] .btn-lime"), /^Retry: Approve agent$/i, "a Retry, from the step that failed");
  assert.equal(await desk.exists("[data-connect-done]"), false);
  assert.equal((await walletCalls()).filter((m) => m === "eth_signTypedData_v4").length, 1, "one signature was asked, and refused");
  // the wallet agrees: the flow resumes at the agent approval and ends
  await desk.page.evaluate(() => {
    window.__WALLET__.reject = false;
  });
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await click("[data-connect-wallet] .btn-lime");
  await desk.page.waitFor(() => document.querySelector("[data-connect-done]") !== null, { what: "the end of the flow", timeout: 30_000 });
  assert.equal((await walletCalls()).filter((m) => m === "eth_signTypedData_v4").length, 3, "the refused one and the two that were signed");
  assert.deepEqual(await desk.page.evaluate(() => window.__CALLS__.filter((c) => c.path === "/api/onboarding/submit").map((c) => c.body.action.type)), ["approveAgent", "approveBuilderFee"], "each approval is submitted once");
  assert.deepEqual(errors(), []);
});

test("the wallet page in a browser without a wallet extension says so and what to install, and has nothing to press", { skip }, async () => {
  await openPage({ wallet: false });
  assert.equal(await words("[data-no-wallet] [data-wizard-problem-title]"), "No wallet found in this browser");
  assert.match(await words("[data-no-wallet] [data-wizard-problem-fix]"), /Install MetaMask or Rabby in this browser and reload this page\./);
  assert.equal(await desk.exists("[data-connect-wallet] button"), false, "no button");
  assert.deepEqual(errors(), []);
});

test("the wallet page of an account that is set up says so at once and follows the desk when it is not", { skip }, async () => {
  await openPage({ setup: SET_UP });
  assert.equal(await words("[data-connect-done]"), "Connected ✓ Return to KERF. You can close this tab.");
  assert.match(await words("[data-connect-wallet]"), /The account, the trading agent and the builder fee are set up on mainnet\. Your private key stayed in your wallet\./);
  assert.equal(await desk.has("Connect wallet & approve", "[data-connect-wallet]"), false);
  await tell({ agent_approved: false });
  await desk.page.waitFor(() => document.querySelector("[data-connect-done]") === null, { what: "the page following the desk" });
  assert.equal(await desk.has("Connect wallet & approve", "[data-connect-wallet]"), true);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// closing, going back, the full Setup, the keyboard

test("Esc closes the wizard and the desk stays in Paper; so does a click on the veil, the close button and Close", { skip }, async () => {
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await waitStep("mode");
  await desk.key("Escape");
  await waitClosed();
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper");
  // the veil: a click outside the dialog
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await waitStep("mode");
  await desk.page.mouse("mouseMoved", 8, 8);
  await desk.page.mouse("mousePressed", 8, 8);
  await desk.page.mouse("mouseReleased", 8, 8);
  await waitClosed();
  // a click inside the dialog does not close it
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await waitStep("mode");
  await click("[data-wizard-heading]");
  assert.equal(await desk.exists(WIZARD), true);
  // the close button and Close
  await click("[data-wizard-close]");
  await waitClosed();
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await waitStep("mode");
  await click("[data-wizard-dismiss]");
  await waitClosed();
  // Esc from step 3 too, whatever the focus is on
  await toApprove();
  await desk.key("Escape");
  await waitClosed();
  assert.deepEqual(errors(), []);
});

test("Back goes one step back; Open full Setup closes the wizard and opens Setup on Account & Mode", { skip }, async () => {
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await toAddress();
  await click("[data-wizard-back]");
  await waitStep("mode");
  assert.deepEqual(await dots(), [["mode", "current"], ["address", "todo"], ["approve", "todo"]]);
  assert.equal(await desk.exists("[data-wizard-back]"), false, "nothing before the first step");
  await click("[data-wizard-full-setup]");
  await waitClosed();
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]") !== null, { what: "Setup on Account & Mode" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-tab-button][aria-selected="true"]').dataset.setupTabButton), "account");
  // from step 3 too
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed" });
  await toApprove();
  await click("[data-wizard-full-setup]");
  await waitClosed();
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  assert.deepEqual(errors(), []);
});

test("the focus stays inside the dialog: Tab and Shift+Tab go round its own controls and come back to what had the focus when it closes", { skip }, async () => {
  await visit({ query: "&real=1", setup: EMPTY_DESK });
  await waitStep("mode");
  const tab = (shift) => desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 }).then(() => desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 }));
  // the dialog's own controls and, since v1.2.3, the two kill switches of the desk behind its veil (CANCEL ALL and FLATTEN ALL stay open over a dialog)
  const inside = () => desk.page.evaluate(() => document.activeElement?.closest("[data-connect-wizard], [data-kill-switches]") !== null);
  for (let i = 0; i < 9; i += 1) {
    await tab(false);
    await frame();
    assert.equal(await inside(), true, `Tab ${i + 1}: the focus is in the dialog or on a kill switch`);
  }
  for (let i = 0; i < 9; i += 1) {
    await tab(true);
    await frame();
    assert.equal(await inside(), true, `Shift+Tab ${i + 1}: the focus is in the dialog or on a kill switch`);
  }
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// the layout holds, at both sizes, on every step

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: every step of the wizard fits the window: no scroll, nothing clipped or overlapping, about 720 px wide`, { skip }, async () => {
    await visit({ width, height, query: "&real=1", setup: EMPTY_DESK });
    await waitStep("mode");
    await desk.settled();
    await check(`${at} · step 1`);
    await shot(`wizard-1-mode-${at}`);

    await toAddress();
    await desk.settled();
    await check(`${at} · step 2 empty`);
    await shot(`wizard-2-address-empty-${at}`);
    await typeAddress("0x8c96zz");
    await check(`${at} · step 2 with a typo`);
    await shot(`wizard-2-address-typo-${at}`);
    await typeAddress(`0x${"ab".repeat(32)}`);
    await check(`${at} · step 2 with a private key pasted`);
    await typeAddress(MAIN);
    await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the address" });
    await check(`${at} · step 2 with the answer`);
    await shot(`wizard-2-address-ok-${at}`);

    await click("[data-wizard-continue]");
    await waitStep("approve");
    await desk.settled();
    await check(`${at} · step 3`);
    await shot(`wizard-3-approve-${at}`);
    // the fullest state of the step: the link opened and copied, the agent made, a status found, a problem shown
    await click("[data-wizard-open-browser]");
    await waitWords("[data-wizard-link-note]", "Continue in your browser");
    await click("[data-wizard-copy-link]");
    await waitWords("[data-wizard-link-note]", "Link copied.");
    await tell({ agent: AGENT, agent_approved: true });
    await waitWords("[data-wizard-progress]", "1 of 2 Agent approved");
    await desk.page.evaluate(() => {
      window.__FAKE__["/api/onboarding/check"] = () => ({ account: window.__HELLO__.account, agent: window.__HELLO__.agent, agent_approved: true, fee_approved: false });
    });
    await click("[data-wizard-check]");
    await waitWords("[data-wizard-check-result]", "The agent is approved. The builder fee is not yet");
    await check(`${at} · step 3, one of two`);
    await shot(`wizard-3-approve-1of2-${at}`);
    await desk.page.evaluate(() => {
      window.__FAKE__["/api/onboarding/connect-link"] = () => {
        throw new Error("KERF is shutting down: nothing new starts");
      };
    });
    await click("[data-wizard-open-browser]");
    await desk.page.waitFor(() => document.querySelector("[data-wizard-problem]") !== null, { what: "the problem" });
    await check(`${at} · step 3 with a problem`);
    await shot(`wizard-3-approve-problem-${at}`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: Connected, and the page of the system browser (ready, with a problem, at the end, without a wallet) fit the window`, { skip }, async () => {
    await visit({ width, height, query: "&real=1", setup: EMPTY_DESK });
    await waitStep("mode");
    await tell({ account: MAIN, account_role: { kind: "master" }, accounts: [{ name: "Main", address: MAIN }], agent: AGENT, agent_approved: true, builder: { approved_tenths: 5 } });
    await click("[data-wizard-choice=wallet]");
    await waitStep("address");
    await desk.page.waitFor(() => document.querySelector("[data-wizard-address-line]")?.dataset.wizardAddressLine === "preview", { what: "the answer about the saved address" });
    await click("[data-wizard-continue]");
    await waitStep("connected");
    await desk.settled();
    await check(`${at} · connected`);
    await shot(`wizard-4-connected-${at}`);
    await click("[data-wizard-done]");
    await waitClosed();

    await openPage({ width, height });
    await desk.probe(`${at} · the wallet page`);
    await shot(`page-1-ready-${at}`);
    await takeAccount();
    await desk.probe(`${at} · the wallet page with the account`);
    await shot(`page-1b-account-${at}`);
    await desk.page.evaluate(() => {
      window.__WALLET__.reject = true;
    });
    await click("[data-connect-wallet] .btn-lime");
    await desk.page.waitFor(() => document.querySelector("[data-connect-wallet] [data-wizard-problem]") !== null, { what: "the failed step" });
    await desk.probe(`${at} · the wallet page with a problem`);
    await shot(`page-2-problem-${at}`);
    await desk.page.evaluate(() => {
      window.__WALLET__.reject = false;
    });
    // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
    await sleep(450);
    await click("[data-connect-wallet] .btn-lime");
    await desk.page.waitFor(() => document.querySelector("[data-connect-done]") !== null, { what: "the end of the flow", timeout: 30_000 });
    await desk.probe(`${at} · the finished wallet page`);
    await shot(`page-3-done-${at}`);

    await openPage({ width, height, wallet: false });
    await desk.probe(`${at} · the wallet page without a wallet`);
    await shot(`page-4-no-wallet-${at}`);
    assert.deepEqual(errors(), []);
  });
}
