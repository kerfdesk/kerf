import assert from "node:assert/strict";
import { test } from "node:test";
import { labelX, movesOn, onChart, ownsCandles, watchProblem } from "../src/chart.ts";

test("a tab takes only its own chart's history, never another tab's", () => {
  const mine = { coin: "BTC", interval: "5m" };
  assert.equal(ownsCandles(mine, { coin: "BTC", interval: "5m" }), true);
  // another tab watches ETH, or BTC at another interval: its history is not this tab's chart
  assert.equal(ownsCandles(mine, { coin: "ETH", interval: "5m" }), false);
  assert.equal(ownsCandles(mine, { coin: "BTC", interval: "1h" }), false);
  // an older desk sends no interval: that means 1m
  assert.equal(ownsCandles({ coin: "BTC", interval: "1m" }, { coin: "BTC" }), true);
  // a tab without a chart takes none
  assert.equal(ownsCandles({ coin: "", interval: "1m" }, { coin: "BTC", interval: "1m" }), false);
});

test("a line moved on one market is never drawn on another", () => {
  const moves = [
    { market: "xyz:NVDA", px: 129.43 },
    { market: "BTC", px: 97800 },
    { market: "xyz:NVDA", px: 131.2 },
  ];
  assert.deepEqual(
    movesOn(moves, "xyz:NVDA").map((move) => move.px),
    [129.43, 131.2],
  );
  assert.deepEqual(
    movesOn(moves, "BTC").map((move) => move.px),
    [97800],
  );
  // the spot pair of the same token is another market
  assert.deepEqual(movesOn(moves, "@107"), []);
  assert.deepEqual(movesOn([], "BTC"), []);
});

test("a held line let go off the chart is dropped, on the chart it is sent", () => {
  // a 600 x 214 chart, in its own CSS pixels
  for (const [x, y] of [[300, 100], [0, 0], [600, 214], [599.5, 0.5]]) assert.equal(onChart(x, y, 600, 214), true, `${x}, ${y}`);
  for (const [x, y] of [[-1, 100], [601, 100], [300, -0.5], [300, 215], [-40, -40], [Number.NaN, 100]]) assert.equal(onChart(x, y, 600, 214), false, `${x}, ${y}`);
  // nothing drawn yet: nothing to let go on
  assert.equal(onChart(0, 0, 0, 0), false);
});

test("labels of lines at about the same price stand side by side, never on top of each other", () => {
  assert.equal(labelX([], 100, 60), 4, "the first label goes to the left edge");
  // the position's entry and a resting buy at the same price (seen: BUY $555 written over ENTRY LONG)
  const entry = { x: 4, y: 100.5, w: 72 };
  assert.equal(labelX([entry], 100.5, 56), 4 + 72 + 4);
  // a line a label's height away has its own row
  assert.equal(labelX([entry], 115, 56), 4);
  assert.equal(labelX([entry], 86, 56), 4);
  assert.equal(labelX([entry], 90, 56), 80, "6 px apart, the boxes would overlap");
  // three off-chart levels on one edge (seen: BUY $130 129.80 and SL 126.73 drawn over each other)
  const placed = [];
  for (const w of [70, 64, 50]) placed.push({ x: labelX(placed, 205, w, 6, 14, 8), y: 205, w });
  assert.deepEqual(
    placed.map((box) => box.x),
    [6, 84, 156],
  );
  // a gap wide enough between two labels is used
  assert.equal(labelX([{ x: 4, y: 50, w: 20 }, { x: 100, y: 50, w: 20 }], 50, 20), 28);
  // what is placed never overlaps, whatever the order
  const boxes = [];
  for (const [y, w] of [[60, 40], [66, 90], [54, 30], [61, 25], [75, 50], [61, 60]]) {
    const x = labelX(boxes, y, w);
    for (const box of boxes) if (Math.abs(box.y - y) < 14) assert.ok(x >= box.x + box.w + 4 || x + w + 4 <= box.x, `${y}/${w} at ${x} covers ${JSON.stringify(box)}`);
    boxes.push({ x, y, w });
  }
});

test("a chart shows the refusal of its own watch, not of the market or interval before", () => {
  const refused = { coin: "ETH", interval: "1m", message: "unknown market ETH" };
  assert.equal(watchProblem(refused, "ETH", "1m"), "unknown market ETH");
  // clicked on to the next market before the answer came
  assert.equal(watchProblem(refused, "SOL", "1m"), undefined);
  // another interval of the same market
  assert.equal(watchProblem(refused, "ETH", "5m"), undefined);
  assert.equal(watchProblem(null, "ETH", "1m"), undefined);
});
