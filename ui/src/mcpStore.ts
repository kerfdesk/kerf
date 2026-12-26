// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The page's one copy of the desk's MCP settings (`GET /api/mcp`), shared by Setup -> Feeds & MCP and the Connect your AI panel: both read the
// same view and both change it through the same two calls, so a switch pressed in one is the state of the other at once. The desk holds the
// truth; this is the last answer of it. It is read when a place that shows it opens and every 2 s while one is open (not while the page is
// hidden), and it is forgotten when the last of them closes. The token is never in it: only its first characters (`token_hint`).

import { useEffect } from "react";
import { httpClipboard } from "./mcp";
import { createCell } from "./prefs";
import { setIdentityTerms } from "./shareMode";
import { get, post } from "./store";
import type { McpView } from "./types";

const POLL_MS = 2000;

/** The names the assistants gave themselves (the clients and the audit log) are among what share mode hides. */
function rememberClients(view: McpView): void {
  setIdentityTerms([...(view.clients ?? []).map((client) => client.name), ...(view.audit ?? []).map((row) => row.client)], "mcp");
}

const viewCell = createCell<McpView | null>(null);
const errorCell = createCell("");
let watchers = 0;
let timer: ReturnType<typeof setInterval> | null = null;
/** Answers come back in any order: only the newest request's answer is kept. */
let asked = 0;

function read(force = false): void {
  if (watchers === 0) return;
  if (!force && typeof document !== "undefined" && document.hidden) return;
  const mine = (asked += 1);
  get<McpView>("/api/mcp")
    .then((next) => {
      if (watchers === 0 || mine < asked) return;
      rememberClients(next);
      viewCell.set(next);
      errorCell.set("");
    })
    .catch((e: Error) => {
      if (watchers > 0 && mine === asked) errorCell.set(e.message);
    });
}

/** The desk's MCP settings for a component, kept fresh while it is on screen. */
export function useMcp(): { view: McpView | null; error: string; set: (view: McpView) => void; refresh: () => void } {
  useEffect(() => {
    watchers += 1;
    if (watchers === 1) timer = setInterval(read, POLL_MS);
    read(true);
    return () => {
      watchers -= 1;
      if (watchers === 0) {
        if (timer) clearInterval(timer);
        timer = null;
        viewCell.set(null);
        errorCell.set("");
      }
    };
  }, []);
  // after a call of the Inspector: its row is in the audit log now, not 2 s from now
  return { view: viewCell.use(), error: errorCell.use(), set: setMcpView, refresh: () => read(true) };
}

/** Keeps an answer of a route that returns the view (a switch, a new token) as the page's copy at once. */
export function setMcpView(view: McpView): void {
  rememberClients(view);
  viewCell.set(view);
  errorCell.set("");
}

/** `POST /api/mcp/config`: MCP on or off, Read-only on or off. Rejects with the desk's own words (MCP forced on by the start option, the sandbox). */
export async function configureMcp(patch: { enabled?: boolean; read_only?: boolean; propose_look?: boolean }): Promise<McpView> {
  const next = await post<McpView>("/api/mcp/config", patch);
  setMcpView(next);
  return next;
}

/** What Copy puts on the clipboard for the HTTP form: the token is fetched now, for this one copy, and never kept. */
export async function httpClipboardNow(view: Pick<McpView, "http">): Promise<string> {
  const { token } = await post<{ token: string }>("/api/mcp/token");
  return httpClipboard(view, token);
}
