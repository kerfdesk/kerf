// The MCP panel's own logic: the audit filter, the copy blocks and the lines on what each switch allows. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AUDIT_SHOWN, NEVER_TRADES, READ_ONLY_ON, auditWhat, bytesText, configText, filterAudit, filterChoices, httpClipboard, httpText, lastSeenText, readOnlyOffNote, toolsSummary, whyOffText } from "../src/mcp.ts";

const tools = [
  { name: "get_market_microstructure", title: "Market microstructure", description: "d1", enabled: true, why_off: null },
  { name: "run_script_backtest", title: "Script backtest", description: "d6", enabled: false, why_off: "read-only is on" },
];
const row = (patch = {}) => ({ t_ms: 1, client: "claude-desktop", transport: "stdio", method: "tools/call", tool: "get_market_microstructure", args: '{"coin":"BTC"}', ok: true, error: null, ms: 12, bytes: 1800, ...patch });

test("the audit log is filtered by tool, newest first as the core sent it, and the filter lists what was called", () => {
  const audit = [row({ t_ms: 5 }), row({ t_ms: 4, tool: null, method: "initialize" }), row({ t_ms: 3, tool: "run_script_backtest", ok: false, error: "read-only is on" }), row({ t_ms: 2 })];
  assert.deepEqual(filterAudit(audit, "all").map((r) => r.t_ms), [5, 4, 3, 2]);
  assert.deepEqual(filterAudit(audit, "get_market_microstructure").map((r) => r.t_ms), [5, 2]);
  assert.deepEqual(filterAudit(audit, "none").map((r) => r.t_ms), [4]);
  assert.deepEqual(filterAudit(audit, "run_script_backtest").map((r) => r.error), ["read-only is on"]);
  assert.deepEqual(filterAudit(audit, "get_whale_activity"), []);
  assert.equal(filterAudit(Array.from({ length: 300 }, (_, i) => row({ t_ms: i })), "all").length, AUDIT_SHOWN);
  assert.deepEqual(filterChoices(tools, audit).map((c) => c.value), ["all", "get_market_microstructure", "run_script_backtest", "none"]);
  assert.deepEqual(filterChoices(tools, []).map((c) => c.value), ["all", "get_market_microstructure", "run_script_backtest"], "no 'not a tool' choice while no such call was made");
  assert.equal(auditWhat(row()), "get_market_microstructure");
  assert.equal(auditWhat(row({ tool: null, method: "initialize" })), "initialize");
});

test("the copy blocks: the stdio config pretty-printed, and the HTTP form showing only the token's first characters", () => {
  const view = {
    client_config: { mcpServers: { kerf: { command: "C:\\kerf\\kerf.exe", args: ["--mcp", "--config", "C:\\kerf\\kerf.toml"] } } },
    http: { url: "http://127.0.0.1:8787/mcp" },
    token_hint: "ab12\u2026",
  };
  assert.equal(configText(view), JSON.stringify(view.client_config, null, 2));
  assert.match(configText(view), /^\{\n  "mcpServers": \{\n    "kerf": \{/);
  assert.equal(httpText(view), "URL: http://127.0.0.1:8787/mcp\nAuthorization: Bearer ab12\u2026");
  assert.equal(httpText({ ...view, token_hint: null }), "URL: http://127.0.0.1:8787/mcp\nAuthorization: Bearer <token>");
  assert.ok(!httpText(view).includes("SECRET"), "what is on screen never holds the token");
  assert.equal(httpClipboard(view, "SECRET-TOKEN"), "http://127.0.0.1:8787/mcp\nAuthorization: Bearer SECRET-TOKEN");
});

test("what the switches allow, in words: an agent only proposes, read-only on and off, with and without the start flag", () => {
  assert.match(NEVER_TRADES, /^An agent can only propose an order: a person places it, on this page\. No tool places, changes or cancels an order by itself\./);
  assert.match(READ_ONLY_ON, /It cannot propose an order\./);
  assert.match(readOnlyOffNote(true), /propose an order \(propose_order\) and run a KERF Script backtest .*A proposal waits for you: the assistant cannot place it\.$/);
  assert.match(readOnlyOffNote(false), /propose an order \(propose_order\)\. A proposal waits for you.*--mcp-allow-backtest/);
  assert.equal(toolsSummary(tools), "1 of 2 tools on");
  assert.equal(whyOffText(tools[0]), "d1");
  assert.equal(whyOffText(tools[1]), "d6\nOff: read-only is on");
  assert.equal(whyOffText({ ...tools[1], why_off: null }), "d6\nOff: switched off");
});

test("sizes and ages read short", () => {
  assert.equal(bytesText(512), "512 B");
  assert.equal(bytesText(1800), "1.8 KB");
  assert.equal(bytesText(3 * 1024 * 1024), "3.0 MB");
  assert.equal(lastSeenText(1000, 1000), "now");
  assert.equal(lastSeenText(0, 42_000), "42 s ago");
  assert.equal(lastSeenText(0, 600_000), "10 min ago");
  assert.equal(lastSeenText(0, 3 * 3_600_000), "3 h ago");
});
