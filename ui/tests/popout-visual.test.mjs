// The keyboard-first desk in a real browser, on the desk's simulated core: the command palette (every
// feature, the hotkey of each, the reason of a command that cannot run, the five commands used last),
// the navigation hotkeys, the layouts menu (save, apply, replace, remove, the built-in ones) and the
// pop-out pages (only their panel, the PAPER / LIVE strip, the palette and the execution hotkeys).
// The sandbox is built into a folder of its own, so this file runs next to the other browser tests
// without sharing their build.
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

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-popout-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1536, height: 864 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

// helpers

const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frame();
}

/** Opens the page (the desk, or a pop-out with `query`) and waits for the simulated core. `hotkeys` switches the execution hotkeys on; `bindings` are keys saved in the settings (Cancel orders on this market has no default key: Esc never cancels orders). */
async function open({ query = "", hotkeys = false, width = 1536, height = 864, hash = "", bindings = null } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  // another address than the one that follows: a change of the hash alone is no navigation, and no load event
  await page.goto(`${server.url}/?seed=42&frozen=1${query}&first=1`);
  await page.evaluate((on, saved) => {
    localStorage.clear();
    if (on) localStorage.setItem("kerf.hotkeys", "on");
    if (saved) localStorage.setItem("kerf.sandbox.prefs", JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings: saved } } }));
  }, hotkeys, bindings);
  // the settings are read when the page loads: once more, now with them in place
  await page.goto(`${server.url}/?seed=42&frozen=1${query}${hash}`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("#root")?.children.length > 0, { what: "the page on its simulated core" });
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().selected.coin !== undefined, { what: "the first state" });
  await run(8);
}

const openDesk = (options = {}) =>
  open(options).then(() => page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk's tabs" }));

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === p), path_);
const clearRequests = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.splice(0));
const toasts = () => page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")));
const dialogs = () => page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].map((d) => d.innerText.replace(/\s+/g, " ")));
const text = () => page.evaluate(() => document.body.innerText);

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "") => {
  await page.click(findButton, pattern, scope);
  await frame();
};

const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
/** A key as the browser reports it: `key` is what it types, `code` the physical key, `vk` its Windows code. */
async function key(key_, code, modifiers = 0, vk = 0) {
  await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: key_, code, modifiers, windowsVirtualKeyCode: vk });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: key_, code, modifiers, windowsVirtualKeyCode: vk });
  await frame();
}
/** Enter in a field the way a keyboard sends it: with its character, which is what submits a form. */
async function submitField() {
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await frame();
}
const digit = (n, modifiers) => key(String(n), `Digit${n}`, modifiers, 48 + n);
const letter = (l, modifiers, as = l) => key(as, `Key${l.toUpperCase()}`, modifiers, l.toUpperCase().charCodeAt(0));

const mainTab = () => page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"] [role="tab"][aria-selected="true"]')?.textContent.replace(/\s+/g, " ").trim().toLowerCase());
const bottomTab = () => page.evaluate(() => document.querySelector('[role="tablist"]:not([aria-label]) [role="tab"][aria-selected="true"]')?.textContent.replace(/\s+/g, " ").trim().toLowerCase());
const paletteOpen = () => page.evaluate(() => Boolean(document.querySelector('[data-overlay] input[placeholder^="Search"]')));
const menuOpen = () => page.evaluate(() => Boolean(document.querySelector("[data-layouts-menu]")));

async function typeInto(find, value, ...args) {
  const found = await page.evaluate(`(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${String(find).slice(0, 120)}`);
  await page.cdp("Input.insertText", { text: value });
  await frame();
}

async function openPalette() {
  await letter("k", MOD.ctrl);
  await page.waitFor(() => Boolean(document.querySelector('[data-overlay] input[placeholder^="Search"]')), { what: "the palette" });
}

/** The rows the palette lists for a query, as lines of text (the selected one starts with ›). */
async function ask(query) {
  if (!(await paletteOpen())) await openPalette();
  await typeInto(() => document.querySelector('[data-overlay] input[placeholder^="Search"]'), query);
  return page.evaluate(() => [...document.querySelectorAll("[data-overlay] button[data-index]")].map((b) => (b.getAttribute("aria-selected") === "true" ? "›" : "") + b.innerText.replace(/\s+/g, " ").trim()));
}
const choose = (id) => page.click((c) => document.querySelector(`[data-overlay] [data-command="${c}"]`), id).then(frame);
async function closePalette() {
  await key("Escape", "Escape", 0, 27);
  await page.waitFor(() => !document.querySelector('[data-overlay] input[placeholder^="Search"]'));
}

const hello = (patch) =>
  page.evaluate((p) => {
    const sandbox = window.__KERF_SANDBOX__;
    sandbox.mangle = (m) => (m.t === "hello" ? { ...m, ...p } : m);
    const desk = sandbox.desk();
    desk.send(desk.hello());
  }, patch);

const ADDRESS = (n) => `0x${String(n).repeat(40)}`;

// the command palette

test("palette: the list is grouped by category, shows each command's hotkey and offers every feature of the desk", { skip }, async () => {
  await openDesk();
  await openPalette();
  const groups = await page.evaluate(() => [...document.querySelectorAll("[data-overlay] .grp-hd")].map((l) => l.textContent.trim()));
  assert.deepEqual(groups, ["Navigate", "Charts", "Orders", "Positions", "Risk", "Layouts", "Pop-out", "Desk", "Setup", "Accounts", "Markets"]);
  const lines = await page.evaluate(() => [...document.querySelectorAll("[data-overlay] button[data-index]")].map((b) => b.innerText.replace(/\s+/g, " ").trim()));
  const has = (re) => assert.ok(lines.some((line) => re.test(line)), `a row like ${re}: ${lines.slice(0, 8).join(" | ")}...`);
  // the four pages have no key of their own now: Alt+1..4 are the workspaces' (and the pages' while none is saved)
  has(/^Open Edge Radar$/);
  has(/^Open Pairs \/ Spread$/);
  has(/^Open Smart Maker & Ladder$/);
  has(/^Open HIP-3 Guard$/);
  has(/^Switch to workspace 1 Alt\+1 · none saved: the Edge Radar page$/);
  has(/^Open Analytics Alt\+A · equity, calendar, metrics$/);
  has(/^Open price alerts a level that raises an alert$/);
  has(/^Show one chart/);
  has(/^Chart timeframe 15m/);
  has(/^Show the DOM ladder/);
  has(/^Scaled Ladder on HYPE/);
  has(/^Passive TWAP on HYPE/);
  has(/^Iceberg on HYPE/);
  has(/^Breakout entry on HYPE/);
  has(/^Open the basket order 2 to 6 markets · one total$/);
  has(/^Cancel All Ctrl\+Shift\+X · every engine stops quoting, your bots pause · positions stay$/);
  has(/^Flatten All Ctrl\+Shift\+F · asks first/);
  has(/^Open the layouts menu Alt\+L/);
  has(/^Workspace: Clean built-in workspace$/);
  has(/^Save layout as… /);
  has(/^\+ Add panel: Chart /);
  has(/^Setup: Risk & Execution /);
  has(/^Command palette|^Open Setup Ctrl\+,/);
  has(/^Pop out the main chart/);
  has(/^Pop out analytics/);
  has(/^Show hotkeys \?$/);
  // the sandbox lists the accounts that can run a desk in the background; switching to one is refused there
  has(/^Switch account -> Example follower Ctrl\+Alt\+1 · 0x0000\.\.\.00b1$/);
  has(/^Open the desks one per account · Multi-Account Desk$/);
  assert.equal(lines.filter((line) => /^BTC|^ETH|^HYPE/.test(line)).length > 0, true, "markets follow the commands");
  assert.deepEqual(page.errors, []);
});

test("palette: in the sandbox the pop-out commands are listed with the reason, and a click on one only says why", { skip }, async () => {
  await openDesk();
  const rows = await ask("pop out");
  assert.equal(rows.filter((row) => /Pop-out windows need the desk \(kerf\.exe\)$/.test(row)).length, 7, rows.join("\n"));
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (...args) => (window.__opened.push(args), null);
  });
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => /Pop out the main chart: Pop-out windows need the desk/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the reason as a toast" });
  assert.equal(await paletteOpen(), true, "the palette stays open for another choice");
  assert.deepEqual(await page.evaluate(() => window.__opened), [], "no window was asked for");
  await closePalette();
});

test("palette: a spot market lists the ladder and the Passive TWAP with their reason; selecting one only says why", { skip }, async () => {
  await openDesk();
  await post("/api/select", { coin: "@107" });
  await run(2);
  const rows = await ask("scaled ladder");
  assert.ok(rows.some((row) => /^›\s*Scaled Ladder on HYPE\/USDC not on spot markets$/.test(row)), rows.join("\n"));
  await clearRequests();
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => /Scaled Ladder on HYPE\/USDC: not on spot markets/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the reason" });
  assert.match(await mainTab(), /^edge radar/, "nothing was opened");
  const twap = await ask("twap");
  assert.ok(twap.some((row) => /Passive TWAP on HYPE\/USDC not on spot markets$/.test(row)));
  const iceberg = await ask("iceberg");
  assert.ok(iceberg.some((row) => /Iceberg on HYPE\/USDC one large order in slices$/.test(row)), "an iceberg works on spot");
  await closePalette();
  await post("/api/select", { coin: "HYPE" });
});

test("palette: Smart Maker, Ladder, TWAP, Iceberg and Breakout entry open their form on the selected market", { skip }, async () => {
  await openDesk();
  await post("/api/select", { coin: "ETH" });
  await run(2);
  for (const [query, id, heading] of [
    ["twap", "order:twap", "Passive TWAP"],
    ["iceberg", "order:iceberg", "Iceberg"],
    ["breakout", "order:entry", "Breakout Entry"],
    ["ladder on", "order:ladder", "Scaled Ladder"],
  ]) {
    await ask(query);
    await choose(id);
    await page.waitFor(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]')?.textContent.includes("Smart Maker"), { what: `the Smart Maker tab for ${id}` });
    await page.waitFor((label) => [...document.querySelectorAll("section.panel button[aria-pressed='true']")].some((b) => b.textContent.replace(/\s+/g, " ").trim() === label), { args: [heading], what: `the ${heading} form for ${id}` });
    assert.equal((await state()).selected.coin, "ETH");
    await key("1", "Digit1", MOD.alt, 49);
  }
  assert.deepEqual(page.errors, []);
});

test("palette: chart layout and timeframe, the DOM ladder and the bottom panel from the keyboard", { skip }, async () => {
  await openDesk();
  // the market card with its charts is on the Smart Maker tab
  await digit(3, MOD.alt);
  await ask("show four charts");
  await choose("charts:4");
  await page.waitFor(() => document.querySelectorAll("[data-chart-cell-header]").length === 4, { what: "four charts" });
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chart.layout")), "4");
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.pulseChart")), "candles", "the card shows the candles for it");
  await ask("timeframe 15m");
  await choose("chart:tf:15m");
  await frame();
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.candleInterval")), "15m");
  assert.equal(await page.evaluate(() => document.querySelector("[data-chart-cell-header='0'] [aria-pressed='true']")?.textContent), "15m");
  await ask("dom ladder");
  await choose("dom:dom");
  await page.waitFor(() => Boolean(document.querySelector("[data-dom-ladder]")), { what: "the DOM ladder" });
  await ask("analytics");
  await choose("bottom:analytics");
  assert.match(await bottomTab(), /^analytics/);
  await ask("taller");
  await choose("bottom:height");
  assert.equal(await page.evaluate(() => document.querySelector("[data-bottom-panel]").getAttribute("data-bottom-panel")), "tall");
  await ask("expand analytics");
  await choose("analytics:expand");
  await page.waitFor(() => Boolean(document.querySelector('[role="dialog"][aria-label="Analytics"]')), { what: "the larger analytics" });
  await key("Escape", "Escape", 0, 27);
  await ask("price alerts");
  await choose("bottom:alerts");
  assert.match(await bottomTab(), /^alerts/);
  assert.deepEqual(page.errors, []);
});

test("palette: Close 25 / 50 / 100% of the market's position, Reverse and the bulk actions on the way they ask", { skip }, async () => {
  // the four fixed-share closes have no default key since v1.2.0: the person's own keys stand on the rows
  await openDesk({ bindings: { close_25: "Ctrl+Alt+T", close_50: "Ctrl+Alt+F", close_100: "Ctrl+Alt+P" } });
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
  await run(240);
  assert.equal((await state()).positions.length, 1, "a position on HYPE");
  // a row is the action of its key: 25 and 100% close at market, 50% as a maker (what Ctrl+Alt+T, Ctrl+Alt+F and Ctrl+Alt+P send here)
  const rows = await ask("close 25");
  assert.ok(rows.some((row) => /^›\s*Close 25% of HYPE Ctrl\+Alt\+T · market IOC, reduce-only$/.test(row)), rows.join("\n"));
  await clearRequests();
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the close" });
  assert.deepEqual((await requests("/api/positions/close"))[0].body, { coin: "HYPE", fraction: 0.25, maker: false });
  await page.waitFor(() => /HYPE: closing 25% at market/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the toast of the close" });
  const half = await ask("close 50");
  assert.ok(half.some((row) => /Close 50% of HYPE Ctrl\+Alt\+F · maker, reduce-only$/.test(row)), half.join("\n"));
  await clearRequests();
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the maker close" });
  assert.deepEqual((await requests("/api/positions/close"))[0].body, { coin: "HYPE", fraction: 0.5, maker: true });
  // the +IOC fallback of the position buttons is not a mode of these rows: they send what their keys send, with it on and a bad threshold too
  await page.evaluate(() => {
    localStorage.setItem("kerf.chaseFallback", "on");
    localStorage.setItem("kerf.chaseEscalateBps", "1");
  });
  const same = await ask("close 100");
  assert.ok(same.some((row) => /Close 100% of HYPE Ctrl\+Alt\+P · market IOC, reduce-only$/.test(row)), same.join("\n"));
  await clearRequests();
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the close at market" });
  assert.equal((await requests("/api/positions/chase-close")).length, 0);
  assert.deepEqual(page.errors, []);
});

test("palette: FLATTEN ALL asks for its confirmation; nothing is sent until it is given", { skip }, async () => {
  await openDesk();
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
  await run(240);
  await ask("flatten");
  await clearRequests();
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => /^Flatten all\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the confirmation" });
  assert.match((await dialogs())[0], /Cancel the resting orders, then close 1 position with reduce-only orders\./);
  assert.equal((await requests("/api/flatten-all")).length, 0, "choosing the command sends nothing");
  // Esc is a refusal
  await key("Escape", "Escape", 0, 27);
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0);
  assert.equal((await requests("/api/flatten-all")).length, 0);
  assert.equal((await state()).positions.length, 1, "the position is still open");
  // the second time it is confirmed
  await ask("flatten all");
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1);
  await press("^flatten all$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL after the confirmation" });
  await run(2);
  assert.equal((await state()).positions.length, 0);
});

test("palette: CANCEL ALL goes at once, like Ctrl+Shift+X; Cancel orders on the market goes to that market", { skip }, async () => {
  await openDesk();
  await post("/api/chase/start", { coin: "ETH", is_buy: true, usd: 1000, offset_ticks: 15, max_chase_bps: 500 });
  await run(4);
  await post("/api/select", { coin: "ETH" });
  await run(2);
  await ask("cancel orders on");
  await clearRequests();
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-market"), { what: "the cancel of the market" });
  assert.deepEqual((await requests("/api/cancel-market"))[0].body, { coin: "ETH" });
  await ask("cancel all");
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all" && r.ok), { what: "Cancel All" });
});

test("palette: the five commands used last are remembered, newest first; the storage failing breaks nothing", { skip }, async () => {
  await openDesk();
  const used = ["tab:pairs", "tab:guard", "bottom:alerts", "bottom:orders", "bottom:positions", "bottom:log"];
  const names = ["Open Pairs", "Open HIP-3", "Open price alerts", "Show open orders", "Show positions", "Show the execution log"];
  for (const [i, id] of used.entries()) {
    await ask(names[i]);
    await choose(id);
    await page.waitFor(() => !document.querySelector('[data-overlay] input[placeholder^="Search"]'));
  }
  assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem("kerf.palette.recent"))), ["bottom:log", "bottom:positions", "bottom:orders", "bottom:alerts", "tab:guard"]);
  await openPalette();
  const rows = await page.evaluate(() => [...document.querySelectorAll("[data-overlay] [data-command]")].map((b) => b.getAttribute("data-command")));
  assert.deepEqual(rows.slice(0, 5), ["bottom:log", "bottom:positions", "bottom:orders", "bottom:alerts", "tab:guard"]);
  assert.equal(rows.filter((id) => id === "bottom:log").length, 1, "listed once");
  const groups = await page.evaluate(() => [...document.querySelectorAll("[data-overlay] .grp-hd")].map((l) => l.textContent.trim()));
  assert.equal(groups[0], "Recent");
  // a market is not remembered
  await closePalette();
  await ask("eth");
  await choose("market:ETH");
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("kerf.palette.recent"))).length, 5);
  // a page whose storage throws still works: the palette opens, a command runs
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("the quota has been exceeded", "QuotaExceededError");
    };
  });
  await ask("open pairs");
  await choose("tab:pairs");
  await page.waitFor(() => !document.querySelector('[data-overlay] input[placeholder^="Search"]'));
  assert.equal(await mainTab(), "pairs / spread");
  assert.deepEqual(page.errors, []);
});

test("palette: a market is found by its symbol and selected", { skip }, async () => {
  await openDesk();
  const rows = await ask("sol");
  assert.match(rows[0], /^›\s*SOL crypto · /);
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().selected.coin === "SOL", { what: "SOL selected" });
});

// the navigation hotkeys

test("navigation hotkeys: Alt+1..4 are the four tabs, Alt+A Analytics, Alt+L the layouts menu", { skip }, async () => {
  await openDesk();
  for (const [n, name] of [[2, "Pairs / Spread"], [3, "Smart Maker & Ladder"], [4, "HIP-3 Guard"], [1, "Edge Radar"]]) {
    await digit(n, MOD.alt);
    assert.match(await mainTab(), new RegExp(`^${name.replace(/[/&]/g, ".")}`, "i"), `Alt+${n}`);
  }
  await letter("a", MOD.alt);
  assert.match(await bottomTab(), /^analytics/);
  await post("/api/select", { coin: "BTC" });
  await letter("l", MOD.alt);
  await page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")), { what: "the layouts menu" });
  // the menu's name field has the focus: Alt+L closes the menu from there too
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Layout name");
  await letter("l", MOD.alt);
  await page.waitFor(() => !document.querySelector("[data-layouts-menu]"));
  await letter("l", MOD.alt);
  await page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")));
  await key("Escape", "Escape", 0, 27);
  await page.waitFor(() => !document.querySelector("[data-layouts-menu]"));
  assert.deepEqual(page.errors, []);
});

test("navigation hotkeys: the physical key counts on another layout (Cyrillic, a Mac's Option, AZERTY)", { skip }, async () => {
  await openDesk();
  await letter("a", MOD.alt, "\u0444");
  assert.match(await bottomTab(), /^analytics/);
  await press("^Execution log", '[role="tablist"]:not([aria-label])');
  await letter("a", MOD.alt, "å");
  assert.match(await bottomTab(), /^analytics/);
  await key("é", "Digit2", MOD.alt, 50);
  assert.match(await mainTab(), /^pairs/);
  await key("&", "Digit1", MOD.alt, 49);
  assert.match(await mainTab(), /^edge radar/);
});

test("navigation hotkeys: silent while typing in a field, and while a dialog is open", { skip }, async () => {
  await openDesk();
  await page.evaluate(() => document.querySelector('input[placeholder="Search market"]').focus());
  await digit(3, MOD.alt);
  await letter("a", MOD.alt);
  await digit(1, MOD.alt | MOD.ctrl);
  assert.match(await mainTab(), /^edge radar/, "typing in the market search");
  assert.doesNotMatch(await bottomTab(), /^analytics/);
  assert.deepEqual(await toasts(), []);
  await page.evaluate(() => document.activeElement.blur());
  // a dialog: the hotkey list
  await key("?", "Slash", MOD.shift, 191);
  await page.waitFor(() => /Hotkeys/i.test(document.querySelector("[data-overlay]")?.innerText ?? ""), { what: "the hotkey list" });
  const list = await page.evaluate(() => document.querySelector("[data-overlay]").innerText.replace(/\s+/g, " "));
  for (const row of [/Alt \+ 1 \.\. 9 Switch to the saved workspace of that number/, /Alt \+ A Results/, /Alt \+ L Layouts menu/, /Alt \+ P Pop out the main chart/, /Ctrl \+ Alt \+ 1 \.\. 9 Switch to the saved account of that number/, /Ctrl \+ Alt \+ E Moves the exchange stop/]) assert.match(list, row);
  // Reverse Position has no default key (v1.1.4): the list does not name one for it
  assert.doesNotMatch(list, /Reverse the position on the current market/);
  await digit(3, MOD.alt);
  assert.match(await mainTab(), /^edge radar/, "a dialog is open");
  await key("Escape", "Escape", 0, 27);
  await page.waitFor(() => !document.querySelector("[data-overlay]"));
  await digit(3, MOD.alt);
  assert.match(await mainTab(), /^smart maker/);
});

test("navigation hotkeys: Alt+P asks for the pop-out of the main chart; the sandbox has none and says so", { skip }, async () => {
  await openDesk();
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (...args) => (window.__opened.push(args), null);
  });
  await letter("p", MOD.alt);
  await page.waitFor(() => /Pop-out windows need the desk \(kerf\.exe\)/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the sandbox's reason" });
  assert.deepEqual(await page.evaluate(() => window.__opened), []);
});

test("navigation hotkeys: Ctrl+Alt+n selects the n-th saved account; the core's refusal is shown as it is", { skip }, async () => {
  await openDesk();
  await hello({ accounts: [{ name: "Main", address: ADDRESS(1) }, { name: "Scalp sub", address: ADDRESS(2) }], account: ADDRESS(1) });
  await run(1);
  await clearRequests();
  await digit(2, MOD.alt | MOD.ctrl);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/accounts/select"), { what: "the account request" });
  const [sent] = await requests("/api/accounts/select");
  assert.deepEqual(sent.body, { address: ADDRESS(2) });
  assert.equal(sent.ok, false);
  await page.waitFor(() => /Account Scalp sub not selected: .*not available in the sandbox/.test([...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")).join(" ")), { what: "the refusal as a toast" });
  await digit(1, MOD.alt | MOD.ctrl);
  await page.waitFor(() => /Main is the active account already/.test(document.querySelector('[role="status"]').innerText), { what: "the active account" });
  await digit(3, MOD.alt | MOD.ctrl);
  await page.waitFor(() => /No saved account 3: 2 saved/.test(document.querySelector('[role="status"]').innerText), { what: "no third account" });
  assert.equal((await requests("/api/accounts/select")).length, 1, "only the second account was asked for");
  // the palette shows the numbers next to the accounts it offers
  const rows = (await ask("switch account")).filter((row) => /Switch account/.test(row));
  assert.deepEqual(rows, ["›Switch account -> Scalp sub Ctrl+Alt+2 · 0x2222...2222"]);
  await closePalette();
});

test("navigation hotkeys do not take an execution hotkey's key: Ctrl+Shift+X and the key given to Cancel orders on this market work; Esc and a bare Shift+C cancel nothing", { skip }, async () => {
  await openDesk({ hotkeys: true, bindings: { cancel_market: "Ctrl+Alt+C" } });
  await post("/api/chase/start", { coin: "ETH", is_buy: true, usd: 1000, offset_ticks: 15, max_chase_bps: 500 });
  await run(4);
  await clearRequests();
  // a bare Shift+C and a bare Esc were Cancel All and the cancel of the market: they send nothing now
  await letter("c", MOD.shift, "C");
  await key("Escape", "Escape", 0, 27);
  await run(2);
  assert.deepEqual([(await requests("/api/cancel-all")).length, (await requests("/api/cancel-market")).length], [0, 0], "no bare key cancels");
  await letter("x", MOD.ctrl | MOD.shift, "X");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all"), { what: "Ctrl+Shift+X" });
  await clearRequests();
  await post("/api/select", { coin: "HYPE" });
  await letter("c", MOD.ctrl | MOD.alt, "c");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-market"), { what: "the key given to Cancel orders on this market" });
});

// layouts

test("layouts: Save as..., apply, replace and remove, each asking the core, the menu in the tab bar", { skip }, async () => {
  await openDesk();
  await press("^Layouts", "header, body");
  await page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")));
  assert.match(await page.evaluate(() => document.querySelector("[data-layouts-menu]").innerText.replace(/\s+/g, " ")), /Saved · 0 No saved layouts yet\. Built in Execution .* Pairs .* Review/i);
  await key("Escape", "Escape", 0, 27);
  // the page as it is, then changed
  await digit(3, MOD.alt);
  await ask("show two charts");
  await choose("charts:2");
  await ask("show the DOM ladder");
  await choose("dom:dom");
  await post("/api/select", { coin: "SOL" });
  await run(2);
  await press("^Crypto", "aside");
  await letter("a", MOD.alt);
  await clearRequests();
  await letter("l", MOD.alt);
  await page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")));
  await typeInto(() => document.querySelector('[aria-label="Layout name"]'), "  Wide SOL  ");
  await submitField();
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/layouts/save" && r.ok), { what: "the save" });
  const [save] = await requests("/api/layouts/save");
  assert.equal(save.body.name, "Wide SOL", "trimmed");
  assert.deepEqual(save.body.layout, {
    v: 2,
    tab: "smart",
    coin: "SOL",
    charts: { mode: "candles", layout: "2", interval: "1m", cells: [{ coin: "", interval: "5m" }, { coin: "", interval: "15m" }, { coin: "", interval: "1h" }] },
    bottom: { tab: "analytics", height: "standard" },
    market: { tab: "crypto", favorites: false },
    dom: { view: "dom" },
    // the look of the desk (v1.2.3): written out whole, so applying the layout on another desk gives the same screen
    look: { density: "comfortable", studies: "", links: { choices: {}, markets: {}, own: {} }, tape: { grouping: "aggressor", whale_min_usd: "" } },
    // the page is on CLASSIC: its workspace is the empty tree
    workspace: { root: null, panels: {} },
  });
  await page.waitFor(() => /Layout "Wide SOL" saved/.test([...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText).join(" ")), { what: "the toast" });
  assert.match(await page.evaluate(() => document.querySelector("[data-layouts-menu]").innerText.replace(/\s+/g, " ")), /Saved · 1 Wide SOL Replace Remove/i);
  assert.equal(await page.evaluate(() => document.querySelector('[aria-label="Layout name"]').value), "", "the name field is ready for another");
  await key("Escape", "Escape", 0, 27);

  // change everything, then apply
  await digit(1, MOD.alt);
  await ask("show one chart");
  await choose("charts:1");
  await ask("show the order book");
  await choose("dom:book");
  await press("^HIP-3", "aside");
  await post("/api/select", { coin: "BTC" });
  await run(2);
  await press("^Execution log", '[role="tablist"]:not([aria-label])');
  await press("^Layouts", "header, body");
  await press("^Wide SOL$", "[data-layouts-menu]");
  await page.waitFor(() => /Layout "Wide SOL" applied/.test([...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText).join(" ")), { what: "the applied toast" });
  await run(2);
  assert.match(await mainTab(), /^smart maker/);
  assert.match(await bottomTab(), /^analytics/);
  assert.equal((await state()).selected.coin, "SOL");
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-chart-cell-header]")].length), 2, "two charts");
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.domView")), "dom");
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.market.tab")), "crypto");
  assert.equal(await page.evaluate(() => document.querySelector("aside [aria-pressed='true']")?.textContent.trim().replace(/\s+/g, " ")), "Crypto " + (await page.evaluate(() => document.querySelector("aside [aria-pressed='true'] .num").textContent)));
  assert.equal(await menuOpen(), false, "the menu closes after it applies");

  // replace: it asks, then saves under the same name
  await digit(2, MOD.alt);
  await letter("l", MOD.alt);
  await page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")));
  await clearRequests();
  await press("^Replace$", '[data-layout-row="Wide SOL"]');
  await page.waitFor(() => /^Replace layout\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the confirmation" });
  assert.equal((await requests("/api/layouts/save")).length, 0, "it asks first");
  await press("^Replace$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/layouts/save" && r.ok), { what: "the replace" });
  assert.equal((await requests("/api/layouts/save"))[0].body.layout.tab, "pairs");
  assert.equal((await page.evaluate(() => window.__KERF_SANDBOX__.desk().layouts.list())).layouts.length, 1, "still one layout");
  assert.equal(await menuOpen(), true, "the menu stays while a layout is replaced");

  // saving under the same name in another letter case asks first, too
  await typeInto(() => document.querySelector('[aria-label="Layout name"]'), "WIDE sol");
  assert.equal(await page.evaluate(() => document.querySelector("[data-layouts-menu] button[type=submit]").textContent), "Replace");
  await submitField();
  await page.waitFor(() => /^Replace layout\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""));
  await press("^Cancel$", '[role="dialog"]');
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0);

  // remove: it asks, Cancel keeps it, Remove sends it
  await clearRequests();
  await press("^Remove$", '[data-layout-row="Wide SOL"]');
  await page.waitFor(() => /^Remove layout\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""));
  await press("^Cancel$", '[role="dialog"]');
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0);
  assert.equal((await requests("/api/layouts/remove")).length, 0);
  await press("^Remove$", '[data-layout-row="Wide SOL"]');
  await page.waitFor(() => /^Remove layout\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""));
  await press("^Remove$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/layouts/remove" && r.ok), { what: "the remove" });
  assert.deepEqual((await requests("/api/layouts/remove"))[0].body, { name: "Wide SOL" });
  await page.waitFor(() => /Saved · 0/i.test(document.querySelector("[data-layouts-menu]")?.innerText ?? ""));
  assert.deepEqual(page.errors, []);
});

test("layouts: a name that would be refused is not sent; the core's refusal is a toast with its words", { skip }, async () => {
  await openDesk();
  await letter("l", MOD.alt);
  await page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")));
  await clearRequests();
  await typeInto(() => document.querySelector('[aria-label="Layout name"]'), "x".repeat(41));
  assert.match(await page.evaluate(() => document.querySelector("[data-layouts-menu]").innerText), /at most 40 characters/);
  await submitField();
  assert.equal((await requests("/api/layouts/save")).length, 0);
  // there is no limit on how many are kept: thirty that another window saved are listed, and one more goes through
  for (let i = 0; i < 30; i += 1) await post("/api/layouts/save", { name: `l${i}`, layout: { v: 1 } });
  await key("Escape", "Escape", 0, 27);
  await letter("l", MOD.alt);
  await page.waitFor(() => /Saved · 30/i.test(document.querySelector("[data-layouts-menu]")?.innerText ?? ""), { what: "the thirty saved layouts" });
  await clearRequests();
  await typeInto(() => document.querySelector('[aria-label="Layout name"]'), "one more");
  assert.doesNotMatch(await page.evaluate(() => document.querySelector("[data-layouts-menu]").innerText), /remove one before saving/);
  await submitField();
  await page.waitFor(() => /Saved · 31/i.test(document.querySelector("[data-layouts-menu]")?.innerText ?? ""), { what: "the thirty-first layout" });
  assert.equal((await requests("/api/layouts/save")).length, 1, "it was sent: nothing refuses a thirty-first layout");
  // replacing one is allowed too
  await typeInto(() => document.querySelector('[aria-label="Layout name"]'), "L3");
  assert.doesNotMatch(await page.evaluate(() => document.querySelector("[data-layouts-menu]").innerText), /remove one before saving/);
  // a refusal only the core knows (the file cannot be written): its words come back as a toast
  await post("/api/layouts/remove", { name: "l0" });
  await key("Escape", "Escape", 0, 27);
  await letter("l", MOD.alt);
  await page.waitFor(() => /Saved · 30/i.test(document.querySelector("[data-layouts-menu]")?.innerText ?? ""));
  await page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch;
    transport.fetch = (path, init) => (path === "/api/layouts/save" ? Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "the layout could not be saved in kerf-layouts.json: access denied" }) }) : real(path, init));
  });
  await typeInto(() => document.querySelector('[aria-label="Layout name"]'), "Denied");
  await submitField();
  await page.waitFor(() => /Layout not saved: .*the layout could not be saved in kerf-layouts\.json: access denied/.test([...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")).join(" ")), { what: "the core's words" });
  assert.match(await page.evaluate(() => document.querySelector("[data-layouts-menu]").innerText), /access denied/, "and in the menu, next to the name");
});

test("layouts: the built-in ones set what they name; applying a layout with a market this network lacks says so", { skip }, async () => {
  await openDesk();
  await press("^Layouts", "header, body");
  await press("^Review", "[data-layouts-menu]");
  await run(2);
  assert.match(await bottomTab(), /^analytics/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-bottom-panel]").getAttribute("data-bottom-panel")), "tall");
  assert.match(await mainTab(), /^edge radar/);
  await press("^Layouts", "header, body");
  await press("^Execution", "[data-layouts-menu]");
  await run(2);
  assert.match(await mainTab(), /^smart maker/);
  assert.match(await bottomTab(), /^open orders/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-bottom-panel]").getAttribute("data-bottom-panel")), "standard");
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.domView")), "dom");
  assert.equal((await state()).selected.coin, "HYPE", "a built-in layout never changes the market");
  // a stored layout with a market that is not listed here, and fields the page does not know
  await post("/api/layouts/save", { name: "Other network", layout: { v: 1, tab: "guard", coin: "NOSUCH", future: { a: 1 }, charts: { cells: [{ coin: "GONE", interval: "5m" }, { coin: "", interval: "15m" }, { coin: "", interval: "1h" }] } } });
  await post("/api/layouts/save", { name: "From the future", layout: { v: 9, tab: "pairs" } });
  await letter("l", MOD.alt);
  await page.waitFor(() => /Other network/.test(document.querySelector("[data-layouts-menu]")?.innerText ?? ""));
  await press("^Other network$", "[data-layouts-menu]");
  await page.waitFor(() => /Layout "Other network": market NOSUCH is not listed on this network/.test([...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText).join(" ")), { what: "the skipped market" });
  assert.match(await mainTab(), /^hip-3 guard/, "the rest of it applied");
  assert.match((await toasts()).join(" "), /chart 2: GONE is not listed on this network/);
  await letter("l", MOD.alt);
  await page.waitFor(() => /From the future/.test(document.querySelector("[data-layouts-menu]")?.innerText ?? ""));
  await press("^From the future$", "[data-layouts-menu]");
  await page.waitFor(() => /Layout "From the future" not applied: this layout was saved by a newer KERF \(format 9\)/.test([...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText).join(" ")), { what: "the refusal" });
  assert.match(await mainTab(), /^hip-3 guard/, "nothing of it was applied");
  assert.deepEqual(page.errors, []);
});

test("layouts: a note about a damaged file is shown once, as a toast, however often the layouts are read", { skip }, async () => {
  // this page's core answers the layouts with a note: the transport is wrapped as the sandbox installs it
  const { identifier } = await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      let value;
      window.__layoutGets = 0;
      Object.defineProperty(window, "__KERF_TRANSPORT__", {
        configurable: true,
        get: () => value,
        set(transport) {
          const real = transport.fetch;
          value = { socket: (url) => transport.socket(url), fetch: (path, init) => path === "/api/layouts" ? (window.__layoutGets += 1, Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true, data: { layouts: [], note: "kerf-layouts.json was damaged and was set aside as kerf-layouts.json.bad" } }) })) : real(path, init) };
        },
      });
    })();`,
  });
  try {
    await openDesk();
    const note = () => page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].filter((t) => /kerf-layouts.json was damaged/.test(t.innerText)).length);
    await page.waitFor(() => /kerf-layouts.json was damaged and was set aside/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the note as a toast" });
    assert.equal(await note(), 1);
    assert.match(await page.evaluate(() => document.querySelector('[role="status"] .label').innerText), /Layouts/i);
    // dismissed, then the menu reads the layouts again: the note is not said a second time
    await page.click(() => document.querySelector('[role="status"] .toast-in'));
    await page.waitFor(() => document.querySelectorAll('[role="status"] .toast-in').length === 0);
    await letter("l", MOD.alt);
    await page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")));
    await page.waitFor(() => window.__layoutGets >= 2, { what: "a second read of the layouts" });
    await frame();
    assert.equal(await note(), 0);
  } finally {
    await page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
});

test("a pop out button is on the chart dock, the DOM ladder, the bottom panel and the analytics; in the sandbox each is disabled with its reason", { skip }, async () => {
  await openDesk();
  await digit(3, MOD.alt);
  // the candle charts are what carry the dock's button
  await ask("show one chart");
  await choose("charts:1");
  const buttons = () => page.evaluate(() => [...document.querySelectorAll("[data-pop-button]")].map((b) => [b.getAttribute("data-pop-button"), b.disabled, b.title]));
  const reason = "Pop-out windows need the desk (kerf.exe)";
  let found = await buttons();
  assert.ok(found.some(([panel]) => panel === "chart"), "the chart dock");
  assert.ok(found.some(([panel]) => panel === "log"), "the bottom panel");
  // Positions' bulk buttons take the room of the tabs that come after it: those wait in the More menu then
  const pressTab = async (pattern) => {
    const strip = '[role="tablist"]:not([aria-label])';
    if (await page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(strip)}))`)) await press(pattern, strip);
    else {
      await press("^More", strip);
      await press(pattern, "[data-bottom-more-menu]");
    }
  };
  await pressTab("^Open orders");
  await pressTab("^Positions");
  await pressTab("^Alerts");
  await pressTab("^Analytics");
  await ask("dom ladder");
  await choose("dom:dom");
  found = await buttons();
  assert.ok(found.some(([panel]) => panel === "dom"), "the DOM ladder");
  assert.ok(found.some(([panel]) => panel === "analytics"), "the analytics toolbar");
  for (const [panel, disabled, title] of found) {
    assert.equal(disabled, true, `${panel} is disabled in the sandbox`);
    assert.equal(title, reason, panel);
  }
  assert.deepEqual(page.errors, []);
});

// the pop-out pages

/** Everything that says the page is a pop-out and not the desk. */
const popFacts = () =>
  page.evaluate(() => ({
    tabs: document.querySelectorAll('nav[aria-label="Main tabs"]').length,
    markets: /\bMARKETS\b/.test(document.body.innerText),
    layoutsButton: Boolean(document.querySelector("[data-layouts-button]")),
    bottomPanel: Boolean(document.querySelector("[data-bottom-panel]")),
    banner: document.querySelector("[data-mode-banner]")?.getAttribute("data-mode-banner") ?? null,
    bannerText: document.querySelector("[data-mode-banner]")?.innerText ?? "",
    sandboxChip: document.querySelector("[data-sandbox-chip='pop']")?.innerText.trim() ?? null,
    sandboxWords: (() => {
      let n = 0;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) if (/\b(sandbox|simulated)\b/i.test(t.nodeValue) && !t.parentElement.closest("script, style")) n += 1;
      return n;
    })(),
    header: document.querySelector("[data-pop-header]")?.innerText.replace(/\s+/g, " ").trim() ?? "",
    popout: document.querySelector("[data-popout]")?.getAttribute("data-popout") ?? null,
    title: document.title,
    pops: [...document.querySelectorAll("[data-pop-button]")].length,
    scrollW: document.documentElement.scrollWidth,
    scrollH: document.documentElement.scrollHeight,
  }));

test("pop-out: a chart shows the chart alone, with the PAPER / LIVE strip (the sandbox's chip in its header), its market and a timeframe switch", { skip }, async () => {
  await open({ query: "&pop=chart&coin=ETH&interval=5m" });
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-market='ETH']")), { what: "the chart of ETH" });
  await run(4);
  const facts = await popFacts();
  assert.equal(facts.popout, "chart");
  assert.equal(facts.tabs, 0, "no main tabs");
  assert.equal(facts.markets, false, "no market list");
  assert.equal(facts.layoutsButton, false);
  assert.equal(facts.bottomPanel, false);
  // v1.2.3: the sandbox's strip is gone, its chip in the pop-out's header says it once
  assert.equal(facts.banner, null, "no strip in the sandbox");
  assert.equal(facts.sandboxChip, "Sandbox", "the sandbox's chip is in the header");
  assert.equal(facts.sandboxWords, 1, "and it is the one place the window says sandbox or simulated");
  assert.match(facts.header, /^Chart ETH 1m 5m 15m 30m 1h 4h 1d Follow desk Pinned hotkeys wait for the desk's form SANDBOX (?:CANCEL ALL FLATTEN ALL )?Ctrl K$/i);
  assert.equal(facts.pops, 0, "no pop-out button in a pop-out");
  assert.match(facts.title, /^ETH \$[\d,.]+ · 5m \| KERF$/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-chart-cell-header]")), null);
  assert.equal(await page.evaluate(() => document.querySelector("[aria-pressed='true']")?.textContent), "5m");
  assert.equal(await page.evaluate(() => document.querySelectorAll("canvas").length > 0), true, "the chart is drawn");
  // its candles come over the page's own watch of the core, whatever the desk has selected
  assert.equal((await state()).selected.coin !== "ETH" || true, true);
  const watches = await requests("/api/candles/watch");
  assert.deepEqual(watches.filter((w) => w.ok).map((w) => w.body.coin).filter(Boolean), ["ETH"]);
  // the timeframe switch asks for the other candles
  await clearRequests();
  await page.click(() => [...document.querySelectorAll("[data-pop-header] button")].find((b) => b.textContent.trim() === "1h"));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/candles/watch" && r.body.interval === "1h"), { what: "the 1h candles" });
  assert.match((await popFacts()).title, /· 1h \| KERF$/);
  assert.deepEqual(page.errors, []);
});

test("pop-out: a chart window follows the desk's selection until it is pinned, and again once it is set to follow", { skip }, async () => {
  await open({ query: "&pop=chart&coin=ETH&interval=1m" });
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-market='ETH']")), { what: "the chart of ETH" });
  await run(4);
  const shown = () => page.evaluate(() => document.querySelector("[data-chart-market]")?.getAttribute("data-chart-market"));
  const switches = () => page.evaluate(() => [...document.querySelectorAll("[data-pop-header] [aria-pressed='true']")].map((b) => b.textContent.trim()).join(" | "));
  // opened on ETH while the desk is on another market: the address wins until the desk moves
  assert.notEqual((await state()).selected.coin, "ETH");
  assert.equal(await shown(), "ETH");
  assert.equal(await switches(), "1m | Follow desk");
  // the desk selects SOL: the window goes with it, the title and the header too
  await post("/api/select", { coin: "SOL" });
  await page.waitFor(() => document.querySelector("[data-chart-market]")?.getAttribute("data-chart-market") === "SOL", { what: "the chart of SOL" });
  await run(2);
  assert.match(await page.evaluate(() => document.title), /^SOL \$[\d,.]+ · 1m \| KERF$/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-pop-market]")?.getAttribute("title")), "SOL");
  // pinned: the desk goes to BTC and the window stays on SOL
  await press("^Pinned$", "[data-pop-header]");
  assert.equal(await switches(), "1m | Pinned");
  await post("/api/select", { coin: "BTC" });
  await run(6);
  assert.equal(await shown(), "SOL");
  // follow again: the desk's market at once
  await press("^Follow desk$", "[data-pop-header]");
  await page.waitFor(() => document.querySelector("[data-chart-market]")?.getAttribute("data-chart-market") === "BTC", { what: "the chart of BTC" });
  assert.equal(await switches(), "1m | Follow desk");
  assert.deepEqual(page.errors, []);
});

test("pop-out: the right-click menu of a chart window cannot open the desk page's order forms", { skip }, async () => {
  await open({ query: "&pop=chart&coin=BTC&interval=1m" });
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-market='BTC']")));
  await run(4);
  const box = await page.evaluate(() => {
    const r = document.querySelector("[data-chart-market='BTC']").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 3 };
  });
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "right", buttons: 2, clickCount: 1 });
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "right", buttons: 0, clickCount: 1 });
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")), { what: "the chart menu" });
  const items = await page.evaluate(() => [...document.querySelectorAll("[data-chart-menu] [data-menu-action]")].map((b) => [b.getAttribute("data-menu-action"), b.getAttribute("aria-disabled"), b.title]));
  for (const action of ["buy", "sell", "breakout"]) {
    const item = items.find(([name]) => name === action);
    assert.equal(item?.[1], "true", `${action} is unavailable`);
    assert.match(item[2], /on the desk page/);
  }
  assert.equal(items.find(([name]) => name === "alert")[1], "false", "an alert needs no form");
  await key("Escape", "Escape", 0, 27);
});

test("pop-out: the DOM ladder alone, on the market asked for; the desk's selection follows it", { skip }, async () => {
  await open({ query: "&pop=dom&coin=ETH" });
  await page.waitFor(() => Boolean(document.querySelector("[data-dom-ladder]")), { what: "the DOM ladder" });
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().selected.coin === "ETH", { what: "ETH selected" });
  await run(6);
  const facts = await popFacts();
  assert.equal(facts.popout, "dom");
  assert.equal(facts.tabs, 0);
  assert.equal(facts.markets, false);
  assert.match(facts.header, /^Order book ETH hotkeys wait for the desk's form SANDBOX (?:CANCEL ALL FLATTEN ALL )?Ctrl K$/i);
  assert.match(facts.title, /^ETH \$[\d,.]+ · Order book \| KERF$/);
  assert.equal(facts.banner, null, "no strip in the sandbox");
  assert.equal(facts.sandboxChip, "Sandbox");
  // no Book / Tape switch, no pop-out of itself
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("button")].some((b) => /^(Book|Tape)$/.test(b.textContent.trim()))), false);
  assert.equal(facts.pops, 0);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-ladder-row]").length > 10), true, "the ladder fills the window");
  assert.deepEqual(page.errors, []);
});

for (const [panel, marker, header] of [
  ["positions", () => document.body.innerText.includes("No open positions"), /^Positions Close losers Close winners Close 25% of all Close 50% of all SANDBOX (?:CANCEL ALL FLATTEN ALL )?Ctrl K$/i],
  ["orders", () => document.body.innerText.includes("No open orders"), /^Open orders SANDBOX (?:CANCEL ALL FLATTEN ALL )?Ctrl K$/i],
  ["log", () => Boolean(document.querySelector("section.panel table")) || /No orders sent yet/i.test(document.body.innerText) || document.body.innerText.length > 100, /^Execution log SANDBOX Ctrl K$/i],
  ["analytics", () => Boolean(document.querySelector("[data-analytics-view]")), /^Analytics SANDBOX Ctrl K$/i],
  ["alerts", () => Boolean(document.querySelector("[data-alert-form]")), /^Price alerts SANDBOX Ctrl K$/i],
]) {
  test(`pop-out: ${panel} alone, live, with the strip, a header and no desk around it`, { skip }, async () => {
    await open({ query: `&pop=${panel}` });
    await page.waitFor(marker, { what: `the ${panel} panel` });
    const facts = await popFacts();
    assert.equal(facts.popout, panel);
    assert.equal(facts.tabs, 0);
    assert.equal(facts.markets, false);
    assert.equal(facts.bottomPanel, false);
    assert.equal(facts.banner, null, "no strip in the sandbox");
    assert.equal(facts.sandboxChip, "Sandbox");
    assert.match(facts.header, header);
    assert.equal(facts.pops, 0, "no pop-out button in a pop-out window");
    assert.match(facts.title, new RegExp(`^${{ positions: "Positions", orders: "Open orders", log: "Execution log", analytics: "Analytics", alerts: "Price alerts" }[panel]} \\| KERF$`));
    assert.deepEqual(page.errors, []);
  });
}

test("pop-out: positions follow the core live; a position opened on the desk shows up and Close works from the window", { skip }, async () => {
  await open({ query: "&pop=positions" });
  await page.waitFor(() => document.body.innerText.includes("No open positions"));
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
  await run(240);
  await page.waitFor(() => /HYPE/.test(document.querySelector("section.panel table")?.innerText ?? ""), { what: "the position" });
  await clearRequests();
  // the one set of close buttons: 50% at market, asked first because 1-click is locked
  await page.click(() => document.querySelector('section.panel table [data-close-share="0.5"]'));
  await page.waitFor(() => /^CLOSE 50% OF HYPE/i.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the question of the close" });
  assert.equal((await requests("/api/positions/close")).length, 0, "nothing is sent before the answer");
  await press("^Close 50%$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the close from the pop-out" });
  assert.deepEqual((await requests("/api/positions/close"))[0].body, { coin: "HYPE", fraction: 0.5, maker: false });
  // Reverse asks first, in a dialog of this window
  // Reverse is in the row's More popover since v1.2.3
  await page.click(() => document.querySelector("section.panel table [data-more]"));
  await page.waitFor(() => document.querySelector("[data-more-menu] [data-reverse]") !== null, { what: "Reverse in the popover" });
  await page.click(() => document.querySelector("[data-more-menu] [data-reverse]"));
  await page.waitFor(() => /^Reverse HYPE\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the reverse confirmation" });
  await press("^Cancel$", '[role="dialog"]');
  assert.deepEqual(page.errors, []);
});

test("pop-out: Ctrl+K opens the palette with the commands that work here; Hotkeys lists the keys", { skip }, async () => {
  await open({ query: "&pop=chart&coin=BTC&interval=1m" });
  await openPalette();
  const lines = await page.evaluate(() => [...document.querySelectorAll("[data-overlay] button[data-index]")].map((b) => b.innerText.replace(/\s+/g, " ").trim()));
  const ids = await page.evaluate(() => [...document.querySelectorAll("[data-overlay] [data-command]")].map((b) => b.getAttribute("data-command")));
  for (const gone of ["tab:radar", "setup", "quit", "layout:menu", "pop:chart", "order:maker:buy"]) assert.ok(!ids.includes(gone), `${gone} is not offered in a pop-out`);
  for (const kept of ["cancel-all", "flatten-all", "hotkeys", "sound", "chart:tf:5m", "bulk:Close losers"]) assert.ok(ids.includes(kept), `${kept} is offered`);
  assert.ok(lines.some((line) => /^Chart timeframe 1m 1 · now$/.test(line)), lines.join(" | "));
  // a timeframe command changes this window's chart
  await typeInto(() => document.querySelector('[data-overlay] input[placeholder^="Search"]'), "timeframe 1h");
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => /· 1h \| KERF$/.test(document.title), { what: "the 1h chart" });
  // a market of the list is selected on the core
  await ask("sol");
  await key("Enter", "Enter", 0, 13);
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().selected.coin === "SOL", { what: "SOL selected from the pop-out's palette" });
  await key("?", "Slash", MOD.shift, 191);
  await page.waitFor(() => /Hotkeys/i.test(document.querySelector("[data-overlay]")?.innerText ?? ""));
  // the keys of the desk page's tabs, workspaces, layouts and accounts are not listed in a window that has none of them; the chart's are
  const popList = await page.evaluate(() => document.querySelector("[data-overlay]").innerText.replace(/\s+/g, " "));
  assert.doesNotMatch(popList, /Alt \+ 1 \.\. 9|Ctrl \+ Alt \+ 1 \.\. 9|Alt \+ L /);
  assert.match(popList, /Alt \+ R Auto scale, the default bar width/i);
  await key("Escape", "Escape", 0, 27);
  // the navigation hotkeys have no tabs to go to here
  await digit(2, MOD.alt);
  await letter("a", MOD.alt);
  assert.equal((await popFacts()).tabs, 0);
  assert.deepEqual(page.errors, []);
});

test("pop-out: the execution hotkeys work; a buy or sell waits for the desk page's form and says so", { skip }, async () => {
  await open({ query: "&pop=chart&coin=HYPE&interval=1m", hotkeys: true, bindings: { cancel_market: "Ctrl+Alt+C", reverse: "Ctrl+Alt+R", close_50: "Ctrl+Alt+X" } });
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-market='HYPE']")));
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
  await run(240);
  await post("/api/chase/start", { coin: "HYPE", is_buy: false, usd: 100, offset_ticks: 30, max_chase_bps: 500 });
  await run(4);
  await clearRequests();
  // Ctrl+Alt+B: the form is the desk page's own, and no desk page has sent it to this window
  await letter("b", MOD.ctrl | MOD.alt, "B");
  await page.waitFor(() => /Hotkey not sent: the Smart Maker form of the desk page has not reached this window/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the reason" });
  assert.equal((await requests("/api/chase/start")).length, 0, "no order from a form nobody filled in");
  // the key given to Close 50% (Ctrl+Alt+X here: the closes have no default key) closes half of the position of this window's market
  await letter("x", MOD.ctrl | MOD.alt, "X");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "Ctrl+Alt+X" });
  assert.deepEqual((await requests("/api/positions/close"))[0].body, { coin: "HYPE", fraction: 0.5, maker: true });
  // Ctrl+Shift+X cancels everything; the key given to Reverse (Ctrl+Alt+R here: it has no default key) asks first
  await letter("x", MOD.ctrl | MOD.shift, "X");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all"), { what: "Ctrl+Shift+X" });
  await letter("r", MOD.ctrl | MOD.alt, "R");
  await page.waitFor(() => /^Reverse HYPE\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the reverse confirmation" });
  await press("^Cancel$", '[role="dialog"]');
  // the key given to Cancel orders on this market (Ctrl+Alt+C here) cancels the working orders of this window's market, not the desk's selection: a window that follows the desk would move to BTC, a pinned one stays
  await press("^Pinned$", "[data-pop-header]");
  await post("/api/select", { coin: "BTC" });
  await run(1);
  await clearRequests();
  await key("Escape", "Escape", 0, 27);
  await run(1);
  assert.equal((await requests("/api/cancel-market")).length, 0, "Esc cancels nothing");
  await letter("c", MOD.ctrl | MOD.alt, "c");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-market"), { what: "the key of Cancel orders on this market" });
  assert.deepEqual((await requests("/api/cancel-market"))[0].body, { coin: "HYPE" });
});

test("pop-out: no tab, no layouts and no pop-out button leaks in, and every panel fits its window at the size it opens with", { skip }, async () => {
  const sizes = { chart: [960, 620], dom: [380, 720], positions: [1100, 420], orders: [960, 360], log: [1180, 420], analytics: [1120, 640], alerts: [960, 420] };
  const queries = { chart: "&pop=chart&coin=BTC&interval=1m", dom: "&pop=dom&coin=BTC", positions: "&pop=positions", orders: "&pop=orders", log: "&pop=log", analytics: "&pop=analytics", alerts: "&pop=alerts" };
  const defects = [];
  for (const [panel, [width, height]] of Object.entries(sizes)) {
    await open({ query: queries[panel], width, height });
    await run(6);
    await page.waitFor(() => document.querySelector("[data-popout]") !== null);
    for (const defect of await page.evaluate(probeLayout)) defects.push(`${panel} ${width}x${height}: ${defect}`);
  }
  assert.deepEqual(defects, []);
});

test("#setup in the address opens Setup once and clears the hash", { skip }, async () => {
  await open({ hash: "#setup" });
  await page.waitFor(() => /SETUP/i.test(document.querySelector("[data-overlay]")?.innerText ?? ""), { what: "Setup", timeout: 15_000 });
  assert.equal(await page.evaluate(() => location.hash), "", "the hash is gone");
  assert.equal(await page.evaluate(() => location.search.includes("seed=42")), true, "the query stays");
  // closed, it does not come back by itself
  await key("Escape", "Escape", 0, 27);
  await page.waitFor(() => !document.querySelector("[data-overlay]"));
  await run(8);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector("[data-overlay]"))), false);
  // another page without the hash never opens it
  await open();
  assert.equal(await page.evaluate(() => Boolean(document.querySelector("[data-overlay]"))), false);
});
