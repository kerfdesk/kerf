// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's recording of market data, read back the way the desk's own recorder is
// (`GET /api/record/status|flow|books|oi-profile`, crates/kerf/src/recorder.rs). It records what the
// simulator itself produces and nothing before the sandbox started: every print of every market,
// one book per market per second of simulated time, and the open interest of each perp every 5 s. Coverage is honest: it starts at the first
// tick, has a hole where the reconnect drill held the market data back, and starts later once the
// bounded memory has dropped the oldest records. No DOM, erasable TypeScript only.

import { REC_BUSY_MARKET_DAY_BYTES, REC_CHOICES, diskRefusal, marginBytes, sizeWords } from "../recording.ts";
import type { FlowBar, FlowLevel, OiLevel, RecordBooks, RecordCoverage, RecordFlow, RecordOiProfile, RecordSizeAnswer, RecordStatus, RecordTrades, RecordedBook, RecordingStatus } from "../types";

/** One simulated print as the desk's tape has it. */
export interface RecordedPrint {
  t: number;
  px: number;
  sz: number;
  buy: boolean;
}

/** What the recording needs of the simulated desk. */
export interface RecordingHost {
  now(): number;
  /** market data flows (no reconnect drill running) */
  live(): boolean;
  coins(): readonly string[];
  /** the prints of the tick being processed */
  fresh(coin: string): readonly RecordedPrint[];
  /** the book as the desk streams it, as numbers: 20 levels a side */
  book(coin: string): { bids: [number, number][]; asks: [number, number][] };
  /** the open interest of a market in coins; null for a market that has none (a spot pair). A host without it records none. */
  oi?(coin: string): number | null;
  /** refuses an unknown market */
  known(coin: string): boolean;
  refuse(message: string): never;
}

const DAY_MS = 86_400_000;
/** a book is kept once a second of simulated time */
export const BOOK_EVERY_MS = 1_000;
/** the open interest of a perp is sampled this often (the core's recorder writes it every 5 s) */
export const OI_EVERY_MS = 5_000;
/** two samples further apart than this are not one interval: the recording or the feed stopped between them */
export const OI_GAP_MS = 20_000;
/** the most price levels one profile holds */
const OI_LEVELS_MAX = 2_000;
/** records (trades and books) one market keeps before the oldest go: 20 markets stay near 30 MB */
export const MAX_RECORDS = 6_000;
export const MAX_BARS = 5_000;
const MAX_BOOKS = 20_000;
/** the most trades one read gives back, and what it gives when no limit is asked */
const MAX_TRADES = 200_000;
const DEFAULT_TRADES = 50_000;
const DEFAULT_BOOKS = 5_000;
const MIN_INTERVAL_MS = 1_000;
/** a drop mark counts for a read that ends this long before it (the real writer's flush) */
const DROP_MARGIN_MS = 1_000;
const RING_BYTES = 64 * 1024 * 1024;
const RING_BYTES_MAX = 20 * 1024 * 1024 * 1024;
const SEGMENT_BYTES = 4 * 1024 * 1024;
/** the disk the sandbox says is free on the recording's drive (a test changes it with `pretend`) */
const SANDBOX_FREE_BYTES = 120 * 1024 * 1024 * 1024;
const TRADE_BYTES = 38;
const BOOK_BYTES = 620;

interface Book {
  t: number;
  /** price, size, price, size ... best first */
  bids: number[];
  asks: number[];
}

interface Held {
  trades: RecordedPrint[];
  books: Book[];
  /** the open interest in coins, every OI_EVERY_MS */
  oi: { t: number; oi: number }[];
  lastOi: number | null;
  /** everything up to here was dropped to stay within bounds: no coverage before it */
  horizon: number;
  lastBook: number | null;
}

const flat = (levels: [number, number][]): number[] => levels.flatMap(([px, sz]) => [px, sz]);
const pairs = (values: number[]): [number, number][] => {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < values.length; i += 2) out.push([values[i], values[i + 1]]);
  return out;
};


export class SimRecording {
  private held = new Map<string, Held>();
  /** closed stretches of recording, ends inclusive */
  private closed: [number, number][] = [];
  private openSince: number | null = null;
  private alive = 0;
  private written = 0;
  private marks: { t: number; count: number }[] = [];

  private host: RecordingHost;
  private records: number;
  /** the size of the ring (`POST /api/record/size`): memory is what holds the sandbox's recording, so this only changes what the page is told */
  private ringBytes = RING_BYTES;
  /** test hook (`pretend`): the history a desk that has run for days would hold, since when, and the disk left */
  private extraBytes = 0;
  private extraSince: number | null = null;
  private freeBytes = SANDBOX_FREE_BYTES;

  /** `records`: how many trades and books one market keeps before the oldest go */
  constructor(host: RecordingHost, records = MAX_RECORDS) {
    this.host = host;
    this.records = records;
  }

  /** A query number: absent is undefined, one that is not a number of zero or more is refused. */
  private number(query: URLSearchParams, name: string): number | undefined {
    const raw = query.get(name);
    if (raw === null || raw === "") return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) this.host.refuse(`${name} must be a number of zero or more`);
    return value;
  }

  private market(coin: string): Held {
    let held = this.held.get(coin);
    if (!held) {
      held = { trades: [], books: [], oi: [], lastOi: null, horizon: 0, lastBook: null };
      this.held.set(coin, held);
    }
    return held;
  }

  /** One simulated tick: its prints and, once a second, each market's book. Nothing while market data is down. */
  step() {
    const now = this.host.now();
    if (!this.host.live()) {
      this.close();
      return;
    }
    if (this.openSince === null) this.openSince = now;
    this.alive = now;
    for (const coin of this.host.coins()) {
      const held = this.market(coin);
      for (const print of this.host.fresh(coin)) {
        held.trades.push({ t: print.t, px: print.px, sz: print.sz, buy: print.buy });
        this.written += 1;
      }
      if (held.lastBook === null || now - held.lastBook >= BOOK_EVERY_MS) {
        held.lastBook = now;
        const book = this.host.book(coin);
        held.books.push({ t: now, bids: flat(book.bids), asks: flat(book.asks) });
        this.written += 1;
      }
      // after the tick's prints: they belong to the interval this sample ends
      const oi = this.host.oi?.(coin) ?? null;
      if (oi !== null && Number.isFinite(oi) && (held.lastOi === null || now - held.lastOi >= OI_EVERY_MS)) {
        held.lastOi = now;
        held.oi.push({ t: now, oi });
      }
      this.trim(held);
    }
  }

  private close() {
    if (this.openSince !== null) {
      this.closed.push([this.openSince, Math.max(this.openSince, this.alive)]);
      this.openSince = null;
    }
    // what was missed while market data was down is not in the recording
    for (const held of this.held.values()) {
      held.lastBook = null;
      held.lastOi = null;
    }
  }

  private trim(held: Held) {
    while (held.trades.length + held.books.length > this.records) {
      const trade = held.trades[0];
      const book = held.books[0];
      const oldest = trade && (!book || trade.t <= book.t) ? trade.t : book.t;
      held.horizon = Math.max(held.horizon, oldest);
      while (held.trades.length > 0 && held.trades[0].t <= held.horizon) held.trades.shift();
      while (held.books.length > 0 && held.books[0].t <= held.horizon) held.books.shift();
    }
    if (held.horizon > 0) while (held.oi.length > 0 && held.oi[0].t <= held.horizon) held.oi.shift();
  }

  /** Records lost to a full queue at the sim clock now (what the real writer counts when it cannot keep up). */
  drop(count: number) {
    if (!(count > 0)) return;
    this.marks.push({ t: this.host.now(), count: Math.floor(count) });
  }

  private firstOf(held: Held): number | null {
    const first = [held.trades[0]?.t, held.books[0]?.t].filter((t): t is number => t !== undefined);
    return first.length > 0 ? Math.min(...first) : null;
  }

  private coverage(coin: string): RecordCoverage {
    const held = this.held.get(coin);
    const horizon = held?.horizon ?? 0;
    const stretches = [...this.closed];
    if (this.openSince !== null) stretches.push([this.openSince, Math.max(this.openSince, this.host.now())]);
    const intervals: [number, number][] = [];
    for (const [from, to] of stretches) {
      const start = Math.max(from, horizon + (horizon > 0 ? 1 : 0));
      if (start <= to) intervals.push([start, to]);
    }
    return { intervals, first_ms: held ? this.firstOf(held) : null };
  }

  private droppedIn(from: number, to: number): number {
    let count = 0;
    for (const mark of this.marks) if (mark.t >= from && mark.t <= to + DROP_MARGIN_MS) count += mark.count;
    return count;
  }

  private window(query: URLSearchParams): { coin: string; from: number; to: number } {
    const coin = query.get("coin") ?? "";
    if (coin === "") this.host.refuse("missing field `coin`: the market to read");
    if (!this.host.known(coin)) this.host.refuse(`unknown market ${coin}`);
    const to = this.number(query, "to") ?? this.host.now();
    const from = this.number(query, "from") ?? Math.max(0, to - DAY_MS);
    if (from > to) this.host.refuse("from is after to");
    return { coin, from, to };
  }

  /** `GET /api/record/status` */
  status(): RecordStatus {
    const markets: Record<string, number> = {};
    for (const coin of [...this.held.keys()].sort()) {
      const count = this.held.get(coin)!.trades.length;
      if (count > 0) markets[coin] = count;
    }
    return { ...this.state(), markets, free_bytes: this.freeBytes, margin_bytes: marginBytes(this.ringBytes), choices: [...REC_CHOICES], market_day_bytes: REC_BUSY_MARKET_DAY_BYTES, network: "mainnet" };
  }

  /** Test hook: this desk holds `usedBytes` more of history since `sinceMs` (a ring that filled over days), and `freeBytes` of disk are left. */
  pretend(spec: { usedBytes?: number; sinceMs?: number; freeBytes?: number }) {
    if (spec.usedBytes !== undefined) this.extraBytes = Math.max(0, spec.usedBytes);
    if (spec.sinceMs !== undefined) this.extraSince = spec.sinceMs;
    if (spec.freeBytes !== undefined) this.freeBytes = Math.max(0, spec.freeBytes);
  }

  private realBytes(): number {
    let trades = 0;
    let books = 0;
    for (const held of this.held.values()) {
      trades += held.trades.length;
      books += held.books.length;
    }
    return trades * TRADE_BYTES + books * BOOK_BYTES;
  }

  /** `POST /api/record/size`: the core's checks and words (recorder_size.rs); `check` changes nothing. */
  size(body: Record<string, unknown>): RecordSizeAnswer {
    const bytes = Number(body.bytes);
    if (body.bytes === undefined || !Number.isFinite(bytes)) this.host.refuse("missing field `bytes`: the size of the ring");
    if (bytes < RING_BYTES || bytes > RING_BYTES_MAX) this.host.refuse(`The recording size is from ${sizeWords(RING_BYTES)} to ${sizeWords(RING_BYTES_MAX)}.`);
    const now = this.host.now();
    const used = this.realBytes() + this.extraBytes;
    const why = diskRefusal(bytes, used, this.freeBytes);
    if (why) this.host.refuse(`${why} Pick a smaller size or free some space.`);
    const state = this.state();
    const first = state.first_ms ?? now;
    let shrink = null;
    if (used > bytes) {
      const drops = used - bytes;
      shrink = { bytes_now: used, drops_bytes: drops, drops_segments: Math.ceil(drops / SEGMENT_BYTES), keeps_bytes: bytes, first_ms: first, keeps_from_ms: Math.round(first + ((now - first) * drops) / used) };
    }
    const plan = { bytes, grows_by: Math.max(0, bytes - used), free_bytes: this.freeBytes, margin_bytes: marginBytes(bytes), shrink };
    if (body.check === true) return { applied: false, plan };
    this.ringBytes = bytes;
    if (shrink) {
      this.extraBytes = Math.max(0, Math.min(this.extraBytes, bytes - this.realBytes()));
      this.extraSince = shrink.keeps_from_ms;
    }
    return { applied: true, plan, status: this.state() };
  }

  /** `state.recording`: the same counters without the markets */
  state(): RecordingStatus {
    let trades = 0;
    let books = 0;
    let first: number | null = null;
    for (const held of this.held.values()) {
      trades += held.trades.length;
      books += held.books.length;
      const at = this.firstOf(held);
      if (at !== null && (first === null || at < first)) first = at;
    }
    const bytes = trades * TRADE_BYTES + books * BOOK_BYTES + this.extraBytes;
    if (this.extraBytes > 0 && this.extraSince !== null) first = first === null ? this.extraSince : Math.min(first, this.extraSince);
    return {
      on: true,
      dir: "memory only, gone with this page",
      written: this.written,
      dropped: this.marks.reduce((sum, mark) => sum + mark.count, 0),
      bytes,
      ring_bytes: this.ringBytes,
      segments: bytes > 0 ? Math.ceil(bytes / SEGMENT_BYTES) : 0,
      first_ms: first,
      error: null,
    };
  }

  /** `GET /api/record/flow?coin=&from=&to=&interval=&bucket=` */
  flow(query: URLSearchParams): RecordFlow {
    const { coin, from, to } = this.window(query);
    const asked = this.number(query, "interval");
    const size = this.number(query, "bucket");
    const interval = Math.max(MIN_INTERVAL_MS, Math.floor(asked ?? 60_000));
    const bucket = size !== undefined && size > 0 ? size : 0;
    const bars = new Map<number, { bar: FlowBar; levels: Map<number, [number, number]> }>();
    const profile = new Map<number, [number, number]>();
    let truncated = false;
    for (const trade of this.held.get(coin)?.trades ?? []) {
      if (trade.t < from || trade.t > to) continue;
      const open = Math.floor(trade.t / interval) * interval;
      let entry = bars.get(open);
      if (!entry) {
        if (bars.size >= MAX_BARS) {
          truncated = true;
          continue;
        }
        entry = { bar: { t_ms: open, buy: 0, sell: 0, buy_usd: 0, sell_usd: 0, trades: 0, levels: [] }, levels: new Map() };
        bars.set(open, entry);
      }
      const { bar } = entry;
      bar.trades += 1;
      if (trade.buy) {
        bar.buy += trade.sz;
        bar.buy_usd += trade.sz * trade.px;
      } else {
        bar.sell += trade.sz;
        bar.sell_usd += trade.sz * trade.px;
      }
      if (bucket > 0) {
        const key = Math.floor(trade.px / bucket + 1e-9);
        for (const map of [entry.levels, profile]) {
          const level = map.get(key) ?? [0, 0];
          level[trade.buy ? 0 : 1] += trade.sz;
          map.set(key, level);
        }
      }
    }
    const levelOf = (key: number) => Math.round(key * bucket * 1e9) / 1e9;
    const listed = (map: Map<number, [number, number]>): FlowLevel[] => [...map].sort((a, b) => a[0] - b[0]).map(([key, [buy, sell]]) => [levelOf(key), buy, sell]);
    const out = [...bars.values()]
      .sort((a, b) => a.bar.t_ms - b.bar.t_ms)
      .map(({ bar, levels }) => ({ ...bar, levels: listed(levels) }));
    return { coin, from_ms: from, to_ms: to, interval_ms: interval, bucket, bars: out, profile: listed(profile), coverage: this.coverage(coin), dropped: this.droppedIn(from, to), truncated };
  }

  /** `GET /api/record/trades?coin=&from=&to=&limit=`: the newest `limit` trades of the window, oldest first */
  trades(query: URLSearchParams): RecordTrades {
    const { coin, from, to } = this.window(query);
    const limit = Math.min(MAX_TRADES, Math.max(1, Math.floor(this.number(query, "limit") ?? DEFAULT_TRADES)));
    const trades: RecordTrades["trades"] = [];
    let truncated = false;
    for (const trade of this.held.get(coin)?.trades ?? []) {
      if (trade.t < from || trade.t > to) continue;
      if (trades.length >= limit) {
        trades.shift();
        truncated = true;
      }
      trades.push([trade.t, trade.px, trade.sz, trade.buy ? "B" : "A"]);
    }
    trades.sort((a, b) => a[0] - b[0]);
    return { coin, from_ms: from, to_ms: to, trades, coverage: this.coverage(coin), dropped: this.droppedIn(from, to), truncated };
  }

  /**
   * `GET /api/record/oi-profile?coin=&from=&to=&bucket=`: where open interest was added or taken
   * out, by price level and side (the core's recorder, `read_oi_profile`). In each interval between
   * two samples a rise of open interest with more aggressive buying than selling is new longs
   * (more selling: new shorts), a fall with more buying is shorts closing (more selling: longs
   * closing); the change is put on the interval's price levels in proportion to what traded at each.
   */
  oiProfile(query: URLSearchParams): RecordOiProfile {
    const { coin, from, to } = this.window(query);
    const asked = this.number(query, "bucket");
    const bucket = asked !== undefined && asked > 0 && Number.isFinite(asked) ? asked : 1;
    const held = this.held.get(coin);
    const trades = held?.trades ?? [];
    const samples = held?.oi ?? [];
    const profile = new Map<number, OiLevel>();
    const totals: OiLevel = { level: 0, new_longs: 0, new_shorts: 0, longs_closing: 0, shorts_closing: 0, volume: 0 };
    // the interval being read: its trades by level (buy, sell) since the sample it started at
    let pending = new Map<number, [number, number]>();
    let last: { t: number; oi: number } | null = null;
    let intervals = 0;
    let skipped = 0;
    let unplaced = 0;
    let truncated = false;
    let next = 0;
    // trades and samples in the order they were recorded: a print of a tick comes before the sample of that tick
    const readTrades = (until: number) => {
      while (next < trades.length && trades[next].t <= until) {
        const trade = trades[next];
        next += 1;
        if (trade.t < from || trade.t > to || last === null) continue;
        const key = Math.floor(trade.px / bucket + 1e-9);
        const level = pending.get(key) ?? [0, 0];
        level[trade.buy ? 0 : 1] += trade.sz;
        pending.set(key, level);
      }
    };
    for (const sample of samples) {
      readTrades(sample.t);
      if (!Number.isFinite(sample.oi) || sample.t > to) break;
      if (sample.t < from) {
        last = sample;
        pending = new Map();
        continue;
      }
      if (last !== null) {
        if (sample.t - last.t > OI_GAP_MS) {
          skipped += 1;
        } else {
          intervals += 1;
          const change = sample.oi - last.oi;
          let buy = 0;
          let sell = 0;
          for (const [b, s] of pending.values()) {
            buy += b;
            sell += s;
          }
          const volume = buy + sell;
          const kind = change === 0 || !Number.isFinite(change) ? null : change > 0 ? (buy >= sell ? "new_longs" : "new_shorts") : buy >= sell ? "shorts_closing" : "longs_closing";
          if (volume <= 0) {
            unplaced += Math.abs(change);
          } else {
            for (const [key, [b, s]] of pending) {
              if (!profile.has(key) && profile.size >= OI_LEVELS_MAX) {
                truncated = true;
                continue;
              }
              const traded = b + s;
              const part = (Math.abs(change) * traded) / volume;
              const level = profile.get(key) ?? { level: 0, new_longs: 0, new_shorts: 0, longs_closing: 0, shorts_closing: 0, volume: 0 };
              profile.set(key, level);
              for (const at of [level, totals]) {
                at.volume += traded;
                if (kind) at[kind] += part;
              }
            }
          }
        }
      }
      last = sample;
      pending = new Map();
    }
    const levels = [...profile]
      .sort((a, b) => a[0] - b[0])
      .map(([key, level]) => ({ ...level, level: Math.round(key * bucket * 1e9) / 1e9 }));
    return { coin, from_ms: from, to_ms: to, bucket, levels, totals, intervals, unplaced_oi: unplaced, skipped, coverage: this.coverage(coin), truncated };
  }

  /** `GET /api/record/books?coin=&from=&to=&step=&limit=` */
  books(query: URLSearchParams): RecordBooks {
    const { coin, from, to } = this.window(query);
    const limit = Math.min(MAX_BOOKS, Math.max(1, Math.floor(this.number(query, "limit") ?? DEFAULT_BOOKS)));
    const step = Math.max(BOOK_EVERY_MS, Math.floor(this.number(query, "step") ?? 0));
    const books: RecordedBook[] = [];
    let truncated = false;
    let lastStep: number | null = null;
    for (const book of this.held.get(coin)?.books ?? []) {
      if (book.t < from || book.t > to) continue;
      const at = Math.floor(book.t / step);
      if (lastStep === at) continue;
      lastStep = at;
      if (books.length >= limit) {
        books.shift();
        truncated = true;
      }
      books.push({ t_ms: book.t, bids: pairs(book.bids), asks: pairs(book.asks) });
    }
    return { coin, from_ms: from, to_ms: to, step_ms: step, books, coverage: this.coverage(coin), truncated };
  }
}
