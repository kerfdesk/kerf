// The Anti-Snipe Shield on the page and the sandbox, without a browser: the three presets (their defaults, their numbers, the rule
// each one is), the new trigger and actions of the rule editor, and the simulated core's side - a leading market that moves fires
// the rule within a tick of the move, the hold pulls the Smart Maker's quote and ends by itself, stops survive, and with the
// read-only feeds off the rule waits and never fires (crates/hl-engines/src/rules.rs, ref_move.rs and core_snipe.rs are the desk's).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { RefBoard, RefTrack } from "../src/demo/refMove.ts";
import {
  ACTION_SPECS,
  STATUS_LABEL,
  TRIGGER_SPECS,
  actionChip,
  buildAction,
  buildRule,
  buildTrigger,
  draftOf,
  newAction,
  newTrigger,
  statusTone,
  triggerChip,
  triggerTitle,
} from "../src/rules.ts";
import { SNIPE_PRESETS, findSnipeRule, presetActions, presetDoes, snipeNumbers, snipeProblem, snipeRule } from "../src/snipePresets.ts";

const NOW = 1_795_800_000_000;
const CONTEXT = { limits: { rules: 32, triggers: 6, actions: 4, coins: 8 }, newsAllowed: false, coins: ["BTC", "ETH", "HYPE"] };

function desk() {
  const sim = new DemoDesk({ seed: 7, now: NOW, warmupTicks: 400 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const ok = (route, body = {}) => {
    const given = sim.request("POST", route, body);
    assert.equal(given.body.ok, true, `${route}: ${given.body.error}`);
    return given.body.data;
  };
  const refused = (route, body = {}) => {
    const given = sim.request("POST", route, body);
    assert.equal(given.body.ok, false, `${route} should have been refused`);
    return given.body.error;
  };
  const read = (route) => {
    const given = sim.request("GET", route);
    assert.equal(given.body.ok, true, `${route}: ${given.body.error}`);
    return given.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  /** the simulated underlying of a market moves by `factor`: the leading venue shows it at once, the next ticks follow */
  const jump = (coin, factor) => {
    sim.groups.get(sim.byCoin.get(coin).group).u *= factor;
  };
  return { sim, messages, ok, refused, read, run, jump };
}

const btcShock = () => SNIPE_PRESETS.find((p) => p.id === "btc-shock");

test("three presets, off by default, with the numbers of the brief; each is an ordinary rule found by its name", () => {
  assert.deepEqual(
    SNIPE_PRESETS.map((p) => [p.id, p.venue, p.leader, p.bps, p.windowS, p.scope, p.pauseS]),
    [
      ["btc-shock", "binance", "BTC", 15, 2, "all", 10],
      ["eth-shock", "binance", "ETH", 20, 2, "all", 10],
      ["coinbase-lead", "coinbase", "BTC", 12, 1.5, null, 5],
    ],
  );
  assert.equal(new Set(SNIPE_PRESETS.map((p) => p.name)).size, 3, "no two presets share a name: that is how they are found");
  for (const preset of SNIPE_PRESETS) {
    assert.ok(preset.name.length <= 48, preset.name);
    assert.ok(preset.name.startsWith("Anti-Snipe"), "the Rules tab lists them under one word");
    const rule = snipeRule(preset, preset.bps, preset.windowS);
    // a preset's rule passes the page's own check exactly as the core would: no cap needed (it places no order), not live
    const built = buildRule(draftOf({ ...rule, id: "r1" }), CONTEXT);
    assert.equal(built.ok, true, JSON.stringify(built.problems));
    assert.equal(built.rule.live, false, "armed for live only by the person");
    assert.equal(built.rule.max_notional_usd, null);
    assert.equal(built.rule.triggers[0].kind, "reference_move");
    assert.equal(built.rule.triggers[0].window_ms, Math.round(preset.windowS * 1000));
    assert.ok(presetDoes(preset).includes("Stops, take-profits and positions are never touched"));
  }
  // nothing exists until a switch is on
  const d = desk();
  assert.deepEqual(d.read("/api/rules").rules, []);
  assert.equal(findSnipeRule(d.read("/api/rules"), btcShock()), undefined);
  assert.equal(SNIPE_PRESETS[2].scope, null);
  assert.deepEqual(presetActions(SNIPE_PRESETS[2]), [{ kind: "pause_smart_maker", seconds: 5 }]);
  assert.deepEqual(presetActions(SNIPE_PRESETS[0]), [{ kind: "cancel_makers", scope: "all" }, { kind: "pause_smart_maker", seconds: 10 }]);
});

test("the two numbers of a preset are checked as the core takes them, and read back from the saved rule", () => {
  assert.equal(snipeProblem("15", "2"), null);
  assert.equal(snipeProblem("1", "0.1"), null);
  assert.equal(snipeProblem("2000", "30"), null);
  assert.match(snipeProblem("0.5", "2"), /1 to 2,000 bps/);
  assert.match(snipeProblem("2001", "2"), /bps/);
  assert.match(snipeProblem("", "2"), /bps/);
  assert.match(snipeProblem("15", "0.05"), /0.1 to 30 s/);
  assert.match(snipeProblem("15", "31"), /30 s/);
  assert.match(snipeProblem("15", "abc"), /s$/);
  const preset = btcShock();
  const saved = { ...snipeRule(preset, 18, 2.5, { id: "r4" }), state: { status: "armed", detail: "", now: null, truth: [], readings: [], last_fired_ms: null, fires_hour: 0, notional_hour: 0 } };
  assert.deepEqual(snipeNumbers(saved, preset), { bps: 18, windowS: 2.5 });
  assert.deepEqual(snipeNumbers(undefined, preset), { bps: 15, windowS: 2 });
  assert.equal(findSnipeRule({ rules: [saved] }, preset)?.id, "r4");
  assert.equal(findSnipeRule({ rules: [{ ...saved, name: "mine" }] }, preset), undefined, "a renamed rule is no longer the preset");
  assert.equal(snipeRule(preset, 15, 1.5, { enabled: false, live: true }).live, true);
});

test("the rule editor knows the new trigger and the two actions: their fields, their words, their checks", () => {
  assert.ok("reference_move" in TRIGGER_SPECS && "cancel_makers" in ACTION_SPECS && "pause_smart_maker" in ACTION_SPECS);
  assert.deepEqual(newTrigger("reference_move").values, { venue: "binance", coin: "BTC", bps: "15", window_ms: "2000", direction: "either" });
  assert.deepEqual(newAction("cancel_makers").values, { scope: "alts" });
  assert.deepEqual(newAction("pause_smart_maker").values, { seconds: "10" });
  const trigger = (values) => buildTrigger({ kind: "reference_move", values: { ...newTrigger("reference_move").values, ...values } }, false);
  assert.deepEqual(trigger({}), { ok: true, value: { kind: "reference_move", venue: "binance", coin: "BTC", bps: 15, window_ms: 2000, direction: "either" } }, "it needs no news switch: the rule saves and waits for the feeds");
  assert.match(trigger({ bps: "0.5" }).error, /at least 1/);
  assert.match(trigger({ bps: "2500" }).error, /at most 2000/);
  assert.match(trigger({ window_ms: "50" }).error, /at least 100/);
  assert.match(trigger({ window_ms: "31000" }).error, /at most 30000/);
  assert.match(trigger({ window_ms: "1500.5" }).error, /whole number/);
  assert.match(trigger({ coin: "BTC-USD" }).error, /a name like BTC/);
  assert.match(trigger({ coin: "" }).error, /a name like BTC/);
  assert.match(trigger({ venue: "kraken" }).error, /choose one/);
  const action = (kind, values) => buildAction({ kind, values });
  assert.deepEqual(action("cancel_makers", { scope: "all" }), { ok: true, value: { kind: "cancel_makers", scope: "all" } });
  assert.match(action("cancel_makers", { scope: "everything" }).error, /choose one/);
  assert.deepEqual(action("pause_smart_maker", { seconds: "30" }), { ok: true, value: { kind: "pause_smart_maker", seconds: 30 } });
  assert.match(action("pause_smart_maker", { seconds: "0" }).error, /at least 1/);
  assert.match(action("pause_smart_maker", { seconds: "301" }).error, /at most 300/);
  // the chips of the matrix
  assert.equal(triggerChip({ kind: "reference_move", venue: "binance", coin: "BTC", bps: 15, window_ms: 2000, direction: "either" }), "BTC ±15 bps / 2 s (Binance)");
  assert.equal(triggerChip({ kind: "reference_move", venue: "any", coin: "ETH", bps: 20, window_ms: 1500, direction: "down" }), "ETH -20 bps / 1.5 s");
  assert.match(triggerTitle({ kind: "reference_move", venue: "coinbase", coin: "BTC", bps: 12, window_ms: 1500, direction: "up" }), /BTC on Coinbase moved up 12 bps or more within 1.5 s/);
  assert.equal(actionChip({ kind: "cancel_makers", scope: "alts" }), "Cancel makers: alts");
  assert.equal(actionChip({ kind: "pause_smart_maker", seconds: 10 }), "Pause maker 10 s");
  assert.equal(STATUS_LABEL.needs_feeds, "NEEDS FEEDS");
  assert.equal(statusTone("needs_feeds"), "wait");
});

test("the window math of the sandbox's board is the desk's: the move is from the lowest mid inside the window", () => {
  const track = new RefTrack();
  for (const [t, mid] of [[1000, 100], [1500, 100.05], [2000, 100.1]]) track.push(t, mid);
  assert.ok(Math.abs(track.reading(2000, 2000).up - 10) < 1e-6);
  assert.ok(Math.abs(track.reading(2000, 400).up) < 1e-9);
  assert.equal(track.reading(2000 + 4_000, 1000), null, "a silent leader has no reading");
  const board = new RefBoard();
  board.push("binance", "BTC", 1000, 100);
  assert.equal(board.best("any", "BTC", "up", 1000, 1000), null, "off: nothing is kept");
  board.setAllowed(true);
  board.push("binance", "BTC", 1000, 100);
  board.push("coinbase", "BTC", 1000, 100);
  board.push("coinbase", "BTC", 1500, 100.12);
  assert.equal(board.best("any", "BTC", "up", 1500, 1000).venue, "coinbase");
  assert.equal(board.best("binance", "BTC", "up", 1500, 1000).reading.up, 0);
  board.setAllowed(false);
  assert.equal(board.best("any", "BTC", "up", 1500, 1000), null, "the feeds went off: every track is forgotten");
});

/** a rule of the BTC shock preset on the sandbox, with the feeds on */
function armed(d, extra = {}) {
  d.ok("/api/reference-feeds", { enabled: true, consent: true });
  const rule = { ...snipeRule(btcShock(), 15, 2), ...extra };
  return d.ok("/api/rules/save", { rule }).rules.find((r) => r.name === rule.name);
}

test("with the feeds off the rule is saved, says it needs them and never fires; switched on, it waits for quotes and then watches", () => {
  const d = desk();
  const saved = d.ok("/api/rules/save", { rule: snipeRule(btcShock(), 15, 2) }).rules[0];
  d.run(4);
  d.jump("BTC", 1.01);
  d.run(4);
  const view = d.read("/api/rules");
  assert.equal(view.rules[0].state.status, "needs_feeds", JSON.stringify(view.rules[0].state));
  assert.equal(view.rules[0].state.detail, "needs Read-Only Market Feeds");
  assert.equal(view.reference_allowed, false);
  assert.deepEqual(view.log, [], "a move of 1% with the feeds off: nothing fires");
  assert.equal(saved.id, "r1");
  d.ok("/api/reference-feeds", { enabled: true, consent: true });
  d.run(2);
  const on = d.read("/api/rules");
  assert.equal(on.reference_allowed, true);
  assert.notEqual(on.rules[0].state.status, "needs_feeds");
  assert.deepEqual(on.log, [], "quotes of before the switch were never kept: the old move does not fire");
  // the feeds off again: waiting, and the tracks forgotten
  d.ok("/api/reference-feeds", { enabled: false });
  d.run(2);
  assert.equal(d.read("/api/rules").rules[0].state.status, "needs_feeds");
});

test("a leading market that moves fires the preset within a tick, the hold pulls the Smart Maker's quote and ends by itself; stops and positions stay", () => {
  const d = desk();
  // a Smart Maker resting on an alt, and a plain limit order of the person on another
  d.ok("/api/select", { coin: "HYPE" });
  const chase = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 8 });
  d.run(40);
  const chaseOf = () => d.sim.state().chases.find((c) => c.id === chase.id);
  assert.ok(chaseOf().resting_px, "the Smart Maker rests");
  const rule = armed(d);
  d.run(6);
  assert.equal(d.read("/api/rules").rules[0].state.now, false, "no move yet: armed and waiting");
  // a 0.3% move of BTC (30 bps in one tick, over the 15 bps in 2 s)
  d.jump("BTC", 1.003);
  d.run(1);
  const view = d.read("/api/rules");
  assert.equal(view.log.length, 1, "it fired on the tick of the move");
  const fire = view.log[0];
  assert.equal(fire.rule_id, rule.id);
  assert.match(fire.why, /BTC Binance \+\d+\.\d bps in 2000 ms/);
  assert.deepEqual(fire.actions.map((a) => [a.kind, a.ok]), [["cancel_makers", true], ["pause_smart_maker", true]]);
  assert.match(fire.actions[0].detail, /1 engine pulled/);
  assert.match(fire.actions[1].detail, /held for 10 s/);
  d.run(2);
  assert.equal(chaseOf().phase, "paused", "the task shows the hold");
  assert.equal(chaseOf().resting_px, null, "its quote was pulled");
  assert.equal(d.sim.state().anti_snipe.holding, true);
  assert.equal(d.sim.state().anti_snipe.by, "Anti-Snipe: BTC shock (Binance)");
  assert.equal(d.read("/api/rules").hold.holding, true);
  // a new quote is refused with the time left
  assert.match(d.refused("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 500, offset_ticks: 8 }), /^Anti-Snipe is holding new quotes for \d+ more s/);
  // the move goes on: the rule fires once (an edge), and its cooldown holds
  d.jump("BTC", 1.003);
  d.run(2);
  assert.equal(d.read("/api/rules").log.length, 1);
  // 10 s later (80 ticks of 125 ms) the hold is over and the Smart Maker quotes again by itself
  d.run(90);
  assert.equal(d.sim.state().anti_snipe.holding, false);
  assert.notEqual(chaseOf().phase, "paused");
  assert.ok(chaseOf().resting_px, "it quotes again");
  assert.doesNotMatch(JSON.stringify(d.sim.state().alerts), /refused/);
  assert.ok(d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 500, offset_ticks: 8 }).id, "a new quote is accepted again");
});

test("an exchange stop and a position survive the actions; a plain limit order of the person is canceled on every market, the leader's own included (BTC shock: scope all)", () => {
  const d = desk();
  // a position with an exchange stop on HYPE
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 2400 && !d.sim.state().positions.find((p) => p.coin === "HYPE"); i += 1) d.run(1);
  d.run(20);
  const position = d.sim.state().positions.find((p) => p.coin === "HYPE");
  assert.ok(position, "a position on HYPE");
  d.ok("/api/positions/stop", { coin: "HYPE", stop_pct: 5 });
  d.ok("/api/oneclick/arm", { on: true });
  const mid = d.sim.byCoin.get("HYPE").mid;
  const btcMid = d.sim.byCoin.get("BTC").mid;
  d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: mid * 0.97, usd: 50 });
  d.ok("/api/oneclick/order", { coin: "BTC", is_buy: true, px: btcMid * 0.97, usd: 50 });
  const resting = (coin) => d.sim.state().orders.filter((o) => o.coin === coin && !o.trigger_px).length;
  assert.equal(resting("HYPE"), 1);
  assert.equal(resting("BTC"), 1);
  const stops = d.sim.state().stops.length;
  assert.ok(stops > 0, "an exchange stop is armed");
  armed(d);
  d.run(6);
  d.jump("BTC", 1.003);
  d.run(2);
  assert.equal(d.read("/api/rules").log.length, 1);
  assert.equal(resting("HYPE"), 0, "the alt's plain limit order was canceled");
  assert.equal(resting("BTC"), 0, "the leader's own was canceled too: a BTC shock on Binance snipes the BTC makers first (scope all)");
  assert.equal(d.sim.state().stops.length, stops, "the exchange stop rests");
  assert.deepEqual(d.sim.state().positions.find((p) => p.coin === "HYPE")?.szi, position.szi, "the position is untouched");
});

test("the rule's checks in the sandbox follow the core's: leaders, limits and words", () => {
  const d = desk();
  assert.match(d.refused("/api/rules/save", { rule: { ...snipeRule(btcShock(), 15, 2), triggers: [{ kind: "reference_move", venue: "binance", coin: "BTC", bps: 0.5, window_ms: 2000, direction: "up" }] } }), /^a move is 1 to 2,000 bps$/);
  assert.match(d.refused("/api/rules/save", { rule: { ...snipeRule(btcShock(), 15, 2), triggers: [{ kind: "reference_move", venue: "binance", coin: "BTC", bps: 15, window_ms: 50, direction: "up" }] } }), /^a move is judged over 100 ms to 30 s$/);
  assert.match(d.refused("/api/rules/save", { rule: { ...snipeRule(btcShock(), 15, 2), triggers: [{ kind: "reference_move", venue: "kraken", coin: "BTC", bps: 15, window_ms: 2000, direction: "up" }] } }), /unknown variant "kraken"/);
  assert.match(d.refused("/api/rules/save", { rule: { ...snipeRule(btcShock(), 15, 2), actions: [{ kind: "pause_smart_maker", seconds: 0 }] } }), /^the Smart Maker is paused for 1 to 300 s$/);
  assert.match(d.refused("/api/rules/save", { rule: { ...snipeRule(btcShock(), 15, 2), actions: [{ kind: "cancel_makers", scope: "everything" }] } }), /unknown variant "everything"/);
  // a market the venues do not list cannot lead
  const hip3 = [...d.sim.byCoin.keys()].find((coin) => coin.includes(":"));
  assert.ok(hip3, "the sandbox lists a HIP-3 market");
  assert.match(d.refused("/api/rules/save", { rule: { ...snipeRule(btcShock(), 15, 2), triggers: [{ kind: "reference_move", venue: "binance", coin: hip3, bps: 15, window_ms: 2000, direction: "up" }] } }), /cannot lead a rule/);
  // at most three leading markets at once
  const lead = (coin) => ({ ...snipeRule(btcShock(), 15, 2), name: `lead ${coin}`, triggers: [{ kind: "reference_move", venue: "binance", coin, bps: 15, window_ms: 2000, direction: "up" }] });
  for (const coin of ["BTC", "ETH", "HYPE"]) d.ok("/api/rules/save", { rule: lead(coin) });
  const fourth = [...d.sim.byCoin.keys()].find((coin) => !coin.includes(":") && !["BTC", "ETH", "HYPE"].includes(coin) && /^[A-Z0-9]+$/.test(coin));
  assert.match(d.refused("/api/rules/save", { rule: lead(fourth) }), /at most 3 leading markets/);
  assert.equal(d.ok("/api/rules/save", { rule: { ...lead(fourth), enabled: false } }).rules.length, 4, "switched off it follows nothing");
});
