// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// News-to-Trade on the sandbox's simulated core: the `news` of the main state push and
// `POST /api/news/test`. The sandbox has no network, so no headline ever arrives from outside: the
// only items are the ones this page puts in with the test button, and the webhook says it is off.
// Nothing here pretends to be a feed.

import type { NewsItem, NewsMatch, NewsView } from "../types";

type Json = Record<string, unknown>;

export const NEWS_PATH = "/api/hook/v1/news";
const KEEP = 100;
export const MAX_HEADLINE_CHARS = 300;

/** The names a headline may use for a market, besides its symbol. */
const ALIASES: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", ether: "ETH", solana: "SOL", hyperliquid: "HYPE" };

export interface NewsHost {
  now(): number;
  /** the markets of the sandbox: coin and the symbol the desk shows */
  markets(): readonly { coin: string; symbol: string }[];
  has(coin: string): boolean;
  refuse(message: string): never;
  /** the rules a headline matches */
  match(item: Pick<NewsItem, "coins" | "headline">): NewsMatch[];
}

/** The markets a headline names: a symbol or a well-known name as a word of its own, at most four. */
export function detectCoins(headline: string, markets: readonly { coin: string; symbol: string }[]): string[] {
  const words = headline.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const at = new Map<string, number>();
  const note = (coin: string, word: string) => {
    const index = words.indexOf(word);
    if (index >= 0 && !(at.has(coin) && (at.get(coin) as number) <= index)) at.set(coin, index);
  };
  for (const market of markets) if (market.symbol.length >= 2) note(market.coin, market.symbol.toLowerCase());
  for (const [name, symbol] of Object.entries(ALIASES)) {
    const market = markets.find((candidate) => candidate.symbol === symbol);
    if (market) note(market.coin, name);
  }
  // in the order the headline names them
  return [...at.entries()].sort((a, b) => a[1] - b[1]).map(([coin]) => coin).slice(0, 4);
}

export class SimNews {
  private items: NewsItem[] = [];
  private next = 1;
  private host: NewsHost;
  /** the sandbox's news is simulated and on: the page tells it to the viewer */
  allowed = true;

  constructor(host: NewsHost) {
    this.host = host;
  }

  /** `news` of the main state push. */
  view(): NewsView {
    return { allowed: this.allowed, webhook: { path: NEWS_PATH, enabled: false }, items: this.items.map((item) => ({ ...item, coins: [...item.coins], matched: item.matched.map((m) => ({ ...m })) })) };
  }

  list(): readonly NewsItem[] {
    return this.items;
  }

  /** `POST /api/news/test` */
  test(body: Json): { id: string; duplicate: boolean } {
    if (!this.allowed) this.host.refuse("News-to-Trade needs the read-only market feeds: turn them on in Setup, Feeds & MCP");
    const headline = typeof body.headline === "string" ? body.headline.replace(/\p{Cc}/gu, "").trim() : "";
    if (headline === "" || Array.from(headline).length > MAX_HEADLINE_CHARS) this.host.refuse(`a headline is 1 to ${MAX_HEADLINE_CHARS} characters`);
    let coins: string[];
    if (body.coins === undefined || body.coins === null) coins = detectCoins(headline, this.host.markets());
    else if (Array.isArray(body.coins) && body.coins.every((coin) => typeof coin === "string")) {
      if (body.coins.length > 8) this.host.refuse("at most 8 markets per headline");
      coins = (body.coins as string[]).map((coin) => coin.trim()).filter((coin, i, all) => all.indexOf(coin) === i);
      for (const coin of coins) if (!this.host.has(coin)) this.host.refuse(`there is no market ${coin}`);
    } else return this.host.refuse("invalid type: expected a list of market names for `coins`");
    const item: NewsItem = { id: `n${this.next}`, t_ms: this.host.now(), source: "test", headline, url: null, coins, matched: [] };
    this.next += 1;
    item.matched = this.host.match(item);
    this.items.unshift(item);
    if (this.items.length > KEEP) this.items.length = KEEP;
    return { id: item.id, duplicate: false };
  }
}
