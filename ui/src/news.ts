// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// News-to-Trade: what the NEWS tab says in each of its three states (the desk without the reference
// feeds, with them but without the webhook, and with both), which market a headline's Buy and Sell
// buttons open the Smart Maker on, how a sender signs a headline, and the test headline's limit. No DOM
// and no React in here, so it is tested on its own (tests/news.test.mjs).

import { FEEDS_POINTER } from "./referenceFeedsText.ts";
import type { NewsItem, NewsView } from "./types";

/** The core's limit on a headline, in characters. */
export const HEADLINE_MAX = 300;

export type NewsMode = "unknown" | "off" | "no-webhook" | "on";

/**
 * Which of the tab's states the desk is in: `off` while the read-only market feeds are off, `no-webhook`
 * with the feeds but Setup's webhook switched off (the test button still works), `on` with both.
 */
export function newsMode(view: NewsView | null | undefined): NewsMode {
  if (!view) return "unknown";
  if (!view.allowed) return "off";
  return view.webhook.enabled ? "on" : "no-webhook";
}

export const NEWS_OFF_TEXT = `News-to-Trade is off. ${FEEDS_POINTER}: headlines then arrive from your own senders through a signed webhook, and a rule can listen for them.`;

export const WEBHOOK_OFF_TEXT = "The webhook is off. Switch it on in Setup, Feeds & MCP (Advanced), to receive headlines from your own sender. Until then only the test headline below puts one in.";

/** How a sender signs a headline, as lines for the page: the headers, the signature and the body. */
export function signingLines(path: string): string[] {
  return [
    `POST ${path} to this desk, on this machine only.`,
    "X-Kerf-Timestamp: the time you send it, unix milliseconds (it must be within the webhook's replay window of this machine's clock).",
    'X-Kerf-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>, the secret is the webhook secret of Setup.',
    'Body (JSON): {"headline": "...", "source": "...", "url": "https://...", "coins": ["BTC"], "id": "..."}. Only the headline is required.',
  ];
}

/** A body a sender could post, for the page to show next to the lines. */
export const EXAMPLE_BODY = '{"headline":"Spot Bitcoin ETF sees record inflow","source":"my-feed","coins":["BTC"]}';

/** Why a test headline cannot be sent, or null. */
export function headlineProblem(text: string): string | null {
  const headline = text.trim();
  if (headline === "") return "type a headline";
  if (Array.from(headline).length > HEADLINE_MAX) return `a headline is 1 to ${HEADLINE_MAX} characters`;
  return null;
}

/** "now", "12 s ago", "3 min ago", "2 h ago". */
export function ageText(t_ms: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - t_ms) / 1000));
  if (seconds < 5) return "now";
  if (seconds < 90) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

/**
 * The market a headline's Buy and Sell open the form on: the selected market when the headline names
 * it, else the first market it names, else (a headline that names none) the selected market.
 */
export function targetOf(item: Pick<NewsItem, "coins">, selected: string): { coin: string; why: string } | null {
  if (item.coins.length === 0) return selected ? { coin: selected, why: "the headline names no market: the selected one" } : null;
  if (selected && item.coins.includes(selected)) return { coin: selected, why: "the selected market, which the headline names" };
  return { coin: item.coins[0], why: "the first market the headline names" };
}

/** What the rules this headline matched are called, for a tooltip. */
export function matchedText(item: Pick<NewsItem, "matched">): string {
  if (item.matched.length === 0) return "no rule listens for this headline";
  return `matched: ${item.matched.map((match) => match.name).join(", ")}`;
}
