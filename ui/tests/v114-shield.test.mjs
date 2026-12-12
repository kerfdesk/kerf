// v1.1.4, the word "Shield" and FLATTEN ALL's spot, without a browser.
//
// 1. The Anti-Snipe Shield's status chip (src/shieldStatus.ts): "Shield ON" is impossible unless the feeds are on AND a preset is on AND it is
//    armed for live; every other combination has its own honest word ("BOOK ONLY", "OFF", "DRY (alerts only)").
// 2. BTC shock and ETH shock agree between their words and what the core does (scope `all` for both), and the words follow a rule a person
//    saved earlier with another scope.
// 3. FLATTEN ALL and the spot of a carry: when spot is detected, the body of the request, the toast's words, and the sandbox's
//    `unwind_spot` (the saved default, applied when a request does not say).
import assert from "node:assert/strict";
import { test } from "node:test";
import { flattenBody, flattenSpotNote, spotDetected } from "../src/carry.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { antiSnipeFacts, shieldState, shieldStatus, shieldStatusOf } from "../src/shieldStatus.ts";
import { SNIPE_PRESETS, presetActions, presetDoes, presetHint, scopeWords, snipeRule } from "../src/snipePresets.ts";

const NOW = 1_795_800_000_000;
const STATE = { status: "armed", detail: "", now: null, truth: [], readings: [], last_fired_ms: null, fires_hour: 0, notional_hour: 0 };
const preset = (id) => SNIPE_PRESETS.find((p) => p.id === id);
/** the rule of a preset as the core lists it */
const viewOf = (id, options = {}) => ({ ...snipeRule(preset(id), preset(id).bps, preset(id).windowS, { id: `r-${id}`, ...options }), id: `r-${id}`, state: STATE });

// ---- 1. the status ----

test("Shield ON is said only with the feeds on, a preset on and armed for live: all 250 combinations of the feeds and the three presets", () => {
  // the rule of a preset: never switched on, or (enabled, live) in the four ways
  const kinds = [undefined, { enabled: false, live: false }, { enabled: false, live: true }, { enabled: true, live: false }, { enabled: true, live: true }];
  let on = 0;
  for (const feedsOn of [false, true]) {
    for (const a of kinds) {
      for (const b of kinds) {
        for (const c of kinds) {
          const rules = [a, b, c];
          const state = shieldState(feedsOn, rules);
          const enabled = rules.filter((rule) => rule?.enabled);
          const expected = !feedsOn ? "no_feeds" : enabled.length === 0 ? "off" : enabled.some((rule) => rule.live) ? "on" : "dry";
          assert.equal(state, expected, JSON.stringify({ feedsOn, rules }));
          const status = shieldStatusOf(state);
          assert.equal(status.label.includes("Shield ON"), state === "on" && feedsOn && enabled.some((rule) => rule.live), "the words ON only in the one state");
          if (state === "on") on += 1;
        }
      }
    }
  }
  // with the feeds on, ON is every triple with at least one rule that is on and armed: 5^3 - 4^3 of the 125
  assert.equal(on, 5 ** 3 - 4 ** 3, "ON is reached by those and by no other");
});

test("the four states: their words, their tones and what the tooltip says", () => {
  assert.deepEqual(shieldStatusOf("no_feeds"), { ...shieldStatusOf("no_feeds"), state: "no_feeds", word: "BOOK ONLY", label: "Shield BOOK ONLY", tone: "grey" });
  assert.equal(shieldStatusOf("off").label, "Shield OFF");
  assert.equal(shieldStatusOf("off").tone, "grey");
  assert.equal(shieldStatusOf("dry").label, "Shield DRY (alerts only)");
  assert.equal(shieldStatusOf("dry").tone, "amber");
  assert.equal(shieldStatusOf("on").label, "Shield ON");
  assert.equal(shieldStatusOf("on").tone, "green");
  assert.match(shieldStatusOf("no_feeds").title, /read-only market feeds are off/);
  assert.match(shieldStatusOf("dry").title, /live desk the presets only alert[\s\S]*"Armed for a live desk"/);
  assert.match(shieldStatusOf("on").title, /armed for live/);
  for (const state of ["no_feeds", "off", "dry", "on"]) {
    assert.match(shieldStatusOf(state).title, /Setup, Risk & Execution, Anti-Snipe Shield/, `${state}: the click's way is named`);
    assert.match(shieldStatusOf(state).title, /per-order switch/, `${state}: the other Shield is named`);
  }
});

test("the named cases: armed but the feeds off, the feeds on and armed with nothing enabled, enabled but not armed, enabled and armed", () => {
  const armedOff = [{ enabled: false, live: true }];
  assert.equal(shieldState(false, [{ enabled: true, live: true }]), "no_feeds", "armed and on, but the feeds are off: not watching");
  assert.equal(shieldState(false, armedOff), "no_feeds");
  assert.equal(shieldState(true, armedOff), "off", "feeds on, armed, nothing enabled: OFF, never ON");
  assert.equal(shieldState(true, []), "off");
  assert.equal(shieldState(true, [undefined, null, undefined]), "off");
  assert.equal(shieldState(true, [{ enabled: true, live: false }]), "dry");
  assert.equal(shieldState(true, [{ enabled: true, live: false }, { enabled: false, live: true }]), "dry", "an armed rule that is off does not arm the one that is on");
  assert.equal(shieldState(true, [{ enabled: true, live: true }]), "on");
  assert.equal(shieldState(true, [{ enabled: true, live: false }, { enabled: true, live: true }]), "on");
});

test("the facts of the block and the chip are one reading: the feeds' own answer first, then the rules' copy of the switch", () => {
  const book = (overrides = {}, rules = []) => ({ rules, news_allowed: false, ...overrides });
  // no feeds answer yet: the rules' copy of the reference switch, then the news switch of an older core
  assert.equal(antiSnipeFacts(null, null).feedsOn, false);
  assert.equal(antiSnipeFacts(book({ reference_allowed: true }), null).feedsOn, true);
  assert.equal(antiSnipeFacts(book({ reference_allowed: false, news_allowed: true }), undefined).feedsOn, false, "the reference switch beats the news one");
  assert.equal(antiSnipeFacts(book({ news_allowed: true }), null).feedsOn, true, "an older core: the news switch is the feeds");
  // the feeds' own answer wins over the rules' copy
  assert.equal(antiSnipeFacts(book({ reference_allowed: true }), false).feedsOn, false);
  assert.equal(antiSnipeFacts(book({ reference_allowed: false }), true).feedsOn, true);
  // the rules of the presets
  const rules = [viewOf("btc-shock", { enabled: true, live: true }), viewOf("eth-shock", { enabled: false, live: true }), { ...viewOf("coinbase-lead", { enabled: true }), name: "mine" }];
  const facts = antiSnipeFacts(book({ reference_allowed: true }, rules), true);
  assert.deepEqual([facts.found[0]?.id, facts.found[1]?.id, facts.found[2]], ["r-btc-shock", "r-eth-shock", undefined], "found by name; a renamed rule is no preset");
  assert.equal(facts.active, 1);
  assert.equal(facts.live, true);
  assert.equal(shieldStatus(facts).label, "Shield ON");
  assert.equal(shieldStatus({ ...facts, feedsOn: false }).label, "Shield BOOK ONLY");
  assert.equal(shieldStatus(antiSnipeFacts(book({ reference_allowed: true }, [viewOf("btc-shock", { enabled: true })]), true)).label, "Shield DRY (alerts only)");
  assert.equal(shieldStatus(antiSnipeFacts(book({ reference_allowed: true }), true)).label, "Shield OFF");
});

test("a book that is missing, not loaded or malformed (rules: null) never throws: no preset is on", () => {
  // the shapes a push can have: no book, an empty object, a list that is null, a list that is not a list, a rule without its parts
  const books = [null, undefined, {}, { rules: null, paused: false }, { rules: undefined }, { rules: "none" }, { rules: {} }, { rules: [null, undefined, {}] }, { rules: [{ name: "Anti-Snipe: BTC shock (Binance)" }] }];
  for (const book of books) {
    for (const feeds of [null, undefined, false, true]) {
      const facts = antiSnipeFacts(book, feeds);
      assert.equal(facts.feedsOn, feeds === true || (feeds == null && (book?.reference_allowed === true || book?.news_allowed === true)), JSON.stringify({ book, feeds }));
      assert.equal(facts.active, 0, JSON.stringify(book));
      assert.equal(facts.live, false);
      assert.equal(facts.found.length, SNIPE_PRESETS.length);
      const status = shieldStatus(facts);
      assert.equal(status.state, facts.feedsOn ? "off" : "no_feeds", "nothing is on: BOOK ONLY or OFF, never DRY or ON");
      assert.doesNotMatch(status.label, /ON$|DRY/);
    }
  }
  // the words of a row for a saved rule that lacks its triggers or actions do not throw either
  const bare = { id: "r9", name: preset("btc-shock").name, enabled: true, live: false, coin: "BTC" };
  assert.match(presetHint(preset("btc-shock"), bare), /no action is set/);
  assert.match(presetDoes(preset("btc-shock"), bare), /does not hold the Smart Maker/);
});

// ---- 2. BTC shock and ETH shock ----

test("BTC shock and ETH shock both cancel the makers on every market, with the same words", () => {
  assert.equal(preset("btc-shock").scope, "all");
  assert.equal(preset("eth-shock").scope, "all");
  assert.deepEqual(presetActions(preset("btc-shock")), [{ kind: "cancel_makers", scope: "all" }, { kind: "pause_smart_maker", seconds: 10 }]);
  assert.deepEqual(presetActions(preset("eth-shock")), [{ kind: "cancel_makers", scope: "all" }, { kind: "pause_smart_maker", seconds: 10 }]);
  assert.equal(preset("btc-shock").hint, "BTC moves fast on Binance: cancel the resting makers on every market, hold the Smart Maker 10 s");
  assert.equal(preset("eth-shock").hint, "ETH moves fast on Binance: cancel the resting makers on every market, hold the Smart Maker 10 s");
  // v1.2.0: the Coinbase lead has no cancel action, and its words say what the hold does and what it does not
  assert.equal(preset("coinbase-lead").hint, "BTC moves on Coinbase first: the Smart Maker pulls its own quote and holds 5 s; your plain resting limit orders are NOT cancelled");
  for (const p of SNIPE_PRESETS) {
    assert.doesNotMatch(p.hint, /the alts/, p.id);
    assert.equal(presetHint(p), p.hint, `${p.id}: with no rule the row's hint is the preset's own`);
    assert.doesNotMatch(presetDoes(p), /every market but/, `${p.id}: no rule, scope all or none`);
  }
  assert.match(presetDoes(preset("btc-shock")), /^BTC moves 15 bps or more within 2 s on Binance: cancels the resting maker orders on every market, then holds the Smart Maker for 10 s \(up to 300 s\)\./);
  assert.match(presetDoes(preset("coinbase-lead")), /^BTC moves 12 bps or more within 1\.5 s on Coinbase: holds the Smart Maker for 5 s/);
});

test("the row's words follow the rule that is saved: its scope, its pause, its numbers and venue, its missing action", () => {
  const btc = preset("btc-shock");
  const alts = viewOf("btc-shock", { actions: [{ kind: "cancel_makers", scope: "alts" }, { kind: "pause_smart_maker", seconds: 10 }] });
  assert.equal(presetHint(btc, alts), "BTC moves fast on Binance: cancel the resting makers on every market but BTC, hold the Smart Maker 10 s");
  assert.match(presetDoes(btc, alts), /cancels the resting maker orders on every market but BTC, then holds the Smart Maker for 10 s/);
  const all = viewOf("btc-shock", { actions: [{ kind: "cancel_makers", scope: "all" }, { kind: "pause_smart_maker", seconds: 25 }] });
  assert.equal(presetHint(btc, all), "BTC moves fast on Binance: cancel the resting makers on every market, hold the Smart Maker 25 s");
  const own = viewOf("btc-shock", { actions: [{ kind: "cancel_makers", scope: "market" }, { kind: "pause_smart_maker", seconds: 4 }] });
  assert.equal(presetHint(btc, own), "BTC moves fast on Binance: cancel the resting makers on BTC only, hold the Smart Maker 4 s");
  // the person removed the cancel action in the Rules tab
  const pauseOnly = viewOf("btc-shock", { actions: [{ kind: "pause_smart_maker", seconds: 7 }] });
  // v1.2.0: a hold with no cancel action says the plain resting limit orders stay
  assert.equal(presetHint(btc, pauseOnly), "BTC moves fast on Binance: the Smart Maker pulls its own quote and holds 7 s; your plain resting limit orders are NOT cancelled");
  assert.doesNotMatch(presetDoes(btc, pauseOnly), /cancels/);
  const nothing = viewOf("btc-shock", { actions: [{ kind: "alert" }] });
  assert.match(presetHint(btc, nothing), /no action is set/);
  assert.match(presetDoes(btc, nothing), /does not hold the Smart Maker/);
  // the numbers and the venue of the saved rule
  const moved = { ...viewOf("btc-shock"), triggers: [{ kind: "reference_move", venue: "okx", coin: "ETH", bps: 33, window_ms: 1500, direction: "up" }] };
  assert.equal(presetHint(btc, moved), "ETH moves fast on OKX: cancel the resting makers on every market, hold the Smart Maker 10 s");
  assert.match(presetDoes(btc, moved), /^ETH moves 33 bps or more within 1\.5 s on OKX: cancels/);
  // ETH shock, scope alts: "but ETH"
  assert.equal(presetHint(preset("eth-shock"), viewOf("eth-shock", { actions: [{ kind: "cancel_makers", scope: "alts" }, { kind: "pause_smart_maker", seconds: 10 }] })), "ETH moves fast on Binance: cancel the resting makers on every market but ETH, hold the Smart Maker 10 s");
  assert.equal(scopeWords("alts", "BTC"), "on every market but BTC");
  assert.equal(scopeWords("all", "BTC"), "on every market");
  assert.equal(scopeWords("market", "BTC", "SOL"), "on SOL only");
});

test("a number or a switch changed on a saved rule keeps its actions: a scope saved earlier stays", () => {
  const btc = preset("btc-shock");
  const kept = [{ kind: "cancel_makers", scope: "alts" }, { kind: "pause_smart_maker", seconds: 12 }];
  assert.deepEqual(snipeRule(btc, 20, 2, { id: "r1", enabled: true, live: true, actions: kept }).actions, kept);
  assert.deepEqual(snipeRule(btc, 20, 2, { id: "r1" }).actions, presetActions(btc), "no saved rule: the preset's own");
});

function desk() {
  const sim = new DemoDesk({ seed: 7, now: NOW, warmupTicks: 400 });
  sim.attach(() => {});
  const ok = (route, body = {}) => {
    const given = sim.request("POST", route, body);
    assert.equal(given.body.ok, true, `${route}: ${given.body.error}`);
    return given.body.data;
  };
  const read = (route) => {
    const given = sim.request("GET", route);
    assert.equal(given.body.ok, true, `${route}: ${given.body.error}`);
    return given.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  return { sim, ok, read, run, jump: (coin, factor) => (sim.groups.get(sim.byCoin.get(coin).group).u *= factor) };
}

test("on the sandbox core: the BTC preset (all) pulls a plain BTC limit order, a rule saved with scope alts spares it", () => {
  for (const scope of ["all", "alts"]) {
    const d = desk();
    d.ok("/api/reference-feeds", { enabled: true, consent: true });
    d.ok("/api/oneclick/arm", { on: true });
    d.ok("/api/oneclick/order", { coin: "BTC", is_buy: true, px: d.sim.byCoin.get("BTC").mid * 0.97, usd: 50 });
    d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: d.sim.byCoin.get("HYPE").mid * 0.97, usd: 50 });
    const resting = (coin) => d.sim.state().orders.filter((o) => o.coin === coin && !o.trigger_px).length;
    assert.deepEqual([resting("BTC"), resting("HYPE")], [1, 1]);
    const actions = scope === "all" ? presetActions(preset("btc-shock")) : [{ kind: "cancel_makers", scope: "alts" }, { kind: "pause_smart_maker", seconds: 10 }];
    d.ok("/api/rules/save", { rule: snipeRule(preset("btc-shock"), 15, 2, { actions }) });
    d.run(6);
    d.jump("BTC", 1.003);
    d.run(2);
    assert.equal(d.read("/api/rules").log.length, 1, `${scope}: it fired`);
    assert.equal(resting("HYPE"), 0, `${scope}: the alt's order is canceled`);
    assert.equal(resting("BTC"), scope === "all" ? 0 : 1, `${scope}: the leader's own order is ${scope === "all" ? "canceled" : "spared"}`);
  }
});

// ---- 3. FLATTEN ALL and the spot of a carry ----

const carryPair = (state = "open", legs = [1, -1]) => ({ config: { kind: "carry" }, state, leg_a: { position: legs[0] }, leg_b: { position: legs[1] } });
const holding = (token, value) => ({ token, market: `${token}/USDC`, name: `${token}/USDC`, total: 1, hold: 0, available: 1, value_usd: value });

test("spot detected: a carry that holds a leg, or a non-USDC token worth $10 or more; nothing else", () => {
  assert.equal(spotDetected([carryPair()], { holdings: [] }), true, "a carry holds a leg");
  assert.equal(spotDetected([carryPair("closed")], { holdings: [] }), false, "a closed carry");
  assert.equal(spotDetected([carryPair("failed", [0, 0])], { holdings: [] }), false, "a failed carry with no leg");
  assert.equal(spotDetected([carryPair("failed", [0, -1])], { holdings: [] }), true, "a failed carry that still holds a leg");
  assert.equal(spotDetected([], { holdings: [holding("HYPE", 10)] }), true, "exactly $10");
  assert.equal(spotDetected([], { holdings: [holding("HYPE", 9.99)] }), false, "under $10 is dust");
  assert.equal(spotDetected([], { holdings: [holding("USDC", 5000)] }), false, "USDC is the cash, not a spot position");
  assert.equal(spotDetected([], { holdings: [{ ...holding("HYPE", 50), value_usd: null }] }), false, "no price: not counted");
  assert.equal(spotDetected(undefined, undefined), false);
  assert.equal(spotDetected(null, null), false);
  assert.equal(spotDetected([{ config: { kind: "spread" }, state: "open", leg_a: { position: 1 }, leg_b: { position: -1 } }], { holdings: [] }), false, "a spread has no spot");
});

test("the request: { sell_spot } when spot is detected, {} otherwise; the toast says what was asked and what the core did", () => {
  assert.deepEqual(flattenBody(true, true), { sell_spot: true });
  assert.deepEqual(flattenBody(true, false), { sell_spot: false });
  assert.deepEqual(flattenBody(false, true), {});
  assert.deepEqual(flattenBody(false, false), {});
  assert.equal(flattenSpotNote(true, { spot_unwinding: 2 }), ", selling 2 spot legs");
  assert.equal(flattenSpotNote(true, { spot_unwinding: 1 }), ", selling 1 spot leg");
  assert.equal(flattenSpotNote(true, {}), ", selling the spot legs");
  assert.equal(flattenSpotNote(false, { spot_kept: 1 }), ", keeping the spot: it stays in your wallet");
  assert.equal(flattenSpotNote(false, undefined), ", keeping the spot: it stays in your wallet");
  // the saved default applied: the core's answer says which
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 1, spot_kept: 0 }), ", selling 1 spot leg");
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 1 }), ", keeping the spot: it stays in your wallet");
  // v1.2.0: the keeping is told only for carry legs that were kept; spot the core never touches (outside a pair) is not "kept"
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 0, spot_left: [{ token: "HYPE" }] }), "");
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 0, spot_left: [] }), "", "no spot involved: nothing said");
  assert.equal(flattenSpotNote(undefined, undefined), "");
});

test("the sandbox keeps the saved choice: unwind_spot is in state.flatten (on), changes with the config, is applied when a request does not say", () => {
  const d = desk();
  assert.equal(d.sim.state().flatten.unwind_spot, true, "on by default");
  assert.equal(d.read("/api/flatten/config").unwind_spot, true);
  // a carry on the desk
  const carry = () => {
    d.ok("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
    d.run(300);
  };
  carry();
  assert.ok(d.sim.inspect().holdings.HYPE > 0, "the spot leg is held");
  // switched off: the answer is the new view, and the state carries it
  assert.equal(d.ok("/api/flatten/config", { unwind_spot: false }).unwind_spot, false);
  assert.equal(d.sim.state().flatten.unwind_spot, false);
  assert.deepEqual([d.sim.state().flatten.mode, d.sim.state().flatten.slippage_cap_pct], ["capped", 3], "the other fields are as they were");
  // a request that says nothing applies it: the spot is kept
  const kept = d.ok("/api/flatten-all");
  // v1.2.0: spot_naked is replaced by spot_unhedged, the spot outside any pair that a perp short of the asset leaves unhedged (the carry's own leg is none)
  assert.deepEqual([kept.spot_unwinding, kept.spot_kept, kept.spot_unhedged], [0, 1, 0]);
  d.run(200);
  assert.ok(d.sim.inspect().holdings.HYPE > 0, "the spot stays in the wallet");
  // v1.2.0: the spot a kept carry left is outside any pair now, so no request sells it (FLATTEN ALL sells only the spot legs of active carry pairs)
  const stays = d.sim.inspect().holdings.HYPE;
  d.ok("/api/flatten-all", { sell_spot: true });
  d.run(100);
  assert.equal(d.sim.inspect().holdings.HYPE, stays, "spot outside a pair is never sold, whatever the request says");
  // a request that says it wins over the saved choice (still off): the spot leg of an active carry is sold
  carry();
  const winning = d.ok("/api/flatten-all", { sell_spot: true });
  assert.deepEqual([winning.spot_unwinding, winning.spot_kept], [1, 0]);
  d.run(100);
  assert.ok(Math.abs(d.sim.inspect().holdings.HYPE - stays) < 1e-6, "the carry's leg is sold, the spot that was left before stays");
  // switched on again: a request that says nothing sells
  assert.equal(d.ok("/api/flatten/config", { unwind_spot: true }).unwind_spot, true);
  carry();
  const again = d.ok("/api/flatten-all");
  assert.ok(again.spot_unwinding >= 1 && again.spot_kept === 0, JSON.stringify(again));
  // the checks of the core's own words
  const refused = d.sim.request("POST", "/api/flatten/config", { unwind_spot: "yes" });
  assert.equal(refused.body.ok, false);
  const unknown = d.sim.request("POST", "/api/flatten/config", { sell_spot: true });
  assert.match(unknown.body.error, /unknown field sell_spot, expected one of mode, slippage_cap_pct, unwind_spot/);
});
