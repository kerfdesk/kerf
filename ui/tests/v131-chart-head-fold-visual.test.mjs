// The head of the chart gives way by what it measures: at a larger text, in a narrow window, with counts beside the names. First the timeframes become
// one menu, then the names of the menus become signs; Layers and the "?" are whole at every step, and with room again the head unfolds.
//
// Run: node --test tests/v131-chart-head-fold-visual.test.mjs

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("chart-head-fold");
});
after(async () => {
  await desk?.stop();
});

/** the parts of the head as they are drawn: what is outside the row, and how far it is folded */
const head = () =>
  desk.page.evaluate(() => {
    const strip = document.querySelector("[data-chart-strip]");
    const row = strip.querySelector("[data-strip-row]") ?? strip.firstElementChild.firstElementChild;
    const box = row.getBoundingClientRect();
    const parts = [...row.querySelectorAll("button")].map((b) => ({ name: b.getAttribute("aria-label") || b.innerText.trim(), r: b.getBoundingClientRect() })).filter((p) => p.r.width > 0);
    const frames = parts.filter((p) => /^(1m|5m|15m|30m|1h|4h|1d)$/.test(p.name)).length;
    return {
      width: Math.round(box.width),
      fold: row.dataset.gives,
      frames,
      cut: parts.filter((p) => p.r.right > box.right + 0.5 || p.r.left < box.left - 0.5).map((p) => p.name),
      layers: strip.querySelector('[aria-label="Layers"]') !== null || /Layers/.test(strip.innerText),
      help: parts.some((p) => /help|\?|what/i.test(p.name)),
      over: row.scrollWidth - row.clientWidth,
      names: parts.map((p) => p.name),
    };
  });
const text = async (px) => {
  await desk.page.evaluate((step) => document.documentElement.style.setProperty("--k-fs-step", `${step}px`), px - 12);
  await desk.run(2);
  await sleep(200);
};

for (const [width, height] of [[1024, 768], [1280, 720], [1366, 768], [1440, 900], [1920, 1080]])
  test(`${width}x${height}: at text 12 to 15 the chart's head is whole, Layers and the ? with it`, { skip }, async () => {
    await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC" });
    await desk.run(4);
    let first = null;
    for (const px of [12, 13, 14, 15]) {
      await text(px);
      const at = await head();
      first ??= at;
      assert.deepEqual(at.cut, [], `text ${px}: ${JSON.stringify(at)}`);
      assert.ok(at.over <= 0, `text ${px}: ${JSON.stringify(at)}`);
      assert.ok(at.layers && at.help, `text ${px}: ${JSON.stringify(at)}`);
      // the timeframes are seven buttons or one menu, never both and never a part of them
      assert.ok(at.frames === 7 || at.frames <= 1, `text ${px}: ${JSON.stringify(at)}`);
    }
    if (width === 1920) assert.equal(first.frames, 7, "with room every timeframe is a button");
    // back at the smaller text the head is as it was
    await text(12);
    assert.deepEqual((await head()).names, first.names);
  });
