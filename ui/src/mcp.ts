// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The MCP panel of Setup: how the audit log reads (a filter by tool, ok and error rows), the two copy
// blocks (a ready mcpServers block for an MCP client, and the HTTP url with its header), the tool list's
// words and what each switch allows. No DOM and no React in here, so it is tested on its own
// (tests/mcp.test.mjs).

import { share } from "./shareMode.ts";
import type { McpAudit, McpTool, McpView } from "./types";

/** The audit log shows at most this many rows (the core keeps 200). */
export const AUDIT_SHOWN = 200;

export const NEVER_TRADES = "An agent can only propose an order: a person places it, on this page. No tool places, changes or cancels an order by itself. With Read-only off, the assistant can also propose an order, and run a script over history when backtests are allowed.";

export const READ_ONLY_ON = "Read-only is on: the assistant reads market data, your journal and your risk. It cannot propose an order. That is all it can do.";

/** What turning read-only off allows, in one line (it needs the start flag too). */
export function readOnlyOffNote(backtestFlag: boolean): string {
  return backtestFlag
    ? "Read-only is off: the assistant may also propose an order (propose_order) and run a KERF Script backtest over a market's history (run_script_backtest). A proposal waits for you: the assistant cannot place it."
    : "Read-only is off: the assistant may also propose an order (propose_order). A proposal waits for you: the assistant cannot place it. Backtests also need the desk started with --mcp-allow-backtest: run_script_backtest stays off until it is.";
}

/** "3 of 6 tools on". */
export function toolsSummary(tools: readonly McpTool[]): string {
  const on = tools.filter((tool) => tool.enabled).length;
  return `${on} of ${tools.length} tools on`;
}

/** The names the audit log can be filtered by: every tool of the list, then the calls that were no tool. */
export function filterChoices(tools: readonly McpTool[], audit: readonly McpAudit[]): { value: string; label: string }[] {
  const names = new Set(tools.map((tool) => tool.name));
  for (const row of audit) if (row.tool) names.add(row.tool);
  const choices = [{ value: "all", label: "All calls" }, ...[...names].map((name) => ({ value: name, label: name }))];
  if (audit.some((row) => row.tool === null)) choices.push({ value: "none", label: "Not a tool (initialize, list)" });
  return choices;
}

/** The rows of the filter, newest first, as the core sent them. */
export function filterAudit(audit: readonly McpAudit[], filter: string): McpAudit[] {
  const rows = filter === "all" ? audit : filter === "none" ? audit.filter((row) => row.tool === null) : audit.filter((row) => row.tool === filter);
  return rows.slice(0, AUDIT_SHOWN);
}

/**
 * What the row's call was: the tool, else the method. A `proposal/<event>` row (what became of a proposal: created, confirmed, rejected...) is
 * written by the desk, not by a call, and says its event, so a list of them can be read.
 */
export function auditWhat(row: McpAudit): string {
  return row.method.startsWith("proposal/") ? row.method : (row.tool ?? row.method);
}

/** "1.2 KB" for a reply's size. */
export function bytesText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The ready block for a client's config, pretty-printed. */
export function configText(view: Pick<McpView, "client_config">): string {
  return JSON.stringify(view.client_config, null, 2);
}

/**
 * The stdio form's command line, as one line, with the full paths (what an assistant runs). It holds the path of this desk's config: the cards
 * show `stdioShort` instead, and only the folded block and Copy carry the paths.
 */
export function stdioLine(view: Pick<McpView, "stdio">): string {
  return `${view.stdio.command} ${view.stdio.args.join(" ")}`;
}

/** A part of a command line with a path in it, as its file name (`D:\KERF\kerf.toml` is `kerf.toml`, `--config=/x/kerf.toml` is `--config=kerf.toml`). */
function fileNameOf(part: string): string {
  const eq = part.startsWith("-") ? part.indexOf("=") + 1 : 0;
  const tail = part.slice(eq);
  if (!/[\\/]/.test(tail)) return part;
  return part.slice(0, eq) + (tail.split(/[\\/]/).filter(Boolean).pop() ?? tail);
}

/**
 * The stdio form's command line with the names of its files only (`kerf.exe --mcp --config kerf.toml`, owner 22.12): what a card shows folded, so a
 * screenshot of the desk shows no path of this computer. Copy still copies the whole block with the real paths, and Show config unfolds it.
 */
export function stdioShort(view: Pick<McpView, "stdio">): string {
  return [view.stdio.command, ...view.stdio.args].map(fileNameOf).join(" ");
}

/** The HTTP form: the url and the header, with the token's hint in place of the token (the token itself is fetched on Copy). */
export function httpText(view: Pick<McpView, "http" | "token_hint">, token?: string): string {
  const shown = token ?? (view.token_hint ? share.secret(view.token_hint) : "<token>");
  return `URL: ${view.http.url}\nAuthorization: Bearer ${shown}`;
}

/** The line under the HTTP copy block's name, in Setup and in the Connect your AI panel. */
export const HTTP_COPY_HINT = "The token is fetched when you press Copy and never stays on screen.";

/** The text Copy puts on the clipboard for the HTTP form: the real token, only here. */
export function httpClipboard(view: Pick<McpView, "http">, token: string): string {
  return `${view.http.url}\nAuthorization: Bearer ${token}`;
}

/** How long ago a client was heard, for the client list. */
export function lastSeenText(last_ms: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - last_ms) / 1000));
  if (seconds < 5) return "now";
  if (seconds < 90) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

/** The tooltip of a tool that is off. */
export function whyOffText(tool: McpTool): string {
  return tool.enabled ? tool.description : `${tool.description}\nOff: ${tool.why_off ?? "switched off"}`;
}
