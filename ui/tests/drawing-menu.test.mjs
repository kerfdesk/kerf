import assert from "node:assert/strict";
import { test } from "node:test";
import { alertMarks, lineMarks } from "../src/chart.ts";
import { menuItems } from "../src/chartMenu.ts";

const input = (over = {}) => ({ px: 99.9, pxText: "99.9", last: 100, bestBid: 99.95, bestAsk: 100.05, oneClick: false, quickUsd: 100, ...over });
const by = (items, action) => items.find((item) => item.action === action);

test("each kind of drawing offers the alerts it can carry, and one that set alerts offers to remove them", () => {
  const on = (kind, over = {}) => menuItems(input({ drawing: { id: "d", kind, px: 98, pxText: "98", ...over } }));
  const actions = (items) => items.map((item) => item.action).filter((action) => action.startsWith("drawing-") || action === "line-alert");
  assert.deepEqual(actions(on("hline")), ["drawing-remove", "line-alert"]);
  assert.deepEqual(actions(on("trend")), ["drawing-remove", "drawing-alert-cross"]);
  assert.deepEqual(actions(on("channel")), ["drawing-remove", "drawing-alert-cross"]);
  assert.deepEqual(actions(on("rect")), ["drawing-remove", "drawing-alert-enter", "drawing-alert-exit"]);
  assert.deepEqual(actions(on("fib")), ["drawing-remove", "drawing-alert-levels"]);
  assert.deepEqual(actions(on("fibext")), ["drawing-remove", "drawing-alert-levels"]);
  assert.deepEqual(actions(on("note")), ["drawing-remove"], "a note has nothing to alert on");
  assert.deepEqual(actions(on("long")), ["drawing-remove"], "an R:R box is executed, not alerted");
  assert.equal(by(on("trend"), "drawing-alert-cross").label, "Alert when crossed...");
  assert.match(by(on("trend", { extend: "right" }), "drawing-alert-cross").detail, /on to the right/);
  assert.equal(by(on("rect"), "drawing-alert-enter").label, "Alert on enter...");
  assert.equal(by(on("rect"), "drawing-alert-exit").label, "Alert on exit...");
  assert.equal(by(on("long"), "drawing-remove").label, "Delete long R:R box");
  assert.equal(by(on("fib"), "drawing-remove").label, "Delete Fib retracement");
  assert.deepEqual(actions(on("trend", { linked: 2 })), ["drawing-remove", "drawing-alert-cross", "drawing-alerts-clear"]);
  assert.equal(by(on("trend", { linked: 0 }), "drawing-alerts-clear"), undefined);
  // a chart that cannot alert says why on every one of them
  const off = on("rect", { alertsOff: "a replaying chart has no alerts" });
  for (const action of ["drawing-alert-enter", "drawing-alert-exit"]) {
    assert.equal(by(off, action).enabled, false);
    assert.match(by(off, action).why, /no alerts/);
  }
  assert.equal(by(on("hline", { alertsOff: "no alerts here" }), "line-alert").enabled, false);
  assert.equal(by(on("hline", { alertsOff: "no alerts here" }), "line-alert").why, "no alerts here");
  // the rest of the menu is where it was
  assert.deepEqual(
    on("trend")
      .map((item) => item.action)
      .slice(-4),
    ["buy", "sell", "breakout", "alert"],
  );
});

test("a line the user drew carries the look it was given: its color, dash and width, and whether it keeps its name", () => {
  const drawings = [
    { id: "a", kind: "hline", a: { t: 1, px: 100 }, b: null },
    { id: "b", kind: "hline", a: { t: 1, px: 105 }, b: null, style: { color: "#c9aa7c", width: 3, dash: "dashed", label: false } },
  ];
  const [plain, styled] = lineMarks(drawings, null);
  assert.deepEqual(plain.look, { color: "#7aa2cf", dash: [], width: 1, name: true }, "a tool's own look when nothing was chosen");
  assert.deepEqual(styled.look, { color: "#c9aa7c", dash: [6 + 3, 4], width: 3, name: false });
  // what the user made the default of the tool is what a line without a style of its own looks like
  const book = { templates: [], defaults: { hline: { color: "#8fc9b0", width: 2, dash: "dotted", label: true } } };
  assert.deepEqual(lineMarks(drawings, null, book)[0].look, { color: "#8fc9b0", dash: [1, 4], width: 2, name: true });
});

test("an alert on a sloped line or a zone is not a flat line on the chart: its drawing carries it", () => {
  const alerts = [
    { id: 1, coin: "BTC", px: 100, way: "up", note: "", created_ms: 1, fired_ms: null, fired_px: null },
    { id: 2, coin: "BTC", px: 101, way: "up", note: "", created_ms: 1, fired_ms: null, fired_px: null, line: { t1: 1, p1: 100, t2: 2, p2: 110, extend: "right" } },
    { id: 3, coin: "BTC", px: 90, way: "down", note: "", created_ms: 1, fired_ms: null, fired_px: null, zone: { lo: 90, hi: 95, on: "enter" } },
  ];
  assert.deepEqual(
    alertMarks("BTC", alerts, 2).map((mark) => mark.alertId),
    [1],
  );
});
