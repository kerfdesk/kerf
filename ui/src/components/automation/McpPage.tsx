// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// "For developers" of the AI assistant page (v1.3.1; it was the page MCP & API): the tools an assistant may call, the Inspector that tries one, the HTTP
// form with the token's hint and Rotate token, the clients that called and the audit log of every call. The desk is asked every 2 s while the page
// is shown (src/mcpStore.ts); the token is fetched only when its Copy is pressed and never stays on screen.

import { copyOut } from "../../copyOut";
import { useState } from "react";
import {
  HTTP_COPY_HINT,
  auditWhat,
  bytesText,
  filterAudit,
  filterChoices,
  httpText,
  lastSeenText,
  toolsSummary,
  whyOffText,
} from "../../mcp";
import { httpClipboardNow, setMcpView, useMcp } from "../../mcpStore";
import { share } from "../../shareMode";
import { post, useStore } from "../../store";
import { toast, toastError } from "../../toast";
import type { McpAudit, McpClient, McpTool, McpView } from "../../types";
import { McpInspector } from "../McpInspector";
import { Select } from "../Select";
import { ConfirmDialog } from "../ui";
import { DataTable, type Column } from "../kit";
import { Empty, PagePanel, State } from "../page/parts";
import { deskClock, deskTimeHead, useDeskZone } from "../../deskTime";

function ToolsCard(props: { view: McpView }) {
  const { view } = props;
  const columns: Column<McpTool>[] = [
    {
      key: "name",
      head: "Tool",
      left: true,
      cell: (tool) => (
        <span
          className="text-fg"
          data-mcp-tool={tool.name}
          data-enabled={tool.enabled ? "1" : "0"}
          title={whyOffText(tool)}
        >
          {tool.name}
        </span>
      ),
    },
    {
      key: "state",
      head: "State",
      left: true,
      cell: (tool) => (
        <State tone={tool.enabled ? "ok" : "off"}>
          {tool.enabled ? "On" : "Off"}
        </State>
      ),
    },
    {
      key: "what",
      head: "What it does",
      left: true,
      cell: (tool) => (
        <span
          className="block max-w-[520px] truncate font-sans text-value text-fg-dim"
          title={
            tool.enabled ? tool.description : (tool.why_off ?? "Switched off")
          }
        >
          {tool.enabled ? tool.title : (tool.why_off ?? "Switched off")}
        </span>
      ),
    },
  ];
  return (
    <PagePanel
      title="Tools"
      flush
      data={{ "data-kit-card": "tools", "data-mcp-tools": "" }}
      sub="what an assistant may call, and why one is off"
      right={
        <span className="mono text-read text-fg-dim">
          {toolsSummary(view.tools)}
        </span>
      }
    >
      <DataTable
        label="Tools"
        rows={view.tools}
        rowKey={(tool) => tool.name}
        columns={columns}
        minWidth={560}
      />
    </PagePanel>
  );
}

function AuditCard(props: { view: McpView }) {
  const { view } = props;
  const [filter, setFilter] = useState("all");
  const rows = filterAudit(view.audit, filter);
  const columns: Column<McpAudit>[] = [
    {
      key: "t",
      head: deskTimeHead(),
      left: true,
      cell: (row) => (
        <span className="text-fg-faint">{deskClock(row.t_ms)}</span>
      ),
    },
    {
      key: "client",
      head: "Client",
      left: true,
      cell: (row) => <span className="text-fg-dim">{row.client}</span>,
    },
    {
      key: "what",
      head: "Call",
      left: true,
      cell: (row) => <span className="font-semibold">{auditWhat(row)}</span>,
    },
    {
      key: "args",
      head: "Arguments",
      left: true,
      cell: (row) => (
        <span
          className="block max-w-[200px] truncate text-fg-dim"
          title={row.args}
        >
          {row.args}
        </span>
      ),
    },
    {
      key: "ok",
      head: "Result",
      left: true,
      cell: (row) => (
        <span
          className={row.ok ? "bv-ink-lime" : "bv-ink-red"}
          title={row.error ?? "ok"}
          data-mcp-audit-row={row.ok ? "ok" : "error"}
        >
          {row.ok ? "ok" : `✕ ${row.error ?? "error"}`}
        </span>
      ),
    },
    {
      key: "ms",
      head: "Took",
      cell: (row) => <span className="text-fg-dim">{row.ms} ms</span>,
    },
    {
      key: "bytes",
      head: "Size",
      cell: (row) => (
        <span className="text-fg-dim">{bytesText(row.bytes)}</span>
      ),
    },
  ];
  return (
    <PagePanel
      title="Audit log"
      flush
      data={{ "data-kit-card": "audit", "data-mcp-audit": "" }}
      sub={`every call of an assistant, with what it asked and what it got · ${view.audit.length}`}
      right={
        view.audit.length > 0 && (
          <Select
            size="sm"
            className="!w-[200px]"
            label="Show the calls of one tool"
            title="Show the calls of one tool only"
            value={filter}
            options={filterChoices(view.tools, view.audit)}
            onChange={setFilter}
          />
        )
      }
    >
      {view.audit.length === 0 ? (
        <Empty title="No calls yet">
          Each call an assistant makes is listed here.
        </Empty>
      ) : rows.length === 0 ? (
        <Empty title="No call of this tool">
          Choose another tool in the list.
        </Empty>
      ) : (
        <div className="pg-scroll bv-scroll max-h-[320px]">
          <DataTable
            label="Audit log"
            rows={rows}
            rowKey={(row) =>
              `${row.t_ms}-${row.method}-${row.args}-${row.ms}-${row.bytes}-${row.client}`
            }
            columns={columns}
            minWidth={720}
          />
        </div>
      )}
    </PagePanel>
  );
}

function HttpCard(props: { view: McpView; sandbox: boolean }) {
  const { view, sandbox } = props;
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [rotating, setRotating] = useState(false);
  const copy = async () => {
    try {
      // the token is in it: a window that keeps the clipboard closed gets it in the desk's dialog, drawn as dots (src/copyOut.ts)
      setCopied((await copyOut(await httpClipboardNow(view), "the URL and the header", { secret: true })) ? "copied" : "failed");
    } catch (error) {
      setCopied("failed");
      toastError("Not copied", error);
    }
    setTimeout(() => setCopied("idle"), 2500);
  };
  return (
    <PagePanel
      title="HTTP and token"
      sub="for a client that cannot start a program"
      data={{ "data-kit-card": "http" }}
    >
      <div data-mcp-copy="http">
        <div className="bv-cap mb-1">URL and header</div>
        <pre className="mono max-h-[120px] overflow-auto whitespace-pre-wrap break-all inset rounded-ctl px-2.5 py-2 text-read leading-relaxed text-fg-dim">
          {httpText(view)}
        </pre>
        <p className="mt-1.5 text-read text-fg-faint">{HTTP_COPY_HINT}</p>
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            className="btn flex-1"
            disabled={sandbox || !view.token_hint}
            title={
              sandbox
                ? "No token in the sandbox: it has no server to hold one"
                : "Copy the URL and the header, with the real token, to the clipboard"
            }
            onClick={() => void copy()}
          >
            {copied === "copied"
              ? "Copied"
              : copied === "failed"
                ? "Not copied"
                : "Copy"}
          </button>
          <button
            type="button"
            className="btn flex-1"
            disabled={sandbox}
            data-mcp-rotate
            title={
              sandbox
                ? "not available in the browser sandbox"
                : "Make a new token: every client that holds the old one stops working"
            }
            onClick={() => setRotating(true)}
          >
            Rotate token
          </button>
        </div>
        <p className="mt-2 text-read text-fg-faint" data-mcp-token>
          The token (
          {view.token_hint ? share.secret(view.token_hint) : "none yet"}) is
          never shown in full.
        </p>
      </div>
      {rotating && (
        <ConfirmDialog
          title="Rotate the token"
          confirmLabel="Rotate"
          danger
          onClose={() => setRotating(false)}
          onConfirm={async () => {
            setMcpView(await post<McpView>("/api/mcp/rotate-token"));
            toast(
              "MCP token rotated: copy the new one before connecting a client again",
              "ok",
            );
          }}
        >
          <p>
            Every client that holds the old token stops working until you give
            it the new one. Copy the HTTP block again after this.
          </p>
        </ConfirmDialog>
      )}
    </PagePanel>
  );
}

function ClientsCard(props: { view: McpView }) {
  const { view } = props;
  const now = useStore((s) => s.state?.now ?? Date.now());
  const columns: Column<McpClient>[] = [
    {
      key: "name",
      head: "Client",
      left: true,
      cell: (client) => (
        <span className="font-sans font-semibold">{client.name}</span>
      ),
    },
    {
      key: "version",
      head: "Version",
      left: true,
      cell: (client) => <span className="text-fg-dim">{client.version}</span>,
    },
    {
      key: "transport",
      head: "Via",
      left: true,
      cell: (client) => <span className="text-fg-dim">{client.transport}</span>,
    },
    {
      key: "seen",
      head: "Last call",
      cell: (client) => (
        <span className="text-fg-dim">{lastSeenText(client.last_ms, now)}</span>
      ),
    },
  ];
  return (
    <PagePanel
      title="Connected clients"
      flush
      data={{ "data-kit-card": "clients", "data-mcp-clients": "" }}
      sub={
        view.clients.length === 0
          ? "the assistants that have called the server"
          : `${view.clients.length} called the server`
      }
    >
      {view.clients.length === 0 ? (
        <Empty title="No assistant has called the server yet">
          Copy the text on this page into yours.
        </Empty>
      ) : (
        <DataTable
          label="Connected clients"
          rows={view.clients}
          rowKey={(client) => `${client.name}-${client.transport}`}
          columns={columns}
        />
      )}
    </PagePanel>
  );
}

export function McpPage() {
  useDeskZone();
  const { view, refresh } = useMcp();
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  if (!view) return <Empty title="Reading the settings…" />;
  return (
    <div className="grid gap-1.5" data-mcp-page data-mcp-enabled={view.enabled ? "1" : "0"}>
      <ToolsCard view={view} />
      <McpInspector view={view} sandbox={sandbox} onCalled={refresh} panel />
      <AuditCard view={view} />
      <HttpCard view={view} sandbox={sandbox} />
      <ClientsCard view={view} />
    </div>
  );
}
