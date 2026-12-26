// The Connect wallet wizard takes the address from the wallet (owner, 25.12): nothing to paste. Both sides in headless Chrome, with a fake wallet
// (EIP-1193, with accountsChanged) and a fake core that records every request; no real wallet and no network.
//
// The desk's own window: step 2 leads with the wallet, its press opens the page in the browser and step 3 waits for the address. The page of the
// browser, and a desk open in a browser with the extension: the address and what is on it stand there before the first signature.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

const A = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const B = `0x${"b2".repeat(20)}`;
const AGENT = `0x${"a9".repeat(20)}`;
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
let desk;

const INJECT = `(() => {
  window.__CALLS__ = []; window.__HELLO__ = {}; window.__FAKE__ = {}; window.__COPIED__ = []; window.__ASKED__ = [];
  const no = () => { throw { code: 4001, message: "User rejected the request." }; };
  const W = (window.__WALLET__ = { accounts: ["${A}"], chain: "0xa4b1", declineConnect: false, declineSign: false, list: null, listeners: [] });
  // the account is switched in the extension: a wallet with events tells the page
  W.switchTo = (accounts, tell = true) => { W.accounts = accounts; if (tell) for (const f of [...W.listeners]) f(accounts); };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.__COPIED__.push(text); }, readText: async () => { throw new Error("the clipboard is never read"); } } });
  if (new URLSearchParams(location.search).has("wallet")) {
    window.ethereum = {
      on: (event, f) => { if (event === "accountsChanged") W.listeners.push(f); },
      removeListener: (event, f) => { W.listeners = W.listeners.filter((g) => g !== f); },
      request: async ({ method, params }) => {
        window.__ASKED__.push(method);
        if (method === "eth_accounts") return W.accounts;
        if (method === "eth_requestAccounts") return W.declineConnect ? no() : W.accounts;
        if (method === "wallet_requestPermissions") { if (W.list === null) throw { code: -32601, message: "no such method" }; W.accounts = W.list; return []; }
        if (method === "eth_chainId") return W.chain;
        if (method === "eth_signTypedData_v4") return W.declineSign ? no() : "0x" + "ab".repeat(65);
        throw new Error("unexpected wallet call " + method);
      },
    };
  }
  let sandbox;
  Object.defineProperty(window, "__KERF_SANDBOX__", { configurable: true, get: () => sandbox, set: (value) => {
    sandbox = value;
    value.mangle = (m) => m.t !== "hello" ? m : { ...m, sandbox: false, ...window.__HELLO__, builder: { ...m.builder, ...window.__HELLO__.builder } };
    const real = value.transport.fetch.bind(value.transport);
    value.transport.fetch = (route, init) => {
      const handler = window.__FAKE__[route];
      if (!handler) return real(route, init);
      const body = init && init.body ? JSON.parse(init.body) : {};
      window.__CALLS__.push({ path: route, body });
      let answer;
      try { answer = { ok: true, data: handler(body) }; } catch (e) { answer = { ok: false, error: String(e.message || e) }; }
      return Promise.resolve({ status: answer.ok ? 200 : 400, json: () => Promise.resolve(answer) });
    };
    window.__push = () => { const d = sandbox.desk(); d.send(d.hello()); };
  } });
})();`;

/** The fake core: a desk with no account; `__ON__` is what Hyperliquid knows of each address. */
const EMPTY = `(() => {
  const H = (window.__HELLO__ = { account: null, accounts: [], agent: null, agent_approved: null, builder: { approved_tenths: 0, active: true, max_fee_bps: 0.5 } });
  const F = window.__FAKE__, push = () => window.__push();
  window.__ON__ = {};
  F["/api/accounts/preview"] = ({ address }) => { const on = window.__ON__[address] ?? {}; if (on.fails) throw new Error("no answer"); return { address, network: "mainnet", role: on.role ?? { kind: "master" }, balance: { collateral_usd: on.usd ?? 250, available_usd: on.usd ?? 250 }, mode_label: "Standard", saved: false, name: null }; };
  F["/api/onboarding/account"] = ({ address }) => { Object.assign(H, { account: address, account_role: { kind: "master" }, accounts: [{ name: "Main", address }] }); push(); return {}; };
  F["/api/onboarding/agent"] = () => { Object.assign(H, { agent: "${AGENT}", agent_approved: false }); push(); return { agent: "${AGENT}" }; };
  F["/api/onboarding/typed-data"] = (b) => ({ typed_data: { kind: b.kind }, action: { type: b.kind }, nonce: 7, network: b.network });
  F["/api/onboarding/submit"] = (b) => { if (b.action.type === "approveAgent") H.agent_approved = true; else H.builder = { ...H.builder, approved_tenths: 5 }; push(); return {}; };
  F["/api/onboarding/connect-link"] = (b) => { if (window.__LINK_FAILS__) throw new Error("the desk is stopping"); return { opened: b.open !== false, expires_s: window.__LINK_S__ ?? 600, page: "/connect-wallet", url: b.open === false ? "http://127.0.0.1:8787/connect-wallet?token=abc123" : undefined }; };
})()`;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-wallet-first");
  await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: INJECT });
});
after(async () => desk?.stop());

const run = (f, ...args) => desk.page.evaluate(f, ...args);
const click = (s) => desk.page.click((x) => document.querySelector(x), s);
const text = (s) => run((x) => document.querySelector(x)?.innerText.replace(/\s+/g, " ").trim() ?? null, s);
const wait = (f, what, args = []) => desk.page.waitFor(f, { what, args, timeout: 10_000 });
const waitStep = (step) => wait((s) => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === s, `step ${step}`, [step]);
const waitText = (s, t) => wait((x, y) => (document.querySelector(x)?.innerText ?? "").replace(/\s+/g, " ").includes(y), `"${t}" in ${s}`, [s, t]);
const calls = (route) => run((r) => window.__CALLS__.filter((c) => c.path === r).map((c) => c.body), route);
const asked = (method) => run((m) => window.__ASKED__.filter((x) => x === m).length, method);
const tell = (patch) => run((p) => (Object.assign(window.__HELLO__, p), window.__push()), patch);
const signatures = () => run(() => [...document.querySelectorAll("[data-wizard-signature]")].map((e) => e.dataset.state));
const limes = () => run(() => [...document.querySelectorAll("[data-overlay] .btn-lime, [data-connect-wallet] .btn-lime")].map((b) => b.innerText.trim()));
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
async function open({ wallet = false, page = false, width = 1280, height = 720, before: first = "" } = {}) {
  desk.page.errors.length = 0;
  await desk.page.viewport(width, height);
  await desk.page.goto(`${desk.server.url}/no-desk.html`);
  await run(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("kerf.sandbox.prefs", JSON.stringify({ schema_version: 1, sections: { setup: { v: 1, tab: "account", level: "basic", welcomed: true } } }));
  });
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&real=1${wallet ? "&wallet=1" : ""}${page ? "#connect-wallet" : ""}`);
  await wait(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-hdr-account], [data-connect-wallet]") !== null, "the page");
  await run(EMPTY + ";" + first + ";window.__push();");
  await desk.run(4);
  if (page) return;
  await click("[data-hdr-account][data-account-state=none]");
  await waitStep("mode");
  await click("[data-wizard-choice=wallet]");
  await waitStep("address");
}
/** the dialog is whole on the screen and its body needs no scrollbar */
const fits = async (where) => {
  await desk.probe(where, "[data-connect-wizard]");
  const f = await run(() => {
    const m = document.querySelector("[data-connect-wizard] .modal"), b = m.querySelector(".modal-body"), r = m.getBoundingClientRect();
    return { whole: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, scroll: b.scrollHeight - b.clientHeight };
  });
  assert.ok(f.whole && f.scroll <= 1, `${where}: ${JSON.stringify(f)}`);
};

for (const [width, height] of [[1920, 1080], [1280, 720]]) {
  test(`${width}x${height}: step 2 leads with the wallet; its press opens the page and step 3 waits for the address, then shows it and both signatures`, { skip }, async () => {
    await open({ width, height });
    assert.deepEqual([await text("[data-wizard-heading] h2"), await text("[data-wizard-dot=address]"), await limes()], ["Connect your wallet", "2 Wallet", ["Connect in my browser"]]);
    assert.match(await text("[data-wizard-body]"), /Copy link.*Or paste the address.*For a sub-account/);
    assert.deepEqual([await text("[data-wizard-continue]"), await text("[data-wizard-why]")], [null, null], "Continue belongs to the field");
    await fits("step 2");
    await shot(`1-step2-${height}`);
    await click("[data-wizard-open-browser]");
    await waitStep("approve");
    assert.deepEqual(await calls("/api/onboarding/connect-link"), [{ open: true }], "the page is open already");
    assert.match(await text("[data-wizard-account]"), /account from your wallet equity —/);
    assert.match(await text("[data-wizard-link-note]"), /^Continue in your browser\. The link works once, for 10 minutes\.$/);
    assert.deepEqual(await signatures(), ["waiting", "waiting"], "no signature is asked before there is an address");
    await fits("step 3, waiting");
    await shot(`2-step3-waits-${height}`);
    // Back is step 2; the address comes from the page meanwhile and the wizard goes on by itself
    await click("[data-wizard-back]");
    await waitStep("address");
    await tell({ account: A, account_role: { kind: "master" }, accounts: [{ name: "Main", address: A }] });
    await waitStep("approve");
    await waitText("[data-wizard-account]", "0x8c96");
    await wait(() => /equity \$[\d,]+/.test(document.querySelector("[data-wizard-account]").innerText.replace(/\s+/g, " ")), "the equity");
    assert.deepEqual(await signatures(), ["sign", "waiting"]);
    await fits("step 3, with the address");
    await shot(`3-step3-address-${height}`);
    await tell({ agent: AGENT, agent_approved: true });
    await wait(() => document.querySelector("[data-wizard-signature]").dataset.state === "done", "the first signature");
    await tell({ builder: { approved_tenths: 5, active: true, max_fee_bps: 0.5 } });
    await waitStep("connected");
    assert.deepEqual(errors(), []);
  });

  test(`${width}x${height}: a desk open in a browser with the wallet connects right there: the address first, then the two signatures`, { skip }, async () => {
    await open({ wallet: true, width, height });
    assert.deepEqual([await limes(), await text("[data-wizard-copy-link]")], [["Connect wallet"], null]);
    // the person shuts the wallet's question: the reason stands on step 2, where the field is
    await run(() => void (window.__WALLET__.declineConnect = true));
    await click("[data-wizard-connect]");
    await waitText("[data-wizard-problem-title]", "The wallet prompt was closed");
    assert.equal(await run(() => document.querySelector("[data-connect-wizard]").dataset.wizardStep), "address");
    await fits("step 2 with a no");
    await run(() => void (window.__WALLET__.declineConnect = false));
    await click("[data-wizard-connect]");
    await waitStep("approve");
    await wait(() => document.querySelector("[data-wallet-pick]")?.dataset.walletPick === "ok", "the account");
    assert.match(await text("[data-pick-account]"), new RegExp(`${A} ✓Master account · \\$250\\.00 available`.replace("✓", "✓ ?")));
    assert.deepEqual([await calls("/api/onboarding/account"), await asked("eth_signTypedData_v4"), await limes()], [[], 0, ["Approve with this account"]]);
    await fits("step 3 with the account");
    await shot(`4-here-${height}`);
    await click("[data-pick-approve]");
    await waitStep("connected");
    assert.deepEqual([await calls("/api/onboarding/account"), await asked("eth_signTypedData_v4")], [[{ address: A }], 2]);
    assert.deepEqual(errors(), []);
  });
}

test("the page did not open: the reason stands on step 2; Copy link goes on to step 3; a link past its time says so", { skip }, async () => {
  await open({ before: "window.__LINK_FAILS__ = true" });
  await click("[data-wizard-open-browser]");
  await waitText("[data-wizard-problem-title]", "The wallet page did not open");
  await fits("step 2 with a problem");
  await run(() => void ((window.__LINK_FAILS__ = false), (window.__LINK_S__ = 2)));
  await click("[data-wizard-copy-link]");
  await waitStep("approve");
  assert.deepEqual(await run(() => window.__COPIED__), ["http://127.0.0.1:8787/connect-wallet?token=abc123"]);
  assert.match(await text("[data-wizard-link-note]"), /^Link copied\. Paste it into the browser/);
  await waitText("[data-wizard-link-note]", "The link's time is over.");
  await run(() => void (window.__LINK_S__ = 600));
  await click("[data-wizard-open-browser]");
  await waitText("[data-wizard-link-note]", "Continue in your browser.");
  assert.deepEqual(errors(), []);
});

test("the address typed by hand goes the old way with its checks; an account saved already and Watch an address are as they were", { skip }, async () => {
  await open();
  await desk.typeInto("[data-wizard-address]", "0x12");
  assert.deepEqual([await text("[data-wizard-continue]"), await text("[data-wizard-why]")], ["Continue", "Fix the address to continue."]);
  await desk.typeInto("[data-wizard-address]", B);
  await wait(() => document.querySelector("[data-wizard-continue]").disabled === false, "Continue");
  await click("[data-wizard-continue]");
  await waitStep("approve");
  assert.deepEqual([await calls("/api/onboarding/account"), await calls("/api/onboarding/connect-link")], [[{ address: B }], []]);
  // back: the saved address stands in the field, as before
  await click("[data-wizard-back]");
  await waitStep("address");
  assert.deepEqual([await text("[data-wizard-heading] h2"), await limes(), await text("[data-wizard-by-wallet]")], ["Paste your public wallet address", ["Continue"], null]);
  await open();
  await click("[data-wizard-back]");
  await waitStep("mode");
  await click("[data-wizard-choice=watch]");
  await waitStep("address");
  assert.deepEqual([await text("[data-wizard-heading] h2"), await text("[data-wizard-dot=address]"), await limes(), await text("[data-wizard-why]"), await text("[data-wizard-by-wallet]")], ["Watch an address", "2 Address", ["Watch this address"], "Enter your address to continue.", null]);
  assert.deepEqual(errors(), []);
});

const ready = (kind) => wait((k) => document.querySelector("[data-wallet-pick]")?.dataset.walletPick === k, `the account: ${kind}`, [kind]);

test("the page of the browser, several accounts: which one is taken, a switch in the wallet is followed, and one that is not told stops the press before anything is saved", { skip }, async () => {
  await open({ wallet: true, page: true, before: `window.__WALLET__.accounts = ["${A}", "${B}"]; window.__ON__["${B}"] = { usd: 7 }` });
  await click("[data-pick-connect]");
  await ready("ok");
  assert.match(await text("[data-pick-others]"), /shares 2 accounts with this page\. This is the one it is on\./);
  await shot("5-page-account");
  await run((b) => window.__WALLET__.switchTo([b]), B);
  await waitText("[data-pick-account]", B);
  await waitText("[data-pick-line]", "$7.00 available");
  // the wallet's own list
  await run((a) => void (window.__WALLET__.list = [a]), A);
  await click("[data-pick-another]");
  await waitText("[data-pick-account]", A);
  await ready("ok");
  // a wallet that shows no list says how else; the address stays
  await run(() => void (window.__WALLET__.list = null));
  await click("[data-pick-another]");
  await waitText("[data-wizard-problem-title]", "Switch the account in the wallet itself");
  assert.equal(await run(() => document.querySelector("[data-pick-account]").dataset.pickAccount), A);
  // switched without a word to the page: the press saves and signs nothing, and the page shows the account the wallet is on
  await run((b) => window.__WALLET__.switchTo([b], false), B);
  await click("[data-pick-approve]");
  await waitText("[data-pick-account]", B);
  await waitText("[data-wizard-problem-title]", "The account in the wallet changed");
  // the page waits for the button now, not for the wallet
  assert.equal(await text("[data-wizard-progress]"), "Two signatures to approve");
  assert.deepEqual([await calls("/api/onboarding/account"), await calls("/api/onboarding/agent"), await asked("eth_signTypedData_v4")], [[], [], 0]);
  await ready("ok");
  await click("[data-pick-approve]");
  await wait(() => document.querySelector("[data-connect-done]") !== null, "the end");
  assert.deepEqual([await calls("/api/onboarding/account"), await asked("eth_signTypedData_v4")], [[{ address: B }], 2]);
  // the page's access is taken back in the wallet: nothing is held
  await open({ wallet: true, page: true });
  await click("[data-pick-connect]");
  await ready("ok");
  await run(() => window.__WALLET__.switchTo([]));
  await ready("none");
  assert.deepEqual(errors(), []);
});

test("a run that stopped asks the wallet for nothing: the line of progress says what is left to sign, not that it waits", { skip }, async () => {
  const stopped = async (what) => {
    await wait(() => document.querySelector("[data-wizard-problem-title]") !== null, what);
    return text("[data-wizard-progress]");
  };
  // the second signature is refused, and Hyperliquid does not show the first one yet
  const slow = `window.__FAKE__["/api/onboarding/submit"] = (b) => { window.__WALLET__.declineSign = window.__ONE__ === true; return {}; };`;
  for (const page of [true, false]) {
    await open({ wallet: true, page, before: `window.__ONE__ = true; ${slow}` });
    await click(page ? "[data-pick-connect]" : "[data-wizard-connect]");
    await ready("ok");
    await click("[data-pick-approve]");
    assert.equal(await stopped("the refusal"), "One signature to approve", `page ${page}`);
  }
  // both are signed, and Hyperliquid shows neither within its 20 s
  await open({ wallet: true, page: true, before: slow });
  await click("[data-pick-connect]");
  await ready("ok");
  await click("[data-pick-approve]");
  await desk.page.waitFor(() => document.querySelector("[data-wizard-problem-title]") !== null, { what: "the time is over", timeout: 40_000 });
  assert.equal(await text("[data-wizard-progress]"), "Signed, not confirmed yet");
  assert.deepEqual(errors(), []);
});

test("the page of the browser: an empty address, an agent and a sub-account are told, and no signature is asked for them", { skip }, async () => {
  await open({ wallet: true, page: true, before: `window.__ON__["${A}"] = { usd: 0 }` });
  await click("[data-pick-connect]");
  await ready("empty");
  assert.match(await text("[data-pick-account]"), /No deposits yet Hyperliquid refuses the approval of an address that never had a deposit/);
  assert.deepEqual(await limes(), ["Check again"]);
  await desk.probe("the page with an empty account");
  await shot("6-page-empty");
  // the deposit came
  await run((a) => void (window.__ON__[a] = { usd: 40 }), A);
  await click("[data-pick-again]");
  await ready("ok");
  for (const [role, words] of [
    [{ kind: "unsupported", reason: "this is an API (agent) wallet, not an account: enter the account that approved it" }, /cannot trade: this is an API \(agent\) wallet.*Choose the account itself/],
    [{ kind: "sub", master: B }, /Sub-account of 0xb2b2.*Choose its master 0xb2b2/],
  ]) {
    await run((r, b) => void ((window.__ON__[b] = { role: r }), window.__WALLET__.switchTo([b])), role, B);
    await ready("refused");
    assert.match(await text("[data-pick-account]"), words);
    assert.deepEqual([await limes(), await text("[data-pick-anyway]"), await text("[data-pick-approve]")], [["Check again"], null, null]);
    await run((a) => window.__WALLET__.switchTo([a]), A);
    await ready("ok");
  }
  // Hyperliquid does not answer: said, and the person may go on
  await run((a) => (window.__ON__[a] = { fails: true }) && window.__WALLET__.switchTo([a]), B);
  await ready("unread");
  assert.deepEqual([await limes(), await asked("eth_signTypedData_v4"), await calls("/api/onboarding/account")], [["Approve with this account"], 0, []]);
  assert.deepEqual(errors(), []);
});

test("the page of the browser: money in another coin goes on by Approve anyway; a no to the first signature keeps the account and the retry; testnet and another chain", { skip }, async () => {
  await open({ wallet: true, page: true, before: `window.__ON__["${A}"] = { usd: 0 }; window.__HELLO__.network = "testnet"; window.__WALLET__.chain = "0x89"; window.__WALLET__.declineSign = true` });
  await click("[data-pick-connect]");
  await ready("empty");
  await click("[data-pick-anyway]");
  await waitText("[data-wizard-problem-title]", "The wallet prompt was closed");
  assert.deepEqual(await limes(), ["Retry: Approve agent"]);
  assert.equal(await text("[data-wizard-progress]"), "Two signatures to approve");
  await run(() => void (window.__WALLET__.declineSign = false));
  await desk.page.evaluate(() => new Promise((done) => setTimeout(done, 450)));
  await click("[data-connect-wallet] .btn-lime");
  await wait(() => document.querySelector("[data-connect-done]") !== null, "the end");
  const sent = await calls("/api/onboarding/typed-data");
  assert.ok(sent.length === 3 && sent.every((b) => b.network === "testnet" && b.chain_id === 137 && b.signer === A), JSON.stringify(sent));
  assert.deepEqual(errors(), []);
});

test("the wallet page says what it waits for after a second, why after five with a Retry, and nothing under it moves", { skip, timeout: 120_000 }, async () => {
  // an approval that is signed and that Hyperliquid does not show; the desk's own check of it is counted
  const slow = `window.__FAKE__["/api/onboarding/submit"] = () => { window.__push(); return {}; }; window.__FAKE__["/api/onboarding/check"] = () => ({ account: "${A}", agent: "${AGENT}", agent_approved: false, fee_approved: false })`;
  await open({ wallet: true, page: true, before: slow });
  await click("[data-pick-connect]");
  await waitText("[data-pick-trusted]", "Your wallet already trusts this page");
  assert.match(await text("[data-pick-account]"), new RegExp(A), "with the account it gave");
  await wait(() => document.querySelector("[data-pick-approve]")?.disabled === false, "the button of the account");
  await click("[data-pick-approve]");
  await wait(() => document.querySelector("[data-wait-line]")?.dataset.waitLine === "confirm", "both signed");
  assert.equal(await text("[data-wait-what]"), null, "nothing in the first second");
  const bottom = () => run(() => document.querySelector("[data-connect-wallet] .modal").getBoundingClientRect().bottom);
  const was = await bottom();
  await waitText("[data-wait-what]", "Signed. Waiting for Hyperliquid to show it");
  assert.equal(await text("[data-wizard-progress]"), "Signed, not confirmed yet", "the wallet is not what is waited for");
  assert.deepEqual([await text("[data-wait-why]"), await text("[data-wait-retry]")], [null, null]);
  await waitText("[data-wait-why]", "Hyperliquid has not shown it yet. Nothing has to be signed again.");
  await shot("8-wait-why");
  assert.equal(await bottom(), was, "the window stands still");
  assert.deepEqual(await calls("/api/onboarding/check"), []);
  await click("[data-wait-retry]");
  assert.equal((await calls("/api/onboarding/check")).length, 1, "Retry asks the desk to look");
  await tell({ agent_approved: true, builder: { approved_tenths: 5, active: true, max_fee_bps: 0.5 } });
  await waitText("[data-connect-done]", "Connected");
  assert.equal(await text("[data-wait-line]"), null);
  assert.deepEqual(errors(), []);
});
