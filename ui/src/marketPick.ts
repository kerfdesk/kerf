// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Markets field of a bot (Connect a bot, a bot's settings, Move to LIVE): a choice with search over the desk's own list of
// Hyperliquid markets (perps, HIP-3 with their dex, spot pairs), never free text that the exchange refuses order after order.
// A name is kept as the exchange spells it (`xyz:XYZ100`, the spot pair HYPE/USDC as `@107`): the same rule as the server's
// `bots::exact_coin`, so case matters nowhere after. Pure: no DOM.

import type { Market } from "./types";

/** One market the field offers. */
export interface Pickable {
  /** the exchange's own name, the one kept: "BTC", "xyz:XYZ100", "@107" */
  coin: string;
  /** what is shown: the coin, or the pair of a spot market ("HYPE/USDC") */
  label: string;
  /** "" for a perp of the main dex, the dex of a HIP-3 market ("xyz"), "spot" */
  venue: string;
  /** 24 h notional, USD */
  volume: number;
}

/** The bots a market may already belong to (the rows of `/api/bots/state`). */
export interface TakenRow {
  id: number;
  name: string;
  mode: string;
  coins: string[];
}

/**
 * Who already trades where, in one world: a market that is named is one bot's (`market_taken` on the server). A bot with no markets named
 * has every market that is not named for another bot, and takes none from a list: two such bots work beside each other, and the desk
 * holds a market for the one that is on it.
 */
export interface Taken {
  /** lower-case coin -> the bot whose list names it */
  by: Map<string, string>;
  /** a bot of this world with no markets named: it trades the markets nobody names */
  all: string | null;
}

export function pickables(markets: Market[]): Pickable[] {
  return markets.map((m) => {
    const spot = m.kind === "spot";
    return {
      coin: m.coin,
      label: spot ? m.name || m.coin : m.coin,
      venue: spot ? "spot" : m.hip3 ? m.dex : "",
      volume: Number.isFinite(m.volume) ? m.volume : 0,
    };
  });
}

/** The market a name means: the exact coin, the coin in any case, or the pair of a spot market in any case. */
export function resolve(list: Pickable[], name: string): Pickable | null {
  const n = name.trim();
  if (!n) return null;
  const lower = n.toLowerCase();
  return (
    list.find((p) => p.coin === n) ??
    list.find((p) => p.coin.toLowerCase() === lower) ??
    list.find((p) => p.venue === "spot" && p.label.toLowerCase() === lower) ??
    null
  );
}

/** What is shown for a kept coin: the pair of a spot market, the coin itself otherwise (and when the list is not read). */
export function labelOf(list: Pickable[], coin: string): string {
  return list.find((p) => p.coin === coin)?.label ?? coin;
}

/** Names as a person types or pastes them: "BTC, ETH sol" -> three. */
export function parseNames(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((n) => n.trim())
    .filter(Boolean);
}

const quoted = (names: string[]) => names.map((n) => `“${n}”`);

function list(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The red line under the field, in the server's own words. */
export function refusalText(unknown: string[], taken: { name: string; by: string }[]): string {
  const parts: string[] = [];
  if (unknown.length === 1) parts.push(`${quoted(unknown)[0]} is not a Hyperliquid market`);
  else if (unknown.length > 1) parts.push(`${list(quoted(unknown))} are not Hyperliquid markets`);
  for (const t of taken) parts.push(`“${t.name}” already belongs to ${t.by}`);
  return parts.join("; ");
}

/** The markets of the other bots of `world` (`self`: the bot whose markets these are). */
export function takenIn(rows: TakenRow[] | null | undefined, world: string, self?: number): Taken {
  const by = new Map<string, string>();
  let all: string | null = null;
  for (const row of rows ?? []) {
    if (row.id === self || row.mode !== world) continue;
    if (!row.coins.length) all ??= row.name;
    for (const coin of row.coins) if (!by.has(coin.toLowerCase())) by.set(coin.toLowerCase(), row.name);
  }
  return { by, all };
}

/** The bot a market is taken by, or null. */
export function takenBy(taken: Taken, coin: string): string | null {
  return taken.by.get(coin.toLowerCase()) ?? null;
}

/** What is said of a bot with no markets named: every market, or - beside other bots of its world - every market that is not theirs. */
export function noListWords(taken: Taken): "all" | "all others" {
  return taken.all !== null || taken.by.size > 0 ? "all others" : "all";
}

/**
 * Names added to the chosen ones. With the list read: each name becomes its exact coin, once; a name that is no market, or one
 * another bot of the world has, is not added and comes back to be said. With no list yet (a first start, no connection): the names
 * are kept as written, and checked when the list comes (`recheck`).
 */
export function addNames(
  all: Pickable[],
  chosen: string[],
  names: string[],
  taken: Taken = { by: new Map(), all: null },
): { coins: string[]; unknown: string[]; taken: { name: string; by: string }[] } {
  const coins = [...chosen];
  const unknown: string[] = [];
  const held: { name: string; by: string }[] = [];
  const has = (coin: string) => coins.some((c) => c.toLowerCase() === coin.toLowerCase());
  for (const name of names) {
    if (!all.length) {
      if (!has(name)) coins.push(name);
      continue;
    }
    const market = resolve(all, name);
    if (!market) {
      if (!unknown.includes(name)) unknown.push(name);
      continue;
    }
    const by = takenBy(taken, market.coin);
    if (by) {
      held.push({ name: market.label, by });
      continue;
    }
    if (!has(market.coin)) coins.push(market.coin);
  }
  return { coins, unknown, taken: held };
}

/** Chosen names once the list is read: each in the exchange's spelling, and those that are no market taken out to be said. */
export function recheck(all: Pickable[], chosen: string[]): { coins: string[]; unknown: string[] } {
  if (!all.length) return { coins: chosen, unknown: [] };
  const coins: string[] = [];
  const unknown: string[] = [];
  for (const name of chosen) {
    const market = resolve(all, name);
    if (!market) unknown.push(name);
    else if (!coins.includes(market.coin)) coins.push(market.coin);
  }
  return { coins, unknown };
}

/**
 * The list under what is typed: a whole name first, then names that begin with it (the ticker of a HIP-3 market counts: "nv"
 * finds xyz:NVDA), then names that hold it; the main dex before HIP-3 and spot, then by volume. Chosen ones are left out.
 */
export function search(all: Pickable[], query: string, chosen: string[], limit = 8): Pickable[] {
  const q = query.trim().toLowerCase();
  const kept = new Set(chosen.map((c) => c.toLowerCase()));
  const rank = (p: Pickable): number => {
    if (!q) return 3;
    const label = p.label.toLowerCase();
    const coin = p.coin.toLowerCase();
    const ticker = label.includes(":") ? label.slice(label.indexOf(":") + 1) : label;
    if (label === q || coin === q || ticker === q) return 0;
    if (label.startsWith(q) || ticker.startsWith(q) || coin.startsWith(q)) return 1;
    if (label.includes(q)) return 2;
    return -1;
  };
  return all
    .filter((p) => !kept.has(p.coin.toLowerCase()))
    .map((p) => ({ p, r: rank(p) }))
    .filter((x) => x.r >= 0)
    .sort(
      (a, b) =>
        a.r - b.r ||
        Number(a.p.venue !== "") - Number(b.p.venue !== "") ||
        b.p.volume - a.p.volume ||
        a.p.label.localeCompare(b.p.label),
    )
    .slice(0, limit)
    .map((x) => x.p);
}

/** The quick chips under the field: the most traded perps of the main dex, by the list's own volume (not a fixed four). */
export function quickPicks(all: Pickable[], count = 4): Pickable[] {
  return all
    .filter((p) => p.venue === "")
    .sort((a, b) => b.volume - a.volume)
    .slice(0, count);
}
