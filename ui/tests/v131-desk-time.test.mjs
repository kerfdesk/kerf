// One time for the desk (src/deskTime.ts): Local or UTC, the same in every table and tooltip; the offset is of the moment itself; files, days and what is
// typed stay in UTC. And no part of the page writes a clock of its own again: the last test reads the sources.
//
// Run: node --test tests/v131-desk-time.test.mjs   (Node 23.6+, which runs erasable TypeScript as is)

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { axisTime } from "../src/analytics.ts";
import { clock as botClock } from "../src/botsPanels.ts";
import { deskClock, deskClockMs, deskDate, deskDayMonth, deskMinute, deskMoment, deskStamp, deskTimeHead, deskTimeTip, deskZoneName, parseDeskZone } from "../src/deskTime.ts";
import { fmtClock, fmtTime } from "../src/format.ts";
import { alertTime } from "../src/priceAlerts.ts";
import { fillsCsv } from "../src/replayLab.ts";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const T = Date.parse("2026-12-23T22:14:05.250Z");

/** The answers with the computer in a zone. */
function within(zone, run) {
  const was = process.env.TZ;
  process.env.TZ = zone;
  try {
    return run();
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
}

test("Local is the computer's clock, UTC is UTC, and the head of a column names the one in force", () => {
  within("Asia/Kolkata", () => {
    assert.equal(deskClock(T), "03:44:05");
    assert.equal(deskClockMs(T), "03:44:05.250");
    assert.equal(deskMinute(T), "03:44");
    assert.equal(deskDate(T), "2026-12-24", "past midnight there: the next date");
    assert.equal(deskDayMonth(T), "24.12");
    assert.equal(deskStamp(T), "24.12 03:44");
    assert.equal(deskMoment(T), "2026-12-24 03:44 UTC+5:30");
    assert.equal(deskTimeHead(), "Time, UTC+5:30");
    assert.match(deskTimeTip(), /this computer \(UTC\+5:30\)/);
    assert.equal(deskClock(T, "utc"), "22:14:05");
    assert.equal(deskMoment(T, "utc"), "2026-12-23 22:14 UTC");
    assert.equal(deskTimeHead("utc"), "Time, UTC");
  });
});

test("a moment keeps its hour when the clocks of the place have changed since", () => {
  within("America/New_York", () => {
    // 1 November 2026, 06:00 UTC: the hour goes back
    assert.equal(deskMinute(Date.parse("2026-11-01T05:30:00Z")), "01:30");
    assert.equal(deskZoneName(Date.parse("2026-11-01T05:30:00Z")), "UTC−4");
    assert.equal(deskMinute(Date.parse("2026-11-01T06:30:00Z")), "01:30");
    assert.equal(deskZoneName(Date.parse("2026-11-01T06:30:00Z")), "UTC−5");
  });
});

test("every table asks the same clock: Execution, Bots, Alerts and the axis of Results say one time for one moment", () => {
  within("Asia/Tokyo", () => {
    assert.equal(fmtClock(T), "07:14:05");
    assert.equal(fmtTime(T), "07:14:05.250");
    assert.equal(botClock(T), "07:14:05");
    assert.equal(alertTime(T, T), "07:14:05");
    assert.equal(alertTime(T, T + 86_400_000), "12-24 07:14:05");
    assert.equal(axisTime(T, 10 * 60_000), "07:14:05");
    assert.equal(axisTime(T, 3_600_000), "07:14");
    assert.equal(axisTime(T, 30 * 86_400_000), "Dec 23", "a date of the axis is the UTC day the bars are");
  });
});

test("what is not a moment is a dash, and a saved choice is read leniently", () => {
  for (const bad of [Number.NaN, Infinity, -Infinity, 9e15]) for (const say of [deskClock, deskClockMs, deskMinute, deskDate, deskDayMonth]) assert.equal(say(bad), "—", String(bad));
  assert.equal(deskStamp(Number.NaN), "—");
  assert.equal(deskMoment(Number.NaN), "—");
  assert.equal(parseDeskZone({ v: 1, zone: "utc" }), "utc");
  for (const other of [undefined, null, 1, {}, { v: 1 }, { v: 1, zone: "mars" }, { v: 2, zone: "utc" }]) assert.equal(parseDeskZone(other), "local");
});

test("a file is in UTC whatever the clock of the desk", () => {
  within("Asia/Tokyo", () => {
    const report = { fills: [{ t_ms: T, side: "buy", px: 1, sz: 1, usd: 1, fee_usd: 0, maker: true }] };
    assert.match(fillsCsv(report), /2026-12-23T22:14:05/);
  });
});

test("no file of the page writes a clock of its own", () => {
  // a start typed in UTC and the bars it falls on; the minutes to the next hour
  const UTC = new Set(["replay.ts", "components/ReplayPaper.tsx", "components/desk/MarketStrip.tsx"]);
  const own = /\.get(?:UTC)?(?:Hours|Minutes)\(\)|toLocaleTimeString|toISOString\(\)\.slice\(1\d/;
  const found = readdirSync(SRC, { recursive: true })
    .map((name) => String(name).replaceAll("\\", "/"))
    .filter((name) => /\.tsx?$/.test(name) && !name.startsWith("demo/") && own.test(readFileSync(path.join(SRC, name), "utf8")));
  assert.deepEqual(found.filter((name) => !UTC.has(name)), []);
});
