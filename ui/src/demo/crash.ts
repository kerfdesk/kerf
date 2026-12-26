// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Crash Mode on the sandbox's simulated core: the surge detector of the desk (crates/kerf/src/core_crash.rs: market data events a second
// against a slow baseline, a floor, a hold to enter, a quiet time to leave), the person's choice (`GET` / `POST /api/crash-mode`), and
// a storm generator for the tests: `storm(50)` multiplies the simulated market data (book updates, prints, the pulse and the candle)
// by 50, which the desk's detector then calls a storm and the page's Crash Mode answers. The generator is a test switch of this file;
// nothing in the page sets it, and the website's /demo never turns it on by itself.

import type { CrashModeView } from "../types";

type Json = Record<string, unknown>;

export interface CrashHost {
  now(): number;
  refuse(message: string): never;
  /** the messages of one tick of market data of the selected market: a book, the prints, the pulse, the candle */
  burst(): Json[];
  /** the desk sends them to the page */
  send(message: Json): void;
}

const RING_MS = 1_000;
const FLOOR = 250;
const RATIO = 4;
const MIN_BASE = 20;
const ENTER_HOLD_MS = 300;
const LEAVE_QUIET_MS = 8_000;
/** a calm sandbox: a book and a print or two on every 125 ms tick, about this many events a second */
const CALM_RATE = 12;

export class SimCrash {
  private host: CrashHost;
  private factor = 1;
  private mode: "auto" | "off" = "auto";
  private on = false;
  private since: number | null = null;
  private events: { t: number; n: number }[] = [];
  private total = 0;
  private starts = 0;
  private above: number | null = null;
  private quiet: number | null = null;
  private baseline = CALM_RATE;
  private rate = 0;

  constructor(host: CrashHost) {
    this.host = host;
  }

  handles(method: string, path: string): boolean {
    return path === "/api/crash-mode" && (method === "GET" || method === "POST");
  }

  request(method: string, _path: string, body: Json): CrashModeView {
    if (method === "POST") {
      if (body.mode !== "auto" && body.mode !== "off") this.host.refuse("unknown variant, expected `auto` or `off`");
      this.mode = body.mode as "auto" | "off";
      if (this.mode === "off") this.finish();
      else this.judge();
      this.host.send({ t: "crash", ...this.view() });
    }
    return this.view();
  }

  /** Test switch: the simulated market data is `factor` times as fast (1 is the sandbox as it is). */
  storm(factor: number): void {
    this.factor = Math.max(1, Math.floor(factor));
  }

  stormFactor(): number {
    return this.factor;
  }

  /** One tick of the simulated desk: the extra market data of a storm is sent, the rate looked at. */
  step(): void {
    const now = this.host.now();
    let n = CALM_RATE / 8;
    if (this.factor > 1) {
      const burst = this.host.burst();
      for (let i = 1; i < this.factor; i += 1) for (const message of burst) this.host.send(message);
      n *= this.factor;
    }
    this.events.push({ t: now, n });
    this.total += n;
    while (this.events.length > 0 && this.events[0].t <= now - RING_MS) this.events.shift();
    this.rate = this.events.reduce((sum, e) => sum + e.n, 0);
    const before = this.on;
    this.judge();
    if (this.on !== before) this.host.send({ t: "crash", ...this.view() });
  }

  private enterAt(): number {
    return Math.max(FLOOR, RATIO * Math.max(this.baseline, MIN_BASE));
  }

  private judge(): void {
    const now = this.host.now();
    if (this.mode === "off") return this.finish();
    if (!this.on) {
      if (this.rate >= this.enterAt()) {
        this.above ??= now;
        if (now - this.above >= ENTER_HOLD_MS) {
          this.on = true;
          this.since = now;
          this.starts += 1;
          this.above = null;
          this.quiet = null;
        }
      } else this.above = null;
      return;
    }
    if (this.rate < this.enterAt() * 0.5) {
      this.quiet ??= now;
      if (now - this.quiet >= LEAVE_QUIET_MS) this.finish();
    } else this.quiet = null;
  }

  private finish(): void {
    this.on = false;
    this.since = null;
    this.above = null;
    this.quiet = null;
  }

  view(): CrashModeView {
    return { on: this.on, since_ms: this.since, rate: Math.round(this.rate), baseline: this.baseline, enter_at: this.enterAt(), override: this.mode, slowdown: 4, starts: this.starts, events: this.total };
  }

  /** While the mode is on, a secondary push goes out one tick in `SLOWDOWN`, like the desk's. */
  slow(tickNo: number, every = 4): boolean {
    return this.on && tickNo % every !== 0;
  }
}
