import assert from "node:assert/strict";
import { test } from "node:test";
import { booksUrl, chooseBucket, chooseStep, covers, cvdPoints, droppedNote, flowUrl, flowWindow, footprint, formatFlow, gapsIn, heatShade, heatmap, MAX_BARS, mergeSpans, needsRead, NO_FLOW, parseFlow, recordingStart, sizeText, volumeProfile } from "../src/flow.ts";

const MIN = 60_000;
const bar = (t_ms, buy, sell, levels = []) => ({ t_ms, buy, sell, buy_usd: buy * 100, sell_usd: sell * 100, trades: 1, levels });

function near(actual, expected, what) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
}

test("the flow choice survives its stored text, unknown names are ignored", () => {
  const choice = { cvd: true, footprint: false, vpvr: true, heatmap: false };
  assert.equal(formatFlow(choice), "cvd,vpvr");
  assert.deepEqual(parseFlow(formatFlow(choice)), choice);
  assert.deepEqual(parseFlow(null), NO_FLOW);
  assert.deepEqual(parseFlow("depth,heatmap"), { ...NO_FLOW, heatmap: true });
});

test("coverage: intervals merged, holes found, nothing invented", () => {
  assert.deepEqual(
    mergeSpans([
      [50, 60],
      [10, 20],
      [15, 30],
      [30, 35],
      [Number.NaN, 4],
      [9, 3],
    ]),
    [
      [10, 35],
      [50, 60],
    ],
  );
  const spans = [
    [100, 200],
    [300, 400],
  ];
  assert.deepEqual(gapsIn(spans, 0, 500), [
    [0, 100],
    [200, 300],
    [400, 500],
  ]);
  assert.deepEqual(gapsIn(spans, 120, 180), [], "inside a span");
  assert.deepEqual(gapsIn(spans, 150, 350), [[200, 300]]);
  assert.deepEqual(gapsIn([], 0, 10), [[0, 10]], "nothing recorded is one hole");
  assert.deepEqual(gapsIn(spans, 500, 500), []);
  assert.equal(covers(spans, 201, 299), false);
  assert.equal(covers(spans, 190, 310), true);
  assert.equal(covers([], 0, 10), false);
});

test("the recording starts at the first covered time", () => {
  assert.equal(recordingStart({ intervals: [[500, 900], [100, 200]], first_ms: 90 }), 100);
  assert.equal(recordingStart({ intervals: [], first_ms: 90 }), 90);
  assert.equal(recordingStart({ intervals: [], first_ms: null }), null);
  assert.equal(recordingStart(null), null);
});

test("cvd adds buying minus selling per candle over the covered time", () => {
  const bars = [bar(0, 5, 2), bar(MIN, 1, 4), bar(3 * MIN, 6, 1)];
  const points = cvdPoints(bars, [[0, 4 * MIN - 1]], MIN, 0, 4 * MIN);
  // a candle with no trade inside covered time adds nothing and keeps the total
  assert.deepEqual(
    points.map((p) => [p.t, p.value]),
    [
      [0, 3],
      [MIN, 0],
      [2 * MIN, 0],
      [3 * MIN, 5],
    ],
  );
});

test("cvd has no value where the recording did not cover, and starts again from zero after a hole", () => {
  const bars = [bar(0, 3, 1), bar(MIN, 2, 0), bar(2 * MIN, 9, 0), bar(5 * MIN, 1, 4), bar(6 * MIN, 2, 2)];
  // covered: minutes 0-1, a hole of minutes 2-4, then 5-6; the trades of minute 2 are not in covered time
  const covered = [
    [0, 2 * MIN - 1],
    [5 * MIN, 7 * MIN - 1],
  ];
  const points = cvdPoints(bars, covered, MIN, 0, 8 * MIN);
  assert.deepEqual(
    points.map((p) => [p.t / MIN, p.value]),
    [
      [0, 2],
      [1, 4],
      [5, -3],
      [6, -3],
    ],
  );
  // nothing before the range, nothing after it
  assert.deepEqual(
    cvdPoints(bars, covered, MIN, MIN, 5 * MIN).map((p) => p.t / MIN),
    [1],
  );
  assert.deepEqual(cvdPoints(bars, [], MIN, 0, 8 * MIN), []);
  assert.deepEqual(cvdPoints(bars, covered, 0, 0, 8 * MIN), []);
});

test("a hole shorter than a candle does not restart the total, the candle holding both edges is counted once", () => {
  const bars = [bar(0, 4, 0), bar(MIN, 1, 0)];
  // covered up to 30 s into minute 0, again from 40 s: the same candle
  const covered = [
    [0, 30_000],
    [40_000, 2 * MIN - 1],
  ];
  const points = cvdPoints(bars, covered, MIN, 0, 2 * MIN);
  assert.deepEqual(
    points.map((p) => [p.t / MIN, p.value]),
    [
      [0, 4],
      [1, 5],
    ],
  );
});

test("a footprint bar has its rows, the point of control and the diagonal imbalances", () => {
  const b = bar(0, 26, 8, [
    [100, 2, 1],
    [100.5, 6, 1],
    [101, 10, 2],
    [101.5, 8, 2],
    [102, 0, 2],
  ]);
  const foot = footprint(b, 0.5);
  assert.deepEqual(
    foot.cells.map((c) => c.level),
    [100, 100.5, 101, 101.5, 102],
  );
  assert.equal(foot.maxTotal, 12);
  assert.deepEqual(
    foot.cells.map((c) => c.poc),
    [false, false, true, false, false],
  );
  // buying at 100.5 (6) is 6x the selling at 100 (1): imbalance; at 101 (10 vs 1): imbalance; 101.5 (8 vs 2): 4x
  assert.deepEqual(
    foot.cells.map((c) => c.buyImbalance),
    [true, true, true, true, false],
  );
  // selling at 102 (2) against no buying at 102.5: it is more than a tenth of the largest row (1.2), so it counts
  assert.equal(foot.cells[4].sellImbalance, true);
  assert.equal(foot.cells[0].sellImbalance, false, "selling at 100 (1) against buying at 100.5 (6)");
  near(foot.delta, 18, "delta of the bar");
  near(foot.cells[2].delta, 8, "delta of the row");
});

test("a thin row is not marked for being unopposed", () => {
  const foot = footprint(bar(0, 100.5, 0, [[10, 100, 0], [10.5, 0.5, 0]]), 0.5);
  assert.equal(foot.cells[0].buyImbalance, true);
  assert.equal(foot.cells[1].buyImbalance, false, "under a tenth of the largest row");
});

test("the volume profile fills the empty rows between and finds the point of control", () => {
  const bars = [bar(0, 0, 0, [[100, 3, 1], [101, 5, 5]]), bar(MIN, 0, 0, [[103, 2, 0]]), bar(10 * MIN, 0, 0, [[200, 9, 9]])];
  const profile = volumeProfile(bars, 1, 0, 2 * MIN, MIN);
  assert.deepEqual(
    profile.rows.map((r) => [r.level, r.buy, r.sell, r.total]),
    [
      [100, 3, 1, 4],
      [101, 5, 5, 10],
      [102, 0, 0, 0],
      [103, 2, 0, 2],
    ],
  );
  assert.equal(profile.total, 16);
  assert.equal(profile.maxTotal, 10);
  assert.equal(profile.poc, 101);
});

test("the value area grows from the point of control by the dearer pair of rows until 70% is inside", () => {
  // totals by row: 1 2 3 10 20 8 4 2 1 (total 51, 70% = 35.7)
  const totals = [1, 2, 3, 10, 20, 8, 4, 2, 1];
  const levels = totals.map((total, i) => [100 + i, total, 0]);
  const profile = volumeProfile([bar(0, 0, 0, levels)], 1, 0, MIN, MIN);
  assert.equal(profile.poc, 104);
  // from 20: below (10 + 3 = 13) beats above (8 + 4 = 12), so 33 is inside; then above (12) beats below (2 + 1 = 3): 45
  assert.equal(profile.valueLow, 102);
  assert.equal(profile.valueHigh, 107, "the upper edge of the highest row of the area (106 + 1)");
});

test("of equal rows the point of control is the one nearest the middle, a range with no volume has none", () => {
  const profile = volumeProfile([bar(0, 0, 0, [[100, 5, 0], [101, 1, 0], [102, 5, 0], [103, 1, 0], [104, 5, 0]])], 1, 0, MIN, MIN);
  assert.equal(profile.poc, 102);
  assert.deepEqual(volumeProfile([], 1, 0, MIN, MIN).rows, []);
  assert.equal(volumeProfile([bar(0, 1, 1, [[100, 1, 1]])], 0, 0, MIN, MIN).poc, null, "no bucket, no profile");
  assert.equal(volumeProfile([bar(0, 1, 1, [[100, 1, 1]])], 1, 5 * MIN, 6 * MIN, MIN).poc, null, "no bar in the range");
});

test("a bucket is a whole multiple of the tick that gives rows tall enough", () => {
  // 1.0 of price over 200 px at 10 px a row: 20 rows of 0.05
  assert.equal(chooseBucket({ tick: 0.01, lo: 99.5, hi: 100.5, heightPx: 200, minRowPx: 10 }), 0.05);
  // zoomed in so that the tick itself is tall enough
  assert.equal(chooseBucket({ tick: 0.01, lo: 100, hi: 100.1, heightPx: 200, minRowPx: 10 }), 0.01);
  assert.equal(chooseBucket({ tick: 0.01, lo: 100, hi: 100.4, heightPx: 200, minRowPx: 10 }), 0.02);
  assert.equal(chooseBucket({ tick: 1, lo: 60_000, hi: 64_000, heightPx: 200, minRowPx: 10 }), 200);
  assert.equal(chooseBucket({ tick: 0.5, lo: 0, hi: 100, heightPx: 100, minRowPx: 10 }), 10);
  // no range, no pane: the tick
  assert.equal(chooseBucket({ tick: 0.01, lo: 5, hi: 5, heightPx: 200, minRowPx: 10 }), 0.01);
  assert.equal(chooseBucket({ tick: 0, lo: 1, hi: 2, heightPx: 200, minRowPx: 10 }), 0);
  // always on the 1-2-5 ladder
  for (const range of [0.3, 0.7, 1.3, 4, 9, 33, 70, 123]) {
    const bucket = chooseBucket({ tick: 0.01, lo: 0, hi: range, heightPx: 180, minRowPx: 9 });
    const ticks = Math.round(bucket / 0.01);
    assert.ok([1, 2, 5].includes(Number(String(ticks).replace(/0+$/, "")) || 1), `${bucket} is not 1, 2 or 5 x a power of ten ticks`);
    assert.ok((range / bucket) * 9 <= 180 * 1.0001, `${range}: rows of ${bucket} are tall enough`);
  }
});

test("the book step has columns at least as wide as asked, never under a second, never too many", () => {
  assert.equal(chooseStep(2 * 3_600_000, 1_000), 29_000);
  assert.equal(chooseStep(60_000, 1_000), 1_000);
  assert.equal(chooseStep(10 * 3_600_000, 1_000, 4, 1_500), 144_000);
  assert.equal(chooseStep(10 * 3_600_000, 100_000, 4, 1_500), 24_000, "at most 1,500 columns");
  assert.equal(chooseStep(0, 100), 1_000);
});

test("heatmap: the dollars at a price by column, the average of the books in it, nothing where no book was recorded", () => {
  const books = [
    { t_ms: 1_000, bids: [[99.9, 10], [99.4, 20]], asks: [[100.1, 5]] },
    { t_ms: 2_000, bids: [[99.9, 30]], asks: [[100.1, 5]] },
    // a column with no book: 10 s .. 20 s
    { t_ms: 21_000, bids: [[99.9, 10]], asks: [] },
    // before the range
    { t_ms: -5_000, bids: [[99.9, 999]], asks: [] },
  ];
  const map = heatmap(books, 0, 10_000, 0.5);
  const at = (t, level, bid) => map.cells.find((c) => c.t === t && c.level === level && c.bid === bid);
  // two books in column 0: bid 99.9 -> bucket 99.5 holds 99.9 x 10 and 99.9 x 30, averaged
  near(at(0, 99.5, true).usd, (99.9 * 10 + 99.9 * 30) / 2, "average of two books");
  // 99.4 is in the bucket below; 100.1 is in the 100 bucket on the ask side; a price a book did not list counts as zero
  near(at(0, 99, true).usd, (99.4 * 20) / 2, "listed by one book of two");
  near(at(0, 100, false).usd, (100.1 * 5 + 100.1 * 5) / 2, "the ask side");
  assert.equal(at(10_000, 99.5, true), undefined, "no book in that column");
  near(at(20_000, 99.5, true).usd, 99.9 * 10, "the column after the hole");
  assert.ok(map.cells.every((cell) => cell.t >= 0), "a book before the range is not drawn");
  assert.ok(map.scale > 0);
  assert.equal(heatmap([], 0, 10_000, 0.5).scale, 0);
  assert.deepEqual(heatmap(books, 0, 0, 0.5).cells, []);
  assert.deepEqual(heatmap(books, 0, 10_000, 0).cells, []);
});

test("the shade of a heat cell grows with the dollars up to the scale", () => {
  assert.equal(heatShade(0, 100), 0);
  assert.equal(heatShade(25, 100), 0.5);
  assert.equal(heatShade(100, 100), 1);
  assert.equal(heatShade(900, 100), 1);
  assert.equal(heatShade(5, 0), 0);
});

test("the range to read has room either side, sits on the bars' grid and never holds more than a read can", () => {
  const range = flowWindow(10 * 3_600_000 + 30_000, 11 * 3_600_000 + 30_000, MIN);
  assert.equal(range.from % MIN, 0);
  assert.equal(range.to % MIN, 0);
  assert.ok(range.from <= 10 * 3_600_000 + 30_000 - 1_800_000 + MIN);
  assert.ok(range.to >= 11 * 3_600_000 + 30_000 + 1_800_000 - MIN);
  // a week of minutes: cut at the old end, so the newest bars are the ones kept
  const week = flowWindow(0, 7 * 86_400_000, MIN);
  assert.ok((week.to - week.from) / MIN < MAX_BARS);
  assert.ok(week.to >= 7 * 86_400_000);
});

test("the recording is read again for another market, bar, bucket or range, and for the live edge as it grows", () => {
  const now = 1_000_000_000;
  const loaded = { coin: "BTC", interval: MIN, bucket: 0.5, from: now - 3_600_000, to: now + MIN, at: now - 1_000 };
  const want = { coin: "BTC", interval: MIN, bucket: 0.5, from: now - 1_800_000, to: now };
  assert.equal(needsRead(null, want, now), true);
  assert.equal(needsRead(loaded, want, now), false, "held, and read a second ago");
  assert.equal(needsRead(loaded, { ...want, coin: "ETH" }, now), true);
  assert.equal(needsRead(loaded, { ...want, interval: 5 * MIN }, now), true);
  assert.equal(needsRead(loaded, { ...want, bucket: 1 }, now), true);
  assert.equal(needsRead(loaded, { ...want, from: now - 7_200_000 }, now), true, "panned past what was read");
  assert.equal(needsRead(loaded, { ...want, to: now + 5 * MIN }, now), true);
  assert.equal(needsRead(loaded, want, now + 10_000), true, "the live edge has grown");
  // a read of the past is not refreshed
  assert.equal(needsRead({ ...loaded, to: now - 3_600_000 + MIN, from: now - 7_200_000 }, { ...want, from: now - 7_000_000, to: now - 3_700_000 }, now + 60_000), false);
});

test("the reads are addressed with the market's coin escaped", () => {
  assert.equal(flowUrl("BTC", 1000.4, 2000.6, 60000, 0.5), "/api/record/flow?coin=BTC&from=1000&to=2001&interval=60000&bucket=0.5");
  assert.equal(flowUrl("xyz:NVDA", 1, 2, 60000, 0), "/api/record/flow?coin=xyz%3ANVDA&from=1&to=2&interval=60000&bucket=0");
  assert.equal(booksUrl("@107", 1, 2, 5000, 300), "/api/record/books?coin=%40107&from=1&to=2&step=5000&limit=300");
});

test("dropped records are named on the chart", () => {
  assert.equal(droppedNote(0), null);
  assert.equal(droppedNote(-1), null);
  assert.equal(droppedNote(1), "1 record dropped: holes in the flow");
  assert.equal(droppedNote(37), "37 records dropped: holes in the flow");
});

test("a size in coins stays short whatever the market", () => {
  assert.equal(sizeText(0), "0");
  assert.equal(sizeText(1_250_000), "1.3M");
  assert.equal(sizeText(12_400), "12K");
  assert.equal(sizeText(1_250), "1.3K");
  assert.equal(sizeText(123.4), "123");
  assert.equal(sizeText(12.34), "12.3");
  assert.equal(sizeText(1.234), "1.23");
  assert.equal(sizeText(0.1234), "0.12");
  assert.equal(sizeText(0.01234), "0.012");
  assert.equal(sizeText(0.001234), "0.0012");
  assert.equal(sizeText(-5.5), "5.50");
});
