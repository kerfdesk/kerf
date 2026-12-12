// What floats over the chart, and the legend under it (1.2.3). The legend is a row of chips over the candles' bottom left corner ("i 1" for the notes, one chip
// for each order flow layer that is on). A menu, a popover or a panel that opens over the chart is a layer above it: where one covers a chip, a pointer meets the
// layer and never the chip, hovering it opens no legend and a press on it keeps none open. The layout check (layout-probe.mjs) lets a layer's control stand over a
// control of the page only when the layer is what a pointer meets there, and names a chip that is on top of one.
//
// Each layer is moved onto the first chip (a layer stands where its person put it, and this is where the legend is), then the browser itself says what is at the
// chip's middle (`elementFromPoint`) and the real pointer is sent there. The layers: the chart's right-click menu, the "More tools" popover, an overlay's
// threshold popover on the classic page; the Draw and Indicators menus, the tools panel and the panel of a selected drawing over a workspace's chart.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";
import { pressTool } from "./chart-tools.mjs";
import { CHART } from "./chart-drive.mjs";
import { workspacePrefs } from "./chart-lab.mjs";
import { probeLayout } from "./layout-probe.mjs";
import { presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-layers");
});

after(async () => {
  await desk?.stop();
});

const FIVE_ON = JSON.stringify({ v: 1, walls: { on: true }, liq: { on: true }, ghost: { on: true, venue: "auto" }, bubbles: { on: true }, fills: { on: true } });
/**
 * The order flow layers on, two charts on the classic page, the overlays on (they make the threshold carets), and the Liquidation magnets study: while X-Ray is not feeding it
 * the chart says so in a note ("magnets: ..."), which is the legend's notes chip for as long as the desk runs, whatever the recording has covered by then (the notes about the
 * flow go as soon as it covers the range on show, and how soon that is depends on the machine).
 */
const LEGEND_PREFS = { "kerf.chart.flow": "cvd,footprint,vpvr,heatmap", "kerf.chart.layout": "2", "kerf.chart.overlays": FIVE_ON, "kerf.demo.feeds": "on", "kerf.chart.analysis": "magnets" };

const frames = () => desk.frame();
const press = (pattern, scope = "main") => pressTool(desk.page, findButton, pattern, scope);
const chartBox = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, CHART);

/** the classic page: the Smart Maker tab with the candles */
const openClassic = () =>
  withChip(async () => {
    await desk.open({ prefs: LEGEND_PREFS });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await press("^Candles$");
    await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
    await desk.run(400);
  });

/** a workspace with the chart of HYPE in a panel of its own (the CLEAN preset) */
const openWorkspace = () =>
  withChip(async () => {
    await desk.open({ workspace: true, prefs: { ...workspacePrefs(presetWorkspace("clean"), "Clean"), ...LEGEND_PREFS } });
    await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.chartPaneSize), { args: [CHART], what: "the chart of the workspace" });
    await desk.run(400);
  });

/**
 * The legend's notes chip is there while the chart has something to say about its flow ("reading the recording...", or that the desk did not record the range on show);
 * once the recording covers the range the notes go and the chip with them, and how soon that is depends on how fast the machine answers. So a desk that has no chip a few
 * seconds after it opened is opened again (three times at most) rather than the test taking a chip for granted; the simulated clock is not run on while waiting.
 */
async function withChip(open) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await open();
    const until = Date.now() + 8_000;
    const shown = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-legend-chip]")].some((c) => c.offsetParent !== null));
    while (Date.now() < until && !(await shown())) await sleep(200);
    if (await shown()) return;
  }
  assert.fail("the desk opened three times and the legend never had a chip");
}

/** a right-click `dx`, `dy` px into the first chart */
const rightClickAt = async (dx, dy) => {
  const box = await chartBox();
  await desk.page.evaluate(
    (selector, x, y) => document.querySelector(selector).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2 })),
    CHART,
    box.left + dx,
    box.top + dy,
  );
};
const clickOn = (selector) => desk.page.click((s) => document.querySelector(s), selector);

/** The box of the first legend chip on the page and its words (taken before a layer opens: the tools panel hides the legend while it is open). */
const legendChip = () =>
  desk.page.evaluate(() => {
    const chip = [...document.querySelectorAll("[data-legend-chip]")].find((c) => c.offsetParent !== null);
    const r = chip.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, text: chip.textContent.trim() };
  });

/**
 * Puts the layer's box over the chip (8 px wider and higher all round) and says what the browser finds at the chip's middle. The layer keeps its place: a
 * layer that places itself under its button (a popover) would put itself back at its next render, so an observer puts it here again.
 */
const coverChip = (selector, r) =>
  desk.page.evaluate((sel, r) => {
    const layer = document.querySelector(sel);
    const base = layer.offsetParent?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const pin = { left: `${r.left - 8 - base.left}px`, top: `${r.top - 8 - base.top}px`, right: "auto", bottom: "auto" };
    const hold = () => {
      if (layer.style.left !== pin.left || layer.style.top !== pin.top) Object.assign(layer.style, pin);
    };
    Object.assign(layer.style, pin);
    new MutationObserver(hold).observe(layer, { attributes: true, attributeFilter: ["style"] });
    const l = layer.getBoundingClientRect();
    const x = (r.left + r.right) / 2;
    const y = (r.top + r.bottom) / 2;
    const met = document.elementFromPoint(x, y);
    return { x, y, covers: l.left <= r.left && l.top <= r.top && l.right >= r.right && l.bottom >= r.bottom, position: getComputedStyle(layer).position, inLayer: Boolean(met && layer.contains(met)), onChip: Boolean(met?.closest("[data-legend-row]")) };
  }, selector, r);

/** which legend is open (a hover or a press opens one), and the presses and clicks that have reached a chip since `watchChips` */
const legendState = () => desk.page.evaluate(() => ({ open: [...document.querySelectorAll("[data-flow-note]")].map((n) => n.dataset.legendOpen).find(Boolean) ?? null, reached: window.__chipEvents.length }));
const watchChips = () =>
  desk.page.evaluate(() => {
    window.__chipEvents = [];
    for (const type of ["mousedown", "mouseup", "click"]) window.addEventListener(type, (event) => event.target instanceof Element && event.target.closest("[data-legend-row]") && window.__chipEvents.push(type), true);
  });

/** What each layer needs to be open. */
const CLASSIC = [
  { name: "the chart's right-click menu", selector: "[data-chart-menu]", open: () => rightClickAt(500, 60) },
  { name: "the More tools popover", selector: "[data-chart-popover]", open: () => clickOn("[data-strip-more]") },
  { name: "an overlay's threshold popover", selector: "[data-chart-popover]", open: () => clickOn('[data-overlay-caret="walls"]') },
];
const WORKSPACE = [
  { name: "the Draw menu", selector: '[data-strip-menu-list="draw"]', open: () => clickOn("[data-chart-draw-wrap] button") },
  { name: "the Indicators menu", selector: '[data-strip-menu-list="indicators"]', open: () => clickOn('[data-strip-menu="indicators"]') },
  { name: "the tools panel over the chart", selector: "[data-chart-tools-over]", open: () => clickOn("[data-chart-tools-toggle]") },
  {
    name: "the panel of a selected drawing",
    selector: "[data-draw-panel]",
    open: async () => {
      // a chart as tall as its panel (the workspace's) keeps every px for the candles: the panel of a drawing floats over its lower edge
      await clickOn("[data-chart-draw-wrap] button");
      await desk.page.waitFor(() => document.querySelector('[data-strip-menu-list="draw"]') !== null, { what: "the Draw menu" });
      await clickOn('[data-strip-menu-list="draw"] [data-draw-tool="hline"]');
      await desk.page.waitFor(() => document.querySelector("[data-strip-menu-list]") === null, { what: "the Draw menu to close" });
      const box = await chartBox();
      await desk.page.mouse("mouseMoved", box.left + 300, box.top + 70);
      await sleep(120);
      await desk.page.mouse("mousePressed", box.left + 300, box.top + 70);
      await desk.page.mouse("mouseReleased", box.left + 300, box.top + 70);
      await frames();
    },
  },
];

async function overTheLegend(layer) {
  const chip = await legendChip();
  await layer.open();
  await desk.page.waitFor((sel) => Boolean(document.querySelector(sel)), { args: [layer.selector], what: layer.name });
  const at = await coverChip(layer.selector, chip);
  assert.notEqual(at.position, "static", `${layer.name} is a floating layer`);
  assert.equal(at.covers, true, `${layer.name}: its box covers the chip`);
  assert.deepEqual([at.inLayer, at.onChip], [true, false], `${layer.name}: where it covers the chip a pointer meets the layer, not the chip`);
  // the real pointer: arriving over the chip opens no legend, and a press there lands on the layer
  await watchChips();
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await sleep(120);
  assert.deepEqual(await legendState(), { open: null, reached: 0 }, `${layer.name}: hovering it opens no legend`);
  await desk.page.mouse("mousePressed", at.x, at.y);
  await desk.page.mouse("mouseReleased", at.x, at.y);
  await frames();
  // what the press did to the layer is the layer's business (a menu row closes its menu, and the pointer is then over the chip: a legend may open on that hover)
  assert.equal((await legendState()).reached, 0, `${layer.name}: no press or click reached a chip`);
  assert.deepEqual(desk.page.errors, [], layer.name);
}

test("layers on the classic page: the right-click menu and the More tools and threshold popovers are above the legend's chips: a pointer over one never meets a chip", { skip }, async () => {
  for (const layer of CLASSIC) {
    await openClassic();
    await overTheLegend(layer);
  }
});

test("layers over a workspace's chart: the Draw and Indicators menus, the tools panel and a drawing's panel are above the legend's chips (the tools panel also hides it)", { skip }, async () => {
  for (const layer of WORKSPACE) {
    await openWorkspace();
    await overTheLegend(layer);
  }
});

test("the layout check lets a layer over a chip pass, and names a chip that is on top of the layer", { skip }, async () => {
  await openClassic();
  const chip = await legendChip();
  await rightClickAt(500, 60);
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-chart-menu]")), { what: "the chart's menu" });
  // the menu's first row stands exactly over the chip: two controls on top of each other, the menu's the one on top
  await desk.page.evaluate(() => {
    const menu = document.querySelector("[data-chart-menu]");
    const item = menu.querySelector('[role="menuitem"]').getBoundingClientRect();
    const c = [...document.querySelectorAll("[data-legend-chip]")].find((el) => el.offsetParent !== null).getBoundingClientRect();
    const m = menu.getBoundingClientRect();
    Object.assign(menu.style, { left: `${m.left + (c.left - 6 - item.left)}px`, top: `${m.top + (c.top + c.height / 2 - (item.top + item.height / 2))}px` });
  });
  const overlaps = async () => (await desk.page.evaluate(probeLayout)).filter((defect) => defect.startsWith("controls overlap"));
  assert.deepEqual(await overlaps(), [], "the menu is the layer on top: not a defect");
  // the legend lifted over the menu (the stacking mistake the rule is for): a chip is pressed through the menu
  await desk.page.evaluate(() => (document.querySelector("[data-flow-note]").style.zIndex = "100"));
  const found = await overlaps();
  // (the notes chip counts the notes the chart has found so far: "i 3" a moment ago may be "i 4" now, and "! 4" when one of them is a warning)
  assert.ok(
    found.some((defect) => /"[i!] \d+"/.test(defect)),
    `the notes chip "${chip.text}" is named: ${found.join(" | ") || "nothing was found"}`,
  );
  await desk.page.evaluate(() => document.querySelector("[data-flow-note]").style.removeProperty("z-index"));
  assert.deepEqual(await overlaps(), [], "back under the menu: clean again");
});
