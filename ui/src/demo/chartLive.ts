// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the sandbox adds for the chart's overlays, so the website's demo and the layout tests show each one with believable
// data: walls in the order book (a resting order several times its usual size, for a few minutes of simulated time) and the
// read-only reference feeds (Binance's and Coinbase's price of the selected market, a few basis points off Hyperliquid's, now
// ahead of it, now behind). Everything here is made up from the market, the tick and the seed alone: the same visit shows the
// same walls. The feeds are off, as in the real desk, until the page turns them on (`setDemoFeeds`, or the browser's
// `kerf.demo.feeds` set to `on`). No DOM, erasable TypeScript only.

type Json = Record<string, unknown>;

const mix = (a: number, b: number, c: number): number => {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b) ^ Math.imul(c | 0, 0xc2b2ae35)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

/** One tick of the simulated clock lasts this many ms (./sim.ts); a wall stands for about four minutes of it. */
const WALL_TICKS = 1900;

/**
 * How many times its usual size the order at a price of the book is: 1 for most, 5 to 13 for about one price in nine, each for
 * a stretch of ticks of its own (they start and end at different times, so the wall history of a chart has bands of unequal length).
 */
export function wallFactor(market: number, priceIndex: number, tickNo: number): number {
  const slot = Math.floor((tickNo + (Math.abs(priceIndex) % 41) * 37) / WALL_TICKS);
  const roll = mix(market * 3 + 1, priceIndex, slot);
  if (roll >= 0.11) return 1;
  return 5 + 8 * (roll / 0.11);
}

let feedsOn = false;
let feedsRead = false;

function readFlag(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("kerf.demo.feeds") === "on";
  } catch {
    return false;
  }
}

/** The read-only feeds of the sandbox: on once the page asked for them (the browser's saved flag counts at the first look). */
export function demoFeeds(): boolean {
  if (!feedsRead) {
    feedsRead = true;
    feedsOn = readFlag();
  }
  return feedsOn;
}

/** What the browser kept from the last visit, read again: a new simulated desk starts from it (./setup.ts). */
export function savedDemoFeeds(): boolean {
  return readFlag();
}

export function setDemoFeeds(on: boolean): void {
  feedsRead = true;
  feedsOn = on;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem("kerf.demo.feeds", on ? "on" : "off");
  } catch {
    // kept for this page only
  }
}

export interface ReferenceInput {
  coin: string;
  /** a spot pair or a HIP-3 market has no reference symbol */
  none: string | null;
  mid: number;
  now: number;
  seed: number;
  /** the market's price grid, for rounding the quotes */
  decimals: number;
}

const FEEDS = [
  { venue: "Binance", symbol: "SPOT", lead: 1.0, offset: 0 },
  { venue: "Coinbase", symbol: "USD", lead: 0.7, offset: 0.6 },
];

/**
 * `state.reference` as the core sends it. Off: `{ allowed: false }`. On: the quotes of the selected market, each a mid that
 * wanders around Hyperliquid's by a few bps (a slow swing and a quick one, so the gap changes sign now and then).
 */
export function referenceView(input: ReferenceInput): Json {
  if (!demoFeeds()) return { allowed: false };
  if (input.none) return { allowed: true, coin: input.coin, quotes: [], none_reason: input.none };
  const quotes = FEEDS.map((feed, i) => {
    const t = input.now / 1000;
    const swing = 3.2 * Math.sin(t / 11 + i) * feed.lead + 1.1 * Math.sin(t / 2.3 + i * 2) + feed.offset;
    const noise = (mix(input.seed, Math.floor(input.now / 250), i + 7) - 0.5) * 0.8;
    const mid = input.mid / (1 + (swing + noise) / 10_000);
    const rounded = Number(mid.toFixed(Math.max(0, input.decimals)));
    return {
      source: feed.venue.toLowerCase(),
      venue: feed.venue,
      symbol: feed.symbol,
      scale: 1,
      perp: false,
      bid: rounded,
      ask: rounded,
      mid: rounded,
      basis_bps: (input.mid / rounded - 1) * 10_000,
      age_ms: 30 + Math.floor(mix(input.seed, Math.floor(input.now / 250), i) * 90),
      stale: false,
      state: "live",
      reason: null,
      host: feed.venue === "Binance" ? "data-stream.binance.vision" : "ws-feed.exchange.coinbase.com",
    };
  });
  return { allowed: true, coin: input.coin, quotes };
}
