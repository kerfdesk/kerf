// v1.3.1: a chart that has left the page draws nothing more.
//
// Random presses on the real desk (23.12) left "uncaught Error: Object is disposed" in the console: a frame of the chart library that ran
// after its chart was removed, when the person went from Trading, with the Footprint panel open, to Automation. Here the same way is walked
// many times, at a different moment of the frame each time, with the prices moving; the page must say nothing. On a failure the message
// carries the whole stack, which names who asked the removed chart for the frame.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-chart-gone");
});

after(async () => {
  await desk?.stop();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const key = async (name, code) => desk.key(name, { windowsVirtualKeyCode: code });

test("sixty ways out of Trading while its charts draw: no frame of a chart that is gone", { skip, timeout: 240_000 }, async () => {
  await desk.open({ width: 1280, height: 720, desk: "modes", labs: false, frozen: false });
  await desk.page.evaluate(() => (Error.stackTraceLimit = 60));
  await desk.palette("add panel: Footprint");
  assert.notEqual((await desk.paletteRows()).length, 0, "the search knows the panel");
  await key("Enter", 13);
  await sleep(500);
  const charts = await desk.page.evaluate(() => document.querySelectorAll("[data-axis-rows]").length);
  assert.ok(charts >= 1, "a chart on the page");
  for (let i = 0; i < 60; i += 1) {
    await key("F1", 112);
    // from the first frame of the new charts to well after their first data
    await sleep([0, 5, 10, 17, 25, 40, 80, 160, 300, 500][i % 10]);
    // every third time the window changes its size on the way out, which asks the charts for one more frame
    if (i % 3 === 0) await desk.page.viewport(1280 + (i % 2) * 40, 720);
    await key(i % 2 ? "F3" : "F2", i % 2 ? 114 : 113);
    await sleep(30);
    assert.deepEqual(desk.page.errors, [], `way out ${i + 1}: the page says nothing`);
  }
});
