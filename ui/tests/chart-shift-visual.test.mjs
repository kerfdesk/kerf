// Shift+Click on the chart, in headless Chrome on the sandbox: the order lands on the price under the crosshair, on the market's
// tick grid (on the open, high, low or close of the candle under the pointer while the magnet is on), and the ghost line that
// follows the pointer while Shift is held says that price and the side BEFORE the click, to the digit the click then sends.
// It never fires while a drawing tool is armed, while a menu of the chart is open, when the press began as a drag, or when
// Shift is only held to type a capital letter in a field.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { CHART, modClick, openChart, read } from "./chart-drive.mjs";
import { calibrate, hover, openWorkspaceLevels } from "./chart-lab.mjs";
import { presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-shift");
});

after(async () => {
  await desk?.stop();
});

const SHIFT = { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 };
const shiftDown = () => desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 8, ...SHIFT });
const shiftUp = () => desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...SHIFT });
const ghost = () => desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartGhost ?? "", CHART);
const orders = () => desk.requests("/api/oneclick/order");
const near = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} is not within ${eps} of ${b}`);
const prefs = (magnet) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet } } }) });

/** The desk with the chart, 1-click unlocked, and two resting buys as rulers: a scale to read the price under the pointer on that does not come from the thing being tested. */
async function open({ magnet = false } = {}) {
  await openChart(desk, { prefs: prefs(magnet) });
  await desk.post("/api/oneclick/arm", { on: true });
  const mark = (await desk.state()).selected.ctx.mark;
  const high = Number((mark * 0.9985).toFixed(3));
  const low = Number((mark * 0.9945).toFixed(3));
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: high, usd: 200 });
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: low, usd: 300 });
  await desk.run(4);
  await desk.clearRequests();
  const top = await desk.page.evaluate((selector) => document.querySelector(selector).getBoundingClientRect().top, CHART);
  const rows = await desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartLineRows ?? "[]"), CHART);
  const a = rows.find(([text]) => text.startsWith("BUY $199") || text.startsWith("BUY $200"));
  const b = rows.find(([text]) => text.startsWith("BUY $299") || text.startsWith("BUY $300"));
  assert.ok(a && b, `both rulers are on the chart: ${JSON.stringify(rows)}`);
  const slope = (b[1] - a[1]) / (low - high);
  return { mark, tick: 0.001, priceAt: (y) => high + (y - top - a[1]) / slope, yOf: (px) => top + a[1] + (px - high) * slope };
}

/**
 * The pointer moved with Shift held, and the frames in which the chart takes the move and says its ghost and its readout for the new place. What is read
 * sooner is what the chart said of the place before: a ghost is already there, so waiting for "a ghost" is no wait (on a slow machine the old one was read).
 */
async function aim(x, y) {
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: 8 }).catch(() => {});
  for (let i = 0; i < 3; i += 1) await desk.frame();
}

/** What a ghost says: the side, the price. */
function readGhost(text) {
  const match = /^(BUY|SELL)( STOP)? \$[\d,]+ @ \$([\d.,]+)$/.exec(text);
  assert.ok(match, `a ghost line: ${text}`);
  return { side: match[1], stop: Boolean(match[2]), px: Number(match[3].replace(/,/g, "")) };
}

test("the ghost says the side and the price BEFORE the click, on the tick grid at the crosshair's price, and the click sends exactly that", { skip }, async () => {
  const lab = await open();
  const s = await read(desk);
  const x = s.left + s.paneW * 0.55;
  await shiftDown();
  const cases = [
    { price: lab.mark * 0.9995, side: "BUY" },
    { price: lab.mark * 0.9975, side: "BUY" },
    { price: lab.mark * 1.0006, side: "SELL" },
    { price: lab.mark * 1.0014, side: "SELL" },
  ];
  for (const { price, side } of cases) {
    const y = lab.yOf(price);
    await aim(x, y);
    await desk.page.waitFor((selector, want) => (document.querySelector(selector).dataset.chartGhost ?? "").startsWith(`${want} `), { args: [CHART, side], what: `the ghost of a ${side}` });
    const said = readGhost(await ghost());
    assert.equal(said.side, side);
    assert.ok(Math.abs(Math.round(said.px / lab.tick) * lab.tick - said.px) < 1e-9, `${said.px} is on the tick grid`);
    near(said.px, lab.priceAt(y), 0.007, "the ghost's price is the price under the pointer");
    // the click lands on what the ghost said
    const before = (await orders()).length;
    await modClick(desk, x, y, 8);
    const sent = await orders();
    assert.equal(sent.length, before + 1, "one click, one order");
    assert.equal(sent.at(-1).body.px, said.px, "at the ghost's price, to the digit");
    assert.equal(sent.at(-1).body.is_buy, side === "BUY");
    assert.equal(sent.at(-1).ok, true);
  }
  // the ghost is gone with Shift
  await shiftUp();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: lab.yOf(lab.mark * 0.9995) }).catch(() => {});
  await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartGhost ?? "") === "", { args: [CHART], what: "the ghost to go with Shift" });
  assert.deepEqual(desk.page.errors, []);
});

test("with the magnet on the ghost and the click snap to the open, high, low or close of the candle under the pointer that is nearest to it", { skip }, async () => {
  // the chart of a workspace is tall enough for the four prices of a candle to be a few pixels apart
  const facts = await openWorkspaceLevels(desk, presetWorkspace("clean"), { magnet: true });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.clearRequests();
  const lab = await calibrate(desk, facts);
  const s = await read(desk);
  const index = (bars) => s.left + s.paneW - 1 - (s.offset + bars) * s.spacing;
  await shiftDown();
  let asked = 0;
  for (const bars of [2, 4, 7, 9, 12, 15, 18, 22]) {
    const x = index(bars);
    // over the middle of the candle's own range: the readout of the hovered bar names its four prices
    await aim(x, s.top + s.paneH * 0.4);
    await desk.page.waitFor((selector) => /O\s*[\d.,]+H\s*[\d.,]+L\s*[\d.,]+C\s*[\d.,]+/.test(document.querySelector(selector)?.querySelector("[data-chart-readout]")?.textContent ?? ""), { args: [CHART], what: "the readout of the bar" });
    const text = await desk.page.evaluate((selector) => document.querySelector(selector).querySelector("[data-chart-readout]").textContent, CHART);
    const [open, high, low, close] = ["O", "H", "L", "C"].map((letter) => Number(new RegExp(`${letter}\\s*([\\d.,]+)`).exec(text)[1].replace(/,/g, "")));
    // a pointer 3 px from each of the four prices (and the ones above and below the bar): the ghost is on the nearest of them
    const four = [open, high, low, close];
    const aims = [...four.map((p) => ({ y: lab.yOf(p) + 3, want: p })), { y: lab.yOf(high) - 24, want: high }, { y: lab.yOf(low) + 24, want: low }];
    for (const { y, want } of aims) {
      // a price within 9 px of another of the four is ambiguous for a pointer 3 px from it: not asked
      if (four.some((p) => Math.abs(p - want) > 1e-9 && Math.abs(lab.yOf(p) - lab.yOf(want)) < 9)) continue;
      await aim(x, y);
      await desk.page.waitFor((selector) => /^(BUY|SELL) /.test(document.querySelector(selector).dataset.chartGhost ?? ""), { args: [CHART], what: "the ghost" });
      const said = readGhost(await ghost());
      assert.ok(four.some((p) => Math.abs(p - said.px) < 1e-9), `${said.px} is one of ${open} ${high} ${low} ${close}`);
      assert.equal(said.px, want, `the nearest of the four to the pointer (bar ${bars}, ${lab.priceAt(y).toFixed(3)})`);
      asked += 1;
    }
    // and the click sends the ghost's price
    const y = lab.yOf((open + close) / 2);
    await aim(x, y);
    await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartGhost ?? "") !== "", { args: [CHART], what: "the ghost" });
    const said = readGhost(await ghost());
    const before = (await orders()).length;
    // a hand's time between two entries: a second click on the same row of the screen within half a second is one entry (U-25)
    await new Promise((done) => setTimeout(done, 550));
    await modClick(desk, x, y, 8);
    const sent = await orders();
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).body.px, said.px, `the click sends the ghost's price (bar ${bars})`);
  }
  await shiftUp();
  assert.ok(asked >= 6, `the snap was asked about at least six pointers (${asked})`);
  assert.deepEqual(desk.page.errors, []);
});

test("Shift+Click never fires while a drawing tool is armed, while a menu of the chart is open, when the press began as a drag, or when Shift is held to type a capital letter", { skip }, async () => {
  const lab = await open();
  const s = await read(desk);
  const x = s.left + s.paneW * 0.55;
  const y = lab.yOf(lab.mark * 0.9995);

  // a drawing tool armed: the click is the tool's, no ghost, no order
  await desk.press("^─ Line/Ray$");
  await shiftDown();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: 8 }).catch(() => {});
  await desk.frame();
  assert.equal(await ghost(), "", "no ghost over an armed tool");
  await modClick(desk, x, y, 8);
  assert.deepEqual(await orders(), [], "the armed tool took the click: no order");
  await shiftUp();
  await desk.key("Escape");

  // a menu of the chart open: it has the page's attention, and Shift+Click elsewhere on the chart sends nothing
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", buttons: 2, clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => document.querySelector("[data-chart-menu]") !== null, { what: "the chart's menu" });
  await shiftDown();
  const elsewhere = { x: x - 200, y: lab.yOf(lab.mark * 1.0006) };
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: elsewhere.x, y: elsewhere.y, modifiers: 8 }).catch(() => {});
  await desk.frame();
  assert.equal(await ghost(), "", "no ghost while a menu is open");
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: elsewhere.x, y: elsewhere.y, button: "left", buttons: 1, clickCount: 1, modifiers: 8 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: elsewhere.x, y: elsewhere.y, button: "left", buttons: 0, clickCount: 1, modifiers: 8 });
  await desk.frame();
  assert.deepEqual(await orders(), [], "a menu was open: no order");
  await shiftUp();
  if (await desk.exists("[data-chart-menu]")) await desk.key("Escape");

  // a press that began as a drag is not a click: no ghost while it goes, no order when it ends
  await shiftDown();
  await hover(desk, x, y);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: 8 }).catch(() => {});
  await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartGhost ?? "") !== "", { args: [CHART], what: "the ghost before the press" });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, modifiers: 8 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x - 60, y: y + 4, button: "left", buttons: 1, modifiers: 8 });
  await desk.frame();
  assert.equal(await ghost(), "", "no ghost once the press is a drag");
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x - 4, y, button: "left", buttons: 1, modifiers: 8 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: x - 4, y, button: "left", buttons: 0, clickCount: 1, modifiers: 8 });
  await desk.frame();
  assert.deepEqual(await orders(), [], "a drag that came back to the start is still not a click");
  await shiftUp();

  // Shift pressed in a field to type a capital letter, the pointer resting over the chart, is not a hand on the chart
  await hover(desk, x, y);
  await desk.page.evaluate(() => {
    const field = [...document.querySelectorAll("main input")].find((input) => input.offsetParent !== null && input.value === "1000");
    field.focus();
  });
  await shiftDown();
  await desk.frame();
  assert.equal(await ghost(), "", "no ghost while Shift is pressed in a field");
  // the pointer moved over the chart with Shift held is a hand on the chart whatever has the focus: the ghost comes
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + 30, y, modifiers: 8 }).catch(() => {});
  await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartGhost ?? "") !== "", { args: [CHART], what: "the ghost of a hand on the chart" });
  await shiftUp();
  assert.deepEqual(await orders(), []);
  assert.deepEqual(desk.page.errors, []);
});
