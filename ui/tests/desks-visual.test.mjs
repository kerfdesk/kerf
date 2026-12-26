// The DESKS tab of the bottom panel and the header's "N DESKS" chip in a real browser, with a list
// of desks the test feeds the page (what the core pushes once a second), and Copy / Lead against
// the sandbox's own simulated desks (src/demo/desks.ts): the settings saved and refused in the
// core's words, a copy started after its confirmation, the fills of the desk on screen mirrored,
// the events, Stop. Every state is also checked for layout at 1920x1080, 1536x864 and 1280x720.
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
import { chooseIn, optionsIn } from "./select-drive.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];
const MAIN = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const SCALPS = "0x035605fc2f24d65300227189025e90a0d947f16c";
const CARRY = "0x1111111111111111111111111111111111111111";
const HEDGE = "0x2222222222222222222222222222222222222222";
const SANDBOX = "0x0000000000000000000000000000000000000000";
const FOLLOWER = "0x00000000000000000000000000000000000000b1";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-desks-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1280, height: 900 });
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__CALLS__ = [];
      window.__HELLO__ = {};
      window.__FAKE__ = {};
      window.__DESKS__ = null;
      let sandbox;
      Object.defineProperty(window, "__KERF_SANDBOX__", {
        configurable: true,
        get: () => sandbox,
        set: (value) => {
          sandbox = value;
          // what the test puts in __HELLO__ and __DESKS__ replaces what the simulated core says
          value.mangle = (message) => {
            if (message.t === "hello") {
              const patch = window.__HELLO__;
              return { ...message, ...patch, window: { ...message.window, ...patch.window }, builder: { ...message.builder, ...patch.builder } };
            }
            if (message.t === "desks" && window.__DESKS__) return { ...message, ...window.__DESKS__ };
            return message;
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
          window.__pushDesks = () => {
            const d = sandbox.desk();
            d.send(d.desks.message());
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

/** Opens the desk; `setup` runs in the page first, to say what the core's hello and list of desks hold. */
async function openDesk({ width = 1280, height = 900, setup = "" } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.evaluate(() => localStorage.clear()).catch(() => {});
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  if (setup) await page.evaluate(setup);
  await page.evaluate(() => {
    window.__push();
    window.__pushDesks();
  });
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
const present = (pattern, scope = "") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);
const calls = (prefix = "") => page.evaluate((p) => window.__CALLS__.filter((c) => c.path.startsWith(p)), prefix);
/** the text of an element as it is shown, in lower case: the style sheet sets headings and buttons in capitals */
const clip = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim().toLowerCase() ?? null, selector);
const bodyText = () => page.evaluate(() => document.body.innerText);
const sandboxRequests = (prefix) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith(p)), prefix);

async function typeInto(selector, text) {
  const found = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${selector}`);
  await page.cdp("Input.insertText", { text });
  await frames();
}

/** picks an option of a Select the way a user does (a click opens the list, a click on a row picks it) */
const choose = (selector, value) => chooseIn(page, selector.replace(/select\[/, "[data-select]["), value);

/** the toasts sit over the bottom right corner for a few seconds: a click on one dismisses it, so they are cleared before a button under them is pressed */
async function clearToasts() {
  await page.evaluate(() => document.querySelectorAll('[role="status"] > div').forEach((toast) => toast.click()));
  await frames();
}

async function openDesksTab() {
  await press("^Desks", "[data-bottom-panel]");
  await page.waitFor(() => document.querySelector("[data-desks-panel]") !== null, { what: "the DESKS tab" });
  await frames();
}

const row = (address, name, over = {}) => ({ address, name, shown: false, account: address, network: "mainnet", exec_mode: "paper", active: 0, account_value: 1000, upnl: 0, positions: [], copy_lead: false, ws_connected: true, ...over });

const FEED = {
  desks: [
    row(MAIN, "Main Desk", { shown: true, active: 1, account_value: 1500.25, upnl: 12.4, positions: [{ coin: "ETH", szi: "0.5", upnl: 12.4 }] }),
    row(SCALPS, "Scalps", { exec_mode: "live", active: 2, account_value: 29.75, upnl: -3.1, positions: [{ coin: "BTC", szi: "-0.01", upnl: -3.1 }, { coin: "SOL", szi: "4", upnl: 0 }] }),
    row(CARRY, "Carry", { account_value: 5000 }),
  ],
  copy: null,
  max_desks: 3,
  max_desks_why: "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address",
};

/** the account menu of a desk with four saved accounts, three of which run */
const SAVED = (feed = FEED) => `(() => {
  window.__HELLO__ = {
    account: "${MAIN}",
    account_role: { kind: "master" },
    accounts: [{ name: "Main Desk", address: "${MAIN}" }, { name: "Scalps", address: "${SCALPS}" }, { name: "Carry", address: "${CARRY}" }, { name: "Hedge", address: "${HEDGE}" }],
    agent: "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9",
    agent_approved: true,
    builder: { approved_tenths: 5 },
  };
  window.__DESKS__ = ${JSON.stringify(feed)};
  window.__FAKE__["/api/desks"] = () => window.__DESKS__;
  window.__FAKE__["/api/accounts/overview"] = () => ({ accounts: [], skipped: 0, read_ms: 1795800000000, scope: "validator perps and spot USDC" });
  window.__FAKE__["/api/copy"] = () => ({ config: null, status: null, note: null });
})()`;

test("the DESKS tab: one row per desk with its mode, engines, equity, P&L, positions and copy role; the desk on screen has no buttons", { skip }, async () => {
  await openDesk({ setup: SAVED() });
  assert.match(await clip("[data-bottom-panel] [role=tablist]"), /desks 3/, "the tab counts the desks");
  await openDesksTab();
  assert.match(await clip("[data-desks-list]"), /^desks \| 3 of 3 running \|/);
  assert.equal(await clip(`[data-desk="${MAIN}"]`), "main desk | 0x8c96...7f1d | on screen | paper 1 $1,500.25 +$12.40 1 — on screen");
  assert.equal(await clip(`[data-desk="${SCALPS}"]`), "scalps | 0x0356...f16c | live 2 $29.75 -$3.10 2 — | show | stop");
  assert.equal(await clip(`[data-desk="${CARRY}"]`), "carry | 0x1111...1111 | paper 0 $5,000.00 $0.00 0 — | show | stop");
  assert.equal(await page.evaluate((a) => document.querySelectorAll(`[data-desk="${a}"] button`).length, MAIN), 0, "nothing to press on the desk on screen");
  // the number of positions carries the list in its tooltip
  assert.equal(await page.evaluate((a) => document.querySelector(`[data-desk="${a}"] [data-positions]`).title, SCALPS), "BTC -0.01 -$3.10\nSOL 4 $0.00");
  // LIVE stands out from PAPER: a filled, red-bordered chip against a plain one
  const chips = await page.evaluate(() => {
    const style = (el) => {
      const s = getComputedStyle(el);
      return { color: s.color, background: s.backgroundColor, border: s.borderTopColor };
    };
    // the chips of the DESKS tab (the header carries a data-mode of its own since v1.2.1)
    return { live: style(document.querySelector('[data-desks-panel] [data-mode="live"]')), paper: style(document.querySelector('[data-desks-panel] [data-mode="paper"]')) };
  });
  assert.notEqual(chips.live.color, chips.paper.color);
  assert.notEqual(chips.live.background, "rgba(0, 0, 0, 0)");
  assert.equal(chips.paper.background, "rgba(0, 0, 0, 0)");
  assert.notEqual(chips.live.border, chips.paper.border);
  // P&L is green or red, nothing else is
  const tones = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-desk]")].map((tr) => [tr.dataset.desk, getComputedStyle(tr.children[4]).color])));
  assert.notEqual(tones[MAIN], tones[SCALPS], "a gain and a loss are not the same color");
  assert.deepEqual(page.errors, []);
});

test("Show brings a desk to the screen and the toasts say which one keeps running and which one came back", { skip }, async () => {
  await openDesk({
    setup: `${SAVED()}; window.__FAKE__["/api/accounts/select"] = (body) => ({ network: "mainnet", exec_mode: "live", live_blockers: [], resumed: body.address === "${SCALPS}", left_running: "${MAIN}" })`,
  });
  await openDesksTab();
  await press("^Show$", `[data-desk="${SCALPS}"]`);
  await page.waitFor(() => /Back to Scalps: its desk ran in the background/.test(document.body.innerText), { what: "the toast of the desk that came back" });
  assert.deepEqual((await calls("/api/accounts/select"))[0].body, { address: SCALPS });
  const text = await bodyText();
  assert.match(text, /Main Desk keeps running in the background \(1 engine at work\)/);
  // a desk that did not run in the background starts again: the toast is the plain switch
  await page.evaluate(() => {
    window.__FAKE__["/api/accounts/select"] = () => ({ network: "mainnet", exec_mode: "paper", live_blockers: [], resumed: false, left_running: null });
  });
  await press("^Show$", `[data-desk="${CARRY}"]`);
  await page.waitFor(() => /Switched to Carry \(0x1111\.\.\.1111\)/.test(document.body.innerText), { what: "the plain switch" });
  // the core's refusal is shown where the button is
  await page.evaluate(() => {
    window.__FAKE__["/api/accounts/select"] = () => {
      throw new Error("at most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): stop one in the desks list first");
    };
  });
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await press("^Show$", `[data-desk="${CARRY}"]`);
  await page.waitFor(() => /at most 3 desks run at once \(each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address\): stop one in the desks list first/.test(document.querySelector("[data-desks-list]").innerText), { what: "the refusal" });
  assert.deepEqual(page.errors, []);
});

test("Stop asks first and names what stays; a desk of the copy cannot be stopped and the button says why", { skip }, async () => {
  const copying = {
    ...FEED,
    desks: [FEED.desks[0], { ...FEED.desks[1], exec_mode: "paper" }, FEED.desks[2]],
    copy: { running: true, leader: MAIN, started_ms: 1795800000000, fills: 4, missed: 0, followers: [{ address: SCALPS, copied: 3, skipped: 1, failed: 0, last: null, equity_start: 30, equity_now: 29.75, stopped: null }], events: [] },
  };
  await openDesk({ setup: `${SAVED(copying)}; window.__FAKE__["/api/desks/stop"] = (body) => ({ stopped: body.address })` });
  await openDesksTab();
  assert.match(await clip(`[data-desk="${MAIN}"]`), /leader/);
  assert.match(await clip(`[data-desk="${SCALPS}"]`), /follower \| show \| stop$/);
  // the follower is in the copy: Stop does not ask, it says why, and nothing is sent
  await press("^Stop$", `[data-desk="${SCALPS}"]`);
  await page.waitFor(() => /This desk is the follower of the copy: stop the copy first\./.test(document.querySelector("[data-desks-list]").innerText), { what: "the reason" });
  assert.equal((await calls("/api/desks/stop")).length, 0);
  assert.equal(await page.evaluate((a) => document.querySelector(`[data-desk="${a}"] button[aria-disabled="true"]`) !== null, SCALPS), true, "the button looks disabled");
  // a desk with no part in it: the confirmation, then the request
  await press("^Stop$", `[data-desk="${CARRY}"]`);
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Stop this desk"]') !== null, { what: "the confirmation" });
  assert.match(await clip('[role="dialog"]'), /stop the desk of carry \(0x1111\.\.\.1111\)\? \| its engines stop and cancel their orders\. its positions and its exchange stops stay where they are\./);
  assert.equal((await calls("/api/desks/stop")).length, 0, "nothing is sent before the confirmation");
  await press("^Stop desk$", '[role="dialog"]');
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/desks/stop"), { what: "the stop" });
  assert.deepEqual((await calls("/api/desks/stop"))[0].body, { address: CARRY });
  await page.waitFor(() => /Desk of Carry stopped/.test(document.body.innerText), { what: "the toast" });
  assert.deepEqual(page.errors, []);
});

test("Start in background offers the saved accounts that have no desk, and says why it cannot when the list is full", { skip }, async () => {
  // two desks run (the one on screen and Scalps): there is room for one more
  const two = { ...FEED, desks: FEED.desks.slice(0, 2) };
  await openDesk({ setup: `${SAVED(two)}; window.__FAKE__["/api/desks/start"] = (body) => ({ address: body.address, network: "mainnet", exec_mode: "paper" })` });
  await openDesksTab();
  const options = (await optionsIn(page, "[data-start-desk] [data-select]")).map((o) => o.label);
  assert.deepEqual(options, ["Carry · 0x1111...1111", "Hedge · 0x2222...2222"], "the two accounts with a desk are not offered");
  assert.equal(await page.evaluate(() => document.querySelector("[data-desks-full]") === null), true, "there is room: no reason on the page");
  assert.match(await page.evaluate(() => document.querySelector("[data-desks-count]").title), /^At most 3 desks run at once, the one on screen included: each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address\./);
  await press("^Start$", "[data-start-desk]");
  await page.waitFor(() => window.__CALLS__.some((c) => c.path === "/api/desks/start"), { what: "the start" });
  assert.deepEqual((await calls("/api/desks/start"))[0].body, { address: CARRY });
  await page.waitFor(() => /Desk of Carry started in the background \(Paper\)/.test(document.body.innerText), { what: "the toast" });
  // the list is full: three desks are the most (v1.2.2). The reason is on the page before any click, and a click sends nothing
  await page.evaluate((carry) => {
    window.__DESKS__ = { ...window.__DESKS__, desks: [...window.__DESKS__.desks, carry] };
    window.__pushDesks();
  }, FEED.desks[2]);
  await page.waitFor(() => document.querySelector("[data-desks-full]") !== null, { what: "the reason" });
  assert.equal(
    await page.evaluate(() => document.querySelector("[data-desks-full]").textContent.trim()),
    "At most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): stop one in the desks list.",
  );
  assert.match(await clip("[data-desks-list]"), /^desks \| 3 of 3 running \|/);
  await press("^Start$", "[data-start-desk]");
  await frames();
  assert.equal((await calls("/api/desks/start")).length, 1, "nothing more was sent");
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    await frames();
    assert.deepEqual(await page.evaluate(probeLayout), [], `the reason holds the layout at ${width}x${height}`);
  }
  // every saved account has a desk (a list only this test's fake pushes: the core stops at three)
  await page.evaluate(() => {
    window.__DESKS__ = { ...window.__DESKS__, max_desks: 4, desks: [...window.__DESKS__.desks, { ...window.__DESKS__.desks[2], address: "0x2222222222222222222222222222222222222222", name: "Hedge" }] };
    window.__pushDesks();
  });
  await frames();
  assert.match(await clip("[data-desks-list]"), /every saved account has a desk\.$/);
  assert.deepEqual(page.errors, []);
});

test("the header chip: absent with one desk, N DESKS with several, lit when a desk in the background trades LIVE, and a click opens the tab", { skip }, async () => {
  await openDesk({ setup: SAVED({ ...FEED, desks: [FEED.desks[0]] }) });
  assert.equal(await page.evaluate(() => document.querySelector("[data-desks-chip]") !== null), false, "one desk: no chip");
  await page.evaluate((feed) => {
    window.__DESKS__ = feed;
    window.__pushDesks();
  }, FEED);
  await frames();
  const chip = () =>
    page.evaluate(() => {
      const el = document.querySelector("[data-desks-chip]");
      const s = getComputedStyle(el);
      return { text: el.innerText.trim(), live: el.dataset.live, color: s.color, background: s.backgroundColor, title: el.title };
    });
  const lit = await chip();
  assert.deepEqual([lit.text, lit.live], ["3 Desks", "1"], "three desks, one of them LIVE in the background");
  assert.match(lit.title, /Scalps \(LIVE, 2 engines\)/);
  assert.match(lit.title, /A desk in the background is in Live: it trades real orders\./);
  assert.notEqual(lit.background, "rgba(0, 0, 0, 0)");
  // the same desks in PAPER: the chip is there and quiet
  await page.evaluate(() => {
    window.__DESKS__ = { ...window.__DESKS__, desks: window.__DESKS__.desks.map((d) => ({ ...d, exec_mode: "paper" })) };
    window.__pushDesks();
  });
  await page.waitFor(() => getComputedStyle(document.querySelector("[data-desks-chip]")).color === "rgb(243, 245, 246)", { what: "the chip quiet again (its color moves over 120 ms)" });
  const quiet = await chip();
  assert.equal(quiet.live, "0");
  assert.notEqual(quiet.background, lit.background, "the amber tint is gone");
  assert.notEqual(quiet.color, lit.color);
  // LIVE on the screen is the header's own switch and does not light the chip
  await page.evaluate(() => {
    window.__DESKS__ = { ...window.__DESKS__, desks: window.__DESKS__.desks.map((d, i) => (i === 0 ? { ...d, exec_mode: "live" } : d)) };
    window.__pushDesks();
  });
  await frames();
  assert.equal((await chip()).live, "0");
  assert.equal(await page.evaluate(() => document.querySelector("[data-desks-panel]") !== null), false, "the tab is not open yet");
  await page.click(() => document.querySelector("[data-desks-chip]"));
  await page.waitFor(() => document.querySelector("[data-desks-panel]") !== null, { what: "the DESKS tab" });
  assert.equal(await page.evaluate(() => document.querySelector('[data-bottom-panel] [role="tab"][aria-selected="true"]').textContent.trim().toLowerCase().startsWith("desks")), true);
  assert.deepEqual(page.errors, []);
});

for (const [width, height] of VIEWPORTS) {
  test(`at ${width}x${height} the header with its chip and the DESKS tab with a running copy hold their layout`, { skip }, async () => {
    const copying = {
      ...FEED,
      copy: {
        running: true,
        leader: MAIN,
        started_ms: 1795800000000,
        fills: 12,
        missed: 1,
        followers: [
          { address: SCALPS, copied: 7, skipped: 2, failed: 1, last: 'sent [{"limit_px":"1601.2","reduce_only":true,"size":"0.5"}]', equity_start: 30, equity_now: 29.75, stopped: null },
          { address: CARRY, copied: 3, skipped: 0, failed: 0, last: null, equity_start: 5000, equity_now: 4985, stopped: "equity fell $15.00 since copying started (limit $10.00)" },
        ],
        events: [
          { t_ms: 1795800009000, follower: SCALPS, kind: "copied", text: 'sent [{"limit_px":"1601.2","reduce_only":true,"size":"0.5"},{"limit_px":"1601.2","reduce_only":false,"size":"1"}]' },
          { t_ms: 1795800008000, follower: CARRY, kind: "stopped", text: "equity fell $15.00 since copying started (limit $10.00)" },
          { t_ms: 1795800007000, follower: SCALPS, kind: "failed", text: "the follower desk did not answer in 10 s" },
          { t_ms: 1795800006000, follower: "", kind: "missed", text: "3 fill(s) of the leader came faster than the copy and were not copied" },
          { t_ms: 1795800005000, follower: CARRY, kind: "skipped", text: 'nothing sent: ["an open of 0.001 ($1.20) is under the $10 minimum"]' },
        ],
      },
    };
    const config = { leader: MAIN, slippage_bps: 30, followers: [{ address: SCALPS, sizing: { mode: "equity" }, max_order_usd: 500, max_position_usd: null, kill_loss_usd: 10, enabled: true }, { address: CARRY, sizing: { mode: "fixed", value: 0.25 }, max_order_usd: null, max_position_usd: 2000, kill_loss_usd: 10, enabled: true }] };
    await openDesk({ width, height, setup: `${SAVED(copying)}; window.__FAKE__["/api/copy"] = () => ({ config: ${JSON.stringify(config)}, status: window.__DESKS__.copy, note: null })` });
    await openDesksTab();
    await page.waitFor(() => document.querySelector("[data-copy-status]") !== null && document.querySelector("[data-follower]") !== null, { what: "the copy" });
    assert.deepEqual(await page.evaluate(probeLayout), [], "the DESKS tab, the header and the chip");
    const header = await page.evaluate(() => {
      const bar = document.querySelector("header");
      const chip = bar.querySelector("[data-desks-chip]").getBoundingClientRect();
      const setup = [...bar.querySelectorAll("button")].find((b) => b.textContent.trim() === "Setup").getBoundingClientRect();
      return { barRight: bar.getBoundingClientRect().right, chipRight: chip.right, chipWidth: chip.width, setupRight: setup.right };
    });
    assert.ok(header.chipWidth > 40 && header.chipRight <= header.barRight, JSON.stringify(header));
    assert.ok(header.setupRight <= header.barRight + 0.5, "Setup stays in the bar");
    // the taller bottom panel shows more of the copy: still inside
    await press("^Taller$", "[data-bottom-panel]");
    assert.deepEqual(await page.evaluate(probeLayout), []);
    const scroll = await page.evaluate(() => [...document.querySelectorAll("[data-desks-panel] .overflow-x-auto")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => `${el.scrollWidth} in ${el.clientWidth}`));
    assert.deepEqual(scroll, [], "no table scrolls sideways");
    assert.deepEqual(page.errors, []);
  });
}

test("Copy / Lead on the sandbox's own desks: start a desk, save settings (refused in the core's words, then kept), confirm, mirror the fills, stop", { skip }, async () => {
  await openDesk({});
  await openDesksTab();
  assert.match(await clip("[data-desks-list]"), /^desks \| 1 of 3 running/);
  assert.equal(await present("^Start copying$", "[data-copy]"), true);
  // a desk of a saved account starts in the background, in PAPER
  assert.deepEqual((await optionsIn(page, "[data-start-desk] [data-select]")).map((o) => o.label), ["Example follower · 0x0000...00b1", "Example hedge · 0x0000...00b2"]);
  await press("^Start$", "[data-start-desk]");
  await page.waitFor((address) => document.querySelector(`[data-desk="${address}"]`) !== null, { args: [FOLLOWER], what: "the new desk" });
  assert.match(await clip(`[data-desk="${FOLLOWER}"]`), /^example follower \| 0x0000\.\.\.00b1 \| paper 0 \$5,000\.00 \$0\.00 0 — \| show \| stop$/);
  assert.deepEqual((await sandboxRequests("/api/desks/start")).map((r) => [r.body.address, r.ok]), [[FOLLOWER, true]]);

  // the form: nothing saved yet, so Start says so
  await clearToasts();
  await press("^Start copying$", "[data-copy]");
  await page.waitFor(() => /Save the settings first/.test(document.querySelector("[data-copy]").innerText), { what: "the reason of a copy with nothing saved" });
  assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"]') !== null), false, "no confirmation without saved settings");
  await choose('[data-copy] select[aria-label="Leader"]', SANDBOX);
  await press("^Add follower$", "[data-copy]");
  await choose('[data-copy] select[aria-label="Account of follower 1"]', FOLLOWER);
  // a follower's multiplier: the presets 0.5x / 1x / 2x, Equity % and a Custom number, checked from 0.01 to 10
  await press("^Custom$", "[data-follower]");
  await typeInto('[data-copy] input[aria-label^="Multiplier of"]', "0");
  await press("^Save$", "[data-copy]");
  await page.waitFor(() => /a fixed multiplier is from 0\.01 to 10/.test(document.querySelector("[data-copy]").innerText), { what: "the refusal of a multiplier of 0" });
  assert.match(await clip("[data-copy] [data-error-line]"), /^0x0000\.\.00b1: a fixed multiplier is from 0\.01 to 10$/);
  await typeInto('[data-copy] input[aria-label^="Multiplier of"]', "0.5");
  await typeInto('[data-copy] input[aria-label^="Cap per trade of"]', "100000");
  await typeInto('[data-copy] input[aria-label^="Loss limit of"]', "500");
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await press("^Save$", "[data-copy]");
  await page.waitFor(() => /Copy settings saved/.test(document.body.innerText), { what: "the toast" });
  const saved = (await sandboxRequests("/api/copy/config")).at(-1);
  assert.deepEqual(saved.body, { leader: SANDBOX, followers: [{ address: FOLLOWER, sizing: { mode: "fixed", value: 0.5 }, enabled: true, max_order_usd: 100000, max_position_usd: null, kill_loss_usd: 500 }], slippage_bps: 30, stagger_ms: null, group: { daily_loss_usd: null, flatten_on_breach: true } });
  assert.equal(saved.ok, true);
  assert.equal(await page.evaluate(() => document.querySelector("[data-unsaved]") !== null), false);

  // a change that is not saved blocks Start with the reason
  await typeInto('[data-copy] input[aria-label="Slippage cap in bps"]', "45");
  assert.equal(await clip("[data-unsaved]"), "not saved");
  await clearToasts();
  await press("^Start copying$", "[data-copy]");
  await page.waitFor(() => /The form has changes that are not saved/.test(document.querySelector("[data-copy]").innerText), { what: "the reason of a form with changes" });
  await typeInto('[data-copy] input[aria-label="Slippage cap in bps"]', "30");
  assert.equal(await page.evaluate(() => document.querySelector("[data-unsaved]") !== null), false, "back to what is saved");

  // Start asks first, and says what it does
  await press("^Start copying$", "[data-copy]");
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Start copying"]') !== null, { what: "the confirmation" });
  assert.match(await clip('[role="dialog"]'), /^start copying \| sandbox paper account leads, 1 follower copy\. \| example follower: 0\.5x, at most \$100000 a trade, opens nothing more after a loss of \$500 \| every desk of this copy is in paper: the copied orders are simulated\. \| copying is off at every start of kerf\./);
  assert.equal((await sandboxRequests("/api/copy/start")).length, 0, "nothing before the confirmation");
  await press("^Start copying$", '[role="dialog"]');
  await page.waitFor(() => document.querySelector("[data-copy-status]") !== null, { what: "the status" });
  assert.equal(await present("^Stop copying$", "[data-copy]"), true, "Stop is there while it runs");
  assert.equal(await present("^Start copying$", "[data-copy]"), false, "Start is gone");
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-copy] input, [data-copy] [data-select]")].every((el) => el.disabled)), true, "the form is read-only while it runs");
  assert.match(await clip("[data-copy] [data-copy-state]"), /^copying$/);
  assert.match(await clip("[data-copy-events]"), /\d\d:\d\d:\d\d copied leader copying 0x0000\.\.0000 to 1 follower\(s\)$/);
  assert.match(await clip(`[data-desk="${SANDBOX}"]`), /leader/);
  assert.match(await clip(`[data-desk="${FOLLOWER}"]`), /follower/);

  // the desk on screen trades: its fills reach the follower's desk
  await page.evaluate(() => window.__KERF_SANDBOX__.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 4000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true }));
  for (let i = 0; i < 40; i += 1) {
    await run(60);
    if (await page.evaluate(() => window.__KERF_SANDBOX__.desk().state().chases.every((c) => c.outcome))) break;
  }
  await run(16);
  await page.waitFor(() => /1 copied|[2-9] copied/.test(document.querySelector("[data-follower-status]")?.innerText ?? ""), { what: "a copied order" });
  assert.match(await clip(`[data-follower-status="${FOLLOWER}"]`), /^example follower \| \d+ copied · 0 skipped · 0 failed \$5,000\.00 → \$[\d,]+\.\d\d \([-+]\$\d+\.\d\d\) sent [\d.]+ open no worse than [\d.]+/);
  assert.match(await clip("[data-copy-events]"), /copied example follower sent [\d.]+ open no worse than [\d.]+/);
  const mirrored = await page.evaluate((a) => document.querySelector(`[data-desk="${a}"] [data-positions]`).innerText.trim(), FOLLOWER);
  assert.equal(mirrored, "1", "the follower holds the position it copied");
  assert.equal(await page.evaluate(() => /NaN|undefined|null/.test(document.querySelector("[data-copy]").innerText)), false);
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    await frames();
    assert.deepEqual(await page.evaluate(probeLayout), [], `${width}x${height}`);
  }
  await page.viewport(1280, 900);

  // Stop: the copy ends, Start is back as the one lime button, the settings stay
  await press("^Stop copying$", "[data-copy]");
  await page.waitFor(() => document.querySelector("[data-copy-status]") === null, { what: "the status gone" });
  assert.equal((await sandboxRequests("/api/copy/stop")).length, 1);
  assert.equal(await present("^Stop copying$", "[data-copy]"), false);
  const start = await page.evaluate(() => {
    const button = [...document.querySelectorAll("[data-copy] button")].find((b) => /^start copying$/i.test(b.textContent.trim()));
    const lime = [...document.querySelectorAll("[data-desks-panel] button")].filter((b) => b.offsetParent !== null && b.classList.contains("btn-lime")).length;
    return { lime: button.classList.contains("btn-lime"), others: lime - 1 };
  });
  assert.equal(start.lime, true, "Start is the main button while stopped");
  assert.equal(start.others, 0, "and the only lime button of the tab");
  assert.equal(await page.evaluate(() => document.querySelector('[data-copy] [data-select][aria-label="Leader"]').dataset.value), SANDBOX);
  assert.deepEqual(page.errors, []);
});

test("with fewer than two saved accounts the DESKS tab, its chip and its panel are not offered at all; a second account brings them in", { skip }, async () => {
  const one = (accounts) => `(() => {
    window.__HELLO__ = { accounts: ${JSON.stringify(accounts)} };
    window.__DESKS__ = ${JSON.stringify({ ...FEED, desks: [FEED.desks[0]] })};
    window.__FAKE__["/api/desks"] = () => window.__DESKS__;
    window.__FAKE__["/api/copy"] = () => ({ config: null, status: null, note: null });
  })()`;
  await openDesk({ setup: one([]) });
  assert.equal(await present("^Desks", "[data-bottom-panel]"), false, "no account saved: no tab");
  assert.equal(await page.evaluate(() => document.querySelector("[data-desks-chip]") !== null), false, "and no chip");
  assert.equal(await page.evaluate(() => document.querySelector("[data-multi-desk]") !== null), false, "and no Multi-Account Desk anywhere");
  // one saved wallet is the same: there is nothing to mirror onto
  await openDesk({ setup: one([{ name: "Main Desk", address: MAIN }]) });
  assert.equal(await present("^Desks", "[data-bottom-panel]"), false, "one saved wallet: no tab");
  assert.deepEqual(await page.evaluate(probeLayout), []);
  // a second account is all it takes: the tab is there, and a tab that was chosen before is not lost
  await openDesk({ setup: one([{ name: "Main Desk", address: MAIN }, { name: "Scalps", address: SCALPS }]) });
  assert.equal(await present("^Desks", "[data-bottom-panel]"), true, "two saved accounts: the tab");
  await openDesksTab();
  assert.equal(await page.evaluate(() => document.querySelector("[data-multi-desk]") !== null), true);
  assert.deepEqual(page.errors, []);
});

test("a settings file that was set aside is told in the Multi-Account Desk, and Start copying waits for settings that are saved", { skip }, async () => {
  await openDesk({
    setup: `${SAVED({ ...FEED, desks: [FEED.desks[0]] })}; window.__FAKE__["/api/copy"] = () => ({ config: null, status: null, note: "kerf-copy.json could not be read (unexpected end of input) and was set aside as kerf-copy.json.bad" })`,
  });
  await openDesksTab();
  await page.waitFor(() => /was set aside/.test(document.querySelector("[data-copy]")?.innerText ?? ""), { what: "the note" });
  assert.match(await clip("[data-copy]"), /kerf-copy\.json could not be read \(unexpected end of input\) and was set aside as kerf-copy\.json\.bad/);
  assert.equal(await present("^Start copying$", "[data-copy]"), true);
  await press("^Start copying$", "[data-copy]");
  await page.waitFor(() => /Save the settings first/.test(document.querySelector("[data-copy]").innerText), { what: "the reason of a copy with nothing saved" });
  assert.deepEqual(await page.evaluate(probeLayout), []);
  assert.deepEqual(page.errors, []);
});
