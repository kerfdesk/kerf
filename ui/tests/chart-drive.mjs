// What the chart tests share: the sandbox desk with its chart shown, and a hand on the pointer (a drag, the
// wheel, a double click, a click with modifiers) that reads what a chart says of itself from the `data-chart-*`
// attributes of its box, the way a user sees it. Not a test file itself.
import { chooseIn } from "./select-drive.mjs";
import { sleep } from "./desk-page.mjs";

export const CHART = "main [data-axis-rows]";
export const GUTTER = 66;

/** Opens the desk on the Smart Maker tab with the candle chart shown (`layout`: 1, 2 or 4 charts). */
export async function openChart(desk, { width = 1920, height = 1080, layout = "1", prefs = {}, coin = "HYPE", hintSeen = true } = {}) {
  const { page } = desk;
  await desk.open({ width, height, coin, prefs: { "kerf.chart.layout": layout, ...(hintSeen ? { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false } } }) } : {}), ...prefs } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await page.waitFor((n) => document.querySelectorAll("main [data-axis-rows]").length >= n && [...document.querySelectorAll("main [data-axis-rows]")].every((w) => w.dataset.chartPaneSize), { args: [Number(layout)], what: "the charts" });
  await desk.run(4);
}

/** What the chart `index` says of itself, and where it is on the page. */
export const read = (desk, index = 0) =>
  desk.page.evaluate(
    (selector, n) => {
      const wrap = document.querySelectorAll(selector)[n];
      wrap.scrollIntoView({ block: "center" });
      const r = wrap.getBoundingClientRect();
      const d = wrap.dataset;
      const [paneW, paneH] = (d.chartPaneSize || "0x0").split("x").map(Number);
      // the chart's own scale (the sandbox's test hook, src/chartView.ts): the y on the chart of the two ends of the published range. A chart of any height has them
      // where the series puts them (the margins, the room a far level takes): no formula that assumes a height is needed. Null where there is no hook.
      const hook = window.__KERF_CHART_LABELS__;
      const yTo = hook?.y ? hook.y(Number(d.chartPriceTo), wrap) : null;
      const yFrom = hook?.y ? hook.y(Number(d.chartPriceFrom), wrap) : null;
      return {
        yTo,
        yFrom,
        scale: d.chartScale,
        lock: d.chartLock,
        crosshair: d.chartCrosshair,
        magnet: d.chartMagnet,
        from: Number(d.chartPriceFrom),
        to: Number(d.chartPriceTo),
        spacing: Number(d.chartSpacing),
        offset: Number(d.chartOffset),
        paneW,
        paneH,
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        yielded: wrap.hasAttribute("data-chart-bar-yield"),
        hint: wrap.querySelector("[data-chart-hint]") !== null,
        bars: Number(d.chartBars),
      };
    },
    CHART,
    index,
  );

/** The bar position (counted from the newest) under pixel `x` of the pane, from what the chart published. */
export const barAt = (s, x) => s.offset - (s.paneW - 1 - x) / s.spacing;

/**
 * The price at pixel `y` of the pane (relative to the chart's top), from the chart's own scale: where it put the two ends of the range it published (`yTo`, `yFrom` of
 * `read`). Without the hook it is the formula the chart's margins make at the height of a plain chart (7 % above, 27 % below).
 */
export const priceAt = (s, y) => {
  if (s.yTo != null && s.yFrom != null && s.yFrom !== s.yTo) return s.to - ((y - s.yTo) / (s.yFrom - s.yTo)) * (s.to - s.from);
  const top = s.paneH * 0.07;
  const inner = s.paneH * 0.66;
  return s.to - ((y - top) / (inner - 1)) * (s.to - s.from);
};

/** The y of a price, in page pixels (the inverse of `priceAt`): from the chart's own scale. */
export const yOfPrice = (s, px) => {
  const rel = s.yTo != null && s.yFrom != null && s.yFrom !== s.yTo ? s.yTo + ((s.to - px) / (s.to - s.from)) * (s.yFrom - s.yTo) : s.paneH * 0.07 + ((s.to - px) / (s.to - s.from)) * (s.paneH * 0.66 - 1);
  return s.top + rel;
};

export async function wheel(desk, x, y, deltaY, { deltaX = 0, modifiers = 0 } = {}) {
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers }).catch(() => {});
  await sleep(30);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY, modifiers });
  await desk.frame();
}

export async function doubleClick(desk, x, y) {
  const { page } = desk;
  for (const n of [1, 2]) {
    await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: n });
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: n });
  }
  await desk.frame();
}

/** A click with modifiers held (Shift 8, Alt 1, Ctrl 2): the pointer is moved there first so the chart knows it, without waiting for an acknowledgement. */
export async function modClick(desk, x, y, modifiers = 0) {
  const { page } = desk;
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers }).catch(() => {});
  await sleep(50);
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, modifiers });
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1, modifiers });
  await desk.frame();
}

/** A press, steps and a release at the pointer's own pace, so a drag past the edge of the chart can be driven. */
export async function drag(desk, from, to, steps = 10) {
  await desk.page.drag(from.x, from.y, to.x, to.y, steps);
  await desk.frame();
}

/** Waits until a chart says something it did not before, or the condition holds. */
export const until = (desk, condition, args, what) => desk.page.waitFor(condition, { args, what, timeout: 10_000 });

/** The chart's box: where the pane, the price axis and the time axis are, in page pixels. */
export function parts(s) {
  return {
    pane: { x: s.left + s.paneW / 2, y: s.top + s.paneH * 0.4 },
    axis: { x: s.left + s.paneW + GUTTER / 2, y: s.top + s.paneH * 0.4 },
    time: { x: s.left + s.paneW / 2, y: s.top + s.paneH + 10 },
  };
}

/** Picks the timeframe of one chart of several the way a person can: its button, or its menu where the header has no room for seven buttons
 *  (tests/v131-narrow-columns-visual.test.mjs). A button that is folded away has no place on the screen, and a click on it lands in the page's corner. */
export async function pickTimeframe(page, cell, label) {
  const header = `[data-chart-cell-header="${cell}"]`;
  if (await page.evaluate((s) => document.querySelector(s)?.dataset.gives === "menu", header)) return chooseIn(page, `${header} [data-cell-timeframe] [data-select]`, label);
  await page.click((s, l) => [...document.querySelectorAll(`${s} button`)].find((b) => b.offsetParent !== null && b.textContent.trim() === l), header, label);
}
