// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The MCP section of Setup: KERF serves a local MCP server so an AI assistant can read the desk and, with read-only off, propose an
// order that a person confirms (never place one). Each part is one row (Setup's Block): the switch (off by default), the read-only switch (on by default), the tools
// and why one is off, the two ways to connect (a client that starts a program, over stdio; HTTP with a bearer token), the clients that called
// and the audit log of every call, and the Inspector that tries a tool from the page. The technical text folds under Details.
// The page asks the desk every 2 s while it is shown (src/mcpStore.ts, the one copy Connect your AI shares); the token is fetched only when its Copy
// button is pressed (or for one call of the Inspector) and never stays on screen or in the page. The first card opens the Connect your AI panel.

import { useCallback, useState } from "react";
import { entryMark } from "../connectAi";
import { openConnectAi } from "../connectAiStore";
import { cx, fmtTime } from "../format";
import { HTTP_COPY_HINT, NEVER_TRADES, READ_ONLY_ON, auditWhat, bytesText, configText, filterAudit, filterChoices, httpText, lastSeenText, readOnlyOffNote, stdioShort, toolsSummary, whyOffText } from "../mcp";
import { configureMcp, httpClipboardNow, setMcpView, useMcp } from "../mcpStore";
import { share } from "../shareMode";
import { post, useStore } from "../store";
import { toast } from "../toast";
import type { McpView } from "../types";
import { CopyBlock } from "./McpCopy";
import { McpInspector } from "./McpInspector";
import { ProposalsSettings } from "./ProposalsSettings";
import { Callout, Block, StateWord, Switch } from "./setup/shared";
import { ConfirmDialog, EmptyState, ErrorLine } from "./ui";
import { Select } from "./Select";

export function McpPanel(props: { /** Basic: the switch, what an assistant may do and the way in; the tools, the blocks to copy, the token and the log are in All settings */ level?: "basic" | "advanced" }) {
  const { view, error, refresh } = useMcp();
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const [filter, setFilter] = useState("all");
  const [change, setChange] = useState("");
  const [rotating, setRotating] = useState(false);
  const now = useStore((s) => s.state?.now ?? Date.now());

  const configure = useCallback(
    async (patch: { enabled?: boolean; read_only?: boolean }) => {
      setChange("");
      try {
        await configureMcp(patch);
      } catch (e) {
        setChange((e as Error).message);
      }
    },
    [],
  );

  if (!view) {
    return (
      <div data-mcp-panel>
        {error ? <ErrorLine message={error} /> : <EmptyState name="mcp-loading" title="Reading the MCP settings…" />}
      </div>
    );
  }
  const rows = filterAudit(view.audit, filter);
  // the word of the first card is the entry's word in Desk Health (what an assistant could do now), without the count of proposals that wait
  const mark = entryMark(view, { sandbox, unreadable: false, waiting: 0 });
  const choices = filterChoices(view.tools, view.audit);
  return (
    <div className="grp-rows" data-mcp-panel data-mcp-enabled={view.enabled ? "1" : "0"}>
      <Block
        row="mcp-connect"
        title="Connect your AI"
        hint="Three steps: switch it on, copy the block for your assistant, test the connection. The switches below are the same ones."
        aside={
          <>
            <StateWord on={view.enabled} warn={sandbox}>
              {mark.word}
            </StateWord>
            <button type="button" className="btn btn-strong" data-mcp-connect-open title="Open the Connect your AI panel: switch, copy, test" onClick={openConnectAi}>
              Open
            </button>
          </>
        }
      />
      <Block
        row="mcp-server"
        title="MCP server"
        hint={sandbox ? "Lets an AI assistant read the desk through a local server. Not available in the browser." : view.enabled ? "Answering on this machine only. An assistant can read the desk and propose orders; it never places one." : "Lets an AI assistant read the desk through a local server. Off by default."}
        data={{ "mcp-switch": "enabled" }}
        aside={
          <>
            <StateWord on={view.enabled} />
            <Switch checked={view.enabled} disabled={sandbox} onChange={(enabled) => void configure({ enabled })} label={`MCP server: ${view.enabled ? "On" : "Off"}`} title={sandbox ? "not available in the browser sandbox" : undefined} />
          </>
        }
        details={
          <div className="text-read text-fg-dim" data-mcp-never>
            <span className="font-semibold text-fg">KERF serves a local MCP server so an AI assistant can read the desk and propose orders. </span>
            {NEVER_TRADES}
          </div>
        }
      >
        {sandbox && (
          <Callout data="mcp-sandbox">
            <span data-mcp-sandbox>An MCP server is a part of the desk (kerf.exe) and listens on your machine: it does not run in this browser. The paths below are examples.</span>
          </Callout>
        )}
        <ErrorLine message={change} />
      </Block>

      <Block
        row="mcp-read-only"
        title="Read-only"
        hint={view.read_only ? "On by default: the assistant reads market data and your account's state, and nothing else." : "Off: the assistant may also propose orders and run a backtest."}
        data={{ "mcp-switch": "read-only" }}
        aside={
          <>
            <StateWord on={view.read_only} />
            <Switch checked={view.read_only} onChange={(read_only) => void configure({ read_only })} label={`Read-only: ${view.read_only ? "On" : "Off"}`} />
          </>
        }
        details={
          <div className="text-read leading-relaxed text-fg-dim" data-mcp-read-only-note>
            {view.read_only ? READ_ONLY_ON : readOnlyOffNote(view.backtest_flag)}
          </div>
        }
      />

      <ProposalsSettings mcp={view} sandbox={sandbox} />

      {props.level !== "basic" && (
        <>
      <Block
        row="mcp-tools"
        data={{ "mcp-tools": "" }}
        title="Tools"
        hint="What an assistant may call, and why one is off."
        aside={<span className="num text-read text-fg-dim">{toolsSummary(view.tools)}</span>}
        details={
          <ul>
            {view.tools.map((tool) => (
              <li key={tool.name} className="flex items-baseline gap-2 border-b border-line py-1.5 last:border-b-0" data-mcp-tool={tool.name} data-enabled={tool.enabled ? "1" : "0"} title={whyOffText(tool)}>
                <span className={cx("chip shrink-0", tool.enabled ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line-strong text-fg-dim")}>{tool.enabled ? "on" : "off"}</span>
                <span className="num shrink-0 text-read text-fg">{tool.name}</span>
                <span className="min-w-0 flex-1 truncate text-read text-fg-dim">{tool.enabled ? tool.title : (tool.why_off ?? "Switched off")}</span>
              </li>
            ))}
          </ul>
        }
        detailsLabel="The tools"
      />

      <McpInspector view={view} sandbox={sandbox} onCalled={refresh} />

      <CopyBlock id="stdio" title="MCP client / stdio" hint={stdioShort(view)} text={configText(view)} onCopy={async () => configText(view)} />
      <CopyBlock id="http" title="HTTP" hint={HTTP_COPY_HINT} text={httpText(view)} onCopy={() => httpClipboardNow(view)} />
      <Block
        row="mcp-token"
        title="Token"
        hint={`The token (${view.token_hint ? share.secret(view.token_hint) : "none yet"}) is never shown in full.`}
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
        {view.clients.length === 0 && <EmptyState name="no-clients" title="No assistant has called the server yet" hint="Connect one with the stdio or HTTP block above." />}
      </Block>

      <Block
        row="mcp-audit"
        data={{ "mcp-audit": "" }}
        title={`Audit log · ${view.audit.length}`}
        hint="Every call of an assistant, with what it asked and what it got."
        details={
          view.audit.length === 0 ? undefined : (
            <div className="space-y-2">
              <Select className="w-[240px]" label="Show the calls of one tool" title="Show the calls of one tool only" value={filter} options={choices} onChange={setFilter} />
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
        </>
      )}
      {rotating && (
        <ConfirmDialog
          title="Rotate the token"
          confirmLabel="Rotate"
          danger
          onClose={() => setRotating(false)}
          onConfirm={async () => {
            setMcpView(await post<McpView>("/api/mcp/rotate-token"));
            toast("MCP token rotated: copy the new one before connecting a client again", "ok");
          }}
        >
          <p>Every client that holds the old token stops working until you give it the new one. Copy the HTTP block again after this.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
