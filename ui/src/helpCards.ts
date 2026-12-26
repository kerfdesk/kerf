// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The "?" of every panel and page (owner 21.12, v130/design/live-help.png): what it shows, how to read it, one thing to try, at most sixty
// words in all, and the section of the docs that says more. Every sentence here is checked against the code (v130/ui-check/help-claims.md).
// Pure: no DOM, no React; erasable TypeScript only (the tests load it with Node's type stripping).

import type { PanelKind } from "./workspaceTree.ts";

export interface HelpCard {
  title: string;
  shows: string;
  read: string;
  try: string;
  /** the docs file and its section, as `features.md#order-book-chart-and-tape` */
  docs: string;
}

export type HelpId = PanelKind | "replay" | "cost" | "review-results" | "review-cost" | "review-replay" | "journal" | "strategies" | "agent" | "basket" | "bots";

const DOCS_ROOT = "https://github.com/kerfdesk/kerf/blob/main/docs/";

export const HELP_CARDS: Record<HelpId, HelpCard> = {
  chart: {
    title: "Chart",
    shows: "Candles of the selected market with your drawings and studies. Your orders, position and stop are lines on it.",
    read: "A green candle closed above its open, a red one below. Volume is the bars at the bottom.",
    try: "Drag an order's line to move the order. Tools adds panes, flow views, replay and more charts.",
    docs: "features.md#chart-overlays-live-rr-and-drag-to-modify",
  },
  dom: {
    title: "Order book",
    shows: "Resting orders of this market: sellers in red above the price, buyers in green below. MINE marks your own orders.",
    read: "SIZE waits at one price; TOTAL adds up from the middle out. Spr on top is the gap between best buy and best sell.",
    try: "DOM shows the same book as a ladder you can trade from with 1-click.",
    docs: "features.md#order-book-chart-and-tape",
  },
  order: {
    title: "Order",
    shows: "One order: side, size and how the order is worked. Maker rests in the book; Taker fills now.",
    read: "Urgency says how hard a Smart Maker presses for its fill. The cost estimate under it prices the order before you send.",
    try: "Type a size or press a quick size, then the big button.",
    docs: "workspaces.md#smart-maker--ladder",
  },
  cost: {
    title: "Cost estimate",
    shows: "What this order should cost before you send it: the Smart Maker against taking now, in dollars, with the time each takes.",
    read: "The dearer way fills its bar; a lime bar is the cheapest way. Every figure is an estimate.",
    try: "Click the bars: a market order, the Smart Maker and a Passive TWAP side by side, the cheapest marked.",
    docs: "features.md#vip-fee-tier-and-the-execution-leak-audit",
  },
  positions: {
    title: "Positions & Orders",
    shows: "Your open positions, working orders and the execution log, one tab each.",
    read: "A position's row has its size, entry, mark, P&L and stop. A position with no stop says \"no stop\" in amber; Set stop puts one on.",
    try: "Press + after the tabs to add a panel next to this group.",
    docs: "features.md#positions-and-stops",
  },
  xray: {
    title: "X-Ray Tape",
    shows: "The largest market orders of this market as they print, and the wallets that sent them.",
    read: "A run of big prints on one side is someone pushing the price.",
    try: "Switch the view to Tape to see every trade, not only the large ones.",
    docs: "features.md#order-book-chart-and-tape",
  },
  footprint: {
    title: "Footprint / TPO",
    shows: "A chart with the volume at each price inside every candle, and the TPO profile.",
    read: "Each cell splits a price's volume into sells and buys. A price that traded a lot often holds the market.",
    try: "Compare the two sides of the last candles: the larger side is who is pressing.",
    docs: "features.md#order-book-chart-and-tape",
  },
  derivs: {
    title: "Derivatives",
    shows: "Funding, open interest and the stats card of the selected market.",
    read: "Positive funding: longs pay shorts, every hour on Hyperliquid. Open interest rising with the price: new positions are opening.",
    try: "Look at the time to the next funding before you hold a position over it.",
    docs: "features.md#order-book-chart-and-tape",
  },
  pulse: {
    title: "Pulse / News",
    shows: "Live readings of the selected market: spread, mark against oracle and book depth. Perp Pulse adds its price and funding on other venues. News with Labs on.",
    read: "Depth green: more bids than asks; red: more asks. Basis above zero: Hyperliquid is dearer than that venue.",
    try: "Switch to Perp Pulse to compare this market with other venues.",
    docs: "features.md#order-book-chart-and-tape",
  },
  markets: {
    title: "Markets",
    shows: "The Hyperliquid markets in three groups, crypto perps, HIP-3 and spot, busiest first, with your favorites on top.",
    read: "A row has the price, the day's change and the volume. The star keeps a market in Favorites.",
    try: "Type to filter, then click a row to trade that market.",
    docs: "features.md#markets-and-execution",
  },
  guard: {
    title: "HIP-3 Guard",
    shows: "A watch over a HIP-3 deployer's markets: the gap to the oracle, the depth of the book and the spread.",
    read: "A figure past its limit trips the guard; what it does then is set in the panel.",
    try: "Set the limits you accept for the HIP-3 markets you trade.",
    docs: "workspaces.md#hip-3-guard",
  },
  rules: {
    title: "Rules",
    shows: "No-code rules: when a trigger fires on the order flow, news or a position, the desk does what you set.",
    read: "Each rule has triggers and actions, and it is on or off.",
    try: "Make a rule in Paper first and watch what it does.",
    docs: "features.md#rules-mcp-and-the-desk",
  },
  script: {
    title: "KERF Script",
    shows: "Strategies and indicators written in KERF Script: the editor, the backtester and strategies.",
    read: "A backtest counts fees, slippage and funding, so its Net P&L is after costs. It sees bars only, not the book or the queue.",
    try: "Open an example script and run its backtest.",
    docs: "kerf-script.md",
  },
  replay: {
    title: "Replay Lab",
    shows: "Recorded order books and trades of a market, replayed against your limit-order settings.",
    read: "A replay estimates whether your order would have filled, and what it would have cost, on a recorded tape. It is a model, not a promise.",
    try: "Record a few minutes of a market, then replay a Smart Maker on it.",
    docs: "features.md#l2-replay-lab",
  },
  analytics: {
    title: "Analytics",
    shows: "Results of the journal: P&L, drawdown and the calendar.",
    read: "Max drawdown is the deepest fall of the net P&L curve from a peak.",
    try: "Switch the range from 7D to 30D to see how the week sits in the month.",
    docs: "features.md#vip-fee-tier-and-the-execution-leak-audit",
  },
  radar: {
    title: "Edge Radar",
    shows: "Gaps between HIP-3 deployers, dislocations, funding carry and thin books, found across the markets.",
    read: "Each row is one market or pair with its gap or rate. A gap can close before an order gets there.",
    try: "Press a row's button to open the tool that trades it; an arb row opens both legs.",
    docs: "workspaces.md#edge-radar",
  },
  pairs: {
    title: "Pairs",
    shows: "Pairs / Spread: two markets as one spread, and Cash & Carry between a spot pair and its perp.",
    read: "The spread is one leg's price against the other's. Carry is the funding a hedged position collects.",
    try: "Pick two markets and watch their spread before you send both legs.",
    docs: "workspaces.md#pairs--spread",
  },
  "review-results": {
    title: "Results",
    shows: "What you made after all fees, the running total, a calendar of the days, and which tool made the money.",
    read: "Deepest drop is how far the running total fell from its highest point.",
    try: "Switch the range from 7D to 30D to see how the week sits in the month.",
    docs: "features.md#vip-fee-tier-and-the-execution-leak-audit",
  },
  "review-replay": {
    title: "Replay",
    shows: "A recorded market played again with your order in it.",
    read: "It estimates whether your order would have filled and what it would have cost. It is a model, not a promise.",
    try: "Record a few minutes of a market, then press Run replay.",
    docs: "features.md#l2-replay-lab",
  },
  "review-cost": {
    title: "Costs",
    shows: "What trading cost you and where it went: Hyperliquid's fee, spread, slippage, funding, and what limit orders saved.",
    read: "A bps is a hundredth of a percent of what you traded. The dearest market is first.",
    try: "Choose a longer range, then read By market to see where cost was highest.",
    docs: "features.md#vip-fee-tier-and-the-execution-leak-audit",
  },
  journal: {
    title: "Journal",
    shows: "Every order and fill of the range, and what became of it. The Result line opens by market.",
    read: "Choose a line to see its life: decided, signed, sent, answered and filled, each with its time.",
    try: "Type a market in the search box to see only its lines.",
    docs: "features.md#rules-mcp-and-the-desk",
  },
  strategies: {
    title: "Strategies",
    shows: "A strategy in KERF Script in three steps: write it, test it on history, run it.",
    read: "The test counts fees, slippage and funding, so its result is after costs. It sees bars only, not the book or the queue.",
    try: "Take the first example and press Run the test.",
    docs: "kerf-script.md",
  },
  agent: {
    title: "AI assistant",
    shows: "Orders your AI assistant proposed, how its ideas did, and what it may do.",
    read: "A proposal is an idea with a price and a stop. It waits until you confirm it, unless you turned Auto-confirm on.",
    try: "Copy the text into your assistant, then ask it for a trade idea.",
    docs: "features.md#agent-proposals-the-agent-scorecard-and-connect-your-ai",
  },
  basket: {
    title: "Basket",
    shows: "Several markets in one order, sized together.",
    read: "A market's weight is its share of the total: 1, 1 and 2 give 25%, 25% and 50%.",
    try: "Make a basket of two markets and send it in Paper first.",
    docs: "features.md#markets-and-execution",
  },
  bots: {
    title: "Bots",
    shows: "The bots connected to this desk: their world (Paper, Replay or Live), their markets, orders and results.",
    read: "A bot trades only its markets, inside the limits of its token. A market is one bot's in each world.",
    try: "Connect a bot with one URL; move it to Live after its checklist.",
    docs: "bots.md",
  },
};

/** The card of a panel kind: the script panel is the Replay Lab while Labs is off (src/labs.ts). */
export function helpOfKind(kind: PanelKind, labs: boolean, modes = false): HelpId {
  // on the desk of modes the two panels that are pages of Review have the cards of those pages (Results, Replay)
  if (kind === "script" && !labs) return modes ? "review-replay" : "replay";
  return kind === "analytics" && modes ? "review-results" : kind;
}

/** The card of a page of Review or Automation, or of Bots. */
export function helpOfPage(mode: "review" | "automation" | "bots", page: string): HelpId {
  if (mode === "bots") return "bots";
  if (mode === "review") return page === "cost" ? "review-cost" : page === "journal" ? "journal" : page === "analytics" ? "review-results" : "review-replay";
  return page === "script" ? "strategies" : ((["agent", "basket"] as const).find((id) => id === page) ?? "rules");
}

/** The words of a card's three parts. */
export function helpWords(card: HelpCard): number {
  return `${card.shows} ${card.read} ${card.try}`.split(/\s+/).filter((word) => /[A-Za-z0-9$]/.test(word)).length;
}

export function helpDocsUrl(card: HelpCard): string {
  return `${DOCS_ROOT}${card.docs}`;
}
