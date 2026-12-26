// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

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
//
// A core that starts again (another account, LIVE) begins with no history: the candles of the same market and interval stay on the chart
// until its history is there (`takeInit`). Candles that only printed since the start are not a chart: they wait for their history (`shown`).
// A failed or unanswered ask is repeated by the chart itself (`useAutoRetry`), Retry only does it at once.

import { useEffect, useRef, useState } from "react";
import { mergeCandles, CANDLES_KEEP } from "./chart.ts";
import type { Candle } from "./types";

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
  /** when the ask leaves the desk's own queue, if the engine said it waits there: the time to answer starts then */
  goes?: number;
}

/** A chart's candles with what is known of them. `whole`: they hold the history, not only what printed since the core started. */
export interface CandlesHeld extends FeedWait {
  items: Candle[];
  whole?: boolean;
}

/** This many candles are a chart even while their history is missing. */
export const ENOUGH_ALONE = 30;

/** The candles a chart draws: none while there are only the few that printed since the start (one candle over the whole chart says nothing). */
export function shown(held: CandlesHeld): Candle[] {
  return held.whole || held.items.length >= ENOUGH_ALONE ? held.items : NO_CANDLES;
}
const NO_CANDLES: Candle[] = [];

/**
 * A history that arrived, with what is on show: its candles win, and a candle only the chart holds stays, so a history that is cut short never
 * shortens the chart. What is on show goes when time is missing between the two: the chart would have a hole there.
 */
export function joinHistory(held: readonly Candle[], history: Candle[], step: number): Candle[] {
  if (held.length === 0 || history.length === 0) return history;
  if (history[0].t - held[held.length - 1].t > step) return history;
  const byTime = new Map(held.map((c) => [c.t, c]));
  for (const candle of history) byTime.set(candle.t, candle);
  return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-CANDLES_KEEP);
}

/** What a `candles_init` of this chart's market and interval makes of it. `step`: the interval in ms. */
export function takeInit(held: CandlesHeld, message: { candles?: unknown; history?: unknown; error?: unknown; wait_ms?: unknown }, now: number, step: number): CandlesHeld {
  const { history, why } = parseHistory(message);
  const candles = (Array.isArray(message.candles) ? (message.candles as Candle[]) : []).slice(-CANDLES_KEEP);
  // an older core does not say where the history stands: candles are its answer
  const arrived = history === "ready" || (history === undefined && candles.length > 0);
  const wait = history === "loading" && typeof message.wait_ms === "number" && message.wait_ms > 0 ? message.wait_ms : undefined;
  return {
    items: arrived ? joinHistory(held.items, candles, step) : held.whole ? mergeCandles(held.items, candles) : candles,
    whole: arrived || held.whole === true,
    history: arrived ? "ready" : history,
    why,
    asked: held.asked,
    goes: wait === undefined ? undefined : now + wait,
  };
}

/** The history is asked for again (a core that started, a retry): what is on show stays, the time to answer starts over. */
export function askedAgain(now: number): Required<Pick<FeedWait, "history" | "asked">> & Pick<FeedWait, "why" | "goes"> {
  return { history: "loading", why: undefined, asked: now, goes: undefined };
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
  if (input.asked !== undefined && input.now - Math.max(input.asked, input.goes ?? 0) >= limit) return { state: "error", reason: `No candles for ${input.name || "this market"} within ${Math.round(limit / 1000)} s.` };
  return { state: "loading" };
}

/** What the chart draws in its middle while it has no candle. */
export interface ChartNote {
  kind: "loading" | "empty" | "error";
  text: string;
  /** loading only: what the chart waits for, a line under the words; after `slowAfterMs()` the page says what to check instead */
  hint?: string;
  /** loading only: when the ask leaves the desk's queue; error only: when the chart asks again by itself (`Date.now()`) */
  at?: number;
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
  /** when the ask leaves the desk's queue */
  goes?: number;
  /** when the chart asks again by itself */
  again?: number;
}

export const LOADING_WORDS = "Loading history…";

/** What the chart waits for while it loads (the line under the words, like the other loading states have). */
export const LOADING_HINT = "The candles of this market and interval come from Hyperliquid: the chart draws as soon as they arrive.";

/** After about this long the loading hint says what to check: the chart calls it an error after `ANSWER_MS`, and a first start takes 3 to 6 s. */
export const SLOW_HINT = "Taking longer than usual. Check your internet connection: after 10 seconds this chart says what failed and tries again.";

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
  if (load.state === "loading") return words.loading ? { kind: "loading", text: words.loading } : { kind: "loading", text: LOADING_WORDS, hint: LOADING_HINT, ...(words.goes === undefined ? {} : { at: words.goes }) };
  if (load.state === "empty") return { kind: "empty", text: words.empty ?? emptyWords(words.name, words.network) };
  return { kind: "error", text: sentence(load.reason), retry: words.retry, ...(words.again === undefined ? {} : { at: words.again }) };
}

/** A reason as one sentence: a capital first, a full stop last. */
export function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return trimmed;
  const capital = trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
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
    const left = Math.max(feed.asked, feed.goes ?? 0) + limit - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => wake((n) => n + 1), left + 5);
    return () => window.clearTimeout(timer);
  }, [waiting, feed.asked, feed.goes, feed.key, limit]);
  return chartLoad({ count: feed.count, history: feed.history, why: feed.why, asked: feed.asked, goes: feed.goes, refusal: feed.refusal, now: Date.now(), limit, name: feed.name });
}

/** The pauses before the chart asks again by itself: 2, 4, 8 s, then every 15 s until the history is there. */
export function retryPause(tries: number): number {
  return tries < 3 ? 2000 * 2 ** tries : 15_000;
}

/**
 * Asks for the history again by itself while the ask failed, was refused or got no answer, whether old candles are on show or not. Returns when
 * the next ask goes out (undefined: none is due). `asked` tells one ask from the next: a refusal can come back before the page has drawn the ask.
 */
export function useAutoRetry(feed: FeedWait & { key: string; refusal?: string }, retry: () => void): number | undefined {
  const load = useChartLoad({ ...feed, count: 0 });
  const stalled = feed.history !== "ready" && load?.state === "error";
  const tries = useRef({ key: feed.key, n: 0 });
  if (tries.current.key !== feed.key || feed.history === "ready") tries.current = { key: feed.key, n: 0 };
  const ask = useRef(retry);
  ask.current = retry;
  const [at, setAt] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!stalled) {
      setAt(undefined);
      return;
    }
    const pause = retryPause(tries.current.n);
    setAt(Date.now() + pause);
    const timer = window.setTimeout(() => {
      tries.current.n += 1;
      ask.current();
    }, pause);
    return () => window.clearTimeout(timer);
  }, [stalled, feed.key, feed.asked]);
  return stalled ? at : undefined;
}
