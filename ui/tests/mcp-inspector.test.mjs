// The MCP Inspector's own logic: the fields a tool's JSON Schema makes, the arguments a filled form makes
// (and what is wrong with a form that cannot be sent), the JSON-RPC messages, and how an answer is read.
// Run against the schemas of the desk's six tools (crates/kerf/src/mcp_tools.rs), so a schema the server
// really sends is a schema the form can draw. No DOM and no React.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  INSPECTOR_CLIENT,
  TREE_SHOWN,
  answerBytes,
  buildArguments,
  callParams,
  collapsedText,
  elapsedText,
  fieldHint,
  fieldsOf,
  initialDraft,
  initializeParams,
  leafText,
  offered,
  outcomeOf,
  problemsLine,
  rpcFailure,
  rpcRequest,
  startsOpen,
  toolsOf,
  treeKind,
} from "../src/mcpInspector.ts";
import { SANDBOX_TOOLS } from "../src/demo/mcp.ts";
import { DemoDesk } from "../src/demo/sim.ts";

const microstructure = {
  type: "object",
  properties: {
    coin: { type: "string", description: "the market as Hyperliquid names it" },
    levels: { type: "integer", minimum: 1, maximum: 20, default: 10, description: "book levels a side" },
  },
  required: ["coin"],
  additionalProperties: false,
};
const orderflow = {
  type: "object",
  properties: { coin: { type: "string" }, minutes: { type: "integer", minimum: 5, maximum: 1440, default: 60 }, bucket: { type: "number", exclusiveMinimum: 0 } },
  required: ["coin"],
  additionalProperties: false,
};
const journal = { type: "object", properties: { range: { type: "string", enum: ["session", "7d", "30d", "all"], default: "30d" }, coin: { type: "string" } }, additionalProperties: false };
const backtest = {
  type: "object",
  properties: {
    source: { type: "string", description: "the KERF Script" },
    coin: { type: "string" },
    interval: { type: "string", enum: ["1m", "5m", "15m", "30m", "1h"], default: "15m" },
    bars: { type: "integer", minimum: 50, maximum: 5000, default: 500 },
    inputs: { type: "object", additionalProperties: { type: "number" } },
    config: { type: "object", properties: { use_funding: { type: "boolean" } }, additionalProperties: false },
  },
  required: ["source", "coin"],
  additionalProperties: false,
};

test("a schema makes one field per property, of the kind its type says, with the bounds and the default in words", () => {
  const fields = fieldsOf(microstructure);
  assert.deepEqual(fields.map((f) => [f.name, f.kind, f.required, f.initial]), [["coin", "text", true, ""], ["levels", "integer", false, "10"]]);
  assert.equal(fields[1].range, "from 1 to 20, default 10");
  assert.equal(fieldHint(fields[1]), "book levels a side - integer · from 1 to 20, default 10 · optional");
  assert.equal(fieldsOf(orderflow)[2].range, "above 0", "an exclusive minimum is 'above'");
  assert.deepEqual(fieldsOf(journal).map((f) => [f.name, f.kind, f.options]), [["range", "enum", ["session", "7d", "30d", "all"]], ["coin", "text", []]]);
  assert.equal(fieldHint(fieldsOf(journal)[0]), "one of session, 7d, 30d, all · default 30d · optional");
  // an object (and a field of a kind the form has no control for) is a box of JSON; a script is a long text
  const fieldsOfBacktest = fieldsOf(backtest);
  assert.deepEqual(fieldsOfBacktest.map((f) => f.kind), ["text", "text", "enum", "integer", "json", "json"]);
  assert.equal(fieldsOfBacktest[0].long, true, "the script gets a box of its own");
  assert.equal(fieldsOfBacktest[1].long, false);
  assert.equal(fieldsOf({ type: "object", properties: { on: { type: "boolean" }, odd: { oneOf: [{ type: "string" }] }, maybe: { type: ["number", "null"] } } }).map((f) => f.kind).join(), "boolean,json,number");
  assert.deepEqual(fieldsOf(undefined), []);
  assert.deepEqual(fieldsOf({ type: "object", properties: {}, additionalProperties: false }), [], "a tool with no arguments has no field");
});

test("the form starts at the schema's defaults, and a form that is only filled in where it must be makes the arguments it means", () => {
  const fields = fieldsOf(microstructure);
  const draft = initialDraft(fields);
  assert.deepEqual(draft, { coin: "", levels: "10" });
  const empty = buildArguments(microstructure, fields, draft);
  assert.deepEqual(empty, { ok: false, problems: [{ field: "coin", message: "is required" }] });
  assert.equal(problemsLine(empty.problems), "coin: is required");
  const done = buildArguments(microstructure, fields, { ...draft, coin: "BTC" });
  assert.deepEqual(done, { ok: true, args: { coin: "BTC", levels: 10 } });
  // an optional field left empty is left out, not sent as an empty string: the tool's own default stands
  assert.deepEqual(buildArguments(microstructure, fields, { coin: "ETH", levels: "" }), { ok: true, args: { coin: "ETH" } });
  assert.deepEqual(buildArguments(journal, fieldsOf(journal), initialDraft(fieldsOf(journal))), { ok: true, args: { range: "30d" } });
  assert.deepEqual(buildArguments({ type: "object", properties: {} }, [], {}), { ok: true, args: {} });
});

test("a number is checked against its schema before anything is sent: whole numbers, the range, an exclusive bound", () => {
  const fields = fieldsOf(microstructure);
  const bad = (levels) => buildArguments(microstructure, fields, { coin: "BTC", levels });
  assert.deepEqual(bad("0").problems, [{ field: "levels", message: "must be from 1 to 20" }]);
  assert.deepEqual(bad("21").problems, [{ field: "levels", message: "must be from 1 to 20" }]);
  assert.deepEqual(bad("2.5").problems, [{ field: "levels", message: "must be a whole number" }]);
  assert.deepEqual(bad("ten").problems, [{ field: "levels", message: "must be a whole number" }]);
  assert.deepEqual(bad("1e2").problems, [{ field: "levels", message: "must be a whole number" }], "an integer field takes digits");
  assert.deepEqual(bad(" 7 "), { ok: true, args: { coin: "BTC", levels: 7 } });
  const flow = fieldsOf(orderflow);
  const price = (bucket) => buildArguments(orderflow, flow, { coin: "BTC", minutes: "60", bucket });
  assert.deepEqual(price("0").problems, [{ field: "bucket", message: "must be above 0" }], "zero is not above zero");
  assert.deepEqual(price("-1").problems, [{ field: "bucket", message: "must be above 0" }]);
  assert.deepEqual(price("0.5"), { ok: true, args: { coin: "BTC", minutes: 60, bucket: 0.5 } });
  assert.deepEqual(price("1e-3"), { ok: true, args: { coin: "BTC", minutes: 60, bucket: 0.001 } });
  assert.deepEqual(price("abc").problems, [{ field: "bucket", message: "must be a number" }]);
});

test("an enum takes only its choices, an object field is read as JSON and must be an object, and every problem is listed by field", () => {
  const fields = fieldsOf(backtest);
  const form = (patch) => ({ ...initialDraft(fields), source: "plot_line('x', close)", coin: "BTC", ...patch });
  assert.deepEqual(buildArguments(backtest, fields, form({})), { ok: true, args: { source: "plot_line('x', close)", coin: "BTC", interval: "15m", bars: 500 } });
  assert.deepEqual(buildArguments(backtest, fields, form({ interval: "2m" })).problems, [{ field: "interval", message: "must be one of 1m, 5m, 15m, 30m, 1h" }]);
  assert.deepEqual(buildArguments(backtest, fields, form({ inputs: '{"n": 5}', config: '{"use_funding": false}' })).args, { source: "plot_line('x', close)", coin: "BTC", interval: "15m", bars: 500, inputs: { n: 5 }, config: { use_funding: false } });
  assert.match(buildArguments(backtest, fields, form({ inputs: "{n: 5}" })).problems[0].message, /^is not valid JSON \(/);
  assert.deepEqual(buildArguments(backtest, fields, form({ inputs: "[1, 2]" })).problems, [{ field: "inputs", message: "must be a JSON object, like {}" }]);
  assert.deepEqual(buildArguments(backtest, fields, form({ config: "5" })).problems, [{ field: "config", message: "must be a JSON object, like {}" }]);
  // the script is text as it is typed: not trimmed, not turned into anything
  assert.equal(buildArguments(backtest, fields, form({ source: "  a\nb  " })).args.source, "  a\nb  ");
  const all = buildArguments(backtest, fields, { ...initialDraft(fields), bars: "49", inputs: "x" });
  assert.deepEqual(all.problems.map((p) => p.field), ["source", "coin", "bars", "inputs"]);
  assert.equal(problemsLine(all.problems), "source: is required (and 3 more)");
  // a required choice that is not made says so; a boolean is true or false
  const needed = { type: "object", properties: { side: { type: "string", enum: ["buy", "sell"] }, on: { type: "boolean" } }, required: ["side", "on"] };
  const needFields = fieldsOf(needed);
  assert.deepEqual(buildArguments(needed, needFields, initialDraft(needFields)).problems, [{ field: "side", message: "choose one" }, { field: "on", message: "choose one" }]);
  assert.deepEqual(buildArguments(needed, needFields, { side: "sell", on: "false" }), { ok: true, args: { side: "sell", on: false } });
});

test("a text field keeps its length limits and a number enum keeps its type", () => {
  const schema = { type: "object", properties: { name: { type: "string", minLength: 2, maxLength: 5 }, step: { enum: [1, 2, 5] } } };
  const fields = fieldsOf(schema);
  assert.equal(fields[0].range, "at least 2 characters, at most 5");
  assert.deepEqual(buildArguments(schema, fields, { name: "a", step: "" }).problems, [{ field: "name", message: "needs at least 2 characters" }]);
  assert.deepEqual(buildArguments(schema, fields, { name: "abcdef", step: "" }).problems, [{ field: "name", message: "is longer than 5 characters" }]);
  assert.deepEqual(buildArguments(schema, fields, { name: "ab", step: "5" }), { ok: true, args: { name: "ab", step: 5 } }, "the enum's own value, not its text");
});

test("the messages are JSON-RPC 2.0, and the Inspector says who it is when it starts", () => {
  assert.deepEqual(rpcRequest(3, "tools/list"), { jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(rpcRequest(4, "tools/call", callParams("get_portfolio_risk", {})), { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_portfolio_risk", arguments: {} } });
  assert.equal(initializeParams().clientInfo, INSPECTOR_CLIENT);
  assert.equal(INSPECTOR_CLIENT.name, "kerf-inspector");
  assert.match(initializeParams().protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
});

test("the tools of a list are read with their schemas, and only the ones the desk's view says are on are offered, in the view's order", () => {
  const body = { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "get_market_microstructure", title: "Market microstructure", description: "d", inputSchema: microstructure }, { name: "analyze_trade_journal", description: "j" }, { nonsense: true }, "x"] } };
  const tools = toolsOf(body);
  assert.deepEqual(tools.map((t) => [t.name, t.title]), [["get_market_microstructure", "Market microstructure"], ["analyze_trade_journal", "analyze_trade_journal"]]);
  assert.deepEqual(tools[1].inputSchema, { type: "object", properties: {} }, "no schema: no field");
  assert.deepEqual(toolsOf({ result: {} }), []);
  assert.deepEqual(toolsOf(null), []);
  assert.deepEqual(offered(tools, ["analyze_trade_journal"]).map((t) => t.name), ["analyze_trade_journal"]);
  assert.deepEqual(offered(tools, ["analyze_trade_journal", "get_whale_activity", "get_market_microstructure"]).map((t) => t.name), ["analyze_trade_journal", "get_market_microstructure"], "a tool the list does not have is not offered");
  assert.deepEqual(offered(tools, []).map((t) => t.name), []);
  assert.deepEqual(offered(tools, null).map((t) => t.name), ["get_market_microstructure", "analyze_trade_journal"], "the sandbox has no view of its own: the list is the list");
});

test("an answer is read as the data of the tool, the tool's own error, a JSON-RPC error, or a refusal of the server", () => {
  const data = { coin: "BTC", mid: 60000.5, levels: [1, 2] };
  const good = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: false } };
  assert.deepEqual(outcomeOf(200, good), { kind: "ok", value: data, text: JSON.stringify(data, null, 2) });
  // no structured content: the text is read as JSON, and kept as text when it is not
  assert.deepEqual(outcomeOf(200, { result: { content: [{ type: "text", text: '{"a":1}' }] } }).value, { a: 1 });
  assert.deepEqual(outcomeOf(200, { result: { content: [{ type: "text", text: "plain words" }] } }), { kind: "ok", value: "plain words", text: "plain words" });
  assert.deepEqual(outcomeOf(200, { result: { content: [{ type: "text", text: "there is no market NOPE on mainnet" }], isError: true } }), { kind: "tool-error", text: "there is no market NOPE on mainnet" });
  assert.equal(outcomeOf(200, { result: { isError: true } }).text, "the tool failed and said nothing");
  assert.deepEqual(outcomeOf(200, { error: { code: -32602, message: "there is no tool \"x\"" } }), { kind: "rpc-error", text: 'there is no tool "x" (code -32602)' });
  assert.deepEqual(outcomeOf(403, { error: { code: -32001, message: "MCP is off in this desk: switch it on in Setup -> MCP" } }), { kind: "refused", text: "MCP is off in this desk: switch it on in Setup -> MCP" });
  assert.equal(outcomeOf(401, { error: { code: -32001, message: "unauthorized" } }).kind, "refused");
  assert.equal(outcomeOf(502, null).kind, "unreadable");
  assert.equal(outcomeOf(200, {}).kind, "unreadable");
  assert.equal(rpcFailure(200, { result: { tools: [] } }), null);
  assert.equal(rpcFailure(403, { error: { message: "MCP is off" } }), "MCP is off");
  assert.match(rpcFailure(200, "x"), /not JSON/);
  assert.match(rpcFailure(200, {}), /holds no result/);
});

test("the size and the time of a call are said short; the tree of an answer says what is inside a node that is closed", () => {
  assert.equal(answerBytes({ a: "é" }), new TextEncoder().encode('{"a":"é"}').length, "bytes, not characters");
  assert.equal(elapsedText(42.4), "42 ms");
  assert.equal(elapsedText(1234), "1.2 s");
  assert.equal(elapsedText(-3), "0 ms");
  assert.deepEqual([{}, [], [1], { a: 1, b: 2 }, "s", 1, true, null].map(treeKind), ["object", "array", "array", "object", "string", "number", "boolean", "null"]);
  assert.deepEqual([{}, [], [1], [1, 2], { a: 1 }, { a: 1, b: 2 }, 5].map(collapsedText), ["{ }", "[ ]", "[ 1 item ]", "[ 2 items ]", "{ 1 key }", "{ 2 keys }", ""]);
  assert.equal(leafText("a\"b"), '"a\\"b"');
  assert.equal(leafText(null), "null");
  assert.equal(leafText(undefined), "null");
  assert.deepEqual([0, 1, 2, 3].map(startsOpen), [true, true, false, false]);
  assert.equal(TREE_SHOWN, 100);
});

test("the sandbox's simulator offers the same tools with schemas the form can draw: every property has a field, and the fields make valid arguments", () => {
  const sim = new DemoDesk({ seed: 42, now: 1_795_800_000_000, warmupTicks: 100 });
  // read-only off: the backtest is offered as well, and `tools/list` names the six tools of the desk
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const listed = toolsOf(sim.mcpRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }).body);
  assert.deepEqual(listed.map((t) => t.name), SANDBOX_TOOLS.map((t) => t.name));
  for (const tool of listed) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name}: closed`);
    const fields = fieldsOf(tool.inputSchema);
    assert.deepEqual(fields.map((f) => f.name), Object.keys(tool.inputSchema.properties ?? {}), tool.name);
    // a form with every required field given and nothing else makes arguments the schema accepts
    const draft = initialDraft(fields);
    for (const field of fields.filter((f) => f.required)) draft[field.name] = field.name === "coin" ? "BTC" : "x";
    assert.equal(buildArguments(tool.inputSchema, fields, draft).ok, true, tool.name);
  }
});
