// KERF Script on the sandbox's simulated core: the desk's script routes (crates/kerf/src/api_script.rs)
// answered over the simulator's market, with the desk's own engine as WebAssembly. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { loadScriptEngineSync } from "../src/demo/scriptEngine.ts";
import { fundingRows, olderBars } from "../src/demo/scripts.ts";

const NOW = 1_795_800_000_000;
const MIN = 60_000;

function desk(seed = 7, warmupTicks = 400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const post = (route, body = {}) => sim.request("POST", route, body);
  const get = (route) => sim.request("GET", route);
  const ok = (route, body = {}) => {
    const given = post(route, body);
    assert.equal(given.body.ok, true, `${route}: ${given.body.error}`);
    return given.body.data;
  };
  const refused = (route, body = {}) => {
    const given = post(route, body);
    assert.equal(given.body.ok, false, `${route} ${JSON.stringify(body)} should have been refused`);
    assert.equal(given.status, 400, route);
    return given.body.error;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  return { sim, messages, post, get, ok, refused, run };
}

const RUN = { source: 'plot_line("s", sma(close, 5))', coin: "HYPE", interval: "1m" };

test("until the engine is compiled the script routes say so, and nothing else is refused for it", () => {
  const d = desk();
  assert.equal(d.refused("/api/script/run", RUN), "the script engine is still loading");
  assert.equal(d.refused("/api/script/backtest", RUN), "the script engine is still loading");
  assert.equal(d.get("/api/script/library").body.error, "the script engine is still loading");
  // what needs no engine works: saved scripts are files, the market is the market
  assert.equal(d.ok("/api/scripts/save", { name: "x", source: "let a = 1" }).scripts.length, 1);
  assert.equal(d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 60 }).time.length, 60);
});

test("the library: the desk's eighteen scripts, the names of the language and the limits", () => {
  loadScriptEngineSync();
  const d = desk();
  const lib = d.get("/api/script/library").body.data;
  assert.deepEqual(Object.keys(lib).sort(), ["functions", "library", "limits", "schema_version", "series", "statements"]);
  assert.equal(lib.library.length, 18);
  for (const script of lib.library) {
    assert.deepEqual(Object.keys(script).sort(), ["about", "id", "kind", "name", "source"]);
    assert.ok(["indicator", "strategy"].includes(script.kind));
  }
  assert.equal(lib.schema_version, 1);
  assert.deepEqual(lib.limits, { source_bytes: 65536, statements: 512, ops_per_bar: 400, ops_fixed: 10000, plots: 32, bars: 5000 });
});

test("a run answers with the engine's output, the bar times, the market and the closed bars", () => {
  const d = desk();
  const out = d.ok("/api/script/run", { ...RUN, bars: 120 });
  assert.equal(out.ok, true);
  assert.equal(out.bars, 120);
  assert.equal(out.time.length, 120);
  assert.equal(out.plots[0].values.length, 120);
  assert.ok(out.time.every((t, i) => i === 0 || t - out.time[i - 1] === MIN), "one bar to a minute, in order");
  assert.equal(out.closed, 119, "the bar still forming is not closed");
  assert.equal(out.time[out.closed], Math.floor(NOW / MIN) * MIN, "the forming bar opened this minute");
  assert.deepEqual(Object.keys(out.market).sort(), ["builder_bps", "coin", "complete", "fees_source", "funding_rows", "interval", "maker_bps", "name", "recorded", "spot", "taker_bps"]);
  assert.deepEqual([out.market.coin, out.market.interval, out.market.spot, out.market.fees_source], ["HYPE", "1m", false, "base"]);
  assert.deepEqual([out.market.taker_bps, out.market.maker_bps, out.market.builder_bps], [4.5, 1.5, 0]);
  for (const key of ["ok", "inputs", "plots", "alerts", "signals", "settings", "pane", "ops", "ops_limit"]) assert.ok(key in out, key);
  // the same bars the bars route gives: the average is the average of those closes
  const bars = d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 120 });
  assert.deepEqual(bars.time, out.time);
  const sma = bars.close.map((_, i) => (i < 4 ? null : bars.close.slice(i - 4, i + 1).reduce((a, b) => a + b, 0) / 5));
  out.plots[0].values.forEach((value, i) => (value === null ? assert.equal(sma[i], null) : assert.ok(Math.abs(value - sma[i]) < 1e-9, `bar ${i}`)));
});

test("the bars are the candles the chart holds, with older history behind them", () => {
  const d = desk();
  d.ok("/api/candles/watch", { coin: "HYPE", interval: "5m" });
  const init = d.messages.filter((m) => m.t === "candles_init").pop();
  assert.equal(init.candles.length, 360);
  const bars = d.ok("/api/script/bars", { coin: "HYPE", interval: "5m", bars: 600 });
  assert.equal(bars.time.length, 600);
  const tail = bars.time.length - 360;
  init.candles.forEach((candle, i) => {
    assert.equal(bars.time[tail + i], candle.t, `candle ${i}`);
    assert.deepEqual([bars.open[tail + i], bars.high[tail + i], bars.low[tail + i], bars.close[tail + i], bars.volume[tail + i]], [candle.o, candle.h, candle.l, candle.c, candle.v]);
  });
  // the older bars join the first candle: each one closes where the next opens
  for (let i = 0; i < tail; i += 1) assert.ok(Math.abs(bars.close[i] - bars.open[i + 1]) <= Math.abs(bars.close[i]) * 1e-3 + 1e-9, `join ${i}`);
  assert.ok(bars.high.every((h, i) => h >= bars.low[i]));
});

test("the same seed gives the same history, another seed another; the amount of bars is bounded and a long history is there", () => {
  const a = desk(7).ok("/api/script/bars", { coin: "ETH", interval: "1h", bars: 5000 });
  const b = desk(7).ok("/api/script/bars", { coin: "ETH", interval: "1h", bars: 5000 });
  const c = desk(8).ok("/api/script/bars", { coin: "ETH", interval: "1h", bars: 5000 });
  assert.equal(a.time.length, 5000);
  assert.deepEqual(a.close, b.close);
  assert.notDeepEqual(a.close, c.close);
  const d = desk();
  assert.equal(d.ok("/api/script/bars", { coin: "ETH", interval: "1h" }).time.length, 500, "500 bars when none is asked");
  assert.equal(d.ok("/api/script/bars", { coin: "ETH", interval: "1h", bars: 10 }).time.length, 50);
  assert.equal(d.ok("/api/script/bars", { coin: "ETH", interval: "1h", bars: 99999 }).time.length, 5000);
  // history made on its own is stable: older bars asked for later do not change the ones asked for before
  const e = desk(9);
  const short = e.ok("/api/script/bars", { coin: "SOL", interval: "15m", bars: 400 });
  const long = e.ok("/api/script/bars", { coin: "SOL", interval: "15m", bars: 4000 });
  assert.deepEqual(long.close.slice(-400), short.close);
});

test("history keeps what the chart lets go of: a candle that rolls out of its list stays in the bars", () => {
  const d = desk();
  const before = d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 800 });
  d.run(Math.ceil((40 * MIN) / 125));
  const after = d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 900 });
  const at = after.time.indexOf(before.time[0]);
  assert.ok(at > 0, "the old bars are still there, shifted by the bars that closed since");
  assert.deepEqual(after.close.slice(at, at + 700), before.close.slice(0, 700), "unchanged");
  assert.ok(after.time.every((t, i) => i === 0 || t > after.time[i - 1]));
});

test("the flow and the context are the sandbox's own recording: null before it began, honest about what it covers", () => {
  const d = desk();
  const first = d.ok("/api/script/run", { source: 'plot_line("d", delta)\nplot_line("oi", oi)', coin: "HYPE", interval: "1m", bars: 100 });
  // the clock has not ticked since the sandbox started: nothing is recorded
  assert.ok(first.plots[0].values.every((v) => v === null));
  assert.equal(first.market.recorded.flow_bars, 0);
  d.run(Math.ceil((6 * MIN) / 125));
  const out = d.ok("/api/script/run", { source: 'plot_line("d", delta)\nplot_line("buy", buy_vol)\nplot_line("sell", sell_vol)\nplot_line("cvd", cvd)\nplot_line("oi", oi)\nplot_line("mark", mark)\nplot_line("oracle", oracle)', coin: "HYPE", interval: "1m", bars: 100 });
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const recorded = out.market.recorded;
  assert.deepEqual(Object.keys(recorded).sort(), ["context_bars", "dropped", "flow_bars", "intervals"]);
  assert.ok(recorded.flow_bars >= 4 && recorded.flow_bars <= 7, `${recorded.flow_bars} bars of flow in six minutes`);
  assert.equal(out.plots[0].values.filter((v) => v !== null).length, recorded.flow_bars, "the bars that were covered, and no others");
  assert.ok(out.plots[4].values.filter((v) => v !== null).length >= recorded.flow_bars);
  assert.equal(out.plots[4].values.filter((v) => v !== null).length, recorded.context_bars);
  // delta is what was bought less what was sold, bar by bar
  out.plots[0].values.forEach((delta, i) => {
    if (delta === null) return;
    assert.ok(Math.abs(delta - (out.plots[1].values[i] - out.plots[2].values[i])) < 1e-9);
  });
  // the covered bars are the newest ones, and the recording says since when
  const covered = out.plots[0].values.map((v, i) => (v === null ? -1 : i)).filter((i) => i >= 0);
  assert.equal(covered[covered.length - 1], 99, "up to the bar that is forming");
  assert.ok(recorded.intervals.length >= 1);
  const [from] = recorded.intervals[0];
  assert.ok(from >= out.time[0] && from <= out.time[out.closed]);
  assert.equal(out.plots[5].values.filter((v) => v !== null).length, recorded.context_bars);
  assert.ok(out.plots[6].values.filter((v) => v !== null).length > 0);
  // the bars route has the same series, the optional ones empty when nothing was recorded
  const none = d.ok("/api/script/bars", { coin: "HYPE", interval: "1h", bars: 50 });
  assert.equal(none.buy_vol.length, 0, "not one bar of an hour was covered");
});

test("funding: the hourly rates of a perp, the rate the sandbox pays from its start on; none for a spot market", () => {
  const d = desk();
  d.run(40);
  const perp = d.ok("/api/script/bars", { coin: "BTC", interval: "1h", bars: 300 });
  assert.equal(perp.funding.length, 300);
  assert.ok(perp.funding.every((rate) => rate === null || typeof rate === "number"));
  assert.ok(perp.funding.filter((rate) => rate !== null).length > 250, "a rate for nearly every bar");
  assert.equal(perp.funding[perp.funding.length - 1], 0.0000125, "the desk's own rate for the bar now");
  assert.ok(new Set(perp.funding.filter((rate) => rate !== null)).size > 10, "history before the start varies");
  assert.ok(d.ok("/api/script/run", { ...RUN, coin: "BTC", interval: "1h" }).market.funding_rows > 300);
  const spot = d.ok("/api/script/bars", { coin: "@107", interval: "1h", bars: 100 });
  assert.equal(spot.funding.length, 0);
  assert.equal(spot.oi.length, 0);
  const spotRun = d.ok("/api/script/run", { source: 'plot_line("f", funding)', coin: "@107", interval: "1h" });
  assert.equal(spotRun.market.spot, true);
  assert.equal(spotRun.market.funding_rows, 0);
  assert.ok(spotRun.plots[0].values.every((v) => v === null));
  // the rows themselves: whole hours, in order
  const rows = fundingRows({ idx: 2, funding: 0.0001, spot: false }, NOW - 5 * 3_600_000, NOW, NOW);
  assert.ok(rows.every((row, i) => row.time % 3_600_000 === 0 && (i === 0 || row.time > rows[i - 1].time)));
  assert.deepEqual(fundingRows({ idx: 2, funding: 0, spot: true }, 0, NOW, NOW), []);
});

test("older bars are deterministic, join the anchor and stay on a grid of the interval", () => {
  const anchor = { t: NOW, o: 100, h: 101, l: 99, c: 100, v: 5, n: 10 };
  const snap = (px) => Math.round(px * 100) / 100;
  const a = olderBars(anchor, 50, MIN, 0.0002, 1e8, 42, snap);
  const b = olderBars(anchor, 50, MIN, 0.0002, 1e8, 42, snap);
  assert.deepEqual(a, b);
  assert.equal(a.length, 50);
  assert.equal(a[a.length - 1].t, NOW - MIN);
  assert.equal(a[a.length - 1].c, 100, "the newest older bar closes where the anchor opens");
  assert.ok(a.every((c, i) => c.h >= Math.max(c.o, c.c) && c.l <= Math.min(c.o, c.c) && (i === 0 || c.t === a[i - 1].t + MIN)));
});

test("a backtest runs over the closed bars with the market's fees and the settings it is given", () => {
  const d = desk();
  const source = "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))";
  const answer = d.ok("/api/script/backtest", { source, coin: "HYPE", interval: "1m", bars: 400, config: { order_usd: 500, slippage_bps: 0, use_funding: false } });
  assert.deepEqual(Object.keys(answer).sort(), ["csv", "output", "report"]);
  assert.equal(answer.output.ok, true);
  assert.equal(answer.output.time.length, answer.output.closed, "closed bars only: the forming one is not tested");
  assert.equal(answer.output.time.length, 399);
  const report = answer.report;
  assert.deepEqual(Object.keys(report).sort(), ["config", "drawdown", "equity", "metrics", "order_usd", "stop_loss_pct", "take_profit_pct", "trades"]);
  assert.ok(report.trades.length > 3, `${report.trades.length} trades`);
  assert.equal(report.order_usd, 500);
  assert.equal(report.config.taker_bps, 4.5, "the market's taker fee");
  assert.equal(report.config.builder_bps, 0, "a backtest's orders take: no builder fee unless the person sets one");
  assert.equal(report.config.use_funding, false);
  assert.equal(report.equity.length, 399);
  assert.ok(report.metrics.fees > 0);
  assert.equal(answer.csv.trim().split("\n").length, report.trades.length + 1);
  const trade = report.trades[0];
  assert.deepEqual(Object.keys(trade).sort(), ["bars_held", "entry_bar", "entry_ms", "entry_px", "exit_bar", "exit_ms", "exit_px", "fees", "funding", "pnl", "reason", "side", "size"]);
  // custom fees replace the market's; account mode ignores them
  const custom = d.ok("/api/script/backtest", { source, coin: "HYPE", interval: "1m", bars: 400, config: { fee_mode: "custom", taker_bps: 0, builder_bps: 0, slippage_bps: 0, use_funding: false, order_usd: 500 } });
  assert.deepEqual([custom.report.config.taker_bps, custom.report.config.builder_bps, custom.report.metrics.fees], [0, 0, 0]);
  const ignored = d.ok("/api/script/backtest", { source, coin: "HYPE", interval: "1m", bars: 400, config: { taker_bps: 0, order_usd: 500 } });
  assert.equal(ignored.report.config.taker_bps, 4.5);
  // the script's own stop and order size, unless the page overrides them
  const own = d.ok("/api/script/backtest", { source: `${source}\nstop_loss_pct(0.2)\norder_usd(300)`, coin: "HYPE", interval: "1m", bars: 400 });
  assert.equal(own.report.stop_loss_pct, 0.2);
  assert.equal(own.report.order_usd, 300);
  assert.equal(d.ok("/api/script/backtest", { source: `${source}\nstop_loss_pct(0.2)`, coin: "HYPE", interval: "1m", bars: 400, config: { stop_loss_pct: 1 } }).report.stop_loss_pct, 1);
  // a script that does not run has no report
  const broken = d.ok("/api/script/backtest", { source: "enter_long(", coin: "HYPE", interval: "1m" });
  assert.deepEqual([broken.output.ok, broken.report], [false, null]);
  assert.equal(broken.output.error.line, 1);
});

test("a backtest refuses settings outside the desk's ranges in the desk's words", () => {
  const d = desk();
  const body = (config) => ({ source: "enter_long(close > open)", coin: "HYPE", interval: "1m", config });
  assert.equal(d.refused("/api/script/backtest", body({ order_usd: 5 })), "the order size ($) is 10 to 10000000, not 5");
  assert.equal(d.refused("/api/script/backtest", body({ initial_equity: 1 })), "the starting equity ($) is 10 to 1000000000, not 1");
  assert.equal(d.refused("/api/script/backtest", body({ slippage_bps: 600 })), "the slippage (bps) is 0 to 500, not 600");
  assert.equal(d.refused("/api/script/backtest", body({ stop_loss_pct: 0 })), "the stop (%) is 0.01 to 100, not 0");
  assert.equal(d.refused("/api/script/backtest", body({ take_profit_pct: 2000 })), "the target (%) is 0.01 to 1000, not 2000");
  assert.equal(d.refused("/api/script/backtest", body({ fee_mode: "custom", taker_bps: 101 })), "the taker fee (bps) is 0 to 100, not 101");
  assert.equal(d.refused("/api/script/backtest", body({ fee_mode: "free" })), 'fee_mode is "account" or "custom", not "free"');
});

test("a market the desk does not list, an interval it does not have and a missing field are refused", () => {
  const d = desk();
  assert.equal(d.refused("/api/script/run", { ...RUN, coin: "NOPE" }), "unknown market NOPE");
  assert.equal(d.refused("/api/script/bars", { coin: "NOPE", interval: "1m" }), "unknown market NOPE");
  assert.match(d.refused("/api/script/run", { ...RUN, interval: "2m" }), /unknown variant "2m"/);
  assert.equal(d.refused("/api/script/run", { coin: "HYPE", interval: "1m" }), "missing field `source`");
  assert.equal(d.refused("/api/script/run", { source: "let a = 1", interval: "1m" }), "missing field `coin`");
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE" }), "missing field `interval`");
  // a script that has an error is not a refusal: the error is the answer
  const bad = d.ok("/api/script/run", { ...RUN, source: "plot_line(\"a\", clsoe)" });
  assert.deepEqual([bad.ok, bad.error.line], [false, 1]);
  assert.equal(bad.time.length, 500, "the bars come with it");
});

test("saved scripts: kept for the visit, named as the desk's files are, replaced by the same name in another case", () => {
  const d = desk();
  assert.deepEqual(d.get("/api/scripts").body.data, { scripts: [] });
  const saved = d.ok("/api/scripts/save", { name: "My RSI", source: "// schema_version: 1\nlet r = rsi(close, 14)" }).scripts;
  assert.deepEqual(saved.map((s) => [s.name, s.source]), [["My RSI", "let r = rsi(close, 14)"]], "the schema line is not part of the script");
  assert.equal(typeof saved[0].saved_ms, "number");
  d.ok("/api/scripts/save", { name: "alpha", source: "let a = 1" });
  const replaced = d.ok("/api/scripts/save", { name: "my rsi", source: "let r = 2" }).scripts;
  assert.deepEqual(replaced.map((s) => s.name), ["alpha", "my rsi"], "one script under the two spellings, listed by name");
  assert.equal(replaced[1].source, "let r = 2");
  assert.deepEqual(d.get("/api/scripts").body.data.scripts, replaced);
  assert.match(d.refused("/api/scripts/save", { name: "../x", source: "" }), /1-48 letters, digits, spaces, - or _/);
  assert.match(d.refused("/api/scripts/save", { name: "", source: "" }), /1-48 letters/);
  assert.match(d.refused("/api/scripts/save", { name: "CON", source: "" }), /name Windows keeps for itself/);
  assert.match(d.refused("/api/scripts/save", { name: "big", source: "x".repeat(65 * 1024) }), /at most 64 KiB/);
  assert.deepEqual(d.ok("/api/scripts/remove", { name: "ALPHA" }).scripts.map((s) => s.name), ["my rsi"]);
  assert.equal(d.refused("/api/scripts/remove", { name: "alpha" }), "there is no script alpha");
  for (let i = 0; i < 199; i += 1) d.ok("/api/scripts/save", { name: `s${i}`, source: "" });
  assert.equal(d.refused("/api/scripts/save", { name: "one more", source: "" }), "at most 200 scripts are kept");
  assert.equal(d.ok("/api/scripts/save", { name: "S1", source: "let z = 1" }).scripts.length, 200, "a replacement is not one more");
});

const LIMITS = { max_notional_usd: 500, max_trades_per_hour: 6, kill_on_drawdown_usd: 50 };
const START = { name: "Always long", source: "enter_long(close > 0)", coin: "HYPE", interval: "1m", limits: LIMITS, entry: "ioc", exit: "flatten", order_usd: 200 };

test("a strategy is not started without all three limits, and the limits and the rest are checked in the desk's words", () => {
  const d = desk();
  const all = "a strategy runs only with all three limits: max_notional_usd, max_trades_per_hour and kill_on_drawdown_usd";
  assert.equal(d.refused("/api/script/strategy/start", { ...START, limits: undefined }), all);
  assert.equal(d.refused("/api/script/strategy/start", { ...START, limits: { max_notional_usd: 500, max_trades_per_hour: 6 } }), all);
  assert.equal(d.refused("/api/script/strategy/start", { ...START, limits: { ...LIMITS, max_notional_usd: 9 } }), "max_notional_usd is $10 to $1000000");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, limits: { ...LIMITS, max_trades_per_hour: 0 } }), "max_trades_per_hour is 1 to 60");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, limits: { ...LIMITS, max_trades_per_hour: 61 } }), "max_trades_per_hour is 1 to 60");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, limits: { ...LIMITS, kill_on_drawdown_usd: 0 } }), "kill_on_drawdown_usd is a loss above $0");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, order_usd: 9 }), "order_usd is $10 to the strategy's max_notional_usd");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, order_usd: 501 }), "order_usd is $10 to the strategy's max_notional_usd");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, name: "  " }), "a strategy needs a name");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, coin: "NOPE" }), "unknown market NOPE");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, source: "enter_long(" }), "the script does not run: 1:12: expected a number, a name, a call or (");
  assert.deepEqual(d.get("/api/script/strategies").body.data, { strategies: [] }, "nothing was started");
});

test("a strategy starts as a view of the desk's shape; one to a market, four at most; a stop says what became of it", () => {
  const d = desk();
  const view = d.ok("/api/script/strategy/start", START);
  assert.deepEqual(Object.keys(view).sort(), ["actions", "coin", "entry", "evaluations", "exit", "id", "interval", "last_bar_ms", "limits", "mode", "name", "order_usd", "peak_pnl", "pnl", "position", "reason", "started_ms", "status"]);
  assert.deepEqual([view.id, view.status, view.reason, view.evaluations, view.position, view.order_usd], [1, "running", null, 0, 0, 200]);
  assert.deepEqual(view.limits, LIMITS);
  assert.equal(view.last_bar_ms, Math.floor(view.started_ms / MIN) * MIN - MIN, "the bars before the start are history");
  assert.equal(d.refused("/api/script/strategy/start", START), "a strategy already trades this market");
  for (const coin of ["BTC", "ETH", "SOL"]) d.ok("/api/script/strategy/start", { ...START, coin });
  assert.equal(d.refused("/api/script/strategy/start", { ...START, coin: "XRP" }), "at most 4 strategies run at once");
  assert.equal(d.get("/api/script/strategies").body.data.strategies.length, 4);
  const stopped = d.ok("/api/script/strategy/stop", { id: 1, flatten: false });
  assert.deepEqual([stopped.status, stopped.reason], ["stopped", "stopped by you; its position stays"]);
  assert.equal(d.ok("/api/script/strategy/stop", { id: 1 }).status, "stopped", "stopping what is stopped changes nothing");
  assert.equal(d.refused("/api/script/strategy/stop", { id: 99 }), "there is no strategy 99");
  assert.equal(d.ok("/api/script/strategy/start", { ...START, coin: "XRP" }).id, 5, "a stopped one gives its place to another");
  assert.equal(d.refused("/api/script/strategy/start", { ...START, coin: "HYPE", name: "again" }), "at most 4 strategies run at once");
  d.ok("/api/script/strategy/stop", { id: 2 });
  assert.equal(d.ok("/api/script/strategy/start", { ...START, coin: "HYPE", name: "again" }).id, 6, "and its market");
});

const strategies = (d) => d.get("/api/script/strategies").body.data.strategies;
const positions = (d) => d.sim.state().positions.filter((p) => Number(p.szi) !== 0);
/** Ticks until the bar that opened at `barMs` has closed and its evaluation is due. */
const untilEvaluated = (d, barMs) => d.run(Math.ceil((barMs + MIN + 2_500 - d.sim.now) / 125));

test("a strategy is evaluated once per closed bar, not on a tick and not for the bars before its start, and trades through the paper engine", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", { ...START, source: "enter_long(close > 0)\nexit_long(close < 0)" });
  const bar = Math.floor(started.started_ms / MIN) * MIN;
  d.run(240);
  let s = strategies(d)[0];
  assert.deepEqual([s.evaluations, s.actions.length, positions(d).length], [0, 0, 0], "30 s into the bar nothing has happened");
  untilEvaluated(d, bar);
  s = strategies(d)[0];
  assert.equal(s.evaluations, 1);
  assert.equal(s.last_bar_ms, bar, "the bar that closed");
  assert.deepEqual([s.actions[0].action, s.actions[0].ok, s.actions[0].bar_ms], ["enter_long", true, bar]);
  assert.match(s.actions[0].detail, /BUY .* HYPE IOC at the touch/);
  const position = positions(d).find((p) => p.coin === "HYPE");
  assert.ok(position && Number(position.szi) > 0, "a long on the paper account");
  assert.ok(Math.abs(Number(position.szi) * d.sim.byCoin.get("HYPE").mid - 200) < 5, "the order's size in dollars");
  assert.ok(d.sim.state().exec_log.some((row) => row.owner === "script" && row.kind === "ioc"), "an order of the engine's, in its log");
  assert.equal(s.position, Number(position.szi));
  // seconds later it is the same bar: no new evaluation
  d.run(200);
  assert.equal(strategies(d)[0].evaluations, 1);
  // the next bar's signal finds the position open: nothing is stacked on it
  untilEvaluated(d, bar + MIN);
  s = strategies(d)[0];
  assert.equal(s.evaluations, 2);
  assert.deepEqual([s.actions[1].action, s.actions[1].ok, s.actions[1].detail], ["skipped", false, "enter_long: the position is still open"]);
  assert.equal(positions(d).length, 1);
});

test("a strategy leaves on its exit signal and holds to its trades an hour", () => {
  const d = desk();
  // the minute of the first bar is even: it enters on that bar and leaves on the next
  const alternate = { ...START, source: "enter_long(minute % 2 == 0)\nexit_long(minute % 2 == 1)" };
  const started = d.ok("/api/script/strategy/start", { ...alternate, limits: { ...LIMITS, max_trades_per_hour: 2 } });
  const bar = Math.floor(started.started_ms / MIN) * MIN;
  untilEvaluated(d, bar);
  assert.equal(positions(d).length, 1);
  untilEvaluated(d, bar + MIN);
  let s = strategies(d)[0];
  assert.equal(s.actions[1].action, "exit_long");
  assert.equal(s.actions[1].ok, true);
  assert.equal(positions(d).length, 0, "FLATTEN leaves at once");
  assert.ok(s.pnl < 0 && s.pnl > -2, `its P&L is the fees and the spread of one round trip: ${s.pnl}`);
  // two trades in the hour are the allowance: the third is held back
  untilEvaluated(d, bar + 2 * MIN);
  s = strategies(d)[0];
  assert.deepEqual([s.actions[2].action, s.actions[2].ok, s.actions[2].detail], ["skipped", false, "enter_long: at most 2 trades an hour"]);
  assert.equal(positions(d).length, 0);
});

test("a strategy never passes its max notional: an order bigger than it is skipped, not cut", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", { ...START, order_usd: undefined, source: "enter_long(close > 0)\norder_usd(600)" });
  assert.equal(started.order_usd, 600, "the script's own order size when the start gives none");
  untilEvaluated(d, Math.floor(started.started_ms / MIN) * MIN);
  const s = strategies(d)[0];
  assert.deepEqual([s.actions[0].action, s.actions[0].ok, s.actions[0].detail], ["skipped", false, "enter_long: $600 would pass the max notional of $500"]);
  assert.equal(positions(d).length, 0);
});

test("a strategy that falls the kill amount below its best P&L flattens its position and stops: killed", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", { ...START, limits: { ...LIMITS, kill_on_drawdown_usd: 0.05 } });
  untilEvaluated(d, Math.floor(started.started_ms / MIN) * MIN);
  d.run(16);
  const s = strategies(d)[0];
  assert.equal(s.status, "killed");
  assert.match(s.reason, /^lost \$\d+\.\d+ from its best P&L: the position was flattened and the strategy stopped$/);
  assert.ok(s.actions.some((a) => a.action === "kill"));
  assert.ok(s.actions.some((a) => a.action === "flatten" && a.ok));
  assert.equal(positions(d).length, 0, "nothing is left open");
  const evaluations = s.evaluations;
  d.run(600);
  assert.equal(strategies(d)[0].evaluations, evaluations, "a killed strategy is not evaluated again");
});

test("the P&L of a strategy follows its market: green when the price goes its way", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", START);
  untilEvaluated(d, Math.floor(started.started_ms / MIN) * MIN);
  d.sim.groups.get(d.sim.byCoin.get("HYPE").group).u *= 1.02;
  d.run(16);
  const s = strategies(d)[0];
  assert.ok(s.pnl > 2, `${s.pnl}`);
  assert.ok(s.peak_pnl >= s.pnl && s.peak_pnl > 2, "its best so far");
  assert.equal(s.status, "running");
});

test("Stop and flatten closes the position; CANCEL ALL and FLATTEN ALL stop every strategy", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", START);
  untilEvaluated(d, Math.floor(started.started_ms / MIN) * MIN);
  assert.equal(positions(d).length, 1);
  const stopped = d.ok("/api/script/strategy/stop", { id: started.id, flatten: true });
  assert.deepEqual([stopped.status, stopped.reason], ["stopped", "stopped by you; its position was flattened"]);
  assert.equal(positions(d).length, 0);
  assert.ok(stopped.actions.some((a) => a.action === "flatten" && a.ok));
  // CANCEL ALL
  const a = desk();
  a.ok("/api/script/strategy/start", START);
  a.ok("/api/script/strategy/start", { ...START, coin: "ETH" });
  a.ok("/api/cancel-all", {});
  assert.deepEqual(strategies(a).map((s) => [s.status, s.reason]), [["stopped", "stopped by CANCEL ALL"], ["stopped", "stopped by CANCEL ALL"]]);
  // FLATTEN ALL
  const b = desk();
  b.ok("/api/script/strategy/start", START);
  b.ok("/api/flatten-all", {});
  assert.deepEqual(strategies(b).map((s) => [s.status, s.reason]), [["stopped", "stopped by FLATTEN ALL"]]);
  assert.equal(b.ok("/api/script/strategy/start", START).id, 2, "the market is free again");
});

test("the entry modes go through the simulator's own engines: a Smart Maker, a scaled ladder, an immediate order", () => {
  const maker = desk();
  const m = maker.ok("/api/script/strategy/start", { ...START, entry: "smart_maker", exit: "chase_close", source: "enter_long(close > 0)\nstop_loss_pct(2)" });
  untilEvaluated(maker, Math.floor(m.started_ms / MIN) * MIN);
  assert.match(strategies(maker)[0].actions[0].detail, /^BUY Smart Maker #\d+, \$200 HYPE$/);
  assert.equal(maker.sim.state().chases.length, 1, "a Smart Maker is working");
  const ladder = desk();
  const l = ladder.ok("/api/script/strategy/start", { ...START, entry: "scaled", order_usd: 500 });
  untilEvaluated(ladder, Math.floor(l.started_ms / MIN) * MIN);
  assert.match(strategies(ladder)[0].actions[0].detail, /^BUY ladder #\d+: 5 orders to 50 bps, \$500$/);
  assert.equal(ladder.sim.state().ladders.length, 1);
  // a ladder of five orders needs $50 at least: the refusal of the engine is what the strategy reports
  const small = desk();
  const s = small.ok("/api/script/strategy/start", { ...START, entry: "scaled", order_usd: 20 });
  untilEvaluated(small, Math.floor(s.started_ms / MIN) * MIN);
  const action = strategies(small)[0].actions[0];
  assert.deepEqual([action.action, action.ok], ["enter_long", false]);
  assert.match(action.detail, /at least \$10/);
  // while an engine works the market, the strategy does not send another order to it
  untilEvaluated(maker, Math.floor(m.started_ms / MIN) * MIN + MIN);
  const again = strategies(maker)[0].actions.at(-1);
  assert.equal(again.action, "skipped");
});

// ---- strategies that propose (Propose mode: crates/kerf/src/script_runner.rs, core_proposals_script.rs) ----

const PROPOSE = { ...START, mode: "propose", entry: "smart_maker", exit: "chase_close", order_usd: 40 };
/** The first bar's minute is even: it enters on that bar and leaves on the next. */
const ALTERNATE = "enter_long(minute % 2 == 0)\nexit_long(minute % 2 == 1)";
const queue = (d) => d.get("/api/proposals?finished=50").body.data;
const pendingOf = (d) => queue(d).pending;
const heldChases = (d) => d.sim.state().chases.length;

test("a strategy started in Propose mode is checked in the desk's words: Smart Maker entries, Chase Close exits, no take-profit, no flatten", () => {
  const d = desk();
  const refusedStart = (body) => d.refused("/api/script/strategy/start", { ...PROPOSE, ...body });
  assert.match(refusedStart({ entry: "ioc" }), /^Propose mode needs Smart Maker entries: a Scaled Entry or an IOC order cannot be a proposal.*Trade mode$/);
  assert.match(refusedStart({ entry: "scaled" }), /Smart Maker entries/);
  assert.match(refusedStart({ exit: "flatten" }), /^Propose mode needs Chase Close exits: FLATTEN closes at market.*Chase Exit.*Trade mode$/);
  assert.equal(refusedStart({ mode: "autopilot" }), 'mode is "trade" or "propose"');
  assert.match(refusedStart({ source: "enter_long(close > 0)\ntake_profit_pct(3)" }), /^the script sets take_profit_pct: a proposal carries an exchange stop but no take-profit/);
  assert.match(refusedStart({ source: "enter_long(close > 0)\nstop_loss_pct(60)" }), /stop_loss_pct is 50% or more/);
  assert.deepEqual(strategies(d), [], "nothing was started");
  // a strategy that trades keeps what it was: the same body without a mode, or with the word, starts as before
  assert.equal(d.ok("/api/script/strategy/start", { ...START, coin: "ETH" }).mode, "trade");
  assert.equal(d.ok("/api/script/strategy/start", { ...START, coin: "SOL", mode: "trade" }).mode, "trade");
  const view = d.ok("/api/script/strategy/start", PROPOSE);
  assert.equal(view.mode, "propose");
  assert.equal(view.entry, "smart_maker");
  // it places nothing, a close included: Stop & flatten is refused, a plain stop is not
  assert.match(d.refused("/api/script/strategy/stop", { id: view.id, flatten: true }), /places nothing itself, Stop & flatten included/);
  assert.equal(strategies(d).find((s) => s.id === view.id).status, "running");
  assert.equal(d.ok("/api/script/strategy/stop", { id: view.id, flatten: false }).status, "stopped");
});

test("a signal in Propose mode is a proposal of the strategy with its numbers, never an order, and one waits at a time", () => {
  const d = desk();
  // long enough to wait through the next bar (the default is 45 s)
  d.ok("/api/proposals/settings", { ttl_default_s: 300 });
  const started = d.ok("/api/script/strategy/start", { ...PROPOSE, source: "enter_long(close > 0)\nstop_loss_pct(2)" });
  const bar = Math.floor(started.started_ms / MIN) * MIN;
  untilEvaluated(d, bar);
  const [waiting, ...others] = pendingOf(d);
  assert.equal(others.length, 0);
  assert.deepEqual([waiting.source, waiting.client, waiting.label, waiting.method, waiting.side, waiting.size_usd], ["script", "Always long", "script:Always long", "smart_maker", "buy", 40]);
  assert.match(waiting.reason, /^Always long: enter_long on the 1m bar that closed \d{4}-\d\d-\d\d \d\d:\d\d UTC: close [\d.]+$/);
  assert.ok(waiting.stop_px > 0 && waiting.stop_px < d.sim.byCoin.get("HYPE").mid, "the script's 2% stop is the proposal's exchange stop");
  assert.deepEqual([positions(d).length, heldChases(d)], [0, 0], "proposed, not placed");
  const said = strategies(d)[0].actions[0];
  assert.deepEqual([said.action, said.ok], ["enter_long", true]);
  assert.match(said.detail, /^proposed \$40\.00 by Smart Maker \(pr-[0-9a-f]{8}\), waiting for a person$/);
  // the same signal on the next bar: nothing on top of the proposal that waits
  untilEvaluated(d, bar + MIN);
  assert.equal(pendingOf(d).length, 1);
  assert.equal(strategies(d)[0].actions.length, 1);
  // the person confirms: the simulator's Smart Maker starts, and the strategy says it was confirmed
  const done = d.ok(`/api/proposals/${waiting.id}/confirm`, { double: true });
  assert.equal(done.status, "executed");
  assert.equal(heldChases(d), 1);
  d.run(8);
  assert.match(strategies(d)[0].actions.at(-1).detail, new RegExp(`^enter_long ${waiting.id} confirmed: its Smart Maker is working$`));
  assert.equal(strategies(d)[0].actions.at(-1).action, "confirmed");
  untilEvaluated(d, bar + 2 * MIN);
  assert.equal(pendingOf(d).length, 0, "an entry works: no second one");
});

test("the limits of the bus refuse a strategy's proposal in the bus's words, and the strategy goes on", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", { ...PROPOSE, order_usd: 200 });
  untilEvaluated(d, Math.floor(started.started_ms / MIN) * MIN);
  const action = strategies(d)[0].actions[0];
  assert.deepEqual([action.action, action.ok], ["enter_long", false]);
  assert.match(action.detail, /^limit_per_proposal: this proposal is \$200\.00, above the \$100\.00 limit per proposal/);
  assert.equal(strategies(d)[0].status, "running");
  assert.deepEqual([pendingOf(d).length, heldChases(d)], [0, 0]);
});

test("a proposal nobody decides expires and is never executed; the strategy believes nothing is in flight and asks again on the next signal", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", PROPOSE);
  const bar = Math.floor(started.started_ms / MIN) * MIN;
  untilEvaluated(d, bar);
  const first = pendingOf(d)[0];
  // the default time to live is 45 s, a bar is 60 s
  untilEvaluated(d, bar + MIN);
  const expired = queue(d).finished.find((p) => p.id === first.id);
  assert.deepEqual([expired.status, expired.status_reason], ["expired", "not decided within 45 s"]);
  assert.deepEqual([positions(d).length, heldChases(d)], [0, 0], "nothing was executed");
  const kinds = strategies(d)[0].actions.map((a) => [a.action, a.ok]);
  assert.deepEqual(kinds, [["enter_long", true], ["expired", false], ["enter_long", true]]);
  assert.notEqual(pendingOf(d)[0].id, first.id, "a new proposal, asked for by the new bar");
  const late = d.post(`/api/proposals/${first.id}/confirm`, {});
  assert.equal(late.body.ok, false);
  assert.deepEqual([positions(d).length, heldChases(d)], [0, 0]);
});

test("a rejected entry leaves the strategy flat: the exit signal that follows proposes nothing, and a later entry asks again", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", { ...PROPOSE, source: ALTERNATE });
  const bar = Math.floor(started.started_ms / MIN) * MIN;
  untilEvaluated(d, bar);
  const entry = pendingOf(d)[0];
  assert.equal(entry.side, "buy");
  d.ok(`/api/proposals/${entry.id}/reject`, {});
  d.run(8);
  const noted = strategies(d)[0].actions.at(-1);
  assert.deepEqual([noted.action, noted.ok], ["rejected", false]);
  assert.match(noted.detail, new RegExp(`^enter_long ${entry.id}: rejected at the desk$`));
  // the exit signal: nothing is held, so nothing is proposed
  untilEvaluated(d, bar + MIN);
  assert.equal(pendingOf(d).length, 0);
  assert.ok(queue(d).finished.every((p) => p.method === "smart_maker"), "no exit was proposed");
  assert.ok(strategies(d)[0].actions.every((a) => a.action !== "exit_long"));
  assert.equal(strategies(d)[0].position, 0);
  // the next entry signal asks again
  untilEvaluated(d, bar + 2 * MIN);
  assert.equal(pendingOf(d).length, 1);
  assert.equal(pendingOf(d)[0].side, "buy");
});

test("a held position is exited by a Chase Exit proposal of the whole of it, one at a time", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", { ...PROPOSE, source: ALTERNATE });
  const bar = Math.floor(started.started_ms / MIN) * MIN;
  untilEvaluated(d, bar);
  d.ok(`/api/proposals/${pendingOf(d)[0].id}/confirm`, { double: true });
  for (let i = 0; i < 400 && positions(d).length === 0; i += 1) d.run(1);
  assert.equal(positions(d).length, 1, "the Smart Maker the person confirmed filled");
  // the exit signal on the next bar
  untilEvaluated(d, bar + MIN);
  const exit = pendingOf(d)[0];
  assert.deepEqual([exit.method, exit.side, exit.source], ["chase_exit", "sell", "script"]);
  assert.ok(Math.abs(exit.size_usd - Math.abs(Number(positions(d)[0].szi)) * d.sim.byCoin.get("HYPE").mid) < 1, "the whole position, at the mid");
  assert.match(exit.reason, /^Always long: exit_long on the 1m bar that closed/);
  // the person says no: it is long still; the next exit signal asks again, and only once while it waits
  d.ok(`/api/proposals/${exit.id}/reject`, {});
  untilEvaluated(d, bar + 3 * MIN);
  assert.equal(pendingOf(d).length, 1);
  assert.notEqual(pendingOf(d)[0].id, exit.id);
  assert.equal(strategies(d)[0].actions.filter((a) => a.action === "exit_long" && a.ok).length, 2);
  // confirmed: the position closes
  d.ok(`/api/proposals/${pendingOf(d)[0].id}/confirm`, { double: true });
  for (let i = 0; i < 400 && positions(d).length > 0; i += 1) d.run(1);
  assert.equal(positions(d).length, 0);
});

test("stopping a strategy takes back its waiting proposal; CANCEL ALL stops it and clears the queue", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", PROPOSE);
  untilEvaluated(d, Math.floor(started.started_ms / MIN) * MIN);
  const waiting = pendingOf(d)[0];
  d.ok("/api/script/strategy/stop", { id: started.id, flatten: false });
  assert.equal(pendingOf(d).length, 0);
  const back = queue(d).finished.find((p) => p.id === waiting.id);
  assert.equal(back.status, "cancelled");
  assert.match(back.status_reason, /^withdrawn by the strategy/);
  const late = d.post(`/api/proposals/${waiting.id}/confirm`, {});
  assert.deepEqual([late.status, late.body.code], [409, "not_pending"]);
  assert.deepEqual([positions(d).length, heldChases(d)], [0, 0]);
  // CANCEL ALL: the strategy stops, and what it asked for is cancelled
  const k = desk();
  const second = k.ok("/api/script/strategy/start", PROPOSE);
  untilEvaluated(k, Math.floor(second.started_ms / MIN) * MIN);
  assert.equal(pendingOf(k).length, 1);
  k.ok("/api/cancel-all", {});
  assert.equal(strategies(k)[0].status, "stopped");
  assert.equal(pendingOf(k).length, 0);
  assert.ok(queue(k).finished.every((p) => p.status === "cancelled"));
});

test("at its loss limit a strategy that proposes stops and asks for the exit; it closes nothing itself", () => {
  const d = desk();
  const started = d.ok("/api/script/strategy/start", { ...PROPOSE, limits: { ...LIMITS, kill_on_drawdown_usd: 0.5 } });
  untilEvaluated(d, Math.floor(started.started_ms / MIN) * MIN);
  d.ok(`/api/proposals/${pendingOf(d)[0].id}/confirm`, { double: true });
  for (let i = 0; i < 400 && positions(d).length === 0; i += 1) d.run(1);
  assert.equal(positions(d).length, 1);
  d.sim.groups.get(d.sim.byCoin.get("HYPE").group).u *= 0.95;
  for (let i = 0; i < 400 && strategies(d)[0].status === "running"; i += 1) d.run(1);
  const s = strategies(d)[0];
  assert.equal(s.status, "killed");
  assert.match(s.reason, /It places nothing itself: the position stays until you confirm the proposed exit or close it$/);
  const exit = pendingOf(d)[0];
  assert.deepEqual([exit.method, exit.side, exit.source, exit.ttl_s], ["chase_exit", "sell", "script", 300]);
  assert.match(exit.reason, /^loss limit: down \$/);
  assert.match(s.actions.find((a) => a.action === "kill").detail, /Proposed a Chase Exit of the whole position/);
  assert.ok(s.actions.every((a) => a.action !== "flatten"), "no order of its own");
  assert.equal(positions(d).length, 1, "the position stays until a person decides");
});
