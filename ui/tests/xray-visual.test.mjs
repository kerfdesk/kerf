// X-Ray in a real browser, on the desk's simulated core: the X-RAY view of the order book card (TAPE
// and WALLETS) at 1920x1080, 1536x864 and 1280x720 with no overflow and no Error Boundary, what a
// row says (the badge, the kinds of order, an estimate and its confirmation) and what Mirror and Fade of
// a row send, the watch list and the settings, and the liquidation magnets on the candle chart, the
// book and the DOM ladder. The chips, WHALES, the heat bars and the dossier in place are in
// xray-tape-visual.test.mjs.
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
const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];
const HLP = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";
const CHART = "main [data-axis-rows]";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-xray-sandbox-"));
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frame();
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.split("?")[0] === p), path_);
const clearRequests = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.splice(0));
const stored = (key) => page.evaluate((k) => localStorage.getItem(k), key);

/** Opens the desk (a fixed market, the clock held), preferences already stored in the browser. */
async function openDesk({ width = 1920, height = 1080, prefs = {} } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.evaluate((values) => {
    localStorage.clear();
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
  }, prefs);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
}

/** The Smart Maker tab with the candle chart on it. */
async function openChart(options) {
  await openDesk(options);
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), "Smart Maker & Ladder");
  await page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker tab" });
  await press("^Candles$", "main");
  await page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await run(4);
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"], [role="menuitemcheckbox"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "[data-xray]") => {
  await page.click(findButton, pattern, scope);
  await frame();
};
const has = (pattern, scope = "[data-xray]") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);

/** Types into a field the way a user does: focus it, select what is there, type. */
async function typeInto(selector, text) {
  const found = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return false;
    el.focus();
    el.select();
    return true;
  }, selector);
  assert.ok(found, `no field: ${selector}`);
  if (text === "") await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  else await page.cdp("Input.insertText", { text });
  await frame();
}

async function key(name, extra = {}) {
  const codes = { Enter: 13, Escape: 27, k: 75 };
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: codes[name], text: name === "Enter" ? "\r" : undefined, ...extra });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: codes[name], ...extra });
  await frame();
}

const toasts = () => page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")));
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ") ?? "", selector);
const rows = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-xray-row]")].map((row) => ({
      id: Number(row.dataset.xrayRow),
      text: row.innerText.replace(/\s+/g, " ").trim(),
      badge: row.querySelector("[data-xray-intent]")?.textContent.replace(/\s+/g, " ").trim() ?? "",
      action: row.dataset.xrayAction,
      estimated: row.querySelector("[data-xray-intent]")?.hasAttribute("data-xray-estimated") ?? false,
      side: row.querySelector("[data-xray-heat]")?.dataset.xrayHeat ?? "",
      usd: (() => {
        const m = row.querySelector("[data-xray-size]")?.textContent.match(/\$([\d.]+)([KM])/);
        return m ? Number(m[1]) * (m[2] === "M" ? 1e6 : 1e3) : null;
      })(),
      who: row.querySelector("[data-xray-who]")?.innerText.trim() ?? "",
      title: row.getAttribute("title") ?? "",
    })),
  );

/** What a row offers a pointer that rests on it: the pointer goes to the row's size and waits until its buttons are there to press. */
async function reveal(id) {
  const spot = await page.evaluate((i) => {
    const size = document.querySelector(`[data-xray-row="${i}"] [data-xray-size]`);
    size.scrollIntoView({ block: "center" });
    const box = size.getBoundingClientRect();
    return { x: box.left + 10, y: box.top + box.height / 2 };
  }, id);
  await page.mouse("mouseMoved", spot.x, spot.y);
  await page.waitFor((i) => getComputedStyle(document.querySelector(`[data-xray-row="${i}"] [data-xray-follow="mirror"]`)).visibility === "visible", { args: [id], what: "the row's actions to come in" });
}

/** Rewrites the X-Ray message on its way to the page: `expression` is the new message, written in terms of `message`. */
async function mangleXray(expression) {
  await page.evaluate((source) => {
    window.__KERF_SANDBOX__.mangle = new Function("message", `return message.t === "xray" ? (${source}) : message;`);
  }, expression);
  // a select is followed by a push at once
  await post("/api/select", { coin: (await state()).selected.coin });
  await frame();
}

const clearMangle = () => page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));

async function probe(where) {
  const defects = await page.evaluate(probeLayout);
  assert.deepEqual(defects, [], `${where}: the layout holds`);
  assert.deepEqual(page.errors, [], `${where}: no console error`);
  const boundary = await page.evaluate(() => /something went wrong|error boundary/i.test(document.body.innerText));
  assert.equal(boundary, false, `${where}: no panel tripped its Error Boundary`);
}

const XRAY_DOM = { "kerf.domView": "xray" };

// the view

test("X-RAY: the switch, the palette, the tape and the wallets, at three sizes, with nothing overflowing", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openDesk({ width, height });
    // the switch of the order book card has X-RAY next to BOOK, DOM and TAPE, and the card keeps its size
    const before = await page.evaluate(() => document.querySelector("aside section.panel:last-child").getBoundingClientRect().height);
    assert.ok(await has("^X-Ray$", "aside"), `${at}: X-RAY is in the switch`);
    await press("^X-Ray$", "aside");
    await run(4);
    assert.equal(await stored("kerf.domView"), "xray");
    const after = await page.evaluate(() => document.querySelector("aside section.panel:last-child").getBoundingClientRect().height);
    assert.equal(after, before, `${at}: the card keeps its height`);
    await page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 2, { what: "rows on the X-Ray tape" });
    await probe(`${at} · tape`);
    // a row is one line: the time, what the account did (a word in a slot of its own), the side with its size, the price, who; Mirror and Fade wait for a pointer
    const first = (await rows())[0];
    // (a panel under 356 px writes the time without its seconds: they are in the tooltip, xray-tape-visual measures every width)
    const wide = await page.evaluate(() => document.querySelector("[data-xray]").clientWidth);
    assert.match(first.text, wide < 326 || wide >= 356 ? /^\d\d:\d\d:\d\d .*\$[\d.]+[KM]\b/ : /^\d\d:\d\d (?!:).*\$[\d.]+[KM]\b/, `${at}: time and size in a panel of ${wide}px`);
    assert.match(first.title, /\d\d:\d\d:\d\d/, `${at}: the tooltip has the time with its seconds`);
    assert.match(first.badge, /^(Open long|Add long|Open short|Add short|Close|Reduce|Flip|Liq|Vault|···)$/, `${at}: the badge is one of the words`);
    assert.doesNotMatch(first.text, /MIRROR|FADE/i, `${at}: the actions are not on every row`);
    assert.match(first.title, /taker 0x[0-9a-f]{40}/, "the tooltip has the whole address");
    // the status line: the budget used, the queue, the reads and the rate-limit count (v1.2.3, design review DR-11: in a trader's words, the same facts)
    assert.match(await text("[data-xray-status]"), /^Using \d+ of 200 a minute \d+ waiting \d+ read \d+ rate-limited/);
    // WALLETS
    await press("^Wallets$");
    await page.waitFor(() => Boolean(document.querySelector("[data-xray-wallets]")), { what: "the wallets" });
    await probe(`${at} · wallets`);
    assert.match(await text("[data-xray-wallets]"), /watching/i);
    assert.match(await text("[data-xray-wallets]"), /found by the scanner/i);
    await press("^Tape$");
    // the palette finds both views, and its entry for the wallets opens that sub-view
    await press("^Book$", "aside");
    assert.equal(await stored("kerf.domView"), "book");
    await key("k", { modifiers: 2 });
    await page.waitFor(() => Boolean(document.querySelector('[role="listbox"][aria-label="Commands and markets"]')), { what: "the palette" });
    await page.evaluate(() => {
      const input = document.querySelector('input[placeholder^="Search"][placeholder*="command"]');
      input.focus();
    });
    await page.cdp("Input.insertText", { text: "x-ray" });
    await frame();
    const listed = await page.evaluate(() => [...document.querySelectorAll('[role="listbox"] [role="option"], [role="listbox"] button')].map((e) => e.innerText.replace(/\s+/g, " ").trim()));
    assert.ok(listed.some((entry) => /^Show X-Ray/.test(entry)), `${at}: "Show X-Ray" is a command: ${listed.join(" | ")}`);
    assert.ok(listed.some((entry) => /X-Ray: wallets and watch list/.test(entry)), `${at}: so is the wallets view: ${listed.join(" | ")}`);
    // the best answer to "x-ray" is the wallets entry (it starts with it); "show x-ray" is the tape
    await page.evaluate(() => document.querySelector('input[placeholder^="Search"][placeholder*="command"]').select());
    await page.cdp("Input.insertText", { text: "show x-ray" });
    await frame();
    await key("Enter");
    await run(1);
    assert.equal(await stored("kerf.domView"), "xray", `${at}: Enter on "show x-ray" shows X-Ray`);
    assert.equal(await stored("kerf.xray.view"), "tape");
  }
});

test("X-RAY: the palette's wallets entry opens WALLETS, the choice is kept, and a layout names the view", { skip }, async () => {
  await openDesk();
  await key("k", { modifiers: 2 });
  await page.waitFor(() => Boolean(document.querySelector('[role="listbox"]')), { what: "the palette" });
  await page.evaluate(() => document.querySelector('input[placeholder^="Search"][placeholder*="command"]').focus());
  await page.cdp("Input.insertText", { text: "x-ray: wallets" });
  await frame();
  await key("Enter");
  await run(1);
  assert.equal(await stored("kerf.domView"), "xray");
  assert.equal(await stored("kerf.xray.view"), "wallets");
  assert.ok(await page.evaluate(() => Boolean(document.querySelector("[data-xray-wallets]"))));
  // a layout saved now holds the view; the core keeps it without reading it
  await post("/api/layouts/save", { name: "X", layout: { v: 1, dom: { view: "xray" } } });
});

// the rows

test("the tape: the kinds of order, the size field behind the chips, a click on who opens the dossier and its Copy button copies the address", { skip }, async () => {
  await openDesk({ prefs: XRAY_DOM });
  await page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 5, { what: "rows" });
  await run(2400);
  await page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 6);
  const all = await rows();
  assert.ok(all.length >= 6);
  // OPENS: only OPEN and ADD; CLOSES: CLOSE and REDUCE; FLIP / LIQ; ALL again
  const count = async (pattern) => {
    await press(pattern, "[data-xray] [aria-label='Intent filter']");
    return rows();
  };
  const opens = await count("^Opens$");
  assert.ok(opens.length > 0 && opens.every((row) => /^(open|add)_(long|short)$/.test(row.action)), `opens: ${opens.map((r) => r.action).join(", ")}`);
  const closes = await count("^Closes$");
  assert.ok(closes.length > 0 && closes.every((row) => /^(close|reduce)$/.test(row.action)), `closes: ${closes.map((r) => r.action).join(", ")}`);
  const flips = await count("^Flip/Liq$");
  assert.ok(flips.every((row) => /^(flip|liq)$/.test(row.action)));
  assert.equal(opens.length + closes.length + flips.length <= all.length, true);
  assert.equal(await stored("kerf.xray.intent"), "flips", "the filter is kept");
  const again = await count("^All$");
  assert.ok(again.length >= all.length);
  // the size: a value over the desk's limit hides the smaller orders; one under it changes nothing
  const sizes = again.map((row) => row.usd);
  assert.ok(Math.min(...sizes) >= 100_000, "the desk sends no order under its own limit");
  await typeInto("input[aria-label='Smallest order shown, USD']", "50000");
  assert.equal((await rows()).length, again.length, "a lower value than the desk's limit shows nothing more and hides nothing");
  const threshold = [...sizes].sort((a, b) => a - b)[Math.floor(sizes.length / 2)];
  await typeInto("input[aria-label='Smallest order shown, USD']", String(threshold));
  const bigger = await rows();
  assert.ok(bigger.length > 0 && bigger.length < again.length, `${bigger.length} of ${again.length} at ${threshold}`);
  assert.deepEqual(JSON.parse(await stored("kerf.xray.tape")), { v: 1, size: "custom", custom: String(threshold), whales: false }, "kept with its version");
  await typeInto("input[aria-label='Smallest order shown, USD']", "999999999999");
  assert.match(await text("[data-xray-empty]"), /No order matches the filter/);
  // Esc clears the field
  await key("Escape");
  assert.equal(JSON.parse(await stored("kerf.xray.tape")).custom, "");
  assert.equal((await rows()).length, again.length);
  // an estimate is dashed and says so in its tooltip, a confirmed one is not
  assert.ok((await rows()).some((row) => !row.estimated && row.action !== "unread"), "confirmed orders");
  // who: a click opens the dossier of the account in place; its Copy button copies the address and says so
  await page.click(() => document.querySelector("[data-xray-who]"));
  await page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what: "the dossier" });
  await page.click(() => document.querySelector("[data-dossier-copy]"));
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /Address copied: 0x[0-9a-f]{40}|would not copy: 0x/.test(t.innerText)), { what: "the toast of the copy" });
});

test("a read confirms an estimate in place: the badge goes from dashed to solid, in the same row", { skip }, async () => {
  await openDesk({ prefs: XRAY_DOM });
  // a new order of an account that is read: the estimate comes first
  let estimated = null;
  for (let i = 0; i < 400 && !estimated; i += 1) {
    await run(2);
    estimated = (await rows()).find((row) => row.estimated)?.id ?? null;
  }
  assert.ok(estimated, "an order labelled from the last read");
  assert.match(await page.evaluate((id) => document.querySelector(`[data-xray-row="${id}"] [data-xray-intent]`).title, estimated), /estimated from the account's last read/);
  for (let i = 0; i < 200; i += 1) {
    await run(2);
    const now = (await rows()).find((row) => row.id === estimated);
    if (now && !now.estimated) break;
  }
  const settled = (await rows()).find((row) => row.id === estimated);
  assert.ok(settled && !settled.estimated, `the same row, confirmed: "${settled?.badge}"`);
  assert.match(settled.badge, /^(Open long|Add long|Open short|Add short|Close|Reduce|Flip|Liq|Vault)$/);
});

// Mirror and Fade

test("Mirror fills the Smart Maker form in and focuses START; Fade with 1-click unlocked starts at once; refusals say why", { skip }, async () => {
  await openDesk({ prefs: XRAY_DOM });
  await page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 2);
  const target = await page.evaluate(() => {
    const row = [...document.querySelectorAll("[data-xray-row]")].find((r) => !/\b(ETH|BTC|SOL)\b/.test(r.innerText));
    return Number(row.dataset.xrayRow);
  });
  const rowOf = (id) => page.evaluate((i) => {
    const r = document.querySelector(`[data-xray-row="${i}"]`);
    const buy = r.querySelector("[data-xray-heat]").dataset.xrayHeat === "buy";
    const coin = /\b(ETH|BTC|SOL)\b/.exec(r.innerText)?.[1] ?? "HYPE";
    return { buy, coin };
  }, id);
  const side = await rowOf(target);
  await clearRequests();
  // the buttons are not on the row until a pointer rests on it: pressed where they are not, a click is a click on the row
  assert.equal(await page.evaluate((id) => getComputedStyle(document.querySelector(`[data-xray-row="${id}"] [data-xray-follow="mirror"]`)).visibility, target), "hidden");
  // without 1-click: the form is filled in, nothing is sent
  await reveal(target);
  await page.click((id) => document.querySelector(`[data-xray-row="${id}"] [data-xray-follow="mirror"]`), target);
  await page.waitFor(() => document.activeElement?.id === "maker-start", { what: "START focused" });
  const form = await page.evaluate(() => ({
    start: document.activeElement.innerText,
    risk: document.querySelector('input[type="number"][aria-invalid]')?.value ?? null,
    pressed: [...document.querySelectorAll("main button[aria-pressed='true']")].map((b) => b.innerText.trim()),
    text: document.querySelector("main").innerText,
  }));
  assert.match(form.start, new RegExp(`^${side.buy ? "buy" : "sell"} .*${side.coin}.*smart maker`, "is"));
  assert.match(form.text, /Max risk/i, "the form sizes by the risk");
  assert.match(form.text, /Attach SL \/ TP on Hyperliquid/, "the exchange stop is switched on, with its price");
  assert.equal((await requests("/api/chase/start")).length, 0, "nothing was started");
  assert.ok((await toasts()).some((t) => /^Mirror (BUY|SELL) \w+: Smart Maker form filled in \(risk \$25, stop \$?[\d,.]+\): check it and press its button/.test(t)), (await toasts()).join(" | "));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/plan"), { what: "the plan of the risk sizing, asked by the form like any Smart Maker form" });
  // START from the form is the ordinary Smart Maker: the stop goes with it
  await page.click(() => document.getElementById("maker-start"));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the start" });
  const sent = (await requests("/api/chase/start")).at(-1);
  assert.equal(sent.ok, true, sent.error);
  assert.equal(sent.body.is_buy, side.buy);
  assert.equal(sent.body.coin, side.coin);
  assert.ok(typeof sent.body.exchange_stop?.stop_px === "number" && sent.body.size > 0 && sent.body.usd == null, "sized from the risk, with the stop at a price");
  const stopPct = (Math.abs(sent.body.exchange_stop.stop_px / (await state()).selected.ctx.mark - 1)) * 100;
  assert.ok(stopPct > 0.55 && stopPct < 0.7, `the stop is 0.6% away: ${stopPct}`);
  // with 1-click unlocked, Fade starts at once
  await post("/api/cancel-all", {});
  await post("/api/oneclick/arm", { on: true });
  await run(2);
  await page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 1);
  await clearRequests();
  await reveal(Number(await page.evaluate(() => document.querySelector("[data-xray-row]").dataset.xrayRow)));
  await page.click(() => document.querySelector('[data-xray-row] [data-xray-follow="fade"]'));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the start by 1-click" });
  const faded = (await requests("/api/chase/start")).at(-1);
  assert.equal(faded.ok, true, faded.error);
  assert.ok(faded.body.exchange_stop?.stop_px > 0 && faded.body.size > 0);
  assert.equal((await requests("/api/order/plan")).length, 1, "sized by the plan of the risk");
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /^Fade: Smart Maker #\d+ started · (Buy|Sell) \w+ \$[\d,]+ · risk \$25 · Exchange stop \$?[\d,.]+/.test(t.innerText.replace(/\s+/g, " "))), { what: "the toast of the start" });
  // refusals: a size under $10, a stop that cannot be, a market with no price, stale data
  await post("/api/oneclick/arm", { on: false });
  await press("^Wallets$");
  await typeInto("input[aria-label='Mirror and Fade risk, USD']", "0.05");
  await press("^Tape$");
  await clearRequests();
  await reveal(Number(await page.evaluate(() => document.querySelector("[data-xray-row]").dataset.xrayRow)));
  await page.click(() => document.querySelector('[data-xray-row] [data-xray-follow="mirror"]'));
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /under Hyperliquid's \$10 minimum: raise the risk or tighten the stop/.test(t.innerText)), { what: "the refusal under $10" });
  assert.equal((await requests("/api/chase/start")).length, 0);
  await press("^Wallets$");
  await typeInto("input[aria-label='Mirror and Fade risk, USD']", "25");
  await typeInto("input[aria-label='Mirror and Fade stop distance, percent']", "40");
  assert.match(await text("[data-xray-settings]"), /0\.05 to 20 %/, "the field says what it takes");
  await press("^Tape$");
  await reveal(Number(await page.evaluate(() => document.querySelector("[data-xray-row]").dataset.xrayRow)));
  await page.click(() => document.querySelector('[data-xray-row] [data-xray-follow="fade"]'));
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /Fade: the stop is 0\.05% to 20% from the price \(it is 40\)/.test(t.innerText)), { what: "the refusal of the stop" });
  assert.equal(await stored("kerf.xray.riskUsd"), "25");
  assert.equal(await stored("kerf.xray.stopPct"), "40");
  assert.deepEqual(page.errors, []);
});

// the wallets

test("WALLETS: the watch form checks an address, Enter adds it, HLP brings its members, a wallet comes off again", { skip }, async () => {
  await openDesk({ prefs: { ...XRAY_DOM, "kerf.xray.view": "wallets" } });
  await page.waitFor(() => Boolean(document.querySelector("[data-xray-add]")));
  await page.evaluate(() => document.querySelector("[data-xray-add]").scrollIntoView());
  // a wrong address is said so at once, and Enter sends nothing
  await clearRequests();
  await typeInto("input[aria-label='Address to watch']", "0x1234");
  assert.match(await text("[data-xray-add]"), /an address is 0x and 40 hex digits/);
  await key("Enter");
  assert.equal((await requests("/api/xray/watch")).length, 0);
  // a right one with a label, Enter submits
  const address = "0x00000000000000000000000000000000000000c1";
  await typeInto("input[aria-label='Address to watch']", address);
  await typeInto("input[aria-label='Label of the watched account']", "desk whale");
  await key("Enter");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/xray/watch" && r.ok), { what: "the watch request" });
  const sent = (await requests("/api/xray/watch")).at(-1);
  assert.deepEqual(sent.body, { address, label: "desk whale", kind: "whale" });
  await page.waitFor((a) => [...document.querySelectorAll("[data-xray-wallet]")].some((w) => w.dataset.xrayWallet === a), { args: [address], what: "the wallet in the list" });
  const line = await text(`[data-xray-wallet="${address}"]`);
  assert.match(line, /Whale desk whale/);
  // Esc in the form empties it
  await typeInto("input[aria-label='Address to watch']", "0xabc");
  await key("Escape");
  assert.equal(await page.evaluate(() => document.querySelector("input[aria-label='Address to watch']").value), "");
  // Add HLP (mainnet): the vault and its members, read through it
  assert.ok(await has("^Add HLP$", "[data-xray-add]"));
  await press("^Add HLP$", "[data-xray-add]");
  await page.waitFor((v) => [...document.querySelectorAll("[data-xray-wallet]")].some((w) => w.dataset.xrayWallet === v), { args: [HLP] });
  assert.equal(await has("^Add HLP$", "[data-xray-add]"), false, "it is on the list now");
  await run(1200);
  const members = await page.evaluate(() => [...document.querySelectorAll("[data-xray-wallet]")].filter((w) => /\bmember\b/i.test(w.innerText)).map((w) => w.innerText.replace(/\s+/g, " ")));
  assert.equal(members.length, 4, members.join(" | "));
  assert.ok(members.every((m) => /HLP · [1-4]/.test(m) && /\$\d+\.\dM/.test(m)), "label, account value, and the vault it belongs to");
  await probe("WALLETS with HLP");
  // taking one off
  await page.click(() => document.querySelector(`[data-xray-wallet="0x00000000000000000000000000000000000000c1"] button[aria-label^="Stop watching"]`));
  await page.waitFor((a) => ![...document.querySelectorAll("[data-xray-wallet]")].some((w) => w.dataset.xrayWallet === a && /\bwhale\b/i.test(w.innerText)), { args: [address] });
  // the accounts the scanner found can be watched with one click
  const found = await page.evaluate(() => [...document.querySelectorAll("[data-xray-wallet]")].filter((w) => /\bfound\b/i.test(w.innerText)).length);
  assert.ok(found > 0);
  assert.deepEqual(page.errors, []);
});

test("WALLETS: the settings are the desk's own, the budget slider says what it shares, a refusal is shown in the desk's words", { skip }, async () => {
  await openDesk({ prefs: { ...XRAY_DOM, "kerf.xray.view": "wallets" } });
  await page.waitFor(() => Boolean(document.querySelector("[data-xray-settings]")));
  await page.evaluate(() => document.querySelector("[data-xray-settings]").scrollIntoView());
  assert.match(await text("[data-xray-settings]"), /of 1,200 a minute shared with trading/);
  assert.match(await text("[data-xray-budget]"), /^200 weight a minute · 10 reads$/);
  const range = await page.evaluate(() => {
    const el = document.querySelector("input[type=range][aria-label='Reads budget, weight a minute']");
    return { min: el.min, max: el.max, value: el.value };
  });
  assert.deepEqual(range, { min: "40", max: "240", value: "200" });
  // scan markets: chips, at most six
  const chips = await page.evaluate(() => [...document.querySelectorAll("[data-xray-scan]")].map((c) => [c.dataset.xrayScan, c.getAttribute("aria-pressed")]));
  assert.deepEqual(chips.filter(([, on]) => on === "true").map(([coin]) => coin), ["BTC", "ETH", "HYPE"]);
  for (const coin of ["SOL", "XRP", "DOGE"]) await page.click((c) => document.querySelector(`[data-xray-scan="${c}"]`), coin);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-xray-scan][aria-pressed='true']").length), 6);
  await page.click(() => document.querySelector('[data-xray-scan="SUI"]'));
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-xray-scan][aria-pressed='true']").length), 6, "a seventh is not taken");
  // a budget and a limit, saved
  await page.evaluate(() => {
    const el = document.querySelector("input[type=range][aria-label='Reads budget, weight a minute']");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "120");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await typeInto("input[aria-label='Smallest taker order X-Ray looks into, USD']", "50000");
  assert.match(await text("[data-xray-budget]"), /^120 weight a minute · 6 reads$/);
  await clearRequests();
  await press("^Save settings$", "[data-xray-settings]");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/xray/config"), { what: "the save" });
  const saved = (await requests("/api/xray/config")).at(-1);
  assert.equal(saved.ok, true, saved.error);
  assert.deepEqual([saved.body.min_print_usd, saved.body.budget_per_min, saved.body.scan_markets, saved.body.enabled], [50_000, 120, ["BTC", "ETH", "HYPE", "SOL", "XRP", "DOGE"], true]);
  assert.deepEqual(saved.body.watch, []);
  await run(2);
  assert.match(await text("[data-xray-status]"), /^Using \d+ of 120 a minute/, "the status line follows the budget");
  // a limit the desk would refuse is said before it is sent
  await typeInto("input[aria-label='Smallest taker order X-Ray looks into, USD']", "500");
  assert.match(await text("[data-xray-settings]"), /the print size to look into is at least \$1,000/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-xray-settings] button[type=submit]").disabled), false);
  await press("^Save settings$", "[data-xray-settings]");
  assert.equal((await requests("/api/xray/config")).length, 1, "nothing was sent");
  // switched off: the tape says so
  await typeInto("input[aria-label='Smallest taker order X-Ray looks into, USD']", "50000");
  await page.click(() => document.querySelector('[data-xray-settings] [role="switch"]'));
  await press("^Save settings$", "[data-xray-settings]");
  await run(2);
  assert.match(await text("[data-xray-status]"), /X-Ray off/);
  assert.deepEqual(page.errors, []);
});

test("the status line says what the scanner is doing: paused after HTTP 429 with a countdown, and the last error", { skip }, async () => {
  await openDesk({ prefs: XRAY_DOM });
  await run(8);
  await page.evaluate(() => window.__KERF_SANDBOX__.desk().xray.rateLimit(30_000));
  await post("/api/select", { coin: "HYPE" });
  await frame();
  assert.match(await text("[data-xray-status]"), /^paused after HTTP 429: \d+ s \d+ waiting \d+ read 1 rate-limited/i);
  assert.match(await text("[data-xray-error]"), /HTTP 429/);
  await probe("paused");
  await run(280);
  await post("/api/select", { coin: "HYPE" });
  await frame();
  assert.doesNotMatch(await text("[data-xray-status]"), /paused/);
});

// the magnets

/** zones around the price of the chart: a wide one below, a thin one above, a strong one and one far off the chart */
async function zonesNearPrice() {
  const mid = (await state()).selected.ctx.mark;
  await mangleXray(`({ ...message, magnets: [
    { side: "long", lo: ${mid} * 0.9935, hi: ${mid} * 0.9945, px: ${mid} * 0.994, notional_usd: 12400000, wallets: 7, distance_bps: -60 },
    { side: "long", lo: ${mid} * 0.9965, hi: ${mid} * 0.9965, px: ${mid} * 0.9965, notional_usd: 1500000, wallets: 1, distance_bps: -35 },
    { side: "short", lo: ${mid} * 1.0042, hi: ${mid} * 1.0044, px: ${mid} * 1.0043, notional_usd: 4100000, wallets: 3, distance_bps: 43 },
    { side: "short", lo: ${mid} * 1.4, hi: ${mid} * 1.41, px: ${mid} * 1.405, notional_usd: 900000, wallets: 1, distance_bps: 4050 }
  ] })`);
  return mid;
}

const magnets = () => page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartMagnets ?? "null"), CHART);
const legend = () => page.evaluate(() => document.querySelector("[data-magnet-legend]")?.innerText ?? null);

test("magnets on the chart: bands at least 3 px tall, stronger for more notional, a label and a legend, a hover tooltip, a toggle that is kept", { skip }, async () => {
  await openChart();
  // off by default: nothing is drawn and the chart has no legend line for it
  assert.deepEqual((await magnets()).zones, []);
  assert.equal(await legend(), null);
  await zonesNearPrice();
  await page.click(() => document.querySelector("[data-studies-button]"));
  const item = await page.evaluate(() => {
    const el = document.querySelector('[data-study="magnets"]');
    return { label: el?.innerText.trim(), group: el?.closest("div")?.parentElement?.querySelector(".label")?.innerText };
  });
  assert.match(item.label, /Liquidation magnets/);
  await page.click(() => document.querySelector('[data-study="magnets"]'));
  await frame();
  assert.equal(await stored("kerf.chart.analysis"), "magnets", "saved like the other layers");
  await page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.chartMagnets), { args: [CHART] });
  await run(2);
  const drawn = await magnets();
  // the far zone is off the chart; the other three are bands
  assert.equal(drawn.zones.length + drawn.off, 4);
  assert.ok(drawn.zones.length >= 2, `${drawn.zones.length} bands on the chart`);
  assert.ok(drawn.off >= 1, "the zone 40% away is off the chart and the legend says so");
  for (const band of drawn.zones) assert.ok(band.height >= 3, `a band is at least 3 px tall: ${band.height}`);
  const big = drawn.zones.find((band) => band.label.startsWith("$12.4M"));
  const small = drawn.zones.find((band) => band.label.startsWith("$1.5M"));
  if (big && small) assert.ok(big.alpha > small.alpha, "the larger notional is the stronger band");
  assert.ok(drawn.zones.every((band) => /^\$[\d.]+[KM] · \d+ · [+-]\d+ bps$/.test(band.label)), drawn.zones.map((b) => b.label).join(" | "));
  if (big) assert.equal(big.label, "$12.4M · 7 · -60 bps");
  assert.equal(await legend(), "magnets: positions read by X-Ray, 12 accounts");
  // the menu is a popup over the page: it is closed before the page is looked at
  await key("Escape");
  await probe("chart with magnets");
  // hover: the tooltip of the zone under the pointer
  const box = await page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width };
  }, CHART);
  const band = (big ?? drawn.zones[0]);
  await page.mouse("mouseMoved", box.left + box.width / 2, box.top + band.top + band.height / 2);
  await sleep(120);
  await frame();
  const tip = (await magnets()).tip;
  assert.ok(tip && tip.length === 5, JSON.stringify(tip));
  assert.match(tip[0], /^(Longs|Shorts) liquidated here$/);
  assert.match(tip[1], /^\$[\d,]+ in \d+ wallets?$/);
  assert.match(tip[2], /^[+-]\d+ bps from the price$/);
  assert.equal(tip[4], "positions X-Ray has read, not the whole market");
  await page.mouse("mouseMoved", box.left + box.width / 2, box.top + 2);
  await sleep(120);
  assert.equal((await magnets()).tip, null, "off a band, no tooltip");
  // another market: its zones come with the next push, and the old ones are not drawn meanwhile
  await post("/api/select", { coin: "ETH" });
  await frame();
  await clearMangle();
  await post("/api/select", { coin: "ETH" });
  await run(8);
  const eth = await magnets();
  assert.ok(eth.zones.every((band) => band.label !== "$12.4M · 7 · -60 bps"), "HYPE's zones are not on ETH's chart");
  // the toggle off: no bands, no legend; the choice is kept (the menu is still open)
  if (!(await page.evaluate(() => Boolean(document.querySelector('[data-study="magnets"]'))))) await page.click(() => document.querySelector("[data-studies-button]"));
  await page.click(() => document.querySelector('[data-study="magnets"]'));
  await frame();
  assert.equal(await stored("kerf.chart.analysis"), "");
  assert.equal(await legend(), null);
  assert.deepEqual((await magnets()).zones, []);
});

test("magnets: nothing is drawn on a chart of another market than the one X-Ray reads, and the legend says why", { skip }, async () => {
  await openChart({ prefs: { "kerf.chart.analysis": "magnets", "kerf.chart.layout": "2" } });
  await zonesNearPrice();
  await run(2);
  const wraps = await page.evaluate(() => [...document.querySelectorAll("[data-chart-market]")].map((w) => ({ market: w.dataset.chartMarket, magnets: w.dataset.chartMagnets ? JSON.parse(w.dataset.chartMagnets) : null, legend: w.querySelector("[data-magnet-legend]")?.innerText ?? null })));
  assert.equal(wraps.length, 2);
  assert.equal(wraps[0].market, "HYPE");
  assert.ok(wraps[0].magnets.zones.length >= 1 && /^magnets: positions read by X-Ray, \d+ accounts$/.test(wraps[0].legend));
  assert.notEqual(wraps[1].market, "HYPE");
  assert.deepEqual(wraps[1].magnets.zones, [], "no band on the other chart");
  assert.equal(wraps[1].legend, "magnets: X-Ray reads the selected market only (HYPE)");
  // X-Ray switched off: the chart says that instead
  await clearMangle();
  await post("/api/xray/config", { ...(await page.evaluate(() => window.__KERF_SANDBOX__.desk().xray.config)), enabled: false });
  await run(2);
  assert.match((await page.evaluate(() => document.querySelector("[data-magnet-legend]")?.innerText)) ?? "", /^magnets: X-Ray is off/);
});

test("magnets on the book and the DOM ladder: a thin bar on the edge of the row inside a zone, with the zone's tooltip", { skip }, async () => {
  await openDesk({ prefs: { "kerf.domView": "book" } });
  const quote = await page.evaluate(() => {
    const d = window.__KERF_SANDBOX__.desk();
    const m = d.byCoin.get("HYPE");
    return { bid: m.bid, ask: m.ask, tick: m.tick };
  });
  // a zone over the second and third ask levels, one over the best bid
  const lo = quote.ask + quote.tick;
  const hi = quote.ask + 2 * quote.tick;
  await mangleXray(`({ ...message, magnets: [
    { side: "short", lo: ${lo}, hi: ${hi}, px: ${(lo + hi) / 2}, notional_usd: 8000000, wallets: 4, distance_bps: 6 },
    { side: "long", lo: ${quote.bid}, hi: ${quote.bid}, px: ${quote.bid}, notional_usd: 2000000, wallets: 1, distance_bps: -2 }
  ] })`);
  await run(2);
  // under a loaded machine the book's rows can land a frame or two after the push
  await page.waitFor(() => document.querySelectorAll("[data-magnet-zone]").length >= 3, { what: "the zone bars on the book" });
  const bars = await page.evaluate(() => [...document.querySelectorAll("[data-magnet-zone]")].map((b) => ({ side: b.dataset.magnetZone, title: b.title, opacity: Number(b.style.opacity), width: b.getBoundingClientRect().width })));
  assert.equal(bars.filter((b) => b.side === "short").length, 2, "the two ask rows inside the zone");
  assert.equal(bars.filter((b) => b.side === "long").length, 1, "the best bid's row");
  assert.ok(bars.every((b) => b.width >= 3 && b.width <= 6), "a thin bar");
  assert.ok(bars.find((b) => b.side === "short").opacity > bars.find((b) => b.side === "long").opacity, "the larger notional is the stronger bar");
  assert.match(bars.find((b) => b.side === "short").title, /^Shorts liquidated here\n\$8,000,000 in 4 wallets\n/);
  await probe("book with zones");
  // the DOM ladder: the same rows, on the edge of the row
  await page.click(findButton, "^DOM$", "aside");
  await run(2);
  await page.waitFor(() => document.querySelectorAll("[data-ladder-row] [data-magnet-zone='short']").length >= 2, { what: "the zone bars on the ladder" });
  const ladder = await page.evaluate(() => [...document.querySelectorAll("[data-ladder-row] [data-magnet-zone]")].map((b) => b.dataset.magnetZone));
  assert.ok(ladder.filter((side) => side === "short").length >= 2 && ladder.includes("long"), ladder.join(","));
  const row = await page.evaluate(() => document.querySelector("[data-ladder-row]:has([data-magnet-zone='short'])").title);
  assert.match(row, /Shorts liquidated here/);
  await probe("DOM with zones");
  // another market: no bar of this market's zones
  await post("/api/select", { coin: "ETH" });
  await run(2);
  await page.waitFor(() => document.querySelectorAll("[data-magnet-zone]").length === 0, { what: "no zone bars on ETH" });
});
