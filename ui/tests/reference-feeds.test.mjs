// The words of the read-only market feeds switch (src/referenceFeedsText.ts): the name of the switch and the pointer that
// replaces "start KERF with --allow-reference-feeds" on every screen, the consent's points, and the state of the switch for
// every answer the core can give - off, on in place, on or off at the next start, locked by the command line, a desk
// without the switch. The dialog and the switch in a browser are in tests/reference-feeds-visual.test.mjs. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NEWS_OFF_TEXT } from "../src/news.ts";
import { PULSE_OFF_TEXT } from "../src/pulse.ts";
import { CONSENT_ENABLE, CONSENT_POINTS, DEFAULT_FEED_HOSTS, FEEDS_COMMAND, FEEDS_POINTER, FEEDS_SWITCH_NAME, FEEDS_VENUES, LOCKED_BY_FLAG, changeToast, switchWords } from "../src/referenceFeedsText.ts";

test("the switch has one name, and the pointer to it is what the screens say instead of a restart with a flag", () => {
  assert.equal(FEEDS_SWITCH_NAME, "Enable Read-Only Market Feeds");
  assert.equal(FEEDS_POINTER, "Turn on Enable Read-Only Market Feeds in Setup, Feeds & MCP");
  assert.equal(FEEDS_COMMAND, "kerf run --allow-reference-feeds", "the flag stays documented as the pro way");
  assert.match(PULSE_OFF_TEXT, /^Turn on Enable Read-Only Market Feeds in Setup, Feeds & MCP to compare Binance, Bybit, OKX and Coinbase$/);
  assert.match(NEWS_OFF_TEXT, /^News-to-Trade is off\. Turn on Enable Read-Only Market Feeds in Setup, Feeds & MCP: /);
  for (const text of [PULSE_OFF_TEXT, NEWS_OFF_TEXT]) assert.doesNotMatch(text, /--allow-reference-feeds|Start KERF with|restart/i, "no screen tells the user to restart with the flag");
});

test("the consent is three short honest points: public quotes only, keys and orders strictly to Hyperliquid, off by default and off again any time", () => {
  assert.equal(CONSENT_POINTS.length, 3);
  assert.match(CONSENT_POINTS[0], /public price quotes from Binance, Coinbase, Bybit and OKX/);
  assert.match(CONSENT_POINTS[1], /no key, no account, no order ever goes to those venues/);
  assert.match(CONSENT_POINTS[1], /strictly to Hyperliquid/);
  assert.match(CONSENT_POINTS[2], /Until you agree, KERF talks to Hyperliquid and nothing else/);
  assert.match(CONSENT_POINTS[2], /turn this off again here at any time/);
  assert.equal(CONSENT_ENABLE, "Enable Read-Only Feeds");
  assert.equal(FEEDS_VENUES, "Binance, Coinbase, Bybit and OKX");
  assert.deepEqual(DEFAULT_FEED_HOSTS.length, 6);
  for (const host of DEFAULT_FEED_HOSTS) assert.match(host, /^[a-z0-9.-]+$/, "a host name, nothing else");
});

test("off: the switch is off, free, and says the process talks to Hyperliquid only", () => {
  const words = switchWords({ enabled: false, source: "off", restart_required: false });
  assert.deepEqual([words.on, words.locked, words.state, words.lock], [false, false, "Off", null]);
  assert.match(words.hint, /Off: KERF talks to Hyperliquid only/);
});

test("on in place: the switch is on, read-only, free to turn off", () => {
  const words = switchWords({ enabled: true, source: "config", restart_required: false });
  assert.deepEqual([words.on, words.locked, words.state, words.lock], [true, false, "On · read-only", null]);
  assert.match(words.hint, /Keys and orders still go only to Hyperliquid/);
});

test("saved for the next start: the switch says so in both directions and nothing pretends the feeds are running", () => {
  const on = switchWords({ enabled: true, source: "config", restart_required: true });
  assert.deepEqual([on.on, on.locked, on.state], [true, false, "On at the next start"]);
  assert.match(on.hint, /nothing is read from other venues until then/);
  const off = switchWords({ enabled: false, source: "config", restart_required: true });
  assert.deepEqual([off.on, off.locked, off.state], [false, false, "Off at the next start"]);
  assert.equal(changeToast({ enabled: true, source: "config", restart_required: true }, true), "Saved: the read-only feeds start at the next start of KERF");
  assert.equal(changeToast({ enabled: false, source: "off", restart_required: true }, false), "Saved: the read-only feeds stop at the next start of KERF");
  assert.equal(changeToast({ enabled: true, source: "config", restart_required: false }, true), "Read-only market feeds are on");
  assert.equal(changeToast({ enabled: false, source: "off", restart_required: false }, false), "Read-only market feeds are off: KERF talks to Hyperliquid only");
});

test("the command line wins: the switch is shown on and locked, with the reason", () => {
  const words = switchWords({ enabled: true, source: "cli", restart_required: false });
  assert.deepEqual([words.on, words.locked, words.state], [true, true, "On · read-only"]);
  assert.equal(words.lock, LOCKED_BY_FLAG);
  assert.match(words.lock, /the command line wins/);
  assert.match(words.lock, /quit and start KERF without the flag/);
});

test("a desk without the switch (older than it) says so and offers the flag", () => {
  const words = switchWords(null);
  assert.deepEqual([words.on, words.locked, words.state], [false, true, "Not in this desk"]);
  assert.match(words.hint, /kerf run --allow-reference-feeds/);
  assert.match(words.lock, /built before they could be turned on from the page/);
});
