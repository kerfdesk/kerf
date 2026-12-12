// KERF v1.2.0, brief G: no unreadable overlaps on the chart's canvas.
//
// The chart draws a text at a price level for the position's ENTRY, its stop and take-profits, the working orders, the Live R:R Box (its tags and its
// panel with EXECUTE), the reference venues' prices (Binance, Coinbase), the last price, alerts and the user's lines. They used to be placed one by one and
// stood on each other when their prices were a few ticks apart. Now ONE layout pass puts them all on the pane (src/chartLabelLayout.ts):
//   1. the pure layout: no two boxes touch (2 px apart), the money at risk keeps its row and the rest step aside by the least distance with a leader to
//      their price, the reference tags of a stack become one, the plot's edges, no room at all, and no jitter when two prices cross by one tick
//   2. in a browser, on the sandbox, at 1280x720, 1440x900 and 1920x1080: a long with a stop 0.2 % away and a working order one tick from its entry, an
//      R:R box armed at the entry and Binance and Coinbase within a few ticks of it: `window.__KERF_CHART_LABELS__()` says no two labels touch, every
//      label is inside the plot, the entry has not moved, the reference tags are merged (or moved), EXECUTE is covered by nothing and nothing stands
//      on the way to it; then the references cross the entry tick by tick for 40 frames with no touching label in any of them and no label that flips
//      sides more than once
//   3. the leftovers of the chart's files: a loss of $0.0015 is red and never carries a plus, a click on a grey EXECUTE asks for nothing
//   4. nothing is painted through a label, and no label is pale: every line, leader, handle and candle is left out of a second frame (`__KERF_CHART_LABELS__.paint(false)`)
//      and the two frames are compared inside the box of every laid-out label - they must be the same, so the label is its own opaque background; a label stands
//      under none of the page's own text with a backdrop (the chart's readout, which drew a label under it at 15 % of its brightness), and its border is as bright as
//      the colour it is drawn in
// KERF_SHOTS=<folder> saves a screenshot of the scene at each size. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";
import { pressTool } from "./chart-tools.mjs";
import { LABEL_H, LABEL_GAP, LAYER_PRIORITY, MERGED_ID, MERGE_FULL_ROOM, layoutLabels, leaderOf, mergeReferences, mergedText, touches } from "../src/chartLabelLayout.ts";
import { limitReading, plateReadings, pnlPlateTone } from "../src/chartTrade.ts";
import { fuse } from "./timed.mjs";

// ---- 1. the layout on its own

const H = LABEL_H;
/** A label that wants to stand on the row `anchor`, `w` wide, at the left edge. */
const want = (id, layer, anchor, over = {}) => ({ id, layer, priority: LAYER_PRIORITY[layer], x: 4, y: anchor - H / 2, w: 60, h: H, anchorY: anchor, side: "left", text: id, ...over });
const BOUNDS = { x: 0, y: 2, w: 600, h: 400 };
const lay = (inputs, extra = {}) => layoutLabels(inputs, { bounds: BOUNDS, ...extra });
const byId = (result) => Object.fromEntries(result.placed.map((p) => [p.id, p]));
const center = (p) => p.y + p.h / 2;
/** every pair of the labels is at least 2 px apart */
function assertApart(placed, what = "") {
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) assert.equal(touches(placed[i], placed[j], LABEL_GAP), false, `${what}${placed[i].id} (${placed[i].x},${placed[i].y},${placed[i].w}x${placed[i].h}) touches ${placed[j].id} (${placed[j].x},${placed[j].y},${placed[j].w}x${placed[j].h})`);
  }
}
/** a label inside the bounds */
const inside = (p, bounds = BOUNDS) => p.x >= bounds.x - 1e-6 && p.y >= bounds.y - 1e-6 && p.x + p.w <= bounds.x + bounds.w + 1e-6 && p.y + p.h <= bounds.y + bounds.h + 1e-6;

test("two labels on one row: the one with the higher priority keeps its place, the other steps aside by the least distance and has a leader to its price", () => {
  const out = lay([want("ref", "reference", 103), want("entry", "position", 100)]);
  const p = byId(out);
  assert.equal(p.entry.y, 100 - H / 2, "the entry stays where its price is");
  assert.equal(p.entry.moved, false);
  assert.equal(p.entry.leader, null);
  assert.equal(p.ref.moved, true);
  // below: 100 + 7 + 2 = 109 is the nearest free top (above would be 77)
  assert.equal(p.ref.y, 109);
  assert.equal(p.ref.y - (p.entry.y + H), LABEL_GAP, "2 px under the entry's box");
  assert.equal(p.ref.trueY, 103, "it knows its true price");
  assert.ok(p.ref.leader, "a leader joins it to its price");
  assert.equal(p.ref.leader.at(-1).y, 103, "which ends on the row of its price");
  assert.deepEqual(out.dropped, []);
  assertApart(out.placed);
  // and the other way round: the same labels, the priorities swapped
  const swapped = byId(lay([want("ref", "position", 103), want("entry", "reference", 100)]));
  assert.equal(swapped.ref.moved, false);
  assert.equal(swapped.entry.moved, true);
});

test("a label that is shifted keeps its box on its side of the price and the leader leaves the edge that faces the price", () => {
  const box = { x: 4, y: 109, w: 60, h: H };
  const left = leaderOf(box, 103, "left");
  assert.deepEqual(left[0], { x: 64, y: 116 }, "from the right edge of a label on the left");
  assert.equal(left.at(-1).y, 103);
  const right = leaderOf({ ...box, x: 500 }, 103, "right");
  assert.deepEqual(right[0], { x: 500, y: 116 }, "from the left edge of a label on the right");
  const axis = leaderOf({ x: 1, y: 109, w: 64, h: H }, 103, "axis");
  assert.deepEqual(axis, [{ x: 0, y: 103 }, { x: 4, y: 103 }, { x: 4, y: 109 }], "a stub at the pane's edge, then along the column to the tag");
  // a label that still covers its price needs no leader
  assert.equal(leaderOf({ x: 4, y: 96, w: 60, h: H }, 103, "left"), null);
});

test("three labels on one row take the rows by priority: position, then order, then the R:R box, none touching, each nearest to its price", () => {
  const out = lay([want("drawing", "drawing", 200), want("box", "box", 200), want("entry", "position", 200), want("order", "order", 200), want("ref", "reference", 200), want("last", "last", 200)]);
  const p = byId(out);
  assert.equal(p.entry.moved, false);
  assertApart(out.placed);
  assert.ok(out.placed.every((label) => inside(label)));
  // the shift grows with the priority number: the money at risk is the nearest to its price
  const shift = (id) => Math.abs(center(p[id]) - 200);
  const order = ["entry", "order", "box", "ref", "last", "drawing"];
  for (let i = 1; i < order.length; i += 1) assert.ok(shift(order[i]) >= shift(order[i - 1]) - 1e-9, `${order[i]} (${shift(order[i])} px away) is not nearer than ${order[i - 1]} (${shift(order[i - 1])} px away)`);
  assert.equal(out.placed.filter((label) => label.moved).length, 5);
  assert.ok(out.placed.filter((label) => label.moved).every((label) => label.leader), "every label that moved has a leader");
});

test("six labels a few px apart stand in a column with 2 px between them, the entry and the stops where their prices are", () => {
  const out = lay([want("entry", "position", 300), want("sl", "position", 306, { rank: 1 }), want("tp", "position", 312, { rank: 2 }), want("buy", "order", 303), want("bin", "reference", 301), want("cb", "reference", 305)]);
  assertApart(out.placed);
  const p = byId(out);
  assert.ok(out.placed.every((label) => inside(label)));
  // all of the position's labels that can stay at their price do: the entry first, then the stop (6 px under: it touches the entry's box, so it steps by 10)
  assert.equal(p.entry.moved, false);
  assert.ok(Math.abs(center(p.sl) - 306) <= Math.abs(center(p.buy) - 303) + 14 + 1e-9);
  // nothing was dropped and the column is as short as it can be: six labels, 14 px and 2 px each
  assert.deepEqual(out.dropped, []);
  const tops = out.placed.map((label) => label.y).sort((a, b) => a - b);
  assert.equal(tops.at(-1) + H - tops[0], 6 * H + 5 * LABEL_GAP, "no gap is wider than it has to be");
});

test("labels at different places along the pane do not push each other: only boxes that overlap in x collide", () => {
  const out = lay([want("a", "position", 100, { x: 4 }), want("b", "reference", 100, { x: 300 })]);
  const p = byId(out);
  assert.equal(p.a.moved, false);
  assert.equal(p.b.moved, false, "it stands 300 px to the right: it touches nothing");
});

// ---- the merge of the reference tags

const quote = (venue, short, price, color = "#fff") => ({ venue, short, price, color });
const ref = (id, anchor, q, over = {}) => want(id, "reference", anchor, { w: 160, quote: q, ...over });
const measure = (text) => text.length * 6;

test("when three labels would stack within three label heights, the reference tags become ONE tag with both prices: `Binance 39.512 · Coinbase 39.508`", () => {
  const items = [want("entry", "position", 200, { w: 66 }), ref("ref:Binance", 203, quote("Binance", "BIN", "39.512")), ref("ref:Coinbase", 197, quote("Coinbase", "CB", "39.508"))];
  const merged = mergeReferences(items, { h: H, measure, room: 700 });
  assert.equal(merged.items.length, 2, "the entry and the one tag");
  const tag = merged.items.find((item) => item.id === MERGED_ID);
  assert.ok(tag, "a merged tag");
  assert.equal(tag.text, "Binance 39.512 · Coinbase 39.508");
  assert.equal(tag.layer, "reference");
  assert.equal(tag.h, H, "one line");
  assert.equal(tag.anchorY, 200, "on the mean row of the prices it names");
  assert.equal(merged.quotes.length, 2);
  const out = lay(merged.items);
  const p = byId(out);
  assert.equal(p.entry.moved, false);
  assert.equal(p[MERGED_ID].merged, true);
  assert.equal(p[MERGED_ID].moved, true, "the entry has the row: the tag steps aside");
  assertApart(out.placed);
  assert.equal(mergedText([quote("Binance", "BIN", "39.512"), quote("Coinbase", "CB", "39.508")], true), "Binance 39.512 · Coinbase 39.508");
});

test("in a room narrower than 180 px the merged tag writes the venues' initials: `BIN 39.512 · CB 39.508`", () => {
  const items = [want("entry", "position", 200), ref("ref:Binance", 203, quote("Binance", "BIN", "39.512")), ref("ref:Coinbase", 197, quote("Coinbase", "CB", "39.508"))];
  assert.equal(MERGE_FULL_ROOM, 180);
  assert.equal(mergeReferences(items, { h: H, measure, room: 179 }).merged.text, "BIN 39.512 · CB 39.508");
  assert.equal(mergeReferences(items, { h: H, measure, room: 180 }).merged.text, "Binance 39.512 · Coinbase 39.508");
});

test("the tags are not merged when they do not stack: two tags and the entry far apart, or only two labels in all", () => {
  const far = [want("entry", "position", 200), ref("ref:Binance", 300, quote("Binance", "BIN", "1")), ref("ref:Coinbase", 400, quote("Coinbase", "CB", "2"))];
  assert.equal(mergeReferences(far, { h: H, measure, room: 700 }).merged, null);
  const two = [ref("ref:Binance", 300, quote("Binance", "BIN", "1")), ref("ref:Coinbase", 303, quote("Coinbase", "CB", "2"))];
  assert.equal(mergeReferences(two, { h: H, measure, room: 700 }).merged, null, "two labels are not a stack: the second just steps aside");
  const one = [want("entry", "position", 200), want("buy", "order", 203), ref("ref:Binance", 201, quote("Binance", "BIN", "1"))];
  assert.equal(mergeReferences(one, { h: H, measure, room: 700 }).merged, null, "one reference tag has nothing to merge with");
  // the tags stand over another stretch of the pane than the entry: no stack
  const apart = [want("entry", "position", 200, { x: 4, w: 60 }), ref("ref:Binance", 201, quote("Binance", "BIN", "1"), { x: 300 }), ref("ref:Coinbase", 203, quote("Coinbase", "CB", "2"), { x: 300 })];
  assert.equal(mergeReferences(apart, { h: H, measure, room: 700 }).merged, null);
});

test("a merged tag stays merged until the stack is clearly looser (hysteresis), so it does not flicker between one tag and two", () => {
  const at = (gap) => [want("entry", "position", 200), ref("ref:Binance", 200 + gap, quote("Binance", "BIN", "1")), ref("ref:Coinbase", 200 + gap + 1, quote("Coinbase", "CB", "2"))];
  // 3 label heights is 42 px: the entry and the pair 40 px away stack, 50 px away they do not (4 heights are 56)
  assert.ok(mergeReferences(at(40), { h: H, measure, room: 700 }).merged);
  assert.equal(mergeReferences(at(50), { h: H, measure, room: 700 }).merged, null);
  assert.ok(mergeReferences(at(50), { h: H, measure, room: 700, was: true }).merged, "it was merged: 50 px is still inside four heights");
  assert.equal(mergeReferences(at(60), { h: H, measure, room: 700, was: true }).merged, null, "60 px is clearly loose");
});

// ---- the plot's edges, no room, stability

test("a label at the top or the bottom of the plot is kept inside it, and when its side has no room it goes to the other", () => {
  const top = lay([want("entry", "position", 3), want("ref", "reference", 3)]);
  const t = byId(top);
  assert.ok(top.placed.every((label) => inside(label)), "inside the plot");
  assert.equal(t.entry.y, BOUNDS.y, "the entry is held at the top edge");
  assert.ok(t.ref.y > t.entry.y, "the other can only go down");
  assertApart(top.placed);
  const bottom = lay([want("entry", "position", 401), want("ref", "reference", 401)]);
  const b = byId(bottom);
  assert.ok(bottom.placed.every((label) => inside(label)));
  assert.equal(b.entry.y + H, BOUNDS.y + BOUNDS.h, "held at the bottom edge");
  assert.ok(b.ref.y < b.entry.y, "the other can only go up");
  assertApart(bottom.placed);
  // a label wider than the plot is cut to the plot's left edge, never out of it
  const wide = lay([want("w", "position", 100, { x: 590, w: 100 })]);
  assert.ok(inside(wide.placed[0]));
});

test("with no room at all (a tiny chart) the lowest priorities are dropped and counted, the highest stay", () => {
  // 40 px of height holds two labels (14 + 2 + 14), not three
  const tiny = { x: 0, y: 0, w: 300, h: 40 };
  const out = layoutLabels([want("last", "last", 7), want("entry", "position", 7), want("buy", "order", 7), want("ref", "reference", 7), want("drawing", "drawing", 7)], { bounds: tiny });
  assert.deepEqual(out.placed.map((p) => p.id).sort(), ["buy", "entry"], "the money at risk and the working order are what the room is for");
  assert.deepEqual(out.dropped.map((p) => p.id).sort(), ["drawing", "last", "ref"]);
  assertApart(out.placed);
  // a label that cannot be moved is dropped quietly where its row is taken (a grid's thin line), one that must be shown is never dropped
  const quiet = layoutLabels([want("entry", "position", 20), want("thin", "order", 22, { still: true })], { bounds: { x: 0, y: 0, w: 300, h: 200 } });
  assert.deepEqual(quiet.dropped.map((p) => [p.id, p.still]), [["thin", true]]);
  const forced = layoutLabels([want("entry", "position", 20), want("panel", "box", 20, { forced: true, w: 100, h: 60 })], { bounds: { x: 0, y: 0, w: 300, h: 70 } });
  assert.ok(forced.placed.some((p) => p.id === "panel"), "a forced label is placed where it covers least");
});

test("two prices that cross by one tick do not make a label jump back and forth: a label that moved keeps its side (half a label height of hysteresis)", () => {
  const entry = want("entry", "position", 200);
  const frames = (anchors, keep) => {
    let previous;
    const sides = [];
    for (const anchor of anchors) {
      const out = lay([entry, want("ref", "reference", anchor)], { previous });
      assertApart(out.placed, `anchor ${anchor}: `);
      const p = byId(out);
      sides.push(p.ref.y < p.entry.y ? "above" : "below");
      previous = keep ? new Map(out.placed.filter((label) => label.moved).map((label) => [label.id, label.y])) : undefined;
    }
    return sides;
  };
  const flips = (sides) => sides.slice(1).filter((side, i) => side !== sides[i]).length;
  // the price wobbles one px each side of the entry for 40 frames
  const wobble = Array.from({ length: 40 }, (_, i) => 200 + (i % 2 === 0 ? -1 : 1));
  assert.equal(flips(frames(wobble, true)), 0, "with the last frame remembered it never flips");
  assert.ok(flips(frames(wobble, false)) > 20, "without it the label would jump every frame");
  // the price goes through the entry tick by tick (0.5 px a frame, 40 frames): one flip at most
  const sweep = Array.from({ length: 40 }, (_, i) => 190 + i * 0.5);
  assert.ok(flips(frames(sweep, true)) <= 1, `a clean pass flips once at most: ${frames(sweep, true).join(",")}`);
  // a pass wide enough to need the other side does flip, and only once
  const wide = Array.from({ length: 40 }, (_, i) => 180 + i);
  assert.equal(flips(frames(wide, true)), 1);
});

test("the same inputs give the same layout, frame after frame, and a layout fed with its own result does not change it", () => {
  const inputs = [want("entry", "position", 200), want("sl", "position", 214, { rank: 1 }), want("buy", "order", 199), want("bin", "reference", 201), want("cb", "reference", 204), want("last", "last", 200)];
  const first = lay(inputs);
  const again = lay([...inputs].reverse());
  assert.deepEqual(first.placed.map((p) => [p.id, p.x, p.y]).sort(), again.placed.map((p) => [p.id, p.x, p.y]).sort(), "the order of the inputs does not matter");
  const previous = new Map(first.placed.filter((p) => p.moved).map((p) => [p.id, p.y]));
  const third = lay(inputs, { previous });
  assert.deepEqual(third.placed.map((p) => [p.id, p.x, p.y]), first.placed.map((p) => [p.id, p.x, p.y]), "a fixed point");
});

test("a reserved place (page text with a backdrop on the canvas) takes no label, whatever its priority: the label stands under it, or is left out; a panel that must be shown ignores it", () => {
  const readout = [{ x: 0, y: 0, w: 460, h: 50 }];
  const out = lay([want("entry", "position", 20, { w: 66 }), want("ref", "reference", 30, { w: 160 }), want("far", "order", 30, { x: 470, w: 100 })], { reserved: readout });
  const p = byId(out);
  assert.ok(p.entry.y >= 50 + LABEL_GAP - 1e-9, `the entry's label stands under the readout: ${p.entry.y}`);
  assert.equal(p.entry.moved, true, "and says so");
  assert.ok(p.entry.leader, "with a leader to its price");
  assert.equal(p.far.moved, false, "a label to the right of the readout is where its price is");
  assertApart(out.placed);
  for (const label of out.placed) assert.equal(touches(label, readout[0], 0), false, `${label.id} is under the readout`);
  // with no room under it the label is left out rather than drawn pale
  const tiny = layoutLabels([want("ref", "reference", 30, { w: 160 })], { bounds: { x: 0, y: 0, w: 300, h: 60 }, reserved: readout });
  assert.deepEqual(tiny.dropped.map((d) => d.id), ["ref"]);
  // a panel keeps its own care of the readout
  const panel = layoutLabels([want("panel", "box", 30, { w: 100, h: 40, forced: true })], { bounds: { x: 0, y: 0, w: 300, h: 60 }, reserved: readout });
  assert.equal(panel.placed.length, 1);
});

test("a place a label names (a panel beside its box) is tried first, and a keep-out kept by a placed label is left free for the labels after it", () => {
  const blocker = want("entry", "position", 100, { w: 200 });
  const panel = want("panel", "box", 100, { w: 120, h: 50, y: 60, x: 10, alts: [{ x: 10, y: 60 }, { x: 300, y: 60 }, { x: 300, y: 200 }], forced: true, noLeader: true });
  const out = lay([blocker, panel]);
  const p = byId(out);
  assert.deepEqual([p.panel.x, p.panel.y], [300, 60], "the first place is under the entry's label: the second is free");
  assert.equal(p.panel.leader, null, "a panel has no leader");
  // EXECUTE's way: a thin strip from the entry to the button is kept free for everything placed after the panel, but for the label named
  const keep = lay([
    { ...panel, alts: [{ x: 300, y: 60 }], keepOut: () => ({ rects: [{ x: 100, y: 95, w: 200, h: 10 }], except: ["own"] }) },
    want("ref", "reference", 100, { x: 150, w: 100 }),
    want("own", "reference", 100, { x: 150, w: 100, rank: 5 }),
  ]);
  const k = byId(keep);
  assert.ok(k.ref.y + H + LABEL_GAP <= 95 || k.ref.y >= 105 + LABEL_GAP, "the reference tag is not on the strip");
  assertApart(keep.placed.filter((label) => label.id !== "own"));
});

// ---- the leftovers: the sign of a P&L, the plate of a dragged stop

test("a loss of $0.0015 is red and carries no plus: the tone of a P&L reading comes from the raw figure, not from the rounded one", () => {
  assert.equal(pnlPlateTone(-0.0015), "down");
  assert.equal(pnlPlateTone(0.0015), "up");
  assert.equal(pnlPlateTone(0), "text", "a zero is neither");
  assert.equal(pnlPlateTone(-1e-12), "text", "dust is neither");
  assert.equal(pnlPlateTone(-23.5), "down");
  // a limit order that closes a long at a hair under its entry: the reading is "-$0.0015" and red
  const reading = limitReading({ entry: 100, szi: 1 }, false, 1, 99.9985, null, { px: (value) => String(value) });
  assert.equal(reading.text, "PnL -$0.0015 · closes it");
  assert.equal(reading.tone, "down");
  assert.ok(!/\+/.test(reading.text));
  // the plate of a stop dragged to a loss of a hundredth of a cent: red, with its minus
  const move = { kind: "sl", oid: 1, long: true, entry: 100, szi: 1 };
  const plate = plateReadings(move, "SL", 99, 99.9985, 100, { px: (value) => String(value), sz: (value) => String(value) });
  const pnl = plate.find((part) => part.part === "pnl");
  assert.equal(pnl.text, "PnL -$0.0015");
  assert.equal(pnl.tone, "down");
  const gain = plateReadings({ ...move, kind: "tp" }, "TP", 101, 100.0015, 100, { px: (value) => String(value), sz: (value) => String(value) }).find((part) => part.part === "pnl");
  assert.equal(gain.text, "PnL +$0.0015");
  assert.equal(gain.tone, "up");
});

// ---- 2. the scene in a browser

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-chart-overlaps");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const CHART = "main [data-axis-rows]";
const PANEL = "[data-draw-panel]";
const TICK = 0.001;
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const press = (pattern, scope = "main") => pressTool(desk.page, findButton, pattern, scope);
const labels = () => desk.page.evaluate(() => window.__KERF_CHART_LABELS__?.() ?? null);
const chartBoxes = () => desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartBoxes ?? "null"), CHART);
const paneSize = () => desk.page.evaluate((selector) => (document.querySelector(selector).dataset.chartPaneSize || "0x0").split("x").map(Number), CHART);
/** The `+N` chip of the chart's corner: its words and its tooltip, null when it is not there. */
const chipState = () =>
  desk.page.evaluate((selector) => {
    const element = document.querySelector(selector)?.parentElement.querySelector("[data-chart-label-chip]");
    return element && element.style.display !== "none" ? { text: element.textContent, title: element.title } : null;
  }, CHART);
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const setField = (label, value) =>
  desk.page.evaluate(
    (l, v, s) => {
      const input = [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l);
      if (!input) throw new Error(`no field called ${l}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    label,
    value,
    PANEL,
  );

/**
 * The scene of the brief on the sandbox: a long with a stop 0.2 % away and its take-profit, a working buy one tick under the entry, the references' prices
 * and (`box`) a Live R:R Box armed one tick over the entry. The simulated core does not place a reference venue's price or a resting order where the
 * test needs them, so `window.__KERF_SANDBOX__.mangle` rewrites every state of the simulated core: the quotes (`window.__REFS__`: ticks from the entry, null for
 * no quote) and the extra orders (`window.__EXTRA_ORDERS__`).
 */
async function buildScene(width, height, { box = true, refs = [1, -2] } = {}) {
  await desk.open({ width, height, prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false } } }) } });
  await GOT_IT();
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await desk.run(4);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40 && !(await desk.state()).positions.some((p) => p.coin === "HYPE"); i += 1) await desk.run(60);
  const position = (await desk.state()).positions.find((p) => p.coin === "HYPE");
  assert.ok(position, "the long opened");
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 0.2, tp_pct: 0.6 });
  await desk.run(8);
  const entry = position.entry_px;
  await desk.page.evaluate(
    (at, ticks, tick) => {
      window.__REFS__ = ticks;
      window.__EXTRA_ORDERS__ = [{ oid: 9001, coin: "HYPE", is_buy: true, px: (at - tick).toFixed(3), sz: "7.8", orig_sz: "7.8", owner: "manual", reduce_only: false, t_ms: 1, movable: true }];
      window.__KERF_SANDBOX__.mangle = (message) => {
        if (message.t !== "state") return message;
        const quotes = ["Binance", "Coinbase"].flatMap((venue, i) => {
          const t = window.__REFS__[i];
          if (t === null || t === undefined) return [];
          const mid = Number((at + t * tick).toFixed(3));
          return [{ source: venue.toLowerCase(), venue, symbol: "X", scale: 1, perp: false, bid: mid, ask: mid, mid, basis_bps: (at / mid - 1) * 10_000, age_ms: 40, stale: false, state: "live", reason: null, host: "h" }];
        });
        return { ...message, reference: { allowed: true, coin: "HYPE", quotes }, orders: [...message.orders, ...window.__EXTRA_ORDERS__] };
      };
    },
    entry,
    refs,
    TICK,
  );
  await desk.run(4);
  if (box) {
    await press("^Long$");
    const rect = await desk.page.evaluate((selector) => {
      const wrap = document.querySelector(selector);
      wrap.scrollIntoView({ block: "center" });
      const r = wrap.getBoundingClientRect();
      return { left: r.left, top: r.top };
    }, CHART);
    const entryRow = (await labels()).find((l) => l.layer === "position" && l.text.startsWith("ENTRY")).trueY;
    const x = rect.left + 360;
    const y = rect.top + entryRow - 40;
    await desk.page.mouse("mouseMoved", x, y);
    await sleep(100);
    await desk.page.mouse("mousePressed", x, y);
    await desk.page.mouse("mouseReleased", x, y);
    await desk.frame();
    await desk.page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the plan's numbers in the box's panel" });
    await setField("Stop", Number((entry * 0.995).toFixed(3)));
    await setField("TP1", Number((entry * 1.01).toFixed(3)));
    await setField("Entry", Number((entry + TICK).toFixed(3)));
  }
  await desk.run(4);
  await sleep(250);
  await desk.page.mouse("mouseMoved", 4, 4);
  await sleep(100);
  return { entry };
}

/** The labels as the last frame laid them out, once there are at least `count` of them (the plan and the quotes reach the chart a frame after the state). */
async function laidOut(count, what) {
  const stop = Date.now() + fuse(6000);
  for (;;) {
    const found = await labels();
    if (found && found.length >= count) return found;
    if (Date.now() > stop) assert.fail(`${what}: the chart laid out ${found?.length ?? 0} labels, ${count} expected`);
    await desk.run(1);
    await sleep(80);
  }
}

/**
 * The labels once the chart has stopped moving them: two reads a frame apart are the same. The plan, the quotes and the orders reach the chart a frame after the
 * state, and a label that is laid out again between the page's read and a screenshot is a comparison of two scenes: so the comparison waits for this state.
 */
async function settledLabels(count, what) {
  let last = await laidOut(count, what);
  for (let i = 0; i < 60; i += 1) {
    await desk.frame();
    const next = await labels();
    if (next && JSON.stringify(next) === JSON.stringify(last)) return next;
    last = next ?? last;
  }
  assert.fail(`${what}: the chart kept moving its labels`);
}

/** the labels the scene must show: the position's three, the working order, the box's panel and its three tags, the references, the axis tags */
const KINDS = (found) => ({
  entry: found.find((l) => l.layer === "position" && l.side === "left" && l.text.startsWith("ENTRY")),
  stop: found.find((l) => l.layer === "position" && l.side === "left" && l.text.startsWith("SL")),
  target: found.find((l) => l.layer === "position" && l.side === "left" && l.text.startsWith("TP")),
  order: found.find((l) => l.layer === "order" && l.side === "left"),
  panel: found.find((l) => l.id.endsWith(":panel")),
  boxTags: found.filter((l) => l.layer === "box" && !l.id.endsWith(":panel")),
  refs: found.filter((l) => l.layer === "reference"),
  axis: found.filter((l) => l.side === "axis"),
  plot: found.filter((l) => l.side !== "axis"),
});

const apart = (a, b) => !touches(a, b, LABEL_GAP);

function assertClean(found, [paneW, paneH], what) {
  // (the pane size the chart publishes is rounded to a whole pixel: a label may stand a pixel under the price area as published)
  const priceH = paneH * 0.73 + 1;
  for (let i = 0; i < found.length; i += 1) {
    for (let j = i + 1; j < found.length; j += 1) assert.ok(apart(found[i], found[j]), `${what}: "${found[i].text}" (${found[i].id}) and "${found[j].text}" (${found[j].id}) touch: ${JSON.stringify(found[i])} ${JSON.stringify(found[j])}`);
  }
  for (const label of found) {
    if (label.side === "axis") assert.ok(label.x >= paneW - 1e-6 && label.x + label.w <= paneW + 66 + 1e-6 && label.y >= -1e-6 && label.y + label.h <= priceH + 1e-6, `${what}: the axis tag ${JSON.stringify(label)} is outside the price scale's column`);
    else assert.ok(label.x >= -1e-6 && label.x + label.w <= paneW + 1e-6 && label.y >= -1e-6 && label.y + label.h <= priceH + 1e-6, `${what}: ${JSON.stringify(label)} is outside the plot (${paneW}x${priceH})`);
  }
}

/** Waits for the chart to paint what was asked of it (a frame or two, and the library's own repaint). */
const painted = async () => {
  await desk.frame();
  await desk.frame();
  await sleep(150);
};

/** The chart's box as a screenshot clip, in page pixels at 1:1. */
const chartClip = () =>
  desk.page.evaluate((selector) => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height, scale: 1 };
  }, CHART);

/** The chart as pixels, as it is (`on`) and with every line, leader, handle, candle and volume bar left out; the chart is left as it was. */
async function twoFrames() {
  const clip = await chartClip();
  const shot = async () => (await desk.page.cdp("Page.captureScreenshot", { format: "png", clip })).data;
  await desk.page.evaluate(() => window.__KERF_CHART_LABELS__.paint(true));
  await painted();
  const a = await shot();
  await desk.page.evaluate(() => window.__KERF_CHART_LABELS__.paint(false));
  await painted();
  const b = await shot();
  await desk.page.evaluate(() => window.__KERF_CHART_LABELS__.paint(true));
  await painted();
  return { a, b };
}

/**
 * Compares two frames of the chart inside the box of every label (its outer pixel ring left out, where the border meets what stands outside it): how many pixels
 * differ, on which rows, and how bright the label's border is against the colour it is drawn in (1: as bright). `control` paints a dashed line through the middle
 * of the first label of the first frame, which the comparison must see.
 */
const compareFrames = (a64, b64, boxes) =>
  desk.page.evaluate(
    async (first, second, list) => {
      const load = async (data) => {
        const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + data)).blob());
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
      };
      const A = await load(first);
      const B = await load(second);
      const at = (image, x, y) => {
        const i = (y * image.width + x) * 4;
        return [image.data[i], image.data[i + 1], image.data[i + 2]];
      };
      const differ = (image, box) => {
        let count = 0;
        const rows = new Set();
        for (let y = Math.floor(box.y) + 1; y < Math.ceil(box.y + box.h) - 1; y += 1) {
          for (let x = Math.floor(box.x) + 1; x < Math.ceil(box.x + box.w) - 1; x += 1) {
            const p = at(image, x, y);
            const q = at(B, x, y);
            if (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]) > 12) {
              count += 1;
              rows.add(y);
            }
          }
        }
        return { count, rows: [...rows] };
      };
      const hex = (color) => {
        const m = /^#([0-9a-f]{6})$/i.exec(color);
        return m ? [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)] : null;
      };
      const out = list.map((box) => {
        const { count, rows } = differ(A, box);
        // the brightest pixel of the ring of the box (two px wide) against the colour of its border
        const want = hex(box.color);
        let best = 0;
        for (let y = Math.floor(box.y); y < Math.ceil(box.y + box.h); y += 1) {
          for (let x = Math.floor(box.x); x < Math.ceil(box.x + box.w); x += 1) {
            const edge = x - Math.floor(box.x) < 2 || Math.ceil(box.x + box.w) - 1 - x < 2 || y - Math.floor(box.y) < 2 || Math.ceil(box.y + box.h) - 1 - y < 2;
            if (!edge || x < 0 || y < 0 || x >= A.width || y >= A.height) continue;
            const p = at(A, x, y);
            best = Math.max(best, p[0] + p[1] + p[2]);
          }
        }
        return { id: box.id, text: box.text, differing: count, rows, brightness: want ? best / (want[0] + want[1] + want[2]) : null };
      });
      // the control: a dashed line through the middle of the first label, on a copy of the first frame
      const first0 = list[0];
      const copy = new ImageData(new Uint8ClampedArray(A.data), A.width, A.height);
      const row = Math.floor(first0.y + first0.h / 2);
      for (let x = Math.floor(first0.x) + 1; x < Math.ceil(first0.x + first0.w) - 1; x += 1) {
        if ((x - Math.floor(first0.x)) % 10 < 6) {
          const i = (row * copy.width + x) * 4;
          copy.data[i] = 241;
          copy.data[i + 1] = 245;
          copy.data[i + 2] = 249;
        }
      }
      return { labels: out, control: differ(copy, first0) };
    },
    a64,
    b64,
    boxes,
  );

/** The page's own text over the top of the chart (a backdrop on the canvas), as boxes on the chart in CSS px. */
const headBoxes = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const outer = wrap.getBoundingClientRect();
    return [...wrap.querySelectorAll("[data-chart-head] > *, [data-flow-note]")].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 2 && r.height > 2).map((r) => ({ x: r.left - outer.left, y: r.top - outer.top, w: r.width, h: r.height }));
  }, CHART);

for (const [width, height] of SIZES) {
  test(`${width}x${height}: nothing is painted through a label: with every line, leader, handle and candle left out the chart is the same inside each label's box, and no label is pale or under the readout`, { skip }, async () => {
    await buildScene(width, height);
    // the two frames are of ONE layout: the labels are settled before the first is taken, and the layout is the same after the last (else the pair is taken again)
    let found;
    let a;
    let b;
    for (let attempt = 1; ; attempt += 1) {
      found = await settledLabels(10, "the scene");
      ({ a, b } = await twoFrames());
      if (JSON.stringify(await labels()) === JSON.stringify(found)) break;
      assert.ok(attempt < 4, "the chart kept moving its labels while the two frames were taken");
    }
    for (const label of found) {
      assert.match(label.color, /^#[0-9a-f]{6}$/i, `the colour a label is drawn in is on the hook: ${JSON.stringify(label)}`);
      assert.match(label.fill, /^#[0-9a-f]{6}$/i);
    }
    // the page's own text with a backdrop: no label under it (a label there was drawn at 15 % of its brightness)
    const heads = await headBoxes();
    assert.ok(heads.length > 0, "the chart has its readout");
    for (const label of found) for (const head of heads) assert.equal(touches(label, head, 0), false, `"${label.text}" stands under the page's text: ${JSON.stringify(label)} ${JSON.stringify(head)}`);
    const { labels: result, control } = await compareFrames(a, b, found);
    assert.ok(control.count > 10 && control.rows.length === 1, `the comparison sees a line painted through a label (${control.count} px on ${control.rows.length} rows)`);
    for (const label of result) {
      assert.equal(label.differing, 0, `"${label.text}" (${label.id}) has ${label.differing} pixels that are a line, a leader, a handle or a candle showing through it, on rows ${label.rows.join(",")}`);
      if (label.brightness !== null) assert.ok(label.brightness >= 0.8, `"${label.text}" is drawn pale: its border is ${Math.round(label.brightness * 100)} % of the colour it is drawn in`);
    }
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await desk.settled();
      await desk.page.mouse("mouseMoved", 4, 4);
      await painted();
      await desk.page.screenshot(path.join(SHOTS, `final-chart-overlaps-${width}x${height}.png`));
    }
    assert.deepEqual(errors(), []);
  });

  test(`${width}x${height}: the entry, the stop, a working order, the R:R box and the references' tags a few ticks apart touch nothing, and the entry stays where its price is`, { skip }, async () => {
    await buildScene(width, height);
    const found = await laidOut(12, "the scene");
    const kinds = KINDS(found);
    const size = await paneSize();
    assert.ok(kinds.entry && kinds.stop && kinds.target, `the position's labels: ${found.map((l) => l.text).join(" | ")}`);
    assert.ok(kinds.order, "the working order's label");
    assert.ok(kinds.panel && kinds.boxTags.length >= 3, `the box's panel and its entry, stop and target tags: ${kinds.boxTags.map((l) => l.text).join(" | ")}`);
    assert.ok(kinds.axis.some((l) => l.layer === "last"), "the last price's tag on the price scale");
    assertClean(found, size, `${width}x${height}`);
    // the money at risk keeps its place
    assert.equal(kinds.entry.moved, false, "the entry label is where the entry is");
    assert.equal(kinds.entry.y + kinds.entry.h / 2, kinds.entry.trueY);
    // the stop is 0.2 % away: on a small chart that is a label's height from the entry, and it steps aside by the 2 px the gap asks, not by more
    for (const label of [kinds.stop, kinds.target]) assert.ok(Math.abs(label.y + label.h / 2 - label.trueY) <= LABEL_GAP + 1e-6, `"${label.text}" stands ${Math.abs(label.y + label.h / 2 - label.trueY)} px from its price`);
    // the working order is one tick from the entry, so it steps aside: it has moved and says where its price is
    assert.equal(kinds.order.moved, true);
    assert.ok(Math.abs(kinds.order.trueY - kinds.entry.trueY) < 2, "it is one tick from the entry");
    // Binance and Coinbase are 1 and 2 ticks from the entry: three labels stack, so the two tags are one
    if (kinds.refs.length === 0) {
      // the chart at 1280x720 is a few rows high: the position's labels, the working order, the box's and the margins leave no row for a reference tag, and the layout
      // says so (a `+N` chip with the words of what it left out in its tooltip) instead of laying it over another label
      assert.ok(width < 1440, "there is room for the references' tag on a chart this size");
      const chip = await chipState();
      assert.ok(chip && /^\+\d+$/.test(chip.text), "the chip says that labels were left out");
      assert.match(chip.title, /Binance/);
      assert.match(chip.title, /Coinbase/);
    } else {
      assert.equal(kinds.refs.length, 1, `the references' tags: ${kinds.refs.map((l) => l.text).join(" | ")}`);
      assert.equal(kinds.refs[0].merged, true);
      assert.equal(kinds.refs[0].moved, true);
      assert.match(kinds.refs[0].text, /^(Binance|BIN) \d+\.\d+ · (Coinbase|CB) \d+\.\d+$/);
    }
    // the last price's tag on the scale is not on the entry's: it moved with its leader
    const last = kinds.axis.find((l) => l.layer === "last");
    const entryTag = kinds.axis.find((l) => l.layer === "position" && l.trueY === kinds.entry.trueY);
    assert.ok(entryTag, "the entry's price on the scale");
    assert.ok(apart(last, entryTag), "the last price does not cover the entry's price");
    // EXECUTE is on the box's panel and no label is on it
    const boxes = await chartBoxes();
    const execute = boxes?.buttons.find((b) => b.action === "execute");
    assert.ok(execute, "the box has its EXECUTE");
    const executeRect = { x: execute.x, y: execute.y, w: execute.w, h: execute.h };
    for (const label of found) if (label.id !== kinds.panel.id) assert.ok(apart(label, executeRect), `"${label.text}" covers EXECUTE (${JSON.stringify(executeRect)}): ${JSON.stringify(label)}`);
    assert.ok(executeRect.x >= kinds.panel.x && executeRect.x + executeRect.w <= kinds.panel.x + kinds.panel.w && executeRect.y >= kinds.panel.y && executeRect.y + executeRect.h <= kinds.panel.y + kinds.panel.h, "EXECUTE is on the panel");
    // nothing stands on the pointer's way from the box's entry handle to EXECUTE (but the entry's own tag)
    const handle = JSON.parse(await desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartHandles ?? "[]", CHART)).find((item) => item.id === "entry");
    assert.ok(handle, "the box's entry handle");
    const to = { x: execute.x + execute.w / 2, y: execute.y + execute.h / 2 };
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - handle.x, to.y - handle.y) / 8));
    for (const label of found) {
      if (label.id === kinds.panel.id || label.id.endsWith(":entry")) continue;
      for (let i = 0; i <= steps; i += 1) {
        const point = { x: handle.x + ((to.x - handle.x) * i) / steps, y: handle.y + ((to.y - handle.y) * i) / steps };
        assert.ok(!(point.x > label.x && point.x < label.x + label.w && point.y > label.y && point.y < label.y + label.h), `"${label.text}" stands on the pointer's way from the entry handle to EXECUTE at (${point.x.toFixed(0)}, ${point.y.toFixed(0)})`);
      }
    }
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await desk.settled();
      await desk.page.screenshot(path.join(SHOTS, `chart-overlaps-${width}x${height}.png`));
    }
    assert.deepEqual(errors(), []);
  });

  test(`${width}x${height}: with one reference quote next to the entry the tag is not merged: it steps aside with a leader, flagged moved`, { skip }, async () => {
    await buildScene(width, height, { box: false, refs: [1, null] });
    const found = await laidOut(8, "one quote");
    const kinds = KINDS(found);
    assertClean(found, await paneSize(), `${width}x${height}`);
    assert.equal(kinds.refs.length, 1);
    assert.equal(kinds.refs[0].merged, false);
    assert.match(kinds.refs[0].text, /^Binance \d+\.\d+/);
    assert.equal(kinds.refs[0].moved, true, "the entry and the order are on its row: it steps aside");
    assert.equal(kinds.entry.moved, false);
    assert.deepEqual(errors(), []);
  });

  test(`${width}x${height}: the references cross the entry tick by tick for 40 frames: nothing touches in any frame and no label flips sides more than once`, { skip }, async () => {
    await buildScene(width, height);
    const size = await paneSize();
    // a mean of the references 20 ticks under the entry, then one more tick up in every frame
    const sides = new Map();
    const seen = new Map();
    for (let frame = 0; frame < 40; frame += 1) {
      const k = frame - 20;
      await desk.page.evaluate((a, b) => {
        window.__REFS__ = [a, b];
      }, k + 1, k - 2);
      await desk.run(1);
      await desk.frame();
      const found = await laidOut(10, `frame ${frame}`);
      assertClean(found, size, `frame ${frame}: `);
      const entry = KINDS(found).entry;
      assert.equal(entry.moved, false, `frame ${frame}: the entry stays`);
      for (const label of found) {
        if (label.side === "axis" || label.id === entry.id || label.layer === "box") continue;
        // which side of the entry's label it is on, per label
        const side = label.y < entry.y ? "above" : "below";
        const list = sides.get(label.id) ?? [];
        list.push(side);
        sides.set(label.id, list);
        seen.set(label.id, (seen.get(label.id) ?? 0) + 1);
      }
    }
    for (const [id, list] of sides) {
      const flips = list.slice(1).filter((side, i) => side !== list[i]).length;
      assert.ok(flips <= 1, `${id} flipped sides ${flips} times: ${list.join(",")}`);
    }
    assert.ok([...seen.values()].some((n) => n >= 30), "the labels were followed through the pass");
    assert.deepEqual(errors(), []);
  });
}

test("labels that do not fit are left out and counted by a `+N` chip in the chart's corner, with their texts in its tooltip", { skip }, async () => {
  await buildScene(1280, 720, { box: false, refs: [1, -2] });
  // thirty working orders within a few ticks of the entry: far more than the chart's rows
  await desk.page.evaluate((at, tick) => {
    window.__EXTRA_ORDERS__ = Array.from({ length: 30 }, (_, i) => ({ oid: 9100 + i, coin: "HYPE", is_buy: true, px: (at - tick * (i + 1)).toFixed(3), sz: "7.8", orig_sz: "7.8", owner: "manual", reduce_only: false, t_ms: 1, movable: true }));
  }, (await desk.state()).positions.find((p) => p.coin === "HYPE").entry_px, TICK);
  await desk.run(4);
  await desk.page.waitFor((selector) => document.querySelector(selector)?.parentElement.querySelector("[data-chart-label-chip]")?.style.display === "block", { args: [CHART], what: "the chip" });
  const chip = await desk.page.evaluate((selector) => {
    const element = document.querySelector(selector).parentElement.querySelector("[data-chart-label-chip]");
    return { text: element.textContent, title: element.title };
  }, CHART);
  const count = Number(/^\+(\d+)$/.exec(chip.text)?.[1]);
  assert.ok(count >= 5, `the chip says how many: ${chip.text}`);
  assert.equal(chip.title.split("\n").length, count + 1, "its tooltip lists each of them under a first line");
  assert.match(chip.title, /left out for lack of room/);
  assert.match(chip.title, /BUY \$/);
  const found = await labels();
  assertClean(found, await paneSize(), "the crowded chart");
  const kinds = KINDS(found);
  assert.equal(kinds.entry.moved, false, "the entry is never the one left out");
  assert.deepEqual(errors(), []);
});

test("a click on the R:R box's grey EXECUTE asks for nothing; a click on a live one asks the desk for the plan", { skip }, async () => {
  await buildScene(1440, 900, { box: true, refs: [null, null] });
  // a risk that buys $4 of notional: under the exchange's $10 minimum, so EXECUTE is off
  await setField("Risk", 0.03);
  await desk.page.waitFor(() => /below Hyperliquid's \$10 minimum order/.test(document.querySelector("[data-rr-execute-reason]")?.textContent ?? ""), { what: "the reason under EXECUTE" });
  const execute = async (enabled) => {
    const stop = Date.now() + fuse(6000);
    for (;;) {
      const button = (await chartBoxes())?.buttons.find((b) => b.action === "execute");
      if (button && button.enabled === enabled) return button;
      if (Date.now() > stop) assert.fail(`the chart's EXECUTE did not become ${enabled ? "live" : "grey"}: ${JSON.stringify(button)}`);
      await desk.run(1);
      await sleep(80);
    }
  };
  const grey = await execute(false);
  const rect = await desk.page.evaluate((selector) => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { left: r.left, top: r.top };
  }, CHART);
  const click = async (button) => {
    const x = rect.left + button.x + button.w / 2;
    const y = rect.top + button.y + button.h / 2;
    await desk.page.mouse("mouseMoved", x, y);
    await sleep(100);
    await desk.page.mouse("mousePressed", x, y);
    await desk.page.mouse("mouseReleased", x, y);
    await desk.frame();
    await sleep(250);
  };
  await desk.clearRequests();
  await click(grey);
  await desk.run(2);
  assert.deepEqual(await desk.requests("/api/order/plan"), [], "a grey EXECUTE sent no plan request");
  assert.deepEqual(await desk.requests("/api/chase/start"), [], "nor an order");
  assert.deepEqual(await desk.requests("/api/entry/start"), [], "nor a level entry");
  // a risk the exchange takes: EXECUTE is live, and its click asks the desk to plan the box (it is the first thing the button does)
  await setField("Risk", 50);
  await desk.page.waitFor(() => document.querySelector("[data-rr-execute]")?.disabled === false, { what: "EXECUTE ready" });
  const live = await execute(true);
  await desk.clearRequests();
  await click(live);
  await desk.page.waitFor(() => true);
  assert.ok((await desk.requests("/api/order/plan")).length >= 1, "a live EXECUTE asks for the plan");
  assert.deepEqual(errors(), []);
});
