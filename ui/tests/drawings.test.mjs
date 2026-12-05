import assert from "node:assert/strict";
import { test } from "node:test";
import { addDrawing, DRAWING_KINDS, distanceToSegment, drawingDistance, drawingHandles, drawingId, drawingName, drawingsChangedElsewhere, drawingsKey, formatDrawings, loadDrawings, MAX_DRAWINGS, moveHandle, newDrawing, noteWidth, parseDrawings, pickDrawing, removeDrawing, saveDrawings, settleDrawing, toolPoints } from "../src/drawings.ts";

const hline = (id, px) => ({ id, kind: "hline", a: { t: 1000, px }, b: null });
const trend = (id, a, b) => ({ id, kind: "trend", a, b });
const rect = (id, a, b) => ({ id, kind: "rect", a, b });

function memory() {
  const data = new Map();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

test("drawings are kept per market under their own key", () => {
  assert.equal(drawingsKey("BTC"), "kerf.chart.drawings:BTC");
  assert.notEqual(drawingsKey("BTC"), drawingsKey("xyz:NVDA"));
  const storage = memory();
  assert.equal(saveDrawings("BTC", [hline("a", 100)], storage), true);
  assert.equal(saveDrawings("ETH", [hline("b", 3000), hline("c", 3100)], storage), true);
  assert.deepEqual(loadDrawings("BTC", storage), [hline("a", 100)]);
  assert.deepEqual(
    loadDrawings("ETH", storage).map((d) => d.id),
    ["b", "c"],
  );
  assert.deepEqual(loadDrawings("SOL", storage), []);
});

test("every kind of drawing survives its stored text", () => {
  const list = [hline("a", 100.5), trend("b", { t: 10, px: 1 }, { t: 20, px: 2 }), rect("c", { t: 10, px: 5 }, { t: 30, px: 3 })];
  assert.deepEqual(parseDrawings(formatDrawings(list)), list);
});

test("what is not a drawing is dropped, never an error", () => {
  assert.deepEqual(parseDrawings(null), []);
  assert.deepEqual(parseDrawings(""), []);
  assert.deepEqual(parseDrawings("{not json"), []);
  assert.deepEqual(parseDrawings('{"a":1}'), []);
  const text = JSON.stringify([
    hline("ok", 10),
    { id: "x", kind: "circle", a: { t: 1, px: 1 }, b: null },
    { id: "y", kind: "hline", a: { t: 1, px: -5 }, b: null },
    { id: "z", kind: "trend", a: { t: 1, px: 1 }, b: null },
    { id: "w", kind: "rect", a: { t: "1", px: 1 }, b: { t: 2, px: 2 } },
    { kind: "hline", a: { t: 1, px: 1 } },
    hline("ok", 11),
    null,
    7,
  ]);
  assert.deepEqual(
    parseDrawings(text).map((d) => [d.id, d.a.px]),
    [["ok", 10]],
    "the second of two with one id is dropped",
  );
});

test("a market keeps at most 100 drawings, the oldest go first", () => {
  let list = [];
  for (let i = 0; i < MAX_DRAWINGS + 5; i++) list = addDrawing(list, hline(`d${i}`, 100 + i));
  assert.equal(list.length, MAX_DRAWINGS);
  assert.equal(list[0].id, "d5");
  assert.equal(parseDrawings(formatDrawings(list)).length, MAX_DRAWINGS);
  // the same id replaces, never doubles
  const again = addDrawing(list, hline("d50", 1));
  assert.equal(again.length, MAX_DRAWINGS);
  assert.equal(again.filter((d) => d.id === "d50").length, 1);
  assert.equal(again[again.length - 1].a.px, 1);
  assert.deepEqual(
    removeDrawing([hline("a", 1), hline("b", 2)], "a").map((d) => d.id),
    ["b"],
  );
  assert.deepEqual(removeDrawing([hline("a", 1)], "zzz").length, 1);
});

test("a browser that refuses storage keeps the drawings on the page only", () => {
  const throwing = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("full");
    },
  };
  assert.deepEqual(loadDrawings("BTC", throwing), []);
  assert.equal(saveDrawings("BTC", [hline("a", 1)], throwing), false);
  assert.deepEqual(loadDrawings("BTC", null), []);
  assert.equal(saveDrawings("BTC", [hline("a", 1)], null), false);
});

test("a new drawing is made from its clicks: a rectangle's corners are put in order, a line needs one point", () => {
  const a = { t: 500, px: 10 };
  const b = { t: 100, px: 20 };
  assert.deepEqual(newDrawing("rect", a, b, "r"), { id: "r", kind: "rect", a: { t: 100, px: 20 }, b: { t: 500, px: 10 } });
  assert.deepEqual(newDrawing("trend", a, b, "t"), { id: "t", kind: "trend", a, b });
  assert.deepEqual(newDrawing("hline", a, b, "h"), { id: "h", kind: "hline", a, b: null });
  assert.deepEqual(newDrawing("trend", a, null, "t2").b, a, "a second click that never came ends where it began");
  assert.notEqual(drawingId(), drawingId());
  assert.equal(drawingName("hline"), "line");
  assert.equal(drawingName("trend"), "trend line");
  assert.equal(drawingName("rect"), "rectangle");
});

test("the distance to a segment is to its nearest point", () => {
  const a = { x: 0, y: 0 };
  const b = { x: 10, y: 0 };
  assert.equal(distanceToSegment({ x: 5, y: 3 }, a, b), 3);
  assert.equal(distanceToSegment({ x: -3, y: 4 }, a, b), 5, "beyond the end: to the end");
  assert.equal(distanceToSegment({ x: 14, y: 3 }, a, b), 5);
  assert.equal(distanceToSegment({ x: 3, y: 4 }, a, a), 5, "a segment of no length is a point");
});

// the chart: x is the time / 10, y is 500 - the price
const project = (point) => ({ x: point.t / 10, y: 500 - point.px });

test("a pointer is at a distance from a drawing by its own kind", () => {
  // a horizontal line is its row, whatever the x
  assert.equal(drawingDistance(hline("h", 400), project, 7, 103), 3);
  // a trend line is its segment
  const t = trend("t", { t: 0, px: 400 }, { t: 1000, px: 400 });
  assert.equal(drawingDistance(t, project, 50, 100), 0);
  assert.equal(drawingDistance(t, project, 50, 110), 10);
  assert.equal(drawingDistance(t, project, 150, 100), 50, "past the end");
  const slanted = trend("s", { t: 0, px: 400 }, { t: 1000, px: 300 });
  assert.ok(Math.abs(drawingDistance(slanted, project, 50, 100) - 50 / Math.SQRT2) < 1e-9);
  // a rectangle is its outline: inside is not near
  const r = rect("r", { t: 100, px: 450 }, { t: 500, px: 350 });
  assert.equal(drawingDistance(r, project, 30, 50), 0, "on the top edge");
  assert.equal(drawingDistance(r, project, 30, 100), 20, "inside a 40 x 100 box: the nearest side is 20 away");
  // a drawing the chart cannot place is not hit
  assert.equal(drawingDistance(t, () => null, 0, 0), null);
  assert.equal(drawingDistance({ ...t, b: null }, project, 0, 0), null);
});

test("the drawing under the pointer is the nearest one within reach, the later drawn on a tie", () => {
  const near = hline("near", 400);
  const far = hline("far", 395);
  assert.equal(pickDrawing([far, near], project, 5, 101)?.id, "near");
  assert.equal(pickDrawing([far, near], project, 5, 106)?.id, "far", "1 px from it, 6 from the other");
  assert.equal(pickDrawing([far, near], project, 5, 120), null);
  const same = hline("same", 400);
  assert.equal(pickDrawing([near, same], project, 5, 100)?.id, "same");
  assert.equal(pickDrawing([], project, 0, 0), null);
  assert.equal(pickDrawing([near], project, 5, 108, 10)?.id, "near", "a wider reach");
});

test("a drawing changed in another window is taken only for this market, and the selection only while its drawing is there", () => {
  const storage = memory();
  saveDrawings("BTC", [hline("a", 100), hline("b", 110)], storage);
  saveDrawings("ETH", [hline("c", 3000)], storage);
  // another market's key, or no key (storage cleared) is not this chart's business
  assert.equal(drawingsChangedElsewhere(drawingsKey("ETH"), "BTC", "a", storage), null);
  assert.equal(drawingsChangedElsewhere("kerf.hotkeys", "BTC", null, storage), null);
  assert.equal(drawingsChangedElsewhere(null, "BTC", null, storage), null);
  // its own: the drawings as saved there, the selection kept while it is among them
  assert.deepEqual(drawingsChangedElsewhere(drawingsKey("BTC"), "BTC", "b", storage), { drawings: [hline("a", 100), hline("b", 110)], selected: "b" });
  assert.deepEqual(drawingsChangedElsewhere(drawingsKey("BTC"), "BTC", null, storage), { drawings: [hline("a", 100), hline("b", 110)], selected: null });
  // the selected drawing was removed in the other window: nothing stays selected
  saveDrawings("BTC", [hline("a", 100)], storage);
  assert.deepEqual(drawingsChangedElsewhere(drawingsKey("BTC"), "BTC", "b", storage), { drawings: [hline("a", 100)], selected: null });
  // all of them gone, or storage unreadable: an empty chart, never a throw
  saveDrawings("BTC", [], storage);
  assert.deepEqual(drawingsChangedElsewhere(drawingsKey("BTC"), "BTC", "a", storage), { drawings: [], selected: null });
  assert.deepEqual(drawingsChangedElsewhere(drawingsKey("BTC"), "BTC", "a", null), { drawings: [], selected: null });
});

// the tools added after the first three

test("every tool is in the table with the clicks it takes, in three groups of the toolbar", () => {
  assert.deepEqual(
    DRAWING_KINDS.map((tool) => [tool.kind, tool.points, tool.group]),
    [
      ["hline", 1, "draw"],
      ["trend", 2, "draw"],
      ["rect", 2, "draw"],
      ["measure", 2, "draw"],
      ["channel", 3, "draw"],
      ["note", 1, "draw"],
      ["fib", 2, "fib"],
      ["fibext", 3, "fib"],
      ["long", 1, "risk"],
      ["short", 1, "risk"],
    ],
  );
  assert.equal(toolPoints("channel"), 3);
  assert.equal(toolPoints("note"), 1);
  assert.deepEqual(
    DRAWING_KINDS.filter((tool) => tool.main).map((tool) => tool.label),
    ["─ Line/Ray", "╱ Trendline", "▭ Zone", "Measure", "R:R"],
    "the drawings of the toolbar's own row (the anchored VWAP is the sixth, an analysis tool); the others are under More",
  );
  assert.deepEqual(
    DRAWING_KINDS.filter((tool) => !tool.main).map((tool) => tool.kind),
    ["channel", "note", "fib", "fibext", "short"],
  );
  assert.equal(drawingName("fib"), "Fib retracement");
  assert.equal(drawingName("long"), "long R:R box");
});

test("the kinds with a third point, a text or options keep them through their stored text", () => {
  const list = [
    { id: "f", kind: "fib", a: { t: 10, px: 100 }, b: { t: 20, px: 200 }, extra: true, style: { color: "#c9aa7c", label: false } },
    { id: "e", kind: "fibext", a: { t: 10, px: 100 }, b: { t: 20, px: 200 }, c: { t: 30, px: 150 } },
    { id: "c", kind: "channel", a: { t: 10, px: 100 }, b: { t: 20, px: 110 }, c: { t: 15, px: 112 }, middle: true, extend: "both", alerts: [{ id: 4, what: "upper" }] },
    { id: "n", kind: "note", a: { t: 10, px: 100 }, b: null, text: "support from the open" },
  ];
  assert.deepEqual(parseDrawings(formatDrawings(list)), list);
  const broken = [
    { id: "e", kind: "fibext", a: { t: 10, px: 100 }, b: { t: 20, px: 200 } },
    { id: "c", kind: "channel", a: { t: 10, px: 100 }, b: { t: 20, px: 110 }, c: { t: 1 } },
    { id: "n", kind: "note", a: { t: 10, px: 100 }, b: null },
    { id: "ok", kind: "channel", a: { t: 10, px: 100 }, b: { t: 20, px: 110 }, c: { t: 15, px: 112 }, extend: "left", middle: "yes", alerts: [{ id: "x" }, { id: 2, what: 5 }] },
  ];
  const back = parseDrawings(JSON.stringify(broken));
  assert.deepEqual(back.map((d) => d.id), ["ok"], "a third point or a text it needs");
  assert.equal("extend" in back[0] || "middle" in back[0] || "alerts" in back[0], false, "options that are not options are not kept");
  const long = parseDrawings(JSON.stringify([{ id: "x", kind: "note", a: { t: 1, px: 1 }, b: null, text: "y".repeat(500) }]));
  assert.equal(long[0].text.length, 200);
  // a drawing made from three clicks
  assert.deepEqual(newDrawing("channel", { t: 1, px: 1 }, { t: 2, px: 2 }, "k", { c: { t: 3, px: 3 } }), { id: "k", kind: "channel", a: { t: 1, px: 1 }, b: { t: 2, px: 2 }, c: { t: 3, px: 3 } });
  assert.deepEqual(newDrawing("note", { t: 1, px: 1 }, null, "m", { text: "hi" }), { id: "m", kind: "note", a: { t: 1, px: 1 }, b: null, text: "hi" });
  assert.equal(newDrawing("note", { t: 1, px: 1 }, null, "m").text, "", "a note starts with no text");
});

test("a pointer is near a Fibonacci by its levels, a channel by its lines, a note by its box, an R:R box by its levels and its body", () => {
  const fib = { id: "f", kind: "fib", a: { t: 0, px: 300 }, b: { t: 1000, px: 400 } };
  // level 0.5 is at 350: y = 150, between x = 0 and 100
  assert.equal(drawingDistance(fib, project, 50, 150), 0);
  assert.equal(drawingDistance(fib, project, 90, 152), 2);
  assert.equal(drawingDistance(fib, project, 150, 150), 50, "levels end where the move does");
  const channel = { id: "c", kind: "channel", a: { t: 0, px: 300 }, b: { t: 1000, px: 300 }, c: { t: 500, px: 340 } };
  assert.equal(drawingDistance(channel, project, 50, 200), 0, "the base line");
  assert.equal(drawingDistance(channel, project, 50, 160), 0, "its parallel");
  assert.equal(drawingDistance(channel, project, 50, 180), 20, "the middle line is not there unless it is drawn");
  assert.equal(drawingDistance({ ...channel, middle: true }, project, 50, 180), 0);
  assert.equal(drawingDistance({ ...channel, extend: "right" }, project, 400, 200), 0, "on past its second point");
  assert.equal(drawingDistance(channel, project, 400, 200), 300);
  const note = { id: "n", kind: "note", a: { t: 0, px: 300 }, b: null, text: "hello" };
  assert.equal(drawingDistance(note, project, 20, 205), 0, "inside its box");
  assert.ok(drawingDistance(note, project, 200, 200) > 100);
  assert.equal(noteWidth("hello"), 40);
  assert.equal(noteWidth(""), noteWidth("Note"), "an empty note is as wide as its placeholder");
  const box = { id: "b", kind: "long", a: { t: 0, px: 300 }, b: { t: 1000, px: 290 }, rr: { targets: [{ px: 320, share: 100 }], risk: { mode: "usd", value: 10 } } };
  assert.equal(drawingDistance(box, project, 50, 200), 0, "the entry line");
  assert.equal(drawingDistance(box, project, 50, 188), 3, "inside the body, almost on it");
  assert.equal(drawingDistance(box, project, 50, 150), 30, "above the target");
  assert.equal(pickDrawing([box], project, 50, 190)?.id, "b");
});

test("the handles of a drawing and what dragging each of them does", () => {
  const trendLine = { id: "t", kind: "trend", a: { t: 1, px: 1 }, b: { t: 2, px: 2 } };
  assert.deepEqual(drawingHandles(trendLine).map((h) => h.id), ["a", "b"]);
  assert.deepEqual(drawingHandles({ id: "c", kind: "channel", a: { t: 1, px: 1 }, b: { t: 2, px: 2 }, c: { t: 3, px: 3 } }).map((h) => h.id), ["a", "b", "c"]);
  assert.deepEqual(drawingHandles({ id: "n", kind: "note", a: { t: 1, px: 1 }, b: null, text: "x" }).map((h) => h.id), ["a"]);
  assert.deepEqual(drawingHandles(hline("h", 5)), [], "a horizontal line has its price tag");
  assert.deepEqual(moveHandle(trendLine, "b", { t: 5, px: 9 }, 0.01).b, { t: 5, px: 9 });
  assert.deepEqual(moveHandle(trendLine, "a", { t: 5, px: 9 }, 0.01).a, { t: 5, px: 9 });
  assert.equal(moveHandle(trendLine, "c", { t: 5, px: 9 }, 0.01), trendLine, "a point it does not have");
  // a rectangle dragged inside out is put in order when it is let go
  const dragged = moveHandle(rect("r", { t: 100, px: 450 }, { t: 500, px: 350 }), "a", { t: 900, px: 300 }, 0.01);
  assert.deepEqual(settleDrawing(dragged), { id: "r", kind: "rect", a: { t: 500, px: 350 }, b: { t: 900, px: 300 } });
  assert.equal(settleDrawing(trendLine), trendLine);
});

// ---- the measurement and the ray of the six-tool row ----

test("a measurement is a two-point drawing, kept per ticker through its stored text, handles at both ends", () => {
  const measure = newDrawing("measure", { t: 1000, px: 100 }, { t: 5000, px: 104 }, "m1");
  assert.deepEqual([measure.kind, measure.a, measure.b], ["measure", { t: 1000, px: 100 }, { t: 5000, px: 104 }]);
  assert.equal(toolPoints("measure"), 2);
  assert.equal(drawingName("measure"), "measurement");
  assert.deepEqual(parseDrawings(formatDrawings([measure])), [measure]);
  assert.deepEqual(parseDrawings(JSON.stringify([{ id: "m", kind: "measure", a: { t: 1, px: 1 } }])), [], "one point is no measurement");
  assert.deepEqual(drawingHandles(measure).map((h) => h.id), ["a", "b"]);
  const moved = moveHandle(measure, "b", { t: 9000, px: 90 }, 0.01);
  assert.deepEqual(moved.b, { t: 9000, px: 90 });
  // the segment between its ends is what a pointer takes hold of
  const project = (p) => ({ x: p.t / 100, y: 200 - p.px });
  assert.ok(drawingDistance(measure, project, 30, 98) < 0.5);
  assert.equal(pickDrawing([measure], project, 500, 500), null);
  const storage = memory();
  assert.ok(saveDrawings("HYPE", [measure], storage));
  assert.deepEqual(loadDrawings("HYPE", storage), [measure]);
  assert.deepEqual(loadDrawings("ETH", storage), [], "another ticker has its own");
});

test("a ray is a horizontal line that starts at its candle: kept as such, and picked only from there on", () => {
  const ray = { ...hline("r", 100), a: { t: 5000, px: 100 }, ray: true };
  assert.deepEqual(parseDrawings(formatDrawings([ray]))[0].ray, true);
  assert.equal(parseDrawings(formatDrawings([hline("h", 100)]))[0].ray, undefined, "a plain line is not a ray");
  assert.equal(parseDrawings(JSON.stringify([{ ...hline("x", 100), ray: "yes" }]))[0].ray, undefined, "only a real flag counts");
  // the kind of a ray is never a trend line's: `ray` means nothing on another kind
  assert.equal(parseDrawings(JSON.stringify([{ ...trend("t", { t: 1, px: 1 }, { t: 2, px: 2 }), ray: true }]))[0].ray, undefined);
  const project = (p) => ({ x: p.t / 100, y: 200 - p.px });
  // the ray starts at x = 50: a pointer on its row to the right is on it, to the left of its start it is not
  assert.equal(drawingDistance(ray, project, 300, 100), 0);
  assert.equal(drawingDistance(ray, project, 10, 100), null);
  assert.equal(pickDrawing([ray], project, 10, 100), null);
  assert.equal(pickDrawing([ray], project, 300, 102)?.id, "r");
  // a full line is picked anywhere along its row
  assert.equal(pickDrawing([hline("h", 100)], project, 10, 100)?.id, "h");
});
