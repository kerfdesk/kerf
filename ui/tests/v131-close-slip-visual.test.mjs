// The close of a position's row against the row that comes under the pointer (part P of the 1.3.0 look, point 11). With 1-click unlocked the first click
// closes the position at once, its row leaves the table and the next row moves up under the pointer, which has not moved: the second click of a double,
// and every further click of a run, must close nothing of that row. A click after the hand has rested for half a second is a press of its own and closes it.
// Real clicks of the mouse at one place of the window, on the desk's simulated core.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("close-slip");
});

after(async () => {
  await desk?.stop();
});

const held = async (coin) => Math.abs(Number((await desk.state()).positions.find((p) => p.coin === coin)?.szi ?? 0));
const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-position-row], [data-position-card]")].map((row) => row.getAttribute("data-position-row") ?? row.getAttribute("data-position-card")));
/** the middle of the Close of a row, in the window */
const closeOf = (coin) =>
  desk.page.evaluate((c) => {
    const box = document.querySelector(`[data-position-row="${c}"] [data-close-share="1"], [data-position-card="${c}"] [data-close-share="1"]`)?.getBoundingClientRect();
    return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
  }, coin);
const clickAt = async ({ x, y }) => {
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
};
/** when the page saw each press, ms of its own clock */
const presses = () => desk.page.evaluate(() => window.__presses);

/** Two positions (a table of rows: from three on the positions fold into cards, and the table would change its form as one leaves), 1-click unlocked, the Positions tab in front. */
async function openWithTwo() {
  await desk.open({ width: 1440, height: 900 });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 600 });
  await desk.run(16);
  await desk.bottomTab("^Positions");
  await desk.run(8);
  await desk.page.evaluate(() => {
    window.__presses = [];
    window.addEventListener("mousedown", () => window.__presses.push(performance.now()), true);
  });
}

/**
 * One run of the scene: the first row is closed by a click, then three more clicks fall on the same place while the next row stands there. Answers what was
 * held after them, or null when the machine was too slow for the clicks to be a run (a gap of 0.45 s or more between two of them).
 */
async function run() {
  await openWithTwo();
  const order = await rows();
  assert.equal(order.length, 2, `two rows: ${order}`);
  const [first, second] = order;
  const place = await closeOf(first);
  assert.ok(place, `the Close of ${first}`);
  const before = await held(second);
  assert.ok(before > 0);
  await clickAt(place);
  for (let i = 0; i < 20 && (await rows())[0] === first; i++) await desk.run(1);
  assert.equal(await held(first), 0, `${first} is closed by the first click`);
  const moved = await closeOf(second);
  assert.ok(moved && Math.abs(moved.x - place.x) <= 4 && Math.abs(moved.y - place.y) <= 4, `the Close of ${second} stands where the pointer is: ${JSON.stringify(moved)} against ${JSON.stringify(place)}`);
  // the second click of the double, a pixel aside (two single clicks for the browser), and two more of the run
  await clickAt({ x: place.x + 1, y: place.y });
  await sleep(250);
  await clickAt(place);
  await sleep(250);
  await clickAt({ x: place.x, y: place.y + 1 });
  await desk.run(6);
  const at = await presses();
  const gaps = at.slice(1).map((t, i) => Math.round(t - at[i]));
  if (gaps.some((gap) => gap >= 450)) return { slow: gaps };
  return { first, second, before, after: await held(second), place, gaps };
}

test("1-click unlocked: Close on a row, the row leaves, and three more quick clicks on the same place close nothing of the row that came there; a click after a pause closes it", { skip }, async () => {
  let scene = null;
  for (let attempt = 0; attempt < 4 && !scene?.second; attempt++) scene = await run();
  assert.ok(scene?.second, `the clicks never came as a run on this machine: ${JSON.stringify(scene)}`);
  assert.equal(scene.after, scene.before, `${scene.second} keeps its size after the run of clicks (gaps ${scene.gaps} ms)`);
  assert.ok((await rows()).includes(scene.second));
  // the hand rested: this click is meant
  await sleep(650);
  await clickAt(scene.place);
  for (let i = 0; i < 20 && (await rows()).includes(scene.second); i++) await desk.run(1);
  assert.equal(await held(scene.second), 0, `${scene.second} is closed by a click of its own`);
});
