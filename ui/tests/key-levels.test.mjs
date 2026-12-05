// Auto Key Levels: the previous UTC day's high and low, the sessions' ranges, and POC / VAH / VAL of the candles on show.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY_MS, HOUR_MS, SESSIONS, barsBetween, dayStart, keyLevels, previousDay, rangeOf, sessionRanges, visibleProfile } from "../src/keyLevels.ts";

// 2026-12-02 00:00 UTC
const TODAY = Date.UTC(2026, 11, 2);
const YESTERDAY = TODAY - DAY_MS;

/** an hour bar at an hour of a day, its range around a price that follows the hour */
const bar = (day, hour, over = {}) => ({ t: day + hour * HOUR_MS, h: 100 + hour, l: 90 + hour, v: 10, ...over });
const hours = (day, from, to) => Array.from({ length: to - from }, (_, i) => bar(day, from + i));

test("the UTC day starts at midnight UTC", () => {
  assert.equal(dayStart(TODAY + 13 * HOUR_MS + 5), TODAY);
  assert.equal(dayStart(TODAY), TODAY);
  assert.equal(dayStart(TODAY - 1), YESTERDAY);
});

test("the range of the bars that open in a span: the highest high and the lowest low", () => {
  const bars = hours(YESTERDAY, 0, 24);
  const range = rangeOf(bars, YESTERDAY, TODAY);
  assert.equal(range.hi, 123);
  assert.equal(range.lo, 90);
  assert.equal(range.bars, 24);
  assert.equal(rangeOf(bars, TODAY, TODAY + DAY_MS), null);
  // a bar that opens at the end of the span belongs to the next one
  assert.equal(rangeOf([bar(YESTERDAY, 23)], YESTERDAY, YESTERDAY + 23 * HOUR_MS), null);
});

test("PDH and PDL are the previous UTC day's extremes, not today's", () => {
  const bars = [...hours(YESTERDAY, 0, 24), ...hours(TODAY, 0, 6).map((b) => ({ ...b, h: 999, l: 1 }))];
  const day = previousDay(bars, TODAY + 6 * HOUR_MS);
  assert.deepEqual([day.pdh, day.pdl, day.day, day.complete], [123, 90, YESTERDAY, true]);
  assert.equal(previousDay(hours(TODAY, 0, 6), TODAY + 6 * HOUR_MS), null);
});

test("a day the bars only partly cover is said to be partial", () => {
  const partial = previousDay(hours(YESTERDAY, 14, 24), TODAY + 3 * HOUR_MS);
  assert.equal(partial.complete, false);
  assert.equal(partial.pdl, 104);
  const early = previousDay(hours(YESTERDAY, 0, 10), TODAY + 3 * HOUR_MS);
  assert.equal(early.complete, false);
});

test("the sessions: Asia 0-8, London 8-16, New York 13-21 UTC, today's and yesterday's, only those that have begun", () => {
  assert.deepEqual(SESSIONS.map((s) => [s.id, s.from, s.to]), [["asia", 0, 8], ["london", 8, 16], ["ny", 13, 21]]);
  const bars = [...hours(YESTERDAY, 0, 24), ...hours(TODAY, 0, 10)];
  const now = TODAY + 10 * HOUR_MS + 30 * 60_000;
  const ranges = sessionRanges(bars, now);
  assert.deepEqual(ranges.map((r) => `${r.id}${r.t0 === TODAY + 8 * HOUR_MS || r.t0 === TODAY ? "*" : ""}`), ["asia", "london", "ny", "asia*", "london*"]);
  const asia = ranges.find((r) => r.id === "asia" && r.t0 === TODAY);
  assert.deepEqual([asia.lo, asia.hi, asia.live], [90, 107, false]);
  const london = ranges.find((r) => r.id === "london" && r.t0 === TODAY + 8 * HOUR_MS);
  assert.equal(london.live, true, "London is under way at 10:30");
  assert.equal(london.hi, 109, "the range is of the bars it has so far");
  assert.ok(!ranges.some((r) => r.id === "ny" && r.t0 === TODAY), "New York has not begun today");
  // the two overlap: London and New York share 13:00 to 16:00 of a day
  const ny = ranges.find((r) => r.id === "ny");
  assert.equal(ny.t0, YESTERDAY + 13 * HOUR_MS);
  assert.equal(ny.lo, 103);
  assert.equal(ny.hi, 120);
});

test("the profile: the point of control is the busiest row, the value area holds 70% around it", () => {
  const bars = [
    { t: 0, h: 101, l: 100, v: 100 },
    { t: 1, h: 102, l: 101, v: 100 },
    { t: 2, h: 106, l: 104, v: 500 },
    { t: 3, h: 107, l: 105, v: 400 },
    { t: 4, h: 110, l: 109, v: 20 },
  ];
  const profile = visibleProfile(bars, 22);
  assert.ok(profile.poc > 104 && profile.poc < 107, `the POC is in the busy part (${profile.poc})`);
  assert.ok(profile.val <= profile.poc && profile.vah >= profile.poc);
  assert.ok(profile.share >= 0.7);
  assert.ok(profile.val > 101, "the thin tails are outside the value area");
  assert.ok(profile.vah < 110);
  assert.equal(profile.rows, 22);
});

test("candles without volume make a profile of time, one candle is one unit", () => {
  const profile = visibleProfile([{ t: 0, h: 102, l: 100 }, { t: 1, h: 103, l: 101 }, { t: 2, h: 102.5, l: 101.5 }], 16);
  assert.ok(profile.poc >= 101 && profile.poc <= 102.5);
});

test("no profile from flat, empty or broken candles", () => {
  assert.equal(visibleProfile([], 20), null);
  assert.equal(visibleProfile([{ t: 0, h: 100, l: 100, v: 5 }], 20), null);
  assert.equal(visibleProfile([{ t: 0, h: NaN, l: 1, v: 5 }, { t: 1, h: 0, l: 0, v: 5 }], 20), null);
});

test("the candles on show are those that open in the visible range", () => {
  const bars = [{ t: 1, h: 1, l: 1 }, { t: 5, h: 1, l: 1 }, { t: 9, h: 1, l: 1 }];
  assert.deepEqual(barsBetween(bars, 2, 9).map((b) => b.t), [5, 9]);
});

test("the whole set: the hour bars give the days, the chart's candles the hour in progress and the profile", () => {
  const hourBars = [...hours(YESTERDAY, 0, 24), ...hours(TODAY, 0, 9)];
  const now = TODAY + 9 * HOUR_MS + 40 * 60_000;
  const candles = Array.from({ length: 40 }, (_, i) => ({ t: TODAY + 9 * HOUR_MS + i * 60_000, h: 150 + (i % 5), l: 140, v: 3 }));
  const set = keyLevels({ hourBars, candles, candleMs: 60_000, now, visible: [candles[0].t, candles[39].t] });
  assert.equal(set.day.pdh, 123);
  const london = set.sessions.find((s) => s.id === "london" && s.live);
  assert.equal(london.hi, 154, "the minute candles extend London's range");
  assert.ok(set.profile.poc >= 140);
  assert.deepEqual(set.notes, []);
  // a 4h chart's candles are too coarse to join the hour bars
  const coarse = keyLevels({ hourBars, candles: [{ t: TODAY + 8 * HOUR_MS, h: 999, l: 1, v: 1 }], candleMs: 4 * HOUR_MS, now, visible: null });
  assert.ok(coarse.sessions.every((s) => s.hi < 999));
});

test("a part that cannot be made is said, in one line each", () => {
  const set = keyLevels({ hourBars: [], candles: [{ t: TODAY, h: 101, l: 100, v: 1 }, { t: TODAY + 60_000, h: 101.2, l: 100.1, v: 1 }], candleMs: 60_000, now: TODAY + 120_000, visible: null, error: "route not found" });
  assert.equal(set.day, null);
  assert.ok(set.notes.some((n) => /hour bars could not be read \(route not found\)/.test(n)));
  assert.ok(set.notes.some((n) => /no bars for the previous UTC day/.test(n)));
  const reading = keyLevels({ hourBars: [], candles: [], candleMs: 60_000, now: TODAY, visible: null, reading: true });
  assert.ok(reading.notes.some((n) => /reading the hour bars/.test(n)));
  assert.ok(reading.notes.some((n) => /POC/.test(n)));
});
