// v1.2.3, the chart's three states (src/chartLoad.ts). Reported on v1.2.2: PAPER on TESTNET data, market xyz:NVDA, the chart said
// "loading candles from Hyperliquid..." for ever, because the testnet's `candleSnapshot` for that market answers `[]` (HTTP 200)
// and an empty answer could not be told from no answer. Now: loading (asked, no answer yet), empty (answered, no candle),
// error (the ask failed or was refused, or nothing came within 10 s) with the reason, and the state follows the latest answer:
// a late answer after the error, or a candle that prints later, takes the chart out of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER_MS, answerMs, chartLoad, chartNote, emptyWords, LOADING_HINT, LOADING_WORDS, networkName, parseHistory, sentence } from "../src/chartLoad.ts";

const T0 = 1_000_000;

test("an empty answer is not loading: the core said ready and sent no candle", () => {
  assert.deepEqual(chartLoad({ count: 0, history: "ready", asked: T0, now: T0 + 50 }), { state: "empty" });
  // however long ago it was asked
  assert.deepEqual(chartLoad({ count: 0, history: "ready", asked: T0, now: T0 + 60 * ANSWER_MS }), { state: "empty" });
});

test("asked and not answered: loading, until the time for an answer is up", () => {
  assert.deepEqual(chartLoad({ count: 0, history: "loading", asked: T0, now: T0 }), { state: "loading" });
  assert.deepEqual(chartLoad({ count: 0, history: "loading", asked: T0, now: T0 + 9_999 }), { state: "loading" });
  // an older core says nothing of the history: the clock is all there is
  assert.deepEqual(chartLoad({ count: 0, asked: T0, now: T0 + 5_000 }), { state: "loading" });
  // a chart that has not asked yet (it shows another market's feed for a moment) is loading too
  assert.deepEqual(chartLoad({ count: 0, now: T0 + 60_000 }), { state: "loading" });
});

test("no answer within 10 s is an error with its reason; 9.999 s is not", () => {
  const late = chartLoad({ count: 0, history: "loading", asked: T0, now: T0 + 10_000, name: "NVDA" });
  assert.deepEqual(late, { state: "error", reason: "No candles for NVDA within 10 s." });
  assert.deepEqual(chartLoad({ count: 0, asked: T0, now: T0 + 25_000 }), { state: "error", reason: "No candles for this market within 10 s." });
  // the limit can be named (the sandbox's tests do)
  assert.deepEqual(chartLoad({ count: 0, history: "loading", asked: T0, now: T0 + 400, limit: 400 }).state, "error");
  assert.deepEqual(chartLoad({ count: 0, history: "loading", asked: T0, now: T0 + 399, limit: 400 }).state, "loading");
});

test("a failed download is an error in the core's words; a refused ask is one at once", () => {
  assert.deepEqual(chartLoad({ count: 0, history: "failed", why: "candles for NVDA 1m are not available right now: HTTP 429", asked: T0, now: T0 + 1 }), { state: "error", reason: "candles for NVDA 1m are not available right now: HTTP 429" });
  assert.equal(chartLoad({ count: 0, history: "failed", name: "NVDA", now: T0 }).reason, "Candles for NVDA are not available right now.");
  assert.deepEqual(chartLoad({ count: 0, refusal: "unknown market FOO", history: "loading", asked: T0, now: T0 + 1 }), { state: "error", reason: "unknown market FOO" });
});

test("the state follows the latest answer: a late answer replaces the error, a candle that prints leaves the empty state", () => {
  const timeline = [
    [{ count: 0, history: "loading", asked: T0, now: T0 + 100 }, "loading"],
    [{ count: 0, history: "loading", asked: T0, now: T0 + 10_500 }, "error"],
    // the answer comes late: it replaces the error, whatever it holds
    [{ count: 0, history: "ready", asked: T0, now: T0 + 12_000 }, "empty"],
    [{ count: 1, history: "ready", asked: T0, now: T0 + 12_100 }, null],
    [{ count: 300, history: "failed", why: "gone", asked: T0, now: T0 + 12_200 }, null],
  ];
  for (const [input, want] of timeline) assert.equal(chartLoad(input)?.state ?? null, want, JSON.stringify(input));
});

test("a chart with candles says nothing, whatever else is known", () => {
  assert.equal(chartLoad({ count: 1, history: "loading", asked: T0, now: T0 + 99_000, refusal: "x" }), null);
  assert.equal(chartNote(null, { name: "NVDA" }), null);
});

test("the words: the empty state names the market and the network; an error offers Retry; the loading words are the chart's own", () => {
  assert.equal(emptyWords("NVDA", "TESTNET"), "No trades on NVDA in this window (TESTNET).");
  assert.equal(emptyWords("NVDA"), "No trades on NVDA in this window.");
  assert.equal(networkName("testnet"), "TESTNET");
  assert.equal(networkName("mainnet"), "MAINNET");
  assert.equal(networkName(undefined), undefined);
  assert.deepEqual(chartNote({ state: "empty" }, { name: "xyz:NVDA", network: "TESTNET" }), { kind: "empty", text: "No trades on xyz:NVDA in this window (TESTNET)." });
  // the chart's own words come with the hint that says what it waits for (src/chartLoad.ts, tests/v123-empty-states.test.mjs); a caller's own words (a replay, a spread) do not
  assert.deepEqual(chartNote({ state: "loading" }, { name: "NVDA" }), { kind: "loading", text: LOADING_WORDS, hint: LOADING_HINT });
  assert.deepEqual(chartNote({ state: "loading" }, { name: "NVDA", loading: "Reading the bars..." }), { kind: "loading", text: "Reading the bars..." });
  assert.equal(chartNote({ state: "empty" }, { name: "x", empty: "No bars of this spread in this window." }).text, "No bars of this spread in this window.");
  const retry = () => {};
  assert.deepEqual(chartNote({ state: "error", reason: "candles for NVDA 1m are not available right now: HTTP 429" }, { name: "NVDA", retry }), { kind: "error", text: "Candles for NVDA 1m are not available right now: HTTP 429.", retry });
});

test("sentence: a capital first, a full stop last, none doubled", () => {
  assert.equal(sentence("unknown market FOO"), "Unknown market FOO.");
  assert.equal(sentence("Already a sentence."), "Already a sentence.");
  assert.equal(sentence("loading 500 bars..."), "Loading 500 bars...");
  assert.equal(sentence("  why?  "), "Why?");
  assert.equal(sentence(""), "");
});

test("what the core says of the history is read as it is sent, and an older core's silence is no answer", () => {
  assert.deepEqual(parseHistory({ history: "ready", error: null }), { history: "ready", why: undefined });
  assert.deepEqual(parseHistory({ history: "loading" }), { history: "loading", why: undefined });
  assert.deepEqual(parseHistory({ history: "failed", error: "HTTP 429" }), { history: "failed", why: "HTTP 429" });
  // an error that comes with anything but "failed" is not the chart's reason
  assert.deepEqual(parseHistory({ history: "ready", error: "stale" }), { history: "ready", why: undefined });
  assert.deepEqual(parseHistory({}), { history: undefined, why: undefined });
  assert.deepEqual(parseHistory({ history: "nonsense" }), { history: undefined, why: undefined });
});

test("the time for an answer is 10 s on the real desk; the sandbox may name a shorter one", () => {
  assert.equal(ANSWER_MS, 10_000);
  assert.equal(answerMs(), 10_000);
  globalThis.__KERF_SANDBOX__ = { candleAnswerMs: 250 };
  try {
    assert.equal(answerMs(), 250);
    globalThis.__KERF_SANDBOX__ = { candleAnswerMs: -1 };
    assert.equal(answerMs(), 10_000, "a bad value is no value");
  } finally {
    delete globalThis.__KERF_SANDBOX__;
  }
  assert.equal(answerMs(), 10_000);
});
