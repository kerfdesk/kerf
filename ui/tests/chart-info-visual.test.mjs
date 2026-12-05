// The info line of the active chart in headless Chrome on the sandbox: funding per hour (signed, coloured), the countdown to the next
// hourly payment, the 24h volume and the live spread, in one line under the candle readout that never wraps or clips and gives up its
// items from the right when the chart is narrow; it is in the chart the pointer worked on last, and a spot pair has no funding. At
// 1280x720 and 1920x1080.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART, openChart, read } from "./chart-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-info");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const move = (x, y) => desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});

/** Every info line on the page: which chart it is in, its items, its box and whether it fits itself. */
const lines = () =>
  desk.page.evaluate((selector) => {
    const charts = [...document.querySelectorAll(selector)];
    return [...document.querySelectorAll("[data-chart-info]")].map((line) => {
      const wrap = line.closest(selector);
      const rect = line.getBoundingClientRect();
      const box = wrap.getBoundingClientRect();
      const [paneW] = (wrap.dataset.chartPaneSize || "0x0").split("x").map(Number);
      return {
        chart: charts.indexOf(wrap),
        items: line.dataset.chartInfo.split(","),
        text: line.innerText.replace(/\s+/g, " ").trim(),
        height: rect.height,
        inside: rect.left >= box.left - 0.5 && rect.right <= box.left + paneW + 0.5,
        clipped: line.scrollWidth > line.clientWidth + 1,
        values: Object.fromEntries([...line.querySelectorAll("[data-chart-info-item]")].map((item) => [item.dataset.chartInfoItem, item.innerText.replace(/\s+/g, " ").trim()])),
        funding: line.querySelector('[data-chart-info-item="funding"] span:last-child')?.className ?? "",
      };
    });
  }, CHART);

const ORDER = ["funding", "next", "volume", "spread"];

for (const [width, height] of SIZES) {
  test(`${width}x${height}: one chart has the whole line under its readout: funding per hour, the countdown, the volume and the spread, on one row inside the chart`, { skip }, async () => {
    await openChart(desk, { width, height });
    await desk.run(8);
    await sleep(200);
    const [info, ...more] = await lines();
    assert.deepEqual(more, [], "one chart, one line");
    assert.deepEqual(info.items, ORDER, `all four fit at ${width}: ${info.text}`);
    assert.match(info.values.funding, /^Fund [+-]?\d\.\d{4}%\/h$/);
    assert.match(info.values.next, /^Next \d\d:\d\d$/);
    assert.match(info.values.volume, /^Vol \$\d[\d.]*[KMB]?$/);
    assert.match(info.values.spread, /^Spr \d+(\.\d)? bps$/);
    assert.ok(info.height > 0 && info.height <= 16, `one row: ${info.height}px`);
    assert.equal(info.inside, true, "inside the chart");
    assert.equal(info.clipped, false, "nothing cut");
    // the funding is coloured by its sign
    assert.match(info.funding, /text-(bid|ask|fg)\b/);
    // it sits under the candle readout, not over it
    const stacked = await desk.page.evaluate(() => {
      const readout = document.querySelector("[data-chart-readout]").getBoundingClientRect();
      const line = document.querySelector("[data-chart-info]").getBoundingClientRect();
      return line.top >= readout.bottom - 1;
    });
    assert.equal(stacked, true, "under the readout");
    // the countdown is on the clock: it moves
    const first = (await lines())[0].values.next;
    await sleep(1300);
    assert.notEqual((await lines())[0].values.next, first, "the countdown ticks");
    await desk.probe(`${width}x${height}: the info line`);
    assert.deepEqual(errors(), []);
  });
}

test("four charts at 1280x720: only the chart the pointer worked on has the line, it gives up items from the right and never wraps, and it follows the pointer to another chart", { skip }, async () => {
  await openChart(desk, { width: 1280, height: 720, layout: "4" });
  await desk.run(8);
  await sleep(200);
  let found = await lines();
  assert.equal(found.length, 1, "one line among four charts");
  const first = found[0];
  assert.ok(first.items.length >= 1 && first.items.length <= 4);
  assert.deepEqual(first.items, ORDER.slice(0, first.items.length), "the items that are left are the first ones: the spread goes first");
  assert.ok(first.height > 0 && first.height <= 16, `one row: ${first.height}`);
  assert.equal(first.clipped, false);
  assert.equal(first.inside, true);
  // the pointer works on another chart: the line is in its header now
  const s = await read(desk, 2);
  await move(s.left + s.paneW * 0.5, s.top + s.paneH * 0.5);
  await desk.page.waitFor((selector) => [...document.querySelectorAll(selector)].findIndex((wrap) => wrap.querySelector("[data-chart-info]")) === 2, { args: [CHART], what: "the line in the third chart" });
  found = await lines();
  assert.equal(found.length, 1);
  assert.equal(found[0].chart, 2);
  assert.equal(found[0].clipped, false);
  assert.equal(found[0].inside, true);
  assert.ok(found[0].height <= 16);
  await desk.probe("four charts, the line in the third");
  assert.deepEqual(errors(), []);
});

test("a spot pair has no funding: its line is the volume and the spread, and it narrows to nothing rather than cutting a word", { skip }, async () => {
  await openChart(desk, { width: 1920, height: 1080, coin: "PURR/USDC" });
  await desk.run(8);
  await sleep(200);
  const [info] = await lines();
  assert.ok(info, `a line on the spot pair: ${JSON.stringify(await lines())}`);
  assert.ok(!info.items.includes("funding") && !info.items.includes("next"), info.text);
  assert.ok(info.items.includes("volume"), info.text);
  assert.equal(info.clipped, false);
  assert.deepEqual(errors(), []);
});
