// ON-EXCHANGE / LOCAL: which badge an order row, an entry and each kind of task gets. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chartLabel, placementOfEntry, placementOfOrder, placementOfTask, placementTitle, taskOwners, withTaskOwners } from "../src/placement.ts";

const order = (owner, extra = {}) => ({ owner, ...extra });

test("an order row: the exchange stops and the resting limit orders are ON-EXCHANGE, what KERF keeps re-quoting is LOCAL", () => {
  const sl = placementOfOrder(order("stop#4", { tpsl: "sl", trigger_px: "63000" }));
  assert.deepEqual([sl.placement, sl.label, sl.short, sl.chart], ["exchange", "On-exchange", "Exch", "EX"]);
  assert.match(sl.reason, /stop-loss/);
  assert.match(placementOfOrder(order("stop#4", { tpsl: "tp", trigger_px: "70000" })).reason, /take-profit/);
  // a rung of a ladder's take-profit and an entry's exchange trigger carry a trigger price too
  assert.equal(placementOfOrder(order("entry#2", { trigger_px: "65000" })).placement, "exchange");
  for (const owner of ["manual", "ladder#3", "iceberg#1", "earlier#9"]) assert.equal(placementOfOrder(order(owner)).placement, "exchange", owner);
  for (const owner of ["chase#7", "split#2", "twap#5", "pair#1", "engine#3", "reverse#2", "entry#2"]) assert.equal(placementOfOrder(order(owner)).placement, "local", owner);
  assert.equal(placementOfOrder(order("something-new#1")), null, "an owner it does not know gets no badge rather than a guess");
});

// L-11: a real desk writes the owner of every task's order as "engine#<number>"; the task is in the state's list of its kind
test("an order KERF writes as engine#5 is its task's: a ladder's level rests on the exchange, a Smart Maker's order is KERF's", () => {
  const state = {
    chases: [{ id: 7 }],
    routers: [{ id: 2 }],
    twaps: [{ id: 4 }],
    ladders: [{ id: 5 }],
    entries: [{ id: 8 }],
    icebergs: [{ id: 9 }],
    pairs: [{ id: 11 }],
    reverses: [{ id: 12 }],
    orders: [order("engine#5", { oid: 1 }), order("engine#7", { oid: 2 }), order("manual", { oid: 3 }), order("engine#99", { oid: 4 }), order("stop#5", { oid: 5, tpsl: "sl" })],
  };
  const named = taskOwners(state);
  assert.deepEqual(
    ["engine#5", "engine#7", "engine#2", "engine#4", "engine#8", "engine#9", "engine#11", "engine#12", "engine#99", "manual", "stop#5", "earlier#5", "bot#5", "ladder#5"].map(named),
    ["ladder#5", "chase#7", "split#2", "twap#4", "entry#8", "iceberg#9", "pair#11", "reverse#12", "engine#99", "manual", "stop#5", "earlier#5", "bot#5", "ladder#5"],
  );
  const seen = withTaskOwners(state);
  assert.deepEqual(seen.orders.map((o) => o.owner), ["ladder#5", "chase#7", "manual", "engine#99", "stop#5"]);
  assert.equal(seen.orders[2], state.orders[2], "an order whose owner does not change is the same object");
  assert.equal(seen.ladders, state.ladders);
  // the ladder's level: on the exchange, in a ladder's words and not a pair's
  const level = placementOfOrder(seen.orders[0]);
  assert.deepEqual([level.placement, level.chart, level.reason], ["exchange", "EX", "A level of a scaled ladder: a resting limit order on Hyperliquid."]);
  assert.match(placementOfOrder(seen.orders[1]).reason, /^Smart Maker re-quotes the order/);
  // a number in no list: KERF works it, which tool is not said; never a pair's words
  const unknown = placementOfOrder(seen.orders[3]);
  assert.deepEqual([unknown.placement, unknown.reason], ["local", "An order one of KERF's tasks works: the task moves it and cancels it."]);
  // nothing to name: the state itself comes back
  const plain = { ladders: [{ id: 5 }], orders: [order("manual"), order("ladder#5")] };
  assert.equal(withTaskOwners(plain), plain);
  assert.equal(withTaskOwners({ orders: [order("engine#1")] }).orders[0].owner, "engine#1", "an older core that sends no lists");
});

test("a task: the ladder rests on the exchange, every engine that acts on a timer or a book is KERF's", () => {
  assert.equal(placementOfTask("ladder").placement, "exchange");
  assert.equal(placementOfTask("stop").placement, "exchange");
  for (const kind of ["maker", "split", "twap", "iceberg", "protector", "pair", "reverse", "alert", "guard-stop", "strategy", "rule"]) assert.equal(placementOfTask(kind).placement, "local", kind);
  assert.match(placementOfTask("iceberg").reason, /slice on the book now rests on Hyperliquid, the refills are KERF's/);
  assert.match(placementOfTask("protector").reason, /The stop itself stays on Hyperliquid/);
});

test("a Breakout entry: the exchange trigger once it is acknowledged, a local trigger otherwise", () => {
  assert.equal(placementOfEntry({ trigger_mode: "exchange", on_exchange: true }).placement, "exchange");
  assert.equal(placementOfEntry({ trigger_mode: "exchange" }).placement, "exchange", "an older core that does not say it is acknowledged");
  const waiting = placementOfEntry({ trigger_mode: "exchange", on_exchange: false });
  assert.equal(waiting.placement, "local");
  assert.match(waiting.reason, /not acknowledged yet/);
  assert.equal(placementOfEntry({ trigger_mode: "local" }).placement, "local");
  assert.equal(placementOfEntry({}).placement, "local", "an older core's triggers are all local");
});

test("the tooltip says where it lives, and in paper mode that nothing is sent", () => {
  const live = placementTitle(placementOfTask("maker"), false);
  assert.match(live, /^Local: Smart Maker re-quotes the order/);
  assert.match(live, /Lives in KERF: it stops when KERF closes\.$/);
  const paper = placementTitle(placementOfTask("ladder"), true);
  assert.match(paper, /^On-exchange: /);
  assert.match(paper, /keeps working if KERF closes/);
  assert.match(paper, /paper: nothing is sent to the exchange, this is where it would live on a live desk$/);
});

test("a chart level's label takes a short suffix, and none when its place is not known", () => {
  assert.equal(chartLabel("SL", "exchange"), "SL · EX");
  assert.equal(chartLabel("BE TRIG", "local"), "BE TRIG · LOC");
  assert.equal(chartLabel("ENTRY LONG", undefined), "ENTRY LONG");
});

test("the chart's level lines carry where their order lives: stops and 1-click orders on the exchange, a Smart Maker's order and the protector's levels in KERF", async () => {
  const { chartLevels } = await import("../src/chart.ts");
  const long = { coin: "BTC", szi: "1", entry_px: 60000 };
  const base = { coin: "BTC", is_buy: true, sz: "0.1", orig_sz: "0.1", reduce_only: false, t_ms: 1 };
  const orders = [
    { ...base, oid: 1, owner: "stop#4", px: "50000", trigger_px: "58000", tpsl: "sl", is_buy: false, movable: true },
    { ...base, oid: 2, owner: "manual", px: "59000", movable: true },
    { ...base, oid: 3, owner: "chase#9", px: "59500" },
    { ...base, oid: 4, owner: "chase#9", px: "59600", sz: "0.2" },
    { ...base, oid: 5, owner: "manual", px: "59600" },
  ];
  const protector = { coin: "BTC", mode: "auto_be", badge: "BE ARMED", finished_ms: null, trigger_px: 61000, breakeven_px: 60100, config: { mode: "auto_be" } };
  const levels = chartLevels("BTC", orders, [long], [protector]);
  const at = (px) => levels.find((l) => l.px === px);
  assert.equal(at(58000).placement, "exchange", "the exchange stop");
  assert.equal(at(59000).placement, "exchange", "a 1-click order");
  assert.equal(at(59500).placement, "local", "a Smart Maker's order");
  assert.equal(at(59600).placement, undefined, "orders of two places at one price: none is claimed");
  assert.equal(at(61000).placement, "local", "the level an Auto-BE waits for");
  assert.equal(at(60100).placement, "local", "the breakeven stop it will set");
  assert.equal(at(60000).placement, undefined, "the position's entry is not an order");
});

test("an order of a bot connected to the desk is the bot's, not one the person placed", () => {
  const bot = placementOfOrder(order("bot#3"));
  assert.equal(bot.placement, "exchange");
  assert.match(bot.reason, /bot connected to the desk/);
  assert.doesNotMatch(bot.reason, /you placed/);
});
