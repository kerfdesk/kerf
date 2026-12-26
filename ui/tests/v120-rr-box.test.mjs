// KERF v1.2.0, brief B2 items 1 and 2: the Live R:R Box is ONE calculation for the panel under the chart and the label on the chart, and its
// EXECUTE is off when the order cannot be sent.
//   1. for a set of entry / stop / risk values, on the sandbox, the size and the notional the panel prints are the ones the chart's label prints, to
//      the last digit (the chart's own label is read from `data-chart-boxes`), also after the stop is dragged
//   2. a box whose order is under Hyperliquid's $10 minimum, or needs more margin than is free, has an EXECUTE that is `disabled` with `aria-disabled`,
//      says why in one line right under it (the same words on the chart), and a click on it sends no order; the chart's own EXECUTE is off too
// KERF_SHOTS=<folder> saves a screenshot of each size. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { probeLayout } from "./layout-probe.mjs";
import { pressTool } from "./chart-tools.mjs";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";
import { executeProblem, planProblem } from "../src/riskBox.ts";
import { panelLines, riskLive, sizingWords } from "../src/rrLive.ts";
import { fuse } from "./timed.mjs";

// ---- the calculation on its own: one size, one notional, one set of words

const RATES = { makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 };
const BOX = { kind: "long", entry: 64, stop: 63.36, targets: [{ px: 65.28, share: 100 }], risk: { mode: "usd", value: 0.9 }, equity: null, rates: RATES, szDecimals: 2, position: null, margin: { leverage: 10, maxLeverage: 10, cross: true, accountValue: null, otherMaintenanceUsd: 0 } };
const textOf = (lines) => lines.map((line) => line.map((part) => part.text).join(""));
const write = (live, sizing) => textOf(panelLines({ kind: "long", name: "HYPE", live, equity: 13.11, rates: RATES, fmtPx: (px) => px.toFixed(2), fmtSize: (n) => n.toFixed(2), sizing }));

test("a box given the plan's size is worked out for that size: the chart's label and the panel say the same size and notional, and the plan's loss is the loss", () => {
  const estimate = riskLive(BOX);
  const plan = { size: "1.25", notional_usd: 1.25 * 64, margin_ok: true, required_margin_usd: 8 };
  // the estimate counts the fees alone; the plan also counts the slippage of the stop's exit: several lots apart here
  // (v1.3: the stop's exit is a trigger order and pays the taker rate with no builder fee, so the same risk buys one lot more than before)
  assert.equal(estimate.size, 1.32);
  const planned = riskLive({ ...BOX, planned: { size: plan.size, notionalUsd: plan.notional_usd, lossUsd: 0.9, winUsd: 1.7 } });
  assert.equal(planned.size, 1.25, "the plan's size, as it is");
  assert.equal(planned.notionalUsd, 1.25 * 64);
  assert.equal(planned.riskUsd, 0.9, "the loss at the stop is the plan's");
  assert.equal(planned.stopNetUsd, -0.9);
  assert.equal(planned.winNetUsd, 1.7);
  const label = write(planned, { size: plan.size, notionalUsd: plan.notional_usd });
  assert.equal(label[0], "LONG 1.25 HYPE · $80.00", "the first line of the chart's panel");
  const words = sizingWords({ size: plan.size, notionalUsd: plan.notional_usd });
  assert.equal(label[0], `LONG ${words.size} HYPE · ${words.notional}`, "is the words the panel under the chart prints");
  assert.notEqual(write(estimate, null)[0], label[0], "the estimate said another size");
  // a notional of a thousand dollars and more is written the same way on both
  assert.equal(sizingWords({ size: "20909.16", notionalUsd: 1_340_482.4 }).notional, "$1,340,482");
  assert.equal(sizingWords({ size: "1.5", notionalUsd: 123.45 }).notional, "$123");
});

test("the box says why it cannot be sent in the words of EXECUTE: under the exchange's minimum, or more margin than is free", () => {
  const small = riskLive({ ...BOX, risk: { mode: "usd", value: 0.05 } });
  assert.equal(small.problem, "below Hyperliquid's $10 minimum order");
  const margin = riskLive({ ...BOX, risk: { mode: "usd", value: 5 }, margin: { ...BOX.margin, freeUsd: 9.08 } });
  assert.ok(margin.notionalUsd / 10 > 9.08);
  assert.match(margin.problem, /^needs \$[\d,.]+ of margin, \$9\.08 is free$/);
  assert.equal(riskLive({ ...BOX, risk: { mode: "usd", value: 5 }, margin: { ...BOX.margin, freeUsd: 1000 } }).problem, null, "margin that is free");
  assert.equal(riskLive({ ...BOX, risk: { mode: "usd", value: 5 } }).problem, null, "no free margin read: the box does not judge it");
  // the panel's button: the same words from the plan
  const ready = { spot: false, replay: false, link: true, stale: null, planError: "" };
  const plan = (over) => ({ size: "1", notional_usd: 64, required_margin_usd: 6.4, margin_ok: true, ...over });
  assert.equal(executeProblem({ ...ready, plan: plan({}), free: 9 }), null);
  assert.equal(executeProblem({ ...ready, plan: plan({ notional_usd: 7.7 }) }), small.problem);
  assert.equal(executeProblem({ ...ready, plan: plan({ margin_ok: false, required_margin_usd: 140252.44 }), free: 9.08 }), "needs $140,252.44 of margin, $9.08 is free");
  assert.equal(planProblem(plan({ size: "0" })), "the plan sizes this box to nothing: raise the risk or tighten the stop");
  // a plan whose margin is unread has no margin to be short of: it is not a problem of the plan
  assert.equal(planProblem(plan({ required_margin_usd: null, leverage: null, margin_ok: null })), null);
});

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-rr-box");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const CHART = "main [data-axis-rows]";
const PANEL = "[data-draw-panel]";
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));

async function openDesk(width = 1920, height = 1080, session = null) {
  await desk.open({ width, height });
  await GOT_IT();
  if (session) await desk.page.evaluate(session);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await desk.run(4);
}

const press = (pattern, scope = "main") => pressTool(desk.page, findButton, pattern, scope);
const chartRect = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, CHART);
const chartBoxes = () => desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartBoxes ?? "null"), CHART);
const stored = (coin = "HYPE") => desk.page.evaluate((key) => JSON.parse(localStorage.getItem(`kerf.chart.drawings:${key}`) ?? "[]"), coin);
const markOf = (coin = "HYPE") => desk.page.evaluate((c) => window.__KERF_SANDBOX__.desk().byCoin.get(c).mid, coin);

/** a click the chart takes for one: the pointer was seen to arrive at the place first */
async function clickAt(x, y) {
  await desk.page.mouse("mouseMoved", x, y);
  await sleep(100);
  await desk.page.mouse("mousePressed", x, y);
  await desk.page.mouse("mouseReleased", x, y);
  await desk.frame();
}

/** types into a field of the panel under the chart, the way a keyboard does for a controlled input */
const setField = (label, value) =>
  desk.page.evaluate(
    (l, v, s) => {
      const input = [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l);
      if (!input) throw new Error(`no field called ${l}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    label,
    value,
    PANEL,
  );

async function placeBox(side = "Long", dx = 300, dy = 100) {
  await press(`^${side}$`);
  // the chart is measured after the tool was armed: arming it can move the page
  const box = await chartRect();
  await clickAt(box.left + dx, box.top + dy);
  await planReady();
}

/** the panel has the plan's numbers (not "computing the plan…") */
const planReady = () => desk.page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the plan's numbers in the box's panel" });

/** The size and the notional as the panel under the chart writes them. */
const panelFigure = () =>
  desk.page.evaluate(() => ({
    size: document.querySelector("[data-rr-size] .text-fg")?.textContent ?? null,
    notional: document.querySelector("[data-rr-notional] .text-fg")?.textContent ?? null,
  }));

/** The size and the notional as the label on the chart writes them: the first line of the box's panel, "LONG 188.01 HYPE · $12,085". */
async function chartFigure() {
  const boxes = await chartBoxes();
  const line = Object.values(boxes?.panels ?? {})[0]?.[0] ?? "";
  const match = /^(?:LONG|SHORT) (\S+) HYPE · (\S+)$/.exec(line);
  return { line, size: match?.[1] ?? null, notional: match?.[2] ?? null };
}

/**
 * Waits until the chart's label has caught up with the panel (the plan answers once, and the page hands it to the chart on its next frame), then returns
 * both. A label that never agrees is reported with both, in full.
 */
async function bothFigures(what) {
  const until = Date.now() + fuse(6000);
  let panel;
  let chart;
  for (;;) {
    await planReady();
    await desk.run(2);
    panel = await panelFigure();
    chart = await chartFigure();
    if (panel.size !== null && panel.size === chart.size && panel.notional === chart.notional) return { panel, chart };
    if (Date.now() > until) assert.fail(`${what}: the panel says ${JSON.stringify(panel)}, the chart says ${JSON.stringify(chart)}`);
    await sleep(100);
  }
}

// ---- 1. one calculation

test("the size and the notional of the panel under the chart are the ones the chart's label writes, for several entries, stops and risks", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  const mark = await markOf();
  // a box that stands at every step: the stop and the target first, then the entry
  const cases = [
    { entry: mark, stop: mark * 0.99, risk: 50 },
    { entry: mark, stop: mark * 0.985, risk: 7 },
    { entry: mark * 1.002, stop: mark * 0.995, risk: 123.45 },
    // a risk so small that one lot is all it buys: the estimate and the plan (which counts the stop's slippage) part ways here
    { entry: mark, stop: mark * 0.99, risk: 0.9 },
    { entry: mark, stop: mark * 0.97, risk: 1.7 },
  ];
  for (const [i, c] of cases.entries()) {
    await setField("TP1", mark * 1.05);
    await setField("Stop", c.stop);
    await setField("Entry", c.entry);
    await setField("Risk", c.risk);
    const { panel, chart } = await bothFigures(`case ${i + 1}`);
    assert.equal(chart.size, panel.size, `case ${i + 1}: the size`);
    assert.equal(chart.notional, panel.notional, `case ${i + 1}: the notional`);
    // and both are the plan's own, for the same request
    const box = (await stored())[0];
    const plan = await desk.post("/api/order/plan", { coin: "HYPE", is_buy: true, mode: "risk_usd", value: c.risk, entry_px: box.a.px, stop_px: box.b.px, maker: true });
    assert.equal(Number(panel.size), Number(plan.size), `case ${i + 1}: the panel's size is the plan's`);
  }
  assert.deepEqual(errors(), []);
});

test("after the stop is dragged on the chart, the panel and the label still say one size and one notional", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  const before = await bothFigures("before the drag");
  const rect = await chartRect();
  const handle = JSON.parse(await desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartHandles ?? "[]", CHART)).find((item) => item.id === "stop");
  assert.ok(handle, "the box has a stop handle");
  await desk.page.drag(rect.left + handle.x, rect.top + handle.y, rect.left + handle.x, rect.top + handle.y + 26);
  await desk.frame();
  await sleep(120);
  // the stop went down: the same risk buys a smaller size
  await desk.page.waitFor((size) => Number(document.querySelector("[data-rr-size] .text-fg")?.textContent) < size, { args: [Number(before.panel.size)], what: "the plan of the wider stop" });
  const after = await bothFigures("after the drag");
  assert.notEqual(after.panel.size, before.panel.size, "the size moved with the stop");
  assert.equal(after.chart.size, after.panel.size);
  assert.equal(after.chart.notional, after.panel.notional);
  // the label's other money figures are the plan's too: the loss at the stop is the panel's Est. Max Loss
  const loss = /Est\. Max Loss \$([\d,.]+)/.exec(await desk.text("[data-rr-numbers]"))?.[1];
  const chartLines = Object.values((await chartBoxes()).panels)[0];
  assert.ok(chartLines.some((line) => line.includes(`SL -$${loss}`)), `the chart's net line carries the panel's loss $${loss}: ${chartLines.join(" | ")}`);
  assert.deepEqual(errors(), []);
});

// ---- 2. EXECUTE that cannot lie

/** the order requests of the page since the last clear: a plan is a question, a Smart Maker or a level entry is an order */
const orders = async () => [...(await desk.requests("/api/chase/start")), ...(await desk.requests("/api/entry/start"))];

/** the state of the panel's EXECUTE button, as a person and a screen reader see it */
const executeState = () =>
  desk.page.evaluate(() => {
    const button = document.querySelector("[data-rr-execute]");
    const reason = document.querySelector("[data-rr-execute-reason]");
    const r = button?.getBoundingClientRect();
    const under = reason?.getBoundingClientRect();
    return { disabled: button?.disabled ?? null, ariaDisabled: button?.getAttribute("aria-disabled") ?? null, reason: reason?.textContent.trim() ?? null, underButton: r && under ? under.top >= r.bottom - 1 && Math.abs(under.left - r.left) < 40 : null };
  });

/**
 * Where the panel, its EXECUTE and the chart above it stand, after the layout has followed the last change (the chart gives the panel its room a
 * frame after the panel's height changes), and whether the line that says how the box goes out is under the button.
 */
async function executePlace() {
  await desk.settled();
  await desk.frame();
  await desk.frame();
  return desk.page.evaluate(
    (chart, panel) => {
      const top = (selector) => Math.round(document.querySelector(selector)?.getBoundingClientRect().top ?? -1);
      const button = document.querySelector("[data-rr-execute]")?.getBoundingClientRect();
      const route = document.querySelector("[data-rr-execute-route]")?.getBoundingClientRect();
      return {
        panelTop: top(panel),
        buttonTop: top("[data-rr-execute]"),
        chartHeight: Math.round(document.querySelector(chart)?.getBoundingClientRect().height ?? -1),
        routeUnderButton: button && route ? route.top >= button.bottom - 1 && Math.abs(route.left - button.left) < 40 : null,
      };
    },
    CHART,
    PANEL,
  );
}

/** the chart's own EXECUTE, where the last frame drew it; with `until`, waits (a few seconds) until the box's lines on the chart satisfy it: the plan reaches the chart a frame after the panel */
async function chartExecute(until = null) {
  const stop = Date.now() + fuse(6000);
  for (;;) {
    const boxes = await chartBoxes();
    const button = boxes?.buttons.find((b) => b.action === "execute");
    const found = { ...button, line: Object.values(boxes?.panels ?? {})[0]?.join(" | ") ?? "" };
    if (until === null || until(found) || Date.now() > stop) return found;
    await desk.run(1);
    await sleep(80);
  }
}

/** Presses the chart's EXECUTE 3 px inside its right edge and holds: a new candle then takes the button from under the finger. Returns where it is held. */
async function holdUntilMoved() {
  const rect = await chartRect();
  const on = await chartExecute((b) => b.enabled === true);
  assert.equal(on.enabled, true, "EXECUTE is on before the press");
  const at = { x: rect.left + on.x + on.w - 3, y: rect.top + on.y + on.h / 2 };
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await sleep(100);
  await desk.page.mouse("mousePressed", at.x, at.y);
  for (let i = 0; i < 400; i += 1) {
    const now = (await chartBoxes())?.buttons.find((b) => b.action === "execute");
    if (now && at.x - rect.left > now.x + now.w) return { at, now };
    await desk.run(8);
  }
  assert.fail("no new candle moved the box");
}

test("Execute stays where it is while another risk is worked out and when its figures are longer", { skip }, async () => {
  const figures = (what) => desk.page.waitFor(() => document.querySelector("[data-rr-size]") !== null, { what });
  const heights = [];
  for (const width of [1280, 1440, 1920]) {
    await openDesk(width, 900);
    await placeBox("Long");
    await setField("Risk", 60);
    await figures(`${width}: the figures of $60`);
    const before = await executePlace();
    await setField("Risk", 240);
    const during = await executePlace();
    await figures(`${width}: the figures of $240`);
    const after = await executePlace();
    heights.push({ width, before: before.buttonTop, during: during.buttonTop, after: after.buttonTop });
  }
  for (const at of heights) assert.deepEqual([at.during, at.after], [at.before, at.before], `${at.width}: Execute moved: ${JSON.stringify(heights)}`);
  assert.deepEqual(errors(), []);
});

test("a new candle moves the box under a finger that holds EXECUTE: the order of the press goes, once", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  await desk.clearRequests();
  const { at } = await holdUntilMoved();
  await desk.page.mouse("mouseReleased", at.x, at.y);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => /^\/api\/(chase|entry)\/start$/.test(r.path)), { what: "the order of the press" });
  await desk.run(4);
  assert.equal((await orders()).length, 1);
  assert.deepEqual(errors(), []);
});

test("a finger drawn away from EXECUTE before it comes up takes the press back", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  await desk.clearRequests();
  const { at } = await holdUntilMoved();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x + 40, y: at.y + 60, button: "left", buttons: 1 });
  await desk.page.mouse("mouseReleased", at.x + 40, at.y + 60);
  await desk.run(8);
  await sleep(300);
  assert.equal((await orders()).length, 0);
  assert.deepEqual(errors(), []);
});

test("EXECUTE that went off while it was held sends nothing and says why", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  const mark = await markOf();
  await setField("TP1", mark * 1.02);
  await setField("Stop", mark * 0.99);
  await setField("Entry", mark);
  await setField("Risk", 50);
  await bothFigures("before the press");
  await desk.clearRequests();
  const rect = await chartRect();
  const on = await chartExecute((b) => b.enabled === true);
  const at = { x: rect.left + on.x + on.w / 2, y: rect.top + on.y + on.h / 2 };
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await sleep(100);
  await desk.page.mouse("mousePressed", at.x, at.y);
  await setField("Risk", 0.05);
  const off = await chartExecute((b) => b.enabled === false);
  assert.equal(off.enabled, false, "the order fell under the minimum");
  await desk.page.mouse("mouseReleased", at.x, at.y);
  await desk.page.waitFor(() => [...document.querySelectorAll('[role="status"], [role="alert"]')].some((e) => /R:R box not placed: below Hyperliquid's \$10 minimum order/.test(e.innerText)), { what: "the word about the press" });
  assert.equal((await orders()).length, 0);
  assert.deepEqual(errors(), []);
});

test("an order under Hyperliquid's $10 minimum: EXECUTE is disabled with aria-disabled, says why right under itself, and a click sends nothing", { skip }, async () => {
  await openDesk();
  await placeBox("Long");
  const mark = await markOf();
  await setField("TP1", mark * 1.02);
  await setField("Stop", mark * 0.99);
  await setField("Entry", mark);
  // a normal risk first: EXECUTE is on, nothing is said under it
  await setField("Risk", 50);
  await planReady();
  await desk.page.waitFor(() => document.querySelector("[data-rr-execute]")?.disabled === false, { what: "EXECUTE ready" });
  assert.equal((await executeState()).reason, null, "an order that can be sent has no refusal under its button");
  // how the box goes out is said on the line under the button, where the reason of a button that is off stands
  const on = await executePlace();
  assert.equal(on.routeUnderButton, true, `the route is on the line under the button: ${JSON.stringify(on)}`);
  // a risk that buys $4 of notional: the exchange refuses it
  await setField("Risk", 0.03);
  await desk.page.waitFor(() => /below Hyperliquid's \$10 minimum order/.test(document.querySelector("[data-rr-execute-reason]")?.textContent ?? ""), { what: "the reason under EXECUTE" });
  const state = await executeState();
  assert.equal(state.disabled, true, "disabled");
  assert.equal(state.ariaDisabled, "true", "and said so to a screen reader");
  assert.equal(state.reason, "below Hyperliquid's $10 minimum order");
  assert.equal(state.underButton, true, "the line is right under the button");
  // The panel keeps its height as EXECUTE turns off: the button and the fields do not move under the pointer. (With the route beside the button
  // and the reason under it the panel was a line taller while the button was off; the chart gave and took that room a frame later, so the whole
  // panel moved 18 px the moment EXECUTE turned on - a click measured in that frame missed the button. Seen in the full suite under load.)
  const off = await executePlace();
  assert.deepEqual([off.panelTop, off.buttonTop, off.chartHeight], [on.panelTop, on.buttonTop, on.chartHeight], `nothing moved as EXECUTE turned off: ${JSON.stringify({ on, off })}`);
  assert.equal(off.routeUnderButton, null, "the reason stands in the route's place");
  // the chart says the same, and its EXECUTE is off
  const onChart = await chartExecute((found) => found.line.includes("below Hyperliquid's $10 minimum order"));
  assert.equal(onChart.enabled, false, `the chart's EXECUTE is off: ${onChart.line}`);
  assert.ok(onChart.line.includes("below Hyperliquid's $10 minimum order"), `the same words on the chart: ${onChart.line}`);
  // a real click on the button sends nothing, and opens no dialog
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-rr-execute]"));
  await desk.run(2);
  assert.deepEqual(await orders(), [], "no order left");
  assert.equal(await desk.exists("[data-rr-confirm]"), false, "no confirmation either");
  // and a click on the chart's EXECUTE sends no order (it may ask the desk to plan again, which places nothing)
  const rect = await chartRect();
  await clickAt(rect.left + onChart.x + onChart.w / 2, rect.top + onChart.y + onChart.h / 2);
  await desk.run(2);
  assert.deepEqual(await orders(), [], "no order left from the chart's button either");
  assert.equal(await desk.exists("[data-rr-confirm]"), false);
  // a risk the exchange takes: back on, the words gone
  await setField("Risk", 50);
  await planReady();
  await desk.page.waitFor(() => document.querySelector("[data-rr-execute]")?.disabled === false && document.querySelector("[data-rr-execute-reason]") === null, { what: "EXECUTE ready again" });
  assert.equal((await chartExecute((found) => found.enabled === true)).enabled, true, "the chart's EXECUTE is on again");
  const again = await executePlace();
  assert.deepEqual(again, on, `and nothing moved as it turned on again: ${JSON.stringify({ on, again })}`);
  assert.deepEqual(errors(), []);
});

test("an order that needs more margin than is free: EXECUTE is disabled and says `needs $X of margin, $Y is free`, on the panel and on the chart", { skip }, async () => {
  // the account says $9.08 free (the page's figure of the core's `withdrawable`): the plan of the sandbox asks for far more
  await openDesk(1920, 1080, () => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.session ? { ...message, session: { ...message.session, withdrawable: 9.08 } } : message);
  });
  await desk.run(4);
  await placeBox("Long");
  const mark = await markOf();
  await setField("TP1", mark * 1.02);
  await setField("Stop", mark * 0.99);
  await setField("Entry", mark);
  // a risk that buys more than $1M of notional: more margin than the account (the sandbox's $100k) has
  await setField("Risk", 15000);
  await planReady();
  await desk.page.waitFor(() => /of margin/.test(document.querySelector("[data-rr-execute-reason]")?.textContent ?? ""), { what: "the margin reason under EXECUTE" });
  const state = await executeState();
  assert.equal(state.disabled, true);
  assert.equal(state.ariaDisabled, "true");
  assert.match(state.reason, /^needs \$[\d,.]+ of margin, \$9\.08 is free$/);
  const onChart = await chartExecute((found) => found.line.includes(state.reason));
  assert.equal(onChart.enabled, false, onChart.line);
  assert.ok(onChart.line.includes(state.reason), `the chart has the same words: ${JSON.stringify(state.reason)} not in ${onChart.line}`);
  // the plan's own warning is not said a second time next to it
  assert.doesNotMatch(await desk.text("[data-rr-numbers]") + (await desk.text("[data-rr-warnings]")), /\$[\d,.]+ of margin at \d+x/);
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-rr-execute]"));
  await desk.run(2);
  assert.deepEqual(await orders(), [], "no order left");
  assert.deepEqual(errors(), []);
});

// ---- the three screens

for (const [width, height] of SIZES) {
  test(`${width}x${height}: a box that cannot be sent shows its reason under a grey EXECUTE and nothing is cut, covered or scrolled sideways`, { skip }, async () => {
    await openDesk(width, height);
    // the chart pane of a short window is small: the box goes where there is pane
    await placeBox("Long", 260, height < 800 ? 50 : 90);
    const mark = await markOf();
    await setField("TP1", mark * 1.02);
    await setField("Stop", mark * 0.99);
    await setField("Entry", mark);
    await setField("Risk", 0.03);
    await desk.page.waitFor(() => /below Hyperliquid's \$10 minimum order/.test(document.querySelector("[data-rr-execute-reason]")?.textContent ?? ""), { what: "the reason" });
    // the column the panel stands in scrolls (a short window): the reason is brought into view, and the button with it
    await desk.page.evaluate(() => document.querySelector("[data-rr-execute-reason]")?.scrollIntoView({ block: "nearest" }));
    await desk.settled();
    const fit = await desk.page.evaluate(() => {
      const button = document.querySelector("[data-rr-execute]").getBoundingClientRect();
      const reason = document.querySelector("[data-rr-execute-reason]").getBoundingClientRect();
      const panel = document.querySelector("[data-draw-panel]").getBoundingClientRect();
      // the nearest ancestor that scrolls: both the button and its reason are inside what it shows
      let host = document.querySelector("[data-rr-execute]").parentElement;
      while (host && host !== document.body && !/(auto|scroll)/.test(getComputedStyle(host).overflowY)) host = host.parentElement;
      const view = host && host !== document.body ? host.getBoundingClientRect() : { top: 0, bottom: innerHeight };
      return {
        inside: reason.left >= panel.left - 1 && reason.right <= panel.right + 1 && button.left >= panel.left - 1 && button.right <= panel.right + 1,
        below: reason.top >= button.bottom - 1,
        shown: button.top >= view.top - 1 && reason.bottom <= view.bottom + 1,
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    });
    assert.equal(fit.inside, true, "the button and its reason are inside the panel");
    assert.equal(fit.below, true, "the reason is under the button");
    assert.equal(fit.shown, true, "the button and its reason are both in view");
    assert.equal(fit.sideways, false, "no horizontal scroll");
    assert.deepEqual(await desk.page.evaluate(probeLayout), [], `${width}x${height}: the layout holds`);
    await shot(`rr-disabled-${width}x${height}`);
    assert.deepEqual(errors(), []);
  });
}

// ---- the panel of the selected box is in view under the chart, and the chart above it is whole

/** The candles an R:R box asks for (`RR_BOX_MIN_PX` of src/components/ChartDock.tsx, which node cannot import). */
const RR_BOX_MIN_PX = 340;

/** Where the chart, the box it fits in, the panel of the selected drawing and the centre column stand: read as the page is, nothing scrolled for it. */
const panelPlace = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const fit = wrap.closest("[data-chart-fit]");
    const column = document.querySelector("[data-center-column]");
    const card = document.querySelector("[data-classic-chart]");
    const panel = document.querySelector("main [data-draw-panel]");
    const execute = document.querySelector("[data-rr-execute]");
    const tabs = document.querySelector("[data-bottom-tabs]").getBoundingClientRect();
    const w = wrap.getBoundingClientRect();
    const f = fit.getBoundingClientRect();
    const c = column.getBoundingClientRect();
    const p = panel?.getBoundingClientRect() ?? null;
    const taken = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.top >= c.top - 0.5 && r.bottom <= Math.min(c.bottom, tabs.top, innerHeight) + 0.5 && (at === el || el.contains(at));
    };
    const boxes = JSON.parse(wrap.dataset.chartBoxes ?? "null");
    return {
      chart: Math.round(w.height),
      // the chart's own box does not scroll and stands at its top: no candle is under its edge
      fitMore: fit.scrollHeight - fit.clientHeight,
      fitTop: fit.scrollTop,
      chartWhole: w.top >= f.top - 0.5 && w.bottom <= f.bottom + 0.5,
      panel: p ? { height: Math.round(p.height), under: p.top >= w.bottom - 0.5, inBox: p.bottom <= f.bottom + 0.5 } : null,
      columnMore: column.scrollHeight - column.clientHeight,
      execute: taken(execute),
      dense: card.dataset.dense !== undefined,
      least: card.style.minHeight,
      // the buttons the chart draws on its boxes: each is on the chart's own canvas, where a click reaches it
      buttons: (boxes?.buttons ?? []).map((b) => {
        const x = w.left + b.x + b.w / 2;
        const y = w.top + b.y + b.h / 2;
        const at = document.elementFromPoint(x, y);
        return { id: b.id, action: b.action, x, y, onChart: at?.tagName === "CANVAS" && wrap.contains(at) };
      }),
    };
  }, CHART);

/** The chart where it stands, with nothing scrolled for the measure. */
const chartPlace = () =>
  desk.page.evaluate((selector) => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, CHART);

for (const [width, height] of SIZES) {
  const size = `${width}x${height}`;
  test(`${size}: a box drawn by one click has its panel under the chart at once: the chart's own box does not scroll, no candle is cut and the candles keep ${RR_BOX_MIN_PX} px, the tools stay as they were; ${width === 1920 ? "EXECUTE is in view with nothing scrolled" : "the centre column scrolls to EXECUTE"}; the box's own x gives the chart its room back`, { skip }, async () => {
    await openDesk(width, height);
    await desk.settled();
    const before = await panelPlace();
    assert.deepEqual({ panel: before.panel, fitMore: before.fitMore, columnMore: before.columnMore }, { panel: null, fitMore: 0, columnMore: 0 });
    // the tool, then one click on the chart: nothing is scrolled by the test from here on
    await press("^Long$");
    const at = await chartPlace();
    await clickAt(at.left + 260, at.top + (height < 800 ? 50 : 90));
    await planReady();
    await desk.settled();
    await desk.frame();
    const drawn = await panelPlace();
    assert.ok(drawn.panel, "the panel of the box");
    assert.deepEqual({ fitMore: drawn.fitMore, fitTop: drawn.fitTop, chartWhole: drawn.chartWhole }, { fitMore: 0, fitTop: 0, chartWhole: true }, `${size}: the chart's box does not scroll and the chart is whole in it (${JSON.stringify(drawn)})`);
    assert.deepEqual({ under: drawn.panel.under, inBox: drawn.panel.inBox }, { under: true, inBox: true }, "the panel stands under the chart, inside the chart's box");
    assert.ok(drawn.chart >= RR_BOX_MIN_PX, `${size}: the candles keep ${drawn.chart} px with the panel under them`);
    assert.equal(drawn.dense, before.dense, "the chart's tools are laid out as they were before the box was drawn");
    assert.equal(drawn.buttons.length, 3, "EXECUTE, flip and x on the box");
    assert.ok(drawn.buttons.every((b) => b.onChart), `every button of the box is on the chart (${JSON.stringify(drawn.buttons)})`);
    if (width === 1920) {
      assert.equal(drawn.columnMore, 0, "1920x1080: the centre column does not scroll for the panel");
      assert.equal(drawn.execute, true, "1920x1080: EXECUTE is in view and takes the click, with nothing scrolled");
    } else {
      // a short window: the card keeps the candles' room and the panel's, and the column scrolls to the rest (as it always did)
      assert.ok(drawn.columnMore > 0, `${size}: the centre column scrolls (${drawn.columnMore} px)`);
      const seen = await desk.page.evaluate(() => {
        const column = document.querySelector("[data-center-column]");
        const button = document.querySelector("[data-rr-execute]");
        column.scrollTop += button.getBoundingClientRect().bottom - column.getBoundingClientRect().bottom + 8;
        const r = button.getBoundingClientRect();
        const c = column.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { inColumn: r.top >= c.top && r.bottom <= c.bottom, takesClick: hit === button || button.contains(hit) };
      });
      assert.deepEqual(seen, { inColumn: true, takesClick: true }, `${size}: the column scrolls EXECUTE into view`);
      const scrolled = await panelPlace();
      assert.deepEqual({ fitMore: scrolled.fitMore, fitTop: scrolled.fitTop }, { fitMore: 0, fitTop: 0 }, "the chart's own box still does not scroll");
      await desk.page.evaluate(() => {
        document.querySelector("[data-center-column]").scrollTop = 0;
      });
      await desk.frame();
    }
    console.log(`# ${size}: with an R:R box selected the candles keep ${drawn.chart} px (${before.chart} px without a box), its panel is ${drawn.panel.height} px under them, the column scrolls ${drawn.columnMore} px`);
    await shot(`rr-panel-in-view-${size}`);
    // the box's own x, pressed on the chart with the mouse alone: the box and its panel are gone, and the chart has the room it had
    const close = (await panelPlace()).buttons.find((b) => b.action === "close");
    await clickAt(close.x, close.y);
    await desk.page.waitFor(() => document.querySelector("main [data-draw-panel]") === null, { what: "the panel gone with its box" });
    assert.deepEqual(await stored(), []);
    await desk.page.waitFor((selector, want) => Math.round(document.querySelector(selector).getBoundingClientRect().height) === want, { args: [CHART, before.chart], what: `the chart ${before.chart} px tall again` });
    const gone = await panelPlace();
    assert.deepEqual({ fitMore: gone.fitMore, columnMore: gone.columnMore, dense: gone.dense, least: gone.least }, { fitMore: 0, columnMore: 0, dense: before.dense, least: before.least });
    assert.deepEqual(errors(), []);
  });
}

test("1920x1080: an earlier box and a new one selected beside it: every button of both is on the chart, and each box's own x removes it with the mouse alone; the panel of a trendline stands under the chart as well", { skip }, async () => {
  await openDesk(1920, 1080);
  await desk.settled();
  const before = await panelPlace();
  // the first box, then a click on the empty chart lets go of it
  await press("^Long$");
  let at = await chartPlace();
  await clickAt(at.left + 160, at.top + 90);
  await planReady();
  const first = (await stored())[0].id;
  at = await chartPlace();
  await clickAt(at.left + at.width - 260, at.top + at.height - 70);
  await desk.page.waitFor(() => document.querySelector("main [data-draw-panel]") === null, { what: "the first box let go of" });
  assert.equal((await stored()).length, 1, "the click on the empty chart drew nothing and removed nothing");
  // the second, which stays selected: its panel is under the chart
  await press("^Long$");
  at = await chartPlace();
  await clickAt(at.left + 640, at.top + 110);
  await planReady();
  await desk.settled();
  await desk.frame();
  const both = await panelPlace();
  assert.equal((await stored()).length, 2);
  assert.deepEqual(
    { fitMore: both.fitMore, fitTop: both.fitTop, chartWhole: both.chartWhole, columnMore: both.columnMore, execute: both.execute },
    { fitMore: 0, fitTop: 0, chartWhole: true, columnMore: 0, execute: true },
    JSON.stringify(both),
  );
  assert.equal(both.buttons.length, 6, "three buttons on each box");
  assert.ok(both.buttons.every((b) => b.onChart), `every button of both boxes is on the chart (${JSON.stringify(both.buttons)})`);
  await shot("rr-two-boxes-1920x1080");
  // the earlier box's x: it goes, the new box stays selected with its panel
  const close = both.buttons.find((b) => b.id === first && b.action === "close");
  await clickAt(close.x, close.y);
  await desk.page.waitFor((id) => !(localStorage.getItem("kerf.chart.drawings:HYPE") ?? "").includes(id), { args: [first], what: "the earlier box removed by its x" });
  assert.equal((await stored()).length, 1);
  assert.equal(await desk.count("main [data-draw-panel]"), 1, "the new box is still selected");
  // and the new box's own
  const last = (await panelPlace()).buttons.find((b) => b.action === "close");
  await clickAt(last.x, last.y);
  await desk.page.waitFor(() => document.querySelector("main [data-draw-panel]") === null, { what: "the panel gone with the last box" });
  assert.deepEqual(await stored(), []);
  await desk.page.waitFor((selector, want) => Math.round(document.querySelector(selector).getBoundingClientRect().height) === want, { args: [CHART, before.chart], what: `the chart ${before.chart} px tall again` });

  // a trendline (two clicks): its panel floats over the chart's lower edge (v1.2.1), so the candles keep their room and nothing moves
  await press("^╱ Trend$");
  at = await chartPlace();
  await clickAt(at.left + 250, at.top + 180);
  await clickAt(at.left + 330, at.top + 170);
  await desk.page.waitFor(() => document.querySelector("main [data-draw-panel]") !== null, { what: "the panel of the trendline" });
  await desk.settled();
  await desk.frame();
  const trend = await panelPlace();
  assert.deepEqual(
    { fitMore: trend.fitMore, fitTop: trend.fitTop, chartWhole: trend.chartWhole, under: trend.panel.under, inBox: trend.panel.inBox, columnMore: trend.columnMore, dense: trend.dense },
    { fitMore: 0, fitTop: 0, chartWhole: true, under: false, inBox: true, columnMore: 0, dense: before.dense },
    JSON.stringify(trend),
  );
  // the candles keep every px they had: the panel is over their lower edge, not under them
  assert.ok(Math.abs(before.chart - trend.chart) <= 1, `the chart is ${trend.chart} px with the panel of a trendline, ${before.chart} px without it`);
  assert.deepEqual(errors(), []);
});
