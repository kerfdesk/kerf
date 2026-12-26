// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What an error says on screen: what happened and what to do next. The refusals the desk meets
// most often (the exchange's, the wallet's, a lost engine) get a hint, and the original text stays
// under it on a second line. No DOM and no React in here, so it is tested on its own
// (tests/errors.test.mjs).

import { plainWords } from "./plainWords.ts";

interface Refusal {
  test: RegExp;
  hint: string;
  /** who said the original text */
  source: "Hyperliquid" | "Wallet" | "Browser" | "KERF";
}

// The first match wins: the cumulative-request refusal is also a rate limit, and says more.
const REFUSALS: Refusal[] = [
  { test: /minimum value of \$?10|minimum value/i, source: "Hyperliquid", hint: "The order is below Hyperliquid's $10 minimum. Raise the size to $10 or more." },
  { test: /insufficient margin/i, source: "Hyperliquid", hint: "Not enough free margin for this order. Lower the size, raise the leverage or add collateral." },
  { test: /insufficient spot balance|insufficient balance/i, source: "Hyperliquid", hint: "Not enough free balance on the spot wallet for this order. Lower the size or move funds to spot." },
  {
    test: /too far from oracle|away from the reference price/i,
    source: "Hyperliquid",
    hint: "The price is outside the band Hyperliquid allows around the oracle price. Move it closer to the mark and send again.",
  },
  {
    test: /reduce only order would increase/i,
    source: "Hyperliquid",
    hint: "A reduce-only order can only shrink a position, and there is none to shrink on this side. Check the position, or switch Reduce only off.",
  },
  {
    test: /post only order would have immediately matched/i,
    source: "Hyperliquid",
    hint: "The post-only order would have crossed the spread, so it was refused instead of filling as a taker. Use a price at or behind the best bid / ask.",
  },
  { test: /builder fee has not been approved/i, source: "Hyperliquid", hint: "The builder fee is not approved for this account. Open Setup and press Approve in wallet next to Approve Builder Fee." },
  {
    test: /user or api wallet .*does not exist/i,
    source: "Hyperliquid",
    hint: "Hyperliquid does not recognize the agent wallet: it is not approved for this account on this network, or the account was never funded. Open Setup and approve the agent.",
  },
  {
    test: /too many cumulative requests/i,
    source: "Hyperliquid",
    hint: "The request budget of this address is used up (it grows by 1 request per 1 USDC traded). Cancels and exits still go out; wait, or trade volume to earn more.",
  },
  { test: /rate limit|\b(?:http|status|code)\D{0,3}429\b/i, source: "Hyperliquid", hint: "Hyperliquid is rate limiting this address. KERF backs off by itself: wait a few seconds and try again." },
  {
    test: /never placed, already canceled, or filled/i,
    source: "Hyperliquid",
    hint: "The order is no longer on the book: it was filled or canceled a moment ago. Nothing to do, the order list catches up by itself.",
  },
  { test: /could not immediately match/i, source: "Hyperliquid", hint: "Nothing rests on the book within the order's price limit, so nothing was filled. Try again, or work the size passively." },
  { test: /must be divisible by tick size|invalid price/i, source: "Hyperliquid", hint: "The price is not on this market's tick grid. Click a price in the book, or round it to the tick shown under the market name." },
  {
    test: /cannot switch leverage type with open position/i,
    source: "Hyperliquid",
    hint: "Hyperliquid changes between Cross and Isolated only while there is no position on the market. Close the position first, or keep its margin mode: the leverage alone can be changed now.",
  },
  // ("exchange rejected the request: ..." is Hyperliquid's own refusal, not a prompt somebody closed)
  { test: /^(?!.*exchange rejected the request).*(?:user rejected|user denied|rejected the request)/is, source: "Wallet", hint: "The request was declined in the wallet, so nothing was signed. Press the button again when you want to sign." },
  { test: /failed to fetch|networkerror|load failed/i, source: "Browser", hint: "No answer from the local KERF engine. Check that kerf is still running on this computer, then try again." },
  { test: /^HTTP \d{3}$/, source: "KERF", hint: "The local KERF engine answered without an explanation. Try again; if it repeats, use Copy sanitized diagnostics in Setup." },
];

const UNKNOWN = "Something failed without a message. Try again; if it repeats, use Copy sanitized diagnostics in Setup.";

// a JSON object as the whole message: the sentence is in one of these fields
function fromJson(text: string): string {
  if (!/^\s*[{[]/.test(text)) return text;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "string" ? value : textOf(value) || text;
  } catch {
    return text;
  }
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("; ");
  if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    for (const key of ["message", "error", "response", "reason", "detail"]) {
      const found = textOf(fields[key]);
      if (found) return found;
    }
  }
  return "";
}

/**
 * The text of anything thrown or answered: an Error, a wallet's `{ code, message }`, a string, a
 * JSON body. Never "[object Object]" and never raw JSON.
 */
/** An entry pressed again while the first has had no answer for a second (pressGuard.ts): it is not sent, and that is said. */
export const STILL_ON_ITS_WAY = "The one before it has had no answer yet, so this one was not sent. Look at your open orders, then press again.";

/** An entry that was not sent, because the same press had sent one already (pressGuard.ts): nothing failed, so nothing is said of it. */
export class RepeatedPress extends Error {
  constructor() {
    super("the same press had sent this order already: nothing was sent twice");
  }
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : textOf(error) || (error == null || typeof error === "object" ? "" : String(error));
  return fromJson(text).trim();
}

/** The hint for a refusal the desk knows, with who said the original; `null` for any other text. */
export function refusalHint(raw: string): { hint: string; source: string } | null {
  const known = REFUSALS.find((refusal) => refusal.test.test(raw));
  return known ? { hint: known.hint, source: known.source } : null;
}

/**
 * An error as shown: the hint, then the original text on a second line ("Hyperliquid: Insufficient
 * margin to place order."). A text the desk has no hint for, and one explained already, come back
 * as they are; an empty one says so.
 */
export function explain(raw: string): string {
  // the core puts a code before some refusals ("theme_invalid: not valid TOML"): it is for programs, the sentence after it is for people
  const text = plainWords(fromJson(raw)).replace(/^[a-z]+(?:_[a-z]+)+:\s+(?=\S)/, "");
  if (!text) return UNKNOWN;
  if (REFUSALS.some((refusal) => text.includes(refusal.hint))) return text;
  const known = refusalHint(text);
  return known ? `${known.hint}\n${known.source}: ${text}` : text;
}

/** `explain` for anything thrown. */
export function explainError(error: unknown): string {
  if (error instanceof RepeatedPress) return "";
  return explain(errorText(error));
}

/** The exchange's longest everyday answers in a few words, for a line of a log; the full text stays in its hover. */
export function shortAnswer(text: string): string {
  const cross = /^Post only order would have immediately matched, bbo was ([^\s]+?)\.?$/i.exec(text);
  if (cross) return `post-only would cross (book ${cross[1].replace("@", " / ")})`;
  return text;
}
