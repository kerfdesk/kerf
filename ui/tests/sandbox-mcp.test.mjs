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
  // a client that was told a session by `initialize` sends it back with everything it asks afterwards
  let session = null;
  const rpc = (method, params) => {
    const answer = sim.mcpRpc({ jsonrpc: "2.0", id: (id += 1), method, ...(params === undefined ? {} : { params }) }, session);
    if (method === "initialize" && answer.session) session = answer.session;
    return answer;
  };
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
  assert.equal(start.body.result.serverInfo.title, "KERF desk (an agent proposes, a person confirms, simulated)", "the real server's name, and the simulator says what it is");
  assert.match(start.body.result.instructions, /No tool places, changes or cancels an order: propose_order only puts a proposal in the desk's queue, and a person confirms or rejects it\./);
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

test("tools/list offers the seven readers with closed schemas, and the backtest only once read-only is off", () => {
  const { sim, rpc } = rig(42, 50);
  const names = () => rpc("tools/list").body.result.tools.map((tool) => tool.name);
  assert.deepEqual(names(), SANDBOX_TOOLS.slice(0, 7).map((tool) => tool.name), "read-only is on by default");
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
  assert.deepEqual(real, SANDBOX_TOOLS.map((tool) => tool.name), "the thirteen tools (v1.2.3: propose_order, get_proposals and get_agent_scorecard, then propose_theme and propose_layout; v1.3: estimate_cost and explain_fill)");
  // `only(args, &["coin", "levels"])` in each arm of `call` (for propose_order in `propose_params`): the arguments a tool takes
  const onlyAfter = (anchor) => {
    const at = text.indexOf(anchor);
    assert.ok(at >= 0, anchor);
    return [...(/only\(\s*args,\s*&\[([^\]]*)\],?\s*\)/.exec(text.slice(at))[1].matchAll(/"([a-z_]+)"/g))].map((n) => n[1]);
  };
  const taken = real.map((name) => onlyAfter(name === "propose_order" ? "fn propose_params" : `"${name}" => {`));
  assert.equal(taken.length, 13);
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
  assert.equal(call("run_script_backtest", { source, coin: "BTC", interval: "2m" }).body.result.content[0].text, "interval is 1m, 5m, 15m, 30m, 1h, 4h or 1d, not 2m");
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

test("propose_order and get_proposals (v1.2.3): offered only with read-only off, the answers of the real tools, the proposal waits in the queue the page reads", () => {
  const { sim, rpc, call, data, failure } = rig(42, 50);
  rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "cursor", version: "1.0.0" } });
  const names = () => rpc("tools/list").body.result.tools.map((tool) => tool.name);
  assert.ok(!names().includes("propose_order") && !names().includes("get_proposals"), "read-only is on by default: no proposal tool is listed");
  const off = "switch read-only off in Setup -> MCP to let an agent propose orders (a person still confirms each one at the desk)";
  assert.equal(call("propose_order", { coin: "BTC", side: "buy", size_usd: 20 }).body.error.message, off, "a tool that is not offered is not called");
  assert.equal(call("get_proposals", {}).body.error.message, off);
  assert.equal(sim.proposals.view().pending.length, 0);
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const tools = rpc("tools/list").body.result.tools;
  const propose = tools.find((tool) => tool.name === "propose_order");
  // the one tool that asks for something says so: readOnlyHint false, never destructive
  assert.deepEqual(propose.annotations, { title: "Propose an order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.equal(tools.find((tool) => tool.name === "get_proposals").annotations.readOnlyHint, true);
  assert.deepEqual(propose.inputSchema.required, ["coin", "side", "size_usd"]);
  assert.equal(propose.inputSchema.additionalProperties, false);
  // a proposal: pending, its id, when it expires, an estimate, and what happens next
  const answer = data("propose_order", { coin: "BTC", side: "buy", size_usd: 20, reason: "test", ttl_seconds: 30 });
  assert.match(answer.proposal_id, /^pr-[0-9a-f]{8}$/);
  assert.deepEqual([answer.status, answer.method, answer.expires_in_s, answer.decided_by, answer.task_id, answer.needs_double_confirm], ["pending", "smart_maker", 30, null, null, false]);
  assert.equal(answer.estimate.available, true);
  assert.match(answer.note, /^proposed, not placed: a person confirms it at the desk/);
  // it is in the queue the page reads, under the name the client gave
  const waiting = sim.proposals.view().pending;
  assert.deepEqual(waiting.map((p) => [p.id, p.label, p.reason]), [[answer.proposal_id, "mcp:cursor", "test"]]);
  // the agent reads its own proposals' status, and only its own
  const mine = data("get_proposals", {});
  assert.deepEqual(mine.proposals.map((p) => [p.id, p.status]), [[answer.proposal_id, "pending"]]);
  assert.equal(mine.note, "status only: an agent cannot confirm or reject; a person does at the desk");
  assert.deepEqual(data("get_proposals", { id: "pr-00000000" }).proposals, []);
  sim.request("POST", `/api/proposals/${answer.proposal_id}/reject`, {});
  assert.deepEqual(data("get_proposals", {}).proposals.map((p) => [p.status, p.decided_by]), [["rejected", "desk"]]);
  // the limits refuse with a code and the words of the limit; the arguments are refused by name and range
  // the urgency of a Smart Maker, refused in the words of the core where it cannot be
  assert.equal(answer.urgency, null, "passive, the default, is not named");
  assert.equal(data("propose_order", { coin: "HYPE", side: "buy", size_usd: 20, urgency: "normal" }).urgency, "normal");
  assert.match(failure("propose_order", { coin: "SOL", side: "buy", size_usd: 20, urgency: "now" }), /urgency is passive, normal or urgent/);
  assert.match(failure("propose_order", { coin: "SOL", side: "buy", size_usd: 20, method: "limit", limit_price: 1, urgency: "urgent" }), /urgency is only for method smart_maker: a limit order rests at its price/);
  assert.match(failure("propose_order", { coin: "BTC", side: "buy", size_usd: 250 }), /^limit_per_proposal: this proposal is \$250\.00, above the \$100\.00 limit per proposal/);
  assert.equal(failure("propose_order", { coin: "BTC", side: "hold", size_usd: 20 }), "side is buy or sell");
  assert.equal(failure("propose_order", { coin: "BTC", side: "buy", size_usd: 20, ttl_seconds: 2 }), "ttl_seconds is a whole number from 5 to 300");
  assert.equal(failure("propose_order", { coin: "BTC", side: "buy", size_usd: 20, qty: 1 }), "unknown argument 'qty' (this tool takes: coin, side, size_usd, method, limit_price, stop_price, urgency, reason, ttl_seconds)");
  assert.equal(failure("get_proposals", { limit: 51 }), "limit is a whole number from 1 to 50");
  // PAPER with Auto-confirm on: confirmed at once, the paper order is working; it never goes through a tool of the agent
  sim.request("POST", "/api/proposals/settings", { auto_confirm_paper: true });
  const auto = data("propose_order", { coin: "ETH", side: "buy", size_usd: 20 });
  assert.deepEqual([auto.status, auto.decided_by], ["executed", "auto_paper"]);
  assert.ok(Number.isInteger(auto.task_id));
  assert.match(auto.note, /^proposed and confirmed by the desk's PAPER auto-confirm/);
  // the audit log has the calls
  assert.ok(sim.request("GET", "/api/mcp").body.data.audit.some((row) => row.tool === "propose_order" && row.ok));
  assert.equal(call("propose_order", {}).body.result.isError, true);
});

// ---- 1.2.3 B4: an agent's name belongs to its session, and the kill switches hold the proposal bus

const initialize = (sim, name, session = null) => sim.mcpRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name, version: "1" } } }, session);
const propose = (sim, session, coin, id = 2) => sim.mcpRpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "propose_order", arguments: { coin, side: "buy", size_usd: 20, reason: "session test" } } }, session);
const waiting = (sim) => sim.request("GET", "/api/proposals").body.data.pending.map((p) => [p.coin, p.client]).sort();

test("a client's name belongs to its session: two agents interleaved are told apart, an unknown or idle session answers 404, a client without one is named apart", () => {
  const { sim } = rig(42, 50);
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const one = initialize(sim, "agent-one");
  const two = initialize(sim, "agent-two");
  assert.match(one.session, /^[0-9a-f]{32}$/, "initialize names a session (the Mcp-Session-Id header of the real transport)");
  assert.notEqual(one.session, two.session);
  // agent-two initialized last, and each call is still its own
  assert.equal(propose(sim, one.session, "BTC").body.result.isError, false);
  assert.equal(propose(sim, two.session, "ETH").body.result.isError, false);
  assert.equal(propose(sim, one.session, "HYPE").body.result.isError, false);
  assert.deepEqual(waiting(sim), [["BTC", "agent-one"], ["ETH", "agent-two"], ["HYPE", "agent-one"]]);
  const mine = (session) => sim.mcpRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_proposals", arguments: {} } }, session).body.result.structuredContent.proposals.length;
  assert.deepEqual([mine(one.session), mine(two.session)], [2, 1]);
  const card = sim.mcpRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_agent_scorecard", arguments: { range: "all" } } }, one.session).body.result.structuredContent;
  assert.equal(card.agent, "mcp:agent-one");
  // the audit and the clients list carry the session's name
  const audit = sim.request("GET", "/api/mcp").body.data.audit;
  assert.deepEqual(audit.filter((row) => row.method === "tools/call" && row.tool === "propose_order").map((row) => row.client).sort(), ["agent-one", "agent-one", "agent-two"]);
  // an id the desk does not know: 404, for every kind of request, and nothing is taken
  const made = "0123456789abcdef0123456789abcdef";
  for (const message of [{ jsonrpc: "2.0", id: 5, method: "tools/list" }, { jsonrpc: "2.0", id: 6, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }]) {
    const answer = sim.mcpRpc(message, made);
    assert.equal(answer.status, 404);
    assert.match(answer.body.error.message, /initialize again/);
  }
  assert.equal(propose(sim, made, "BTC").status, 404);
  assert.equal(waiting(sim).length, 3);
  // a session nobody used for too long is gone; the client initializes again and carries on
  sim.mcp.ageSessions(6 * 3_600_000 + 1);
  assert.equal(sim.mcpRpc({ jsonrpc: "2.0", id: 7, method: "tools/list" }, one.session).status, 404);
  const again = initialize(sim, "agent-one", one.session);
  assert.equal(again.status, 200);
  assert.notEqual(again.session, one.session, "initialize ignores an id it is given and opens a new session");
  // no id at all: still served, under a name that is nobody else's (the markets are free again: agents share the one place of a market)
  for (const p of sim.proposals.view().pending) sim.request("POST", `/api/proposals/${p.id}/reject`, {});
  assert.deepEqual(waiting(sim), []);
  const bare = propose(sim, null, "HYPE", 8);
  assert.equal(bare.status, 200);
  assert.ok(waiting(sim).some(([coin, client]) => coin === "HYPE" && client === "unknown (no session)"));
  // the name is cleaned and bounded
  const evil = initialize(sim, "x\u202Eevil\nname with a very long tail that goes on and on and on and on");
  propose(sim, evil.session, "ETH", 9);
  const shown = waiting(sim).find(([coin, client]) => coin === "ETH" && client !== "agent-two")[1];
  assert.ok(shown.length <= 40 && !/[\u202E\n]/.test(shown), shown);
});

test("a kill switch holds the proposal bus of a desk where an agent may propose, with its reason, until the one RESUME BOTS", () => {
  const { sim } = rig(42, 50);
  const session = initialize(sim, "agent-one").session;
  // read-only on: nobody may propose, so there is nothing for the kill switch to hold
  sim.request("POST", "/api/cancel-all", {});
  assert.equal(sim.bots.message().paused, false);
  sim.request("POST", "/api/mcp/config", { read_only: false });
  assert.equal(propose(sim, session, "BTC").body.result.isError, false);
  for (const press of ["CANCEL ALL", "FLATTEN ALL"]) {
    sim.request("POST", press === "CANCEL ALL" ? "/api/cancel-all" : "/api/flatten-all", {});
    const bots = sim.bots.message();
    assert.equal(bots.paused, true, press);
    assert.equal(bots.pause.reason, "kill_switch");
    assert.match(bots.pause.text, new RegExp(`^${press} was pressed: the kill switch holds the agents' proposals until RESUME BOTS`));
    assert.equal(sim.request("GET", "/api/proposals").body.data.bots_paused, true);
    const refused = propose(sim, session, "BTC");
    assert.equal(refused.body.result.isError, true);
    assert.match(refused.body.result.content[0].text, new RegExp(`^bots_paused: PAUSE BOTS is on.*Why it is on: ${press} was pressed`));
    // the one way back
    assert.equal(sim.request("POST", "/api/bots/resume", {}).body.ok, true);
    assert.equal(sim.bots.message().paused, false);
    assert.equal(propose(sim, session, "BTC").body.result.isError, false, press);
  }
});
