// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Order flow signals as the screen shows them: the weighted book imbalance (OBI) as a bar centred on
// zero, VPIN as a gauge with its bucket count, and the absorptions at the touch as badges on a book
// or ladder row and as markers on the candle chart. The numbers come from the core (`state.micro`,
// crates/kerf/src/core_micro.rs); this file only says how they are laid out. No DOM and no React in
// here, so it is tested on its own (tests/microflow.test.mjs).

import type { Micro, MicroAbsorption } from "./types";

// the readouts

/** VPIN at or above this is high flow toxicity: the Toxicity Guard's own default for a step back. */
export const VPIN_HIGH = 0.6;
/** VPIN at or above this is the guard's default for coming off the book. */
export const VPIN_EXTREME = 0.8;

/** The OBI bar: a track with its zero in the middle, filled toward the heavier side. */
export interface ObiBar {
  /** left edge of the fill, percent of the track */
  left: number;
  /** width of the fill, percent of the track */
  width: number;
  /** `bid`: the bids outweigh the asks, `ask`: the asks do, `flat`: neither (or no value yet) */
  side: "bid" | "ask" | "flat";
  /** "+0.34", "-0.12", "0.00"; "—" without a value */
  text: string;
}

/** The bar of an imbalance from -1 to +1; a value the desk does not have yet is an empty bar and "—". */
export function obiBar(obi: number | null | undefined): ObiBar {
  if (typeof obi !== "number" || !Number.isFinite(obi)) return { left: 50, width: 0, side: "flat", text: "—" };
  const value = Math.max(-1, Math.min(1, obi));
  const shown = Math.round(value * 100) / 100;
  const width = Math.round(Math.abs(value) * 50 * 100) / 100;
  const text = shown === 0 ? "0.00" : `${shown > 0 ? "+" : "-"}${Math.abs(shown).toFixed(2)}`;
  if (shown === 0) return { left: 50, width, side: "flat", text };
  return { left: value > 0 ? 50 : Math.round((50 - width) * 100) / 100, width, side: value > 0 ? "bid" : "ask", text };
}

export type VpinTone = "none" | "calm" | "high" | "extreme";

/** The VPIN gauge: how full it is, how toxic the flow reads, and how many buckets it stands on. */
export interface VpinGauge {
  /** fill, percent of the track */
  fill: number;
  tone: VpinTone;
  /** "0.62"; "—" until the desk has five full buckets */
  text: string;
  /** "7/10": full buckets of the window; "—" without a reading of the market */
  buckets: string;
  /** how full the bucket being filled is, percent */
  filling: number;
}

/** The gauge of the core's VPIN fields (`state.micro`). */
export function vpinGauge(micro: Pick<Micro, "vpin" | "vpin_buckets" | "vpin_window" | "vpin_filling"> | null | undefined): VpinGauge {
  if (!micro) return { fill: 0, tone: "none", text: "—", buckets: "—", filling: 0 };
  const window = Number.isFinite(micro.vpin_window) && micro.vpin_window > 0 ? Math.floor(micro.vpin_window) : 10;
  const full = Math.max(0, Math.min(window, Math.floor(Number.isFinite(micro.vpin_buckets) ? micro.vpin_buckets : 0)));
  const buckets = `${full}/${window}`;
  const filling = Math.round(Math.max(0, Math.min(1, Number.isFinite(micro.vpin_filling) ? micro.vpin_filling : 0)) * 100);
  const vpin = micro.vpin;
  if (typeof vpin !== "number" || !Number.isFinite(vpin)) return { fill: 0, tone: "none", text: "—", buckets, filling };
  const value = Math.max(0, Math.min(1, vpin));
  return { fill: Math.round(value * 1000) / 10, tone: value >= VPIN_EXTREME ? "extreme" : value >= VPIN_HIGH ? "high" : "calm", text: value.toFixed(2), buckets, filling };
}

/** The tooltip of the readouts: what each number is, and what it is now. */
export function signalsTitle(micro: Micro | null | undefined): string {
  const obi = obiBar(micro?.obi);
  const vpin = vpinGauge(micro);
  return [
    "Order flow of the selected market, read by the desk from its book and prints",
    `OBI ${obi.text}: the top ten levels weighted by their distance from the mid; + when the bids are heavier, - when the asks are`,
    `VPIN ${vpin.text}: how one-sided the last ${vpin.buckets.split("/")[1] ?? 10} buckets of volume were, 0 balanced to 1 one side (${vpin.buckets} buckets full)`,
    micro?.absorbing ? `Absorbing: the ${micro.absorbing} took the flow in the last 5 s` : "Absorbing: none in the last 5 s",
  ].join("\n");
}

// absorptions

/** An absorption is shown on a row and on the chart's recent edge for this long, ms. */
export const ABSORPTION_SHOW_MS = 60_000;
/** How many absorptions the page keeps for the chart. */
export const ABSORPTION_LOG_KEEP = 300;

/** "12 s", "3 min 05 s": the age of an event. */
export function ageText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${String(seconds % 60).padStart(2, "0")} s`;
}

/** Dollars as a short tooltip number: "$412,300". */
function usdText(value: number): string {
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

/** The lines of the tooltip of one absorption. `pxText` writes the price on the market's grid. */
export function absorptionLines(event: MicroAbsorption, now: number, pxText: (px: number) => string): string[] {
  const bid = event.side === "bid";
  return [
    `Absorption at the best ${event.side} ${pxText(event.px)}: ${bid ? "support" : "resistance"}`,
    `${bid ? "sells" : "buys"} hit ${usdText(event.hit_usd)} into ${usdText(event.shown_usd)} shown, and the level held`,
    `${ageText(now - event.at_ms)} ago`,
  ];
}

/** What a row of the book or ladder carries for an absorption at its price. */
export interface AbsorptionBadge {
  side: "bid" | "ask";
  event: MicroAbsorption;
  /** 1 for a fresh one, fading to 0.45 as it nears `ABSORPTION_SHOW_MS` */
  strength: number;
  title: string;
}

/**
 * The newest absorption at a row's price (within half a tick) that is not older than
 * `ABSORPTION_SHOW_MS`, as the badge of that row; null when there is none.
 */
export function absorptionAtPrice(events: readonly MicroAbsorption[], px: number, tick: number, now: number, pxText: (px: number) => string): AbsorptionBadge | null {
  if (!(tick > 0)) return null;
  let best: MicroAbsorption | null = null;
  for (const event of events) {
    const age = now - event.at_ms;
    if (age > ABSORPTION_SHOW_MS || age < -1_000) continue;
    if (Math.abs(event.px - px) > tick / 2 + 1e-9) continue;
    if (best === null || event.at_ms > best.at_ms) best = event;
  }
  if (!best) return null;
  const age = Math.max(0, now - best.at_ms);
  return { side: best.side, event: best, strength: Math.round((1 - 0.55 * Math.min(1, age / ABSORPTION_SHOW_MS)) * 100) / 100, title: absorptionLines(best, now, pxText).join("\n") };
}

// the page's own list of absorptions, for the chart

/** The absorptions this page has seen of one market, oldest first. */
export interface AbsorptionLog {
  coin: string;
  list: MicroAbsorption[];
}

export const EMPTY_LOG: AbsorptionLog = { coin: "", list: [] };

const keyOf = (event: MicroAbsorption) => `${event.side}|${event.at_ms}|${event.px}`;

/**
 * The log after a `state.micro` came in: the events it holds that the log does not are added, the
 * oldest fall out past `ABSORPTION_LOG_KEEP`. Another market starts the log over. Without news the
 * very same object comes back, so nothing that reads it is drawn again.
 */
export function mergeAbsorptions(log: AbsorptionLog, micro: Micro | null | undefined): AbsorptionLog {
  if (!micro) return log;
  const incoming = Array.isArray(micro.absorptions) ? micro.absorptions : [];
  if (micro.coin !== log.coin) return { coin: micro.coin, list: [...incoming].sort((a, b) => a.at_ms - b.at_ms).slice(-ABSORPTION_LOG_KEEP) };
  const seen = new Set(log.list.map(keyOf));
  const fresh = incoming.filter((event) => !seen.has(keyOf(event)));
  if (fresh.length === 0) return log;
  const list = [...log.list, ...fresh].sort((a, b) => a.at_ms - b.at_ms);
  return { coin: log.coin, list: list.length > ABSORPTION_LOG_KEEP ? list.slice(-ABSORPTION_LOG_KEEP) : list };
}

// the markers on the candle chart

/** The size of a marker (a triangle), px. */
export const MARK_SIZE = 9;

/** One absorption as the chart draws it: where, and which way it points. */
export interface AbsorptionMark {
  event: MicroAbsorption;
  /** the centre of the marker in the pane, px */
  x: number;
  y: number;
  /** a bid absorbs sells: the marker points up from the price (support); an ask points down (resistance) */
  up: boolean;
  /** 1 for a fresh one, fading with age */
  alpha: number;
}

/**
 * The markers of the absorptions that are on the pane: at the time of the event (`xOf`, null when
 * the time is not on the chart) and at its price (`yOf`), inside a pane `width` wide and `priceH`
 * tall. Several events on the same spot are kept (the newest one is drawn last, on top).
 */
export function absorptionMarks(events: readonly MicroAbsorption[], xOf: (t: number) => number | null, yOf: (px: number) => number | null, width: number, priceH: number, now: number): AbsorptionMark[] {
  const marks: AbsorptionMark[] = [];
  for (const event of events) {
    const x = xOf(event.at_ms);
    const y = yOf(event.px);
    if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < -MARK_SIZE || x > width + MARK_SIZE || y < 0 || y > priceH) continue;
    const age = Math.max(0, now - event.at_ms);
    marks.push({ event, x, y, up: event.side === "bid", alpha: Math.round((1 - 0.5 * Math.min(1, age / 3_600_000)) * 100) / 100 });
  }
  return marks.sort((a, b) => a.event.at_ms - b.event.at_ms);
}

/** The marker under a pointer (the newest of those within `reach` px), or null. */
export function markAt(marks: readonly AbsorptionMark[], x: number, y: number, reach = MARK_SIZE): AbsorptionMark | null {
  let best: AbsorptionMark | null = null;
  for (const mark of marks) {
    if (Math.abs(mark.x - x) > reach || Math.abs(mark.y - y) > reach) continue;
    if (best === null || mark.event.at_ms >= best.event.at_ms) best = mark;
  }
  return best;
}
