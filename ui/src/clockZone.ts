// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The zone a clock of the desk is in, for the head of a column of times (v1.3.1). Which clock the desk is in, Local or UTC,
// is src/deskTime.ts; every head of times names it. A time that does not say its zone was read as the other one (a newcomer, 23.12).
// No DOM and no React in here. Erasable TypeScript only.

/** "UTC+3", "UTC", "UTC−5:30": the offset of the computer's clock from UTC (`offsetMin` is minutes east of UTC; the browser's own by default). */
export function clockZone(offsetMin: number = -new Date().getTimezoneOffset()): string {
  if (!Number.isFinite(offsetMin) || offsetMin === 0) return "UTC";
  const all = Math.abs(Math.round(offsetMin));
  const hours = Math.floor(all / 60);
  const minutes = all % 60;
  return `UTC${offsetMin > 0 ? "+" : "−"}${hours}${minutes ? `:${String(minutes).padStart(2, "0")}` : ""}`;
}

/** The head of a column of times: "Time, UTC+3". */
export const timeHead = (offsetMin?: number): string => `Time, ${clockZone(offsetMin)}`;
