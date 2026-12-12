// The scenario of the chart-overlays frame-rate measure, in headless Chrome on the sandbox with its clock running: 1920x1080,
// Walls, Whale Liq, Ghost, Whales, Fills and the key levels on, an R:R box on the chart, the CVD and OI + Funding panes, while the
// chart is dragged from side to side for five seconds. The page counts the animation frames it is given and the long tasks (over
// 50 ms) that began during the drag; the same drag with every overlay off is measured first, so the cost of the overlays is a
// difference and not a guess. The layout time of the overlay layer (what `data-overlay-ms` carries) is sampled during the drag too.
//
// Two files run it. chart-overlays-framerate-visual.test.mjs (the main suite) checks that the overlays are drawn and the page
// produces frames, and only prints the speed. perf/chart-overlays-framerate.perf.mjs (`npm run test:perf`, never in the six-way
// parallel suite, where the machine load alone moves the number) holds the speed limits below. Not a test file itself.
import assert from "node:assert/strict";
import { CHART, drag as dragBy, openChart, read } from "./chart-drive.mjs";
import { sleep } from "./desk-page.mjs";

/** The speed limits of the perf run: the frames a second the chart must keep, and the longest layout of the overlay layer, in ms. */
export const MIN_FPS = 40;
export const MAX_LAYOUT_MS = 4;
const DRAG_MS = 5_000;
const ALL = { v: 1, walls: { on: true, mode: "median", usd: 250000, median: 5 }, liq: { on: true, minUsd: 1000, count: 12 }, ghost: { on: true, venue: "auto" }, bubbles: { on: true, minUsd: 5000 }, fills: { on: true }, levels: { on: true } };

/** What the page did while the pointer dragged the chart: frames, the longest gap between two, long tasks, and the layer's layout times. */
async function drag(desk, box) {
  const { page } = desk;
  await page.evaluate(() => {
    const perf = (window.__perf = { frames: [], long: [], ms: [], t0: performance.now(), raf: 0, observer: null });
    const tick = (t) => {
      perf.frames.push(t);
      const ms = Number(document.querySelector("main [data-axis-rows]")?.dataset.overlayMs);
      if (Number.isFinite(ms)) perf.ms.push(ms);
      perf.raf = requestAnimationFrame(tick);
    };
    perf.raf = requestAnimationFrame(tick);
    try {
      perf.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (entry.startTime >= perf.t0) perf.long.push(entry.duration);
      });
      perf.observer.observe({ type: "longtask" });
    } catch {
      // a browser without long task entries: the frames are the measure
    }
  });
  const cx = box.x + box.w / 2;
  const cy = box.y + Math.min(80, box.h * 0.3);
  const started = Date.now();
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", buttons: 1, clickCount: 1 });
  while (Date.now() - started < DRAG_MS) await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + 220 * Math.sin((Date.now() - started) / 450), y: cy, button: "left", buttons: 1 });
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", buttons: 0, clickCount: 1 });
  return page.evaluate(() => {
    const perf = window.__perf;
    cancelAnimationFrame(perf.raf);
    perf.observer?.disconnect();
    const gaps = perf.frames.slice(1).map((t, i) => t - perf.frames[i]);
    const span = perf.frames[perf.frames.length - 1] - perf.frames[0];
    const ms = perf.ms.slice().sort((a, b) => a - b);
    return { frames: perf.frames.length, fps: perf.frames.length / (span / 1000), worst: Math.max(...gaps), over33: gaps.filter((gap) => gap > 33.4).length, longTasks: perf.long.length, longMs: perf.long.reduce((a, b) => a + b, 0), layoutMedian: ms.length ? ms[ms.length >> 1] : null, layoutMax: ms.length ? ms[ms.length - 1] : null };
  });
}

/**
 * Drags the chart and prints what the page did. With `minFps` the drag is measured up to three times, stopping at the first that reaches
 * it, and the best counts (a machine busy with other work can dip once; a chart that really got slow is slow all three times). Without
 * it there is one drag: the number is information only.
 */
async function measure(desk, label, minFps) {
  const box = await desk.page.evaluate(() => {
    const r = document.querySelector("main [data-axis-rows]").getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  const attempts = minFps === undefined ? 1 : 3;
  const runs = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const run = await drag(desk, box);
    runs.push(run);
    console.log(`${label}, drag ${attempt} of ${attempts}: ${run.fps.toFixed(1)} fps (${run.frames} frames in ${DRAG_MS / 1000} s) · worst frame ${run.worst.toFixed(1)} ms · ${run.over33} frames over 33 ms · long tasks ${run.longTasks} (${run.longMs.toFixed(0)} ms) · overlay layout median ${run.layoutMedian?.toFixed(2) ?? "-"} ms, max ${run.layoutMax?.toFixed(2) ?? "-"} ms`);
    if (minFps !== undefined && run.fps >= minFps) break;
  }
  return runs.reduce((a, b) => (b.fps > a.fps ? b : a));
}

/**
 * The whole scenario on a started desk: the chart with the overlays off is dragged, then every overlay, the R:R box and the two panes are
 * switched on and it is dragged again. Checks that the overlays and the box are on the chart while it is measured, prints the numbers, and
 * gives back the best drag of each (`baseline` and `loaded`). The speed is for the caller to judge: `minFps` only sets how often a drag below
 * it is repeated. `floorOf(baselineFps)` sets it for the loaded drag from what the unloaded one managed (a machine that does not vouch for its
 * timing holds the overlays to a share of the chart without them, see timed.mjs); without it the loaded drag has `minFps` too.
 */
export async function runScenario(desk, { minFps, floorOf = () => minFps } = {}) {
  await openChart(desk, { width: 1920, height: 1080, hintSeen: true, prefs: { "kerf.demo.feeds": "on", "kerf.chart.flow": "cvd", "kerf.chart.analysis": "oifund" } });
  // the desk's own clock runs (no frozen flag): the book, the reads and the fills move while the chart is dragged
  const reopen = async () => {
    await desk.page.goto(`${desk.server.url}/?seed=42`);
    await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk" });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.page.waitFor((s) => Boolean(document.querySelector(s)?.dataset.chartPaneSize), { args: [CHART], what: "the chart" });
  };
  await reopen();
  await sleep(1500);
  const baseline = await measure(desk, "overlays off", minFps);
  await desk.page.evaluate((all) => localStorage.setItem("kerf.chart.overlays", all), JSON.stringify(ALL));
  await reopen();
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  await sleep(2500);
  // a box on the chart
  await desk.press("^R:R$", "[data-chart-tools]");
  const s = await read(desk);
  await dragBy(desk, { x: s.left + s.paneW * 0.5, y: s.top + s.paneH * 0.4 }, { x: s.left + s.paneW * 0.5 + 90, y: s.top + s.paneH * 0.55 }, 8);
  await sleep(1500);
  const sum = JSON.parse(await desk.page.evaluate((sel) => document.querySelector(sel).dataset.chartOverlays ?? "null", CHART));
  assert.ok(sum && sum.rail.length >= 3, "the overlays are drawing while the chart is measured");
  assert.ok(await desk.page.evaluate((sel) => document.querySelector(sel).dataset.chartBoxes !== undefined, CHART), "and the box is on the chart");
  const loaded = await measure(desk, "every overlay on", minFps === undefined ? undefined : floorOf(baseline.fps));
  console.log(`cost of the overlays: ${(baseline.fps - loaded.fps).toFixed(1)} fps (${baseline.fps.toFixed(1)} -> ${loaded.fps.toFixed(1)})`);
  return { baseline, loaded };
}
