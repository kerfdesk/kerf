import assert from "node:assert/strict";
import { test } from "node:test";
import { pocIndex, profileFromLevels, valueArea, volumeProfile } from "../src/flow.ts";
import { buyShare, coverageNote, frvpBucket, frvpInterval, frvpNeedsRead, frvpResult, rangeCoverage } from "../src/frvp.ts";

function near(actual, expected, what) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
}

test("the point of control: the row with the most volume, of equal rows the one nearest the middle", () => {
  assert.equal(pocIndex([]), -1);
  assert.equal(pocIndex([3, 9, 4]), 1);
  assert.equal(pocIndex([5, 9, 9, 5]), 1, "two equal rows the same way from the middle: the first");
  assert.equal(pocIndex([9, 1, 5, 9, 9]), 3, "the nearest to the middle of the five");
});

test("the value area: the dearer pair of rows either side is added until 70% of the volume is inside", () => {
  // 24 in all, 16.8 wanted: the point of control (10), then the two rows above (6 + 2) against the two below (3 + 1)
  assert.deepEqual(valueArea([1, 3, 10, 6, 2, 1, 1], 2), { low: 2, high: 4 });
  // the two rows below (6 + 5) are dearer than those above (2 + 1)
  assert.deepEqual(valueArea([5, 6, 10, 2, 1], 2), { low: 0, high: 2 });
  // a side with one row left adds that one; with none it loses
  assert.deepEqual(valueArea([4, 10, 3], 1), { low: 0, high: 1 });
  assert.deepEqual(valueArea([10, 3, 2], 0), { low: 0, high: 2 }, "with no row below, the pair above comes in whole");
  // the two pairs equal: the upper one
  assert.deepEqual(valueArea([2, 2, 10, 2, 2, 1], 2), { low: 2, high: 4 });
  // all of it
  assert.deepEqual(valueArea([1, 2, 3], 2, 1), { low: 0, high: 2 });
  assert.deepEqual(valueArea([7], 0), { low: 0, high: 0 });
});

test("a profile of price levels: buy and sell split, empty rows between, point of control and value area", () => {
  // two lines for the row at 10 are summed; the row at 11 traded nothing
  const profile = profileFromLevels(
    [
      [12, 4, 1],
      [10, 1, 2],
      [10, 0.5, 0.5],
    ],
    1,
  );
  assert.deepEqual(
    profile.rows.map((row) => [row.level, row.buy, row.sell, row.total]),
    [
      [10, 1.5, 2.5, 4],
      [11, 0, 0, 0],
      [12, 4, 1, 5],
    ],
  );
  near(profile.total, 9, "total");
  assert.equal(profile.maxTotal, 5);
  assert.equal(profile.poc, 12);
  // 6.3 wanted: the row at 12 holds 5; nothing above it, so the two below (0 + 4) come in
  assert.equal(profile.valueLow, 10);
  assert.equal(profile.valueHigh, 13);
  assert.equal(profileFromLevels([], 1).rows.length, 0);
  assert.equal(profileFromLevels([[1, 1, 1]], 0).rows.length, 0, "no bucket, no rows");
  assert.equal(profileFromLevels([[1, 0.2, 1]], 1).poc, 1);
});

test("the visible-range profile is the same profile of the bars that overlap the range", () => {
  const bar = (t_ms, levels) => ({ t_ms, buy: 0, sell: 0, buy_usd: 0, sell_usd: 0, trades: 1, levels });
  const bars = [
    bar(0, [[10, 1, 1]]),
    bar(60_000, [
      [10, 2, 0],
      [11, 0, 3],
    ]),
    bar(180_000, [[50, 9, 9]]),
  ];
  const seen = volumeProfile(bars, 1, 30_000, 119_999, 60_000);
  assert.deepEqual(
    seen,
    profileFromLevels(
      [
        [10, 1, 1],
        [10, 2, 0],
        [11, 0, 3],
      ],
      1,
    ),
    "the bar at 0 overlaps (it ends after 30 s), the bar at 180 s does not",
  );
});

test("the bucket of a range: its price span cut into about 60 rows on the tick grid", () => {
  near(frvpBucket(100, 106, 0.01), 0.1, "6 of price in 60 rows");
  near(frvpBucket(100, 100, 0.01), 0.01, "a range with no span is read at the tick");
  near(frvpBucket(100, 160, 0.01), 1, "60 of price");
  near(frvpBucket(0.001, 0.0016, 0.000001), 0.00001, "a small price keeps its own grid");
  assert.equal(frvpBucket(100, 106, 0), 0);
  // never finer than the tick
  assert.ok(frvpBucket(100, 100.05, 0.01) >= 0.01);
});

test("the width of a read's bars: the range in at most 60 bars of whole seconds", () => {
  assert.equal(frvpInterval(0, 3_600_000), 60_000);
  assert.equal(frvpInterval(0, 5_000), 1_000);
  assert.equal(frvpInterval(0, 3_601_000), 61_000);
});

test("the coverage of a range: the share the recording holds, the holes, and nothing counted that has not happened", () => {
  const spans = [
    [1000, 2000],
    [3000, 4000],
  ];
  const whole = rangeCoverage(spans, 0, 5000);
  assert.deepEqual(whole.gaps, [
    [0, 1000],
    [2000, 3000],
    [4000, 5000],
  ]);
  near(whole.pct, 40, "pct");
  assert.equal(coverageNote(whole), "recorded 40% of this range");
  // the core's clock cuts the range: the part after it is not a hole
  const live = rangeCoverage(spans, 0, 5000, 4500);
  assert.equal(live.to, 4500);
  near(live.pct, (2000 / 4500) * 100, "pct before now");
  assert.deepEqual(live.gaps[live.gaps.length - 1], [4000, 4500]);
  // fully covered: nothing to say
  const full = rangeCoverage([[0, 10_000]], 100, 9000);
  assert.equal(full.pct, 100);
  assert.equal(full.gaps.length, 0);
  assert.equal(coverageNote(full), null);
  // none at all
  const none = rangeCoverage([], 0, 1000);
  assert.equal(none.pct, 0);
  assert.equal(coverageNote(none), "recorded 0% of this range");
  // a sliver is never rounded up to nothing, nor a near-whole to 100
  assert.equal(coverageNote(rangeCoverage([[0, 20]], 0, 10_000)), "recorded under 1% of this range");
  assert.equal(coverageNote(rangeCoverage([[0, 9_990]], 0, 10_000)), "recorded 99% of this range");
  // a range that ends before it starts has no share to give
  assert.equal(rangeCoverage(spans, 5000, 5000).pct, 0);
  assert.equal(coverageNote(rangeCoverage(spans, 5000, 5000)), null);
});

test("what a read of a range gives: the profile of the whole range, its coverage and what was lost", () => {
  const answer = {
    coin: "HYPE",
    from_ms: 0,
    to_ms: 1000,
    interval_ms: 1000,
    bucket: 1,
    bars: [],
    profile: [
      [10, 1, 0],
      [11, 3, 3],
      [12, 0, 2],
    ],
    coverage: { intervals: [[0, 500]], first_ms: 0 },
    dropped: 2,
    truncated: false,
  };
  const result = frvpResult(answer, 0, 1000, 2000, 2000);
  near(result.profile.total, 9, "volume");
  assert.equal(result.profile.poc, 11);
  near(result.coverage.pct, 50, "half the range");
  assert.equal(result.dropped, 2);
  near(buyShare(result.profile), 4 / 9, "buying share");
  assert.equal(buyShare(profileFromLevels([], 1)), 0.5);
  // a read with no bucket gives no rows, never invented ones
  assert.equal(frvpResult({ ...answer, bucket: 0 }, 0, 1000, 2000, 2000).profile.rows.length, 0);
});

test("when a range is read again: a new bucket or market, a live end, or an answer that came before the range ended", () => {
  const want = { coin: "HYPE", interval: 60_000, bucket: 0.1, from: 0, to: 1_000_000 };
  const loaded = { ...want, at: 2_000_000 };
  assert.equal(frvpNeedsRead(null, want, 5_000_000), true);
  assert.equal(frvpNeedsRead(loaded, want, 5_000_000), false, "a range of the past, read after it ended, is read once");
  assert.equal(frvpNeedsRead(loaded, { ...want, bucket: 0.2 }, 5_000_000), true);
  assert.equal(frvpNeedsRead(loaded, { ...want, coin: "BTC" }, 5_000_000), true);
  // the end of the range is near now: refreshed every 10 s
  const running = { ...want, to: 2_000_000 };
  assert.equal(frvpNeedsRead({ ...running, at: 1_990_000 }, running, 1_995_000), false);
  assert.equal(frvpNeedsRead({ ...running, at: 1_990_000 }, running, 2_020_000), true);
  // read while the range was still running, and it has ended since: once more for the rest of it
  assert.equal(frvpNeedsRead({ ...want, at: 900_000 }, want, 5_000_000), true);
});
