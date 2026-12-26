// The No-Code rule matrix's own logic: the table of triggers and actions, the check of a draft against
// the core's limits, the chips of the matrix and the words of its status columns. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTION_KINDS,
  ACTION_SPECS,
  DEFAULT_LIMITS,
  TRIGGER_KINDS,
  TRIGGER_SPECS,
  actionChip,
  actionTitle,
  buildAction,
  buildRule,
  buildTrigger,
  cooldownText,
  draftOf,
  firesText,
  newAction,
  newDraft,
  newTrigger,
  notionalText,
  parseKeywords,
  pauseNote,
  placesOrders,
  countsNotional,
  printsNote,
  statusTone,
  triggerChip,
  truthOf,
  usdShort,
} from "../src/rules.ts";
import { actionLines } from "../src/components/automation/words.ts";

const context = { limits: DEFAULT_LIMITS, newsAllowed: false, coins: ["BTC", "ETH", "HYPE"] };

const valid = (patch = {}) => ({ ...newDraft("BTC"), name: "Breakout", triggers: [{ kind: "price_above", values: { px: "70000" } }], ...patch });

test("every kind of the brief has its fields, and a fresh trigger or action holds the values its fields start with", () => {
  assert.deepEqual(TRIGGER_KINDS.slice().sort(), ["absorption", "funding_above", "funding_below", "magnet_near", "news", "obi_above", "obi_below", "pnl_above", "pnl_below", "position", "price_above", "price_below", "reference_move", "spread_below", "time_between", "vpin_above", "whale_print"]);
  assert.deepEqual(ACTION_KINDS.slice().sort(), ["alert", "cancel_makers", "cancel_orders", "close_position", "pause_rules", "pause_smart_maker", "smart_maker"]);
  for (const kind of TRIGGER_KINDS) {
    const draft = newTrigger(kind);
    assert.equal(draft.kind, kind);
    assert.deepEqual(Object.keys(draft.values).sort(), TRIGGER_SPECS[kind].fields.map((f) => f.key).sort(), kind);
  }
  for (const kind of ACTION_KINDS) assert.deepEqual(Object.keys(newAction(kind).values).sort(), ACTION_SPECS[kind].fields.map((f) => f.key).sort(), kind);
});

test("a trigger is checked against the ranges of the core's table", () => {
  const trigger = (kind, values) => buildTrigger({ kind, values }, true);
  assert.deepEqual(trigger("price_above", { px: "70000" }), { ok: true, value: { kind: "price_above", px: 70000 } });
  assert.match(trigger("price_above", { px: "0" }).error, /above 0/);
  assert.match(trigger("price_above", { px: "" }).error, /enter a number/);
  assert.match(trigger("price_below", { px: "abc" }).error, /not a number/);
  assert.deepEqual(trigger("obi_above", { value: "-1" }).value, { kind: "obi_above", value: -1 });
  assert.match(trigger("obi_above", { value: "1.2" }).error, /at most 1/);
  assert.match(trigger("obi_below", { value: "-1.01" }).error, /at least -1/);
  assert.deepEqual(trigger("vpin_above", { value: "0.6" }).value, { kind: "vpin_above", value: 0.6 });
  assert.match(trigger("vpin_above", { value: "-0.1" }).error, /at least 0/);
  assert.deepEqual(trigger("absorption", { side: "bid" }).value, { kind: "absorption", side: "bid" });
  assert.match(trigger("absorption", { side: "" }).error, /choose one/);
  assert.deepEqual(trigger("whale_print", { min_usd: "10000", side: "buy", intents: "open_long,flip,nonsense" }).value, { kind: "whale_print", min_usd: 10000, side: "buy", intents: ["open_long", "flip"] });
  assert.match(trigger("whale_print", { min_usd: "9999", side: "buy", intents: "" }).error, /at least 10000/);
  assert.deepEqual(trigger("magnet_near", { within_bps: "50", min_usd: "0", side: "shorts" }).value, { kind: "magnet_near", within_bps: 50, min_usd: 0, side: "shorts" });
  assert.match(trigger("magnet_near", { within_bps: "2501", min_usd: "0", side: "any" }).error, /at most 2500/);
  assert.match(trigger("magnet_near", { within_bps: "0.5", min_usd: "0", side: "any" }).error, /whole number/);
  assert.deepEqual(trigger("funding_above", { bps_per_hour: "-0.5" }).value, { kind: "funding_above", bps_per_hour: -0.5 });
  assert.match(trigger("spread_below", { bps: "0" }).error, /above 0/);
  assert.deepEqual(trigger("pnl_below", { usd: "-250" }).value, { kind: "pnl_below", usd: -250 });
  assert.deepEqual(trigger("position", { state: "flat" }).value, { kind: "position", state: "flat" });
  assert.deepEqual(trigger("time_between", { from: "22:00", to: "06:30" }).value, { kind: "time_between", from: "22:00", to: "06:30" });
  assert.match(trigger("time_between", { from: "24:00", to: "06:30" }).error, /HH:MM/);
  assert.match(trigger("time_between", { from: "9:00", to: "06:30" }).error, /HH:MM/);
  assert.match(trigger("time_between", { from: "08:00", to: "08:00" }).error, /two different times/);
});

test("the news trigger takes 1 to 8 keywords and a window of 5 to 600 s, and only when the desk has the reference feeds", () => {
  const news = (values, allowed = true) => buildTrigger({ kind: "news", values }, allowed);
  assert.deepEqual(news({ keywords: "ETF, sec, etf", window_s: "60" }).value, { kind: "news", keywords: ["ETF", "sec"], window_s: 60 }, "a repeated word counts once, in any case");
  assert.match(news({ keywords: " , ", window_s: "60" }).error, /at least one word/);
  assert.match(news({ keywords: "a,b,c,d,e,f,g,h,i", window_s: "60" }).error, /at most 8/);
  assert.match(news({ keywords: "etf", window_s: "4" }).error, /at least 5/);
  assert.match(news({ keywords: "etf", window_s: "601" }).error, /at most 600/);
  assert.match(news({ keywords: "etf", window_s: "60" }, false).error, /read-only market feeds/);
  assert.deepEqual(parseKeywords("a, b ,,A, c"), ["a", "b", "c"]);
});

test("an action is checked: sizes, offsets, shares and the length of an alert's text", () => {
  const action = (kind, values) => buildAction({ kind, values });
  assert.deepEqual(action("alert", { text: "" }).value, { kind: "alert" }, "an alert without text sends no text");
  assert.deepEqual(action("alert", { text: " look " }).value, { kind: "alert", text: "look" });
  assert.match(action("alert", { text: "x".repeat(121) }).error, /at most 120/);
  assert.deepEqual(action("smart_maker", { side: "sell", usd: "500", offset_ticks: "-2", stop_pct: "1.5", reduce_only: "yes" }).value, { kind: "smart_maker", side: "sell", usd: 500, offset_ticks: -2, stop_pct: 1.5, reduce_only: true });
  assert.deepEqual(action("smart_maker", { side: "buy", usd: "10", offset_ticks: "0", stop_pct: "", reduce_only: "no" }).value, { kind: "smart_maker", side: "buy", usd: 10, offset_ticks: 0, reduce_only: false }, "an empty stop is left out");
  assert.match(action("smart_maker", { side: "buy", usd: "9.99", offset_ticks: "0", stop_pct: "", reduce_only: "no" }).error, /at least 10/);
  assert.match(action("smart_maker", { side: "buy", usd: "100", offset_ticks: "21", stop_pct: "", reduce_only: "no" }).error, /at most 20/);
  assert.match(action("smart_maker", { side: "buy", usd: "100", offset_ticks: "-6", stop_pct: "", reduce_only: "no" }).error, /at least -5/);
  assert.match(action("smart_maker", { side: "buy", usd: "100", offset_ticks: "0", stop_pct: "0.05", reduce_only: "no" }).error, /at least 0.1/);
  assert.match(action("smart_maker", { side: "buy", usd: "100", offset_ticks: "0", stop_pct: "51", reduce_only: "no" }).error, /at most 50/);
  assert.deepEqual(action("close_position", { fraction: "0.5", maker: "no" }).value, { kind: "close_position", fraction: 0.5, maker: false });
  assert.match(action("close_position", { fraction: "0.001", maker: "yes" }).error, /at least 0.01/);
  assert.match(action("close_position", { fraction: "1.1", maker: "yes" }).error, /at most 1/);
  assert.deepEqual(action("cancel_orders", {}).value, { kind: "cancel_orders" });
  assert.deepEqual(action("pause_rules", {}).value, { kind: "pause_rules" });
});

test("a rule is checked as a whole: name, market, counts, cooldown, fires an hour and the cap an order action needs", () => {
  const built = buildRule(valid(), context);
  assert.equal(built.ok, true);
  assert.deepEqual(built.rule, {
    name: "Breakout",
    enabled: true,
    coin: "BTC",
    match: "all",
    triggers: [{ kind: "price_above", px: 70000 }],
    actions: [{ kind: "alert" }],
    cooldown_s: 60,
    max_fires_per_hour: 4,
    max_notional_usd: null,
    live: false,
  });
  const problems = (patch, ctx = context) => {
    const out = buildRule(valid(patch), ctx);
    assert.equal(out.ok, false);
    return out.problems.join(" | ");
  };
  assert.match(problems({ name: "  " }), /give the rule a name/);
  assert.match(problems({ name: "x".repeat(49) }), /at most 48/);
  assert.match(problems({ coin: "" }), /choose the market/);
  assert.match(problems({ coin: "DOGE" }), /DOGE is not listed/);
  assert.equal(buildRule(valid({ coin: "DOGE" }), { ...context, coins: [] }).ok, true, "markets not loaded yet: the core decides");
  assert.match(problems({ triggers: [] }), /Triggers: add at least one/);
  assert.match(problems({ actions: [] }), /Actions: add at least one/);
  assert.match(problems({ triggers: Array.from({ length: 7 }, () => ({ kind: "position", values: { state: "flat" } })) }), /Triggers: at most 6/);
  assert.match(problems({ actions: Array.from({ length: 5 }, () => newAction("alert")) }), /Actions: at most 4/);
  assert.match(problems({ cooldown: "86401" }), /Cooldown/);
  assert.match(problems({ cooldown: "-1" }), /Cooldown/);
  assert.match(problems({ cooldown: "1.5" }), /Cooldown/);
  assert.equal(buildRule(valid({ cooldown: "0" }), context).ok, true);
  assert.match(problems({ maxFires: "0" }), /Fires an hour/);
  assert.match(problems({ maxFires: "61" }), /Fires an hour/);
  assert.match(problems({ triggers: [{ kind: "price_above", values: { px: "" } }] }), /Trigger 1 \(Price above\): Price: enter a number/);
  assert.match(problems({ actions: [{ kind: "close_position", values: { fraction: "2", maker: "yes" } }] }), /Action 1 \(Close position\)/);
});

test("an order action needs a cap of $10 to $1,000,000 an hour; a rule with none sends no cap", () => {
  const order = { kind: "smart_maker", values: { side: "buy", usd: "100", offset_ticks: "0", stop_pct: "", reduce_only: "no" } };
  assert.equal(placesOrders([{ kind: "smart_maker" }]), true);
  assert.equal(placesOrders([{ kind: "close_position" }]), true);
  assert.equal(placesOrders([{ kind: "alert" }, { kind: "cancel_orders" }, { kind: "pause_rules" }]), false);
  assert.match(buildRule(valid({ actions: [order], maxNotional: "" }), context).problems.join(), /needs a cap/);
  assert.match(buildRule(valid({ actions: [order], maxNotional: "9" }), context).problems.join(), /\$10 to \$1,000,000/);
  assert.match(buildRule(valid({ actions: [order], maxNotional: "1000001" }), context).problems.join(), /\$10 to \$1,000,000/);
  const ok = buildRule(valid({ actions: [order], maxNotional: "1000", live: true }), context);
  assert.equal(ok.ok, true);
  assert.equal(ok.rule.max_notional_usd, 1000);
  assert.equal(ok.rule.live, true);
  // one fire that already sends more than the cap is refused, as the core refuses it
  assert.match(buildRule(valid({ actions: [order], maxNotional: "50" }), context).problems.join(), /One fire sends \$100, more than the cap of \$50/);
  // a close only reduces: the core counts nothing of it, so no cap is asked and none is sent
  assert.equal(countsNotional([{ kind: "close_position" }]), false);
  const close = { kind: "close_position", values: { fraction: "1", maker: "no" } };
  for (const maxNotional of ["", "10000"]) assert.equal(buildRule(valid({ actions: [close], maxNotional }), context).rule.max_notional_usd, null);
  // a cap typed for a rule that sends no order is not sent
  assert.equal(buildRule(valid({ maxNotional: "5000" }), context).rule.max_notional_usd, null);
});

test("a news trigger in a rule is refused without the reference feeds, and accepted with them", () => {
  const draft = valid({ triggers: [{ kind: "news", values: { keywords: "etf", window_s: "60" } }] });
  assert.match(buildRule(draft, context).problems.join(), /read-only market feeds/);
  assert.equal(buildRule(draft, { ...context, newsAllowed: true }).ok, true);
});

test("a rule the core sent becomes a draft and comes back the same", () => {
  const rule = {
    id: "r3",
    name: "Whale at the zone",
    enabled: false,
    coin: "ETH",
    match: "any",
    triggers: [
      { kind: "whale_print", min_usd: 250000, side: "buy", intents: ["open_long", "add_long"] },
      { kind: "magnet_near", within_bps: 40, min_usd: 500000, side: "longs" },
      { kind: "time_between", from: "22:00", to: "06:00" },
    ],
    actions: [
      { kind: "alert", text: "whale" },
      { kind: "smart_maker", side: "sell", usd: 750, offset_ticks: 1, stop_pct: 2, reduce_only: false },
      { kind: "close_position", fraction: 0.25, maker: true },
    ],
    cooldown_s: 300,
    max_fires_per_hour: 6,
    max_notional_usd: 5000,
    live: true,
  };
  const draft = draftOf(rule);
  assert.equal(draft.id, "r3");
  assert.equal(draft.maxNotional, "5000");
  assert.equal(draft.triggers[0].values.intents, "open_long,add_long");
  assert.equal(draft.actions[1].values.reduce_only, "no");
  assert.equal(draft.actions[2].values.maker, "yes");
  const back = buildRule(draft, { ...context, coins: ["ETH"] });
  assert.equal(back.ok, true);
  assert.deepEqual(back.rule, rule);
});

test("a stop and a text left empty come from the core as null: the rule is said without them and is edited as it was", () => {
  const maker = { kind: "smart_maker", side: "buy", usd: 12, offset_ticks: 0, stop_pct: null, reduce_only: false };
  const alert = { kind: "alert", text: null };
  for (const said of [actionChip(maker), actionTitle(maker), ...actionLines(maker), actionChip(alert), actionTitle(alert), ...actionLines(alert)]) assert.doesNotMatch(said, /null|stop on exchange|exchange stop/);
  assert.match(actionTitle({ ...maker, stop_pct: 1.5 }), /exchange stop 1\.5%/);
  assert.equal(actionLines({ ...maker, stop_pct: 1.5 }).length, 2);
  const rule = { id: "r1", name: "opens", enabled: true, coin: "ETH", match: "all", triggers: [{ kind: "price_above", px: 1540 }], actions: [maker, alert], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: 15, live: true };
  assert.equal(draftOf(rule).actions[0].values.stop_pct, "");
  assert.equal(buildRule(draftOf(rule), { ...context, coins: ["ETH"] }).ok, true);
});

test("chips: the matrix reads a trigger and an action in a few characters", () => {
  assert.equal(triggerChip({ kind: "vpin_above", value: 0.6 }), "VPIN >= 0.6");
  assert.equal(triggerChip({ kind: "whale_print", min_usd: 250000, side: "buy", intents: [] }), "Whale buy >= $250k");
  assert.equal(triggerChip({ kind: "whale_print", min_usd: 1500000, side: "any", intents: ["flip"] }), "Whale >= $1.5M");
  assert.equal(triggerChip({ kind: "price_above", px: 70000 }), "Price > 70000");
  assert.equal(triggerChip({ kind: "price_below", px: 0.000123 }), "Price < 0.000123");
  assert.equal(triggerChip({ kind: "obi_below", value: -0.35 }), "OBI < -0.35");
  assert.equal(triggerChip({ kind: "absorption", side: "ask" }), "Absorption ask");
  assert.equal(triggerChip({ kind: "absorption", side: "any" }), "Absorption");
  assert.equal(triggerChip({ kind: "magnet_near", within_bps: 50, min_usd: 1_000_000, side: "shorts" }), "Zone shorts <= 50 bps >= $1M");
  assert.equal(triggerChip({ kind: "magnet_near", within_bps: 25, min_usd: 0, side: "any" }), "Zone <= 25 bps");
  assert.equal(triggerChip({ kind: "funding_above", bps_per_hour: 0.5 }), "Funding > 0.5 bps/h");
  assert.equal(triggerChip({ kind: "spread_below", bps: 2 }), "Spread < 2 bps");
  assert.equal(triggerChip({ kind: "pnl_above", usd: 50 }), "P&L > $50");
  assert.equal(triggerChip({ kind: "pnl_below", usd: -250 }), "P&L < -$250");
  assert.equal(triggerChip({ kind: "position", state: "flat" }), "Position flat");
  assert.equal(triggerChip({ kind: "time_between", from: "22:00", to: "06:00" }), "22:00-06:00 UTC");
  assert.equal(triggerChip({ kind: "news", keywords: ["etf", "sec"], window_s: 60 }), "News: etf, sec");
  assert.equal(actionChip({ kind: "alert" }), "Alert");
  assert.equal(actionChip({ kind: "alert", text: "go" }), "Alert: go");
  assert.equal(actionChip({ kind: "smart_maker", side: "buy", usd: 500, offset_ticks: 0, reduce_only: false }), "Maker buy $500");
  assert.equal(actionChip({ kind: "smart_maker", side: "sell", usd: 2500, offset_ticks: 0, reduce_only: true }), "Maker sell $2.5k RO");
  assert.equal(actionChip({ kind: "close_position", fraction: 0.5, maker: true }), "Close 50% maker");
  assert.equal(actionChip({ kind: "close_position", fraction: 1, maker: false }), "Close 100% market");
  assert.equal(actionChip({ kind: "cancel_orders" }), "Cancel orders");
  assert.equal(actionChip({ kind: "pause_rules" }), "Pause rules");
  assert.equal(usdShort(999), "$999");
  assert.equal(usdShort(12345), "$12.35k");
});

test("a whale trigger takes only what X-Ray shows, and says why", () => {
  const whale = (min_usd) => ({ kind: "whale_print", values: { min_usd, side: "any", intents: "" } });
  const prints = { on: true, from: 100_000, watched: false, perp: true };
  const problems = (trigger, seen) => {
    const out = buildRule(valid({ triggers: [trigger] }), { ...context, prints: seen });
    return out.ok ? "" : out.problems.join(" | ");
  };
  assert.match(problems(whale("20000"), prints), /Trigger 1 \(Whale trade\): X-Ray keeps trades from \$100k, a smaller one is never seen: ask for \$100k or more/);
  assert.equal(problems(whale("100000"), prints), "");
  assert.equal(problems(whale("20000"), { ...prints, watched: true }), "", "a watched wallet's trades are kept under it too");
  assert.equal(problems(whale("20000"), undefined), "", "not heard yet: the core decides");
  assert.match(problems(whale("250000"), { ...prints, perp: false }), /X-Ray reads perpetuals only/);
  assert.match(problems({ kind: "magnet_near", values: { within_bps: "50", min_usd: "0", side: "any" } }, { ...prints, perp: false }), /X-Ray reads perpetuals only/);
  assert.match(printsNote(prints), /^KERF sees trades from \$100k here/);
  assert.match(printsNote({ ...prints, watched: true }), /Smaller ones only of the wallets you watch/);
  assert.match(printsNote({ ...prints, on: false }), /^X-Ray is off: this rule never fires until it is on/);
});

test("the status columns: truth, tone, fires, notional, cooldown and the pause note", () => {
  assert.equal(truthOf(true), "true");
  assert.equal(truthOf(false), "false");
  assert.equal(truthOf(null), "nodata");
  assert.equal(truthOf(undefined), "nodata");
  assert.equal(statusTone("armed"), "lit");
  for (const waiting of ["cooling", "capped", "paused"]) assert.equal(statusTone(waiting), "wait");
  for (const quiet of ["off", "no_data"]) assert.equal(statusTone(quiet), "dim");
  assert.equal(firesText({ state: { fires_hour: 3 }, max_fires_per_hour: 4 }), "3 / 4");
  assert.equal(notionalText({ state: { notional_hour: 450 }, max_notional_usd: 1000, actions: [{ kind: "smart_maker" }] }), "$450 / $1k");
  assert.equal(notionalText({ state: { notional_hour: 0 }, max_notional_usd: null, actions: [{ kind: "alert" }] }), "no orders");
  assert.equal(notionalText({ state: { notional_hour: 0 }, max_notional_usd: 10000, actions: [{ kind: "close_position" }] }), "only closes");
  assert.equal(cooldownText(0), "none");
  assert.equal(cooldownText(60), "60 s");
  assert.equal(cooldownText(300), "5 min");
  assert.equal(cooldownText(7200), "2 h");
  assert.equal(pauseNote({ paused: false, paused_reason: null }), "");
  assert.equal(pauseNote({ paused: true, paused_reason: null }), "All rules are paused");
  assert.equal(pauseNote({ paused: true, paused_reason: "FLATTEN ALL" }), "All rules are paused: FLATTEN ALL");
});
