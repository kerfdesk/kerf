// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the order flow studies of the chart ask the desk's recording for: the open interest profile
// of the range on show (`GET /api/record/oi-profile`) and the prints the Whale VWAP is made of
// (`GET /api/record/trades`). The class keeps the answers, asks again when the range, the rows or
// the recording have moved on (at most once in a while), and says what the chart's legend and notes
// read. Nothing is asked while its study is off. Plain code with the reads handed in, so it is
// tested on its own (tests/signal-reads.test.mjs).

import { tradesUrl } from "./flow.ts";
import { mergeSpans } from "./flow.ts";
import { oiBucket, oiCoverageNote, oiLegend, oiNeedsRead, oiProfileUrl, type OiLoaded } from "./oiProfile.ts";
import type { RecordOiProfile, RecordTrades } from "./types";
import { WHALE_READ_LIMIT, whaleAnchor, whaleLegend, whaleNeedsRead, whaleValueText, whaleVwap, type WhaleLoaded, type WhaleVwap } from "./whale.ts";
import { theme } from "./theme/theme.ts";

/** One line of a legend: words, with a swatch of the layer's colour in front when it has one. */
export interface LegendItem {
  text: string;
  color?: string;
  title?: string;
}

export interface ChartLegend {
  id: "oi" | "whale" | "absorption";
  items: LegendItem[];
  /** the legend as a chip: a few words, and the swatches of the layer's colours when it has them */
  chip: { text: string; swatches?: string[] };
}

/** What the reads need of the chart now. */
export interface SignalInput {
  coin: string;
  /** the candle width, ms */
  spanMs: number;
  oi: boolean;
  whale: boolean;
  whaleUsd: number;
  /** the time range on show, ms (the first candle's slot to the last one's) */
  times: [number, number] | null;
  /** the prices on show */
  prices: { lo: number; hi: number } | null;
  tick: number;
  szDecimals: number;
  pxMax: number;
  /** the core's clock, ms */
  now: number;
}

type Read = <T>(path: string) => Promise<T>;

export class SignalReads {
  oi: RecordOiProfile | null = null;
  oiRange: [number, number] | null = null;
  whale: WhaleVwap | null = null;
  private oiLoaded: OiLoaded | null = null;
  private oiBusy = false;
  private oiError: string | null = null;
  private trades: RecordTrades | null = null;
  private whaleLoaded: WhaleLoaded | null = null;
  private whaleBusy = false;
  private whaleError: string | null = null;
  private whaleKey = "";
  private seq = 0;
  private lastInput: SignalInput | null = null;

  private read: Read;
  private changed: () => void;

  constructor(read: Read, changed: () => void) {
    this.read = read;
    this.changed = changed;
  }

  /** Another market, or the chart goes: what was read for the other one is of no use. */
  clear() {
    this.seq += 1;
    this.oi = null;
    this.oiRange = null;
    this.oiLoaded = null;
    this.oiBusy = false;
    this.oiError = null;
    this.trades = null;
    this.whale = null;
    this.whaleLoaded = null;
    this.whaleBusy = false;
    this.whaleError = null;
    this.whaleKey = "";
  }

  /** The chart's state: asks for what a study that is on needs and has not got, and makes the whale line of the prints held. */
  sync(input: SignalInput) {
    const previous = this.lastInput;
    this.lastInput = input;
    if (previous && previous.coin !== input.coin) this.clear();
    if (!input.oi && (this.oi || this.oiError)) {
      this.oi = null;
      this.oiRange = null;
      this.oiLoaded = null;
      this.oiError = null;
    }
    if (!input.whale && (this.whale || this.trades || this.whaleError)) {
      this.whale = null;
      this.trades = null;
      this.whaleLoaded = null;
      this.whaleError = null;
      this.whaleKey = "";
    }
    if (!input.times) return;
    if (input.oi) this.askOi(input, input.times);
    if (input.whale) this.askWhale(input, input.times);
    if (input.whale) this.makeWhale(input);
  }

  private askOi(input: SignalInput, times: [number, number]) {
    if (this.oiBusy || !input.prices || !(input.tick > 0)) return;
    const bucket = oiBucket(input.tick, input.prices.lo, input.prices.hi);
    if (!(bucket > 0)) return;
    const from = times[0];
    const to = times[1];
    // a bucket within the reach of the one read keeps it: no read for every nudge of the scale
    const kept = this.oiLoaded && this.oiLoaded.bucket >= bucket / 2 && this.oiLoaded.bucket <= bucket * 4 ? this.oiLoaded.bucket : bucket;
    if (!oiNeedsRead(this.oiLoaded, { coin: input.coin, bucket: kept, from, to }, input.now, input.spanMs)) return;
    const seq = this.seq;
    this.oiBusy = true;
    this.changed();
    this.read<RecordOiProfile>(oiProfileUrl(input.coin, from, to, kept))
      .then((profile) => {
        if (seq !== this.seq) return;
        this.oi = profile;
        this.oiRange = [from, to];
        this.oiError = null;
        this.oiLoaded = { coin: input.coin, bucket: kept, from, to, at: input.now };
      })
      .catch((error: Error) => {
        if (seq !== this.seq) return;
        this.oiError = error.message;
        this.oiLoaded = { coin: input.coin, bucket: kept, from, to, at: input.now };
      })
      .finally(() => {
        if (seq !== this.seq) return;
        this.oiBusy = false;
        this.changed();
      });
  }

  private askWhale(input: SignalInput, times: [number, number]) {
    if (this.whaleBusy) return;
    const anchor = whaleAnchor(times[0] + input.spanMs / 2, times[1] - input.spanMs / 2);
    const to = Math.min(times[1], input.now > 0 ? input.now : times[1]);
    if (!(to > anchor)) return;
    if (!whaleNeedsRead(this.whaleLoaded, { coin: input.coin, anchor, to }, input.now, input.spanMs)) return;
    const seq = this.seq;
    this.whaleBusy = true;
    this.changed();
    this.read<RecordTrades>(tradesUrl(input.coin, anchor, to, WHALE_READ_LIMIT))
      .then((trades) => {
        if (seq !== this.seq) return;
        this.trades = trades;
        this.whaleError = null;
        this.whaleLoaded = { coin: input.coin, anchor, to, at: input.now };
      })
      .catch((error: Error) => {
        if (seq !== this.seq) return;
        this.whaleError = error.message;
        this.whaleLoaded = { coin: input.coin, anchor, to, at: input.now };
      })
      .finally(() => {
        if (seq !== this.seq) return;
        this.whaleBusy = false;
        this.makeWhale(this.lastInput ?? input);
        this.changed();
      });
  }

  /** The line of the prints held, for the threshold and the anchor now; made again only when one of them or the prints changed. */
  private makeWhale(input: SignalInput) {
    const loaded = this.whaleLoaded;
    if (!this.trades || !loaded || !input.times) return;
    const anchor = loaded.anchor;
    const key = `${loaded.coin}|${anchor}|${loaded.at}|${this.trades.trades.length}|${input.whaleUsd}`;
    if (key === this.whaleKey) return;
    this.whaleKey = key;
    this.whale = whaleVwap(this.trades.trades, input.whaleUsd, anchor, mergeSpans(this.trades.coverage.intervals));
  }

  /** The prints came back cut to the newest ones: the line is of those only. */
  truncated(): boolean {
    return Boolean(this.trades?.truncated);
  }

  /** The legends of the layers that are on, for the chart. */
  legends(input: SignalInput, pxText: (px: number) => string): ChartLegend[] {
    const out: ChartLegend[] = [];
    if (input.oi) {
      if (this.oi && this.oi.levels.length > 0) {
        const legend = oiLegend(this.oi.totals);
        out.push({ id: "oi", items: [{ text: "OI profile" }, ...legend.kinds.map((kind) => ({ text: kind.text, color: kind.color })), { text: legend.net }], chip: { text: legend.short, swatches: legend.kinds.map((kind) => kind.color) } });
      } else {
        const text = this.oiError ? `OI profile: ${this.oiError}` : this.oi ? "OI profile: nothing recorded in this range" : "OI profile: reading the recording…";
        out.push({ id: "oi", items: [{ text }], chip: { text } });
      }
    }
    if (input.whale) {
      const value = this.whaleError ? this.whaleError : whaleValueText(this.whale, pxText);
      const vwap = this.whale && this.whale.prints > 0 && !this.whaleError ? pxText(this.whale.vwap as number) : null;
      out.push({ id: "whale", items: [{ text: whaleLegend(input.whaleUsd), color: theme.color("whale") }, { text: value }], chip: { text: vwap ? `Whale VWAP ${vwap}` : `Whale VWAP: ${this.whaleError ?? (this.whale ? "none recorded" : "reading…")}`, swatches: [theme.color("whale")] } });
    }
    return out;
  }

  /** The notes under the chart: what the recording could and could not say about the range. */
  notes(input: SignalInput): string[] {
    const out: string[] = [];
    if (input.oi && this.oi && this.oiRange) out.push(oiCoverageNote(this.oi, this.oiRange[0], this.oiRange[1]));
    if (input.whale && this.truncated()) out.push("Whale VWAP: only the newest prints of the range were read: zoom in");
    return out;
  }
}
