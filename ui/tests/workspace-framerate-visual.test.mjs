// The frame rate of a divider that is dragged, in headless Chrome on the sandbox with its clock running:
// 1920x1080, the ORDERFLOW workspace (the chart with CVD, Footprint and VPVR on, the DOM ladder, X-Ray and
// the order entry on screen at once), the divider between the chart and the order entry dragged from side
// to side for four seconds. The page counts the `requestAnimationFrame` callbacks it is given (one a frame
// it paints) and the long tasks (over 50 ms) that began during the drag; the test prints the numbers and
// fails below 40 frames a second. A divider moves the rectangles of what it touches straight in the DOM and
// commits the sizes when it is let go, so a resize never renders a panel: the chart redraws at its new size
// and that is all.
//
// A machine busy with other work can dip once: the drag is measured up to three times and the best counts.
//
// The 40 frames a second is a stated floor. It is held as it stands on the gate machine (KERF_TIMED_TESTS=1, see timed.mjs); on any other machine
// the page first counts the frames it is given with nothing happening to it, and the divider is asked for the same share of that (40 of the
// display's 60): a hot machine that gives an idle page 30 frames a second is asked for 20, and a chart that falls behind its own idle rate still fails.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { gate, idleFps, wantedFps } from "./timed.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("workspace-framerate");
});

after(async () => {
  await desk?.stop();
});

const MIN_FPS = 40;
const DRAG_MS = 4_000;

async function drag(bar) {
  const { page } = desk;
  await page.evaluate(() => {
    const perf = (window.__perf = { frames: [], long: [], t0: performance.now(), raf: 0, observer: null });
    const tick = (t) => {
      perf.frames.push(t);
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
  const started = Date.now();
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: bar.x, y: bar.y });
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: bar.x, y: bar.y, button: "left", buttons: 1, clickCount: 1 });
  while (Date.now() - started < DRAG_MS) await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: bar.x + 90 * Math.sin((Date.now() - started) / 450), y: bar.y, button: "left", buttons: 1 });
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: bar.x, y: bar.y, button: "left", buttons: 0, clickCount: 1 });
  return page.evaluate(() => {
    const perf = window.__perf;
    cancelAnimationFrame(perf.raf);
    perf.observer?.disconnect();
    const gaps = perf.frames.slice(1).map((t, i) => t - perf.frames[i]);
    const span = perf.frames[perf.frames.length - 1] - perf.frames[0];
    return { frames: perf.frames.length, fps: perf.frames.length / (span / 1000), worst: Math.max(...gaps), over33: gaps.filter((gap) => gap > 33.4).length, longTasks: perf.long.length, longMs: perf.long.reduce((a, b) => a + b, 0) };
  });
}

test("a divider dragged with the chart, the DOM, X-Ray and the order entry on screen keeps 40 frames a second", { skip }, async (t) => {
  await desk.open({
    width: 1920,
    height: 1080,
    frozen: false,
    workspace: true,
    prefs: { "kerf.chart.flow": "cvd,footprint,vpvr", "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace("orderflow")), name: "Orderflow" } } }) },
  });
  await sleep(2000);
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length === 5, { what: "the panels" });
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-chart-panel] [data-axis-rows]")?.dataset.axisRows), { what: "the chart" });
  // the divider between the chart column and the order entry
  const bar = await desk.page.evaluate(() => {
    const d = [...document.querySelectorAll('[data-ws-divider][data-dir="row"]')][0];
    const r = d.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const chart = () => desk.page.evaluate(() => Math.round(document.querySelector('[data-panel-id="chart"]').getBoundingClientRect().width));
  const before = await chart();
  // what this page does with nothing happening to it, just before the drag (see timed.mjs)
  const idle = await idleFps(desk.page);
  const floor = wantedFps(MIN_FPS, idle);
  t.diagnostic(`idle page: ${idle.toFixed(1)} fps; the divider drag has to keep ${floor.toFixed(1)} fps (${gate ? "the gate machine: the stated floor" : "relative: the stated floor as a share of the idle rate"})`);
  const runs = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const run = await drag(bar);
    runs.push(run);
    console.log(`frame rate, divider drag ${attempt} of 3: ${run.fps.toFixed(1)} fps (${run.frames} frames in ${DRAG_MS / 1000} s) · worst frame ${run.worst.toFixed(1)} ms · ${run.over33} frames over 33 ms · long tasks ${run.longTasks} (${run.longMs.toFixed(0)} ms)`);
    if (run.fps >= floor) break;
  }
  assert.ok(Math.abs((await chart()) - before) < 200, "the divider went back and forth: the chart is about as wide as it was");
  const best = runs.reduce((a, b) => (b.fps > a.fps ? b : a));
  assert.ok(best.fps >= floor, `the divider ran at ${best.fps.toFixed(1)} frames a second: under ${floor.toFixed(1)} (the stated floor is ${MIN_FPS}, the idle page ran at ${idle.toFixed(1)})`);
  assert.deepEqual(desk.page.errors, [], "no console error");
});
