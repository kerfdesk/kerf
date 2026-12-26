// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// PAPER keeps no account between starts: every start of KERF in PAPER begins on a new account, with no position, no order and no task of the one before.
// The desk came back with $10,000 while the bar said "Today -$3.11", and nothing said why (the live walk of 1.3.0, L-15). The core counts the day of a
// PAPER desk from the account of this start and says when it began and whether the desk had traded before (`tilt.account`); the page says it once, in
// one line, and the Today figure's hint names what it counts. Keeping PAPER positions across a restart is a feature of a later version.
import type { TiltView } from "./types";

/** The account of a PAPER desk, as the core's Tilt Guard view carries it (a core older than 1.3.0 sends none). */
export type FreshAccount = NonNullable<TiltView["account"]>;

/** The one line after a start. Null: nothing to say (not PAPER, no trade before this account, the balance not known yet). */
export function paperFreshLine(account: FreshAccount | null | undefined, equity: number | null | undefined, usd: (value: number) => string): string | null {
  if (!account || !account.earlier_trades) return null;
  if (equity === null || equity === undefined || !Number.isFinite(equity) || equity <= 0) return null;
  return `Paper starts fresh at ${usd(equity)}. Earlier trades stay in Review.`;
}

/** Said once for each start, in each browser: the key holds the start it was last said for. */
export const PAPER_FRESH_KEY = "kerf.paperFreshSaid";

export function paperFreshDue(account: FreshAccount | null | undefined, said: string | null): boolean {
  return Boolean(account?.earlier_trades) && said !== String(account?.since_ms);
}

/** The account began after the day did: the day's figure is the account's, not the whole day's. */
export const youngerThanTheDay = (tilt: Pick<TiltView, "account" | "day"> | null | undefined): boolean => Boolean(tilt?.account && tilt.account.since_ms > tilt.day.start_ms);

/** What the Today figure counts on such a desk. `clock` writes a moment as the desk's clock does. */
export const paperDayHint = (account: FreshAccount, clock: (ms: number) => string): string =>
  `What this Paper account made since it began at ${clock(account.since_ms)}, after fees. Paper starts fresh with every start of KERF: earlier trades stay in Review.`;

/** The stopped screen of a PAPER desk: what ends with it (`open`: something was open), and what the next start has. */
export const paperKeepsNothing = (open: boolean): string =>
  (open ? "Paper keeps none of it: positions, orders and tasks end with this KERF. " : "") + "The next start has a fresh Paper account; the trades stay in Review.";
