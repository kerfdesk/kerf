// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What KERF is, for whom and why: the words that people and search engines meet first. ONE_LINE is written here and nowhere else: the pages, their
// heads, the data for search engines (site-build.ts) and llms.txt read it from here, and tests/words.test.mjs holds README.md and docs/overview.md
// to it. No imports, so that the build and the tests load it with plain Node. ASCII only: llms.txt is served as it is.

export const NAME = "KERF for Hyperliquid";

export const ONE_LINE = "KERF is a trading desk for Hyperliquid that runs on your computer: you, your bots and your AI assistant trade through one screen.";

export const SHORT =
  "KERF is a trading desk for Hyperliquid that runs on your own computer. Your bot keeps its code and changes one address: you see every order it sends, test it on paper and on a recorded market with faults, and stop everything with one button. You can trade by hand in the same window.";

export const HERO = {
  /** the headline, as its lines stand on a wide screen */
  lines: ["One desk", "for you and", "your bots"],
  text: "Trade Hyperliquid by hand or plug in the bot you already have. You see what every order costs, and KERF adds $0 to almost all of them.",
  /** under the buttons, on every screen: what it is before anything is pressed */
  systems: "Windows, macOS, Linux. Opens on simulated money.",
  small: "No wallet is needed to look around.",
  /** under the picture of the ticket, on a phone: why the two prices of its ticket are not the fee alone */
  prices: "The ticket of the demo. Its two prices count the fee and half the spread together: a market order pays that half, Smart Maker gains it. So $10,000 with Smart Maker costs $1.42, not the $1.50 of the fee alone.",
} as const;

/** What a search engine and a link preview say of the first page. */
export const SEARCH = "A trading desk for Hyperliquid that runs on your computer. Send orders by hand or plug in the bot you already have. You see what each one costs before you send it, and KERF adds $0 to almost all of them.";

/** Who it is for, in this order; `name` and `body` are the part of the long description that is about them. */
export const AUDIENCE = [
  {
    who: "You run a bot on Hyperliquid and want to see it, test it and stop it.",
    name: "Your bots",
    body: "A Freqtrade, CCXT or Hyperliquid SDK bot keeps its code and changes the address it sends to (Freqtrade: one config file more). You see its orders and positions on one screen. It runs on paper first, then on a recorded market with rate limits, lost answers and dropped connections, and goes live when you say so. Limits are yours to set, or not to set. One button stops everything.",
    link: { href: "/bots", label: "Connect a bot" },
  },
  {
    who: "You trade by hand a lot and care what each fill costs.",
    name: "Your own trades",
    body: "Chart, book, hotkeys, stops placed on the exchange, and Smart Maker: an order that works for a maker fill and shows its price before you send it.",
    link: { href: "/docs#feature-smart-maker", label: "Smart Maker in the docs" },
  },
  {
    who: "You want an AI assistant to help with trades, and to press the button yourself.",
    name: "Your AI assistant",
    // the desk has a switch, off by default and in Paper only, that confirms by itself (docs/features.md, "Agent proposals")
    body: "Connected over MCP, it reads the desk and proposes orders. You confirm each one. On paper you can let it trade by itself.",
    link: { href: "/docs#mcp", label: "MCP in the docs" },
  },
] as const;

export const NOT_FOR = "Not for you if you expect KERF to trade for you, if you need an app for your phone, or if you need other exchanges.";

export const NO_SERVER = "There is no KERF server and no telemetry.";
export const KEYS = `KERF signs with a trade-only key on your machine. ${NO_SERVER}`;

export const IS_NOT = [
  "Not a trading bot and not signals: it does not decide what to trade.",
  "Not an exchange: your funds stay in your Hyperliquid account.",
  "Not a cloud service: it runs on your computer. The website only has a demo.",
  "Not a token. KERF has no token; tokens named KERF have nothing to do with this project.",
  "Not KerfDesk, the laser and CNC software at kerfdesk.com.",
  "Source-available under BSL 1.1, not open source.",
] as const;

/** What tells KERF from the other things of that name, for the data search engines read. */
export const NOT_THE_OTHERS = "A desktop program for trading on Hyperliquid. Not KerfDesk, the laser and CNC software at kerfdesk.com, and not a token: KERF has no token.";
