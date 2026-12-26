// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// When a failed panel is put up again by itself (components/PanelBoundary.tsx). No DOM and no React in here: tests/fit-settle.test.mjs.

/**
 * React's stop of a render that feeds itself: "Maximum update depth exceeded" (error #185 in a production build). Nothing in the panel's data is
 * wrong then: a measurement went back and forth, and the same panel put up again is as a rule whole.
 */
export function isUpdateLoop(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /Maximum update depth exceeded|Minified React error #185(?!\d)/.test(text);
}

/** How long a panel that stopped at an update loop stays down before it is put up again by itself. */
export const RESTART_AFTER_MS = 300;
/** One restart, then the card: a panel that fails again inside this time stays failed until somebody presses Try again. */
export const RESTART_ONCE_PER_MS = 60_000;

/** Whether a failure is answered with a restart: an update loop, and no restart of this panel in the last `RESTART_ONCE_PER_MS`. */
export function restartsItself(error: unknown, now: number, restartedAt: number | null): boolean {
  return isUpdateLoop(error) && (restartedAt === null || now - restartedAt >= RESTART_ONCE_PER_MS);
}
