// The frame rate of the desk's chart under the heaviest load it has, in headless Chrome on the sandbox with its
// clock running: 1920x1080, the ORDERFLOW mode with every study on (Footprint, VPVR, CVD, Heatmap, the open
// interest profile, the Whale VWAP, the TPO, the absorption markers and the liquidation magnets), while the
// chart is dragged from side to side with the pointer for five seconds. The page counts the
// `requestAnimationFrame` callbacks it is given (one a frame it paints) and the long tasks (over 50 ms) that
// began during the drag; the test prints the numbers and fails below 40 frames a second.
//
// A machine that is busy with other work (the whole suite runs six browser tests at once) can dip once: the
// drag is measured up to three times and the best of them counts. A chart that really got slow is slow all
// three times.
//
// The 40 frames a second is a stated floor. It is held as it stands on the gate machine (KERF_TIMED_TESTS=1, see timed.mjs); on any other machine
// the page first counts the frames it is given with nothing happening to it, and the drag is asked for the same share of that (40 of the
// display's 60): a hot machine that gives an idle page 30 frames a second is asked for 20, and a chart that falls behind its own idle rate still fails.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { gate, idleFps, wantedFps } from "./timed.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("framerate");
});

after(async () => {
  await desk?.stop();
});

const MIN_FPS = 40;
const DRAG_MS = 5_000;
const EVERY_STUDY = "tpo,footTable,magnets,absorption,oiProfile,whaleVwap";

/** What the page did while the pointer dragged the chart: frames, the longest gap between two, long tasks. */
async function drag(box) {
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
  const cx = box.x + box.w / 2;
  const cy = box.y + Math.min(120, box.h * 0.4);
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
    return { frames: perf.frames.length, fps: perf.frames.length / (span / 1000), worst: Math.max(...gaps), over33: gaps.filter((gap) => gap > 33.4).length, longTasks: perf.long.length, longMs: perf.long.reduce((a, b) => a + b, 0) };
  });
}

test("the chart keeps 40 frames a second in ORDERFLOW at 1920x1080 with every study on while it is dragged for five seconds", { skip }, async (t) => {
  await desk.open({ width: 1920, height: 1080, frozen: false, prefs: { "kerf.pulseChart": "candles", "kerf.chart.analysis": EVERY_STUDY } });
  await sleep(1500);
  await desk.press("^Orderflow$", "[data-cockpit-switch]");
  // the chart's tools start closed on a panel of the workspace: opened, to read the views the mode sets
  if (await desk.exists('[data-chart-tools-toggle][aria-pressed="false"]')) await desk.press("^Tools$", "[data-chart-strip]");
  // the mode sets CVD, Footprint and VPVR: the Heatmap is the one left to switch on
  if ((await desk.page.evaluate(() => [...document.querySelectorAll("[data-chart-tools] button[aria-pressed]")].find((b) => b.textContent.trim() === "Heatmap")?.getAttribute("aria-pressed"))) === "false") await desk.press("^Heatmap$", "[data-chart-tools]");
  await sleep(3000);
  for (const view of ["CVD", "Footprint", "VPVR", "Heatmap"]) assert.equal(await desk.page.evaluate((v) => [...document.querySelectorAll("[data-chart-tools] button[aria-pressed]")].find((b) => b.textContent.trim() === v)?.getAttribute("aria-pressed"), view), "true", `${view} is on`);
  // the tools are open over the top of the chart: closed again, so that the drag is on the chart
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-chart-tools-over]") === null, { what: "the tools to close" });
  assert.equal(await desk.stored("kerf.chart.analysis"), EVERY_STUDY, "every study of the menu is on");
  const studies = await desk.page.evaluate(() => document.querySelector("main [data-axis-rows]").dataset.chartAnalysis ?? "");
  assert.ok(studies.length > 0, "the chart draws its studies");
  await desk.page.evaluate(() => document.querySelector("main [data-axis-rows]").scrollIntoView({ block: "center" }));
  await sleep(300);
  const box = await desk.page.evaluate(() => {
    const r = document.querySelector("main [data-axis-rows]").getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  const picture = () => desk.page.evaluate(() => [...document.querySelectorAll("main [data-axis-rows] canvas")].map((canvas) => canvas.toDataURL().length).join(","));
  const before = await picture();
  // what this page does with nothing happening to it, just before the drag: the floor on any machine that does not vouch for its timing
  const idle = await idleFps(desk.page);
  const floor = wantedFps(MIN_FPS, idle);
  t.diagnostic(`idle page: ${idle.toFixed(1)} fps; the drag has to keep ${floor.toFixed(1)} fps (${gate ? "the gate machine: the stated floor" : "relative: the stated floor as a share of the idle rate"})`);
  const runs = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const run = await drag(box);
    runs.push(run);
    console.log(`frame rate, drag ${attempt} of 3: ${run.fps.toFixed(1)} fps (${run.frames} frames in ${DRAG_MS / 1000} s) · worst frame ${run.worst.toFixed(1)} ms · ${run.over33} frames over 33 ms · long tasks ${run.longTasks} (${run.longMs.toFixed(0)} ms)`);
    if (run.fps >= floor) break;
  }
  assert.notEqual(await picture(), before, "the chart moved under the pointer: the drag measured something");
  const best = runs.reduce((a, b) => (b.fps > a.fps ? b : a));
  assert.ok(best.fps >= floor, `the chart ran at ${best.fps.toFixed(1)} frames a second: under ${floor.toFixed(1)} (the stated floor is ${MIN_FPS}, the idle page ran at ${idle.toFixed(1)})`);
  assert.deepEqual(desk.page.errors, [], "no console error");
});
