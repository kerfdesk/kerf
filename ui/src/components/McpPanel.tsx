// The MCP section of Setup: KERF serves a local MCP server so an AI assistant can read the desk, never
// trade. Each part is one row (Setup's Block): the switch (off by default), the read-only switch (on by default), the tools
// and why one is off, the two ways to connect (Claude Desktop over stdio, HTTP with a bearer token), the clients that called
// and the audit log of every call, and the Inspector that tries a tool from the page. The technical text folds under Details.
// The page asks the desk every 2 s while it is shown; the token is fetched only when its Copy button is pressed (or for one
// call of the Inspector) and never stays on screen or in the page.

import { useCallback, useEffect, useRef, useState } from "react";
import { cx, fmtTime } from "../format";
import { NEVER_TRADES, READ_ONLY_ON, auditWhat, bytesText, configText, filterAudit, filterChoices, httpClipboard, httpText, lastSeenText, readOnlyOffNote, toolsSummary, whyOffText } from "../mcp";
import { get, post, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { McpView } from "../types";
import { McpInspector } from "./McpInspector";
import { Block, StateWord, Switch } from "./setup/shared";
import { ConfirmDialog, EmptyState, ErrorLine } from "./ui";

const POLL_MS = 2000;

/** The desk's MCP state, read now and every 2 s while the section is on screen. */
function useMcp(): { view: McpView | null; error: string; set: (view: McpView) => void; refresh: () => void } {
  const [view, setView] = useState<McpView | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const read = useCallback((force = false) => {
    if (!force && typeof document !== "undefined" && document.hidden) return;
    get<McpView>("/api/mcp")
      .then((next) => {
        if (!alive.current) return;
        setView(next);
        setError("");
      })
      .catch((e: Error) => alive.current && setError(e.message));
  }, []);
  useEffect(() => {
    alive.current = true;
    read();
    const timer = setInterval(read, POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, [read]);
  // after a call of the Inspector: its row is in the audit log now, not 2 s from now
  const refresh = useCallback(() => read(true), [read]);
  return { view, error, set: setView, refresh };
}

/** One way to connect an assistant: its Copy button on the row, the text it copies folded under Details. */
function CopyBlock(props: { title: string; hint: string; text: string; onCopy: () => Promise<string>; id: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <Block
      row={`mcp-copy-${props.id}`}
      data={{ "mcp-copy": props.id }}
      title={props.title}
      hint={<span title={props.hint}>{props.hint}</span>}
      aside={
        <button
          type="button"
          className="btn"
          title={`Copy ${props.title.toLowerCase()} to the clipboard`}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(await props.onCopy());
              setState("copied");
            } catch (error) {
              setState("failed");
              toastError("Not copied", error);
            }
            setTimeout(() => setState("idle"), 2500);
          }}
        >
          {state === "copied" ? "Copied" : state === "failed" ? "Not copied" : "Copy"}
        </button>
      }
      detailsLabel="What is copied"
      details={<pre className="num max-h-[160px] overflow-auto whitespace-pre rounded-ctl border border-line-strong bg-input px-3 py-2 text-2xs leading-snug text-fg">{props.text}</pre>}
    />
  );
}

export function McpPanel() {
  const { view, error, set, refresh } = useMcp();
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const [filter, setFilter] = useState("all");
  const [change, setChange] = useState("");
  const [rotating, setRotating] = useState(false);
  const now = useStore((s) => s.state?.now ?? Date.now());

  const configure = useCallback(
    async (patch: { enabled?: boolean; read_only?: boolean }) => {
      setChange("");
      try {
        set(await post<McpView>("/api/mcp/config", patch));
      } catch (e) {
        setChange((e as Error).message);
      }
    },
    [set],
  );

  if (!view) {
    return (
      <div data-mcp-panel>
        {error ? <ErrorLine message={error} /> : <EmptyState name="mcp-loading" title="Reading the MCP settings…" />}
      </div>
    );
  }
  const rows = filterAudit(view.audit, filter);
  const choices = filterChoices(view.tools, view.audit);
  return (
    <div className="space-y-3" data-mcp-panel data-mcp-enabled={view.enabled ? "1" : "0"}>
      <Block
        row="mcp-server"
        title="MCP server"
        hint={sandbox ? "Lets an AI assistant read the desk through a local server. Not available in the browser sandbox." : view.enabled ? "Answering on this machine only. An assistant can read the desk and never trade." : "Lets an AI assistant read the desk through a local server. Off by default."}
        data={{ "mcp-switch": "enabled" }}
        aside={
          <>
            <StateWord on={view.enabled} />
            <Switch checked={view.enabled} disabled={sandbox} onChange={(enabled) => void configure({ enabled })} label={`MCP server: ${view.enabled ? "ON" : "OFF"}`} title={sandbox ? "not available in the browser sandbox" : undefined} />
          </>
        }
        details={
          <div className="text-xs text-fg-dim" data-mcp-never>
            <span className="font-semibold text-fg">KERF serves a local MCP server so an AI assistant can read the desk. </span>
            {NEVER_TRADES}
          </div>
        }
      >
        {sandbox && (
          <div className="rounded-ctl border border-amber/40 bg-amber/10 px-3 py-2 text-xs font-semibold text-amber" data-mcp-sandbox>
            An MCP server is a part of the desk (kerf.exe) and listens on your machine: it does not run in this browser sandbox. The paths below are examples.
          </div>
        )}
        <ErrorLine message={change} />
      </Block>

      <Block
        row="mcp-read-only"
        title="Read-only"
        hint={view.read_only ? "On by default: the assistant reads market data and your account's state, and nothing else." : "Off: the assistant may also run a backtest."}
        data={{ "mcp-switch": "read-only" }}
        aside={
          <>
            <StateWord on={view.read_only} />
            <Switch checked={view.read_only} onChange={(read_only) => void configure({ read_only })} label={`Read-only: ${view.read_only ? "ON" : "OFF"}`} />
          </>
        }
        details={
          <div className="text-xs leading-relaxed text-fg-dim" data-mcp-read-only-note>
            {view.read_only ? READ_ONLY_ON : readOnlyOffNote(view.backtest_flag)}
          </div>
        }
      />

      <Block
        row="mcp-tools"
        data={{ "mcp-tools": "" }}
        title="Tools"
        hint="What an assistant may call, and why one is off."
        aside={<span className="num text-xs text-fg-dim">{toolsSummary(view.tools)}</span>}
        details={
          <ul>
            {view.tools.map((tool) => (
              <li key={tool.name} className="flex items-baseline gap-2 border-b border-line py-1.5 last:border-b-0" data-mcp-tool={tool.name} data-enabled={tool.enabled ? "1" : "0"} title={whyOffText(tool)}>
                <span className={cx("chip shrink-0", tool.enabled ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line-strong text-fg-dim")}>{tool.enabled ? "on" : "off"}</span>
                <span className="num shrink-0 text-xs text-fg">{tool.name}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-fg-dim">{tool.enabled ? tool.title : (tool.why_off ?? "Switched off")}</span>
              </li>
            ))}
          </ul>
        }
        detailsLabel="The tools"
      />

      <McpInspector view={view} sandbox={sandbox} onCalled={refresh} />

      <CopyBlock id="stdio" title="Claude Desktop / stdio" hint={`${view.stdio.command} ${view.stdio.args.join(" ")}`} text={configText(view)} onCopy={async () => configText(view)} />
      <CopyBlock
        id="http"
        title="HTTP"
        hint="The token is fetched when you press Copy and never stays on screen."
        text={httpText(view)}
        onCopy={async () => {
          const { token } = await post<{ token: string }>("/api/mcp/token");
          return httpClipboard(view, token);
        }}
      />
      <Block
        row="mcp-token"
        title="Token"
        hint={`The token (${view.token_hint || "none yet"}) is never shown in full.`}
        aside={
          <button type="button" className="btn" disabled={sandbox} title={sandbox ? "not available in the browser sandbox" : "Make a new token: every client that holds the old one stops working"} onClick={() => setRotating(true)}>
            Rotate token
          </button>
        }
      />

      <Block
        row="mcp-clients"
        data={{ "mcp-clients": "" }}
        title="Connected clients"
        hint={view.clients.length === 0 ? "The assistants that have called the server." : `${view.clients.length} assistant${view.clients.length === 1 ? "" : "s"} called the server.`}
        details={
          view.clients.length === 0 ? undefined : (
            <table className="w-full">
              <tbody>
                {view.clients.map((client) => (
                  <tr key={`${client.name}-${client.transport}`}>
                    <td className="td font-sans text-fg">{client.name}</td>
                    <td className="td text-fg-dim">{client.version}</td>
                    <td className="td text-fg-dim">{client.transport}</td>
                    <td className="td text-right text-fg-dim">{lastSeenText(client.last_ms, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
        detailsLabel="The clients"
      >
        {view.clients.length === 0 && <EmptyState name="no-clients" title="No assistant has called the server yet" hint="Connect one with the Claude Desktop or HTTP block above." />}
      </Block>

      <Block
        row="mcp-audit"
        data={{ "mcp-audit": "" }}
        title={`Audit log · ${view.audit.length}`}
        hint="Every call of an assistant, with what it asked and what it got."
        details={
          view.audit.length === 0 ? undefined : (
            <div className="space-y-2">
              <select className="field w-[240px]" aria-label="Show the calls of one tool" title="Show the calls of one tool only" value={filter} onChange={(event) => setFilter(event.target.value)}>
                {choices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
              {rows.length === 0 ? (
                <EmptyState name="no-call" title="No call of this tool" hint="Choose another tool in the list." />
              ) : (
                <div className="max-h-[220px] overflow-auto">
                  <table className="w-full">
                    <tbody>
                      {rows.map((row, i) => (
                        <tr key={`${row.t_ms}-${i}`} className={cx(!row.ok && "bg-ask/[0.06]")} data-mcp-audit-row={row.ok ? "ok" : "error"}>
                          <td className="td text-fg-dim">{fmtTime(row.t_ms)}</td>
                          <td className="td text-fg-dim">{row.client}</td>
                          <td className="td text-fg-dim">{row.transport}</td>
                          <td className="td font-semibold text-fg">{auditWhat(row)}</td>
                          <td className="td max-w-[180px] truncate text-fg-dim" title={row.args}>
                            {row.args}
                          </td>
                          <td className={cx("td", row.ok ? "text-bid" : "text-ask")} title={row.error ?? "ok"}>
                            {row.ok ? "ok" : (row.error ?? "error")}
                          </td>
                          <td className="td text-right text-fg-dim">{row.ms} ms</td>
                          <td className="td text-right text-fg-dim">{bytesText(row.bytes)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )
        }
        detailsLabel="The calls"
      >
        {view.audit.length === 0 && <EmptyState name="no-audit" title="No calls yet" hint="Each call an assistant makes is listed here." />}
      </Block>
      {rotating && (
        <ConfirmDialog
          title="Rotate the token"
          confirmLabel="Rotate"
          danger
          onClose={() => setRotating(false)}
          onConfirm={async () => {
            set(await post<McpView>("/api/mcp/rotate-token"));
            toast("MCP token rotated: copy the new one before connecting a client again", "ok");
          }}
        >
          <p>Every client that holds the old token stops working until you give it the new one. Copy the HTTP block again after this.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
