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
  inspectorChannel,
  jsonAbout,
  leafText,
  offered,
  outcomeOf,
  problemSentence,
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
  assert.equal(problemsLine(empty.problems), "coin is required");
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
  assert.match(buildArguments(backtest, fields, form({ inputs: "{n: 5}" })).problems[0].message, /^is not valid JSON: /);
  assert.deepEqual(buildArguments(backtest, fields, form({ inputs: "[1, 2]" })).problems, [{ field: "inputs", message: "must be a JSON object, like {}" }]);
  assert.deepEqual(buildArguments(backtest, fields, form({ config: "5" })).problems, [{ field: "config", message: "must be a JSON object, like {}" }]);
  // the script is text as it is typed: not trimmed, not turned into anything
  assert.equal(buildArguments(backtest, fields, form({ source: "  a\nb  " })).args.source, "  a\nb  ");
  const all = buildArguments(backtest, fields, { ...initialDraft(fields), bars: "49", inputs: "x" });
  assert.deepEqual(all.problems.map((p) => p.field), ["source", "coin", "bars", "inputs"]);
  assert.equal(problemsLine(all.problems), "source is required (and 3 more)");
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
  // read-only off: the backtest and the two proposal tools are offered as well, and `tools/list` names the eight tools of the desk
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
    // (an argument that is a structure is a box of JSON: what a person types there is JSON of the shape the schema asks for)
    for (const field of fields.filter((f) => f.required)) draft[field.name] = field.name === "coin" ? "BTC" : field.kind === "enum" ? field.options[0] : field.kind === "number" || field.kind === "integer" ? "20" : field.kind === "boolean" ? "true" : field.kind === "json" ? (field.jsonType === "array" ? "[]" : "{}") : "x";
    const built = buildArguments(tool.inputSchema, fields, draft);
    assert.equal(built.ok, true, `${tool.name}: ${built.ok ? "" : problemsLine(built.problems)}`);
    // and a tool that takes a structure sends it as one
    for (const field of fields.filter((f) => f.required && f.kind === "json")) assert.deepEqual(built.args[field.name], field.jsonType === "array" ? [] : {}, `${tool.name}: ${field.name} goes as JSON, not as text`);
  }
});

test("an argument that is a structure the form has no fields for (a theme, a layout) is a box of JSON that says what the schema says of it: its words, its keys, the keys it needs", () => {
  const sim = new DemoDesk({ seed: 42, now: 1_795_800_000_000, warmupTicks: 100 });
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const tools = toolsOf(sim.mcpRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }).body);
  const theme = fieldsOf(tools.find((t) => t.name === "propose_theme").inputSchema);
  assert.deepEqual(theme.map((f) => [f.name, f.kind, f.required]), [["theme", "json", true], ["reason", "text", false], ["ttl_seconds", "integer", false]]);
  const [box] = theme;
  assert.deepEqual([box.jsonType, box.wide, box.long], ["object", true, false], "an object with keys of its own gets the whole row and a tall box");
  assert.match(box.description, /^the theme, as the theme file holds it/);
  assert.equal(box.shape, "keys: name, author, colors, chart, fonts, shape, borders, panels, background, effects (no others)", "every key the form cannot draw a field for is named, and that there are no others");
  assert.equal(jsonAbout(box), `${box.description} - ${box.shape}`, "the words under the box: the schema's own, then the shape");
  assert.equal(fieldHint(box), `${box.description} - JSON · required`, "the tooltip says it is JSON");
  assert.equal(box.initial, "", "nothing is made up for a person to send");
  // a layout names the key it needs
  const layout = fieldsOf(tools.find((t) => t.name === "propose_layout").inputSchema)[0];
  assert.deepEqual([layout.name, layout.kind, layout.jsonType, layout.wide], ["layout", "json", "object", false], "no keys named: a small box");
  assert.match(layout.shape, /^needs v$/);
  assert.match(jsonAbout(layout), /^the layout member of one entry of a KERF layouts export file.* - needs v$/);
  // a list, an object of numbers by name, a structure with no one type: each a box, each says what it can
  const odd = fieldsOf({ type: "object", properties: { list: { type: "array", items: { type: "string" }, description: "names" }, inputs: { type: "object", additionalProperties: { type: "number" } }, any: { anyOf: [{ type: "string" }, { type: "number" }] } } });
  assert.deepEqual(odd.map((f) => [f.kind, f.jsonType, f.shape, f.wide]), [["json", "array", "a list of strings", false], ["json", "object", "any key, each value a number", false], ["json", "", "", false]]);
  assert.equal(jsonAbout(odd[0]), "names - a list of strings");
  assert.equal(jsonAbout(odd[2]), "", "nothing to say: no line under it");
  // a field that is not JSON has no shape
  assert.deepEqual(fieldsOf(microstructure).map((f) => [f.jsonType, f.shape, f.wide]), [["", "", false], ["", "", false]]);
});

test("a box of JSON is read before anything is sent: JSON that does not parse is refused with the parser's words, JSON of another shape says which, and what is good goes as an object, a list or a number, never as text", () => {
  const sim = new DemoDesk({ seed: 42, now: 1_795_800_000_000, warmupTicks: 100 });
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const schema = toolsOf(sim.mcpRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }).body).find((t) => t.name === "propose_theme").inputSchema;
  const fields = fieldsOf(schema);
  const form = (theme, patch = {}) => ({ ...initialDraft(fields), theme, ...patch });
  // not JSON: the field's name and why
  for (const bad of ["{name: 'Dusk'}", '{"name": "Dusk"', "Dusk", '{"name": "Dusk",}', "{'a':1}"]) {
    const built = buildArguments(schema, fields, form(bad));
    assert.equal(built.ok, false, bad);
    assert.equal(built.problems.length, 1, bad);
    assert.equal(built.problems[0].field, "theme");
    assert.match(built.problems[0].message, /^is not valid JSON: .+$/, bad);
    // the line names the argument, then says what is wrong with it in the parser's own words
    assert.match(problemsLine(built.problems), /^theme is not valid JSON: \S/);
    assert.equal(problemSentence(built.problems[0]), `theme ${built.problems[0].message}`);
  }
  // JSON, but not an object: a list, a number, a string, null
  for (const wrong of ["[1, 2]", "5", '"Dusk"', "null", "true"]) assert.deepEqual(buildArguments(schema, fields, form(wrong)).problems, [{ field: "theme", message: "must be a JSON object, like {}" }], wrong);
  // required and empty
  assert.deepEqual(buildArguments(schema, fields, form("")).problems, [{ field: "theme", message: "is required" }]);
  assert.deepEqual(buildArguments(schema, fields, form("  \n ")).problems, [{ field: "theme", message: "is required" }], "white space is nothing");
  // good: an object, with the structure inside it as typed
  const text = '{"name": "Dusk", "colors": {"bg": "#101820"}, "shape": {"gap_px": 4}, "effects": {"animations": false}}';
  const built = buildArguments(schema, fields, form(text, { reason: "easier on the eyes at night", ttl_seconds: "60" }));
  assert.equal(built.ok, true);
  assert.equal(typeof built.args.theme, "object");
  assert.deepEqual(built.args, { theme: { name: "Dusk", colors: { bg: "#101820" }, shape: { gap_px: 4 }, effects: { animations: false } }, reason: "easier on the eyes at night", ttl_seconds: 60 });
  // what goes on the wire is an object inside the arguments
  assert.equal(JSON.stringify(callParams("propose_theme", built.args).arguments.theme).startsWith("{"), true);
  assert.equal(typeof JSON.parse(JSON.stringify(rpcRequest(9, "tools/call", callParams("propose_theme", built.args)))).params.arguments.theme, "object");
  // the page does not judge what is inside: the desk does (a key it does not know, a colour that is not one comes back as the tool's own refusal)
  assert.equal(buildArguments(schema, fields, form('{"nope": 1}')).ok, true);
  // a list is read as a list
  const listed = { type: "object", properties: { names: { type: "array", items: { type: "string" } } } };
  const listFields = fieldsOf(listed);
  assert.deepEqual(buildArguments(listed, listFields, { names: '["a", "b"]' }), { ok: true, args: { names: ["a", "b"] } });
  assert.deepEqual(buildArguments(listed, listFields, { names: '{"a": 1}' }).problems, [{ field: "names", message: "must be a JSON list, like []" }]);
  // a structure with no one type takes any JSON that parses
  const free = { type: "object", properties: { v: { anyOf: [{ type: "string" }, { type: "number" }] } } };
  assert.deepEqual(buildArguments(free, fieldsOf(free), { v: "7" }), { ok: true, args: { v: 7 } });
  assert.deepEqual(buildArguments(free, fieldsOf(free), { v: '"seven"' }), { ok: true, args: { v: "seven" } });
});

test("the Inspector's channel keeps the session `initialize` opened, sends it with every later call, and on a 404 opens a new one once and asks again", async () => {
  // a desk that names a session for each initialize and answers 404 to an id it does not know
  const desk = { known: new Set(), made: 0, calls: [] };
  const post = async (request, session) => {
    desk.calls.push([request.method, session]);
    if (request.method === "initialize") {
      desk.made += 1;
      desk.known.add(`s${desk.made}`);
      return { status: 200, body: { result: {} }, session: `s${desk.made}` };
    }
    if (session !== null && !desk.known.has(session)) return { status: 404, body: { error: { message: "no such MCP session" } }, session: null };
    return { status: 200, body: { result: { method: request.method } }, session: null };
  };
  const channel = inspectorChannel(post);
  assert.equal(channel.session, null, "no session before initialize");
  assert.equal((await channel.send(rpcRequest(1, "initialize", initializeParams()))).status, 200);
  assert.equal(channel.session, "s1");
  await channel.send(rpcRequest(2, "tools/list"));
  await channel.send(rpcRequest(3, "tools/call", callParams("get_portfolio_risk", {})));
  assert.deepEqual(desk.calls, [["initialize", null], ["tools/list", "s1"], ["tools/call", "s1"]], "an initialize carries no id; every later call carries it");
  // the desk forgets the session (idle too long, or restarted): one new initialize, then the call again, and the caller never sees the 404
  desk.known.clear();
  desk.calls.length = 0;
  const answer = await channel.send(rpcRequest(4, "tools/call", callParams("get_portfolio_risk", {})));
  assert.deepEqual([answer.status, answer.body.result.method], [200, "tools/call"]);
  assert.deepEqual(desk.calls, [["tools/call", "s1"], ["initialize", null], ["tools/call", "s2"]]);
  assert.equal(channel.session, "s2");
  // an initialize while a session is held opens a fresh one and does not send the old id
  desk.calls.length = 0;
  await channel.send(rpcRequest(5, "initialize", initializeParams()));
  assert.deepEqual(desk.calls, [["initialize", null]]);
  assert.equal(channel.session, "s3");
});

test("the Inspector's channel asks again only once: a desk that keeps answering 404 gets the 404 back, and a refused initialize leaves no session", async () => {
  const calls = [];
  const refuses = inspectorChannel(async (request, session) => {
    calls.push([request.method, session]);
    return request.method === "initialize" ? { status: 200, body: { result: {} }, session: "s" } : { status: 404, body: { error: { message: "no such MCP session" } }, session: null };
  });
  await refuses.send(rpcRequest(1, "initialize", initializeParams()));
  calls.length = 0;
  const gone = await refuses.send(rpcRequest(2, "tools/list"));
  assert.equal(gone.status, 404, "the second 404 is the answer");
  assert.deepEqual(calls, [["tools/list", "s"], ["initialize", null], ["tools/list", "s"]], "one new session, one more try, no loop");
  // MCP off in the desk (403): initialize leaves no session, so nothing is sent and nothing is retried
  const off = [];
  const closed = inspectorChannel(async (request, session) => {
    off.push([request.method, session]);
    return { status: 403, body: { error: { message: "MCP is off in this desk" } }, session: null };
  });
  assert.equal((await closed.send(rpcRequest(1, "initialize", initializeParams()))).status, 403);
  assert.equal(closed.session, null);
  assert.equal((await closed.send(rpcRequest(2, "tools/list"))).status, 403);
  assert.deepEqual(off, [["initialize", null], ["tools/list", null]]);
  // a 404 for a client that holds no session is not a forgotten session: no initialize is made up
  const lone = [];
  const bare = inspectorChannel(async (request, session) => {
    lone.push([request.method, session]);
    return { status: 404, body: { error: { message: "x" } }, session: null };
  });
  assert.equal((await bare.send(rpcRequest(1, "tools/list"))).status, 404);
  assert.deepEqual(lone, [["tools/list", null]]);
});
