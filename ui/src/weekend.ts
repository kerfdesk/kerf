// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The HIP-3 Guard's weekend schedule on the page: the countdown, the window editor's check and
// the sentence that says what is in force and why. The core decides what is in force and when it
// switches; the page counts down from the core's own clock (`state.now` of the latest frame),
// never from the browser's, which can disagree with it.

import { fmtCountdown } from "./format.ts";
import type { Guard, GuardProfile, GuardWeekend } from "./types";

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const MINUTE_MS = 60_000;
const DAY_MINUTES = 1_440;
const WEEK_MINUTES = 7 * DAY_MINUTES;
const WEEK_MS = WEEK_MINUTES * MINUTE_MS;
/** 1970-01-01 was a Thursday: the epoch lies three days into a week that starts on Monday. */
const EPOCH_INTO_WEEK_MS = 3 * DAY_MINUTES * MINUTE_MS;

const PROFILE_LABEL: Record<GuardProfile, string> = { standard: "Standard", weekend_strict: "Weekend strict", scalp: "Scalp" };

/**
 * The countdown of the AUTO mode: "Weekend strict in 3h 12m" outside the window, "Weekend strict
 * - ends in 1d 4h" inside it; null when the mode is not AUTO. `now` is the core's clock.
 */
export function weekendCountdown(weekend: GuardWeekend | undefined, now: number | undefined): string | null {
  if (!weekend || weekend.mode !== "auto") return null;
  if (weekend.next_change_ms == null || now == null) return "Weekend strict - waiting for the clock";
  const left = fmtCountdown(weekend.next_change_ms - now);
  return weekend.strict ? `Weekend strict - ends in ${left}` : `Weekend strict in ${left}`;
}

const DAY_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

/**
 * The minute of the week (Monday 00:00 = 0) of "Fri 20:45", read as the core reads it: three
 * letters or more of a weekday's English name, any case, and a 24-hour time. Null for anything else.
 */
export function weekMinute(text: string): number | null {
  const match = /^([A-Za-z]{3,})\s+(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const day = DAY_NAMES.findIndex((name) => name.startsWith(match[1].toLowerCase()));
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (day < 0 || hour > 23 || minute > 59) return null;
  return day * DAY_MINUTES + hour * 60 + minute;
}

/** "Fri 20:45" for a minute of the week. */
export function weekTimeText(minute: number): string {
  const m = ((Math.floor(minute) % WEEK_MINUTES) + WEEK_MINUTES) % WEEK_MINUTES;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${WEEKDAYS[Math.floor(m / DAY_MINUTES)]} ${pad(Math.floor((m % DAY_MINUTES) / 60))}:${pad(m % 60)}`;
}

/** "Sun 22:15" for an instant (ms since the epoch, UTC). */
export function weekTimeAt(ms: number): string {
  return weekTimeText(Math.floor((((ms + EPOCH_INTO_WEEK_MS) % WEEK_MS) + WEEK_MS) / MINUTE_MS));
}

/**
 * The weekly window from `start` (included) to `end` (excluded), in UTC, at the instant `now` (ms
 * since the epoch): whether it is open and when that changes next. It may wrap the end of the
 * week. Null for a window the core would refuse (unreadable or empty). The same rule as the core's.
 */
export function windowAt(start: string, end: string, now: number): { inside: boolean; nextChange: number } | null {
  const from = weekMinute(start);
  const to = weekMinute(end);
  if (from === null || to === null || from === to) return null;
  const length = ((to - from + WEEK_MINUTES) % WEEK_MINUTES) * MINUTE_MS;
  const intoWeek = (((now + EPOCH_INTO_WEEK_MS) % WEEK_MS) + WEEK_MS) % WEEK_MS;
  const since = (intoWeek - from * MINUTE_MS + WEEK_MS) % WEEK_MS;
  const inside = since < length;
  return { inside, nextChange: now + (inside ? length - since : WEEK_MS - since) };
}

/** How long the window is open each week: "2d 1h 30m", "4h", "1m". */
export function windowSpan(start: string, end: string): string | null {
  const from = weekMinute(start);
  const to = weekMinute(end);
  if (from === null || to === null || from === to) return null;
  const minutes = (to - from + WEEK_MINUTES) % WEEK_MINUTES;
  const parts = [
    [Math.floor(minutes / DAY_MINUTES), "d"],
    [Math.floor((minutes % DAY_MINUTES) / 60), "h"],
    [minutes % 60, "m"],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, unit]) => `${n}${unit}`)
    .join(" ");
}

/** The window editor as typed. */
export interface WindowDraft {
  startDay: Weekday;
  startTime: string;
  endDay: Weekday;
  endTime: string;
}

/** "Fri 20:45" (as the core sends it) for the editor. */
export function draftOf(start: string, end: string): WindowDraft {
  const split = (text: string): [Weekday, string] => {
    const minute = weekMinute(text);
    const [day, time] = weekTimeText(minute ?? 0).split(" ");
    return [day as Weekday, time];
  };
  const [startDay, startTime] = split(start);
  const [endDay, endTime] = split(end);
  return { startDay, startTime, endDay, endTime };
}

/** The typed window as the core takes it (`"Fri 20:45"`), or why the core would refuse it. */
export function checkWindow(draft: WindowDraft): { start: string; end: string } | { problem: string } {
  const read = (day: Weekday, time: string, which: string): number | string => {
    const typed = time.trim();
    const match = /^(\d{1,2}):(\d{2})$/.exec(typed);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return `${which} "${typed}" is not a time: write it like 20:45 (00:00 to 23:59, UTC).`;
    return WEEKDAYS.indexOf(day) * DAY_MINUTES + Number(match[1]) * 60 + Number(match[2]);
  };
  const from = read(draft.startDay, draft.startTime, "Start");
  if (typeof from === "string") return { problem: from };
  const to = read(draft.endDay, draft.endTime, "End");
  if (typeof to === "string") return { problem: to };
  const start = weekTimeText(from);
  const end = weekTimeText(to);
  if (from === to) return { problem: `The window is empty: it starts and ends at ${start} UTC. Set two different times.` };
  return { start, end };
}

function labelOf(profile: GuardProfile | null | undefined, custom: string): string {
  return profile ? PROFILE_LABEL[profile] : custom;
}

/** What is in force right now and why, in one or two plain sentences. */
export function inForceText(guard: Guard): string {
  const weekend = guard.weekend;
  if (!weekend) return `${labelOf(guard.profile, "Custom thresholds")} in force.`;
  const weekday = labelOf(weekend.weekday_profile, "your custom thresholds");
  const weekdayFirst = labelOf(weekend.weekday_profile, "Your custom thresholds");
  const comesBack = `${weekday} come${weekend.weekday_profile ? "s" : ""} back`;
  switch (weekend.mode) {
    case "off":
      return `${labelOf(guard.profile, "Custom thresholds")} in force. The calendar is ignored: what you pick stays until you pick another.`;
    case "on":
      return `Weekend strict in force until you switch it off. Then ${comesBack}.`;
    case "auto":
      if (weekend.next_change_ms == null) return `${weekdayFirst} in force until the desk has read the clock.`;
      if (weekend.strict) return `Weekend strict in force: the weekend window runs until ${weekend.end} UTC. Then ${comesBack}; Standard or Scalp picked now is what comes back.`;
      return `${weekdayFirst} in force. Weekend strict from ${weekend.start} to ${weekend.end} UTC, every week.`;
  }
}

/** The tooltip of the countdown: the schedule, and that it is UTC only. */
export function weekendTitle(weekend: GuardWeekend | undefined, clickable = true): string {
  if (!weekend) return "";
  const schedule = `HIP-3 Guard, weekend mode AUTO: Weekend strict every week from ${weekend.start} to ${weekend.end} UTC (no time zones, no daylight saving; exchange holidays are not known).`;
  return clickable ? `${schedule} Click to open the HIP-3 GUARD tab.` : schedule;
}
