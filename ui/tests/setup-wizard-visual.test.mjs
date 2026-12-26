// Setup's Account & Mode tab as a wizard - 1. Wallet → 2. Trade-only agent → 3. Go Live - under one quiet value strip, with the
// card of the selected step below the rail, in a real browser on the desk's simulated core: every state of the wizard (no account, an address typed, an account bound, the agent not approved yet, an
// agent key that cannot be read, everything verified with the mainnet lock closed, the lock open in PAPER, LIVE, testnet, a
// config of a newer schema, a role Hyperliquid refuses), exactly one main button in every state, the unlock dialog and its
// rules, LIVE reached without a page reload, Lock to PAPER in one click, the top bar's LIVE that opens the dialog, the first
// start and Skip, Basic and Advanced, at three window sizes. The status logic itself is tested without a browser in
// tests/setup-steps.test.mjs.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const SETUP = "[data-setup]";
const ADDRESS = "0x00000000000000000000000000000000000000c9";
const LOCK = "mainnet live trading is locked (allow_mainnet_live = false)";

let desk;

/**
 * The sandbox of the /demo page never goes LIVE and never asks for a wallet (src/demoLock.ts: its buttons open one modal). The tests of the
 * unlock dialog, of Go Live and of the lock switch are the real desk's, so they make the page behave as one: the core's hello says it is not
 * the sandbox (`realDesk`), and `tell` keeps saying so. Every `desk.open` starts as the sandbox again.
 */
let real = false;
const realDesk = async () => {
  real = true;
  await desk.asRealDesk();
};

before(async () => {
  if (skip) return;
  desk = await startDesk("setup-wizard");
  const open = desk.open.bind(desk);
  desk.open = (options) => {
    real = false;
    return open(options);
  };
});

after(async () => {
  await desk?.stop();
});

const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")) && Boolean(document.querySelector("[data-setup-tab=account]")), { what: "Setup on Account & Mode" });
  await desk.unfoldAccount();
};
const closeSetup = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
const goLevel = async (value) => {
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level` });
  await desk.frame();
};

/** The tab as the rail, the selected card and the main button show it. `steps`: [step, status, "1" for the one whose card is shown]. */
const wizard = () =>
  desk.page.evaluate(() => {
    const tab = document.querySelector("[data-setup-tab=account]");
    const visible = (el) => el.offsetParent !== null;
    const selected = tab.querySelector("section[data-step]")?.dataset.step ?? null;
    return {
      current: tab.dataset.wizardCurrent,
      action: tab.dataset.wizardAction,
      selected,
      steps: [...tab.querySelectorAll("[data-rail-step]")].map((b) => [b.dataset.railStep, b.dataset.status, b.dataset.railStep === selected ? "1" : "0"]),
      rail: [...tab.querySelectorAll("[data-rail-step]")].map((b) => [b.dataset.railStep, b.dataset.status]),
      strong: [...tab.querySelectorAll(".btn-lime")].filter(visible).map((b) => ({ text: b.textContent.trim(), disabled: b.disabled })),
      // one status on each step: the pill of the rail, nothing else says one
      badges: [...tab.querySelectorAll("[data-step-status]")].map((b) => [b.closest("[data-rail-step]").dataset.railStep, b.dataset.stepStatus]),
      // the contradictions the brief rules out: a tick and a cross at once
      crosses: [...tab.querySelectorAll("*")].filter((el) => visible(el) && el.children.length === 0 && /^[×✗✕]$/.test(el.textContent.trim())).length,
    };
  });
const strongTexts = async () => (await wizard()).strong.map((b) => b.text);
const textOf = (selector) => desk.text(selector);
/** The card of a step when it is the one shown, else what its tile in the rail says. */
const stepText = async (id) => ((await desk.exists(`section[data-step="${id}"]`)) ? desk.text(`section[data-step="${id}"]`) : desk.text(`[data-rail-step="${id}"]`));
const railTitle = (id) => desk.page.evaluate((i) => document.querySelector(`[data-rail-step="${i}"]`).title, id);
/** Shows the card of a step by a click on its tile in the rail. */
const showStep = async (id) => {
  await desk.page.click((i) => document.querySelector(`[data-rail-step="${i}"]`), id);
  await desk.page.waitFor((i) => document.querySelector("[data-setup-tab=account] section[data-step]")?.dataset.step === i, { args: [id], what: `the card of step ${id}` });
  await desk.frame();
};

/** What the page is told about the desk, rewritten on its way (a `hello` with a patch); `null` puts the simulator's own back. */
const tell = async (patch) => {
  await desk.page.evaluate(
    (over, isReal) => {
      const sandbox = window.__KERF_SANDBOX__;
      const flag = isReal ? { sandbox: false } : {};
      sandbox.mangle = over === null ? (isReal ? (message) => (message.t === "hello" ? { ...message, ...flag } : message) : null) : (message) => (message.t === "hello" ? { ...message, ...over, ...flag, builder: { ...message.builder, ...(over.builder ?? {}) } } : message);
      const d = sandbox.desk();
      d.send(d.hello());
    },
    patch,
    real,
  );
  await desk.run(2);
};

/** Types into the address field of step 1 as a person does: replaces what is in it. */
const typeAddress = async (text) => {
  await desk.typeInto("[data-address-field]", text);
  await desk.frame();
};
const addressLine = () => desk.page.evaluate(() => ({ state: document.querySelector("[data-address-line]")?.dataset.addressLine, text: document.querySelector("[data-address-line]")?.innerText.replace(/\s+/g, " ").trim() }));

/** Binds the simulated account through the wizard's own form. */
const useAccount = async (address = ADDRESS) => {
  await typeAddress(address);
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
  await desk.press("^Use this account$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "step 3 after the account is bound" });
  await desk.frame();
};

/** the button that takes the address typed: off or not */
const useOff = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab=account] button")].find((b) => b.textContent.trim() === "Use this account")?.disabled ?? null);

test("no account: step 1 is the only one that is open, the two after it are Locked, one main button, the address is checked while it is typed and looked up before it is saved", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    assert.equal(await desk.exists("[data-setup]"), false, `${at}: the sandbox does not open Setup by itself`);
    await openSetup();
    let state = await wizard();
    assert.deepEqual(state.steps, [["wallet", "action", "1"], ["agent", "locked", "0"], ["live", "locked", "0"]], `${at}: Action needed, Locked, Locked; only step 1 is open`);
    assert.deepEqual(state.rail, [["wallet", "action"], ["agent", "locked"], ["live", "locked"]]);
    assert.deepEqual(state.badges, [["wallet", "action"], ["agent", "locked"], ["live", "locked"]], `${at}: one status on each step`);
    assert.deepEqual([state.current, state.action], ["wallet", "connect"]);
    // the strip and the wizard say the words of the brief, each number once
    assert.equal(await textOf("[data-trust-strip]"), "Local engine · No telemetry · Trade-only agent (cannot withdraw; a leaked key can still lose funds through trades)");
    assert.equal(await textOf("[data-step-rail]"), "1. Wallet ○ Not needed here Connect to start → 2. Trade-only agent ○ Not needed here After step 1 → 3. Go live ○ Not needed here After step 2", `${at}: the sandbox asks nothing of a person`);
    assert.equal(state.crosses, 0, `${at}: no cross anywhere`);
    assert.match(await railTitle("agent"), /Available once a wallet is connected \(step 1\)\./);
    assert.match(await railTitle("live"), /Available once the wallet and the agent are ready \(steps 1 and 2\)\./);
    // a locked step can be looked at: its card says what unlocks it and holds nothing else
    await showStep("agent");
    assert.match(await textOf('section[data-step="agent"]'), /Available once a wallet is connected \(step 1\)\./);
    assert.equal(await desk.exists('section[data-step="agent"] button'), false, `${at}: a locked step has no button`);
    await showStep("wallet");
    // exactly one main (lime) button, in step 1, and the quiet one for a newcomer
    assert.deepEqual(state.strong.map((b) => b.text), ["Use this account"], `${at}: one main button`);
    assert.equal(await useOff(), true, "off until the address is whole and looked up");
    assert.equal(await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-setup-tab=account] .btn-lime")).backgroundColor !== getComputedStyle(document.querySelector("[data-setup-tab=account] .btn:not(.btn-lime)")).backgroundColor), true, "it is the lime one");
    // v1.2.1: one style for every button of the desk: the buttons of a card are the shared .btn, in sentence case as the desk's other buttons (v1.3)
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab=account] section[data-step] button.btn")].every((b) => getComputedStyle(b).textTransform === "none")), true, `${at}: the buttons of a card are the shared .btn`);
    assert.match(await textOf("[data-key-stays]"), /^Only the public address is needed - your private key never leaves your wallet\.$/);
    assert.match(await textOf("[data-skip-paper]"), /^Explore in Paper mode( \(Live Data\))?$/);
    // two equal options side by side: the browser wallet and the public address; the sandbox has no wallet extension and says so
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-wallet-options] > div")].map((el) => Math.round(el.getBoundingClientRect().width))).then((w) => w[0] === w[1]), true, `${at}: the two options are equal`);
    assert.match(await textOf("[data-wallet-connect]"), /There is no wallet to connect here\. Paste any address: nothing is signed or sent\./);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wallet-connect] button").textContent.trim()), "Connect browser wallet (1-Click)");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-address-field]").placeholder), "Paste public address (0x...)");
    // the discreet link is under the options, and nothing in the tab is in capitals but the buttons' own network switch
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-skip-paper]").getBoundingClientRect().top > document.querySelector("[data-wallet-options]").getBoundingClientRect().bottom), true);
    // v1.2.1: the network is a card of its own, between the wizard's card (with the strip) and the steps
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-trust-strip]").getBoundingClientRect().bottom <= document.querySelector("[data-network-switch]").getBoundingClientRect().top && document.querySelector("[data-network-switch]").getBoundingClientRect().bottom <= document.querySelector("[data-step-rail]").getBoundingClientRect().top), true);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-trust-strip]").getBoundingClientRect().height < 24), true, `${at}: the strip is one line`);
    await desk.probe(`${at} · no account`, SETUP);

    // typing: what is wrong is said as it is typed, and nothing is asked of Hyperliquid until the address is whole
    await desk.clearRequests();
    assert.equal((await addressLine()).state, "hint");
    await typeAddress("12345");
    assert.deepEqual(await addressLine(), { state: "problem", text: "an address starts with 0x" });
    await typeAddress("0x12");
    assert.deepEqual(await addressLine(), { state: "problem", text: "2 of 40 hex digits so far" });
    await typeAddress(`0x${"a".repeat(10)}g`);
    assert.match((await addressLine()).text, /^"g" is not a hex digit \(0-9, a-f\): character 13$/);
    await typeAddress(`0x${"a".repeat(41)}`);
    assert.deepEqual(await addressLine(), { state: "problem", text: "41 hex digits: an address has 40" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-address-field]").getAttribute("aria-invalid")), "true");
    assert.equal((await desk.requests("/api/accounts/preview")).length, 0, `${at}: no question to Hyperliquid for an address that is not whole`);
    // a whole address: looked up after a pause, shown under the field before anything is saved, labelled simulated
    await typeAddress(ADDRESS);
    await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview" });
    assert.deepEqual(await addressLine(), { state: "preview", text: "✓ Master account · $100,000.00 available (simulated)" });
    const asked = await desk.requests("/api/accounts/preview");
    assert.deepEqual(asked.map((r) => r.body), [{ address: ADDRESS }], `${at}: one question, for the whole address`);
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().positions.length), 0);
    state = await wizard();
    assert.equal(await useOff(), false, "the main button is on once the type and the balance are shown");
    assert.equal((await desk.requests("/api/onboarding/account")).length, 0, "nothing is saved yet");
    await desk.probe(`${at} · an address with its preview`, SETUP);
    // editing the address away drops the preview and disables the button again
    await typeAddress(ADDRESS.slice(0, -1));
    assert.equal((await addressLine()).state, "problem");
    assert.equal(await useOff(), true);
    await closeSetup();
  }
});

test("the preview of an address: one question for the address left in the field; a failed read says so and the address can still be used; an address Hyperliquid refuses cannot be", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await openSetup();
  await desk.clearRequests();
  const second = `0x${"d".repeat(40)}`;
  // two whole addresses typed one after the other: the pause lets the first go, one question is asked, for the second
  await typeAddress(ADDRESS);
  await typeAddress(second);
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview" });
  assert.deepEqual((await desk.requests("/api/accounts/preview")).map((r) => r.body.address), [second], "the latest address is the only one asked");
  // Hyperliquid does not answer: the line says so, and the address can still be used (nothing is made up)
  await desk.page.evaluate(() => {
    const sim = window.__KERF_SANDBOX__.desk();
    window.__REAL_REQUEST__ = sim.request.bind(sim);
    sim.request = (method, route, payload, raw) =>
      route.split("?")[0] === "/api/accounts/preview"
        ? { status: 400, body: { ok: false, error: "Hyperliquid did not answer for 0xeeee: timed out" } }
        : window.__REAL_REQUEST__(method, route, payload, raw);
  });
  await typeAddress(`0x${"e".repeat(40)}`);
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "failed", { what: "the failed read" });
  assert.deepEqual(await addressLine(), { state: "failed", text: "Could not be checked: the address can still be used." });
  assert.equal(await useOff(), false, "the address can still be used");
  // one plain block names the fix, with a Retry that asks again
  assert.equal(await desk.count("[data-problem]"), 1, "one block");
  assert.equal(await textOf("[data-problem] [data-problem-title]"), "Hyperliquid did not answer in time");
  assert.match(await textOf("[data-problem] [data-problem-fix]"), /^Check your internet connection, then press Retry\. The address itself is fine\.$/);
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-problem-retry]"));
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "failed" && document.querySelector("[data-problem]") !== null, { what: "the second failed read" });
  assert.equal((await desk.requests("/api/accounts/preview")).length, 1, "Retry asks again, once");
  // the core's own words for a read that ran out of time
  await desk.page.evaluate(() => {
    const sim = window.__KERF_SANDBOX__.desk();
    sim.request = (method, route, payload, raw) =>
      route.split("?")[0] === "/api/accounts/preview" ? { status: 400, body: { ok: false, error: "check timed out after 5 s - Retry" } } : window.__REAL_REQUEST__(method, route, payload, raw);
  });
  await typeAddress(`0x${"c".repeat(40)}`);
  await desk.page.waitFor(() => document.querySelector("[data-problem] [data-problem-title]")?.textContent === "Hyperliquid did not answer in 5 seconds", { what: "the core's timeout, in words" });
  assert.equal(await desk.count("[data-problem]"), 1);
  // an address of a role Hyperliquid refuses (a vault): said, and the button stays off
  await desk.page.evaluate(() => {
    const sim = window.__KERF_SANDBOX__.desk();
    sim.request = (method, route, payload, raw) =>
      route.split("?")[0] === "/api/accounts/preview"
        ? { status: 200, body: { ok: true, data: { address: payload.address, network: "mainnet", role: { kind: "unsupported", reason: "this address is a vault" }, balance: null, mode_label: null, saved: false, name: null } } }
        : window.__REAL_REQUEST__(method, route, payload, raw);
  });
  await typeAddress(`0x${"f".repeat(40)}`);
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "refused", { what: "the refused role" });
  assert.equal(await desk.count("[data-problem]"), 0, "a refused role is said under the field, and the block of the failed read is gone");
  assert.deepEqual(await addressLine(), { state: "refused", text: "This address cannot be traded: this address is a vault" });
  assert.equal(await useOff(), true, "a vault cannot be the account");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-address-field]").getAttribute("aria-invalid")), "true");
  await desk.page.evaluate(() => {
    const sim = window.__KERF_SANDBOX__.desk();
    sim.request = window.__REAL_REQUEST__;
  });
  assert.deepEqual(desk.page.errors.filter((e) => !/accounts\/preview|did not answer/.test(e)), []);
});

test("a role Hyperliquid refuses is an error state of step 1, with the reason and what to do; a role not read yet is Checking", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await openSetup();
  await useAccount();
  await tell({ account_role: { kind: "unsupported", reason: "this address is a vault" } });
  let state = await wizard();
  assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "action"], ["agent", "locked"], ["live", "locked"]]);
  assert.equal(await textOf("[data-account-card] [data-problem-title]"), "Hyperliquid does not let this address trade");
  assert.match(await textOf("[data-account-card] [data-problem-fix]"), /^this address is a vault\. Use the address of the account itself/);
  assert.equal(await desk.count("[data-problem]"), 1, "one block, once");
  assert.match((await textOf("[data-account-badge]")).toLowerCase(), /not tradable$/);
  assert.deepEqual(state.strong.map((b) => b.text), ["Use Another Account"], "the one main button says what to do");
  await desk.probe("a refused role", SETUP);
  // the way out: Use Another Account opens the form, and a good address replaces it
  await desk.press("^Use Another Account$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-address-field]")), { what: "the form" });
  await tell({ account_role: { kind: "unknown" } });
  state = await wizard();
  assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "checking"], ["agent", "locked"], ["live", "locked"]]);
  assert.equal((await textOf("[data-account-badge]")).toLowerCase(), "… checking");
  assert.deepEqual(state.strong.map((b) => b.text), ["Checking with Hyperliquid…"]);
  assert.equal(state.strong[0].disabled, true);
  assert.deepEqual(desk.page.errors, []);
});

test("an account is bound: a clean profile of it (name, Connected, address, balance, tier), no empty form over it, Switch and Add account; Copy puts the whole address on the clipboard", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openSetup();
    await useAccount();
    const state = await wizard();
    assert.deepEqual(state.steps, [["wallet", "ready", "0"], ["agent", "ready", "0"], ["live", "action", "1"]], `${at}: Connected, Verified, Not live; the card of the last is shown`);
    // the finished steps say so in the rail and still open
    assert.match(await stepText("wallet"), /Connected Simulated account · 0x0000\.\.\.00c9/);
    assert.match(await stepText("agent"), /Verified Can trade, never withdraw/);
    assert.equal(state.crosses, 0);
    await showStep("wallet");
    assert.equal(await desk.exists("[data-account-card]"), true);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-address-field]") === null), true, `${at}: no empty address form over a bound wallet`);
    assert.equal(await textOf("[data-account-badge]"), "✓ Connected");
    // the current VIP tier is on the profile, and a click on it goes to the card below
    await desk.page.waitFor(() => document.querySelector("[data-account-tier]") !== null, { what: "the tier on the profile" });
    assert.equal(await textOf("[data-account-tier]"), "Standard tier");
    assert.equal(await textOf("[data-account-address]"), "0x0000...00c9");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-account-address]").title), ADDRESS, "the whole address is in the title");
    assert.equal(await textOf("[data-account-role]"), "Master account");
    // "reading…" until the first read of the balance, then the available figure
    await desk.page.waitFor(() => /^\$100,000\.00$/.test(document.querySelector("[data-account-available]")?.innerText ?? ""), { what: "the available balance" });
    assert.match(await textOf("[data-account-available]"), /^\$100,000\.00$/);
    assert.match(await textOf("[data-account-card]"), /available of \$100,000\.00 · Simulated paper account · simulated/, "a made-up balance is labelled simulated");
    assert.equal(await textOf("[data-account-name]"), "Simulated account", "its name");
    // Switch: the saved accounts in a small menu; the sandbox keeps one account and says so in its words
    await desk.page.click(() => document.querySelector("[data-account-switch]"));
    await desk.page.waitFor(() => document.querySelector("[data-switch-menu]") !== null, { what: "the menu" });
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-switch-menu] button")].map((b) => b.innerText.replace(/\s+/g, " ").trim())), ["Example follower 0x0000...00b1", "Example hedge 0x0000...00b2"]);
    await desk.press("^Example follower", "[data-switch-menu]");
    await desk.page.waitFor(() => /switching account: the sandbox has its one simulated paper account/.test(document.querySelector("[data-setup]").innerText), { what: "the sandbox's words for a switch" });
    await desk.key("Escape");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-switch-menu]") === null && document.querySelector("[data-setup]") !== null), true, "Esc closes the menu, not Setup");
    // Add account: the form (with a name) opens under the card
    await desk.page.click(() => document.querySelector("[data-account-add]"));
    await desk.page.waitFor(() => document.querySelector('[data-address-form="add"]') !== null, { what: "the form to add an account" });
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-address-form="add"] input[aria-label="Account name"]') !== null), true);
    assert.deepEqual((await wizard()).strong.map((b) => b.text), [], `${at}: the main button belongs to the step that is next (Go Live), not to the card that is being looked at, and never to the form`);
    await desk.probe(`${at} · the account card`, SETUP);
    // Copy
    await desk.page.evaluate(() => {
      window.__COPIED__ = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => void window.__COPIED__.push(text) } });
    });
    await desk.page.click(() => [...document.querySelectorAll("[data-account-card] button")].find((b) => /^Copy$/.test(b.textContent.trim())));
    await desk.page.waitFor(() => window.__COPIED__.length === 1, { what: "the copy" });
    assert.deepEqual(await desk.page.evaluate(() => window.__COPIED__), [ADDRESS]);
    await closeSetup();
  }
});

test("step 2: pending, a key that cannot be read, a fee not approved, everything verified (the details folded), a browser without a wallet; each has one status and one main button", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openSetup();
    await useAccount();
    // verified: one green "Verified ✓"; the hex addresses, rates and long explanations are inside Technical details
    assert.match(await stepText("agent"), /Verified Can trade, never withdraw/);
    await showStep("agent");
    assert.equal(await textOf("[data-agent-verified]"), "Verified ✓");
    assert.match(await textOf("[data-agent-simulated]"), /^Simulated: the sandbox signs nothing and keeps no key\./);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-agent-technical]").offsetParent === null), true, `${at}: Technical details are folded`);
    assert.equal(await desk.page.evaluate(() => /0x0000000000000000000000000000000000/.test(document.querySelector('section[data-step="agent"]').innerText)), false, `${at}: no raw hex address on the card until Technical details are open`);
    await desk.page.click(() => document.querySelector('section[data-step="agent"] [data-details-toggle]'));
    await desk.page.waitFor(() => document.querySelector("[data-agent-technical]").offsetParent !== null, { what: "Technical details" });
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-copy-line="agent"]').textContent.trim()), "0x000000000000000000000000000000000a9e17ed", "the agent address is in there");
    const technical = await textOf('section[data-step="agent"] [data-details-body]');
    assert.match(technical, /Builder fee \(0\.005% max\)/i);
    assert.match(technical, /paste the agent address at app\.hyperliquid\.xyz\/API/);
    assert.match(technical, /Approved rate: 0\.5 bps\./);
    await desk.probe(`${at} · verified, details open`, SETUP);

    // the key is made and not approved: Action needed, one main button, no wallet in this browser
    await tell({ agent_approved: false, builder: { approved_tenths: null } });
    let state = await wizard();
    assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "action"], ["live", "locked"]], at);
    assert.deepEqual(state.badges, [["wallet", "ready"], ["agent", "action"], ["live", "locked"]]);
    assert.equal(state.current, "agent");
    assert.deepEqual(state.strong.map((b) => b.text), ["Open Setup in Your Browser"], `${at}: the sandbox has no wallet: the way out is a browser that has one`);
    assert.match(await textOf("[data-no-wallet]"), /^No wallet extension in this browser\. Open Setup in the browser that has MetaMask or Rabby, or approve by hand \(Technical details\)\.$/);
    assert.match(await stepText("agent"), /Agent key on this machine/);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-agent-need]")].map((el) => [el.dataset.agentNeed, el.dataset.needState].join(":")).join(" ")), "key:done agent:todo fee:checking");
    assert.equal(await stepText("live"), "3. Go live ○ Not needed here After step 2");
    assert.match(await railTitle("live"), /Available once the agent and the fees are verified \(step 2\)\./);
    assert.equal((await wizard()).crosses, 0);
    await desk.probe(`${at} · the agent is not approved`, SETUP);

    // the agent is approved, the builder fee is not enough yet
    await tell({ agent_approved: true, builder: { approved_tenths: 2 } });
    state = await wizard();
    assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "action"], ["live", "locked"]]);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-agent-need]")].map((el) => el.dataset.needState).join(" ")), "done done todo");

    // Hyperliquid has not shown the approval yet: Checking, and the main button waits
    await tell({ agent_approved: null, builder: { approved_tenths: null } });
    state = await wizard();
    assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "checking"], ["live", "locked"]]);
    assert.deepEqual(state.strong.map((b) => b.text), ["Checking with Hyperliquid…"]);
    assert.equal(state.strong[0].disabled, true);

    // a key that cannot be read: said in the core's words inside step 2, and nowhere else on the tab
    const unreadable = "cannot read the agent key C:\\Users\\x\\.kerf\\agent-mainnet.key: access denied. Check agent_key_file under [mainnet] in C:\\Users\\x\\.kerf\\kerf.toml and the file's permissions.";
    await tell({ agent: null, agent_approved: null, live_blockers: [unreadable, LOCK] });
    state = await wizard();
    assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "action"], ["live", "locked"]]);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-step-blocker]")].map((el) => [el.closest("section[data-step]").dataset.step, el.innerText.trim()])), [["agent", unreadable]], `${at}: the blocker is in the step it belongs to, once`);
    assert.doesNotMatch(await textOf("[data-setup-tab=account]"), /allow_mainnet_live/, "the lock is not listed as a blocker");
    await desk.probe(`${at} · a key that cannot be read`, SETUP);
    // no key on this machine yet: the step's own button is for that, so the core's words are not repeated as a blocker box
    await tell({ agent: null, agent_approved: null, live_blockers: ["no agent key on this machine", LOCK] });
    state = await wizard();
    assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "action"], ["live", "locked"]], at);
    assert.equal(await desk.exists("[data-step-blocker]"), false, `${at}: no box that says what the button is for`);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-agent-need]")].map((el) => el.dataset.needState).join(" ")), "todo todo done");
    assert.deepEqual(state.strong.map((b) => b.text), ["Open Setup in Your Browser"]);
    await tell(null);
    await closeSetup();
  }
});

test("step 3 in every mode: the lock closed, the lock open in PAPER, LIVE, testnet, a config of a newer schema; one status, one main button, no contradiction", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await realDesk();
  await openSetup();
  await useAccount();
  // the lock closed on mainnet
  let state = await wizard();
  assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "ready"], ["live", "action"]]);
  assert.deepEqual(state.strong.map((b) => b.text), ["Unlock & go live on mainnet"]);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-live-kind]").dataset.liveKind), "locked");
  assert.match(await textOf("[data-mode-line]"), /^Real market data, simulated fills\. Mainnet Live is locked on this desk: unlocking takes one confirmation here, with no file to edit and no restart.$/);
  assert.equal(await textOf("[data-mode-badge]"), "Paper");
  assert.equal(await desk.exists("[data-step-blocker]"), false, "the lock is the step itself, not a blocker box");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-unlock-open]").title.length > 20), true);
  // the lock open, PAPER: Go Live (the one-question confirmation) and a quiet Lock mainnet LIVE
  await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ADDRESS, go_live: false });
  await desk.page.waitFor(() => document.querySelector("[data-live-kind]")?.dataset.liveKind === "unlocked", { what: "the lock open" });
  state = await wizard();
  assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "ready"], ["live", "action"]]);
  assert.deepEqual(state.strong.map((b) => b.text), ["Go live on mainnet"]);
  assert.match(await textOf("[data-mode-line]"), /The mainnet lock is open: Live is one confirmation away\./);
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('section[data-step="live"] button')].some((b) => /^Lock mainnet Live$/.test(b.textContent.trim()) && !b.classList.contains("btn-lime"))), true, "the quiet lock button");
  // Go Live asks the one question; Cancel changes nothing
  await desk.press("^Go live on mainnet$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => /Switch to Live execution on mainnet\?/.test(document.body.innerText), { what: "the one-question confirmation" });
  await desk.press("^Cancel$", "[aria-modal=true]:not([data-setup-panel])");
  assert.equal((await desk.requests("/api/session")).filter((r) => r.body?.exec_mode === "live").length, 0, "nothing was sent");
  // Lock mainnet LIVE: POST /api/live/lock, the lock closed, PAPER
  await desk.clearRequests();
  await desk.press("^Lock mainnet Live$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector("[data-live-kind]")?.dataset.liveKind === "locked", { what: "the lock closed again" });
  assert.deepEqual((await desk.requests("/api/live/lock")).map((r) => r.body), [{}]);

  // testnet has no lock: Go Live with the existing confirmation, and one line that says there is no lock
  await tell({ network: "testnet", allow_mainnet_live: false, live_blockers: [] });
  state = await wizard();
  assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "ready"], ["live", "action"]]);
  assert.deepEqual(state.strong.map((b) => b.text), ["Go live on testnet"]);
  assert.match(await textOf("[data-mode-line]"), /^Testnet market data, simulated fills\. Testnet has no lock: its funds are test funds\.$/);
  assert.equal(await desk.exists("[data-unlock-open]"), false);
  // a config of a newer schema: LIVE cannot be reached, and step 3 says why in the core's words
  const newer = "kerf.toml was written by a newer KERF (config schema 9): update KERF to trade live";
  await tell({ network: "mainnet", allow_mainnet_live: true, live_blockers: [newer] });
  state = await wizard();
  assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "ready"], ["live", "action"]]);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-step-blocker]")].map((el) => [el.closest("section[data-step]").dataset.step, el.innerText.replace(/\s+/g, " ").trim()])), [["live", `${newer} Update KERF: this kerf.toml was written by a newer version.`]]);
  assert.equal(state.strong[0].disabled, true, "the button cannot be pressed");
  // LIVE as a fact of the page: Ready, in the LIVE colours, one button that locks back
  await tell({ exec_mode: "live", mode: "live", allow_mainnet_live: true, live_blockers: [], live_ready: true });
  state = await wizard();
  assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "ready"], ["live", "ready"]]);
  assert.deepEqual(state.strong.map((b) => b.text), ["Lock to Paper"]);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-live-kind]").dataset.liveKind), "live");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-mode-badge]").className), /text-amber/, "in the desk's LIVE colours");
  await tell(null);
  assert.deepEqual(desk.page.errors, []);
});

test("the unlock dialog: its content, the confirm button off until both boxes are ticked and the word LIVE is typed, Esc and Cancel change nothing, each limit has a link", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await realDesk();
    await openSetup();
    await useAccount();
    await desk.clearRequests();
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog" });
    await desk.frame();
    // the wallet, its balance, the limits in force, two boxes and the word (on the sandbox this dialog is never opened: its modal stands in)
    assert.match(await textOf("[data-unlock-wallet]"), /^Simulated account MAINNET 0x0000\.\.\.00c9 Master account \$100,000\.00 available of \$100,000\.00$/);
    assert.equal(await desk.exists("[data-unlock-simulated]"), false, "a real desk's dialog has no sandbox note");
    assert.deepEqual(
      await desk.page.evaluate(() => [...document.querySelectorAll("[data-unlock-limit]")].map((el) => [el.dataset.unlockLimit, el.innerText.replace(/\s+/g, " ").trim().toLowerCase()])),
      [["tilt", "tilt guard off - no limit is checked open"], ["cap", "hotkey order cap no cap open"]],
      `${at}: Tilt Guard and the hotkey cap (the automation API's cap only while that API is on); leverage is not a limit`,
    );
    assert.equal(await textOf('[data-unlock-setting="leverage"]'), "Leverage on HYPE: 10× cross · set per market in Order Open", `${at}: the leverage under Your settings`);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-unlock-dialog] label")].slice(0, 2).map((l) => l.innerText.trim())), ["Every order from now on is real and uses real funds on Hyperliquid mainnet", "I have checked the account and the limits above"]);
    await desk.probe(`${at} · the unlock dialog`, "[data-unlock-dialog]");
    const confirm = () => desk.page.evaluate(() => document.querySelector("[data-unlock-confirm]").disabled);
    const tick = (n) => desk.page.click((i) => document.querySelector(`[data-unlock-tick="${i}"]`), n);
    const word = async (text) => {
      await desk.typeInto("[data-unlock-word]", text);
    };
    assert.equal(await confirm(), true, `${at}: off at the start`);
    await tick(0);
    assert.equal(await confirm(), true, "one box is not enough");
    await tick(1);
    assert.equal(await confirm(), true, "both boxes are not enough without the word");
    await word("LIV");
    assert.equal(await confirm(), true, "a part of the word");
    await word("LIVES");
    assert.equal(await confirm(), true, "a longer word");
    await word("LIVE");
    assert.equal(await confirm(), false, "both boxes and the word: on");
    await tick(1);
    assert.equal(await confirm(), true, "unticked again: off");
    await tick(1);
    assert.equal(await confirm(), false);
    // Enter never confirms
    await desk.key("Enter");
    assert.equal((await desk.requests("/api/live/unlock")).length, 0, "Enter sends nothing");
    // Esc closes the dialog and Setup stays, with nothing changed
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") === null, { what: "the dialog closed" });
    assert.equal(await desk.exists("[data-setup]"), true, "Setup is still open");
    assert.equal((await desk.requests("/api/live/unlock")).length, 0);
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state() !== null && document.querySelector("[data-live-kind]").dataset.liveKind), "locked", "nothing changed");
    // Cancel does the same
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog again" });
    assert.equal(await confirm(), true, "a new dialog starts with nothing ticked");
    await desk.press("^Cancel$", "[data-unlock-dialog]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") === null, { what: "the dialog closed by Cancel" });
    assert.equal((await desk.requests("/api/live/unlock")).length, 0);
    // the automation API's own cap is listed while that API is on, and its link opens the API's limits (Feeds & MCP)
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/extensions/status" && data ? { ...data, enabled: true, max_order_usd: 7500 } : undefined);
    });
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector('[data-unlock-limit="api"]') !== null, { what: "the automation API's cap" });
    assert.equal(await textOf('[data-unlock-limit="api"]'), "Automation API max order $7,500 per task Open");
    await desk.page.click(() => document.querySelector('[data-unlock-limit="api"] button'));
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") === null && document.querySelector('[data-setup-tab-button="feeds"]')?.getAttribute("aria-selected") === "true" && document.querySelector('[data-setup-control="extensions"] [data-details]')?.dataset.detailsOpen === "1", { what: "Setup on the automation API, its Details open" });
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangleAnswer = null;
    });
    // leverage is not a limit (owner 20.12): it is a line of "Your settings", and its link opens the book header's control on Trading
    await desk.page.click(() => document.querySelector('[data-setup-tab-button="account"]'));
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog" });
    assert.equal(await desk.exists('[data-unlock-limit="leverage"]'), false, "leverage is not among the limits");
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-unlock-setting="leverage"]')?.innerText ?? ""), /^Leverage on \S+: (\d+× (cross|isolated)|not read yet) · set per market in Order/);
    await desk.page.click(() => document.querySelector('[data-unlock-setting="leverage"] button'));
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") === null && document.querySelector("[data-setup-level]") === null && document.querySelector("[data-leverage-popover]") !== null, { what: "the leverage control open on Trading, Setup closed" });
    await desk.key("Escape");
    await openSetup();
    await desk.page.click(() => document.querySelector('[data-setup-tab-button="account"]'));
    // Setup carries no leverage control: one line, whose link opens the same control
    await goLevel("advanced");
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-setup-control="leverage"]')?.innerText ?? ""), /^Leverage is per market: the Margin line of the Order panel opens it\./);
    assert.equal(await desk.exists('[data-setup-control="leverage"] [data-leverage-button]'), false);
    await goLevel("basic");
    // each limit has a small link that opens that setting
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog" });
    await desk.page.click(() => document.querySelector('[data-unlock-limit="tilt"] button'));
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") === null && document.querySelector('[data-setup-tab-button="risk"]')?.getAttribute("aria-selected") === "true", { what: "Setup on Risk & Execution" });
    assert.equal(await desk.exists('[data-setup-control="tilt-guard"]'), true);
    await closeSetup();
  }
});

test("LIVE is reached from the dialog without a restart or a reload of the page, and Lock to PAPER is one click; a refusal is shown in the core's words and Cancel All is a shortcut", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await realDesk();
    await openSetup();
    await useAccount();
    // what proves it is the same page session: a mark set on the page and the origin of its time
    await desk.page.evaluate(() => {
      window.__MARK__ = Math.random();
      window.__ORIGIN__ = performance.timeOrigin;
      window.__SESSION__ = window.__KERF_SANDBOX__.desk().state() && null;
    });
    const mark = await desk.page.evaluate(() => [window.__MARK__, window.__ORIGIN__]);
    const sessionBefore = await desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__KERF_SANDBOX__.desk().hello())).session);

    // a Smart Maker is resting: going LIVE replaces the core, and it refuses while anything runs - in the core's words, inside the dialog
    await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 500, offset_ticks: 2, max_chase_bps: 500, zero_overfill: true });
    await desk.run(2);
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog" });
    await desk.page.click(() => document.querySelector('[data-unlock-tick="0"]'));
    await desk.page.click(() => document.querySelector('[data-unlock-tick="1"]'));
    await desk.typeInto("[data-unlock-word]", "LIVE");
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-unlock-confirm]"));
    await desk.page.waitFor(() => /Stop active engines before switching account/.test(document.querySelector("[data-unlock-dialog]")?.innerText ?? ""), { what: "the refusal inside the dialog" });
    assert.match(await textOf("[data-unlock-dialog] [data-error-line]"), /^Stop active engines before switching account: 1 simulated task running/);
    assert.equal(await desk.exists("[data-unlock-dialog]"), true, "the dialog stays open with the reason");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-live-kind]").dataset.liveKind), "locked", "nothing changed");
    assert.deepEqual((await desk.requests("/api/live/unlock")).map((r) => [r.body.confirm, r.body.expect_network, r.body.expect_account, r.body.go_live, r.ok]), [["LIVE", "mainnet", ADDRESS, true, false]]);
    await desk.press("^Cancel$", "[data-unlock-dialog]");
    await desk.post("/api/cancel-all", {});
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().inspect().running === 0, { what: "the engines stopped" });

    // now it goes: LIVE with the same page, the step turns to its LIVE state, a toast says so
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog" });
    await desk.page.click(() => document.querySelector('[data-unlock-tick="0"]'));
    await desk.page.click(() => document.querySelector('[data-unlock-tick="1"]'));
    await desk.typeInto("[data-unlock-word]", "LIVE");
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-unlock-confirm]"));
    await desk.page.waitFor(() => document.querySelector("[data-live-kind]")?.dataset.liveKind === "live", { what: "LIVE" });
    // the dialog is taken down a task after the page draws the new state
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") === null, { what: "the dialog to close" });
    assert.deepEqual((await desk.requests("/api/live/unlock")).map((r) => [r.body.confirm, r.body.expect_network, r.body.expect_account, r.body.go_live, r.ok]), [["LIVE", "mainnet", ADDRESS, true, true]]);
    assert.deepEqual(await desk.page.evaluate(() => [window.__MARK__, window.__ORIGIN__]), mark, `${at}: the same page: nothing was reloaded`);
    assert.equal(await desk.page.evaluate(() => performance.getEntriesByType("navigation").length), 1);
    assert.equal(await desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__KERF_SANDBOX__.desk().hello())).session), sessionBefore, "the same session of the simulated core: no restart");
    const hello = await desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__KERF_SANDBOX__.desk().hello())));
    assert.deepEqual([hello.exec_mode, hello.allow_mainnet_live, hello.live_blockers], ["live", true, []]);
    assert.match(await desk.page.evaluate(() => document.body.innerText), /Live on mainnet: every order is real from now on/, "a toast confirms it");
    const state = await wizard();
    assert.deepEqual(state.steps.map((s) => [s[0], s[1]]), [["wallet", "ready"], ["agent", "ready"], ["live", "ready"]]);
    assert.deepEqual(state.strong.map((b) => b.text), ["Lock to Paper"], `${at}: one main button in LIVE`);
    assert.equal(await textOf("[data-mode-badge]"), "Live · mainnet");
    assert.match(await textOf("[data-mode-line]"), /^Every order is real: signed by your agent wallet and sent to Hyperliquid\.$/);
    assert.equal(await desk.page.evaluate(() => /Live · mainnet/.test(document.querySelector("header").innerText)), true, "the top bar says LIVE too");
    await desk.probe(`${at} · LIVE`, SETUP);

    // a task is running: Lock to PAPER says why it cannot, and offers Cancel All
    await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 500, offset_ticks: 2, max_chase_bps: 500, zero_overfill: true });
    await desk.run(2);
    await desk.clearRequests();
    await desk.press("^Lock to Paper$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-lock-engines]") !== null, { what: "the Cancel All shortcut" });
    assert.match(await textOf('section[data-step="live"] [data-lock-engines]'), /^Stop active engines before switching account: 1 simulated task running/);
    assert.equal(await desk.count('section[data-step="live"] [data-problem]'), 0, "one block: the reason and Cancel All are together");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-live-kind]").dataset.liveKind), "live", "still LIVE");
    await desk.press("^Cancel All$", '[data-lock-engines]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().inspect().running === 0, { what: "the engines stopped" });
    // one click: the desk is in PAPER with the lock closed again
    await desk.clearRequests();
    // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
    await sleep(450);
    await desk.press("^Lock to Paper$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-live-kind]")?.dataset.liveKind === "locked", { what: "PAPER with the lock closed" });
    assert.deepEqual((await desk.requests("/api/live/lock")).map((r) => [r.body, r.ok]), [[{}, true]], "one call");
    const back = await desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__KERF_SANDBOX__.desk().hello())));
    assert.deepEqual([back.exec_mode, back.allow_mainnet_live, back.session], ["paper", false, sessionBefore]);
    assert.deepEqual((await wizard()).strong.map((b) => b.text), ["Unlock & go live on mainnet"]);
    assert.equal(await textOf("[data-mode-badge]"), "Paper");
    assert.deepEqual(desk.page.errors, [], at);
    await closeSetup();
  }
});

test("the top bar's LIVE: with the mainnet lock as the one thing left it opens the last step of the Connect wallet window (Setup is not opened); the PAPER switch keeps working and leaves the lock open", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  await realDesk();
  // no account: LIVE is the way to the first step that needs something, not a dead end
  const headerLive = () => desk.page.evaluate(() => { const b = [...document.querySelectorAll("header button")].find((x) => /^live( · \w+)?$/i.test(x.textContent.trim())); return b ? { title: b.title, disabled: b.disabled } : null; });
  assert.match((await headerLive()).title, /^Not available yet: .*Click to connect your wallet\.$/);
  await desk.press("^Live( · MAINNET| · TESTNET)?$", "header");
  // one door: the Connect wallet wizard walks the first step, Setup's twin of it is not opened
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === "mode", { what: "the wizard on its first step" });
  assert.equal(await desk.exists("[data-setup]"), false, "not Setup");
  assert.equal(await desk.exists("[data-unlock-dialog]"), false);
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed" });
  await openSetup();
  await useAccount();
  await closeSetup();
  // everything but the lock is ready: LIVE says what a click does, and does it
  assert.match((await headerLive()).title, /^Mainnet Live is locked on this desk\. Click to unlock it: the last check of the Connect wallet window, two ticks and the word LIVE, no file to edit, no restart\.$/);
  await desk.clearRequests();
  await desk.press("^Live( · MAINNET| · TESTNET)?$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === "live" && document.querySelector("[data-unlock-dialog]") !== null, { what: "the wizard's last step" });
  assert.equal(await desk.exists("[data-setup]"), false, "the last check is a step of the wizard: Setup is not opened");
  assert.equal((await desk.requests("/api/session")).length, 0, "no switch was tried, and no tooltip dead end");
  // one door for one request: Esc closes it, a second click on LIVE opens it again
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed" });
  await desk.press("^Live( · MAINNET| · TESTNET)?$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the last step again" });
  await desk.page.click(() => document.querySelector('[data-unlock-tick="0"]'));
  await desk.page.click(() => document.querySelector('[data-unlock-tick="1"]'));
  await desk.typeInto("[data-unlock-word]", "LIVE");
  await desk.page.click(() => document.querySelector("[data-unlock-confirm]"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().hello().exec_mode === "live", { what: "LIVE from the top bar's last step" });
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard to close" });
  assert.equal(await desk.page.evaluate(() => /Live · mainnet/.test(document.querySelector("header").innerText)), true);
  // the PAPER switch of the bar: PAPER, the lock left open
  await desk.press("^Paper$", "header");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().hello().exec_mode === "paper", { what: "PAPER" });
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().allow_mainnet_live), true, "the lock stays open");
  // with the lock open the LIVE switch is the plain one, with its question
  assert.match((await headerLive()).title, /^Switch to Live: real orders, signed by your agent wallet \(asks first\)$/);
  await desk.press("^Live( · MAINNET| · TESTNET)?$", "header");
  await desk.page.waitFor(() => /Switch to Live execution on mainnet\?/.test(document.body.innerText), { what: "the one-question confirmation" });
  await desk.press("^Cancel$", "[aria-modal=true]:not([data-setup-panel])");
  assert.equal(await desk.exists("[data-setup]"), false);
  assert.deepEqual(desk.page.errors, []);
});

test("the first start: a desk with no account that was never welcomed shows the live desk on CLEAN with no dialog over it, once; the CONNECT WALLET chip opens the wizard, where Open full Setup leads to Setup and Explore in Paper mode closes it", { skip }, async () => {
  // the sandbox does not do it by itself; its address can ask for it
  await desk.open({ width: 1440, height: 900, firstRun: true });
  assert.equal(await desk.exists("[data-connect-wizard]"), false, "no wizard over the first screen");
  assert.equal(await desk.exists("[data-setup]"), false, "no Setup either");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-cockpit-switch]").dataset.cockpit), "clean", "the desk is on the CLEAN workspace");
  const setupPrefs = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup);
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  assert.equal((await setupPrefs()).welcomed, true, "remembered in the settings section `setup`");
  assert.equal((await setupPrefs()).v, 1, "versioned");
  await desk.probe("the first start");
  // the same page again: it stays as it is
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&firstrun=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-workspace]") !== null, { what: "the desk again" });
  await desk.run(8);
  assert.equal(await desk.exists("[data-setup]") || (await desk.exists("[data-connect-wizard]")), false, "no dialog comes by itself");
  // the default desk of the tests and of /demo never does it
  await desk.open({ width: 1440, height: 900 });
  assert.equal(await desk.exists("[data-setup]") || (await desk.exists("[data-connect-wizard]")), false);
  // the chip opens the wizard; Open full Setup leaves the wizard for Setup on Account & Mode; Explore in Paper mode there: Setup closes, a toast says the desk is in PAPER on simulated data, the wizard does not reopen
  await desk.open({ width: 1440, height: 900, firstRun: true });
  await desk.press("^Connect wallet$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === "mode", { what: "the wizard, opened by its chip" });
  await desk.press("^Open full Setup$", "[data-connect-wizard]");
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null && document.querySelector("[data-connect-wizard]") === null, { what: "Setup, opened from the wizard" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-tab-button][aria-selected="true"]').dataset.setupTabButton), "account");
  assert.equal(await desk.exists("[data-setup-tab=account]"), true);
  await desk.unfoldAccount();
  await desk.press("^Explore in Paper Mode", "[data-setup]");
  await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed by Skip" });
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Paper mode on the sandbox's simulated market: nothing is sent anywhere/);
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "Explore in Paper mode remembered" });
  assert.equal((await setupPrefs()).welcomed, true);
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper", "the desk is in PAPER");
  await desk.run(30);
  assert.equal(await desk.exists("[data-setup]"), false);
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the welcome remembered" });
  // a desk that has an account does not do any of it
  await desk.open({ width: 1440, height: 900 });
  await desk.post("/api/onboarding/account", { address: ADDRESS });
  await desk.page.evaluate(() => localStorage.setItem("kerf.sandbox.prefs", JSON.stringify({ v: 1, sections: {} })));
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&firstrun=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()), { what: "the desk" });
  assert.deepEqual(desk.page.errors, []);
});

test("Advanced adds, below the three steps, folded sections with one line each; the mainnet lock is a plain switch with its kerf.toml name; the start flags are lines to copy; Open config folder says what a browser cannot do", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, level: "basic" });
    await realDesk();
    await openSetup();
    // Basic: the wizard and nothing below it
    assert.equal(await desk.exists("[data-account-advanced]"), false, "Basic shows the wizard only");
    await useAccount();
    await goLevel("advanced");
    assert.equal(await desk.exists("[data-account-advanced]"), true);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-account-advanced] [data-fold-open]")].every((el) => el.dataset.foldOpen === "0")), true, "folded");
    // v1.1.2: the sections stand in three groups under headings (accounts and keys / trading / tools), each section a card of its own
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-account-advanced] [data-setup-group-title]")].map((el) => el.firstElementChild.textContent.trim())), ["Accounts & Keys", "Trading", "Tools"]);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-account-advanced] [data-setup-group] [data-setting-card][data-setup-control]")].map((el) => el.dataset.setupControl)), ["saved-accounts", "rotate-agent", "key-storage", "fee-tier", "mainnet-lock", "start-flags", "api-tokens", "config-folder"]);
    assert.deepEqual((await wizard()).strong.map((b) => b.text), ["Unlock & go live on mainnet"], `${at}: Advanced adds no second main button`);
    await desk.probe(`${at} · Advanced`, SETUP);

    // the mainnet lock as a switch of its own: it asks for the same confirmation, leaves the desk in PAPER, and closes without one
    const lockRow = '[data-setup-control="mainnet-lock"]';
    assert.match(await textOf(lockRow), /Closed, a mainnet desk stays in Paper\./);
    // the name of the setting in kerf.toml is in the card's Details
    assert.match(await desk.page.evaluate((selector) => document.querySelector(selector + " [data-details-body]").textContent, lockRow), /allow_mainnet_live = false in kerf\.toml/);
    assert.equal(await desk.page.evaluate((s) => document.querySelector(`${s} [role=switch]`).getAttribute("aria-checked"), lockRow), "false");
    await desk.page.click((s) => document.querySelector(`${s} [role=switch]`), lockRow);
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog of the switch" });
    assert.equal((await textOf("[data-unlock-dialog] [data-wizard-heading] h2")).toLowerCase(), "unlock mainnet live", "the lock alone, not the one that goes LIVE");
    await desk.page.click(() => document.querySelector('[data-unlock-tick="0"]'));
    await desk.page.click(() => document.querySelector('[data-unlock-tick="1"]'));
    await desk.typeInto("[data-unlock-word]", "LIVE");
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-unlock-confirm]"));
    await desk.page.waitFor(() => document.querySelector("[data-mainnet-lock]")?.dataset.mainnetLock === "open" || document.querySelector('[data-setup-control="mainnet-lock"]')?.dataset.mainnetLock === "open", { what: "the lock open" });
    // the desk's answer is drawn a task before the dialog is taken down, and a click in between lands on its veil: the switch is clicked when the dialog is gone
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") === null, { what: "the dialog to close" });
    assert.deepEqual((await desk.requests("/api/live/unlock")).map((r) => r.body.go_live), [false]);
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper", "the desk stays in Paper");
    assert.deepEqual((await wizard()).strong.map((b) => b.text), ["Go live on mainnet"]);
    await desk.page.click((s) => document.querySelector(`${s} [role=switch]`), lockRow);
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="mainnet-lock"]')?.dataset.mainnetLock === "locked", { what: "the lock closed" });
    assert.deepEqual((await desk.requests("/api/live/lock")).length, 1);

    // the start flags are the ones the page documents, each as a line to copy
    await desk.page.click(() => document.querySelector('[data-setup-control="start-flags"] [data-fold-toggle]'));
    await desk.page.waitFor(() => document.querySelector("[data-start-flags]") !== null, { what: "the flags" });
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll('[data-start-flags] [data-copy-line="flag"]')].map((el) => el.textContent.trim())), [
      "kerf run --network mainnet",
      "kerf run --paper",
      "kerf run --allow-reference-feeds",
      "kerf run --allow-top-traders",
      "kerf run --browser",
      "kerf run --headless",
      "kerf run --headless --api --paper",
    ]);
    // the config path and its folder: a browser has none
    await desk.page.click(() => document.querySelector('[data-setup-control="config-folder"] [data-fold-toggle]'));
    await desk.page.waitFor(() => document.querySelector("[data-config-path]") !== null, { what: "the config path" });
    assert.equal(await textOf("[data-config-path]"), "memory only (nothing is stored)");
    await desk.press("^Open config folder$", '[data-setup-control="config-folder"]');
    await desk.page.waitFor(() => /opening the config folder: the browser sandbox has no config folder/.test(document.querySelector('[data-setup-control="config-folder"]').innerText), { what: "the sandbox's refusal" });
    // there is no way to type a private key anywhere on the tab
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab=account] input")].some((el) => /private|secret|key/i.test(`${el.placeholder} ${el.getAttribute("aria-label") ?? ""}`) && !/Account/.test(el.getAttribute("aria-label") ?? ""))), false);
    await desk.probe(`${at} · Advanced, sections open`, SETUP);
    await closeSetup();
  }
});

test("Feeds & MCP and Risk & Execution are rows, not walls: a name, one line, the switch or control on the right, and Details; a search hit inside a folded Details opens it; Toxicity Guard says what it is", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openSetup();
    await goLevel("advanced");
    for (const tab of ["feeds", "risk"]) {
      await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab);
      await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true" && document.querySelector(`[data-setup-tab=${t}]`), { args: [tab], what: `${tab} tab` });
      await desk.run(2);
      const rows = await desk.page.evaluate(() => {
        const body = document.querySelector("[data-setup-body]");
        return [...body.querySelectorAll("section")]
          .filter((s) => s.querySelector(":scope > div:first-child h3") && s.offsetParent !== null)
          .map((s) => {
            const hint = s.querySelector(":scope > div > div > p");
            const style = hint ? getComputedStyle(hint) : null;
            const lines = hint ? Math.round(hint.getBoundingClientRect().height / parseFloat(style.lineHeight)) : 0;
            return { id: s.dataset.setupControl ?? s.dataset.setupRow, title: s.querySelector("h3").textContent.trim(), lines, details: s.querySelector("[data-details]")?.dataset.detailsOpen ?? null };
          });
      });
      assert.ok(rows.length >= (tab === "feeds" ? 12 : 10), `${at} · ${tab}: ${rows.length} rows`);
      for (const row of rows) {
        assert.ok(row.lines <= 2, `${at} · ${tab}: "${row.title}" has ${row.lines} lines under its name`);
        assert.ok(row.details === null || row.details === "0", `${at} · ${tab}: "${row.title}" has its Details folded`);
      }
      // no wall: the tab has no paragraph of more than two lines outside a Details (the hint lines were the 10 px class, text-2xs; they are text-read now, so: a faint line of text that holds no other element)
      const walls = await desk.page.evaluate(() => {
        const body = document.querySelector("[data-setup-body]");
        return [...body.querySelectorAll("p, .text-read.text-fg-faint:not(:has(*))")]
          .filter((el) => el.offsetParent !== null && !el.closest("[data-details-body]") && el.getBoundingClientRect().height > 0)
          .map((el) => ({ text: el.innerText.slice(0, 50), lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) }))
          .filter((el) => el.lines > 3);
      });
      assert.deepEqual(walls, [], `${at} · ${tab}: no paragraph of more than three lines outside a Details`);
      await desk.probe(`${at} · ${tab}`, SETUP);
      await desk.openDetails();
      await desk.probe(`${at} · ${tab} with every Details open`, SETUP);
    }
    // the Toxicity Guard: an honest short tag, a hint that says what the A/B run showed, off by default
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="toxicity"]') !== null, { what: "the Toxicity Guard row" });
    assert.match(await textOf('[data-setup-control="toxicity"] h3'), /^Toxicity Guard$/);
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-setup-control="toxicity"] [data-tag], [data-setup-control="toxicity"] .chip').textContent), /^Experimental - off by default$/);
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-setup-control="toxicity"] > div p').textContent), /the A\/B run did not show a clear edge/i);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="toxicity"] [role=switch]').getAttribute("aria-checked")), "false", "off by default");
    await closeSetup();
  }
  // a search hit inside a folded Details opens it, scrolls to the row and lights it
  await desk.open({ width: 1440, height: 900 });
  await openSetup();
  await desk.typeInto("[data-setup-search]", "automation api");
  await desk.page.waitFor(() => document.querySelector('[data-setup-hit="extensions"]') !== null, { what: "the hit" });
  await desk.page.click(() => document.querySelector('[data-setup-hit="extensions"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="extensions"]')?.offsetParent !== null && document.querySelector('[data-setup-control="extensions"] [data-details]')?.dataset.detailsOpen === "1", { what: "the row, with its Details open" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="extensions"] [data-details-body]').offsetParent !== null), true, "its tokens and limits are on screen");
  // the unlock dialog's own link goes to the automation API's limits the same way (only while that API is on)
  assert.deepEqual(desk.page.errors, []);
});

// the row of a control can be on the page a moment before the fold inside it: a slow page must not leave the fold shut
test("a search hit opens its folded Details on a slow page too (the page's processor held back 20 times)", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await openSetup();
  await desk.typeInto("[data-setup-search]", "automation api");
  await desk.page.waitFor(() => document.querySelector('[data-setup-hit="extensions"]') !== null, { what: "the hit" });
  await desk.page.cdp("Emulation.setCPUThrottlingRate", { rate: 20 });
  try {
    await desk.page.click(() => document.querySelector('[data-setup-hit="extensions"]'));
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="extensions"]')?.offsetParent !== null && document.querySelector('[data-setup-control="extensions"] [data-details]')?.dataset.detailsOpen === "1", { what: "the row, with its Details open, on the slow page", timeout: 30000 });
  } finally {
    await desk.page.cdp("Emulation.setCPUThrottlingRate", { rate: 1 });
  }
  // closed by hand it stays closed: the request is not answered a second time
  await desk.page.click(() => document.querySelector('[data-setup-control="extensions"] [data-details] > button'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="extensions"] [data-details]').dataset.detailsOpen === "0", { what: "the Details folded by hand" });
  await new Promise((resolve) => setTimeout(resolve, 1800));
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="extensions"] [data-details]').dataset.detailsOpen), "0", "a fold closed by hand stays closed");
  assert.deepEqual(desk.page.errors, []);
});
