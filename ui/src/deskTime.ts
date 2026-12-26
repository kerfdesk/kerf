// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One time for the whole desk (v1.3.1): the clock of this computer, or UTC. Execution, the Journal, Bots, Rules, the axis of Results and every tooltip
// write a time through these functions, so a line of a table and a candle of the chart are the same moment by the same clock. The choice is the row
// "Time" of Setup, Workspace: the settings section `clock` ({"v": 1, "zone": "local" | "utc"}), heard by every window of the desk; Local to start with.
// What does not follow it, and says UTC beside it: the files (CSV, JSON), the days and where they begin (Day starts), the hours of Costs, the picture
// made by Share, and the start of a replay, which is typed in UTC.
// No component in here. Erasable TypeScript only. Tests: tests/v131-desk-time.test.mjs, tests/v131-desk-time-visual.test.mjs.

import { useSyncExternalStore } from "react";
import { clockZone } from "./clockZone.ts";
import { prefsStore, type Section } from "./prefsStore.ts";

export type DeskZone = "local" | "utc";
export const DESK_ZONES: readonly DeskZone[] = ["local", "utc"];
export const CLOCK_SECTION = "clock";

/** The section as it was saved, read leniently: anything this page does not know is Local. */
export function parseDeskZone(section: unknown): DeskZone {
  if (typeof section !== "object" || section === null || (section as Section).v !== 1) return "local";
  return (section as Section).zone === "utc" ? "utc" : "local";
}

export const currentDeskZone = (): DeskZone => parseDeskZone(prefsStore.get(CLOCK_SECTION));

/** Keeps the choice (and every open window follows it). */
export function saveDeskZone(zone: DeskZone): void {
  prefsStore.save(CLOCK_SECTION, { v: 1, zone });
}

/** The choice, for a component: it draws its times again when the choice changes. A memoized row needs it, the rest is drawn again anyway. */
export function useDeskZone(): DeskZone {
  return useSyncExternalStore(prefsStore.subscribe, currentDeskZone);
}

/** Minutes east of UTC at that moment: the offset of the moment itself, so a line from before the clocks changed keeps its hour. */
export const deskOffsetMin = (ms: number, zone: DeskZone = currentDeskZone()): number => (zone === "utc" ? 0 : -new Date(ms).getTimezoneOffset());

/** "2026-12-23T14:03:07.250": the moment by the desk's clock, in ISO's order; null for what is not a moment. */
function iso(ms: number, zone?: DeskZone): string | null {
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms + deskOffsetMin(ms, zone) * 60_000);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

const NONE = "—";

/** "14:03:07" */
export const deskClock = (ms: number, zone?: DeskZone): string => iso(ms, zone)?.slice(11, 19) ?? NONE;
/** "14:03:07.250" */
export const deskClockMs = (ms: number, zone?: DeskZone): string => iso(ms, zone)?.slice(11, 23) ?? NONE;
/** "14:03" */
export const deskMinute = (ms: number, zone?: DeskZone): string => iso(ms, zone)?.slice(11, 16) ?? NONE;
/** "2026-12-23": the date by the desk's clock (a day of the results is another thing: it begins at Day starts, in UTC) */
export const deskDate = (ms: number, zone?: DeskZone): string => iso(ms, zone)?.slice(0, 10) ?? NONE;
/** "23.12" */
export function deskDayMonth(ms: number, zone?: DeskZone): string {
  const at = iso(ms, zone);
  return at === null ? NONE : `${at.slice(8, 10)}.${at.slice(5, 7)}`;
}
/** "23.12 14:03" */
export const deskStamp = (ms: number, zone?: DeskZone): string => (Number.isFinite(ms) ? `${deskDayMonth(ms, zone)} ${deskMinute(ms, zone)}` : NONE);

/** The name of the desk's clock at that moment: "UTC+3", "UTC". */
export const deskZoneName = (ms: number = Date.now(), zone?: DeskZone): string => clockZone(deskOffsetMin(ms, zone));
/** "2026-12-23 14:03 UTC+3": a moment that stands alone and says its clock */
export const deskMoment = (ms: number, zone?: DeskZone): string => (Number.isFinite(ms) ? `${deskDate(ms, zone)} ${deskMinute(ms, zone)} ${deskZoneName(ms, zone)}` : NONE);
/** The head of a column of times: "Time, UTC+3". */
export const deskTimeHead = (zone?: DeskZone): string => `Time, ${deskZoneName(Date.now(), zone)}`;
/** The tooltip of that head. */
export const deskTimeTip = (zone: DeskZone = currentDeskZone()): string =>
  zone === "utc" ? "The desk's time is UTC: Setup, Workspace, Time." : `The time of this computer (${deskZoneName(Date.now(), zone)}). Setup, Workspace, Time changes it to UTC.`;
