// The HIP-3 Guard's weekend schedule on the page and in the sandbox: the countdown text, the
// window editor's check, the schedule rule against a minute-by-minute walk, the sentence that
// says what is in force, and the simulated core switching at the window. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";
import { fmtCountdown } from "../src/format.ts";
import { checkWindow, draftOf, inForceText, weekendCountdown, weekMinute, weekTimeAt, weekTimeText, windowAt, windowSpan } from "../src/weekend.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Friday 2026-11-27 20:45 UTC and Sunday 2026-11-29 22:15 UTC: the default window
const FRIDAY_START = 1_795_812_300_000;
const SUNDAY_END = 1_795_990_500_000;

test("countdown: two largest units, never a negative or broken number", () => {
  assert.equal(fmtCountdown(3 * HOUR + 12 * MINUTE), "3h 12m");
  assert.equal(fmtCountdown(3 * HOUR + 12 * MINUTE + 59_000), "3h 12m", "minutes are not rounded up");
  assert.equal(fmtCountdown(DAY + 4 * HOUR + 59 * MINUTE), "1d 4h");
  assert.equal(fmtCountdown(12 * MINUTE + 5_000), "12m 05s");
  assert.equal(fmtCountdown(45_000), "45s");
  assert.equal(fmtCountdown(1), "1s", "a part of a second left is a second, never 0s");
  assert.equal(fmtCountdown(HOUR), "1h 0m");
  assert.equal(fmtCountdown(7 * DAY), "7d 0h");
  for (const done of [0, -5_000, Number.NaN, Number.NEGATIVE_INFINITY]) assert.equal(fmtCountdown(done), "now");
});

test("countdown: AUTO only, by the core's clock, in both directions", () => {
  const weekend = { mode: "auto", start: "Fri 20:45", end: "Sun 22:15", strict: false, next_change_ms: FRIDAY_START, weekday: {}, weekday_profile: "standard" };
  assert.equal(weekendCountdown(weekend, FRIDAY_START - 3 * HOUR - 12 * MINUTE), "WEEKEND STRICT in 3h 12m");
  assert.equal(weekendCountdown({ ...weekend, strict: true, next_change_ms: SUNDAY_END }, SUNDAY_END - DAY - 4 * HOUR), "WEEKEND STRICT - ends in 1d 4h");
  assert.equal(weekendCountdown({ ...weekend, next_change_ms: null }, FRIDAY_START), "WEEKEND STRICT - waiting for the clock");
  assert.equal(weekendCountdown(weekend, undefined), "WEEKEND STRICT - waiting for the clock");
  for (const mode of ["off", "on"]) assert.equal(weekendCountdown({ ...weekend, mode, next_change_ms: null }, FRIDAY_START), null, mode);
  assert.equal(weekendCountdown(undefined, FRIDAY_START), null, "an older core");
});

test("week times: read as the core reads them, written as it writes them", () => {
  assert.equal(weekMinute("Fri 20:45"), 4 * 1440 + 20 * 60 + 45);
  assert.equal(weekMinute("friday 9:05"), 4 * 1440 + 9 * 60 + 5);
  assert.equal(weekMinute(" SUN 22:15 "), 6 * 1440 + 22 * 60 + 15);
  for (const bad of ["", "Fri", "Fr 20:45", "Funday 20:45", "Fri 24:00", "Fri 20:60", "Fri 20:5", "Fri 20:45 UTC", "5 20:45"]) assert.equal(weekMinute(bad), null, bad);
  assert.equal(weekTimeText(0), "Mon 00:00");
  assert.equal(weekTimeText(7 * 1440 - 1), "Sun 23:59");
  assert.equal(weekTimeText(7 * 1440 + 5), "Mon 00:05", "a minute past the week wraps");
  assert.equal(weekTimeAt(0), "Thu 00:00", "the epoch was a Thursday");
  assert.equal(weekTimeAt(FRIDAY_START), "Fri 20:45");
  assert.equal(weekTimeAt(SUNDAY_END - 1), "Sun 22:14");
});

test("window: every edge of the default one, to the millisecond", () => {
  for (const [instant, inside, next] of [
    [FRIDAY_START - 1, false, FRIDAY_START],
    [FRIDAY_START, true, SUNDAY_END],
    [SUNDAY_END - 1, true, SUNDAY_END],
    [SUNDAY_END, false, FRIDAY_START + 7 * DAY],
  ]) {
    assert.deepEqual(windowAt("Fri 20:45", "Sun 22:15", instant), { inside, nextChange: next }, String(instant));
  }
  // across the end of the week, and refused windows
  const monday = FRIDAY_START - 20 * HOUR - 45 * MINUTE + 3 * DAY; // Monday 2026-11-30 00:00
  assert.deepEqual(windowAt("Sun 20:00", "Mon 06:00", monday), { inside: true, nextChange: monday + 6 * HOUR });
  assert.equal(windowAt("Sat 10:00", "sat 10:00", monday), null, "empty");
  assert.equal(windowAt("Sat 25:00", "Sun 10:00", monday), null, "unreadable");
});

test("window: the rule agrees with a minute-by-minute walk over three weeks", () => {
  // a Monday 00:00 found without the code under test: 2026-11-30 is one
  const monday = Date.UTC(2026, 10, 30);
  assert.equal(new Date(monday).getUTCDay(), 1);
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % n;
  };
  const WEEK = 7 * 1440;
  for (let round = 0; round < 12; round += 1) {
    const from = random(WEEK);
    let to = random(WEEK);
    if (to === from) to = (to + 1) % WEEK;
    const [start, end] = [weekTimeText(from), weekTimeText(to)];
    let flag = false;
    const inside = [];
    for (let i = 0; i < 4 * WEEK; i += 1) {
      if (i % WEEK === from) flag = true;
      else if (i % WEEK === to) flag = false;
      if (i >= WEEK) inside.push(flag);
    }
    for (let i = 0; i < inside.length - 1; i += 7) {
      const instant = monday + i * MINUTE + random(MINUTE);
      const seen = windowAt(start, end, instant);
      assert.equal(seen.inside, inside[i], `${start} - ${end}, minute ${i}`);
      let change = i + 1;
      while (change < inside.length && inside[change] === inside[i]) change += 1;
      if (change < inside.length) assert.equal(seen.nextChange, monday + change * MINUTE, `${start} - ${end}, minute ${i}`);
    }
  }
});

test("window editor: what the core takes, and why it would refuse", () => {
  assert.deepEqual(draftOf("Fri 20:45", "Sun 22:15"), { startDay: "Fri", startTime: "20:45", endDay: "Sun", endTime: "22:15" });
  assert.deepEqual(checkWindow({ startDay: "Fri", startTime: "20:45", endDay: "Sun", endTime: "22:15" }), { start: "Fri 20:45", end: "Sun 22:15" });
  assert.deepEqual(checkWindow({ startDay: "Sat", startTime: " 9:05", endDay: "Mon", endTime: "01:30" }), { start: "Sat 09:05", end: "Mon 01:30" });
  for (const [startTime, endTime, needle] of [
    ["24:00", "22:15", 'Start "24:00" is not a time'],
    ["20:60", "22:15", 'Start "20:60" is not a time'],
    ["8pm", "22:15", 'Start "8pm" is not a time'],
    ["", "22:15", 'Start "" is not a time'],
    ["20:45", "22.15", 'End "22.15" is not a time'],
    ["20:45", "2215", 'End "2215" is not a time'],
  ]) {
    const checked = checkWindow({ startDay: "Fri", startTime, endDay: "Sun", endTime });
    assert.ok(checked.problem?.startsWith(needle) && checked.problem.includes("write it like 20:45"), `${startTime} / ${endTime}: ${JSON.stringify(checked)}`);
  }
  assert.equal(checkWindow({ startDay: "Sat", startTime: "10:00", endDay: "Sat", endTime: "10:00" }).problem, "The window is empty: it starts and ends at Sat 10:00 UTC. Set two different times.");
  assert.equal(windowSpan("Fri 20:45", "Sun 22:15"), "2d 1h 30m");
  assert.equal(windowSpan("Sun 22:00", "Mon 02:00"), "4h");
  assert.equal(windowSpan("Wed 13:00", "Wed 12:00"), "6d 23h");
  assert.equal(windowSpan("Tue 10:00", "Tue 10:01"), "1m");
  assert.equal(windowSpan("Tue 10:00", "Tue 10:00"), null);
});

test("in force and why: one sentence per mode", () => {
  const weekend = { mode: "auto", start: "Fri 20:45", end: "Sun 22:15", strict: true, next_change_ms: SUNDAY_END, weekday: {}, weekday_profile: "scalp" };
  const guard = (patch, profile = "weekend_strict") => ({ config: {}, profile, weekend: { ...weekend, ...patch }, coins: [], trips: 0, events: [] });
  assert.equal(inForceText(guard({})), "WEEKEND STRICT in force: the weekend window runs until Sun 22:15 UTC. Then SCALP comes back; STANDARD or SCALP picked now is what comes back.");
  assert.equal(inForceText(guard({ strict: false, next_change_ms: FRIDAY_START + 7 * DAY, weekday_profile: null }, null)), "Your custom thresholds in force. WEEKEND STRICT from Fri 20:45 to Sun 22:15 UTC, every week.");
  assert.equal(inForceText(guard({ strict: false, next_change_ms: null }, "scalp")), "SCALP in force until the desk has read the clock.");
  assert.equal(inForceText(guard({ mode: "on", next_change_ms: null, weekday_profile: null })), "WEEKEND STRICT in force until you switch it off. Then your custom thresholds come back.");
  assert.equal(inForceText(guard({ mode: "off", strict: false, next_change_ms: null }, "standard")), "STANDARD in force. The calendar is ignored: what you pick stays until you pick another.");
  assert.equal(inForceText({ config: {}, profile: null, coins: [], trips: 0, events: [] }), "Custom thresholds in force.", "an older core");
});

/** A sandbox desk a few minutes before a window of its own. */
function sandbox() {
  const sim = new DemoDesk({ seed: 7, now: FRIDAY_START - 3 * MINUTE, warmupTicks: 40 });
  const post = (path, body = {}) => sim.request("POST", path, body).body;
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.ok, true, `${path}: ${answer.error}`);
    return answer.data;
  };
  const run = (ms) => {
    for (let i = 0; i < ms / TICK_MS; i += 1) sim.tick();
  };
  const guard = () => sim.state().guard;
  const rows = () => sim.state().exec_log.filter((row) => row.kind === "weekend").map((row) => `${row.detail} -> ${row.result}`).reverse();
  return { sim, post, ok, run, guard, rows };
}

test("sandbox: AUTO switches at the window, says so, and gives the weekday settings back", () => {
  const { sim, ok, run, guard, rows } = sandbox();
  ok("/api/guard/profile", { profile: "scalp" });
  ok("/api/guard/config", { ...guard().config, protective_mode: true });
  const answer = ok("/api/guard/weekend", { mode: "auto", start: "Fri 20:45", end: "Fri 20:47" });
  assert.equal(answer.weekend.strict, false);
  assert.equal(answer.weekend.next_change_ms, FRIDAY_START);
  assert.equal(guard().profile, "scalp");
  assert.equal(weekendCountdown(guard().weekend, sim.state().now), "WEEKEND STRICT in 3m 00s");
  run(3 * MINUTE);
  assert.equal(guard().profile, "weekend_strict");
  assert.equal(guard().config.protective_mode, true, "the switches are the user's");
  assert.equal(guard().weekend.weekday_profile, "scalp");
  assert.equal(guard().weekend.next_change_ms, FRIDAY_START + 2 * MINUTE);
  assert.match(weekendCountdown(guard().weekend, sim.state().now), /^WEEKEND STRICT - ends in 2m 0\ds$/);
  // a click on STANDARD inside the window: what comes back, not what is in force
  ok("/api/guard/profile", { profile: "standard" });
  assert.equal(guard().profile, "weekend_strict");
  assert.equal(guard().weekend.weekday_profile, "standard");
  // the page flips a switch, sending the settings in force back
  ok("/api/guard/config", { ...guard().config, auto_cancel: false });
  assert.equal(guard().weekend.mode, "auto", "not switched to ON by the round trip");
  assert.equal(guard().weekend.weekday_profile, "standard");
  run(2 * MINUTE + TICK_MS);
  assert.equal(guard().profile, "standard");
  assert.equal(guard().config.auto_cancel, false);
  assert.deepEqual(rows(), [
    "weekend AUTO on: WEEKEND STRICT every week from Fri 20:45 to Fri 20:47 UTC -> starts Fri 20:45 UTC",
    "WEEKEND STRICT in force: the weekend window opened (Fri 20:45 - Fri 20:47 UTC) -> until Fri 20:47 UTC",
    "STANDARD back in force: the weekend window closed (Fri 20:45 - Fri 20:47 UTC) -> WEEKEND STRICT again Fri 20:45 UTC",
  ]);
  const notices = sim.state().alerts.filter((alert) => alert.message.startsWith("HIP-3 Guard: "));
  assert.equal(notices.length, 2, "a quiet notice at each automatic switch, none for the user's own change");
  assert.ok(notices.every((alert) => alert.level === "info"));
});

test("sandbox: the weekend request refuses what the core refuses and changes nothing", () => {
  const { post, ok, guard } = sandbox();
  ok("/api/guard/weekend", { mode: "auto" });
  const before = JSON.stringify(guard().weekend);
  for (const [body, needle] of [
    [{ start: "Fri 25:00" }, 'weekend window start: "Fri 25:00" is not a weekday and a UTC time'],
    [{ end: "Fri 20:45" }, "the weekend window is empty: it starts and ends at Fri 20:45 UTC"],
    [{}, "nothing to change"],
    [{ mode: "weekends" }, "unknown weekend mode"],
  ]) {
    const answer = post("/api/guard/weekend", body);
    assert.equal(answer.ok, false, JSON.stringify(body));
    assert.ok(answer.error.includes(needle), `${JSON.stringify(body)}: ${answer.error}`);
    assert.equal(JSON.stringify(guard().weekend), before);
  }
  // ON and OFF read no calendar: nothing to count down to
  ok("/api/guard/weekend", { mode: "on" });
  assert.equal(guard().profile, "weekend_strict");
  assert.equal(guard().weekend.next_change_ms, null);
  ok("/api/guard/profile", { profile: "scalp" });
  assert.equal(guard().weekend.mode, "off", "a profile clicked under ON is in force at once");
  assert.equal(guard().profile, "scalp");
});
