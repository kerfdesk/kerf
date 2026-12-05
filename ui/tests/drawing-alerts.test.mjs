import assert from "node:assert/strict";
import { test } from "node:test";
import { FIB_ALERT_DEFAULT, alertAsks, alertIdsOf, alertKindText, alertLevelNow, alertOffers, bellState, bellsOf, canAlert, liveLinks, removalNote, withLinks } from "../src/drawingAlerts.ts";

const hline = { id: "h", kind: "hline", a: { t: 1000, px: 105.5 }, b: null };
const trend = (extend) => ({ id: "t", kind: "trend", a: { t: 1_000, px: 100 }, b: { t: 3_000, px: 110 }, ...(extend ? { extend } : {}) });
const channel = { id: "c", kind: "channel", a: { t: 1_000, px: 100 }, b: { t: 3_000, px: 110 }, c: { t: 2_000, px: 110 }, extend: "right" };
const rect = { id: "r", kind: "rect", a: { t: 1_000, px: 120 }, b: { t: 2_000, px: 110 } };
const fib = { id: "f", kind: "fib", a: { t: 1_000, px: 100 }, b: { t: 2_000, px: 200 } };
const fibext = { id: "e", kind: "fibext", a: { t: 0, px: 100 }, b: { t: 10, px: 120 }, c: { t: 20, px: 110 } };

test("a horizontal line asks for a price alert at its price", () => {
  const asks = alertAsks(hline, "ETH");
  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0].body, { coin: "ETH", px: 105.5, note: "chart line" });
  assert.equal(asks[0].what, "level");
});

test("a trend line asks for a line alert through its two points, extended as it is drawn", () => {
  assert.deepEqual(alertAsks(trend(), "ETH")[0].body, { coin: "ETH", line: { t1: 1000, p1: 100, t2: 3000, p2: 110, extend: "none" }, note: "trend line" });
  assert.equal(alertAsks(trend("right"), "ETH")[0].body.line.extend, "right");
  assert.equal(alertAsks(trend("both"), "ETH")[0].body.line.extend, "both");
  // drawn right to left: the core puts it left to right itself, the times are sent as they were drawn
  const flipped = { ...trend(), a: { t: 3_000, px: 110 }, b: { t: 1_000, px: 100 } };
  assert.deepEqual(alertAsks(flipped, "ETH")[0].body.line, { t1: 3000, p1: 110, t2: 1000, p2: 100, extend: "none" });
  assert.match(alertAsks({ ...trend(), b: { t: 1_000, px: 120 } }, "ETH"), /different times/);
  assert.match(alertAsks({ ...trend(), b: null }, "ETH"), /no second point/);
});

test("a channel asks for two line alerts, the upper and the lower, and the note says which", () => {
  const asks = alertAsks(channel, "ETH");
  assert.equal(asks.length, 2);
  assert.deepEqual(
    asks.map((ask) => ask.what),
    ["upper", "lower"],
  );
  // the line through (1000, 100) and (3000, 110), and its parallel through (2000, 110): 5 above it
  assert.deepEqual(asks[0].body.line, { t1: 1000, p1: 105, t2: 3000, p2: 115, extend: "right" });
  assert.deepEqual(asks[1].body.line, { t1: 1000, p1: 100, t2: 3000, p2: 110, extend: "right" });
  assert.match(asks[0].body.note, /upper/);
  assert.match(asks[1].body.note, /lower/);
  // an edge that would go below zero is not asked for
  assert.match(alertAsks({ ...channel, c: { t: 2_000, px: 1 }, a: { t: 1_000, px: 10 }, b: { t: 3_000, px: 12 } }, "ETH"), /below zero/);
});

test("a box asks for a zone alert on entering or leaving it, whichever way its corners were drawn", () => {
  assert.deepEqual(alertAsks(rect, "ETH")[0].body, { coin: "ETH", zone: { lo: 110, hi: 120, on: "enter" }, note: "box enter" });
  const exit = alertAsks(rect, "ETH", { on: "exit" });
  assert.deepEqual(exit[0].body.zone, { lo: 110, hi: 120, on: "exit" });
  assert.equal(exit[0].what, "zone exit");
});

test("a Fibonacci asks for price alerts on the levels chosen and none without a choice", () => {
  const asks = alertAsks(fib, "ETH", { ratios: [0.5, 0.618] });
  assert.deepEqual(
    asks.map((ask) => [ask.what, Math.round(ask.body.px * 1000) / 1000]),
    [
      ["fib 0.5", 150],
      ["fib 0.618", 138.2],
    ],
  );
  assert.equal(asks[1].body.coin, "ETH");
  assert.match(alertAsks(fib, "ETH", { ratios: [] }), /at least one level/);
  assert.match(alertAsks(fib, "ETH", { ratios: [1.272] }), /at least one level/, "a level the retracement does not have");
  assert.equal(alertAsks({ ...fib, extra: true }, "ETH", { ratios: [1.272] }).length, 1);
  const ext = alertAsks(fibext, "ETH", { ratios: [1, 1.618] });
  assert.deepEqual(
    ext.map((ask) => ask.what),
    ["fib ext 1", "fib ext 1.618"],
  );
  assert.equal(ext[0].body.px, 130);
  assert.deepEqual(FIB_ALERT_DEFAULT, [0.5, 0.618]);
});

test("what no alert can be set on says so, and a drawing with no market asks for nothing", () => {
  assert.match(alertAsks({ id: "n", kind: "note", a: { t: 1, px: 1 }, b: null, text: "x" }, "ETH"), /cannot be set/);
  assert.match(alertAsks({ id: "l", kind: "long", a: { t: 1, px: 1 }, b: { t: 2, px: 0.9 } }, "ETH"), /cannot be set/);
  assert.equal(alertAsks(hline, ""), "no market");
  assert.equal(canAlert("hline") && canAlert("trend") && canAlert("channel") && canAlert("rect") && canAlert("fib") && canAlert("fibext"), true);
  assert.equal(canAlert("note") || canAlert("long") || canAlert("short"), false);
});

test("the menu offers what a kind of drawing can be alerted on", () => {
  assert.deepEqual(
    alertOffers("hline").map((offer) => offer.action),
    ["cross"],
  );
  assert.deepEqual(
    alertOffers("rect").map((offer) => [offer.action, offer.label]),
    [
      ["enter", "Alert on enter..."],
      ["exit", "Alert on exit..."],
    ],
  );
  assert.deepEqual(
    alertOffers("fib").map((offer) => offer.action),
    ["levels"],
  );
  assert.match(alertOffers("trend", "right")[0].detail, /on to the right/);
  assert.match(alertOffers("channel")[0].detail, /two alerts/);
  assert.deepEqual(alertOffers("note"), []);
});

const waiting = { id: 7, coin: "ETH", px: 100, way: "up", note: "", created_ms: 1, fired_ms: null, fired_px: null };
const fired = { ...waiting, id: 8, fired_ms: 5, fired_px: 101 };

test("the bell of a drawing: none, waiting while one alert waits, filled once every one has fired", () => {
  const drawing = (...ids) => ({ alerts: ids.map((id) => ({ id, what: "level" })) });
  assert.equal(bellState({}, [waiting]), "none");
  assert.equal(bellState(drawing(7), [waiting]), "waiting");
  assert.equal(bellState(drawing(8), [fired]), "fired");
  assert.equal(bellState(drawing(7, 8), [waiting, fired]), "waiting", "one still waits");
  assert.equal(bellState(drawing(9), [waiting, fired]), "none", "an alert removed elsewhere is no longer the drawing's");
  assert.equal(bellState(drawing(7), undefined), "none");
  assert.deepEqual(bellsOf([{ id: "a", alerts: [{ id: 7, what: "level" }] }, { id: "b" }, { id: "c", alerts: [{ id: 8, what: "line" }] }], [waiting, fired]), { a: "waiting", c: "fired" });
  assert.deepEqual(
    liveLinks(drawing(7, 9), [waiting]).map((entry) => entry.alert.id),
    [7],
  );
  assert.deepEqual(alertIdsOf(drawing(7, 8, 9), [waiting, fired]), [7, 8]);
});

test("the alerts a drawing just set are added to its links, once each", () => {
  const drawing = { id: "t", kind: "trend", a: { t: 1, px: 1 }, b: { t: 2, px: 2 }, alerts: [{ id: 1, what: "line" }] };
  const next = withLinks(drawing, [{ id: 2, what: "line" }, { id: 1, what: "line" }]);
  assert.deepEqual(next.alerts, [
    { id: 2, what: "line" },
    { id: 1, what: "line" },
  ]);
  assert.deepEqual(withLinks({ id: "x", kind: "hline", a: { t: 1, px: 1 }, b: null }, [{ id: 5, what: "level" }]).alerts, [{ id: 5, what: "level" }]);
  assert.equal(removalNote(1), "This drawing has an alert on the desk.");
  assert.equal(removalNote(3), "This drawing has 3 alerts on the desk.");
});

test("the list reads a line alert at the level the line has now, a zone alert as a zone", () => {
  const line = { t1: 1_000, p1: 100, t2: 3_000, p2: 110, extend: "right" };
  assert.equal(alertLevelNow({ px: 100, line }, 2_000), 105);
  assert.equal(alertLevelNow({ px: 100, line }, 5_000), 120, "on past its second point");
  assert.equal(alertLevelNow({ px: 100, line }, 500), null, "not before its first");
  assert.equal(alertLevelNow({ px: 100, line: { ...line, extend: "both" } }, 0), 95);
  assert.equal(alertLevelNow({ px: 100, line: { ...line, extend: "none" } }, 3_500), null, "an ended line");
  assert.equal(alertLevelNow({ px: 100, line: { ...line, extend: "none" } }, 2_000), 105);
  assert.equal(alertLevelNow({ px: 42 }, 1), 42, "a level is where it was set");
  assert.equal(alertKindText({}), "level");
  assert.equal(alertKindText({ line }), "line");
  assert.equal(alertKindText({ zone: { lo: 1, hi: 2, on: "exit" } }), "exit zone");
});
