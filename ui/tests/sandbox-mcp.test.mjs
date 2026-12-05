// The simulated MCP server of the sandbox, without a browser: the JSON-RPC 2.0 messages of the real server
// (`initialize`, `tools/list`, `tools/call`, a notification, a bad message) answered from the simulated
// market, each of the six tools with the shape of the answer of crates/kerf/src/mcp_tools.rs and
// core_mcp.rs, the arguments refused by name and range as the real tools refuse them, the backtest that is
// offered only with read-only off, and every call in the panel's audit log and clients list.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SANDBOX_TOOLS, profileBucket, valueArea } from "../src/demo/mcp.ts";
import { loadScriptEngineSync } from "../src/demo/scriptEngine.ts";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = 1_795_800_000_000;

function rig(seed = 42, warmup = 600) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: warmup });
  sim.attach(() => {});
  let id = 0;
  const rpc = (method, params) => sim.mcpRpc({ jsonrpc: "2.0", id: (id += 1), method, ...(params === undefined ? {} : { params }) });
  const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
  /** a tool's data: the call went well and the structured content is the text of the answer */
  const data = (name, args = {}) => {
    const { status, body } = call(name, args);
    assert.equal(status, 200);
    assert.equal(body.result.isError, false, `${name} ${JSON.stringify(args)}: ${body.result.content?.[0]?.text}`);
    assert.deepEqual(JSON.parse(body.result.content[0].text), body.result.structuredContent, "the text is the data, pretty-printed");
    return body.result.structuredContent;
  };
  const failure = (name, args = {}) => {
    const { body } = call(name, args);
    assert.equal(body.result?.isError, true, `${name} ${JSON.stringify(args)} should have failed`);
    return body.result.content[0].text;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  return { sim, rpc, call, data, failure, run };
}

test("initialize names the server and the protocol, a notification gets no answer, and a message that is not a request is refused", () => {
  const { sim, rpc } = rig(42, 50);
  const start = rpc("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "kerf-inspector", version: "1.0.0" } });
  assert.equal(start.status, 200);
  assert.equal(start.body.jsonrpc, "2.0");
  assert.equal(start.body.id, 1);
  assert.equal(start.body.result.protocolVersion, "2025-03-26", "the client's version when the server speaks it");
  assert.equal(start.body.result.serverInfo.name, "kerf");
  assert.match(start.body.result.serverInfo.title, /simulated/, "the simulator says what it is");
  assert.match(start.body.result.instructions, /No tool places, changes or cancels an order/);
  assert.equal(rpc("initialize", { protocolVersion: "1999-01-01" }).body.result.protocolVersion, "2025-06-18", "the newest it has otherwise");
  assert.deepEqual(sim.mcpRpc({ jsonrpc: "2.0", method: "notifications/initialized" }), { status: 202, body: null }, "a notification is not answered");
  assert.equal(sim.mcpRpc([{ jsonrpc: "2.0", id: 1, method: "ping" }]).body.error.message, "batches are not supported: send one message at a time");
  assert.equal(sim.mcpRpc({ jsonrpc: "1.0", id: 1, method: "ping" }).status, 400);
  assert.deepEqual(rpc("ping").body.result, {});
  const unknown = rpc("sampling/createMessage");
  assert.equal(unknown.body.error.code, -32601);
  assert.match(unknown.body.error.message, /^method "sampling\/createMessage" is not served here$/);
  assert.deepEqual(rpc("resources/list").body.result, { resources: [] });
});

test("tools/list offers the five readers with closed schemas, and the backtest only once read-only is off", () => {
  const { sim, rpc } = rig(42, 50);
  const names = () => rpc("tools/list").body.result.tools.map((tool) => tool.name);
  assert.deepEqual(names(), SANDBOX_TOOLS.slice(0, 5).map((tool) => tool.name), "read-only is on by default");
  for (const tool of rpc("tools/list").body.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name}: a name the schema does not list is refused`);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  const coin = rpc("tools/list").body.result.tools[0].inputSchema;
  assert.deepEqual(coin.properties.levels, { type: "integer", minimum: 1, maximum: 20, default: 10, description: "book levels a side" });
  assert.deepEqual(coin.required, ["coin"]);
  assert.equal(sim.request("POST", "/api/mcp/config", { read_only: false }).body.ok, true);
  assert.deepEqual(names(), SANDBOX_TOOLS.map((tool) => tool.name));
  // the panel's view says what the simulated desk was started with, and still says the server is off
  const view = sim.request("GET", "/api/mcp").body.data;
  assert.equal(view.enabled, false);
  assert.equal(view.backtest_flag, true);
  assert.equal(sim.request("POST", "/api/mcp/config", { read_only: true }).body.ok, true);
  assert.equal(rpc("tools/call", { name: "run_script_backtest", arguments: { source: "plot_line('a', close)", coin: "BTC" } }).body.error.message, "switch read-only off in Setup -> MCP to offer backtests", "a tool that is not offered is not called");
});

test("the tools and the arguments of the sandbox are the real server's: the same names, the same arguments, in the order of mcp_tools.rs", () => {
  const source = path.join(UI, "../crates/kerf/src/mcp_tools.rs");
  if (!existsSync(source)) return;
  const text = readFileSync(source, "utf8");
  const real = [...text.matchAll(/name: "([a-z_]+)",\n\s+title:/g)].map((m) => m[1]);
  assert.deepEqual(real, SANDBOX_TOOLS.map((tool) => tool.name), "the six tools");
  // `only(args, &["coin", "levels"])` in each arm of `call`: the arguments a tool takes
  const taken = [...text.matchAll(/only\(\s*args,\s*&\[([^\]]*)\],?\s*\)/g)].map((m) => [...m[1].matchAll(/"([a-z_]+)"/g)].map((n) => n[1]));
  assert.equal(taken.length, 6);
  const { rpc, sim } = rig(42, 50);
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const tools = rpc("tools/list").body.result.tools;
  tools.forEach((tool, i) => assert.deepEqual(Object.keys(tool.inputSchema.properties), taken[i], `${tool.name}: its arguments`));
  // the bounds the server checks: levels 1..20, minutes 5..1440, limit 1..100, bars 50..5000
  for (const [tool, key, lo, hi] of [["get_market_microstructure", "levels", 1, 20], ["get_orderflow_profile", "minutes", 5, 1440], ["get_whale_activity", "limit", 1, 100], ["run_script_backtest", "bars", 50, 5000]]) {
    const property = tools.find((t) => t.name === tool).inputSchema.properties[key];
    assert.deepEqual([property.minimum, property.maximum], [lo, hi], `${tool}.${key}`);
    assert.ok(text.includes(`"minimum": ${lo}, "maximum": ${hi}`), `${tool}.${key} is the real bound`);
  }
});

test("get_market_microstructure: the book with running totals, the spread, the context of the market and the signals of its flow, as the core answers", () => {
  const { data, failure } = rig();
  const answer = data("get_market_microstructure", { coin: "BTC", levels: 5 });
  assert.deepEqual(Object.keys(answer), ["coin", "name", "network", "kind", "followed", "following_until_ms", "mid", "tick", "spread_bps", "mark", "oracle", "funding_1h_bps", "funding_apr_pct", "open_interest_usd", "day_volume_usd", "book", "flow", "note"]);
  assert.equal(answer.coin, "BTC");
  assert.equal(answer.kind, "perp");
  assert.equal(answer.network, "mainnet");
  assert.ok(answer.mid > 0 && answer.tick > 0 && answer.spread_bps > 0);
  assert.equal(answer.book.bids.length, 5);
  assert.equal(answer.book.asks.length, 5);
  assert.deepEqual(Object.keys(answer.book.bids[0]), ["px", "sz", "usd", "cum_usd"]);
  assert.ok(answer.book.bids[4].cum_usd > answer.book.bids[0].cum_usd, "running totals");
  assert.ok(answer.book.bids[0].px < answer.mid && answer.book.asks[0].px > answer.mid);
  assert.ok(answer.book.bids.every((level, i, all) => i === 0 || level.px < all[i - 1].px), "bids go down from the touch");
  assert.ok(Math.abs(answer.funding_apr_pct - answer.funding_1h_bps * 24 * 365 / 100) < 1e-6, "the yearly rate is the hourly one compounded by the core's formula");
  assert.ok(answer.flow === null || (typeof answer.flow.obi === "number" || answer.flow.obi === null), "the signals of micro.ts");
  assert.equal(data("get_market_microstructure", { coin: "BTC" }).book.bids.length, 10, "ten levels unless asked otherwise");
  assert.equal(data("get_market_microstructure", { coin: "HYPE/USDC" }).kind, "spot");
  assert.equal(data("get_market_microstructure", { coin: "HYPE/USDC" }).funding_1h_bps, null, "a spot market has no funding");
  assert.equal(data("get_market_microstructure", { coin: "xyz:NVDA" }).kind, "hip3_perp");
  // the tool's own refusals: its words, as a result the model can read
  assert.equal(failure("get_market_microstructure", { coin: "NOPE" }), "there is no market NOPE on mainnet");
  assert.equal(failure("get_market_microstructure", {}), "coin is a market name such as BTC, ETH or xyz:NVDA");
  assert.equal(failure("get_market_microstructure", { coin: "BTC", levels: 21 }), "levels is a whole number from 1 to 20");
  assert.equal(failure("get_market_microstructure", { coin: "BTC", levels: 2.5 }), "levels is a whole number from 1 to 20");
  assert.equal(failure("get_market_microstructure", { coin: "BTC", depth: 3 }), "unknown argument 'depth' (this tool takes: coin, levels)");
});

test("get_whale_activity: the large orders of the market with who did what, the accounts read, the liquidation zones and the scanner", () => {
  const { data, failure, run } = rig(42, 400);
  run(2_000);
  const answer = data("get_whale_activity", { coin: "BTC", limit: 5 });
  assert.deepEqual(Object.keys(answer), ["coin", "mid", "enabled", "large_orders", "accounts", "liquidation_zones", "scanner", "note"]);
  assert.equal(answer.coin, "BTC");
  assert.ok(answer.large_orders.length <= 5);
  for (const order of answer.large_orders) {
    assert.deepEqual(Object.keys(order), ["t_ms", "side", "usd", "px", "size", "prints", "account", "tag", "intent", "confirmed", "position_before", "position_after", "source"]);
    assert.ok(["buy", "sell"].includes(order.side));
  }
  assert.ok(Array.isArray(answer.liquidation_zones) && Array.isArray(answer.accounts));
  assert.equal(data("get_whale_activity").coin, data("get_whale_activity").coin, "the market the desk has selected when none is named");
  const big = data("get_whale_activity", { coin: "BTC", min_usd: 1e12 });
  assert.deepEqual(big.large_orders, [], "none that large");
  assert.equal(failure("get_whale_activity", { coin: "NOPE" }), "there is no market NOPE on mainnet");
  assert.equal(failure("get_whale_activity", { limit: 0 }), "limit is a whole number from 1 to 100");
  assert.equal(failure("get_whale_activity", { min_usd: -1 }), "min_usd is a number of at least 0");
});

test("get_orderflow_profile: totals, the cumulative delta by minute, the profile with its point of control, and the coverage of the recording", () => {
  const { sim, data, failure, run } = rig(42, 400);
  // the simulated recording holds the market it was asked to follow
  sim.request("POST", "/api/candles/watch", { coin: "BTC", interval: "1m" });
  run(1_500);
  const answer = data("get_orderflow_profile", { coin: "BTC", minutes: 30 });
  assert.deepEqual(Object.keys(answer), ["coin", "from_ms", "to_ms", "bucket", "mid", "totals", "cvd_by_minute", "volume_profile", "open_interest_profile", "coverage", "note"]);
  assert.equal(answer.to_ms - answer.from_ms, 30 * 60_000);
  assert.ok(answer.bucket > 0);
  assert.deepEqual(Object.keys(answer.totals), ["buy", "sell", "delta", "buy_usd", "sell_usd", "delta_usd", "trades", "units"]);
  assert.ok(Math.abs(answer.totals.delta - (answer.totals.buy - answer.totals.sell)) < 1e-4, "the delta is buying less selling");
  assert.deepEqual(Object.keys(answer.volume_profile), ["poc", "value_area_low", "value_area_high", "heaviest_levels"]);
  assert.ok(answer.volume_profile.heaviest_levels.length <= 12);
  for (const level of answer.volume_profile.heaviest_levels) assert.deepEqual(Object.keys(level), ["level", "buy", "sell", "delta"]);
  assert.deepEqual(Object.keys(answer.coverage), ["recorded_share", "intervals", "first_record_ms", "dropped_records", "truncated"]);
  assert.ok(answer.coverage.recorded_share >= 0 && answer.coverage.recorded_share <= 1);
  // with the bucket asked for
  assert.equal(data("get_orderflow_profile", { coin: "BTC", bucket: 5 }).bucket, 5);
  assert.equal(failure("get_orderflow_profile", { coin: "BTC", minutes: 4 }), "minutes is a whole number from 5 to 1440");
  assert.equal(failure("get_orderflow_profile", { coin: "BTC", bucket: 0 }), "bucket is a number above 0");
  assert.equal(failure("get_orderflow_profile", { coin: "NOPE" }), "there is no market NOPE on mainnet");
});

test("the profile's round step and value area are the core's: the cases of crates/kerf/src/mcp_tools.rs", () => {
  const near = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-9;
  assert.ok(near(profileBucket(60_000, 1), 50));
  assert.ok(near(profileBucket(3_000, 0.1), 2));
  assert.ok(near(profileBucket(25, 0.001), 0.02));
  assert.ok(near(profileBucket(25, 0.05), 0.05), "never under the tick");
  assert.ok(near(profileBucket(Number.NaN, 0.5), 0.5));
  const profile = [[100, 1, 0], [101, 2, 2], [102, 10, 10], [103, 3, 3], [104, 1, 0]];
  // 20 of 32 at the point of control, then the heavier neighbour (6 above against 4 below): 26 of 32 is over 70 %
  assert.deepEqual(valueArea(profile, 1), { poc: 102.5, low: 102, high: 104 });
  assert.equal(valueArea([], 1), null);
});

test("analyze_trade_journal and get_portfolio_risk: the paper desk's fills and positions, the stress test, and the engines at work", () => {
  const { sim, data, failure, run } = rig(42, 400);
  const quiet = data("analyze_trade_journal", { range: "session" });
  assert.deepEqual(Object.keys(quiet), ["range", "network", "mode", "analytics", "by_market", "skipped_lines"]);
  assert.equal(quiet.mode, "paper");
  assert.equal(data("analyze_trade_journal").range, "30d", "30 days unless asked otherwise");
  assert.equal(failure("analyze_trade_journal", { range: "forever" }), "range is session, 7d, 30d or all");
  assert.equal(failure("get_portfolio_risk", { coin: "BTC" }), "unknown argument 'coin' (this tool takes: no arguments)");
  const flat = data("get_portfolio_risk");
  assert.deepEqual(Object.keys(flat), ["network", "mode", "account", "account_value", "positions", "engines_working", "open_orders", "dead_mans_switch", "rules", "stress", "as_of_ms", "note"]);
  assert.deepEqual(flat.positions, []);
  assert.deepEqual(flat.rules, { count: 0, paused: false });
  // a position the paper desk takes is in the risk, and its fills in the journal
  sim.request("POST", "/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 2_400 && !sim.state().chases.every((c) => c.outcome); i += 1) sim.tick();
  run(5);
  const risk = data("get_portfolio_risk");
  assert.equal(risk.positions.length, 1);
  assert.equal(risk.positions[0].coin, "HYPE");
  assert.equal(risk.positions[0].side, "long");
  assert.ok(risk.positions[0].notional_usd > 0 && risk.as_of_ms > 0);
  assert.ok(risk.stress && typeof risk.stress === "object", "the stress test of every mark");
  const fills = data("analyze_trade_journal", { range: "session", coin: "HYPE" });
  assert.equal(fills.market.coin, "HYPE", "the market's own row");
  assert.ok(fills.by_market.rows.length >= 1);
  assert.match(data("analyze_trade_journal", { range: "session", coin: "NOPE" }).market.note, /no fills of this market in the range/);
});

test("run_script_backtest: the script engine of the sandbox runs the script over the simulated history and answers the report; a script that does not run says where", () => {
  loadScriptEngineSync();
  const { sim, rpc, call } = rig(42, 400);
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const source = "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))";
  const { status, body } = call("run_script_backtest", { source, coin: "BTC", interval: "5m", bars: 200 });
  assert.equal(status, 200);
  assert.equal(body.result.isError, false, body.result.content?.[0]?.text);
  const answer = body.result.structuredContent;
  assert.deepEqual(Object.keys(answer), ["market", "ok", "errors", "settings", "report", "note"]);
  assert.equal(answer.ok, true, JSON.stringify(answer.errors));
  assert.equal(answer.note, "a backtest over simulated history: it placed no order");
  assert.ok(answer.report && typeof answer.report === "object", "the report");
  assert.ok(Array.isArray(answer.report.trades) && answer.report.trades.length <= 25, "the trade list is cut to the first 25");
  assert.equal(answer.report.trades_shown, answer.report.trades.length);
  assert.ok(answer.report.trades_total >= answer.report.trades_shown, "and says how many there were");
  // a script that does not run is an answer, not a failure of the tool: `ok` is false and `errors` says where
  const broken = call("run_script_backtest", { source: "enter_long(", coin: "BTC" });
  assert.equal(broken.body.result.isError, false);
  assert.equal(broken.body.result.structuredContent.ok, false);
  assert.ok(broken.body.result.structuredContent.errors.line >= 1, "and says where");
  assert.equal(call("run_script_backtest", { coin: "BTC" }).body.result.content[0].text, "source is the script's text");
  assert.equal(call("run_script_backtest", { source, coin: "BTC", interval: "2m" }).body.result.content[0].text, "interval is 1m, 5m, 15m, 30m, 1h or 4h, not 2m");
  assert.equal(rpc("tools/call", { name: "no_such_tool", arguments: {} }).body.error.message, 'there is no tool "no_such_tool"');
  assert.equal(rpc("tools/call", { name: "get_portfolio_risk", arguments: [] }).body.error.message, "arguments must be an object");
});

test("every call but a ping is in the audit log of the panel, newest first, with the client that initialized and how it went; the clients list names it", () => {
  const { sim, rpc, call } = rig(42, 50);
  assert.deepEqual(sim.request("GET", "/api/mcp").body.data.audit, [], "nothing before a call");
  rpc("initialize", { clientInfo: { name: "kerf-inspector", version: "1.0.0" } });
  rpc("tools/list");
  rpc("ping");
  call("get_market_microstructure", { coin: "BTC" });
  call("get_market_microstructure", { coin: "NOPE" });
  rpc("tools/call", { name: "nope", arguments: {} });
  const view = sim.request("GET", "/api/mcp").body.data;
  assert.equal(view.audit.length, 5, "the ping is not written");
  assert.deepEqual(view.audit.map((row) => [row.method, row.tool, row.ok]), [["tools/call", "nope", false], ["tools/call", "get_market_microstructure", false], ["tools/call", "get_market_microstructure", true], ["tools/list", null, true], ["initialize", null, true]]);
  assert.equal(view.audit[2].args, '{"coin":"BTC"}');
  assert.equal(view.audit[1].error, "there is no market NOPE on mainnet");
  assert.ok(view.audit.every((row) => row.client === "kerf-inspector" && row.transport === "http" && row.bytes > 0 && row.ms >= 0));
  assert.deepEqual(view.clients.map((client) => [client.name, client.version, client.transport]), [["kerf-inspector", "1.0.0", "http"]]);
  assert.equal(view.enabled, false, "and the server switch stays off in the sandbox");
  assert.match(sim.request("POST", "/api/mcp/config", { enabled: true }).body.error, /does not run in this browser sandbox/);
  assert.match(sim.request("POST", "/api/mcp/token").body.error, /There is no token to copy\./);
});

test("the simulated market answers the same way for the same seed, and a stopped engine answers nothing", () => {
  const a = rig(7, 200).data("get_market_microstructure", { coin: "ETH" });
  const b = rig(7, 200).data("get_market_microstructure", { coin: "ETH" });
  assert.deepEqual(a, b);
  const { sim, rpc } = rig(42, 50);
  sim.request("POST", "/api/quit");
  assert.equal(rpc("tools/list").status, 503);
  assert.equal(TICK_MS > 0, true);
});
