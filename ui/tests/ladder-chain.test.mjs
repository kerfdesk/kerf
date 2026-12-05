// A moved grid has a new id: the rows of the chain are one task and every control acts on the grid that is
// current (src/ladder.ts: ladderRows, currentLadderId, chainText, endNote). Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chartLevels } from "../src/chart.ts";
import { chainText, currentLadderId, endNote, ladderLevels, ladderRows } from "../src/ladder.ts";

const level = (px, state = "resting", oid = null) => ({ px: String(px), sz: "1", usd: 100, dist_bps: 10, filled: "0", state, oid, message: "" });
const ladder = (id, extra = {}) => ({ id, coin: "ETH", is_buy: true, profile: "flat", tp_bps: null, phase: "working", reason: "", levels: [level(100, "resting", id * 10), level(99, "resting", id * 10 + 1), level(98, "resting", id * 10 + 2)], tps: [], total_usd: 300, filled_usd: 0, filled_sz: "0", avg_fill_px: null, resting: 3, filled_levels: 0, tp_resting: 0, tp_filled: 0, realized_usd: 0, fees_usd: 0, started_ms: 0, finished_ms: null, events: [], ...extra });

test("a grid never moved is a row of its own, and an older core that says nothing of chains gives one row each", () => {
  const rows = ladderRows([ladder(7), ladder(8)]);
  assert.deepEqual(rows.map((row) => [row.ladder.id, row.chain, row.pending]), [[7, [7], false], [8, [8], false]]);
  assert.equal(chainText(rows[0]), null);
  assert.deepEqual(ladderRows([]), []);
});

test("a moved grid is one row, the current grid's, with the chain behind it: no dead row and a new one", () => {
  const first = ladder(7, { origin: 7, moved_from: null, moved_to: 9, move_pending: false, phase: "pulled", finished_ms: 5, levels: [level(100, "canceled"), level(99, "canceled"), level(98, "canceled")] });
  const second = ladder(9, { origin: 7, moved_from: 7, moved_to: null, move_pending: false });
  const other = ladder(8, { origin: 8 });
  // the list as the core sends it: newest first
  const rows = ladderRows([second, other, first]);
  assert.deepEqual(rows.map((row) => [row.ladder.id, row.chain]), [[9, [7, 9]], [8, [8]]], "one row for the chain, in the place the chain had");
  assert.equal(chainText(rows[0]), "ladder#7 -> #9, moved");
  // moved twice
  const third = ladder(12, { origin: 7, moved_from: 9, moved_to: null });
  const again = ladderRows([third, ladder(9, { origin: 7, moved_from: 7, moved_to: 12 }), first]);
  assert.deepEqual([again[0].ladder.id, again[0].chain], [12, [7, 9, 12]]);
  assert.equal(chainText(again[0]), "ladder#7 -> #9 -> #12, moved");
});

test("while a move is on its way the row is the old grid, marked as moving", () => {
  const pending = ladder(7, { origin: 7, move_pending: true, phase: "pulled" });
  const [row] = ladderRows([pending]);
  assert.deepEqual([row.ladder.id, row.pending], [7, true]);
  assert.equal(chainText(row), "ladder#7, moving");
});

test("a row whose follower was dismissed from the list is shown again as the current grid", () => {
  const orphan = ladder(7, { origin: 7, moved_to: 9, phase: "pulled", finished_ms: 5 });
  const rows = ladderRows([orphan]);
  assert.deepEqual(rows.map((row) => row.ladder.id), [7]);
});

test("any id of the chain names the grid that is current", () => {
  const list = [ladder(12, { origin: 7, moved_from: 9 }), ladder(9, { origin: 7, moved_from: 7, moved_to: 12 }), ladder(7, { origin: 7, moved_to: 9 })];
  assert.equal(currentLadderId(list, 7), 12);
  assert.equal(currentLadderId(list, 9), 12);
  assert.equal(currentLadderId(list, 12), 12);
  assert.equal(currentLadderId(list, 99), 99, "an id that is not listed is itself");
  // a loop in a damaged list ends
  const loop = [ladder(1, { moved_to: 2 }), ladder(2, { moved_to: 1 })];
  assert.ok([1, 2].includes(currentLadderId(loop, 1)));
});

test("the chart draws the lines of the current grid only: an old one has no entries left on the book", () => {
  const first = ladder(7, { origin: 7, moved_to: 9, phase: "pulled", levels: [level(100, "canceled"), level(99, "canceled"), level(98, "canceled")] });
  const second = ladder(9, { origin: 7, moved_from: 7 });
  const lines = ladderLevels("ETH", [second, first]);
  assert.deepEqual(lines.map((line) => line.label), ["LADDER #9 START", "$100", "LADDER #9 END"]);
  assert.deepEqual(lines.map((line) => line.move.grid.id), [9, 9, 9]);
  assert.equal(lines[1].move.oid, 91, "the line of an inner level is named by its own order");
  // a level the core has not given an order id yet has a place-based name, unique within the grid
  const unplaced = ladder(9, { levels: [level(100), level(99), level(98), level(97)] });
  const names = ladderLevels("ETH", [unplaced]).filter((line) => line.move.kind === "ladder_level").map((line) => line.move.oid);
  assert.equal(new Set(names).size, names.length);
});

test("the entries of a grid are its own lines: they are not drawn a second time as the orders of a price, and its take-profits still are", () => {
  const order = (oid, extra) => ({ coin: "ETH", is_buy: true, px: "100", sz: "1", orig_sz: "1", owner: "ladder#7", reduce_only: false, t_ms: 0, oid, ...extra });
  const levels = chartLevels("ETH", [order(1, {}), order(2, { px: "101", is_buy: false, reduce_only: true })], [], []);
  assert.deepEqual(levels.map((line) => [line.px, line.label]), [[101, "SELL $101"]]);
});

test("a cancel or a pull says which grid it acted on, and that a move on its way went with it", () => {
  assert.equal(endNote({ id: 9, asked: 9, move_dropped: false }, "canceled"), "Ladder #9 canceled.");
  assert.equal(endNote({ id: 9, asked: 7, move_dropped: false }, "pulled"), "Ladder #9 pulled (asked as #7: the grid had moved on).");
  assert.equal(endNote({ id: 9, asked: 9, move_dropped: true }, "canceled"), "Ladder #9 canceled. The move that was on its way was cancelled with it: no new grid will start.");
  assert.match(endNote({ id: 9, asked: 7, move_dropped: true }, "canceled"), /asked as #7.*cancelled with it/);
  // an older core answers with the id only
  assert.equal(endNote({ id: 4 }, "pulled"), "Ladder #4 pulled.");
});
