// The chart's drawing tools in a real browser, on the desk's simulated core: the Fibonacci tools, the
// parallel channel and the text note, the R:R box (dragged, sized by the plan, executed through the
// order forms' own routes), alerts set from a drawing (a horizontal line, a trend line, a channel, a
// box, the levels of a Fibonacci) with their bells, style templates, and a chart of a spread with its
// Z-Score and the pair it stands for. Each at three window sizes without a defect, the chart's error
// boundary untouched.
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
import { pressTool } from "./chart-tools.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-draw-sandbox-"));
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
const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frames();
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.split("?")[0] === p), path_);
const jump = (coin, factor) =>
  page.evaluate(
    (c, f) => {
      const desk = window.__KERF_SANDBOX__.desk();
      desk.groups.get(desk.byCoin.get(c).group).u *= f;
    },
    coin,
    factor,
  );

const CHART = "main [data-axis-rows]";

/** Opens the desk on the Smart Maker tab with the candle chart shown, preferences already stored in the browser. */
async function openDesk({ width = 1920, height = 1080, prefs = {}, coin = "HYPE" } = {}) {
  page.errors.length = 0;
  page.requests.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.evaluate((stored) => {
    localStorage.clear();
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
  }, prefs);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
  if (coin !== "HYPE") await post("/api/select", { coin });
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), "Smart Maker & Ladder");
  await page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker tab" });
  await press("^Candles$");
  await page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await run(4);
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"]') ?? [])].filter((b) => b.offsetParent !== null && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "main") => pressTool(page, findButton, pattern, scope);
const pressIn = (scope, pattern) => page.click(findButton, pattern, scope);
/** The panel of a drawing floats over the chart as a bar that keeps its look group (templates, the tool's default) folded: unfold it (already open, it is left as it is). */
async function openLook() {
  if (await page.evaluate(() => document.querySelector("[data-draw-look-toggle]")?.getAttribute("aria-expanded") === "false")) await pressIn("[data-draw-panel]", "^Look$");
  await page.waitFor(() => document.querySelector("[data-draw-look-toggle]")?.getAttribute("aria-expanded") === "true", { what: "the look group of the panel" });
}

const chartBox = (index = 0) =>
  page.evaluate(
    (selector, n) => {
      const wrap = document.querySelectorAll(selector)[n];
      wrap.scrollIntoView({ block: "center" });
      const r = wrap.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    CHART,
    index,
  );
const dataset = (name, index = 0) => page.evaluate((selector, n, key) => document.querySelectorAll(selector)[n]?.dataset[key] ?? null, CHART, index, name);
const stored = (coin = "HYPE") => page.evaluate((key) => JSON.parse(localStorage.getItem(`kerf.chart.drawings:${key}`) ?? "[]"), coin);
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText ?? "", selector);
const toasts = () => page.evaluate(() => [...document.querySelectorAll("[role='status'], [data-toast]")].map((el) => el.innerText).join(" | "));

/** a click the library takes for one: the pointer was seen to arrive at the place first */
async function clickAt(x, y) {
  await page.mouse("mouseMoved", x, y);
  await sleep(100);
  await page.mouse("mousePressed", x, y);
  await page.mouse("mouseReleased", x, y);
  await frames();
}

async function layoutDefects(where) {
  const found = [];
  for (const [width, height] of [
    [1920, 1080],
    [1536, 864],
    [1280, 720],
  ]) {
    await page.viewport(width, height);
    await run(1);
    await sleep(150);
    for (const defect of await page.evaluate(probeLayout)) found.push(`${where} · ${width}x${height}: ${defect}`);
  }
  await page.viewport(1920, 1080);
  await run(1);
  return found;
}

const noBoundary = () => page.evaluate(() => document.querySelector('main [role="alert"]') === null);
const handles = async () => JSON.parse((await dataset("chartHandles")) ?? "[]");

/** takes a handle of the selected drawing and drags it by dx, dy px */
async function dragHandle(id, dy, dx = 0) {
  const box = await chartBox();
  const handle = (await handles()).find((item) => item.id === id);
  assert.ok(handle, `the drawing has a handle called ${id}: ${JSON.stringify(await handles())}`);
  await page.drag(box.left + handle.x, box.top + handle.y, box.left + handle.x + dx, box.top + handle.y + dy);
  await frames();
  await sleep(60);
}

/** types into a field of the panel under the chart, the way a keyboard does for a controlled input */
const setField = (label, value, scope = "[data-draw-panel]") =>
  page.evaluate(
    (l, v, s) => {
      const input = [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l);
      if (!input) throw new Error(`no field called ${l}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    label,
    value,
    scope,
  );

const panelText = () => text("[data-draw-panel]");
const numbersText = () => text("[data-rr-numbers]");
const planReady = () => page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the plan's numbers in the box's panel" });
/**
 * EXECUTE is on and says how the box goes out. The plan is worked out again after every change of a field, and the button is off (with its reason) until the new
 * plan is in: a press before that is a press on a disabled button, which sends nothing. So a press waits for this state, never for a time.
 */
const executeReady = (route) =>
  page.waitFor(
    (source) => {
      const button = document.querySelector("[data-rr-execute]");
      return Boolean(button) && !button.disabled && new RegExp(source).test(document.querySelector("[data-rr-execute-route]")?.textContent ?? "");
    },
    { args: [route.source], what: `EXECUTE ready (${route})` },
  );
const sizeOf = async () => Number(/size ([\d.]+)/.exec(await numbersText())?.[1]);
const asked = (route) => requests(route);
const markOf = (coin = "HYPE") => page.evaluate((c) => window.__KERF_SANDBOX__.desk().byCoin.get(c).mid, coin);

async function placeBox(side, dx = 300, dy = 100) {
  const box = await chartBox();
  await press(`^${side}$`);
  await clickAt(box.left + dx, box.top + dy);
  await planReady();
  return stored();
}

// ---- the tools

test("tools: a retracement, an extension, a channel and a note are placed with their clicks, and a box with one", { skip }, async () => {
  await openDesk();
  const box = await chartBox();
  const count = async () => Number(await dataset("chartDrawings"));
  const arm = async (pattern) => {
    await press(pattern);
    await frames();
  };
  await arm("^Retr$");
  await clickAt(box.left + 200, box.top + 150);
  await clickAt(box.left + 420, box.top + 60);
  assert.equal(await count(), 1, "a retracement after two clicks");
  await arm("^Ext$");
  await clickAt(box.left + 460, box.top + 150);
  await clickAt(box.left + 560, box.top + 70);
  assert.equal(await count(), 1, "an extension is not made by two clicks");
  await clickAt(box.left + 640, box.top + 110);
  assert.equal(await count(), 2, "an extension after three");
  await arm("^Channel$");
  await clickAt(box.left + 700, box.top + 140);
  await clickAt(box.left + 800, box.top + 110);
  await clickAt(box.left + 760, box.top + 80);
  assert.equal(await count(), 3);
  await arm("^Note$");
  await clickAt(box.left + 150, box.top + 40);
  assert.equal(await count(), 4);
  // the note is waiting for its text in the panel under the chart
  await page.waitFor(() => document.activeElement?.getAttribute("aria-label") === "Note text", { what: "the note's text field" });
  await page.evaluate(() => {
    const input = document.activeElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "support");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await arm("^Long$");
  await clickAt(box.left + 300, box.top + 100);
  assert.equal(await count(), 5);
  const drawings = await stored();
  assert.deepEqual(
    drawings.map((d) => d.kind),
    ["fib", "fibext", "channel", "note", "long"],
  );
  assert.equal(drawings[3].text, "support");
  assert.equal(drawings[4].rr.targets.length, 1);
  assert.ok(drawings[4].a.px > drawings[4].b.px, "a long has its stop under its entry");
  assert.equal(await noBoundary(), true, "the chart's error boundary did not trip");
  assert.deepEqual(page.errors, []);
});

test("tools: a drawing's points are dragged, a retracement takes its extra levels, a channel its middle line and a line its reach", { skip }, async () => {
  await openDesk();
  const box = await chartBox();
  await press("^Retr$");
  await clickAt(box.left + 200, box.top + 150);
  await clickAt(box.left + 420, box.top + 60);
  const before = (await stored())[0];
  assert.deepEqual(
    (await handles()).map((h) => h.id),
    ["a", "b"],
  );
  await dragHandle("b", 30, -40);
  const moved = (await stored())[0];
  assert.ok(moved.b.px < before.b.px && moved.b.t < before.b.t, "the end of the move follows the pointer");
  assert.deepEqual(moved.a, before.a, "the start stays");
  await pressIn("[data-draw-panel]", "^\\+1\\.272");
  assert.equal((await stored())[0].extra, true);
  await press("^Channel$");
  await clickAt(box.left + 500, box.top + 150);
  await clickAt(box.left + 700, box.top + 120);
  await clickAt(box.left + 600, box.top + 90);
  await pressIn("[data-draw-panel]", "^Middle$");
  await pressIn("[data-draw-panel]", "^right$");
  const channel = (await stored())[1];
  assert.equal(channel.middle, true);
  assert.equal(channel.extend, "right");
  await press("^╱ Trend$");
  await clickAt(box.left + 250, box.top + 180);
  await clickAt(box.left + 330, box.top + 170);
  await pressIn("[data-draw-panel]", "^both$");
  assert.equal((await stored())[2].extend, "both");
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});

// ---- the R:R box

test("R:R box: its numbers come from the plan, its levels are dragged and typed, targets are added", { skip }, async () => {
  await openDesk();
  const [first] = await placeBox("Long");
  assert.equal(first.kind, "long");
  assert.match(await panelText(), /LONG R:R BOX/i);
  assert.match(await numbersText(), /size [\d.]+ HYPE/);
  assert.match(await numbersText(), /notional \$[\d,.]+/);
  assert.match(await numbersText(), /margin \$[\d,.]+ at \d+x/);
  assert.match(await numbersText(), /Est\. Max Loss \$[\d,.]+/);
  assert.match(await numbersText(), /Risk \$50\.00 \((—|[\d.]+% eq)\)/, "the percent of the equity is there when the desk says what the equity is");
  assert.match(await numbersText(), /TP1 \+2\.0\dR \$[\d,.]+/, "a target at about 2R: the prices are on the market's tick grid");
  // the size is the plan's own for the same request
  const plan = await post("/api/order/plan", { coin: "HYPE", is_buy: true, mode: "risk_usd", value: 50, entry_px: first.a.px, stop_px: first.b.px, maker: true });
  assert.equal(await sizeOf(), Number(plan.size));
  const before = await sizeOf();
  // the stop dragged down widens the risk: the same dollars buy a smaller size
  await dragHandle("stop", 24);
  const dragged = (await stored())[0];
  assert.ok(dragged.b.px < first.b.px, `the stop went down: ${first.b.px} to ${dragged.b.px}`);
  assert.equal(dragged.a.px, first.a.px, "the entry stayed");
  await page.waitFor((size) => Number(/size ([\d.]+)/.exec(document.querySelector("[data-rr-numbers]")?.innerText ?? "")?.[1]) < size, { args: [before], what: "the plan of the wider stop" });
  // the target up
  await dragHandle("target:0", -20);
  assert.ok((await stored())[0].rr.targets[0].px > first.rr.targets[0].px, "the target went up");
  // a second target shares the position
  await pressIn("[data-draw-panel]", "^\\+ target$");
  const two = (await stored())[0].rr.targets;
  assert.equal(two.length, 2);
  assert.equal(two[0].share + two[1].share, 100);
  await page.waitFor(() => /TP2/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the second target's reward" });
  // levels typed in the panel; one that would break the box is refused and said
  await setField("Stop", (await stored())[0].a.px * 1.01);
  await frames();
  assert.match(await panelText(), /stop must be below the entry/);
  assert.equal((await stored())[0].b.px < (await stored())[0].a.px, true, "the box still stands");
  // the risk in percent of the equity
  await pressIn("[data-draw-panel]", "^% eq$");
  await page.waitFor(() => /Risk \$[\d,.]+ \(1\.00% eq\)/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the risk in percent" });
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("kerf.chart.rrRisk"))).mode, "pct", "a new box starts with the risk used last");
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});

test("R:R box Execute: a Smart Maker at the touch, a level entry away from it, each with the stop and the take-profits on the exchange, asking first unless 1-click is unlocked", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  const mark = await markOf();
  // the entry at the touch: a Smart Maker (the stop and the target are put around the price first, so the box stands at every step)
  await setField("Stop", mark * 0.99);
  await setField("TP1", mark * 1.02);
  await setField("Entry", mark);
  await pressIn("[data-draw-panel]", "^\\+ target$");
  await planReady();
  await page.waitFor(() => /Smart Maker/.test(document.querySelector("[data-draw-panel]").innerText), { what: "the route at the touch" });
  await executeReady(/at the touch: Smart Maker/);
  await pressIn("[data-draw-panel]", "^Execute long");
  await page.waitFor(() => Boolean(document.querySelector("[data-rr-confirm]")), { what: "the confirmation with the numbers" });
  const confirm = await text("[data-rr-confirm]");
  assert.match(confirm, /Smart Maker: a post-only buy at the touch/);
  assert.match(confirm, /Est\. Max Loss/);
  assert.match(confirm, /Target 1 · 50% of the position/);
  assert.match(confirm, /Target 2 · 50% of the position/);
  assert.equal((await asked("/api/chase/start")).length, 0, "nothing was sent before the confirmation");
  await page.click(findButton, "^Cancel$", "[role='dialog']");
  await frames();
  assert.equal((await asked("/api/chase/start")).length, 0);
  await page.waitFor(() => document.querySelector("[role='dialog']") === null, { what: "the confirmation to be gone" });
  await executeReady(/at the touch: Smart Maker/);
  await pressIn("[data-draw-panel]", "^Execute long");
  await page.waitFor(() => Boolean(document.querySelector("[data-rr-confirm]")));
  await page.click(findButton, "Place long", "[role='dialog']");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the Smart Maker" });
  const [chase] = await asked("/api/chase/start");
  assert.equal(chase.ok, true, chase.error);
  assert.equal(chase.body.is_buy, true);
  const drawing = (await stored())[0];
  assert.equal(chase.body.exchange_stop.stop_px, drawing.b.px);
  assert.deepEqual(
    chase.body.exchange_stop.tp_ladder.map((rung) => [rung.px, rung.share_pct]),
    drawing.rr.targets.map((t) => [t.px, t.share]),
  );
  assert.ok(chase.body.size > 0 && chase.body.usd === null, "the plan's size in coins");
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().chases.length > 0, { what: "the task in the sandbox's state" });
  const task = (await state()).chases[0];
  assert.ok(task, "the sandbox started the task");
  // the exchange stop of the task is the box's: its stop price and its two rungs. The simulated clock is run in steps until the task carries it (a state, not a count of ticks)
  const carries = () => page.evaluate((id) => window.__KERF_SANDBOX__.desk().state().stops.some((s) => s.engine_id === id), task.id);
  for (let step = 0; step < 30 && !(await carries()); step += 1) await run(10);
  const stop = (await state()).stops.find((s) => s.engine_id === task.id);
  assert.ok(stop, `the task carries an exchange stop: ${JSON.stringify((await state()).stops.map((s) => s.engine_id))} vs ${task.id}`);
  assert.equal(stop.tp_ladder.length, 2, "with the box's two rungs");
  assert.equal(stop.stop_px, drawing.b.px, "and its stop price");
  // away from the touch: a level entry that waits for the price to come down to it, with the same exchange stop
  await page.waitFor(() => document.querySelector("[data-draw-panel]") !== null);
  await setField("Entry", mark * 0.995);
  await setField("Stop", mark * 0.985);
  await planReady();
  await page.waitFor(() => /falls through/.test(document.querySelector("[data-draw-panel]").innerText), { what: "the level entry's route" });
  await post("/api/oneclick/arm", { on: true });
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().one_click === true, { what: "1-click to be unlocked" });
  await run(2);
  await executeReady(/falls through/);
  await pressIn("[data-draw-panel]", "^Execute long");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/entry/start"), { what: "the level entry, sent at once because 1-click is unlocked" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-rr-confirm]")), null, "no confirmation with 1-click unlocked");
  const [entry] = await asked("/api/entry/start");
  assert.equal(entry.ok, true, entry.error);
  assert.equal(entry.body.cross, "down");
  assert.equal(entry.body.style, "limit");
  assert.equal(entry.body.level, (await stored())[0].a.px);
  assert.equal(entry.body.exchange_stop.stop_px, (await stored())[0].b.px);
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().entries.length === 1, { what: "the level entry in the sandbox's state" });
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});

test("R:R box Execute: what the desk refuses is said in its own words, and a short is a sell", { skip }, async () => {
  await openDesk();
  await placeBox("Short", 300, 100);
  const mark = await markOf();
  await setField("Stop", mark * 1.01);
  await setField("TP1", mark * 0.98);
  await setField("Entry", mark);
  // a risk past what the sandbox lets one order be ($250,000) but not past the margin its $100,000 carries at 10x (v1.2.0: an order that needs more margin
  // than is free has its EXECUTE off, so the desk's own refusal is reached with a size the margin allows): the plan sizes it, the desk refuses the order,
  // and its words are in the dialog
  await setField("Risk", 4500);
  await planReady();
  await page.waitFor(() => !document.querySelector("[data-rr-execute]")?.disabled, { what: "Execute ready" });
  await pressIn("[data-draw-panel]", "^Execute short");
  await page.waitFor(() => Boolean(document.querySelector("[data-rr-confirm]")), { what: "the confirmation" });
  await page.click(findButton, "Place short", "[role='dialog']");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => (r.path === "/api/chase/start" || r.path === "/api/entry/start") && !r.ok), { what: "the refused order" });
  const refusal = [...(await asked("/api/chase/start")), ...(await asked("/api/entry/start"))].find((r) => !r.ok);
  assert.match(refusal.error, /caps one order at/, "the desk's own words");
  await page.waitFor(() => /caps one order at/.test(document.querySelector("[role='dialog']")?.innerText ?? ""), { what: "the refusal shown in the dialog" });
  assert.ok(await page.evaluate(() => document.querySelector("[data-rr-confirm]") !== null), "the dialog stays open on a refusal");
  await page.click(findButton, "^Cancel$", "[role='dialog']");
  await frames();
  // a size the desk takes: a short is a sell
  await setField("Risk", 50);
  await planReady();
  await page.waitFor(() => /Risk \$50\.00/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the plan for the smaller risk" });
  await pressIn("[data-draw-panel]", "^Execute short");
  await page.waitFor(() => Boolean(document.querySelector("[data-rr-confirm]")), { what: "the confirmation" });
  await page.click(findButton, "Place short", "[role='dialog']");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start" || r.path === "/api/entry/start"), { what: "the order" });
  const sent = [...(await asked("/api/chase/start")), ...(await asked("/api/entry/start"))][0];
  assert.equal(sent.body.is_buy, false, "a short sells");
  assert.equal(sent.body.exchange_stop.stop_px, (await stored())[0].b.px);
  assert.ok(sent.body.exchange_stop.stop_px > sent.body.exchange_stop.tp_px, "a short's stop is over its take-profit");
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});

// ---- alerts from a drawing

test("alerts: a line, a trend line, a channel and a box set alerts that wait under a bell and fire once, and the desk's refusals are said", { skip }, async () => {
  await openDesk();
  const box = await chartBox();
  const mark = await markOf();
  // a horizontal line above the price
  await press("^─ Line$");
  await clickAt(box.left + 400, box.top + 40);
  await pressIn("[data-draw-panel]", "^Alert when crossed$");
  await page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().price_alerts ?? []).length === 1, { what: "the line's alert" });
  const [level] = (await state()).price_alerts;
  assert.equal(level.px, (await stored())[0].a.px);
  assert.equal(level.way, "up");
  await page.waitFor(() => (JSON.parse(localStorage.getItem("kerf.chart.drawings:HYPE") ?? "[]")[0]?.alerts ?? []).length === 1, { what: "the drawing keeping its alert" });
  assert.deepEqual((await stored())[0].alerts, [{ id: level.id, what: "level" }]);
  await page.waitFor(() => document.querySelector("[data-draw-bell]")?.dataset.drawBell === "waiting", { what: "the bell while the alert waits" });
  // a trend line drawn in the past, as drawn: between its ends only, so the core refuses it
  await press("^╱ Trend$");
  await clickAt(box.left + 250, box.top + 160);
  await clickAt(box.left + 450, box.top + 120);
  await pressIn("[data-draw-panel]", "^Alert when crossed$");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/alerts" && r.body.line), { what: "the line alert" });
  const lineAsk = (await asked("/api/alerts")).find((r) => r.body.line);
  assert.equal(lineAsk.body.line.extend, "none");
  assert.equal(lineAsk.ok, false);
  assert.match(lineAsk.error, /the line ends before now: it could never fire/);
  // on to the right it can fire: the same line, extended
  await pressIn("[data-draw-panel]", "^right$");
  await pressIn("[data-draw-panel]", "^Alert when crossed$");
  await page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().price_alerts ?? []).some((a) => a.line), { what: "the line alert once it is extended" });
  const sloped = (await state()).price_alerts.find((a) => a.line);
  assert.equal(sloped.line.extend, "right");
  assert.equal(sloped.note, "trend line");
  // a box: an alert on entering it; leaving it is refused while the price is inside
  await press("^▭ Box$");
  await clickAt(box.left + 500, box.top + 20);
  await clickAt(box.left + 620, box.top + 60);
  await pressIn("[data-draw-panel]", "^Alert on enter$");
  await page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().price_alerts ?? []).some((a) => a.zone), { what: "the zone alert" });
  const zone = (await state()).price_alerts.find((a) => a.zone);
  assert.equal(zone.zone.on, "enter");
  assert.ok(zone.zone.lo < zone.zone.hi);
  // a channel: its upper and lower edges, a note says which
  await press("^Channel$");
  await clickAt(box.left + 150, box.top + 170);
  await clickAt(box.left + 300, box.top + 150);
  await clickAt(box.left + 230, box.top + 90);
  await pressIn("[data-draw-panel]", "^right$");
  await pressIn("[data-draw-panel]", "^Alert when crossed$");
  await page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().price_alerts ?? []).filter((a) => /channel/.test(a.note)).length === 2, { what: "the channel's two alerts" });
  const edges = (await state()).price_alerts.filter((a) => /channel/.test(a.note)).map((a) => a.note);
  assert.deepEqual(edges.sort(), ["channel lower edge", "channel upper edge"]);
  // the alerts list says what each one is
  await page.evaluate(() => document.querySelector('[role="tab"][data-tab="alerts"]')?.click());
  // the price goes up through the horizontal line: its alert fires and the bell is filled
  await jump("HYPE", 1.06);
  await run(40);
  const fired = (await state()).price_alerts.find((a) => a.id === level.id);
  assert.ok(fired.fired_ms != null, "the line's alert fired");
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors.filter((e) => !/alert/i.test(e)), []);
  assert.ok(mark > 0);
});

test("alerts: the levels of a Fibonacci are chosen in a dialog, and a drawing that set alerts asks whether they go with it", { skip }, async () => {
  await openDesk();
  const box = await chartBox();
  await press("^Retr$");
  await clickAt(box.left + 200, box.top + 160);
  await clickAt(box.left + 420, box.top + 40);
  await pressIn("[data-draw-panel]", "^Alert levels");
  await page.waitFor(() => Boolean(document.querySelector("[data-fib-levels]")), { what: "the levels dialog" });
  const dialog = await text("[role='dialog']");
  assert.match(dialog, /0\.618/);
  assert.match(dialog, /Set 2 alerts/i, "0.5 and 0.618 start ticked");
  await page.click(findButton, "^Set 2 alerts$", "[role='dialog']");
  await page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().price_alerts ?? []).length === 2, { what: "the two level alerts" });
  const made = (await state()).price_alerts;
  const notes = made.map((a) => a.note).sort();
  assert.ok(notes.every((n) => /^fib (0\.5|0\.618)$/.test(n)), `notes: ${notes}`);
  await page.waitFor((n) => (JSON.parse(localStorage.getItem("kerf.chart.drawings:HYPE") ?? "[]")[0]?.alerts ?? []).length === n, { args: [made.length], what: "the drawing keeping its alerts" });
  assert.equal((await stored())[0].alerts.length, made.length, "the drawing keeps its alerts");
  // Delete asks: the alerts go with it when the box is ticked
  await pressIn("[data-draw-panel]", "^Delete$");
  await page.waitFor(() => Boolean(document.querySelector("[data-remove-alerts]")), { what: "the question about its alerts" });
  assert.match(await text("[role='dialog']"), /alert/);
  await page.click(findButton, "^Delete drawing$", "[role='dialog']");
  await page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().price_alerts ?? []).length === 0, { what: "the alerts removed with the drawing" });
  assert.equal((await stored()).length, 0);
  // a drawing with no alert goes without asking
  await press("^─ Line$");
  await clickAt(box.left + 400, box.top + 30);
  await page.evaluate(() => document.querySelector("[data-draw-panel] button[title^='Delete this drawing']").click());
  await frames();
  assert.equal((await stored()).length, 0);
  assert.equal(await page.evaluate(() => document.querySelector("[data-remove-alerts]")), null);
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});

// ---- style

test("style: a drawing's color, width and dash are chosen, a look is saved as a template, applied to another drawing and made the default of its tool, all kept in the browser", { skip }, async () => {
  await openDesk();
  const box = await chartBox();
  await press("^╱ Trend$");
  await clickAt(box.left + 250, box.top + 160);
  await clickAt(box.left + 450, box.top + 100);
  await page.click((c) => document.querySelector(`[data-draw-panel] [data-swatch="${c}"]`), "#c9aa7c");
  await pressIn("[data-draw-panel]", "^3$");
  await page.click(() => [...document.querySelectorAll("[data-draw-panel] [aria-label='Dash'] button")].find((b) => b.title === "dashed"));
  assert.deepEqual((await stored())[0].style, { color: "#c9aa7c", width: 3, dash: "dashed", label: true });
  // save the look under a name
  await openLook();
  await pressIn("[data-draw-panel]", "^Save look$");
  await setField("Template name", "Heavy sand");
  await pressIn("[data-draw-panel]", "^Save$");
  const book = JSON.parse(await page.evaluate(() => localStorage.getItem("kerf.chart.styles")));
  assert.equal(book.templates[0].name, "Heavy sand");
  assert.equal(book.templates[0].style.width, 3);
  // another trend line takes the template
  await press("^╱ Trend$");
  await clickAt(box.left + 300, box.top + 175);
  await clickAt(box.left + 520, box.top + 130);
  assert.equal((await stored())[1].style, undefined, "a new line starts as its tool does");
  await openLook();
  await page.evaluate(() => {
    const select = document.querySelector("[data-draw-panel] select[aria-label='Style template']");
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "Heavy sand");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await frames();
  assert.deepEqual((await stored())[1].style, { color: "#c9aa7c", width: 3, dash: "dashed", label: true });
  // the look of this one becomes what a trend line starts with
  await pressIn("[data-draw-panel]", "^Make default$");
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("kerf.chart.styles"))).defaults.trend.width, 3);
  await press("^╱ Trend$");
  await clickAt(box.left + 350, box.top + 60);
  await clickAt(box.left + 560, box.top + 30);
  assert.equal((await stored())[2].style.width, 3, "a new trend line starts with the default look");
  // it survives a reload
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("kerf.chart.styles"))).templates.length, 1);
  assert.equal(await noBoundary(), true);
});

// ---- a chart of a spread

test("a spread chart: the bars come from the desk with the spread, the Z-Score has its pane, a script runs on it, and its pair is opened, drawn and closed", { skip }, async () => {
  await openDesk({
    prefs: {
      "kerf.chart.scripts": JSON.stringify([[{ uid: "s1", name: "SMA", source: 'plot_line("SMA", sma(close, 10), "#4f8cff")', inputs: {}, hidden: false }], [], [], []]),
    },
  });
  await press("^Spread$");
  await page.waitFor(() => Boolean(document.querySelector("[data-spread-bar]")), { what: "the spread's controls" });
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/script/bars" && r.body.spread), { what: "the spread's bars" });
  const bars = (await asked("/api/script/bars")).find((r) => r.body.spread);
  assert.equal(bars.ok, true, bars.error);
  assert.equal(bars.body.coin, "HYPE");
  assert.equal(bars.body.spread.mode, "ratio");
  assert.ok(bars.body.spread.leg_b && bars.body.spread.leg_b !== "HYPE");
  assert.equal(bars.body.bars, 360);
  await page.waitFor(() => /spread:HYPE~/.test(document.querySelector("main [data-axis-rows]")?.dataset.chartMarket ?? ""), { what: "the chart of the spread" });
  const bars2 = Number(await dataset("chartBars"));
  assert.ok(bars2 > 50, `the spread has bars: ${bars2}`);
  // the Z-Score pane, with its window
  await page.waitFor(() => /Z-Score 50/.test(document.querySelector("main")?.innerText ?? ""), { what: "the Z-Score pane's label" });
  await setField("Z-Score window", 30, "[data-spread-bar]");
  await page.waitFor(() => /Z-Score 30/.test(document.querySelector("main")?.innerText ?? ""), { what: "the Z-Score window changed" });
  // a script of the chart runs on the spread
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/script/run" && r.body.spread), { what: "the script's run on the spread" });
  const scriptRun = (await asked("/api/script/run")).find((r) => r.body.spread);
  assert.equal(scriptRun.ok, true, scriptRun.error);
  assert.deepEqual(scriptRun.body.spread, bars.body.spread);
  // the editor runs on the chart's spread too, and a strategy (one market) is not offered on it
  await page.click(findButton, "^Scripts$", "body");
  await page.waitFor(() => [...document.querySelectorAll("button")].some((b) => /Run as strategy/i.test(b.textContent)), { what: "the editor's strategy button" });
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Run as strategy/i.test(b.textContent)).disabled), true, "a strategy trades one market");
  assert.match(await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Run as strategy/i.test(b.textContent)).title), /shows a spread/);
  // the editor took its room under the chart: the chart's card is laid out again a frame later (its tools in one line, the candles in what is left), and a
  // click is aimed once that is done (aimed before it, the press landed where the button had been)
  await page.waitFor(
    () => {
      const fit = document.querySelector("main [data-chart-fit]");
      return fit !== null && fit.scrollHeight <= fit.clientHeight;
    },
    { what: "the chart in the room the editor left it" },
  );
  await frames();
  // the difference with its weight, and the basis against a spot pair
  await pressIn("[data-spread-bar]", "^A - β·B$");
  // the weight's field is drawn with the mode: wait for it, as for everything else the page draws after a click
  await page.waitFor(() => document.querySelector('[data-spread-bar] input[aria-label="Beta"]') !== null, { what: "the Beta field of the difference" });
  await setField("Beta", 0.5, "[data-spread-bar]");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/script/bars" && r.body.spread?.mode === "diff" && r.body.spread.beta === 0.5), { what: "the difference's bars with its beta" });
  await pressIn("[data-spread-bar]", "^Basis$");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/script/bars" && r.body.spread?.mode === "basis_bps"), { what: "the basis' bars" });
  assert.match(await text("[data-spread-bar]"), /carry/, "the basis is not a pair of two perps");
  assert.equal(await page.evaluate(() => document.querySelector("[data-open-pair='long']")), null);
  // back to a ratio: the pair
  await pressIn("[data-spread-bar]", "^A / B$");
  await page.waitFor(() => Boolean(document.querySelector("[data-open-pair='long']")), { what: "the pair's buttons" });
  await page.evaluate(() => document.querySelector("[data-open-pair='long']").click());
  await page.waitFor(() => Boolean(document.querySelector("[data-pair-side]")), { what: "the pair's confirmation" });
  assert.match(await text("[data-pair-side]"), /LONG spread: buys HYPE, sells/);
  assert.equal((await asked("/api/pairs/start")).length, 0, "nothing was sent before the confirmation");
  await page.click(findButton, "Open long spread", "[role='dialog']");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/pairs/start"), { what: "the pair" });
  const [start] = await asked("/api/pairs/start");
  assert.equal(start.ok, true, start.error);
  assert.equal(start.body.leg_a, "HYPE");
  assert.equal(start.body.long_spread, true);
  assert.equal(start.body.hedge, "dollar_neutral");
  assert.equal(start.body.kind, "spread");
  // the pair that is open draws its entry on the chart, and can be closed from it
  await run(120);
  await page.waitFor(() => /PAIR ENTRY/.test(document.querySelector("main [data-axis-rows]")?.dataset.chartLines ?? ""), { what: "the pair's entry level", timeout: 20_000 });
  await page.waitFor(() => Boolean(document.querySelector("[data-close-pair]")), { what: "Close pair" });
  await page.evaluate(() => document.querySelector("[data-close-pair]").click());
  await page.waitFor(() => /Close pair #/i.test(document.querySelector("[role='dialog']")?.innerText ?? ""), { what: "the close confirmation" });
  await page.click(findButton, "Close pair \\(maker\\)", "[role='dialog']");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/pairs/close"), { what: "the close" });
  assert.equal((await asked("/api/pairs/close"))[0].ok, true);
  // a spread has no price to trade: the right-click opens nothing
  const box = await chartBox();
  await page.evaluate(
    (x, y) => document.querySelector("main [data-axis-rows]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 })),
    box.left + 300,
    box.top + 100,
  );
  await frames();
  assert.equal(await page.evaluate(() => document.querySelector("[data-chart-menu]")), null);
  // back to one market
  await press("^Spread$");
  await page.waitFor(() => !document.querySelector("[data-spread-bar]"), { what: "the controls gone" });
  assert.equal(await dataset("chartMarket"), "HYPE");
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});

test("a spread in each chart of four: the headers carry their own spread, and one chart's choice is not another's", { skip }, async () => {
  await openDesk({ prefs: { "kerf.chart.layout": "2" } });
  await page.waitFor(() => document.querySelectorAll("[data-chart-cell-header]").length === 2, { what: "two charts" });
  await page.evaluate(() => document.querySelector("[data-chart-cell-header='1'] [data-spread-toggle]").click());
  await page.waitFor(() => Boolean(document.querySelector("[data-spread-bar='1']")), { what: "the second chart's spread" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-spread-bar='0']")), null, "the first chart still shows its market");
  const configs = JSON.parse(await page.evaluate(() => localStorage.getItem("kerf.chart.spreads")));
  assert.equal(configs[0], null);
  assert.equal(configs[1].mode, "ratio");
  await page.waitFor(() => document.querySelectorAll("main [data-axis-rows]")[1]?.dataset.chartMarket?.startsWith("spread:"), { what: "the second chart on its spread" });
  assert.equal((await dataset("chartMarket", 0)).startsWith("spread:"), false);
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});

// ---- the screen at three sizes

test("the drawing panel, an R:R box and a spread's controls hold at 1920x1080, 1536x864 and 1280x720: nothing overflows, nothing overlaps", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  await pressIn("[data-draw-panel]", "^\\+ target$");
  await planReady();
  const defects = await layoutDefects("the R:R box panel");
  assert.deepEqual(defects, []);
  // the panel of a line with alerts and templates, and a spread's controls
  await openDesk();
  const box = await chartBox();
  await press("^Retr$");
  await clickAt(box.left + 200, box.top + 160);
  await clickAt(box.left + 420, box.top + 40);
  await openLook();
  await pressIn("[data-draw-panel]", "^Save look$");
  const withFib = await layoutDefects("the Fibonacci panel");
  assert.deepEqual(withFib, []);
  await press("^Spread$");
  await page.waitFor(() => Boolean(document.querySelector("[data-spread-bar]")), { what: "the spread's controls" });
  await pressIn("[data-spread-bar]", "^A - β·B$");
  assert.deepEqual(await layoutDefects("the spread's controls"), []);
  assert.equal(await noBoundary(), true);
  assert.deepEqual(page.errors, []);
});
