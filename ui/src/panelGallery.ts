// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Add a panel (owner 21.12, v130/design/live-panels.png): the gallery of the desk's panels in three groups, one line on what each is for,
// and a search by meaning: "funding" finds Derivatives, "big orders" finds X-Ray, "ladder" finds the DOM. Pure: no DOM, no React.
// Erasable TypeScript only (the tests load it with Node's type stripping).

import type { PanelKind } from "./workspaceTree.ts";

export interface GalleryGroup {
  id: "trade" | "flow" | "watch";
  title: string;
  kinds: PanelKind[];
}

/** The three groups and their panels, in the gallery's order. Radar and Pairs are Labs panels: they show only with Labs on. */
export const GALLERY_GROUPS: readonly GalleryGroup[] = [
  { id: "trade", title: "Trade", kinds: ["chart", "dom", "order", "positions"] },
  { id: "flow", title: "Read the flow", kinds: ["xray", "footprint", "derivs", "pulse"] },
  { id: "watch", title: "Watch, automate, review", kinds: ["markets", "guard", "rules", "script", "analytics", "radar", "pairs"] },
];

/** One line on what a panel is for, as a person who has never seen it reads it. */
export const GALLERY_LINES: Record<PanelKind, string> = {
  chart: "Candles, drawings and studies; one, two or four charts",
  dom: "The order book and the price ladder of this market",
  order: "Smart Maker, ladders, Passive TWAP, Iceberg, Breakout",
  positions: "Positions, open orders and the execution log",
  xray: "The biggest market orders and the wallets behind them",
  footprint: "Volume at each price inside every candle, and the TPO profile",
  derivs: "Funding, open interest and the market stats card",
  pulse: "Market Pulse and the Perp Pulse card; News with Labs on",
  markets: "The Hyperliquid markets: crypto perps, HIP-3 and spot, with favorites",
  guard: "Watches oracle gap, book depth and spread; acts on a trip",
  rules: "If this happens, do that: triggers on flow, news, positions",
  script: "KERF Script: editor, backtester and strategies",
  analytics: "Your P&L, drawdown and execution quality",
  radar: "Cross-deployer gaps, dislocations, funding carry, thin books",
  pairs: "Pairs / Spread and Cash & Carry",
};

/** With Labs off the script panel is the Replay Lab (src/labs.ts): its own line. */
export const REPLAY_LAB_LINE = "Record a real book, replay your limit settings on it";

/** The words people look for a panel by, besides its name and its line. */
export const GALLERY_WORDS: Record<PanelKind, readonly string[]> = {
  chart: ["candles", "price", "drawings", "indicators", "studies", "bars", "timeframe", "tradingview"],
  dom: ["book", "order book", "ladder", "depth", "bids", "asks", "levels", "1-click"],
  order: ["ticket", "buy", "sell", "entry", "smart maker", "twap", "iceberg", "breakout", "scaled", "limit"],
  positions: ["orders", "open orders", "executions", "fills", "log", "pnl", "stop"],
  xray: ["big orders", "whales", "large orders", "takers", "wallets", "tape", "trades", "prints"],
  footprint: ["tpo", "volume profile", "delta", "clusters", "market profile", "volume"],
  derivs: ["funding", "open interest", "oi", "basis", "premium", "stats"],
  pulse: ["news", "market pulse", "perp pulse", "spread", "oracle", "depth", "venues"],
  markets: ["watchlist", "favorites", "symbols", "coins", "spot", "hip-3", "perps", "list"],
  guard: ["hip-3", "oracle", "deployer", "depth", "spread", "trip", "protection"],
  rules: ["automation", "trigger", "if", "then", "when", "conditions", "alert"],
  script: ["replay", "record", "backtest", "l2", "strategy", "lab", "bar replay"],
  analytics: ["p&l", "pnl", "drawdown", "results", "performance", "quality", "statistics"],
  radar: ["arbitrage", "arb", "gaps", "carry", "dislocation", "edge"],
  pairs: ["spread", "carry", "cash and carry", "hedge", "pair"],
};

/** The panels of the gallery's groups that show: Radar and Pairs only with Labs on. */
export function galleryGroups(labs: boolean): GalleryGroup[] {
  return GALLERY_GROUPS.map((group) => ({ ...group, kinds: group.kinds.filter((kind) => labs || (kind !== "radar" && kind !== "pairs")) }));
}

/** A panel's line in the gallery, with Labs on or off. */
export function galleryLine(kind: PanelKind, labs: boolean): string {
  return !labs && kind === "script" ? REPLAY_LAB_LINE : GALLERY_LINES[kind];
}

/**
 * The panels a search finds, best first: the name holds it, then one of the panel's words holds it or begins with it, then its
 * line holds it. Every word of the search must be found somewhere ("big orders" is one of X-Ray's words). Empty: every panel.
 */
export function gallerySearch(query: string, kinds: readonly PanelKind[], titleOf: (kind: PanelKind) => string, lineOf: (kind: PanelKind) => string): PanelKind[] {
  const q = query.trim().toLowerCase().replace(/[“”"]/g, "");
  if (!q) return [...kinds];
  const score = (kind: PanelKind): number => {
    const title = titleOf(kind).toLowerCase();
    const words = GALLERY_WORDS[kind];
    const line = lineOf(kind).toLowerCase();
    if (title.includes(q)) return 4;
    if (words.some((w) => w === q)) return 3;
    if (words.some((w) => w.startsWith(q) || w.includes(q))) return 2;
    if (line.includes(q)) return 1;
    // several words: each found in the name, the words or the line
    const parts = q.split(/\s+/).filter(Boolean);
    if (parts.length > 1 && parts.every((p) => title.includes(p) || words.some((w) => w.includes(p)) || line.includes(p))) return 1;
    return 0;
  };
  return kinds
    .map((kind, at) => ({ kind, at, s: score(kind) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.at - b.at)
    .map((x) => x.kind);
}
