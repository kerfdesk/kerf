// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The leading markets of the read-only feeds on the sandbox's simulated core, for the `reference_move` trigger of the rules: the
// same window math as the desk's (crates/hl-engines/src/ref_move.rs): the move over a window is the distance from the lowest (or
// highest) mid inside it to the latest one, and a leader that went quiet has no reading. The sandbox reads no other venue: its
// quotes are made up from the simulated market (./rules.ts feeds them).

import type { MoveDirection, RefVenue } from "../types";

export const FEEDS: readonly Exclude<RefVenue, "any">[] = ["binance", "coinbase", "bybit", "okx"];
export const MAX_WINDOW_MS = 30_000;
const STALE_MS = 3_000;

interface Sample {
  t: number;
  mid: number;
}

export interface MoveReading {
  up: number;
  down: number;
  last: number;
}

export class RefTrack {
  private samples: Sample[] = [];

  push(t: number, mid: number): void {
    if (!(Number.isFinite(mid) && mid > 0)) return;
    const at = Math.max(t, this.samples[this.samples.length - 1]?.t ?? 0);
    this.samples.push({ t: at, mid });
    while (this.samples.length > 0 && this.samples[0].t + MAX_WINDOW_MS + 25 < at) this.samples.shift();
  }

  reading(now: number, windowMs: number): MoveReading | null {
    const last = this.samples[this.samples.length - 1];
    if (!last) return null;
    if (now - last.t > Math.max(windowMs, STALE_MS)) return null;
    const from = now - windowMs;
    let lo = last.mid;
    let hi = last.mid;
    for (let i = this.samples.length - 1; i >= 0 && this.samples[i].t >= from; i -= 1) {
      lo = Math.min(lo, this.samples[i].mid);
      hi = Math.max(hi, this.samples[i].mid);
    }
    return { up: (last.mid / lo - 1) * 10_000, down: (1 - last.mid / hi) * 10_000, last: last.mid };
  }
}

export const moved = (reading: MoveReading, direction: MoveDirection): number => (direction === "up" ? reading.up : direction === "down" ? reading.down : Math.max(reading.up, reading.down));

export const signed = (reading: MoveReading, direction: MoveDirection): number => (direction === "up" ? reading.up : direction === "down" ? -reading.down : reading.up >= reading.down ? reading.up : -reading.down);

export class RefBoard {
  allowed = false;
  private tracks = new Map<string, RefTrack>();

  setAllowed(on: boolean): void {
    if (!on) this.tracks.clear();
    this.allowed = on;
  }

  push(venue: Exclude<RefVenue, "any">, coin: string, t: number, mid: number): void {
    if (!this.allowed) return;
    const key = `${venue}|${coin}`;
    let track = this.tracks.get(key);
    if (!track) {
      track = new RefTrack();
      this.tracks.set(key, track);
    }
    track.push(t, mid);
  }

  keepOnly(wanted: ReadonlySet<string>): void {
    for (const key of [...this.tracks.keys()]) if (!wanted.has(key)) this.tracks.delete(key);
  }

  /** The venue of the trigger that moved most in its direction, with its reading. */
  best(venue: RefVenue, coin: string, direction: MoveDirection, now: number, windowMs: number): { venue: Exclude<RefVenue, "any">; reading: MoveReading } | null {
    let best: { venue: Exclude<RefVenue, "any">; reading: MoveReading } | null = null;
    for (const feed of FEEDS) {
      if (venue !== "any" && venue !== feed) continue;
      const reading = this.tracks.get(`${feed}|${coin}`)?.reading(now, windowMs);
      if (!reading) continue;
      if (!best || moved(reading, direction) > moved(best.reading, direction)) best = { venue: feed, reading };
    }
    return best;
  }
}
