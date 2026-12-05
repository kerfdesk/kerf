// The open interest profile of the candle chart: the rows chosen for the visible prices, the bars of
// four kinds stacked from the edge, the legend with its totals, the row under the pointer, the note
// on what the recording covered, and when the answer is read again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OI_KINDS, OI_REFRESH_MS, OI_ROWS, oiBars, oiBucket, oiCoverageNote, oiLegend, oiNeedsRead, oiProfileUrl, oiRowAt, oiRowLines, oiTotals } from "../src/oiProfile.ts";

const level = (px, nl, ns, lc, sc, volume = 0) => ({ level: px, new_longs: nl, new_shorts: ns, longs_closing: lc, shorts_closing: sc, volume });

test("the rows: a multiple of the tick that gives about sixty over the visible prices", () => {
  // 64.00 to 70.00 on a 0.01 tick: 600 ticks, so 10 ticks a row = 60 rows
  assert.equal(oiBucket(0.01, 64, 70), 0.1);
  for (const [tick, lo, hi] of [[0.01, 64, 70], [0.5, 59_000, 61_000], [0.0001, 0.071, 0.073], [1, 1_600, 1_700], [0.01, 64.1, 64.3]]) {
    const bucket = oiBucket(tick, lo, hi);
    const rows = (hi - lo) / bucket;
    assert.ok(bucket >= tick - 1e-12, `never finer than the tick: ${bucket}`);
    assert.ok(rows <= OI_ROWS + 1e-9, `${tick} ${lo}-${hi}: ${rows} rows`);
    assert.ok(rows > OI_ROWS / 5 || bucket === tick, `${tick} ${lo}-${hi}: ${rows} rows is not too coarse`);
    // a whole multiple of the tick on the 1, 2, 5 ladder
    const ticks = bucket / tick;
    assert.ok(Math.abs(ticks - Math.round(ticks)) < 1e-6);
    assert.ok([1, 2, 5].includes(Number((ticks / 10 ** Math.floor(Math.log10(ticks))).toFixed(6))), `${ticks} ticks`);
  }
  // a range of a few ticks keeps the tick itself; no range, no tick: nothing to choose
  assert.equal(oiBucket(0.01, 64, 64.2), 0.01);
  assert.equal(oiBucket(0.01, 64, 64), 0.01);
  assert.equal(oiBucket(0, 64, 70), 0);
});

test("the request: the coin, the visible range and the row width", () => {
  assert.equal(oiProfileUrl("HYPE", 1_000.4, 9_000.6, 0.1), "/api/record/oi-profile?coin=HYPE&from=1000&to=9001&bucket=0.1");
  assert.equal(oiProfileUrl("xyz:NVDA", 1, 2, 5), "/api/record/oi-profile?coin=xyz%3ANVDA&from=1&to=2&bucket=5");
});

test("the bars: four kinds side by side from the edge, the largest row as wide as the room, empty rows left out", () => {
  const profile = {
    bucket: 0.5,
    levels: [level(64, 4, 0, 0, 0), level(64.5, 2, 3, 1, 0), level(65, 0, 0, 0, 0), level(65.5, 1, 1, 1, 1), level(66, 0, 0, 0, 2)],
  };
  const bars = oiBars(profile, 100);
  assert.equal(bars.max, 6, "64.5 holds six coins in all: 2 + 3 + 1");
  assert.deepEqual(bars.rows.map((row) => row.level), [64, 64.5, 65.5, 66], "the empty row 65 has no bar");
  const stack = (row) => row.segments.map((segment) => [segment.kind, Math.round(segment.from * 100) / 100, Math.round(segment.width * 100) / 100]);
  assert.deepEqual(stack(bars.rows[1]), [["new_longs", 0, 33.33], ["new_shorts", 33.33, 50], ["longs_closing", 83.33, 16.67]]);
  assert.deepEqual(stack(bars.rows[0]), [["new_longs", 0, 66.67]]);
  // every segment starts where the one before it ended
  for (const row of bars.rows) {
    let at = 0;
    for (const segment of row.segments) {
      assert.ok(Math.abs(segment.from - at) < 1e-9);
      at += segment.width;
    }
    assert.ok(at <= 100 + 1e-9);
    assert.ok(Math.abs(at - (row.total / bars.max) * 100) < 1e-9 || row.segments.length < 4);
  }
  assert.equal(Math.max(...bars.rows.map((row) => row.segments.reduce((sum, s) => sum + s.width, 0))), 100, "the largest row fills the room");
  assert.equal(bars.bucket, 0.5);
  // the four kinds are four different colours, each with its words
  assert.equal(new Set(OI_KINDS.map((kind) => kind.color)).size, 4);
  assert.deepEqual(OI_KINDS.map((kind) => kind.id), ["new_longs", "new_shorts", "longs_closing", "shorts_closing"]);
  // nothing to draw: no rows, no room, nothing but zeros and bad numbers
  assert.deepEqual(oiBars({ bucket: 1, levels: [] }, 100).rows, []);
  assert.deepEqual(oiBars(profile, 0).rows, []);
  assert.deepEqual(oiBars({ bucket: 1, levels: [level(1, 0, 0, 0, 0), level(2, NaN, -1, 0, 0)] }, 100).rows, []);
  // a sliver is kept out of the drawing but stays in the row's total
  const sliver = oiBars({ bucket: 1, levels: [level(1, 10_000, 1, 0, 0)] }, 100).rows[0];
  assert.deepEqual(sliver.segments.map((segment) => segment.kind), ["new_longs"]);
  assert.equal(sliver.total, 10_001);
});

test("the row under the pointer: by its prices, the higher edge at the smaller y", () => {
  const bars = oiBars({ bucket: 1, levels: [level(10, 1, 0, 0, 0), level(11, 2, 0, 0, 0), level(13, 3, 0, 0, 0)] }, 100);
  const yOf = (px) => (20 - px) * 10;
  assert.equal(oiRowAt(bars.rows, 1, yOf, 85)?.level, 11, "between 11 and 12: y 80 to 90");
  assert.equal(oiRowAt(bars.rows, 1, yOf, 95)?.level, 10);
  assert.equal(oiRowAt(bars.rows, 1, yOf, 65)?.level, 13);
  assert.equal(oiRowAt(bars.rows, 1, yOf, 55), null, "above every row");
  assert.equal(oiRowAt(bars.rows, 1, yOf, 75), null, "the gap row 12 has no bar");
  assert.equal(oiRowAt(bars.rows, 1, () => null, 85), null);
});

test("the legend: the four kinds with their totals, and what they make of the book", () => {
  const totals = level(0, 12_400, 8_900, 4_100, 2_500, 99_000);
  assert.deepEqual(oiTotals(totals), { newLongs: 12_400, newShorts: 8_900, longsClosing: 4_100, shortsClosing: 2_500, netLongs: 8_300, netShorts: 6_400 });
  const legend = oiLegend(totals);
  assert.deepEqual(legend.kinds.map((kind) => kind.text), ["new longs 12K", "new shorts 8.9K", "longs closing 4.1K", "shorts closing 2.5K"]);
  assert.deepEqual(legend.kinds.map((kind) => kind.color), OI_KINDS.map((kind) => kind.color));
  assert.equal(legend.net, "net longs +8.3K · net shorts +6.4K");
  assert.equal(oiLegend(level(0, 1, 0, 5, 0)).net, "net longs -4 · net shorts 0");
  assert.equal(oiTotals(level(0, NaN, -3, 0, 0)).newShorts, 0);
  assert.deepEqual(oiRowLines(bars(), 1, (px) => px.toFixed(1)), ["12.0 - 13.0", "new longs 3", "new shorts 0", "longs closing 0", "shorts closing 0", "traded here 40 (coins)"]);
});

function bars() {
  return { level: 12, total: 3, segments: [], source: level(12, 3, 0, 0, 0, 40) };
}

const profileOf = (extra = {}) => ({ coin: "HYPE", from_ms: 0, to_ms: 0, bucket: 1, levels: [level(1, 1, 0, 0, 0)], totals: level(0, 1, 0, 0, 0), intervals: 10, unplaced_oi: 0, skipped: 0, coverage: { intervals: [[1_000_000, 2_000_000]], first_ms: 1_000_000 }, truncated: false, ...extra });

test("what the recording says about its own reach: where it begins, what it skipped, what it could not place", () => {
  const clock = (t) => {
    const d = new Date(t);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  assert.equal(oiCoverageNote(profileOf(), 500_000, 2_000_000), `OI profile: recorded from ${clock(1_000_000)}`);
  assert.equal(oiCoverageNote(profileOf(), 1_000_000, 2_000_000), "OI profile: recorded for the whole range");
  assert.equal(oiCoverageNote(profileOf({ skipped: 2, unplaced_oi: 4.2 }), 1_000_000, 2_000_000), "OI profile: recorded for the whole range · 2 gaps in the recording not read · 4.2 of open interest moved with no trade to place it");
  assert.match(oiCoverageNote(profileOf({ skipped: 1 }), 1_000_000, 2_000_000), /1 gap in the recording not read/);
  assert.match(oiCoverageNote(profileOf({ truncated: true }), 1_000_000, 2_000_000), /only the first rows were read: zoom in/);
  assert.equal(oiCoverageNote(profileOf({ coverage: { intervals: [], first_ms: null }, intervals: 0 }), 0, 100), "OI profile: the desk recorded no open interest in this range");
  assert.equal(oiCoverageNote(profileOf({ intervals: 0 }), 1_000_000, 2_000_000), "OI profile: the desk recorded no open interest in this range");
  assert.equal(oiCoverageNote(profileOf(), 5_000_000, 6_000_000), "OI profile: the desk recorded no open interest in this range", "the recording is elsewhere");
});

test("when it is read again: another market, rows out of reach, another range, a live range that has grown", () => {
  const loaded = { coin: "HYPE", bucket: 1, from: 1_000_000, to: 2_000_000, at: 10_000_000 };
  const want = { coin: "HYPE", bucket: 1, from: 1_000_000, to: 2_000_000 };
  const span = 60_000;
  assert.equal(oiNeedsRead(null, want, 10_000_000, span), true);
  // a range in the past that is the same one: nothing to read
  assert.equal(oiNeedsRead(loaded, want, 50_000_000, span), false);
  assert.equal(oiNeedsRead(loaded, { ...want, coin: "ETH" }, 50_000_000, span), true);
  // rows within half to four times of the ones read keep them; outside, a new read
  assert.equal(oiNeedsRead(loaded, { ...want, bucket: 0.6 }, 50_000_000, span), false);
  assert.equal(oiNeedsRead(loaded, { ...want, bucket: 2 }, 50_000_000, span), false);
  assert.equal(oiNeedsRead(loaded, { ...want, bucket: 2.5 }, 50_000_000, span), true);
  assert.equal(oiNeedsRead(loaded, { ...want, bucket: 0.2 }, 50_000_000, span), true);
  // a nudge of a candle is not another range; a pan is
  assert.equal(oiNeedsRead(loaded, { ...want, from: 1_000_000 + span, to: 2_000_000 + span }, 50_000_000, span), false);
  assert.equal(oiNeedsRead(loaded, { ...want, from: 1_000_000 + 10 * span, to: 2_000_000 + 10 * span }, 50_000_000, span), true);
  // a range that ends at the live edge is read again after the refresh time, and not before
  const live = { ...loaded, to: 10_000_000 };
  assert.equal(oiNeedsRead(live, { ...want, to: 10_000_000 }, 10_000_000 + OI_REFRESH_MS - 1, span), false);
  assert.equal(oiNeedsRead(live, { ...want, to: 10_000_000 }, 10_000_000 + OI_REFRESH_MS, span), true);
});
