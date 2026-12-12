// v1.2.3, the control scale: the rules that judge what the page showed (tests/v123-control-scale-lib.mjs), on made-up pages, so a rule that stopped working is found here
// and not by a screen that happened to look right. The page itself is measured in tests/v123-control-scale.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIN_PX, ROW_PX, SWITCH_PX, judge, sideBySide, smallSeg, smallSwitch, smallTick } from "./v123-control-scale-lib.mjs";

let next = 1;
/** a control at (left, top) of the given width and height, whose three nearest ancestors are `chain` */
const control = (o) => ({ kind: "btn", tag: "button", text: "x", hook: "", allowed: null, own: next++, chain: [1000], w: o.w ?? 40, left: o.left ?? 0, right: (o.left ?? 0) + (o.w ?? 40), top: o.top ?? 0, bottom: (o.top ?? 0) + o.h, ...o });
const page = (controls, others = [], ticks = [], switches = [], segs = []) => ({ controls, others, ticks, switches, segs, matched: [] });
/** a segment of a segmented control that is `h` high */
const seg = (o) => ({ h: 24, w: 60, text: "DOM", hook: "", allowed: null, by: [], ...o });
/** a switch whose element (the row of its track and words) is `h` high */
const sw = (o) => ({ h: 24, w: 160, on: "false", tag: "button", text: "Reduce only", hook: "", allowed: null, by: [], ...o });
/** a tick-box whose click target (the row it stands in) is `h` high */
const tick = (o) => ({ h: 24, w: 120, bare: false, inTable: false, text: "Reduce only", hook: "", allowed: null, by: [], ...o });

test("a control of the scale under 24 px high is found, one at 24 or more is not", () => {
  const verdict = judge(page([control({ h: 23.5 }), control({ h: 24, left: 100, chain: [2000] }), control({ h: 32, left: 200, chain: [3000] })]));
  assert.deepEqual(verdict.small.map((c) => c.h), [23.5]);
});

test("a control inside the allow-list is not judged, alone or in a row", () => {
  const verdict = judge(page([control({ h: 16, allowed: "[data-positions-table]" }), control({ h: 32, left: 100 })]));
  assert.deepEqual(verdict.small, []);
  assert.deepEqual(verdict.rows, []);
});

test("controls side by side that are not one height are a row that fails", () => {
  const verdict = judge(page([control({ h: 24, left: 0 }), control({ h: 32, left: 50 }), control({ h: 32, left: 100 })]));
  assert.equal(verdict.rows.length, 1);
  assert.deepEqual(verdict.rows[0].map((c) => c.h).sort(), [24, 32, 32]);
});

test("a row of one height is fine, and a half pixel of border is one height", () => {
  assert.deepEqual(judge(page([control({ h: 32, left: 0 }), control({ h: 32, left: 50 }), control({ h: 31.5, left: 100 })])).rows, []);
  assert.equal(judge(page([control({ h: 32, left: 0 }), control({ h: 29, left: 50 })])).rows.length, 1);
});

test("controls on different rows, or far apart in the page, are not a row", () => {
  // one under the other: they overlap in width and not in height
  assert.deepEqual(judge(page([control({ h: 24, left: 0, top: 0 }), control({ h: 32, left: 0, top: 40 })])).rows, []);
  // no ancestor shared within three levels: two panels that happen to line up
  assert.deepEqual(judge(page([control({ h: 24, left: 0, chain: [1, 2, 3] }), control({ h: 32, left: 80, chain: [4, 5, 6] })])).rows, []);
  // one inside the other (a group and what it holds) is no row
  const outer = control({ h: 32, left: 0, w: 200 });
  const inner = control({ h: 24, left: 10, w: 40, chain: [outer.own, 1000] });
  assert.equal(sideBySide(outer, inner), false);
});

test("a label that sits in a Field beside a seg-group is a row through the shared grid", () => {
  // a segmented control (26) and a field (30), each in its own Field wrapper, both in one grid: the Setup Risk tab of the review (DR-23)
  const seg = control({ kind: "seg-group", h: 26, left: 0, w: 200, chain: [11, 50, 51] });
  const field = control({ kind: "field", tag: "input", h: 30, left: 210, w: 200, chain: [12, 50, 51] });
  assert.equal(sideBySide(seg, field), true);
  assert.equal(judge(page([seg, field])).rows.length, 1);
});

test("the census counts the heights, and the other clicked things under 24 px are passed on", () => {
  const verdict = judge(page([control({ h: 32 }), control({ h: 32, left: 50 }), control({ h: 24, left: 100 })], [{ tag: "button", h: 16, w: 16, text: "i", hook: "chip", allowed: null }, { tag: "button", h: 16, w: 16, text: "j", hook: "chip", allowed: "[data-task-list]" }]));
  assert.deepEqual(verdict.heights, { 24: 1, 32: 2 });
  assert.deepEqual(verdict.others.map((o) => o.text), ["i"]);
  assert.equal(MIN_PX, 24);
});

test("a tick-box is judged by its row: 24 px, 20 in a table row, and one with no row at all is its own 13 px box", () => {
  assert.equal(ROW_PX, 20);
  assert.equal(smallTick(tick({ h: 24 })), false);
  assert.equal(smallTick(tick({ h: 18 })), true, "the old 18 px row of a dialog");
  assert.equal(smallTick(tick({ h: 20 })), true, "20 px is the row of a table only");
  assert.equal(smallTick(tick({ h: 20, inTable: true })), false);
  assert.equal(smallTick(tick({ h: 19, inTable: true })), true);
  assert.equal(smallTick(tick({ h: 24, bare: true })), true, "a box with no label has no words to click, whatever its height");
  const verdict = judge(page([], [], [tick({ h: 24 }), tick({ h: 18, text: "Keep the stop" }), tick({ h: 16, allowed: "[data-x]" }), tick({ h: 13, bare: true, text: "" })]));
  assert.deepEqual(verdict.ticks.map((t) => t.text), ["Keep the stop", ""]);
  // a page that reports no ticks (an older call) is judged as having none
  assert.deepEqual(judge({ controls: [], others: [], matched: [] }).ticks, []);
});

test("a switch is judged by its element, the row of its track and words: 24 px, however small the track drawn inside it", () => {
  assert.equal(SWITCH_PX, 24);
  assert.equal(smallSwitch(sw({ h: 18 })), true, "the old Toggle with no hint: its track was 16 and its row 18");
  assert.equal(smallSwitch(sw({ h: 20 })), true, "the old follower switch of the Copy panel");
  assert.equal(smallSwitch(sw({ h: 23.9 })), true);
  assert.equal(smallSwitch(sw({ h: 24 })), false);
  assert.equal(smallSwitch(sw({ h: 40 })), false, "a switch with a hint under its words is taller than 24 and fine");
  const verdict = judge(page([], [], [], [sw({ h: 24 }), sw({ h: 16, text: "Keep stop", on: "true" }), sw({ h: 12, allowed: "[data-x]" }), sw({ h: 32 })]));
  assert.deepEqual(verdict.switches.map((w) => w.text), ["Keep stop"]);
  // a switch never counts twice: it is not one of the "other" clicked things
  assert.deepEqual(verdict.others, []);
  // a page that reports no switches (an older call) is judged as having none
  assert.deepEqual(judge({ controls: [], others: [], matched: [] }).switches, []);
});

test("a segment is judged on its own: a group of 24 whose border leaves each segment 22 is found, and a segment of 24 or more is not", () => {
  assert.equal(smallSeg(seg({ h: 22 })), true, "the segments of a small group, with the 1 px border the group kept");
  assert.equal(smallSeg(seg({ h: 23.9 })), true);
  assert.equal(smallSeg(seg({ h: 24 })), false);
  assert.equal(smallSeg(seg({ h: 26 })), false, "the segments of a normal group (32 less its padding) are 26");
  const verdict = judge(page([], [], [], [], [seg({ h: 22, text: "Tape" }), seg({ h: 24 }), seg({ h: 14, allowed: "[data-task-list]" })]));
  assert.deepEqual(verdict.segs.map((g) => g.text), ["Tape"]);
  assert.deepEqual(judge({ controls: [], others: [], matched: [] }).segs, [], "a page that reports no segments (an older call) has none to judge");
});
