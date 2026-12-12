import assert from "node:assert/strict";
import { test } from "node:test";
import { MODES, PROPOSE_SEMANTICS, STRATEGY_SEMANTICS, emptyStrategyForm, formProblems, modeBadge, modeMeaning, modePatch, positionText, proposeWarning, runningCount, sortStrategies, startBody, startWarning, statusTone, strategiesChip, strategyProblem } from "../src/scriptStrategy.ts";

const valid = (over = {}) => ({ ...emptyStrategyForm("EMA cross", "HYPE", "5m"), maxNotional: "500", maxTrades: "6", kill: "25", ...over });
const view = (over = {}) => ({ id: 1, name: "EMA cross", coin: "HYPE", interval: "5m", status: "running", ...over });

test("a strategy cannot be started until all three limits are given and valid", () => {
  const empty = emptyStrategyForm("EMA cross", "HYPE", "5m");
  assert.equal(strategyProblem(empty), "max_notional_usd is $10 to $1000000", "the first missing limit is named");
  assert.equal(startBody(empty, "src", {}), null);
  assert.equal(strategyProblem(valid()), null);
  assert.notEqual(startBody(valid(), "src", {}), null);
  // each limit on its own
  assert.equal(strategyProblem(valid({ maxNotional: "" })), "max_notional_usd is $10 to $1000000");
  assert.equal(strategyProblem(valid({ maxNotional: "9.99" })), "max_notional_usd is $10 to $1000000");
  assert.equal(strategyProblem(valid({ maxNotional: "1000001" })), "max_notional_usd is $10 to $1000000");
  assert.equal(strategyProblem(valid({ maxTrades: "" })), "max_trades_per_hour is 1 to 60");
  assert.equal(strategyProblem(valid({ maxTrades: "0" })), "max_trades_per_hour is 1 to 60");
  assert.equal(strategyProblem(valid({ maxTrades: "61" })), "max_trades_per_hour is 1 to 60");
  assert.equal(strategyProblem(valid({ maxTrades: "2.5" })), "max_trades_per_hour is 1 to 60");
  assert.equal(strategyProblem(valid({ kill: "" })), "kill_on_drawdown_usd is a loss above $0");
  assert.equal(strategyProblem(valid({ kill: "0" })), "kill_on_drawdown_usd is a loss above $0");
  assert.equal(strategyProblem(valid({ kill: "-5" })), "kill_on_drawdown_usd is a loss above $0");
  assert.equal(strategyProblem(valid({ maxNotional: "10", maxTrades: "1", kill: "0.01" })), null, "the edges are fine");
  assert.equal(strategyProblem(valid({ maxNotional: "1000000", maxTrades: "60" })), null);
});

test("the name, the market and the order size are checked as the core checks them", () => {
  assert.equal(strategyProblem(valid({ name: "  " })), "a strategy needs a name");
  assert.equal(strategyProblem(valid({ coin: "" })), "pick a market");
  assert.equal(strategyProblem(valid({ orderUsd: "9" })), "order_usd is $10 to the strategy's max_notional_usd");
  assert.equal(strategyProblem(valid({ orderUsd: "501" })), "order_usd is $10 to the strategy's max_notional_usd", "more than the most it may hold");
  assert.equal(strategyProblem(valid({ orderUsd: "500" })), null);
  assert.equal(strategyProblem(valid({ orderUsd: "" })), null, "empty: the script's own");
  const problems = formProblems(valid({ maxTrades: "0", name: "" }));
  assert.equal(problems.maxTrades, "max_trades_per_hour is 1 to 60");
  assert.equal(problems.name, "a strategy needs a name");
  assert.equal(problems.kill, null);
});

test("one strategy to a market and four at most", () => {
  assert.equal(strategyProblem(valid(), [view({ coin: "HYPE" })]), "a strategy already trades this market");
  assert.equal(strategyProblem(valid(), [view({ coin: "HYPE", status: "stopped" })]), null, "one that ended does not hold the market");
  const four = ["BTC", "ETH", "SOL", "XRP"].map((coin, i) => view({ id: i + 1, coin }));
  assert.equal(strategyProblem(valid(), four), "at most 4 strategies run at once");
  assert.equal(strategyProblem(valid(), four.slice(1)), null);
});

test("the request carries the limits, the modes, the inputs and only the order size that was typed", () => {
  const body = startBody(valid({ name: "  EMA cross  ", entry: "ioc", exit: "flatten", orderUsd: "120" }), "plot_line(\"a\", close)", { fast: 8 });
  assert.deepEqual(body, {
    name: "EMA cross",
    source: 'plot_line("a", close)',
    coin: "HYPE",
    interval: "5m",
    inputs: { fast: 8 },
    limits: { max_notional_usd: 500, max_trades_per_hour: 6, kill_on_drawdown_usd: 25 },
    entry: "ioc",
    exit: "flatten",
    order_usd: 120,
  });
  const plain = startBody(valid(), "s", {});
  assert.equal("inputs" in plain, false);
  assert.equal("order_usd" in plain, false);
  assert.deepEqual([plain.entry, plain.exit], ["smart_maker", "chase_close"]);
});

test("the chip counts the strategies that run, and is amber when the desk is LIVE", () => {
  assert.equal(strategiesChip([], false), null);
  assert.equal(strategiesChip(null, false), null);
  assert.equal(strategiesChip([view({ status: "stopped" }), view({ id: 2, status: "killed" })], false), null);
  const one = strategiesChip([view()], false);
  assert.deepEqual([one.label, one.tone], ["1 STRATEGY", "paper"]);
  const two = strategiesChip([view(), view({ id: 2, coin: "ETH", name: "Reversion" }), view({ id: 3, status: "failed" })], true);
  assert.deepEqual([two.label, two.tone], ["2 STRATEGIES", "live"]);
  assert.match(two.title, /EMA cross on HYPE, Reversion on ETH/);
  assert.match(two.title, /LIVE: these place real orders/);
  assert.match(two.title, /SCRIPTS tab/);
  assert.equal(runningCount([view(), view({ id: 2, status: "stopped" })]), 1);
  assert.equal(runningCount(null), 0);
});

test("the list shows what runs first and the newest first; the words for a status and a position", () => {
  const list = [view({ id: 1, status: "stopped" }), view({ id: 2 }), view({ id: 3, status: "killed" }), view({ id: 4 })];
  assert.deepEqual(sortStrategies(list).map((s) => s.id), [4, 2, 3, 1]);
  assert.deepEqual(list.map((s) => s.id), [1, 2, 3, 4], "the list that was given is not changed");
  assert.deepEqual(["running", "stopped", "killed", "failed"].map(statusTone), ["run", "end", "bad", "bad"]);
  assert.equal(positionText(0), "flat");
  assert.equal(positionText(0.5), "long 0.5");
  assert.equal(positionText(-2), "short 2");
  assert.equal(positionText(NaN), "flat");
});

test("the confirmation says that a LIVE desk places real orders", () => {
  assert.match(startWarning(true), /LIVE: this strategy places real orders/);
  assert.match(startWarning(false), /PAPER mode/);
  assert.doesNotMatch(startWarning(false), /places real orders with/);
});

test("a strategy is started to trade unless the form says Propose, and a body that trades is what it always was", () => {
  const form = emptyStrategyForm("EMA cross", "HYPE", "5m");
  assert.equal(form.mode, "trade");
  assert.deepEqual(MODES.map((m) => m.value), ["trade", "propose"]);
  // the body of a strategy that trades has no `mode` at all: a core of 1.2.2 reads it as it always did
  const trade = startBody(valid(), "s", {});
  assert.equal("mode" in trade, false);
  assert.equal("mode" in startBody(valid({ entry: "ioc", exit: "flatten" }), "s", {}), false);
  // Propose takes the entry and exit a proposal can be, at once
  assert.deepEqual(modePatch("propose"), { mode: "propose", entry: "smart_maker", exit: "chase_close" });
  assert.deepEqual(modePatch("trade"), { mode: "trade" });
  const propose = startBody(valid({ ...modePatch("propose") }), "s", {});
  assert.equal(propose.mode, "propose");
  assert.deepEqual([propose.entry, propose.exit], ["smart_maker", "chase_close"]);
});

test("Propose mode cannot be started with an entry or an exit a proposal cannot be, and says why", () => {
  assert.equal(strategyProblem(valid({ mode: "propose" })), null);
  for (const bad of [{ entry: "ioc" }, { entry: "scaled" }, { exit: "flatten" }]) {
    const form = valid({ mode: "propose", ...bad });
    assert.match(strategyProblem(form), /^Propose mode needs a Smart Maker entry and a Chase Close exit/);
    assert.equal(formProblems(form).mode, strategyProblem(form));
    assert.equal(startBody(form, "s", {}), null);
    // the same choices are fine in Trade mode
    assert.equal(strategyProblem(valid({ mode: "trade", ...bad })), null);
  }
});

test("the mode is said in one line, on the card and in the dialog's list of what the strategy does", () => {
  assert.match(modeMeaning("trade"), /^Places its own orders/);
  assert.match(modeMeaning("propose"), /^Asks, does not place\. Each order it would place waits in PROPOSALS until you confirm it\.$/);
  assert.equal(modeBadge("propose").label, "PROPOSES");
  assert.equal(modeBadge("trade").label, "TRADES");
  assert.equal(modeBadge(undefined).label, "TRADES", "a core of 1.2.2 sends no mode: its strategies all trade");
  assert.match(modeBadge("propose").title, /places nothing/i);
  assert.ok(PROPOSE_SEMANTICS.some((line) => /never places an order/.test(line)));
  assert.ok(PROPOSE_SEMANTICS.some((line) => /take-profit/.test(line)));
  assert.ok(STRATEGY_SEMANTICS.every((line) => !/proposal/i.test(line)), "the words of a strategy that trades are not changed");
  assert.match(proposeWarning(true), /LIVE: nothing is placed until you confirm each proposal/);
  assert.match(proposeWarning(false), /Auto-confirm in PAPER/);
  // no long dash in what a user reads
  for (const text of [...PROPOSE_SEMANTICS, modeMeaning("propose"), proposeWarning(true), proposeWarning(false), modeBadge("propose").title]) assert.doesNotMatch(text, /\u2014/);
});

test("on a LIVE desk the chip warns only for the strategies that place orders", () => {
  const proposing = view({ mode: "propose" });
  const trading = view({ id: 2, coin: "ETH", name: "Reversion", mode: "trade" });
  const old = view({ id: 3, coin: "SOL", name: "Old", mode: undefined });
  // only strategies that propose: nothing is placed, so it is not the LIVE warning
  const only = strategiesChip([proposing], true);
  assert.equal(only.tone, "paper");
  assert.match(only.title, /They only propose: nothing is placed until you confirm/);
  assert.doesNotMatch(only.title, /place real orders/);
  // a mix says which is which and keeps the warning
  const mixed = strategiesChip([proposing, trading], true);
  assert.equal(mixed.tone, "live");
  assert.match(mixed.title, /LIVE: Reversion on ETH place real orders; EMA cross on HYPE only propose/);
  // a strategy from a core that sends no mode trades, as ever
  assert.equal(strategiesChip([old], true).tone, "live");
  assert.match(strategiesChip([old], true).title, /LIVE: these place real orders/);
  assert.equal(strategiesChip([proposing], false).tone, "paper");
});
