import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSession, buildSessions, fineEnough, foldPeriods, IB_MS, letterOf, nakedPocs, SESSION_MS, TPO_PERIOD_MS } from "../src/tpo.ts";

const S = Date.UTC(2026, 10, 28);
const P = TPO_PERIOD_MS;
const period = (day, index, low, high) => ({ t: S + day * SESSION_MS + index * P, low, high });

function near(actual, expected, what) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
}

test("letters: A to Z, then a to z, then over again", () => {
  assert.equal(letterOf(0), "A");
  assert.equal(letterOf(25), "Z");
  assert.equal(letterOf(26), "a");
  assert.equal(letterOf(47), "v");
  assert.equal(letterOf(51), "z");
  assert.equal(letterOf(52), "A");
});

test("candles of 30 minutes or finer fold into periods; coarser ones cannot", () => {
  assert.equal(fineEnough(60_000), true);
  assert.equal(fineEnough(300_000), true);
  assert.equal(fineEnough(900_000), true);
  assert.equal(fineEnough(1_800_000), true);
  assert.equal(fineEnough(3_600_000), false, "an hour spans two periods");
  assert.equal(fineEnough(420_000), false, "7 minutes do not divide 30");
  assert.equal(fineEnough(0), false);
  const folded = foldPeriods([
    { t: S + 15 * 60_000, h: 12, l: 8 },
    { t: S, h: 10, l: 9 },
    { t: S + P + 60_000, h: 20, l: 15 },
    { t: S + 5 * 60_000, h: 9, l: 10 },
    { t: S, h: Number.NaN, l: 1 },
    { t: S + 2 * P, h: 5, l: 0 },
  ]);
  assert.deepEqual(folded, [
    { t: S, high: 12, low: 8 },
    { t: S + P, high: 20, low: 15 },
  ]);
  // the same period from two sources: the extremes of both
  assert.deepEqual(
    foldPeriods([
      { t: S, h: 10, l: 9 },
      { t: S + 60_000, h: 11, l: 9.5 },
      { t: S + 900_000, h: 10.5, l: 8.5 },
    ]),
    [{ t: S, high: 11, low: 8.5 }],
  );
});

test("a session: the letters on their rows, the point of control, the value area, the initial balance and the single prints", () => {
  const periods = [period(0, 0, 100.2, 102.7), period(0, 1, 101.5, 103.9), period(0, 2, 100.5, 102.1), period(0, 3, 102.0, 105.0)];
  const session = buildSession(periods, S, 1, S + SESSION_MS + 1);
  assert.ok(session);
  assert.deepEqual(
    session.rows.map((row) => [row.level, row.count]),
    [
      [100, 2],
      [101, 3],
      [102, 4],
      [103, 2],
      [104, 1],
      [105, 1],
    ],
  );
  assert.deepEqual(session.rows[2].periods, [0, 1, 2, 3], "the letters of the row of 102: A B C D");
  assert.deepEqual(session.rows[0].periods, [0, 2]);
  assert.equal(session.total, 13);
  assert.equal(session.pocRow, 2);
  near(session.poc, 102.5, "the middle of the point of control's row");
  // 9.1 of the 13 wanted: the 4 of the row of 102, then the two rows below (3 + 2) against the two above (2 + 1), then the two above
  assert.equal(session.valueLow, 100);
  assert.equal(session.valueHigh, 105);
  assert.deepEqual(session.ib, { high: 103.9, low: 100.2 }, "the first hour is the periods A and B");
  assert.deepEqual(session.singles, [{ from: 4, to: 5 }]);
  assert.equal(session.poorHigh, false, "one letter at the high");
  assert.equal(session.poorLow, true, "two letters at the low");
  assert.equal(session.high, 105);
  assert.equal(session.low, 100.2);
  assert.equal(session.late, false);
  assert.equal(session.complete, true);
  assert.equal(buildSession(periods, S, 1, S + 1000).complete, false, "the session is not over");
});

test("poor extremes: two letters or more on the top row, or the bottom one", () => {
  const poor = buildSession([period(0, 0, 10.1, 12.9), period(0, 1, 12.0, 12.95)], S, 1);
  assert.deepEqual(
    poor.rows.map((row) => row.count),
    [1, 1, 2],
  );
  assert.equal(poor.poorHigh, true);
  assert.equal(poor.poorLow, false);
  assert.deepEqual(poor.singles, [{ from: 0, to: 1 }]);
  // a single print in the middle, between rows with more letters (the price gapped up between 12.5 and 13)
  const gap = buildSession([period(0, 0, 10, 12.5), period(0, 1, 10, 11.5), period(0, 2, 13, 15.5), period(0, 3, 13.5, 15.5)], S, 1);
  assert.deepEqual(
    gap.rows.map((row) => row.count),
    [2, 2, 1, 2, 2, 2],
  );
  assert.deepEqual(gap.singles, [{ from: 2, to: 2 }]);
});

test("the point of control of equal rows is the one nearest the middle; the row's size is the bucket", () => {
  // five rows with one letter each: the middle one
  const flat = buildSession([period(0, 0, 110.2, 114.8)], S, 1);
  assert.equal(flat.pocRow, 2);
  near(flat.poc, 112.5, "poc");
  // a bucket of 2 on the same candles
  const coarse = buildSession([period(0, 0, 110.2, 114.8)], S, 2);
  assert.deepEqual(
    coarse.rows.map((row) => row.level),
    [110, 112, 114],
  );
  assert.equal(buildSession([], S, 1), null);
  assert.equal(buildSession([period(0, 0, 1, 2)], S, 0), null);
  assert.equal(buildSession([period(0, 0, 1, 100_000)], S, 1), null, "more rows than a session may have");
});

test("a session whose first period is missing is drawn late, with no initial balance", () => {
  const session = buildSession([period(0, 4, 100, 101.5), period(0, 5, 100.5, 102)], S, 1);
  assert.equal(session.late, true);
  assert.equal(session.ib, null);
  assert.deepEqual(
    session.periods.map((p) => p.t),
    [S + 4 * P, S + 5 * P],
  );
  // periods of other days are not in it
  const other = buildSession([period(0, 0, 100, 101), period(1, 0, 200, 201)], S, 1);
  assert.equal(other.high, 101);
});

test("the sessions of periods across days, oldest first", () => {
  const periods = [period(1, 0, 110, 114), period(0, 0, 100, 102), period(1, 1, 111, 113), period(2, 0, 111, 113)];
  const sessions = buildSessions(periods, 1, S + 2 * SESSION_MS + 10_000);
  assert.deepEqual(
    sessions.map((s) => s.start),
    [S, S + SESSION_MS, S + 2 * SESSION_MS],
  );
  assert.deepEqual(
    sessions.map((s) => s.complete),
    [true, true, false],
  );
  assert.deepEqual(buildSessions([], 1), []);
});

test("naked points of control: those of finished sessions no later period has traded through", () => {
  const day0 = [period(0, 0, 100.2, 102.7), period(0, 1, 101.5, 103.9), period(0, 2, 100.5, 102.1), period(0, 3, 102.0, 105.0)];
  const day1 = [period(1, 0, 110.2, 114.8)];
  const now = S + 2 * SESSION_MS + 10_000;
  // the third day trades through the second day's point of control (112.5) but not the first day's (102.5)
  let periods = [...day0, ...day1, period(2, 0, 111, 113)];
  let sessions = buildSessions(periods, 1, now);
  assert.deepEqual(
    nakedPocs(sessions, periods).map((poc) => [poc.start, poc.px]),
    [[S, 102.5]],
  );
  // the ray starts where its session ends
  assert.equal(nakedPocs(sessions, periods)[0].from, S + SESSION_MS);
  // the third day stays above both: both stay naked
  periods = [...day0, ...day1, period(2, 0, 113.2, 114)];
  sessions = buildSessions(periods, 1, now);
  assert.deepEqual(
    nakedPocs(sessions, periods).map((poc) => poc.px),
    [102.5, 112.5],
  );
  // a later period that reaches back to the first day's point of control takes it away
  periods = [...day0, ...day1, period(2, 0, 113.2, 114), period(2, 5, 101, 113.3)];
  sessions = buildSessions(periods, 1, now);
  assert.deepEqual(
    nakedPocs(sessions, periods).map((poc) => poc.px),
    [],
    "traded through: 101 to 113.3 covers both",
  );
  // the day in progress has no naked point of control, nor has a day that began before the data
  const late = [period(0, 6, 100, 101), ...day1];
  const sessionsLate = buildSessions(late, 1, S + SESSION_MS + 5_000);
  assert.deepEqual(nakedPocs(sessionsLate, late), [], "the first day is late, the second is still running");
  // the newest few only
  const many = [];
  for (let d = 0; d < 12; d++) many.push(period(d, 0, 100 + d * 10, 101 + d * 10));
  const sessionsMany = buildSessions(many, 1, S + 13 * SESSION_MS);
  assert.equal(nakedPocs(sessionsMany, many, 5).length, 5);
});

test("the initial balance is the first hour", () => {
  assert.equal(IB_MS, 2 * P);
});

// TPO from Hyperliquid's own 30m candles, asked for as soon as a chart is open

test("TPO asks for 30m candles of the market, about eight days of them, whatever the chart's own timeframe", async () => {
  const { TPO_BARS, TPO_BAR_INTERVAL, TPO_SOURCE_NOTE, tpoBarsRequest } = await import("../src/tpo.ts");
  assert.equal(TPO_BAR_INTERVAL, "30m");
  assert.deepEqual(tpoBarsRequest("HYPE"), { coin: "HYPE", interval: "30m", bars: 400 });
  assert.equal(TPO_BARS * TPO_PERIOD_MS, 400 * 1_800_000);
  assert.ok((TPO_BARS * TPO_PERIOD_MS) / SESSION_MS > 8, "enough days for the naked points of control of the sessions before");
  assert.equal(TPO_SOURCE_NOTE, "TPO from Hyperliquid's 30m candles");
});

test("the periods of the answer are the profile at once: no folding of a finer candle is needed, and an own candle adds to the period it is in", async () => {
  const { periodsFrom } = await import("../src/tpo.ts");
  const answer = { time: [S, S + P, S + 2 * P, S + 3 * P], high: [10, 12, null, 9], low: [8, 9, 5, 7] };
  assert.deepEqual(periodsFrom(answer, []), [
    { t: S, high: 10, low: 8 },
    { t: S + P, high: 12, low: 9 },
    { t: S + 3 * P, high: 9, low: 7 },
  ]);
  // the chart's own candles of the period in progress widen it, and add the periods the answer lacks
  const merged = periodsFrom(answer, [
    { t: S + P + 60_000, h: 13, l: 10 },
    { t: S + 4 * P, h: 20, l: 18 },
  ]);
  assert.deepEqual(merged, [
    { t: S, high: 10, low: 8 },
    { t: S + P, high: 13, low: 9 },
    { t: S + 3 * P, high: 9, low: 7 },
    { t: S + 4 * P, high: 20, low: 18 },
  ]);
  // no answer yet: only what the chart has; a column the core did not send is not an error
  assert.deepEqual(periodsFrom(null, [{ t: S, h: 2, l: 1 }]), [{ t: S, high: 2, low: 1 }]);
  assert.deepEqual(periodsFrom({ time: [S] }, []), []);
  // a whole session built from 48 bars is a profile
  const day = { time: Array.from({ length: 48 }, (_, i) => S + i * P), high: Array.from({ length: 48 }, (_, i) => 100 + (i % 7)), low: Array.from({ length: 48 }, (_, i) => 99 + (i % 7)) };
  const sessions = buildSessions(periodsFrom(day, []), 1, 0);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].periods.length, 48);
  assert.equal(sessions[0].late, false);
  assert.ok(sessions[0].ib);
});

test("what the chart's note says: the source, what it waits for, why there is nothing", async () => {
  const { tpoNoteText } = await import("../src/tpo.ts");
  assert.equal(tpoNoteText({ error: null, reading: true, answered: false, periods: 0 }), "TPO: reading Hyperliquid's 30m candles...");
  assert.equal(tpoNoteText({ error: null, reading: false, answered: true, periods: 96 }), "TPO from Hyperliquid's 30m candles");
  assert.equal(tpoNoteText({ error: null, reading: false, answered: true, periods: 0 }), "TPO has no candles to build from");
  assert.equal(tpoNoteText({ error: "unknown market ZZZ", reading: false, answered: false, periods: 0 }), "TPO: unknown market ZZZ");
  // the answer failed but the chart's own candles make periods: said so, not passed off as Hyperliquid's
  assert.equal(tpoNoteText({ error: "timed out", reading: false, answered: false, periods: 12 }), "TPO from this chart's candles: Hyperliquid's 30m candles could not be read (timed out)");
  assert.equal(tpoNoteText({ error: null, reading: true, answered: false, periods: 12 }), "TPO from this chart's candles while Hyperliquid's 30m candles are read");
});

test("the sessions of the last 400 half-hour bars, with the clock at every half hour of the UTC day and just either side of midnight", () => {
  // The desk reads 400 thirty-minute bars that end in the bar the clock is in, so where the first of them falls in a day follows the time of day:
  // 07:30-07:59 UTC puts it on a midnight (the first day is whole), 07:00-07:29 leaves the first day one period long, any other hour leaves it late.
  const DAY = SESSION_MS;
  const clocks = [];
  for (let slot = 0; slot < 48; slot += 1) clocks.push(S + slot * P, S + slot * P + P - 1);
  clocks.push(S + DAY - 1, S + DAY, S + DAY + 1);
  for (const now of clocks) {
    const last = Math.floor(now / P) * P;
    const periods = Array.from({ length: 400 }, (_, i) => ({ t: last - (399 - i) * P, low: 100 + (i % 7), high: 102 + (i % 7) }));
    const sessions = buildSessions(periods, 1, now);
    const at = new Date(now).toISOString();
    assert.equal(
      sessions.reduce((sum, session) => sum + session.periods.length, 0),
      400,
      `${at}: every bar is in a session`,
    );
    const first = sessions[0];
    const startsAtMidnight = periods[0].t % DAY === 0;
    assert.equal(first.late, !startsAtMidnight, `${at}: the first day is late unless the bars begin at its midnight`);
    assert.equal(first.ib === null, first.late, `${at}: only a whole first day has an initial balance`);
    assert.equal(first.periods.length, startsAtMidnight ? 48 : (DAY - (periods[0].t % DAY)) / P, `${at}: the first day's periods`);
    assert.equal(sessions[sessions.length - 1].complete, false, `${at}: the day the clock is in is not over`);
    assert.equal(sessions[sessions.length - 1].start, Math.floor(now / DAY) * DAY, `${at}: the last session is the UTC day of the clock`);
    assert.ok(
      sessions.slice(0, -1).every((session) => session.complete),
      `${at}: the days before it are over`,
    );
    // a late day is never a naked point of control, a whole one that nothing has traded through again may be
    assert.equal(
      nakedPocs(sessions, periods).some((poc) => poc.start === first.start && first.late),
      false,
      `${at}: a late first day has no naked point of control`,
    );
  }
});
