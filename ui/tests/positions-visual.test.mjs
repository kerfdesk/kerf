// The positions table, the basket, the stress test and the DOM ladder in a real browser, on the
// desk's simulated core: what is on screen, what a click or a drag sends, and that nothing of it
// overflows at 1280x720, 1536x864 and 1920x1080. The sandbox is built into a folder of its own, so
// this file runs next to visual.test.mjs without sharing its build.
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
const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-positions-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1920, height: 1080 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

// helpers

const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function openDesk({ width = 1920, height = 1080, hotkeys = false, bindings = null } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.evaluate((on, saved) => {
    localStorage.clear();
    // v1.2.3: from three positions each is one line with its details behind a click; these tests read the table's columns of three, so they keep every position whole
    localStorage.setItem("kerf.positionsCompact", "off");
    if (on) localStorage.setItem("kerf.hotkeys", "on");
    // keys given by hand (Reverse Position has no default key since v1.1.4)
    if (saved) localStorage.setItem("kerf.sandbox.prefs", JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 2, bindings: saved } } }));
  }, hotkeys, bindings);
  // the settings are read when the page loads: once more, now with them in place
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await page.evaluate(() => window.__KERF_SANDBOX__.run(8));
}

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frame();
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === p), path_);
const clearRequests = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.splice(0));

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "") => page.click(findButton, pattern, scope);
const hasButton = (pattern, scope = "") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);

/** A bottom tab by its name. */
async function bottomTab(name) {
  await press(`^${name}`, '[role="tablist"]:not([aria-label])');
  await run(1);
}

/** The row of a market in the positions table, as the source of a function the page runs. */
const ROW = `(coin) => {
  const panel = [...document.querySelectorAll("section.panel")].find((s) => s.querySelector('[role="tablist"]') && /execution log/i.test(s.innerText));
  return [...panel.querySelectorAll("tbody tr")].find((tr) => tr.querySelector("td")?.innerText.trim().startsWith(coin));
}`;
const rowText = (coin) => page.evaluate(`((${ROW})(${JSON.stringify(coin)}))?.innerText.split(/\\s+/).join(" ") ?? ""`);
// (the popover stands over the whole desk, outside the row's element, since v1.3.1: a divider of the desk lay over it)
const readRowButtons = (coin) => page.evaluate(`[...((${ROW})(${JSON.stringify(coin)}))?.querySelectorAll("button") ?? [], ...document.querySelectorAll('[data-more-menu="${coin}"] button')].map((b) => b.textContent.trim())`);
const moreOpen = (coin) => page.evaluate((c) => document.querySelector(`[data-more-menu="${c}"]`) !== null, coin);
const toggleMore = async (coin) => {
  const was = await moreOpen(coin);
  await page.click((c) => document.querySelector(`[data-more="${c}"]`), coin);
  await page.waitFor((c, open) => (document.querySelector(`[data-more-menu="${c}"]`) !== null) === open, { args: [coin, !was], what: "the More popover" });
};
/** a row's buttons: the ones on the bar, then (v1.2.3) the ones in its More popover, opened and closed again */
const rowButtons = async (coin) => {
  const own = await readRowButtons(coin);
  if (!(await page.evaluate((c) => document.querySelector(`[data-more="${c}"]`) !== null, coin))) return own;
  const was = await moreOpen(coin);
  if (!was) await toggleMore(coin);
  const all = await readRowButtons(coin);
  if (!was) await toggleMore(coin);
  return all;
};
// the table's own buttons: Close and 50 % on the bar are tested in partial-close-visual; a button of the popover is opened for first (it asks and sends as the old row's did)
const findInRow = new Function("c", "p", `const row = (${ROW})(c); return [...row.querySelectorAll("button"), ...document.querySelectorAll('[data-more-menu="' + c + '"] button')].find((b) => new RegExp(p, "i").test(b.textContent.trim()) && !b.disabled && !b.closest("[data-close-shares]"));`);
const clickInRow = async (coin, pattern) => {
  if (!(await page.evaluate(`Boolean((${findInRow})(${JSON.stringify(coin)}, ${JSON.stringify(pattern)}))`))) await toggleMore(coin);
  return page.click(findInRow, coin, pattern);
};

/** The text of every toast on screen. */
const toasts = () => page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")));
const dialogs = () => page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].map((d) => d.innerText.replace(/\s+/g, " ")));

/** Every token a trader must never read, and every figure not set in tabular figures: what the page shows right now. */
function scanScreen() {
  const BAD = [
    ["NaN", /NaN/],
    ["Infinity", /Infinity/],
    ["undefined", /\bundefined\b/],
    ["null", /\bnull\b/],
    ["object", /\[object /],
    ["negative zero", /(?<![\d.,])[-−]0(?:\.0+)?(?![\d.,])/],
    ["exponent", /\d(?:\.\d+)?e[-+]\d/i],
  ];
  const bad = [];
  const loose = [];
  const check = (text, where) => {
    for (const [name, pattern] of BAD) {
      const hit = pattern.exec(text);
      if (hit) bad.push(`${name} in ${where}: "${text.slice(Math.max(0, hit.index - 30), hit.index + 30).replace(/\s+/g, " ")}"`);
    }
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    const text = node.nodeValue ?? "";
    if (!parent || !text.trim() || parent.closest("script, style") || parent.getClientRects().length === 0) continue;
    check(text, "text");
    if (/\d/.test(text) && !getComputedStyle(parent).fontVariantNumeric.includes("tabular-nums")) loose.push(`<${parent.tagName.toLowerCase()}> "${text.trim().slice(0, 30)}"`);
  }
  for (const el of document.querySelectorAll("[title], [placeholder], [aria-label]")) {
    for (const attribute of ["title", "placeholder", "aria-label"]) {
      const value = el.getAttribute(attribute);
      if (value) check(value, attribute);
    }
  }
  return { bad: [...new Set(bad)], loose: [...new Set(loose)].slice(0, 12) };
}

/** Types into a field the way a user does: focus it, select what is there, type. */
async function typeInto(find, text, ...args) {
  const found = await page.evaluate(`(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${String(find).slice(0, 120)}`);
  if (text === "") await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  else await page.cdp("Input.insertText", { text });
  await frame();
}
const byLabel = (label) => document.querySelector(`[aria-label="${label}"]`);

/** Holds, refuses or drops the requests of some paths (see visual.test.mjs). */
const intercept = (mode, paths, error) => {
  const transport = window.__KERF_SANDBOX__.transport;
  window.__realFetch ??= transport.fetch;
  const real = window.__realFetch;
  window.__asked = [];
  window.__release = () => {
    transport.fetch = real;
  };
  transport.fetch = (path, init) => {
    if (!paths.includes(path)) return real(path, init);
    window.__asked.push(path);
    if (mode === "refuse") return Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error }) });
    return Promise.reject(new TypeError("Failed to fetch"));
  };
};

/** The simulated underlying of a market jumps by `factor`; the next tick's mark follows it. */
const jump = (coin, factor) =>
  page.evaluate(
    (c, f) => {
      const desk = window.__KERF_SANDBOX__.desk();
      desk.groups.get(desk.byCoin.get(c).group).u *= f;
    },
    coin,
    factor,
  );

/** Opens a position by the Smart Maker form's own request and runs until it is filled. */
async function openPosition(coin, isBuy, usd) {
  await post("/api/chase/start", { coin, is_buy: isBuy, usd, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40; i += 1) {
    await run(60);
    if ((await state()).positions.some((p) => p.coin === coin)) return;
  }
  assert.fail(`no position on ${coin}`);
}

/** A desk with a long, a short on isolated margin and a second long. */
async function positionsDesk(options) {
  await openDesk(options);
  await post("/api/leverage", { coin: "ETH", leverage: 5, cross: false });
  await openPosition("HYPE", true, 3000);
  await openPosition("ETH", false, 2500);
  await openPosition("SOL", true, 1500);
  await run(40);
  await bottomTab("Positions");
}

// the positions table

test("positions table: margin mode, margin and the ADL rank sit on the row, and the rest of the row is where it was", { skip }, async () => {
  await positionsDesk();
  // HYPE and SOL rise, ETH (a short) with them: two in profit
  await jump("HYPE", 1.03);
  await jump("SOL", 1.02);
  await run(60);
  const s = await state();
  const hype = s.positions.find((p) => p.coin === "HYPE");
  assert.match(await rowText("HYPE"), /^HYPE 10x cross /, "the market, with its leverage and margin mode under it");
  assert.match(await rowText("ETH"), /^ETH 5x isolated /);
  // the margin is the notional over the leverage (a cent of slack for the rounding of two figures)
  const [, notional, margin] = /\$([\d,]+\.\d\d) margin \$([\d,]+\.\d\d)/.exec(await rowText("HYPE")) ?? [];
  assert.ok(margin, await rowText("HYPE"));
  assert.ok(Math.abs(Number(notional.replace(/,/g, "")) / 10 - Number(margin.replace(/,/g, ""))) <= 0.011, `${notional} over 10x is not ${margin}`);
  assert.ok(hype.margin_used > 0);
  // the ADL column: a rank for the two in profit, the word "none" for the one at a loss; the rank is in the tooltip with the honest note
  const adl = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-adl]")].map((td) => [td.closest("tr").querySelector("td").innerText.trim().split("\n")[0], { text: td.innerText.trim(), title: td.title }])));
  assert.equal(adl.HYPE.text, "1");
  assert.equal(adl.SOL.text, "2");
  assert.equal(adl.ETH.text, "none");
  assert.match(adl.HYPE.title, /^ADL \(est\.\) rank 1 among your positions in profit · index 0\.\d{4}\nADL \(est\.\): an estimate, not Hyperliquid's queue\. Formula: index = \(mark \/ entry\) x \(notional \/ account value\)/);
  assert.match(adl.HYPE.title, /does not publish the queue/);
  assert.match(adl.ETH.title, /^ADL \(est\.\): not in profit, so not in the ADL queue/);
  assert.ok(await page.evaluate(() => /Hyperliquid ranks the users in profit/.test([...document.querySelectorAll("th")].find((th) => th.innerText.trim().toLowerCase() === "adl (est.)").title)), "the column header says it is an estimate and what the rank is");
  // the old controls are where they were
  const buttons = await rowButtons("HYPE");
  for (const pattern of ["^25%$", "^50%$", "^Close$", "^75%$", "^Chase Exit", "^Move SL|^Set SL", "^BE$", "^Protect$", "^Reverse$"]) assert.ok(buttons.some((b) => new RegExp(pattern, "i").test(b)), `no ${pattern} in the row (or its popover): ${buttons.join(" | ")}`);
  const seen = await page.evaluate(scanScreen);
  assert.deepEqual([...seen.bad, ...seen.loose.map((l) => `not tabular ${l}`)], []);
  assert.deepEqual(page.errors, []);
});

test("positions table: a position without the new fields (an older core) shows its row as before", { skip }, async () => {
  await positionsDesk();
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, reverses: undefined, positions: m.positions.map(({ margin_used, liquidation_px, leverage, cross, adl_index, adl_rank, ...rest }) => rest) } : m);
  });
  await run(4);
  assert.match(await rowText("HYPE"), /^HYPE [\d.]+ /, "no mode line, no margin line");
  assert.ok(!(await rowText("HYPE")).includes("margin"));
  const adl = await page.evaluate(() => [...document.querySelectorAll("[data-adl]")].map((td) => td.innerText.trim()));
  assert.deepEqual(adl, ["none yet", "none yet", "none yet"]);
  assert.match(await page.evaluate(() => document.querySelector("[data-adl]").title), /account's value, which KERF has not read yet/);
  assert.ok((await rowButtons("HYPE")).some((b) => /^Reverse$/i.test(b)), "Reverse works without state.reverses");
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.deepEqual(page.errors, []);
});

// Reverse

test("reverse: the button asks first, Keep stop travels in the request, the row shows it working and a toast says what it did", { skip }, async () => {
  await positionsDesk();
  const before = (await state()).positions.find((p) => p.coin === "HYPE");
  await clearRequests();
  await clickInRow("HYPE", "^Reverse$");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the confirmation" });
  const [dialog] = await dialogs();
  assert.match(dialog, /^Reverse HYPE Close the long [\d.]+ and open a short for the size the close fills\./);
  assert.match(dialog, /A reduce-only IOC closes the position within 50 bps of the touch/);
  assert.match(dialog, /Keep the stop/);
  assert.doesNotMatch(dialog, /simulated fills on a simulated market/, "the sandbox says it once, in the bar: no line in the dialog");
  assert.equal((await requests("/api/positions/reverse")).length, 0, "nothing is sent before the confirmation");
  // the focus starts on Cancel; Esc closes it and sends nothing
  assert.equal(await page.evaluate(() => document.activeElement?.textContent.trim()), "Cancel");
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0, { what: "the dialog to close on Esc" });
  assert.equal((await requests("/api/positions/reverse")).length, 0);

  // Keep stop is on by default; unticked in the dialog it goes as false
  await clickInRow("HYPE", "^Reverse$");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1);
  await page.click(() => [...document.querySelectorAll('[role="dialog"] input[type="checkbox"]')][0]);
  await press("^Reverse$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/reverse"), { what: "the request" });
  const [sent] = await requests("/api/positions/reverse");
  assert.deepEqual(sent.body, { coin: "HYPE", keep_stop: false });
  assert.equal(sent.ok, true);
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0, { what: "the dialog to close once the core answered" });
  // working: the row says closing, then the engine's opening step, and the reverse button is gone from the row
  assert.equal((await state()).reverses[0].state, "closing");
  await frame();
  assert.ok((await rowText("HYPE")).includes("closing…"), await rowText("HYPE"));
  assert.equal((await rowButtons("HYPE")).some((b) => /^Reverse$/i.test(b)), false, "no Reverse button while one works");
  assert.ok((await toasts()).some((t) => /^HYPE: reverse #\d+ started · no stop on the new side/.test(t)), (await toasts()).join(" | "));
  await run(5);
  assert.equal((await state()).reverses[0].state, "done");
  await page.waitFor(() => /HYPE: reversed long to short · closed [\d.]+, opened [\d.]+/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the result toast" });
  const after = (await state()).positions.find((p) => p.coin === "HYPE");
  assert.equal(after.szi, `-${before.szi}`);
  assert.ok((await rowButtons("HYPE")).some((b) => /^Reverse$/i.test(b)), "back on the row once it is over");
  assert.deepEqual(page.errors, []);
});

test("reverse: with 1-click unlocked it goes at once; its hotkey (Ctrl+Alt+R given by hand: it has no default key) asks first, or goes at once by the same rule", { skip }, async () => {
  await positionsDesk({ hotkeys: true, bindings: { reverse: "Ctrl+Alt+R" } });
  await clearRequests();
  // the hotkey: asks first
  const shiftR = async (type) => page.cdp("Input.dispatchKeyEvent", { type, key: "r", code: "KeyR", modifiers: 3, windowsVirtualKeyCode: 82 });
  await page.evaluate(() => document.body.focus());
  await shiftR("keyDown");
  await shiftR("keyUp");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the confirmation the hotkey asks for" });
  assert.match((await dialogs())[0], /^Reverse HYPE /, "the selected market's position");
  assert.equal((await requests("/api/positions/reverse")).length, 0);
  await press("^Cancel$", '[role="dialog"]');
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0);
  // a market without a position: the hotkey says so
  await post("/api/select", { coin: "BTC" });
  await run(2);
  await shiftR("keyDown");
  await shiftR("keyUp");
  await page.waitFor(() => /Hotkey not sent: no position on BTC/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the blocked hotkey" });
  await post("/api/select", { coin: "HYPE" });
  await run(2);

  // 1-click unlocked: the button and the hotkey send at once, no dialog
  await post("/api/oneclick/arm", { on: true });
  await run(2);
  await clickInRow("HYPE", "^Reverse$");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/reverse"), { what: "the reverse of an unlocked desk" });
  assert.deepEqual(await dialogs(), [], "no confirmation");
  assert.deepEqual((await requests("/api/positions/reverse"))[0].body, { coin: "HYPE", keep_stop: true });
  await page.evaluate(() => window.__KERF_SANDBOX__.run(8));
  assert.equal((await state()).reverses[0].state, "done");
  await clearRequests();
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await page.evaluate(() => document.body.focus());
  await shiftR("keyDown");
  await shiftR("keyUp");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/reverse"), { what: "the reverse hotkey on an unlocked desk" });
  assert.deepEqual(await dialogs(), []);
  assert.ok((await toasts()).some((t) => /reversing the position, sent at once because 1-click is unlocked/.test(t)));
  assert.deepEqual(page.errors, []);
});

test("reverse: the core's refusal is shown in the dialog, and a reverse that failed is a toast with its reason", { skip }, async () => {
  await positionsDesk();
  await page.evaluate(intercept, "refuse", ["/api/positions/reverse"], "a reverse is working on it");
  await clickInRow("ETH", "^Reverse$");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1);
  await press("^Reverse$", '[role="dialog"]');
  await page.waitFor(() => Boolean(document.querySelector('[role="dialog"] [data-error-line]')), { what: "the refusal inside the dialog" });
  assert.match(await page.evaluate(() => document.querySelector('[role="dialog"] [data-error-line]').innerText), /a reverse is working on it/);
  assert.equal((await dialogs()).length, 1, "the dialog stays: nothing was done");
  await press("^Cancel$", '[role="dialog"]');
  await page.evaluate(() => window.__release());
  // a reverse the core reports as failed, announced once
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, reverses: [{ id: 77, coin: "ETH", was_long: false, position_sz: "1.5", closed_sz: "0", opened_sz: "0", state: "failed", reason: "the exchange refused the order", started_ms: m.now, events: [] }] } : m);
  });
  await run(2);
  await page.waitFor(() => /ETH: reverse of the short failed: the exchange refused the order/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the failure toast" });
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.deepEqual(page.errors, []);
});

// the passive close

test("one set of close controls: the old Maker | Mkt | Chase switch and its three buttons are gone; what they did is in the share buttons, Chase Exit and its +IOC switch", { skip }, async () => {
  await positionsDesk();
  const header = await page.evaluate(() => [...document.querySelectorAll("section.panel thead th")].find((th) => th.textContent.trim() === "Actions")?.textContent.trim() ?? null);
  assert.equal(header, "Actions", "the column is called Actions and holds no switch");
  assert.equal(await hasButton("^Maker$", "[data-bottom-panel]"), false, "no Maker button");
  assert.equal(await hasButton("^Mkt$", "[data-bottom-panel]"), false, "no Mkt button");
  assert.equal(await hasButton("^Chase$", "[data-bottom-panel]"), false, "no Chase button");
  for (const coin of ["HYPE", "ETH", "SOL"]) {
    const row = await rowButtons(coin);
    // v1.2.3: the bar holds Close (the whole position) and 50 %, then the stop, breakeven and protect buttons; the popover the other two shares, Chase Exit and its switch, and Reverse
    assert.deepEqual(row.filter((b) => /^\d+%$/.test(b)), ["50%", "25%", "75%"], coin);
    assert.ok(row.includes("Close"), `${coin}: Close, the whole position: ${row.join(" | ")}`);
    const at = (pattern) => row.findIndex((b) => pattern.test(b));
    assert.ok(at(/^Close$/) < at(/^50%$/) && at(/^50%$/) < at(/^(Move|Set) SL$/) && at(/^(Move|Set) SL$/) < at(/^BE$/) && at(/^BE$/) < at(/^Protect|^Trail|^BE ARMED|^Arm/i) && at(/^25%$/) < at(/^Chase Exit/) && at(/^Chase Exit/) < at(/^Reverse$/i), `${coin}: Close, 50 %, the stop buttons, then the popover's: ${row.join(" | ")}`);
    assert.ok(row.some((b) => /^Chase Exit/.test(b)) && row.includes("+IOC"), `${coin}: Chase Exit and +IOC: ${row.join(" | ")}`);
    for (const pattern of ["^Move SL|^Set SL", "^BE$", "^Protect$", "^Reverse$"]) assert.ok(row.some((b) => new RegExp(pattern, "i").test(b)), `${coin}: no ${pattern}: ${row.join(" | ")}`);
  }
  assert.deepEqual(page.errors, []);
});

test("chase close: the +IOC switch next to Chase Exit asks for the escalation, sends it with the share, and a bad threshold sends nothing", { skip }, async () => {
  await positionsDesk();
  // Chase Exit and its +IOC switch are in the row's More popover: opened when a step needs it (a click elsewhere closes it)
  const group = '[data-more-menu="HYPE"]';
  const ensureOpen = async () => {
    if (!(await moreOpen("HYPE"))) await toggleMore("HYPE");
  };
  const chip = async () => {
    await ensureOpen();
    return page.evaluate((g) => ({ on: document.querySelector(`${g} [data-chase-fallback]`)?.getAttribute("aria-pressed"), word: document.querySelector(`${g} [data-chase-exit]`)?.textContent.replace(/\s+/g, " ").trim() }), group);
  };
  const escalation = () => document.querySelector('[data-more-menu="HYPE"] input[aria-label^="Escalate"]');
  const field = async () => {
    await ensureOpen();
    return page.evaluate(() => document.querySelector('[data-more-menu="HYPE"] input[aria-label^="Escalate"]')?.value ?? null);
  };
  const click = async (selector) => {
    if (selector.startsWith(group)) await ensureOpen();
    return page.click((s) => document.querySelector(s), selector);
  };
  // off: Chase Exit as it was, no field
  assert.deepEqual(await chip(), { on: "false", word: "Chase Exit 100%" });
  assert.equal(await field(), null, "the field is only there with the switch on");
  await click(`${group} [data-chase-fallback]`);
  await run(1);
  assert.deepEqual(await chip(), { on: "true", word: "Chase + IOC 100%" });
  assert.equal(await field(), "30", "the core's default");
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chaseFallback")), "on", "remembered");
  await clearRequests();
  // a threshold the core would refuse: said on the page, the button is off, nothing is sent
  await typeInto(escalation, "1");
  assert.match(await page.evaluate(() => document.querySelector('input[aria-label^="Escalate"]').title), /^the escalation is 2 to 500 bps/);
  assert.ok(await page.evaluate(() => document.querySelector('input[aria-label^="Escalate"]').className.includes("field-bad")));
  assert.equal(await page.evaluate((g) => document.querySelector(`${g} [data-chase-exit]`).disabled, group), true);
  assert.match(await page.evaluate((g) => document.querySelector(`${g} [data-chase-exit]`).title, group), /^the escalation is 2 to 500 bps/);
  assert.equal((await requests("/api/positions/chase-close")).length, 0);
  // a good one: the share chosen last (50%), asked first because 1-click is locked
  await typeInto(escalation, "25");
  await click('section.panel tbody [data-position-row="HYPE"] [data-close-share="0.5"]');
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the question of the share" });
  await press("^Cancel$", '[role="dialog"]');
  assert.deepEqual(await chip(), { on: "true", word: "Chase + IOC 50%" });
  const hype = (await state()).positions.find((p) => p.coin === "HYPE");
  await clearRequests();
  await click(`${group} [data-chase-exit]`);
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the question of Chase + IOC" });
  const ask = (await dialogs())[0];
  assert.match(ask, /^CHASE \+ IOC 50% OF HYPE /i);
  assert.match(await page.evaluate(() => document.querySelector("[data-close-ask]").textContent), /^Sell [\d.]+ HYPE with a reduce-only Smart Maker that follows the best ask: 50% of the long\.$/);
  assert.match(ask, /Once the book has run 25 bps against the position, what is left goes as a reduce-only IOC at market: a taker fee\./);
  assert.equal((await requests("/api/positions/chase-close")).length, 0, "nothing is sent before the answer");
  await press("^Chase \\+ IOC 50%$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/chase-close"), { what: "the passive close" });
  const [sent] = await requests("/api/positions/chase-close");
  assert.deepEqual(sent.body, { coin: "HYPE", fraction: 0.5, escalate_bps: 25 });
  assert.equal(sent.ok, true, sent.error);
  assert.equal((await requests("/api/positions/close")).length, 0, "not the plain close");
  assert.equal((await requests("/api/positions/chase-exit")).length, 0, "and not the Chase Exit that never goes to market");
  await page.waitFor(() => /passively/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the toast of the passive close" });
  assert.match((await toasts()).find((t) => /passively/.test(t)), /^HYPE: closing 50% passively \(reduce-only Smart Maker #\d+\) · the rest goes as a reduce-only IOC once the book runs 25 bps against the position/);
  const chase = (await state()).chases.find((c) => c.coin === "HYPE" && c.reduce_only);
  assert.ok(chase, "the Smart Maker of the answer");
  assert.equal(Number(chase.total_sz), Number((Math.floor(Math.abs(Number(hype.szi)) * 50 + 1e-9) / 100).toFixed(2)), "half of the position");
  // the book runs against the long: the rest goes out as an IOC
  await jump("HYPE", 0.99);
  await run(4);
  assert.equal((await state()).chases.find((c) => c.id === chase.id).outcome, "canceled");
  assert.ok((await state()).exec_log.some((row) => row.kind === "escalate"));
  // the switch's tooltip says what it does; off again: Chase Exit never goes to market, and the field is gone
  await ensureOpen();
  assert.match(await page.evaluate((g) => document.querySelector(`${g} [data-chase-fallback]`).title, group), /^The fallback is on: Chase Exit is passive like Chase Exit; once the book has run 25 bps against the position/);
  await click(`${group} [data-chase-fallback]`);
  await run(1);
  assert.deepEqual(await chip(), { on: "false", word: "Chase Exit 50%" });
  assert.equal(await field(), null, "the field is only there with the switch on");
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.chaseFallback")), "off");
  assert.deepEqual(page.errors, []);
});

// bulk actions

test("bulk: the confirmation lists what it would close, the choice of maker or market goes with it, and the answer says what closed and what was left alone", { skip }, async () => {
  await positionsDesk();
  // two losers and a winner; a reverse working on one of the losers
  await jump("HYPE", 0.98);
  await jump("SOL", 1.02);
  await jump("ETH", 1.02);
  await run(60);
  await post("/api/positions/reverse", { coin: "ETH" });
  const upnl = Object.fromEntries((await state()).positions.map((p) => [p.coin, p.upnl]));
  assert.ok(upnl.HYPE < 0 && upnl.ETH < 0 && upnl.SOL > 0, "two losers and a winner");
  await clearRequests();

  await press("^Close losers$");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the confirmation" });
  const list = await page.evaluate(() => [...document.querySelectorAll("[data-bulk-list] > div")].map((row) => ({ text: row.innerText.replace(/\s+/g, " "), faded: row.className.includes("opacity-60"), title: row.title })));
  assert.deepEqual(list.map((row) => row.text.split(" ")[0]), ["HYPE", "ETH"], "the losers; SOL is not among them");
  assert.equal(list[1].faded, true);
  assert.equal(list[1].title, "a reverse is working on it");
  assert.equal(list[0].faded, false);
  assert.match(list[0].text, /^HYPE long [\d.]+ -\$[\d,.]+$/);
  const dialog = (await dialogs())[0];
  assert.match(dialog, /^Close losers Closes every perp position whose unrealized P&L is below zero, with reduce-only Smart Makers/);
  assert.match(dialog, /1 position to close · unrealized -\$[\d,.]+ · 1 left alone/);
  assert.doesNotMatch(dialog, /simulated fills on a simulated market/, "the sandbox says it once, in the bar: no line in the dialog");
  // Cancel sends nothing
  await press("^Cancel$", '[role="dialog"]');
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0);
  assert.equal((await requests("/api/positions/bulk")).length, 0);

  // Market, then confirm: the request, then the core's answer
  await press("^Close losers$");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1);
  await press("^Market$", '[role="dialog"]');
  assert.match((await dialogs())[0], /at market with reduce-only IOC orders/);
  await press("^Close losers$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/bulk"), { what: "the bulk request" });
  const [sent] = await requests("/api/positions/bulk");
  assert.deepEqual(sent.body, { action: "close_losers", maker: false });
  await page.waitFor(() => Boolean(document.querySelector("[data-bulk-result]")), { what: "the result" });
  const result = await page.evaluate(() => document.querySelector("[data-bulk-result]").innerText.replace(/\s+/g, " "));
  assert.match(result, /^Closing · 1 HYPE [\d.]+ closing -\$[\d,.]+ Left alone · 1 ETH a reverse is working on it/i);
  // (v1.3.1: the toast says the words of the button, not the core's name of the action)
  assert.ok((await toasts()).some((t) => /Close losers: 1 position closing, 1 left alone$/.test(t)));
  assert.equal((await dialogs()).length, 1);
  // Esc closes the result
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0, { what: "the result to close" });
  await run(2);
  assert.equal((await state()).positions.some((p) => p.coin === "HYPE"), false, "closed at market");
  assert.deepEqual(page.errors, []);
});

test("bulk: with nothing open the buttons wait; with nothing to act on it says so; a leg of a pair is listed as left alone, and Trim starts from the choice made in it last", { skip }, async () => {
  await openDesk();
  await bottomTab("Positions");
  const disabled = () => page.evaluate(() => ["Close losers", "Close winners", "Close 25% of all", "Close 50% of all"].map((l) => [...document.querySelectorAll("[data-bulk-bar] button")].find((b) => b.textContent.trim() === l)?.disabled));
  // (v1.2.3: with PROPOSALS the twelve tabs and the four buttons no longer share one row at 1920 px, so the buttons are the line under the strip, drawn
  // once a position is open; in a row that holds them beside every tab, a 2560 px window, they stand in it and wait, disabled.
  // v1.3.1: in the narrower letters of the new look a 1920 px row holds them all)
  assert.deepEqual(await disabled(), [true, true, true, true], "the buttons stand in the row and wait");
  await openPosition("SOL", true, 2000);
  await jump("SOL", 0.98);
  await run(40);
  assert.deepEqual(await disabled(), [false, false, false, false]);
  // a loser only: nothing to close among the winners
  await clearRequests();
  await press("^Close winners$");
  await page.waitFor(() => /Close winners: no position is in profit/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the toast" });
  assert.deepEqual(await dialogs(), [], "nothing to confirm");
  assert.equal((await requests("/api/positions/bulk")).length, 0);

  // a carry pair holds HYPE
  await post("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", usd_per_leg: 2000, close_mode: "taker", funding_guard: null });
  await run(240);
  await press("^Close 50% of all$");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1);
  const rows = await page.evaluate(() => [...document.querySelectorAll("[data-bulk-list] > div")].map((row) => ({ coin: row.innerText.trim().split(/\s+/)[0], faded: row.className.includes("opacity-60"), title: row.title })));
  assert.deepEqual(rows.map((r) => r.coin).sort(), ["HYPE", "SOL"]);
  assert.match(rows.find((r) => r.coin === "HYPE").title, /^a leg of a running pair: close the pair from its card/);
  assert.equal(rows.find((r) => r.coin === "SOL").faded, false);
  // the dialog starts on Maker, and on whatever was chosen in it last
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] [aria-pressed="true"]')].map((b) => b.textContent.trim()).join()), "Maker");
  await press("^Market$", '[role="dialog"]');
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.bulkClose")), "market", "remembered");
  await press("^Cancel$", '[role="dialog"]');
  await press("^Close 50% of all$");
  await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] [aria-pressed="true"]')].map((b) => b.textContent.trim()).join()), "Market");
  await press("^Close 50% of all$", '[role="dialog"]');
  await page.waitFor(() => Boolean(document.querySelector("[data-bulk-result]")), { what: "the result" });
  const result = await page.evaluate(() => document.querySelector("[data-bulk-result]").innerText.replace(/\s+/g, " "));
  assert.match(result, /^Closing · 1 SOL [\d.]+ closing .* Left alone · 1 HYPE a leg of a running pair: closing it alone would unhedge the other leg - close the pair from its card/i);
  assert.deepEqual((await requests("/api/positions/bulk")).at(-1).body, { action: "trim", fraction: 0.5, maker: false });
  assert.deepEqual(page.errors, []);
});

// the basket

const typeByLabel = (label, text) => typeInto((l) => document.querySelector(`[aria-label="${l}"]`), text, label);
const typeBasketField = (label, text) => typeInto((l) => [...document.querySelectorAll("[data-basket] label")].find((x) => x.innerText.trim().toUpperCase().startsWith(l))?.querySelector("input"), text, label);

test("basket: legs with weights, the dollars of each leg before sending, what would be refused, and the answer leg by leg", { skip }, async () => {
  await openDesk();
  await bottomTab("Basket");
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-basket-leg]").length), 2);
  assert.equal(await page.evaluate(() => document.querySelector('[aria-label="Market 1"]').value), "HYPE", "the first row starts on the market on screen");
  const legUsd = () => page.evaluate(() => [...document.querySelectorAll("[data-basket-leg]")].map((row) => row.children[3].innerText.trim()));

  assert.deepEqual(await legUsd(), ["—", "—"], "no total, no dollars");
  await typeByLabel("Market 2", "ETH");
  await typeBasketField("TOTAL", "1200");
  assert.deepEqual(await legUsd(), ["$600", "$600"], "an even split");
  await typeByLabel("Weight of market 2", "2");
  assert.deepEqual(await legUsd(), ["$400", "$800"], "weights 1 and 2");
  // a third leg: BTC, sell
  await press("^\\+ Market$", "[data-basket]");
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-basket-leg]").length), 3);
  await typeByLabel("Market 3", "BTC");
  await page.click(() => [...document.querySelectorAll("[data-basket-leg]")][2].querySelectorAll("button")[1]);
  assert.deepEqual(await legUsd(), ["$300", "$600", "$300"]);

  // what the core would refuse, before it is asked: every leg under $10
  await typeByLabel("Weight of market 2", "1");
  await typeBasketField("TOTAL", "25");
  assert.deepEqual(await legUsd(), ["$8.33", "$8.33", "$8.33"]);
  const sendTitle = () => page.evaluate(() => [...document.querySelectorAll("[data-basket] button")].find((b) => /^send basket$/i.test(b.textContent.trim())).title);
  assert.equal(await sendTitle(), "HYPE: $8.33 of the basket is below the $10 minimum order");
  await clearRequests();
  await press("^Send basket$", "[data-basket]");
  await frame();
  assert.equal((await requests("/api/basket")).length, 0, "nothing is sent");
  assert.equal(await page.evaluate(() => document.querySelector("[data-basket] [data-error-line]").innerText), "HYPE: $8.33 of the basket is below the $10 minimum order");

  // a good one: an IOC on each leg
  await typeBasketField("TOTAL", "2400");
  await typeBasketField("SLIPPAGE", "35");
  assert.equal(await sendTitle(), "", "nothing in the way");
  await press("^Send basket$", "[data-basket]");
  await page.waitFor(() => Boolean(document.querySelector("[data-basket-result]")), { what: "the result column" });
  const [sent] = await requests("/api/basket");
  assert.deepEqual(sent.body, { legs: [{ coin: "HYPE", is_buy: true, weight: 1 }, { coin: "ETH", is_buy: false, weight: 1 }, { coin: "BTC", is_buy: false, weight: 1 }], total_usd: 2400, maker: false, slippage_bps: 35 });
  // the fills reach the page with the next state
  await page.evaluate(() => window.__KERF_SANDBOX__.run(8));
  await page.waitFor(() => (document.querySelector("[data-basket-result]").innerText.match(/filled at/g) ?? []).length === 3, { what: "the three fills" });
  const answer = await page.evaluate(() => document.querySelector("[data-basket-result]").innerText.replace(/\s+/g, " "));
  assert.match(answer, /^Sent · each at market, within 35 bps Clear HYPE buy \$800 [\d.]+ filled at [\d.,]+ ETH sell \$800 [\d.]+ filled at [\d.,]+ BTC sell \$800 [\d.]+ filled at [\d.,]+ Every fill and its fee is in the Execution log\.$/i);
  await page.waitFor(() => /Basket of 3 markets/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the toast of the basket" });
  assert.ok((await toasts()).some((t) => /^Basket of 3 markets, \$2,400: each at market, within 35 bps$/.test(t)));
  await run(2);
  const positions = Object.fromEntries((await state()).positions.map((p) => [p.coin, Number(p.szi)]));
  assert.ok(positions.HYPE > 0 && positions.ETH < 0 && positions.BTC < 0, "each leg is a position on its side");
  // the form is kept when the tab is left and come back to
  await bottomTab("Positions");
  await bottomTab("Basket");
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-basket-leg]").length), 3);
  assert.ok(await page.evaluate(() => Boolean(document.querySelector("[data-basket-result]"))), "and so is the answer");
  const seen = await page.evaluate(scanScreen);
  assert.deepEqual([...seen.bad, ...seen.loose.map((l) => `not tabular ${l}`)], []);
  assert.deepEqual(page.errors, []);
});

test("basket: rows are added up to six and removed down to two; a Smart Maker basket has no slippage; the core's refusal is shown", { skip }, async () => {
  await openDesk();
  await bottomTab("Basket");
  const rows = () => page.evaluate(() => document.querySelectorAll("[data-basket-leg]").length);
  for (let i = 0; i < 6; i += 1) if (await hasButton("^\\+ Market$", "[data-basket]")) await press("^\\+ Market$", "[data-basket]");
  assert.equal(await rows(), 6);
  assert.equal(await hasButton("^\\+ Market$", "[data-basket]"), false, "a seventh cannot be added");
  const removable = () => page.evaluate(() => [...document.querySelectorAll("[data-basket-leg] button[aria-label^='Remove']")].filter((b) => !b.disabled).length);
  assert.equal(await removable(), 6);
  for (let i = 0; i < 4; i += 1) await page.click(() => [...document.querySelectorAll("[data-basket-leg] button[aria-label^='Remove']")].at(-1));
  assert.equal(await rows(), 2);
  assert.equal(await removable(), 0, "two is the least a basket has");
  // a Smart Maker basket
  await press("^Smart Maker$", "[data-basket]");
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-basket] label")].some((l) => l.innerText.toUpperCase().startsWith("SLIPPAGE") && l.innerText.includes("at market only"))), true);
  await typeByLabel("Market 2", "ETH");
  await typeBasketField("TOTAL", "1000");
  await clearRequests();
  await press("^Send basket$", "[data-basket]");
  await page.waitFor(() => Boolean(document.querySelector("[data-basket-result]")), { what: "the Smart Maker legs" });
  const body = (await requests("/api/basket"))[0].body;
  assert.equal(body.maker, true);
  assert.equal("slippage_bps" in body, false, "a Smart Maker leg has no slippage");
  assert.match(await page.evaluate(() => document.querySelector("[data-basket-result]").innerText.replace(/\s+/g, " ")), /Smart Maker #\d+.*Smart Maker #\d+/);
  assert.equal((await state()).chases.filter((c) => !c.outcome).length, 2, "one Smart Maker per leg");
  // the core refuses the whole basket: its words, in the form
  await page.evaluate(intercept, "refuse", ["/api/basket"], "SOL: 0 free and this leg sells 12 - there is no short on spot");
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await press("^Send basket$", "[data-basket]");
  await page.waitFor(() => /no short on spot/.test(document.querySelector("[data-basket] [data-error-line]")?.innerText ?? ""), { what: "the refusal" });
  await page.evaluate(() => window.__release());
  assert.deepEqual(page.errors, []);
});

// the stress test

test("stress test: the core's scenarios at once, moves of your own, the liquidations highlighted and the margin of an isolated position named", { skip }, async () => {
  await openDesk();
  // $480k of BTC on the $100k paper account: -60% takes all of it
  await openPosition("BTC", true, 240_000);
  await openPosition("BTC", true, 240_000);
  await post("/api/leverage", { coin: "ETH", leverage: 5, cross: false });
  await openPosition("ETH", true, 2500);
  await bottomTab("Stress test");
  await page.waitFor(() => document.querySelectorAll("[data-stress] tbody tr").length === 5, { what: "the five scenarios of the core" });
  const table = () => page.evaluate(() => [...document.querySelectorAll("[data-stress] tbody tr")].map((tr) => ({ cells: [...tr.children].map((td) => td.innerText.trim()), liquidated: tr.dataset.liquidated })));
  let rows = await table();
  assert.deepEqual(rows.map((r) => r.cells[0]), ["-5%", "-10%", "-15%", "-25%", "+15%"]);
  for (const row of rows) assert.match(row.cells[1], /^[+-]\$[\d,]+\.\d\d$/);
  assert.match(await page.evaluate(() => document.querySelector("[data-stress]").innerText), /Account \$[\d,]+\.\d\d · as of \d\d:\d\d:\d\d/);
  // asked for: -5 and -60
  const moves = () => document.querySelector('[aria-label="Stress test moves in percent"]');
  await typeInto(moves, "-5, -60");
  await press("^Run$", "[data-stress]");
  await page.waitFor(() => document.querySelectorAll("[data-stress] tbody tr").length === 2, { what: "the two scenarios asked for" });
  rows = await table();
  assert.deepEqual(rows.map((r) => [r.cells[0], r.liquidated]), [["-5%", "no"], ["-60%", "yes"]]);
  assert.match(rows[1].cells[6], /^cross( \+ ETH)?$/i, "the cross positions are liquidated, the isolated one with them");
  assert.ok(await page.evaluate(() => document.querySelector("[data-stress] tbody tr[data-liquidated=yes]").className.includes("bg-ask")), "a liquidation is highlighted");
  // the side: where the cross positions go, the maintenance rule, the margin of each
  const side = await page.evaluate(() => document.querySelector("[data-stress] .border-l").innerText.replace(/\s+/g, " "));
  assert.match(side, /^Cross liquidated at -\d+\.\d% Maintenance margin: half of the initial margin at the market's maximum leverage\. BTC cross shares the account's equity ETH isolated \$[\d,]+\.\d\d from the notional at entry over the leverage$/i);
  // a field that is not a list of moves is refused where it is typed, and sends nothing
  await clearRequests();
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await typeInto(moves, "-5, abc");
  await press("^Run$", "[data-stress]");
  await frame();
  assert.equal((await requests("/api/positions/stress")).length, 0);
  assert.match(await page.evaluate(() => document.querySelector("[data-stress] [data-error-line]").innerText), /^abc is not a number/);
  assert.ok(await page.evaluate(() => document.querySelector('[aria-label="Stress test moves in percent"]').className.includes("field-bad")));
  // the last answer stays when the tab is left
  await typeInto(moves, "-5, -60");
  await bottomTab("Positions");
  await bottomTab("Stress test");
  assert.equal((await table()).length, 2);
  const seen = await page.evaluate(scanScreen);
  assert.deepEqual([...seen.bad, ...seen.loose.map((l) => `not tabular ${l}`)], []);
  assert.deepEqual(page.errors, []);
});

test("stress test: until the account's value is known the core refuses, and the panel says so in its words", { skip }, async () => {
  await openDesk();
  await page.evaluate(intercept, "refuse", ["/api/positions/stress"], "the account's value is not known yet: the stress test needs the account read from Hyperliquid");
  await bottomTab("Stress test");
  await page.waitFor(() => Boolean(document.querySelector("[data-stress] [data-error-line]")), { what: "the refusal" });
  assert.match(await page.evaluate(() => document.querySelector("[data-stress] [data-error-line]").innerText), /the account's value is not known yet: the stress test needs the account read from Hyperliquid/);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-stress] tbody tr").length), 0, "no numbers to show");
  // the engine answers later: Run brings the table
  await page.evaluate(() => window.__release());
  await press("^Run$", "[data-stress]");
  await page.waitFor(() => document.querySelectorAll("[data-stress] tbody tr").length === 5);
  assert.equal(await page.evaluate(() => document.querySelector("[data-stress] [data-error-line]")?.innerText ?? ""), "", "the refusal is gone");
  assert.deepEqual(page.errors, []);
});

// the DOM ladder

/** The rows of the ladder as they read on screen, highest price first. */
const ladderRows = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-ladder-row]")].map((row) => {
      const cells = [...row.children].map((cell) => cell.innerText.trim());
      return { px: row.dataset.ladderRow, mine: cells[0], bid: cells[1], ask: cells[3], vol: cells[4], chip: row.querySelector("[data-own-chip]")?.innerText.trim() ?? "" };
    }),
  );
const noteText = () => page.evaluate(() => document.querySelector("[data-volume-note]")?.innerText ?? "");
/** The line of the card next to the 1-click switch: what the last click did. */
const cardNote = () => page.evaluate(() => document.querySelector("[data-card-note]")?.innerText ?? "");

/**
 * Runs in the page: the rows of the ladder against the simulated core's own book of `coin`. Empty
 * when every bid and ask size on a row is the book's level at that price, and no row shows a size
 * the book does not have.
 */
function ladderMismatch(coin) {
  const desk = window.__KERF_SANDBOX__.desk();
  const book = desk.bookMessage(desk.byCoin.get(coin));
  const sizes = new Map();
  for (const [px, sz] of [...book.bids, ...book.asks]) sizes.set(Number(px), Number(sz));
  const out = [];
  const decimals = (text) => (text.includes(".") ? text.length - text.indexOf(".") - 1 : 0);
  for (const row of document.querySelectorAll("[data-ladder-row]")) {
    const px = Number(row.dataset.ladderRow);
    for (const [name, index] of [["bid", 1], ["ask", 3]]) {
      const text = row.children[index].innerText.trim();
      const want = sizes.get(px);
      const onSide = (name === "bid") === book.bids.some(([p]) => Number(p) === px);
      const expected = want !== undefined && onSide ? want : undefined;
      if (text === "") {
        if (expected !== undefined) out.push(`${px} ${name}: empty, the book has ${expected}`);
      } else {
        const shown = Number(text.replace(/,/g, ""));
        if (expected === undefined) out.push(`${px} ${name}: shows ${text}, the book has none`);
        else if (Math.abs(shown - expected) > 0.5 * 10 ** -decimals(text) + 1e-9) out.push(`${px} ${name}: shows ${text}, the book has ${expected}`);
      }
    }
  }
  return out;
}

/** The simulated underlying of a market stops drifting: a price stays where a test put an order. */
const calm = (coin) =>
  page.evaluate((c) => {
    const desk = window.__KERF_SANDBOX__.desk();
    const group = desk.groups.get(desk.byCoin.get(c).group);
    group.sigma = 0;
    group.drift = 0;
  }, coin);

async function openLadder(options) {
  await openDesk(options);
  await calm("HYPE");
  await press("^DOM$");
  await run(4);
  await page.waitFor(() => document.querySelectorAll("[data-ladder-row]").length > 0, { what: "the ladder" });
}

/** Waits until the ladder shows the book of the simulated core as it is now. */
const inSync = (coin) => page.waitFor(`(${ladderMismatch})(${JSON.stringify(coin)}).length === 0`, { what: `the ladder to show the book of ${coin}` });

test("DOM: rows of the tick grid around the mid with the book's own sizes, and the card keeps its height across BOOK, DOM and TAPE", { skip }, async () => {
  await openDesk();
  const card = () => page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "DOM")?.closest("section")?.getBoundingClientRect().height);
  const heights = {};
  heights.book = await card();
  await press("^DOM$");
  await run(4);
  heights.dom = await card();
  await press("^Tape$");
  await run(2);
  heights.tape = await card();
  assert.equal(heights.dom, heights.book, `DOM ${heights.dom}px, BOOK ${heights.book}px`);
  assert.equal(heights.tape, heights.book);
  await press("^DOM$");
  await run(4);
  await page.waitFor(() => document.querySelectorAll("[data-ladder-row]").length > 0);
  await inSync("HYPE");
  const rows = await ladderRows();
  assert.ok(rows.length >= 9 && rows.length % 2 === 1, `${rows.length} rows: an odd number, the centre has a row`);
  const prices = rows.map((r) => Number(r.px));
  const tick = 10 ** -(rows[0].px.split(".")[1]?.length ?? 0);
  for (let i = 1; i < prices.length; i += 1) assert.ok(Math.abs(prices[i - 1] - prices[i] - tick) < tick / 1000, `${rows[i - 1].px} then ${rows[i].px}: one tick apart, the highest first`);
  // the centre row is on the mid, within the band auto-centering allows
  const desk = await page.evaluate(() => {
    const d = window.__KERF_SANDBOX__.desk();
    const m = d.byCoin.get("HYPE");
    return { bid: m.bid, ask: m.ask };
  });
  const mid = (desk.bid + desk.ask) / 2;
  assert.ok(Math.abs(prices[(prices.length - 1) / 2] - mid) <= 3 * tick + 1e-9, `centre ${prices[(prices.length - 1) / 2]} against the mid ${mid}`);
  // the best bid and the best ask are on rows of their own, the spread between them is empty rows
  const bestBid = rows.find((r) => Number(r.px) === desk.bid);
  const bestAsk = rows.find((r) => Number(r.px) === desk.ask);
  assert.ok(bestBid && bestBid.bid !== "" && bestBid.ask === "");
  assert.ok(bestAsk && bestAsk.ask !== "" && bestAsk.bid === "");
  for (const row of rows.filter((r) => Number(r.px) > desk.bid && Number(r.px) < desk.ask)) assert.deepEqual([row.bid, row.ask], ["", ""], "no size inside the spread");
  assert.match(await noteText(), /^volume since \d\d:\d\d:\d\d · \d+ trades$/);
  assert.deepEqual(page.errors, []);
});

test("DOM: the volume of a price is built only from the trades the page received since it began recording, not from the 200 of the tape and not from candles", { skip }, async () => {
  await openDesk();
  await page.evaluate(() => {
    window.__tape = [];
    window.__KERF_SANDBOX__.mangle = (m) => {
      if (m.t === "tape" || m.t === "tape_init") window.__tape.push(m);
      return m;
    };
  });
  await post("/api/select", { coin: "ETH" });
  await press("^DOM$");
  await run(2);
  await page.waitFor(() => document.querySelectorAll("[data-ladder-row]").length > 0);
  // past 200 trades: the tape forgets its oldest, the ladder does not
  for (let i = 0; i < 10 && (await page.evaluate(() => window.__tape.reduce((n, m) => n + (m.prints?.length ?? 0), 0))) < 420; i += 1) await run(400);
  await run(1);
  await inSync("ETH");
  const expected = await page.evaluate(() => {
    const log = window.__tape.filter((m) => m.coin === "ETH");
    const from = log.map((m) => m.t).lastIndexOf("tape_init");
    const heard = log.slice(from);
    const byPrice = {};
    let count = 0;
    let since = Infinity;
    for (const message of heard) {
      for (const [t, px, sz] of message.prints ?? []) {
        byPrice[Number(px)] = (byPrice[Number(px)] ?? 0) + Number(sz);
        count += 1;
        since = Math.min(since, t);
      }
    }
    const d = new Date(since);
    const two = (n) => String(n).padStart(2, "0");
    return { byPrice, count, since: `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}` };
  });
  assert.ok(expected.count > 220, `${expected.count} trades heard: more than the tape keeps`);
  const note = await noteText();
  assert.equal(note, `volume since ${expected.since} · ${expected.count} trades`, "when the recording began, and how many trades are in it");
  // every row's volume is what was heard at its price, no more
  const rows = await ladderRows();
  const decimals = (text) => (text.includes(".") ? text.length - text.indexOf(".") - 1 : 0);
  let withVolume = 0;
  for (const row of rows) {
    const want = expected.byPrice[Number(row.px)];
    if (want === undefined) {
      assert.equal(row.vol, "", `${row.px}: no trade there, no volume`);
    } else {
      withVolume += 1;
      assert.ok(Math.abs(Number(row.vol.replace(/,/g, "")) - want) <= 0.5 * 10 ** -decimals(row.vol) + 1e-9, `${row.px}: shows ${row.vol}, heard ${want}`);
    }
  }
  assert.ok(withVolume >= 2, `${withVolume} rows with volume: the check saw something`);
  // another market starts a new recording: nothing of ETH is carried to it
  await post("/api/select", { coin: "BTC" });
  await run(2);
  await page.waitFor(() => /^volume since/.test(document.querySelector("[data-volume-note]")?.innerText ?? "") && document.querySelector("[data-ladder-row]").dataset.ladderRow.length > 0);
  const fresh = await noteText();
  assert.notEqual(fresh, note);
  const btcCount = Number(/· (\d+) trades/.exec(fresh)[1]);
  assert.ok(btcCount <= 240, `${btcCount}: only what BTC's tape sent`);
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.deepEqual(page.errors, []);
});

test("DOM: a click copies the price, or with 1-click unlocked posts post-only on the side of the row; a right click cancels yours; stale data blocks both", { skip }, async () => {
  await openLadder();
  await inSync("HYPE");
  const rowBox = (px) => page.evaluate((p) => { const r = document.querySelector(`[data-ladder-row="${p}"]`).getBoundingClientRect(); return { x: r.left + r.width * 0.62, y: r.top + r.height / 2 }; }, px);
  const clickRow = async (px) => {
    const box = await rowBox(px);
    await page.mouse("mouseMoved", box.x, box.y);
    await page.mouse("mousePressed", box.x, box.y);
    await page.mouse("mouseReleased", box.x, box.y);
    await frame();
  };
  // sent to whatever is on top at the row's place: the row, or the veil over it
  const contextMenu = (px) =>
    page.evaluate((p) => {
      const r = document.querySelector(`[data-ladder-row="${p}"]`).getBoundingClientRect();
      const x = r.left + r.width * 0.62;
      const y = r.top + r.height / 2;
      document.elementFromPoint(x, y).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }, px);
  const edges = () => page.evaluate(() => { const m = window.__KERF_SANDBOX__.desk().byCoin.get("HYPE"); return { bid: m.bid, ask: m.ask, tick: m.tick, d: m.d }; });
  let { bid, ask, tick, d } = await edges();
  const fmt = (v) => v.toFixed(d);

  // locked: the price goes to the clipboard, nothing is sent
  await clearRequests();
  const copyPx = fmt(bid - tick);
  await clickRow(copyPx);
  await page.waitFor((text) => (document.querySelector("[data-card-note]")?.innerText ?? "").toLowerCase().includes(text), { args: [`${copyPx} copied`], what: "the note of the copied price" });
  assert.equal((await requests("/api/oneclick/order")).length, 0);

  // unlocked: below the best bid buys, above the best ask sells, in the spread by the mid
  await post("/api/oneclick/arm", { on: true });
  await run(2);
  await inSync("HYPE");
  ({ bid, ask, tick, d } = await edges());
  const buyPx = fmt(bid - 2 * tick);
  const sellPx = fmt(ask + 2 * tick);
  await clickRow(buyPx);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/oneclick/order"), { what: "the post-only buy" });
  assert.deepEqual((await requests("/api/oneclick/order"))[0].body, { coin: "HYPE", is_buy: true, px: Number(buyPx), usd: 100 });
  await clickRow(sellPx);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/oneclick/order").length === 2, { what: "the post-only sell" });
  assert.deepEqual((await requests("/api/oneclick/order"))[1].body, { coin: "HYPE", is_buy: false, px: Number(sellPx), usd: 100 });
  if (ask - bid >= 3 * tick - 1e-9) {
    const low = fmt(bid + tick);
    const high = fmt(ask - tick);
    const mid = (bid + ask) / 2;
    await clickRow(low);
    await clickRow(high);
    const sides = (await requests("/api/oneclick/order")).slice(2).map((r) => [r.body.px, r.body.is_buy]);
    const expected = [[Number(low), Number(low) < mid], [Number(high), Number(high) < mid]].filter(([px]) => Math.abs(px - mid) > tick / 100);
    assert.deepEqual(sides, expected, "inside the spread a click goes by the mid");
  }
  await run(2);
  await inSync("HYPE");
  // both rest, and show on their rows as yours
  let rows = await ladderRows();
  const chip = (px) => rows.find((r) => r.px === px)?.chip;
  assert.match(chip(buyPx) ?? "", /^BUY \$(99|100)$/);
  assert.match(chip(sellPx) ?? "", /^SELL \$(99|100)$/);
  assert.match(await cardNote(), /^(BUY|SELL) \$100 post-only @ [\d.]+ sent$/i);

  // a right click on a row cancels yours at that price
  await clearRequests();
  await contextMenu(buyPx);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/oneclick/cancel-level"), { what: "the cancel at a price" });
  assert.deepEqual((await requests("/api/oneclick/cancel-level"))[0].body, { coin: "HYPE", px: Number(buyPx) });
  await run(2);
  await inSync("HYPE");
  rows = await ladderRows();
  assert.equal(chip(buyPx), "", "no longer yours");
  assert.match(chip(sellPx) ?? "", /^SELL \$(99|100)$/, "the other is still there");
  // nothing of yours at a price: the core says so
  await contextMenu(copyPx);
  await page.waitFor(() => /Nothing canceled at/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the refusal" });

  // 1-click needs a size of at least $10
  await typeInto(() => document.querySelector('input[title^="size of every 1-click order"]'), "5");
  await clearRequests();
  await clickRow(buyPx);
  assert.equal((await requests("/api/oneclick/order")).length, 0);
  assert.match(await cardNote(), /^1-click size: min \$10 \(Hyperliquid minimum is \$10\)$/i);
  await typeInto(() => document.querySelector('input[title*="1-click"]'), "100");

  // stale data: the rows are veiled and a click sends nothing
  await post("/api/drill/reconnect", {});
  await run(2);
  await page.waitFor(() => Boolean(document.querySelector("[data-dom-ladder] .stale-veil")), { what: "the veil over the stale ladder" });
  await clearRequests();
  await clickRow(buyPx);
  assert.equal((await requests("/api/oneclick/order")).length, 0, "no order on frozen prices");
  assert.match(await cardNote(), /^stale data - 1-click blocked \(/i);
  await contextMenu(sellPx);
  assert.equal((await requests("/api/oneclick/cancel-level")).length, 0);
  assert.deepEqual(page.errors, []);
});

test("DOM: your own limit order is dragged to another price; a refusal leaves it where it was; an order an engine manages cannot be dragged", { skip }, async () => {
  await openLadder();
  await post("/api/oneclick/arm", { on: true });
  await inSync("HYPE");
  const edges = () => page.evaluate(() => { const m = window.__KERF_SANDBOX__.desk().byCoin.get("HYPE"); return { bid: m.bid, ask: m.ask, tick: m.tick, d: m.d }; });
  const { bid, ask, tick, d } = await edges();
  const fmt = (v) => v.toFixed(d);
  const from = fmt(bid - 3 * tick);
  const to = fmt(bid - 6 * tick);
  await post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number(from), usd: 100 });
  await run(2);
  await page.waitFor((px) => Boolean(document.querySelector(`[data-ladder-row="${px}"] [data-own-chip]`)), { args: [from], what: "the order on its row" });
  const oid = (await state()).orders.find((o) => o.coin === "HYPE" && !o.tpsl).oid;
  assert.ok(await page.evaluate((px) => document.querySelector(`[data-ladder-row="${px}"] [data-own-chip]`).className.includes("cursor-grab"), from), "the chip shows that it can be dragged");
  const point = (selector) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, selector);
  const chipAt = await point(`[data-ladder-row="${from}"] [data-own-chip]`);
  const target = await point(`[data-ladder-row="${to}"]`);

  // dropped on its own row, or off the rows: nothing is sent
  await clearRequests();
  await page.drag(chipAt.x, chipAt.y, chipAt.x, chipAt.y + 2, 3);
  await page.drag(chipAt.x, chipAt.y, chipAt.x, 5, 4);
  await frame();
  assert.equal((await requests("/api/orders/move")).length, 0);
  assert.equal(await page.evaluate(() => document.querySelector("[data-volume-note]").innerText.startsWith("move")), false, "the drag note is gone once it is over");

  // dropped on another row: the core moves it
  await page.drag(chipAt.x, chipAt.y, target.x, target.y, 8);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move"), { what: "the move" });
  const [move] = await requests("/api/orders/move");
  assert.deepEqual(move.body, { coin: "HYPE", kind: "limit", px: Number(to), oid });
  assert.equal(move.ok, true, move.error);
  await run(2);
  await inSync("HYPE");
  const orders = (await state()).orders.filter((o) => o.coin === "HYPE" && !o.tpsl);
  assert.equal(orders.length, 1);
  assert.equal(Number(orders[0].px), Number(to));
  const rows = await ladderRows();
  assert.equal(rows.find((r) => r.px === from)?.chip, "", "gone from the old row");
  assert.match(rows.find((r) => r.px === to)?.chip ?? "", /^BUY \$(99|100)$/, "on the new one");
  assert.match(await cardNote(), new RegExp(`^moved ${from.replace(".", "\\.")} -> ${to.replace(".", "\\.")}$`, "i"));

  // a price the core refuses (a buy that would cross): it stays where it was, and the reason is a toast
  const edgeNow = await edges();
  const crossing = fmt(edgeNow.ask + 2 * edgeNow.tick);
  const chipNow = await point(`[data-ladder-row="${to}"] [data-own-chip]`);
  const crossAt = await point(`[data-ladder-row="${crossing}"]`);
  await clearRequests();
  await page.drag(chipNow.x, chipNow.y, crossAt.x, crossAt.y, 8);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move"), { what: "the move that is refused" });
  assert.equal((await requests("/api/orders/move"))[0].ok, false);
  await page.waitFor(() => /not moved from .* to .*: .*a buy limit must stay below the last price/s.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the refusal toast" });
  await run(2);
  assert.equal(Number((await state()).orders.find((o) => o.coin === "HYPE" && !o.tpsl).px), Number(to));

  // an order of a Smart Maker: it shows, and it does not drag
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 200, offset_ticks: 4, max_chase_bps: 500 });
  await run(4);
  await inSync("HYPE");
  const engineOrder = (await state()).orders.find((o) => o.coin === "HYPE" && o.owner.startsWith("chase"));
  assert.ok(engineOrder && !engineOrder.movable, "the core does not offer to move an engine's order");
  const engineOrderPx = Number(engineOrder.px).toFixed(d);
  assert.ok(await page.evaluate((px) => !document.querySelector(`[data-ladder-row="${px}"] [data-own-chip]`).className.includes("cursor-grab"), engineOrderPx));
  const engineChip = await point(`[data-ladder-row="${engineOrderPx}"] [data-own-chip]`);
  await clearRequests();
  await page.drag(engineChip.x, engineChip.y, target.x, target.y + 30, 6);
  await frame();
  assert.equal((await requests("/api/orders/move")).length, 0);
  assert.deepEqual(page.errors, []);
});

test("DOM: Center puts the mid in the middle, Auto follows it, off it stays where it was, and the wheel moves the ladder", { skip }, async () => {
  await openLadder();
  await inSync("HYPE");
  const centre = async () => {
    const rows = await ladderRows();
    return Number(rows[(rows.length - 1) / 2].px);
  };
  const tick = await page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").tick);
  const mid = () => page.evaluate(() => { const m = window.__KERF_SANDBOX__.desk().byCoin.get("HYPE"); return (m.bid + m.ask) / 2; });
  const auto = () => page.evaluate(() => [...document.querySelectorAll("[data-dom-ladder] button")].find((b) => b.textContent.trim() === "Auto").getAttribute("aria-pressed"));
  assert.equal(await auto(), "true", "on by default");
  // the market moves 0.5% (hundreds of ticks): the ladder follows
  await jump("HYPE", 1.005);
  await run(20);
  await inSync("HYPE");
  assert.ok(Math.abs((await centre()) - (await mid())) <= 3 * tick + 1e-9, "centred on the new mid");
  assert.ok((await ladderRows()).some((r) => r.bid !== "" || r.ask !== ""), "with the book on it");

  // off: it stays; the book leaves the ladder
  await press("^Auto$", "[data-dom-ladder]");
  assert.equal(await auto(), "false");
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.domAuto")), "off", "remembered");
  const stays = await centre();
  await jump("HYPE", 0.99);
  await run(20);
  assert.equal(await centre(), stays);
  assert.ok((await ladderRows()).every((r) => r.bid === "" && r.ask === ""), "the book is off the ladder: its rows are empty, not drawn at the wrong price");
  // Center brings it back
  await press("^Center$", "[data-dom-ladder]");
  await run(1);
  await inSync("HYPE");
  assert.ok(Math.abs((await centre()) - (await mid())) <= 2 * tick + 1e-9);
  assert.ok((await ladderRows()).some((r) => r.bid !== ""));
  // the wheel moves it three ticks a notch and leaves Auto off
  const before = await centre();
  const box = await page.evaluate(() => { const r = document.querySelector("[data-ladder-row]").getBoundingClientRect(); return { x: r.left + 100, y: r.top + 40 }; });
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: 100 });
  await frame();
  assert.ok(Math.abs((await centre()) - (before - 3 * tick)) < tick / 100, `${before} then ${await centre()}`);
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: -100 });
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: -100 });
  await frame();
  assert.ok(Math.abs((await centre()) - (before + 3 * tick)) < tick / 100);
  assert.equal(await auto(), "false");
  // well away from the mid, then Auto on again: back to it
  for (let i = 0; i < 4; i += 1) await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: -100 });
  await frame();
  assert.ok(Math.abs((await centre()) - (await mid())) > 10 * tick, "the ladder is away from the mid");
  await press("^Auto$", "[data-dom-ladder]");
  await frame();
  assert.equal(await auto(), "true");
  assert.ok(Math.abs((await centre()) - (await mid())) <= 3 * tick + 1e-9, "following the mid again");
  assert.deepEqual(page.errors, []);
});

// the palette and the hotkey list

test("palette: Basket, Stress test, the bulk actions and Reverse are commands; Reverse has no key, so the hotkey list names none", { skip }, async () => {
  await positionsDesk();
  const ctrlK = async () => {
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
    await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
    await page.waitFor(() => Boolean(document.querySelector("[data-overlay] input")), { what: "the palette" });
  };
  const ask = async (query) => {
    // the pointer waits in a corner: a row that appears under it would take the selection (the rows follow the pointer), and this is the keyboard's walk
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 4 });
    await ctrlK();
    await typeInto(() => document.querySelector("[data-overlay] input"), query);
    return page.evaluate(() => [...document.querySelectorAll("[data-overlay] button[data-index]")].map((b) => (b.getAttribute("aria-selected") === "true" ? "›" : "") + b.innerText.replace(/\s+/g, " ").trim()));
  };
  const enter = async () => {
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await frame();
  };
  const activeTab = () => page.evaluate(() => [...document.querySelectorAll('[role="tablist"]:not([aria-label]) [role="tab"]')].find((t) => t.getAttribute("aria-selected") === "true").innerText.replace(/\s+/g, " ").trim());

  assert.match((await ask("basket"))[0], /^(?:›\s*)?Open the basket order\s+2 to 6 markets · one total$/);
  await enter();
  assert.match(await activeTab(), /^basket$/i);
  assert.match((await ask("stress"))[0], /^(?:›\s*)?Open the stress test\s+every mark moved by a percent$/);
  await enter();
  assert.match(await activeTab(), /^stress test$/i);
  assert.ok((await ask("reverse")).some((line) => /^(?:›\s*)?Reverse the position on HYPE\s+asks first unless 1-click is on$/.test(line)));
  await clearRequests();
  await enter();
  await page.waitFor(() => /^Reverse HYPE\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the reverse confirmation" });
  await press("^Cancel$", '[role="dialog"]');
  // their own words list the two shares alone, 25% first (the old word "trim" is a keyword of the four bulk closes: tests/commands.test.mjs)
  const bulk = await ask("of all");
  assert.ok(/Close 25% of all positions · asks first/.test(bulk[0]) && /Close 50% of all/.test(bulk[1]), bulk.slice(0, 3).join(" | "));
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  await enter();
  await page.waitFor(() => /^Close 50% of all\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the Close 50% of all confirmation" });
  await press("^Cancel$", '[role="dialog"]');
  assert.equal((await requests("/api/positions/bulk")).length + (await requests("/api/positions/reverse")).length, 0, "a command only asks");
  // no position on the market on screen: no Reverse command
  await post("/api/select", { coin: "BTC" });
  await run(2);
  assert.ok(!(await ask("reverse")).some((line) => /Reverse the position/.test(line)));
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  // the hotkey list
  await page.waitFor(() => !document.querySelector("[data-overlay] input"));
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "?", code: "Slash", modifiers: 8, windowsVirtualKeyCode: 191 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "?", code: "Slash", modifiers: 8, windowsVirtualKeyCode: 191 });
  await page.waitFor(() => /Hotkeys/.test(document.querySelector("[data-overlay]")?.innerText ?? ""), { what: "the hotkey list" });
  // Reverse Position has no default key (v1.1.4): the list names the keys that are bound, so it does not list it
  assert.doesNotMatch(await page.evaluate(() => document.querySelector("[data-overlay]").innerText.replace(/\s+/g, " ")), /Reverse the position on the current market/);
  assert.deepEqual(page.errors, []);
});

// layout

/** Runs in the page: a dialog fits the window, its controls do not lie on each other and no label is cut off. */
function dialogDefects() {
  const out = [];
  const dialog = document.querySelector('[role="dialog"]');
  if (!dialog) return ["no dialog on screen"];
  const r = dialog.getBoundingClientRect();
  if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) out.push(`the dialog reaches past the window (${Math.round(r.left)}, ${Math.round(r.top)}, ${Math.round(r.right)}, ${Math.round(r.bottom)})`);
  const controls = [...dialog.querySelectorAll("button, input")].filter((el) => el.offsetParent !== null);
  for (const [i, a] of controls.entries()) {
    for (const b of controls.slice(i + 1)) {
      const x = a.getBoundingClientRect();
      const y = b.getBoundingClientRect();
      if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1.5 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1.5) out.push(`"${a.textContent || a.value}" lies on "${b.textContent || b.value}"`);
    }
  }
  for (const el of dialog.querySelectorAll("*")) {
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
    if (own && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === "visible") out.push(`"${el.textContent.trim().slice(0, 30)}" runs out of its box`);
  }
  return out;
}

test("layout: the positions table, the basket, the stress test, the DOM ladder and the dialogs hold at 1920x1080, 1536x864 and 1280x720", { skip }, async () => {
  await positionsDesk();
  // $480k of BTC for a liquidation in the stress test, a pair, one-click orders for the ladder, a basket answered
  await openPosition("BTC", true, 240_000);
  await openPosition("BTC", true, 240_000);
  await post("/api/oneclick/arm", { on: true });
  const m = await page.evaluate(() => { const x = window.__KERF_SANDBOX__.desk().byCoin.get("HYPE"); return { bid: x.bid, tick: x.tick, d: x.d }; });
  await post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((m.bid - 3 * m.tick).toFixed(m.d)), usd: 100 });
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 200, offset_ticks: 4, max_chase_bps: 500 });
  await page.evaluate(() => window.__KERF_SANDBOX__.run(8));
  const defects = [];
  // a click scrolls what it clicks into view: the page is looked at from the top and the left of every box
  const probe = async (where) => {
    await page.evaluate(() => document.querySelectorAll(".overflow-auto, .overflow-y-auto, .overflow-x-auto").forEach((box) => { box.scrollTop = 0; box.scrollLeft = 0; }));
    await frame();
    for (const defect of await page.evaluate(probeLayout)) defects.push(`${where}: ${defect}`);
    const seen = await page.evaluate(scanScreen);
    for (const line of [...seen.bad, ...seen.loose.map((l) => `not tabular ${l}`)]) defects.push(`${where}: ${line}`);
  };
  const dialogProbe = async (where) => {
    await frame();
    for (const defect of await page.evaluate(dialogDefects)) defects.push(`${where}: ${defect}`);
  };
  const closeDialog = async () => {
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0);
  };
  let basketFilled = false;
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    const at = `${width}x${height}`;
    await run(1);
    // the order book card: BOOK, then the ladder with a chip of yours
    await press("^DOM$");
    await run(4);
    await probe(`${at} · DOM ladder`);
    // the note on when the volume recording began is read whole while the trade count has three digits
    const cut = await page.evaluate(() => {
      const note = document.querySelector("[data-volume-note]");
      return note.scrollWidth > note.clientWidth + 1 ? note.innerText : "";
    });
    if (cut) defects.push(`${at} · DOM ladder: the volume note is cut off: "${cut}"`);
    await press("^Book$");
    await probe(`${at} · BOOK`);
    // the positions table with its one set of controls, and with the More popover open with the +IOC fallback of Chase Exit on (its threshold field in the popover)
    await bottomTab("Positions");
    await probe(`${at} · positions`);
    await page.click(() => document.querySelector("section.panel tbody [data-more]"));
    await page.waitFor(() => document.querySelector("[data-more-menu]") !== null, { what: "the popover" });
    await page.evaluate(() => document.querySelector("[data-more-menu] [data-chase-fallback]").click());
    await run(1);
    // the popover is a layer over the page: the layout probe looks at the page under it, so it is closed first (+IOC stays on)
    await page.click(() => document.querySelector("section.panel tbody [data-more]"));
    await probe(`${at} · positions, +IOC on`);
    await page.click(() => document.querySelector("section.panel tbody [data-more]"));
    await page.waitFor(() => document.querySelector("[data-more-menu] [data-chase-fallback]") !== null, { what: "the popover again" });
    await page.evaluate(() => document.querySelector("[data-more-menu] [data-chase-fallback]").click());
    await page.click(() => document.querySelector("section.panel tbody [data-more]"));
    // the tabs of the bottom panel
    await bottomTab("Basket");
    if (!basketFilled) {
      for (let i = 0; i < 4; i += 1) await press("^\\+ Market$", "[data-basket]");
      for (const [i, coin] of ["HYPE", "ETH", "BTC", "SOL", "xyz:NVDA", "PURR/USDC"].entries()) await typeByLabel(`Market ${i + 1}`, coin);
      await typeBasketField("TOTAL", "1800");
      await press("^Send basket$", "[data-basket]");
      await page.waitFor(() => Boolean(document.querySelector("[data-basket-result]")), { what: "the answer of the basket" }).catch(() => {});
      basketFilled = true;
    }
    await probe(`${at} · basket`);
    await bottomTab("Stress test");
    await typeInto(() => document.querySelector('[aria-label="Stress test moves in percent"]'), "-5, -10, -30, -60, 15");
    await press("^Run$", "[data-stress]");
    await page.waitFor(() => document.querySelectorAll("[data-stress] tbody tr").length === 5);
    await probe(`${at} · stress test`);
    // the dialogs
    await bottomTab("Positions");
    // the toasts of the reverses above stand over the bottom right of a small window, where the Trim buttons are: a click on one lets it go
    await page.evaluate(() => document.querySelectorAll('[role="status"] > div').forEach((toast) => toast.click()));
    await frame();
    await press("^Close 50% of all$");
    await page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1);
    await dialogProbe(`${at} · bulk confirmation`);
    await closeDialog();
    await clickInRow("HYPE", "^Reverse$").catch(() => {});
    if ((await dialogs()).length === 1) {
      await dialogProbe(`${at} · reverse confirmation`);
      await closeDialog();
    }
  }
  assert.deepEqual(defects, [], `${defects.length} defects:\n${defects.join("\n")}`);
  assert.deepEqual(page.errors, []);
});
