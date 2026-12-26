// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Whale liquidations on the price scale: the liquidation price of each large account X-Ray reads on the chart's market,
// as a tag ("Whale 0x1234...abcd Liq $1.8M", or the account's name where it has one), nearest to the price first and
// no more than the user asked for, laid out so that no two tags overlap. The prices are the exchange's own for each
// account (`liquidation_px` of its position), never a guess. No DOM and no React in here, so it is tested on its own
// (tests/whale-liq.test.mjs).

import type { Xray, XrayWhale } from "./types";

export interface LiqTag {
  address: string;
  /** the account's name, or its shortened address */
  label: string;
  /** a name the desk knows it by (a tag of the user's, a vault), not an address */
  named: boolean;
  /** the liquidation price and the position it would close, USD */
  px: number;
  usd: number;
  side: "long" | "short";
  /** from the mid, bps: negative below it */
  distanceBps: number;
  text: string;
}

/** What the tag says of a size: `$1.8M`, `$640K`, `$90K`, `$850`. */
export function liqUsd(usd: number): string {
  const abs = Math.abs(usd);
  if (abs >= 1e9) return `$${(abs / 1e9).toFixed(abs >= 1e10 ? 0 : 1)}B`;
  if (abs >= 1e6) return `$${(abs / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e3) return `$${(abs / 1e3).toFixed(0)}K`;
  return `$${abs.toFixed(0)}`;
}

/** The words of a tag: the name where there is one, "Whale" and the address where there is not. */
export function liqText(label: string, named: boolean, usd: number): string {
  return `${named ? label : `Whale ${label}`} Liq ${liqUsd(usd)}`;
}

export interface LiqOptions {
  minUsd: number;
  count: number;
}

/** What a name lookup answers: the label to show, and whether it is a name (true) or the address shortened (false). */
export type Namer = (address: string) => { label: string; named: boolean };

/**
 * The tags for the accounts of an X-Ray view: each one's position on this market with a liquidation price, worth at least
 * `minUsd`, nearest to `mid` first, at most `count`. An X-Ray view of another market gives none (its positions are of that
 * market). `mid` falls back to the view's own mid.
 */
export function whaleLiqTags(xray: Pick<Xray, "coin" | "mid" | "whales"> | null | undefined, coin: string, mid: number | null, options: LiqOptions, namer: Namer): LiqTag[] {
  if (!xray || xray.coin !== coin) return [];
  const price = mid != null && mid > 0 ? mid : xray.mid;
  if (price == null || !(price > 0)) return [];
  const tags: LiqTag[] = [];
  const seen = new Set<string>();
  for (const whale of xray.whales as readonly XrayWhale[]) {
    const position = whale.position;
    if (!position || position.coin !== coin) continue;
    const liq = position.liquidation_px;
    if (liq == null || !(liq > 0) || !Number.isFinite(liq)) continue;
    const usd = Math.abs(position.position_value);
    if (!(usd >= options.minUsd)) continue;
    if (seen.has(whale.address)) continue;
    seen.add(whale.address);
    const name = namer(whale.address);
    tags.push({
      address: whale.address,
      label: name.label,
      named: name.named,
      px: liq,
      usd,
      side: position.szi >= 0 ? "long" : "short",
      distanceBps: (liq / price - 1) * 10_000,
      text: liqText(name.label, name.named, usd),
    });
  }
  tags.sort((a, b) => Math.abs(a.distanceBps) - Math.abs(b.distanceBps) || b.usd - a.usd);
  return tags.slice(0, Math.max(0, Math.floor(options.count)));
}

export interface PlacedTag {
  tag: LiqTag;
  /** where the price is on the pane, and where its tag stands (moved off the price when a neighbour is in the way) */
  y: number;
  labelY: number;
}

/**
 * Rows of tags that sit on a rail: each keeps its own row (`y`) unless that is within `gap` px of the row above it, then it
 * steps down; a run pushed past the bottom is pulled back up. Works in place on rows sorted by `y`, keeping them inside
 * [top, bottom]. A rail with more rows than room has them closer than `gap`: the caller drops the extras first.
 */
export function stackRows<T extends { y: number; labelY: number }>(rows: T[], top: number, bottom: number, gap = 14): T[] {
  rows.sort((a, b) => a.y - b.y);
  let last = top - gap;
  for (const row of rows) {
    row.labelY = Math.max(row.y, last + gap, top);
    last = row.labelY;
  }
  let limit = bottom;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].labelY > limit) rows[i].labelY = limit;
    limit = rows[i].labelY - gap;
  }
  return rows;
}

/**
 * What each tag of the chart's right-hand rail is worth when the pane has fewer rows than tags (a lower number wins the room).
 * The ghost line's tag and the biggest live wall's lead the rail: a pane short of rows drops the lesser tags, never the one
 * thing the Walls button is for. After them the whales' liquidation prices, then the previous day's range, the POC, and last
 * the value area and the walls after the biggest.
 */
export const RAIL_PRIO = { ghost: -1, leadWall: -1, liq: 0, liqOffScale: 1, previousDay: 1, top: 2, poc: 2, valueArea: 3, wall: 3 } as const;

/** The tags a rail of `rows` rows keeps (the lowest `prio` first, the higher price first among equals) and how many it left out. */
export function pickRail<T extends { prio: number; y: number }>(items: readonly T[], rows: number): { kept: T[]; dropped: number } {
  const room = Math.max(1, Math.floor(rows));
  const ranked = [...items].sort((a, b) => a.prio - b.prio || a.y - b.y);
  return { kept: ranked.slice(0, room), dropped: Math.max(0, ranked.length - room) };
}

/** The row each tag takes: its price's row, pushed away from the tag above it so that none is nearer than `gap` px. Tags off the pane are left out (and counted). */
export function placeLiqTags(tags: readonly LiqTag[], yOf: (px: number) => number | null, priceH: number, gap = 14): { placed: PlacedTag[]; above: number; below: number } {
  const rows: PlacedTag[] = [];
  let above = 0;
  let below = 0;
  for (const tag of tags) {
    const y = yOf(tag.px);
    if (y == null || !Number.isFinite(y)) continue;
    if (y < 0) {
      above += 1;
      continue;
    }
    if (y > priceH) {
      below += 1;
      continue;
    }
    rows.push({ tag, y, labelY: y });
  }
  return { placed: stackRows(rows, 8, priceH - 8, gap), above, below };
}

/** Why the overlay shows nothing, in one line; null when it shows something. */
export function liqReason(input: { xrayCoin: string | null; coin: string; whales: number; shown: number; minUsd: number }): string | null {
  if (input.xrayCoin !== input.coin) return `whale liq: X-Ray reads the selected market only (${input.xrayCoin ?? "none yet"})`;
  if (input.whales === 0) return "whale liq: X-Ray has read no large account on this market yet";
  if (input.shown === 0) return "whale liq: no account X-Ray read has a liquidation price on this market at that size";
  return null;
}
