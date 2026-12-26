// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The hold of the Anti-Snipe actions on the sandbox's simulated desk (the desk's own: crates/kerf/src/core_snipe.rs): `pause_smart_maker`
// holds every Smart Maker for N seconds, `cancel_makers` holds the markets of its scope for a moment (the resting quote is pulled,
// nothing new is posted), and a new Smart Maker asked for meanwhile is refused with the time that is left. The hold ends by itself.

import type { AntiSnipeView } from "../types";

/** A pulled quote is not posted again for this long. */
export const PULL_HOLD_MS = 2_000;

export class SimSnipe {
  private allUntil = 0;
  private by = "";
  private coins = new Map<string, number>();
  private starts = 0;
  reactionUs: number | null = null;

  /** Whether the Smart Makers of this market are held now. */
  holds(coin: string, now: number): boolean {
    return now < this.allUntil || (this.coins.get(coin) ?? 0) > now;
  }

  /** Why a new quote on this market is refused while it is held. */
  refusal(coin: string, now: number): string | null {
    const until = now < this.allUntil ? this.allUntil : (this.coins.get(coin) ?? 0);
    if (until <= now) return null;
    const left = Math.max(1, Math.ceil((until - now) / 1000));
    return `Anti-Snipe is holding new quotes for ${left} more s (${this.by}): they go on by themselves`;
  }

  pause(seconds: number, by: string, now: number): void {
    if (now >= this.allUntil) this.starts += 1;
    this.allUntil = Math.max(this.allUntil, now + seconds * 1000);
    this.by = by;
  }

  pull(coins: Iterable<string>, by: string, now: number): void {
    for (const coin of coins) this.coins.set(coin, now + PULL_HOLD_MS);
    this.by = by;
  }

  view(now: number): AntiSnipeView {
    const holding = now < this.allUntil;
    for (const [coin, until] of this.coins) if (until <= now) this.coins.delete(coin);
    return {
      holding,
      until_ms: holding ? this.allUntil : null,
      left_ms: holding ? this.allUntil - now : null,
      by: holding || this.coins.size > 0 ? this.by : null,
      pulled_markets: [...this.coins.keys()].sort(),
      starts: this.starts,
      reaction_us: this.reactionUs,
    };
  }
}
