// The speed limits of the chart with every overlay on: the frame rate and the layout time of the overlay layer in the scenario of
// chart-overlays-framerate-lib.mjs (headless Chrome on the sandbox with its clock running, 1920x1080, every overlay, an R:R box and
// two panes on, the chart dragged from side to side for five seconds). The test fails below 40 frames a second or when the layer's layout
// takes over 4 ms. Each drag is measured up to three times and the best counts.
//
// It is not in `npm test`: a machine that runs six browser tests at once cannot hold these numbers, so this file runs alone, on a machine
// that has nothing else to do: `npm run test:perf` (one file at a time).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { MAX_LAYOUT_MS, MIN_FPS, runScenario } from "../chart-overlays-framerate-lib.mjs";
import { skip, startDesk } from "../desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("overlay-framerate-perf");
});

after(async () => {
  await desk?.stop();
});

test("the chart keeps 40 frames a second at 1920x1080 with every overlay, a R:R box and two panes on, and the overlays cost under 4 ms a frame", { skip }, async (t) => {
  const { baseline, loaded } = await runScenario(desk, { minFps: MIN_FPS });
  t.diagnostic(`frame rate: ${baseline.fps.toFixed(1)} fps with the overlays off, ${loaded.fps.toFixed(1)} fps with every overlay on, overlay layout max ${loaded.layoutMax?.toFixed(2) ?? "-"} ms`);
  assert.ok(loaded.fps >= MIN_FPS, `the chart ran at ${loaded.fps.toFixed(1)} frames a second: under ${MIN_FPS}`);
  assert.ok((loaded.layoutMax ?? 0) < MAX_LAYOUT_MS, `the overlay layer's layout took up to ${loaded.layoutMax} ms`);
  assert.deepEqual(desk.page.errors, [], "no console error");
});
