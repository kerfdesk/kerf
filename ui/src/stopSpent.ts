// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The position of the ticket's market is closed, by whatever closed it (a button, Flatten all, its stop): the prices typed for its stop were that
// position's, and the ticket lets them go (src/store.ts `stopPricesSpent`). A market nobody held says nothing, and neither does another market or
// another desk. No DOM and no React here: tests/stop-spent.test.mjs.

/** What the ticket stands on: its market, whether the account holds a position there, and which desk said so. */
export interface Held {
  coin: string;
  held: boolean;
  desk: number;
}

export function heldOn(coin: string, positions: readonly { coin: string; szi: string }[], desk: number): Held {
  return { coin, held: positions.some((p) => p.coin === coin && Number(p.szi) !== 0), desk };
}

/** The position that was there a moment ago is there no more: same market, same desk. */
export function closedSince(before: Held | null, now: Held): boolean {
  return before !== null && before.held && !now.held && before.coin === now.coin && before.desk === now.desk;
}

/** Called once by a window: `spent` runs each time the position under its ticket has been closed. Returns what stops it. */
export function watchClosed(env: { subscribe(listener: () => void): () => void; now(): Held | null; spent(): void }): () => void {
  let last: Held | null = null;
  return env.subscribe(() => {
    const now = env.now();
    // a desk that says nothing at the moment has closed nothing
    if (now === null) return;
    const closed = closedSince(last, now);
    last = now;
    if (closed) env.spent();
  });
}
