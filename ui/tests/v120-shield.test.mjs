// v1.2.0, the Anti-Snipe Shield's status as the core judges it, without a browser (src/shieldStatus.ts, src/snipePresets.ts, src/rules.ts).
//
// 1. The mapper of the core's object (`state.shield`, the same object as `rules.shield`): all six states and both DEGRADED labels, their tone
//    and tooltip (the core's reason, one line a leader feed, the click), PAUSED's one-click resume, and "Shield ON" in no state but `on`.
// 2. Where the chip reads from: `state.shield`, then `rules.shield`, and only with neither (an older core) the v1.1.4 computation of the page.
// 3. The leader feeds: the line is the core's own; amber for a fallback or a feed that is not live, never because a venue's time is "local".
// 4. The rule status `dry`: its word and its tone are not the lit ones of `armed`.
// 5. The three presets say what they do: the words of each row agree with the actions of the rule it builds (Coinbase holds the Smart
//    Maker and does NOT cancel resting orders).
import assert from "node:assert/strict";
import { test } from "node:test";
import { STATUS_LABEL, statusTone } from "../src/rules.ts";
import { SHIELD_CLICK_HINT, SHIELD_RESUME_HINT, antiSnipeFacts, isShieldView, leaderIsWeak, leaderLine, shieldStatus, shieldStatusFromCore, shieldStatusNow } from "../src/shieldStatus.ts";
import { SNIPE_PRESETS, presetActions, presetDoes, presetHint, snipeRule } from "../src/snipePresets.ts";

const BINANCE = { venue: "Binance", coin: "BTC", state: "live", host: "fstream.binance.com", time: "event", fallback: false, reason: null, line: "Leader BTC: fstream.binance.com · event time E · live" };
const FALLBACK = { venue: "Binance", coin: "BTC", state: "live", host: "stream.binance.com", time: "local", fallback: true, reason: "fstream.binance.com refused this address", line: "Leader BTC fallback: stream.binance.com · local time · live" };
const COINBASE = { venue: "Coinbase", coin: "BTC", state: "live", host: "ws-feed.exchange.coinbase.com", time: "local", fallback: false, reason: null, line: "Leader BTC: ws-feed.exchange.coinbase.com · local time · live" };
const CONNECTING = { venue: "Binance", coin: "ETH", state: "connecting", host: null, time: null, fallback: false, reason: null, line: "Leader ETH: Binance · connecting" };

/** the object of a core, for each state */
const VIEWS = {
  no_feeds: { state: "no_feeds", label: "Shield BOOK ONLY", reason: "The read-only market feeds are off: no Anti-Snipe rule can read a leading venue.", rules_on: 0, rules_armed: 0, paused_by: null, degraded: null, leaders: [] },
  off: { state: "off", label: "Shield OFF", reason: "The feeds are on, but no Anti-Snipe rule is switched on.", rules_on: 0, rules_armed: 0, paused_by: null, degraded: null, leaders: [] },
  paused: { state: "paused", label: "Shield PAUSED", reason: "The rules are paused.", rules_on: 2, rules_armed: 2, paused_by: "CANCEL ALL", degraded: null, leaders: [BINANCE, COINBASE] },
  dry: { state: "dry", label: "Shield DRY (alerts only)", reason: "Watching, but no enabled rule is armed for a live desk: on a live desk they only alert.", rules_on: 1, rules_armed: 0, paused_by: null, degraded: null, leaders: [BINANCE] },
  degraded_fallback: { state: "degraded", label: "Shield DEGRADED (fallback)", reason: "A leader runs on the fallback stream: local time, 250 ms stutter guard.", rules_on: 1, rules_armed: 1, paused_by: null, degraded: "fallback", leaders: [FALLBACK] },
  degraded_down: { state: "degraded", label: "Shield DEGRADED (feed down)", reason: "A leader feed is not live.", rules_on: 1, rules_armed: 1, paused_by: null, degraded: "feed_down", leaders: [{ ...CONNECTING, state: "down", line: "Leader ETH: Binance · down - connection refused" }] },
  on: { state: "on", label: "Shield ON", reason: "Feeds direct and live, a rule enabled and armed.", rules_on: 2, rules_armed: 2, paused_by: null, degraded: null, leaders: [BINANCE, COINBASE] },
};

// ---- 1. the mapper ----

test("the six states and both DEGRADED labels: the chip's words are the core's, verbatim", () => {
  const labels = { no_feeds: "Shield BOOK ONLY", off: "Shield OFF", paused: "Shield PAUSED", dry: "Shield DRY (alerts only)", degraded_fallback: "Shield DEGRADED (fallback)", degraded_down: "Shield DEGRADED (feed down)", on: "Shield ON" };
  for (const [name, view] of Object.entries(VIEWS)) {
    const status = shieldStatusFromCore(view);
    assert.equal(status.label, labels[name], name);
    assert.equal(status.state, view.state, name);
    assert.equal(status.source, "core", name);
  }
  // the page prints what the core wrote, even words it has never heard
  assert.equal(shieldStatusFromCore({ ...VIEWS.dry, label: "Shield DRY, whatever the core says" }).label, "Shield DRY, whatever the core says");
});

test("the tones: ON green, PAUSED amber with its own red edge, DRY and DEGRADED amber, OFF and BOOK ONLY grey; green only for ON", () => {
  const tone = (name) => shieldStatusFromCore(VIEWS[name]).tone;
  assert.equal(tone("on"), "green");
  assert.equal(tone("paused"), "paused", "paused is not dry: it has a tone of its own");
  assert.notEqual(tone("paused"), tone("dry"));
  assert.equal(tone("dry"), "amber");
  assert.equal(tone("degraded_fallback"), "amber");
  assert.equal(tone("degraded_down"), "amber");
  assert.equal(tone("off"), "grey");
  assert.equal(tone("no_feeds"), "grey");
  for (const [name, view] of Object.entries(VIEWS)) assert.equal(shieldStatusFromCore(view).tone === "green", view.state === "on", `${name}: green means ON and nothing else`);
});

test("the tooltip: the core's reason, one line per leader feed, then where the click goes", () => {
  for (const name of ["no_feeds", "off", "dry", "degraded_fallback", "degraded_down", "on"]) {
    const view = VIEWS[name];
    const lines = shieldStatusFromCore(view).title.split("\n");
    assert.equal(lines[0], view.reason, `${name}: it starts with the core's reason`);
    assert.deepEqual(lines.slice(1, 1 + view.leaders.length), view.leaders.map((leader) => leader.line), `${name}: one line a leader, as the core wrote it`);
    assert.match(lines.at(-1), new RegExp(SHIELD_CLICK_HINT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${name}: it ends with where the click goes`);
    assert.equal(lines.length, 2 + view.leaders.length, `${name}: nothing else`);
  }
  const fallback = shieldStatusFromCore(VIEWS.degraded_fallback).title;
  assert.match(fallback, /stream\.binance\.com · local time/, "the fallback's host and time are in the tooltip");
  assert.match(shieldStatusFromCore(VIEWS.on).title, /fstream\.binance\.com · event time E/);
  assert.match(shieldStatusFromCore(VIEWS.on).title, /ws-feed\.exchange\.coinbase\.com · local time/);
  // a core that sends no reason or no leaders still gives a whole tooltip
  const bare = shieldStatusFromCore({ ...VIEWS.dry, reason: "", leaders: undefined }).title;
  assert.match(bare, /^Anti-Snipe Shield: Shield DRY \(alerts only\)\n/);
});

test("PAUSED: the tooltip names who paused it and says one click resumes; the chip is a resume button", () => {
  const paused = shieldStatusFromCore(VIEWS.paused);
  assert.equal(paused.resume, true);
  assert.equal(paused.pausedBy, "CANCEL ALL");
  assert.equal(paused.title.split("\n")[0], "Anti-Snipe Shield: PAUSED by CANCEL ALL - the rules do not fire. Click to resume.");
  assert.ok(paused.title.includes(SHIELD_RESUME_HINT));
  assert.doesNotMatch(paused.title, /Click to open Setup/, "it does not open Setup");
  assert.deepEqual(paused.title.split("\n").slice(1), VIEWS.paused.leaders.map((leader) => leader.line), "the leader lines follow");
  assert.equal(shieldStatusFromCore({ ...VIEWS.paused, paused_by: "FLATTEN ALL" }).title.split("\n")[0], "Anti-Snipe Shield: PAUSED by FLATTEN ALL - the rules do not fire. Click to resume.");
  assert.equal(shieldStatusFromCore({ ...VIEWS.paused, paused_by: "the person" }).pausedBy, "the person");
  assert.match(shieldStatusFromCore({ ...VIEWS.paused, paused_by: null }).title, /^Anti-Snipe Shield: PAUSED - the rules do not fire\. Click to resume\./);
  // no other state resumes anything
  for (const [name, view] of Object.entries(VIEWS)) if (view.state !== "paused") assert.equal(shieldStatusFromCore(view).resume, false, name);
});

test("Shield ON is printed only for the core's `on`: not for any other state, whatever else the object says", () => {
  for (const [name, view] of Object.entries(VIEWS)) {
    const status = shieldStatusFromCore({ ...view, rules_on: 3, rules_armed: 3 });
    assert.equal(/\bON$/.test(status.label), view.state === "on", name);
  }
});

// ---- 2. where the chip reads from ----

const facts = (rules = [], feedsOn = true) => antiSnipeFacts({ rules, news_allowed: false, reference_allowed: feedsOn }, feedsOn);

test("state.shield first, then rules.shield; an older core (neither) gets the v1.1.4 computation of the page", () => {
  const stateView = VIEWS.paused;
  const rulesView = VIEWS.on;
  assert.equal(shieldStatusNow(stateView, rulesView, facts()).label, "Shield PAUSED", "state.shield wins");
  assert.equal(shieldStatusNow(undefined, rulesView, facts()).label, "Shield ON", "else rules.shield");
  assert.equal(shieldStatusNow(null, undefined, facts()).source, "page");
  // the page's own computation: no feeds, nothing on, a preset on but not armed
  assert.equal(shieldStatusNow(undefined, undefined, facts([], false)).label, "Shield BOOK ONLY");
  assert.equal(shieldStatusNow(undefined, undefined, facts([])).label, "Shield OFF");
  const dry = { name: SNIPE_PRESETS[0].name, enabled: true, live: false };
  assert.equal(shieldStatusNow(undefined, undefined, facts([dry])).label, "Shield DRY (alerts only)");
  assert.equal(shieldStatusNow(undefined, undefined, facts([{ ...dry, live: true }])).label, "Shield ON");
  // the core's object is never mixed with the page's: with it, the page's facts do not matter
  assert.equal(shieldStatusNow(VIEWS.dry, undefined, facts([{ ...dry, live: true }])).label, "Shield DRY (alerts only)");
  assert.equal(shieldStatusNow(VIEWS.no_feeds, undefined, facts([{ ...dry, live: true }], true)).label, "Shield BOOK ONLY");
});

test("an object the page cannot print (no state, an unknown state, no words) counts as none: the old computation stands in, nothing throws", () => {
  for (const junk of [null, undefined, {}, "on", 7, { state: "on" }, { label: "Shield ON" }, { state: "maybe", label: "Shield MAYBE" }, { state: "on", label: "" }, { state: "on", label: 3 }]) {
    assert.equal(isShieldView(junk), false, JSON.stringify(junk));
    assert.equal(shieldStatusNow(junk, junk, facts([], false)).label, "Shield BOOK ONLY", JSON.stringify(junk));
  }
  assert.equal(isShieldView(VIEWS.on), true);
  // a junk state.shield does not hide a good rules.shield
  assert.equal(shieldStatusNow({ state: "maybe", label: "x" }, VIEWS.dry, facts()).label, "Shield DRY (alerts only)");
  // leaders missing or null
  assert.doesNotThrow(() => shieldStatusFromCore({ ...VIEWS.on, leaders: null }));
  assert.equal(shieldStatus(facts([], false)).source, "page");
});

// ---- 3. the leader feeds ----

test("a leader line is the core's own; the old words (`venue coin · state`) only when it sent none", () => {
  assert.equal(leaderLine(BINANCE), "Leader BTC: fstream.binance.com · event time E · live");
  assert.equal(leaderLine(FALLBACK), "Leader BTC fallback: stream.binance.com · local time · live");
  assert.equal(leaderLine({ venue: "binance", coin: "BTC", state: "connecting" }), "binance BTC · connecting");
  assert.equal(leaderLine({ venue: "binance", coin: "BTC", state: "connecting", line: "" }), "binance BTC · connecting");
  assert.equal(leaderLine({ venue: "binance", coin: "BTC", state: "connecting", line: null }), "binance BTC · connecting");
});

test("a leader line is amber for a fallback or a feed that is not live; a venue whose time is local (Coinbase) is not a degradation", () => {
  assert.equal(leaderIsWeak(BINANCE), false);
  assert.equal(leaderIsWeak(COINBASE), false, "Coinbase's local time is its normal mode");
  assert.equal(leaderIsWeak({ ...BINANCE, time: "local" }), false, "the time mode alone never paints a line");
  assert.equal(leaderIsWeak(FALLBACK), true);
  for (const state of ["connecting", "waiting", "absent", "blocked", "down"]) assert.equal(leaderIsWeak({ ...BINANCE, state }), true, state);
  assert.equal(leaderIsWeak({ state: "live" }), false, "an older core's feed (no fallback field)");
  assert.equal(leaderIsWeak({ state: "live", fallback: null }), false);
});

// ---- 4. the rule status `dry` ----

test("the rule status dry reads DRY and is amber, never the lit ARMED; paused reads PAUSED", () => {
  assert.equal(STATUS_LABEL.dry, "DRY");
  assert.equal(STATUS_LABEL.paused, "PAUSED");
  assert.equal(STATUS_LABEL.armed, "ARMED");
  assert.equal(statusTone("armed"), "lit");
  assert.equal(statusTone("dry"), "wait", "amber, like a rule that waits");
  assert.equal(statusTone("paused"), "wait");
  assert.notEqual(statusTone("dry"), statusTone("armed"));
  assert.deepEqual(Object.keys(STATUS_LABEL).sort(), ["armed", "capped", "cooling", "dry", "needs_feeds", "no_data", "off", "paused"]);
});

// ---- 5. the presets say what they do ----

const preset = (id) => SNIPE_PRESETS.find((p) => p.id === id);
const view = (id, options = {}) => ({ ...snipeRule(preset(id), preset(id).bps, preset(id).windowS, { id: `r-${id}`, ...options }), id: `r-${id}`, state: { status: "dry", detail: "", now: null, truth: [], readings: [], last_fired_ms: null, fires_hour: 0, notional_hour: 0 } });

test("Coinbase lead holds the Smart Maker 5 s and does NOT cancel resting orders; the rule it builds does exactly that", () => {
  const coinbase = preset("coinbase-lead");
  assert.equal(coinbase.scope, null);
  assert.deepEqual(presetActions(coinbase), [{ kind: "pause_smart_maker", seconds: 5 }], "no cancel action");
  const rule = snipeRule(coinbase, coinbase.bps, coinbase.windowS, { enabled: true });
  assert.deepEqual(rule.actions, [{ kind: "pause_smart_maker", seconds: 5 }]);
  assert.equal(rule.actions.some((a) => a.kind === "cancel_makers"), false);
  assert.equal(coinbase.hint, "BTC moves on Coinbase first: the Smart Maker pulls its own quote and holds 5 s; your plain resting limit orders are NOT cancelled");
  assert.equal(presetHint(coinbase), coinbase.hint, "the row's words are the preset's own until it is saved");
  assert.equal(presetHint(coinbase, view("coinbase-lead")), coinbase.hint, "and the saved rule says the same");
  assert.match(presetDoes(coinbase), /your plain resting limit orders are NOT cancelled/);
});

test("the three hints are parallel and each agrees with the actions of its rule: cancel words iff a cancel action, NOT-cancelled iff none", () => {
  for (const p of SNIPE_PRESETS) {
    const built = snipeRule(p, p.bps, p.windowS, { enabled: true }).actions;
    const cancels = built.some((a) => a.kind === "cancel_makers");
    const pause = built.find((a) => a.kind === "pause_smart_maker");
    assert.ok(pause, `${p.id}: every preset holds the Smart Maker`);
    for (const words of [p.hint, presetHint(p), presetHint(p, view(p.id))]) {
      assert.match(words, new RegExp(`(hold the Smart Maker|holds) ${pause.seconds} s`), `${p.id}: the hold's length is the rule's`);
      assert.equal(/cancel the resting makers/.test(words), cancels, `${p.id}: "cancel the resting makers" only when the rule cancels`);
      assert.equal(/plain resting limit orders are NOT cancelled/.test(words), !cancels, `${p.id}: "NOT cancelled" only when the rule does not cancel`);
      assert.equal(/pulls its own quote/.test(words), !cancels, `${p.id}: the hold-only words say the Smart Maker's own quote is pulled`);
    }
    assert.match(presetDoes(p), cancels ? /cancels the resting maker orders on every market/ : /plain resting limit orders are NOT cancelled/);
  }
  assert.deepEqual(
    SNIPE_PRESETS.map((p) => p.hint),
    ["BTC moves fast on Binance: cancel the resting makers on every market, hold the Smart Maker 10 s", "ETH moves fast on Binance: cancel the resting makers on every market, hold the Smart Maker 10 s", "BTC moves on Coinbase first: the Smart Maker pulls its own quote and holds 5 s; your plain resting limit orders are NOT cancelled"],
  );
  // a Binance rule whose cancel action the person removed says so too: the words follow the rule
  const pauseOnly = view("btc-shock", { actions: [{ kind: "pause_smart_maker", seconds: 7 }] });
  assert.equal(presetHint(preset("btc-shock"), pauseOnly), "BTC moves fast on Binance: the Smart Maker pulls its own quote and holds 7 s; your plain resting limit orders are NOT cancelled");
  // an alert-only rule has no hold: no claim about resting orders
  assert.doesNotMatch(presetHint(preset("coinbase-lead"), view("coinbase-lead", { actions: [{ kind: "alert" }] })), /NOT cancelled/);
});
