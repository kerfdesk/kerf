// The breakout entry in a real browser, on the desk's simulated core: the form arms an entry, its
// level is a line on the candle chart that is dragged to a new level, the card follows it to its
// fill and its exchange stop, and nothing of it overflows at 1280x720 or 1920x1080. The sandbox is
// built into a folder of its own, so this file runs next to visual.test.mjs without sharing its
// build.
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
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-entry-sandbox-"));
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

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "") => page.click(findButton, pattern, scope);
const fieldInput = (label) => [...document.querySelectorAll("main label")].find((l) => l.querySelector(".label")?.textContent.trim().toLowerCase() === label.toLowerCase() && l.offsetParent !== null)?.querySelector("input");

async function typeInto(find, text, ...args) {
  const found = await page.evaluate(`(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${String(find).slice(0, 120)}`);
  await page.cdp("Input.insertText", { text });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
}

async function openForm() {
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), "Smart Maker & Ladder");
  await page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker tab" });
  await press("^Breakout Entry$", "main");
  await page.waitFor(() => /ARM BREAKOUT/.test(document.querySelector("main").innerText.toUpperCase()), { what: "the breakout entry form" });
}

/** The simulated underlying of a market jumps by `factor`: the next tick's mark follows it. */
const jump = (coin, factor) =>
  page.evaluate(
    (c, f) => {
      const desk = window.__KERF_SANDBOX__.desk();
      desk.groups.get(desk.byCoin.get(c).group).u *= f;
    },
    coin,
    factor,
  );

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

/**
 * The handle of the movable line next to the chart's price axis, found the way a user finds it:
 * the pointer goes down the strip next to the axis until the cursor says it can take hold.
 */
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

test("breakout entry: armed from the form, its line dragged on the chart, the card follows it to the fill and the stop", { skip }, async () => {
  await openDesk();
  await post("/api/select", { coin: "HYPE" });
  await run(4);
  await openForm();
  assert.match(await page.evaluate(() => document.querySelector("main [data-exec-note]")?.parentElement?.innerText ?? ""), /^Local trigger, fires only while this desk runs · SANDBOX/);
  await press("^\\+0\\.25%$", "main");
  await press("^Attach Exchange Stop", "main");
  await page.waitFor(() => Boolean(document.querySelector('main [data-entry-preview="fresh"]')), { what: "the preview of the entry" });
  const preview = await page.evaluate(() => document.querySelector('main [data-entry-preview="fresh"]').innerText.replace(/\s+/g, " "));
  assert.match(preview, /^IOC ≤ [\d.,]+ [\d.]+ HYPE \(\$1,000\)/);
  assert.match(preview, /fires on the mark price after 2 readings beyond the level, 300 ms apart or more$/);
  await press("^Arm breakout", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/start" && r.ok), { what: "the entry to be armed" });
  await run(2);
  const armed = (await state()).entries[0];
  assert.equal(armed.state, "waiting");
  assert.deepEqual(armed.bracket, { stop_pct: 2, stop_px: null, tp_pct: null, tp_px: null });
  assert.equal((await state()).orders.length, 0, "nothing rests on the exchange");
  await page.waitFor((id) => /waiting/i.test(document.querySelector(`[data-entry-card="${id}"]`)?.innerText ?? ""), { args: [armed.id], what: "the card of the waiting entry" });
  assert.match(await page.evaluate(() => document.body.innerText), /Breakout entry #\d+ armed · BUY [\d.]+ HYPE \(\$1,000\) when the mark price crosses up/);
  const defects = await layoutDefects("a waiting entry");

  // the line on the candle chart, dragged a little higher
  await press("^Candles$", "main");
  await page.waitFor(() => Boolean(document.querySelector("main [data-axis-rows]")?.dataset.axisRows), { what: "the candle chart" });
  await run(2);
  // 1-click unlocked: the dropped line is sent at once (locked, the drop asks first: see chart-drag-visual.test.mjs)
  await post("/api/oneclick/arm", { on: true });
  const handle = await findHandle();
  assert.ok(handle, "the waiting entry's line has a handle next to the price axis");
  await page.drag(handle.x, handle.y, handle.x, handle.y - 14);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/move"), { what: "the move to be sent" });
  const move = (await requests("/api/entry/move")).at(-1);
  assert.equal(move.ok, true, move.error);
  assert.equal(move.body.id, armed.id);
  await run(2);
  const moved = (await state()).entries[0];
  assert.ok(Number(moved.level) > Number(armed.level), `dragged up: ${armed.level} -> ${moved.level}`);

  // the mark goes through the new level, within the cap: one IOC, the exchange stop on the fill
  const mark = (await state()).selected.ctx.mark;
  await jump("HYPE", (Number(moved.level) * 1.0008) / mark);
  await run(6);
  const filled = (await state()).entries[0];
  assert.equal(filled.state, "filled", filled.reason);
  assert.ok(Number(filled.avg_px) <= Number(filled.limit_px));
  const s = await state();
  assert.equal(s.orders.filter((o) => o.tpsl === "sl").length, 1);
  assert.equal(s.exec_log.filter((row) => row.owner === `entry#${armed.id}` && row.kind === "ioc").length, 1);
  await page.waitFor((id) => /EXCHANGE SL ARMED/.test(document.querySelector(`[data-entry-card="${id}"]`)?.innerText ?? ""), { args: [armed.id], what: "the stop on the card" });
  assert.equal(await findHandle(), null, "a filled entry has no line to drag");
  defects.push(...(await layoutDefects("a filled entry")));
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  // the chart mode is remembered in the browser: back to the default for whoever comes next
  await page.evaluate(() => localStorage.removeItem("kerf.pulseChart"));
  assert.deepEqual(page.errors, []);
});

test("breakout entry: a crossed level and a fade are named on the form before anything is sent", { skip }, async () => {
  await openDesk({ width: 1280, height: 720 });
  await post("/api/select", { coin: "HYPE" });
  await run(4);
  await openForm();
  const mark = (await state()).selected.ctx.mark;
  await typeInto(fieldInput, String(Number((mark * 0.995).toFixed(3))), "Trigger level");
  const arm = () => page.evaluate(() => [...document.querySelectorAll("main button")].some((b) => /^arm breakout/i.test(b.textContent.trim())));
  const button = () => page.evaluate(() => {
    const b = [...document.querySelectorAll("main button")].find((x) => /^arm breakout/i.test(x.textContent.trim()));
    return { blocked: b.disabled, why: b.title };
  });
  assert.ok(await arm());
  let now = await button();
  assert.equal(now.blocked, true);
  assert.match(now.why, /^Level: crossed already: the mark price is above it - a cross-up level goes higher\.$/);
  // v1.2.1: the button is disabled and the reason stands under it: there is nothing to press
  await page.waitFor(() => /crossed already/.test(document.querySelector("main [data-ticket-refusal]")?.innerText ?? ""), { what: "the reason under the button" });
  assert.equal((await requests("/api/entry/start")).length, 0, "nothing sent");
  // a buy on a cross down is allowed, and named for what it is
  await press("^▼ Cross down$", "main");
  assert.match(await page.evaluate(() => document.querySelector("main").innerText), /fade: buys once the price falls through the level - against the move, not a breakout/);
  now = await button();
  assert.equal(now.blocked, false, now.why);
  await sleep(250);
  await press("^Arm breakout", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/start" && r.ok), { what: "the fade to be armed" });
  await run(2);
  const entry = (await state()).entries[0];
  assert.deepEqual([entry.is_buy, entry.cross, entry.state], [true, "down", "waiting"]);
  const defects = await layoutDefects("a fade waiting");
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  // the card's cancel drops it, and the card says so
  await page.click((id) => document.querySelector(`[data-entry-card="${id}"]`)?.querySelector("button.btn-ask"), entry.id);
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/cancel" && r.ok), { what: "the cancel" });
  await run(2);
  assert.equal((await state()).entries[0].state, "canceled");
  // a card is compact until it is opened: its + shows why the entry ended
  await page.evaluate((id) => document.querySelector(`[data-entry-card="${id}"] button[aria-expanded="false"]`)?.click(), entry.id);
  await page.waitFor((id) => /canceled by the user/.test(document.querySelector(`[data-entry-card="${id}"]`)?.innerText ?? ""), { args: [entry.id], what: "the canceled card" });
  assert.deepEqual(page.errors, []);
});

test("breakout entry: Auto-BE on the fill takes its trigger in bps, the first take-profit and an offset; the form, the request and the card say so", { skip }, async () => {
  await openDesk({ width: 1280, height: 720 });
  await post("/api/select", { coin: "HYPE" });
  await run(4);
  await openForm();
  await press("^\\+0\\.25%$", "main");
  await press("^Attach Exchange Stop", "main");
  // the section is folded by default: open it, switch the protection on, and pick Auto-BE
  await page.evaluate(() => {
    const fold = [...document.querySelectorAll("main button[aria-expanded]")].find((b) => /Order, expiry and protection/.test(b.textContent));
    if (fold.getAttribute("aria-expanded") !== "true") fold.click();
  });
  await run(1);
  await press("^Auto-BE / trailing on the fill", "main");
  await press("^Auto-BE$", "main");
  await run(1);
  const fields = () => page.evaluate(() => document.querySelector("main [data-auto-be-fields]")?.innerText.replace(/\s+/g, " ") ?? "");
  const preview = () => page.evaluate(() => document.querySelector("main [data-protect-preview]")?.innerText.replace(/\s+/g, " ") ?? "");
  const input = (n) => document.querySelectorAll("main [data-auto-be-fields] input")[n];
  assert.match(await fields(), /Trigger % bps .*After TP1.*Offset bps beyond fee BE/i);
  assert.equal(await page.evaluate(() => document.querySelector("main [data-auto-be-fields] input").value), "0.8");
  // the entry has no fill yet: the preview is the distance from it, then when it fires
  assert.match(await preview(), /^stop to entry \+ fees \(\+[\d.]+ bps from the entry\) once the position is \+0\.8% in profit$/);
  await press("^bps$", "main [data-auto-be-fields]");
  assert.equal(await page.evaluate(() => document.querySelector("main [data-auto-be-fields] input").value), "80", "0.8% is 80 bps");
  await typeInto(input, "40", 0);
  await typeInto(input, "10", 1);
  await press("^After TP1", "main [data-auto-be-fields]");
  await run(1);
  assert.match(await preview(), /^stop to entry \+ fees \+ 10 bps \(\+[\d.]+ bps from the entry\) once the position is \+40 bps in profit or the first take-profit fills$/);
  // the stop has no take-profit, so After TP1 would wait for ever: said under its switch
  assert.match(await fields(), /no take-profit is set: After TP1 waits for one/);
  // folded, the section's line says what is set
  const defects = await layoutDefects("the Auto-BE fields of the entry form");
  await page.evaluate(() => document.querySelector('main button[aria-expanded="true"]') && [...document.querySelectorAll("main button[aria-expanded]")].find((b) => /Order, expiry and protection/.test(b.textContent)).click());
  await run(1);
  assert.match(await page.evaluate(() => [...document.querySelectorAll("main button[aria-expanded]")].find((b) => /Order, expiry and protection/.test(b.textContent)).innerText.replace(/\s+/g, " ")), /Auto-BE \+40 bps \/ TP1 · fees \+10 bps/);
  // armed: the request carries the new fields, the card names the protector
  await press("^Arm breakout", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/start" && r.ok), { what: "the entry to be armed" });
  await run(2);
  const sent = (await requests("/api/entry/start")).at(-1);
  assert.deepEqual(sent.body.protect, { mode: "auto_be", trigger_pct: 0, trigger_bps: 40, offset_bps: 10, after_tp1: true, cooldown_ms: 3000 });
  const armed = (await state()).entries[0];
  assert.deepEqual(armed.protect, sent.body.protect);
  // the protector is in the body of the card: its + opens it
  await page.evaluate((id) => document.querySelector(`[data-entry-card="${id}"] button[aria-expanded="false"]`)?.click(), armed.id);
  await page.waitFor((id) => /protect Auto-BE \+40 bps \/ TP1 · fees \+10 bps/.test(document.querySelector(`[data-entry-card="${id}"]`)?.innerText.replace(/\s+/g, " ") ?? ""), { args: [armed.id], what: "the protector on the card" });
  defects.push(...(await layoutDefects("the card with its protector")));
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  assert.deepEqual(page.errors, []);
});
