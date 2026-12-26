// Tilt Guard on the page, its pure parts: the countdown (12:34, 1:02:05, never negative), the chips of the top
// bar and the locked order button, the live summary, the settings form with the core's ranges and words, and
// the rule that a hard lock lets the settings be tightened and not loosened. The guard itself is the desk's;
// the sandbox's port of it has its own tests (tests/sandbox-tilt.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TILT_CONFIG,
  HARD_WARNING,
  ROOM_AMBER,
  ROOM_ASK,
  TILT_HELP,
  TILT_MODES,
  blockedLine,
  clock,
  clockSkew,
  configOf,
  dayEnds,
  draftOf,
  draftProblem,
  draftProblems,
  entryLock,
  hasLimits,
  withPreset,
  hourInLocal,
  leftMs,
  loosened,
  lockedProblem,
  lockedWords,
  needsHardConfirm,
  readTilt,
  reducesPosition,
  revengeLine,
  roomTone,
  runningLock,
  sameConfig,
  tiltChip,
  tiltRoom,
  tiltSummary,
  tiltToggle,
} from "../src/tilt.ts";

const NOW = 1_795_800_000_000;

const config = (extra = {}) => ({ ...DEFAULT_TILT_CONFIG, ...extra });

const view = (extra = {}) => ({
  schema_version: 1,
  mode: "hard",
  paper: true,
  note: null,
  config: config({ mode: "hard", daily_max_loss_usd: 50, max_consecutive_losses: 3, revenge_multiplier: 2 }),
  day: { start_ms: NOW - 10 * 3_600_000, ends_ms: NOW + (5 * 3600 + 12 * 60) * 1000, net_usd: -12.4, limit_usd: 50, start_equity: 1000, trades: 4, wins: 2, losses: 2 },
  streak: { losses: 2, max: 3 },
  revenge: { active: false, until_ms: null, base_usd: null, max_entry_usd: null, coin: null },
  lock: null,
  blocked: 0,
  last_block: null,
  ...extra,
});

const lock = (extra = {}) => ({ kind: "loss_streak", reason: "3 losing trades in a row", since_ms: NOW - 60_000, until_ms: NOW + (12 * 60 + 34) * 1000, left_ms: (12 * 60 + 34) * 1000, enforced: true, ...extra });

test("the countdown is minutes and seconds, then hours, a part of a second counts as a second, and it is never negative", () => {
  assert.equal(clock(754_000), "12:34");
  assert.equal(clock(3_725_000), "1:02:05");
  assert.equal(clock(90_000), "1:30");
  assert.equal(clock(59_001), "1:00", "a part of a second counts as a second, as the core counts it");
  assert.equal(clock(1), "0:01");
  assert.equal(clock(0), "0:00");
  assert.equal(clock(-5_000), "0:00", "a lock that ended says 0:00, not a minus");
  assert.equal(clock(NaN), "0:00");
  assert.equal(clock(36_000_000), "10:00:00");
  assert.equal(leftMs(NOW + 5000, NOW), 5000);
  assert.equal(leftMs(NOW - 5000, NOW), 0);
  assert.equal(leftMs(null, NOW), 0);
  assert.equal(leftMs(undefined, NOW), 0);
  // the page's clock follows the core's by the difference seen in the last push
  assert.equal(clockSkew(NOW + 250, NOW), 250);
  assert.equal(clockSkew(null, NOW), 0);
  assert.equal(dayEnds((5 * 3600 + 12 * 60) * 1000), "5 h 12 m");
  assert.equal(dayEnds(12 * 60 * 1000), "12 m");
  assert.equal(dayEnds(40_000), "40 s");
  assert.equal(dayEnds(-1), "0 s");
});

test("the hour the day starts is also said in local time, with the day it falls on", () => {
  assert.equal(hourInLocal(2, 60), "03:00 local");
  assert.equal(hourInLocal(0, -300), "19:00 local the day before");
  assert.equal(hourInLocal(23, 120), "01:00 local the next day");
  assert.equal(hourInLocal(5, 330), "10:30 local");
  assert.equal(hourInLocal(0, 0), "00:00 local");
});

test("a lock runs while its time has not come; a soft or an off guard has no chip and no locked button of its own to enforce", () => {
  assert.equal(runningLock(view({ lock: lock() }), NOW).kind, "loss_streak");
  assert.equal(runningLock(view({ lock: lock({ until_ms: NOW - 1 }) }), NOW), null, "a lock that has passed is over, whatever the last push said");
  assert.equal(runningLock(view({ lock: lock({ until_ms: NOW }) }), NOW), null, "at the very moment it ends");
  assert.equal(runningLock(view({ mode: "off", lock: lock() }), NOW), null);
  assert.equal(runningLock(null, NOW), null);
  assert.equal(runningLock(undefined, NOW), null);
});

test("the chip of the top bar: red with the countdown while a hard lock runs, amber in soft mode, and nothing while no lock runs", () => {
  const hard = tiltChip(view({ lock: lock() }), NOW);
  assert.deepEqual([hard.kind, hard.text, hard.tone, hard.short], ["lock", "Tilt lock 12:34", "ask", "Lock 12:34"]);
  assert.match(hard.title, /3 losing trades in a row/);
  assert.match(hard.title, /Closing stays available/);
  assert.match(hard.title, /cannot be lifted from the desk/);
  // the same lock a second later: the chip counts down by itself, without a push
  assert.equal(tiltChip(view({ lock: lock() }), NOW + 1000).text, "Tilt lock 12:33");
  assert.equal(tiltChip(view({ lock: lock() }), NOW + 754_000 - 1).text, "Tilt lock 0:01");
  assert.equal(tiltChip(view({ lock: lock() }), NOW + 754_000), null, "at zero the chip goes: never 0:00 and never negative");
  assert.equal(tiltChip(view({ lock: lock() }), NOW + 900_000), null);
  const soft = tiltChip(view({ mode: "soft", lock: lock({ enforced: false }) }), NOW);
  assert.deepEqual([soft.kind, soft.text, soft.tone, soft.short], ["soft", "TILT (soft) 12:34", "amber", "Soft 12:34"]);
  assert.match(soft.title, /Nothing is refused in soft mode/);
  // the size limit after a loss is not a lock: it is part of the head-room (tiltRoom), and a lock outranks it
  const cap = view({ revenge: { active: true, until_ms: NOW + (18 * 60 + 20) * 1000, base_usd: 200, max_entry_usd: 400, coin: "ETH" } });
  assert.equal(tiltChip(cap, NOW), null, "a size cap is no chip of its own");
  assert.equal(tiltChip(view({ lock: lock(), revenge: cap.revenge }), NOW).kind, "lock");
  // nothing to say
  assert.equal(tiltChip(view(), NOW), null);
  assert.equal(tiltChip(view({ mode: "off", lock: lock(), revenge: cap.revenge }), NOW), null, "an off guard shows nothing");
  assert.equal(tiltChip(null, NOW), null);
  assert.equal(tiltChip(undefined, NOW), null);
});

// the head-room indicator of the top bar

const room = (tilt, now = NOW) => tiltRoom(tilt, now);
const only = (tilt) => view({ ...tilt, config: config({ mode: tilt.mode ?? "hard", ...(tilt.config ?? {}) }) });

test("the head-room: the day against its dollar limit and the streak against its limit, in full and short, with the soft guard marked", () => {
  const both = room(view());
  assert.equal(both.mode, "hard");
  assert.equal(both.text, "Day -$12 / -$50 · L 2/3");
  assert.equal(both.short, "-12/-50 · 2/3");
  assert.deepEqual(both.parts.map((part) => part.kind), ["day", "streak"]);
  assert.deepEqual(both.parts.map((part) => part.used), [12.4 / 50, 2 / 3]);
  assert.deepEqual(both.parts.map((part) => part.tone), ["calm", "amber"], "each limit has its own tone: a quarter used is quiet, two of three is amber");
  assert.equal(both.tone, "amber", "the bar takes the loudest");
  assert.match(both.title, /^Tilt Guard \(hard\): the head-room before a lock\./);
  assert.match(both.title, /Day: -\$12\.40 against a -\$50\.00 limit, 25% used; new entries lock when the day is down \$50\.00; the day ends in 5 h 12 m\./);
  assert.match(both.title, /Losing streak: 2 of 3; one more losing trade and it locks new entries for 30 min\./);
  assert.match(both.title, /Click to open its settings\.$/);
  // soft says so, and says what a hard guard would do
  const soft = room(view({ mode: "soft", config: config({ mode: "soft", daily_max_loss_usd: 50, max_consecutive_losses: 3 }) }));
  assert.equal(soft.mode, "soft");
  assert.equal(soft.text, "Day -$12 / -$50 · L 2/3");
  assert.match(soft.title, /^Tilt Guard \(soft\): the head-room before a lock\. Soft only warns: nothing is refused\./);
  assert.match(soft.title, /a hard guard would lock new entries when the day is down \$50\.00/);
  assert.match(soft.title, /a hard guard would lock new entries for 30 min/);
});

test("the head-room shows only the limits that are switched on", () => {
  const dayOnly = room(only({ config: { daily_max_loss_usd: 50 }, streak: { losses: 2, max: null } }));
  assert.equal(dayOnly.text, "Day -$12 / -$50");
  assert.deepEqual(dayOnly.parts.map((part) => part.kind), ["day"]);
  const streakOnly = room(only({ config: { max_consecutive_losses: 3 }, day: { ...view().day, limit_usd: null }, streak: { losses: 1, max: 3 } }));
  assert.equal(streakOnly.text, "L 1/3");
  assert.equal(streakOnly.short, "1/3");
  assert.deepEqual(streakOnly.parts.map((part) => part.kind), ["streak"]);
  assert.equal(streakOnly.parts[0].tone, "calm");
});

test("the head-room says it plainly when the guard is on and has nothing to count", () => {
  const none = room(only({ config: {}, day: { ...view().day, limit_usd: null }, streak: { losses: 0, max: null } }));
  assert.deepEqual([none.parts.length, none.text, none.short, none.tone], [0, "TILT · no limits", "TILT · none", "amber"]);
  assert.match(none.title, /No limit is switched on, so the guard checks nothing yet\./);
  const size = room(only({ config: { revenge_multiplier: 2 }, day: { ...view().day, limit_usd: null }, streak: { losses: 0, max: null } }));
  assert.deepEqual([size.parts.length, size.text, size.tone], [0, "TILT · size limit only", "calm"]);
  assert.match(size.title, /Only the size limit after a loss is on \(2x the size of the trade that lost, for 30 min\)/);
});

test("the head-room: a day that is up, a limit in percent of the account, cents under ten dollars, thousands", () => {
  const up = room(view({ day: { ...view().day, net_usd: 8.2 } }));
  assert.equal(up.text, "Day +$8.20 / -$50 · L 2/3");
  assert.equal(up.parts[0].used, 0, "a day that is up has used none of its limit");
  assert.equal(up.parts[0].tone, "calm");
  assert.equal(room(view({ day: { ...view().day, net_usd: 0 } })).text, "Day $0 / -$50 · L 2/3");
  assert.equal(room(view({ day: { ...view().day, net_usd: -0.004 } })).text, "Day $0 / -$50 · L 2/3", "a loss under half a cent is nothing");
  assert.equal(room(view({ day: { ...view().day, net_usd: -4.2, limit_usd: 20 } })).parts[0].text, "Day -$4.20 / -$20");
  assert.equal(room(view({ day: { ...view().day, net_usd: -1250.4, limit_usd: 2500 } })).parts[0].text, "Day -$1,250 / -$2,500");
  assert.equal(room(view({ day: { ...view().day, net_usd: -1250.4, limit_usd: 2500 } })).parts[0].short, "-1,250/-2,500");
  // a percent limit: the core works out the dollars from the account's value at the day's start, and the bar shows those
  const pct = room(view({ config: config({ mode: "hard", daily_max_loss_pct: 2 }), day: { ...view().day, net_usd: -30, limit_usd: 40, start_equity: 2000 }, streak: { losses: 0, max: null } }));
  assert.equal(pct.text, "Day -$30 / -$40");
  assert.equal(pct.parts[0].used, 0.75);
  assert.match(pct.title, /against a -\$40\.00 limit \(2% of the \$2,000\.00 the account held at the day's start\), 75% used/);
  // before the account's value is known the percent is all there is to say, and no share is claimed
  const unknown = room(view({ config: config({ mode: "hard", daily_max_loss_pct: 2 }), day: { ...view().day, net_usd: -30, limit_usd: null, start_equity: null }, streak: { losses: 0, max: null } }));
  assert.equal(unknown.text, "Day -$30 / -2%");
  assert.equal(unknown.short, "-30/-2%");
  assert.equal(unknown.parts[0].used, null);
  assert.equal(unknown.parts[0].tone, "calm");
  assert.match(unknown.title, /against a daily limit of 2% of the account value \(not known yet\)/);
});

test("the head-room's tones: quiet under 60 % of a limit, amber from 60 %, the ask colour from 85 %", () => {
  assert.deepEqual([0, 0.2, 0.5999, 0.6, 0.7, 0.8499, 0.85, 0.99, 1].map(roomTone), ["calm", "calm", "calm", "amber", "amber", "amber", "ask", "ask", "ask"]);
  assert.equal(roomTone(null), "calm");
  assert.deepEqual([ROOM_AMBER, ROOM_ASK], [0.6, 0.85]);
  const day = (net) => room(view({ day: { ...view().day, net_usd: net }, streak: { losses: 0, max: 3 } })).parts[0];
  assert.deepEqual([-29, -30, -42, -42.5, -49].map((net) => day(net).tone), ["calm", "amber", "amber", "ask", "ask"], "the day at 58 %, 60 %, 84 %, 85 %, 98 % of its limit");
  const streak = (losses, max) => room(view({ streak: { losses, max }, day: { ...view().day, limit_usd: null }, config: config({ mode: "hard", max_consecutive_losses: max }) })).parts[0];
  assert.deepEqual([streak(1, 3).tone, streak(2, 3).tone, streak(1, 2).tone, streak(2, 2).tone, streak(9, 10).tone], ["calm", "amber", "calm", "ask", "ask"]);
  // a loss past the limit is the whole bar, not more
  assert.equal(day(-500).used, 1);
  // the room as a whole is the loudest part
  assert.equal(room(view({ day: { ...view().day, net_usd: -45 }, streak: { losses: 0, max: 3 } })).tone, "ask");
  assert.equal(room(view({ day: { ...view().day, net_usd: -1 }, streak: { losses: 0, max: 3 } })).tone, "calm");
});

test("the head-room carries the size cap while it holds, and a lock or an off guard shows no head-room", () => {
  const cap = view({ revenge: { active: true, until_ms: NOW + (18 * 60 + 20) * 1000, base_usd: 200, max_entry_usd: 400, coin: "ETH" } });
  const held = room(cap);
  assert.equal(held.text, "Day -$12 / -$50 · L 2/3 · Cap $400");
  assert.equal(held.short, "-12/-50 · 2/3 · cap");
  assert.deepEqual(held.parts.at(-1), { kind: "cap", text: "Cap $400", short: "cap", used: null, tone: "amber" });
  assert.match(held.title, /Size limit: after the losing \$200 trade on ETH an entry may be at most \$400 for 18:20 more\. Smaller entries pass\./);
  assert.match(room(view({ ...cap, mode: "soft", config: config({ mode: "soft", daily_max_loss_usd: 50 }) })).title, /\(soft: it only warns\)/);
  assert.equal(room(cap, NOW + 18 * 60 * 1000 + 20_000).text, "Day -$12 / -$50 · L 2/3", "the cap ends with its window");
  assert.equal(room(view({ revenge: { ...cap.revenge, max_entry_usd: 12_345.6 } })).parts.at(-1).text, "Cap $12,346");
  // the size cap alone makes the bar amber
  const capOnly = room(only({ config: { revenge_multiplier: 2 }, day: { ...view().day, limit_usd: null }, streak: { losses: 0, max: null }, revenge: cap.revenge }));
  assert.deepEqual([capOnly.text, capOnly.tone], ["Cap $400", "amber"]);
  // a lock is the chip's: no head-room beside it, soft or hard
  assert.equal(room(view({ lock: lock() })), null);
  assert.equal(room(view({ mode: "soft", lock: lock({ enforced: false }) })), null);
  // the lock is over: the head-room is back
  assert.notEqual(room(view({ lock: lock() }), NOW + 754_000), null);
  // an off guard, no view, a view of another shape
  assert.equal(room(view({ mode: "off" })), null);
  assert.equal(room(null), null);
  assert.equal(room(undefined), null);
  assert.equal(room({ ...view(), mode: "paranoid" }), null);
});

test("an order button says LOCKED with the countdown only while a HARD lock enforces it, and its tooltip is the core's words", () => {
  const locked = entryLock(view({ lock: lock() }), NOW);
  assert.equal(locked.label, "Locked 12:34");
  assert.equal(locked.reason, "Tilt Guard: new entries are locked for 12:34 more (3 losing trades in a row). Closing positions, reduce-only orders and FLATTEN ALL stay available");
  assert.equal(entryLock(view({ lock: lock() }), NOW + 34_000).label, "Locked 12:00");
  assert.equal(entryLock(view({ mode: "soft", lock: lock({ enforced: false }) }), NOW), null, "soft mode blocks nothing");
  assert.equal(entryLock(view({ lock: lock({ until_ms: NOW - 1 }) }), NOW), null, "an ended lock locks nothing");
  assert.equal(entryLock(view(), NOW), null);
  assert.equal(entryLock(null, NOW), null);
  assert.equal(lockedWords({ reason: "x", until_ms: NOW + 3_725_000 }, NOW), "Tilt Guard: new entries are locked for 1:02:05 more (x). Closing positions, reduce-only orders and FLATTEN ALL stay available");
});

test("the live summary reads the day, the streak and the end of the day", () => {
  assert.equal(tiltSummary(view(), NOW), "Today -$12.40 of -$50.00 limit · 2 losses in a row of 3 · day ends in 5 h 12 m");
  const bare = view({ day: { ...view().day, limit_usd: null, net_usd: 3.1 }, streak: { losses: 1, max: null } });
  assert.equal(tiltSummary(bare, NOW), "Today +$3.10 (no daily limit) · 1 loss in a row · day ends in 5 h 12 m");
  assert.equal(tiltSummary(null, NOW), "Waiting for the desk…");
  assert.equal(revengeLine(view(), NOW), null);
  const cap = view({ config: config({ mode: "hard", revenge_multiplier: 2 }), revenge: { active: true, until_ms: NOW + 90_000, base_usd: 200, max_entry_usd: 400, coin: "ETH" } });
  assert.equal(revengeLine(cap, NOW), "Size limit: an entry over $400 is held back for 1:30 (2x the $200 trade on ETH that lost).");
  assert.equal(revengeLine(cap, NOW + 90_000), null);
  assert.equal(blockedLine(view()), null);
  assert.equal(blockedLine(view({ blocked: 1, last_block: "Tilt Guard: new entries are locked" })), "1 entry held back: Tilt Guard: new entries are locked");
  assert.equal(blockedLine(view({ blocked: 3 })), "3 entries held back");
});

test("the form shows a limit that is off with what it starts with, and gives back exactly what it was given", () => {
  const off = draftOf(DEFAULT_TILT_CONFIG);
  assert.deepEqual([off.mode, off.usdOn, off.pctOn, off.streakOn, off.multOn], ["off", false, false, false, false]);
  assert.deepEqual([off.usd, off.pct, off.streak, off.mult, off.windowMin, off.cooldownMin, off.hour], ["50", "2", "3", "2", "30", "30", "0"]);
  assert.deepEqual(configOf(off), DEFAULT_TILT_CONFIG, "nothing typed, nothing changed");
  const full = config({ mode: "hard", daily_max_loss_usd: 75.5, daily_max_loss_pct: 3, max_consecutive_losses: 4, revenge_multiplier: 1.5, revenge_window_min: 45, cooldown_min: 90, day_start_utc_hour: 13 });
  assert.deepEqual(configOf(draftOf(full)), full);
  // a switch off is `null`, whatever the field holds
  const drafted = { ...draftOf(full), usdOn: false, streakOn: false };
  const sent = configOf(drafted);
  assert.equal(sent.daily_max_loss_usd, null);
  assert.equal(sent.max_consecutive_losses, null);
  assert.equal(sent.daily_max_loss_pct, 3);
  assert.equal(sameConfig(full, { ...full }), true);
  assert.equal(sameConfig(full, { ...full, cooldown_min: 91 }), false);
  assert.equal(sameConfig(full, { ...full, daily_max_loss_pct: null }), false);
});

test("the form refuses what the core refuses, in the core's words, field by field", () => {
  const base = draftOf(config({ mode: "soft", daily_max_loss_usd: 50, daily_max_loss_pct: 2, max_consecutive_losses: 3, revenge_multiplier: 2 }));
  assert.deepEqual(draftProblems(base), {});
  assert.equal(draftProblem(base), null);
  const bad = (change, key) => draftProblems({ ...base, ...change })[key];
  assert.equal(bad({ usd: "0.5" }, "usd"), "the daily loss limit is between $1 and $10000000");
  assert.equal(bad({ usd: "10000001" }, "usd"), "the daily loss limit is between $1 and $10000000");
  assert.equal(bad({ usd: "" }, "usd"), "the daily loss limit is between $1 and $10000000");
  assert.equal(bad({ usd: "abc" }, "usd"), "the daily loss limit is between $1 and $10000000");
  assert.equal(bad({ usd: "1" }, "usd"), undefined, "$1 is the lowest it takes");
  assert.equal(bad({ usd: "10000000" }, "usd"), undefined);
  assert.equal(bad({ pct: "0.05" }, "pct"), "the daily loss limit in percent is between 0.1 and 100");
  assert.equal(bad({ pct: "100.5" }, "pct"), "the daily loss limit in percent is between 0.1 and 100");
  assert.equal(bad({ pct: "0.1" }, "pct"), undefined);
  assert.equal(bad({ pct: "100" }, "pct"), undefined);
  assert.equal(bad({ streak: "0" }, "streak"), "the losing streak limit is between 1 and 50 trades");
  assert.equal(bad({ streak: "51" }, "streak"), "the losing streak limit is between 1 and 50 trades");
  assert.equal(bad({ streak: "2.5" }, "streak"), "the losing streak limit is between 1 and 50 trades", "a count of trades is whole");
  assert.equal(bad({ streak: "50" }, "streak"), undefined);
  assert.equal(bad({ mult: "0.9" }, "mult"), "the size multiplier after a loss is between 1 and 20");
  assert.equal(bad({ mult: "21" }, "mult"), "the size multiplier after a loss is between 1 and 20");
  assert.equal(bad({ mult: "1" }, "mult"), undefined);
  assert.equal(bad({ mult: "20" }, "mult"), undefined);
  assert.equal(bad({ windowMin: "0" }, "windowMin"), "the size limit after a loss holds for 1 to 1440 minutes");
  assert.equal(bad({ windowMin: "1441" }, "windowMin"), "the size limit after a loss holds for 1 to 1440 minutes");
  assert.equal(bad({ cooldownMin: "0" }, "cooldownMin"), "the cooldown is between 1 and 1440 minutes");
  assert.equal(bad({ cooldownMin: "1440" }, "cooldownMin"), undefined);
  assert.equal(bad({ hour: "24" }, "hour"), "the day starts at an hour between 0 and 23 (UTC)");
  assert.equal(bad({ hour: "-1" }, "hour"), "the day starts at an hour between 0 and 23 (UTC)");
  assert.equal(bad({ hour: "23" }, "hour"), undefined);
  // a limit that is off is not checked, its text may be anything
  assert.equal(draftProblem({ ...base, usdOn: false, usd: "junk" }), null);
  assert.equal(configOf({ ...base, usd: "junk" }), null, "nothing is sent while a field is wrong");
  assert.equal(draftProblem({ ...base, usd: "junk", hour: "99" }), "the daily loss limit is between $1 and $10000000", "the first problem is the topmost field's");
});

test("while a hard lock runs the settings can be tightened and not loosened, in the core's words", () => {
  const hard = config({ mode: "hard", daily_max_loss_usd: 50, daily_max_loss_pct: 5, max_consecutive_losses: 3, revenge_multiplier: 2, revenge_window_min: 30, cooldown_min: 30 });
  const running = lock();
  // tightening goes through
  assert.equal(lockedProblem(hard, running, { ...hard, daily_max_loss_usd: 40 }, NOW), null);
  assert.equal(lockedProblem(hard, running, { ...hard, cooldown_min: 60 }, NOW), null);
  assert.equal(lockedProblem(hard, running, { ...hard, revenge_multiplier: 1.5 }, NOW), null);
  assert.equal(lockedProblem(hard, running, { ...hard, max_consecutive_losses: 2 }, NOW), null);
  assert.equal(lockedProblem(hard, running, { ...hard, revenge_window_min: 60 }, NOW), null);
  assert.equal(lockedProblem(hard, running, hard, NOW), null, "no change is no loosening");
  // loosening is refused, each with the word of what it loosens
  const words = (next) => lockedProblem(hard, running, next, NOW);
  assert.equal(words({ ...hard, cooldown_min: 10 }), "Tilt Guard is locked for 12:34 more: the cooldown can be tightened, not loosened, until the lock ends");
  assert.equal(words({ ...hard, mode: "soft" }), "Tilt Guard is locked for 12:34 more: the mode can be tightened, not loosened, until the lock ends");
  assert.equal(words({ ...hard, mode: "off" }), "Tilt Guard is locked for 12:34 more: the mode can be tightened, not loosened, until the lock ends");
  assert.match(words({ ...hard, daily_max_loss_usd: 60 }), /: the daily loss limit can be tightened/);
  assert.match(words({ ...hard, daily_max_loss_usd: null }), /: the daily loss limit can be tightened/, "taking a limit off is loosening it");
  assert.match(words({ ...hard, daily_max_loss_pct: 6 }), /: the daily loss limit in percent can be tightened/);
  assert.match(words({ ...hard, max_consecutive_losses: 4 }), /: the losing streak limit can be tightened/);
  assert.match(words({ ...hard, revenge_multiplier: 3 }), /: the size multiplier after a loss can be tightened/);
  assert.match(words({ ...hard, revenge_window_min: 10 }), /: the window of the size limit can be tightened/);
  assert.match(words({ ...hard, day_start_utc_hour: 6 }), /: the hour the day starts can be tightened/);
  assert.equal(loosened(hard, { ...hard, daily_max_loss_usd: 50, cooldown_min: 30 }), null);
  // a limit that was off may be switched on, never the other way
  const open = { ...hard, daily_max_loss_pct: null };
  assert.equal(lockedProblem(open, running, { ...open, daily_max_loss_pct: 3 }, NOW), null);
  // no lock, a soft guard, a lock that is over: free
  assert.equal(lockedProblem(hard, null, { ...hard, mode: "off" }, NOW), null);
  assert.equal(lockedProblem({ ...hard, mode: "soft" }, lock({ enforced: false }), { ...hard, mode: "off" }, NOW), null);
  assert.equal(lockedProblem(hard, lock({ until_ms: NOW - 1 }), { ...hard, mode: "off" }, NOW), null);
  // the time in the words is what is left now
  assert.match(lockedProblem(hard, running, { ...hard, cooldown_min: 1 }, NOW + 60_000), /^Tilt Guard is locked for 11:34 more/);
});

test("turning Hard on asks once: from Off or from Soft, never when it already is", () => {
  const hard = config({ mode: "hard" });
  assert.equal(needsHardConfirm(config({ mode: "off" }), hard), true);
  assert.equal(needsHardConfirm(config({ mode: "soft" }), hard), true);
  assert.equal(needsHardConfirm(hard, hard), false);
  assert.equal(needsHardConfirm(hard, config({ mode: "soft" })), false);
  assert.equal(needsHardConfirm(config({ mode: "off" }), config({ mode: "soft" })), false);
  assert.equal(HARD_WARNING, "A hard lock cannot be lifted from the desk until it ends.");
});

test("three modes with a line each, and a help that says what the guard never refuses", () => {
  assert.deepEqual(TILT_MODES.map((m) => m.id), ["off", "soft", "hard"]);
  assert.deepEqual(TILT_MODES.map((m) => m.label), ["Off", "Soft", "Hard"]);
  assert.ok(TILT_MODES.every((m) => m.line.length > 10));
  const help = TILT_HELP.join(" ");
  for (const word of ["Daily Max Loss", "Max Consecutive Losses", "Revenge Size Multiplier Guard", "Soft", "Hard", "CANCEL ALL", "FLATTEN ALL", "reduce-only", "off by default"]) assert.ok(help.includes(word), word);
});

test("the answer of the desk is a view when it has the parts of one, and nothing otherwise", () => {
  assert.ok(readTilt(view()));
  for (const damaged of [null, undefined, 0, "x", [], {}, { mode: "hard" }, { ...view(), mode: "loud" }, { ...view(), config: null }, { ...view(), day: undefined }]) assert.equal(readTilt(damaged), null, JSON.stringify(damaged));
});

test("an order that only takes exposure off is never asked about (the core's tilt_reduces)", () => {
  assert.equal(reducesPosition({ reduceOnly: true, isBuy: true, position: 0 }), true, "reduce-only whatever the side");
  assert.equal(reducesPosition({ spot: true, isBuy: false, position: 0 }), true, "a sell of spot tokens");
  assert.equal(reducesPosition({ spot: true, isBuy: true, position: 0 }), false, "a buy of spot tokens");
  assert.equal(reducesPosition({ isBuy: false, position: 2, size: 1 }), true, "a sell against a long, smaller");
  assert.equal(reducesPosition({ isBuy: false, position: 2, size: 2 }), true, "exactly the position");
  assert.equal(reducesPosition({ isBuy: false, position: 2, size: 2.5 }), false, "larger than the position flips it");
  assert.equal(reducesPosition({ isBuy: true, position: -2, size: 1 }), true, "a buy against a short");
  assert.equal(reducesPosition({ isBuy: true, position: 2, size: 1 }), false, "the same side adds");
  assert.equal(reducesPosition({ isBuy: true, position: 0, size: 1 }), false, "no position: an entry");
  assert.equal(reducesPosition({ isBuy: false, position: 2 }), true, "a form without a size leaves the refusal to the core");
  assert.equal(reducesPosition({ isBuy: false, position: 2, size: null }), true);
  assert.equal(reducesPosition({ isBuy: false, position: Number.NaN, size: 1 }), false);
});

test("Toggle Tilt Guard: Off turns Soft on, Soft turns it off, and a Hard guard is never turned off from the palette", () => {
  const off = tiltToggle(view({ mode: "off", config: config({ mode: "off", daily_max_loss_usd: 50 }) }), NOW);
  assert.deepEqual([off.next, off.label, off.disabled], ["soft", "Toggle Tilt Guard on (soft)", null]);
  assert.match(off.hint, /^off now · Soft warns and refuses nothing$/);
  assert.match(tiltToggle(view({ mode: "off", config: config({ mode: "off" }) }), NOW).hint, /no limit set yet/, "it says when Soft would check nothing");
  assert.equal(hasLimits(config()), false);
  assert.equal(hasLimits(config({ revenge_multiplier: 2 })), true);
  const soft = tiltToggle(view({ mode: "soft", config: config({ mode: "soft", daily_max_loss_usd: 50 }) }), NOW);
  assert.deepEqual([soft.next, soft.label, soft.disabled], ["off", "Toggle Tilt Guard off", null]);
  // a soft lock does not hold the mode: only a hard one does
  assert.equal(tiltToggle(view({ mode: "soft", lock: lock({ enforced: false }) }), NOW).next, "off");
  // Hard, no lock: not from here; the words say where it is changed
  const hard = tiltToggle(view(), NOW);
  assert.deepEqual([hard.next, hard.label], [null, "Toggle Tilt Guard"]);
  assert.equal(hard.disabled, "a hard Tilt Guard is not turned off from the palette: change its mode in Setup, Risk & Execution");
  // Hard with a lock running: the core's own refusal words
  assert.equal(tiltToggle(view({ lock: lock() }), NOW).disabled, "Tilt Guard is locked for 12:34 more: the mode can be tightened, not loosened, until the lock ends");
  assert.equal(tiltToggle(view({ lock: lock() }), NOW + 34_000).disabled, "Tilt Guard is locked for 12:00 more: the mode can be tightened, not loosened, until the lock ends");
  // a lock that has passed holds nothing
  assert.match(tiltToggle(view({ lock: lock() }), NOW + 900_000).disabled, /^a hard Tilt Guard is not turned off from the palette/);
  // nothing to toggle before the desk has said, or from an engine without the guard
  for (const nothing of [null, undefined, { ...view(), mode: "paranoid" }]) {
    const wait = tiltToggle(nothing, NOW);
    assert.deepEqual([wait.next, wait.disabled], [null, "waiting for the desk: an older engine has no Tilt Guard"]);
  }
});

test("the trade limit and the closing time of the form: a time as a clock, the core's words, both ways", () => {
  const draft = { ...draftOf(DEFAULT_TILT_CONFIG), mode: "hard", tradesOn: true, trades: "8", closeOn: true, close: "21:30", closePositions: false };
  const config = configOf(draft);
  assert.deepEqual([config.max_trades_day, config.close_at_utc_min, config.close_positions], [8, 1290, false]);
  assert.deepEqual(draftOf(config), draft);
  assert.ok(hasLimits(config));
  for (const close of ["", "24:00", "9", "12:60"]) assert.match(draftProblems({ ...draft, close }).close, /between 00:00 and 23:59/);
  assert.match(draftProblems({ ...draft, close: "0:00" }).close, /the moment the day starts/);
  assert.match(draftProblems({ ...draft, trades: "0" }).trades, /between 1 and 1000/);
  assert.equal(loosened(config, { ...config, max_trades_day: 9 }), "the limit of trades a day");
  assert.equal(loosened(config, { ...config, close_at_utc_min: null }), "the closing time");
  assert.equal(loosened(config, { ...config, close_positions: true }), null);
});

test("the usual limits: one press turns them on in soft mode and leaves a hard guard hard", () => {
  const preset = configOf(withPreset(draftOf(DEFAULT_TILT_CONFIG)));
  assert.deepEqual([preset.mode, preset.daily_max_loss_pct, preset.max_consecutive_losses, preset.cooldown_min, preset.revenge_multiplier], ["soft", 2, 3, 30, 1]);
  assert.equal(withPreset({ ...draftOf(DEFAULT_TILT_CONFIG), mode: "hard" }).mode, "hard");
});
