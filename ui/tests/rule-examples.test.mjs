// The four ready rules of the empty Rules page: each opens the editor with a rule the core takes as it is, made of the triggers and actions it already has.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RULE_EXAMPLES, botsHolding, exampleDraft, followMarket, ownMarket, roundAbove } from "../src/ruleExamples.ts";
import { DEFAULT_LIMITS, actionWords, buildRule, triggerWords } from "../src/rules.ts";

const context = { limits: DEFAULT_LIMITS, newsAllowed: false, coins: ["BTC", "ETH", "SOL"] };
const ruleOf = (id) => {
  const built = buildRule(exampleDraft(id, { coin: "BTC", price: 59_940, position: "ETH" }), context);
  assert.equal(built.ok, true, `${id}: ${built.ok ? "" : built.problems.join("; ")}`);
  return built.rule;
};

test("each example is a whole rule: nothing is left to type, and Live is off", () => {
  assert.deepEqual(RULE_EXAMPLES.map((example) => example.id), ["price", "loss", "jump", "whale"]);
  for (const { id } of RULE_EXAMPLES) {
    const rule = ruleOf(id);
    assert.equal(rule.live, false, `${id}: Live is the person's own press`);
    assert.equal(rule.enabled, true);
  }
});

test("what a card says is what its rule does", () => {
  const price = ruleOf("price");
  assert.deepEqual(price.triggers, [{ kind: "price_above", px: 60_000 }]);
  assert.equal(price.actions[0].kind, "alert");
  const loss = ruleOf("loss");
  assert.equal(loss.coin, "ETH", "the market of the position");
  assert.deepEqual(loss.triggers, [{ kind: "pnl_below", usd: -50 }]);
  assert.deepEqual(loss.actions, [{ kind: "close_position", fraction: 1, maker: false }]);
  const jump = ruleOf("jump");
  assert.deepEqual(jump.triggers, [{ kind: "reference_move", venue: "binance", coin: "BTC", bps: 30, window_ms: 1000, direction: "either" }]);
  assert.deepEqual(jump.actions, [{ kind: "cancel_makers", scope: "alts" }]);
  const whale = ruleOf("whale");
  assert.deepEqual(whale.triggers, [{ kind: "whale_print", min_usd: 1_000_000, side: "buy", intents: [] }]);
  assert.equal(whale.actions[0].kind, "alert");
});

test("a rule that only closes asks for no cap", () => {
  assert.equal(ruleOf("loss").max_notional_usd, null);
});

test("My position is the person's own: a market where a bot of this desk holds one is the bot's; with none of their own, the market on the screen", () => {
  const bot = (name, mode, markets) => ({ name, mode, state: { markets: markets.map(([coin, position]) => ({ coin, position })) } });
  const bots = [bot("grid-eth", "paper", [["ETH", "0.5"]]), bot("flat", "paper", [["SOL", "0"]]), bot("real", "live", [["BTC", "1"]]), { name: "new", mode: "paper", state: null }];
  assert.deepEqual([...botsHolding(bots, false)], [["ETH", "grid-eth"]]);
  assert.deepEqual([...botsHolding(bots, true)], [["BTC", "real"]]);
  const held = botsHolding(bots, false);
  const at = (coin, szi, notional) => ({ coin, szi, notional });
  assert.equal(ownMarket([at("ETH", "0.5", 9_000), at("SOL", "3", 400), at("BTC", "0.01", 600)], held, "HYPE"), "BTC", "the largest of the person's own");
  assert.equal(ownMarket([at("ETH", "0.5", 9_000)], held, "HYPE"), "HYPE", "only the bot's: the market on the screen");
  assert.equal(ownMarket([at("SOL", "0", 0)], held, "HYPE"), "HYPE");
});

test("the price of the first example is the next round one; with no price the field is empty", () => {
  assert.equal(roundAbove(59_940), "60000");
  assert.equal(roundAbove(60_000), "60500", "a price that is there already would fire at once");
  assert.equal(roundAbove(3.14), "3.16");
  assert.equal(roundAbove(0.0001234), "0.000124");
  for (const none of [null, undefined, 0, NaN, -1]) assert.equal(roundAbove(none), "");
});

test("an example is for the market on the screen, at a price near its own, and follows the market until the person types over it", () => {
  const eth = { coin: "ETH", price: 1_621, position: "ETH" };
  assert.deepEqual(RULE_EXAMPLES.map((example) => example.when("ETH")), ["ETH goes above a price", "My position loses $50", "BTC jumps 0.3% on Binance in a second", "A whale buys $1M or more of ETH"]);
  const price = exampleDraft("price", eth);
  assert.deepEqual([price.coin, price.name, price.triggers[0].values.px, price.actions[0].values.text], ["ETH", "ETH above a price", "1630", "ETH is above the price"]);
  const whale = exampleDraft("whale", eth);
  assert.deepEqual([whale.coin, whale.name, whale.actions[0].values.text], ["ETH", "Whale buys ETH", "A whale bought ETH"]);
  assert.equal(exampleDraft("jump", eth).coin, "BTC", "the leader on Binance");

  const moved = followMarket(price, { coin: "ETH", px: "1630" }, "BTC", 60_243);
  assert.deepEqual([moved.draft.coin, moved.draft.name, moved.draft.triggers[0].values.px, moved.draft.actions[0].values.text], ["BTC", "BTC above a price", "60500", "BTC is above the price"]);
  assert.deepEqual(moved.written, { coin: "BTC", px: "60500" });
  // what the person typed stays
  const own = { ...price, name: "My level", triggers: [{ ...price.triggers[0], values: { px: "1700" } }], actions: [{ ...price.actions[0], values: { text: "look" } }] };
  const kept = followMarket(own, { coin: "ETH", px: "1630" }, "BTC", 60_243).draft;
  assert.deepEqual([kept.coin, kept.name, kept.triggers[0].values.px, kept.actions[0].values.text], ["BTC", "My level", "1700", "look"]);
});

test("the list of rules says a trigger and an action in ordinary words", () => {
  assert.equal(triggerWords({ kind: "price_above", px: 60_000 }), "Price above 60,000");
  assert.equal(triggerWords({ kind: "pnl_below", usd: -50 }), "My position loses $50");
  assert.equal(triggerWords({ kind: "whale_print", min_usd: 1_000_000, side: "buy", intents: [] }), "A whale buys $1M or more");
  assert.equal(triggerWords({ kind: "reference_move", venue: "binance", coin: "BTC", bps: 30, window_ms: 1000, direction: "either" }), "BTC jumps 0.3% on Binance in 1 s");
  assert.equal(triggerWords({ kind: "obi_above", value: 0.3 }), "Book balance above 0.3");
  assert.equal(triggerWords({ kind: "vpin_above", value: 0.6 }), "One-sided flow, 0.6 or more");
  assert.equal(actionWords({ kind: "cancel_makers", scope: "alts" }), "Pull my limit orders on other coins");
  assert.equal(actionWords({ kind: "close_position", fraction: 1, maker: false }), "Close the position at market");
  assert.equal(actionWords({ kind: "smart_maker", side: "buy", usd: 100, offset_ticks: 0, reduce_only: false }), "Buy $100 with the Smart Maker");
});
