// The pop-out windows (Order Entry, the depth ladder, X-Ray, the positions): one order for each way to press one place twice (press-sweep.mjs).
// Each window keeps its own memory of the last press.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { wrong, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-popouts");
});
after(async () => {
  await desk?.stop();
});

const pop = async (query, ready) => {
  await desk.open({ width: 1100, height: 900, query, ready: () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("#root")?.children.length > 0 });
  await desk.asRealDesk();
  await desk.run(4);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(3);
  await desk.page.waitFor(ready, { what: `the window ${query}` });
  await sleep(300);
};
const checked = (name, result) => assert.deepEqual(wrong(result), [], `${name}: ${line(result)}`);

test("Order Entry in its own window: each gesture is one order", { skip }, async () => {
  const name = "Order Entry in its own window";
  const prepare = async () => {
    await pop("&pop=panel&kind=order", () => document.querySelector("#maker-start") !== null);
    const state = await desk.page.evaluate(() => ({ off: document.querySelector("#maker-start").disabled, text: document.querySelector("#maker-start").innerText.replace(/\s+/g, " ") }));
    assert.equal(state.off, false, `the button is on: ${state.text}`);
  };
  checked(name, await sweep(desk, { name, prepare, find: () => document.querySelector("#maker-start"), gestures: ["dbl", "two", "enter", "space", "tap"] }));
});

test("the depth ladder in its own window, a row: each gesture is one order", { skip }, async () => {
  const name = "the depth ladder in its own window";
  const find = () => [...document.querySelectorAll('[data-ladder-row][data-row-side="bid"], [data-ladder-row][data-row-side="buy"]')][5] ?? [...document.querySelectorAll("[data-ladder-row]")].at(-6);
  const prepare = () => pop("&pop=dom&coin=HYPE", () => document.querySelectorAll("[data-ladder-row]").length > 10);
  checked(name, await sweep(desk, { name, prepare, find, gestures: ["dbl", "two", "tap"] }));
  const moved = await sweep(desk, { name: `${name}; the price moved`, prepare, find, gestures: ["moved", "apart"], between: async () => desk.run(30) });
  checked(`${name}, the price moved`, moved);
});

test("X-Ray in its own window, Mirror: each gesture is one Smart Maker", { skip }, async () => {
  const name = "X-Ray in its own window";
  const prepare = async () => {
    await pop("&pop=panel&kind=xray", () => document.querySelectorAll("[data-xray-row]").length >= 1);
    const spot = await desk.page.evaluate(() => {
      const size = document.querySelector("[data-xray-row] [data-xray-size]");
      size.scrollIntoView({ block: "center" });
      const box = size.getBoundingClientRect();
      return { x: box.left + 10, y: box.top + box.height / 2 };
    });
    await desk.page.mouse("mouseMoved", spot.x, spot.y);
    await desk.page.waitFor(() => getComputedStyle(document.querySelector('[data-xray-row] [data-xray-follow="mirror"]')).visibility === "visible", { what: "the row's buttons" });
  };
  checked(name, await sweep(desk, { name, prepare, find: () => document.querySelector('[data-xray-row] [data-xray-follow="mirror"]'), gestures: ["dbl", "two", "enter", "space", "tap"] }));
});

test("the positions in their own window, Reverse: each gesture is one reverse", { skip }, async () => {
  const name = "the positions in their own window";
  const prepare = async () => {
    await pop("&pop=positions", () => document.querySelector("#root")?.children.length > 0);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
    await desk.run(6);
    await desk.page.waitFor(() => document.querySelector('[data-act="more"]') !== null, { what: "the position's row" });
    await desk.page.click(() => document.querySelector('[data-act="more"]'));
    await desk.page.waitFor(() => document.querySelector('[data-act="reverse"]')?.offsetParent != null, { what: "the row's menu" });
  };
  checked(name, await sweep(desk, { name, prepare, find: () => document.querySelector('[data-act="reverse"]'), gestures: ["dbl", "two", "enter", "space", "tap"] }));
});
