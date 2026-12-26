// Mirror and Fade in a row of X-Ray with 1-click trading on: one Smart Maker for each way to press twice (press-sweep.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { wrong, line, slowPlan, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-xray");
  await desk.open({ width: 1920, height: 1080, prefs: { "kerf.domView": "xray" } });
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 1, { what: "the rows of X-Ray" });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(2);
});
after(async () => {
  await desk?.stop();
});

let id;
const hover = async () => {
  await desk.post("/api/cancel-all", {});
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 1, { what: "the rows of X-Ray" });
  id = Number(await desk.page.evaluate(() => document.querySelector("[data-xray-row]").dataset.xrayRow));
  const spot = await desk.page.evaluate((i) => {
    const size = document.querySelector(`[data-xray-row="${i}"] [data-xray-size]`);
    size.scrollIntoView({ block: "center" });
    const box = size.getBoundingClientRect();
    return { x: box.left + 10, y: box.top + box.height / 2 };
  }, id);
  await desk.page.mouse("mouseMoved", spot.x, spot.y);
  await desk.page.waitFor((i) => getComputedStyle(document.querySelector(`[data-xray-row="${i}"] [data-xray-follow="fade"]`)).visibility === "visible", { args: [id], what: "the row's buttons" });
};

for (const mode of ["mirror", "fade"]) {
  test(`X-Ray, ${mode}: each gesture is one Smart Maker`, { skip }, async () => {
    const find = `() => document.querySelector('[data-xray-row] [data-xray-follow="${mode}"]')`;
    const result = await sweep(desk, { name: `X-Ray, ${mode}`, prepare: hover, find, gestures: ["dbl", "two", "enter", "space", "tap"] });
    assert.deepEqual(wrong(result), [], line(result));
    // the core works the size out longer than the person waits between two presses (U-27): the second answer after the first order, and before it
    for (const waits of [[300, 800], [600, 20]]) {
      const slow = await sweep(desk, { name: `X-Ray, ${mode}, a slow plan`, prepare: async () => (await hover(), slowPlan(desk.page, ...waits)), find, gestures: ["dbl", "two"] });
      assert.deepEqual(wrong(slow), [], `${waits}: ${line(slow)}`);
    }
    await slowPlan(desk.page, 0);
  });
}
