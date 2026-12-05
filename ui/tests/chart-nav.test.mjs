// How a chart is moved: the state machine of the price scale (Auto, manual, the price-to-bar lock), the gate
// of a drag, the maths of a pan, a wheel and an axis drag, what is where on a chart, the snapping of a price to
// a candle, the attributes a chart publishes, Alt+R and the door the page drives a chart by (src/chartNav.ts,
// src/hotkeys.ts). No browser: the pointer code that applies this is walked in tests/chart-nav-visual.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DRAG_SLOP,
  NAV_COMMANDS,
  NO_NAV,
  activeNav,
  boxesTouch,
  chartCommand,
  fitRange,
  fitSpacing,
  gateStep,
  lockedRange,
  logicalAt,
  magnetPrice,
  navAttributes,
  navHandle,
  newGate,
  panPrice,
  panTime,
  pointerOn,
  regionAt,
  registerNav,
  sameNav,
  scaleStep,
  scrollTime,
  stretchPrice,
  stretchTime,
  wheelFactor,
  xOfLogical,
  zoomPrice,
  zoomTime,
} from "../src/chartNav.ts";
import { resolveChartKey, resolveHotkey } from "../src/hotkeys.ts";

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);
const BOUNDS = { min: 1.5, max: 400 };
const VIEW = { width: 1000, barSpacing: 8, rightOffset: 3 };

test("a vertical drag, the price axis, the price wheel and Fit turn the scale manual; a double click, Reset and a new market take it back", () => {
  const auto = { auto: true, lock: false };
  for (const event of ["vertical-drag", "price-axis-drag", "price-wheel", "fit", "auto-off"]) assert.deepEqual(scaleStep(auto, event), { auto: false, lock: false }, event);
  const manual = { auto: false, lock: true };
  for (const event of ["double-click", "auto-on", "reset", "market-change"]) assert.deepEqual(scaleStep(manual, event), { auto: true, lock: true }, `${event} keeps the lock`);
  // the lock needs a range of its own: turning it on makes the scale manual, turning it off leaves it as it is
  assert.deepEqual(scaleStep({ auto: true, lock: false }, "lock-on"), { auto: false, lock: true });
  assert.deepEqual(scaleStep({ auto: true, lock: true }, "lock-off"), { auto: true, lock: false });
  assert.deepEqual(scaleStep({ auto: false, lock: true }, "lock-off"), { auto: false, lock: false });
});

test("a drag begins past the slop, and only a move of more than 3 px up or down engages the price scale", () => {
  assert.equal(DRAG_SLOP, 3);
  let gate = newGate(100, 100);
  let step = gateStep(gate, 102, 101);
  assert.deepEqual([step.begin, step.engage, step.gate.moved], [false, false, false], "inside the slop nothing moves: a click stays a click");
  step = gateStep(step.gate, 108, 101);
  assert.deepEqual([step.begin, step.engage, step.gate.moved, step.gate.vertical], [true, false, true, false], "sideways: the chart follows, the scale stays Auto");
  step = gateStep(step.gate, 140, 103);
  assert.equal(step.engage, false, "3 px up or down is still no vertical move");
  step = gateStep(step.gate, 160, 104);
  assert.deepEqual([step.begin, step.engage, step.gate.vertical], [false, true, true], "the first move past 3 px engages once");
  step = gateStep(step.gate, 170, 130);
  assert.deepEqual([step.begin, step.engage], [false, false], "and only once");
  // a purely horizontal drag never engages, however far
  gate = newGate(10, 10);
  for (let x = 20; x <= 900; x += 40) gate = gateStep(gate, x, 12).gate;
  assert.equal(gate.vertical, false);
  // straight up: begins and engages at the same move
  step = gateStep(newGate(50, 50), 50, 40);
  assert.deepEqual([step.begin, step.engage], [true, true]);
});

test("a pan follows the pointer 1:1: the bar under the pointer stays under it", () => {
  for (const dx of [-250, -3, 0, 17, 400]) {
    const moved = panTime(VIEW, dx);
    const x = 612;
    // the bar that was at x - dx before the drag is at x after it
    near(logicalAt(VIEW, x - dx), logicalAt(moved, x), 1e-9);
    assert.equal(moved.barSpacing, VIEW.barSpacing);
  }
  // dragging right shows older bars: the right offset falls by the bars the pointer travelled
  near(panTime(VIEW, 80).rightOffset, VIEW.rightOffset - 10);
  // a wheel pan toward the newest
  near(scrollTime(VIEW, 5).rightOffset, VIEW.rightOffset + 5);
});

test("a wheel zoom keeps the bar under the cursor where it is, at any anchor and any step", () => {
  for (const anchor of [0, 123, 500, 999]) {
    for (const factor of [0.5, 0.909, 1.1, 2.4]) {
      const next = zoomTime(VIEW, anchor, factor, BOUNDS);
      near(logicalAt(VIEW, anchor), logicalAt(next, anchor), 1e-9);
      near(xOfLogical(next, logicalAt(VIEW, anchor)), anchor, 1e-6);
      near(next.barSpacing, Math.min(BOUNDS.max, Math.max(BOUNDS.min, VIEW.barSpacing * factor)));
    }
  }
  // the bounds hold, and the anchor still holds at them
  const wide = zoomTime(VIEW, 400, 1000, BOUNDS);
  assert.equal(wide.barSpacing, BOUNDS.max);
  near(logicalAt(VIEW, 400), logicalAt(wide, 400), 1e-9);
  assert.equal(zoomTime(VIEW, 400, 0.0001, BOUNDS).barSpacing, BOUNDS.min);
  // a notch of a mouse wheel is about 10 %: up zooms in, down zooms out, and a trackpad's small delta is finer
  near(wheelFactor(-100), 1.1, 0.01);
  near(wheelFactor(100), 0.909, 0.01);
  assert.ok(wheelFactor(-4) > 1 && wheelFactor(-4) < 1.01);
  assert.equal(wheelFactor(0), 1);
  assert.ok(wheelFactor(-100000) <= wheelFactor(-240) + 1e-12, "one event never zooms more than a fixed step");
  assert.ok(wheelFactor(-3, 1) > wheelFactor(-1, 1), "lines are a mouse wheel's notches");
});

test("a drag on the time axis stretches the bars around the right edge of the pane", () => {
  const left = stretchTime(VIEW, 600, 520, BOUNDS);
  assert.ok(left.barSpacing > VIEW.barSpacing, "the pointer going left makes the bars wider");
  assert.equal(left.rightOffset, VIEW.rightOffset, "the newest bar's distance from the right edge is kept");
  near(logicalAt(left, VIEW.width - 1), logicalAt(VIEW, VIEW.width - 1), 1e-9);
  const right = stretchTime(VIEW, 600, 700, BOUNDS);
  assert.ok(right.barSpacing < VIEW.barSpacing);
  assert.equal(stretchTime(VIEW, 600, 600, BOUNDS).barSpacing, VIEW.barSpacing);
  assert.equal(stretchTime(VIEW, 600, -50000, BOUNDS).barSpacing, VIEW.barSpacing * 10, "a drag stretches by ten at most");
  assert.equal(stretchTime({ ...VIEW, barSpacing: 300 }, 600, -50000, BOUNDS).barSpacing, BOUNDS.max, "and never past the bounds");
});

test("the price scale: a pan moves the range by the pixels dragged, a zoom keeps the price under the cursor, the axis drag works around the middle", () => {
  const range = { from: 100, to: 110 };
  // 60 px of a 120 px range: down shows higher prices, by half the span
  assert.deepEqual(panPrice(range, 60, 120), { from: 105, to: 115 });
  assert.deepEqual(panPrice(range, -12, 120), { from: 99, to: 109 });
  for (const anchor of [100, 103.7, 110, 120]) {
    for (const factor of [0.5, 0.91, 1.1, 3]) {
      const next = zoomPrice(range, anchor, factor, 0.0001, 1e6);
      // the anchor sits at the same fraction of the range before and after
      near((anchor - range.from) / (range.to - range.from), (anchor - next.from) / (next.to - next.from), 1e-9);
      near(next.to - next.from, 10 * factor, 1e-9);
    }
  }
  const limited = zoomPrice(range, 105, 1e-9, 2, 50);
  near(limited.to - limited.from, 2);
  assert.equal(zoomPrice(range, 105, 1e9, 2, 50).to - zoomPrice(range, 105, 1e9, 2, 50).from, 50);
  // the axis: up stretches the candles (a narrower range), down squeezes them, around the middle
  const up = stretchPrice(range, 200, 140, 0.01, 1e6);
  assert.ok(up.to - up.from < 10);
  near((up.from + up.to) / 2, 105);
  const down = stretchPrice(range, 200, 260, 0.01, 1e6);
  assert.ok(down.to - down.from > 10);
  near((down.from + down.to) / 2, 105);
  assert.deepEqual(stretchPrice(range, 200, 200, 0.01, 1e6), range);
});

test("with the lock on a time zoom scales the price range by the same factor around the middle", () => {
  const range = { from: 100, to: 110 };
  // the bars twice as wide: the price span half, so a candle keeps its proportions
  const zoomedIn = lockedRange(range, 2, 0.01, 1e6);
  near(zoomedIn.to - zoomedIn.from, 5);
  near((zoomedIn.from + zoomedIn.to) / 2, 105);
  const zoomedOut = lockedRange(range, 0.5, 0.01, 1e6);
  near(zoomedOut.to - zoomedOut.from, 20);
  // the ratio of price span to bars across is the same before and after
  const time = zoomTime(VIEW, 500, 1.37, BOUNDS);
  const locked = lockedRange(range, time.barSpacing / VIEW.barSpacing, 0.01, 1e6);
  near((range.to - range.from) * VIEW.barSpacing, (locked.to - locked.from) * time.barSpacing, 1e-9);
  assert.deepEqual(lockedRange(range, 1, 0.01, 1e6), range);
});

test("Fit takes the highs and lows of the candles with a margin, and the bar width that fills the pane", () => {
  const candles = [
    { h: 105, l: 99 },
    { h: 111, l: 101 },
    { h: 108, l: 96 },
  ];
  const fitted = fitRange(candles, 0.1);
  near(fitted.from, 96 - 1.5);
  near(fitted.to, 111 + 1.5);
  assert.equal(fitRange([]), null);
  assert.equal(fitRange([{ h: NaN, l: NaN }]), null);
  // a flat market still has a range
  const flat = fitRange([{ h: 50, l: 50 }]);
  assert.ok(flat.to > flat.from);
  near(fitSpacing(1000, 297, 3, BOUNDS), 1000 / 300);
  assert.equal(fitSpacing(1000, 1, 0, BOUNDS), 400, "never wider than the bound");
  assert.equal(fitSpacing(100, 5000, 3, BOUNDS), 1.5, "never narrower than the bound");
});

test("which part of the chart a pixel is on: the pane, the panes under it, the price axis, the time axis", () => {
  const g = { paneW: 900, mainH: 188, panesH: 250, chartW: 966, chartH: 276 };
  assert.equal(regionAt(10, 10, g), "pane");
  assert.equal(regionAt(900, 188, g), "pane", "the edges belong to the pane");
  assert.equal(regionAt(300, 220, g), "subpane");
  assert.equal(regionAt(930, 100, g), "price-axis");
  assert.equal(regionAt(930, 220, g), "outside", "the axis of a pane under the candles is not the price scale of the chart");
  assert.equal(regionAt(300, 262, g), "time-axis");
  assert.equal(regionAt(930, 262, g), "outside", "the corner of the two axes");
  assert.equal(regionAt(-1, 10, g), "outside");
  assert.equal(regionAt(300, 300, g), "outside");
});

test("the scale bar steps aside from a label that is near it, and from nothing else", () => {
  const bar = { x: 700, y: 150, w: 160, h: 20 };
  assert.equal(boxesTouch(bar, { x: 4, y: 143, w: 80, h: 14 }), false, "a name at the left edge is far from it");
  assert.equal(boxesTouch(bar, { x: 690, y: 143, w: 60, h: 14 }), true);
  assert.equal(boxesTouch(bar, { x: 640, y: 143, w: 57, h: 14 }), true, "within the gap");
  assert.equal(boxesTouch(bar, { x: 640, y: 143, w: 56, h: 14 }), false, "a gap of the full 4 px is clear");
  assert.equal(boxesTouch(bar, { x: 600, y: 143, w: 60, h: 14 }), false);
  assert.equal(boxesTouch(bar, { x: 720, y: 100, w: 80, h: 14 }), false, "another row");
});

test("the magnet puts a price on the open, high, low or close nearest to it", () => {
  const candle = { o: 100, h: 106, l: 98, c: 103 };
  assert.equal(magnetPrice(candle, 105.4, 10, Infinity), 106);
  assert.equal(magnetPrice(candle, 98.9, 10, Infinity), 98);
  assert.equal(magnetPrice(candle, 101.4, 10, Infinity), 100);
  assert.equal(magnetPrice(candle, 102.2, 10, Infinity), 103);
  // within a reach of pixels only; and no candle, no snap
  assert.equal(magnetPrice(candle, 104.6, 10, 5), 104.6);
  assert.equal(magnetPrice(candle, 105.6, 10, 8), 106);
  assert.equal(magnetPrice(null, 101.1, 10), 101.1);
  assert.equal(magnetPrice(candle, 101.1, 0), 101.1);
});

test("a chart publishes its scale, lock, crosshair, magnet, price range and bar width as data-chart attributes", () => {
  assert.deepEqual(navAttributes({ auto: false, lock: true, crosshair: true, magnet: false, range: { from: 63.9707, to: 64.5203 }, spacing: 9.76712, offset: -12.3584 }), {
    "data-chart-scale": "manual",
    "data-chart-lock": "on",
    "data-chart-crosshair": "on",
    "data-chart-magnet": "off",
    "data-chart-price-from": "63.9707",
    "data-chart-price-to": "64.5203",
    "data-chart-spacing": "9.767",
    "data-chart-offset": "-12.358",
  });
  assert.equal(navAttributes(NO_NAV)["data-chart-scale"], "auto");
  assert.equal(navAttributes(NO_NAV)["data-chart-price-from"], "", "before the chart has a scale");
  const a = { ...NO_NAV, range: { from: 1, to: 2 }, spacing: 5, offset: 3 };
  assert.equal(sameNav(a, { ...a, range: { from: 1 + 1e-12, to: 2 } }), true, "a range is said to nine digits");
  assert.equal(sameNav(a, { ...a, auto: false }), false);
  assert.equal(sameNav(a, { ...a, spacing: 5.01 }), false);
});

test("Alt+R is the chart's key: silent in a text field, behind a dialog, on a repeat and with any other modifier, and never Shift+R", () => {
  const key = (extra = {}) => ({ key: "r", shiftKey: false, ctrlKey: false, altKey: true, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false, ...extra });
  const open = { overlayOpen: false };
  assert.equal(resolveChartKey(key(), open), "reset");
  assert.equal(resolveChartKey(key({ key: "R" }), open), "reset");
  assert.equal(resolveChartKey(key({ targetTag: "INPUT" }), open), null);
  assert.equal(resolveChartKey(key({ targetTag: "textarea" }), open), null);
  assert.equal(resolveChartKey(key({ targetTag: "SELECT" }), open), null);
  assert.equal(resolveChartKey(key({ targetEditable: true }), open), null);
  assert.equal(resolveChartKey(key(), { overlayOpen: true }), null);
  assert.equal(resolveChartKey(key({ repeat: true }), open), null);
  assert.equal(resolveChartKey(key({ altKey: false }), open), null, "R alone is a letter");
  assert.equal(resolveChartKey(key({ shiftKey: true }), open), null, "Shift+Alt+R is not the chart's");
  assert.equal(resolveChartKey(key({ ctrlKey: true }), open), null);
  assert.equal(resolveChartKey(key({ metaKey: true }), open), null);
  assert.equal(resolveChartKey(key({ key: "a" }), open), null);
  // Shift+R was the reverse hotkey until v1.1.3 and fires nothing now (Reverse Position has no default key); Alt+R is not a trading key either
  const context = { enabled: true, overlayOpen: false, coin: "BTC", stale: false, sizeUsd: 100, hasPosition: true };
  const hot = (extra) => resolveHotkey({ key: "r", shiftKey: true, ctrlKey: false, altKey: false, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false, ...extra }, context);
  assert.equal(hot({}), null);
  assert.equal(hot({ shiftKey: false, altKey: true }), null);
  assert.equal(hot({ altKey: true }), null);
});

test("a chart is driven by its box, its place or `active`; the one the pointer is on (or was on last) is the active one", () => {
  const log = [];
  // boxes with the document order the registry asks of them: a number says where each stands
  const box = (order) => ({ order, contains: (other) => other === box.byOrder?.get(order), compareDocumentPosition: (other) => (other.order > order ? 4 : 2) });
  const wraps = [box(1), box(2), box(3)];
  box.byOrder = new Map(wraps.map((wrap) => [wrap.order, wrap]));
  const handles = wraps.map((wrap) => ({ wrap, command: (command, on) => log.push([wrap.order, command, on]), snapshot: () => NO_NAV }));
  // registered out of order on purpose
  const offs = [handles[2], handles[0], handles[1]].map((handle) => registerNav(handle));
  assert.equal(navHandle(wraps[1]), handles[1]);
  assert.equal(navHandle(0), handles[0]);
  assert.equal(navHandle(2), handles[2]);
  assert.equal(navHandle(7), null);
  assert.equal(activeNav(), handles[0], "no pointer yet: the first chart of the page");
  pointerOn(handles[2]);
  assert.equal(activeNav(), handles[2]);
  pointerOn(null);
  assert.equal(activeNav(), handles[2], "the pointer is on none: the chart it was on last");
  assert.equal(chartCommand("active", "reset"), true);
  assert.equal(chartCommand(wraps[0], "lock", true), true);
  assert.equal(chartCommand(1, "fit"), true);
  assert.deepEqual(log, [[3, "reset", undefined], [1, "lock", true], [2, "fit", undefined]]);
  assert.equal(chartCommand(9, "auto"), false);
  assert.deepEqual([...NAV_COMMANDS], ["auto", "fit", "reset", "lock", "crosshair", "magnet"]);
  offs[2]();
  assert.equal(chartCommand(wraps[1], "magnet"), false, "a chart that went away takes no command");
  offs[0]();
  assert.equal(activeNav(), handles[0], "and the one the pointer was on, once it is gone, is no longer asked");
  offs[1]();
  assert.equal(activeNav(), null);
});
