// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The pages of the site as search engines and link previews see them: the address, the title and the description of each, and the picture they
// share. site-build.ts writes the heads, the sitemap and the canonical links from this list.
import { ONE_LINE, SEARCH } from "./words.ts";

export const SITE_URL = "https://kerfdesk.app";
export const X_URL = "https://x.com/kerfdesk";

export interface PageHead {
  /** the source file of the page, from the website's folder */
  file: string;
  /** its address on the site */
  path: string;
  title: string;
  description: string;
}

export const PAGES: readonly PageHead[] = [
  { file: "index.html", path: "/", title: "KERF for Hyperliquid - one desk for you and your bots", description: SEARCH },
  {
    file: "features/index.html",
    path: "/features",
    title: "KERF for Hyperliquid - all features",
    description:
      "Everything KERF does: bots on paper and on a recorded market, Smart Maker, stops, costs of every trade, an AI assistant that only proposes. With the steps to switch each one on, a savings calculator, the security model, the fees and the questions people ask.",
  },
  {
    file: "bots/index.html",
    path: "/bots",
    title: "KERF for Hyperliquid - connect a Freqtrade, CCXT or SDK bot",
    description:
      "Connect a Freqtrade, CCXT or Hyperliquid SDK bot to KERF, a trading desk for Hyperliquid, by changing its address. KERF signs, holds the bot to the limits you set, and tests it on paper and on a recorded market with faults before you move it to live.",
  },
  {
    file: "docs/index.html",
    path: "/docs",
    title: "KERF for Hyperliquid - docs and reference",
    description:
      "Documentation for KERF, a trading desk for Hyperliquid that runs on your computer: quick start on paper, live and on your own server, the guide to each function, the command line, hotkeys, the local API, MCP, and how to verify a download. BSL 1.1 (source-available).",
  },
  {
    file: "check/index.html",
    path: "/check",
    title: "Hyperliquid fee check - KERF for Hyperliquid",
    description:
      "Paste a Hyperliquid address: the share of its volume that took liquidity, the fees it paid in the last 30 days, and an estimate of what resting orders would have cost. Read by your browser straight from Hyperliquid's public API.",
  },
  {
    file: "demo/index.html",
    path: "/demo",
    title: "KERF for Hyperliquid - interactive demo",
    description: "Try KERF, a trading desk for Hyperliquid, in your browser: the desk's real interface on a simulated market. No wallet, no sign-up, no download, and no order leaves the page.",
  },
];

/** The picture of a link preview: the headline of the first page over the desk (scripts/link-card.mjs takes it from the built site). */
export const PREVIEW = { src: "/media/link-131.jpg", width: 1200, height: 630, alt: "One desk for you and your bots on Hyperliquid. Beside it, the KERF desk: chart, order book, order ticket and a BTC position" } as const;

/** The market cost the ticket of the desk's picture says for $10,000: the drawn minute under it says the same (src/home/minuteData.ts). */
export const TICKET_SAYS = { market: "$4.58", maker: "$1.42" } as const;

/** The pictures of the first page: the desk of /demo in a window of 1280, twice as fine, and its ticket for a phone, three times as fine
 *  (scripts/home-shots.mjs takes them; the sizes are the ones they are shown at, one to one on a wide screen). */
export const HOME_SHOTS = {
  desk: { src: "/media/home-desk-131.webp", width: 1280, height: 800, alt: "The KERF desk on a simulated market: the chart, the order ticket with what $10,000 costs with Smart Maker and at market, the order book, and a BTC position with its stop" },
  ticket: { src: "/media/home-ticket-131.webp", width: 388, height: 536 },
  bots: {
    src: "/media/home-bots-131.webp",
    width: 1280,
    height: 682,
    alt: "The Bots page: five bots, their orders on the way, their limits and results",
    note: "Simulated bots. ema-cross lost $103 today, over its $100 limit: KERF stopped it and closed its position. mm-sol kept trading.",
  },
} as const;

export const DEMO_TEXT = [
  ONE_LINE,
  "This page is its demo: the desk's real interface on a market made up in your browser. No wallet, no sign-up, and no order leaves the page.",
] as const;
