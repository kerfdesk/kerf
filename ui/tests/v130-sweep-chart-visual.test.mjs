// The chart with 1-click trading on (Shift+Click, Shift+Alt+Click, the right-click menu), EXECUTE on the R:R box and in the panel under the
// chart: one entry for each way to press twice (press-sweep.mjs), also when the price or the market changes between the clicks.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART, openChart, parts, read, yOfPrice } from "./chart-drive.mjs";
import { pressTool } from "./chart-tools.mjs";
import { ENTRY, wrong, line, slowPlan, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-chart");
});
after(async () => {
  await desk?.stop();
});

const mark = async () => (await desk.state()).selected.ctx.mark;
const chartReady = async () => {
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.post("/api/cancel-all", {});
  await desk.run(3);
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.chartPaneSize), { args: [CHART], what: "the chart" });
  await sleep(300);
};
const point = (factor) => async () => {
  const s = await read(desk);
  return { x: parts(s).pane.x, y: yOfPrice(s, (await mark()) * factor) };
};
const priceMoves = async () => desk.run(40);
const marketMoves = async () => {
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(1);
};
const armed = async () => {
  await openChart(desk);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(2);
};

test("the chart, Shift+Click: each gesture is one order", { skip }, async () => {
  await armed();
  const base = { prepare: chartReady, at: point(0.9994), modifiers: 8 };
  const same = await sweep(desk, { ...base, name: "the chart, Shift+Click", gestures: ["dbl", "two"] });
  const price = await sweep(desk, { ...base, name: "the chart, Shift+Click; the price moved", gestures: ["moved", "apart"], between: priceMoves });
  const market = await sweep(desk, { ...base, name: "the chart, Shift+Click; the market changed", gestures: ["moved", "apart"], between: marketMoves });
  assert.deepEqual([...wrong(same), ...wrong(price), ...wrong(market)], []);
});

test("the chart, Shift+Alt+Click (a stop entry): each gesture is one entry", { skip }, async () => {
  await armed();
  const base = { prepare: chartReady, at: point(1.002), modifiers: 8 | 1 };
  const same = await sweep(desk, { ...base, name: "the chart, Shift+Alt+Click", gestures: ["dbl", "two"] });
  const price = await sweep(desk, { ...base, name: "the chart, Shift+Alt+Click; the price moved", gestures: ["moved", "apart"], between: priceMoves });
  const market = await sweep(desk, { ...base, name: "the chart, Shift+Alt+Click; the market changed", gestures: ["moved", "apart"], between: marketMoves });
  assert.deepEqual([...wrong(same), ...wrong(price), ...wrong(market)], []);
});

test("the chart's menu, Buy limit: each gesture is one order", { skip }, async () => {
  await armed();
  const menu = async () => {
    await chartReady();
    await desk.page.evaluate(() => document.querySelector("[data-chart-menu]") && document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    const at = await point(0.9994)();
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "right", buttons: 2, clickCount: 1 });
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "right", buttons: 0, clickCount: 1 });
    await desk.page.waitFor(() => document.querySelector('[data-chart-menu] [data-menu-action="buy"]') !== null, { what: "the chart's menu" });
    const item = await desk.page.evaluate(() => {
      const b = document.querySelector('[data-chart-menu] [data-menu-action="buy"]');
      return { off: b.getAttribute("aria-disabled") === "true", text: b.innerText.replace(/\s+/g, " ") };
    });
    assert.equal(item.off, false, `the item is on: ${item.text}`);
  };
  const result = await sweep(desk, { name: "the chart's menu, Buy limit", prepare: menu, find: () => document.querySelector('[data-chart-menu] [data-menu-action="buy"]'), gestures: ["dbl", "two", "enter", "space", "tap"] });
  assert.deepEqual(wrong(result), [], line(result));
});

// the R:R box
const PANEL = "[data-draw-panel]";
const chartRect = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top };
  }, CHART);
const chartBoxes = () => desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartBoxes ?? "null"), CHART);
const planReady = () => desk.page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the numbers of the plan" });
const setField = (label, value) =>
  desk.page.evaluate(
    (l, v, s) => {
      const input = [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l);
      if (!input) throw new Error(`no field ${l}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    label,
    value,
    PANEL,
  );
const box = (oneClick) => async () => {
  await desk.open({ width: 1920, height: 1080 });
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candles" });
  await desk.run(4);
  if (oneClick) await desk.post("/api/oneclick/arm", { on: true });
  await pressTool(desk.page, findButton, "^Long$", "main");
  const rect = await chartRect();
  await desk.page.mouse("mouseMoved", rect.left + 300, rect.top + 100);
  await sleep(100);
  await desk.page.mouse("mousePressed", rect.left + 300, rect.top + 100);
  await desk.page.mouse("mouseReleased", rect.left + 300, rect.top + 100);
  await desk.frame();
  await planReady();
  const m = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").mid);
  await setField("TP1", m * 1.02);
  await setField("Stop", m * 0.99);
  await setField("Entry", m);
  await setField("Risk", 50);
  await planReady();
  await desk.page.waitFor(() => document.querySelector("[data-rr-execute]")?.disabled === false, { what: "EXECUTE is on" });
  await desk.run(4);
};
const chartExecute = async () => {
  let button;
  for (let i = 0; i < 60; i += 1) {
    button = (await chartBoxes())?.buttons.find((b) => b.action === "execute");
    if (button?.enabled) break;
    await desk.run(1);
    await sleep(80);
  }
  assert.ok(button?.enabled, `EXECUTE on the box is on: ${JSON.stringify(button)}`);
  const rect = await chartRect();
  return { x: rect.left + button.x + button.w / 2, y: rect.top + button.y + button.h / 2 };
};

test("EXECUTE on the R:R box: each gesture is one entry", { skip }, async () => {
  const same = await sweep(desk, { name: "EXECUTE on the R:R box", prepare: box(false), at: chartExecute, gestures: ["dbl", "two"] });
  const price = await sweep(desk, { name: "EXECUTE on the R:R box; the price moved", prepare: box(false), at: chartExecute, gestures: ["moved"], between: async () => desk.run(10) });
  // the plan of the box comes later than the second click, and later than the hold after the first order (U-27)
  const slow = await sweep(desk, { name: "EXECUTE on the R:R box; a slow plan", prepare: async () => (await box(false)(), slowPlan(desk.page, 300, 800)), at: chartExecute, gestures: ["dbl", "two"] });
  assert.deepEqual([...wrong(same), ...wrong(price), ...wrong(slow)], []);
});

for (const oneClick of [true, false]) {
  test(`EXECUTE of the R:R panel, 1-click ${oneClick ? "on: each gesture is one entry" : "off: one gesture asks and enters nothing"}`, { skip }, async () => {
    const result = await sweep(desk, { name: `EXECUTE of the R:R panel (1-click ${oneClick ? "on" : "off"})`, prepare: box(oneClick), find: () => document.querySelector("[data-rr-execute]"), gestures: ["dbl", "two", "enter", "space", "tap"], routes: ENTRY });
    assert.deepEqual(wrong(result, oneClick ? 1 : 0), [], line(result));
  });
}

// ---- the small ones of the new look (1.3.0)

const sentTo = (route) => desk.page.evaluate((r) => window.__KERF_SANDBOX__.requests.filter((q) => q.path === r).map((q) => ({ ok: q.ok, body: q.body })), route);
const pressAt = async (at, button, modifiers = 0) => {
  const held = button === "right" ? 2 : 1;
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, modifiers });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button, buttons: held, clickCount: 1, modifiers });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button, buttons: 0, clickCount: 1, modifiers });
};

/** The new desk at 1600x900 with 1-click on and the ticket sized by risk, its stop-loss 2 % under the price. */
const byRisk = async () => {
  const seen = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) };
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, prefs: seen });
  await chartReady();
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-advanced-item]") !== null, { what: "the More menu" });
  await desk.page.click(() => document.querySelector("[data-ticket-advanced-item]"));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-advanced]") !== null, { what: "the advanced settings" });
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket-advanced] button")].find((b) => /^risk \$$/i.test(b.textContent.trim())) ?? null);
  await desk.run(2);
  const found = await desk.page.evaluate(() => {
    const stop = [...document.querySelectorAll("[data-ticket-advanced] input")].find((i) => i.offsetParent !== null && i.placeholder === "required");
    stop?.setAttribute("data-test-stop", "");
    return Boolean(stop);
  });
  // the ticket fills in no risk of its own (v1.3.1): the person types it
  await desk.typeInto("[data-ticket] input", "100");
  assert.ok(found, "the field of the stop price");
  await desk.typeInto("[data-test-stop]", ((await mark()) * 0.98).toFixed(2));
  await desk.run(2);
  await sleep(400);
  await desk.page.evaluate(() => document.activeElement?.blur?.());
};

test("U-24: Shift+Click with a size by risk sends what the core says the risk is worth at that price, not the risk as dollars", { skip }, async () => {
  await byRisk();
  for (const [wait, modifiers, factor] of [
    [0, 8, 0.9994],
    [500, 8, 0.9992],
    [300, 8 | 1, 1.002],
  ]) {
    await sleep(700);
    await desk.dismissToasts();
    await desk.clearRequests();
    await slowPlan(desk.page, wait);
    const at = await point(factor)();
    await pressAt(at, "left", modifiers);
    await sleep(120);
    // the same place again while the core works the size out: still one order
    await pressAt(at, "left", modifiers);
    await sleep(wait + 700);
    await desk.run(1);
    const route = modifiers === 8 ? "/api/oneclick/order" : "/api/entry/start";
    const sent = (await sentTo(route)).filter((r) => r.ok);
    assert.equal(sent.length, 1, `${route}, the plan after ${wait} ms: ${JSON.stringify(await sentTo(route))}`);
    const plan = (await sentTo("/api/order/plan")).filter((r) => r.body.entry_px).at(-1).body;
    assert.deepEqual([plan.mode, plan.is_buy], ["risk_usd", true]);
    // the risk over 2 %, the fees in it: some forty times the risk; the exact figure is the core's
    const usd = Number(sent[0].body.usd);
    assert.ok(usd > plan.value * 20, `$${usd} for a risk of $${plan.value}`);
    const again = await desk.post("/api/order/plan", plan);
    assert.ok(Math.abs(again.notional_usd / usd - 1) < 0.001, `${usd} is the plan's ${JSON.stringify(again)}`);
    await desk.post("/api/cancel-all", {});
  }
  assert.deepEqual(desk.page.errors, []);
});

test("the chart's menu keeps what it said when it was opened: its market, and 1-click or the order form", { skip }, async () => {
  const BUY = '[data-chart-menu] [data-menu-action="buy"]';
  const openMenu = async () => {
    await chartReady();
    await pressAt(await point(0.9994)(), "right");
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [BUY], what: "the chart's menu" });
    await sleep(500);
    await desk.dismissToasts();
    await desk.clearRequests();
  };
  const buy = async () => {
    await desk.page.click((s) => document.querySelector(s), BUY);
    await sleep(300);
    await desk.run(1);
    return sentTo("/api/oneclick/order");
  };
  await armed();
  // another market comes to the chart while the menu is open: the order is for the one it was opened on, at its price
  await openMenu();
  const price = await mark();
  await marketMoves();
  const sent = await buy();
  assert.deepEqual(sent.map((r) => r.body.coin), ["HYPE"]);
  assert.ok(Math.abs(sent[0].body.px / price - 1) < 0.01, `${sent[0].body.px} for HYPE at ${price}`);
  // 1-click locked while the menu is open: nothing goes, in words
  await openMenu();
  await desk.post("/api/oneclick/arm", { on: false });
  await desk.run(1);
  assert.deepEqual(await buy(), []);
  assert.match(await desk.page.evaluate(() => document.body.innerText), /1-click not sent: it has been locked since the menu was opened/i);
  // opened locked, unlocked since: the row said that it opens the form, and it sends nothing
  await openMenu();
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(1);
  assert.deepEqual(await buy(), []);
  assert.deepEqual(desk.page.errors, []);
});
