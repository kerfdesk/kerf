// A row of the order book with 1-click trading on, BOOK and DOM, on both desks: one order for each way to click twice (press-sweep.mjs), also
// when the price or the market changes between the clicks.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { wrong, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-book");
});
after(async () => {
  await desk?.stop();
});

const open = async (mode) => {
  await desk.open({ width: 1600, height: 1000, desk: mode });
  await desk.asRealDesk();
  await desk.run(4);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(3);
  await desk.page.waitFor(() => document.querySelector("[data-one-click-strip]")?.dataset.oneClickStrip === "armed", { what: "1-click trading on" });
};
const ready = (view) => async () => {
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.post("/api/cancel-all", {});
  await desk.run(2);
  const want = view === "dom" ? "[data-ladder-row]" : "[data-book-row]";
  if (!(await desk.exists(want))) {
    await desk.page.click((v) => [...document.querySelectorAll("button")].find((b) => b.offsetParent !== null && b.innerText.trim().toUpperCase() === v), view.toUpperCase());
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [want], what: `the ${view} view` });
  }
  await desk.run(1);
  await sleep(200);
};
// the sixth row under the best bid: post-only, far from the market
const bookRow = () => [...document.querySelectorAll('[data-book-row][data-book-side="bid"]')][5];
const domRow = () => [...document.querySelectorAll('[data-ladder-row][data-row-side="bid"], [data-ladder-row][data-row-side="buy"]')][5] ?? [...document.querySelectorAll("[data-ladder-row]")].at(-6);
const priceMoves = async () => desk.run(40);
const marketMoves = async () => {
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(1);
};

const PLACES = [
  ["modes", "book", "the new desk, BOOK, a row", bookRow],
  ["modes", "dom", "the new desk, DOM, a row", domRow],
  [null, "book", "the Classic desk, BOOK, a row", bookRow],
];

for (const [mode, view, name, find] of PLACES) {
  test(`${name}: each gesture is one order`, { skip }, async () => {
    await open(mode);
    const result = await sweep(desk, { name, prepare: ready(view), find, gestures: ["dbl", "two", "enter", "space", "tap"] });
    assert.deepEqual(wrong(result), [], line(result));
  });
  test(`${name}: the price moved between the clicks of a double, one order`, { skip }, async () => {
    await open(mode);
    const result = await sweep(desk, { name: `${name}; the price moved`, prepare: ready(view), find, gestures: ["moved", "apart"], between: priceMoves });
    assert.deepEqual(wrong(result), [], `${line(result)} ${result.moved.note}`);
  });
  test(`${name}: the market changed between the clicks of a double, one order`, { skip }, async () => {
    await open(mode);
    const result = await sweep(desk, { name: `${name}; the market changed`, prepare: ready(view), find, gestures: ["moved", "apart"], between: marketMoves });
    assert.deepEqual(wrong(result), [], `${line(result)} ${result.moved.note}`);
  });
}
