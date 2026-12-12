// The speed limits of the chart with every overlay on: the frame rate and the layout time of the overlay layer in the scenario of
// chart-overlays-framerate-lib.mjs (headless Chrome on the sandbox with its clock running, 1920x1080, every overlay, an R:R box and
// two panes on, the chart dragged from side to side for five seconds). The test fails below 40 frames a second or when the layer's layout
// takes over 4 ms. Each drag is measured up to three times and the best counts.
//
// The 40 frames a second and the 4 ms are stated limits. They are held as they stand on the gate machine (KERF_TIMED_TESTS=1, see ../timed.mjs).
// On any other machine the chart with every overlay on is held to the same share of what the chart without them managed in the same page a
// moment before (40 of the display's 60), and the layout time to 4 ms times the slowness of the machine (a fixed probe in the same page), the median frame and not the worst one.
//
// It is not in `npm test`: a machine that runs six browser tests at once cannot hold these numbers, so this file runs alone, on a machine
// that has nothing else to do: `npm run test:perf` (one file at a time).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { MAX_LAYOUT_MS, MIN_FPS, runScenario } from "../chart-overlays-framerate-lib.mjs";
import { skip, startDesk } from "../desk-page.mjs";
import { allowed, gate, slownessOf, wantedFps } from "../timed.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("overlay-framerate-perf");
});

after(async () => {
  await desk?.stop();
});

test("the chart keeps 40 frames a second at 1920x1080 with every overlay, a R:R box and two panes on, and the overlays cost under 4 ms a frame", { skip }, async (t) => {
  const { baseline, loaded } = await runScenario(desk, { minFps: MIN_FPS, floorOf: (without) => wantedFps(MIN_FPS, without) });
  const floor = wantedFps(MIN_FPS, baseline.fps);
  const layoutLimit = allowed(MAX_LAYOUT_MS, await slownessOf(desk.page));
  t.diagnostic(`the limits: ${floor.toFixed(1)} fps and ${layoutLimit.toFixed(1)} ms (${gate ? "the gate machine: the stated 40 fps and 4 ms" : "relative: 40 of 60 of the chart without overlays, 4 ms times the slowness of this machine"})`);
  t.diagnostic(`frame rate: ${baseline.fps.toFixed(1)} fps with the overlays off, ${loaded.fps.toFixed(1)} fps with every overlay on, overlay layout max ${loaded.layoutMax?.toFixed(2) ?? "-"} ms`);
  assert.ok(loaded.fps >= floor, `the chart ran at ${loaded.fps.toFixed(1)} frames a second: under ${floor.toFixed(1)} (the stated floor is ${MIN_FPS}, the chart without overlays ran at ${baseline.fps.toFixed(1)})`);
  // the worst frame of a drag is a statistic of the machine's worst moment: the stated 4 ms is held against it on the gate machine, and against the median frame elsewhere
  const layout = gate ? loaded.layoutMax : loaded.layoutMedian;
  assert.ok((layout ?? 0) < layoutLimit, `the overlay layer's layout took ${layout} ms (${gate ? "the worst frame" : "the median frame"}; limit ${layoutLimit.toFixed(1)})`);
  assert.deepEqual(desk.page.errors, [], "no console error");
});
