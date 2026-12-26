// Shift+Click on the chart with the pointer at rest (part P of the 1.3.0 look, point 12). Shift is held, the pointer stands on a price under the last one and
// the line there says BUY; the hand does not move, the market does, and the last price falls through the pointer's price. The line must be counted again
// (a limit above the last price is a SELL), and the click must place the order the line names: before, the line kept saying BUY while the click sold.
// A real pointer and real clicks on the desk's simulated core, whose price walks by its seed.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { CHART, openChart, read } from "./chart-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("shift-rest");
});

after(async () => {
  await desk?.stop();
});

const SHIFT = { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 };
const shiftDown = () => desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 8, ...SHIFT });
const shiftUp = () => desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...SHIFT });
const ghost = () => desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartGhost ?? "", CHART);
const orders = () => desk.requests("/api/oneclick/order");
const prefs = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false } } }) };
const frames = async (n) => {
  for (let i = 0; i < n; i += 1) await desk.frame();
};
const mark = async () => (await desk.state()).selected.ctx.mark;

/** What a line says: the side and the price. */
function readLine(text) {
  const match = /^(BUY|SELL) \$[\d,.]+ @ \$([\d.,]+)$/.exec(text);
  assert.ok(match, `a line of an order: "${text}"`);
  return { side: match[1], px: Number(match[2].replace(/,/g, "")) };
}

test("Shift held, the pointer at rest, the price falls through it: the line is counted again, and the click places what the line says", { skip }, async () => {
  await openChart(desk, { prefs });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(4);
  await desk.clearRequests();
  const s = await read(desk);
  const x = s.left + s.paneW * 0.55;
  // a place on the pane a little under the last price: the first row from the middle down whose line says BUY
  await shiftDown();
  let y = null;
  let cameToRest = "";
  for (let at = s.top + s.paneH * 0.2; at < s.top + s.paneH * 0.7 && y === null; at += 4) {
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: at, modifiers: 8 }).catch(() => {});
    await frames(3);
    cameToRest = await ghost();
    if (cameToRest.startsWith("BUY ")) y = at;
  }
  assert.ok(y !== null, `a place under the last price: "${cameToRest}"`);
  const first = readLine(cameToRest);
  // the market moves, the hand does not: no event of the mouse from here to the click
  let now = await mark();
  for (let i = 0; i < 1500 && !(now < first.px * 0.9996); i += 1) {
    await desk.run(4);
    now = await mark();
  }
  assert.ok(now < first.px * 0.9996, `the price of the sandbox fell through the pointer's price: ${now} against ${first.px}`);
  await frames(4);
  const text = await ghost();
  const before = (await orders()).length;
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, modifiers: 8 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1, modifiers: 8 });
  await frames(3);
  await desk.run(2);
  const sent = (await orders()).slice(before);
  await shiftUp();
  const placed = sent.map((order) => `${order.body.is_buy ? "BUY" : "SELL"} @ ${order.body.px}`);
  const said = /^(BUY|SELL) /.test(text) ? readLine(text) : null;
  assert.deepEqual(placed, said ? [`${said.side} @ ${said.px}`] : [], `the click placed what the line said, "${text}" (when the pointer came to rest: "${cameToRest}", the price then went to ${now})`);
  assert.ok(said, `the line names an order: "${text}"`);
  assert.equal(said.side, "SELL", `the pointer's price is above the last price now: the line was counted again ("${text}")`);
  assert.equal(sent[0].ok, true);
  // and its size is the one the line names (the Smart Maker form's, as the line says before the click)
  const dollars = Number(/\$([\d,.]+) @/.exec(text)[1].replace(/,/g, ""));
  assert.ok(Math.abs(sent[0].body.usd - dollars) <= 0.5, `the size on the line, $${dollars}, is the size sent: ${sent[0].body.usd}`);
});
