// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The list of markets under the market's button (v1.3.1), without the page: which markets a tab has, what the field finds, the order of a column.
// The order is taken when the list opens, when a tab, a column or the text changes, and never while a person looks at it: a row that moves away
// under the pointer is another market chosen. Tests: tests/market-menu.test.mjs.

import { isSpot } from "./carry.ts";
import type { Market } from "./types";

export type MenuTab = "all" | "favorites" | "crypto" | "hip3" | "spot";
export const MENU_TABS: { id: MenuTab; label: string; title: string }[] = [
  { id: "all", label: "All", title: "Every market of Hyperliquid" },
  { id: "favorites", label: "Favorites", title: "The markets with a star" },
  { id: "crypto", label: "Crypto", title: "Perpetuals on coins, run by Hyperliquid's validators" },
  { id: "hip3", label: "Stocks and more", title: "HIP-3: perpetuals run by other teams on stocks, indices, commodities and currencies" },
  { id: "spot", label: "Spot", title: "Tokens against USDC: no leverage and no shorts" },
];

export type MenuColumn = "name" | "price" | "day" | "volume" | "funding";
export interface MenuSort {
  column: MenuColumn;
  /** the largest first (a name: from Z) */
  down: boolean;
}
export const MENU_SORT: MenuSort = { column: "volume", down: true };

/** A press on the head of a column: the column chosen turns around, another one starts with its largest (names with A). */
export function sortBy(now: MenuSort, column: MenuColumn): MenuSort {
  return now.column === column ? { column, down: !now.down } : { column, down: column !== "name" };
}

/** The change of the day in percent, or null when the price of a day ago is not known. */
export const dayMove = (market: Market, mid?: number): number | null => (market.prev_day > 0 ? ((mid ?? market.mark) / market.prev_day - 1) * 100 : null);

const inTab = (market: Market, tab: MenuTab, stars: ReadonlySet<string>): boolean =>
  tab === "all" || (tab === "favorites" ? stars.has(market.coin) : tab === "spot" ? isSpot(market) : !isSpot(market) && market.hip3 === (tab === "hip3"));

const label = (market: Market): string => (market.name || market.coin).toLowerCase();

/**
 * The coins of the list, in its order: the starred ones first, then by the column; a market without the figure of the column is last either way.
 * Text looks in the names of the whole tab; an exact name comes before the names it is a part of.
 */
export function menuOrder(markets: readonly Market[], mids: Readonly<Record<string, number>>, stars: ReadonlySet<string>, view: { tab: MenuTab; query: string; sort: MenuSort }): string[] {
  const query = view.query.trim().toLowerCase();
  const symbol = (market: Market) => label(market).split(":").pop()!.split("/")[0];
  const value = (market: Market): number | null => {
    const mid = mids[market.coin];
    switch (view.sort.column) {
      case "price":
        return (mid ?? market.mark) > 0 ? (mid ?? market.mark) : null;
      case "day":
        return dayMove(market, mid);
      case "funding":
        return isSpot(market) ? null : market.funding;
      default:
        return market.volume;
    }
  };
  const turn = view.sort.down ? -1 : 1;
  return markets
    .filter((market) => inTab(market, view.tab, stars) && (query === "" || label(market).includes(query) || market.coin.toLowerCase().includes(query)))
    .map((market) => ({ market, value: value(market), exact: query !== "" && symbol(market) === query, star: stars.has(market.coin) }))
    .sort((a, b) => {
      if (a.exact !== b.exact) return a.exact ? -1 : 1;
      if (a.star !== b.star) return a.star ? -1 : 1;
      if (view.sort.column === "name") return turn * label(a.market).localeCompare(label(b.market)) || b.market.volume - a.market.volume;
      if (a.value === null || b.value === null) return a.value === b.value ? b.market.volume - a.market.volume : a.value === null ? 1 : -1;
      return turn * (a.value - b.value) || b.market.volume - a.market.volume;
    })
    .map((entry) => entry.market.coin);
}

/** The rows of a long list that are drawn: those in sight and `spare` more on each side. */
export function rowsInSight(count: number, scrollTop: number, height: number, rowPx: number, spare = 6): { from: number; to: number } {
  const from = Math.max(0, Math.min(count, Math.floor(scrollTop / rowPx) - spare));
  return { from, to: Math.max(from, Math.min(count, Math.ceil((scrollTop + height) / rowPx) + spare)) };
}
