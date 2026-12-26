// Setup's account overview, the one-click wallet setup, the signed webhook section and the line
// that says how the desk is shown, in a real browser on the desk's simulated core. The core's
// answers for the accounts and for onboarding are replaced in the page by a fake one that records
// every call, so what the screen does with an answer can be told from what the call was.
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

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];

const MAIN = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const SUBA = "0x035605fc2f24d65300227189025e90a0d947f16c";
const SUBB = "0x1111111111111111111111111111111111111111";
const SUBC = "0x2222222222222222222222222222222222222222";
const SUBD = "0x3333333333333333333333333333333333333333";
const AGENT = "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-accounts-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1280, height: 900 });
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__CALLS__ = [];
      window.__HELLO__ = {};
      window.__FAKE__ = {};
      window.__WALLET_LOG__ = [];
      window.__WALLET__ = { account: "${MAIN}", reject: false };
      if (new URLSearchParams(location.search).has("wallet")) {
        window.ethereum = {
          request: async ({ method, params }) => {
            window.__WALLET_LOG__.push({ method, params });
            if (method === "eth_requestAccounts") return [window.__WALLET__.account];
            if (method === "eth_chainId") return "0xa4b1";
            if (method === "eth_signTypedData_v4") {
              if (window.__WALLET__.reject) throw { code: 4001, message: "User rejected the request." };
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
          // the hello the page gets is the simulated one with whatever a test put into __HELLO__. A page with a fake wallet (?wallet=1) or
          // opened as the wallet page (?real=1) is a real desk's: the sandbox of /demo never touches a wallet (src/demoLock.ts), so its
          // core says it is not the sandbox, unless a test puts sandbox into __HELLO__ itself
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
    })();`,
  });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

/**
 * The settings of a first visit that already saw the wizard: a page that is a real desk's (see the hello patch above) with no account opens Setup
 * by itself the first time, and these tests open it by hand.
 */
const WELCOMED = () => {
  localStorage.clear();
  localStorage.setItem("kerf.sandbox.prefs", JSON.stringify({ v: 1, sections: { setup: { v: 1, tab: "account", level: "basic", welcomed: true } } }));
};

/** Opens the desk; `before` runs in the page first, to set what the fake core and the fake wallet answer. */
async function openDesk({ width = 1280, height = 900, wallet = false, setup = "" } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.evaluate(WELCOMED).catch(() => {});
  await page.goto(`${server.url}/?seed=42&frozen=1${wallet ? "&wallet=1" : ""}`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  if (setup) {
    await page.evaluate(setup);
    await page.evaluate(() => window.__push());
  }
  await run(4);
}

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frames();
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  // a switch has no text of its own: it is found by the words it is labelled with
  return [...(root?.querySelectorAll('button, [role="tab"], [role="switch"], [role="menuitem"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && (re.test(b.textContent.trim()) || (b.getAttribute("role") === "switch" && re.test(b.getAttribute("aria-label") ?? "")))).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "") => {
  await page.click(findButton, pattern, scope);
  await frames();
};
/** the ways that are not the wizard are folded where a wallet is at hand (the entry card of Account & Mode): unfolds them */
const openManual = async () => {
  await page.waitFor(() => document.querySelector("[data-manual-way]") !== null, { what: "the entry card" });
  if (await page.evaluate(() => document.querySelector("[data-manual-way]").dataset.manualOpen === "0")) await page.click(() => document.querySelector("[data-manual-toggle]"));
  await frames();
};
/** whether a button like this is on screen */
const present = (pattern, scope = "") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);
/** a button of the webhook's row (its Details have to be open: the address, the secret, the window and the examples are in them) */
const hookButton = (pattern) => {
  const section = document.querySelector('[data-setup-control="webhook"]');
  const re = new RegExp(pattern, "i");
  return [...(section?.querySelectorAll("button") ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
/** unfolds the Details of the webhook's row */
const openHook = async () => {
  await page.waitFor(() => document.querySelector('[data-setup-control="webhook"] [data-details-toggle]') !== null, { what: "the webhook row" });
  if (await page.evaluate(() => document.querySelector('[data-setup-control="webhook"] [data-details]').dataset.detailsOpen === "0")) await page.click(() => document.querySelector('[data-setup-control="webhook"] [data-details-toggle]'));
  await frames();
};
const pressHook = async (pattern) => {
  await page.click(hookButton, pattern);
  await frames();
};
const bodyText = () => page.evaluate(() => document.body.innerText);
const calls = (prefix = "") => page.evaluate((p) => window.__CALLS__.filter((c) => c.path.startsWith(p)), prefix);
/** the text of an element as it is shown, in lower case: the style sheet sets headings and buttons in capitals */
const clip = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim().toLowerCase() ?? null, selector);

/** Opens Setup in Advanced (the whole of it) on a tab: Account & Mode, with its saved accounts unfolded, unless another is named. */
async function openSetup(tab = "account") {
  await press("^Setup$");
  await page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await press("^All settings$", "[data-setup]");
  if (tab !== "account") await goTab(tab);
  // the saved accounts and their overview are a folded section of Advanced: they are opened with it
  else {
    await page.waitFor(() => document.querySelector('[data-setup-control="saved-accounts"] [data-fold-toggle]') !== null, { what: "the saved accounts of All settings" });
    await page.click(() => document.querySelector('[data-setup-control="saved-accounts"] [data-fold-toggle]'));
  }
  await frames();
}

/** A tab of Setup by its id (account, risk, hotkeys, workspace, feeds). */
async function goTab(id) {
  await page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await frames();
}

async function typeInto(find, text, ...args) {
  const found = await page.evaluate(`(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${String(find).slice(0, 120)}`);
  await page.cdp("Input.insertText", { text });
  await frames();
}

/** the main account, set up on the page's network with two saved sub-accounts */
const SAVED = `(() => {
  window.__HELLO__ = {
    account: "${MAIN}",
    account_role: { kind: "master" },
    accounts: [{ name: "Main", address: "${MAIN}" }, { name: "Scalps", address: "${SUBA}" }, { name: "Carry", address: "${SUBB}" }],
    agent: "${AGENT}",
    agent_approved: true,
    builder: { approved_tenths: 5 },
  };
})()`;

const OVERVIEW = (readMs) => ({
  accounts: [
    { address: MAIN, name: "Main", selected: true, account_value: 1500.25, margin_used: 200, withdrawable: 1000, positions: 2, unrealized_pnl: -10.5, spot_usdc: 50, error: null },
    { address: SUBA, name: "Scalps", selected: false, account_value: 29.75, margin_used: 0, withdrawable: 29.75, positions: 0, unrealized_pnl: 0, spot_usdc: 0.25, error: null },
    { address: SUBB, name: "Carry", selected: false, account_value: null, margin_used: null, withdrawable: null, positions: null, unrealized_pnl: null, spot_usdc: null, error: "Hyperliquid answered with HTTP 429" },
  ],
  skipped: 3,
  read_ms: readMs,
  scope: "validator perps and spot USDC; HIP-3 dexes show for the active account",
});

/** gives the fake core its answers: the overview and what is asked of it */
const fakeAccounts = (overview) => `(() => {
  const overview = ${JSON.stringify(overview)};
  window.__FAKE__["/api/accounts/overview"] = () => overview;
  window.__FAKE__["/api/accounts/select"] = () => ({});
  window.__FAKE__["/api/accounts/remove"] = () => ({});
  window.__FAKE__["/api/accounts/save"] = (body) => {
    if (body.address === "${SUBD}") throw new Error("an account with this name exists already");
    return {};
  };
  window.__FAKE__["/api/accounts/discover"] = (body) => ({
    master: body.master,
    sub_accounts: [
      { name: "Scalps", address: "${SUBA}", account_value: 29.75, spot_usdc: 0.25, saved: true },
      { name: "Hedge", address: "${SUBC}", account_value: 12, spot_usdc: 0, saved: false },
      { name: "", address: "${SUBD}", account_value: null, spot_usdc: null, saved: false },
    ],
  });
})()`;

test("Setup on the sandbox: how the desk is shown, the wallet step that cannot reach a wallet, the simulated account", { skip }, async () => {
  await openDesk();
  await openSetup("workspace");
  const shown = await clip("[data-desk-window]");
  // (v1.2.3, design review DR-15: the notifications block above says once that this desk runs in a browser tab; this box no longer says it again)
  assert.equal(shown, "shown in: browser");
  await goTab("account");
  await openManual();
  // no wallet extension in this page, and the sandbox has none to connect: step 1 says so and the public address is the way in
  assert.match(await clip("[data-wallet-connect]"), /there is no wallet to connect here\. paste any address: nothing is signed or sent\./);
  // its button opens the one modal of the lockdown (tests/demo-lock-visual.test.mjs walks it): no wallet is asked for anything
  assert.equal(await present("^Connect browser wallet"), true, "its button is there");
  await press("^Connect browser wallet");
  await page.waitFor(() => document.querySelector("[data-demo-lock]") !== null, { what: "the lockdown modal" });
  await press("^Close$", "[data-demo-lock]");
  await page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "the modal closed" });
  // the sandbox's one account, simulated: its overview is under Advanced, in Saved accounts and sub-accounts
  await page.click(() => document.querySelector('[data-setup-control="saved-accounts"] [data-fold-toggle]'));
  await page.waitFor(() => document.querySelector("[data-account-totals]") !== null, { what: "the overview" });
  const row = await clip("[data-account]");
  assert.match(row, /^sandbox paper account \| 0x0000\.\.\.0000 \| \$100,000 \$0\.00 \$100,000 0 \$0\.00 \$10,000 active$/);
  assert.equal(await clip("[data-account-totals]"), "total · 1 of 1 read $100,000 $0.00 $100,000 0 $0.00 $10,000");
  assert.match(await clip("[data-accounts-scope]"), /^simulated figures of the sandbox's paper account\./);
  // no account saved: the sub-accounts cannot be listed, and the button says why
  await press("^Find sub-accounts$");
  await page.waitFor(() => /Save an account first/.test(document.querySelector("[data-accounts-panel]").innerText), { what: "the reason" });
  assert.deepEqual(page.errors, []);
});

test("the overview: the active account marked, a failed read in its row, totals of what was read, sorting, Switch, Refresh", { skip }, async () => {
  await openDesk({ setup: `${SAVED}; ${fakeAccounts(OVERVIEW(1_795_800_000_000))}` });
  await openSetup();
  await page.waitFor(() => document.querySelectorAll("[data-account]").length === 3, { what: "three rows" });
  const names = () => page.evaluate(() => [...document.querySelectorAll("[data-account]")].map((row) => row.querySelector("span.truncate").textContent));
  assert.deepEqual(await names(), ["Main", "Scalps", "Carry"]);
  const main = await clip(`[data-account="${MAIN}"]`);
  assert.match(main, /^main \| master \| 0x8c96\.\.\.7f1d \| \$1,500\.25 \$200\.00 \$1,000\.00 2 -\$10\.50 \$50\.00 active$/);
  assert.equal(await page.evaluate((address) => document.querySelectorAll(`[data-account="${address}"] button`).length, MAIN), 0, "no Switch on the active row");
  // an account that could not be read: dashes in its row, never zeros, and the reason under it
  assert.match(await clip(`[data-account="${SUBB}"]`), /^carry \| 0x1111\.\.\.1111 \| — — — — — — /);
  assert.equal(await clip("[data-account-error]"), "× could not be read: hyperliquid answered with http 429");
  assert.equal(await clip("[data-account-totals]"), "total · 2 of 3 read $1,530.00 $200.00 $1,029.75 2 -$10.50 $50.25");
  assert.equal(await clip("[data-accounts-scope]"), "validator perps and spot usdc; hip-3 dexes show for the active account 3 more saved accounts are not shown: an overview reads 20 at a time.");
  assert.match(await clip("[data-accounts-panel]"), /^read \d\d:\d\d:\d\d · every 30 s while this is open/);

  // sorting: a click on a header orders by it, the unknown figure of the failed account always last
  const header = (label) => page.click((text) => [...document.querySelectorAll("[data-accounts-panel] th button")].find((b) => b.textContent.trim().startsWith(text)), label);
  await header("Value");
  assert.deepEqual(await names(), ["Main", "Scalps", "Carry"], "from the largest");
  await header("Value");
  assert.deepEqual(await names(), ["Scalps", "Main", "Carry"], "from the smallest, Carry still last");
  await header("Value");
  assert.deepEqual(await names(), ["Main", "Scalps", "Carry"], "the saved order again");
  await header("uPnL");
  assert.deepEqual(await names(), ["Scalps", "Main", "Carry"], "$0.00 before -$10.50");
  await header("Account");
  assert.deepEqual(await names(), ["Carry", "Main", "Scalps"], "names from A");
  await header("Account");
  assert.deepEqual(await names(), ["Scalps", "Main", "Carry"], "names from Z");
  await header("Account");
  assert.deepEqual(await names(), ["Main", "Scalps", "Carry"]);

  // Switch sends the address; Refresh reads again
  const reads = async () => (await calls("/api/accounts/overview")).length;
  const before = await reads();
  await page.click((address) => document.querySelector(`[data-account="${address}"] button`), SUBA);
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/accounts/select"), { what: "the switch" });
  assert.deepEqual((await calls("/api/accounts/select"))[0].body, { address: SUBA });
  await press("^Refresh$");
  await page.waitFor((n) => window.__CALLS__.filter((c) => c.path === "/api/accounts/overview").length > n, { args: [before], what: "a new read" });
  // a switch the core refuses shows its reason in the panel
  await page.evaluate(() => {
    window.__FAKE__["/api/accounts/select"] = () => {
      throw new Error("Stop active engines before switching account: 1 Smart Maker running");
    };
  });
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await page.click((address) => document.querySelector(`[data-account="${address}"] button`), SUBA);
  await page.waitFor(() => /Stop active engines before switching account: 1 Smart Maker running/.test(document.querySelector("[data-accounts-panel]").innerText), { what: "the refusal" });
  assert.deepEqual(page.errors, []);
});

test("the overview is read again when the saved accounts change, and a read that fails keeps the table with the reason", { skip }, async () => {
  await openDesk({ setup: `${SAVED}; ${fakeAccounts(OVERVIEW(1_795_800_000_000))}` });
  await openSetup();
  await page.waitFor(() => document.querySelectorAll("[data-account]").length === 3, { what: "the rows" });
  const reads = () => calls("/api/accounts/overview").then((list) => list.length);
  const first = await reads();
  // another account is saved elsewhere: the desk's hello lists it, and the overview is asked again
  await page.evaluate(`(() => { window.__HELLO__.accounts = [...window.__HELLO__.accounts, { name: "New", address: "${SUBC}" }]; window.__push(); })()`);
  await page.waitFor((n) => window.__CALLS__.filter((c) => c.path === "/api/accounts/overview").length > n, { args: [first], what: "a read after the change" });
  await page.evaluate(() => {
    window.__FAKE__["/api/accounts/overview"] = () => {
      throw new Error("Hyperliquid did not answer in time");
    };
  });
  await press("^Refresh$");
  await page.waitFor(() => /Hyperliquid did not answer in time/.test(document.querySelector("[data-accounts-panel]").innerText), { what: "the reason" });
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-account]").length), 3, "the last table stays");
  assert.deepEqual(page.errors, []);
});

test("sub-accounts: listed under the master, named as Hyperliquid names them, the name editable, Save and Save all with the reason of each refusal", { skip }, async () => {
  await openDesk({ setup: `${SAVED}; ${fakeAccounts(OVERVIEW(1_795_800_000_000))}` });
  await openSetup();
  await page.waitFor(() => document.querySelectorAll("[data-account]").length === 3, { what: "the rows" });
  await press("^Find sub-accounts$");
  await page.waitFor(() => document.querySelector("[data-subaccounts]") !== null, { what: "the sub-accounts" });
  assert.deepEqual((await calls("/api/accounts/discover"))[0].body, { master: MAIN });
  const rows = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("[data-subaccounts] input")].map((input) => {
        const row = input.closest("div.flex");
        return { address: input.getAttribute("aria-label").replace("Name for ", ""), name: input.value, disabled: input.disabled, text: row.innerText.replace(/\s+/g, " ").trim() };
      }),
    );
  let list = await rows();
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((r) => [r.name, r.disabled]), [["Scalps", true], ["Hedge", false], ["Sub 0x3333...3333", false]], "an empty name gets the address; what is saved is locked");
  assert.match(list[0].text, /saved ✓$/i);
  assert.match(list[1].text, /value \$12\.00 · spot USDC \$0\.00 Save$/i);
  assert.match(list[2].text, /value — · spot USDC — Save$/i, "no figure is shown as a zero");
  assert.match(await clip("[data-subaccounts]"), /^sub-accounts of 0x8c96\.\.\.7f1d · 3 found \| save all \(2\)/);

  // the name is edited before saving
  await typeInto((address) => document.querySelector(`input[aria-label="Name for ${address}"]`), "Hedge fund", SUBC);
  await page.click((address) => document.querySelector(`input[aria-label="Name for ${address}"]`).closest("div.flex").querySelector("button"), SUBC);
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/accounts/save"), { what: "the save" });
  assert.deepEqual((await calls("/api/accounts/save"))[0].body, { name: "Hedge fund", address: SUBC });
  await page.waitFor(() => /save all \(1\)/i.test(document.querySelector("[data-subaccounts]").innerText), { what: "one left" });
  list = await rows();
  assert.equal(list[1].disabled, true);
  assert.match(list[1].text, /saved ✓$/i);

  // Save all: the last one is refused, its reason is in its row
  await press("^Save all");
  await page.waitFor(() => /an account with this name exists already/.test(document.querySelector("[data-subaccounts]").innerText), { what: "the refusal in the row" });
  const saves = await calls("/api/accounts/save");
  assert.deepEqual(saves.at(-1).body, { name: "Sub 0x3333...3333", address: SUBD });
  assert.match(await clip("[data-subaccounts]"), /× an account with this name exists already/);
  // an emptied name is not sent
  const before = (await calls("/api/accounts/save")).length;
  await typeInto((address) => document.querySelector(`input[aria-label="Name for ${address}"]`), "", SUBD);
  await page.click((address) => document.querySelector(`input[aria-label="Name for ${address}"]`).closest("div.flex").querySelector("button"), SUBD);
  await page.waitFor(() => /give the account a name/.test(document.querySelector("[data-subaccounts]").innerText), { what: "the name check" });
  assert.equal((await calls("/api/accounts/save")).length, before);
  assert.deepEqual(page.errors, []);
});

test("the wallet steps in a page with a wallet: step 1 connects and saves the account, step 2 runs the rest, nothing is signed twice, and a declined signature stops at its step", { skip }, async () => {
  const empty = `(() => {
    window.__HELLO__ = { account: null, accounts: [], agent: null, agent_approved: null, builder: { approved_tenths: 0 } };
    const push = () => window.__push();
    window.__FAKE__["/api/accounts/overview"] = () => ({ accounts: [], skipped: 0, read_ms: 1795800000000, scope: "validator perps and spot USDC" });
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
      else window.__HELLO__.builder = { approved_tenths: 5 };
      push();
      return {};
    };
  })()`;
  await openDesk({ wallet: true, setup: empty });
  await openSetup();
  await openManual();
  const stepBox = (id) => `[data-step="${id}"]`;
  assert.match(await clip("[data-wallet-connect]"), /^browser wallet \| metamask or rabby: one click reads your address and saves it\. nothing is signed in this step\./);
  // step 1: Connect wallet reads the address and saves it as the account, and stops there: the approvals are step 2's
  await press("^Connect browser wallet \\(1-Click\\)$", stepBox("wallet"));
  await page.waitFor(() => document.querySelector('section[data-step="agent"]')?.dataset.status === "action", { what: "step 2 as the one that needs something" });
  assert.deepEqual((await calls("/api/onboarding")).map((c) => c.path.replace("/api/onboarding/", "")), ["account"]);
  assert.deepEqual((await calls("/api/onboarding/account"))[0].body, { address: MAIN }, "the wallet's address becomes the account");
  assert.equal(await page.evaluate(() => document.querySelector('[data-rail-step="wallet"]').dataset.status), "ready");

  // step 2: the wallet declines the first signature: the flow stops at the agent approval, and says so
  await page.evaluate(() => {
    window.__WALLET__.reject = true;
  });
  await press("^Approve in Wallet \\(1-Click\\)$", stepBox("agent"));
  await page.waitFor(() => document.querySelector('section[data-step="agent"] [data-problem]') !== null, { what: "the failed step" });
  // one plain block: what happened, the one thing to do, and no row of marks with a tick and a cross in it
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-problem]").length), 1, "one block");
  assert.equal(await clip(`${stepBox("agent")} [data-problem-title]`), "the wallet prompt was closed");
  assert.match(await clip(`${stepBox("agent")} [data-problem-fix]`), /^nothing was signed\. press the button again and approve the request in your wallet\.$/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-onboarding-steps]") === null && document.querySelector("[data-run-line]") === null), true, "no row of marks once the run has stopped");
  assert.deepEqual((await calls("/api/onboarding")).map((c) => c.path.replace("/api/onboarding/", "")), ["account", "agent", "typed-data"]);
  assert.equal((await calls("/api/onboarding/typed-data"))[0].body.signer, MAIN);
  assert.match(await clip(`${stepBox("agent")}`), /retry: approve agent/);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-setup-tab=account] .btn-lime")].filter((b) => b.offsetParent !== null).length), 1, "still one main button");

  // the wallet agrees now: the retry resumes at the agent approval, the account and the agent are not made again
  await page.evaluate(() => {
    window.__WALLET__.reject = false;
  });
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await press("Retry: Approve agent", stepBox("agent"));
  await page.waitFor(() => document.querySelector('[data-rail-step="agent"]')?.dataset.status === "ready", { what: "the end of the flow", timeout: 30_000 });
  const paths = (await calls("/api/onboarding")).map((c) => c.path.replace("/api/onboarding/", ""));
  assert.deepEqual(paths, ["account", "agent", "typed-data", "typed-data", "submit", "typed-data", "submit"]);
  assert.equal(paths.filter((p) => p === "account").length, 1);
  assert.equal(await page.evaluate(() => window.__WALLET_LOG__.filter((c) => c.method === "eth_signTypedData_v4").length), 3, "one declined, two signed");
  assert.match(await bodyText(), /Trade-only agent and fees verified on mainnet/, "a toast says it");
  assert.match(await clip('[data-rail-step="agent"]'), /verified/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-setup-tab=account]").dataset.wizardCurrent), "live");
  assert.deepEqual(page.errors, []);
});

const NATIVE = `window.__HELLO__ = { window: { shown: "native", native_built: true, note: "The window could not be opened: WebView2 is missing, so the desk is in your browser.", notifications: true } }`;

test("the desk's own window has no wallet extension: the button has the desk open a one-time wallet page in the browser, and the window says to continue there", { skip }, async () => {
  await openDesk({
    wallet: true,
    setup: `(() => {
      ${NATIVE};
      window.__FAKE__["/api/onboarding/connect-link"] = () => ({ opened: true, expires_s: 600, page: "/connect-wallet" });
    })()`,
  });
  await openSetup("workspace");
  assert.equal(await clip("[data-desk-window]"), "shown in: own window | the window could not be opened: webview2 is missing, so the desk is in your browser.");
  await goTab("account");
  await openManual();
  assert.match(await clip("[data-wallet-connect]"), /your wallet extension lives in your browser, not in this window\. the button opens a one-time wallet page there; this window follows along\./);
  assert.equal(await present("^Connect browser wallet"), false, "a wallet exists in the test page, but this is the native window");
  assert.equal(await present("^Open Setup in your browser$"), false);
  assert.equal(await page.evaluate(() => document.querySelector("[data-connect-notice]") !== null), false, "nothing to continue yet");
  await press("^Connect wallet in Your Browser$");
  await page.waitFor(() => document.querySelector("[data-connect-notice]") !== null, { what: "the notice" });
  assert.deepEqual(await calls("/api/onboarding/connect-link"), [{ path: "/api/onboarding/connect-link", body: {} }]);
  assert.equal(await clip("[data-connect-notice]"), "continue in your browser: kerf opened the wallet page there (the link works once, for 10 minutes)");
  assert.match(await bodyText(), /Continue in your browser: KERF opened the wallet page there \(the link works once, for 10 minutes\)/);
  assert.equal(await page.evaluate(() => window.__WALLET_LOG__.length), 0, "this window asked no wallet for anything");
  assert.equal(await page.evaluate(() => window.__CALLS__.filter((c) => c.path === "/api/window/browser").length), 0, "the old way is not used");

  // the window follows what is done in the browser: the desk's own pushes
  await page.evaluate(() => {
    window.__HELLO__ = { ...window.__HELLO__, account: "0x8c967e73e7b15087c42a10d344cff4c96d877f1d", account_role: { kind: "master" }, accounts: [{ name: "Main", address: "0x8c967e73e7b15087c42a10d344cff4c96d877f1d" }], agent: "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9", agent_approved: true, builder: { approved_tenths: 5 } };
    window.__push();
  });
  await page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "the window showing the account" });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-rail-step]")].map((s) => [s.dataset.railStep, s.dataset.status])), [["wallet", "ready"], ["agent", "ready"], ["live", "action"]]);
  assert.match(await clip('[data-rail-step="agent"]'), /verified/);
  assert.deepEqual(page.errors, []);
});

test("when the desk cannot open the wallet page, the window says it has no wallet, why, and what to press", { skip }, async () => {
  await openDesk({
    wallet: true,
    setup: `(() => {
      ${NATIVE};
      window.__FAKE__["/api/onboarding/connect-link"] = () => {
        throw new Error("KERF is shutting down: nothing new starts");
      };
    })()`,
  });
  await openSetup();
  await openManual();
  await press("^Connect wallet in Your Browser$");
  await page.waitFor(() => document.querySelector('[data-step="wallet"] [data-problem]') !== null, { what: "the refusal" });
  const shown = await page.evaluate(() => document.querySelector('section[data-step="wallet"] [data-problem]').innerText.replace(/\s+/g, " "));
  assert.match(shown, /^The wallet page did not open Press the button again\. If it keeps failing, open Setup in a browser that has MetaMask or Rabby\. KERF is shutting down/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-connect-notice]") !== null), false, "no notice of a page that did not open");
  assert.deepEqual(page.errors, []);
});

test("the approval button of the desk's own window opens the same wallet page instead of asking a wallet it does not have", { skip }, async () => {
  await openDesk({
    wallet: true,
    setup: `(() => {
      ${NATIVE};
      window.__HELLO__ = { ...window.__HELLO__, account: "${MAIN}", account_role: { kind: "master" }, accounts: [{ name: "Main", address: "${MAIN}" }], agent: "${AGENT}", agent_approved: false, builder: { approved_tenths: 0 } };
      window.__FAKE__["/api/accounts/overview"] = () => ({ accounts: [], skipped: 0, read_ms: 1795800000000, scope: "validator perps and spot USDC" });
      window.__FAKE__["/api/onboarding/connect-link"] = () => ({ opened: true, expires_s: 600, page: "/connect-wallet" });
    })()`,
  });
  await openSetup();
  assert.match(await clip('section[data-step="agent"]'), /your wallet extension lives in your browser, not in this window: the button opens a one-time wallet page there/);
  await press("^Approve in Wallet \\(1-Click\\)$");
  await page.waitFor(() => document.querySelector('section[data-step="agent"] [data-connect-notice]') !== null, { what: "the notice" });
  assert.equal(await clip('section[data-step="agent"] [data-connect-notice]'), "continue in your browser: kerf opened the wallet page there (the link works once, for 10 minutes)");
  assert.equal((await calls("/api/onboarding/connect-link")).length, 1);
  assert.equal((await calls("/api/onboarding/typed-data")).length, 0, "nothing was prepared for a signature that cannot happen here");
  assert.equal(await page.evaluate(() => window.__WALLET_LOG__.length), 0);
  assert.deepEqual(page.errors, []);
});

test("a desk shown in a browser without a wallet extension still sends the visitor to Setup in a browser that has one", { skip }, async () => {
  // a real desk shown in a browser that has no wallet extension (the sandbox itself offers its address form only)
  await openDesk({
    setup: `(() => {
      window.__HELLO__ = { sandbox: false, window: { shown: "browser", native_built: true, note: null, notifications: true } };
      window.__FAKE__["/api/window/browser"] = () => ({ opened: true });
    })()`,
  });
  await openSetup();
  await openManual();
  assert.match(await clip("[data-wallet-connect]"), /no wallet extension in this browser\. paste the public address, or open setup in the browser that has metamask or rabby\./);
  await press("^Open Setup in your browser$");
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/window/browser"), { what: "the request" });
  assert.deepEqual((await calls("/api/window/browser"))[0].body, { page: "setup" });
  assert.equal((await calls("/api/onboarding/connect-link")).length, 0);
  // headless: nothing is shown
  await openDesk({ setup: `(() => { window.__HELLO__ = { window: { shown: "none", native_built: true, note: null, notifications: false } }; })()` });
  await openSetup("workspace");
  assert.equal(await clip("[data-desk-window]"), "shown in: nothing (--headless)");
  assert.deepEqual(page.errors, []);
});

test("everything approved: steps 1 and 2 are done in the rail and offer nothing to press, the card of step 3 has the one main button", { skip }, async () => {
  await openDesk({ wallet: true, setup: `${SAVED}; ${fakeAccounts(OVERVIEW(1_795_800_000_000))}` });
  await openSetup();
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-rail-step]")].map((s) => [s.dataset.railStep, s.dataset.status])), [["wallet", "ready"], ["agent", "ready"], ["live", "action"]]);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("section[data-step]")].map((s) => s.dataset.step)), ["live"], "the card of the last step is the one shown");
  assert.match(await clip('[data-rail-step="agent"]'), /verified \| can trade, never withdraw/);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-setup-tab=account] .btn-lime")].map((b) => b.textContent.trim())), ["Unlock & go live on mainnet"]);
  assert.deepEqual(page.errors, []);
});

test("the header's account menu opens the overview in a window of its own; Escape closes it", { skip }, async () => {
  await openDesk({ setup: `${SAVED}; ${fakeAccounts(OVERVIEW(1_795_800_000_000))}` });
  // the account selector of the middle island (v1.2.1): the account's name; while none is the active one, Connect wallet and the caret of the saved accounts beside it
  await page.click(() => document.querySelector('[data-saved-accounts], [data-hdr-account][aria-haspopup="menu"]'));
  await press("^Accounts overview");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"][aria-label="Accounts"] [data-account]').length === 3, { what: "the overview window" });
  assert.match(await clip('[role="dialog"][aria-label="Accounts"]'), /^accounts · simulated \| close \| /);
  assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"][aria-label="Accounts"]').closest("[data-overlay]") !== null), true, "a desk overlay: the hotkeys stay quiet");
  assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"]').getBoundingClientRect().right <= window.innerWidth), true);
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Accounts"]') === null, { what: "the window closed" });
  assert.deepEqual(page.errors, []);
});

test("Setup, Feeds & MCP: the signed webhook section in the sandbox - switched off, the toggle explains, the window is checked, the examples sign", { skip }, async () => {
  await openDesk();
  await openSetup();
  await goTab("feeds");
  await page.waitFor(() => document.querySelector("[data-hook-state]") !== null, { what: "the webhook section" });
  await openHook();
  assert.equal(await clip("[data-hook-state]"), "off");
  assert.equal(await clip("[data-hook-url]"), "http://127.0.0.1:8787/api/hook/v1/signals");
  assert.equal(await clip("[data-hook-secret]"), "none yet - switching the webhook on creates it");
  assert.equal(await clip("[data-hook-accepted]"), "0");
  const section = () => page.evaluate(() => document.querySelector('[data-setup-control="webhook"]').innerText.replace(/\s+/g, " "));
  assert.match(await section(), /2\/s with bursts of 5 \(429 beyond\) · body up to 64 KiB · timestamp within 30 s of this machine's clock/);
  assert.match(await section(), /listens on 127\.0\.0\.1 only\. A service on another machine .* run a relay on this computer/);
  assert.match(await section(), /Refusals: 401 signature_missing, 401 signature_malformed, 401 bad_signature, 401 outside_window, 401 before_start, 409 replayed, 429 rate_limited, 404 disabled, 403 browser_refused, 413 payload_too_large/);

  // the sandbox has no webhook: the toggle says so
  await page.click(() => document.querySelector('[data-setup-control="webhook"] [role="switch"][aria-label="Enable Signed Webhook"]'));
  await page.waitFor(() => /the sandbox has no webhook: download KERF/.test(document.body.innerText), { what: "the reason" });
  assert.equal(await clip("[data-hook-state]"), "off");

  // the window is checked before it is sent
  const windowField = () => document.querySelector('input[aria-label="Replay window in seconds"]');
  await typeInto(windowField, "4");
  assert.equal(await page.evaluate(() => document.querySelector('input[aria-label="Replay window in seconds"]').className.includes("field-bad")), true);
  const sentBefore = await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/extensions/config").length);
  await pressHook("^Save$");
  await page.waitFor(() => /Window: a whole number of seconds from 5 to 300\./.test(document.body.innerText), { what: "the window check" });
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/extensions/config").length), sentBefore, "nothing was sent");
  await typeInto(windowField, "60");
  await pressHook("^Save$");
  await page.waitFor(() => (window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/extensions/config").at(-1)?.error ?? "").includes("the sandbox has no webhook"), { what: "the sandbox's refusal of the window" });
  assert.deepEqual(await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/extensions/config").at(-1).body), { webhook_window_s: 60 });

  // the examples: the same request in three languages, with the secret read from its file
  const example = () => page.evaluate(() => document.querySelector("[data-hook-example]").textContent);
  assert.match(await example(), /^# sh, bash or zsh with curl and openssl/);
  assert.match(await example(), /openssl dgst -sha256 -hmac "\$SECRET"/);
  await pressHook("^Python$");
  assert.match(await example(), /hmac\.new\(secret\.encode\(\), timestamp\.encode\(\) \+ b"\." \+ body, hashlib\.sha256\)\.hexdigest\(\)/);
  await pressHook("^Node$");
  assert.match(await example(), /createHmac\("sha256", secret\)\.update\(`\$\{timestamp\}\.\$\{body\}`\)\.digest\("hex"\)/);
  assert.match(await example(), /const secretFile = "kerf-hook\.secret";/);
  assert.deepEqual(page.errors, []);
});

test("the webhook section against a core that has it: switch, rotate with a second click, window saved, the API-off warning", { skip }, async () => {
  const hook = (over = {}) => ({
    enabled: true,
    url: "http://127.0.0.1:8787/api/hook/v1/signals",
    secret: "s3cr3t-0123456789abcdef",
    secret_file: "C:\\Users\\me\\AppData\\kerf-hook.secret",
    window_s: 30,
    window_range_s: [5, 300],
    per_s: 2,
    burst: 5,
    body_limit: 65536,
    accepted: 12,
    refused: 3,
    ...over,
  });
  await openDesk({
    setup: `(() => {
      window.__HOOK__ = ${JSON.stringify(hook())};
      window.__API__ = { enabled: false };
      const status = () => ({ ...window.__STATUS__, enabled: window.__API__.enabled, webhook: window.__HOOK__ });
      window.__FAKE__["/api/extensions/status"] = status;
      window.__FAKE__["/api/extensions/config"] = (body) => {
        if (body.webhook !== undefined) window.__HOOK__ = { ...window.__HOOK__, enabled: body.webhook };
        if (body.webhook_window_s !== undefined) window.__HOOK__ = { ...window.__HOOK__, window_s: body.webhook_window_s };
        return status();
      };
      window.__FAKE__["/api/extensions/rotate-hook-secret"] = () => {
        window.__HOOK__ = { ...window.__HOOK__, secret: "rotated-ffffffffffffffff" };
        return status();
      };
    })()`,
  });
  // the real status of the sandbox is the base of the fake one
  await page.evaluate(() => {
    window.__STATUS__ = window.__KERF_SANDBOX__.desk().request("POST", "/api/extensions/status", {}).body.data;
  });
  await openSetup();
  await goTab("feeds");
  await page.waitFor(() => document.querySelector("[data-hook-state]") !== null, { what: "the section" });
  await openHook();
  // on, but the automation API is off: said, and the chip does not claim it is accepting
  assert.equal(await clip("[data-hook-state]"), "on, waiting for the api");
  assert.match(await page.evaluate(() => document.body.innerText), /The automation API is off: the webhook answers 404 until Enable Local Automation API is on\./);
  assert.equal(await clip("[data-hook-accepted]"), "12");
  assert.equal(await clip("[data-hook-refused]"), "3");
  // the secret: masked, shown, rotated only on the second click
  assert.equal(await clip("[data-hook-secret]"), "••••••••••abcdef");
  await pressHook("^Show$");
  assert.equal(await clip("[data-hook-secret]"), "s3cr3t-0123456789abcdef");
  await pressHook("^Hide$");
  await pressHook("^Rotate$");
  assert.equal(await clip("[data-hook-secret]"), "••••••••••abcdef", "one click only arms it");
  assert.equal((await calls("/api/extensions/rotate-hook-secret")).length, 0);
  await pressHook("^Confirm rotate$");
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/extensions/rotate-hook-secret"), { what: "the rotation" });
  await page.waitFor(() => document.querySelector("[data-hook-secret]").innerText.endsWith("ffffff"), { what: "the new secret" });
  // the examples read the secret from the file the core named
  assert.match(await page.evaluate(() => document.querySelector("[data-hook-example]").textContent), /SECRET=\$\(cat 'C:\\Users\\me\\AppData\\kerf-hook\.secret'\)/);
  // the window is saved as a whole number
  await typeInto(() => document.querySelector('input[aria-label="Replay window in seconds"]'), "120");
  await pressHook("^Save$");
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/extensions/config" && c.body.webhook_window_s === 120), { what: "the window saved" });
  assert.equal(await page.evaluate(() => document.querySelector('input[aria-label="Replay window in seconds"]').value), "120");
  assert.match(await page.evaluate(() => document.body.innerText), /timestamp within 120 s of this machine's clock/);
  assert.deepEqual(page.errors, []);
});

for (const [width, height] of [
  [1920, 1080],
  [1280, 720],
]) {
  test(`Setup at ${width}x${height}: the overview, the sub-accounts and the webhook stay inside their windows`, { skip }, async () => {
    await openDesk({ width, height, setup: `${SAVED}; ${fakeAccounts(OVERVIEW(1_795_800_000_000))}` });
    await openSetup();
    await page.waitFor(() => document.querySelectorAll("[data-account]").length === 3, { what: "the rows" });
    await press("^Find sub-accounts$");
    await page.waitFor(() => document.querySelector("[data-subaccounts]") !== null, { what: "the sub-accounts" });
    const overflow = () =>
      page.evaluate(() => {
        const modal = document.querySelector("[data-overlay] .modal");
        const out = [];
        const box = modal.getBoundingClientRect();
        if (box.right > window.innerWidth + 0.5 || box.left < -0.5) out.push(`the Setup window is ${Math.round(box.left)}..${Math.round(box.right)} in a ${window.innerWidth} px page`);
        for (const el of modal.querySelectorAll("[data-accounts-panel], [data-accounts-panel] table, [data-subaccounts], [data-step-rail], section[data-step], [data-desk-window]")) {
          const r = el.getBoundingClientRect();
          if (r.right > box.right + 0.5) out.push(`${el.tagName.toLowerCase()}${el.hasAttribute("data-subaccounts") ? "[subaccounts]" : ""} sticks out of the window by ${Math.round(r.right - box.right)} px`);
        }
        const scroller = document.querySelector("[data-accounts-panel] .overflow-x-auto");
        if (scroller && scroller.scrollWidth > scroller.clientWidth + 1) out.push(`the overview table scrolls sideways (${scroller.scrollWidth} in ${scroller.clientWidth})`);
        for (const el of modal.querySelectorAll("button, input")) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.right > box.right + 0.5) out.push(`${el.tagName.toLowerCase()} "${(el.textContent || el.value || "").trim().slice(0, 20)}" sticks out`);
        }
        return out;
      });
    assert.deepEqual(await overflow(), []);
    await goTab("feeds");
    await page.waitFor(() => document.querySelector("[data-hook-state]") !== null, { what: "the section" });
    assert.deepEqual(await overflow(), []);
    await sleep(0);
    assert.deepEqual(page.errors, []);
  });
}

// ---------------------------------------------------------------------------------------------
// the page the desk opens in the system browser (/#connect-wallet)

/** Opens the wallet page as the system browser gets it from the desk's link: the desk's address with `#connect-wallet`. */
async function openConnect({ width = 1280, height = 900, wallet = true, setup = "" } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.evaluate(WELCOMED).catch(() => {});
  await page.goto(`${server.url}/?seed=42&frozen=1&real=1${wallet ? "&wallet=1" : ""}#connect-wallet`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-connect-wallet]") !== null, { what: "the wallet page on its simulated core" });
  if (setup) {
    await page.evaluate(setup);
    await page.evaluate(() => window.__push());
  }
  await run(2);
}

/** the fake core of an account that is not set up yet: each step of the flow changes what the desk says */
const EMPTY_DESK = `(() => {
  window.__HELLO__ = { account: null, accounts: [], agent: null, agent_approved: null, builder: { approved_tenths: 0 } };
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
    else window.__HELLO__.builder = { approved_tenths: 5 };
    push();
    return {};
  };
})()`;

test("the wallet page is the one-click flow alone: no desk around it, one lime button, the steps, and at the end where to look", { skip }, async () => {
  await openConnect({ setup: EMPTY_DESK });
  assert.equal(await page.evaluate(() => document.title), "Connect wallet | KERF");
  assert.equal(await page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"]') === null && document.querySelector("header") === null), true, "not the desk");
  // v1.2.1: the KERF mark and the network, one sentence, the two signatures with their reasons, the one button
  const ready = await clip("[data-connect-wallet]");
  assert.match(ready, /^connect wallet \| approve a trade-only key \| mainnet \| kerf takes the address from your wallet and shows it here first\. then you approve two things\. your private key never leaves your wallet\. \|/);
  assert.match(ready, /approve the trading agent \| 1 of 2 \| waiting \| approveagent · lets kerf place and cancel orders for you\. it can never withdraw\./);
  assert.match(ready, /approve the builder fee \| 2 of 2 \| waiting \| approvebuilderfee · at most 0\.5 bps, and only on passive twap and orders a bot asks kerf to fill\. your own orders: \$0\./);
  assert.match(ready, /connect wallet$/);
  const oneMain = () => page.evaluate(() => [...document.querySelectorAll("button")].filter((b) => b.classList.contains("btn-lime")).length);
  assert.equal(await oneMain(), 1, "the one main button of the screen");

  // the wallet gives its account: it stands on the page before anything is saved or signed
  await page.click(() => document.querySelector("[data-pick-connect]"));
  await page.waitFor(() => document.querySelector("[data-pick-approve]")?.disabled === false, { what: "the account of the wallet" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-pick-account]").dataset.pickAccount.toLowerCase()), MAIN.toLowerCase());
  assert.deepEqual(await calls("/api/onboarding"), [], "nothing is saved or signed yet");
  assert.equal(await oneMain(), 1, "still one main button");

  // the wallet declines the first signature: the page says which step and why, and offers to go on from there
  await page.evaluate(() => {
    window.__WALLET__.reject = true;
  });
  await page.click(() => document.querySelector("[data-pick-approve]"));
  await page.waitFor(() => document.querySelector("[data-connect-wallet] [data-wizard-problem]") !== null, { what: "the failed step" });
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-connect-wallet] [data-wizard-problem]").length + document.querySelectorAll("[data-connect-wallet] [data-onboarding-steps]").length), 1, "one plain block, no row of marks");
  assert.equal(await clip("[data-connect-wallet] [data-wizard-problem-title]"), "the wallet prompt was closed");
  assert.equal(await present("Retry: Approve agent"), true);
  assert.equal(await page.evaluate(() => document.querySelector("[data-connect-done]") !== null), false);
  for (const [width, height] of VIEWS) {
    await page.viewport(width, height);
    await run(1);
    assert.deepEqual(await page.evaluate(probeLayout), [], `the failed page at ${width}x${height}`);
  }
  await page.viewport(1280, 900);

  // the wallet agrees: the flow resumes at the agent approval and ends with the page's last words
  await page.evaluate(() => {
    window.__WALLET__.reject = false;
  });
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await press("Retry: Approve agent");
  await page.waitFor(() => document.querySelector("[data-connect-done]") !== null, { what: "the end of the flow", timeout: 30_000 });
  assert.equal(await clip("[data-connect-done]"), "connected ✓ | return to kerf. you can close this tab.");
  assert.equal(await present("Connect wallet & approve"), false, "nothing more to press");
  assert.deepEqual((await calls("/api/onboarding")).map((c) => c.path.replace("/api/onboarding/", "")), ["account", "agent", "typed-data", "typed-data", "submit", "typed-data", "submit"]);
  assert.deepEqual((await calls("/api/onboarding/account"))[0].body, { address: MAIN });
  for (const [width, height] of VIEWS) {
    await page.viewport(width, height);
    await run(1);
    assert.deepEqual(await page.evaluate(probeLayout), [], `the finished page at ${width}x${height}`);
  }
  assert.deepEqual(page.errors, []);
});

test("the wallet page in a browser without a wallet extension says so and what to install, and nothing to press", { skip }, async () => {
  await openConnect({ wallet: false, setup: EMPTY_DESK });
  assert.match(await clip("[data-no-wallet]"), /no wallet found in this browser \| install metamask or rabby in this browser and reload this page\. or go back to kerf, press copy link and paste the link into the browser that has your wallet\.$/);
  assert.equal(await present("Connect wallet & approve"), false);
  assert.equal(await page.evaluate(() => document.querySelector("[data-connect-wallet] button") === null), true);
  for (const [width, height] of VIEWS) {
    await page.viewport(width, height);
    await run(1);
    assert.deepEqual(await page.evaluate(probeLayout), [], `${width}x${height}`);
  }
  assert.deepEqual(page.errors, []);
});

test("the wallet page of an account that is set up already says so at once, and follows the desk when it is not", { skip }, async () => {
  await openConnect({ setup: `${SAVED}; ${fakeAccounts(OVERVIEW(1_795_800_000_000))}` });
  assert.equal(await clip("[data-connect-done]"), "connected ✓ | return to kerf. you can close this tab.");
  assert.match(await bodyText(), /The account, the trading agent and the builder fee are set up on mainnet\. Your private key stayed in your wallet\./);
  assert.equal(await present("Connect wallet & approve"), false);
  // the desk says the agent is not approved after all: the button is back
  await page.evaluate(() => {
    window.__HELLO__.agent_approved = false;
    window.__push();
  });
  await page.waitFor(() => document.querySelector("[data-connect-done]") === null, { what: "the page following the desk" });
  assert.equal(await present("Connect wallet & approve"), true);
  assert.deepEqual(page.errors, []);
});
