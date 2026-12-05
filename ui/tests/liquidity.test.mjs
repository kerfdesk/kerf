// Walls of the live order book: which levels are walls (a dollar figure or a multiple of the median level), the history
// of a wall that stays, how strong a band is drawn and why the overlay has nothing to show.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WALL_GRACE_MS, WALL_KEEP_MS, WALL_MIN_LIFE_MS, WallTracker, findWalls, medianUsd, rowsOf, wallAlpha, wallText, wallThreshold, wallsReason } from "../src/liquidity.ts";

// a book at 100: bids 99.9 down, asks 100.1 up; a level is [price, size, orders]
const level = (px, sz, orders = 1) => [String(px), String(sz), orders];
const book = () => ({
  coin: "ETH",
  time: 0,
  bids: [level(99.9, 10), level(99.8, 12), level(99.7, 900), level(99.6, 11), level(99.5, 10)],
  asks: [level(100.1, 9), level(100.2, 11), level(100.3, 10), level(100.4, 1400, 3), level(100.5, 12)],
});

test("a book's rows are numbers; a level without a positive price or size is left out", () => {
  const rows = rowsOf([level(100, 2), ["x", "1", 1], ["101", "0", 1], ["-1", "5", 1], level(102, 3, 4)]);
  assert.deepEqual(rows.map((r) => [r.px, r.sz, r.usd, r.orders]), [[100, 2, 200, 1], [102, 3, 306, 4]]);
  assert.deepEqual(rowsOf(undefined), []);
});

test("the median level is the middle of the dollar sizes of both sides", () => {
  assert.equal(medianUsd([]), 0);
  assert.equal(medianUsd([{ usd: 5 }]), 5);
  assert.equal(medianUsd([{ usd: 1 }, { usd: 9 }, { usd: 5 }]), 5);
  assert.equal(medianUsd([{ usd: 1 }, { usd: 3 }, { usd: 5 }, { usd: 100 }]), 4);
});

test("by dollars, a wall is every level at or over the figure, bids and asks each nearest first", () => {
  const settings = { on: true, mode: "usd", usd: 50_000, median: 8 };
  const found = findWalls(book(), settings);
  assert.equal(found.threshold, 50_000);
  assert.deepEqual(found.walls.map((w) => [w.side, w.px]), [["bid", 99.7], ["ask", 100.4]]);
  // at exactly the figure a level counts
  const exact = findWalls({ bids: [level(10, 5)], asks: [] }, { on: true, mode: "usd", usd: 50, median: 8 });
  assert.equal(exact.walls.length, 1);
});

test("by the median, the threshold follows the book: a deep market and a thin one see their own walls", () => {
  const settings = { on: true, mode: "median", usd: 1, median: 8 };
  const thin = findWalls(book(), settings);
  assert.ok(thin.median > 0);
  assert.equal(thin.threshold, thin.median * 8);
  assert.deepEqual(thin.walls.map((w) => w.px), [99.7, 100.4]);
  // the same shape ten times as large has the same walls
  const scaled = { ...book(), bids: book().bids.map((l) => level(l[0], Number(l[1]) * 10)), asks: book().asks.map((l) => level(l[0], Number(l[1]) * 10)) };
  assert.deepEqual(findWalls(scaled, settings).walls.map((w) => w.px), [99.7, 100.4]);
  assert.equal(wallThreshold({ on: true, mode: "median", usd: 1, median: 3 }, [{ usd: 10 }, { usd: 20 }, { usd: 30 }]), 60);
});

test("an empty or missing book has no walls and no threshold to speak of", () => {
  assert.deepEqual(findWalls(null, { on: true, mode: "median", usd: 1, median: 8 }).walls, []);
  assert.deepEqual(findWalls({ bids: [], asks: [] }, { on: true, mode: "usd", usd: 100, median: 8 }).walls, []);
});

const wall = (px, usd, side = "bid") => ({ side, px, sz: usd / px, usd, orders: 1 });

test("a wall seen again is one run: first and last time, the peak and the latest size", () => {
  const tracker = new WallTracker();
  tracker.feed(0, [wall(99.7, 90_000)], 0.1);
  tracker.feed(1_000, [wall(99.7, 120_000)], 0.1);
  tracker.feed(2_000, [wall(99.7, 80_000)], 0.1);
  const [run] = tracker.runs(0);
  assert.equal(tracker.count(), 1);
  assert.deepEqual([run.from, run.to, run.peakUsd, run.lastUsd, run.live], [0, 2_000, 120_000, 80_000, true]);
});

test("readings closer than half a second are one reading", () => {
  const tracker = new WallTracker();
  assert.equal(tracker.due(0), true);
  tracker.feed(0, [wall(99.7, 90_000)], 0.1);
  assert.equal(tracker.due(WallTracker.GAP_MS - 1), false);
  tracker.feed(100, [], 0.1);
  assert.equal(tracker.runs(0)[0].live, true, "the skipped reading changed nothing");
  assert.equal(tracker.due(WallTracker.GAP_MS), true);
});

test("a wall that is gone stays as a band if it stood long enough; a flash is forgotten", () => {
  const tracker = new WallTracker();
  tracker.feed(0, [wall(99.7, 90_000), wall(100.4, 90_000, "ask")], 0.1);
  for (let t = 500; t <= 6_000; t += 500) tracker.feed(t, [wall(99.7, 90_000)], 0.1);
  // the ask wall (stood 0 ms) went; the bid wall stood 6 s and goes now
  for (let t = 6_500; t <= 6_000 + WALL_GRACE_MS + 1_000; t += 500) tracker.feed(t, [], 0.1);
  const kept = tracker.runs();
  assert.deepEqual(kept.map((r) => [r.side, r.px, r.live]), [["bid", 99.7, false]], "only the one that stood is drawn");
  assert.ok(kept[0].to - kept[0].from >= WALL_MIN_LIFE_MS);
  assert.equal(tracker.runs(0).length, 2, "the flash is still held, just not drawn by default");
});

test("a wall that comes back within the grace period is the same run", () => {
  const tracker = new WallTracker();
  tracker.feed(0, [wall(99.7, 90_000)], 0.1);
  tracker.feed(500, [], 0.1);
  tracker.feed(1_000, [wall(99.7, 95_000)], 0.1);
  assert.equal(tracker.count(), 1);
  assert.equal(tracker.runs(0)[0].to, 1_000);
});

test("history older than twenty minutes goes, and the market's change clears it", () => {
  const tracker = new WallTracker();
  tracker.feed(0, [wall(99.7, 90_000)], 0.1);
  for (let t = 500; t <= 10_000; t += 500) tracker.feed(t, [wall(99.7, 90_000)], 0.1);
  tracker.feed(10_500, [], 0.1);
  tracker.feed(10_500 + WALL_GRACE_MS + 500, [], 0.1);
  assert.equal(tracker.runs().length, 1);
  tracker.feed(10_000 + WALL_KEEP_MS + 5_000, [], 0.1);
  assert.equal(tracker.runs(0).length, 0, "twenty minutes on, it is forgotten");
  tracker.feed(0, [wall(99.7, 90_000)], 0.1);
  tracker.clear();
  assert.equal(tracker.count(), 0);
});

test("a band is faint at the threshold and solid at sixteen times it", () => {
  assert.equal(wallAlpha(100, 100), 0.14);
  assert.equal(wallAlpha(1600, 100), 0.64);
  assert.ok(wallAlpha(400, 100) > wallAlpha(200, 100));
  assert.equal(wallAlpha(1e9, 100), 0.64, "no stronger than that");
  assert.equal(wallAlpha(50, 0), 0.1);
});

test("a tag says the size, and for a wall that stood a while how long", () => {
  const compact = (usd) => `$${(usd / 1e6).toFixed(1)}M`;
  assert.equal(wallText({ peakUsd: 2e6, lastUsd: 1.5e6, from: 0, to: 4_000 }, compact), "$1.5M");
  assert.equal(wallText({ peakUsd: 2e6, lastUsd: 1.5e6, from: 0, to: 25_000 }, compact), "$1.5M · 25s");
  assert.equal(wallText({ peakUsd: 2e6, lastUsd: 1.5e6, from: 0, to: 300_000 }, compact), "$1.5M · 5m");
});

test("the overlay says in one line why it draws nothing", () => {
  const settings = { on: true, mode: "usd", usd: 1e6, median: 8 };
  assert.match(wallsReason({ bookCoin: "BTC", coin: "ETH", levels: 40, threshold: 1, found: 0, settings }), /selected market only \(BTC\)/);
  assert.match(wallsReason({ bookCoin: null, coin: "ETH", levels: 0, threshold: 1, found: 0, settings }), /none yet/);
  assert.match(wallsReason({ bookCoin: "ETH", coin: "ETH", levels: 0, threshold: 1, found: 0, settings }), /waiting for the order book/);
  assert.match(wallsReason({ bookCoin: "ETH", coin: "ETH", levels: 40, threshold: 1, found: 0, settings }), /dollar threshold/);
  assert.match(wallsReason({ bookCoin: "ETH", coin: "ETH", levels: 40, threshold: 1, found: 0, settings: { ...settings, mode: "median" } }), /median/);
  assert.equal(wallsReason({ bookCoin: "ETH", coin: "ETH", levels: 40, threshold: 1, found: 2, settings }), null);
});
