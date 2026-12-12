// What a chart without candles says: three states, never one. LOADING: the ask went out and nothing came back yet.
// EMPTY: the answer came and holds no candle (a market nobody traded in the window, a testnet market with no
// trades): "no trades on <market> in this window (<network>)". ERROR: the ask was refused or failed, or nothing
// came back within 10 s: the reason, and Retry. Before v1.2.3 an empty answer looked like loading for ever, and a
// failed download said nothing at all.
//
// The core tells the three apart with `history` on `candles_init` ("loading", "ready", "failed" + `error`); a core
// that sends none is read by the clock alone (no answer in 10 s is an error, a late answer replaces it). The state
// is always worked out from the latest answer, so candles that arrive later (the first trade prints, a late answer
// after the error) take the chart out of the empty and the error state by themselves.

import { useEffect, useState } from "react";

/** Where the history of a chart stands, as the core says it. */
export type History = "loading" | "ready" | "failed";

/** How long a candle ask may go unanswered before the chart calls it an error. */
export const ANSWER_MS = 10_000;

/**
 * The limit the chart uses. The sandbox page (`/demo` and the browser tests, never the real desk) may name a shorter one on
 * `window.__KERF_SANDBOX__.candleAnswerMs`, so that a test does not sit out ten real seconds.
 */
export function answerMs(): number {
  const door = (globalThis as { __KERF_SANDBOX__?: { candleAnswerMs?: unknown } }).__KERF_SANDBOX__?.candleAnswerMs;
  return typeof door === "number" && door > 0 ? door : ANSWER_MS;
}

/** What the engine's `candles_init` says of the history: absent from an older core, which is then read by the clock alone. */
export function parseHistory(message: { history?: unknown; error?: unknown }): { history: History | undefined; why: string | undefined } {
  const history = message.history === "loading" || message.history === "ready" || message.history === "failed" ? message.history : undefined;
  const why = history === "failed" && typeof message.error === "string" && message.error !== "" ? message.error : undefined;
  return { history, why };
}

/** The candles of a chart and what is known about how they were asked for: the same fields on the desk's own feed and on a further chart's. */
export interface FeedWait {
  /** the engine's word on the history (undefined: an older engine, or no answer yet) */
  history?: History;
  /** why the download failed, in the engine's words */
  why?: string;
  /** when (`Date.now()`) the chart asked; undefined: it has not yet */
  asked?: number;
}

export type ChartLoad = { state: "loading" } | { state: "empty" } | { state: "error"; reason: string };

export interface LoadInput extends FeedWait {
  /** candles on show */
  count: number;
  /** the ask itself was refused (the engine's HTTP answer) */
  refusal?: string;
  /** now, `Date.now()` */
  now: number;
  /** how long an ask may wait (default: ANSWER_MS) */
  limit?: number;
  /** the market as the chart names it, for the words of a timeout */
  name?: string;
}

/** The state of a chart that has no candle, or null while it has some. */
export function chartLoad(input: LoadInput): ChartLoad | null {
  if (input.count > 0) return null;
  if (input.refusal) return { state: "error", reason: input.refusal };
  if (input.history === "failed") return { state: "error", reason: input.why || `Candles for ${input.name || "this market"} are not available right now.` };
  if (input.history === "ready") return { state: "empty" };
  const limit = input.limit ?? ANSWER_MS;
  if (input.asked !== undefined && input.now - input.asked >= limit) return { state: "error", reason: `No candles for ${input.name || "this market"} within ${Math.round(limit / 1000)} s.` };
  return { state: "loading" };
}

/** What the chart draws in its middle while it has no candle. */
export interface ChartNote {
  kind: "loading" | "empty" | "error";
  text: string;
  /** loading only: what the chart waits for, a line under the words; after `slowAfterMs()` the page says what to check instead */
  hint?: string;
  /** error only: asks again */
  retry?: () => void;
}

export interface NoteWords {
  /** the market as the desk names it */
  name: string;
  /** "MAINNET" or "TESTNET" (absent while the desk has not said) */
  network?: string;
  /** replaces the words of the loading state (a replay says how many bars it reads) */
  loading?: string;
  /** replaces the words of the empty state (a spread has bars, not trades) */
  empty?: string;
  retry?: () => void;
}

export const LOADING_WORDS = "Loading candles from Hyperliquid...";

/** What the chart waits for while it loads (the line under the words, like the other loading states have). */
export const LOADING_HINT = "The candles of this market and interval come from Hyperliquid: the chart draws as soon as they arrive.";

/** After about this long the loading hint says what to check: the chart calls it an error after `ANSWER_MS`, and a first start takes 3 to 6 s. */
export const SLOW_HINT = "Taking longer than usual. Check your internet connection: after 10 seconds this chart says what failed and offers Retry.";

/** How long the chart waits before it says what to check (80 % of the time it gives an ask; 8 s of 10). */
export const slowAfterMs = (): number => Math.round(answerMs() * 0.8);

/** The words of the empty state: `No trades on NVDA in this window (TESTNET).` */
export function emptyWords(name: string, network?: string): string {
  return `No trades on ${name} in this window${network ? ` (${network})` : ""}.`;
}

/** The note of a state (null: nothing to say, the chart has candles). A reason starts with a capital and ends with a full stop. */
export function chartNote(load: ChartLoad | null, words: NoteWords): ChartNote | null {
  if (!load) return null;
  // the chart's own words come with the hint that says what it waits for; a replay and a spread (their own words) say theirs
  if (load.state === "loading") return words.loading ? { kind: "loading", text: words.loading } : { kind: "loading", text: LOADING_WORDS, hint: LOADING_HINT };
  if (load.state === "empty") return { kind: "empty", text: words.empty ?? emptyWords(words.name, words.network) };
  return { kind: "error", text: sentence(load.reason), retry: words.retry };
}

/** A reason as one sentence: a capital first, a full stop last. */
export function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return trimmed;
  const capital = trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** The network as the desk names it, from the hello's `network`. */
export function networkName(network: string | undefined | null): string | undefined {
  return network ? network.toUpperCase() : undefined;
}

/**
 * The state of a chart for the page: worked out from the latest answer on every render, and woken when the time for an answer
 * runs out. `key` names what the chart asks for (market and interval): a new one starts a new wait.
 */
export function useChartLoad(feed: FeedWait & { key: string; count: number; refusal?: string; name?: string }): ChartLoad | null {
  const [, wake] = useState(0);
  const limit = answerMs();
  const waiting = feed.count === 0 && !feed.refusal && feed.history !== "ready" && feed.history !== "failed" && feed.asked !== undefined;
  useEffect(() => {
    if (!waiting || feed.asked === undefined) return;
    const left = feed.asked + limit - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => wake((n) => n + 1), left + 5);
    return () => window.clearTimeout(timer);
  }, [waiting, feed.asked, feed.key, limit]);
  return chartLoad({ count: feed.count, history: feed.history, why: feed.why, asked: feed.asked, refusal: feed.refusal, now: Date.now(), limit, name: feed.name });
}
