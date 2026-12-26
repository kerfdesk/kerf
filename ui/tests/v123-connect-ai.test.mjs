// v1.2.3: Connect your AI, the logic without a page: the four states of the panel, the words of each, the status word of the Desk Health entry, the
// test (initialize and tools/list) against what the desk answers when all is well and when it says 403, 401, 404, nothing, or an error of its own,
// against the sandbox's simulator too, what an agent can and cannot do, and that no secret is anywhere in what the panel says. The page is
// v123-connect-ai-visual.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCommands } from "../src/commands.ts";
import {
  CANNOT,
  CONNECT_INTRO,
  PAPER_OFFER,
  TURN_ON_LABEL,
  TURN_ON_WORDS,
  abilities,
  connectFacts,
  entryMark,
  failWords,
  plainResult,
  proposeLine,
  runConnectionTest,
  serverLine,
  summaryLine,
  toolFacts,
  tokenLine,
} from "../src/connectAi.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { HTTP_COPY_HINT, configText, httpClipboard, httpText, stdioLine, stdioShort } from "../src/mcp.ts";

const view = (patch = {}) => ({ enabled: true, read_only: true, token_hint: "ab12…", backtest_flag: false, ...patch });
const open = { sandbox: false, viewOnly: false };

// the tools/list answer of the real core (crates/kerf/src/mcp.rs): `readOnlyHint` is false for the one tool that creates something
const tool = (name, creates = false) => ({ name, title: `T ${name}`, description: "d", inputSchema: { type: "object" }, annotations: { title: `T ${name}`, readOnlyHint: !creates, destructiveHint: false, idempotentHint: !creates, openWorldHint: false } });
const READS = ["get_market_microstructure", "get_orderflow_profile", "get_whale_activity", "analyze_trade_journal", "get_portfolio_risk"].map((name) => tool(name));
const LIST_RO = { jsonrpc: "2.0", id: 2, result: { tools: READS } };
const LIST_PROPOSE = { jsonrpc: "2.0", id: 2, result: { tools: [...READS, tool("run_script_backtest"), tool("propose_order", true), tool("get_proposals"), tool("get_agent_scorecard")] } };
const INIT = { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "kerf", title: "KERF desk (an agent proposes, a person confirms)", version: "1.2.3" }, instructions: "..." } };

/** An Rpc that answers each method from a table of { status, body } (or a function), and records what it was asked. */
function rig(table) {
  const asked = [];
  const rpc = async (method, params) => {
    asked.push({ method, params });
    const answer = table[method];
    if (answer === undefined) throw new Error(`unexpected ${method}`);
    const made = typeof answer === "function" ? answer() : answer;
    return made;
  };
  return { rpc, asked };
}

test("the four states: off, on and read-only, on and may propose, the sandbox; a view-only window switches as Setup's do", () => {
  const off = connectFacts(view({ enabled: false }), open);
  assert.deepEqual([off.state, off.serving, off.mayPropose, off.canSwitchServer, off.canSwitchPropose], ["off", false, false, true, true]);
  const ro = connectFacts(view(), open);
  assert.deepEqual([ro.state, ro.serving, ro.mayPropose], ["read-only", true, false]);
  const may = connectFacts(view({ read_only: false }), open);
  assert.deepEqual([may.state, may.serving, may.mayPropose], ["propose", true, true], "may propose is Read-only turned the other way round");
  // the sandbox has no server to switch, a simulator to test, and a Read-only switch of its own that works
  const box = connectFacts(view({ enabled: false, token_hint: null }), { sandbox: true, viewOnly: false });
  assert.deepEqual([box.state, box.serving, box.canSwitchServer, box.canSwitchPropose, box.tokenMade], ["sandbox", true, false, true, false]);
  // another window holds the control: the switches are not controller-only on this desk (Setup's are not), so they stay in reach here too
  const watching = connectFacts(view({ read_only: false }), { sandbox: false, viewOnly: true });
  assert.deepEqual([watching.viewOnly, watching.canSwitchServer, watching.canSwitchPropose, watching.serving, watching.state], [true, true, true, true, "propose"]);
  assert.equal(connectFacts(view({ token_hint: null }), open).tokenMade, false, "the token is made the first time MCP is on");
});

test("each state says its consequence in one line, and none of the lines is a promise a switch does not keep", () => {
  assert.equal(serverLine({ sandbox: false, serving: false }), "Off: nothing listens, so no assistant can reach this desk.");
  assert.match(serverLine({ sandbox: false, serving: true }), /^On: an assistant that holds the token can reach this desk\. It answers on this machine only\.$/);
  assert.match(serverLine({ sandbox: true, serving: true }), /^Not in this sandbox: a server cannot run in a browser page\./);
  assert.match(proposeLine(false), /^Off: the assistant reads market data, your journal and your risk, and nothing else\.$/);
  assert.match(proposeLine(true), /^On: the assistant may also propose orders; each one waits for your key and is never sent without it\.$/);
  assert.match(CONNECT_INTRO, /The assistant cannot place an order, change one or cancel one\.$/);
  assert.match(PAPER_OFFER, /^Try it in Paper first: let an agent propose with auto-confirm on, read its scorecard, then let it propose in Live, where every order waits for your key\.$/);
  assert.equal(PAPER_OFFER.split(/[.?!] /).length, 1, "the paper offer is one sentence");
  for (const line of [CONNECT_INTRO, PAPER_OFFER, serverLine({ sandbox: false, serving: true }), proposeLine(true), ...CANNOT, tokenLine(view(), false)]) {
    assert.ok(!/[—–]/.test(line), `no long dash: ${line}`);
    assert.ok(!/\b(seamless|robust|comprehensive|effortless|empower|supercharge|leverage)/i.test(line), `no marketing word: ${line}`);
  }
});

test("the token: said as its first characters, never in full; before the first switch-on, in the sandbox, and after", () => {
  assert.equal(tokenLine(view(), false), "The token (ab12…) is never shown in full. Copy fetches it for that one copy. Rotate it in Setup, Feeds & MCP.");
  assert.match(tokenLine(view({ token_hint: null }), false), /^No token yet: it is made the first time MCP is switched on\. Switch it on in step 1\.$/);
  assert.match(tokenLine(view({ token_hint: null }), true), /^No token in the sandbox/);
  // what the panel shows of the two blocks: the same helpers as Setup, and the token only in Copy
  const copy = { client_config: { mcpServers: { kerf: { command: "kerf", args: ["--mcp", "--config", "kerf.toml"] } } }, http: { url: "http://127.0.0.1:8787/mcp" }, token_hint: "ab12…", stdio: { command: "kerf", args: ["--mcp", "--config", "kerf.toml"] } };
  assert.equal(stdioLine(copy), "kerf --mcp --config kerf.toml", "the line under the stdio block");
  // owner 22.12: what a card shows has the files' names only; Copy keeps the paths
  const win = { stdio: { command: "D:\\KERF\\kerf.exe", args: ["--mcp", "--config", "D:\\KERF\\desk\\kerf.toml"] } };
  assert.equal(stdioShort(win), "kerf.exe --mcp --config kerf.toml");
  assert.equal(stdioLine(win), "D:\\KERF\\kerf.exe --mcp --config D:\\KERF\\desk\\kerf.toml");
  assert.equal(stdioShort({ stdio: { command: "/home/me/kerf/kerf", args: ["--mcp", "--config=/home/me/kerf/kerf.toml"] } }), "kerf --mcp --config=kerf.toml");
  assert.equal(stdioShort(copy), "kerf --mcp --config kerf.toml");
  assert.match(configText(copy), /"mcpServers"/);
  assert.equal(httpText(copy), "URL: http://127.0.0.1:8787/mcp\nAuthorization: Bearer ab12…");
  assert.ok(!httpText(copy).includes("SECRET"));
  assert.equal(httpClipboard(copy, "SECRET"), "http://127.0.0.1:8787/mcp\nAuthorization: Bearer SECRET");
  assert.match(HTTP_COPY_HINT, /never stays on screen/);
});

test("the entry in Desk Health: what an assistant could do now, and how many proposals wait; nothing is invented while the desk has not answered", () => {
  assert.deepEqual(entryMark(view({ enabled: false }), { sandbox: false, unreadable: false, waiting: 0 }), { word: "Off", tone: "plain", title: "MCP is off: no assistant can reach this desk." });
  assert.equal(entryMark(view(), { sandbox: false, unreadable: false, waiting: 0 }).word, "Read-only");
  assert.equal(entryMark(view({ read_only: false }), { sandbox: false, unreadable: false, waiting: 0 }).word, "Can propose");
  const waiting = entryMark(view({ read_only: false }), { sandbox: false, unreadable: false, waiting: 2 });
  assert.deepEqual([waiting.word, waiting.tone], ["Can propose · 2 waiting", "warn"], "proposals that wait are what needs the eye");
  assert.equal(entryMark(null, { sandbox: false, unreadable: false, waiting: 0 }).word, "Reading");
  assert.equal(entryMark(null, { sandbox: false, unreadable: true, waiting: 0 }).word, "n/a", "an older or silent desk says nothing");
  assert.equal(entryMark(view({ enabled: false }), { sandbox: true, unreadable: false, waiting: 0 }).word, "Simulator");
});

test("the tools of tools/list: which can propose is what the desk's own annotation says", () => {
  const facts = toolFacts(LIST_PROPOSE);
  assert.equal(facts.length, 9);
  assert.deepEqual(facts.filter((t) => t.canPropose).map((t) => t.name), ["propose_order"]);
  assert.equal(facts[0].title, "T get_market_microstructure");
  assert.deepEqual(toolFacts(LIST_RO).filter((t) => t.canPropose), [], "read-only: none");
  assert.deepEqual(toolFacts({ result: { tools: [{ name: "propose_order" }, { name: 5 }, null, "x"] } }), [{ name: "propose_order", title: "propose_order", canPropose: true }], "an annotation that is missing is read by the tool's name; nothing else is a tool");
  assert.deepEqual(toolFacts(null), []);
  assert.deepEqual(toolFacts({ result: {} }), []);
});

test("the test passes: it says who it connected as, how many tools, which can propose, and asks only initialize and tools/list", async () => {
  const { rpc, asked } = rig({ initialize: { status: 200, body: INIT }, "tools/list": { status: 200, body: LIST_PROPOSE } });
  const outcome = await runConnectionTest(rpc);
  assert.equal(outcome.ok, true);
  assert.deepEqual(asked.map((a) => a.method), ["initialize", "tools/list"], "it calls no tool");
  assert.equal(asked[0].params.clientInfo.name, "kerf-inspector", "it speaks as the Inspector does");
  assert.equal(summaryLine(outcome), "Connected as kerf-inspector. KERF 1.2.3 offers 9 tools; 1 can propose (propose_order).");
  const quiet = await runConnectionTest(rig({ initialize: { status: 200, body: INIT }, "tools/list": { status: 200, body: LIST_RO } }).rpc);
  assert.equal(summaryLine(quiet), "Connected as kerf-inspector. KERF 1.2.3 offers 5 tools; none can propose.");
  assert.ok(!JSON.stringify(outcome).includes("SECRET"), "nothing of a token is in what a test reports");
});

test("the test fails in words that say what to do: 403 (MCP off), 401, 404 (twice), nothing answers, the token route refuses, an error of the desk's own", async () => {
  const fails = async (table) => runConnectionTest(rig(table).rpc);
  const refused = (status, message) => ({ status, body: { jsonrpc: "2.0", id: null, error: { code: -32001, message } } });
  const off = await fails({ initialize: refused(403, "MCP is off in this desk: switch it on in Setup -> MCP") });
  assert.deepEqual([off.ok, off.kind, off.status], [false, "off", 403]);
  assert.match(off.words, /^The desk refused \(403\): MCP is off\. Switch MCP on in step 1, then test again\.$/);
  const token = await fails({ initialize: refused(401, "unauthorized") });
  assert.deepEqual([token.kind, token.status], ["token", 401]);
  assert.match(token.words, /did not accept the token \(401\).*test again.*rotate the token in Setup/);
  const missing = await fails({ initialize: { status: 200, body: INIT }, "tools/list": refused(404, "no such MCP session") });
  assert.deepEqual([missing.kind, missing.status], ["missing", 404], "a session the desk lost, twice");
  assert.match(missing.words, /^The desk answered 404: it has no MCP endpoint at this address, or it forgot the test's session twice in a row\. Restart KERF, then test again\.$/);
  const gone = await runConnectionTest(async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.deepEqual([gone.kind, gone.status], ["unreachable", null]);
  assert.match(gone.words, /^The desk did not answer\. Check that KERF is running/);
  const noToken = await runConnectionTest(async () => {
    throw new Error("switch MCP on first: that makes its token");
  });
  assert.equal(noToken.kind, "off", "the token route says MCP is off: the same advice as a 403");
  const broken = await fails({ initialize: refused(500, "the engine is starting") });
  assert.deepEqual([broken.kind, broken.status], ["other", 500]);
  assert.match(broken.words, /^The desk answered with HTTP 500: the engine is starting\./);
  const rpcError = await fails({ initialize: { status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad params" } } } });
  assert.deepEqual([rpcError.kind, rpcError.status], ["other", 200]);
  assert.equal(failWords("other", null, ""), "The desk answered: no words. Test again; if it repeats, copy the sanitized diagnostics from the command palette and report it.");
  for (const kind of ["off", "token", "missing", "unreachable"]) assert.match(failWords(kind, 400, ""), /(test again|then test again)/i, `${kind} says what to do next`);
});

test("what an agent can and cannot do: read-only offers reads alone; may propose adds the proposal tools; the backtest needs its start flag; what an agent cannot do never changes", () => {
  const ro = abilities(toolFacts(LIST_RO), { mayPropose: false, backtestFlag: false });
  assert.equal(ro.can.length, 1);
  assert.match(ro.can[0], /^Read the desk \(5 tools\): market data, order flow, whales, your journal and your risk\.$/);
  assert.deepEqual(ro.notNow, ["Run a backtest: needs May propose orders on, and the desk started with --mcp-allow-backtest.", "Propose an order: switch May propose orders on in step 1."]);
  const may = abilities(toolFacts(LIST_PROPOSE), { mayPropose: true, backtestFlag: true });
  assert.deepEqual(may.can.map((line) => line.split(/[.:(]/)[0]), ["Read the desk ", "Run a KERF Script backtest over a market's history", "Propose an order", "Read what became of its own proposals, and its own scorecard row"]);
  assert.deepEqual(may.notNow, [], "nothing is held back");
  const noFlag = abilities(toolFacts({ result: { tools: LIST_PROPOSE.result.tools.filter((t) => t.name !== "run_script_backtest") } }), { mayPropose: true, backtestFlag: false });
  assert.deepEqual(noFlag.notNow, ["Run a backtest: the desk has to be started with --mcp-allow-backtest."]);
  for (const a of [ro, may, noFlag]) {
    assert.equal(a.cannot, CANNOT);
    assert.match(a.cannot[0], /^Place, change or cancel an order\./);
    assert.match(a.cannot[1], /Confirm or reject a proposal, or change the limits.*never an assistant's token/);
    assert.match(a.cannot[2], /^See another agent's proposals or scorecard row/);
  }
  assert.ok(!may.can.some((line) => /\b(place|confirm|cancel)\b/i.test(line.replace(/waits for your key/, ""))), "no line of what it can do says it places, confirms or cancels");
});

test("against the sandbox's simulator: the same test reads its answers, read-only and may-propose", async () => {
  const sim = new DemoDesk({ seed: 42, now: 1_795_800_000_000, warmupTicks: 30 });
  sim.attach(() => {});
  let session = null;
  let id = 0;
  const rpc = async (method, params) => {
    const answer = sim.mcpRpc({ jsonrpc: "2.0", id: (id += 1), method, ...(params === undefined ? {} : { params }) }, session);
    if (method === "initialize" && answer.session) session = answer.session;
    return { status: answer.status, body: JSON.parse(JSON.stringify(answer.body)) };
  };
  const ro = await runConnectionTest(rpc);
  assert.equal(ro.ok, true);
  assert.equal(ro.tools.filter((t) => t.canPropose).length, 0, "the simulator offers no proposal tool while Read-only is on");
  assert.equal(ro.server, "kerf");
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const may = await runConnectionTest(rpc);
  assert.equal(may.ok, true);
  assert.deepEqual(may.tools.filter((t) => t.canPropose).map((t) => t.name), ["propose_order", "propose_theme", "propose_layout"]);
  assert.ok(may.tools.length > ro.tools.length);
  assert.match(summaryLine(may), /^Connected as kerf-inspector\. KERF .* offers \d+ tools; 3 can propose \(propose_order, propose_theme, propose_layout\)\.$/);
});

test("the palette: Connect your AI and Open agent scorecard are commands of the desk, found by what a newcomer types; a pop-out lists neither", () => {
  const calls = [];
  const act = new Proxy({}, { get: (_, name) => (...args) => (calls.push([name, ...args]), Promise.resolve()) });
  const state = { popout: null, sandbox: false, coin: "BTC", name: "BTC", spot: false, hasPosition: false, openPositions: 0, oneClick: false, execHotkeys: true, sound: true, chartLayout: "1", chartMode: "pulse", interval: "1m", domView: "book", bottomTab: "log", bottomHeight: "standard", accounts: [], account: null, flow: {}, rulesPaused: false, awake: undefined };
  const entries = buildCommands(state, act);
  const connect = entries.find((e) => e.id === "connect-ai");
  assert.deepEqual([connect.label, connect.group], ["Connect your AI", "Desk"]);
  connect.run();
  const scorecard = entries.find((e) => e.id === "scorecard:agents");
  assert.deepEqual([scorecard.label, scorecard.group], ["Open agent scorecard", "Navigate"]);
  scorecard.run();
  assert.deepEqual(calls, [["connectAi"], ["agentScorecard"]]);
  assert.ok(entries.some((e) => e.id === "bottom:proposals" && e.label === "Open agent proposals"), "the PROPOSALS tab keeps its row");
  const popout = buildCommands({ ...state, popout: "chart" }, act).map((e) => e.id);
  assert.ok(!popout.includes("connect-ai") && !popout.includes("scorecard:agents"));
  // a desk whose actions lack them lists neither (an older caller)
  const bare = new Proxy({}, { get: (_, name) => (name === "connectAi" || name === "agentScorecard" ? undefined : () => {}) });
  const without = buildCommands(state, bare).map((e) => e.id);
  assert.ok(!without.includes("connect-ai") && !without.includes("scorecard:agents"));
});

test("Turn on: what the one button of a PAPER desk says, and that the assistant can only propose while a person confirms on the desk", () => {
  assert.equal(TURN_ON_LABEL, "Turn on");
  assert.match(TURN_ON_WORDS, /^Paper desk: one press turns MCP on and lets an assistant propose orders\./);
  assert.match(TURN_ON_WORDS, /An assistant can only propose; you confirm each order here\.$/);
  assert.doesNotMatch(TURN_ON_WORDS, /—|robust|seamless|effortless/);
});

test("the test's result in plain words: it works, what an assistant can do, and that nothing is placed without the person", async () => {
  const proposing = await runConnectionTest(rig({ initialize: { status: 200, body: INIT }, "tools/list": { status: 200, body: LIST_PROPOSE } }).rpc);
  assert.equal(proposing.ok, true);
  assert.equal(plainResult(proposing, true), "It works: an assistant can reach this desk, read it and propose orders. Each proposal waits for you; the assistant cannot place an order itself.");
  // read-only: the tools are the reads, and the words say what is missing
  const reading = await runConnectionTest(rig({ initialize: { status: 200, body: INIT }, "tools/list": { status: 200, body: LIST_RO } }).rpc);
  assert.equal(plainResult(reading, false), "It works: an assistant can reach this desk and read it. It cannot propose orders until May propose orders is on.");
  // the switch says propose but the desk offers no proposing tool: it does not promise one
  assert.match(plainResult(reading, true), /cannot propose orders/);
  // the technical line stays as it was
  assert.match(summaryLine(proposing), /^Connected as kerf-inspector\. KERF 1\.2\.3 offers 9 tools; 1 can propose \(propose_order\)\.$/);
});
