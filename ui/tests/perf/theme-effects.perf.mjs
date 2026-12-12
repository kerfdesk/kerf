// What the theme's panel effects cost, measured in headless Chrome on the simulated core at 1920x1080 on the Clean and the Scalper workspaces (npm run test:perf):
// the frames a second of the live desk (the simulated clock running, a chart drawing) and of the chart while it is dragged, and the time a book update takes to
// reach the screen, with no effect, with panel opacity alone, with a blur of 8 px and of 24 px behind translucent panels over a picture.
//
// The effects are put on the page the way the theme's plan does it (the attributes and variables of src/theme/apply.ts) and the frame-rate guard is not in the
// way: it is what decides, from a measure like this one, whether to keep them (tests/v123-theme-effects-visual.test.mjs). The numbers are printed with the
// load of the machine; the assertions are the two things that hold on any machine: every setting was measured, and a setting never makes the desk stop
// painting (a frame rate of at least 2 a second). Judging a number against 40 is the guard's job on the user's machine, not a test's on this one.
//
// Latency: from the moment the page receives a book message to the end of the frame that follows its DOM change (two animation frames after the change), median
// and 95th percentile of the book updates in a 6 second window.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.

import assert from "node:assert/strict";
import os from "node:os";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "../desk-page.mjs";
import { gate, idleFps } from "../timed.mjs";
import { captureWorkspace, presetWorkspace } from "../../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("theme-effects-perf");
});

after(async () => {
  await desk?.stop();
});

const SETTINGS = [
  { id: "none", label: "no effect", opacity: null, blur: 0 },
  { id: "opacity", label: "opacity 0.78 only", opacity: 0.78, blur: 0 },
  { id: "blur8", label: "opacity 0.78 + blur 8 px", opacity: 0.78, blur: 8 },
  { id: "blur24", label: "opacity 0.78 + blur 24 px", opacity: 0.78, blur: 24 },
];
const WINDOW_MS = 6_000;
const DRAG_MS = 5_000;
const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });

/** The page's side: a picture behind the desk, the effects as the plan sets them, and the two meters. */
async function install() {
  await desk.page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 270;
    const ctx = canvas.getContext("2d");
    ["#c2410c", "#0e7490", "#7c3aed", "#15803d", "#be123c", "#ca8a04"].forEach((color, i) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, (i * 270) / 6, 480, 45);
    });
    const style = document.createElement("style");
    style.textContent = `:root[data-bg] { background-image: url(${canvas.toDataURL()}) !important; }`;
    document.head.append(style);
    // book messages: when each arrived (the sandbox's own hook is the place every message passes)
    window.__book = { arrived: [], painted: [], seen: new Set() };
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => {
      const out = was ? was(message) : message;
      if (out && out.t === "book") window.__book.arrived.push(performance.now());
      return out;
    };
    // the first DOM change after a message, and the end of the frame after it
    // (the list of arrivals is emptied between two windows, so the marks of the ones that were taken are too)
    const watch = new MutationObserver(() => {
      const at = performance.now();
      const { seen } = window.__book;
      const index = window.__book.arrived.findIndex((t, i) => t <= at && !seen.has(i));
      if (index < 0) return;
      seen.add(index);
      requestAnimationFrame(() => requestAnimationFrame(() => window.__book.painted.push([index, performance.now()])));
    });
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    window.__watch = watch;
  });
}

async function apply(setting) {
  await desk.page.evaluate((s) => {
    const root = document.documentElement;
    root.setAttribute("data-bg", "1");
    for (const name of ["--k-panel-opacity", "--k-panel-blur"]) root.style.removeProperty(name);
    for (const name of ["data-panel-opacity", "data-panel-blur"]) root.removeAttribute(name);
    if (s.opacity !== null) {
      root.style.setProperty("--k-panel-opacity", String(s.opacity));
      root.setAttribute("data-panel-opacity", "1");
    }
    if (s.blur > 0) {
      root.style.setProperty("--k-panel-blur", `${s.blur}px`);
      root.setAttribute("data-panel-blur", "1");
    }
  }, setting);
  await desk.run(4);
  await sleep(600);
}

/** Frames a second of the page over `ms`, as the page's own animation frames count them. */
const framesOver = (ms) =>
  desk.page.evaluate(
    (span) =>
      new Promise((resolve) => {
        const times = [];
        const tick = (t) => {
          times.push(t);
          if (t - times[0] < span) requestAnimationFrame(tick);
          else {
            const gaps = times.slice(1).map((x, i) => x - times[i]);
            resolve({ fps: (times.length - 1) / ((times[times.length - 1] - times[0]) / 1000), worst: Math.max(...gaps), over50: gaps.filter((g) => g > 50).length });
          }
        };
        requestAnimationFrame(tick);
      }),
    ms,
  );

/** The chart dragged from side to side with the pointer, as framerate-visual does, while the frames are counted. */
async function dragFps() {
  const box = await desk.page.evaluate(() => {
    const r = document.querySelector("main [data-axis-rows], [data-ws-body-kind=chart] [data-axis-rows]").getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  const cx = box.x + box.w / 2;
  const cy = box.y + Math.min(120, box.h * 0.4);
  const frames = framesOver(DRAG_MS);
  const started = Date.now();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", buttons: 1, clickCount: 1 });
  while (Date.now() - started < DRAG_MS) await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + 220 * Math.sin((Date.now() - started) / 450), y: cy, button: "left", buttons: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", buttons: 0, clickCount: 1 });
  return frames;
}

/** The latency of the book updates of a window: from the message to the end of the frame after its DOM change, ms. */
async function bookLatency() {
  await desk.page.evaluate(() => {
    window.__book.arrived.length = 0;
    window.__book.painted.length = 0;
    window.__book.seen.clear();
  });
  await sleep(WINDOW_MS);
  return desk.page.evaluate(() => {
    const lag = window.__book.painted.map(([index, at]) => at - window.__book.arrived[index]).filter((x) => x >= 0 && x < 2000).sort((a, b) => a - b);
    const pick = (q) => (lag.length === 0 ? null : lag[Math.min(lag.length - 1, Math.floor(lag.length * q))]);
    return { n: lag.length, median: pick(0.5), p95: pick(0.95), updates: window.__book.arrived.length };
  });
}

for (const workspace of ["clean", "scalper"]) {
  test(`${workspace} at 1920x1080: frames a second and the book's update latency with no effect, with opacity, with a blur of 8 px and of 24 px`, { skip, timeout: 600_000 }, async (t) => {
    await desk.open({ width: 1920, height: 1080, labs: false, frozen: false, workspace: true, prefs: workspacePrefs(workspace) });
    await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    await sleep(2500);
    await install();
    const load = os.loadavg()[0].toFixed(1);
    const idle = await idleFps(desk.page);
    t.diagnostic(`${workspace}: the machine's load average is ${load} on ${os.cpus().length} threads; an idle page gets ${idle.toFixed(1)} frames a second${gate ? " (the gate machine)" : ""}`);
    const table = [];
    for (const setting of SETTINGS) {
      await apply(setting);
      const live = await framesOver(WINDOW_MS);
      const drag = await dragFps();
      const latency = await bookLatency();
      table.push({ workspace, setting: setting.label, liveFps: Number(live.fps.toFixed(1)), liveWorstMs: Number(live.worst.toFixed(0)), dragFps: Number(drag.fps.toFixed(1)), dragWorstMs: Number(drag.worst.toFixed(0)), dragOver50: drag.over50, bookMedianMs: latency.median === null ? null : Number(latency.median.toFixed(1)), bookP95Ms: latency.p95 === null ? null : Number(latency.p95.toFixed(1)), bookN: latency.n });
      assert.ok(live.fps >= 2 && drag.fps >= 2, `${setting.label}: the desk kept painting (${live.fps.toFixed(1)} live, ${drag.fps.toFixed(1)} dragged)`);
    }
    console.log(`THEME-EFFECTS-PERF load ${load} idle ${idle.toFixed(1)} ${JSON.stringify(table)}`);
    for (const row of table) t.diagnostic(`${row.setting}: live ${row.liveFps} fps (worst frame ${row.liveWorstMs} ms), drag ${row.dragFps} fps (worst ${row.dragWorstMs} ms, ${row.dragOver50} frames over 50 ms), book update ${row.bookMedianMs} ms median / ${row.bookP95Ms} ms p95 over ${row.bookN} updates`);
    assert.equal(table.length, SETTINGS.length, "every setting was measured");
  });
}
