// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The core's alarms in a person's words (src/plainWords.ts): what the core writes, word for word from crates/kerf/src, and what the desk shows.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { explain } from "../src/errors.ts";
import { alertToast } from "../src/notices.ts";
import { alertCode, isPricesPaused, plainWords, pricesBack, PRICES_BACK, PRICES_PAUSED } from "../src/plainWords.ts";

const STALE = "STALE_FEED: the market data connection is open but has said nothing for 12 s - engines held, reconnecting, then re-reading orders and account over REST";
const SAID = [
  [STALE, "Prices paused, reconnecting. Your bots and tools wait."],
  ["STALE_FEED: waiting for the REST re-sync after a silent market data stall (open orders, account)", "prices paused, reconnecting"],
  ["STALE_FEED over: open orders and account re-read over REST after the reconnect", "Prices are back. Your bots and tools go on."],
  ["CANCEL ALL: PAUSE BOTS is on, holding the automation API and the agents' proposals - press RESUME BOTS to let them work again", "Cancel all paused your bots too: the automation API and the agents' proposals. Press Resume bots to let them work again."],
  ["PAUSE BOTS: 2 automation task(s) held, new intents refused. Why: asked for", "Your bots are paused, tasks on hold: 2. Why: asked for"],
  ["RESUME BOTS: the automation API takes intents again", "Your bots work again."],
  ["AGENT_INVALID: Hyperliquid does not know this agent wallet (expired or replaced) - nothing is sent until it is approved again in Setup -> Account", "Your agent wallet expired or was replaced, so nothing is sent. Approve it again in Setup, Account."],
  ["FLATTEN ALL could not close BTC: no book", "Flatten all could not close BTC: no book"],
  ["HYPE: Chase + IOC was cut short by STALE_FEED with 3 still open - close it at market or FLATTEN ALL", "HYPE: Chase + IOC was cut short when prices paused with 3 still open - close it at market or Flatten all"],
  ["RESIDUAL POSITION REMAINS after FLATTEN ALL: HYPE 3 - the book did not take it. FORCE FLATTEN (10% CAP) closes it now", "Still open after Flatten all: HYPE 3 - the book did not take it. Force flatten (10% cap) closes it now"],
];

test("every alarm in capitals has words; the figures and names in it stay", () => {
  for (const [raw, words] of SAID) assert.equal(plainWords(raw), words);
  for (const [raw] of SAID) assert.doesNotMatch(plainWords(raw), /\b[A-Z]+_[A-Z]+\b|\b[A-Z]{4,} [A-Z]{3,}\b/, raw);
  assert.equal(plainWords("SOME_NEW_CODE: the thing did not start"), "the thing did not start", "a code nobody has put in words is taken off");
  for (const same of ["BTC crossed 50,000", "HIP-3 Guard: xyz:NVDA - reduce-only", "Twap #3 done"]) assert.equal(plainWords(same), same);
});

test("the toast says the words and keeps the core's code in its caption", () => {
  const shown = alertToast({ level: "critical", coin: "", message: STALE, t_ms: 0 }, new Map());
  assert.equal(shown.text, PRICES_PAUSED);
  assert.match(shown.title, /^Alert · .* · STALE_FEED$/);
  assert.doesNotMatch(alertToast({ level: "info", coin: "", message: "Twap #3 done", t_ms: 0 }, new Map()).title, /_/);
  assert.equal(alertCode("PAUSE BOTS: 2 automation task(s) held"), null);
  assert.equal(explain("AGENT_INVALID: Hyperliquid does not know this agent wallet"), "Your agent wallet expired or was replaced, so nothing is sent. Approve it again in Setup, Account.");
});

test("the end of the silence is said once prices come and nothing is held", () => {
  assert.equal(isPricesPaused(STALE), true);
  assert.equal(isPricesPaused("STALE_FEED over: open orders and account re-read"), false);
  const state = (over = {}) => ({ feed: { connected: true, silent_ms: 40 }, feed_watchdog: { state: "ok" }, stale: {}, ...over });
  assert.equal(pricesBack(state()), true);
  assert.equal(pricesBack(state({ feed: { connected: false, silent_ms: 40 } })), false);
  assert.equal(pricesBack(state({ feed: { connected: true, silent_ms: 9_000 } })), false);
  assert.equal(pricesBack(state({ feed_watchdog: { state: "STALE_FEED" } })), false);
  assert.equal(pricesBack(state({ stale: { BTC: "no order book yet" } })), false);
  assert.equal(pricesBack(null), false);
  assert.match(PRICES_BACK, /go on/);
});

test("Cancel all says that it pauses the bots, on the button and in its hint", () => {
  for (const file of ["RiskControls.tsx", "desk/BarHints.tsx"]) assert.match(readFileSync(new URL(`../src/components/${file}`, import.meta.url), "utf8"), /Cancels? the resting orders and pauses? your bots, if any are connected/, file);
  // a closed position's stops do not stay behind it: the desk's own toast says "1 stop goes with its position"
  for (const file of ["components/desk/BarHints.tsx", "components/BotsChip.tsx", "multiDesk.ts"]) assert.doesNotMatch(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), /xchange stops stay[^"]*(asks first|as with CANCEL ALL)|perp position with reduce-only orders\. Exchange stops stay/, file);
});
