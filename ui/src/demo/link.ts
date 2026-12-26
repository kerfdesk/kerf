// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The round trips of the sandbox's simulated link (v1.2.0, CONTRACTS.md C6): `state.rtt`, from the last acknowledgements and the last pings of
// the simulated trading socket. The simulated link is fast (about 110 ms to acknowledge, 40 ms a ping), so `high` is false until a test
// slows it with `setRtt` (`window.__KERF_SANDBOX__.rtt`). The samples are made from hashes of the clock, never from the desk's random
// streams, so the market a seed gives does not change. No DOM, erasable TypeScript only (no parameter properties).

import { RTT_HIGH_MS, RTT_SLOW_MS } from "../rttLevel.ts";
import type { RttView } from "../types";
import { hash01 } from "./rng.ts";

/** the windows of the core: the last 20 acknowledgements and the last 10 pings */
const ACK_WINDOW = 20;
const PING_WINDOW = 10;
/** fewer samples than this and a median is not told */
const ACK_MIN = 3;
const PING_MIN = 5;
/** `high`: the median acknowledgement from this figure on, or the last five pings all from the other (v1.2.3: 250-400 ms is normal outside Asia, so 600 ms) */
const ACK_HIGH_MS = RTT_HIGH_MS;
const PING_HIGH_MS = RTT_HIGH_MS;
const PING_RUN = 5;

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const tenth = (value: number): number => Math.round(value * 10) / 10;

export class SimLink {
  private acks: number[] = [];
  private pings: number[] = [];
  /** a test's own round trips, ms; null: the simulated link's */
  private ackSet: number | null = null;
  private wsSet: number | null = null;

  constructor(seed: number) {
    // a desk starts with its windows full, as one that has been trading for a minute
    for (let i = 0; i < ACK_WINDOW; i += 1) this.acks.push(SimLink.ackAt(i, seed));
    for (let i = 0; i < PING_WINDOW; i += 1) this.pings.push(SimLink.pingAt(i, seed));
  }

  /** the acknowledgement the simulated link gives at a point of its clock (the `api_rtt_ms` of the state) */
  static ackAt(clock: number, seed: number): number {
    return 112 + 21 * hash01(clock, 2, seed);
  }

  /** the ping of the trading socket at a point of its clock (the `ws.rtt_ms` of the state) */
  static pingAt(clock: number, seed: number): number {
    return 38 + 9 * hash01(clock, 1, seed);
  }

  /** the figures the state's `api_rtt_ms` and `ws.rtt_ms` print: a test's own, or the simulated link's */
  ackNow(tick: number, seed: number): number {
    return this.ackSet ?? SimLink.ackAt(tick >> 5, seed);
  }

  wsNow(tick: number, seed: number): number {
    return this.wsSet ?? SimLink.pingAt(tick >> 3, seed);
  }

  /** One ping a second and one acknowledgement every two seconds of the simulated clock (a tick is 125 ms). */
  sample(tick: number, seed: number): void {
    if (tick % 8 === 0) {
      this.pings.push(this.wsNow(tick, seed));
      if (this.pings.length > PING_WINDOW) this.pings.shift();
    }
    if (tick % 16 === 0) {
      this.acks.push(this.ackNow(tick, seed));
      if (this.acks.length > ACK_WINDOW) this.acks.shift();
    }
  }

  /**
   * Test hook: the round trips the simulated link has from now on. A figure fills its whole window at once, so the very next state says
   * it; `null` gives the simulated link's own back; a key left out is left as it is; `null` instead of the options resets both.
   */
  set(options: { ack_ms?: number | null; ws_ms?: number | null } | null, seed: number, tick: number): void {
    const asked = options ?? { ack_ms: null, ws_ms: null };
    if (asked.ack_ms !== undefined) {
      if (asked.ack_ms !== null && !(Number.isFinite(asked.ack_ms) && asked.ack_ms > 0)) throw new Error("ack_ms is a number of milliseconds above 0");
      this.ackSet = asked.ack_ms;
      this.acks = Array.from({ length: ACK_WINDOW }, () => this.ackNow(tick, seed));
    }
    if (asked.ws_ms !== undefined) {
      if (asked.ws_ms !== null && !(Number.isFinite(asked.ws_ms) && asked.ws_ms > 0)) throw new Error("ws_ms is a number of milliseconds above 0");
      this.wsSet = asked.ws_ms;
      this.pings = Array.from({ length: PING_WINDOW }, () => this.wsNow(tick, seed));
    }
  }

  view(): RttView {
    const ack = this.acks.length >= ACK_MIN ? tenth(median(this.acks)) : null;
    const ws = this.pings.length >= PING_MIN ? tenth(median(this.pings)) : null;
    const slowAck = ack !== null && ack >= ACK_HIGH_MS;
    const slowPings = this.pings.length >= PING_RUN && this.pings.slice(-PING_RUN).every((ping) => ping >= PING_HIGH_MS);
    const high = slowAck || slowPings;
    // the badge prints the acknowledgement when it is the slow one, else the socket's, else whichever there is
    const shown = high ? (slowAck ? ack : ws) : (ack ?? ws);
    const shownMs = shown === null ? null : Math.round(shown);
    return {
      ack_p50_ms: ack,
      ack_samples: this.acks.length,
      ws_p50_ms: ws,
      ws_samples: this.pings.length,
      high,
      shown_ms: shownMs,
      text: high && shownMs !== null ? `${shownMs >= RTT_SLOW_MS ? "Slow" : "High RTT"} (~${shownMs} ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses` : null,
    };
  }
}
