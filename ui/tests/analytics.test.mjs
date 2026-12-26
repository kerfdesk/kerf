// The ANALYTICS tab's logic (src/analytics.ts): the month grid of the calendar with its UTC edges,
// the geometry of the equity curve and the mark of its deepest fall, the metric rows with their
// definitions, and the stats card. Pure functions: no DOM, no React.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ANALYTICS_RANGES,
  CARD_HEIGHT,
  CARD_WIDTH,
  analyticsCsvUrl,
  analyticsMoney,
  analyticsUrl,
  axisMoney,
  axisTime,
  cardData,
  cardOps,
  cardText,
  cellNet,
  clampMonth,
  curveGeometry,
  dayLines,
  dayScale,
  dayShade,
  OUTSIDE_TINT,
  dayText,
  drawdownMark,
  drawdownMoney,
  metricRows,
  monthBounds,
  monthGrid,
  monthIndex,
  monthLabel,
  monthOfMs,
  monthTotal,
  nearestPoint,
  niceTicks,
  plainMoney,
  rangeTitle,
  shiftMonth,
  shortDate,
  spanText,
  toneOf,
  utcDate,
  utcStamp,
  valueAt,
} from "../src/analytics.ts";

// the times of the page follow the clock of the computer (src/deskTime.ts): this file reads them on one that keeps UTC
process.env.TZ = "UTC";

const DAY = 86_400_000;
const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const day = (date, net, extra = {}) => ({ date, start_ms: Date.parse(`${date}T00:00:00Z`), net_usd: net, realized_usd: net + 0.2, fees_usd: 0.2, funding_usd: 0, fills: 2, closing_fills: 1, volume_usd: 1000, ...extra });

const metrics = (extra = {}) => ({
  net_usd: -0.5,
  realized_usd: -0.5,
  fees_usd: 0.29,
  funding_usd: 0.25,
  volume_usd: 500,
  maker_pct: 40,
  fills: 5,
  closing_fills: 3,
  wins: 1,
  losses: 2,
  win_rate_pct: 100 / 3,
  profit_factor: 2.95 / 3.65,
  avg_win_usd: 2.95,
  avg_loss_usd: -1.84,
  expectancy_usd: -0.7 / 3,
  largest_win_usd: 2.95,
  largest_loss_usd: -2.6,
  max_drawdown_usd: 3.65,
  max_drawdown_from_ms: 2_000,
  max_drawdown_to_ms: 5_000,
  best_day: day("2026-11-28", 1.85),
  worst_day: day("2026-11-29", -2.35),
  active_days: 2,
  winning_days: 1,
  sharpe_active_days: -3.12,
  ...extra,
});

const answer = (extra = {}) => ({
  range: "7d",
  from_ms: Date.parse("2026-11-22T00:00:00Z"),
  to_ms: Date.parse("2026-11-29T12:30:00Z"),
  curve: [
    [Date.parse("2026-11-28T10:00:00Z"), -0.05],
    [Date.parse("2026-11-28T11:00:00Z"), 2.9],
    [Date.parse("2026-11-29T09:00:00Z"), -0.75],
    [Date.parse("2026-11-29T10:00:00Z"), -0.5],
  ],
  days: [day("2026-11-28", 1.85), day("2026-11-29", -2.35)],
  metrics: metrics(),
  skipped_lines: 0,
  network: "mainnet",
  account: null,
  mode: "paper",
  ...extra,
});

test("the ranges are asked for by name (today with the hour the day starts at) and the calendar has its own CSV", () => {
  assert.deepEqual(ANALYTICS_RANGES, ["session", "today", "7d", "30d", "all"]);
  assert.equal(analyticsUrl("today", 3), "/api/analytics?range=today&start_h=3");
  assert.equal(analyticsUrl("7d", 3), "/api/analytics?range=7d");
  assert.deepEqual(ANALYTICS_RANGES.map((range) => analyticsUrl(range)), ["/api/analytics?range=session", "/api/analytics?range=today", "/api/analytics?range=7d", "/api/analytics?range=30d", "/api/analytics?range=all"]);
  assert.deepEqual(ANALYTICS_RANGES.map((range) => analyticsCsvUrl(range)), ["/api/analytics.csv?range=session", "/api/analytics.csv?range=today", "/api/analytics.csv?range=7d", "/api/analytics.csv?range=30d", "/api/analytics.csv?range=all"]);
  assert.deepEqual(ANALYTICS_RANGES.map(rangeTitle), ["This session", "Today", "Last 7 days", "Last 30 days", "All time"]);
});

test("money: signed, cents from a cent up and four decimals under it, a dash for what the core could not compute", () => {
  assert.equal(analyticsMoney(-0.0024), "-$0.0024");
  assert.equal(analyticsMoney(12.34), "+$12.34");
  assert.equal(analyticsMoney(1234.5), "+$1,234.50");
  assert.equal(analyticsMoney(0), "$0.00");
  assert.equal(analyticsMoney(null), "—");
  assert.equal(analyticsMoney(undefined), "—");
  assert.equal(analyticsMoney(NaN), "—");
  assert.equal(plainMoney(0.0312), "$0.03");
  assert.equal(plainMoney(0.0042), "$0.0042");
  assert.equal(analyticsMoney(-0.3198), "-$0.32");
  assert.equal(plainMoney(7252.489), "$7,252.49");
  assert.equal(plainMoney(12_345.6), "$12,346");
  assert.equal(plainMoney(null), "—");
  // a fall is a loss whichever sign the core uses
  assert.equal(drawdownMoney(3.65), "-$3.65");
  assert.equal(drawdownMoney(-3.65), "-$3.65");
  assert.equal(drawdownMoney(0), "$0.00");
  assert.equal(drawdownMoney(0.5), "-$0.50");
  assert.equal(drawdownMoney(null), "—");
});

test("tone: green, red, and neither for a value that shows as zero or is missing", () => {
  assert.equal(toneOf(1.5), "pos");
  assert.equal(toneOf(-0.01), "neg");
  assert.equal(toneOf(0), "flat");
  assert.equal(toneOf(0.00001), "flat");
  assert.equal(toneOf(null), "none");
  assert.equal(toneOf(Infinity), "none");
});

test("dates are UTC: a day, a stamp and the short form of a date", () => {
  assert.equal(utcDate(Date.parse("2026-11-29T23:59:59.999Z")), "2026-11-29");
  assert.equal(utcDate(Date.parse("2026-11-30T00:00:00.000Z")), "2026-11-30");
  assert.equal(utcStamp(Date.parse("2026-11-29T01:05:59Z")), "2026-11-29 01:05 UTC");
  assert.equal(shortDate("2026-11-28"), "Nov 28");
  assert.equal(shortDate("2027-01-05"), "Jan 5");
  assert.equal(shortDate("garbage"), "garbage");
});

test("months: a time belongs to its UTC month, and a month moves across the year", () => {
  assert.deepEqual(monthOfMs(Date.UTC(2026, 10, 30, 23, 59, 59, 999)), { year: 2026, month: 10 });
  assert.deepEqual(monthOfMs(Date.UTC(2026, 11, 1, 0, 0, 0, 0)), { year: 2026, month: 11 });
  assert.deepEqual(monthOfMs(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), { year: 2026, month: 11 });
  assert.deepEqual(monthOfMs(Date.UTC(2027, 0, 1)), { year: 2027, month: 0 });
  assert.deepEqual(shiftMonth({ year: 2026, month: 11 }, 1), { year: 2027, month: 0 });
  assert.deepEqual(shiftMonth({ year: 2026, month: 0 }, -1), { year: 2025, month: 11 });
  assert.deepEqual(shiftMonth({ year: 2026, month: 10 }, 25), { year: 2028, month: 11 });
  assert.deepEqual(shiftMonth({ year: 2026, month: 10 }, -23), { year: 2024, month: 11 });
  assert.equal(monthIndex({ year: 2026, month: 10 }) + 1, monthIndex({ year: 2026, month: 11 }));
  assert.equal(monthLabel({ year: 2026, month: 10 }), "November 2026");
});

test("the grid of a month: six weeks, Monday first, the neighbouring days dimmed", () => {
  // 2026-11-01 is a Sunday: six days of October come first
  const november = monthGrid({ year: 2026, month: 10 }, []);
  assert.equal(november.length, 6);
  assert.ok(november.every((week) => week.length === 7));
  assert.equal(november[0][0].date, "2026-10-26");
  assert.equal(november[0][0].inMonth, false);
  assert.equal(november[0][5].date, "2026-10-31");
  assert.equal(november[0][6].date, "2026-11-01");
  assert.equal(november[0][6].inMonth, true);
  assert.equal(november[5][0].date, "2026-11-30");
  assert.equal(november[5][0].inMonth, true);
  assert.equal(november[5][1].date, "2026-12-01");
  assert.equal(november[5][1].inMonth, false);
  assert.equal(november.flat().filter((cell) => cell.inMonth).length, 30);
  // every cell is the next day of the one before it
  const flat = november.flat();
  for (let i = 1; i < flat.length; i += 1) assert.equal(Date.parse(flat[i].date) - Date.parse(flat[i - 1].date), DAY, flat[i].date);
  // Saturday and Sunday
  assert.deepEqual(november[1].map((cell) => cell.weekend), [false, false, false, false, false, true, true]);
});

test("the grid: a month that starts on a Monday has no days before it, February has its leap day", () => {
  // 2027-02-01 is a Monday and the month has 28 days
  const february = monthGrid({ year: 2027, month: 1 }, []);
  assert.equal(february[0][0].date, "2027-02-01");
  assert.equal(february[0][0].inMonth, true);
  assert.equal(february[3][6].date, "2027-02-28");
  assert.equal(february[4][0].date, "2027-03-01");
  assert.equal(february[4][0].inMonth, false);
  assert.equal(february.flat().filter((cell) => cell.inMonth).length, 28);
  // 2028 is a leap year; 2028-02-01 is a Tuesday
  const leap = monthGrid({ year: 2028, month: 1 }, []);
  assert.equal(leap[0][0].date, "2028-01-31");
  assert.equal(leap[0][1].date, "2028-02-01");
  const last = leap.flat().find((cell) => cell.date === "2028-02-29");
  assert.equal(last.inMonth, true);
  assert.equal(leap.flat().filter((cell) => cell.inMonth).length, 29);
  // January 2027 begins on a Friday: the grid starts in December
  const january = monthGrid({ year: 2027, month: 0 }, []);
  assert.equal(january[0][0].date, "2026-12-28");
  assert.equal(january[0][4].date, "2027-01-01");
  assert.equal(january[0][4].inMonth, true);
});

test("the grid: a day's numbers sit on the cell of its UTC date, also in a neighbouring month's week", () => {
  const days = [
    day("2026-10-31", 3),
    day("2026-11-30", -4),
    day("2026-12-01", 5),
    // the last millisecond of November and the first of December are different days
    day("2026-11-15", 1),
  ];
  const grid = monthGrid({ year: 2026, month: 10 }, days).flat();
  const at = (date) => grid.find((cell) => cell.date === date);
  assert.equal(at("2026-11-30").data.net_usd, -4);
  assert.equal(at("2026-11-15").data.net_usd, 1);
  assert.equal(at("2026-10-31").data.net_usd, 3);
  assert.equal(at("2026-10-31").inMonth, false);
  assert.equal(at("2026-12-01").data.net_usd, 5);
  assert.equal(at("2026-11-02").data, null);
  const december = monthGrid({ year: 2026, month: 11 }, days).flat();
  assert.equal(december.find((cell) => cell.date === "2026-12-01").inMonth, true);
  assert.equal(december.find((cell) => cell.date === "2026-11-30").inMonth, false);
});

test("the months the calendar can show: from the first active day to the one of the range's end", () => {
  const range = { days: [day("2026-10-30", 1), day("2026-11-02", 2), day("2026-11-03", -1)], to_ms: Date.parse("2026-11-29T00:00:00Z") };
  const bounds = monthBounds(range);
  assert.deepEqual(bounds, { first: { year: 2026, month: 9 }, last: { year: 2026, month: 10 } });
  assert.deepEqual(clampMonth({ year: 2026, month: 5 }, bounds), bounds.first);
  assert.deepEqual(clampMonth({ year: 2027, month: 0 }, bounds), bounds.last);
  assert.deepEqual(clampMonth({ year: 2026, month: 10 }, bounds), bounds.last);
  // no day: the month of now, both ways
  const none = monthBounds({ days: [], to_ms: Date.parse("2026-12-31T23:59:59Z") });
  assert.deepEqual(none, { first: { year: 2026, month: 11 }, last: { year: 2026, month: 11 } });
  // the range ends before its last active day (a clock behind): that day's month is still reachable
  assert.deepEqual(monthBounds({ days: [day("2027-01-02", 1)], to_ms: Date.parse("2026-12-31T00:00:00Z") }).last, { year: 2027, month: 0 });
});

test("a month's total counts only the days of that month", () => {
  const days = [day("2026-10-31", 3), day("2026-11-02", 2.5), day("2026-11-03", -1), day("2026-12-01", 9)];
  assert.deepEqual(monthTotal({ year: 2026, month: 10 }, days), { net: 1.5, active: 2 });
  assert.deepEqual(monthTotal({ year: 2026, month: 9 }, days), { net: 3, active: 1 });
  assert.deepEqual(monthTotal({ year: 2026, month: 5 }, days), { net: 0, active: 0 });
});

test("the colour of a day: sign by the net, strength by its share of the largest day", () => {
  assert.equal(dayScale([]), 1);
  assert.equal(dayScale([day("2026-11-01", -5), day("2026-11-02", 2)]), 5);
  // v1.2.3: 0.14 to 0.26, the strongest tint the day's figure still reads on (4.5:1)
  assert.deepEqual(dayShade(5, 5), { tone: "pos", alpha: 0.26 });
  assert.deepEqual(dayShade(-2.5, 5), { tone: "neg", alpha: 0.2 });
  assert.deepEqual(dayShade(0, 5), { tone: "flat", alpha: 0.14 });
  // a day larger than the scale does not go past the strongest fill
  assert.equal(dayShade(50, 5).alpha, 0.26);
  assert.ok(dayShade(0.5, 5).alpha < dayShade(4, 5).alpha);
});

test("a day of a neighbouring month keeps a weaker tint of its own colour and size; the cell is never faded (a faded number was 1.9:1, v1.2.3 audit)", () => {
  assert.equal(OUTSIDE_TINT, 0.4);
  assert.deepEqual(dayShade(5, 5, false), { tone: "pos", alpha: 0.104 });
  assert.deepEqual(dayShade(-2.5, 5, false), { tone: "neg", alpha: 0.08 });
  assert.deepEqual(dayShade(0, 5, false), { tone: "flat", alpha: 0.056 });
  // this month's day is as before
  assert.deepEqual(dayShade(5, 5, true), dayShade(5, 5));
  // the strongest tint of a neighbour is under what the contrast table (src/theme/contrast.ts "calendar-day") holds the dim grey to
  assert.ok(dayShade(5, 5, false).alpha <= 0.11, "the weakest tint the table measures the dim grey on");
  assert.ok(dayShade(0, 5, false).alpha <= 0.06);
  // and the component says so in its source: no opacity on the cell, the number's ink is a token step
  const source = readFileSync(path.join(UI, "src/components/AnalyticsView.tsx"), "utf8");
  const calendar = source.slice(source.indexOf("function PnlCalendar"), source.indexOf("// toolbar"));
  assert.ok(!/opacity-\d+/.test(calendar.slice(calendar.indexOf("data-day="))), "no opacity class on a day cell: a faded cell is a faded number");
  assert.match(calendar, /const numberInk = data \? \(here \? "text-fg-strong" : "text-fg-dim"\) : here \? "text-fg-dim" : "text-fg-faint";/);
});

test("a cell's net fits five characters", () => {
  assert.equal(cellNet(12.5), "+12.5");
  assert.equal(cellNet(-1234), "-1.2K");
  assert.equal(cellNet(15_000), "+15K");
  assert.equal(cellNet(150.4), "+150");
  assert.equal(cellNet(5.234), "+5.23");
  // a sixth character pushed the minus under the cell's border: on the real desk a day of -$0.09 read "0.090" (24.12)
  assert.equal(cellNet(-0.09), "-0.09");
  assert.equal(cellNet(-0.0123), "-0.01");
  assert.equal(cellNet(0.003), "0");
  assert.equal(cellNet(0.0001), "0");
  assert.equal(cellNet(-99.96), "-100", "rounded up into the next step");
  assert.equal(cellNet(-999.7), "-1.0K");
  assert.equal(cellNet(-1_234_567), "-1.2M");
  for (const abs of [0.005, 0.0123, 0.09, 0.0996, 0.5, 9.99, 9.996, 99.9, 99.96, 999, 999.7, 9949, 9999, 12_345, 999_400, 999_600, 1_234_567, 99_000_000])
    for (const value of [abs, -abs]) {
      assert.ok(cellNet(value).length <= 5, `${value} -> ${cellNet(value)}`);
      assert.equal(cellNet(value)[0], value < 0 ? "-" : "+", `${value} -> ${cellNet(value)}`);
    }
});

test("the numbers of a day under the pointer", () => {
  const lines = dayLines(day("2026-11-28", 1.85, { realized_usd: 2.1, fees_usd: 0.25, funding_usd: 0, fills: 3, closing_fills: 2, volume_usd: 4500 }));
  assert.deepEqual(
    lines.map((line) => [line.label, line.value]),
    [
      ["Net P&L", "+$1.85"],
      ["Realized", "+$2.10"],
      ["Fees", "$0.25"],
      ["Funding", "$0.00"],
      ["Fills", "3 (2 closing)"],
      ["Volume", "$4,500.00"],
    ],
  );
  assert.equal(lines[0].tone, "pos");
  assert.equal(dayText(day("2026-11-28", -2, { fills: 1 })), "2026-11-28 UTC: net -$2.00, 1 fill");
});

const FRAME = { width: 400, height: 200, left: 40, right: 10, top: 10, bottom: 20 };

test("the curve starts at zero at its first record, runs through the points and stays flat to the end of the range", () => {
  const curve = [
    [600_000, 5],
    [1_200_000, -3],
    [1_800_000, 8],
  ];
  const g = curveGeometry(curve, 2_400_000, FRAME);
  assert.deepEqual(
    g.points.map((p) => [p.t, p.v]),
    [
      [600_000, 0],
      [600_000, 5],
      [1_200_000, -3],
      [1_800_000, 8],
      [2_400_000, 8],
    ],
  );
  assert.equal(g.t0, 600_000);
  assert.equal(g.t1, 2_400_000);
  assert.equal(g.points[0].x, 40);
  assert.equal(g.points[4].x, 390);
  assert.equal(g.points[3].y, g.points[4].y);
  // higher value, higher on the screen (smaller y); zero in between, inside the frame
  assert.ok(g.y(8) < g.y(5) && g.y(5) < g.zeroY && g.zeroY < g.y(-3));
  assert.ok(g.y(8) >= FRAME.top && g.y(-3) <= FRAME.height - FRAME.bottom);
  assert.equal(g.zeroY, g.y(0));
  assert.ok(g.line.startsWith("M40 "), g.line);
  assert.equal(g.line.split("L").length, g.points.length);
  assert.ok(g.area.startsWith(g.line) && g.area.endsWith("Z"), g.area);
  // x is linear in time
  assert.equal(g.x(1_500_000), 40 + (900_000 / 1_800_000) * 350);
});

test("the curve's axes: round values with their labels, times across the range", () => {
  const g = curveGeometry(
    [
      [Date.parse("2026-11-28T10:00:00Z"), 5],
      [Date.parse("2026-11-29T10:00:00Z"), -3],
    ],
    Date.parse("2026-11-29T12:00:00Z"),
    FRAME,
  );
  assert.ok(g.yTicks.length >= 2);
  assert.ok(g.yTicks.some((tick) => tick.label === "$0"));
  for (let i = 1; i < g.yTicks.length; i += 1) assert.ok(g.yTicks[i].value > g.yTicks[i - 1].value && g.yTicks[i].y < g.yTicks[i - 1].y);
  assert.ok(g.yTicks.every((tick) => tick.y >= FRAME.top - 1 && tick.y <= FRAME.height - FRAME.bottom + 1));
  assert.equal(g.xTicks[0].x, 40);
  assert.equal(g.xTicks[g.xTicks.length - 1].x, 390);
  assert.equal(g.xTicks[0].label, "10:00");
  assert.equal(g.xTicks[g.xTicks.length - 1].label, "12:00");
});

test("a curve of one record, of zeros, and of nothing", () => {
  // a single record: the range is given a minute so the step has a width
  const one = curveGeometry([[1000, 2]], 1000, FRAME);
  assert.deepEqual(
    one.points.map((p) => [p.t, p.v]),
    [
      [1000, 0],
      [1000, 2],
      [61_000, 2],
    ],
  );
  assert.ok(one.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  // nothing but zeros: the vertical range is not empty
  const flat = curveGeometry(
    [
      [1000, 0],
      [2000, 0],
    ],
    2000,
    FRAME,
  );
  assert.ok(flat.min < 0 && flat.max > 0);
  assert.ok(flat.points.every((p) => Number.isFinite(p.y)));
  assert.equal(curveGeometry([], 1000, FRAME), null);
  // a frame with no room still gives numbers
  assert.ok(Number.isFinite(curveGeometry([[1, 1]], 2, { width: 10, height: 10, left: 40, right: 10, top: 10, bottom: 20 }).points[0].x));
});

test("round tick values and the way an axis writes them", () => {
  assert.deepEqual(niceTicks(0, 1000, 5), { values: [0, 200, 400, 600, 800, 1000], step: 200 });
  assert.deepEqual(niceTicks(-3.88, 8.88, 4).values, [0, 5]);
  assert.deepEqual(niceTicks(-0.3, 0.3, 3).values, [-0.2, 0, 0.2]);
  assert.deepEqual(niceTicks(2, 2, 4).values, [2]);
  assert.equal(axisMoney(5, 5), "$5");
  assert.equal(axisMoney(-2.5, 0.5), "-$2.5");
  assert.equal(axisMoney(0, 1), "$0");
  assert.equal(axisMoney(1500, 500), "$1.5K");
  assert.equal(axisMoney(-12_000, 5000), "-$12.0K");
  assert.equal(axisMoney(0.0004, 0.0001), "$0.0004");
  const t = Date.parse("2026-11-28T12:34:56Z");
  assert.equal(axisTime(t, 10 * 60_000), "12:34:56");
  assert.equal(axisTime(t, 20 * 3600_000), "12:34");
  assert.equal(axisTime(t, 10 * DAY), "Nov 28");
});

test("the value of the curve at a time, and the point nearest to a position", () => {
  const curve = [
    [1000, 5],
    [2000, -3],
    [3000, 8],
  ];
  assert.equal(valueAt(curve, 500), 0);
  assert.equal(valueAt(curve, 1000), 5);
  assert.equal(valueAt(curve, 2999), -3);
  assert.equal(valueAt(curve, 9999), 8);
  assert.equal(valueAt([], 1), 0);
  const g = curveGeometry(curve, 4000, FRAME);
  assert.equal(nearestPoint(g.points, -50), 0);
  assert.equal(nearestPoint(g.points, 9999), g.points.length - 1);
  for (const [i, p] of g.points.entries()) assert.equal(g.points[nearestPoint(g.points, p.x + 1)].x, p.x, `point ${i}`);
  assert.equal(nearestPoint(g.points, g.points[2].x + (g.points[3].x - g.points[2].x) * 0.4), 2);
  assert.equal(nearestPoint(g.points, g.points[2].x + (g.points[3].x - g.points[2].x) * 0.6), 3);
});

test("the deepest fall is marked from the peak to the bottom, in step with the table", () => {
  // the curve of the core's own example: -0.05, +2.9, +1.85, +1.85, -0.75, -0.5
  const base = 1_000_000;
  const curve = [
    [base + 1_000, -0.05],
    [base + 2_000, 2.9],
    [base + 3_000, 1.85],
    [base + DAY + 1_000, 1.85],
    [base + DAY + 2_000, -0.75],
    [base + DAY + 3_000, -0.5],
  ];
  const mark = drawdownMark(curve, { max_drawdown_usd: 3.65, max_drawdown_from_ms: base + 2_000, max_drawdown_to_ms: base + DAY + 2_000 });
  assert.equal(mark.from_ms, base + 2_000);
  assert.equal(mark.to_ms, base + DAY + 2_000);
  assert.equal(mark.trough, -0.75);
  assert.ok(Math.abs(mark.peak - 2.9) < 1e-12);
  assert.equal(mark.depth, 3.65);
  // a fall that began at the start of the range, before the first record: the peak is zero
  const early = drawdownMark([[5_000, -2]], { max_drawdown_usd: 2, max_drawdown_from_ms: 0, max_drawdown_to_ms: 5_000 });
  assert.equal(early.trough, -2);
  assert.equal(early.peak, 0);
  // a curve that never fell, and a core that sent no times
  assert.equal(drawdownMark(curve, { max_drawdown_usd: 0, max_drawdown_from_ms: null, max_drawdown_to_ms: null }), null);
  assert.equal(drawdownMark(curve, { max_drawdown_usd: 1, max_drawdown_from_ms: null, max_drawdown_to_ms: null }), null);
  // a thinned curve that lost the bottom's own point: the mark still spans the table's depth
  const thinned = drawdownMark([[1, 2.9], [10, 0]], { max_drawdown_usd: 3.65, max_drawdown_from_ms: 1, max_drawdown_to_ms: 5 });
  assert.ok(Math.abs(thinned.peak - thinned.trough - 3.65) < 1e-12);
});

test("metric rows: the result first, each with its definition", () => {
  const rows = metricRows(metrics());
  const by = Object.fromEntries(rows.map((row) => [row.key, row]));
  assert.deepEqual(
    rows.slice(0, 6).map((row) => row.key),
    ["net", "win_rate", "profit_factor", "drawdown", "fills", "volume"],
  );
  assert.equal(rows.length, 21);
  assert.equal(new Set(rows.map((row) => row.key)).size, 21);
  assert.equal(by.net.value, "-$0.50");
  assert.equal(by.net.tone, "neg");
  assert.equal(by.win_rate.value, "33.3% · 1W 2L");
  assert.equal(by.profit_factor.value, "0.81");
  assert.equal(by.drawdown.value, "-$3.65");
  assert.equal(by.drawdown.tone, "neg");
  assert.equal(by.fills.value, "5");
  assert.equal(by.closing.value, "3");
  assert.equal(by.volume.value, "$500.00");
  assert.equal(by.fees.value, "$0.29");
  assert.equal(by.funding.value, "+$0.25");
  assert.equal(by.funding.tone, "pos");
  assert.equal(by.maker.value, "40.0%");
  assert.equal(by.avg_win.value, "+$2.95");
  assert.equal(by.avg_loss.value, "-$1.84");
  assert.equal(by.largest_loss.value, "-$2.60");
  assert.equal(by.active_days.value, "2");
  assert.equal(by.winning_days.value, "1 of 2");
  assert.equal(by.best_day.value, "Nov 28 +$1.85");
  assert.equal(by.worst_day.value, "Nov 29 -$2.35");
  assert.equal(by.sharpe.value, "-3.12");
  for (const row of rows) assert.ok(row.hint.length > 20 && row.label.length > 0, row.key);
});

test("metric rows: the definitions say what the numbers are", () => {
  const by = Object.fromEntries(metricRows(metrics()).map((row) => [row.key, row.hint]));
  assert.match(by.net, /realized P&L minus fees plus funding/i);
  assert.match(by.net, /unrealized/i);
  // v1.1.4: a closed trade wins when its net, after its own fee, the entry fees of the lots it closed and their funding, beats zero
  assert.match(by.win_rate, /closed trade wins when its net beats zero/i);
  assert.match(by.win_rate, /entry fees of the lots it closed and the funding they accrued/i);
  assert.match(by.sharpe, /active UTC days/i);
  assert.match(by.sharpe, /365/);
  assert.match(by.fees, /spot buy/i);
  assert.match(by.profit_factor, /gross won over gross lost/i);
  assert.match(by.drawdown, /deepest fall/i);
  assert.match(by.drawdown, /from 1970-01-01 00:00 UTC to 1970-01-01 00:00 UTC/);
  assert.match(by.best_day, /2026-11-28 UTC: net \+\$1\.85 · 2 fills/);
  assert.match(by.funding, /positive received, negative paid/i);
});

test("metric rows: what the core could not compute is a dash, not a zero", () => {
  const empty = metricRows(
    metrics({
      net_usd: 0,
      realized_usd: 0,
      fees_usd: 0,
      funding_usd: 0,
      volume_usd: 0,
      maker_pct: null,
      fills: 0,
      closing_fills: 0,
      wins: 0,
      losses: 0,
      win_rate_pct: null,
      profit_factor: null,
      avg_win_usd: null,
      avg_loss_usd: null,
      expectancy_usd: null,
      largest_win_usd: null,
      largest_loss_usd: null,
      max_drawdown_usd: 0,
      max_drawdown_from_ms: null,
      max_drawdown_to_ms: null,
      best_day: null,
      worst_day: null,
      active_days: 0,
      winning_days: 0,
      sharpe_active_days: null,
    }),
  );
  const by = Object.fromEntries(empty.map((row) => [row.key, row]));
  for (const key of ["win_rate", "profit_factor", "avg_win", "avg_loss", "expectancy", "largest_win", "largest_loss", "best_day", "worst_day", "sharpe", "maker", "winning_days"]) assert.equal(by[key].value, "—", key);
  assert.equal(by.net.value, "$0.00");
  assert.equal(by.net.tone, "flat");
  assert.equal(by.drawdown.value, "$0.00");
  assert.equal(by.drawdown.tone, "flat");
  assert.ok(!by.drawdown.hint.includes(" UTC"), "no stretch to name");
  assert.equal(by.fills.value, "0");
  assert.ok(empty.every((row) => !/NaN|undefined|Infinity/.test(row.value)));
});

test("the card: range, net P&L, win rate, profit factor, drawdown, fills, volume, network and mode", () => {
  const card = cardData(answer(), Date.parse("2026-11-29T14:03:09Z"));
  assert.equal(card.range, "Last 7 days");
  assert.equal(card.span, "2026-11-28 to 2026-11-29 UTC");
  assert.equal(card.network, "MAINNET");
  assert.equal(card.mode, "Paper · simulated");
  assert.equal(card.simulated, true);
  assert.equal(card.net, "-$0.50");
  assert.equal(card.netTone, "neg");
  assert.deepEqual(
    card.stats.map((stat) => [stat.label, stat.value]),
    [
      ["Win rate", "33.3%"],
      ["Profit factor", "0.81"],
      ["Max drawdown", "-$3.65"],
      ["Fills", "5"],
      ["Volume", "$500.00"],
      ["Fees", "$0.29"],
    ],
  );
  assert.equal(card.generated, "2026-11-29 14:03 UTC");
  assert.match(card.note, /simulated/i);
  assert.match(card.note, /not exchange results/i);
});

test("the card of a live account does not call itself simulated", () => {
  const card = cardData(answer({ mode: "live", network: "testnet" }), Date.parse("2026-11-29T14:03:09Z"));
  assert.equal(card.mode, "Live");
  assert.equal(card.network, "TESTNET");
  assert.equal(card.simulated, false);
  assert.ok(!/simulated/i.test(`${card.mode} ${card.note}`));
  assert.match(card.note, /realized - fees \+ funding/);
  assert.ok(!/simulated/i.test(cardText(card)));
});

test("the card as text carries every number of the picture", () => {
  const text = cardText(cardData(answer(), Date.parse("2026-11-29T14:03:09Z")));
  assert.equal(
    text,
    [
      "KERF performance - Last 7 days (2026-11-28 to 2026-11-29 UTC)",
      "MAINNET · Paper · simulated",
      "Net P&L -$0.50",
      "Win rate 33.3%",
      "Profit factor 0.81",
      "Max drawdown -$3.65",
      "Fills 5",
      "Volume $500.00",
      "Fees $0.29",
      "Generated 2026-11-29 14:03 UTC",
      "Simulated fills on real market data. Not exchange results.",
    ].join("\n"),
  );
});

test("the card's drawing: every number in it, all of it inside the card", () => {
  const card = cardData(answer(), Date.parse("2026-11-29T14:03:09Z"));
  const ops = cardOps(card);
  const texts = ops.filter((op) => op.op === "text").map((op) => op.text);
  for (const wanted of [card.range, card.net, card.mode, `Generated ${card.generated}`, card.note, ...card.stats.flatMap((stat) => [stat.value, stat.label])]) assert.ok(texts.includes(wanted), `no "${wanted}" in ${JSON.stringify(texts)}`);
  assert.ok(texts.some((text) => text.includes("MAINNET")));
  for (const op of ops) {
    if (op.op === "text") assert.ok(op.x >= 0 && op.x <= CARD_WIDTH && op.y > 0 && op.y <= CARD_HEIGHT, `${op.text} at ${op.x},${op.y}`);
    else if (op.op === "rect") assert.ok(op.x >= 0 && op.y >= 0 && op.x + op.w <= CARD_WIDTH && op.y + op.h <= CARD_HEIGHT, JSON.stringify(op));
    else if (op.op === "mark") assert.ok(op.x >= 0 && op.y >= 0 && op.y + op.size <= 44, "the mark stands in the head");
    else for (const [x, y] of op.points) assert.ok(x >= 0 && x <= CARD_WIDTH && y >= 0 && y <= CARD_HEIGHT && Number.isFinite(x + y), `path point ${x},${y}`);
  }
  assert.equal(ops.filter((op) => op.op === "mark").length, 1, "KERF's mark, once");
  // the equity curve is drawn when there is one, the loss in red
  const curves = ops.filter((op) => op.op === "path" && op.points.length > 2);
  assert.equal(curves.length, 1);
  assert.equal(curves[0].stroke, "#ec616b");
  assert.equal(ops.filter((op) => op.op === "path" && op.points.length > 2).length, 1);
  // no curve, no line; a gain is green
  const none = cardOps(cardData(answer({ curve: [], days: [], metrics: metrics({ net_usd: 12.5 }) }), 0));
  assert.equal(none.filter((op) => op.op === "path" && op.points.length > 2).length, 0);
  assert.ok(none.some((op) => op.op === "text" && op.text === "+$12.50" && op.fill === "#21c392"));
});

test("the span of a card: the first and the last active day", () => {
  assert.equal(spanText({ days: [], from_ms: 0, range: "all" }), "no fills in this range");
  assert.equal(spanText({ days: [day("2026-11-29", 1)], from_ms: 0, range: "session" }), "2026-11-29 UTC");
  assert.equal(spanText({ days: [day("2026-11-01", 1), day("2026-11-20", 1), day("2026-11-29", 1)], from_ms: 0, range: "30d" }), "2026-11-01 to 2026-11-29 UTC");
});
