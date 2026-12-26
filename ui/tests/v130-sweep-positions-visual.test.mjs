// Reverse, and a close of a share, from the positions' row and from the entry line on the chart, 1-click trading on: one request for each
// way to press twice (press-sweep.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { ENTRY, EXIT, wrong, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-positions");
});
after(async () => {
  await desk?.stop();
});

const position = async () => {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
  await desk.run(6);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "HYPE"), { what: "the position" });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(3);
  await sleep(300);
};
/** The new desk, a long of $3,000, the menu of its row open. */
const rowMenu = async () => {
  await desk.open({ width: 1600, height: 1000, desk: "modes" });
  await desk.asRealDesk();
  await desk.run(4);
  await position();
  await desk.page.click(() => document.querySelector('[data-act="more"]'));
  await desk.page.waitFor(() => document.querySelector('[data-act="reverse"]')?.offsetParent != null, { what: "the row's menu" });
};
/** The Classic desk, the same long, the pointer at its entry line: 25%, 50% and Flip. */
const entryLine = async () => {
  await openChart(desk, { width: 1920, height: 1080 });
  await position();
  const s = await read(desk);
  const y = await desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const row = JSON.parse(wrap.dataset.chartLineRows ?? "[]").find(([text]) => text.startsWith("ENTRY"));
    return row ? wrap.getBoundingClientRect().top + row[1] : null;
  }, CHART);
  assert.ok(y != null, "the entry line is on the chart");
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: s.left + s.paneW * 0.45, y: y - 10 });
  await desk.page.waitFor(() => { const el = document.querySelector("[data-entry-cluster]"); return Boolean(el) && getComputedStyle(el).display !== "none"; }, { what: "the buttons at the entry line" });
};

const PLACES = [
  ["the position's row, Reverse", rowMenu, () => document.querySelector('[data-act="reverse"]'), ENTRY],
  ["the entry line, Flip", entryLine, () => document.querySelector("[data-quick-flip]"), ENTRY],
  ["the position's row, Close 25%", rowMenu, () => document.querySelector('[data-act="close-25"]'), EXIT],
  ["the entry line, 25%", entryLine, () => document.querySelector('[data-quick-close="25"]'), EXIT],
];
for (const [name, prepare, find, routes] of PLACES) {
  test(`${name}: each gesture is one request`, { skip }, async () => {
    const result = await sweep(desk, { name, prepare, find, routes, gestures: ["dbl", "two", "enter", "space", "tap"] });
    assert.deepEqual(wrong(result), [], line(result));
  });
}
