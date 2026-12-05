// The marker layers that come from events: whale bubbles (X-Ray's large prints) and the user's own fills with their markouts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bubbleLines, bubbleRadius, bubblesFrom, fillLines, fillsFrom, markerAt, MARKOUT_EDGE_PX, MARKOUT_H, markoutLabel, markoutTone, parseFillRow, placeMarkouts } from "../src/chartMarkers.ts";

const WALLET = `0x${"ab".repeat(20)}`;
const row = (id, over = {}) => ({ id, source: "print", coin: "ETH", t_ms: id * 1000, seen_ms: id * 1000, buy: true, px: 3500, sz: 10, usd: 350_000, prints: 1, taker: WALLET, tag: null, maker: null, maker_usd: 0, intent: null, confirmed: true, before_szi: null, after_szi: null, ...over });
const name = (address) => `${address.slice(0, 6)}..${address.slice(-2)}`;

test("a bubble is a print of this market at or over the size, with its wallet where the tape knows it", () => {
  const bubbles = bubblesFrom([row(1), row(2, { usd: 90_000 }), row(3, { coin: "BTC" }), row(4, { source: "read" }), row(5, { taker: "unknown" }), row(6, { taker: WALLET, intent_label: "Open Long" })], "ETH", 100_000, name);
  assert.deepEqual(bubbles.map((b) => b.id), ["b1", "b5", "b6"]);
  assert.equal(bubbles[0].address, WALLET);
  assert.equal(bubbles[0].label, name(WALLET));
  assert.equal(bubbles[1].address, null, "a taker that is no address has no dossier");
  assert.equal(bubbles[2].intent, "Open Long");
  assert.equal(bubblesFrom([row(1, { usd: 100_000 })], "ETH", 100_000, name).length, 1, "the size is a floor, inclusive");
});

test("bubbles are oldest first, and the newest hundred and sixty are kept", () => {
  const rows = Array.from({ length: 200 }, (_, i) => row(i + 1));
  const bubbles = bubblesFrom(rows.reverse(), "ETH", 1, name);
  assert.equal(bubbles.length, 160);
  assert.equal(bubbles[bubbles.length - 1].id, "b200");
  assert.ok(bubbles[0].t < bubbles[1].t);
  assert.deepEqual(bubblesFrom(undefined, "ETH", 1, name), []);
});

test("a bubble grows with its dollars: smallest at the threshold, never past the maximum", () => {
  assert.equal(bubbleRadius(100_000, 100_000), 4);
  assert.ok(bubbleRadius(1_000_000, 100_000) > bubbleRadius(300_000, 100_000));
  assert.ok(bubbleRadius(1e12, 100_000) <= 16);
  assert.equal(bubbleRadius(10, 100_000), 4, "below the threshold is the smallest");
  assert.equal(bubbleRadius(5, 0), 4);
});

test("the pointer holds the nearest circle it is in, a little generously", () => {
  const circles = [{ id: "a", x: 100, y: 100, r: 10 }, { id: "b", x: 108, y: 100, r: 4 }, { id: "c", x: 300, y: 50, r: 6 }];
  assert.equal(markerAt(circles, 100, 100).id, "a");
  assert.equal(markerAt(circles, 109, 100).id, "b", "the nearest of two that hold it");
  assert.equal(markerAt([circles[0]], 113, 100).id, "a", "three pixels of slop");
  assert.equal(markerAt([circles[0]], 114, 100), null);
  assert.equal(markerAt(circles, 200, 200), null);
  assert.equal(markerAt([], 1, 1), null);
});

test("the tooltip of a bubble names the hit and what to do with it", () => {
  const [bubble] = bubblesFrom([row(1, { intent_label: "Open Long" })], "ETH", 1, name);
  const lines = bubbleLines(bubble, (px) => `${px}`, (usd) => `$${usd / 1000}K`, (t) => `t${t}`);
  assert.deepEqual(lines, ["Market buy $350K @ 3500", "Open Long · t1000", "0xabab..ab · click for the dossier"]);
  const none = bubbleLines({ ...bubble, address: null, intent: null, buy: false }, (px) => `${px}`, (usd) => `$${usd}`, (t) => `t${t}`);
  assert.equal(none[0].startsWith("Market sell"), true);
  assert.equal(none[2], "wallet not known");
});

const fillRow = (over = {}) => ({ fill: true, t_ms: 5_000, coin: "ETH", detail: "BUY 0.5 @ 3512.4 ($1756.20)", result: "maker", m5_bps: 0.8, m30_bps: -1.3, ...over });

test("a fill row of the log is read into side, size, price and dollars", () => {
  const fill = parseFillRow(fillRow());
  assert.deepEqual([fill.buy, fill.sz, fill.px, fill.usd, fill.m5, fill.m30, fill.liquidity], [true, 0.5, 3512.4, 1756.2, 0.8, -1.3, "maker"]);
  const sell = parseFillRow(fillRow({ detail: "SELL 1,200 @ 0.4521 ($542.52)", result: "taker", fill_id: 77 }));
  assert.deepEqual([sell.buy, sell.sz, sell.px, sell.usd, sell.id], [false, 1200, 0.4521, 542.52, "f77"]);
  assert.equal(parseFillRow(fillRow({ fill: false })), null);
  assert.equal(parseFillRow(fillRow({ detail: "cancel oid 7" })), null);
  assert.equal(parseFillRow(fillRow({ detail: "BUY 0 @ 3512.4 ($0)" })), null);
});

test("a markout that is not measured yet is none, not zero", () => {
  const fresh = parseFillRow(fillRow({ m5_bps: undefined, m30_bps: undefined }));
  assert.equal(fresh.m5, null);
  assert.equal(fresh.m30, null);
  assert.equal(markoutLabel(fresh), "+5s … / +30s …");
  assert.equal(markoutLabel({ m5: 0.84, m30: -1.26 }), "+5s +0.8 / +30s -1.3");
  assert.equal(markoutLabel({ m5: 12.4, m30: null }), "+5s +12 / +30s …");
});

test("the fills of a market are the log's fill rows of that coin, oldest first", () => {
  const log = [fillRow({ t_ms: 3000 }), fillRow({ coin: "BTC" }), { ...fillRow(), fill: false, detail: "BUY 1 @ 1 ($1)" }, fillRow({ t_ms: 1000, detail: "SELL 2 @ 3510 ($7020.00)" })];
  const fills = fillsFrom(log, "ETH");
  assert.deepEqual(fills.map((f) => f.t), [1000, 3000]);
  assert.deepEqual(fillsFrom(undefined, "ETH"), []);
});

test("the tone of a fill follows its +30 s markout, its +5 s while that is missing", () => {
  assert.equal(markoutTone({ m5: -1, m30: 2 }), "gain");
  assert.equal(markoutTone({ m5: 1, m30: -2 }), "loss");
  assert.equal(markoutTone({ m5: 1, m30: null }), "gain");
  assert.equal(markoutTone({ m5: null, m30: null }), "none");
  assert.equal(markoutTone({ m5: 0, m30: 0 }), "none");
  const lines = fillLines(parseFillRow(fillRow()), (px) => `${px}`, (usd) => `$${usd}`, (t) => `t${t}`);
  assert.equal(lines[0], "Bought $1756.2 @ 3512.4 · maker");
  assert.equal(lines[2], "markout +5s +0.8 / +30s -1.3 bps");
});

// v1.1.2: the markout label of a fill keeps a margin from the price scale

const measure = (text) => text.length * 6;
const markFill = (id, x, y, buy = true, label = "+5s +0.8 / +30s -1.3") => ({ id, x, y, buy, label });

test("a markout label stands on the right of its arrow while it has the room, and on its left when the right would reach the price scale", () => {
  const WIDTH = 600;
  const [far] = placeMarkouts([markFill("a", 200, 100)], WIDTH, measure);
  assert.ok(far.x > 200, "on the right of the arrow");
  assert.equal(far.y, 104, "a buy's label sits just under its arrow's row");
  // the arrow is 30 px from the edge: the label (about 120 px) would run into the scale, so it stands on the left of the arrow
  const [near] = placeMarkouts([markFill("b", WIDTH - 30, 100, false)], WIDTH, measure);
  assert.ok(near.x + near.w <= 600 - 30 + 0.001, `it ends at the arrow: ${near.x + near.w}`);
  assert.equal(near.y, 96, "a sell's label sits just over its row");
  // however the arrow stands, the label is inside the pane with the margin on its right and 2 px on its left
  for (const x of [-10, 0, 5, 100, 300, 480, 500, 560, 590, 599, 640]) {
    for (const buy of [true, false]) {
      const [box] = placeMarkouts([markFill("c", x, 80, buy)], WIDTH, measure);
      assert.ok(box.x >= 2 - 0.001, `left edge at x=${x}: ${box.x}`);
      assert.ok(box.x + box.w <= WIDTH - MARKOUT_EDGE_PX + 0.001, `right edge at x=${x}: ${box.x + box.w}`);
    }
  }
});

test("a markout label that would sit on another one is left out, and a narrow pane still keeps every label inside it", () => {
  const two = placeMarkouts([markFill("a", 100, 100), markFill("b", 110, 102)], 600, measure);
  assert.deepEqual(two.map((box) => box.id), ["a"], "the second is on the first");
  const apart = placeMarkouts([markFill("a", 100, 100), markFill("b", 110, 160)], 600, measure);
  assert.deepEqual(apart.map((box) => box.id), ["a", "b"], "two rows apart they both stand");
  const narrow = placeMarkouts([markFill("a", 60, 100)], 160, measure);
  assert.ok(narrow[0].x >= 2 - 0.001 && narrow[0].x + narrow[0].w <= 160 - MARKOUT_EDGE_PX + 0.001, JSON.stringify(narrow[0]));
});

// v1.1.3: a dense series of fills never piles its markout labels on each other or on the tags of the price scale

/** The box a label is drawn in: the layer draws it MARKOUT_H px tall, centred on its row. */
const drawn = (box) => ({ x: box.x, y: box.y - MARKOUT_H / 2, w: box.w, h: MARKOUT_H });
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

test("a dense series of fills: no two drawn markout labels overlap and none enters the price scale's tags or the strip beside it", () => {
  const WIDTH = 700;
  // the right-hand rail of the chart: five tags (PDL, POC, a wall, the ghost line's wide one, VAL) in rows of 14 px, 12 px tall, flush with the right edge
  const rail = [
    { x: WIDTH - 4 - 67, y: 84 - 6, w: 67, h: 12 },
    { x: WIDTH - 4 - 67, y: 98 - 6, w: 67, h: 12 },
    { x: WIDTH - 4 - 67, y: 112 - 6, w: 67, h: 12 },
    { x: WIDTH - 4 - 160, y: 126 - 6, w: 160, h: 12 },
    { x: WIDTH - 4 - 67, y: 140 - 6, w: 67, h: 12 },
  ];
  // sixty fills, eight pixels apart in time, drifting up and down around the rail's rows: buys and sells, some on the same bar
  const fills = [];
  for (let i = 0; i < 60; i += 1) fills.push(markFill(`f${i}`, 160 + i * 8.5, 100 + Math.round(30 * Math.sin(i / 5)) + (i % 3) * 2, i % 2 === 0));
  fills.push(markFill("late-a", 689, 112, true), markFill("late-b", 695, 119, false), markFill("same-bar", 600, 100, true));
  const boxes = placeMarkouts(fills, WIDTH, measure, rail);
  assert.ok(boxes.length >= 8, `a dense series still shows labels: ${boxes.length} of ${fills.length}`);
  assert.ok(boxes.length < fills.length, "and leaves out the ones that would stand on another label or on the scale's tags");
  for (let i = 0; i < boxes.length; i += 1) {
    const a = drawn(boxes[i]);
    assert.ok(a.x >= 2 - 0.001 && a.x + a.w <= WIDTH - MARKOUT_EDGE_PX + 0.001, `label ${boxes[i].id} is inside the pane with the strip beside the scale clear: ${JSON.stringify(a)}`);
    for (const tag of rail) assert.ok(!overlap(a, tag), `label ${boxes[i].id} is on a tag of the price scale: ${JSON.stringify(a)} on ${JSON.stringify(tag)}`);
    for (let j = i + 1; j < boxes.length; j += 1) assert.ok(!overlap(a, drawn(boxes[j])), `labels ${boxes[i].id} and ${boxes[j].id} overlap`);
  }
  // a fill that is left out is left out whole: its label is not drawn anywhere
  const shown = new Set(boxes.map((box) => box.id));
  assert.equal(shown.size, boxes.length, "one label per fill");
});

test("a label that cannot stand on the right of its arrow stands on its left; when neither side is free it is left out, not squeezed in", () => {
  const WIDTH = 600;
  // a tag of the rail right where the label would stand on the right of the arrow
  const tag = { x: 330, y: 100 - 6, w: 200, h: 12 };
  const [moved] = placeMarkouts([markFill("a", 300, 100, true, "+5s +0.8 / +30s -1.3")], WIDTH, measure, [tag]);
  assert.ok(moved && moved.x + moved.w <= 300 - 6 + 0.001, `on the arrow's left: ${JSON.stringify(moved)}`);
  // the same tag, and another one on the left: no room on either side
  const both = placeMarkouts([markFill("a", 300, 100, true)], WIDTH, measure, [tag, { x: 100, y: 100 - 6, w: 200, h: 12 }]);
  assert.deepEqual(both, [], "left out");
  // a tag in another row does not matter
  assert.equal(placeMarkouts([markFill("a", 300, 100, true)], WIDTH, measure, [{ x: 330, y: 160, w: 200, h: 12 }]).length, 1);
});
