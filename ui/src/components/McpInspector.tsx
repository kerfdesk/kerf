// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The MCP Inspector, in Setup -> MCP: pick a tool of the desk's server, fill its arguments (the fields
// come from the tool's own JSON Schema), run it and read what it answered: the data as a tree that opens and
// closes, or the error's words, with how long it took and how large the answer was. On the desk it is a
// client of the real server: the token comes from the desk's own page (`POST /api/mcp/token`, held for the
// one call and never shown or kept), and the call goes to `POST /mcp` as JSON-RPC like any assistant's, so it
// is in the audit log like any other. In the browser sandbox there is no server: the simulator answers the
// same messages with the simulated market and says so. The logic is in src/mcpInspector.ts.

import { copyOut } from "../copyOut";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../format";
import { bytesText } from "../mcp";
import {
  SESSION_HEADER,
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
  type Draft,
  type Field,
  type McpAnswer,
  type Outcome,
  type Problem,
  type RpcRequest,
  type ToolSpec,
} from "../mcpInspector";
import { share } from "../shareMode";
import { post, rawRequest } from "../store";
import { PagePanel } from "./page/parts";
import type { McpView } from "../types";
import { EmptyState } from "./ui";
import { Select } from "./Select";

const FIELD = "field w-full text-read";

/** One POST to the desk's MCP endpoint, in the session it names; the token (desk only) lives for this call. */
async function postOnce(sandbox: boolean, request: RpcRequest, session: string | null): Promise<McpAnswer> {
  const token = sandbox ? null : (await post<{ token: string }>("/api/mcp/token")).token;
  const response = await rawRequest("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(session ? { [SESSION_HEADER]: session } : {}) },
    body: JSON.stringify(request),
  });
  const body: unknown = await response.json().catch(() => null);
  return { status: response.status, body, session: response.headers?.get(SESSION_HEADER) ?? null };
}

// the Inspector's session with the desk (one per core: the real desk's, the sandbox's): the desk names a client by its session
const channels = { desk: inspectorChannel((request, session) => postOnce(false, request, session)), sandbox: inspectorChannel((request, session) => postOnce(true, request, session)) };

/** One JSON-RPC call to the desk's MCP endpoint, in the Inspector's session. */
async function send(sandbox: boolean, id: number, method: string, params?: unknown): Promise<{ status: number; body: unknown; ms: number; bytes: number }> {
  const started = performance.now();
  const { status, body } = await channels[sandbox ? "sandbox" : "desk"].send(rpcRequest(id, method, params));
  return { status, body, ms: performance.now() - started, bytes: answerBytes(body) };
}

/** The same channel for the Connect your AI panel's test: one session of the page's own with the desk's MCP server (or the sandbox's simulator). */
export const sendMcp = send;

interface Result {
  tool: string;
  outcome: Outcome;
  ms: number;
  bytes: number;
}

export function McpInspector(props: { view: McpView; sandbox: boolean; onCalled: () => void; /** a panel of the MCP & API page, not a card of Setup */ panel?: boolean }) {
  const { view, sandbox, onCalled } = props;
  const [listed, setListed] = useState<ToolSpec[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [selected, setSelected] = useState("");
  const [draft, setDraft] = useState<Draft>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  // what is wrong with one argument, as a sentence that names it (the line under its box)
  const problemOf = (name: string): string | undefined => {
    const found = problems.find((p) => p.field === name);
    return found ? problemSentence(found) : undefined;
  };
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const id = useRef(0);

  // the tools the desk's view says are on: the list is read again when that changes (a switch in this panel), never on its 2 s poll
  const enabledNames = useMemo(() => (sandbox ? null : view.tools.filter((tool) => tool.enabled).map((tool) => tool.name)), [sandbox, view.tools]);
  const key = `${sandbox ? "sandbox" : view.enabled ? "on" : "off"}|${view.read_only}|${enabledNames?.join(",") ?? ""}`;
  const serving = sandbox || view.enabled;
  useEffect(() => {
    let alive = true;
    setLoadError("");
    if (!serving) {
      setListed(null);
      return;
    }
    (async () => {
      try {
        // a session of its own, so the clients list shows who asked
        const start = await send(sandbox, (id.current += 1), "initialize", initializeParams());
        const startFailed = rpcFailure(start.status, start.body);
        if (startFailed) throw new Error(startFailed);
        const list = await send(sandbox, (id.current += 1), "tools/list");
        const listFailed = rpcFailure(list.status, list.body);
        if (listFailed) throw new Error(listFailed);
        if (alive) setListed(offered(toolsOf(list.body), enabledNames));
      } catch (error) {
        if (alive) {
          setListed(null);
          setLoadError((error as Error).message);
        }
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const tool = listed?.find((candidate) => candidate.name === selected) ?? listed?.[0] ?? null;
  const fields = useMemo(() => fieldsOf(tool?.inputSchema), [tool]);
  // another tool: its own form, and nothing of the last answer
  useEffect(() => {
    if (!tool) return;
    setSelected(tool.name);
    setDraft(initialDraft(fieldsOf(tool.inputSchema)));
    setProblems([]);
    setResult(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool?.name]);

  const run = useCallback(async () => {
    if (!tool || running) return;
    const built = buildArguments(tool.inputSchema, fields, draft);
    if (!built.ok) {
      setProblems(built.problems);
      return;
    }
    setProblems([]);
    setRunning(true);
    try {
      const answer = await send(sandbox, (id.current += 1), "tools/call", callParams(tool.name, built.args));
      setResult({ tool: tool.name, outcome: outcomeOf(answer.status, answer.body), ms: answer.ms, bytes: answer.bytes });
    } catch (error) {
      setResult({ tool: tool.name, outcome: { kind: "unreadable", text: `the call did not get through: ${(error as Error).message}` }, ms: 0, bytes: 0 });
    } finally {
      setRunning(false);
      onCalled();
    }
  }, [tool, running, fields, draft, sandbox, onCalled]);

  const note = sandbox ? "Answered by the simulator" : view.enabled ? "Answered by this desk's MCP server, as an assistant's call is" : "";
  const rule = props.panel ? undefined : "border-t border-line";
  const mode = sandbox ? "sandbox" : view.enabled ? "desk" : "off";
  const body = (
    <>
      {!serving ? (
        <div className={rule} data-mcp-inspector-off>
          <EmptyState name="mcp-off" title="The MCP server is off" hint="Switch it on above to try its tools here. The Inspector calls the same endpoint an assistant does." />
        </div>
      ) : loadError ? (
        <div className={cx(rule, "px-3 py-3 text-read text-ask")} role="alert" data-mcp-inspector-error>
          The tools could not be read: {loadError}
        </div>
      ) : !listed ? (
        <div className={cx(rule, "px-3 py-3 text-read text-fg-dim")}>Reading the tools…</div>
      ) : listed.length === 0 ? (
        <div className={rule}>
          <EmptyState name="no-tool" title="No tool is on" hint="Turn a tool on to try it here." />
        </div>
      ) : (
        <div className={cx(rule, props.panel ? "space-y-3 p-3" : "space-y-3 px-4 py-3.5")}>
          <div className="grid grid-cols-[1fr_auto] items-center gap-2">
            <Select label="Tool" title="The tool to run. Only the tools that are on are listed." data={{ "mcp-inspector-tool": "" }} value={tool?.name ?? ""} options={listed.map((candidate) => ({ value: candidate.name, label: candidate.name }))} onChange={setSelected} />
            <button type="button" className="btn" data-mcp-inspector-run disabled={running} title={`Call ${tool?.name ?? "the tool"} with these arguments`} onClick={() => void run()}>
              {running ? "Running…" : "Run"}
            </button>
          </div>
          {tool && (
            <div className="text-read leading-snug text-fg-dim" data-mcp-inspector-about>
              {tool.description}
            </div>
          )}
          {fields.length === 0 ? (
            <div className="text-read text-fg-dim">This tool takes no arguments.</div>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-2 max-[860px]:grid-cols-1" data-mcp-inspector-fields>
              {fields.map((field) => (
                <FieldControl key={`${tool?.name}:${field.name}`} field={field} value={draft[field.name] ?? ""} problem={problemOf(field.name)} onChange={(value) => setDraft((d) => ({ ...d, [field.name]: value }))} />
              ))}
            </div>
          )}
          {problems.length > 0 && (
            <div className="text-read text-ask" role="alert" data-mcp-inspector-problems>
              {problemsLine(problems)}
            </div>
          )}
          {result && <ResultView result={result} />}
        </div>
      )}
    </>
  );
  if (props.panel)
    return (
      <PagePanel
        title="Inspector"
        sub="try a tool and read the answer; no tool places an order, a proposal waits for you"
        flush
        data={{ "data-mcp-inspector": "", "data-mcp-inspector-mode": mode }}
        right={
          note && (
            <span className="truncate text-read text-fg-faint" data-mcp-inspector-note title={note}>
              {note}
            </span>
          )
        }
      >
        {body}
      </PagePanel>
    );
  return (
    <section className="set-card" data-setting-card data-mcp-inspector data-mcp-inspector-mode={mode}>
      <div className="set-card-hd !items-center !border-b-0">
        <div className="min-w-0 flex-1">
          <h3 className="set-card-title" data-setting-name title="Try a tool of this desk's MCP server here: choose it, fill its arguments, run it and read the answer. No tool places an order: an agent can only propose, a person confirms.">
            Inspector
          </h3>
          <p className="set-card-hint" data-setting-hint>
            Try a tool of this desk's MCP server and read the answer. No tool places an order: a proposal waits for you.
          </p>
        </div>
        {note && (
          <span className={cx("min-w-0 max-w-[45%] truncate text-read", sandbox ? "font-semibold text-amber" : "text-fg-dim")} data-mcp-inspector-note title={note}>
            {note}
          </span>
        )}
      </div>
      {body}
    </section>
  );
}

function FieldControl(props: { field: Field; value: string; problem?: string; onChange: (value: string) => void }) {
  const { field, value } = props;
  const title = fieldHint(field);
  const invalid = props.problem !== undefined;
  const common = { "aria-label": field.name, "aria-invalid": invalid || undefined, title, "data-mcp-field": field.name };
  let control;
  if (field.kind === "enum" || field.kind === "boolean") {
    const options = field.kind === "boolean" ? ["true", "false"] : field.options;
    control = (
      <Select
        label={field.name}
        title={title}
        data={{ "mcp-field": field.name }}
        invalid={invalid}
        value={value}
        options={[...(!field.required ? [{ value: "", label: "(not set)" }] : field.required && value === "" ? [{ value: "", label: "choose…" }] : []), ...options.map((option) => ({ value: option, label: option }))]}
        onChange={props.onChange}
      />
    );
  } else if (field.kind === "json" || field.long) {
    control = <textarea className={cx(FIELD, "num min-h-[56px] resize-y font-mono")} {...common} rows={field.wide ? 6 : 3} spellCheck={false} value={value} placeholder={field.kind === "json" ? (field.jsonType === "array" ? "[ ]" : "{ }") : undefined} onChange={(event) => props.onChange(event.target.value)} />;
  } else {
    control = <input className={cx(FIELD, field.kind !== "text" && "num")} {...common} type="text" inputMode={field.kind === "integer" ? "numeric" : field.kind === "number" ? "decimal" : "text"} spellCheck={false} autoComplete="off" value={value} onChange={(event) => props.onChange(event.target.value)} />;
  }
  return (
    <label className={cx("block min-w-0", field.wide && "col-span-2 max-[860px]:col-span-1")} title={title}>
      <span className="mb-0.5 flex items-baseline gap-1.5">
        <span className="num text-read font-semibold text-fg-strong">{field.name}</span>
        {field.required && (
          <span className="text-read text-fg-dim" aria-hidden="true">
            required
          </span>
        )}
        {field.range && <span className="min-w-0 truncate text-read text-fg-dim">{field.range}</span>}
      </span>
      {control}
      {field.kind === "json" && jsonAbout(field) && (
        <span className="mt-0.5 block break-words text-read text-fg-dim" data-mcp-field-about={field.name}>
          {jsonAbout(field)}
        </span>
      )}
      {props.problem && (
        <span className="mt-0.5 block break-words text-read text-ask" data-mcp-field-problem={field.name}>
          {props.problem}
        </span>
      )}
    </label>
  );
}

const KIND_LABEL: Record<Outcome["kind"], string> = {
  ok: "ok",
  "tool-error": "the tool failed",
  "rpc-error": "error",
  refused: "refused",
  unreadable: "no answer",
};

function ResultView(props: { result: Result }) {
  const { result } = props;
  const { outcome } = result;
  const [copied, setCopied] = useState(false);
  // a new answer starts with its tree as it begins (two levels open)
  const [version, setVersion] = useState(0);
  const [all, setAll] = useState<boolean | null>(null);
  const good = outcome.kind === "ok";
  return (
    <div className="rounded-ctl border border-line-strong bg-input" data-mcp-result data-mcp-outcome={outcome.kind}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-2.5 py-1.5">
        <span className={cx("chip", good ? "border-bid/60 bg-bid/10 text-bid" : "border-ask/60 bg-ask/10 text-ask")} data-mcp-result-state>
          {KIND_LABEL[outcome.kind]}
        </span>
        <span className="num text-read text-fg" data-mcp-result-tool>
          {result.tool}
        </span>
        <span className="num text-read text-fg-dim" data-mcp-result-took title="From the request leaving the page to the answer arriving">
          {elapsedText(result.ms)}
        </span>
        <span className="num text-read text-fg-dim" data-mcp-result-size title="The answer's JSON as it came">
          {bytesText(result.bytes)}
        </span>
        <span className="flex-1" />
        {good && typeof outcome.value === "object" && outcome.value !== null && (
          <>
            <button
              type="button"
              className="btn btn-sm btn-ghost px-1.5 text-read"
              title="Open every level of the answer"
              onClick={() => {
                setAll(true);
                setVersion((n) => n + 1);
              }}
            >
              Expand all
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost px-1.5 text-read"
              title="Close every level but the first"
              onClick={() => {
                setAll(false);
                setVersion((n) => n + 1);
              }}
            >
              Collapse all
            </button>
          </>
        )}
        <button
          type="button"
          className="btn btn-sm btn-ghost px-1.5 text-read"
          title="Copy the answer as JSON"
          onClick={async () => {
            if (!(await copyOut(outcome.text, "the answer"))) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div className="max-h-[300px] overflow-auto px-2 py-1.5">
        {good && (typeof outcome.value === "object" && outcome.value !== null) ? (
          <div className="num text-read leading-[16px]" data-mcp-tree>
            <JsonNode key={version} name={null} value={outcome.value} depth={0} all={all} />
          </div>
        ) : (
          <pre className={cx("num whitespace-pre-wrap break-words text-read leading-[16px]", good ? "text-fg" : "text-ask")} data-mcp-text>
            {share.text(outcome.text)}
          </pre>
        )}
      </div>
    </div>
  );
}

/** One node of the answer: a value on a line, or an object or a list that opens and closes. */
function JsonNode(props: { name: string | null; value: unknown; depth: number; all: boolean | null }) {
  const { name, value, depth } = props;
  const kind = treeKind(value);
  const container = kind === "object" || kind === "array";
  const [open, setOpen] = useState(props.all ?? startsOpen(depth));
  const [limit, setLimit] = useState(TREE_SHOWN);
  const label = name === null ? null : <span className="text-fg-dim">{name}: </span>;
  if (!container) {
    const tone = kind === "string" ? "text-fg" : kind === "number" ? "text-sky" : kind === "boolean" ? "text-amber" : "text-fg-dim";
    return (
      <div className="break-all pl-3" data-json-leaf>
        {label}
        <span className={tone}>{name === null ? share.text(leafText(value)) : share.field(name, leafText(value))}</span>
      </div>
    );
  }
  const entries: [string, unknown][] = kind === "array" ? (value as unknown[]).map((item, i) => [String(i), item]) : Object.entries(value as object);
  return (
    <div data-json-node>
      <button type="button" className="flex items-baseline gap-1 text-left hover:text-fg-strong" aria-expanded={open} title={open ? "Close this level" : "Open this level"} onClick={() => setOpen(!open)}>
        <span className="w-2 text-fg-dim" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        <span>
          {label}
          <span className="text-fg-dim">{collapsedText(value)}</span>
        </span>
      </button>
      {open && entries.length > 0 && (
        <div className="ml-1 border-l border-line pl-2">
          {entries.slice(0, limit).map(([key, item]) => (
            <JsonNode key={key} name={key} value={item} depth={depth + 1} all={props.all} />
          ))}
          {entries.length > limit && (
            <button type="button" className="btn btn-sm btn-ghost px-1.5 text-read" title="Show the rest of this list" onClick={() => setLimit(entries.length)}>
              Show all {entries.length}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
