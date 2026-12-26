// v1.2.0, the simulated core (ui/src/demo) speaks the v1.2.0 contracts, checked on a DemoDesk in plain Node:
//   C1 the Anti-Snipe Shield (state.shield = rules.shield, the leaders of rules.leaders.feeds[]), C2 the rule status `dry`,
//   C4 FLATTEN ALL and spot (state.flatten.spot_plan, spot_unhedged), C5 BE (state.positions[].be), C6 the round trips (state.rtt),
//   C7 stuck exits (state.stuck_exits), C8 the execution log (seq, 1000 rows, GET /api/exec-log), C10 (state.session.simulated, the
//   simulated fee tier) and the paper parity of the builder fee (an exchange stop-loss and every emergency close pay none).
// The hooks on `window.__KERF_SANDBOX__` and the same walk through the page's own transport are in v120-sandbox-core-2.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { SimLink } from "../src/demo/link.ts";
import { SimRules } from "../src/demo/rules.ts";
import { leaderOf, shieldView } from "../src/demo/shield.ts";

const NOW = 1_795_800_000_000;

/** a simulated desk with its messages, and the routes the way the page makes them */
function desk(seed = 7, warmupTicks = 400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const ok = (route, body = {}) => {
    const given = sim.request("POST", route, body);
    assert.equal(given.body.ok, true, `${route} ${JSON.stringify(body)}: ${given.body.error}`);
    return given.body.data;
  };
  const read = (route) => {
    const given = sim.request("GET", route);
    assert.equal(given.body.ok, true, `${route}: ${given.body.error}`);
    return given.body.data;
  };
  const refused = (route, body = {}) => {
    const given = sim.request("POST", route, body);
    assert.equal(given.body.ok, false, `${route} ${JSON.stringify(body)} should have been refused`);
    return given.body.error;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  /** the simulated underlying of a market moves by `factor`; the next ticks follow it */
  const jump = (coin, factor) => {
    sim.groups.get(sim.byCoin.get(coin).group).u *= factor;
  };
  const position = (coin) => sim.state().positions.find((p) => p.coin === coin);
  /** a position of about `usd`, opened by a market order (the fill is at the touch at once) */
  const open = (coin, isBuy, usd) => {
    ok("/api/order/market", { coin, is_buy: isBuy, usd });
    const found = position(coin);
    assert.ok(found, `no position on ${coin}`);
    return found;
  };
  const feedsOn = () => ok("/api/reference-feeds", { enabled: true, consent: true });
  return { sim, messages, ok, read, refused, run, jump, open, position, feedsOn };
}

const MOVE = (venue, coin, extra = {}) => ({ kind: "reference_move", venue, coin, bps: 15, window_ms: 2000, direction: "either", ...extra });
/** an Anti-Snipe rule as the presets of Setup make them */
const snipe = (name, venue, coin, patch = {}) => ({ name, coin, triggers: [MOVE(venue, coin)], actions: [{ kind: "cancel_makers", scope: "all" }, { kind: "pause_smart_maker", seconds: 10 }], cooldown_s: 10, max_fires_per_hour: 30, max_notional_usd: null, live: false, ...patch });

// ---- C1: the Shield ----

test("the Shield is one pure function: the states in their order of precedence, with the exact labels", () => {
  const rule = (live = true, enabled = true, venue = "binance") => ({ enabled, live, triggers: [MOVE(venue, "BTC")], actions: [{ kind: "cancel_makers", scope: "all" }] });
  const leader = (venue, coin) => leaderOf(venue, coin, "direct");
  const view = (patch) => shieldView({ feedsOn: true, paused: false, pausedBy: null, rules: [rule()], leader, ...patch });
  assert.deepEqual([view({ feedsOn: false, paused: true, rules: [] }).state, view({ feedsOn: false }).label], ["no_feeds", "Shield BOOK ONLY"], "no feeds beats everything");
  assert.deepEqual([view({ rules: [] }).state, view({ rules: [] }).label], ["off", "Shield OFF"]);
  assert.equal(view({ rules: [rule(true, false)] }).state, "off", "a rule that is off is no Anti-Snipe rule");
  // a rule without a leading market or without a hold or cancel action is no Anti-Snipe rule either
  const alertOnly = { enabled: true, live: true, triggers: [MOVE("binance", "BTC")], actions: [{ kind: "alert" }] };
  const noLeader = { enabled: true, live: true, triggers: [{ kind: "price_above", px: 1 }], actions: [{ kind: "cancel_makers", scope: "all" }] };
  assert.equal(view({ rules: [alertOnly, noLeader] }).state, "off");
  const paused = view({ paused: true, pausedBy: "CANCEL ALL" });
  assert.deepEqual([paused.state, paused.label, paused.paused_by], ["paused", "Shield PAUSED", "CANCEL ALL"]);
  assert.equal(view({ paused: true, pausedBy: "CANCEL ALL", rules: [rule(false)] }).state, "paused", "paused beats dry");
  assert.equal(view({ paused: true, pausedBy: null }).paused_by, "the desk");
  // who paused is said by the paused state only: with the feeds off the chip says BOOK ONLY and names nobody
  assert.equal(view({ feedsOn: false, paused: true, pausedBy: "CANCEL ALL" }).paused_by, null);
  assert.equal(view({ paused: false, pausedBy: "CANCEL ALL" }).paused_by, null, "not paused: nobody paused it");
  const dry = view({ rules: [rule(false)] });
  assert.deepEqual([dry.state, dry.label, dry.rules_on, dry.rules_armed], ["dry", "Shield DRY (alerts only)", 1, 0]);
  // dry beats degraded: nothing is armed, so a slow feed does not matter yet
  assert.equal(view({ rules: [rule(false)], leader: (venue, coin) => leaderOf(venue, coin, "down") }).state, "dry");
  const on = view({ rules: [rule(false), rule(true, true, "coinbase")] });
  assert.deepEqual([on.state, on.label, on.rules_on, on.rules_armed, on.degraded], ["on", "Shield ON", 2, 1, null]);
  assert.equal(typeof on.reason, "string");
  for (const state of [paused, dry, on]) assert.ok(state.reason.length > 10 && !state.reason.includes("\n"));
  // the sentences are the core's, word for word (crates/hl-engines/src/shield.rs)
  const DOES = "When a leader moves fast, the desk cancels its resting makers and holds the Smart Maker for a few seconds; stops and positions are never touched.";
  assert.equal(view({ feedsOn: false }).reason, "Anti-Snipe Shield: the book only. Its rules read the public quotes of the leading venues, and the read-only market feeds are off, so no rule can fire.");
  assert.equal(view({ rules: [] }).reason, "Anti-Snipe Shield: the feeds are on, but no Anti-Snipe rule is switched on.");
  assert.equal(paused.reason, "Anti-Snipe Shield: PAUSED by CANCEL ALL - the rules do not fire. Click to resume.");
  assert.equal(dry.reason, 'Anti-Snipe Shield: watching and acting on this paper desk, but no rule is armed for a live desk: there the rules would only alert. Switch on "Armed for a live desk".');
  assert.equal(view({ rules: [rule(false)], deskLive: true }).reason, 'Anti-Snipe Shield: watching, but no rule is armed for a live desk: on this live desk the rules only alert what they would have done. Switch on "Armed for a live desk".');
  assert.equal(on.reason, `Anti-Snipe Shield: on, 1 of 2 rules armed for live. ${DOES}`);
  assert.equal(view({}).reason, `Anti-Snipe Shield: on and armed for live. ${DOES}`);
});

test("degraded: a trigger that names one venue needs its leader live and direct; one that reads any venue only needs one venue live", () => {
  const book = (venue) => [{ enabled: true, live: true, triggers: [MOVE(venue, "BTC")], actions: [{ kind: "pause_smart_maker", seconds: 5 }] }];
  const make = (rules, modes) => shieldView({ feedsOn: true, paused: false, pausedBy: null, rules, leader: (venue, coin) => leaderOf(venue, coin, modes[venue] ?? "direct") });
  const one = make(book("binance"), { binance: "fallback" });
  assert.deepEqual([one.state, one.degraded, one.label], ["degraded", "fallback", "Shield DEGRADED (fallback)"]);
  const down = make(book("binance"), { binance: "down" });
  assert.deepEqual([down.state, down.degraded, down.label], ["degraded", "feed_down", "Shield DEGRADED (feed down)"]);
  // the core's sentences: which leader, in what state and why
  assert.equal(one.reason, "Anti-Snipe Shield: degraded. Binance BTC runs on the fallback stream (fstream.binance.com answered HTTP 451: reading stream.binance.com (spot) by local arrival time, 250 ms stutter guard), without the venue's event time E: the rules still fire, a little later.");
  assert.equal(down.reason, "Anti-Snipe Shield: degraded. Binance BTC is down (disconnected - retrying in 5 s): a rule that reads it cannot fire.");
  // what is degraded is said by the degraded state only: a paused book with a fallback leader is PAUSED, nothing else
  const pausedFallback = shieldView({ feedsOn: true, paused: true, pausedBy: "FLATTEN ALL", rules: book("binance"), leader: (venue, coin) => leaderOf(venue, coin, "fallback") });
  assert.deepEqual([pausedFallback.state, pausedFallback.degraded, pausedFallback.paused_by], ["paused", null, "FLATTEN ALL"]);
  // a Coinbase leader is local time and not fallback: that is its normal mode
  const coinbase = make(book("coinbase"), {});
  assert.deepEqual([coinbase.state, coinbase.degraded, coinbase.leaders[0].time, coinbase.leaders[0].fallback], ["on", null, "local", false]);
  // feed_down wins when both occur: one trigger's leader is on the fallback stream, another's is down
  const both = make([...book("binance"), ...book("coinbase")], { binance: "fallback", coinbase: "down" });
  assert.deepEqual([both.state, both.degraded], ["degraded", "feed_down"]);
  // any venue: degraded only when none of the four is live, and a fallback among them is no degradation
  const any = book("any");
  assert.equal(make(any, { binance: "down" }).state, "on", "one venue down, three live");
  assert.equal(make(any, { binance: "fallback" }).state, "on", "a fallback leader is still a live leader of an any trigger");
  const allDown = make(any, { binance: "down", coinbase: "down", bybit: "down", okx: "down" });
  assert.deepEqual([allDown.state, allDown.degraded, allDown.leaders.length], ["degraded", "feed_down", 4]);
  assert.equal(allDown.reason, "Anti-Snipe Shield: degraded. no venue quotes BTC now: a rule that reads it cannot fire.");
  // ... and when the only venue left is Binance on its fallback stream, the any trigger is degraded the fallback way
  const onlyFallback = make(any, { binance: "fallback", coinbase: "down", bybit: "down", okx: "down" });
  assert.deepEqual([onlyFallback.state, onlyFallback.degraded], ["degraded", "fallback"]);
  // the leaders of the shield: one per venue and coin, in the order of the feeds
  const two = make([...book("coinbase"), ...book("binance"), { enabled: true, live: true, triggers: [MOVE("binance", "ETH")], actions: [{ kind: "pause_smart_maker", seconds: 5 }] }], {});
  assert.deepEqual(two.leaders.map((l) => `${l.venue}|${l.coin}`), ["Binance|BTC", "Binance|ETH", "Coinbase|BTC"]);
});

test("the lines of the leaders: the coin is in every line, Binance reads field E, Coinbase its arrival time, the fallback says so, a feed that is down has no host", () => {
  const direct = leaderOf("binance", "BTC", "direct");
  assert.deepEqual(direct, { venue: "Binance", coin: "BTC", state: "live", host: "fstream.binance.com", time: "event", fallback: false, reason: null, line: "Leader BTC: fstream.binance.com · event time E · live" });
  const fallback = leaderOf("binance", "BTC", "fallback");
  assert.deepEqual(fallback, { venue: "Binance", coin: "BTC", state: "live", host: "stream.binance.com", time: "local", fallback: true, reason: "fstream.binance.com answered HTTP 451: reading stream.binance.com (spot) by local arrival time, 250 ms stutter guard", line: "Leader BTC fallback: stream.binance.com · local time · live" });
  const coinbase = leaderOf("coinbase", "BTC", "direct");
  assert.deepEqual([coinbase.venue, coinbase.host, coinbase.time, coinbase.fallback, coinbase.line], ["Coinbase", "ws-feed.exchange.coinbase.com", "local", false, "Leader BTC: ws-feed.exchange.coinbase.com · local time · live"]);
  const down = leaderOf("binance", "ETH", "down");
  assert.deepEqual(down, { venue: "Binance", coin: "ETH", state: "down", host: null, time: null, fallback: false, reason: "disconnected - retrying in 5 s", line: "Leader ETH: Binance · down - disconnected - retrying in 5 s" });
  assert.notEqual(leaderOf("binance", "BTC", "direct").line, leaderOf("binance", "ETH", "direct").line, "BTC and ETH on one host: the lines differ");
  assert.deepEqual([leaderOf("bybit", "BTC", "direct").venue, leaderOf("okx", "BTC", "direct").venue], ["Bybit", "OKX"]);
});

test("the Shield end to end on a DemoDesk: no feeds, off, dry, on, CANCEL ALL pauses it in the very next state, the resume, the leader modes, FLATTEN ALL, a pause by hand", () => {
  const d = desk();
  const shield = () => d.sim.state().shield;
  // no feeds first: the sandbox's switch starts off
  assert.deepEqual([shield().state, shield().label, shield().leaders], ["no_feeds", "Shield BOOK ONLY", []]);
  d.feedsOn();
  assert.deepEqual([shield().state, shield().label, shield().rules_on], ["off", "Shield OFF", 0]);
  // a preset is on, not armed for live: dry, and the rule says so in its own words
  const saved = d.ok("/api/rules/save", { rule: snipe("Anti-Snipe: BTC shock (Binance)", "binance", "BTC") });
  assert.deepEqual([shield().state, shield().label, shield().rules_on, shield().rules_armed], ["dry", "Shield DRY (alerts only)", 1, 0]);
  assert.equal(saved.shield.state, "dry", "the answer of the route carries the shield too");
  d.run(2);
  const rule = d.read("/api/rules").rules[0];
  assert.deepEqual([rule.state.status, rule.state.detail], ["dry", "fires on paper only: not armed for a live desk"]);
  // armed for live: on
  d.ok("/api/rules/save", { rule: { ...snipe("Anti-Snipe: BTC shock (Binance)", "binance", "BTC", { live: true }), id: rule.id } });
  assert.deepEqual([shield().state, shield().label, shield().rules_armed, shield().degraded, shield().paused_by], ["on", "Shield ON", 1, null, null]);
  assert.equal(d.read("/api/rules").rules[0].state.status, "armed");
  // rules.shield and state.shield are one object
  assert.deepEqual(d.read("/api/rules").shield, shield());
  // CANCEL ALL: the rules and the state go out in the same request, both already paused
  const before = d.messages.length;
  d.ok("/api/cancel-all");
  const sent = d.messages.slice(before);
  const rulesPush = sent.find((m) => m.t === "rules");
  const statePush = sent.find((m) => m.t === "state");
  assert.ok(rulesPush && statePush, "the rules and the state were pushed by the request itself");
  assert.deepEqual([rulesPush.shield.state, rulesPush.shield.label, rulesPush.shield.paused_by, rulesPush.paused, rulesPush.paused_reason], ["paused", "Shield PAUSED", "CANCEL ALL", true, "CANCEL ALL paused the rules"]);
  assert.deepEqual([statePush.shield.state, statePush.shield.label, statePush.shield.paused_by], ["paused", "Shield PAUSED", "CANCEL ALL"]);
  assert.deepEqual(rulesPush.shield, statePush.shield);
  assert.equal(d.read("/api/rules").rules[0].state.status, "paused");
  // resume: one request, the shield follows at once
  const resumedAt = d.messages.length;
  const resumed = d.ok("/api/rules/pause", { paused: false });
  assert.deepEqual([resumed.paused, resumed.paused_reason, resumed.shield.state], [false, null, "on"]);
  const afterResume = d.messages.slice(resumedAt);
  assert.deepEqual(["rules", "state"].map((t) => afterResume.find((m) => m.t === t)?.shield.state), ["on", "on"]);
  // the leader modes: fallback, down, direct
  assert.deepEqual([d.sim.setLeader({ venue: "binance", mode: "fallback" }).label, shield().label, shield().degraded], ["Shield DEGRADED (fallback)", "Shield DEGRADED (fallback)", "fallback"]);
  const lead = shield().leaders[0];
  assert.deepEqual([lead.venue, lead.coin, lead.host, lead.time, lead.fallback, lead.line], ["Binance", "BTC", "stream.binance.com", "local", true, "Leader BTC fallback: stream.binance.com · local time · live"]);
  assert.equal(d.messages.findLast((m) => m.t === "rules").shield.state, "degraded", "the rules view is pushed in the same call");
  d.sim.setLeader({ venue: "binance", mode: "down" });
  assert.deepEqual([shield().label, shield().degraded, shield().leaders[0].host, shield().leaders[0].state], ["Shield DEGRADED (feed down)", "feed_down", null, "down"]);
  d.sim.setLeader({ venue: "binance", mode: "direct" });
  assert.deepEqual([shield().state, shield().label], ["on", "Shield ON"]);
  // FLATTEN ALL pauses the rules the same way
  d.ok("/api/flatten-all", { sell_spot: false });
  assert.deepEqual([shield().state, shield().paused_by, d.read("/api/rules").paused_reason], ["paused", "FLATTEN ALL", "FLATTEN ALL paused the rules"]);
  d.ok("/api/rules/pause", { paused: false });
  // a pause by the Rules tab's own button is the person's, and keeps the sandbox's old wording (no reason)
  const hand = d.ok("/api/rules/pause", { paused: true });
  assert.deepEqual([hand.paused_reason, hand.shield.state, hand.shield.paused_by], [null, "paused", "the person"]);
  d.ok("/api/rules/pause", { paused: false });
  // the feeds off: no feeds again, no leaders, nothing degraded
  d.sim.setLeader({ venue: "binance", mode: "down" });
  d.ok("/api/reference-feeds", { enabled: false });
  assert.deepEqual([shield().state, shield().label, shield().leaders, shield().degraded], ["no_feeds", "Shield BOOK ONLY", [], null]);
  assert.deepEqual(d.read("/api/rules").leaders.feeds, []);
  assert.equal(d.read("/api/rules").rules[0].state.status, "needs_feeds");
});

test("the leaders of rules.leaders.feeds[] carry the host, the time, the fallback and the line; the hook changes only what the core reports", () => {
  const d = desk();
  d.feedsOn();
  d.ok("/api/rules/save", { rule: snipe("Anti-Snipe: BTC shock (Binance)", "binance", "BTC", { live: true }) });
  d.ok("/api/rules/save", { rule: snipe("Anti-Snipe: Coinbase lead (BTC)", "coinbase", "BTC", { live: true }) });
  d.ok("/api/rules/save", { rule: snipe("Anti-Snipe: ETH shock (Binance)", "binance", "ETH", { live: true }) });
  d.run(3);
  const feeds = () => d.read("/api/rules").leaders.feeds;
  assert.deepEqual(feeds().map((f) => [f.venue, f.coin, f.state, f.host, f.time, f.fallback, f.line]), [
    ["Binance", "BTC", "live", "fstream.binance.com", "event", false, "Leader BTC: fstream.binance.com · event time E · live"],
    ["Binance", "ETH", "live", "fstream.binance.com", "event", false, "Leader ETH: fstream.binance.com · event time E · live"],
    ["Coinbase", "BTC", "live", "ws-feed.exchange.coinbase.com", "local", false, "Leader BTC: ws-feed.exchange.coinbase.com · local time · live"],
  ]);
  assert.ok(feeds().every((f) => f.reason === null && typeof f.age_ms === "number"));
  assert.ok(d.read("/api/rules").leaders.quotes > 0);
  assert.equal(d.sim.state().shield.state, "on", "a Coinbase leader on arrival time is no degradation");
  // one coin of a venue: only that feed changes
  d.sim.setLeader({ venue: "binance", coin: "ETH", mode: "fallback" });
  assert.deepEqual(feeds().map((f) => f.fallback), [false, true, false]);
  assert.equal(feeds()[1].reason, "fstream.binance.com answered HTTP 451: reading stream.binance.com (spot) by local arrival time, 250 ms stutter guard");
  assert.equal(d.sim.state().shield.degraded, "fallback");
  // a venue: every coin of it
  d.sim.setLeader({ venue: "Binance", mode: "down" });
  assert.deepEqual(feeds().map((f) => [f.state, f.host, f.time, f.line]), [
    ["down", null, null, "Leader BTC: Binance · down - disconnected - retrying in 5 s"],
    ["down", null, null, "Leader ETH: Binance · down - disconnected - retrying in 5 s"],
    ["live", "ws-feed.exchange.coinbase.com", "local", "Leader BTC: ws-feed.exchange.coinbase.com · local time · live"],
  ]);
  assert.equal(feeds()[0].age_ms, null);
  assert.equal(d.sim.state().shield.degraded, "feed_down");
  // the hook only changes what is reported: the quotes still flow and the rules are not touched
  assert.deepEqual(d.read("/api/rules").rules.map((r) => r.state.status), ["armed", "armed", "armed"]);
  d.sim.setLeader({ venue: "binance", mode: "direct" });
  assert.equal(d.sim.state().shield.state, "on");
  // the words of a refusal
  assert.throws(() => d.sim.setLeader({ venue: "kraken", mode: "down" }), /there is no leader feed on "kraken"/);
  assert.throws(() => d.sim.setLeader({ venue: "binance", mode: "slow" }), /direct.*fallback.*down/);
  assert.throws(() => d.sim.setLeader({ venue: "coinbase", mode: "fallback" }), /only a Binance leader has a fallback stream/);
});

// ---- C2: the rule status `dry` ----

test("a rule that is not armed for live and touches the exchange is `dry`: the words, the precedence, and what stays armed", () => {
  const d = desk();
  d.feedsOn();
  const dry = (name, actions, patch = {}) => ({ name, coin: "HYPE", triggers: [{ kind: "price_above", px: 1e9 }], actions, cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: 100, live: false, ...patch });
  const maker = { kind: "smart_maker", side: "buy", usd: 50, offset_ticks: 0, reduce_only: false };
  const names = [
    ["maker", [maker]],
    ["close", [{ kind: "close_position", fraction: 0.5, maker: false }]],
    ["cancel", [{ kind: "cancel_orders" }]],
    ["cancel makers", [{ kind: "cancel_makers", scope: "all" }]],
    ["pause maker", [{ kind: "pause_smart_maker", seconds: 5 }]],
  ];
  for (const [name, actions] of names) d.ok("/api/rules/save", { rule: dry(name, actions) });
  d.ok("/api/rules/save", { rule: dry("alert only", [{ kind: "alert" }]) });
  d.ok("/api/rules/save", { rule: dry("pause rules", [{ kind: "pause_rules" }]) });
  d.ok("/api/rules/save", { rule: dry("armed for live", [maker], { live: true }) });
  d.run(3);
  const status = () => Object.fromEntries(d.read("/api/rules").rules.map((r) => [r.name, [r.state.status, r.state.detail]]));
  for (const [name] of names) assert.deepEqual(status()[name], ["dry", "fires on paper only: not armed for a live desk"], name);
  assert.equal(status()["alert only"][0], "armed", "an alert touches no exchange");
  assert.equal(status()["pause rules"][0], "armed", "pausing the rules touches no exchange");
  assert.equal(status()["armed for live"][0], "armed", "armed for live is armed");
  // off -> needs_feeds -> paused come before dry
  const id = d.read("/api/rules").rules[0].id;
  d.ok("/api/rules/enable", { id, enabled: false });
  assert.equal(status().maker[0], "off");
  d.ok("/api/rules/enable", { id, enabled: true });
  d.ok("/api/rules/pause", { paused: true });
  assert.equal(status().maker[0], "paused");
  d.ok("/api/rules/pause", { paused: false });
  d.ok("/api/reference-feeds", { enabled: false });
  d.ok("/api/rules/save", { rule: { ...snipe("needs feeds", "binance", "BTC"), } });
  assert.equal(status()["needs feeds"][0], "needs_feeds");
  assert.equal(status().maker[0], "dry", "a rule that reads no leading market does not need the feeds");
});

test("dry comes after cooling, capped and no_data in the precedence, on a core of its own", () => {
  const readings = { current: null };
  const host = {
    now: () => NOW,
    has: () => true,
    readings: () => readings.current,
    live: () => false,
    refuse: (message) => {
      throw new Error(message);
    },
    alert: () => {},
    smartMaker: () => ({ ok: true, detail: "sent" }),
    closePosition: () => ({ ok: true, detail: "closing" }),
    cancelOrders: () => ({ ok: true, detail: "canceled" }),
    news: () => [],
    feedsOn: () => true,
    leaderMid: () => 100,
    cancelMakers: () => ({ ok: true, detail: "pulled" }),
    pauseMaker: () => ({ ok: true, detail: "held" }),
    hold: () => ({ holding: false, until_ms: null, left_ms: null, by: null, pulled_markets: [], starts: 0, reaction_us: null }),
  };
  const rules = new SimRules(host);
  const save = (name, patch) => rules.save({ rule: { name, coin: "BTC", triggers: [{ kind: "price_above", px: 100 }], actions: [{ kind: "cancel_orders" }], cooldown_s: 0, max_fires_per_hour: 5, live: false, ...patch } });
  const state = (name) => rules.list().rules.find((r) => r.name === name).state;
  // no data for the market: no_data, not dry
  save("no data", {});
  assert.equal(state("no data").status, "no_data");
  // data, the condition false: dry
  readings.current = { mid: 50, obi: null, vpin: null, xray: false, absorbed: { bid: null, ask: null }, prints: [], zones: [], funding_bps_h: null, spread_bps: null, position: 0, upnl: null };
  save("false now", {});
  rules.step();
  assert.equal(state("false now").status, "dry");
  // the condition turned true: it fires, and while it cools it is cooling, not dry
  save("cools", { cooldown_s: 60, triggers: [{ kind: "price_below", px: 100 }] });
  rules.step();
  assert.equal(state("cools").status, "cooling");
  // the hourly cap reached with no cooldown: capped
  save("capped", { max_fires_per_hour: 1, triggers: [{ kind: "price_below", px: 100 }] });
  rules.step();
  assert.equal(state("capped").status, "capped");
});

// ---- C4: FLATTEN ALL and spot ----

test("state.flatten.spot_plan lists the spot legs of the active carry pairs, and spot outside a pair only while a perp short of the asset is open", () => {
  const d = desk();
  const plan = () => d.sim.state().flatten.spot_plan;
  assert.deepEqual(plan(), { carry_legs: [], unhedged: [] }, "nothing held, nothing listed");
  // spot with no perp short: not unhedged
  d.sim.giveSpot("HYPE", 0.0252);
  assert.deepEqual(plan(), { carry_legs: [], unhedged: [] }, "spot alone is not unhedged: no short");
  d.open("HYPE", true, 500);
  assert.deepEqual(plan().unhedged, [], "a long perp does not hedge it and does not count");
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  const short = d.open("HYPE", false, 500);
  assert.ok(Number(short.szi) < 0);
  const [foreign] = plan().unhedged;
  assert.deepEqual([foreign.coin, foreign.sz, foreign.pair_id, foreign.perp], ["HYPE/USDC", "0.0252", null, "HYPE"]);
  assert.ok(Math.abs(foreign.usd - 0.0252 * d.sim.byCoin.get("@107").mid) < 0.01);
  assert.deepEqual(plan().carry_legs, []);
  // a spot pair names its token, its coin or its name
  d.sim.giveSpot("@107", 0.01);
  d.sim.giveSpot("HYPE/USDC", 0.01);
  assert.equal(plan().unhedged[0].sz, "0.0452");
  assert.throws(() => d.sim.giveSpot("HYPE-PERP", 1), /there is no spot market/);
  assert.throws(() => d.sim.giveSpot("HYPE", -1), /number above 0/);
});

test("FLATTEN ALL sells only the spot legs of active carry pairs: the foreign spot of the same asset stays, and spot_unhedged replaces spot_naked", () => {
  const d = desk();
  d.ok("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
  d.run(300);
  const held = d.sim.inspect().holdings.HYPE;
  assert.ok(held > 10, `the carry holds spot: ${held}`);
  const leg = d.sim.state().flatten.spot_plan.carry_legs[0];
  assert.deepEqual([leg.coin, leg.perp, Number.isInteger(leg.pair_id), leg.usd > 500], ["HYPE/USDC", "HYPE", true, true]);
  assert.ok(Math.abs(Number(leg.sz) - held) < 1e-4, "the whole of the leg is the carry's");
  d.sim.giveSpot("HYPE", 0.0252);
  const plan = d.sim.state().flatten.spot_plan;
  assert.equal(plan.carry_legs.length, 1);
  assert.deepEqual(plan.unhedged.map((u) => [u.coin, u.sz, u.pair_id, u.perp]), [["HYPE/USDC", "0.0252", null, "HYPE"]], "what the carry's leg does not account for, against its own short");
  const answer = d.ok("/api/flatten-all", { sell_spot: true });
  assert.ok(!("spot_naked" in answer), "spot_naked is gone");
  assert.deepEqual([answer.pairs_closing, answer.spot_unwinding, answer.spot_kept, answer.spot_unhedged], [1, 1, 0, 1]);
  d.run(100);
  assert.ok(Math.abs(d.sim.inspect().holdings.HYPE - 0.0252) < 1e-6, `the carry leg was sold, the foreign spot stays: ${d.sim.inspect().holdings.HYPE}`);
  assert.deepEqual(answer.spot_left.map((h) => h.token), ["HYPE"], "and is reported as left");
  assert.equal(d.sim.state().positions.length, 0);
  assert.deepEqual(d.sim.state().flatten.spot_plan, { carry_legs: [], unhedged: [] }, "the short is closed: the spot is no longer listed as unhedged");
});

test("FLATTEN ALL never sells spot outside a pair, whatever the switch says; with no carry it sells no spot at all", () => {
  for (const sell_spot of [true, false, undefined]) {
    const d = desk();
    d.sim.giveSpot("PURR/USDC", 500);
    d.open("PURR", false, 200);
    const plan = d.sim.state().flatten.spot_plan;
    assert.deepEqual(plan.unhedged.map((u) => [u.coin, u.sz, u.perp]), [["PURR/USDC", "500", "PURR"]]);
    assert.equal(d.sim.state().flatten.unwind_spot, true);
    const answer = d.ok("/api/flatten-all", sell_spot === undefined ? {} : { sell_spot });
    assert.deepEqual([answer.pairs_closing, answer.spot_unwinding, answer.spot_kept, answer.spot_unhedged], [0, 0, 0, 1], `sell_spot ${sell_spot}`);
    d.run(50);
    assert.equal(d.sim.inspect().holdings.PURR, 500, `sell_spot ${sell_spot}: the spot is untouched`);
    assert.deepEqual(answer.spot_left.map((h) => h.token), ["PURR"]);
    assert.equal(d.sim.state().positions.length, 0, "the perp short is closed all the same");
  }
  // the saved default off keeps the carry's spot too, and counts it as kept, not unhedged
  const d = desk();
  d.ok("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
  d.run(300);
  d.ok("/api/flatten/config", { unwind_spot: false });
  const kept = d.ok("/api/flatten-all");
  assert.deepEqual([kept.spot_unwinding, kept.spot_kept, kept.spot_unhedged], [0, 1, 0]);
  d.run(100);
  assert.ok(d.sim.inspect().holdings.HYPE > 10, "the carry's spot stays in the wallet");
});

// ---- C5: BE ----

test("state.positions[].be is the stop the BE click sets, for a long and for a short, and the preview route agrees", () => {
  for (const isBuy of [true, false]) {
    const d = desk(7);
    const coin = "HYPE";
    d.open(coin, isBuy, 3000);
    d.run(2);
    // not in profit yet: BE cannot be set, and the core says why in the words the button refuses with
    let be = d.position(coin).be;
    assert.deepEqual(Object.keys(be).sort(), ["buffer_bps", "ok", "problem", "stop_px"]);
    assert.equal(be.ok, false);
    assert.match(be.problem, new RegExp(`^the ${isBuy ? "long" : "short"} is not far enough in profit for a breakeven stop`));
    assert.equal(d.refused("/api/positions/breakeven", { coin }), be.problem, "the click refuses with the same words");
    assert.ok(be.stop_px > 0 && be.buffer_bps > 0);
    // far in profit: ok, and the stop the click sets is the stop the position carried before it
    d.jump(coin, isBuy ? 1.02 : 0.98);
    d.run(8);
    be = d.position(coin).be;
    assert.deepEqual([be.ok, be.problem], [true, null]);
    const entry = d.position(coin).entry_px;
    assert.equal(isBuy ? be.stop_px > entry : be.stop_px < entry, true, "the stop stands beyond the entry, toward profit");
    assert.ok(Math.abs(Math.abs(be.stop_px / entry - 1) * 10_000 - be.buffer_bps) < 1e-6, "the buffer is the distance from the entry in bps");
    const preview = d.read(`/api/positions/breakeven?coin=${coin}`);
    assert.deepEqual([preview.stop_px, preview.buffer_bps, preview.ok, preview.problem], [be.stop_px, be.buffer_bps, be.ok, be.problem], "the preview route is the same function");
    const clicked = d.ok("/api/positions/breakeven", { coin });
    assert.equal(clicked.stop_px, be.stop_px, "the click answers the stop it set");
    assert.equal(clicked.buffer_bps, be.buffer_bps);
    const stop = d.sim.state().stops.find((s) => s.coin === coin);
    assert.equal(Number(stop.sl.trigger_px), be.stop_px, "and the exchange stop is armed there");
  }
});

// ---- C6: the round trips ----

test("state.rtt: the simulated link is fast; the hook makes the acknowledgement or the socket slow, with the exact text", () => {
  const d = desk();
  const rtt = () => d.sim.state().rtt;
  const fast = rtt();
  assert.deepEqual([fast.high, fast.text, fast.ack_samples, fast.ws_samples], [false, null, 20, 10]);
  assert.ok(fast.ack_p50_ms > 50 && fast.ack_p50_ms < 200 && fast.ws_p50_ms > 20 && fast.ws_p50_ms < 80, JSON.stringify(fast));
  assert.equal(fast.shown_ms, Math.round(fast.ack_p50_ms), "the badge's figure is the acknowledgement");
  // the acknowledgement from 600 ms (v1.2.3: 250-400 ms is a normal link outside Asia, and neutral)
  d.sim.setRtt({ ack_ms: 980 });
  assert.deepEqual([rtt().high, rtt().ack_p50_ms, rtt().shown_ms], [true, 980, 980]);
  assert.equal(rtt().text, "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses");
  assert.equal(d.sim.state().api_rtt_ms, 980, "the state's own acknowledgement time follows");
  d.run(40);
  assert.equal(rtt().high, true, "it stays while the link stays slow");
  d.sim.setRtt({ ack_ms: 301 });
  assert.deepEqual([rtt().high, rtt().text], [false, null], "301 ms is a normal link outside Asia: neutral");
  d.sim.setRtt({ ack_ms: 599 });
  assert.equal(rtt().high, false, "599 ms is below 600 ms");
  d.sim.setRtt({ ack_ms: 600 });
  assert.equal(rtt().high, true, "600 ms is high");
  assert.match(rtt().text, /^High RTT \(~600 ms\)/);
  d.sim.setRtt({ ack_ms: 999 });
  assert.match(rtt().text, /^High RTT \(~999 ms\)/, "999 ms is still High RTT");
  d.sim.setRtt({ ack_ms: 1000 });
  assert.match(rtt().text, /^Slow \(~1000 ms\)/, "1000 ms says Slow");
  d.sim.setRtt({ ack_ms: 612.6 });
  assert.match(rtt().text, /^High RTT \(~613 ms\)/, "the rounded figure");
  // back to the fast link
  d.sim.setRtt({ ack_ms: null });
  assert.deepEqual([rtt().high, rtt().text], [false, null]);
  // the socket: five pings from 600 ms
  d.sim.setRtt({ ws_ms: 650 });
  assert.deepEqual([rtt().high, rtt().ws_p50_ms, rtt().shown_ms], [true, 650, 650], "the socket is the slow one, so its figure is the one shown");
  assert.match(rtt().text, /^High RTT \(~650 ms\): /);
  assert.equal(d.sim.state().ws.rtt_ms, 650);
  d.sim.setRtt({ ws_ms: 599 });
  assert.equal(rtt().high, false, "599 ms is below 600 ms");
  d.sim.setRtt({ ws_ms: 250 });
  assert.equal(rtt().high, false, "250 ms is a normal link outside Asia");
  // both slow: the acknowledgement is what is shown
  d.sim.setRtt({ ack_ms: 700, ws_ms: 660 });
  assert.deepEqual([rtt().high, rtt().shown_ms], [true, 700]);
  d.sim.setRtt(null);
  assert.deepEqual([rtt().high, rtt().text, rtt().ack_samples], [false, null, 20]);
  assert.throws(() => d.sim.setRtt({ ack_ms: -5 }), /ack_ms is a number of milliseconds above 0/);
});

test("the round trips never touch the market: a desk with hooked round trips trades the same market as one without", () => {
  const plain = desk(11);
  const hooked = desk(11);
  hooked.sim.setRtt({ ack_ms: 900, ws_ms: 300 });
  for (let i = 0; i < 200; i += 1) {
    plain.sim.tick();
    hooked.sim.tick();
  }
  for (const coin of ["BTC", "ETH", "HYPE"]) assert.equal(plain.sim.byCoin.get(coin).mid, hooked.sim.byCoin.get(coin).mid, coin);
  // and the samples are a pure function of the clock: two links of one seed agree
  const a = new SimLink(5);
  const b = new SimLink(5);
  for (let tick = 1; tick <= 160; tick += 1) {
    a.sample(tick, 5);
    b.sample(tick, 5);
  }
  assert.deepEqual(a.view(), b.view());
});

// ---- C7: stuck exits ----

test("state.stuck_exits: empty by default; the hook reports one for an open position with a critical alert; it clears when the position closes", () => {
  const d = desk();
  assert.deepEqual(d.sim.state().stuck_exits, []);
  assert.throws(() => d.sim.setStuckExit({ coin: "HYPE" }), /no position on HYPE/);
  d.open("HYPE", true, 500);
  const sz = d.position("HYPE").szi;
  const alerts = d.sim.state().alerts.length;
  d.sim.setStuckExit({ coin: "HYPE", what: "Chase + IOC" });
  const [entry] = d.sim.state().stuck_exits;
  assert.equal(entry.text, `HYPE: Chase + IOC was cut short by STALE_FEED with ${sz} still open - close it at market or FLATTEN ALL`);
  assert.deepEqual([entry.coin, entry.what, entry.why, entry.auto, entry.szi, entry.id], ["HYPE", "Chase + IOC", "STALE_FEED", false, sz, null]);
  assert.equal(typeof entry.since_ms, "number");
  const raised = d.sim.state().alerts.find((a) => a.message === entry.text);
  assert.ok(raised && raised.level === "critical" && d.sim.state().alerts.length === alerts + 1, "the critical alert has the same text");
  // it stays while the position is open, and the size follows the position
  d.run(20);
  assert.equal(d.sim.state().stuck_exits.length, 1);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 0.5 });
  const half = d.position("HYPE").szi;
  assert.equal(d.sim.state().stuck_exits[0].szi, half);
  assert.match(d.sim.state().stuck_exits[0].text, new RegExp(`with ${half.replace(".", "\\.")} still open`));
  // closed: gone, and it does not come back with a new position
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  assert.deepEqual(d.sim.state().stuck_exits, []);
  d.open("HYPE", true, 500);
  assert.deepEqual(d.sim.state().stuck_exits, []);
  // the other kinds, a short with a signed size, the desk that finishes it by itself, and the clear
  d.sim.setStuckExit({ coin: "HYPE", what: "reduce-only close", why: "no answer from the exchange" });
  assert.equal(d.sim.state().stuck_exits[0].text, `HYPE: reduce-only close got no answer from the exchange with ${d.position("HYPE").szi} still open - close it at market or FLATTEN ALL`);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  d.open("SOL", false, 300);
  d.sim.setStuckExit({ coin: "SOL", auto: true });
  const auto = d.sim.state().stuck_exits[0];
  assert.deepEqual([auto.what, auto.auto, auto.szi.startsWith("-")], ["Chase + IOC", true, true], "a short is signed");
  assert.match(auto.text, /^SOL: Chase \+ IOC was cut short by STALE_FEED with \d+(\.\d+)? still open - the desk finishes it by itself when the feed is back/);
  d.sim.setStuckExit(null);
  assert.deepEqual(d.sim.state().stuck_exits, []);
  assert.throws(() => d.sim.setStuckExit({ coin: "SOL", what: "Chase Close" }), /Chase Exit.*Chase \+ IOC.*reduce-only close/);
});

// ---- C8: the execution log ----

test("every row of the execution log has its own number, the desk keeps 1000 rows, the state carries the newest 120 and their total", () => {
  const d = desk();
  const state = () => d.sim.state();
  const first = state();
  assert.equal(first.exec_log_total, first.exec_log.length);
  // a change of the FLATTEN ALL policy is one row each
  const rows = 1100;
  for (let i = 0; i < rows; i += 1) d.ok("/api/flatten/config", { unwind_spot: i % 2 === 1 });
  const s = state();
  assert.equal(s.exec_log.length, 120, "the state carries the newest 120");
  assert.equal(s.exec_log_total, 1000, "the desk keeps 1000");
  assert.ok(s.exec_log.every((row, i) => Number.isInteger(row.seq) && (i === 0 || row.seq === s.exec_log[i - 1].seq - 1)), "newest first, growing by one");
  const answer = d.read("/api/exec-log?limit=1000");
  assert.deepEqual(Object.keys(answer).sort(), ["rows", "total"]);
  assert.equal(answer.rows.length, 1000);
  assert.equal(answer.total, 1000);
  assert.deepEqual(answer.rows.slice(0, 120).map((r) => r.seq), s.exec_log.map((r) => r.seq), "the state's rows are the newest of them");
  assert.ok(answer.rows.every((row, i) => i === 0 || row.seq === answer.rows[i - 1].seq - 1), "no gap in the 1000");
  assert.equal(answer.rows[0].seq - answer.rows[999].seq, 999);
  assert.ok(answer.rows[999].seq > rows - 1000, "the oldest rows left");
  // a number is stable for the life of the row
  const kept = s.exec_log[100];
  d.ok("/api/flatten/config", { unwind_spot: true });
  d.ok("/api/flatten/config", { unwind_spot: false });
  const later = d.read("/api/exec-log?limit=1000").rows.find((r) => r.seq === kept.seq);
  assert.deepEqual([later.t_ms, later.detail, later.result], [kept.t_ms, kept.detail, kept.result]);
  // the limit
  assert.equal(d.read("/api/exec-log?limit=5").rows.length, 5);
  assert.deepEqual(d.read("/api/exec-log?limit=5").rows.map((r) => r.seq), d.read("/api/exec-log?limit=1000").rows.slice(0, 5).map((r) => r.seq));
  assert.equal(d.read("/api/exec-log?limit=5").total, 1000, "the total is what the desk keeps, not the limit");
  assert.equal(d.read("/api/exec-log?limit=5000").rows.length, 1000, "never more than it keeps");
  assert.equal(d.read("/api/exec-log?limit=0").rows.length, 1);
  assert.equal(d.read("/api/exec-log?limit=nope").rows.length, 1000);
  assert.equal(d.read("/api/exec-log").rows.length, 1000);
  // markouts land on the row the page already has (the same row object, found by its number)
  const e = desk();
  e.open("HYPE", true, 300);
  const fill = e.sim.state().exec_log.find((r) => r.fill === true);
  e.run(300);
  const markedOut = e.read("/api/exec-log?limit=1000").rows.find((r) => r.seq === fill.seq);
  assert.equal(typeof markedOut.m30_bps, "number");
});

// ---- the paper parity: no builder fee on an emergency close ----

const feeOf = (sim, owner) => sim.fills.filter((fill) => fill.owner === owner);

test("v1.3: a market order, an exchange stop-loss, a take-profit and a plain close fill with no builder fee; a person's Smart Maker pays none, a Passive TWAP's resting fill is the one that pays it", () => {
  const d = desk();
  d.open("HYPE", true, 2000);
  const mid = d.sim.byCoin.get("HYPE").mid;
  const entry = d.sim.fills.at(-1);
  assert.equal(entry.builder, 0, "a market order carries no builder code");
  d.ok("/api/positions/stop", { coin: "HYPE", stop_px: Number((mid * 0.97).toFixed(2)), tp_px: Number((mid * 1.1).toFixed(2)) });
  d.jump("HYPE", 0.9);
  d.run(60);
  assert.equal(d.sim.state().positions.length, 0, "the stop-loss closed the position");
  const stopFill = d.sim.fills.find((fill) => /^stop#/.test(fill.owner));
  assert.ok(stopFill, "a fill of the stop");
  assert.equal(stopFill.builder, 0, "no builder fee on the stop-loss");
  assert.ok(Math.abs(stopFill.fee - stopFill.usd * (d.sim.byCoin.get("HYPE").takerBps / 10_000)) < 1e-9, "only the exchange's own taker fee");
  // the take-profit is a trigger order too: no builder code
  const e = desk();
  e.open("HYPE", true, 2000);
  const mark = e.sim.byCoin.get("HYPE").mid;
  e.ok("/api/positions/stop", { coin: "HYPE", stop_px: Number((mark * 0.9).toFixed(2)), tp_px: Number((mark * 1.03).toFixed(2)) });
  e.jump("HYPE", 1.08);
  e.run(60);
  const tpFill = e.sim.fills.find((fill) => /^stop#/.test(fill.owner));
  assert.ok(tpFill && tpFill.builder === 0, "no builder fee on the take-profit");
  // a plain close by hand is an IOC: none either
  const f = desk();
  f.open("HYPE", true, 2000);
  f.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  assert.equal(f.sim.fills.at(-1).builder, 0);
  // a Smart Maker of the person's own rests without the code; the parts of a Passive TWAP are where it rides
  const g = desk();
  g.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0 });
  g.run(600);
  const makerFill = g.sim.fills.find((fill) => /^engine#/.test(fill.owner) && fill.liquidity === "maker");
  assert.ok(makerFill && makerFill.builder === 0, "the person's own Smart Maker pays KERF nothing");
  const h = desk();
  h.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 10 });
  h.run(900);
  const parts = h.sim.fills.filter((fill) => /^engine#/.test(fill.owner) && fill.liquidity === "maker");
  assert.ok(parts.length > 0 && parts.every((fill) => fill.builder > 0), "the resting fills of a Passive TWAP pay the builder's share");
});

test("every fill of FLATTEN ALL (positions, a carry's legs) and of FORCE FLATTEN pays no builder fee", () => {
  const d = desk();
  d.open("HYPE", true, 3000);
  d.open("SOL", false, 2000);
  d.ok("/api/pairs/start", { leg_a: "PURR/USDC", leg_b: "PURR", usd_per_leg: 1000, kind: "carry" });
  d.run(300);
  const sizeBefore = d.sim.fills.length;
  assert.ok(d.sim.fills.every((fill) => fill.builder >= 0));
  d.ok("/api/flatten-all", { sell_spot: true });
  const closes = d.sim.fills.slice(sizeBefore);
  assert.ok(closes.length >= 4, `the positions and both legs of the carry were closed: ${closes.length}`);
  assert.ok(closes.every((fill) => fill.builder === 0), JSON.stringify(closes.map((f) => [f.owner, f.builder])));
  assert.ok(closes.every((fill) => fill.fee > 0), "the exchange's own fee is still charged");
  assert.equal(d.sim.state().positions.length, 0);
  // a thin book leaves a residual; FORCE FLATTEN closes it, also without the builder
  d.open("HYPE", true, 3000);
  d.sim.setThinBook(true, 0.4);
  const mark = d.sim.fills.length;
  d.ok("/api/flatten-all", { sell_spot: false });
  assert.equal(d.sim.state().flatten.residual.length, 1);
  d.ok("/api/flatten/force");
  const emergency = d.sim.fills.slice(mark);
  assert.ok(emergency.length >= 2 && emergency.every((fill) => fill.builder === 0), JSON.stringify(emergency.map((f) => [f.owner, f.builder])));
  // an algorithm's post-only fill after all of it pays it again: the exemption does not leak
  d.sim.setThinBook(false);
  const later = d.sim.fills.length;
  d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 10 });
  d.run(900);
  const paid = d.sim.fills.slice(later).find((fill) => /^engine#/.test(fill.owner) && fill.liquidity === "maker");
  assert.ok(paid && paid.builder > 0, "a Passive TWAP's fill that is no emergency close pays the builder's share");
});

// ---- C10 ----

test("state.session.simulated is true, and the fee tier answer says it is simulated", () => {
  const d = desk();
  assert.equal(d.sim.state().session.simulated, true);
  const tier = d.read("/api/fee-tier");
  assert.equal(tier.simulated, true, "GET /api/fee-tier: the volume and the tier it prints are the sandbox's made-up figures");
  assert.equal(typeof tier.tier, "string");
  // an account bound: the volume is still simulated
  const bound = new DemoDesk({ seed: 3, now: NOW, warmupTicks: 40, account: true });
  const answer = bound.request("GET", "/api/fee-tier");
  assert.equal(answer.body.data.simulated, true);
  assert.equal(answer.body.data.source, "exchange", "it still looks like an account's read, which is why the flag exists");
});
