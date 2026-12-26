// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the footprint adds to the candles on show: the stacked imbalances of each (from its rows) and
// the swing of its delta (from the recorded trades of the newest candles, read when the chart is
// zoomed in enough to write the numbers or the table wants them). Where the trades were not read, or
// the recording does not cover the candle, the swing is absent and nothing is drawn for it.

import { needsRead, tradesUrl, type FlowLoaded, type FootBar } from "./flow";
import { deltaSwings, stackedRuns, type DeltaSwing, type StackRun } from "./footprintStats";
import type { RecordTrades } from "./types";

/** The newest candles whose trades are read for the swing of their delta. */
export const SWING_BARS = 30;
/** The most trades one read asks for (the core's own ceiling). */
const TRADE_LIMIT = 200_000;
const RETRY_MS = 5_000;

export interface BarExtra {
  stacks: StackRun[];
  swing: DeltaSwing | null;
}

export class FootStats {
  /** by the candle's open time */
  extra: ReadonlyMap<number, BarExtra> = new Map();
  /** a number that changes whenever `extra` does */
  version = 0;
  private bars: readonly FootBar[] = [];
  private bucket = 0;
  private swings = new Map<number, DeltaSwing>();
  private loaded: FlowLoaded | null = null;
  private busy = false;
  private retryAt = 0;
  private error: string | null = null;
  private market = "";

  constructor(
    private read: <T>(path: string) => Promise<T>,
    private clock: () => number,
    private changed: () => void,
  ) {}

  /** Forgets everything: another market is on the chart. */
  clear() {
    this.bars = [];
    this.swings = new Map();
    this.loaded = null;
    this.extra = new Map();
    this.version += 1;
    this.error = null;
  }

  /** The error of the last read of trades, for a note. */
  note(): string | null {
    return this.error;
  }

  /** Takes the candles on show; reads their trades when `wantSwings` and one is due. */
  update(coin: string, bars: readonly FootBar[], bucket: number, intervalMs: number, wantSwings: boolean) {
    if (coin !== this.market) {
      this.market = coin;
      this.clear();
    }
    const same = bars === this.bars && bucket === this.bucket;
    this.bars = bars;
    this.bucket = bucket;
    if (!same) this.make();
    if (!wantSwings || bars.length === 0 || !(intervalMs > 0)) return;
    const newest = bars.slice(-SWING_BARS);
    const from = newest[0].t;
    const to = newest[newest.length - 1].t + intervalMs;
    const now = this.clock();
    const want = { coin, interval: 0, bucket: 0, from, to };
    if (this.busy || now < this.retryAt || !needsRead(this.loaded, want, now)) return;
    this.busy = true;
    this.read<RecordTrades>(tradesUrl(coin, from, to, TRADE_LIMIT))
      .then(
        (answer) => {
          if (coin !== this.market) return;
          this.swings = deltaSwings(answer.trades, intervalMs, answer.truncated);
          this.loaded = { coin, interval: 0, bucket: 0, from, to, at: this.clock() };
          this.error = null;
          this.make();
        },
        (error: unknown) => {
          if (coin !== this.market) return;
          this.error = error instanceof Error ? error.message : String(error);
          this.retryAt = this.clock() + RETRY_MS;
        },
      )
      .finally(() => {
        this.busy = false;
        this.changed();
      });
  }

  /** The delta swings that were read, by candle. */
  swingsRead(): ReadonlyMap<number, DeltaSwing> {
    return this.swings;
  }

  private make() {
    const extra = new Map<number, BarExtra>();
    for (const bar of this.bars) extra.set(bar.t, { stacks: stackedRuns(bar.cells, this.bucket), swing: this.swings.get(bar.t) ?? null });
    this.extra = extra;
    this.version += 1;
  }
}
