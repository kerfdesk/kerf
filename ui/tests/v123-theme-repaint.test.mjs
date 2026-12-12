// A theme change reaches a desk that is already open, with no reload: the DOM (classes read the variables of :root) follows at once, and a chart
// (a canvas and the chart library's own options) repaints when `theme.changed()` is called, which is what a later brief calls when it applies a
// theme. Here the change is one variable: `--k-bid`, the colour of buying, which the candles, their volume and the DOM ladder's bid prices all follow
// (the Scalper workspace: a DOM ladder beside a chart).

import assert from "node:assert/strict";
import test from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

const MAGENTA = "255, 0, 255";

test("a variable changed on :root and theme.changed(): the DOM ladder follows by itself, the chart repaints, and nothing reloads or errors", { skip, timeout: 120_000 }, async (t) => {
  const desk = await startDesk("theme-repaint");
  t.after(() => desk.stop());
  const { page } = desk;
  const workspace = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace("scalper", viewportClass(768))), name: null } } }) };
  await desk.open({ width: 1366, height: 768, labs: false, workspace: true, prefs: workspace });
  await desk.run(40);
  await page.evaluate(() => {
    window.__reloaded = true;
  });

  // pixels of the chart's canvases that are magenta (the candles' and the volume's colour once --k-bid is magenta), and the first bid-coloured text of the DOM ladder
  const read = () =>
    page.evaluate(() => {
      let magenta = 0;
      let green = 0;
      for (const canvas of document.querySelectorAll('[data-ws-body-kind="chart"] canvas')) {
        let data;
        try {
          data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
        } catch {
          continue;
        }
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
          if (a > 0 && r > 200 && b > 200 && g < 90) magenta += 1;
          if (a > 0 && g > 150 && r < 60 && b > 90 && b < 170) green += 1;
        }
      }
      const el = document.querySelector("[data-dom-ladder] .text-bid");
      return { magenta, green, ladder: el ? getComputedStyle(el).color : null, theme: Boolean(window.__KERF_THEME__), reloaded: window.__reloaded === true };
    });

  await page.waitFor(() => document.querySelectorAll('[data-ws-body-kind="chart"] canvas').length > 0 && Boolean(window.__KERF_THEME__), { what: "the chart and the theme door" });
  // the candles are drawn when their data is in: the green of the default look is the wait
  let before = await read();
  for (let i = 0; i < 100 && !(before.green > 200 && before.ladder); i += 1) {
    await desk.run(2);
    before = await read();
  }
  assert.ok(before.green > 200, `the chart draws its candles in the default green (${before.green} px)`);
  assert.equal(before.magenta, 0, "no magenta anywhere on the chart yet");
  assert.equal(before.ladder, "rgb(16, 185, 129)", "the DOM ladder's bid price is the default green");

  // 1. a variable on :root: the DOM follows at once, with no call at all; the chart has not been told
  await page.evaluate((v) => document.documentElement.style.setProperty("--k-bid", v), MAGENTA);
  await desk.frame();
  const dom = await read();
  assert.equal(dom.ladder, "rgb(255, 0, 255)", "the ladder's bid price follows the variable by itself (a class reads it)");
  assert.equal(dom.magenta, 0, "a canvas keeps what it drew until it is told (it holds colours, not variables)");

  // 2. theme.changed(): the chart repaints (the candles, their volume, every layer)
  await page.evaluate(() => window.__KERF_THEME__.changed());
  await page.waitFor(
    () => {
      let magenta = 0;
      for (const canvas of document.querySelectorAll('[data-ws-body-kind="chart"] canvas')) {
        try {
          const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
          for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && data[i] > 200 && data[i + 2] > 200 && data[i + 1] < 90) magenta += 1;
        } catch {
          // a canvas that cannot be read is not the chart's
        }
      }
      return magenta > 200;
    },
    { what: "the chart repainted in the new colour", timeout: 10_000 },
  );
  const after = await read();
  assert.ok(after.magenta > 200, `the up candles and their volume are magenta (${after.magenta} px)`);
  assert.ok(after.green < before.green / 4, `and the old green is gone from the chart (${before.green} -> ${after.green} px)`);
  assert.equal(after.reloaded, true, "the page was not reloaded");

  // 3. back: the default look returns the same way
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--k-bid");
    window.__KERF_THEME__.changed();
  });
  await page.waitFor(
    () => {
      let green = 0;
      for (const canvas of document.querySelectorAll('[data-ws-body-kind="chart"] canvas')) {
        try {
          const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
          for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && data[i + 1] > 150 && data[i] < 60 && data[i + 2] > 90 && data[i + 2] < 170) green += 1;
        } catch {
          // not the chart's
        }
      }
      return green > 200;
    },
    { what: "the chart back in its green", timeout: 10_000 },
  );
  const back = await read();
  assert.equal(back.ladder, "rgb(16, 185, 129)");
  assert.equal(back.magenta, 0);
  assert.deepEqual(page.errors, [], "no console error or uncaught exception through the whole change");
});
