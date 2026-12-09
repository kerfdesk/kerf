// The chart with every overlay on, in headless Chrome on the sandbox with its clock running: 1920x1080, Walls, Whale Liq, Ghost,
// Whales, Fills and the key levels on, an R:R box on the chart, the CVD and OI + Funding panes, while the chart is dragged from side
// to side for five seconds. The test fails when the overlays or the box are not drawn, when the page is given no frames during the
// drag, or on a console error. The speed is printed and not judged here: this file runs in a suite that opens six browsers at once,
// where the machine load alone moves the frame rate. The limits (40 frames a second, under 4 ms of layout for the overlay layer) are
// checked by `npm run test:perf`, in perf/chart-overlays-framerate.perf.mjs, which runs the same scenario (chart-overlays-framerate-lib.mjs)
// on its own.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { runScenario } from "./chart-overlays-framerate-lib.mjs";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("overlay-framerate");
});

after(async () => {
  await desk?.stop();
});

test("the chart draws every overlay, a R:R box and two panes while it is dragged for five seconds, and the page is given frames", { skip }, async (t) => {
  const { baseline, loaded } = await runScenario(desk);
  t.diagnostic(`frame rate: ${baseline.fps.toFixed(1)} fps with the overlays off, ${loaded.fps.toFixed(1)} fps with every overlay on, overlay layout max ${loaded.layoutMax?.toFixed(2) ?? "-"} ms (information only; the limits are in test:perf)`);
  assert.ok(loaded.frames >= 2 && Number.isFinite(loaded.fps), `the page was given ${loaded.frames} frames during the drag`);
  assert.deepEqual(desk.page.errors, [], "no console error");
});
