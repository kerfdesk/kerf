// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the chart's overlays are made of, kept outside React: the walls the order book showed while the chart was open, the
// whales' liquidation tags, the ghost line's history, the bubbles, the user's fills and the key levels. The page hands a
// chart a `feed` (a function: the book, X-Ray's view, the reference quotes and the execution log as they are now) and the
// chart asks `sync` for each change; nothing here renders, and nothing re-renders the page. `sync` says whether what is
// drawn changed, so a frame is asked for only then.

import type { OverlaySettings } from "./chartOverlays.ts";
import { bubblesFrom, fillsFrom, type Bubble, type OwnFill } from "./chartMarkers.ts";
import { FillsHistoryKeeper, mergeFills, noFillsNote } from "./fillsHistory.ts";
import { findWalls, WallTracker, wallsReason, type Wall } from "./liquidity.ts";
import { ghostReason, GhostSeries, pickQuote, type GhostQuote } from "./leadLag.ts";
import { keyLevels, type KeyLevelSet, type LevelBar } from "./keyLevels.ts";
import { liqReason, whaleLiqTags, type LiqTag, type Namer } from "./whaleLiq.ts";
import { chartLines, topReason, type ChartLine, type TopTradersView } from "./topTraders.ts";
import type { Book, Candle, ExecLog, ReferenceView, Xray } from "./types";

/** What the page knows now, read when the chart asks. */
export interface OverlayFeed {
  book: Book | null;
  xray: Xray | null;
  /** Top traders (opt-in): the desk's last view of it, null before the first */
  top: TopTradersView | null;
  reference: ReferenceView | undefined;
  execLog: readonly ExecLog[] | undefined;
  /** Hyperliquid's mid of the chart's market, if known */
  mid: number | null;
  /** the desk's clock, ms */
  now: number;
}

/** What the chart tells the engine about itself. */
export interface OverlayInput {
  settings: OverlaySettings;
  market: string;
  intervalMs: number;
  candles: readonly Candle[];
  tick: number;
  /** the times on show, ms (the first candle's slot to the last one's) */
  visible: [number, number] | null;
  /** a spread, a replay: no overlay belongs on it */
  suppressed: boolean;
  /** the read-only feeds are on (true), off (false) or not known (null) */
  feedsOn: boolean | null;
}

export interface OverlayHostIo {
  feed(): OverlayFeed;
  namer: Namer;
  /** asks a route of the core with a body (the hour bars) */
  ask?: (path: string, body: unknown) => Promise<unknown>;
  /** reads a route of the core (the exchange's fill history) */
  read?: (path: string) => Promise<unknown>;
}

const BARS_TTL_MS = 5 * 60_000;
const BARS_RETRY_MS = 30_000;

interface BarsHeld {
  coin: string;
  bars: LevelBar[];
  at: number;
  tried: number;
  busy: boolean;
  error: string | null;
}

export class OverlayEngine {
  readonly walls = new WallTracker();
  readonly ghost = new GhostSeries();
  wallsNow: { walls: Wall[]; threshold: number; median: number; levels: number; bookCoin: string | null } | null = null;
  liq: { tags: LiqTag[]; whales: number; xrayCoin: string | null } | null = null;
  /** the lines of the followed traders on this market (src/topTraders.ts `chartLines`), null while the overlay is off */
  top: { lines: ChartLine[]; state: string } | null = null;
  ghostQuote: GhostQuote | null = null;
  ghostWhy: string | null = null;
  bubbles: Bubble[] = [];
  fills: OwnFill[] = [];
  keys: KeyLevelSet | null = null;
  private coin = "";
  private signature = "";
  private keysKey = "";
  private held: BarsHeld = { coin: "", bars: [], at: 0, tried: 0, busy: false, error: null };
  private notesNow: string[] = [];
  /** the page's own call after an answer that changes what the levels say */
  onAnswer: (() => void) | null = null;

  private io: OverlayHostIo;
  /** the exchange's fills on this market, asked when the Fills overlay is on (once, then every minute) */
  private history: FillsHistoryKeeper;

  constructor(io: OverlayHostIo) {
    this.io = io;
    this.history = new FillsHistoryKeeper(
      (path) => (this.io.read ? this.io.read(path) : Promise.reject(new Error("the desk cannot be read from here"))),
      () => Date.now(),
      () => this.onAnswer?.(),
    );
  }

  /** The reasons overlays that are on have nothing (or only part) to show, one line each. */
  notes(): string[] {
    return this.notesNow;
  }

  /** Whether any overlay needs the store's changes (the chart listens only then). */
  static wantsStore(settings: OverlaySettings): boolean {
    return settings.walls.on || settings.liq.on || settings.ghost.on || settings.bubbles.on || settings.fills.on || settings.top.on;
  }

  /** Forgets everything: another market, or every overlay turned off. */
  reset() {
    this.walls.clear();
    this.ghost.clear();
    this.wallsNow = null;
    this.liq = null;
    this.top = null;
    this.ghostQuote = null;
    this.ghostWhy = null;
    this.bubbles = [];
    this.fills = [];
    this.history.reset();
    this.keys = null;
    this.keysKey = "";
    this.notesNow = [];
    this.signature = "";
  }

  /**
   * Reads the page and brings the overlays up to date. Returns whether anything that is drawn changed since the last call.
   * Cheap: the book is a few dozen levels, the other lists a few hundred rows at the most.
   */
  sync(input: OverlayInput): boolean {
    const { settings } = input;
    if (input.market !== this.coin) {
      this.coin = input.market;
      this.reset();
      this.held = { coin: "", bars: [], at: 0, tried: 0, busy: false, error: null };
    }
    const anyOn = !input.suppressed && (OverlayEngine.wantsStore(settings) || settings.levels.on);
    if (!anyOn) {
      const had = this.signature !== "";
      this.reset();
      return had;
    }
    const feed = this.io.feed();
    const now = feed.now > 0 ? feed.now : Date.now();
    const notes: string[] = [];

    // walls
    if (settings.walls.on) {
      const book = feed.book && feed.book.coin === input.market ? feed.book : null;
      const found = findWalls(book, settings.walls);
      const levels = (book?.bids.length ?? 0) + (book?.asks.length ?? 0);
      this.wallsNow = { walls: found.walls, threshold: found.threshold, median: found.median, levels, bookCoin: feed.book?.coin ?? null };
      if (book) this.walls.feed(now, found.walls, input.tick);
      const why = wallsReason({ bookCoin: feed.book?.coin ?? null, coin: input.market, levels, threshold: found.threshold, found: found.walls.length, settings: settings.walls });
      if (why && this.walls.runs().length === 0) notes.push(why);
    } else {
      this.walls.clear();
      this.wallsNow = null;
    }

    // whale liquidations
    if (settings.liq.on) {
      const tags = whaleLiqTags(feed.xray, input.market, feed.mid, { minUsd: settings.liq.minUsd, count: settings.liq.count }, this.io.namer);
      const whales = feed.xray && feed.xray.coin === input.market ? feed.xray.whales.length : 0;
      this.liq = { tags, whales, xrayCoin: feed.xray?.coin ?? null };
      const why = liqReason({ xrayCoin: feed.xray?.coin ?? null, coin: input.market, whales, shown: tags.length, minUsd: settings.liq.minUsd });
      if (why) notes.push(why);
    } else this.liq = null;

    // Top traders: the entry and the liquidation price of each followed trader who holds this market
    if (settings.top.on) {
      const view = feed.top;
      const lines = chartLines(view, input.market, (mark) => this.io.namer(mark.address).named ? this.io.namer(mark.address).label : mark.label);
      this.top = { lines, state: view?.state ?? "waiting" };
      const why = topReason(view, input.market, lines.length);
      if (why) notes.push(why);
    } else this.top = null;

    // the ghost line
    if (settings.ghost.on) {
      const quote = pickQuote(feed.reference, input.market, settings.ghost.venue, feed.mid);
      const key = `${input.market}|${quote?.venue ?? ""}`;
      if (key !== this.ghostKey) {
        this.ghostKey = key;
        this.ghost.clear();
      }
      if (quote && !quote.stale) this.ghost.push(now, quote.mid);
      this.ghostQuote = quote;
      this.ghostWhy = ghostReason({ feedsOn: input.feedsOn, reference: feed.reference, coin: input.market, quote });
      if (this.ghostWhy) notes.push(this.ghostWhy);
    } else {
      this.ghost.clear();
      this.ghostQuote = null;
      this.ghostWhy = null;
      this.ghostKey = "";
    }

    // whale bubbles and the user's fills
    this.bubbles = settings.bubbles.on ? bubblesFrom(feed.xray?.rows, input.market, settings.bubbles.minUsd, (address) => this.io.namer(address).label) : [];
    if (settings.bubbles.on && this.bubbles.length === 0) notes.push(feed.xray ? "whales: no hit of that size seen on this market yet" : "whales: waiting for X-Ray");
    if (settings.fills.on) {
      // the session's fills and the exchange's history of the market, each fill once
      this.history.want(input.market);
      this.fills = mergeFills(fillsFrom(feed.execLog, input.market), this.history.coin === input.market ? this.history.fills : []);
      if (this.fills.length === 0) notes.push(noFillsNote(this.history.info));
      else if (this.history.info?.truncated) notes.push("fills: the exchange's history is cut at its newest 2,000 fills");
    } else this.fills = [];

    // key levels
    if (settings.levels.on) {
      this.wantBars(input.market, now);
      const last = input.candles[input.candles.length - 1];
      const visible = input.visible ? `${Math.round(input.visible[0] / 1000)}|${Math.round(input.visible[1] / 1000)}` : "";
      const key = `${input.market}|${this.held.at}|${this.held.busy}|${this.held.error ?? ""}|${input.candles.length}|${last?.t ?? 0}|${last?.h ?? 0}|${last?.l ?? 0}|${visible}`;
      if (key !== this.keysKey) {
        this.keysKey = key;
        this.keys = keyLevels({ hourBars: this.held.coin === input.market ? this.held.bars : [], candles: input.candles, candleMs: input.intervalMs, now, visible: input.visible, reading: this.held.busy, error: this.held.error });
      }
      if (this.keys) for (const note of this.keys.notes) notes.push(note);
    } else {
      this.keys = null;
      this.keysKey = "";
    }

    this.notesNow = notes;
    const signature = this.signatureOf();
    const changed = signature !== this.signature;
    this.signature = signature;
    return changed;
  }

  private ghostKey = "";

  private signatureOf(): string {
    const lastGhost = this.ghost.last();
    const lastBubble = this.bubbles[this.bubbles.length - 1];
    const lastFill = this.fills[this.fills.length - 1];
    return [
      this.walls.count(),
      this.wallsNow ? Math.round(this.wallsNow.threshold) : "",
      this.wallsNow?.walls.map((wall) => `${wall.side}${wall.px}:${Math.round(wall.usd)}`).join(",") ?? "",
      this.liq?.tags.map((tag) => `${tag.address}${tag.px}`).join(",") ?? "",
      this.top ? `${this.top.state}:${this.top.lines.map((line) => `${line.kind}${line.px}${line.text}${line.stale ? "s" : ""}`).join(",")}` : "",
      lastGhost ? `${lastGhost.t}:${lastGhost.px}` : "",
      this.ghostQuote ? `${this.ghostQuote.venue}${this.ghostQuote.gapBps?.toFixed(1)}${this.ghostQuote.stale}` : "",
      this.bubbles.length,
      lastBubble?.id ?? "",
      this.fills.length,
      lastFill ? `${lastFill.id}${lastFill.m5}${lastFill.m30}` : "",
      this.keys ? `${this.keys.day?.pdh}${this.keys.day?.pdl}${this.keys.sessions.length}${this.keys.profile?.poc}` : "",
      this.notesNow.join("|"),
    ].join("~");
  }

  // the hour bars of the days and sessions: asked once, asked again when they are old

  private wantBars(coin: string, now: number) {
    const held = this.held;
    if (held.coin !== coin) {
      this.held = { coin, bars: [], at: 0, tried: 0, busy: false, error: null };
    }
    const entry = this.held;
    if (entry.busy || !this.io.ask) return;
    const fresh = entry.at > 0 && now - entry.at < BARS_TTL_MS;
    if (fresh || now - entry.tried < (entry.error ? BARS_RETRY_MS : 3_000)) return;
    entry.busy = true;
    entry.tried = now;
    this.io.ask("/api/script/bars", { coin, interval: "1h", bars: 72 }).then(
      (answer) => {
        const bars = barsOf(answer);
        if (this.held === entry) {
          entry.bars = bars;
          entry.at = Math.max(1, this.io.feed().now || Date.now());
          entry.error = bars.length === 0 ? "KERF has no hour bars for this market" : null;
        }
        entry.busy = false;
        this.onAnswer?.();
      },
      (error: unknown) => {
        entry.error = error instanceof Error ? error.message : String(error);
        entry.busy = false;
        this.onAnswer?.();
      },
    );
  }
}

/** The hour bars of an answer of `POST /api/script/bars`: time, high, low and volume where it has them. */
export function barsOf(answer: unknown): LevelBar[] {
  const body = answer as { time?: unknown; high?: unknown; low?: unknown; volume?: unknown } | null;
  if (!body || !Array.isArray(body.time) || !Array.isArray(body.high) || !Array.isArray(body.low)) return [];
  const out: LevelBar[] = [];
  const volume = Array.isArray(body.volume) ? (body.volume as unknown[]) : [];
  body.time.forEach((t, i) => {
    const h = body.high instanceof Array ? Number(body.high[i]) : NaN;
    const l = body.low instanceof Array ? Number(body.low[i]) : NaN;
    if (typeof t !== "number" || !(h > 0) || !(l > 0)) return;
    const v = Number(volume[i]);
    out.push({ t, h, l, ...(v > 0 ? { v } : {}) });
  });
  return out;
}

