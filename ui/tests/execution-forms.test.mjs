// The order forms in a real browser, on the desk's simulated core: sizing by a stop-loss in the
// Smart Maker form, the iceberg and its card, the breakout entry with an exchange trigger, the
// scaled ladder's chart lines and the pair form's estimate and synchronized entry. The sandbox is
// built into a folder of its own, so this file runs next to the other browser tests without sharing
// their build.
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
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-forms-sandbox-"));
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openDesk({ width = 1920, height = 1080 } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
}

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === p), path_);
const mainText = () => page.evaluate(() => document.querySelector("main").innerText);

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "") => page.click(findButton, pattern, scope);
/** Presses until the page has done what the press is for: a click that lands while the form re-lays itself is pressed again. */
async function pressUntil(pattern, scope, done) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await press(pattern, scope);
    try {
      await page.waitFor(done, { timeout: 1500, what: "the press to be answered" });
      return;
    } catch {
      // pressed again
    }
  }
  throw new Error(`pressing ${pattern} did nothing`);
}
const hasButton = (pattern, scope = "") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);
const fieldInput = (label) => [...document.querySelectorAll("main label")].find((l) => l.querySelector(".label")?.textContent.trim().toLowerCase() === label.toLowerCase() && l.offsetParent !== null)?.querySelector("input");

async function typeInto(find, text, ...args) {
  const found = await page.evaluate(`(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${String(find).slice(0, 120)} ${JSON.stringify(args)}`);
  await page.cdp("Input.insertText", { text });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
}

async function mainTab(name, words) {
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), name);
  await page.waitFor((w) => document.querySelector("main").innerText.toUpperCase().includes(w), { args: [words], what: `the ${name} tab` });
}

async function orderEntry(coin) {
  await openDesk();
  await post("/api/select", { coin });
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await run(4);
}

async function layoutDefects(where) {
  const found = [];
  for (const [width, height] of [
    [1920, 1080],
    [1280, 720],
  ]) {
    await page.viewport(width, height);
    await run(1);
    for (const defect of await page.evaluate(probeLayout)) found.push(`${where} · ${width}x${height}: ${defect}`);
  }
  await page.viewport(1920, 1080);
  await run(1);
  return found;
}

/** The movable line next to the chart's price axis, found the way a user finds it. */
async function findHandle() {
  const box = await page.evaluate(() => {
    const chart = document.querySelector("main [data-axis-rows]");
    chart.scrollIntoView({ block: "center" });
    const r = chart.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  const x = box.left + box.width - 66 - 8;
  for (let y = box.top + 4; y < box.top + box.height * 0.75; y += 3) {
    await page.mouse("mouseMoved", x, y);
    const cursor = await page.evaluate(() => document.querySelector("main [data-axis-rows]").dataset.chartCursor);
    if (cursor === "row-resize") return { x, y };
  }
  return null;
}

async function openCandles() {
  await press("^Candles$", "main");
  await page.waitFor(() => Boolean(document.querySelector("main [data-axis-rows]")?.dataset.axisRows), { what: "the candle chart" });
  await run(2);
}

const startButton = () =>
  page.evaluate(() => {
    const b = [...document.querySelectorAll("main button")].find((x) => /^(buy|sell) .* · smart maker$/i.test(x.textContent.trim()));
    return { blocked: b.disabled, why: b.title };
  });

test("order form: a risk mode is sized from the stop-loss, the plan is shown and the plan's size is what is sent", { skip }, async () => {
  await orderEntry("ETH");
  const modes = await page.evaluate(() => [...document.querySelectorAll('main [aria-label="How the size is given"] button')].map((b) => b.textContent.trim()));
  // the capsule prints Risk % (its label for a reader, and its tooltip, are Risk % Eq.)
  assert.deepEqual(modes, ["Notional $", "Size", "Risk $", "Risk %"]);
  // a plain size has no plan on screen until it is asked for
  assert.equal(await page.evaluate(() => Boolean(document.querySelector("main [data-order-plan]"))), false);
  await press("^Risk \\$$", "main");
  await run(1);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('main input[placeholder="required"]'))), true, "the stop-loss field says it is required");
  // the plan's prices are open in a risk mode; its answer is a box only once there is one (v1.2.1: no empty box before it)
  assert.equal(await page.evaluate(() => Boolean(document.querySelector("main [data-plan-problem]"))), true);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('main [data-order-plan="fresh"]'))), false);
  let button = await startButton();
  assert.equal(button.blocked, true);
  assert.match(button.why, /^Add a stop-loss to size by risk\.$/);
  const mark = (await state()).selected.ctx.mark;
  // a stop-loss above the entry of a long is named before the core is asked
  await typeInto(fieldInput, String(Number((mark * 1.02).toFixed(2))), "Stop-loss");
  assert.match(await mainText(), /A long's stop-loss must be below the entry\./);
  assert.equal((await startButton()).blocked, true);
  const stop = Number((mark * 0.98).toFixed(2));
  await typeInto(fieldInput, String(stop), "Stop-loss");
  await typeInto(fieldInput, String(Number((mark * 1.04).toFixed(2))), "Take-profit");
  await page.waitFor(() => Boolean(document.querySelector('main [data-order-plan="fresh"]')), { what: "the plan" });
  const plan = await page.evaluate(() => document.querySelector('main [data-order-plan="fresh"]').innerText.replace(/\s+/g, " "));
  assert.match(plan, /^Size [\d.]+ ETH = \$[\d,]+ Max loss \$[\d.]+ R:R [\d.]+ : 1 Margin \$[\d.,]+ at \d+x Fees \$[\d.]+ Base rates · entry [\d.]+ bps · exit [\d.]+ bps$/, plan);
  const asked = (await requests("/api/order/plan")).at(-1);
  assert.equal(asked.body.mode, "risk_usd");
  assert.equal(asked.body.value, 100);
  assert.equal(asked.body.stop_px, stop);
  assert.equal(asked.body.maker, true);
  assert.equal((await startButton()).blocked, false);
  // the stop is only a sizing input until it is attached: the form says so
  assert.match(await mainText(), /The stop-loss only sizes the order: nothing rests on Hyperliquid until this is on/);
  await pressUntil("^(Buy|Sell) .* · Smart Maker$", "main", () => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start" && r.ok));
  let sent = (await requests("/api/chase/start")).at(-1);
  assert.equal(sent.body.usd, null);
  assert.equal(sent.body.exchange_stop, null);
  const answered = await post("/api/order/plan", asked.body);
  assert.equal(sent.body.size, Number(answered.size), "the order is the size the plan showed");
  assert.ok(answered.est_max_loss_usd <= 100);
  await run(2);
  // attached on Hyperliquid, the stop-loss and the take-profit are the exchange stop of the order
  await press("^Attach SL / TP on Hyperliquid", "main");
  await pressUntil("^(Buy|Sell) .* · Smart Maker$", "main", () => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/chase/start" && r.ok).length === 2);
  sent = (await requests("/api/chase/start")).at(-1);
  assert.deepEqual(sent.body.exchange_stop, { stop_px: stop, tp_px: Number((mark * 1.04).toFixed(2)) });
  await page.waitFor(() => /Exchange SL SL @ [\d.]+ · TP @ [\d.]+/.test(document.body.innerText), { what: "the toast that names the exchange stop" });
  const defects = await layoutDefects("the risk mode");
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  // a size in coins is sent as coins
  await post("/api/cancel-all");
  await run(2);
  await press("^Size$", "main");
  await typeInto(fieldInput, "0.05", "Size");
  await pressUntil("^(Buy|Sell) .* · Smart Maker$", "main", () => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/chase/start" && r.ok).length === 3);
  sent = (await requests("/api/chase/start")).at(-1);
  assert.deepEqual([sent.body.usd, sent.body.size], [null, 0.05]);
  assert.deepEqual(page.errors, []);
});

test("iceberg: started from the form, one slice shows at a time on its card, cancel stops it", { skip }, async () => {
  await orderEntry("ETH");
  await press("^Iceberg$", "main");
  await page.waitFor(() => /START ICEBERG/.test(document.querySelector("main").innerText.toUpperCase()), { what: "the iceberg form" });
  const bid = (await state()).selected.ctx.mid;
  const price = Number((bid * 0.995).toFixed(2));
  // an empty form says what is missing under the button, which is off, and sends nothing
  await page.waitFor(() => /Price: enter the price the slices rest at/.test(document.querySelector("main [data-ticket-refusal]")?.innerText ?? ""), { what: "the reason" });
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("main button")].find((b) => /^start iceberg/i.test(b.textContent.trim()))?.disabled), true, "the button is off");
  assert.equal((await requests("/api/iceberg/start")).length, 0);
  await typeInto(fieldInput, String(price), "Price");
  await typeInto(fieldInput, "0.1", "Total");
  await typeInto(fieldInput, "0.03", "Visible");
  await typeInto(fieldInput, "20", "Size variation");
  await press("^Start iceberg", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/iceberg/start" && r.ok), { what: "the iceberg to start" });
  const body = (await requests("/api/iceberg/start")).at(-1).body;
  assert.deepEqual([body.coin, body.is_buy, body.px, body.total_sz, body.display_sz, body.variance_pct, body.tif, body.reduce_only], ["ETH", true, price, 0.1, 0.03, 20, "alo", false]);
  await run(4);
  const iceberg = (await state()).icebergs[0];
  assert.equal(iceberg.state, "working");
  assert.ok(iceberg.visible_sz, "a slice is on the book");
  await page.waitFor((id) => /working/i.test(document.querySelector(`[data-iceberg-card="${id}"]`)?.innerText ?? ""), { args: [iceberg.id], what: "the card" });
  // a card is compact until it is opened, and the choice is remembered (an earlier test of this file may have opened the cards): folded, its
  // header says what has filled and its state; the slice on the book is in its body, behind its +
  await page.evaluate((id) => document.querySelector(`[data-iceberg-card="${id}"] button[aria-expanded="true"]`)?.click(), iceberg.id);
  await page.waitFor((id) => document.querySelector(`[data-iceberg-card="${id}"] button[aria-expanded="false"]`) !== null, { args: [iceberg.id], what: "the folded card" });
  assert.match(await page.evaluate((id) => document.querySelector(`[data-iceberg-card="${id}"]`).innerText.replace(/\s+/g, " "), iceberg.id), /^ICEBERG buy ETH 0 \/ 0\.1 working #\d+ · \d+s \+ Cancel$/i, "folded: the header alone");
  await page.evaluate((id) => document.querySelector(`[data-iceberg-card="${id}"] button[aria-expanded="false"]`)?.click(), iceberg.id);
  await page.waitFor((id) => /visible now/.test(document.querySelector(`[data-iceberg-card="${id}"]`)?.innerText ?? ""), { args: [iceberg.id], what: "the open card" });
  const card = await page.evaluate((id) => document.querySelector(`[data-iceberg-card="${id}"]`).innerText.replace(/\s+/g, " "), iceberg.id);
  assert.match(card, /^ICEBERG buy ETH 0 \/ 0\.1 working/i);
  assert.match(card, /visible now [\d.]+/);
  assert.match(await page.evaluate(() => document.body.innerText), /Iceberg #\d+ started · BUY 0\.1 ETH at [\d.]+ · 0\.03 shown at a time · post-only/);
  const defects = await layoutDefects("a working iceberg");
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  await page.click((id) => document.querySelector(`[data-iceberg-card="${id}"]`)?.querySelector("button.btn-ask"), iceberg.id);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/iceberg/cancel" && r.ok), { what: "the cancel" });
  await run(2);
  assert.equal((await state()).icebergs[0].state, "canceled");
  await page.waitFor((id) => /canceled/i.test(document.querySelector(`[data-iceberg-card="${id}"]`)?.innerText ?? ""), { args: [iceberg.id], what: "the canceled card" });
  assert.equal((await state()).orders.filter((o) => o.owner.startsWith("iceberg#")).length, 0);
  assert.deepEqual(page.errors, []);
});

test("breakout entry: an exchange trigger is armed at once, says what it means for the stop, and has no line to drag", { skip }, async () => {
  await orderEntry("HYPE");
  await press("^Breakout Entry$", "main");
  await page.waitFor(() => /ARM BREAKOUT/.test(document.querySelector("main").innerText.toUpperCase()), { what: "the breakout entry form" });
  assert.equal(await page.evaluate(() => Boolean(document.querySelector("main [data-entry-notice]"))), false, "no notice for the local trigger");
  await press("^On Hyperliquid$", "main");
  const notice = await page.evaluate(() => document.querySelector("main [data-entry-notice]")?.innerText.replace(/\s+/g, " "));
  assert.match(notice, /^the trigger rests on Hyperliquid and fires there even while KERF is closed; the exchange stop is attached by KERF when it fills, so only while KERF runs$/);
  assert.match(await page.evaluate(() => document.querySelector("main [data-exec-note]")?.parentElement?.innerText ?? ""), /^Exchange trigger, fires with the desk closed; its stop is attached only while this desk runs/);
  await press("^\\+0\\.25%$", "main");
  await page.waitFor(() => /^market/.test(document.querySelector('main [data-entry-preview="fresh"]')?.innerText ?? ""), { what: "the preview of the exchange trigger" });
  assert.match(await page.evaluate(() => document.querySelector('main [data-entry-preview="fresh"]').innerText.replace(/\s+/g, " ")), /Hyperliquid fires it on its mark price: no confirming readings/);
  await press("^Arm breakout", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/start" && r.ok), { what: "the trigger to be sent" });
  const sent = (await requests("/api/entry/start")).at(-1);
  assert.equal(sent.body.trigger, "exchange");
  assert.equal(sent.body.style, "ioc");
  await run(2);
  const armed = (await state()).entries[0];
  assert.deepEqual([armed.state, armed.trigger_mode, armed.on_exchange], ["armed", "exchange", true]);
  await page.waitFor((id) => /armed on exchange/i.test(document.querySelector(`[data-entry-card="${id}"]`)?.innerText ?? ""), { args: [armed.id], what: "the card of the armed entry" });
  // what the trigger means for the stop is said in the body of the card: its + opens it
  await page.evaluate((id) => document.querySelector(`[data-entry-card="${id}"] button[aria-expanded="false"]`)?.click(), armed.id);
  await page.waitFor((id) => document.querySelector(`[data-entry-card="${id}"] [data-entry-notice="armed"]`) !== null, { args: [armed.id], what: "the open card" });
  assert.match(await page.evaluate((id) => document.querySelector(`[data-entry-card="${id}"] [data-entry-notice="armed"]`)?.innerText ?? "", armed.id), /^the trigger rests on Hyperliquid/);
  assert.match(await page.evaluate(() => document.body.innerText), /Breakout entry #\d+ armed on Hyperliquid · BUY [\d.]+ HYPE/);
  const defects = await layoutDefects("an armed exchange trigger");
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  await openCandles();
  assert.equal(await findHandle(), null, "an armed trigger's line cannot be dragged");
  await page.click((id) => document.querySelector(`[data-entry-card="${id}"]`)?.querySelector("button.btn-ask"), armed.id);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/cancel" && r.ok), { what: "the cancel" });
  await run(2);
  assert.equal((await state()).entries[0].state, "canceled");
  await page.evaluate(() => localStorage.removeItem("kerf.pulseChart"));
  assert.deepEqual(page.errors, []);
});

test("scaled ladder: 20 orders, the linear profile and plain limits from the form; its ends are lines on the chart that re-grid it", { skip }, async () => {
  await orderEntry("ETH");
  await press("^Scaled Ladder$", "main");
  await page.waitFor(() => /PLACE LADDER/.test(document.querySelector("main").innerText.toUpperCase()), { what: "the ladder form" });
  for (const n of ["2", "16", "20"]) assert.equal(await hasButton(`^${n}$`, "main"), true, `${n} orders`);
  await press("^20$", "main");
  // each press waits for what it is for: a click that lands while the form re-lays itself (a busy
  // machine) is pressed again
  const shown = (pattern) => `Boolean((${findButton})(${JSON.stringify(pattern)}, "main"))`;
  const on = (pattern) =>
    `(() => { const b = (${findButton})(${JSON.stringify(pattern)}, "main"); return Boolean(b && (b.getAttribute("aria-pressed") === "true" || b.getAttribute("aria-checked") === "true" || b.classList.contains("seg-on") || b.querySelector('input[type="checkbox"]')?.checked)); })()`;
  await pressUntil("Advanced execution", "main", shown("^Linear$"));
  await pressUntil("^Linear$", "main", on("^Linear$"));
  await pressUntil("^Plain limit orders", "main", on("^Plain limit orders"));
  await typeInto(fieldInput, "6000", "Total size");
  await page.waitFor(() => /GRID\s+20 orders · \$[\d,]+/.test(document.querySelector("main").innerText), { what: "the preview of 20 levels" });
  await press("^Place ladder", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ladder/start" && r.ok), { what: "the ladder" });
  const body = (await requests("/api/ladder/start")).at(-1).body;
  assert.deepEqual([body.orders, body.profile, body.limit], [20, "linear", true]);
  await run(4);
  const ladder = (await state()).ladders[0];
  assert.equal(ladder.levels.length, 20);
  assert.match(await page.evaluate(() => document.body.innerText), /Scaled Ladder #\d+ placed · 20 limit orders on ETH/);
  // the hint is in the body of the ladder's card: its + opens it
  await page.evaluate((id) => document.querySelector(`[data-ladder-row="${id}"] button[aria-expanded="false"]`)?.click(), ladder.id);
  await page.waitFor(() => /Drag the LADDER START and END lines on the chart/.test(document.querySelector("main").innerText), { what: "the open card" });
  assert.match(await mainText(), /Drag the LADDER START and END lines on the chart/);
  const defects = await layoutDefects("a ladder of 20");
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);

  // the start line, dragged a little lower: what is not filled goes out again between the new ends
  await openCandles();
  const handle = await findHandle();
  assert.ok(handle, "the ladder's start line has a handle next to the price axis");
  await page.drag(handle.x, handle.y, handle.x, handle.y + 12);
  // 1-click is locked here: since v1.1 a dropped line asks first with the page's own dialog, and Move sends it
  await page.waitFor(() => document.querySelector("[data-move-ask]") !== null, { what: "the question of the move" });
  await press("^Move$", '[role="dialog"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ladder/move"), { what: "the move to be sent" });
  const move = (await requests("/api/ladder/move")).at(-1);
  assert.equal(move.ok, true, move.error);
  assert.equal(move.body.id, ladder.id);
  const first = Number(ladder.levels[0].px);
  const last = Number(ladder.levels[19].px);
  assert.ok(move.body.start_px < first, `the start moved down: ${first} -> ${move.body.start_px}`);
  assert.equal(move.body.end_px, last, "the other end stays");
  await run(24);
  const after = (await state()).ladders;
  assert.equal(after.length, 2, "the new grid is up next to the pulled one");
  const fresh = after.find((l) => l.id !== ladder.id);
  assert.ok(Math.abs(Number(fresh.levels[0].px) - move.body.start_px) < 0.2);
  await page.evaluate(() => localStorage.removeItem("kerf.pulseChart"));
  assert.deepEqual(page.errors, []);
});

test("pairs: Estimate fills the beta from the window, a synchronized entry opens both legs, the card shows ratio, z and funding", { skip }, async () => {
  await openDesk();
  await mainTab("Pairs / Spread", "PAIR ENTRY");
  await run(4);
  await post("/api/select", { coin: "ETH" });
  await page.evaluate(() => {});
  const legInput = (label) => `[...document.querySelectorAll("main label")].find((l) => l.querySelector(".label")?.textContent.trim() === ${JSON.stringify(label)})?.querySelector("input")`;
  await typeInto(`() => ${legInput("Leg A · maker")}`, "ETH");
  await typeInto(`() => ${legInput("Leg B · hedge")}`, "BTC");
  assert.equal(await hasButton("^Estimate$", "main"), true);
  assert.equal(await hasButton("^Synchronized$", "main"), true);
  assert.equal(await hasButton("^Dollar-Neutral$", "main"), true);
  await press("^Estimate$", "main");
  await page.waitFor(() => Boolean(document.querySelector("main [data-pair-estimate]")), { what: "the estimate" });
  const estimate = await page.evaluate(() => document.querySelector("main [data-pair-estimate]").innerText.replace(/\s+/g, " "));
  assert.match(estimate, /^beta -?[\d.]+ correlation -?[\d.]+ ratio [\d.,]+ \(mean [\d.,]+\) z now [+-][\d.]+ half-life .* funding \((long|short) spread\) [+-][\d.]+% APR 168 1h bars/, estimate);
  const asked = (await requests("/api/pairs/stats")).at(-1);
  assert.deepEqual([asked.body.leg_a, asked.body.leg_b, asked.body.interval, asked.body.bars, asked.body.hedge], ["ETH", "BTC", "1h", 168, "beta"]);
  assert.equal(asked.body.beta, undefined, "an estimate does not hand the form's beta back");
  const beta = Number(await page.evaluate(() => [...document.querySelectorAll("main label")].find((l) => l.querySelector(".label")?.textContent.trim() === "Beta")?.querySelector("input")?.value));
  const estimated = (await post("/api/pairs/stats", { leg_a: "ETH", leg_b: "BTC", hedge: "beta" })).beta;
  if (estimated > 0) assert.equal(beta, Number(estimated.toFixed(4)), "the estimate is in the field");
  else assert.match(estimate, /is not above zero/, "a beta that is not above zero is not filled in");
  // edited by hand, then opened synchronized: the statistics are asked again with the beta the pair trades
  await typeInto(`() => ${legInput("Beta")}`, "1.25");
  await press("^Synchronized$", "main");
  const defects = await layoutDefects("the pair form");
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  await run(2);
  await sleep(200);
  await pressUntil("^Open pair", "main", () => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/pairs/start" && r.ok));
  const stats = await requests("/api/pairs/stats");
  const traded = stats.at(-1);
  assert.deepEqual([traded.body.hedge, traded.body.beta], ["beta", 1.25], "the statistics of the beta the pair trades");
  const started = (await requests("/api/pairs/start")).at(-1).body;
  assert.deepEqual([started.entry, started.hedge, started.beta, started.long_spread], ["synchronized", "beta", 1.25, true]);
  await run(4);
  const pair = (await state()).pairs[0];
  assert.equal(pair.state, "open");
  assert.equal(pair.config.entry, "synchronized");
  assert.ok(Number.isFinite(pair.z_score), "the card has a z-score: its statistics match the beta");
  await page.waitFor(() => Boolean(document.querySelector("main [data-pair-stats]")), { what: "the card's statistics" });
  const line = await page.evaluate(() => document.querySelector("main [data-pair-stats]").innerText.replace(/\s+/g, " "));
  assert.match(line, /^ratio [\d.,]+ z [+-][\d.]+ · 1h · 168 bars · \d+s ago combined funding [+-][\d.]+% APR$/, line);
  assert.match(await mainText(), /UNWIND/i);
  assert.match(await mainText(), /β 1\.25 · entry: synchronized/);
  const cardDefects = await layoutDefects("a synchronized pair card");
  assert.deepEqual(cardDefects, [], `${cardDefects.length} layout defects:\n${cardDefects.join("\n")}`);
  // dollar-neutral: no beta field, the notional of leg B is that of leg A
  await post("/api/pairs/close", { id: pair.id, mode: "taker" });
  await run(4);
  await press("^Dollar-Neutral$", "main");
  assert.equal(await hasButton("^Estimate$", "main"), false, "no estimate without a beta to fill");
  await pressUntil("^Open pair", "main", () => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/pairs/start" && r.ok).length === 2);
  const second = (await requests("/api/pairs/start")).at(-1).body;
  assert.deepEqual([second.hedge, second.beta, second.entry], ["dollar_neutral", 1, "synchronized"]);
  assert.deepEqual((await requests("/api/pairs/stats")).at(-1).body.hedge, "dollar_neutral");
  assert.deepEqual(page.errors, []);
  await sleep(0);
});
