// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect your AI (v1.2.3): the logic of the panel that takes a newcomer from "nothing" to "an agent proposes, I confirm" in three steps: Switch (MCP on,
// "may propose orders" = Setup's Read-only off), Copy (the block for the assistant) and Check (a test through the MCP Inspector's channel: initialize,
// tools/list). What state the desk is in, the words of each state, what the test found, what an agent can and cannot do, and what the one entry in
// the Desk Health popover says. No DOM and no React in here, so it is tested on its own (tests/v123-connect-ai.test.mjs).
//
// The settings themselves are Setup's: the desk holds them (`GET /api/mcp`), this panel and Setup change them through the same call.

import { INSPECTOR_CLIENT, initializeParams, rpcFailure } from "./mcpInspector.ts";
import { share } from "./shareMode.ts";
import type { McpView } from "./types";

// ---- the state

/** `sandbox`: the browser page of /demo, which has no server (a simulator answers); the others are the desk's own settings. */
export type ConnectState = "sandbox" | "off" | "read-only" | "propose";

export interface ConnectFacts {
  state: ConnectState;
  sandbox: boolean;
  /** something answers MCP: the desk's server with MCP on, the simulator in the sandbox. The test needs it. */
  serving: boolean;
  /** "may propose orders": Read-only is off */
  mayPropose: boolean;
  /** another window of the desk holds the control: a proposal can be confirmed only there. The switches are not controller-only (Setup's are not either) */
  viewOnly: boolean;
  /** the first switch can be pressed (not in the sandbox, which cannot run a server, and not in a view-only window) */
  canSwitchServer: boolean;
  /** the second switch can be pressed (the sandbox's simulator has one; a view-only window has none) */
  canSwitchPropose: boolean;
  /** the token exists: it is made the first time MCP is switched on */
  tokenMade: boolean;
}

export function connectFacts(view: Pick<McpView, "enabled" | "read_only" | "token_hint">, opts: { sandbox: boolean; viewOnly: boolean }): ConnectFacts {
  const mayPropose = !view.read_only;
  const state: ConnectState = opts.sandbox ? "sandbox" : !view.enabled ? "off" : mayPropose ? "propose" : "read-only";
  return {
    state,
    sandbox: opts.sandbox,
    serving: opts.sandbox || view.enabled,
    mayPropose,
    viewOnly: opts.viewOnly,
    canSwitchServer: !opts.sandbox,
    canSwitchPropose: true,
    tokenMade: Boolean(view.token_hint),
  };
}

// ---- the words

export const CONNECT_TITLE = "Connect your AI";

export const CONNECT_INTRO = "An AI assistant proposes an order, you confirm it with a key, KERF sends it. The assistant cannot place an order, change one or cancel one.";

/** The one-press way in on a PAPER desk: what it does, and that the person still decides. */
export const TURN_ON_WORDS = "Paper desk: one press turns MCP on and lets an assistant propose orders. An assistant can only propose; you confirm each order here.";
export const TURN_ON_LABEL = "Turn on";

/** The paper offer, in one sentence. */
export const PAPER_OFFER = "Try it in Paper first: let an agent propose with auto-confirm on, read its scorecard, then let it propose in Live, where every order waits for your key.";

export const SANDBOX_WORDS = "Sandbox: the MCP server is a part of the desk (kerf.exe) and does not run in this browser page. The test below is answered by a simulator, and the paths are examples. Nothing here connects a real assistant.";

export const VIEW_ONLY_WORDS = "View-only window: another KERF window has control, so a proposal can be confirmed only there. The switches and the test work here as in Setup.";

/** The first switch, in one line. */
export function serverLine(facts: Pick<ConnectFacts, "sandbox" | "serving">): string {
  if (facts.sandbox) return "Not in this sandbox: a server cannot run in a browser page. Press Test connection to see the simulator answer.";
  return facts.serving ? "On: an assistant that holds the token can reach this desk. It answers on this machine only." : "Off: nothing listens, so no assistant can reach this desk.";
}

/** The second switch, in one line. */
export function proposeLine(mayPropose: boolean): string {
  return mayPropose ? "On: the assistant may also propose orders; each one waits for your key and is never sent without it." : "Off: the assistant reads market data, your journal and your risk, and nothing else.";
}

/** The tooltip of the second switch: it is Setup's Read-only the other way round. */
export const PROPOSE_SWITCH_TITLE = "The same setting as Read-only in Setup, Feeds & MCP, turned the other way round: on here is Read-only off there.";

/** The note under the token: what is shown, and where it is made again. */
export function tokenLine(view: Pick<McpView, "token_hint">, sandbox: boolean): string {
  if (sandbox) return "No token in the sandbox: it has no server to hold one.";
  if (!view.token_hint) return "No token yet: it is made the first time MCP is switched on. Switch it on in step 1.";
  return `The token (${share.secret(view.token_hint)}) is never shown in full. Copy fetches it for that one copy. Rotate it in Setup, Feeds & MCP.`;
}

/** Where the block goes: each client keeps its servers in a file of its own, so no name and no path of one is given. */
export const PASTE_WORDS = "Paste it into your MCP client: its settings have a page for MCP servers with an \"Edit config\" button, or a JSON file with \"mcpServers\". If the file has servers already, add only the \"kerf\" part. Then restart the client.";

/** What step 2 says about the stdio block while MCP is off: the block can be copied now and works once MCP is on. */
export const STDIO_WHILE_OFF = "Works once MCP is on.";

// ---- the entry in the Desk Health popover

export interface EntryMark {
  word: string;
  tone: "plain" | "warn";
  /** for the tooltip: what the word means */
  title: string;
}

/** The status word of the "Connect your AI" row: what an assistant could do now, and how many proposals wait for you. */
export function entryMark(view: Pick<McpView, "enabled" | "read_only"> | null, opts: { sandbox: boolean; unreadable: boolean; waiting: number }): EntryMark {
  const waiting = opts.waiting > 0 ? ` · ${opts.waiting} waiting` : "";
  const tone = opts.waiting > 0 ? "warn" : "plain";
  if (opts.sandbox) return { word: `Simulator${waiting}`, tone, title: "The sandbox has no MCP server: a simulator answers the test." };
  if (!view) return opts.unreadable ? { word: "n/a", tone: "plain", title: "This desk did not answer the MCP settings." } : { word: "Reading", tone: "plain", title: "Reading the MCP settings." };
  if (!view.enabled) return { word: `Off${waiting}`, tone, title: "MCP is off: no assistant can reach this desk." };
  if (view.read_only) return { word: `Read-only${waiting}`, tone, title: "MCP is on and Read-only is on: an assistant can read the desk, not propose." };
  return { word: `Can propose${waiting}`, tone, title: "MCP is on and Read-only is off: an assistant may propose orders, and each waits for you." };
}

// ---- the test

export type FailKind = "off" | "token" | "missing" | "unreachable" | "other";

export interface TestTool {
  name: string;
  title: string;
  /** the tool puts a proposal in the queue (`readOnlyHint: false` in its annotations) */
  canPropose: boolean;
}

export type TestOutcome =
  | { ok: true; server: string; version: string; client: string; tools: TestTool[] }
  | { ok: false; kind: FailKind; status: number | null; words: string };

/** One JSON-RPC call to the desk's MCP endpoint (the Inspector's channel): the HTTP status and the body, or a rejection when it did not get through. */
export type Rpc = (method: string, params?: unknown) => Promise<{ status: number; body: unknown }>;

/** The tools of a `tools/list` answer, with what each can do. */
export function toolFacts(body: unknown): TestTool[] {
  const list = (body as { result?: { tools?: unknown } } | null)?.result?.tools;
  if (!Array.isArray(list)) return [];
  return list
    .filter((tool): tool is Record<string, unknown> => typeof tool === "object" && tool !== null && typeof (tool as { name?: unknown }).name === "string")
    .map((tool) => {
      const name = tool.name as string;
      const annotations = (typeof tool.annotations === "object" && tool.annotations !== null ? tool.annotations : {}) as { readOnlyHint?: unknown; title?: unknown };
      return {
        name,
        title: typeof tool.title === "string" ? tool.title : typeof annotations.title === "string" ? annotations.title : name,
        canPropose: annotations.readOnlyHint === false || name === "propose_order",
      };
    });
}

/** What to do about a failed test, by what the desk said. `server` is the desk's own sentence, kept when the kind has no words of its own. */
export function failWords(kind: FailKind, status: number | null, server: string): string {
  if (kind === "off") return "The desk refused (403): MCP is off. Switch MCP on in step 1, then test again.";
  if (kind === "token") return "The desk did not accept the token (401). It was changed while the test ran: test again. If it repeats, rotate the token in Setup, Feeds & MCP.";
  if (kind === "missing") return "The desk answered 404: it has no MCP endpoint at this address, or it forgot the test's session twice in a row. Restart KERF, then test again.";
  if (kind === "unreachable") return "The desk did not answer. Check that KERF is running and that this window shows a live connection (the dot in the top bar), then test again.";
  return `The desk answered${status ? ` with HTTP ${status}` : ""}: ${server || "no words"}. Test again; if it repeats, copy the sanitized diagnostics from the command palette and report it.`;
}

function failure(status: number, body: unknown): TestOutcome | null {
  const words = rpcFailure(status, body);
  if (status < 400 && words === null) return null;
  const kind: FailKind = status === 403 ? "off" : status === 401 ? "token" : status === 404 ? "missing" : "other";
  return { ok: false, kind, status, words: failWords(kind, status, words ?? "") };
}

/** A call that never got through: the token route said MCP is off (no token yet), or the desk did not answer at all. */
function thrown(error: unknown): TestOutcome {
  const text = error instanceof Error ? error.message : String(error);
  const kind: FailKind = /switch MCP on|MCP is off/i.test(text) ? "off" : "unreachable";
  return { ok: false, kind, status: null, words: failWords(kind, null, text) };
}

/**
 * The test: `initialize`, then `tools/list`, through the Inspector's channel. It reads what the desk says it is, the name the desk gives this
 * client, and the tools an assistant would be offered now. It calls no tool and changes nothing.
 */
export async function runConnectionTest(rpc: Rpc): Promise<TestOutcome> {
  try {
    const start = await rpc("initialize", initializeParams());
    const startFailed = failure(start.status, start.body);
    if (startFailed) return startFailed;
    const info = ((start.body as { result?: { serverInfo?: { title?: unknown; name?: unknown; version?: unknown } } } | null)?.result?.serverInfo ?? {}) as { name?: unknown; version?: unknown };
    const list = await rpc("tools/list");
    const listFailed = failure(list.status, list.body);
    if (listFailed) return listFailed;
    return { ok: true, server: typeof info.name === "string" ? info.name : "kerf", version: typeof info.version === "string" ? info.version : "", client: INSPECTOR_CLIENT.name, tools: toolFacts(list.body) };
  } catch (error) {
    return thrown(error);
  }
}

/** "Connected as kerf-inspector. KERF 1.2.3 offers 9 tools; 1 can propose (propose_order)." */
export function summaryLine(outcome: Extract<TestOutcome, { ok: true }>): string {
  const n = outcome.tools.length;
  const proposing = outcome.tools.filter((tool) => tool.canPropose).map((tool) => tool.name);
  const server = `${outcome.server.toUpperCase()}${outcome.version ? ` ${outcome.version}` : ""}`;
  const tools = `${n} ${n === 1 ? "tool" : "tools"}`;
  const can = proposing.length === 0 ? "none can propose" : `${proposing.length} can propose (${proposing.join(", ")})`;
  return `Connected as ${outcome.client}. ${server} offers ${tools}; ${can}.`;
}

/** The result of a test that got through, in plain words, before the technical line. */
export function plainResult(outcome: Extract<TestOutcome, { ok: true }>, mayPropose: boolean, auto = false): string {
  const canPropose = mayPropose && outcome.tools.some((tool) => tool.canPropose);
  return canPropose
    ? auto
      ? "It works: an assistant can reach this desk, read it and propose orders. Auto-confirm is on, so in Paper each one goes out by itself."
      : "It works: an assistant can reach this desk, read it and propose orders. Each proposal waits for you; the assistant cannot place an order itself."
    : "It works: an assistant can reach this desk and read it. It cannot propose orders until May propose orders is on.";
}

// ---- what an agent can and cannot do

const PROPOSE_TOOLS = ["propose_order"];
const OWN_TOOLS = ["get_proposals", "get_agent_scorecard"];
const BACKTEST_TOOL = "run_script_backtest";

/** What an agent cannot do, whatever the switches say. These are the contract of the proposal bus (docs: an agent can only propose). */
export const CANNOT: readonly string[] = [
  "Place, change or cancel an order. A proposal is a request, nothing is sent for it.",
  "Confirm or reject a proposal, or change the limits: that route answers this page's own session, never an assistant's token.",
  "See another agent's proposals or scorecard row: each agent sees its own.",
];

export interface Abilities {
  can: string[];
  /** what it could do with another switch, and which */
  notNow: string[];
  cannot: readonly string[];
}

/** What the tools the desk offers let an agent do, in plain words; what it would need for the rest. */
export function abilities(tools: readonly Pick<TestTool, "name">[], opts: { mayPropose: boolean; backtestFlag: boolean }): Abilities {
  const names = new Set(tools.map((tool) => tool.name));
  const reads = tools.filter((tool) => !PROPOSE_TOOLS.includes(tool.name) && !OWN_TOOLS.includes(tool.name) && tool.name !== BACKTEST_TOOL).length;
  const can: string[] = [];
  const notNow: string[] = [];
  if (reads > 0) can.push(`Read the desk (${reads} ${reads === 1 ? "tool" : "tools"}): market data, order flow, whales, your journal and your risk.`);
  if (names.has(BACKTEST_TOOL)) can.push("Run a KERF Script backtest over a market's history. It reads; it places nothing.");
  else notNow.push(opts.mayPropose ? "Run a backtest: the desk has to be started with --mcp-allow-backtest." : "Run a backtest: needs May propose orders on, and the desk started with --mcp-allow-backtest.");
  if (PROPOSE_TOOLS.some((name) => names.has(name))) can.push("Propose an order. It waits for your key and expires if you do not decide.");
  else notNow.push("Propose an order: switch May propose orders on in step 1.");
  if (OWN_TOOLS.some((name) => names.has(name))) can.push("Read what became of its own proposals, and its own scorecard row.");
  return { can, notNow, cannot: CANNOT };
}
