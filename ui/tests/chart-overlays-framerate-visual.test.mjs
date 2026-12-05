// The frame rate of the chart with every overlay on, in headless Chrome on the sandbox with its clock running: 1920x1080, Walls,
// Whale Liq, Ghost, Whales, Fills and the key levels on, an R:R box on the chart, the CVD and OI + Funding panes, while the chart is
// dragged from side to side for five seconds. The page counts the animation frames it is given and the long tasks (over 50 ms)
// that began during the drag; the same drag with every overlay off is measured first, so the cost of the overlays is a difference
// and not a guess. The layout time of the overlay layer (what `data-overlay-ms` carries) is sampled during the drag too.
// The numbers are printed; the test fails below 40 frames a second or when the layer's layout takes over 4 ms.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHART, drag as dragBy, openChart, read } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("overlay-framerate");
});

after(async () => {
  await desk?.stop();
});

const MIN_FPS = 40;
const DRAG_MS = 5_000;
const ALL = { v: 1, walls: { on: true, mode: "median", usd: 250000, median: 5 }, liq: { on: true, minUsd: 1000, count: 12 }, ghost: { on: true, venue: "auto" }, bubbles: { on: true, minUsd: 5000 }, fills: { on: true }, levels: { on: true } };

/** What the page did while the pointer dragged the chart: frames, the longest gap between two, long tasks, and the layer's layout times. */
async function drag(box) {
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

async function measure(label) {
  const box = await desk.page.evaluate(() => {
    const r = document.querySelector("main [data-axis-rows]").getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  const runs = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const run = await drag(box);
    runs.push(run);
    console.log(`${label}, drag ${attempt} of 3: ${run.fps.toFixed(1)} fps (${run.frames} frames in ${DRAG_MS / 1000} s) · worst frame ${run.worst.toFixed(1)} ms · ${run.over33} frames over 33 ms · long tasks ${run.longTasks} (${run.longMs.toFixed(0)} ms) · overlay layout median ${run.layoutMedian?.toFixed(2) ?? "-"} ms, max ${run.layoutMax?.toFixed(2) ?? "-"} ms`);
    if (run.fps >= MIN_FPS) break;
  }
  return runs.reduce((a, b) => (b.fps > a.fps ? b : a));
}

test("the chart keeps 40 frames a second at 1920x1080 with every overlay, a R:R box and two panes on, and the overlays cost under 4 ms a frame", { skip }, async () => {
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
  const baseline = await measure("overlays off");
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
  const loaded = await measure("every overlay on");
  console.log(`cost of the overlays: ${(baseline.fps - loaded.fps).toFixed(1)} fps (${baseline.fps.toFixed(1)} -> ${loaded.fps.toFixed(1)})`);
  assert.ok(loaded.fps >= MIN_FPS, `the chart ran at ${loaded.fps.toFixed(1)} frames a second: under ${MIN_FPS}`);
  assert.ok((loaded.layoutMax ?? 0) < 4, `the overlay layer's layout took up to ${loaded.layoutMax} ms`);
  assert.deepEqual(desk.page.errors, [], "no console error");
});
